#!/usr/bin/env node
// media-cli.mjs — CLI helper to send image/file/video through the relay
// using AES-128-ECB encryption + CDN upload + /send or /push.
//
// Usage:
//   node scripts/media-cli.mjs send --image ./pic.png [--to <uid>] [--context-token <tok> | --push] [--text "caption"]
//   node scripts/media-cli.mjs send --file ./report.pdf --push
//   node scripts/media-cli.mjs send --video ./clip.mp4 --push
//
// Voice sending is explicitly forbidden and rejected.
import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, join } from 'node:path';
import { resolveBindingPaths } from '../src/bindings.mjs';
import { hasConfirmedMessageId, readNonSecretEnvFile } from '../src/fs-utils.mjs';
import { uploadMedia } from '../src/media.mjs';

function loadRelayToken(candidates) {
  if (process.env.RELAY_TOKEN) return process.env.RELAY_TOKEN.trim();
  for (const file of candidates) {
    if (file && existsSync(file)) return readFileSync(file, 'utf8').trim();
  }
  return '';
}

function parseArgs(argv) {
  const args = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const cur = argv[i];
    if (cur.startsWith('--')) {
      const key = cur.slice(2);
      const next = argv[i + 1];
      if (!next || next.startsWith('--')) {
        args[key] = true;
      } else {
        args[key] = next;
        i++;
      }
    } else {
      args._.push(cur);
    }
  }
  return args;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const cmd = args._[0] || 'help';
  if (cmd !== 'send') {
    console.log([
      'Usage:',
      '  node scripts/media-cli.mjs send --image <path> [--binding <name>] [--to <uid>] [--context-token <tok> | --push] [--text "..."]',
      '  node scripts/media-cli.mjs send --file <path>  [--name <filename>] [--binding <name>] [--to <uid>] [--push]',
      '  node scripts/media-cli.mjs send --video <path> [--play-length <ms>] [--binding <name>] [--to <uid>] [--push]',
      '',
      'Note: voice sending is intentionally unsupported.',
    ].join('\n'));
    process.exit(cmd === 'help' ? 0 : 1);
  }

  if (args.voice) {
    console.error('Error: voice_not_supported (iLink silently drops outbound voice messages).');
    process.exit(1);
  }

  const binding = args.binding || process.env.BINDING || 'default';
  const paths = resolveBindingPaths({ repoDir: process.cwd(), binding });
  const fileCfg = readNonSecretEnvFile(paths.envFile);
  const PROJECT_DIR = process.env.MUSE_WECHAT_RELAY_DIR
    || join(homedir(), 'workspace', 'muse-wechat-relay');
  const PORT = args.port || process.env.PORT || fileCfg.PORT || paths.defaultPort;
  const RELAY_URL = (process.env.RELAY_URL || process.env.WORKER_URL || fileCfg.RELAY_URL || `http://127.0.0.1:${PORT}`)
    .replace(/\/+$/, '');
  const RELAY_TOKEN = loadRelayToken([
    paths.tokenFile,
    join(process.cwd(), '.relay-token'),
    join(PROJECT_DIR, '.relay-token'),
  ]);
  if (!RELAY_TOKEN) {
    console.error(`Error: RELAY_TOKEN env or .relay-token file not found (binding=${paths.name}).`);
    process.exit(1);
  }

  async function relayCall(path, method = 'GET', body) {
    const res = await fetch(`${RELAY_URL}${path}`, {
      method,
      headers: {
        authorization: `Bearer ${RELAY_TOKEN}`,
        'content-type': 'application/json',
      },
      body: method === 'POST' ? JSON.stringify(body ?? {}) : undefined,
    });
    const data = await res.json().catch(() => null);
    return { status: res.status, data };
  }

  let toUserId = args.to || '';
  if (!toUserId) {
    const who = await relayCall('/whoami');
    toUserId = who.data?.owner_user_id || '';
  }
  if (!toUserId) {
    console.error('Error: missing --to <user_id> and no logged-in owner_user_id found.');
    process.exit(1);
  }

  const requestUploadUrl = async (payload) => {
    const res = await relayCall('/media/upload_url', 'POST', payload);
    if (!res.data?.ok) {
      throw new Error(`upload_url failed (${res.status}): ${res.data?.error || 'unknown'}`);
    }
    return res.data;
  };

  const items = [];
  if (args.image) {
    const up = await uploadMedia({ kind: 'image', filePath: args.image, toUserId, requestUploadUrl });
    items.push(up.item);
  }
  if (args.file) {
    const up = await uploadMedia({
      kind: 'file',
      filePath: args.file,
      fileName: args.name || basename(args.file),
      toUserId,
      requestUploadUrl,
    });
    items.push(up.item);
  }
  if (args.video) {
    const up = await uploadMedia({
      kind: 'video',
      filePath: args.video,
      playLength: args['play-length'] ? Number(args['play-length']) : undefined,
      toUserId,
      requestUploadUrl,
    });
    items.push(up.item);
  }

  if (!items.length && !args.text) {
    console.error('Error: specify at least one of --image, --file, --video, or --text.');
    process.exit(1);
  }

  const endpoint = args.push ? '/push' : '/send';
  const payload = {
    to_user_id: toUserId,
    text: args.text || undefined,
    items: items.length ? items : undefined,
    ...(args.push ? {} : { context_token: args['context-token'] || '' }),
  };

  const res = await relayCall(endpoint, 'POST', payload);
  if (!hasConfirmedMessageId(res.data)) {
    const err = res.data?.error || (res.data?.ok ? 'send_not_confirmed' : 'unknown');
    console.error(`Error: ${endpoint} failed (${res.status}): ${err}`);
    process.exit(1);
  }
  console.log(JSON.stringify({ ok: true, endpoint, binding: paths.name, message_id: res.data.message_id, client_id: res.data.client_id }));
}

main().catch((e) => {
  console.error(`Error: ${e.message}`);
  process.exit(1);
});
