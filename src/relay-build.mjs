import { createHash } from 'node:crypto';
import { lstatSync, readFileSync } from 'node:fs';

// The loopback Node relay and its local dependencies, not configuration or runtime data.
const RELAY_SOURCES = [
  'bindings.mjs', 'delivery-receipt.mjs', 'fs-utils.mjs', 'http-body.mjs',
  'local-relay.mjs', 'relay-build.mjs', 'relay-core.mjs',
];

export function localRelayBuildFingerprint() {
  const hash = createHash('sha256');
  try {
    for (const name of RELAY_SOURCES) {
      const url = new URL(name, import.meta.url);
      const info = lstatSync(url);
      if (!info.isFile() || info.size > 1024 * 1024) return '';
      const content = readFileSync(url, 'utf8').replace(/\r\n/g, '\n');
      hash.update(JSON.stringify([name, content]));
    }
    return hash.digest('hex');
  } catch { return ''; }
}

export function compareRelayBuild(reported) {
  const installed = localRelayBuildFingerprint();
  if (!installed) return 'local_unavailable';
  if (typeof reported !== 'string' || !/^[a-f0-9]{64}$/.test(reported)) return 'not_reported';
  return reported === installed ? 'matches' : 'different';
}
