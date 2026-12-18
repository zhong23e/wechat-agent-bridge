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

import { randomUUID } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, realpathSync, statSync, unlinkSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, join } from 'node:path';
import { fileReplyTimedOut, replyFilePaths } from '../adapters/file-inbox.mjs';
import { createDurableFileInboxAdapter, fileTaskRouteConflict, parseFileControl } from '../adapters/durable-file-inbox.mjs';
import { createWebhookAdapter, webhookDeliveryUnknown, webhookLocalRefusal, webhookRejection } from '../adapters/webhook.mjs';
import { createMuseAdapter } from '../adapters/muse.mjs';
import { createDeepSeekPilot } from '../adapters/deepseek-pilot.mjs';
import { createAiTestSwitch, isAiTestCommand, queuedAt, queuedMonotonicAt, replayed } from '../src/ai-switch.mjs';
import { relayTokenCandidates, resolveBindingPaths } from '../src/bindings.mjs';
import { deliveryDiagnostic, discardHttpRedirect, isOutboundMessageId, requireRelayUploadTicket } from '../src/delivery-receipt.mjs';
import { DeadLetterStore, preserveShutdownHolds, RequeueStore, splitLongText } from '../src/chunking.mjs';
import {
  acquireInstanceLock,
  hasConfirmedHttpMessageId,
  hasConfirmedMessageId,
  isMainModule,
  inspectCredentialPresence,
  readLocalCredentialFile,
  readNonSecretEnvFile,
  readStableRegularText,
  writeFileAtomic,
} from '../src/fs-utils.mjs';
import { downloadMedia, extractMediaRefs, uploadMedia, verifyWebhookOutputFiles } from '../src/media.mjs';
import { isSafeHttpEndpoint, readRelayResponseJson } from '../src/http-body.mjs';
import { WatchdogTracker } from '../src/ops.mjs';
import { MAX_MEDIA_ATTACHMENTS } from '../src/relay-core.mjs';
import { QuoteIndex } from '../src/quote-index.mjs';

const msgKey = (m) => `${m.message_id}:${m.from_user_id}`;
const isRetriedInput = m => Boolean(m[replayed] || m._attempts);
const hasRetryBinding = m => isRetriedInput(m) && m.file_push_scope?.binding != null;
const validMessageBinding = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const replyBindingOf = msg => validMessageBinding(msg?.file_push_scope?.binding) ? msg.file_push_scope.binding : undefined;
const inboxReceipts = Symbol('retained inbox receipts');
const requeueClaimId = Symbol('local durable requeue dispatch');
const inboxEpoch = Symbol('retained inbox binding');
const wechatDeliveryHold = Symbol('wechat may have delivered part or all of this reply');
const webhookBundleDelivery = Symbol('local Webhook bundle receipt counts');
const relayReceipt = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
function quoteScope(message, activeBinding) {
  const proof = message?.file_push_scope;
  if (validMessageBinding(activeBinding) && proof?.binding === activeBinding && validMessageBinding(proof.conversation)) return proof;
  // A modern message without a verified direct route can still carry an inline
  // provider quote, but must not consult any private cached conversation.
  return activeBinding || proof || message?.[inboxReceipts]?.length ? null : undefined;
}
function mergeReceipts(into, extra) {
  if (extra[inboxReceipts]?.length) into[inboxReceipts] = [...(into[inboxReceipts] || []), ...extra[inboxReceipts]];
}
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
    if (last && !isRetriedInput(last) && !isRetriedInput(m) && last.from_user_id === m.from_user_id
        && sameFileConversation(last.file_push_scope, m.file_push_scope)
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
      mergeReceipts(last, m);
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

const MAX_PROCESSED_LEDGER_BYTES = 2 * 1024 * 1024;
class ProcessedStateUnavailable extends Error {}

function readProcessedKeys(file) {
  if (!file) return [];
  try { lstatSync(file); }
  catch (error) {
    if (error.code === 'ENOENT') return [];
    throw new ProcessedStateUnavailable();
  }
  try {
    const contents = readStableRegularText(file, MAX_PROCESSED_LEDGER_BYTES, { fatalUtf8: true });
    const keys = typeof contents === 'string' ? JSON.parse(contents) : null;
    if (Array.isArray(keys) && keys.every(key => typeof key === 'string' && key.length > 0)) return keys;
  } catch { /* preserve unreadable evidence as-is */ }
  throw new ProcessedStateUnavailable();
}

export class ProcessedStore {
  constructor(file, limit = 1000) {
    this.file = file;
    this.limit = limit;
    this.keys = readProcessedKeys(file);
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
      const contents = JSON.stringify(this.keys);
      if (Buffer.byteLength(contents) > MAX_PROCESSED_LEDGER_BYTES) throw new Error('processed_state_size_limit');
      writeFileAtomic(this.file, contents);
    }
  }
}

const maxPendingAuditBytes = 512 * 1024;

export class PendingSendersStore {
  constructor(file, now = Date.now) {
    this.file = file;
    this.now = now;
    this.map = Object.create(null);
    this.historyUnavailable = false;
    if (!file) return;
    let stat;
    try { stat = lstatSync(file); }
    catch (error) { this.historyUnavailable = error.code !== 'ENOENT'; return; }
    if (!stat.isFile() || stat.size > maxPendingAuditBytes) { this.historyUnavailable = true; return; }
    try {
      const history = JSON.parse(readStableRegularText(file, maxPendingAuditBytes, { fatalUtf8: true }));
      if (!history || typeof history !== 'object' || Array.isArray(history)) { this.historyUnavailable = true; return; }
      Object.assign(this.map, history);
    } catch { this.historyUnavailable = true; }
  }

  record(userId) {
    if (typeof userId !== 'string' || !userId) return;
    if (this.historyUnavailable) throw new Error('pending_sender_history_unavailable');
    const ts = this.now();
    const had = Object.hasOwn(this.map, userId);
    const cur = this.map[userId];
    const valid = cur?.user_id === userId && Number.isSafeInteger(cur.count) && cur.count >= 1
      && Number.isSafeInteger(cur.first_seen) && cur.first_seen >= 0;
    this.map[userId] = valid ? { ...cur, count: Math.min(cur.count + 1, Number.MAX_SAFE_INTEGER), last_seen: ts }
      : { user_id: userId, count: 1, first_seen: ts, last_seen: ts };
    try { this.save(); }
    catch (error) {
      if (had) this.map[userId] = cur; else delete this.map[userId];
      throw error;
    }
  }

  remove(userId) {
    if (this.historyUnavailable || !Object.hasOwn(this.map, userId)) return;
    const cur = this.map[userId];
    delete this.map[userId];
    try { this.save(); } catch (error) { this.map[userId] = cur; throw error; }
  }

  list() {
    const rows = [];
    for (const [key, value] of Object.entries(this.map)) {
      if (!value || typeof value !== 'object') continue;
      const { user_id, count, first_seen, last_seen } = value;
      if (typeof user_id !== 'string' || !user_id || user_id !== key || !Number.isSafeInteger(count) || count < 1
          || !Number.isSafeInteger(first_seen) || first_seen < 0 || !Number.isSafeInteger(last_seen)
          || last_seen < 0) continue;
      rows.push({ user_id, count, first_seen, last_seen });
    }
    return rows.sort((a, b) => b.last_seen - a.last_seen);
  }

  save() {
    if (!this.file) return;
    const body = JSON.stringify(this.map, null, 2);
    if (Buffer.byteLength(body) > maxPendingAuditBytes) throw new Error('pending_sender_history_full');
    writeFileAtomic(this.file, body);
  }
}

export class SessionAlertTracker {
  constructor(file, now = Date.now) {
    this.file = file;
    this.now = now;
    let previous = null;
    try { if (file) previous = JSON.parse(readStableRegularText(file, 8192)); }
    catch { /* an unreadable marker is not proof that a notice was issued */ }
    this.alerted = previous?.event === 'session_expired' && Number.isSafeInteger(previous.at) && previous.at >= 0;
  }

  onExpired(onAlert) {
    if (this.alerted) return false;
    this.alerted = true;
    const payload = {
      event: 'session_expired',
      at: this.now(),
      action_required: 'Run `npm run setup` or `node scripts/setup.mjs login` to scan QR manually. QR is never auto-issued.',
    };
    let persisted = true;
    if (this.file) {
      try { writeFileAtomic(this.file, JSON.stringify(payload, null, 2)); }
      catch { persisted = false; }
    }
    onAlert?.({ ...payload, persisted });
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
    || reply.file || reply.file_item || replyFilePaths(reply).length
    || reply.video || reply.video_item || reply.video_path
    || (Array.isArray(reply.items) && reply.items.length)
    || reply.voice || reply.voice_item || reply.voice_path,
  );
}

function replyMediaNames(reply) {
  const files = replyFilePaths(reply);
  const names = files.length > 1 ? [reply.image_path, ...files, reply.video_path]
    : [reply.file_name || reply.image_path || files[0] || reply.video_path];
  return names.filter(Boolean).map(p => basename(String(p)));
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
    mergeReceipts(merged, extra);
    if (extra.create_time_ms != null) merged.create_time_ms = extra.create_time_ms;
  }
  return merged;
}

async function processAiTestBatch(messages, options) {
  const { aiTest, ownerUserId, allowlist, processed, sendAiTestText, log, recheckNewer, onSettled = () => {} } = options;
  const binding = options.lateFileScope?.fileBinding;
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
    if (processed.has(msg) || aiTest.attempted.has(msg)) { onSettled(msg); continue; }
    const command = isAiTestCommand(msg);
    const ownerAllowed = Boolean(ownerUserId && msg.from_user_id === ownerUserId
      && isAllowed(msg.from_user_id, allowlist, ownerUserId));
    if (command && (!ownerAllowed || msg[replayed] || msg._attempts)) { onSettled(msg); continue; }
    if (!command && !(ownerAllowed && aiTest.isArmedFor(msg, ownerUserId, binding))) {
      ordinary.push(msg);
      continue;
    }
    await flush(true);
    if (processed.has(msg) || aiTest.attempted.has(msg)) { onSettled(msg); continue; }
    if (!command && !aiTest.isArmedFor(msg, ownerUserId, binding)) {
      ordinary.push(msg);
      continue;
    }
    if (await aiTest.handle(msg, { command, sendOnce: sendAiTestText, log, binding })) processed.mark(msg);
    onSettled(msg);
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
    + ' stage=' + stage + ' http=' + (http || 'none') + ' reason=' + reason
    + (result.localConfirmationSaved === true ? ' local_receipt_pending=true' : ''));
}

export async function processBatch(messages, options = {}) {
  const {
    adapter, sendReply, allowlist = null, ownerUserId = '', mergeWindowMs = 3000,
    processed = new ProcessedStore(null), pendingSenders = null,
    quoteIndex = null, deadLetter = null, maxRetries = 3,
    prepareMessage = null, typingStart = null, typingStop = null,
    recheckNewer = null, maxRechecks = 2, log = () => {},
    aiTest = null, sendAiTestText = null, lateFileScope = null,
    backgroundFileDelivery = false, preserveProbeTextOrder = false, directTextLimit = 1800,
    queuedProbeAfter = null, onSettled = () => {}, onRelease = () => {}, onDeadLetterDeferred = () => {},
  } = options;
  if (aiTest) return processAiTestBatch(messages, {
    ...options, aiTest, ownerUserId, allowlist, processed, sendAiTestText, log, recheckNewer,
  });
  let dropped = 0;
  let pendingLogUnavailable = false;
  const allowed = [];
  for (const m of messages) {
    if (!isAllowed(m.from_user_id, allowlist, ownerUserId)) {
      dropped++;
      try { pendingSenders?.record(m.from_user_id); }
      catch {
        if (!pendingLogUnavailable) {
          pendingLogUnavailable = true;
          log('pending_sender_log_unavailable; continuing whitelist filtering');
        }
      }
      onSettled(m);
      continue;
    }
    if (processed.has(m)) { onSettled(m); continue; }
    allowed.push(m);
  }
  if (dropped) log(`whitelist dropped ${dropped} message(s)`);

  // Index every individual inbound message before burst merging so users can
  // quote any earlier message inside a burst, not only the last one.
  if (quoteIndex && allowed.length) {
    const notes = allowed.map(m => [{ message_id: m.message_id, from_user_id: m.from_user_id, text: m.text,
      media_names: (m.media || []).map((x) => x.file_name || x.kind).filter(Boolean) }, quoteScope(m, lateFileScope?.fileBinding)]);
    try {
      if (typeof quoteIndex.recordMany === 'function') quoteIndex.recordMany(notes);
      else for (const note of notes) quoteIndex.record(...note);
    } catch { log('inbound_quote_cache_unavailable; continuing task dispatch'); }
  }

  let handled = 0;
  let deadCount = 0;
  const retry = [];
  function recordFailure(msg, attempts, reason, delivery) {
    const recorded = deadLetter?.add({ ...msg, _attempts: attempts }, reason, delivery) !== false;
    if (deadLetter) deadCount++;
    if (recorded) onSettled(msg);
    else onDeadLetterDeferred(msg);
    return recorded;
  }
  for (const rawMsg of mergeMessages(allowed, mergeWindowMs)) {
    let current = rawMsg;
    let confirmedState = '';
    let webhookAccepted = false;
    try {
      // Enrich if this message quotes an earlier message (local index or inline ref_msg).
      if (quoteIndex) {
        current = quoteIndex.enrichMessage(current, quoteScope(current, lateFileScope?.fileBinding));
      }

      if (prepareMessage) current = await prepareMessage(current);

      let reply = null;
      let rechecks = 0;
      const typing = typingStart?.(current).catch(() => {});
      if (!adapter.attempt) await typing;
      try {
        while (true) {
          reply = await adapter.onMessage(current, { scope: lateFileScope });
          // A successful Webhook handoff may already have executed or persisted its work.
          webhookAccepted = adapter.name === 'webhook';
          // A retry is only approved for the original work, never for new chat input.
          if (!webhookAccepted && recheckNewer && !isRetriedInput(current) && rechecks < maxRechecks) {
            const newer = await recheckNewer(current.from_user_id, current.file_push_scope);
            if (Array.isArray(newer) && newer.length > 0) {
              rechecks++;
              const preparedNewer = [];
              for (let nm of newer) {
                if (quoteIndex) {
                  try {
                    quoteIndex.record({
                      message_id: nm.message_id,
                      from_user_id: nm.from_user_id,
                      text: nm.text,
                      media_names: (nm.media || []).map((x) => x.file_name || x.kind).filter(Boolean),
                    }, quoteScope(nm, lateFileScope?.fileBinding));
                  } catch { log('inbound_quote_cache_unavailable; continuing task dispatch'); }
                  nm = quoteIndex.enrichMessage(nm, quoteScope(nm, lateFileScope?.fileBinding));
                }
                if (prepareMessage) {
                  try { nm = await prepareMessage(nm); }
                  catch (error) { for (const extra of newer) onRelease(extra); throw error; }
                }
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
        const sentMeta = result.meta;
        if (hasConfirmedMessageId(sentMeta)) confirmedState = 'confirmed';
        else if (sentMeta?.sent_chunks?.some(ch => isOutboundMessageId(ch?.message_id))) confirmedState = 'partial';
        logFileDeliveryFailure(result, log);
        if (quoteIndex) {
          const mediaNames = replyMediaNames(reply);
          if (Array.isArray(sentMeta?.sent_chunks) && sentMeta.sent_chunks.length > 0) {
            for (let i = 0; i < sentMeta.sent_chunks.length; i++) {
              const ch = sentMeta.sent_chunks[i];
              if (ch?.message_id != null) {
                quoteIndex.record({
                  message_id: ch.message_id,
                  from_user_id: 'bot',
                  text: ch.text || '',
                  media_names: i === sentMeta.sent_chunks.length - 1 ? mediaNames : [],
                }, quoteScope(current, lateFileScope?.fileBinding));
              }
            }
          } else if (sentMeta?.message_id != null) {
            quoteIndex.record({
              message_id: sentMeta.message_id,
              from_user_id: 'bot',
              text: reply.text || '',
              media_names: mediaNames,
            }, quoteScope(current, lateFileScope?.fileBinding));
          }
        }
      }
      processed.mark(current);
      onSettled(current);
      handled++;
    } catch (e) {
      if (confirmedState) {
        // The send crossed its confirmation boundary. Only repair local bookkeeping;
        // replaying the message would re-run the adapter and could duplicate delivery.
        try { processed.mark(current); } catch { /* keep the in-process marker where possible */ }
        try { onSettled(current); } catch { /* do not resubmit a confirmed result */ }
        handled++;
        log(`wechat_${confirmedState}_local_state_failed; not retried`);
        continue;
      }
      // Failure to maintain the quote index must not override the send decision
      // for a multi-chunk reply that may already have reached WeChat.
      if (quoteIndex && Array.isArray(e?.sent_chunks)) {
        try {
          for (const ch of e.sent_chunks) {
            if (ch?.message_id != null) {
              quoteIndex.record({ message_id: ch.message_id, from_user_id: 'bot', text: ch.text || '' },
                quoteScope(current, lateFileScope?.fileBinding));
            }
          }
        } catch { log('partial_reply_quote_index_unavailable'); }
      }
      const attempts = (current._attempts || 0) + 1;
      const rejectedStatus = e?.[webhookRejection];
      const unknownWebhook = e?.[webhookDeliveryUnknown] === true;
      const localWebhookRefusal = e?.[webhookLocalRefusal];
      const heldWechat = e?.[wechatDeliveryHold] || (e?.message === 'webhook_output_refused' ? 'webhook_output_refused' : null);
      const conflictingFile = e?.[fileTaskRouteConflict] === true;
      if (heldWechat || unknownWebhook || rejectedStatus != null || conflictingFile || localWebhookRefusal || webhookAccepted) {
        const reason = conflictingFile ? 'file_task_route_conflict'
          : heldWechat || localWebhookRefusal || (unknownWebhook ? 'webhook_delivery_unknown'
            : rejectedStatus != null ? 'webhook_http_' + rejectedStatus : 'webhook_accepted_result_unresolved');
        const recorded = recordFailure(current, attempts, reason, e?.[webhookBundleDelivery]);
        log(reason + '; ' + (recorded ? (deadLetter ? 'moved to dead-letter, not retried' : 'not retried') : 'dead_letter_local_write_pending; not retried'));
      } else if (deadLetter && attempts >= maxRetries) {
        if (recordFailure(current, attempts, e.message)) {
          log(`message ${current.message_id} moved to dead-letter after ${attempts} attempts (${e.message})`);
        } else log('dead_letter_local_write_pending; not retried');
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
  return readLocalCredentialFile(tokenCandidates);
}

const safeInboundMediaErrors = new Set(['missing_media', 'missing_aes_key', 'invalid_aes_key', 'invalid_aes_key_length',
  'invalid_ciphertext_length', 'missing_encrypt_query_param', 'cdn_redirect_refused', 'cdn_download_invalid_range',
  'cdn_download_version_changed', 'cdn_download_incomplete']);
const inboundMediaWriteErrors = new Set(['EACCES', 'EPERM', 'ENOSPC', 'EROFS', 'ENOTDIR', 'EBUSY']);
function inboundMediaError(error) {
  if (inboundMediaWriteErrors.has(error?.code)) return 'media_local_write_unavailable';
  if (error?.name === 'AbortError' || error?.name === 'TimeoutError') return 'media_download_timeout';
  const reason = typeof error?.message === 'string' ? error.message : '';
  if (safeInboundMediaErrors.has(reason) || /^cdn_download_http_[45][0-9]{2}$/.test(reason)) return reason;
  if (reason.startsWith('media_download_too_large:')) return 'media_download_too_large';
  if (reason.startsWith('truncated_download:') || reason.startsWith('partial_download:')) return 'cdn_download_incomplete';
  return 'media_download_unavailable';
}

function bridgeNumbers(envOrCfg, adapter, relayOverride, defaultPort) {
  const integer = (key, fallback, min, max = 2_147_483_647) => {
    const raw = envOrCfg(key, String(fallback));
    const n = Number(raw);
    if (typeof raw !== 'string' || !/^\d+$/.test(raw) || !Number.isInteger(n) || n < min || n > max) {
      throw new Error('Invalid bridge configuration: ' + key + ' must be an integer between ' + min + ' and ' + max + '.');
    }
    return n;
  };
  return {
    port: relayOverride ? defaultPort : integer('PORT', defaultPort, 1, 65535),
    MERGE_WINDOW_MS: integer('MERGE_WINDOW_MS', 3000, 0),
    POLL_MS: integer('POLL_MS', 2000, 1),
    NIGHT_SLEEP_MS: integer('POLL_NIGHT_SLEEP_MS', 0, 0),
    MAX_REPLY_CHARS: integer('MAX_REPLY_CHARS', 1800, 1),
    MAX_SEND_RETRIES: integer('MAX_SEND_RETRIES', 3, 0),
    MEDIA_DOWNLOAD_CONCURRENCY: integer('MEDIA_DOWNLOAD_CONCURRENCY', 1, 1, 4),
    QUOTE_CACHE_DAYS: integer('QUOTE_CACHE_DAYS', 30, 0, 30),
    FILE_REPLY_TIMEOUT_MS: adapter === 'file' ? integer('FILE_REPLY_TIMEOUT_MS', 120000, 0) : 120000,
  };
}

function bridgeFeatures(envOrCfg) {
  return Object.fromEntries(['DOWNLOAD_MEDIA', 'ENABLE_TYPING', 'PRE_SEND_RECHECK'].map(key => {
    const raw = envOrCfg(key, '1');
    const value = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
    if (value !== '0' && value !== '1' && value !== 'false' && value !== 'true') {
      throw new Error('Invalid bridge configuration: ' + key + ' must be 0, 1, false, or true.');
    }
    return [key, value === '1' || value === 'true'];
  }));
}

function bridgeEndpoint(value, key, allowQuery = false) {
  if (!isSafeHttpEndpoint(value, { allowQuery })) {
    throw new Error('Invalid bridge configuration: ' + key + ' must be an HTTP(S) address without credentials, a fragment' + (allowQuery ? '.' : ' or a query.'));
  }
  return value;
}

// ---- runtime ------------------------------------------------------------

async function main() {
  const args = process.argv.slice(2);
  const supportedChecks = ['--check-config', '--show-settings', '--require-webhook-output', '--require-webhook-signing'];
  const checkConfig = args.includes('--check-config') && new Set(args).size === args.length
    && args.every(arg => supportedChecks.includes(arg));
  const showSettings = args.includes('--show-settings');
  const requireWebhookOutput = args.includes('--require-webhook-output');
  const requireWebhookSigning = args.includes('--require-webhook-signing');
  const usage = 'Use npm run bridge without arguments to start it, or npm run bridge -- --check-config [--show-settings] [--require-webhook-output] [--require-webhook-signing] to validate only.';
  if (args.length === 1 && ['--help', '-h'].includes(args[0])) { console.log(usage); return; }
  if (args.length && !checkConfig) { console.error(usage); process.exitCode = 1; return; }
  const BINDING = process.env.BINDING || 'default';
  const PROJECT_DIR = process.env.MUSE_WECHAT_RELAY_DIR
    || join(homedir(), 'workspace', 'muse-wechat-relay');
  let paths;
  try { paths = resolveBindingPaths({ repoDir: process.cwd(), binding: BINDING }); }
  catch (error) {
    console.error(error.message === 'binding_name_case_mismatch'
      ? 'Invalid bridge configuration: BINDING must use the exact spelling of its saved directory.'
      : error.message === 'binding_directory_unavailable'
        ? 'Invalid bridge configuration: BINDING must refer to a real directory, not a link.'
        : 'Invalid bridge configuration: BINDING must be a valid binding name.');
    process.exitCode = 1; return;
  }
  let fileCfg;
  try { fileCfg = readNonSecretEnvFile(paths.envFile); }
  catch {
    console.error('Invalid bridge configuration: saved bridge settings could not be read safely.');
    process.exitCode = 1; return;
  }
  const envOrCfg = (k, fallback) => (process.env[k] !== undefined ? process.env[k] : (fileCfg[k] ?? fallback));

  const ADAPTER = String(envOrCfg('ADAPTER', 'file')).toLowerCase();
  const relayOverride = process.env.RELAY_URL || process.env.WORKER_URL || fileCfg.RELAY_URL;
  let numeric, features, RELAY_URL, WEBHOOK_URL, webhookOutputDir;
  try {
    if (!['file', 'webhook', 'muse'].includes(ADAPTER)) {
      throw new Error('Invalid bridge configuration: ADAPTER must be file, webhook, or muse (MCP uses npm run mcp).');
    }
    numeric = bridgeNumbers(envOrCfg, ADAPTER, relayOverride, paths.defaultPort);
    features = bridgeFeatures(envOrCfg);
    RELAY_URL = bridgeEndpoint(relayOverride || 'http://127.0.0.1:' + numeric.port, 'RELAY_URL').replace(/\/+$/, '');
    if (ADAPTER === 'webhook') {
      WEBHOOK_URL = bridgeEndpoint(envOrCfg('WEBHOOK_URL', ''), 'WEBHOOK_URL', true);
      const configuredOutput = envOrCfg('WEBHOOK_OUTPUT_DIR', '');
      if (configuredOutput) {
        try {
          webhookOutputDir = realpathSync(configuredOutput);
          if (!statSync(webhookOutputDir).isDirectory()) throw new Error('not a directory');
        } catch { throw new Error('Invalid bridge configuration: WEBHOOK_OUTPUT_DIR must name an existing directory.'); }
      }
    }
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
    return;
  }
  const { MERGE_WINDOW_MS, POLL_MS, NIGHT_SLEEP_MS, MAX_REPLY_CHARS, MAX_SEND_RETRIES, FILE_REPLY_TIMEOUT_MS, MEDIA_DOWNLOAD_CONCURRENCY, QUOTE_CACHE_DAYS } = numeric;
  const tokenFiles = relayTokenCandidates(paths, process.cwd(), PROJECT_DIR);
  const { DOWNLOAD_MEDIA, ENABLE_TYPING, PRE_SEND_RECHECK: ENABLE_PRE_SEND_RECHECK } = features;
  if (checkConfig) {
    if (requireWebhookSigning && ADAPTER !== 'webhook') {
      console.error('Invalid bridge configuration: --require-webhook-signing requires the webhook adapter.');
      process.exitCode = 1; return;
    }
    if (requireWebhookOutput && ADAPTER !== 'webhook') {
      console.error('Invalid bridge configuration: --require-webhook-output requires the webhook adapter.');
      process.exitCode = 1; return;
    }
    if (requireWebhookOutput && !webhookOutputDir) {
      console.error('Invalid bridge configuration: WEBHOOK_OUTPUT_DIR is required when validating a Webhook file bundle.');
      process.exitCode = 1; return;
    }
    const presence = inspectCredentialPresence(process.env.RELAY_TOKEN, tokenFiles);
    if (presence === 'unverified') {
      console.error('Invalid bridge configuration: relay token settings could not be verified. Use a nonempty environment value or regular saved token file.');
      process.exitCode = 1;
      return;
    }
    if (presence === 'missing') {
      console.error('Invalid bridge configuration: RELAY_TOKEN or a relay token file is required.');
      process.exitCode = 1;
      return;
    }
    const signing = ADAPTER === 'webhook' ? inspectCredentialPresence(process.env.WEBHOOK_SECRET, [paths.webhookSecretFile]) : null;
    if (requireWebhookSigning && (signing === 'missing' || signing === 'unverified')) {
      console.error(signing === 'missing' ? 'Invalid bridge configuration: Webhook signing secret is missing.'
        : 'Invalid bridge configuration: Webhook signing secret metadata could not be verified.');
      process.exitCode = 1; return;
    }
    const settings = showSettings ? { merge_window_ms: MERGE_WINDOW_MS, poll_ms: POLL_MS, night_sleep_ms: NIGHT_SLEEP_MS,
      max_reply_chars: MAX_REPLY_CHARS, max_send_retries: MAX_SEND_RETRIES,
      ...(ADAPTER === 'file' ? { file_reply_timeout_ms: FILE_REPLY_TIMEOUT_MS } : {}),
      download_media: DOWNLOAD_MEDIA, media_download_concurrency: MEDIA_DOWNLOAD_CONCURRENCY, quote_cache_days: QUOTE_CACHE_DAYS } : null;
    console.log(JSON.stringify({ ok: true, binding: paths.name, adapter: ADAPTER, relay_token: presence,
      ...(signing ? { webhook_secret: signing } : {}), ...(webhookOutputDir ? { webhook_output_dir: 'configured' } : {}),
      ...(settings ? { settings } : {}) }, null, 2));
    return;
  }
  let RELAY_TOKEN, WEBHOOK_SECRET = '';
  try {
    RELAY_TOKEN = loadRelayToken(tokenFiles);
    if (ADAPTER === 'webhook') {
      WEBHOOK_SECRET = process.env.WEBHOOK_SECRET?.trim() || readLocalCredentialFile([paths.webhookSecretFile]);
    }
  } catch {
    console.error('Bridge credential file could not be read safely.');
    process.exitCode = 1;
    return;
  }
  const MEDIA_DIR = envOrCfg('MEDIA_DIR', paths.mediaDir);
  const allowlist = parseAllowlist(envOrCfg('ALLOWED_USER_IDS', ''));

  if (!RELAY_TOKEN) {
    console.error(`RELAY_TOKEN env or .relay-token file is required (binding=${paths.name})`);
    process.exit(1);
  }
  mkdirSync(paths.baseDir, { recursive: true });
  const instanceLock = acquireInstanceLock(paths.bridgeLockFile);
  if (!instanceLock.ok) {
    const lockDetails = {
      lock_reclaim_busy: 'stale lock recovery is already in progress or was interrupted',
      lock_reclaim_blocked: 'could not safely recover the stale lock',
      lock_owner_changed: 'the existing lock changed during recovery',
    };
    const detail = lockDetails[instanceLock.reason]
      ?? (instanceLock.holderPid == null ? 'existing lock has no confirmed owner' : 'another bridge instance may be running');
    console.error(`bridge instance blocked for binding=${paths.name} (pid=${instanceLock.holderPid ?? 'unknown'}): ${detail}`);
    process.exit(1);
  }
  process.on('exit', () => instanceLock.release());

  let processed, attempted;
  try {
    processed = new ProcessedStore(paths.processedFile);
    if (ADAPTER === 'file') attempted = new ProcessedStore(join(paths.runDir, 'ai-test-attempted.json'));
  } catch (error) {
    if (!(error instanceof ProcessedStateUnavailable)) throw error;
    console.error('processed_state_unavailable: bridge did not start. Preserve the local ledger and reconcile prior work before restarting.');
    process.exitCode = 1;
    instanceLock.release();
    return;
  }

  let adapter;
  if (ADAPTER === 'file') {
    adapter = createDurableFileInboxAdapter({
      dir: envOrCfg('FILE_BRIDGE_DIR', paths.fileBridgeDir),
      timeoutMs: FILE_REPLY_TIMEOUT_MS,
      journalDir: join(paths.runDir, 'file-delivery'),
    });
  } else if (ADAPTER === 'webhook') {
    adapter = createWebhookAdapter({
      url: WEBHOOK_URL,
      secret: WEBHOOK_SECRET,
    });
  } else {
    adapter = createMuseAdapter({ projectDir: PROJECT_DIR });
  }

  const aiTest = ADAPTER === 'file'
    ? createAiTestSwitch({
      attempted,
      deepSeek: createDeepSeekPilot({
        apiKey: process.env.DEEPSEEK_API_KEY,
        budgetDir: join(process.cwd(), '.run', 'deepseek-pilot'),
      }),
    })
    : null;
  const pendingSenders = new PendingSendersStore(paths.pendingSendersFile);
  const sessionAlert = new SessionAlertTracker(paths.sessionAlertFile);
  const quoteIndex = new QuoteIndex(paths.quoteIndexFile, { ttlMs: QUOTE_CACHE_DAYS * 86_400_000 });
  const deadLetter = new DeadLetterStore(paths.deadLetterFile);
  const requeueStore = new RequeueStore(paths.requeueFile, { dispatchFile: paths.requeueDispatchFile });
  const watchdog = new WatchdogTracker(paths.watchdogFile, {
    maintenanceFile: paths.maintenanceFile,
    bridgeInstance: { pid: instanceLock.pid, started_at: instanceLock.startedAt },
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
  if (quoteIndex.historyState === 'unavailable') log('stored_quote_history_unavailable; saved history preserved');
  let watchdogWriteUnavailable = false;
  function observeWatchdogWrite(result) {
    const unavailable = result.persisted === false;
    if (unavailable !== watchdogWriteUnavailable) {
      watchdogWriteUnavailable = unavailable;
      log(unavailable ? 'watchdog local state write unavailable' : 'watchdog local state write restored');
    }
    return result;
  }

  async function call(path, method = 'GET', body, { signal } = {}) {
    // The relay can legitimately long-poll iLink for 90 seconds; other loopback calls cannot hang the bridge.
    const res = await fetch(`${RELAY_URL}${path}`, {
      method,
      redirect: 'error',
      headers: { authorization: `Bearer ${RELAY_TOKEN}`, 'content-type': 'application/json' },
      body: method === 'POST' ? JSON.stringify(body ?? {}) : undefined,
      signal: signal ?? AbortSignal.timeout(path === '/poll' ? 105_000 : 22_000),
    });
    if (discardHttpRedirect(res)) throw new Error('relay_redirect_refused');
    let data = null;
    try { data = await readRelayResponseJson(res, path); } catch { /* status carries it */ }
    return { status: res.status, data };
  }

  async function sendAiTestText(msg, text, { signal } = {}) {
    // One text bubble, one request. Do not retry an ambiguous receipt or chunk it.
    const res = await call('/send', 'POST', {
      to_user_id: msg.from_user_id, context_token: msg.context_token, text, reply_binding: replyBindingOf(msg),
    }, { signal });
    return res.status === 200 ? res.data : null;
  }

  async function requestUploadUrl(payload) {
    const result = await call('/media/upload_url', 'POST', payload);
    try { return requireRelayUploadTicket(result); }
    catch (error) {
      if (payload.reply_binding && result.status === 409 && error.message === 'binding_scope_changed') {
        error[wechatDeliveryHold] = 'reply_binding_changed';
      }
      throw error;
    }
  }

  async function prepareMessage(msg) {
    if (!DOWNLOAD_MEDIA) return msg;
    const refs = extractMediaRefs(msg.item_list);
    if (!refs.length) return msg;
    async function downloadOne(ref) {
      const extension = (typeof ref.file_name === 'string' ? /\.[A-Za-z0-9]{1,12}$/.exec(ref.file_name)?.[0] : null) || '.bin';
      // Provider IDs and display names need not be unique across senders.
      const savePath = join(MEDIA_DIR, 'inbound-' + randomUUID() + extension);
      try {
        const result = await downloadMedia({
          media: ref.media,
          aeskey: ref.aeskey,
          kind: ref.kind,
          fileName: ref.file_name,
          savePath,
        });
        return { kind: result.kind, path: result.path, file_name: result.file_name, size: result.size };
      } catch (e) {
        const reason = inboundMediaError(e);
        log(`media download failed (${ref.kind}): ${reason}`);
        return { kind: ref.kind, error: reason, file_name: ref.file_name };
      }
    }
    const downloaded = new Array(refs.length);
    let next = 0;
    async function downloadPending() {
      while (next < refs.length) {
        const index = next++;
        downloaded[index] = await downloadOne(refs[index]);
      }
    }
    await Promise.all(Array.from({ length: Math.min(MEDIA_DOWNLOAD_CONCURRENCY, refs.length) }, downloadPending));
    return { ...msg, downloaded_media: downloaded };
  }

  // These matching relay rejections establish that a fresh submit did not deliver.
  const knownUnsent = new Map([
    [400, new Set(['missing_to_user_id', 'nothing_to_send', 'voice_not_supported', 'too_many_attachments'])],
    [401, new Set(['unauthorized', 'session_expired'])],
    [409, new Set(['not_logged_in'])],
  ]);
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
    const files = replyFilePaths(reply);
    const localAssets = files.length + Number(Boolean(reply.image_path)) + Number(Boolean(reply.video_path));
    const attachmentCount = provided.length + localAssets + items.filter(it => [2, 4, 5].includes(Number(it?.type))).length;
    const textChunks = reply.text ? splitLongText(reply.text, MAX_REPLY_CHARS) : [];
    const webhookBundle = ADAPTER === 'webhook' && Array.isArray(reply.file_paths);
    const webhookMedia = ADAPTER === 'webhook' && attachmentCount > 0;
    if (webhookMedia) {
      const planned = provided.length + localAssets + items.length + textChunks.length;
      if (attachmentCount > MAX_MEDIA_ATTACHMENTS || planned > 2 * MAX_MEDIA_ATTACHMENTS) {
        throw new Error('webhook_output_refused');
      }
    }
    if (webhookBundle) {
      // Verify all bundle sources before uploading any. The actual open revalidates identity.
      verifyWebhookOutputFiles(webhookOutputDir, files);
    }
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
    const outgoingBinding = replyBindingOf(msg);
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
    } : { sourceRoot: webhookOutputDir,
      requestUploadUrl: outgoingBinding ? data => requestUploadUrl({ ...data, reply_binding: outgoingBinding }) : requestUploadUrl };
    if (reply.image_path) {
      const uploaded = await uploadMedia({
        kind: 'image',
        filePath: reply.image_path,
        toUserId: msg.from_user_id,
        ...uploadOptions,
      });
      items.push(uploaded.item);
    }
    for (const path of files) {
      const uploaded = await uploadMedia({
        kind: 'file',
        filePath: path,
        fileName: (files.length === 1 && reply.file_name) || basename(path),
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
      const replyBinding = path === '/send' ? replyBindingOf(msg) : undefined;
      const body = replyBinding ? { ...payload, reply_binding: replyBinding } : payload;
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
          res = await call(path, 'POST', body, { signal: AbortSignal.timeout(30_000) });
        } catch (error) {
          if (!beforeSend) error[wechatDeliveryHold] = 'wechat_delivery_unknown';
          error.fileDeliveryDiagnostic = deliveryDiagnostic('submit', 0,
            error?.name === 'TimeoutError' || error?.name === 'AbortError' ? 'relay_timeout' : 'relay_transport');
          throw error;
        }
        if (hasConfirmedHttpMessageId(res)) return res.data;
        lastRes = res;
        // An ordinary submission without a receipt may already have reached WeChat.
        // Even its retry must not resend without evidence the relay never delivered it.
        if (!beforeSend || (res.status >= 400 && res.status < 500)) break;
        if (attempt < retries) await sleep(500 * 2 ** attempt);
      }
      const cause = lastRes?.data?.error || (lastRes?.data?.ok ? 'send_not_confirmed' : lastRes?.status);
      const error = new Error(`send failed: ${cause}`);
      if (replyBinding && lastRes?.status === 409 && cause === 'binding_scope_changed') {
        error[wechatDeliveryHold] = 'reply_binding_changed';
        error.fileWasNotSubmitted = true;
      } else if (!beforeSend && !knownUnsent.get(lastRes?.status)?.has(lastRes?.data?.error)) {
        error[wechatDeliveryHold] = 'wechat_delivery_unknown';
      }
      error.fileDeliveryDiagnostic = deliveryDiagnostic('submit', lastRes?.status, cause);
      if (path === '/push' && lastRes?.status === 409 && ['file_context_unverified', 'binding_scope_changed', 'not_logged_in'].includes(cause)) {
        error.fileWasNotSubmitted = true; // the guarded relay checked before iLink
      }
      throw error;
    };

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

    if (webhookMedia) {
      // Match the published iLink sender's singleton item requests. A receipt covers only its own part.
      const parts = [...provided, ...items].map(item => ({ items: [item] }));
      for (const text of textChunks) parts.push({ text });
      const receipts = new Set();
      for (const part of parts) {
        try {
          lastResult = await sendWithConfirm({ to_user_id: msg.from_user_id, context_token: msg.context_token, ...part }, 0);
          const receipt = String(lastResult.message_id);
          if (receipts.has(receipt)) throw new Error('webhook_bundle_receipt_reused');
          receipts.add(receipt);
          sentChunks.push({ message_id: lastResult.message_id, text: part.text ?? '' });
        } catch (error) {
          error.sent_chunks = sentChunks;
          error[webhookBundleDelivery] = { mode: webhookBundle ? 'webhook_bundle' : 'webhook_media',
            confirmed_parts: sentChunks.length, planned_parts: parts.length };
          if (sentChunks.length) error[wechatDeliveryHold] = 'wechat_delivery_partial';
          else error[wechatDeliveryHold] ??= webhookBundle ? 'webhook_bundle_not_delivered' : 'webhook_media_not_delivered';
          throw error;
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
          if (!beforeSend && sentChunks.length) err[wechatDeliveryHold] = 'wechat_delivery_partial';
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

  // Writing the indicator is best effort; a stuck relay response must not hold up a real reply.
  const callTyping = (path, msg) => call(path, 'POST', {
    to_user_id: msg.from_user_id, context_token: msg.context_token, reply_binding: replyBindingOf(msg),
  }, { signal: AbortSignal.timeout(750) });
  const typingStart = ENABLE_TYPING ? (msg) => callTyping('/typing/start', msg) : null;
  const typingStop = ENABLE_TYPING ? (msg) => callTyping('/typing/stop', msg) : null;

  let pending = [];
  let retryQueue = [];
  let lastInboundMonotonic = 0;
  let pollHealthy = false;
  let fileControlBarrier = Promise.resolve();
  let fileControlOutput = Promise.resolve();
  let readMode = ADAPTER === 'file' ? 'probe' : 'legacy';
  let retainedBinding = '';
  const claimedReceipts = new Set();
  const settledReceipts = new Set();
  const deferredDeadLetters = new Set();
  let nextAckAt = 0;

  function flushDeferredDeadLetters() {
    if (!deferredDeadLetters.size) return true;
    if (!deadLetter.flush()) return false;
    for (const msg of deferredDeadLetters) settleInbox(msg);
    deferredDeadLetters.clear();
    log('dead_letter_local_state_recovered');
    return true;
  }

  const pendingDispatchSettlements = new Set();
  let requeuePickupIssue = '';
  function flushDispatchSettlements() {
    for (const id of pendingDispatchSettlements) {
      try { requeueStore.settleDispatch(id); pendingDispatchSettlements.delete(id); }
      catch { break; } // Retry only local evidence cleanup, never the Agent.
    }
  }

  function settleInbox(message) {
    const claimId = message[requeueClaimId];
    if (claimId) {
      pendingDispatchSettlements.add(claimId);
      flushDispatchSettlements();
    }
    for (const id of message[inboxReceipts] ?? []) {
      if (claimedReceipts.has(id)) settledReceipts.add(id);
    }
  }

  function releaseInbox(message) {
    for (const id of message[inboxReceipts] ?? []) {
      if (!settledReceipts.has(id)) claimedReceipts.delete(id);
    }
  }

  async function readRelayInbox({ probeOnly = false } = {}) {
    if (readMode !== 'legacy') {
      // The bridge can settle previous-login receipts without handing their messages to any Agent.
      const res = await call('/inbox?mode=retained&scope=maintenance', 'GET', undefined, { signal: AbortSignal.timeout(3000) });
      const data = res.data;
      if (res.status === 409 && data?.error === 'not_logged_in') return [];
      if (readMode === 'probe' && (res.status === 404 || (res.status === 200 && data?.ok && Array.isArray(data.messages)))) {
        readMode = 'legacy';
        log('relay uses legacy inbox pickup; update both processes for crash-safe pickup');
      } else {
        if (res.status !== 200 || !data?.ok || data.retained !== true || !/^[a-f0-9]{64}$/.test(data.binding || '')
          || !Array.isArray(data.entries) || data.entries.some(e => !relayReceipt.test(e?.id || '') || !e?.message || typeof e.message !== 'object')) {
          throw new Error('retained inbox unavailable');
        }
        readMode = 'retained';
        if (retainedBinding && retainedBinding !== data.binding) {
          // Never dispatch an in-memory receipt from before the account changed.
          pending = pending.filter(m => !m[inboxReceipts]?.length);
          retryQueue = retryQueue.filter(m => !m[inboxReceipts]?.length);
          claimedReceipts.clear();
          settledReceipts.clear();
        }
        retainedBinding = data.binding;
        const fresh = [];
        for (const { id, message, previous_login: previousLogin } of data.entries) {
          if (claimedReceipts.has(id)) continue;
          claimedReceipts.add(id);
          message[inboxReceipts] = [id];
          message[inboxEpoch] = retainedBinding;
          // A verified previous login is not allowed to issue new work in this binding.
          if (previousLogin === true || (message.file_push_scope?.binding && message.file_push_scope.binding !== retainedBinding)) {
            settleInbox(message);
            continue;
          }
          fresh.push(message);
        }
        return fresh;
      }
    }
    if (probeOnly) return [];
    const legacy = await call('/inbox?ack=1');
    if (legacy.status !== 200 || !legacy.data?.ok || !Array.isArray(legacy.data.messages)) throw new Error('legacy inbox pickup failed');
    return legacy.data.messages;
  }

  async function flushInboxAcks() {
    if (!settledReceipts.size || performance.now() < nextAckAt) return;
    const ids = [...settledReceipts].slice(0, 200);
    try {
      const response = await call('/inbox/ack', 'POST', { binding: retainedBinding, ids, scope: 'maintenance' }, { signal: AbortSignal.timeout(2000) });
      const acknowledged = response.data?.acknowledged;
      // Zero is valid after an earlier idempotent receipt acknowledgement.
      if (response.status !== 200 || response.data?.ok !== true || !Number.isInteger(acknowledged)
          || acknowledged < 0 || acknowledged > ids.length) throw new Error('ack not confirmed');
      for (const id of ids) {
        settledReceipts.delete(id);
        claimedReceipts.delete(id);
      }
    } catch {
      nextAckAt = performance.now() + 1000;
      log('retained inbox acknowledgement not confirmed; will retry by receipt');
    }
  }

  function handleFileControls(controls) {
    if (!controls.length) return fileControlBarrier;
    const action = fileControlBarrier.then(async () => {
      const scope = lateScope(await call('/whoami', 'GET', undefined, { signal: AbortSignal.timeout(2000) }));
      if (!scope || stopping) { for (const [message] of controls) releaseInbox(message); return; }
      for (const [message, command] of controls) {
        if (message[inboxReceipts]?.length && message[inboxEpoch] !== scope.fileBinding) { releaseInbox(message); continue; }
        if (message._attempts || message[replayed] || processed.has(message)
          || message.from_user_id !== scope.owner || !isAllowed(message.from_user_id, allowlist, scope.owner)) {
          settleInbox(message);
          continue;
        }
        let text;
        if (command.kind === 'help') text = adapter.help(scope, message);
        else if (command.kind === 'doctor') text = adapter.doctor(scope, message);
        else if (command.kind === 'timing') text = adapter.timing(scope, message);
        else if (command.kind === 'cancel') text = adapter.cancel(scope, command.receipt, message);
        else if (command.kind === 'tasks') text = adapter.tasks(scope, message, command.filter, command.page);
        else text = adapter.status(scope, command.receipt, message);
        processed.mark(message);
        settleInbox(message);
        if (!text) continue;
        // A stalled control reply must never hold the actual state change
        // hostage. Replies stay ordered and are not retried on uncertainty.
        fileControlOutput = fileControlOutput.then(() => sendAiTestText(message, text,
          { signal: AbortSignal.timeout(2500) })).catch(() => {});
      }
    });
    fileControlBarrier = action.catch(() => {
      for (const [message] of controls) releaseInbox(message);
      log('file control failed; check the local relay or task journal');
    });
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
      lastInboundMonotonic = performance.now();
      const queueWallTime = Date.now();
      for (const m of ordinary) {
        m[queuedAt] = queueWallTime;
        m[queuedMonotonicAt] = lastInboundMonotonic;
      }
      pending.push(...ordinary);
    }
    await handleFileControls(controls);
    return controls;
  }

  const mergeWaitMs = () => pending.length && !retryQueue.length && MERGE_WINDOW_MS > 0
    ? Math.max(0, Math.ceil(lastInboundMonotonic + MERGE_WINDOW_MS - performance.now()))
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
          if (processed.has(m) || aiTest?.attempted.has(m)) { settleInbox(m); continue; }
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
      if ((p.data?.ok && (p.data.received > 0 || p.data.inbox_size > 0)) || p.status === 507) {
        const incoming = await readRelayInbox();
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
    if (!scope) { lateProbeAfter = performance.now() + 2000; return; }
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
    const mediaNames = replyMediaNames(ready.reply);
    for (const [i, chunk] of chunks.entries()) {
      if (chunk.message_id != null) {
        quoteIndex.record({ message_id: chunk.message_id, from_user_id: 'bot', text: chunk.text || '',
          media_names: i === chunks.length - 1 ? mediaNames : [] }, quoteScope(ready.msg, scope.fileBinding));
      }
    }
  }

  // File replies can arrive while an idle iLink long poll is in progress.
  // Keep a single separate drain so late replies never need another inbox event.
  const lateTimer = ADAPTER === 'file' ? setInterval(() => {
    if (stopping || lateDrain || performance.now() < lateProbeAfter || !adapter.hasReadyLateReply()) return;
    lateDrain = drainLateFileReply()
      .catch(() => { lateProbeAfter = performance.now() + 2000; log('late file reply drain failed; check the local runtime state'); })
      .finally(() => { lateDrain = null; });
  }, 125).unref() : null;

  log(`bridge started adapter=${adapter.name} -> ${RELAY_URL}`);
  // This acknowledgement means local configuration, adapter and lock initialized.
  // The optional first network read below is not a condition for local startup.
  if (process.connected) process.send?.({ type: 'wechat_bridge_ready' }, () => {});
  if (ADAPTER === 'file') {
    try {
      const buffered = await readRelayInbox({ probeOnly: true });
      await acceptInbound(buffered);
      if (buffered.length) pollHealthy = true;
    } catch { log('could not inspect retained inbox at startup; will retry'); }
  }


  while (!stopping) {
    try {
      flushDispatchSettlements();
      if (!flushDeferredDeadLetters()) { await sleep(Math.max(250, POLL_MS)); continue; }
      await flushInboxAcks();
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
          sessionAlert.onExpired(({ persisted }) => {
            log('ALERT: WeChat session expired (errcode -14). Manual re-login required; QR code will NOT be auto-issued.');
            if (!persisted) log('session alert local state write unavailable');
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
        const full = poll.status === 507;
        if (full && ADAPTER !== 'file') { log('relay inbox full, waiting'); await sleep(POLL_MS); continue; }
        if (!full && !poll.data?.ok) {
          const wd = observeWatchdogWrite(watchdog.onFailure(`poll_http_${poll.status}`));
          if (wd.shouldAlert) {
            log(`WATCHDOG ALERT: polling failing continuously for ${Math.round(wd.elapsedMs / 1000)}s`);
          }
          await sleep(POLL_MS);
          continue;
        }

        if (sessionAlert.onHealthy()) {
          log('session recovered and polling healthy');
        }
        const okWd = observeWatchdogWrite(watchdog.onSuccess());
        if (okWd.shouldNotifyRecovery) {
          log('WATCHDOG RECOVERED: polling is healthy again');
        }

        const fresh = await readRelayInbox();
        pollHealthy = true;
        // Sliding burst window: every new arrival re-arms the quiet timer,
        // so "image, then 'what is this?' a few seconds later" lands in one
        // batch instead of dispatching the image alone. Real-device find
        // 2026-12-17: fixed window split an instant image+text pair into
        // two replies and the second lost the image context.
        if (fresh.length) await acceptInbound(fresh);

        // Persist the exact dispatch inputs before clearing the manual queue.
        // A leftover dispatch from another run is review evidence, never executable work.
        try {
          const pickup = requeueStore.claim();
          if (pickup.blocked && requeuePickupIssue !== 'held') log('requeue dispatch still unresolved; new manual items remain queued');
          requeuePickupIssue = pickup.blocked ? 'held' : '';
          for (const { id, message } of pickup.items) retryQueue.push({ ...message, [replayed]: true, [requeueClaimId]: id });
          if (pickup.items.length) log(`picked up ${pickup.items.length} requeued dead-letter message(s)`);
        } catch {
          if (requeuePickupIssue !== 'unavailable') log('requeue pickup unavailable; original work kept for local review');
          requeuePickupIssue = 'unavailable';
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
        const needsOwner = !allowlist || aiTest || adapter.cancel;
        if (needsOwner || batch.some(message => hasRetryBinding(message) || validMessageBinding(message.file_push_scope?.binding))) {
          try {
            const who = await call('/whoami', 'GET', undefined, { signal: AbortSignal.timeout(2000) });
            if (who.status === 200 && who.data?.ok === true) ownerUserId = who.data.owner_user_id || '';
            lateFileScope = lateScope(who);
          } catch (error) {
            if (needsOwner) throw error;
            // A proof lookup added for scoped input must not abort unrelated work.
          }
        }
        if (!lateFileScope && batch.some(message => message[inboxReceipts]?.length)) {
          pollHealthy = false;
          await sleep(POLL_MS);
          continue;
        }
        retryQueue = [];
        pending = [];
        const dispatchable = batch.filter(message => {
          const retry = hasRetryBinding(message);
          const original = message.file_push_scope?.binding;
          const current = lateFileScope?.fileBinding;
          const bound = validMessageBinding(original) && validMessageBinding(current);
          if (bound ? original === current : !retry) return true;
          // Legacy input with no proof stays compatible, but a verified old login never forwards.
          const reason = retry ? (bound ? 'retry_binding_changed' : 'retry_binding_unverified') : 'inbound_binding_changed';
          if (deadLetter.add(message, reason)) settleInbox(message);
          else deferredDeadLetters.add(message);
          log(reason + '; not dispatched');
          return false;
        });
        // Control commands are handled as soon as they are fetched, never
        // exposed to the agent or reissued from old retry files.
        const ordinaryBatch = adapter.cancel ? dispatchable.filter(m => {
          if (m[inboxReceipts]?.length) {
            if (m[inboxEpoch] !== lateFileScope?.fileBinding) { releaseInbox(m); return false; }
            if (adapter.admitted(m, lateFileScope)) { settleInbox(m); return false; }
          }
          return !parseFileControl(m);
        }) : dispatchable;
        const result = await processBatch(ordinaryBatch, {
          adapter, sendReply, allowlist, ownerUserId, aiTest, sendAiTestText, lateFileScope,
          onSettled: settleInbox, onRelease: releaseInbox,
          onDeadLetterDeferred: msg => deferredDeadLetters.add(msg),
          backgroundFileDelivery: Boolean(adapter.attempt), directTextLimit: MAX_REPLY_CHARS,
          queuedProbeAfter: message => Boolean(aiTest && message.from_user_id === ownerUserId
            && pending.some(m => m.from_user_id === ownerUserId && isAiTestCommand(m) && !processed.has(m)
              && sameFileConversation(m.file_push_scope, message.file_push_scope))),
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
      const wd = observeWatchdogWrite(watchdog.onFailure(e.message));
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
  if (!flushDeferredDeadLetters()) log('dead_letter_local_write_pending_on_exit');
  // Persist any remaining in-memory retry/pending messages on graceful shutdown
  // so restarts never drop unconfirmed work.
  await flushInboxAcks();
  flushDispatchSettlements();
  const leftover = [...retryQueue, ...pending].filter(m => !m[inboxReceipts]?.length && !m[requeueClaimId]);
  if (leftover.length) {
    try {
      requeueStore.enqueue(leftover);
      log(`saved ${leftover.length} pending/retry message(s) to .requeue.json before exit`);
    } catch {
      const held = preserveShutdownHolds(paths.requeueShutdownDir, leftover);
      if (held.saved) log('requeue_shutdown_hold_saved count=' + held.saved + '; not queued for replay');
      if (held.unsaved) log('requeue_shutdown_leftovers_not_saved count=' + held.unsaved + '; existing queue kept');
      process.exitCode = 1;
    }
  }
  instanceLock.release();
  log('bridge stopped');
}

if (isMainModule(import.meta.url)) {
  main();
}
