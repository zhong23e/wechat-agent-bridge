import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { resolveBindingPaths } from '../src/bindings.mjs';

async function runWizard(t, mode) {
  const parent=realpathSync(tmpdir());
  const dir=mkdtempSync(join(parent,'wechat-bridge-ready-wizard-'));
  const paths=resolveBindingPaths({repoDir:dir,binding:'offline-bridge-wizard'});
  const repo=fileURLToPath(new URL('..',import.meta.url));
  for(const source of ['src','scripts','adapters','package.json']) cpSync(join(repo,source),join(dir,source),
    {recursive:true,filter:p=>!p.endsWith('worker.js')});
  const bridgePidFile=join(paths.runDir,'bridge.pid');
  const childStarted=join(dir,'offline-child-started');
  const existingLock=JSON.stringify({pid:process.pid,started_at:Date.now()});
  if(mode==='existing'){
    mkdirSync(paths.runDir,{recursive:true});
    writeFileSync(paths.bridgeLockFile,existingLock);
    writeFileSync(bridgePidFile,String(process.pid)+'\n');
  }
  let polls=0, heldStartupReads=0;
  const relay=createServer((req,res)=>{
    req.resume();
    const path=new URL(req.url,'http://fixture.invalid').pathname;
    if(mode==='slow-inbox' && req.url==='/inbox?mode=retained&scope=maintenance'){
      heldStartupReads++;
      res.writeHead(200,{'content-type':'application/json'});
      res.write('{"ok":');
      return;
    }
    let body={ok:true};
    if(path==='/whoami'||path==='/health') body={ok:true,logged_in:true,owner_user_id:'offline-owner',bot_tail:'test'};
    else if(path==='/poll') {polls++;body={ok:true,received:0,inbox_size:0};}
    else if(path==='/inbox') body={ok:true,messages:[]};
    else {res.statusCode=404;body={ok:false};}
    res.setHeader('content-type','application/json');
    res.end(JSON.stringify(body));
  });
  relay.listen(0,'127.0.0.1');
  await once(relay,'listening');
  const port=relay.address().port;
  const guard=join(dir,'launch-fixture.cjs');
  writeFileSync(guard,[
    "const fs=require('node:fs');",
    "const entry=require('node:path').basename(process.argv[1]||'');",
    "const realFetch=globalThis.fetch;",
    "const actualTimeout=globalThis.setTimeout;",
    "globalThis.fetch = (url, options) => {",
    "  if (new URL(url).origin !== process.env.FIXTURE_ORIGIN) throw new Error('unexpected network in fixture');",
    "  return realFetch(url, options);",
    "};",
    "if (entry==='setup.mjs' && ['no-ready','slow-inbox'].includes(process.env.FIXTURE_MODE)) {",
    "  globalThis.setTimeout=(callback,ms,...args)=>actualTimeout(callback,ms===5000?(process.env.FIXTURE_MODE==='no-ready'?350:1200):ms,...args);",
    "}",
    "if (entry==='bridge.mjs') {",
    "  const stamp=process.env.FIXTURE_STARTED+'.partial';",
    "  fs.writeFileSync(stamp,String(process.pid),{flag:'wx'});",
    "  fs.renameSync(stamp,process.env.FIXTURE_STARTED);",
    "  if (process.env.FIXTURE_MODE==='no-ready' && typeof process.send === 'function') process.send=()=>true;",
    "  actualTimeout(()=>process.exit(0),2800).unref();",
    "}",
  ].join('\n'));
  const origin='http://127.0.0.1:'+port;
  const child=spawn(process.execPath,[join(dir,'scripts','setup.mjs'),'setup','--binding','offline-bridge-wizard','--port',String(port)],{
    cwd:dir,windowsHide:true,
    env:{...process.env,NODE_OPTIONS:'--require "'+guard.replaceAll(String.fromCharCode(92),'/')+'"',FIXTURE_ORIGIN:origin,FIXTURE_MODE:mode,
      FIXTURE_STARTED:childStarted,RELAY_TOKEN:'',
      HTTP_PROXY:'',HTTPS_PROXY:'',ALL_PROXY:'',NO_PROXY:'127.0.0.1',POLL_NIGHT_SLEEP_MS:'0',POLL_MS:'20'},
  });
  const closed=once(child,'close');
  t.after(async()=>{
    try {
      if(child.exitCode===null && child.signalCode===null) child.kill('SIGKILL');
      await closed.catch(()=>{});
      if(existsSync(childStarted)){
        const pid=Number(readFileSync(childStarted,'utf8'));
        assert.ok(Number.isInteger(pid) && pid>0,'fixture child PID marker');
        const alive=()=>{
          try { process.kill(pid,0); return true; }
          catch(error) { if(error.code==='ESRCH') return false; throw error; }
        };
        const deadline=Date.now()+5500;
        while(alive() && Date.now()<deadline) await delay(25);
        assert.equal(alive(),false,'fixture bridge must actually exit before its directory is removed');
      }
    } finally {
      // A fixture assertion must not strand its loopback server and hang the suite.
      relay.closeAllConnections?.();
      await new Promise(resolve=>relay.close(resolve));
    }
    assert.equal(dirname(realpathSync(dir)),parent);
    rmSync(dir,{recursive:true,force:true,maxRetries:12,retryDelay:40});
  });
  let stdout='',stderr='', index=0, offset=0;
  const answers=[
    ['保留当前登录态','y\n'],['如需放行其他微信 ID','\n'],['请选择','1\n'],['立即在后台启动通用桥','y\n'],
  ];
  child.stdout.setEncoding('utf8').on('data',s=>{
    stdout+=s;
    while(index<answers.length){
      const [match,response]=answers[index];
      const location=stdout.indexOf(match,offset);
      if(location===-1) break;
      offset=location+match.length;
      index++;
      child.stdin.write(response);
    }
  });
  child.stderr.setEncoding('utf8').on('data',s=>{stderr+=s;});
  const result=await Promise.race([closed,delay(7500,null,{ref:false})]);
  // Prior wizard exited before its bridge child could even import the project.
  const startDeadline=Date.now()+1500;
  while(!existsSync(childStarted) && Date.now()<startDeadline) await delay(15);
  const recordedPid=existsSync(bridgePidFile)?readFileSync(bridgePidFile,'utf8').trim():null;
  if(mode==='ready' && result?.[0]===0){
    const pollDeadline=Date.now()+1600;
    while((!polls || !existsSync(paths.watchdogFile)) && Date.now()<pollDeadline) await delay(15);
  }
  if(mode==='slow-inbox' && result?.[0]===0){
    const deadline=Date.now()+1250;
    while(!heldStartupReads && Date.now()<deadline)await delay(15);
  }
  return {result,stdout,stderr,recordedPid,existingLock,polls,heldStartupReads,
    watchdog:existsSync(paths.watchdogFile)?JSON.parse(readFileSync(paths.watchdogFile,'utf8')):null,
    childPid:existsSync(childStarted)?readFileSync(childStarted,'utf8'):null,
    lock:existsSync(paths.bridgeLockFile)?readFileSync(paths.bridgeLockFile,'utf8'):null};
}

test('setup CLI keeps the existing bridge PID and reports that its own child did not start', {timeout:12000}, async t=>{
  const result=await runWizard(t,'existing');
  assert.equal(result.result?.[0],1,result.stdout+result.stderr);
  assert.match(result.stderr,/bridge_child_exited/);
  assert.doesNotMatch(result.stdout,/通用桥已启动/);
  assert.equal(result.recordedPid,String(process.pid));
  assert.equal(result.lock,result.existingLock);
  assert.equal(result.polls,0);
});

test('setup CLI records the PID of its genuinely initialized bridge and the bridge polls', {timeout:12000}, async t=>{
  const result=await runWizard(t,'ready');
  assert.equal(result.result?.[0],0,result.stdout+result.stderr);
  assert.match(result.stdout,/通用桥已启动/);
  assert.ok(result.childPid);
  assert.equal(result.recordedPid,result.childPid);
  assert.ok(result.polls>=1);
  const lock=JSON.parse(result.lock);
  assert.deepEqual(result.watchdog.bridge_instance,{pid:lock.pid,started_at:lock.started_at});
  assert.ok(result.watchdog.last_ok_at>=lock.started_at);
});

test('setup CLI never records a child PID when readiness is not confirmed before its deadline', {timeout:12000}, async t=>{
  const result=await runWizard(t,'no-ready');
  assert.equal(result.result?.[0],1,result.stdout+result.stderr);
  assert.match(result.stderr,/bridge_start_timeout/);
  assert.doesNotMatch(result.stdout,/通用桥已启动/);
  assert.equal(result.recordedPid,null);
});

test('setup records a locally initialized bridge while its first inbox response is still pending', {timeout:12000}, async t=>{
  const result=await runWizard(t,'slow-inbox');
  assert.equal(result.result?.[0],0,result.stdout+result.stderr);
  assert.equal(result.recordedPid,result.childPid);
  assert.ok(result.childPid);
  assert.equal(result.heldStartupReads,1);
  assert.equal(result.polls,0,'the local readiness acknowledgement is not a successful relay poll');
  assert.doesNotMatch(result.stderr,/bridge_start_timeout/);
});
