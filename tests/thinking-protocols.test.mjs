import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import vm from 'node:vm';
import { buildThinkingParams } from '../llm-endpoint.js';
import { ChannelStore } from '../channels-store.js';
const window = { addEventListener() {} };
vm.runInNewContext(await readFile(new URL('../public/shared.js', import.meta.url), 'utf8'), { window, URL });
const builders = { server: buildThinkingParams, browser: (...args) => JSON.parse(JSON.stringify(window.LLMCommon.buildThinkingParams(...args))) };
for (const [name, build] of Object.entries(builders)) {
  test(`${name}: explicit legacy styles override automatic Claude model rules`, () => {
    for (const model of ['claude-opus-5.5', 'claude-opus-5-5', 'claude-sonnet-5.5', 'claude-sonnet-5-5']) {
      assert.deepEqual(build({enabled:true,style:'anthropic',budget:2048},'https://relay.example/v1',model), {thinking:{type:'enabled',budget_tokens:2048}});
      assert.deepEqual(build({enabled:false,style:'anthropic'},'https://relay.example/v1',model), {thinking:{type:'disabled'}});
      assert.deepEqual(build({enabled:true,style:'thinking',budget:2048},'https://relay.example/v1',model), {thinking:{type:'enabled'}});
      assert.deepEqual(build({enabled:false,style:'thinking'},'https://relay.example/v1',model), {thinking:{type:'disabled'}});
    }
  });
  test(`${name}: explicit adaptive variants work independently of model and URL`, () => {
    for (const model of ['claude-opus-5.5','claude-sonnet-5-5','custom-model']) {
      for (const url of ['https://relay.example/v1','https://api.openai.com/v1']) {
        assert.deepEqual(build({enabled:true,style:'anthropic-adaptive',budget:8192},url,model),{thinking:{type:'adaptive'}});
        assert.deepEqual(build({enabled:true,style:'anthropic-adaptive-effort',effort:'high',budget:8192},url,model),{thinking:{type:'adaptive'},output_config:{effort:'high'}});
        for (const style of ['anthropic-adaptive','anthropic-adaptive-effort']) assert.deepEqual(build({enabled:false,style},url,model),{});
      }
    }
  });
}
test('channel restart preserves distinct protocols for the same model', async () => {
  const dir = await mkdtemp(join(tmpdir(),'thinking-protocols-'));
  try {
    const file=join(dir,'channels.json'); const store=new ChannelStore({file});
    for (const style of ['auto','anthropic','thinking','anthropic-adaptive','anthropic-adaptive-effort']) {
      await store.upsert({id:style,url:'https://relay.example/v1',model:'claude-opus-5.5',apiKey:'fixture-key',thinking:{enabled:true,style,effort:'high',budget:'2048'}});
    }
    const list=await new ChannelStore({file}).list();
    for (const item of list) assert.equal(item.thinking.style,item.id);
    assert.equal(list.length,5);
  } finally { await rm(dir,{recursive:true,force:true}); }
});
