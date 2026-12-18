import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { cpSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { pollLoginUntilConfirmed, waitForOwnerFirstMessage } from '../scripts/setup.mjs';

test('known owner verification does not treat a strangers-only inbox as success', async () => {
  let clock = 0;
  const result = await waitForOwnerFirstMessage({
    expectedOwnerId: 'offline-owner', timeoutMs: 3, intervalMs: 10,
    pollOnce: async () => ({ok:true}),
    readInbox: async () => ({messages:[{from_user_id:'offline-guest', context_token:'fixture-token'}]}),
    now: () => clock, sleep: async ms => { clock += ms; },
  });
  assert.deepEqual(result, {ok:false, reason:'timeout'});
  assert.equal(clock, 3, 'the last wait uses only its remaining budget');
});

test('a QR status that arrives after the deadline is not announced or accepted', async () => {
  let clock = 0;
  const states = [];
  const result = await pollLoginUntilConfirmed({
    qrcode: 'offline-qr', timeoutMs: 5, now: () => clock, onState: state => states.push(state),
    checkStatus: async () => {
      clock = 5;
      return {ok:true, logged_in:true, status:'confirmed'};
    },
  });
  assert.deepEqual(result, {ok:false, status:'timeout'});
  assert.deepEqual(states, []);
});

async function runLoginFixture(t, stallPath = '', qrState = '') {
  const parent = realpathSync(tmpdir());
  const dir = mkdtempSync(join(parent, 'wechat-owner-check-'));
  let child, server;
  t.after(async () => {
    if (child && child.exitCode === null && child.signalCode === null) {
      const closed = once(child, 'close');
      child.kill('SIGKILL');
      await closed;
    }
    if (server?.listening) {
      server.closeAllConnections?.();
      await new Promise(resolve => server.close(resolve));
    }
    assert.equal(dirname(realpathSync(dir)), parent);
    rmSync(dir, {recursive:true, force:true});
  });
  const root = fileURLToPath(new URL('..', import.meta.url));
  for (const source of ['adapters','scripts','src','package.json']) cpSync(join(root, source), join(dir, source),
    {recursive:true, filter: p => !p.endsWith('worker.js')});
  let polls = 0;
  const requestPaths = [], pollBodies = [], statusQueryKeys = [];
  server = createServer(async (req,res) => {
    const url = new URL(req.url, 'http://fixture.invalid');
    const {pathname: path} = url;
    if (path === '/login/status') statusQueryKeys.push([...url.searchParams.keys()]);
    requestPaths.push(path);
    if (path === stallPath) {
      res.setHeader('content-type','application/json');
      res.write('{"ok":'); // Headers arrive, but the relay never finishes its body.
      return;
    }
    let body;
    switch (path) {
      case '/health': body = {ok:true,logged_in:false}; break;
      case '/whoami': body = {ok:true,logged_in:false}; break;
      case '/login/qr': body = {ok:true,qrcode:'offline-qr'}; break;
      case '/login/status': body = qrState ? {ok:true,status:qrState,logged_in:false}
        : {ok:true,status:'confirmed',logged_in:true,ilink_user_id:'offline-owner'}; break;
      case '/poll': {
        polls++;
        let raw = '';
        for await (const chunk of req) raw += chunk;
        pollBodies.push(JSON.parse(raw));
        body = {ok:true};
        break;
      }
      case '/inbox': {
        const messages = [{from_user_id:'offline-guest',context_token:'fixture-guest-context'}];
        if (polls >= 2) messages.push({from_user_id:'offline-owner'});
        body = {ok:true,messages};
        break;
      }
      default: res.statusCode = 404; body = {ok:false};
    }
    res.setHeader('content-type','application/json');
    res.end(JSON.stringify(body));
  });
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  const {port} = server.address();
  const preload = join(dir, 'offline.cjs');
  writeFileSync(preload, [
    "const realFetch = globalThis.fetch;",
    "const originalTimeout = AbortSignal.timeout.bind(AbortSignal);",
    "if (process.env.FIXTURE_STALL) AbortSignal.timeout = ms => originalTimeout(ms === 300000 || ms === 120000 ? 650 : ms);",
    "globalThis.fetch = (url, options) => {",
    "  if (new URL(url).origin !== process.env.FIXTURE_ORIGIN) throw new Error('Unexpected external request');",
    "  return realFetch(url, options);",
    "};",
  ].join('\n'));
  child = spawn(process.execPath, ['-r',preload,join(dir,'scripts','setup.mjs'),'login','--binding','offline-login','--port',String(port)], {
    cwd:dir, windowsHide:true,
    env:{...process.env,NODE_OPTIONS:'',HTTP_PROXY:'',HTTPS_PROXY:'',ALL_PROXY:'',NO_PROXY:'127.0.0.1',
      RELAY_TOKEN:'',DEEPSEEK_API_KEY:'',FIXTURE_ORIGIN:'http://127.0.0.1:' + port,FIXTURE_STALL:stallPath || qrState},
  });
  let stdout = '', stderr = '', answered = false;
  child.stdout.setEncoding('utf8').on('data', s => {
    stdout += s;
    if (!answered && stdout.includes('现在等待首条微信消息')) {
      answered = true;
      child.stdin.write('y\n');
    }
  });
  child.stderr.setEncoding('utf8').on('data',s=>{ stderr += s; });
  const result = await Promise.race([once(child,'close'),delay(stallPath || qrState ? 2700 : 8000,null,{ref:false})]);
  return {result, stdout, stderr, polls, requestPaths, pollBodies, statusQueryKeys};
}

test('login CLI ignores a guest message and waits for the owner confirmed at QR sign-in', {timeout:11000}, async t => {
  const {result, stdout, stderr, polls, pollBodies} = await runLoginFixture(t);
  assert.equal(result?.[0], 0, stderr + stdout);
  assert.equal(polls, 2, 'the known owner, not the first guest, must satisfy the check');
  assert.deepEqual(pollBodies, Array.from({length:2}, () => ({peek:true,timeout_ms:1000})));
  assert.match(stdout,/owner_user_id=offline-owner，context_token=未捕获/);
  assert.doesNotMatch(stdout+stderr,/fixture-guest-context/);
});

test('login CLI times out when the relay stalls during the QR status response', {timeout:6500}, async t => {
  const {result, stdout, stderr, requestPaths} = await runLoginFixture(t, '/login/status');
  assert.equal(result?.[0], 1, stderr + stdout);
  assert.match(stderr+stdout,/扫码未完成（状态: timeout）/);
  assert.equal(requestPaths.filter(path => path === '/login/qr').length, 1, 'never reissue the QR automatically');
  assert.equal(requestPaths.filter(path => path === '/login/status').length, 1);
  assert.ok(!requestPaths.includes('/poll'));
});

test('login CLI does not hang when owner inbox JSON stalls after headers', {timeout:6500}, async t => {
  const {result, stdout, stderr, requestPaths} = await runLoginFixture(t, '/inbox');
  assert.equal(result?.[0], 0, stderr + stdout);
  assert.match(stdout,/等待超时，可稍后发消息再验证主动推送/);
  assert.doesNotMatch(stdout,/主人绑定已确认/);
  assert.equal(requestPaths.filter(path => path === '/inbox').length, 1);
});

for(const [state,nextStep] of [['binded_redirect',/已经绑定.*没有签发新登录凭证/],
  ['verify_code_blocked',/验证尝试已被限制.*稍后再试/],
  ['need_verifycode',/微信要求额外验证.*补填验证码/],
  ['confirmed_but_need_verifycode',/微信要求额外验证.*补填验证码/]]){
  test('login CLI gives a manual next step for '+state+' without retry or code collection', {timeout:5500},async t=>{
    const {result,stdout,stderr,requestPaths,statusQueryKeys}=await runLoginFixture(t,'',state);
    assert.equal(result?.[0],1,stdout+stderr);
    assert.match(stderr,nextStep);
    assert.match(stderr,new RegExp('状态: '+state));
    assert.equal(requestPaths.filter(path=>path==='/login/qr').length,1);
    assert.equal(requestPaths.filter(path=>path==='/login/status').length,1);
    assert.deepEqual(statusQueryKeys,[['qrcode']]);
    assert.ok(!requestPaths.includes('/poll'));
    assert.doesNotMatch(stdout+stderr,/状态: timeout|登录成功|主人绑定已确认/);
  });
}
