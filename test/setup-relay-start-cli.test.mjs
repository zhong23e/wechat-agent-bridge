import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { cpSync, existsSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { resolveBindingPaths } from '../src/bindings.mjs';

async function runWizard(t, response, { simulatedChild = '', maxTime = 4500 } = {}) {
  const parent = realpathSync(tmpdir());
  const dir = mkdtempSync(join(parent, 'wechat-wizard-start-'));
  const root = fileURLToPath(new URL('..', import.meta.url));
  for (const source of ['adapters', 'scripts', 'src', 'package.json']) {
    cpSync(join(root, source), join(dir, source), {
      recursive: true, filter: p => !p.endsWith('worker.js'),
    });
  }
  const flag = join(dir, 'observed-spawn.txt');
  const killed = join(dir, 'observed-owned-cleanup.txt');
  const location = resolveBindingPaths({repoDir:dir, binding:'offline-wizard'});
  const guard = join(dir, 'guard.cjs');
  writeFileSync(guard, [
    "const cp = require('node:child_process');",
    "const fs = require('node:fs');",
    "const owned = process.env.FIXTURE_CHILD;",
    "cp.spawn = () => {",
    "  fs.writeFileSync(process.env.FIXTURE_SPAWN, 'attempt');",
    "  if (!owned) throw new Error('fixture_spawn_blocked');",
    "  const fake = new (require('node:events').EventEmitter)();",
    "  fake.pid = 424242; fake.signalCode = null; fake.exitCode = null; fake.unref = () => {};",
    "  fake.kill = () => { fs.writeFileSync(process.env.FIXTURE_KILL, 'owned-only'); return true; };",
    "  return fake;",
    "};",
    "require('node:module').syncBuiltinESMExports();",
    "const realFetch = globalThis.fetch;",
    "globalThis.fetch = (url, options) => {",
    "  if (String(url) !== process.env.FIXTURE_HEALTH) throw new Error('offline fixture only permits its health URL');",
    "  if (!owned) return realFetch(url, options);",
    "  if (!fs.existsSync(process.env.FIXTURE_SPAWN)) return Promise.reject(new Error('fixture refuses', {cause:{code:'ECONNREFUSED'}}));",
    "  if (owned === 'ready') return Promise.resolve(Response.json({ok:true, logged_in:false}));",
    "  return new Promise((_resolve, reject) => {",
    "    const keepAlive = setTimeout(() => reject(new Error('too long')), 30000);",
    "    options?.signal?.addEventListener('abort', () => { clearTimeout(keepAlive); reject(new Error('aborted fixture')); }, {once:true});",
    "  });",
    "};",
  ].join('\n'));
  const server = createServer((_req, res) => response?.(res));
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const {port} = server.address();
  if (!response) await new Promise(resolve => server.close(resolve));
  const child = spawn(process.execPath, ['-r', guard, join(dir, 'scripts', 'setup.mjs'),
    'setup', '--port', String(port), '--binding', 'offline-wizard'],
    { cwd:dir, windowsHide:true,
      env:{ ...process.env, NODE_OPTIONS:'', HTTP_PROXY:'', HTTPS_PROXY:'', ALL_PROXY:'',
        NO_PROXY:'127.0.0.1', RELAY_TOKEN:'', DEEPSEEK_API_KEY:'',
        FIXTURE_SPAWN:flag, FIXTURE_KILL:killed, FIXTURE_CHILD:simulatedChild,
        FIXTURE_HEALTH:'http://127.0.0.1:' + port + '/health' },
    });
  let stderr = '';
  child.stdout.resume();
  child.stderr.setEncoding('utf8').on('data', s => { stderr += s; });
  const closed = once(child, 'close');
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    await closed.catch(() => {});
    if (server.listening) {
      server.closeAllConnections?.();
      await new Promise(resolve => server.close(resolve));
    }
    assert.equal(dirname(realpathSync(dir)), parent);
    rmSync(dir, {recursive:true, force:true});
  });
  const result = await Promise.race([closed, delay(maxTime, null, {ref:false})]);
  return { result, stderr, attempted: existsSync(flag), killed: existsSync(killed),
    pidFile: existsSync(join(location.runDir, 'local-relay.pid')) };

}

test('setup wizard does not try to launch another relay on an occupied unhealthy port', {timeout:8000}, async t => {
  const r = await runWizard(t, res => {
    res.writeHead(503, {'Content-Type':'application/json'});
    res.end('{"ok":false}');
  });
  assert.equal(r.result?.[0], 1);
  assert.equal(r.attempted, false, 'occupied port must not trigger another relay process');
  assert.match(r.stderr, /relay_http_503/);
});

test('setup wizard aborts a stalled initial health response without spawning a relay', {timeout:8000}, async t => {
  const r = await runWizard(t, res => {
    res.writeHead(200, {'Content-Type':'application/json'});
    res.write('{');
  });
  assert.equal(r.result?.[0], 1, 'wizard health probe must terminate instead of hanging');
  assert.equal(r.attempted, false);
  assert.match(r.stderr, /relay_timeout/);
});

test('setup wizard can still start a relay after the loopback port definitely refuses a connection', {timeout:8000}, async t => {
  const r = await runWizard(t, null);
  assert.equal(r.result?.[0], 1);
  assert.equal(r.attempted, true);
  assert.match(r.stderr, /fixture_spawn_blocked/);
});


test('failed startup of an owned relay times out, cleans up only that child, and writes no PID', {timeout:10000}, async t => {
  const r = await runWizard(t, null, {simulatedChild:'stall', maxTime:7500});
  assert.equal(r.attempted, true);
  assert.equal(r.result?.[0], 1, 'owned startup must terminate under an overall deadline');
  assert.equal(r.killed, true);
  assert.equal(r.pidFile, false);
  assert.match(r.stderr, /failed to become healthy/);
});

test('the wizard preserves its newly ready relay and records the PID before login', {timeout:9000}, async t => {
  const r = await runWizard(t, null, {simulatedChild:'ready'});
  assert.equal(r.result?.[0], 1, 'login is intentionally blocked by the fixture');
  assert.equal(r.attempted, true);
  assert.equal(r.killed, false);
  assert.equal(r.pidFile, true);
  assert.match(r.stderr, /offline fixture only permits/);
});
