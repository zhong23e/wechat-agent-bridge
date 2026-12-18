import { webcrypto } from 'node:crypto';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync, rmSync, realpathSync, existsSync, mkdtempSync, readFileSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { createRelay } from '../src/relay-core.mjs';
import { PendingSendersStore, ProcessedStore, SessionAlertTracker, processBatch } from '../scripts/bridge.mjs';
import {
  approvePendingSender,
  ensureRelayToken,
  parseEnvFile,
  pollLoginUntilConfirmed,
  runPreflight,
  waitForOwnerFirstMessage,
  writeBridgeEnv,
} from '../scripts/setup.mjs';

const TOKEN = 'test-relay-token';

function memoryStore(overrides = {}) {
  const map = new Map();
  return {
    map,
    get: async (k) => (map.has(k) ? map.get(k) : null),
    put: async (k, v) => {
      if (overrides.failPutKey === k) throw new Error(`disk_write_failed:${k}`);
      map.set(k, String(v));
    },
    delete: async (k) => { map.delete(k); },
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
    ilink_bot_id: 'bot-11223344',
    baseurl: 'https://ilinkai.weixin.qq.com',
    ilink_user_id: 'owner-1',
  },
};

function makeRelay(routes, calls = [], storeOverrides = {}) {
  const store = memoryStore(storeOverrides);
  const relay = createRelay({
    cryptoImpl: webcrypto,
    store,
    relayToken: TOKEN,
    now: () => 1700000000000,
    fetchImpl: async (url, opts = {}) => {
      const body = opts.body ? JSON.parse(opts.body) : null;
      calls.push({ url: String(url), method: opts.method, body });
      for (const [needle, data] of Object.entries(routes)) {
        if (String(url).includes(needle)) {
          return { status: 200, json: async () => (typeof data === 'function' ? data(body) : data) };
        }
      }
      return { status: 404, json: async () => ({ ret: -1 }) };
    },
  });
  return { store, relay };
}

test('redline: relay supports file & video send, enforces message_id, and forbids voice', async () => {
  const calls = [];
  const { relay } = makeRelay({ ...confirmedRoute, sendmessage: { ret: 0, message_id: 777 } }, calls);
  await relay.handle(req('/login/status?qrcode=QR1'));

  // File + video via /send succeed when message_id present
  const okRes = await relay.handle(req('/send', {
    method: 'POST',
    body: {
      to_user_id: 'owner-1',
      context_token: 'ctx',
      file_item: { media: { encrypt_query_param: 'p', aes_key: 'k', encrypt_type: 1 }, file_name: 'a.pdf', len: '10' },
      video_item: { media: { encrypt_query_param: 'p2', aes_key: 'k2', encrypt_type: 1 }, video_size: 32 },
    },
  }));
  assert.equal(okRes.status, 200);
  assert.equal((await okRes.json()).message_id, 777);
  const sent = calls.find((c) => c.url.includes('sendmessage'));
  assert.deepEqual(sent.body.msg.item_list.map((i) => i.type), [4, 5]);

  // Voice forbidden on /send
  const v1 = await relay.handle(req('/send', {
    method: 'POST',
    body: { to_user_id: 'owner-1', items: [{ type: 3, voice_item: { media: {} } }] },
  }));
  assert.equal(v1.status, 400);
  assert.equal((await v1.json()).error, 'voice_not_supported');

  // Voice forbidden on /media/upload_url (media_type=4)
  const v2 = await relay.handle(req('/media/upload_url', {
    method: 'POST',
    body: { media_type: 4, filekey: 'abc' },
  }));
  assert.equal(v2.status, 400);
  assert.equal((await v2.json()).error, 'voice_not_supported');

  // Max 4 media attachments enforced
  const five = Array.from({ length: 5 }, (_, i) => ({
    type: 2,
    image_item: { media: { encrypt_query_param: `p${i}`, aes_key: 'k', encrypt_type: 1 } },
  }));
  const tooMany = await relay.handle(req('/send', {
    method: 'POST',
    body: { to_user_id: 'owner-1', items: five },
  }));
  assert.equal(tooMany.status, 400);
  assert.equal((await tooMany.json()).error, 'too_many_attachments');
});

test('relay sends no blank text, omits a blank media caption and preserves valid visible text',async()=>{
  const calls=[];const {relay}=makeRelay({...confirmedRoute,sendmessage:{ret:0,message_id:778}},calls);
  await relay.handle(req('/login/status?qrcode=QR1'));
  const send=body=>relay.handle(req('/send',{method:'POST',body:{to_user_id:'owner-1',context_token:'fixture-context',...body}}));
  const blank=await send({text:' \n\t '});
  assert.equal(blank.status,400);
  assert.equal((await blank.json()).error,'nothing_to_send');
  const submitted=()=>calls.filter(c=>c.url.includes('sendmessage'));
  assert.equal(submitted().length,0);
  const caption=await send({text:' \t',file_item:{file_name:'synthetic-fixture.bin',media:{encrypt_query_param:'fixture-media'}}});
  assert.equal(caption.status,200);
  assert.deepEqual(submitted()[0].body.msg.item_list.map(x=>x.type),[4]);
  const shown='  visible synthetic text  ';
  assert.equal((await send({text:shown})).status,200);
  assert.equal(submitted()[1].body.msg.item_list[0].text_item.text,shown);
  assert.equal(submitted().length,2);
});

test('redline: poll does NOT advance get_updates_buf cursor if inbox persistence fails', async () => {
  const { relay, store } = makeRelay(
    {
      ...confirmedRoute,
      getupdates: {
        ret: 0,
        get_updates_buf: 'cursor-should-not-advance',
        msgs: [{ message_id: 1, from_user_id: 'owner-1', item_list: [{ type: 1, text_item: { text: 'hi' } }] }],
      },
    },
    [],
    { failPutKey: 'inbox' },
  );
  await relay.handle(req('/login/status?qrcode=QR1'));
  const res = await relay.handle(req('/poll', { method: 'POST', body: {} }));
  assert.equal(res.status, 500);
  assert.equal(store.map.get('cursor'), undefined);
});

test('redline: SessionAlertTracker alerts once on session_expired, never auto-issues QR, resets on recovery', () => {
  const dir = mkdtempSync(join(tmpdir(), 'alert-'));
  const alertFile = join(dir, '.session-alert.json');
  const tracker = new SessionAlertTracker(alertFile, () => 1700000000000);
  const alerts = [];

  assert.equal(tracker.onExpired((p) => alerts.push(p)), true);
  assert.equal(tracker.onExpired((p) => alerts.push(p)), false);
  assert.equal(alerts.length, 1);
  assert.equal(existsSync(alertFile), true);

  assert.equal(tracker.onHealthy(), true);
  assert.equal(existsSync(alertFile), false);
  assert.equal(tracker.onExpired((p) => alerts.push(p)), true);
  assert.equal(alerts.length, 2);
});

test('security & whitelist: ensureRelayToken 0600, writeBridgeEnv strips secrets, pending sender approval works', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'setup-'));
  const tok = ensureRelayToken(dir);
  assert.equal(tok.created, true);
  assert.equal(tok.token.length, 64);
  if (process.platform !== 'win32') {
    assert.equal(statSync(tok.file).mode & 0o777, 0o600);
  }
  // Idempotent on second call
  const tok2 = ensureRelayToken(dir);
  assert.equal(tok2.created, false);
  assert.equal(tok2.token, tok.token);

  // writeBridgeEnv must never persist RELAY_TOKEN or bot_token
  const envFile = join(dir, '.bridge.env');
  writeBridgeEnv(envFile, {
    ADAPTER: 'file',
    RELAY_TOKEN: 'SHOULD_NOT_BE_WRITTEN',
    bot_token: 'ALSO_FORBIDDEN',
    MERGE_WINDOW_MS: '3000',
  });
  const rawEnv = readFileSync(envFile, 'utf8');
  assert.ok(!rawEnv.includes('SHOULD_NOT_BE_WRITTEN'));
  assert.ok(!rawEnv.includes('ALSO_FORBIDDEN'));
  assert.equal(parseEnvFile(envFile).ADAPTER, 'file');

  // Pending sender tracking never stores message text, and approvePendingSender updates whitelist
  const pendingFile = join(dir, '.pending-senders.json');
  const pending = new PendingSendersStore(pendingFile, () => 1700000000000);
  await processBatch(
    [{ message_id: 1, from_user_id: 'stranger-42', text: 'secret private body', item_list: [] }],
    {
      adapter: { onMessage: async () => null },
      sendReply: async () => {},
      allowlist: null,
      ownerUserId: 'owner-1',
      processed: new ProcessedStore(null),
      pendingSenders: pending,
    },
  );
  const rawPending = readFileSync(pendingFile, 'utf8');
  assert.ok(rawPending.includes('stranger-42'));
  assert.ok(!rawPending.includes('secret private body'));

  const approved = approvePendingSender({
    envFile,
    pendingFile,
    userId: 'stranger-42',
    ownerUserId: 'owner-1',
  });
  assert.deepEqual(approved.allowed.sort(), ['owner-1', 'stranger-42']);
  assert.equal(new PendingSendersStore(pendingFile).list().length, 0);
});

test('explicit local approval remains applied when the optional audit cannot be verified',t=>{
  const parent=realpathSync(tmpdir());const dir=mkdtempSync(join(parent,'wechat-pending-approval-test-'));
  t.after(()=>{assert.equal(dirname(realpathSync(dir)),parent);rmSync(dir,{recursive:true,force:true,maxRetries:10,retryDelay:30});});
  const envFile=join(dir,'bridge.env'),pendingFile=join(dir,'.pending-senders.json');
  writeBridgeEnv(envFile,{ADAPTER:'file',ALLOWED_USER_IDS:'offline-owner'});
  const invalid='{\"offline-audit\":';writeFileSync(pendingFile,invalid);
  const result=approvePendingSender({envFile,pendingFile,userId:'offline-explicit-approval',ownerUserId:'offline-owner'});
  assert.deepEqual(new Set(result.allowed),new Set(['offline-owner','offline-explicit-approval']));
  assert.equal(result.pending_cleanup_unavailable,true);
  assert.equal(parseEnvFile(envFile).ALLOWED_USER_IDS,'offline-owner,offline-explicit-approval');
  assert.equal(readFileSync(pendingFile,'utf8'),invalid);
});

test('setup helpers: preflight, QR status polling, and owner first-message binding', async () => {
  const pre = runPreflight();
  assert.equal(pre.ok, true);

  const states = ['wait', 'scaned', 'confirmed'];
  let idx = 0;
  const seen = [];
  const loginRes = await pollLoginUntilConfirmed({
    qrcode: 'FULL_QR_TOKEN_VALUE',
    intervalMs: 1,
    sleep: async () => {},
    onState: (s) => seen.push(s),
    checkStatus: async (q) => {
      assert.equal(q, 'FULL_QR_TOKEN_VALUE');
      const st = states[idx++];
      return st === 'confirmed'
        ? { ok: true, status: 'confirmed', logged_in: true, ilink_user_id: 'owner-1', bot_tail: '3344' }
        : { ok: true, status: st, logged_in: false };
    },
  });
  assert.equal(loginRes.ok, true);
  assert.equal(loginRes.ilink_user_id, 'owner-1');
  assert.deepEqual(seen, ['wait', 'scaned', 'confirmed']);

  // Owner binding captures first inbound message & context_token
  let pollCount = 0;
  const bound = await waitForOwnerFirstMessage({
    intervalMs: 1,
    sleep: async () => {},
    expectedOwnerId: 'owner-1',
    pollOnce: async () => ({ ok: true }),
    readInbox: async () => {
      pollCount++;
      if (pollCount === 1) return { ok: true, messages: [] };
      return {
        ok: true,
        messages: [{ message_id: 10, from_user_id: 'owner-1', context_token: 'ctx-first', text: 'hello' }],
      };
    },
  });
  assert.equal(bound.ok, true);
  assert.equal(bound.owner_user_id, 'owner-1');
  assert.equal(bound.has_context_token, true);
});

test('a corrupt session alert marker does not suppress a new manual login notice',t=>{
  const parent=realpathSync(tmpdir());
  const dir=mkdtempSync(join(parent,'offline-session-alert-corrupt-'));
  t.after(()=>{
    assert.equal(dirname(realpathSync(dir)),parent);
    rmSync(dir,{recursive:true,force:true,maxRetries:10,retryDelay:30});
  });
  const file=join(dir,'.session-alert.json');
  writeFileSync(file,'fixture-private broken marker');
  const seen=[];
  const tracker=new SessionAlertTracker(file,()=>1700000000000);
  assert.equal(tracker.onExpired(event=>seen.push(event)),true);
  assert.equal(seen.length,1);
  assert.equal(new SessionAlertTracker(file).onExpired(()=>assert.fail('known marker should not repeat')),false);
});
