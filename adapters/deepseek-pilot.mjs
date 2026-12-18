// DeepSeek pilot: one short stateless request with a hard local attempt budget.
import { mkdirSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { readBoundedHttpJson } from '../src/http-body.mjs';

const ENDPOINT = 'https://api.deepseek.com/chat/completions';
const MODEL = 'deepseek-flash';
const MAX_PILOT_RESPONSE_BYTES = 64 * 1024;
const MAX_PILOT_ANSWER_BYTES = 4 * 1024;
const slots = Array.from({ length: 10 }, (_, index) => (index + 1) + '.slot');
const tokenCount = (n) => Number.isSafeInteger(n) && n >= 0 ? n : null;

export class DeepSeekPilotError extends Error {
  constructor(code) {
    super(code);
    this.code = code;
  }
}

export function createDeepSeekPilot({ apiKey = '', budgetDir, fetchImpl = globalThis.fetch } = {}) {
  const key = apiKey.trim();

  function availability() {
    if (!key) return 'missing_key';
    try {
      const used = new Set(readdirSync(budgetDir));
      return slots.every((name) => used.has(name)) ? 'budget_exhausted' : 'ready';
    } catch (error) {
      return error?.code === 'ENOENT' ? 'ready' : 'budget_unavailable';
    }
  }

  function reserveAttempt() {
    try {
      mkdirSync(budgetDir, { recursive: true, mode: 0o700 });
      // Atomic claim, shared by all bindings in this installation. No restart
      // or process crash can reopen a slot or allow an eleventh attempt.
      for (const name of slots) {
        try {
          writeFileSync(join(budgetDir, name), '', { flag: 'wx', mode: 0o600 });
          return;
        } catch (error) {
          if (error?.code !== 'EEXIST') throw error;
        }
      }
    } catch {
      throw new DeepSeekPilotError('budget_unavailable');
    }
    throw new DeepSeekPilotError('budget_exhausted');
  }

  return {
    availability,
    async generate(text, signal) {
      if (!key) throw new DeepSeekPilotError('missing_key');
      if (typeof text !== 'string' || !text.trim() || Buffer.byteLength(text, 'utf8') > 256) {
        throw new DeepSeekPilotError('invalid_probe');
      }
      signal?.throwIfAborted();
      reserveAttempt(); // An HTTP failure or client timeout still uses one slot.
      const res = await fetchImpl(ENDPOINT, {
        method: 'POST', redirect: 'error', signal,
        headers: { authorization: 'Bearer ' + key, 'content-type': 'application/json' },
        body: JSON.stringify({
          model: MODEL, messages: [{ role: 'user', content: text }],
          thinking: { type: 'disabled' }, max_tokens: 64, stream: false,
        }),
      });
      if (!res.ok) {
        void res.body?.cancel?.().catch(() => {});
        const code = res.status === 402 ? 'insufficient_balance'
          : res.status === 429 ? 'rate_limited'
          : res.status === 401 || res.status === 403 ? 'api_auth_failed' : 'api_error';
        throw new DeepSeekPilotError(code);
      }
      let data;
      try { data = await readBoundedHttpJson(res, MAX_PILOT_RESPONSE_BYTES); }
      catch { throw new DeepSeekPilotError('invalid_response'); }
      const answer = data?.choices?.[0]?.message?.content;
      if (typeof answer !== 'string' || !answer.trim() || Buffer.byteLength(answer.trim()) > MAX_PILOT_ANSWER_BYTES) {
        throw new DeepSeekPilotError('invalid_response');
      }
      return {
        text: '【DeepSeek 测试】' + answer.trim(),
        usage: {
          input_tokens: tokenCount(data.usage?.prompt_tokens),
          output_tokens: tokenCount(data.usage?.completion_tokens),
        },
      };
    },
  };
}

