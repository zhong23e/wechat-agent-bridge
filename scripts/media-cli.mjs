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
import { homedir } from 'node:os';
import { basename, join } from 'node:path';
import { relayTokenCandidates, resolveBindingPaths } from '../src/bindings.mjs';
import { hasConfirmedHttpMessageId, readLocalCredentialFile, readNonSecretEnvFile } from '../src/fs-utils.mjs';
import { previewLocalMedia, uploadMedia } from '../src/media.mjs';
import { relaySendFailureReason, requireRelayUploadTicket } from '../src/delivery-receipt.mjs';
import { requireRelayOwner } from '../src/relay-identity.mjs';
import { readRelayResponseJson } from '../src/http-body.mjs';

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

const SEND_VALUES = ['to', 'binding', 'context-token', 'text', 'name', 'play-length', 'port', 'image', 'file', 'video'];
const SEND_FLAGS = ['push', 'dry-run'];
const mediaKinds = ['image', 'file', 'video'];
const validBindingProof = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const notSubmitted = new Set(['binding_scope_changed', 'no_context_token', 'not_logged_in', 'nothing_to_send', 'missing_to_user_id']);
const visibleText = value => typeof value === 'string' && value.trim() ? value : undefined;

function validateSendOptions(args) {
  if (args._.length !== 1 || Object.keys(args).some(key => key !== '_' && !SEND_VALUES.includes(key) && !SEND_FLAGS.includes(key))
      || SEND_VALUES.some(key => key in args && typeof args[key] !== 'string')
      || SEND_FLAGS.some(key => key in args && args[key] !== true)) {
    throw new Error('invalid send-media arguments; run node scripts/media-cli.mjs help.');
  }
}

function previewSend(args, binding) {
  const attachments = [];
  for (const kind of mediaKinds) {
    if (!args[kind]) continue;
    attachments.push(previewLocalMedia(kind, args[kind]));
  }
  const text = visibleText(args.text);
  if (!attachments.length && !text) throw new Error('specify at least one of --image, --file, --video, or visible --text.');
  return { ok: true, dry_run: true, binding, endpoint: args.push ? '/push' : '/send',
    recipient: args.to ? 'explicit' : 'current_owner_unverified', attachments, has_text: Boolean(text) };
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
      'Add --dry-run to preview metadata without reading contents or contacting the relay.',
      'Note: voice sending is intentionally unsupported.',
    ].join('\n'));
    process.exit(cmd === 'help' ? 0 : 1);
  }

  if (args.voice) {
    console.error('Error: voice_not_supported (iLink silently drops outbound voice messages).');
    process.exit(1);
  }

  validateSendOptions(args);
  const selected = mediaKinds.filter(kind => args[kind]);
  const text = visibleText(args.text);
  const plannedParts = selected.length + Number(Boolean(text));
  if (!plannedParts) throw new Error('specify at least one of --image, --file, --video, or visible --text.');
  const binding = args.binding || process.env.BINDING || 'default';
  const paths = resolveBindingPaths({ repoDir: process.cwd(), binding });
  if (args['dry-run']) {
    console.log(JSON.stringify(previewSend(args, paths.name), null, 2));
    return;
  }
  const fileCfg = readNonSecretEnvFile(paths.envFile);
  const PROJECT_DIR = process.env.MUSE_WECHAT_RELAY_DIR
    || join(homedir(), 'workspace', 'muse-wechat-relay');
  const PORT = args.port || process.env.PORT || fileCfg.PORT || paths.defaultPort;
  const RELAY_URL = (process.env.RELAY_URL || process.env.WORKER_URL || fileCfg.RELAY_URL || `http://127.0.0.1:${PORT}`)
    .replace(/\/+$/, '');
  const RELAY_TOKEN = process.env.RELAY_TOKEN
    ? process.env.RELAY_TOKEN.trim() : readLocalCredentialFile(relayTokenCandidates(paths, process.cwd(), PROJECT_DIR));
  if (!RELAY_TOKEN) {
    console.error(`Error: RELAY_TOKEN env or .relay-token file not found (binding=${paths.name}).`);
    process.exit(1);
  }

  async function relayCall(path, method = 'GET', body) {
    const signal = AbortSignal.timeout(20_000);
    try {
      const res = await fetch(`${RELAY_URL}${path}`, {
        method, signal, redirect: 'manual',
        headers: { authorization: `Bearer ${RELAY_TOKEN}`, 'content-type': 'application/json' },
        body: method === 'POST' ? JSON.stringify(body ?? {}) : undefined,
      });
      if (res.redirected || (res.status >= 300 && res.status < 400)) {
        void res.body?.cancel?.().catch(() => {});
        throw new Error('relay_redirect_refused');
      }
      const data = await readRelayResponseJson(res, path).catch(error => { if (signal.aborted) throw error; return null; });
      if (signal.aborted) throw new Error('relay_timeout');
      return { status: res.status, data };
    } catch (error) {
      if (path === '/send' || path === '/push') throw new Error('wechat_delivery_unknown');
      if (error?.message === 'relay_redirect_refused') throw error;
      throw new Error(signal.aborted ? 'relay_timeout' : 'relay_unreachable');
    }
  }

  const multi = plannedParts > 1;
  if (multi) selected.forEach(kind => previewLocalMedia(kind, args[kind]));
  const identity = !args.to || multi ? await relayCall('/whoami') : null;
  const toUserId = args.to || requireRelayOwner(identity);
  const proof = identity?.data?.file_push_binding;
  if (multi && (identity.status !== 200 || identity.data?.ok !== true || identity.data.logged_in !== true || !validBindingProof(proof))) {
    throw new Error('media_bundle_scope_unverified');
  }
  const scope = multi ? { reply_binding: proof } : {};

  const requestUploadUrl = async (payload) => {
    return requireRelayUploadTicket(await relayCall('/media/upload_url', 'POST', { ...payload, ...scope }));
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

  const endpoint = args.push ? '/push' : '/send';
  const route = { to_user_id: toUserId, ...(args.push ? {} : { context_token: args['context-token'] || '' }), ...scope };

  if (multi) {
    const requests = items.map(item => ({ items: [item] }));
    if (text) requests.push({ text });
    const ids = [];
    for (const part of requests) {
      const result = await relayCall(endpoint, 'POST', { ...route, ...part }).catch(() => null);
      if (hasConfirmedHttpMessageId(result) && !ids.some(id => String(id) === String(result.data.message_id))) {
        ids.push(result.data.message_id);
        continue;
      }
      const reason = relaySendFailureReason(result);
      const refusal = result?.status >= 400 && result.status < 500 && notSubmitted.has(reason);
      console.log(JSON.stringify({ ok: false, endpoint, binding: paths.name, message_ids: ids, confirmed_parts: ids.length,
        planned_parts: plannedParts, next_part_status: refusal ? 'not_submitted' : 'unconfirmed' }));
      process.exitCode = 1;
      return;
    }
    console.log(JSON.stringify({ ok: true, endpoint, binding: paths.name, message_ids: ids,
      confirmed_parts: ids.length, planned_parts: plannedParts }));
    return;
  }

  const res = await relayCall(endpoint, 'POST', { ...route, text, items: items.length ? items : undefined });
  if (!hasConfirmedHttpMessageId(res)) {
    const err = relaySendFailureReason(res);
    console.error(`Error: ${endpoint} failed (${res.status}): ${err}`);
    process.exit(1);
  }
  console.log(JSON.stringify({ ok: true, endpoint, binding: paths.name, message_id: res.data.message_id, client_id: res.data.client_id }));
}

main().catch((e) => {
  console.error(`Error: ${e.message}`);
  process.exit(1);
});
