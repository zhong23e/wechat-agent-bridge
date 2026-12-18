import { webcrypto } from 'node:crypto';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRelay } from '../src/relay-core.mjs';
import { listBindings, resolveBindingPaths, validateBindingName } from '../src/bindings.mjs';
import { DeadLetterStore, splitLongText } from '../src/chunking.mjs';
import { WatchdogTracker, pruneMediaDir } from '../src/ops.mjs';
import { encodeQrMatrix, renderQrTerminal } from '../src/qr-terminal.mjs';
import { QuoteIndex } from '../src/quote-index.mjs';
import { ProcessedStore, processBatch } from '../scripts/bridge.mjs';
import { ensureRelayToken, writeBridgeEnv } from '../scripts/setup.mjs';
import { createMcpHandler } from '../adapters/mcp-server.mjs';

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

test('v1.3: multi-binding isolates state, token, env, and rejects invalid names', () => {
  const repo = mkdtempSync(join(tmpdir(), 'bindings-'));
  assert.throws(() => validateBindingName('../escape'), /invalid_binding_name/);
  assert.throws(() => validateBindingName('a/b'), /invalid_binding_name/);

  const work = resolveBindingPaths({ repoDir: repo, binding: 'work', defaultPort: 8788 });
  const personal = resolveBindingPaths({ repoDir: repo, binding: 'personal', defaultPort: 8789 });
  assert.notEqual(work.stateDir, personal.stateDir);
  assert.notEqual(work.tokenFile, personal.tokenFile);
  assert.notEqual(work.mediaDir, personal.mediaDir);

  ensureRelayToken(work.baseDir);
  writeBridgeEnv(work.envFile, { BINDING: 'work', PORT: '8788', ADAPTER: 'file' });
  ensureRelayToken(personal.baseDir);
  writeBridgeEnv(personal.envFile, { BINDING: 'personal', PORT: '8789', ADAPTER: 'mcp' });

  const list = listBindings(repo);
  assert.equal(list.length, 2);
  assert.deepEqual(list.map((b) => b.binding), ['personal', 'work']);
  assert.equal(list[0].port, 8789);
  assert.equal(list[0].adapter, 'mcp');
  assert.equal(list[1].port, 8788);
  assert.equal(list[1].adapter, 'file');
  // Never exposes secret token text
  assert.ok(!JSON.stringify(list).includes(ensureRelayToken(work.baseDir).token));
});

test('v1.3: /typing/start caches typing_ticket for 9m and /typing/stop sends status=2', async () => {
  let nowVal = 1700000000000;
  const calls = [];
  const store = memoryStore();
  const relay = createRelay({
    cryptoImpl: webcrypto,
    store,
    relayToken: TOKEN,
    now: () => nowVal,
    fetchImpl: async (url, opts = {}) => {
      const body = opts.body ? JSON.parse(opts.body) : null;
      calls.push({ url: String(url), body });
      if (String(url).includes('get_qrcode_status')) {
        return {
          status: 200,
          json: async () => ({
            status: 'confirmed', bot_token: 'tok', ilink_bot_id: 'bot1',
            baseurl: 'https://ilinkai.weixin.qq.com', ilink_user_id: 'u1',
          }),
        };
      }
      if (String(url).includes('getconfig')) {
        return { status: 200, json: async () => ({ ret: 0, typing_ticket: 'TICKET_1' }) };
      }
      if (String(url).includes('sendtyping')) {
        return { status: 200, json: async () => ({ ret: 0 }) };
      }
      return { status: 404, json: async () => ({ ret: -1 }) };
    },
  });

  await relay.handle(req('/login/status?qrcode=Q'));
  const r1 = await relay.handle(req('/typing/start', { method: 'POST', body: { to_user_id: 'u1', context_token: 'ctx1' } }));
  assert.equal(r1.status, 200);

  // Within 9 minutes: should reuse cached ticket (no second getconfig)
  nowVal += 60_000;
  const r2 = await relay.handle(req('/typing/stop', { method: 'POST', body: { to_user_id: 'u1', context_token: 'ctx1' } }));
  assert.equal(r2.status, 200);

  assert.equal(calls.filter((c) => c.url.includes('getconfig')).length, 1);
  const typingCalls = calls.filter((c) => c.url.includes('sendtyping'));
  assert.equal(typingCalls.length, 2);
  assert.equal(typingCalls[0].body.status, 1);
  assert.equal(typingCalls[1].body.status, 2);
  assert.equal(typingCalls[1].body.typing_ticket, 'TICKET_1');
});

test('v1.3: QuoteIndex restores quoted_message across inbound and bot replies', () => {
  const dir = mkdtempSync(join(tmpdir(), 'quote-'));
  const idx = new QuoteIndex(join(dir, '.quote-index.json'), { now: () => 1700000000000 });
  idx.record({ message_id: '100', from_user_id: 'bot', text: '明天上午 9 点开会' });

  const enriched = idx.enrichMessage({
    message_id: '101',
    from_user_id: 'owner-1',
    text: '改成 10 点吧',
    quote_msg_id: '100',
  });
  assert.equal(enriched.quote_ref_id, '100');
  assert.equal(enriched.quoted_message.text, '明天上午 9 点开会');
  assert.equal(enriched.quoted_message.from_user_id, 'bot');
});

test('v1.3: processBatch runs typing hooks, pre-send recheck merge, and dead-letter after maxRetries', async () => {
  const events = [];
  let recheckCalls = 0;
  const sentReplies = [];
  const adapterCalls = [];

  await processBatch(
    [{ message_id: 1, from_user_id: 'u1', context_token: 'ctx1', create_time_ms: 1000, text: '帮我订机票', item_list: [] }],
    {
      ownerUserId: 'u1',
      mergeWindowMs: 0,
      processed: new ProcessedStore(null),
      typingStart: async () => { events.push('typing:start'); },
      typingStop: async () => { events.push('typing:stop'); },
      adapter: {
        onMessage: async (m) => {
          adapterCalls.push(m.text);
          return { text: `回复: ${m.text}` };
        },
      },
      recheckNewer: async () => {
        recheckCalls++;
        if (recheckCalls === 1) {
          return [{ message_id: 2, from_user_id: 'u1', context_token: 'ctx2', create_time_ms: 2000, text: '改成周五', item_list: [] }];
        }
        return [];
      },
      sendReply: async (m, r) => {
        sentReplies.push({ ctx: m.context_token, text: r.text, ids: m.message_ids });
        return { message_id: 999 };
      },
    },
  );

  assert.deepEqual(events, ['typing:start', 'typing:stop']);
  assert.deepEqual(adapterCalls, ['帮我订机票', '帮我订机票\n改成周五']);
  assert.equal(sentReplies.length, 1);
  assert.equal(sentReplies[0].ctx, 'ctx2');
  assert.deepEqual(sentReplies[0].ids, [1, 2]);

  // Dead-letter after maxRetries
  const dlDir = mkdtempSync(join(tmpdir(), 'dl-'));
  const dl = new DeadLetterStore(join(dlDir, '.dead-letter.json'));
  const failMsg = { message_id: 50, from_user_id: 'u1', context_token: 'c', text: 'x', item_list: [], _attempts: 2 };
  const res = await processBatch([failMsg], {
    ownerUserId: 'u1',
    mergeWindowMs: 0,
    deadLetter: dl,
    maxRetries: 3,
    adapter: { onMessage: async () => ({ text: 'ok' }) },
    sendReply: async () => { throw new Error('send_not_confirmed'); },
  });
  assert.equal(res.dead, 1);
  assert.equal(res.retry.length, 0);
  assert.equal(dl.list().length, 1);
  const taken = dl.take('50');
  assert.equal(taken.length, 1);
  assert.equal(dl.list().length, 0);
});

test('v1.3: splitLongText chunks cleanly along paragraph boundaries', () => {
  const long = ['第一段内容。'.repeat(20), '第二段内容。'.repeat(20), '第三段内容。'.repeat(20)].join('\n\n');
  const chunks = splitLongText(long, 150);
  assert.ok(chunks.length >= 3);
  for (const c of chunks) assert.ok(c.length <= 150);
});

test('v1.3: WatchdogTracker debounces failures, notifies recovery, respects maintenance; pruneMediaDir cleans old/excess files', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ops-'));
  let nowVal = 1700000000000;
  const maintFile = join(dir, '.maintenance');
  const wd = new WatchdogTracker(join(dir, '.watchdog.json'), {
    maintenanceFile: maintFile,
    thresholdMs: 600_000,
    now: () => nowVal,
  });

  // First failure: no alert yet
  assert.equal(wd.onFailure('err1').shouldAlert, false);
  // After 5 min: still no alert
  nowVal += 300_000;
  assert.equal(wd.onFailure('err2').shouldAlert, false);
  // After 10 min: alert ONCE
  nowVal += 300_000;
  assert.equal(wd.onFailure('err3').shouldAlert, true);
  // Subsequent failure: no duplicate alert
  nowVal += 60_000;
  assert.equal(wd.onFailure('err4').shouldAlert, false);
  // Recovery notifies once
  assert.equal(wd.onSuccess().shouldNotifyRecovery, true);
  assert.equal(wd.onSuccess().shouldNotifyRecovery, false);

  // Maintenance file mutes alert
  writeFileSync(maintFile, '1');
  wd.onFailure('m1');
  nowVal += 700_000;
  assert.equal(wd.onFailure('m2').shouldAlert, false);

  // pruneMediaDir
  const mediaDir = join(dir, 'media');
  mkdirSync(mediaDir);
  const oldFile = join(mediaDir, 'old.jpg');
  const newFile = join(mediaDir, 'new.jpg');
  writeFileSync(oldFile, Buffer.alloc(100));
  writeFileSync(newFile, Buffer.alloc(100));
  const tenDaysAgo = new Date(nowVal - 10 * 24 * 60 * 60 * 1000);
  const today = new Date(nowVal);
  utimesSync(oldFile, tenDaysAgo, tenDaysAgo);
  utimesSync(newFile, today, today);
  const pruned = pruneMediaDir({ dir: mediaDir, maxAgeDays: 7, maxBytes: 1000, now: () => nowVal });
  assert.equal(pruned.removed, 1);
  assert.equal(pruned.remaining, 1);
});

test('v1.3: MCP Server handles initialize, tools/list, send/push, and rejects voice media', async () => {
  const handler = createMcpHandler({
    relayCall: async (path, _method, body) => {
      if (path === '/health') return { status: 200, data: { ok: true, logged_in: true, bot_tail: '8899' } };
      if (path === '/whoami') return { status: 200, data: { ok: true, owner_user_id: 'owner-1' } };
      if (path === '/send') return { status: 200, data: { ok: true, message_id: 321, echo: body.text } };
      return { status: 404, data: { ok: false, error: 'not_found' } };
    },
  });

  const init = await handler({ jsonrpc: '2.0', id: 1, method: 'initialize' });
  assert.equal(init.result.serverInfo.name, 'wechat-agent-bridge-mcp');

  const list = await handler({ jsonrpc: '2.0', id: 2, method: 'tools/list' });
  assert.deepEqual(list.result.tools.map(tool => tool.name).sort(), [
    'wechat_ack_inbox', 'wechat_download_attachment', 'wechat_health', 'wechat_inbox_status', 'wechat_list_pending_senders', 'wechat_preview_media', 'wechat_push_text',
    'wechat_read_inbox', 'wechat_read_retained_inbox', 'wechat_reply_retained_text', 'wechat_retained_reply_status', 'wechat_send_media', 'wechat_send_text',
  ]);

  const send = await handler({
    jsonrpc: '2.0', id: 3, method: 'tools/call',
    params: { name: 'wechat_send_text', arguments: { to_user_id: 'owner-1', text: 'hello mcp' } },
  });
  assert.equal(send.result.isError, undefined);
  assert.equal(JSON.parse(send.result.content[0].text).message_id, 321);

  const voiceErr = await handler({
    jsonrpc: '2.0', id: 4, method: 'tools/call',
    params: { name: 'wechat_send_media', arguments: { kind: 'voice', file_path: '/tmp/a.amr' } },
  });
  assert.equal(voiceErr.result.isError, true);
  assert.ok(voiceErr.result.content[0].text.includes('voice_not_supported'));
});

test('v1.3: zero-dependency terminal QR encoder produces valid matrix and Unicode blocks', () => {
  const url = 'https://liteapp.weixin.qq.com/q/7SDomk?qrcode=TEST_QRCODE_PAYLOAD_1234567890';
  const { version, size, modules } = encodeQrMatrix(url);
  assert.ok(version >= 4 && version <= 10);
  assert.equal(size, version * 4 + 17);
  // Check top-left 7x7 finder pattern outer dark border & center 3x3 dark block
  for (let i = 0; i < 7; i++) {
    assert.equal(modules[0][i], 1);
    assert.equal(modules[6][i], 1);
    assert.equal(modules[i][0], 1);
    assert.equal(modules[i][6], 1);
  }
  assert.equal(modules[3][3], 1);

  const ascii = renderQrTerminal(url);
  assert.ok(ascii.includes('█'));
  assert.ok(ascii.split('\n').length >= Math.ceil((size + 4) / 2));
});
