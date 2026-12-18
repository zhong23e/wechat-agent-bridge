import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolveBindingPaths } from '../src/bindings.mjs';

function fixture(t, overrideRootIdentity = false) {
  const parent = realpathSync(tmpdir());
  const root = mkdtempSync(join(parent, 'wechat-prune-cli-'));
  t.after(() => {
    assert.equal(dirname(realpathSync(root)), parent);
    rmSync(root, {recursive:true, force:true});
  });
  const repo = fileURLToPath(new URL('..', import.meta.url));
  for (const dir of ['src','adapters','scripts']) {
    cpSync(join(repo,dir),join(root,dir),{recursive:true,filter:p=>!p.endsWith('worker.js')});
  }
  const binding = resolveBindingPaths({repoDir:root,binding:'media-fixture'});
  const other = resolveBindingPaths({repoDir:root,binding:'other-fixture'});
  const guard = join(root,'offline.cjs');
  writeFileSync(guard,[
    "globalThis.fetch = () => { throw new Error('unexpected network'); };",
    "const fs=require('node:fs'), lstat=fs.lstatSync; let inspections=0;",
    "fs.lstatSync=(p,...args)=>{const s=lstat(p,...args); if(s&&process.env.FIXTURE_PRUNE_ROOT && String(p)===process.env.FIXTURE_PRUNE_ROOT && ++inspections>1)return Object.assign(Object.create(s),{ino:typeof s.ino==='bigint'?s.ino+1n:(s.ino===0?1:0)}); return s;};",
    "require('node:module').syncBuiltinESMExports();",
  ].join('\n'));
  function media(dir, name, bytes, ageDays) {
    mkdirSync(dir,{recursive:true});
    const path = join(dir,name);
    const time = new Date(Date.now()-ageDays*86400000);
    writeFileSync(path,Buffer.alloc(bytes,7));
    utimesSync(path,time,time);
    return path;
  }
  const old = media(binding.mediaDir,'fixture-private-old',4,8);
  const recent = media(binding.mediaDir,'fixture-private-recent',8,3);
  const newest = media(binding.mediaDir,'fixture-private-newest',5,1);
  const untouched = media(other.mediaDir,'fixture-private-other',16,8);
  const run = (...args) => spawnSync(process.execPath,['-r',guard,join(root,'scripts','setup.mjs'),
    'prune-media','--binding','media-fixture',...args],{cwd:root,encoding:'utf8',windowsHide:true,
    timeout:8000,env:{...process.env,NODE_OPTIONS:'',RELAY_TOKEN:'',DEEPSEEK_API_KEY:'',
      FIXTURE_PRUNE_ROOT:overrideRootIdentity?binding.mediaDir:''}});
  return { root, old, recent, newest, untouched, run };
}

test('prune-media CLI previews the exact age-and-size selection without touching files', t => {
  const {old,recent,newest,untouched,run} = fixture(t);
  const options = ['--days','7','--max-mb','0.000010'];
  for (const flag of ['--dry-run','--dry']) {
    const preview = run(...options,flag);
    assert.equal(preview.status,0,preview.stderr);
    assert.equal(existsSync(old),true,'a preview may not remove old attachments');
    assert.equal(existsSync(recent),true,'a preview may not remove attachments selected by size');
    const { binding, dry_run, would_remove, would_free_bytes, remaining, remainingBytes } = JSON.parse(preview.stdout);
    assert.deepEqual({binding,dry_run,would_remove,would_free_bytes,remaining,remainingBytes},
      {binding:'media-fixture',dry_run:true,would_remove:2,would_free_bytes:12,remaining:1,remainingBytes:5});
    assert.doesNotMatch(preview.stdout+preview.stderr,/fixture-private-/);
  }
  const actual = run(...options);
  assert.equal(actual.status,0,actual.stderr);
  const {removed,freedBytes,remaining,remainingBytes} = JSON.parse(actual.stdout);
  assert.deepEqual({removed,freedBytes,remaining,remainingBytes},{removed:2,freedBytes:12,remaining:1,remainingBytes:5});
  assert.equal(existsSync(old),false);
  assert.equal(existsSync(recent),false);
  assert.deepEqual(readFileSync(newest),Buffer.alloc(5,7));
  assert.deepEqual(readFileSync(untouched),Buffer.alloc(16,7));
});

test('prune-media CLI refuses linked media roots without touching another cache', t => {
  const {root,old,untouched,run}=fixture(t);
  const bindingMedia=dirname(old), otherMedia=dirname(untouched);
  assert.equal(realpathSync(bindingMedia),bindingMedia);
  assert.equal(realpathSync(otherMedia),otherMedia);
  assert.equal(dirname(dirname(dirname(bindingMedia))),root);
  assert.equal(dirname(dirname(dirname(otherMedia))),root);
  const parked=join(dirname(bindingMedia),'verified-fixture-media');
  renameSync(bindingMedia,parked);
  symlinkSync(otherMedia,bindingMedia,process.platform==='win32'?'junction':'dir');
  assert.equal(realpathSync(bindingMedia),otherMedia);
  const preview=run('--days','7','--dry-run');
  assert.equal(preview.status,1,preview.stdout+preview.stderr);
  assert.match(preview.stderr,/prune-media.*media directory/);
  const actual=run('--days','7');
  assert.equal(actual.status,1,actual.stdout+actual.stderr);
  assert.match(actual.stderr,/prune-media.*media directory/);
  assert.deepEqual(readFileSync(untouched),Buffer.alloc(16,7));
});

test('prune-media aborts before the first deletion when local media root identity changes', t=>{
  const f=fixture(t,true);
  const r=f.run('--days','7');
  assert.equal(r.status,1,r.stdout+r.stderr);
  assert.match(r.stderr,/prune-media stopped because the media directory changed/);
  assert.deepEqual(readFileSync(f.old),Buffer.alloc(4,7));
  assert.deepEqual(readFileSync(f.untouched),Buffer.alloc(16,7));
});

test('prune-media CLI rejects invalid switches and limits without deleting anything', async t => {
  for (const args of [
    ['--dryrun'], ['--days'], ['--days','-1'], ['--days','NaN'], ['--max-mb','Infinity'],
    ['--binding'], ['--dry-run','false'], ['unexpected-argument'],
  ]) await t.test(args.join(' '), ctx => {
    const {old,recent,newest,untouched,run} = fixture(ctx);
    const result = run(...args);
    assert.equal(result.status,1,'invalid options should not run cleanup: '+result.stdout+result.stderr);
    assert.match(result.stderr,/prune-media/);
    for (const path of [old,recent,newest,untouched]) assert.equal(existsSync(path),true);
  });
});
