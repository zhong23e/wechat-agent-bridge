// ops.mjs — Operational reliability helpers:
//   - WatchdogTracker: debounce poll failures (alert only after sustained outage,
//     notify once on recovery, silent when .maintenance file exists).
//   - pruneMediaDir: reclaim disk space from old/oversized decrypted media files.

import { existsSync, readdirSync, readFileSync, statSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { writeFileAtomic } from './fs-utils.mjs';

export class WatchdogTracker {
  constructor(file, {
    maintenanceFile = null,
    thresholdMs = 10 * 60 * 1000,
    now = Date.now,
  } = {}) {
    this.file = file;
    this.maintenanceFile = maintenanceFile;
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
    this.save();
    return { shouldAlert, elapsedMs: elapsed, muted: this.isMuted() };
  }

  onSuccess() {
    const ts = this.now();
    const wasAlerted = this.state.alerted;
    this.state.first_failure_at = null;
    this.state.last_error = null;
    this.state.last_ok_at = ts;
    this.state.alerted = false;
    this.save();
    return { shouldNotifyRecovery: wasAlerted && !this.isMuted(), lastOkAt: ts };
  }

  save() {
    if (!this.file) return;
    writeFileAtomic(this.file, JSON.stringify(this.state, null, 2));
  }
}

export function pruneMediaDir({
  dir,
  maxAgeDays = 7,
  maxBytes = 500 * 1024 * 1024,
  now = Date.now,
} = {}) {
  if (!dir || !existsSync(dir)) {
    return { removed: 0, freedBytes: 0, remaining: 0, remainingBytes: 0 };
  }
  const cutoff = maxAgeDays > 0 ? now() - maxAgeDays * 24 * 60 * 60 * 1000 : 0;
  const files = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (!entry.isFile()) continue;
    const full = join(dir, entry.name);
    const st = statSync(full);
    files.push({ full, size: st.size, mtimeMs: st.mtimeMs });
  }

  // Sort oldest first
  files.sort((a, b) => a.mtimeMs - b.mtimeMs);
  let removed = 0;
  let freedBytes = 0;
  const kept = [];

  for (const f of files) {
    if (cutoff > 0 && f.mtimeMs < cutoff) {
      unlinkSync(f.full);
      removed++;
      freedBytes += f.size;
    } else {
      kept.push(f);
    }
  }

  let totalBytes = kept.reduce((acc, f) => acc + f.size, 0);
  while (maxBytes > 0 && totalBytes > maxBytes && kept.length > 0) {
    const oldest = kept.shift();
    unlinkSync(oldest.full);
    removed++;
    freedBytes += oldest.size;
    totalBytes -= oldest.size;
  }

  return { removed, freedBytes, remaining: kept.length, remainingBytes: totalBytes };
}
