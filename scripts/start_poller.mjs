// Starts poller.mjs with the relay token read from .relay-token (0600).
// Token never appears in command lines or logs.
// The relay URL comes from .relay-backend (cloudflare|local) via
// relay-config.mjs — switch_relay.sh flips it, no code change needed.
import { readFileSync, openSync, closeSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { backendUrl, backendName, PROJECT_DIR } from './relay-config.mjs';
import { join } from 'node:path';
const token = readFileSync(join(PROJECT_DIR, '.relay-token'), 'utf8').trim();
const LOG_FILE = join(PROJECT_DIR, 'poller.log');
// Speed follows the backend (design note): local (VM) has no KV
// quota, so poll at max speed day and night (no night sleep); Cloudflare
// keeps the original 60s night sleep to conserve KV writes.
const nightSleep = backendName() === 'local' ? '0' : '60000';
const logFd = openSync(LOG_FILE, 'a', 0o600);
const child = spawn('node', [join(PROJECT_DIR, 'poller.mjs')], {
  env: { ...process.env, WORKER_URL: backendUrl(), RELAY_TOKEN: token, POLL_MS: '2000', POLL_NIGHT_SLEEP_MS: nightSleep },
  stdio: ['ignore', logFd, logFd],
  detached: true,
});
child.on('error', (e) => {
  console.error(new Date().toISOString(), 'failed to spawn poller:', e.message);
  process.exitCode = 1;
});
closeSync(logFd);
child.unref();
console.log('poller pid:', child.pid, 'backend:', backendName(), backendUrl());
