// One-shot, owner-only test path. It never forwards chat history.
import { DeepSeekPilotError } from '../adapters/deepseek-pilot.mjs';
import { hasConfirmedMessageId } from './fs-utils.mjs';

export const queuedAt = Symbol('bridge queued at');
export const queuedMonotonicAt = Symbol('monotonic bridge enqueue');
export const replayed = Symbol('bridge replay');
const TIMEOUT = Symbol('test timeout');
const DEEPSEEK_CONSENT_MS = 120_000;
const ACK = '已开启一次假后端测试。下一条由假后端回复，此后自动切回 Muse。';
const MOCK_REPLY = '【假后端测试】本条由本地假后端回复，未调用模型。下一条走 Muse。';
const DEEPSEEK_ACK = {
  ready: '已开启一次 DeepSeek 测试（两分钟内有效）。此私聊的下一条短文本会发送到 DeepSeek 并计费，此后自动回 Muse。可用 /ai cancel 取消。',
  scope_unverified: '【DeepSeek 测试未开启】无法验证当前私聊，请升级桥和中转，下一条走 Muse。',
  missing_key: '【DeepSeek 测试未开启】未配置密钥，下一条走 Muse。',
  budget_exhausted: '【DeepSeek 测试未开启】已到 10 次试跑上限，下一条走 Muse。',
  budget_unavailable: '【DeepSeek 测试未开启】无法确认试跑次数，下一条走 Muse。',
};

const scopeDigest = /^[a-f0-9]{64}$/;
function probeConversation(msg, binding) {
  const scope = msg.file_push_scope;
  return typeof binding === 'string' && scopeDigest.test(binding) && scope?.binding === binding
    && typeof scope.conversation === 'string' && scopeDigest.test(scope.conversation) ? scope.conversation : '';
}

function hasNonPlainProbeInput(msg) {
  return msg.ref_msg != null || msg.quote_msg_id != null || msg.quoted_message != null || msg.voice_text
    || msg.media?.length || msg.downloaded_media?.length
    || (msg.item_list != null && (!Array.isArray(msg.item_list)
      || msg.item_list.some(item => Number(item?.type) !== 1 || item?.ref_msg != null)));
}

function commandBackend(msg) {
  if (typeof msg.text !== 'string') return null;
  const match = /^\/ai[ \t]+(test|deepseek-test|cancel|status)$/i.exec(msg.text.trim());
  if (!match || hasNonPlainProbeInput(msg)) return null;
  const word = match[1].toLowerCase();
  return word === 'test' ? 'mock' : word === 'deepseek-test' ? 'deepseek' : word ?? null;
}

export function isAiTestCommand(msg) {
  return commandBackend(msg) !== null;
}

function deepSeekProbeText(msg) {
  if (hasNonPlainProbeInput(msg)) throw new DeepSeekPilotError('invalid_probe');
  const text = typeof msg.text === 'string' ? msg.text.trim() : '';
  if (!text || Buffer.byteLength(text, 'utf8') > 256) throw new DeepSeekPilotError('invalid_probe');
  return text;
}

async function generateMock({ simulateTimeout }) {
  if (simulateTimeout) await new Promise((resolve) => setTimeout(resolve, 1200));
  return MOCK_REPLY;
}

export function createAiTestSwitch({
  attempted, generate = generateMock, timeoutMs = 500, deepSeek, deepSeekTimeoutMs = 10_000,
  now = Date.now, probeClock = Date.now, monotonicNow = () => performance.now(),
} = {}) {
  let armed = null;
  function isArmedFor(msg, ownerUserId, binding) {
    if (armed && typeof binding === 'string' && scopeDigest.test(binding) && armed.binding !== binding) armed = null;
    if (armed?.backend === 'deepseek') {
      const age = probeClock() - armed.confirmedAt;
      if (!Number.isFinite(age) || age < 0 || age >= DEEPSEEK_CONSENT_MS) armed = null;
    }
    return Boolean(ownerUserId && armed?.owner === ownerUserId && msg.from_user_id === ownerUserId
      && armed.binding === binding && armed.conversation === probeConversation(msg, binding)
      && !msg[replayed] && !msg._attempts);
  }
  return {
    attempted,
    isArmedFor,
    async handle(msg, { command, sendOnce, log, binding }) {
      const conversation = probeConversation(msg, binding);
      if (binding && !conversation) return false; // Modern relay could not verify this chat.
      if (!command && !isArmedFor(msg, msg.from_user_id, binding)) return false;
      if (String(msg.message_id ?? '').trim() === '') {
        log('ai_test ignored: missing inbound message_id');
        return false;
      }
      const backend = command ? commandBackend(msg) : armed?.backend;
      if (!backend || attempted.has(msg)) return false;
      try {
        // A reservation is NOT a successful reply. Never retry uncertain
        // delivery, fall into Muse, or repeat a paid request after restart.
        attempted.mark(msg);
      } catch {
        log('ai_test skipped: could not save send reservation');
        return false;
      }
      const cancel = command && backend === 'cancel';
      const inspectStatus = command && backend === 'status';
      const wasArmed = (cancel || inspectStatus) && isArmedFor(msg, msg.from_user_id, binding);
      const reportedBackend = inspectStatus && wasArmed ? armed.backend : null;
      // Status never consumes a probe, and cancel is effective only in its verified chat.
      if (!inspectStatus && (!cancel || wasArmed)) armed = null;

      let modelStartedAt = null;
      let sentToWechatAt = null, modelStartedMonotonic = null, sentMonotonic = null;
      let usage;
      let status = 'backend_error';
      let timer;
      try {
        let text = ACK;
        let readiness;
        if (cancel) {
          text = wasArmed ? '已取消本次测试。下一条仍由默认助手处理。' : '当前私聊没有待用测试。';
        } else if (inspectStatus) {
          text = reportedBackend === 'deepseek' ? '当前私聊待用：DeepSeek 测试。查询不调用模型；下一条普通短文本会计费，可用 /ai cancel 取消。'
            : reportedBackend === 'mock' ? '当前私聊待用：假后端测试。查询不会用掉，下一条普通消息才触发。'
              : '当前私聊没有待用测试。下一条由默认助手处理。';
        } else if (command && backend === 'deepseek') {
          readiness = conversation ? (deepSeek?.availability() ?? 'missing_key') : 'scope_unverified';
          text = DEEPSEEK_ACK[readiness];
        } else if (!command) {
          const paid = backend === 'deepseek';
          const input = paid ? deepSeekProbeText(msg) : null;
          const controller = new AbortController();
          modelStartedAt = now();
          modelStartedMonotonic = monotonicNow();
          const result = await Promise.race([
            new Promise((resolve) => {
              timer = setTimeout(() => {
                resolve(TIMEOUT);
                controller.abort();
              }, paid ? deepSeekTimeoutMs : timeoutMs);
            }),
            paid ? deepSeek.generate(input, controller.signal)
              : generate({ simulateTimeout: msg.text?.trim() === '模拟超时' }),
          ]);
          if (result === TIMEOUT) {
            status = 'timeout';
            return false; // A late result has no path to sendOnce.
          }
          text = paid ? result.text : result;
          usage = paid ? result.usage : undefined;
        }
        status = 'send_unconfirmed';
        if (!hasConfirmedMessageId(await sendOnce(msg, text))) return false;
        if (command && (backend === 'mock' || readiness === 'ready')) {
          armed = { owner: msg.from_user_id, backend, binding, conversation, confirmedAt: probeClock() };
        }
        if (!command) {
          sentToWechatAt = now();
          sentMonotonic = monotonicNow();
        }
        status = 'confirmed';
        return true;
      } catch (error) {
        if (error instanceof DeepSeekPilotError) status = error.code;
        return false;
      } finally {
        clearTimeout(timer);
        if (!command) {
          const queuedMonotonic = msg[queuedMonotonicAt];
          const elapsed = (start, end) => Number.isFinite(start) && Number.isFinite(end) && end >= start
            ? Math.round(end - start) : null;
          const elapsed_ms = Number.isFinite(queuedMonotonic) ? {
            queued_to_backend_start: elapsed(queuedMonotonic, modelStartedMonotonic),
            backend_start_to_confirmed: elapsed(modelStartedMonotonic, sentMonotonic),
            queued_to_confirmed: elapsed(queuedMonotonic, sentMonotonic),
          } : null;
          log(JSON.stringify({
            event: 'ai_test_latency', backend,
            queued_at_ms: msg[queuedAt] ?? modelStartedAt,
            model_started_at_ms: modelStartedAt,
            sent_to_wechat_at_ms: sentToWechatAt,
            status, ...(elapsed_ms ? { elapsed_ms } : {}), ...usage,
          }));
        } else if (status !== 'confirmed') {
          log('ai_test control acknowledgement not confirmed; not retried');
        }
      }
    },
  };
}

