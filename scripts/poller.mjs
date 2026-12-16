// poller.mjs — claims messages from the relay into .inbox-seen.jsonl.
//
// Started by start_poller.mjs (which injects RELAY_TOKEN via env, so the
// token never appears on a command line). Loop:
//   POST /poll            -> relay long-polls iLink, persists to its inbox
//   GET  /inbox?ack=1     -> claim everything, append here with replied:false
// The keeper/replier reads .inbox-seen.jsonl; stdout is only a heartbeat
// log (counts, never message text, never tokens).
//
// Env: WORKER_URL, RELAY_TOKEN, POLL_MS (default 2000),
//      POLL_NIGHT_SLEEP_MS (Beijing 00:00-08:00 sleep; 0 = never sleep,
//      used on the local backend which has no KV quota to conserve).
import { appendFileSync, mkdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

const PROJECT_DIR = process.env.MUSE_WECHAT_RELAY_DIR
  || join(homedir(), 'workspace', 'muse-wechat-relay');
const WORKER_URL = (process.env.WORKER_URL || 'http://127.0.0.1:8787').replace(/\/+$/, '');
const RELAY_TOKEN = process.env.RELAY_TOKEN || '';
const POLL_MS = Number(process.env.POLL_MS || 2000);
const NIGHT_SLEEP_MS = Number(process.env.POLL_NIGHT_SLEEP_MS || 0);
const SEEN_FILE = join(PROJECT_DIR, '.inbox-seen.jsonl');

if (!RELAY_TOKEN) {
  console.error('RELAY_TOKEN env is required');
  process.exit(1);
}
mkdirSync(PROJECT_DIR, { recursive: true });

let stopping = false;
let wake = null;
process.on('SIGTERM', () => { stopping = true; wake?.(); });
process.on('SIGINT', () => { stopping = true; wake?.(); });

const sleep = (ms) => new Promise((resolve) => {
  if (ms <= 0 || stopping) return resolve();
  const timer = setTimeout(resolve, ms);
  wake = () => { clearTimeout(timer); resolve(); };
});

const beijingHour = () => Number(
  new Intl.DateTimeFormat('en-GB', { hour: 'numeric', hour12: false, timeZone: 'Asia/Shanghai' })
    .format(new Date()),
);

async function call(path, method = 'GET') {
  const res = await fetch(`${WORKER_URL}${path}`, {
    method,
    headers: { authorization: `Bearer ${RELAY_TOKEN}`, 'content-type': 'application/json' },
    body: method === 'POST' ? '{}' : undefined,
  });
  let data = null;
  try { data = await res.json(); } catch { /* handled by caller via status */ }
  return { status: res.status, data };
}

console.log(new Date().toISOString(), `poller started -> ${WORKER_URL}`);

while (!stopping) {
  try {
    if (NIGHT_SLEEP_MS > 0 && beijingHour() < 8) {
      await sleep(NIGHT_SLEEP_MS);
      continue;
    }
    const poll = await call('/poll', 'POST');
    if (poll.status === 409 || poll.data?.error === 'not_logged_in'
        || poll.data?.error === 'session_expired') {
      // Logged out: back off a minute. Re-login is a human decision;
      // never auto-issue a QR code from here.
      console.log(new Date().toISOString(), 'not logged in, backing off 60s');
      await sleep(60_000);
      continue;
    }
    if (poll.status === 507) {
      console.log(new Date().toISOString(), 'relay inbox full, waiting for consumer');
      await sleep(POLL_MS);
      continue;
    }
    if (!poll.data?.ok) {
      console.log(new Date().toISOString(), `poll failed (${poll.status}), retrying`);
      await sleep(POLL_MS);
      continue;
    }
    const inbox = await call('/inbox?ack=1');
    const messages = inbox.data?.messages ?? [];
    if (messages.length) {
      const lines = messages
        .map((m) => JSON.stringify({ ...m, replied: false, received_at: Date.now() }))
        .join('\n') + '\n';
      appendFileSync(SEEN_FILE, lines, { mode: 0o600 });
      console.log(new Date().toISOString(), `claimed ${messages.length} message(s)`);
    }
    await sleep(POLL_MS);
  } catch (e) {
    if (stopping) break;
    console.log(new Date().toISOString(), `poller error: ${e.message}, retrying`);
    await sleep(POLL_MS);
  }
}

console.log(new Date().toISOString(), 'poller stopped');
