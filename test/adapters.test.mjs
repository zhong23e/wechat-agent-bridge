import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac, webcrypto } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRelay } from '../src/relay-core.mjs';
import { createWebhookAdapter, MAX_WEBHOOK_JSON_BYTES, normalizeWebhookReply, signBody } from '../adapters/webhook.mjs';
import { createFileInboxAdapter, normalizeReply } from '../adapters/file-inbox.mjs';
import { mergeMessages, parseAllowlist, isAllowed, processBatch, ProcessedStore } from '../scripts/bridge.mjs';

const msg = (id, from, text, t, ctx = `ctx${id}`) => ({
  message_id: id, from_user_id: from, to_user_id: 'bot', context_token: ctx,
  create_time_ms: t, text, item_list: [{ type: 1, text_item: { text } }],
});

test('Webhook accepts only one strict, bounded file bundle declaration',()=>{
  assert.deepEqual(normalizeWebhookReply({file_paths:['one.txt','two.txt']})?.file_paths,['one.txt','two.txt']);
  for(const file_paths of [[],['same.txt','same.txt'],[''],[false],['a','b','c','d','e'],'not-an-array'])
    assert.equal(normalizeWebhookReply({text:'not an alternate result',file_paths}),null);
  assert.equal(normalizeWebhookReply({file_paths:['one.txt'],file_path:'separate.txt'}),null);
});

test('File Agent reply requires visible string text or an independent media payload',()=>{
  assert.equal(normalizeReply({text:' \t\n'}),null);
  assert.equal(normalizeReply({text:42}),null);
  assert.equal(normalizeReply({text:{nested:'not text'}}),null);
  assert.equal(normalizeReply({text:'  preserve text  '}).text,'  preserve text  ');
  assert.deepEqual(normalizeReply({text:' \n',file_path:'fixture.txt'}),{text:undefined,image:undefined,file_path:'fixture.txt'});
  assert.equal(normalizeReply({text:42,image_path:'fixture.png'}).text,undefined);
});

test('Webhook JSON reply requires nonblank string text unless supported media remains',()=>{
  for(const text of [42,true,{message:'not display text'},' \r\n'])assert.equal(normalizeWebhookReply({text}),null);
  assert.deepEqual(normalizeWebhookReply({text:'  preserve text  '}),{text:'  preserve text  ',image:undefined});
  assert.deepEqual(normalizeWebhookReply({text:42,file_path:'fixture.txt'}),{text:undefined,image:undefined,file_path:'fixture.txt'});
});

test('webhook: HMAC signature header and {text} reply', async () => {
  let seen = null;
  const adapter = createWebhookAdapter({
    url: 'https://agent.example/hook',
    secret: 's3cret',
    fetchImpl: async (url, opts) => {
      seen = { url, headers: opts.headers, body: opts.body };
      return { status: 200, json: async () => ({ text: 'pong' }) };
    },
  });
  const reply = await adapter.onMessage(msg(1, 'u1', 'ping', 0));
  assert.deepEqual(reply, { text: 'pong', image: undefined });
  const expected = `sha256=${createHmac('sha256', 's3cret').update(seen.body).digest('hex')}`;
  assert.equal(seen.headers['x-relay-signature'], expected);
  assert.equal(signBody('s3cret', seen.body), expected);
  assert.equal(JSON.parse(seen.body).text, 'ping');
});

test('webhook: retries explicitly not-accepted 5xx with bounded backoff', async () => {
  let calls = 0;
  const delays = [];
  const adapter = createWebhookAdapter({
    url: 'https://agent.example/hook',
    maxAttempts: 3,
    baseDelayMs: 10,
    sleep: async (ms) => { delays.push(ms); },
    fetchImpl: async () => { calls++; return new Response('{}',{status:503,headers:{'x-relay-agent-outcome':'not_accepted'}}); },
  });
  await assert.rejects(() => adapter.onMessage(msg(1, 'u1', 'x', 0)));
  assert.equal(calls, 3);
  assert.deepEqual(delays, [10, 20]);
});

test('merge: burst from same sender merges, latest context_token wins', () => {
  const merged = mergeMessages([
    msg(1, 'u1', 'a', 1000), msg(2, 'u1', 'b', 2500), msg(3, 'u1', 'c', 9000),
    msg(4, 'u2', 'd', 9100),
  ], 3000);
  assert.equal(merged.length, 3);
  assert.equal(merged[0].text, 'a\nb');
  assert.equal(merged[0].context_token, 'ctx2');
  assert.deepEqual(merged[0].message_ids, [1, 2]);
  assert.equal(merged[1].text, 'c');
  // window 0 disables merging
  assert.equal(mergeMessages([msg(1, 'u1', 'a', 0), msg(2, 'u1', 'b', 1)], 0).length, 2);
});

test('whitelist: explicit list, and owner-only default', () => {
  const list = parseAllowlist('u1, u2');
  assert.equal(isAllowed('u1', list, ''), true);
  assert.equal(isAllowed('u3', list, 'u3'), false);
  assert.equal(parseAllowlist(''), null);
  assert.equal(isAllowed('owner', null, 'owner'), true);
  assert.equal(isAllowed('stranger', null, 'owner'), false);
  assert.equal(isAllowed('anyone', null, ''), false);
});

test('processBatch: drops non-whitelist, dedupes processed, marks after reply', async () => {
  const got = [];
  const sent = [];
  const processed = new ProcessedStore(null);
  processed.mark(msg(9, 'u1', 'old', 0));
  const result = await processBatch([
    msg(9, 'u1', 'old', 0),
    msg(10, 'stranger', 'spam', 1),
    msg(11, 'u1', 'hi', 2),
  ], {
    adapter: { onMessage: async (m) => { got.push(m.text); return { text: 're' }; } },
    sendReply: async (m, r) => { sent.push([m.from_user_id, r.text]); },
    allowlist: null,
    ownerUserId: 'u1',
    mergeWindowMs: 0,
    processed,
  });
  assert.equal(result.dropped, 1);
  assert.equal(result.handled, 1);
  assert.deepEqual(got, ['hi']);
  assert.deepEqual(sent, [['u1', 're']]);
  assert.equal(processed.has(msg(11, 'u1', 'hi', 2)), true);
});

test('file-inbox: claim file written, reply file read back', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'file-bridge-'));
  const adapter = createFileInboxAdapter({ dir, timeoutMs: 5000, pollMs: 20 });
  const pending = adapter.onMessage(msg(7, 'u1', 'hello', 0));
  // Simulate the agent: wait for inbox file, then write the reply.
  const inboxFile = join(dir, 'inbox', '7-u1.json');
  for (let i = 0; i < 100 && !existsSync(inboxFile); i++) {
    await new Promise((r) => setTimeout(r, 20));
  }
  assert.equal(JSON.parse(readFileSync(inboxFile, 'utf8')).text, 'hello');
  writeFileSync(join(dir, 'outbox', '7-u1.reply.json'), JSON.stringify({ text: 'world' }));
  const reply = await pending;
  assert.equal(reply.text, 'world');
  assert.equal(existsSync(inboxFile), false);
});

// ---- /push ---------------------------------------------------------------

function memoryStore() {
  const map = new Map();
  return {
    map,
    get: async (k) => (map.has(k) ? map.get(k) : null),
    put: async (k, v) => { map.set(k, String(v)); },
    delete: async (k) => { map.delete(k); },
  };
}
const TOKEN = 'test-relay-token';
const req = (path, body) => new Request(`http://relay.test${path}`, {
  method: body === undefined ? 'GET' : 'POST',
  headers: { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' },
  body: body === undefined ? undefined : JSON.stringify(body),
});

function makeRelay(routes, calls = []) {
  const store = memoryStore();
  const relay = createRelay({
    cryptoImpl: webcrypto,
    store, relayToken: TOKEN, now: () => 1700000000000,
    fetchImpl: async (url, opts = {}) => {
      const body = opts.body ? JSON.parse(opts.body) : null;
      calls.push({ url: String(url), body });
      for (const [needle, data] of Object.entries(routes)) {
        if (String(url).includes(needle)) return { status: 200, json: async () => data };
      }
      return { status: 404, json: async () => ({ ret: -1 }) };
    },
  });
  return { store, relay, calls };
}
const confirmed = {
  get_qrcode_status: {
    status: 'confirmed', bot_token: 'secret-bot-token',
    ilink_bot_id: 'bot-1', baseurl: 'https://ilinkai.weixin.qq.com', ilink_user_id: 'owner-1',
  },
};

test('push without cached context_token is 409 no_context_token', async () => {
  const { relay } = makeRelay({ ...confirmed });
  await relay.handle(req('/login/status?qrcode=QR'));
  const res = await relay.handle(req('/push', { text: 'reminder' }));
  assert.equal(res.status, 409);
  assert.equal((await res.json()).error, 'no_context_token');
});

test('push uses context_token cached by poll, defaults to owner', async () => {
  const calls = [];
  const { relay } = makeRelay({
    ...confirmed,
    getupdates: {
      ret: 0, get_updates_buf: 'c1',
      msgs: [{ message_id: 1, from_user_id: 'owner-1', context_token: 'ctx-owner', item_list: [{ type: 1, text_item: { text: 'hi' } }] }],
    },
    sendmessage: { ret: 0, message_id: 99 },
  }, calls);
  await relay.handle(req('/login/status?qrcode=QR'));
  await relay.handle(req('/poll', {}));
  const res = await relay.handle(req('/push', { text: 'proactive hello' }));
  assert.equal(res.status, 200);
  assert.equal((await res.json()).message_id, 99);
  const up = calls.find((c) => c.url.includes('sendmessage'));
  assert.equal(up.body.msg.to_user_id, 'owner-1');
  assert.equal(up.body.msg.context_token, 'ctx-owner');
});

test('push still requires message_id (no fake success)', async () => {
  const { relay } = makeRelay({
    ...confirmed,
    getupdates: {
      ret: 0, get_updates_buf: 'c1',
      msgs: [{ message_id: 1, from_user_id: 'owner-1', context_token: 'ctx', item_list: [] }],
    },
    sendmessage: { ret: 0, errmsg: '' },
  });
  await relay.handle(req('/login/status?qrcode=QR'));
  await relay.handle(req('/poll', {}));
  const res = await relay.handle(req('/push', { text: 'x' }));
  assert.equal(res.status, 502);
  assert.equal((await res.json()).error, 'send_not_confirmed');
});


test('Webhook 429 still retries with the existing backoff before a success', async () => {
  let calls = 0;
  const waited = [];
  const adapter = createWebhookAdapter({
    url: 'http://local-fixture.invalid/hook', baseDelayMs: 7, maxAttempts: 2,
    sleep: ms => { waited.push(ms); },
    fetchImpl: async () => ++calls === 1 ? new Response('{}', {status:429}) : Response.json({text:'fixture works'}),
  });
  const result = await adapter.onMessage({ message_id: 701, text: 'offline fixture' });
  assert.equal(result?.text, 'fixture works');
  assert.equal(calls, 2);
  assert.deepEqual(waited, [7]);
});

test('Webhook accepts exactly the reply-byte budget and decodes a UTF-8 character split by the stream',async()=>{
  const prefix=Buffer.from('{"text":"');
  const suffix=Buffer.from('录","padding":"');
  const tail=Buffer.from('"}');
  const rest=Buffer.concat([suffix,Buffer.alloc(MAX_WEBHOOK_JSON_BYTES-prefix.length-suffix.length-tail.length,0x61),tail]);
  const reply=new Response(new ReadableStream({start(controller){
    controller.enqueue(Buffer.concat([prefix,rest.subarray(0,1)]));
    controller.enqueue(rest.subarray(1));
    controller.close();
  }}));
  const adapter=createWebhookAdapter({url:'http://offline-webhook.invalid',fetchImpl:async()=>reply});
  assert.equal((await adapter.onMessage({text:'offline response budget fixture'})).text,'录');
});

test('Webhook reports a synthetic redirect as uncertain without retrying or following it',async()=>{
  const opts=[];
  const adapter=createWebhookAdapter({url:'http://synthetic-hook.invalid',sleep:async()=>{},fetchImpl:async(_url,o)=>{
    opts.push(o.redirect);
    return new Response(null,{status:307});
  }});
  await assert.rejects(adapter.onMessage({text:'offline direct hook'}),{message:'webhook_delivery_unknown'});
  assert.deepEqual(opts,['error']);
});

test('Webhook does not retry with a Retry-After date that JavaScript silently normalizes',async()=>{
  let calls=0;
  const a=createWebhookAdapter({url:'https://offline.invalid/hook',maxAttempts:2,baseDelayMs:10,
    now:()=>Date.parse('Tue, 03 Mar 2026 00:00:00 GMT'),
    sleep:async()=>assert.fail('invalid HTTP-date must not schedule a retry'),
    fetchImpl:async()=>{calls++;return new Response('{}',{status:429,headers:{'Retry-After':'Tue, 31 Feb 2026 00:00:04 GMT'}});}});
  await assert.rejects(a.onMessage({text:'offline'}),/429/);
  assert.equal(calls,1);
});

test('Webhook honors a short Retry-After while keeping the default minimum delay',async()=>{
  for(const [header,minimum,expected] of [['2',10,2000],['0',50,50],['Wed, 21 Oct 2015 07:28:00 GMT',10,1000]]){
    let calls=0;const sleeps=[];
    const a=createWebhookAdapter({url:'https://offline.invalid/hook',maxAttempts:2,baseDelayMs:minimum,
      now:()=>Date.parse('Wed, 21 Oct 2015 07:27:59 GMT'),
      sleep:async ms=>{sleeps.push(ms);},
      fetchImpl:async()=>++calls===1?new Response('{}',{status:429,headers:{'Retry-After':header}}):Response.json({text:'fixture ok'})});
    assert.equal((await a.onMessage({text:'synthetic'})).text,'fixture ok');
    assert.deepEqual(sleeps,[expected]);
  }
});
