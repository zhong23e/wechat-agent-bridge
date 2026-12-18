import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, truncateSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolveBindingPaths } from '../src/bindings.mjs';
import { RequeueStore } from '../src/chunking.mjs';

function fixture(t) {
  const temp = realpathSync(tmpdir());
  const root = mkdtempSync(join(temp, 'wechat-requeue-cli-'));
  assert.equal(dirname(root), temp);
  t.after(() => {
    assert.equal(dirname(realpathSync(root)), temp);
    rmSync(root, { recursive: true, force: true });
  });
  const repo = fileURLToPath(new URL('..', import.meta.url));
  for (const dir of ['src', 'adapters', 'scripts']) {
    cpSync(join(repo, dir), join(root, dir), { recursive: true,
      filter: p => !p.endsWith('worker.js'),
    });
  }
  const paths = resolveBindingPaths({ repoDir: root, binding: 'diagnostic' });
  mkdirSync(paths.baseDir, { recursive: true });
  const guard = join(root, 'offline.cjs');
  writeFileSync(guard, [
    "const fs=require('node:fs'),rename=fs.renameSync,read=fs.readFileSync,open=fs.openSync;",
    "const check=(file)=>{if(String(file)===process.env.FIXTURE_QUEUE && process.env.FIXTURE_FAULT==='deny-queue-open'){fs.writeFileSync(process.env.FIXTURE_OPEN_MARKER,'attempted');throw Error('fixture-private-oversize-open');}};",
    "fs.readFileSync=(file,...args)=>{check(file);return read(file,...args);};",
    "fs.openSync=(file,...args)=>{check(file);return open(file,...args);};",
    "fs.renameSync=function(src,dest){",
    "  if(String(dest)===process.env.FIXTURE_QUEUE && process.env.FIXTURE_FAULT==='fail-destination') throw Error('fixture-private-io-error');",
    "  if(String(dest)===process.env.FIXTURE_ARCHIVE && process.env.FIXTURE_FAULT==='fail-archive') throw Error('fixture-private-archive-error');",
    "  const result=rename.call(this,src,dest);",
    "  if(String(dest)===process.env.FIXTURE_QUEUE && process.env.FIXTURE_FAULT==='after-destination') process.exit(73);",
    "  if(String(dest)===process.env.FIXTURE_ARCHIVE && process.env.FIXTURE_FAULT==='after-archive') process.exit(74);",
    "  return result;",
    "};",
    "require('node:module').syncBuiltinESMExports();",
    "globalThis.fetch = () => { throw Error('unexpected network in offline diagnostic'); };",
  ].join('\n'));
  const cmd = (...args) => {
    const fault=args.find(a=>a.startsWith('__fixture:'))?.slice('__fixture:'.length) || '';
    return spawnSync(process.execPath, ['-r', guard, join(root, 'scripts', 'setup.mjs'),
      'requeue', '--binding', 'diagnostic', ...args.filter(a=>!a.startsWith('__fixture:'))],
      { cwd: root, encoding: 'utf8', windowsHide: true,
        env: { ...process.env, NODE_OPTIONS: '', RELAY_TOKEN: '', DEEPSEEK_API_KEY: '',
          FIXTURE_FAULT:fault,FIXTURE_QUEUE:paths.requeueFile,FIXTURE_ARCHIVE:join(paths.runDir,'requeue-dispatch-reviewed.json'),
          FIXTURE_OPEN_MARKER:join(root,'queued-file-opened') } });
  };
  return { root, paths, cmd };
}

test('requeue CLI list and dry run only return safe actionable fields', t => {
  const { paths, cmd } = fixture(t);
  const data = [
    { failed_at: 1700000000000, reason: 'send failed: send_not_confirmed',
      message: { message_id: 9123, from_user_id: 'fixture-private-sender', _attempts: 3,
        text: 'fixture-private-text', context_token: 'fixture-private-context',
        item_list: [{ media: { aes_key: 'fixture-private-media' } }] } },
    { failed_at: 1700000000001, reason: 'remote said fixture-private-error',
      message: { message_id: 'id fixture-private-invalid' } },
  ];
  writeFileSync(paths.deadLetterFile, JSON.stringify(data));
  const original = readFileSync(paths.deadLetterFile, 'utf8');
  for (const option of ['--list', '--dry']) {
    const result = cmd(option);
    assert.equal(result.status, 0, result.stderr);
    assert.doesNotMatch(result.stdout + result.stderr, /fixture-private-/);
    const report = JSON.parse(result.stdout);
    assert.deepEqual(report, {
      binding: 'diagnostic', dead_letter_count: 2, requeue_pending_count: 0,
      items: [
        { message_id: '9123', failed_at: 1700000000000, attempts: 3, category: 'send_not_confirmed' },
        { message_id: null, failed_at: 1700000000001, attempts: null, category: 'unclassified' },
      ],
    });
    assert.equal(readFileSync(paths.deadLetterFile, 'utf8'), original);
    assert.equal(existsSync(paths.requeueFile), false);
  }
});

test('requeue CLI keeps the original queued payload without echoing its data', t => {
  const { paths, cmd } = fixture(t);
  writeFileSync(paths.deadLetterFile, JSON.stringify([{
    failed_at: 1700000000000, reason: 'fixture-private-error',
    message: { message_id: 9127, _attempts: 3, text: 'fixture-private-text', context_token: 'fixture-private-context' },
  }]));
  const result = cmd('9127');
  assert.equal(result.status, 0, result.stderr);
  assert.doesNotMatch(result.stdout + result.stderr, /fixture-private-/);
  const report = JSON.parse(result.stdout);
  assert.equal(report.requeued, 1);
  assert.deepEqual(report.message_ids, [9127]);
  const [queued] = JSON.parse(readFileSync(paths.requeueFile, 'utf8'));
  assert.equal(queued.context_token, 'fixture-private-context');
  assert.equal(queued.text, 'fixture-private-text');
  assert.equal(queued._attempts, 0);
  assert.deepEqual(JSON.parse(readFileSync(paths.deadLetterFile, 'utf8')), []);
});


test('unknown Webhook results cannot be redriven accidentally by the normal requeue CLI', t => {
  const { paths, cmd } = fixture(t);
  writeFileSync(paths.deadLetterFile, JSON.stringify([
    { failed_at: 1700000000000, reason: 'webhook_delivery_unknown',
      message: { message_id: 9131, _attempts: 1, text: 'fixture private ambiguous' } },
    { failed_at: 1700000000001, reason: 'webhook_http_403',
      message: { message_id: 9132, _attempts: 1, text: 'fixture explicitly rejected' } },
  ]));
  const result = cmd('9131');
  assert.equal(result.status, 0, result.stderr);
  const rejected = JSON.parse(result.stdout);
  assert.equal(rejected.requeued, 0, 'manual requeue without a known outcome must leave the item untouched');
  assert.equal(rejected.unknown_not_requeued, 1);
  assert.equal(existsSync(paths.requeueFile), false);
  const bulk = cmd('--all');
  assert.equal(bulk.status, 0, bulk.stderr);
  const report = JSON.parse(bulk.stdout);
  assert.deepEqual(report.message_ids, [9132]);
  assert.equal(report.unknown_not_requeued, 1);
  const [unknown] = JSON.parse(readFileSync(paths.deadLetterFile, 'utf8'));
  assert.equal(unknown.message.message_id, 9131);
  assert.equal(JSON.parse(cmd('--list').stdout).items[0].category, 'webhook_delivery_unknown');
  assert.deepEqual(JSON.parse(readFileSync(paths.requeueFile, 'utf8')).map(m => m.message_id), [9132]);
});


function seedRequeueChoices(paths) {
  const items = [
    { failed_at: 1700000000000, reason: 'webhook_http_403', message: { message_id: 9161 } },
    { failed_at: 1700000000001, reason: 'webhook_http_400', message: { message_id: 9162 } },
  ];
  const raw = JSON.stringify(items);
  writeFileSync(paths.deadLetterFile, raw);
  return raw;
}

test('plain requeue only previews the queue; bulk requeue requires explicit --all', t => {
  const { paths, cmd } = fixture(t);
  const original = seedRequeueChoices(paths);
  const preview = cmd();
  assert.equal(preview.status, 0, preview.stderr);
  assert.equal(JSON.parse(preview.stdout).dead_letter_count, 2, 'no-selector invocation is read-only');
  assert.equal(existsSync(paths.requeueFile), false);
  assert.equal(readFileSync(paths.deadLetterFile, 'utf8'), original);
  const all = cmd('--all');
  assert.equal(all.status, 0, all.stderr);
  assert.deepEqual(JSON.parse(all.stdout).message_ids, [9161, 9162]);
  assert.deepEqual(JSON.parse(readFileSync(paths.deadLetterFile, 'utf8')), []);
});

test('typos and conflicting requeue options cannot mutate either queue', t => {
  const { paths, cmd } = fixture(t);
  const original = seedRequeueChoices(paths);
  for (const args of [['--lst'], ['--all', '9161'], ['--list', '--all'], ['9161', '9162']]) {
    const result = cmd(...args);
    assert.notEqual(result.status, 0, 'ambiguous requeue arguments must fail closed');
    assert.equal(existsSync(paths.requeueFile), false);
    assert.equal(readFileSync(paths.deadLetterFile, 'utf8'), original);
  }
});

test('normal requeue holds uncertain Webhook bundles and single media and shows only verified partial counts', t=>{
  const {paths,cmd} = fixture(t);
  const reasons = ['wechat_delivery_unknown','wechat_delivery_partial','send failed: send_not_confirmed',
    'send_not_confirmed','webhook_bundle_not_delivered','webhook_accepted_result_unresolved','webhook_media_not_delivered','webhook_http_403'];
  writeFileSync(paths.deadLetterFile,JSON.stringify(reasons.map((reason,i)=>({
    failed_at:1700000000000+i,reason,message:{message_id:9200+i},
    ...(i===1 ? {delivery:{mode:'webhook_bundle',confirmed_parts:1,planned_parts:3,path:'fixture-private-sibling'}}
      : i===0 ? {delivery:{mode:'webhook_bundle',confirmed_parts:4,planned_parts:3}}
      : i===6 ? {delivery:{mode:'webhook_media',confirmed_parts:0,planned_parts:2,path:'fixture-private-sibling'}} : {}),
  }))));
  for (const id of ['9200','9201','9202','9203','9204','9205','9206']) {
    const held=cmd(id);
    assert.equal(held.status,0,held.stderr);
    assert.equal(JSON.parse(held.stdout).requeued,0);
    assert.equal(JSON.parse(held.stdout).unknown_not_requeued,1);
  }
  const bulk=cmd('--all');
  assert.equal(bulk.status,0,bulk.stderr);
  assert.equal(JSON.parse(bulk.stdout).unknown_not_requeued,7);
  assert.deepEqual(JSON.parse(bulk.stdout).message_ids,[9207]);
  const list=cmd('--list');assert.equal(list.status,0,list.stderr);
  assert.doesNotMatch(list.stdout+list.stderr,/fixture-private-sibling/);
  const listed=JSON.parse(list.stdout);
  assert.deepEqual(listed.items.map(x=>x.category),[
    'wechat_delivery_unknown','wechat_delivery_partial','send_not_confirmed','send_not_confirmed','webhook_bundle_not_delivered','webhook_accepted_result_unresolved','webhook_media_not_delivered',
  ]);
  assert.deepEqual(listed.items[1].delivery,{mode:'webhook_bundle',confirmed_parts:1,planned_parts:3});
  assert.deepEqual(listed.items[6].delivery,{mode:'webhook_media',confirmed_parts:0,planned_parts:2});
  assert.equal(Object.hasOwn(listed.items[0],'delivery'),false,'impossible reported counts are not shown');
});

test('requeue keeps a private copy and blocks replay when writing the destination fails', t=>{
  const { paths,cmd }=fixture(t);
  const original={failed_at:1700000000000,reason:'webhook_http_403',
    message:{message_id:9301,text:'fixture-private-handoff-text',context_token:'fixture-private-token'}};
  writeFileSync(paths.deadLetterFile,JSON.stringify([original]));
  writeFileSync(paths.requeueFile,'[]');
  const marker=join(paths.runDir,'requeue-transfer.json');
  const failed=cmd('9301','__fixture:fail-destination');
  assert.equal(failed.status,1);
  assert.match(failed.stderr,/requeue_transfer_pending/);
  assert.equal(JSON.parse(readFileSync(marker,'utf8')).items[0].message.text,original.message.text);
  assert.deepEqual(JSON.parse(readFileSync(paths.requeueFile,'utf8')),[]);
  const preview=cmd('--list');
  assert.equal(preview.status,0,preview.stderr);
  assert.equal(JSON.parse(preview.stdout).requeue_transfer_pending,true);
  const second=cmd('9301');
  assert.equal(second.status,1);
  assert.match(second.stderr,/requeue_transfer_pending/);
  assert.doesNotMatch(failed.stderr+preview.stdout+second.stderr,/fixture-private-/);
  assert.deepEqual(JSON.parse(readFileSync(paths.requeueFile,'utf8')),[]);
});

test('requeue interrupted after enqueue keeps the recovery record and does not duplicate a selected job', t=>{
  const {paths,cmd}=fixture(t);
  writeFileSync(paths.deadLetterFile,JSON.stringify([{
    failed_at:1700000000000,reason:'webhook_http_400',message:{message_id:9302,text:'offline handoff fixture'},
  }]));
  const interrupted=cmd('9302','__fixture:after-destination');
  assert.equal(interrupted.status,73);
  const marker=join(paths.runDir,'requeue-transfer.json');
  assert.equal(existsSync(marker),true);
  assert.deepEqual(JSON.parse(readFileSync(paths.requeueFile,'utf8')).map(m=>m.message_id),[9302]);
  const again=cmd('9302');
  assert.equal(again.status,1);
  assert.match(again.stderr,/requeue_transfer_pending/);
  assert.deepEqual(JSON.parse(readFileSync(paths.requeueFile,'utf8')).map(m=>m.message_id),[9302]);
});

test('requeue does not silently evict existing work when the destination is full', t=>{
  const {paths,cmd}=fixture(t);
  const old=JSON.stringify(Array.from({length:500},(_,i)=>({message_id:10000+i})));
  const source=JSON.stringify([{failed_at:1700000000000,reason:'webhook_http_403',message:{message_id:9303}}]);
  writeFileSync(paths.requeueFile,old);
  writeFileSync(paths.deadLetterFile,source);
  const blocked=cmd('9303');
  assert.equal(blocked.status,1);
  assert.match(blocked.stderr,/requeue_capacity_reached/);
  assert.equal(readFileSync(paths.requeueFile,'utf8'),old);
  assert.equal(readFileSync(paths.deadLetterFile,'utf8'),source);
  assert.equal(existsSync(join(paths.runDir,'requeue-transfer.json')),false);
});

test('requeue transfer inspection distinguishes local observations without exposing payloads', t=>{
  const {paths,cmd}=fixture(t);
  const make=(message_id)=>({
    failed_at:1700000000000,reason:'webhook_http_403',
    message:{message_id,from_user_id:'fixture-private-user',text:'fixture-private-message',context_token:'fixture-private-token',_attempts:3},
  });
  const rows=[9304,9305,9306].map(make);
  mkdirSync(paths.runDir,{recursive:true});
  const marker=join(paths.runDir,'requeue-transfer.json');
  const markerBody=JSON.stringify({version:1,items:rows});
  const deadBody=JSON.stringify([rows[0]]);
  const queueBody=JSON.stringify([{...rows[1].message,_attempts:0}]);
  writeFileSync(marker,markerBody);
  writeFileSync(paths.deadLetterFile,deadBody);
  writeFileSync(paths.requeueFile,queueBody);
  const result=cmd('--transfer');
  assert.equal(result.status,0,result.stderr);
  const report=JSON.parse(result.stdout);
  assert.equal(report.requeue_transfer_pending,true);
  assert.equal(report.item_count,3);
  assert.deepEqual(report.items.map(x=>[x.message_id,x.in_dead_letter,x.in_requeue]),[
    ['9304',true,false],['9305',false,true],['9306',false,false],
  ]);
  assert.doesNotMatch(result.stdout+result.stderr,/fixture-private-/);
  assert.equal(readFileSync(marker,'utf8'),markerBody);
  assert.equal(readFileSync(paths.deadLetterFile,'utf8'),deadBody);
  assert.equal(readFileSync(paths.requeueFile,'utf8'),queueBody);
  const mixed=cmd('--transfer','--all');
  assert.equal(mixed.status,1);
  assert.equal(readFileSync(marker,'utf8'),markerBody);
});

test('transfer inspection marks unreadable local evidence as unknown rather than absent', t=>{
  const {paths,cmd}=fixture(t);
  const none=cmd('--transfer');
  assert.equal(none.status,0,none.stderr);
  assert.equal(JSON.parse(none.stdout).requeue_transfer_pending,false);
  mkdirSync(paths.runDir,{recursive:true});
  const marker=join(paths.runDir,'requeue-transfer.json');
  writeFileSync(marker,JSON.stringify({version:1,items:[{message:{message_id:9307,text:'fixture-private'}}]}));
  writeFileSync(paths.requeueFile,'invalid JSON');
  const result=cmd('--transfer');
  assert.equal(result.status,0,result.stderr);
  const report=JSON.parse(result.stdout);
  assert.equal(report.items[0].in_requeue,null);
  assert.equal(report.items[0].in_dead_letter,false);
  writeFileSync(marker,'invalid JSON');
  const damaged=cmd('--transfer');
  assert.equal(damaged.status,0,damaged.stderr);
  assert.deepEqual(JSON.parse(damaged.stdout),{
    binding:'diagnostic',requeue_transfer_pending:true,details:'unavailable',items:[],
  });
  assert.equal(readFileSync(marker,'utf8'),'invalid JSON');
});

test('requeue preserves held old-login tasks while leaving unrelated eligible jobs available',t=>{
  const {paths,cmd}=fixture(t);
  const seed=(id,reason)=>({failed_at:1700000000000,reason,message:{message_id:id,_attempts:1,text:'fixture sensitive task'}});
  writeFileSync(paths.deadLetterFile,JSON.stringify([
    seed(9198,'retry_binding_changed'),seed(9199,'retry_binding_unverified'),seed(9200,'webhook_http_403'),seed(9201,'reply_binding_changed'),seed(9202,'file_task_route_conflict'),
  ]));
  const view=JSON.parse(cmd('--list').stdout);
  assert.deepEqual(view.items.map(it=>it.category),['retry_binding_changed','retry_binding_unverified','webhook_http_403','reply_binding_changed','file_task_route_conflict']);
  const selected=JSON.parse(cmd('--all').stdout);
  assert.deepEqual(selected.message_ids,[9200]);
  assert.equal(selected.scope_not_requeued,4);
  assert.deepEqual(JSON.parse(readFileSync(paths.deadLetterFile,'utf8')).map(it=>it.message.message_id),[9198,9199,9201,9202]);
  assert.doesNotMatch(JSON.stringify(view)+JSON.stringify(selected),/fixture sensitive task/);
});

test('read-only requeue preview shows unresolved dispatch counts without returning the payload',t=>{
  const {paths,cmd}=fixture(t);
  const p=join(paths.runDir,'requeue-dispatch.json');
  mkdirSync(paths.runDir,{recursive:true});
  const privateBody=JSON.stringify({version:1,items:[{id:'338d10e8-c746-4af1-b009-0058af12d171',
    message:{message_id:945610,text:'fixture dispatch body',context_token:'fixture dispatch context'}}]});
  writeFileSync(p,privateBody);
  const output=cmd('--list');
  assert.equal(output.status,0,output.stderr);
  assert.equal(JSON.parse(output.stdout).requeue_dispatch_pending_count,1);
  assert.doesNotMatch(output.stdout+output.stderr,/945610|fixture dispatch|338d10e8/);
  assert.equal(readFileSync(p,'utf8'),privateBody);
});

test('operators can inspect and archive a single uncertain handoff only after the bridge is stopped',t=>{
  const {paths,cmd}=fixture(t);
  const dispatch=join(paths.runDir,'requeue-dispatch.json');
  const archive=join(paths.runDir,'requeue-dispatch-reviewed.json');
  mkdirSync(paths.runDir,{recursive:true});
  const id='338d10e8-c746-4af1-b009-0058af12d171';
  const old={id,message:{message_id:949321,text:'fixture-private-task',context_token:'fixture-private-token'}};
  const snapshot=JSON.stringify({version:1,items:[old]});
  writeFileSync(dispatch,snapshot);
  writeFileSync(paths.requeueFile,'[{"message_id":949322}]');
  writeFileSync(paths.bridgeLockFile,JSON.stringify({pid:process.pid}));
  const list=cmd('--dispatch');
  assert.equal(list.status,0,list.stderr);
  assert.deepEqual(JSON.parse(list.stdout).items,[{dispatch_id:id,message_id:'949321',state:'outcome_unverified'}]);
  assert.doesNotMatch(list.stdout+list.stderr,/fixture-private-/);
  const busy=cmd('--review-dispatch',id);
  assert.equal(busy.status,1);
  assert.match(busy.stderr,/requeue_review_bridge_not_stopped/);
  assert.equal(readFileSync(dispatch,'utf8'),snapshot);
  assert.equal(existsSync(archive),false);
  rmSync(paths.bridgeLockFile,{force:true});
  const reviewed=cmd('--review-dispatch',id);
  assert.equal(reviewed.status,0,reviewed.stderr);
  assert.equal(JSON.parse(reviewed.stdout).remaining,0);
  const data=JSON.parse(readFileSync(archive,'utf8'));
  assert.deepEqual(data.items.map(({id,message})=>({id,message})),[old]);
  assert.deepEqual(JSON.parse(readFileSync(dispatch,'utf8')).items,[]);
  assert.deepEqual(JSON.parse(readFileSync(paths.requeueFile,'utf8')),[{message_id:949322}]);
  assert.doesNotMatch(reviewed.stdout+reviewed.stderr,/fixture-private-/);
  assert.equal(JSON.parse(cmd('--review-dispatch',id).stdout).already_reviewed,true);
});

test('archive write failure or interruption preserves dispatch evidence and does not duplicate the reviewed copy',t=>{
  const {paths,cmd}=fixture(t);
  const dispatch=join(paths.runDir,'requeue-dispatch.json');
  const archive=join(paths.runDir,'requeue-dispatch-reviewed.json');
  mkdirSync(paths.runDir,{recursive:true});
  const id='338d10e8-c746-4af1-b009-0058af12d172';
  const snapshot=JSON.stringify({version:1,items:[{id,message:{message_id:949323,text:'fixture-private-task'}}]});
  writeFileSync(dispatch,snapshot);
  const failed=cmd('--review-dispatch',id,'__fixture:fail-archive');
  assert.equal(failed.status,1);
  assert.match(failed.stderr,/requeue_review_archive_unavailable/);
  assert.doesNotMatch(failed.stderr,/fixture-private-archive-error/);
  assert.equal(existsSync(archive),false);
  assert.equal(readFileSync(dispatch,'utf8'),snapshot);
  assert.equal(cmd('--review-dispatch',id,'__fixture:after-archive').status,74);
  assert.equal(readFileSync(dispatch,'utf8'),snapshot);
  assert.equal(JSON.parse(readFileSync(archive,'utf8')).items.length,1);
  const retry=cmd('--review-dispatch',id);
  assert.equal(retry.status,0,retry.stderr);
  assert.equal(JSON.parse(readFileSync(archive,'utf8')).items.length,1);
  assert.deepEqual(JSON.parse(readFileSync(dispatch,'utf8')).items,[]);
  assert.equal(existsSync(paths.requeueFile),false);
});

test('even shutdown-style queue writes must not erase unreadable durable requeue data',t=>{
  const {paths}=fixture(t);
  const original='partial opaque fixture payload';
  writeFileSync(paths.requeueFile,original);
  const store=new RequeueStore(paths.requeueFile);
  assert.throws(()=>store.enqueue([{message_id:9550,text:'unrelated pending work'}]),/requeue_queue_unreadable/);
  assert.equal(readFileSync(paths.requeueFile,'utf8'),original);
});

test('queue writes that exceed the safe byte bound leave prior valid rows intact',t=>{
  const {paths}=fixture(t);
  const before=JSON.stringify([{message_id:9551,text:'existing work'}]);
  writeFileSync(paths.requeueFile,before);
  const store=new RequeueStore(paths.requeueFile,{queueBytes:200});
  assert.throws(()=>store.enqueue([{message_id:9552,text:'x'.repeat(220)}]),/requeue_queue_size_limit/);
  assert.equal(readFileSync(paths.requeueFile,'utf8'),before);
});

test('real requeue list diagnoses an oversized queue without opening it',t=>{
  const {root,paths,cmd}=fixture(t);
  writeFileSync(paths.requeueFile,'[]');
  truncateSync(paths.requeueFile,32*1024*1024+1);
  const result=cmd('--list','__fixture:deny-queue-open');
  assert.equal(result.status,0,result.stderr);
  const view=JSON.parse(result.stdout);
  assert.equal(view.requeue_pending_count,null);
  assert.equal(view.requeue_queue_unavailable,true);
  assert.equal(existsSync(join(root,'queued-file-opened')),false);
  assert.doesNotMatch(result.stdout+result.stderr,/fixture-private-/);
});

test('a read-only shutdown-hold report exposes batch counts without giving out retained task data',t=>{
  const {paths,cmd}=fixture(t);
  const dir=join(paths.runDir,'requeue-shutdown');
  mkdirSync(dir,{recursive:true});
  const holdId='338d10e8-c746-4af1-b009-0058af12d195';
  const path=join(dir,holdId+'.json');
  const body=JSON.stringify({version:1,id:holdId,captured_at:1700000000000,items:[{message_id:952231,text:'fixture-private-recovery',
    context_token:'fixture-private-context'}]});
  writeFileSync(path,body);
  const result=cmd('--shutdown-holds');
  assert.equal(result.status,0,result.stderr);
  const data=JSON.parse(result.stdout);
  assert.deepEqual(data.items,[{hold_id:holdId,captured_at:1700000000000,task_count:1,state:'needs_review'}]);
  assert.doesNotMatch(result.stdout+result.stderr,/952231|fixture-private-/);
  assert.equal(readFileSync(path,'utf8'),body);
  assert.equal(existsSync(paths.requeueFile),false);
});
