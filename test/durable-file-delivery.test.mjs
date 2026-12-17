import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { createDurableFileInboxAdapter, parseFileStatus } from '../adapters/durable-file-inbox.mjs';
import { fileReplyTimedOut } from '../adapters/file-inbox.mjs';
import { processBatch } from '../scripts/bridge.mjs';

const scope = { owner: 'owner', botTail: 'bot1' };
const msg = (id, who = 'owner') => ({
  message_id: id, from_user_id: who, text: 'fixture task',
  context_token: 'local fixture only', create_time_ms: 1700000000000 + id, item_list: [],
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
  return { journalDir, open, inbox, outbox, writeReply };
}

async function accept(a, m, s = scope) {
  let receipt;
  assert.equal((await a.onMessage(m, { scope: s, onAccepted: (_msg, id) => { receipt = id; } }))[fileReplyTimedOut], true);
  a.deferLateReply(m);
  assert.match(receipt, /^F-[0-9A-F]{10}$/);
  return receipt;
}

test('accepted file task restores missing public inbox after restart and sends one confirmed reply', async (t) => {
  const f = fixture(t);
  const m = msg(1);
  const first = f.open();
  const receipt = await accept(first, m);
  const metadata = readFileSync(join(f.journalDir,'index.json'), 'utf8');
  assert.doesNotMatch(metadata, /fixture task|local fixture only/);
  unlinkSync(f.inbox(1));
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
