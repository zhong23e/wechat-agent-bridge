import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolveBindingPaths } from '../src/bindings.mjs';

test('the actual MCP CLI rejects an invalid relay base before loading credential files', t=>{
  const parent=realpathSync(tmpdir()), root=mkdtempSync(join(parent,'wechat-mcp-invalid-base-'));
  t.after(()=>{assert.equal(dirname(realpathSync(root)),parent);rmSync(root,{recursive:true,force:true,maxRetries:10,retryDelay:30});});
  const repo=fileURLToPath(new URL('..',import.meta.url));
  for (const part of ['src','scripts','adapters','package.json']) cpSync(join(repo,part),join(root,part),{recursive:true,filter:x=>!x.endsWith('worker.js')});
  const selected=resolveBindingPaths({repoDir:root,binding:'offline-invalid-base'});
  mkdirSync(selected.baseDir,{recursive:true});
  writeFileSync(selected.tokenFile,'fixture-private-dummy');
  const guard=join(root,'offline.cjs'), blocked=join(root,'unexpected-activity');
  writeFileSync(guard,[
    "const fs=require('node:fs');for(const key of ['readFileSync','openSync']){const real=fs[key];fs[key]=function(file,...args){if(String(file).endsWith('.relay-token')){fs.writeFileSync(process.env.FIXTURE_BLOCKED,'credential opened');throw Error('credential opened')};return real.call(this,file,...args)};}",
    "require('node:module').syncBuiltinESMExports();globalThis.fetch=()=>{fs.writeFileSync(process.env.FIXTURE_BLOCKED,'network begun');throw Error('network begun')};",
  ].join('\n'));
  for (const raw of ['file:///fixture-private-path','https://fixture-private-user@local.invalid','http://127.0.0.1/#fixture-private-fragment','http://127.0.0.1/?flag=fixture-private-query','http://127.0.0.1/?','http://127.0.0.1/#']){
    const result=spawnSync(process.execPath,['-r',guard,join(root,'adapters','mcp-server.mjs')],{cwd:root,windowsHide:true,
      timeout:4000,encoding:'utf8',input:'{"jsonrpc":"2.0","id":1,"method":"tools/list"}\n',
      env:{...process.env,NODE_OPTIONS:'',BINDING:selected.name,RELAY_TOKEN:'',RELAY_URL:raw,WORKER_URL:'',FIXTURE_BLOCKED:blocked}});
    assert.equal(result.status,1,result.stderr);
    assert.match(result.stderr,/Invalid MCP relay URL/);
    assert.doesNotMatch(result.stdout+result.stderr,/fixture-private|credential opened|network begun/);
    assert.equal(result.stdout,'');
    assert.throws(()=>readFileSync(blocked),{code:'ENOENT'});
  }
});

test('mcp-config recovers a launchable credential-free stanza for exactly one saved MCP binding', {timeout:12000}, t=>{
  const parent=realpathSync(tmpdir());
  const root=mkdtempSync(join(parent,'wechat mcp config '));
  t.after(()=>{
    assert.equal(dirname(realpathSync(root)),parent);
    rmSync(root,{recursive:true,force:true,maxRetries:10,retryDelay:30});
  });
  const repo=fileURLToPath(new URL('..',import.meta.url));
  for(const p of ['src','scripts','adapters','package.json']) cpSync(join(repo,p),join(root,p),{recursive:true,filter:x=>!x.endsWith('worker.js')});
  const selected=resolveBindingPaths({repoDir:root,binding:'offline-mcp'});
  const unrelated=resolveBindingPaths({repoDir:root,binding:'offline-file'});
  mkdirSync(selected.baseDir,{recursive:true});
  mkdirSync(unrelated.baseDir,{recursive:true});
  const config='ADAPTER=mcp\nPORT=9755\nRELAY_URL=https://fixture-private-host.invalid\nRELAY_TOKEN=fixture-private-inline\n';
  writeFileSync(selected.envFile,config);
  writeFileSync(selected.tokenFile,'fixture-private-on-disk');
  writeFileSync(unrelated.envFile,'ADAPTER=file\nPORT=9756\n');
  const guard=join(root,'offline.cjs');
  writeFileSync(guard,[
    "const fs=require('node:fs'), cp=require('node:child_process'),read=fs.readFileSync;",
    "fs.readFileSync=(p,...args)=>{if(String(p).endsWith('.relay-token')) throw Error('unexpected token read');return read(p,...args)};",
    "cp.spawn=()=>{throw Error('unexpected child launch')};",
    "require('node:module').syncBuiltinESMExports();",
    "globalThis.fetch=()=>{throw Error('unexpected request')};",
  ].join('\n'));
  const env={...process.env,NODE_OPTIONS:'',BINDING:'offline-file',ADAPTER:'mcp',RELAY_TOKEN:'fixture-private-env',RELAY_URL:'',WORKER_URL:'',PORT:''};
  const start=(...args)=>spawnSync(process.execPath,['-r',guard,join(root,'scripts','setup.mjs'),'mcp-config',...args],
    {cwd:root,windowsHide:true,encoding:'utf8',timeout:4000,env});
  const saved=start('--binding',selected.name);
  assert.equal(saved.status,0,saved.stderr);
  const stanza=JSON.parse(saved.stdout);
  assert.deepEqual(Object.keys(stanza.mcpServers),['wechat-offline-mcp']);
  const launch=stanza.mcpServers['wechat-offline-mcp'];
  assert.equal(launch.command,'node');
  assert.deepEqual(launch.env,{BINDING:'offline-mcp'});
  assert.deepEqual(launch.args,[join(root,'adapters','mcp-server.mjs')]);
  assert.doesNotMatch(saved.stdout+saved.stderr,/fixture-private|RELAY_TOKEN|\/\/|9755/);
  const launched=spawnSync(process.execPath,['-r',guard,...launch.args],{cwd:parent,windowsHide:true,encoding:'utf8',timeout:4000,
    env:{...env,...launch.env},input:JSON.stringify({jsonrpc:'2.0',id:42,method:'tools/list',params:{}})+'\n'});
  assert.equal(launched.status,0,launched.stderr);
  const response=JSON.parse(launched.stdout);
  assert.equal(response.id,42);
  assert.ok(response.result.tools.some(x=>x.name==='wechat_read_retained_inbox'));
  assert.doesNotMatch(launched.stdout+launched.stderr,/fixture-private/);
  const pinned=start('--binding',selected.name,'--absolute-node');
  assert.equal(pinned.status,0,pinned.stderr);
  const absolute=JSON.parse(pinned.stdout).mcpServers['wechat-offline-mcp'];
  assert.deepEqual(absolute,{...launch,command:process.execPath});
  assert.doesNotMatch(pinned.stdout+pinned.stderr,/fixture-private|RELAY_TOKEN|9755/);
  const envWithoutNode={...env,...absolute.env,Path:'',PATH:''};
  const viaPath=spawnSync(absolute.command,['-r',guard,...absolute.args],{cwd:parent,windowsHide:true,encoding:'utf8',timeout:4000,
    env:envWithoutNode,input:JSON.stringify({jsonrpc:'2.0',id:53,method:'tools/list',params:{}})+'\n'});
  assert.equal(viaPath.status,0,viaPath.stderr);
  assert.equal(JSON.parse(viaPath.stdout).id,53);
  const manifest=join(root,'package.json');
  const packageMetadata=JSON.parse(readFileSync(manifest,'utf8'));
  const detectVersion=()=>{
    const result=spawnSync(absolute.command,['-r',guard,...absolute.args],{cwd:parent,windowsHide:true,encoding:'utf8',timeout:4000,
      env:envWithoutNode,input:JSON.stringify({jsonrpc:'2.0',id:54,method:'initialize',params:{}})+'\n'});
    assert.equal(result.status,0,result.stderr);
    assert.doesNotMatch(result.stdout+result.stderr,/fixture-private/);
    return JSON.parse(result.stdout).result.serverInfo.version;
  };
  assert.equal(detectVersion(),packageMetadata.version);
  writeFileSync(manifest,JSON.stringify({...packageMetadata,version:'99.4.1-offline.2+smoke'}));
  assert.equal(detectVersion(),'99.4.1-offline.2+smoke');
  writeFileSync(manifest,JSON.stringify({...packageMetadata,version:'fixture-private-path-or-metadata'}));
  assert.equal(detectVersion(),'unknown');
  for(const args of [['--binding',unrelated.name],['--binding','not-present'],['--binding',selected.name,'--port','9756'],
    ['--binding',selected.name,'--absolute-node=invalid']]){
    const refused=start(...args);
    assert.equal(refused.status,1);
    assert.equal(refused.stdout,'');
    assert.match(refused.stderr,/MCP binding|mcp-config arguments/);
  }
  assert.equal(readFileSync(selected.envFile,'utf8'),config);
  assert.deepEqual(readdirSync(join(root,'bindings')).sort(),[unrelated.name,selected.name]);
});
