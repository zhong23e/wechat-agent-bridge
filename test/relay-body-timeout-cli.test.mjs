import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

async function fixture(t, route) {
  const parent = realpathSync(tmpdir());
  const root = mkdtempSync(join(parent,'wechat-relay-body-timeout-'));
  const state = join(root,'state');
  mkdirSync(state);
  writeFileSync(join(state,'session.json'),JSON.stringify({
    bot_token:'offline-session',ilink_user_id:'fixture-owner',ilink_bot_id:'fixture-bot',
  }));
  writeFileSync(join(state,'poll_error.json'),'fixture-poll-diagnostic');
  const upstream = createServer(async (req,res)=> {
    const chunks=[];
    for await(const chunk of req) chunks.push(chunk);
    const body=chunks.length?JSON.parse(Buffer.concat(chunks).toString('utf8')):null;
    res.setHeader('content-type','application/json');
    route(new URL(req.url,'http://fixture.invalid').pathname,res,body);
  });
  upstream.listen(0,'127.0.0.1');
  await once(upstream,'listening');
  const preload = join(root,'network-fixture.cjs');
  writeFileSync(preload,[
    "const http = require('node:http');",
    "Object.defineProperty(globalThis, 'crypto', { configurable: true, value: undefined });",
    "const realListen = http.Server.prototype.listen;",
    "http.Server.prototype.listen = function(...args) {",
    "  this.once('listening', () => console.log('FIXTURE_PORT ' + this.address().port));",
    "  return realListen.apply(this,args);",
    "};",
    "const realFetch = globalThis.fetch;",
    "globalThis.fetch = (url,options) => {",
    "  const { pathname } = new URL(url);",
    "  if (!['/ilink/bot/getupdates','/ilink/bot/sendmessage','/ilink/bot/get_qrcode_status'].includes(pathname)) throw new Error('unexpected HTTP');",
    "  return realFetch(new URL(pathname,process.env.FIXTURE_UPSTREAM),options);",
    "};",
    "const realTimeout = globalThis.setTimeout;",
    "globalThis.setTimeout = (callback, ms, ...args) => realTimeout(callback, ms === 15000 ? 250 : ms, ...args);",
  ].join('\n'));
  const child = spawn(process.execPath,['-r',preload,fileURLToPath(new URL('../src/local-relay.mjs',import.meta.url))],{
    cwd:root,windowsHide:true,
    env:{...process.env,NODE_OPTIONS:'',BINDING:'offline-timeout',PORT:'0',RELAY_TOKEN:'offline-token',
      RELAY_STATE_DIR:state,MUSE_WECHAT_RELAY_DIR:root,FIXTURE_UPSTREAM:'http://127.0.0.1:'+upstream.address().port,
      HTTP_PROXY:'',HTTPS_PROXY:'',ALL_PROXY:'',NO_PROXY:'127.0.0.1'},
  });
  const closed = once(child,'close');
  t.after(async()=> {
    if (child.exitCode===null && child.signalCode===null) child.kill('SIGKILL');
    await closed;
    upstream.closeAllConnections?.();
    await new Promise(resolve=>upstream.close(resolve));
    assert.equal(dirname(realpathSync(root)),parent);
    rmSync(root,{recursive:true,force:true});
  });
  let out='',err='',port=0;
  child.stdout.setEncoding('utf8').on('data',chunk=>{
    out+=chunk;
    port=Number(out.match(/FIXTURE_PORT (\d+)/)?.[1]||0);
  });
  child.stderr.setEncoding('utf8').on('data',chunk=>{err+=chunk;});
  const deadline=Date.now()+4000;
  while(!port && child.exitCode===null && Date.now()<deadline) await delay(15);
  assert.ok(port,'fixture relay must listen: '+out+err);
  function request(path,body) {
    return fetch('http://127.0.0.1:'+port+path,{
      method:body===undefined?'GET':'POST',signal:AbortSignal.timeout(2300),
      headers:{authorization:'Bearer offline-token','content-type':'application/json'},
      body:body===undefined?undefined:JSON.stringify(body),
    });
  }
  return {
    request, port, stdout:()=>out,
    cursorExists:()=>existsSync(join(state,'cursor.json')),
    session:()=>readFileSync(join(state,'session.json'),'utf8'),
    diagnostic:()=>existsSync(join(state,'poll_error.json')),
    cursor:()=>readFileSync(join(state,'cursor.json'),'utf8'),
    inbox:()=>readFileSync(join(state,'inbox.json'),'utf8'),
    setInbox:body=>writeFileSync(join(state,'inbox.json'),body),
    seen:()=>readFileSync(join(state,'seen.json'),'utf8'),
    setSeen:body=>writeFileSync(join(state,'seen.json'),body),
  };
}

test('local relay CLI health identifies the installed runtime version without contacting WeChat', {timeout:10000}, async t => {
  const relay=await fixture(t,()=>assert.fail('health must not contact the upstream'));
  const local=JSON.parse(readFileSync(new URL('../package.json',import.meta.url),'utf8'));
  const result=await relay.request('/health');
  assert.equal(result.status,200);
  const data=await result.json();
  assert.equal(data.version,local.version);
  assert.doesNotMatch(JSON.stringify(data),/offline-session|fixture-owner/);
});

test('actual local relay rejects a stale explicit push proof after the same owner signs in again',{timeout:12000},async t=>{
  let stage=0;const sent=[];
  const a=await fixture(t,(route,res,body)=>{
    if(route.endsWith('/get_qrcode_status')){stage=1;res.end(JSON.stringify({status:'confirmed',
      bot_token:'offline-replacement-only',ilink_user_id:'fixture-owner',ilink_bot_id:'fixture-bot'}));return;}
    if(route.endsWith('/getupdates')){res.end(JSON.stringify({ret:0,get_updates_buf:'offline-push-cursor-'+stage,
      msgs:[{message_id:8460+stage,from_user_id:'fixture-owner',to_user_id:'fixture-bot',session_id:'offline-fixture-conversation',
       context_token:'offline-cache-context-'+stage}]}));return;}
    if(route.endsWith('/sendmessage')){sent.push(body);res.end(JSON.stringify({ret:0,message_id:9840+sent.length}));return;}
    res.statusCode=400;res.end(JSON.stringify({ret:-1}));
  });
  const owner=async()=>{const response=await a.request('/whoami');assert.equal(response.status,200);return (await response.json()).file_push_binding;};
  assert.equal((await a.request('/poll',{})).status,200);const first=await owner();assert.match(first,/^[a-f0-9]{64}$/);
  assert.equal((await a.request('/login/status?qrcode=offline-fixture-qr')).status,200);
  assert.equal((await a.request('/poll',{})).status,200);const replacement=await owner();assert.notEqual(first,replacement);
  const old=await a.request('/push',{to_user_id:'fixture-owner',text:'old synthetic attempt',reply_binding:first});
  assert.equal(old.status,409);assert.deepEqual(await old.json(),{ok:false,error:'binding_scope_changed'});assert.equal(sent.length,0);
  const fresh=await a.request('/push',{to_user_id:'fixture-owner',text:'new synthetic authorized attempt',reply_binding:replacement});
  assert.equal(fresh.status,200);assert.equal((await fresh.json()).message_id,9841);
  assert.deepEqual(sent.map(x=>x.msg.context_token),['offline-cache-context-1']);
  assert.ok(sent.every(x=>!Object.hasOwn(x,'reply_binding')&&!Object.hasOwn(x.msg,'reply_binding')));
});

test('local relay validates its port before touching credentials or starting a listener', t => {
  const parent=realpathSync(tmpdir()), root=mkdtempSync(join(parent,'wechat-invalid-relay-port-'));
  t.after(()=>{
    assert.equal(dirname(realpathSync(root)),parent);
    rmSync(root,{recursive:true,force:true});
  });
  const name='offline-start-port';
  const home=join(root,'bindings',name);
  mkdirSync(home,{recursive:true});
  writeFileSync(join(home,'.relay-token'),'fixture-private-not-actual');
  const guard=join(root,'guard.cjs');
  writeFileSync(guard,[
    "const fs=require('node:fs'),read=fs.readFileSync;",
    "fs.readFileSync=(p,...args)=>{if(String(p).endsWith('.relay-token'))throw Error('unexpected credential read');return read(p,...args)};",
    "require('node:module').syncBuiltinESMExports();",
    "globalThis.fetch=()=>{throw Error('unexpected network')};",
  ].join('\n'));
  const state=join(root,'unexpected-state');
  for (const port of ['65536','1e2','-1','fixture-private-port']) {
    const child=spawnSync(process.execPath,['-r',guard,fileURLToPath(new URL('../src/local-relay.mjs',import.meta.url))],
      {cwd:root,windowsHide:true,encoding:'utf8',timeout:4000,env:{...process.env,NODE_OPTIONS:'',BINDING:name,
        PORT:port,RELAY_TOKEN:'',MUSE_WECHAT_RELAY_DIR:root,RELAY_STATE_DIR:state}});
    assert.equal(child.status,1,child.error?.message||child.stderr);
    assert.match(child.stderr,/Invalid local relay PORT/);
    assert.doesNotMatch(child.stdout+child.stderr,/fixture-private-|unexpected credential read|unexpected network/);
    assert.equal(existsSync(state),false);
  }
});

test('local relay reports an occupied port without disrupting that listener', {timeout:10000},async t=>{
  const parent=realpathSync(tmpdir()), root=mkdtempSync(join(parent,'wechat-relay-port-conflict-'));
  const other=createServer((req,res)=>res.end('harmless fixture listener'));
  other.listen(0,'127.0.0.1');
  await once(other,'listening');
  t.after(async()=>{
    other.closeAllConnections?.();
    await new Promise(resolve=>other.close(resolve));
    assert.equal(dirname(realpathSync(root)),parent);
    rmSync(root,{recursive:true,force:true});
  });
  const port=other.address().port;
  const child=spawnSync(process.execPath,[fileURLToPath(new URL('../src/local-relay.mjs',import.meta.url))],{
    cwd:root,windowsHide:true,encoding:'utf8',timeout:4500,
    env:{...process.env,NODE_OPTIONS:'',BINDING:'offline-port-conflict',PORT:String(port),RELAY_TOKEN:'synthetic-port-token',
      RELAY_STATE_DIR:join(root,'state'),MUSE_WECHAT_RELAY_DIR:root},
  });
  assert.equal(child.status,1,child.error?.message||child.stderr);
  assert.match(child.stderr,/Local relay port is already in use/);
  assert.doesNotMatch(child.stderr,/synthetic-port-token|Error: listen|Unhandled/);
  assert.equal(await (await fetch('http://127.0.0.1:'+port,{signal:AbortSignal.timeout(1000)})).text(),'harmless fixture listener');
});

test('local relay startup logs the actual healthy loopback port when PORT is zero', {timeout:10000}, async t=>{
  const a=await fixture(t,()=>assert.fail('startup health must not contact upstream'));
  assert.equal((await a.request('/health')).status,200);
  assert.ok(a.stdout().includes('listening on http://127.0.0.1:'+a.port+' '),a.stdout());
});

test('local relay CLI frees the poll lock when upstream stalls mid-body and can poll again', {timeout:10000}, async t=> {
  let polls=0;
  const a=await fixture(t,(path,res)=>{
    assert.equal(path,'/ilink/bot/getupdates');
    if (++polls===1) {
      res.write('{"ret":');
      return;
    }
    res.end(JSON.stringify({ret:0,get_updates_buf:'offline-next-cursor',
      msgs:[{message_id:31,from_user_id:'fixture-owner',item_list:[{type:1,text_item:{text:'offline next'}}]}]}));
  });
  const stalled=await a.request('/poll',{peek:true,timeout_ms:250});
  assert.equal(stalled.status,200);
  assert.equal((await stalled.json()).timed_out,true);
  assert.equal(a.cursorExists(),false,'incomplete response cannot advance cursor');
  const next=await a.request('/poll',{peek:true,timeout_ms:250});
  assert.equal(next.status,200);
  assert.equal((await next.json()).received,1);
  assert.equal((await (await a.request('/inbox')).json()).messages[0].text,'offline next');
  assert.equal(polls,2);
});

test('local relay CLI classifies a stalled send as timeout, not a successful message', {timeout:10000}, async t=> {
  let sends=0;
  const a=await fixture(t,(path,res)=>{
    assert.equal(path,'/ilink/bot/sendmessage');
    if (++sends===1) res.write('{"ret":0,');
    else res.end('{"ret":0,"message_id":42}');
  });
  const payload={text:'offline test',to_user_id:'fixture-owner'};
  const stalled=await a.request('/send',payload);
  assert.equal(stalled.status,504);
  assert.deepEqual(await stalled.json(),{ok:false,error:'upstream_timeout'});
  assert.equal(sends,1,'the relay does not retry the submitted request');
  const next=await a.request('/send',payload);
  assert.equal(next.status,200);
  assert.equal((await next.json()).message_id,42);
});

test('local relay CLI accepts string or integer message IDs but rejects malformed receipts', {timeout:10000}, async t=> {
  const invalid=[false,true,{},['512'],0,-1,1.5,'  '];
  const valid=[42,'93788923829382719832'];
  const upstreamIds=[...invalid,...valid];
  const a=await fixture(t,(path,res)=>{
    assert.equal(path,'/ilink/bot/sendmessage');
    res.end(JSON.stringify({ret:0,message_id:upstreamIds.shift()}));
  });
  for (const id of invalid) {
    const result=await a.request('/send',{text:'offline test',to_user_id:'fixture-owner'});
    assert.equal(result.status,502,'not a confirmation: '+JSON.stringify(id));
    assert.deepEqual(await result.json(),{ok:false,error:'send_not_confirmed'});
  }
  for (const id of valid) {
    const result=await a.request('/send',{text:'offline test',to_user_id:'fixture-owner'});
    assert.equal(result.status,200);
    assert.equal((await result.json()).message_id,id);
  }
});

test('local relay CLI refuses a message ID carried by a failed upstream status', {timeout:10000}, async t=>{
  const a=await fixture(t,(path,res)=>{
    assert.equal(path,'/ilink/bot/sendmessage');
    res.statusCode=503;
    res.end('{"ret":0,"message_id":901}');
  });
  const result=await a.request('/send',{text:'offline text',to_user_id:'fixture-owner'});
  assert.equal(result.status,502);
  assert.deepEqual(await result.json(),{ok:false,error:'send_not_confirmed'});
});

test('local relay CLI preserves a working login on malformed responses and discloses only known QR states', {timeout:10000}, async t=>{
  let payload;
  const fixtureOwner='new-offline-owner';
  const valid={status:'confirmed',bot_token:'new-offline-token',ilink_bot_id:'new-offline-bot',ilink_user_id:fixtureOwner,baseurl:'sz.ilinkai.weixin.qq.com'};
  const a=await fixture(t,(path,res)=>{
    assert.equal(path,'/ilink/bot/get_qrcode_status');
    res.end(JSON.stringify(payload));
  });
  const original=a.session();
  assert.equal(a.diagnostic(),true);
  const check=()=>a.request('/login/status?qrcode=offline-qr');
  for(const patch of [{bot_token:{}},{bot_token:'bad\r\nvalue'},{bot_token:'  '},{ilink_bot_id:['offline-unexpected-field']},
    {ilink_user_id:'offline-unexpected-field\n'},{baseurl:['offline-unexpected-field']}]){
    payload={...valid,...patch};
    const response=await check();
    assert.equal(response.status,502);
    assert.deepEqual(await response.json(),{ok:false,error:'upstream_bad_response'});
    assert.equal(a.session(),original);
    assert.equal(a.diagnostic(),true);
  }
  for(const [status,expected] of [['offline-unexpected-field','unknown'],[{name:'confirmed'},'unknown'],
    ['confirmed_but_need_verifycode','confirmed_but_need_verifycode'],['wait','wait']]){
    payload={...valid,status};
    const response=await check();
    assert.equal(response.status,200);
    assert.deepEqual(await response.json(),{ok:true,status:expected,logged_in:false});
    assert.equal(a.session(),original);
  }
  payload=valid;
  const completed=await check();
  assert.equal(completed.status,200);
  assert.deepEqual(await completed.json(),{ok:true,status:'confirmed',logged_in:true,bot_tail:'-bot',
    ilink_bot_id:'new-offline-bot',ilink_user_id:fixtureOwner});
  const stored=JSON.parse(a.session());
  assert.equal(stored.bot_token,valid.bot_token);
  assert.equal(a.diagnostic(),false);
  assert.equal(stored.baseurl,'https://sz.ilinkai.weixin.qq.com');
});

test('local relay CLI asks for a fresh upstream cursor on a changed login and preserves same login resume', {timeout:10000}, async t=>{
  const previous={status:'confirmed',bot_token:'offline-session',ilink_user_id:'fixture-owner',ilink_bot_id:'fixture-bot'};
  let auth=previous, nextCursor='fixture-prior-cursor';
  const observations=[];
  const a=await fixture(t,(path,res,body)=>{
    if(path==='/ilink/bot/get_qrcode_status'){res.end(JSON.stringify(auth));return;}
    assert.equal(path,'/ilink/bot/getupdates');
    observations.push(body.get_updates_buf);
    res.end(JSON.stringify({ret:0,msgs:[],get_updates_buf:nextCursor}));
  });
  const login=async()=>assert.equal((await a.request('/login/status?qrcode=offline-qr')).status,200);
  const poll=async()=>assert.equal((await a.request('/poll',{peek:true})).status,200);
  await poll();
  await login();
  await poll();
  assert.deepEqual(observations,['','fixture-prior-cursor']);
  auth={...previous,bot_token:'offline-replacement',ilink_user_id:'fixture-new-owner'};
  await login();
  nextCursor='';
  await poll();
  nextCursor='fixture-replacement-cursor';
  await poll();
  await poll();
  assert.deepEqual(observations,['','fixture-prior-cursor','','','fixture-replacement-cursor']);
  assert.equal(a.cursorExists(),true);
  assert.equal(Object.hasOwn(JSON.parse(a.session()),'reset_poll_cursor'),false);
});

test('actual relay CLI never treats damaged retained inbox evidence as an empty queue', {timeout:10000},async t=>{
  let stage=1, sends=0;
  const a=await fixture(t,(path,res)=>{
    if(path==='/ilink/bot/sendmessage'){sends++;res.end(JSON.stringify({ret:0,message_id:780}));return;}
    assert.equal(path,'/ilink/bot/getupdates');
    res.end(JSON.stringify({ret:0,get_updates_buf:'fixture-cursor-'+stage,msgs:[{message_id:709+stage,
      from_user_id:'fixture-owner',to_user_id:'fixture-bot',session_id:'fixture-original',message_type:1,
      context_token:'fixture-original-context',item_list:[{type:1,text_item:{text:'offline task '+stage}}]}]}));
  });
  const poll=()=>a.request('/poll',{peek:true});
  assert.equal((await poll()).status,200);
  const snap=await (await a.request('/inbox?mode=retained')).json();
  const {binding,entries}=snap;
  const [{id}]=entries;
  const original=a.inbox();
  stage=2;
  const mixed=[
    ['/poll',{peek:true}],['/inbox'],['/inbox?mode=retained'],['/inbox?ack=1'],
    ['/inbox/ack',{binding,ids:[id]}],['/inbox/reply',{binding,id,text:'offline reply'}],
    ['/inbox/reply/status',{binding,id}],['/inbox/media',{binding,id,index:0}],
  ];
  const corrupt='{"fixture-private-broken-inbox":';
  a.setInbox(corrupt);
  for(const [path,body] of mixed){
    const response=await a.request(path,body);
    assert.equal(response.status,500,path);
    assert.deepEqual(await response.json(),{ok:false,error:'inbox_state_unavailable'},path);
    assert.equal(a.inbox(),corrupt,path);
    assert.equal(a.cursor(),'fixture-cursor-1',path);
  }
  a.setInbox('[null]');
  const badRow=await poll();
  assert.deepEqual(await badRow.json(),{ok:false,error:'inbox_state_unavailable'});
  assert.equal(a.inbox(),'[null]');
  assert.equal(sends,0);
  a.setInbox(original);
  assert.equal((await poll()).status,200);
  const resumed=await (await a.request('/inbox?mode=retained')).json();
  assert.deepEqual(resumed.entries.map(entry=>entry.message.message_id),[710,711]);
  assert.equal(resumed.entries[0].id,id);
  assert.equal(a.cursor(),'fixture-cursor-2');
});

test('actual relay CLI preserves a damaged seen ledger and its valid inbox until dedupe can be verified', {timeout:10000},async t=>{
  let batch=1;
  const a=await fixture(t,(path,res)=>{
    assert.equal(path,'/ilink/bot/getupdates');
    res.end(JSON.stringify({ret:0,get_updates_buf:'fixture-seen-cursor-'+batch,msgs:[{message_id:714+batch,
      from_user_id:'fixture-owner',to_user_id:'fixture-bot',session_id:'offline-original',message_type:1,
      context_token:'offline-fixture-context',item_list:[{type:1,text_item:{text:'offline task '+batch}}]}]}));
  });
  const poll=()=>a.request('/poll',{peek:true});
  assert.equal((await poll()).status,200);
  const retain=await (await a.request('/inbox?mode=retained')).json();
  const id=retain.entries[0].id;
  const validSeen=a.seen(), validInbox=a.inbox();
  batch=2;
  for(const bad of ['{"fixture-private-corrupt"', '[42]']){
    a.setSeen(bad);
    for(const [path,body] of [['/poll',{peek:true}],['/inbox/ack',{binding:retain.binding,ids:[id]}],['/inbox?ack=1']]){
      const response=await a.request(path,body);
      assert.equal(response.status,500,path);
      assert.deepEqual(await response.json(),{ok:false,error:'inbox_dedupe_unavailable'},path);
      assert.equal(a.inbox(),validInbox,path);
      assert.equal(a.seen(),bad,path);
      assert.equal(a.cursor(),'fixture-seen-cursor-1',path);
    }
    const stillVisible=await (await a.request('/inbox?mode=retained')).json();
    assert.equal(stillVisible.entries[0].id,id);
  }
  a.setSeen(validSeen);
  assert.equal((await poll()).status,200);
  const ack=await a.request('/inbox/ack',{binding:retain.binding,ids:[id]});
  assert.deepEqual(await ack.json(),{ok:true,acknowledged:1});
  assert.deepEqual((await (await a.request('/inbox')).json()).messages.map(m=>m.message_id),[716]);
  assert.equal(a.cursor(),'fixture-seen-cursor-2');
});

test('local relay CLI refuses a resend when the record has malformed retained reply evidence', {timeout:10000},async t=>{
  let sends=0;
  const a=await fixture(t,(path,res)=>{
    if(path==='/ilink/bot/sendmessage'){sends++;res.end(JSON.stringify({ret:0,message_id:787}));return;}
    assert.equal(path,'/ilink/bot/getupdates');
    res.end(JSON.stringify({ret:0,get_updates_buf:'fixture-ack-cursor',msgs:[{message_id:786,
      from_user_id:'fixture-owner',to_user_id:'fixture-bot',session_id:'offline-original',message_type:1,context_token:'offline-fixture-context',
      item_list:[{type:1,text_item:{text:'offline original'}}]}]}));
  });
  assert.equal((await a.request('/poll',{peek:true})).status,200);
  const snapshot=await (await a.request('/inbox?mode=retained')).json();
  const args={binding:snapshot.binding,id:snapshot.entries[0].id};
  const original=a.inbox();
  const reply=()=>a.request('/inbox/reply',{...args,text:'offline answer'});
  const status=()=>a.request('/inbox/reply/status',args);
  for(const damaged of [null,false,{}, {digest:'fixture-private-bad'}, {digest:'a'.repeat(64),message_id:false}]){
    const rows=JSON.parse(original);
    rows[0]._relay_inbox_reply=damaged;
    const body=JSON.stringify(rows);
    a.setInbox(body);
    for(const run of [status,reply]){
      const response=await run();
      assert.equal(response.status,500);
      assert.deepEqual(await response.json(),{ok:false,error:'inbox_reply_state_unavailable'});
      assert.equal(a.inbox(),body);
    }
    assert.equal(sends,0);
  }
  a.setInbox(original);
  assert.deepEqual(await (await status()).json(),{ok:true,state:'not_submitted'});
  assert.deepEqual(await (await reply()).json(),{ok:true,message_id:787});
  assert.deepEqual(await (await reply()).json(),{ok:true,message_id:787,previously_confirmed:true});
  assert.deepEqual(await (await status()).json(),{ok:true,state:'confirmed',message_id:787});
  assert.equal(sends,1);
});

test('local relay CLI refuses an ambiguous retained receipt without partially acknowledging anything', {timeout:10000},async t=>{
  const a=await fixture(t,(path,res)=>{
    assert.equal(path,'/ilink/bot/getupdates');
    res.end(JSON.stringify({ret:0,get_updates_buf:'fixture-duplicate-cursor',msgs:[821,822,823].map(message_id=>({
      message_id,from_user_id:'fixture-owner',to_user_id:'fixture-bot',session_id:'offline-original',
      message_type:1,context_token:'offline-fixture',item_list:[{type:1,text_item:{text:'offline synthetic'}}],
    }))}));
  });
  assert.equal((await a.request('/poll',{peek:true})).status,200);
  const snapshot=await (await a.request('/inbox?mode=retained')).json();
  const ids=snapshot.entries.map(row=>row.id), original=a.inbox();
  assert.equal(new Set(ids).size,3);
  const ambiguous=JSON.parse(original);
  ambiguous[1]._relay_inbox_receipt=ids[0];
  const bad=JSON.stringify(ambiguous);
  a.setInbox(bad);
  const okOrError={ok:false,error:'inbox_receipt_ambiguous'};
  const read=await a.request('/inbox?mode=retained&limit=1');
  assert.equal(read.status,409);
  assert.deepEqual(await read.json(),okOrError);
  const chosen={binding:snapshot.binding,ids:[ids[0],ids[2]]};
  const refused=await a.request('/inbox/ack',chosen);
  assert.equal(refused.status,409);
  assert.deepEqual(await refused.json(),okOrError);
  assert.equal(a.inbox(),bad);
  assert.equal(a.cursor(),'fixture-duplicate-cursor');
  a.setInbox(original);
  const ack=await a.request('/inbox/ack',{binding:chosen.binding,ids:[ids[0]]});
  assert.deepEqual(await ack.json(),{ok:true,acknowledged:1});
  assert.deepEqual((await (await a.request('/inbox')).json()).messages.map(x=>x.message_id),[822,823]);
});

test('default retained snapshots and acknowledgments never expose or erase work proven to belong to a previous login', {timeout:10000},async t=>{
  let changed=false;
  const a=await fixture(t,(path,res)=>{
    if(path==='/ilink/bot/get_qrcode_status'){
      res.end(JSON.stringify({status:'confirmed',bot_token:'fixture-replacement-token',
        ilink_user_id:'offline-new-owner',ilink_bot_id:'offline-new-bot'}));return;
    }
    assert.equal(path,'/ilink/bot/getupdates');
    const ids=changed?[844]:[841,842];
    res.end(JSON.stringify({ret:0,get_updates_buf:'fixture-scope-'+Number(changed),msgs:ids.map(id=>({
      message_id:id,from_user_id:changed?'offline-new-owner':'fixture-owner',to_user_id:changed?'offline-new-bot':'fixture-bot',
      ...(id===842?{group_id:'offline-scope-unknown'}:{session_id:'offline-scope-chat',context_token:'offline-scope-context'}),
      message_type:1,item_list:[{type:1,text_item:{text:id===844?'offline new text':'offline prior private text'}}],
    }))}));
  });
  const read=path=>a.request(path).then(r=>r.json());
  const poll=()=>a.request('/poll',{peek:true});
  assert.equal((await poll()).status,200);
  const before=await read('/inbox?mode=retained');
  const oldIds=before.entries.map(x=>x.id);
  assert.equal(oldIds.length,2);
  const oldBytes=a.inbox();
  changed=true;
  assert.equal((await a.request('/login/status?qrcode=offline-qr')).status,200);
  const next=await read('/inbox?mode=retained&limit=2&projection=redacted');
  assert.notEqual(next.binding,before.binding);
  assert.deepEqual(next.entries,[]);
  assert.equal(next.total_pending,0);
  assert.deepEqual(await read('/inbox/status'),{ok:true,total_pending:0,capacity:200});
  assert.deepEqual(await (await a.request('/inbox/ack',{binding:next.binding,ids:oldIds})).json(),{ok:true,acknowledged:0});
  assert.equal(a.inbox(),oldBytes);
  assert.equal((await poll()).status,200);
  const current=await read('/inbox?mode=retained');
  assert.deepEqual(current.entries.map(x=>x.message.message_id),[844]);
  assert.deepEqual(await read('/inbox/status'),{ok:true,total_pending:1,capacity:200});
  assert.doesNotMatch(JSON.stringify(current),/offline prior private text|_relay_inbox_login/);
  const maintenance=await read('/inbox?mode=retained&scope=maintenance');
  assert.deepEqual(maintenance.entries.slice(0,2),oldIds.map(id=>({id,message:{},previous_login:true})));
  assert.equal(maintenance.entries[2].message.message_id,844);
  assert.doesNotMatch(JSON.stringify(maintenance),/offline prior private text/);
  assert.doesNotMatch(JSON.stringify(maintenance),/_relay_inbox_login/);
  const archived=await a.request('/inbox/ack',{binding:maintenance.binding,ids:oldIds,scope:'maintenance'});
  assert.deepEqual(await archived.json(),{ok:true,acknowledged:2});
  assert.deepEqual((await read('/inbox')).messages.map(x=>x.message_id),[844]);
});
