# 中转站模型验真（Model Verification）接入方案

> 目标：判断一个 OpenAI 兼容端点背后实际跑的是不是它声称的模型，是否存在**整模型替换、同族降级、混流路由、降智**。
> 结论用于自检与取证参考，不作为对服务商的公开指控。

## 0. 结论先行

推荐组合，全部可免费使用：

| 层 | 采用方案 | 作用 | 是否新增依赖 |
|---|---|---|---|
| 指纹归因 | **`lmfpd-sdk`**（Ikaleio/lm-detector，MIT） | 判断「最像哪个模型」，识别整模型替换/同族降级 | 是，1 个包 91KB |
| 能力抽检 | 自研参数化题库 + 程序化判分 | 判断「同模型是否被降智/关思考/截断」 | 否 |
| 协议取证 | 自研（复用现有 `normalizeEndpoint`） | `model`/`id`/`usage`/错误结构/响应头 | 否 |
| 混流统计 | 自研（Wilson 区间 + 多轮投票） | 识别「一部分请求走真模型、一部分走便宜模型」 | 否 |
| 历史漂移 | 复用 `speed-history` 的持久化思路 | 同一渠道长期质量曲线 | 否 |

**不采用**：

- `chen-006/meow-llm-detector`：产品完整、基线新（GPT 6.1），但是 Python 独立服务（默认 8765 端口），与本项目 Node 单进程架构不匹配；作为外部对照工具保留在文档里。
- `anthropics/FlashProve`：密码学可验证推理，**需要服务商主动部署并下发证明**，中转站不可能配合，对「反向打假」无效。
- 完整 benchmark（`lm-evaluation-harness` / 726 题 skill）：单次几十分钟、几十元，且固定题会被背；只借鉴「同题对照」思路，不整体引入。
- 「API Inspector」：中文文章有介绍，但未找到可核实的仓库地址，不纳入。

## 1. 检测能证明什么、不能证明什么

| 问题 | 指纹 | 能力抽检 | 协议取证 | 混流统计 |
|---|---|---|---|---|
| 整模型替换（GPT→DeepSeek） | ✅ 强 | ✅ 中 | ⚠️ 弱（可伪造） | ✅ 强 |
| 同族降级（Opus→Haiku） | ✅ 中 | ✅ 中 | ⚠️ 弱 | ✅ 中 |
| 混流路由（30% 走便宜模型） | ⚠️ 单轮无效 | ⚠️ 需分批 | ❌ | ✅ 强 |
| 降智（关思考/量化/截断） | ❌ | ✅ 强 | ✅ 中（`reasoning_tokens`） | ⚠️ |
| 上下文缩水（128K→32K） | ❌ | ❌ | ✅ 强（金丝雀） | ❌ |

必须写进 UI 的边界：

1. 指纹是**闭集归因**：参考库里没有的模型也会被归到「最像」的候选，`probability` 只是闭集内相对概率，不是身份证明。
2. 单次结果不能证明欺诈；可能是上游路由变化、服务降级、量化差异。
3. 中转站可以针对已知探针做特判，所以探针必须**随机化 + 多轮 + 混排**。
4. 最终判断要结合「官方直连基线」或「多渠道同题对照」。

## 2. 四层探针设计

### L0 协议取证（4-6 个请求，几乎零成本）

| 探针 | 做法 | 判定 |
|---|---|---|
| `model` 回显 | 非流式请求，读 `body.model` | 与申报名不一致 → warn（可被中转站改写，弱证据） |
| `id` 格式 | 读 `body.id` 前缀（`chatcmpl-` / `msg_` / 自定义） | 非该厂商格式 → warn |
| `usage` 完整性 | 检查 `prompt_tokens` / `completion_tokens` / `total_tokens` | 缺失或恒为 0 → fail |
| `usage` 分词器 | 固定多语言文本，比较 `prompt_tokens` 是否落在该模型签名区间 | 偏离 → warn（P2，需签名表） |
| 错误结构 | 发一个非法参数请求，比对错误对象字段 | 结构与官方不符 → warn |
| 响应头 | `x-ratelimit-*`、`openai-processing-ms`、`cf-ray` | 全缺失 → info（中转站常见，不单独定罪） |
| 流式协议 | 检查 SSE 首包 `delta.role`、结束 `[DONE]`、usage 末包 | 缺 `[DONE]` / usage → warn |

### L1 指纹归因（3 个请求/轮，核心证据）

用 `lmfpd-sdk` 的 `generateChallenges()` 生成 3 条随机挑战（长度 292-332、多语言、措辞随机），让模型凭第一反应输出 1-355 的整数序列，再用 `detector.analyze()` 与参考库比对。

**关键工程决策：不用 `detector.detect()`，改用「自建请求层 + `analyze()`」**。原因：

- 项目已有 `normalizeEndpoint`（阿里云 `/compatible-mode/v1` 等补全规则），`detect()` 自己拼 URL 会打架。
- 需要精确控制 `max_tokens`（思考模型必须留足额度，否则 300 个数字被思考吃光 → 截断 → 误判）。
- 需要复用现有的超时、错误友好化、TTFT/token 统计。
- `analyze()` 是纯函数，可用 `tests/` 直接覆盖。

调用形态：

```js
import { loadDetector, generateChallenges } from 'lmfpd-sdk';

const detector = await loadDetector({
  source: ['https://cdn.jsdmirror.com/npm/lmfpd-data@latest/', 'https://lm.ikale.io/data/'],
  cache: join(__dirname, '../data/lmfpd/data.bin'),
  ttl: 86400
});

const challenges = generateChallenges(3);           // 随机语言/长度/措辞
const outputs = await Promise.all(challenges.map(c => callUpstream(c.prompt)));
const analysis = detector.analyze(outputs, { strict: false });
// analysis.decision: scored | partial | unscorable | not_model
// analysis.prediction / probability / results[] / evidence
```

参考库实测覆盖 **50+ 个模型**（2026-11 数据）：GPT-6.x / 5.x、Claude Opus 5.5 / Sonnet 5.5 / Haiku 5.5、Gemini 4 / 3.x、DeepSeek V4.1、GLM 5.3、Kimi K3.1、Qwen3.8、Grok 4.7。SDK 内置 jsDelivr 镜像兜底，首次下载约 4.8MB，之后走本地缓存（`data/lmfpd/data.bin`）。

**多轮**：标准档跑 3 轮（9 请求），深度档跑 6 轮（18 请求）。每轮独立归因，最后统计 top1 分布。

### L2 能力抽检（12-30 个请求，降智判据）

固定题会被背，所以全部**参数化生成**：

| 题型 | 生成方式 | 判分 |
|---|---|---|
| 算术/代数 | 随机系数的一元方程、百分比、鸡兔同笼 | 提取数字，精确匹配 |
| 逻辑 | 随机人名/颜色的排列约束 | 解析答案，唯一解匹配 |
| 指令遵循 | 随机要求「输出 JSON，字段名 X，值 Y，不要解释」 | `JSON.parse` + schema 校验 |
| 代码 | 随机函数名 + 随机边界条件，要求只输出函数体 | `node:vm` 沙箱跑 5 组断言 |
| 长上下文 | 随机 needle 插入 8K-32K 文本 | 提取 needle，精确匹配（P2） |
| 中文细节 | 随机叠词/标点/数字格式要求 | 正则校验 |

每题记录：`pass/fail`、耗时、输入/输出 tokens、`reasoning_tokens`、`finish_reason`。

**降智判定**（三项满足两项即 `suspect_downgrade`）：

1. 能力通过率显著低于基线（有基线时）或低于绝对阈值（无基线时，按题库难度校准）。
2. 思考模型 `reasoning_tokens / completion_tokens < 5%`，且 `reasoning_content` 为空。
3. `finish_reason === 'length'` 比例 > 20%，或平均输出长度比基线低 40% 以上。

### L3 混流与漂移

**混流判定**：K 轮指纹的 top1 序列中，若出现 ≥2 个不同模型，且第二聚类的轮次占比 ≥20%（且 K≥6），判 `suspect_mixed`。用 Wilson 95% 区间展示不确定度，不拍脑袋给百分比。

**成本控制**：混流检测只在深度档开启；每轮之间插入 1-3 秒随机延迟，避免被识别为批量探针。

**漂移**：每次检测落盘一次指纹摘要（top1、probability、候选前 3、能力通过率），历史页画时间线；同一渠道连续两次 top1 变化即高亮。

## 3. 架构与文件清单

```
verify/                          # 新增，纯 Node，不依赖 express
├── index.js                     # 编排器 runVerification()，产出事件流
├── lmfpd.js                     # 可选依赖加载、缓存、离线降级
├── upstream.js                  # 复用 normalizeEndpoint 的请求层（非流式 + 流式）
├── probes/
│   ├── protocol.js              # L0
│   ├── fingerprint.js           # L1（含多轮）
│   ├── capability.js            # L2
│   └── context.js               # 上下文金丝雀（P2）
├── datasets/
│   ├── math.js                  # 参数化数学/逻辑
│   ├── instruction.js           # 结构化输出/格式遵循
│   └── code.js                  # 代码题 + 断言
├── score.js                     # 证据融合 → 档位
├── stats.js                     # Wilson 区间、混流判定
├── store.js                     # logs/verify/ 持久化 + 索引
└── README.md                    # 探针说明与阈值来源

public/verify.html               # 新页面（复用 shared.js 的渠道条与样式变量）
public/verify.js                 # NDJSON 消费 + 结果渲染

tests/verify-stats.test.mjs
tests/verify-score.test.mjs
tests/verify-datasets.test.mjs
tests/verify-fingerprint.test.mjs  # 用 mock 上游，不花钱
```

`server.js` 改动（4 处）：

1. 顶部 `import { runVerification, verifyOptions, verifyStore } from './verify/index.js'`。
2. 静态白名单两处都加 `verify.html` / `verify.js`：`warmStaticCache()` 的数组，以及 `app.get(/^\/(?:...)/)` 正则。
3. 新增路由（放在 `/api/tool-test` 之后）：
   - `GET  /api/verify/options` → 档位、探针清单、参考库状态（版本/模型数/是否离线）
   - `POST /api/verify/run` → NDJSON 流
   - `GET  /api/verify/history` → 摘要列表
   - `GET  /api/verify/:id` → 单份报告
   - `DELETE /api/verify/:id` → 删除
   - `POST /api/verify/baseline` → 采集/保存基线（P2）
4. `/api/health` 的 `features` 加 `'verify'`。

`package.json`：

```json
"dependencies": {
  "express": "^4.21.0",
  "lmfpd-sdk": "0.2.0"
}
```

数据缓存目录 `data/lmfpd/` 加入 `.gitignore`（`data/`）。**不要**把 4.8MB 参考库提交进仓库。

页面导航：6 个现有页面各加一条 `<a href="/verify.html">🔍 模型验真</a>`，新页面自身加 `class="active"`。

## 4. API 契约（NDJSON）

请求：

```json
POST /api/verify/run
{
  "url": "https://api.example.com/v1",
  "apiKey": "sk-...",
  "model": "claude-opus-4.8",
  "declaredModel": "claude-opus-4.8",
  "thinking": { "style": "auto", "enabled": true, "budget": 2048 },
  "tier": "standard",
  "maxRequests": 40,
  "lang": "zh"
}
```

事件：

```json
{"type":"start","runId":"...","estimate":{"requests":25,"tokens":18000},"bank":{"version":"...","models":51}}
{"type":"probe","id":"fingerprint","label":"指纹归因","status":"running","round":1,"total":3}
{"type":"sample","probeId":"fingerprint","round":1,"index":0,"state":"complete","numbers":297,"firstByteMs":820}
{"type":"result","probeId":"fingerprint","verdict":"pass","detail":{"top1":"claude-opus-4.8","probability":0.78,"candidates":[...]}}
{"type":"result","probeId":"capability","verdict":"warn","detail":{"passed":9,"total":12,"reasoningRatio":0.01}}
{"type":"summary","verdict":"suspect_downgrade","confidence":"medium","evidence":[...],"suggestions":[...]}
{"type":"done","runId":"...","elapsedMs":182000,"requests":24,"tokens":17650}
```

流式写法沿用 `/api/tool-test` 的 NDJSON 模式，**必须**用 `res.on('close', ...)` 判断客户端断开（`req.on('close')` 在请求体读完后就会触发，会把结果全部丢掉）。

## 5. 判定档位

| 档位 | 条件 | UI 文案 |
|---|---|---|
| `consistent` | 指纹 top1 = 申报模型且 `probability ≥ 0.6`；能力通过率 ≥ 阈值；无思考异常 | 「与申报一致」 |
| `suspect_swap` | 指纹 top1 为其他模型且 `probability ≥ 0.6`，且能力通过率也偏离 | 「疑似模型替换」 |
| `suspect_downgrade` | 指纹匹配，但能力/思考/截断三项中 ≥2 项异常 | 「疑似降级/降智」 |
| `suspect_mixed` | K 轮 top1 出现 ≥2 个模型，第二聚类占比 ≥20% | 「疑似混流路由」 |
| `unknown_model` | 指纹 `decision=partial/unscorable`，或 top1 不在参考库 | 「参考库未覆盖，仅给最像候选」 |
| `insufficient` | 有效样本 < 2 轮，或关键探针全部失败 | 「证据不足」 |

每个档位附「下一步」：换官方直连复测 / 增加轮次 / 采集基线 / 检查渠道配置。

## 6. UI 流程

单页三步，不搞多级菜单：

1. **渠道**：复用 `shared.js` 的渠道气泡（`channelBarSlot`），自动带出已保存的中转站配置。
2. **档位**：三个卡片（快检 / 标准 / 深度），标注请求数、预估 token、预计时长、费用由谁承担。
3. **结果**：
   - 顶部大徽章：档位 + 置信度；
   - 证据时间线：每个探针一行，`pass/warn/fail` + 一句话说明 + 可展开原始数据；
   - 候选排名：横向条形图（top5），标注 probability；
   - 成本：请求数、输入/输出 tokens、耗时；
   - 操作：导出 JSON / 复制报告 / 再测一次 / 存为基线。

视觉沿用现有 `glass-card` + CSS 变量，不引外部字体/CDN。

## 7. 档位与成本

| 档位 | 探针 | 请求数 | 预估 tokens | 时长 | 适用 |
|---|---|---|---|---|---|
| 快检 | L0 + L1×1 轮 | 7 | 4k-6k | 40-90s | 日常抽查 |
| 标准 | L0 + L1×3 轮 + L2×12 题 | 23-26 | 15k-20k | 3-6 min | 采购验货 |
| 深度 | L0 + L1×6 轮 + L2×30 题 + L3 | 50-60 | 40k-60k | 8-15 min | 疑似混流取证 |

费用按用户自己的 API 账户结算，页面在开始前显示「本次最多 N 个请求」并要求确认。服务端硬上限 `maxRequests`（默认 60，深度档 80）。

## 8. 实施步骤

**P0 骨架 + 指纹（先能用）**
1. `npm i lmfpd-sdk@0.2.0`
2. `verify/upstream.js` + `verify/lmfpd.js` + `verify/probes/fingerprint.js`
3. `POST /api/verify/run` 只跑 L0 + L1×1
4. `public/verify.html` 最小可用版
5. mock 上游测试：`tests/fixtures/mock-llm.js` 返回预置数字序列，验证全链路不花钱

**P1 能力抽检 + 判定**
6. `datasets/*` 三套参数化题库 + 判分
7. `score.js` 档位融合 + 单测
8. UI 加证据时间线与候选条形图

**P2 混流 + 历史 + 基线**
9. `stats.js` 多轮统计 + 深度档
10. `store.js` + 历史页 + 漂移曲线
11. `POST /api/verify/baseline`：用官方直连跑同一套题，存为基线

**P3 可选增强**
12. 上下文窗口金丝雀（1K→32K→128K）
13. tokenizer 签名表（SDK 未暴露，需自研）
14. 报告 PDF/图片导出

## 9. 关键风险与对策

| 风险 | 对策 |
|---|---|
| 中转站针对指纹题特判 | 挑战参数随机、多轮、轮间随机延迟、混入普通请求 |
| 思考模型把额度吃光导致截断 | 按模型自动设 `max_tokens`（≥2048）+ `reasoning_effort`，并把 `finish_reason` 纳入判定 |
| 参考库没有国产/私有模型 | 明确显示 `unknown_model`，只给「最像候选」；支持自建基线（同模型多渠道对照） |
| `lmfpd-sdk` 版本号异常（0.0.1793…） | 锁 `0.2.0`；加载失败时自动降级为「仅 L0+L2」，并在 UI 标注「指纹不可用」 |
| 4.8MB 参考库下载失败 | 优先 jsDelivr 镜像；支持 `VERIFY_BANK_DIR` 指向离线目录；失败不阻塞页面 |
| API Key 泄漏 | 只在请求内存中使用，不落盘、不写日志；报告里只保留 host + 脱敏尾号 |
| 误判导致对外指控 | 文案统一为「证据/疑似」，附免责声明与「下一步复测」建议 |

## 10. 验收标准

- [ ] `npm test` 全绿，新增 4 个测试文件覆盖 stats / score / datasets / fingerprint。
- [ ] mock 上游（预置数字序列）能跑出 `consistent`；预置另一模型序列能跑出 `suspect_swap`；混合序列能跑出 `suspect_mixed`。
- [ ] 真实官方直连（如阿里云百炼 qwen）跑标准档，结论为 `consistent` 或 `unknown_model`，不误报。
- [ ] 真实中转站跑标准档，报告包含：每项探针原始数据、候选 top5、请求数与 token 数。
- [ ] 页面刷新后历史记录仍在；换端口/重启服务后缓存不丢。
- [ ] 断网情况下页面可打开，指纹探针显示「参考库不可用」并降级，不白屏。

## 11. 实施状态（2026-11-09，P0 + P1 已落地）

已实现并通过 97 项测试（原 67 项 + 新增 30 项）：

| 模块 | 文件 | 说明 |
|---|---|---|
| 共享端点/思考参数 | `llm-endpoint.js` | 从 `server.js` 抽出，测速 / 工具探测 / 验真共用；前端 `shared.js` 仍保留一份 |
| 验真编排 | `verify/index.js` | 两档（快检 / 标准），支持按请求覆盖轮次与题数 |
| 请求层 | `verify/upstream.js` | 非流式 + SSE 累积，兼容 `reasoning_content` / `reasoning` / `thinking` |
| 指纹 | `verify/lmfpd.js` + `verify/probes/fingerprint.js` | 直接用 `generateChallenges()` + `analyze()`，不经过 SDK 的请求层 |
| 协议 | `verify/probes/protocol.js` | 7 项检查：连通、model、id、usage、finish_reason、流式、错误结构 |
| 能力 | `verify/probes/capability.js` + `verify/datasets/*` | 数学 / 指令 / 代码，程序判分，代码题走 `node:vm` |
| 统计与判定 | `verify/stats.js` + `verify/score.js` | Wilson 区间、混流、六档结论 |
| 持久化 | `verify/store.js` | `logs/verify/YYYY-MM-DD/<runId>.json` |
| 页面 | `public/verify.html` + `public/verify.js` | 渠道复用、档位卡片、证据时间线、候选条形图、历史报告 |
| 接口 | `server.js` | 5 个 `/api/verify/*` 路由 + health features + 静态白名单两处 |
| 测试 | `tests/verify-*.test.mjs` | 题库 / 统计 / 判定 / mock 上游四组 |

与方案的差异：

1. 事件类型拆得更细：`start / result / round / question / summary / error / done`，前端按类型渲染，不再用统一的 `probe`。
2. 标准档默认 3 轮（不是 6 轮），因为混流要 ≥4 轮才有统计意义；深度档留到 P2。
3. `lmfpd` 的 `analyze()` 在输出太随机时会返回 `not_model`（程序生成/排序的数字会这样），此时按「证据不足」处理，不判降级。
4. 指纹没跑出有效样本时，能力题全挂不再判「疑似降级」——格式不兼容也会全挂，统一归「证据不足」。

待办（P2）：深度档、混流多轮统计、基线采集、上下文窗口金丝雀、tokenizer 签名表。

### P2 已完成（2026-11-09）

- **深度档**：指纹 6 轮 + 24 道能力题 + 上下文探针（8K / 24K 字），轮间随机等 3-8 秒。
- **基线采集与对比**：`POST /api/verify/baseline/run` 用官方直连跑同一套题，存 `data/verify-baselines/`；检测时按同一 seed 生成题库、题量自动对齐，能力维度显示「当前 x/y vs 基线 x/y，±N 个百分点」。
- **混流统计**：从「第二候选 ≥20%」升级为二项检验（零假设 5% 偶发误归因，p < 0.05 才判混流），避免 10 轮里出现 2 次就误报。
- **上下文金丝雀**：8K / 24K 字长文本埋随机编号；只有上游明确报 context length 才判 fail，答错记 warn。
- **协议增强**：`system_fingerprint`、`created` 时间偏差、`usage` 与正文比例、两次请求 id 是否相同（缓存/伪造）。
- **抗特判**：深度档在指纹前插 2 个普通聊天诱饵；挑战本身由参考库随机化语言与长度。
- **漂移检测**：同 host + 模型的上一次报告会拿来比主导候选，变化时在结果页和历史列表标出。
- 测试从 97 项增到 114 项，新增 `verify-baseline` / `verify-context` 两组。

仍未做：tokenizer 签名表。SDK 没有暴露 tokenizer 探针，而 `usage` 本身可被中转站伪造，投入产出比低；需要时可用「同一文本两次请求 usage 是否一致」做轻量替代。

### P3 已完成：让检测跟上模型迭代（2026-11-09）

目标不是加探针，而是**降低随模型发布而失效的面积**。

原先有三处会随新模型过期：

| 问题 | 原写法 | 后果 | 现写法 |
|---|---|---|---|
| 参考库常驻进程不更新 | `getDetector()` 单例 + `ttl:86400` | 服务不重启就永远用首次加载的库，上游加了新模型也看不到 | 定时重载（默认 6h，`VERIFY_BANK_REFRESH_HOURS`）+ 页面「同步」按钮 + `POST /api/verify/bank/refresh`（`force` 丢缓存重下） |
| 始终思考模型写死小版本 | `/^glm-5\.[3-9]|^kimi-k3/` | `glm-6` / `kimi-k4` 漏判 → 下发 `enable_thinking:false` → 上游 400 | `modelMajor()` 取主版本 + `>= 5` / `>= 3`，新版本天然命中 |
| 思考模型粗判写死版本 | `gpt-5|gpt-6`、`deepseek-(v4|reasoner)` | `gpt-7` / `deepseek-v5` 不识别，异常提示缺失 | `looksLikeThinkingModel()` 统一按主版本比较，并补 gemini / grok |

设计原则：**判定方向偏保守**。把新版本误判为「始终思考」只是少发一个参数（思考关不掉但请求成功），漏判则是 400 直接失败——两者代价不对等。

同批新增 `tests/llm-endpoint.test.mjs`（7 项），专门锁住「版本演进」行为：`glm-6` / `kimi-k4` / `gpt-7` / `deepseek-v5` 必须继续判定成立。测试总数 121 项。

**剩余的人工维护点**只有两处，都在 `llm-endpoint.js`（连同 `public/shared.js` 同改）：厂商改思考参数协议、厂商改模型名前缀。题库难度靠「官方直连通过率长期 ≥95%」这个信号判断，不涉及代码结构。

### P4：指纹截断重试 + 可读归因（2026-11-09）

现场问题：`gemini-3.8-flash`（经 moeapi.cloud）检测后只显示
`指纹探针未产生有效样本：Received 0/3 valid samples. Three valid samples are required.`

查报告样本明细发现三个挑战全部 `state=truncated`：

| 期望数字数 | 实际输出 | finish_reason | 首字节 |
|---|---|---|---|
| 303 | 17 | length | 10.4s |
| 308 | 14 | length | 10.8s |
| 305 | 18 | length | 7.4s |

**不是模型不配合，是 max_tokens 被思考吃光了。** 挑战要求输出约 300 个数字（≈600-900 tokens），
思考模型的思考内容同样计入配额；首字节 7-10 秒说明它确实在思考。

修复：

1. `fingerprintMaxTokens` 默认 2048 → **4096**，上限 8192 → 16384。
2. **有效数字不足要求的 80% 时自动翻倍重试一次**（最多 16384）。
   之所以不只调大默认值：不同模型思考开销差异很大，固定值总有一边不合适（太小截断、太大浪费）。
   重试只在「请求成功但产出不够」时发生，400 / 超时不重试。
3. 「有效数字」改用 **SDK 的 `parseNumbers()`** 计算，而不是自己正则数个数。
   模型输出 300 个超出 1-355 的数时，自己数会以为合格，SDK 却认为一个都不可用。
4. **归因说明中文化**：新增 `explainNoValidSamples()`，按「全部失败 / 被截断 / 超范围 / 没输出数字」
   四类给出原因和下一步，不再把 SDK 英文原文甩给用户。
5. 样本落盘补 `valid_numbers` / `preview`（前 200 字）/ `attempts` / `max_tokens` / `finish_reason` /
   `reasoning_chars`，报告新增「指纹样本明细」表格。
6. 老报告渲染时兜底翻译英文错误（`humanize()`），档位名也改成中文。

验证：`tests/verify-fingerprint.test.mjs` 7 项，用本地 SSE mock 复现「第一次截断 → 第二次拿满」，
断言请求的 `max_tokens` 序列为 `[1024, 2048]`、`attempts=2`、`upgraded=true`。
端到端用 mock 把 `max_tokens < 8192` 全设为截断，quick 档跑通：三个样本 `attempts=2`、
`max_tokens=8192`、`valid=300`。测试总数 128 → 135。

### P5：降智专项题 + 答题明细（2026-11-09）

社区两个「土办法」被验证确实有效，纳入标准档。

**糖果题的一个坑（必须先说清）**

网上流传的题面是「三种口味 × 两种形状，形状靠手感可以分辨」，标准答案普遍被写成 21，
答 29 被判为「深度推理被阉割」。但穷举后发现：

| 题面 | 正确答案 |
|---|---|
| 允许按形状挑 | 21 |
| 禁止挑、纯盲摸 | 29 |

两个答案都对，取决于题面有没有禁止挑选。 社区文章混用了两个版本 ——
在最常见的「靠手感可分辨」（暗示可挑）表述下，21 是对的；但同一批文章又引用
「禁止按形状挑选」的变体说 29 错，这就自相矛盾了。

所以实现成**两道变体、题面写死约束、各按各的答案判分**：

- `pickable`：明确写「可以自行决定取多少个圆形、多少个五角星形」→ 21 类答案
- `blind`：明确写「不能按形状挑选、一次性盲取、不能拒收放回」→ 29 类答案

这样比单题更有价值：**两道都对 = 真在读题；只对一道 = 大概率背的是流行答案**。
数量随机化（5-11 不等），答案由 `solveCandy()` 现算：
- 盲摸用解析解（四种「避开形态」取最大 + 1）
- 可挑用枚举（最小的 r+s 使任意组成都满足）
- 测试里用独立穷举实现对拍，防止解析解写错

**鹈鹕骑自行车**

判分完全程序化（不调视觉模型）：svg / viewBox / 两个圆 / ≥3 个图元 / 动画，5 项 ≥4 过。
图在页面和报告里直接渲染 —— 这是唯一必须靠人看的环节。
用 `<img src="data:image/svg+xml;base64,...">` 而非内联注入，避免模型输出里的脚本被执行。

**答题明细**

页面新增「答题明细」：每题一行，点开看题面 / 回答 / 判分说明 / finish_reason。
可视化题默认展开。`summary` 事件带上 `capability.results`（answer 已截到 1200 字，SVG 单独存）。

**踩到的坑**

报告里的 SVG 一开始是白框 —— 加了 `loading="lazy"`，无头截图和打印时图片不在视口内就不加载。
去掉后正常。报告是要被整页打印/存档的，这类场景不能用懒加载。

**测试**：`tests/verify-reasoning.test.mjs` 10 项（两变体对拍穷举、交叉作答必须判错、
SVG 提取容错、结构判分边界、题库装配比例）。总数 135 → 145。

### P6：专项题改为可选 + 鹈鹕题面优化（2026-11-09）

**需求**：糖果题和鹈鹕题不该默认跑 —— 它们贵（+3 请求 / 9k tokens）、鹈鹕还要人看图。
改成页面复选框，勾了才追加。

**关键设计：分层，而不是从总题数里抠**

原来专项题是「从 capabilityCount 里分走几道」，一旦勾选状态不同，整套题的组成就变了，
基线对比直接失效（同一 seed 生成出来的前 N 题都不一样）。

现在拆成两层：

| 层 | 组成 | 决定因素 |
|---|---|---|
| 基础题 | math / instruction / code，约 50/25/25 | 只由 `(capabilityCount, seed)` 决定 |
| 专项题 | 糖果 ×2、鹈鹕 ×1 | 只看勾选，追加在基础题**之后** |

这样勾选与否都不改变基础题顺序，基线照常逐题对齐。测试里专门锁了这条：
`generateQuestionSet(12,{seed})` 的前 12 题必须与 `generateQuestionSet(12,{seed,extras})` 的前 12 题逐题同 id、同题面。

**基线与结论**

- 基线只按基础题（`byType.math/instruction/code`）统计，专项题不掺进对比；
- 专项题单独出一个「降智专项题」维度（`pass/warn/fail`），只作证据，**不参与结论推导** ——
  题量只有 3 道，可视化题又偏主观，拿它翻转整个结论太激进；
- 只勾专项题、不跑基础题时，能力维度显示「未运行基础题」，不会把专项题算成基础题
  （这个 bug 是 mock 端到端时发现的：最初用「总数减基础数」推专项题，基础数为 0 时整段算错，改成按题型归类）。

**鹈鹕题面：三处会导致白扣分的表述**

| 问题 | 后果 | 改法 |
|---|---|---|
| 让模型输出「HTML 文件」 | 多花 token，半截 HTML 还会提取失败 | 直接要求输出 `<svg>`，不要 `<html>` 包裹 |
| 没限制动画实现方式 | 用 JS 驱动动画同样合法，但静态检查只看 `animate` / `@keyframes`，会被判「没有动画」 | 明确只允许 SMIL 或 CSS |
| 没要求背景色 | 深色页面里没背景的图看不见，人工评审失效 | 指定浅色背景 + 车架/身体/嘴的配色 |

同时加了 viewBox 尺寸、车轮半径与位置、翅膀搭车把、腿踩脚踏、禁止并排等硬约束 ——
这些本来就是判分点，写进题面才不会把「没被要求」当成「能力不行」。

配色与车头朝向每轮随机（4 组场景），防止这道高频题被背下来直接吐缓存。

**页面**

新增「降智专项题（可选，勾选才跑）」一行，复选框由 `/api/verify/options` 的 `extras` 渲染
（label / 题数 / 消耗都在服务端维护），勾选状态存 localStorage；提示行实时显示「已选 X 道，约 +N 请求 / Nk tokens」。

**测试**：新增 6 项（默认不跑 / 勾选追加 / 基础题顺序不变 / 题面硬约束 / 场景随机 / 专项题不参与基线对比与结论），
总数 145 → 151。mock 端到端验证：默认 7 请求；quick 勾两项 10 请求；标准档带基线 29 请求，
题型顺序 `12 基础 + 2 糖果 + 1 鹈鹕`，对比口径 `0/12 vs 基线 0/12`，专项题 `1/3`。

### P7：糖果题收敛为一道 + 鹈鹕改为人工审核（2026-11-09）

**糖果题**

按指定题面与数量固定为一道（7/9/8 圆形 + 7/6/4 五角星），答案 21。
不再出「禁止挑形状 = 29」的变体 —— 那个版本虽然更能抓「背答案」，但容易把答对的模型绕进去，
而且用户只需要这一道。

`solveCandy()` 保留：它仍会算出 pickable=21 / blind=29，测试用独立穷举对拍，
防止将来改数量时答案悄悄漂掉。`CANDY_ANSWER` 由 `solveCandy(CANDY_COUNTS).pickable` 现算，不写死。
题面末尾加了一行「最后单独一行写「答案：N」」，否则从长推理里抽最后一个数字容易抽错。

**鹈鹕题：只渲染，不判分**

题面换成指定文本（HTML + SVG 循环动画：车轮转、脚踏绕中轴、双脚跟随、身体起伏），
不再要求 viewBox / 配色 / 禁止 JS 等附加约束。

判分逻辑整体删除（原来数 svg / circle / 图元 / animate），改为 `manual: true`：

- `runCapability` 对人工审核题直接给 `pass: null`，不调用 `check()`；
- `summarizeCapability` 把 manual 题排除出通过率分母，单独计 `manual`；
- `score.js` 的专项题维度只统计糖果题，人工审核数量作为附注（`1 张图待人工审核`），不改结论；
- 页面与报告的结果列显示「人工审核」，不再标「通过 / 未过」。

**渲染真实效果**

鹈鹕题现在存完整 HTML（`results[].html`，上限 240KB），用
`<iframe sandbox="allow-scripts" srcdoc="...">` 原样跑：

- 给 `allow-scripts`：模型可能用 JS 驱动动画，不给就动不起来；
- **不给 `allow-same-origin`**：iframe 拿到不透明源，读不到父页面 / cookie / localStorage；
- `srcdoc` 整体 HTML 转义，不能提前闭合属性把标签注进报告；
- 旧报告只有 `svg` 字段时，继续走 `<img src="data:image/svg+xml;base64,...">` 兜底。

**测试**：153 项全过。新增/改写：糖果题只出一道且答案 21、29 必须判错、鹈鹕题面逐字比对、
manual 不产生布尔结论、能力汇总排除 manual、报告 iframe 沙箱与转义。
mock 端到端：quick 勾两项 9 请求，糖果 1/1、鹈鹕 manual=true、报告 iframe 正常渲染出图。

### P8：鹈鹕输出被截断（2026-11-09）

**现场**：`gemini-3.8-flash` 跑「鹈鹕骑车」，报告里只有一辆自行车，没有鹈鹕。
用户贴出来的回答停在 CSS 的 `svg { width: 100%; h`，看着像模型只写了样式。

**排查**：把 `results[].html` 导出来看，完整输出 8008 字符，最后一行是
`<path id="tail-feathers" d="M 350 250 C 330 260, 315 240, 345 230 C 330 230, 325 215, 360 215 Z`
—— 停在尾羽的 path 中间，`</svg>`、`</html>` 都没有。渲染出来自然只剩前面画好的车架和轮子。

**根因**：thinking 配置是 `enabled:false`，但模型自己产生了 **4576 个 reasoning token**，
`completion_tokens=8188`，几乎打满 8192 的 `max_tokens`。正文只剩 ~3600 token 可用。

还有两个把问题藏起来的次因：

1. `callJson()` **从来没解析 `finish_reason`**（只有 `callStream` 有），
   所以能力题的 `finishReason` 永远是 null，「输出完整性」维度也一直是 0%。
2. 明细里的「模型回答」只保留前 1200 字，恰好全是 CSS，看起来像模型没画。

**修复**：

- `callJson()` 返回 `finishReason` 与 `usage`，截断从此可见；
- 新增 `looksTruncated()`：`finish_reason=length`，或有 `<html>/<svg>` 开标签却没闭合，都算截断；
- 可视化题 `retryOnTruncate: true`：截断就把 `max_tokens` 翻倍重试一次（8192 → 16384，上限 24576）；
  仍不够才标 `truncated`，并记录 `attempts` / 最后一次 `maxTokens`；
- 新增 `extractHtmlDocument()`：剥掉「这是用 SVG 制作的动画……」这类前置说明与 ```html 围栏，
  iframe 只跑文档本体；
- 页面与报告：结果列显示「截断」，「输出完整性」写明「已尝试 N 次（最后一次 max_tokens=X），
  不是模型画错」；「模型回答」超过 1200 字时标「预览，仅前 1200 字」；
- 请求数按实际调用计（重试要算钱），不再按题数。

**验证**：`tests/verify-capability.test.mjs` 三项（截断→重试拿到完整 HTML / 重试后仍截断要标记 /
前置说明与围栏不进 iframe），上游测试补 `finishReason`。总数 153 → 158。
mock 端到端：8192 截断 → 16384 完整，`attempts=2`、`htmlLen=991`、`requests=9`；
强制始终截断时 `truncated=true`、标签显示「截断」、提示「已尝试 2 次（max_tokens=16384）」。
