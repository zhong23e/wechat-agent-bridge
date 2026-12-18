import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, realpathSync, rmSync, truncateSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

function tempFolderForMcpFrameTest(t) {
  const parent = realpathSync(tmpdir());
  const root = mkdtempSync(join(parent, 'wechat-mcp-frame-'));
  t.after(() => {
    assert.equal(dirname(realpathSync(root)), parent);
    rmSync(root, { recursive: true, force: true });
  });
  const guard = join(root, 'offline.cjs');
  writeFileSync(guard, "globalThis.fetch=()=>{throw Error('unexpected network in local MCP frame test')};\n");
  return { root, guard };
}
import { fileURLToPath } from 'node:url';

test('actual MCP stdio previews chosen upload metadata without opening contents or contacting the relay',{timeout:9000},t=>{
  const {root,guard}=tempFolderForMcpFrameTest(t);
  const selected=join(root,'fixture-private-preview.txt');
  const empty=join(root,'fixture-private-empty.txt');
  const oversized=join(root,'fixture-private-large.png');
  const bytes='fixture-private actual preview contents';
  writeFileSync(selected,bytes);writeFileSync(empty,'');
  writeFileSync(oversized,'');truncateSync(oversized,20*1024*1024+1);
  writeFileSync(guard,[
    'const fs=require("node:fs"),open=fs.openSync,read=fs.readFileSync;',
    'const data=p=>String(p).includes("fixture-private-");',
    'const block=()=>{throw Error("preview content opened or relay called");};',
    'fs.openSync=(p,...a)=>data(p)?block():open(p,...a);',
    'fs.readFileSync=(p,...a)=>data(p)?block():read(p,...a);',
    'globalThis.fetch=block;require("node:module").syncBuiltinESMExports();',
  ].join('\n'));
  const entry=fileURLToPath(new URL('../adapters/mcp-server.mjs',import.meta.url));
  const call=(id,args)=>({jsonrpc:'2.0',id,method:'tools/call',params:{name:'wechat_preview_media',arguments:args}});
  const requests=[{jsonrpc:'2.0',id:1,method:'tools/list'},call(2,{kind:'file',file_path:selected}),
    call(3,{kind:'image',file_path:empty}),call(4,{kind:'video',file_path:join(root,'fixture-private-not-there.txt')}),
    call(5,{kind:'voice',file_path:selected}),call(6,{kind:'file',file_path:selected,to_user_id:'fixture-private-receiver'}),
    call(7,{kind:'image',file_path:oversized})];
  const result=spawnSync(process.execPath,['-r',guard,entry],{cwd:root,windowsHide:true,encoding:'utf8',timeout:7000,
    input:requests.map(x=>JSON.stringify(x)).join('\n')+'\n',env:{...process.env,NODE_OPTIONS:'',BINDING:'offline-preview-fixture',
      RELAY_TOKEN:'offline-preview-synthetic-token',RELAY_URL:'http://127.0.0.1:1',WORKER_URL:''}});
  assert.equal(result.status,0,result.stderr);
  const reply=result.stdout.trim().split('\n').map(row=>JSON.parse(row));
  assert.equal(reply[0].result.tools.filter(x=>x.name==='wechat_preview_media').length,1);
  const body=index=>JSON.parse(reply[index].result.content[0].text);
  assert.deepEqual(body(1),{ok:true,preview_only:true,kind:'file',bytes:Buffer.byteLength(bytes)});
  assert.equal(body(2).error,'empty_media_payload');
  assert.equal(body(3).error,'media_source_unavailable:video');
  assert.ok(reply[4].result.isError);
  assert.ok(reply[5].result.isError);
  assert.equal(body(6).error,'media_too_large:image:20971521>20971520');
  assert.doesNotMatch(result.stdout+result.stderr,/fixture-private-|preview content opened|relay called|offline-preview-synthetic-token/);
});

test('actual MCP stdio rejects blank or non-string direct messages before network',{timeout:8500},t=>{
  const {root,guard}=tempFolderForMcpFrameTest(t);
  const traces=join(root,'unexpected-relay-call');
  writeFileSync(guard,["const fs=require('node:fs');","globalThis.fetch=()=>{fs.writeFileSync(process.env.FIXTURE_MCP_EMPTY_TRACE,'unexpected');throw Error('network touched');};"].join('\n'));
  const entry=fileURLToPath(new URL('../adapters/mcp-server.mjs',import.meta.url));
  const call=(id,name,text)=>({jsonrpc:'2.0',id,method:'tools/call',params:{name,arguments:{text,to_user_id:'offline-synthetic-owner'}}});
  const cases=[call(1,'wechat_send_text',' \r\n'),call(2,'wechat_push_text','\t '),call(3,'wechat_send_text',42)];
  const out=spawnSync(process.execPath,['-r',guard,entry],{cwd:root,windowsHide:true,encoding:'utf8',timeout:6500,
    input:cases.map(x=>JSON.stringify(x)).join('\n')+'\n',env:{...process.env,NODE_OPTIONS:'',BINDING:'offline-empty-text-fixture',
      RELAY_TOKEN:'test-token-never-shared',RELAY_URL:'http://127.0.0.1:1',WORKER_URL:'',FIXTURE_MCP_EMPTY_TRACE:traces}});
  assert.equal(out.status,0,out.stderr);
  const result=out.stdout.trim().split('\n').map(x=>JSON.parse(x));
  assert.deepEqual(result.map(x=>x.result.isError),[true,true,true]);
  assert.deepEqual(result.map(x=>JSON.parse(x.result.content[0].text).error),['empty_reply_text','empty_reply_text','empty_reply_text']);
  assert.equal(existsSync(traces),false);
});

test('actual MCP stdio bounds frames by bytes and stays responsive with ordered UTF-8 requests', { timeout: 12000 }, t => {
  const { root, guard } = tempFolderForMcpFrameTest(t);
  const entry = fileURLToPath(new URL('../adapters/mcp-server.mjs', import.meta.url));
  const cap = 2 * 1024 * 1024;
  const request = size => {
    const prefix = '{"jsonrpc":"2.0","id":"测","method":"ping","params":{"note":"';
    const suffix = '"}}';
    const available = size - Buffer.byteLength(prefix+suffix);
    return prefix + '测'.repeat(Math.floor(available / 3)) + 'x'.repeat(available % 3) + suffix;
  };
  const input = Buffer.concat([
    Buffer.from(request(cap + 1) + '\n' + request(cap) + '\n'),
    Buffer.from([0x7b, 0xff, 0x7d, 0x0a]),
    Buffer.from('{"jsonrpc":"2.0","method":"notifications/initialized"}\n{"jsonrpc":"2.0","id":3,"method":"ping"}\r\n'),
    Buffer.from('{"jsonrpc":"2.0","id":4,"method":"ping"}'),
  ]);
  const child = spawnSync(process.execPath, ['-r', guard, entry], {
    cwd: root, windowsHide: true, encoding: 'utf8', input, timeout: 8500, maxBuffer: 256 * 1024,
    env: { ...process.env, NODE_OPTIONS: '', BINDING: 'offline-stdio-frame-fixture', RELAY_TOKEN: 'offline-stdio-token',
      RELAY_URL: 'http://127.0.0.1:1', WORKER_URL: '', PORT: '', HTTPS_PROXY: '', HTTP_PROXY: '', ALL_PROXY: '' },
  });
  assert.equal(child.status, 0, child.error?.message || child.stderr);
  const results = child.stdout.trim().split('\n').map(line => JSON.parse(line));
  assert.deepEqual(results.map(x => x.id), [null, '测', null, 3, 4]);
  assert.equal(results[0].error.message, 'MCP frame too large');
  assert.equal(results[2].error.code, -32700);
  for (const i of [1,3,4]) assert.deepEqual(results[i].result, {});
  assert.equal(child.stderr, '');
});
