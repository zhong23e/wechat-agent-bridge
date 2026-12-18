import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

test('offline suite reports attempted failure and skipped checks in JSON', t=>{
  const parent=realpathSync(tmpdir()), dir=mkdtempSync(join(parent,'wechat-suite-report-'));
  t.after(()=>{assert.equal(dirname(realpathSync(dir)),parent);rmSync(dir,{recursive:true,force:true});});
  const guard=join(dir,'guard.cjs');
  writeFileSync(guard,"const cp=require('node:child_process');cp.spawnSync=()=>({status:1,stderr:'synthetic-private-output'});require('node:module').syncBuiltinESMExports();");
  const entry=fileURLToPath(new URL('../scripts/offline-demo.mjs',import.meta.url));
  const run=spawnSync(process.execPath,['-r',guard,entry,'--suite','--only','file-text,mcp'],{cwd:dir,encoding:'utf8',timeout:4000});
  assert.equal(run.status,1);assert.match(run.stderr,/did not verify file-text/);
  assert.doesNotMatch(run.stdout+run.stderr,/synthetic-private-output/);
  assert.deepEqual(JSON.parse(run.stdout),{offline:true,checked:0,scenarios:[],
    results:[{id:'file-text',status:'failed'},{id:'mcp',status:'not_run'}], summary:{passed:0,failed:1,not_run:1}});
});

test('offline demo help describes safe entry points and does not start a scenario',t=>{
  const parent=realpathSync(tmpdir()),dir=mkdtempSync(join(parent,'wechat-demo-help-'));
  t.after(()=>{assert.equal(dirname(realpathSync(dir)),parent);rmSync(dir,{recursive:true,force:true,maxRetries:10,retryDelay:30});});
  const guard=join(dir,'deny-demo.cjs');
  writeFileSync(guard,[
    "const fs=require('node:fs'),cp=require('node:child_process'),net=require('node:net');",
    "const block=()=>{throw Error('fixture should not run an offline scenario');};",
    "globalThis.fetch=block;fs.mkdtempSync=block;cp.spawnSync=block;net.Server.prototype.listen=block;",
    "require('node:module').syncBuiltinESMExports();",
  ].join('\n'));
  const entry=fileURLToPath(new URL('../scripts/offline-demo.mjs',import.meta.url));
  function run(...flags){return spawnSync(process.execPath,['-r',guard,entry,...flags],{cwd:dir,windowsHide:true,timeout:4000,encoding:'utf8',
    env:{...process.env,NODE_OPTIONS:'',RELAY_TOKEN:'fixture-private-credential'}});}
  const first=run('--help'),short=run('-h');
  assert.equal(first.status,0,first.stderr);
  assert.equal(first.stderr,'');
  assert.equal(short.status,0,short.stderr);
  assert.equal(short.stdout,first.stdout);
  assert.match(first.stdout,/--suite/);assert.match(first.stdout,/--timings/);assert.match(first.stdout,/--webhook-retry/);assert.match(first.stdout,/--mcp/);
  assert.match(first.stdout,/no real WeChat/i);
  assert.match(first.stdout,/^Usage: npm run demo -- --help/m);
  assert.match(first.stdout,/Without a flag, the demo runs one simulated File Agent task\./);
  assert.match(first.stdout,/Use --only with --suite.*comma-separated IDs.*not scenario flags\./);
  assert.doesNotMatch(first.stdout,/fixture-private-/);
  const listed = run('--list');
  assert.equal(listed.status, 0, listed.stderr);
  const catalog = JSON.parse(listed.stdout);
  assert.equal(catalog.offline, true);
  const expected = [
    ['file-text', null, 'file'], ['file-timings', '--timings', 'file'], ['switch-probe', '--switch', 'file'],
    ['attachment-restart', '--attachment-restart', 'file'], ['attachment-bundle', '--attachment-bundle', 'file'],
    ['agent-failure', '--agent-failure', 'file'], ['agent-cancel', '--agent-cancel', 'file'],
    ['webhook', '--webhook', 'webhook'], ['webhook-bundle', '--webhook-bundle', 'webhook'],
    ['webhook-async', '--webhook-async', 'webhook'], ['webhook-retry', '--webhook-retry', 'webhook'],
    ['mcp', '--mcp', 'mcp'], ['muse-legacy', '--muse-legacy', 'muse-legacy'], ['multi-binding', '--multi-binding', 'file'],
  ];
  assert.deepEqual(catalog.scenarios.map(({ id, flag, adapter }) => [id, flag, adapter]), expected);
  for (const { flag, purpose } of catalog.scenarios) {
    assert.ok(purpose);
    if (flag) assert.ok(first.stdout.split('\n').some(line => line.trim().startsWith(flag + ' ') && line.endsWith(purpose)));
  }
  assert.notEqual(run('--list', '--suite').status, 0);

  const invalid=run('--help','--suite');
  assert.equal(invalid.status,1);assert.match(invalid.stderr,/--help/);
  assert.deepEqual(readdirSync(dir),['deny-demo.cjs']);
});

test('the real offline demo reaches task acceptance, Agent reply, and simulated WeChat confirmation', {timeout:15000}, t=>{
  const parent=realpathSync(tmpdir());
  const temp=mkdtempSync(join(parent,'wechat-offline-demo-test-'));
  t.after(()=>{
    assert.equal(dirname(realpathSync(temp)),parent);
    rmSync(temp,{recursive:true,force:true,maxRetries:10,retryDelay:30});
  });
  const result=spawnSync(process.execPath,[fileURLToPath(new URL('../scripts/offline-demo.mjs',import.meta.url))],{
    cwd:temp,windowsHide:true,encoding:'utf8',timeout:11500,
    env:{...process.env,NODE_OPTIONS:'',TEMP:temp,TMP:temp,TMPDIR:temp,RELAY_URL:'https://fixture-unavailable.invalid',
      WEBHOOK_URL:'https://fixture-unavailable.invalid',ADAPTER:'webhook',DEEPSEEK_API_KEY:'fixture-never-used'},
  });
  assert.equal(result.status,0,result.stderr);
  assert.equal(result.stderr,'');
  const report=JSON.parse(result.stdout);
  assert.equal(report.offline,true);
  assert.match(report.task_id,/^F-[A-F0-9]{10}$/);
  assert.deepEqual(report.stages,['accepted','agent_claimed','agent_reported_running','agent_replied','simulated_wechat_confirmed']);
  assert.match(report.progress,/后端已报告开始/);
  assert.equal(report.confirmed_replies,1);
  assert.match(report.status,/微信上游已确认/);
  assert.doesNotMatch(result.stdout,/fixture-never-used|fixture-unavailable/);
  assert.deepEqual(readdirSync(temp),[],'the demo leaves no checkout or temp runtime data behind');
});

test('offline demo timings use one observed File Agent sample, without real model or WeChat calls', {timeout:15000}, t=>{
  const parent=realpathSync(tmpdir());
  const temp=mkdtempSync(join(parent,'wechat-offline-timing-test-'));
  t.after(()=>{
    assert.equal(dirname(realpathSync(temp)),parent);
    rmSync(temp,{recursive:true,force:true,maxRetries:10,retryDelay:30});
  });
  const r=spawnSync(process.execPath,[fileURLToPath(new URL('../scripts/offline-demo.mjs',import.meta.url)),'--timings'],{
    cwd:temp,windowsHide:true,encoding:'utf8',timeout:11500,
    env:{...process.env,NODE_OPTIONS:'',TEMP:temp,TMP:temp,TMPDIR:temp,DEEPSEEK_API_KEY:'fixture-never-used'},
  });
  assert.equal(r.status,0,r.stderr);
  const data=JSON.parse(r.stdout);
  assert.equal(data.confirmed_replies,1);
  assert.equal(data.timing.mode,'offline_file_agent');
  assert.equal(data.timing.samples,1);
  const m=data.timing.milliseconds;
  for(const name of ['simulated_inbound_to_acceptance','acceptance_to_local_reply_ready','local_reply_ready_to_simulated_confirmation','simulated_total']){
    assert.ok(Number.isSafeInteger(m[name])&&m[name]>=0,name);
  }
  assert.ok(Math.abs(m.simulated_total-m.simulated_inbound_to_acceptance-m.acceptance_to_local_reply_ready-m.local_reply_ready_to_simulated_confirmation)<=2);
  assert.doesNotMatch(JSON.stringify(data.timing),/fixture-never-used|token|F-[0-9A-F]/);
  assert.deepEqual(readdirSync(temp),[]);
});

test('offline failure reaches a durable failed status without submitting an Agent reply', {timeout:15000}, t=>{
  const parent=realpathSync(tmpdir());
  const temp=mkdtempSync(join(parent,'wechat-offline-failure-test-'));
  t.after(()=>{
    assert.equal(dirname(realpathSync(temp)),parent);
    rmSync(temp,{recursive:true,force:true,maxRetries:10,retryDelay:30});
  });
  const result=spawnSync(process.execPath,[fileURLToPath(new URL('../scripts/offline-demo.mjs',import.meta.url)),'--agent-failure'],{
    cwd:temp,windowsHide:true,encoding:'utf8',timeout:11500,
    env:{...process.env,NODE_OPTIONS:'',TEMP:temp,TMP:temp,TMPDIR:temp},
  });
  assert.equal(result.status,0,result.stderr);
  const report=JSON.parse(result.stdout);
  assert.deepEqual(report.stages,['accepted','agent_claimed','agent_reported_running','agent_reported_failure','no_agent_reply']);
  assert.equal(report.confirmed_replies,0);
  assert.match(report.status,/后端报告.*未向微信提交/);
  assert.deepEqual(readdirSync(temp),[]);
});

test('offline attachment demo verifies the exact received bytes and one confirmed send', {timeout:15000}, t=>{
  const parent=realpathSync(tmpdir());
  const temp=mkdtempSync(join(parent,'wechat-offline-attachment-test-'));
  t.after(()=>{
    assert.equal(dirname(realpathSync(temp)),parent);
    rmSync(temp,{recursive:true,force:true,maxRetries:10,retryDelay:30});
  });
  const result=spawnSync(process.execPath,[fileURLToPath(new URL('../scripts/offline-demo.mjs',import.meta.url)),'--attachment'],{
    cwd:temp,windowsHide:true,encoding:'utf8',timeout:11500,
    env:{...process.env,NODE_OPTIONS:'',TEMP:temp,TMP:temp,TMPDIR:temp,RELAY_URL:'https://fixture-unavailable.invalid',
      DEEPSEEK_API_KEY:'fixture-never-used',HTTP_PROXY:'http://fixture-unavailable.invalid'},
  });
  assert.equal(result.status,0,result.stderr);
  assert.equal(result.stderr,'');
  const report=JSON.parse(result.stdout);
  assert.equal(report.offline,true);
  assert.deepEqual(report.stages,['accepted','agent_claimed','agent_reported_running','attachment_uploaded','simulated_wechat_confirmed']);
  assert.deepEqual(report.attachment,{name:'offline-demo.txt',bytes_verified:Buffer.byteLength('bridge offline attachment\n'),uploads:1,confirmed_submissions:1});
  assert.match(report.status,/微信上游已确认/);
  assert.doesNotMatch(result.stdout+result.stderr,/fixture-never-used|fixture-unavailable|offline-demo-session|aes_key|encrypt_query_param/);
  assert.deepEqual(readdirSync(temp),[]);
});

test('offline cancel demo only reports cancellation after the simulated Agent confirms stop', {timeout:15000}, t=>{
  const parent=realpathSync(tmpdir());
  const temp=mkdtempSync(join(parent,'wechat-offline-stop-test-'));
  t.after(()=>{
    assert.equal(dirname(realpathSync(temp)),parent);
    rmSync(temp,{recursive:true,force:true,maxRetries:10,retryDelay:30});
  });
  const result=spawnSync(process.execPath,[fileURLToPath(new URL('../scripts/offline-demo.mjs',import.meta.url)),'--agent-cancel'],{
    cwd:temp,windowsHide:true,encoding:'utf8',timeout:11500,
    env:{...process.env,NODE_OPTIONS:'',TEMP:temp,TMP:temp,TMPDIR:temp},
  });
  assert.equal(result.status,0,result.stderr);
  const report=JSON.parse(result.stdout);
  assert.deepEqual(report.stages,['accepted','agent_claimed','agent_reported_running','bridge_stopped_waiting','agent_confirmed_stop']);
  assert.equal(report.confirmed_replies,0);
  assert.match(report.before_confirmation,/已停止等待.*外部助手可能仍在执行/);
  assert.match(report.status,/已取消（后端确认已停止）/);
  assert.doesNotMatch(result.stdout,/job_token|cancel_id/);
  assert.deepEqual(readdirSync(temp),[]);
});

test('offline signed Webhook demo shows one verified Agent request and a simulated confirmed reply', {timeout:15000},t=>{
  const parent=realpathSync(tmpdir());
  const temp=mkdtempSync(join(parent,'wechat-offline-webhook-test-'));
  t.after(()=>{
    assert.equal(dirname(realpathSync(temp)),parent);
    rmSync(temp,{recursive:true,force:true,maxRetries:10,retryDelay:30});
  });
  const result=spawnSync(process.execPath,[fileURLToPath(new URL('../scripts/offline-demo.mjs',import.meta.url)),'--webhook'],{
    cwd:temp,windowsHide:true,encoding:'utf8',timeout:11500,
    env:{...process.env,NODE_OPTIONS:'',TEMP:temp,TMP:temp,TMPDIR:temp,WEBHOOK_URL:'https://fixture-unavailable.invalid',
      WEBHOOK_SECRET:'fixture-never-used',DEEPSEEK_API_KEY:'fixture-never-used'},
  });
  assert.equal(result.status,0,result.stderr);
  const report=JSON.parse(result.stdout);
  assert.deepEqual(report.stages,['wechat_input','signed_webhook_verified','agent_replied','simulated_wechat_confirmed']);
  assert.equal(report.offline,true);
  assert.equal(report.signed_requests,1);
  assert.equal(report.confirmed_replies,1);
  assert.doesNotMatch(result.stdout+result.stderr,/fixture-never-used|fixture-unavailable|context_token|sha256=/);
  assert.deepEqual(readdirSync(temp),[]);
});

test('offline Webhook admission demo proves one accepted callback despite a bounded 429 retry', {timeout:14000},t=>{
  const parent=realpathSync(tmpdir()), temp=mkdtempSync(join(parent,'offline-webhook-admission-'));
  t.after(()=>{assert.equal(dirname(realpathSync(temp)),parent);rmSync(temp,{recursive:true,force:true,maxRetries:10,retryDelay:30});});
  const result=spawnSync(process.execPath,[fileURLToPath(new URL('../scripts/offline-demo.mjs',import.meta.url)),'--webhook-retry'],{
    cwd:temp,windowsHide:true,encoding:'utf8',timeout:11000,env:{...process.env,NODE_OPTIONS:'',TEMP:temp,TMP:temp,TMPDIR:temp},
  });
  assert.equal(result.status,0,result.stderr);
  const report=JSON.parse(result.stdout);
  assert.equal(report.offline,true);assert.equal(report.webhook_attempts,2);
  assert.equal(report.accepted_callbacks,1);assert.equal(report.confirmed_replies,1);
  assert.equal(report.same_handoff,true);assert.deepEqual(report.attempt_numbers,[1,2]);
  assert.doesNotMatch(result.stdout+result.stderr,/fixture-private|[a-f0-9-]{36}|offline-demo-synthetic-webhook-secret/);
});

test('offline MCP demo reads redacted, downloads exact bytes, replies once and acknowledges only the selected receipt', {timeout:15000},t=>{
  const parent=realpathSync(tmpdir());
  const temp=mkdtempSync(join(parent,'wechat-offline-mcp-test-'));
  t.after(()=>{
    assert.equal(dirname(realpathSync(temp)),parent);
    rmSync(temp,{recursive:true,force:true,maxRetries:10,retryDelay:30});
  });
  const result=spawnSync(process.execPath,[fileURLToPath(new URL('../scripts/offline-demo.mjs',import.meta.url)),'--mcp'],{
    cwd:temp,windowsHide:true,encoding:'utf8',timeout:11500,
    env:{...process.env,NODE_OPTIONS:'',TEMP:temp,TMP:temp,TMPDIR:temp,RELAY_URL:'https://fixture-unavailable.invalid',
      RELAY_TOKEN:'fixture-never-used',DEEPSEEK_API_KEY:'fixture-never-used'},
  });
  assert.equal(result.status,0,result.stderr);
  assert.equal(result.stderr,'');
  const report=JSON.parse(result.stdout);
  assert.equal(report.offline,true);
  assert.equal(report.protocol,'2024-11-05');
  assert.deepEqual(report.stages,['relay_inbox_seeded','mcp_snapshot_redacted','mcp_attachment_verified','mcp_preview_verified','simulated_wechat_confirmed','mcp_receipt_acknowledged']);
  assert.equal(report.downloaded_bytes,Buffer.byteLength('MCP private offline attachment\n'));
  assert.equal(report.download_requests,1);
  assert.equal(report.previewed_attachment_bytes,report.downloaded_bytes);
  assert.equal(report.reply_status,'confirmed');
  assert.equal(report.previous_reply_reused,true);
  assert.equal(report.confirmed_replies,1);
  assert.equal(report.acknowledged_receipts,1);
  assert.equal(report.retained_remaining,1);
  assert.equal(report.owner_private_verified,true);
  assert.equal(report.all_retained_remaining,2);
  assert.doesNotMatch(result.stdout+result.stderr,/fixture-never-used|fixture-unavailable|context_token|offline-demo-session|offline-demo-owner/);
  assert.deepEqual(readdirSync(temp),[]);
});

test('offline Webhook demo verifies separate original-chat receipts for two scoped staged files',{timeout:15000},t=>{
  const parent=realpathSync(tmpdir()),temp=mkdtempSync(join(parent,'wechat-offline-webhook-bundle-test-'));
  t.after(()=>{assert.equal(dirname(realpathSync(temp)),parent);rmSync(temp,{recursive:true,force:true,maxRetries:10,retryDelay:30});});
  const result=spawnSync(process.execPath,[fileURLToPath(new URL('../scripts/offline-demo.mjs',import.meta.url)),'--webhook-bundle'],{
    cwd:temp,windowsHide:true,encoding:'utf8',timeout:11300,env:{...process.env,NODE_OPTIONS:'',TEMP:temp,TMP:temp,TMPDIR:temp,
      WEBHOOK_URL:'https://fixture-unavailable.invalid',WEBHOOK_SECRET:'fixture-never-use-saved-key',WEBHOOK_OUTPUT_DIR:'fixture-private-output',
      RELAY_TOKEN:'fixture-private-relay',DEEPSEEK_API_KEY:'fixture-private-no-model'},
  });
  assert.equal(result.status,0,result.stderr);
  assert.equal(result.stderr,'');
  assert.deepEqual(JSON.parse(result.stdout),{offline:true,mode:'webhook_file_bundle',signed_requests:1,confirmed_replies:1,
    file_submissions:2,confirmed_files:2,uploads:2,files:['offline-demo.txt','offline-data.csv']});
  assert.doesNotMatch(result.stdout+result.stderr,/fixture-never-use|fixture-private|context_token|offline-demo-session|offline-demo-owner|sha256=|webhook-output/);
  assert.deepEqual(readdirSync(temp),[]);
});

test('offline asynchronous Webhook demo acknowledges takeover before one original-context reply', {timeout:15000},t=>{
  const parent=realpathSync(tmpdir());
  const temp=mkdtempSync(join(parent,'wechat-offline-webhook-async-test-'));
  t.after(()=>{
    assert.equal(dirname(realpathSync(temp)),parent);
    rmSync(temp,{recursive:true,force:true,maxRetries:10,retryDelay:30});
  });
  const result=spawnSync(process.execPath,[fileURLToPath(new URL('../scripts/offline-demo.mjs',import.meta.url)),'--webhook-async'],{
    cwd:temp,windowsHide:true,encoding:'utf8',timeout:11500,
    env:{...process.env,NODE_OPTIONS:'',TEMP:temp,TMP:temp,TMPDIR:temp,WEBHOOK_URL:'https://fixture-unavailable.invalid',
      WEBHOOK_SECRET:'fixture-never-used',DEEPSEEK_API_KEY:'fixture-never-used'},
  });
  assert.equal(result.status,0,result.stderr);
  assert.equal(result.stderr,'');
  const report=JSON.parse(result.stdout);
  assert.equal(report.offline,true);
  assert.deepEqual(report.stages,['wechat_input','signed_webhook_verified','async_accepted','agent_callback_submitted','simulated_wechat_confirmed']);
  assert.equal(report.accepted_http_status,204);
  assert.equal(report.signed_requests,1);
  assert.equal(report.confirmed_replies,1);
  assert.doesNotMatch(result.stdout+result.stderr,/fixture-never-used|fixture-unavailable|context_token|offline-demo-session|offline-demo-owner|sha256=/);
  assert.deepEqual(readdirSync(temp),[]);
});

test('offline multi-binding demo proves two real bridges keep identical inbound IDs and replies apart', {timeout:14000},t=>{
  const parent=realpathSync(tmpdir());
  const temp=mkdtempSync(join(parent,'wechat-offline-multi-binding-test-'));
  t.after(()=>{
    assert.equal(dirname(realpathSync(temp)),parent);
    rmSync(temp,{recursive:true,force:true,maxRetries:10,retryDelay:30});
  });
  const result=spawnSync(process.execPath,[fileURLToPath(new URL('../scripts/offline-demo.mjs',import.meta.url)),'--multi-binding'],{
    cwd:temp,windowsHide:true,encoding:'utf8',timeout:11000,
    env:{...process.env,NODE_OPTIONS:'',TEMP:temp,TMP:temp,TMPDIR:temp,BINDING:'fixture-private-overrides',
      RELAY_URL:'https://fixture-unavailable.invalid',RELAY_TOKEN:'fixture-private-token',DEEPSEEK_API_KEY:'fixture-private-no-model'},
  });
  assert.equal(result.status,0,result.stderr);
  assert.equal(result.stderr,'');
  const report=JSON.parse(result.stdout);
  assert.deepEqual(report,{offline:true,binding_count:2,matching_input_id:true,isolated_inboxes:2,confirmed_replies:[1,1]});
  assert.doesNotMatch(result.stdout,/offline-owner|fixture-private-|context_token|offline-demo-session/);
  assert.deepEqual(readdirSync(temp),[]);
});

test('offline attachment recovery demo restarts the real bridge without resending a confirmed file', {timeout:15000},t=>{
  const parent=realpathSync(tmpdir());
  const temp=mkdtempSync(join(parent,'wechat-offline-attachment-restart-test-'));
  t.after(()=>{
    assert.equal(dirname(realpathSync(temp)),parent);
    rmSync(temp,{recursive:true,force:true,maxRetries:10,retryDelay:30});
  });
  const result=spawnSync(process.execPath,[fileURLToPath(new URL('../scripts/offline-demo.mjs',import.meta.url)),'--attachment-restart'],{
    cwd:temp,windowsHide:true,encoding:'utf8',timeout:11200,
    env:{...process.env,NODE_OPTIONS:'',TEMP:temp,TMP:temp,TMPDIR:temp,RELAY_URL:'https://fixture-unavailable.invalid',
      RELAY_TOKEN:'fixture-private-token',DEEPSEEK_API_KEY:'fixture-private-key'},
  });
  assert.equal(result.status,0,result.stderr);
  assert.equal(result.stderr,'');
  const r=JSON.parse(result.stdout);
  assert.equal(r.offline,true);
  assert.equal(r.bridge_restarts,2);
  assert.deepEqual(r.stages,['accepted','agent_claimed','agent_reported_running','bridge_stopped',
    'attachment_queued_while_stopped','simulated_wechat_confirmed','second_restart_did_not_resend']);
  assert.deepEqual(r.attachment,{name:'offline-demo.txt',bytes_verified:Buffer.byteLength('bridge offline attachment\n'),
    uploads:1,confirmed_submissions:1});
  assert.match(r.status,/微信上游已确认/);
  assert.doesNotMatch(result.stdout+result.stderr,/fixture-private-|job_token|relay_token|context_token/);
  assert.deepEqual(readdirSync(temp),[]);
});

test('the restart demo still verifies a fresh confirmation after a slow earlier phase', {timeout:15000},t=>{
  const parent=realpathSync(tmpdir()), temp=mkdtempSync(join(parent,'wechat-offline-elapsed-test-'));
  t.after(()=>{assert.equal(dirname(realpathSync(temp)),parent);rmSync(temp,{recursive:true,force:true,maxRetries:10,retryDelay:30});});
  const fixture=join(temp,'elapsed-fixture.cjs');
  writeFileSync(fixture,[
    "let elapsed=0;const p=globalThis.performance, underlying=p.now.bind(p);",
    "Object.defineProperty(p,'now',{value:()=>underlying()+elapsed,configurable:true});",
    "const cp=require('node:child_process'), launch=cp.spawnSync;",
    "cp.spawnSync=function(path,args,options){const out=launch(path,args,options);",
    "  if(args.some(s=>String(s).endsWith('task-reply.mjs'))&&args.includes('--file'))elapsed+=7000;return out;};",
    "require('node:module').syncBuiltinESMExports();",
  ].join('\n'));
  const result=spawnSync(process.execPath,['-r',fixture,fileURLToPath(new URL('../scripts/offline-demo.mjs',import.meta.url)),'--attachment-restart'],{
    cwd:temp,windowsHide:true,encoding:'utf8',timeout:11200,
    env:{...process.env,NODE_OPTIONS:'',TEMP:temp,TMP:temp,TMPDIR:temp,RELAY_URL:'https://fixture-unavailable.invalid'},
  });
  assert.equal(result.status,0,result.stderr);
  const r=JSON.parse(result.stdout);
  assert.equal(r.bridge_restarts,2);
  assert.equal(r.attachment.confirmed_submissions,1);
  assert.ok(r.stages.includes('second_restart_did_not_resend'));
});

test('offline native Muse handoff publishes to a synthetic keeper without replying',{timeout:13000},t=>{
  const parent=realpathSync(tmpdir()),temp=mkdtempSync(join(parent,'wechat-offline-muse-'));
  t.after(()=>{assert.equal(dirname(realpathSync(temp)),parent);rmSync(temp,{recursive:true,force:true,maxRetries:10,retryDelay:30});});
  const result=spawnSync(process.execPath,[fileURLToPath(new URL('../scripts/offline-demo.mjs',import.meta.url)),'--muse-legacy'],{
    cwd:temp,windowsHide:true,encoding:'utf8',timeout:10000,env:{...process.env,NODE_OPTIONS:'',TEMP:temp,TMP:temp,TMPDIR:temp,
      MUSE_WECHAT_RELAY_DIR:'fixture-private-local-muse-path',RELAY_TOKEN:'fixture-private-credential',DEEPSEEK_API_KEY:'fixture-private-model'},
  });
  assert.equal(result.status,0,result.stderr);
  assert.deepEqual(JSON.parse(result.stdout),{offline:true,mode:'muse_legacy',keeper_pending:1,duplicate_filtered:true,bridge_replies:0});
  assert.doesNotMatch(result.stdout,/fixture-private-|offline-demo-owner|context_token|token|synthetic legacy handoff/);
  assert.deepEqual(readdirSync(temp),[]);
});

test('offline suite runs only explicitly selected known checks',{timeout:12500},t=>{
  const parent=realpathSync(tmpdir()),temp=mkdtempSync(join(parent,'wechat-offline-selected-test-'));
  t.after(()=>{assert.equal(dirname(realpathSync(temp)),parent);rmSync(temp,{recursive:true,force:true,maxRetries:10,retryDelay:30});});
  const entry=fileURLToPath(new URL('../scripts/offline-demo.mjs',import.meta.url));
  const opts={cwd:temp,windowsHide:true,encoding:'utf8',timeout:10000,env:{...process.env,NODE_OPTIONS:'',TEMP:temp,TMP:temp,TMPDIR:temp,
    RELAY_TOKEN:'fixture-private-inherited',DEEPSEEK_API_KEY:'fixture-private-model',RELAY_URL:'https://fixture-private-domain.invalid'}};
  const selected=spawnSync(process.execPath,[entry,'--suite','--only','muse-legacy,file-timings'],opts);
  assert.equal(selected.status,0,selected.stderr);
  const {results,summary,...selectedReport}=JSON.parse(selected.stdout);
  assert.deepEqual(summary,{passed:2,failed:0,not_run:0});
  assert.deepEqual(results,selectedReport.scenarios.map(id=>({id,status:'passed'})));
  assert.deepEqual(selectedReport,{offline:true,checked:2,scenarios:['muse-legacy','file-timings']});
  assert.doesNotMatch(selected.stdout+selected.stderr,/fixture-private-|F-[0-9A-F]{10}/);
  assert.deepEqual(readdirSync(temp),[]);
  const guard=join(temp,'block-unwanted-scenarios.cjs');
  writeFileSync(guard,[
    "const cp=require('node:child_process'), fs=require('node:fs');",
    "const forbid=()=>{throw Error('unexpected fixture launch');}; cp.spawnSync=forbid; fs.mkdtempSync=forbid;",
    "require('node:module').syncBuiltinESMExports();",
  ].join('\n'));
  for(const selection of ['webhook-retry,unknown-fixture-case','file-timings,file-timings','']){
    const denied=spawnSync(process.execPath,['-r',guard,entry,'--suite','--only',selection],opts);
    assert.equal(denied.status,1,denied.stderr);
    assert.match(denied.stderr,/known, unique offline suite IDs/);
    assert.doesNotMatch(denied.stderr,/fixture launch|unknown-fixture-case/);
  }
  assert.deepEqual(readdirSync(temp),['block-unwanted-scenarios.cjs']);
});

test('one offline suite exercises fourteen distinct workflows without a real account or credentials', {timeout:23000},t=>{
  const parent=realpathSync(tmpdir());
  const temp=mkdtempSync(join(parent,'wechat-offline-suite-test-'));
  t.after(()=>{
    assert.equal(dirname(realpathSync(temp)),parent);
    rmSync(temp,{recursive:true,force:true,maxRetries:10,retryDelay:30});
  });
  const result=spawnSync(process.execPath,[fileURLToPath(new URL('../scripts/offline-demo.mjs',import.meta.url)),'--suite'],{
    cwd:temp,windowsHide:true,encoding:'utf8',timeout:20000,
    env:{...process.env,NODE_OPTIONS:'',TEMP:temp,TMP:temp,TMPDIR:temp,BINDING:'fixture-private-binding',
      RELAY_URL:'https://fixture-unavailable.invalid',RELAY_TOKEN:'fixture-private-token',DEEPSEEK_API_KEY:'fixture-private-model'},
  });
  assert.equal(result.status,0,result.stderr);
  assert.equal(result.stderr,'');
  const report=JSON.parse(result.stdout);
  const {results,summary,...legacy}=report;
  assert.deepEqual(summary,{passed:14,failed:0,not_run:0});
  assert.deepEqual(results,legacy.scenarios.map(id=>({id,status:'passed'})));
  assert.deepEqual(legacy,{offline:true,checked:14,scenarios:[
    'file-text','file-timings','switch-probe','attachment-restart','attachment-bundle','agent-failure','agent-cancel','webhook','webhook-bundle','webhook-async','webhook-retry','mcp','muse-legacy','multi-binding',
  ]});
  assert.doesNotMatch(result.stdout,/fixture-private-|F-[A-F0-9]{10}|context_token|relay_token|job_token/);
  assert.deepEqual(readdirSync(temp),[]);
});

test('offline bundle demo validates two files and sends each to the simulated original chat once', {timeout:15000}, t=>{
  const parent=realpathSync(tmpdir());
  const temp=mkdtempSync(join(parent,'wechat-offline-bundle-test-'));
  t.after(()=>{
    assert.equal(dirname(realpathSync(temp)),parent);
    rmSync(temp,{recursive:true,force:true,maxRetries:10,retryDelay:30});
  });
  const result=spawnSync(process.execPath,[fileURLToPath(new URL('../scripts/offline-demo.mjs',import.meta.url)),'--attachment-bundle'],{
    cwd:temp,windowsHide:true,encoding:'utf8',timeout:11500,
    env:{...process.env,NODE_OPTIONS:'',TEMP:temp,TMP:temp,TMPDIR:temp,RELAY_URL:'https://fixture-unavailable.invalid',
      DEEPSEEK_API_KEY:'fixture-never-used',HTTP_PROXY:'http://fixture-unavailable.invalid'},
  });
  assert.equal(result.status,0,result.stderr);
  assert.equal(result.stderr,'');
  const report=JSON.parse(result.stdout);
  assert.equal(report.offline,true);
  assert.deepEqual(report.attachment_bundle,{files:[
    {name:'offline-demo.txt',bytes_verified:Buffer.byteLength('bridge offline attachment\n')},
    {name:'offline-data.csv',bytes_verified:Buffer.byteLength('row,value\n1,offline\n')},
  ],uploads:2,confirmed_submissions:2});
  assert.ok(report.stages.includes('attachment_bundle_uploaded'));
  assert.doesNotMatch(result.stdout+result.stderr,/fixture-never-used|fixture-unavailable|offline-demo-session|aes_key|encrypt_query_param/);
  assert.deepEqual(readdirSync(temp),[]);
});

test('offline switch demo confirms one fake reply and returns the next request to the normal File Agent', {timeout:12500},t=>{
  const parent=realpathSync(tmpdir());
  const temp=mkdtempSync(join(parent,'wechat-offline-switch-test-'));
  t.after(()=>{assert.equal(dirname(realpathSync(temp)),parent);rmSync(temp,{recursive:true,force:true,maxRetries:10,retryDelay:30});});
  const done=spawnSync(process.execPath,[fileURLToPath(new URL('../scripts/offline-demo.mjs',import.meta.url)),'--switch'],{
    cwd:temp,windowsHide:true,encoding:'utf8',timeout:9500,
    env:{...process.env,NODE_OPTIONS:'',TEMP:temp,TMP:temp,TMPDIR:temp,RELAY_URL:'https://fixture-unavailable.invalid',
      RELAY_TOKEN:'fixture-private-token',DEEPSEEK_API_KEY:'fixture-private-model'},
  });
  assert.equal(done.status,0,done.stdout+done.stderr);
  assert.equal(done.stderr,'');
  const report=JSON.parse(done.stdout);
  assert.equal(report.offline,true);
  assert.equal(report.confirmed_replies,1);
  assert.deepEqual(report.switch_probe,{mock_confirmed:1,next_file_agent_confirmed:1,model_calls:0});
  assert.deepEqual(report.stages.slice(0,3),['one_shot_switch_armed','mock_confirmed_without_file_handoff','file_agent_restored']);
  assert.doesNotMatch(done.stdout+done.stderr,/fixture-private|context_token|offline-demo-session|offline-demo-owner/);
  assert.deepEqual(readdirSync(temp),[]);
});
