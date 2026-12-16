// local-relay.mjs — Node entry (the primary backend).
//
// Listens on 127.0.0.1:8787 (PORT env overrides the port; the host is
// fixed to loopback on purpose — this service holds a WeChat session).
// State lives in ./local-state/ (0700, files 0600, atomic writes).
// RELAY_TOKEN comes from the environment or a .relay-token file in the
// working directory / $MUSE_WECHAT_RELAY_DIR. It is never logged.
import { createServer } from 'node:http';
import { mkdirSync, readFileSync, writeFileSync, renameSync, chmodSync, existsSync, unlinkSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { createRelay } from './relay-core.mjs';

const PROJECT_DIR = process.env.MUSE_WECHAT_RELAY_DIR
  || join(homedir(), 'workspace', 'muse-wechat-relay');
const STATE_DIR = process.env.RELAY_STATE_DIR || join(process.cwd(), 'local-state');
const PORT = Number(process.env.PORT || 8787);

function loadToken() {
  if (process.env.RELAY_TOKEN) return process.env.RELAY_TOKEN.trim();
  for (const dir of [process.cwd(), PROJECT_DIR]) {
    const file = join(dir, '.relay-token');
    if (existsSync(file)) return readFileSync(file, 'utf8').trim();
  }
  return '';
}

const relayToken = loadToken();
if (!relayToken) {
  console.error('RELAY_TOKEN not set and no .relay-token file found; refusing to start');
  process.exit(1);
}

mkdirSync(STATE_DIR, { recursive: true, mode: 0o700 });
chmodSync(STATE_DIR, 0o700);

const fileFor = (key) => join(STATE_DIR, `${encodeURIComponent(key)}.json`);
const store = {
  async get(key) {
    try { return readFileSync(fileFor(key), 'utf8'); }
    catch (e) { if (e.code === 'ENOENT') return null; throw e; }
  },
  async put(key, value) {
    const tmp = `${fileFor(key)}.${process.pid}.tmp`;
    writeFileSync(tmp, value, { mode: 0o600 });
    renameSync(tmp, fileFor(key)); // atomic on the same filesystem
  },
  async delete(key) {
    try { unlinkSync(fileFor(key)); }
    catch (e) { if (e.code !== 'ENOENT') throw e; }
  },
};

const relay = createRelay({ store, relayToken });

const server = createServer(async (req, res) => {
  try {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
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
    res.writeHead(500, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: false, error: 'internal_error' }));
  }
});

server.listen(PORT, '127.0.0.1', () => {
  console.log(`local relay listening on http://127.0.0.1:${PORT} (state: ${STATE_DIR})`);
});

for (const sig of ['SIGTERM', 'SIGINT']) {
  process.on(sig, () => server.close(() => process.exit(0)));
}
