// Shared relay-backend resolver. Every local script that talks to the
// relay (start_poller, send_image, qr_via_worker, poll_login) resolves
// its URL through here, so switching backends is one file change:
//   $MUSE_WECHAT_RELAY_DIR/.relay-backend (default ~/workspace/muse-wechat-relay)
// contains either "cloudflare" or "local" (written by switch_relay.sh).
// WORKER_URL env still wins when set (explicit override).
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

export const PROJECT_DIR = process.env.MUSE_WECHAT_RELAY_DIR || join(homedir(), 'workspace', 'muse-wechat-relay');
export const BACKENDS = {
  cloudflare: 'https://muse-wechat-relay.example.workers.dev',
  local: 'http://127.0.0.1:8787',
};

export function backendName() {
  try {
    const name = readFileSync(`${PROJECT_DIR}/.relay-backend`, 'utf8').trim().toLowerCase();
    if (BACKENDS[name]) return name;
    console.error(`invalid .relay-backend value: ${JSON.stringify(name)}, falling back to cloudflare`);
  } catch (e) {
    if (e.code !== 'ENOENT') console.error(`read .relay-backend failed: ${e.message}, falling back to cloudflare`);
  }
  return 'cloudflare';
}

export function backendUrl() {
  if (process.env.WORKER_URL) return process.env.WORKER_URL.replace(/\/+$/, '');
  return BACKENDS[backendName()];
}
