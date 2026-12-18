// bindings.mjs — Multi-binding (multi-account) isolation layer.
//
// Each binding has a strictly validated name (default: "default") and its own
// isolated directory under <root>/bindings/<name>/ holding:
//   - state/              (0700: session, cursor, inbox, seen, context_tokens)
//   - .relay-token        (0600: per-binding Bearer token; never logged)
//   - bridge.env          (0600: non-secret runtime config: PORT, ADAPTER, ALLOWED_USER_IDS)
//   - media/              (0700: decrypted inbound media)
//   - file-bridge/        (inbox/outbox for file adapter)
//   - .bridge-processed.json, .pending-senders.json, .session-alert.json,
//     .quote-index.json, .dead-letter.json, .watchdog.json, .run/
//
// Backwards compatibility: for the "default" binding, if legacy root files
// (.relay-token / local-state/) already exist and bindings/default/ does not,
// those legacy paths are honored seamlessly.

import { existsSync, lstatSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { readNonSecretEnvFile } from './fs-utils.mjs';

const BINDING_NAME_RE = /^[a-zA-Z0-9_-]{1,32}$/;

export function validateBindingName(name) {
  const normalized = String(name || 'default').trim();
  if (!BINDING_NAME_RE.test(normalized)) {
    throw new Error(`invalid_binding_name:${normalized} (allowed: a-z, A-Z, 0-9, _, -, max 32 chars)`);
  }
  return normalized;
}

function checkedBindingDirectory(path) {
  let info;
  try { info = lstatSync(path); }
  catch (error) { if (error.code === 'ENOENT') return false; throw new Error('binding_directory_unavailable'); }
  if (!info.isDirectory() || info.isSymbolicLink()) throw new Error('binding_directory_unavailable');
  return true;
}

export function resolveBindingPaths({ repoDir, binding = 'default', defaultPort = 8787 } = {}) {
  const name = validateBindingName(binding);
  const bindingsRoot = join(repoDir, 'bindings');
  const bindingDir = join(bindingsRoot, name);

  // Backwards compatibility for legacy single-account layout on "default"
  const resolved = checkedBindingDirectory(bindingsRoot) && checkedBindingDirectory(bindingDir);
  const exactName = !resolved || readdirSync(bindingsRoot).includes(name);
  const useLegacy = name === 'default'
    && (!resolved || !exactName)
    && (existsSync(join(repoDir, 'local-state')) || existsSync(join(repoDir, '.relay-token')));
  if (!exactName && !useLegacy) throw new Error('binding_name_case_mismatch');

  const baseDir = useLegacy ? repoDir : bindingDir;
  const stateDir = useLegacy ? join(repoDir, 'local-state') : join(bindingDir, 'state');
  const tokenFile = join(baseDir, '.relay-token');
  const webhookSecretFile = join(baseDir, '.webhook-secret');
  const envFile = useLegacy ? join(repoDir, '.bridge.env') : join(bindingDir, 'bridge.env');

  return {
    name,
    legacy: useLegacy,
    baseDir,
    stateDir,
    tokenFile,
    webhookSecretFile,
    envFile,
    mediaDir: join(baseDir, 'media'),
    fileBridgeDir: join(baseDir, 'file-bridge'),
    processedFile: join(baseDir, '.bridge-processed.json'),
    pendingSendersFile: join(baseDir, '.pending-senders.json'),
    sessionAlertFile: join(baseDir, '.session-alert.json'),
    quoteIndexFile: join(baseDir, '.quote-index.json'),
    deadLetterFile: join(baseDir, '.dead-letter.json'),
    requeueFile: join(baseDir, '.requeue.json'),
    requeueDispatchFile: join(baseDir, '.run', 'requeue-dispatch.json'),
    requeueReviewFile: join(baseDir, '.run', 'requeue-dispatch-reviewed.json'),
    requeueShutdownDir: join(baseDir, '.run', 'requeue-shutdown'),
    bridgeLockFile: join(baseDir, '.bridge.lock'),
    watchdogFile: join(baseDir, '.watchdog.json'),
    maintenanceFile: join(baseDir, '.maintenance'),
    runDir: join(baseDir, '.run'),
    defaultPort,
  };
}

// The old root/project fallbacks belong only to the original default binding.
export function relayTokenCandidates(paths, repoDir, legacyProjectDir) {
  if (paths.name !== 'default') return [paths.tokenFile];
  return [...new Set([paths.tokenFile, join(repoDir, '.relay-token'),
    ...(legacyProjectDir ? [join(legacyProjectDir, '.relay-token')] : [])])];
}

function bindingNames(repoDir) {
  const names = new Set();
  const bindingsRoot = join(repoDir, 'bindings');
  if (checkedBindingDirectory(bindingsRoot)) {
    for (const entry of readdirSync(bindingsRoot, { withFileTypes: true })) {
      if (entry.isDirectory() && BINDING_NAME_RE.test(entry.name)) {
        names.add(entry.name);
      }
    }
  }
  if (!names.has('default') && (existsSync(join(repoDir, 'local-state')) || existsSync(join(repoDir, '.relay-token')))) {
    names.add('default');
  }

  return [...names].sort();
}

// A local-only inventory for issue reports: count regular files, never read their contents.
export function summarizeBindings(repoDir) {
  const names = bindingNames(repoDir);
  const counts = { binding_count: names.length, legacy_layout_count: 0, config_file_count: 0,
    relay_token_file_count: 0, saved_session_count: 0, session_alert_file_count: 0 };
  function present(path) {
    try { return lstatSync(path).isFile() ? 1 : 0; }
    catch { return 0; }
  }
  for (const name of names) {
    const paths = resolveBindingPaths({ repoDir, binding: name });
    counts.legacy_layout_count += Number(paths.legacy);
    counts.config_file_count += present(paths.envFile);
    counts.relay_token_file_count += present(paths.tokenFile);
    counts.saved_session_count += present(join(paths.stateDir, 'session.json'));
    counts.session_alert_file_count += present(paths.sessionAlertFile);
  }
  return counts;
}

function configuredRelay(paths) {
  const cfg = readNonSecretEnvFile(paths.envFile);
  const port = Number(cfg.PORT || paths.defaultPort);
  return { cfg, port, url: cfg.RELAY_URL || 'http://127.0.0.1:' + port };
}

// These are repeated port references in saved configuration, not a socket or login probe.
export function bindingPortConflicts(repoDir) {
  const loopback = new Set(['127.0.0.1', 'localhost', 'localhost.', '[::1]']);
  const ports = new Map();
  for (const name of bindingNames(repoDir)) {
    const { url } = configuredRelay(resolveBindingPaths({ repoDir, binding: name }));
    let endpoint;
    try { endpoint = new URL(url); } catch { continue; }
    if (!loopback.has(endpoint.hostname) || !['http:', 'https:'].includes(endpoint.protocol)) continue;
    const port = Number(endpoint.port || (endpoint.protocol === 'https:' ? 443 : 80));
    if (!ports.has(port)) ports.set(port, []);
    ports.get(port).push(name);
  }
  return [...ports].filter(([, names]) => names.length > 1).sort(([a], [b]) => a - b)
    .map(([port, bindings]) => ({ port, bindings }));
}

// List all configured bindings without exposing any tokens or secrets.
export function listBindings(repoDir) {
  return bindingNames(repoDir).map((name) => {
    const paths = resolveBindingPaths({ repoDir, binding: name });
    const { cfg, port, url } = configuredRelay(paths);
    const hasSession = existsSync(join(paths.stateDir, 'session.json'));
    const hasToken = existsSync(paths.tokenFile);
    const alertActive = existsSync(paths.sessionAlertFile);
    return {
      binding: name,
      legacy_layout: paths.legacy,
      port,
      relay_url: url,
      adapter: cfg.ADAPTER || '(unconfigured)',
      whitelist: cfg.ALLOWED_USER_IDS || '(owner-only)',
      has_relay_token: hasToken,
      has_session: hasSession,
      session_expired_alert: alertActive,
      state_dir: paths.stateDir,
    };
  });
}
