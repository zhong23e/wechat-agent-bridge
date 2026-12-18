// A loopback-only starting point for an existing Agent. No model, external request or shell command.
import { createHmac, timingSafeEqual } from 'node:crypto';
import { createServer } from 'node:http';
import { MAX_WEBHOOK_JSON_BYTES, normalizeWebhookReply } from '../adapters/webhook.mjs';
import { isMainModule } from '../src/fs-utils.mjs';

export const exampleWebhookPath = '/webhook-example';
export const exampleWebhookReply = 'Webhook Agent 已收到消息。';
// Return this explicitly only after accepting responsibility for the asynchronous job.
export const localWebhookAccepted = Symbol('locally accepted Webhook job');

function replyBytes(res, status, body, headers = {}) {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...headers });
  res.end(body);
}

function reply(res, status, body, headers) {
  return replyBytes(res, status, JSON.stringify(body), headers);
}

export function createLocalWebhookReceiver({ secret, admit = () => true, onMessage = () => ({ text: exampleWebhookReply }) } = {}) {
  if (typeof secret !== 'string' || !secret.trim()) throw new Error('Set WEBHOOK_SECRET before starting the example.');
  if (typeof admit !== 'function') throw new Error('Example admission check must be a function.');
  return async (req, res) => {
    if (req.method === 'GET' && req.url === '/health') return reply(res, 200, { ok: true, mode: 'local_example' });
    if (req.method !== 'POST' || req.url !== exampleWebhookPath) return reply(res, 404, { error: 'not_found' });
    if (Number(req.headers['content-length']) > MAX_WEBHOOK_JSON_BYTES) {
      req.resume();
      return reply(res, 413, { error: 'body_too_large' });
    }
    const presented = req.headers['x-relay-signature'];
    if (typeof presented !== 'string' || !/^sha256=[a-f0-9]{64}$/.test(presented)) {
      req.resume();
      return reply(res, 401, { error: 'signature_required' });
    }
    const chunks = [];
    let size = 0;
    try {
      for await (const chunk of req.iterator({ destroyOnReturn: false })) {
        size += chunk.length;
        if (size > MAX_WEBHOOK_JSON_BYTES) {
          req.resume();
          return reply(res, 413, { error: 'body_too_large' });
        }
        chunks.push(chunk);
      }
    } catch {
      return reply(res, 400, { error: 'body_unavailable' });
    }
    const raw = Buffer.concat(chunks, size);
    const expected = createHmac('sha256', secret).update(raw).digest();
    if (!timingSafeEqual(expected, Buffer.from(presented.slice(7), 'hex'))) return reply(res, 401, { error: 'invalid_signature' });
    let message;
    try { message = JSON.parse(new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(raw)); }
    catch { return reply(res, 400, { error: 'invalid_json' }); }
    if (!message || typeof message !== 'object' || Array.isArray(message)) return reply(res, 400, { error: 'invalid_message' });
    // This optional callback checks capacity before any Agent execution.
    try {
      const allowed = await admit(message);
      if (allowed === false) return reply(res, 429, { error: 'local_agent_busy' }, { 'retry-after': '1' });
      if (allowed !== true) throw new Error('invalid admission decision');
    } catch {
      return reply(res, 503, { error: 'local_admission_unavailable' }, { 'x-relay-agent-outcome': 'not_accepted' });
    }
    let output;
    try {
      const result = await onMessage(message);
      if (result === localWebhookAccepted) {
        res.writeHead(204, { 'cache-control': 'no-store' });
        return res.end();
      }
      const normalized = normalizeWebhookReply(result);
      if (!normalized) throw new Error('no supported Agent reply');
      output = JSON.stringify(normalized);
      if (Buffer.byteLength(output) > MAX_WEBHOOK_JSON_BYTES) throw new Error('Agent reply too large');
    } catch {
      // The callback may already have performed work. A retryable 5xx or empty
      // successful acknowledgement would hide the uncertainty from the bridge.
      return reply(res, 409, { error: 'local_agent_outcome_unknown' }, { 'x-relay-agent-outcome': 'unknown' });
    }
    return replyBytes(res, 200, output);
  };
}

function main() {
  let handler;
  try { handler = createLocalWebhookReceiver({ secret: process.env.WEBHOOK_SECRET?.trim() }); }
  catch (error) { console.error(error.message); process.exitCode = 1; return; }
  const rawPort = process.env.WEBHOOK_EXAMPLE_PORT || '9090';
  const port = Number(rawPort);
  if (!/^\d+$/.test(rawPort) || !Number.isInteger(port) || port < 0 || port > 65535) {
    console.error('WEBHOOK_EXAMPLE_PORT must be an integer between 0 and 65535.');
    process.exitCode = 1;
    return;
  }
  const server = createServer({ requestTimeout: 5000, headersTimeout: 5000 }, handler);
  server.once('error', () => { console.error('Could not open the local Webhook example listener.'); process.exitCode = 1; });
  server.listen(port, '127.0.0.1', () => console.log('Local Webhook example: http://127.0.0.1:'
    + server.address().port + exampleWebhookPath));
}

if (isMainModule(import.meta.url)) main();
