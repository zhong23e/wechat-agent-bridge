// muse.mjs — Muse adapter (the original behaviour, kept compatible).
// Appends each message to .inbox-seen.jsonl with replied:false; Muse's
// keeper loop reads that file and replies through POST /send itself,
// so onMessage returns null (bridge sends nothing).
import { appendFileSync, mkdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

export function createMuseAdapter({ projectDir } = {}) {
  const dir = projectDir
    || process.env.MUSE_WECHAT_RELAY_DIR
    || join(homedir(), 'workspace', 'muse-wechat-relay');
  mkdirSync(dir, { recursive: true });
  const seenFile = join(dir, '.inbox-seen.jsonl');
  return {
    name: 'muse',
    async onMessage(msg) {
      appendFileSync(
        seenFile,
        `${JSON.stringify({ ...msg, replied: false, received_at: Date.now() })}\n`,
        { mode: 0o600 },
      );
      return null;
    },
  };
}
