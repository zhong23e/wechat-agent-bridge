import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes, webcrypto } from 'node:crypto';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRelay } from '../src/relay-core.mjs';
import { DeadLetterStore, RequeueStore } from '../src/chunking.mjs';
import { readNonSecretEnvFile } from '../src/fs-utils.mjs';
import { downloadMedia, encryptAesEcb } from '../src/media.mjs';
import { encodeQrMatrix, renderQrTerminal } from '../src/qr-terminal.mjs';
import { QuoteIndex } from '../src/quote-index.mjs';
import { ProcessedStore, processBatch } from '../scripts/bridge.mjs';
import { pollLoginUntilConfirmed, writeBridgeEnv, writeWebhookSecret } from '../scripts/setup.mjs';
import { createMcpHandler } from '../adapters/mcp-server.mjs';

const TOKEN = 'test-relay-token';

function memoryStore(delayMs = 0) {
  const map = new Map();
  const wait = () => (delayMs > 0 ? new Promise((r) => setTimeout(r, delayMs)) : Promise.resolve());
  return {
    map,
    get: async (k) => { await wait(); return map.has(k) ? map.get(k) : null; },
    put: async (k, v) => { await wait(); map.set(k, String(v)); },
    delete: async (k) => { await wait(); map.delete(k); },
  };
}

const req = (path, { method = 'GET', body } = {}) => new Request(`http://relay.test${path}`, {
  method,
  headers: { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' },
  body: body === undefined ? undefined : JSON.stringify(body),
});

const confirmedRoute = {
  get_qrcode_status: {
    status: 'confirmed',
    bot_token: 'secret-bot-token',
    ilink_bot_id: 'bot-1400',
    baseurl: 'https://ilinkai.weixin.qq.com',
    ilink_user_id: 'owner-1',
  },
};

function makeRelay(routes, { calls = [], store = memoryStore(), now = () => 1700000000000 } = {}) {
  const relay = createRelay({
    cryptoImpl: webcrypto,
    store,
    relayToken: TOKEN,
    now,
    fetchImpl: async (url, opts = {}) => {
      const body = opts.body ? JSON.parse(opts.body) : null;
      calls.push({ url: String(url), method: opts.method, body });
      for (const [needle, handler] of Object.entries(routes)) {
        if (String(url).includes(needle)) {
          const data = typeof handler === 'function' ? handler(String(url), body) : handler;
          return { status: 200, json: async () => data };
        }
      }
      return { status: 404, json: async () => ({ ret: -1 }) };
    },
  });
  return { store, relay, calls };
}

test('v1.4: QR format info matches ISO/IEC 18004 (0x77C4) on both copies and preserves dark module', () => {
  const { size, modules } = encodeQrMatrix('https://liteapp.weixin.qq.com/q/7SDomk?qrcode=VERIFY_ISO18004');
  // Expected 15-bit format string for ECC-L (01) + Mask 0 (000) is 0x77C4 (0b111011111000100).
  const expected = 0x77c4;

  const copy1Coords = [
    [0, 8], [1, 8], [2, 8], [3, 8], [4, 8], [5, 8], [7, 8], [8, 8],
    [8, 7], [8, 5], [8, 4], [8, 3], [8, 2], [8, 1], [8, 0],
  ];
  let readCopy1 = 0;
  let readCopy2 = 0;
  for (let i = 0; i < 15; i++) {
    const [r1, c1] = copy1Coords[i];
    readCopy1 |= (modules[r1][c1] & 1) << i;
    const bit2 = i < 8 ? modules[8][size - 1 - i] : modules[size - 15 + i][8];
    readCopy2 |= (bit2 & 1) << i;
  }

  assert.equal(readCopy1, expected);
  assert.equal(readCopy2, expected);
  // Mandatory ISO 18004 dark module at (size - 8, 8) must remain 1.
  assert.equal(modules[size - 8][8], 1);

  const lightMode = renderQrTerminal('hello', { invert: false });
  assert.ok(lightMode.includes('█'));
});

test('v1.4: poll never resets cursor to empty string and catches non-zero errcode', async () => {
  let step = 0;
  const { relay, store } = makeRelay({
    ...confirmedRoute,
    getupdates: () => {
      step++;
      if (step === 1) {
        return {
          ret: 0,
          get_updates_buf: 'cursor-valid-1',
          longpolling_timeout_ms: 35000,
          msgs: [{ message_id: 1, from_user_id: 'owner-1', item_list: [{ type: 1, text_item: { text: 'hi' } }] }],
        };
      }
      if (step === 2) {
        // Idle response returning empty cursor string must NOT clobber existing cursor.
        return { ret: 0, get_updates_buf: '', msgs: [] };
      }
      // Non-zero errcode with ret:0 must be treated as upstream error.
      return { ret: 0, errcode: -2, errmsg: 'rate limited' };
    },
  });

  await relay.handle(req('/login/status?qrcode=QR'));
  const r1 = await (await relay.handle(req('/poll', { method: 'POST', body: {} }))).json();
  assert.equal(r1.ok, true);
  assert.equal(r1.longpolling_timeout_ms, 35000);
  assert.equal(store.map.get('cursor'), 'cursor-valid-1');

  const r2 = await (await relay.handle(req('/poll', { method: 'POST', body: {} }))).json();
  assert.equal(r2.ok, true);
  assert.equal(store.map.get('cursor'), 'cursor-valid-1');

  const r3 = await relay.handle(req('/poll', { method: 'POST', body: {} }));
  assert.equal(r3.status, 502);
  assert.equal((await r3.json()).ret, -2);
  assert.equal(store.map.get('poll_error'), 'upstream_ret_-2');
});

test('v1.4: cross-IDC scaned_but_redirect follows redirect_host and blocks SSRF hosts', async () => {
  const calls = [];
  let statusCalls = 0;
  const { relay } = makeRelay({
    get_qrcode_status: (url) => {
      statusCalls++;
      if (statusCalls === 1) {
        return { status: 'scaned_but_redirect', redirect_host: 'sz.ilinkai.weixin.qq.com' };
      }
      assert.ok(url.startsWith('https://sz.ilinkai.weixin.qq.com/ilink/bot/get_qrcode_status?'));
      return {
        status: 'confirmed',
        bot_token: 'tok-idc',
        ilink_bot_id: 'bot-idc',
        ilink_user_id: 'owner-idc',
      };
    },
  }, { calls });

  // SSRF guard rejects non-weixin.qq.com redirect_host
  const bad = await relay.handle(req('/login/status?qrcode=Q&redirect_host=evil.example.com'));
  assert.equal(bad.status, 400);
  assert.equal((await bad.json()).error, 'invalid_redirect_host');

  const seenStates = [];
  const res = await pollLoginUntilConfirmed({
    qrcode: 'QR_IDC',
    intervalMs: 1,
    sleep: async () => {},
    onState: (s) => seenStates.push(s),
    checkStatus: async (q, { redirectHost } = {}) => {
      const qs = new URLSearchParams({ qrcode: q });
      if (redirectHost) qs.set('redirect_host', redirectHost);
      const r = await relay.handle(req(`/login/status?${qs}`));
      return r.json();
    },
  });
  assert.equal(res.ok, true);
  assert.equal(res.ilink_user_id, 'owner-idc');
  assert.deepEqual(seenStates, ['scaned_but_redirect', 'confirmed']);
});

test('v1.4: concurrent poll and inbox?ack=1 are serialized without losing messages', async () => {
  let pollN = 0;
  const { relay } = makeRelay({
    ...confirmedRoute,
    getupdates: () => {
      pollN++;
      return {
        ret: 0,
        get_updates_buf: `c-${pollN}`,
        msgs: [{ message_id: pollN, from_user_id: 'owner-1', item_list: [{ type: 1, text_item: { text: `m${pollN}` } }] }],
      };
    },
  }, { store: memoryStore(5) });

  await relay.handle(req('/login/status?qrcode=QR'));
  await relay.handle(req('/poll', { method: 'POST', body: {} }));

  // Fire second poll and inbox ack simultaneously.
  const [pRes, ackRes] = await Promise.all([
    relay.handle(req('/poll', { method: 'POST', body: {} })),
    relay.handle(req('/inbox?ack=1')),
  ]);
  assert.equal(pRes.status, 200);
  assert.equal(ackRes.status, 200);
  const acked = (await ackRes.json()).messages;
  const remaining = (await (await relay.handle(req('/inbox?ack=1'))).json()).messages;
  const allIds = [...acked, ...remaining].map((m) => m.message_id).sort((a, b) => a - b);
  assert.deepEqual(allIds, [1, 2]);
});

test('v1.4: typing evicts stale typing_ticket on upstream sendtyping error', async () => {
  let cfgCount = 0;
  let typingCount = 0;
  const { relay } = makeRelay({
    ...confirmedRoute,
    getconfig: () => {
      cfgCount++;
      return { ret: 0, typing_ticket: `TICKET_${cfgCount}` };
    },
    sendtyping: () => {
      typingCount++;
      if (typingCount === 1) return { ret: -2, errmsg: 'invalid ticket' };
      return { ret: 0 };
    },
  });

  await relay.handle(req('/login/status?qrcode=QR'));
  const r1 = await relay.handle(req('/typing/start', { method: 'POST', body: { to_user_id: 'owner-1' } }));
  assert.equal(r1.status, 502);
  const r2 = await relay.handle(req('/typing/start', { method: 'POST', body: { to_user_id: 'owner-1' } }));
  assert.equal(r2.status, 200);
  assert.equal(cfgCount, 2);
});

test('v1.4: send rejects whitespace message_id and clears session on errcode -14', async () => {
  let step = 0;
  const { relay, store } = makeRelay({
    ...confirmedRoute,
    sendmessage: () => {
      step++;
      if (step === 1) return { ret: 0, message_id: '   ' };
      return { errcode: -14, errmsg: 'session timeout' };
    },
  });

  await relay.handle(req('/login/status?qrcode=QR'));
  const r1 = await relay.handle(req('/send', { method: 'POST', body: { to_user_id: 'owner-1', text: 'hi' } }));
  assert.equal(r1.status, 502);
  assert.equal((await r1.json()).error, 'send_not_confirmed');

  const r2 = await relay.handle(req('/send', { method: 'POST', body: { to_user_id: 'owner-1', text: 'hi' } }));
  assert.equal(r2.status, 401);
  assert.equal((await r2.json()).error, 'session_expired');
  assert.equal(store.map.get('session'), undefined);
});

test('v1.4: merged burst retry keeps single unit without duplicating text and marks all IDs', async () => {
  const processed = new ProcessedStore(null);
  const seenTexts = [];
  let shouldFail = true;

  const burst = [
    { message_id: 1, from_user_id: 'u1', context_token: 'c1', create_time_ms: 1000, text: 'a', item_list: [] },
    { message_id: 2, from_user_id: 'u1', context_token: 'c2', create_time_ms: 1500, text: 'b', item_list: [] },
    { message_id: 3, from_user_id: 'u1', context_token: 'c3', create_time_ms: 2000, text: 'c', item_list: [] },
  ];

  const first = await processBatch(burst, {
    ownerUserId: 'u1',
    mergeWindowMs: 3000,
    processed,
    adapter: { onMessage: async (m) => ({ text: `echo:${m.text}` }) },
    sendReply: async () => {
      if (shouldFail) throw new Error('send_not_confirmed');
      return { message_id: 500 };
    },
  });
  assert.equal(first.handled, 0);
  assert.equal(first.retry.length, 1);
  assert.equal(first.retry[0].text, 'a\nb\nc');
  assert.deepEqual(first.retry[0].message_ids, [1, 2, 3]);

  shouldFail = false;
  const second = await processBatch(first.retry, {
    ownerUserId: 'u1',
    mergeWindowMs: 3000,
    processed,
    adapter: {
      onMessage: async (m) => {
        seenTexts.push(m.text);
        return { text: `ok:${m.text}` };
      },
    },
    sendReply: async () => ({ message_id: 501 }),
  });
  assert.equal(second.handled, 1);
  assert.deepEqual(seenTexts, ['a\nb\nc']);
  assert.equal(processed.has({ message_id: 1, from_user_id: 'u1' }), true);
  assert.equal(processed.has({ message_id: 2, from_user_id: 'u1' }), true);
  assert.equal(processed.has({ message_id: 3, from_user_id: 'u1' }), true);
});

test('v1.4: dead-letter -> RequeueStore hands off messages with _attempts reset to 0', () => {
  const dir = mkdtempSync(join(tmpdir(), 'requeue-'));
  const dl = new DeadLetterStore(join(dir, '.dead-letter.json'));
  const rq = new RequeueStore(join(dir, '.requeue.json'));

  dl.add({ message_id: 77, from_user_id: 'u1', text: 'retry me', _attempts: 3 }, 'send_not_confirmed');
  const popped = dl.take('77');
  assert.equal(popped.length, 1);
  assert.equal(dl.list().length, 0);

  assert.equal(rq.enqueue(popped), 1);
  assert.equal(rq.list().length, 1);
  assert.equal(rq.list()[0]._attempts, 0);

  const drained = rq.drain();
  assert.equal(drained.length, 1);
  assert.equal(drained[0].message_id, 77);
  assert.equal(drained[0]._attempts, 0);
  assert.equal(rq.drain().length, 0);
});

test('v1.4: WEBHOOK_SECRET and secret keys are stripped from bridge.env and stored separately', () => {
  const dir = mkdtempSync(join(tmpdir(), 'secret-hygiene-'));
  const envFile = join(dir, 'bridge.env');
  const secretFile = join(dir, '.webhook-secret');

  writeBridgeEnv(envFile, {
    ADAPTER: 'webhook',
    WEBHOOK_URL: 'https://agent.example/hook',
    WEBHOOK_SECRET: 'TOP_SECRET_WEBHOOK',
    relay_token: 'TOP_SECRET_RELAY',
    API_KEY: 'TOP_SECRET_API',
    PORT: '8788',
  });
  const raw = readFileSync(envFile, 'utf8');
  assert.ok(!raw.includes('TOP_SECRET_WEBHOOK'));
  assert.ok(!raw.includes('TOP_SECRET_RELAY'));
  assert.ok(!raw.includes('TOP_SECRET_API'));

  writeWebhookSecret(secretFile, 'TOP_SECRET_WEBHOOK');
  assert.equal(readFileSync(secretFile, 'utf8').trim(), 'TOP_SECRET_WEBHOOK');

  // Even if someone manually adds a secret line into bridge.env, readNonSecretEnvFile refuses it.
  writeFileSync(envFile, `${raw}WEBHOOK_SECRET=MANUAL_LEAK\n`);
  const loaded = readNonSecretEnvFile(envFile);
  assert.equal(loaded.WEBHOOK_URL, 'https://agent.example/hook');
  assert.equal(loaded.WEBHOOK_SECRET, undefined);
});

test('v1.4: QuoteIndex restores iLink inline ref_msg, burst first message, and multi-chunk replies', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'quote-v14-'));
  const qi = new QuoteIndex(join(dir, '.quote-index.json'));

  // Inline iLink ref_msg without message_id
  const inlineEnriched = qi.enrichMessage({
    message_id: 200,
    from_user_id: 'u1',
    text: '改成明天',
    item_list: [{
      type: 1,
      text_item: { text: '改成明天' },
      ref_msg: {
        title: '引用消息',
        message_item: { type: 1, text_item: { text: '今天下午三点开会' } },
      },
    }],
  });
  assert.equal(inlineEnriched.quoted_message.text, '今天下午三点开会');
  assert.equal(inlineEnriched.quoted_message.source, 'inline_ref_msg');

  // Burst indexing + multi-chunk reply indexing
  await processBatch(
    [
      { message_id: 10, from_user_id: 'u1', create_time_ms: 1000, text: '第一句', item_list: [] },
      { message_id: 11, from_user_id: 'u1', create_time_ms: 1200, text: '第二句', item_list: [] },
    ],
    {
      ownerUserId: 'u1',
      mergeWindowMs: 3000,
      quoteIndex: qi,
      adapter: { onMessage: async () => ({ text: '长回复' }) },
      sendReply: async () => ({
        message_id: 302,
        sent_chunks: [
          { message_id: 301, text: '第一段' },
          { message_id: 302, text: '第二段' },
        ],
      }),
    },
  );
  assert.equal(qi.lookup('10').text, '第一句');
  assert.equal(qi.lookup('11').text, '第二句');
  assert.equal(qi.lookup('301').text, '第一段');
  assert.equal(qi.lookup('302').text, '第二段');
});

test('v1.4: pre-send recheck prepares only newly arrived messages without re-downloading prior media', async () => {
  const preparedIds = [];
  let recheckN = 0;
  let finalDownloaded = null;

  await processBatch(
    [{ message_id: 1, from_user_id: 'u1', context_token: 'c1', text: '图1', item_list: [] }],
    {
      ownerUserId: 'u1',
      mergeWindowMs: 0,
      prepareMessage: async (m) => {
        preparedIds.push(m.message_id);
        return { ...m, downloaded_media: [{ kind: 'image', path: `/tmp/m-${m.message_id}.jpg` }] };
      },
      recheckNewer: async () => {
        recheckN++;
        return recheckN === 1
          ? [{ message_id: 2, from_user_id: 'u1', context_token: 'c2', text: '图2', item_list: [] }]
          : [];
      },
      adapter: {
        onMessage: async (m) => {
          finalDownloaded = m.downloaded_media;
          return { text: '收到两张图' };
        },
      },
      sendReply: async () => ({ message_id: 900 }),
    },
  );

  assert.deepEqual(preparedIds, [1, 2]);
  assert.equal(finalDownloaded.length, 2);
});

test('v1.4: downloadMedia prioritizes explicit aeskey, recovers from HTTP 416, and enforces size limit', async () => {
  const key = randomBytes(16);
  const plain = Buffer.from('AES-128-ECB payload for 416 recovery test!');
  const cipher = encryptAesEcb(plain, key);
  const seenRanges = [];
  let call = 0;

  const ok = await downloadMedia({
    media: { encrypt_query_param: 'P_416', aes_key: 'invalid-ignored-when-explicit-aeskey-given' },
    aeskey: key.toString('hex'),
    kind: 'image',
    baseDelayMs: 1,
    sleep: async () => {},
    fetchImpl: async (_url, opts) => {
      call++;
      seenRanges.push(opts.headers?.Range || null);
      if (call === 1) {
        return {
          status: 200,
          headers: { get: (k) => (k.toLowerCase() === 'content-length' ? String(cipher.length) : null) },
          arrayBuffer: async () => cipher.subarray(0, 16),
        };
      }
      if (call === 2) {
        return { status: 416, headers: { get: () => null }, arrayBuffer: async () => Buffer.alloc(0) };
      }
      return {
        status: 200,
        headers: { get: (k) => (k.toLowerCase() === 'content-length' ? String(cipher.length) : null) },
        arrayBuffer: async () => cipher,
      };
    },
  });
  assert.deepEqual(ok.buffer, plain);
  assert.deepEqual(seenRanges, [null, 'bytes=16-', null]);

  // Download size limit guard
  await assert.rejects(
    () => downloadMedia({
      media: { encrypt_query_param: 'BIG', aes_key: key.toString('base64') },
      kind: 'image',
      maxBytes: 32,
      fetchImpl: async () => ({
        status: 200,
        headers: { get: (k) => (k.toLowerCase() === 'content-length' ? '9999' : null) },
        arrayBuffer: async () => Buffer.alloc(9999),
      }),
    }),
    /media_download_too_large/,
  );
});

test('v1.4: MCP enforces message_id confirmation, supports ping, and ignores notifications', async () => {
  const handler = createMcpHandler({
    relayCall: async (path) => {
      // Simulate broken proxy returning ok:true WITHOUT message_id
      if (path === '/send' || path === '/push') return { status: 200, data: { ok: true } };
      return { status: 200, data: { ok: true } };
    },
  });

  assert.deepEqual(await handler({ jsonrpc: '2.0', id: 10, method: 'ping' }), { jsonrpc: '2.0', id: 10, result: {} });
  assert.equal(await handler({ jsonrpc: '2.0', method: 'notifications/cancelled' }), null);

  const sendNoId = await handler({
    jsonrpc: '2.0',
    id: 11,
    method: 'tools/call',
    params: { name: 'wechat_send_text', arguments: { to_user_id: 'u1', text: 'test' } },
  });
  assert.equal(sendNoId.result.isError, true);
  assert.ok(sendNoId.result.content[0].text.includes('send_not_confirmed'));

  const pushNoId = await handler({
    jsonrpc: '2.0',
    id: 12,
    method: 'tools/call',
    params: { name: 'wechat_push_text', arguments: { text: 'test' } },
  });
  assert.equal(pushNoId.result.isError, true);
  assert.ok(pushNoId.result.content[0].text.includes('send_not_confirmed'));
});

test('v1.4: inbound voice metadata is read-only while outbound voice remains strictly blocked', async () => {
  const { relay } = makeRelay({
    ...confirmedRoute,
    getupdates: {
      ret: 0,
      get_updates_buf: 'c-voice',
      msgs: [{
        message_id: 88,
        from_user_id: 'owner-1',
        context_token: 'ctx-v',
        item_list: [{ type: 3, voice_item: { text: '明天提醒我开会', playtime: 5 } }],
      }],
    },
  });

  await relay.handle(req('/login/status?qrcode=QR'));
  await relay.handle(req('/poll', { method: 'POST', body: {} }));
  const ib = await (await relay.handle(req('/inbox'))).json();
  assert.equal(ib.messages[0].voice_text, '明天提醒我开会');
  assert.equal(ib.messages[0].media[0].kind, 'voice');

  // Outbound voice on /push is still strictly forbidden
  const pushVoice = await relay.handle(req('/push', { method: 'POST', body: { voice: { media: {} } } }));
  assert.equal(pushVoice.status, 400);
  assert.equal((await pushVoice.json()).error, 'voice_not_supported');
});
