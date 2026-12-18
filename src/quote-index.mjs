// quote-index.mjs — Local message_id -> summary index for restoring quoted
// (replied-to) WeChat messages across all AI adapters.
//
// iLink inbound messages can carry a quote reference without the full original
// text (and there is no server API to fetch historical messages by id).
// Indexing both inbound user messages and outbound bot replies locally (default
// 30 days TTL, max 10,000 entries, atomic 0600 storage) lets any AI see what
// the user quoted.

import { lstatSync } from 'node:fs';
import { readStableRegularText, writeFileAtomic } from './fs-utils.mjs';

const DEFAULT_TTL_MS = 30 * 24 * 60 * 60 * 1000; // 30 days
const DEFAULT_MAX_ENTRIES = 10_000;
const MAX_QUOTE_HISTORY_READ_BYTES = 128 * 1024 * 1024;
const MAX_QUOTE_TEXT = 2000, MAX_QUOTE_TITLE = 256, MAX_QUOTE_NAME = 128;
function boundedQuoteString(value, limit) {
  if (typeof value !== 'string') return '';
  const clipped = value.slice(0, limit);
  const last = clipped.charCodeAt(clipped.length - 1);
  return last >= 0xd800 && last <= 0xdbff ? clipped.slice(0, -1) : clipped;
}
const quoteMediaName = value => typeof value === 'string'
  ? boundedQuoteString(value.replace(/[\x00-\x1f\x7f]/g, '').trim(), MAX_QUOTE_NAME) : '';

export function extractQuoteRefId(msg) {
  if (!msg || typeof msg !== 'object') return null;
  if (msg.quote_msg_id != null && msg.quote_msg_id !== '') return String(msg.quote_msg_id);
  if (msg.reply_to_message_id != null && msg.reply_to_message_id !== '') return String(msg.reply_to_message_id);
  const checkRef = (ref) => {
    if (!ref || typeof ref !== 'object') return null;
    if (ref.message_id != null && ref.message_id !== '') return String(ref.message_id);
    if (ref.msg_id != null && ref.msg_id !== '') return String(ref.msg_id);
    if (ref.svr_msg_id != null && ref.svr_msg_id !== '') return String(ref.svr_msg_id);
    if (ref.message_item?.message_id != null && ref.message_item.message_id !== '') {
      return String(ref.message_item.message_id);
    }
    return null;
  };
  const top = checkRef(msg.ref_msg);
  if (top) return top;
  if (Array.isArray(msg.item_list)) {
    for (const it of msg.item_list) {
      const id = checkRef(it?.ref_msg) || checkRef(it?.quote_item) || checkRef(it?.text_item?.ref_msg);
      if (id) return id;
    }
  }
  return null;
}

// Extract inline quote summary carried directly by iLink inbound ref_msg
// ({ title, message_item: { type, text_item, file_item, image_item, video_item } }).
export function extractInlineRefMsg(msg) {
  if (!msg || typeof msg !== 'object') return null;
  const candidates = [];
  if (msg.ref_msg && typeof msg.ref_msg === 'object') candidates.push(msg.ref_msg);
  if (Array.isArray(msg.item_list)) {
    for (const it of msg.item_list) {
      if (it?.ref_msg && typeof it.ref_msg === 'object') candidates.push(it.ref_msg);
      if (it?.text_item?.ref_msg && typeof it.text_item.ref_msg === 'object') candidates.push(it.text_item.ref_msg);
      if (it?.quote_item && typeof it.quote_item === 'object') candidates.push(it.quote_item);
    }
  }
  for (const ref of candidates) {
    const title = typeof ref.title === 'string' ? boundedQuoteString(ref.title.trim(), MAX_QUOTE_TITLE) : '';
    const mi = ref.message_item && typeof ref.message_item === 'object' ? ref.message_item : null;
    let text = '';
    const mediaNames = [];
    if (typeof ref.text === 'string' && ref.text.trim()) {
      text = ref.text.trim();
    } else if (mi) {
      if (typeof mi.text_item?.text === 'string' && mi.text_item.text.trim()) {
        text = mi.text_item.text.trim();
      } else if (mi.file_item) {
        mediaNames.push(quoteMediaName(mi.file_item.file_name) || 'file');
      } else if (mi.image_item) {
        mediaNames.push('image');
      } else if (mi.video_item) {
        mediaNames.push('video');
      } else if (mi.voice_item) {
        if (typeof mi.voice_item.text === 'string' && mi.voice_item.text.trim()) {
          text = mi.voice_item.text.trim();
        }
        mediaNames.push('voice');
      }
    }
    if (!text && title) text = title;
    if (text || title || mediaNames.length) {
      return {
        title,
        text: boundedQuoteString(text, MAX_QUOTE_TEXT),
        media_names: mediaNames,
        source: 'inline_ref_msg',
      };
    }
  }
  return null;
}

function quoteKey(refId, scope) {
  if (refId == null || (typeof refId !== 'string' && typeof refId !== 'number')) return null;
  const id = String(refId);
  if (!id || id[0] === '@' || id === '__proto__') return null;
  if (scope === undefined) return id; // Explicit legacy mode only.
  const valid = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
  return scope && valid(scope.binding) && valid(scope.conversation) ? '@' + scope.binding + ':' + scope.conversation + ':' + id : null;
}

export class QuoteIndex {
  constructor(file, { ttlMs = DEFAULT_TTL_MS, maxEntries = DEFAULT_MAX_ENTRIES, now = Date.now } = {}) {
    this.file = file;
    this.ttlMs = ttlMs;
    this.maxEntries = maxEntries;
    this.now = now;
    this.entries = {};
    this.historyState = ttlMs > 0 ? 'ready' : 'disabled';
    if (this.historyState === 'disabled' || !file) return;
    try {
      if (!lstatSync(file).isFile()) throw new Error('invalid_quote_history');
      const raw = readStableRegularText(file, MAX_QUOTE_HISTORY_READ_BYTES, { fatalUtf8: true });
      const parsed = raw === null ? null : JSON.parse(raw);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) || Object.values(parsed).some(value =>
        !value || typeof value.text !== 'string' || !Number.isSafeInteger(value.at))) throw new Error('invalid_quote_history');
      this.entries = parsed;
    } catch (error) {
      if (error.code !== 'ENOENT') this.historyState = 'unavailable';
    }
  }

  note({ message_id, from_user_id = '', text = '', media_names = [] }, scope) {
    const key = quoteKey(message_id, scope);
    if (!key) return false;
    this.entries[key] = {
      message_id: String(message_id),
      from_user_id: String(from_user_id),
      text: boundedQuoteString(String(text || ''), MAX_QUOTE_TEXT),
      media_names: Array.isArray(media_names) ? media_names.slice(0, 4).map(quoteMediaName).filter(Boolean) : [],
      at: this.now(),
    };
    return true;
  }

  record(entry, scope) {
    this.recordMany([[entry, scope]]);
  }

  recordMany(notes) {
    if (this.historyState !== 'ready') return;
    let changed = false;
    for (const [entry, scope] of notes) if (this.note(entry, scope)) changed = true;
    if (!changed) return;
    this.prune();
    this.save();
  }

  lookup(refId, scope) {
    if (this.historyState !== 'ready') return null;
    const key = quoteKey(refId, scope);
    if (!key || !Object.hasOwn(this.entries, key)) return null;
    const entry = this.entries[key];
    if (!entry) return null;
    if (this.now() - entry.at > this.ttlMs) {
      delete this.entries[key];
      return null;
    }
    const title = boundedQuoteString(entry.title, MAX_QUOTE_TITLE);
    return {
      message_id: String(refId),
      from_user_id: boundedQuoteString(entry.from_user_id, 256),
      text: boundedQuoteString(entry.text, MAX_QUOTE_TEXT),
      media_names: Array.isArray(entry.media_names) ? entry.media_names.slice(0, 4).map(quoteMediaName).filter(Boolean) : [],
      at: entry.at,
      ...(title ? { title } : {}),
    };
  }

  enrichMessage(msg, scope) {
    const refId = extractQuoteRefId(msg);
    const inline = extractInlineRefMsg(msg);
    if (!refId && !inline) return msg;

    const quoted = refId ? this.lookup(refId, scope) : null;
    if (quoted) {
      const mergedQuoted = inline?.title && !quoted.title
        ? { ...quoted, title: inline.title }
        : quoted;
      return { ...msg, quote_ref_id: refId, quoted_message: mergedQuoted };
    }
    if (inline) {
      return {
        ...msg,
        ...(refId ? { quote_ref_id: refId } : {}),
        quoted_message: {
          message_id: refId || null,
          from_user_id: '',
          ...inline,
        },
      };
    }
    return { ...msg, quote_ref_id: refId };
  }

  prune() {
    const cutoff = this.now() - this.ttlMs;
    const kept = [];
    for (const [id, entry] of Object.entries(this.entries)) {
      if (entry && typeof entry.at === 'number' && entry.at >= cutoff) {
        kept.push([id, entry]);
      }
    }
    kept.sort((a, b) => a[1].at - b[1].at);
    const trimmed = kept.slice(-this.maxEntries);
    this.entries = Object.fromEntries(trimmed);
  }

  save() {
    if (!this.file) return;
    writeFileAtomic(this.file, JSON.stringify(this.entries));
  }
}
