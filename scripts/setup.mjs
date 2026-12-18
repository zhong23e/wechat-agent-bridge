#!/usr/bin/env node
// setup.mjs — One-command bootstrap, terminal QR login guide, owner binding,
// whitelist confirmation, multi-binding management, and ops CLI.
//
// Subcommands:
//   (default) / setup     Full interactive setup & launch
//   preflight             Check Node version, directories, and credential hygiene
//   doctor                Diagnose setup and the local relay without making changes
//   status / health       Inspect relay + login + pending senders + dead-letter
//   task-queue             Read the selected binding’s local file-task journal
//   login                 Interactive QR login + owner binding only
//   whitelist             Show current whitelist & pending unknown senders
//   approve <user_id>     Approve a pending sender into bridge.env ALLOWED_USER_IDS
//   bindings              List all configured multi-account bindings (zero secrets)
//   prune-media           Clean old/oversized decrypted media files
//   requeue [--list|--dry|--transfer|message_id|--all]  Inspect or explicitly redrive dead letters
//
// Options:
//   --binding <name>      Target binding name (default: "default")
//   --port <number>       Local relay loopback port (default: 8787)
//
// Security rules:
//   - RELAY_TOKEN is generated into .relay-token (mode 0600) and NEVER printed.
//   - bot_token is never returned or logged.
//   - QR codes are only issued on explicit operator invocation, never auto-reissued on expiry.

import { createHash, randomBytes } from 'node:crypto';
import { spawn } from 'node:child_process';
import {
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import { createInterface } from 'node:readline/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { bindingPortConflicts, listBindings, relayTokenCandidates, resolveBindingPaths, summarizeBindings } from '../src/bindings.mjs';
import { DeadLetterStore, inspectShutdownHolds, RequeueStore } from '../src/chunking.mjs';
import { deliveryDiagnostic } from '../src/delivery-receipt.mjs';
import { compareRelayBuild } from '../src/relay-build.mjs';
import { isSafeHttpEndpoint } from '../src/http-body.mjs';
import { MAX_FILE_TASK_JOURNAL_BYTES, MAX_FILE_TASK_RECORDS } from '../src/file-task-limits.mjs';
import {
  inspectInstanceLock,
  isMainModule,
  isSecretEnvKey,
  inspectCredentialPresence,
  readNonSecretEnvFile,
  readStableRegularText,
  safeChmod,
  writeFileAtomic,
} from '../src/fs-utils.mjs';
import { DEFAULT_WORKER_HEARTBEAT_AGE_MS, fileWorkerHeartbeatFile, inspectFileWorkerHeartbeat, pruneMediaDir } from '../src/ops.mjs';
import { renderQrTerminal } from '../src/qr-terminal.mjs';
import { PendingSendersStore, parseAllowlist } from './bridge.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(__dirname, '..');

// ---- pure/testable helpers ---------------------------------------------

export function ensureRelayToken(dir = REPO_ROOT) {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tokenFile = join(dir, '.relay-token');
  if (existsSync(tokenFile)) {
    const existing = readFileSync(tokenFile, 'utf8').trim();
    if (existing) {
      safeChmod(tokenFile, 0o600);
      return { token: existing, created: false, file: tokenFile };
    }
  }
  const token = randomBytes(32).toString('hex');
  writeFileAtomic(tokenFile, `${token}\n`, { mode: 0o600, dirMode: 0o700 });
  return { token, created: true, file: tokenFile };
}

export function writeWebhookSecret(filePath, secret) {
  if (!filePath) throw new Error('missing_webhook_secret_file');
  const trimmed = String(secret || '').trim();
  if (!trimmed) return null;
  writeFileAtomic(filePath, `${trimmed}\n`, { mode: 0o600, dirMode: 0o700 });
  return filePath;
}

export function runPreflight({ repoDir = REPO_ROOT, nodeVersion = process.versions.node } = {}) {
  const issues = [];
  const warnings = [];
  const major = Number(String(nodeVersion).split('.')[0]);
  if (!Number.isFinite(major) || major < 18) {
    issues.push(`Node.js >= 18 is required (found ${nodeVersion}).`);
  } else if (major < 20) {
    warnings.push(`Node.js ${nodeVersion} works, but Node.js >= 20 is recommended.`);
  }

  const requiredFiles = [
    'src/relay-core.mjs',
    'src/local-relay.mjs',
    'src/media.mjs',
    'src/bindings.mjs',
    'src/fs-utils.mjs',
    'src/qr-terminal.mjs',
    'scripts/bridge.mjs',
    'adapters/mcp-server.mjs',
  ];
  for (const rel of requiredFiles) {
    if (!existsSync(join(repoDir, rel))) {
      issues.push(`Missing required file: ${rel}`);
    }
  }

  const tokenFile = join(repoDir, '.relay-token');
  if (process.platform !== 'win32' && existsSync(tokenFile)) {
    const mode = statSync(tokenFile).mode & 0o777;
    if ((mode & 0o077) !== 0) {
      warnings.push(`.relay-token permissions are ${mode.toString(8)}; tightening to 600 is recommended.`);
    }
  }

  return { ok: issues.length === 0, nodeVersion, issues, warnings };
}

export function parseEnvFile(filePath) {
  if (!existsSync(filePath)) return {};
  const out = {};
  const lines = readFileSync(filePath, 'utf8').split(/\r?\n/);
  for (const raw of lines) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq === -1) continue;
    const k = line.slice(0, eq).trim();
    const v = line.slice(eq + 1).trim();
    if (k) out[k] = v;
  }
  return out;
}

export function writeBridgeEnv(filePath, config) {
  // Never store RELAY_TOKEN, bot_token, WEBHOOK_SECRET, or any secret key in bridge.env!
  const lines = [
    '# Generated by wechat-agent-bridge setup (non-secret runtime config)',
    '# Secrets stay in .relay-token / .webhook-secret (0600) and are never written here.',
  ];
  for (const [k, v] of Object.entries(config)) {
    if (isSecretEnvKey(k) || v === undefined || v === null) continue;
    lines.push(`${k}=${String(v).replace(/[\r\n]/g, '')}`);
  }
  writeFileAtomic(filePath, `${lines.join('\n')}\n`, { mode: 0o600, dirMode: 0o700 });
  return filePath;
}

export function approvePendingSender({ envFile, pendingFile, userId, ownerUserId = '' }) {
  if (!userId || typeof userId !== 'string') throw new Error('missing_user_id');
  const trimmed = userId.trim();
  const cfg = parseEnvFile(envFile);
  const current = parseAllowlist(cfg.ALLOWED_USER_IDS) || new Set();
  if (ownerUserId) current.add(ownerUserId);
  current.add(trimmed);
  cfg.ALLOWED_USER_IDS = [...current].join(',');
  writeBridgeEnv(envFile, cfg);
  const pending = new PendingSendersStore(pendingFile);
  let pendingCleanupUnavailable = pending.historyUnavailable;
  try { pending.remove(trimmed); } catch { pendingCleanupUnavailable = true; }
  return { allowed: [...current], ...(pendingCleanupUnavailable ? { pending_cleanup_unavailable: true } : {}) };
}

const setupSleep = (ms, { signal }) => delay(ms, undefined, { signal });

function setupDeadline(timeoutMs, now, sleep) {
  const deadline = now() + timeoutMs;
  const signal = AbortSignal.timeout(timeoutMs);
  const remaining = () => Math.max(0, deadline - now());
  return {
    signal,
    active: () => !signal.aborted && remaining() > 0,
    wait: (ms) => sleep(Math.min(ms, remaining()), { signal }),
  };
}

const manualQrVerification = '微信要求额外验证；不要把验证码发到聊天，本工具不会代你获取或补填验证码。请取消本次扫码并检查微信官方连接提示。';
const qrManualNextStep = {
  binded_redirect: '微信提示机器人已经绑定，没有签发新登录凭证。请保留并检查原有绑定。',
  verify_code_blocked: '微信验证尝试已被限制，请稍后再试；本工具不会自动刷新二维码。',
  need_verifycode: manualQrVerification,
  confirmed_but_need_verifycode: manualQrVerification,
};

export async function pollLoginUntilConfirmed({
  qrcode,
  checkStatus,
  timeoutMs = 300_000,
  intervalMs = 2000,
  onState = () => {},
  sleep = setupSleep,
  now = () => performance.now(),
}) {
  if (!qrcode) throw new Error('missing_qrcode');
  const { signal, active, wait } = setupDeadline(timeoutMs, now, sleep);
  let lastState = '';
  let redirectHost = '';
  try {
    while (active()) {
      const res = await checkStatus(qrcode, { redirectHost, signal });
      if (!active()) break;
      const state = String(res?.status || 'unknown').toLowerCase();
      if (state === 'scaned_but_redirect' && res?.redirect_host) {
        redirectHost = String(res.redirect_host).trim();
      }
      if (state !== lastState) {
        lastState = state;
        onState(state, res);
      }
      if (state === 'confirmed' && res?.logged_in) {
        return { ok: true, ...res };
      }
      if (state === 'expired' || state === 'canceled' || state === 'cancelled' || Object.hasOwn(qrManualNextStep, state)) {
        return { ok: false, status: state };
      }
      await wait(intervalMs);
    }
  } catch (error) {
    if (!signal.aborted) throw error;
  }
  return { ok: false, status: 'timeout' };
}

export async function waitForOwnerFirstMessage({
  pollOnce,
  readInbox,
  expectedOwnerId = '',
  timeoutMs = 120_000,
  intervalMs = 2000,
  sleep = setupSleep,
  now = () => performance.now(),
}) {
  const { signal, active, wait } = setupDeadline(timeoutMs, now, sleep);
  try {
    while (active()) {
      const p = await pollOnce({ signal });
      if (!active()) break;
      if (p?.ok) {
        const inbox = await readInbox({ signal });
        if (!active()) break;
        const msgs = Array.isArray(inbox?.messages) ? inbox.messages : [];
        if (msgs.length > 0) {
          const matched = expectedOwnerId
            ? msgs.find((m) => m.from_user_id === expectedOwnerId)
            : msgs[0];
          if (matched?.from_user_id) {
            return {
              ok: true,
              owner_user_id: matched.from_user_id,
              has_context_token: Boolean(matched.context_token),
              message_count: msgs.length,
            };
          }
        }
      }
      await wait(intervalMs);
    }
  } catch (error) {
    if (!signal.aborted) throw error;
  }
  return { ok: false, reason: 'timeout' };
}

function parseCliArgs(argv) {
  const opts = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const cur = argv[i];
    if (cur === '--help' || cur === '-h') { opts.help = true; continue; }
    if (cur.startsWith('--')) {
      const key = cur.slice(2);
      const next = argv[i + 1];
      if (!next || next === '-h' || next.startsWith('--')) opts[key] = true;
      else { opts[key] = next; i++; }
    } else {
      opts._.push(cur);
    }
  }
  return opts;
}

// ---- interactive runtime -----------------------------------------------

async function relayJson(relayUrl, token, path, method = 'GET', body, signal) {
  const headers = { 'content-type': 'application/json' };
  if (token) headers.authorization = `Bearer ${token}`;
  const res = await fetch(`${relayUrl}${path}`, {
    method,
    headers,
    body: method === 'POST' ? JSON.stringify(body ?? {}) : undefined,
    signal,
  });
  const data = await res.json().catch((error) => {
    if (signal?.aborted) throw error;
    return null;
  });
  return { status: res.status, data };
}

async function isRelayHealthy(relayUrl, { timeoutMs = 0, redirect = 'follow' } = {}) {
  const signal = timeoutMs > 0 ? AbortSignal.timeout(timeoutMs) : undefined;
  try {
    const res = await fetch(`${relayUrl}/health`, { signal, redirect });
    if (!res.ok) {
      void res.body?.cancel().catch(() => {});
      return { up: false, data: null, error: 'relay_http_' + res.status };
    }
    const data = await res.json();
    return data?.ok === true ? { up: true, data, error: null }
      : { up: false, data: null, error: 'relay_invalid_response' };
  } catch (error) {
    const reason = signal?.aborted ? 'relay_timeout'
      : error instanceof SyntaxError ? 'relay_invalid_response'
      : error?.cause?.code === 'ECONNREFUSED' ? 'relay_connection_refused' : 'relay_unreachable';
    return { up: false, data: null, error: reason };
  }
}

async function ensureLocalRelayRunning({ repoDir, binding, port, stateDir, logDir }) {
  const relayUrl = `http://127.0.0.1:${port}`;
  const first = await isRelayHealthy(relayUrl, { timeoutMs: 2500 });
  if (first.up) return { started: false, relayUrl, health: first.data };
  // A timeout, unexpected response, or other transport error is not proof
  // the port is free. Do not launch another relay over an existing listener.
  if (first.error !== 'relay_connection_refused') {
    throw new Error('Port ' + port + ' did not report a healthy relay (' + first.error
      + '); no new process was started. Check the existing listener or choose another port.');
  }

  mkdirSync(logDir, { recursive: true, mode: 0o700 });
  const child = spawn(process.execPath, [join(repoDir, 'src', 'local-relay.mjs')], {
    cwd: repoDir,
    detached: true,
    windowsHide: true,
    stdio: 'ignore',
    env: {
      ...process.env,
      BINDING: binding,
      PORT: String(port),
      RELAY_STATE_DIR: stateDir,
      MUSE_WECHAT_RELAY_DIR: repoDir,
    },
  });
  let childError = false;
  child.once('error', () => { childError = true; });
  child.unref();

  const deadline = performance.now() + 5000;
  let ready = false;
  let lastFailure = 'relay_connection_refused';
  try {
    while (!childError && child.exitCode === null && child.signalCode === null && performance.now() < deadline) {
      await new Promise(r => setTimeout(r, Math.min(250, Math.max(1, deadline - performance.now()))));
      const remaining = Math.floor(deadline - performance.now());
      if (remaining < 1 || childError || child.exitCode !== null || child.signalCode !== null) break;
      const check = await isRelayHealthy(relayUrl, { timeoutMs: Math.min(750, remaining) });
      if (check.up && !childError && child.exitCode === null && child.signalCode === null) {
        writeFileSync(join(logDir, 'local-relay.pid'), `${child.pid}\n`, { mode: 0o600 });
        ready = true;
        return { started: true, pid: child.pid, relayUrl, health: check.data };
      }
      if (check.error) lastFailure = check.error;
    }
    if (childError || child.exitCode !== null || child.signalCode !== null) lastFailure = 'relay_child_exited';
    throw new Error(`local-relay failed to become healthy on ${relayUrl} (${lastFailure})`);
  } finally {
    // The healthy-existing-listener path returns above. Only this child was
    // launched by this invocation and can be cleaned up here.
    if (!ready && Number.isInteger(child.pid) && child.exitCode === null && child.signalCode === null) {
      try { child.kill(); } catch { /* the child may already have exited */ }
    }
  }
}

function waitForBridgeStartup(child) {
  return new Promise(resolve => {
    const exited = () => finish('bridge_child_exited');
    const ready = (message) => {
      if (message?.type === 'wechat_bridge_ready') finish(null);
    };
    const timer = setTimeout(() => finish('bridge_start_timeout'), 5000);
    function finish(result) {
      clearTimeout(timer);
      child.off('message', ready);
      child.off('exit', exited);
      child.off('disconnect', exited);
      resolve(result);
    }
    child.on('message', ready);
    child.once('exit', exited);
    child.once('disconnect', exited);
    // Retain the error listener until the child is detached or finishes cleanup.
    child.once('error', exited);
  });
}

async function startBridgeDetached({ repoDir, binding, envConfig, logDir }) {
  mkdirSync(logDir, { recursive: true, mode: 0o700 });
  const child = spawn(process.execPath, [join(repoDir, 'scripts', 'bridge.mjs')], {
    cwd: repoDir,
    detached: true,
    windowsHide: true,
    stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
    env: {
      ...process.env,
      ...envConfig,
      BINDING: binding,
      MUSE_WECHAT_RELAY_DIR: repoDir,
    },
  });
  let initialized = false;
  try {
    const failure = await waitForBridgeStartup(child);
    if (failure || child.exitCode !== null || child.signalCode !== null) {
      throw new Error('Bridge did not initialize for binding ' + binding + ' (' + (failure || 'bridge_child_exited') + ').');
    }
    writeFileAtomic(join(logDir, 'bridge.pid'), String(child.pid) + '\n');
    initialized = true;
    return { pid: child.pid };
  } finally {
    if (child.connected) child.disconnect();
    if (!initialized && Number.isInteger(child.pid) && child.exitCode === null && child.signalCode === null) {
      try { child.kill(); } catch { /* only this invocation's child is eligible */ }
    }
    child.unref();
  }
}

async function interactiveLoginAndBind({ rl, relayUrl, token }) {
  const whoBefore = await relayJson(relayUrl, token, '/whoami');
  if (whoBefore.data?.logged_in) {
    console.log(`\n[登录状态] 已登录（bot 尾号: ${whoBefore.data.bot_tail || '未知'}，主人 ID: ${whoBefore.data.owner_user_id || '待绑定'}）`);
    const reuse = (await rl.question('保留当前登录态？[Y/n]: ')).trim().toLowerCase();
    if (!reuse || reuse === 'y' || reuse === 'yes') {
      return { ownerUserId: whoBefore.data.owner_user_id || '', botTail: whoBefore.data.bot_tail || '' };
    }
  }

  console.log('\n[步骤 1/3] 申请微信 ClawBot 登录二维码...');
  const qrRes = await relayJson(relayUrl, token, '/login/qr', 'POST', {});
  if (!qrRes.data?.ok || !qrRes.data?.qrcode) {
    throw new Error(`获取二维码失败: ${qrRes.data?.error || qrRes.status}`);
  }
  const qrcode = qrRes.data.qrcode;
  const qrContent = qrRes.data.qrcode_img_content || '';

  console.log('\n请使用【你本人的微信】扫码登录（二维码有效期约 300 秒）：');
  if (qrContent) {
    try {
      console.log('');
      console.log(renderQrTerminal(qrContent));
      console.log('');
    } catch { /* fallback to URL only */ }
    console.log(`  扫码链接: ${qrContent}`);
  }
  console.log('  提示：确认登录后状态为瞬态，脚本已开始持续轮询，请勿关闭窗口。');

  const loginResult = await pollLoginUntilConfirmed({
    qrcode,
    checkStatus: async (q, { redirectHost, signal }) => {
      const qs = new URLSearchParams({ qrcode: q });
      if (redirectHost) qs.set('redirect_host', redirectHost);
      const r = await relayJson(relayUrl, token, `/login/status?${qs}`, 'GET', undefined, signal);
      return r.data;
    },
    onState: (state, res) => {
      if (state === 'wait') console.log('  -> 等待扫码...');
      else if (state === 'scaned' || state === 'scanned') console.log('  -> 已扫码，请在手机微信上点确认...');
      else if (state === 'scaned_but_redirect') console.log(`  -> 已扫码（跨机房重定向至 ${res?.redirect_host || '目标节点'}），等待手机确认...`);
      else if (state === 'confirmed') console.log('  -> 登录成功！会话已安全落盘（bot_token 不输出）。');
      else console.log(`  -> 状态更新: ${state}`);
    },
  });

  if (!loginResult.ok) {
    const nextStep = qrManualNextStep[loginResult.status] || '请按需重新运行本次登录命令。';
    throw new Error(`扫码未完成（状态: ${loginResult.status}）。${nextStep}`);
  }

  let ownerUserId = loginResult.ilink_user_id || '';
  const botTail = loginResult.bot_tail || '';
  console.log(`\n[步骤 2/3] 主人绑定验证（bot 尾号: ${botTail || '未知'}）`);
  console.log('现在请用你的微信给刚绑定的 ClawBot 发一条任意文字（如“你好”），用于：');
  console.log('  1) 验证入站链路通畅；2) 缓存 context_token 以支持主动推送 (/push)。');
  const doWait = (await rl.question('现在等待首条微信消息？[Y/n]: ')).trim().toLowerCase();
  if (!doWait || doWait === 'y' || doWait === 'yes') {
    console.log('  正在等待你的首条微信消息（最多 120 秒）...');
    const bound = await waitForOwnerFirstMessage({
      pollOnce: async ({ signal }) => (await relayJson(relayUrl, token, '/poll', 'POST', { peek: true, timeout_ms: 1000 }, signal)).data,
      readInbox: async ({ signal }) => (await relayJson(relayUrl, token, '/inbox', 'GET', undefined, signal)).data,
      expectedOwnerId: ownerUserId,
      timeoutMs: 120_000,
    });
    if (bound.ok) {
      if (!ownerUserId) ownerUserId = bound.owner_user_id;
      console.log(`  -> 主人绑定已确认！owner_user_id=${ownerUserId}，context_token=${bound.has_context_token ? '已缓存' : '未捕获'}`);
    } else {
      console.log('  -> 等待超时，可稍后发消息再验证主动推送。');
    }
  }

  return { ownerUserId, botTail };
}

const BINDING_SCOPE_HOLDS = new Set(['retry_binding_changed', 'retry_binding_unverified', 'inbound_binding_changed', 'reply_binding_changed', 'file_task_route_conflict']);
const DEAD_LETTER_CATEGORIES = new Set([
  ...BINDING_SCOPE_HOLDS,
  'max_retries_exceeded', 'send_not_confirmed', 'not_logged_in', 'session_expired',
  'no_context_token', 'voice_not_supported', 'file_context_unverified', 'binding_scope_changed',
  'upstream_timeout', 'upstream_unreachable', 'webhook_delivery_unknown', 'webhook_output_refused', 'webhook_input_too_large', 'webhook_accepted_result_unresolved',
  'wechat_delivery_unknown', 'wechat_delivery_partial', 'webhook_bundle_not_delivered', 'webhook_media_not_delivered',
]);

function safeDiagnosticId(value) {
  if (Number.isSafeInteger(value) && value >= 0) return String(value);
  return typeof value === 'string' && /^[0-9]{1,30}$/.test(value) ? value : null;
}

function deadLetterDiagnostic(item) {
  const message = item?.message;
  const reason = typeof item?.reason === 'string' ? item.reason.replace(/^send failed: /, '') : '';
  const progress = item?.delivery;
  const delivery = ['webhook_bundle','webhook_media'].includes(progress?.mode) && Number.isSafeInteger(progress.confirmed_parts)
    && Number.isSafeInteger(progress.planned_parts) && progress.confirmed_parts >= 0 && progress.confirmed_parts < progress.planned_parts
    ? { mode: progress.mode, confirmed_parts: progress.confirmed_parts, planned_parts: progress.planned_parts } : null;
  return {
    message_id: safeDiagnosticId(message?.message_id),
    failed_at: Number.isSafeInteger(item?.failed_at) && item.failed_at >= 0 ? item.failed_at : null,
    attempts: Number.isSafeInteger(message?._attempts) && message._attempts >= 0 ? message._attempts : null,
    category: DEAD_LETTER_CATEGORIES.has(reason) || /^webhook_http_4[0-9]{2}$/.test(reason) ? reason : 'unclassified',
    ...(delivery ? { delivery } : {}),
  };
}

const HELD_DELIVERIES = new Set([
  'webhook_delivery_unknown', 'webhook_output_refused', 'webhook_accepted_result_unresolved', 'wechat_delivery_unknown', 'wechat_delivery_partial', 'webhook_bundle_not_delivered', 'webhook_media_not_delivered', 'send_not_confirmed',
]);
function beginRequeueTransfer(file, items) {
  const tmp = file + '.' + randomBytes(8).toString('hex') + '.tmp';
  try {
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    writeFileSync(tmp, JSON.stringify({ version: 1, items }), { flag: 'wx', mode: 0o600 });
    // An earlier or concurrent attempt must be reconciled, never overwritten.
    try { linkSync(tmp, file); }
    catch (error) {
      if (error.code === 'EEXIST') throw new Error('requeue_transfer_pending');
      throw error;
    }
  } catch (error) {
    if (error.message === 'requeue_transfer_pending') throw error;
    throw new Error('requeue_transfer_unavailable');
  } finally {
    try { unlinkSync(tmp); } catch { /* absent or already isolated */ }
  }
}

function readLocalEvidence(file, missing, maxBytes = 32 * 1024 * 1024) {
  try {
    const info = lstatSync(file);
    if (!info.isFile() || info.size > maxBytes) return null;
    const contents = readStableRegularText(file, maxBytes, { fatalUtf8: true });
    return contents === null ? null : JSON.parse(contents);
  } catch (error) {
    return error.code === 'ENOENT' ? missing : null;
  }
}

function messageFingerprint(message) {
  if (!message || typeof message !== 'object' || Array.isArray(message)) return null;
  const { _attempts, ...rest } = message; // Enqueue resets attempts but leaves the payload intact.
  return createHash('sha256').update(JSON.stringify(rest)).digest('hex');
}

function evidenceIndex(value, pick) {
  if (!Array.isArray(value)) return null;
  const fingerprints = value.map(row => messageFingerprint(pick(row)));
  return fingerprints.includes(null) ? null : new Set(fingerprints);
}

function inspectRequeueTransfer(paths, file) {
  const saved = readLocalEvidence(file, undefined);
  const report = { binding: paths.name, requeue_transfer_pending: saved !== undefined, items: [] };
  if (saved === undefined) return report;
  if (saved?.version !== 1 || !Array.isArray(saved.items) || saved.items.length > 500
      || saved.items.some(row => !messageFingerprint(row?.message))) {
    return { ...report, details: 'unavailable' };
  }
  const source = evidenceIndex(readLocalEvidence(paths.deadLetterFile, []), row => row?.message);
  const dest = evidenceIndex(readLocalEvidence(paths.requeueFile, []), row => row);
  const limit = 20;
  return { ...report, item_count: saved.items.length, ...(saved.items.length > limit ? { truncated: true } : {}),
    items: saved.items.slice(0, limit).map(row => {
      const id = messageFingerprint(row.message);
      return { ...deadLetterDiagnostic(row), in_dead_letter: source?.has(id) ?? null, in_requeue: dest?.has(id) ?? null };
    }),
  };
}

const REQUEUE_OPTIONS = new Set(['_', 'binding', 'port', 'list', 'dry', 'transfer', 'all', 'dispatch', 'review-dispatch', 'shutdown-holds']);
function requeueSelection(opts) {
  const id = opts._[1];
  const review = opts['review-dispatch'];
  const flags = ['list', 'dry', 'transfer', 'all', 'dispatch', 'shutdown-holds'].filter(key => key in opts);
  if (Object.keys(opts).some(key => !REQUEUE_OPTIONS.has(key)) || opts._.length > 2
      || flags.some(key => opts[key] !== true) || flags.length > 1 || (id !== undefined && flags.length)
      || (review !== undefined && (typeof review !== 'string' || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(review)
        || flags.length || id !== undefined))
      || (id !== undefined && !/^[A-Za-z0-9_.:-]{1,128}$/.test(id))
      || (opts.binding !== undefined && typeof opts.binding !== 'string')
      || (opts.port !== undefined && typeof opts.port !== 'string')) {
    throw new Error('Use requeue --list, --transfer, --dispatch, --review-dispatch <id>, --shutdown-holds, <message-id>, or --all.');
  }
  return { preview: id === undefined && opts.all !== true, transfer: opts.transfer === true, targetId: id ?? null,
    dispatch: opts.dispatch === true, review: review?.toLowerCase() ?? '', shutdownHolds: opts['shutdown-holds'] === true };
}

const PRUNE_OPTIONS = new Set(['_', 'binding', 'days', 'max-mb', 'dry', 'dry-run']);
function pruneOptions(opts) {
  const usage = 'Use prune-media [--binding <name>] [--days <number>] [--max-mb <number>] [--dry-run].';
  if (Object.keys(opts).some(key => !PRUNE_OPTIONS.has(key)) || opts._.length !== 1
      || (opts.binding !== undefined && typeof opts.binding !== 'string')
      || ['dry', 'dry-run'].some(key => key in opts && opts[key] !== true)) {
    throw new Error(usage);
  }
  function limit(key, fallback, multiplier) {
    const raw = opts[key];
    if (raw === undefined) return fallback;
    const value = typeof raw === 'string' && raw.trim() ? Number(raw) : NaN;
    if (!Number.isFinite(value) || value < 0 || value * multiplier > Number.MAX_SAFE_INTEGER) {
      throw new Error(usage);
    }
    return value;
  }
  return {
    maxAgeDays: limit('days', 7, 86_400_000),
    maxBytes: limit('max-mb', 500, 1024 * 1024) * 1024 * 1024,
    dryRun: opts.dry === true || opts['dry-run'] === true,
  };
}

function doctorOptions(opts) {
  const port = opts.port === undefined ? 8787 : Number(opts.port);
  if (opts._.length !== 1 || Object.keys(opts).some(key => !['_', 'binding', 'port', 'require-bridge', 'require-bridge-poll', 'require-worker-heartbeat', 'share', 'verify-relay-build'].includes(key))
      || (opts.binding !== undefined && typeof opts.binding !== 'string')
      || (opts.port !== undefined && (typeof opts.port !== 'string' || !/^\d+$/.test(opts.port)))
      || !Number.isInteger(port) || port < 1 || port > 65535
      || ['require-bridge', 'require-bridge-poll', 'require-worker-heartbeat', 'share', 'verify-relay-build'].some(key => key in opts && opts[key] !== true)) {
    throw new Error('Invalid doctor arguments. Use doctor [--binding <name>] [--port <number>] [--require-bridge] [--require-bridge-poll] [--require-worker-heartbeat] [--verify-relay-build] [--share].');
  }
  const requireBridgePoll = opts['require-bridge-poll'] === true;
  return { requireBridge: opts['require-bridge'] === true || requireBridgePoll, requireBridgePoll, share: opts.share === true,
    requireWorkerHeartbeat: opts['require-worker-heartbeat'] === true, verifyRelayBuild: opts['verify-relay-build'] === true };
}

function inspectBridgePoll(paths, lockState) {
  const report = (state, age = null) => ({ state, last_success_age_ms: age });
  if (lockState !== 'pid_present') return report('not_checked');
  const lock = readLocalEvidence(paths.bridgeLockFile, undefined, 4096);
  const watchdog = readLocalEvidence(paths.watchdogFile, undefined, 16384);
  if (lock === null || watchdog === null) return report('unavailable');
  const instance = watchdog?.bridge_instance;
  if (!Number.isSafeInteger(lock?.pid) || lock.pid < 1 || !Number.isSafeInteger(lock.started_at) || lock.started_at < 1
      || instance?.pid !== lock.pid || instance.started_at !== lock.started_at) return report('not_observed');
  const now = Date.now();
  const success = Number.isSafeInteger(watchdog.last_ok_at) && watchdog.last_ok_at >= lock.started_at && watchdog.last_ok_at <= now
    ? now - watchdog.last_ok_at : null;
  if (typeof watchdog.last_error === 'string' && watchdog.last_error) return report('failing', success);
  if (success === null) return report('not_observed');
  return report(success <= 120_000 ? 'recent' : 'stale', success);
}

async function inspectDoctor(paths, cfg, fallbackRelayUrl, { requireBridge, requireBridgePoll, requireWorkerHeartbeat, verifyRelayBuild }) {
  const rawAdapter = (process.env.ADAPTER || cfg.ADAPTER || '').trim().toLowerCase();
  const adapter = ['file', 'webhook', 'muse', 'mcp'].includes(rawAdapter) ? rawAdapter : null;
  let configuration = adapter ? 'configured' : rawAdapter ? 'invalid_adapter' : 'missing_adapter';
  if (adapter === 'webhook' && !isSafeHttpEndpoint(process.env.WEBHOOK_URL || cfg.WEBHOOK_URL || '', { allowQuery: true })) {
    configuration = 'invalid_webhook_url';
  }
  const tokenFiles = adapter && adapter !== 'mcp' ? relayTokenCandidates(paths, REPO_ROOT) : [paths.tokenFile];
  const presence = inspectCredentialPresence(process.env.RELAY_TOKEN, tokenFiles);
  const token = presence === 'environment_present' || presence === 'file_present' ? 'present' : presence;
  const preflight = runPreflight();
  let localTarget = null;
  const configuredTarget = process.env.RELAY_URL || process.env.WORKER_URL || cfg.RELAY_URL
    || (rawAdapter || cfg.PORT ? fallbackRelayUrl : '');
  if (configuredTarget && !isSafeHttpEndpoint(configuredTarget)) {
    if (configuration === 'configured') configuration = 'invalid_relay_url';
  } else if (configuredTarget) {
    const target = new URL(configuredTarget);
    if (['127.0.0.1', '[::1]'].includes(target.hostname)) localTarget = target.href.replace(/\/+$/, '');
  }
  const probe = localTarget ? await isRelayHealthy(localTarget, { timeoutMs: 2500, redirect: 'manual' }) : null;
  const relay = probe?.up ? 'online' : probe?.error || 'relay_not_probed';
  const relayBuild = verifyRelayBuild ? (probe?.up ? compareRelayBuild(probe.data.relay_build) : 'not_checked') : undefined;
  const login = probe?.up ? probe.data.logged_in === true ? 'logged_in'
    : probe.data.logged_in === false ? 'logged_out' : 'unknown' : 'not_checked';
  const bridgeLock = adapter && adapter !== 'mcp' ? inspectInstanceLock(paths.bridgeLockFile) : 'not_applicable';
  const bridgePoll = requireBridgePoll ? inspectBridgePoll(paths, bridgeLock) : null;
  const worker = requireWorkerHeartbeat ? (adapter === 'file' ? inspectFileWorkerHeartbeat(paths.runDir) : { state: 'not_applicable' }) : null;
  const workerHeartbeat = worker ? { state: worker.state, age_ms: worker.age_ms ?? null } : null;
  let nextStep = 'ready_for_agent_test';
  if (!preflight.ok) nextStep = 'run_preflight';
  else if (configuration !== 'configured') nextStep = 'check_bridge_configuration';
  else if (!localTarget) nextStep = 'check_remote_relay_separately';
  else if (relay !== 'online') nextStep = 'check_local_relay';
  else if (token !== 'present') nextStep = 'check_relay_token';
  else if (login === 'logged_out') nextStep = 'login_manually';
  else if (login !== 'logged_in') nextStep = 'check_relay_login';
  else if (relayBuild === 'different') nextStep = 'check_running_relay_copy';
  else if (relayBuild === 'not_reported' || relayBuild === 'local_unavailable') nextStep = 'check_relay_build_support';
  else if (requireBridge && adapter === 'mcp') nextStep = 'check_mcp_client';
  else if (requireBridge && ['missing', 'stale'].includes(bridgeLock)) nextStep = 'start_bridge';
  else if (requireBridge && bridgeLock !== 'pid_present') nextStep = 'check_bridge_lock';
  else if (bridgePoll && bridgePoll.state !== 'recent') nextStep = 'check_bridge_poll';
  else if (workerHeartbeat?.state === 'not_applicable') nextStep = 'check_file_worker_adapter';
  else if (workerHeartbeat && workerHeartbeat.state !== 'fresh') nextStep = 'check_file_worker_heartbeat';
  return { ok: nextStep === 'ready_for_agent_test', binding: paths.name, adapter, configuration,
    preflight: preflight.ok, relay, login, token, bridge_lock: bridgeLock, next_step: nextStep,
    ...(relayBuild ? { relay_build: relayBuild } : {}), ...(bridgePoll ? { bridge_poll: bridgePoll } : {}),
    ...(workerHeartbeat ? { worker_heartbeat: workerHeartbeat } : {}) };
}

function supportReport(paths, report) {
  const { ok, adapter, configuration, preflight, relay, login, bridge_lock, next_step } = report;
  let fileTasks = { source: 'not_applicable' };
  if (adapter === 'file') {
    const local = taskQueueReport(paths, { limit: 1, receipt: '' });
    fileTasks = { source: local.source, ...(local.ok ? { total: local.total, counts: local.counts } : {}) };
  }
  const letters = readLocalEvidence(paths.deadLetterFile, undefined);
  let deadLetters = { source: 'unavailable' };
  if (letters === undefined) deadLetters = { source: 'not_created', total: 0, counts: {} };
  else if (Array.isArray(letters) && letters.length <= 500) {
    const counts = {};
    for (const entry of letters) {
      const { category } = deadLetterDiagnostic(entry);
      counts[category] = (counts[category] ?? 0) + 1;
    }
    deadLetters = { source: 'local_journal', total: letters.length, counts };
  }
  return { ok, report_version: 1,
    runtime: { node: process.versions.node, platform: process.platform, arch: process.arch },
    checks: { adapter, configuration, preflight, relay, login, bridge_lock, next_step,
      ...(report.relay_build ? { relay_build: report.relay_build } : {}),
      ...(report.bridge_poll ? { bridge_poll: report.bridge_poll } : {}),
      ...(report.worker_heartbeat ? { worker_heartbeat: report.worker_heartbeat } : {}) },
    queues: { file_tasks: fileTasks, dead_letters: deadLetters },
  };
}

function mcpLaunchConfig(paths, { absoluteNode = false } = {}) {
  return { mcpServers: {
    ['wechat-' + paths.name]: {
      command: absoluteNode ? process.execPath : 'node',
      args: [join(REPO_ROOT, 'adapters', 'mcp-server.mjs')],
      env: { BINDING: paths.name },
    },
  } };
}

const SETUP_COMMANDS = new Set([
  'setup', 'preflight', 'doctor', 'status', 'health', 'task-queue', 'worker-heartbeat', 'mcp-config', 'login', 'whitelist', 'approve', 'bindings', 'prune-media', 'requeue',
]);
const SETUP_USAGE = [
  'Usage: node scripts/setup.mjs [command] [--binding <name>] [--port <number>]',
  'Commands: setup, preflight, doctor, status, health, login, whitelist, approve <user_id>,',
  '          bindings [--share | --conflicts], task-queue, prune-media, requeue',
  '          task-queue --receipt <id> [--wait <seconds> | --claim-state]',
  '          task-queue --claims [--ages] [--binding <name>]',
  '          worker-heartbeat [--binding <name>] [--check [--max-age 1-600] [--wait 1-90]]',
  '          mcp-config [--binding <name>] [--absolute-node]',
  'With no command, setup starts the interactive wizard. Use --help for this list.',
].join('\n');

const doctorUsage = [
  'Usage: npm run doctor -- [--binding <name>] [--port <number>] [--require-bridge] [--require-bridge-poll]',
  '       [--require-worker-heartbeat] [--verify-relay-build] [--share]',
  'Readiness checks may contact the local relay, but do not start it. Use --share for a redacted report.',
].join('\n');
const healthUsage = [
  'Usage: npm run health -- [--binding <name>] [--port <number>]',
  'Read the configured local relay and login status. Use doctor --share for a redacted report.',
].join('\n');
const SETUP_COMMAND_HELP = new Map([
  ['doctor', doctorUsage],
  ['status', healthUsage], ['health', healthUsage],
  ['task-queue', [
    'Usage: npm run task-queue -- [--binding <name>] [--state <state|active|attention>] [--limit 1-50] [--since <1m-30d>]',
    '       --receipt F-0123456789 [--wait 1-600 | --claim-state | --reply-file-state | --brief [en|zh] | --share]',
    '       --timings [--since <1m-30d>] [--share] | --claims [--ages] | --require-no-active [--wait 1-600]',
    'Add --watch to a list or a supported single-receipt view. This local observer never sends or retries.',
    'An empty snapshot does not guarantee a safe restart or that a worker has stopped.',
  ].join('\n')],
  ['worker-heartbeat', [
    'Usage: npm run worker-heartbeat -- [--binding <name>] [--check [--max-age 1-600] [--wait 1-90]]',
    'Without --check this records a local worker signal. A fresh signal does not prove a model is online.',
  ].join('\n')],
  ['requeue', [
    'Usage: npm run requeue -- [--binding <name>] [--list | --transfer | --dispatch | --shutdown-holds]',
    'Inspect first. Do not replay unknown outcomes. A reviewed dispatch is archived, not sent again.',
    'A known eligible message ID, or --all, can queue inspected failures and changes local state.',
  ].join('\n')],
]);

function validateSetupMutation(cmd, opts) {
  if (!['setup', 'login', 'approve'].includes(cmd)) return;
  const positional = cmd === 'approve' ? 2 : 1;
  const validPort = opts.port === undefined || (typeof opts.port === 'string'
    && /^\d+$/.test(opts.port) && Number(opts.port) >= 1 && Number(opts.port) <= 65535);
  if (Object.keys(opts).some(key => !['_', 'binding', 'port'].includes(key))
      || (opts.binding !== undefined && (typeof opts.binding !== 'string' || !opts.binding.trim()))
      || !validPort || (cmd === 'setup' ? opts._.length > positional : opts._.length !== positional)
      || (cmd === 'approve' && !opts._[1].trim())) {
    throw new Error('Invalid ' + cmd + ' arguments. Run node scripts/setup.mjs --help.');
  }
}

const TASK_QUEUE_STATES = new Set([
  'waiting', 'running', 'ready', 'preparing', 'sending', 'confirmed', 'failed',
  'unknown', 'expired', 'superseded', 'stopped', 'canceled',
]);
const TASK_QUEUE_AWAITING = new Set(['waiting', 'running', 'ready']);
const TASK_QUEUE_GROUPS = new Map([
  ['active', new Set([...TASK_QUEUE_AWAITING, 'preparing', 'sending'])],
  ['attention', new Set(['failed', 'unknown', 'expired'])],
]);

async function localWorkerHeartbeat(paths, opts) {
  const usage = 'Use worker-heartbeat [--binding <name>] [--check [--max-age 1-600] [--wait 1-90]].';
  const check = opts.check === true;
  const wait = opts.wait;
  const range = opts['max-age'];
  const seconds = range === undefined ? DEFAULT_WORKER_HEARTBEAT_AGE_MS / 1000 : Number(range);
  if (opts._.length !== 1 || Object.keys(opts).some(key => !['_', 'binding', 'check', 'max-age', 'wait'].includes(key))
      || (opts.binding !== undefined && (typeof opts.binding !== 'string' || !opts.binding.trim()))
      || ('check' in opts && !check) || (wait !== undefined && (!check || typeof wait !== 'string' || !/^\d{1,2}$/.test(wait) || Number(wait)<1 || Number(wait)>90))
      || (range !== undefined && (!check || typeof range !== 'string'
        || !/^\d{1,3}$/.test(range) || seconds < 1 || seconds > 600))) throw new Error(usage);
  const file = fileWorkerHeartbeatFile(paths.runDir);
  const now = Date.now();
  const report = { binding: paths.name };
  if (!check) {
    try {
      if (!lstatSync(join(paths.runDir, 'file-delivery')).isDirectory()) throw new Error();
    } catch { throw new Error('file_worker_binding_not_initialized'); }
    try { writeFileAtomic(file, JSON.stringify({ version: 1, reported_at_ms: now })); }
    catch { throw new Error('file_worker_heartbeat_write_unavailable'); }
    return { ok: true, ...report, state: 'reported_locally' };
  }
  const end = performance.now() + Number(wait ?? 0) * 1000;
  for (;;) {
    const state = inspectFileWorkerHeartbeat(paths.runDir, { maxAgeMs: seconds * 1000 });
    if (state.ok || wait === undefined) return { ...report, ...state };
    const remaining = end - performance.now();
    if (remaining <= 0) return { ...report, ...state, wait_timed_out: true };
    await delay(Math.min(250, remaining));
  }
}

function taskQueueOptions(opts) {
  const raw = opts.limit;
  const receipt = opts.receipt;
  const brief = opts.brief === true ? 'en' : opts.brief;
  const filter = typeof opts.state === 'string' ? opts.state.toLowerCase() : opts.state;
  const limit = raw === undefined ? 10 : Number(raw);
  const waitSeconds = opts.wait === undefined ? 0 : Number(opts.wait);
  const since = typeof opts.since === 'string' && /^(\d{1,5})([mhd])$/i.exec(opts.since);
  const sinceMs = opts.since === undefined ? 0
    : since ? Number(since[1]) * { m: 60_000, h: 3_600_000, d: 86_400_000 }[since[2].toLowerCase()] : NaN;
  if (opts._.length !== 1 || Object.keys(opts).some(key => !['_', 'binding', 'limit', 'receipt', 'timings', 'state', 'watch', 'since', 'wait', 'claim-state', 'claims', 'ages', 'require-no-active', 'brief', 'share', 'reply-file-state'].includes(key))
      || (opts.binding !== undefined && typeof opts.binding !== 'string')
      || (receipt !== undefined && (typeof receipt !== 'string' || !/^F-[0-9A-F]{10}$/i.test(receipt) || raw !== undefined))
      || ('timings' in opts && (opts.timings !== true || receipt !== undefined || raw !== undefined || 'watch' in opts))
      || ('watch' in opts && opts.watch !== true)
      || ('share' in opts && (opts.share !== true || (!receipt && opts.timings !== true)
        || Object.keys(opts).some(key => !(opts.timings === true ? ['_', 'binding', 'timings', 'since', 'share']
          : ['_', 'binding', 'receipt', 'share']).includes(key))))
      || ('reply-file-state' in opts && (opts['reply-file-state'] !== true || !receipt
        || Object.keys(opts).some(key => !['_', 'binding', 'receipt', 'reply-file-state'].includes(key))))
      || ('brief' in opts && (!receipt || !['en','zh'].includes(brief)
        || Object.keys(opts).some(key => !['_', 'binding', 'receipt', 'brief', 'watch'].includes(key))))
      || ('claims' in opts && (opts.claims !== true
        || ['limit', 'state', 'receipt', 'timings', 'watch', 'since', 'wait', 'claim-state'].some(key => key in opts)))
      || ('ages' in opts && (opts.ages !== true || opts.claims !== true))
      || ('require-no-active' in opts && (opts['require-no-active'] !== true
        || Object.keys(opts).some(key => !['_', 'binding', 'require-no-active', 'wait'].includes(key))))
      || ('claim-state' in opts && (opts['claim-state'] !== true || receipt === undefined || 'wait' in opts))
      || ('wait' in opts && ((receipt === undefined && opts['require-no-active'] !== true) || 'watch' in opts || typeof opts.wait !== 'string'
        || !/^\d{1,3}$/.test(opts.wait) || waitSeconds < 1 || waitSeconds > 600))
      || ('since' in opts && (receipt !== undefined || !Number.isSafeInteger(sinceMs) || sinceMs < 60_000 || sinceMs > 30 * 86_400_000))
      || (filter !== undefined && (receipt !== undefined || 'timings' in opts
        || (!TASK_QUEUE_GROUPS.has(filter) && !TASK_QUEUE_STATES.has(filter))))
      || (raw !== undefined && (typeof raw !== 'string' || !/^\d+$/.test(raw)))
      || !Number.isInteger(limit) || limit < 1 || limit > 50) {
    throw new Error('Use task-queue [--binding <name>] [[--state active|attention|state] [--limit 1-50] | --receipt F-<10 hex digits> [--wait 1-600 | --claim-state | --reply-file-state | --brief [en|zh] | --share] | --timings [--share] | --claims [--ages]] [--watch] [--since 1m-30d], or task-queue [--binding <name>] --require-no-active [--wait 1-600].');
  }
  return { limit, receipt: receipt?.toUpperCase() ?? '', timingSummary: opts.timings === true, filter, watch: opts.watch === true, sinceMs, waitSeconds,
    claimState: opts['claim-state'] === true, claimSummary: opts.claims === true, claimAges: opts.ages === true, replyFileState: opts['reply-file-state'] === true, brief, share: opts.share === true, requireNoActive: opts['require-no-active'] === true };
}

function observedTaskState(row, now) {
  return TASK_QUEUE_AWAITING.has(row.state) && Number.isFinite(row.expiresAt) && row.expiresAt <= now
    ? 'expired' : row.state;
}

function taskTimings(row, state) {
  const timings = {};
  const recordDuration = (label, start, stop) => {
    if (Number.isSafeInteger(start) && Number.isSafeInteger(stop) && start >= 0 && stop >= start) {
      timings[label] = stop - start;
    }
  };
  recordDuration('accepted_to_reported_start', row.acceptedAt, row.startedAt);
  recordDuration('accepted_to_ready', row.acceptedAt, row.readyAt);
  recordDuration('ready_to_submit', row.readyAt, row.submittedAt);
  if (state === 'confirmed') {
    recordDuration('submit_to_confirmed', row.submittedAt, row.confirmedAt);
    if (Object.hasOwn(timings, 'submit_to_confirmed')) recordDuration('accepted_to_confirmed', row.acceptedAt, row.confirmedAt);
  }
  return timings;
}

function describeTaskReceipt(row, now) {
  const state = observedTaskState(row, now);
  const d = row.diagnostic;
  return { receipt: row.receipt, state, timings_ms: taskTimings(row, state),
    diagnostic: d && typeof d === 'object' ? deliveryDiagnostic(d.stage, d.http, d.reason) : null,
    ...(state === 'unknown' && row.localConfirmationSaved === true ? { recovery_hint: 'local_receipt_pending' } : {}) };
}

const taskStatusLabels = {
  waiting: ['Waiting for the File Agent', '已接单，等待文件助手'],
  running: ['The File Agent reported that it started', '文件助手已报告开始'],
  ready: ['Local result ready; delivery is not confirmed', '回件已就绪，尚未确认送达'],
  preparing: ['Preparing delivery', '正在准备回传'],
  sending: ['Submitting delivery; not yet confirmed', '正在提交回传，尚未确认'],
  confirmed: ['Upstream confirmation recorded', '账本记载微信已确认送达'],
  failed: ['A local failure was recorded', '账本记载任务失败'],
  unknown: ['Delivery outcome unknown. Do not resend', '发送结果不明。不要重发'],
  expired: ['Local wait expired', '本地等待已超时'],
  superseded: ['Superseded by a later task', '已被后续任务替代'],
  stopped: ['The bridge stopped waiting; the Agent may still be running', '桥已停止等待；助手可能仍在执行'],
  canceled: ['The File Agent confirmed cancellation', '文件助手已确认取消'],
};
function shareTaskReceipt(snapshot) {
  const { ok, source, task } = snapshot;
  if (!ok || !task) return { ok: false, source, error: snapshot.error };
  return { ok: true, source, task: { state: task.state, timings_ms: task.timings_ms, diagnostic: task.diagnostic,
    ...(task.recovery_hint === 'local_receipt_pending' ? { recovery_hint: 'local_receipt_pending' } : {}) } };
}

function shareTaskTimings(snapshot) {
  const { ok, source, confirmed_records, timings_ms, time_window } = snapshot;
  if (!ok) return { ok: false, source, error: snapshot.error };
  return { ok: true, source, measurement: 'retained_file_agent_timings', confirmed_records, timings_ms,
    ...(time_window ? { lookback_ms: time_window.lookback_ms } : {}) };
}

function briefTaskReceipt(snapshot, receipt, language) {
  const lang = language === 'zh' ? 1 : 0;
  const task = snapshot.task;
  const label = task?.recovery_hint === 'local_receipt_pending'
    ? ['Delivery receipt saved locally; the main record is unresolved. Do not resend', '回执保存在本地；主记录仍未确认。不要重发']
    : task ? taskStatusLabels[task.state] : snapshot.error === 'task_not_found'
      ? ['Receipt not found in the selected local journal', '所选本地账本中没有找到该回执']
      : snapshot.error === 'task_receipt_ambiguous' ? ['Ambiguous receipt', '任务回执不唯一']
        : ['Local journal unavailable', '本地账本不可用'];
  return receipt + ': ' + label[lang];
}

function summarizeTaskTimings(records) {
  const samples = {
    accepted_to_reported_start: [], accepted_to_ready: [], ready_to_submit: [],
    submit_to_confirmed: [], accepted_to_confirmed: [],
  };
  let confirmed = 0;
  for (const row of records) {
    if (row.state !== 'confirmed') continue;
    confirmed++;
    for (const [stage, ms] of Object.entries(taskTimings(row, row.state))) samples[stage].push(ms);
  }
  const timings_ms = Object.fromEntries(Object.entries(samples).map(([stage, values]) => {
    values.sort((a, b) => a - b);
    const n = values.length;
    if (!n) return [stage, { samples: 0, p50_ms: null, p95_ms: null, max_ms: null }];
    const mid = Math.floor(n / 2);
    const median = n % 2 ? values[mid] : values[mid - 1] + (values[mid] - values[mid - 1]) / 2;
    return [stage, { samples: n, p50_ms: median, p95_ms: values[Math.ceil(0.95 * n) - 1], max_ms: values[n - 1] }];
  }));
  return { confirmed_records: confirmed, timings_ms };
}

function recentTaskCohort(records, lookbackMs, now) {
  let undated = 0;
  const rows = records.filter(row => {
    if (!Number.isSafeInteger(row.acceptedAt) || row.acceptedAt <= 0 || row.acceptedAt > now) {
      undated++;
      return false;
    }
    return row.acceptedAt >= now - lookbackMs;
  });
  return { rows, metadata: { lookback_ms: lookbackMs, retained_records: records.length,
    in_window_records: rows.length, undated_records: undated } };
}

const localTaskKey = /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,179}$/;

function localTaskReplyFile(paths, id) {
  if (typeof id !== 'string' || !localTaskKey.test(id)) return 'unverified';
  let outbox;
  try {
    const cfg = readNonSecretEnvFile(paths.envFile);
    const selected = process.env.FILE_BRIDGE_DIR ?? cfg.FILE_BRIDGE_DIR ?? paths.fileBridgeDir;
    if (typeof selected !== 'string' || !selected.trim()) return 'outbox_unavailable';
    const base = resolve(selected);
    outbox = join(base, 'outbox');
    if (!lstatSync(base).isDirectory() || !lstatSync(outbox).isDirectory()) return 'outbox_unavailable';
  } catch { return 'outbox_unavailable'; }
  try {
    const entry = lstatSync(join(outbox, id + '.reply.json'));
    return !entry.isFile() ? 'unverified' : entry.size === 0 ? 'empty' : 'present';
  } catch (error) { return error.code === 'ENOENT' ? 'absent' : 'unverified'; }
}

function taskClaimEvidence(dir, row, state, now) {
  if (!TASK_QUEUE_AWAITING.has(state)) return 'not_applicable';
  const { id, receipt, jobToken, expiresAt } = row;
  if (typeof id !== 'string' || !localTaskKey.test(id)
      || typeof jobToken !== 'string' || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(jobToken)
      || !Number.isFinite(expiresAt) || expiresAt <= now) return 'unverified';
  const marker = join(dir, id + '.claim.json');
  try {
    if (!lstatSync(marker).isFile()) return 'unverified';
  } catch (error) {
    return error.code === 'ENOENT' ? 'not_claimed' : 'unverified';
  }
  try {
    const saved = JSON.parse(readStableRegularText(marker, 4096, { fatalUtf8: true }));
    return saved?.receipt === receipt && saved.job_token === jobToken ? 'claimed_locally' : 'unverified';
  } catch { return 'unverified'; }
}

function summarizeTaskClaims(dir, records, now, includeAges) {
  const summary = { eligible_records: 0, claimed_locally: 0, not_claimed: 0, unverified: 0 };
  const ages = { oldest_claimed_locally_ms: null, oldest_not_claimed_ms: null, oldest_unverified_ms: null, undated_eligible_records: 0 };
  const idCounts = new Map();
  for (const row of records) idCounts.set(row.id, (idCounts.get(row.id) || 0) + 1);
  for (const row of records) {
    const state = observedTaskState(row, now);
    if (!TASK_QUEUE_AWAITING.has(state)) continue;
    summary.eligible_records++;
    const claim = idCounts.get(row.id) === 1 ? taskClaimEvidence(dir, row, state, now) : 'unverified';
    summary[claim]++;
    if (!includeAges) continue;
    const at = row.acceptedAt;
    if (!Number.isSafeInteger(at) || at <= 0 || at > now) { ages.undated_eligible_records++; continue; }
    const key = 'oldest_' + claim + '_ms';
    ages[key] = Math.max(ages[key] ?? 0, now - at);
  }
  return includeAges ? { ...summary, ...ages } : summary;
}

function taskQueueReport(paths, { limit, receipt, timingSummary, filter, sinceMs, claimState, claimSummary, claimAges, replyFileState, requireNoActive }, readJournal = readLocalEvidence) {
  const file = join(paths.runDir, 'file-delivery', 'index.json');
  const value = readJournal(file, undefined, MAX_FILE_TASK_JOURNAL_BYTES);
  const header = { ok: true, binding: paths.name };
  if (value === undefined) {
    if (requireNoActive) return { ...header, ok: false, source: 'not_created', error: 'task_journal_not_observed' };
    if (sinceMs) header.time_window = recentTaskCohort([], sinceMs, 0).metadata;
    if (timingSummary) return { ...header, source: 'not_created', ...summarizeTaskTimings([]) };
    if (claimSummary) return { ...header, source: 'not_created', claim_summary: summarizeTaskClaims(dirname(file), [], 0, claimAges) };
    return receipt
      ? { ...header, ok: false, source: 'not_created', error: 'task_not_found' }
      : { ...header, source: 'not_created', total: 0, counts: {}, ...(filter ? { filter, matched: 0 } : {}), recent: [] };
  }
  if (!Array.isArray(value) || value.length > MAX_FILE_TASK_RECORDS || value.some(row => typeof row?.receipt !== 'string'
      || !/^F-[0-9A-F]{10}$/.test(row.receipt) || !TASK_QUEUE_STATES.has(row.state))) {
    return { ...header, ok: false, source: 'unavailable', error: 'task_journal_unavailable' };
  }
  const now = Date.now();
  const cohort = sinceMs ? recentTaskCohort(value, sinceMs, now) : null;
  if (cohort) header.time_window = cohort.metadata;
  const records = cohort?.rows ?? value;
  if (requireNoActive) {
    const active = TASK_QUEUE_GROUPS.get('active');
    let activeCount = 0, unknownCount = 0;
    for (const row of records) {
      if (active.has(observedTaskState(row, now))) activeCount++;
      else if (row.state === 'unknown') unknownCount++;
    }
    return { ...header, ok: activeCount === 0, source: 'local_journal',
      active_local_records: activeCount, unknown_delivery_records: unknownCount };
  }
  if (timingSummary) return { ...header, source: 'local_journal', ...summarizeTaskTimings(records) };
  if (claimSummary) return { ...header, source: 'local_journal', claim_summary: summarizeTaskClaims(dirname(file), records, now, claimAges) };
  if (receipt) {
    const matches = records.filter(row => row.receipt === receipt);
    const result = { ...header, source: 'local_journal' };
    if (!matches.length) return { ...result, ok: false, error: 'task_not_found' };
    if (matches.length !== 1) return { ...result, ok: false, error: 'task_receipt_ambiguous' };
    const record = matches[0];
    const checked = describeTaskReceipt(record, now);
    if (claimState) {
      // A marker is keyed by the local ID, not only the selected receipt.
      const ambiguous = TASK_QUEUE_AWAITING.has(checked.state) && records.some(row => row !== record && row.id === record.id);
      checked.local_claim = ambiguous ? 'unverified' : taskClaimEvidence(dirname(file), record, checked.state, now);
    }
    if (replyFileState) {
      const id = record.id;
      const ambiguous = records.some(row => row !== record && (row.id === id ||
        (process.platform === 'win32' && typeof row.id === 'string' && typeof id === 'string' && row.id.toLowerCase() === id.toLowerCase())));
      checked.local_reply_file = ambiguous ? 'unverified' : localTaskReplyFile(paths, record.id);
    }
    return { ...result, task: checked };
  }
  const counts = {};
  const statuses = records.map(row => {
    const state = observedTaskState(row, now);
    counts[state] = (counts[state] ?? 0) + 1;
    return { receipt: row.receipt, state };
  });
  const group = TASK_QUEUE_GROUPS.get(filter);
  const matching = filter ? statuses.filter(row => group ? group.has(row.state) : row.state === filter) : statuses;
  return { ...header, source: 'local_journal', total: records.length, counts,
    ...(filter ? { filter, matched: matching.length } : {}), recent: matching.slice(-limit).reverse() };
}

function cacheTaskJournal() {
  let fingerprint, cached;
  return (file, missing, maxBytes) => {
    let key;
    try {
      const s = lstatSync(file, { bigint: true });
      if (s.isFile()) key = [s.dev, s.ino, s.mode, s.size, s.mtimeNs, s.ctimeNs].join(':');
    } catch { /* let the bounded reader distinguish missing from unavailable */ }
    if (key && fingerprint === key) return cached;
    const next = readLocalEvidence(file, missing, maxBytes);
    fingerprint = key && Array.isArray(next) ? key : undefined;
    cached = fingerprint ? next : undefined;
    return next;
  };
}

async function waitForLocalTaskObservation(paths, options) {
  const read = cacheTaskJournal();
  const deadline = performance.now() + options.waitSeconds * 1000;
  for (;;) {
    const snapshot = taskQueueReport(paths, options, read);
    if (options.requireNoActive) {
      if (snapshot.ok) return { snapshot, exitCode: 0 };
      if (snapshot.source !== 'local_journal') return { snapshot, exitCode: 1 };
    } else {
      if (!snapshot.ok) return { snapshot, exitCode: 1 };
      if (snapshot.task.state === 'confirmed') return { snapshot, exitCode: 0 };
    }
    if (!options.requireNoActive && !TASK_QUEUE_GROUPS.get('active').has(snapshot.task.state)) {
      return { snapshot: { ...snapshot, ok: false, error: 'task_not_confirmed' }, exitCode: 1 };
    }
    const remaining = deadline - performance.now();
    if (remaining <= 0) {
      return { snapshot: { ...snapshot, ok: false, error: options.requireNoActive
        ? 'local_tasks_wait_timeout' : 'task_wait_timeout' }, exitCode: 2 };
    }
    await delay(Math.min(1000, remaining));
  }
}

async function watchTaskQueue(paths, options) {
  const read = cacheTaskJournal();
  let previous, closed = process.stdout.destroyed;
  const close = () => { closed = true; };
  process.stdout.once('error', close);
  process.stdout.once('close', close);
  while (!closed) {
    const snapshot = taskQueueReport(paths, options, read);
    const line = options.brief ? briefTaskReceipt(snapshot, options.receipt, options.brief) : JSON.stringify(snapshot);
    if (line !== previous) {
      const written = await new Promise(resolve => process.stdout.write(line + '\n', error => resolve(!error)));
      if (!written) return;
      previous = line;
    }
    if (!closed) await delay(1000);
  }
}

async function runCli() {
  const opts = parseCliArgs(process.argv.slice(2));
  const cmd = (opts._[0] || 'setup').toLowerCase();
  if (opts.help === true || ['help', '-h'].includes(cmd)) {
    const topic = cmd === 'help' ? opts._[1]?.toLowerCase() : cmd;
    console.log(SETUP_COMMAND_HELP.get(topic) ?? SETUP_USAGE);
    return;
  }
  if (!SETUP_COMMANDS.has(cmd)) throw new Error('Unknown setup command. Run node scripts/setup.mjs --help.');
  if (cmd === 'bindings') {
    const views = ['share', 'conflicts'].filter(key => key in opts);
    if (views.length && (views.length !== 1 || opts[views[0]] !== true || opts._.length !== 1 || Object.keys(opts).length !== 2)) {
      throw new Error('Use bindings --share or bindings --conflicts without other arguments.');
    }
    if (opts.conflicts === true) {
      const conflicts = bindingPortConflicts(REPO_ROOT);
      const ok = conflicts.length === 0;
      console.log(JSON.stringify({ ok, conflicts }, null, 2));
      process.exitCode = ok ? 0 : 1;
      return;
    }
    const report = opts.share === true ? { ok: true, ...summarizeBindings(REPO_ROOT) } : { bindings: listBindings(REPO_ROOT) };
    console.log(JSON.stringify(report, null, 2));
    return;
  }
  validateSetupMutation(cmd, opts);
  if (cmd === 'mcp-config' && (opts._.length !== 1 ||
      Object.keys(opts).some(key => !['_', 'binding', 'absolute-node'].includes(key)) ||
      ('absolute-node' in opts && opts['absolute-node'] !== true) ||
      (opts.binding !== undefined && (typeof opts.binding !== 'string' || !opts.binding.trim())))) {
    throw new Error('Invalid mcp-config arguments. Use mcp-config [--binding <name>] [--absolute-node].');
  }
  const selection = cmd === 'requeue' ? requeueSelection(opts) : null;
  const prune = cmd === 'prune-media' ? pruneOptions(opts) : null;
  const doctor = cmd === 'doctor' ? doctorOptions(opts) : null;
  const binding = opts.binding || process.env.BINDING || 'default';
  const paths = resolveBindingPaths({ repoDir: REPO_ROOT, binding });
  if (cmd === 'mcp-config') {
    const saved = readNonSecretEnvFile(paths.envFile);
    if (saved.ADAPTER?.trim().toLowerCase() !== 'mcp') throw new Error('mcp-config requires an existing saved MCP binding.');
    console.log(JSON.stringify(mcpLaunchConfig(paths, { absoluteNode: opts['absolute-node'] === true }), null, 2));
    return;
  }
  if (cmd === 'worker-heartbeat') {
    const result = await localWorkerHeartbeat(paths, opts);
    console.log(JSON.stringify(result, null, 2));
    process.exitCode = result.ok ? 0 : 1;
    return;
  }
  if (cmd === 'task-queue') {
    const options = taskQueueOptions(opts);
    if (options.watch) return watchTaskQueue(paths, options);
    const { snapshot, exitCode } = options.waitSeconds ? await waitForLocalTaskObservation(paths, options)
      : { snapshot: taskQueueReport(paths, options) };
    console.log(options.brief ? briefTaskReceipt(snapshot, options.receipt, options.brief)
      : JSON.stringify(options.share ? (options.timingSummary ? shareTaskTimings(snapshot) : shareTaskReceipt(snapshot))
        : snapshot, null, 2));
    process.exitCode = exitCode ?? (snapshot.ok ? 0
      : options.requireNoActive && snapshot.active_local_records > 0 ? 2 : 1);
    return;
  }
  if (cmd === 'requeue' && selection.shutdownHolds) {
    const report = inspectShutdownHolds(paths.requeueShutdownDir);
    console.log(JSON.stringify(report ? { ok: true, binding: paths.name, ...report }
      : { ok: false, binding: paths.name, error: 'requeue_shutdown_holds_unavailable' }, null, 2));
    process.exitCode = report === null ? 1 : 0;
    return;
  }
  if (cmd === 'requeue' && (selection.dispatch || selection.review)) {
    const store = new RequeueStore(paths.requeueFile, { dispatchFile: paths.requeueDispatchFile });
    if (selection.review) {
      const outcome = store.reviewDispatch(selection.review, { archive: paths.requeueReviewFile, bridgeLockFile: paths.bridgeLockFile });
      console.log(JSON.stringify({ ok: true, binding: paths.name, dispatch_id: selection.review, ...outcome }, null, 2));
    } else {
      const pending = store.inspectDispatch();
      if (pending === null) {
        console.log(JSON.stringify({ ok: false, binding: paths.name, error: 'requeue_dispatch_unavailable' }, null, 2));
        process.exitCode = 1;
      } else {
        console.log(JSON.stringify({ ok: true, binding: paths.name, pending: pending.length,
          ...(pending.length > 20 ? { truncated: true } : {}),
          items: pending.slice(0, 20).map(entry => ({ dispatch_id: entry.id,
            message_id: safeDiagnosticId(entry.message?.message_id), state: 'outcome_unverified' })),
        }, null, 2));
      }
    }
    return;
  }
  const existingCfg = cmd === 'doctor' ? readNonSecretEnvFile(paths.envFile) : parseEnvFile(paths.envFile);
  const port = Number(opts.port || process.env.PORT || existingCfg.PORT || paths.defaultPort);
  const relayUrl = (process.env.RELAY_URL || `http://127.0.0.1:${port}`).replace(/\/+$/, '');

  if (doctor) {
    const report = await inspectDoctor(paths, existingCfg, relayUrl, doctor);
    console.log(JSON.stringify(doctor.share ? supportReport(paths, report) : report, null, 2));
    process.exitCode = report.ok ? 0 : 1;
    return;
  }

  if (cmd === 'preflight') {
    const res = runPreflight({ repoDir: REPO_ROOT });
    console.log(JSON.stringify(res, null, 2));
    process.exit(res.ok ? 0 : 1);
  }

  if (prune) {
    const { removed, freedBytes, ...remaining } = pruneMediaDir({ dir: paths.mediaDir, ...prune });
    const counts = prune.dryRun
      ? { dry_run: true, would_remove: removed, would_free_bytes: freedBytes }
      : { removed, freedBytes };
    console.log(JSON.stringify({ binding: paths.name, media_dir: paths.mediaDir, ...counts, ...remaining }, null, 2));
    return;
  }

  if (cmd === 'requeue') {
    const transferFile = join(paths.runDir, 'requeue-transfer.json');
    if (selection.transfer) {
      console.log(JSON.stringify(inspectRequeueTransfer(paths, transferFile), null, 2));
      return;
    }
    const dl = new DeadLetterStore(paths.deadLetterFile);
    const rq = new RequeueStore(paths.requeueFile, { dispatchFile: paths.requeueDispatchFile });
    const transferPending = existsSync(transferFile);
    if (selection.preview) {
      const items = dl.list().map(deadLetterDiagnostic);
      const pendingDispatch = rq.dispatchCount();
      const pending = rq.pendingCount();
      console.log(JSON.stringify({
        binding: paths.name,
        dead_letter_count: items.length,
        requeue_pending_count: pending,
        ...(pending === null ? { requeue_queue_unavailable: true } : {}),
        ...(pendingDispatch !== 0 ? { requeue_dispatch_pending_count: pendingDispatch } : {}),
        ...(transferPending ? { requeue_transfer_pending: true } : {}),
        items,
      }, null, 2));
      return;
    }
    if (transferPending) throw new Error('requeue_transfer_pending');
    const { targetId } = selection;
    const reasonOf = item => typeof item?.reason === 'string' ? item.reason.replace(/^send failed: /, '') : '';
    const unknown = item => HELD_DELIVERIES.has(reasonOf(item));
    const scopeBlocked = item => BINDING_SCOPE_HOLDS.has(reasonOf(item));
    const eligible = item => !unknown(item) && !scopeBlocked(item);
    const candidates = dl.list().filter(item => !targetId || String(item.message?.message_id) === String(targetId));
    const held = candidates.filter(unknown).length;
    const scopeHeld = candidates.filter(scopeBlocked).length;
    const selected = candidates.filter(eligible);
    let taken = [];
    let enqueued = 0;
    if (selected.length) {
      rq.assertSpace(selected.length);
      beginRequeueTransfer(transferFile, selected);
      try {
        taken = dl.take(targetId, { eligible });
        if (taken.length !== selected.length) throw new Error('selection_changed');
        enqueued = rq.enqueue(taken);
        if (enqueued !== taken.length) throw new Error('incomplete_enqueue');
        unlinkSync(transferFile);
      } catch {
        // Never re-enqueue automatically: an interruption may have occurred after publication.
        throw new Error('requeue_transfer_pending');
      }
    }
    console.log(JSON.stringify({
      binding: paths.name,
      requeued: enqueued,
      ...(held ? { unknown_not_requeued: held } : {}),
      ...(scopeHeld ? { scope_not_requeued: scopeHeld } : {}),
      requeue_file: paths.requeueFile,
      message_ids: taken.map(m => safeDiagnosticId(m?.message_id) === null ? null : m.message_id),
    }, null, 2));
    return;
  }

  if (cmd === 'status' || cmd === 'health') {
    const health = await isRelayHealthy(relayUrl, { timeoutMs: 2500 });
    const pending = new PendingSendersStore(paths.pendingSendersFile);
    const deadCount = new DeadLetterStore(paths.deadLetterFile).list().length;
    const requeueCount = new RequeueStore(paths.requeueFile).pendingCount();
    const alertExists = existsSync(paths.sessionAlertFile);
    console.log(JSON.stringify({
      binding: paths.name,
      relay_url: relayUrl,
      relay_up: health.up,
      relay_error: health.error,
      health: health.data,
      session_expired_alert: alertExists,
      adapter: existingCfg.ADAPTER || '(not configured)',
      whitelist: existingCfg.ALLOWED_USER_IDS || '(owner-only default)',
      pending_senders_count: pending.historyUnavailable ? null : pending.list().length,
      ...(pending.historyUnavailable ? { pending_senders_unavailable: true } : {}),
      dead_letter_count: deadCount,
      requeue_pending_count: requeueCount,
    }, null, 2));
    process.exit(health.up && health.data?.logged_in ? 0 : 1);
  }

  if (cmd === 'whitelist') {
    const pending = new PendingSendersStore(paths.pendingSendersFile);
    console.log(JSON.stringify({
      binding: paths.name,
      allowed_user_ids: existingCfg.ALLOWED_USER_IDS || '(owner-only default)',
      pending_senders: pending.list(),
      ...(pending.historyUnavailable ? { pending_senders_unavailable: true } : {}),
    }, null, 2));
    return;
  }

  if (cmd === 'approve') {
    const target = opts._[1];
    if (!target) {
      console.error('Usage: node scripts/setup.mjs approve <user_id> [--binding <name>]');
      process.exit(1);
    }
    const tokenInfo = ensureRelayToken(paths.baseDir);
    let ownerUserId = '';
    try {
      const who = await relayJson(relayUrl, tokenInfo.token, '/whoami');
      ownerUserId = who.data?.owner_user_id || '';
    } catch { /* relay might be offline */ }
    const res = approvePendingSender({
      envFile: paths.envFile,
      pendingFile: paths.pendingSendersFile,
      userId: target,
      ownerUserId,
    });
    console.log(`[${paths.name}] Approved ${target}. Current ALLOWED_USER_IDS: ${res.allowed.join(',')}`);
    if (res.pending_cleanup_unavailable) console.error('Pending review history could not be updated; the allowlist write succeeded.');
    console.log('Restart bridge to apply updated whitelist.');
    return;
  }

  // Interactive setup or login
  const pre = runPreflight({ repoDir: REPO_ROOT });
  if (!pre.ok) {
    console.error('Preflight failed:\n- ' + pre.issues.join('\n- '));
    process.exit(1);
  }
  for (const w of pre.warnings) console.warn(`Warning: ${w}`);

  console.log(`\n[账号实例] binding=${paths.name} | port=${port} | state=${paths.stateDir}`);
  const tokenInfo = ensureRelayToken(paths.baseDir);
  console.log(tokenInfo.created
    ? `[凭证] 已生成随机 RELAY_TOKEN 并写入 ${tokenInfo.file} (0600，不输出明文)。`
    : `[凭证] 已复用现有 ${tokenInfo.file} (0600)。`);

  const relayInfo = await ensureLocalRelayRunning({
    repoDir: REPO_ROOT,
    binding: paths.name,
    port,
    stateDir: paths.stateDir,
    logDir: paths.runDir,
  });
  console.log(relayInfo.started
    ? `[中转] 本机中转已启动于 ${relayInfo.relayUrl} (pid=${relayInfo.pid})`
    : `[中转] 本机中转已在运行于 ${relayInfo.relayUrl}`);

  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    const { ownerUserId } = await interactiveLoginAndBind({
      rl,
      relayUrl: relayInfo.relayUrl,
      token: tokenInfo.token,
    });

    if (cmd === 'login') {
      console.log('\n登录与主人绑定流程完成。');
      return;
    }

    console.log('\n[步骤 3/3] 白名单确认与 AI 适配器选择');
    console.log(`当前主人 ID: ${ownerUserId || '(未获取到，将在首条消息后按 /whoami 匹配)'}`);
    console.log('白名单模式：默认仅允许主人本人，陌生人消息会被直接丢弃并记入待批名单（不含正文）。');
    const extraWhitelist = (await rl.question('如需放行其他微信 ID，请逗号分隔输入（直接回车 = 仅主人）: ')).trim();
    const allowedUsers = extraWhitelist
      ? [...new Set([ownerUserId, ...extraWhitelist.split(',').map((s) => s.trim())].filter(Boolean))].join(',')
      : '';

    console.log('\n选择要接入的 AI 适配器（全 AI 通用，随时可换）：');
    console.log('  1) file    — 通用文件收发（Codex / Claude Code / Gemini / 任意能读写文件的 Agent）');
    console.log('  2) webhook — HTTP 回调 + HMAC 签名（OpenClaw / Grok / 自研服务 / 云函数）');
    console.log('  3) muse    — Muse .inbox-seen.jsonl 兼容模式');
    console.log('  4) mcp     — MCP Server stdio 工具模式（Claude Code / Cursor / Codex / Gemini CLI）');
    const choice = (await rl.question('请选择 [1/2/3/4，默认 1]: ')).trim() || '1';
    const adapter = choice === '2' || choice === 'webhook'
      ? 'webhook'
      : (choice === '3' || choice === 'muse'
        ? 'muse'
        : (choice === '4' || choice === 'mcp' ? 'mcp' : 'file'));

    const envConfig = {
      BINDING: paths.name,
      PORT: String(port),
      RELAY_URL: relayInfo.relayUrl,
      ADAPTER: adapter,
      MERGE_WINDOW_MS: '3000',
      DOWNLOAD_MEDIA: '1',
      ENABLE_TYPING: '1',
      PRE_SEND_RECHECK: '1',
      ALLOWED_USER_IDS: allowedUsers,
    };

    if (adapter === 'webhook') {
      envConfig.WEBHOOK_URL = (await rl.question('请输入 WEBHOOK_URL: ')).trim();
      const hasSecret = (await rl.question('是否配置 WEBHOOK_SECRET 签名密钥？[Y/n]: ')).trim().toLowerCase();
      if (!hasSecret || hasSecret === 'y' || hasSecret === 'yes') {
        const secretVal = (await rl.question('请输入 WEBHOOK_SECRET: ')).trim();
        if (secretVal) {
          writeWebhookSecret(paths.webhookSecretFile, secretVal);
          console.log(`WEBHOOK_SECRET 已独立写入 ${paths.webhookSecretFile} (0600，不写入 bridge.env)。`);
        }
      }
    }

    writeBridgeEnv(paths.envFile, envConfig);
    console.log(`配置已写入 ${paths.envFile} (0600)。`);

    if (adapter === 'mcp') {
      console.log('\n已选择 MCP 模式！在你的 MCP 客户端配置中加入：');
      console.log(JSON.stringify(mcpLaunchConfig(paths), null, 2));
    } else {
      const launch = (await rl.question('立即在后台启动通用桥 scripts/bridge.mjs？[Y/n]: ')).trim().toLowerCase();
      if (!launch || launch === 'y' || launch === 'yes') {
        const started = await startBridgeDetached({
          repoDir: REPO_ROOT,
          binding: paths.name,
          envConfig,
          logDir: paths.runDir,
        });
        console.log(`通用桥已启动 (binding=${paths.name}, adapter=${adapter}, pid=${started.pid})。`);
      }
    }

    console.log('\n全部就绪！常用运维命令：');
    console.log(`  npm run health -- --binding ${paths.name}       # 检查状态`);
    console.log('  npm run bindings                               # 查看全部多账号实例');
    console.log(`  npm run whitelist -- --binding ${paths.name}    # 查看白名单与待批陌生人`);
    console.log(`  npm run prune-media -- --binding ${paths.name} --dry-run  # 预览旧媒体清理`);
  } finally {
    rl.close();
  }
}

if (isMainModule(import.meta.url)) {
  runCli().catch((e) => {
    console.error(`Setup error: ${e.message}`);
    process.exit(1);
  });
}
