import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync,mkdirSync,mkdtempSync,readFileSync,realpathSync,rmSync,writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname,join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { acquireInstanceLock } from '../src/fs-utils.mjs';

function fixture(t){
  const parent=realpathSync(tmpdir());
  const root=mkdtempSync(join(parent,'wechat-bridge-guard-'));
  t.after(()=>{
    assert.equal(dirname(realpathSync(root)),parent);
    rmSync(root,{recursive:true,force:true,maxRetries:10,retryDelay:30});
  });
  const dir=join(root,'bindings','isolated');
  mkdirSync(dir,{recursive:true});
  return {root,lock:join(dir,'.bridge.lock')};
}

test('bridge CLI refuses an incomplete existing lock before polling or changing it', t=>{
  const f=fixture(t);
  const stub=join(f.root,'offline.cjs');
  writeFileSync(stub,"globalThis.fetch=()=>{throw Error('fixture network blocked');};\n");
  const bridge=fileURLToPath(new URL('../scripts/bridge.mjs',import.meta.url));
  for(const original of ['', '{"pid":', '{"pid":0}', '{"pid":2147483648}']){
    writeFileSync(f.lock,original);
    const result=spawnSync(process.execPath,['--require',stub,bridge],{
      cwd:f.root,windowsHide:true,encoding:'utf8',timeout:3500,
      env:{...process.env,NODE_OPTIONS:'',BINDING:'isolated',ADAPTER:'file',
        RELAY_TOKEN:'fixture-token',RELAY_URL:'http://127.0.0.1:9'},
    });
    assert.equal(result.status,1,result.error?.message);
    assert.match(result.stderr,/instance.*binding=isolated.*unknown/i);
    assert.doesNotMatch(result.stderr,/unknown ADAPTER|fixture network blocked/);
    assert.equal(readFileSync(f.lock,'utf8'),original);
  }
});

test('instance guard does not allow a second acquisition by the same process', t=>{
  const f=fixture(t);
  const first=acquireInstanceLock(f.lock);
  assert.equal(first.ok,true);
  t.after(()=>first.release());
  const before=readFileSync(f.lock,'utf8');
  assert.equal(acquireInstanceLock(f.lock).ok,false);
  assert.equal(readFileSync(f.lock,'utf8'),before);
  first.release();
  const reopened=acquireInstanceLock(f.lock);
  assert.equal(reopened.ok,true);
  reopened.release();
});

test('a stale lock snapshot cannot displace another bridge that started meanwhile',t=>{
  const f=fixture(t);
  const original=JSON.stringify({pid:99999999,started_at:1});
  const current=JSON.stringify({pid:process.pid,started_at:2});
  writeFileSync(f.lock,original);
  const preload=join(f.root,'stale-lock-race.cjs');
  writeFileSync(preload,[
    "const fs=require('node:fs'); const read=fs.readFileSync; let first=true;",
    "fs.readFileSync=(file,...args)=>{",
    "  const result=read(file,...args);",
    "  if(first && String(file)===process.env.FIXTURE_LOCK){",
    "    first=false; fs.writeFileSync(file,process.env.FIXTURE_LIVE_LOCK);",
    "  } return result;",
    "};",
    "require('node:module').syncBuiltinESMExports();",
    "globalThis.fetch=()=>{throw Error('fixture network blocked');};",
  ].join('\n'));
  const bridge=fileURLToPath(new URL('../scripts/bridge.mjs',import.meta.url));
  const result=spawnSync(process.execPath,['-r',preload,bridge],{
    cwd:f.root,windowsHide:true,encoding:'utf8',timeout:3500,
    env:{...process.env,NODE_OPTIONS:'',BINDING:'isolated',ADAPTER:'file',
      RELAY_TOKEN:'fixture-token',RELAY_URL:'http://127.0.0.1:9',FIXTURE_LOCK:f.lock,FIXTURE_LIVE_LOCK:current},
  });
  assert.equal(result.status,1,result.stderr || result.error?.message || 'bridge guard status');
  assert.match(result.stderr,/instance blocked.*binding=isolated/);
  assert.doesNotMatch(result.stderr,/unknown ADAPTER/);
  assert.equal(readFileSync(f.lock,'utf8'),current);
});

test('a competing stale-lock recovery leaves both the main lock and recovery marker intact',t=>{
  const f=fixture(t);
  const candidate=JSON.stringify({pid:99999999,started_at:1});
  writeFileSync(f.lock,candidate);
  const recovery=f.lock+'.reclaim';
  writeFileSync(recovery,'retained fixture guard');
  const attempt=acquireInstanceLock(f.lock);
  assert.equal(attempt.ok,false);
  assert.equal(attempt.reason,'lock_reclaim_busy');
  assert.equal(readFileSync(f.lock,'utf8'),candidate);
  assert.equal(readFileSync(recovery,'utf8'),'retained fixture guard');
});

test('bridge CLI preserves invalid dedupe evidence, releases its own lock and stops before polling',t=>{
  const f=fixture(t);
  const base=dirname(f.lock);
  const stub=join(f.root,'offline-state.cjs');
  writeFileSync(stub,"globalThis.fetch=()=>{console.error('fixture unexpectedly polled');process.exit(77);};\n");
  const bridge=fileURLToPath(new URL('../scripts/bridge.mjs',import.meta.url));
  const attempted=join(base,'.run','ai-test-attempted.json'), processed=join(base,'.bridge-processed.json');
  const start=()=>spawnSync(process.execPath,['--require',stub,bridge],{
    cwd:f.root,windowsHide:true,encoding:'utf8',timeout:3500,
    env:{...process.env,NODE_OPTIONS:'',BINDING:'isolated',ADAPTER:'file',RELAY_TOKEN:'offline-test-token',
      RELAY_URL:'http://127.0.0.1:9',FILE_BRIDGE_DIR:join(f.root,'offline-worker'),DEEPSEEK_API_KEY:''},
  });
  const cases=[{path:processed,body:'{broken-fixture-private'},{path:processed,body:'{"fixture-private":true}'},
    {path:attempted,body:'[123,true,"changed-probe"]'},{path:processed,body:'["ok",null]'}];
  mkdirSync(dirname(attempted),{recursive:true});
  for(const {path,body} of cases){
    writeFileSync(attempted,'[]');
    writeFileSync(processed,'[]');
    writeFileSync(path,body);
    const failed=start();
    assert.equal(failed.status,1,failed.stdout+failed.stderr);
    assert.match(failed.stderr,/processed_state_unavailable.*preserve.*reconcile/i);
    assert.doesNotMatch(failed.stdout+failed.stderr,/fixture-private|fixture unexpectedly polled|TypeError|file:\/\//);
    assert.equal(readFileSync(path,'utf8'),body);
    assert.equal(existsSync(f.lock),false);
    assert.equal(existsSync(join(f.root,'offline-worker')),false);
  }
  writeFileSync(processed,JSON.stringify(['981:synthetic']));
  writeFileSync(attempted,'[]');
  const repaired=start();
  assert.equal(repaired.status,77,repaired.stdout+repaired.stderr);
  assert.match(repaired.stderr,/fixture unexpectedly polled/);
});
