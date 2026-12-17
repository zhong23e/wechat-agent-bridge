// bridge.mjs — universal bridge: relay -> adapter -> reply.
// Any AI agent plugs in through one of the adapters:
//   file    inbox/*.json + outbox/*.reply.json (any file-capable agent)
//   webhook POST to WEBHOOK_URL with HMAC signature
//   muse    .inbox-seen.jsonl (original Muse keeper loop)
//   (or run adapters/mcp-server.mjs directly for MCP-capable agents)
//
// Cross-cutting behaviour lives here, not in adapters:
//   - multi-binding: BINDING=<name> isolates state/media/whitelist/processed
//     under bindings/<name>/ (legacy root layout preserved for "default").
//   - burst merge + pre-send recheck: merges bursts within MERGE_WINDOW_MS;
//     before sending, checks if the same sender sent newer messages while
//     the AI was thinking and merges/re-runs once (capped at 2 rechecks).
//   - typing indicator: best-effort /typing/start before adapter, /typing/stop after.
//   - quote restoration: local 30-day QuoteIndex restores quoted_message text.
//   - long-text chunking: splits long replies along paragraph boundaries.
//   - whitelist + pending senders: default owner-only; strangers logged by ID only.
//   - dedupe + dead-letter: marks processed only after confirmed send; moves
//     persistent failures (>MAX_SEND_RETRIES) to .dead-letter.json.
//   - session expiry alert-once + watchdog: never auto-issues QR code.
//   - media: auto-downloads inbound encrypted media and encrypts/uploads
//     outbound image_path/file_path/video_path. Voice sending is forbidden.

import { existsSync, mkdirSync, readFileSync, unlinkSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, join } from 'node:path';
import { fileReplyTimedOut } from '../adapters/file-inbox.mjs';
import { createDurableFileInboxAdapter, parseFileControl } from '../adapters/durable-file-inbox.mjs';
import { createWebhookAdapter } from '../adapters/webhook.mjs';
import { createMuseAdapter } from '../adapters/muse.mjs';
import { createDeepSeekPilot } from '../adapters/deepseek-pilot.mjs';
import { createAiTestSwitch, isAiTestCommand, queuedAt, replayed } from '../src/ai-switch.mjs';
import { resolveBindingPaths } from '../src/bindings.mjs';
import { DeadLetterStore, RequeueStore, splitLongText } from '../src/chunking.mjs';
import {
  acquireInstanceLock,
  hasConfirmedMessageId,
  isMainModule,
  readNonSecretEnvFile,
  writeFileAtomic,
} from '../src/fs-utils.mjs';
import { downloadMedia, extractMediaRefs, uploadMedia } from '../src/media.mjs';
import { WatchdogTracker } from '../src/ops.mjs';
import { MAX_MEDIA_ATTACHMENTS } from '../src/relay-core.mjs';
import { QuoteIndex } from '../src/quote-index.mjs';

const msgKey = (m) => `${m.message_id}:${m.from_user_id}`;
const sameFileConversation = (a, b) =>
  a?.binding === b?.binding && a?.conversation === b?.conversation;

// ---- pure helpers (exported for tests) ---------------------------------

export function mergeMessages(messages, windowMs) {
  if (!windowMs || windowMs <= 0) {
    return messages.map((m) => ({ ...m, message_ids: m.message_ids?.length ? [...m.message_ids] : [m.message_id] }));
  }
  const out = [];
  for (const m of messages) {
    const last = out[out.length - 1];
    const gap = last && m.create_time_ms != null && last.create_time_ms != null
      ? m.create_time_ms - last.create_time_ms
      : null;
    if (last && last.from_user_id === m.from_user_id && sameFileConversation(last.file_push_scope, m.file_push_scope)
        && gap != null && gap >= 0 && gap <= windowMs) {
      last.text = [last.text, m.text].filter(Boolean).join('\n');
      last.item_list = [...(last.item_list || []), ...(m.item_list || [])];
      if (Array.isArray(last.media) || Array.isArray(m.media)) {
        last.media = [...(last.media || []), ...(m.media || [])];
      }
      last.context_token = m.context_token;
      if (m.file_push_scope) last.file_push_scope = m.file_push_scope;
      last.message_id = m.message_id;
      last.message_ids.push(...(m.message_ids?.length ? m.message_ids : [m.message_id]));
      last.create_time_ms = m.create_time_ms;
      if (m.ref_msg != null && last.ref_msg == null) last.ref_msg = m.ref_msg;
      if (m.quote_msg_id != null && last.quote_msg_id == null) last.quote_msg_id = m.quote_msg_id;
      if (m.voice_text) last.voice_text = [last.voice_text, m.voice_text].filter(Boolean).join('\n');
      if (m._attempts != null) last._attempts = Math.max(last._attempts || 0, m._attempts);
    } else {
      out.push({ ...m, message_ids: m.message_ids?.length ? [...m.message_ids] : [m.message_id] });
    }
  }
  return out;
}

export function parseAllowlist(envValue) {
  if (!envValue) return null;
  const ids = envValue.split(',').map((s) => s.trim()).filter(Boolean);
  return ids.length ? new Set(ids) : null;
}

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

  has(msg) {
    if (Array.isArray(msg.message_ids) && msg.message_ids.length > 0) {
      const validIds = msg.message_ids.filter((id) => id != null);
      if (validIds.length === 0) return false;
      return validIds.every((id) => this.set.has(`${id}:${msg.from_user_id}`));
    }
    return msg.message_id != null && this.set.has(msgKey(msg));
  }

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
      writeFileAtomic(this.file, JSON.stringify(this.keys));
    }
  }
}

export class PendingSendersStore {
  constructor(file, now = Date.now) {
    this.file = file;
    this.now = now;
    this.map = {};
    if (file && existsSync(file)) {
      try { this.map = JSON.parse(readFileSync(file, 'utf8')) || {}; } catch { this.map = {}; }
    }
  }

  record(userId) {
    if (!userId) return;
    const ts = this.now();
    const cur = this.map[userId];
    if (cur) {
      cur.count += 1;
      cur.last_seen = ts;
    } else {
      this.map[userId] = { user_id: userId, count: 1, first_seen: ts, last_seen: ts };
    }
    this.save();
  }

  remove(userId) {
    if (this.map[userId]) {
      delete this.map[userId];
      this.save();
    }
  }

  list() {
    return Object.values(this.map).sort((a, b) => b.last_seen - a.last_seen);
  }

  save() {
    if (!this.file) return;
    writeFileAtomic(this.file, JSON.stringify(this.map, null, 2));
  }
}

export class SessionAlertTracker {
  constructor(file, now = Date.now) {
    this.file = file;
    this.now = now;
    this.alerted = Boolean(file && existsSync(file));
  }

  onExpired(onAlert) {
    if (this.alerted) return false;
    this.alerted = true;
    const payload = {
      event: 'session_expired',
      at: this.now(),
      action_required: 'Run `npm run setup` or `node scripts/setup.mjs login` to scan QR manually. QR is never auto-issued.',
    };
    if (this.file) {
      writeFileAtomic(this.file, JSON.stringify(payload, null, 2));
    }
    onAlert?.(payload);
    return true;
  }

  onHealthy() {
    if (!this.alerted) return false;
    this.alerted = false;
    if (this.file && existsSync(this.file)) {
      try { unlinkSync(this.file); } catch { /* ignore */ }
    }
    return true;
  }
}

function hasReplyContent(reply) {
  if (!reply || typeof reply !== 'object') return false;
  return Boolean(
    reply.text || reply.image || reply.image_item || reply.image_path
    || reply.file || reply.file_item || reply.file_path
    || reply.video || reply.video_item || reply.video_path
    || (Array.isArray(reply.items) && reply.items.length)
    || reply.voice || reply.voice_item || reply.voice_path,
  );
}

export function replyHasVoice(reply) {
  if (!reply || typeof reply !== 'object') return false;
  if (reply.voice || reply.voice_item || reply.voice_path) return true;
  if (Array.isArray(reply.items) && reply.items.some((it) => Number(it?.type) === 3 || it?.voice_item != null)) {
    return true;
  }
  return false;
}

function appendBurst(baseMsg, extras) {
  const merged = {
    ...baseMsg,
    message_ids: baseMsg.message_ids?.length ? [...baseMsg.message_ids] : [baseMsg.message_id],
  };
  for (const extra of extras) {
    merged.text = [merged.text, extra.text].filter(Boolean).join('\n');
    merged.item_list = [...(merged.item_list || []), ...(extra.item_list || [])];
    if (Array.isArray(merged.media) || Array.isArray(extra.media)) {
      merged.media = [...(merged.media || []), ...(extra.media || [])];
    }
    if (Array.isArray(merged.downloaded_media) || Array.isArray(extra.downloaded_media)) {
      merged.downloaded_media = [...(merged.downloaded_media || []), ...(extra.downloaded_media || [])];
    }
    if (extra.voice_text) {
      merged.voice_text = [merged.voice_text, extra.voice_text].filter(Boolean).join('\n');
    }
    if (extra.ref_msg != null && merged.ref_msg == null) merged.ref_msg = extra.ref_msg;
    if (extra.quote_msg_id != null && merged.quote_msg_id == null) merged.quote_msg_id = extra.quote_msg_id;
    if (extra.quoted_message != null && merged.quoted_message == null) merged.quoted_message = extra.quoted_message;
    if (extra.context_token) merged.context_token = extra.context_token;
    if (extra.file_push_scope) merged.file_push_scope = extra.file_push_scope;
    if (extra.message_id != null) merged.message_id = extra.message_id;
    merged.message_ids.push(...(extra.message_ids?.length ? extra.message_ids : [extra.message_id]));
    if (extra.create_time_ms != null) merged.create_time_ms = extra.create_time_ms;
  }
  return merged;
}

async function processAiTestBatch(messages, options) {
  const { aiTest, ownerUserId, allowlist, processed, sendAiTestText, log, recheckNewer } = options;
  const result = { handled: 0, dropped: 0, dead: 0, retry: [] };
  let ordinary = [];
  async function flush(beforeSwitch = false) {
    if (!ordinary.length) return;
    const normal = await processBatch(ordinary, {
      ...options, aiTest: null, preserveProbeTextOrder: beforeSwitch,
      // Don't leap over an already-collected switch while replying to an older message.
      recheckNewer: beforeSwitch && recheckNewer
        ? (sender) => sender === ownerUserId ? [] : recheckNewer(sender)
        : recheckNewer,
    });
    result.handled += normal.handled;
    result.dropped += normal.dropped;
    result.dead += normal.dead;
    result.retry.push(...normal.retry);
    ordinary = [];
  }
  for (const msg of messages) {
    if (processed.has(msg) || aiTest.attempted.has(msg)) continue;
    const command = isAiTestCommand(msg);
    const ownerAllowed = Boolean(ownerUserId && msg.from_user_id === ownerUserId
      && isAllowed(msg.from_user_id, allowlist, ownerUserId));
    if (command && (!ownerAllowed || msg[replayed] || msg._attempts)) continue;
    if (!command && !(ownerAllowed && aiTest.isArmedFor(msg, ownerUserId))) {
      ordinary.push(msg);
      continue;
    }
    await flush(true);
    if (processed.has(msg) || aiTest.attempted.has(msg)) continue;
    if (!command && !aiTest.isArmedFor(msg, ownerUserId)) {
      ordinary.push(msg);
      continue;
    }
    if (await aiTest.handle(msg, { command, sendOnce: sendAiTestText, log })) processed.mark(msg);
    result.handled++;
  }
  await flush();
  return result;
}

// One batch through whitelist -> dedupe -> merge -> quote enrich -> typing ->
// adapter -> pre-send recheck -> reply -> mark processed (or retry/dead-letter).
function logFileDeliveryFailure(result, log) {
  if (!result.state || ['confirmed', 'stopped', 'canceled'].includes(result.state)) return;
  const { stage, http, reason } = result.diagnostic ?? { stage: 'state', http: 0, reason: 'unclassified' };
  log('durable file delivery ' + result.state + '; no automatic resend'
    + ' stage=' + stage + ' http=' + (http || 'none') + ' reason=' + reason);
}

export async function processBatch(messages, options = {}) {
  const {
    adapter, sendReply, allowlist = null, ownerUserId = '', mergeWindowMs = 3000,
    processed = new ProcessedStore(null), pendingSenders = null,
    quoteIndex = null, deadLetter = null, maxRetries = 3,
    prepareMessage = null, typingStart = null, typingStop = null,
    recheckNewer = null, maxRechecks = 2, log = () => {},
    aiTest = null, sendAiTestText = null, lateFileScope = null, onFileAccepted = null,
    backgroundFileDelivery = false, preserveProbeTextOrder = false, directTextLimit = 1800,
    queuedProbeAfter = null,
  } = options;
  if (aiTest) return processAiTestBatch(messages, {
    ...options, aiTest, ownerUserId, allowlist, processed, sendAiTestText, log, recheckNewer,
  });
  let dropped = 0;
  const allowed = [];
  for (const m of messages) {
    if (!isAllowed(m.from_user_id, allowlist, ownerUserId)) {
      dropped++;
      pendingSenders?.record(m.from_user_id);
      continue;
    }
    if (processed.has(m)) continue;
    allowed.push(m);
  }
  if (dropped) log(`whitelist dropped ${dropped} message(s)`);

  // Index every individual inbound message before burst merging so users can
  // quote any earlier message inside a burst, not only the last one.
  if (quoteIndex) {
    for (const m of allowed) {
      quoteIndex.record({
        message_id: m.message_id,
        from_user_id: m.from_user_id,
        text: m.text,
        media_names: (m.media || []).map((x) => x.file_name || x.kind).filter(Boolean),
      });
    }
  }

  let handled = 0;
  let deadCount = 0;
  const retry = [];
  for (const rawMsg of mergeMessages(allowed, mergeWindowMs)) {
    let current = rawMsg;
    try {
      // Enrich if this message quotes an earlier message (local index or inline ref_msg).
      if (quoteIndex) {
        current = quoteIndex.enrichMessage(current);
      }

      if (prepareMessage) current = await prepareMessage(current);

      let reply = null;
      let rechecks = 0;
      const typing = typingStart?.(current).catch(() => {});
      if (!adapter.attempt) await typing;
      try {
        while (true) {
          reply = await adapter.onMessage(current, { scope: lateFileScope, onAccepted: onFileAccepted });
          if (recheckNewer && rechecks < maxRechecks) {
            const newer = await recheckNewer(current.from_user_id, current.file_push_scope);
            if (Array.isArray(newer) && newer.length > 0) {
              rechecks++;
              const preparedNewer = [];
              for (let nm of newer) {
                if (quoteIndex) {
                  quoteIndex.record({
                    message_id: nm.message_id,
                    from_user_id: nm.from_user_id,
                    text: nm.text,
                    media_names: (nm.media || []).map((x) => x.file_name || x.kind).filter(Boolean),
                  });
                  nm = quoteIndex.enrichMessage(nm);
                }
                if (prepareMessage) nm = await prepareMessage(nm);
                preparedNewer.push(nm);
              }
              adapter.supersede?.(current);
              current = appendBurst(current, preparedNewer);
              log(`pre-send recheck merged ${newer.length} newer message(s), re-running adapter`);
              continue;
            }
          }
          break;
        }
      } finally {
        const stopTyping = typingStop?.(current).catch(() => {});
        if (!adapter.attempt) await stopTyping;
      }

      // Keep the established ordering of an already-ready, single text
      // bubble before a queued model probe. Every media transfer and every
      // delayed result still goes through the non-blocking file drain.
      const orderedText = (preserveProbeTextOrder || queuedProbeAfter?.(current)) && typeof reply?.text === 'string'
        && reply.text.length <= directTextLimit && Object.keys(reply).every(k => k === 'text' || reply[k] == null);
      if (reply?.[fileReplyTimedOut] || (backgroundFileDelivery && adapter.attempt && hasReplyContent(reply) && !orderedText)) {
        adapter.deferLateReply(current, lateFileScope);
      } else if (hasReplyContent(reply)) {
        const result = adapter.attempt ? await adapter.attempt(current, reply, sendReply) : { meta: await sendReply(current, reply) };
        logFileDeliveryFailure(result, log);
        const sentMeta = result.meta;
        if (quoteIndex) {
          const mediaNames = [reply.file_name || reply.image_path || reply.file_path || reply.video_path]
            .filter(Boolean)
            .map((p) => basename(String(p)));
          if (Array.isArray(sentMeta?.sent_chunks) && sentMeta.sent_chunks.length > 0) {
            for (let i = 0; i < sentMeta.sent_chunks.length; i++) {
              const ch = sentMeta.sent_chunks[i];
              if (ch?.message_id != null) {
                quoteIndex.record({
                  message_id: ch.message_id,
                  from_user_id: 'bot',
                  text: ch.text || '',
                  media_names: i === sentMeta.sent_chunks.length - 1 ? mediaNames : [],
                });
              }
            }
          } else if (sentMeta?.message_id != null) {
            quoteIndex.record({
              message_id: sentMeta.message_id,
              from_user_id: 'bot',
              text: reply.text || '',
              media_names: mediaNames,
            });
          }
        }
      }
      processed.mark(current);
      handled++;
    } catch (e) {
      // If multi-chunk send partially succeeded before failing, still index
      // already-delivered chunks so users quoting them can be resolved.
      if (quoteIndex && Array.isArray(e?.sent_chunks)) {
        for (const ch of e.sent_chunks) {
          if (ch?.message_id != null) {
            quoteIndex.record({ message_id: ch.message_id, from_user_id: 'bot', text: ch.text || '' });
          }
        }
      }
      const attempts = (current._attempts || 0) + 1;
      if (deadLetter && attempts >= maxRetries) {
        deadLetter.add({ ...current, _attempts: attempts }, e.message);
        deadCount++;
        log(`message ${current.message_id} moved to dead-letter after ${attempts} attempts (${e.message})`);
      } else {
        log(`adapter/send failed (${e.message}), will retry (attempt ${attempts}/${maxRetries})`);
        // Keep the merged unit intact (never duplicate N copies per message_id).
        retry.push({ ...current, _attempts: attempts });
      }
    }
  }
  return { handled, dropped, dead: deadCount, retry };
}

function loadRelayToken(tokenCandidates) {
  if (process.env.RELAY_TOKEN) return process.env.RELAY_TOKEN.trim();
  for (const file of tokenCandidates) {
    if (file && existsSync(file)) return readFileSync(file, 'utf8').trim();
  }
  return '';
}

function safeFileSegment(s) {
  return String(s || 'item').replace(/[^A-Za-z0-9_.-]/g, '_');
}

// ---- runtime ------------------------------------------------------------

async function main() {
  const BINDING = process.env.BINDING || 'default';
  const PROJECT_DIR = process.env.MUSE_WECHAT_RELAY_DIR
    || join(homedir(), 'workspace', 'muse-wechat-relay');
  const paths = resolveBindingPaths({ repoDir: process.cwd(), binding: BINDING });
  const fileCfg = readNonSecretEnvFile(paths.envFile);
  const envOrCfg = (k, fallback) => (process.env[k] !== undefined ? process.env[k] : (fileCfg[k] ?? fallback));

  const PORT = envOrCfg('PORT', String(paths.defaultPort));
  const RELAY_URL = (process.env.RELAY_URL || process.env.WORKER_URL || fileCfg.RELAY_URL || `http://127.0.0.1:${PORT}`)
    .replace(/\/+$/, '');
  const RELAY_TOKEN = loadRelayToken([
    paths.tokenFile,
    join(process.cwd(), '.relay-token'),
    join(PROJECT_DIR, '.relay-token'),
  ]);
  const WEBHOOK_SECRET = process.env.WEBHOOK_SECRET?.trim()
    || (existsSync(paths.webhookSecretFile) ? readFileSync(paths.webhookSecretFile, 'utf8').trim() : '');
  const ADAPTER = String(envOrCfg('ADAPTER', 'file')).toLowerCase();
  const MERGE_WINDOW_MS = Number(envOrCfg('MERGE_WINDOW_MS', '3000'));
  const POLL_MS = Number(envOrCfg('POLL_MS', '2000'));
  const NIGHT_SLEEP_MS = Number(envOrCfg('POLL_NIGHT_SLEEP_MS', '0'));
  const DOWNLOAD_MEDIA = envOrCfg('DOWNLOAD_MEDIA', '1') !== '0';
  const MEDIA_DIR = envOrCfg('MEDIA_DIR', paths.mediaDir);
  const MAX_REPLY_CHARS = Number(envOrCfg('MAX_REPLY_CHARS', '1800'));
  const MAX_SEND_RETRIES = Number(envOrCfg('MAX_SEND_RETRIES', '3'));
  const ENABLE_TYPING = envOrCfg('ENABLE_TYPING', '1') !== '0';
  const FILE_ACCEPT_ACK = envOrCfg('FILE_ACCEPT_ACK', '1') !== '0';
  const ENABLE_PRE_SEND_RECHECK = envOrCfg('PRE_SEND_RECHECK', '1') !== '0';
  const allowlist = parseAllowlist(envOrCfg('ALLOWED_USER_IDS', ''));

  if (!RELAY_TOKEN) {
    console.error(`RELAY_TOKEN env or .relay-token file is required (binding=${paths.name})`);
    process.exit(1);
  }
  mkdirSync(paths.baseDir, { recursive: true });
  const instanceLock = acquireInstanceLock(paths.bridgeLockFile);
  if (!instanceLock.ok) {
    console.error(`another bridge instance is already running for binding=${paths.name} (pid=${instanceLock.holderPid ?? 'unknown'})`);
    process.exit(1);
  }
  process.on('exit', () => instanceLock.release());

  let adapter;
  if (ADAPTER === 'file') {
    adapter = createDurableFileInboxAdapter({
      dir: envOrCfg('FILE_BRIDGE_DIR', paths.fileBridgeDir),
      timeoutMs: Number(envOrCfg('FILE_REPLY_TIMEOUT_MS', '120000')),
      journalDir: join(paths.runDir, 'file-delivery'),
    });
  } else if (ADAPTER === 'webhook') {
    adapter = createWebhookAdapter({
      url: envOrCfg('WEBHOOK_URL', ''),
      secret: WEBHOOK_SECRET,
    });
  } else if (ADAPTER === 'muse') {
    adapter = createMuseAdapter({ projectDir: PROJECT_DIR });
  } else {
    console.error(`unknown ADAPTER: ${ADAPTER} (file|webhook|muse)`);
    process.exit(1);
  }

  const aiTest = ADAPTER === 'file'
    ? createAiTestSwitch({
      attempted: new ProcessedStore(join(paths.runDir, 'ai-test-attempted.json')),
      deepSeek: createDeepSeekPilot({
        apiKey: process.env.DEEPSEEK_API_KEY,
        budgetDir: join(process.cwd(), '.run', 'deepseek-pilot'),
      }),
    })
    : null;
  const processed = new ProcessedStore(paths.processedFile);
  const pendingSenders = new PendingSendersStore(paths.pendingSendersFile);
  const sessionAlert = new SessionAlertTracker(paths.sessionAlertFile);
  const quoteIndex = new QuoteIndex(paths.quoteIndexFile);
  const deadLetter = new DeadLetterStore(paths.deadLetterFile);
  const requeueStore = new RequeueStore(paths.requeueFile);
  const watchdog = new WatchdogTracker(paths.watchdogFile, {
    maintenanceFile: paths.maintenanceFile,
  });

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
  const log = (s) => console.log(new Date().toISOString(), `[${paths.name}]`, s);

  async function call(path, method = 'GET', body, { signal } = {}) {
    const res = await fetch(`${RELAY_URL}${path}`, {
      method,
      headers: { authorization: `Bearer ${RELAY_TOKEN}`, 'content-type': 'application/json' },
      body: method === 'POST' ? JSON.stringify(body ?? {}) : undefined,
      signal,
    });
    let data = null;
    try { data = await res.json(); } catch { /* status carries it */ }
    return { status: res.status, data };
  }

  async function sendAiTestText(msg, text, { signal } = {}) {
    // One text bubble, one request. Do not retry an ambiguous receipt or chunk it.
    const res = await call('/send', 'POST', {
      to_user_id: msg.from_user_id, context_token: msg.context_token, text,
    }, { signal });
    return res.status === 200 ? res.data : null;
  }

  async function requestUploadUrl(payload) {
    const res = await call('/media/upload_url', 'POST', payload);
    if (!res.data?.ok) {
      const error = new Error(`upload_url failed: ${res.data?.error || res.status}`);
      error.fileDeliveryDiagnostic = deliveryDiagnostic('upload_url', res.status, res.data?.error);
      throw error;
    }
    return res.data;
  }

  async function prepareMessage(msg) {
    if (!DOWNLOAD_MEDIA) return msg;
    const refs = extractMediaRefs(msg.item_list);
    if (!refs.length) return msg;
    const downloaded = [];
    for (const ref of refs) {
      const savePath = join(
        MEDIA_DIR,
        `${safeFileSegment(msg.message_id)}-${ref.index}-${safeFileSegment(ref.file_name)}`,
      );
      try {
        const result = await downloadMedia({
          media: ref.media,
          aeskey: ref.aeskey,
          kind: ref.kind,
          fileName: ref.file_name,
          savePath,
        });
        downloaded.push({
          kind: result.kind,
          path: result.path,
          file_name: result.file_name,
          size: result.size,
        });
      } catch (e) {
        log(`media download failed (${ref.kind}): ${e.message}`);
        downloaded.push({ kind: ref.kind, error: e.message, file_name: ref.file_name });
      }
    }
    return { ...msg, downloaded_media: downloaded };
  }

  const safeRelayReasons = new Set([
    'send_not_confirmed', 'upstream_error', 'upstream_timeout', 'upstream_unreachable',
    'upstream_invalid_json', 'not_logged_in', 'session_expired', 'no_context_token',
    'binding_scope_changed', 'file_context_unverified', 'nothing_to_send', 'too_many_attachments',
    'missing_to_user_id', 'voice_not_supported', 'upload_url_not_returned',
  ]);
  function deliveryDiagnostic(stage, status, error) {
    const http = Number.isInteger(status) && status >= 100 && status <= 599 ? status : 0;
    const reason = safeRelayReasons.has(error) ? error : 'unclassified';
    return { stage, http, reason };
  }

  async function sendReply(msg, reply, { retries, beforePrepare, beforeSend, fileBinding } = {}) {
    if (replyHasVoice(reply)) {
      throw new Error('voice_not_supported');
    }
    const items = Array.isArray(reply.items) ? [...reply.items] : [];
    const fields = [['image', 2], ['file', 4], ['video', 5]];
    const provided = fields.flatMap(([name, type]) => {
      const item = reply[name + '_item'] ?? (reply[name] ? { media: reply[name] } : null);
      return item ? [{ type, [name + '_item']: item }] : [];
    });
    const attachmentCount = provided.length + fields.filter(([name]) => reply[name + '_path']).length
      + items.filter(it => [2, 4, 5].includes(Number(it?.type))).length;
    const guarded = Boolean(beforeSend && attachmentCount);
    if (guarded && attachmentCount > MAX_MEDIA_ATTACHMENTS) {
      const error = new Error('too_many_attachments');
      error.fileDeliveryDiagnostic = deliveryDiagnostic('prepare', 0, 'too_many_attachments');
      throw error;
    }
    const fileScope = msg.file_push_scope;
    if (guarded && (!fileBinding || fileScope?.binding !== fileBinding || !/^[a-f0-9]{64}$/.test(fileScope.conversation || ''))) {
      const error = new Error('file_context_unverified');
      error.fileDeliveryDiagnostic = deliveryDiagnostic('prepare', 0, 'file_context_unverified');
      throw error;
    }
    const uploadOptions = guarded ? {
      requestUploadUrl(data) {
        beforePrepare?.();
        return requestUploadUrl({ ...data, file_push_scope: fileScope });
      },
      fetchImpl(url, options) {
        // A CDN transfer already in flight cannot be unsent. Do not start
        // another one when a cancellation won while obtaining its URL.
        beforePrepare?.();
        return fetch(url, options);
      },
    } : { requestUploadUrl };
    if (reply.image_path) {
      const uploaded = await uploadMedia({
        kind: 'image',
        filePath: reply.image_path,
        toUserId: msg.from_user_id,
        ...uploadOptions,
      });
      items.push(uploaded.item);
    }
    if (reply.file_path) {
      const uploaded = await uploadMedia({
        kind: 'file',
        filePath: reply.file_path,
        fileName: reply.file_name || basename(reply.file_path),
        toUserId: msg.from_user_id,
        ...uploadOptions,
      });
      items.push(uploaded.item);
    }
    if (reply.video_path) {
      const uploaded = await uploadMedia({
        kind: 'video',
        filePath: reply.video_path,
        playLength: reply.play_length,
        toUserId: msg.from_user_id,
        ...uploadOptions,
      });
      items.push(uploaded.item);
    }

    const sendWithConfirm = async (payload, retries = 2, path = '/send') => {
      let lastRes = null;
      for (let attempt = 0; attempt <= retries; attempt++) {
        if (beforeSend) {
          // There must be no await between the durable submission marker and
          // starting the HTTP request. Commands known to this process first
          // can still stop delivery; later commands cannot retract it.
          let barrier;
          do {
            barrier = fileControlBarrier;
            await barrier;
          } while (barrier !== fileControlBarrier);
          beforeSend();
        }
        let res;
        try {
          res = await call(path, 'POST', payload,
            beforeSend ? { signal: AbortSignal.timeout(30_000) } : undefined);
        } catch (error) {
          error.fileDeliveryDiagnostic = {
            stage: 'submit', http: 0,
            reason: error?.name === 'TimeoutError' || error?.name === 'AbortError'
              ? 'relay_timeout' : 'relay_transport',
          };
          throw error;
        }
        if (hasConfirmedMessageId(res.data)) return res.data;
        lastRes = res;
        // Never retry 4xx client/auth/voice errors.
        if (res.status >= 400 && res.status < 500) break;
        if (attempt < retries) await sleep(500 * 2 ** attempt);
      }
      const cause = lastRes?.data?.error || (lastRes?.data?.ok ? 'send_not_confirmed' : lastRes?.status);
      const error = new Error(`send failed: ${cause}`);
      error.fileDeliveryDiagnostic = deliveryDiagnostic('submit', lastRes?.status, cause);
      if (path === '/push' && lastRes?.status === 409 && ['file_context_unverified', 'binding_scope_changed', 'not_logged_in'].includes(cause)) {
        error.fileWasNotSubmitted = true; // the guarded relay checked before iLink
      }
      throw error;
    };

    const textChunks = reply.text ? splitLongText(reply.text, MAX_REPLY_CHARS) : [];
    let lastResult = null;
    const sentChunks = [];

    if (guarded) {
      const media = [...provided, ...items];
      const pushFilePart = (part) => sendWithConfirm({
        to_user_id: msg.from_user_id, file_push_scope: fileScope, ...part,
      }, 0, '/push');
      try {
        // Start on the same route as a successful manual send; never retry through /send.
        for (const item of media) {
          lastResult = await pushFilePart({ items: [item] });
          sentChunks.push({ message_id: lastResult.message_id, text: '' });
        }
      } catch (error) {
        if (sentChunks.length) error.fileWasNotSubmitted = false;
        error.sent_chunks = sentChunks;
        throw error;
      }
      // Captions are separate (like the official client). A caption error cannot
      // erase an already-confirmed attachment or cause it to be sent again.
      for (const text of textChunks) {
        try {
          const result = await pushFilePart({ text });
          sentChunks.push({ message_id: result.message_id, text });
        } catch (error) {
          logFileDeliveryFailure({ state: 'caption_not_confirmed', diagnostic: error.fileDeliveryDiagnostic }, log);
          break;
        }
      }
      return { ...lastResult, sent_chunks: sentChunks };
    }

    if (textChunks.length > 1) {
      for (let i = 0; i < textChunks.length; i++) {
        const isLast = i === textChunks.length - 1;
        try {
          const data = await sendWithConfirm({
            to_user_id: msg.from_user_id,
            context_token: msg.context_token,
            text: textChunks[i],
            ...(isLast ? {
              image: reply.image,
              image_item: reply.image_item,
              file: reply.file,
              file_item: reply.file_item,
              video: reply.video,
              video_item: reply.video_item,
              items: items.length ? items : undefined,
            } : {}),
          }, retries);
          lastResult = data;
          sentChunks.push({ message_id: data.message_id, text: textChunks[i] });
        } catch (err) {
          err.sent_chunks = sentChunks;
          throw err;
        }
      }
      return { ...lastResult, sent_chunks: sentChunks };
    }

    return sendWithConfirm({
      to_user_id: msg.from_user_id,
      context_token: msg.context_token,
      text: textChunks[0] ?? reply.text,
      image: reply.image,
      image_item: reply.image_item,
      file: reply.file,
      file_item: reply.file_item,
      video: reply.video,
      video_item: reply.video_item,
      items: items.length ? items : undefined,
    }, 0);
  }

  const typingStart = ENABLE_TYPING
    ? (msg) => call('/typing/start', 'POST', { to_user_id: msg.from_user_id, context_token: msg.context_token })
    : null;
  const typingStop = ENABLE_TYPING
    ? (msg) => call('/typing/stop', 'POST', { to_user_id: msg.from_user_id, context_token: msg.context_token })
    : null;

  let pending = [];
  let retryQueue = [];
  let pendingSince = 0;
  let pollHealthy = false;
  let fileControlBarrier = Promise.resolve();
  let fileControlOutput = Promise.resolve();

  function handleFileControls(controls) {
    if (!controls.length) return fileControlBarrier;
    const action = fileControlBarrier.then(async () => {
      const scope = lateScope(await call('/whoami', 'GET', undefined, { signal: AbortSignal.timeout(2000) }));
      if (!scope || stopping) return;
      for (const [message, command] of controls) {
        if (message._attempts || message[replayed] || processed.has(message)
          || message.from_user_id !== scope.owner || !isAllowed(message.from_user_id, allowlist, scope.owner)) continue;
        const text = command.kind === 'cancel'
          ? adapter.cancel(scope, command.receipt, message)
          : adapter.status(scope, command.receipt, message);
        processed.mark(message);
        // A stalled control reply must never hold the actual state change
        // hostage. Replies stay ordered and are not retried on uncertainty.
        fileControlOutput = fileControlOutput.then(() => sendAiTestText(message, text,
          { signal: AbortSignal.timeout(2500) })).catch(() => {});
      }
    });
    fileControlBarrier = action.catch(() => { log('file control failed; check the local relay or task journal'); });
    return fileControlBarrier;
  }

  async function acceptInbound(messages) {
    const controls = [];
    const ordinary = [];
    for (const m of messages) {
      const cmd = adapter.cancel ? parseFileControl(m) : null;
      if (cmd) controls.push([m, cmd]);
      else ordinary.push(m);
    }
    if (ordinary.length) {
      pendingSince = Date.now();
      for (const m of ordinary) m[queuedAt] = pendingSince;
      pending.push(...ordinary);
    }
    await handleFileControls(controls);
    return controls;
  }

  const mergeWaitMs = () => pending.length && !retryQueue.length && MERGE_WINDOW_MS > 0
    ? Math.max(0, pendingSince + MERGE_WINDOW_MS - Date.now())
    : 0;

  // Short-timeout peek poll (~1s) prevents a 35s long-poll stall before every
  // reply while still catching messages sent while the AI was thinking.
  const recheckNewer = ENABLE_PRE_SEND_RECHECK
    ? async (fromUserId, fileScope) => {
      const collect = () => {
        const fromSame = [];
        const kept = [];
        let sawCommand = false;
        for (const m of pending) {
          if (m.from_user_id !== fromUserId || !sameFileConversation(m.file_push_scope, fileScope)) { kept.push(m); continue; }
          if (processed.has(m) || aiTest?.attempted.has(m)) continue;
          if ((aiTest && isAiTestCommand(m)) || (adapter.cancel && parseFileControl(m))) sawCommand = true;
          if (sawCommand) kept.push(m);
          else fromSame.push(m);
        }
        pending = kept;
        return fromSame;
      };
      const p = await call('/poll', 'POST', { peek: true, timeout_ms: 1000 });
      if (p.data?.error === 'session_expired') {
        sessionAlert.onExpired(() => {
          log('ALERT: WeChat session expired (errcode -14). Manual re-login required; QR code will NOT be auto-issued.');
        });
        return collect();
      }
      if (p.data?.ok && (p.data.received > 0 || p.data.inbox_size > 0)) {
        const ib = await call('/inbox?ack=1');
        const incoming = ib.data?.messages ?? [];
        const controls = await acceptInbound(incoming);
        // Ordinary messages after a control boundary are dispatched as a
        // new task, never appended to a canceled request.
        if (controls.some(([m]) => m.from_user_id === fromUserId && sameFileConversation(m.file_push_scope, fileScope))) return [];
      }
      return collect();
    }
    : null;

  function lateScope(who) {
    return who.status === 200 && who.data?.ok === true && who.data.logged_in !== false
      && who.data.owner_user_id && who.data.bot_tail
      ? { owner: String(who.data.owner_user_id), botTail: String(who.data.bot_tail),
        fileBinding: who.data.file_push_binding }
      : null;
  }

  let lateDrain = null;
  let lateProbeAfter = 0;
  async function drainLateFileReply() {
    const scope = lateScope(await call('/whoami', 'GET', undefined, { signal: AbortSignal.timeout(2000) }));
    if (!scope) { lateProbeAfter = Date.now() + 2000; return; }
    if (stopping) return;
    const ready = adapter.claimLateReply(scope, (from) => isAllowed(from, allowlist, scope.owner));
    if (!ready) return;
    const result = await adapter.attempt(ready.msg, ready.reply, sendReply);
    if (result.state !== 'confirmed') {
      logFileDeliveryFailure(result, log);
    } else {
      log('late file reply sent and confirmed');
    }
    const sent = result.meta;
    const chunks = sent?.sent_chunks ?? (sent?.message_id != null ? [{ message_id: sent.message_id, text: ready.reply.text }] : []);
    const mediaNames = [ready.reply.file_name || ready.reply.image_path || ready.reply.file_path || ready.reply.video_path]
      .filter(Boolean).map(p => basename(String(p)));
    for (const [i, chunk] of chunks.entries()) {
      if (chunk.message_id != null) {
        quoteIndex.record({ message_id: chunk.message_id, from_user_id: 'bot', text: chunk.text || '',
          media_names: i === chunks.length - 1 ? mediaNames : [] });
      }
    }
  }

  // File replies can arrive while an idle iLink long poll is in progress.
  // Keep a single separate drain so late replies never need another inbox event.
  const lateTimer = ADAPTER === 'file' ? setInterval(() => {
    if (stopping || lateDrain || Date.now() < lateProbeAfter || !adapter.hasReadyLateReply()) return;
    lateDrain = drainLateFileReply()
      .catch(() => { lateProbeAfter = Date.now() + 2000; log('late file reply drain failed; check the local runtime state'); })
      .finally(() => { lateDrain = null; });
  }, 125).unref() : null;

  log(`bridge started adapter=${adapter.name} -> ${RELAY_URL}`);

  while (!stopping) {
    try {
      if (NIGHT_SLEEP_MS > 0 && beijingHour() < 8) { await sleep(NIGHT_SLEEP_MS); continue; }
      const remaining = mergeWaitMs();
      // Idle can wait for a full long poll, but a buffered burst must never
      // sit behind one. Use bounded peeks (the relay floors them at 200 ms).
      if (!pending.length || remaining > 0 || !pollHealthy) {
        const peek = pending.length > 0;
        pollHealthy = false;
        const poll = await call('/poll', 'POST', peek
          ? { peek: true, timeout_ms: Math.min(1000, Math.max(200, remaining)) }
          : undefined);
        if (poll.data?.error === 'session_expired') {
          sessionAlert.onExpired(() => {
            log('ALERT: WeChat session expired (errcode -14). Manual re-login required; QR code will NOT be auto-issued.');
          });
          await sleep(60_000);
          continue;
        }
        if (poll.status === 401) {
          log('relay authentication failed (401 unauthorized); check .relay-token for this binding');
          await sleep(30_000);
          continue;
        }
        if (poll.status === 409 || poll.data?.error === 'not_logged_in') {
          log('not logged in, backing off 60s');
          await sleep(60_000);
          continue;
        }
        if (poll.status === 507) { log('relay inbox full, waiting'); await sleep(POLL_MS); continue; }
        if (!poll.data?.ok) {
          const wd = watchdog.onFailure(`poll_http_${poll.status}`);
          if (wd.shouldAlert) {
            log(`WATCHDOG ALERT: polling failing continuously for ${Math.round(wd.elapsedMs / 1000)}s`);
          }
          await sleep(POLL_MS);
          continue;
        }

        if (sessionAlert.onHealthy()) {
          log('session recovered and polling healthy');
        }
        const okWd = watchdog.onSuccess();
        if (okWd.shouldNotifyRecovery) {
          log('WATCHDOG RECOVERED: polling is healthy again');
        }

        const inbox = await call('/inbox?ack=1');
        pollHealthy = true;
        const fresh = inbox.data?.messages ?? [];
        // Sliding burst window: every new arrival re-arms the quiet timer,
        // so "image, then 'what is this?' a few seconds later" lands in one
        // batch instead of dispatching the image alone. Real-device find
        // 2026-12-17: fixed window split an instant image+text pair into
        // two replies and the second lost the image context.
        if (fresh.length) await acceptInbound(fresh);

        // Drain .requeue.json only once polling is healthy and ready to dispatch.
        const requeued = requeueStore.drain();
        if (requeued.length) {
          for (const m of requeued) m[replayed] = true;
          retryQueue.push(...requeued);
          log(`picked up ${requeued.length} requeued dead-letter message(s)`);
        }

        const wait = mergeWaitMs();
        if (wait > 0) {
          // Some relays return an empty peek immediately; avoid a busy loop.
          if (peek && !fresh.length) await sleep(Math.min(50, wait));
          continue;
        }
      }

      const batch = [...retryQueue, ...pending];
      if (batch.length) {
        let ownerUserId = '';
        let lateFileScope = null;
        if (!allowlist || aiTest || adapter.cancel) {
          const who = await call('/whoami', 'GET', undefined, { signal: AbortSignal.timeout(2000) });
          if (who.status === 200 && who.data?.ok === true) ownerUserId = who.data.owner_user_id || '';
          lateFileScope = lateScope(who);
        }
        retryQueue = [];
        pending = [];
        // Control commands are handled as soon as they are fetched, never
        // exposed to the agent or reissued from old retry files.
        const ordinaryBatch = adapter.cancel ? batch.filter(m => !parseFileControl(m)) : batch;
        const result = await processBatch(ordinaryBatch, {
          adapter, sendReply, allowlist, ownerUserId, aiTest, sendAiTestText, lateFileScope,
          backgroundFileDelivery: Boolean(adapter.attempt), directTextLimit: MAX_REPLY_CHARS,
          queuedProbeAfter: message => Boolean(aiTest && message.from_user_id === ownerUserId
            && pending.some(m => m.from_user_id === ownerUserId && isAiTestCommand(m) && !processed.has(m)
              && sameFileConversation(m.file_push_scope, message.file_push_scope))),
          onFileAccepted: (message, receipt) => {
            if (!FILE_ACCEPT_ACK || !lateFileScope || message.from_user_id !== ownerUserId) return;
            const verified = lateFileScope.fileBinding && message.file_push_scope?.binding === lateFileScope.fileBinding;
            const text = '已接单：' + receipt + '。' + (verified ? '可用 /status ' + receipt + ' 查询。' : '');
            return sendAiTestText(message, text, { signal: AbortSignal.timeout(2500) });
          },
          // Same-batch messages already survived the quiet window together;
          // merge them even if their create_time gap exceeds the window
          // (typing a follow-up after an image routinely takes >3s).
          mergeWindowMs: Math.max(MERGE_WINDOW_MS, 15000), processed, pendingSenders,
          quoteIndex, deadLetter, maxRetries: MAX_SEND_RETRIES,
          prepareMessage, typingStart, typingStop, recheckNewer, log,
        });
        retryQueue = result.retry;
        if (result.handled) log(`handled ${result.handled} message(s)`);
      }
      if (!pending.length) await sleep(POLL_MS);
    } catch (e) {
      if (stopping) break;
      pollHealthy = false;
      const wd = watchdog.onFailure(e.message);
      if (wd.shouldAlert) {
        log(`WATCHDOG ALERT: bridge failing continuously for ${Math.round(wd.elapsedMs / 1000)}s (${e.message})`);
      } else {
        log(`bridge error: ${e.message}, retrying`);
      }
      await sleep(POLL_MS);
    }
  }
  clearInterval(lateTimer);
  if (lateDrain) await lateDrain;
  // Persist any remaining in-memory retry/pending messages on graceful shutdown
  // so restarts never drop unconfirmed work.
  const leftover = [...retryQueue, ...pending];
  if (leftover.length) {
    requeueStore.enqueue(leftover);
    log(`saved ${leftover.length} pending/retry message(s) to .requeue.json before exit`);
  }
  instanceLock.release();
  log('bridge stopped');
}

if (isMainModule(import.meta.url)) {
  main();
}
