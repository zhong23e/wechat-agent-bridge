import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

const setup = fileURLToPath(new URL('../scripts/setup.mjs', import.meta.url));

async function healthCLI(t, sendResponse) {
  const urls = [];
  const relay = createServer((req, res) => {
    urls.push(req.url);
    sendResponse(res);
  });
  relay.listen(0, '127.0.0.1');
  await once(relay, 'listening');
  const relayUrl = 'http://127.0.0.1:' + relay.address().port;
  const begin = Date.now();
  const child = spawn(process.execPath, [setup, 'health', '--binding', 'offline-health-test'], {
    windowsHide: true,
    env: { ...process.env, RELAY_URL: relayUrl, RELAY_TOKEN: '', NODE_OPTIONS: '',
      HTTP_PROXY: '', HTTPS_PROXY: '', ALL_PROXY: '', NO_PROXY: '127.0.0.1',
    },
  });
  let stdout = '', stderr = '';
  child.stdout.setEncoding('utf8').on('data', s => { stdout += s; });
  child.stderr.setEncoding('utf8').on('data', s => { stderr += s; });
  const closed = once(child, 'close');
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    await closed.catch(() => {});
    relay.closeAllConnections?.();
    await new Promise(resolve => relay.close(resolve));
  });
  const exit = await Promise.race([closed, delay(4500, null, {ref:false})]);
  assert.notEqual(exit, null, 'health CLI must not hang waiting for a response body');
  assert.deepEqual(urls, ['/health']);
  return { exit: exit[0], elapsed: Date.now() - begin, data: JSON.parse(stdout), stderr };
}

test('health CLI returns a bounded timeout even after receiving incomplete headers and JSON', {timeout:8000}, async t => {
  const result = await healthCLI(t, res => {
    res.writeHead(200, {'Content-Type':'application/json'});
    res.write('{"ok":true,');
  });
  assert.equal(result.exit, 1);
  assert.equal(result.data.relay_up, false);
  assert.equal(result.data.relay_error, 'relay_timeout');
  assert.equal(result.data.health, null);
  assert.ok(result.elapsed < 4200);
});

test('health CLI keeps relay reachability and login separate and reports non-200 safely', async t => {
  for (const [status, loggedIn, exit, up, expectedError] of [
    [200, true, 0, true, null], [200, false, 1, true, null], [503, false, 1, false, 'relay_http_503'],
  ]) {
    await t.test(String(status) + '/' + loggedIn, async row => {
      const result = await healthCLI(row, res => {
        res.writeHead(status, {'Content-Type':'application/json'});
        res.end(JSON.stringify(status === 200 ? {ok:true, logged_in:loggedIn}
          : {ok:false, raw_error:'fixture-untrusted-error-details'}));
      });
      assert.equal(result.exit, exit);
      assert.equal(result.data.relay_up, up);
      assert.equal(result.data.relay_error, expectedError);
      assert.equal(result.data.health?.logged_in ?? null, up ? loggedIn : null);
      assert.doesNotMatch(JSON.stringify(result.data) + result.stderr, /fixture-untrusted-error-details/);
    });
  }
});
