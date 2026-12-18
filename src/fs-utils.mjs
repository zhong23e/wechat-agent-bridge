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
  constants,
  existsSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  renameSync,
  unlinkSync,
  writeFileSync,
  writeSync,
} from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
export { hasConfirmedHttpMessageId, hasConfirmedMessageId } from './delivery-receipt.mjs';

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

const sharingRenameCodes = new Set(['EBUSY', 'EPERM']);
let renameWait;
function renameWithLocalSharingRetry(source, target, retryWindowsSharing) {
  const delays = retryWindowsSharing && process.platform === 'win32' ? [10, 25] : [];
  for (let attempt = 0; ; attempt++) {
    try { renameSync(source, target); return; }
    catch (error) {
      if (attempt >= delays.length || !sharingRenameCodes.has(error.code)) throw error;
      // The same already-written temp file is retried, never the operation that produced it.
      renameWait ??= new Int32Array(new SharedArrayBuffer(4));
      Atomics.wait(renameWait, 0, 0, delays[attempt]);
    }
  }
}

export function writeFileAtomic(filePath, content, { mode = 0o600, dirMode = 0o700, retryWindowsSharing = false } = {}) {
  mkdirSync(dirname(filePath), { recursive: true, mode: dirMode });
  const tmp = `${filePath}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
  try {
    writeFileSync(tmp, content, { mode });
    safeChmod(tmp, mode);
    renameWithLocalSharingRetry(tmp, filePath, retryWindowsSharing);
  } catch (err) {
    try { unlinkSync(tmp); } catch { /* ignore cleanup error */ }
    throw err;
  }
}

// For watched files: never interpret a non-file, partial, oversized or changed input as a job.
export function readStableRegularText(path, maxBytes, { fatalUtf8 = false, allowEmpty = false } = {}) {
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1) throw new RangeError('invalid read limit');
  let fd;
  try {
    const before = lstatSync(path);
    if (!before.isFile() || before.size < (allowEmpty ? 0 : 1) || before.size > maxBytes) return null;
    const flags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);
    fd = openSync(path, flags);
    const first = fstatSync(fd);
    if (!first.isFile() || first.dev !== before.dev || first.ino !== before.ino
        || first.size !== before.size || first.mtimeMs !== before.mtimeMs || first.ctimeMs !== before.ctimeMs) return null;
    // Read no more than the observed size plus one byte to detect growth.
    const bytes = Buffer.allocUnsafe(first.size + 1);
    let offset = 0;
    while (offset < bytes.length) {
      const count = readSync(fd, bytes, offset, bytes.length - offset, offset);
      if (count === 0) break;
      offset += count;
    }
    const after = fstatSync(fd);
    if (offset !== first.size || after.size !== first.size || after.mtimeMs !== first.mtimeMs
        || after.ctimeMs !== first.ctimeMs) return null;
    return fatalUtf8 ? new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes.subarray(0, offset))
      : bytes.toString('utf8', 0, offset);
  } catch { return null; }
  finally {
    if (fd !== undefined) try { closeSync(fd); } catch { /* no task receipt has been issued */ }
  }
}

const MAX_LOCAL_CREDENTIAL_BYTES = 16 * 1024;

export function readLocalCredentialFile(files) {
  for (const path of files) {
    let metadata;
    try { metadata = lstatSync(path); }
    catch (error) {
      if (error.code === 'ENOENT') continue;
      throw new Error('credential_file_unavailable');
    }
    if (!metadata.isFile() || metadata.size > MAX_LOCAL_CREDENTIAL_BYTES) throw new Error('credential_file_unavailable');
    const raw = readStableRegularText(path, MAX_LOCAL_CREDENTIAL_BYTES, { fatalUtf8: true, allowEmpty: true });
    if (raw === null || /[\x00\r\n]/.test(raw.trim())) throw new Error('credential_file_unavailable');
    return raw.trim();
  }
  return '';
}

// Metadata only: never authenticate or borrow a later candidate after an unverified override.
export function inspectCredentialPresence(value, files) {
  if (value) return value.trim() ? 'environment_present' : 'unverified';
  for (const path of files) {
    try {
      const metadata = lstatSync(path);
      return metadata.isFile() && metadata.size > 0 && metadata.size <= MAX_LOCAL_CREDENTIAL_BYTES ? 'file_present' : 'unverified';
    } catch (error) {
      if (error.code !== 'ENOENT') return 'unverified';
    }
  }
  return 'missing';
}

export function installedPackageVersion() {
  const manifest = readStableRegularText(new URL('../package.json', import.meta.url), 64 * 1024, { fatalUtf8: true });
  if (manifest === null) return 'unknown';
  try {
    const version = JSON.parse(manifest)?.version;
    return typeof version === 'string' && version.length <= 80
      && /^\d+\.\d+\.\d+(?:-[A-Za-z0-9.-]+)?(?:\+[A-Za-z0-9.-]+)?$/.test(version) ? version : 'unknown';
  } catch { return 'unknown'; }
}

const MAX_NONSECRET_ENV_BYTES = 64 * 1024;
export function readNonSecretEnvFile(filePath) {
  if (!filePath) return {};
  let stat;
  try { stat = lstatSync(filePath); }
  catch (error) {
    if (error.code === 'ENOENT') return {};
    throw new Error('nonsecret_config_unavailable');
  }
  if (!stat.isFile()) throw new Error('nonsecret_config_unavailable');
  const body = readStableRegularText(filePath, MAX_NONSECRET_ENV_BYTES, { fatalUtf8: true, allowEmpty: true });
  if (body === null) throw new Error('nonsecret_config_unavailable');
  const out = {};
  for (const raw of body.split(/\r?\n/)) {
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

function pidPresence(pid) {
  try {
    process.kill(pid, 0);
    return 'present';
  } catch (err) {
    if (err?.code === 'ESRCH') return 'absent';
    return err?.code === 'EPERM' ? 'present' : 'unknown';
  }
}

const isPidDefinitelyGone = pid => pidPresence(pid) === 'absent';

const reclaimPath = lockFile => lockFile + '.reclaim';

function readLockPid(lockFile) {
  try {
    const info = lstatSync(lockFile);
    if (!info.isFile() || info.size > 4096) return null;
    const holder = JSON.parse(readFileSync(lockFile, 'utf8'))?.pid;
    return Number.isInteger(holder) && holder > 0 && holder <= 0x7fffffff ? holder : null;
  } catch (error) {
    return error.code === 'ENOENT' ? undefined : null;
  }
}

// Read-only, redacted evidence. A live PID is not proof that the bridge is responsive.
export function inspectInstanceLock(lockFile) {
  const pid = readLockPid(lockFile);
  const presence = typeof pid === 'number' ? pidPresence(pid) : 'unknown';
  if (presence === 'present') return 'pid_present';
  if (existsSync(reclaimPath(lockFile))) return 'recovery_pending';
  if (pid === undefined) return 'missing';
  return presence === 'absent' ? 'stale' : 'unverified';
}

function reclaimDeadLock(lockFile, holderPid) {
  const marker = reclaimPath(lockFile);
  let guard;
  try {
    guard = openSync(marker, 'wx', 0o600);
  } catch (error) {
    return { ok: false, lockFile, holderPid,
      reason: error.code === 'EEXIST' ? 'lock_reclaim_busy' : 'lock_reclaim_blocked' };
  }
  try {
    // Another bridge may have started since we first read the old PID.
    const currentPid = readLockPid(lockFile);
    if (currentPid === undefined) return true;
    if (currentPid !== holderPid || !isPidDefinitelyGone(currentPid)) {
      return { ok: false, lockFile, holderPid: currentPid, reason: 'lock_owner_changed' };
    }
    try { unlinkSync(lockFile); }
    catch (error) {
      if (error.code !== 'ENOENT') return { ok: false, lockFile, holderPid, reason: 'lock_reclaim_blocked' };
    }
    return true;
  } finally {
    try { closeSync(guard); } catch { /* keep cleanup best-effort */ }
    try { unlinkSync(marker); } catch { /* an uncleared guard prevents unsafe recovery */ }
  }
}

// Acquire an exclusive single-instance lock file for a binding.
// Reclaim only a readable lock whose PID is confirmed dead.
export function acquireInstanceLock(lockFile, { pid = process.pid, now = Date.now } = {}) {
  mkdirSync(dirname(lockFile), { recursive: true, mode: 0o700 });
  const startedAt = now();
  const payload = JSON.stringify({ pid, started_at: startedAt });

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
        startedAt,
        release() {
          if (released) return;
          released = true;
          try {
            if (readLockPid(lockFile) === pid) unlinkSync(lockFile);
          } catch { /* already removed */ }
        },
      };
    } catch (err) {
      if (fd != null) {
        try { closeSync(fd); } catch { /* ignore */ }
      }
      if (err?.code !== 'EEXIST') throw err;
      const holderPid = readLockPid(lockFile);
      if (holderPid === undefined) continue; // The owner released the existing lock.
      // An unreadable record may still be written by the new owner. Fail closed.
      if (holderPid === null || holderPid === pid || !isPidDefinitelyGone(holderPid)) {
        return { ok: false, lockFile, holderPid };
      }
      const reclaimed = reclaimDeadLock(lockFile, holderPid);
      if (reclaimed !== true) return reclaimed;
    }
  }
  return { ok: false, lockFile, holderPid: null };
}
