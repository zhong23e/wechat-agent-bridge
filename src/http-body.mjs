export function isSafeHttpEndpoint(value, { allowQuery = false } = {}) {
  if (typeof value !== 'string' || value.trim() !== value || !/^https?:\/\//i.test(value)) return false;
  try {
    const url = new URL(value);
    return !url.username && !url.password && !value.includes('#') && (allowQuery || !value.includes('?'));
  } catch { return false; }
}

export async function readBoundedHttpText(response, maxBytes, { fatalUtf8 = false } = {}) {
  if (!response.body?.getReader) {
    const value = await response.text();
    if (new TextEncoder().encode(value).byteLength > maxBytes) throw new Error('http_response_too_large');
    return value;
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder('utf-8', { fatal: fatalUtf8 });
  let count = 0, text = '';
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) return text + decoder.decode();
      count += value.byteLength;
      if (count > maxBytes) throw new Error('http_response_too_large');
      text += decoder.decode(value, { stream: true });
    }
  } catch (error) {
    void reader.cancel().catch(() => {});
    throw error;
  } finally { reader.releaseLock(); }
}

export async function readBoundedHttpJson(response, maxBytes) {
  if (typeof response.text !== 'function') return response.json();
  return JSON.parse(await readBoundedHttpText(response, maxBytes));
}

const MAX_RELAY_METADATA_BYTES = 1024 * 1024;
export function readRelayResponseJson(response, path) {
  // An inbox snapshot can legitimately contain an entire retained backlog.
  if (path === '/inbox' || path.startsWith('/inbox?')) return response.json();
  return readBoundedHttpJson(response, MAX_RELAY_METADATA_BYTES);
}
