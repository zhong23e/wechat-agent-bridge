import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn,spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { cpSync,existsSync,mkdirSync,mkdtempSync,readFileSync,realpathSync,rmSync,writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname,join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolveBindingPaths } from '../src/bindings.mjs';

const historyBasenames=text=>text.trim().split('\n').filter(Boolean).map(line=>line.split('\t').at(-1));

function fixture(t,options={}) {
  const parent=realpathSync(tmpdir());
  const root=mkdtempSync(join(parent,'wechat-watch-binding-'));
  t.after(()=>{
    assert.equal(dirname(realpathSync(root)),parent);
    rmSync(root,{recursive:true,force:true,maxRetries:10,retryDelay:30});
  });
  const repo=fileURLToPath(new URL('..',import.meta.url));
  for(const part of ['src','scripts','adapters'])cpSync(join(repo,part),join(root,part),{recursive:true,filter:p=>!p.endsWith('worker.js')});
  if(options.legacy)mkdirSync(join(root,'local-state'));
  const binding=resolveBindingPaths({repoDir:root,binding:options.legacy?'default':'fixture-agent'});
  const seed=(dir,name,text)=>{
    mkdirSync(join(dir,'inbox'),{recursive:true});
    writeFileSync(join(dir,'inbox',name),JSON.stringify({text}));
  };
  const selected=options.custom?join(root,'own-inbox'):binding.fileBridgeDir;
  if(options.empty)mkdirSync(join(selected,'inbox'),{recursive:true});
  else seed(selected,'42-owner.json','offline selected task');
  if(!options.legacy)seed(join(root,'bindings','default','file-bridge'),'1-owner.json','offline wrong binding');
  if(options.custom && !options.fromEnv){
    mkdirSync(binding.baseDir,{recursive:true});
    writeFileSync(binding.envFile,'FILE_BRIDGE_DIR=./own-inbox\n');
  }
  const guard=join(root,'guard.cjs');
  const scanMarker=join(root,'scanned-fixture');
  const hookMarker=join(root,'hook-env-fixture');
  const protectedName=options.protectedName?join(selected,'inbox',options.protectedName):'';
  const readMarker=join(root,'read-protected-fixture');
  writeFileSync(guard,[
    "const fs=require('node:fs'); const original=fs.readdirSync, open=fs.openSync, read=fs.readFileSync;",
    "if(process.env.FIXTURE_NO_NATIVE==='1')fs.watch=()=>{throw Object.assign(Error('offline injected watch unavailable'),{code:'EPERM'});};",
    "const intercept=(path)=>{",
    "  if(String(path)!==process.env.FIXTURE_PROTECTED || fs.existsSync(process.env.FIXTURE_READ_MARKER)) return;",
    "  fs.writeFileSync(process.env.FIXTURE_READ_MARKER,'attempted');",
    "  if(process.env.FIXTURE_GROW==='1')fs.writeFileSync(path,JSON.stringify({text:'x'.repeat(2*1024*1024)}));",
    "};",
    "fs.readFileSync=(file,...args)=>{intercept(file);return read(file,...args);};",
    "fs.openSync=(file,...args)=>{intercept(file);return open(file,...args);};",
    "fs.readdirSync = function(path,...args){",
    "  if(String(path)===process.env.FIXTURE_INBOX && !fs.existsSync(process.env.FIXTURE_SCANNED)) fs.writeFileSync(process.env.FIXTURE_SCANNED,'1');",
    "  return original.call(this,path,...args);",
    "};",
    ...(options.nativeExec?[]:[
    "const cp=require('node:child_process');",
    "cp.exec=function(command,{env},callback){",
    "  const wait=Number(process.env.FIXTURE_HOOK_DELAY);",
    "  if(wait>0){const files=env.WECHAT_INBOX_FILES;const log=phase=>fs.appendFileSync(process.env.FIXTURE_HOOK,JSON.stringify({phase,files})+'\\n');log('start');setTimeout(()=>{log('finish');callback();},wait);return {};}",
    "  fs.writeFileSync(process.env.FIXTURE_HOOK,JSON.stringify({command,file:env.WECHAT_INBOX_FILE,hasText:Object.hasOwn(env,'WECHAT_MESSAGE_TEXT'),text:env.WECHAT_MESSAGE_TEXT,files:env.WECHAT_INBOX_FILES,...(env.WECHAT_WAKE_TIMINGS_MS||env.wechat_wake_timings_ms?{timings:JSON.parse(env.WECHAT_WAKE_TIMINGS_MS||env.wechat_wake_timings_ms)}:{})}));",
    "  callback();return {};",
    "};",
    ]),
    "require('node:module').syncBuiltinESMExports();",
    "globalThis.fetch=()=>{throw Error('offline fixture cannot reach network');};",
  ].join('\n'));
  const base=['-r',guard,join(root,'scripts','watch-inbox.mjs'),'--once','--interval-ms','100'];
  const config={cwd:root,windowsHide:true,
    env:{...process.env,NODE_OPTIONS:'',BINDING:options.legacy?'default':'fixture-agent',
      FILE_BRIDGE_DIR:options.fromEnv?selected:'',FIXTURE_INBOX:join(selected,'inbox'),FIXTURE_SCANNED:scanMarker,
      FIXTURE_HOOK:hookMarker,FIXTURE_PROTECTED:protectedName,FIXTURE_READ_MARKER:readMarker,FIXTURE_GROW:options.grow?'1':'0',
      ...(options.staleHookMetadata ? {wechat_message_text:'fixture-private-stale-text',wechat_inbox_file:'fixture-private-wrong-file',
        wechat_inbox_files:'["fixture-private-batch"]'} : {WECHAT_MESSAGE_TEXT:'fixture-inherited-body'}),
      wechat_wake_timings_ms:'[]',FIXTURE_HOOK_DELAY:String(options.hookDelay||0),
      RELAY_TOKEN:'fixture-private-relay',DEEPSEEK_API_KEY:'fixture-private-model',WEBHOOK_SECRET:'fixture-private-hook',
      FIXTURE_NO_NATIVE:options.noNative?'1':'0'}};
  const run=(...args)=>spawnSync(process.execPath,[...base,...args],{...config,encoding:'utf8',timeout:2300});
  const start=()=>spawn(process.execPath,base,{...config,timeout:6500});
  const continuous=(...args)=>spawn(process.execPath,[...base.filter(flag=>flag!=='--once'),...args],config);
  return {root,binding,selected,run,start,continuous,scanMarker,hookMarker,readMarker};
}

test('real watcher uses the configured binding and custom directory rather than another inbox', t=>{
  for(const fromEnv of [false,true]){
    const f=fixture(t,{custom:true,fromEnv});
    const result=f.run();
    assert.equal(result.status,0,result.stderr);
    assert.deepEqual(JSON.parse(result.stdout),{event:'wechat_message',file:'42-owner.json',text:'offline selected task'});
    assert.equal(readFileSync(join(f.selected,'.watch-inbox.seen'),'utf8'),'42-owner.json\n');
    assert.equal(existsSync(join(f.root,'bindings','default','file-bridge','.watch-inbox.seen')),false);
  }
});

test('real watcher uses the existing legacy single-binding inbox', t=>{
  const f=fixture(t,{legacy:true});
  const result=f.run();
  assert.equal(result.status,0,result.stderr);
  assert.equal(JSON.parse(result.stdout).file,'42-owner.json');
  assert.equal(existsSync(join(f.selected,'.watch-inbox.seen')),true);
});

test('watcher rejects an invalid binding or option before looking for a task', t=>{
  const f=fixture(t,{custom:true});
  for(const flag of [['--binding','bad binding'],['--bindng','fixture-agent']]){
    const result=f.run(...flag);
    assert.equal(result.status,1);
    assert.match(result.stderr,/watch-inbox:/);
    assert.equal(result.stdout,'');
  }
  assert.equal(existsSync(join(f.selected,'.watch-inbox.seen')),false);
});

test('real watcher does not consume a request until its JSON is complete', {timeout:10000}, async t=>{
  const f=fixture(t,{custom:true});
  const input=join(f.selected,'inbox','42-owner.json');
  const seen=join(f.selected,'.watch-inbox.seen');
  writeFileSync(input,'{"text":');
  const child=f.start();
  const closed=once(child,'close');
  let stdout='',stderr='';
  child.stdout.setEncoding('utf8').on('data',chunk=>{stdout+=chunk;});
  child.stderr.setEncoding('utf8').on('data',chunk=>{stderr+=chunk;});
  try {
    const scanDeadline=Date.now()+4000;
    while(!existsSync(f.scanMarker) && child.exitCode===null && Date.now()<scanDeadline)await delay(15);
    assert.ok(existsSync(f.scanMarker),'watcher fixture never reached the selected inbox');
    await delay(80);
    assert.equal(stdout,'','an incomplete task must not wake the Agent');
    assert.equal(existsSync(seen),false);
    writeFileSync(input,JSON.stringify({text:'offline completed after half-write'}));
    const result=await Promise.race([closed,delay(4300,null,{ref:false})]);
    assert.equal(result?.[0],0,stderr);
    assert.deepEqual(JSON.parse(stdout),{
      event:'wechat_message',file:'42-owner.json',text:'offline completed after half-write',
    });
    assert.equal(readFileSync(seen,'utf8'),'42-owner.json\n');
  } finally {
    if(child.exitCode===null && child.signalCode===null)child.kill();
    await closed.catch(()=>{});
  }
});

test('an older malformed task does not block later complete records in the same inbox', t=>{
  const f=fixture(t,{custom:true});
  writeFileSync(join(f.selected,'inbox','00-bad.json'),'["not a task"]');
  const result=f.run();
  assert.equal(result.status,0,result.stderr);
  assert.equal(JSON.parse(result.stdout).file,'42-owner.json');
  assert.equal(readFileSync(join(f.selected,'.watch-inbox.seen'),'utf8'),'42-owner.json\n');
});

test('watcher metadata-only notification does not copy chat text into stdout', t=>{
  const f=fixture(t,{custom:true});
  const result=f.run('--metadata-only');
  assert.equal(result.status,0,result.stderr);
  assert.deepEqual(JSON.parse(result.stdout),{event:'wechat_message',file:'42-owner.json'});
  assert.doesNotMatch(result.stdout+result.stderr,/offline selected task|fixture-inherited-body/);
});

test('metadata-only watcher hook receives file name but no message-text environment field', t=>{
  for(const metadata of [false,true]){
    const f=fixture(t,{custom:true});
    const result=f.run('--exec','fixture hook marker',...(metadata?['--metadata-only']:[]));
    assert.equal(result.status,0,result.stderr);
    assert.equal(result.stdout,'');
    const environment=JSON.parse(readFileSync(f.hookMarker,'utf8'));
    assert.deepEqual(environment,{command:'fixture hook marker',file:'42-owner.json',
      hasText:!metadata,...(metadata?{}:{text:'offline selected task'})});
  }
});

test('watcher --once waits for the real hook exit, exposes a sanitized failure, and does not repeat it', {timeout:10000}, t=>{
  for(const failure of [true,false]){
    const f=fixture(t,{custom:true,nativeExec:true});
    const marker=join(f.root,'hook-finished');
    const script=join(f.root,'test-hook.cjs');
    writeFileSync(script,[
      "const f=require('node:fs');",
      "setTimeout(()=>{",
      "  f.appendFileSync('hook-finished',process.env.WECHAT_INBOX_FILE+'\\n');",
      "  console.log('sensitive fixture stdout');console.error('sensitive fixture stderr');",
      '  process.exitCode='+Number(failure)+';',
      '},150);',
    ].join('\n'));
    const hook='"'+process.execPath+'" test-hook.cjs';
    const result=f.run('--exec',hook,'--metadata-only');
    assert.equal(result.status,Number(failure),result.stderr || result.error?.message || 'hook exit status');
    assert.equal(readFileSync(marker,'utf8'),'42-owner.json\n');
    assert.equal(readFileSync(join(f.selected,'.watch-inbox.seen'),'utf8'),'42-owner.json\n');
    assert.equal(result.stdout,'');
    if(failure)assert.match(result.stderr,/wake_hook_failed_not_retried/);
    else assert.equal(result.stderr,'');
    assert.doesNotMatch(result.stderr,/sensitive fixture|test-hook\.cjs|fixture-agent|42-owner/);
    writeFileSync(join(f.selected,'inbox','43-owner.json'),'{"text":"local next task"}');
    assert.equal(f.run('--exec',hook,'--metadata-only').status,Number(failure));
    assert.equal(readFileSync(marker,'utf8'),'42-owner.json\n43-owner.json\n');
  }
});

test('watcher checks an already available task once before a long initial interval', {timeout:10000},t=>{
  const f=fixture(t,{custom:true});
  const result=f.run('--interval-ms','60000','--metadata-only');
  assert.equal(result.status,0,result.error?.message || result.stderr || 'watch missed its immediate first scan');
  assert.deepEqual(JSON.parse(result.stdout),{event:'wechat_message',file:'42-owner.json'});
  assert.equal(readFileSync(join(f.selected,'.watch-inbox.seen'),'utf8'),'42-owner.json\n');
  writeFileSync(join(f.selected,'inbox','43-owner.json'),'{"text":"next work"}');
  const reopened=f.run('--interval-ms','60000','--metadata-only');
  assert.equal(reopened.status,0,reopened.error?.message || reopened.stderr || 'second watcher missed its scan');
  assert.equal(JSON.parse(reopened.stdout).file,'43-owner.json');
  assert.equal(readFileSync(join(f.selected,'.watch-inbox.seen'),'utf8'),'42-owner.json\n43-owner.json\n');
});

test('watcher skips an oversized or non-file inbox entry before reading it, without hiding later work', t=>{
  const f=fixture(t,{custom:true,protectedName:'01-big.json'});
  mkdirSync(join(f.selected,'inbox','00-directory.json'));
  writeFileSync(join(f.selected,'inbox','01-big.json'),JSON.stringify({text:'x'.repeat(2*1024*1024)}));
  const result=f.run('--metadata-only');
  assert.equal(result.status,0,result.stderr);
  assert.equal(JSON.parse(result.stdout).file,'42-owner.json');
  assert.equal(existsSync(f.readMarker),false);
  assert.equal(readFileSync(join(f.selected,'.watch-inbox.seen'),'utf8'),'42-owner.json\n');
});

test('watcher skips a task that grows after the first stat and before the descriptor is read', t=>{
  const f=fixture(t,{custom:true,protectedName:'01-growing.json',grow:true});
  writeFileSync(join(f.selected,'inbox','01-growing.json'),'{"text":"valid initial work"}');
  const result=f.run('--metadata-only');
  assert.equal(result.status,0,result.stderr);
  assert.equal(readFileSync(f.readMarker,'utf8'),'attempted');
  assert.equal(JSON.parse(result.stdout).file,'42-owner.json');
  assert.equal(readFileSync(join(f.selected,'.watch-inbox.seen'),'utf8'),'42-owner.json\n');
});

test('active-only watcher wakes solely for a matching unclaimed waiting task in its binding',t=>{
  const f=fixture(t,{custom:true,protectedName:'01-owner.json'});
  const journal=join(f.binding.runDir,'file-delivery');
  mkdirSync(journal,{recursive:true});
  const receipt=id=>'F-'+String(id).padStart(10,'0');
  const token='99d810e8-b746-4af1-b009-0058af12d111';
  const alternate='79d810e8-b746-4af1-b009-0058af12d111';
  const records=[];
  function add(id,state,overrides={},fileToken=token){
    const key=String(id)+'-owner';
    writeFileSync(join(f.selected,'inbox',key+'.json'),JSON.stringify({message_id:id,from_user_id:'owner',
      text:'fixture body '+id,file_task:{receipt:receipt(id),job_token:fileToken}}));
    records.push({id:key,fromUser:'owner',state,receipt:receipt(id),jobToken:token,expiresAt:Date.now()+20000,...overrides});
  }
  add('01','confirmed');
  add('02','waiting',{expiresAt:0});
  add('03','waiting',{},alternate);
  add('04','waiting');
  add('05','running');
  add('99','waiting');
  writeFileSync(join(journal,'04-owner.claim.json'),JSON.stringify({receipt:receipt('04'),job_token:token}));
  for(let i=0;i<300;i++)records.push({
    id:(9000+i)+'-owner',state:'confirmed',inputIds:Array.from({length:320},(_,j)=>String(i*1000+j).padStart(25,'6')),
  });
  const body=JSON.stringify(records);
  assert.ok(Buffer.byteLength(body)>2*1024*1024);
  writeFileSync(join(journal,'index.json'),body);
  const result=f.run('--active-only','--metadata-only');
  assert.equal(result.status,0,result.stderr);
  assert.deepEqual(JSON.parse(result.stdout),{event:'wechat_message',file:'99-owner.json'});
  assert.doesNotMatch(result.stdout+result.stderr,/fixture body|99d810e8|F-0000000099|job_token/);
  assert.equal(existsSync(f.readMarker),false);
  assert.deepEqual(historyBasenames(readFileSync(join(f.selected,'.watch-inbox.seen'),'utf8')),['99-owner.json']);
});

test('active-only watcher does not treat a corrupt journal as permission to wake a legacy input',t=>{
  const f=fixture(t,{custom:true,protectedName:'42-owner.json'});
  const journal=join(f.binding.runDir,'file-delivery');
  mkdirSync(journal,{recursive:true});
  writeFileSync(join(journal,'index.json'),'{"fixture incomplete":');
  const result=f.run('--active-only','--metadata-only');
  assert.equal(result.error?.code,'ETIMEDOUT',result.stderr);
  assert.equal(result.stdout,'');
  assert.equal(existsSync(f.readMarker),false);
  assert.equal(existsSync(join(f.selected,'.watch-inbox.seen')),false);
});

test('watcher batch emits one scoped metadata event for ready peers and one hook for the same filenames',t=>{
  function prepare(){
    const f=fixture(t,{custom:true});
    const journal=join(f.binding.runDir,'file-delivery');
    mkdirSync(journal,{recursive:true});
    const records=[]; const token='99d810e8-b746-4af1-b009-0058af12d111';
    const now=Date.now();
    for(const id of [51,52,53,54,55]){
      const key=id+'-owner', receipt='F-'+String(id).padStart(10,'0');
      writeFileSync(join(f.selected,'inbox',key+'.json'),JSON.stringify({message_id:id,from_user_id:'owner',
        text:'fixture-private-task-'+id,file_task:{receipt,job_token:token}}));
      records.push({id:key,fromUser:'owner',state:id===55?'confirmed':'waiting',receipt,jobToken:token,expiresAt:now+300000});
    }
    writeFileSync(join(journal,'index.json'),JSON.stringify(records));
    writeFileSync(join(journal,'53-owner.claim.json'),JSON.stringify({receipt:'F-0000000053',job_token:token}));
    return f;
  }
  const flags=['--batch','--active-only','--metadata-only'];
  const names=['51-owner.json','52-owner.json','54-owner.json'];
  const output=prepare();
  const rejected=output.run('--batch','--active-only');
  assert.equal(rejected.status,1,rejected.stderr);
  assert.equal(existsSync(join(output.selected,'.watch-inbox.seen')),false);
  const event=output.run(...flags);
  assert.equal(event.status,0,event.stderr);
  assert.deepEqual(JSON.parse(event.stdout),{event:'wechat_messages',files:names});
  assert.deepEqual(historyBasenames(readFileSync(join(output.selected,'.watch-inbox.seen'),'utf8')),names);
  assert.doesNotMatch(event.stdout+event.stderr,/fixture-private-|job_token|F-000000/);
  const hooked=prepare();
  const launched=hooked.run(...flags,'--exec','fixture batch hook');
  assert.equal(launched.status,0,launched.stderr);
  assert.equal(launched.stdout,'');
  const call=JSON.parse(readFileSync(hooked.hookMarker,'utf8'));
  assert.deepEqual(call,{command:'fixture batch hook',file:names[0],hasText:false,files:JSON.stringify(names)});
  assert.deepEqual(historyBasenames(readFileSync(join(hooked.selected,'.watch-inbox.seen'),'utf8')),names);
});

test('resident batch watcher waits for the current hook before waking for the next scan', {timeout:8000},async t=>{
  const f=fixture(t,{custom:true,hookDelay:400}),journal=join(f.binding.runDir,'file-delivery');
  mkdirSync(journal,{recursive:true});
  const token='99d810e8-b746-4af1-b009-0058af12d111', rows=[];
  function add(id){
    const receipt='F-'+String(id).padStart(10,'0'), key=id+'-owner';
    rows.push({id:key,fromUser:'owner',state:'waiting',receipt,jobToken:token,expiresAt:Date.now()+300000});
    writeFileSync(join(f.selected,'inbox',key+'.json'),JSON.stringify({message_id:id,from_user_id:'owner',
      text:'offline synthetic',file_task:{receipt,job_token:token}}));
    writeFileSync(join(journal,'index.json'),JSON.stringify(rows));
  }
  add(81);
  const child=f.continuous('--batch','--active-only','--metadata-only','--exec','fixture async hook');
  const exited=once(child,'close');
  let stderr='';child.stderr.setEncoding('utf8').on('data',s=>{stderr+=s;});
  function calls(){return existsSync(f.hookMarker)?readFileSync(f.hookMarker,'utf8').trim().split('\n').filter(Boolean).map(JSON.parse):[];}
  async function waitFor(count){
    const end=Date.now()+3000;
    while(calls().length<count && child.exitCode===null && Date.now()<end) await delay(14);
    assert.ok(calls().length>=count,stderr);
  }
  try {
    await waitFor(1);
    add(82);
    await waitFor(4);
    assert.deepEqual(calls(),[[81,'start'],[81,'finish'],[82,'start'],[82,'finish']].map(([id,phase])=>
      ({phase,files:JSON.stringify([id+'-owner.json'])})));
  } finally {
    if(child.exitCode===null&&child.signalCode===null) child.kill();
    await exited;
  }
});

test('one local watcher owns the inbox and a restarted watcher loads the seen snapshot before waking', {timeout:9000},async t=>{
  const f=fixture(t,{custom:true}), seen=join(f.selected,'.watch-inbox.seen');
  const first=f.continuous('--metadata-only');
  const closed=once(first,'close');
  let output='', errors='';
  first.stdout.setEncoding('utf8').on('data',s=>{output+=s;});
  first.stderr.setEncoding('utf8').on('data',s=>{errors+=s;});
  try {
    const deadline=Date.now()+4000;
    while(!existsSync(seen) && first.exitCode===null && Date.now()<deadline) await delay(15);
    assert.equal(readFileSync(seen,'utf8'),'42-owner.json\n',errors);
    const second=f.run('--metadata-only');
    assert.equal(second.status,1,second.stderr);
    assert.match(second.stderr,/watch_inbox_already_running/);
    assert.equal(second.stdout,'');
    assert.equal(readFileSync(seen,'utf8'),'42-owner.json\n');
  } finally {
    if(first.exitCode===null&&first.signalCode===null) first.kill();
    await closed;
  }
  assert.deepEqual(JSON.parse(output),{event:'wechat_message',file:'42-owner.json'});
  writeFileSync(join(f.selected,'inbox','43-owner.json'),'{"text":"offline new work"}');
  const restarted=f.run('--metadata-only');
  assert.equal(restarted.status,0,restarted.stderr);
  assert.deepEqual(JSON.parse(restarted.stdout),{event:'wechat_message',file:'43-owner.json'});
  assert.equal(readFileSync(seen,'utf8'),'42-owner.json\n43-owner.json\n');
});

test('an incomplete existing wake history is preserved rather than treated as an empty queue',t=>{
  const f=fixture(t,{custom:true}), seen=join(f.selected,'.watch-inbox.seen');
  const partial='41-owner.json\n42-owner.jso';
  writeFileSync(seen,partial);
  const result=f.run('--metadata-only','--exec','fixture must not wake');
  assert.equal(result.status,1,result.stderr);
  assert.match(result.stderr,/wake_history_unavailable/);
  assert.equal(result.stdout,'');
  assert.equal(existsSync(f.hookMarker),false);
  assert.equal(readFileSync(seen,'utf8'),partial);
});

test('watcher preview checks visible file handoff without recording or sending a wake',t=>{
  const f=fixture(t,{custom:true,protectedName:'42-owner.json'});
  const journal=join(f.binding.runDir,'file-delivery'), seen=join(f.selected,'.watch-inbox.seen');
  mkdirSync(journal,{recursive:true});
  const records=[], token='99d810e8-b746-4af1-b009-0058af12d111';
  for(const id of [54,55,56,57,58]){
    const key=id+'-owner', receipt='F-'+String(id).padStart(10,'0');
    writeFileSync(join(f.selected,'inbox',key+'.json'),JSON.stringify({message_id:id,from_user_id:'owner',
      text:'fixture-private-note',file_task:{receipt,job_token:id===56?'bad-key':token}}));
    records.push({id:key,fromUser:'owner',state:'waiting',receipt,jobToken:token,expiresAt:id===58?0:Date.now()+300000});
  }
  const index=join(journal,'index.json'), original=JSON.stringify(records);
  writeFileSync(index,original);
  writeFileSync(join(journal,'57-owner.claim.json'),JSON.stringify({receipt:'F-0000000057',job_token:token}));
  writeFileSync(seen,'54-owner.json\n');
  const result=f.run('--preview');
  assert.equal(result.status,0,result.stderr);
  assert.deepEqual(JSON.parse(result.stdout),{ok:true,source:'local_ready_snapshot',checked:3,
    ready_waiting_wake:1,already_notified:1,incomplete_or_unmatched:1,truncated:false});
  assert.doesNotMatch(result.stdout+result.stderr,/fixture-private|99d810e8|owner\.json/);
  assert.equal(readFileSync(seen,'utf8'),'54-owner.json\n');
  assert.equal(readFileSync(index,'utf8'),original);
  assert.equal(existsSync(join(f.selected,'.watch-inbox.lock')),false);
  assert.equal(existsSync(f.readMarker),false);
  assert.equal(f.run('--preview','--exec','fixture must not wake').status,1);
  assert.equal(existsSync(f.hookMarker),false);
  writeFileSync(index,'{"fixture damaged":');
  const unavailable=f.run('--preview');
  assert.equal(unavailable.status,1,unavailable.stderr);
  assert.deepEqual(JSON.parse(unavailable.stdout),{ok:false,error:'active_journal_unavailable'});
  assert.equal(readFileSync(index,'utf8'),'{"fixture damaged":');
  assert.equal(readFileSync(seen,'utf8'),'54-owner.json\n');
});

test('metadata watcher can start a real local hook without inherited unrelated credentials', {timeout:11000},t=>{
  for(const clean of [true,false]){
    const f=fixture(t,{custom:true,nativeExec:true,staleHookMetadata:true});
    const script=join(f.root,'check-hook.cjs'), report=join(f.root,'hook-clean.json');
    writeFileSync(script,[
      "const fs=require('node:fs');const keys=Object.keys(process.env).map(key=>key.toUpperCase());",
      "const report={file:process.env.WECHAT_INBOX_FILE,hasPath:keys.includes('PATH'),hasText:keys.includes('WECHAT_MESSAGE_TEXT'),",
      "  hasBatch:keys.includes('WECHAT_INBOX_FILES'),hasTiming:keys.includes('WECHAT_WAKE_TIMINGS_MS'),",
      "  credentials:['RELAY_TOKEN','DEEPSEEK_API_KEY','WEBHOOK_SECRET'].map(key=>keys.includes(key))};",
      "fs.writeFileSync('hook-clean.json',JSON.stringify(report));",
    ].join('\n'));
    const hook='\"'+process.execPath+'\" check-hook.cjs';
    if(clean){
      assert.equal(f.run('--metadata-only','--clean-env').status,1);
      assert.equal(f.run('--exec',hook,'--clean-env').status,1);
      assert.equal(existsSync(report),false);
      assert.equal(existsSync(join(f.selected,'.watch-inbox.seen')),false);
    }
    const result=f.run('--exec',hook,'--metadata-only',...(clean?['--clean-env']:[]));
    assert.equal(result.status,0,result.stderr);
    assert.equal(result.stdout,'');
    assert.deepEqual(JSON.parse(readFileSync(report,'utf8')),{file:'42-owner.json',hasPath:true,hasText:false,hasBatch:false,hasTiming:false,credentials:[!clean,!clean,!clean]});
    assert.doesNotMatch(result.stderr,/fixture-private/);
  }
});

test('optional native hint wakes for a completed synthetic file without waiting for a long poll', {timeout:10500},async t=>{
  const f=fixture(t,{custom:true,empty:true});
  const child=f.continuous('--once','--fast','--metadata-only','--interval-ms','60000');
  const closed=once(child,'close');
  let out='',err='';
  child.stdout.setEncoding('utf8').on('data',s=>{out+=s;});
  child.stderr.setEncoding('utf8').on('data',s=>{err+=s;});
  try {
    const limit=Date.now()+3000;
    while(!existsSync(f.scanMarker)&&child.exitCode===null&&Date.now()<limit)await delay(15);
    assert.equal(existsSync(f.scanMarker),true,err);
    const file=join(f.selected,'inbox','44-owner.json');
    writeFileSync(file,'{"text":');
    await delay(100);
    assert.equal(out,'','a native event is a hint, not a completed job');
    writeFileSync(file,'{"text":"offline native wake"}');
    const result=await Promise.race([closed,delay(2500,null,{ref:false})]);
    assert.equal(result?.[0],0,err);
    assert.deepEqual(JSON.parse(out),{event:'wechat_message',file:'44-owner.json'});
  } finally {
    if(child.exitCode===null&&child.signalCode===null)child.kill();
    await closed;
  }
});

test('fast watcher still polls for eligible input when native watching is not available', {timeout:8000},async t=>{
  const f=fixture(t,{custom:true,empty:true,noNative:true});
  const child=f.continuous('--once','--fast','--metadata-only');
  const closed=once(child,'close');
  let out='',err='';
  child.stdout.setEncoding('utf8').on('data',s=>{out+=s;});
  child.stderr.setEncoding('utf8').on('data',s=>{err+=s;});
  try {
    const end=Date.now()+2500;
    while(!existsSync(f.scanMarker)&&child.exitCode===null&&Date.now()<end)await delay(12);
    assert.ok(existsSync(f.scanMarker),err);
    writeFileSync(join(f.selected,'inbox','45-owner.json'),'{"text":"offline fallback work"}');
    const result=await Promise.race([closed,delay(2000,null,{ref:false})]);
    assert.equal(result?.[0],0,err);
    assert.deepEqual(JSON.parse(out),{event:'wechat_message',file:'45-owner.json'});
  } finally {
    if(child.exitCode===null&&child.signalCode===null)child.kill();
    await closed;
  }
});

test('a fast watcher drains ready files at startup without an event for each file', {timeout:10000},async t=>{
  const f=fixture(t,{custom:true});
  writeFileSync(join(f.selected,'inbox','43-owner.json'),'{}');
  const child=f.continuous('--fast','--metadata-only','--interval-ms','60000');
  const closed=once(child,'close');
  let out='';
  child.stdout.setEncoding('utf8').on('data',s=>{out+=s;});
  try {
    const end=Date.now()+2200;
    while(out.trim().split('\n').length<2&&child.exitCode===null&&Date.now()<end)await delay(15);
    const events=out.trim().split('\n').filter(Boolean).map(JSON.parse);
    assert.deepEqual(events.map(e=>e.file),['42-owner.json','43-owner.json']);
  } finally {
    if(child.exitCode===null&&child.signalCode===null)child.kill();
    await closed;
  }
});

test('a fast watcher runs real nonbatch hooks serially while draining native hints', {timeout:10000},async t=>{
  const f=fixture(t,{custom:true,nativeExec:true});
  const log=join(f.root,'ordered-hook.jsonl');
  const rows=()=>existsSync(log)?readFileSync(log,'utf8').trim().split('\n').filter(Boolean).map(JSON.parse):[];
  writeFileSync(join(f.root,'ordered-hook.cjs'),[
    "const fs=require('node:fs'); const rec=phase=>fs.appendFileSync('ordered-hook.jsonl',JSON.stringify({phase,file:process.env.WECHAT_INBOX_FILE})+'\\n');",
    "rec('start');setTimeout(()=>rec('finish'),250);",
  ].join('\n'));
  writeFileSync(join(f.selected,'inbox','43-owner.json'),'{}');
  const child=f.continuous('--fast','--metadata-only','--interval-ms','60000','--exec','\"'+process.execPath+'\" ordered-hook.cjs');
  const closed=once(child,'close');
  try {
    const end=Date.now()+4500;
    while(!rows().length&&child.exitCode===null&&Date.now()<end)await delay(15);
    assert.deepEqual(rows()[0],{phase:'start',file:'42-owner.json'});
    writeFileSync(join(f.selected,'inbox','44-owner.json'),'{}');
    while(rows().length<6&&child.exitCode===null&&Date.now()<end)await delay(15);
    assert.deepEqual(rows(),['42-owner.json','43-owner.json','44-owner.json'].flatMap(file=>['start','finish'].map(phase=>({phase,file}))));
  } finally {
    if(child.exitCode===null&&child.signalCode===null)child.kill();
    await closed;
  }
});

test('verified active watcher waits for a matching original conversation proof', {timeout:10000},t=>{
  const f=fixture(t,{custom:true}), journal=join(f.binding.runDir,'file-delivery');
  mkdirSync(journal,{recursive:true});
  const token='99d810e8-b746-4af1-b009-0058af12d111',fileBinding='a'.repeat(64),conversation='b'.repeat(64),receipt='F-0000000042';
  writeFileSync(join(journal,'index.json'),JSON.stringify([{id:'42-owner',fromUser:'owner',state:'waiting',receipt,jobToken:token,
    expiresAt:Date.now()+20000,fileBinding,conversation}]));
  const input=join(f.selected,'inbox','42-owner.json');
  const request={message_id:42,from_user_id:'owner',text:'offline-private task',file_task:{receipt,job_token:token}};
  writeFileSync(input,JSON.stringify({...request,file_push_scope:{binding:fileBinding,conversation:'c'.repeat(64)}}));
  const dry=f.run('--preview');
  assert.equal(dry.status,0,dry.stderr);
  assert.equal(JSON.parse(dry.stdout).incomplete_or_unmatched,1);
  assert.equal(existsSync(join(f.selected,'.watch-inbox.seen')),false);
  writeFileSync(input,JSON.stringify({...request,file_push_scope:{binding:fileBinding,conversation}}));
  const good=f.run('--active-only','--metadata-only');
  assert.equal(good.status,0,good.stderr);
  assert.deepEqual(JSON.parse(good.stdout),{event:'wechat_message',file:'42-owner.json'});
  assert.doesNotMatch(good.stdout+good.stderr,/offline-private|job_token|[a-c]{64}/);
});

test('newly verified watcher history can notify a new job reusing an earlier basename once', {timeout:12000},async t=>{
  const f=fixture(t,{custom:true}), journal=join(f.binding.runDir,'file-delivery');
  mkdirSync(journal,{recursive:true});
  const key='42-owner', file=key+'.json', seen=join(f.selected,'.watch-inbox.seen');
  const adopt=(receipt,token)=>{
    writeFileSync(join(journal,'index.json'),JSON.stringify([{id:key,fromUser:'owner',state:'waiting',receipt,jobToken:token,expiresAt:Date.now()+300000}]));
    writeFileSync(join(f.selected,'inbox',file),JSON.stringify({message_id:42,from_user_id:'owner',text:'offline private input',file_task:{receipt,job_token:token}}));
  };
  for(const [receipt,token] of [['F-0000000042','99d810e8-b746-4af1-b009-0058af12d111'],['F-0000000043','79d810e8-b746-4af1-b009-0058af12d111']]){
    adopt(receipt,token);
    assert.equal(JSON.parse(f.run('--preview').stdout).ready_waiting_wake,1);
    const wake=f.run('--active-only','--metadata-only');
    assert.equal(wake.status,0,wake.stderr);
    assert.deepEqual(JSON.parse(wake.stdout),{event:'wechat_message',file});
    assert.equal(JSON.parse(f.run('--preview').stdout).already_notified,1);
  }
  const history=readFileSync(seen,'utf8');
  assert.deepEqual(historyBasenames(history),[file,file]);
  assert.doesNotMatch(history,/99d810e8|79d810e8|F-00000000/);
  const oldMode=f.continuous('--once','--metadata-only','--interval-ms','100');
  const closed=once(oldMode,'close');
  let out='';oldMode.stdout.setEncoding('utf8').on('data',s=>{out+=s;});
  try {await delay(350);assert.equal(out,'');assert.equal(readFileSync(seen,'utf8'),history);}
  finally{if(oldMode.exitCode===null&&oldMode.signalCode===null)oldMode.kill();await closed;}
  writeFileSync(seen,file+'\n');
  assert.equal(JSON.parse(f.run('--preview').stdout).already_notified,1,'historical untagged entry stays acknowledged');
});

test('watcher history status reports only capacity without scanning, locking or changing wake history',t=>{
  const f=fixture(t,{custom:true,protectedName:'42-owner.json'}), seen=join(f.selected,'.watch-inbox.seen');
  const query=()=>{const r=f.run('--history-status');assert.equal(r.status,0,r.stderr);return JSON.parse(r.stdout);};
  const first=query();
  assert.equal(first.source,'not_created');
  assert.equal(first.used_bytes,0);
  const history='fixture-private.json\n@'+'a'.repeat(32)+'\tfixture-private.json\n';
  writeFileSync(seen,history);
  const second=query();
  assert.deepEqual(second,{ok:true,source:'local_wake_history',unique_entries:2,unique_filenames:1,used_bytes:Buffer.byteLength(history),
    capacity_bytes:16*1024*1024,remaining_bytes:16*1024*1024-Buffer.byteLength(history)});
  assert.doesNotMatch(JSON.stringify(second),/fixture-private|[a-f0-9]{32}/);
  assert.equal(existsSync(f.readMarker),false);
  assert.equal(existsSync(f.scanMarker),false);
  assert.equal(existsSync(join(f.selected,'.watch-inbox.lock')),false);
  assert.equal(f.run('--history-status','--exec','must-not-launch').status,1);
  assert.equal(readFileSync(seen,'utf8'),history);
  writeFileSync(seen,'fixture partial');
  const unverified=f.run('--history-status');
  assert.equal(unverified.status,1);
  assert.deepEqual(JSON.parse(unverified.stdout),{ok:false,error:'wake_history_unavailable'});
  assert.equal(readFileSync(seen,'utf8'),'fixture partial');
});

test('watcher timing measures accepted-to-local-wake only for verified metadata events',t=>{
  const setup=()=>{
    const f=fixture(t,{custom:true,empty:true});
    const journal=join(f.binding.runDir,'file-delivery');mkdirSync(journal,{recursive:true});
    const token='99d810e8-b746-4af1-b009-0058af12d111', now=Date.now();
    const rows=[60,61].map((id,i)=>{
      const receipt='F-00000000'+id;
      writeFileSync(join(f.selected,'inbox',id+'-owner.json'),JSON.stringify({message_id:id,from_user_id:'owner',
        text:'offline private content',file_task:{receipt,job_token:token}}));
      return {id:id+'-owner',fromUser:'owner',receipt,jobToken:token,state:'waiting',
        expiresAt:now+300000,...(i===0?{acceptedAt:now-2000}:{})};
    });
    writeFileSync(join(journal,'index.json'),JSON.stringify(rows));
    return f;
  };
  const one=setup(), flags=['--active-only','--metadata-only','--timing'];
  assert.equal(one.run('--timing','--metadata-only').status,1);
  assert.equal(one.run('--timing','--active-only').status,1);
  const stdout=one.run(...flags);assert.equal(stdout.status,0,stdout.stderr);
  const event=JSON.parse(stdout.stdout);
  assert.equal(event.file,'60-owner.json');
  assert.ok(event.accepted_to_wake_ms>=2000&&event.accepted_to_wake_ms<5500);
  assert.doesNotMatch(stdout.stdout+stdout.stderr,/offline private|99d810e8|job_token/);
  const baseline=setup(), muted=baseline.run('--active-only','--metadata-only','--exec','offline no timing hook');
  assert.equal(muted.status,0,muted.stderr);
  assert.equal(Object.hasOwn(JSON.parse(readFileSync(baseline.hookMarker,'utf8')),'timings'),false);
  const batch=setup(), hooked=batch.run(...flags,'--batch','--exec','offline synthetic hook');
  assert.equal(hooked.status,0,hooked.stderr);
  const info=JSON.parse(readFileSync(batch.hookMarker,'utf8'));
  assert.deepEqual(info.timings.map(x=>x.file),['60-owner.json','61-owner.json']);
  assert.ok(info.timings[0].accepted_to_wake_ms>=2000);
  assert.equal(info.timings[1].accepted_to_wake_ms,null);
  assert.equal(info.hasText,false);
});
