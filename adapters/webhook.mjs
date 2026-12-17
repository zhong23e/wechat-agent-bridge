// webhook.mjs — POST each message to a user-configured URL.
// Headers: X-Relay-Signature: sha256=<HMAC-SHA256(secret, raw body) hex>
// so the receiver can verify the bridge really sent it.
// Reply options for the agent:
//   a) respond 200 with {"text": "...", "image_path"?: "...", "file_path"?: "...", "video_path"?: "..."} -> bridge sends it via /send;
//   b) respond 200/204 empty and later call POST /send on the relay
//      itself (async agents, long tasks) -> bridge sends nothing.
// Non-2xx / network errors retry with exponential backoff; after the
// last attempt onMessage throws and the bridge keeps the message in
// its retry queue (not marked processed).
import { createHmac } from 'node:crypto';

export function signBody(secret, rawBody) {
  return `sha256=${createHmac('sha256', secret).update(rawBody).digest('hex')}`;
}

function normalizeReply(data) {
  if (!data || typeof data !== 'object') return null;
  const hasPayload = Boolean(
    data.text || data.image || data.image_item || data.image_path
    || data.file || data.file_item || data.file_path
    || data.video || data.video_item || data.video_path
    || (Array.isArray(data.items) && data.items.length)
    || data.voice || data.voice_path,
  );
  if (!hasPayload) return null;
  const out = { text: data.text, image: data.image };
  for (const key of ['image_item', 'image_path', 'file', 'file_item', 'file_path', 'file_name', 'video', 'video_item', 'video_path', 'play_length', 'items', 'voice', 'voice_path']) {
    if (data[key] !== undefined) out[key] = data[key];
  }
  return out;
}

export function createWebhookAdapter({
  url,
  secret = '',
  fetchImpl = fetch,
  maxAttempts = 4,
  baseDelayMs = 1000,
  timeoutMs = 30_000,
  sleep = (ms) => new Promise((r) => setTimeout(r, ms)),
} = {}) {
  if (!url) throw new Error('webhook adapter: url is required');
  return {
    name: 'webhook',
    async onMessage(msg) {
      const rawBody = JSON.stringify(msg);
      const headers = { 'content-type': 'application/json' };
      if (secret) headers['x-relay-signature'] = signBody(secret, rawBody);
      let lastError = null;
      for (let attempt = 1; attempt <= maxAttempts; attempt++) {
        const ctrl = timeoutMs > 0 ? new AbortController() : null;
        const timer = ctrl ? setTimeout(() => ctrl.abort(), timeoutMs) : null;
        try {
          const res = await fetchImpl(url, {
            method: 'POST',
            headers,
            body: rawBody,
            ...(ctrl ? { signal: ctrl.signal } : {}),
          });
          if (res.status >= 200 && res.status < 300) {
            let data = null;
            try { data = await res.json(); } catch { /* empty body is fine */ }
            return normalizeReply(data);
          }
          lastError = new Error(`webhook responded ${res.status}`);
          // 4xx (except 429) will not fix itself by retrying.
          if (res.status >= 400 && res.status < 500 && res.status !== 429) break;
        } catch (e) {
          lastError = e;
        } finally {
          if (timer) clearTimeout(timer);
        }
        if (attempt < maxAttempts) await sleep(baseDelayMs * 2 ** (attempt - 1));
      }
      throw lastError || new Error('webhook delivery failed');
    },
  };
}
