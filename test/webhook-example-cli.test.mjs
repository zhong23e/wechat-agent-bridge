import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn,spawnSync } from 'node:child_process';
import { createHmac } from 'node:crypto';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { createServer } from 'node:http';
import { createLocalWebhookReceiver, localWebhookAccepted } from '../scripts/webhook-example.mjs';
import { createWebhookAdapter, webhookDeliveryUnknown } from '../adapters/webhook.mjs';

const entry=fileURLToPath(new URL('../scripts/webhook-example.mjs',import.meta.url));
const key='synthetic-private-example-key';
const env={...process.env,NODE_OPTIONS:'',WEBHOOK_EXAMPLE_PORT:'0',WEBHOOK_SECRET:key};

test('standalone Webhook example requires a signing secret before opening a listener',t=>{
  const result=spawnSync(process.execPath,[entry],{env:{...env,WEBHOOK_SECRET:''},windowsHide:true,encoding:'utf8',timeout:2600});
  assert.equal(result.status,1);
  assert.match(result.stderr,/WEBHOOK_SECRET/);
  assert.equal(result.stdout,'');
});

test('local example verifies exact raw Webhook bytes and rejects unsigned or oversized requests', {timeout:10000},async t=>{
  const child=spawn(process.execPath,[entry],{env,windowsHide:true,stdio:['ignore','pipe','pipe']});
  const closed=once(child,'close');
  closed.catch(()=>{});
  let output='',errors='';
  child.stdout.setEncoding('utf8').on('data',s=>{output+=s;});
  child.stderr.setEncoding('utf8').on('data',s=>{errors+=s;});
  t.after(async()=>{
    if(child.exitCode===null && child.signalCode===null)child.kill('SIGKILL');
    await closed.catch(()=>{});
  });
  const deadline=Date.now()+4000;
  let url;
  while(Date.now()<deadline && child.exitCode===null){
    url=output.match(/http:\/\/127\.0\.0\.1:\d+\/webhook-example/)?.[0];
    if(url)break;
    await delay(15);
  }
  assert.ok(url,errors || output);
  const raw=' {"text":"synthetic body"}\n';
  const signature='sha256='+createHmac('sha256',key).update(raw).digest('hex');
  const post=(body,headers={})=>fetch(url,{method:'POST',body,headers,signal:AbortSignal.timeout(3500)});
  assert.equal((await post(raw)).status,401);
  assert.equal((await post(raw.trim(),{'x-relay-signature':signature})).status,401);
  const good=await post(raw,{'x-relay-signature':signature});
  assert.equal(good.status,200);
  assert.equal((await good.json()).text,'Webhook Agent 已收到消息。');
  const invalid=Buffer.concat([Buffer.from('{\"text\":\"'),Buffer.from([0xe8,0xaf]),Buffer.from('\"}')]);
  const signedInvalid='sha256='+createHmac('sha256',key).update(invalid).digest('hex');
  const rejected=await post(invalid,{'x-relay-signature':signedInvalid});
  assert.equal(rejected.status,400);
  assert.equal((await rejected.json()).error,'invalid_json');
  assert.equal((await post('x'.repeat(2*1024*1024+1),{'x-relay-signature':signature})).status,413);
  assert.doesNotMatch(output+errors,/synthetic-private-example-key|synthetic body/);
});

async function riskyReceiver(t,callback,options={}){
  let calls=0;
  const handler=createLocalWebhookReceiver({secret:key,...options,onMessage(...args){calls++;return callback(...args);}});
  const server=createServer(handler);
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  t.after(async()=>{server.closeAllConnections?.();await new Promise(resolve=>server.close(resolve));});
  const url='http://127.0.0.1:'+server.address().port+'/webhook-example';
  return {adapter:createWebhookAdapter({url,secret:key,maxAttempts:3,baseDelayMs:1}),calls:()=>calls};
}

test('example advertises known non-acceptance only before Agent work on broken admission',async t=>{
  for (const check of [()=>{throw Error('fixture-private-admission-failure');},()=>({ambiguous:true})]){
    let admissions=0;
    const local=await riskyReceiver(t,()=>({text:'unexpected Agent execution'}),{admit(){admissions++;return check();}});
    await assert.rejects(local.adapter.onMessage({text:'offline admission only'}),/503/);
    assert.equal(admissions,3);
    assert.equal(local.calls(),0);
  }
});

test('receiver callback error is explicitly unconfirmed and must not run the handler again',async t=>{
  const local=await riskyReceiver(t,()=>{throw Error('fixture-private-handler-failure');});
  await assert.rejects(local.adapter.onMessage({text:'synthetic operation'}),error=>error[webhookDeliveryUnknown]===true);
  assert.equal(local.calls(),1);
});

test('example refuses to make an empty or unsupported callback result look like an asynchronous success',async t=>{
  const cycle={}; cycle.self=cycle;
  for(const output of [undefined,{}, {fixtureField:true}, {items:[cycle]}]){
    const local=await riskyReceiver(t,()=>output);
    await assert.rejects(local.adapter.onMessage({text:'synthetic pending operation'}),error=>error[webhookDeliveryUnknown]===true);
    assert.equal(local.calls(),1);
  }
});

test('example explicitly accepted signed jobs return a real empty 204 without a synchronous reply',async t=>{
  const local=await riskyReceiver(t,()=>localWebhookAccepted);
  assert.equal(await local.adapter.onMessage({text:'accepted asynchronous fixture'}),null);
  assert.equal(local.calls(),1);
});
