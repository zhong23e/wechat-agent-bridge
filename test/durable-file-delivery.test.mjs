import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { createDurableFileInboxAdapter, parseFileStatus, parseFileControl } from '../adapters/durable-file-inbox.mjs';
import { fileReplyTimedOut } from '../adapters/file-inbox.mjs';
import { processBatch } from '../scripts/bridge.mjs';

const proof = { binding: 'a'.repeat(64), conversation: 'b'.repeat(64) };
const scope = { owner: 'owner', botTail: 'bot1', fileBinding: proof.binding };
const ownerMsg = { from_user_id: 'owner', file_push_scope: proof };
const msg = (id, who = 'owner') => ({
  message_id: id, from_user_id: who, text: 'fixture task',
  context_token: 'local fixture only', create_time_ms: 1700000000000 + id, item_list: [],
  file_push_scope: proof,
});
function fixture(t, config = {}) {
  const base = resolve(tmpdir());
  const directory = mkdtempSync(join(base, 'durable-file-test-'));
  assert.equal(dirname(directory), base);
  t.after(() => { assert.equal(dirname(directory), base); rmSync(directory, { force: true, recursive: true }); });
  const journalDir = join(directory, '.run', 'file-work');
  const open = () => createDurableFileInboxAdapter({ dir: directory, journalDir, timeoutMs: 0, ...config });
  const inbox = id => join(directory, 'inbox', id + '-owner.json');
  const outbox = id => join(directory, 'outbox', id + '-owner.reply.json');
  const writeReply = id => writeFileSync(outbox(id), '{"text":"fixture reply"}');
  const index = join(journalDir, 'index.json');
  const modify = (id, fn) => {
    const records = JSON.parse(readFileSync(index, 'utf8'));
    const record = records.find(x => x.id === id + '-owner');
    fn(record);
    writeFileSync(index, JSON.stringify(records));
  };
  const progress = id => join(directory, 'outbox', id + '-owner.progress.json');
  const cancel = id => join(directory, 'control', id + '-owner.cancel.json');
  const staged = id => join(directory, '.inbox-stage', id + '-owner.stage');
  return { journalDir, open, inbox, outbox, writeReply, modify, progress, cancel, staged };
}

async function accept(a, m, s = scope) {
  let receipt;
  assert.equal((await a.onMessage(m, { scope: s, onAccepted: (_msg, id) => { receipt = id; } }))[fileReplyTimedOut], true);
  a.deferLateReply(m);
  assert.match(receipt, /^F-[0-9A-F]{10}$/);
  return receipt;
}

test('a staged, never-renamed request is safely published after restart and sends one confirmed reply', async (t) => {
  const f = fixture(t);
  const m = msg(1);
  const first = f.open();
  const receipt = await accept(first, m);
  const metadata = readFileSync(join(f.journalDir,'index.json'), 'utf8');
  assert.doesNotMatch(metadata, /fixture task|local fixture only/);
  writeFileSync(f.staged(1), readFileSync(f.inbox(1)));
  unlinkSync(f.inbox(1));
  f.modify(1, job => { job.publication = 'staged'; });
  const r = f.open();
  assert.equal(r.hasReadyLateReply(), true);
  assert.equal(r.claimLateReply(scope, () => true), null);
  assert.equal(JSON.parse(readFileSync(f.inbox(1),'utf8')).text, m.text);
  f.writeReply(1);
  const work = r.claimLateReply(scope, () => true);
  assert.equal(work.msg.message_id, 1);
  assert.equal(r.claimLateReply(scope, () => true), null);
  const result = await r.attempt(work.msg, work.reply, async (_msg, _reply, { beforeSend }) => {
    beforeSend(); return { ok: true, message_id: 17 };
  });
  assert.equal(result.state, 'confirmed');
  assert.equal(f.open().claimLateReply(scope, () => true), null);
  assert.match(f.open().status(scope, receipt), /微信上游已确认/);
  assert.equal(existsSync(f.inbox(1)), false);
  assert.equal(existsSync(f.outbox(1)), false);
});

test('restart after the persistent sending marker keeps result unknown and retains files', async (t) => {
  const f = fixture(t);
  const a = f.open();
  const receipt = await accept(a, msg(2));
  f.writeReply(2);
  const index = join(f.journalDir,'index.json');
  const records = JSON.parse(readFileSync(index,'utf8'));
  records[0].state = 'sending'; // The exact durable marker written before /send.
  writeFileSync(index,JSON.stringify(records));
  const r = f.open();
  assert.match(r.status(scope, receipt), /发送结果不明/);
  assert.equal(r.claimLateReply(scope, () => true), null);
  assert.equal(existsSync(f.inbox(2)), true);
  assert.equal(existsSync(f.outbox(2)), true);
});

test('expired and revoked tasks are not dispatched, and status never crosses account scope', async (t) => {
  let current = 1700000000000;
  const f = fixture(t, { lateMs: 100, now: () => current });
  const a = f.open();
  const receipt = await accept(a, msg(3));
  f.writeReply(3);
  assert.doesNotMatch(a.status({ ...scope, botTail: 'other' }, receipt), new RegExp(receipt));
  current += 101;
  assert.equal(a.hasReadyLateReply(), false);
  assert.equal(a.claimLateReply(scope, () => true), null);
  assert.match(a.status(scope, receipt), /过期/);
  await accept(a, msg(4));
  f.writeReply(4);
  assert.equal(a.claimLateReply(scope, () => false), null);
  assert.equal(a.claimLateReply(scope, () => true), null);
  assert.equal(existsSync(f.outbox(4)), true);
});

test('a superseded durable job cannot send even when its old output arrives', async (t) => {
  const f = fixture(t);
  const a = f.open();
  let once = true;
  const result = await processBatch([msg(5)], {
    adapter: a, ownerUserId: 'owner', lateFileScope: scope,
    sendReply: async () => assert.fail('no file was ready'),
    recheckNewer: async () => { if (!once) return []; once = false; return [msg(6)]; },
  });
  assert.equal(result.handled, 1);
  f.writeReply(5); f.writeReply(6);
  assert.equal(a.claimLateReply(scope, () => true).msg.message_id, 6);
  assert.equal(a.claimLateReply(scope, () => true), null);
});

test('queue pressure does not evict a pending accepted file task; status rejects attachments and quoted commands', async (t) => {
  const f = fixture(t, { limit: 1 });
  const a = f.open();
  const receipt = await accept(a, msg(7));
  await assert.rejects(a.onMessage(msg(8), { scope }), /full of live tasks/);
  assert.match(f.open().status(scope, receipt), /已接单/);
  assert.equal(parseFileStatus({ text: '/status', item_list: [{ type: 2 }] }), null);
  assert.equal(parseFileStatus({ text: '/status', ref_msg: { content: 'not a command' } }), null);
  assert.equal(parseFileStatus({ text: '/status ' + receipt.toLowerCase() }).receipt, receipt);
});

test('durable media is not ready while the original file is still growing', async (t) => {
  let current = 1700000010000;
  const f = fixture(t, { lateMs: 2000, now: () => current });
  const a = f.open();
  await accept(a, msg(9));
  const artifact = join(dirname(f.inbox(9)), '..', 'growing-demo.txt');
  writeFileSync(artifact, 'start');
  writeFileSync(f.outbox(9), JSON.stringify({ file_path: artifact }));
  assert.equal(a.hasReadyLateReply(), false);
  current += 80;
  writeFileSync(artifact, 'start plus the rest of the demo');
  assert.equal(a.hasReadyLateReply(), false);
  current += 70;
  assert.equal(a.claimLateReply(scope, () => true), null);
  current += 31;
  assert.equal(a.hasReadyLateReply(), true);
  assert.equal(a.claimLateReply(scope, () => true).reply.file_path, artifact);
});

test('received outbox is recovered without re-offering an already published or old request', async (t) => {
  const f = fixture(t);
  const a = f.open();
  const oldReceipt = await accept(a, msg(10));
  await accept(a, msg(11));
  f.modify(11, job => { delete job.publication; delete job.conversation; });
  unlinkSync(f.inbox(10));
  unlinkSync(f.inbox(11)); // A legacy producer may have already claimed both.
  const reopened = f.open();
  assert.equal(reopened.hasReadyLateReply(), false);
  assert.equal(reopened.claimLateReply(scope, () => true), null);
  for (const id of [10, 11]) {
    f.writeReply(id);
    const work = reopened.claimLateReply(scope, () => true);
    assert.equal(work.msg.message_id, id);
    assert.equal(existsSync(f.inbox(id)), false);
    const result = await reopened.attempt(work.msg, work.reply, async (_m, _r, ctl) => {
      ctl.beforeSend(); return { ok: true, message_id: id + 100 };
    });
    assert.equal(result.state, 'confirmed');
  }
  assert.match(reopened.status(scope, oldReceipt, ownerMsg), /已完成/);
});

test('restart can also recover a job journaled before staging and will not replay a claimed input', async (t) => {
  const f = fixture(t);
  await accept(f.open(), msg(12));
  f.modify(12, job => { job.publication = 'new'; });
  unlinkSync(f.inbox(12));
  const r = f.open();
  assert.equal(r.hasReadyLateReply(), true);
  assert.equal(r.claimLateReply(scope, () => true), null);
  assert.equal(existsSync(f.inbox(12)), true);
  unlinkSync(f.inbox(12));
  assert.equal(f.open().hasReadyLateReply(), false);
});

test('file lifecycle only reports running on correlated producer evidence and only cancels on matched stop ack', async (t) => {
  const f = fixture(t);
  const a = f.open();
  const receipt = await accept(a, msg(13));
  const task = JSON.parse(readFileSync(f.inbox(13), 'utf8')).file_task;
  assert.equal(task.receipt, receipt);
  assert.match(a.status(scope, receipt, ownerMsg), /已接单/);
  writeFileSync(f.progress(13), JSON.stringify({ receipt, job_token: 'other', state: 'running' }));
  assert.doesNotMatch(a.status(scope, receipt, ownerMsg), /执行中/);
  writeFileSync(f.progress(13), JSON.stringify({ ...task, state: 'running' }));
  assert.match(a.status(scope, receipt, ownerMsg), /后端已报告开始/);
  assert.match(a.cancel(scope, receipt, ownerMsg), /可能仍在执行/);
  assert.equal(existsSync(f.inbox(13)), false);
  const stop = JSON.parse(readFileSync(f.cancel(13), 'utf8'));
  writeFileSync(f.progress(13), JSON.stringify({ ...task, state: 'canceled', cancel_id: 'wrong-stop' }));
  assert.match(f.open().status(scope, receipt, ownerMsg), /已停止等待/);
  assert.deepEqual(JSON.parse(readFileSync(f.cancel(13), 'utf8')), stop);
  writeFileSync(f.progress(13), JSON.stringify({ ...stop, state: 'canceled' }));
  f.writeReply(13);
  assert.match(f.open().status(scope, receipt, ownerMsg), /后端确认已停止/);
  assert.equal(f.open().claimLateReply(scope, () => true), null);
  assert.equal(existsSync(f.outbox(13)), true);
});

test('owner commands require the exact original private chat and binding; malformed cancel stays inert', async (t) => {
  const f = fixture(t);
  const a = f.open();
  const receipt = await accept(a, msg(14));
  for (const denied of [
    { ...ownerMsg, from_user_id: 'guest' },
    { from_user_id: 'owner' },
    { ...ownerMsg, file_push_scope: { ...proof, conversation: 'c'.repeat(64) } },
  ]) {
    assert.doesNotMatch(a.status(scope, receipt, denied), /已接单/);
    assert.doesNotMatch(a.cancel(scope, receipt, denied), /已停止等待/);
  }
  assert.doesNotMatch(a.cancel({ ...scope, fileBinding: 'd'.repeat(64) }, receipt, ownerMsg), /已停止等待/);
  assert.equal(existsSync(f.cancel(14)), false);
  assert.deepEqual(parseFileControl({ text: '/cancel ' + receipt.toLowerCase() }), { kind: 'cancel', receipt });
  assert.deepEqual(parseFileControl({ text: '/cancel wrong' }), { kind: 'cancel', receipt: '' });
  assert.equal(parseFileControl({ text: '/cancel ' + receipt, quoted_message: { text: 'quote' } }), null);
  assert.equal(parseFileControl({ text: '/cancel ' + receipt, item_list: [{ type: 4 }] }), null);
  assert.doesNotMatch(a.cancel(scope, '', ownerMsg), /已停止等待/);
  assert.match(a.status(scope, receipt, ownerMsg), /已接单/);
});

test('an ordinary path after stop is never submitted even if media preparation already started', async (t) => {
  const f = fixture(t);
  const a = f.open();
  const receipt = await accept(a, msg(15));
  f.writeReply(15);
  const work = a.claimLateReply(scope, () => true);
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const sending = a.attempt(work.msg, work.reply, async (_m, _r, { beforeSend }) => {
    await gate;
    beforeSend();
    assert.fail('cancel occurred before the submission marker');
  });
  assert.match(a.status(scope, receipt, ownerMsg), /尚未提交/);
  assert.match(a.cancel(scope, receipt, ownerMsg), /已停止等待/);
  release();
  assert.equal((await sending).state, 'stopped');
  assert.equal(f.open().claimLateReply(scope, () => true), null);
  assert.equal(existsSync(f.outbox(15)), true);
});

test('after submission starts, cancel cannot retract it and missing confirmation remains unknown', async (t) => {
  const f = fixture(t);
  const a = f.open();
  const receipt = await accept(a, msg(16));
  f.writeReply(16);
  const work = a.claimLateReply(scope, () => true);
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const sending = a.attempt(work.msg, work.reply, async (_m, _r, { beforeSend }) => {
    beforeSend();
    await gate;
    return { ok: true };
  });
  assert.match(a.status(scope, receipt, ownerMsg), /已开始向微信提交/);
  assert.match(a.cancel(scope, receipt, ownerMsg), /不能撤回/);
  assert.equal(existsSync(f.cancel(16)), false);
  release();
  assert.equal((await sending).state, 'unknown');
  const reopened = f.open();
  assert.match(reopened.cancel(scope, receipt, ownerMsg), /发送结果不明/);
  assert.equal(reopened.claimLateReply(scope, () => true), null);
  assert.equal(existsSync(f.outbox(16)), true);
});

test('producer failure and prior unknown or confirmed results cannot cause another send', async (t) => {
  const f = fixture(t);
  const a = f.open();
  const receipt = await accept(a, msg(17));
  const task = JSON.parse(readFileSync(f.inbox(17), 'utf8')).file_task;
  writeFileSync(f.progress(17), JSON.stringify({ ...task, state: 'failed' }));
  f.writeReply(17);
  assert.equal(a.claimLateReply(scope, () => true), null);
  assert.match(a.status(scope, receipt, ownerMsg), /已明确失败/);
  assert.match(a.cancel(scope, receipt, ownerMsg), /已明确失败/);
});

test('a leftover result with a reused ID is not mistaken for a new task’s output', async (t) => {
  const f = fixture(t);
  const a = f.open();
  f.writeReply(18);
  const receipt = await accept(a, msg(18));
  assert.equal(f.open().claimLateReply(scope, () => true), null);
  assert.match(a.status(scope, receipt, ownerMsg), /等待后端回件/);
  writeFileSync(f.outbox(18), '{"text":"newly produced, same task slot"}');
  assert.equal(f.open().claimLateReply(scope, () => true).reply.text, 'newly produced, same task slot');
});
