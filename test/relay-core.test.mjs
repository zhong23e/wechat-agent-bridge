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
  const relay = createRelay({ store, relayToken: TOKEN, fetchImpl: mockFetch(routes, calls), now: () => 1700000000000 });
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
