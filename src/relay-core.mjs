// relay-core.mjs — storage-agnostic WeChat iLink relay core.
//
// One implementation, two backends: src/local-relay.mjs (Node, file store)
// and src/worker.js (Cloudflare Worker, KV store) both wrap createRelay().
// That is what makes the dual-backend failover in docs/architecture.md
// possible: identical interface, identical behaviour, different storage.
//
// Store interface (all values are strings):
//   get(key) -> Promise<string|null>
//   put(key, value) -> Promise<void>
//   delete(key) -> Promise<void>
//
// Iron rules implemented here (see docs/):
//   - bot_token never appears in any response or log.
//   - /send and /push only count as sent when the upstream reply carries
//     a valid message_id; ret:0 alone is not a delivery confirmation.
//   - The getupdates cursor advances only after messages are persisted.
//   - errcode/ret -14 means the session is dead: clear it, report
//     session_expired, never auto-issue a new QR code.
//   - Voice sending is strictly forbidden (400 voice_not_supported).

import { discardHttpRedirect, isOutboundMessageId, isSuccessfulHttpStatus, readUploadTicket } from './delivery-receipt.mjs';

import { readBoundedHttpJson } from './http-body.mjs';

export const VERSION = '1.5.0';
const MAX_ILINK_JSON_BYTES = 8 * 1024 * 1024;
const UPSTREAM = 'https://ilinkai.weixin.qq.com';
const BASE_INFO = {
  channel_version: '3.0.1/wechat-agent-bridge-1.5.0',
  bot_agent: 'WeChatAgentBridge/1.5.0',
};
const INBOX_LIMIT = 200;
const INBOX_RECEIPT = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const SEEN_LIMIT = 1000;
const inboundKey = m => m.message_id == null ? null : String(m.message_id)+':'+m.from_user_id;
function withInboxEvidence(seen, messages) {
  const keys = new Set(seen);
  for (const message of messages) {
    const key = inboundKey(message);
    if (key !== null) keys.add(key);
  }
  return keys;
}
export const MAX_MEDIA_ATTACHMENTS = 4;
export const MAX_RETAINED_REPLY_BYTES = 2048;
const TYPING_TICKET_TTL_MS = 9 * 60 * 1000; // 9 minutes
const DEFAULT_RPC_TIMEOUT_MS = 15_000;
const DEFAULT_POLL_TIMEOUT_MS = 45_000;
const MIN_POLL_TIMEOUT_MS = 5_000;
const MAX_POLL_TIMEOUT_MS = 90_000;
const MIN_PEEK_TIMEOUT_MS = 200;
const MAX_PEEK_TIMEOUT_MS = 5_000;

const KEYS = {
  session: 'session',
  cursor: 'cursor',
  inbox: 'inbox',
  seen: 'seen',
  pollError: 'poll_error',
  contextTokens: 'context_tokens',
  typingTickets: 'typing_tickets',
  lastOkAt: 'last_ok_at',
};

function json(status, body) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8' },
  });
}
const fail = (status, error, extra = {}) => json(status, { ok: false, error, ...extra });

// Constant-time string comparison (no early exit on mismatch).
function timingSafeEqual(a, b) {
  const x = String(a ?? '');
  const y = String(b ?? '');
  let diff = x.length ^ y.length;
  const len = Math.max(x.length, y.length);
  for (let i = 0; i < len; i++) {
    diff |= (x.charCodeAt(i) || 0) ^ (y.charCodeAt(i) || 0);
  }
  return diff === 0;
}

function randomUin(cryptoImpl) {
  const buf = cryptoImpl.getRandomValues(new Uint32Array(1));
  // Spec: base64 of the decimal string of a random uint32.
  return btoa(String(buf[0]));
}

function clientId(cryptoImpl) {
  return `bridge-${cryptoImpl.randomUUID()}`;
}

function isAllowedWeixinHost(host) {
  if (typeof host !== 'string' || !host) return false;
  const trimmed = host.trim().toLowerCase();
  if (!/^[a-z0-9.-]+(?::\d{1,5})?$/.test(trimmed)) return false;
  try {
    const u = new URL(`https://${trimmed}`);
    return u.protocol === 'https:' && (u.hostname === 'weixin.qq.com' || u.hostname.endsWith('.weixin.qq.com'));
  } catch {
    return false;
  }
}

function officialUpstreamOrigin(raw) {
  if (typeof raw !== 'string' || !raw.trim()) return '';
  const trimmed = raw.trim();
  try {
    const u = new URL(trimmed.includes('://') ? trimmed : 'https://' + trimmed);
    if (u.protocol === 'https:' && !u.username && !u.password && isAllowedWeixinHost(u.host)) return u.origin;
  } catch { /* ignore malformed stored or upstream URLs */ }
  return '';
}

// Only ever talk to Tencent's iLink hosts, even if a stored session
// claims a different baseurl. Also normalizes bare *.weixin.qq.com hostnames.
function upstreamBase(session, baseUrlOverride = '') {
  return officialUpstreamOrigin(baseUrlOverride) || officialUpstreamOrigin(session?.baseurl) || UPSTREAM;
}

const qrStates = new Set(['wait', 'scaned', 'scanned', 'confirmed', 'expired', 'canceled', 'cancelled',
  'need_verifycode', 'confirmed_but_need_verifycode', 'verify_code_blocked', 'scaned_but_redirect', 'binded_redirect']);

function boundedOpaque(value, max) {
  return typeof value === 'string' && value.length > 0 && value.length <= max && !/[\x00-\x20\x7f-\x9f]/.test(value);
}

function summarizeMedia(itemList) {
  const out = [];
  for (const it of itemList) {
    if (!it || typeof it !== 'object') continue;
    if (it.type === 2 && it.image_item) {
      out.push({ type: 2, kind: 'image', size: it.image_item.mid_size ?? null });
    } else if (it.type === 3 && it.voice_item) {
      out.push({
        type: 3,
        kind: 'voice',
        playtime: it.voice_item.playtime ?? null,
      });
    } else if (it.type === 4 && it.file_item) {
      out.push({
        type: 4,
        kind: 'file',
        file_name: it.file_item.file_name ?? '',
        size: it.file_item.len ? Number(it.file_item.len) : null,
      });
    } else if (it.type === 5 && it.video_item) {
      out.push({
        type: 5,
        kind: 'video',
        size: it.video_item.video_size ?? null,
        play_length: it.video_item.play_length ?? null,
      });
    }
  }
  return out;
}

const inboxMediaKinds = new Map([[2, 'image'], [3, 'voice'], [4, 'file'], [5, 'video']]);

// A consumer can process text and request one selected attachment without receiving transport grants.
export function redactInboxMessage(message) {
  const result = {};
  const id = message.message_id;
  if (Number.isSafeInteger(id) || (typeof id === 'string' && /^[A-Za-z0-9_.:@-]{1,128}$/.test(id))) result.message_id = id;
  if (Number.isSafeInteger(message.create_time_ms) && message.create_time_ms > 0) result.create_time_ms = message.create_time_ms;
  if (typeof message.text === 'string') result.text = message.text;
  if (typeof message.voice_text === 'string') result.voice_text = message.voice_text;
  const source = Array.isArray(message.item_list) ? message.item_list.slice(0, 256).flatMap((item, index) =>
    summarizeMedia([item]).map(part => ({ ...part, index }))) : Array.isArray(message.media) ? message.media.slice(0, 256) : [];
  const indexes = new Set();
  result.media = source.flatMap(part => {
    const index = part?.index;
    const type = part?.type;
    const kind = inboxMediaKinds.get(type);
    if (!kind || !Number.isInteger(index) || index < 0 || index > 255 || indexes.has(index)) return [];
    indexes.add(index);
    const item = { index, type, kind };
    if (kind === 'file' && typeof part.file_name === 'string') {
      item.file_name = part.file_name.split(/[\\/]/).at(-1).replace(/[\x00-\x1f\x7f-\x9f]/g, '').slice(0, 256);
    }
    if (Number.isSafeInteger(part.size) && part.size >= 0) item.size = part.size;
    return [item];
  });
  return result;
}

export function createRelay({
  store,
  relayToken,
  fetchImpl = fetch,
  cryptoImpl = globalThis.crypto,
  now = Date.now,
  rpcTimeoutMs = DEFAULT_RPC_TIMEOUT_MS,
  pollTimeoutMs = DEFAULT_POLL_TIMEOUT_MS,
  buildFingerprint = '',
  runtimeVersion = VERSION,
} = {}) {
  if (!store) throw new Error('createRelay: store is required');
  if (!relayToken) throw new Error('createRelay: relayToken is required');
  if (!cryptoImpl?.subtle || typeof cryptoImpl.getRandomValues !== 'function' || typeof cryptoImpl.randomUUID !== 'function') {
    throw new Error('createRelay: Web Crypto is unavailable');
  }

  // Serialize state-mutating operations (poll commit, inbox ack, logout, session
  // expiry) so concurrent calls cannot interleave and silently drop messages.
  let stateQueue = Promise.resolve();
  function withStateLock(fn) {
    const next = stateQueue.then(fn, fn);
    stateQueue = next.catch(() => {});
    return next;
  }

  // Serialize upstream getupdates long-polls so two concurrent /poll calls
  // cannot fetch the same cursor and rewind KEYS.cursor backwards.
  let pollQueue = Promise.resolve();
  function withPollLock(fn) {
    const next = pollQueue.then(fn, fn);
    pollQueue = next.catch(() => {});
    return next;
  }

  let dynamicPollTimeoutMs = pollTimeoutMs;

  async function readJson(key, fallback) {
    const raw = await store.get(key);
    if (raw == null || raw === '') return fallback;
    try { return JSON.parse(raw); } catch { return fallback; }
  }
  const writeJson = (key, value) => store.put(key, JSON.stringify(value));
  async function readInboxRecords() {
    try {
      const raw = await store.get(KEYS.inbox);
      if (raw == null) return [];
      const records = typeof raw === 'string' ? JSON.parse(raw) : null;
      if (Array.isArray(records) && records.length <= INBOX_LIMIT
          && records.every(message => message && typeof message === 'object' && !Array.isArray(message))) return records;
    } catch { /* unavailable evidence is not an empty queue */ }
    return null;
  }
  async function readSeenInboxKeys() {
    try {
      const raw = await store.get(KEYS.seen);
      if (raw == null) return [];
      const keys = typeof raw === 'string' ? JSON.parse(raw) : null;
      if (Array.isArray(keys) && keys.length <= SEEN_LIMIT
          && keys.every(key => typeof key === 'string' && key.length > 0)) return keys;
    } catch { /* without trustworthy history no inbox item may be dropped */ }
    return null;
  }
  async function persistSeen(prior, keys) {
    const next = [...keys].slice(-SEEN_LIMIT);
    if (next.length !== prior.length || next.some((key, index) => key !== prior[index])) await writeJson(KEYS.seen, next);
  }
  async function rememberBeforeRemoving(messages) {
    if (!messages.some(m => m.message_id != null)) return true;
    const prior = await readSeenInboxKeys();
    if (!prior) return false;
    // After a crash the inbox may be the sole durable trace of these IDs.
    // Commit the index before discarding that trace, even on legacy ACK.
    await persistSeen(prior, withInboxEvidence(prior, messages));
    return true;
  }
  const getSession = () => readJson(KEYS.session, null);
  const scopeId = /^[a-f0-9]{64}$/;
  // Authenticate an opaque identity for this exact login; no credential or raw chat ID leaves the relay.
  const scopeKey = cryptoImpl.subtle.importKey(
    'raw', new TextEncoder().encode(relayToken), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign'],
  );
  async function scopeSign(...parts) {
    const signed = await cryptoImpl.subtle.sign('HMAC', await scopeKey, new TextEncoder().encode(JSON.stringify(parts)));
    return Array.from(new Uint8Array(signed), b => b.toString(16).padStart(2,'0')).join('');
  }
  async function currentFileBinding(session) {
    if (!session?.bot_token || !session.ilink_bot_id || !session.ilink_user_id) return '';
    return scopeSign('file-binding', session.ilink_bot_id, session.ilink_user_id, session.bot_token);
  }
  function sameLogin(session, current) {
    return Boolean(session?.bot_token) && current?.bot_token === session.bot_token
      && current.ilink_bot_id === session.ilink_bot_id && current.ilink_user_id === session.ilink_user_id;
  }
  function samePollLogin(session, current) {
    return sameLogin(session, current) && upstreamBase(session) === upstreamBase(current)
      && (session.reset_poll_cursor === true) === (current.reset_poll_cursor === true);
  }
  async function sameCurrentLogin(session) {
    return sameLogin(session, await getSession());
  }
  function contextFromLogin(ctx, binding) {
    return binding && ctx?.loginScope === binding && typeof ctx.token === 'string' && ctx.token ? ctx : null;
  }

  async function acceptsReplyBinding(session, supplied) {
    return typeof supplied === 'string' && scopeId.test(supplied) && supplied === await currentFileBinding(session)
      && await sameCurrentLogin(session);
  }
  async function directFileScope(raw, session, binding) {
    if (!binding || Number(raw?.message_type) === 2 || typeof raw?.from_user_id !== 'string' || !raw.from_user_id
        || typeof raw.context_token !== 'string' || !raw.context_token.trim()
        || raw.from_user_id === session.ilink_bot_id || raw.to_user_id !== session.ilink_bot_id
        || raw.group_id || (raw.session_id != null && typeof raw.session_id !== 'string')) return null;
    return { binding, conversation: await scopeSign('direct-file-conversation', binding, raw.from_user_id, raw.session_id ?? '') };
  }
  async function acceptFileScope(session, target, supplied) {
    if (!scopeId.test(supplied?.binding || '') || !scopeId.test(supplied?.conversation || '') || typeof target !== 'string' || !target) {
      return { error: fail(409, 'file_context_unverified') };
    }
    const binding = await currentFileBinding(session);
    if (!binding || supplied.binding !== binding) return { error: fail(409, 'binding_scope_changed') };
    const cache = await readJson(KEYS.contextTokens, {});
    const entry = cache[target];
    if (!entry?.token || entry.filePushScope?.binding !== binding || entry.filePushScope?.conversation !== supplied.conversation) {
      return { error: fail(409, 'file_context_unverified') };
    }
    // Never make a request with the replacement session after a concurrent rebind.
    if (!(await sameCurrentLogin(session))) return { error: fail(409, 'binding_scope_changed') };
    return { token: entry.token };
  }

  async function upstream(session, path, {
    method = 'POST',
    body,
    auth = true,
    baseUrlOverride = '',
    timeoutMs = rpcTimeoutMs,
  } = {}) {
    const headers = {
      'content-type': 'application/json',
      AuthorizationType: 'ilink_bot_token',
      'X-WECHAT-UIN': randomUin(cryptoImpl),
      'iLink-App-Id': 'bot',
      'iLink-App-ClientVersion': '132106',
    };
    if (auth) {
      if (!session?.bot_token) return { error: 'not_logged_in', status: 409 };
      headers.Authorization = `Bearer ${session.bot_token}`;
    }
    const ctrl = timeoutMs > 0 ? new AbortController() : null;
    const timer = ctrl ? setTimeout(() => ctrl.abort(), timeoutMs) : null;
    let data;
    let receivedHeaders = false;
    let httpStatus;
    try {
      const res = await fetchImpl(`${upstreamBase(session, baseUrlOverride)}${path}`, {
        method,
        headers,
        redirect: 'error',
        body: body === undefined ? undefined : JSON.stringify(body),
        ...(ctrl ? { signal: ctrl.signal } : {}),
      });
      receivedHeaders = true;
      if (discardHttpRedirect(res)) return { error: 'upstream_redirect_refused', status: 502 };
      httpStatus = res.status;
      // Keep the timeout active until the body completes, not just the headers.
      data = await readBoundedHttpJson(res, MAX_ILINK_JSON_BYTES);
      if (ctrl?.signal.aborted) return { error: 'upstream_timeout', status: 504 };
    } catch (error) {
      if (ctrl?.signal.aborted || error?.name === 'AbortError') return { error: 'upstream_timeout', status: 504 };
      return receivedHeaders
        ? { error: 'upstream_bad_response', status: 502 }
        : { error: 'upstream_unreachable', status: 502 };
    } finally {
      if (timer) clearTimeout(timer);
    }
    if (data == null || typeof data !== 'object') {
      return { error: 'upstream_bad_response', status: 502 };
    }
    return { data, httpStatus };
  }

  const isExpired = (d) => d?.ret === -14 || d?.errcode === -14;
  const upstreamErrorCode = (d) => {
    if (d?.ret != null && d.ret !== 0) return d.ret;
    if (d?.errcode != null && d.errcode !== 0) return d.errcode;
    return 0;
  };

  // CAS-protected session expiry: only clears session if the currently stored
  // bot_token still matches the token that triggered -14, preventing a slow
  // in-flight request on an old token from wiping a freshly scanned login.
  async function expireSession(expectedBotToken = null, expectedPollLogin = null) {
    return withStateLock(async () => {
      if (expectedBotToken || expectedPollLogin) {
        const cur = await getSession();
        if ((cur?.bot_token && cur.bot_token !== expectedBotToken)
            || (expectedPollLogin && !samePollLogin(expectedPollLogin, cur))) return false;
      }
      await store.delete(KEYS.session);
      await store.put(KEYS.pollError, 'session_expired');
      return true;
    });
  }

  // ---- endpoints -------------------------------------------------------

  async function health() {
    const [session, pollError, lastOkAt] = await Promise.all([
      getSession(),
      store.get(KEYS.pollError),
      store.get(KEYS.lastOkAt),
    ]);
    const botId = session?.ilink_bot_id ? String(session.ilink_bot_id) : '';
    return json(200, {
      ok: true,
      logged_in: Boolean(session?.bot_token),
      bot_tail: botId ? botId.slice(-4) : '',
      poll_error: pollError || null,
      last_ok_at: lastOkAt ? Number(lastOkAt) : null,
      version: runtimeVersion,
      ...(typeof buildFingerprint === 'string' && /^[a-f0-9]{64}$/.test(buildFingerprint) ? { relay_build: buildFingerprint } : {}),
    });
  }

  async function loginQr() {
    const { data, error, status, httpStatus } = await upstream(null, '/ilink/bot/get_bot_qrcode?bot_type=3', {
      body: { local_token_list: [] },
      auth: false,
    });
    if (error) return fail(status, error);
    if (!isSuccessfulHttpStatus(httpStatus) || Array.isArray(data)) return fail(502, 'upstream_bad_response');
    const errCode = upstreamErrorCode(data);
    if (!Number.isSafeInteger(errCode)) return fail(502, 'upstream_bad_response');
    if (errCode !== 0) return fail(502, 'upstream_error', { ret: errCode });
    const validQrText = (value, max) => typeof value === 'string' && value.length <= max && Boolean(value.trim())
      && !/[\x00-\x1f\x7f-\x9f]/.test(value);
    const { qrcode, qrcode_img_content: preview } = data;
    if (!validQrText(qrcode, 4096) || (preview != null && preview !== '' && !validQrText(preview, 65_536))) {
      return fail(502, 'upstream_bad_response');
    }
    // Only the iLink QR response fields may cross into the local operator UI.
    return json(200, { ok: true, qrcode, ...(preview ? { qrcode_img_content: preview } : {}) });
  }

  async function loginStatus(url) {
    const qrcode = url.searchParams.get('qrcode');
    if (!qrcode) return fail(400, 'missing_qrcode');
    const redirectHost = url.searchParams.get('redirect_host') || '';
    if (redirectHost && !isAllowedWeixinHost(redirectHost)) {
      return fail(400, 'invalid_redirect_host');
    }
    const params = new URLSearchParams({ qrcode });
    const verifyCode = url.searchParams.get('verify_code');
    if (verifyCode) params.set('verify_code', verifyCode);
    const { data, error, status, httpStatus } = await upstream(
      null,
      `/ilink/bot/get_qrcode_status?${params}`,
      {
        method: 'GET',
        auth: false,
        baseUrlOverride: redirectHost ? `https://${redirectHost}` : '',
      },
    );
    if (error) return fail(status, error);
    if (!isSuccessfulHttpStatus(httpStatus) || Array.isArray(data)) return fail(502, 'upstream_bad_response');
    const errCode = upstreamErrorCode(data);
    if (errCode !== 0) return fail(502, 'upstream_error', { ret: errCode });
    const known = typeof data.status === 'string' && data.status.length <= 40 ? data.status.toLowerCase() : '';
    const state = qrStates.has(known) ? known : 'unknown';
    if (state === 'confirmed') {
      const { bot_token: token, ilink_bot_id: botId = '', ilink_user_id: userId = '', baseurl: rawBase = '' } = data;
      if (token == null || token === '') return fail(502, 'confirmed_without_token');
      const base = officialUpstreamOrigin(rawBase);
      const validOptional = value => value == null || value === '' || boundedOpaque(value, 512);
      if (!boundedOpaque(token, 4096) || !validOptional(botId) || !validOptional(userId)
          || (rawBase != null && rawBase !== '' && (!boundedOpaque(rawBase, 2048) || !base))) {
        return fail(502, 'upstream_bad_response');
      }
      // Persist immediately: a valid "confirmed" result is transient upstream.
      await withStateLock(async () => {
        const next = { bot_token: token, ilink_bot_id: botId ?? '',
          baseurl: base || officialUpstreamOrigin(redirectHost), ilink_user_id: userId ?? '' };
        const previous = await getSession();
        const changed = !sameLogin(previous, next) || upstreamBase(previous) !== upstreamBase(next);
        // Keep an old cursor private for recovery, but never use it for a different login.
        if (previous?.reset_poll_cursor === true || (changed && await store.get(KEYS.cursor))) next.reset_poll_cursor = true;
        await writeJson(KEYS.session, next);
        await store.delete(KEYS.pollError);
      });
      return json(200, {
        ok: true,
        status: state,
        logged_in: true,
        bot_tail: botId ? botId.slice(-4) : '',
        ilink_bot_id: botId ?? '',
        ilink_user_id: userId ?? '',
      });
    }
    if (state === 'scaned_but_redirect') {
      const nextHost = typeof data.redirect_host === 'string' && isAllowedWeixinHost(data.redirect_host)
        ? data.redirect_host.trim()
        : '';
      return json(200, {
        ok: true,
        status: state,
        logged_in: false,
        redirect_host: nextHost,
      });
    }
    return json(200, { ok: true, status: state, logged_in: false });
  }

  function normalizeMsg(m) {
    const itemList = Array.isArray(m?.item_list) ? m.item_list : [];
    const text = itemList
      .filter((it) => it?.type === 1 && typeof it?.text_item?.text === 'string')
      .map((it) => it.text_item.text)
      .join('');
    const voiceText = itemList
      .filter((it) => it?.type === 3 && typeof it?.voice_item?.text === 'string')
      .map((it) => it.voice_item.text)
      .join('')
      .trim();
    const inlineRef = m?.ref_msg ?? itemList.find((it) => it?.ref_msg)?.ref_msg ?? null;
    const out = {
      message_id: m?.message_id ?? null,
      from_user_id: m?.from_user_id ?? '',
      to_user_id: m?.to_user_id ?? '',
      context_token: m?.context_token ?? '',
      create_time_ms: m?.create_time_ms ?? null,
      ...(m?.message_type != null ? { message_type: m.message_type } : {}),
      item_list: itemList,
      media: summarizeMedia(itemList),
      text,
    };
    if (voiceText) out.voice_text = voiceText;
    if (inlineRef != null) out.ref_msg = inlineRef;
    if (m?.quote_msg_id != null) out.quote_msg_id = m.quote_msg_id;
    return out;
  }

  async function poll(body = {}) {
    return withPollLock(async () => {
      const session = await getSession();
      if (!session?.bot_token) return fail(409, 'not_logged_in');
      const savedCursor = (await store.get(KEYS.cursor)) || '';
      const resetting = session.reset_poll_cursor === true;
      const cursor = resetting ? '' : savedCursor;
      const isPeek = Boolean(body?.peek);
      const requestedTimeout = Number(body?.timeout_ms);
      const effectiveTimeoutMs = isPeek
        ? Math.min(MAX_PEEK_TIMEOUT_MS, Math.max(MIN_PEEK_TIMEOUT_MS, Number.isFinite(requestedTimeout) ? requestedTimeout : 1000))
        : (Number.isFinite(requestedTimeout) && requestedTimeout > 0
          ? Math.min(MAX_POLL_TIMEOUT_MS, Math.max(MIN_POLL_TIMEOUT_MS, requestedTimeout))
          : dynamicPollTimeoutMs);

      const { data, error, status, httpStatus } = await upstream(session, '/ilink/bot/getupdates', {
        body: { get_updates_buf: cursor, base_info: BASE_INFO },
        timeoutMs: effectiveTimeoutMs,
      });
      if (error) {
        // Per iLink / openclaw-weixin long-poll convention: a client-side timeout
        // on getupdates with no new messages is an idle poll, not a fatal error.
        if (error === 'upstream_timeout') {
          const curInbox = await readInboxRecords();
          if (!curInbox) return fail(500, 'inbox_state_unavailable');
          return json(200, {
            ok: true,
            received: 0,
            total: 0,
            inbox_size: curInbox.length,
            timed_out: true,
          });
        }
        return fail(status, error);
      }
      if (isExpired(data)) {
        const expired = await expireSession(session.bot_token, session);
        return expired ? fail(401, 'session_expired') : fail(409, 'binding_scope_changed');
      }
      // Contradictory HTTP failures cannot contribute messages, reply context or cursor evidence.
      if (!isSuccessfulHttpStatus(httpStatus) || Array.isArray(data)) return fail(502, 'upstream_bad_response');
      const errCode = upstreamErrorCode(data);
      if (!Number.isSafeInteger(errCode)) return fail(502, 'upstream_bad_response');
      if (errCode !== 0) {
        await store.put(KEYS.pollError, `upstream_ret_${errCode}`);
        return fail(502, 'upstream_error', { ret: errCode });
      }

      const upstreamMessages = data.msgs ?? [];
      if (!Array.isArray(upstreamMessages) || upstreamMessages.some(m => !m || typeof m !== 'object' || Array.isArray(m))) {
        return fail(502, 'upstream_bad_response');
      }

      if (Number.isFinite(data.longpolling_timeout_ms) && data.longpolling_timeout_ms > 0) {
        // Honor server-suggested long-polling timeout plus 10s grace margin.
        dynamicPollTimeoutMs = Math.min(
          MAX_POLL_TIMEOUT_MS,
          Math.max(MIN_POLL_TIMEOUT_MS, Number(data.longpolling_timeout_ms) + 10_000),
        );
      }

      // Filter out bot self-echoes (message_type === 2 or from_user_id === bot id)
      // while still advancing the sync cursor cleanly.
      const botId = session.ilink_bot_id ? String(session.ilink_bot_id) : '';
      const rawMsgs = upstreamMessages.map(normalizeMsg);
      const msgs = rawMsgs.filter((m) => {
        if (Number(m.message_type) === 2) return false;
        if (botId && m.from_user_id === botId) return false;
        return true;
      });

      const binding = await currentFileBinding(session);
      for (const [index, raw] of upstreamMessages.entries()) {
        if (binding) rawMsgs[index]._relay_inbox_login = binding;
        const direct = await directFileScope(raw, session, binding);
        if (direct) rawMsgs[index].file_push_scope = direct;
      }
      return withStateLock(async () => {
        const currentLogin = await getSession();
        if (!samePollLogin(session, currentLogin)) return fail(409, 'binding_scope_changed');
        const [inbox, seen] = await Promise.all([readInboxRecords(), readSeenInboxKeys()]);
        if (!inbox) return fail(500, 'inbox_state_unavailable');
        if (!seen) return fail(500, 'inbox_dedupe_unavailable');
        // A prior poll may have written its inbox but stopped before writing
        // seen or advancing the cursor; the inbox itself proves reception.
        const seenSet = withInboxEvidence(seen, inbox);
        const fresh = [];
        for (const m of msgs) {
          const key = inboundKey(m);
          if (key !== null && seenSet.has(key)) continue;
          fresh.push(m);
          if (key !== null) seenSet.add(key);
        }

        // Backpressure: never drop messages silently. If the inbox cannot
        // hold this batch, refuse and leave the cursor where it is so the
        // same batch is offered again after the consumer acks.
        if (inbox.length + fresh.length > INBOX_LIMIT) {
          await store.put(KEYS.pollError, 'inbox_full');
          return fail(507, 'inbox_full', { inbox_size: inbox.length });
        }

        // Cache each sender's latest context_token for /push (proactive
        // messages need a recent token; there is no way to mint one).
        const ctxCache = await readJson(KEYS.contextTokens, {});
        let ctxChanged = false;
        for (const m of fresh) {
          if (!m.from_user_id || !m.context_token) continue;
          const prior = ctxCache[m.from_user_id];
          if (prior?.token !== m.context_token || prior?.loginScope !== binding
              || prior?.filePushScope?.binding !== m.file_push_scope?.binding
              || prior?.filePushScope?.conversation !== m.file_push_scope?.conversation) {
            ctxCache[m.from_user_id] = { token: m.context_token, at: now(), loginScope: binding, filePushScope: m.file_push_scope };
            ctxChanged = true;
          }
        }
        if (ctxChanged) await writeJson(KEYS.contextTokens, ctxCache);

        // Persist messages first, advance the cursor last (and never overwrite a
        // non-empty cursor with an empty string from an idle long-poll response,
        // nor clobber a cursor updated concurrently).
        if (fresh.length) await writeJson(KEYS.inbox, [...inbox, ...fresh]);
        await persistSeen(seen, seenSet);
        const currentCursor = (await store.get(KEYS.cursor)) || '';
        if (
          typeof data.get_updates_buf === 'string'
          && data.get_updates_buf.length > 0
          && data.get_updates_buf !== cursor
          && currentCursor === savedCursor
        ) {
          await store.put(KEYS.cursor, data.get_updates_buf);
          if (resetting) {
            const { reset_poll_cursor, ...resumableLogin } = currentLogin;
            await writeJson(KEYS.session, resumableLogin);
          }
        }
        await store.delete(KEYS.pollError);
        await store.put(KEYS.lastOkAt, String(now()));
        return json(200, {
          ok: true,
          received: fresh.length,
          total: msgs.length,
          inbox_size: inbox.length + fresh.length,
          ...(Number.isFinite(data.longpolling_timeout_ms) && data.longpolling_timeout_ms > 0
            ? { longpolling_timeout_ms: Number(data.longpolling_timeout_ms) }
            : {}),
        });
      });
    });
  }

  function inboxPayload({ _relay_inbox_receipt, _relay_inbox_reply, _relay_inbox_login, ...message }) {
    return message;
  }

  async function inboxStatus(url) {
    const extra = [...url.searchParams.entries()];
    const detail = extra.length === 1 && extra[0][0] === 'capacity_detail' && extra[0][1] === '1';
    const ownerPrivate = extra.length === 1 && extra[0][0] === 'scope' && extra[0][1] === 'owner-private';
    if (extra.length && !detail && !ownerPrivate) return fail(400, 'invalid_inbox_status_arguments');
    return withStateLock(async () => {
      const messages = await readInboxRecords();
      if (!messages) return fail(500, 'inbox_status_unavailable');
      const session = await getSession();
      const binding = await currentFileBinding(session);
      if (ownerPrivate && !binding) return fail(409, 'not_logged_in');
      const visible = !binding ? messages : messages.filter(message => ownerPrivate
        ? isRetainedOwner(message, session, binding) : inboxLoginMatches(message, binding));
      return json(200, { ok: true, total_pending: visible.length, capacity: INBOX_LIMIT,
        ...(ownerPrivate ? { scope: 'owner-private' } : {}),
        ...(detail ? { storage_used: messages.length, storage_free: INBOX_LIMIT - messages.length } : {}) });
    });
  }

  function inboxLoginMatches(message, binding) {
    const direct = message.file_push_scope?.binding;
    if (typeof direct === 'string' && scopeId.test(direct) && direct !== binding) return false;
    // Older rows without verified provenance keep their legacy behavior.
    return !Object.hasOwn(message, '_relay_inbox_login') || message._relay_inbox_login === binding;
  }

  function hasAmbiguousInboxReceipts(messages, selected) {
    const known = new Set();
    for (const { _relay_inbox_receipt: id } of messages) {
      if (typeof id !== 'string' || !INBOX_RECEIPT.test(id) || (selected && !selected.has(id))) continue;
      if (known.has(id)) return true;
      known.add(id);
    }
    return false;
  }

  async function inbox(url) {
    const modes = url.searchParams.getAll('mode');
    const acks = url.searchParams.getAll('ack');
    if (modes.length > 1 || (modes.length && modes[0] !== 'retained')) return fail(400, 'invalid_inbox_mode');
    if (acks.length > 1 || (acks.length && acks[0] !== '0' && acks[0] !== '1')) return fail(400, 'invalid_inbox_ack');
    const retained = modes.length === 1;
    const scopes = url.searchParams.getAll('scope');
    if (scopes.length > 1 || (scopes.length && (!retained || !['maintenance', 'owner-private'].includes(scopes[0])))) {
      return fail(400, 'invalid_inbox_scope');
    }
    const maintenance = scopes[0] === 'maintenance';
    const ownerPrivate = scopes[0] === 'owner-private';
    const acknowledge = acks[0] === '1';
    const projection = url.searchParams.getAll('projection');
    if (projection.length && (!retained || projection.length !== 1 || projection[0] !== 'redacted')) {
      return fail(400, 'invalid_inbox_projection');
    }
    const redacted = projection.length === 1;
    const limits = url.searchParams.getAll('limit');
    const limit = limits.length ? Number(limits[0]) : undefined;
    if (limits.length && (!retained || limits.length !== 1 || !/^[1-9]\d{0,2}$/.test(limits[0]) || limit > INBOX_LIMIT)) {
      return fail(400, 'invalid_inbox_limit');
    }
    if (retained && acknowledge) return fail(400, 'mixed_inbox_modes');
    // A legacy clear is still supported, but must be requested without another option.
    if (acknowledge && [...url.searchParams.keys()].some(key => key !== 'ack')) return fail(400, 'invalid_inbox_query');
    return withStateLock(async () => {
      let messages = await readInboxRecords();
      if (!messages) return fail(500, 'inbox_state_unavailable');
      if (retained) {
        const session = await getSession();
        const binding = await currentFileBinding(session);
        if (!binding) return fail(409, 'not_logged_in');
        const currentLogin = message => inboxLoginMatches(message, binding);
        const inScope = message => maintenance || (ownerPrivate ? isRetainedOwner(message, session, binding) : currentLogin(message));
        const needsReceipt = message => inScope(message) && !INBOX_RECEIPT.test(message._relay_inbox_receipt || '');
        const needsReceipts = messages.some(needsReceipt);
        if (needsReceipts) messages = messages.map(message => needsReceipt(message)
          ? { ...message, _relay_inbox_receipt: cryptoImpl.randomUUID() } : message);
        const visible = maintenance ? messages : messages.filter(inScope);
        if (hasAmbiguousInboxReceipts(ownerPrivate ? messages.filter(currentLogin) : visible)) return fail(409, 'inbox_receipt_ambiguous');
        if (needsReceipts) await writeJson(KEYS.inbox, messages);
        const selected = limit === undefined ? visible : visible.slice(0, limit);
        return json(200, { ok: true, retained: true, binding, entries: selected.map(m => ({
          id: m._relay_inbox_receipt,
          ...(maintenance && !inboxLoginMatches(m, binding) ? { message: {}, previous_login: true }
            : { message: redacted ? redactInboxMessage(m) : inboxPayload(m) }),
        })), ...(redacted ? { projection: 'redacted' } : {}), ...(ownerPrivate ? { scope: 'owner-private' } : {}),
        ...(limit === undefined ? {} : { total_pending: visible.length, has_more: selected.length < visible.length }) });
      }
      if (acknowledge) {
        // Legacy callers retain their destructive read semantics.
        if (!(await rememberBeforeRemoving(messages))) return fail(500, 'inbox_dedupe_unavailable');
        await writeJson(KEYS.inbox, []);
      }
      return json(200, { ok: true, messages: messages.map(inboxPayload) });
    });
  }

  function isRetainedOwner(message, session, binding) {
    return message && inboxLoginMatches(message, binding) && message.from_user_id === session.ilink_user_id
      && message.to_user_id === session.ilink_bot_id
      && message.file_push_scope?.binding === binding && scopeId.test(message.file_push_scope?.conversation || '');
  }

  function retainedOwnerMessage(messages, id, session, binding) {
    const matches = messages.filter(message => message?._relay_inbox_receipt === id);
    return matches.length === 1 && isRetainedOwner(matches[0], session, binding) ? matches[0] : null;
  }

  async function inboxMedia(args) {
    const { binding, id, index } = args;
    if (!scopeId.test(binding || '') || typeof id !== 'string' || !INBOX_RECEIPT.test(id)
        || !Number.isSafeInteger(index) || index < 0 || index > 255
        || Object.keys(args).some(key => !['binding', 'id', 'index'].includes(key))) {
      return fail(400, 'invalid_attachment_selection');
    }
    return withStateLock(async () => {
      const session = await getSession();
      if (binding !== await currentFileBinding(session)) return fail(409, 'binding_scope_changed');
      const messages = await readInboxRecords();
      if (!messages) return fail(500, 'inbox_state_unavailable');
      const message = retainedOwnerMessage(messages, id, session, binding);
      if (!message) return fail(404, 'attachment_unavailable');
      const item = Array.isArray(message.item_list) ? message.item_list[index] : null;
      const key = item?.type === 2 ? 'image_item' : item?.type === 4 ? 'file_item' : item?.type === 5 ? 'video_item' : '';
      const entry = key ? item[key] : null;
      const media = entry?.media;
      if (!media || typeof media !== 'object' || Array.isArray(media)) return fail(404, 'attachment_unavailable');
      const projected = {};
      const copy = (target, source, field, max) => {
        if (typeof source[field] === 'string' && source[field].length && source[field].length <= max) target[field] = source[field];
      };
      copy(projected, media, 'full_url', 8192);
      copy(projected, media, 'encrypt_query_param', 32768);
      copy(projected, media, 'aes_key', 256);
      const selected = { media: projected };
      if (key === 'file_item') copy(selected, entry, 'file_name', 256);
      if (key === 'image_item') copy(selected, entry, 'aeskey', 256);
      if ((!projected.full_url && !projected.encrypt_query_param) || (!projected.aes_key && !selected.aeskey)) {
        return fail(404, 'attachment_unavailable');
      }
      return json(200, { ok: true, item: { type: item.type, [key]: selected } });
    });
  }

  function retainedReplyEvidence(message) {
    if (!Object.hasOwn(message, '_relay_inbox_reply')) return undefined;
    const evidence = message._relay_inbox_reply;
    if (!evidence || typeof evidence !== 'object' || Array.isArray(evidence)
        || typeof evidence.digest !== 'string' || !scopeId.test(evidence.digest)
        || (Object.hasOwn(evidence, 'message_id') && !isOutboundMessageId(evidence.message_id))) return null;
    return evidence;
  }

  async function retainedReplyStatus(args) {
    const { binding, id } = args;
    if (typeof binding !== 'string' || !scopeId.test(binding) || typeof id !== 'string' || !INBOX_RECEIPT.test(id)
        || Object.keys(args).some(key => key !== 'binding' && key !== 'id')) return fail(400, 'invalid_retained_reply_status');
    return withStateLock(async () => {
      const session = await getSession();
      if (binding !== await currentFileBinding(session)) return fail(409, 'binding_scope_changed');
      const messages = await readInboxRecords();
      if (!messages) return fail(500, 'inbox_state_unavailable');
      const message = retainedOwnerMessage(messages, id, session, binding);
      if (!message) return fail(404, 'retained_reply_unavailable');
      const prior = retainedReplyEvidence(message);
      if (prior === null) return fail(500, 'inbox_reply_state_unavailable');
      if (prior === undefined) return json(200, { ok: true, state: 'not_submitted' });
      if (isOutboundMessageId(prior.message_id)) return json(200, { ok: true, state: 'confirmed', message_id: prior.message_id });
      return json(200, { ok: true, state: 'confirmation_unknown' });
    });
  }

  async function replyToRetainedInbox(args) {
    const { binding, id, text } = args;
    if (typeof binding !== 'string' || !scopeId.test(binding) || typeof id !== 'string' || !INBOX_RECEIPT.test(id)
        || typeof text !== 'string' || !text.trim() || new TextEncoder().encode(text).byteLength > MAX_RETAINED_REPLY_BYTES
        || Object.keys(args).some(key => !['binding', 'id', 'text'].includes(key))) {
      return fail(400, 'invalid_retained_reply');
    }
    const digest = await scopeSign('retained-text-reply', binding, id, text);
    const reserved = await withStateLock(async () => {
      const session = await getSession();
      if (binding !== await currentFileBinding(session)) return { response: fail(409, 'binding_scope_changed') };
      const messages = await readInboxRecords();
      if (!messages) return { response: fail(500, 'inbox_state_unavailable') };
      const message = retainedOwnerMessage(messages, id, session, binding);
      if (!message || typeof message.context_token !== 'string' || !message.context_token.trim()) {
        return { response: fail(404, 'retained_reply_unavailable') };
      }
      const prior = retainedReplyEvidence(message);
      if (prior === null) return { response: fail(500, 'inbox_reply_state_unavailable') };
      if (prior !== undefined) {
        if (prior.digest !== digest) return { response: fail(409, 'inbox_reply_conflict') };
        if (isOutboundMessageId(prior.message_id)) {
          return { response: json(200, { ok: true, message_id: prior.message_id, previously_confirmed: true }) };
        }
        return { response: fail(409, 'inbox_reply_unknown') };
      }
      // A crash after writing this reservation may mean the message reached WeChat.
      // That receipt remains non-replayable until explicitly acknowledged.
      message._relay_inbox_reply = { digest };
      await writeJson(KEYS.inbox, messages);
      return { session, contextToken: message.context_token };
    });
    if (reserved.response) return reserved.response;
    if (!(await sameCurrentLogin(reserved.session))) return fail(409, 'binding_scope_changed');
    const result = await sendMessage(reserved.session, { toUserId: reserved.session.ilink_user_id, text, contextToken: reserved.contextToken });
    const proof = await result.json();
    if (result.status !== 200 || !isOutboundMessageId(proof.message_id)) return fail(502, 'inbox_reply_unknown');
    try {
      await withStateLock(async () => {
        const messages = await readInboxRecords();
        if (!messages) return;
        const message = messages.find(m => m?._relay_inbox_receipt === id && m._relay_inbox_reply?.digest === digest);
        if (!message) return; // An explicit inbox ack already removed the source.
        message._relay_inbox_reply.message_id = proof.message_id;
        await writeJson(KEYS.inbox, messages);
      });
    } catch { /* the original reservation already prevents resubmission */ }
    return json(200, { ok: true, message_id: proof.message_id });
  }

  async function ackRetainedInbox({ binding, ids, scope }) {
    if (scope !== undefined && scope !== 'maintenance') return fail(400, 'invalid_inbox_scope');
    if (!scopeId.test(binding || '') || !Array.isArray(ids) || !ids.length || ids.length > INBOX_LIMIT
        || ids.some(id => typeof id !== 'string' || !INBOX_RECEIPT.test(id))) return fail(400, 'invalid_inbox_receipt');
    return withStateLock(async () => {
      if (binding !== await currentFileBinding(await getSession())) return fail(409, 'binding_scope_changed');
      const confirmed = new Set(ids);
      const current = await readInboxRecords();
      if (!current) return fail(500, 'inbox_state_unavailable');
      const scoped = scope === 'maintenance' ? current : current.filter(m => inboxLoginMatches(m, binding));
      if (hasAmbiguousInboxReceipts(scoped, confirmed)) return fail(409, 'inbox_receipt_ambiguous');
      const removed = scoped.filter(m => confirmed.has(m._relay_inbox_receipt));
      const toRemove = new Set(removed);
      const remaining = current.filter(m => !toRemove.has(m));
      if (removed.length) {
        if (!(await rememberBeforeRemoving(removed))) return fail(500, 'inbox_dedupe_unavailable');
        await writeJson(KEYS.inbox, remaining);
      }
      return json(200, { ok: true, acknowledged: current.length - remaining.length });
    });
  }

  function buildOutboundItemList(payload) {
    if (payload.voice || payload.voiceItem) {
      return { error: 'voice_not_supported' };
    }
    const itemList = [];
    if (typeof payload.text === 'string' && payload.text.trim()) {
      itemList.push({ type: 1, text_item: { text: payload.text } });
    }
    const img = payload.imageItem ?? (payload.image ? { media: payload.image } : null);
    if (img) itemList.push({ type: 2, image_item: img });

    const file = payload.fileItem ?? (payload.file ? { media: payload.file } : null);
    if (file) itemList.push({ type: 4, file_item: file });

    const video = payload.videoItem ?? (payload.video ? { media: payload.video } : null);
    if (video) itemList.push({ type: 5, video_item: video });

    const extraItems = Array.isArray(payload.items)
      ? payload.items
      : (Array.isArray(payload.itemList) ? payload.itemList : []);
    for (const it of extraItems) {
      if (!it || typeof it !== 'object') continue;
      if (Number(it.type) === 3 || it.voice_item != null) {
        return { error: 'voice_not_supported' };
      }
      itemList.push(it);
    }

    if (!itemList.length) return { error: 'nothing_to_send' };

    const mediaCount = itemList.filter((it) => it.type === 2 || it.type === 4 || it.type === 5).length;
    if (mediaCount > MAX_MEDIA_ATTACHMENTS) {
      return { error: 'too_many_attachments' };
    }
    return { itemList };
  }

  async function sendMessage(session, payload) {
    const built = buildOutboundItemList(payload);
    if (built.error) return fail(400, built.error);

    const cid = clientId(cryptoImpl);
    const { data, error, status, httpStatus } = await upstream(session, '/ilink/bot/sendmessage', {
      body: {
        msg: {
          from_user_id: '',
          to_user_id: payload.toUserId,
          client_id: cid,
          message_type: 2,
          message_state: 2,
          context_token: payload.contextToken ?? '',
          item_list: built.itemList,
        },
        base_info: BASE_INFO,
      },
    });
    if (error) return fail(status, error);
    if (isExpired(data)) {
      await expireSession(session.bot_token);
      return fail(401, 'session_expired');
    }
    const errCode = upstreamErrorCode(data);
    if (errCode !== 0) {
      return fail(502, 'upstream_error', { ret: errCode });
    }
    // A receipt must come in a successful response; neither a failed response nor
    // a missing message_id proves non-delivery.
    if (!isSuccessfulHttpStatus(httpStatus) || !isOutboundMessageId(data.message_id)) {
      return fail(502, 'send_not_confirmed');
    }
    return json(200, { ok: true, message_id: data.message_id, client_id: cid });
  }

  async function send(body) {
    const session = await getSession();
    if (body?.reply_binding != null && !(await acceptsReplyBinding(session, body.reply_binding))) return fail(409, 'binding_scope_changed');
    if (!session?.bot_token) return fail(409, 'not_logged_in');
    if (!body?.to_user_id || typeof body.to_user_id !== 'string' || !body.to_user_id.trim()) {
      return fail(400, 'missing_to_user_id');
    }
    return sendMessage(session, {
      toUserId: body.to_user_id,
      text: body.text,
      image: body.image,
      imageItem: body.image_item,
      file: body.file,
      fileItem: body.file_item,
      video: body.video,
      videoItem: body.video_item,
      voice: body.voice,
      voiceItem: body.voice_item,
      items: body.items,
      itemList: body.item_list,
      contextToken: body.context_token ?? '',
    });
  }

  // Proactive push: no inbound message to reply to, so reuse the most
  // recent context_token cached from that user's last message.
  async function push(body) {
    const session = await getSession();
    if (body?.reply_binding != null && !(await acceptsReplyBinding(session, body.reply_binding))) return fail(409, 'binding_scope_changed');
    if (!session?.bot_token) return fail(409, 'not_logged_in');
    const toUserId = body?.to_user_id || session.ilink_user_id || '';
    if (!toUserId) return fail(400, 'missing_to_user_id');
    let contextToken;
    if (body?.file_push_scope != null) {
      const scoped = await acceptFileScope(session, toUserId, body.file_push_scope);
      if (scoped.error) return scoped.error;
      contextToken = scoped.token;
    } else {
      const ctxCache = await readJson(KEYS.contextTokens, {});
      contextToken = contextFromLogin(ctxCache[toUserId], await currentFileBinding(session))?.token;
      if (!contextToken) return fail(409, 'no_context_token');
      if (!(await sameCurrentLogin(session))) return fail(409, 'binding_scope_changed');
    }
    return sendMessage(session, {
      toUserId,
      text: body.text,
      image: body.image,
      imageItem: body.image_item,
      file: body.file,
      fileItem: body.file_item,
      video: body.video,
      videoItem: body.video_item,
      voice: body.voice,
      voiceItem: body.voice_item,
      items: body.items,
      itemList: body.item_list,
      contextToken,
    });
  }

  async function typing(body, typingStatus) {
    const session = await getSession();
    if (!session?.bot_token) return fail(409, 'not_logged_in');
    if (body?.reply_binding != null && !(await acceptsReplyBinding(session, body.reply_binding))) return fail(409, 'binding_scope_changed');
    const toUserId = body?.to_user_id || '';
    if (!toUserId || typeof toUserId !== 'string') return fail(400, 'missing_to_user_id');

    const loginScope = await scopeSign('typing-ticket-login', session.bot_token, session.ilink_bot_id ?? '', session.ilink_user_id ?? '');
    const tickets = await readJson(KEYS.typingTickets, {});
    let record = tickets[toUserId];
    const age = now() - record?.at;
    if (record?.loginScope !== loginScope || typeof record.ticket !== 'string' || !record.ticket.trim()
        || !Number.isFinite(age) || age < 0 || age > TYPING_TICKET_TTL_MS) {
      const cfg = await upstream(session, '/ilink/bot/getconfig', {
        body: {
          ilink_user_id: toUserId,
          context_token: body?.context_token ?? '',
          base_info: BASE_INFO,
        },
      });
      if (cfg.error) return fail(cfg.status, cfg.error);
      if (isExpired(cfg.data)) {
        await expireSession(session.bot_token);
        return fail(401, 'session_expired');
      }
      if (!isSuccessfulHttpStatus(cfg.httpStatus) || Array.isArray(cfg.data)) return fail(502, 'upstream_bad_response');
      const cfgErr = upstreamErrorCode(cfg.data);
      if (!Number.isSafeInteger(cfgErr)) return fail(502, 'upstream_bad_response');
      if (cfgErr !== 0) return fail(502, 'upstream_error', { ret: cfgErr });
      const ticket = cfg.data?.typing_ticket;
      if (typeof ticket !== 'string' || !ticket.trim()) return fail(502, 'no_typing_ticket');
      record = { ticket, at: now(), loginScope };
      const kept = await withStateLock(async () => {
        if (!(await sameCurrentLogin(session))) return false;
        const current = await readJson(KEYS.typingTickets, {});
        current[toUserId] = record;
        await writeJson(KEYS.typingTickets, current);
        return true;
      });
      if (!kept) return fail(409, 'binding_scope_changed');
    }

    if (!(await sameCurrentLogin(session))) return fail(409, 'binding_scope_changed');
    const res = await upstream(session, '/ilink/bot/sendtyping', {
      body: {
        ilink_user_id: toUserId,
        typing_ticket: record.ticket,
        status: typingStatus,
        base_info: BASE_INFO,
      },
    });
    if (res.error) return fail(res.status, res.error);
    if (isExpired(res.data)) {
      await expireSession(session.bot_token);
      return fail(401, 'session_expired');
    }
    if (!isSuccessfulHttpStatus(res.httpStatus) || Array.isArray(res.data)) return fail(502, 'upstream_bad_response');
    const resErr = upstreamErrorCode(res.data);
    if (!Number.isSafeInteger(resErr)) return fail(502, 'upstream_bad_response');
    if (resErr !== 0) {
      // Evict only the same ticket, not a newer login or a concurrent refresh.
      await withStateLock(async () => {
        if (!(await sameCurrentLogin(session))) return;
        const current = await readJson(KEYS.typingTickets, {});
        const active = current[toUserId];
        if (active?.loginScope === loginScope && active.ticket === record.ticket && active.at === record.at) {
          delete current[toUserId];
          await writeJson(KEYS.typingTickets, current);
        }
      });
      return fail(502, 'upstream_error', { ret: resErr });
    }
    return json(200, { ok: true, status: typingStatus });
  }

  async function whoami(url) {
    const [session, ctxCache] = await Promise.all([
      getSession(),
      readJson(KEYS.contextTokens, {}),
    ]);
    const botId = session?.ilink_bot_id ? String(session.ilink_bot_id) : '';
    const ownerId = session?.ilink_user_id ?? '';
    const binding = await currentFileBinding(session);
    const ownerCtx = ownerId ? contextFromLogin(ctxCache[ownerId], binding) : null;
    return json(200, {
      ok: true,
      logged_in: Boolean(session?.bot_token),
      bot_tail: botId ? botId.slice(-4) : '',
      owner_user_id: ownerId,
      file_push_binding: binding,
      has_owner_context_token: Boolean(ownerCtx?.token),
      ...(url.searchParams.get('reminder_scope') === '1' ? { owner_private_scope:
        ownerCtx?.token && ownerCtx.filePushScope?.binding === binding && scopeId.test(ownerCtx.filePushScope?.conversation || '')
          ? { binding, conversation: ownerCtx.filePushScope.conversation } : null } : {}),
      owner_context_token_age_ms: ownerCtx?.at ? Math.max(0, now() - ownerCtx.at) : null,
    });
  }

  async function mediaUploadUrl(body) {
    const session = await getSession();
    if (body?.reply_binding != null && !(await acceptsReplyBinding(session, body.reply_binding))) return fail(409, 'binding_scope_changed');
    if (!session?.bot_token) return fail(409, 'not_logged_in');
    if (body?.file_push_scope != null) {
      const scoped = await acceptFileScope(session, body.to_user_id, body.file_push_scope);
      if (scoped.error) return scoped.error;
    }
    const mediaType = Number(body?.media_type);
    if (mediaType === 4) {
      return fail(400, 'voice_not_supported');
    }
    if (body?.media_type !== undefined && ![1, 2, 3].includes(mediaType)) {
      return fail(400, 'invalid_media_type');
    }
    const { base_info: _ignored, file_push_scope: _fileScope, reply_binding: _replyBinding, ...fields } = body ?? {};
    const { data, error, status, httpStatus } = await upstream(session, '/ilink/bot/getuploadurl', {
      body: { ...fields, base_info: BASE_INFO },
    });
    if (error) return fail(status, error);
    if ((body?.reply_binding != null || body?.file_push_scope != null) && !(await sameCurrentLogin(session))) {
      return fail(409, 'binding_scope_changed');
    }
    if (isExpired(data)) {
      await expireSession(session.bot_token);
      return fail(401, 'session_expired');
    }
    const errCode = upstreamErrorCode(data);
    if (errCode !== 0) {
      return fail(502, 'upstream_error', { ret: errCode });
    }
    const ticket = isSuccessfulHttpStatus(httpStatus) ? readUploadTicket(data) : null;
    return ticket ? json(200, { ok: true, ...ticket }) : fail(502, 'upload_url_not_returned');
  }

  async function logout() {
    return withStateLock(async () => {
      await Promise.all([
        store.delete(KEYS.session),
        store.delete(KEYS.cursor),
        store.delete(KEYS.inbox),
        store.delete(KEYS.pollError),
        store.delete(KEYS.contextTokens),
        store.delete(KEYS.typingTickets),
      ]);
      return json(200, { ok: true, logged_in: false });
    });
  }

  // ---- router ----------------------------------------------------------

  async function handle(request) {
    const url = new URL(request.url);
    const method = (request.method || 'GET').toUpperCase();
    const path = url.pathname.replace(/\/+$/, '') || '/';

    if (method === 'GET' && path === '/health') return health();

    const auth = request.headers.get('authorization') || '';
    const presented = auth.startsWith('Bearer ') ? auth.slice(7) : '';
    if (!timingSafeEqual(presented, relayToken)) return fail(401, 'unauthorized');

    let body = {};
    if (method === 'POST') {
      try { body = (await request.json()) ?? {}; } catch { body = {}; }
    }

    try {
      if (method === 'POST' && path === '/login/qr') return await loginQr();
      if (method === 'GET' && path === '/login/status') return await loginStatus(url);
      if (method === 'POST' && path === '/poll') return await poll(body);
      if (method === 'GET' && path === '/inbox') return await inbox(url);
      if (method === 'GET' && path === '/inbox/status') return await inboxStatus(url);
      if (method === 'POST' && path === '/inbox/media') return await inboxMedia(body);
      if (method === 'POST' && path === '/inbox/reply') return await replyToRetainedInbox(body);
      if (method === 'POST' && path === '/inbox/reply/status') return await retainedReplyStatus(body);
      if (method === 'POST' && path === '/inbox/ack') return await ackRetainedInbox(body);
      if (method === 'POST' && path === '/media/upload_url') return await mediaUploadUrl(body);
      if (method === 'POST' && path === '/send') return await send(body);
      if (method === 'POST' && path === '/push') return await push(body);
      if (method === 'POST' && path === '/typing/start') return await typing(body, 1);
      if (method === 'POST' && path === '/typing/stop') return await typing(body, 2);
      if (method === 'GET' && path === '/whoami') return await whoami(url);
      if (method === 'POST' && path === '/logout') return await logout();
    } catch {
      return fail(500, 'internal_error');
    }
    return fail(404, 'not_found');
  }

  return { handle };
}
