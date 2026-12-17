import test from 'node:test';
import assert from 'node:assert/strict';
import { createRelay } from '../src/relay-core.mjs';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { ProcessedStore, processBatch } from '../scripts/bridge.mjs';
import { createAiTestSwitch, queuedAt, replayed } from '../src/ai-switch.mjs';
import { writeFileAtomic } from '../src/fs-utils.mjs';
import { createDeepSeekPilot } from '../adapters/deepseek-pilot.mjs';
import { decryptAesEcb } from '../src/media.mjs';

function message(id, text, sender = 'owner') {
  return { message_id: id, create_time_ms: id, text, from_user_id: sender, context_token: 'fixture' };
}

function harness({ attempted = new ProcessedStore(null), ...opts } = {}) {
  const replies = [];
  const muse = [];
  const index = [];
  const logs = [];
  const config = {
    adapter: { async onMessage(msg) { muse.push(msg.text); return { text: 'Muse accepted the message' }; } },
    sendReply: async (msg, reply) => { replies.push({ id: msg.message_id, text: reply.text }); },
    ownerUserId: 'owner',
    allowlist: new Set(['owner', 'guest']),
    processed: new ProcessedStore(null),
    aiTest: createAiTestSwitch({ attempted, ...opts }),
    quoteIndex: { record(x) { index.push(x.text); }, enrichMessage(msg) { return msg; } },
    sendAiTestText: async (msg, text) => {
      replies.push({ id: msg.message_id, text });
      return { ok: true, message_id: 1 };
    },
    log: (line) => logs.push(line),
  };
  return {
    replies, muse, index, logs, config,
    run: (messages) => processBatch(messages, config),
    traces: () => logs.filter((line) => line.startsWith('{')).map(JSON.parse),
  };
}

test('AI test: one owner-only turn, one reply, no history bleed, in-batch switch back', async () => {
  const input = [];
  let now = 101;
  const h = harness({
    now: () => now++,
    async generate(arg) { input.push(arg); return '【假后端测试】'; },
  });
  const command = message(2, '/ai test');
  const fake = { ...message(3, 'special probe'), [queuedAt]: 88 };
  await h.run([
    message(1, '/ai test', 'guest'),
    command,
    command, // duplicate in the same relay batch
    message(4, 'guest stays on Muse', 'guest'),
    fake,
    fake,
    message(5, 'owner after probe'),
  ]);
  await h.run([command, fake]);
  assert.deepEqual(h.muse, ['guest stays on Muse', 'owner after probe']);
  assert.deepEqual(h.replies.map((reply) => reply.id), [2, 4, 3, 5]);
  assert.equal(h.replies[2].text, '【假后端测试】');
  assert.deepEqual(input, [{ simulateTimeout: false }]);
  assert.deepEqual(h.index, h.muse);
  assert.deepEqual(h.traces(), [{
    event: 'ai_test_latency',
    backend: 'mock',
    queued_at_ms: 88,
    model_started_at_ms: 101,
    sent_to_wechat_at_ms: 102,
    status: 'confirmed',
  }]);
});

test('AI test: an allowlisted guest cannot arm the next owner turn', async () => {
  const h = harness();
  await h.run([message(1, '/ai test', 'guest'), message(2, 'regular owner text')]);
  assert.deepEqual(h.muse, ['regular owner text']);
  assert.deepEqual(h.replies.map((reply) => reply.id), [2]);
  assert.deepEqual(h.traces(), []);
  h.config.ownerUserId = '';
  await h.run([message(3, '/ai test'), message(4, 'ordinary text during unknown owner')]);
  assert.deepEqual(h.muse, ['regular owner text', 'ordinary text during unknown owner']);
  assert.deepEqual(h.replies.map((reply) => reply.id), [2, 4]);
});

test('AI test: a timed-out or repeatedly delivered probe cannot send a late result', async () => {
  let finishLate;
  const h = harness({
    timeoutMs: 12,
    generate: () => new Promise((resolve) => { finishLate = resolve; }),
  });
  const probe = message(2, '模拟超时');
  await h.run([message(1, '/ai test'), probe]);
  assert.equal(h.traces()[0].status, 'timeout');
  assert.equal(h.traces()[0].sent_to_wechat_at_ms, null);
  await h.run([message(3, 'normal after timeout'), probe]);
  finishLate('do not send');
  await delay(5);
  assert.deepEqual(h.muse, ['normal after timeout']);
  assert.deepEqual(h.replies.map((reply) => reply.id), [1, 3]);
  assert.equal(h.config.processed.has(probe), false);
});

test('AI test: unconfirmed send is never retried or sent through Muse after restart', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'wechat-ai-ledger-fixture-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const ledger = join(root, 'attempted.json');
  const h = harness({ attempted: new ProcessedStore(ledger) });
  const probe = message(2, 'one attempted send');
  let attempts = 0;
  const send = h.config.sendAiTestText;
  h.config.sendAiTestText = (msg, text) => {
    if (msg.message_id !== 2) return send(msg, text);
    attempts++;
    return { ok: true, message_id: ' ' };
  };
  await h.run([message(1, '/ai test'), probe, probe]);
  assert.equal(attempts, 1);
  assert.equal(h.traces()[0].status, 'send_unconfirmed');
  assert.equal(h.config.processed.has(probe), false);

  const restarted = harness({ attempted: new ProcessedStore(ledger) });
  await restarted.run([probe, message(3, 'normal after restart')]);
  assert.deepEqual(restarted.muse, ['normal after restart']);
  assert.deepEqual(restarted.replies.map((x) => x.id), [3]);
});

test('AI test: existing retry and replay cannot consume or arm a one-shot switch', async () => {
  const h = harness();
  await h.run([{ ...message(1, '/ai test'), [replayed]: true }, message(2, 'not a test')]);
  await h.run([message(3, '/ai test')]);
  await h.run([
    { ...message(4, 'older retry'), _attempts: 1 },
    { ...message(5, 'older persisted message'), [replayed]: true },
    message(6, 'fresh test'),
    message(7, 'fresh ordinary'),
  ]);
  assert.deepEqual(h.muse, ['not a test', 'older retry\nolder persisted message', 'fresh ordinary']);
  assert.deepEqual(h.replies.map((x) => x.id), [2, 3, 5, 6, 7]);
  assert.match(h.replies.find((x) => x.id === 6).text, /^【假后端测试】/);
});

test('AI test: a message before a pending switch cannot precheck past that switch', async () => {
  const h = harness();
  let checks = 0;
  h.config.recheckNewer = async () => { checks++; return []; };
  await h.run([message(1, 'Muse before command'), message(2, '/ai test'), message(3, 'fresh test')]);
  assert.equal(checks, 0);
  await h.run([message(4, 'Muse after command')]);
  assert.equal(checks, 1);
});

async function bridgeFixture(t, {
  messages, onPoll = () => {}, mergeWindowMs = 100, preSendRecheck = true, deepSeekFixture = false, fileReplyTimeoutMs = 3000, sendAck = null, fileAcceptAck = false, rejectUpload = false, guardedFileRelay = false, pushAck = null, realIlink = false,
  beforeUploadReply = async () => {}, beforePushReply = async () => {},
}) {
  const dir = mkdtempSync(join(tmpdir(), 'wechat-ai-cli-fixture-'));
  const proof = { binding: 'a'.repeat(64), conversation: 'b'.repeat(64) };
  const state = { incoming: [...messages], sent: [], sentAt: [], pushed: [], pushedAt: [], uploads: [], polls: [], ownerReads: 0, stdout: '', stderr: '', proof };
  const bot = 'offline-robot-1@im.bot';
  const token = 'fixture-not-a-credential';
  state.upstream = [];
  const db = new Map([['session', JSON.stringify({
    bot_token: 'offline-bot-credential-fixture', ilink_user_id: 'owner', ilink_bot_id: bot,
  })]]);
  const core = realIlink && createRelay({
    store: {
      get: async key => db.get(key) ?? null,
      put: async (key, value) => { db.set(key, value); },
      delete: async key => { db.delete(key); },
    },
    relayToken: token,
    async fetchImpl(url, opts) {
      const inputs = JSON.parse(opts.body);
      const path = new URL(url).pathname;
      state.upstream.push({ path, inputs });
      if (path.endsWith('/getupdates')) {
        const msgs = state.incoming.splice(0).map(m => ({
          to_user_id: bot, message_type: 1, session_id: 'test-original',
          ...m,
          item_list: m.item_list?.length ? m.item_list : [{ type: 1, text_item: { text: m.text } }],
        }));
        return Response.json({ ret: 0, msgs, get_updates_buf: 'offline-test-cursor' });
      }
      if (path.endsWith('/getuploadurl')) return Response.json({ ret: 0, upload_param: 'offline-fixture-upload' });
      if (path.endsWith('/sendmessage')) {
        if (realIlink === 'no_file_confirmation' && inputs.msg.item_list.some(i => i.type === 4)) return Response.json({ ret: 0 });
        return Response.json({ ret: 0, message_id: 900 + state.upstream.length });
      }
      assert.fail('Unexpected fake iLink request ' + path);
    },
  });
  const relay = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const payload = chunks.length ? JSON.parse(Buffer.concat(chunks)) : {};
    if (core) {
      if (req.url === '/send') state.sent.push(payload);
      if (req.url === '/push') state.pushed.push(payload);
      if (req.url === '/media/upload_url') state.uploads.push(payload);
      const outcome = await core.handle(new Request('http://fake-relay' + req.url, {
        method: req.method, headers: { authorization: 'Bearer ' + token },
        ...(req.method === 'POST' ? { body: JSON.stringify(payload) } : {}),
      }));
      res.statusCode = outcome.status;
      res.setHeader('content-type', 'application/json');
      res.end(await outcome.text());
      return;
    }
    let reply;
    switch (req.url) {
      case '/poll':
        state.polls.push(payload);
        await onPoll(payload, state);
        reply = { ok: true, received: state.incoming.length, inbox_size: state.incoming.length };
        break;
      case '/inbox?ack=1': reply = { ok: true, messages: state.incoming.splice(0).map(m =>
        guardedFileRelay ? { file_push_scope: proof, ...m } : m) }; break;
      case '/whoami': state.ownerReads++; reply = { ok: true, owner_user_id: 'owner', bot_tail: 'test',
        ...(guardedFileRelay ? { file_push_binding: proof.binding } : {}) }; break;
      case '/media/upload_url':
        state.uploads.push(payload);
        await beforeUploadReply(payload, state);
        if (rejectUpload) { res.statusCode = 409; reply = { ok: false, error: 'fixture_upload_refused' }; }
        else reply = { ok: true, upload_param: 'offline-fixture-upload' };
        break;
      case '/push':
        state.pushed.push(payload); state.pushedAt.push(Date.now());
        assert.deepEqual(payload.file_push_scope, proof);
        assert.equal(payload.to_user_id, 'owner');
        assert.equal(payload.context_token, undefined, 'push must use the matching current address internally');
        await beforePushReply(payload, state);
        if (typeof pushAck === 'function') {
          const ack = pushAck(payload, state);
          res.statusCode = ack.status;
          reply = ack.data;
        } else reply = { ok: true, message_id: 500 + state.pushed.length };
        break;
      case '/send':
        state.sent.push(payload); state.sentAt.push(Date.now());
        if (typeof sendAck === 'function') {
          const ack = sendAck(payload, state);
          res.statusCode = ack.status;
          reply = ack.data;
        } else reply = sendAck ?? { ok: true, message_id: 100 + state.sent.length };
        break;
      default: res.statusCode = 404; reply = { ok: false };
    }
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify(reply));
  });
  relay.listen(0, '127.0.0.1');
  await once(relay, 'listening');
  const capture = join(dir, 'deepseek-requests.jsonl');
  const mediaCapture = join(dir, 'encrypted-fixture-cdn-body.jsonl');
  const preload = join(dir, 'offline-network.cjs');
  writeFileSync(preload, [
    "const fs = require('node:fs');",
    'const realFetch = globalThis.fetch;',
    'globalThis.fetch = async (url, options) => {',
    "  if (url === 'https://api.deepseek.com/chat/completions' && process.env.FIXTURE_DEEPSEEK === '1') {",
    "    fs.appendFileSync(process.env.FIXTURE_CAPTURE, options.body + '\\n');",
    "    return new Response(JSON.stringify({ choices: [{ message: { content: 'pong fixture' } }], usage: { prompt_tokens: 17, completion_tokens: 4 } }));",
    '  }',
    "  if (String(url).startsWith('https://novac2c.cdn.weixin.qq.com/c2c/upload?')) {",
    "    fs.appendFileSync(process.env.FIXTURE_MEDIA_CAPTURE, JSON.stringify(Buffer.from(options.body).toString('base64')) + '\\n');",
    "    return new Response('', { status: 200, headers: { 'x-encrypted-param': 'offline-fixture-confirmed' } });",
    "  }",
    "  if (String(url).startsWith(process.env.RELAY_URL + '/')) return realFetch(url, options);",
    "  throw new Error('Non-loopback network disabled in CLI test');",
    '};',
  ].join('\n'));
  state.deepSeekRequestBodies = () => existsSync(capture)
    ? readFileSync(capture, 'utf8').trim().split('\n').map(JSON.parse) : [];
  const spawnBridge = () => spawn(process.execPath, ['-r', preload, fileURLToPath(new URL('../scripts/bridge.mjs', import.meta.url))], {
    cwd: dir,
    windowsHide: true,
    env: {
      ...process.env,
      NODE_OPTIONS: '',
      DEEPSEEK_API_KEY: deepSeekFixture ? 'fixture-only-not-a-key' : '',
      FIXTURE_DEEPSEEK: deepSeekFixture ? '1' : '0',
      FIXTURE_CAPTURE: capture,
      FIXTURE_MEDIA_CAPTURE: mediaCapture,
      HTTP_PROXY: '',
      HTTPS_PROXY: '',
      ALL_PROXY: '',
      NO_PROXY: '127.0.0.1',
      BINDING: 'default',
      ADAPTER: 'file',
      MUSE_WECHAT_RELAY_DIR: dir,
      FILE_BRIDGE_DIR: join(dir, 'file-fixture'),
      RELAY_URL: 'http://127.0.0.1:' + relay.address().port,
      RELAY_TOKEN: 'fixture-not-a-credential',
      ALLOWED_USER_IDS: 'owner,guest',
      ENABLE_TYPING: '0',
      PRE_SEND_RECHECK: preSendRecheck ? '1' : '0',
      DOWNLOAD_MEDIA: '0',
      FILE_REPLY_TIMEOUT_MS: String(fileReplyTimeoutMs),
      FILE_ACCEPT_ACK: fileAcceptAck ? '1' : '0',
      MAX_REPLY_CHARS: '1800',
      POLL_NIGHT_SLEEP_MS: '0',
      POLL_MS: '15',
      MERGE_WINDOW_MS: String(mergeWindowMs),
    },
  });
  let child = null;
  let closed = null;
  state.startBridge = () => {
    assert.equal(child, null);
    child = spawnBridge();
    child.stdout.setEncoding('utf8').on('data', (s) => { state.stdout += s; });
    child.stderr.setEncoding('utf8').on('data', (s) => { state.stderr += s; });
    closed = once(child, 'close');
    closed.catch(() => {});
  };
  state.stopBridge = async () => {
    if (!child) return;
    child.kill();
    await closed.catch(() => {});
    child = null;
  };
  state.startBridge();
  t.after(async () => {
    await state.stopBridge();
    relay.closeAllConnections?.();
    await new Promise((resolve) => relay.close(resolve));
    rmSync(dir, { recursive: true, force: true });
  });
  state.waitFor = async (fn) => {
    const deadline = Date.now() + 4000;
    do {
      if (fn()) return;
      if (child.exitCode !== null) break;
      await delay(15);
    } while (Date.now() < deadline);
    assert.fail('CLI fixture stalled: ' + state.stdout + state.stderr);
  };
  const inbox = join(dir, 'file-fixture', 'inbox');
  const outbox = join(dir, 'file-fixture', 'outbox');
  state.inbox = inbox;
  state.mediaUploadCount = () => existsSync(mediaCapture)
    ? readFileSync(mediaCapture, 'utf8').trim().split('\n').length : 0;
  state.readMediaFixture = (i) => Buffer.from(JSON.parse(readFileSync(mediaCapture, 'utf8').trim().split('\n')[i]), 'base64');
  state.hasMuseInput = (id) => existsSync(join(inbox, id + '-owner.json'));
  state.replyFromMuse = async (id, expectedInput, text) => {
    const key = id + '-owner';
    const path = join(inbox, key + '.json');
    await state.waitFor(() => existsSync(path));
    const input = JSON.parse(readFileSync(path, 'utf8'));
    assert.equal(input.text, expectedInput);
    writeFileAtomic(join(outbox, key + '.reply.json'), JSON.stringify({ text }));
    return input;
  };
  return state;
}

test('AI test: real CLI, real file adapter and fake loopback relay keep command boundaries', { timeout: 12_000 }, async (t) => {
  let precheckInjected = false;
  const state = await bridgeFixture(t, {
    messages: [message(1, 'Muse before the command')],
    onPoll(payload, { incoming }) {
      // The merge-window peek budget is < 1000 in this fixture. Inject only
      // during the separate, unchanged 1000 ms pre-send recheck.
      if (payload.peek && payload.timeout_ms === 1000 && !precheckInjected) {
        precheckInjected = true;
        incoming.push(message(2, '/ai test'), message(3, 'fake only'));
      }
    },
  });
  const { sent, incoming, inbox, waitFor, replyFromMuse } = state;
  await replyFromMuse(1, 'Muse before the command', 'Muse original');
  await waitFor(() => sent.length >= 3 && state.stdout.includes('ai_test_latency'));
  assert.equal(precheckInjected, true);
  assert.equal(state.ownerReads > 0, true);
  assert.equal(sent.length, 3);
  assert.equal(sent[0].text, 'Muse original');
  assert.match(sent[1].text, /^已开启一次假后端测试/);
  assert.match(sent[2].text, /^【假后端测试】/);
  assert.deepEqual(readdirSync(inbox), []);

  incoming.push(message(3, 'duplicate test'), message(4, 'Muse after the command'));
  await replyFromMuse(4, 'Muse after the command', 'Muse again');
  await waitFor(() => sent.length >= 4);
  assert.equal(sent.length, 4);
  assert.equal(sent[3].text, 'Muse again');
  const match = state.stdout.match(/\{"event":"ai_test_latency"[^\r\n]+/);
  assert.ok(match);
  const timing = JSON.parse(match[0]);
  assert.equal(timing.status, 'confirmed');
  assert.ok(timing.queued_at_ms <= timing.model_started_at_ms);
  assert.ok(timing.model_started_at_ms <= timing.sent_to_wechat_at_ms);

  incoming.push(message(5, '/ai test'), message(6, '模拟超时'), message(7, 'Muse after actual mock timeout'));
  await waitFor(() => state.stdout.includes('"status":"timeout"'));
  assert.equal(sent.length, 5);
  await replyFromMuse(7, 'Muse after actual mock timeout', 'Muse after timeout');
  await waitFor(() => sent.length >= 6);
  await delay(800);
  assert.deepEqual(sent.slice(5).map((x) => x.text), ['Muse after timeout']);
});

test('bridge dispatches a pending burst without another long poll and slides the merge window', { timeout: 8000 }, async (t) => {
  const mergeWindowMs = 250;
  const image = { ...message(1, ''), item_list: [{ type: 2, image_item: { name: 'fixture' } }] };
  let followupAt = null;
  let fullPolls = 0;
  let dispatched = false;
  const state = await bridgeFixture(t, {
    messages: [image], mergeWindowMs, preSendRecheck: false,
    async onPoll(payload, { incoming }) {
      if (!payload.peek) {
        fullPolls++;
        // An idle iLink long poll blocks. The regression fails when it starts,
        // not merely because a wall-clock timing threshold is exceeded.
        if (fullPolls > 1 && !dispatched) await delay(1200);
        return;
      }
      assert.ok(payload.timeout_ms > 0 && payload.timeout_ms <= mergeWindowMs);
      if (followupAt === null) {
        await delay(90);
        followupAt = Date.now();
        incoming.push(message(2, 'what is this?'));
      } else {
        await delay(payload.timeout_ms);
      }
    },
  });
  await state.waitFor(() => state.hasMuseInput(2) || fullPolls > 1);
  assert.equal(fullPolls, 1, 'a second long poll started before the pending burst reached Muse');
  assert.notEqual(followupAt, null);
  assert.ok(Date.now() - followupAt >= mergeWindowMs - 20, 'follow-up must restart the quiet window');
  assert.equal(state.hasMuseInput(1), false);
  dispatched = true;
  const input = await state.replyFromMuse(2, 'what is this?', 'merged once');
  assert.deepEqual(input.message_ids, [1, 2]);
  assert.deepEqual(input.item_list, image.item_list);
  await state.waitFor(() => state.sent.length >= 1);
  assert.deepEqual(state.sent.map((reply) => reply.text), ['merged once']);
});


test('DeepSeek pilot: strict stateless payload, bounded output, no redirect or tools', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'wechat-deepseek-request-fixture-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const controller = new AbortController();
  let requests = 0;
  const pilot = createDeepSeekPilot({
    apiKey: 'fixture-only',
    budgetDir: dir,
    async fetchImpl(url, init) {
      requests++;
      assert.equal(url, 'https://api.deepseek.com/chat/completions');
      assert.equal(init.method, 'POST');
      assert.equal(init.redirect, 'error');
      assert.equal(init.signal, controller.signal);
      assert.equal(init.headers.authorization, 'Bearer fixture-only');
      assert.deepEqual(JSON.parse(init.body), {
        model: 'deepseek-flash',
        messages: [{ role: 'user', content: '只回答 pong' }],
        thinking: { type: 'disabled' },
        max_tokens: 64,
        stream: false,
      });
      return new Response(JSON.stringify({
        choices: [{ message: { content: ' pong ', reasoning_content: 'not for WeChat' } }],
        usage: { prompt_tokens: 17, completion_tokens: 4 },
      }));
    },
  });
  assert.deepEqual(await pilot.generate('只回答 pong', controller.signal), {
    text: '【DeepSeek 测试】pong',
    usage: { input_tokens: 17, output_tokens: 4 },
  });
  assert.equal(requests, 1);
  assert.equal(readdirSync(dir).length, 1);
});

test('DeepSeek pilot: 10 atomic attempts survive restart; failed HTTP counts without retry', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'wechat-deepseek-budget-fixture-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  let requests = 0;
  const create = () => createDeepSeekPilot({
    apiKey: 'fixture-only',
    budgetDir: dir,
    async fetchImpl() {
      requests++;
      await delay(1);
      return new Response(null, { status: 402 });
    },
  });
  const first = create();
  const second = create();
  const attempts = await Promise.allSettled(Array.from({ length: 12 }, (_, i) =>
    (i % 2 ? first : second).generate('test')));
  assert.equal(requests, 10);
  assert.equal(attempts.filter((result) => result.reason?.code === 'insufficient_balance').length, 10);
  assert.equal(attempts.filter((result) => result.reason?.code === 'budget_exhausted').length, 2);
  assert.equal(readdirSync(dir).length, 10);
  const afterRestart = create();
  assert.equal(afterRestart.availability(), 'budget_exhausted');
  await assert.rejects(afterRestart.generate('test'), { code: 'budget_exhausted' });
  assert.equal(requests, 10);
});

test('DeepSeek pilot: missing key, invalid text and unavailable ledger make no request', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'wechat-deepseek-validation-fixture-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const fetchImpl = () => { assert.fail('must not dispatch any HTTP request'); };
  const unconfigured = createDeepSeekPilot({ budgetDir: dir, fetchImpl });
  assert.equal(unconfigured.availability(), 'missing_key');
  await assert.rejects(unconfigured.generate('test'), { code: 'missing_key' });
  const ready = createDeepSeekPilot({ apiKey: 'fixture-only', budgetDir: dir, fetchImpl });
  await assert.rejects(ready.generate(''), { code: 'invalid_probe' });
  await assert.rejects(ready.generate('测'.repeat(86)), { code: 'invalid_probe' });
  assert.deepEqual(readdirSync(dir), []);
  const invalidDir = join(dir, 'file-not-directory');
  writeFileSync(invalidDir, '');
  const failed = createDeepSeekPilot({ apiKey: 'fixture-only', budgetDir: invalidDir, fetchImpl });
  assert.equal(failed.availability(), 'budget_unavailable');
  await assert.rejects(failed.generate('test'), { code: 'budget_unavailable' });
});

test('DeepSeek switch: only owner, reject attachments and quotes, keep original fake route', async () => {
  let providerCalls = 0;
  const h = harness({
    deepSeek: {
      availability: () => 'ready',
      generate: async () => { providerCalls++; return { text: 'DeepSeek fixture' }; },
    },
  });
  await h.run([
    message(1, '/ai deepseek-test', 'guest'),
    message(2, 'Muse before command'),
    message(3, '/ai deepseek-test'),
    { ...message(4, 'attachment probe'), item_list: [{ type: 2 }] },
    message(5, 'Muse after media rejection'),
    message(6, '/ai deepseek-test'),
    { ...message(7, 'quote probe'), quote_msg_id: 'private-quote' },
    message(8, 'Muse after quote rejection'),
    message(9, '/ai test'), message(10, 'free mock'), message(11, 'Muse still default'),
  ]);
  assert.equal(providerCalls, 0);
  assert.deepEqual(h.muse, [
    'Muse before command', 'Muse after media rejection', 'Muse after quote rejection', 'Muse still default',
  ]);
  assert.deepEqual(h.traces().map(({ backend, status }) => [backend, status]), [
    ['deepseek', 'invalid_probe'], ['deepseek', 'invalid_probe'], ['mock', 'confirmed'],
  ]);
  assert.match(h.replies.find((m) => m.id === 10).text, /^【假后端测试】/);
});

test('DeepSeek switch: no charged turn without a confirmed owner acknowledgement', async () => {
  const h = harness({
    deepSeek: {
      availability: () => 'ready',
      generate: async () => assert.fail('Do not arm when the acknowledgement failed'),
    },
  });
  h.config.sendAiTestText = async () => ({ ok: true }); // relay did not confirm message_id
  await h.run([message(1, '/ai deepseek-test'), message(2, 'still Muse')]);
  assert.deepEqual(h.muse, ['still Muse']);
  assert.deepEqual(h.traces(), []);
});

test('DeepSeek switch: a timed-out paid call is aborted and its late result is ignored', async () => {
  let finishLate;
  let requestSignal;
  const h = harness({
    deepSeekTimeoutMs: 12,
    deepSeek: {
      availability: () => 'ready',
      generate(text, signal) {
        assert.equal(text, 'short probe');
        requestSignal = signal;
        return new Promise((resolve) => { finishLate = resolve; });
      },
    },
  });
  const probe = message(2, 'short probe');
  await h.run([message(1, '/ai deepseek-test'), probe]);
  assert.equal(requestSignal.aborted, true);
  await h.run([probe, message(3, 'Muse restored')]);
  finishLate({ text: 'Do not send the late result' });
  await delay(5);
  assert.deepEqual(h.muse, ['Muse restored']);
  assert.deepEqual(h.replies.map((x) => x.id), [1, 3]);
  assert.equal(h.traces()[0].status, 'timeout');
  assert.equal(h.traces()[0].sent_to_wechat_at_ms, null);
});

test('DeepSeek switch: CLI route with fake HTTP makes one paid-path request only', { timeout: 8000 }, async (t) => {
  const probe = { ...message(4, 'test nonce'), private_session: 'not forwarded' };
  const state = await bridgeFixture(t, {
    messages: [
      message(1, '/ai deepseek-test', 'guest'),
      message(3, '/ai deepseek-test'), probe, probe,
      message(5, 'Muse next'),
    ],
    deepSeekFixture: true,
    preSendRecheck: false,
  });
  await state.replyFromMuse(5, 'Muse next', 'Muse answer');
  await state.waitFor(() => state.sent.length === 3);
  assert.match(state.sent[0].text, /^已开启一次 DeepSeek 测试/);
  assert.equal(state.sent[1].text, '【DeepSeek 测试】pong fixture');
  assert.equal(state.sent[2].text, 'Muse answer');
  assert.deepEqual(state.deepSeekRequestBodies(), [{
    model: 'deepseek-flash', messages: [{ role: 'user', content: 'test nonce' }],
    thinking: { type: 'disabled' }, max_tokens: 64, stream: false,
  }]);
  const json = state.stdout.match(/\{"event":"ai_test_latency","backend":"deepseek"[^\r\n]+/);
  assert.ok(json);
  const timing = JSON.parse(json[0]);
  assert.equal(timing.status, 'confirmed');
  assert.equal(timing.input_tokens, 17);
  assert.equal(timing.output_tokens, 4);
  assert.ok(timing.queued_at_ms <= timing.model_started_at_ms);
  assert.ok(timing.model_started_at_ms <= timing.sent_to_wechat_at_ms);
});


test('DeepSeek switch: missing configuration or exhausted pilot leaves Muse unarmed', async () => {
  for (const status of ['missing_key', 'budget_exhausted', 'budget_unavailable']) {
    const h = harness({
      deepSeek: {
        availability: () => status,
        generate: async () => assert.fail('Do not call an unavailable provider'),
      },
    });
    await h.run([message(1, '/ai deepseek-test'), message(2, 'Muse ordinary')]);
    assert.match(h.replies[0].text, /^【DeepSeek 测试未开启】/);
    assert.deepEqual(h.muse, ['Muse ordinary']);
    assert.deepEqual(h.traces(), []);
  }
});

test('file bridge picks up a late file reply once, without claiming orphan output', { timeout: 8000 }, async (t) => {
  const state = await bridgeFixture(t, {
    messages: [{ message_id: 251, from_user_id: 'owner', text: '请生成 demo.txt 并回传', create_time_ms: Date.now(), context_token: 'fixture-context', item_list: [] }],
    fileReplyTimeoutMs: 120, guardedFileRelay: true,
  });
  await state.waitFor(() => state.stdout.includes('handled 1 message(s)'));
  assert.equal(state.sent.length, 0);
  const inboxFile = join(state.inbox, '251-owner.json');
  assert.equal(existsSync(inboxFile), true);
  const outbox = join(state.inbox, '..', 'outbox');
  const orphan = join(outbox, '999-owner.reply.json');
  writeFileAtomic(orphan, JSON.stringify({ text: 'must not send an orphan' }));
  const late = join(outbox, '251-owner.reply.json');
  writeFileAtomic(late, JSON.stringify({
    text: '测试文件已完成',
    file_item: { file_name: 'demo.txt', media: { encrypt_query_param: 'synthetic' } },
  }));
  await state.waitFor(() => state.pushed.length === 2);
  assert.deepEqual(state.pushed.map((sent) => [sent.text, sent.items?.[0]?.file_item?.file_name]),
    [[undefined, 'demo.txt'], ['测试文件已完成', undefined]]);
  await state.waitFor(() => !existsSync(late) && !existsSync(inboxFile));
  await delay(600);
  assert.equal(state.sent.length, 0);
  assert.equal(state.pushed.length, 2);
  assert.equal(existsSync(orphan), true);
});

test('bridge does not resend an unconfirmed late reply and keeps both files', { timeout: 8000 }, async (t) => {
  const state = await bridgeFixture(t, {
    messages: [{ message_id: 252, from_user_id: 'owner', text: 'late delivery fixture',
      create_time_ms: Date.now(), context_token: 'fixture-context', item_list: [] }],
    fileReplyTimeoutMs: 120,
    sendAck: { ok: true },
  });
  await state.waitFor(() => state.stdout.includes('handled 1 message(s)'));
  const late = join(state.inbox, '..', 'outbox', '252-owner.reply.json');
  const intake = join(state.inbox, '252-owner.json');
  writeFileAtomic(late, JSON.stringify({ text: 'late result without upstream ID' }));
  await state.waitFor(() => state.stdout.includes('durable file delivery unknown'));
  await delay(1150);
  assert.equal(state.sent.length, 1);
  assert.equal(existsSync(late), true);
  assert.equal(existsSync(intake), true);
});

test('owner gets a durable task receipt before the worker writes a reply; /status reports confirmation', { timeout: 10000 }, async (t) => {
  const incoming = { message_id: 253, from_user_id: 'owner', text: 'prepare demo.txt',
    create_time_ms: Date.now(), context_token: 'fixture-context', item_list: [] };
  const state = await bridgeFixture(t, { messages: [incoming], fileReplyTimeoutMs: 800, fileAcceptAck: true, guardedFileRelay: true });
  const started = Date.now();
  await state.waitFor(() => state.sent.length > 0);
  const first = state.sent[0].text || '';
  const receipt = first.match(/F-[A-F0-9]{10}/)?.[0];
  assert.ok(receipt, 'ack contains a stable task identifier');
  assert.equal(existsSync(join(state.inbox, '253-owner.json')), true, 'the task is durable before acknowledgment');
  assert.equal(existsSync(join(state.inbox, '..', 'outbox', '253-owner.reply.json')), false);
  const wroteAt = Date.now();
  await state.replyFromMuse(253, 'prepare demo.txt', 'local file prepared');
  await state.waitFor(() => state.sent.some((s) => s.text === 'local file prepared'));
  state.incoming.push({ ...incoming, message_id: 254, text: '/status ' + receipt });
  await state.waitFor(() => state.sent.some((s) => typeof s.text === 'string' && s.text.includes('微信上游已确认') && s.text.includes(receipt)));
  assert.equal(state.sent.filter((s) => s.text === 'local file prepared').length, 1);
  t.diagnostic('loopback smoke: receipt awaited from ' + started + ', file reply observed ' + (Date.now() - wroteAt) + ' ms after writing including status');
});

test('a complete late demo.txt takes the real encrypted file upload and one confirmed send', { timeout: 14000 }, async (t) => {
  const state = await bridgeFixture(t, { messages: [], fileReplyTimeoutMs: 120, fileAcceptAck: true, guardedFileRelay: true });
  const samples = [];
  for (let i = 0; i < 5; i++) {
    const id = 300 + i;
    const task = 'prepare demo.txt ' + i;
    const plain = Buffer.from('offline synthetic artifact ' + i);
    const original = join(state.inbox, '..', 'demo-' + i + '.txt');
    const outbox = join(state.inbox, '..', 'outbox', id + '-owner.reply.json');
    const enqueueAt = Date.now();
    state.incoming.push(message(id, task));
    await state.waitFor(() => state.sent.some(s => s.text?.includes('已接单：')));
    // Do not let a receipt from an earlier iteration satisfy this case.
    await state.waitFor(() => state.sent.filter(s => s.text?.startsWith('已接单：')).length === i + 1);
    const ackAt = state.sentAt[state.sent.findLastIndex(s => s.text?.startsWith('已接单：'))];
    writeFileAtomic(outbox, '{"file_path":');
    await delay(165);
    assert.equal(state.uploads.length, i, 'partial JSON must not start an upload');
    writeFileSync(original, plain);
    const outputAt = Date.now();
    writeFileAtomic(outbox, JSON.stringify({ file_path: original, file_name: 'demo.txt' }));
    await state.waitFor(() => state.pushed.filter(s => s.items?.[0]?.file_item?.file_name === 'demo.txt').length === i + 1);
    const sentAt = state.pushedAt[i];
    assert.equal(state.uploads.length, i + 1);
    assert.equal(state.uploads[i].media_type, 3);
    assert.deepEqual(decryptAesEcb(state.readMediaFixture(i), Buffer.from(state.uploads[i].aeskey, 'hex')), plain);
    await state.waitFor(() => !existsSync(outbox));
    samples.push({ receiptMs: ackAt - enqueueAt, writtenToSendMs: sentAt - outputAt });
  }
  assert.equal(state.pushed.filter(s => s.items?.[0]?.file_item?.file_name === 'demo.txt').length, 5);
  t.diagnostic('loopback timings (not live WeChat) ' + JSON.stringify(samples));
});

test('an explicit upload refusal is failed, retains the artifact, and never calls WeChat send', { timeout: 6500 }, async (t) => {
  const state = await bridgeFixture(t, { messages: [message(401, 'prepare a file')], fileReplyTimeoutMs: 120, rejectUpload: true, guardedFileRelay: true });
  await state.waitFor(() => state.stdout.includes('handled 1 message(s)'));
  const f = join(state.inbox, '..', 'refused.txt');
  writeFileSync(f, 'synthetic fixture');
  const late = join(state.inbox, '..', 'outbox', '401-owner.reply.json');
  writeFileAtomic(late, JSON.stringify({ file_path: f }));
  await state.waitFor(() => state.stdout.includes('durable file delivery failed'));
  assert.equal(state.uploads.length, 1);
  assert.equal(state.sent.length, 0);
  assert.equal(existsSync(late), true);
});

test('guest status is silent and fake probes never emit ordinary task receipts', { timeout: 8000 }, async (t) => {
  const state = await bridgeFixture(t, { fileAcceptAck: true, messages: [
    message(571, '/status', 'guest'), message(572, '/ai test'), message(573, 'isolated fake probe'),
  ] });
  await state.waitFor(() => state.sent.some(x => x.text?.includes('【假后端测试】')));
  await delay(400);
  assert.equal(state.sent.length, 2);
  assert.equal(state.sent.every(x => x.to_user_id === 'owner' && !x.text.includes('已接单：')), true);
  assert.equal(state.hasMuseInput(573), false);
});

test('durable file failure logs a safe relay status and reason without replay or sensitive response fields', { timeout: 6500 }, async (t) => {
  const state = await bridgeFixture(t, {
    messages: [message(701, 'offline diagnostic fixture')],
    fileReplyTimeoutMs: 120,
    guardedFileRelay: true,
    pushAck(payload) {
      assert.equal(payload.items?.[0]?.file_item?.file_name, 'diagnosis.txt');
      return {
        status: 502,
        data: { ok: false, error: 'send_not_confirmed', response_text: 'fixture-private-response-body' },
      };
    },
  });
  await state.waitFor(() => state.stdout.includes('handled 1 message(s)'));
  const f = join(state.inbox, '..', 'diagnosis.txt');
  writeFileSync(f, 'diagnosis-only fixture');
  const outbox = join(state.inbox, '..', 'outbox', '701-owner.reply.json');
  writeFileAtomic(outbox, JSON.stringify({ file_path: f }));
  await state.waitFor(() => state.stdout.includes('durable file delivery unknown'));
  assert.match(state.stdout, /stage=submit http=502 reason=send_not_confirmed/);
  assert.doesNotMatch(state.stdout, /fixture-private-response-body|diagnosis\.txt|offline diagnostic fixture/);
  await delay(220);
  assert.equal(state.pushed.length, 1);
  assert.equal(state.sent.length, 0);
  assert.equal(state.uploads.length, 1);
  assert.equal(existsSync(outbox), true);
});
test('new bridge submits an ordinary owner file once via guarded push, not the old /send, and captions are separate', { timeout: 7000 }, async (t) => {
  const s = await bridgeFixture(t, {
    messages: [message(801, 'file delivery fixture')],
    fileReplyTimeoutMs: 120,
    guardedFileRelay: true,
    sendAck() {
      return { status: 502, data: { ok: false, error: 'send_not_confirmed' } };
    },
  });
  await s.waitFor(() => s.stdout.includes('handled 1 message(s)'));
  const f = join(s.inbox, '..', 'owner-artifact.txt');
  writeFileSync(f, 'fixture');
  const outbox = join(s.inbox, '..', 'outbox', '801-owner.reply.json');
  writeFileAtomic(outbox, JSON.stringify({ file_path: f, text: 'separate caption' }));
  await s.waitFor(() => s.pushed.length >= 2 || s.sent.length > 0);
  assert.equal(s.sent.length, 0, 'do not try the old route or fall back to it');
  assert.equal(s.pushed.length, 2);
  assert.equal(s.uploads.length, 1);
  assert.deepEqual(s.uploads[0].file_push_scope, s.proof, 'require safe scope before encrypt/upload');
  assert.equal(s.pushed[0].items?.[0]?.file_item?.file_name, 'owner-artifact.txt');
  assert.equal(s.pushed[0].text, undefined);
  assert.equal(s.pushed[1].text, 'separate caption');
  assert.equal(s.pushed[1].items, undefined);
  await s.waitFor(() => !existsSync(outbox));
  await delay(220);
  assert.equal(s.sent.length, 0);
  assert.equal(s.pushed.length, 2);
});

test('real CLI+relay sends an encrypted file with fresh same-chat context; ambiguous outcome never switches route', { timeout: 12000 }, async (t) => {
  for (const ambiguous of [false, true]) {
    const a = await bridgeFixture(t, {
      messages: [message(851, 'initial file task')], fileReplyTimeoutMs: 120,
      realIlink: ambiguous ? 'no_file_confirmation' : true,
    });
    await a.waitFor(() => a.stdout.includes('handled 1 message(s)'));
    a.incoming.push({ ...message(852, '/status'), context_token: 'latest-same-chat-fixture' });
    await a.waitFor(() => a.sent.length === 1);
    const localFile = join(a.inbox, '..', 'real-pipeline.txt');
    const outbox = join(a.inbox, '..', 'outbox', '851-owner.reply.json');
    writeFileSync(localFile, 'true relay core synthetic');
    writeFileAtomic(outbox, JSON.stringify({ file_path: localFile, text: 'fixture caption' }));
    await a.waitFor(() => ambiguous ? a.stdout.includes('reason=send_not_confirmed') : !existsSync(outbox));
    const upstreamMedia = a.upstream.filter(x => x.path.endsWith('/sendmessage')).map(x => x.inputs.msg)
      .filter(x => x.item_list.some(i => i.type === 4));
    assert.equal(upstreamMedia.length, 1);
    assert.equal(upstreamMedia[0].context_token, 'latest-same-chat-fixture');
    assert.equal(upstreamMedia[0].item_list.length, 1);
    assert.equal(upstreamMedia[0].item_list[0].file_item.file_name, 'real-pipeline.txt');
    assert.equal(a.uploads.length, 1);
    assert.equal(a.pushed.length, ambiguous ? 1 : 2);
    assert.equal(a.sent.length, 1, 'only the /status answer uses normal /send');
    assert.equal(existsSync(outbox), ambiguous);
    await delay(220);
    assert.equal(a.pushed.length, ambiguous ? 1 : 2);
  }
});

test('real CLI+relay refuse another session before CDN upload or push', { timeout: 9000 }, async (t) => {
  const a = await bridgeFixture(t, {
    messages: [message(854, 'original private session')], fileReplyTimeoutMs: 120, realIlink: true,
  });
  await a.waitFor(() => a.stdout.includes('handled 1 message(s)'));
  a.incoming.push({ ...message(855, '/status'), session_id: 'not-the-original', context_token: 'wrong-chat-fixture' });
  await a.waitFor(() => a.sent.length === 1);
  const localFile = join(a.inbox, '..', 'do-not-deliver.txt');
  const outbox = join(a.inbox, '..', 'outbox', '854-owner.reply.json');
  writeFileSync(localFile, 'wrong session fixture');
  writeFileAtomic(outbox, JSON.stringify({ file_path: localFile }));
  await a.waitFor(() => a.stdout.includes('stage=upload_url http=409 reason=file_context_unverified'));
  assert.equal(a.pushed.length, 0);
  assert.equal(a.sent.length, 1);
  assert.equal(a.upstream.filter(x => x.path.endsWith('/getuploadurl')).length, 0);
  assert.equal(existsSync(outbox), true);
});

test('legacy relay without verified private-chat scope keeps the file unsent', { timeout: 7000 }, async (t) => {
  const a = await bridgeFixture(t, { messages: [message(856, 'old relay fixture')], fileReplyTimeoutMs: 120 });
  await a.waitFor(() => a.stdout.includes('handled 1 message(s)'));
  const file = join(a.inbox, '..', 'legacy-kept.txt');
  const outbox = join(a.inbox, '..', 'outbox', '856-owner.reply.json');
  writeFileSync(file, 'no private context owner proof');
  writeFileAtomic(outbox, JSON.stringify({ file_path: file }));
  await a.waitFor(() => a.stdout.includes('stage=prepare http=none reason=file_context_unverified'));
  assert.equal(a.uploads.length, 0);
  assert.equal(a.pushed.length, 0);
  assert.equal(a.sent.length, 0);
  assert.equal(existsSync(outbox), true);
});

test('guarded separate sends still enforce the total attachment limit before uploading anything', { timeout: 6500 }, async (t) => {
  const a = await bridgeFixture(t, { messages: [message(857, 'too many files')], fileReplyTimeoutMs: 120, guardedFileRelay: true });
  await a.waitFor(() => a.stdout.includes('handled 1 message(s)'));
  const outbox = join(a.inbox, '..', 'outbox', '857-owner.reply.json');
  writeFileAtomic(outbox, JSON.stringify({ items: Array.from({ length: 5 }, (_, n) =>
    ({ type: 4, file_item: { file_name: 'offline-' + n, media: { encrypt_query_param: 'fixture' } } })) }));
  await a.waitFor(() => a.stdout.includes('stage=prepare http=none reason=too_many_attachments'));
  assert.equal(a.uploads.length + a.sent.length + a.pushed.length, 0);
  assert.equal(existsSync(outbox), true);
});


async function fileTaskId(state) {
  await state.waitFor(() => state.sent.some(x => /已接单：F-/.test(x.text)));
  return state.sent.find(x => /已接单：F-/.test(x.text)).text.match(/F-[A-F0-9]{10}/)[0];
}

function writeArtifact(state, id, name) {
  const artifact = join(state.inbox, '..', name);
  const outbox = join(state.inbox, '..', 'outbox', id + '-owner.reply.json');
  writeFileSync(artifact, 'offline synthetic body');
  writeFileAtomic(outbox, JSON.stringify({ file_path: artifact, file_name: name }));
  return outbox;
}

test('real bridge CLI accepts only the original private chat cancel and can stop a pending upload before send', { timeout: 12000 }, async t => {
  let unhold;
  const gate = new Promise(resolve => { unhold = resolve; });
  const state = await bridgeFixture(t, {
    messages: [message(910, 'offline long task')], fileAcceptAck: true,
    guardedFileRelay: true, beforeUploadReply() { return gate; },
  });
  try {
    const id = await fileTaskId(state);
    const output = writeArtifact(state, 910, 'fixture-cancel-during-upload.txt');
    await state.waitFor(() => state.uploads.length === 1);
    state.incoming.push(message(911, '/cancel ' + id, 'guest'));
    state.incoming.push({ ...message(912, '/cancel ' + id), file_push_scope: {
      ...state.proof, conversation: 'c'.repeat(64),
    } });
    await state.waitFor(() => state.sent.some(x => /没有找到/.test(x.text)));
    assert.ok(state.sent.every(x => x.to_user_id === 'owner'));
    assert.ok(state.sent.every(x => !/已停止等待/.test(x.text)));
    state.incoming.push(message(913, '/cancel ' + id));
    await state.waitFor(() => state.sent.some(x => /已停止等待.*可能仍在执行/.test(x.text)));
    unhold();
    await state.waitFor(() => !existsSync(join(state.inbox, '910-owner.json')));
    await delay(350);
    assert.equal(state.pushed.length, 0);
    assert.equal(state.mediaUploadCount(), 0, 'no CDN upload starts after cancel if the upload URL was still pending');
    assert.equal(existsSync(output), true);
    assert.equal(existsSync(join(state.inbox, '913-owner.json')), false, 'control must not reach Muse inbox');
    state.incoming.push(message(914, '/status ' + id));
    await state.waitFor(() => state.sent.filter(x => /已停止等待/.test(x.text)).length === 2);
  } finally { unhold(); }
});

test('real bridge CLI records the submission boundary and survives a crash without a resend', { timeout: 14000 }, async t => {
  let unhold;
  const gate = new Promise(resolve => { unhold = resolve; });
  const state = await bridgeFixture(t, {
    messages: [message(920, 'offline interrupted submission')], fileAcceptAck: true,
    guardedFileRelay: true, beforePushReply() { return gate; },
  });
  try {
    const id = await fileTaskId(state);
    const output = writeArtifact(state, 920, 'fixture-interrupted.txt');
    await state.waitFor(() => state.pushed.length === 1);
    state.incoming.push(message(921, '/cancel ' + id));
    await state.waitFor(() => state.sent.some(x => /已开始向微信提交.*不能撤回/.test(x.text)));
    await state.stopBridge();
    unhold();
    state.startBridge();
    state.incoming.push(message(922, '/status ' + id));
    await state.waitFor(() => state.sent.some(x => /发送结果不明.*不自动重发/.test(x.text)));
    await delay(400);
    assert.equal(state.pushed.length, 1);
    assert.equal(state.uploads.length, 1);
    assert.equal(existsSync(output), true);
  } finally { unhold(); }
});

test('real bridge CLI picks up output written while offline, then does not replay a confirmed delivery on restart', { timeout: 14000 }, async t => {
  const state = await bridgeFixture(t, {
    messages: [message(930, 'offline producer-style file task')], fileAcceptAck: true,
    guardedFileRelay: true,
  });
  const id = await fileTaskId(state);
  await state.stopBridge();
  const output = writeArtifact(state, 930, 'fixture-completed-offline.txt');
  state.startBridge();
  await state.waitFor(() => state.pushed.length === 1 && !existsSync(output));
  await state.stopBridge();
  state.startBridge();
  state.incoming.push(message(931, '/status ' + id));
  await state.waitFor(() => state.sent.some(x => /已完成.*微信上游已确认/.test(x.text)));
  assert.equal(state.pushed.length, 1);
  assert.equal(state.uploads.length, 1);
});
