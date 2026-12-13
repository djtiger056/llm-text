/**
 * 评测中止：点了「中止」之后不能再有新的上游请求，而且能取消的请求要立刻取消。
 *
 * 现场问题是中止只在「每轮开头 / 探针之前」轮询一次，被测模型、裁判、模拟用户的
 * fetch 都不接收 signal —— 中止后仍会把这轮请求跑完，长尾时能拖几十秒；
 * 并且 run.status 最后被写成 done，历史列表把一次中止显示成「完成」。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { runEvaluation } from '../eval/runner.js';
import { callJudgeModel, judgeDialogue } from '../eval/judge.js';
import { getPersona, getScenario } from '../eval/dataset.js';

/**
 * 假上游：默认挂住不返回，直到测试显式 release()，
 * 这样才能区分「请求还在飞」和「请求已经被取消」。
 */
function startUpstream({ hangMs = 0 } = {}) {
  const state = { calls: 0 };
  let release = () => {};
  const gate = new Promise((resolve) => { release = resolve; });
  const server = http.createServer(async (req, res) => {
    state.calls += 1;
    let raw = '';
    for await (const chunk of req) raw += chunk;
    let body = {};
    try { body = JSON.parse(raw); } catch { body = {}; }
    // 默认只挂 5s：修复前这些用例应当「很快失败」而不是把测试进程拖住。
    // 计时器要手动清掉，否则它会一直吊着事件循环，让整个测试文件多等 5s。
    let timer = null;
    const timeout = new Promise((resolve) => { timer = setTimeout(resolve, hangMs || 5000); });
    await Promise.race([gate, timeout]);
    clearTimeout(timer);
    if (res.writableEnded || res.destroyed) return;
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({
      id: 'chatcmpl-test',
      object: 'chat.completion',
      created: 1,
      model: body.model || 'glm-5.3',
      choices: [{ index: 0, message: { role: 'assistant', content: '嗯，今天有点累。' }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 }
    }));
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      resolve({
        base: `http://127.0.0.1:${server.address().port}/v1`,
        get calls() { return state.calls; },
        release,
        close: () => new Promise((done) => {
          release();
          if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
          server.close(done);
        })
      });
    });
  });
}

function configFor(upstream) {
  return {
    models: [{ url: upstream.base, apiKey: 'sk-test', model: 'glm-5.3' }],
    scenarioIds: ['daily'],
    dialoguesPerScenario: 1,
    turns: 6,
    personaId: 'xiaoman',
    userMode: 'scripted'
  };
}

test('中止发生在第一次回答还在飞时：请求被取消、不再有新请求、run.status 为 stopped', async (t) => {
  const upstream = await startUpstream();
  t.after(() => upstream.close());
  let aborted = false;
  const timer = setTimeout(() => { aborted = true; }, 120);
  const startedAt = Date.now();
  let run;
  try {
    run = await runEvaluation(configFor(upstream), { isAborted: () => aborted });
  } finally {
    clearTimeout(timer);
  }
  const elapsed = Date.now() - startedAt;

  assert.equal(run.status, 'stopped', `中止后 run.status 必须是 stopped，实际 ${run.status}`);
  assert.ok(elapsed < 1200, `中止应立刻生效，不该等上游返回；实际耗时 ${elapsed}ms`);
  assert.equal(upstream.calls, 1, `中止后不应再发上游请求，实际共 ${upstream.calls} 次`);

  assert.equal(run.dialogues.length, 1, '已被中止的那段对话要保留下来给用户看');
  const dialogue = run.dialogues[0];
  assert.equal(dialogue.status, 'stopped', '中止不是错误，不能记成 error');
  assert.ok(!dialogue.error, '中止不应该写入 error 字段');
  assert.equal(run.summary.models[0].dialogues, 0, '半段对话不该被算进模型汇总');
  assert.equal(run.summary.models[0].errors, 0, '中止也不该被算成模型错误');
  // 不打分：残缺对话给数字会被当成结论（UI 里就是总分列的一个数字），
  // 而连贯性/多样性这些维度本来就是靠后面几轮才看得出来
  assert.equal(dialogue.score, null, '中止的对话不该带分数');
  assert.ok(!run.summary.models[0].flags.includes('no-judge'), '也不该被标成「没裁判」');

  // 人工评分队列只收完整对话：stopped 是半段，抽给人打分会被当成结论。
  // 这里直接拿真实 run 验证，而不是另造 fixture —— 免得状态口径和 runner 走偏。
  const { buildQueue, buildPairQueue } = await import('../eval/human.js');
  assert.deepEqual(buildQueue(run, { count: 8, seed: 11 }), [], '中止的半段对话不该进人工评分队列');
  assert.deepEqual(buildPairQueue(run, { count: 6, seed: 23 }), [], '也不该进盲评队列');
});

test('同时支持额外汇入的 AbortSignal（新调用方可以不再轮询）', async (t) => {
  const upstream = await startUpstream();
  t.after(() => upstream.close());
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 120);
  const startedAt = Date.now();
  let run;
  try {
    run = await runEvaluation(configFor(upstream), { signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
  assert.equal(run.status, 'stopped');
  assert.ok(Date.now() - startedAt < 1200);
  assert.equal(upstream.calls, 1);
});

test('完整跑完仍然记 done（不能因为新增中止语义把正常流程也标成 stopped）', async (t) => {
  const upstream = await startUpstream();
  upstream.release(); // 放行：让每个请求立刻返回
  t.after(() => upstream.close());
  const run = await runEvaluation(configFor(upstream), {});
  assert.equal(run.status, 'done');
  assert.equal(run.dialogues.length, 1);
  assert.equal(run.dialogues[0].status, 'ok');
  // 6 轮对话 + 1 次探针
  assert.equal(upstream.calls, 7);
});

test('裁判调用遵守外部 signal：已中止就不再发请求', async (t) => {
  const upstream = await startUpstream();
  t.after(() => upstream.close());
  const controller = new AbortController();
  controller.abort();
  const out = await callJudgeModel({
    url: upstream.base,
    apiKey: 'sk-test',
    model: 'glm-5.3',
    messages: [{ role: 'user', content: '打分' }],
    signal: controller.signal
  });
  assert.equal(out.ok, false);
  assert.equal(out.aborted, true, '要能区分「被中止」和「真失败」');
  assert.equal(upstream.calls, 0, '已中止时连请求都不该发出去');
});

test('裁判请求进行中被中止：立刻返回，而不是等满 90s 超时', async (t) => {
  const upstream = await startUpstream();
  t.after(() => upstream.close());
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 120);
  const startedAt = Date.now();
  let judge;
  try {
    judge = await judgeDialogue({
      persona: getPersona('xiaoman'),
      scenario: getScenario('daily'),
      turns: [
        { role: 'user', content: '今天好累' },
        { role: 'assistant', content: '嗯，早点睡吧' }
      ],
      judges: [{ url: upstream.base, apiKey: 'sk-test', model: 'glm-5.3' }],
      signal: controller.signal
    });
  } finally {
    clearTimeout(timer);
  }
  assert.ok(Date.now() - startedAt < 1200, `中止后裁判不该继续等，实际 ${Date.now() - startedAt}ms`);
  assert.equal(upstream.calls, 1, '中止后不应重试第二轮');
  assert.equal(judge.scores, null);
});
