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
//   - /send and /push only count as sent when the upstream reply carries
//     message_id; ret:0 alone is a silent drop -> 502 send_not_confirmed.
//   - The getupdates cursor advances only after messages are persisted.
//   - errcode/ret -14 means the session is dead: clear it, report
//     session_expired, never auto-issue a new QR code.
//   - Voice sending is strictly forbidden (400 voice_not_supported).

export const VERSION = '1.5.0';
const UPSTREAM = 'https://ilinkai.weixin.qq.com';
const BASE_INFO = {
  channel_version: '3.0.1/wechat-agent-bridge-1.5.0',
  bot_agent: 'WeChatAgentBridge/1.5.0',
};
const INBOX_LIMIT = 200;
const SEEN_LIMIT = 1000;
export const MAX_MEDIA_ATTACHMENTS = 4;
const TYPING_TICKET_TTL_MS = 9 * 60 * 1000; // 9 minutes
const DEFAULT_RPC_TIMEOUT_MS = 15_000;
const DEFAULT_POLL_TIMEOUT_MS = 45_000;
const MIN_POLL_TIMEOUT_MS = 5_000;
const MAX_POLL_TIMEOUT_MS = 90_000;
const MIN_PEEK_TIMEOUT_MS = 200;
const MAX_PEEK_TIMEOUT_MS = 5_000;

const KEYS = {
  session: 'session',
  cursor: 'cursor',
  inbox: 'inbox',
  seen: 'seen',
  pollError: 'poll_error',
  contextTokens: 'context_tokens',
  typingTickets: 'typing_tickets',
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
  let val;
  if (globalThis.crypto?.getRandomValues) {
    const buf = new Uint32Array(1);
    globalThis.crypto.getRandomValues(buf);
    val = buf[0];
  } else {
    val = Math.floor(Math.random() * 0x100000000) >>> 0;
  }
  // Spec: base64 of the decimal string of a random uint32.
  return btoa(String(val));
}

function clientId(now) {
  const rand = typeof globalThis.crypto?.randomUUID === 'function'
    ? globalThis.crypto.randomUUID()
    : `${now()}-${Math.floor(Math.random() * 1e9)}`;
  return `bridge-${rand}`;
}

function isAllowedWeixinHost(host) {
  if (typeof host !== 'string' || !host) return false;
  const trimmed = host.trim().toLowerCase();
  if (!/^[a-z0-9.-]+(?::\d{1,5})?$/.test(trimmed)) return false;
  try {
    const u = new URL(`https://${trimmed}`);
    return u.protocol === 'https:' && (u.hostname === 'weixin.qq.com' || u.hostname.endsWith('.weixin.qq.com'));
  } catch {
    return false;
  }
}

// Only ever talk to Tencent's iLink hosts, even if a stored session
// claims a different baseurl. Also normalizes bare *.weixin.qq.com hostnames.
function upstreamBase(session, baseUrlOverride = '') {
  const candidates = [baseUrlOverride, session?.baseurl];
  for (const raw of candidates) {
    if (typeof raw !== 'string' || !raw.trim()) continue;
    const trimmed = raw.trim();
    const withScheme = trimmed.includes('://') ? trimmed : `https://${trimmed}`;
    try {
      const u = new URL(withScheme);
      if (u.protocol === 'https:' && (u.hostname === 'weixin.qq.com' || u.hostname.endsWith('.weixin.qq.com'))) {
        return u.origin;
      }
    } catch { /* fall through */ }
  }
  return UPSTREAM;
}

function summarizeMedia(itemList) {
  const out = [];
  for (const it of itemList) {
    if (!it || typeof it !== 'object') continue;
    if (it.type === 2 && it.image_item) {
      out.push({ type: 2, kind: 'image', size: it.image_item.mid_size ?? null });
    } else if (it.type === 3 && it.voice_item) {
      out.push({
        type: 3,
        kind: 'voice',
        playtime: it.voice_item.playtime ?? null,
      });
    } else if (it.type === 4 && it.file_item) {
      out.push({
        type: 4,
        kind: 'file',
        file_name: it.file_item.file_name ?? '',
        size: it.file_item.len ? Number(it.file_item.len) : null,
      });
    } else if (it.type === 5 && it.video_item) {
      out.push({
        type: 5,
        kind: 'video',
        size: it.video_item.video_size ?? null,
        play_length: it.video_item.play_length ?? null,
      });
    }
  }
  return out;
}

export function createRelay({
  store,
  relayToken,
  fetchImpl = fetch,
  now = Date.now,
  rpcTimeoutMs = DEFAULT_RPC_TIMEOUT_MS,
  pollTimeoutMs = DEFAULT_POLL_TIMEOUT_MS,
} = {}) {
  if (!store) throw new Error('createRelay: store is required');
  if (!relayToken) throw new Error('createRelay: relayToken is required');

  // Serialize state-mutating operations (poll commit, inbox ack, logout, session
  // expiry) so concurrent calls cannot interleave and silently drop messages.
  let stateQueue = Promise.resolve();
  function withStateLock(fn) {
    const next = stateQueue.then(fn, fn);
    stateQueue = next.catch(() => {});
    return next;
  }

  // Serialize upstream getupdates long-polls so two concurrent /poll calls
  // cannot fetch the same cursor and rewind KEYS.cursor backwards.
  let pollQueue = Promise.resolve();
  function withPollLock(fn) {
    const next = pollQueue.then(fn, fn);
    pollQueue = next.catch(() => {});
    return next;
  }

  let dynamicPollTimeoutMs = pollTimeoutMs;

  async function readJson(key, fallback) {
    const raw = await store.get(key);
    if (raw == null || raw === '') return fallback;
    try { return JSON.parse(raw); } catch { return fallback; }
  }
  const writeJson = (key, value) => store.put(key, JSON.stringify(value));
  const getSession = () => readJson(KEYS.session, null);
  const scopeId = /^[a-f0-9]{64}$/;
  // Authenticate an opaque identity for this exact login; no credential or raw chat ID leaves the relay.
  const scopeKey = globalThis.crypto.subtle.importKey(
    'raw', new TextEncoder().encode(relayToken), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign'],
  );
  async function scopeSign(...parts) {
    const signed = await globalThis.crypto.subtle.sign('HMAC', await scopeKey, new TextEncoder().encode(JSON.stringify(parts)));
    return Array.from(new Uint8Array(signed), b => b.toString(16).padStart(2,'0')).join('');
  }
  async function currentFileBinding(session) {
    if (!session?.bot_token || !session.ilink_bot_id || !session.ilink_user_id) return '';
    return scopeSign('file-binding', session.ilink_bot_id, session.ilink_user_id, session.bot_token);
  }
  async function directFileScope(raw, session, binding) {
    if (!binding || Number(raw?.message_type) === 2 || typeof raw?.from_user_id !== 'string' || !raw.from_user_id
        || typeof raw.context_token !== 'string' || !raw.context_token.trim()
        || raw.from_user_id === session.ilink_bot_id || raw.to_user_id !== session.ilink_bot_id
        || raw.group_id || (raw.session_id != null && typeof raw.session_id !== 'string')) return null;
    return { binding, conversation: await scopeSign('direct-file-conversation', binding, raw.from_user_id, raw.session_id ?? '') };
  }
  async function acceptFileScope(session, target, supplied) {
    if (!scopeId.test(supplied?.binding || '') || !scopeId.test(supplied?.conversation || '') || typeof target !== 'string' || !target) {
      return { error: fail(409, 'file_context_unverified') };
    }
    const binding = await currentFileBinding(session);
    if (!binding || supplied.binding !== binding) return { error: fail(409, 'binding_scope_changed') };
    const cache = await readJson(KEYS.contextTokens, {});
    const entry = cache[target];
    if (!entry?.token || entry.filePushScope?.binding !== binding || entry.filePushScope?.conversation !== supplied.conversation) {
      return { error: fail(409, 'file_context_unverified') };
    }
    // Never make a request with the replacement session after a concurrent rebind.
    if ((await getSession())?.bot_token !== session.bot_token) return { error: fail(409, 'binding_scope_changed') };
    return { token: entry.token };
  }

  async function upstream(session, path, {
    method = 'POST',
    body,
    auth = true,
    baseUrlOverride = '',
    timeoutMs = rpcTimeoutMs,
  } = {}) {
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
    const ctrl = timeoutMs > 0 ? new AbortController() : null;
    const timer = ctrl ? setTimeout(() => ctrl.abort(), timeoutMs) : null;
    let res;
    try {
      res = await fetchImpl(`${upstreamBase(session, baseUrlOverride)}${path}`, {
        method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
        ...(ctrl ? { signal: ctrl.signal } : {}),
      });
    } catch (e) {
      if (e?.name === 'AbortError') return { error: 'upstream_timeout', status: 504 };
      return { error: 'upstream_unreachable', status: 502 };
    } finally {
      if (timer) clearTimeout(timer);
    }
    let data = null;
    try { data = await res.json(); } catch { /* non-JSON upstream reply */ }
    if (data == null || typeof data !== 'object') {
      return { error: 'upstream_bad_response', status: 502 };
    }
    return { data };
  }

  const isExpired = (d) => d?.ret === -14 || d?.errcode === -14;
  const upstreamErrorCode = (d) => {
    if (d?.ret != null && d.ret !== 0) return d.ret;
    if (d?.errcode != null && d.errcode !== 0) return d.errcode;
    return 0;
  };

  // CAS-protected session expiry: only clears session if the currently stored
  // bot_token still matches the token that triggered -14, preventing a slow
  // in-flight request on an old token from wiping a freshly scanned login.
  async function expireSession(expectedBotToken = null) {
    return withStateLock(async () => {
      if (expectedBotToken) {
        const cur = await getSession();
        if (cur?.bot_token && cur.bot_token !== expectedBotToken) {
          return false;
        }
      }
      await store.delete(KEYS.session);
      await store.put(KEYS.pollError, 'session_expired');
      return true;
    });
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
    const errCode = upstreamErrorCode(data);
    if (errCode !== 0) return fail(502, 'upstream_error', { ret: errCode });
    const { bot_token: _drop, ...safe } = data;
    return json(200, { ok: true, ...safe });
  }

  async function loginStatus(url) {
    const qrcode = url.searchParams.get('qrcode');
    if (!qrcode) return fail(400, 'missing_qrcode');
    const redirectHost = url.searchParams.get('redirect_host') || '';
    if (redirectHost && !isAllowedWeixinHost(redirectHost)) {
      return fail(400, 'invalid_redirect_host');
    }
    const params = new URLSearchParams({ qrcode });
    const verifyCode = url.searchParams.get('verify_code');
    if (verifyCode) params.set('verify_code', verifyCode);
    const { data, error, status } = await upstream(
      null,
      `/ilink/bot/get_qrcode_status?${params}`,
      {
        method: 'GET',
        auth: false,
        baseUrlOverride: redirectHost ? `https://${redirectHost}` : '',
      },
    );
    if (error) return fail(status, error);
    const errCode = upstreamErrorCode(data);
    if (errCode !== 0) return fail(502, 'upstream_error', { ret: errCode });
    const state = String(data.status ?? '').toLowerCase();
    if (state === 'confirmed') {
      if (!data.bot_token) return fail(502, 'confirmed_without_token');
      // Persist immediately: "confirmed" is transient upstream.
      await writeJson(KEYS.session, {
        bot_token: data.bot_token,
        ilink_bot_id: data.ilink_bot_id ?? '',
        baseurl: data.baseurl ?? (redirectHost ? `https://${redirectHost}` : ''),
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
    if (state === 'scaned_but_redirect') {
      const nextHost = typeof data.redirect_host === 'string' && isAllowedWeixinHost(data.redirect_host)
        ? data.redirect_host.trim()
        : '';
      return json(200, {
        ok: true,
        status: state,
        logged_in: false,
        redirect_host: nextHost,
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
    const voiceText = itemList
      .filter((it) => it?.type === 3 && typeof it?.voice_item?.text === 'string')
      .map((it) => it.voice_item.text)
      .join('')
      .trim();
    const inlineRef = m?.ref_msg ?? itemList.find((it) => it?.ref_msg)?.ref_msg ?? null;
    const out = {
      message_id: m?.message_id ?? null,
      from_user_id: m?.from_user_id ?? '',
      to_user_id: m?.to_user_id ?? '',
      context_token: m?.context_token ?? '',
      create_time_ms: m?.create_time_ms ?? null,
      ...(m?.message_type != null ? { message_type: m.message_type } : {}),
      item_list: itemList,
      media: summarizeMedia(itemList),
      text,
    };
    if (voiceText) out.voice_text = voiceText;
    if (inlineRef != null) out.ref_msg = inlineRef;
    if (m?.quote_msg_id != null) out.quote_msg_id = m.quote_msg_id;
    return out;
  }

  async function poll(body = {}) {
    return withPollLock(async () => {
      const session = await getSession();
      if (!session?.bot_token) return fail(409, 'not_logged_in');
      const cursor = (await store.get(KEYS.cursor)) || '';
      const isPeek = Boolean(body?.peek);
      const requestedTimeout = Number(body?.timeout_ms);
      const effectiveTimeoutMs = isPeek
        ? Math.min(MAX_PEEK_TIMEOUT_MS, Math.max(MIN_PEEK_TIMEOUT_MS, Number.isFinite(requestedTimeout) ? requestedTimeout : 1000))
        : (Number.isFinite(requestedTimeout) && requestedTimeout > 0
          ? Math.min(MAX_POLL_TIMEOUT_MS, Math.max(MIN_POLL_TIMEOUT_MS, requestedTimeout))
          : dynamicPollTimeoutMs);

      const { data, error, status } = await upstream(session, '/ilink/bot/getupdates', {
        body: { get_updates_buf: cursor, base_info: BASE_INFO },
        timeoutMs: effectiveTimeoutMs,
      });
      if (error) {
        // Per iLink / openclaw-weixin long-poll convention: a client-side timeout
        // on getupdates with no new messages is an idle poll, not a fatal error.
        if (error === 'upstream_timeout') {
          const curInbox = await readJson(KEYS.inbox, []);
          return json(200, {
            ok: true,
            received: 0,
            total: 0,
            inbox_size: curInbox.length,
            timed_out: true,
          });
        }
        return fail(status, error);
      }
      if (isExpired(data)) {
        await expireSession(session.bot_token);
        return fail(401, 'session_expired');
      }
      const errCode = upstreamErrorCode(data);
      if (errCode !== 0) {
        await store.put(KEYS.pollError, `upstream_ret_${errCode}`);
        return fail(502, 'upstream_error', { ret: errCode });
      }

      if (Number.isFinite(data.longpolling_timeout_ms) && data.longpolling_timeout_ms > 0) {
        // Honor server-suggested long-polling timeout plus 10s grace margin.
        dynamicPollTimeoutMs = Math.min(
          MAX_POLL_TIMEOUT_MS,
          Math.max(MIN_POLL_TIMEOUT_MS, Number(data.longpolling_timeout_ms) + 10_000),
        );
      }

      // Filter out bot self-echoes (message_type === 2 or from_user_id === bot id)
      // while still advancing the sync cursor cleanly.
      const botId = session.ilink_bot_id ? String(session.ilink_bot_id) : '';
      const rawMsgs = (Array.isArray(data.msgs) ? data.msgs : []).map(normalizeMsg);
      const msgs = rawMsgs.filter((m) => {
        if (Number(m.message_type) === 2) return false;
        if (botId && m.from_user_id === botId) return false;
        return true;
      });

      const binding = await currentFileBinding(session);
      for (const [index, raw] of (Array.isArray(data.msgs) ? data.msgs : []).entries()) {
        const direct = await directFileScope(raw, session, binding);
        if (direct) rawMsgs[index].file_push_scope = direct;
      }
      return withStateLock(async () => {
        if ((await getSession())?.bot_token !== session.bot_token) return fail(409, 'binding_scope_changed');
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
        for (const m of fresh) {
          if (!m.from_user_id || !m.context_token) continue;
          const prior = ctxCache[m.from_user_id];
          if (prior?.token !== m.context_token || prior?.filePushScope?.binding !== m.file_push_scope?.binding
              || prior?.filePushScope?.conversation !== m.file_push_scope?.conversation) {
            ctxCache[m.from_user_id] = { token: m.context_token, at: now(), filePushScope: m.file_push_scope };
            ctxChanged = true;
          }
        }
        if (ctxChanged) await writeJson(KEYS.contextTokens, ctxCache);

        // Persist messages first, advance the cursor last (and never overwrite a
        // non-empty cursor with an empty string from an idle long-poll response,
        // nor clobber a cursor updated concurrently).
        if (fresh.length) await writeJson(KEYS.inbox, [...inbox, ...fresh]);
        const nextSeen = [...seenSet].slice(-SEEN_LIMIT);
        if (nextSeen.length !== seen.length || fresh.length) await writeJson(KEYS.seen, nextSeen);
        const currentCursor = (await store.get(KEYS.cursor)) || '';
        if (
          typeof data.get_updates_buf === 'string'
          && data.get_updates_buf.length > 0
          && data.get_updates_buf !== cursor
          && currentCursor === cursor
        ) {
          await store.put(KEYS.cursor, data.get_updates_buf);
        }
        await store.delete(KEYS.pollError);
        await store.put(KEYS.lastOkAt, String(now()));
        return json(200, {
          ok: true,
          received: fresh.length,
          total: msgs.length,
          inbox_size: inbox.length + fresh.length,
          ...(Number.isFinite(data.longpolling_timeout_ms) && data.longpolling_timeout_ms > 0
            ? { longpolling_timeout_ms: Number(data.longpolling_timeout_ms) }
            : {}),
        });
      });
    });
  }

  async function inbox(url) {
    return withStateLock(async () => {
      const messages = await readJson(KEYS.inbox, []);
      if (url.searchParams.get('ack') === '1') {
        // Capture first, clear second: ack means "I have them now".
        await writeJson(KEYS.inbox, []);
      }
      return json(200, { ok: true, messages });
    });
  }

  function buildOutboundItemList(payload) {
    if (payload.voice || payload.voiceItem) {
      return { error: 'voice_not_supported' };
    }
    const itemList = [];
    if (typeof payload.text === 'string' && payload.text) {
      itemList.push({ type: 1, text_item: { text: payload.text } });
    }
    const img = payload.imageItem ?? (payload.image ? { media: payload.image } : null);
    if (img) itemList.push({ type: 2, image_item: img });

    const file = payload.fileItem ?? (payload.file ? { media: payload.file } : null);
    if (file) itemList.push({ type: 4, file_item: file });

    const video = payload.videoItem ?? (payload.video ? { media: payload.video } : null);
    if (video) itemList.push({ type: 5, video_item: video });

    const extraItems = Array.isArray(payload.items)
      ? payload.items
      : (Array.isArray(payload.itemList) ? payload.itemList : []);
    for (const it of extraItems) {
      if (!it || typeof it !== 'object') continue;
      if (Number(it.type) === 3 || it.voice_item != null) {
        return { error: 'voice_not_supported' };
      }
      itemList.push(it);
    }

    if (!itemList.length) return { error: 'nothing_to_send' };

    const mediaCount = itemList.filter((it) => it.type === 2 || it.type === 4 || it.type === 5).length;
    if (mediaCount > MAX_MEDIA_ATTACHMENTS) {
      return { error: 'too_many_attachments' };
    }
    return { itemList };
  }

  async function sendMessage(session, payload) {
    const built = buildOutboundItemList(payload);
    if (built.error) return fail(400, built.error);

    const cid = clientId(now);
    const { data, error, status } = await upstream(session, '/ilink/bot/sendmessage', {
      body: {
        msg: {
          from_user_id: '',
          to_user_id: payload.toUserId,
          client_id: cid,
          message_type: 2,
          message_state: 2,
          context_token: payload.contextToken ?? '',
          item_list: built.itemList,
        },
        base_info: BASE_INFO,
      },
    });
    if (error) return fail(status, error);
    if (isExpired(data)) {
      await expireSession(session.bot_token);
      return fail(401, 'session_expired');
    }
    const errCode = upstreamErrorCode(data);
    if (errCode !== 0) {
      return fail(502, 'upstream_error', { ret: errCode });
    }
    // Iron rule: no message_id means it did not go out, whatever ret says.
    if (data.message_id == null || String(data.message_id).trim() === '') {
      return fail(502, 'send_not_confirmed');
    }
    return json(200, { ok: true, message_id: data.message_id, client_id: cid });
  }

  async function send(body) {
    const session = await getSession();
    if (!session?.bot_token) return fail(409, 'not_logged_in');
    if (!body?.to_user_id || typeof body.to_user_id !== 'string' || !body.to_user_id.trim()) {
      return fail(400, 'missing_to_user_id');
    }
    return sendMessage(session, {
      toUserId: body.to_user_id,
      text: body.text,
      image: body.image,
      imageItem: body.image_item,
      file: body.file,
      fileItem: body.file_item,
      video: body.video,
      videoItem: body.video_item,
      voice: body.voice,
      voiceItem: body.voice_item,
      items: body.items,
      itemList: body.item_list,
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
    let contextToken;
    if (body?.file_push_scope != null) {
      const scoped = await acceptFileScope(session, toUserId, body.file_push_scope);
      if (scoped.error) return scoped.error;
      contextToken = scoped.token;
    } else {
      const ctxCache = await readJson(KEYS.contextTokens, {});
      contextToken = ctxCache[toUserId]?.token;
      if (!contextToken) return fail(409, 'no_context_token');
    }
    return sendMessage(session, {
      toUserId,
      text: body.text,
      image: body.image,
      imageItem: body.image_item,
      file: body.file,
      fileItem: body.file_item,
      video: body.video,
      videoItem: body.video_item,
      voice: body.voice,
      voiceItem: body.voice_item,
      items: body.items,
      itemList: body.item_list,
      contextToken,
    });
  }

  async function typing(body, typingStatus) {
    const session = await getSession();
    if (!session?.bot_token) return fail(409, 'not_logged_in');
    const toUserId = body?.to_user_id || '';
    if (!toUserId || typeof toUserId !== 'string') return fail(400, 'missing_to_user_id');

    const tickets = await readJson(KEYS.typingTickets, {});
    let ticket = tickets[toUserId]?.ticket || '';
    const fetchedAt = tickets[toUserId]?.at || 0;
    if (!ticket || now() - fetchedAt > TYPING_TICKET_TTL_MS) {
      const cfg = await upstream(session, '/ilink/bot/getconfig', {
        body: {
          ilink_user_id: toUserId,
          context_token: body?.context_token ?? '',
          base_info: BASE_INFO,
        },
      });
      if (cfg.error) return fail(cfg.status, cfg.error);
      if (isExpired(cfg.data)) {
        await expireSession(session.bot_token);
        return fail(401, 'session_expired');
      }
      const cfgErr = upstreamErrorCode(cfg.data);
      if (cfgErr !== 0) return fail(502, 'upstream_error', { ret: cfgErr });
      ticket = cfg.data?.typing_ticket || '';
      if (!ticket) return fail(502, 'no_typing_ticket');
      tickets[toUserId] = { ticket, at: now() };
      await writeJson(KEYS.typingTickets, tickets);
    }

    const res = await upstream(session, '/ilink/bot/sendtyping', {
      body: {
        ilink_user_id: toUserId,
        typing_ticket: ticket,
        status: typingStatus,
        base_info: BASE_INFO,
      },
    });
    if (res.error) return fail(res.status, res.error);
    if (isExpired(res.data)) {
      await expireSession(session.bot_token);
      return fail(401, 'session_expired');
    }
    const resErr = upstreamErrorCode(res.data);
    if (resErr !== 0) {
      // Evict stale ticket on upstream error so next typing call refreshes immediately.
      if (tickets[toUserId]) {
        delete tickets[toUserId];
        await writeJson(KEYS.typingTickets, tickets);
      }
      return fail(502, 'upstream_error', { ret: resErr });
    }
    return json(200, { ok: true, status: typingStatus });
  }

  async function whoami() {
    const [session, ctxCache] = await Promise.all([
      getSession(),
      readJson(KEYS.contextTokens, {}),
    ]);
    const botId = session?.ilink_bot_id ? String(session.ilink_bot_id) : '';
    const ownerId = session?.ilink_user_id ?? '';
    const ownerCtx = ownerId ? ctxCache[ownerId] : null;
    return json(200, {
      ok: true,
      logged_in: Boolean(session?.bot_token),
      bot_tail: botId ? botId.slice(-4) : '',
      owner_user_id: ownerId,
      file_push_binding: await currentFileBinding(session),
      has_owner_context_token: Boolean(ownerCtx?.token),
      owner_context_token_age_ms: ownerCtx?.at ? Math.max(0, now() - ownerCtx.at) : null,
    });
  }

  async function mediaUploadUrl(body) {
    const session = await getSession();
    if (!session?.bot_token) return fail(409, 'not_logged_in');
    if (body?.file_push_scope != null) {
      const scoped = await acceptFileScope(session, body.to_user_id, body.file_push_scope);
      if (scoped.error) return scoped.error;
    }
    const mediaType = Number(body?.media_type);
    if (mediaType === 4) {
      return fail(400, 'voice_not_supported');
    }
    if (body?.media_type !== undefined && ![1, 2, 3].includes(mediaType)) {
      return fail(400, 'invalid_media_type');
    }
    const { base_info: _ignored, ...fields } = body ?? {};
    const { data, error, status } = await upstream(session, '/ilink/bot/getuploadurl', {
      body: { ...fields, base_info: BASE_INFO },
    });
    if (error) return fail(status, error);
    if (isExpired(data)) {
      await expireSession(session.bot_token);
      return fail(401, 'session_expired');
    }
    const errCode = upstreamErrorCode(data);
    if (errCode !== 0) {
      return fail(502, 'upstream_error', { ret: errCode });
    }
    return json(200, {
      ok: true,
      upload_param: data.upload_param ?? null,
      upload_full_url: data.upload_full_url ?? null,
      thumb_upload_param: data.thumb_upload_param ?? null,
    });
  }

  async function logout() {
    return withStateLock(async () => {
      await Promise.all([
        store.delete(KEYS.session),
        store.delete(KEYS.cursor),
        store.delete(KEYS.inbox),
        store.delete(KEYS.pollError),
        store.delete(KEYS.contextTokens),
        store.delete(KEYS.typingTickets),
      ]);
      return json(200, { ok: true, logged_in: false });
    });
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
      if (method === 'POST' && path === '/poll') return await poll(body);
      if (method === 'GET' && path === '/inbox') return await inbox(url);
      if (method === 'POST' && path === '/media/upload_url') return await mediaUploadUrl(body);
      if (method === 'POST' && path === '/send') return await send(body);
      if (method === 'POST' && path === '/push') return await push(body);
      if (method === 'POST' && path === '/typing/start') return await typing(body, 1);
      if (method === 'POST' && path === '/typing/stop') return await typing(body, 2);
      if (method === 'GET' && path === '/whoami') return await whoami();
      if (method === 'POST' && path === '/logout') return await logout();
    } catch {
      return fail(500, 'internal_error');
    }
    return fail(404, 'not_found');
  }

  return { handle };
}
