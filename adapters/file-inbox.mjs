// file-inbox.mjs — universal file adapter. Any agent that can read and
// write files can plug in: the bridge drops each message as
// inbox/<id>.json; the agent claims it, writes outbox/<id>.reply.json
// with {"text": "..."} (or {"image": {...}}), and the bridge sends it.
// No reply within timeoutMs -> treated as handled-without-reply (the
// inbox file is left in place for the agent to find later; it is NOT
// redelivered, so agents must not rely on replays).
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const safeId = (msg) => `${msg.message_id ?? 'noid'}-${String(msg.from_user_id || 'unknown').replace(/[^A-Za-z0-9_.-]/g, '_')}`;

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
      const tmp = `${inboxFile}.tmp`;
      writeFileSync(tmp, JSON.stringify(msg, null, 2), { mode: 0o600 });
      renameSync(tmp, inboxFile);

      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        if (existsSync(replyFile)) {
          let reply = null;
          try { reply = JSON.parse(readFileSync(replyFile, 'utf8')); } catch { reply = null; }
          rmSync(replyFile, { force: true });
          rmSync(inboxFile, { force: true });
          if (reply && (reply.text || reply.image)) {
            return { text: reply.text, image: reply.image };
          }
          return null;
        }
        await new Promise((r) => setTimeout(r, pollMs));
      }
      return null;
    },
  };
}
