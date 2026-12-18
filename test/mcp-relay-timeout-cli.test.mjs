import { webcrypto } from 'node:crypto';
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { createRelay } from '../src/relay-core.mjs';
import { createMcpHandler } from '../adapters/mcp-server.mjs';
import { encryptAesEcb } from '../src/media.mjs';

async function fixture(t, stalledPath, customRoute = null, isolatedMedia = false) {
  const parent=realpathSync(tmpdir());
  const dir=mkdtempSync(join(parent,'wechat-mcp-relay-timeout-'));
  const requestPaths=[];
  const relay=createServer(async(req,res)=>{
    requestPaths.push(req.url);
    if(customRoute) { await customRoute(req,res); return; }
    req.resume();
    res.setHeader('content-type','application/json');
    if(req.url===stalledPath) res.write('{"ok":');
    else if(req.url==='/whoami') res.end('{"ok":true,"owner_user_id":"offline-owner"}');
    else if(req.url==='/health') res.end('{"ok":true,"logged_in":true}');
    else res.end('{"ok":true,"message_id":42}');
  });
  relay.listen(0,'127.0.0.1');
  await once(relay,'listening');
  const origin='http://127.0.0.1:'+relay.address().port;
  const preload=join(dir,'network-fixture.cjs');
  writeFileSync(preload,[
    "const realFetch = globalThis.fetch;",
    "globalThis.fetch = (url,opts) => {",
    "  if(process.env.FIXTURE_MEDIA==='1' && new URL(url).href==='https://novac2c.cdn.weixin.qq.com/c2c/offline-mcp-attachment')return realFetch(process.env.FIXTURE_ORIGIN+'/fixture-mcp-cdn',opts);",
    "  if(new URL(url).origin !== process.env.FIXTURE_ORIGIN) throw new Error('unexpected network');",
    "  return realFetch(url,opts);",
    "};",
    "const timeout = AbortSignal.timeout.bind(AbortSignal);",
    "AbortSignal.timeout = ms => timeout(ms===20000 ? 260 : ms);",
  ].join('\n'));
  const repo=isolatedMedia?join(dir,'fixture-repo'):fileURLToPath(new URL('..',import.meta.url));
  if(isolatedMedia)for(const part of ['src','adapters','scripts'])cpSync(join(fileURLToPath(new URL('..',import.meta.url)),part),join(repo,part),{recursive:true});
  const child=spawn(process.execPath,['-r',preload,join(repo,'adapters','mcp-server.mjs')],{
    cwd:dir,windowsHide:true,
    env:{...process.env,NODE_OPTIONS:'',RELAY_TOKEN:'offline-token',RELAY_URL:origin,FIXTURE_ORIGIN:origin,
      BINDING:'offline-stdio-timeout',FIXTURE_MEDIA:isolatedMedia?'1':'0',HTTP_PROXY:'',HTTPS_PROXY:'',ALL_PROXY:'',NO_PROXY:'127.0.0.1'},
  });
  const closed=once(child,'close');
  t.after(async()=>{
    if(child.exitCode===null && child.signalCode===null) child.kill('SIGKILL');
    await closed;
    relay.closeAllConnections?.();
    await new Promise(resolve=>relay.close(resolve));
    assert.equal(dirname(realpathSync(dir)),parent);
    rmSync(dir,{recursive:true,force:true});
  });
  let pending='',err='';
  const results=[];
  child.stdout.setEncoding('utf8').on('data',chunk=>{
    pending+=chunk;
    let newline=pending.indexOf('\n');
    while(newline!==-1){
      results.push(JSON.parse(pending.slice(0,newline)));
      pending=pending.slice(newline+1);
      newline=pending.indexOf('\n');
    }
  });
  child.stderr.setEncoding('utf8').on('data',chunk=>{err+=chunk;});
  function send(id,method,params) {
    child.stdin.write(JSON.stringify({jsonrpc:'2.0',id,method,params})+'\n');
  }
  async function finish(count) {
    const deadline=Date.now()+2800;
    while(results.length<count && child.exitCode===null && Date.now()<deadline) await delay(15);
    assert.equal(results.length,count,'stdio must not remain blocked: '+err);
    return results;
  }
  return {send,finish,requestPaths,repo, raw:value=>child.stdin.write(JSON.stringify(value)+'\n')};
}

test('actual MCP stdio does not dispatch notifications or malformed requests to the relay', {timeout:9500}, async t=>{
  const a=await fixture(t,'');
  const tool={name:'wechat_health',arguments:{}};
  a.send(undefined,'notifications/initialized',{});
  a.send(undefined,'tools/call',tool);
  a.send(null,'tools/call',tool);
  a.raw({jsonrpc:'1.0',id:75,method:'tools/call',params:tool});
  a.send(76,'tools/call',{name:'wechat_health',arguments:['invalid']});
  a.send(77,'ping');
  const [missingId,badVersion,badArgs,ping]=await a.finish(4);
  assert.equal(missingId.id,null);
  assert.equal(missingId.error.code,-32600);
  assert.equal(badVersion.error.code,-32600);
  assert.equal(badArgs.id,76);
  assert.equal(badArgs.error.code,-32602);
  assert.deepEqual(ping,{jsonrpc:'2.0',id:77,result:{}});
  assert.deepEqual(a.requestPaths,[]);
  a.send('health-78','tools/call',tool);
  const health=(await a.finish(5)).at(-1);
  assert.equal(health.id,'health-78');
  assert.equal(data(health).health.logged_in,true);
  assert.deepEqual([...a.requestPaths].sort(),['/health','/whoami']);
});

test('MCP stdio continues to the next request when health response stalls at the relay', {timeout:9500}, async t=>{
  const a=await fixture(t,'/health');
  a.send(1,'tools/call',{name:'wechat_health',arguments:{}});
  a.send(2,'ping');
  const [health,ping]=await a.finish(2);
  assert.equal(health.id,1);
  assert.equal(health.result.isError,true);
  assert.deepEqual(JSON.parse(health.result.content[0].text),{ok:false,error:'relay_timeout'});
  assert.deepEqual(ping,{jsonrpc:'2.0',id:2,result:{}});
  assert.equal(a.requestPaths.filter(p=>p==='/health').length,1);
});

test('MCP stdio reports an unconfirmed send without resending and preserves healthy tools', {timeout:9500}, async t=>{
  const a=await fixture(t,'/send');
  a.send(3,'tools/call',{name:'wechat_send_text',arguments:{to_user_id:'offline-owner',text:'offline fixture'}});
  a.send(4,'tools/call',{name:'wechat_health',arguments:{}});
  const [sent,health]=await a.finish(2);
  assert.equal(sent.id,3);
  assert.equal(sent.result.isError,true);
  assert.deepEqual(JSON.parse(sent.result.content[0].text),{ok:false,error:'wechat_delivery_unknown'});
  assert.equal(health.id,4);
  assert.notEqual(health.result.isError,true);
  assert.equal(JSON.parse(health.result.content[0].text).health.logged_in,true);
  assert.equal(a.requestPaths.filter(p=>p==='/send').length,1);
});

test('MCP stdio does not claim that acknowledgment failed safely after the response stalls', {timeout:9500}, async t=>{
  const a=await fixture(t,'/inbox?ack=1');
  a.send(5,'tools/call',{name:'wechat_read_inbox',arguments:{ack:true}});
  a.send(6,'ping');
  const [ack,ping]=await a.finish(2);
  assert.equal(ack.id,5);
  assert.deepEqual(JSON.parse(ack.result.content[0].text),{ok:false,error:'inbox_ack_unknown'});
  assert.equal(a.requestPaths.filter(p=>p==='/inbox?ack=1').length,1);
  assert.equal(ping.id,6);
});

function data(reply) {
  return JSON.parse(reply.result.content[0].text);
}

test('real MCP stdio retains snapshots and acknowledges only explicitly selected current receipts', {timeout:10000}, async t=>{
  const STORE_TOKEN='offline-token';
  const session={bot_token:'offline-first',ilink_user_id:'offline-owner',ilink_bot_id:'offline-bot'};
  const map=new Map([
    ['session',JSON.stringify(session)],
    ['inbox',JSON.stringify([
      {message_id:201,from_user_id:'offline-owner',text:'first offline message'},
      {message_id:202,from_user_id:'offline-owner',text:'second offline message'},
    ])],
  ]);
  const core=createRelay({cryptoImpl: webcrypto, relayToken:STORE_TOKEN,store:{
    get:async k=>map.get(k)??null,put:async(k,v)=>map.set(k,v),delete:async k=>map.delete(k),
  },fetchImpl:async()=>assert.fail('upstream must not be used for inbox tools')});
  const a=await fixture(t,'',async(req,res)=>{
    let body='';
    for await(const chunk of req) body+=chunk;
    const response=await core.handle(new Request('http://offline-relay'+req.url,{
      method:req.method,headers:{authorization:req.headers.authorization,'content-type':'application/json'},
      ...(body?{body}:{}),
    }));
    res.writeHead(response.status,Object.fromEntries(response.headers));
    res.end(await response.text());
  });
  const call=(id,name,args={})=>a.send(id,'tools/call',{name,arguments:args});
  a.send(10,'tools/list');
  call(11,'wechat_read_retained_inbox');
  call(12,'wechat_read_retained_inbox');
  const initial=await a.finish(3);
  const names=initial[0].result.tools.map(x=>x.name);
  assert.ok(names.includes('wechat_read_retained_inbox'));
  assert.ok(names.includes('wechat_ack_inbox'));
  const snapshot=data(initial[1]);
  assert.equal(snapshot.retained,true);
  assert.deepEqual(data(initial[2]),snapshot,'rereading does not delete any item');
  assert.deepEqual(snapshot.entries.map(m=>m.message.message_id),[201,202]);
  const first=snapshot.entries[0].id;
  const second=snapshot.entries[1].id;
  call(13,'wechat_ack_inbox',{binding:snapshot.binding,ids:[first,first]});
  call(14,'wechat_ack_inbox',{binding:snapshot.binding,ids:[first]});
  call(15,'wechat_ack_inbox',{binding:snapshot.binding,ids:[first]});
  call(16,'wechat_read_retained_inbox');
  const middle=await a.finish(7);
  assert.equal(middle[3].result.isError,true);
  assert.deepEqual(data(middle[3]),{ok:false,error:'invalid_inbox_receipt'});
  assert.deepEqual(data(middle[4]),{ok:true,acknowledged:1});
  assert.deepEqual(data(middle[5]),{ok:true,acknowledged:0});
  assert.deepEqual(data(middle[6]).entries.map(m=>m.message.message_id),[202]);
  assert.equal(a.requestPaths.filter(path=>path==='/inbox/ack').length,2);
  map.set('session',JSON.stringify({...session,bot_token:'offline-rebound'}));
  call(17,'wechat_ack_inbox',{binding:snapshot.binding,ids:[second]});
  const all=await a.finish(8);
  assert.equal(all[7].result.isError,true);
  assert.deepEqual(data(all[7]),{ok:false,error:'binding_scope_changed'});
  assert.deepEqual(JSON.parse(map.get('inbox')).map(m=>m.message_id),[202]);
  assert.ok(!a.requestPaths.some(path=>path.includes('ack=1')));
  map.set('session',JSON.stringify(session));
  const ambiguous=JSON.stringify(snapshot.entries.map(({message})=>({...message,_relay_inbox_receipt:first})));
  map.set('inbox',ambiguous);
  call(171,'wechat_read_retained_inbox',{limit:1});
  call(172,'wechat_ack_inbox',{binding:snapshot.binding,ids:[first]});
  const rejected=await a.finish(10);
  assert.deepEqual(rejected.slice(8).map(data),Array(2).fill({ok:false,error:'inbox_receipt_ambiguous'}));
  assert.equal(map.get('inbox'),ambiguous);
  const oldVerified=JSON.stringify(snapshot.entries.map(({id,message})=>({...message,_relay_inbox_receipt:id,
    file_push_scope:{binding:snapshot.binding,conversation:'b'.repeat(64)}})));
  map.set('inbox',oldVerified);
  map.set('session',JSON.stringify({...session,bot_token:'offline-rebound'}));
  call(173,'wechat_read_retained_inbox',{limit:2,projection:'redacted'});
  const scoped=data((await a.finish(11)).at(-1));
  assert.notEqual(scoped.binding,snapshot.binding);
  assert.deepEqual(scoped.entries,[]);
  assert.equal(scoped.total_pending,0);
  call(174,'wechat_ack_inbox',{binding:scoped.binding,ids:[first,second]});
  assert.deepEqual(data((await a.finish(12)).at(-1)),{ok:true,acknowledged:0});
  call(175,'wechat_inbox_status');
  assert.deepEqual(data((await a.finish(13)).at(-1)),{ok:true,total_pending:0,capacity:200});
  assert.equal(map.get('inbox'),oldVerified);
  const example=JSON.parse(oldVerified)[0];
  const packed=JSON.stringify(Array.from({length:200},(_,n)=>({...example,message_id:n+9000,_relay_inbox_receipt:undefined})));
  map.set('inbox',packed);
  call(176,'wechat_inbox_status',{capacity_detail:true});
  const capacity=(await a.finish(14)).at(-1);
  assert.deepEqual(data(capacity),{ok:true,total_pending:0,capacity:200,storage_used:200,storage_free:0});
  assert.doesNotMatch(JSON.stringify(capacity),/context_token|content_text|from_user_id|offline-rebound/);
  assert.equal(map.get('inbox'),packed);
});

test('MCP retained read fails closed on an older relay and never substitutes destructive reads', {timeout:10000}, async t=>{
  const a=await fixture(t,'',(_req,res)=>{
    res.setHeader('content-type','application/json');
    res.end('{"ok":true,"messages":[{"message_id":99}]}');
  });
  a.send(18,'tools/call',{name:'wechat_read_retained_inbox',arguments:{}});
  const [reply]=await a.finish(1);
  assert.equal(reply.result.isError,true);
  assert.deepEqual(data(reply),{ok:false,error:'retained_inbox_unavailable'});
  assert.deepEqual(a.requestPaths,['/inbox?mode=retained']);
});

test('MCP stdio reports an HTTP error carrying a contradictory receipt as uncertain', {timeout:10000}, async t=>{
  const a=await fixture(t,'',(req,res)=>{
    req.resume();
    res.writeHead(503,{'content-type':'application/json'});
    res.end('{"ok":true,"message_id":8321}');
  });
  a.send(21,'tools/call',{name:'wechat_send_text',arguments:{to_user_id:'offline-owner',text:'offline test'}});
  const [reply]=await a.finish(1);
  assert.equal(reply.result.isError,true);
  assert.deepEqual(data(reply),{ok:false,error:'wechat_delivery_unknown'});
  assert.deepEqual(a.requestPaths,['/send']);
});

test('MCP health forwards only intentional typed metadata instead of extra relay response fields', {timeout:9500},async t=>{
  let pollError='fixture-private-upstream-error';
  const a=await fixture(t,'',(req,res)=>{
    req.resume();
    res.setHeader('content-type','application/json');
    if(req.url==='/health')res.end(JSON.stringify({ok:true,logged_in:true,bot_tail:'test',last_ok_at:1700000000000,version:'1.5.0',
      poll_error:pollError,bot_token:'fixture-private-bot',extra:{relay_token:'fixture-private-relay'}}));
    else res.end(JSON.stringify({ok:true,logged_in:true,bot_tail:'test',owner_user_id:'owner-fixture@im.wechat',
      has_owner_context_token:true,owner_context_token_age_ms:45,context_token:'fixture-private-context',
      file_push_binding:'fixture-private-other',password:'fixture-private-password'}));
  });
  a.send(51,'tools/call',{name:'wechat_health',arguments:{}});
  const [reply]=await a.finish(1);
  const d=data(reply);
  assert.deepEqual(d,{
    health:{ok:true,logged_in:true,bot_tail:'test',poll_error:'unclassified',last_ok_at:1700000000000,version:'1.5.0'},
    whoami:{ok:true,logged_in:true,bot_tail:'test',owner_user_id:'owner-fixture@im.wechat',
      has_owner_context_token:true,owner_context_token_age_ms:45},
  });
  assert.doesNotMatch(JSON.stringify(d),/fixture-private-|password|file_push_binding|bot_token|relay_token/);
  pollError='upstream_ret_-14';
  a.send(53,'tools/call',{name:'wechat_health',arguments:{}});
  const [,known]=await a.finish(2);
  assert.equal(data(known).health.poll_error,'upstream_ret_-14');
});

test('MCP health refuses a failed relay status without copying its error body', {timeout:9500},async t=>{
  let status=401;
  const a=await fixture(t,'',(req,res)=>{
    req.resume();
    res.setHeader('content-type','application/json');
    if(req.url==='/whoami'){res.statusCode=status;res.end('{"ok":false,"error":"fixture-private-relay-secret"}');}
    else res.end('{"ok":true,"logged_in":true}');
  });
  a.send(52,'tools/call',{name:'wechat_health',arguments:{}});
  const [reply]=await a.finish(1);
  assert.equal(reply.result.isError,true);
  assert.deepEqual(data(reply),{ok:false,error:'relay_unauthorized'});
  status=503;
  a.send(54,'tools/call',{name:'wechat_health',arguments:{}});
  const [,unavailable]=await a.finish(2);
  assert.equal(unavailable.result.isError,true);
  assert.deepEqual(data(unavailable),{ok:false,error:'relay_health_unavailable'});
});

test('MCP send and push keep receipt identifiers, never copying unknown fields or relay errors', {timeout:9500},async t=>{
  const client='bridge-12345678-1234-1234-1234-123456789abc';
  const a=await fixture(t,'',async(req,res)=>{
    let body='';
    for await(const chunk of req) body+=chunk;
    const {text}=JSON.parse(body);
    res.setHeader('content-type','application/json');
    if(text==='offline unknown') {
      res.statusCode=502;
      res.end(JSON.stringify({ok:false,error:'fixture-private-relay-error'}));
    } else if(text==='offline no context'){
      res.statusCode=409;
      res.end(JSON.stringify({ok:false,error:'no_context_token',untrusted:'fixture-private-upstream'}));
    } else {
      res.end(JSON.stringify({ok:true,message_id:req.url==='/send' ? 8042 : 'offline-id-8043',
        client_id:req.url==='/send' ? client : 'fixture-private-invalid-client',
        bot_token:'fixture-private-bot',relay_token:'fixture-private-relay',context_token:'fixture-private-context'}));
    }
  });
  const call=(id,name,text)=>a.send(id,'tools/call',{name,arguments:{to_user_id:'owner',text}});
  call(61,'wechat_send_text','offline success');
  call(62,'wechat_push_text','offline other');
  call(63,'wechat_send_text','offline unknown');
  call(64,'wechat_push_text','offline no context');
  const [normal,push,unknown,noContext]=await a.finish(4);
  assert.deepEqual(data(normal),{ok:true,message_id:8042,client_id:client});
  assert.deepEqual(data(push),{ok:true,message_id:'offline-id-8043'});
  assert.deepEqual(data(unknown),{ok:false,error:'wechat_delivery_unknown'});
  assert.deepEqual(data(noContext),{ok:false,error:'no_context_token'});
  assert.equal(unknown.result.isError,true);
  assert.deepEqual(a.requestPaths,['/send','/push','/send','/push']);
});

test('actual MCP media caption gets an independent scoped receipt without replaying the media',{timeout:14000},async t=>{
  for(const mode of ['confirmed','rotated','repeat-receipt','proof-missing','attachment-unknown']){
    const binding='c'.repeat(64),captured=[];
    const push=mode==='rotated',path=push?'/push':'/send';
    const reply=(res,status,data)=>{res.writeHead(status,{'content-type':'application/json'});res.end(JSON.stringify(data));};
    const a=await fixture(t,'',async(req,res)=>{
      const chunks=[];for await(const chunk of req)chunks.push(chunk);
      if(req.url==='/whoami'){reply(res,200,{ok:true,logged_in:true,owner_user_id:'offline-preview-owner',
        ...(mode==='proof-missing'?{}:{file_push_binding:binding})});return;}
      if(req.url==='/fixture-mcp-cdn'){res.writeHead(200,{'x-encrypted-param':'synthetic-scope-fixture-upload'});res.end();return;}
      const args=JSON.parse(Buffer.concat(chunks).toString('utf8'));
      captured.push([req.url,args]);
      if(req.url==='/media/upload_url'){reply(res,200,{ok:true,upload_full_url:'https://novac2c.cdn.weixin.qq.com/c2c/offline-mcp-attachment'});return;}
      if(req.url===path&&args.items?.length){reply(res,200,mode==='attachment-unknown'?{ok:true}:{ok:true,message_id:9411,extra:'fixture-private-media-response'});return;}
      if(req.url===path&&args.text){
        if(mode==='rotated')reply(res,409,{ok:false,error:'binding_scope_changed'});
        else if(mode==='repeat-receipt')reply(res,200,{ok:true,message_id:9411});
        else reply(res,200,{ok:true,message_id:9412});
        return;
      }
      reply(res,500,{ok:false,error:'fixture-private-unexpected'});
    },true);
    const artifact=join(a.repo,'fixture-private-caption-data.txt');
    const files=mode==='proof-missing'?'fixture-private-missing-media':artifact;
    if(mode!=='proof-missing')writeFileSync(artifact,'synthetic attachment bytes');
    a.send(524,'tools/call',{name:'wechat_send_media',arguments:{kind:'file',file_path:files,to_user_id:'offline-preview-owner',text:'offline caption',
      ...(push?{push:true}:{context_token:'offline-original-context'})}});
    const [result]=await a.finish(1);assert.equal(result.id,524);
    if(mode==='proof-missing'){
      assert.deepEqual(data(result),{ok:false,error:'media_caption_scope_unverified'});
      assert.deepEqual(a.requestPaths,['/whoami']);continue;
    }
    if(mode==='attachment-unknown'){
      assert.deepEqual(data(result),{ok:false,error:'send_not_confirmed'});
      assert.deepEqual(a.requestPaths,['/whoami','/media/upload_url','/fixture-mcp-cdn',path]);
      assert.deepEqual(captured[1][1].items.map(x=>x.type),[4]);
      assert.equal(captured[1][1].text,undefined);
      continue;
    }
    const actual=data(result);
    const status=mode==='confirmed'?'confirmed':mode==='rotated'?'not_submitted':'unconfirmed';
    assert.deepEqual(actual,{ok:true,message_id:9411,uploaded_kind:'file',rawsize:26,caption_status:status,
      ...(mode==='confirmed'?{caption_message_id:9412}:{})});
    assert.deepEqual(a.requestPaths,['/whoami','/media/upload_url','/fixture-mcp-cdn',path,path]);
    assert.ok(captured.every(([,x])=>x.reply_binding===binding&&x.to_user_id==='offline-preview-owner'));
    assert.deepEqual(captured[1][1].items.map(x=>x.type),[4]);
    assert.equal(captured[1][1].text,undefined);
    assert.equal(captured[2][1].items,undefined);
    assert.equal(captured[2][1].text,'offline caption');
    assert.ok(captured.slice(1).every(([,args])=>push?args.context_token===undefined:args.context_token==='offline-original-context'));
    assert.doesNotMatch(JSON.stringify(result),/fixture-private|offline-original-context|offline-preview-owner|c{16}/);
  }
});

test('MCP media reply returns receipt and upload metadata without forwarding relay-only fields',async ()=>{
  const calls=[];
  const handler=createMcpHandler({
    relayCall:async(path, _method, body)=>{
      calls.push(path);
      assert.equal(body.to_user_id,'offline-owner');
      return {status:200,data:{ok:true,message_id:8082,raw_upload_url:'fixture-private-media',bot_token:'fixture-private-bot'}};
    },
    uploadMediaImpl:async()=>({kind:'file',rawsize:12,item:{type:4,file_item:{file_name:'synthetic file'}}}),
  });
  const result=await handler({jsonrpc:'2.0',id:65,method:'tools/call',params:{name:'wechat_send_media',
    arguments:{kind:'file',file_path:'never-opened-fixture.txt',to_user_id:'offline-owner'}}});
  assert.deepEqual(data(result),{ok:true,message_id:8082,uploaded_kind:'file',rawsize:12});
  assert.deepEqual(calls,['/send']);
});

test('real MCP media cannot choose a destination from failed or signed-out relay identity', {timeout:9500},async t=>{
  let calls=0;
  const a=await fixture(t,'',(req,res)=>{
    req.resume();
    const statuses=[503,200,401];
    res.writeHead(statuses[calls]??500,{'content-type':'application/json'});
    res.end(JSON.stringify({ok:true,owner_user_id:'offline-owner',logged_in:calls!==1,
      error:'fixture-private-identity-error'}));
    calls++;
  });
  for(let id=71;id<=73;id++) a.send(id,'tools/call',{name:'wechat_send_media',
    arguments:{kind:'file',file_path:'fixture-private-missing-artifact.txt'}});
  const replies=await a.finish(3);
  assert.ok(replies.every(x=>x.result.isError===true));
  assert.deepEqual(replies.map(data),['relay_identity_unavailable','not_logged_in','relay_unauthorized'].map(error=>({ok:false,error})));
  assert.deepEqual(a.requestPaths,['/whoami','/whoami','/whoami']);
  assert.doesNotMatch(JSON.stringify(replies),/fixture-private-/);
});

test('MCP media with no explicit recipient uses only the verified relay owner',async()=>{
  const calls=[];
  const handler=createMcpHandler({
    relayCall:async(path,_method,body)=>{
      calls.push(path);
      if(path==='/whoami') return {status:200,data:{ok:true,logged_in:true,owner_user_id:'offline-owner'}};
      assert.equal(path,'/send');
      assert.equal(body.to_user_id,'offline-owner');
      return {status:200,data:{ok:true,message_id:8055}};
    },
    uploadMediaImpl:async({toUserId})=>{
      assert.equal(toUserId,'offline-owner');
      return {kind:'file',rawsize:10,item:{type:4,file_item:{file_name:'synthetic file'}}};
    },
  });
  const result=await handler({jsonrpc:'2.0',id:74,method:'tools/call',params:{name:'wechat_send_media',
    arguments:{kind:'file',file_path:'never-opened-fixture.txt'}}});
  assert.deepEqual(data(result),{ok:true,message_id:8055,uploaded_kind:'file',rawsize:10});
  assert.deepEqual(calls,['/whoami','/send']);
});

test('bounded MCP retained batches identify omitted receipts without acknowledging them', {timeout:11000},async t=>{
  const key='offline-token';
  const state=new Map([['session',JSON.stringify({bot_token:'offline-batch-token',ilink_user_id:'offline-owner',ilink_bot_id:'offline-bot'})],
    ['inbox',JSON.stringify([201,202,203].map(message_id=>({message_id,from_user_id:'offline-owner',text:'offline bounded inbox fixture'})))]]);
  const core=createRelay({relayToken:key,cryptoImpl:webcrypto,store:{
    get:async name=>state.get(name)??null,put:async(name,value)=>state.set(name,value),delete:async name=>state.delete(name),
  },fetchImpl:async()=>assert.fail('this test needs no provider fetch')});
  const a=await fixture(t,'',async(req,res)=>{
    let body='';
    for await(const chunk of req) body+=chunk;
    const response=await core.handle(new Request('http://offline-relay'+req.url,{
      method:req.method,headers:{authorization:req.headers.authorization,'content-type':'application/json'},
      ...(body?{body}:{}),
    }));
    res.writeHead(response.status,Object.fromEntries(response.headers));
    res.end(await response.text());
  });
  const call=(id,name,args)=>a.send(id,'tools/call',{name,arguments:args});
  const read='wechat_read_retained_inbox';
  call(81,read,{limit:1});
  const [first]=await a.finish(1);
  const head=data(first);
  assert.equal(head.total_pending,3);
  assert.equal(head.has_more,true);
  assert.deepEqual(head.entries.map(x=>x.message.message_id),[201]);
  const invalid=await core.handle(new Request('http://offline-relay/inbox?ack=1&limit=1',{headers:{authorization:'Bearer '+key}}));
  assert.equal(invalid.status,400,'a limit must never turn a legacy destructive read into a full clear');
  assert.equal(JSON.parse(state.get('inbox')).length,3);
  call(82,'wechat_ack_inbox',{binding:head.binding,ids:[head.entries[0].id]});
  call(83,read,{limit:2});
  call(84,read,{limit:2});
  call(85,read,{limit:0});
  const [,ack,next,again,bad]=await a.finish(5);
  assert.deepEqual(data(ack),{ok:true,acknowledged:1});
  assert.equal(data(next).total_pending,2);
  assert.equal(data(next).has_more,false);
  assert.deepEqual(data(next).entries.map(x=>x.message.message_id),[202,203]);
  assert.deepEqual(data(next),data(again));
  assert.deepEqual(data(bad),{ok:false,error:'invalid_inbox_limit'});
  assert.deepEqual(a.requestPaths,['/inbox?mode=retained&limit=1','/inbox/ack','/inbox?mode=retained&limit=2','/inbox?mode=retained&limit=2']);
});

test('a relay that ignores the requested retained batch size is not silently treated as page-aware',async()=>{
  const calls=[];
  const handler=createMcpHandler({relayCall:async path=>{calls.push(path);
    return {status:200,data:{ok:true,retained:true,binding:'a'.repeat(64),entries:[]}};
  }});
  const response=await handler({jsonrpc:'2.0',id:86,method:'tools/call',params:{name:'wechat_read_retained_inbox',arguments:{limit:1}}});
  assert.deepEqual(data(response),{ok:false,error:'retained_inbox_unavailable'});
  assert.deepEqual(calls,['/inbox?mode=retained&limit=1']);
});

test('MCP inbox status returns only local counts without assigning receipts, calling upstream or acknowledging', {timeout:10000},async t=>{
  const key='offline-token';
  const inbox=JSON.stringify([
    {message_id:501,from_user_id:'fixture-private-sender',context_token:'fixture-private-context',text:'fixture-private-text'},
    {message_id:502,from_user_id:'another-fixture-private-sender',text:'fixture-private-second'},
  ]);
  const state=new Map([['inbox',inbox]]);
  const core=createRelay({relayToken:key,cryptoImpl:webcrypto,store:{
    get:async name=>state.get(name)??null,put:async()=>assert.fail('status must not write'),delete:async()=>assert.fail('status must not delete'),
  },fetchImpl:async()=>assert.fail('status must not poll the provider')});
  const a=await fixture(t,'',async(req,res)=>{
    req.resume();
    const response=await core.handle(new Request('http://offline-relay'+req.url,{method:req.method,headers:{authorization:req.headers.authorization??''}}));
    res.writeHead(response.status,Object.fromEntries(response.headers));
    res.end(await response.text());
  });
  const call=(id,args={})=>a.send(id,'tools/call',{name:'wechat_inbox_status',arguments:args});
  const unauthorized=await core.handle(new Request('http://offline-relay/inbox/status'));
  assert.equal(unauthorized.status,401);
  const invalid=await core.handle(new Request('http://offline-relay/inbox/status?ack=1',{headers:{authorization:'Bearer '+key}}));
  assert.equal(invalid.status,400);
  call(91);call(92,{ack:true});
  const [count,badArgs]=await a.finish(2);
  assert.deepEqual(data(count),{ok:true,total_pending:2,capacity:200});
  assert.deepEqual(data(badArgs),{ok:false,error:'invalid_inbox_status_arguments'});
  assert.equal(state.get('inbox'),inbox,'no receipt assignment, state clearing or journaling');
  assert.doesNotMatch(JSON.stringify([count,badArgs]),/fixture-private-|message_id|entries/);
  state.set('inbox','unreadable fixture');
  call(93);
  const [, , corrupt]=await a.finish(3);
  assert.deepEqual(data(corrupt),{ok:false,error:'inbox_status_unavailable'});
  state.delete('inbox');
  call(94);
  const [, , , empty]=await a.finish(4);
  assert.deepEqual(data(empty),{ok:true,total_pending:0,capacity:200});
  assert.deepEqual(a.requestPaths,['/inbox/status','/inbox/status','/inbox/status']);
});

test('actual MCP reports a large pending audit as unobservable without exposing or changing it',{timeout:8500},async t=>{
  const a=await fixture(t,'',null,true);
  const folder=join(a.repo,'bindings','offline-stdio-timeout');mkdirSync(folder,{recursive:true});
  const file=join(folder,'.pending-senders.json');
  const stored=JSON.stringify({'offline-private-audit':{user_id:'offline-private-audit',count:1,first_seen:0,last_seen:1,text:'x'.repeat(513*1024)}});
  writeFileSync(file,stored);
  a.send(419,'tools/call',{name:'wechat_list_pending_senders',arguments:{}});
  const [result]=await a.finish(1);
  assert.deepEqual(data(result),{pending_senders:[],pending_senders_unavailable:true});
  assert.doesNotMatch(JSON.stringify(result),/offline-private-audit/);
  assert.deepEqual(a.requestPaths,[]);
  assert.equal(readFileSync(file,'utf8'),stored);
});

test('actual MCP only projects pending sender metadata from the saved local rows', {timeout:8500}, async t=>{
  const a=await fixture(t,'',null,true);
  const folder=join(a.repo,'bindings','offline-stdio-timeout');
  mkdirSync(folder,{recursive:true});
  const snapshot=join(folder,'.pending-senders.json');
  const row={user_id:'offline-known-id',count:3,first_seen:1710088800000,last_seen:1710088800100};
  const rewind={user_id:'offline-clock-reset-id',count:2,first_seen:1710088800000,last_seen:1710088799000};
  const body=JSON.stringify({'offline-known-id':{...row,context_token:'fixture-private-unknown-content',text:'offline raw accidental text'},
    'offline-clock-reset-id':rewind,
    'other-id':{user_id:'different-id',count:'malformed',last_seen:1710088800200}});
  writeFileSync(snapshot,body);
  a.send(400,'tools/call',{name:'wechat_list_pending_senders',arguments:{}});
  const [report]=await a.finish(1);
  assert.deepEqual(data(report),{pending_senders:[row,rewind]});
  assert.doesNotMatch(JSON.stringify(report),/fixture-private|offline raw|context_token/);
  assert.equal(readFileSync(snapshot,'utf8'),body);
  assert.deepEqual(a.requestPaths,[]);
});

test('actual MCP caps oversized inbox responses without softening a destructive acknowledgement outcome', {timeout:14000}, async t=>{
  const base={ok:true,retained:true,binding:'b'.repeat(64),
    entries:[{id:'01234567-89ab-cdef-0123-456789abcdef',message:{text:'offline small entry'}}],total_pending:1,has_more:false};
  const oversized=JSON.stringify({...base,ignored:'x'.repeat(8*1024*1024+1),messages:[]});
  const a=await fixture(t,'',async(req,res)=>{
    req.resume();
    res.writeHead(200,{'content-type':'application/json'});
    res.end(req.url.includes('limit=1')?JSON.stringify(base):oversized);
  });
  a.send(501,'tools/call',{name:'wechat_read_retained_inbox',arguments:{}});
  a.send(502,'tools/call',{name:'wechat_read_inbox',arguments:{ack:true}});
  a.send(503,'tools/call',{name:'wechat_read_retained_inbox',arguments:{limit:1}});
  const [snapshot,ack,next]=await a.finish(3);
  assert.deepEqual(data(snapshot),{ok:false,error:'mcp_inbox_snapshot_too_large'});
  assert.deepEqual(data(ack),{ok:false,error:'inbox_ack_unknown'});
  assert.equal(data(next).entries[0].message.text,'offline small entry');
  assert.equal(a.requestPaths.filter(path=>path==='/inbox?ack=1').length,1);
});

test('older MCP relay does not fall back to reading messages for an inbox status request',async()=>{
  const paths=[];
  const handler=createMcpHandler({relayCall:async(path)=>{paths.push(path);return {status:404,data:{error:'fixture-private-failure'}};}});
  const response=await handler({jsonrpc:'2.0',id:95,method:'tools/call',params:{name:'wechat_inbox_status',arguments:{}}});
  assert.deepEqual(data(response),{ok:false,error:'inbox_status_unavailable'});
  assert.deepEqual(paths,['/inbox/status']);
});

test('legacy MCP read requires an explicit boolean before ack and reports invalid outcomes without raw metadata', {timeout:10000},async t=>{
  const queued={message_id:671,from_user_id:'synthetic-owner',text:'synthetic requested message'};
  let call=0;
  const a=await fixture(t,'',(req,res)=>{
    req.resume();
    call++;
    if(call===1){res.writeHead(200,{'content-type':'application/json'});res.end('malformed secret fixture');return;}
    const status=call===2?503:call===4?401:200;
    res.writeHead(status,{'content-type':'application/json'});
    res.end(JSON.stringify({ok:true,messages:[queued],debug:'fixture-private-diagnostics'}));
  });
  const invoke=(id,args)=>a.send(id,'tools/call',{name:'wechat_read_inbox',arguments:args});
  invoke(101,{ack:'false'});
  invoke(102,{ack:true});
  invoke(103,{ack:false});
  invoke(104,{});
  invoke(105,{ack:true});
  const replies=await a.finish(5);
  assert.deepEqual(replies.map(data),[
    {ok:false,error:'invalid_legacy_inbox_arguments'},
    {ok:false,error:'inbox_ack_unknown'},
    {ok:false,error:'legacy_inbox_unavailable'},
    {ok:true,messages:[queued]},
    {ok:false,error:'relay_unauthorized'},
  ]);
  assert.deepEqual(replies.map(r=>r.result.isError===true),[true,true,true,false,true]);
  assert.deepEqual(a.requestPaths,['/inbox?ack=1','/inbox','/inbox','/inbox?ack=1']);
  assert.doesNotMatch(JSON.stringify(replies),/fixture-private-|malformed secret fixture/);
});

test('MCP downloads only a selected retained owner attachment and never exposes transport secrets', {timeout:14000},async t=>{
  const token='offline-token', owner='offline-owner', bot='offline-bot';
  const state=new Map([['session',JSON.stringify({bot_token:'fixture-private-session',ilink_bot_id:bot,ilink_user_id:owner})]]);
  const plain=Buffer.from('offline MCP inbound attachment bytes\n');
  const key=Buffer.alloc(16,7), cipher=encryptAesEcb(plain,key);
  const item={type:4,file_item:{file_name:'../fixture-result.txt',len:plain.length,media:{
    aes_key:key.toString('base64'),full_url:'https://novac2c.cdn.weixin.qq.com/c2c/offline-mcp-attachment',
    encrypt_query_param:'fixture-private-transport',opaque:'fixture-private-debug',
  }}};
  const inbound=(message_id,extra={})=>({message_id,from_user_id:owner,to_user_id:bot,message_type:1,context_token:'fixture-private-context',item_list:[item],...extra});
  let pending=[inbound(701),inbound(702,{from_user_id:'offline-guest'}),inbound(703,{group_id:'offline-group'})];
  const core=createRelay({relayToken:token,cryptoImpl:webcrypto,store:{
    get:async k=>state.get(k)??null,put:async(k,v)=>state.set(k,v),delete:async k=>state.delete(k),
  },fetchImpl:async url=>{
    assert.ok(new URL(url).pathname.endsWith('/getupdates'),'only the explicit fixture poll can contact provider');
    const messages=pending;pending=[];return Response.json({ret:0,msgs:messages,get_updates_buf:'offline-mcp-media'});
  }});
  const poll=await core.handle(new Request('http://offline-relay/poll',{method:'POST',headers:{authorization:'Bearer '+token}}));
  assert.equal(poll.status,200);
  let cdnCalls=0,rebind=false;
  const a=await fixture(t,'',async(req,res)=>{
    if(req.url==='/fixture-mcp-cdn'){
      cdnCalls++;
      assert.equal(req.headers.authorization,undefined);
      if(rebind)state.set('session',JSON.stringify({bot_token:'fixture-private-new-session',ilink_bot_id:bot,ilink_user_id:owner}));
      res.writeHead(200,{'content-length':cipher.length});res.end(cipher);return;
    }
    let body='';
    for await(const c of req)body+=c;
    const response=await core.handle(new Request('http://offline-relay'+req.url,{method:req.method,headers:{authorization:req.headers.authorization??''},...(body?{body}:{})}));
    res.writeHead(response.status,Object.fromEntries(response.headers));res.end(await response.text());
  },true);
  a.send(111,'tools/call',{name:'wechat_read_retained_inbox',arguments:{}});
  const [snapshot]=await a.finish(1);
  const view=data(snapshot);
  const retained=state.get('inbox');
  const select=(id,index,messageId)=>a.send(id,'tools/call',{name:'wechat_download_attachment',
    arguments:{binding:view.binding,id:view.entries.find(row=>row.message.message_id===messageId).id,index}});
  select(112,0,702); select(113,0,703); select(114,1,701);
  const invalid=await a.finish(4);
  assert.ok(invalid.slice(1).every(r=>r.result.isError===true));
  assert.equal(cdnCalls,0);
  select(115,0,701);
  const answers=await a.finish(5);
  const downloaded=data(answers[4]);
  assert.equal(downloaded.ok,true);
  assert.equal(downloaded.kind,'file');
  assert.equal(downloaded.size,plain.length);
  const mediaDir=join(a.repo,'bindings','offline-stdio-timeout','media');
  assert.equal(dirname(realpathSync(downloaded.path)),realpathSync(mediaDir));
  assert.deepEqual(readFileSync(downloaded.path),plain);
  assert.equal(cdnCalls,1);
  assert.equal(state.get('inbox'),retained,'downloading must not acknowledge');
  rebind=true;
  select(116,0,701);
  const result=await a.finish(6);
  assert.deepEqual(data(result[5]),{ok:false,error:'binding_scope_changed'});
  assert.equal(readdirSync(mediaDir).length,1,'a replacement binding cannot publish the stale download');
  assert.doesNotMatch(JSON.stringify(result.slice(1)),/fixture-private-|aes_key|full_url|encrypt_query_param/);
  assert.equal(state.get('inbox'),retained);
});

test('redacted retained MCP snapshot keeps text and attachment indexes without transport diagnostics', {timeout:10000},async t=>{
  const token='offline-token';
  const state=new Map([['session',JSON.stringify({bot_token:'fixture-private-session',ilink_user_id:'offline-owner',ilink_bot_id:'offline-bot'})],
    ['inbox',JSON.stringify([{message_id:601,from_user_id:'fixture-private-identity',context_token:'fixture-private-context',
      text:'synthetic message text',voice_text:'synthetic voice transcript',quoted_message:{text:'fixture-private-quote'},
      file_push_scope:{binding:'fixture-private-binding',conversation:'fixture-private-conversation'},
      item_list:[{type:1,text_item:{text:'synthetic message text'}},{type:4,file_item:{file_name:'sample.txt',len:'13',
        media:{aes_key:'fixture-private-media-key',full_url:'fixture-private-download'}}}],
    }])]]);
  const core=createRelay({relayToken:token,cryptoImpl:webcrypto,store:{
    get:async k=>state.get(k)??null,put:async(k,v)=>state.set(k,v),delete:async k=>state.delete(k),
  },fetchImpl:async()=>assert.fail('snapshot must not call provider')});
  const relay=async path=>core.handle(new Request('http://offline-relay'+path,{headers:{authorization:'Bearer '+token}}));
  const rawQuery=await relay('/inbox?mode=retained&projection=redacted&limit=1');
  const projected=await rawQuery.json();
  assert.equal(projected.projection,'redacted');
  assert.doesNotMatch(JSON.stringify(projected),/fixture-private-|item_list|context_token|aes_key/);
  assert.equal((await relay('/inbox?ack=1&projection=redacted')).status,400);
  assert.equal(JSON.parse(state.get('inbox')).length,1);
  const a=await fixture(t,'',async(req,res)=>{
    req.resume();
    const response=await relay(req.url);
    res.writeHead(response.status,Object.fromEntries(response.headers));res.end(await response.text());
  });
  const send=(id,args)=>a.send(id,'tools/call',{name:'wechat_read_retained_inbox',arguments:args});
  send(121,{projection:'redacted',limit:1});
  send(122,{limit:1});
  const [safe,legacy]=await a.finish(2);
  const view=data(safe), compatible=data(legacy);
  assert.equal(view.projection,'redacted');
  assert.equal(view.entries[0].id,compatible.entries[0].id);
  assert.equal(view.total_pending,1);
  assert.deepEqual(view.entries[0].message,{message_id:601,text:'synthetic message text',voice_text:'synthetic voice transcript',media:[
    {index:1,type:4,kind:'file',file_name:'sample.txt',size:13},
  ]});
  assert.doesNotMatch(JSON.stringify(view),/fixture-private-|item_list|context_token|aes_key/);
  assert.equal(compatible.entries[0].message.context_token,'fixture-private-context');
  assert.deepEqual(a.requestPaths,['/inbox?mode=retained&limit=1&projection=redacted','/inbox?mode=retained&limit=1']);
});

test('a relay ignoring the redacted projection is not used as a raw fallback',async()=>{
  const paths=[];const handler=createMcpHandler({relayCall:async path=>{paths.push(path);return {status:200,data:{
    ok:true,retained:true,binding:'a'.repeat(64),entries:[{id:'00aa00aa-1111-2222-3333-444444444444',message:{context_token:'fixture-private'}}],
  }};}});
  const response=await handler({jsonrpc:'2.0',id:123,method:'tools/call',params:{name:'wechat_read_retained_inbox',arguments:{projection:'redacted'}}});
  assert.deepEqual(data(response),{ok:false,error:'retained_inbox_unavailable'});
  assert.deepEqual(paths,['/inbox?mode=retained&projection=redacted']);
  assert.doesNotMatch(JSON.stringify(response),/fixture-private/);
});

test('MCP retained owner-private scope hides other senders and groups before pagination', {timeout:10000},async t=>{
  const token='offline-token', owner='offline-owner', bot='offline-bot';
  const state=new Map([['session',JSON.stringify({bot_token:'offline-mcp-token',ilink_bot_id:bot,ilink_user_id:owner})]]);
  const row=(message_id,text,extra={})=>({message_id,from_user_id:owner,to_user_id:bot,message_type:1,session_id:'offline-private',context_token:'offline-context',item_list:[{type:1,text_item:{text}}],...extra});
  const core=createRelay({relayToken:token,cryptoImpl:webcrypto,store:{get:async k=>state.get(k)??null,put:async(k,v)=>state.set(k,v),delete:async k=>state.delete(k)},
    fetchImpl:async url=>{assert.match(String(url),/getupdates$/);return Response.json({ret:0,msgs:[
      row(901,'excluded guest',{from_user_id:'offline-guest'}),row(902,'excluded group',{group_id:'offline-group'}),
      row(903,'owner first'),row(904,'owner later'),
    ]});},
  });
  assert.equal((await core.handle(new Request('http://offline-relay/poll',{method:'POST',headers:{authorization:'Bearer '+token}}))).status,200);
  const saved=state.get('inbox');
  const mcp=await fixture(t,'',async(req,res)=>{
    const v=await core.handle(new Request('http://offline-relay'+req.url,{headers:{authorization:req.headers.authorization??''}}));
    res.writeHead(v.status,Object.fromEntries(v.headers));res.end(await v.text());
  });
  const send=(id,args)=>mcp.send(id,'tools/call',{name:'wechat_read_retained_inbox',arguments:args});
  const status=(id,args)=>mcp.send(id,'tools/call',{name:'wechat_inbox_status',arguments:args});
  status(229,{scope:'owner-private'});
  status(230,{scope:'owner-private',capacity_detail:true});
  const [scoped,invalid]=await mcp.finish(2);
  assert.deepEqual(data(scoped),{ok:true,scope:'owner-private',total_pending:2,capacity:200});
  assert.deepEqual(data(invalid),{ok:false,error:'invalid_inbox_status_arguments'});
  assert.doesNotMatch(JSON.stringify(scoped),/owner first|excluded|offline-context|receipt/);
  assert.equal(state.get('inbox'),saved,'scoped count must not assign receipts or acknowledge');
  send(231,{limit:1,projection:'redacted',scope:'owner-private'});
  const explicit=(await mcp.finish(3)).at(-1);
  const selection=data(explicit);
  assert.equal(selection.ok,true,JSON.stringify(selection));
  assert.equal(selection.scope,'owner-private');
  assert.deepEqual(selection.entries.map(r=>r.message.text),['owner first']);
  assert.equal(selection.total_pending,2);
  assert.equal(selection.has_more,true);
  assert.doesNotMatch(JSON.stringify(explicit),/excluded guest|excluded group|offline-context/);
  const after=JSON.parse(state.get('inbox'));
  assert.deepEqual(after.map(({_relay_inbox_receipt,...record})=>record),JSON.parse(saved),'reading may issue receipts but must not acknowledge');
  assert.deepEqual(after.map(record=>Object.hasOwn(record,'_relay_inbox_receipt')),[false,false,true,true],'do not assign receipts for excluded senders');
  assert.equal(after[2]._relay_inbox_receipt,selection.entries[0].id);
  send(232,{projection:'redacted'});
  assert.deepEqual(data((await mcp.finish(4)).at(-1)).entries.map(r=>r.message.text),['excluded guest','excluded group','owner first','owner later']);
  const afterReads=state.get('inbox');
  state.delete('session');
  status(234,{scope:'owner-private'});
  assert.deepEqual(data((await mcp.finish(5)).at(-1)),{ok:false,error:'not_logged_in'});
  assert.equal(state.get('inbox'),afterReads);
  assert.equal(mcp.requestPaths.filter(x=>x==='/inbox/status?scope=owner-private').length,2);
});

test('older relay ignoring owner-private inbox count scope is not used as a wider fallback',async()=>{
  const paths=[];
  const handler=createMcpHandler({relayCall:async path=>{
    paths.push(path);
    return {status:200,data:{ok:true,total_pending:9,capacity:200}};
  }});
  const answer=await handler({jsonrpc:'2.0',id:235,method:'tools/call',params:{name:'wechat_inbox_status',arguments:{scope:'owner-private'}}});
  assert.deepEqual(data(answer),{ok:false,error:'inbox_status_unavailable'});
  assert.deepEqual(paths,['/inbox/status?scope=owner-private']);
});

test('older relay omitting owner-private scope is not used as a wider fallback',async()=>{
  const paths=[];const handler=createMcpHandler({relayCall:async path=>{paths.push(path);return {status:200,data:{
    ok:true,retained:true,projection:'redacted',binding:'a'.repeat(64),entries:[{id:'00aa00aa-1111-2222-3333-444444444444',message:{text:'not verified private'}}],
  }};}});
  const response=await handler({jsonrpc:'2.0',id:233,method:'tools/call',params:{name:'wechat_read_retained_inbox',arguments:{scope:'owner-private',projection:'redacted'}}});
  assert.deepEqual(data(response),{ok:false,error:'retained_inbox_unavailable'});
  assert.deepEqual(paths,['/inbox?mode=retained&projection=redacted&scope=owner-private']);
  assert.doesNotMatch(JSON.stringify(response),/not verified private/);
});

test('MCP retained text reply targets the original private chat once and holds an unknown outcome across restart', {timeout:15000},async t=>{
  const relayKey='offline-token', owner='offline-owner', bot='offline-bot';
  const state=new Map([['session',JSON.stringify({bot_token:'fixture-private-session',ilink_bot_id:bot,ilink_user_id:owner})]]);
  const item=text=>[{type:1,text_item:{text}}];
  const inbound=(message_id,context_token,extra={})=>({message_id,from_user_id:owner,to_user_id:bot,message_type:1,context_token,item_list:item('synthetic incoming'),...extra});
  let pending=[inbound(801,'fixture-private-context-a'),inbound(802,'fixture-private-context-b'),inbound(803,'fixture-private-guest',{from_user_id:'offline-guest'})];
  const attempted=[];
  const make=()=>createRelay({relayToken:relayKey,cryptoImpl:webcrypto,store:{
    get:async k=>state.get(k)??null,put:async(k,v)=>state.set(k,v),delete:async k=>state.delete(k),
  },fetchImpl:async(url,opts)=>{
    if(new URL(url).pathname.endsWith('/getupdates')){const batch=pending;pending=[];return Response.json({ret:0,msgs:batch});}
    assert.ok(new URL(url).pathname.endsWith('/sendmessage'));
    const msg=JSON.parse(opts.body).msg;
    attempted.push(msg);
    return Response.json(msg.context_token==='fixture-private-context-b'?{ret:0}:{ret:0,message_id:9151});
  }});
  let current=make();
  const auth={authorization:'Bearer '+relayKey,'content-type':'application/json'};
  const initial=await current.handle(new Request('http://offline-relay/poll',{method:'POST',headers:auth}));
  assert.equal(initial.status,200);
  const a=await fixture(t,'',async(req,res)=>{
    let body='';for await(const chunk of req)body+=chunk;
    const response=await current.handle(new Request('http://offline-relay'+req.url,{method:req.method,headers:req.headers,...(body?{body}:{})}));
    res.writeHead(response.status,Object.fromEntries(response.headers));res.end(await response.text());
  });
  const call=(id,name,args)=>a.send(id,'tools/call',{name,arguments:args});
  call(131,'wechat_read_retained_inbox',{projection:'redacted'});
  const [snapshot]=await a.finish(1);
  const view=data(snapshot);
  const original=(messageId)=>view.entries.find(row=>row.message.message_id===messageId).id;
  const reply=(id,messageId,text)=>call(id,'wechat_reply_retained_text',{binding:view.binding,id:original(messageId),text});
  reply(132,801,'synthetic owner reply');
  reply(133,801,'synthetic owner reply');
  reply(134,801,'a conflicting later reply');
  reply(135,803,'must not use other sender');
  reply(136,802,'synthetic unconfirmed reply');
  const first=await a.finish(6);
  assert.deepEqual(first.slice(1).map(data),[
    {ok:true,message_id:9151},
    {ok:true,message_id:9151,previously_confirmed:true},
    {ok:false,error:'inbox_reply_conflict'},
    {ok:false,error:'retained_reply_unavailable'},
    {ok:false,error:'inbox_reply_unknown'},
  ]);
  current=make();
  reply(137,802,'synthetic unconfirmed reply');
  const all=await a.finish(7);
  assert.deepEqual(data(all[6]),{ok:false,error:'inbox_reply_unknown'});
  assert.deepEqual(attempted.map(m=>[m.to_user_id,m.context_token,m.item_list[0].text_item.text]),[
    [owner,'fixture-private-context-a','synthetic owner reply'],[owner,'fixture-private-context-b','synthetic unconfirmed reply'],
  ]);
  const after=await current.handle(new Request('http://offline-relay/inbox?mode=retained',{headers:auth}));
  const viewAfter=await after.json();
  assert.equal(viewAfter.entries.length,3,'reply never acknowledges an inbox entry');
  assert.doesNotMatch(JSON.stringify(all),/fixture-private-|reply_digest|_relay_inbox_reply/);
  assert.doesNotMatch(JSON.stringify(viewAfter),/reply_digest|_relay_inbox_reply/);
});

test('MCP can inspect a retained reply decision without attempting to send an unsent message', {timeout:14000},async t=>{
  const relayKey='offline-token', owner='offline-owner',bot='offline-bot';
  const state=new Map([['session',JSON.stringify({bot_token:'fixture-private-session',ilink_bot_id:bot,ilink_user_id:owner})]]);
  const from=(message_id,context_token,from_user_id=owner)=>({message_id,context_token,from_user_id,to_user_id:bot,message_type:1,
    item_list:[{type:1,text_item:{text:'offline receipt for status'}}]});
  const pending=[from(811,'fixture-private-confirm'),from(812,'fixture-private-unknown'),from(813,'fixture-private-guest','offline-guest'),from(814,'fixture-private-damaged')];
  let sends=0;
  const core=createRelay({relayToken:relayKey,cryptoImpl:webcrypto,store:{get:async k=>state.get(k)??null,
    put:async(k,v)=>state.set(k,v),delete:async k=>state.delete(k)},fetchImpl:async(url,opts)=>{
    if(new URL(url).pathname.endsWith('/getupdates'))return Response.json({ret:0,msgs:pending.splice(0)});
    assert.ok(new URL(url).pathname.endsWith('/sendmessage'));
    sends++;
    return Response.json(JSON.parse(opts.body).msg.context_token==='fixture-private-confirm'?{ret:0,message_id:9201}:{ret:0});
  }});
  const setup=new Request('http://offline-relay/poll',{method:'POST',headers:{authorization:'Bearer '+relayKey}});
  await core.handle(setup);
  const a=await fixture(t,'',async(req,res)=>{
    let body='';for await(const chunk of req)body+=chunk;
    const answer=await core.handle(new Request('http://offline-relay'+req.url,{method:req.method,headers:req.headers,...(body?{body}:{})}));
    res.writeHead(answer.status,Object.fromEntries(answer.headers));res.end(await answer.text());
  });
  const call=(id,name,arguments_)=>a.send(id,'tools/call',{name,arguments:arguments_});
  call(141,'wechat_read_retained_inbox',{projection:'redacted'});
  const [snapshot]=await a.finish(1);
  const view=data(snapshot), selected=message=>({binding:view.binding,id:view.entries.find(row=>row.message.message_id===message).id});
  const check=(id,message)=>call(id,'wechat_retained_reply_status',selected(message));
  const stored=state.get('inbox');
  check(142,811);check(143,813);
  const result0=await a.finish(3);
  assert.deepEqual(result0.slice(1).map(data),[{ok:true,state:'not_submitted'},{ok:false,error:'retained_reply_unavailable'}]);
  assert.equal(sends,0);
  assert.equal(state.get('inbox'),stored);
  call(144,'wechat_reply_retained_text',{...selected(811),text:'offline confirmed'});
  call(145,'wechat_reply_retained_text',{...selected(812),text:'offline unknown'});
  check(146,811);check(147,812);
  const final=await a.finish(7);
  assert.deepEqual(final.slice(5).map(data),[
    {ok:true,state:'confirmed',message_id:9201},{ok:true,state:'confirmation_unknown'},
  ]);
  assert.equal(sends,2);
  const damaged=JSON.parse(state.get('inbox'));
  assert.equal(damaged.length,4);
  damaged.find(row=>row.message_id===814)._relay_inbox_reply=null;
  const fixedBytes=JSON.stringify(damaged);
  state.set('inbox',fixedBytes);
  check(148,814);
  call(149,'wechat_reply_retained_text',{...selected(814),text:'offline answer must not send'});
  const held=await a.finish(9);
  assert.deepEqual(held.slice(7).map(data),Array(2).fill({ok:false,error:'inbox_reply_state_unavailable'}));
  assert.equal(sends,2);
  assert.equal(state.get('inbox'),fixedBytes);
  assert.doesNotMatch(JSON.stringify(held),/fixture-private-|reply_digest|_relay_inbox_reply/);
});
