import test from 'node:test';
import assert from 'node:assert/strict';
import { splitLongText } from '../src/chunking.mjs';

test('Unicode chunk boundaries preserve emoji, marks, and flags at ordinary budgets', () => {
  for (const glyph of ['🚀', '👩🏽‍💻', 'e\u0301', '🇨🇳']) {
    const prefix = '字'.repeat(11);
    const chunks = splitLongText(prefix + glyph + '尾', 12);
    assert.deepEqual(chunks, [prefix, glyph + '尾']);
    assert.ok(chunks.every(chunk => chunk.length <= 12 && !/\p{Surrogate}/u.test(chunk)));
  }
});

test('Unicode chunking makes progress when one glyph needs more UTF-16 units than the budget', () => {
  assert.deepEqual(splitLongText('字串', 0.5), ['字', '串']);
  const chunks = splitLongText('🚀然后', 1);
  assert.deepEqual(chunks, ['🚀', '然', '后']);
  assert.ok(chunks.every(chunk => !/\p{Surrogate}/u.test(chunk)));
});
