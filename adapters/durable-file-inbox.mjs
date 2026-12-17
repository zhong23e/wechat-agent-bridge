// Durable ordinary file jobs. Only this bridge's own journal can authorize recovery.
import { createHash } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { hasConfirmedMessageId, writeFileAtomic } from '../src/fs-utils.mjs';
import { fileReplyTimedOut, normalizeReply, safeId } from './file-inbox.mjs';

const isKey = (id) => typeof id === 'string' && /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,179}$/.test(id);
const waiting = (r) => r.state === 'waiting' || r.state === 'ready';
const scopeIs = (r, s) => r.owner === s?.owner && r.botTail === s?.botTail
  && (r.fileBinding || '') === (s?.fileBinding || '');
const maxJson = 2 * 1024 * 1024;
const delay = (ms) => new Promise(resolve => setTimeout(resolve, ms));
const validScope = (s) => Boolean(s?.owner && s?.botTail);
const recordState = (r) => r.state === 'sending' ? 'unknown' : r.state;
const statusLabel = {
  waiting: '已接单，等待完整回件',
  ready: '回件已就绪，等待投递',
  confirmed: '微信上游已确认（不代表手机已读）',
  failed: '已明确失败，未向微信提交',
  unknown: '发送结果不明，请先核对微信，不自动重发',
  expired: '已过期，未发送',
  superseded: '已合并到较新的任务',
};

export function parseFileStatus(msg) {
  if (msg?.media?.length || msg?.quoted_message || msg?.ref_msg || msg?.quote_msg_id || msg?.voice_text
    || (Array.isArray(msg?.item_list) && msg.item_list.some(item => Number(item?.type) !== 1)) || typeof msg?.text !== 'string') return null;
  const m = /^\/status(?:[ \t]+(F-[A-Fa-f0-9]{10}))?[ \t]*$/i.exec(msg.text.trim());
  return m ? { receipt: m[1]?.toUpperCase() ?? '' } : null;
}

function readRegular(path) {
  try {
    const info = lstatSync(path);
    if (!info.isFile() || info.size > maxJson) return null;
    return JSON.parse(readFileSync(path, 'utf8'));
  } catch { return null; }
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
  const index = join(journalDir, 'index.json');
  for (const path of [inbox, outbox, journalDir]) mkdirSync(path, { recursive: true, mode: 0o700 });
  const persisted = readRegular(index);
  if (existsSync(index) && (!Array.isArray(persisted) || persisted.some(r => !r || !isKey(r.id)))) {
    throw new Error('invalid durable file journal; refusing to infer pending jobs');
  }
  let records = new Map((persisted ?? []).map(r => [r.id, { ...r, state: recordState(r) }]));
  const active = new Set();
  const signatures = new Map();
  const requestFile = (id) => join(journalDir, id + '.request.json');
  const inboxFile = (id) => join(inbox, id + '.json');
  const replyFile = (id) => join(outbox, id + '.reply.json');
  function commit(next) {
    writeFileAtomic(index, JSON.stringify([...next.values()]));
    records = next;
  }
  if ((persisted ?? []).some(x => x.state === 'sending')) commit(records);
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
    const serialized = JSON.stringify(msg);
    if (Buffer.byteLength(serialized) > maxJson) throw new Error('file task exceeds durable request size limit');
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
    const record = { id, receipt, owner: scope.owner, botTail: scope.botTail, fileBinding: scope.fileBinding,
      fromUser: msg.from_user_id,
      state: 'waiting', acceptedAt: at, expiresAt: at + timeoutMs + lateMs };
    // The private response context already exists in the normal inbox payload.
    // A private workspace copy makes a crash between admission and inbox publication recoverable.
    writeFileAtomic(requestFile(id), serialized);
    next.set(id, record);
    commit(next);
    for (const oldId of evicted) {
      signatures.delete(oldId);
      try { rmSync(requestFile(oldId), { force: true }); } catch { /* user-visible artifact and inbox remain available */ }
    }
    return { record, fresh: true };
  }

  function restoreInbox(r) {
    const request = readRegular(requestFile(r.id));
    if (!request || request.from_user_id !== r.fromUser || safeId(request) !== r.id) return null;
    const exposed = readRegular(inboxFile(r.id));
    if (exposed && (exposed.from_user_id !== r.fromUser || safeId(exposed) !== r.id)) return null;
    if (!existsSync(inboxFile(r.id))) writeFileAtomic(inboxFile(r.id), JSON.stringify(request));
    return request;
  }

  function readyReply(id) {
    const reply = completeReply(readRegular(replyFile(id)));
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
    // Producers must finish the media before atomically writing the reply JSON.
    // Brief stability also keeps a still-growing file out of the send path.
    return now() - seen.since >= 100 ? reply : null;
  }

  function claimLateReply(scope, allowed) {
    for (const r of records.values()) {
      if (!waiting(r) || active.has(r.id)) continue;
      if (!scopeIs(r, scope) || !allowed(r.fromUser) || r.expiresAt <= now()) {
        update(r.id, { state: 'expired' }); continue;
      }
      const msg = restoreInbox(r);
      const reply = readyReply(r.id);
      if (!msg || !reply) continue;
      active.add(r.id);
      return { msg, reply };
    }
    return null;
  }

  return {
    name: 'file',
    async onMessage(msg, { scope, onAccepted } = {}) {
      const { record: r, fresh } = accepted(msg, scope);
      if (!waiting(r) || !scopeIs(r, scope) || active.has(r.id)) return null;
      active.add(r.id);
      try {
        if (!restoreInbox(r)) throw new Error('durable task request is unavailable');
        if (fresh && onAccepted) void Promise.resolve(onAccepted(msg, r.receipt)).catch(() => {});
        const deadline = now() + Math.min(timeoutMs, 350);
        while (now() < deadline) {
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
      try { if (waiting(records.get(id) ?? {})) update(id, { state: 'superseded' }); }
      finally { active.delete(id); }
    },
    hasReadyLateReply() {
      for (const r of records.values()) {
        if (waiting(r) && !active.has(r.id) && r.expiresAt > now()
          && (!existsSync(inboxFile(r.id)) || readyReply(r.id))) return true;
      }
      return false;
    },
    claimLateReply,
    async attempt(msg, reply, send) {
      const id = safeId(msg);
      const r = records.get(id);
      try {
        if (!r || !waiting(r) || !active.has(id)) return { state: 'unknown' };
        update(id, { state: 'ready', readyAt: now() });
        let submitted = false;
        try {
          const meta = await send(msg, reply, { retries: 0, fileBinding: r.fileBinding, beforeSend() {
            if (!submitted) {
              update(id, { state: 'sending', submittedAt: now() });
              submitted = true;
            }
          } });
          if (!hasConfirmedMessageId(meta)) {
            const state = submitted ? 'unknown' : 'failed';
            const diagnostic = submitted ? { stage: 'submit', http: 0, reason: 'send_not_confirmed' } : null;
            update(id, { state, diagnostic });
            return { state, diagnostic, meta };
          }
          update(id, { state: 'confirmed', confirmedAt: now(), upstreamId: String(meta.message_id) });
          try {
            for (const path of [replyFile(id), inboxFile(id), requestFile(id)]) rmSync(path, { force: true });
          } catch { /* confirmation is already durable; cleanup failure cannot justify another send */ }
          return { state: 'confirmed', meta };
        } catch (error) {
          const state = submitted && !error?.fileWasNotSubmitted ? 'unknown' : 'failed';
          const diagnostic = error?.fileDeliveryDiagnostic
            ?? { stage: submitted ? 'submit' : 'prepare', http: 0, reason: 'unclassified' };
          update(id, { state, diagnostic });
          return { state, diagnostic, meta: error?.sent_chunks?.length ? { sent_chunks: error.sent_chunks } : null };
        }
      } finally { active.delete(id); signatures.delete(id); }
    },
    status(scope, receipt = '') {
      const job = [...records.values()].reverse().find(r => scopeIs(r, scope) && r.fromUser === scope.owner
        && (!receipt || r.receipt === receipt));
      if (!job) return '这个绑定里没有找到你要查的任务。';
      const state = waiting(job) && job.expiresAt <= now() ? 'expired' : recordState(job);
      return job.receipt + '：' + (statusLabel[state] || statusLabel.unknown);
    },
  };
}
