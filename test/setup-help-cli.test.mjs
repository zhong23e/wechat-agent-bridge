import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

test('setup prints command-specific operator help without reading state or starting any action',{timeout:8500},t=>{
  const parent=realpathSync(tmpdir()),fixture=mkdtempSync(join(parent,'wechat-setup-help-'));
  t.after(()=>{assert.equal(dirname(realpathSync(fixture)),parent);rmSync(fixture,{recursive:true,force:true,maxRetries:10,retryDelay:30});});
  const guard=join(fixture,'help-guard.cjs'),entry=fileURLToPath(new URL('../scripts/setup.mjs',import.meta.url));
  writeFileSync(guard,[
    'const fs=require("node:fs"),cp=require("node:child_process");',
    'const block=()=>{throw Error("unexpected operator action");};',
    'for(const k of ["existsSync","lstatSync","statSync","readdirSync","mkdirSync","writeFileSync","unlinkSync"])fs[k]=block;',
    'const read=fs.readFileSync,open=fs.openSync;',
    'const mayLoad=(p)=>(typeof p==="string" || p?.protocol==="file:") && /\\.(?:cjs|mjs|js)$/.test(typeof p==="string"?p:p.pathname);',
    'fs.readFileSync=(p,...rest)=>mayLoad(p)?read(p,...rest):block();',
    'fs.openSync=(p,...rest)=>mayLoad(p)?open(p,...rest):block();',
    'cp.spawn=block;cp.spawnSync=block;globalThis.fetch=block;',
    'require("node:module").syncBuiltinESMExports();',
  ].join('\n'));
  const run=(...args)=>spawnSync(process.execPath,['-r',guard,entry,...args],{cwd:fixture,encoding:'utf8',timeout:2500,windowsHide:true,
    env:{...process.env,NODE_OPTIONS:'',BINDING:'fixture-invalid binding!',RELAY_TOKEN:'fixture-private-token',RELAY_URL:'http://guarded.invalid'}});
  for(const [args,flag,meaning] of [
    [['task-queue','--help'],/--require-no-active/,/never sends or retries/i],
    [['doctor','--binding','fixture-invalid binding!','-h'],/--verify-relay-build/,/redacted/i],
    [['requeue','-h'],/--shutdown-holds/,/do not replay unknown/i],
    [['worker-heartbeat','--help'],/--max-age/,/not prove a model/i],
    [['health','-h'],/--binding/,/configured local relay/i],
    [['help','task-queue'],/--receipt/,/never sends or retries/i],
  ]){
    const result=run(...args);
    assert.equal(result.status,0,result.stderr);
    assert.match(result.stdout,flag); assert.match(result.stdout,meaning);
    assert.doesNotMatch(result.stdout+result.stderr,/fixture-private|unexpected operator action/);
  }
  const generic=run('--help');
  assert.equal(generic.status,0,generic.stderr);
  assert.match(generic.stdout,/With no command, setup starts the interactive wizard/);
  assert.deepEqual(readdirSync(fixture),['help-guard.cjs']);
});
