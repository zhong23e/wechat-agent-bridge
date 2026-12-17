// quote-index.mjs — Local message_id -> summary index for restoring quoted
// (replied-to) WeChat messages across all AI adapters.
//
// iLink inbound messages can carry a quote reference without the full original
// text (and there is no server API to fetch historical messages by id).
// Indexing both inbound user messages and outbound bot replies locally (default
// 30 days TTL, max 10,000 entries, atomic 0600 storage) lets any AI see what
// the user quoted.

import { existsSync, readFileSync } from 'node:fs';
import { writeFileAtomic } from './fs-utils.mjs';

const DEFAULT_TTL_MS = 30 * 24 * 60 * 60 * 1000; // 30 days
const DEFAULT_MAX_ENTRIES = 10_000;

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
    const title = typeof ref.title === 'string' ? ref.title.trim() : '';
    const mi = ref.message_item && typeof ref.message_item === 'object' ? ref.message_item : null;
    let text = '';
    const mediaNames = [];
    if (typeof ref.text === 'string' && ref.text.trim()) {
      text = ref.text.trim();
    } else if (mi) {
      if (typeof mi.text_item?.text === 'string' && mi.text_item.text.trim()) {
        text = mi.text_item.text.trim();
      } else if (mi.file_item) {
        mediaNames.push(mi.file_item.file_name || 'file');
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
        text: text.slice(0, 2000),
        media_names: mediaNames,
        source: 'inline_ref_msg',
      };
    }
  }
  return null;
}

export class QuoteIndex {
  constructor(file, { ttlMs = DEFAULT_TTL_MS, maxEntries = DEFAULT_MAX_ENTRIES, now = Date.now } = {}) {
    this.file = file;
    this.ttlMs = ttlMs;
    this.maxEntries = maxEntries;
    this.now = now;
    this.entries = {};
    if (file && existsSync(file)) {
      try {
        const parsed = JSON.parse(readFileSync(file, 'utf8'));
        if (parsed && typeof parsed === 'object') this.entries = parsed;
      } catch {
        this.entries = {};
      }
    }
  }

  record({ message_id, from_user_id = '', text = '', media_names = [] }) {
    if (message_id == null || message_id === '') return;
    const id = String(message_id);
    this.entries[id] = {
      message_id: id,
      from_user_id: String(from_user_id),
      text: String(text || '').slice(0, 2000),
      media_names: Array.isArray(media_names) ? media_names.slice(0, 4) : [],
      at: this.now(),
    };
    this.prune();
    this.save();
  }

  lookup(refId) {
    if (refId == null || refId === '') return null;
    const entry = this.entries[String(refId)];
    if (!entry) return null;
    if (this.now() - entry.at > this.ttlMs) {
      delete this.entries[String(refId)];
      return null;
    }
    return entry;
  }

  enrichMessage(msg) {
    const refId = extractQuoteRefId(msg);
    const inline = extractInlineRefMsg(msg);
    if (!refId && !inline) return msg;

    const quoted = refId ? this.lookup(refId) : null;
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
