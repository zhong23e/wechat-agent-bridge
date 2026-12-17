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

import { existsSync, readFileSync } from 'node:fs';
import { basename, dirname, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { resolveBindingPaths } from '../src/bindings.mjs';
import { hasConfirmedMessageId, isMainModule, readNonSecretEnvFile } from '../src/fs-utils.mjs';
import { uploadMedia } from '../src/media.mjs';
import { PendingSendersStore } from '../scripts/bridge.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(__dirname, '..');

const TOOL_DEFS = [
  {
    name: 'wechat_health',
    description: 'Check WeChat relay health, login status, bot_tail, and poll_error (never exposes secrets).',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'wechat_read_inbox',
    description: 'Read pending inbound WeChat messages from the relay inbox.',
    inputSchema: {
      type: 'object',
      properties: {
        ack: { type: 'boolean', description: 'Clear inbox after reading (default false).' },
      },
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

export function createMcpHandler({
  relayCall,
  pendingSendersFile = null,
  uploadMediaImpl = uploadMedia,
} = {}) {
  if (typeof relayCall !== 'function') throw new Error('mcp: relayCall is required');

  async function executeTool(name, args = {}) {
    if (name === 'wechat_health') {
      const [health, whoami] = await Promise.all([
        relayCall('/health', 'GET'),
        relayCall('/whoami', 'GET'),
      ]);
      return { health: health.data, whoami: whoami.data };
    }

    if (name === 'wechat_read_inbox') {
      const path = args.ack ? '/inbox?ack=1' : '/inbox';
      const res = await relayCall(path, 'GET');
      return res.data;
    }

    if (name === 'wechat_send_text') {
      const res = await relayCall('/send', 'POST', {
        to_user_id: args.to_user_id,
        text: args.text,
        context_token: args.context_token || '',
      });
      if (!hasConfirmedMessageId(res.data)) {
        throw new Error(res.data?.error || (res.data?.ok ? 'send_not_confirmed' : `http_${res.status}`));
      }
      return res.data;
    }

    if (name === 'wechat_push_text') {
      const res = await relayCall('/push', 'POST', {
        to_user_id: args.to_user_id || undefined,
        text: args.text,
      });
      if (!hasConfirmedMessageId(res.data)) {
        throw new Error(res.data?.error || (res.data?.ok ? 'send_not_confirmed' : `http_${res.status}`));
      }
      return res.data;
    }

    if (name === 'wechat_send_media') {
      if (String(args.kind || '').toLowerCase() === 'voice') {
        throw new Error('voice_not_supported');
      }
      let toUserId = args.to_user_id || '';
      if (!toUserId) {
        const who = await relayCall('/whoami', 'GET');
        toUserId = who.data?.owner_user_id || '';
      }
      if (!toUserId) throw new Error('missing_to_user_id');

      const uploaded = await uploadMediaImpl({
        kind: args.kind,
        filePath: args.file_path,
        fileName: args.file_name || basename(args.file_path),
        toUserId,
        requestUploadUrl: async (payload) => {
          const r = await relayCall('/media/upload_url', 'POST', payload);
          if (!r.data?.ok) throw new Error(r.data?.error || `http_${r.status}`);
          return r.data;
        },
      });

      const endpoint = args.push ? '/push' : '/send';
      const res = await relayCall(endpoint, 'POST', {
        to_user_id: toUserId,
        text: args.text || undefined,
        items: [uploaded.item],
        ...(args.push ? {} : { context_token: args.context_token || '' }),
      });
      if (!hasConfirmedMessageId(res.data)) {
        throw new Error(res.data?.error || (res.data?.ok ? 'send_not_confirmed' : `http_${res.status}`));
      }
      return { ...res.data, uploaded_kind: uploaded.kind, rawsize: uploaded.rawsize };
    }

    if (name === 'wechat_list_pending_senders') {
      const store = new PendingSendersStore(pendingSendersFile);
      return { pending_senders: store.list() };
    }

    throw new Error(`unknown_tool:${name}`);
  }

  return async function handleJsonRpc(req) {
    const id = req?.id ?? null;
    const method = req?.method;
    if (typeof method === 'string' && method.startsWith('notifications/')) return null;
    if (req?.id === undefined && method === 'initialized') return null;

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
          serverInfo: { name: 'wechat-agent-bridge-mcp', version: '1.5.0' },
        },
      };
    }

    if (method === 'tools/list') {
      return { jsonrpc: '2.0', id, result: { tools: TOOL_DEFS } };
    }

    if (method === 'tools/call') {
      const toolName = req?.params?.name;
      const toolArgs = req?.params?.arguments || {};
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
      error: { code: -32601, message: `Method not found: ${method}` },
    };
  };
}

function main() {
  const binding = process.env.BINDING || 'default';
  const paths = resolveBindingPaths({ repoDir: REPO_ROOT, binding });
  const fileCfg = readNonSecretEnvFile(paths.envFile);
  const port = process.env.PORT || fileCfg.PORT || paths.defaultPort;
  const relayUrl = (process.env.RELAY_URL || process.env.WORKER_URL || fileCfg.RELAY_URL || `http://127.0.0.1:${port}`)
    .replace(/\/+$/, '');
  const token = process.env.RELAY_TOKEN?.trim()
    || (existsSync(paths.tokenFile) ? readFileSync(paths.tokenFile, 'utf8').trim() : '');

  if (!token) {
    console.error('wechat-agent-bridge MCP: RELAY_TOKEN env or .relay-token file is required');
    process.exit(1);
  }

  const handler = createMcpHandler({
    pendingSendersFile: paths.pendingSendersFile,
    relayCall: async (path, method = 'GET', body) => {
      const res = await fetch(`${relayUrl}${path}`, {
        method,
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        body: method === 'POST' ? JSON.stringify(body ?? {}) : undefined,
      });
      const data = await res.json().catch(() => null);
      return { status: res.status, data };
    },
  });

  // Serialize stdin request processing so stdout responses stay strictly ordered.
  let queue = Promise.resolve();
  const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
  rl.on('line', (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    queue = queue.then(async () => {
      let parsed;
      try {
        parsed = JSON.parse(trimmed);
      } catch {
        process.stdout.write(`${JSON.stringify({
          jsonrpc: '2.0',
          id: null,
          error: { code: -32700, message: 'Parse error' },
        })}\n`);
        return;
      }
      const reply = await handler(parsed);
      if (reply) process.stdout.write(`${JSON.stringify(reply)}\n`);
    }).catch((err) => {
      console.error('wechat-agent-bridge MCP error:', err?.message || err);
    });
  });
}

if (isMainModule(import.meta.url)) {
  main();
}
