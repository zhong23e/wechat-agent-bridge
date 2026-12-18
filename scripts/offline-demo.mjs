// Local demonstration using the real relay core and bridge, with an entirely fake iLink service and Agent.
import { spawn, spawnSync } from 'node:child_process';
import { createDecipheriv, webcrypto } from 'node:crypto';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { createRelay } from '../src/relay-core.mjs';
import { encryptAesEcb } from '../src/media.mjs';
import { hasConfirmedHttpMessageId } from '../src/delivery-receipt.mjs';
import { createLocalWebhookReceiver, exampleWebhookPath, exampleWebhookReply, localWebhookAccepted } from './webhook-example.mjs';
import { runOfflineMcpDemo } from './offline-mcp-demo.mjs';
import { runOfflineMultiBindingDemo } from './offline-multi-binding-demo.mjs';

const relayToken = 'offline-demo-relay-token';
const owner = 'offline-demo-owner';
const bot = 'offline-demo-bot';
const demoReply = 'The offline file Agent received and handled the request.';
const attachmentName = 'offline-demo.txt';
const attachmentBytes = Buffer.from('bridge offline attachment\n');
const simulatedUploadUrl = 'https://novac2c.cdn.weixin.qq.com/c2c/offline-demo-upload';
const simulatedUploadReceipt = index => 'offline-demo-cdn-confirmed' + (index ? '-' + index : '');
const inbound = (id, text) => ({
  message_id: id, message_type: 1, from_user_id: owner, to_user_id: bot, session_id: 'offline-demo-chat',
  context_token: 'offline-demo-context', create_time_ms: Date.now(),
  item_list: [{ type: 1, text_item: { text } }],
});

function offlineSuiteScenarios() {
  return [
    ['file-text', '', report => report.confirmed_replies === 1 && report.stages?.includes('agent_replied')],
    ['file-timings', '--timings', report => report.confirmed_replies === 1 && report.timing?.mode === 'offline_file_agent'
      && report.timing?.samples === 1 && Number.isSafeInteger(report.timing.milliseconds?.simulated_total)
      && report.timing.milliseconds.simulated_total >= 0],
    ['switch-probe', '--switch', report => report.switch_probe?.mock_confirmed === 1
      && report.switch_probe?.next_file_agent_confirmed === 1 && report.switch_probe?.model_calls === 0],
    ['attachment-restart', '--attachment-restart', report => report.bridge_restarts === 2 && report.attachment?.confirmed_submissions === 1],
    ['attachment-bundle', '--attachment-bundle', report => report.attachment_bundle?.confirmed_submissions === 2
      && report.attachment_bundle?.uploads === 2 && report.attachment_bundle?.files?.length === 2],
    ['agent-failure', '--agent-failure', report => report.stages?.includes('agent_reported_failure') && report.confirmed_replies === 0],
    ['agent-cancel', '--agent-cancel', report => report.stages?.includes('agent_confirmed_stop') && report.confirmed_replies === 0],
    ['webhook', '--webhook', report => report.signed_requests === 1 && report.confirmed_replies === 1],
    ['webhook-bundle', '--webhook-bundle', report => report.signed_requests === 1 && report.confirmed_replies === 1
      && report.file_submissions === 2 && report.confirmed_files === 2 && report.uploads === 2 && report.files?.join(',') === 'offline-demo.txt,offline-data.csv'],
    ['webhook-async', '--webhook-async', report => report.accepted_http_status === 204 && report.confirmed_replies === 1],
    ['webhook-retry', '--webhook-retry', report => report.webhook_attempts === 2 && report.accepted_callbacks === 1
      && report.confirmed_replies === 1 && report.same_handoff === true],
    ['mcp', '--mcp', report => report.acknowledged_receipts === 1 && report.retained_remaining === 1
      && report.owner_private_verified === true && report.all_retained_remaining === 2
      && report.downloaded_bytes > 0 && report.previewed_attachment_bytes === report.downloaded_bytes],
    ['muse-legacy', '--muse-legacy', report => report.mode === 'muse_legacy' && report.keeper_pending === 1
      && report.duplicate_filtered === true && report.bridge_replies === 0],
    ['multi-binding', '--multi-binding', report => report.isolated_inboxes === 2 && report.confirmed_replies?.length === 2
      && report.confirmed_replies.every(count => count === 1)],
  ];
}

function runOfflineSuite(only) {
  const all = offlineSuiteScenarios();
  let scenarios = all;
  if (only !== undefined) {
    const byName = new Map(all.map(row => [row[0], row]));
    const requested = only.split(',');
    if (new Set(requested).size !== requested.length || requested.some(id => !byName.has(id))) {
      throw new Error('Use known, unique offline suite IDs with --only; see npm run demo -- --help.');
    }
    scenarios = requested.map(id => byName.get(id));
  }
  const suiteEnv = {};
  for (const name of ['PATH', 'Path', 'SystemRoot', 'SYSTEMROOT', 'WINDIR', 'TEMP', 'TMP', 'TMPDIR', 'LANG']) {
    if (process.env[name] !== undefined) suiteEnv[name] = process.env[name];
  }
  const entry = fileURLToPath(import.meta.url);
  const checked = [];
  const results = [];
  for (const [label, flag, verified] of scenarios) {
    const child = spawnSync(process.execPath, flag ? [entry, flag] : [entry], {
      windowsHide: true, env: suiteEnv, encoding: 'utf8', timeout: 10_000, maxBuffer: 128 * 1024,
    });
    let report;
    try { if (child.status === 0) report = JSON.parse(child.stdout); } catch { /* no trusted demo result */ }
    if (report?.offline !== true || !verified(report)) {
      results.push({ id: label, status: 'failed' });
      break;
    }
    checked.push(label);
    results.push({ id: label, status: 'passed' });
  }
  const failed = results.length - checked.length;
  const notRun = scenarios.length - results.length;
  for (const [id] of scenarios.slice(results.length)) results.push({ id, status: 'not_run' });
  return { offline: true, checked: checked.length, scenarios: checked, results,
    summary: { passed: checked.length, failed, not_run: notRun } };
}

const demoCommands = new Map([
  ['--suite', 'Run the complete offline smoke suite.'],
  ['--timings', 'Break one simulated File Agent task into timing stages.'],
  ['--switch', 'Exercise a one-shot mock switch and default routing.'],
  ['--agent-failure', 'Verify an explicit local File Agent failure.'],
  ['--agent-cancel', 'Verify explicit local cancellation.'],
  ['--attachment', 'Verify one local file delivery.'],
  ['--attachment-restart', 'Verify one local file across restarts.'],
  ['--attachment-bundle', 'Verify ordered files in a single task.'],
  ['--webhook', 'Verify a signed local callback and one reply.'],
  ['--webhook-bundle', 'Verify two scoped files from one signed Webhook reply.'],
  ['--webhook-async', 'Verify explicit asynchronous callback acceptance.'],
  ['--webhook-retry', 'Verify a safe pre-admission retry without duplicate execution.'],
  ['--mcp', 'Verify retained receipt handling through the local MCP entry.'],
  ['--muse-legacy', 'Verify the original Muse keeper handoff without running Muse.'],
  ['--multi-binding', 'Verify two isolated local bindings.'],
]);

function listOfflineScenarios() {
  return offlineSuiteScenarios().map(([id, flag]) => ({
    id,
    flag: flag || null,
    adapter: id.startsWith('webhook') ? 'webhook'
      : id === 'mcp' ? 'mcp' : id === 'muse-legacy' ? 'muse-legacy' : 'file',
    purpose: flag ? demoCommands.get(flag) : 'Verify one simulated File Agent text reply.',
  }));
}

function printDemoHelp() {
  console.log('List suite scenarios without running them: npm run --silent demo -- --list');
  console.log('Usage: npm run demo -- --help\n       npm run demo\n       npm run demo -- <scenario-flag>\nWithout a flag, the demo runs one simulated File Agent task. No real WeChat account or model is used.\n');
  for (const [flag, detail] of demoCommands) console.log('  ' + flag.padEnd(22) + detail);
  console.log('\nUse --only with --suite. Pass comma-separated IDs from the list below, not scenario flags.\nExample: npm run demo -- --suite --only file-timings,muse-legacy');
  console.log('Suite IDs: ' + offlineSuiteScenarios().map(([id]) => id).join(', '));
}

async function main() {
  const args = process.argv.slice(2);
  if (args.length === 1 && ['--help', '-h'].includes(args[0])) { printDemoHelp(); return; }
  if (args.length === 1 && args[0] === '--list') {
    console.log(JSON.stringify({ offline: true, scenarios: listOfflineScenarios() }, null, 2));
    return;
  }
  if (args[0] === '--suite') {
    if (args.length !== 1 && !(args.length === 3 && args[1] === '--only')) throw new Error('Use npm run demo -- --suite [--only ID,ID].');
    const report = runOfflineSuite(args[2]);
    console.log(JSON.stringify(report, null, 2));
    if (report.summary.failed) {
      console.error('Offline demo failed: offline suite did not verify ' + report.results.find(x => x.status === 'failed').id);
      process.exitCode = 1;
    }
    return;
  }
  if (args.length && (args.length !== 1 || !demoCommands.has(args[0]))) throw new Error('Use npm run demo -- --help.');
  if (args.length === 1 && args[0] === '--multi-binding') {
    console.log(JSON.stringify(await runOfflineMultiBindingDemo(), null, 2));
    return;
  }
  const timingMode = args.length === 1 && args[0] === '--timings';
  const milestones = Object.create(null);
  const observed = name => {
    if (timingMode && milestones[name] === undefined) milestones[name] = performance.now();
  };
  const switchMode = args.length === 1 && args[0] === '--switch';
  const failAgent = args.length === 1 && args[0] === '--agent-failure';
  const attachmentRestart = args.length === 1 && args[0] === '--attachment-restart';
  const attachmentBundle = args.length === 1 && args[0] === '--attachment-bundle';
  const webhookBundle = args.length === 1 && args[0] === '--webhook-bundle';
  const attachmentMode = attachmentRestart || attachmentBundle || webhookBundle || (args.length === 1 && args[0] === '--attachment');
  const attachments = [{ name: attachmentName, bytes: attachmentBytes }];
  if (attachmentBundle || webhookBundle) attachments.push({ name: 'offline-data.csv', bytes: Buffer.from('row,value\n1,offline\n') });
  const cancelMode = args.length === 1 && args[0] === '--agent-cancel';
  const webhookAsync = args.length === 1 && args[0] === '--webhook-async';
  const webhookRetry = args.length === 1 && args[0] === '--webhook-retry';
  const webhookMode = webhookAsync || webhookRetry || webhookBundle || (args.length === 1 && args[0] === '--webhook');
  const mcpMode = args.length === 1 && args[0] === '--mcp';
  const museLegacy = args.length === 1 && args[0] === '--muse-legacy';
  const parent = realpathSync(tmpdir());
  const root = mkdtempSync(join(parent, 'wechat-bridge-offline-demo-'));
  const adapterDir = join(root, 'file-agent');
  const webhookDir = join(root, 'webhook-output');
  const state = new Map([['session', JSON.stringify({
    bot_token: 'offline-demo-session', ilink_user_id: owner, ilink_bot_id: bot,
  })]]);
  const requestText = attachmentBundle || webhookBundle ? 'Please return two offline demo files.' : attachmentMode ? 'Please return a small demo attachment.'
    : webhookMode ? 'Please demonstrate a signed Webhook reply.'
      : museLegacy ? 'Please demonstrate a synthetic legacy handoff.' : 'Please demonstrate a file-mode Agent reply.';
  const incoming = switchMode ? [] : [inbound(1, requestText)];
  const secondMcpText = 'Leave this second synthetic message untouched.';
  const privateAttachmentBytes = Buffer.from('MCP private offline attachment\n');
  const privateAttachmentKey = Buffer.alloc(16, 42);
  const privateDownloadUrl = 'https://novac2c.cdn.weixin.qq.com/c2c/offline-demo-mcp-download';
  let privateDownloadCalls = 0;
  if (mcpMode) {
    incoming[0].item_list.push({ type: 4, file_item: { file_name: 'offline-mcp-received.txt', len: privateAttachmentBytes.length,
      media: { full_url: privateDownloadUrl, aes_key: privateAttachmentKey.toString('base64') } } });
    incoming.push(inbound(2, secondMcpText));
    incoming.push({ ...inbound(3, 'Synthetic other sender must stay queued.'), from_user_id: 'offline-demo-other' });
  }
  const submitted = [];
  const demoWebhookSecret = 'offline-demo-synthetic-webhook-secret';
  let signedRequests = 0, acceptedStatus = null, callbackPayload = null;
  let admissionChecks = 0;
  const retryHeaders = [];
  const localWebhook = webhookMode ? createLocalWebhookReceiver({ secret: demoWebhookSecret,
    ...(webhookRetry ? { admit: () => ++admissionChecks > 1 } : {}), onMessage(message) {
    if (message.text !== requestText || message.from_user_id !== owner) throw new Error('unexpected fixture input');
    signedRequests++;
    if (webhookAsync) {
      if (callbackPayload || message.context_token !== 'offline-demo-context') throw new Error('wrong offline Webhook scope');
      callbackPayload = { to_user_id: message.from_user_id, context_token: message.context_token,
        text: 'The offline Webhook Agent sent its result after taking the task.' };
      return localWebhookAccepted;
    }
    return { text: exampleWebhookReply, ...(webhookBundle ? { file_paths: attachments.map(file => file.name) } : {}) };
  } }) : null;
  const encryptedUploads = [];
  let uploads = 0, attachmentPushes = 0, fileSubmissions = 0, confirmedFiles = 0;
  let cursor = 0;
  const relay = createRelay({
    relayToken,
    cryptoImpl: webcrypto,
    store: {
      get: async (key) => state.get(key) ?? null,
      put: async (key, value) => state.set(key, value),
      delete: async (key) => state.delete(key),
    },
    async fetchImpl(url, options) {
      const path = new URL(url).pathname;
      if (path === '/ilink/bot/getupdates') {
        const messages = incoming.splice(0);
        if (messages.some(message => message.message_id === 1)) observed('inbound');
        return Response.json({ ret: 0, get_updates_buf: 'offline-' + (++cursor), msgs: messages });
      }
      if (attachmentMode && path === '/ilink/bot/getuploadurl') {
        const request = JSON.parse(options.body);
        if (request.to_user_id !== owner || request.file_push_scope || request.reply_binding) throw new Error('invalid upstream demo upload');
        return Response.json({ ret: 0, upload_full_url: simulatedUploadUrl });
      }
      if (path === '/ilink/bot/sendmessage') {
        const msg = JSON.parse(options.body).msg;
        if (msg.to_user_id !== owner || ((webhookAsync || webhookBundle || mcpMode) && msg.context_token !== 'offline-demo-context')) {
          throw new Error('unexpected recipient or context in offline demo');
        }
        const files = msg.item_list.filter(item => item.type === 4);
        if (files.length) {
          fileSubmissions++;
          if (!attachmentMode || files.length !== 1 || msg.item_list.length !== 1 || uploads !== attachments.length) {
            throw new Error('unexpected or duplicate demo attachment');
          }
          for (const item of files) {
            const expected = attachments[confirmedFiles];
            const encrypted = encryptedUploads[confirmedFiles];
            if (!expected || !encrypted) throw new Error('unexpected or duplicate demo attachment');
            const file = item.file_item;
            if (file?.file_name !== expected.name || Number(file.len) !== expected.bytes.length
                || file.media?.encrypt_query_param !== simulatedUploadReceipt(confirmedFiles)) {
              throw new Error('incorrect demo attachment metadata');
            }
            const key = Buffer.from(file.media.aes_key, 'base64').toString('ascii');
            if (!/^[a-f0-9]{32}$/.test(key)) throw new Error('invalid demo attachment key');
            const decipher = createDecipheriv('aes-128-ecb', Buffer.from(key, 'hex'), null);
            const received = Buffer.concat([decipher.update(encrypted), decipher.final()]);
            if (!received.equals(expected.bytes)) throw new Error('incorrect demo attachment bytes');
            confirmedFiles++;
          }
        }
        const texts = msg.item_list.map(item => item.text_item?.text).filter(Boolean);
        if (texts.includes(demoReply)) observed('confirmed');
        submitted.push(...texts);
        return Response.json({ ret: 0, message_id: 1000 + submitted.length + confirmedFiles });
      }
      throw new Error('unexpected offline iLink operation');
    },
  });
  let server, child, exited;
  async function stopBridge(signal = 'SIGTERM') {
    if (child && child.exitCode === null && child.signalCode === null) child.kill(signal);
    if (exited && !(await Promise.race([exited, delay(1200, false, { ref: false })]))
        && child.pid && child.exitCode === null && child.signalCode === null) {
      child.kill('SIGKILL');
      await exited;
    }
    child = null;
    exited = null;
  }
  try {
    if (webhookBundle) {
      mkdirSync(webhookDir);
      for (const file of attachments) writeFileSync(join(webhookDir, file.name), file.bytes);
    }
    server = createServer(async (req, res) => {
      if (localWebhook && req.url === exampleWebhookPath) {
        if (webhookRetry) retryHeaders.push([req.headers['x-relay-delivery-id'], Number(req.headers['x-relay-attempt'])]);
        if (webhookAsync) res.once('finish', () => { acceptedStatus = res.statusCode; });
        return await localWebhook(req, res);
      }
      try {
        const chunks = [];
        for await (const chunk of req) chunks.push(chunk);
        const body = Buffer.concat(chunks);
        if (mcpMode && req.method === 'GET' && req.url === '/local-demo-mcp-download') {
          if (req.headers.authorization || ++privateDownloadCalls !== 1) throw new Error('unexpected demo attachment fetch');
          const bytes = encryptAesEcb(privateAttachmentBytes, privateAttachmentKey);
          res.writeHead(200, { 'content-length': bytes.length });
          res.end(bytes);
          return;
        }
        if (attachmentMode && req.method === 'POST' && req.url === '/local-demo-upload') {
          uploads++;
          if (uploads > attachments.length || body.length > 1024 || !body.length) { res.writeHead(400);res.end();return; }
          encryptedUploads.push(body);
          res.writeHead(200, { 'x-encrypted-param': simulatedUploadReceipt(uploads - 1) });
          res.end();
          return;
        }
        if (attachmentMode && req.method === 'POST' && req.url === '/media/upload_url') {
          const data = JSON.parse(body);
          const valid = webhookBundle ? /^[a-f0-9]{64}$/.test(data.reply_binding ?? '') : data.file_push_scope?.conversation;
          if (!valid) throw new Error('unbound demo attachment');
        }
        if (attachmentMode && req.method === 'POST' && req.url === '/push') attachmentPushes++;
        const reply = await relay.handle(new Request('http://offline-demo' + req.url, {
          method: req.method, headers: req.headers, ...(body.length ? { body } : {}),
        }));
        res.writeHead(reply.status, Object.fromEntries(reply.headers));
        res.end(Buffer.from(await reply.arrayBuffer()));
      } catch { res.writeHead(500); res.end(); }
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const origin = 'http://127.0.0.1:' + server.address().port;
    const preload = join(root, 'network-guard.cjs');
    writeFileSync(preload, [
      "const realFetch = globalThis.fetch;",
      "globalThis.fetch = (url, opts) => {",
      ...(attachmentMode ? [
        "  if (String(url) === " + JSON.stringify(simulatedUploadUrl) + ")"
          + " return realFetch(process.env.RELAY_URL + '/local-demo-upload', {...opts, redirect: 'error'});",
      ] : []),
      ...(mcpMode ? [
        '  if (String(url) === ' + JSON.stringify(privateDownloadUrl)
          + " ) return realFetch(process.env.RELAY_URL + '/local-demo-mcp-download', {...opts, redirect: 'error'});",
      ] : []),
      "  if (new URL(url).origin !== process.env.RELAY_URL) throw new Error('offline demo forbids external requests');",
      "  return realFetch(url, {...opts, redirect: 'error'});",
      "};",
    ].join('\n'));
    const systemEnv = {};
    for (const name of ['PATH', 'Path', 'SystemRoot', 'SYSTEMROOT', 'WINDIR', 'LANG']) {
      if (process.env[name] !== undefined) systemEnv[name] = process.env[name];
    }
    const env = { ...systemEnv, HOME: root, USERPROFILE: root, TEMP: root, TMP: root, TMPDIR: root,
      BINDING: 'offline-demo', MUSE_WECHAT_RELAY_DIR: root, FILE_BRIDGE_DIR: adapterDir, ADAPTER: webhookMode ? 'webhook' : museLegacy ? 'muse' : 'file',
      ...(webhookMode ? { WEBHOOK_URL: origin + exampleWebhookPath, WEBHOOK_SECRET: demoWebhookSecret } : {}),
      ...(webhookBundle ? { WEBHOOK_OUTPUT_DIR: webhookDir } : {}),
      RELAY_URL: origin, RELAY_TOKEN: relayToken, ALLOWED_USER_IDS: owner,
      MERGE_WINDOW_MS: '80', POLL_MS: '50', FILE_REPLY_TIMEOUT_MS: '1200',
      DOWNLOAD_MEDIA: '0', ENABLE_TYPING: '0' };
    if (mcpMode) {
      const replyText = 'The offline MCP Agent handled only the first request.';
      const report = await runOfflineMcpDemo({ root, origin, preload, env, firstText: requestText, secondText: secondMcpText,
        replyText, attachmentBytes: privateAttachmentBytes });
      if (submitted.length !== 1 || submitted[0] !== replyText || privateDownloadCalls !== 1) {
        throw new Error('offline MCP demo expected one attachment download and one confirmed reply');
      }
      console.log(JSON.stringify({ offline: true,
        stages: ['relay_inbox_seeded', 'mcp_snapshot_redacted', 'mcp_attachment_verified', 'mcp_preview_verified', 'simulated_wechat_confirmed', 'mcp_receipt_acknowledged'],
        confirmed_replies: submitted.length, download_requests: privateDownloadCalls, ...report }, null, 2));
      return;
    }
    let launchError = false;
    function startBridge() {
      launchError = false;
      child = spawn(process.execPath, ['-r', preload, fileURLToPath(new URL('./bridge.mjs', import.meta.url))], {
        cwd: root, windowsHide: true, stdio: 'ignore', env,
      });
      exited = once(child, 'close').then(() => true, () => true);
      child.once('error', () => { launchError = true; });
    }
    startBridge();
    const overallEnd = performance.now() + 14_000;
    async function waitFor(what, check) {
      const stageEnd = Math.min(overallEnd, performance.now() + 6500);
      while (!launchError && child.exitCode === null && child.signalCode === null) {
        const result = check();
        if (result) return result;
        if (performance.now() >= stageEnd) break;
        await delay(25);
      }
      const cause = launchError ? 'bridge start failed'
        : child.exitCode !== null || child.signalCode !== null ? 'bridge exited' : 'confirmation deadline';
      throw new Error('offline demo could not verify ' + what + ' (' + cause + ')');
    }
    if (museLegacy) {
      const keeperFile = join(root, '.inbox-seen.jsonl');
      function rows() {
        try { return readFileSync(keeperFile, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line)); }
        catch { return []; }
      }
      await waitFor('one pending record for the simulated legacy keeper', () => rows().length > 0);
      const priorCursor = cursor;
      incoming.push(inbound(1, requestText));
      await waitFor('the repeated synthetic provider message to be processed', () => cursor >= priorCursor + 2 && incoming.length === 0);
      const pending = rows();
      if (pending.length !== 1 || String(pending[0].message_id) !== '1' || pending[0].from_user_id !== owner
          || pending[0].text !== requestText || pending[0].replied !== false || submitted.length !== 0) {
        throw new Error('offline legacy Muse did not leave exactly one unreplied keeper record');
      }
      console.log(JSON.stringify({ offline: true, mode: 'muse_legacy', keeper_pending: 1, duplicate_filtered: true, bridge_replies: 0 }, null, 2));
      return;
    }
    if (webhookAsync) {
      await waitFor('the signed 204 Webhook acknowledgment', () => signedRequests === 1 && acceptedStatus === 204 && callbackPayload);
      if (submitted.length) throw new Error('offline async Webhook replied before its callback');
      const sent = await fetch(origin + '/send', { method: 'POST', redirect: 'error', signal: AbortSignal.timeout(2500),
        headers: { authorization: 'Bearer ' + relayToken, 'content-type': 'application/json' }, body: JSON.stringify(callbackPayload) });
      if (!hasConfirmedHttpMessageId({ status: sent.status, data: await sent.json() })
          || submitted.length !== 1 || submitted[0] !== callbackPayload.text) {
        throw new Error('offline async Webhook did not confirm one original-context reply');
      }
      console.log(JSON.stringify({ offline: true,
        stages: ['wechat_input', 'signed_webhook_verified', 'async_accepted', 'agent_callback_submitted', 'simulated_wechat_confirmed'],
        accepted_http_status: acceptedStatus, signed_requests: signedRequests, confirmed_replies: submitted.length }, null, 2));
      return;
    }
    if (webhookMode) {
      await waitFor('the signed local Webhook and simulated WeChat reply', () => signedRequests === 1 && submitted.includes(exampleWebhookReply));
      const replies = submitted.filter(text => text === exampleWebhookReply).length;
      if (replies !== 1) throw new Error('offline Webhook demo expected exactly one reply');
      if (webhookBundle) {
        if (fileSubmissions !== attachments.length || attachmentPushes !== 0 || confirmedFiles !== attachments.length || uploads !== attachments.length) {
          throw new Error('offline Webhook bundle did not verify every scoped file submission');
        }
        console.log(JSON.stringify({ offline: true, mode: 'webhook_file_bundle', signed_requests: signedRequests,
          confirmed_replies: replies, file_submissions: fileSubmissions, confirmed_files: confirmedFiles, uploads, files: attachments.map(file => file.name) }, null, 2));
        return;
      }
      if (webhookRetry) {
        const [first, second] = retryHeaders;
        const same = retryHeaders.length === 2 && /^[a-f0-9-]{36}$/.test(first?.[0] ?? '') && first[0] === second?.[0];
        if (admissionChecks !== 2 || !same || first[1] !== 1 || second[1] !== 2) {
          throw new Error('offline Webhook admission did not verify one correlated retry');
        }
        console.log(JSON.stringify({ offline: true, webhook_attempts: retryHeaders.length, accepted_callbacks: signedRequests,
          confirmed_replies: replies, same_handoff: same, attempt_numbers: [first[1],second[1]] }, null, 2));
        return;
      }
      console.log(JSON.stringify({ offline: true,
        stages: ['wechat_input', 'signed_webhook_verified', 'agent_replied', 'simulated_wechat_confirmed'],
        signed_requests: signedRequests, confirmed_replies: replies }, null, 2));
      return;
    }
    const mockPrefix = '【假后端测试】';
    const mockInbox = join(adapterDir, 'inbox', '102-' + owner + '.json');
    if (switchMode) {
      incoming.push(inbound(101, '/ai test'));
      await waitFor('one local fake-backend switch', () => submitted.some(text => text.startsWith('已开启一次假后端测试')));
      incoming.push(inbound(102, 'Offline switch fixture probe'));
      await waitFor('one marked fake reply without invoking an Agent', () => submitted.some(text => text.startsWith(mockPrefix)));
      if (existsSync(mockInbox)) throw new Error('offline fake probe leaked into File Agent inbox');
      incoming.push(inbound(1, requestText));
    }
    const name = '1-' + owner;
    const inbox = join(adapterDir, 'inbox', name + '.json');
    await waitFor('Agent inbox', () => existsSync(inbox));
    const request = JSON.parse(readFileSync(inbox, 'utf8'));
    const taskId = request.file_task?.receipt;
    if (!/^F-[A-F0-9]{10}$/.test(taskId ?? '')) throw new Error('offline demo found no task receipt');
    observed('accepted');
    if (submitted.some(text => text.startsWith('已接单：'))) throw new Error('unexpected admission message');
    function agentRun(args, expected) {
      const reply = spawnSync(process.execPath, ['-r', preload, fileURLToPath(new URL('./task-reply.mjs', import.meta.url)),
        ...args], { cwd: root, windowsHide: true, encoding: 'utf8', timeout: 3000, env });
      if (reply.status !== 0 || JSON.parse(reply.stdout).state !== expected) {
        throw new Error('offline Agent could not record ' + expected);
      }
    }
    agentRun(['claim', '--task', name], 'claimed_locally');
    agentRun(['started', '--task', name], 'started_locally');
    incoming.push(inbound(2, '/tasks'));
    const progress = await waitFor('explicit Agent progress', () => submitted.find(
      text => text.startsWith('最近的文件任务') && text.includes(taskId + '：执行中')));
    if (cancelMode) {
      incoming.push(inbound(3, '/cancel ' + taskId));
      const stopped = await waitFor('the bridge stops waiting before Agent acknowledgement', () => submitted.find(
        text => text.startsWith(taskId + '：') && text.includes('外部助手可能仍在执行')));
      const path = join(adapterDir, 'control', name + '.cancel.json');
      const request = JSON.parse(readFileSync(path, 'utf8'));
      agentRun(['canceled', '--task', name, '--cancel-id', request.cancel_id], 'cancel_confirmation_queued_locally');
      incoming.push(inbound(4, '/status ' + taskId));
      const status = await waitFor('explicit stopped Agent acknowledgement', () => submitted.find(
        text => text.startsWith(taskId + '：') && text.includes('后端确认已停止')));
      if (submitted.length !== 3) throw new Error('offline cancel demo detected an unexpected Agent reply');
      console.log(JSON.stringify({ offline: true, task_id: taskId,
        stages: ['accepted', 'agent_claimed', 'agent_reported_running', 'bridge_stopped_waiting', 'agent_confirmed_stop'],
        before_confirmation: stopped, status, confirmed_replies: 0 }, null, 2));
      return;
    }
    if (failAgent) {
      agentRun(['failed', '--task', name], 'failure_queued_locally');
      const index = join(root, 'bindings', 'offline-demo', '.run', 'file-delivery', 'index.json');
      await waitFor('durable failure before a status query', () => {
        try { return JSON.parse(readFileSync(index, 'utf8')).some(job => job.receipt === taskId && job.state === 'failed'); }
        catch { return false; }
      });
      incoming.push(inbound(3, '/status ' + taskId));
      const status = await waitFor('Agent failure status', () => submitted.find(
        text => text.startsWith(taskId + '：') && text.includes('后端报告')));
      if (submitted.length !== 2) throw new Error('offline demo detected an unexpected Agent reply');
      console.log(JSON.stringify({ offline: true, task_id: taskId,
        stages: ['accepted', 'agent_claimed', 'agent_reported_running', 'agent_reported_failure', 'no_agent_reply'],
        progress, confirmed_replies: 0, status }, null, 2));
      return;
    }
    if (attachmentMode) {
      if (attachmentRestart) await stopBridge('SIGKILL');
      const artifacts = attachments.map(item => {
        const path = join(root, item.name);
        writeFileSync(path, item.bytes);
        return path;
      });
      agentRun(['--task', name, ...artifacts.flatMap(path => ['--file', path])], 'queued_locally');
      if (attachmentRestart) {
        if (uploads || fileSubmissions || child) throw new Error('offline attachment did not wait for the stopped bridge');
        startBridge();
      }
      await waitFor('the exact attachment bytes at the simulated receiver', () => confirmedFiles === attachments.length);
      if (attachmentRestart) {
        const index = join(root, 'bindings', 'offline-demo', '.run', 'file-delivery', 'index.json');
        await waitFor('a durable confirmed receipt before the second restart', () => {
          try { return JSON.parse(readFileSync(index, 'utf8')).some(job => job.receipt === taskId && job.state === 'confirmed'); }
          catch { return false; }
        });
        await stopBridge('SIGKILL');
        startBridge();
      }
      incoming.push(inbound(1, requestText)); // Identical retained request must not create a second task.
    } else {
      agentRun([timingMode ? '--receipt' : '--task', timingMode ? taskId : name, '--text', demoReply], 'queued_locally');
      observed('ready');
      await waitFor('the Agent reply', () => submitted.includes(demoReply));
    }
    incoming.push(inbound(3, '/status ' + taskId));
    const status = await waitFor('simulated WeChat confirmation', () => submitted.find(
      text => text.startsWith(taskId + '：') && text.includes('微信上游已确认')));
    if (attachmentMode) {
      if ([uploads, attachmentPushes, fileSubmissions, confirmedFiles].some(count => count !== attachments.length) || existsSync(inbox)) {
        throw new Error('offline demo did not settle each expected attachment exactly once');
      }
      const stages = attachmentRestart
        ? ['accepted', 'agent_claimed', 'agent_reported_running', 'bridge_stopped', 'attachment_queued_while_stopped',
          'simulated_wechat_confirmed', 'second_restart_did_not_resend']
        : ['accepted', 'agent_claimed', 'agent_reported_running', attachmentBundle ? 'attachment_bundle_uploaded' : 'attachment_uploaded', 'simulated_wechat_confirmed'];
      const verified = attachments.map(item => ({ name: item.name, bytes_verified: item.bytes.length }));
      const attachmentStats = { uploads, confirmed_submissions: confirmedFiles };
      console.log(JSON.stringify({ offline: true, task_id: taskId, stages, ...(attachmentRestart ? { bridge_restarts: 2 } : {}),
        ...(attachmentBundle ? { attachment_bundle: { files: verified, ...attachmentStats } }
          : { attachment: { ...verified[0], ...attachmentStats } }), progress, status }, null, 2));
      return;
    }
    const confirmedReplies = submitted.filter(text => text === demoReply).length;
    if (confirmedReplies !== 1) throw new Error('offline demo expected exactly one Agent reply');
    const switchStages = switchMode ? ['one_shot_switch_armed', 'mock_confirmed_without_file_handoff', 'file_agent_restored'] : [];
    const mockReplies = switchMode ? submitted.filter(text => text.startsWith(mockPrefix)).length : 0;
    if (switchMode && (mockReplies !== 1 || existsSync(mockInbox))) throw new Error('offline switch did not keep the fake reply isolated');
    let timing;
    if (timingMode) {
      const { inbound, accepted, ready, confirmed } = milestones;
      if (![inbound, accepted, ready, confirmed].every(Number.isFinite)
          || inbound > accepted || accepted > ready || ready > confirmed) throw new Error('offline timing milestones unavailable');
      timing = { mode: 'offline_file_agent', samples: 1, milliseconds: {
        simulated_inbound_to_acceptance: Math.round(accepted - inbound),
        acceptance_to_local_reply_ready: Math.round(ready - accepted),
        local_reply_ready_to_simulated_confirmation: Math.round(confirmed - ready),
        simulated_total: Math.round(confirmed - inbound),
      } };
    }
    console.log(JSON.stringify({ offline: true, task_id: taskId, ...(timing ? { timing } : {}),
      stages: [...switchStages, 'accepted', 'agent_claimed', 'agent_reported_running', 'agent_replied', 'simulated_wechat_confirmed'],
      ...(switchMode ? { switch_probe: { mock_confirmed: mockReplies, next_file_agent_confirmed: confirmedReplies, model_calls: 0 } } : {}),
      progress, confirmed_replies: confirmedReplies, status }, null, 2));
  } finally {
    await stopBridge();
    if (server?.listening) {
      server.closeAllConnections?.();
      await new Promise(resolve => server.close(resolve));
    }
    if (dirname(realpathSync(root)) === parent) rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 30 });
  }
}

main().catch(error => {
  console.error('Offline demo failed: ' + error.message);
  process.exitCode = 1;
});
