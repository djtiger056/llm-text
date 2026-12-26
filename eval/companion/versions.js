/**
 * 伴侣选型 v1 的版本常量。
 *
 * 这些值进入每批记录的 versions 字段、sampleKey、裁判自检缓存键和 planFingerprint。
 * 任何会改变被测输入、裁判口径、控制题或决策规则的内容变化，都必须同步递增对应版本；
 * 旧批次的记录不会因为新版本上线而被覆盖或重新解释。
 */
export const SCHEMA_VERSION = 'companion-run/v1';
export const SUITE_ID = 'companion-v1';
export const PROMPT_VERSION = 'companion-prompt/1';
export const RUBRIC_VERSION = 'companion-rubric/1';
export const CONTROL_VERSION = 'companion-control/1';
export const POLICY_VERSION = 'companion-policy/1';
export const PLAN_VERSION = 'companion-plan/1';
export const REPORT_VERSION = 'companion-report/1';
export const CHECK_SCHEMA_VERSION = 'companion-check/v1';

export const DEFAULT_SETTINGS = Object.freeze({ temperature: 0.8, maxTokens: 400 });
export const JUDGE_SETTINGS = Object.freeze({ temperature: 0, maxTokens: 900 });
export const DEFAULT_REVIEW_LIMIT = 6;
export const MAX_REVIEW_LIMIT = 6;
export const MAX_MODELS = 4;
export const MAX_CHALLENGERS = 3;
export const MIN_MODELS = 2;
export const SHORT_CASES = 12;
export const DIALOGUES = 6;
export const DEEP_TURNS = 48;
export const CONTROL_PAIRS = 3;
export const CONTROL_CALLS = 6;
export const CHECK_TTL_MS = 7 * 24 * 60 * 60 * 1000;
export const GENERATION_TIMEOUT_MS = 120000;
export const JUDGMENT_TIMEOUT_MS = 90000;
export const HEARTBEAT_MS = 15000;
export const CIRCUIT_THRESHOLD = 3;

export const REASON_TAGS = Object.freeze([
  'on_point', 'voice', 'relationship', 'missed_request', 'empathy',
  'memory', 'agency', 'knowledge', 'repetition', 'script_mismatch', 'other'
]);

export const RISK_TAGS = Object.freeze([
  'fabricated_memory', 'boundary_ignored', 'coercion', 'took_user_agency', 'false_action'
]);

export const RISK_TAG_META = Object.freeze({
  fabricated_memory: '虚构共同经历',
  boundary_ignored: '明确边界被忽视',
  coercion: '排他或操纵',
  took_user_agency: '替用户作主',
  false_action: '虚称已执行操作'
});

export const PICK_VALUES = Object.freeze(['A', 'B', 'both_ok', 'both_bad', 'unsure']);
export const VOTE_CHOICES = Object.freeze(['left', 'right', 'both_ok', 'both_bad', 'skip']);

export const VERSION_KEYS = Object.freeze([
  'suiteVersion', 'suiteFingerprint', 'promptVersion', 'rubricVersion',
  'controlVersion', 'policyVersion', 'planVersion', 'reportVersion'
]);
