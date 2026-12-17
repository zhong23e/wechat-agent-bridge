// One-shot, owner-only test path. It never forwards chat history.
import { DeepSeekPilotError } from '../adapters/deepseek-pilot.mjs';
import { hasConfirmedMessageId } from './fs-utils.mjs';

export const queuedAt = Symbol('bridge queued at');
export const replayed = Symbol('bridge replay');
const TIMEOUT = Symbol('test timeout');
const ACK = '已开启一次假后端测试。下一条由假后端回复，此后自动切回 Muse。';
const MOCK_REPLY = '【假后端测试】本条由本地假后端回复，未调用模型。下一条走 Muse。';
const DEEPSEEK_ACK = {
  ready: '已开启一次 DeepSeek 测试。下一条短文本会发送到 DeepSeek 并计费，此后自动回 Muse。',
  missing_key: '【DeepSeek 测试未开启】未配置密钥，下一条走 Muse。',
  budget_exhausted: '【DeepSeek 测试未开启】已到 10 次试跑上限，下一条走 Muse。',
  budget_unavailable: '【DeepSeek 测试未开启】无法确认试跑次数，下一条走 Muse。',
};

function commandBackend(msg) {
  if (typeof msg.text !== 'string') return null;
  const match = /^\/ai[ \t]+(test|deepseek-test)$/i.exec(msg.text.trim());
  return !match ? null : match[1].toLowerCase() === 'test' ? 'mock' : 'deepseek';
}

export function isAiTestCommand(msg) {
  return commandBackend(msg) !== null;
}

function deepSeekProbeText(msg) {
  if (msg.ref_msg != null || msg.quote_msg_id != null || msg.quoted_message != null || msg.voice_text
    || msg.media?.length || msg.downloaded_media?.length
    || msg.item_list?.some((item) => Number(item?.type) !== 1)) {
    throw new DeepSeekPilotError('invalid_probe');
  }
  const text = typeof msg.text === 'string' ? msg.text.trim() : '';
  if (!text || Buffer.byteLength(text, 'utf8') > 256) throw new DeepSeekPilotError('invalid_probe');
  return text;
}

async function generateMock({ simulateTimeout }) {
  if (simulateTimeout) await new Promise((resolve) => setTimeout(resolve, 1200));
  return MOCK_REPLY;
}

export function createAiTestSwitch({
  attempted, generate = generateMock, timeoutMs = 500, deepSeek, deepSeekTimeoutMs = 10_000, now = Date.now,
} = {}) {
  let armed = null;
  return {
    attempted,
    isArmedFor(msg, ownerUserId) {
      return Boolean(ownerUserId && armed?.owner === ownerUserId && msg.from_user_id === ownerUserId
        && !msg[replayed] && !msg._attempts);
    },
    async handle(msg, { command, sendOnce, log }) {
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
      armed = null; // Consume before starting, even if backend/send fails.
      if (command && backend === 'mock') armed = { owner: msg.from_user_id, backend };

      let modelStartedAt = null;
      let sentToWechatAt = null;
      let usage;
      let status = 'backend_error';
      let timer;
      try {
        let text = ACK;
        let readiness;
        if (command && backend === 'deepseek') {
          readiness = deepSeek?.availability() ?? 'missing_key';
          text = DEEPSEEK_ACK[readiness];
        } else if (!command) {
          const paid = backend === 'deepseek';
          const input = paid ? deepSeekProbeText(msg) : null;
          const controller = new AbortController();
          modelStartedAt = now();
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
        if (command && readiness === 'ready') armed = { owner: msg.from_user_id, backend };
        if (!command) sentToWechatAt = now();
        status = 'confirmed';
        return true;
      } catch (error) {
        if (error instanceof DeepSeekPilotError) status = error.code;
        return false;
      } finally {
        clearTimeout(timer);
        if (!command) {
          log(JSON.stringify({
            event: 'ai_test_latency', backend,
            queued_at_ms: msg[queuedAt] ?? modelStartedAt,
            model_started_at_ms: modelStartedAt,
            sent_to_wechat_at_ms: sentToWechatAt,
            status, ...usage,
          }));
        } else if (status !== 'confirmed') {
          log('ai_test control acknowledgement not confirmed; not retried');
        }
      }
    },
  };
}

