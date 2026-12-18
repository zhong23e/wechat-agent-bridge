import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { cpSync,existsSync,mkdirSync,mkdtempSync,readFileSync,readdirSync,realpathSync,rmSync,rmdirSync,writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname,join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolveBindingPaths } from '../src/bindings.mjs';

function fixture(t, evidenceIO = '') {
  const parent=realpathSync(tmpdir());
  const root=mkdtempSync(join(parent,'wechat-task-queue-cli-'));
  t.after(()=>{
    assert.equal(dirname(realpathSync(root)),parent);
    rmSync(root,{recursive:true,force:true,maxRetries:10,retryDelay:30});
  });
  const repo=fileURLToPath(new URL('..',import.meta.url));
  for(const name of ['src','scripts','adapters','package.json'])cpSync(join(repo,name),join(root,name),
    {recursive:true,filter:p=>!p.endsWith('worker.js')});
  const journalPath=binding=>join(resolveBindingPaths({repoDir:root,binding}).runDir,'file-delivery','index.json');
  const guard=join(root,'offline.cjs');
  const readTrace=join(root,'observed-journal-read');
  writeFileSync(guard,[
    "const fs=require('node:fs'),read=fs.readFileSync;",
    "const path=require('node:path'), mode=process.env.FIXTURE_EVIDENCE_IO;",
    "const isJournal=file=>typeof file==='string' && path.basename(file)==='index.json' && path.basename(path.dirname(file))==='file-delivery';",
    "if(mode==='outbox-meta'){const nativeOpen=fs.openSync;fs.openSync=(file,...args)=>{if(String(file).endsWith('.reply.json'))throw Error('result content opened');return nativeOpen(file,...args);};}",
    "if(mode==='track'){",
    "  const open=fs.openSync, close=fs.closeSync;let journalFd;fs.openSync=(file,...args)=>{const fd=open(file,...args);if(isJournal(file))journalFd=fd;return fd;};fs.closeSync=(fd)=>{const result=close(fd);if(fd===journalFd){journalFd=undefined;fs.writeFileSync(process.env.FIXTURE_READ_TRACE,'yes');}return result;};",
    "}",
    "if(mode==='mutate'){",
    "  const nativeOpen=fs.openSync,nativeRead=fs.readSync; let targetFd,targetPath,changed=false;",
    "  fs.openSync=(file,...args)=>{const fd=nativeOpen(file,...args);if(isJournal(file)){targetFd=fd;targetPath=file;}return fd;};",
    "  fs.readSync=(fd,...args)=>{const count=nativeRead(fd,...args);if(count>0&&fd===targetFd&&!changed){changed=true;fs.appendFileSync(targetPath,' ');}return count;};",
    "}",
    "fs.readFileSync=(file,...args)=>{",
    "  if(mode&&isJournal(file)) throw Error('unbounded file evidence read');",
    "  if(String(file).endsWith('.relay-token')||String(file).endsWith('bridge.env')) throw Error('fixture tried reading unnecessary config or token');",
    "  return read(file,...args);",
    "};",
    "require('node:module').syncBuiltinESMExports();",
    "globalThis.fetch=()=>{throw Error('offline task queue cannot contact network');};",
  ].join('\n'));
  const argv=(args)=>['-r',guard,join(root,'scripts','setup.mjs'),'task-queue','--binding','offline-summary',...args];
  const options={cwd:root,windowsHide:true,env:{...process.env,NODE_OPTIONS:'',RELAY_TOKEN:'fixture-private-token',BINDING:'default',FILE_BRIDGE_DIR:undefined,FIXTURE_EVIDENCE_IO:evidenceIO,FIXTURE_READ_TRACE:readTrace}};
  const run=(...args)=>spawnSync(process.execPath,argv(args),{...options,encoding:'utf8',timeout:5000});
  const watch=(...args)=>spawn(process.execPath,argv(args),{...options,stdio:['ignore','pipe','pipe']});
  function seed(binding,text){
    const path=journalPath(binding);
    mkdirSync(dirname(path),{recursive:true});
    writeFileSync(path,text);
    return path;
  }
  const heartbeatArgv=args=>['-r',guard,join(root,'scripts','setup.mjs'),'worker-heartbeat','--binding','offline-summary',...args];
  const heartbeat=(...args)=>spawnSync(process.execPath,heartbeatArgv(args),{...options,encoding:'utf8',timeout:5000});
  const watchHeartbeat=(...args)=>spawn(process.execPath,heartbeatArgv(args),{...options,stdio:['ignore','pipe','pipe']});
  return {root,run,watch,seed,journalPath,heartbeat,watchHeartbeat,readTrace};
}

test('task-queue CLI reports redacted current binding counts and recent task receipts', t=>{
  const f=fixture(t);
  const known=JSON.stringify([
    {receipt:'F-AAAAAA1111',state:'waiting',expiresAt:0,jobToken:'fixture-private-job'},
    {receipt:'F-BBBBBB2222',state:'confirmed',fromUser:'fixture-private-owner'},
    {receipt:'F-CCCCCC3333',state:'sending',conversation:'fixture-private-chat'},
  ]);
  const journal=f.seed('offline-summary',known);
  const other=f.seed('default',JSON.stringify([{receipt:'F-DDDDDD4444',state:'ready'}]));
  const seen=f.run('--limit','2');
  assert.equal(seen.status,0,seen.stderr);
  assert.deepEqual(JSON.parse(seen.stdout),{
    ok:true,binding:'offline-summary',source:'local_journal',total:3,
    counts:{expired:1,confirmed:1,sending:1},
    recent:[{receipt:'F-CCCCCC3333',state:'sending'},{receipt:'F-BBBBBB2222',state:'confirmed'}],
  });
  assert.doesNotMatch(seen.stdout+seen.stderr,/fixture-private-|DDDDDD4444/);
  assert.equal(readFileSync(journal,'utf8'),known);
  assert.equal(existsSync(other),true);
});

test('task-queue can require an observed local journal with no active tasks',t=>{
  const f=fixture(t);
  const absent=f.run('--require-no-active');
  assert.equal(absent.status,1,absent.stderr);
  assert.equal(JSON.parse(absent.stdout).source,'not_created');
  const journal=f.seed('offline-summary',JSON.stringify([
    {receipt:'F-AAAAAA1111',state:'ready',fromUser:'private-fixture-from'},
    {receipt:'F-BBBBBB2222',state:'unknown',diagnostic:{reason:'private-fixture-detail'}},
  ]));
  f.seed('default', JSON.stringify([{receipt:'F-CCCCCC3333',state:'running'}]));
  const before=readFileSync(journal,'utf8');
  const busy=f.run('--require-no-active');
  assert.equal(busy.status,2,busy.stderr);
  assert.deepEqual(JSON.parse(busy.stdout),{ok:false,binding:'offline-summary',source:'local_journal',active_local_records:1,unknown_delivery_records:1});
  assert.doesNotMatch(busy.stdout+busy.stderr,/private-fixture|F-[0-9A-F]{10}/);
  assert.equal(readFileSync(journal,'utf8'),before);
  writeFileSync(journal,JSON.stringify(JSON.parse(before).slice(1)));
  const idle=f.run('--require-no-active');
  assert.equal(idle.status,0,idle.stderr);
  assert.deepEqual(JSON.parse(idle.stdout),{ok:true,binding:'offline-summary',source:'local_journal',active_local_records:0,unknown_delivery_records:1});
  assert.equal(f.run('--require-no-active','--state','unknown').status,1);
  writeFileSync(journal,'not a known journal');
  const bad=f.run('--require-no-active');
  assert.equal(bad.status,1,bad.stderr);
  assert.equal(JSON.parse(bad.stdout).source,'unavailable');
});

test('task-queue can privately inspect only the local reply filename metadata for a verified receipt',t=>{
  const f=fixture(t,'outbox-meta');
  const receipt='F-255ABC1234',id='fixture-private-reply-selector';
  const row={id,receipt,state:'unknown',jobToken:'fixture-private-proof',diagnostic:{stage:'submit',reason:'send_not_confirmed'}};
  const journalBody=JSON.stringify([row]),journal=f.seed('offline-summary',journalBody);
  const other=f.seed('default',JSON.stringify([{...row,receipt:'F-255ABC9876'}]));
  const cfg=resolveBindingPaths({repoDir:f.root,binding:'offline-summary'}).envFile;
  const dir=join(f.root,'fixture-private-outbox-location'),outbox=join(dir,'outbox');
  const answer=join(outbox,id+'.reply.json');
  writeFileSync(cfg,'FILE_BRIDGE_DIR='+dir+'\n');
  const read=(...extra)=>{
    const result=f.run('--receipt',receipt,'--reply-file-state',...extra);
    assert.equal(result.status,0,result.stderr);
    assert.doesNotMatch(result.stdout+result.stderr,/fixture-private|result content opened|255ABC9876/);
    const task=JSON.parse(result.stdout).task;assert.equal(task.state,'unknown');
    assert.equal(task.diagnostic.reason,'send_not_confirmed');return task.local_reply_file;
  };
  assert.equal(read(),'outbox_unavailable');
  mkdirSync(outbox,{recursive:true});
  assert.equal(read(),'absent');
  writeFileSync(answer,'');
  assert.equal(read(),'empty');
  const local='fixture-private-only producer bytes';
  writeFileSync(answer,local);
  assert.equal(read(),'present');
  assert.equal(readFileSync(answer,'utf8'),local);
  rmSync(answer);mkdirSync(answer);
  assert.equal(read(),'unverified');
  assert.notEqual(f.run('--receipt','F-255ABC9876','--reply-file-state').status,0);
  assert.equal(f.run('--reply-file-state').status,1);
  assert.equal(f.run('--receipt',receipt,'--reply-file-state','--watch').status,1);
  assert.equal(f.run('--receipt',receipt,'--reply-file-state','--share').status,1);
  assert.equal(f.run('--receipt',receipt,'--reply-file-state','--claim-state').status,1);
  assert.equal(readFileSync(journal,'utf8'),journalBody);
  writeFileSync(journal,JSON.stringify([row,{...row,receipt:'F-255ABC4321'}]));
  assert.equal(read(),'unverified');
  if(process.platform==='win32'){
    rmdirSync(answer);
    writeFileSync(answer,local);
    writeFileSync(journal,JSON.stringify([row,{...row,id:id.toUpperCase(),receipt:'F-255ABC1111'}]));
    assert.equal(read(),'unverified');
  }
  assert.equal(existsSync(other),true);
});

test('task-queue shares only redacted evidence for one selected receipt',t=>{
  const f=fixture(t);
  const receipt='F-ABCD123456';
  const record={receipt,state:'unknown',localConfirmationSaved:true,acceptedAt:1000,readyAt:2500,
    submittedAt:3000,text:'fixture-private-text',jobToken:'fixture-private-token',file_path:'fixture-private-path',
    diagnostic:{stage:'submit',http:502,reason:'send_not_confirmed',detail:'fixture-private-raw-error'}};
  const original=JSON.stringify([record]);const file=f.seed('offline-summary',original);
  f.seed('default',JSON.stringify([{...record,state:'confirmed',confirmedAt:3100}]));
  const result=f.run('--receipt',receipt,'--share');
  assert.equal(result.status,0,result.stderr);
  assert.deepEqual(JSON.parse(result.stdout),{ok:true,source:'local_journal',task:{state:'unknown',
    timings_ms:{accepted_to_ready:1500,ready_to_submit:500},
    diagnostic:{stage:'submit',http:502,reason:'send_not_confirmed'},recovery_hint:'local_receipt_pending'}});
  assert.doesNotMatch(result.stdout+result.stderr,/ABCD123456|offline-summary|fixture-private-|[Bb]inding|jobToken/);
  assert.equal(readFileSync(file,'utf8'),original);
  assert.equal(JSON.parse(f.run('--receipt',receipt).stdout).task.receipt,receipt);
  const missing=f.run('--receipt','F-0000000001','--share');
  assert.equal(missing.status,1,missing.stderr);
  assert.deepEqual(JSON.parse(missing.stdout),{ok:false,source:'local_journal',error:'task_not_found'});
  assert.equal(f.run('--share').status,1);
  assert.equal(f.run('--receipt',receipt,'--share','--watch').status,1);
  assert.equal(f.run('--receipt',receipt,'--share','--brief').status,1);
});

test('a Chinese brief watch prints only observed local task status transitions',{timeout:8500},async t=>{
  const f=fixture(t);
  const record={receipt:'F-ABCD561234',state:'waiting',text:'offline-private-fixture-task'};
  const file=f.seed('offline-summary',JSON.stringify([record]));
  f.seed('default',JSON.stringify([{...record,state:'confirmed'}]));
  const child=f.watch('--receipt',record.receipt,'--brief','zh','--watch');
  const closed=once(child,'close'); closed.catch(()=>{});
  let stdout='',stderr='';
  child.stdout.setEncoding('utf8').on('data',x=>{stdout+=x;});
  child.stderr.setEncoding('utf8').on('data',x=>{stderr+=x;});
  const rows=()=>stdout.split(/\r?\n/).slice(0,-1).filter(Boolean);
  async function observed(n){const end=Date.now()+3500;while(Date.now()<end&&child.exitCode===null){if(rows().length>=n)return rows().at(-1);await delay(30);}assert.fail(stderr||'missing local status transition');}
  try {
    assert.equal(await observed(1),record.receipt+': 已接单，等待文件助手');
    const started=JSON.stringify([{...record,state:'running'}]);
    writeFileSync(file,started);
    assert.equal(await observed(2),record.receipt+': 文件助手已报告开始');
    assert.equal(readFileSync(file,'utf8'),started);
    assert.doesNotMatch(stdout+stderr,/offline-private|[{}]|账本记载微信已确认送达/);
    assert.equal(rows().length,2);
  } finally {if(child.exitCode===null&&child.signalCode===null)child.kill();await closed;}
});

test('task-queue can read one local receipt as a plain status without changing JSON mode',t=>{
  const f=fixture(t);
  const confirmed={receipt:'F-1111111111',state:'confirmed',private:'fixture-confidential-artifact'};
  const unknown={receipt:'F-2222222222',state:'unknown',localConfirmationSaved:true};
  const waiting={receipt:'F-3333333333',state:'waiting'};
  const original=JSON.stringify([confirmed,unknown,waiting]);
  const journal=f.seed('offline-summary',original);
  f.seed('default',JSON.stringify([{...confirmed,state:'unknown'}]));
  const done=f.run('--receipt',confirmed.receipt,'--brief');
  assert.equal(done.status,0,done.stderr);
  assert.match(done.stdout,/F-1111111111: .*confirmation recorded/i);
  assert.doesNotMatch(done.stdout+done.stderr,/fixture-confidential-artifact|[{}]/);
  const local=f.run('--receipt',unknown.receipt,'--brief','zh');
  assert.equal(local.status,0,local.stderr);
  assert.match(local.stdout,/F-2222222222: .*不要重发/);
  assert.doesNotMatch(local.stdout,/已确认送达/);
  const notStarted=f.run('--receipt',waiting.receipt,'--brief','en');
  assert.equal(notStarted.status,0,notStarted.stderr);
  assert.match(notStarted.stdout,/F-3333333333: .*waiting/i);
  const missing=f.run('--receipt','F-0000000000','--brief');
  assert.equal(missing.status,1,missing.stderr);
  assert.match(missing.stdout,/F-0000000000: .*not found/i);
  assert.equal(f.run('--receipt',unknown.receipt,'--brief','es').status,1);
  assert.equal(f.run('--brief').status,1);
  assert.equal(JSON.parse(f.run('--receipt',unknown.receipt).stdout).task.state,'unknown');
  assert.equal(readFileSync(journal,'utf8'),original);
});

test('task-queue can finitely wait for no active local ledger records', {timeout:8500},async t=>{
  const f=fixture(t,'track');
  const record={receipt:'F-ABCDEF9821',state:'sending',private:'offline-fixture-private'};
  const journal=f.seed('offline-summary',JSON.stringify([record]));
  const child=f.watch('--require-no-active','--wait','4');
  const closed=once(child,'close'); closed.catch(()=>{});
  let out='',err='';
  child.stdout.setEncoding('utf8').on('data',x=>{out+=x;});
  child.stderr.setEncoding('utf8').on('data',x=>{err+=x;});
  try {
    const deadline=Date.now()+3500;
    while(!existsSync(f.readTrace)&&Date.now()<deadline&&child.exitCode===null)await delay(35);
    assert.ok(existsSync(f.readTrace),err || 'new local wait did not read the selected ledger');
    assert.equal(out,'','wait does not print intermediate statuses');
    const settled=JSON.stringify([{...record,state:'unknown'}]);
    writeFileSync(journal,settled);
    const [result]=await closed;
    assert.equal(result,0,err);
    assert.deepEqual(JSON.parse(out),{ok:true,binding:'offline-summary',source:'local_journal',active_local_records:0,unknown_delivery_records:1});
    assert.doesNotMatch(out+err,/offline-fixture-private|F-ABCDEF9821/);
    assert.equal(readFileSync(journal,'utf8'),settled);
    writeFileSync(journal,JSON.stringify([record]));
    const timeout=f.run('--require-no-active','--wait','1');
    assert.equal(timeout.status,2,timeout.stderr);
    assert.equal(JSON.parse(timeout.stdout).error,'local_tasks_wait_timeout');
    assert.equal(JSON.parse(timeout.stdout).active_local_records,1);
  } finally {if(child.exitCode===null&&child.signalCode===null)child.kill();await closed;}
});

test('task-queue distinguishes missing and unreadable journals without touching state', t=>{
  const f=fixture(t);
  const missing=f.run();
  assert.equal(missing.status,0,missing.stderr);
  assert.equal(JSON.parse(missing.stdout).source,'not_created');
  assert.ok(!readdirSync(f.root).includes('bindings'));
  const journal=f.seed('offline-summary','{"fixture-private-value":');
  const unreadable=f.run();
  assert.equal(unreadable.status,1,unreadable.stderr);
  assert.deepEqual(JSON.parse(unreadable.stdout),{
    ok:false,binding:'offline-summary',source:'unavailable',error:'task_journal_unavailable',
  });
  assert.doesNotMatch(unreadable.stdout+unreadable.stderr,/fixture-private-value/);
  assert.equal(readFileSync(journal,'utf8'),'{"fixture-private-value":');
  assert.equal(f.run('--limit','500').status,1);
});

test('task-queue diagnostics distinguish recoverable local evidence without claiming delivery', t=>{
  const f=fixture(t);
  const records=JSON.stringify([
    {receipt:'F-AA00000001',state:'unknown',localConfirmationSaved:true,upstreamId:'fixture-private-receipt'},
    {receipt:'F-AA00000002',state:'unknown',localConfirmationSaved:'true',upstreamId:'fixture-private-unknown'},
    {receipt:'F-AA00000003',state:'confirmed',localConfirmationSaved:true,underlyingPath:'fixture-private-path'},
  ]);
  const journal=f.seed('offline-summary',records);
  for(const [number,state,hint] of [[1,'unknown','local_receipt_pending'],[2,'unknown',undefined],[3,'confirmed',undefined]]){
    const result=f.run('--receipt','F-AA0000000'+number);
    assert.equal(result.status,0,result.stderr);
    const {task}=JSON.parse(result.stdout);
    assert.equal(task.state,state);
    assert.equal(task.recovery_hint,hint);
    assert.doesNotMatch(result.stdout+result.stderr,/fixture-private|upstreamId|underlyingPath/);
  }
  assert.equal(readFileSync(journal,'utf8'),records);
});

test('task receipt details show only local timing intervals and typed diagnostics for the selected binding',t=>{
  const f=fixture(t);
  const records=[
    {receipt:'F-ABCDEF0001',state:'unknown',acceptedAt:1000,startedAt:1200,readyAt:1400,submittedAt:1640,confirmedAt:1600,
      jobToken:'fixture-private-job',filePath:'/fixture-private-file',upstreamId:'fixture-private-upstream',
      diagnostic:{stage:'submit',http:502,reason:'send_not_confirmed',raw:'fixture-private-original-error'}},
    {receipt:'F-ABCDEF0002',state:'failed',acceptedAt:'fixture-private-time',
      diagnostic:{stage:'fixture-private-phase',http:'fixture-private-status',reason:'fixture-private-reason'}},
  ];
  const journal=f.seed('offline-summary',JSON.stringify(records));
  f.seed('default',JSON.stringify([{receipt:'F-FEDCBA1234',state:'confirmed'}]));
  const selected=f.run('--receipt','f-abcdef0001');
  assert.equal(selected.status,0,selected.stderr);
  assert.deepEqual(JSON.parse(selected.stdout),{
    ok:true,binding:'offline-summary',source:'local_journal',
    task:{receipt:'F-ABCDEF0001',state:'unknown',timings_ms:{accepted_to_reported_start:200,accepted_to_ready:400,ready_to_submit:240},
      diagnostic:{stage:'submit',http:502,reason:'send_not_confirmed'}},
  });
  const invalid=f.run('--receipt','F-ABCDEF0002');
  assert.equal(invalid.status,0,invalid.stderr);
  assert.deepEqual(JSON.parse(invalid.stdout).task.diagnostic,{
    stage:'state',http:0,reason:'unclassified',
  });
  assert.doesNotMatch(selected.stdout+selected.stderr+invalid.stdout+invalid.stderr,/fixture-private-|FEDCBA/);
  assert.equal(readFileSync(journal,'utf8'),JSON.stringify(records));
  const other=f.run('--receipt','F-FEDCBA1234');
  assert.equal(other.status,1);
  assert.equal(JSON.parse(other.stdout).error,'task_not_found');
});

test('task receipt inspection distinguishes no journal and ambiguous records without changing either',t=>{
  const f=fixture(t);
  const receipt='F-123456ABCD';
  const missing=f.run('--receipt',receipt);
  assert.equal(missing.status,1,missing.stderr);
  assert.deepEqual(JSON.parse(missing.stdout),{ok:false,binding:'offline-summary',source:'not_created',error:'task_not_found'});
  assert.ok(!readdirSync(f.root).includes('bindings'));
  const journal=f.seed('offline-summary',JSON.stringify([{receipt,state:'waiting'},{receipt,state:'confirmed'}]));
  const before=readFileSync(journal,'utf8');
  const duplicate=f.run('--receipt',receipt);
  assert.equal(duplicate.status,1,duplicate.stderr);
  assert.equal(JSON.parse(duplicate.stdout).error,'task_receipt_ambiguous');
  assert.equal(readFileSync(journal,'utf8'),before);
  assert.match(f.run('--receipt',receipt,'--limit','2').stderr,/Use task-queue/);
  assert.match(f.run('--receipt','arbitrary notes').stderr,/Use task-queue/);
});

test('task timing summary separates valid retained confirmation stages without revealing any receipt',t=>{
  const f=fixture(t);
  const ids=['F-1000000001','F-1000000002','F-1000000003','F-1000000004','F-1000000005'];
  const data=[
    {receipt:ids[0],state:'confirmed',acceptedAt:1000,startedAt:1020,readyAt:1050,submittedAt:1080,confirmedAt:1100},
    {receipt:ids[1],state:'confirmed',acceptedAt:2000,startedAt:2030,readyAt:2050,submittedAt:2120,confirmedAt:2300},
    {receipt:ids[2],state:'confirmed',acceptedAt:3000,readyAt:3060,submittedAt:3100,confirmedAt:3500,
      sourcePath:'fixture-private-output',jobToken:'fixture-private-token'},
    {receipt:ids[3],state:'unknown',acceptedAt:4000,startedAt:4600,readyAt:4700,submittedAt:4900,confirmedAt:5100},
    {receipt:ids[4],state:'confirmed',acceptedAt:5000,submittedAt:5100,confirmedAt:5050},
  ];
  const index=f.seed('offline-summary',JSON.stringify(data));
  f.seed('default',JSON.stringify([{receipt:'F-2000000001',state:'confirmed',acceptedAt:1,submittedAt:1,confirmedAt:9000}]));
  const measure=f.run('--timings');
  assert.equal(measure.status,0,measure.stderr);
  assert.deepEqual(JSON.parse(measure.stdout),{
    ok:true,binding:'offline-summary',source:'local_journal',confirmed_records:4,timings_ms:{
      accepted_to_reported_start:{samples:2,p50_ms:25,p95_ms:30,max_ms:30},
      accepted_to_ready:{samples:3,p50_ms:50,p95_ms:60,max_ms:60},
      ready_to_submit:{samples:3,p50_ms:40,p95_ms:70,max_ms:70},
      submit_to_confirmed:{samples:3,p50_ms:180,p95_ms:400,max_ms:400},
      accepted_to_confirmed:{samples:3,p50_ms:300,p95_ms:500,max_ms:500},
    },
  });
  assert.doesNotMatch(measure.stdout+measure.stderr,/F-1000000|F-2000000|fixture-private-/);
  assert.equal(readFileSync(index,'utf8'),JSON.stringify(data));
});

test('task timing summary can be shared without binding names, receipt IDs or absolute times',t=>{
  const f=fixture(t),now=Date.now();
  const rows=[
    {receipt:'F-2244668801',state:'confirmed',acceptedAt:now-6000,submittedAt:now-4400,confirmedAt:now-3500,
      conversation:'fixture-private-conversation',jobToken:'fixture-private-token',sourcePath:'fixture-private-file'},
    {receipt:'F-2244668802',state:'confirmed',acceptedAt:now-7200000,submittedAt:now-7100000,confirmedAt:now-7090000},
    {receipt:'F-2244668803',state:'unknown',acceptedAt:now-3000,submittedAt:now-2000,confirmedAt:now-1000},
  ];
  const original=JSON.stringify(rows),index=f.seed('offline-summary',original);
  f.seed('default',JSON.stringify([{receipt:'F-2244668899',state:'confirmed',acceptedAt:now-8000,submittedAt:now-7000,confirmedAt:now-1000}]));
  const opened=f.run('--timings','--since','1h','--share');
  assert.equal(opened.status,0,opened.stderr);
  const info=JSON.parse(opened.stdout);
  assert.deepEqual(Object.keys(info).sort(),['confirmed_records','lookback_ms','measurement','ok','source','timings_ms']);
  assert.equal(info.measurement,'retained_file_agent_timings');
  assert.equal(info.source,'local_journal');
  assert.equal(info.lookback_ms,3600000);
  assert.equal(info.confirmed_records,1);
  assert.deepEqual(info.timings_ms.accepted_to_confirmed,{samples:1,p50_ms:2500,p95_ms:2500,max_ms:2500});
  assert.deepEqual(info.timings_ms.submit_to_confirmed,{samples:1,p50_ms:900,p95_ms:900,max_ms:900});
  assert.deepEqual(info.timings_ms.accepted_to_reported_start,{samples:0,p50_ms:null,p95_ms:null,max_ms:null});
  assert.doesNotMatch(opened.stdout+opened.stderr,/F-22446688|offline-summary|fixture-private-|\d{13}/);
  assert.equal(readFileSync(index,'utf8'),original);
  const baseline=f.run('--timings','--since','1h');
  assert.equal(JSON.parse(baseline.stdout).binding,'offline-summary');
  assert.equal(f.run('--timings','--share','--watch').status,1);
  assert.equal(f.run('--share','--since','1h').status,1);
  assert.equal(f.run('--timings','--share','--receipt','F-2244668801').status,1);
});

test('task timing summary distinguishes unavailable medians from zero milliseconds',t=>{
  const f=fixture(t);
  const absent=f.run('--timings');
  assert.equal(absent.status,0,absent.stderr);
  const d=JSON.parse(absent.stdout);
  assert.equal(d.source,'not_created');
  assert.equal(d.confirmed_records,0);
  for(const stage of Object.values(d.timings_ms))assert.deepEqual(stage,{samples:0,p50_ms:null,p95_ms:null,max_ms:null});
  assert.equal(f.run('--timings','--receipt','F-1000000001').status,1);
  assert.equal(f.run('--timings','--limit','2').status,1);
});

test('local task-queue filters before limiting, preserves total counts and does not open other bindings', t=>{
  const f=fixture(t);
  const empty=f.run('--state','attention');
  assert.equal(empty.status,0,empty.stderr);
  assert.equal(JSON.parse(empty.stdout).matched,0);
  const rows=[
    {receipt:'F-AAAAAA0101',state:'waiting',expiresAt:0},
    {receipt:'F-BBBBBB0102',state:'failed',jobToken:'fixture-private-job'},
    {receipt:'F-CCCCCC0103',state:'unknown',conversation:'fixture-private-chat'},
    {receipt:'F-DDDDDD0104',state:'running'},
    {receipt:'F-EEEEEE0105',state:'confirmed'},
    {receipt:'F-FFFFFF0106',state:'sending'},
  ];
  const original=JSON.stringify(rows);
  const path=f.seed('offline-summary',original);
  f.seed('default',JSON.stringify([{receipt:'F-FACEDA1010',state:'unknown'}]));
  function queue(...args){
    const r=f.run(...args);
    assert.equal(r.status,0,r.stderr);
    assert.doesNotMatch(r.stdout+r.stderr,/fixture-private-|FACEDA1010/);
    return JSON.parse(r.stdout);
  }
  const a=queue('--state','attention','--limit','1');
  assert.equal(a.filter,'attention');
  assert.equal(a.matched,3);
  assert.equal(a.total,6);
  assert.equal(a.counts.confirmed,1);
  assert.deepEqual(a.recent,[{receipt:rows[2].receipt,state:'unknown'}]);
  const active=queue('--state','active');
  assert.deepEqual(active.recent.map(x=>x.receipt),[rows[5].receipt,rows[3].receipt]);
  assert.deepEqual(queue('--state','failed').recent,[{receipt:rows[1].receipt,state:'failed'}]);
  assert.equal(f.run('--state','garbage').status,1);
  assert.equal(f.run('--state','active','--receipt',rows[3].receipt).status,1);
  assert.equal(f.run('--state','attention','--timings').status,1);
  assert.equal(readFileSync(path,'utf8'),original);
});

test('task-queue watch emits only changed selected-binding views, including time-only expiry', {timeout:11500},async t=>{
  const f=fixture(t);
  const task={receipt:'F-ABEDEF0101',state:'waiting',expiresAt:Date.now()+60000,text:'fixture-private-task'};
  const p=f.seed('offline-summary',JSON.stringify([task]));
  f.seed('default',JSON.stringify([{receipt:'F-ABCDEFA123',state:'running',jobToken:'fixture-private-unrelated'}]));
  const child=f.watch('--watch','--state','active','--limit','1');
  const closed=once(child,'close');
  closed.catch(()=>{});
  let output='',error='';
  child.stdout.setEncoding('utf8').on('data',part=>{output+=part;});
  child.stderr.setEncoding('utf8').on('data',part=>{error+=part;});
  function lines(){ return output.split('\n').slice(0,-1).filter(Boolean); }
  async function snapshot(count){
    const deadline=Date.now()+5300;
    while(lines().length<count && child.exitCode===null && Date.now()<deadline) await delay(25);
    assert.equal(lines().length,count,error || output);
    return JSON.parse(lines()[count-1]);
  }
  try {
    const first=await snapshot(1);
    assert.equal(first.recent[0].state,'waiting');
    await delay(1150);
    assert.equal(lines().length,1,'no repeated output while state is unchanged');
    const changed=JSON.stringify([{...task,state:'running',expiresAt:Date.now()+2500}]);
    assert.equal(readFileSync(p,'utf8').length,changed.length,'same-size update must not look static');
    writeFileSync(p,changed);
    const second=await snapshot(2);
    assert.equal(second.recent[0].state,'running');
    const third=await snapshot(3);
    assert.equal(third.matched,0,'cached ledger still reflects a time-only expiry');
    assert.equal(third.counts.expired,1);
    assert.equal(readFileSync(p,'utf8'),changed);
    assert.doesNotMatch(output+error,/fixture-private-|ABCDEFA123/);
  } finally {
    if(child.exitCode===null && child.signalCode===null) child.kill();
    await closed;
  }
});

test('recent task windows exclude older and untrusted clocks before calculating statuses or latency',t=>{
  const f=fixture(t);
  const now=Date.now();
  const recent=now-20*60000, older=now-3*3600000;
  const rows=[
    {receipt:'F-AAAAAB1101',state:'confirmed',acceptedAt:older,submittedAt:older+1000,confirmedAt:older+90000},
    {receipt:'F-BBBBBA1102',state:'confirmed',acceptedAt:recent,submittedAt:recent+1500,confirmedAt:recent+2000},
    {receipt:'F-CCCCCA1103',state:'waiting',acceptedAt:recent+3000,expiresAt:now+20000},
    {receipt:'F-DDDDDA1104',state:'failed',text:'fixture-private-undated'},
    {receipt:'F-EEEEEA1105',state:'confirmed',acceptedAt:now+600000,submittedAt:now+650000,confirmedAt:now+660000},
  ];
  const raw=JSON.stringify(rows);
  const path=f.seed('offline-summary',raw);
  function run(...args){
    const r=f.run(...args);
    assert.equal(r.status,0,r.stderr);
    assert.doesNotMatch(r.stdout+r.stderr,/AAAAAB1101|DDDDDA1104|EEEEEA1105|fixture-private-/);
    return JSON.parse(r.stdout);
  }
  const window={lookback_ms:3600000,retained_records:5,in_window_records:2,undated_records:2};
  const timing=run('--timings','--since','1h');
  assert.deepEqual(timing.time_window,window);
  assert.equal(timing.confirmed_records,1);
  assert.deepEqual(timing.timings_ms.accepted_to_confirmed,{samples:1,p50_ms:2000,p95_ms:2000,max_ms:2000});
  const active=run('--state','active','--since','60m','--limit','1');
  assert.deepEqual(active.time_window,window);
  assert.equal(active.total,2);
  assert.equal(active.matched,1);
  assert.deepEqual(active.recent,[{receipt:rows[2].receipt,state:'waiting'}]);
  assert.equal(f.run('--since','31d').status,1);
  assert.equal(f.run('--since','0h').status,1);
  assert.equal(f.run('--since','1h','--receipt',rows[1].receipt).status,1);
  assert.equal(readFileSync(path,'utf8'),raw);
});

test('task-queue wait emits one selected receipt after the existing task is confirmed', {timeout:8500}, async t=>{
  const f=fixture(t);
  const task={receipt:'F-AAAAAA1111',state:'sending',acceptedAt:Date.now()-2000,text:'fixture-private-text'};
  const path=f.seed('offline-summary',JSON.stringify([task]));
  f.seed('default',JSON.stringify([{...task,state:'failed',text:'fixture-private-other-binding'}]));
  const child=f.watch('--receipt',task.receipt,'--wait','4');
  const closed=once(child,'close');
  closed.catch(()=>{});
  let stdout='',stderr='';
  child.stdout.setEncoding('utf8').on('data',part=>{stdout+=part;});
  child.stderr.setEncoding('utf8').on('data',part=>{stderr+=part;});
  try {
    await delay(300);
    assert.equal(child.exitCode,null,stderr || stdout);
    assert.equal(stdout,'','wait does not stream intermediate snapshots');
    const completed=JSON.stringify([{...task,state:'confirmed',submittedAt:Date.now()-1000,confirmedAt:Date.now()}]);
    writeFileSync(path,completed);
    const [status]=await closed;
    assert.equal(status,0,stderr || stdout);
    const result=JSON.parse(stdout);
    assert.equal(result.ok,true);
    assert.equal(result.task.receipt,task.receipt);
    assert.equal(result.task.state,'confirmed');
    assert.doesNotMatch(stdout+stderr,/fixture-private-/);
    assert.equal(readFileSync(path,'utf8'),completed);
  } finally {
    if(child.exitCode===null && child.signalCode===null) child.kill();
    await closed;
  }
});

test('task-queue wait distinguishes uncertainty, timeout and no matching receipt without resending', t=>{
  const f=fixture(t);
  const receipt='F-AAAAAA1122';
  const task={receipt,state:'unknown',fromUser:'fixture-private-owner',file_path:'/fixture-private-file'};
  f.seed('offline-summary',JSON.stringify([task]));
  const unknown=f.run('--receipt',receipt,'--wait','1');
  assert.equal(unknown.status,1,unknown.stdout+unknown.stderr);
  let result=JSON.parse(unknown.stdout);
  assert.equal(result.ok,false);
  assert.equal(result.error,'task_not_confirmed');
  assert.equal(result.task.state,'unknown');
  assert.doesNotMatch(unknown.stdout+unknown.stderr,/fixture-private-/);
  const waiting=JSON.stringify([{...task,state:'waiting',expiresAt:Date.now()+60000}]);
  const path=f.seed('offline-summary',waiting);
  const start=performance.now();
  const timeout=f.run('--receipt',receipt,'--wait','1');
  assert.equal(timeout.status,2,timeout.stdout+timeout.stderr);
  assert.ok(performance.now()-start>=850,'a still-pending task is actually observed until the deadline');
  result=JSON.parse(timeout.stdout);
  assert.equal(result.error,'task_wait_timeout');
  assert.equal(result.task.state,'waiting');
  assert.equal(readFileSync(path,'utf8'),waiting);
  const missing=f.run('--receipt','F-7888899999','--wait','1');
  assert.equal(missing.status,1);
  assert.equal(JSON.parse(missing.stdout).error,'task_not_found');
  for(const args of [['--wait','1'],['--receipt',receipt,'--wait','0'],['--receipt',receipt,'--wait','601'],['--receipt',receipt,'--watch','--wait','1']]){
    const invalid=f.run(...args);
    assert.equal(invalid.status,1);
    assert.match(invalid.stderr,/Use task-queue/);
  }
});

test('one selected claim refuses duplicate local task identities',t=>{
  const f=fixture(t);
  const task={id:'2270-private-fixture-identity',receipt:'F-2270123456',jobToken:'99d810e8-b746-4af1-b009-0058af12d111',state:'waiting',expiresAt:Date.now()+300000};
  const text=JSON.stringify([task,{...task,receipt:'F-2270987654'}]);
  const journal=f.seed('offline-summary',text);
  writeFileSync(join(dirname(journal),task.id+'.claim.json'),JSON.stringify({receipt:task.receipt,job_token:task.jobToken}));
  const result=f.run('--receipt',task.receipt,'--claim-state');
  assert.equal(result.status,0,result.stderr);
  assert.equal(JSON.parse(result.stdout).task.local_claim,'unverified');
  assert.doesNotMatch(result.stdout+result.stderr,/private-fixture-identity|99d810e8|2270987654/);
  assert.equal(readFileSync(journal,'utf8'),text);
});

test('task-queue can verify one local claim marker without printing private job identity or implying execution',t=>{
  const f=fixture(t), now=Date.now();
  const receipt='F-1234567890', ended='F-ABCDEF0000', id='1207-fixture-private-owner';
  const jobToken='99d810e8-b746-4af1-b009-0058af12d111';
  const record={id,receipt,jobToken,state:'waiting',expiresAt:now+300000};
  const bad='F-ABCDEF0011', badId='1209-fixture-private-owner';
  const rows=[record,{...record,receipt:ended,id:'1208-fixture-private-owner',expiresAt:now-1},{...record,id:badId,receipt:bad}];
  const journal=f.seed('offline-summary',JSON.stringify(rows));
  const anotherJournal=f.seed('default',JSON.stringify([record]));
  const marker=join(dirname(journal),id+'.claim.json');
  const otherMarker=join(dirname(anotherJournal),id+'.claim.json');
  mkdirSync(join(dirname(journal),badId+'.claim.json'));
  const payload=JSON.stringify({receipt,job_token:jobToken});
  writeFileSync(otherMarker,payload);
  function claim(expected,target=receipt){
    const cli=f.run('--receipt',target,'--claim-state');
    assert.equal(cli.status,0,cli.stderr);
    const view=JSON.parse(cli.stdout).task;
    assert.equal(view.local_claim,expected);
    assert.equal(view.state,target===ended?'expired':'waiting');
    assert.doesNotMatch(cli.stdout+cli.stderr,/fixture-private-|99d810e8|claim\.json|job_token/);
  }
  claim('not_claimed');
  writeFileSync(marker,JSON.stringify({receipt,job_token:'old-fixture-mismatched-token'}));
  claim('unverified');
  writeFileSync(marker,payload);
  claim('claimed_locally');
  claim('not_applicable',ended);
  claim('unverified',bad);
  assert.equal(readFileSync(marker,'utf8'),payload);
  assert.equal(readFileSync(otherMarker,'utf8'),payload);
  assert.equal(readFileSync(journal,'utf8'),JSON.stringify(rows));
  assert.equal(Object.hasOwn(JSON.parse(f.run('--receipt',receipt).stdout).task,'local_claim'),false);
  assert.equal(f.run('--claim-state').status,1);
  assert.equal(f.run('--receipt',receipt,'--claim-state','--wait','1').status,1);
});

test('task-queue can follow one local claim marker without a journal rewrite', {timeout:8500},async t=>{
  const f=fixture(t);
  const record={id:'3411-fixture-private-owner',receipt:'F-3456789ABC',jobToken:'99d810e8-b746-4af1-b009-0058af12d111',state:'waiting',expiresAt:Date.now()+300000};
  const original=JSON.stringify([record]);
  const journal=f.seed('offline-summary',original);
  const other=f.seed('default',original);
  const proof=JSON.stringify({receipt:record.receipt,job_token:record.jobToken});
  writeFileSync(join(dirname(other),record.id+'.claim.json'),proof);
  const child=f.watch('--receipt',record.receipt,'--claim-state','--watch');
  const closed=once(child,'close'); closed.catch(()=>{});
  let out='',err='';
  child.stdout.setEncoding('utf8').on('data',x=>{out+=x;});
  child.stderr.setEncoding('utf8').on('data',x=>{err+=x;});
  const rows=()=>out.split(/\r?\n/).slice(0,-1).filter(Boolean).map(x=>JSON.parse(x));
  async function observed(count){
    const end=Date.now()+3500;
    while(Date.now()<end&&child.exitCode===null){if(rows().length>=count)return rows().at(-1);await delay(25);}
    assert.fail(err || 'did not see the claim snapshot');
  }
  try {
    assert.equal((await observed(1)).task.local_claim,'not_claimed');
    writeFileSync(join(dirname(journal),record.id+'.claim.json'),proof);
    assert.equal((await observed(2)).task.local_claim,'claimed_locally');
    assert.equal(rows().at(-1).task.state,'waiting','proof of claim is not proof of running');
    assert.equal(readFileSync(journal,'utf8'),original);
    assert.doesNotMatch(out+err,/fixture-private|job_token|99d810e8/);
  } finally {if(child.exitCode===null&&child.signalCode===null)child.kill();await closed;}
});

test('task-queue reads one stable bounded journal snapshot and refuses changed read evidence',t=>{
  const rows=JSON.stringify([{receipt:'F-ABCDEF0066',state:'waiting'}]);
  const stable=fixture(t,'bounded-only');
  const stablePath=stable.seed('offline-summary',rows);
  const read=stable.run();
  assert.equal(read.status,0,read.stderr+read.stdout);
  assert.equal(JSON.parse(read.stdout).total,1);
  assert.equal(readFileSync(stablePath,'utf8'),rows);
  const concurrent=fixture(t,'mutate');
  const changedPath=concurrent.seed('offline-summary',rows);
  const rejected=concurrent.run();
  assert.equal(rejected.status,1,rejected.stderr+rejected.stdout);
  assert.equal(JSON.parse(rejected.stdout).error,'task_journal_unavailable');
  assert.equal(readFileSync(changedPath,'utf8'),rows+' ');
  assert.doesNotMatch(rejected.stdout+rejected.stderr,/ABCDEF0066|unbounded file evidence read|fixture-private-token/);
});

test('task-queue reports aggregate claim evidence without exposing any task or inspecting another binding',t=>{
  const f=fixture(t), now=Date.now();
  const claims=f.run('--claims');
  assert.equal(claims.status,0,claims.stderr);
  assert.deepEqual(JSON.parse(claims.stdout),{ok:true,binding:'offline-summary',source:'not_created',
    claim_summary:{eligible_records:0,claimed_locally:0,not_claimed:0,unverified:0}});
  const base={state:'waiting',expiresAt:now+300000,jobToken:'99d810e8-b746-4af1-b009-0058af12d111'};
  const row=(i,extra)=>({...base,id:'fixture-private-task-'+i,receipt:'F-ABCDEF000'+i,...extra});
  const rows=[row(1),row(2),row(3),row(4,{expiresAt:now-1}),row(5,{state:'confirmed'}),
    row(6,{id:'fixture-private-duplicated'}),row(7,{id:'fixture-private-duplicated'})];
  const journal=f.seed('offline-summary',JSON.stringify(rows));
  const another=f.seed('default',JSON.stringify([row(2)]));
  const marker=i=>join(dirname(journal),rows[i-1].id+'.claim.json');
  const proof=x=>JSON.stringify({receipt:x.receipt,job_token:x.jobToken});
  writeFileSync(marker(1),proof(rows[0]));
  writeFileSync(marker(3),JSON.stringify({receipt:rows[2].receipt,job_token:'fixture-private-bad'}));
  writeFileSync(marker(6),proof(rows[5]));
  writeFileSync(join(dirname(another),rows[1].id+'.claim.json'),proof(rows[1]));
  const state=f.run('--claims');
  assert.equal(state.status,0,state.stderr);
  assert.deepEqual(JSON.parse(state.stdout),{ok:true,binding:'offline-summary',source:'local_journal',
    claim_summary:{eligible_records:5,claimed_locally:1,not_claimed:1,unverified:3}});
  assert.doesNotMatch(state.stdout+state.stderr,/ABCDEF|fixture-private-|99d810e8|job_token/);
  assert.equal(readFileSync(marker(1),'utf8'),proof(rows[0]));
  assert.equal(readFileSync(journal,'utf8'),JSON.stringify(rows));
  for(const flags of [['--watch'],['--state','active'],['--limit','15'],['--receipt',rows[0].receipt],['--timings'],['--since','10m']])
    assert.equal(f.run('--claims',...flags).status,1);
});

test('claim ages describe only bounded verified local acceptance timestamps',t=>{
  const f=fixture(t),now=Date.now();
  const base={state:'waiting',expiresAt:now+300000,jobToken:'99d810e8-b746-4af1-b009-0058af12d111'};
  const row=(i,age,extra={})=>({...base,id:'fixture-private-'+i,receipt:'F-ABCDEFA00'+i,acceptedAt:now-age,...extra});
  const rows=[row(1,47000),row(2,26000),row(3,0,{acceptedAt:now+20000}),row(4,333000,{expiresAt:now-1}),row(5,400000,{state:'confirmed'}),row(6,78000)];
  const journal=f.seed('offline-summary',JSON.stringify(rows));
  const saved=JSON.stringify({receipt:rows[0].receipt,job_token:rows[0].jobToken});
  writeFileSync(join(dirname(journal),rows[0].id+'.claim.json'),saved);
  writeFileSync(join(dirname(journal),rows[5].id+'.claim.json'),'{}');
  const r=f.run('--claims','--ages');
  assert.equal(r.status,0,r.stderr);
  const s=JSON.parse(r.stdout).claim_summary;
  assert.equal(s.eligible_records,4);assert.equal(s.not_claimed,2);
  assert.equal(s.undated_eligible_records,1);
  for(const [key,baseline] of [['oldest_not_claimed_ms',26000],['oldest_claimed_locally_ms',47000],['oldest_unverified_ms',78000]])
    assert.ok(s[key]>=baseline&&s[key]<baseline+6000,key+': '+s[key]);
  assert.doesNotMatch(r.stdout+r.stderr,/fixture-private|99d810e8|F-ABCDEFA/);
  assert.equal(readFileSync(journal,'utf8'),JSON.stringify(rows));
  assert.equal(f.run('--ages').status,1);
  assert.equal(Object.hasOwn(JSON.parse(f.run('--claims').stdout).claim_summary,'oldest_not_claimed_ms'),false);
});

test('a cooperating local worker can report a heartbeat without touching chat, and operators can check it without writing',t=>{
  const f=fixture(t);
  const heartbeat=f.heartbeat;
  assert.equal(heartbeat().status,1);
  assert.match(heartbeat().stderr,/file_worker_binding_not_initialized/);
  const before=heartbeat('--check');
  assert.equal(before.status,1,before.stderr);
  assert.deepEqual(JSON.parse(before.stdout),{ok:false,binding:'offline-summary',state:'not_reported',max_age_ms:60000});
  assert.ok(!readdirSync(f.root).includes('bindings'));
  const other=f.seed('default','[]');
  const foreign=join(dirname(dirname(other)),'worker-heartbeat.json');
  writeFileSync(foreign,JSON.stringify({version:1,reported_at_ms:Date.now()}));
  assert.equal(JSON.parse(heartbeat('--check').stdout).state,'not_reported');
  const journal=f.seed('offline-summary','[]');
  const selected=join(dirname(dirname(journal)),'worker-heartbeat.json');
  const written=heartbeat();
  assert.equal(written.status,0,written.stderr);
  assert.deepEqual(JSON.parse(written.stdout),{ok:true,binding:'offline-summary',state:'reported_locally'});
  const saved=readFileSync(selected,'utf8');
  const recent=heartbeat('--check','--max-age','30');
  assert.equal(recent.status,0,recent.stderr);
  const view=JSON.parse(recent.stdout);
  assert.equal(view.state,'fresh');
  assert.equal(view.max_age_ms,30000);
  assert.ok(view.age_ms>=0 && view.age_ms<30000);
  assert.equal(readFileSync(selected,'utf8'),saved);
  writeFileSync(selected,JSON.stringify({version:1,reported_at_ms:Date.now()-90000}));
  assert.equal(JSON.parse(heartbeat('--check').stdout).state,'stale');
  assert.equal(heartbeat('--check').status,1);
  for(const contents of ['{"fixture-private-damaged":',JSON.stringify({version:1,reported_at_ms:Date.now()+600000})]){
    writeFileSync(selected,contents);
    const broken=heartbeat('--check');
    assert.equal(broken.status,1,broken.stderr);
    assert.equal(JSON.parse(broken.stdout).state,'unverified');
    assert.doesNotMatch(broken.stdout+broken.stderr,/fixture-private|reported_at_ms|worker-heartbeat\.json/);
    assert.equal(readFileSync(selected,'utf8'),contents);
  }
  assert.equal(heartbeat('--max-age','20').status,1);
  assert.equal(heartbeat('--check','--max-age','0').status,1);
  assert.equal(readFileSync(journal,'utf8'),'[]');
});

test('worker heartbeat wait is read-only and resolves only on a fresh local signal or timeout', {timeout:12000},async t=>{
  const f=fixture(t);
  const missing=f.heartbeat('--check','--wait','1');
  assert.equal(missing.status,1);
  assert.deepEqual(JSON.parse(missing.stdout),{ok:false,state:'not_reported',max_age_ms:60000,binding:'offline-summary',wait_timed_out:true});
  assert.equal(f.heartbeat('--wait','1').status,1);
  const journal=f.seed('offline-summary','[]'), beacon=join(dirname(dirname(journal)),'worker-heartbeat.json');
  assert.equal(existsSync(beacon),false);
  const child=f.watchHeartbeat('--check','--wait','5'), result=once(child,'close');
  let out='',err='';
  child.stdout.setEncoding('utf8').on('data',s=>{out+=s;});child.stderr.setEncoding('utf8').on('data',s=>{err+=s;});
  try{
    await delay(300);assert.equal(child.exitCode,null,err);assert.equal(out,'');assert.equal(existsSync(beacon),false);
    const report=f.heartbeat();assert.equal(report.status,0,report.stderr);
    const body=readFileSync(beacon,'utf8');
    const [code]=await result;assert.equal(code,0,err);
    const waited=JSON.parse(out);assert.equal(waited.state,'fresh');assert.equal(waited.ok,true);
    assert.equal(Object.hasOwn(waited,'wait_timed_out'),false);
    assert.equal(readFileSync(beacon,'utf8'),body);
  }finally{if(child.exitCode===null&&child.signalCode===null)child.kill();await result;}
});
