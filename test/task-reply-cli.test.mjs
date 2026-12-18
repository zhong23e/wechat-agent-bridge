import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn,spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { existsSync,mkdirSync,mkdtempSync,readFileSync,readdirSync,realpathSync,rmSync,writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname,join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolveBindingPaths } from '../src/bindings.mjs';
import { writeFileAtomic } from '../src/fs-utils.mjs';

const task='1207-offline-user';
const receipt='F-ABCDEF1234';
const jobToken='99d810e8-b746-4af1-b009-0058af12d111';

function fixture(t,overrides={},traceClaims=false){
  const parent=realpathSync(tmpdir());
  const root=mkdtempSync(join(parent,'wechat-task-reply-'));
  t.after(()=>{
    assert.equal(dirname(realpathSync(root)),parent);
    rmSync(root,{recursive:true,force:true,maxRetries:10,retryDelay:30});
  });
  const binding=resolveBindingPaths({repoDir:root,binding:'offline-agent'});
  const dir=join(root,'custom-files');
  const inbox=join(dir,'inbox');
  const outbox=join(dir,'outbox');
  const journal=join(binding.runDir,'file-delivery');
  for(const path of [inbox,outbox,journal])mkdirSync(path,{recursive:true});
  const artifact=join(root,'fixture-private-artifact.txt');
  writeFileSync(artifact,'fixture-private artifact contents');
  writeFileSync(join(inbox,task+'.json'),JSON.stringify({
    message_id:1207,from_user_id:'offline-user',text:'fixture-private inbound message',context_token:'fixture-private-context',
    file_task:{receipt,job_token:jobToken},
  }));
  const index=join(journal,'index.json');
  writeFileSync(index,JSON.stringify([{
    id:task,receipt,jobToken,fromUser:'offline-user',state:'waiting',expiresAt:Date.now()+300000,...overrides,
  }]));
  const guard=join(root,'guard.cjs');
  const traceFile=join(root,'claim-fs-counters.txt');
  writeFileSync(guard,[
    "const fs=require('node:fs'); const read=fs.readFileSync;",
    "fs.readFileSync=(name,...args)=>{",
    "  if(String(name)===process.env.FIXTURE_ARTIFACT || String(name).endsWith('.relay-token')) throw Error('unexpected secret or artifact content read');",
    "  return read(name,...args);",
    "};",
    "const trace=process.env.FIXTURE_CLAIM_TRACE;",
    "if (trace) {",
    "  const open=fs.openSync, write=fs.writeFileSync, path=require('node:path');",
    "  let inboxReads=0,draftWrites=0;",
    "  fs.openSync=(name,...args)=>{if(typeof name==='string' && path.basename(path.dirname(name))==='inbox')inboxReads++;return open(name,...args);};",
    "  fs.writeFileSync=(name,...args)=>{if(String(name).endsWith('.draft'))draftWrites++;return write(name,...args);};",
    "  process.once('exit',()=>write(trace,JSON.stringify({inboxReads,draftWrites})));",
    "}",
    "require('node:module').syncBuiltinESMExports();",
    "globalThis.fetch=()=>{throw Error('unexpected external operation');};",
  ].join('\n'));
  const entry=fileURLToPath(new URL('../scripts/task-reply.mjs',import.meta.url));
  const env={...process.env,NODE_OPTIONS:'',BINDING:'offline-agent',FILE_BRIDGE_DIR:dir,
    FIXTURE_ARTIFACT:artifact,FIXTURE_CLAIM_TRACE:traceClaims?traceFile:'',RELAY_URL:'http://unavailable.invalid',RELAY_TOKEN:'fixture-unused-token'};
  const options={cwd:root,windowsHide:true,timeout:8500,env};
  const run=(...args)=>spawnSync(process.execPath,['-r',guard,entry,...args],{...options,encoding:'utf8'});
  async function start(...args){
    const child=spawn(process.execPath,['-r',guard,entry,...args],options);
    let stdout='',stderr='';
    child.stdout.setEncoding('utf8').on('data',s=>{stdout+=s;});
    child.stderr.setEncoding('utf8').on('data',s=>{stderr+=s;});
    const [status]=await once(child,'close');
    return {status,stdout,stderr};
  }
  return {binding,run,start,artifact,outbox,index,traceFile,dest:join(outbox,task+'.reply.json')};
}

test('task-reply CLI publishes a verified local task without reading an attachment or claiming delivery', t=>{
  const f=fixture(t);
  const before=readFileSync(f.index,'utf8');
  const result=f.run('--task',task+'.json','--text','offline response','--file',f.artifact);
  assert.equal(result.status,0,result.stderr);
  assert.deepEqual(JSON.parse(result.stdout),{ok:true,state:'queued_locally',receipt,binding:'offline-agent'});
  assert.doesNotMatch(result.stdout+result.stderr,/fixture-private|offline-user|job_token|99d810e8/);
  assert.deepEqual(JSON.parse(readFileSync(f.dest,'utf8')),{text:'offline response',file_path:f.artifact});
  assert.deepEqual(readdirSync(f.outbox),[task+'.reply.json']);
  assert.equal(readFileSync(f.index,'utf8'),before);
});

test('task-reply CLI may queue one result using the visible receipt in the exact binding',t=>{
  const f=fixture(t);
  const before=readFileSync(f.index,'utf8');
  assert.match(f.run('--receipt',receipt,'--task',task,'--text','offline ambiguous').stderr,/invalid_reply_arguments/);
  assert.match(f.run('--receipt','F-000000BEEF','--text','offline wrong receipt').stderr,/task_not_pending/);
  assert.equal(f.run('--receipt',receipt,'--binding','offline-other','--text','offline wrong binding').status,1);
  const duplicate=JSON.parse(before);
  duplicate.push({...duplicate[0],id:'other-local-task'});
  writeFileSync(f.index,JSON.stringify(duplicate));
  assert.match(f.run('--receipt',receipt,'--text','offline ambiguous receipt').stderr,/task_receipt_ambiguous/);
  assert.deepEqual(readdirSync(f.outbox),[]);
  writeFileSync(f.index,before);
  const result=f.run('--receipt',receipt.toLowerCase(),'--text','offline keyed result');
  assert.equal(result.status,0,result.stderr);
  assert.deepEqual(JSON.parse(result.stdout),{ok:true,state:'queued_locally',receipt,binding:'offline-agent'});
  assert.doesNotMatch(result.stdout+result.stderr,/offline-user|job_token|99d810e8/);
  assert.match(f.run('--receipt',receipt,'--text','offline attempted overwrite').stderr,/reply_already_published/);
  assert.deepEqual(JSON.parse(readFileSync(f.dest,'utf8')),{text:'offline keyed result'});
  assert.equal(readFileSync(f.index,'utf8'),before);
});

test('task lifecycle CLI may queue precise progress and failure by the visible receipt',t=>{
  const f=fixture(t);
  const original=readFileSync(f.index,'utf8');
  const result=f.run('started','--receipt',receipt.toLowerCase());
  assert.equal(result.status,0,result.stderr);
  assert.deepEqual(JSON.parse(result.stdout),{ok:true,state:'started_locally',receipt,binding:'offline-agent'});
  assert.equal(f.run('started','--receipt',receipt).status,0,'same local progress is idempotent');
  assert.match(f.run('started','--receipt',receipt,'--task',task).stderr,/invalid_started_arguments/);
  const failure=fixture(t);
  assert.match(failure.run('failed','--receipt',receipt,'--binding','wrong-agent').stderr,/task_not_pending/);
  const saved=readFileSync(failure.index,'utf8');
  const journal=JSON.parse(saved);
  writeFileSync(failure.index,JSON.stringify([...journal,{...journal[0],id:'other-local-task'}]));
  assert.match(failure.run('failed','--receipt',receipt).stderr,/task_receipt_ambiguous/);
  assert.deepEqual(readdirSync(failure.outbox),[]);
  writeFileSync(failure.index,saved);
  const queued=failure.run('failed','--receipt',receipt);
  assert.equal(queued.status,0,queued.stderr);
  assert.deepEqual(JSON.parse(queued.stdout),{ok:true,state:'failure_queued_locally',receipt,binding:'offline-agent'});
  assert.doesNotMatch(queued.stdout+queued.stderr,/job_token|99d810e8|offline-user/);
  assert.deepEqual(JSON.parse(readFileSync(failure.dest,'utf8')),{task_failure:true,receipt,job_token:jobToken});
  assert.match(failure.run('failed','--receipt',receipt).stderr,/reply_already_published/);
  assert.match(failure.run('canceled','--receipt',receipt,'--check').stderr,/invalid_canceled_arguments/);
  assert.equal(readFileSync(f.index,'utf8'),original);
});

test('task-reply rejects an empty plain-text response without consuming its result slot',t=>{
  const f=fixture(t);
  const before=readFileSync(f.index,'utf8');
  const blank=f.run('--receipt',receipt,'--text','   ');
  assert.equal(blank.status,1,blank.stderr);
  assert.match(blank.stderr,/empty_reply_text/);
  assert.equal(existsSync(f.dest),false);
  const message='  offline formatted result  ';
  const valid=f.run('--receipt',receipt,'--text',message);
  assert.equal(valid.status,0,valid.stderr);
  assert.deepEqual(JSON.parse(readFileSync(f.dest,'utf8')),{text:message});
  assert.equal(readFileSync(f.index,'utf8'),before);
});

test('task-reply CLI rejects untrusted or ended jobs without writing a reply', t=>{
  for(const record of [{jobToken:'different-binding-job-token'},{state:'stopped'},{expiresAt:0}]){
    const f=fixture(t,record);
    const result=f.run('--task',task,'--text','offline');
    assert.equal(result.status,1);
    assert.match(result.stderr,/task_not_pending/);
    assert.equal(existsSync(f.dest),false);
  }
  const f=fixture(t);
  assert.match(f.run('--task','../'+task,'--text','offline').stderr,/invalid_task_name/);
  assert.match(f.run('--task',task,'--file',f.artifact+'.missing').stderr,/media_source_unavailable/);
  assert.deepEqual(readdirSync(f.outbox),[]);
});

test('two real task-reply CLI writers cannot overwrite the first published reply', {timeout:12000}, async t=>{
  const f=fixture(t);
  const results=await Promise.all(['first fixture','second fixture'].map(text=>f.start('--task',task,'--text',text)));
  assert.deepEqual(results.map(r=>r.status).sort(),[0,1]);
  assert.match(results.find(r=>r.status===1).stderr,/reply_already_published/);
  const payload=JSON.parse(readFileSync(f.dest,'utf8'));
  assert.equal(payload.text,results[0].status===0?'first fixture':'second fixture');
  assert.deepEqual(readdirSync(f.outbox),[task+'.reply.json']);
});

test('task-started CLI publishes one authenticated running signal without adding a reply', t=>{
  const f=fixture(t);
  const progress=join(f.outbox,task+'.progress.json');
  const result=f.run('started','--task',task);
  assert.equal(result.status,0,result.stderr);
  assert.deepEqual(JSON.parse(result.stdout),{ok:true,state:'started_locally',receipt,binding:'offline-agent'});
  assert.doesNotMatch(result.stdout+result.stderr,/job_token|99d810e8/);
  const expected={receipt,job_token:jobToken,state:'running'};
  assert.deepEqual(JSON.parse(readFileSync(progress,'utf8')),expected);
  const repeat=f.run('started','--task',task+'.json');
  assert.equal(repeat.status,0);
  assert.deepEqual(readdirSync(f.outbox),[task+'.progress.json']);
  const final=JSON.stringify({...expected,state:'failed'});
  writeFileSync(progress,final);
  const ignored=f.run('started','--task',task);
  assert.equal(ignored.status,1);
  assert.match(ignored.stderr,/progress_already_published/);
  assert.equal(readFileSync(progress,'utf8'),final);
  assert.equal(existsSync(f.dest),false);
});

test('local failure and answer race for one terminal outbox slot, never both', {timeout:12000},async t=>{
  const f=fixture(t);
  const rejected=f.run('failed','--task',task,'--text','private local error');
  assert.equal(rejected.status,1);
  assert.doesNotMatch(rejected.stdout+rejected.stderr,/private local error/);
  const [failure,success]=await Promise.all([f.start('failed','--task',task),f.start('--task',task,'--text','ordinary answer')]);
  assert.deepEqual([failure.status,success.status].sort(),[0,1]);
  const winner=failure.status===0?failure:success;
  const loser=failure.status===0?success:failure;
  assert.match(loser.stderr,/reply_already_published/);
  assert.equal(JSON.parse(winner.stdout).state,failure.status===0?'failure_queued_locally':'queued_locally');
  assert.doesNotMatch(winner.stdout+loser.stderr,/job_token|99d810e8|fixture-private/);
  assert.deepEqual(JSON.parse(readFileSync(f.dest,'utf8')),failure.status===0
    ? {task_failure:true,receipt,job_token:jobToken} : {text:'ordinary answer'});
  assert.deepEqual(readdirSync(f.outbox),[task+'.reply.json']);
});

test('task-failed CLI cannot change stopped or uncertain task states',t=>{
  for(const state of ['stopped','canceled','sending','unknown','confirmed']){
    const f=fixture(t,{state});
    const result=f.run('failed','--task',task);
    assert.equal(result.status,1);
    assert.match(result.stderr,/task_not_pending/);
    assert.deepEqual(readdirSync(f.outbox),[]);
  }
});

test('two file Agents may contend for exactly one claim without reporting either as started', {timeout:12000},async t=>{
  const f=fixture(t);
  const before=readFileSync(f.index,'utf8');
  const flags=['claim','--task',task];
  const results=await Promise.all([f.start(...flags),f.start(...flags)]);
  assert.deepEqual(results.map(r=>r.status).sort(),[0,1]);
  assert.match(results.find(r=>r.status===1).stderr,/task_already_claimed/);
  assert.deepEqual(JSON.parse(results.find(r=>r.status===0).stdout),{ok:true,state:'claimed_locally',receipt,binding:'offline-agent'});
  assert.doesNotMatch(results.map(r=>r.stdout+r.stderr).join(''),/job_token|99d810e8|offline-user|fixture-private/);
  assert.equal(readFileSync(f.index,'utf8'),before);
  assert.deepEqual(readdirSync(f.outbox),[]);
  assert.equal(f.run('claim','--task',task).status,1,'a separate process cannot reclaim unattended work');
  assert.equal(f.run('started','--task',task).status,0,'the winner can then signal actual execution');
  assert.equal(f.run('--task',task,'--text','result').status,0,'legacy completing command still works');
});

test('task claim refuses existing final output, progress, other binding and terminal state',t=>{
  const f=fixture(t);
  assert.match(f.run('claim','--binding','other-agent','--task',task).stderr,/task_not_pending/);
  assert.equal(f.run('--task',task,'--text','definite complete result').status,0);
  assert.match(f.run('claim','--task',task).stderr,/task_has_output/);
  const running=fixture(t);
  assert.equal(running.run('started','--task',task).status,0);
  assert.match(running.run('claim','--task',task).stderr,/task_already_started/);
  const stopped=fixture(t,{state:'stopped'});
  assert.match(stopped.run('claim','--task',task).stderr,/task_not_pending/);
});

test('file Agent CLI can find its active receipt in a valid journal over 2 MiB',t=>{
  const f=fixture(t);
  const rows=JSON.parse(readFileSync(f.index,'utf8'));
  for(let i=0;i<300;i++)rows.push({
    id:(8000+i)+'-owner',state:'confirmed',inputIds:Array.from({length:320},(_,j)=>String(i*1000+j).padStart(25,'7')),
  });
  const body=JSON.stringify(rows);
  assert.ok(Buffer.byteLength(body)>2*1024*1024);
  writeFileSync(f.index,body);
  const result=f.run('--task',task,'--text','verified fixture result');
  assert.equal(result.status,0,result.stderr);
  assert.equal(JSON.parse(result.stdout).receipt,receipt);
  assert.equal(readFileSync(f.index,'utf8'),body);
});

test('file Agent can explicitly confirm the exact stopped task without a public inbox copy', t=>{
  const cancelId='338d10e8-c746-4af1-b009-0058af12d171';
  const wrongId='338d10e8-c746-4af1-b009-0058af12d172';
  const f=fixture(t,{state:'stopped',cancelId});
  const control=join(dirname(f.outbox),'control');
  mkdirSync(control);
  rmSync(join(dirname(f.outbox),'inbox',task+'.json'),{force:true});
  const payload={receipt,job_token:jobToken,cancel_id:cancelId};
  writeFileSync(join(control,task+'.cancel.json'),JSON.stringify(payload));
  writeFileSync(join(f.outbox,task+'.progress.json'),JSON.stringify({receipt,job_token:jobToken,state:'running'}));
  const bad=f.run('canceled','--task',task,'--cancel-id',wrongId);
  assert.equal(bad.status,1);
  assert.match(bad.stderr,/cancel_not_verified/);
  const flags=['canceled','--task',task,'--cancel-id',cancelId];
  for(let i=0;i<2;i++){
    const result=f.run(...flags);
    assert.equal(result.status,0,result.stderr);
    assert.deepEqual(JSON.parse(result.stdout),{ok:true,state:'cancel_confirmation_queued_locally',receipt,binding:'offline-agent'});
    assert.doesNotMatch(result.stdout+result.stderr,/job_token|99d810e8|338d10e8/);
  }
  assert.deepEqual(JSON.parse(readFileSync(join(f.outbox,task+'.cancel-ack.json'),'utf8')),{...payload,state:'canceled'});
  assert.equal(JSON.parse(readFileSync(join(f.outbox,task+'.progress.json'),'utf8')).state,'running');
});

test('local cancel check reports verified progress without writing and refuses ambiguous tasks',t=>{
  const cancelId='338d10e8-c746-4af1-b009-0058af12d171';
  const f=fixture(t,{state:'stopped',cancelId});
  const saved=readFileSync(f.index,'utf8');
  const folder=join(dirname(f.outbox),'control'), ack=join(f.outbox,task+'.cancel-ack.json');
  mkdirSync(folder);rmSync(join(dirname(f.outbox),'inbox',task+'.json'));
  writeFileSync(join(folder,task+'.cancel.json'),JSON.stringify({receipt,job_token:jobToken,cancel_id:cancelId}));
  const check=['canceled','--task',task,'--check'];
  const confirm=['canceled','--task',task,'--cancel-id',cancelId];
  const report=()=>{const r=f.run(...check);assert.equal(r.status,0,r.stderr);assert.doesNotMatch(r.stdout+r.stderr,/job_token|99d810e8|338d10e8/);return JSON.parse(r.stdout);};
  assert.deepEqual(report(),{ok:true,state:'stop_requested',receipt,binding:'offline-agent'});
  assert.equal(existsSync(ack),false);
  assert.equal(f.run(...check,'--cancel-id',cancelId).status,1);
  writeFileSync(f.index,JSON.stringify([...JSON.parse(saved),{...JSON.parse(saved)[0],state:'waiting'}]));
  assert.match(f.run(...check).stderr,/cancel_not_verified/);
  assert.match(f.run(...confirm).stderr,/cancel_not_verified/);
  assert.equal(existsSync(ack),false);
  writeFileSync(f.index,saved);
  assert.equal(f.run(...confirm).status,0);
  assert.equal(report().state,'cancel_confirmation_queued_locally');
  assert.equal(readFileSync(f.index,'utf8'),saved);
  writeFileSync(f.index,JSON.stringify([{...JSON.parse(saved)[0],state:'canceled'}]));
  assert.equal(report().state,'cancel_already_confirmed');
});

test('file Agent cannot confirm a stop for a job that was never stopped', t=>{
  const f=fixture(t);
  const cancelId='338d10e8-c746-4af1-b009-0058af12d171';
  const result=f.run('canceled','--task',task,'--cancel-id',cancelId);
  assert.equal(result.status,1);
  assert.match(result.stderr,/cancel_not_verified/);
  assert.deepEqual(readdirSync(f.outbox),[]);
});

test('task-reply reads an explicit small UTF-8 text file into the one verified reply without printing it',t=>{
  const f=fixture(t);
  const body='fixture-private multiline reply\r\n- escaped "word"\n- path: C:\\fixture\n- emoji: \u{1F31F}\n';
  const draft=join(dirname(f.artifact),'private markdown draft.md');
  writeFileSync(draft,body,'utf8');
  const result=f.run('--task',task,'--text-file',draft,'--file',f.artifact);
  assert.equal(result.status,0,result.stderr);
  assert.deepEqual(JSON.parse(result.stdout),{ok:true,state:'queued_locally',receipt,binding:'offline-agent'});
  assert.doesNotMatch(result.stdout+result.stderr,/fixture-private|private markdown draft|99d810e8/);
  assert.deepEqual(JSON.parse(readFileSync(f.dest,'utf8')),{text:body,file_path:f.artifact});
  assert.deepEqual(readdirSync(f.outbox),[task+'.reply.json']);
  assert.equal(readFileSync(draft,'utf8'),body);
});

test('task-reply text-file fails without creating an outbox entry for ambiguity, unusable or oversized text',t=>{
  const f=fixture(t);
  const root=dirname(f.artifact), blank=join(root,'fixture-private-empty'), large=join(root,'fixture-private-oversized');
  writeFileSync(blank,'   \r\n');
  writeFileSync(large,'x'.repeat(16*1024+1));
  const invalidUtf8=join(root,'fixture-private-not-utf8');
  writeFileSync(invalidUtf8,Buffer.from([0xff,0xfe]));
  for(const [args,expected] of [
    [['--text','inline','--text-file',blank],/ambiguous_reply_text/],
    [['--text-file',blank],/empty_reply_text_file/],
    [['--text-file',large],/text_source_unavailable/],
    [['--text-file',invalidUtf8],/text_source_unavailable/],
    [['--text-file',root],/text_source_unavailable/],
    [['--text-file',join(root,'missing')],/text_source_unavailable/],
  ]){
    const r=f.run('--task',task,...args);
    assert.equal(r.status,1,r.stdout+r.stderr);
    assert.match(r.stderr,expected);
    assert.doesNotMatch(r.stdout+r.stderr,/fixture-private|99d810e8/);
  }
  assert.deepEqual(readdirSync(f.outbox),[]);
});

test('task-reply queues two same-kind files in argument order and refuses excessive bundles',t=>{
  const f=fixture(t);
  const second=join(dirname(f.artifact),'fixture-private second.txt');
  writeFileSync(second,'offline second artifact');
  const over=f.run('--task',task,'--file',f.artifact,'--file',second,'--file',f.artifact,'--file',second,'--image',second);
  assert.equal(over.status,1);
  assert.match(over.stderr,/too_many_attachments/);
  assert.equal(existsSync(f.dest),false);
  const queued=f.run('--task',task,'--file',second,'--file',f.artifact);
  assert.equal(queued.status,0,queued.stderr);
  assert.deepEqual(JSON.parse(queued.stdout),{ok:true,state:'queued_locally',receipt,binding:'offline-agent'});
  assert.deepEqual(JSON.parse(readFileSync(f.dest,'utf8')),{file_paths:[second,f.artifact]});
  assert.doesNotMatch(queued.stdout+queued.stderr,/fixture-private|99d810e8/);
});

test('task claim preview can wait locally for one verified job without claiming it',{timeout:7500},async t=>{
  const f=fixture(t,{acceptedAt:Date.now()-1000},true);
  const row=readFileSync(f.index,'utf8');
  writeFileSync(f.index,'[]');
  const start=Date.now();
  const empty=f.run('claim','--next','--preview','--wait','1');
  assert.equal(empty.status,0,empty.stderr);
  assert.deepEqual(JSON.parse(empty.stdout),{ok:true,state:'no_task_available',binding:'offline-agent'});
  assert.ok(Date.now()-start>=900,'empty queue must have reached the wait deadline');
  const child=f.start('claim','--next','--preview','--wait','4');
  await new Promise(resolve=>setTimeout(resolve,650));
  writeFileAtomic(f.index,row,{retryWindowsSharing:true});
  const found=await child;
  assert.equal(found.status,0,found.stderr);
  assert.deepEqual(JSON.parse(found.stdout),{ok:true,state:'available',binding:'offline-agent',receipt,task});
  assert.doesNotMatch(found.stdout+found.stderr,/fixture-private|job_token|99d810e8/);
  assert.deepEqual(JSON.parse(readFileSync(f.traceFile,'utf8')),{inboxReads:1,draftWrites:0});
  assert.deepEqual(readdirSync(dirname(f.index)),['index.json']);
  assert.deepEqual(readdirSync(f.outbox),[]);
  assert.equal(f.run('claim','--next','--preview','--wait','1','--binding','offline-other').status,1);
  for(const value of ['0','-1','3.5','61','NaN'])
    assert.match(f.run('claim','--next','--preview','--wait',value).stderr,/invalid_claim_wait/);
  assert.match(f.run('claim','--next','--wait','1').stderr,/invalid_claim_wait/);
  assert.match(f.run('claim','--receipt',receipt,'--wait','1').stderr,/invalid_claim_wait/);
  writeFileSync(f.index,'[{bad journal');
  assert.match(f.run('claim','--next','--preview','--wait','1').stderr,/task_journal_unavailable/);
});

test('two file Agents can claim the oldest available tasks without discovering filenames or duplicating work', {timeout:12000},async t=>{
  const now=Date.now();
  const f=fixture(t,{acceptedAt:now-10000});
  const journal=JSON.parse(readFileSync(f.index,'utf8'));
  const inbox=join(dirname(f.outbox),'inbox');
  function seed(id,n,age,extra={}){
    const name=id+'-offline-user', code='F-ABCDEFA00'+n, token='99d810e8-b746-4af1-b009-0058af12d00'+n;
    writeFileSync(join(inbox,name+'.json'),JSON.stringify({message_id:id,from_user_id:'offline-user',text:'fixture-private job',
      file_task:{receipt:code,job_token:token}}));
    journal.push({id:name,receipt:code,jobToken:token,fromUser:'offline-user',state:'waiting',acceptedAt:now-age,expiresAt:now+60000,...extra});
    return name;
  }
  const latest=seed(1212,1,2000);
  const expired=seed(1214,2,15000,{expiresAt:now-1});
  const second=seed(1211,3,8000);
  const terminal=seed(1215,4,14000,{state:'confirmed'});
  const corrupt=seed(1216,5,13000,{jobToken:'not-the-inbox-token'});
  writeFileSync(f.index,JSON.stringify(journal.reverse()));
  const flags=['claim','--next'];
  const pair=await Promise.all([f.start(...flags),f.start(...flags)]);
  assert.ok(pair.every(r=>r.status===0),pair.map(r=>r.stderr).join('\n'));
  const claimed=pair.map(r=>JSON.parse(r.stdout));
  assert.deepEqual(claimed.map(x=>x.task).sort(),[task,second].sort());
  assert.ok(claimed.every(x=>x.ok===true && x.state==='claimed_locally'));
  assert.doesNotMatch(pair.map(x=>x.stdout+x.stderr).join(''),/fixture-private|job_token|99d810e8/);
  const final=f.run(...flags);
  assert.equal(final.status,0,final.stderr);
  assert.equal(JSON.parse(final.stdout).task,latest);
  const empty=f.run(...flags);
  assert.equal(empty.status,0,empty.stderr);
  assert.deepEqual(JSON.parse(empty.stdout),{ok:true,state:'no_task_available',binding:'offline-agent'});
  const files=readdirSync(dirname(f.index)).filter(x=>x.endsWith('.claim.json')).sort();
  assert.deepEqual(files,[task,second,latest].map(name=>name+'.claim.json').sort());
  assert.ok([expired,terminal,corrupt].every(name=>!files.includes(name+'.claim.json')));
  assert.deepEqual(readdirSync(f.outbox),[]);
  assert.match(f.run('claim','--next','--task',task).stderr,/invalid_claim_arguments/);
});

test('idle task-claim polls do not read or republish already claimed inbox files', {timeout:12000},t=>{
  const now=Date.now(), f=fixture(t,{acceptedAt:now-10000},true);
  const journal=JSON.parse(readFileSync(f.index,'utf8'));
  const inbox=join(dirname(f.outbox),'inbox'), directory=dirname(f.index);
  for(let i=0;i<180;i++){
    const message=i+5000, id=message+'-offline-user', code='F-'+message.toString(16).toUpperCase().padStart(10,'0');
    const token='11111111-2222-3333-4444-'+String(message).padStart(12,'0');
    writeFileSync(join(inbox,id+'.json'),JSON.stringify({message_id:message,from_user_id:'offline-user',file_task:{receipt:code,job_token:token}}));
    writeFileSync(join(directory,id+'.claim.json'),JSON.stringify({receipt:code,job_token:token}));
    journal.push({id,receipt:code,jobToken:token,fromUser:'offline-user',state:'waiting',acceptedAt:now-20000+i,expiresAt:now+300000});
  }
  writeFileSync(f.index,JSON.stringify(journal));
  const available=f.run('claim','--next');
  assert.equal(available.status,0,available.stderr);
  assert.equal(JSON.parse(available.stdout).task,task);
  const first=JSON.parse(readFileSync(f.traceFile,'utf8'));
  const idle=f.run('claim','--next');
  assert.equal(idle.status,0,idle.stderr);
  assert.equal(JSON.parse(idle.stdout).state,'no_task_available');
  assert.deepEqual({first,idle:JSON.parse(readFileSync(f.traceFile,'utf8'))},
    {first:{inboxReads:1,draftWrites:1},idle:{inboxReads:0,draftWrites:0}});
});

test('a file Agent can claim the exact accepted task by the WeChat receipt, not a guessed path', {timeout:12000},t=>{
  const f=fixture(t), original=readFileSync(f.index,'utf8'), rows=JSON.parse(original);
  const markers=()=>readdirSync(dirname(f.index)).filter(path=>path.endsWith('.claim.json'));
  for(const flags of [['--receipt',receipt,'--task',task],['--receipt',receipt,'--next']])
    assert.match(f.run('claim',...flags).stderr,/invalid_claim_arguments/);
  assert.match(f.run('claim','--receipt','F-INVALID').stderr,/invalid_task_receipt/);
  assert.match(f.run('claim','--receipt','F-ABCDEF0001').stderr,/task_not_pending/);
  assert.equal(f.run('claim','--receipt',receipt,'--binding','default').status,1);
  writeFileSync(f.index,JSON.stringify([...rows,{...rows[0],id:'1209-offline-user'}]));
  assert.match(f.run('claim','--receipt',receipt).stderr,/task_receipt_ambiguous/);
  writeFileSync(f.index,JSON.stringify([{...rows[0],state:'stopped'}]));
  assert.match(f.run('claim','--receipt',receipt).stderr,/task_not_pending/);
  assert.deepEqual(markers(),[]);
  writeFileSync(f.index,original);
  const result=f.run('claim','--receipt',receipt.toLowerCase());
  assert.equal(result.status,0,result.stderr);
  assert.deepEqual(JSON.parse(result.stdout),{ok:true,state:'claimed_locally',receipt,binding:'offline-agent',task});
  assert.doesNotMatch(result.stdout+result.stderr,/fixture-private|job_token|99d810e8/);
  assert.deepEqual(markers(),[task+'.claim.json']);
  assert.match(f.run('claim','--task',task).stderr,/task_already_claimed/);
  assert.deepEqual(readdirSync(f.outbox),[]);
  assert.equal(readFileSync(f.index,'utf8'),original);
});

test('real claim preview reports the next verified task without reserving it or exposing its payload', {timeout:12000},t=>{
  const now=Date.now(), f=fixture(t,{acceptedAt:now-5000});
  const original=readFileSync(f.index,'utf8'), journal=dirname(f.index);
  const flags=['claim','--next','--preview'];
  assert.match(f.run('claim','--preview').stderr,/invalid_claim_arguments/);
  assert.match(f.run('claim','--task',task,'--preview').stderr,/invalid_claim_arguments/);
  assert.equal(f.run(...flags,'--binding','default').status,1);
  for(let i=0;i<2;i++){
    const response=f.run(...flags);
    assert.equal(response.status,0,response.stderr);
    assert.deepEqual(JSON.parse(response.stdout),{ok:true,state:'available',receipt,binding:'offline-agent',task});
    assert.doesNotMatch(response.stdout+response.stderr,/fixture-private|job_token|99d810e8/);
  }
  assert.deepEqual(readdirSync(journal),['index.json']);
  assert.deepEqual(readdirSync(f.outbox),[]);
  const marker=join(f.outbox,task+'.progress.json');
  writeFileSync(marker,'{}');
  const busy=f.run(...flags);
  assert.equal(busy.status,0,busy.stderr);
  assert.deepEqual(JSON.parse(busy.stdout),{ok:true,state:'no_task_available',binding:'offline-agent'});
  assert.deepEqual(readdirSync(f.outbox),[task+'.progress.json']);
  rmSync(marker);
  assert.equal(JSON.parse(f.run('claim','--next').stdout).state,'claimed_locally');
  assert.equal(JSON.parse(f.run(...flags).stdout).state,'no_task_available');
  assert.equal(readFileSync(f.index,'utf8'),original);
});

test('file task CLI requires the saved original conversation when the journal proves one', {timeout:14000},t=>{
  const fileBinding='a'.repeat(64), conversation='b'.repeat(64);
  const f=fixture(t,{acceptedAt:Date.now()-1000,fileBinding,conversation});
  const input=join(dirname(f.outbox),'inbox',task+'.json');
  const body=JSON.parse(readFileSync(input,'utf8'));
  for(const route of [undefined,{binding:fileBinding,conversation:'c'.repeat(64)},{binding:'d'.repeat(64),conversation}]){
    writeFileSync(input,JSON.stringify({...body,file_push_scope:route}));
    assert.match(f.run('claim','--receipt',receipt).stderr,/task_not_pending/);
    assert.equal(JSON.parse(f.run('claim','--next','--preview').stdout).state,'no_task_available');
    assert.match(f.run('--task',task,'--text','ordinary synthetic result').stderr,/task_not_pending/);
  }
  assert.deepEqual(readdirSync(dirname(f.index)),['index.json']);
  assert.deepEqual(readdirSync(f.outbox),[]);
  writeFileSync(input,JSON.stringify({...body,file_push_scope:{binding:fileBinding,conversation}}));
  const result=f.run('claim','--receipt',receipt);
  assert.equal(result.status,0,result.stderr);
  assert.equal(JSON.parse(result.stdout).state,'claimed_locally');
  assert.doesNotMatch(result.stdout+result.stderr,/fixture-private|job_token|[a-d]{64}/);
});
