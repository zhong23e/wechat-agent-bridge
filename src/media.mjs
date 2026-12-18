// media.mjs — AES-128-ECB media upload & resumable decrypted download for iLink.
//
// Protocol summary (see docs/ilink-protocol.md):
//   - item_list[].type:        1=text, 2=image, 3=voice (FORBIDDEN on send), 4=file, 5=video
//   - getuploadurl media_type: 1=image, 2=video, 3=file (distinct enum!)
//   - Encryption: AES-128-ECB + PKCS#7 padding with random 16-byte key per upload.
//     cipherSize = (Math.floor(rawSize / 16) + 1) * 16
//   - Outbound media.aes_key: base64(ascii(32-char lowercase hex key))
//   - Inbound aes_key decode:
//     * 32-char hex string (e.g. image_item.aeskey) -> 16-byte raw key
//     * base64 -> 16 bytes: raw key directly
//     * base64 -> 32 bytes hex ASCII: hex-decode to 16-byte raw key
//   - Limits: image <= 20 MiB, video <= 50 MiB, file <= 100 MiB, <= 4 attachments/msg.
//   - Voice sending is strictly forbidden (iLink accepts call but drops silently on phone).

import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';
import { closeSync, fstatSync, lstatSync, openSync, readSync, realpathSync, statSync } from 'node:fs';
import { basename, isAbsolute, relative, resolve, sep } from 'node:path';
import { writeFileAtomic } from './fs-utils.mjs';

export const ITEM_TYPE = Object.freeze({
  TEXT: 1,
  IMAGE: 2,
  VOICE: 3,
  FILE: 4,
  VIDEO: 5,
});

export const UPLOAD_MEDIA_TYPE = Object.freeze({
  IMAGE: 1,
  VIDEO: 2,
  FILE: 3,
});

export const MEDIA_LIMITS = Object.freeze({
  image: 20 * 1024 * 1024,
  video: 50 * 1024 * 1024,
  file: 100 * 1024 * 1024,
});

export const MAX_ATTACHMENTS = 4;
export const DEFAULT_CDN_BASE_URL = 'https://novac2c.cdn.weixin.qq.com/c2c';

const HEX_32_RE = /^[0-9a-fA-F]{32}$/;
const BASE64_RE = /^[A-Za-z0-9+/]+={0,2}$/;

function sanitizeFileName(name, fallback = 'attachment.bin') {
  if (typeof name !== 'string' || !name.trim()) return fallback;
  // Strip Windows/POSIX directory traversal segments and control characters.
  const leaf = name.replace(/[\r\n\0]/g, '').split(/[/\\]/).pop() || '';
  const cleaned = leaf.trim();
  if (!cleaned || cleaned === '.' || cleaned === '..') return fallback;
  return cleaned;
}

export function cipherSize(rawSize) {
  if (!Number.isInteger(rawSize) || rawSize < 0) {
    throw new Error('invalid_raw_size');
  }
  return (Math.floor(rawSize / 16) + 1) * 16;
}

export function encryptAesEcb(plainBuf, keyBytes) {
  const data = Buffer.isBuffer(plainBuf) ? plainBuf : Buffer.from(plainBuf);
  const key = Buffer.isBuffer(keyBytes) ? keyBytes : Buffer.from(keyBytes);
  if (key.length !== 16) throw new Error('invalid_aes_key_length');
  const cipher = createCipheriv('aes-128-ecb', key, null);
  cipher.setAutoPadding(true);
  return Buffer.concat([cipher.update(data), cipher.final()]);
}

export function decryptAesEcb(cipherBuf, keyBytes) {
  const data = Buffer.isBuffer(cipherBuf) ? cipherBuf : Buffer.from(cipherBuf);
  const key = Buffer.isBuffer(keyBytes) ? keyBytes : Buffer.from(keyBytes);
  if (key.length !== 16) throw new Error('invalid_aes_key_length');
  if (data.length === 0 || data.length % 16 !== 0) {
    throw new Error('invalid_ciphertext_length');
  }
  const decipher = createDecipheriv('aes-128-ecb', key, null);
  decipher.setAutoPadding(true);
  return Buffer.concat([decipher.update(data), decipher.final()]);
}

export function encodeAesKeyForSend(aeskeyHex) {
  if (typeof aeskeyHex !== 'string' || !HEX_32_RE.test(aeskeyHex)) {
    throw new Error('invalid_aes_key_hex');
  }
  return Buffer.from(aeskeyHex.toLowerCase(), 'ascii').toString('base64');
}

export function parseAesKey(input) {
  if (Buffer.isBuffer(input)) {
    if (input.length === 16) return input;
    throw new Error('invalid_aes_key');
  }
  if (typeof input !== 'string' || !input.trim()) {
    throw new Error('missing_aes_key');
  }
  const trimmed = input.trim();
  // Raw 32-char hex string (e.g. image_item.aeskey)
  if (HEX_32_RE.test(trimmed)) {
    return Buffer.from(trimmed, 'hex');
  }
  // Standard base64 (strict alphabet check prevents silent Buffer stripping)
  if (!BASE64_RE.test(trimmed) || trimmed.length % 4 !== 0) {
    throw new Error('invalid_aes_key');
  }
  const decoded = Buffer.from(trimmed, 'base64');
  if (decoded.length === 16) {
    return decoded;
  }
  if (decoded.length === 32) {
    const asAscii = decoded.toString('ascii');
    if (HEX_32_RE.test(asAscii)) {
      return Buffer.from(asAscii, 'hex');
    }
  }
  throw new Error('invalid_aes_key');
}

function isAllowedWeixinUrl(rawUrl, allowAnyHost = false) {
  try {
    const u = new URL(rawUrl);
    if (u.username || u.password || u.hash) return false;
    if (allowAnyHost) return u.protocol === 'https:' || u.protocol === 'http:';
    return u.protocol === 'https:' && (u.hostname === 'weixin.qq.com' || u.hostname.endsWith('.weixin.qq.com'));
  } catch {
    return false;
  }
}

function cdnRedirectError(response) {
  if (!response.redirected && !(response.status >= 300 && response.status < 400)) return null;
  void response.body?.cancel?.().catch(() => {});
  return new Error('cdn_redirect_refused');
}

export function resolveCdnUploadUrl({
  upload_full_url,
  upload_param,
  filekey,
  cdnBaseUrl = DEFAULT_CDN_BASE_URL,
  allowAnyHost = false,
}) {
  if (typeof upload_full_url === 'string' && upload_full_url && isAllowedWeixinUrl(upload_full_url, allowAnyHost)) {
    return upload_full_url;
  }
  if (!upload_param) throw new Error('missing_upload_param');
  if (!filekey) throw new Error('missing_filekey');
  const base = cdnBaseUrl.replace(/\/+$/, '');
  return `${base}/upload?encrypted_query_param=${encodeURIComponent(upload_param)}&filekey=${encodeURIComponent(filekey)}`;
}

export function resolveCdnDownloadUrl({
  media,
  cdnBaseUrl = DEFAULT_CDN_BASE_URL,
  allowAnyHost = false,
}) {
  const fullUrl = media?.full_url;
  if (typeof fullUrl === 'string' && fullUrl && isAllowedWeixinUrl(fullUrl, allowAnyHost)) {
    return fullUrl;
  }
  const param = media?.encrypt_query_param;
  if (!param) throw new Error('missing_encrypt_query_param');
  const base = cdnBaseUrl.replace(/\/+$/, '');
  return `${base}/download?encrypted_query_param=${encodeURIComponent(param)}`;
}

export function mediaTypeForKind(kind) {
  const normalized = String(kind || '').toLowerCase();
  if (normalized === 'voice') throw new Error('voice_not_supported');
  if (normalized === 'image') return UPLOAD_MEDIA_TYPE.IMAGE;
  if (normalized === 'video') return UPLOAD_MEDIA_TYPE.VIDEO;
  if (normalized === 'file') return UPLOAD_MEDIA_TYPE.FILE;
  throw new Error(`unsupported_media_kind:${kind}`);
}

export function previewLocalMedia(kind, filePath) {
  mediaTypeForKind(kind);
  const normalized = String(kind).toLowerCase();
  let metadata;
  try { metadata = statSync(filePath); } catch { throw new Error('media_source_unavailable:' + normalized); }
  if (!metadata.isFile()) throw new Error('media_source_not_file:' + normalized);
  if (metadata.size === 0) throw new Error('empty_media_payload');
  const limit = MEDIA_LIMITS[normalized];
  if (metadata.size > limit) throw new Error('media_too_large:' + normalized + ':' + metadata.size + '>' + limit);
  return { kind: normalized, bytes: metadata.size };
}

export function buildMediaItem({ kind, encryptQueryParam, aeskeyHex, rawsize, filesize, rawfilemd5, fileName, playLength }) {
  const normalized = String(kind || '').toLowerCase();
  if (normalized === 'voice') throw new Error('voice_not_supported');
  const media = {
    encrypt_query_param: encryptQueryParam,
    aes_key: encodeAesKeyForSend(aeskeyHex),
    encrypt_type: 1,
  };
  if (normalized === 'image') {
    return {
      type: ITEM_TYPE.IMAGE,
      image_item: {
        media,
        mid_size: filesize,
      },
    };
  }
  if (normalized === 'file') {
    return {
      type: ITEM_TYPE.FILE,
      file_item: {
        media,
        file_name: sanitizeFileName(fileName, 'attachment.bin'),
        md5: rawfilemd5,
        len: String(rawsize),
      },
    };
  }
  if (normalized === 'video') {
    const video_item = {
      media,
      video_size: filesize,
      video_md5: rawfilemd5,
    };
    if (Number.isFinite(playLength) && playLength > 0) {
      video_item.play_length = Math.round(playLength);
    }
    return {
      type: ITEM_TYPE.VIDEO,
      video_item,
    };
  }
  throw new Error(`unsupported_media_kind:${kind}`);
}

function webhookSourcePath(root, name) {
  function within(path) {
    const rest = relative(root, path);
    return rest && !isAbsolute(rest) && rest !== '..' && !rest.startsWith('..' + sep);
  }
  try {
    const selected = resolve(root, name);
    if (within(selected)) {
      const actual = realpathSync(selected);
      if (within(actual)) return actual;
    }
  } catch { /* a path we cannot verify must not be opened for upload */ }
  throw new Error('webhook_output_refused');
}

export function verifyWebhookOutputFiles(sourceRoot, files) {
  if (!sourceRoot) throw new Error('webhook_output_refused');
  try {
    const seen = new Set();
    for (const name of files) {
      const file = lstatSync(webhookSourcePath(sourceRoot, name), { bigint: true });
      const identity = String(file.dev) + ':' + String(file.ino);
      if (!file.isFile() || !file.ino || file.size <= 0n || file.size > BigInt(MEDIA_LIMITS.file) || seen.has(identity)) {
        throw new Error('unsupported source');
      }
      seen.add(identity);
    }
  } catch { throw new Error('webhook_output_refused'); }
}

function readUploadSource(filePath, kind, limit, sourceRoot) {
  const selected = sourceRoot ? webhookSourcePath(sourceRoot, filePath) : filePath;
  let fd;
  try { fd = openSync(selected, 'r'); }
  catch (error) { if (sourceRoot) throw new Error('webhook_output_refused'); throw error; }
  try {
    if (sourceRoot) {
      try {
        const opened = fstatSync(fd, { bigint: true });
        const named = lstatSync(webhookSourcePath(sourceRoot, selected), { bigint: true });
        if (!opened.ino || !named.isFile() || named.ino !== opened.ino || named.dev !== opened.dev) throw new Error('source changed');
      } catch { throw new Error('webhook_output_refused'); }
    }
    const original = fstatSync(fd);
    if (!original.isFile()) throw new Error('media_source_not_file');
    if (original.size > limit) {
      throw new Error('media_too_large:' + kind + ':' + original.size + '>' + limit);
    }
    const data = Buffer.allocUnsafe(original.size);
    let offset = 0;
    while (offset < data.length) {
      const bytes = readSync(fd, data, offset, data.length - offset, offset);
      if (bytes === 0) throw new Error('media_source_changed');
      offset += bytes;
    }
    const after = fstatSync(fd);
    if (after.size !== original.size || after.mtimeMs !== original.mtimeMs || after.ctimeMs !== original.ctimeMs) {
      throw new Error('media_source_changed');
    }
    return data;
  } finally {
    closeSync(fd);
  }
}

export async function uploadMedia({
  kind,
  buffer,
  filePath,
  sourceRoot,
  fileName,
  toUserId,
  playLength,
  requestUploadUrl,
  fetchImpl = fetch,
  cdnBaseUrl = DEFAULT_CDN_BASE_URL,
  allowAnyHost = false,
  maxAttempts = 3,
  baseDelayMs = 500,
  timeoutMs = 60_000,
  sleep = (ms) => new Promise((r) => setTimeout(r, ms)),
  randomBytesImpl = randomBytes,
}) {
  const normalizedKind = String(kind || '').toLowerCase();
  const uploadMediaType = mediaTypeForKind(normalizedKind);
  if (!toUserId || typeof toUserId !== 'string') throw new Error('missing_to_user_id');
  if (typeof requestUploadUrl !== 'function') throw new Error('missing_request_upload_url');

  const limit = MEDIA_LIMITS[normalizedKind];
  const rawBuf = buffer != null
    ? (Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer))
    : (filePath ? readUploadSource(filePath, normalizedKind, limit, sourceRoot) : null);

  if (!rawBuf || rawBuf.length === 0) throw new Error('empty_media_payload');
  if (rawBuf.length > limit) {
    throw new Error(`media_too_large:${normalizedKind}:${rawBuf.length}>${limit}`);
  }

  const rawsize = rawBuf.length;
  const filesize = cipherSize(rawsize);
  const rawfilemd5 = createHash('md5').update(rawBuf).digest('hex');
  const filekey = randomBytesImpl(16).toString('hex');
  const keyBytes = randomBytesImpl(16);
  const aeskeyHex = keyBytes.toString('hex');
  const cipherBuf = encryptAesEcb(rawBuf, keyBytes);

  if (cipherBuf.length !== filesize) {
    throw new Error(`ciphertext_size_mismatch:${cipherBuf.length}!=${filesize}`);
  }

  const uploadMeta = await requestUploadUrl({
    filekey,
    media_type: uploadMediaType,
    to_user_id: toUserId,
    rawsize,
    filesize,
    rawfilemd5,
    aeskey: aeskeyHex,
    no_need_thumb: true,
  });

  if (!uploadMeta || (!uploadMeta.upload_param && !uploadMeta.upload_full_url)) {
    throw new Error('upload_url_not_returned');
  }

  const targetUrl = resolveCdnUploadUrl({
    upload_full_url: uploadMeta.upload_full_url,
    upload_param: uploadMeta.upload_param,
    filekey,
    cdnBaseUrl,
    allowAnyHost,
  });

  let encryptQueryParam = '';
  let lastErr = null;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const ctrl = timeoutMs > 0 ? new AbortController() : null;
    const timer = ctrl ? setTimeout(() => ctrl.abort(), timeoutMs) : null;
    try {
      const res = await fetchImpl(targetUrl, {
        method: 'POST',
        headers: { 'content-type': 'application/octet-stream' },
        body: cipherBuf,
        redirect: 'manual',
        ...(ctrl ? { signal: ctrl.signal } : {}),
      });
      const redirectError = cdnRedirectError(res);
      if (redirectError) { lastErr = redirectError; break; }
      if (res.status === 200) {
        const headerVal = res.headers?.get?.('x-encrypted-param') || '';
        if (headerVal) {
          encryptQueryParam = headerVal;
          break;
        }
        lastErr = new Error('cdn_missing_encrypted_param');
      } else {
        lastErr = new Error(`cdn_upload_http_${res.status}`);
        // Do not retry 4xx client errors.
        if (res.status >= 400 && res.status < 500) break;
      }
    } catch (e) {
      lastErr = e;
    } finally {
      if (timer) clearTimeout(timer);
    }
    if (attempt < maxAttempts) await sleep(baseDelayMs * 2 ** (attempt - 1));
  }

  if (!encryptQueryParam) {
    throw lastErr || new Error('cdn_upload_failed');
  }

  const resolvedName = fileName || (filePath ? basename(filePath) : `${normalizedKind}.bin`);
  const item = buildMediaItem({
    kind: normalizedKind,
    encryptQueryParam,
    aeskeyHex,
    rawsize,
    filesize,
    rawfilemd5,
    fileName: resolvedName,
    playLength,
  });

  return {
    kind: normalizedKind,
    item,
    encrypt_query_param: encryptQueryParam,
    rawsize,
    filesize,
    rawfilemd5,
    file_name: resolvedName,
  };
}

export function extractMediaRefs(itemList) {
  if (!Array.isArray(itemList)) return [];
  const refs = [];
  for (let i = 0; i < itemList.length; i++) {
    const it = itemList[i];
    if (!it || typeof it !== 'object') continue;
    if (it.type === ITEM_TYPE.IMAGE && it.image_item?.media) {
      refs.push({
        index: i,
        type: ITEM_TYPE.IMAGE,
        kind: 'image',
        media: it.image_item.media,
        aeskey: it.image_item.aeskey || it.image_item.media?.aes_key || '',
        file_name: `image-${i}.jpg`,
        size: it.image_item.mid_size ?? null,
      });
    } else if (it.type === ITEM_TYPE.FILE && it.file_item?.media) {
      refs.push({
        index: i,
        type: ITEM_TYPE.FILE,
        kind: 'file',
        media: it.file_item.media,
        aeskey: it.file_item.media?.aes_key || '',
        file_name: sanitizeFileName(it.file_item.file_name, `file-${i}.bin`),
        size: it.file_item.len ? Number(it.file_item.len) : null,
      });
    } else if (it.type === ITEM_TYPE.VIDEO && it.video_item?.media) {
      refs.push({
        index: i,
        type: ITEM_TYPE.VIDEO,
        kind: 'video',
        media: it.video_item.media,
        aeskey: it.video_item.media?.aes_key || '',
        file_name: `video-${i}.mp4`,
        size: it.video_item.video_size ?? null,
      });
    }
  }
  return refs;
}

async function readMediaBody(response, maxBytes, offset = 0) {
  const tooLarge = (bytes) => new Error(`media_download_too_large:${offset + bytes}>${maxBytes}`);
  const reader = response.body?.getReader?.();
  if (!reader) {
    const data = Buffer.from(await response.arrayBuffer());
    if (offset + data.length > maxBytes) throw tooLarge(data.length);
    return data;
  }
  let bytes = 0;
  let complete = false;
  const parts = [];
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) {
        complete = true;
        break;
      }
      bytes += value.byteLength;
      if (offset + bytes > maxBytes) throw tooLarge(bytes);
      parts.push(Buffer.from(value));
    }
  } finally {
    if (!complete) void reader.cancel().catch(() => {});
    reader.releaseLock();
  }
  return parts.length === 1 ? parts[0] : Buffer.concat(parts, bytes);
}

function strongEntityTag(value) {
  return typeof value === 'string' && /^"[\x21\x23-\x7e\x80-\xff]*"$/.test(value) ? value : null;
}

function parseContentRange(headerVal) {
  if (typeof headerVal !== 'string') return null;
  const match = /^bytes\s+(\d+)-(\d+)\/(\d+|\*)$/i.exec(headerVal);
  if (!match) return null;
  const start = Number(match[1]);
  const end = Number(match[2]);
  const total = match[3] === '*' ? null : Number(match[3]);
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start > end
      || (total !== null && (!Number.isSafeInteger(total) || total <= end))) return null;
  return { start, end, total };
}

// Download encrypted media from CDN with HTTP Range resume and exponential backoff,
// then decrypt using AES-128-ECB + PKCS#7.
export async function downloadMedia({
  media,
  aeskey,
  kind = 'file',
  fileName = '',
  savePath = '',
  fetchImpl = fetch,
  cdnBaseUrl = DEFAULT_CDN_BASE_URL,
  allowAnyHost = false,
  maxAttempts = 4,
  baseDelayMs = 500,
  timeoutMs = 60_000,
  maxBytes = null,
  sleep = (ms) => new Promise((r) => setTimeout(r, ms)),
}) {
  if (!media || typeof media !== 'object') throw new Error('missing_media');
  // Prefer explicit inbound aeskey (e.g. image_item.aeskey 32-char hex) before media.aes_key.
  const keyBytes = parseAesKey(aeskey || media.aes_key);
  const url = resolveCdnDownloadUrl({ media, cdnBaseUrl, allowAnyHost });
  const normalizedKind = String(kind || 'file').toLowerCase();
  const effectiveMaxBytes = maxBytes != null
    ? maxBytes
    : ((MEDIA_LIMITS[normalizedKind] ?? MEDIA_LIMITS.file) + 16);

  const chunks = [];
  let downloaded = 0;
  let expectedTotal = null;
  let partialTag = null;
  let complete = false;
  let lastErr = null;
  function resetPartial() {
    chunks.length = 0;
    downloaded = 0;
    expectedTotal = null;
    partialTag = null;
  }

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const ctrl = timeoutMs > 0 ? new AbortController() : null;
    const timer = ctrl ? setTimeout(() => ctrl.abort(), timeoutMs) : null;
    try {
      const headers = {};
      if (downloaded > 0) {
        headers.Range = `bytes=${downloaded}-`;
        if (partialTag !== null) headers['If-Range'] = partialTag;
      }
      const res = await fetchImpl(url, {
        method: 'GET',
        headers,
        redirect: 'manual',
        ...(ctrl ? { signal: ctrl.signal } : {}),
      });
      const redirectError = cdnRedirectError(res);
      if (redirectError) { lastErr = redirectError; break; }
      const advertisedTag = res.headers?.get?.('etag') ?? null;
      const currentTag = strongEntityTag(advertisedTag);
      if (res.status === 200) {
        const cl = res.headers?.get?.('content-length');
        const parsedCl = cl != null && cl !== '' ? Number(cl) : null;
        if (parsedCl != null && Number.isFinite(parsedCl) && parsedCl > effectiveMaxBytes) {
          void res.body?.cancel().catch(() => {});
          throw new Error(`media_download_too_large:${parsedCl}>${effectiveMaxBytes}`);
        }
        // Full response (either first attempt or server ignored Range)
        const buf = await readMediaBody(res, effectiveMaxBytes);
        chunks.length = 0;
        chunks.push(buf);
        downloaded = buf.length;
        partialTag = currentTag;
        expectedTotal = (parsedCl != null && Number.isFinite(parsedCl) && parsedCl > 0) ? parsedCl : buf.length;
        if (downloaded >= expectedTotal) {
          complete = true;
          break;
        }
        lastErr = new Error(`truncated_download:${downloaded}/${expectedTotal}`);
      } else if (res.status === 206) {
        const range = parseContentRange(res.headers?.get?.('content-range'));
        const total = range?.total ?? expectedTotal;
        // RFC 9110 §14.4: unusable ranges must not be combined with stored bytes.
        if (!range || range.start !== downloaded || (total !== null && range.end >= total)
            || (expectedTotal !== null && range.total !== null && expectedTotal !== range.total)) {
          void res.body?.cancel().catch(() => {});
          resetPartial();
          throw new Error('cdn_download_invalid_range');
        }
        if (range.end >= effectiveMaxBytes || (total !== null && total > effectiveMaxBytes)) {
          void res.body?.cancel().catch(() => {});
          throw new Error(`media_download_too_large:${total ?? range.end + 1}>${effectiveMaxBytes}`);
        }
        // RFC 9110 13.1.5: with If-Range a conforming 206 is the same
        // representation, even if the response omits its ETag. Do not join
        // chunks when an explicit validator contradicts the earlier prefix.
        if (downloaded > 0 && advertisedTag !== null && currentTag !== partialTag) {
          void res.body?.cancel().catch(() => {});
          resetPartial();
          throw new Error('cdn_download_version_changed');
        }
        if (downloaded === 0) partialTag = currentTag;
        const buf = await readMediaBody(res, effectiveMaxBytes, downloaded);
        if (buf.length !== range.end - range.start + 1) {
          resetPartial();
          throw new Error('cdn_download_invalid_range');
        }
        chunks.push(buf);
        downloaded += buf.length;
        expectedTotal = total;
        if (expectedTotal !== null && downloaded === expectedTotal) {
          complete = true;
          break;
        }
        lastErr = new Error(`partial_download:${downloaded}/${expectedTotal ?? '?'}`);
      } else if (res.status === 416) {
        // Range not satisfiable: reset offset and retry full download from byte 0.
        resetPartial();
        lastErr = new Error('cdn_download_http_416');
      } else {
        lastErr = new Error(`cdn_download_http_${res.status}`);
        if (res.status >= 400 && res.status < 500) break;
      }
    } catch (e) {
      lastErr = e;
      if (String(e?.message || '').startsWith('media_download_too_large:')) break;
    } finally {
      if (timer) clearTimeout(timer);
    }
    if (attempt < maxAttempts) await sleep(baseDelayMs * 2 ** (attempt - 1));
  }

  if (!complete) {
    throw lastErr || new Error('cdn_download_incomplete');
  }

  const cipherBuf = Buffer.concat(chunks);
  const plainBuf = decryptAesEcb(cipherBuf, keyBytes);

  if (savePath) {
    writeFileAtomic(savePath, plainBuf, { mode: 0o600, dirMode: 0o700 });
  }

  return {
    kind,
    file_name: fileName || (savePath ? basename(savePath) : ''),
    size: plainBuf.length,
    path: savePath || null,
    buffer: plainBuf,
  };
}
