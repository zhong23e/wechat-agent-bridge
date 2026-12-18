import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { resolveBindingPaths } from '../src/bindings.mjs';

async function doctor(t,mode,args=['doctor','--binding','offline-doctor'],lock='missing',seedReport=false){
  const parent=realpathSync(tmpdir());
  const root=mkdtempSync(join(parent,'wechat-doctor-'));
  const repo=fileURLToPath(new URL('..',import.meta.url));
  for(const part of ['src','scripts','adapters','package.json']) cpSync(join(repo,part),join(root,part),
    {recursive:true,filter:p=>!p.endsWith('worker.js')});
  const legacyTokenFixture=mode.startsWith('root-token-');
  const missingToken=mode==='missing-token'||['root-token-default','root-token-mcp','root-token-named'].includes(mode);
  const emptyToken=mode==='empty-token'||mode==='root-token-blocked';
  const binding=legacyTokenFixture&&mode!=='root-token-named'?'default':'offline-doctor';
  const paths=resolveBindingPaths({repoDir:root,binding});
  mkdirSync(paths.baseDir,{recursive:true});
  const token='fixture-sensitive-token-should-not-be-read';
  const legacyToken=legacyTokenFixture?join(root,'.relay-token'):'';
  if(legacyToken)writeFileSync(legacyToken,token);
  const requests=[];
  const server=createServer((req,res)=>{
    requests.push({path:req.url,method:req.method,auth:req.headers.authorization??null});
    if(mode==='redirect' && req.url==='/health'){
      res.writeHead(302,{location:'/unexpected-redirect'});
      res.end();
      return;
    }
    res.setHeader('content-type','application/json');
    res.end(JSON.stringify({ok:true,logged_in:mode!=='logged-out',
      owner_user_id:'fixture-sensitive-owner',poll_error:'fixture-sensitive-raw-error'}));
  });
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  const port=server.address().port;
  const origin='http://127.0.0.1:'+port;
  if(mode==='offline') await new Promise(resolve=>server.close(resolve));
  const configured=mode==='remote'?'https://fixture-sensitive-server.invalid/private':mode==='invalid-relay-fragment'?origin+'#':origin;
  const adapter=(mode==='mcp'||mode==='root-token-mcp')?'mcp':mode.includes('webhook-url')?'webhook':'file';
  const webhook=mode==='invalid-webhook-url'?'WEBHOOK_URL=https://fixture-sensitive-name:fixture-sensitive-pass@fixture-sensitive-example.invalid/agent\n'
    :mode==='valid-webhook-url'?'WEBHOOK_URL=https://fixture-sensitive-example.invalid/agent?mode=test\n':'';
  const cfg='ADAPTER='+adapter+'\nPORT='+port+'\nRELAY_URL='+configured+'\nALLOWED_USER_IDS=fixture-sensitive-whitelist\n'+webhook;
  if(mode!=='not-configured')writeFileSync(paths.envFile,cfg);
  if(mode==='token-directory')mkdirSync(paths.tokenFile);
  else if(!missingToken)writeFileSync(paths.tokenFile,emptyToken?'':token);
  if(mode==='inventory'){
    mkdirSync(paths.stateDir,{recursive:true});
    writeFileSync(join(paths.stateDir,'session.json'),'fixture-sensitive-session-content');
    writeFileSync(paths.sessionAlertFile,'fixture-sensitive-alert-content');
    mkdirSync(join(root,'local-state'),{recursive:true});
    writeFileSync(join(root,'.bridge.env'),'fixture-sensitive-legacy-config');
  }
  if(mode==='conflicts'){
    for(const [name,endpoint] of [['offline-alt','http://localhost:'+port],
      ['offline-remote','https://fixture-sensitive-remote.invalid:'+port],['offline-other','http://127.0.0.1:'+(port===8787?8788:8787)]]){
      const other=resolveBindingPaths({repoDir:root,binding:name});
      mkdirSync(other.baseDir,{recursive:true});
      writeFileSync(other.envFile,'ADAPTER=file\nRELAY_URL='+endpoint+'\nALLOWED_USER_IDS=fixture-sensitive-other\n');
    }
  }
  const recovery=paths.bridgeLockFile+'.reclaim';
  const lockStarted=Date.now()-250000;
  const lockContent=lock==='live'?JSON.stringify({pid:process.pid,started_at:lockStarted}):lock==='stale'||lock==='recovering'
    ? JSON.stringify({pid:99999999}): lock==='unknown'?'{"fixture-sensitive-lock":':null;
  if(lockContent!==null)writeFileSync(paths.bridgeLockFile,lockContent);
  if(mode.startsWith('poll-'))writeFileSync(paths.watchdogFile,JSON.stringify({
    bridge_instance:{pid:process.pid,started_at:mode==='poll-foreign'?lockStarted-1:lockStarted},
    last_ok_at:Date.now()-(mode==='poll-stale'?175000:1800),
    first_failure_at:mode==='poll-failing'?Date.now()-650:null,
    last_error:mode==='poll-failing'?'fixture-sensitive-poll-error':null,
  }));
  if(mode.includes('heartbeat-')){
    mkdirSync(paths.runDir,{recursive:true});
    const body=mode.endsWith('-broken')?'{"fixture-sensitive-heartbeat":':
      JSON.stringify({version:1,reported_at_ms:Date.now()-(mode.endsWith('-stale')?90000:1000)});
    writeFileSync(join(paths.runDir,'worker-heartbeat.json'),body);
  }
  if(lock==='recovering')writeFileSync(recovery,'fixture-sensitive-guard');
  const taskIndex=join(paths.runDir,'file-delivery','index.json');
  const taskData=JSON.stringify([{receipt:'F-112233ABCD',state:'unknown',jobToken:'fixture-sensitive-job',
    filePath:'/fixture-sensitive-artifact',text:'fixture-sensitive-task-content'}]);
  const deadData=JSON.stringify([
    {reason:'retry_binding_changed',message:{message_id:941753,text:'fixture-sensitive-dead'}},
    {reason:'fixture-sensitive-raw-detail',message:{context_token:'fixture-sensitive-context'}},
  ]);
  if(seedReport){
    mkdirSync(dirname(taskIndex),{recursive:true});
    writeFileSync(taskIndex,taskData);
    writeFileSync(paths.deadLetterFile,deadData);
  }
  const trace=join(root,'blocked-operation');
  const guard=join(root,'guard.cjs');
  writeFileSync(guard,[
    "const fs=require('node:fs'), cp=require('node:child_process');",
    "const read=fs.readFileSync, open=fs.openSync, realFetch=globalThis.fetch;",
    "const tokenPath=file=>[process.env.FIXTURE_TOKEN_PATH,process.env.FIXTURE_LEGACY_TOKEN_PATH].filter(Boolean).includes(String(file));",
    "function block(reason){ fs.writeFileSync(process.env.FIXTURE_TRACE,reason); throw Error(reason); }",
    "fs.readFileSync=(file,...args)=>{",
    "  const key=String(file);",
    "  if(tokenPath(file)) block('credential-read');",
    "  if(process.env.FIXTURE_INVENTORY==='1' && ['bridge.env','.relay-token','session.json','.session-alert.json'].some(s=>key.endsWith(s))) block('inventory-content-read');",
    "  return read(file,...args);",
    "};",
    "fs.openSync=(file,...args)=>{if(tokenPath(file))block('credential-open');return open(file,...args);};",
    "cp.spawn=()=>block('child-process-spawn');",
    "const kill=process.kill; process.kill=(pid,signal)=>signal===0 && pid>0?kill(pid,signal):block('non-inspection-process-signal');",
    "require('node:module').syncBuiltinESMExports();",
    "globalThis.fetch=(input,opts)=>new URL(input).origin===process.env.FIXTURE_ORIGIN?realFetch(input,opts):block('out-of-scope-request');",
  ].join('\n'));
  const before=readdirSync(paths.baseDir).sort();
  const bindingDirs=readdirSync(join(root,'bindings')).sort();
  const child=spawn(process.execPath,['-r',guard,join(root,'scripts','setup.mjs'),...args],{cwd:root,windowsHide:true,
    env:{...process.env,NODE_OPTIONS:'',RELAY_TOKEN:'',RELAY_URL:'',WORKER_URL:'',WEBHOOK_URL:'',ADAPTER:'',PORT:'',
      FIXTURE_ORIGIN:origin,FIXTURE_TOKEN_PATH:paths.tokenFile,FIXTURE_LEGACY_TOKEN_PATH:legacyToken,FIXTURE_TRACE:trace,FIXTURE_INVENTORY:mode==='inventory'?'1':'0',
      HTTP_PROXY:'',HTTPS_PROXY:'',ALL_PROXY:'',NO_PROXY:'127.0.0.1'},
  });
  const closed=once(child,'close');
  child.stdin.end();
  let stdout='',stderr='';
  child.stdout.setEncoding('utf8').on('data',s=>{stdout+=s;});
  child.stderr.setEncoding('utf8').on('data',s=>{stderr+=s;});
  t.after(async()=>{
    if(child.exitCode===null && child.signalCode===null)child.kill('SIGKILL');
    await closed.catch(()=>{});
    if(server.listening){
      server.closeAllConnections?.();
      await new Promise(resolve=>server.close(resolve));
    }
    assert.equal(dirname(realpathSync(root)),parent);
    rmSync(root,{recursive:true,force:true});
  });
  const result=await Promise.race([closed,delay(5200,null,{ref:false})]);
  assert.notEqual(result,null,'read-only doctor must finish without setup prompts');
  const unchanged=JSON.stringify(before)===JSON.stringify(readdirSync(paths.baseDir).sort())
    && JSON.stringify(bindingDirs)===JSON.stringify(readdirSync(join(root,'bindings')).sort())
    && (!existsSync(paths.envFile) || readFileSync(paths.envFile,'utf8')===cfg)
    && (mode==='token-directory' ? existsSync(paths.tokenFile) && lstatSync(paths.tokenFile).isDirectory() && readdirSync(paths.tokenFile).length===0
      : missingToken ? !existsSync(paths.tokenFile)
        : existsSync(paths.tokenFile) && readFileSync(paths.tokenFile,'utf8')===(emptyToken?'':token))
    && (!legacyToken || readFileSync(legacyToken,'utf8')===token)
    && (lockContent===null?!existsSync(paths.bridgeLockFile):readFileSync(paths.bridgeLockFile,'utf8')===lockContent)
    && (lock==='recovering'?readFileSync(recovery,'utf8')==='fixture-sensitive-guard':!existsSync(recovery))
    && (!seedReport || (readFileSync(taskIndex,'utf8')===taskData && readFileSync(paths.deadLetterFile,'utf8')===deadData));
  return {status:result[0],stdout,stderr,requests,unchanged,port,
    blocked:existsSync(trace)?readFileSync(trace,'utf8'):null};
}

function safe(result){
  assert.equal(result.blocked,null);
  assert.equal(result.unchanged,true);
  assert.doesNotMatch(result.stdout+result.stderr,/fixture-sensitive-|(?:http|https):\/\//);
  return JSON.parse(result.stdout);
}

test('doctor CLI reports healthy, signed-out and unreachable relays without exposing private fields', {timeout:12000}, async t=>{
  for(const [mode,status,relay,login,next] of [
    ['ready',0,'online','logged_in','ready_for_agent_test'],
    ['logged-out',1,'online','logged_out','login_manually'],
    ['offline',1,'relay_connection_refused','not_checked','check_local_relay'],
  ]){
    const r=await doctor(t,mode);
    assert.equal(r.status,status,r.stderr);
    const d=safe(r);
    assert.equal(d.relay,relay);
    assert.equal(d.login,login);
    assert.equal(d.next_step,next);
    assert.deepEqual(r.requests,mode==='offline'?[]:[{path:'/health',method:'GET',auth:null}]);
  }
});

test('doctor CLI does not probe remote relays or follow redirects from a local listener', {timeout:12000}, async t=>{
  const remote=await doctor(t,'remote');
  assert.equal(remote.status,1);
  assert.equal(safe(remote).relay,'relay_not_probed');
  assert.deepEqual(remote.requests,[]);
  const redirect=await doctor(t,'redirect');
  assert.equal(redirect.status,1);
  assert.equal(safe(redirect).relay,'relay_http_302');
  assert.deepEqual(redirect.requests,[{path:'/health',method:'GET',auth:null}]);
});

test('doctor CLI identifies missing setup and token without creating or reading either', {timeout:12000}, async t=>{
  const missing=await doctor(t,'not-configured');
  assert.equal(missing.status,1);
  assert.equal(safe(missing).next_step,'check_bridge_configuration');
  const noToken=await doctor(t,'missing-token');
  assert.equal(noToken.status,1);
  const report=safe(noToken);
  assert.equal(report.token,'missing');
  assert.equal(report.next_step,'check_relay_token');
});

test('doctor does not label rejected runtime endpoint formats usable',{timeout:9500},async t=>{
  const badRelay=await doctor(t,'invalid-relay-fragment');
  assert.equal(badRelay.status,1,badRelay.stderr);
  assert.equal(safe(badRelay).configuration,'invalid_relay_url');
  assert.deepEqual(badRelay.requests,[]);
  const badWebhook=await doctor(t,'invalid-webhook-url');
  assert.equal(badWebhook.status,1,badWebhook.stderr);
  assert.equal(safe(badWebhook).configuration,'invalid_webhook_url');
  assert.deepEqual(badWebhook.requests,[{path:'/health',method:'GET',auth:null}]);
  const valid=await doctor(t,'valid-webhook-url');
  assert.equal(valid.status,0,valid.stderr);
  assert.equal(safe(valid).configuration,'configured');
  assert.deepEqual(valid.requests,[{path:'/health',method:'GET',auth:null}]);
});

test('doctor mirrors only the compatible in-repo legacy credential metadata order',{timeout:9500},async t=>{
  for(const [mode,binding,expected] of [
    ['root-token-default','default','present'],['root-token-blocked','default','unverified'],
    ['root-token-mcp','default','missing'],['root-token-named','offline-doctor','missing'],
  ]){
    const result=await doctor(t,mode,['doctor','--binding',binding]);
    const report=safe(result);
    assert.equal(report.token,expected,mode);
    assert.equal(result.status,expected==='present'?0:1,mode);
    assert.deepEqual(result.requests,[{path:'/health',method:'GET',auth:null}]);
  }
});

test('doctor CLI rejects unusable token metadata without reading credentials', {timeout:12000}, async t=>{
  for(const mode of ['empty-token','token-directory']){
    const result=await doctor(t,mode);
    assert.equal(result.status,1,result.stdout+result.stderr);
    const report=safe(result);
    assert.equal(report.token,'unverified');
    assert.equal(report.next_step,'check_relay_token');
    assert.deepEqual(result.requests,[{path:'/health',method:'GET',auth:null}]);
  }
});

test('setup CLI rejects mistyped commands and mutation options before touching state', {timeout:15000}, async t=>{
  for(const [args,error] of [
    [['healt','--binding','offline-doctor'],/Unknown setup command/],
    [['--hepl'],/Invalid setup arguments/],
    [['setup','--port','oops'],/Invalid setup arguments/],
    [['setup','stray'],/Invalid setup arguments/],
    [['login','--binidng','offline-doctor'],/Invalid login arguments/],
    [['approve','offline-user','--binidng','offline-doctor'],/Invalid approve arguments/],
    [['approve','offline-user','another-user'],/Invalid approve arguments/],
  ]){
    const r=await doctor(t,'ready',args);
    assert.equal(r.status,1,r.stdout+r.stderr);
    assert.match(r.stderr,error);
    assert.equal(r.blocked,null);
    assert.equal(r.unchanged,true);
    assert.deepEqual(r.requests,[]);
  }
});

test('setup CLI help is a read-only route and lists the supported commands', {timeout:15000}, async t=>{
  for(const args of [['--help'],['help'],['-h'],['login','--help']]){
    const r=await doctor(t,'ready',args);
    assert.equal(r.status,0,r.stderr);
    assert.match(r.stdout,/Usage:/);
    assert.match(r.stdout,/doctor/);
    assert.match(r.stdout,/--binding/);
    assert.equal(r.blocked,null);
    assert.equal(r.unchanged,true);
    assert.deepEqual(r.requests,[]);
  }
});

test('doctor can require local bridge evidence without starting a process or touching its lock', {timeout:14000}, async t=>{
  const args=['doctor','--binding','offline-doctor','--require-bridge'];
  for(const [state,status,lock,next] of [
    ['missing',1,'missing','start_bridge'],
    ['stale',1,'stale','start_bridge'],
    ['unknown',1,'unverified','check_bridge_lock'],
    ['recovering',1,'recovery_pending','check_bridge_lock'],
    ['live',0,'pid_present','ready_for_agent_test'],
  ]){
    const r=await doctor(t,'ready',args,state);
    assert.equal(r.status,status,r.stdout+r.stderr);
    const d=safe(r);
    assert.equal(d.bridge_lock,lock);
    assert.equal(d.next_step,next);
    assert.deepEqual(r.requests,[{path:'/health',method:'GET',auth:null}]);
    assert.equal(Object.hasOwn(d,'pid'),false);
  }
  const mcp=await doctor(t,'mcp',args,'live');
  assert.equal(mcp.status,1);
  assert.equal(safe(mcp).next_step,'check_mcp_client');
});

test('doctor hides lock data by default and rejects invalid local readiness options', {timeout:10000}, async t=>{
  const ordinary=await doctor(t,'ready',undefined,'unknown');
  assert.equal(ordinary.status,0);
  assert.equal(safe(ordinary).bridge_lock,'unverified');
  const invalid=await doctor(t,'ready',['doctor','--binding','offline-doctor','--require-bridge','yes']);
  assert.equal(invalid.status,1);
  assert.match(invalid.stderr,/Invalid doctor arguments/);
  assert.deepEqual(invalid.requests,[]);
  assert.equal(invalid.unchanged,true);
});

test('doctor --share creates only a redacted support summary with aggregate local queue evidence', {timeout:10000},async t=>{
  const args=['doctor','--binding','offline-doctor','--share','--require-bridge'];
  const r=await doctor(t,'ready',args,'live',true);
  assert.equal(r.status,0,r.stderr);
  const d=safe(r);
  assert.equal(d.report_version,1);
  assert.equal(d.runtime.node,process.versions.node);
  assert.equal(d.checks.bridge_lock,'pid_present');
  assert.equal(d.checks.next_step,'ready_for_agent_test');
  assert.deepEqual(d.queues.file_tasks,{source:'local_journal',total:1,counts:{unknown:1}});
  assert.deepEqual(d.queues.dead_letters,{source:'local_journal',total:2,counts:{retry_binding_changed:1,unclassified:1}});
  assert.doesNotMatch(r.stdout+r.stderr,/offline-doctor|F-112233ABCD|941753|jobToken|context_token|filePath/);
  assert.deepEqual(r.requests,[{path:'/health',method:'GET',auth:null}]);
});

test('a support report still does not contact remote relays or read a credential', {timeout:10000},async t=>{
  const remote=await doctor(t,'remote',['doctor','--binding','offline-doctor','--share']);
  assert.equal(remote.status,1);
  const d=safe(remote);
  assert.equal(d.checks.relay,'relay_not_probed');
  assert.deepEqual(d.queues.dead_letters,{source:'not_created',total:0,counts:{}});
  assert.deepEqual(remote.requests,[]);
  const invalid=await doctor(t,'ready',['doctor','--binding','offline-doctor','--share','raw']);
  assert.equal(invalid.status,1);
  assert.match(invalid.stderr,/Invalid doctor arguments/);
  assert.deepEqual(invalid.requests,[]);
});

test('bindings share inventory exposes only file-presence counts and reads no configuration or session content', {timeout:9500},async t=>{
  const r=await doctor(t,'inventory',['bindings','--share']);
  assert.equal(r.status,0,r.stderr);
  assert.deepEqual(safe(r),{ok:true,binding_count:2,legacy_layout_count:1,config_file_count:2,
    relay_token_file_count:1,saved_session_count:1,session_alert_file_count:1});
  assert.doesNotMatch(r.stdout+r.stderr,/offline-doctor|127\.0\.0\.1|state_dir|fixture-sensitive/);
  assert.deepEqual(r.requests,[]);
  const incompatible=await doctor(t,'inventory',['bindings','--share','--binding','offline-doctor']);
  assert.equal(incompatible.status,1);
  assert.match(incompatible.stderr,/bindings.*--share/);
  assert.equal(incompatible.blocked,null);
});

test('bindings conflicts reports matching local relay ports, never counting a remote endpoint on the same port', {timeout:10000},async t=>{
  const flagged=await doctor(t,'conflicts',['bindings','--conflicts']);
  assert.equal(flagged.status,1,flagged.stdout+flagged.stderr);
  assert.deepEqual(safe(flagged),{ok:false,conflicts:[{port:flagged.port,bindings:['offline-alt','offline-doctor']}]});
  assert.deepEqual(flagged.requests,[]);
  assert.doesNotMatch(flagged.stdout,/offline-other|offline-remote|state_dir/);
  const quiet=await doctor(t,'ready',['bindings','--conflicts']);
  assert.equal(quiet.status,0,quiet.stderr);
  assert.deepEqual(safe(quiet),{ok:true,conflicts:[]});
  assert.deepEqual(quiet.requests,[]);
  const bad=await doctor(t,'ready',['bindings','--conflicts','--share']);
  assert.equal(bad.status,1);
  assert.match(bad.stderr,/bindings.*--share.*--conflicts/);
  assert.deepEqual(bad.requests,[]);
});

test('doctor opt-in verifies the running local relay code rather than trusting a version label', {timeout:12000}, async t=>{
  const parent=realpathSync(tmpdir());
  const root=mkdtempSync(join(parent,'wechat-doctor-relay-build-'));
  const repo=fileURLToPath(new URL('..',import.meta.url));
  let relay, closed;
  t.after(async()=>{
    if(relay && relay.exitCode===null && relay.signalCode===null)relay.kill();
    await closed?.catch(()=>{});
    assert.equal(dirname(realpathSync(root)),parent);
    rmSync(root,{recursive:true,force:true,maxRetries:10,retryDelay:30});
  });
  for(const p of ['src','scripts','adapters','package.json']) cpSync(join(repo,p),join(root,p),{recursive:true,filter:x=>!x.endsWith('worker.js')});
  const channel=createServer();
  channel.listen(0,'127.0.0.1');
  await once(channel,'listening');
  const port=channel.address().port;
  await new Promise(resolve=>channel.close(resolve));
  const origin='http://127.0.0.1:'+port;
  const paths=resolveBindingPaths({repoDir:root,binding:'offline-build'});
  mkdirSync(paths.stateDir,{recursive:true});
  const session=JSON.stringify({bot_token:'fixture-sensitive-session',ilink_bot_id:'fixture-bot',ilink_user_id:'fixture-owner'});
  const sessionFile=join(paths.stateDir,'session.json');
  writeFileSync(sessionFile,session);
  writeFileSync(paths.envFile,'ADAPTER=file\nPORT='+port+'\n');
  const env={...process.env,NODE_OPTIONS:'',BINDING:'offline-build',RELAY_TOKEN:'fixture-sensitive-key',RELAY_STATE_DIR:paths.stateDir,
    RELAY_URL:origin,WORKER_URL:'',ADAPTER:'file',PORT:String(port),FIXTURE_ORIGIN:origin,
    HTTP_PROXY:'',HTTPS_PROXY:'',ALL_PROXY:'',NO_PROXY:'127.0.0.1'};
  const guard=join(root,'guard.cjs');
  writeFileSync(guard,[
    'const allowed=process.env.FIXTURE_ORIGIN,fetchReal=globalThis.fetch;',
    'globalThis.fetch=(url,opts)=>{if(new URL(url).origin!==allowed)throw Error("non-loopback request");return fetchReal(url,opts);};',
  ].join('\n'));
  relay=spawn(process.execPath,['-r',guard,join(root,'src','local-relay.mjs')],{cwd:root,windowsHide:true,env,stdio:['ignore','pipe','pipe']});
  closed=once(relay,'close');
  closed.catch(()=>{});
  let relayError='';
  relay.stderr.setEncoding('utf8').on('data',s=>{relayError+=s;});
  relay.stdout.resume();
  let health;
  for(let i=0;i<70 && relay.exitCode===null;i++){
    try{health=await (await fetch(origin+'/health',{signal:AbortSignal.timeout(250)})).json();break;}catch{}
    await delay(35);
  }
  assert.ok(health?.logged_in,relayError);
  const run=(...flags)=>spawnSync(process.execPath,['-r',guard,join(root,'scripts','setup.mjs'),'doctor','--binding','offline-build','--verify-relay-build',...flags],
    {cwd:root,windowsHide:true,env,encoding:'utf8',timeout:3000});
  const matched=run();
  assert.equal(matched.status,0,matched.stdout+matched.stderr);
  assert.equal(JSON.parse(matched.stdout).relay_build,'matches');
  const mod=join(root,'src','relay-core.mjs');
  const source=readFileSync(mod,'utf8');
  writeFileSync(mod,source.replace(/\r?\n/g,'\r\n'));
  assert.equal(JSON.parse(run().stdout).relay_build,'matches','checkout line endings do not change the fingerprint');
  writeFileSync(mod,source+'\n// harmless fixture change, same declared version\n');
  const old=run('--share');
  assert.equal(old.status,1,old.stdout+old.stderr);
  const report=JSON.parse(old.stdout);
  assert.equal(report.checks.relay_build,'different');
  assert.equal(report.checks.next_step,'check_running_relay_copy');
  assert.doesNotMatch(matched.stdout+old.stdout+relayError,/fixture-sensitive-|[a-f0-9]{64}/);
  assert.equal(readFileSync(sessionFile,'utf8'),session);
});

test('doctor opt-in reports old relay without fingerprints without exposing its response', {timeout:10000}, async t=>{
  const r=await doctor(t,'ready',['doctor','--binding','offline-doctor','--verify-relay-build','--share']);
  assert.equal(r.status,1);
  const d=safe(r);
  assert.equal(d.checks.relay_build,'not_reported');
  assert.equal(d.checks.next_step,'check_relay_build_support');
  assert.deepEqual(r.requests,[{path:'/health',method:'GET',auth:null}]);
});

test('doctor distinguishes this bridge process polling from an old, stale or failing record without leaking it', {timeout:16000},async t=>{
  const args=['doctor','--binding','offline-doctor','--require-bridge-poll','--share'];
  const fresh=await doctor(t,'poll-recent',args,'live');
  assert.equal(fresh.status,0,fresh.stderr || fresh.stdout);
  const recent=safe(fresh).checks;
  assert.equal(recent.bridge_poll.state,'recent');
  assert.ok(recent.bridge_poll.last_success_age_ms>=1000 && recent.bridge_poll.last_success_age_ms<10000);
  assert.equal(recent.next_step,'ready_for_agent_test');
  for(const [mode, expected] of [['poll-stale','stale'],['poll-foreign','not_observed'],['poll-failing','failing']]){
    const r=await doctor(t,mode,args,'live');
    assert.equal(r.status,1,r.stderr || r.stdout);
    const checks=safe(r).checks;
    assert.equal(checks.bridge_poll.state,expected);
    assert.equal(checks.next_step,'check_bridge_poll');
    assert.doesNotMatch(r.stdout+r.stderr,/fixture-sensitive-poll-error|bridge_instance|started_at|last_error/);
  }
});

test('doctor can require a fresh cooperating File Agent heartbeat without claiming the model is online', {timeout:17000},async t=>{
  const args=['doctor','--binding','offline-doctor','--require-bridge-poll','--require-worker-heartbeat','--share'];
  const recent=await doctor(t,'poll-recent-heartbeat-good',args,'live');
  assert.equal(recent.status,0,recent.stderr+recent.stdout);
  const checks=safe(recent).checks;
  assert.equal(checks.bridge_poll.state,'recent');
  assert.equal(checks.worker_heartbeat.state,'fresh');
  assert.ok(checks.worker_heartbeat.age_ms>=1000&&checks.worker_heartbeat.age_ms<10000);
  assert.equal(checks.next_step,'ready_for_agent_test');
  assert.deepEqual(recent.requests,[{path:'/health',method:'GET',auth:null}]);
  for(const [mode,state] of [['poll-recent','not_reported'],['poll-recent-heartbeat-stale','stale'],['poll-recent-heartbeat-broken','unverified']]){
    const report=await doctor(t,mode,args,'live');
    assert.equal(report.status,1,report.stderr+report.stdout);
    const row=safe(report).checks;
    assert.equal(row.worker_heartbeat.state,state);
    assert.equal(row.next_step,'check_file_worker_heartbeat');
    assert.doesNotMatch(report.stdout+report.stderr,/fixture-sensitive|reported_at_ms|worker-heartbeat\.json/);
  }
  const mcp=await doctor(t,'mcp',args.filter(flag=>flag!=='--require-bridge-poll'));
  assert.equal(mcp.status,1,mcp.stderr+mcp.stdout);
  assert.equal(safe(mcp).checks.worker_heartbeat.state,'not_applicable');
  assert.equal(safe(mcp).checks.next_step,'check_file_worker_adapter');
});
