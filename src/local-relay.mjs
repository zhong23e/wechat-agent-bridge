// local-relay.mjs — Node entry (the primary backend).
//
// Listens on 127.0.0.1:8787 (PORT env overrides the port; the host is
// fixed to loopback on purpose — this service holds a WeChat session).
// Supports multi-binding isolation via BINDING=<name> (default "default"):
//   - bindings/<name>/state/ (0700, files 0600, atomic writes)
//   - legacy ./local-state/ honored automatically for "default"
// RELAY_TOKEN comes from the environment or the binding's .relay-token file.
// It is never logged.
import { webcrypto } from 'node:crypto';
import { createServer } from 'node:http';
import { mkdirSync, readFileSync, unlinkSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { createRelay } from './relay-core.mjs';
import { localRelayBuildFingerprint } from './relay-build.mjs';
import { relayTokenCandidates, resolveBindingPaths } from './bindings.mjs';
import { installedPackageVersion, readLocalCredentialFile, readNonSecretEnvFile, safeChmod, writeFileAtomic } from './fs-utils.mjs';

const BINDING = process.env.BINDING || 'default';
const PROJECT_DIR = process.env.MUSE_WECHAT_RELAY_DIR
  || join(homedir(), 'workspace', 'muse-wechat-relay');
const bindingPaths = resolveBindingPaths({ repoDir: process.cwd(), binding: BINDING });
const bindingCfg = readNonSecretEnvFile(bindingPaths.envFile);
const STATE_DIR = process.env.RELAY_STATE_DIR || bindingPaths.stateDir;
const configuredPort = process.env.PORT || bindingCfg.PORT || String(bindingPaths.defaultPort);
const PORT = Number(configuredPort);
if (!/^\d{1,5}$/.test(configuredPort) || !Number.isInteger(PORT) || PORT < 0 || PORT > 65535) {
  console.error('Invalid local relay PORT: use a decimal number between 0 and 65535.');
  process.exit(1);
}
const MAX_BODY_BYTES = 2 * 1024 * 1024; // 2 MiB guard (media uploads go directly to CDN)

function loadToken() {
  if (process.env.RELAY_TOKEN) return process.env.RELAY_TOKEN.trim();
  const candidates = relayTokenCandidates(bindingPaths, process.cwd(), PROJECT_DIR);
  return readLocalCredentialFile(candidates);
}

let relayToken;
try { relayToken = loadToken(); }
catch {
  console.error('Local relay credential file could not be read safely.');
  process.exit(1);
}
if (!relayToken) {
  console.error(`RELAY_TOKEN not set and no .relay-token file found for binding=${bindingPaths.name}; refusing to start`);
  process.exit(1);
}

mkdirSync(STATE_DIR, { recursive: true, mode: 0o700 });
safeChmod(STATE_DIR, 0o700);

const fileFor = (key) => join(STATE_DIR, `${encodeURIComponent(key)}.json`);
const store = {
  async get(key) {
    try { return readFileSync(fileFor(key), 'utf8'); }
    catch (e) { if (e.code === 'ENOENT') return null; throw e; }
  },
  async put(key, value) {
    writeFileAtomic(fileFor(key), value, { mode: 0o600, dirMode: 0o700 });
  },
  async delete(key) {
    try { unlinkSync(fileFor(key)); }
    catch (e) { if (e.code !== 'ENOENT') throw e; }
  },
};

const relay = createRelay({ store, relayToken, cryptoImpl: webcrypto,
  buildFingerprint: localRelayBuildFingerprint(), runtimeVersion: installedPackageVersion() });

const server = createServer(async (req, res) => {
  try {
    const chunks = [];
    let total = 0;
    for await (const chunk of req) {
      total += chunk.length;
      if (total > MAX_BODY_BYTES) {
        res.writeHead(413, { 'content-type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ ok: false, error: 'payload_too_large' }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    }
    const body = Buffer.concat(chunks);
    const request = new Request(`http://127.0.0.1:${PORT}${req.url}`, {
      method: req.method,
      headers: req.headers,
      body: ['GET', 'HEAD'].includes(req.method) || body.length === 0 ? undefined : body,
    });
    const response = await relay.handle(request);
    res.writeHead(response.status, Object.fromEntries(response.headers));
    res.end(Buffer.from(await response.arrayBuffer()));
  } catch {
    if (!res.headersSent) {
      res.writeHead(500, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: 'internal_error' }));
    }
  }
});

server.once('error', error => {
  console.error(error.code === 'EADDRINUSE'
    ? 'Local relay port is already in use. Check the existing relay or choose a different port.'
    : 'Local relay could not listen on its configured loopback port.');
  process.exitCode = 1;
});

server.listen(PORT, '127.0.0.1', () => {
  console.log(`local relay [binding=${bindingPaths.name}] listening on http://127.0.0.1:${server.address().port} (state: ${STATE_DIR})`);
});

for (const sig of ['SIGTERM', 'SIGINT']) {
  process.on(sig, () => server.close(() => process.exit(0)));
}
