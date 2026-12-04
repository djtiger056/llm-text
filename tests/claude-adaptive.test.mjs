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
  test(`${name}: Sonnet 5.5 uses adaptive thinking without an incompatible token budget`, () => {
    for (const model of ['claude-sonnet-5-5', 'claude-sonnet-5.5', 'CLAUDE-SONNET-5-5', 'claude-sonnet-5-5-20261201']) {
      for (const style of ['auto', 'anthropic', 'thinking']) {
        assert.deepEqual(build({ enabled: true, style, effort: 'high', budget: 8192 }, relay, model), {
          thinking: { type: 'adaptive' }
        }, `${model} / ${style}`);
      }
    }
  });

  test(`${name}: Sonnet 5.5 omits thinking when disabled because the relay rejects disabled`, () => {
    for (const style of ['auto', 'anthropic', 'thinking']) {
      assert.deepEqual(build({ enabled: false, style }, relay, 'claude-sonnet-5-5'), {});
      assert.deepEqual(build(undefined, relay, 'claude-sonnet-5-5'), {});
    }
  });

  test(`${name}: legacy Claude and explicit parameter styles retain existing behavior`, () => {
    assert.deepEqual(build({ enabled: true, budget: 2048 }, relay, 'claude-sonnet-4-5'), {
      thinking: { type: 'enabled', budget_tokens: 2048 }
    });
    assert.deepEqual(build({ enabled: false }, relay, 'claude-sonnet-4-5'), { thinking: { type: 'disabled' } });
    assert.deepEqual(build({ enabled: true, style: 'none' }, relay, 'claude-sonnet-5-5'), {});
    assert.deepEqual(build({ enabled: true, style: 'openai', effort: 'low' }, relay, 'claude-sonnet-5-5'), {
      reasoning_effort: 'low'
    });
    assert.deepEqual(build({ enabled: true, budget: 2048 }, relay, 'claude-sonnet-5-50'), {
      thinking: { type: 'enabled', budget_tokens: 2048 }
    });
  });
}
