import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, truncateSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { MEDIA_LIMITS } from '../src/media.mjs';
import { resolveBindingPaths } from '../src/bindings.mjs';

function sendFixture(t,mode,extraArgs=[]){
  const parent=realpathSync(tmpdir());
  const root=mkdtempSync(join(parent,'wechat-media-source-'));
  t.after(()=>{
    assert.equal(dirname(realpathSync(root)),parent);
    rmSync(root,{recursive:true,force:true});
  });
  const file=join(root,'fixture.png');
  const bundleFile=join(root,'fixture-private-extra.bin');
  const guard=join(root,'upload-fixture.cjs');
  const marker=join(root,'attempted-network');
  const cdn=join(root,'cdn-transfer');
  writeFileSync(file,'purely synthetic media');
  if(mode.startsWith('bundle-')) writeFileSync(bundleFile,'synthetic extra bytes');
  const oversizedCredential=mode.startsWith('credential-');
  const attemptedToken=join(root,'attempted-token-open');
  if(oversizedCredential){
    const selected=resolveBindingPaths({repoDir:root,binding:'default'}).tokenFile;
    mkdirSync(dirname(selected),{recursive:true});
    writeFileSync(selected,'fixture-private-first-'.repeat(4096));
    writeFileSync(join(root,'.relay-token'),'fixture-private-later-token');
  }
  if(mode==='large') truncateSync(file,MEDIA_LIMITS.image+1);
  writeFileSync(guard,[
    "const fs = require('node:fs');",
    "const target=process.env.FIXTURE_UPLOAD_SOURCE, mode=process.env.FIXTURE_UPLOAD_MODE;",
    "let touched=false, handle=null;",
    "const realOpen=fs.openSync, realRead=fs.readSync, realReadFile=fs.readFileSync;",
    "function change(){if(mode==='change'&&!touched){touched=true;fs.appendFileSync(target,' changed');}}",
    "const guardKey=p=>{if(mode.startsWith('credential-')&&String(p).endsWith('.relay-token')){fs.writeFileSync(process.env.FIXTURE_TOKEN_OPEN,'attempt');throw Error('unexpected open of unsafe fixture credential');}};",
    "fs.openSync=function(path,...args){guardKey(path);const fd=realOpen.call(this,path,...args);if(path===target)handle=fd;return fd;};",
    "fs.readSync=function(fd,...args){",
    "  if(fd===handle && (mode==='large'||mode.startsWith('preview'))) throw new Error('fixture should not read this file');",
    "  const chunks=realRead.call(this,fd,...args); if(fd===handle) change(); return chunks;",
    "};",
    "fs.readFileSync=function(path,...args){guardKey(path);",
    "  if(path===target && (mode==='large'||mode.startsWith('preview'))) throw new Error('fixture should not read this file');",
    "  const contents=realReadFile.call(this,path,...args); if(path===target) change(); return contents;",
    "};",
    "require('node:module').syncBuiltinESMExports();",
    "const nativeTimeout=AbortSignal.timeout.bind(AbortSignal);",
    "AbortSignal.timeout=(ms)=>nativeTimeout(ms===20000?70:ms);",
    "let sequence=0;globalThis.fetch=(url,opts)=>{",
    "  if(mode.startsWith('bundle-')){",
    "    const log=process.env.FIXTURE_CDN,scope='b'.repeat(64),path=new URL(url).pathname;",
    "    if(url==='http://fixture.invalid/whoami'){fs.appendFileSync(log,JSON.stringify([path])+'\\n');return Promise.resolve(Response.json({ok:true,logged_in:true,owner_user_id:'fixture-private-identity',...(mode==='bundle-missing-proof'?{}:{file_push_binding:scope})}));}",
    "    if(url==='https://novac2c.cdn.weixin.qq.com/c2c/manual-bundle'){fs.appendFileSync(log,JSON.stringify(['cdn'])+'\\n');return Promise.resolve(new Response(null,{status:200,headers:{'x-encrypted-param':'synthetic-file-cdn'}}));}",
    "    const args=JSON.parse(opts.body);fs.appendFileSync(log,JSON.stringify([path,args])+'\\n');",
    "    if(url==='http://fixture.invalid/media/upload_url')return Promise.resolve(Response.json({ok:true,upload_full_url:'https://novac2c.cdn.weixin.qq.com/c2c/manual-bundle'}));",
    "    if(url==='http://fixture.invalid/send'||url==='http://fixture.invalid/push'){",
    "      sequence++; if(mode==='bundle-scope-rotation'&&sequence===2)return Promise.resolve(Response.json({ok:false,error:'binding_scope_changed'},{status:409}));",
    "      return Promise.resolve(Response.json({ok:true,message_id:9901+(mode==='bundle-repeat-receipt'?0:sequence-1)}));",
    "    }",
    "  }",
    "  if(mode==='stalled-send'&&url==='http://fixture.invalid/send'){",
    "    fs.appendFileSync(process.env.FIXTURE_CDN,'send\\n');",
    "    return Promise.resolve({status:200,json:()=>new Promise((_resolve,reject)=>{",
    "      const timer=setTimeout(()=>reject(Error('fixture-private-stalled-response')),500);",
    "      opts.signal?.addEventListener('abort',()=>{clearTimeout(timer);reject(opts.signal.reason);});",
    "    })});",
    "  }",
    "  if(mode==='redirect-send'&&url==='http://fixture.invalid/send'){",
    "    fs.appendFileSync(process.env.FIXTURE_CDN,'send:'+String(opts.redirect)+'\\n');",
    "    return Promise.resolve(new Response(null,{status:307,headers:{location:'/fixture-private-unfollowed'}}));",
    "  }",
    "  if(mode==='oversized-send-metadata'&&url==='http://fixture.invalid/send'){ fs.appendFileSync(process.env.FIXTURE_CDN,'one-send\\n'); return Promise.resolve(Response.json({ok:true,message_id:8661,detail:'x'.repeat(1024*1024)})); }",
    "  if(mode==='unclassified-error'&&url==='http://fixture.invalid/send') return Promise.resolve(Response.json({ok:false,error:'fixture-private-raw-error'},{status:502}));",
    "  if(mode.startsWith('default-owner')&&url==='http://fixture.invalid/whoami'){",
    "    const verified=mode==='default-owner-valid';",
    "    return Promise.resolve(Response.json({ok:true,logged_in:true,owner_user_id:'offline-verified-owner',raw:'fixture-private-identity'},{status:verified?200:503}));",
    "  }",
    "  if(mode==='default-owner-valid'&&url==='http://fixture.invalid/push'){",
    "    if(JSON.parse(opts.body).to_user_id!=='offline-verified-owner')throw Error('unexpected destination');",
    "    return Promise.resolve(Response.json({ok:true,message_id:8394}));",
    "  }",
    "  if(mode==='contradictory-ticket'&&url==='http://fixture.invalid/media/upload_url') return Promise.resolve(Response.json({ok:true,upload_param:'fixture-private-ticket'},{status:503}));",
    "  if(mode==='redirect-fixture'&&url==='http://fixture.invalid/media/upload_url') return Promise.resolve(Response.json({ok:true,upload_full_url:'https://novac2c.cdn.weixin.qq.com/c2c/fixture-media'}));",
    "  if(mode==='redirect-fixture'&&url==='https://novac2c.cdn.weixin.qq.com/c2c/fixture-media'){",
    "    fs.appendFileSync(process.env.FIXTURE_CDN,String(opts?.redirect)+'\\n');",
    "    return Promise.resolve(new Response(null,{status:307,headers:{location:'/fixture-no-follow-location'}}));",
    "  }",
    "  if(mode==='contradictory-receipt'&&url==='http://fixture.invalid/send') return Promise.resolve(Response.json({ok:true,message_id:8391},{status:503}));",
    "  fs.writeFileSync(process.env.FIXTURE_ATTEMPT,'attempt');throw new Error('fixture blocks network');",
    "};",
  ].join('\n'));
  const result=spawnSync(process.execPath,['-r',guard,fileURLToPath(new URL('../scripts/media-cli.mjs',import.meta.url)),
    'send',...(mode.startsWith('default-owner')?['--text','offline test','--push']:
      ['--to','offline-owner',...(['contradictory-receipt','stalled-send','redirect-send','unclassified-error','oversized-send-metadata'].includes(mode)?['--text','offline test']:['--image',file])]),
    ...(mode.startsWith('bundle-')?['--file',bundleFile,'--text','  offline bundle caption  ']:[]),...extraArgs],
    {cwd:root,encoding:'utf8',windowsHide:true,timeout:6500,
    env:{...process.env,NODE_OPTIONS:'',BINDING:oversizedCredential?'default':'offline-media-source',RELAY_TOKEN:mode==='preview-no-token'||oversizedCredential?'':'offline-token',FIXTURE_TOKEN_OPEN:attemptedToken,
      MUSE_WECHAT_RELAY_DIR:root,
      RELAY_URL:'http://fixture.invalid',FIXTURE_UPLOAD_SOURCE:file,FIXTURE_UPLOAD_MODE:mode,FIXTURE_ATTEMPT:marker,FIXTURE_CDN:cdn}});
  return {result,network:existsSync(marker),tokenOpened:existsSync(attemptedToken),cdnCalls:existsSync(cdn)?readFileSync(cdn,'utf8').trim().split('\n'):[]};
}

test('send-media CLI refuses an oversized first local credential before reading it or borrowing a fallback',t=>{
  const bad=sendFixture(t,'credential-oversized');
  assert.equal(bad.result.status,1);
  assert.match(bad.result.stderr,/credential_file_unavailable/);
  assert.doesNotMatch(bad.result.stderr,/unsafe fixture credential|fixture-private/);
  assert.equal(bad.tokenOpened,false);
  assert.equal(bad.network,false);
  const dry=sendFixture(t,'credential-preview',['--dry-run']);
  assert.equal(dry.result.status,0,dry.result.stderr);
  assert.equal(dry.tokenOpened,false);
  assert.equal(dry.network,false);
});

test('actual send-media CLI keeps scoped per-part receipts and stops on an unknown or refused sibling',{timeout:13000},t=>{
  for(const mode of ['bundle-confirmed','bundle-scope-rotation','bundle-repeat-receipt','bundle-missing-proof']){
    const push=mode==='bundle-scope-rotation',endpoint=push?'/push':'/send';
    const {result,network,cdnCalls}=sendFixture(t,mode,push?['--push']:['--context-token','fixture-private-original-context']);
    assert.equal(network,false);
    const trace=cdnCalls.map(line=>JSON.parse(line));
    if(mode==='bundle-missing-proof'){
      assert.equal(result.status,1);assert.match(result.stderr,/media_bundle_scope_unverified/);
      assert.deepEqual(trace,[['/whoami']]);continue;
    }
    const ok=mode==='bundle-confirmed';
    assert.equal(result.status,ok?0:1,result.stderr);
    const reply=JSON.parse(result.stdout);
    assert.deepEqual(reply,{ok,endpoint,binding:'offline-media-source',message_ids:ok?[9901,9902,9903]:[9901],
      confirmed_parts:ok?3:1,planned_parts:3,...(ok?{}:{next_part_status:push?'not_submitted':'unconfirmed'})});
    assert.deepEqual(trace.map(([route])=>route),['/whoami','/media/upload_url','cdn','/media/upload_url','cdn',endpoint,endpoint,...(ok?[endpoint]:[])]);
    for(const [route,body] of trace.filter(([,body])=>body)){
      assert.equal(body.reply_binding,'b'.repeat(64));assert.equal(body.to_user_id,'offline-owner');
      if(route===endpoint)assert.equal(body.context_token,push?undefined:'fixture-private-original-context');
    }
    const sent=trace.filter(([route])=>route===endpoint).map(([,body])=>body);
    assert.deepEqual(sent.map(body=>body.items?.map(item=>item.type)??body.text),ok?[[2],[4],'  offline bundle caption  ']:[[2],[4]]);
    assert.doesNotMatch(result.stdout+result.stderr,/fixture-private|offline-owner|b{30}/);
  }
});

test('send-media CLI rejects an oversized source before reading or requesting an upload', t=>{
  const {result,network}=sendFixture(t,'large');
  assert.equal(result.status,1);
  assert.match(result.stderr,/media_too_large:image:20971521>20971520/);
  assert.doesNotMatch(result.stderr,/fixture should not/);
  assert.equal(network,false);
});

test('send-media CLI does not submit a file that changes while being read', t=>{
  const {result,network}=sendFixture(t,'change');
  assert.equal(result.status,1);
  assert.match(result.stderr,/media_source_changed/);
  assert.equal(network,false,'do not request an upload for a changing file');
});

test('send-media CLI preview succeeds without opening the source or contacting a relay', t=>{
  const {result,network}=sendFixture(t,'preview-no-token',['--dry-run','--push','--text','fixture-sensitive-caption']);
  assert.equal(result.status,0,result.stderr);
  assert.deepEqual(JSON.parse(result.stdout),{
    ok:true,dry_run:true,binding:'offline-media-source',endpoint:'/push',recipient:'explicit',
    attachments:[{kind:'image',bytes:22}],has_text:true,
  });
  assert.equal(network,false);
  assert.doesNotMatch(result.stdout+result.stderr,/offline-owner|fixture-sensitive-caption|fixture\.png|fixture\.invalid/);
});

test('send-media CLI rejects mistyped or valued preview switches without trying to submit', t=>{
  for(const flags of [['--dryrun'],['--dry-run','false']]){
    const {result,network}=sendFixture(t,'preview',flags);
    assert.equal(result.status,1);
    assert.match(result.stderr,/invalid send-media arguments/);
    assert.equal(network,false);
  }
});

test('manual send-media CLI does not accept an HTTP failure carrying a contradictory receipt', t=>{
  const {result,network}=sendFixture(t,'contradictory-receipt');
  assert.equal(result.status,1);
  assert.match(result.stderr,/wechat_delivery_unknown/);
  assert.doesNotMatch(result.stdout,/"ok":true/);
  assert.equal(network,false);
});

test('send-media CLI refuses a synthetic CDN redirect without retry or further submission',t=>{
  const {result,network,cdnCalls}=sendFixture(t,'redirect-fixture');
  assert.equal(result.status,1);
  assert.match(result.stderr,/cdn_redirect_refused/);
  assert.doesNotMatch(result.stdout+result.stderr,/fixture-no-follow-location|fixture-media/);
  assert.deepEqual(cdnCalls,['manual']);
  assert.equal(network,false);
});

test('send-media refuses contradictory HTTP upload authorization before any CDN request',t=>{
  const {result,network}=sendFixture(t,'contradictory-ticket');
  assert.equal(result.status,1);
  assert.match(result.stderr,/upload_url_not_returned/);
  assert.equal(network,false);
  assert.doesNotMatch(result.stdout+result.stderr,/fixture-private-ticket/);
});

test('manual CLI only sends to a default owner positively identified by the relay',t=>{
  const declined=sendFixture(t,'default-owner-failed');
  assert.equal(declined.result.status,1);
  assert.match(declined.result.stderr,/relay_identity_unavailable/);
  assert.equal(declined.network,false);
  assert.doesNotMatch(declined.result.stderr,/fixture-private-identity|offline-verified-owner/);
  const valid=sendFixture(t,'default-owner-valid');
  assert.equal(valid.result.status,0,valid.result.stderr);
  assert.equal(JSON.parse(valid.result.stdout).message_id,8394);
  assert.equal(valid.network,false);
});

test('manual send keeps an unknown result on timeout, redirect or unrecognized relay error without retrying',t=>{
  for(const [mode,expected] of [['stalled-send',['send']],['redirect-send',['send:manual']],['unclassified-error',[]]]){
    const r=sendFixture(t,mode);
    assert.equal(r.result.status,1,r.result.stderr);
    assert.match(r.result.stderr,/wechat_delivery_unknown/);
    assert.deepEqual(r.cdnCalls,expected);
    assert.equal(r.network,false);
    assert.doesNotMatch(r.result.stdout+r.result.stderr,/fixture-private-|"ok":true/);
  }
});

test('manual send never counts an oversized relay metadata response as confirmation',t=>{
  const {result,network,cdnCalls}=sendFixture(t,'oversized-send-metadata');
  assert.equal(result.status,1,result.stdout);
  assert.match(result.stderr,/wechat_delivery_unknown/);
  assert.deepEqual(cdnCalls,['one-send']);
  assert.equal(network,false);
});
