// file-inbox.mjs — universal file adapter. The regular waiter consumes only
// its own reply. A timed-out job can be registered by the bridge after its
// last pre-send recheck; historical inbox/outbox files are not auto-discovered.
import { existsSync, lstatSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { writeFileAtomic } from '../src/fs-utils.mjs';
import { MAX_MEDIA_ATTACHMENTS } from '../src/relay-core.mjs';

export const safeId = (msg) => String(msg.message_id ?? 'noid') + '-' + String(msg.from_user_id || 'unknown').replace(/[^A-Za-z0-9_.-]/g, '_');
const fileScopeDigest = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
export const fileConversationOf = (message, binding) =>
  fileScopeDigest(binding) && message?.file_push_scope?.binding === binding && fileScopeDigest(message.file_push_scope.conversation)
    ? message.file_push_scope.conversation : '';
export const savedFileConversationMatches = (record, message) =>
  record.conversation === undefined || record.conversation === ''
    || record.conversation === fileConversationOf(message, record.fileBinding);
const isSafeLateId = (id) => typeof id === 'string' && /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,179}$/.test(id);
const LATE_GRACE_MS = 15 * 60 * 1000;
const MAX_LATE_JOBS = 256;
const MAX_LATE_JSON_BYTES = 2 * 1024 * 1024;
export const fileReplyTimedOut = Symbol('fileReplyTimedOut');

export function replyFilePaths(reply) {
  return Array.isArray(reply?.file_paths) ? reply.file_paths : reply?.file_path ? [reply.file_path] : [];
}

export function validReplyFilePathList(reply) {
  return reply.file_paths === undefined || (reply.file_path == null && Array.isArray(reply.file_paths)
    && reply.file_paths.length > 0 && reply.file_paths.length <= MAX_MEDIA_ATTACHMENTS
    && reply.file_paths.every(path => typeof path === 'string' && path.trim())
    && new Set(reply.file_paths).size === reply.file_paths.length);
}

export function normalizeReply(reply) {
  if (!reply || typeof reply !== 'object') return null;
  if (!validReplyFilePathList(reply)) return null;
  const text = typeof reply.text === 'string' && reply.text.trim() ? reply.text : undefined;
  const hasPayload = Boolean(
    text || reply.image || reply.image_item || reply.image_path
    || reply.file || reply.file_item || replyFilePaths(reply).length
    || reply.video || reply.video_item || reply.video_path
    || (Array.isArray(reply.items) && reply.items.length)
    || reply.voice || reply.voice_item || reply.voice_path,
  );
  if (!hasPayload) return null;
  const out = { text, image: reply.image };
  for (const key of ['image_item', 'image_path', 'file', 'file_item', 'file_path', 'file_paths', 'file_name', 'video', 'video_item', 'video_path', 'play_length', 'items', 'voice', 'voice_item', 'voice_path']) {
    if (reply[key] !== undefined) out[key] = reply[key];
  }
  return out;
}

function readLateJson(path) {
  try {
    const info = lstatSync(path);
    if (!info.isFile() || info.size > MAX_LATE_JSON_BYTES) return null;
    return JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    // A local agent may still be writing a non-atomic reply.
    return null;
  }
}

function validLateJob(job) {
  return job && isSafeLateId(job.id) && typeof job.fromUser === 'string' && job.fromUser
    && typeof job.messageId === 'string' && job.messageId
    && typeof job.owner === 'string' && job.owner
    && typeof job.botTail === 'string' && job.botTail
    && Number.isSafeInteger(job.expiresAt);
}

export function createFileInboxAdapter({ dir, timeoutMs = 120_000, pollMs = 500, lateStateFile = null } = {}) {
  if (!dir) throw new Error('file-inbox adapter: dir is required');
  const inboxDir = join(dir, 'inbox');
  const outboxDir = join(dir, 'outbox');
  const inboxPath = (id) => join(inboxDir, id + '.json');
  const replyPath = (id) => join(outboxDir, id + '.reply.json');
  mkdirSync(inboxDir, { recursive: true });
  mkdirSync(outboxDir, { recursive: true });
  const saved = lateStateFile ? readLateJson(lateStateFile) : null;
  let late = new Map(Array.isArray(saved)
    ? saved.filter(validLateJob).slice(-MAX_LATE_JOBS).map((job) => [job.id, job])
    : []);
  function saveLate(next) {
    writeFileAtomic(lateStateFile, JSON.stringify([...next.values()]));
    late = next;
  }
  function forgetLate(id) {
    if (!late.has(id)) return;
    const next = new Map(late);
    next.delete(id);
    saveLate(next);
  }
  function removeFiles(id) {
    rmSync(replyPath(id), { force: true });
    rmSync(inboxPath(id), { force: true });
  }

  return {
    name: 'file',
    async onMessage(msg) {
      const id = safeId(msg);
      forgetLate(id);
      const replyFile = replyPath(id);
      writeFileAtomic(inboxPath(id), JSON.stringify(msg, null, 2));
      const deadline = Date.now() + timeoutMs;
      let parseRetries = 0;
      while (Date.now() < deadline) {
        if (existsSync(replyFile)) {
          let reply = null;
          let parsedOk = false;
          try {
            reply = JSON.parse(readFileSync(replyFile, 'utf8'));
            parsedOk = true;
          } catch {
            parseRetries++;
          }
          if (!parsedOk && parseRetries < 3 && Date.now() + pollMs < deadline) {
            await new Promise((r) => setTimeout(r, pollMs));
            continue;
          }
          removeFiles(id);
          return normalizeReply(reply);
        }
        await new Promise((r) => setTimeout(r, pollMs));
      }
      return lateStateFile ? { [fileReplyTimedOut]: true } : null;
    },
    deferLateReply(msg, scope) {
      const now = Date.now();
      const job = {
        id: safeId(msg), fromUser: msg.from_user_id, messageId: String(msg.message_id ?? ''),
        owner: scope?.owner, botTail: scope?.botTail, expiresAt: now + LATE_GRACE_MS,
      };
      if (!lateStateFile || !validLateJob(job)) return false;
      const next = new Map([...late].filter(([, item]) => item.expiresAt > now));
      next.delete(job.id);
      next.set(job.id, job);
      while (next.size > MAX_LATE_JOBS) next.delete(next.keys().next().value);
      saveLate(next);
      return true;
    },
    hasReadyLateReply() {
      const now = Date.now();
      for (const job of late.values()) {
        if (job.expiresAt > now && existsSync(replyPath(job.id))) return true;
      }
      return false;
    },
    claimLateReply(scope, allowed) {
      const now = Date.now();
      for (const job of late.values()) {
        if (job.expiresAt <= now || job.owner !== scope.owner || job.botTail !== scope.botTail || !allowed(job.fromUser)) {
          forgetLate(job.id);
          continue;
        }
        if (!existsSync(replyPath(job.id))) continue;
        const input = readLateJson(inboxPath(job.id));
        const reply = normalizeReply(readLateJson(replyPath(job.id)));
        if (!reply || !input || input.from_user_id !== job.fromUser
          || String(input.message_id ?? '') !== job.messageId || safeId(input) !== job.id) continue;
        // Persist the claim before I/O. A crash or uncertain receipt must not
        // send a second copy. Files stay available for inspection on failure.
        forgetLate(job.id);
        return { id: job.id, msg: input, reply };
      }
      return null;
    },
    completeLateReply: removeFiles,
  };
}
