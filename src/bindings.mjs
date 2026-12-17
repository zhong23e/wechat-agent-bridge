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

import { existsSync, readdirSync } from 'node:fs';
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

export function resolveBindingPaths({ repoDir, binding = 'default', defaultPort = 8787 } = {}) {
  const name = validateBindingName(binding);
  const bindingsRoot = join(repoDir, 'bindings');
  const bindingDir = join(bindingsRoot, name);

  // Backwards compatibility for legacy single-account layout on "default"
  const useLegacy = name === 'default'
    && !existsSync(bindingDir)
    && (existsSync(join(repoDir, 'local-state')) || existsSync(join(repoDir, '.relay-token')));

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
    bridgeLockFile: join(baseDir, '.bridge.lock'),
    watchdogFile: join(baseDir, '.watchdog.json'),
    maintenanceFile: join(baseDir, '.maintenance'),
    runDir: join(baseDir, '.run'),
    defaultPort,
  };
}

// List all configured bindings without exposing any tokens or secrets.
export function listBindings(repoDir) {
  const names = new Set();
  const bindingsRoot = join(repoDir, 'bindings');
  if (existsSync(bindingsRoot)) {
    for (const entry of readdirSync(bindingsRoot, { withFileTypes: true })) {
      if (entry.isDirectory() && BINDING_NAME_RE.test(entry.name)) {
        names.add(entry.name);
      }
    }
  }
  if (!names.has('default') && (existsSync(join(repoDir, 'local-state')) || existsSync(join(repoDir, '.relay-token')))) {
    names.add('default');
  }

  return [...names].sort().map((name) => {
    const paths = resolveBindingPaths({ repoDir, binding: name });
    const cfg = readNonSecretEnvFile(paths.envFile);
    const hasSession = existsSync(join(paths.stateDir, 'session.json'));
    const hasToken = existsSync(paths.tokenFile);
    const alertActive = existsSync(paths.sessionAlertFile);
    return {
      binding: name,
      legacy_layout: paths.legacy,
      port: Number(cfg.PORT || paths.defaultPort),
      relay_url: cfg.RELAY_URL || `http://127.0.0.1:${Number(cfg.PORT || paths.defaultPort)}`,
      adapter: cfg.ADAPTER || '(unconfigured)',
      whitelist: cfg.ALLOWED_USER_IDS || '(owner-only)',
      has_relay_token: hasToken,
      has_session: hasSession,
      session_expired_alert: alertActive,
      state_dir: paths.stateDir,
    };
  });
}
