#!/usr/bin/env node
// watch-inbox.mjs — resident inbox watcher (no cron, no polling agent).
//
// Watches the file-bridge inbox every second and only speaks up when a
// new WeChat message lands. No message = complete silence, so an agent
// hooked to this never burns tokens on empty checks.
//
// Usage:
//   node scripts/watch-inbox.mjs [--binding <name>] [--interval-ms 1000]
//                                [--once] [--active-only] [--exec "<command>"]
//
// - Default: print one JSON line per new message to stdout:
//     {"event":"wechat_message","file":"<inbox file name>","text":"..."}
//   Wire stdout to your agent's wake mechanism (see docs/muse-wake.md
//   for the Muse hook recipe with a dedicated side chat).
// - --exec "<command>": run the command on each new message with
//   WECHAT_INBOX_FILE / WECHAT_MESSAGE_TEXT in its environment.
// - --once: stop scanning after the first new message. If a hook is configured,
//   return its success or failure before exiting (not proof of Agent handling).
//
// Dedup is by inbox file name, remembered in .watch-inbox.seen next to
// the inbox, so a restart never re-wakes for an old message. The reply
// itself is still the agent's job: write outbox/<name>.reply.json with
// {"text":"..."} and the bridge sends it back to WeChat.
import { exec } from 'node:child_process';
import { createHash } from 'node:crypto';
import { appendFileSync, lstatSync, readdirSync, watch } from 'node:fs';
import { join, resolve } from 'node:path';
import { safeId, savedFileConversationMatches } from '../adapters/file-inbox.mjs';
import { resolveBindingPaths } from '../src/bindings.mjs';
import { acquireInstanceLock, readNonSecretEnvFile, readStableRegularText } from '../src/fs-utils.mjs';

import { MAX_FILE_TASK_JSON_BYTES as maxInboxJson, MAX_FILE_TASK_JOURNAL_BYTES, MAX_FILE_TASK_RECORDS } from '../src/file-task-limits.mjs';
const MAX_WAKE_BATCH = 8;
const MAX_PREVIEW_FILES = 50;
const MAX_WAKE_HISTORY_BYTES = 16 * 1024 * 1024;
const hookBaseEnv = new Set(['PATH', 'PATHEXT', 'COMSPEC', 'SYSTEMROOT', 'SYSTEMDRIVE', 'WINDIR',
  'HOME', 'USERPROFILE', 'TEMP', 'TMP', 'TMPDIR', 'LANG', 'LC_ALL', 'SHELL']);
const hookMessageFields = new Set(['WECHAT_INBOX_FILE', 'WECHAT_INBOX_FILES', 'WECHAT_MESSAGE_TEXT', 'WECHAT_WAKE_TIMINGS_MS']);
const taskKey = /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,179}$/;
const taskReceipt = /^F-[A-F0-9]{10}$/;
const taskToken = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;

function parseArgs(argv) {
  const opts = { binding: '', intervalMs: 1000, once: false, metadataOnly: false, activeOnly: false, batch: false, preview: false, historyStatus: false, timing: false, cleanEnv: false, fast: false, execCmd: null };
  for (let i = 0; i < argv.length; i++) {
    const option = argv[i];
    if (option === '--once') { opts.once = true; continue; }
    if (option === '--metadata-only') { opts.metadataOnly = true; continue; }
    if (option === '--active-only') { opts.activeOnly = true; continue; }
    if (option === '--batch') { opts.batch = true; continue; }
    if (option === '--preview') { opts.preview = true; continue; }
    if (option === '--history-status') { opts.historyStatus = true; continue; }
    if (option === '--timing') { opts.timing = true; continue; }
    if (option === '--clean-env') { opts.cleanEnv = true; continue; }
    if (option === '--fast') { opts.fast = true; continue; }
    if (!['--binding', '--interval-ms', '--exec'].includes(option)) throw new Error('unknown_option');
    const value = argv[++i];
    if (!value || value.startsWith('--')) throw new Error('missing_option_value');
    if (option === '--binding') opts.binding = value;
    else if (option === '--exec') opts.execCmd = value;
    else {
      const n = Number(value);
      if (!Number.isInteger(n) || n < 1 || n > 2_147_483_647) throw new Error('invalid_interval');
      opts.intervalMs = Math.max(100, n);
    }
  }
  if ((opts.preview || opts.historyStatus) && (opts.batch || opts.execCmd || opts.cleanEnv || opts.fast || (opts.preview && opts.historyStatus))) {
    throw new Error('preview_is_read_only');
  }
  if (opts.cleanEnv && (!opts.execCmd || !opts.metadataOnly)) throw new Error('clean_env_requires_metadata_exec');
  if (opts.timing && (!opts.activeOnly || !opts.metadataOnly || opts.preview || opts.historyStatus)) throw new Error('timing_requires_verified_metadata');
  if (opts.batch && (!opts.metadataOnly || !opts.activeOnly)) throw new Error('batch_requires_metadata_and_active');
  return opts;
}

const argv = process.argv.slice(2);
if (argv.length === 1 && ['--help', '-h'].includes(argv[0])) {
  console.log('Usage: node scripts/watch-inbox.mjs [--binding <name>] [--interval-ms 1000] [--once] [--metadata-only] [--active-only] [--batch | --preview | --history-status] [--exec <command>] [--clean-env] [--fast] [--timing]');
  process.exit(0);
}
let opts, inboxDir, seenFile, lockFile, journal;
try {
  opts = parseArgs(argv);
  const paths = resolveBindingPaths({ repoDir: process.cwd(), binding: opts.binding || process.env.BINDING || 'default' });
  const config = readNonSecretEnvFile(paths.envFile);
  const fileDir = resolve(process.env.FILE_BRIDGE_DIR || config.FILE_BRIDGE_DIR || paths.fileBridgeDir);
  inboxDir = join(fileDir, 'inbox');
  seenFile = join(fileDir, '.watch-inbox.seen');
  lockFile = join(fileDir, '.watch-inbox.lock');
  journal = join(paths.runDir, 'file-delivery');
} catch {
  console.error('watch-inbox: invalid arguments, binding, or local configuration; run with --help.');
  process.exit(1);
}

let seen, seenBytes = 0, watchLock, timer, nativeWatcher, eventTimer, nativeRetryAt = 0;

function validHistoryName(name) {
  return name.length > 5 && name.length <= 255 && name.endsWith('.json') && !/[\\/\x00-\x1f\x7f]/.test(name);
}

function stopScanning() {
  clearInterval(timer);
  timer = null;
  clearTimeout(eventTimer);
  eventTimer = null;
  nativeWatcher?.close();
  nativeWatcher = null;
}

function stopWithStateError(reason) {
  console.error('watch-inbox: ' + reason + '; preserve the existing inbox and wake history.');
  stopScanning();
  process.exitCode = 1;
  watchLock?.release();
  return false;
}

function initializeWatcher() {
  if (seen) return true;
  try { if (!lstatSync(inboxDir).isDirectory()) return false; }
  catch { return false; /* waiting for an inbox remains silent */ }
  try { watchLock = acquireInstanceLock(lockFile); }
  catch { return stopWithStateError('watch_lock_unavailable'); }
  if (!watchLock.ok) { watchLock = undefined; return stopWithStateError('watch_inbox_already_running'); }
  process.once('exit', () => watchLock.release());
  try {
    const history = readWakeHistory();
    seen = history;
    seenBytes = history.bytes;
    return true;
  } catch { return stopWithStateError('wake_history_unavailable'); }
}

function readWakeHistory() {
  let info;
  try { info = lstatSync(seenFile); }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
  const names = new Set(), entries = new Set();
  if (!info || (info.isFile() && info.size === 0)) return { names, entries, present: Boolean(info), bytes: 0 };
  const text = readStableRegularText(seenFile, MAX_WAKE_HISTORY_BYTES, { fatalUtf8: true });
  if (!text?.endsWith('\n')) throw new Error('wake_history_unavailable');
  for (const entry of text.slice(0, -1).split(/\r?\n/)) {
    const file = validHistoryName(entry) ? entry : /^@[a-f0-9]{32}\t(.+)$/.exec(entry)?.[1];
    if (!file || !validHistoryName(file)) throw new Error('wake_history_unavailable');
    entries.add(entry); names.add(file);
  }
  return { names, entries, present: true, bytes: Buffer.byteLength(text) };
}

function wakeHistoryEntry(file, job) {
  if (!job) return file;
  const fingerprint = createHash('sha256').update(job.jobToken).digest('hex').slice(0, 32);
  return '@' + fingerprint + '\t' + file;
}

function activeWaitingJobs() {
  const raw = readStableRegularText(join(journal, 'index.json'), MAX_FILE_TASK_JOURNAL_BYTES);
  if (raw === null) return null;
  try {
    const rows = JSON.parse(raw);
    if (!Array.isArray(rows) || rows.length > MAX_FILE_TASK_RECORDS) return null;
    const seenIds = new Set();
    const waiting = new Map();
    const now = Date.now();
    for (const row of rows) {
      if (typeof row?.id !== 'string' || !taskKey.test(row.id) || seenIds.has(row.id)) return null;
      seenIds.add(row.id);
      if (row.state === 'waiting' && Number.isSafeInteger(row.expiresAt) && row.expiresAt > now
          && typeof row.receipt === 'string' && taskReceipt.test(row.receipt)
          && typeof row.jobToken === 'string' && taskToken.test(row.jobToken)
          && typeof row.fromUser === 'string' && row.fromUser) waiting.set(row.id, row);
    }
    return waiting;
  } catch { return null; }
}

function claimAlreadyPresent(key) {
  try { lstatSync(join(journal, key + '.claim.json')); return true; }
  catch (error) { return error.code !== 'ENOENT'; }
}

function verifiedInboxTask(file, job) {
  const data = readStableRegularText(join(inboxDir, file), maxInboxJson);
  if (data === null) return null;
  try {
    const task = JSON.parse(data);
    if (!task || typeof task !== 'object' || Array.isArray(task)) return null;
    if (job && (safeId(task) !== job.id || task.from_user_id !== job.fromUser
        || task.file_task?.receipt !== job.receipt || task.file_task?.job_token !== job.jobToken
        || !savedFileConversationMatches(job, task))) return null;
    return task;
  } catch { return null; } // An incomplete file can become valid on the next scan.
}

function reportWakeHistory() {
  try {
    const history = readWakeHistory();
    return { ok: true, source: history.present ? 'local_wake_history' : 'not_created',
      unique_entries: history.entries.size, unique_filenames: history.names.size, used_bytes: history.bytes,
      capacity_bytes: MAX_WAKE_HISTORY_BYTES, remaining_bytes: MAX_WAKE_HISTORY_BYTES - history.bytes };
  } catch { return { ok: false, error: 'wake_history_unavailable' }; }
}

function previewReadyTasks() {
  const report = { ok: true, source: 'local_ready_snapshot', checked: 0, ready_waiting_wake: 0, already_notified: 0,
    incomplete_or_unmatched: 0, truncated: false };
  let files;
  try { files = readdirSync(inboxDir).filter(validHistoryName).sort(); }
  catch (error) {
    return error.code === 'ENOENT' ? { ...report, source: 'inbox_not_ready' } : { ok: false, error: 'inbox_unavailable' };
  }
  const waiting = activeWaitingJobs();
  if (!waiting) return { ok: false, error: 'active_journal_unavailable' };
  let history;
  try { history = readWakeHistory(); }
  catch { return { ok: false, error: 'wake_history_unavailable' }; }
  for (const file of files) {
    const key = file.slice(0, -5), job = waiting.get(key);
    if (!job || claimAlreadyPresent(key)) continue;
    if (report.checked === MAX_PREVIEW_FILES) { report.truncated = true; break; }
    report.checked++;
    if (!verifiedInboxTask(file, job)) report.incomplete_or_unmatched++;
    else if (history.entries.has(file) || history.entries.has(wakeHistoryEntry(file, job))) report.already_notified++;
    else report.ready_waiting_wake++;
  }
  return report;
}

function scanReadyTasks() {
  let inboxFiles = [];
  try {
    inboxFiles = readdirSync(inboxDir).filter(validHistoryName).sort();
  } catch {
    return null; // inbox not created yet: stay silent
  }
  // Untagged legacy entries continue to suppress by name. The unchecked mode
  // also suppresses tagged names, without guessing which task was verified.
  const unseen = inboxFiles.filter(file => !(opts.activeOnly ? seen.entries : seen.names).has(file));
  if (!unseen.length) return null;
  const waiting = opts.activeOnly ? activeWaitingJobs() : null;
  if (opts.activeOnly && !waiting) return null;
  const hits = [];
  for (const file of unseen) {
    const key = file.slice(0, -5);
    const job = waiting?.get(key);
    if (waiting && (!job || claimAlreadyPresent(key))) continue;
    const historyEntry = wakeHistoryEntry(file, job);
    if (seen.entries.has(historyEntry)) continue;
    const task = verifiedInboxTask(file, job);
    if (!task) continue;
    const now = opts.timing ? Date.now() : 0;
    const accepted = job?.acceptedAt;
    const waitMs = Number.isSafeInteger(accepted) && accepted > 0 && accepted <= now && now - accepted <= 30 * 86_400_000
      ? now - accepted : null;
    hits.push({ file, historyEntry, waitMs, text: !opts.metadataOnly && typeof task.text === 'string' ? task.text : '' });
    if (hits.length >= (opts.batch ? MAX_WAKE_BATCH : 1)) break;
  }
  if (!hits.length) return null;
  const addition = hits.map(hit => hit.historyEntry).join('\n') + '\n';
  const length = Buffer.byteLength(addition);
  if (seenBytes + length > MAX_WAKE_HISTORY_BYTES) { stopWithStateError('wake_history_size_limit'); return null; }
  try { appendFileSync(seenFile, addition); }
  catch { stopWithStateError('wake_history_write_unavailable'); return null; }
  seenBytes += length;
  for (const { file, historyEntry } of hits) { seen.names.add(file); seen.entries.add(historyEntry); }
  return hits;
}

let serialHookRunning = false;
function announce(hits) {
  const [hit] = hits;
  const files = opts.batch ? hits.map(item => item.file) : null;
  const timings = opts.timing ? hits.map(({file,waitMs}) => ({ file, accepted_to_wake_ms: waitMs })) : null;
  if (opts.execCmd) {
    const baseEnv = opts.cleanEnv ? Object.fromEntries(Object.entries(process.env)
      .filter(([key]) => hookBaseEnv.has(key.toUpperCase()))) : process.env;
    const env = { ...baseEnv };
    // Windows folds environment names; never inherit a prior task through a differently cased key.
    for (const key of Object.keys(env)) {
      if (hookMessageFields.has(key.toUpperCase())) delete env[key];
    }
    env.WECHAT_INBOX_FILE = hit.file;
    if (timings) env.WECHAT_WAKE_TIMINGS_MS = JSON.stringify(timings);
    if (files) env.WECHAT_INBOX_FILES = JSON.stringify(files);
    const serial = opts.batch || opts.fast;
    if (serial) serialHookRunning = true;
    if (!opts.metadataOnly) env.WECHAT_MESSAGE_TEXT = hit.text;
    const complete = error => {
      if (serial) {
        serialHookRunning = false;
        if (opts.fast) scheduleFastScan();
      }
      if (!error) return;
      // A failed shell may already have woken the Agent. Never retry it here.
      console.error('watch-inbox: wake_hook_failed_not_retried');
      if (opts.once) process.exitCode = 1;
    };
    try { exec(opts.execCmd, { env }, complete); }
    catch (error) { complete(error); }
  } else {
    const event = files ? { event: 'wechat_messages', files } : { event: 'wechat_message', file: hit.file };
    if (!opts.metadataOnly) event.text = hit.text;
    if (timings) {
      if (files) event.wake_timings_ms = timings;
      else event.accepted_to_wake_ms = timings[0].accepted_to_wake_ms;
    }
    process.stdout.write(`${JSON.stringify(event)}\n`);
  }
}

function scheduleFastScan() {
  if (!timer || eventTimer) return;
  eventTimer = setTimeout(() => { eventTimer = null; scanAndAnnounce(); }, 25);
}

function enableNativeWatch() {
  if (!opts.fast || nativeWatcher || Date.now() < nativeRetryAt) return;
  try {
    const local = watch(inboxDir, { persistent: false, encoding: 'utf8' }, (_type, filename) => {
      if (typeof filename !== 'string' || validHistoryName(filename)) scheduleFastScan();
    });
    nativeWatcher = local;
    const clear = () => { if (nativeWatcher === local) nativeWatcher = null; };
    local.on('error', () => { clear(); nativeRetryAt = Date.now() + 5000; local.close(); });
    local.once('close', clear);
  } catch { nativeRetryAt = Date.now() + 5000; /* Bounded polling remains active. */ }
}

function scanAndAnnounce() {
  if (serialHookRunning || !initializeWatcher()) return;
  enableNativeWatch();
  const hits = scanReadyTasks();
  if (!hits) return;
  if (opts.once) stopScanning();
  announce(hits);
  // One filesystem event can cover several files; keep draining only while
  // verified work exists. Hook-driven draining waits for its callback above.
  if (opts.fast && !opts.execCmd) scheduleFastScan();
}

if (opts.preview || opts.historyStatus) {
  const result = opts.historyStatus ? reportWakeHistory() : previewReadyTasks();
  console.log(JSON.stringify(result));
  process.exitCode = result.ok ? 0 : 1;
} else {
  timer = setInterval(scanAndAnnounce, opts.intervalMs);
  scanAndAnnounce();
}
