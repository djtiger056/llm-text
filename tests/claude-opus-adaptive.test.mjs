import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';
import { buildThinkingParams } from '../llm-endpoint.js';

const window = { addEventListener() {} };
vm.runInNewContext(await readFile(new URL('../public/shared.js', import.meta.url), 'utf8'), { window, URL });
const builders = {
  server: buildThinkingParams,
  browser: (...args) => JSON.parse(JSON.stringify(window.LLMCommon.buildThinkingParams(...args)))
};
const relay = 'https://relay.example/v1';
for (const [name, build] of Object.entries(builders)) {
  test(`${name}: Opus 5.5 uses adaptive and output_config.effort without legacy budget`, () => {
    for (const model of ['claude-opus-5.5', 'claude-opus-5-5', 'CLAUDE-OPUS-5.5', 'claude-opus-5-5-20261201']) {
      for (const style of ['auto', 'anthropic', 'thinking']) {
        for (const [effort, expected] of [['minimal', 'low'], ['low', 'low'], ['medium', 'medium'], ['high', 'high'], ['xhigh', 'high'], ['invalid', 'medium'], [undefined, 'medium']]) {
          assert.deepEqual(build({ enabled: true, style, effort, budget: 8192 }, relay, model), {
            thinking: { type: 'adaptive' }, output_config: { effort: expected }
          }, `${model}/${style}/${effort}`);
        }
      }
    }
    assert.deepEqual(build({ enabled: 'true' }, relay, 'claude-opus-5.5'), {
      thinking: { type: 'adaptive' }, output_config: { effort: 'medium' }
    });
  });
  test(`${name}: Opus 5.5 omission and explicit styles retain intended semantics`, () => {
    for (const model of ['claude-opus-5.5', 'claude-opus-5-5']) {
      for (const style of ['auto', 'anthropic', 'thinking']) {
        assert.deepEqual(build({ enabled: false, style }, relay, model), {});
        assert.deepEqual(build(undefined, relay, model), {});
      }
      assert.deepEqual(build({ enabled: true, style: 'none' }, relay, model), {});
      assert.deepEqual(build({ enabled: true, style: 'openai', effort: 'low' }, relay, model), { reasoning_effort: 'low' });
    }
    for (const model of ['claude-opus-4-5', 'claude-opus-5-50', 'claude-opus-5.50', 'claude-opus-6']) {
      assert.deepEqual(build({ enabled: true, budget: 2048 }, relay, model), { thinking: { type: 'enabled', budget_tokens: 2048 } });
      assert.deepEqual(build({ enabled: false }, relay, model), { thinking: { type: 'disabled' } });
    }
  });
}
