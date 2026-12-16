// relay-core.mjs — storage-agnostic WeChat iLink relay core.
//
// One implementation, two backends: src/local-relay.mjs (Node, file store)
// and src/worker.js (Cloudflare Worker, KV store) both wrap createRelay().
// That is what makes the dual-backend failover in docs/architecture.md
// possible: identical interface, identical behaviour, different storage.
//
// Store interface (all values are strings):
//   get(key) -> Promise<string|null>
//   put(key, value) -> Promise<void>
//   delete(key) -> Promise<void>
//
// Iron rules implemented here (see docs/):
//   - bot_token never appears in any response or log.
//   - /send only counts as sent when the upstream reply carries
//     message_id; ret:0 alone is a silent drop -> 502 send_not_confirmed.
//   - The getupdates cursor advances only after messages are persisted.
//   - errcode/ret -14 means the session is dead: clear it, report
//     session_expired, never auto-issue a new QR code.

export const VERSION = '1.1.0';
const UPSTREAM = 'https://ilinkai.weixin.qq.com';
const BASE_INFO = {
  channel_version: '3.0.1/wechat-agent-bridge-1.1.0',
  bot_agent: 'WeChatAgentBridge/1.1.0',
};
const INBOX_LIMIT = 200;
const SEEN_LIMIT = 1000;

const KEYS = {
  session: 'session',
  cursor: 'cursor',
  inbox: 'inbox',
  seen: 'seen',
  pollError: 'poll_error',
  contextTokens: 'context_tokens',
  lastOkAt: 'last_ok_at',
};

function json(status, body) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8' },
  });
}
const fail = (status, error, extra = {}) => json(status, { ok: false, error, ...extra });

// Constant-time string comparison (no early exit on mismatch).
function timingSafeEqual(a, b) {
  const x = String(a ?? '');
  const y = String(b ?? '');
  let diff = x.length ^ y.length;
  const len = Math.max(x.length, y.length);
  for (let i = 0; i < len; i++) {
    diff |= (x.charCodeAt(i) || 0) ^ (y.charCodeAt(i) || 0);
  }
  return diff === 0;
}

function randomUin() {
  const buf = new Uint32Array(1);
  crypto.getRandomValues(buf);
  // Spec: base64 of the decimal string of a random uint32.
  return btoa(String(buf[0]));
}

function clientId(now) {
  const rand = typeof crypto.randomUUID === 'function'
    ? crypto.randomUUID()
    : `${now()}-${Math.floor(Math.random() * 1e9)}`;
  return `bridge-${rand}`;
}

// Only ever talk to Tencent's iLink hosts, even if a stored session
// claims a different baseurl.
function upstreamBase(session) {
  const raw = session?.baseurl;
  if (typeof raw === 'string' && raw) {
    try {
      const u = new URL(raw);
      if (u.protocol === 'https:' && (u.hostname === 'weixin.qq.com' || u.hostname.endsWith('.weixin.qq.com'))) {
        return u.origin;
      }
    } catch { /* fall through to default */ }
  }
  return UPSTREAM;
}

export function createRelay({ store, relayToken, fetchImpl = fetch, now = Date.now } = {}) {
  if (!store) throw new Error('createRelay: store is required');
  if (!relayToken) throw new Error('createRelay: relayToken is required');

  async function readJson(key, fallback) {
    const raw = await store.get(key);
    if (raw == null || raw === '') return fallback;
    try { return JSON.parse(raw); } catch { return fallback; }
  }
  const writeJson = (key, value) => store.put(key, JSON.stringify(value));
  const getSession = () => readJson(KEYS.session, null);

  async function upstream(session, path, { method = 'POST', body, auth = true } = {}) {
    const headers = {
      'content-type': 'application/json',
      AuthorizationType: 'ilink_bot_token',
      'X-WECHAT-UIN': randomUin(),
      'iLink-App-Id': 'bot',
      'iLink-App-ClientVersion': '132106',
    };
    if (auth) {
      if (!session?.bot_token) return { error: 'not_logged_in', status: 409 };
      headers.Authorization = `Bearer ${session.bot_token}`;
    }
    let res;
    try {
      res = await fetchImpl(`${upstreamBase(session)}${path}`, {
        method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
      });
    } catch {
      return { error: 'upstream_unreachable', status: 502 };
    }
    let data = null;
    try { data = await res.json(); } catch { /* non-JSON upstream reply */ }
    if (data == null || typeof data !== 'object') {
      return { error: 'upstream_bad_response', status: 502 };
    }
    return { data };
  }

  const isExpired = (d) => d?.ret === -14 || d?.errcode === -14;

  async function expireSession() {
    await store.delete(KEYS.session);
    await store.put(KEYS.pollError, 'session_expired');
  }

  // ---- endpoints -------------------------------------------------------

  async function health() {
    const [session, pollError, lastOkAt] = await Promise.all([
      getSession(),
      store.get(KEYS.pollError),
      store.get(KEYS.lastOkAt),
    ]);
    const botId = session?.ilink_bot_id ? String(session.ilink_bot_id) : '';
    return json(200, {
      ok: true,
      logged_in: Boolean(session?.bot_token),
      bot_tail: botId ? botId.slice(-4) : '',
      poll_error: pollError || null,
      last_ok_at: lastOkAt ? Number(lastOkAt) : null,
      version: VERSION,
    });
  }

  async function loginQr() {
    const { data, error, status } = await upstream(null, '/ilink/bot/get_bot_qrcode?bot_type=3', {
      body: { local_token_list: [] },
      auth: false,
    });
    if (error) return fail(status, error);
    if (data.ret != null && data.ret !== 0) return fail(502, 'upstream_error', { ret: data.ret });
    const { bot_token: _drop, ...safe } = data;
    return json(200, { ok: true, ...safe });
  }

  async function loginStatus(url) {
    const qrcode = url.searchParams.get('qrcode');
    if (!qrcode) return fail(400, 'missing_qrcode');
    const params = new URLSearchParams({ qrcode });
    const verifyCode = url.searchParams.get('verify_code');
    if (verifyCode) params.set('verify_code', verifyCode);
    const { data, error, status } = await upstream(
      null, `/ilink/bot/get_qrcode_status?${params}`, { method: 'GET', auth: false },
    );
    if (error) return fail(status, error);
    const state = String(data.status ?? '').toLowerCase();
    if (state === 'confirmed') {
      if (!data.bot_token) return fail(502, 'confirmed_without_token');
      // Persist immediately: "confirmed" is transient upstream.
      await writeJson(KEYS.session, {
        bot_token: data.bot_token,
        ilink_bot_id: data.ilink_bot_id ?? '',
        baseurl: data.baseurl ?? '',
        ilink_user_id: data.ilink_user_id ?? '',
      });
      await store.delete(KEYS.pollError);
      const botId = String(data.ilink_bot_id ?? '');
      return json(200, {
        ok: true,
        status: state,
        logged_in: true,
        bot_tail: botId ? botId.slice(-4) : '',
        ilink_bot_id: data.ilink_bot_id ?? '',
        ilink_user_id: data.ilink_user_id ?? '',
      });
    }
    return json(200, { ok: true, status: state || 'unknown', logged_in: false });
  }

  function normalizeMsg(m) {
    const itemList = Array.isArray(m?.item_list) ? m.item_list : [];
    const text = itemList
      .filter((it) => it?.type === 1 && typeof it?.text_item?.text === 'string')
      .map((it) => it.text_item.text)
      .join('');
    return {
      message_id: m?.message_id ?? null,
      from_user_id: m?.from_user_id ?? '',
      to_user_id: m?.to_user_id ?? '',
      context_token: m?.context_token ?? '',
      create_time_ms: m?.create_time_ms ?? null,
      item_list: itemList,
      text,
    };
  }

  async function poll() {
    const session = await getSession();
    if (!session?.bot_token) return fail(409, 'not_logged_in');
    const cursor = (await store.get(KEYS.cursor)) || '';
    const { data, error, status } = await upstream(session, '/ilink/bot/getupdates', {
      body: { get_updates_buf: cursor, base_info: BASE_INFO },
    });
    if (error) return fail(status, error);
    if (isExpired(data)) {
      await expireSession();
      return fail(401, 'session_expired');
    }
    if (data.ret != null && data.ret !== 0) {
      await store.put(KEYS.pollError, `upstream_ret_${data.ret}`);
      return fail(502, 'upstream_error', { ret: data.ret });
    }

    const msgs = (Array.isArray(data.msgs) ? data.msgs : []).map(normalizeMsg);
    const [inbox, seen] = await Promise.all([
      readJson(KEYS.inbox, []),
      readJson(KEYS.seen, []),
    ]);
    const seenSet = new Set(seen);
    const fresh = [];
    for (const m of msgs) {
      const key = `${m.message_id}:${m.from_user_id}`;
      if (m.message_id != null && seenSet.has(key)) continue;
      fresh.push(m);
      if (m.message_id != null) seenSet.add(key);
    }

    // Backpressure: never drop messages silently. If the inbox cannot
    // hold this batch, refuse and leave the cursor where it is so the
    // same batch is offered again after the consumer acks.
    if (inbox.length + fresh.length > INBOX_LIMIT) {
      await store.put(KEYS.pollError, 'inbox_full');
      return fail(507, 'inbox_full', { inbox_size: inbox.length });
    }

    // Cache each sender's latest context_token for /push (proactive
    // messages need a recent token; there is no way to mint one).
    const ctxCache = await readJson(KEYS.contextTokens, {});
    let ctxChanged = false;
    for (const m of msgs) {
      if (m.from_user_id && m.context_token && ctxCache[m.from_user_id]?.token !== m.context_token) {
        ctxCache[m.from_user_id] = { token: m.context_token, at: now() };
        ctxChanged = true;
      }
    }
    if (ctxChanged) await writeJson(KEYS.contextTokens, ctxCache);

    // Persist messages first, advance the cursor last.
    if (fresh.length) await writeJson(KEYS.inbox, [...inbox, ...fresh]);
    const nextSeen = [...seenSet].slice(-SEEN_LIMIT);
    if (nextSeen.length !== seen.length || fresh.length) await writeJson(KEYS.seen, nextSeen);
    if (typeof data.get_updates_buf === 'string' && data.get_updates_buf !== cursor) {
      await store.put(KEYS.cursor, data.get_updates_buf);
    }
    await store.delete(KEYS.pollError);
    await store.put(KEYS.lastOkAt, String(now()));
    return json(200, {
      ok: true,
      received: fresh.length,
      total: msgs.length,
      inbox_size: inbox.length + fresh.length,
    });
  }

  async function inbox(url) {
    const messages = await readJson(KEYS.inbox, []);
    if (url.searchParams.get('ack') === '1') {
      // Capture first, clear second: ack means "I have them now".
      await writeJson(KEYS.inbox, []);
    }
    return json(200, { ok: true, messages });
  }

  async function sendMessage(session, { toUserId, text, image, imageItem, contextToken }) {
    const itemList = [];
    if (typeof text === 'string' && text) {
      itemList.push({ type: 1, text_item: { text } });
    }
    const img = imageItem ?? (image ? { media: image } : null);
    if (img) itemList.push({ type: 2, image_item: img });
    if (!itemList.length) return fail(400, 'nothing_to_send');

    const cid = clientId(now);
    const { data, error, status } = await upstream(session, '/ilink/bot/sendmessage', {
      body: {
        msg: {
          from_user_id: '',
          to_user_id: toUserId,
          client_id: cid,
          message_type: 2,
          message_state: 2,
          context_token: contextToken ?? '',
          item_list: itemList,
        },
        base_info: BASE_INFO,
      },
    });
    if (error) return fail(status, error);
    if (isExpired(data)) {
      await expireSession();
      return fail(401, 'session_expired');
    }
    if (data.ret != null && data.ret !== 0) {
      return fail(502, 'upstream_error', { ret: data.ret });
    }
    // Iron rule: no message_id means it did not go out, whatever ret says.
    if (!data.message_id) return fail(502, 'send_not_confirmed');
    return json(200, { ok: true, message_id: data.message_id, client_id: cid });
  }

  async function send(body) {
    const session = await getSession();
    if (!session?.bot_token) return fail(409, 'not_logged_in');
    if (!body?.to_user_id || typeof body.to_user_id !== 'string') {
      return fail(400, 'missing_to_user_id');
    }
    return sendMessage(session, {
      toUserId: body.to_user_id,
      text: body.text,
      image: body.image,
      imageItem: body.image_item,
      contextToken: body.context_token ?? '',
    });
  }

  // Proactive push: no inbound message to reply to, so reuse the most
  // recent context_token cached from that user's last message.
  async function push(body) {
    const session = await getSession();
    if (!session?.bot_token) return fail(409, 'not_logged_in');
    const toUserId = body?.to_user_id || session.ilink_user_id || '';
    if (!toUserId) return fail(400, 'missing_to_user_id');
    const ctxCache = await readJson(KEYS.contextTokens, {});
    const cached = ctxCache[toUserId];
    if (!cached?.token) return fail(409, 'no_context_token');
    return sendMessage(session, {
      toUserId,
      text: body.text,
      image: body.image,
      imageItem: body.image_item,
      contextToken: cached.token,
    });
  }

  async function whoami() {
    const session = await getSession();
    const botId = session?.ilink_bot_id ? String(session.ilink_bot_id) : '';
    return json(200, {
      ok: true,
      logged_in: Boolean(session?.bot_token),
      bot_tail: botId ? botId.slice(-4) : '',
      owner_user_id: session?.ilink_user_id ?? '',
    });
  }

  async function mediaUploadUrl(body) {
    const session = await getSession();
    if (!session?.bot_token) return fail(409, 'not_logged_in');
    const { base_info: _ignored, ...fields } = body ?? {};
    const { data, error, status } = await upstream(session, '/ilink/bot/getuploadurl', {
      body: { ...fields, base_info: BASE_INFO },
    });
    if (error) return fail(status, error);
    if (isExpired(data)) {
      await expireSession();
      return fail(401, 'session_expired');
    }
    if (data.ret != null && data.ret !== 0) {
      return fail(502, 'upstream_error', { ret: data.ret });
    }
    return json(200, {
      ok: true,
      upload_param: data.upload_param ?? null,
      upload_full_url: data.upload_full_url ?? null,
    });
  }

  async function logout() {
    await Promise.all([
      store.delete(KEYS.session),
      store.delete(KEYS.cursor),
      store.delete(KEYS.inbox),
      store.delete(KEYS.pollError),
      store.delete(KEYS.contextTokens),
    ]);
    return json(200, { ok: true, logged_in: false });
  }

  // ---- router ----------------------------------------------------------

  async function handle(request) {
    const url = new URL(request.url);
    const method = (request.method || 'GET').toUpperCase();
    const path = url.pathname.replace(/\/+$/, '') || '/';

    if (method === 'GET' && path === '/health') return health();

    const auth = request.headers.get('authorization') || '';
    const presented = auth.startsWith('Bearer ') ? auth.slice(7) : '';
    if (!timingSafeEqual(presented, relayToken)) return fail(401, 'unauthorized');

    let body = {};
    if (method === 'POST') {
      try { body = (await request.json()) ?? {}; } catch { body = {}; }
    }

    try {
      if (method === 'POST' && path === '/login/qr') return await loginQr();
      if (method === 'GET' && path === '/login/status') return await loginStatus(url);
      if (method === 'POST' && path === '/poll') return await poll();
      if (method === 'GET' && path === '/inbox') return await inbox(url);
      if (method === 'POST' && path === '/media/upload_url') return await mediaUploadUrl(body);
      if (method === 'POST' && path === '/send') return await send(body);
      if (method === 'POST' && path === '/push') return await push(body);
      if (method === 'GET' && path === '/whoami') return await whoami();
      if (method === 'POST' && path === '/logout') return await logout();
    } catch {
      return fail(500, 'internal_error');
    }
    return fail(404, 'not_found');
  }

  return { handle };
}
