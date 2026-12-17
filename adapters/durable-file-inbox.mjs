// Durable ordinary file jobs. Only this bridge's journal authorizes recovery.
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readFileSync, renameSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { hasConfirmedMessageId, writeFileAtomic } from '../src/fs-utils.mjs';
import { fileReplyTimedOut, normalizeReply, safeId } from './file-inbox.mjs';

const isKey = (id) => typeof id === 'string' && /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,179}$/.test(id);
const digest = (value) => /^[a-f0-9]{64}$/.test(value || '');
const pending = (r) => ['waiting', 'running', 'ready'].includes(r.state);
const waiting = (r) => pending(r) || r.state === 'preparing';
const scopeIs = (r, s) => r.owner === s?.owner && r.botTail === s?.botTail
  && (r.fileBinding || '') === (s?.fileBinding || '');
const conversationOf = (msg, binding) =>
  digest(binding) && msg?.file_push_scope?.binding === binding && digest(msg.file_push_scope.conversation)
    ? msg.file_push_scope.conversation : '';
const maxJson = 2 * 1024 * 1024;
const delay = (ms) => new Promise(resolve => setTimeout(resolve, ms));
const validScope = (s) => Boolean(s?.owner && s?.botTail);
const recordState = (r) => r.state === 'sending' ? 'unknown' : r.state === 'preparing' ? 'ready' : r.state;
const missingNotice = '当前私聊中没有找到你要查的任务。';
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
  if (!isPlainCommand(msg) || !/^\/cancel(?:\s|$)/i.test(msg.text.trim())) return null;
  const m = /^\/cancel[ \t]+(F-[A-Fa-f0-9]{10})[ \t]*$/i.exec(msg.text.trim());
  return { kind: 'cancel', receipt: m?.[1].toUpperCase() ?? '' };
}

function readRegular(path) {
  try {
    const info = lstatSync(path);
    if (!info.isFile() || info.size > maxJson) return null;
    return JSON.parse(readFileSync(path, 'utf8'));
  } catch { return null; }
}

function outboxStamp(path) {
  try {
    const s = lstatSync(path);
    return JSON.stringify([s.dev, s.ino, s.size, s.mtimeMs, s.ctimeMs]);
  } catch { return ''; }
}

function completeReply(raw) {
  const reply = normalizeReply(raw);
  if (!reply) return null;
  for (const key of ['file_path', 'image_path', 'video_path']) {
    if (!reply[key]) continue;
    try { if (typeof reply[key] !== 'string' || !lstatSync(reply[key]).isFile()) return null; }
    catch { return null; }
  }
  return reply;
}

export function createDurableFileInboxAdapter({
  dir, journalDir, timeoutMs = 120_000, lateMs = 900_000, pollMs = 125, now = Date.now, limit = 500,
}) {
  const inbox = join(dir, 'inbox');
  const outbox = join(dir, 'outbox');
  const stage = join(dir, '.inbox-stage');
  const control = join(dir, 'control');
  const index = join(journalDir, 'index.json');
  for (const path of [inbox, outbox, stage, control, journalDir]) mkdirSync(path, { recursive: true, mode: 0o700 });
  const persisted = readRegular(index);
  if (existsSync(index) && (!Array.isArray(persisted) || persisted.some(r => !r || !isKey(r.id)))) {
    throw new Error('invalid durable file journal; refusing to infer pending jobs');
  }
  let records = new Map((persisted ?? []).map(r => [r.id, { ...r, state: recordState(r) }]));
  const active = new Set();
  const signatures = new Map();
  const requestFile = (id) => join(journalDir, id + '.request.json');
  const inboxFile = (id) => join(inbox, id + '.json');
  const stagedFile = (id) => join(stage, id + '.stage');
  const replyFile = (id) => join(outbox, id + '.reply.json');
  const progressFile = (id) => join(outbox, id + '.progress.json');
  const cancelFile = (id) => join(control, id + '.cancel.json');
  function commit(next) {
    writeFileAtomic(index, JSON.stringify([...next.values()]));
    records = next;
  }
  if ((persisted ?? []).some(x => x.state === 'sending' || x.state === 'preparing')) commit(records);
  function update(id, patch) {
    const old = records.get(id);
    if (!old) throw new Error('missing durable task');
    const next = new Map(records);
    next.set(id, { ...old, ...patch });
    commit(next);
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
    const receipt = 'F-' + createHash('sha256').update(JSON.stringify([scope.owner, scope.botTail, id])).digest('hex').slice(0, 10).toUpperCase();
    const jobToken = randomUUID();
    const serialized = JSON.stringify({ ...msg, file_task: { receipt, job_token: jobToken } });
    if (Buffer.byteLength(serialized) > maxJson) throw new Error('file task exceeds durable request size limit');
    const record = { id, receipt, owner: scope.owner, botTail: scope.botTail, fileBinding: scope.fileBinding,
      conversation: conversationOf(msg, scope.fileBinding), fromUser: msg.from_user_id, jobToken,
      state: 'waiting', publication: 'new', staleOutbox: outboxStamp(replyFile(id)),
      acceptedAt: at, expiresAt: at + timeoutMs + lateMs };
    // A private copy survives a process exit before the request is offered.
    writeFileAtomic(requestFile(id), serialized);
    next.set(id, record);
    commit(next);
    for (const oldId of evicted) {
      signatures.delete(oldId);
      try { rmSync(requestFile(oldId), { force: true }); } catch { /* keep user artifacts */ }
    }
    return { record, fresh: true };
  }

  function boundRequest(r, request) {
    if (!request || request.from_user_id !== r.fromUser || safeId(request) !== r.id
      || (r.jobToken && request.file_task?.job_token !== r.jobToken)
      || (r.conversation && r.conversation !== conversationOf(request, r.fileBinding))) return null;
    return request;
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

  function readyReply(id) {
    const path = replyFile(id);
    const stale = records.get(id)?.staleOutbox;
    if (stale && outboxStamp(path) === stale) return null;
    const reply = completeReply(readRegular(path));
    if (!reply) { signatures.delete(id); return null; }
    const files = [reply.file_path, reply.image_path, reply.video_path].filter(Boolean);
    if (!files.length) return reply;
    let key;
    try {
      key = JSON.stringify(files.map(path => {
        const f = lstatSync(path);
        if (!f.isFile() || f.size <= 0) throw new Error('output not complete');
        return [path, f.size, f.mtimeMs];
      }));
    } catch { signatures.delete(id); return null; }
    const seen = signatures.get(id);
    if (!seen || seen.key !== key) {
      signatures.set(id, { key, since: now() }); return null;
    }
    return now() - seen.since >= 100 ? reply : null;
  }

  function syncProducer(r) {
    if (!r.jobToken || !(pending(r) || r.state === 'stopped')) return r;
    const signal = readRegular(progressFile(r.id));
    if (signal?.job_token !== r.jobToken || signal?.receipt !== r.receipt) return r;
    if (r.state === 'stopped') {
      if (signal.state === 'canceled' && signal.cancel_id === r.cancelId) return update(r.id, { state: 'canceled' });
    } else if (signal.state === 'failed') {
      return update(r.id, { state: 'failed', diagnostic: { stage: 'producer', http: 0, reason: 'producer_failed' } });
    } else if (r.state === 'waiting' && signal.state === 'running') {
      return update(r.id, { state: 'running', startedAt: now() });
    }
    return r;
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

  function lookup(scope, receipt, message) {
    // The bridge always supplies the authenticated iLink inbound message for
    // commands. Omitting it is only for internal diagnostics.
    if (!validScope(scope) || (message && message.from_user_id !== scope.owner)) return null;
    const chat = message ? conversationOf(message, scope.fileBinding) : '';
    if (message && !chat) return null;
    for (const r of [...records.values()].reverse()) {
      if (!scopeIs(r, scope) || r.fromUser !== scope.owner || (receipt && receipt !== r.receipt)) continue;
      const legacyChat = r.conversation === undefined
        ? conversationOf(boundRequest(r, readRegular(requestFile(r.id))), scope.fileBinding) : r.conversation;
      if (message && chat !== legacyChat) continue;
      return r;
    }
    return null;
  }

  function visible(r) {
    if (pending(r) && r.expiresAt <= now()) return 'expired';
    return r.state;
  }

  function statusText(r) {
    const state = visible(r);
    const label = statusLabel[state] || statusLabel.unknown;
    const partial = state === 'unknown' && r.confirmedParts > 0 ? '（已有 ' + r.confirmedParts + ' 部分获确认）' : '';
    return r.receipt + '：' + label + partial + '。';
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
      if (!pending(r) || !scopeIs(r, scope) || active.has(r.id)) return null;
      active.add(r.id);
      try {
        if (!restoreInbox(r)) throw new Error('durable task request is unavailable');
        if (fresh && onAccepted) void Promise.resolve(onAccepted(msg, r.receipt)).catch(() => {});
        const deadline = now() + Math.min(timeoutMs, 350);
        while (now() < deadline) {
          if (!pending(records.get(r.id))) break;
          const reply = readyReply(r.id);
          if (reply) return reply;
          await delay(pollMs);
        }
        return { [fileReplyTimedOut]: true };
      } catch (err) { active.delete(r.id); throw err; }
    },
    deferLateReply(msg) { active.delete(safeId(msg)); },
    supersede(msg) {
      const id = safeId(msg);
      try { if (pending(records.get(id) ?? {})) update(id, { state: 'superseded' }); }
      finally { active.delete(id); }
    },
    hasReadyLateReply() {
      for (const r of records.values()) {
        if (pending(r) && !active.has(r.id) && r.expiresAt > now()
          && (r.publication === 'new' || r.publication === 'staged' || readyReply(r.id))) return true;
      }
      return false;
    },
    claimLateReply,
    async attempt(msg, reply, send) {
      const id = safeId(msg);
      const r = records.get(id);
      try {
        if (r?.state === 'stopped' || r?.state === 'canceled') return { state: r.state };
        if (!r || !pending(r) || !active.has(id)) return { state: 'unknown' };
        update(id, { state: 'preparing', readyAt: r.readyAt ?? now() });
        let submitted = false;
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
          update(id, { state: 'confirmed', confirmedAt: now(), upstreamId: String(meta.message_id) });
          try {
            for (const path of [replyFile(id), progressFile(id), inboxFile(id), requestFile(id)]) rmSync(path, { force: true });
          } catch { /* confirmation is already durable; cleanup failure cannot justify another send */ }
          return { state: 'confirmed', meta };
        } catch (error) {
          const current = records.get(id);
          if (current.state === 'stopped' || current.state === 'canceled') return { state: current.state };
          const state = submitted && !error?.fileWasNotSubmitted ? 'unknown' : 'failed';
          const diagnostic = error?.fileDeliveryDiagnostic
            ?? { stage: submitted ? 'submit' : 'prepare', http: 0, reason: 'unclassified' };
          const confirmedParts = error?.sent_chunks?.length || 0;
          update(id, { state, diagnostic, confirmedParts });
          return { state, diagnostic, meta: confirmedParts ? { sent_chunks: error.sent_chunks } : null };
        }
      } finally { active.delete(id); signatures.delete(id); }
    },
    status(scope, receipt = '', message) {
      const job = lookup(scope, receipt, message);
      return job ? statusText(refreshForStatus(job)) : missingNotice;
    },
    cancel(scope, receipt, message) {
      if (!message || !conversationOf(message, scope?.fileBinding) || message.from_user_id !== scope?.owner) return missingNotice;
      if (!receipt) return '请用 /cancel F-任务号，先用 /status 查找你的任务。';
      let job = lookup(scope, receipt, message);
      if (!job) return missingNotice;
      job = refreshForStatus(job);
      if (!waiting(job) || visible(job) === 'expired') return statusText(job);
      const stopped = update(job.id, { state: 'stopped', cancelId: randomUUID(), stoppedAt: now() });
      publishStop(stopped);
      return statusText(stopped);
    },
  };
}
