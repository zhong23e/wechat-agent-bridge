// Shared by the platform-neutral relay core and local reply consumers.
export function isOutboundMessageId(value) {
  if (typeof value === 'string') return value.trim().length > 0;
  // Preserve numeric provider IDs without coercing structured or boolean values.
  return typeof value === 'number' && Number.isInteger(value) && value > 0;
}

export function isSuccessfulHttpStatus(status) {
  return Number.isInteger(status) && status >= 200 && status < 300;
}

export function discardHttpRedirect(response) {
  if (!response?.redirected && !(response?.status >= 300 && response?.status < 400)) return false;
  void response.body?.cancel?.().catch(() => {});
  return true;
}

export function hasConfirmedMessageId(data) {
  return data?.ok === true && isOutboundMessageId(data.message_id);
}

export function hasConfirmedHttpMessageId(response) {
  return isSuccessfulHttpStatus(response?.status) && hasConfirmedMessageId(response?.data);
}

const diagnosticStages = new Set(['prepare', 'upload_url', 'submit', 'producer', 'state']);
const diagnosticReasons = new Set([
  'send_not_confirmed', 'upstream_error', 'upstream_timeout', 'upstream_unreachable',
  'upstream_invalid_json', 'not_logged_in', 'session_expired', 'no_context_token',
  'binding_scope_changed', 'file_context_unverified', 'nothing_to_send', 'too_many_attachments',
  'missing_to_user_id', 'voice_not_supported', 'upload_url_not_returned',
  'producer_failed', 'relay_timeout', 'relay_transport', 'invalid_media_type', 'upstream_bad_response', 'unauthorized',
]);

// Local diagnostics can be read from history: always normalize instead of returning raw fields.
export function deliveryDiagnostic(stage, status, reason) {
  return {
    stage: diagnosticStages.has(stage) ? stage : 'state',
    http: Number.isInteger(status) && status >= 100 && status <= 599 ? status : 0,
    reason: diagnosticReasons.has(reason) ? reason : 'unclassified',
  };
}

export function readUploadTicket(data) {
  const nonblank = value => typeof value === 'string' && value.trim() ? value : null;
  const upload_param = nonblank(data?.upload_param);
  const upload_full_url = nonblank(data?.upload_full_url);
  if (!upload_param && !upload_full_url) return null;
  return { upload_param, upload_full_url, thumb_upload_param: nonblank(data?.thumb_upload_param) };
}

const uploadRejections = new Set(['unauthorized', 'not_logged_in', 'session_expired', 'binding_scope_changed',
  'file_context_unverified', 'voice_not_supported', 'invalid_media_type', 'upstream_error', 'upstream_timeout',
  'upstream_unreachable', 'upstream_bad_response']);

export function requireRelayUploadTicket(response) {
  const data = response?.data;
  const ticket = isSuccessfulHttpStatus(response?.status) && data?.ok === true ? readUploadTicket(data) : null;
  if (ticket) return ticket;
  const reason = uploadRejections.has(data?.error) ? data.error : 'upload_url_not_returned';
  const error = new Error(reason);
  error.fileDeliveryDiagnostic = deliveryDiagnostic('upload_url', response?.status, reason);
  throw error;
}

const sendFailureReasons = new Set([
  'unauthorized', 'not_logged_in', 'session_expired', 'missing_to_user_id', 'no_context_token',
  'nothing_to_send', 'voice_not_supported', 'too_many_attachments', 'binding_scope_changed',
  'file_context_unverified', 'send_not_confirmed', 'upstream_timeout', 'upstream_unreachable',
  'upstream_invalid_json', 'upstream_error',
]);

export function relaySendFailureReason(response) {
  const data = response?.data;
  if (hasConfirmedMessageId(data)) return 'wechat_delivery_unknown';
  if (sendFailureReasons.has(data?.error)) return data.error;
  if (data?.ok === true && isSuccessfulHttpStatus(response?.status)) return 'send_not_confirmed';
  return 'wechat_delivery_unknown';
}
