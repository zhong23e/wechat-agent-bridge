import test from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {cpSync,existsSync,mkdirSync,mkdtempSync,realpathSync,rmSync,rmdirSync,symlinkSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {dirname,join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {summarizeBindings} from '../src/bindings.mjs';

test('bridge rejects invalid numeric startup settings before touching credentials, lock state or network',t=>{
  const parent=realpathSync(tmpdir());
  const root=mkdtempSync(join(parent,'wechat-bridge-config-'));
  t.after(()=>{
    assert.equal(dirname(realpathSync(root)),parent);
    rmSync(root,{recursive:true,force:true,maxRetries:10,retryDelay:30});
  });
  const binding=join(root,'bindings','offline-config');
  mkdirSync(binding,{recursive:true});
  writeFileSync(join(binding,'.relay-token'),'synthetic fixture token');
  const guard=join(root,'config-guard.cjs');
  writeFileSync(guard,[
    "const fs=require('node:fs'); const read=fs.readFileSync;",
    "fs.readFileSync=(file,...args)=>{if(String(file).endsWith('.relay-token')) throw Error('credential read before configuration check');return read(file,...args);};",
    "require('node:module').syncBuiltinESMExports();",
    "globalThis.fetch=()=>{throw Error('unexpected fixture network');};",
  ].join('\n'));
  const entry=fileURLToPath(new URL('../scripts/bridge.mjs',import.meta.url));
  for(const [setting,value] of [
    ['FILE_REPLY_TIMEOUT_MS','fixture-private-invalid'],['PORT','65536'],['POLL_MS','0'],
    ['DOWNLOAD_MEDIA','fixture-private-invalid'],['ENABLE_TYPING','maybe'],['QUOTE_CACHE_DAYS','31'],['QUOTE_CACHE_DAYS','-1'],['MEDIA_DOWNLOAD_CONCURRENCY','5'],['MEDIA_DOWNLOAD_CONCURRENCY','0'],['MERGE_WINDOW_MS','2147483648'],['MAX_REPLY_CHARS','0'],['MAX_SEND_RETRIES','1e3'],['POLL_NIGHT_SLEEP_MS','-1'],
  ]){
    const result=spawnSync(process.execPath,['-r',guard,entry],{cwd:root,windowsHide:true,encoding:'utf8',timeout:3500,
      env:{...process.env,NODE_OPTIONS:'',BINDING:'offline-config',ADAPTER:'file',RELAY_TOKEN:'',RELAY_URL:'',WORKER_URL:'',PORT:'8787',
        POLL_MS:'100',MERGE_WINDOW_MS:'0',MAX_REPLY_CHARS:'1800',MAX_SEND_RETRIES:'0',POLL_NIGHT_SLEEP_MS:'0',FILE_REPLY_TIMEOUT_MS:'0',
        [setting]:value},
    });
    assert.equal(result.status,1,result.error?.message || result.stderr);
    assert.match(result.stderr,new RegExp('Invalid bridge configuration.*'+setting));
    assert.doesNotMatch(result.stderr,/fixture-private-invalid|credential read|unexpected fixture network|synthetic fixture token/);
    assert.equal(existsSync(join(binding,'.bridge.lock')),false);
    assert.equal(existsSync(join(binding,'file-bridge')),false);
  }
});

test('bridge --check-config validates the actual startup safely without opening tokens or running the bridge',t=>{
  const parent=realpathSync(tmpdir());
  const root=mkdtempSync(join(parent,'wechat-bridge-check-config-'));
  t.after(()=>{
    assert.equal(dirname(realpathSync(root)),parent);
    rmSync(root,{recursive:true,force:true,maxRetries:10,retryDelay:30});
  });
  const dir=join(root,'bindings','offline-config');
  mkdirSync(dir,{recursive:true});
  const token=join(dir,'.relay-token');
  writeFileSync(token,'fixture-private-token');
  writeFileSync(join(dir,'.webhook-secret'),'fixture-private-signing');
  const guard=join(root,'guard.cjs');
  writeFileSync(guard,[
    "const fs=require('node:fs'),read=fs.readFileSync,open=fs.openSync;",
    "const protectedPath=p=>['.relay-token','.webhook-secret','fixture-unreadable-output.txt'].some(s=>String(p).endsWith(s));",
    "fs.readFileSync=(p,...args)=>protectedPath(p)?fail('credential opened'):read(p,...args);",
    "fs.openSync=(p,...args)=>protectedPath(p)?fail('credential opened'):open(p,...args);",
    "function fail(msg){ throw Error(msg); }",
    "require('node:module').syncBuiltinESMExports();",
    "globalThis.fetch=()=>fail('network started');",
  ].join('\n'));
  const entry=fileURLToPath(new URL('../scripts/bridge.mjs',import.meta.url));
  const run=(extra={},flag='--check-config')=>spawnSync(process.execPath,['-r',guard,entry,...(Array.isArray(flag)?flag:[flag])],{
    cwd:root,windowsHide:true,encoding:'utf8',timeout:4000,env:{...process.env,NODE_OPTIONS:'',BINDING:'offline-config',
      MUSE_WECHAT_RELAY_DIR:root,ADAPTER:'file',RELAY_URL:'',WORKER_URL:'',RELAY_TOKEN:'',WEBHOOK_SECRET:'',WEBHOOK_URL:'',
      PORT:'8787',FILE_REPLY_TIMEOUT_MS:'0',MERGE_WINDOW_MS:'0',POLL_MS:'100',MAX_REPLY_CHARS:'1800',
      MAX_SEND_RETRIES:'0',POLL_NIGHT_SLEEP_MS:'0',...extra},
  });
  const a=run();
  assert.equal(a.status,0,a.stderr);
  assert.deepEqual(JSON.parse(a.stdout),{ok:true,binding:'offline-config',adapter:'file',relay_token:'file_present'});
  for(const fromEnv of [true,false]){
    if(!fromEnv)writeFileSync(token,'');
    const invalid=run(fromEnv?{RELAY_TOKEN:'   '}:{});
    assert.equal(invalid.status,1,invalid.stdout+invalid.stderr);
    assert.match(invalid.stderr,/relay token.*could not be verified/);
    assert.doesNotMatch(invalid.stderr,/credential opened|network started|fixture-private/);
  }
  writeFileSync(token,'fixture-private-token');
  const b=run({ADAPTER:'webhook',WEBHOOK_URL:'https://fixture.invalid/hook?k=fixture-private-query',WEBHOOK_OUTPUT_DIR:dir});
  assert.equal(b.status,0,b.stderr);
  assert.equal(JSON.parse(b.stdout).webhook_secret,'file_present');
  assert.equal(JSON.parse(b.stdout).webhook_output_dir,'configured');
  assert.doesNotMatch(b.stdout,/wechat-bridge-check-config/);
  const bundleDir=join(root,'offline-webhook-generated-files');mkdirSync(bundleDir);
  writeFileSync(join(bundleDir,'fixture-unreadable-output.txt'),'fixture that a metadata-only check may not open');
  const signingFlag=['--check-config','--require-webhook-signing'];
  const signingCfg={ADAPTER:'webhook',WEBHOOK_URL:'https://fixture.invalid/hook'};
  const onDisk=join(dir,'.webhook-secret');
  const localSigning=run(signingCfg,signingFlag);
  assert.equal(localSigning.status,0,localSigning.stderr);
  assert.equal(JSON.parse(localSigning.stdout).webhook_secret,'file_present');
  rmSync(onDisk);
  const unsigned=run(signingCfg,signingFlag);
  assert.equal(unsigned.status,1);
  assert.match(unsigned.stderr,/signing.*missing|missing.*signing/i);
  assert.equal(JSON.parse(run(signingCfg).stdout).webhook_secret,'missing','ordinary check still allows explicitly unsigned integration');
  writeFileSync(onDisk,'');
  const badSigning=run(signingCfg,signingFlag);
  assert.equal(badSigning.status,1);
  assert.match(badSigning.stderr,/signing.*verified|verified.*signing/i);
  writeFileSync(onDisk,'fixture-private-signing');
  const envSigning=run({...signingCfg,WEBHOOK_OUTPUT_DIR:dir,WEBHOOK_SECRET:'fixture-private-override'},[...signingFlag,'--require-webhook-output']);
  assert.equal(envSigning.status,0,envSigning.stderr);
  assert.equal(JSON.parse(envSigning.stdout).webhook_secret,'environment_present');
  assert.equal(run({},signingFlag).status,1);
  const whitespace=run({...signingCfg,WEBHOOK_SECRET:'  '},signingFlag);
  assert.equal(whitespace.status,1);
  assert.match(whitespace.stderr,/signing.*verified|verified.*signing/i);
  const lone=run(signingCfg,['--require-webhook-signing']);
  assert.equal(lone.status,1);assert.match(lone.stderr,/--check-config/);
  assert.doesNotMatch(localSigning.stdout+unsigned.stderr+envSigning.stdout+envSigning.stderr,/fixture-private|credential opened|network started/);

  const require=['--check-config','--require-webhook-output'];
  const scoped=run({ADAPTER:'webhook',WEBHOOK_URL:'https://fixture.invalid/hook',WEBHOOK_OUTPUT_DIR:bundleDir},[...require,'--show-settings']);
  assert.equal(scoped.status,0,scoped.stderr);
  assert.equal(JSON.parse(scoped.stdout).webhook_output_dir,'configured');
  assert.equal(JSON.parse(scoped.stdout).settings.poll_ms,100);
  assert.doesNotMatch(scoped.stdout+scoped.stderr,/wechat-bridge-check-config|fixture-private|credential opened|network started/);
  for(const [env,flags,reason] of [
    [{ADAPTER:'webhook',WEBHOOK_URL:'https://fixture.invalid/hook',WEBHOOK_OUTPUT_DIR:''},require,/WEBHOOK_OUTPUT_DIR.*required/i],
    [{ADAPTER:'webhook',WEBHOOK_URL:'https://fixture.invalid/hook',WEBHOOK_OUTPUT_DIR:token},require,/WEBHOOK_OUTPUT_DIR.*directory/i],
    [{ADAPTER:'file',WEBHOOK_OUTPUT_DIR:dir},require,/requires the webhook adapter/i],
    [{},['--require-webhook-output'],/--check-config/],
    [{},[...require,'--require-webhook-output'],/--check-config/],
  ]) {
    const rejected=run(env,flags);
    assert.equal(rejected.status,1,rejected.stdout+rejected.stderr);
    assert.match(rejected.stderr,reason);
    assert.doesNotMatch(rejected.stderr,/fixture-private|credential opened|network started|wechat-bridge-check-config/);
  }
  for(const [env,flag,expected] of [
    [{ADAPTER:'webhook'},undefined,/WEBHOOK_URL/],
    [{RELAY_URL:'https://fixture-private-user:fixture-private-password@fixture.invalid/'},undefined,/RELAY_URL/],
    [{ADAPTER:'fixture-private-bad-mode'},undefined,/ADAPTER/],
    [{},'--chek-config',/--check-config/],
  ]){
    const invalid=run(env,flag);
    assert.equal(invalid.status,1);
    assert.match(invalid.stderr,expected);
    assert.doesNotMatch(invalid.stderr,/fixture-private-|credential opened|network started/);
  }
  writeFileSync(join(dir,'bridge.env'),'POLL_MS=125\nSOURCE_KEY=fixture-private-file-setting\nMEDIA_DOWNLOAD_CONCURRENCY=3\nDOWNLOAD_MEDIA=0\n');
  const options=['--check-config','--show-settings'];
  const detailed=run({MEDIA_DOWNLOAD_CONCURRENCY:undefined,DOWNLOAD_MEDIA:undefined},options);
  assert.equal(detailed.status,0,detailed.stderr);
  assert.deepEqual(JSON.parse(detailed.stdout).settings,{merge_window_ms:0,poll_ms:100,night_sleep_ms:0,
    max_reply_chars:1800,max_send_retries:0,file_reply_timeout_ms:0,download_media:false,media_download_concurrency:3,quote_cache_days:30});
  assert.doesNotMatch(detailed.stdout+detailed.stderr,/fixture-private|offline-config[\\/]|bridge\.env/);
  const web=run({ADAPTER:'webhook',WEBHOOK_URL:'https://fixture.invalid/hook?k=fixture-private-query',
    MEDIA_DOWNLOAD_CONCURRENCY:'2',DOWNLOAD_MEDIA:'TRUE'},options);
  assert.equal(web.status,0,web.stderr);
  const view=JSON.parse(web.stdout);
  assert.equal(view.settings.media_download_concurrency,2);
  assert.equal(view.settings.download_media,true);
  assert.equal(Object.hasOwn(view.settings,'file_reply_timeout_ms'),false);
  assert.doesNotMatch(web.stdout+web.stderr,/fixture-private|fixture\.invalid/);
  assert.equal(run({},'--show-settings').status,1);
  const config=join(dir,'bridge.env');
  for(const value of [Buffer.alloc(64*1024+1,65),Buffer.from([0xff,0xff])]){
    writeFileSync(config,value);
    const bad=run();
    assert.equal(bad.status,1);
    assert.match(bad.stderr,/saved bridge settings could not be read safely/);
    assert.doesNotMatch(bad.stderr,/fixture-private|credential opened|network started|wechat-bridge-check-config/);
  }
  rmSync(config);mkdirSync(config);
  const nonregular=run();
  assert.equal(nonregular.status,1);
  assert.match(nonregular.stderr,/saved bridge settings could not be read safely/);
  rmdirSync(config);
  writeFileSync(config,'');
  assert.equal(run().status,0);
  rmSync(token);
  const absent=run();
  assert.equal(absent.status,1);
  assert.match(absent.stderr,/RELAY_TOKEN/);
  assert.doesNotMatch(a.stdout+b.stdout,/fixture-private-|fixture.invalid/);
  assert.equal(existsSync(join(dir,'.bridge.lock')),false);
  assert.equal(existsSync(join(dir,'file-bridge')),false);
});

test('on case-insensitive filesystems a binding alias fails before touching credentials',t=>{
  const parent=realpathSync(tmpdir()),root=mkdtempSync(join(parent,'wechat-binding-case-'));
  t.after(()=>{assert.equal(dirname(realpathSync(root)),parent);rmSync(root,{recursive:true,force:true,maxRetries:10,retryDelay:30});});
  const canonical='Offline-Private', other='offline-private', base=join(root,'bindings',canonical);
  mkdirSync(base,{recursive:true});
  if(!existsSync(join(root,'bindings',other))){t.skip('requires a case-insensitive binding directory');return;}
  writeFileSync(join(base,'.relay-token'),'fixture-case-hidden-token');
  const guard=join(root,'guard.cjs');
  writeFileSync(guard,[
    "const fs=require('node:fs'),stat=fs.statSync,read=fs.readFileSync;",
    "fs.statSync=(p,...rest)=>{if(process.env.FIXTURE_EXPECT_DENIAL==='1'&&String(p).endsWith('.relay-token'))throw Error('unexpected token probe');return stat(p,...rest);};",
    "fs.readFileSync=(p,...rest)=>{if(String(p).endsWith('.relay-token'))throw Error('unexpected secret read');return read(p,...rest);};",
    "require('node:module').syncBuiltinESMExports();globalThis.fetch=()=>{throw Error('unexpected external work');};",
  ].join('\n'));
  const entry=fileURLToPath(new URL('../scripts/bridge.mjs',import.meta.url));
  const check=binding=>spawnSync(process.execPath,['-r',guard,entry,'--check-config'],{cwd:root,windowsHide:true,encoding:'utf8',timeout:4000,
    env:{...process.env,NODE_OPTIONS:'',BINDING:binding,RELAY_TOKEN:'',RELAY_URL:'',WORKER_URL:'',ADAPTER:'file',FIXTURE_EXPECT_DENIAL:binding===other?'1':'0'}});
  const canonicalCheck=check(canonical);
  assert.equal(canonicalCheck.status,0,canonicalCheck.stderr);
  assert.equal(JSON.parse(canonicalCheck.stdout).binding,canonical);
  const alias=check(other);
  assert.equal(alias.status,1);assert.equal(alias.stdout,'');
  assert.match(alias.stderr,/BINDING.*exact spelling/);
  assert.doesNotMatch(alias.stderr,/fixture-case-hidden-token|unexpected token probe|unexpected secret read/);
  assert.equal(existsSync(join(base,'.bridge.lock')),false);
});

test('a named binding cannot be routed through another binding directory link',t=>{
  const parent=realpathSync(tmpdir()),root=mkdtempSync(join(parent,'wechat-binding-link-'));
  t.after(()=>{assert.equal(dirname(realpathSync(root)),parent);rmSync(root,{recursive:true,force:true,maxRetries:10,retryDelay:30});});
  const target=join(root,'bindings','private-fixture'), alias=join(root,'bindings','alias-fixture');
  mkdirSync(target,{recursive:true});
  try { symlinkSync(target,alias,process.platform==='win32'?'junction':'dir'); }
  catch(error){if(['EACCES','EPERM','ENOTSUP'].includes(error.code)){t.skip('directory link unavailable');return;}throw error;}
  assert.equal(realpathSync(alias),realpathSync(target));
  writeFileSync(join(target,'.relay-token'),'fixture-link-private-token');
  const guard=join(root,'guard.cjs');
  writeFileSync(guard,[
    "const fs=require('node:fs');for(const key of ['statSync','readFileSync']){const old=fs[key];",
    "fs[key]=function(file,...args){if(String(file).endsWith('.relay-token'))throw Error('unexpected secret access');return old.call(this,file,...args);};}",
    "require('node:module').syncBuiltinESMExports();globalThis.fetch=()=>{throw Error('unexpected network');};",
  ].join('\n'));
  const entry=fileURLToPath(new URL('../scripts/bridge.mjs',import.meta.url));
  const result=spawnSync(process.execPath,['-r',guard,entry,'--check-config'],{cwd:root,windowsHide:true,encoding:'utf8',timeout:4000,
    env:{...process.env,NODE_OPTIONS:'',BINDING:'alias-fixture',RELAY_TOKEN:'',RELAY_URL:'',WORKER_URL:'',ADAPTER:'file'}});
  assert.equal(result.status,1,result.stderr);
  assert.match(result.stderr,/BINDING.*real directory/);
  assert.doesNotMatch(result.stderr,/fixture-link-private-token|unexpected secret access|unexpected network/);
  assert.equal(existsSync(join(target,'.bridge.lock')),false);
  const inventoryRoot=join(root,'inventory-fixture'), linkedRoot=join(inventoryRoot,'bindings');
  const emptyTarget=join(root,'empty-linked-root');
  mkdirSync(inventoryRoot,{recursive:true});
  mkdirSync(emptyTarget,{recursive:true});
  symlinkSync(emptyTarget,linkedRoot,process.platform==='win32'?'junction':'dir');
  assert.equal(realpathSync(linkedRoot),emptyTarget);
  assert.throws(()=>summarizeBindings(inventoryRoot),/binding_directory_unavailable/);
  const rootCheck=spawnSync(process.execPath,['-r',guard,entry,'--check-config'],{
    cwd:inventoryRoot,windowsHide:true,encoding:'utf8',timeout:4000,
    env:{...process.env,NODE_OPTIONS:'',BINDING:'default',RELAY_TOKEN:'',RELAY_URL:'',WORKER_URL:'',ADAPTER:'file',MUSE_WECHAT_RELAY_DIR:inventoryRoot},
  });
  assert.equal(rootCheck.status,1,rootCheck.stderr);
  assert.match(rootCheck.stderr,/BINDING.*real directory/);
});

test('all Node runtime launchers refuse unsafe local credential file shapes before starting', t=>{
  const parent=realpathSync(tmpdir()),root=mkdtempSync(join(parent,'wechat-credential-shape-'));
  t.after(()=>{assert.equal(dirname(realpathSync(root)),parent);rmSync(root,{recursive:true,force:true,maxRetries:10,retryDelay:30});});
  const source=fileURLToPath(new URL('../',import.meta.url));
  for(const p of ['src','scripts','adapters','package.json']){
    cpSync(join(source,p),join(root,p),{recursive:true,filter:name=>!name.endsWith('worker.js')});
  }
  const binding='offline-credential-shape', stash=join(root,'bindings',binding), file=join(stash,'.relay-token');
  mkdirSync(stash,{recursive:true});
  const guard=join(root,'guard.cjs'), probe=join(root,'unexpected-operation');
  writeFileSync(guard,[
    "const fs=require('node:fs'); function report(msg){fs.writeFileSync(process.env.FIXTURE_TRACE,msg);throw Error(msg)}",
    "for(const f of ['readFileSync','openSync']){const real=fs[f];fs[f]=function(p,...args){if(String(p).endsWith('.relay-token'))report('unsafe credential file was opened');return real.call(this,p,...args);};}",
    "require('node:module').syncBuiltinESMExports();globalThis.fetch=()=>report('unexpected network');",
  ].join('\n'));
  const run=(...args)=>spawnSync(process.execPath,['-r',guard,...args],{cwd:root,windowsHide:true,encoding:'utf8',timeout:4000,
    env:{...process.env,NODE_OPTIONS:'',RELAY_TOKEN:'',RELAY_URL:'',WORKER_URL:'',WEBHOOK_SECRET:'',DEEPSEEK_API_KEY:'',
      BINDING:binding,ADAPTER:'file',PORT:args[0].endsWith('local-relay.mjs')?'0':'8787',MUSE_WECHAT_RELAY_DIR:root,RELAY_STATE_DIR:join(root,'state'),FIXTURE_TRACE:probe}});
  mkdirSync(file);
  for(const shape of ['directory','oversize']){
    if(shape==='oversize'){rmdirSync(file);writeFileSync(file,'x'.repeat(17000));}
    for(const relative of ['scripts/bridge.mjs','src/local-relay.mjs','adapters/mcp-server.mjs']){
      const out=run(join(root,relative));
      assert.equal(out.status,1,out.stderr);
      assert.match(out.stderr,/credential file could not be read safely/i);
      assert.doesNotMatch(out.stdout+out.stderr,/unsafe credential file was opened|unexpected network|\.relay-token.*wechat-credential/);
      assert.equal(existsSync(probe),false);
    }
  }
  assert.equal(existsSync(join(root,'state')),false);
  assert.equal(existsSync(join(stash,'.bridge.lock')),false);
});

test('named bindings never borrow default or legacy relay tokens across any executable entry',t=>{
  const parent=realpathSync(tmpdir());
  const root=mkdtempSync(join(parent,'wechat-binding-token-isolation-'));
  t.after(()=>{
    assert.equal(dirname(realpathSync(root)),parent);
    rmSync(root,{recursive:true,force:true,maxRetries:10,retryDelay:30});
  });
  const legacy=join(root,'legacy-fixture');
  mkdirSync(legacy);
  writeFileSync(join(root,'.relay-token'),'fixture-private-default-key');
  writeFileSync(join(legacy,'.relay-token'),'fixture-private-legacy-key');
  const guard=join(root,'isolation.cjs');
  writeFileSync(guard,[
    "const fs=require('node:fs'),net=require('node:net'),read=fs.readFileSync;",
    "fs.readFileSync=(p,...args)=>String(p).endsWith('.relay-token')?blocked():read(p,...args);",
    "function blocked(){throw Error('fixture token or network accessed');}",
    "net.Server.prototype.listen=blocked; globalThis.fetch=blocked;",
    "require('node:module').syncBuiltinESMExports();",
  ].join('\n'));
  const run=(path,args=[],binding='offline-team',token='')=>spawnSync(process.execPath,
    ['-r',guard,fileURLToPath(new URL('../'+path,import.meta.url)),...args],{cwd:root,windowsHide:true,encoding:'utf8',
    timeout:4000,env:{...process.env,NODE_OPTIONS:'',BINDING:binding,RELAY_TOKEN:token,ADAPTER:'file',
      RELAY_URL:'http://127.0.0.1:9',WORKER_URL:'',MUSE_WECHAT_RELAY_DIR:legacy,RELAY_STATE_DIR:'',
      PORT:'8787',FILE_REPLY_TIMEOUT_MS:'0',MERGE_WINDOW_MS:'0',POLL_MS:'100',MAX_REPLY_CHARS:'1800',
      MAX_SEND_RETRIES:'0',POLL_NIGHT_SLEEP_MS:'0'}
  });
  const attempts=[run('scripts/bridge.mjs',['--check-config']),run('scripts/bridge.mjs'),run('src/local-relay.mjs'),
    run('scripts/media-cli.mjs',['send','--to','offline-owner','--text','synthetic'])];
  assert.ok(attempts.every(r=>r.status===1 && /RELAY_TOKEN/.test(r.stderr) && !/fixture token or network accessed/.test(r.stderr)),
    JSON.stringify(attempts.map(({status,stdout,stderr})=>({status,stdout,stderr}))));
  assert.equal(existsSync(join(root,'bindings','offline-team')),false);
  const defaultCheck=run('scripts/bridge.mjs',['--check-config'],'default');
  assert.equal(defaultCheck.status,0,defaultCheck.stderr);
  assert.equal(JSON.parse(defaultCheck.stdout).relay_token,'file_present');
  const namedOverride=run('scripts/bridge.mjs',['--check-config'],'offline-team','fixture-private-explicit-key');
  assert.equal(namedOverride.status,0,namedOverride.stderr);
  assert.equal(JSON.parse(namedOverride.stdout).relay_token,'environment_present');
  assert.doesNotMatch(defaultCheck.stdout+namedOverride.stdout,/fixture-private-/);
});
