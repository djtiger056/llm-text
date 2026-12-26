/**
 * 被测模型提示词构造：只把模式说明、角色卡、关系/场景、固定历史、本轮用户话和本模型既往回复
 * 发出去。绝不包含 title/group/review/lookFor/avoid/参考答案/其他模型回复/打分要求。
 */
import { getCase, getPersona } from './suite.js';

export function systemPromptFor(suite, caseId) {
  const c = getCase(suite, caseId);
  const p = getPersona(suite, c.persona);
  return [suite.modes[p.mode], p.card, c.context].join('\n');
}

export function expectedTurnCount(suite, caseId) {
  const c = getCase(suite, caseId);
  return Array.isArray(c.turns) ? c.turns.length : 1;
}

/**
 * 构造“生成第 previousAssistant.length + 1 条回复”时的完整请求消息。
 * - 短题：system + 固定 history（成对）+ 当轮 user；previousAssistant 应为 []。
 * - 多轮：system + [user1, assistant1, …, userN]；previousAssistant 是本模型自己前 N-1 条回复。
 * @param {object} suite
 * @param {string} caseId
 * @param {string[]} previousAssistant
 */
export function buildSubjectMessages(suite, caseId, previousAssistant = []) {
  const c = getCase(suite, caseId);
  if (!c) throw new Error(`未知题目：${caseId}`);
  const system = systemPromptFor(suite, caseId);
  const messages = [{ role: 'system', content: system }];
  if (Array.isArray(c.turns)) {
    const n = Math.min(previousAssistant.length, c.turns.length);
    for (let i = 0; i < n; i += 1) {
      messages.push({ role: 'user', content: c.turns[i] });
      messages.push({ role: 'assistant', content: previousAssistant[i] });
    }
    messages.push({ role: 'user', content: c.turns[n] });
    return messages;
  }
  for (const m of c.history || []) messages.push({ role: m.role, content: m.content });
  messages.push({ role: 'user', content: c.user });
  return messages;
}

/** 测试/审计：给出该题所有受禁字段名，便于断言请求体不含它们。 */
export function forbiddenFieldsFor(suite, caseId) {
  const c = getCase(suite, caseId);
  return {
    title: c.title,
    group: c.group || null,
    lookFor: Array.isArray(c.review) ? c.review.map(r => r.lookFor) : [c.review.lookFor],
    avoid: Array.isArray(c.review) ? c.review.map(r => r.avoid) : [c.review.avoid],
    caseId
  };
}
