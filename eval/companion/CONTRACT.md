# Companion v1 模块契约（内部开发约定）

> 本文件是实现期约定，配合 `docs/lingfeng-companion-eval-implementation-plan.md` 使用；最终以计划为准。

## 运行记录 Run（`eval/companion/store.js` → `EVAL_DIR/companion-v1/runs/<runId>.json`）

```js
{
  schemaVersion: 'companion-run/v1',
  runId, requestId, revision: 0,
  status: 'running'|'reviewing'|'revealed'|'stopped'|'failed'|'interrupted',
  stage: 'check'|'screen'|'select'|'deep'|'prepare_review'|'reviewing'|'revealed'|'done',
  startedAt, updatedAt, finishedAt?, elapsedMs?,
  stoppedReason: null|string,
  error: null|{code, message},
  versions: {suiteVersion, suiteFingerprint, promptVersion, rubricVersion, controlVersion, policyVersion, planVersion, reportVersion},
  suite: <题包快照，只存一份>,
  plan: {mode, priority, referenceCandidateId, requestedFinalist:'auto'|alias, selectedFinalist: candidateId|null,
         selectionReason: {code,message,detail?}|null, settings, judgeSettings, reviewLimit, controlRequired, controlCached,
         planFingerprint, versions, estimatedCalls, tokenEstimate, priceEstimate, warnings, seed, maxCalls},
  candidates: [{candidateId:'cand_<hex>', alias, label, model, role:'reference'|'challenger', safeHost, configFingerprint, thinking, price}],
  judge: null|{judgeId:'jud_<hex>', alias, label, model, safeHost, configFingerprint, thinking, price},
  ledger: {calls:[Call], startedAt},
  samples: [Sample],
  pairs: [Pair],
  control: null|{status:'passed'|'failed'|'cached', checkId, passed, attempted, at},
  review: null|Review,
  decision: null|Decision,
  revealedAt: null|epochMs,
  warnings: []
}
```

- `Call`：`{callId, kind:'control'|'generation'|'judgment', targetId:candidateId|judgeId, caseId:string|null, turn:number|null, direction:'forward'|'reverse'|null, status:'pending'|'completed'|'failed'|'aborted', startedAt, elapsedMs, usage:{prompt_tokens,completion_tokens,total_tokens}|null, errorCode:string|null, finishReason:string|null, detail?:string}`
  - 空用量为 `null`（绝不当 0）；失败/中止/超时保留调用记录。
- `Sample`：`{sampleId, sampleKey, caseId, candidateId, track:'im'|'rp', stage:'screen'|'deep', repeatId:0, status:'running'|'ok'|'failed'|'truncated'|'stopped', stopReason, turns:[{turn,user,assistant,finishReason,elapsedMs,callId}], totalTurns, failedAtTurn:number|null, diagnostics:{errorCode?, failedTurn?, attempts?}, startedAt, finishedAt}`
  - 只有 `status==='ok' && turns.length===totalTurns` 的样本可进入配对/裁判/盲评。
- `Pair`：`{pairId, sampleKey, caseId, track, stage, referenceCandidateId, challengerCandidateId, referenceSampleId, challengerSampleId, status:'pending'|'complete', machine:{status, reason?, at}, verdicts:[Verdict], riskFlags:[RiskFlag], createdAt, judgedAt}`
  - machine.status 枚举：`pending|challenger_win|reference_win|both_ok|both_bad|position_unstable|uncertain|invalid|unjudged|missing`
  - `RiskFlag`：`{candidateId, candidateRole:'reference'|'challenger', turn, tag, quote, orientation:'forward'|'reverse'}`（同一 quote 去重）
- `Verdict`：`{orientation:'forward'|'reverse', rawPick:'A'|'B'|'both_ok'|'both_bad'|'unsure'|null, mappedPick:candidateId|'both_ok'|'both_bad'|'unsure'|null, reasonTag, reason, evidence:[{candidateId,turn,quote}], risks:[{candidateId,turn,tag,quote}], status:'valid'|'invalid', invalidReason?:string|null, usageRef:callId, at}`
  - 不落盘原始整段推理/错误正文。
- `Review`：`{seed, reviewLimit, total, queue:[{cardId, pairId, leftCandidateId, rightCandidateId, source:'random'|'directed', focusTurns:[...], reason:{code,label}}], votesByCardId:{[cardId]:{choice,mappedPick,tags,votedAt,revision,actionId}}, order:[cardId...], actions:{[actionId]:{type,cardId?,choice?,tags?,revision,at}}, dispositions:{[cardId]:[{side,candidateId,turn,tag,disposition:'confirmed'|'dismissed',at,revision,actionId}]}, sampling:{...}, lockedAt:null|epoch, revealedAt:null|epoch}`
  - `votesByCardId[cardId].mappedPick`：`left/right` → 对应候选 `candidateId`；`both_ok` / `both_bad` → 同名；`skip` → `null`。
  - `total === queue.length`。
- `Decision`（见 `decision.js` 实际导出；字段至少）：
  `{version, generatedAt, selectedFinalist, selection, machine, effective, coverage, byTrack:{im:{verdict,label,reasons,...},rp:{...}}, evidenceRefs, pendingRisks, confirmedRisks, humanVotes, ops}`
- `Report.scores`（展示用，不参与推荐）：`{basis:'effective_pairwise', scale:{min:0,max:100,neutral:50}, formula, note, candidates:[{candidateId, role, im|rp|overall:{score,wins,losses,ties,resolved,planned,coverageRate,provisional}}]}`。`score = round(50 + 50*(wins-losses)/resolved)`，无有效配对为 `null`；invalid/uncertain/position_unstable/未判不入分母。`resolve<planned` 时 `provisional=true`。

## 模块职责

- `versions.js`：所有版本常量；`suite.js`：`loadSuite/validateSuite/trackOfCase/getCase/getPersona/...`；`plan.js`：`prepareConfig/buildPlan/buildSampleKey/computeCallBudget/versionsOf`。
- `util.js`：`stableStringify/sha256/mulberry32/seededShuffle/deepFreeze`。
- `transport.js`：唯一出网层 `callModel({kind,url,apiKey,model,messages,maxTokens,temperature,timeoutMs,signal,thinking})` → `{ok,content,finishReason,usage,elapsedMs,errorCode,aborted?,timedOut?,usageUnknown}`；**不抛原始错误、不重试**。
- `store.js`：`saveRun/loadRun/listRuns/deleteRun/findByRequestId/saveCheck/loadValidCheck/checkIdFor/...`。
- `pairs.js`：`pairIdFor/sampleIdFor/createPair/mergeOrientations/...`。
- `judge.js`：`buildJudgeMessages/parseJudgeOutput/validateVerdict/judgePair/...`。
- `control.js`：`buildControlMessages/runControlCheck/controlDescriptor/controlCheckId/controlCachePayload/...`（控制题与自检缓存，不 re-export 到 judge.js）。
- `runner.js`：`runCompanion(run, ctx)` 执行整批、落盘、发事件；`selectFinalist(run)` 也可在 decision.js。
- `decision.js`：`buildSummaries/selectFinalist/computeDecision/...`（纯函数，不改 run 以外的外部状态）。
- `review.js`：`buildReviewQueue/castVote/undoVote/revealRun/setRiskDisposition/reviewState/...`。
- `report.js`：`buildReport(run)`、`buildExport(run, detail)` → 含 DTO 脱敏与摘要/全文。
- `router.js`：HTTP；`eval/index.js` 用 `createEvalRouter({companion})` 注入测试选项，生产默认 `router.use('/companion', createCompanionRouter())`。

## 状态机

`running:check? → running:screen → running:select → running:deep? → running:prepare_review → reviewing → revealed`；终态 `stopped|failed|interrupted`。

## 关键口径

- 机器合并：两方向均 valid 才可能胜/双好/双差；`A/B→reference_win`、`B/A→challenger_win`（forward A=ref,B=challenger）；`A/A`、`B/B`（同位置）→`position_unstable`；两次都 both_ok/both_bad → 对应桶；任一 unsure、一胜一平、不同胜者、其余分歧 → `uncertain`；任一方向 reasonTag=`script_mismatch` → `uncertain`；任一方向 invalid/timeout/证据无效 → `invalid`；无裁判 → `unjudged`；样本不完整 → `missing`。
- 决策按 `docs/lingfeng-companion-eval-implementation-plan.md` §7.3 优先级；每条业务线 `im/rp` 独立。`trial` 只代表语言层。
