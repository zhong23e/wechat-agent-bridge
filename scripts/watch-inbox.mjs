#!/usr/bin/env node
// watch-inbox.mjs — resident inbox watcher (no cron, no polling agent).
//
// Watches the file-bridge inbox every second and only speaks up when a
// new WeChat message lands. No message = complete silence, so an agent
// hooked to this never burns tokens on empty checks.
//
// Usage:
//   node scripts/watch-inbox.mjs [--binding <name>] [--interval-ms 1000]
//                                [--once] [--exec "<command>"]
//
// - Default: print one JSON line per new message to stdout:
//     {"event":"wechat_message","file":"<inbox file name>","text":"..."}
//   Wire stdout to your agent's wake mechanism (see docs/muse-wake.md
//   for the Muse hook recipe with a dedicated side chat).
// - --exec "<command>": run the command on each new message with
//   WECHAT_INBOX_FILE / WECHAT_MESSAGE_TEXT in its environment.
// - --once: exit after the first new message (for hook-style runners
//   that re-arm the watcher themselves).
//
// Dedup is by inbox file name, remembered in .watch-inbox.seen next to
// the inbox, so a restart never re-wakes for an old message. The reply
// itself is still the agent's job: write outbox/<name>.reply.json with
// {"text":"..."} and the bridge sends it back to WeChat.
import { exec } from 'node:child_process';
import { appendFileSync, existsSync, readFileSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');

function parseArgs(argv) {
  const opts = { binding: 'default', intervalMs: 1000, once: false, execCmd: null };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--binding') opts.binding = argv[++i];
    else if (a === '--interval-ms') opts.intervalMs = Math.max(100, Number(argv[++i]) || 1000);
    else if (a === '--once') opts.once = true;
    else if (a === '--exec') opts.execCmd = argv[++i];
  }
  return opts;
}

const opts = parseArgs(process.argv.slice(2));
const inboxDir = join(ROOT, 'bindings', opts.binding, 'file-bridge', 'inbox');
const seenFile = join(ROOT, 'bindings', opts.binding, 'file-bridge', '.watch-inbox.seen');

const seen = new Set(
  existsSync(seenFile) ? readFileSync(seenFile, 'utf8').split('\n').filter(Boolean) : [],
);

function checkOnce() {
  let files = [];
  try {
    files = readdirSync(inboxDir).filter((f) => f.endsWith('.json')).sort();
  } catch {
    return null; // inbox not created yet: stay silent
  }
  for (const file of files) {
    if (seen.has(file)) continue;
    seen.add(file);
    appendFileSync(seenFile, `${file}\n`);
    let text = '';
    try {
      text = JSON.parse(readFileSync(join(inboxDir, file), 'utf8')).text || '';
    } catch { /* half-written file: wake anyway, agent re-reads */ }
    return { file, text };
  }
  return null;
}

function announce(hit) {
  if (opts.execCmd) {
    exec(opts.execCmd, {
      env: { ...process.env, WECHAT_INBOX_FILE: hit.file, WECHAT_MESSAGE_TEXT: hit.text },
    }, () => {});
  } else {
    process.stdout.write(`${JSON.stringify({ event: 'wechat_message', file: hit.file, text: hit.text })}\n`);
  }
}

const timer = setInterval(() => {
  const hit = checkOnce();
  if (!hit) return;
  announce(hit);
  if (opts.once) {
    clearInterval(timer);
    process.exit(0);
  }
}, opts.intervalMs);
