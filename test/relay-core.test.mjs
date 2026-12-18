import { webcrypto } from 'node:crypto';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRelay } from '../src/relay-core.mjs';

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

// Mock iLink upstream. `routes` maps a path substring to a handler
// (url, body, headers) -> response object.
function mockFetch(routes, calls = []) {
  return async (url, opts = {}) => {
    const body = opts.body ? JSON.parse(opts.body) : null;
    calls.push({ url: String(url), method: opts.method, headers: opts.headers, body });
    for (const [needle, handler] of Object.entries(routes)) {
      if (String(url).includes(needle)) {
        const data = typeof handler === 'function' ? handler(String(url), body, opts.headers) : handler;
        return { status: 200, json: async () => data };
      }
    }
    return { status: 404, json: async () => ({ ret: -1 }) };
  };
}

function makeRelay(routes, calls) {
  const store = memoryStore();
  const relay = createRelay({ cryptoImpl: webcrypto, store, relayToken: TOKEN, fetchImpl: mockFetch(routes, calls), now: () => 1700000000000 });
  return { store, relay };
}

const req = (path, { method = 'GET', token = TOKEN, body } = {}) => new Request(`http://relay.test${path}`, {
  method,
  headers: {
    ...(token ? { authorization: `Bearer ${token}` } : {}),
    'content-type': 'application/json',
  },
  body: body === undefined ? undefined : JSON.stringify(body),
});

async function login(relay) {
  const res = await relay.handle(req('/login/status?qrcode=QR123'));
  assert.equal(res.status, 200);
  return res.json();
}

const confirmedRoute = {
  get_qrcode_status: {
    status: 'confirmed',
    bot_token: 'secret-bot-token',
    ilink_bot_id: 'bot-99887766',
    baseurl: 'https://ilinkai.weixin.qq.com',
    ilink_user_id: 'user-1',
  },
};

test('auth: protected endpoints reject missing/wrong token, health is public', async () => {
  const { relay } = makeRelay({});
  assert.equal((await relay.handle(req('/inbox', { token: null }))).status, 401);
  assert.equal((await relay.handle(req('/inbox', { token: 'wrong' }))).status, 401);
  assert.equal((await relay.handle(req('/health', { token: null }))).status, 200);
});

test('health before login reports logged_in=false', async () => {
  const { relay } = makeRelay({});
  const body = await (await relay.handle(req('/health', { token: null }))).json();
  assert.equal(body.ok, true);
  assert.equal(body.logged_in, false);
  assert.equal(body.bot_tail, '');
  assert.equal(body.poll_error, null);
  assert.ok(body.version);
});

test('login qr + confirmed stores session and never leaks bot_token', async () => {
  const calls = [];
  const { relay, store } = makeRelay({
    get_bot_qrcode: { ret: 0, qrcode: 'QR123', qrcode_img_content: 'https://example.invalid/qr' },
    ...confirmedRoute,
  }, calls);

  const qr = await (await relay.handle(req('/login/qr', { method: 'POST', body: {} }))).json();
  assert.equal(qr.qrcode, 'QR123');
  assert.deepEqual(calls[0].body, { local_token_list: [] });

  const status = await login(relay);
  assert.equal(status.logged_in, true);
  assert.equal(status.bot_tail, '7766');
  assert.ok(!JSON.stringify(status).includes('secret-bot-token'));

  const session = JSON.parse(store.map.get('session'));
  assert.equal(session.bot_token, 'secret-bot-token');
  assert.equal(session.ilink_bot_id, 'bot-99887766');

  const health = await (await relay.handle(req('/health', { token: null }))).json();
  assert.equal(health.logged_in, true);
  assert.equal(health.bot_tail, '7766');
});

test('poll persists messages, dedupes, advances cursor', async () => {
  const calls = [];
  const batch = {
    ret: 0,
    get_updates_buf: 'cursor-2',
    msgs: [
      { message_id: 11, from_user_id: 'u1', to_user_id: 'bot', context_token: 'ctx1', create_time_ms: 1, item_list: [{ type: 1, text_item: { text: 'hi' } }] },
      { message_id: 12, from_user_id: 'u1', to_user_id: 'bot', context_token: 'ctx2', create_time_ms: 2, item_list: [{ type: 1, text_item: { text: 'again' } }] },
    ],
  };
  const { relay, store } = makeRelay({ ...confirmedRoute, getupdates: batch }, calls);
  await login(relay);

  const first = await (await relay.handle(req('/poll', { method: 'POST', body: {} }))).json();
  assert.equal(first.received, 2);
  assert.equal(store.map.get('cursor'), 'cursor-2');
  // Upstream got the auth + app headers, and the stored bot token.
  const up = calls.find((c) => c.url.includes('getupdates'));
  assert.equal(up.headers.Authorization, 'Bearer secret-bot-token');
  assert.equal(up.headers.AuthorizationType, 'ilink_bot_token');
  assert.ok(up.headers['X-WECHAT-UIN']);

  // Same batch again (cursor replay): dedupe by message_id+from_user_id.
  const second = await (await relay.handle(req('/poll', { method: 'POST', body: {} }))).json();
  assert.equal(second.received, 0);
  const inbox = await (await relay.handle(req('/inbox'))).json();
  assert.equal(inbox.messages.length, 2);
  assert.equal(inbox.messages[0].text, 'hi');
  assert.equal(inbox.messages[0].context_token, 'ctx1');
});

test('inbox_full refuses the batch and does not advance cursor', async () => {
  const many = Array.from({ length: 201 }, (_, i) => ({
    message_id: i, from_user_id: 'u1', item_list: [{ type: 1, text_item: { text: 'x' } }],
  }));
  const { relay, store } = makeRelay({
    ...confirmedRoute,
    getupdates: { ret: 0, get_updates_buf: 'cursor-x', msgs: many },
  });
  await login(relay);
  const res = await relay.handle(req('/poll', { method: 'POST', body: {} }));
  assert.equal(res.status, 507);
  assert.equal((await res.json()).error, 'inbox_full');
  assert.equal(store.map.get('cursor'), undefined);
  assert.equal(store.map.get('inbox'), undefined);
});

test('send without message_id is 502 send_not_confirmed', async () => {
  const { relay } = makeRelay({ ...confirmedRoute, sendmessage: { ret: 0, errmsg: '' } });
  await login(relay);
  const res = await relay.handle(req('/send', {
    method: 'POST',
    body: { to_user_id: 'u1', context_token: 'ctx', text: 'hello' },
  }));
  assert.equal(res.status, 502);
  assert.equal((await res.json()).error, 'send_not_confirmed');
});

test('send with message_id succeeds and shapes the upstream msg', async () => {
  const calls = [];
  const { relay } = makeRelay({ ...confirmedRoute, sendmessage: { ret: 0, message_id: 4242 } }, calls);
  await login(relay);
  const res = await relay.handle(req('/send', {
    method: 'POST',
    body: { to_user_id: 'u1', context_token: 'ctx', text: 'hello' },
  }));
  assert.equal(res.status, 200);
  assert.equal((await res.json()).message_id, 4242);
  const up = calls.find((c) => c.url.includes('sendmessage'));
  assert.equal(up.body.msg.message_type, 2);
  assert.equal(up.body.msg.message_state, 2);
  assert.equal(up.body.msg.from_user_id, '');
  assert.deepEqual(up.body.msg.item_list, [{ type: 1, text_item: { text: 'hello' } }]);
  assert.ok(up.body.msg.client_id);
  assert.ok(up.body.base_info);
});

test('errcode -14 on poll clears the session', async () => {
  const { relay, store } = makeRelay({ ...confirmedRoute, getupdates: { ret: -14, errmsg: 'session expired' } });
  await login(relay);
  const res = await relay.handle(req('/poll', { method: 'POST', body: {} }));
  assert.equal(res.status, 401);
  assert.equal((await res.json()).error, 'session_expired');
  assert.equal(store.map.get('session'), undefined);
  const health = await (await relay.handle(req('/health', { token: null }))).json();
  assert.equal(health.logged_in, false);
  assert.equal(health.poll_error, 'session_expired');
});

test('inbox ack returns messages then clears', async () => {
  const { relay } = makeRelay({
    ...confirmedRoute,
    getupdates: {
      ret: 0, get_updates_buf: 'c1',
      msgs: [{ message_id: 1, from_user_id: 'u1', item_list: [{ type: 1, text_item: { text: 'yo' } }] }],
    },
  });
  await login(relay);
  await relay.handle(req('/poll', { method: 'POST', body: {} }));
  const claimed = await (await relay.handle(req('/inbox?ack=1'))).json();
  assert.equal(claimed.messages.length, 1);
  const after = await (await relay.handle(req('/inbox'))).json();
  assert.equal(after.messages.length, 0);
});

test('logout clears session, cursor and inbox', async () => {
  const { relay, store } = makeRelay({ ...confirmedRoute });
  await login(relay);
  store.map.set('cursor', 'c');
  store.map.set('inbox', '[]');
  const res = await relay.handle(req('/logout', { method: 'POST', body: {} }));
  assert.equal(res.status, 200);
  assert.equal(store.map.get('session'), undefined);
  assert.equal(store.map.get('cursor'), undefined);
  assert.equal(store.map.get('inbox'), undefined);
});

test('guarded media and push reject an identical owner after rebind or a different recipient', async () => {
  const bot = 'fixture-bot-a@im.bot';
  const owner = 'fixture-owner';
  let current = { bot_token: 'fixture-token-a', ilink_bot_id: bot, ilink_user_id: owner };
  let updates = [];
  let receiveCount = 0;
  const calls = [];
  const { relay } = makeRelay({
    get_qrcode_status: () => ({ status: 'confirmed', ...current }),
    getupdates: () => ({ ret: 0, msgs: updates.splice(0), get_updates_buf: 'cursor-' + ++receiveCount }),
    sendmessage: { ret: 0, message_id: 12 },
    getuploadurl: { ret: 0, upload_param: 'fixture' },
  }, calls);
  const post = (path, body) => relay.handle(req(path, { method: 'POST', body }));
  await login(relay);
  updates.push({ message_id: 9001, from_user_id: owner, to_user_id: bot, session_id: 'one', context_token: 'fixture-first-context' });
  await post('/poll', {});
  const first = (await (await relay.handle(req('/inbox?ack=1'))).json()).messages[0].file_push_scope;
  assert.equal((await relay.handle(req('/whoami?reminder_scope=1',{token:null}))).status,401);
  const identity=await (await relay.handle(req('/whoami?reminder_scope=1'))).json();
  assert.deepEqual(identity.owner_private_scope,first);
  assert.equal(Object.hasOwn(await (await relay.handle(req('/whoami'))).json(),'owner_private_scope'),false);
  const scope = await (await relay.handle(req('/whoami'))).json();
  assert.match(scope.file_push_binding, /^[a-f0-9]{64}$/);
  assert.equal(scope.file_push_binding, first.binding);
  assert.doesNotMatch(JSON.stringify(scope), /fixture-token|fixture-first-context/);
  assert.equal((await post('/push', { to_user_id: 'not-the-recipient', text: 'fixture', file_push_scope: first })).status, 409);
  assert.equal(calls.filter(x => x.url.endsWith('/sendmessage')).length, 0);

  // Same owner and same superficial .bot suffix, not the same authenticated session.
  current = { ...current, bot_token: 'fixture-token-b', ilink_bot_id: 'fixture-bot-b@im.bot' };
  await login(relay);
  const refreshed = await (await relay.handle(req('/whoami'))).json();
  assert.equal(refreshed.bot_tail, scope.bot_tail);
  assert.notEqual(refreshed.file_push_binding, scope.file_push_binding);
  const rejectedUpload = await post('/media/upload_url', { to_user_id: owner, file_push_scope: first, media_type: 3 });
  assert.equal(rejectedUpload.status, 409);
  assert.equal((await rejectedUpload.json()).error, 'binding_scope_changed');
  const rejectedPush = await post('/push', { to_user_id: owner, file_push_scope: first, text: 'fixture' });
  assert.equal(rejectedPush.status, 409);
  assert.equal((await rejectedPush.json()).error, 'binding_scope_changed');
  assert.equal(calls.filter(x => x.url.endsWith('/sendmessage') || x.url.endsWith('/getuploadurl')).length, 0);
});

test('explicit proactive reply proof must match the login even after the same owner sends fresh context',async()=>{
  const owner='offline-push-owner',bot='offline-push-bot@im.bot',upstream=[];
  let token='offline-first-push-session',pending=[],seq=0;
  const {relay}=makeRelay({get_qrcode_status:()=>({status:'confirmed',ilink_user_id:owner,ilink_bot_id:bot,bot_token:token}),
    getupdates:()=>({ret:0,msgs:pending.splice(0),get_updates_buf:'offline-cursor-'+(++seq)}),
    sendmessage:{ret:0,message_id:927},
  },upstream);
  const post=(path,body)=>relay.handle(req(path,{method:'POST',body}));
  const seed=async(id,ctx)=>{pending.push({message_id:id,from_user_id:owner,to_user_id:bot,context_token:ctx,session_id:'offline-same-chat'});
    assert.equal((await post('/poll',{})).status,200);};
  const binding=async()=> (await (await relay.handle(req('/whoami'))).json()).file_push_binding;
  await login(relay);
  await seed(3469,'offline-first-push-context');
  const before=await binding();
  token='offline-replacement-push-session';await login(relay);
  await seed(3470,'offline-second-push-context');
  const after=await binding();assert.notEqual(after,before);
  for(const proof of [before,'not-a-bound-proof']){
    const rejected=await post('/push',{to_user_id:owner,text:'do not use the newer context for older work',reply_binding:proof});
    assert.equal(rejected.status,409);
    assert.deepEqual(await rejected.json(),{ok:false,error:'binding_scope_changed'});
  }
  const sends=()=>upstream.filter(x=>x.url.endsWith('/sendmessage'));
  assert.equal(sends().length,0);
  assert.equal((await post('/push',{to_user_id:owner,text:'new explicitly bound reply',reply_binding:after})).status,200);
  assert.equal((await post('/push',{to_user_id:owner,text:'legacy omitted proof is unchanged'})).status,200);
  assert.deepEqual(sends().map(x=>x.body.msg.context_token),['offline-second-push-context','offline-second-push-context']);
  assert.ok(sends().every(x=>!Object.hasOwn(x.body,'reply_binding')&&!Object.hasOwn(x.body.msg,'reply_binding')));
});

test('guarded automatic file route never uses a cached group or unmatched context', async () => {
  const owner = 'fixture-owner', bot = 'fixture-a@im.bot';
  let msgs = [];
  let cursor = 0;
  const history = [];
  const { relay } = makeRelay({
    get_qrcode_status: { status: 'confirmed', bot_token: 'fixture-token', ilink_bot_id: bot, ilink_user_id: owner },
    getupdates: () => ({ ret: 0, msgs: msgs.splice(0), get_updates_buf: 'cursor-' + ++cursor }),
    sendmessage: { ret: 0, message_id: 30 },
  }, history);
  const post = (path, body) => relay.handle(req(path, { method: 'POST', body }));
  await login(relay);
  msgs.push({ message_id: 901, to_user_id: bot, from_user_id: owner, context_token: 'fixture-private' });
  await post('/poll', {});
  const proof = (await (await relay.handle(req('/inbox?ack=1'))).json()).messages[0].file_push_scope;
  assert.ok(proof);
  msgs.push({ message_id: 902, to_user_id: bot, from_user_id: owner, group_id: 'fixture-group', context_token: 'fixture-group' });
  await post('/poll', {});
  const group = (await (await relay.handle(req('/inbox?ack=1'))).json()).messages[0];
  assert.equal(group.file_push_scope, undefined);
  const result = await post('/push', { to_user_id: owner, file_push_scope: proof, text: 'fixture' });
  assert.equal(result.status, 409);
  assert.equal((await result.json()).error, 'file_context_unverified');
  assert.equal(history.filter(x => x.url.endsWith('/sendmessage')).length, 0);
});


test('retained inbox ACK removes only observed receipts; replay and new arrivals are safe', async () => {
  let messages = [];
  const { relay, store } = makeRelay({ ...confirmedRoute, getupdates: () => ({ ret: 0, msgs: messages }) });
  await login(relay);
  const mock = id => ({ message_id: id, from_user_id: 'user-1', to_user_id: 'bot-99887766',
    context_token: 'local fixture', item_list: [{ type: 1, text_item: { text: 'fixture' } }] });
  const poll = () => relay.handle(req('/poll', {method:'POST', body:{}}));
  const read = async () => (await relay.handle(req('/inbox?mode=retained'))).json();
  const ack = (binding, ids, token) => relay.handle(req('/inbox/ack', { method: 'POST', token, body: { binding, ids } }));
  messages = [mock(801), mock(802)];
  assert.equal((await poll()).status, 200);
  const first = await read(), again = await read();
  assert.equal(first.retained, true);
  assert.deepEqual(again.entries, first.entries);
  assert.deepEqual(first.entries.map(e => e.message.message_id), [801, 802]);
  assert.ok(first.entries.every(e => !('_relay_inbox_receipt' in e.message)));
  assert.equal((await relay.handle(req('/inbox?mode=retained&ack=1'))).status, 400);
  assert.equal((await ack(first.binding, [first.entries[0].id], 'wrong')).status, 401);
  assert.equal((await ack(first.binding, ['malformed'])).status, 400);
  messages = [mock(803)];
  assert.equal((await poll()).status, 200);
  assert.equal((await (await ack(first.binding, [first.entries[0].id])).json()).acknowledged, 1);
  assert.equal((await (await ack(first.binding, [first.entries[0].id])).json()).acknowledged, 0);
  assert.deepEqual((await read()).entries.map(e => e.message.message_id), [802, 803]);
  const old = JSON.parse(store.map.get('session'));
  store.map.set('session', JSON.stringify({ ...old, bot_token: 'other local session' }));
  assert.equal((await ack(first.binding, [first.entries[1].id])).status, 409);
  const replacement=await read();
  assert.deepEqual(replacement.entries,[]);
  assert.deepEqual(await (await ack(replacement.binding,[first.entries[1].id])).json(),{ok:true,acknowledged:0});
  const maintenance=await (await relay.handle(req('/inbox?mode=retained&scope=maintenance'))).json();
  assert.deepEqual(maintenance.entries.map(e=>[e.previous_login,e.message]),[[true,{}],[true,{}]]);
  const legacy = await (await relay.handle(req('/inbox?ack=1'))).json();
  assert.equal(legacy.messages.length, 2);
  assert.ok(legacy.messages.every(x => !('_relay_inbox_receipt' in x) && !('_relay_inbox_login' in x)));
  assert.deepEqual((await read()).entries, []);
});


async function frozenCursorAfterInboxWrite() {
  const body = { ret: 0, get_updates_buf: 'resume-cursor', msgs: [
    { message_id: 810, from_user_id: 'user-1', to_user_id: 'bot-99887766', context_token: 'fixture',
      item_list: [{ type: 1, text_item: { text: 'store once' } }] },
  ] };
  const { relay, store } = makeRelay({ ...confirmedRoute, getupdates: body });
  await login(relay);
  let failOneSeenWrite = false;
  const originalPut = store.put;
  store.put = async (key, value) => {
    if (key === 'seen' && failOneSeenWrite) {
      failOneSeenWrite = false;
      throw new Error('simulated durable storage interruption');
    }
    return originalPut(key, value);
  };
  const putFailsOnce = () => { failOneSeenWrite = true; };
  const poll = () => relay.handle(req('/poll', { method: 'POST', body: {} }));
  const read = async () => (await (await relay.handle(req('/inbox'))).json()).messages;
  putFailsOnce();
  assert.equal((await poll()).status, 500);
  assert.equal(store.map.has('cursor'), false);
  assert.equal((await read()).length, 1);
  return { relay, store, poll, read, putFailsOnce };
}

test('repeated iLink poll uses durable inbox evidence when persisting seen failed', async () => {
  const a = await frozenCursorAfterInboxWrite();
  const replay = await (await a.poll()).json();
  assert.equal(replay.received, 0);
  assert.deepEqual((await a.read()).map(x => x.message_id), [810]);
  assert.equal(a.store.map.get('cursor'), 'resume-cursor');
});

for (const mode of ['retained', 'legacy']) {
  test(mode + ' inbox acknowledgement does not lose dedupe evidence when storage fails', async () => {
    const a = await frozenCursorAfterInboxWrite();
    const retained = await (await a.relay.handle(req('/inbox?mode=retained'))).json();
    const acknowledge = () => mode === 'legacy'
      ? a.relay.handle(req('/inbox?ack=1'))
      : a.relay.handle(req('/inbox/ack', { method: 'POST', body: {
        binding: retained.binding, ids: retained.entries.map(e => e.id),
      } }));
    a.putFailsOnce();
    assert.equal((await acknowledge()).status, 500);
    assert.equal((await a.read()).length, 1, 'cannot discard sole dedupe evidence on a write failure');
    assert.equal((await acknowledge()).status, 200);
    assert.equal((await a.read()).length, 0);
    assert.equal((await (await a.poll()).json()).received, 0);
    assert.equal((await a.read()).length, 0);
  });
}

test('relay upload authorization requires successful HTTP and a nonempty string ticket',async()=>{
  const store=memoryStore();
  store.map.set('session',JSON.stringify({bot_token:'synthetic upload session',ilink_bot_id:'offline-bot',ilink_user_id:'offline-owner'}));
  const queue=[
    {status:503,data:{ret:0,upload_param:'fixture-private-contradictory-ticket'}},
    {status:200,data:{ret:0,upload_param:{fixture:'fixture-private-wrong-shape'},upload_full_url:'  '}},
    {status:200,data:{ret:0,upload_param:'offline-valid-ticket',thumb_upload_param:'offline-thumb'}},
  ];
  const core=createRelay({cryptoImpl:webcrypto,store,relayToken:TOKEN,fetchImpl:async url=>{
    assert.match(url,/\/getuploadurl$/);
    const {status,data}=queue.shift();
    return {status,json:async()=>data};
  }});
  const call=()=>core.handle(req('/media/upload_url',{method:'POST',body:{to_user_id:'offline-owner',media_type:3}}));
  for(let index=0;index<2;index++){
    const rejected=await call();
    assert.equal(rejected.status,502);
    assert.deepEqual(await rejected.json(),{ok:false,error:'upload_url_not_returned'});
  }
  const accepted=await call();
  assert.equal(accepted.status,200);
  assert.deepEqual(await accepted.json(),{ok:true,upload_param:'offline-valid-ticket',upload_full_url:null,thumb_upload_param:'offline-thumb'});
});

test('relay discards a signed upload ticket if the login changes while the request is in flight',async()=>{
  const store=memoryStore(), calls=[];
  const profile={bot_token:'synthetic ticket session',ilink_bot_id:'offline-bot',ilink_user_id:'offline-owner'};
  store.map.set('session',JSON.stringify(profile));
  const core=createRelay({cryptoImpl:webcrypto,store,relayToken:TOKEN,fetchImpl:async(url,options)=>{
    assert.match(url,/\/getuploadurl$/);
    calls.push(JSON.parse(options.body));
    if(calls.length===1) store.map.set('session',JSON.stringify({...profile,bot_token:'replacement offline token'}));
    return {status:200,json:async()=>({ret:0,upload_param:'synthetic ticket value'})};
  }});
  const binding=async()=> (await (await core.handle(req('/whoami'))).json()).file_push_binding;
  const call=async(reply_binding)=>core.handle(req('/media/upload_url',{method:'POST',
    body:{to_user_id:'offline-owner',media_type:3,reply_binding}}));
  const old=await binding();
  const rejected=await call(old);
  assert.equal(rejected.status,409);
  assert.deepEqual(await rejected.json(),{ok:false,error:'binding_scope_changed'});
  assert.equal((await call(old)).status,409);
  const accepted=await call(await binding());
  assert.equal(accepted.status,200);
  assert.equal(calls.length,2);
  assert.ok(calls.every(x=>!Object.hasOwn(x,'reply_binding')&&!Object.hasOwn(x,'file_push_scope')));
});

test('relay direct upstream upload refuses a synthetic redirect before parsing any response metadata',async()=>{
  const store=memoryStore();
  store.map.set('session',JSON.stringify({bot_token:'synthetic private relay',ilink_bot_id:'offline-bot',ilink_user_id:'offline-owner'}));
  const opts=[];
  const relay=createRelay({cryptoImpl:webcrypto,store,relayToken:TOKEN,fetchImpl:async(_url,option)=>{
    opts.push(option.redirect);
    return new Response(null,{status:307});
  }});
  const result=await relay.handle(req('/media/upload_url',{method:'POST',body:{to_user_id:'offline-owner',media_type:3}}));
  assert.equal(result.status,502);
  assert.deepEqual(await result.json(),{ok:false,error:'upstream_redirect_refused'});
  assert.deepEqual(opts,['error']);
});

test('relay keeps inbox, reply context and cursor unchanged when a failed poll carries positive-looking data',async()=>{
  const store=memoryStore(), seen=[];
  const bot='offline-poll-bot', owner='offline-poll-owner';
  store.map.set('session',JSON.stringify({bot_token:'synthetic poll token',ilink_bot_id:bot,ilink_user_id:owner}));
  store.map.set('cursor','offline-cursor-before');
  store.map.set('inbox',JSON.stringify([{message_id:6400,from_user_id:owner,context_token:'offline-old-context'}]));
  const stateBefore=[...store.map];
  const relay=createRelay({cryptoImpl:webcrypto,store,relayToken:TOKEN,fetchImpl:async(url,opt)=>{
    assert.match(url,/\/getupdates$/);
    seen.push(JSON.parse(opt.body).get_updates_buf);
    const failed=seen.length===1;
    const item={message_id:6401,message_type:1,from_user_id:owner,to_user_id:bot,session_id:'offline-chat',
      context_token:failed?'offline-unconfirmed-context':'offline-valid-context',
      item_list:[{type:1,text_item:{text:failed?'offline failed poll payload':'offline confirmed poll payload'}}]};
    return Response.json({ret:0,get_updates_buf:failed?'offline-cursor-ignored':'offline-cursor-after',msgs:[item]},
      {status:failed?503:200});
  }});
  const poll=()=>relay.handle(req('/poll',{method:'POST',body:{peek:true,timeout_ms:400}}));
  const failed=await poll();
  assert.equal(failed.status,502);
  assert.deepEqual(await failed.json(),{ok:false,error:'upstream_bad_response'});
  assert.deepEqual([...store.map],stateBefore);
  const ok=await poll();
  assert.equal(ok.status,200);
  assert.equal((await ok.json()).received,1);
  assert.deepEqual(seen,['offline-cursor-before','offline-cursor-before']);
  assert.equal(store.map.get('cursor'),'offline-cursor-after');
  assert.deepEqual(JSON.parse(store.map.get('inbox')).map(x=>x.message_id),[6400,6401]);
  assert.match(store.map.get('inbox'),/offline confirmed poll payload/);
  assert.doesNotMatch(store.map.get('inbox'),/offline failed poll payload|offline-unconfirmed-context/);
});

test('malformed successful poll bodies do not advance the cursor or publish arbitrary upstream diagnostics',async()=>{
  const store=memoryStore(), cursors=[];
  store.map.set('session',JSON.stringify({bot_token:'offline-poll-token',ilink_bot_id:'offline-bot',ilink_user_id:'offline-owner'}));
  store.map.set('cursor','offline-original-cursor');
  const original=[...store.map];
  const invalidCursor='offline-invalid-cursor';
  const results=[
    {ret:0,msgs:{wrong:'offline-unexpected-shape'},get_updates_buf:invalidCursor},
    {ret:0,msgs:[null],get_updates_buf:invalidCursor},
    {ret:'fixture-private-provider-diagnostic',msgs:[],get_updates_buf:invalidCursor},
    {ret:0,msgs:null,get_updates_buf:'offline-idle-next-cursor'},
  ];
  const relay=createRelay({cryptoImpl:webcrypto,store,relayToken:TOKEN,fetchImpl:async(url,options)=>{
    assert.match(url,/\/getupdates$/);
    cursors.push(JSON.parse(options.body).get_updates_buf);
    return Response.json(results.shift());
  }});
  for(let i=0;i<3;i++){
    const answer=await relay.handle(req('/poll',{method:'POST',body:{peek:true}}));
    assert.equal(answer.status,502);
    assert.deepEqual(await answer.json(),{ok:false,error:'upstream_bad_response'});
    assert.deepEqual([...store.map],original);
  }
  const publicHealth=await relay.handle(req('/health',{token:null}));
  assert.doesNotMatch(await publicHealth.text(),/fixture-private-|offline-invalid-cursor/);
  const idle=await relay.handle(req('/poll',{method:'POST',body:{peek:true}}));
  assert.equal(idle.status,200);
  assert.equal((await idle.json()).received,0);
  assert.equal(store.map.get('cursor'),'offline-idle-next-cursor');
  assert.deepEqual(cursors,Array(4).fill('offline-original-cursor'));
});

test('an oversized streamed iLink response is canceled before it can affect an accepted poll',async()=>{
  const store=memoryStore();
  store.map.set('session',JSON.stringify({bot_token:'synthetic size-fixture',ilink_bot_id:'offline-bot',ilink_user_id:'offline-owner'}));
  store.map.set('cursor','offline-size-old-cursor');
  const before=[...store.map];
  const chunk=new Uint8Array(1024*1024).fill(0x61), encoder=new TextEncoder();
  let chunks=0, canceled=false;
  const fake=new ReadableStream({
    pull(controller){
      const position=chunks++;
      if(position===0) controller.enqueue(encoder.encode('{"ret":0,"msgs":[],"get_updates_buf":"offline-new-cursor","padding":"'));
      else if(position<=9) controller.enqueue(chunk);
      else { controller.enqueue(encoder.encode('"}'));controller.close(); }
    },
    cancel(){canceled=true;},
  });
  const relay=createRelay({cryptoImpl:webcrypto,store,relayToken:TOKEN,fetchImpl:async url=>{
    assert.match(url,/\/getupdates$/);
    return new Response(fake,{headers:{'content-type':'application/json'}});
  }});
  const response=await relay.handle(req('/poll',{method:'POST',body:{peek:true}}));
  assert.equal(response.status,502);
  assert.deepEqual(await response.json(),{ok:false,error:'upstream_bad_response'});
  assert.equal(canceled,true);
  assert.deepEqual([...store.map],before);
});

test('failed HTTP login replies cannot issue a QR code or replace a current binding', async () => {
  const store = memoryStore();
  let phase = 'initial';
  const initial = confirmedRoute.get_qrcode_status;
  const relay = createRelay({ cryptoImpl: webcrypto, store, relayToken: TOKEN, fetchImpl: async (url) => {
    if (String(url).includes('get_bot_qrcode')) return Response.json({ ret: 0, qrcode: 'bogus-qr', qrcode_img_content: 'bogus-image' }, { status: 503 });
    const reply = phase === 'initial' ? initial : { ...initial, bot_token: 'bogus-token', ilink_bot_id: 'bogus-bot' };
    return Response.json(reply, { status: phase === 'failed' ? 503 : 200 });
  } });
  await login(relay);
  await store.put('cursor', JSON.stringify('stable-cursor'));
  await store.put('poll_error', 'stable-diagnostic');
  const originalState = [...store.map];
  phase = 'failed';
  const rejectedStatus = await relay.handle(req('/login/status?qrcode=QR456'));
  assert.equal(rejectedStatus.status, 502);
  assert.deepEqual(await rejectedStatus.json(), { ok: false, error: 'upstream_bad_response' });
  assert.deepEqual([...store.map], originalState);
  const rejectedQr = await relay.handle(req('/login/qr', { method: 'POST' }));
  assert.equal(rejectedQr.status, 502);
  assert.deepEqual(await rejectedQr.json(), { ok: false, error: 'upstream_bad_response' });
  assert.deepEqual([...store.map], originalState);
  phase = 'recovered';
  const confirmed = await login(relay);
  assert.equal(confirmed.ilink_bot_id, 'bogus-bot');
  assert.equal(Object.hasOwn(confirmed, 'bot_token'), false);
});

test('proactive relay sends use only context observed under the exact active login', async () => {
  const owner='fixture-login-owner';
  const bot='fixture-login-bot';
  let token='fixture-login-A', event=0, pending=[];
  const calls=[];
  const {relay,store}=makeRelay({
    get_qrcode_status:()=>({status:'confirmed',bot_token:token,ilink_bot_id:bot,ilink_user_id:owner}),
    getupdates:()=>({ret:0,get_updates_buf:'cursor-'+event,msgs:pending.splice(0)}),
    sendmessage:{ret:0,message_id:77},
  },calls);
  const send=(text)=>relay.handle(req('/push',{method:'POST',body:{text}}));
  const checked=async()=> (await (await relay.handle(req('/whoami'))).json()).has_owner_context_token;
  const attemptCount=()=>calls.filter(x=>x.url.endsWith('/sendmessage')).length;
  const observe=async(context_token)=>{
    pending.push({message_id:++event,from_user_id:owner,to_user_id:bot,context_token});
    assert.equal((await relay.handle(req('/poll',{method:'POST',body:{}}))).status,200);
  };
  await login(relay);
  await observe('fixture-context-A');
  assert.equal(await checked(),true);
  assert.equal((await send('positive old login')).status,200);
  token='fixture-login-B';
  await login(relay);
  const stale=await send('do not use stale context');
  assert.equal(stale.status,409);
  assert.deepEqual(await stale.json(),{ok:false,error:'no_context_token'});
  assert.equal(attemptCount(),1);
  assert.equal(await checked(),false);
  await store.put('context_tokens',JSON.stringify({[owner]:{token:'fixture-provenance-missing',at:1700000000000}}));
  assert.equal((await send('do not use legacy context')).status,409);
  assert.equal(attemptCount(),1);
  await observe('fixture-context-B');
  assert.equal(await checked(),true);
  assert.equal((await send('positive new login')).status,200);
  assert.deepEqual(calls.filter(x=>x.url.endsWith('/sendmessage')).map(x=>x.body.msg.context_token),['fixture-context-A','fixture-context-B']);
});

test('relay typing requires successful HTTP and a usable opaque ticket', async () => {
  const store=memoryStore(), calls=[];
  let config='failed', signal='failed';
  const relay=createRelay({store,relayToken:TOKEN,cryptoImpl:webcrypto,fetchImpl:async (url,opts)=>{
    const path=new URL(url).pathname;
    if (path.endsWith('/get_qrcode_status')) return Response.json(confirmedRoute.get_qrcode_status);
    if (path.endsWith('/getconfig')) return Response.json({ret:0,typing_ticket:config==='malformed'?{opaque:'unusable'}:'fixture-ticket'},
      {status:config==='failed'?503:200});
    if (path.endsWith('/sendtyping')) {
      calls.push(JSON.parse(opts.body).typing_ticket);
      return Response.json({ret:0},{status:signal==='failed'?503:200});
    }
    return Response.json({ret:-1},{status:404});
  }});
  await login(relay);
  const type=()=>relay.handle(req('/typing/start',{method:'POST',body:{to_user_id:'user-1',context_token:'fixture-chat'}}));
  const failedConfig=await type();
  assert.equal(failedConfig.status,502);
  assert.deepEqual(await failedConfig.json(),{ok:false,error:'upstream_bad_response'});
  assert.deepEqual(calls,[]);
  assert.equal(store.map.has('typing_tickets'),false);
  config='malformed';
  assert.equal((await type()).status,502);
  assert.deepEqual(calls,[]);
  assert.equal(store.map.has('typing_tickets'),false);
  config='valid';
  const failedSend=await type();
  assert.equal(failedSend.status,502);
  assert.deepEqual(await failedSend.json(),{ok:false,error:'upstream_bad_response'});
  assert.deepEqual(calls,['fixture-ticket']);
  signal='valid';
  const confirmed=await type();
  assert.equal(confirmed.status,200);
  assert.deepEqual(await confirmed.json(),{ok:true,status:1});
  assert.deepEqual(calls,['fixture-ticket','fixture-ticket']);
});

test('a typing ticket returned after relogin does not overwrite active login state', {timeout:5000},async()=>{
  const store=memoryStore();
  const calls=[];
  let token='fixture-old-login', announce, release;
  const started=new Promise(resolve=>{announce=resolve;});
  const waitCfg=new Promise(resolve=>{release=resolve;});
  const relay=createRelay({store,relayToken:TOKEN,cryptoImpl:webcrypto,fetchImpl:async(url)=>{
    const path=new URL(url).pathname;
    if (path.endsWith('/get_qrcode_status')) return Response.json({...confirmedRoute.get_qrcode_status,bot_token:token});
    if (path.endsWith('/getconfig')) {announce();await waitCfg;return Response.json({ret:0,typing_ticket:'offline-late-ticket'});}
    if (path.endsWith('/sendtyping')) {calls.push(path);return Response.json({ret:0});}
    return Response.json({ret:-1},{status:404});
  }});
  await login(relay);
  const pending=relay.handle(req('/typing/start',{method:'POST',body:{to_user_id:'user-1',context_token:'fixture-context'}}));
  await started;
  try {
    token='fixture-new-login';
    await login(relay);
  } finally { release(); }
  const response=await pending;
  assert.equal(response.status,409);
  assert.deepEqual(await response.json(),{ok:false,error:'binding_scope_changed'});
  assert.equal(store.map.has('typing_tickets'),false);
  assert.deepEqual(calls,[]);
});

test('login QR returns only documented fields and refuses malformed upstream success',async()=>{
  let qr={ret:0,ok:false,qrcode:'offline-qr-id',qrcode_img_content:'https://example.invalid/offline-qr',
    bot_token:'fixture-private-bot-token',nested:{opaque:'fixture-private-detail'},debug:'fixture-private-debug'};
  const {relay}=makeRelay({get_bot_qrcode:()=>qr});
  const request=()=>relay.handle(req('/login/qr',{method:'POST'}));
  const valid=await request();
  assert.equal(valid.status,200);
  assert.deepEqual(await valid.json(),{ok:true,qrcode:'offline-qr-id',qrcode_img_content:'https://example.invalid/offline-qr'});
  qr={qrcode:'offline-qr-no-preview'};
  assert.deepEqual(await (await request()).json(),{ok:true,qrcode:'offline-qr-no-preview'});
  for(const value of [
    {qrcode:123},
    {qrcode:'   '},
    {qrcode:'x'.repeat(4097)},
    {qrcode:'fixture-qr',qrcode_img_content:'x'.repeat(65_537)},
    {qrcode:'fixture-qr',qrcode_img_content:'data\x1b[31m'},
    {qrcode:'fixture-qr',qrcode_img_content:{secret:'fixture-private-body'}},
    {qrcode:'fixture-qr',ret:{secret:'fixture-private-ret'}},
  ]){
    qr=value;
    const invalid=await request();
    assert.equal(invalid.status,502);
    assert.deepEqual(await invalid.json(),{ok:false,error:'upstream_bad_response'});
  }
});

test('ambiguous legacy inbox query options cannot clear queued messages',async()=>{
  const {store,relay}=makeRelay(confirmedRoute);
  await login(relay);
  const queued=JSON.stringify([{message_id:901,from_user_id:'fixture-receive-owner',text:'synthetic pending item'}]);
  await store.put('inbox',queued);
  const cases=[
    ['/inbox?mode=unknown&ack=1','invalid_inbox_mode'],
    ['/inbox?mode=unknown&mode=retained&ack=1','invalid_inbox_mode'],
    ['/inbox?ack=1&ack=0','invalid_inbox_ack'],
    ['/inbox?ack=true','invalid_inbox_ack'],
    ['/inbox?ack=1&peek=1','invalid_inbox_query'],
    ['/inbox?mode=retained&ack=1','mixed_inbox_modes'],
  ];
  for(const [path,error] of cases){
    const result=await relay.handle(req(path));
    assert.equal(result.status,400,path);
    assert.deepEqual(await result.json(),{ok:false,error});
    assert.equal(store.map.get('inbox'),queued);
  }
  const safe=await relay.handle(req('/inbox?ack=0'));
  assert.equal(safe.status,200);
  assert.equal((await safe.json()).messages.length,1);
  assert.equal(store.map.get('inbox'),queued);
  const clear=await relay.handle(req('/inbox?ack=1'));
  assert.equal(clear.status,200);
  assert.equal((await clear.json()).messages.length,1);
  assert.deepEqual(JSON.parse(store.map.get('inbox')),[]);
});

test('concurrent retained text retries cannot submit before the original receipt is confirmed', {timeout:6000},async()=>{
  const store=memoryStore();
  const owner='offline-owner', bot='offline-bot';
  await store.put('session',JSON.stringify({bot_token:'fixture-private-token',ilink_user_id:owner,ilink_bot_id:bot}));
  let calls=0, announce, release;
  const started=new Promise(resolve=>{announce=resolve;});
  const withheld=new Promise(resolve=>{release=resolve;});
  const relay=createRelay({store,relayToken:TOKEN,cryptoImpl:webcrypto,fetchImpl:async (url)=>{
    const path=new URL(url).pathname;
    if(path.endsWith('/getupdates'))return Response.json({ret:0,msgs:[{message_id:904,from_user_id:owner,to_user_id:bot,
      message_type:1,context_token:'fixture-private-context',item_list:[{type:1,text_item:{text:'offline pending'}}]}]});
    assert.ok(path.endsWith('/sendmessage'));
    calls++;announce();await withheld;
    return Response.json({ret:0,message_id:811});
  }});
  await relay.handle(req('/poll',{method:'POST'}));
  const snapshot=await (await relay.handle(req('/inbox?mode=retained&projection=redacted'))).json();
  const body={binding:snapshot.binding,id:snapshot.entries[0].id,text:'offline reply'};
  const send=()=>relay.handle(req('/inbox/reply',{method:'POST',body}));
  const first=send();
  try {
    await started;
    const concurrent=await send();
    assert.equal(concurrent.status,409);
    assert.deepEqual(await concurrent.json(),{ok:false,error:'inbox_reply_unknown'});
    assert.equal(calls,1);
  } finally { release(); }
  assert.deepEqual(await (await first).json(),{ok:true,message_id:811});
  assert.deepEqual(await (await send()).json(),{ok:true,message_id:811,previously_confirmed:true});
  assert.equal(calls,1);
});

test('an old regional poll cannot invalidate a newly confirmed cursor reset', {timeout:4500},async()=>{
  const store=memoryStore();
  let region='https://ilinkai.weixin.qq.com', pollCount=0;
  const cursors=[];
  let started, unblock;
  const active=new Promise(resolve=>{started=resolve;});
  const release=new Promise(resolve=>{unblock=resolve;});
  const relay=createRelay({cryptoImpl:webcrypto,store,relayToken:TOKEN,fetchImpl:async(url,opts)=>{
    const path=new URL(url).pathname;
    if(path.endsWith('/get_qrcode_status')) return Response.json({...confirmedRoute.get_qrcode_status,baseurl:region});
    assert.ok(path.endsWith('/getupdates'));
    cursors.push(JSON.parse(opts.body).get_updates_buf);
    if(++pollCount===2){started();await release;return Response.json({ret:-14});}
    return Response.json({ret:0,msgs:[],get_updates_buf:'fixture-poll-cursor-'+pollCount});
  }});
  const poll=()=>relay.handle(req('/poll',{method:'POST',body:{peek:true}}));
  await login(relay);
  assert.equal((await poll()).status,200);
  const prior=poll();
  await active;
  region='https://sz.ilinkai.weixin.qq.com';
  try { await login(relay); } finally { unblock(); }
  const stale=await prior;
  assert.equal(stale.status,409);
  assert.deepEqual(await stale.json(),{ok:false,error:'binding_scope_changed'});
  assert.equal((await poll()).status,200);
  assert.deepEqual(cursors,['','fixture-poll-cursor-1','']);
  assert.equal(store.map.get('cursor'),'fixture-poll-cursor-3');
});
