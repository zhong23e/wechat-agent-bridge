import { webcrypto } from 'node:crypto';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRelay } from '../src/relay-core.mjs';
import { acquireInstanceLock } from '../src/fs-utils.mjs';
import { buildMediaItem, extractMediaRefs, parseAesKey } from '../src/media.mjs';
import { QuoteIndex } from '../src/quote-index.mjs';
import { createFileInboxAdapter } from '../adapters/file-inbox.mjs';
import { createWebhookAdapter } from '../adapters/webhook.mjs';
import { processBatch, replyHasVoice } from '../scripts/bridge.mjs';

const TOKEN = 'test-relay-token';

function memoryStore() {
  const map = new Map();
  return {
    map,
    get: async (k) => (map.has(k) ? map.get(k) : null),
    put: async (k, v) => { map.set(k, String(v)); },
    delete: async (k) => { map.delete(k); },
  };
}

const req = (path, { method = 'GET', body } = {}) => new Request(`http://relay.test${path}`, {
  method,
  headers: { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' },
  body: body === undefined ? undefined : JSON.stringify(body),
});

test('v1.5: concurrent /poll calls serialize and never rewind cursor backwards', async () => {
  const seenCursors = [];
  let n = 0;
  const store = memoryStore();
  const relay = createRelay({
    cryptoImpl: webcrypto,
    store,
    relayToken: TOKEN,
    fetchImpl: async (url, opts = {}) => {
      const body = opts.body ? JSON.parse(opts.body) : null;
      if (String(url).includes('get_qrcode_status')) {
        return {
          status: 200,
          json: async () => ({
            status: 'confirmed',
            bot_token: 'tok-1',
            ilink_bot_id: 'bot-1',
            baseurl: 'https://ilinkai.weixin.qq.com',
            ilink_user_id: 'owner-1',
          }),
        };
      }
      if (String(url).includes('getupdates')) {
        n++;
        seenCursors.push(body.get_updates_buf);
        // First poll takes longer than second; serialization ensures second sees c1.
        await new Promise((r) => setTimeout(r, n === 1 ? 20 : 1));
        return {
          status: 200,
          json: async () => ({
            ret: 0,
            get_updates_buf: `c${n}`,
            msgs: [{ message_id: n, from_user_id: 'owner-1', item_list: [{ type: 1, text_item: { text: `m${n}` } }] }],
          }),
        };
      }
      return { status: 404, json: async () => ({ ret: -1 }) };
    },
  });

  await relay.handle(req('/login/status?qrcode=QR'));
  const [r1, r2] = await Promise.all([
    relay.handle(req('/poll', { method: 'POST', body: {} })),
    relay.handle(req('/poll', { method: 'POST', body: {} })),
  ]);
  assert.equal(r1.status, 200);
  assert.equal(r2.status, 200);
  assert.deepEqual(seenCursors, ['', 'c1']);
  assert.equal(store.map.get('cursor'), 'c2');
});

test('v1.5: stale in-flight -14 does NOT wipe a freshly confirmed login session', async () => {
  const store = memoryStore();
  let releaseOldPoll;
  const oldPollGate = new Promise((r) => { releaseOldPoll = r; });
  let loginStep = 0;

  const relay = createRelay({
    cryptoImpl: webcrypto,
    store,
    relayToken: TOKEN,
    fetchImpl: async (url) => {
      if (String(url).includes('get_qrcode_status')) {
        loginStep++;
        return {
          status: 200,
          json: async () => ({
            status: 'confirmed',
            bot_token: loginStep === 1 ? 'OLD_BOT_TOKEN' : 'NEW_BOT_TOKEN',
            ilink_bot_id: `bot-${loginStep}`,
            baseurl: 'https://ilinkai.weixin.qq.com',
            ilink_user_id: 'owner-1',
          }),
        };
      }
      if (String(url).includes('getupdates')) {
        await oldPollGate;
        return { status: 200, json: async () => ({ errcode: -14, errmsg: 'expired' }) };
      }
      return { status: 404, json: async () => ({ ret: -1 }) };
    },
  });

  // Initial login with OLD_BOT_TOKEN
  await relay.handle(req('/login/status?qrcode=Q1'));
  // Start in-flight poll on OLD_BOT_TOKEN
  const oldPollPromise = relay.handle(req('/poll', { method: 'POST', body: {} }));
  await new Promise((r) => setTimeout(r, 10));
  // User manually re-logs in -> NEW_BOT_TOKEN saved
  await relay.handle(req('/login/status?qrcode=Q2'));
  // Now old poll finishes with -14
  releaseOldPoll();
  const oldPollRes = await oldPollPromise;
  assert.equal(oldPollRes.status, 409);
  assert.deepEqual(await oldPollRes.json(), { ok: false, error: 'binding_scope_changed' });

  // Fresh session MUST still be intact!
  const stored = JSON.parse(store.map.get('session'));
  assert.equal(stored.bot_token, 'NEW_BOT_TOKEN');
  const health = await (await relay.handle(req('/health'))).json();
  assert.equal(health.logged_in, true);
});

test('v1.5: short peek poll timeout returns clean 200 idle without 504 error', async () => {
  const store = memoryStore();
  const relay = createRelay({
    cryptoImpl: webcrypto,
    store,
    relayToken: TOKEN,
    fetchImpl: async (url, opts = {}) => {
      if (String(url).includes('get_qrcode_status')) {
        return {
          status: 200,
          json: async () => ({
            status: 'confirmed', bot_token: 'tok', ilink_bot_id: 'bot1',
            baseurl: 'https://ilinkai.weixin.qq.com', ilink_user_id: 'owner-1',
          }),
        };
      }
      // Hang until aborted by peek timeout
      return new Promise((_resolve, reject) => {
        opts.signal?.addEventListener('abort', () => {
          const err = new Error('aborted');
          err.name = 'AbortError';
          reject(err);
        });
      });
    },
  });

  await relay.handle(req('/login/status?qrcode=Q'));
  const t0 = Date.now();
  const res = await relay.handle(req('/poll', { method: 'POST', body: { peek: true, timeout_ms: 200 } }));
  const elapsed = Date.now() - t0;
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.ok, true);
  assert.equal(body.received, 0);
  assert.equal(body.timed_out, true);
  assert.ok(elapsed < 2000);
});

test('v1.5: poll filters out bot self-echoes (message_type=2 and bot id) while advancing cursor', async () => {
  const store = memoryStore();
  const relay = createRelay({
    cryptoImpl: webcrypto,
    store,
    relayToken: TOKEN,
    fetchImpl: async (url) => {
      if (String(url).includes('get_qrcode_status')) {
        return {
          status: 200,
          json: async () => ({
            status: 'confirmed', bot_token: 'tok', ilink_bot_id: 'bot-self@im.bot',
            baseurl: 'https://ilinkai.weixin.qq.com', ilink_user_id: 'owner-1',
          }),
        };
      }
      return {
        status: 200,
        json: async () => ({
          ret: 0,
          get_updates_buf: 'c-after-echo',
          msgs: [
            { message_id: 1, message_type: 2, from_user_id: 'owner-1', context_token: 'echo-ctx', item_list: [{ type: 1, text_item: { text: 'bot echo' } }] },
            { message_id: 2, message_type: 1, from_user_id: 'bot-self@im.bot', context_token: 'self-ctx', item_list: [{ type: 1, text_item: { text: 'self id' } }] },
            { message_id: 3, message_type: 1, from_user_id: 'owner-1', context_token: 'real-ctx', item_list: [{ type: 1, text_item: { text: 'real user' } }] },
          ],
        }),
      };
    },
  });

  await relay.handle(req('/login/status?qrcode=Q'));
  const p = await (await relay.handle(req('/poll', { method: 'POST', body: {} }))).json();
  assert.equal(p.received, 1);
  assert.equal(store.map.get('cursor'), 'c-after-echo');
  const ib = await (await relay.handle(req('/inbox'))).json();
  assert.equal(ib.messages.length, 1);
  assert.equal(ib.messages[0].text, 'real user');
});

test('v1.5: voice red-line blocks string media_type "4", string item type "3", invalid media_type, and replyHasVoice', async () => {
  const store = memoryStore();
  const relay = createRelay({
    cryptoImpl: webcrypto,
    store,
    relayToken: TOKEN,
    fetchImpl: async (url) => {
      if (String(url).includes('get_qrcode_status')) {
        return {
          status: 200,
          json: async () => ({
            status: 'confirmed', bot_token: 'tok', ilink_bot_id: 'b1',
            baseurl: 'https://ilinkai.weixin.qq.com', ilink_user_id: 'owner-1',
          }),
        };
      }
      return { status: 200, json: async () => ({ ret: 0, message_id: 1 }) };
    },
  });
  await relay.handle(req('/login/status?qrcode=Q'));

  const s4 = await relay.handle(req('/media/upload_url', { method: 'POST', body: { media_type: '4', filekey: 'x' } }));
  assert.equal(s4.status, 400);
  assert.equal((await s4.json()).error, 'voice_not_supported');

  const badType = await relay.handle(req('/media/upload_url', { method: 'POST', body: { media_type: 99, filekey: 'x' } }));
  assert.equal(badType.status, 400);
  assert.equal((await badType.json()).error, 'invalid_media_type');

  const s3 = await relay.handle(req('/send', { method: 'POST', body: { to_user_id: 'owner-1', items: [{ type: '3' }] } }));
  assert.equal(s3.status, 400);
  assert.equal((await s3.json()).error, 'voice_not_supported');

  assert.equal(replyHasVoice({ voice_item: { media: {} } }), true);
  assert.equal(replyHasVoice({ items: [{ type: '3' }] }), true);
  assert.equal(replyHasVoice({ text: 'hello' }), false);
});

test('v1.5: acquireInstanceLock blocks live duplicate and reclaims stale dead-PID lock', () => {
  const dir = mkdtempSync(join(tmpdir(), 'lock-'));
  const lockFile = join(dir, '.bridge.lock');

  const first = acquireInstanceLock(lockFile, { pid: process.pid });
  assert.equal(first.ok, true);
  assert.equal(existsSync(lockFile), true);

  // Another PID trying to acquire while current process is alive must fail.
  const second = acquireInstanceLock(lockFile, { pid: process.pid + 1 });
  assert.equal(second.ok, false);
  assert.equal(second.holderPid, process.pid);

  first.release();
  assert.equal(existsSync(lockFile), false);

  // Simulate a crashed process leaving behind a stale lock with non-existent PID.
  writeFileSync(lockFile, JSON.stringify({ pid: 99999999, started_at: 1 }));
  const reclaimed = acquireInstanceLock(lockFile, { pid: process.pid });
  assert.equal(reclaimed.ok, true);
  reclaimed.release();
});

test('v1.5: parseAesKey rejects malformed base64 and media sanitizes traversal filenames', () => {
  // Invalid characters should not be silently stripped into a 16-byte buffer
  assert.throws(() => parseAesKey('!!!!00112233445566778899===='), /invalid_aes_key/);
  assert.throws(() => parseAesKey('abc'), /invalid_aes_key/);

  const item = buildMediaItem({
    kind: 'file',
    encryptQueryParam: 'p',
    aeskeyHex: '00112233445566778899aabbccddeeff',
    rawsize: 10,
    filesize: 16,
    rawfilemd5: 'abc',
    fileName: '../../etc/passwd\r\n',
  });
  assert.equal(item.file_item.file_name, 'passwd');

  const refs = extractMediaRefs([
    { type: 4, file_item: { media: { encrypt_query_param: 'p', aes_key: 'k' }, file_name: 'C:\\secret\\..\\report.pdf', len: '10' } },
  ]);
  assert.equal(refs[0].file_name, 'report.pdf');
});

test('v1.5: file-inbox tolerates brief non-atomic half-written reply file', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'file-race-'));
  const adapter = createFileInboxAdapter({ dir, timeoutMs: 3000, pollMs: 25 });
  const pending = adapter.onMessage({ message_id: 9, from_user_id: 'u1', text: 'hi' });

  const inboxFile = join(dir, 'inbox', '9-u1.json');
  const replyFile = join(dir, 'outbox', '9-u1.reply.json');
  for (let i = 0; i < 50 && !existsSync(inboxFile); i++) {
    await new Promise((r) => setTimeout(r, 15));
  }
  // Write truncated JSON first (simulating non-atomic write in progress)
  writeFileSync(replyFile, '{"text": "hel');
  await new Promise((r) => setTimeout(r, 20));
  // Complete the write before parseRetries exhausts
  writeFileSync(replyFile, JSON.stringify({ text: 'hello atomic' }));

  const reply = await pending;
  assert.equal(reply?.text, 'hello atomic');
});

test('v1.5: webhook adapter aborts hung endpoint on timeoutMs', async () => {
  const adapter = createWebhookAdapter({
    url: 'https://agent.example/slow',
    maxAttempts: 1,
    timeoutMs: 80,
    fetchImpl: (_url, opts) => new Promise((_resolve, reject) => {
      opts.signal?.addEventListener('abort', () => {
        const err = new Error('timeout abort');
        err.name = 'AbortError';
        reject(err);
      });
    }),
  });
  await assert.rejects(() => adapter.onMessage({ message_id: 1, from_user_id: 'u1', text: 'x' }),
    e => e.message === 'webhook_delivery_unknown' && e.cause?.name === 'AbortError');
});

test('v1.5: whoami reports context_token health without leaking token & bare baseurl normalizes', async () => {
  const calls = [];
  let nowVal = 1700000000000;
  const store = memoryStore();
  const relay = createRelay({
    cryptoImpl: webcrypto,
    store,
    relayToken: TOKEN,
    now: () => nowVal,
    fetchImpl: async (url) => {
      calls.push(String(url));
      if (String(url).includes('get_qrcode_status')) {
        return {
          status: 200,
          json: async () => ({
            status: 'confirmed',
            bot_token: 'SECRET_BOT_TOK',
            ilink_bot_id: 'bot-8888',
            baseurl: 'sz.ilinkai.weixin.qq.com', // bare hostname without https://
            ilink_user_id: 'owner-1',
          }),
        };
      }
      return {
        status: 200,
        json: async () => ({
          ret: 0,
          get_updates_buf: 'c1',
          msgs: [{ message_id: 1, from_user_id: 'owner-1', context_token: 'SECRET_CTX_TOK', item_list: [{ type: 1, text_item: { text: 'hi' } }] }],
        }),
      };
    },
  });

  await relay.handle(req('/login/status?qrcode=Q'));
  await relay.handle(req('/poll', { method: 'POST', body: {} }));
  assert.ok(calls.some((u) => u.startsWith('https://sz.ilinkai.weixin.qq.com/ilink/bot/getupdates')));

  nowVal += 5000;
  const who = await (await relay.handle(req('/whoami'))).json();
  assert.equal(who.has_owner_context_token, true);
  assert.equal(who.owner_context_token_age_ms, 5000);
  assert.ok(!JSON.stringify(who).includes('SECRET_CTX_TOK'));
  assert.ok(!JSON.stringify(who).includes('SECRET_BOT_TOK'));
});

test('v1.5: partial multi-chunk send failure still indexes already-sent chunks in QuoteIndex', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'partial-chunk-'));
  const qi = new QuoteIndex(join(dir, '.quote-index.json'));
  const res = await processBatch(
    [{ message_id: 5, from_user_id: 'u1', context_token: 'c', text: 'ask', item_list: [] }],
    {
      ownerUserId: 'u1',
      mergeWindowMs: 0,
      quoteIndex: qi,
      adapter: { onMessage: async () => ({ text: 'long answer' }) },
      sendReply: async () => {
        const err = new Error('send_not_confirmed');
        err.sent_chunks = [{ message_id: 801, text: '第一段已发' }];
        throw err;
      },
    },
  );
  assert.equal(res.handled, 0);
  assert.equal(res.retry.length, 1);
  assert.equal(qi.lookup('801')?.text, '第一段已发');
});
