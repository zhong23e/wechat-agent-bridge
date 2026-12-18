// webhook.mjs — POST each message to a user-configured URL.
// Headers: X-Relay-Signature: sha256=<HMAC-SHA256(secret, raw body) hex>
// so the receiver can verify the bridge really sent it.
// Reply options for the agent:
//   a) respond 200 with {"text": "...", "image_path"?: "...", "file_path"?: "...", "video_path"?: "..."} -> bridge sends it via /send;
//   b) respond 200/204 empty and later call POST /send on the relay
//      itself (async agents, long tasks) -> bridge sends nothing.
// Explicit non-acceptance can use bounded backoff. An ambiguous 5xx or
// lost POST response is not repeated: the receiver may already have run it.
import { createHmac, randomUUID } from 'node:crypto';
import { discardHttpRedirect } from '../src/delivery-receipt.mjs';
import { readBoundedHttpText } from '../src/http-body.mjs';
import { replyFilePaths, validReplyFilePathList } from './file-inbox.mjs';

export const webhookRejection = Symbol('explicit webhook rejection');
export const webhookLocalRefusal = Symbol('webhook input refused locally');
export const webhookDeliveryUnknown = Symbol('webhook result unknown');
export const MAX_WEBHOOK_JSON_BYTES = 2 * 1024 * 1024;

export function signBody(secret, rawBody) {
  return `sha256=${createHmac('sha256', secret).update(rawBody).digest('hex')}`;
}

export function normalizeWebhookReply(data) {
  if (!data || typeof data !== 'object' || !validReplyFilePathList(data)) return null;
  const text = typeof data.text === 'string' && data.text.trim() ? data.text : undefined;
  const hasPayload = Boolean(
    text || data.image || data.image_item || data.image_path
    || data.file || data.file_item || replyFilePaths(data).length
    || data.video || data.video_item || data.video_path
    || (Array.isArray(data.items) && data.items.length)
    || data.voice || data.voice_path,
  );
  if (!hasPayload) return null;
  const out = { text, image: data.image };
  for (const key of ['image_item', 'image_path', 'file', 'file_item', 'file_path', 'file_paths', 'file_name', 'video', 'video_item', 'video_path', 'play_length', 'items', 'voice', 'voice_path']) {
    if (data[key] !== undefined) out[key] = data[key];
  }
  return out;
}

const INLINE_RETRY_AFTER_MS = 8000;
function retryAfterMs(value, now) {
  if (typeof value !== 'string') return 0;
  const raw = value.trim();
  if (!raw) return 0;
  if (/^\d+$/.test(raw)) { const digits = raw.replace(/^0+(?=\d)/, ''); return digits.length > 8 ? Infinity : Number(digits) * 1000; }
  if (!/^[A-Za-z]{3}, \d{2} [A-Za-z]{3} \d{4} \d{2}:\d{2}:\d{2} GMT$/.test(raw)) return Infinity;
  const until = Date.parse(raw);
  // Date.parse normalizes impossible dates and can ignore the weekday.
  return Number.isFinite(until) && new Date(until).toUTCString() === raw ? Math.max(0, until - now()) : Infinity;
}

export function createWebhookAdapter({
  url,
  secret = '',
  fetchImpl = fetch,
  maxAttempts = 4,
  baseDelayMs = 1000,
  timeoutMs = 30_000,
  now = Date.now,
  sleep = (ms) => new Promise((r) => setTimeout(r, ms)),
} = {}) {
  if (!url) throw new Error('webhook adapter: url is required');
  return {
    name: 'webhook',
    async onMessage(msg) {
      const rawBody = JSON.stringify(msg);
      if (Buffer.byteLength(rawBody) > MAX_WEBHOOK_JSON_BYTES) {
        const refused = new Error('webhook_input_too_large');
        refused[webhookLocalRefusal] = 'webhook_input_too_large';
        throw refused;
      }
      const headers = { 'content-type': 'application/json', 'x-relay-delivery-id': randomUUID() };
      if (secret) headers['x-relay-signature'] = signBody(secret, rawBody);
      let lastError = null;
      for (let attempt = 1; attempt <= maxAttempts; attempt++) {
        let backoff = baseDelayMs * 2 ** (attempt - 1);
        const ctrl = timeoutMs > 0 ? new AbortController() : null;
        const timer = ctrl ? setTimeout(() => ctrl.abort(), timeoutMs) : null;
        try {
          const res = await fetchImpl(url, {
            method: 'POST',
            redirect: 'error',
            headers: { ...headers, 'x-relay-attempt': String(attempt) },
            body: rawBody,
            ...(ctrl ? { signal: ctrl.signal } : {}),
          });
          if (discardHttpRedirect(res)) throw new Error('webhook redirect refused');
          const outcome = res.headers?.get?.('x-relay-agent-outcome');
          if (outcome === 'unknown') throw new Error('webhook Agent reported an uncertain outcome');
          if (res.status >= 200 && res.status < 300) {
            if (res.status === 204 || res.status === 205) return null;
            // Read the full body before treating an empty response as a valid async acknowledgment.
            // A truncated or malformed reply leaves the receiver's outcome unknown.
            let data;
            if (typeof res.text === 'function') {
              const raw = await readBoundedHttpText(res, MAX_WEBHOOK_JSON_BYTES, { fatalUtf8: true });
              if (!raw.trim()) return null;
              data = JSON.parse(raw);
            } else {
              data = await res.json();
            }
            const reply = normalizeWebhookReply(data);
            if (!reply) throw new Error('webhook response has no supported reply');
            return reply;
          }
          const serverError = res.status >= 500 && res.status < 600;
          const clientError = res.status >= 400 && res.status < 500;
          void res.body?.cancel?.().catch(() => {});
          // A non-idempotent POST may have started work before a server/proxy failed.
          if ((!clientError && !serverError) || (serverError && outcome !== 'not_accepted')) {
            throw new Error('webhook server did not establish non-acceptance');
          }
          lastError = new Error(`webhook responded ${res.status}`);
          lastError[webhookRejection] = res.status;
          if (res.status !== 429 && !serverError) break;
          const hint = retryAfterMs(res.headers?.get?.('retry-after'), now);
          if (hint > INLINE_RETRY_AFTER_MS) break;
          backoff = Math.max(backoff, hint);
        } catch (cause) {
          const unknown = new Error('webhook_delivery_unknown', { cause });
          unknown[webhookDeliveryUnknown] = true;
          throw unknown;
        } finally {
          if (timer) clearTimeout(timer);
        }
        if (attempt < maxAttempts) await sleep(backoff);
      }
      throw lastError || new Error('webhook delivery failed');
    },
  };
}
