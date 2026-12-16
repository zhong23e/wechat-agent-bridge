// bridge.mjs — universal bridge: relay -> adapter -> reply.
// Any AI agent plugs in through one of three adapters (ADAPTER env):
//   file    inbox/*.json + outbox/*.reply.json (any file-capable agent)
//   webhook POST to WEBHOOK_URL with HMAC signature
//   muse    .inbox-seen.jsonl (original Muse keeper loop)
//
// Cross-cutting behaviour lives here, not in adapters:
//   - burst merge: same sender within MERGE_WINDOW_MS -> one message,
//     context_token from the latest; 0 disables.
//   - whitelist: ALLOWED_USER_IDS (comma separated); unset -> only the
//     owner (session ilink_user_id via GET /whoami). Dropped messages
//     are counted, never logged with body text.
//   - dedupe: processed message_ids persist in .bridge-processed.json;
//     an id is marked only after the adapter handled it AND any reply
//     was confirmed sent. Failures stay in an in-memory retry queue.
//   - polling/backoff/night-sleep: same rules as scripts/poller.mjs;
//     never auto-issues a login QR code.
//
// Env: RELAY_URL (or WORKER_URL), RELAY_TOKEN, ADAPTER, MERGE_WINDOW_MS
// (default 3000), ALLOWED_USER_IDS, FILE_BRIDGE_DIR, WEBHOOK_URL,
// WEBHOOK_SECRET, POLL_MS, POLL_NIGHT_SLEEP_MS, MUSE_WECHAT_RELAY_DIR.
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createFileInboxAdapter } from '../adapters/file-inbox.mjs';
import { createWebhookAdapter } from '../adapters/webhook.mjs';
import { createMuseAdapter } from '../adapters/muse.mjs';

const msgKey = (m) => `${m.message_id}:${m.from_user_id}`;

// ---- pure helpers (exported for tests) ---------------------------------

// Group consecutive messages from the same sender whose create_time_ms
// gaps fit the window. Merged: text joined with \n, item_list
// concatenated, context_token/message_id from the latest, message_ids
// lists every source id (dedupe marks them all).
export function mergeMessages(messages, windowMs) {
  if (!windowMs || windowMs <= 0) {
    return messages.map((m) => ({ ...m, message_ids: [m.message_id] }));
  }
  const out = [];
  for (const m of messages) {
    const last = out[out.length - 1];
    const gap = last && m.create_time_ms != null && last.create_time_ms != null
      ? m.create_time_ms - last.create_time_ms
      : null;
    if (last && last.from_user_id === m.from_user_id && gap != null && gap >= 0 && gap <= windowMs) {
      last.text = [last.text, m.text].filter(Boolean).join('\n');
      last.item_list = [...(last.item_list || []), ...(m.item_list || [])];
      last.context_token = m.context_token;
      last.message_id = m.message_id;
      last.message_ids.push(m.message_id);
      last.create_time_ms = m.create_time_ms;
    } else {
      out.push({ ...m, message_ids: [m.message_id] });
    }
  }
  return out;
}

export function parseAllowlist(envValue) {
  if (!envValue) return null;
  const ids = envValue.split(',').map((s) => s.trim()).filter(Boolean);
  return ids.length ? new Set(ids) : null;
}

// allowlist null -> owner-only. Owner unknown (not logged in) -> deny.
export function isAllowed(fromUserId, allowlist, ownerUserId) {
  if (allowlist) return allowlist.has(fromUserId);
  return Boolean(ownerUserId) && fromUserId === ownerUserId;
}

export class ProcessedStore {
  constructor(file, limit = 1000) {
    this.file = file;
    this.limit = limit;
    this.keys = [];
    if (file && existsSync(file)) {
      try { this.keys = JSON.parse(readFileSync(file, 'utf8')); } catch { this.keys = []; }
    }
    this.set = new Set(this.keys);
  }

  has(msg) { return msg.message_id != null && this.set.has(msgKey(msg)); }

  mark(msg) {
    const ids = msg.message_ids?.length ? msg.message_ids : [msg.message_id];
    for (const id of ids) {
      if (id == null) continue;
      const key = `${id}:${msg.from_user_id}`;
      if (!this.set.has(key)) { this.set.add(key); this.keys.push(key); }
    }
    this.keys = this.keys.slice(-this.limit);
    this.set = new Set(this.keys);
    if (this.file) {
      const tmp = `${this.file}.tmp`;
      writeFileSync(tmp, JSON.stringify(this.keys), { mode: 0o600 });
      renameSync(tmp, this.file);
    }
  }
}

// One batch through whitelist -> dedupe -> merge -> adapter -> reply.
// Returns { handled, dropped, failed } counts; failed messages are
// returned in `retry` for the caller to requeue.
export async function processBatch(messages, {
  adapter, sendReply, allowlist = null, ownerUserId = '', mergeWindowMs = 3000,
  processed = new ProcessedStore(null), log = () => {},
} = {}) {
  let dropped = 0;
  const allowed = [];
  for (const m of messages) {
    if (!isAllowed(m.from_user_id, allowlist, ownerUserId)) { dropped++; continue; }
    if (processed.has(m)) continue;
    allowed.push(m);
  }
  if (dropped) log(`whitelist dropped ${dropped} message(s)`);

  let handled = 0;
  const retry = [];
  for (const msg of mergeMessages(allowed, mergeWindowMs)) {
    try {
      const reply = await adapter.onMessage(msg);
      if (reply && (reply.text || reply.image)) {
        await sendReply(msg, reply);
      }
      processed.mark(msg);
      handled++;
    } catch (e) {
      log(`adapter/send failed (${e.message}), will retry`);
      retry.push(...(msg.message_ids || [msg.message_id]).map((id) => ({
        ...msg, message_id: id, message_ids: undefined,
      })));
    }
  }
  return { handled, dropped, retry };
}

// ---- runtime ------------------------------------------------------------

async function main() {
  const PROJECT_DIR = process.env.MUSE_WECHAT_RELAY_DIR
    || join(homedir(), 'workspace', 'muse-wechat-relay');
  const RELAY_URL = (process.env.RELAY_URL || process.env.WORKER_URL || 'http://127.0.0.1:8787')
    .replace(/\/+$/, '');
  const RELAY_TOKEN = process.env.RELAY_TOKEN || '';
  const ADAPTER = (process.env.ADAPTER || 'file').toLowerCase();
  const MERGE_WINDOW_MS = Number(process.env.MERGE_WINDOW_MS ?? 3000);
  const POLL_MS = Number(process.env.POLL_MS || 2000);
  const NIGHT_SLEEP_MS = Number(process.env.POLL_NIGHT_SLEEP_MS || 0);
  const allowlist = parseAllowlist(process.env.ALLOWED_USER_IDS);

  if (!RELAY_TOKEN) { console.error('RELAY_TOKEN env is required'); process.exit(1); }
  mkdirSync(PROJECT_DIR, { recursive: true });

  let adapter;
  if (ADAPTER === 'file') {
    adapter = createFileInboxAdapter({
      dir: process.env.FILE_BRIDGE_DIR || join(PROJECT_DIR, 'file-bridge'),
      timeoutMs: Number(process.env.FILE_REPLY_TIMEOUT_MS || 120_000),
    });
  } else if (ADAPTER === 'webhook') {
    adapter = createWebhookAdapter({
      url: process.env.WEBHOOK_URL,
      secret: process.env.WEBHOOK_SECRET || '',
    });
  } else if (ADAPTER === 'muse') {
    adapter = createMuseAdapter({ projectDir: PROJECT_DIR });
  } else {
    console.error(`unknown ADAPTER: ${ADAPTER} (file|webhook|muse)`);
    process.exit(1);
  }

  const processed = new ProcessedStore(join(PROJECT_DIR, '.bridge-processed.json'));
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
  const log = (s) => console.log(new Date().toISOString(), s);

  async function call(path, method = 'GET', body) {
    const res = await fetch(`${RELAY_URL}${path}`, {
      method,
      headers: { authorization: `Bearer ${RELAY_TOKEN}`, 'content-type': 'application/json' },
      body: method === 'POST' ? JSON.stringify(body ?? {}) : undefined,
    });
    let data = null;
    try { data = await res.json(); } catch { /* status carries it */ }
    return { status: res.status, data };
  }

  async function sendReply(msg, reply) {
    const res = await call('/send', 'POST', {
      to_user_id: msg.from_user_id,
      context_token: msg.context_token,
      text: reply.text,
      image: reply.image,
    });
    if (!res.data?.ok) throw new Error(`send failed: ${res.data?.error || res.status}`);
  }

  log(`bridge started adapter=${adapter.name} -> ${RELAY_URL}`);
  let retryQueue = [];
  let pending = [];
  let pendingSince = 0;

  while (!stopping) {
    try {
      if (NIGHT_SLEEP_MS > 0 && beijingHour() < 8) { await sleep(NIGHT_SLEEP_MS); continue; }
      const poll = await call('/poll', 'POST');
      if (poll.status === 409 || poll.data?.error === 'not_logged_in'
          || poll.data?.error === 'session_expired') {
        log('not logged in, backing off 60s');
        await sleep(60_000);
        continue;
      }
      if (poll.status === 507) { log('relay inbox full, waiting'); await sleep(POLL_MS); continue; }
      if (!poll.data?.ok) { log(`poll failed (${poll.status}), retrying`); await sleep(POLL_MS); continue; }

      const inbox = await call('/inbox?ack=1');
      const fresh = inbox.data?.messages ?? [];
      if (fresh.length && !pending.length) pendingSince = Date.now();
      pending.push(...fresh);

      // Hold the batch for the merge window so bursts arrive whole.
      const waited = Date.now() - pendingSince;
      if (pending.length && MERGE_WINDOW_MS > 0 && waited < MERGE_WINDOW_MS && !retryQueue.length) {
        await sleep(Math.min(POLL_MS, MERGE_WINDOW_MS - waited));
        continue;
      }

      const batch = [...retryQueue, ...pending];
      retryQueue = [];
      pending = [];
      if (batch.length) {
        let ownerUserId = '';
        if (!allowlist) {
          const who = await call('/whoami');
          ownerUserId = who.data?.owner_user_id || '';
        }
        const result = await processBatch(batch, {
          adapter, sendReply, allowlist, ownerUserId,
          mergeWindowMs: MERGE_WINDOW_MS, processed, log,
        });
        retryQueue = result.retry;
        if (result.handled) log(`handled ${result.handled} message(s)`);
      }
      await sleep(POLL_MS);
    } catch (e) {
      if (stopping) break;
      log(`bridge error: ${e.message}, retrying`);
      await sleep(POLL_MS);
    }
  }
  log('bridge stopped');
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main();
}
