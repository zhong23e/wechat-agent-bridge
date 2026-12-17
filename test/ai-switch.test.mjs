import test from 'node:test';
import assert from 'node:assert/strict';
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
  messages, onPoll = () => {}, mergeWindowMs = 100, preSendRecheck = true, deepSeekFixture = false,
}) {
  const dir = mkdtempSync(join(tmpdir(), 'wechat-ai-cli-fixture-'));
  const state = { incoming: [...messages], sent: [], polls: [], ownerReads: 0, stdout: '', stderr: '' };
  const relay = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const payload = chunks.length ? JSON.parse(Buffer.concat(chunks)) : {};
    let reply;
    switch (req.url) {
      case '/poll':
        state.polls.push(payload);
        await onPoll(payload, state);
        reply = { ok: true, received: state.incoming.length, inbox_size: state.incoming.length };
        break;
      case '/inbox?ack=1': reply = { ok: true, messages: state.incoming.splice(0) }; break;
      case '/whoami': state.ownerReads++; reply = { ok: true, owner_user_id: 'owner' }; break;
      case '/send': state.sent.push(payload); reply = { ok: true, message_id: 100 + state.sent.length }; break;
      default: res.statusCode = 404; reply = { ok: false };
    }
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify(reply));
  });
  relay.listen(0, '127.0.0.1');
  await once(relay, 'listening');
  const capture = join(dir, 'deepseek-requests.jsonl');
  const preload = join(dir, 'offline-network.cjs');
  writeFileSync(preload, [
    "const fs = require('node:fs');",
    'const realFetch = globalThis.fetch;',
    'globalThis.fetch = async (url, options) => {',
    "  if (url === 'https://api.deepseek.com/chat/completions' && process.env.FIXTURE_DEEPSEEK === '1') {",
    "    fs.appendFileSync(process.env.FIXTURE_CAPTURE, options.body + '\\n');",
    "    return new Response(JSON.stringify({ choices: [{ message: { content: 'pong fixture' } }], usage: { prompt_tokens: 17, completion_tokens: 4 } }));",
    '  }',
    "  if (String(url).startsWith(process.env.RELAY_URL + '/')) return realFetch(url, options);",
    "  throw new Error('Non-loopback network disabled in CLI test');",
    '};',
  ].join('\n'));
  state.deepSeekRequestBodies = () => existsSync(capture)
    ? readFileSync(capture, 'utf8').trim().split('\n').map(JSON.parse) : [];
  const child = spawn(process.execPath, ['-r', preload, fileURLToPath(new URL('../scripts/bridge.mjs', import.meta.url))], {
    cwd: dir,
    windowsHide: true,
    env: {
      ...process.env,
      NODE_OPTIONS: '',
      DEEPSEEK_API_KEY: deepSeekFixture ? 'fixture-only-not-a-key' : '',
      FIXTURE_DEEPSEEK: deepSeekFixture ? '1' : '0',
      FIXTURE_CAPTURE: capture,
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
      FILE_REPLY_TIMEOUT_MS: '3000',
      MAX_REPLY_CHARS: '1800',
      POLL_NIGHT_SLEEP_MS: '0',
      POLL_MS: '15',
      MERGE_WINDOW_MS: String(mergeWindowMs),
    },
  });
  child.stdout.setEncoding('utf8').on('data', (s) => { state.stdout += s; });
  child.stderr.setEncoding('utf8').on('data', (s) => { state.stderr += s; });
  const closed = once(child, 'close');
  closed.catch(() => {});
  t.after(async () => {
    child.kill();
    await closed.catch(() => {});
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

