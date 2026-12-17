import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createFileInboxAdapter, fileReplyTimedOut } from '../adapters/file-inbox.mjs';
import { processBatch } from '../scripts/bridge.mjs';

const scope = { owner: 'owner', botTail: 'bot1' };
const message = (id, from = 'owner') => ({
  message_id: id, from_user_id: from, context_token: 'fixture-context',
  create_time_ms: 1700000000000 + id, text: 'fixture task', item_list: [],
});

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'late-file-reply-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const state = join(dir, '.run', 'late.json');
  const open = () => createFileInboxAdapter({ dir, lateStateFile: state, timeoutMs: 0, pollMs: 5 });
  const inbox = (id, from = 'owner') => join(dir, 'inbox', id + '-' + from + '.json');
  const replyPath = (id, from = 'owner') => join(dir, 'outbox', id + '-' + from + '.reply.json');
  return { state, open, inbox, replyPath };
}

test('late file metadata survives adapter restart but a persisted claim cannot resend', async (t) => {
  const f = fixture(t);
  const initial = f.open();
  const inbound = message(11);
  assert.equal((await initial.onMessage(inbound))[fileReplyTimedOut], true);
  assert.equal(initial.deferLateReply(inbound, scope), true);
  assert.doesNotMatch(readFileSync(f.state, 'utf8'), /fixture-context|fixture task/);
  writeFileSync(f.replyPath(11), '{"file_path":');
  const restarted = f.open();
  assert.equal(restarted.hasReadyLateReply(), true);
  assert.equal(restarted.claimLateReply(scope, () => true), null);
  writeFileSync(f.replyPath(11), JSON.stringify({ file_path: 'demo.txt', file_name: 'demo.txt' }));
  const job = restarted.claimLateReply(scope, () => true);
  assert.equal(job.msg.context_token, 'fixture-context');
  assert.equal(job.reply.file_path, 'demo.txt');
  assert.equal(f.open().claimLateReply(scope, () => true), null);
  assert.equal(existsSync(f.inbox(11)), true);
  assert.equal(existsSync(f.replyPath(11)), true);
  restarted.completeLateReply(job.id);
  assert.equal(existsSync(f.inbox(11)), false);
  assert.equal(existsSync(f.replyPath(11)), false);
});

test('late file queue refuses old sessions, revoked senders, and tampered routing', async (t) => {
  const f = fixture(t);
  const a = f.open();
  const payload = (id, from) => writeFileSync(f.replyPath(id, from), '{"text":"fixture reply"}');
  for (const [id, from] of [[12, 'owner'], [13, 'guest'], [14, 'owner']]) {
    const m = message(id, from);
    await a.onMessage(m);
    assert.equal(a.deferLateReply(m, scope), true);
    payload(id, from);
    if (id === 12) {
      assert.equal(a.claimLateReply({ ...scope, botTail: 'bot2' }, () => true), null);
      assert.equal(a.claimLateReply(scope, () => true), null);
    }
    if (id === 13) {
      assert.equal(a.claimLateReply(scope, (sender) => sender === 'owner'), null);
      assert.equal(a.claimLateReply(scope, () => true), null);
    }
    if (id === 14) {
      writeFileSync(f.inbox(id), JSON.stringify({ ...m, from_user_id: 'guest' }));
      assert.equal(a.claimLateReply(scope, () => true), null);
    }
    assert.equal(existsSync(f.replyPath(id, from)), true);
  }
});

test('a late reply is armed only for the final message of a rechecked burst', async (t) => {
  const f = fixture(t);
  const a = f.open();
  const old = message(21);
  const newer = message(22);
  let first = true;
  const result = await processBatch([old], {
    adapter: a, ownerUserId: 'owner', lateFileScope: scope,
    sendReply: async () => assert.fail('nothing was ready during original dispatch'),
    recheckNewer: async () => { if (!first) return []; first = false; return [newer]; },
  });
  assert.equal(result.handled, 1);
  assert.equal(existsSync(f.inbox(21)), true);
  assert.equal(existsSync(f.inbox(22)), true);
  writeFileSync(f.replyPath(21), '{"text":"stale upstream result"}');
  writeFileSync(f.replyPath(22), '{"text":"reply for merged task"}');
  const job = a.claimLateReply(scope, () => true);
  assert.equal(job.msg.message_id, 22);
  assert.equal(job.reply.text, 'reply for merged task');
  assert.equal(a.claimLateReply(scope, () => true), null);
  assert.equal(existsSync(f.replyPath(21)), true);
});
