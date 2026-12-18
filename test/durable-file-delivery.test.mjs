import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, unlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { createDurableFileInboxAdapter, parseFileStatus, parseFileControl } from '../adapters/durable-file-inbox.mjs';
import { fileReplyTimedOut } from '../adapters/file-inbox.mjs';
import { processBatch } from '../scripts/bridge.mjs';
import { writeFileAtomic } from '../src/fs-utils.mjs';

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
  let current = 1700000010000, elapsed = 0;
  const f = fixture(t, { lateMs: 2000, now: () => current, monotonicNow: () => elapsed });
  const a = f.open();
  await accept(a, msg(9));
  const artifact = join(dirname(f.inbox(9)), '..', 'growing-demo.txt');
  writeFileSync(artifact, 'start');
  writeFileSync(f.outbox(9), JSON.stringify({ file_path: artifact }));
  assert.equal(a.hasReadyLateReply(), false);
  current += 80; elapsed += 80;
  writeFileSync(artifact, 'start plus the rest of the demo');
  assert.equal(a.hasReadyLateReply(), false);
  current += 900; elapsed += 70;
  assert.equal(a.claimLateReply(scope, () => true), null, 'wall clock advance is not stability');
  elapsed += 31;
  assert.equal(a.hasReadyLateReply(), true);
  assert.equal(a.claimLateReply(scope, () => true).reply.file_path, artifact);
});

test('atomic same-size replacement with preserved mtime starts a fresh attachment settling interval',async t=>{
  let elapsed=0;const f=fixture(t,{monotonicNow:()=>elapsed});
  const a=f.open();await accept(a,msg(456));
  const path=join(dirname(f.inbox(456)),'..','same-size-offline-replacement.txt');
  const pinned=new Date(1700000000000);
  writeFileSync(path,'AAAA');utimesSync(path,pinned,pinned);
  writeFileSync(f.outbox(456),JSON.stringify({file_path:path}));
  const before=statSync(path);
  assert.equal(a.hasReadyLateReply(),false);
  elapsed=101;
  writeFileAtomic(path,'BBBB',{retryWindowsSharing:true});utimesSync(path,pinned,pinned);
  const after=statSync(path);
  assert.equal(after.mtimeMs,before.mtimeMs);
  assert.equal(after.size,before.size);
  assert.equal(a.hasReadyLateReply(),false,'same length and preserved mtime are not the same file');
  elapsed=202;
  assert.equal(a.hasReadyLateReply(),true);
  assert.equal(a.claimLateReply(scope,()=>true).reply.file_path,path);
  assert.equal(readFileSync(path,'utf8'),'BBBB');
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

test('task listing reuses the scoped journal and does not change the task or leak other bindings', async t=>{
  const f=fixture(t);
  const a=f.open();
  const receipt=await accept(a,msg(603));
  const otherConv={...proof,conversation:'f'.repeat(64)};
  const other=await accept(a,{...msg(604),file_push_scope:otherConv});
  const idx=join(f.journalDir,'index.json');
  const before=readFileSync(idx,'utf8');
  const list=a.tasks(scope,ownerMsg);
  assert.match(list,new RegExp(receipt+'：已接单'));
  assert.doesNotMatch(list,new RegExp(other+'|fixture task|local fixture only'));
  assert.equal(a.tasks(scope,{from_user_id:'owner'}),'');
  assert.equal(a.tasks(scope,{...ownerMsg,from_user_id:'guest'}),'');
  assert.doesNotMatch(a.tasks({...scope,fileBinding:'c'.repeat(64)},ownerMsg),new RegExp(receipt+'|'+other));
  assert.equal(readFileSync(idx,'utf8'),before);
  assert.equal(parseFileControl({text:'/tasks'}).kind,'tasks');
  assert.equal(parseFileControl({text:'/tasks',quote_msg_id:'20'}),null);
  assert.equal(parseFileControl({text:'/tasks',item_list:[{type:4}]}),null);
});

test('a matching Agent running signal appears in the task list without changing its journal', async t=>{
  const f=fixture(t);
  const a=f.open();
  const receipt=await accept(a,msg(608));
  const request=JSON.parse(readFileSync(f.inbox(608),'utf8'));
  const index=join(f.journalDir,'index.json');
  const before=readFileSync(index,'utf8');
  writeFileSync(f.progress(608),JSON.stringify({receipt,job_token:'bad-fixture-token',state:'running'}));
  assert.match(a.tasks(scope,ownerMsg),/已接单/);
  writeFileSync(f.progress(608),JSON.stringify({receipt,job_token:request.file_task.job_token,state:'running'}));
  assert.match(a.tasks(scope,ownerMsg),new RegExp(receipt+'：执行中'));
  assert.equal(readFileSync(index,'utf8'),before);
  assert.match(a.status(scope,receipt,ownerMsg),/后端已报告开始/);
  assert.equal(JSON.parse(readFileSync(index,'utf8'))[0].state,'running');
});

test('terminal failure signals need the current task token and cannot be mistaken for message payloads',async t=>{
  const f=fixture(t);
  const a=f.open();
  const receipt=await accept(a,msg(201));
  const token=JSON.parse(readFileSync(f.inbox(201),'utf8')).file_task.job_token;
  writeFileSync(f.outbox(201),JSON.stringify({task_failure:true,receipt,job_token:'wrong',text:'must not send'}));
  assert.equal(a.hasReadyLateReply(),false);
  assert.equal(a.claimLateReply(scope,()=>true),null);
  assert.match(a.status(scope,receipt,ownerMsg),/已接单/);
  writeFileSync(f.outbox(201),JSON.stringify({task_failure:true,receipt,job_token:token}));
  assert.equal(a.hasReadyLateReply(),true);
  assert.equal(a.claimLateReply(scope,()=>true),null);
  assert.match(f.open().status(scope,receipt,ownerMsg),/后端报告.*未向微信提交/);
  assert.match(f.open().status(scope,receipt,{...ownerMsg,file_push_scope:{...proof,conversation:'c'.repeat(64)}}),/没有找到/);
});

test('help requires a plain standalone bridged command, preserving the Agent namespace',()=>{
  assert.deepEqual(parseFileControl({text:'/BRIDGE help'}),{kind:'help'});
  assert.equal(parseFileControl({text:'/help'}),null);
  assert.equal(parseFileControl({text:'/bridge help now'}),null);
  assert.equal(parseFileControl({text:'/bridge help',quote_msg_id:'12'}),null);
  assert.equal(parseFileControl({text:'/bridge help',item_list:[{type:4}]}),null);
});

test('a valid delivery journal larger than a task JSON survives durable restart',t=>{
  const f=fixture(t);
  f.open();
  const receipt='F-0000000000';
  const records=Array.from({length:300},(_,i)=>({
    id:(7000+i)+'-owner',receipt:'F-'+i.toString(16).toUpperCase().padStart(10,'0'),owner:scope.owner,botTail:scope.botTail,fileBinding:scope.fileBinding,
    fromUser:'owner',state:'waiting',conversation:proof.conversation,expiresAt:Date.now()+60000,
    inputIds:Array.from({length:320},(_,j)=>String(i*1000+j).padStart(25,'7')),
  }));
  const body=JSON.stringify(records);
  assert.ok(Buffer.byteLength(body)>2*1024*1024);
  writeFileSync(join(f.journalDir,'index.json'),body);
  const recovered=f.open();
  assert.match(recovered.status(scope,receipt,ownerMsg),/已接单/);
  assert.equal(readFileSync(join(f.journalDir,'index.json'),'utf8'),body);
});

test('an over-budget admission cannot overwrite the previous durable journal or offer an unrecorded task',async t=>{
  const f=fixture(t,{journalBytes:4096});
  const a=f.open();
  const receipt=await accept(a,msg(421));
  const file=join(f.journalDir,'index.json');
  const before=readFileSync(file,'utf8');
  const extra=Array.from({length:200},(_,i)=>String(i).padStart(30,'8'));
  await assert.rejects(a.onMessage({...msg(422),message_ids:extra},{scope}),/durable file journal exceeds size limit/);
  assert.equal(readFileSync(file,'utf8'),before);
  assert.equal(existsSync(f.inbox(422)),false);
  assert.equal(existsSync(join(f.journalDir,'422-owner.request.json')),false);
  assert.match(f.open().status(scope,receipt,ownerMsg),/已接单/);
});

test('durable restart refuses duplicate task ids rather than silently overriding a confirmed record',async t=>{
  const f=fixture(t);
  await accept(f.open(),msg(430));
  const index=join(f.journalDir,'index.json');
  const [row]=JSON.parse(readFileSync(index,'utf8'));
  const invalid=JSON.stringify([{...row,state:'confirmed'},{...row,state:'waiting'}]);
  writeFileSync(index,invalid);
  assert.throws(f.open,/invalid durable file journal/);
  assert.equal(readFileSync(index,'utf8'),invalid);
});

test('an ambiguous receipt is never acted on in its private chat',async t=>{
  const f=fixture(t);
  const a=f.open();
  const receipt=await accept(a,msg(431));
  await accept(a,msg(432));
  f.modify(432,job=>{job.receipt=receipt;});
  const reopened=f.open();
  const index=join(f.journalDir,'index.json');
  const old=readFileSync(index,'utf8');
  assert.match(reopened.status(scope,receipt,ownerMsg),/任务号.*歧义/);
  assert.match(reopened.cancel(scope,receipt,ownerMsg),/任务号.*歧义/);
  assert.equal(readFileSync(index,'utf8'),old);
  assert.equal(existsSync(f.cancel(431)),false);
  assert.equal(existsSync(f.cancel(432)),false);
});

test('new admission reserves a different receipt when the natural hash is already in the journal',async t=>{
  const f=fixture(t);
  await accept(f.open(),msg(433));
  const natural='F-'+createHash('sha256').update(JSON.stringify([scope.owner,scope.botTail,'434-owner'])).digest('hex').slice(0,10).toUpperCase();
  f.modify(433,job=>{job.receipt=natural;});
  const a=f.open();
  const allocated=await accept(a,msg(434));
  assert.notEqual(allocated,natural);
  assert.match(a.status(scope,natural,ownerMsg),new RegExp(natural));
  assert.match(a.status(scope,allocated,ownerMsg),new RegExp(allocated));
});

test('a receipt shared by trusted different private chats remains separately scoped',async t=>{
  const f=fixture(t);
  const a=f.open();
  const receipt=await accept(a,msg(435));
  const different={...proof,conversation:'c'.repeat(64)};
  await accept(a,{...msg(436),file_push_scope:different});
  f.modify(436,job=>{job.receipt=receipt;job.state='confirmed';});
  const r=f.open();
  assert.match(r.status(scope,receipt,ownerMsg),/已接单/);
  assert.match(r.status(scope,receipt,{...ownerMsg,file_push_scope:different}),/上游已确认/);
});

test('file task status adds a bounded label only for measured wait or upstream confirmation',async t=>{
  let now=1700000000000;
  const f=fixture(t,{now:()=>now});
  const a=f.open();
  const receipt=await accept(a,msg(810));
  now+=5200;
  assert.match(a.status(scope,receipt,ownerMsg),/接单至今约 5 秒/);
  assert.doesNotMatch(a.tasks(scope,ownerMsg),/接单至今/);
  assert.match(a.tasks(scope,ownerMsg,'active'),new RegExp(receipt+'：[^\\n]+（接单至今约 5 秒）。'));
  f.writeReply(810);
  const ready=a.claimLateReply(scope,()=>true);
  assert.ok(ready);
  now+=3700;
  await a.attempt(ready.msg,ready.reply,async(_msg,_reply,{beforeSend})=>{
    beforeSend();
    return {ok:true,message_id:1212};
  });
  assert.match(a.status(scope,receipt,ownerMsg),/接单到微信上游确认约 8 秒/);
  now+=600000;
  assert.match(a.status(scope,receipt,ownerMsg),/接单到微信上游确认约 8 秒/);
  f.modify(810,r=>{r.confirmedAt=r.acceptedAt-1;});
  assert.doesNotMatch(f.open().status(scope,receipt,ownerMsg),/接单到微信上游确认/);
});

test('task status explains known delivery problems without exposing arbitrary diagnostics or encouraging retry',async t=>{
  const f=fixture(t);
  const a=f.open();
  const receipt=await accept(a,msg(811));
  f.modify(811,r=>{r.state='unknown';r.diagnostic={stage:'submit',reason:'relay_timeout',raw:'fixture-private-timeout'};});
  const reported=f.open().status(scope,receipt,ownerMsg);
  assert.match(reported,/回传时中转没有及时响应/);
  assert.match(reported,/不自动重发/);
  assert.doesNotMatch(reported,/relay_timeout|fixture-private-/);
  f.modify(811,r=>{r.diagnostic={stage:'submit',reason:'fixture-private-original-error'};});
  assert.doesNotMatch(f.open().status(scope,receipt,ownerMsg),/fixture-private-|回传时中转没有及时响应/);
});

test('file task paging counts matching statuses in order and inspects only the original private chat',async t=>{
  const f=fixture(t);
  const a=f.open(), failed=[];
  for(let i=0;i<11;i++){
    const id=820+i;
    const receipt=await accept(a,msg(id));
    if(i%2===0) failed.push([id,receipt]);
  }
  for(const [id] of failed) f.modify(id,r=>{r.state='failed';});
  const other=f.open();
  const path=join(f.journalDir,'index.json');
  const before=readFileSync(path,'utf8');
  const first=other.tasks(scope,ownerMsg,'attention',1);
  const second=other.tasks(scope,ownerMsg,'attention',2);
  assert.deepEqual(first.match(/F-[A-F0-9]{10}/g),failed.slice(1).map(([,r])=>r).reverse());
  assert.deepEqual(second.match(/F-[A-F0-9]{10}/g),[failed[0][1]]);
  assert.match(first,/更多：\/tasks attention 2/);
  assert.match(second,/第 2 页/);
  assert.doesNotMatch(second,/更多：/);
  assert.equal(other.tasks(scope,{...ownerMsg,from_user_id:'guest'},'attention',2),'');
  assert.equal(parseFileControl({text:'/tasks attention 2'}).page,2);
  assert.equal(parseFileControl({text:'/tasks 0'}).filter,'help');
  assert.equal(readFileSync(path,'utf8'),before);
});

test('contradictory local task route cannot claim, supersede or submit the original reply',async t=>{
  const f=fixture(t), adapter=f.open(), original=msg(9901);
  const receipt=await accept(adapter,original);
  const different={...original,file_push_scope:{...proof,conversation:'c'.repeat(64)}};
  await assert.rejects(adapter.onMessage(different,{scope}),/file_task_route_conflict/);
  f.writeReply(original.message_id);
  const work=adapter.claimLateReply(scope,()=>true);
  assert.ok(work);
  assert.deepEqual(work.msg.file_push_scope,proof);
  await assert.rejects(adapter.attempt(different,work.reply,()=>assert.fail('unexpected callback')),/file_task_route_conflict/);
  adapter.supersede(different);
  adapter.deferLateReply(different);
  assert.equal(adapter.admitted(different,scope),false);
  let sent=0;
  const finished=await adapter.attempt(work.msg,work.reply,async(source,reply,{beforeSend})=>{
    assert.deepEqual(source.file_push_scope,proof);
    assert.equal(reply.text,'fixture reply');
    beforeSend(); sent++; return {ok:true,message_id:9902};
  });
  assert.equal(finished.state,'confirmed');
  assert.equal(sent,1);
  assert.match(adapter.status(scope,receipt,ownerMsg),/上游已确认/);
  assert.equal(adapter.claimLateReply(scope,()=>true),null);
});

test('private task timing summarizes only measured upstream confirmation in the original chat',async t=>{
  let stamp=1700000000000;
  const f=fixture(t,{now:()=>stamp}), adapter=f.open();
  const alternative={...proof,conversation:'c'.repeat(64)};
  async function complete(task,duration){
    await accept(adapter,task); stamp+=duration;
    f.writeReply(task.message_id);
    const selected=adapter.claimLateReply(scope,()=>true);
    await adapter.attempt(selected.msg,selected.reply,async(_msg,_reply,{beforeSend})=>{
      beforeSend();return {ok:true,message_id:task.message_id+1};
    });
  }
  await complete(msg(881),2500);
  await complete(msg(882),7500);
  await complete({...msg(883),file_push_scope:alternative},95000);
  await accept(adapter,msg(884));
  const report=adapter.timing(scope,ownerMsg);
  assert.match(report,/已确认样本 2/);
  assert.match(report,/中位 5\.0 秒，最慢 7\.5 秒/);
  assert.match(report,/不是模型用时，也不代表手机已读/);
  assert.doesNotMatch(report,/F-[A-F0-9]{10}|95\.0 秒|fixture task/);
  assert.equal(adapter.timing(scope,{...ownerMsg,from_user_id:'guest'}),'');
  assert.match(adapter.timing(scope,{...ownerMsg,file_push_scope:alternative}),/已确认样本 1/);
  f.modify(882,r=>{r.confirmedAt=r.acceptedAt-1;});
  assert.match(f.open().timing(scope,ownerMsg),/已确认样本 1/);
});
