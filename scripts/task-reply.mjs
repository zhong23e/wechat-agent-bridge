// File-mode Agent helper: publish one local response for an active durable task.
import { randomUUID } from 'node:crypto';
import { linkSync, lstatSync, unlinkSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import { setTimeout as delay } from 'node:timers/promises';
import { safeId, savedFileConversationMatches } from '../adapters/file-inbox.mjs';
import { resolveBindingPaths } from '../src/bindings.mjs';
import { readNonSecretEnvFile, readStableRegularText } from '../src/fs-utils.mjs';
import { MAX_FILE_TASK_JSON_BYTES as maxJson, MAX_FILE_TASK_JOURNAL_BYTES, MAX_FILE_TASK_RECORDS } from '../src/file-task-limits.mjs';
import { MEDIA_LIMITS } from '../src/media.mjs';
import { MAX_MEDIA_ATTACHMENTS } from '../src/relay-core.mjs';

const usage = 'Usage: node scripts/task-reply.mjs (--task <inbox-basename> | --receipt F-<10 hex digits>) [--binding <name>] [--text <reply> | --text-file <utf8-path>] [--file <path> ...] [--image <path>] [--video <path>]';
const modeUsage = {
  started: 'Usage: npm run task-started -- (--task <inbox-basename> | --receipt F-<10 hex digits>) [--binding <name>]',
  failed: 'Usage: npm run task-failed -- (--task <inbox-basename> | --receipt F-<10 hex digits>) [--binding <name>]',
  claim: 'Usage: npm run task-claim -- (--task <inbox-basename> | --next [--preview [--wait 1..60]] | --receipt F-<10 hex digits>) [--binding <name>]',
  canceled: 'Usage: npm run task-canceled -- --task <inbox-basename> (--check | --cancel-id <control-id>) [--binding <name>]',
};
const validId = /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,179}$/;
const validReceipt = /^F-[0-9A-F]{10}$/;
const validJobToken = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const pending = new Set(['waiting', 'running', 'ready']);
const MAX_REPLY_TEXT_FILE_BYTES = 16 * 1024;

function parse(argv) {
  const opts = {};
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--next' || argv[i] === '--preview' || argv[i] === '--check') {
      const flag = argv[i].slice(2);
      if (opts[flag]) throw new Error('invalid_arguments');
      opts[flag] = true;
      continue;
    }
    const match = /^--(task|binding|text|text-file|file|image|video|cancel-id|receipt|wait)(?:=([\s\S]*))?$/.exec(argv[i]);
    if (!match || (match[1] !== 'file' && Object.hasOwn(opts, match[1]))) throw new Error('invalid_arguments');
    const value = match[2] ?? argv[++i];
    if (!value || (match[2] === undefined && value.startsWith('--'))) throw new Error('missing_argument_value');
    if (match[1] === 'file') (opts.file ??= []).push(value);
    else opts[match[1]] = value;
  }
  return opts;
}

function readJson(path, maxBytes = maxJson) {
  try { return JSON.parse(readStableRegularText(path, maxBytes)); }
  catch { return null; }
}

function occupied(path) {
  try { lstatSync(path); return true; }
  catch (error) {
    if (error.code === 'ENOENT') return false;
    throw new Error('task_state_unavailable');
  }
}

function publishOnce(dir, key, payload, suffix = '.reply.json', already = 'reply_already_published') {
  const temp = join(dir, '.' + key + '.' + randomUUID() + '.draft');
  const destination = join(dir, key + suffix);
  writeFileSync(temp, payload, { encoding: 'utf8', flag: 'wx', mode: 0o600 });
  try {
    // A link publishes a complete file and cannot replace an existing result.
    try { linkSync(temp, destination); }
    catch (error) {
      if (error.code === 'EEXIST') throw new Error(already);
      throw new Error('reply_publication_failed');
    }
  } finally {
    try { unlinkSync(temp); } catch { /* the published result is unaffected */ }
  }
}

function checkedStopRequest(records, dir, key) {
  const rows = Array.isArray(records) && records.length <= MAX_FILE_TASK_RECORDS ? records.filter(row => row?.id === key) : [];
  const job = rows.length === 1 ? rows[0] : null;
  if (!job || !['stopped', 'canceled'].includes(job.state) || !validJobToken.test(job.cancelId ?? '')
      || !validJobToken.test(job.jobToken ?? '') || !validReceipt.test(job.receipt ?? '')) throw new Error('cancel_not_verified');
  const control = readJson(join(dir, 'control', key + '.cancel.json'));
  if (control?.cancel_id !== job.cancelId || control.receipt !== job.receipt || control.job_token !== job.jobToken) {
    throw new Error('cancel_not_verified');
  }
  return job;
}

function verifiedCancelAck(outbox, key, job) {
  const ack = readJson(join(outbox, key + '.cancel-ack.json'));
  return ack?.state === 'canceled' && ack.receipt === job.receipt && ack.job_token === job.jobToken && ack.cancel_id === job.cancelId;
}

function checkStop(records, binding, dir, key) {
  const job = checkedStopRequest(records, dir, key);
  const outbox = join(dir, 'outbox');
  const state = job.state === 'canceled' ? 'cancel_already_confirmed'
    : verifiedCancelAck(outbox, key, job) ? 'cancel_confirmation_queued_locally'
    : occupied(join(outbox, key + '.cancel-ack.json')) ? 'cancel_confirmation_unverified' : 'stop_requested';
  console.log(JSON.stringify({ ok: true, state, receipt: job.receipt, binding: binding.name }));
}

function confirmStop(records, binding, dir, key, cancelId) {
  const job = checkedStopRequest(records, dir, key);
  if (job.cancelId !== cancelId) throw new Error('cancel_not_verified');
  if (job.state === 'canceled') {
    console.log(JSON.stringify({ ok: true, state: 'cancel_already_confirmed', receipt: job.receipt, binding: binding.name }));
    return;
  }
  const suffix = '.cancel-ack.json';
  const outbox = join(dir, 'outbox');
  const payload = { receipt: job.receipt, job_token: job.jobToken, cancel_id: cancelId, state: 'canceled' };
  const matches = () => verifiedCancelAck(outbox, key, job);
  if (!matches()) {
    try { publishOnce(outbox, key, JSON.stringify(payload), suffix, 'cancel_confirmation_already_published'); }
    catch (error) { if (error.message !== 'cancel_confirmation_already_published' || !matches()) throw error; }
  }
  console.log(JSON.stringify({ ok: true, state: 'cancel_confirmation_queued_locally', receipt: job.receipt, binding: binding.name }));
}

function verifiedPendingTask(inbox, key, records) {
  if (!Array.isArray(records) || records.length > MAX_FILE_TASK_RECORDS) return null;
  const task = readJson(join(inbox, key + '.json'));
  const { receipt, job_token: token } = task?.file_task ?? {};
  if (!task || safeId(task) !== key || !validReceipt.test(receipt ?? '') || !validJobToken.test(token ?? '')) return null;
  const now = Date.now();
  const matches = records.filter(record => record?.id === key && record.receipt === receipt && record.jobToken === token
    && record.fromUser === task.from_user_id && savedFileConversationMatches(record, task) && pending.has(record.state)
    && Number.isFinite(record.expiresAt) && record.expiresAt > now);
  return matches.length === 1 ? matches[0] : null;
}

function claimTask(outbox, journal, job) {
  const { id, jobToken, receipt } = job;
  if (occupied(join(outbox, id + '.reply.json'))) throw new Error('task_has_output');
  if (job.state !== 'waiting' || occupied(join(outbox, id + '.progress.json'))) throw new Error('task_already_started');
  publishOnce(journal, id, JSON.stringify({ receipt, job_token: jobToken }), '.claim.json', 'task_already_claimed');
}

function claimNextTask(binding, inbox, outbox, journal, records, { preview }) {
  if (!Array.isArray(records) || records.length > MAX_FILE_TASK_RECORDS
      || records.some(row => !row || typeof row.id !== 'string' || !validId.test(row.id))
      || new Set(records.map(row => row.id)).size !== records.length) throw new Error('task_journal_unavailable');
  const now = Date.now();
  const candidates = records.filter(row => row.state === 'waiting' && Number.isSafeInteger(row.acceptedAt)
    && row.acceptedAt > 0 && row.acceptedAt <= now && Number.isFinite(row.expiresAt) && row.expiresAt > now)
    .sort((a,b) => a.acceptedAt - b.acceptedAt || a.id.localeCompare(b.id));
  for (const candidate of candidates) {
    const { id } = candidate;
    // Older claims are an ordinary empty-poll case. The atomic publish below still wins concurrent races.
    if (occupied(join(journal, id + '.claim.json'))) continue;
    const verified = verifiedPendingTask(inbox, id, [candidate]);
    if (!verified) continue;
    if (preview) {
      if (occupied(join(outbox, id + '.reply.json')) || occupied(join(outbox, id + '.progress.json'))) continue;
    } else {
      try { claimTask(outbox, journal, verified); }
      catch (error) {
        if (['task_already_claimed', 'task_already_started', 'task_has_output'].includes(error.message)) continue;
        throw error;
      }
    }
    return { ok: true, state: preview ? 'available' : 'claimed_locally',
      receipt: verified.receipt, binding: binding.name, task: id };
  }
  return { ok: true, state: 'no_task_available', binding: binding.name };
}

async function run(argv) {
  const mode = Object.hasOwn(modeUsage, argv[0]) ? argv.shift() : 'reply';
  if (argv.length === 1 && ['--help', '-h'].includes(argv[0])) {
    console.log(modeUsage[mode] ?? usage);
    return;
  }
  const opts = parse(argv);
  const statusOptions = mode === 'canceled' ? ['task', 'binding', 'cancel-id', 'check']
    : mode === 'claim' ? ['task', 'binding', 'next', 'receipt', 'preview', 'wait'] : ['task', 'binding', 'receipt'];
  if (mode !== 'reply' ? Object.keys(opts).some(key => !statusOptions.includes(key)) : 'cancel-id' in opts || 'next' in opts || 'preview' in opts || 'check' in opts || 'wait' in opts) {
    throw new Error('invalid_' + mode + '_arguments');
  }
  if (opts.preview && !opts.next) throw new Error('invalid_claim_arguments');
  if (opts.wait !== undefined && (!opts.next || !opts.preview || !/^(?:[1-9]|[1-5][0-9]|60)$/.test(opts.wait))) {
    throw new Error('invalid_claim_wait');
  }
  if (opts.check && opts['cancel-id'] !== undefined) throw new Error('invalid_canceled_arguments');
  const receiptSelector = opts.receipt?.toUpperCase();
  if (Number(Boolean(opts.next)) + Number(opts.task !== undefined) + Number(receiptSelector !== undefined) > 1) {
    throw new Error('invalid_' + mode + '_arguments');
  }
  if (receiptSelector !== undefined && !validReceipt.test(receiptSelector)) throw new Error('invalid_task_receipt');
  if (opts.text && opts['text-file']) throw new Error('ambiguous_reply_text');
  if ((opts.file?.length ?? 0) + Number(Boolean(opts.image)) + Number(Boolean(opts.video)) > MAX_MEDIA_ATTACHMENTS) {
    throw new Error('too_many_attachments');
  }
  let key = opts.task?.replace(/\.json$/, '');
  if (!opts.next && !receiptSelector && (!key || !validId.test(key))) throw new Error('invalid_task_name');
  const binding = resolveBindingPaths({ repoDir: process.cwd(), binding: opts.binding || process.env.BINDING });
  const config = readNonSecretEnvFile(binding.envFile);
  const dir = resolve(process.env.FILE_BRIDGE_DIR || config.FILE_BRIDGE_DIR || binding.fileBridgeDir);
  const inbox = join(dir, 'inbox');
  const outbox = join(dir, 'outbox');
  try {
    if (![inbox, outbox].every(path => lstatSync(path).isDirectory())) throw new Error();
  } catch { throw new Error('file_bridge_directory_unavailable'); }
  const journal = join(binding.runDir, 'file-delivery');
  const readRecords = () => readJson(join(journal, 'index.json'), MAX_FILE_TASK_JOURNAL_BYTES);
  if (opts.next) {
    const deadline = performance.now() + Number(opts.wait ?? 0) * 1000;
    while (true) {
      const result = claimNextTask(binding, inbox, outbox, journal, readRecords(), opts);
      const remaining = deadline - performance.now();
      if (result.state !== 'no_task_available' || remaining <= 0) {
        console.log(JSON.stringify(result));
        return;
      }
      await delay(Math.min(remaining, 300));
    }
  }
  const records = readRecords();
  if (mode === 'canceled') return opts.check ? checkStop(records, binding, dir, key) : confirmStop(records, binding, dir, key, opts['cancel-id']);
  if (receiptSelector) {
    if (!Array.isArray(records) || records.length > MAX_FILE_TASK_RECORDS) throw new Error('task_not_pending');
    const matches = records.filter(row => row?.receipt === receiptSelector);
    if (!matches.length) throw new Error('task_not_pending');
    if (matches.length !== 1 || records.filter(row => row?.id === matches[0]?.id).length !== 1) {
      throw new Error('task_receipt_ambiguous');
    }
    key = matches[0].id;
    if (typeof key !== 'string' || !validId.test(key)) throw new Error('task_not_pending');
  }
  const job = verifiedPendingTask(inbox, key, records);
  if (!job) throw new Error('task_not_pending');
  const { receipt, jobToken: token } = job;

  if (mode === 'claim') {
    claimTask(outbox, journal, job);
    console.log(JSON.stringify({ ok: true, state: 'claimed_locally', receipt, binding: binding.name,
      ...(receiptSelector ? { task: key } : {}) }));
    return;
  }

  if (mode === 'failed') {
    // Failure competes for the same terminal slot as a normal response.
    publishOnce(outbox, key, JSON.stringify({ task_failure: true, receipt, job_token: token }));
    console.log(JSON.stringify({ ok: true, state: 'failure_queued_locally', receipt, binding: binding.name }));
    return;
  }

  if (mode === 'started') {
    const suffix = '.progress.json';
    const matches = () => {
      const progress = readJson(join(outbox, key + suffix));
      return progress?.state === 'running' && progress.receipt === receipt && progress.job_token === token;
    };
    if (!matches()) {
      try {
        publishOnce(outbox, key, JSON.stringify({ receipt, job_token: token, state: 'running' }), suffix, 'progress_already_published');
      } catch (error) {
        if (error.message !== 'progress_already_published' || !matches()) throw error;
      }
    }
    console.log(JSON.stringify({ ok: true, state: 'started_locally', receipt, binding: binding.name }));
    return;
  }

  const reply = {};
  if (opts.text) {
    if (!opts.text.trim()) throw new Error('empty_reply_text');
    reply.text = opts.text;
  }
  if (opts['text-file']) {
    const text = readStableRegularText(resolve(opts['text-file']), MAX_REPLY_TEXT_FILE_BYTES, { fatalUtf8: true });
    if (text == null || text.includes('\0')) {
      throw new Error('text_source_unavailable (use a regular UTF-8 file up to 16 KiB; longer replies can be attachments via --file)');
    }
    if (!text.trim()) throw new Error('empty_reply_text_file');
    reply.text = text;
  }
  for (const kind of ['image', 'file', 'video']) {
    if (!opts[kind]) continue;
    const paths = (kind === 'file' ? opts.file : [opts[kind]]).map(path => resolve(path));
    if (new Set(paths).size !== paths.length) throw new Error('duplicate_attachments');
    for (const path of paths) {
      let st;
      try { st = lstatSync(path); } catch { throw new Error('media_source_unavailable:' + kind); }
      if (!st.isFile() || !st.size) throw new Error('media_source_unavailable:' + kind);
      if (st.size > MEDIA_LIMITS[kind]) throw new Error('media_too_large:' + kind);
    }
    if (paths.length > 1) reply.file_paths = paths;
    else reply[kind + '_path'] = paths[0];
  }
  if (!Object.keys(reply).length) throw new Error('empty_reply');
  const payload = JSON.stringify(reply);
  if (Buffer.byteLength(payload) > maxJson) throw new Error('reply_too_large');
  publishOnce(outbox, key, payload);
  console.log(JSON.stringify({ ok: true, state: 'queued_locally', receipt, binding: binding.name }));
}

try { await run(process.argv.slice(2)); }
catch (error) {
  console.error('Task reply failed: ' + error.message);
  process.exitCode = 1;
}
