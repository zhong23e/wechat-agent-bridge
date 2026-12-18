// Runs two actual bridge CLIs and in-memory relays. No external account, network, or model.
import { spawn } from 'node:child_process';
import { webcrypto } from 'node:crypto';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { createRelay } from '../src/relay-core.mjs';
import { writeFileAtomic } from '../src/fs-utils.mjs';

const messageId = 41;
const owner = 'offline-demo-owner';
const entry = fileURLToPath(new URL('./bridge.mjs', import.meta.url));
const fileBase = messageId + '-' + owner;
function readJson(path) {
  try { return JSON.parse(readFileSync(path, 'utf8')); } catch { return null; }
}

export async function runOfflineMultiBindingDemo() {
  const parent = realpathSync(tmpdir());
  const root = mkdtempSync(join(parent, 'wechat-offline-multi-binding-'));
  const preload = join(root, 'loopback-only.cjs');
  const sets = ['offline-left', 'offline-right'].map(name => ({ name, incoming: [], replies: [],
    dir: join(root, 'bindings', name), prompt: 'Synthetic inbound for ' + name, reply: 'Synthetic reply for ' + name,
    context: 'synthetic-context-' + name, bot: 'synthetic-bot-' + name, token: 'synthetic-relay-' + name }));
  async function start(s) {
    const store = new Map([['session', JSON.stringify({ bot_token: 'offline-demo-session-' + s.name,
      ilink_user_id: owner, ilink_bot_id: s.bot })]]);
    let cursor = 0;
    const relay = createRelay({ relayToken: s.token, cryptoImpl: webcrypto,
      store: { get: async key => store.get(key) ?? null, put: async (key, value) => store.set(key, value),
        delete: async key => store.delete(key) },
      async fetchImpl(url, options) {
        const p = new URL(url).pathname;
        if (p === '/ilink/bot/getupdates') {
          return Response.json({ ret: 0, get_updates_buf: String(++cursor), msgs: s.incoming.splice(0) });
        }
        if (p !== '/ilink/bot/sendmessage') throw new Error('unexpected offline upstream request');
        const msg = JSON.parse(options.body).msg;
        const text = msg?.item_list?.[0]?.text_item?.text;
        s.replies.push(text);
        if (msg?.to_user_id !== owner || msg?.context_token !== s.context || text !== s.reply || s.replies.length !== 1) {
          s.mismatched = true;
          throw new Error('offline binding did not keep its own reply');
        }
        return Response.json({ ret: 0, message_id: 9000 + s.replies.length });
      },
    });
    s.server = createServer(async (req, res) => {
      try {
        const chunks = [];
        for await (const chunk of req) chunks.push(chunk);
        const reply = await relay.handle(new Request('http://offline-relay' + req.url, { method: req.method, headers: req.headers,
          ...(chunks.length ? { body: Buffer.concat(chunks) } : {}) }));
        res.writeHead(reply.status, Object.fromEntries(reply.headers));
        res.end(Buffer.from(await reply.arrayBuffer()));
      } catch { res.writeHead(500); res.end(); }
    });
    s.server.listen(0, '127.0.0.1');
    await once(s.server, 'listening');
    const env = { HOME: root, USERPROFILE: root, TEMP: root, TMP: root, TMPDIR: root, MUSE_WECHAT_RELAY_DIR: root,
      BINDING: s.name, ADAPTER: 'file', RELAY_TOKEN: s.token, RELAY_URL: 'http://127.0.0.1:' + s.server.address().port,
      ALLOWED_USER_IDS: owner, MERGE_WINDOW_MS: '40', POLL_MS: '40', FILE_REPLY_TIMEOUT_MS: '200',
      DOWNLOAD_MEDIA: '0', PRE_SEND_RECHECK: '0', ENABLE_TYPING: '0' };
    for (const k of ['PATH', 'Path', 'SystemRoot', 'SYSTEMROOT', 'WINDIR']) if (process.env[k] !== undefined) env[k] = process.env[k];
    s.child = spawn(process.execPath, ['-r', preload, entry], { cwd: root, env, windowsHide: true, stdio: 'ignore' });
    s.closed = once(s.child, 'close').then(() => true, () => true);
  }
  try {
    writeFileSync(preload, [
      'const realFetch=globalThis.fetch;',
      'globalThis.fetch=(url,options)=>{',
      '  if(new URL(url).origin!==process.env.RELAY_URL) throw Error("offline demo forbids external requests");',
      '  return realFetch(url,{...options,redirect:"error"});',
      '};',
    ].join('\n'));
    for (const s of sets) await start(s);
    const until = Date.now() + 6500;
    async function waitFor(label, ready) {
      while (Date.now() < until && sets.every(s => s.child.exitCode == null && s.child.signalCode == null && !s.mismatched)) {
        if (ready()) return;
        await delay(25);
      }
      throw new Error('offline multi-binding demo could not verify ' + label);
    }
    const inbox = s => join(s.dir, 'file-bridge', 'inbox', fileBase + '.json');
    const journal = s => join(s.dir, '.run', 'file-delivery', 'index.json');
    for (const s of sets) s.incoming.push({ message_id: messageId, message_type: 1, from_user_id: owner, to_user_id: s.bot,
      session_id: 'synthetic-shared-session', context_token: s.context, create_time_ms: Date.now(),
      item_list: [{ type: 1, text_item: { text: s.prompt } }] });
    await waitFor('two isolated inboxes with the same input ID', () => sets.every(s => {
      const m = readJson(inbox(s));
      return m?.message_id === messageId && m.from_user_id === owner && m.text === s.prompt && m.context_token === s.context;
    }));
    for (const [index, s] of sets.entries()) {
      writeFileAtomic(join(s.dir, 'file-bridge', 'outbox', fileBase + '.reply.json'), JSON.stringify({ text: s.reply }));
      await waitFor('upstream confirmation and a durable receipt', () => s.replies.length === 1
        && readJson(journal(s))?.some(record => record.state === 'confirmed'));
      if (sets.slice(index + 1).some(other => other.replies.length)) throw new Error('reply escaped its offline binding');
    }
    return { offline: true, binding_count: sets.length, matching_input_id: true, isolated_inboxes: sets.length,
      confirmed_replies: sets.map(s => s.replies.length) };
  } finally {
    await Promise.all(sets.map(async s => {
      if (s.child && s.child.exitCode === null && s.child.signalCode === null) s.child.kill();
      if (s.closed && !(await Promise.race([s.closed, delay(900, false, { ref: false })]))) {
        if (s.child.exitCode === null && s.child.signalCode === null) s.child.kill('SIGKILL');
        await s.closed;
      }
      if (s.server?.listening) {
        s.server.closeAllConnections?.();
        await new Promise(resolve => s.server.close(resolve));
      }
    }));
    if (dirname(realpathSync(root)) === parent) rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 30 });
  }
}
