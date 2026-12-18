#!/usr/bin/env node
// mcp-server.mjs — Universal MCP (Model Context Protocol) stdio server adapter.
//
// Any MCP-capable AI client (Claude Code, Cursor, Codex, Gemini CLI, etc.)
// can plug directly into WeChat without glue code.
//
// Exposed tools:
//   - wechat_health
//   - wechat_read_inbox
//   - wechat_send_text
//   - wechat_push_text
//   - wechat_send_media   (image/file/video via AES-128-ECB; voice strictly rejected)
//   - wechat_list_pending_senders
//
// Red lines enforced:
//   - Never returns RELAY_TOKEN or bot_token.
//   - Send/push relies on relay message_id confirmation.
//   - Voice sending is rejected (voice_not_supported).

import { randomUUID } from 'node:crypto';
import { lstatSync, mkdirSync, realpathSync } from 'node:fs';
import { basename, dirname, extname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolveBindingPaths } from '../src/bindings.mjs';
import { hasConfirmedHttpMessageId, installedPackageVersion, isMainModule, readLocalCredentialFile, readNonSecretEnvFile, writeFileAtomic } from '../src/fs-utils.mjs';
import { downloadMedia, extractMediaRefs, previewLocalMedia, uploadMedia } from '../src/media.mjs';
import { discardHttpRedirect, relaySendFailureReason, requireRelayUploadTicket } from '../src/delivery-receipt.mjs';
import { relayOwnerId, requireRelayOwner } from '../src/relay-identity.mjs';
import { isSafeHttpEndpoint, readBoundedHttpJson, readRelayResponseJson } from '../src/http-body.mjs';
import { PendingSendersStore } from '../scripts/bridge.mjs';
import { MAX_RETAINED_REPLY_BYTES, redactInboxMessage } from '../src/relay-core.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(__dirname, '..');

const retainedLimit = 200;
const maxMcpInboxBytes = 8 * 1024 * 1024;
const mcpInboxTooLarge = 'mcp_inbox_snapshot_too_large';
const retainedBindingPattern = /^[a-f0-9]{64}$/;
const retainedReceiptPattern = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const validBinding = value => typeof value === 'string' && retainedBindingPattern.test(value);
const validReceipt = value => typeof value === 'string' && retainedReceiptPattern.test(value);
function retainedInboxError(response, fallback) {
  if (response.status === 401) return new Error('relay_unauthorized');
  const reason = response.data?.error;
  return new Error(['not_logged_in', 'binding_scope_changed', 'invalid_inbox_receipt', 'invalid_inbox_limit', 'inbox_receipt_ambiguous'].includes(reason) ? reason : fallback);
}

const validMetadata = (value, pattern) => typeof value === 'string' && value.trim() === value && pattern.test(value) ? value : null;
const nullableBoolean = value => typeof value === 'boolean' ? value : null;
const nonnegativeInt = value => Number.isSafeInteger(value) && value >= 0 ? value : null;
const botTail = value => validMetadata(value, /^[A-Za-z0-9_.@-]{0,4}$/) ?? '';
const pollError = value => value == null || value === '' ? null
  : validMetadata(value, /^(?:session_expired|inbox_full|upstream_ret_-?[0-9]{1,8})$/) ?? 'unclassified';

function projectSendReceipt(data) {
  const client = data.client_id;
  const clientId = typeof client === 'string' && client.length === 43
    && client.startsWith('bridge-') && validReceipt(client.slice(7));
  return { ok: true, message_id: data.message_id, ...(clientId ? { client_id: client } : {}) };
}

const TOOL_DEFS = [
  {
    name: 'wechat_health',
    description: 'Check WeChat relay health, login status, bot_tail, and poll_error (never exposes secrets).',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'wechat_inbox_status',
    description: 'Count locally pending messages and capacity without exposing messages, assigning receipts, polling, or acknowledging.',
    inputSchema: { type: 'object', properties: {
      capacity_detail: { type: 'boolean', description: 'Include local storage usage across logins, without message details.' },
      scope: { type: 'string', enum: ['owner-private'], description: 'Count only the current owner’s verified private messages. Cannot combine with capacity_detail.' },
    }, additionalProperties: false },
  },
  {
    name: 'wechat_read_inbox',
    description: 'Read pending inbound WeChat messages from the relay inbox.',
    inputSchema: {
      type: 'object',
      properties: {
        ack: { type: 'boolean', description: 'Legacy destructive read; prefer retained inbox and explicit receipt acknowledgment (default false).' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'wechat_read_retained_inbox',
    description: 'Read a snapshot without clearing it. Optional limit selects the oldest pending messages. Acknowledge only handled receipts.',
    inputSchema: { type: 'object', properties: {
      limit: { type: 'integer', minimum: 1, maximum: retainedLimit, description: 'Maximum messages in this snapshot (optional).' },
      projection: { type: 'string', enum: ['redacted'], description: 'Keep text and selectable attachment indexes; omit transport tokens and identity.' },
      scope: { type: 'string', enum: ['owner-private'], description: 'Only verified direct messages from the current account owner.' },
    }, additionalProperties: false },
  },
  {
    name: 'wechat_download_attachment',
    description: 'Download one selected image, file or video from the retained original owner chat into the local binding media folder without acknowledging it.',
    inputSchema: { type: 'object', properties: {
      binding: { type: 'string', pattern: retainedBindingPattern.source },
      id: { type: 'string', pattern: retainedReceiptPattern.source },
      index: { type: 'integer', minimum: 0, maximum: 255, description: 'Zero-based item index in the retained message.' },
    }, required: ['binding', 'id', 'index'], additionalProperties: false },
  },
  {
    name: 'wechat_retained_reply_status',
    description: 'Check the local reply receipt without submitting anything or acknowledging a message.',
    inputSchema: { type: 'object', properties: {
      binding: { type: 'string', pattern: retainedBindingPattern.source },
      id: { type: 'string', pattern: retainedReceiptPattern.source },
    }, required: ['binding', 'id'], additionalProperties: false },
  },
  {
    name: 'wechat_reply_retained_text',
    description: 'Explicitly reply once to a retained owner-chat message using only binding and receipt, without clearing the inbox.',
    inputSchema: { type: 'object', properties: {
      binding: { type: 'string', pattern: retainedBindingPattern.source },
      id: { type: 'string', pattern: retainedReceiptPattern.source },
      text: { type: 'string', minLength: 1, maxLength: MAX_RETAINED_REPLY_BYTES },
    }, required: ['binding', 'id', 'text'], additionalProperties: false },
  },
  {
    name: 'wechat_ack_inbox',
    description: 'Remove only the listed receipts from a retained snapshot. Do not use IDs from another binding.',
    inputSchema: {
      type: 'object',
      properties: {
        binding: { type: 'string', pattern: retainedBindingPattern.source },
        ids: { type: 'array', items: { type: 'string', pattern: retainedReceiptPattern.source },
          minItems: 1, maxItems: retainedLimit, uniqueItems: true },
      },
      required: ['binding', 'ids'],
      additionalProperties: false,
    },
  },
  {
    name: 'wechat_send_text',
    description: 'Send a text reply to a WeChat user (requires relay message_id confirmation).',
    inputSchema: {
      type: 'object',
      properties: {
        to_user_id: { type: 'string' },
        text: { type: 'string' },
        context_token: { type: 'string' },
      },
      required: ['to_user_id', 'text'],
      additionalProperties: false,
    },
  },
  {
    name: 'wechat_push_text',
    description: 'Proactively push a text message using cached context_token (defaults to owner).',
    inputSchema: {
      type: 'object',
      properties: {
        text: { type: 'string' },
        to_user_id: { type: 'string' },
      },
      required: ['text'],
      additionalProperties: false,
    },
  },
  {
    name: 'wechat_preview_media',
    description: 'Read metadata only for a chosen local image, file or video to check its upload size limit. Never opens contents or contacts WeChat.',
    inputSchema: {
      type: 'object',
      properties: {
        kind: { type: 'string', enum: ['image', 'file', 'video'] },
        file_path: { type: 'string' },
      },
      required: ['kind', 'file_path'],
      additionalProperties: false,
    },
  },
  {
    name: 'wechat_send_media',
    description: 'Encrypt (AES-128-ECB), upload, and send/push an image, file, or video (voice is forbidden).',
    inputSchema: {
      type: 'object',
      properties: {
        kind: { type: 'string', enum: ['image', 'file', 'video'] },
        file_path: { type: 'string' },
        file_name: { type: 'string' },
        to_user_id: { type: 'string' },
        context_token: { type: 'string' },
        text: { type: 'string' },
        push: { type: 'boolean', description: 'Use /push instead of /send (default false).' },
      },
      required: ['kind', 'file_path'],
      additionalProperties: false,
    },
  },
  {
    name: 'wechat_list_pending_senders',
    description: 'List non-whitelisted sender IDs awaiting manual owner approval (metadata only, no message bodies).',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
];

function saveMcpAttachment(dir, ref, buffer) {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  // Do not follow a replacement media directory or use an incoming file name as a local path.
  if (!lstatSync(dir).isDirectory()) throw new Error('attachment_save_failed');
  const root = realpathSync(dir);
  if (dirname(root) !== realpathSync(dirname(dir))) throw new Error('attachment_save_failed');
  const suffix = extname(ref.file_name);
  const path = join(root, 'mcp-' + randomUUID() + (/^\.[A-Za-z0-9]{1,12}$/.test(suffix) ? suffix : '.bin'));
  writeFileAtomic(path, buffer, { mode: 0o600, dirMode: 0o700 });
  return path;
}

export function createMcpHandler({
  relayCall,
  pendingSendersFile = null,
  mediaDir = null,
  uploadMediaImpl = uploadMedia,
  downloadMediaImpl = downloadMedia,
} = {}) {
  if (typeof relayCall !== 'function') throw new Error('mcp: relayCall is required');

  function unconfirmedSend(res) {
    return new Error(relaySendFailureReason(res));
  }

  async function readAttachment(selection) {
    const { status, data } = await relayCall('/inbox/media', 'POST', selection);
    if (status === 401) throw new Error('relay_unauthorized');
    if (status === 409 && data?.error === 'binding_scope_changed') throw new Error('binding_scope_changed');
    const ref = status === 200 && data?.ok === true ? extractMediaRefs([data.item])[0] : null;
    if (!ref) throw new Error('attachment_unavailable');
    return ref;
  }

  async function executeTool(name, args = {}) {
    if (name === 'wechat_health') {
      const [health, whoami] = await Promise.all([
        relayCall('/health', 'GET'),
        relayCall('/whoami', 'GET'),
      ]);
      if ([health, whoami].some(res => res.status === 401)) throw new Error('relay_unauthorized');
      if ([health, whoami].some(res => res.status !== 200 || res.data?.ok !== true)) {
        throw new Error('relay_health_unavailable');
      }
      const h = health.data;
      const w = whoami.data;
      return {
        health: { ok: true, logged_in: nullableBoolean(h.logged_in), bot_tail: botTail(h.bot_tail),
          poll_error: pollError(h.poll_error), last_ok_at: nonnegativeInt(h.last_ok_at),
          version: validMetadata(h.version, /^[0-9]{1,4}(?:\.[0-9]{1,4}){2}$/) },
        whoami: { ok: true, logged_in: nullableBoolean(w.logged_in), bot_tail: botTail(w.bot_tail),
          owner_user_id: relayOwnerId(w.owner_user_id),
          has_owner_context_token: w.has_owner_context_token === true,
          owner_context_token_age_ms: nonnegativeInt(w.owner_context_token_age_ms) },
      };
    }

    if (name === 'wechat_inbox_status') {
      if (!args || typeof args !== 'object' || Array.isArray(args) || Object.keys(args).some(key => key !== 'capacity_detail' && key !== 'scope')
          || (args.capacity_detail !== undefined && typeof args.capacity_detail !== 'boolean')
          || (args.scope !== undefined && (args.scope !== 'owner-private' || args.capacity_detail !== undefined))) {
        throw new Error('invalid_inbox_status_arguments');
      }
      const detail = args.capacity_detail === true;
      const ownerPrivate = args.scope === 'owner-private';
      const url = detail ? '/inbox/status?capacity_detail=1' : ownerPrivate ? '/inbox/status?scope=owner-private' : '/inbox/status';
      const { status, data } = await relayCall(url, 'GET');
      if (status === 401) throw new Error('relay_unauthorized');
      if (ownerPrivate && status === 409 && data?.error === 'not_logged_in') throw new Error('not_logged_in');
      if (status !== 200 || data?.ok !== true || (ownerPrivate && data.scope !== 'owner-private')
          || !Number.isSafeInteger(data.capacity) || data.capacity < 1
          || !Number.isSafeInteger(data.total_pending) || data.total_pending < 0 || data.total_pending > data.capacity) {
        throw new Error('inbox_status_unavailable');
      }
      if (detail && (!Number.isSafeInteger(data.storage_used) || data.storage_used < data.total_pending || data.storage_used > data.capacity
          || data.storage_free !== data.capacity - data.storage_used)) throw new Error('inbox_status_unavailable');
      return { ok: true, total_pending: data.total_pending, capacity: data.capacity,
        ...(ownerPrivate ? { scope: 'owner-private' } : {}),
        ...(detail ? { storage_used: data.storage_used, storage_free: data.storage_free } : {}) };
    }

    if (name === 'wechat_read_inbox') {
      if (!args || typeof args !== 'object' || Array.isArray(args) || Object.keys(args).some(key => key !== 'ack')
          || (args.ack !== undefined && typeof args.ack !== 'boolean')) {
        throw new Error('invalid_legacy_inbox_arguments');
      }
      const acknowledge = args.ack === true;
      const { status, data } = await relayCall(acknowledge ? '/inbox?ack=1' : '/inbox', 'GET');
      if (status === 401) throw new Error('relay_unauthorized');
      if (status !== 200 || data?.ok !== true || !Array.isArray(data.messages) || data.messages.length > retainedLimit
          || data.messages.some(message => !message || typeof message !== 'object' || Array.isArray(message))) {
        // A destructive request may have succeeded before its response became unusable.
        throw new Error(acknowledge ? 'inbox_ack_unknown' : 'legacy_inbox_unavailable');
      }
      return { ok: true, messages: data.messages };
    }

    if (name === 'wechat_read_retained_inbox') {
      const { limit, projection, scope } = args;
      if (projection !== undefined && projection !== 'redacted') throw new Error('invalid_inbox_projection');
      if (scope !== undefined && scope !== 'owner-private') throw new Error('invalid_inbox_scope');
      if (Object.keys(args).some(key => key !== 'limit' && key !== 'projection' && key !== 'scope')
          || (limit !== undefined && (!Number.isInteger(limit) || limit < 1 || limit > retainedLimit))) {
        throw new Error('invalid_inbox_limit');
      }
      const redacted = projection === 'redacted';
      const path = '/inbox?mode=retained' + (limit === undefined ? '' : '&limit=' + limit)
        + (redacted ? '&projection=redacted' : '') + (scope ? '&scope=owner-private' : '');
      const res = await relayCall(path, 'GET');
      const data = res.data;
      if (res.status !== 200 || data?.ok !== true || data?.retained !== true || !validBinding(data.binding)
          || (redacted && data.projection !== 'redacted') || (scope && data.scope !== scope)
          || !Array.isArray(data.entries) || data.entries.length > retainedLimit
          || data.entries.some(entry => !validReceipt(entry?.id)
            || !entry.message || typeof entry.message !== 'object' || Array.isArray(entry.message))
          || new Set(data.entries.map(entry => entry.id)).size !== data.entries.length) {
        throw retainedInboxError(res, 'retained_inbox_unavailable');
      }
      if (limit !== undefined && (!Number.isInteger(data.total_pending) || data.total_pending < 0 || data.total_pending > retainedLimit
          || data.entries.length !== Math.min(data.total_pending, limit) || data.has_more !== (data.entries.length < data.total_pending))) {
        throw new Error('retained_inbox_unavailable');
      }
      return { ok: true, retained: true, binding: data.binding,
        entries: data.entries.map(({ id, message }) => ({ id, message: redacted ? redactInboxMessage(message) : message })),
        ...(redacted ? { projection: 'redacted' } : {}), ...(scope ? { scope } : {}),
        ...(limit === undefined ? {} : { total_pending: data.total_pending, has_more: data.has_more }) };
    }

    if (name === 'wechat_download_attachment') {
      const { binding, id, index } = args ?? {};
      if (!validBinding(binding) || !validReceipt(id) || !Number.isSafeInteger(index) || index < 0 || index > 255
          || Object.keys(args).some(key => !['binding', 'id', 'index'].includes(key))) {
        throw new Error('invalid_attachment_selection');
      }
      if (!mediaDir) throw new Error('attachment_save_unavailable');
      const selection = { binding, id, index };
      const ref = await readAttachment(selection);
      let buffer;
      try {
        ({ buffer } = await downloadMediaImpl({ media: ref.media, aeskey: ref.aeskey, kind: ref.kind,
          fileName: ref.file_name, maxAttempts: 1, timeoutMs: 20_000 }));
        if (!Buffer.isBuffer(buffer) || !buffer.length) throw new Error();
      } catch { throw new Error('attachment_download_failed'); }
      // The CDN read can outlive the original login. Re-check before publishing a local copy.
      const current = await readAttachment(selection);
      if (JSON.stringify(ref) !== JSON.stringify(current)) throw new Error('attachment_unavailable');
      let path;
      try { path = saveMcpAttachment(mediaDir, ref, buffer); }
      catch { throw new Error('attachment_save_failed'); }
      return { ok: true, kind: ref.kind, file_name: ref.file_name, path, size: buffer.length };
    }

    if (name === 'wechat_retained_reply_status') {
      const { binding, id } = args ?? {};
      if (!validBinding(binding) || !validReceipt(id) || Object.keys(args).some(key => key !== 'binding' && key !== 'id')) {
        throw new Error('invalid_retained_reply_status');
      }
      const res = await relayCall('/inbox/reply/status', 'POST', { binding, id });
      const data = res.data;
      if (res.status === 401) throw new Error('relay_unauthorized');
      if (res.status === 409 && data?.error === 'binding_scope_changed') throw new Error('binding_scope_changed');
      if (res.status === 404 && data?.error === 'retained_reply_unavailable') throw new Error('retained_reply_unavailable');
      if (res.status === 500 && data?.error === 'inbox_reply_state_unavailable') throw new Error('inbox_reply_state_unavailable');
      if (res.status !== 200 || data?.ok !== true) throw new Error('retained_reply_status_unavailable');
      if (data.state === 'confirmed' && hasConfirmedHttpMessageId(res)) {
        return { ok: true, state: 'confirmed', message_id: data.message_id };
      }
      if (data.state === 'not_submitted' || data.state === 'confirmation_unknown') return { ok: true, state: data.state };
      throw new Error('retained_reply_status_unavailable');
    }

    if (name === 'wechat_reply_retained_text') {
      const { binding, id, text } = args ?? {};
      if (!validBinding(binding) || !validReceipt(id) || typeof text !== 'string' || !text.trim()
          || Buffer.byteLength(text, 'utf8') > MAX_RETAINED_REPLY_BYTES
          || Object.keys(args).some(key => !['binding', 'id', 'text'].includes(key))) {
        throw new Error('invalid_retained_reply');
      }
      const res = await relayCall('/inbox/reply', 'POST', { binding, id, text });
      const data = res.data;
      if (res.status === 401) throw new Error('relay_unauthorized');
      if (res.status === 404 && data?.error === 'not_found') throw new Error('retained_reply_unavailable');
      if (!hasConfirmedHttpMessageId(res)) {
        const known = ['binding_scope_changed', 'invalid_retained_reply', 'retained_reply_unavailable', 'inbox_reply_conflict', 'inbox_reply_state_unavailable'];
        throw new Error(known.includes(data?.error) ? data.error : 'inbox_reply_unknown');
      }
      return { ok: true, message_id: data.message_id, ...(data.previously_confirmed === true ? { previously_confirmed: true } : {}) };
    }

    if (name === 'wechat_ack_inbox') {
      const { binding, ids } = args;
      if (!validBinding(binding) || !Array.isArray(ids) || ids.length < 1 || ids.length > retainedLimit
          || ids.some(id => !validReceipt(id)) || new Set(ids).size !== ids.length
          || Object.keys(args).some(key => key !== 'binding' && key !== 'ids')) {
        throw new Error('invalid_inbox_receipt');
      }
      const res = await relayCall('/inbox/ack', 'POST', { binding, ids });
      const data = res.data;
      if (res.status !== 200 || data?.ok !== true || !Number.isInteger(data.acknowledged)
          || data.acknowledged < 0 || data.acknowledged > ids.length) {
        throw retainedInboxError(res, 'retained_ack_unconfirmed');
      }
      return { ok: true, acknowledged: data.acknowledged };
    }

    if (name === 'wechat_send_text') {
      if (typeof args.text !== 'string' || !args.text.trim()) throw new Error('empty_reply_text');
      const res = await relayCall('/send', 'POST', {
        to_user_id: args.to_user_id,
        text: args.text,
        context_token: args.context_token || '',
      });
      if (!hasConfirmedHttpMessageId(res)) throw unconfirmedSend(res);
      return projectSendReceipt(res.data);
    }

    if (name === 'wechat_push_text') {
      if (typeof args.text !== 'string' || !args.text.trim()) throw new Error('empty_reply_text');
      const res = await relayCall('/push', 'POST', {
        to_user_id: args.to_user_id || undefined,
        text: args.text,
      });
      if (!hasConfirmedHttpMessageId(res)) throw unconfirmedSend(res);
      return projectSendReceipt(res.data);
    }

    if (name === 'wechat_preview_media') {
      if (!['image', 'file', 'video'].includes(args.kind) || typeof args.file_path !== 'string' || !args.file_path.trim()
          || Object.keys(args).some(key => !['kind', 'file_path'].includes(key))) throw new Error('invalid_media_preview');
      return { ok: true, preview_only: true, ...previewLocalMedia(args.kind, args.file_path) };
    }

    if (name === 'wechat_send_media') {
      if (String(args.kind || '').toLowerCase() === 'voice') throw new Error('voice_not_supported');
      const caption = typeof args.text === 'string' && args.text.trim() ? args.text : '';
      const identity = !args.to_user_id || caption ? await relayCall('/whoami', 'GET') : null;
      const toUserId = args.to_user_id || requireRelayOwner(identity);
      const proof = identity?.data?.file_push_binding;
      if (caption && (identity.status !== 200 || identity.data?.ok !== true || identity.data.logged_in !== true || !validBinding(proof))) {
        throw new Error('media_caption_scope_unverified');
      }
      const scope = caption ? { reply_binding: proof } : {};
      const uploaded = await uploadMediaImpl({
        kind: args.kind,
        filePath: args.file_path,
        fileName: args.file_name || basename(args.file_path),
        toUserId,
        requestUploadUrl: async payload => requireRelayUploadTicket(await relayCall('/media/upload_url', 'POST', { ...payload, ...scope })),
      });
      const endpoint = args.push ? '/push' : '/send';
      const route = { to_user_id: toUserId, ...(args.push ? {} : { context_token: args.context_token || '' }), ...scope };
      const media = await relayCall(endpoint, 'POST', { ...route, items: [uploaded.item] });
      if (!hasConfirmedHttpMessageId(media)) throw unconfirmedSend(media);
      const result = { ...projectSendReceipt(media.data), uploaded_kind: uploaded.kind, rawsize: uploaded.rawsize };
      if (!caption) return result;
      try {
        const sent = await relayCall(endpoint, 'POST', { ...route, text: caption });
        if (hasConfirmedHttpMessageId(sent) && String(sent.data.message_id) !== String(result.message_id)) {
          return { ...result, caption_status: 'confirmed', caption_message_id: sent.data.message_id };
        }
        if (sent.status === 409 && ['binding_scope_changed','no_context_token','not_logged_in'].includes(sent.data?.error)) {
          return { ...result, caption_status: 'not_submitted' };
        }
      } catch { /* attachment receipt still holds; do not retry either request */ }
      return { ...result, caption_status: 'unconfirmed' };
    }

    if (name === 'wechat_list_pending_senders') {
      const store = new PendingSendersStore(pendingSendersFile);
      return { pending_senders: store.list(), ...(store.historyUnavailable ? { pending_senders_unavailable: true } : {}) };
    }

    throw new Error(`unknown_tool:${name}`);
  }

  const isRecord = value => Boolean(value && typeof value === 'object' && !Array.isArray(value));
  const rpcError = (id, code, message) => ({ jsonrpc: '2.0', id, error: { code, message } });
  return async function handleJsonRpc(req) {
    if (!isRecord(req) || req.jsonrpc !== '2.0' || typeof req.method !== 'string' || !req.method) {
      return rpcError(null, -32600, 'Invalid Request');
    }
    // Never execute a tool notification: a tool operation needs an explicit request ID.
    if (!Object.hasOwn(req, 'id')) return null;
    const { id, method } = req;
    if (typeof id !== 'string' && !Number.isSafeInteger(id)) return rpcError(null, -32600, 'Invalid Request');
    if (method.startsWith('notifications/') || method === 'initialized') return rpcError(id, -32600, 'Invalid Request');
    if (req.params !== undefined && !isRecord(req.params)) return rpcError(id, -32602, 'Invalid params');

    if (method === 'ping') {
      return { jsonrpc: '2.0', id, result: {} };
    }

    if (method === 'initialize') {
      return {
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion: '2024-11-05',
          capabilities: { tools: {} },
          serverInfo: { name: 'wechat-agent-bridge-mcp', version: installedVersion },
        },
      };
    }

    if (method === 'tools/list') {
      return { jsonrpc: '2.0', id, result: { tools: TOOL_DEFS } };
    }

    if (method === 'tools/call') {
      const toolName = req.params?.name;
      const args = req.params?.arguments;
      if (typeof toolName !== 'string' || !toolName || (args !== undefined && !isRecord(args))) {
        return rpcError(id, -32602, 'Invalid params');
      }
      const toolArgs = args ?? {};
      try {
        const result = await executeTool(toolName, toolArgs);
        return {
          jsonrpc: '2.0',
          id,
          result: {
            content: [{ type: 'text', text: JSON.stringify(result, null, 2) }],
          },
        };
      } catch (e) {
        return {
          jsonrpc: '2.0',
          id,
          result: {
            isError: true,
            content: [{ type: 'text', text: JSON.stringify({ ok: false, error: e.message }) }],
          },
        };
      }
    }

    return {
      jsonrpc: '2.0',
      id,
      error: { code: -32601, message: 'Method not found' },
    };
  };
}

const installedVersion = installedPackageVersion();

const maxStdioFrameBytes = 2 * 1024 * 1024;

async function* readStdioFrames(input) {
  const frame = Buffer.allocUnsafe(maxStdioFrameBytes);
  const utf8 = new TextDecoder('utf-8', { fatal: true });
  let used = 0, oversized = false;
  const finish = () => {
    if (oversized) return { error: { code: -32000, message: 'MCP frame too large' } };
    try { return { line: utf8.decode(frame.subarray(0, used)).trim() }; }
    catch { return { error: { code: -32700, message: 'Parse error' } }; }
  };
  for await (const chunk of input) {
    for (let start = 0; start < chunk.length;) {
      const newline = chunk.indexOf(0x0a, start);
      const end = newline < 0 ? chunk.length : newline;
      const length = end - start;
      if (!oversized) {
        if (length > maxStdioFrameBytes - used) oversized = true;
        else { chunk.copy(frame, used, start, end); used += length; }
      }
      if (newline < 0) break;
      yield finish();
      used = 0;
      oversized = false;
      start = newline + 1;
    }
  }
  // Keep compatibility with piped clients whose final request ends at EOF.
  if (used || oversized) yield finish();
}

async function runStdio(handler) {
  let closed = false;
  const stop = () => { closed = true; process.stdin.destroy(); };
  process.stdout.on('error', stop);
  process.stdout.on('close', stop);
  try {
    for await (const { line, error } of readStdioFrames(process.stdin)) {
      if (closed) break;
      let result, parseError = error;
      if (!parseError) {
        if (!line) continue;
        let parsed;
        try { parsed = JSON.parse(line); }
        catch { parseError = { code: -32700, message: 'Parse error' }; }
        if (!parseError) result = await handler(parsed);
      }
      if (parseError) result = { jsonrpc: '2.0', id: null, error: parseError };
      if (closed) break;
      // Respect a slow reader rather than queuing unbounded response buffers.
      if (result && !await new Promise(resolve => process.stdout.write(JSON.stringify(result) + '\n', err => resolve(!err)))) break;
    }
  } catch {
    if (!closed) {
      console.error('wechat-agent-bridge MCP: stdio processing failed.');
      process.exitCode = 1;
    }
  }
}

function main() {
  const binding = process.env.BINDING || 'default';
  const paths = resolveBindingPaths({ repoDir: REPO_ROOT, binding });
  const fileCfg = readNonSecretEnvFile(paths.envFile);
  const port = process.env.PORT || fileCfg.PORT || paths.defaultPort;
  const configuredRelay = process.env.RELAY_URL || process.env.WORKER_URL || fileCfg.RELAY_URL || `http://127.0.0.1:${port}`;
  if (!isSafeHttpEndpoint(configuredRelay)) {
    console.error('Invalid MCP relay URL: use HTTP(S) without credentials, a query or a fragment.');
    process.exitCode = 1;
    return;
  }
  const relayUrl = configuredRelay.replace(/\/+$/, '');
  let token;
  try { token = process.env.RELAY_TOKEN?.trim() || readLocalCredentialFile([paths.tokenFile]); }
  catch {
    console.error('MCP credential file could not be read safely.');
    process.exit(1);
  }

  if (!token) {
    console.error('wechat-agent-bridge MCP: RELAY_TOKEN env or .relay-token file is required');
    process.exit(1);
  }

  const handler = createMcpHandler({
    pendingSendersFile: paths.pendingSendersFile,
    mediaDir: paths.mediaDir,
    relayCall: async (path, method = 'GET', body) => {
      const signal = AbortSignal.timeout(20_000);
      try {
        const res = await fetch(`${relayUrl}${path}`, {
          method,
          redirect: 'error',
          headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
          body: method === 'POST' ? JSON.stringify(body ?? {}) : undefined,
          signal,
        });
        if (discardHttpRedirect(res)) throw new Error('relay_redirect_refused');
        const inboxSnapshot = path === '/inbox' || path.startsWith('/inbox?');
        const responseRead = inboxSnapshot ? readBoundedHttpJson(res, maxMcpInboxBytes) : readRelayResponseJson(res, path);
        const data = await responseRead.catch(error => {
          if (signal.aborted) throw error;
          if (inboxSnapshot && path !== '/inbox?ack=1' && error?.message === 'http_response_too_large') {
            throw new Error(mcpInboxTooLarge);
          }
          return null;
        });
        return { status: res.status, data };
      } catch (error) {
        if (error?.message === mcpInboxTooLarge) throw error;
        // A lost response does not say whether a side effect happened.
        if (path === '/send' || path === '/push') throw new Error('wechat_delivery_unknown');
        if (path === '/inbox/reply') throw new Error('inbox_reply_unknown');
        if (path === '/inbox?ack=1' || path === '/inbox/ack') throw new Error('inbox_ack_unknown');
        throw new Error(signal.aborted ? 'relay_timeout' : 'relay_unreachable');
      }
    },
  });

  return runStdio(handler);
}

if (isMainModule(import.meta.url)) {
  await main();
}
