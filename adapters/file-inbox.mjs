// file-inbox.mjs — universal file adapter. Any agent that can read and
// write files can plug in: the bridge drops each message as
// inbox/<id>.json; the agent claims it, writes outbox/<id>.reply.json
// with {"text": "..."} (and/or image_path, file_path, video_path, image,
// file_item, video_item, items), and the bridge sends it.
// No reply within timeoutMs -> treated as handled-without-reply (the
// inbox file is left in place for the agent to find later; it is NOT
// redelivered, so agents must not rely on replays).
import { existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { writeFileAtomic } from '../src/fs-utils.mjs';

const safeId = (msg) => `${msg.message_id ?? 'noid'}-${String(msg.from_user_id || 'unknown').replace(/[^A-Za-z0-9_.-]/g, '_')}`;

function normalizeReply(reply) {
  if (!reply || typeof reply !== 'object') return null;
  const hasPayload = Boolean(
    reply.text || reply.image || reply.image_item || reply.image_path
    || reply.file || reply.file_item || reply.file_path
    || reply.video || reply.video_item || reply.video_path
    || (Array.isArray(reply.items) && reply.items.length)
    || reply.voice || reply.voice_path,
  );
  if (!hasPayload) return null;
  const out = { text: reply.text, image: reply.image };
  for (const key of ['image_item', 'image_path', 'file', 'file_item', 'file_path', 'file_name', 'video', 'video_item', 'video_path', 'play_length', 'items', 'voice', 'voice_path']) {
    if (reply[key] !== undefined) out[key] = reply[key];
  }
  return out;
}

export function createFileInboxAdapter({ dir, timeoutMs = 120_000, pollMs = 500 } = {}) {
  if (!dir) throw new Error('file-inbox adapter: dir is required');
  const inboxDir = join(dir, 'inbox');
  const outboxDir = join(dir, 'outbox');
  mkdirSync(inboxDir, { recursive: true });
  mkdirSync(outboxDir, { recursive: true });

  return {
    name: 'file',
    async onMessage(msg) {
      const id = safeId(msg);
      const inboxFile = join(inboxDir, `${id}.json`);
      const replyFile = join(outboxDir, `${id}.reply.json`);
      // Atomic publish: write temp, rename, so the agent never reads
      // a half-written message.
      writeFileAtomic(inboxFile, JSON.stringify(msg, null, 2));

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
            // Tolerate a brief non-atomic write by an external agent before giving up.
            parseRetries++;
          }
          if (!parsedOk && parseRetries < 3 && Date.now() + pollMs < deadline) {
            await new Promise((r) => setTimeout(r, pollMs));
            continue;
          }
          rmSync(replyFile, { force: true });
          rmSync(inboxFile, { force: true });
          return normalizeReply(reply);
        }
        await new Promise((r) => setTimeout(r, pollMs));
      }
      return null;
    },
  };
}
