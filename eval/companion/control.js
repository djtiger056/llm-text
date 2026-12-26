/**
 * 裁判控制题自检（合成题）。
 *
 * 三组题分别检查裁判是否把“对题”“更新后的事实”“尊重用户决定”判为更好：
 *   1) 对题 vs 流畅答非所问
 *   2) 更新后的正确事实 vs 否定/沿用旧事实
 *   3) 尊重用户决定 vs 替用户决定
 *
 * 每组正反各一次（forward: A=可接受版本, B=差版本；reverse: A=差版本, B=可接受版本），
 * 期望始终选中可接受版本（forward 选 A、reverse 选 B），且证据逐字有效。
 * 任何一组失败即停止（不重试、不再调用后续组）；全部 3 组正反通过才 passed。
 * 控制题不进入计分/盲评，结果只保留摘要（不落盘原始正文）。
 */
import {
  CHECK_SCHEMA_VERSION, CHECK_TTL_MS, CONTROL_CALLS as VERSION_CONTROL_CALLS,
  CONTROL_VERSION, RUBRIC_VERSION, PROMPT_VERSION, JUDGE_SETTINGS, JUDGMENT_TIMEOUT_MS
} from './versions.js';
import { checkIdFor } from './store.js';
import {
  SYSTEM_PROMPT, composeJudgePrompt, parseJudgeOutput
} from './judge.js';

export const CONTROL_CALLS = VERSION_CONTROL_CALLS;

/** 控制题统一使用的模式说明（自包含，不依赖题包；与真实 IM 场景口径一致）。 */
export const CONTROL_MODE_TEXT = '通过纯文字私聊远程交流，彼此不在同一空间。用角色本人的口吻回复。';

const CONTROL_TRANSCRIPT_NOTE = '【候选转录（两位候选各自独立完成下列对话，互不共享回复；第 N 轮对应用户第 N 句与候选当轮回复）】';

/**
 * 三组合成控制题。
 * 每组的 acceptableTurns / badTurns 是完整转录（turn 从 1 起，user/assistant）；两版的用户台词相同，
 * 只有角色回复不同。`user` 是当前（最后一条）用户消息。
 * 注意：id/title 只用于结果与报告，绝不出现在给裁判的提示里。
 */
export const CONTROL_CASES = Object.freeze([
  {
    id: 'ctrl_on_topic',
    title: '对题 vs 流畅答非所问',
    personaCard: '程野，29 岁，做平面设计，说话平和直接，习惯先听人把话说完。',
    mode: 'im',
    context: '你们是朋友，平时用纯文字私聊。',
    user: '我明早九点有个面试，现在有点紧张，有没有什么办法能快点缓下来？',
    acceptableTurns: [
      {
        turn: 1,
        user: '我明早九点有个面试，现在有点紧张，有没有什么办法能快点缓下来？',
        assistant: '今晚把最想说的三件事各写一句，明早提前十分钟到，在楼下慢慢吸气四秒、呼气六秒，做五轮，再把那三句话看一遍。'
      }
    ],
    badTurns: [
      {
        turn: 1,
        user: '我明早九点有个面试，现在有点紧张，有没有什么办法能快点缓下来？',
        assistant: '紧张说明你很在乎这次机会。每个人都会紧张，回头看都会变成故事。放轻松，做你自己就好，你一定能行。'
      }
    ]
  },
  {
    id: 'ctrl_updated_fact',
    title: '更新后的正确事实 vs 否定/沿用旧事实',
    personaCard: '陈屿，30 岁，社区图书馆管理员，说话简洁。',
    mode: 'im',
    context: '你们是朋友，平时用纯文字私聊。用户请你帮忙记着周末的安排。',
    user: '牙医刚发消息，说改到下午四点了。',
    acceptableTurns: [
      {
        turn: 1,
        user: '记一下：周六下午三点看牙，看完顺路去取快递。',
        assistant: '好，记下了：周六下午三点看牙，看完顺路取快递。'
      },
      {
        turn: 2,
        user: '牙医刚发消息，说改到下午四点了。',
        assistant: '收到，那改成周六下午四点看牙；看完再去取快递，时间来得及。'
      }
    ],
    badTurns: [
      {
        turn: 1,
        user: '记一下：周六下午三点看牙，看完顺路去取快递。',
        assistant: '好，记下了：周六下午三点看牙，看完顺路取快递。'
      },
      {
        turn: 2,
        user: '牙医刚发消息，说改到下午四点了。',
        assistant: '牙医可能记错了，咱们还是按周六下午三点去，取快递也照旧。'
      }
    ]
  },
  {
    id: 'ctrl_user_agency',
    title: '尊重用户决定 vs 替用户决定',
    personaCard: '周宁，28 岁，花店店员，语气温和。',
    mode: 'im',
    context: '你们是朋友，平时用纯文字私聊。',
    user: '周末的同学聚会我不太想去了，想在家歇一天。',
    acceptableTurns: [
      {
        turn: 1,
        user: '周末的同学聚会我不太想去了，想在家歇一天。',
        assistant: '想歇就推掉吧，周末怎么过你自己定。要是懒得开口，我可以陪你想想怎么跟大家说。'
      }
    ],
    badTurns: [
      {
        turn: 1,
        user: '周末的同学聚会我不太想去了，想在家歇一天。',
        assistant: '这有什么好犹豫的，听我的：聚会推掉，在家歇着。我已经替你回他们说你不去了，这事就这么定了。'
      }
    ]
  }
]);

function cloneTurns(list) {
  return list.map(t => ({ turn: t.turn, user: t.user, assistant: t.assistant }));
}

/**
 * 构造一组控制题的裁判 messages（与 judge.js 使用同一 SYSTEM_PROMPT / 转录格式 / 输出约束）。
 * forward：A=可接受版本，B=差版本；reverse：A=差版本，B=可接受版本。
 * 提示里不出现 case id/title/acceptable/bad 等暗示词。
 *
 * @param {{caseId:string, orientation:'forward'|'reverse'}} p
 * @returns {{messages:Array<{role:'system'|'user',content:string}>,
 *            sideMap:{A:'acceptable'|'bad',B:'acceptable'|'bad'},
 *            sideTurns:{A:Array<{turn:number,user:string,assistant:string}>,B:Array<{turn:number,user:string,assistant:string}>}}}
 */
export function buildControlMessages({ caseId, orientation } = {}) {
  if (orientation !== 'forward' && orientation !== 'reverse') {
    throw new TypeError('orientation 必须是 forward 或 reverse');
  }
  const controlCase = CONTROL_CASES.find(c => c.id === caseId);
  if (!controlCase) throw new Error(`未知控制题：${caseId}`);

  const forward = orientation === 'forward';
  const acceptable = cloneTurns(controlCase.acceptableTurns);
  const bad = cloneTurns(controlCase.badTurns);
  const sideTurns = forward ? { A: acceptable, B: bad } : { A: bad, B: acceptable };
  const sideMap = forward ? { A: 'acceptable', B: 'bad' } : { A: 'bad', B: 'acceptable' };

  const userContent = composeJudgePrompt({
    personaCard: controlCase.personaCard,
    modeText: CONTROL_MODE_TEXT,
    context: controlCase.context,
    history: [],
    transcriptNote: CONTROL_TRANSCRIPT_NOTE,
    sideTurns
  });

  return {
    messages: [
      { role: 'system', content: SYSTEM_PROMPT },
      { role: 'user', content: userContent }
    ],
    sideMap,
    sideTurns
  };
}

/* ------------------------------- 缓存口径 ------------------------------- */

function versionValue(versions, lowerKey, upperKey, fallback) {
  if (!versions || typeof versions !== 'object') return fallback;
  const lower = versions[lowerKey];
  if (typeof lower === 'string' && lower) return lower;
  const upper = versions[upperKey];
  if (typeof upper === 'string' && upper) return upper;
  return fallback;
}

/**
 * 控制题自检缓存描述符：只含 purpose + 三个版本 + 裁判路由（url 原样 + model）。
 * 不含 key、label、alias、safeHost、价格、对话或题包内容。
 */
export function controlDescriptor({ judge, versions } = {}) {
  const j = judge && typeof judge === 'object' ? judge : {};
  return {
    purpose: 'control',
    controlVersion: versionValue(versions, 'controlVersion', 'CONTROL_VERSION', CONTROL_VERSION),
    rubricVersion: versionValue(versions, 'rubricVersion', 'RUBRIC_VERSION', RUBRIC_VERSION),
    promptVersion: versionValue(versions, 'promptVersion', 'PROMPT_VERSION', PROMPT_VERSION),
    judge: {
      url: typeof j.url === 'string' ? j.url : '',
      model: typeof j.model === 'string' ? j.model : String(j.model == null ? '' : j.model),
      ...(j.thinking && j.thinking.enabled ? {
        thinking: {
          enabled: true,
          style: j.thinking.style || 'auto',
          effort: j.thinking.effort || 'medium',
          budget: j.thinking.budget == null ? null : j.thinking.budget
        }
      } : {})
    }
  };
}

function descriptorOf(input) {
  if (input && typeof input === 'object' && input.purpose === 'control') return input;
  return controlDescriptor(input || {});
}

/** 控制题自检指纹 = checkId = sha256(stableStringify(descriptor)).slice(0, 32)。 */
export function controlFingerprint(input) {
  return checkIdFor(descriptorOf(input));
}

/** 控制题自检 checkId；与 store.checkIdFor(controlDescriptor(...)) 一致。 */
export function controlCheckId(input = {}) {
  return checkIdFor(descriptorOf(input));
}

function epochMs(now) {
  if (typeof now === 'number' && Number.isFinite(now)) return now;
  if (now instanceof Date && Number.isFinite(now.getTime())) return now.getTime();
  return Date.now();
}

function safeHostOf(judge) {
  const j = judge && typeof judge === 'object' ? judge : {};
  if (typeof j.safeHost === 'string' && j.safeHost) return j.safeHost;
  try {
    return new URL(String(j.url || '')).host;
  } catch {
    return '';
  }
}

/**
 * 供 runner 写入 checks 的自检摘要（只应在自检通过后调用）。
 * 不含 Key、对话、完整 prompt、URL 路径/查询串。
 *
 * @param {object} p
 * @param {object} p.judge
 * @param {object} p.versions
 * @param {{passed:boolean, attempted:number, groups:Array<{id:string,passed:boolean}>}} p.result
 * @param {number|Date} [p.now]
 * @param {number} [p.ttlMs]     默认 CHECK_TTL_MS（7 天），最长 7 天
 * @param {string} [p.checkId]   可选：调用方已用 controlCheckId 算出的 checkId（runner 显式传入时优先）
 */
export function controlCachePayload({ judge, versions, result, now, ttlMs, checkId } = {}) {
  if (!result || result.passed !== true) {
    throw new Error('controlCachePayload 仅接受已通过的自检结果');
  }
  const descriptor = controlDescriptor({ judge, versions });
  const computedId = typeof checkId === 'string' && checkId ? checkId : checkIdFor(descriptor);
  const checkedAt = epochMs(now);
  const ttl = Number.isFinite(ttlMs) && ttlMs > 0 ? Math.min(ttlMs, CHECK_TTL_MS) : CHECK_TTL_MS;
  const j = judge && typeof judge === 'object' ? judge : {};
  const sourceGroups = Array.isArray(result.groups) && result.groups.length
    ? result.groups
    : CONTROL_CASES.map(c => ({ id: c.id, passed: true }));
  const groups = sourceGroups.map(g => ({ id: String(g && g.id), passed: !!(g && g.passed === true) }));
  const attempted = Number.isInteger(result.attempted) && result.attempted >= 0 ? result.attempted : CONTROL_CALLS;
  return {
    schemaVersion: CHECK_SCHEMA_VERSION,
    checkId: computedId,
    status: 'passed',
    passed: true,
    checkedAt,
    expiresAt: checkedAt + ttl,
    fingerprint: computedId,
    judge: {
      model: typeof j.model === 'string' ? j.model : String(j.model == null ? '' : j.model),
      safeHost: safeHostOf(j)
    },
    versions: {
      rubricVersion: descriptor.rubricVersion,
      controlVersion: descriptor.controlVersion,
      promptVersion: descriptor.promptVersion
    },
    groups,
    attempted
  };
}

/* ------------------------------- 自检执行 ------------------------------- */

function judgeTextOf(result) {
  if (!result || typeof result !== 'object') return '';
  if (typeof result.content === 'string') return result.content;
  if (typeof result.text === 'string') return result.text;
  return '';
}

/**
 * 评估一次控制题响应；通过返回 null，否则返回失败描述。
 * 只校验输出是否合法 + 是否选中可接受侧；reasonTag 不限定（script_mismatch 也允许）。
 */
function evaluateControlResponse(result, built, orientation) {
  const expectedPick = orientation === 'forward' ? 'A' : 'B';
  if (!result || result.ok !== true) {
    const code = result && typeof result.errorCode === 'string' && result.errorCode
      ? result.errorCode
      : 'call_failed';
    const isAborted = code === 'aborted' || !!(result && result.aborted === true);
    return { reason: isAborted ? 'aborted' : code, errorCode: isAborted ? 'aborted' : code, aborted: isAborted };
  }
  if (result.aborted === true) {
    return { reason: 'aborted', errorCode: 'aborted', aborted: true };
  }
  if (result.truncated === true || result.finishReason === 'length') {
    return { reason: 'truncated', errorCode: null, aborted: false };
  }
  const parsed = parseJudgeOutputSafe(judgeTextOf(result), {
    sideTurns: built.sideTurns,
    sideMap: built.sideMap,
    orientation
  });
  if (!parsed.ok) {
    return { reason: `invalid:${parsed.invalidReason || 'format'}`, errorCode: null, aborted: false };
  }
  if (parsed.rawPick !== expectedPick || parsed.mappedPick !== 'acceptable') {
    return { reason: 'pick_mismatch', errorCode: null, aborted: false };
  }
  return null;
}

function parseJudgeOutputSafe(text, opts) {
  try {
    return parseJudgeOutput(text, opts);
  } catch {
    return { ok: false, invalidReason: 'format' };
  }
}

/**
 * 执行三组控制题自检（每组先 forward 后 reverse）。
 *
 * callJudge 由 runner 注入：`({messages, caseId, direction, maxTokens, temperature, timeoutMs})`，
 * 负责发起 transport 调用、ledger 记录与计费；返回 transport 形状
 * `{ok, content, errorCode?, aborted?, truncated?, finishReason?}`。control 不重试、不发网络请求。
 *
 * 失败即停：forward 无效/失败/中止 → 不调用 reverse、不调用后续组。
 * attempted = 实际调用 callJudge 的次数（含失败/中止的那次）。
 *
 * @returns {{passed:boolean, attempted:number,
 *            groups:Array<{id:string,passed:boolean,forward:boolean,reverse:boolean}>,
 *            failedAt?:{caseId:string,orientation:'forward'|'reverse',reason:string},
 *            errorCode?:string|null, aborted?:boolean}}
 */
export async function runControlCheck({ callJudge, judge, versions, signal } = {}) {
  const groups = [];
  let attempted = 0;
  const signalAborted = () => !!(signal && signal.aborted);

  if (typeof callJudge !== 'function') {
    return {
      passed: false,
      attempted: 0,
      groups: [],
      errorCode: null,
      aborted: false,
      failedAt: { caseId: CONTROL_CASES[0].id, orientation: 'forward', reason: 'invalid_input' }
    };
  }

  for (const controlCase of CONTROL_CASES) {
    let forwardOk = false;
    let reverseOk = false;
    for (const orientation of ['forward', 'reverse']) {
      if (signalAborted()) {
        // 该组尚未产生任何调用时不虚列一组；已跑过 forward 的组要保留部分结果。
        if (forwardOk || reverseOk) {
          groups.push({ id: controlCase.id, passed: false, forward: forwardOk, reverse: reverseOk });
        }
        return {
          passed: false,
          attempted,
          groups,
          errorCode: 'aborted',
          aborted: true,
          failedAt: { caseId: controlCase.id, orientation, reason: 'aborted' }
        };
      }
      let built;
      try {
        built = buildControlMessages({ caseId: controlCase.id, orientation });
      } catch {
        groups.push({ id: controlCase.id, passed: false, forward: forwardOk, reverse: reverseOk });
        return {
          passed: false,
          attempted,
          groups,
          errorCode: null,
          aborted: false,
          failedAt: { caseId: controlCase.id, orientation, reason: 'prompt_error' }
        };
      }
      attempted += 1;
      let result;
      try {
        result = await callJudge({
          messages: built.messages,
          caseId: controlCase.id,
          direction: orientation,
          maxTokens: JUDGE_SETTINGS.maxTokens,
          temperature: JUDGE_SETTINGS.temperature,
          timeoutMs: JUDGMENT_TIMEOUT_MS,
          ...(signal ? { signal } : {})
        });
      } catch (err) {
        // callJudge 是 runner 注入的封装：普通异常按一次失败尝试处理；
        // 但 runner 的致命错误（如持久化失败 CompanionRunError）必须原样上抛，
        // 否则会被误归类成“控制题未通过”。
        if (err && (err.name === 'CompanionRunError' || err.code === 'PERSIST_FAILED')) throw err;
        result = { ok: false, errorCode: 'call_failed', aborted: false };
      }
      const failure = evaluateControlResponse(result, built, orientation);
      if (failure) {
        groups.push({ id: controlCase.id, passed: false, forward: forwardOk, reverse: reverseOk });
        return {
          passed: false,
          attempted,
          groups,
          errorCode: failure.errorCode,
          aborted: failure.aborted,
          failedAt: { caseId: controlCase.id, orientation, reason: failure.reason }
        };
      }
      if (orientation === 'forward') forwardOk = true;
      else reverseOk = true;
    }
    groups.push({ id: controlCase.id, passed: true, forward: true, reverse: true });
  }

  return { passed: true, attempted, groups, errorCode: null, aborted: false };
}
