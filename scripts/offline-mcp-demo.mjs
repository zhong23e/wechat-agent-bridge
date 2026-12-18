// A minimal synthetic client for the real MCP stdio entry. It uses the demo loopback relay only.
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { cpSync, readFileSync, realpathSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { hasConfirmedMessageId } from '../src/delivery-receipt.mjs';

export async function runOfflineMcpDemo({ root, origin, preload, env, firstText, secondText, replyText, attachmentBytes }) {
  const poll = await fetch(origin + '/poll', { method: 'POST', redirect: 'error', signal: AbortSignal.timeout(2500),
    headers: { authorization: 'Bearer ' + env.RELAY_TOKEN, 'content-type': 'application/json' }, body: '{}' });
  if (!poll.ok || (await poll.json()).received !== 3) throw new Error('offline MCP could not seed the local relay inbox');
  const repo = fileURLToPath(new URL('..', import.meta.url));
  const clientRepo = join(root, 'fixture-mcp-install');
  for (const part of ['src', 'adapters', 'scripts']) {
    cpSync(join(repo, part), join(clientRepo, part), { recursive: true, filter: path => !path.endsWith('worker.js') });
  }
  const entry = join(clientRepo, 'adapters', 'mcp-server.mjs');
  const client = spawn(process.execPath, ['-r', preload, entry], { cwd: root, env, windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'] });
  const closed = once(client, 'close').then(() => true, () => true);
  client.stdin.on('error', () => {});
  const reader = createInterface({ input: client.stdout, crlfDelay: Infinity });
  const lines = reader[Symbol.asyncIterator]();
  let sequence = 0;
  function write(method, params, id) {
    client.stdin.write(JSON.stringify({ jsonrpc: '2.0', method, params, id }) + '\n');
  }
  async function call(method, params) {
    const id = ++sequence;
    write(method, params, id);
    const line = await Promise.race([lines.next(), delay(1800, null, { ref: false })]);
    if (!line || line.done) throw new Error('offline MCP response did not arrive');
    const response = JSON.parse(line.value);
    if (response.id !== id || !response.result || response.result.isError) throw new Error('offline MCP request was not confirmed');
    return response.result;
  }
  async function tool(name, args = {}) {
    const result = await call('tools/call', { name, arguments: args });
    return JSON.parse(result.content[0].text);
  }
  try {
    const initialized = await call('initialize', { protocolVersion: '2024-11-05', capabilities: {},
      clientInfo: { name: 'offline-mcp-demo', version: '1.0.0' } });
    if (initialized.serverInfo?.name !== 'wechat-agent-bridge-mcp') throw new Error('offline MCP verified the wrong server');
    write('notifications/initialized', {});
    const read = 'wechat_read_retained_inbox';
    const options = { projection: 'redacted', scope: 'owner-private' };
    const queued = await tool('wechat_inbox_status');
    const privateQueued = await tool('wechat_inbox_status', { scope: options.scope });
    const first = await tool(read, options);
    const repeated = await tool(read, options);
    const [selected, untouched] = first.entries ?? [];
    if (queued.total_pending !== 3 || privateQueued.total_pending !== 2 || privateQueued.scope !== options.scope
        || !first.retained || first.scope !== options.scope || first.projection !== 'redacted'
        || first.entries?.length !== 2 || repeated.entries?.length !== 2
        || /context_token|full_url|aes_key|from_user_id/.test(JSON.stringify(first))
        || selected?.message?.text !== firstText || untouched?.message?.text !== secondText
        || repeated.entries[0].id !== selected.id || repeated.entries[1].id !== untouched.id) {
      throw new Error('offline MCP did not retain the same two receipts');
    }
    const selection = { binding: first.binding, id: selected.id };
    const media = selected.message.media.find(item => item.kind === 'file');
    if (!media) throw new Error('offline MCP did not see a selectable attachment');
    const received = await tool('wechat_download_attachment', { ...selection, index: media.index });
    const mediaRoot = realpathSync(join(clientRepo, 'bindings', env.BINDING, 'media'));
    if (dirname(realpathSync(received.path)) !== mediaRoot || !readFileSync(received.path).equals(attachmentBytes)) {
      throw new Error('offline MCP attachment bytes or local folder did not match');
    }
    const preview = await tool('wechat_preview_media', { kind: 'file', file_path: received.path });
    if (preview.ok !== true || preview.preview_only !== true || preview.kind !== 'file' || preview.bytes !== attachmentBytes.length
        || Object.keys(preview).some(key => !['ok','preview_only','kind','bytes'].includes(key))) {
      throw new Error('offline MCP media preview had unexpected or nonlocal metadata');
    }
    const before = await tool('wechat_retained_reply_status', selection);
    if (before.state !== 'not_submitted') throw new Error('offline MCP unexpectedly already submitted a reply');
    const sent = await tool('wechat_reply_retained_text', { ...selection, text: replyText });
    const repeatedReply = await tool('wechat_reply_retained_text', { ...selection, text: replyText });
    const status = await tool('wechat_retained_reply_status', selection);
    if (!hasConfirmedMessageId(sent) || repeatedReply.previously_confirmed !== true || status.state !== 'confirmed'
        || sent.message_id !== repeatedReply.message_id || sent.message_id !== status.message_id) {
      throw new Error('offline MCP did not reuse the same confirmed reply');
    }
    const ack = await tool('wechat_ack_inbox', { binding: first.binding, ids: [selected.id] });
    const remaining = await tool(read, options);
    const totalAfter = await tool('wechat_inbox_status');
    if (totalAfter.total_pending !== 2 || ack.acknowledged !== 1 || remaining.entries?.length !== 1 || remaining.entries[0].id !== untouched.id) {
      throw new Error('offline MCP did not preserve the untouched receipt');
    }
    return { protocol: initialized.protocolVersion, acknowledged_receipts: ack.acknowledged, retained_remaining: remaining.entries.length,
      downloaded_bytes: received.size, previewed_attachment_bytes: preview.bytes, reply_status: status.state, previous_reply_reused: repeatedReply.previously_confirmed,
      owner_private_verified: true, all_retained_remaining: totalAfter.total_pending };
  } finally {
    client.stdin.end();
    reader.close();
    if (!(await Promise.race([closed, delay(700, false, { ref: false })]))) {
      if (client.exitCode === null && client.signalCode === null) client.kill('SIGKILL');
      await closed;
    }
  }
}
