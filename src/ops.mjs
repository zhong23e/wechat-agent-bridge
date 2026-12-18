// ops.mjs — Operational reliability helpers:
//   - WatchdogTracker: debounce poll failures (alert only after sustained outage,
//     notify once on recovery, silent when .maintenance file exists).
//   - pruneMediaDir: reclaim disk space from old/oversized decrypted media files.

import { existsSync, lstatSync, readdirSync, readFileSync, statSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { readStableRegularText, writeFileAtomic } from './fs-utils.mjs';

export const DEFAULT_WORKER_HEARTBEAT_AGE_MS = 60_000;
export const fileWorkerHeartbeatFile = runDir => join(runDir, 'worker-heartbeat.json');

export function inspectFileWorkerHeartbeat(runDir, { now = Date.now, maxAgeMs = DEFAULT_WORKER_HEARTBEAT_AGE_MS } = {}) {
  const file = fileWorkerHeartbeatFile(runDir);
  const unverified = { ok: false, state: 'unverified', max_age_ms: maxAgeMs };
  try { if (!lstatSync(file).isFile()) return unverified; }
  catch (error) {
    return error.code === 'ENOENT' ? { ...unverified, state: 'not_reported' } : unverified;
  }
  try {
    const value = JSON.parse(readStableRegularText(file, 4096, { fatalUtf8: true }));
    const at = value?.reported_at_ms, checkedAt = now();
    if (value?.version !== 1 || !Number.isSafeInteger(at) || at <= 0 || at > checkedAt) return unverified;
    const age_ms = checkedAt - at;
    const ok = age_ms <= maxAgeMs;
    return { ok, state: ok ? 'fresh' : 'stale', max_age_ms: maxAgeMs, age_ms };
  } catch { return unverified; }
}

export class WatchdogTracker {
  constructor(file, {
    maintenanceFile = null,
    bridgeInstance = null,
    thresholdMs = 10 * 60 * 1000,
    now = Date.now,
  } = {}) {
    this.file = file;
    this.maintenanceFile = maintenanceFile;
    this.bridgeInstance = bridgeInstance;
    this.thresholdMs = thresholdMs;
    this.now = now;
    this.state = {
      first_failure_at: null,
      last_ok_at: null,
      alerted: false,
      last_error: null,
    };
    if (file && existsSync(file)) {
      try {
        const parsed = JSON.parse(readFileSync(file, 'utf8'));
        if (parsed && typeof parsed === 'object') this.state = { ...this.state, ...parsed };
      } catch { /* use defaults */ }
    }
  }

  isMuted() {
    return Boolean(this.maintenanceFile && existsSync(this.maintenanceFile));
  }

  onFailure(errorMsg = 'poll_error') {
    const ts = this.now();
    if (this.state.first_failure_at == null) {
      this.state.first_failure_at = ts;
    }
    this.state.last_error = String(errorMsg);
    const elapsed = ts - this.state.first_failure_at;
    let shouldAlert = false;
    if (!this.state.alerted && elapsed >= this.thresholdMs && !this.isMuted()) {
      this.state.alerted = true;
      shouldAlert = true;
    }
    const persisted = this.save();
    return { shouldAlert, elapsedMs: elapsed, muted: this.isMuted(), persisted };
  }

  onSuccess() {
    const ts = this.now();
    const wasAlerted = this.state.alerted;
    this.state.first_failure_at = null;
    this.state.last_error = null;
    this.state.last_ok_at = ts;
    this.state.alerted = false;
    const persisted = this.save();
    return { shouldNotifyRecovery: wasAlerted && !this.isMuted(), lastOkAt: ts, persisted };
  }

  save() {
    if (!this.file) return true;
    const record = this.bridgeInstance ? { ...this.state, bridge_instance: this.bridgeInstance } : this.state;
    try {
      writeFileAtomic(this.file, JSON.stringify(record, null, 2));
      return true;
    } catch {
      // This is only an observation; delivery and queue durability have their own checks.
      return false;
    }
  }
}

export function pruneMediaDir({
  dir,
  maxAgeDays = 7,
  maxBytes = 500 * 1024 * 1024,
  dryRun = false,
  now = Date.now,
} = {}) {
  const empty = { removed: 0, freedBytes: 0, remaining: 0, remainingBytes: 0 };
  if (!dir) return empty;
  let mediaRoot;
  try { mediaRoot = lstatSync(dir, { bigint: true }); }
  catch (error) {
    if (error.code === 'ENOENT') return empty;
    throw new Error('prune-media could not verify the media directory.');
  }
  if (!mediaRoot.isDirectory()) throw new Error('prune-media requires an ordinary media directory, not a link.');
  const removeFile = (path) => {
    if (dryRun) return;
    const check = lstatSync(dir, { throwIfNoEntry: false, bigint: true });
    if (!check?.isDirectory() || check.ino !== mediaRoot.ino || check.dev !== mediaRoot.dev) {
      throw new Error('prune-media stopped because the media directory changed.');
    }
    unlinkSync(path);
  };
  const cutoff = maxAgeDays > 0 ? now() - maxAgeDays * 24 * 60 * 60 * 1000 : 0;
  const files = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (!entry.isFile()) continue;
    const full = join(dir, entry.name);
    const st = lstatSync(full);
    if (st.isFile()) files.push({ full, size: st.size, mtimeMs: st.mtimeMs });
  }

  // Sort oldest first
  files.sort((a, b) => a.mtimeMs - b.mtimeMs);
  let removed = 0;
  let freedBytes = 0;
  const kept = [];

  for (const f of files) {
    if (cutoff > 0 && f.mtimeMs < cutoff) {
      removeFile(f.full);
      removed++;
      freedBytes += f.size;
    } else {
      kept.push(f);
    }
  }

  let totalBytes = kept.reduce((acc, f) => acc + f.size, 0);
  while (maxBytes > 0 && totalBytes > maxBytes && kept.length > 0) {
    const oldest = kept.shift();
    removeFile(oldest.full);
    removed++;
    freedBytes += oldest.size;
    totalBytes -= oldest.size;
  }

  return { removed, freedBytes, remaining: kept.length, remainingBytes: totalBytes };
}
