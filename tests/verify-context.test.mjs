import test from 'node:test';
import assert from 'node:assert/strict';
import { buildContextPrompt, makeNeedle } from '../verify/probes/context.js';

test('上下文：needle 格式固定', () => {
  const n = makeNeedle();
  assert.match(n, /^ID-[0-9A-F]{8}$/);
  assert.notEqual(makeNeedle(), makeNeedle());
});

test('上下文：长文本包含 needle，且位于中部', () => {
  const needle = 'ID-ABCD1234';
  const text = buildContextPrompt(8000, needle);
  assert.ok(text.length > 8000, `len=${text.length}`);
  const idx = text.indexOf(needle);
  assert.ok(idx > 0, '必须包含 needle');
  assert.ok(idx > text.length * 0.3 && idx < text.length * 0.6, `needle at ${idx}/${text.length}`);
});

test('上下文：长度有下限保护', () => {
  const text = buildContextPrompt(1, 'ID-AAAA1111');
  assert.ok(text.length > 500);
});

test('上下文：末尾问题明确要求只输出编号', () => {
  const text = buildContextPrompt(2000, 'ID-BBBB2222');
  assert.match(text, /只输出编号/);
  assert.match(text, /记录编号/);
});
