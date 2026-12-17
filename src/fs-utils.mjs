// fs-utils.mjs — Cross-platform safe filesystem, secret hygiene, instance lock,
// and redline helpers.
//
// Design note: Single-instance driver lock idea inspired by
// gfydfhcf/wechat-ilink-muse-bridge (shared driver lock preventing dual pollers),
// implemented independently here with zero-dependency exclusive file creation
// and stale-PID detection for Windows/macOS/Linux.

import { randomBytes } from 'node:crypto';
import {
  chmodSync,
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
  writeSync,
} from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const SECRET_KEY_RE = /(^|_)(token|secret|password|private_key|api_key|authorization)$/i;

export function isSecretEnvKey(key) {
  return SECRET_KEY_RE.test(String(key || '').trim());
}

export function safeChmod(targetPath, mode) {
  if (process.platform === 'win32') return;
  try {
    chmodSync(targetPath, mode);
  } catch { /* ignore on filesystems without POSIX chmod */ }
}

export function writeFileAtomic(filePath, content, { mode = 0o600, dirMode = 0o700 } = {}) {
  mkdirSync(dirname(filePath), { recursive: true, mode: dirMode });
  const tmp = `${filePath}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
  try {
    writeFileSync(tmp, content, { mode });
    safeChmod(tmp, mode);
    renameSync(tmp, filePath);
  } catch (err) {
    try { unlinkSync(tmp); } catch { /* ignore cleanup error */ }
    throw err;
  }
}

export function readNonSecretEnvFile(filePath) {
  if (!filePath || !existsSync(filePath)) return {};
  const out = {};
  for (const raw of readFileSync(filePath, 'utf8').split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq === -1) continue;
    const k = line.slice(0, eq).trim();
    const v = line.slice(eq + 1).trim();
    if (!k || isSecretEnvKey(k)) continue;
    out[k] = v;
  }
  return out;
}

export function isMainModule(importMetaUrl) {
  if (!process.argv[1]) return false;
  const selfPath = resolve(fileURLToPath(importMetaUrl));
  const argPath = resolve(process.argv[1]);
  if (process.platform === 'win32') {
    return selfPath.toLowerCase() === argPath.toLowerCase();
  }
  return selfPath === argPath;
}

export function hasConfirmedMessageId(data) {
  if (!data || data.ok !== true) return false;
  if (data.message_id == null) return false;
  return String(data.message_id).trim() !== '';
}

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    // EPERM means the process exists under another user.
    return err?.code === 'EPERM';
  }
}

// Acquire an exclusive single-instance lock file for a binding.
// Automatically reclaims stale locks left behind by crashed processes.
export function acquireInstanceLock(lockFile, { pid = process.pid, now = Date.now } = {}) {
  mkdirSync(dirname(lockFile), { recursive: true, mode: 0o700 });
  const payload = JSON.stringify({ pid, started_at: now() });

  for (let attempt = 0; attempt < 2; attempt++) {
    let fd = null;
    try {
      fd = openSync(lockFile, 'wx', 0o600);
      writeSync(fd, `${payload}\n`);
      closeSync(fd);
      fd = null;
      safeChmod(lockFile, 0o600);
      let released = false;
      return {
        ok: true,
        lockFile,
        pid,
        release() {
          if (released) return;
          released = true;
          try {
            const cur = JSON.parse(readFileSync(lockFile, 'utf8'));
            if (cur?.pid === pid) unlinkSync(lockFile);
          } catch { /* already removed */ }
        },
      };
    } catch (err) {
      if (fd != null) {
        try { closeSync(fd); } catch { /* ignore */ }
      }
      if (err?.code !== 'EEXIST') throw err;
      // Check whether the existing lock holder is still alive.
      let holderPid = null;
      try {
        const existing = JSON.parse(readFileSync(lockFile, 'utf8'));
        if (Number.isInteger(existing?.pid)) holderPid = existing.pid;
      } catch { /* corrupt lock file -> treat as stale */ }

      if (holderPid != null && holderPid !== pid && isPidAlive(holderPid)) {
        return { ok: false, lockFile, holderPid };
      }
      // Stale lock: remove and retry once.
      try { unlinkSync(lockFile); } catch { /* race lost; next attempt resolves */ }
    }
  }
  return { ok: false, lockFile, holderPid: null };
}
