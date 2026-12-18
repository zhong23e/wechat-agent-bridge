import test from 'node:test';
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {createServer} from 'node:http';
import {mkdirSync,mkdtempSync,readFileSync,realpathSync,writeFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {dirname,join} from 'node:path';
import {once} from 'node:events';
import {fileURLToPath} from 'node:url';
import {resolveBindingPaths} from '../src/bindings.mjs';

test('reminder entry point persists, dispatches only once to the original scope, and reports its outcomes',{timeout:20000},async t=>{
 const parent=realpathSync(tmpdir()),root=mkdtempSync(join(parent,'wechat-reminder-test-'));
 const guard=join(root,'offline.cjs'), originPath=fileURLToPath(new URL('../scripts/reminder.mjs',import.meta.url));
 writeFileSync(guard,"Date.now=()=>Number(process.env.FIXTURE_NOW);const f=fetch;globalThis.fetch=(u,o)=>{if(new URL(u).origin!==process.env.RELAY_URL)throw Error('fixture blocks external network');return f(u,o)};");
 const calls=[];let scope='a', behavior='success';
 const server=createServer(async(req,res)=>{
  const send=(code,data)=>{res.writeHead(code,{'content-type':'application/json'});res.end(JSON.stringify(data));};
  if(req.headers.authorization!=='Bearer test-only'){send(401,{});return;}
  if(req.url==='/whoami?reminder_scope=1'){send(200,{ok:true,logged_in:true,owner_user_id:'offline-owner',file_push_binding:scope.repeat(64),
   owner_private_scope:{binding:scope.repeat(64),conversation:'c'.repeat(64)}});return;}
  if(req.url!=='/push'){send(404,{});return;}
  const chunks=[];for await(const chunk of req)chunks.push(chunk);calls.push(JSON.parse(Buffer.concat(chunks)));
  if(behavior==='unknown')send(200,{ok:true});else send(200,{ok:true,message_id:17});
 });
 server.listen(0,'127.0.0.1'); await once(server,'listening');
 t.after(async()=>{server.closeAllConnections?.();await new Promise(resolve=>server.close(resolve));assert.equal(dirname(realpathSync(root)),parent);rmSync(root,{recursive:true,force:true});});
 const base=Date.parse('2030-01-01T00:00:00Z');
 async function run(sec,...args){
  const child=spawn(process.execPath,['-r',guard,originPath,...args],{cwd:root,windowsHide:true,env:{...process.env,NODE_OPTIONS:'',
   RELAY_URL:'http://127.0.0.1:'+server.address().port,RELAY_TOKEN:'test-only',BINDING:'offline-reminders',FIXTURE_NOW:String(base+sec*1000)}});
  let out='',err=''; child.stdout.on('data',x=>out+=x);child.stderr.on('data',x=>err+=x);
  const [code]=await once(child,'close');return {code, data:out?JSON.parse(out):null,err};
 }
 const add=async label=>{const x=await run(0,'add','2030-01-01T08:00:02+08:00',label,'--owner-requested');assert.equal(x.code,0,x.err);return x.data.id;};
 const initial=await add('first'), cancel=await add('cancel'), expired=await add('expired-separately');
 const twins=[await add('same label'),await add('same label')];
 const visible=await run(0,'list','--details');assert.equal(visible.code,0,visible.err);
 const matches=visible.data.filter(x=>x.text==='same label');
 assert.deepEqual(new Set(matches.map(x=>x.id)),new Set(twins));
 assert.ok(visible.data.every(x=>Object.keys(x).sort().join(',')==='at,id,status,text'));
 assert.ok((await run(0,'list')).data.every(x=>!Object.hasOwn(x,'text')));
 scope='b';assert.deepEqual((await run(0,'list','--details')).data,[]);
 assert.equal((await run(0,'cancel',twins[0],'--owner-requested')).code,1);
 scope='a';for(const id of twins)assert.equal((await run(0,'cancel',id,'--owner-requested')).data.status,'canceled');
 assert.equal((await run(0,'cancel',cancel)).code,0);
 assert.equal((await run(0,'cancel',expired)).code,0);
 await run(1,'run','--once');assert.equal(calls.length,0);
 await Promise.all([run(2,'run','--once'),run(2,'run','--once')]);await run(4,'run','--once');
 assert.deepEqual(calls,[{to_user_id:'offline-owner',reply_binding:'a'.repeat(64),file_push_scope:{binding:'a'.repeat(64),conversation:'c'.repeat(64)},text:'Reminder: first.'}]);
 const rotated=await add('refuse-after-rotation');scope='b';await run(2,'run','--once');assert.equal(calls.length,1);
 const unknown=await add('unknown'), actualExpired=await add('actual-expired');
 assert.equal((await run(0,'cancel',actualExpired)).code,0);
 behavior='unknown';await run(2,'run','--once');await run(5,'run','--once');assert.equal(calls.length,2);
 const stale=await add('stale');await run(303,'run','--once');
 const race=await add('race');behavior='success';await Promise.all([run(2,'cancel',race),run(2,'run','--once')]);
 const abandoned=await add('interrupted claim');
 const paths=resolveBindingPaths({repoDir:root,binding:'offline-reminders'});
 mkdirSync(join(paths.runDir,'reminders',abandoned,'claim'));
 const next=await add('next');await run(2,'run','--once');
 assert.ok(!calls.some(x=>x.text==='Reminder: interrupted claim.'));
 const states=Object.fromEntries((await run(3,'list')).data.map(x=>[x.id,x.status]));
 assert.equal(states[initial],'confirmed');assert.equal(states[cancel],'canceled');assert.equal(states[rotated],'failed');
 assert.equal(states[unknown],'unknown');assert.equal(states[stale],'expired');assert.equal(states[next],'confirmed');assert.equal(states[abandoned],'unknown');
 assert.equal(calls.filter(x=>x.text==='Reminder: race.').length,states[race]==='confirmed'?1:0);
 assert.ok(['canceled','confirmed'].includes(states[race]));
 const old=await add('喝水');
 const natural=await add('到喝水时间啦，记得喝杯水。');
 const exact=await run(0,'add','2030-01-01T08:00:02+08:00','喝水','--owner-requested','--verbatim');
 assert.equal(exact.code,0,exact.err);assert.equal(exact.data.delivery_text,'喝水');
 const disk=id=>join(paths.runDir,'reminders',id,'reminder.json');
 assert.equal(JSON.parse(readFileSync(disk(natural),'utf8')).delivery,'到喝水时间啦，记得喝杯水。');
 const legacy=JSON.parse(readFileSync(disk(old),'utf8'));assert.equal(legacy.delivery,'时间到啦，记得喝水。');
 delete legacy.delivery;writeFileSync(disk(old),JSON.stringify(legacy));
 const previous=calls.length;
 await run(2,'run','--once');
 assert.deepEqual(calls.slice(previous).map(x=>x.text).sort(),['喝水','时间到啦，记得喝水。','到喝水时间啦，记得喝杯水。'].sort());
 const water=Object.fromEntries((await run(3,'list')).data.map(x=>[x.id,x.status]));
 for(const id of [old,natural,exact.data.id])assert.equal(water[id],'confirmed');
 assert.equal((await run(0,'add','2030-02-30T08:00:02+08:00','invalid','--owner-requested')).code,1);
 assert.equal((await run(0,'add','2030-01-01T08:00:02','invalid','--owner-requested')).code,1);
 assert.equal((await run(0,'add','2030-01-01T08:00:02+08:00','unauthorized')).code,1);
});
