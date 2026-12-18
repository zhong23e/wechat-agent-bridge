import { webcrypto } from 'node:crypto';
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRelay } from '../src/relay-core.mjs';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { ProcessedStore, processBatch } from '../scripts/bridge.mjs';
import { createAiTestSwitch, queuedAt, queuedMonotonicAt, replayed } from '../src/ai-switch.mjs';
import { writeFileAtomic } from '../src/fs-utils.mjs';
import { createDeepSeekPilot } from '../adapters/deepseek-pilot.mjs';
import { createDurableFileInboxAdapter } from '../adapters/durable-file-inbox.mjs';
import { decryptAesEcb, encryptAesEcb } from '../src/media.mjs';

function message(id, text, sender = 'owner') {
  return { message_id: id, create_time_ms: id, text, from_user_id: sender, context_token: 'fixture' };
}

function harness({ attempted = new ProcessedStore(null), verifiedChat = false, ...opts } = {}) {
  const scope = {binding:'a'.repeat(64),conversation:'b'.repeat(64)};
  const replies = [];
  const muse = [];
  const index = [];
  const logs = [];
  const config = {
    adapter: { async onMessage(msg) { muse.push(msg.text); return { text: 'Muse accepted the message' }; } },
    sendReply: async (msg, reply) => { replies.push({ id: msg.message_id, text: reply.text }); },
    ownerUserId: 'owner',
    lateFileScope: verifiedChat ? {owner:'owner',botTail:'fixture-bot',fileBinding:scope.binding} : null,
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
    run: (messages) => processBatch(verifiedChat ? messages.map(m=>({file_push_scope:scope,...m})) : messages, config),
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

test('fake probe elapsed stages do not inherit a wall clock correction',async()=>{
  const wall=[510,100],mono=[21,51];
  const h=harness({now:()=>wall.shift(),monotonicNow:()=>mono.shift()});
  const input={...message(46,'offline clipped clock'),[queuedAt]:600,[queuedMonotonicAt]:12};
  await h.run([message(45,'/ai test'),input]);
  const [trace]=h.traces();
  assert.equal(trace.status,'confirmed');
  assert.equal(trace.model_started_at_ms,510);
  assert.equal(trace.sent_to_wechat_at_ms,100);
  assert.deepEqual(trace.elapsed_ms,{queued_to_backend_start:9,backend_start_to_confirmed:30,queued_to_confirmed:39});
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
  assert.deepEqual(h.muse, ['not a test', 'older retry', 'older persisted message', 'fresh ordinary']);
  assert.deepEqual(h.replies.map((x) => x.id), [2, 3, 4, 5, 6, 7]);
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
  messages, onPoll = () => {}, mergeWindowMs = 100, wallClockJumpOnPeek = 0, wallClockJumpAfterAck = 0, preSendRecheck = true, deepSeekFixture = false, fileReplyTimeoutMs = 3000, sendAck = null, fileAcceptAck = false, rejectUpload = false, guardedFileRelay = false, pushAck = null, realIlink = false,
  beforeUploadReply = async () => {}, beforePushReply = async () => {}, beforeRelay = async () => {},
  beforeStorePut = async () => {}, adapterMode = 'file', webhookStatus = 403, dropFirstWebhookResponse = false,
  webhookText = 'duplicate synthetic result', dropSendResponseAt = 0, mediaDownloadFixture = null, mediaConcurrency = 1, mediaEnabledSetting = undefined,
  webhookBodyMode = 'json', failQuoteWriteFor = '', countQuoteWrites = false, quoteCacheDays = 30, quoteFileSeed = null, failDurableConfirmRenames = 0, failInboundMediaWrite = false, failPendingSenderWrite = false, failDeadLetter = false, webhookResponses = null, manualReplay = [], beforeWebhookReply = async () => {}, fixtureQueueText = null, fixtureGracefulAfterInbox = false, traceRelayPolicy = false, webhookOutputRoot = false, enableTyping = false, relayDeadlineFixture = false, failWatchdogWrites = false, failSessionAlertWrite = false, fixtureOutboxBaselineId = '', pendingSenderSeed = null, fixtureFileClockId = '', fixtureArtifactClockName = '', fixtureLateScopeClock = false, fixtureReplyReadId = '',
}) {
  const dir = mkdtempSync(join(tmpdir(), 'wechat-ai-cli-fixture-'));
  const outputRoot=join(dir,'fixture-webhook-out');
  if(webhookOutputRoot)mkdirSync(outputRoot);
  const proof = { binding: 'a'.repeat(64), conversation: 'b'.repeat(64) };
  const state = { incoming: [...messages], sent: [], sentAt: [], pushed: [], pushedAt: [], uploads: [], polls: [], ownerReads: 0, stdout: '', stderr: '', proof };
  const fixtureJSON = (basename,fallback) => {
    const path = join(dir,'bindings','default',basename);
    return existsSync(path) ? JSON.parse(readFileSync(path,'utf8')) : fallback;
  };
  state.deadLetters = () => fixtureJSON('.dead-letter.json', []);
  state.dispatchEvidence = () => fixtureJSON('.run/requeue-dispatch.json', null);
  const holdsDir=join(dir,'bindings','default','.run','requeue-shutdown');
  state.shutdownHolds=()=>existsSync(holdsDir)?readdirSync(holdsDir).filter(f=>f.endsWith('.json')).map(f=>JSON.parse(readFileSync(join(holdsDir,f),'utf8'))):[];
  state.queueText=()=>readFileSync(join(dir,'bindings','default','.requeue.json'),'utf8');
  state.quoteEntries = () => fixtureJSON('.quote-index.json', {});
  state.rawQuoteEntries = () => readFileSync(join(dir,'bindings','default','.quote-index.json'),'utf8');
  if(pendingSenderSeed!==null){
    const base=join(dir,'bindings','default');mkdirSync(base,{recursive:true});
    writeFileSync(join(base,'.pending-senders.json'),pendingSenderSeed);
  }
  if(quoteFileSeed){
    const base=join(dir,'bindings','default');mkdirSync(base,{recursive:true});
    writeFileSync(join(base,'.quote-index.json'),typeof quoteFileSeed==='string'?quoteFileSeed:JSON.stringify(quoteFileSeed));
  }
  const bot = 'offline-robot-1@im.bot';
  const token = 'fixture-not-a-credential';
  state.upstream = [];
  state.webhookCalls = [];
  state.webhookAttempts = [];
  state.mediaDownloadRequests = [];
  const db = new Map([['session', JSON.stringify({
    bot_token: 'offline-bot-credential-fixture', ilink_user_id: 'owner', ilink_bot_id: bot,
  })]]);
  state.relayInbox = () => JSON.parse(db.get('inbox') || '[]');
  state.changeRelaySession = () => {
    const session = JSON.parse(db.get('session'));
    db.set('session', JSON.stringify({ ...session, bot_token: 'different offline session' }));
  };
  const core = realIlink && createRelay({
    cryptoImpl: webcrypto,
    store: {
      get: async key => db.get(key) ?? null,
      put: async (key, value) => { await beforeStorePut(key, value, state); db.set(key, value); },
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
      if (path.endsWith('/getconfig')) return Response.json({ret:0,typing_ticket:'offline-typing-'+state.upstream.filter(x=>x.path.endsWith('/getconfig')).length});
      if (path.endsWith('/sendtyping')) return Response.json({ret:0});
      if (path.endsWith('/sendmessage')) {
        if (realIlink === 'no_file_confirmation' && inputs.msg.item_list.some(i => i.type === 4)) return Response.json({ ret: 0 });
        if (realIlink === 'second_bundle_no_receipt' && inputs.msg.item_list.some(i => i.file_item?.file_name === 'fixture-b.txt')) return Response.json({ ret: 0 });
        if (realIlink === 'bundle_duplicate_receipt' && inputs.msg.item_list.some(i => i.type === 4)) return Response.json({ ret: 0, message_id: 8051 });
        return Response.json({ ret: 0, message_id: 900 + state.upstream.length });
      }
      assert.fail('Unexpected fake iLink request ' + path);
    },
  });
  const relay = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const payload = chunks.length ? JSON.parse(Buffer.concat(chunks)) : {};
    if (core && req.url !== '/fixture-webhook') {
      if (req.url === '/send') state.sent.push(payload);
      if (req.url === '/push') state.pushed.push(payload);
      if (req.url === '/media/upload_url') state.uploads.push(payload);
      const override = await beforeRelay(req.url, payload, state);
      const outcome = override ?? await core.handle(new Request('http://fake-relay' + req.url, {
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
      case '/fixture-download': {
        assert.equal(typeof mediaDownloadFixture,'function');
        const range=req.headers.range ?? null;
        state.mediaDownloadRequests.push(range);
        const chunk=await mediaDownloadFixture(range,state,req.headers['if-range']??null,req.headers['x-fixture-media']??null);
        res.statusCode=chunk.status;
        if(chunk.range) res.setHeader('content-range',chunk.range);
        if(chunk.tag) res.setHeader('etag',chunk.tag);
        res.setHeader('content-length',chunk.body.length);
        res.end(chunk.body);
        return;
      }
      case '/fixture-webhook':
        state.webhookAttempts.push({id:req.headers['x-relay-delivery-id'],attempt:req.headers['x-relay-attempt']});
        state.webhookCalls.push(payload);
        await beforeWebhookReply(payload, state);
        if (dropFirstWebhookResponse && state.webhookCalls.length === 1) {
          req.socket.destroy();
          return;
        }
        const override = webhookResponses?.[payload.text];
        if (override) {
          for(const [header,value] of Object.entries(override.headers ?? {}))res.setHeader(header,value);
          res.statusCode = override.status;
          if (Array.isArray(override.rawChunks)) {
            res.setHeader('content-type','application/json');
            for(const chunk of override.rawChunks) { res.write(chunk); await delay(15); }
            res.end(); return;
          }
          reply = override.data; break;
        }
        res.statusCode = webhookStatus;
        if (webhookBodyMode === 'oversized-stream') {
          res.setHeader('content-type','application/json');
          res.write('{"ignored":"' + 'x'.repeat(1024*1024));
          res.end('y'.repeat(1024*1024) + '","text":"offline short reply in oversized body"}');
          return;
        }
        if (webhookBodyMode === 'drop-body') {
          res.writeHead(200,{'content-type':'application/json','content-length':'256'});
          res.write('{"text":',()=>{setTimeout(()=>res.destroy(),40);});
          return;
        }
        if (webhookBodyMode === 'empty' || webhookBodyMode === 'malformed') {
          res.setHeader('content-type','application/json');
          res.end(webhookBodyMode === 'empty' ? '' : '{"text":');
          return;
        }
        reply = webhookStatus === 200 ? { text: webhookText } : { error: 'synthetic web rejection' };
        break;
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
        if (state.sent.length === dropSendResponseAt) { req.socket.destroy(); return; }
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
  const policyPath = join(dir, 'relay-request-policy');
  const quoteFault = join(dir,'injected-quote-io-failure');
  const quoteWrites=join(dir,'count-quote-writes');
  const replyReads=join(dir,'count-malformed-reply-opens');
  state.replyReads=()=>existsSync(replyReads)?readFileSync(replyReads,'utf8').length:0;
  const quoteRead=join(dir,'read-quote-while-off');
  state.disabledQuoteWasRead=()=>existsSync(quoteRead);
  state.quoteWrites=()=>existsSync(quoteWrites)?readFileSync(quoteWrites,'utf8').length:0;
  state.quoteFaultObserved = () => existsSync(quoteFault);
  const lateFault=join(dir,'injected-late-confirm-failure');
  const allowLateCommit=join(dir,'allow-late-confirm-commit');
  state.allowLateCommit=()=>writeFileSync(allowLateCommit,'yes');
  state.lateConfirmFaults=()=>existsSync(lateFault)?readFileSync(lateFault,'utf8').length:0;
  state.actualLateRenameErrors=()=>existsSync(lateFault+'.infrastructure')?readFileSync(lateFault+'.infrastructure','utf8').trim().split('\n'):[];
  const deadFault = join(dir,'injected-dead-letter-failure');
  const watchdogFault = join(dir,'injected-watchdog-failure');
  const watchdogHealthy = join(dir,'allow-watchdog-write');
  const sessionAlertFault=join(dir,'injected-session-alert-failure');
  state.sessionAlertFaultObserved=()=>existsSync(sessionAlertFault);
  state.watchdogFaultObserved = () => existsSync(watchdogFault);
  state.allowWatchdogWrite = () => writeFileSync(watchdogHealthy,'allow');
  const deadHealthy = join(dir,'allow-dead-letter-writes');
  state.deadFaultObserved = () => existsSync(deadFault);
  state.allowDeadLetterWrite = () => writeFileSync(deadHealthy,'allow');
  writeFileSync(preload, [
    "const fs = require('node:fs');",
    "const realRename = fs.renameSync, path = require('node:path'); let lateFailures = 0;",
    "const readQuoteFixture=fs.readFileSync;fs.readFileSync=function(file,...rest){",
    "  if(process.env.QUOTE_CACHE_DAYS==='0'&&String(file).endsWith('.quote-index.json'))fs.writeFileSync(process.env.FIXTURE_QUOTE_READ,'read');",
    "  return readQuoteFixture.call(this,file,...rest);};",
    "fs.renameSync = function(source,target) {",
    "  if(process.env.FIXTURE_PENDING_WRITE_FAILURE==='1'&&String(target).endsWith('.pending-senders.json'))throw Object.assign(Error('fixture-private pending writer fault'),{code:'EIO'});",
    "  if(process.env.FIXTURE_MEDIA_WRITE_FAILURE==='1'&&/^inbound-[a-f0-9-]+\\.txt$/.test(path.basename(target))){",
    "    throw Object.assign(Error('offline-fs-private-marker and private storage path'),{code:'EACCES'});",
    "  }",
    "  if(lateFailures<Number(process.env.FIXTURE_LATE_CONFIRM_COUNT)&&!fs.existsSync(process.env.FIXTURE_ALLOW_LATE_CONFIRM)&&path.basename(target)==='index.json'&&path.basename(path.dirname(target))==='file-delivery'){",
    "    const draft=JSON.parse(fs.readFileSync(source,'utf8'));",
    "    if(draft.some(row=>row.state==='confirmed')){lateFailures++;fs.appendFileSync(process.env.FIXTURE_LATE_CONFIRM_PATH,'.');",
    "      throw Object.assign(Error('offline journal sharing failure'),{code:'EBUSY'});}",
    "  }",
    "  if(process.env.FIXTURE_SESSION_ALERT_FAIL==='1' && String(target).endsWith('.session-alert.json')) {",
    "    fs.writeFileSync(process.env.FIXTURE_SESSION_ALERT_FAULT,'triggered');",
    "    const error=new Error('fixture-private-session-alert-write-failure');error.code='EIO';throw error;",
    "  }",
    "  if(process.env.FIXTURE_WATCHDOG_FAIL==='1' && String(target).endsWith('.watchdog.json') && !fs.existsSync(process.env.FIXTURE_WATCHDOG_HEALTHY)) {",
    "    fs.writeFileSync(process.env.FIXTURE_WATCHDOG_FAULT,'triggered');",
    "    const error=new Error('fixture-private-watchdog-write-failure');error.code='EIO';throw error;",
    "  }",
    "  if (process.env.FIXTURE_DEAD_FAIL === '1' && String(target).endsWith('.dead-letter.json') && !fs.existsSync(process.env.FIXTURE_DEAD_HEALTHY)) {",
    "    fs.writeFileSync(process.env.FIXTURE_DEAD_FAULT,'triggered');",
    "    const error = new Error('fixture-private-dead-letter-write-failure'); error.code='EIO'; throw error;",
    "  }",
    "  const id = process.env.FIXTURE_QUOTE_FAULT_ID;",
    "  if (id && String(target).endsWith('.quote-index.json') && !fs.existsSync(process.env.FIXTURE_QUOTE_FAULT)) {",
    "    const contents = JSON.parse(fs.readFileSync(source,'utf8'));",
    "    if (Object.hasOwn(contents,id)) {",
    "      fs.writeFileSync(process.env.FIXTURE_QUOTE_FAULT,'triggered');",
    "      const error = new Error('fixture outbound quote write failed'); error.code='EIO'; throw error;",
    "    }",
    "  }",
    "  let renamed;try{renamed=realRename.call(this,source,target);}",
    "  catch(error){if(Number(process.env.FIXTURE_LATE_CONFIRM_COUNT)>0&&path.basename(target)==='index.json'&&path.basename(path.dirname(target))==='file-delivery')",
    "    fs.appendFileSync(process.env.FIXTURE_LATE_CONFIRM_PATH+'.infrastructure',String(error.code||'unknown')+'\\n');throw error;}",
    "  if(process.env.FIXTURE_QUOTE_WRITES && String(target).endsWith('.quote-index.json'))fs.appendFileSync(process.env.FIXTURE_QUOTE_WRITES,'.');",
    "  return renamed;",
    "};",
    "const baselineLstat=fs.lstatSync, fileUnshiftedNow=Date.now;let didFailBaseline=false, replyChecks=0, fileClockOffset=0;if(process.env.FIXTURE_FILE_CLOCK_ID||process.env.FIXTURE_ARTIFACT_CLOCK_NAME)Date.now=()=>fileUnshiftedNow()+fileClockOffset;",
    "fs.lstatSync=(path,...args)=>{if(process.env.FIXTURE_ARTIFACT_CLOCK_NAME&&String(path).endsWith(process.env.FIXTURE_ARTIFACT_CLOCK_NAME)&&++replyChecks===1){setTimeout(()=>{fileClockOffset=-60000;fs.writeFileSync(process.env.FIXTURE_PEEK_CLOCK_MARKER,'clock correction during attachment stability');},35);}if(process.env.FIXTURE_FILE_CLOCK_ID&&String(path).endsWith(process.env.FIXTURE_FILE_CLOCK_ID+'-owner.reply.json')&&++replyChecks===1){setTimeout(()=>{fileClockOffset=-60000;fs.writeFileSync(process.env.FIXTURE_PEEK_CLOCK_MARKER,'clock correction inside File Agent wait');},35);}if(!didFailBaseline&&process.env.FIXTURE_OUTBOX_BASELINE_ID&&String(path).endsWith(process.env.FIXTURE_OUTBOX_BASELINE_ID+'-owner.reply.json')){didFailBaseline=true;const error=Error('offline local metadata error');error.code='EIO';throw error;}return baselineLstat(path,...args);};",
    "const originalOpen=fs.openSync;fs.openSync=(name,...args)=>{if(process.env.FIXTURE_REPLY_READ_ID&&String(name).endsWith(process.env.FIXTURE_REPLY_READ_ID+'-owner.reply.json'))fs.appendFileSync(process.env.FIXTURE_REPLY_READS,'.');return originalOpen(name,...args);};",
    "require('node:module').syncBuiltinESMExports();",
    'const realFetch = globalThis.fetch; let scheduledStop=false;let clockShifted=false, ackRefused=false;const unshiftedNow=Date.now;',
    'const nativeTimeout = AbortSignal.timeout.bind(AbortSignal);',
    "if(process.env.FIXTURE_RELAY_DEADLINES==='1')AbortSignal.timeout=(ms)=>nativeTimeout([22000,105000].includes(ms)?230:ms);",
    'globalThis.fetch = async (url, options) => {',
    "  if(process.env.FIXTURE_LATE_SCOPE_CLOCK==='1' && !clockShifted && String(url)===process.env.RELAY_URL+'/whoami'){",
    "    const result=await realFetch(url,options);if(result.status===503){clockShifted=true;setTimeout(()=>{Date.now=()=>unshiftedNow()-60000;fs.writeFileSync(process.env.FIXTURE_PEEK_CLOCK_MARKER,'late scope wall clock rewind');},80);}return result;",
    "  }",
    "  const shiftAfterAck=Number(process.env.FIXTURE_ACK_CLOCK_SHIFT||0);",
    "  if (shiftAfterAck && String(url)===process.env.RELAY_URL+'/inbox/ack') {",
    "    const result=await realFetch(url,options);if(result.status===503)ackRefused=true;return result;",
    "  }",
    "  if (shiftAfterAck && ackRefused && !clockShifted && String(url)===process.env.RELAY_URL+'/poll') {",
    "    clockShifted=true; fs.writeFileSync(process.env.FIXTURE_PEEK_CLOCK_MARKER,'post-ACK clock shift');Date.now=()=>unshiftedNow()+shiftAfterAck;",
    "  }",
    "  if (!clockShifted && process.env.FIXTURE_PEEK_CLOCK_SHIFT && String(url)===process.env.RELAY_URL+'/poll' && options?.body && JSON.parse(options.body).peek===true) {",
    "    clockShifted=true;fs.writeFileSync(process.env.FIXTURE_PEEK_CLOCK_MARKER,'clock shift applied');Date.now=()=>unshiftedNow()+Number(process.env.FIXTURE_PEEK_CLOCK_SHIFT);",
    "  }",
    "  if (url === 'https://api.deepseek.com/chat/completions' && process.env.FIXTURE_DEEPSEEK === '1') {",
    "    fs.appendFileSync(process.env.FIXTURE_CAPTURE, options.body + '\\n');",
    "    const shape=process.env.FIXTURE_DEEPSEEK_RESPONSE;",
    "    const answer=shape==='large-answer'?'synthetic-oversize-answer'.repeat(500):'pong fixture';",
    "    const extra=shape==='large-body'?{ignored:'x'.repeat(70000)}:{};",
    "    return new Response(JSON.stringify({ ...extra, choices: [{ message: { content: answer } }], usage: { prompt_tokens: 17, completion_tokens: 4 } }));",
    '  }',
    "  if (String(url).startsWith('https://novac2c.cdn.weixin.qq.com/c2c/upload?')) {",
    "    fs.appendFileSync(process.env.FIXTURE_MEDIA_CAPTURE, JSON.stringify(Buffer.from(options.body).toString('base64')) + '\\n');",
    "    return new Response('', { status: 200, headers: { 'x-encrypted-param': 'offline-fixture-confirmed' } });",
    "  }",
    "  if (process.env.FIXTURE_DOWNLOAD === '1' && String(url).startsWith('https://novac2c.cdn.weixin.qq.com/c2c/download?')) {",
    "    const tag=new URL(url).searchParams.get('encrypted_query_param');\n        return realFetch(process.env.RELAY_URL + '/fixture-download',{...options,headers:{...options.headers,'x-fixture-media':tag}});",
    "  }",
    "  if (process.env.FIXTURE_GRACEFUL_AFTER_INBOX==='1' && String(url).endsWith('/inbox?ack=1')) {",
    "    const response=await realFetch(url,options);",
    "    const data=await response.clone().json();",
    "    if(!scheduledStop && data.messages?.length){scheduledStop=true;setTimeout(()=>process.emit('SIGTERM'),30);}",
    "    return response;",
    "  }",
    "  if (String(url).startsWith(process.env.RELAY_URL + '/')) {",
    "    if(process.env.FIXTURE_POLICY_TRACE) fs.appendFileSync(process.env.FIXTURE_POLICY_TRACE,new URL(url).pathname+':'+String(options?.redirect)+'\\n');",
    "    return realFetch(url, options);",
    "  }",
    "  throw new Error('Non-loopback network disabled in CLI test');",
    '};',
  ].join('\n'));
  state.deepSeekRequestBodies = () => existsSync(capture)
    ? readFileSync(capture, 'utf8').trim().split('\n').map(JSON.parse) : [];
  if(fixtureQueueText!==null)writeFileAtomic(join(dir,'bindings','default','.requeue.json'),fixtureQueueText);
  else if(manualReplay.length)writeFileAtomic(join(dir,'bindings','default','.requeue.json'),JSON.stringify(manualReplay));
  const spawnBridge = () => spawn(process.execPath, ['-r', preload, fileURLToPath(new URL('../scripts/bridge.mjs', import.meta.url))], {
    cwd: dir,
    windowsHide: true,
    env: {
      ...process.env,
      NODE_OPTIONS: '',
      DEEPSEEK_API_KEY: deepSeekFixture ? 'fixture-only-not-a-key' : '',
      FIXTURE_PEEK_CLOCK_SHIFT: wallClockJumpOnPeek ? String(wallClockJumpOnPeek) : '',
      FIXTURE_ACK_CLOCK_SHIFT: wallClockJumpAfterAck ? String(wallClockJumpAfterAck) : '',
      FIXTURE_PEEK_CLOCK_MARKER: join(dir,'peek-clock-shifted'),
      FIXTURE_DEEPSEEK: deepSeekFixture ? '1' : '0',
      FIXTURE_DEEPSEEK_RESPONSE: typeof deepSeekFixture === 'string' ? deepSeekFixture : '',
      FIXTURE_OUTBOX_BASELINE_ID: fixtureOutboxBaselineId,
      FIXTURE_FILE_CLOCK_ID: fixtureFileClockId,
      FIXTURE_ARTIFACT_CLOCK_NAME: fixtureArtifactClockName,
      FIXTURE_LATE_SCOPE_CLOCK: fixtureLateScopeClock ? '1' : '',
      FIXTURE_REPLY_READ_ID: fixtureReplyReadId, FIXTURE_REPLY_READS: replyReads,
      FIXTURE_CAPTURE: capture,
      FIXTURE_MEDIA_CAPTURE: mediaCapture,
      FIXTURE_QUOTE_FAULT: quoteFault,
      FIXTURE_QUOTE_WRITES: countQuoteWrites?quoteWrites:'',
      FIXTURE_QUOTE_READ: quoteRead, QUOTE_CACHE_DAYS: String(quoteCacheDays),
      FIXTURE_LATE_CONFIRM_COUNT: String(failDurableConfirmRenames), FIXTURE_LATE_CONFIRM_PATH: lateFault, FIXTURE_ALLOW_LATE_CONFIRM: allowLateCommit,
      FIXTURE_QUOTE_FAULT_ID: failQuoteWriteFor,
      FIXTURE_DEAD_FAIL:failDeadLetter?'1':'0',FIXTURE_DEAD_FAULT:deadFault,FIXTURE_DEAD_HEALTHY:deadHealthy,
      FIXTURE_WATCHDOG_FAIL:failWatchdogWrites?'1':'0',FIXTURE_WATCHDOG_FAULT:watchdogFault,FIXTURE_WATCHDOG_HEALTHY:watchdogHealthy,
      FIXTURE_GRACEFUL_AFTER_INBOX:fixtureGracefulAfterInbox?'1':'0',
      FIXTURE_POLICY_TRACE:traceRelayPolicy?policyPath:'',
      HTTP_PROXY: '',
      HTTPS_PROXY: '',
      ALL_PROXY: '',
      NO_PROXY: '127.0.0.1',
      BINDING: 'default',
      ADAPTER: adapterMode,
      WEBHOOK_URL: 'http://127.0.0.1:' + relay.address().port + '/fixture-webhook',
      WEBHOOK_OUTPUT_DIR: webhookOutputRoot ? outputRoot : '',
      MUSE_WECHAT_RELAY_DIR: dir,
      FILE_BRIDGE_DIR: join(dir, 'file-fixture'),
      RELAY_URL: 'http://127.0.0.1:' + relay.address().port,
      RELAY_TOKEN: 'fixture-not-a-credential',
      ALLOWED_USER_IDS: 'owner,guest',
      ENABLE_TYPING: enableTyping ? '1' : '0',
      FIXTURE_RELAY_DEADLINES: relayDeadlineFixture ? '1' : '0',
      FIXTURE_SESSION_ALERT_FAIL:failSessionAlertWrite?'1':'0',FIXTURE_SESSION_ALERT_FAULT:sessionAlertFault,
      PRE_SEND_RECHECK: preSendRecheck ? '1' : '0',
      DOWNLOAD_MEDIA: mediaEnabledSetting ?? (mediaDownloadFixture ? '1' : '0'),
      MEDIA_DOWNLOAD_CONCURRENCY: String(mediaConcurrency),
      FIXTURE_DOWNLOAD: mediaDownloadFixture ? '1' : '0',
      FIXTURE_MEDIA_WRITE_FAILURE: failInboundMediaWrite?'1':'0',
      FIXTURE_PENDING_WRITE_FAILURE: failPendingSenderWrite?'1':'0',
      FILE_REPLY_TIMEOUT_MS: String(fileReplyTimeoutMs),
      FILE_ACCEPT_ACK: fileAcceptAck ? '1' : '0',
      MAX_REPLY_CHARS: '1800',
      MAX_SEND_RETRIES: '3',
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
  state.stopBridge = async (signal = 'SIGTERM') => {
    if (!child) return;
    child.kill(signal);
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
  state.waitFor = async (fn, timeoutMs = 4000) => {
    const deadline = Date.now() + timeoutMs;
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
  state.runReminder = async (now,...args) => {
    const guard=join(dir,'reminder-clock-fixture.cjs');
    writeFileSync(guard,"Date.now=()=>Number(process.env.FIXTURE_REMINDER_NOW);const f=fetch;globalThis.fetch=(u,o)=>{if(new URL(u).origin!==process.env.RELAY_URL)throw Error('unexpected external fetch');return f(u,o)};");
    const child=spawn(process.execPath,['-r',guard,fileURLToPath(new URL('../scripts/reminder.mjs',import.meta.url)),...args],{
      cwd:dir,windowsHide:true,env:{...process.env,NODE_OPTIONS:'',BINDING:'default',FIXTURE_REMINDER_NOW:String(now),
        RELAY_URL:'http://127.0.0.1:'+relay.address().port,RELAY_TOKEN:'fixture-not-a-credential'},
    });
    let out='';child.stdout.setEncoding('utf8').on('data',part=>out+=part);
    const [code]=await once(child,'close');return {code,data:out?JSON.parse(out):null};
  };
  state.webhookOutputRoot = outputRoot;
  state.requestPolicies = () => existsSync(policyPath) ? readFileSync(policyPath,'utf8').trim().split('\n') : [];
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
  assert.ok(timing.elapsed_ms&&Object.keys(timing.elapsed_ms).length===3);
  assert.ok(Object.values(timing.elapsed_ms).every(value=>Number.isInteger(value)&&value>=0));
  assert.ok(timing.elapsed_ms.queued_to_confirmed>=timing.elapsed_ms.queued_to_backend_start);
  assert.ok(timing.elapsed_ms.queued_to_confirmed>=timing.elapsed_ms.backend_start_to_confirmed);

  incoming.push(message(5, '/ai test'), message(6, '模拟超时'), message(7, 'Muse after actual mock timeout'));
  await waitFor(() => state.stdout.includes('"status":"timeout"'));
  const traces=state.stdout.split(/\r?\n/).filter(line=>line.includes('"event":"ai_test_latency"'));
  const timeoutTrace=JSON.parse(traces.at(-1).slice(traces.at(-1).indexOf('{')));
  assert.equal(timeoutTrace.elapsed_ms.backend_start_to_confirmed,null);
  assert.equal(timeoutTrace.elapsed_ms.queued_to_confirmed,null);
  assert.ok(timeoutTrace.elapsed_ms.queued_to_backend_start>=0);
  assert.equal(sent.length, 5);
  await replyFromMuse(7, 'Muse after actual mock timeout', 'Muse after timeout');
  await waitFor(() => sent.length >= 6);
  await delay(800);
  assert.deepEqual(sent.slice(5).map((x) => x.text), ['Muse after timeout']);
});

test('actual bridge dispatches its pending File Agent task despite a backward wall clock adjustment', {timeout:10000},async t=>{
  const a=await bridgeFixture(t,{messages:[message(3030,'offline wall clock jump')],
    wallClockJumpOnPeek:-60000,mergeWindowMs:200,preSendRecheck:false});
  await a.waitFor(()=>a.hasMuseInput(3030),3500);
  assert.equal(existsSync(join(a.inbox,'..','..','peek-clock-shifted')),true,'clock changed after pending peek started');
  await a.replyFromMuse(3030,'offline wall clock jump','offline response after clock adjustment');
  await a.waitFor(()=>a.sent.some(x=>x.text==='offline response after clock adjustment'),3500);
  assert.equal(a.sent.filter(x=>x.text==='offline response after clock adjustment').length,1);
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
    verifiedChat: true,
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
    verifiedChat: true,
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
    verifiedChat: true,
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
    realIlink: true,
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


test('real bridge drops oversized DeepSeek probe responses and returns to the normal Agent', {timeout:14000}, async t=>{
  for(const shape of ['large-body','large-answer']){
    const state=await bridgeFixture(t,{messages:[message(3020,'/ai deepseek-test'),message(3021,'offline size probe')],
      realIlink:true,deepSeekFixture:shape,preSendRecheck:false,fileAcceptAck:false,fileReplyTimeoutMs:85});
    await state.waitFor(()=>state.stdout.includes('"status":"invalid_response"')||state.sent.length>1);
    assert.equal(state.sent.length,1,'only the control acknowledgment; no oversized response sent');
    assert.equal(state.deepSeekRequestBodies().length,1);
    assert.match(state.stdout,/"status":"invalid_response"/);
    assert.doesNotMatch(state.stdout,/synthetic-oversize-answer/);
    state.incoming.push(message(3022,'offline following Muse task'));
    await state.replyFromMuse(3022,'offline following Muse task','offline normal backend');
    await state.waitFor(()=>state.sent.some(msg=>msg.text==='offline normal backend'));
    assert.equal(state.sent.length,2);
    assert.equal(state.deepSeekRequestBodies().length,1);
  }
});

test('DeepSeek switch: missing configuration or exhausted pilot leaves Muse unarmed', async () => {
  for (const status of ['missing_key', 'budget_exhausted', 'budget_unavailable']) {
    const h = harness({
      verifiedChat: true,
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

test('real file bridge does not hold the next task during a quick-reply wall clock rewind',{timeout:10000},async t=>{
  const a=await bridgeFixture(t,{messages:[message(3437,'offline slow file task')],realIlink:true,
    fileAcceptAck:true,fileReplyTimeoutMs:200,preSendRecheck:false,fixtureFileClockId:'3437'});
  await a.waitFor(()=>existsSync(join(a.inbox,'..','..','peek-clock-shifted')));
  assert.equal(a.hasMuseInput(3437),true,'first task was admitted before the clock change');
  a.incoming.push(message(3438,'offline independently queued quick task'));
  await a.waitFor(()=>a.hasMuseInput(3438),3800);
  await a.replyFromMuse(3438,'offline independently queued quick task','offline second result');
  await a.waitFor(()=>a.sent.some(x=>x.text==='offline second result'));
  assert.equal(a.sent.filter(x=>x.text==='offline second result').length,1);
});

test('actual bridge never calls previous output fresh after a transient local metadata error', {timeout:9000},async t=>{
  const a=await bridgeFixture(t,{messages:[],realIlink:true,fileAcceptAck:true,fileReplyTimeoutMs:200,fixtureOutboxBaselineId:'3412'});
  const outbox=join(a.inbox,'..','outbox');
  mkdirSync(outbox,{recursive:true});
  const output=join(outbox,'3412-owner.reply.json');
  const stale=JSON.stringify({text:'synthetic previous output must not send'});
  writeFileAtomic(output,stale);
  a.incoming.push(message(3412,'offline metadata recovery'));
  await a.waitFor(()=>a.stdout.includes('file_reply_baseline_unavailable')||a.sent.some(x=>x.text===JSON.parse(stale).text));
  assert.match(a.stdout,/file_reply_baseline_unavailable/);
  await a.waitFor(()=>a.hasMuseInput(3412));
  assert.equal(readFileSync(output,'utf8'),stale);
  writeFileAtomic(output,JSON.stringify({text:'synthetic verified new output'}),{retryWindowsSharing:true});
  await a.waitFor(()=>a.sent.some(x=>x.text==='synthetic verified new output'));
  assert.equal(a.sent.filter(x=>x.text==='synthetic verified new output').length,1);
  assert.equal(a.sent.filter(x=>x.text===JSON.parse(stale).text).length,0);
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
  const incoming = message(253,'prepare demo.txt');
  const typing=[];
  const state = await bridgeFixture(t, { messages: [incoming], fileReplyTimeoutMs: 800, fileAcceptAck: true, realIlink: true, enableTyping: true,
    beforeRelay(path){ if(path.startsWith('/typing/')) { typing.push(path); return Response.json({ok:true}); } },
  });
  const started = Date.now();
  const receipt = await fileTaskId(state,253);
  assert.match(receipt,/^F-[A-F0-9]{10}$/);
  await state.waitFor(()=>typing.includes('/typing/start'));
  assert.equal(state.sent.length,0,'task admission does not send a chat message');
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

test('reminder registration gets one ordinary confirmation, then only one due reminder',{timeout:10000},async t=>{
  const base=Date.parse('2030-01-01T00:00:00Z');
  const request='一分钟后提醒我喝水',confirmation='好，一分钟后提醒你喝水。',delivery='到喝水时间啦，记得喝杯水。';
  const state=await bridgeFixture(t,{realIlink:true,enableTyping:true,preSendRecheck:false,
    fileReplyTimeoutMs:500,messages:[message(3011,request)]});
  const privateReplies=()=>state.upstream.filter(x=>x.path.endsWith('/sendmessage')).map(x=>x.inputs.msg);
  await fileTaskId(state,3011);assert.equal(privateReplies().length,0);
  const saved=await state.runReminder(base,'add','2030-01-01T00:01:00Z',delivery,'--owner-requested');
  assert.equal(saved.code,0);assert.equal(saved.data.status,'pending');assert.equal(saved.data.next_action,'reply_once_to_original_request');
  assert.equal(privateReplies().length,0,'registration itself is never a second sender');
  await state.replyFromMuse(3011,request,confirmation);
  await state.waitFor(()=>privateReplies().length===1);
  await state.runReminder(base+59000,'run','--once');assert.equal(privateReplies().length,1);
  await state.runReminder(base+60000,'run','--once');await state.runReminder(base+61000,'run','--once');
  assert.deepEqual(privateReplies().map(x=>x.item_list[0].text_item.text),[confirmation,delivery]);
  assert.ok(privateReplies().every(x=>x.to_user_id==='owner'&&x.context_token==='fixture'));
  state.incoming.push(message(3012,'另设置一条提醒'));await fileTaskId(state,3012);
  const failed=await state.runReminder(base,'add','2030-01-01T00:01:00',delivery,'--owner-requested');
  assert.equal(failed.code,1);assert.equal(failed.data,null);
  const errorReply='这条还没设好，时间缺少时区。';
  await state.replyFromMuse(3012,'另设置一条提醒',errorReply);
  await state.waitFor(()=>privateReplies().length===3);
  assert.deepEqual(privateReplies().map(x=>x.item_list[0].text_item.text),[confirmation,delivery,errorReply]);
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
    await fileTaskId(state,id);
    const ackAt = Date.now();
    assert.equal(state.sent.length,0,'attachment task admission stays silent');
    writeFileAtomic(outbox, '{"file_path":');
    await delay(165);
    assert.equal(state.uploads.length, i, 'partial JSON must not start an upload');
    writeFileSync(original, plain);
    const outputAt = Date.now();
    // This fixture replaces a partial reply while the Windows bridge can still be reading it.
    writeFileAtomic(outbox, JSON.stringify({ file_path: original, file_name: 'demo.txt' }), { retryWindowsSharing: true });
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

test('real file bridge preserves wrongly encoded output and sends only corrected UTF-8', {timeout:9000}, async t=>{
  const incoming=message(3408,'offline UTF-8 task');
  const state=await bridgeFixture(t,{messages:[incoming],fileReplyTimeoutMs:120,guardedFileRelay:true,fileAcceptAck:true});
  const inbox=join(state.inbox,'3408-owner.json');
  const outbox=join(state.inbox,'..','outbox','3408-owner.reply.json');
  await state.waitFor(()=>existsSync(inbox));
  const malformed=Buffer.concat([Buffer.from('{\"text\":\"wrong-bytes-'),Buffer.from([0xc3,0x28]),Buffer.from('\"}')]);
  writeFileAtomic(outbox,malformed);
  await delay(550);
  assert.equal(state.sent.length,0,'no receipt or garbled output');
  assert.deepEqual(readFileSync(outbox),malformed,'hold until producer fixes the file');
  writeFileAtomic(outbox,JSON.stringify({text:'offline corrected UTF-8 reply'}),{retryWindowsSharing:true});
  await state.waitFor(()=>state.sent.some(x=>x.text==='offline corrected UTF-8 reply'));
  await state.waitFor(()=>!existsSync(outbox));
  assert.equal(state.sent.length,1);
});

test('real file bridge waits for a valid correction after blank or non-string output', {timeout:10500}, async t=>{
  const state=await bridgeFixture(t,{messages:[message(3421,'offline plain text output')],fileReplyTimeoutMs:120,guardedFileRelay:true,fileAcceptAck:true});
  const inbox=join(state.inbox,'3421-owner.json');
  const outbox=join(state.inbox,'..','outbox','3421-owner.reply.json');
  await state.waitFor(()=>existsSync(inbox));
  for(const value of [' \t\n',42,{nested:'not text'}]){
    const raw=JSON.stringify({text:value});
    writeFileAtomic(outbox,raw,{retryWindowsSharing:true});
    await delay(380);
    assert.equal(state.sent.length,0,'no receipt or incomplete result');
    assert.equal(existsSync(outbox),true,'a raw incomplete reply cannot consume the result slot');
    assert.equal(readFileSync(outbox,'utf8'),raw);
  }
  writeFileAtomic(outbox,JSON.stringify({text:'corrected third-party offline result'}),{retryWindowsSharing:true});
  await state.waitFor(()=>state.sent.some(x=>x.text==='corrected third-party offline result'));
  await state.waitFor(()=>!existsSync(outbox));
  assert.equal(state.sent.length,1);
});

test('real file bridge avoids repeatedly opening unchanged malformed bytes and detects the corrected reply', {timeout:10000},async t=>{
  const a=await bridgeFixture(t,{messages:[message(3429,'offline torn reply output')],fileReplyTimeoutMs:80,guardedFileRelay:true,fileAcceptAck:true,fixtureReplyReadId:'3429'});
  const outbox=join(a.inbox,'..','outbox','3429-owner.reply.json');
  await a.waitFor(()=>a.stdout.includes('handled 1 message(s)'));
  writeFileAtomic(outbox,'{\"text\":\"'+'x'.repeat(256000),{retryWindowsSharing:true});
  await a.waitFor(()=>a.replyReads()>=2);
  const initial=a.replyReads();
  await delay(800);
  const later=a.replyReads()-initial;
  t.diagnostic('unchanged malformed synthetic outbox additional opens: '+later+' in 800ms');
  assert.ok(later<=3,'unchanged malformed file was read too often ('+later+')');
  assert.equal(a.sent.length,0);
  writeFileAtomic(outbox,JSON.stringify({text:'offline correction after repeated malformed scans'}),{retryWindowsSharing:true});
  await a.waitFor(()=>a.sent.some(x=>x.text==='offline correction after repeated malformed scans'));
  await a.waitFor(()=>!existsSync(outbox));
  assert.equal(a.sent.length,1);
});

test('real late File Agent scope retry does not stall across a synthetic wall clock rewind',{timeout:10000},async t=>{
  let failNext=false, failures=0;
  const a=await bridgeFixture(t,{messages:[message(3443,'offline finishing late during clock correction')],fileReplyTimeoutMs:80,
    fileAcceptAck:true,realIlink:true,fixtureLateScopeClock:true,beforeRelay(path){
      if(failNext&&path==='/whoami'){failNext=false;failures++;return Response.json({ok:false},{status:503});}
    },
  });
  await a.waitFor(()=>a.stdout.includes('handled 1 message(s)'));
  failNext=true;
  const output=join(a.inbox,'..','outbox','3443-owner.reply.json');
  writeFileAtomic(output,JSON.stringify({text:'late synthetic output survived the clock rewind'}),{retryWindowsSharing:true});
  await a.waitFor(()=>failures===1);
  const clockMarker=join(a.inbox,'..','..','peek-clock-shifted');
  await a.waitFor(()=>existsSync(clockMarker));
  assert.equal(a.sent.length,0,'scope error is not delivery');
  await a.waitFor(()=>a.sent.some(x=>x.text==='late synthetic output survived the clock rewind'),6500);
  await a.waitFor(()=>!existsSync(output));
  assert.equal(a.sent.length,1);
  assert.equal(failures,1);
});

test('real file bridge still recognizes a stable attachment after its wall clock rewinds',{timeout:9000},async t=>{
  const name='settled-offline-clock.txt',bytes='safe offline clock-test file bytes';
  const a=await bridgeFixture(t,{messages:[message(3447,'offline clock adjustment attachment')],fileReplyTimeoutMs:80,
    fileAcceptAck:true,guardedFileRelay:true,fixtureArtifactClockName:name});
  await a.waitFor(()=>a.stdout.includes('handled 1 message(s)'));
  const artifact=join(a.inbox,'..',name), output=join(a.inbox,'..','outbox','3447-owner.reply.json');
  writeFileSync(artifact,bytes);
  writeFileAtomic(output,JSON.stringify({file_path:artifact}),{retryWindowsSharing:true});
  await a.waitFor(()=>existsSync(join(a.inbox,'..','..','peek-clock-shifted')));
  await a.waitFor(()=>a.pushed.some(x=>x.items?.[0]?.file_item?.file_name===name),5000);
  assert.equal(a.pushed.length,1);
  assert.equal(a.uploads.length,1);
  assert.equal(decryptAesEcb(a.readMediaFixture(0),Buffer.from(a.uploads[0].aeskey,'hex')).toString(),bytes);
  await a.waitFor(()=>!existsSync(output));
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


async function fileTaskId(state,id) {
  const path=join(state.inbox,id+'-owner.json');
  await state.waitFor(()=>existsSync(path));
  return JSON.parse(readFileSync(path,'utf8')).file_task.receipt;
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
    const id = await fileTaskId(state,910);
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
    const id = await fileTaskId(state,920);
    const output = writeArtifact(state, 920, 'fixture-interrupted.txt');
    await state.waitFor(() => state.pushed.length === 1);
    state.incoming.push(message(921, '/cancel ' + id));
    await state.waitFor(() => state.sent.some(x => /已开始向微信提交.*不能撤回/.test(x.text)));
    // An actual crash must interrupt the in-flight submit while the mock still holds its reply.
    // SIGTERM drains pending delivery, so waiting for that shutdown here deadlocks with the gate.
    await state.stopBridge('SIGKILL');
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
  const id = await fileTaskId(state,930);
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


test('hard crash after retained pickup but before file-task admission does not lose the message', { timeout: 14000 }, async t => {
  let unblock;
  const stall = new Promise(resolve => { unblock = resolve; });
  let cut = false;
  const a = await bridgeFixture(t, {
    realIlink: true, fileAcceptAck: true, messages: [message(1001, 'pending admission')],
    async beforeRelay(path) {
      if (path === '/whoami' && !cut) { cut = true; await stall; }
    },
  });
  try {
    await a.waitFor(() => cut);
    assert.equal(a.hasMuseInput(1001), false, 'cut before the bridge writes the agent inbox');
    await a.stopBridge('SIGKILL');
    assert.deepEqual(a.relayInbox().map(x => x.message_id), [1001], 'relay must still own the input');
    unblock();
    a.startBridge();
    await fileTaskId(a,1001);
    await a.replyFromMuse(1001, 'pending admission', 'recovered once');
    await a.waitFor(() => a.sent.some(x => x.text === 'recovered once') && a.relayInbox().length === 0);
    assert.equal(a.sent.filter(x => x.text === 'recovered once').length, 1);
    assert.equal(a.sent.filter(x => /已接单/.test(x.text)).length, 0);
  } finally { unblock(); }
});

test('real bridge retries a retained inbox acknowledgment when the success receipt is malformed', {timeout:11000},async t=>{
  const ackCalls=[], ackTimes=[];
  const a=await bridgeFixture(t,{realIlink:true,fileAcceptAck:true,messages:[message(3410,'offline retained ACK shape')],
    beforeRelay(path,data){
      if(path!=='/inbox/ack')return;
      ackCalls.push(data.ids);
      ackTimes.push(performance.now());
      if(ackCalls.length===1)return Response.json({ok:true});
      if(ackCalls.length===2)return Response.json({ok:true,acknowledged:400});
    },
  });
  await a.replyFromMuse(3410,'offline retained ACK shape','offline exactly one retained result');
  await a.waitFor(()=>a.sent.some(x=>x.text==='offline exactly one retained result'));
  await a.waitFor(()=>a.relayInbox().length===0&&ackCalls.length>=3,6500);
  assert.deepEqual(ackCalls,[ackCalls[0],ackCalls[0],ackCalls[0]]);
  assert.equal((a.stdout.match(/retained inbox acknowledgement not confirmed/g)??[]).length,2,'both invalid responses must be treated as unconfirmed');
  assert.ok(ackTimes[2]-ackTimes[0]>=1800,'the same receipt retries use bounded backoff instead of re-scan churn');
  assert.equal(ackCalls[0].length,1);
  assert.equal(a.sent.filter(x=>x.text==='offline exactly one retained result').length,1);
});

test('real retained acknowledgement retries after a backward child clock correction',{timeout:8500},async t=>{
  const confirmations=[];
  const state=await bridgeFixture(t,{realIlink:true,fileAcceptAck:true,wallClockJumpAfterAck:-60000,
    messages:[message(3429,'offline receipt clock correction')],beforeRelay(path,data){
      if(path!=='/inbox/ack')return;
      confirmations.push(data.ids);
      if(confirmations.length===1)return Response.json({ok:false},{status:503});
    },
  });
  await state.replyFromMuse(3429,'offline receipt clock correction','offline clock-safe receipt result');
  await state.waitFor(()=>existsSync(join(state.inbox,'..','..','peek-clock-shifted')));
  await state.waitFor(()=>state.relayInbox().length===0&&confirmations.length===2,3800);
  await state.waitFor(()=>state.sent.some(x=>x.text==='offline clock-safe receipt result'));
  assert.deepEqual(confirmations,[confirmations[0],confirmations[0]]);
  assert.equal(state.sent.filter(x=>x.text==='offline clock-safe receipt result').length,1);
});

test('lost inbox ACK and hard crash do not add either part of an admitted burst to the next task', { timeout: 14000 }, async t => {
  let unblock;
  const stall = new Promise(resolve => { unblock = resolve; });
  let cut = false;
  const a = await bridgeFixture(t, {
    realIlink: true, fileAcceptAck: true,
    messages: [message(1010, 'already accepted 1'), message(1011, 'already accepted 2')],
    async beforeRelay(path, data) {
      if (path === '/inbox/ack' && !cut) {
        assert.equal(data.ids.length, 2, 'merged input must acknowledge both original receipts');
        cut = true;
        await stall;
        return Response.json({ ok: false }, { status: 503 });
      }
    },
  });
  try {
    await a.waitFor(() => cut);
    assert.equal(a.hasMuseInput(1011), true);
    await a.stopBridge('SIGKILL');
    assert.deepEqual(a.relayInbox().map(x => x.message_id), [1010, 1011]);
    const original = join(a.inbox, '1011-owner.json');
    const copy = JSON.parse(readFileSync(original, 'utf8'));
    assert.equal(copy.text, 'already accepted 1\nalready accepted 2');
    rmSync(original); // model worker has already taken the original input
    const oldOutput = join(a.inbox, '..', 'outbox', '1011-owner.reply.json');
    writeFileAtomic(oldOutput, '{"text":"previously generated result"}');
    unblock();
    a.incoming.push(message(1012, 'only new request'));
    a.startBridge();
    await a.replyFromMuse(1012, 'only new request', 'new result');
    await a.waitFor(() => a.sent.some(x => x.text === 'previously generated result')
      && a.sent.some(x => x.text === 'new result') && a.relayInbox().length === 0);
    assert.equal(a.hasMuseInput(1010), false);
    assert.equal(a.hasMuseInput(1011), false);
    assert.equal(a.sent.filter(x => x.text === 'previously generated result').length, 1);
    assert.equal(a.sent.filter(x => x.text === 'new result').length, 1);
  } finally { unblock(); }
});


test('during recovery, known previous-login messages never reach the replacement Agent even without direct chat proof', { timeout: 14000 }, async t => {
  let unblock;
  const stall = new Promise(resolve => { unblock = resolve; });
  let cut = false;
  const a = await bridgeFixture(t, {
    realIlink: true, fileAcceptAck: true, messages: [message(1020, 'old login request'),
      {...message(1019,'old login group payload'),group_id:'fixture-old-login-group'}],
    async beforeRelay(path) {
      if (path === '/whoami' && !cut) { cut = true; await stall; }
    },
  });
  try {
    await a.waitFor(() => cut);
    await a.stopBridge('SIGKILL');
    assert.equal(a.relayInbox().length, 2);
    a.changeRelaySession();
    unblock();
    a.incoming.push(message(1021, 'new login request'));
    a.startBridge();
    await a.replyFromMuse(1021, 'new login request', 'new login result');
    await a.waitFor(() => a.sent.some(x => x.text === 'new login result') && a.relayInbox().length === 0);
    assert.equal(a.hasMuseInput(1020), false);
    assert.equal(a.hasMuseInput(1019), false);
    assert.equal(a.sent.filter(x => /已接单/.test(x.text)).length, 0);
  } finally { unblock(); }
});


test('real CLI receives a repeated upstream message only once after a relay seen-write failure', { timeout: 14000 }, async t => {
  let injected = false;
  const incoming = message(1050, 'only once after interrupted persistence');
  const a = await bridgeFixture(t, {
    realIlink: true, fileAcceptAck: true, messages: [incoming],
    async beforeStorePut(key, _value, state) {
      if (key === 'seen' && !injected) {
        injected = true;
        state.incoming.push(incoming); // iLink retries with the same cursor
        throw new Error('synthetic disk failure after inbox store');
      }
    },
  });
  await a.replyFromMuse(1050, incoming.text, 'one fixture reply');
  assert.equal(injected, true);
  await a.waitFor(() => a.sent.some(x => x.text === 'one fixture reply') && a.relayInbox().length === 0);
  assert.equal(a.sent.filter(x => /已接单/.test(x.text)).length, 0);
  assert.equal(a.sent.filter(x => x.text === 'one fixture reply').length, 1);
});


test('real bridge CLI never sends half of a Unicode glyph at the default long-reply boundary', { timeout: 14000 }, async t => {
  const prefix = '读'.repeat(1799);
  const tail = '👩🏽‍💻搞定';
  const a = await bridgeFixture(t, {
    realIlink: true, messages: [message(1060, 'offline long chat output')],
  });
  await a.replyFromMuse(1060, 'offline long chat output', prefix + tail);
  await a.waitFor(() => a.sent.length === 2);
  assert.deepEqual(a.sent.map(x => x.text), [prefix, tail]);
  assert.ok(a.sent.every(x => !/\p{Surrogate}/u.test(x.text)));
  assert.equal(a.sent.map(x => x.text).join(''), prefix + tail);
});


test('real Webhook bridge does not retry an explicit 403 across dispatch loops', { timeout: 10000 }, async t => {
  const a = await bridgeFixture(t, {
    adapterMode: 'webhook', webhookStatus: 403,
    messages: [message(1080, 'offline webhook denied')],
  });
  await a.waitFor(() => a.stdout.includes('moved to dead-letter'));
  await delay(120);
  assert.equal(a.webhookCalls.length, 1, 'outer loop must not repeat an explicit denial');
  assert.equal(a.webhookCalls[0].text, 'offline webhook denied');
  assert.equal(a.sent.length, 0);
});


test('real Webhook bridge does not repeat a POST if the receiver closed the response after acceptance', { timeout: 14000 }, async t => {
  const a = await bridgeFixture(t, {
    adapterMode: 'webhook', webhookStatus: 200, dropFirstWebhookResponse: true,
    messages: [message(1082, 'offline webhook executed before interrupted response')],
  });
  await a.waitFor(() => a.sent.length || a.stdout.includes('webhook_delivery_unknown'));
  await delay(140);
  assert.equal(a.webhookCalls.length, 1, 'the first webhook POST may have run; a lost reply must not repeat it');
  assert.equal(a.sent.length, 0);
  assert.match(a.stdout, /webhook_delivery_unknown/);
  assert.doesNotMatch(a.stdout, /fetch failed|offline webhook executed/);
});

test('ordinary bridge holds a WeChat send if the response disappears after submission', {timeout:10000}, async t => {
  const a = await bridgeFixture(t, {
    adapterMode:'webhook', webhookStatus:200, dropSendResponseAt:1,
    messages:[message(1090,'fixture-private ordinary inbound')],
  });
  await a.waitFor(() => a.sent.length > 1 || a.deadLetters().length);
  assert.equal(a.sent.length,1,'a missing receipt must not submit the message twice');
  assert.equal(a.webhookCalls.length,1,'do not re-run the existing agent task to resend');
  assert.equal(a.deadLetters()[0].reason,'wechat_delivery_unknown');
  await a.waitFor(()=>a.stdout.includes('wechat_delivery_unknown'));
  assert.doesNotMatch(a.stdout,/fetch failed|fixture-private ordinary inbound/);
});

test('ordinary bridge holds a response without a WeChat message ID', {timeout:10000}, async t => {
  const a = await bridgeFixture(t, {
    adapterMode:'webhook', webhookStatus:200, messages:[message(1091,'missing offline receipt')],
    sendAck: (_,state) => state.sent.length === 1
      ? {status:502,data:{ok:false,error:'send_not_confirmed'}}
      : {status:200,data:{ok:true,message_id:901}},
  });
  await a.waitFor(() => a.sent.length > 1 || a.deadLetters().length);
  assert.equal(a.sent.length,1);
  assert.equal(a.webhookCalls.length,1);
  assert.equal(a.deadLetters()[0].reason,'wechat_delivery_unknown');
});

test('ordinary bridge preserves the confirmed part of a long reply and does not replay it', {timeout:10000}, async t => {
  const prefix = 'x'.repeat(1800);
  const a = await bridgeFixture(t, {
    adapterMode:'webhook', webhookStatus:200, webhookText:prefix+'tail',
    messages:[message(1092,'offline long reply')],
    sendAck: (_,state) => state.sent.length === 2
      ? {status:409,data:{ok:false,error:'not_logged_in'}}
      : {status:200,data:{ok:true,message_id:903}},
  });
  await a.waitFor(() => a.sent.length > 2 || a.deadLetters().length);
  assert.deepEqual(a.sent.map(m=>m.text),[prefix,'tail'],'never re-send an already-confirmed prefix');
  assert.equal(a.webhookCalls.length,1);
  assert.equal(a.deadLetters()[0].reason,'wechat_delivery_partial');
  assert.equal(a.quoteEntries()['903'].text,prefix,'confirmed part remains quotable');
});

test('accepted Webhook work does not rerun even after a definite local not-logged-in delivery refusal',{timeout:10000},async t=>{
  const first=message(1093,'offline known local refusal after Webhook accepts');
  const next=message(1095,'offline distinct task after local refusal');
  const a=await bridgeFixture(t,{adapterMode:'webhook',messages:[first],webhookStatus:200,
    sendAck:(_,state)=>state.sent.length===1
      ?{status:409,data:{ok:false,error:'not_logged_in'}}:{status:200,data:{ok:true,message_id:905}},
  });
  await a.waitFor(()=>a.deadLetters().length||a.webhookCalls.length>1);
  assert.equal(a.deadLetters()[0]?.reason,'webhook_accepted_result_unresolved');
  assert.equal(a.sent.length,1);
  assert.equal(a.webhookCalls.length,1,'the Agent already ran; do not invoke it for the same handoff');
  assert.equal(a.quoteEntries()['905'],undefined);
  a.incoming.push(next);
  await a.waitFor(()=>a.stdout.includes('handled 1 message(s)'));
  assert.ok(a.quoteEntries()['905'],'the new independent request can be confirmed');
  assert.deepEqual(a.webhookCalls.map(x=>x.text),[first.text,next.text]);
  assert.equal(a.sent.length,2);
  assert.equal(a.deadLetters().length,1);
});

test('ordinary bridge does not log confirmed delivery for a non-ID receipt', {timeout:10000}, async t => {
  const a = await bridgeFixture(t, {
    adapterMode:'webhook', webhookStatus:200, messages:[message(1094,'offline malformed receipt')],
    sendAck: () => ({status:200,data:{ok:true,message_id:{text:'fixture-private-response'}}}),
  });
  await a.waitFor(() => a.deadLetters().length || a.stdout.includes('handled 1'));
  assert.equal(a.sent.length,1);
  assert.equal(a.deadLetters()[0]?.reason,'wechat_delivery_unknown');
  assert.equal(a.quoteEntries()['[object Object]'],undefined);
  assert.doesNotMatch(a.stdout+a.stderr,/fixture-private-response/);
});

test('real bridge CLI refetches an attachment rather than appending the wrong byte range', {timeout:12000}, async t=>{
  const key=Buffer.alloc(16,5);
  const plain=Buffer.from('offline bridge attachment has its original bytes');
  const altered=Buffer.from('x'.repeat(plain.length));
  const cipher=encryptAesEcb(plain,key);
  const otherCipher=encryptAesEcb(altered,key);
  const a=await bridgeFixture(t,{
    adapterMode:'webhook', webhookStatus:200,
    messages:[{...message(1100,'fixture attachment'),item_list:[{type:4,file_item:{
      file_name:'offline-check.txt',media:{aes_key:key.toString('hex'),encrypt_query_param:'offline-download'},
    }}]}],
    mediaDownloadFixture: (_,state)=>{
      if(state.mediaDownloadRequests.length===1) return {
        status:206,range:'bytes 0-15/'+cipher.length,body:cipher.subarray(0,16),
      };
      if(state.mediaDownloadRequests.length===2) return {
        status:206,range:'bytes 0-'+(cipher.length-17)+'/'+cipher.length,body:otherCipher.subarray(16),
      };
      return {status:200,body:cipher};
    },
  });
  await a.waitFor(()=>a.webhookCalls.length===1);
  const [file]=a.webhookCalls[0].downloaded_media;
  assert.equal(file.file_name,'offline-check.txt');
  assert.deepEqual(readFileSync(file.path),plain,'only the original attachment bytes may reach the agent');
  assert.deepEqual(a.mediaDownloadRequests,[null,'bytes=16-',null],'discard a conflicting range before a full refetch');
});

test('real bridge CLI gives the Agent only the current attachment version after CDN changes', {timeout:12000}, async t=>{
  const key=Buffer.alloc(16,7), first=Buffer.alloc(36,65), latest=Buffer.alloc(36,66);
  const old=encryptAesEcb(first,key), current=encryptAesEcb(latest,key), calls=[];
  const a=await bridgeFixture(t,{
    adapterMode:'webhook', webhookStatus:200,
    messages:[{...message(2190,'offline versioned attachment'),item_list:[{type:4,file_item:{
      file_name:'current-download.txt',media:{aes_key:key.toString('hex'),encrypt_query_param:'offline-versioned-download'},
    }}]}],
    mediaDownloadFixture:(range,_state,validator)=>{
      calls.push([range,validator]);
      if(calls.length===1)return {status:206,range:'bytes 0-15/'+old.length,tag:'"old"',body:old.subarray(0,16)};
      if(calls.length===2)return {status:206,range:'bytes 16-'+(current.length-1)+'/'+current.length,tag:'"new"',body:current.subarray(16)};
      return {status:200,tag:'"new"',body:current};
    },
  });
  await a.waitFor(()=>a.webhookCalls.length===1);
  const [download]=a.webhookCalls[0].downloaded_media;
  assert.equal(download.file_name,'current-download.txt');
  assert.deepEqual(calls,[[null,null],['bytes=16-','"old"'],[null,null]]);
  assert.deepEqual(readFileSync(download.path),latest);
});

test('actual bridge gives equal attachment names in different incoming chats independent local files', {timeout:12000},async t=>{
  const key=Buffer.alloc(16,43);
  const bytes=Object.fromEntries(['owner','guest'].map(name=>[name,Buffer.from('offline bytes for '+name)]));
  const jobs=Object.keys(bytes).map(name=>({...message(3050,'offline attachment '+name,name),item_list:[{type:4,file_item:{
    file_name:'offline-same-name.txt',media:{aes_key:key.toString('hex'),encrypt_query_param:name},
  }}]}));
  const a=await bridgeFixture(t,{adapterMode:'webhook',webhookStatus:204,webhookBodyMode:'empty',preSendRecheck:false,
    messages:[jobs[0]],mediaDownloadFixture:(_range,_state,_validator,label)=>{
      assert.ok(bytes[label]);
      return {status:200,body:encryptAesEcb(bytes[label],key)};
    }});
  await a.waitFor(()=>a.webhookCalls.length===1);
  a.incoming.push(jobs[1]);
  await a.waitFor(()=>a.webhookCalls.length===2);
  const saved=a.webhookCalls.map(x=>x.downloaded_media[0]);
  assert.notEqual(saved[0].path,saved[1].path);
  assert.deepEqual(saved.map(x=>x.file_name),['offline-same-name.txt','offline-same-name.txt']);
  assert.deepEqual(saved.map(x=>readFileSync(x.path)),[bytes.owner,bytes.guest]);
});

test('real bridge bounds parallel attachment downloads and keeps the original order for the Agent', {timeout:15000},async t=>{
  const key=Buffer.alloc(16,5), labels=['first','fast','third'], timing={first:240,fast:20,third:90};
  const bytes=name=>Buffer.from('synthetic '+name+' attachment bytes');
  for(const concurrency of [1,2]){
    let active=0,peak=0;const completion=[];
    let allowFirst;const allow=new Promise(resolve=>{allowFirst=resolve;});
    const a=await bridgeFixture(t,{adapterMode:'webhook',webhookStatus:200,mediaConcurrency:concurrency,
      messages:[{...message(2210+concurrency,'three sample attachments'),item_list:labels.map(name=>({type:4,file_item:{
        file_name:name+'.txt',media:{aes_key:key.toString('hex'),encrypt_query_param:name},
      }}))}],
      mediaDownloadFixture:async(_range,_state,_validator,name)=>{
        assert.ok(labels.includes(name));active++;peak=Math.max(peak,active);
        if(concurrency===2&&name==='first'){
          await Promise.race([allow,new Promise(resolve=>{setTimeout(resolve,1200).unref();})]);
        }else await new Promise(resolve=>setTimeout(resolve,timing[name]));
        completion.push(name);active--;if(name==='third')allowFirst();
        return {status:200,body:encryptAesEcb(bytes(name),key)};
      },
    });
    await a.waitFor(()=>a.webhookCalls.length===1);
    const files=a.webhookCalls[0].downloaded_media;
    assert.deepEqual(files.map(file=>file.file_name),labels.map(name=>name+'.txt'));
    assert.deepEqual(files.map(file=>readFileSync(file.path)),labels.map(bytes));
    assert.equal(peak,concurrency);
    assert.deepEqual(completion,concurrency===1?labels:['fast','third','first']);
  }
});

test('real bridge falls back to the approved opaque attachment route rather than a URL fragment', {timeout:12000},async t=>{
  const key=Buffer.alloc(16,9), expected=Buffer.from('synthetic allowed attachment'), reads=[];
  const a=await bridgeFixture(t,{adapterMode:'webhook',webhookStatus:200,
    messages:[{...message(2220,'offline opaque attachment'),item_list:[{type:4,file_item:{
      file_name:'opaque.txt',media:{aes_key:key.toString('hex'),encrypt_query_param:'current-reference',
        full_url:'https://novac2c.cdn.weixin.qq.com/c2c/download?encrypted_query_param=discarded-reference#offline-fragment'},
    }}]}],
    mediaDownloadFixture:(_range,_state,_validator,reference)=>{
      reads.push(reference);return {status:200,body:encryptAesEcb(expected,key)};
    },
  });
  await a.waitFor(()=>a.webhookCalls.length===1);
  assert.deepEqual(reads,['current-reference']);
  const [file]=a.webhookCalls[0].downloaded_media;
  assert.deepEqual(readFileSync(file.path),expected);
  assert.doesNotMatch(a.stdout+a.stderr,/offline-fragment|discarded-reference/);
});

test('a real bridge forwards only a safe category when writing inbound attachment fails', {timeout:10000},async t=>{
  const key=Buffer.alloc(16,3),networkBytes=encryptAesEcb(Buffer.from('synthetic local inbound attachment'),key);
  const a=await bridgeFixture(t,{adapterMode:'webhook',webhookStatus:200,failInboundMediaWrite:true,
    messages:[{...message(2240,'offline attachment write failure'),item_list:[{type:4,file_item:{
      file_name:'fixture-blocked.txt',media:{aes_key:key.toString('hex'),encrypt_query_param:'fixture-media-write'},
    }}]}],mediaDownloadFixture:()=>({status:200,body:networkBytes})});
  await a.waitFor(()=>a.webhookCalls.length===1);
  assert.deepEqual(a.webhookCalls[0].downloaded_media,[{kind:'file',error:'media_local_write_unavailable',file_name:'fixture-blocked.txt'}]);
  assert.doesNotMatch(a.stdout+a.stderr+JSON.stringify(a.webhookCalls[0].downloaded_media),/offline-fs-private-marker|private storage path/);
});

test('real bridge recognizes DOWNLOAD_MEDIA=false and does not fetch the attachment', {timeout:10000},async t=>{
  const key=Buffer.alloc(16,3),cipher=encryptAesEcb(Buffer.from('synthetic disabled download'),key);
  const a=await bridgeFixture(t,{adapterMode:'webhook',webhookStatus:204,webhookBodyMode:'empty',mediaEnabledSetting:'false',
    messages:[{...message(2450,'offline media disabled'),item_list:[{type:4,file_item:{
      file_name:'disabled.txt',media:{aes_key:key.toString('hex'),encrypt_query_param:'fixture-disabled-download'},
    }}]}],mediaDownloadFixture:()=>({status:200,body:cipher})});
  await a.waitFor(()=>a.webhookCalls.length===1);
  assert.deepEqual(a.mediaDownloadRequests,[]);
  assert.equal(a.webhookCalls[0].downloaded_media,undefined);
});

test('real Webhook bridge does not mistake a dropped response body for an empty acknowledgment', {timeout:10000}, async t=>{
  const a=await bridgeFixture(t,{
    adapterMode:'webhook',webhookStatus:200,webhookBodyMode:'drop-body',
    messages:[message(1102,'synthetic incomplete webhook response')],
  });
  await a.waitFor(()=>a.deadLetters().length || a.stdout.includes('handled 1'));
  assert.equal(a.webhookCalls.length,1);
  assert.equal(a.sent.length,0);
  assert.equal(a.deadLetters()[0]?.reason,'webhook_delivery_unknown');
  assert.doesNotMatch(a.stdout,/synthetic incomplete webhook response/);
});

test('real Webhook treats an unqualified upstream 503 as unknown instead of dispatching twice', {timeout:10000},async t=>{
  const a=await bridgeFixture(t,{adapterMode:'webhook',webhookStatus:503,preSendRecheck:false,
    messages:[message(2491,'offline request with an uncertain result')]});
  await a.waitFor(()=>a.webhookCalls.length>1 || a.deadLetters().length);
  assert.equal(a.webhookCalls.length,1);
  assert.equal(a.sent.length,0);
  assert.equal(a.deadLetters()[0]?.reason,'webhook_delivery_unknown');
});

test('real Webhook does not send again before a long Retry-After hint', {timeout:9500},async t=>{
  const text='offline rate limit with longer delay';
  const a=await bridgeFixture(t,{adapterMode:'webhook',preSendRecheck:false,messages:[message(2506,text)],
    webhookResponses:{[text]:{status:429,headers:{'Retry-After':'120'},data:{}}}});
  await a.waitFor(()=>a.webhookCalls.length>1 || a.deadLetters().length);
  assert.equal(a.webhookCalls.length,1);
  assert.equal(a.sent.length,0);
  assert.equal(a.deadLetters()[0]?.reason,'webhook_http_429');
});

test('real Webhook correlates bounded transport attempts without reusing their handoff ID for new work', {timeout:11500},async t=>{
  const first='offline known 429 correction', next='offline different webhook task';
  const responses={ [first]:{status:429,headers:{'Retry-After':'0'},data:{}},[next]:{status:200,data:{text:'offline support reply'}} };
  const b=await bridgeFixture(t,{adapterMode:'webhook',preSendRecheck:false,messages:[message(2515,first)],webhookResponses:responses,
    beforeWebhookReply:async(payload,state)=>{if(payload.text===first&&state.webhookCalls.length===2)responses[first]={status:200,data:{text:'offline support reply'}};}});
  await b.waitFor(()=>b.sent.length===1);
  b.incoming.push(message(2516,next));
  await b.waitFor(()=>b.sent.length===2);
  assert.equal(b.webhookAttempts.length,3);
  const [a2,retry,b2]=b.webhookAttempts;
  assert.match(a2.id,/^[a-f0-9-]{36}$/);assert.match(b2.id,/^[a-f0-9-]{36}$/);
  assert.equal(a2.id,retry.id);assert.notEqual(a2.id,b2.id);
  assert.deepEqual(b.webhookAttempts.map(x=>x.attempt),['1','2','1']);
});

test('real Webhook bounds oversized input before the Agent and still delivers the next task', {timeout:10000},async t=>{
  const oversize=message(2997,'测'.repeat(710000));
  const valid=message(2998,'offline normal after size rejection');
  const a=await bridgeFixture(t,{adapterMode:'webhook',realIlink:true,preSendRecheck:false,messages:[oversize],
    webhookStatus:200,webhookResponses:{[valid.text]:{status:200,data:{text:'offline valid webhook response'}}}});
  await a.waitFor(()=>a.webhookCalls.length>0||a.stdout.includes('webhook_input_too_large'));
  assert.equal(a.webhookCalls.length,0);
  assert.equal(a.deadLetters()[0]?.reason,'webhook_input_too_large');
  assert.match(a.stdout,/webhook_input_too_large/);
  assert.doesNotMatch(a.stdout,/测{5}/);
  assert.equal(a.sent.length,0);
  a.incoming.push(valid);
  await a.waitFor(()=>a.sent.some(item=>item.text==='offline valid webhook response'));
  assert.equal(a.webhookCalls.length,1);
});

test('real Webhook bridge still accepts complete empty 200 and 204 asynchronous acknowledgments', {timeout:10000}, async t=>{
  for (const status of [200,204]) {
    const a=await bridgeFixture(t,{
      adapterMode:'webhook',webhookStatus:status,webhookBodyMode:'empty',
      messages:[message(1103+status,'offline complete async webhook response')],
    });
    await a.waitFor(()=>a.stdout.includes('handled 1'));
    assert.equal(a.webhookCalls.length,1);
    assert.equal(a.sent.length,0);
    assert.equal(a.deadLetters().length,0);
  }
});

test('accepted Webhook 204 never re-executes the original task to merge a follow-up',{timeout:10000},async t=>{
  const first=message(3473,'offline original asynchronous Webhook task');
  const follow=message(3474,'offline follow-up while Webhook accepts');
  const a=await bridgeFixture(t,{messages:[first],adapterMode:'webhook',realIlink:true,preSendRecheck:true,
    beforeWebhookReply(payload,state){if(payload.text===first.text)state.incoming.push(follow);},
    webhookResponses:{
      [first.text]:{status:204,data:null},
      [follow.text]:{status:200,data:{text:'separate follow-up reply from Webhook'}},
    },
  });
  await a.waitFor(()=>a.webhookCalls.length>=2);
  assert.deepEqual(a.webhookCalls.map(x=>x.text),[first.text,follow.text]);
  await a.waitFor(()=>a.sent.some(x=>x.text==='separate follow-up reply from Webhook'));
  assert.equal(a.sent.length,1);
  assert.equal(a.webhookCalls.length,2);
  assert.equal(a.deadLetters().length,0);
});

test('Webhook output upload failure after acceptance never runs the original Agent again',{timeout:10000},async t=>{
  const accepted=message(3475,'offline accepted Webhook before upload fails');
  const follow=message(3476,'offline next Webhook still works');
  let refused=0;
  const a=await bridgeFixture(t,{messages:[accepted],adapterMode:'webhook',realIlink:true,webhookOutputRoot:true,preSendRecheck:true,
    beforeWebhookReply(payload,state){if(payload.text===accepted.text)writeFileSync(join(state.webhookOutputRoot,'local-output.txt'),'synthetic accepted result');},
    beforeRelay(path){if(path==='/media/upload_url'){refused++;return Response.json({ok:false,error:'fixture-private-upload-denied'},{status:503});}},
    webhookResponses:{
      [accepted.text]:{status:200,data:{file_path:'local-output.txt'}},
      [follow.text]:{status:200,data:{text:'ordinary next Webhook reply'}},
    },
  });
  await a.waitFor(()=>a.deadLetters().length||a.webhookCalls.length>1);
  assert.equal(a.webhookCalls.length,1);
  assert.equal(a.deadLetters()[0]?.reason,'webhook_accepted_result_unresolved');
  assert.equal(refused,1);
  assert.equal(a.mediaUploadCount(),0);
  assert.equal(a.sent.length,0);
  assert.doesNotMatch(a.stdout+a.stderr,/fixture-private-upload-denied|synthetic accepted result/);
  a.incoming.push(follow);
  await a.waitFor(()=>a.sent.some(x=>x.text==='ordinary next Webhook reply'));
  assert.deepEqual(a.webhookCalls.map(x=>x.text),[accepted.text,follow.text]);
  assert.equal(a.sent.length,1);
});

test('real Webhook bridge does not accept malformed nonempty success JSON as async acknowledgment', {timeout:10000}, async t=>{
  const a=await bridgeFixture(t,{
    adapterMode:'webhook',webhookStatus:200,webhookBodyMode:'malformed',
    messages:[message(1105,'offline malformed webhook response')],
  });
  await a.waitFor(()=>a.deadLetters().length || a.stdout.includes('handled 1'));
  assert.equal(a.webhookCalls.length,1);
  assert.equal(a.deadLetters()[0]?.reason,'webhook_delivery_unknown');
  assert.equal(a.sent.length,0);
});

test('real Webhook bridge holds valid nonempty JSON without a supported reply instead of claiming acceptance', {timeout:10000}, async t=>{
  const a=await bridgeFixture(t,{
    adapterMode:'webhook',
    webhookResponses:{'offline vague success':{status:200,data:{ok:true,diagnostic:'offline-private-upstream-description'}}},
    messages:[message(1106,'offline vague success')],
  });
  await a.waitFor(()=>a.deadLetters().length || a.stdout.includes('handled 1'));
  assert.equal(a.deadLetters()[0]?.reason,'webhook_delivery_unknown');
  assert.equal(a.webhookCalls.length,1);
  assert.equal(a.sent.length,0);
  assert.doesNotMatch(a.stdout,/offline-private-upstream-description/);
});

test('real Webhook bridge treats wrongly typed successful text as unknown and does not repost', {timeout:9500}, async t=>{
  const a=await bridgeFixture(t,{messages:[message(3424,'offline invalid Webhook text')],adapterMode:'webhook',webhookResponses:{
    'offline invalid Webhook text':{status:200,data:{text:42,trace:'offline-private-webhook-note'}},
    'offline good independent Webhook task':{status:200,data:{text:'independent confirmed Webhook text'}},
  }});
  await a.waitFor(()=>a.deadLetters().length || a.stdout.includes('handled 1') || a.sent.length);
  assert.equal(a.deadLetters()[0]?.reason,'webhook_delivery_unknown');
  assert.equal(a.webhookCalls.length,1);
  assert.equal(a.sent.length,0);
  assert.doesNotMatch(a.stdout+a.stderr,/offline-private-webhook-note/);
  a.incoming.push(message(3425,'offline good independent Webhook task'));
  await a.waitFor(()=>a.sent.some(x=>x.text==='independent confirmed Webhook text'));
  assert.equal(a.webhookCalls.length,2,'only the first request and the independent follow-up');
  assert.equal(a.sent.length,1);
});

test('real Webhook bridge rejects broken UTF-8 but preserves valid split Unicode replies',{timeout:10000},async t=>{
  const first=message(3454,'offline invalid Webhook wire bytes'),second=message(3455,'offline split UTF-8 Webhook body');
  const badBytes=[Buffer.from('{\"text\":\"offline malformed bytes '),Buffer.from([0xc3,0x28]),Buffer.from('\"}')];
  const chinese='离线中文回件';const encoded=Buffer.from(chinese);
  const valid=[Buffer.from('{\"text\":\"'),encoded.subarray(0,1),encoded.subarray(1,4),encoded.subarray(4),Buffer.from('\"}')];
  const a=await bridgeFixture(t,{messages:[first],adapterMode:'webhook',webhookResponses:{
    [first.text]:{status:200,rawChunks:badBytes},[second.text]:{status:200,rawChunks:valid},
  }});
  await a.waitFor(()=>a.deadLetters().length || a.sent.length);
  assert.equal(a.deadLetters()[0]?.reason,'webhook_delivery_unknown');
  assert.equal(a.sent.length,0);
  assert.equal(a.webhookCalls.length,1);
  assert.doesNotMatch(a.stdout+a.stderr,/offline malformed bytes/);
  a.incoming.push(second);
  await a.waitFor(()=>a.sent.some(x=>x.text===chinese));
  assert.equal(a.sent.length,1);
  assert.equal(a.webhookCalls.length,2);
});

test('real Webhook bridge bounds chunked reply bytes and holds uncertain acceptance without replay', {timeout:10000},async t=>{
  const a=await bridgeFixture(t,{adapterMode:'webhook',webhookStatus:200,webhookBodyMode:'oversized-stream',
    messages:[message(1955,'offline oversized Webhook fixture')]});
  await a.waitFor(()=>a.deadLetters().length || a.sent.length);
  assert.equal(a.deadLetters()[0]?.reason,'webhook_delivery_unknown');
  assert.equal(a.webhookCalls.length,1);
  assert.equal(a.sent.length,0);
  assert.doesNotMatch(a.stdout+a.stderr,/short reply in oversized body|x{100}/);
});

test('owner can list the five latest tasks in the correct private chat using the real bridge CLI', {timeout:16000}, async t=>{
  const a=await bridgeFixture(t,{messages:[],realIlink:true,fileAcceptAck:true,fileReplyTimeoutMs:85,preSendRecheck:false});
  const receipts=[];
  for(let i=0;i<7;i++){
    const base=message(1120+i,'fixture-private task body '+i);
    if(i===6) base.session_id='fixture-other-private';
    a.incoming.push(base);
    receipts.push(await fileTaskId(a,1120+i));
  }
  a.incoming.push(message(1140,'/cancel '+receipts[5]));
  await a.waitFor(()=>a.sent.some(x=>x.text?.startsWith(receipts[5]+'：已停止等待')));
  a.incoming.push(message(1141,'/tasks'));
  await a.waitFor(()=>a.sent.some(x=>x.text?.startsWith('最近的文件任务')) || a.hasMuseInput(1141));
  assert.equal(a.hasMuseInput(1141),false,'the command must bypass the file worker');
  const list=a.sent.find(x=>x.text?.startsWith('最近的文件任务')).text;
  assert.deepEqual(list.match(/F-[A-F0-9]{10}/g),receipts.slice(1,6).reverse());
  assert.match(list,new RegExp(receipts[5]+'：已停止等待'));
  assert.match(list,new RegExp(receipts[4]+'：已接单'));
  assert.doesNotMatch(list,/fixture-private|fixture-other|offline-owner/);
  assert.match(list,/更多：\/tasks 2/);
  a.incoming.push(message(1144,'/tasks 2'));
  await a.waitFor(()=>a.sent.some(x=>x.text?.startsWith('最近的文件任务') && x.text.includes('第 2 页'))
    || a.hasMuseInput(1144) || a.sent.some(x=>x.text?.startsWith('请使用 /tasks')));
  const second=a.sent.find(x=>x.text?.startsWith('最近的文件任务') && x.text.includes('第 2 页'));
  assert.ok(second,'the oldest task in this chat remains reachable without guessing its receipt');
  assert.equal(a.hasMuseInput(1144),false);
  assert.deepEqual(second.text.match(/F-[A-F0-9]{10}/g),[receipts[0]]);
  assert.doesNotMatch(second.text,/更多：/);
  a.incoming.push({...message(1142,'/tasks'),session_id:'fixture-other-private'});
  await a.waitFor(()=>a.sent.filter(x=>x.text?.startsWith('最近的文件任务')).length===3);
  const other=a.sent.filter(x=>x.text?.startsWith('最近的文件任务')).at(-1).text;
  assert.deepEqual(other.match(/F-[A-F0-9]{10}/g),[receipts[6]]);
  a.incoming.push(message(1143,'/status '+receipts[5]));
  await a.waitFor(()=>a.sent.filter(x=>x.text?.startsWith(receipts[5]+'：已停止等待')).length===2);
});

test('real /tasks filters show active work or attention without crossing private chat boundaries', {timeout:15000},async t=>{
  const a=await bridgeFixture(t,{messages:[],realIlink:true,fileAcceptAck:true,fileReplyTimeoutMs:85,preSendRecheck:false});
  async function accept(id,text,session_id){
    a.incoming.push({...message(id,text),...(session_id?{session_id}:{})});
    await a.waitFor(()=>a.hasMuseInput(id));
    return JSON.parse(readFileSync(join(a.inbox,id+'-owner.json'),'utf8')).file_task;
  }
  const active=await accept(1940,'offline private pending');
  const failed=await accept(1941,'offline private failed');
  writeFileAtomic(join(a.inbox,'..','outbox','1941-owner.reply.json'),JSON.stringify({task_failure:true,...failed}));
  const confirmed=await accept(1942,'offline private complete');
  await a.replyFromMuse(1942,'offline private complete','offline finished filter fixture');
  await a.waitFor(()=>a.sent.some(x=>x.text==='offline finished filter fixture'));
  const other=await accept(1943,'offline other scope','fixture-filter-other-chat');
  async function query(id,text,heading,session_id){
    const start=a.sent.length;
    a.incoming.push({...message(id,text),...(session_id?{session_id}:{})});
    await a.waitFor(()=>a.sent.slice(start).some(x=>x.text?.startsWith(heading)));
    assert.equal(a.hasMuseInput(id),false);
    return a.sent.slice(start).find(x=>x.text?.startsWith(heading)).text;
  }
  const activeList=await query(1944,'/tasks active','待处理的文件任务');
  const attentionList=await query(1945,'/tasks attention','需核对的文件任务');
  assert.deepEqual(activeList.match(/F-[A-F0-9]{10}/g),[active.receipt]);
  assert.match(activeList,new RegExp(active.receipt+'：[^\\n]+（接单至今(?:不足 1 秒|约 [0-9]+ 秒)）。'));
  assert.doesNotMatch(attentionList,/接单至今/);
  assert.deepEqual(attentionList.match(/F-[A-F0-9]{10}/g),[failed.receipt]);
  assert.doesNotMatch(activeList+attentionList,/offline private|fixture-filter-other|job_token/);
  assert.ok(!activeList.includes(confirmed.receipt) && !attentionList.includes(confirmed.receipt));
  const otherList=await query(1946,'/tasks active','待处理的文件任务','fixture-filter-other-chat');
  assert.deepEqual(otherList.match(/F-[A-F0-9]{10}/g),[other.receipt]);
  const done=await query(2010,'/tasks done','已确认回传的文件任务');
  assert.deepEqual(done.match(/F-[A-F0-9]{10}/g),[confirmed.receipt]);
  assert.doesNotMatch(done,/offline private|job_token/);
  const otherDone=await query(2011,'/tasks done','当前私聊暂时没有已确认回传的文件任务','fixture-filter-other-chat');
  assert.ok(!otherDone.includes(confirmed.receipt));
  const end=await query(2012,'/tasks done 2','这一页没有可查看的文件任务');
  assert.match(end,/上一页：\/tasks done 1/);
  assert.match(await query(1947,'/tasks bogus','请使用 /tasks'),/active.*attention.*done/);
});

test('real bridge intercepts tasks from guests or unverified chat scopes without revealing task IDs', {timeout:12000}, async t=>{
  const a=await bridgeFixture(t,{messages:[message(1150,'fixture-private operational task')],realIlink:true,fileAcceptAck:true,fileReplyTimeoutMs:85});
  const receipt=await fileTaskId(a,1150);
  const before=a.sent.length;
  a.incoming.push(message(1151,'/tasks','guest'));
  a.incoming.push({...message(1152,'/tasks'),group_id:'fixture-unverified-group'});
  await a.waitFor(()=>(a.incoming.length===0 && a.relayInbox().length===0) || a.hasMuseInput(1152));
  await delay(165);
  assert.equal(a.hasMuseInput(1152),false);
  assert.equal(existsSync(join(a.inbox,'1151-guest.json')),false);
  assert.equal(a.sent.length,before,'guest and group must not get task metadata');
  assert.equal(a.sent.filter(x=>x.text?.includes(receipt)).length,0);
  a.incoming.push(message(1153,'/status '+receipt));
  await a.waitFor(()=>a.sent.some(x=>x.text?.includes(receipt)));
});

test('ordinary bridge refuses to mark a contradictory HTTP error receipt as delivered', {timeout:10000}, async t=>{
  const a=await bridgeFixture(t,{adapterMode:'webhook',webhookStatus:200,
    messages:[message(1180,'offline contradictory relay acknowledgment')],
    sendAck:()=>({status:503,data:{ok:true,message_id:8301}}),
  });
  await a.waitFor(()=>a.deadLetters().length || a.stdout.includes('handled 1'));
  assert.equal(a.sent.length,1);
  assert.equal(a.deadLetters()[0]?.reason,'wechat_delivery_unknown');
  assert.equal(a.quoteEntries()['8301'],undefined);
});

test('a failed optional inbound quote snapshot does not drop the actual Agent task', {timeout:9500},async t=>{
  const a=await bridgeFixture(t,{
    adapterMode:'webhook',webhookStatus:200,preSendRecheck:false,failQuoteWriteFor:'2470',
    messages:[message(2470,'synthetic work survives quote metadata failure')],
  });
  await a.waitFor(()=>a.quoteFaultObserved());
  await a.waitFor(()=>a.sent.length===1||a.webhookCalls.length>1,3500);
  assert.equal(a.sent.length,1);
  assert.deepEqual(a.webhookCalls.map(m=>m.text),['synthetic work survives quote metadata failure']);
  assert.match(a.stdout,/inbound_quote_cache_unavailable/);
});

test('real bridge does not repeat confirmed delivery when the outbound quote index cannot be persisted', {timeout:10000}, async t=>{
  const a=await bridgeFixture(t,{
    adapterMode:'webhook',webhookStatus:200, failQuoteWriteFor:'9961',
    messages:[message(1190,'offline task whose reply is confirmed before bookkeeping')],
    sendAck:(_,state)=>({status:200,data:{ok:true,message_id:9960+state.sent.length}}),
  });
  await a.waitFor(()=>a.sent.length>1 || a.stdout.includes('wechat_confirmed_local_state_failed'));
  assert.equal(a.quoteFaultObserved(),true);
  assert.equal(a.sent.length,1,'the already-confirmed send is not submitted twice\n'+a.stdout);
  assert.equal(a.webhookCalls.length,1);
  a.incoming.push(message(1190,'offline duplicate of already-confirmed task'));
  a.incoming.push(message(1191,'next independent offline task'));
  await a.waitFor(()=>a.stdout.includes('handled 1 message(s)') && a.webhookCalls.length>=2);
  assert.deepEqual(a.webhookCalls.map(p=>p.text),[
    'offline task whose reply is confirmed before bookkeeping','next independent offline task',
  ]);
  await a.waitFor(()=>a.sent.length>=2);
  assert.equal(a.sent.length,2);
});

test('real bridge preserves a partial-delivery hold if indexing the confirmed chunk fails', {timeout:10000}, async t=>{
  const a=await bridgeFixture(t,{
    adapterMode:'webhook',webhookStatus:200,webhookText:'g'.repeat(1800)+'tail',failQuoteWriteFor:'9962',
    messages:[message(1192,'offline partial receipt with a metadata fault')],
    sendAck:(_,state)=>state.sent.length===1
      ? {status:200,data:{ok:true,message_id:9962}}
      : {status:409,data:{ok:false,error:'not_logged_in'}},
  });
  await a.waitFor(()=>a.deadLetters().length || a.stdout.includes('fixture outbound quote write failed'));
  assert.equal(a.quoteFaultObserved(),true);
  assert.equal(a.sent.length,2);
  assert.equal(a.webhookCalls.length,1);
  assert.equal(a.deadLetters()[0]?.reason,'wechat_delivery_partial');
});

test('a real bridge restores only cached quotes from the same verified login and private conversation', {timeout:14000},async t=>{
  const original='synthetic text from the first private scope';
  const a=await bridgeFixture(t,{adapterMode:'webhook',webhookStatus:200,realIlink:true,preSendRecheck:false,
    messages:[{...message(2400,original),session_id:'offline-first-thread'}]});
  const read=async text=>{
    await a.waitFor(()=>a.webhookCalls.some(x=>x.text===text),6000);
    return a.webhookCalls.find(x=>x.text===text);
  };
  await read(original);
  a.incoming.push({...message(2401,'same private scope'),session_id:'offline-first-thread',quote_msg_id:2400});
  assert.equal((await read('same private scope')).quoted_message?.text,original);
  a.incoming.push({...message(2402,'different private scope'),session_id:'offline-second-thread',quote_msg_id:2400});
  const other=await read('different private scope');
  assert.equal(other.quoted_message,undefined);
  assert.doesNotMatch(JSON.stringify(other),/first private scope/);
  a.incoming.push({...message(2403,'unproven group scope'),session_id:'offline-first-thread',group_id:'offline-group',quote_msg_id:2400});
  const group=await read('unproven group scope');
  assert.equal(group.quoted_message,undefined);
  a.changeRelaySession();
  a.incoming.push({...message(2404,'same name under new login'),session_id:'offline-first-thread',quote_msg_id:2400});
  const rebound=await read('same name under new login');
  assert.equal(rebound.quoted_message,undefined);
  assert.doesNotMatch(JSON.stringify(rebound),/first private scope/);
});

test('actual bridge safely projects restored legacy quote content after a restart', {timeout:12000},async t=>{
  const room='offline-restored-quote';
  const a=await bridgeFixture(t,{adapterMode:'webhook',webhookStatus:204,webhookBodyMode:'empty',realIlink:true,preSendRecheck:false,
    messages:[{...message(3005,'offline seed base'),session_id:room}]});
  await a.waitFor(()=>a.webhookCalls.length===1);
  await a.stopBridge();
  const file=join(a.inbox,'..','..','bindings','default','.quote-index.json');
  const history=JSON.parse(readFileSync(file,'utf8'));
  const key=Object.keys(history).find(x=>x.endsWith(':3005'));
  assert.ok(key,'actual offline inbound cache saved an exact verified key');
  history[key]={...history[key],title:'名'.repeat(255)+'🚗fixture-title-tail',
    text:'字'.repeat(2000)+'fixture-text-tail',media_names:['档'.repeat(128)+'fixture-name-tail',{some:'fixture-private-wrong-name'}],
    private_legacy_field:'fixture-private-unrecognized'};
  writeFileSync(file,JSON.stringify(history));
  a.startBridge();
  a.incoming.push({...message(3006,'offline restore old quote'),session_id:room,quote_msg_id:3005});
  await a.waitFor(()=>a.webhookCalls.length===2);
  const quote=a.webhookCalls[1].quoted_message;
  assert.equal(quote.message_id,'3005');
  assert.equal(quote.text,'字'.repeat(2000));
  assert.equal(quote.title,'名'.repeat(255));
  assert.deepEqual(quote.media_names,['档'.repeat(128)]);
  assert.doesNotMatch(JSON.stringify(quote),/fixture-(?:private|.*tail)/);
});

test('real bridge coalesces quote journal writes for one inbound burst without losing its first item', {timeout:10000},async t=>{
  const a=await bridgeFixture(t,{adapterMode:'webhook',webhookStatus:204,webhookBodyMode:'empty',realIlink:true,countQuoteWrites:true,preSendRecheck:false,
    messages:[0,1,2,3].map(i=>({...message(2410+i,'synthetic burst item '+i),session_id:'offline-quote-burst'}))});
  await a.waitFor(()=>a.webhookCalls.length===1);
  assert.deepEqual(a.webhookCalls[0].message_ids,[2410,2411,2412,2413]);
  assert.equal(a.quoteWrites(),1,'one persisted snapshot for four inbound notes');
  a.incoming.push({...message(2415,'quote the oldest item'),session_id:'offline-quote-burst',quote_msg_id:2410});
  await a.waitFor(()=>a.webhookCalls.length===2);
  assert.equal(a.webhookCalls[1].quoted_message?.text,'synthetic burst item 0');
  assert.equal(a.quoteWrites(),2);
});

test('a real bridge with quote cache disabled forwards only inline quotes and leaves old history untouched', {timeout:10000},async t=>{
  const old={2430:{message_id:'2430',from_user_id:'owner',text:'synthetic stored quote',media_names:[],at:Date.now()}};
  const a=await bridgeFixture(t,{adapterMode:'webhook',webhookStatus:204,webhookBodyMode:'empty',preSendRecheck:false,quoteCacheDays:0,quoteFileSeed:old,countQuoteWrites:true,
    messages:[{...message(2431,'offline cache disabled'),quote_msg_id:2430}]});
  await a.waitFor(()=>a.webhookCalls.length===1);
  assert.equal(a.webhookCalls[0].quoted_message,undefined);
  a.incoming.push({...message(2432,'offline inline quote'),ref_msg:{message_id:2430,title:'private inline',
    message_item:{text_item:{text:'synthetic provider quote'}}}});
  await a.waitFor(()=>a.webhookCalls.length===2);
  assert.equal(a.webhookCalls[1].quoted_message?.text,'synthetic provider quote');
  assert.equal(a.quoteWrites(),0);
  assert.equal(a.disabledQuoteWasRead(),false);
  assert.deepEqual(a.quoteEntries(),old);
});

test('a real bridge bounds normalized inline quotes and discards malformed quote file names', {timeout:11000},async t=>{
  const title='字'.repeat(255)+'🚗'+'synthetic private title tail';
  const a=await bridgeFixture(t,{adapterMode:'webhook',webhookStatus:204,webhookBodyMode:'empty',preSendRecheck:false,realIlink:true,
    messages:[{...message(2460,'offline trim inline quote'),ref_msg:{message_id:6960,title,
      message_item:{file_item:{file_name:{placeholder:'synthetic private object'}}}}}]});
  await a.waitFor(()=>a.webhookCalls.length===1);
  const quote=a.webhookCalls[0].quoted_message;
  assert.equal(quote.title,'字'.repeat(255));
  assert.equal(quote.text,'字'.repeat(255));
  assert.deepEqual(quote.media_names,['file']);
  assert.doesNotMatch(JSON.stringify(quote),/synthetic private|\\ud83d/i);
});

test('actual bridge keeps unreadable audit history while presenting the allowed task once',{timeout:9000},async t=>{
  const original='{\"offline-fake-damaged-audit\":';
  const state=await bridgeFixture(t,{adapterMode:'webhook',webhookStatus:200,webhookText:'offline audit owner result',
    messages:[message(3431,'offline failed admission','unlisted-synthetic-sender'),message(3432,'offline audit owner task')],pendingSenderSeed:original});
  const root=join(state.inbox,'..','..');
  const audit=join(root,'bindings','default','.pending-senders.json');
  await state.waitFor(()=>state.sent.some(result=>result.text==='offline audit owner result'));
  assert.equal(readFileSync(audit,'utf8'),original);
  assert.deepEqual(state.webhookCalls.map(x=>x.text),['offline audit owner task']);
  assert.equal(state.sent.filter(result=>result.text==='offline audit owner result').length,1);
  assert.match(state.stdout,/pending_sender_log_unavailable/);
  assert.doesNotMatch(state.stdout+state.stderr,/offline-fake-damaged-audit|offline failed admission/);
});

test('actual bridge denies outsiders and still delivers allowed work if recording the denied sender fails', {timeout:10000},async t=>{
  const a=await bridgeFixture(t,{adapterMode:'webhook',webhookStatus:200,preSendRecheck:false,failPendingSenderWrite:true,
    messages:[message(3060,'offline disallowed request','offline-unapproved'),message(3061,'offline allowed work','owner')]});
  await a.waitFor(()=>a.webhookCalls.length>0&&a.sent.length>0,3500);
  assert.deepEqual(a.webhookCalls.map(p=>p.text),['offline allowed work']);
  assert.equal(a.sent.length,1);
  assert.match(a.stdout,/pending_sender_log_unavailable/);
  assert.doesNotMatch(a.stdout+a.stderr,/fixture-private pending writer fault/);
});

test('a malformed local quote history is preserved while the real bridge still forwards inline quotes', {timeout:10000},async t=>{
  const damaged='{"synthetic-history-private":';
  const a=await bridgeFixture(t,{adapterMode:'webhook',webhookStatus:200,preSendRecheck:false,realIlink:true,countQuoteWrites:true,
    quoteFileSeed:damaged,messages:[{...message(2481,'offline request after damaged quote history'),
      ref_msg:{message_id:2480,message_item:{text_item:{text:'synthetic inline quote'}}}}]});
  await a.waitFor(()=>a.webhookCalls.length===1&&a.upstream.some(event=>event.path.endsWith('/sendmessage')));
  assert.equal(a.webhookCalls[0].quoted_message?.text,'synthetic inline quote');
  assert.equal(a.rawQuoteEntries(),damaged);
  assert.equal(a.quoteWrites(),0);
  assert.match(a.stdout,/stored_quote_history_unavailable/);
  assert.doesNotMatch(a.stdout+a.stderr,/synthetic-history-private/);
});

test('a dead-letter write failure does not drop another item or cause the Agent to run again', {timeout:12000}, async t=>{
  const a=await bridgeFixture(t,{
    adapterMode:'webhook',webhookStatus:200,failDeadLetter:true,
    messages:[message(1200,'offline rejected'),message(1201,'offline successful','guest')],
    webhookResponses:{'offline rejected':{status:403,data:{ok:false}},'offline successful':{status:200,data:{text:'other task delivered'}},
      'offline later':{status:200,data:{text:'later task delivered'}}},
  });
  await a.waitFor(()=>a.deadFaultObserved());
  await a.waitFor(()=>a.sent.some(x=>x.text==='other task delivered')
    ||a.stdout.includes('fixture-private-dead-letter-write-failure'));
  assert.ok(a.sent.some(x=>x.text==='other task delivered'),'the rest of an already fetched batch still runs');
  assert.deepEqual(a.webhookCalls.map(x=>x.text),['offline rejected','offline successful']);
  a.incoming.push(message(1202,'offline later'));
  await delay(300);
  assert.equal(a.webhookCalls.length,2,'do not pull more work while the diagnostic cannot be saved');
  a.allowDeadLetterWrite();
  await a.waitFor(()=>a.stdout.includes('dead_letter_local_state_recovered')&&a.sent.some(x=>x.text==='later task delivered'));
  assert.deepEqual(a.deadLetters().map(row=>[row.message.message_id,row.reason]),[[1200,'webhook_http_403']]);
  assert.deepEqual(a.webhookCalls.map(x=>x.text),['offline rejected','offline successful','offline later']);
  assert.deepEqual(a.sent.map(x=>x.text),['other task delivered','later task delivered']);
  assert.doesNotMatch(a.stdout+a.stderr,/fixture-private-dead-letter-write-failure/);
});

test('owner bridge help is local, leaves an armed probe alone, and does not take the Agent /help', {timeout:13000},async t=>{
  const a=await bridgeFixture(t,{messages:[],realIlink:true,fileAcceptAck:false,fileReplyTimeoutMs:85,preSendRecheck:false});
  a.incoming.push(message(1300,'/ai test'));
  await a.waitFor(()=>a.sent.some(x=>x.text?.includes('已开启一次假后端测试')));
  a.incoming.push(message(1301,'/bridge help'));
  await a.waitFor(()=>a.sent.some(x=>x.text?.startsWith('微信桥命令')) || a.sent.some(x=>x.text?.startsWith('【假后端测试】')));
  const help=a.sent.find(x=>x.text?.startsWith('微信桥命令'))?.text;
  assert.ok(help,'the help page must not consume an armed model probe');
  assert.match(help,/\/tasks.*\n.*\/status.*\n.*\/cancel/);
  assert.match(help,/DeepSeek.*计费/);
  assert.doesNotMatch(help,/fixture|job_token|F-[A-F0-9]{10}/);
  assert.equal(a.hasMuseInput(1301),false);
  a.incoming.push(message(1301,'/bridge help'),message(1302,'real synthetic probe input'));
  await a.waitFor(()=>a.sent.some(x=>x.text?.startsWith('【假后端测试】')));
  assert.equal(a.hasMuseInput(1302),false);
  a.incoming.push(message(1303,'/help'));
  await a.waitFor(()=>a.hasMuseInput(1303));
  assert.equal(a.sent.filter(x=>x.text?.startsWith('微信桥命令')).length,1);
});

test('bridge help from a guest or an unverified group is not returned and never invokes an Agent', {timeout:10000},async t=>{
  const a=await bridgeFixture(t,{messages:[],realIlink:true,fileAcceptAck:false,fileReplyTimeoutMs:85,preSendRecheck:false});
  a.incoming.push(message(1304,'/bridge help','guest'),{...message(1305,'/bridge help'),group_id:'fixture-group'});
  await a.waitFor(()=>(!a.incoming.length && !a.relayInbox().length) || a.hasMuseInput(1305));
  await delay(220);
  assert.equal(a.sent.length,0);
  assert.equal(existsSync(join(a.inbox,'1304-guest.json')),false);
  assert.equal(a.hasMuseInput(1305),false);
});

test('a paid probe stays in the same verified chat even when the owner also talks in another private chat', {timeout:13000},async t=>{
  const a=await bridgeFixture(t,{messages:[],realIlink:true,deepSeekFixture:true,fileAcceptAck:false,fileReplyTimeoutMs:85,preSendRecheck:false});
  a.incoming.push(message(1310,'/ai deepseek-test'));
  await a.waitFor(()=>a.sent.some(x=>x.text?.startsWith('已开启一次 DeepSeek 测试')));
  a.incoming.push({...message(1311,'ordinary chat unrelated to the pilot'),session_id:'second-fixture-private'});
  await a.waitFor(()=>a.hasMuseInput(1311) || a.deepSeekRequestBodies().length>0);
  assert.equal(a.deepSeekRequestBodies().length,0,'no provider dispatch outside the armed chat');
  assert.equal(a.hasMuseInput(1311),true);
  a.incoming.push(message(1312,'only the intended probe here'));
  await a.waitFor(()=>a.deepSeekRequestBodies().length===1 && a.sent.length===2);
  assert.deepEqual(a.deepSeekRequestBodies()[0].messages,[{role:'user',content:'only the intended probe here'}]);
  assert.equal(a.hasMuseInput(1312),false);
  a.incoming.push(message(1313,'next ordinary after one probe'));
  await a.waitFor(()=>a.hasMuseInput(1313));
  assert.equal(a.deepSeekRequestBodies().length,1);
});

test('a legacy unverified chat cannot arm a paid probe but retains a free mock test', {timeout:12000},async t=>{
  const a=await bridgeFixture(t,{messages:[],deepSeekFixture:true,fileAcceptAck:false,fileReplyTimeoutMs:85,preSendRecheck:false});
  a.incoming.push(message(1314,'/ai deepseek-test'));
  await a.waitFor(()=>a.sent.length===1);
  assert.match(a.sent[0].text,/测试未开启.*无法验证/);
  a.incoming.push(message(1315,'legacy ordinary'));
  await a.waitFor(()=>a.hasMuseInput(1315));
  assert.equal(a.deepSeekRequestBodies().length,0);
  a.incoming.push(message(1316,'/ai test'));
  await a.waitFor(()=>a.sent.length===2);
  a.incoming.push(message(1317,'legacy free mock'));
  await a.waitFor(()=>a.sent.length===3);
  assert.match(a.sent[2].text,/^【假后端测试】/);
  assert.equal(a.deepSeekRequestBodies().length,0);
});

test('a paid probe does not survive a different verified login for the same owner', {timeout:13000},async t=>{
  const a=await bridgeFixture(t,{messages:[],realIlink:true,deepSeekFixture:true,fileAcceptAck:false,fileReplyTimeoutMs:85,preSendRecheck:false});
  a.incoming.push(message(1318,'/ai deepseek-test'));
  await a.waitFor(()=>a.sent.some(x=>x.text?.startsWith('已开启一次 DeepSeek 测试')));
  a.changeRelaySession();
  a.incoming.push(message(1319,'ordinary text from the new login'));
  await a.waitFor(()=>a.hasMuseInput(1319) || a.deepSeekRequestBodies().length>0);
  assert.equal(a.deepSeekRequestBodies().length,0);
  assert.equal(a.hasMuseInput(1319),true);
});

test('a manually requeued file or webhook item never merges with new live messages', {timeout:11000},async t=>{
  const a=await bridgeFixture(t,{adapterMode:'webhook',webhookStatus:200,preSendRecheck:false,
    manualReplay:[message(1320,'old explicitly requeued task')],
    messages:[message(1321,'new independent live message')],
  });
  await a.waitFor(()=>a.webhookCalls.length===2 || a.webhookCalls[0]?.text?.includes('\n'));
  assert.deepEqual(a.webhookCalls.map(m=>m.text),['old explicitly requeued task','new independent live message']);
  assert.equal(a.webhookCalls[0].message_id,1320);
  assert.equal(a.webhookCalls[1].message_id,1321);
});

test('pending retry or operator replay cannot collect later messages through pre-send recheck',async()=>{
  for(const tag of [{[replayed]:true},{_attempts:1}]){
    const inputs=[];
    let checks=0;
    const original={...message(1322,'original failed task'),...tag};
    const result=await processBatch([original],{
      ownerUserId:'owner',adapter:{async onMessage(msg){inputs.push(msg.text);return {text:'synthetic normal result'};}},
      sendReply:async()=>({ok:true,message_id:789}),
      recheckNewer:async()=>++checks===1?[message(1323,'unrelated newer message')]:[],
    });
    assert.equal(result.handled,1);
    assert.equal(checks,0);
    assert.deepEqual(inputs,['original failed task']);
  }
});

test('a scoped retry from an old login is held without forwarding its contents to an Agent', {timeout:12000},async t=>{
  const a=await bridgeFixture(t,{adapterMode:'webhook',webhookStatus:200,realIlink:true,preSendRecheck:false,
    manualReplay:[{...message(1330,'stale fixture-only task'),file_push_scope:{binding:'a'.repeat(64),conversation:'b'.repeat(64)}}],
    messages:[message(1331,'fresh task on the verified login')],
  });
  await a.waitFor(()=>a.webhookCalls.some(m=>m.message_id===1331));
  assert.deepEqual(a.webhookCalls.map(m=>m.message_id),[1331]);
  assert.equal(a.deadLetters().find(row=>row.message.message_id===1330)?.reason,'retry_binding_changed');
  assert.doesNotMatch(a.stdout+a.stderr,/stale fixture-only task/);
});

test('a scoped retry needs the current binding proof; an exactly matching retry can still run', {timeout:12000},async t=>{
  for(const guardedFileRelay of [false,true]){
    const a=await bridgeFixture(t,{adapterMode:'webhook',webhookStatus:200,guardedFileRelay,preSendRecheck:false,
      manualReplay:[{...message(1332,'verified fixture replay'),file_push_scope:{binding:'a'.repeat(64),conversation:'b'.repeat(64)}}],
      messages:[message(1333,'current ordinary task')],
    });
    await a.waitFor(()=>a.webhookCalls.some(m=>m.message_id===1333));
    assert.deepEqual(a.webhookCalls.map(m=>m.message_id),guardedFileRelay?[1332,1333]:[1333]);
    if(!guardedFileRelay)assert.equal(a.deadLetters().find(row=>row.message.message_id===1332)?.reason,'retry_binding_unverified');
    else assert.equal(a.deadLetters().length,0);
  }
});

test('the owner can cancel a one-shot pilot only in its own verified chat without calling a model', {timeout:13000},async t=>{
  const a=await bridgeFixture(t,{messages:[],realIlink:true,deepSeekFixture:true,fileAcceptAck:false,fileReplyTimeoutMs:85,preSendRecheck:false});
  a.incoming.push(message(1340,'/ai deepseek-test'));
  await a.waitFor(()=>a.sent.some(x=>x.text?.startsWith('已开启一次 DeepSeek 测试')));
  a.incoming.push(message(1341,'/ai cancel','guest'),{...message(1342,'/ai cancel'),session_id:'second-fixture-private'});
  await a.waitFor(()=>a.hasMuseInput(1342)||a.sent.some(x=>x.text?.includes('没有待用测试')));
  assert.equal(a.hasMuseInput(1342),false);
  assert.equal(existsSync(join(a.inbox,'1341-guest.json')),false);
  assert.equal(a.sent.length,2);
  a.incoming.push(message(1343,'/ai cancel'));
  await a.waitFor(()=>a.deepSeekRequestBodies().length>0 || a.sent.some(x=>x.text?.includes('已取消本次测试')));
  assert.equal(a.deepSeekRequestBodies().length,0);
  assert.equal(a.hasMuseInput(1343),false);
  a.incoming.push(message(1344,'ordinary after test cancellation'));
  await a.waitFor(()=>a.hasMuseInput(1344));
  assert.equal(a.deepSeekRequestBodies().length,0);
});

test('an unexpired paid pilot may be used once, but old consent does not capture later ordinary chat',async()=>{
  let now=1000;
  let calls=0;
  const h=harness({verifiedChat:true,probeClock:()=>now,deepSeek:{availability:()=> 'ready',async generate(){calls++;return {text:'synthetic'};}}});
  await h.run([message(1350,'/ai deepseek-test')]);
  now+=119999;
  await h.run([message(1351,'intentional synthetic probe')]);
  assert.equal(calls,1);
  await h.run([message(1352,'/ai deepseek-test')]);
  now+=120000;
  await h.run([message(1353,'ordinary after the safety window')]);
  assert.equal(calls,1);
  assert.deepEqual(h.muse,['ordinary after the safety window']);
  assert.equal(h.traces().length,1);
});

test('zero file foreground wait and zero merge window remain valid and can still deliver a local result', {timeout:10000},async t=>{
  const a=await bridgeFixture(t,{messages:[message(1360,'finite zero-window task')],
    realIlink:true,mergeWindowMs:0,fileReplyTimeoutMs:0,fileAcceptAck:false,preSendRecheck:false});
  await a.replyFromMuse(1360,'finite zero-window task','verified zero-window result');
  await a.waitFor(()=>a.sent.some(x=>x.text==='verified zero-window result'));
  assert.equal(a.sent.filter(x=>x.text==='verified zero-window result').length,1);
});

test('manual requeue evidence survives an abrupt bridge loss without rerunning the uncertain work', {timeout:13000},async t=>{
  let release;
  const held=new Promise(resolve=>{release=resolve;});
  const original=message(1370,'synthetic request already received by the fixture Agent');
  const a=await bridgeFixture(t,{adapterMode:'webhook',webhookStatus:200,messages:[],manualReplay:[original],
    beforeWebhookReply(payload){ return payload.message_id===1370?held:undefined; },
  });
  try {
    await a.waitFor(()=>a.webhookCalls.some(x=>x.message_id===1370));
    await a.stopBridge('SIGKILL');
  } finally { release(); }
  const saved=a.dispatchEvidence();
  assert.ok(saved,'the collected item must outlive the bridge process');
  assert.deepEqual(saved.items.map(x=>x.message.message_id),[1370]);
  assert.equal(saved.items[0].message.text,original.text);
  a.incoming.push(message(1371,'independently authorized fresh work'));
  a.startBridge();
  await a.waitFor(()=>a.webhookCalls.some(x=>x.message_id===1371));
  assert.deepEqual(a.webhookCalls.map(x=>x.message_id),[1370,1371]);
  assert.deepEqual(a.dispatchEvidence(),saved);
  assert.doesNotMatch(a.stdout+a.stderr,/synthetic request already received/);
});

test('manual requeue records pickup before the Agent sees it and clears the hold after settlement', {timeout:10000},async t=>{
  let captured;
  const a=await bridgeFixture(t,{adapterMode:'webhook',webhookStatus:200,messages:[],
    manualReplay:[message(1372,'synthetic known success')],
    beforeWebhookReply(_,state){ captured=state.dispatchEvidence(); },
  });
  await a.waitFor(()=>a.sent.length===1 && !a.dispatchEvidence()?.items.length);
  assert.deepEqual(captured?.items.map(x=>x.message.message_id),[1372]);
  assert.ok(!a.dispatchEvidence()?.items.length);
});

test('graceful shutdown protects newly pending ordinary work when the original requeue queue is unreadable', {timeout:13000},async t=>{
  const original=message(1380,'fixture-only pending task');
  const damaged='fixture malformed private queue';
  const a=await bridgeFixture(t,{adapterMode:'webhook',webhookStatus:200,messages:[original],fixtureQueueText:damaged,
    fixtureGracefulAfterInbox:true,mergeWindowMs:60000,preSendRecheck:false});
  await a.waitFor(()=>a.stdout.includes('bridge stopped') || a.shutdownHolds().length>0);
  await a.stopBridge();
  const held=a.shutdownHolds();
  assert.equal(held.length,1);
  assert.deepEqual(held[0].items.map(m=>m.message_id),[1380]);
  assert.equal(held[0].items[0].text,original.text);
  assert.equal(a.queueText(),damaged);
  assert.equal(a.webhookCalls.length,0);
  assert.doesNotMatch(a.stdout+a.stderr,/fixture-only pending task|fixture malformed private queue/);
  const restartAt=a.stdout.length;
  a.startBridge();
  await a.waitFor(()=>a.stdout.slice(restartAt).includes('requeue pickup unavailable'));
  assert.equal(a.webhookCalls.some(m=>m.message_id===1380),false);
  assert.deepEqual(a.shutdownHolds(),held);
});

test('owner cancel cannot update either task when a stored receipt is ambiguous in the verified chat', {timeout:13000},async t=>{
  const a=await bridgeFixture(t,{messages:[message(1390,'synthetic first pending item')],realIlink:true,fileAcceptAck:true,
    fileReplyTimeoutMs:50,preSendRecheck:false});
  await fileTaskId(a,1390);
  a.incoming.push(message(1391,'synthetic second pending item'));
  await fileTaskId(a,1391);
  await a.stopBridge('SIGKILL');
  const index=join(a.inbox,'..','..','bindings','default','.run','file-delivery','index.json');
  const rows=JSON.parse(readFileSync(index,'utf8'));
  assert.equal(rows.length,2);
  rows[1].receipt=rows[0].receipt;
  const journal=JSON.stringify(rows);
  writeFileSync(index,journal);
  a.startBridge();
  a.incoming.push(message(1392,'/cancel '+rows[0].receipt));
  await a.waitFor(()=>a.sent.length>=1);
  assert.match(a.sent.at(-1).text,/任务号.*歧义/);
  assert.equal(readFileSync(index,'utf8'),journal);
});

test('a buffered ordinary request from a replaced verified login never reaches the Webhook Agent', {timeout:12500},async t=>{
  let changed=false;
  const old=message(1400,'synthetic buffered work from the prior login');
  const fresh=message(1401,'synthetic work after user relinked');
  const a=await bridgeFixture(t,{adapterMode:'webhook',webhookStatus:200,realIlink:true,preSendRecheck:false,mergeWindowMs:350,
    messages:[old],
    beforeRelay(path,payload,state){
      if(path==='/poll' && payload.peek && !changed){
        changed=true;
        state.changeRelaySession();
        state.incoming.push(fresh);
      }
    },
  });
  await a.waitFor(()=>a.webhookCalls.some(m=>m.message_id===1401));
  assert.equal(changed,true);
  assert.deepEqual(a.webhookCalls.map(m=>m.message_id),[1401]);
  assert.equal(a.deadLetters().find(row=>row.message.message_id===1400)?.reason,'inbound_binding_changed');
  assert.doesNotMatch(a.stdout+a.stderr,/synthetic buffered work from the prior login/);
});

test('a Webhook reply already in flight is held if the verified login changes before its send', {timeout:13000},async t=>{
  const prior=message(1950,'offline request dispatched before login changed');
  const fresh=message(1951,'offline request after the replacement login');
  const a=await bridgeFixture(t,{adapterMode:'webhook',realIlink:true,preSendRecheck:false,messages:[prior],
    webhookResponses:{
      [prior.text]:{status:200,data:{text:'offline stale Agent reply'}},
      [fresh.text]:{status:200,data:{text:'offline current Agent reply'}},
    },
    beforeWebhookReply(payload,state){ if(payload.message_id===prior.message_id) state.changeRelaySession(); },
  });
  const sentTexts=()=>a.upstream.filter(x=>x.path.endsWith('/sendmessage'))
    .flatMap(x=>x.inputs.msg.item_list.map(item=>item.text_item?.text).filter(Boolean));
  await a.waitFor(()=>a.deadLetters().length || sentTexts().includes('offline stale Agent reply'));
  assert.deepEqual(sentTexts(),[],'an earlier Agent result must not reach the replacement login');
  assert.equal(a.deadLetters()[0]?.reason,'reply_binding_changed');
  assert.equal(a.deadLetters()[0]?.message.message_id,prior.message_id);
  a.incoming.push(fresh);
  await a.waitFor(()=>sentTexts().includes('offline current Agent reply'));
  assert.deepEqual(sentTexts(),['offline current Agent reply']);
  assert.deepEqual(a.webhookCalls.map(x=>x.message_id),[prior.message_id,fresh.message_id]);
});

test('bridge keeps a Webhook explicit unknown outcome in non-replayable diagnostics', {timeout:10000},async t=>{
  const a=await bridgeFixture(t,{messages:[message(1410,'synthetic example uncertainty')],adapterMode:'webhook',
    webhookResponses:{'synthetic example uncertainty':{status:409,data:{error:'local_agent_outcome_unknown'},
      headers:{'x-relay-agent-outcome':'unknown'}}}});
  await a.waitFor(()=>a.deadLetters().length===1);
  assert.equal(a.webhookCalls.length,1);
  assert.equal(a.sent.length,0);
  assert.equal(a.deadLetters()[0].reason,'webhook_delivery_unknown');
  assert.doesNotMatch(a.stdout+a.stderr,/synthetic example uncertainty/);
});

test('real /status reports how long the owner waited and freezes it at confirmed delivery', {timeout:11000},async t=>{
  const a=await bridgeFixture(t,{messages:[message(1957,'offline timed status request')],realIlink:true,
    fileAcceptAck:true,fileReplyTimeoutMs:85,preSendRecheck:false});
  const id=await fileTaskId(a,1957);
  a.incoming.push(message(1958,'/status '+id));
  await a.waitFor(()=>a.sent.some(x=>x.text?.startsWith(id+'：已接单')));
  assert.match(a.sent.find(x=>x.text?.startsWith(id+'：已接单')).text,/接单至今(?:不足 1 秒|约 [0-9]+ 秒)/);
  await a.replyFromMuse(1957,'offline timed status request','offline timed reply');
  await a.waitFor(()=>a.sent.some(x=>x.text==='offline timed reply'));
  a.incoming.push(message(1959,'/status '+id));
  await a.waitFor(()=>a.sent.some(x=>x.text?.startsWith(id+'：已完成')));
  assert.match(a.sent.find(x=>x.text?.startsWith(id+'：已完成')).text,/接单到微信上游确认(?:不足 1 秒|约 [0-9]+ 秒)/);
  assert.equal(a.hasMuseInput(1958),false);
  assert.equal(a.hasMuseInput(1959),false);
});

test('old verified Webhook attachment cannot request an upload ticket through the replacement login', {timeout:13000},async t=>{
  const old=message(1960,'offline old attachment work');
  const fresh=message(1961,'offline new after attachment hold');
  const replies={
    [old.text]:{status:200,data:{}},
    [fresh.text]:{status:200,data:{text:'offline fresh attachment-control reply'}},
  };
  const a=await bridgeFixture(t,{adapterMode:'webhook',realIlink:true,preSendRecheck:false,messages:[old],webhookResponses:replies,
    beforeWebhookReply(payload,state){
      if(payload.message_id!==old.message_id) return;
      const output=join(state.inbox,'..','..','offline-old-webhook.txt');
      writeFileSync(output,'synthetic test bytes only');
      replies[old.text].data.file_path=output;
      state.changeRelaySession();
    },
  });
  const uploads=()=>a.upstream.filter(x=>x.path.endsWith('/getuploadurl'));
  await a.waitFor(()=>uploads().length || a.deadLetters().length);
  assert.equal(uploads().length,0,'do not ask the new login to authorize the old result');
  assert.equal(a.deadLetters()[0]?.reason,'reply_binding_changed');
  a.incoming.push(fresh);
  await a.waitFor(()=>a.upstream.some(x=>x.path.endsWith('/sendmessage')));
  assert.deepEqual(a.webhookCalls.map(x=>x.message_id),[old.message_id,fresh.message_id]);
  assert.equal(uploads().length,0);
});

test('real /status tells the owner the useful next step for a stopped producer result', {timeout:10500},async t=>{
  const a=await bridgeFixture(t,{messages:[message(1962,'offline actionable task')],realIlink:true,
    fileAcceptAck:true,fileReplyTimeoutMs:85,preSendRecheck:false});
  const id=await fileTaskId(a,1962);
  const input=JSON.parse(readFileSync(join(a.inbox,'1962-owner.json'),'utf8'));
  writeFileAtomic(join(a.inbox,'..','outbox','1962-owner.reply.json'),JSON.stringify({task_failure:true,...input.file_task,
    raw_error:'fixture-private-producer-output'}));
  a.incoming.push(message(1963,'/status '+id));
  await a.waitFor(()=>a.sent.some(x=>x.text?.startsWith(id+'：已明确失败')));
  const answer=a.sent.find(x=>x.text?.startsWith(id+'：已明确失败')).text;
  assert.match(answer,/先在助手里检查为何没有产出/);
  assert.doesNotMatch(answer,/job_token|fixture-private-producer|offline actionable task/);
  assert.equal(a.hasMuseInput(1963),false);
});

test('real /bridge doctor describes only this private chat and does not call the Agent', {timeout:14500},async t=>{
  const a=await bridgeFixture(t,{messages:[],realIlink:true,fileAcceptAck:true,fileReplyTimeoutMs:85,preSendRecheck:false});
  async function add(id,text,session_id){
    a.incoming.push({...message(id,text),...(session_id?{session_id}:{})});
    await a.waitFor(()=>a.hasMuseInput(id));
    return JSON.parse(readFileSync(join(a.inbox,id+'-owner.json'),'utf8')).file_task;
  }
  await add(1970,'fixture-private-doctor pending');
  const failure=await add(1971,'fixture-private-doctor failed');
  writeFileAtomic(join(a.inbox,'..','outbox','1971-owner.reply.json'),JSON.stringify({task_failure:true,...failure}));
  a.incoming.push(message(1972,'/status '+failure.receipt));
  await a.waitFor(()=>a.sent.some(x=>x.text?.startsWith(failure.receipt+'：已明确失败')));
  await add(1973,'fixture-private-other doctor','fixture-other-doctor-conversation');
  function doctorAnswers(){return a.sent.filter(x=>x.text?.startsWith('微信桥已收到这条检查消息'));}
  a.incoming.push(message(1974,'/bridge doctor'));
  await a.waitFor(()=>doctorAnswers().length || a.hasMuseInput(1974));
  assert.equal(a.hasMuseInput(1974),false);
  assert.match(doctorAnswers()[0].text,/1 个待处理，1 个需核对/);
  assert.match(doctorAnswers()[0].text,/不能确认助手在线/);
  assert.doesNotMatch(doctorAnswers()[0].text,/F-[A-F0-9]{10}|fixture-private-|offline-owner/);
  a.incoming.push({...message(1975,'/bridge doctor'),session_id:'fixture-other-doctor-conversation'});
  await a.waitFor(()=>doctorAnswers().length===2);
  assert.match(doctorAnswers()[1].text,/1 个待处理，0 个需核对/);
  a.incoming.push(message(1976,'/bridge doctor','guest'),{...message(1977,'/bridge doctor'),group_id:'fixture-unverified'});
  await a.waitFor(()=>a.incoming.length===0 && a.relayInbox().length===0);
  await delay(160);
  assert.equal(doctorAnswers().length,2);
  assert.equal(a.hasMuseInput(1977),false);
  assert.equal(existsSync(join(a.inbox,'1976-guest.json')),false);
});

test('real bridge opts out of redirects for both the configured Agent Webhook and its relay', {timeout:9500},async t=>{
  const a=await bridgeFixture(t,{messages:[message(1978,'offline direct endpoints only')],adapterMode:'webhook',
    webhookStatus:200,webhookText:'safe offline direct reply',traceRelayPolicy:true,preSendRecheck:false});
  await a.waitFor(()=>a.sent.some(x=>x.text==='safe offline direct reply'));
  assert.ok(a.requestPolicies().includes('/fixture-webhook:error'));
  assert.ok(a.requestPolicies().includes('/send:error'));
});

test('configured Webhook output folder refuses an unrelated fixture path and allows an approved relative file', {timeout:13000},async t=>{
  const denied=message(1980,'offline unrelated project result');
  const granted=message(1981,'offline approved project result');
  const responses={
    [denied.text]:{status:200,data:{}},
    [granted.text]:{status:200,data:{file_path:'approved-fixture.txt'}},
  };
  const a=await bridgeFixture(t,{adapterMode:'webhook',realIlink:true,preSendRecheck:false,webhookOutputRoot:true,
    messages:[denied],webhookResponses:responses,beforeWebhookReply(payload,state){
      if(payload.message_id===denied.message_id){
        const dummy=join(state.webhookOutputRoot,'..','offline-sibling.txt');
        writeFileSync(dummy,'synthetic outside bytes');
        responses[denied.text].data.file_path=dummy;
      } else writeFileSync(join(state.webhookOutputRoot,'approved-fixture.txt'),'synthetic allowed bytes');
    },
  });
  const uploads=()=>a.upstream.filter(x=>x.path.endsWith('/getuploadurl'));
  await a.waitFor(()=>a.deadLetters().length || uploads().length);
  assert.equal(uploads().length,0,'refuse before asking for upload authorization');
  assert.equal(a.deadLetters()[0]?.reason,'webhook_output_refused');
  a.incoming.push(granted);
  await a.waitFor(()=>a.upstream.some(x=>x.path.endsWith('/sendmessage')));
  assert.equal(uploads().length,1);
  assert.equal(a.mediaUploadCount(),1);
  assert.deepEqual(a.webhookCalls.map(x=>x.message_id),[denied.message_id,granted.message_id]);
  assert.doesNotMatch(a.stdout+a.stderr,/offline-sibling.txt|synthetic outside bytes/);
});

test('real bridge holds a locally reported receipt if the relay control response exceeds the metadata cap', {timeout:10000},async t=>{
  const a=await bridgeFixture(t,{messages:[message(1983,'offline bounded relay metadata')],adapterMode:'webhook',
    webhookStatus:200,webhookText:'single offline submission',preSendRecheck:false,
    sendAck:()=>({status:200,data:{ok:true,message_id:8662,body:'z'.repeat(1024*1024)}}),
  });
  await a.waitFor(()=>a.deadLetters().length || a.stdout.includes('handled 1'));
  assert.equal(a.deadLetters()[0]?.reason,'wechat_delivery_unknown');
  assert.equal(a.sent.length,1);
  assert.equal(a.webhookCalls.length,1);
  assert.doesNotMatch(a.stdout,/z{60}/);
});

test('a hanging local typing service cannot block real bridge Webhook dispatch or reply', {timeout:11500},async t=>{
  const typing=[], held=[];
  const a=await bridgeFixture(t,{adapterMode:'webhook',realIlink:true,preSendRecheck:false,enableTyping:true,
    messages:[message(1980,'offline test with stalled typing service')],webhookStatus:200,webhookText:'offline reply without typing',
    beforeRelay(path){
      if(!path.startsWith('/typing/'))return;
      typing.push(path);
      return new Promise(resolve=>held.push(()=>resolve(Response.json({ok:true}))));
    },
  });
  try {
    await a.waitFor(()=>a.upstream.some(x=>x.path.endsWith('/sendmessage')));
    assert.deepEqual(typing,['/typing/start','/typing/stop']);
    assert.equal(a.webhookCalls.length,1);
    const sent=a.upstream.filter(x=>x.path.endsWith('/sendmessage'));
    assert.equal(sent.length,1);
    assert.equal(sent[0].inputs.msg.item_list[0].text_item.text,'offline reply without typing');
  } finally {
    for(const release of held)release();
  }
});

test('real bridge never submits an old typing indicator or ticket after the login changes', {timeout:12500},async t=>{
  const old=message(1981,'offline typing from the earlier login');
  const fresh=message(1982,'offline typing from the restored login');
  const observed=state=>state.upstream.filter(x=>x.path.endsWith('/sendtyping')).map(x=>[x.inputs.status,x.inputs.typing_ticket]);
  const a=await bridgeFixture(t,{messages:[old],adapterMode:'webhook',webhookStatus:200,realIlink:true,enableTyping:true,preSendRecheck:false,
    beforeWebhookReply:async(payload,state)=>{
      if(payload.message_id===old.message_id){
        await state.waitFor(()=>observed(state).length===1);
        state.changeRelaySession();
      }
    },
  });
  await a.waitFor(()=>a.deadLetters().some(row=>row.reason==='reply_binding_changed'));
  a.incoming.push(fresh);
  await a.waitFor(()=>observed(a).some(row=>row[0]===2) && a.upstream.some(x=>x.path.endsWith('/sendmessage')));
  assert.deepEqual(observed(a),[[1,'offline-typing-1'],[1,'offline-typing-2'],[2,'offline-typing-2']]);
});

test('real Webhook bridge sends a scoped bundle one file and one original-chat receipt at a time',{timeout:10500}, async t=>{
  const good=message(3433,'offline Webhook bundle good'),invalid=message(3434,'offline Webhook bundle incomplete'), alias=message(3436,'offline Webhook bundle aliases'), long=message(3450,'offline excessive Webhook bundle parts');
  const a=await bridgeFixture(t,{messages:[good],adapterMode:'webhook',realIlink:true,webhookOutputRoot:true,preSendRecheck:false,
    beforeWebhookReply(_payload,state){
      writeFileSync(join(state.webhookOutputRoot,'report.txt'),'first bounded Webhook bytes');
      writeFileSync(join(state.webhookOutputRoot,'chart.txt'),'second bounded Webhook bytes');
    },webhookResponses:{
      [good.text]:{status:200,data:{text:'offline report attached',file_paths:['report.txt','chart.txt']}},
      [invalid.text]:{status:200,data:{file_paths:['report.txt','not-present.txt']}},
      [alias.text]:{status:200,data:{file_paths:['report.txt','./report.txt']}},
      [long.text]:{status:200,data:{file_paths:['report.txt','chart.txt'],text:'x'.repeat(18000)}},
    },
  });
  await a.waitFor(()=>a.stdout.includes('handled 1 message(s)') || a.deadLetters().length);
  assert.equal(a.deadLetters().length,0,'supported fixture bundle');
  assert.equal(a.sent.length,3);
  const upstream=a.upstream.filter(x=>x.path.endsWith('/sendmessage'));
  assert.equal(upstream.length,3);
  assert.ok(upstream.every(x=>x.inputs.msg.to_user_id==='owner'&&x.inputs.msg.context_token==='fixture'&&x.inputs.msg.item_list.length===1));
  assert.deepEqual(upstream.map(x=>x.inputs.msg.item_list[0].file_item?.file_name ?? x.inputs.msg.item_list[0].text_item?.text),
    ['report.txt','chart.txt','offline report attached']);
  assert.equal(new Set(upstream.map(x=>x.inputs.msg.client_id)).size,3,'distinct receipt-bearing submits');
  assert.deepEqual(a.uploads.map(x=>x.media_type),[3,3]);
  assert.deepEqual(a.uploads.map((u,i)=>decryptAesEcb(a.readMediaFixture(i),Buffer.from(u.aeskey,'hex')).toString()),
    ['first bounded Webhook bytes','second bounded Webhook bytes']);
  a.incoming.push(invalid);
  await a.waitFor(()=>a.deadLetters().length>0);
  assert.equal(a.deadLetters()[0].reason,'webhook_output_refused');
  assert.equal(a.uploads.length,2,'missing second output must be refused before uploading the first');
  assert.equal(a.sent.length,3);
  assert.equal(a.webhookCalls.length,2);
  a.incoming.push(alias);
  await a.waitFor(()=>a.deadLetters().length===2);
  assert.equal(a.deadLetters()[1].reason,'webhook_output_refused');
  assert.equal(a.uploads.length,2);
  assert.equal(a.sent.length,3);
  assert.equal(a.upstream.filter(x=>x.path.endsWith('/sendmessage')).length,3);
  assert.equal(a.webhookCalls.length,3);
  a.incoming.push(long);
  await a.waitFor(()=>a.deadLetters().length===3);
  assert.equal(a.deadLetters()[2].reason,'webhook_output_refused');
  assert.equal(a.uploads.length,2,'oversized caption is refused before any new upload');
  assert.equal(a.sent.length,3);
  assert.equal(a.webhookCalls.length,4);
});

test('Webhook bundle stops on an unknown item, logs partial counts and never submits later files or replays',{timeout:11500},async t=>{
  for(const mode of ['unconfirmed','partial','duplicate','refused']){
    const partial=mode==='partial'||mode==='duplicate',refused=mode==='refused';let refusedOnce=false;
    const first=message(3451,'offline Webhook bundle without receipt'),next=message(3452,'offline unrelated second Webhook task');
    const a=await bridgeFixture(t,{messages:[first],adapterMode:'webhook',realIlink:mode==='duplicate'?'bundle_duplicate_receipt':partial?'second_bundle_no_receipt':'no_file_confirmation',
      webhookOutputRoot:true,preSendRecheck:false,beforeRelay(path){
        if(refused&&path==='/send'&&!refusedOnce){refusedOnce=true;return Response.json({ok:false,error:'not_logged_in'},{status:409});}
      },beforeWebhookReply(payload,target){
        if(payload.message_id!==first.message_id)return;
        for(const tag of ['a','b','c'])writeFileSync(join(target.webhookOutputRoot,'fixture-'+tag+'.txt'),tag+' synthetic bytes');
      },webhookResponses:{
        [first.text]:{status:200,data:{text:'never send the remaining caption',file_paths:['fixture-a.txt','fixture-b.txt','fixture-c.txt']}},
        [next.text]:{status:200,data:{text:'independent Webhook reply still works'}},
      },
    });
    const state=partial?'wechat_delivery_partial':refused?'webhook_bundle_not_delivered':'wechat_delivery_unknown';
    await a.waitFor(()=>a.deadLetters().length || a.stdout.includes('handled 1 message(s)'));
    const row=a.deadLetters()[0];
    assert.equal(row?.reason,state);
    const media=()=>a.upstream.filter(x=>x.path.endsWith('/sendmessage')&&x.inputs.msg.item_list.some(i=>i.type===4));
    const expected=partial?['fixture-a.txt','fixture-b.txt']:refused?[]:['fixture-a.txt'];
    assert.deepEqual(media().map(x=>x.inputs.msg.item_list[0].file_item?.file_name),expected);
    assert.ok(media().every(x=>x.inputs.msg.to_user_id==='owner'&&x.inputs.msg.context_token==='fixture'&&x.inputs.msg.item_list.length===1));
    assert.deepEqual(row.delivery,{mode:'webhook_bundle',confirmed_parts:partial?1:0,planned_parts:4});
    assert.equal(a.uploads.length,3);
    assert.equal(a.webhookCalls.length,1);
    a.incoming.push(next);
    await a.waitFor(()=>a.upstream.some(x=>x.path.endsWith('/sendmessage')&&x.inputs.msg.item_list.some(i=>i.text_item?.text==='independent Webhook reply still works')));
    await delay(250);
    assert.deepEqual(media().map(x=>x.inputs.msg.item_list[0].file_item?.file_name),expected);
    assert.equal(a.sent.length,expected.length+(refused?2:1),'no later file, caption or replay');
    assert.equal(a.uploads.length,3);
    assert.equal(a.webhookCalls.length,2);
    assert.equal(a.deadLetters().filter(x=>x.reason===state).length,1);
  }
});

test('real Webhook file bundles require a configured output directory',{timeout:9500},async t=>{
  const request=message(3435,'offline unconfigured Webhook bundle');
  const a=await bridgeFixture(t,{messages:[request],adapterMode:'webhook',realIlink:true,preSendRecheck:false,webhookResponses:{
    [request.text]:{status:200,data:{file_paths:['generated-a.txt','generated-b.txt']}},
  }});
  await a.waitFor(()=>a.deadLetters().length || a.sent.length);
  assert.equal(a.deadLetters()[0]?.reason,'webhook_output_refused');
  assert.equal(a.sent.length,0);
  assert.equal(a.uploads.length,0);
  assert.equal(a.webhookCalls.length,1);
});

test('single Webhook file and caption are separate original-chat submissions, and a changed scope or an unknown media receipt holds the caption',{timeout:11000},async t=>{
  for(const mode of ['confirmed','rotated','missing-receipt']){
    const incoming=message(3467,'offline legacy file caption'),text='legacy Webhook offline caption';
    const file='legacy-synthetic-attachment.txt';
    const a=await bridgeFixture(t,{messages:[incoming],adapterMode:'webhook',realIlink:mode==='missing-receipt'?'no_file_confirmation':true,preSendRecheck:false,webhookOutputRoot:true,
      beforeWebhookReply(_payload,state){writeFileSync(join(state.webhookOutputRoot,file),'offline legacy file bytes');},
      webhookResponses:{[incoming.text]:{status:200,data:{file_path:file,text}}},
      beforeRelay(path,payload,state){if(mode==='rotated'&&path==='/send'&&payload.text===text&&!payload.items?.length)state.changeRelaySession();},
    });
    await a.waitFor(()=>a.stdout.includes('handled 1 message(s)')||a.deadLetters().length);
    const submits=a.upstream.filter(x=>x.path.endsWith('/sendmessage'));
    assert.equal(submits.length,mode==='confirmed'?2:1);
    assert.ok(submits.every(x=>x.inputs.msg.item_list.length===1&&x.inputs.msg.to_user_id==='owner'&&x.inputs.msg.context_token==='fixture'));
    assert.equal(submits[0].inputs.msg.item_list[0].file_item.file_name,file);
    if(mode!=='confirmed'){
      assert.equal(a.deadLetters()[0]?.reason,mode==='rotated'?'wechat_delivery_partial':'wechat_delivery_unknown');
      assert.deepEqual(a.deadLetters()[0]?.delivery,{mode:'webhook_media',confirmed_parts:mode==='rotated'?1:0,planned_parts:2});
    }else{
      assert.equal(submits[1].inputs.msg.item_list[0].text_item.text,text);
      assert.equal(a.deadLetters().length,0);
    }
    assert.equal(a.uploads.length,1);
    assert.equal(a.webhookCalls.length,1);
  }
});

test('real bridge waits for all same-kind task attachments, then sends each once in order', {timeout:10000},async t=>{
  const state=await bridgeFixture(t,{messages:[message(1986,'offline bundle')],guardedFileRelay:true,fileReplyTimeoutMs:100});
  await state.waitFor(()=>state.stdout.includes('handled 1 message(s)'));
  const first=join(state.inbox,'..','offline-first.txt'), second=join(state.inbox,'..','offline-second.txt');
  const outbox=join(state.inbox,'..','outbox','1986-owner.reply.json');
  writeFileSync(first,'first contents');
  writeFileAtomic(outbox,JSON.stringify({file_paths:[first,second]}));
  await delay(290);
  assert.equal(state.uploads.length,0,'a missing part must not start a bundle');
  writeFileSync(second,'second contents');
  await state.waitFor(()=>state.pushed.length===2 && !existsSync(outbox));
  assert.equal(state.uploads.length,2);
  for(const [i, expected] of ['first contents','second contents'].entries()){
    assert.equal(state.pushed[i].items[0].file_item.file_name,i===0?'offline-first.txt':'offline-second.txt');
    assert.equal(decryptAesEcb(state.readMediaFixture(i),Buffer.from(state.uploads[i].aeskey,'hex')).toString(),expected);
  }
  assert.equal(state.sent.length,0,'files only use the verified original push route');
});

test('real bridge holds a second unconfirmed bundle attachment without replaying the first', {timeout:10000},async t=>{
  const state=await bridgeFixture(t,{messages:[message(1987,'offline bundle partial')],guardedFileRelay:true,fileReplyTimeoutMs:100,
    pushAck(payload,state){if(payload.items?.[0]?.file_item?.file_name==='offline-second.txt'){
      return {status:502,data:{ok:false,error:'send_not_confirmed'}};
    }return {status:200,data:{ok:true,message_id:1000+state.pushed.length}};},
  });
  await state.waitFor(()=>state.stdout.includes('handled 1 message(s)'));
  const files=['offline-first.txt','offline-second.txt'].map(name=>join(state.inbox,'..',name));
  for(const [i,path] of files.entries())writeFileSync(path,'offline bytes '+i);
  const outbox=join(state.inbox,'..','outbox','1987-owner.reply.json');
  writeFileAtomic(outbox,JSON.stringify({file_paths:files}));
  await state.waitFor(()=>state.stdout.includes('durable file delivery unknown'));
  await delay(240);
  assert.deepEqual(state.pushed.map(p=>p.items[0].file_item.file_name),['offline-first.txt','offline-second.txt']);
  assert.equal(state.uploads.length,2);
  assert.equal(state.sent.length,0);
  assert.equal(existsSync(outbox),true);
});

test('real bridge /ai status is private and does not use or clear a queued one-shot test', {timeout:12500},async t=>{
  const a=await bridgeFixture(t,{messages:[],realIlink:true,preSendRecheck:false});
  const add=async(id,text,length,extra={})=>{
    a.incoming.push({...message(id,text),...extra});
    await a.waitFor(()=>a.sent.length>=length);
    return a.sent[length-1].text;
  };
  a.incoming.push(message(1991,'/ai status','guest'));
  assert.match(await add(1992,'/ai status',1),/当前私聊没有待用测试/);
  assert.match(await add(1993,'/ai test',2),/已开启一次假后端/);
  assert.match(await add(1994,'/ai status',3,{session_id:'offline-other-private-chat'}),/当前私聊没有待用测试/);
  assert.match(await add(1995,'/ai status',4),/当前私聊待用：假后端测试/);
  assert.match(await add(1996,'only now use the synthetic fake backend',5),/^【假后端测试】/);
  assert.match(await add(1997,'/ai status',6),/当前私聊没有待用测试/);
  assert.equal(a.sent.length,6);
  assert.equal(a.hasMuseInput(1991),false);
  assert.equal(a.hasMuseInput(1995),false);
});

test('AI status reports an already-confirmed paid probe without checking budget or running a model',async()=>{
  let current=10000, checks=0;
  const h=harness({verifiedChat:true,probeClock:()=>current,deepSeek:{
    availability(){checks++;return 'ready';},
    generate(){assert.fail('reading probe status cannot run a model');},
  }});
  await h.run([message(1998,'/ai deepseek-test'),message(1999,'/ai status')]);
  assert.equal(checks,1);
  assert.match(h.replies[1].text,/当前私聊待用：DeepSeek 测试/);
  current+=120000;
  await h.run([message(2000,'/ai status')]);
  assert.match(h.replies[2].text,/当前私聊没有待用测试/);
  assert.deepEqual(h.muse,[]);
  assert.deepEqual(h.traces(),[]);
});

test('quoted ai probe commands stay ordinary in the real bridge and cannot arm a paid route', {timeout:11000},async t=>{
  const quoted={...message(2001,'/ai deepseek-test'),ref_msg:{message_id:12345}};
  const a=await bridgeFixture(t,{messages:[quoted],realIlink:true,deepSeekFixture:true,
    preSendRecheck:false,fileReplyTimeoutMs:100});
  await a.waitFor(()=>a.hasMuseInput(2001));
  a.incoming.push(message(2002,'/ai status'));
  await a.waitFor(()=>a.sent.some(s=>s.text?.includes('当前私聊没有待用测试')));
  assert.equal(a.sent.some(s=>s.text?.includes('已开启一次 DeepSeek')),false);
  assert.deepEqual(a.deepSeekRequestBodies(),[]);
});

test('ai control captions, media and inline references do not act as commands',async()=>{
  const h=harness({verifiedChat:true,deepSeek:{availability(){assert.fail('an attachment cannot arm a probe');}}});
  const carried=[
    {...message(2003,'/ai test'),media:[{kind:'image'}]},
    {...message(2004,'/ai deepseek-test'),item_list:[{type:2}]},
    {...message(2005,'/ai cancel'),quote_msg_id:404},
    {...message(2006,'/ai status'),item_list:[{type:1,ref_msg:{message_id:333}}]},
  ];
  for(const item of carried)await h.run([item]);
  assert.deepEqual(h.muse.map(text=>text.toLowerCase()),carried.map(m=>m.text));
  assert.deepEqual(h.traces(),[]);
});

test('a stalled startup inbox read and full poll cannot hold the real bridge forever or activate legacy clearing', {timeout:11500},async t=>{
  const seen=[], held=new Map();
  const a=await bridgeFixture(t,{messages:[message(2013,'offline request after local relay stall')],realIlink:true,
    relayDeadlineFixture:true,fileReplyTimeoutMs:100,preSendRecheck:false,
    beforeRelay(path){
      seen.push(path);
      if (!['/inbox?mode=retained&scope=maintenance','/poll'].includes(path) || held.has(path))return;
      return new Promise(resolve=>held.set(path,()=>resolve(Response.json({ok:false,error:'fixture-timed-out'}))));
    },
  });
  try {
    await a.waitFor(()=>a.hasMuseInput(2013),6500);
    assert.deepEqual([...held.keys()],['/inbox?mode=retained&scope=maintenance','/poll']);
    assert.equal(seen.includes('/inbox?ack=1'),false);
    assert.ok(seen.filter(path=>path==='/inbox?mode=retained&scope=maintenance').length>=2);
    assert.ok(seen.filter(path=>path==='/poll').length>=2);
  } finally {
    for(const release of held.values())release();
  }
});

test('real bridge continues original delivery when only the optional watchdog file cannot be persisted', {timeout:10000},async t=>{
  const a=await bridgeFixture(t,{messages:[message(2014,'offline work during an optional logging failure')],
    realIlink:true,adapterMode:'webhook',webhookStatus:200,webhookText:'offline preserved ordinary response',
    failWatchdogWrites:true,preSendRecheck:false});
  await a.waitFor(()=>a.watchdogFaultObserved());
  const replies=()=>a.upstream.filter(x=>x.path.endsWith('/sendmessage'));
  await a.waitFor(()=>replies().length===1);
  await delay(250);
  assert.equal(replies().length,1);
  assert.equal(replies()[0].inputs.msg.item_list[0].text_item.text,'offline preserved ordinary response');
  assert.equal(a.webhookCalls.length,1);
  a.allowWatchdogWrite();
  a.incoming.push(message(2015,'offline work after watchdog storage recovered'));
  await a.waitFor(()=>replies().length===2 && a.stdout.includes('watchdog local state write restored'));
  assert.equal(a.webhookCalls.length,2);
  assert.equal((a.stdout.match(/watchdog local state write unavailable/g)||[]).length,1);
  assert.equal((a.stdout.match(/watchdog local state write restored/g)||[]).length,1);
  assert.doesNotMatch(a.stdout+a.stderr,/fixture-private-watchdog-write-failure/);
});

test('real bridge alerts once and waits for manual login even if its optional expiry marker cannot be written', {timeout:11000},async t=>{
  const paths=[];
  const a=await bridgeFixture(t,{messages:[],realIlink:true,failSessionAlertWrite:true,
    beforeRelay(path){
      paths.push(path);
      if(path==='/poll')return Response.json({ok:false,error:'session_expired'},{status:401});
    },
  });
  await a.waitFor(()=>a.sessionAlertFaultObserved());
  await a.waitFor(()=>a.stdout.includes('ALERT: WeChat session expired'));
  await delay(240);
  assert.equal((a.stdout.match(/ALERT: WeChat session expired/g)||[]).length,1);
  assert.match(a.stdout,/Manual re-login required/);
  assert.match(a.stdout,/session alert local state write unavailable/);
  assert.equal(paths.filter(path=>path==='/poll').length,1);
  assert.ok(!paths.some(path=>path.startsWith('/login')));
  assert.doesNotMatch(a.stdout+a.stderr,/fixture-private-session-alert-write-failure/);
});

test('actual bridge CLI quarantines a conflicting local file task route without stopping the original job', {timeout:12000},async t=>{
  const a=await bridgeFixture(t,{messages:[],guardedFileRelay:true,preSendRecheck:false,fileReplyTimeoutMs:85});
  await a.waitFor(()=>a.polls.length>0);
  await a.stopBridge();
  const original={...message(2988,'offline original queued'),context_token:'fixture-original-address',file_push_scope:a.proof};
  const check=createDurableFileInboxAdapter({dir:join(a.inbox,'..'),
    journalDir:join(a.inbox,'..','..','bindings','default','.run','file-delivery'),timeoutMs:0});
  const scope={owner:'owner',botTail:'test',fileBinding:a.proof.binding};
  await check.onMessage(original,{scope});
  check.deferLateReply(original);
  a.incoming.push({...original,text:'offline different conversation',context_token:'fixture-other-address',file_push_scope:{...a.proof,conversation:'c'.repeat(64)}});
  a.startBridge();
  await a.waitFor(()=>a.deadLetters().some(item=>item.reason==='file_task_route_conflict'));
  assert.equal(a.sent.length+a.pushed.length,0);
  assert.deepEqual(a.deadLetters().map(item=>item.reason),['file_task_route_conflict']);
  assert.match(a.stdout,/file_task_route_conflict; moved to dead-letter, not retried/);
  await a.replyFromMuse(original.message_id,'offline original queued','offline original still deliverable');
  await a.waitFor(()=>a.sent.some(item=>item.text==='offline original still deliverable'));
  assert.deepEqual(a.sent.map(item=>[item.text,item.context_token]),[['offline original still deliverable','fixture-original-address']]);
  assert.equal(a.sent[0].reply_binding,a.proof.binding);
  assert.equal(a.pushed.length,0);
});

test('the original owner private /bridge doctor shows a scrubbed local worker heartbeat without calling the Agent', {timeout:12000},async t=>{
  const a=await bridgeFixture(t,{messages:[],realIlink:true,preSendRecheck:false});
  await a.waitFor(()=>a.upstream.some(x=>x.path.endsWith('/getupdates')));
  const marker=join(a.inbox,'..','..','bindings','default','.run','worker-heartbeat.json');
  async function check(id,body,expected){
    writeFileAtomic(marker,body);
    const start=a.sent.length;
    a.incoming.push(message(id,'/bridge doctor'));
    await a.waitFor(()=>a.sent.slice(start).some(x=>x.text?.startsWith('微信桥已收到')));
    const answer=a.sent.slice(start).find(x=>x.text?.startsWith('微信桥已收到')).text;
    assert.match(answer,expected);
    assert.match(answer,/不能确认助手在线/);
    assert.doesNotMatch(answer,/reported_at_ms|fixture-private|worker-heartbeat\.json|[0-9]{10,}/);
    assert.equal(a.hasMuseInput(id),false);
    assert.equal(readFileSync(marker,'utf8'),body);
  }
  await check(2991,JSON.stringify({version:1,reported_at_ms:Date.now()}),/最近 60 秒收到本地报告/);
  await check(2992,JSON.stringify({version:1,reported_at_ms:Date.now()-120000}),/超过 60 秒没有新报告/);
  await check(2993,'{"fixture-private-bad":',/本地记录无法核对/);
  const before=a.sent.length;
  a.incoming.push(message(2994,'/bridge doctor','guest'));
  await a.waitFor(()=>a.incoming.length===0 && a.relayInbox().length===0);
  await delay(130);
  assert.equal(a.sent.length,before);
});

test('a transient Windows journal sharing failure does not turn a known receipt into a resend', {timeout:15000,skip:process.platform!=='win32'},async t=>{
  for(const [failDurableConfirmRenames,expected] of [[1,'confirmed'],[3,'unknown']]){
    const a=await bridgeFixture(t,{messages:[message(2420,'offline synthetic journal task')],realIlink:true,preSendRecheck:false,failDurableConfirmRenames});
    await a.replyFromMuse(2420,'offline synthetic journal task','offline delivered result');
    const journal=join(a.inbox,'..','..','bindings','default','.run','file-delivery','index.json');
    const row=()=>{try{return JSON.parse(readFileSync(journal,'utf8'))[0];}catch{return null;}};
    // Wait for the bridge's public result before reading the journal. Opening the
    // old index while Windows is trying to replace it can extend an injected
    // sharing fault into a real native EPERM, which is a different test case.
    await a.waitFor(()=>a.stdout.includes('late file reply sent and confirmed')||a.stdout.includes('durable file delivery unknown;'));
    assert.equal(row()?.state,expected,JSON.stringify({injected:a.lateConfirmFaults(),native:a.actualLateRenameErrors(),diagnostic:row()?.diagnostic,upstream:a.upstream.filter(x=>x.path.endsWith('/sendmessage')).length}));
    assert.equal(a.lateConfirmFaults(),failDurableConfirmRenames);
    await new Promise(resolve=>setTimeout(resolve,300));
    assert.equal(a.upstream.filter(x=>x.path.endsWith('/sendmessage')).length,1);
    assert.equal(row()?.state,expected);
  }
});

test('a local escrow receipt repairs only its exact known upstream confirmation after restart', {timeout:16000,skip:process.platform!=='win32'},async t=>{
  for(const valid of [true,false]){
    const a=await bridgeFixture(t,{messages:[message(2500,'offline retained exact receipt')],realIlink:true,preSendRecheck:false,failDurableConfirmRenames:3});
    await a.replyFromMuse(2500,'offline retained exact receipt','offline upstream result');
    await a.waitFor(()=>a.stdout.includes('durable file delivery unknown;'));
    const dir=join(a.inbox,'..','..','bindings','default','.run','file-delivery'), index=join(dir,'index.json');
    const record=()=>JSON.parse(readFileSync(index,'utf8'))[0];
    const proof=join(dir,record().id+'.upstream-confirmation.json');
    assert.equal(record().state,'unknown');
    assert.equal(existsSync(proof),true,'known upstream confirmation has its own local escrow');
    if(valid){
      assert.match(a.stdout,/local_receipt_pending=true/);
      const receipt=record().receipt;
      a.incoming.push(message(2501,'/status '+receipt));
      await a.waitFor(()=>a.sent.some(x=>x.text?.startsWith(receipt+'：') && x.text.includes('暂存')));
      const status=a.sent.find(x=>x.text?.startsWith(receipt+'：') && x.text.includes('暂存')).text;
      assert.match(status,/不明|待核对/);
      assert.match(status,/不要重新发送/);
      assert.doesNotMatch(status,/upstream-confirmation|job_token|offline upstream result/);
      assert.equal(a.hasMuseInput(2501),false);
    }
    await a.stopBridge();
    if(!valid)writeFileSync(proof,JSON.stringify({...JSON.parse(readFileSync(proof,'utf8')),conversation:'d'.repeat(64)}));
    const retained=readFileSync(proof,'utf8');
    a.allowLateCommit();
    const oldStarts=a.stdout.split('bridge started adapter=file').length;
    a.startBridge();
    await a.waitFor(()=>a.stdout.split('bridge started adapter=file').length>oldStarts);
    assert.equal(record().state,valid?'confirmed':'unknown');
    await new Promise(resolve=>setTimeout(resolve,250));
    const expected=a.upstream.filter(x=>x.path.endsWith('/sendmessage')&&
      x.inputs.msg.item_list.some(it=>it.text_item?.text==='offline upstream result'));
    assert.equal(expected.length,1);
    if(valid)assert.equal(existsSync(proof),false);
    else assert.equal(readFileSync(proof,'utf8'),retained);
  }
});

test('real private bridge timing reports sampled confirmed work without sending the command to an Agent', {timeout:14500},async t=>{
  const a=await bridgeFixture(t,{messages:[message(2995,'offline original times')],realIlink:true,preSendRecheck:false});
  await a.replyFromMuse(2995,'offline original times','offline synthetic completion');
  const journal=join(a.inbox,'..','..','bindings','default','.run','file-delivery','index.json');
  await a.waitFor(()=>{
    try { return JSON.parse(readFileSync(journal,'utf8')).some(row=>row.state==='confirmed'); }
    catch { return false; }
  });
  a.incoming.push(message(2996,'/bridge timing'));
  await a.waitFor(()=>a.sent.some(x=>x.text?.startsWith('当前私聊回传时间')) || a.hasMuseInput(2996));
  assert.equal(a.hasMuseInput(2996),false);
  const text=a.sent.find(x=>x.text?.startsWith('当前私聊回传时间')).text;
  assert.match(text,/已确认样本 1/);
  assert.match(text,/不是模型用时，也不代表手机已读/);
  assert.doesNotMatch(text,/offline original|F-[A-F0-9]{10}|context_token/);
});
