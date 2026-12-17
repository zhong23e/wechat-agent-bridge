// chunking.mjs — Natural long-text splitting for WeChat replies + Dead-Letter
// queue for messages that exhaust send/adapter retries.

import { existsSync, readFileSync } from 'node:fs';
import { writeFileAtomic } from './fs-utils.mjs';

// Split long text along paragraph (\n\n), single newline, or sentence boundaries
// without cutting inside short lines unless a single line exceeds maxChars.
export function splitLongText(text, maxChars = 1800) {
  if (typeof text !== 'string') return [];
  const trimmed = text.trim();
  if (!trimmed) return [];
  if (!maxChars || maxChars <= 0 || trimmed.length <= maxChars) return [trimmed];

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
        const splitPos = cutAt > Math.floor(maxChars * 0.4) ? cutAt + 1 : maxChars;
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
    if (file && existsSync(file)) {
      try {
        const parsed = JSON.parse(readFileSync(file, 'utf8'));
        if (Array.isArray(parsed)) this.items = parsed;
      } catch {
        this.items = [];
      }
    }
  }

  add(msg, reason = 'max_retries_exceeded') {
    this.items.push({
      failed_at: this.now(),
      reason: String(reason),
      message: msg,
    });
    this.items = this.items.slice(-this.limit);
    this.save();
  }

  list() {
    return [...this.items];
  }

  // Pop matching messages (or all if messageId is omitted) for requeueing.
  take(messageId = null) {
    if (messageId == null || messageId === '') {
      const taken = this.items.map((it) => it.message);
      this.items = [];
      this.save();
      return taken;
    }
    const target = String(messageId);
    const taken = [];
    const kept = [];
    for (const it of this.items) {
      if (String(it.message?.message_id) === target) taken.push(it.message);
      else kept.push(it);
    }
    this.items = kept;
    this.save();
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
export class RequeueStore {
  constructor(file, { limit = 500 } = {}) {
    this.file = file;
    this.limit = limit;
  }

  _read() {
    if (!this.file || !existsSync(this.file)) return [];
    try {
      const parsed = JSON.parse(readFileSync(this.file, 'utf8'));
      return Array.isArray(parsed) ? parsed : [];
    } catch {
      return [];
    }
  }

  enqueue(messages) {
    if (!Array.isArray(messages) || messages.length === 0) return 0;
    const current = this._read();
    const cleaned = messages.map((m) => ({ ...m, _attempts: 0 }));
    const next = [...current, ...cleaned].slice(-this.limit);
    if (this.file) {
      writeFileAtomic(this.file, JSON.stringify(next, null, 2));
    }
    return cleaned.length;
  }

  list() {
    return this._read();
  }

  drain() {
    const current = this._read();
    if (!current.length) return [];
    if (this.file) {
      writeFileAtomic(this.file, '[]');
    }
    return current;
  }
}
