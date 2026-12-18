// chunking.mjs — Natural long-text splitting for WeChat replies + Dead-Letter
// queue for messages that exhaust send/adapter retries.

import { randomUUID } from 'node:crypto';
import { existsSync, lstatSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { acquireInstanceLock, inspectInstanceLock, readStableRegularText, writeFileAtomic } from './fs-utils.mjs';

let graphemeSplitter;
function safeBoundary(text, budget) {
  // Keep the UTF-16 size budget, but avoid ending inside a grapheme.
  if (budget >= text.length) return text.length;
  if (typeof Intl.Segmenter === 'function') {
    graphemeSplitter ??= new Intl.Segmenter(undefined, { granularity: 'grapheme' });
    const edge = graphemeSplitter.segment(text).containing(budget - 1);
    if (edge && edge.index + edge.segment.length > budget) {
      if (edge.index > 0) return edge.index;
      // A single cluster can itself exceed the budget. Preserve code points
      // in that exceptional case instead of stalling or emitting surrogates.
    } else { return budget; }
  }
  const left = text.charCodeAt(budget - 1);
  const right = text.charCodeAt(budget);
  const splitsPair = left >= 0xd800 && left <= 0xdbff && right >= 0xdc00 && right <= 0xdfff;
  return splitsPair ? (budget > 1 ? budget - 1 : 2) : budget;
}

// Split long text along paragraph (\n\n), single newline, or sentence boundaries
// without cutting inside short lines unless a single line exceeds maxChars.
export function splitLongText(text, maxChars = 1800) {
  if (typeof text !== 'string') return [];
  const trimmed = text.trim();
  if (!trimmed) return [];
  if (!(maxChars > 0) || trimmed.length <= maxChars) return [trimmed];
  maxChars = Math.max(1, Math.floor(maxChars));

  const paragraphs = trimmed.split(/\n{2,}/);
  const chunks = [];
  let current = '';

  const flush = () => {
    if (current.trim()) chunks.push(current.trim());
    current = '';
  };

  for (const para of paragraphs) {
    if (para.length > maxChars) {
      flush();
      // Break oversized paragraph by newline or punctuation boundary
      let remaining = para;
      while (remaining.length > maxChars) {
        const slice = remaining.slice(0, maxChars);
        const cutAt = Math.max(
          slice.lastIndexOf('\n'),
          slice.lastIndexOf('。'),
          slice.lastIndexOf('！'),
          slice.lastIndexOf('？'),
          slice.lastIndexOf('. '),
        );
        const splitPos = safeBoundary(remaining, cutAt > Math.floor(maxChars * 0.4) ? cutAt + 1 : maxChars);
        chunks.push(remaining.slice(0, splitPos).trim());
        remaining = remaining.slice(splitPos).trimStart();
      }
      if (remaining.trim()) current = remaining.trim();
      continue;
    }

    const candidate = current ? `${current}\n\n${para}` : para;
    if (candidate.length <= maxChars) {
      current = candidate;
    } else {
      flush();
      current = para;
    }
  }
  flush();
  return chunks;
}

export class DeadLetterStore {
  constructor(file, { limit = 500, now = Date.now } = {}) {
    this.file = file;
    this.limit = limit;
    this.now = now;
    this.items = [];
    this.pending = [];
    if (file && existsSync(file)) {
      try {
        const parsed = JSON.parse(readFileSync(file, 'utf8'));
        if (Array.isArray(parsed)) this.items = parsed;
      } catch {
        this.items = [];
      }
    }
  }

  add(msg, reason = 'max_retries_exceeded', delivery) {
    this.pending.push({ failed_at: this.now(), reason: String(reason), message: msg, ...(delivery ? { delivery } : {}) });
    return this.flush();
  }

  flush() {
    if (!this.pending.length) return true;
    try {
      // This is a local metadata retry, not a replay of the original request.
      let current = this.file ? [] : this.items;
      if (this.file && existsSync(this.file)) current = JSON.parse(readFileSync(this.file, 'utf8'));
      if (!Array.isArray(current)) return false;
      const next = [...current, ...this.pending].slice(-this.limit);
      if (this.file) writeFileAtomic(this.file, JSON.stringify(next, null, 2));
      this.items = next;
      this.pending = [];
      return true;
    } catch { return false; }
  }

  list() {
    return [...this.items];
  }

  // Pop matching eligible messages (or all eligible if messageId is omitted).
  take(messageId = null, { eligible = () => true } = {}) {
    const target = messageId == null ? '' : String(messageId);
    const taken = [];
    const kept = [];
    for (const it of this.items) {
      if ((!target || String(it.message?.message_id) === target) && eligible(it)) taken.push(it.message);
      else kept.push(it);
    }
    if (taken.length) {
      this.items = kept;
      this.save();
    }
    return taken;
  }

  save() {
    if (!this.file) return;
    writeFileAtomic(this.file, JSON.stringify(this.items, null, 2));
  }
}

// RequeueStore — durable handoff queue between `npm run requeue` and bridge.mjs.
// Messages popped from DeadLetterStore are persisted here (with _attempts reset
// to 0) and drained by the running bridge on its next loop iteration.
const maxRequeueBytes = 32 * 1024 * 1024;
const shutdownHoldName = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}\.json$/;

// Separate from the live queue: this is recovery evidence and never scheduled.
export function preserveShutdownHolds(dir, messages) {
  let saved = 0;
  let unsaved = 0;
  function writeBatch(items) {
    try {
      const id = randomUUID();
      const body = JSON.stringify({ version: 1, id, captured_at: Date.now(), items });
      if (Buffer.byteLength(body) > maxRequeueBytes) {
        if (items.length === 1) { unsaved++; return; }
        const middle = Math.ceil(items.length / 2);
        writeBatch(items.slice(0, middle));
        writeBatch(items.slice(middle));
        return;
      }
      writeFileAtomic(join(dir, id + '.json'), body);
      saved += items.length;
    } catch { unsaved += items.length; }
  }
  for (let i = 0; i < messages.length; i += 100) writeBatch(messages.slice(i, i + 100));
  return { saved, unsaved };
}

export function inspectShutdownHolds(dir) {
  let files;
  try {
    files = readdirSync(dir, { withFileTypes: true }).filter(file => file.isFile() && shutdownHoldName.test(file.name));
  } catch (error) {
    return error.code === 'ENOENT' ? { source: 'not_created', total_batches: 0, items: [] } : null;
  }
  files.sort((a, b) => a.name.localeCompare(b.name));
  const items = files.slice(0, 50).map(file => {
    const id = file.name.slice(0, -5);
    try {
      const saved = JSON.parse(readStableRegularText(join(dir, file.name), maxRequeueBytes));
      if (saved?.version === 1 && saved.id === id && Number.isSafeInteger(saved.captured_at) && saved.captured_at >= 0
          && Array.isArray(saved.items) && saved.items.length > 0 && saved.items.length <= 100) {
        return { hold_id: id, captured_at: saved.captured_at, task_count: saved.items.length, state: 'needs_review' };
      }
    } catch { /* local evidence is unreadable: do not infer anything about delivery */ }
    return { hold_id: id, captured_at: null, task_count: null, state: 'unavailable' };
  });
  return { source: 'local_journal', total_batches: files.length, ...(files.length > 50 ? { truncated: true } : {}), items };
}

export class RequeueStore {
  constructor(file, { limit = 500, dispatchFile = null, queueBytes = maxRequeueBytes } = {}) {
    if (!Number.isSafeInteger(queueBytes) || queueBytes < 1 || queueBytes > maxRequeueBytes) {
      throw new Error('invalid_requeue_queue_size_limit');
    }
    this.file = file;
    this.limit = limit;
    this.dispatchFile = dispatchFile;
    this.queueBytes = queueBytes;
  }

  _access(run) {
    if (!this.file) return run();
    const access = acquireInstanceLock(this.file + '.access.lock');
    if (!access.ok) throw new Error('requeue_queue_busy');
    try { return run(); }
    finally { access.release(); }
  }

  _readDispatch(file = this.dispatchFile) {
    if (!file) return [];
    try {
      const stat = lstatSync(file);
      if (!stat.isFile()) throw new Error();
      const saved = JSON.parse(readStableRegularText(file, maxRequeueBytes));
      if (saved?.version !== 1 || !Array.isArray(saved.items) || saved.items.length > this.limit
          || saved.items.some(row => typeof row?.id !== 'string' || !/^[a-f0-9-]{36}$/.test(row.id)
            || !row.message || typeof row.message !== 'object' || Array.isArray(row.message))
          || new Set(saved.items.map(row => row.id)).size !== saved.items.length) throw new Error();
      return saved.items;
    } catch (error) {
      if (error.code === 'ENOENT') return [];
      throw new Error('requeue_dispatch_unavailable');
    }
  }

  inspectDispatch() {
    try { return this._readDispatch(); }
    catch { return null; }
  }

  dispatchCount() { return this.inspectDispatch()?.length ?? null; }

  reviewDispatch(id, { archive, bridgeLockFile }) {
    if (!this.dispatchFile || !archive || !bridgeLockFile) throw new Error('requeue_dispatch_unavailable');
    return this._access(() => {
      if (!['missing', 'stale'].includes(inspectInstanceLock(bridgeLockFile))) {
        throw new Error('requeue_review_bridge_not_stopped');
      }
      const pending = this._readDispatch();
      let reviewed;
      try { reviewed = this._readDispatch(archive); }
      catch { throw new Error('requeue_review_archive_unavailable'); }
      const original = pending.find(item => item.id === id);
      const archived = reviewed.find(item => item.id === id);
      if (!original) {
        if (!archived) throw new Error('requeue_dispatch_not_found');
        return { already_reviewed: true, remaining: pending.length };
      }
      if (archived && JSON.stringify(archived.message) !== JSON.stringify(original.message)) {
        throw new Error('requeue_review_archive_unavailable');
      }
      if (!archived) {
        if (reviewed.length >= this.limit) throw new Error('requeue_review_archive_unavailable');
        try { this._saveDispatch([...reviewed, { ...original, reviewed_at: Date.now() }], archive); }
        catch { throw new Error('requeue_review_archive_unavailable'); }
      }
      // Never release the dispatch hold before the same private record is archived.
      const kept = pending.filter(item => item.id !== id);
      try { this._saveDispatch(kept); }
      catch { throw new Error('requeue_review_pending_retry'); }
      return { already_reviewed: Boolean(archived), remaining: kept.length };
    });
  }

  claim() {
    if (!this.file || !this.dispatchFile) throw new Error('requeue_dispatch_unavailable');
    if (!this._read(true).length) return { items: [], blocked: false };
    return this._access(() => {
      if (this._readDispatch().length) return { items: [], blocked: true };
      const current = this._read(true);
      if (!current.length) return { items: [], blocked: false };
      if (current.length > this.limit || current.some(message => !message || typeof message !== 'object' || Array.isArray(message))) {
        throw new Error('requeue_queue_unreadable');
      }
      const items = current.map(message => ({ id: randomUUID(), message }));
      this._saveDispatch(items);
      this._writeQueue([]);
      return { items, blocked: false };
    });
  }

  _saveDispatch(items, file = this.dispatchFile) {
    const payload = JSON.stringify({ version: 1, items });
    if (Buffer.byteLength(payload) > maxRequeueBytes) throw new Error('requeue_dispatch_unavailable');
    writeFileAtomic(file, payload);
  }

  settleDispatch(id) {
    if (!this.dispatchFile || !id) return;
    this._access(() => {
      const current = this._readDispatch();
      const kept = current.filter(entry => entry.id !== id);
      if (kept.length !== current.length) this._saveDispatch(kept);
    });
  }

  _read(strict = false) {
    if (!this.file) return [];
    try {
      const info = lstatSync(this.file);
      if (info.isFile() && info.size <= this.queueBytes) {
        const parsed = JSON.parse(readStableRegularText(this.file, this.queueBytes));
        if (Array.isArray(parsed) && parsed.every(m => m && typeof m === 'object' && !Array.isArray(m))) return parsed;
      }
    } catch (error) {
      if (error.code === 'ENOENT') return [];
    }
    if (strict) throw new Error('requeue_queue_unreadable');
    return [];
  }

  _writeQueue(messages) {
    if (!this.file) return;
    const payload = JSON.stringify(messages, null, 2);
    if (Buffer.byteLength(payload) > this.queueBytes) throw new Error('requeue_queue_size_limit');
    writeFileAtomic(this.file, payload);
  }

  assertSpace(count, current = this._read(true)) {
    if (current.length + count > this.limit) throw new Error('requeue_capacity_reached');
  }

  enqueue(messages) {
    if (!Array.isArray(messages) || messages.length === 0) return 0;
    return this._access(() => {
      const current = this._read(true);
      this.assertSpace(messages.length, current);
      const cleaned = messages.map((m) => ({ ...m, _attempts: 0 }));
      this._writeQueue([...current, ...cleaned]);
      return cleaned.length;
    });
  }

  pendingCount() {
    try { return this._read(true).length; }
    catch { return null; }
  }

  list() {
    return this._read();
  }

  drain() {
    return this._access(() => {
      const current = this._read(true);
      if (current.length) this._writeQueue([]);
      return current;
    });
  }
}
