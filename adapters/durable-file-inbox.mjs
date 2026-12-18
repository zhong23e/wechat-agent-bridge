// Durable ordinary file jobs. Only this bridge's journal authorizes recovery.
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, renameSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { hasConfirmedMessageId, readStableRegularText, writeFileAtomic } from '../src/fs-utils.mjs';
import { DEFAULT_WORKER_HEARTBEAT_AGE_MS, inspectFileWorkerHeartbeat } from '../src/ops.mjs';
import { MAX_FILE_TASK_JSON_BYTES as maxJson, MAX_FILE_TASK_JOURNAL_BYTES, MAX_FILE_TASK_RECORDS } from '../src/file-task-limits.mjs';
import { fileConversationOf as conversationOf, fileReplyTimedOut, normalizeReply, replyFilePaths, safeId, savedFileConversationMatches } from './file-inbox.mjs';

const isKey = (id) => typeof id === 'string' && /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,179}$/.test(id);
const pending = (r) => ['waiting', 'running', 'ready'].includes(r.state);
const waiting = (r) => pending(r) || r.state === 'preparing';
const scopeIs = (r, s) => r.owner === s?.owner && r.botTail === s?.botTail
  && (r.fileBinding || '') === (s?.fileBinding || '');
const delay = (ms) => new Promise(resolve => setTimeout(resolve, ms));
const validScope = (s) => Boolean(s?.owner && s?.botTail);
const isCurrentOwnerChat = (scope, message) => validScope(scope) && message?.from_user_id === scope.owner
  && Boolean(conversationOf(message, scope.fileBinding));
const recordState = (r) => r.state === 'sending' ? 'unknown' : r.state === 'preparing' ? 'ready' : r.state;
const missingNotice = '当前私聊中没有找到你要查的任务。';
const ambiguousNotice = '当前私聊的任务号有歧义，未更改任何任务。';
const ambiguousTask = Symbol('ambiguous task receipt');
export const fileTaskRouteConflict = Symbol('file task conflicts with its saved route');
function fileTaskRouteError() {
  return Object.assign(new Error('file_task_route_conflict'), { [fileTaskRouteConflict]: true });
}
const recentTaskLimit = 5;
const recentTimingCount = 20;
const recentTaskMaxPage = Math.ceil(MAX_FILE_TASK_RECORDS / recentTaskLimit);
const activeTaskStates = new Set(['waiting', 'running', 'ready', 'preparing', 'sending']);
const attentionTaskStates = new Set(['failed', 'unknown', 'expired']);
const validReceipt = /^F-[0-9A-F]{10}$/;
const statusLabel = {
  waiting: '已接单，等待后端回件',
  running: '执行中（后端已报告开始，尚未回件）',
  ready: '回件已就绪，等待投递',
  preparing: '回传中，正在准备；尚未提交给微信',
  sending: '回传中，已开始向微信提交，不能撤回',
  confirmed: '已完成，微信上游已确认（不代表手机已读）',
  failed: '已明确失败，未向微信提交',
  unknown: '发送结果不明，请先核对微信，不自动重发',
  expired: '等待已过期，未发送',
  superseded: '已合并到较新的任务',
  stopped: '已停止等待和回传。外部助手可能仍在执行，产物不会自动发送',
  canceled: '已取消（后端确认已停止）；未向微信提交',
};

const failedStatusHints = new Map([
  ['producer_failed', '先在助手里检查为何没有产出。'],
  ['upload_url_not_returned', '没有拿到附件上传授权。先检查中转和微信登录。'],
  ['file_context_unverified', '无法验证原微信私聊。先检查原聊天和当前绑定。'],
  ['binding_scope_changed', '登录绑定已经变更；不要把旧任务投到新的绑定。'],
  ['session_expired', '先检查原绑定的微信登录。'],
  ['not_logged_in', '先检查原绑定的微信登录。'],
  ['too_many_attachments', '附件太多；需要时请分批提交新任务。'],
  ['voice_not_supported', '不能回传语音；可以让助手改用文字或文件。'],
]);
const unknownStatusHints = new Map([
  ['relay_timeout', '回传时中转没有及时响应，不能因此断定没送达。'],
  ['relay_transport', '回传时中转连接中断，不能因此断定没送达。'],
  ['upstream_timeout', '微信没有及时确认，不能因此断定没送达。'],
  ['send_not_confirmed', '没有拿到微信的确认回执。'],
]);

function isPlainCommand(msg) {
  return !(msg?.media?.length || msg?.quoted_message || msg?.ref_msg || msg?.quote_msg_id || msg?.voice_text
    || (Array.isArray(msg?.item_list) && msg.item_list.some(item => Number(item?.type) !== 1)))
    && typeof msg?.text === 'string';
}

export function parseFileStatus(msg) {
  if (!isPlainCommand(msg)) return null;
  const m = /^\/status(?:[ \t]+(F-[A-Fa-f0-9]{10}))?[ \t]*$/i.exec(msg.text.trim());
  return m ? { receipt: m[1]?.toUpperCase() ?? '' } : null;
}

export function parseFileControl(msg) {
  const status = parseFileStatus(msg);
  if (status) return { kind: 'status', ...status };
  if (!isPlainCommand(msg)) return null;
  const text = msg.text.trim();
  const bridgeCommand = /^\/bridge[ \t]+(help|doctor|timing)$/i.exec(text);
  if (bridgeCommand) return { kind: bridgeCommand[1].toLowerCase() };
  if (/^\/tasks(?:\s|$)/i.test(text)) {
    const m = /^\/tasks(?:[ \t]+(active|attention|done))?(?:[ \t]+([1-9][0-9]{0,2}))?$/i.exec(text);
    const page = Number(m?.[2] ?? 1);
    return { kind: 'tasks', filter: m && page <= recentTaskMaxPage ? (m[1]?.toLowerCase() ?? '') : 'help', page };
  }
  if (!/^\/cancel(?:\s|$)/i.test(text)) return null;
  const m = /^\/cancel[ \t]+(F-[A-Fa-f0-9]{10})[ \t]*$/i.exec(text);
  return { kind: 'cancel', receipt: m?.[1].toUpperCase() ?? '' };
}

function readRegular(path, maxBytes = maxJson, { fatalUtf8 = false } = {}) {
  try { return JSON.parse(readStableRegularText(path, maxBytes, { fatalUtf8 })); }
  catch { return null; }
}

function outboxStamp(path) {
  try {
    const s = lstatSync(path);
    return JSON.stringify([s.dev, s.ino, s.size, s.mtimeMs, s.ctimeMs]);
  } catch (error) { return error.code === 'ENOENT' ? '' : null; }
}

const localMediaPaths = reply => [...replyFilePaths(reply), reply.image_path, reply.video_path].filter(Boolean);

function completeReply(raw) {
  const reply = normalizeReply(raw);
  if (!reply) return null;
  for (const path of localMediaPaths(reply)) {
    try { if (typeof path !== 'string' || !lstatSync(path).isFile()) return null; }
    catch { return null; }
  }
  return reply;
}

function allocateTaskReceipt(existing, scope, id) {
  const reserved = new Set([...existing.values()].map(record => record.receipt));
  const identity = [scope.owner, scope.botTail, id];
  for (let nonce = 0; nonce <= MAX_FILE_TASK_RECORDS; nonce++) {
    const seed = nonce ? [...identity, nonce] : identity;
    const receipt = 'F-' + createHash('sha256').update(JSON.stringify(seed)).digest('hex').slice(0, 10).toUpperCase();
    if (!reserved.has(receipt)) return receipt;
  }
  throw new Error('durable task receipt unavailable');
}

export function createDurableFileInboxAdapter({
  dir, journalDir, timeoutMs = 120_000, lateMs = 900_000, pollMs = 125, now = Date.now, monotonicNow = () => performance.now(),
  limit = MAX_FILE_TASK_RECORDS, journalBytes = MAX_FILE_TASK_JOURNAL_BYTES,
}) {
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > MAX_FILE_TASK_RECORDS
      || !Number.isSafeInteger(journalBytes) || journalBytes < 1 || journalBytes > MAX_FILE_TASK_JOURNAL_BYTES) {
    throw new Error('invalid durable file journal limits');
  }
  const inbox = join(dir, 'inbox');
  const outbox = join(dir, 'outbox');
  const stage = join(dir, '.inbox-stage');
  const control = join(dir, 'control');
  const index = join(journalDir, 'index.json');
  for (const path of [inbox, outbox, stage, control, journalDir]) mkdirSync(path, { recursive: true, mode: 0o700 });
  const persisted = readRegular(index, journalBytes);
  if (existsSync(index) && (!Array.isArray(persisted) || persisted.length > MAX_FILE_TASK_RECORDS
      || persisted.some(r => !r || !isKey(r.id)) || new Set(persisted.map(row => row.id)).size !== persisted.length)) {
    throw new Error('invalid durable file journal; refusing to infer pending jobs');
  }
  let records = new Map((persisted ?? []).map(r => [r.id, { ...r, state: recordState(r) }]));
  const active = new Set();
  const signatures = new Map();
  const incompleteOutbox = new Map();
  const requestFile = (id) => join(journalDir, id + '.request.json');
  const claimFile = (id) => join(journalDir, id + '.claim.json');
  const confirmationFile = (id) => join(journalDir, id + '.upstream-confirmation.json');
  const inboxFile = (id) => join(inbox, id + '.json');
  const stagedFile = (id) => join(stage, id + '.stage');
  const replyFile = (id) => join(outbox, id + '.reply.json');
  const progressFile = (id) => join(outbox, id + '.progress.json');
  const cancelFile = (id) => join(control, id + '.cancel.json');
  const cancelAckFile = (id) => join(outbox, id + '.cancel-ack.json');
  function commit(next, beforeIndex = null) {
    const body = JSON.stringify([...next.values()]);
    // Admission leaves room for subsequent status updates and timestamps.
    const reserve = beforeIndex ? Math.min(512 * limit, Math.floor(journalBytes / 8)) : 0;
    if (Buffer.byteLength(body) > journalBytes - reserve) throw new Error('durable file journal exceeds size limit');
    beforeIndex?.();
    writeFileAtomic(index, body, { retryWindowsSharing: true });
    records = next;
  }
  function confirmationNote(record, upstreamId, confirmedAt) {
    const digest = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
    if (!validReceipt.test(record.receipt ?? '') || typeof record.jobToken !== 'string'
        || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(record.jobToken)
        || !digest(record.fileBinding) || !digest(record.conversation) || !Number.isSafeInteger(record.submittedAt) || record.submittedAt <= 0
        || !Number.isSafeInteger(confirmedAt) || confirmedAt < record.submittedAt || confirmedAt > now()
        || typeof upstreamId !== 'string' || upstreamId.length > 128 || !upstreamId.trim()) return null;
    return { version: 1, receipt: record.receipt, jobToken: record.jobToken, fileBinding: record.fileBinding,
      conversation: record.conversation, submittedAt: record.submittedAt, confirmedAt, upstreamId };
  }
  const legacyStateNeedsPersist = (persisted ?? []).some(x => x.state === 'sending' || x.state === 'preparing');
  const receiptRepairs = new Map(records), repairedIds = [];
  for (const record of persisted ?? []) {
    if (!['sending', 'unknown'].includes(record.state)) continue;
    const backup = readRegular(confirmationFile(record.id), 4096);
    if (!backup || typeof backup !== 'object' || Array.isArray(backup)) continue;
    const note = confirmationNote(record, backup.upstreamId, backup.confirmedAt);
    if (!note || Object.keys(backup).length !== Object.keys(note).length
        || Object.keys(note).some(key => backup[key] !== note[key])) continue;
    receiptRepairs.set(record.id, { ...record, state: 'confirmed', diagnostic: null,
      upstreamId: note.upstreamId, confirmedAt: note.confirmedAt });
    repairedIds.push(record.id);
  }
  if (repairedIds.length) {
    let repaired = false;
    try { commit(receiptRepairs); repaired = true; }
    catch (error) {
      // Backup evidence remains untouched. Preserve the original unknown hold.
      if (legacyStateNeedsPersist) commit(records);
    }
    if (repaired) for (const id of repairedIds) {
      try { rmSync(confirmationFile(id), { force: true }); } catch { /* durable receipt already saved */ }
    }
  } else if (legacyStateNeedsPersist) commit(records);
  function update(id, patch) {
    const old = records.get(id);
    if (!old) throw new Error('missing durable task');
    const next = new Map(records);
    next.set(id, { ...old, ...patch });
    commit(next);
    if (!pending(next.get(id))) incompleteOutbox.delete(id);
    return next.get(id);
  }
  function accepted(msg, scope) {
    if (!validScope(scope)) throw new Error('cannot bind a file task without current WeChat identity');
    const id = safeId(msg);
    if (!isKey(id) || msg.message_id == null || !msg.from_user_id) throw new Error('invalid file task identity');
    const prior = records.get(id);
    if (prior) return { record: prior, fresh: false };
    const at = now();
    const next = new Map(records);
    const evicted = [];
    for (const r of next.values()) {
      if (waiting(r) && !active.has(r.id) && r.expiresAt <= at) next.set(r.id, { ...r, state: 'expired' });
      if (next.size >= limit && !waiting(next.get(r.id)) && r.state !== 'sending' && !active.has(r.id)) {
        next.delete(r.id); evicted.push(r.id);
      }
    }
    if (next.size >= limit) throw new Error('durable file journal is full of live tasks');
    const staleOutbox = outboxStamp(replyFile(id));
    if (staleOutbox === null) throw new Error('file_reply_baseline_unavailable');
    const receipt = allocateTaskReceipt(next, scope, id);
    const jobToken = randomUUID();
    const serialized = JSON.stringify({ ...msg, file_task: { receipt, job_token: jobToken } });
    if (Buffer.byteLength(serialized) > maxJson) throw new Error('file task exceeds durable request size limit');
    const inputIds = [...new Set((msg.message_ids?.length ? msg.message_ids : [msg.message_id])
      .filter(v => v != null).map(String))];
    const record = { id, receipt, owner: scope.owner, botTail: scope.botTail, fileBinding: scope.fileBinding, inputIds,
      conversation: conversationOf(msg, scope.fileBinding), fromUser: msg.from_user_id, jobToken,
      state: 'waiting', publication: 'new', staleOutbox,
      acceptedAt: at, expiresAt: at + timeoutMs + lateMs };
    // A private copy survives a process exit before the request is offered.
    next.set(id, record);
    commit(next, () => writeFileAtomic(requestFile(id), serialized));
    for (const oldId of evicted) {
      signatures.delete(oldId);
      incompleteOutbox.delete(oldId);
      for (const path of [requestFile(oldId), claimFile(oldId), cancelAckFile(oldId), confirmationFile(oldId)]) {
        try { rmSync(path, { force: true }); } catch { /* keep user artifacts */ }
      }
    }
    return { record, fresh: true };
  }

  function boundRequest(r, request) {
    if (!request || request.from_user_id !== r.fromUser || safeId(request) !== r.id
      || (r.jobToken && request.file_task?.job_token !== r.jobToken)
      || !savedFileConversationMatches(r, request)) return null;
    return request;
  }

  function taskRouteIs(r, message) {
    if (!r || message?.from_user_id !== r.fromUser) return false;
    const current = conversationOf(message, r.fileBinding);
    if (r.conversation !== undefined) return r.conversation === current;
    // A legacy record can prove its original route from its saved exact request.
    const original = boundRequest(r, readRegular(requestFile(r.id)));
    return Boolean(original) && conversationOf(original, r.fileBinding) === current;
  }

  function restoreInbox(r) {
    const request = boundRequest(r, readRegular(requestFile(r.id)));
    if (!request) return null;
    if (r.conversation === undefined) r = update(r.id, { conversation: conversationOf(request, r.fileBinding) });
    const file = inboxFile(r.id);
    if (existsSync(file) && !boundRequest(r, readRegular(file))) return null;
    // A producer may remove the public input when it takes work. A staged
    // file on the same volume is positive evidence that rename never offered
    // it; a missing file is not. Never blindly offer an old job twice.
    if (r.publication === 'new') {
      if (existsSync(file)) { update(r.id, { publication: 'offered' }); return request; }
      writeFileAtomic(stagedFile(r.id), JSON.stringify(request));
      r = update(r.id, { publication: 'staged' });
    }
    if (r.publication === 'staged') {
      const staged = stagedFile(r.id);
      if (existsSync(staged)) {
        if (!boundRequest(r, readRegular(staged))) return null;
        if (!existsSync(file)) renameSync(staged, file);
        else rmSync(staged, { force: true });
      }
      update(r.id, { publication: 'offered' });
    }
    return request;
  }

  function currentReply(id) {
    const path = replyFile(id);
    const stale = records.get(id)?.staleOutbox;
    const incomplete = incompleteOutbox.get(id);
    const current = stale || incomplete ? outboxStamp(path) : undefined;
    if ((stale && (!current || current === stale)) || current === '') {
      incompleteOutbox.delete(id);
      return null;
    }
    if (incomplete && current && incomplete.stamp === current && incomplete.retryAt > performance.now()) return null;
    // A normal ready/missing file keeps the existing stable read path. Only malformed JSON backs off.
    const body = readStableRegularText(path, maxJson, { fatalUtf8: true });
    if (body === null) { incompleteOutbox.delete(id); return null; }
    try {
      const reply = JSON.parse(body);
      incompleteOutbox.delete(id);
      return reply;
    } catch {
      const after = outboxStamp(path);
      if (after) incompleteOutbox.set(id, { stamp: after, retryAt: current === after ? performance.now() + 500 : 0 });
      else incompleteOutbox.delete(id);
      return null;
    }
  }

  function matchesFailure(r, raw) {
    return Boolean(r.jobToken && raw?.task_failure === true && raw.receipt === r.receipt && raw.job_token === r.jobToken);
  }

  function agentFailure() {
    return { state: 'failed', diagnostic: { stage: 'producer', http: 0, reason: 'producer_failed' } };
  }

  function readyReply(id, raw = currentReply(id)) {
    const reply = raw?.task_failure === true ? null : completeReply(raw);
    if (!reply) { signatures.delete(id); return null; }
    const files = localMediaPaths(reply);
    if (!files.length) return reply;
    let key;
    try {
      key = JSON.stringify(files.map(path => {
        const f = lstatSync(path, { bigint: true });
        if (!f.isFile() || f.size <= 0n) throw new Error('output not complete');
        return [path, f.dev, f.ino, f.size, f.mtimeNs, f.ctimeNs].map(String);
      }));
    } catch { signatures.delete(id); return null; }
    const seen = signatures.get(id);
    if (!seen || seen.key !== key) {
      signatures.set(id, { key, since: monotonicNow() }); return null;
    }
    return monotonicNow() - seen.since >= 100 ? reply : null;
  }

  function producerPatch(r) {
    if (!r.jobToken || !(pending(r) || r.state === 'stopped')) return null;
    if (pending(r) && matchesFailure(r, currentReply(r.id))) return agentFailure();
    const signal = readRegular(progressFile(r.id));
    const matches = value => value?.job_token === r.jobToken && value.receipt === r.receipt;
    if (r.state === 'stopped') {
      if (typeof r.cancelId !== 'string' || !r.cancelId) return null;
      const ack = readRegular(cancelAckFile(r.id));
      return [ack, signal].some(value => matches(value) && value.state === 'canceled' && value.cancel_id === r.cancelId)
        ? { state: 'canceled' } : null;
    }
    if (!matches(signal)) return null;
    if (signal.state === 'failed') {
      return agentFailure();
    } else if (r.state === 'waiting' && signal.state === 'running') {
      return { state: 'running', startedAt: now() };
    }
    return null;
  }

  function syncProducer(r) {
    const patch = producerPatch(r);
    return patch ? update(r.id, patch) : r;
  }

  function claimLateReply(scope, allowed) {
    for (let r of records.values()) {
      if (!pending(r) || active.has(r.id)) continue;
      if (!scopeIs(r, scope) || !allowed(r.fromUser) || r.expiresAt <= now()) {
        update(r.id, { state: 'expired' }); continue;
      }
      r = syncProducer(r);
      if (!pending(r)) continue;
      const msg = restoreInbox(r);
      const reply = readyReply(r.id);
      if (!msg || !reply) continue;
      active.add(r.id);
      return { msg, reply };
    }
    return null;
  }

  function* ownerTasks(scope, message, receipt = '') {
    // The bridge always supplies the authenticated iLink inbound message for
    // commands. Omitting it is only for internal diagnostics.
    if (!validScope(scope) || (message && message.from_user_id !== scope.owner)) return;
    const chat = message ? conversationOf(message, scope.fileBinding) : '';
    if (message && !chat) return;
    for (const r of [...records.values()].reverse()) {
      if (!scopeIs(r, scope) || r.fromUser !== scope.owner || (receipt && receipt !== r.receipt)) continue;
      const legacyChat = r.conversation === undefined
        ? conversationOf(boundRequest(r, readRegular(requestFile(r.id))), scope.fileBinding) : r.conversation;
      if (message && chat !== legacyChat) continue;
      yield r;
    }
  }

  function lookup(scope, receipt, message) {
    const matches = ownerTasks(scope, message, receipt);
    const first = matches.next().value ?? null;
    return first && receipt && !matches.next().done ? ambiguousTask : first;
  }

  function visible(r) {
    if (pending(r) && r.expiresAt <= now()) return 'expired';
    return r.state;
  }

  function statusText(r) {
    const state = visible(r);
    const label = state === 'failed' && r.diagnostic?.reason === 'producer_failed'
      ? '已明确失败（后端报告），未向微信提交' : statusLabel[state] || statusLabel.unknown;
    const partial = state === 'unknown' && r.confirmedParts > 0 ? '（已有 ' + r.confirmedParts + ' 部分获确认）' : '';
    return r.receipt + '：' + label + partial + '。';
  }

  function statusDetail(r) {
    const summary = statusText(r);
    const state = visible(r);
    if (state === 'unknown' && r.localConfirmationSaved === true) {
      return summary + '\n微信回执曾在本地暂存，主记录仍待核对。请不要重新发送。';
    }
    if (state === 'failed' || state === 'unknown') {
      const hint = (state === 'failed' ? failedStatusHints : unknownStatusHints).get(r.diagnostic?.reason);
      return hint ? summary + '\n' + hint : summary;
    }
    if (state !== 'confirmed' && !activeTaskStates.has(state)) return summary;
    const checkedAt = now();
    const duration = taskDuration(r.acceptedAt, state === 'confirmed' ? r.confirmedAt : checkedAt, checkedAt);
    if (!duration) return summary;
    return summary + '\n' + (state === 'confirmed' ? '接单到微信上游确认' : '接单至今') + duration + '。';
  }

  function taskDuration(start, end, checkedAt, compact = false) {
    if (!Number.isSafeInteger(start) || start <= 0 || !Number.isSafeInteger(end)
        || end < start || end > checkedAt) return '';
    const seconds = Math.floor((end - start) / 1000);
    if (!seconds) return '不足 1 秒';
    if (compact && seconds >= 3600) {
      const minutes = Math.floor(seconds % 3600 / 60);
      return '约 ' + Math.floor(seconds / 3600) + ' 小时' + (minutes ? ' ' + minutes + ' 分钟' : '');
    }
    if (compact && seconds >= 60) return '约 ' + Math.floor(seconds / 60) + ' 分钟';
    return '约 ' + seconds + ' 秒';
  }

  function publishStop(r) {
    // A cancel state is already durable. No sidecar failure can enable a
    // send. Existing producers need not implement this optional request.
    try {
      if (r.jobToken && (readRegular(cancelFile(r.id))?.cancel_id !== r.cancelId)) {
        writeFileAtomic(cancelFile(r.id), JSON.stringify({ receipt: r.receipt, job_token: r.jobToken, cancel_id: r.cancelId }));
      }
      for (const path of [inboxFile(r.id), stagedFile(r.id)]) {
        if (boundRequest(r, readRegular(path))) rmSync(path, { force: true });
      }
    } catch { /* preserve terminal state; status/restart may reconcile locally */ }
  }

  function refreshForStatus(r) {
    if (r.state === 'stopped') publishStop(r);
    if (visible(r) === 'expired') return r;
    r = syncProducer(r);
    if ((r.state === 'waiting' || r.state === 'running') && readyReply(r.id)) {
      r = update(r.id, { state: 'ready', readyAt: now() });
    }
    return r;
  }

  for (const r of records.values()) if (r.state === 'stopped') publishStop(r);

  return {
    name: 'file',
    async onMessage(msg, { scope, onAccepted } = {}) {
      const { record: r, fresh } = accepted(msg, scope);
      if (!scopeIs(r, scope) || !taskRouteIs(r, msg)) throw fileTaskRouteError();
      if (!pending(r) || active.has(r.id)) return null;
      active.add(r.id);
      try {
        if (!restoreInbox(r)) throw new Error('durable task request is unavailable');
        if (fresh && onAccepted) void Promise.resolve(onAccepted(msg, r.receipt)).catch(() => {});
        const deadline = performance.now() + Math.min(timeoutMs, 350);
        while (performance.now() < deadline) {
          const current = records.get(r.id);
          if (!pending(current)) break;
          const raw = currentReply(r.id);
          if (matchesFailure(current, raw)) { update(r.id, agentFailure()); break; }
          const reply = readyReply(r.id, raw);
          if (reply) return reply;
          await delay(pollMs);
        }
        return { [fileReplyTimedOut]: true };
      } catch (err) { active.delete(r.id); throw err; }
    },
    deferLateReply(msg) {
      const id = safeId(msg);
      if (taskRouteIs(records.get(id), msg)) active.delete(id);
    },
    admitted(msg, scope) {
      if (msg.message_id == null) return false;
      return [...records.values()].some(r => scopeIs(r, scope)
        && (r.inputIds?.includes(String(msg.message_id)) || (!r.inputIds && r.id === safeId(msg)))
        && taskRouteIs(r, msg));
    },
    supersede(msg) {
      const id = safeId(msg);
      const original = records.get(id);
      if (!taskRouteIs(original, msg)) return;
      try { if (pending(original)) update(id, { state: 'superseded' }); }
      finally { active.delete(id); }
    },
    hasReadyLateReply() {
      for (const r of records.values()) {
        if (!pending(r) || active.has(r.id) || r.expiresAt <= now()) continue;
        if (r.publication === 'new' || r.publication === 'staged') return true;
        const raw = currentReply(r.id);
        if (matchesFailure(r, raw) || readyReply(r.id, raw)) return true;
      }
      return false;
    },
    claimLateReply,
    async attempt(msg, reply, send) {
      const id = safeId(msg);
      const r = records.get(id);
      // A foreign route must not even release the original job's active-send marker.
      if (r && !taskRouteIs(r, msg)) throw fileTaskRouteError();
      try {
        if (r?.state === 'stopped' || r?.state === 'canceled') return { state: r.state };
        if (!r || !pending(r) || !active.has(id)) return { state: 'unknown' };
        update(id, { state: 'preparing', readyAt: r.readyAt ?? now() });
        let submitted = false;
        let localConfirmationSaved = false;
        try {
          const beforePrepare = () => {
            if (records.get(id)?.state !== 'preparing') throw new Error('file_submission_not_allowed');
          };
          const meta = await send(msg, reply, { retries: 0, fileBinding: r.fileBinding, beforePrepare, beforeSend() {
            if (!submitted) {
              beforePrepare();
              update(id, { state: 'sending', submittedAt: now() });
              submitted = true;
            }
          } });
          const current = records.get(id);
          if (current.state === 'stopped' || current.state === 'canceled') return { state: current.state };
          if (!submitted || !hasConfirmedMessageId(meta)) {
            const state = submitted ? 'unknown' : 'failed';
            const diagnostic = submitted ? { stage: 'submit', http: 0, reason: 'send_not_confirmed' } : null;
            update(id, { state, diagnostic });
            return { state, diagnostic, meta };
          }
          const upstreamId = String(meta.message_id), confirmedAt = now();
          try { update(id, { state: 'confirmed', confirmedAt, upstreamId }); }
          catch (error) {
            const note = confirmationNote(records.get(id), upstreamId, confirmedAt);
            if (note) {
              try {
                writeFileAtomic(confirmationFile(id), JSON.stringify(note), { retryWindowsSharing: true });
                localConfirmationSaved = true;
              }
              catch { /* Preserve the existing submitted-but-unknown decision. */ }
            }
            throw error;
          }
          try {
            for (const path of [replyFile(id), progressFile(id), inboxFile(id), requestFile(id), claimFile(id)]) rmSync(path, { force: true });
          } catch { /* confirmation is already durable; cleanup failure cannot justify another send */ }
          return { state: 'confirmed', meta };
        } catch (error) {
          const current = records.get(id);
          if (current.state === 'stopped' || current.state === 'canceled') return { state: current.state };
          const state = submitted && !error?.fileWasNotSubmitted ? 'unknown' : 'failed';
          const diagnostic = error?.fileDeliveryDiagnostic
            ?? { stage: submitted ? 'submit' : 'prepare', http: 0, reason: 'unclassified' };
          const confirmedParts = error?.sent_chunks?.length || 0;
          update(id, { state, diagnostic, confirmedParts, ...(localConfirmationSaved ? { localConfirmationSaved } : {}) });
          return { state, diagnostic, localConfirmationSaved, meta: confirmedParts ? { sent_chunks: error.sent_chunks } : null };
        }
      } finally { active.delete(id); signatures.delete(id); }
    },
    help(scope, message) {
      if (!isCurrentOwnerChat(scope, message)) return '';
      return [
        '微信桥命令（当前私聊，不唤醒助手）',
        '/bridge doctor：确认桥收到当前检查，查看原私聊待处理和需核对的任务数。',
        '/bridge timing：查看原私聊中已确认回传的用时样本。',
        '/tasks：查看最近 5 个文件任务；例如 /tasks 2 可翻页。',
        '/tasks active：只看待处理；/tasks attention：只看需核对；/tasks done：只看已确认回传。',
        '/status F-任务号：查接单、回传、失败或结果不明。',
        '/cancel F-任务号：停止等待和自动回传；后端可能仍继续。',
        '/ai test：只试下一条消息，不调用模型。',
        '/ai deepseek-test：已配置时试跑 DeepSeek；两分钟内发下一条短文本会计费。',
        '/ai status：查看本私聊待用的测试，不消耗机会或调用模型。',
        '/ai cancel：关闭本私聊未使用的一次性测试。',
      ].join('\n');
    },
    doctor(scope, message) {
      if (!isCurrentOwnerChat(scope, message)) return '';
      let active = 0, attention = 0;
      for (const job of ownerTasks(scope, message)) {
        if (!validReceipt.test(job.receipt ?? '')) continue;
        const state = visible(job);
        if (activeTaskStates.has(state)) active++;
        else if (attentionTaskStates.has(state)) attention++;
      }
      const heartbeat = inspectFileWorkerHeartbeat(dirname(journalDir), { now });
      const seconds = DEFAULT_WORKER_HEARTBEAT_AGE_MS / 1000;
      const notice = {
        fresh: '文件助手心跳：当前绑定最近 ' + seconds + ' 秒收到本地报告。',
        stale: '文件助手心跳：当前绑定超过 ' + seconds + ' 秒没有新报告。',
        unverified: '文件助手心跳：当前绑定的本地记录无法核对。',
      }[heartbeat.state];
      return ['微信桥已收到这条检查消息，并核对了当前私聊绑定。',
        '当前私聊：' + active + ' 个待处理，' + attention + ' 个需核对。',
        ...(notice ? [notice] : []),
        '这不能确认助手在线；需要核对任务可发 /tasks attention。'].join('\n');
    },
    timing(scope, message) {
      if (!isCurrentOwnerChat(scope, message)) return '';
      const checkedAt = now();
      const measured = [];
      for (const { state, acceptedAt, confirmedAt } of ownerTasks(scope, message)) {
        if (state !== 'confirmed' || !Number.isSafeInteger(acceptedAt) || !Number.isSafeInteger(confirmedAt)
            || acceptedAt <= 0 || confirmedAt < acceptedAt || confirmedAt > checkedAt) continue;
        measured.push({ confirmedAt, ms: confirmedAt - acceptedAt });
      }
      if (!measured.length) return '当前私聊回传时间：暂时没有可核对的已确认样本。';
      const values = measured.sort((a, b) => b.confirmedAt - a.confirmedAt).slice(0, recentTimingCount)
        .map(item => item.ms).sort((a, b) => a - b);
      const mid = Math.floor(values.length / 2);
      const median = values.length % 2 ? values[mid] : values[mid - 1] + (values[mid] - values[mid - 1]) / 2;
      const seconds = value => (value / 1000).toFixed(1) + ' 秒';
      return [
        '当前私聊回传时间（接单到微信上游确认；已确认样本 ' + values.length + '）',
        '中位 ' + seconds(median) + '，最慢 ' + seconds(values.at(-1)) + '。',
        '不是模型用时，也不代表手机已读。',
      ].join('\n');
    },
    tasks(scope, message, filter = '', page = 1) {
      if (!isCurrentOwnerChat(scope, message)) return '';
      if (filter === 'help' || !Number.isInteger(page) || page < 1 || page > recentTaskMaxPage) {
        return '请使用 /tasks、/tasks active（待处理）、/tasks attention（需核对）或 /tasks done（已确认回传），可在末尾加页码。';
      }
      const rows = [];
      const offset = (page - 1) * recentTaskLimit;
      const checkedAt = now();
      let slots = 0, more = false;
      // Reflect only a matched Agent signal, without opening artifacts or changing tasks.
      for (const job of ownerTasks(scope, message)) {
        if (!validReceipt.test(job.receipt ?? '')) continue;
        const recorded = visible(job);
        if (filter === 'attention' && !attentionTaskStates.has(recorded)) continue;
        if (filter === 'active' && !activeTaskStates.has(recorded)) continue;
        if (filter === 'done' && recorded !== 'confirmed') continue;
        const slot = slots++;
        if (slot < offset) continue;
        if (slot >= offset + recentTaskLimit) { more = true; break; }
        // Only read producer evidence for selected rows; skipped pages don't open reply files.
        const patch = recorded === 'expired' || filter === 'attention' || filter === 'done' ? null : producerPatch(job);
        const current = patch ? { ...job, ...patch } : job;
        if (filter === 'active' && (patch?.state === 'failed' || visible(current) === 'expired')) continue;
        const summary = statusText(current);
        const duration = filter === 'active' ? taskDuration(current.acceptedAt, checkedAt, checkedAt, true) : '';
        rows.push(duration ? summary.slice(0, -1) + '（接单至今' + duration + '）。' : summary);
      }
      const label = filter === 'active' ? '待处理' : filter === 'attention' ? '需核对' : filter === 'done' ? '已确认回传' : '';
      const command = '/tasks' + (filter ? ' ' + filter : '');
      const nav = [];
      if (page > 1) nav.push('上一页：' + command + ' ' + (page - 1));
      if (more) nav.push('更多：' + command + ' ' + (page + 1));
      if (!rows.length) {
        const empty = page > 1 ? '这一页没有可查看的文件任务。' : '当前私聊暂时没有' + (label || '可查看') + '的文件任务。';
        return [empty, ...nav].join('\n');
      }
      const heading = (label || '最近') + '的文件任务（最新在前，' + (page > 1 ? '第 ' + page + ' 页，' : '') + '最多 5 条）';
      return [heading, ...rows, '详情：/status F-任务号', ...nav].join('\n');
    },
    status(scope, receipt = '', message) {
      const job = lookup(scope, receipt, message);
      if (job === ambiguousTask) return ambiguousNotice;
      return job ? statusDetail(refreshForStatus(job)) : missingNotice;
    },
    cancel(scope, receipt, message) {
      if (!message || !conversationOf(message, scope?.fileBinding) || message.from_user_id !== scope?.owner) return missingNotice;
      if (!receipt) return '请用 /cancel F-任务号，先用 /status 查找你的任务。';
      let job = lookup(scope, receipt, message);
      if (job === ambiguousTask) return ambiguousNotice;
      if (!job) return missingNotice;
      job = refreshForStatus(job);
      if (!waiting(job) || visible(job) === 'expired') return statusText(job);
      const stopped = update(job.id, { state: 'stopped', cancelId: randomUUID(), stoppedAt: now() });
      publishStop(stopped);
      return statusText(stopped);
    },
  };
}
