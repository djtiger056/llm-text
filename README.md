# LLM Speed Test（LLM 模型速度测试工具）

一个轻量的 LLM 速度测试工具，用于测量各家大模型 API 的**首包延迟（TTFT）、完整回答耗时、Token 生成速度**等关键指标，支持在线聊天体验，并内置**阿里云百炼语音合成（TTS）全参数调试台**、**LLM→TTS 链路联调台**、**带 ASR + 免提 VAD + 多轮记忆的语音对话台**、**上游工具调用（Function Calling）能力探测台**与**上游并发承载压测台**。

## 功能特性

- **十页互通**：顶部导航在「速度测试 / 聊天测试 / 语音合成 / 链路联调 / 语音对话 / 工具调用 / 模型验真 / 并发压测 / 语言评估 / 渠道监控」之间一键切换，渠道配置互通
- **渠道监控**：给测好的渠道加上持续探测（L1 连通 / L2 模型 / L3 真实生成 / L4 工具调用），按连续失败与恢复次数判定 up / degraded / down，事件时间线 + 大屏 + 企微·飞书·钉钉·Bark 告警；**测速页保存渠道会自动上监控**，监控里的渠道可勾选后导回测速页（选择器支持全选 / 反选 / 搜索），列表本身也支持批量启停与删除
- **语言评估（活人感）**：六维打分（自然度 / 连贯性 / 人设 / 情感 / 多样性 / 文笔），自动指标（轮长分布、语气词、助手腔、列表化、口头禅、过度背设定、探针召回、Distinct-n、MTLD、套话密度）与 LLM 裁判融合，再叠加**人工盲评 + 人工 A/B**校准；支持真人基线导入、成对比较（位置交换 / 长度控制胜率 / Bradley-Terry Elo）、短板降级、bootstrap 置信区间、配对 Wilcoxon 与 Cliff's delta
- **并发压测**：用极简请求（默认「只回复 OK」、思考关闭）在服务端压真实并发 —— 定压（并发 N / 总请求 M）与阶梯（1→2→4→8→16 逐档加压）两种模式，实时给出成功率、QPS、P50/P95/P99、延迟时间线与阶梯分档表，按 429 / 5xx / 超时 / 连接失败等类型聚合失败原因，并直接判定「上游接住 / 开始掉 / 接不住」。**并发全部由 Node 派发**：浏览器同源 HTTP/1.1 只有 6 条连接，页面里并发会被浏览器排队，测出来是浏览器而不是上游
- **模型验真**：判断中转站背后是不是它声称的模型 —— 指纹归因（lmfpd 参考库，覆盖 50+ 主流模型）+ 参数化能力抽检（数学 / 指令 / 代码，程序判分，不靠 LLM 裁判）+ 协议取证 + 多轮混流统计；输出「一致 / 疑似替换 / 疑似降级 / 疑似混流 / 参考库未覆盖 / 证据不足」六档结论，附证据时间线与下一步建议
- **工具调用探测**：逐项验证上游到底支不支持 Function Calling，以及认哪种格式 —— `tools` 基础写法、`tool_choice` 的 auto / required / 对象三种形态、并行调用、流式 `delta.tool_calls` 分片拼接、旧版 `functions`、`role:"tool"` 结果回填、思考+工具共存、Responses API 与 Anthropic Messages 原生格式；判定分「通过 / 待确认 / 被拒绝 / 出错」，能识别**HTTP 200 但静默丢弃 tools** 这种伪装支持；结果逐项流式回传，可对已保存渠道批量跑并导出 JSON / Markdown 报告
- **语音对话台**：麦克风录音（16kHz WAV）→ 阿里云百炼 ASR → 多轮 LLM → 流式分句 → TTS → PCM 边收边播，一条完整的自建实时语音链路；每轮结束把**完整日志落盘**（配置 / 请求体 / ASR 结果 / 事件时间线 / 句级指标 / 录音与回复音频），页内可查看、回放、导出 JSON·Markdown
- **免提对话（VAD / 防抢话）**：移植 `realtime-voice-agent` 的 5 层管线，Silero VAD（ONNX）真实概率 + 双信号 AND + 动态底噪 + 四态迟滞状态机；说完自动识别，句中停顿不抢话（EoU 语义完整度），AI 说话时可开口打断；页面上能实时看到概率 / 音量 / 状态与 VAD 事件
- **阿里云 ASR**：录音文件识别 5 步链路（取凭证 → OSS 上传 → 提交 → 轮询 → 下载），8 个模型按能力注册表自动裁剪参数，支持语种提示 / **语种锚定 input.context** / 即时热词 / 说话人分离 / 方言保留，分段耗时全部可见
- **多轮对话**：会话内保留上下文（可设带几轮历史），每轮记录 ASR 耗时、LLM TTFT、端到端首音、总耗时；刷新页面自动恢复上次会话与对话区
- **链路联调台**：把「LLM 流式出字 → 流式分句 → TTS 逐句合成 → 浏览器 PCM 边收边播」串成一条可调链路，用来优化自建实时语音；分句策略（首句上限 / 软分隔 / 空闲 flush）、TTS 并发、播放 lead 全部可调，并给出**端到端首音、服务端首块音频、句级 TTFA、欠载次数、RTF** 等分段指标（详见下文）
- **渠道管理**：把 API 地址 / Key / 模型 / 思考设置存成本地渠道，下次从下拉框一键载入，不用重复手填
- **思考控制**：支持思考开关 + 强度（极简/低/中/高/极高或自定义 token 预算）；**自动识别厂商**（阿里云百炼 / DeepSeek / OpenAI / Anthropic / GLM·豆包），只下发对方认的字段，避免参数冲突报 400
- **速度测试**：对任意 OpenAI 兼容 API 发起流式请求，采集首包延迟、总耗时、Tokens/s 等指标；**自动识别「假流式」**（网关缓冲后整段返回）、思考内容被吞、超出常识上限等情况，虚高的速度只给保守下限并标注原因
- **多次测试**：支持连续测试 N 次，便于统计平均值、稳定性
- **在线聊天**：流式代理聊天（SSE 透传），前端实时渲染回复；推理模型自动折叠展示思考过程
- **语音合成测试**：接入阿里云百炼 TTS（Qwen-Audio-TTS / CosyVoice / Qwen-TTS，含 2026-10 发布的 `qwen-audio-3.1-tts-plus` 旗舰音色），17 项可调参数全部放开，音色库按模型联动，波形可视化 + 首包延迟测量；支持**创建 / 拉取复刻音色**（上传 3–60s 参考音频即可复刻，含审核状态与跨模型隔离），操作条吸底悬浮、滚动时随时可点「开始合成」
- **多模型对比**：可配置不同的 API 地址、Key、模型进行横向对比
- **本地持久化**：API 配置（含 Key）、渠道列表、聊天记录与 TTS 参数自动保存在浏览器 localStorage，刷新页面后自动恢复
- **URL 智能补全**：填 base URL（如 `https://api.xxx.com`、`.../v1` 或阿里云的 `.../compatible-mode/v1`）会自动补全为对应服务商 OpenAI 兼容的 `/chat/completions`（阿里云百炼自动补 `/compatible-mode/v1/chat/completions`，只填域名即可）；TTS 页填百炼域名会自动补全对应模型家族的端点路径
- **友好错误提示**：URL 格式校验 + 错误分级提示（Key 无效 / 接口地址错误 / 触发限流 / 网络不通等）
- **加载速度**：不引任何外部字体/CDN，首屏零外网请求；静态资源走内存缓存 + gzip + ETag，二次访问返回 304
- **聊天页运行指标**：每条回复下方带可点击展开的「本轮测试数据」（首字延迟 / 输出速度 / Token 数 / chunk 间隔抖动，流式期间摘要行实时估算）；顶部面板只累计本会话平均值，不挡明细
- **实时流式测速**：测试过程中实时预览模型回复与思考过程（打字机光标），指标卡滚动刷新（TTFT 逐毫秒计时、实时速度、收字统计）；随时可点「停止」中止，半程数据保留并标注
- **测速页两行表单**：24 列细网格，API 地址 / Key / 模型 + Prompt / 生成参数 / 思考控制两行放完 —— Key 与模型名拿到约 30% 宽度不再被挤窄；全部内容一屏放完无需滚动，历史记录吃掉剩余高度、行多时表格内部滚动
- **指标对比与扩展**：核心指标卡带「对比上一次」增量标记（绿=更快 / 红=更慢）；扩展 chips 展示输入 / 思考 Tokens、正文首字延迟、Content 窗口、chunk 间隔与抖动峰值；思考生效时显示**实际下发参数**，速度不可信时显示 `≥下限` 与判定原因
- **测试记录持久化**：成功测速自动记录到服务端 `logs/speed-history.json`，最多保留 1000 条，跨浏览器与重启不丢；表格显示渠道、首包延迟 / 速度按阈值配色，最快一条 🏆 高亮（**只从可信记录里选**，整段返回的假高分标 ⚠ 不参与）；「查看全部」弹层支持按渠道 / 时间 / 关键字筛选与按时间、渠道分组
- **便捷输入**：API Key 一键显隐；模型名与地址带下拉建议（来自预设与已保存渠道）

## 环境要求

- [Node.js](https://nodejs.org/) ≥ 18（项目使用原生 `fetch`，需要 Node 18+）

## 安装与启动

```bash
# 1. 安装依赖
npm install

# 2. 启动服务（生产模式）
npm start

# 开发模式（文件变更自动重启）
npm run dev
```

启动成功后终端会输出访问地址，默认端口 **3210**：

```
🔥 LLM Speed Test 已启动
  ➜ 本地访问: http://localhost:3210
  ➜ 聊天页面: http://localhost:3210/chat.html
  ➜ 语音测试: http://localhost:3210/tts.html
  ➜ 链路联调: http://localhost:3210/pipeline.html
  ➜ 语音对话: http://localhost:3210/voice.html
  ➜ 工具调用: http://localhost:3210/tools.html
```

浏览器打开 [http://localhost:3210](http://localhost:3210) 即可使用。

> 如需修改端口，通过环境变量指定：`PORT=8080 npm start`（Windows 下可用 `cross-env` 或直接设置系统环境变量）。

## 使用说明

| 页面 | 路径 | 用途 |
| --- | --- | --- |
| 测速页 | `/`（index.html） | 配置 API 并测试速度指标 |
| 聊天页 | `/chat.html` | 流式聊天体验 |
| 语音合成页 | `/tts.html` | 阿里云百炼 TTS 全参数调试与试听 |
| 链路联调页 | `/pipeline.html` | LLM → 分句 → TTS → PCM 播放的整链调试与指标 |
| 语音对话页 | `/voice.html` | 麦克风 → ASR → 多轮 LLM → TTS 的完整对话，每轮日志落盘 |
| 工具调用页 | `/tools.html` | 探测上游是否支持 Function Calling 及支持哪种请求格式 |
| 模型验真页 | `/verify.html` | 判断中转站背后是不是它声称的模型（指纹 + 能力 + 协议） |
| 并发压测页 | `/concurrency.html` | 定压 / 阶梯加压，看上游在真实并发下能不能接住 |

八个页面顶部都有导航，可直接来回切换；测速页与聊天页共用渠道列表与思考设置，链路联调页与语音对话页都可以从这两页的渠道、以及语音合成页的当前配置**一键导入**。

> 单轮、逐句级别的链路参数调试仍在「链路联调」页；需要「说话 → 识别 → 多轮回答 → 留档」就用「语音对话」页。

测速与聊天页测试前需填写：
- **API 地址**：OpenAI 兼容的接口地址（如 `https://api.openai.com/v1/chat/completions`）
- **API Key**：模型服务商提供的密钥
- **模型名称**：如 `gpt-4o`、`qwen-max` 等

语音合成页需填写百炼的 **API Key**（接口地址默认 `https://dashscope.aliyuncs.com`，一般不用改）。用「⟳ 拉取复刻音色」查账号下已复刻的音色时也一样只需 Key 与地址；若默认域名报错，可改用业务空间专属域名（`{WorkspaceId}.cn-beijing.maas.aliyuncs.com`）。

## 渠道配置（免重复填写）

渠道以**气泡**形式展示，点一下即把该渠道的配置（含思考设置）载入表单，右上角 `×` 删除。当前渠道高亮显示，重新打开页面会自动套用上次用的那个。聊天页侧栏的气泡区**高度封顶**：渠道多时在内部滚动，不会无限下移挤压下面的表单项。

有两种用法：

**模式 A · 直接配置**：正常手填 API 地址、Key、模型，点「+ 保存当前」存成渠道。

**模式 B · 测试后保存**：点「开始测试」或发一条消息，**跑通之后**页面底部才会出现「✅ 保存为渠道」按钮 —— 避免把填错的配置存进去。

**渠道名称**：留空即可，会**自动取 API 地址**作为名称，并去掉无区分度的路径段：

| 填的地址 | 自动生成的名称 |
| --- | --- |
| `https://api.deepseek.com/chat/completions` | `api.deepseek.com` |
| `https://dashscope.aliyuncs.com/compatible-mode/v1/chat/completions` | `dashscope.aliyuncs.com/compatible-mode` |
| `https://yunwu.ai/v1` | `yunwu.ai` |

想自己起名就直接在名称框输入（回车即保存）；填了同名则覆盖已有渠道，不会重复堆积。

气泡上的模型标签显示该渠道用的模型，悬停可看完整地址与思考开关状态。

## 思考（推理）控制

「思考控制」区有四个参数，页面下方会实时显示**识别到的厂商**与**本次实际下发的 JSON**，所见即所得：

- **开启思考**：总开关。关闭时会下发该厂商的「关闭」写法（如 `enable_thinking: false` / `thinking.type = disabled`）
- **参数风格**：默认「自动识别」——按 API 地址与模型名推断厂商；也可以手动指定
- **思考强度**：极简 / 低 / 中 / 高 / 极高；也可直接填自定义 token 预算（留空则按强度自动换算：1024 / 2048 / 8192 / 24576 / 49152）

| 风格 | 开启时下发 | 关闭时下发 |
| --- | --- | --- |
| 自动识别（默认） | 按识别结果显示为下列某一种 | 同左 |
| 阿里云百炼 | `enable_thinking: true` + `thinking_budget` | `enable_thinking: false`（始终思考的 glm-5.3 / kimi-k3 不下发） |
| DeepSeek | `thinking: { type: "enabled" }` + `reasoning_effort`（low / high / max） | `thinking: { type: "disabled" }` |
| OpenAI | `reasoning_effort`（minimal / low / medium / high） | 不下发（o 系列 / gpt-5 无法真正关闭） |
| Anthropic | `thinking: { type, budget_tokens }` | `thinking: { type: "disabled" }` |
| 通用 thinking.type | `thinking: { type: "enabled" }` | `thinking: { type: "disabled" }` |
| 不发送 | 不下发 | 不下发 |

自动识别规则（先看地址，再看模型名，中转站也能猜对大半）：

| 识别结果 | 命中条件 |
| --- | --- |
| 阿里云百炼 | `dashscope.aliyuncs.com`、`dashscope-intl.aliyuncs.com`、`*.maas.aliyuncs.com`，或模型名以 `qwen` / `qwq` / `qvq` 开头 |
| DeepSeek | `api.deepseek.com`，或模型名以 `deepseek` 开头 |
| OpenAI | `api.openai.com`，或模型名 `gpt-*` / `o1` `o3` `o4` / `chatgpt` / `codex` |
| Anthropic | `api.anthropic.com`，或模型名以 `claude` 开头 |
| 通用 thinking.type | 模型名 `glm*` / `doubao*` / `kimi-k3+` |
| 兜底 | 其余一律只发 `reasoning_effort`（最通用的写法） |

要点：

- **阿里云百炼不会同时下发 `reasoning_effort` 与 `thinking_budget`**：qwen3.8 系列两者并存会直接报错（官方限制），因此该风格只用 `thinking_budget`（百炼会把它自动映射成对应档位）。
- **DeepSeek 的强度只认 low / high / max**：界面的五档会映射过去（极简/低→low，中/高→high，极高→max）；`deepseek-chat` / `deepseek-reasoner` 是固定模式，不下发切换参数。
- **要关掉混合模型的思考**，把风格切到对应厂商（如「阿里云百炼」）再关开关即可；「自动识别」在已知厂商下同样会正确下发关闭写法。
- `glm-5.3`、`kimi-k3` 这类**始终思考**的模型，关闭开关时不下发 `enable_thinking: false`（上游会报错），只能选择不发送。
- 测速页会在思考生效时，于指标下方显示**实际下发的思考参数**与思考 Tokens / 正文首字延迟等统计，方便确认渠道是否真的支持。
- 聊天页会把 `reasoning_content` 收进默认折叠的「🧠 思考过程」块，便于对比不同强度的思考量。

## 工具调用探测（Tool Probe）

`/tools.html` 用来回答一个很容易被「HTTP 200」骗过去的问题：**这个上游到底支不支持 Function Calling，支持的话认哪种写法？**

中转站最常见的伪装是：请求里带了 `tools`，网关不报错、照样返回 200，但 tools 被静默剥掉，模型只回自然语言。所以判定不看状态码，而是要求真的拿回符合预期的 `tool_calls`：

| 判定 | 含义 |
| --- | --- |
| 通过 | HTTP 2xx，返回了工具调用，函数名对得上 `get_weather`，`arguments` 是合法 JSON 且含必填字段 `city` |
| 待确认 | HTTP 2xx 但没调用 / 参数不是合法 JSON / 并行数量不足 —— **静默丢弃 tools 就落在这里** |
| 被拒绝 | HTTP 4xx（或 200 但 body 里带 `error`），说明格式被明确拒绝 |
| 出错 | 网络错误、超时、5xx |
| 跳过 | 端点推导不出来（如地址不是 `/chat/completions` 结尾）或前置条件不满足 |

探测矩阵（前 8 项默认勾选，后 3 项为高级项）：

| 探测项 | 下发内容 | 能看出什么 |
| --- | --- | --- |
| tools 基础 | 只有 `tools` | 渠道是否接受工具定义 |
| tool_choice: auto | `+ tool_choice:"auto"` | 该字段本身是否被接受 |
| tool_choice: required | `+ tool_choice:"required"` | 强制调用；静默丢弃 tools 的渠道在这里最藏不住 |
| tool_choice: 指定函数 | `+ tool_choice:{type,function}` | 对象形态是否支持（不少网关只认字符串） |
| 并行调用 | `+ parallel_tool_calls:true` + 双城市 | 一次能否返回 2 个 `tool_call` |
| 流式增量 | `stream:true` | `delta.tool_calls` 分片能否按 `index` 拼成完整 JSON |
| 旧版 functions | `functions` + `function_call` | 老网关可能仍只认 2023 版格式 |
| 工具结果回填 | 两轮：`role:"tool"` 回填结果 | 模型能否消费工具结果（只支持半条链路的渠道会在这挂掉） |
| 思考 + 工具 | 思考参数 + `tools` | 有些渠道在思考模式下会丢掉工具 |
| Responses API | `/responses` + 拍平的 function 定义 | OpenAI 新端点是否可用 |
| Anthropic Messages | `/messages` + `input_schema` | Claude 原生格式是否可用 |

- 结果**逐项流式回传**（NDJSON），跑一项显示一项，不用等全部结束；每行都能展开看实际请求体与响应片段。
- 「探测全部渠道」会把已保存的渠道全部跑一遍（可勾选子集），用同一份探测项与思考设置，方便横向对比不同中转。
- 导出 JSON 留档，或「复制报告」直接得到一张 Markdown 表格贴进文档。
- 两个坑已在服务端处理：新模型不认 `max_tokens` 时自动换 `max_completion_tokens` 重试一次；带思考时会自动把 `max_tokens` 抬到 2048，避免思考吃掉配额导致「看起来没调用工具」。

## 模型验真（Model Verify）

测速只能说明「快不快」，不能说明「是不是它」。中转站常见的三种掺水手法是**整模型替换**（GPT 换成 DeepSeek）、**同族降级**（Opus 换成 Haiku）、**混流路由**（一部分请求走便宜模型），再加上关思考、缩 `max_tokens` 这类降智操作。`/verify.html` 用四类证据判断。

### 三层探针

| 层 | 做什么 | 主要能查出 | 请求数 |
|---|---|---|---|
| L0 协议取证 | `model` 回显、`id` 前缀与唯一性、`usage` 合理性、`system_fingerprint`、`created` 时间、SSE 结构与 `[DONE]`、错误对象、非法参数是否被忽略 | 明显造假、协议缩水、缓存伪装 | 4 |
| L1 指纹归因 | 让模型凭第一反应输出 292-332 个 1-355 的整数，与 `lmfpd` 参考库比对（GPT-6.x / Claude Opus 5.5 / Gemini 4 / DeepSeek V4.1 / GLM 5.3 / Kimi K3.1 / Qwen3.8 等 50+ 模型） | 整模型替换、同族降级；多轮可查混流 | 3 / 轮 |
| L2 能力抽检 | 参数化生成数学 / 指令遵循 / 代码题；**降智专项题（糖果题、鹈鹕动画）默认不跑，页面勾选才追加**；数值匹配、JSON 校验、`node:vm` 跑断言；鹈鹕题只渲染不判分；可挂官方直连基线做同题对比 | 降智、关思考、输出截断、空间生成能力退化 | 1 / 题 |
| L3 上下文窗口 | 把随机编号埋进 8K / 24K 字长文本，让模型找出来 | 窗口缩水、长上下文被裁 | 1 / 档 |

关键设计：

- **题库全部参数化**（随机系数、随机函数名、随机措辞），固定题会被训练数据背下来，也会被中转站针对。
- **判分不调用 LLM**：数值题看最后一个数字，JSON 题校验字段，代码题在 `node:vm` 里跑 5 组断言。既便宜，也避免「让被检测的模型给自己判卷」。
- **基线是可信度的关键**：用官方直连跑同一套题（同一 seed）存为基线，之后测中转站按逐题对齐的通过率对比，而不是拍脑袋定 70% 阈值。基线只存题目结果与配置，不存 Key。
- **指纹请求不传思考参数**：参考库是在各模型默认行为下采集的，强行开关思考会让分布偏移。协议与能力探针则按页面上的思考设置走。
- **指纹是闭集归因**：参考库没有的模型也会被归到「最像」的候选，概率不是身份证明。`unknown_model` 档只给候选，不判真假。
- **混流用二项检验**：第二候选不仅要占 ≥20%，还要显著高于「偶发误归因 5%」的零假设（p < 0.05），避免 10 轮里出现 2 次就误报。
- **抗特判**：深度档在指纹前插 2 个普通聊天诱饵，轮间随机等 3-8 秒；挑战本身由参考库随机化语言与长度。
- **漂移检测**：同一 host + 模型的上一次报告会拿来比主导候选，变了会在结果页和历史里标出来。

### 降智专项题：糖果题与鹈鹕（可选）

页面「降智专项题」里两个复选框，**默认都不勾**；勾选后在基础题之后追加，不改变基础题的顺序，也不参与基线对比。

| 勾选 | 追加的题 | 判分 | 大约消耗 |
|---|---|---|---|
| 糖果题 | 1 道 | 程序判分（答案 21） | 1.5k tokens / 30 秒 |
| 鹈鹕骑自行车 | 1 道 | **人工审核，不计分** | 6k tokens / 45 秒 |

之所以默认关：它们贵，而且鹈鹕题要人看图。日常抽查用常规题足够；怀疑降智时再勾上。

**糖果题**（黑袋取糖）：固定数量，答案是 **21**。

| 形状 | 苹果 | 桃子 | 西瓜 |
|---|---|---|---|
| 圆形 | 7 | 9 | 8 |
| 五角星 | 7 | 6 | 4 |

题面说「形状靠手感就能分辨」，即允许按形状决定取多少圆、多少星，此时最小取数是 21。
（如果禁止挑选、纯盲摸，答案是 29 —— 那是另一个题面，本项目不出。`solveCandy()` 两个都算，测试里用独立穷举对拍，防止改数量后答案漂了。）

答 29 会判错：这正是降智模型的典型表现 —— 记混了两个版本，而不是现场推出来。

**鹈鹕骑自行车**：**不判分**。模型要输出完整 HTML，页面和报告用沙箱 iframe 把真实渲染效果原样跑起来，由人看过不过关。

不自动判分的原因是「结构能数，空间关系数不出来」：腿有没有真的踩在脚踏上、身体起伏是否连贯，正则和标签计数都判不准，硬判只会把画得对的模型误杀。

题面就是一行行说清要什么（车轮转、脚踏绕中轴、双脚跟随、身体起伏），不额外加 viewBox / 配色之类的要求。

**输出被截断会自动加倍配额重试一次**。这是实测踩到的坑：`gemini-3.8-flash` 虽然没开思考，却自己产生了 4576 个 reasoning token，正文只分到约 3600 token，写到 8008 字符就断了 —— 正好停在鹈鹕尾羽的 `<path>` 中间，渲染出来只有一辆自行车，看着像模型不会画。

判断依据不只是 `finish_reason`：还要看 HTML 有没有闭合（`<html>` 缺 `</html>`、`<svg>` 缺 `</svg>` 都算）。第一次 8192 不够就按 16384 重试，仍不够才标「截断」，并在页面和报告里写明「已尝试 N 次，最后一次 max_tokens=X，不是模型画错」。

**安全**：iframe 用 `sandbox="allow-scripts"`，**不给 `allow-same-origin`** —— 脚本可以跑（模型常用 JS 驱动动画），但 iframe 拿到不透明源，读不到父页面、cookie 和 localStorage，也改不了报告本身。

### 答题明细

结果卡片里有「答题明细」：每题一行，点开看完整题面、模型原话、判分说明和 `finish_reason`；鹈鹕题默认展开并直接跑起来。

三个实现细节：

- **鹈鹕题存完整 HTML**（`results[].html`，上限 240KB），不受 `answer` 截断到 1200 字的影响；旧报告只有 `results[].svg`，继续用 `<img src="data:image/svg+xml;base64,...">` 兜底。
- **会剥掉前置说明与 Markdown 围栏**：模型常先写一段「这是用 SVG 做的动画……」，再 ```html 包裹正文。直接塞 iframe 会把这段说明也渲染出来，看着像出错。
- **「模型回答」超出 1200 字会标「预览」**：正文只是节选，真正的成品要看上面的渲染区 —— 否则容易误以为模型只写了半页 CSS。
- **不加 `loading="lazy"`**：报告常被整页打印成 PDF 或截图存档，懒加载在离屏/无头场景不触发，会留一片白框。

页面支持 `?id=<runId>` 直接打开某条历史，方便收藏或分享单次结果。

### 档位与成本

| 档位 | 内容 | 请求数 | 预估 tokens | 时长 |
|---|---|---|---|---|
| 快检 | L0 + 指纹 1 轮 | 7 | 4k-6k | 1 分钟内 |
| 标准 | L0 + 诱饵 1 + 指纹 3 轮 + 12 道能力题 | 27 | 23k 左右 | 3-6 分钟 |
| 深度 | L0 + 诱饵 2 + 指纹 6 轮 + 24 道能力题 + 上下文 8K/24K | 50 | 58k 左右 | 8-14 分钟 |

页面上的轮次与题数可以直接改，服务端会按实际值重算预估并限制上限（最多 10 轮 / 60 题 / 90 请求）。挂了基线时，题量会自动对齐基线题数，保证逐题可比。费用由用户自己的 API 账户承担，开始前会显示本次最多请求数。

### 结论怎么读

| 档位 | 触发条件 |
|---|---|
| 与申报一致 | 指纹 top1 = 申报模型，能力通过率不低于基线（或绝对阈值正常），无思考/截断/上下文异常 |
| 疑似模型替换 | 指纹指向另一个模型且概率 ≥ 55%，或能力同步偏离 |
| 疑似降级 / 降智 | 身份对得上，但能力比基线低 ≥30 个百分点，或能力 < 50%，或思考 token 骤降 + 大量 `finish_reason=length`，或上下文被上游明确拒绝 |
| 疑似混流路由 | ≥4 轮里第二候选 ≥20%，且二项检验显著（p < 0.05） |
| 参考库未覆盖 | 最像候选与申报不符但概率不高 —— 只能提示，不能定罪 |
| 证据不足 | 指纹没跑出有效样本且能力题也失败（例如模型把数字任务当代码题、或额度被截断） |

有基线时，能力维度直接显示「当前 x/y vs 基线 x/y，±N 个百分点」；没有基线才退回 75% / 50% 两档绝对阈值。上下文探针只有上游明确报 context length 超限才判 fail，答错只记 warn（可能是注意力问题，不一定是窗口缩水）。

指纹没跑出来时**不会**仅凭能力题全挂就判「降级」——格式不兼容也会导致全挂，这种情况归到「证据不足」。报告里保留每项探针的原始数据，可展开核对。

### 指纹报「没有有效样本」怎么办

最常见的原因是**输出被截断，不是模型不配合**。挑战要求输出约 300 个数字（≈600-900 tokens），而思考模型的思考内容同样计入 `max_tokens`。

实测 `gemini-3.8-flash` 在 2048 配额下只写出 17 个数字就 `finish_reason=length`，三个样本全废。SDK 原来只回一句 `Received 0/3 valid samples. Three valid samples are required.`，看不出该怎么办，现在已经翻译成中文并带上诊断。

处理方式：

- 默认 `max_tokens` **4096**
- 有效数字不足要求的 80% 时**自动翻倍重试一次**（上限 16384），重试结果会标 `↑`
- 报告新增「指纹样本明细」：每个样本的状态、有效数字/要求、用了几个 `max_tokens`、尝试次数、输出原文预览

按现象对照：

| 报告里看到 | 含义 | 怎么办 |
|---|---|---|
| 状态「被截断」，有效数字远少于要求 | 思考吃光配额 | 已自动提额重试过；仍不行就换非思考模型，或直接采信能力题与协议的结论 |
| 状态「完整」但有效数字为 0、`numbers` 很多 | 输出的数字不在 1-355 范围 | 模型没按要求生成，重跑一次通常恢复 |
| 状态「失败」 | 请求层挂了 | 看错误信息，常见是超时 / 401 / 模型不存在 |
| 数字够但仍判「不像语言模型」 | 输出太像程序生成 | 换一轮再测；持续出现说明该渠道可能在用规则或缓存填充 |

「有效数字」用的是 SDK 自己的解析规则（只取 1-355 范围内连续的一段），不是简单数数字个数——否则模型输出 300 个超范围的数也会被当成合格。

### 依赖与离线

指纹库通过 `lmfpd-sdk`（MIT，1 个包 91KB，无传递依赖）加载，首次约 4.8MB，缓存在 `data/lmfpd/data.bin`。需要用离线库时设 `VERIFY_BANK_DIR` 指向包含 `unified_bank.json` + `shared_detector.bin` 的目录；加载失败时协议与能力探针仍可用，页面会标注「参考库不可用」。

### 新模型发布后要不要改代码

分三层看，**大部分情况不需要动代码**：

| 层 | 新模型来了怎么办 | 要不要改 |
|---|---|---|
| 指纹参考库（数据） | 服务每 6 小时自动重载（`VERIFY_BANK_REFRESH_HOURS` 可调），上游补进新模型后自动生效；也可在页面上点「参考库 → 同步」立即拉取，按住 Shift 点击会丢掉缓存强制重新下载 | ❌ 不用 |
| 模型名识别（代码） | 已改成按**主版本号比较**（`modelMajor` / `isAlwaysThinkingModel` / `looksLikeThinkingModel`），`glm-6`、`kimi-k4`、`gpt-7` 这类新版本天然命中 | ❌ 不用 |
| 能力题库（数据） | 题目参数化生成，不受模型版本影响；但**全行业水位上升后区分度会下降**（人人 100% 就看不出降智） | ⚠️ 偶尔要调 |

只有两种情况需要动代码：

1. **厂商改了思考参数协议**（比如某家不再接受 `enable_thinking`，或新系列换了字段名）—— 改 `llm-endpoint.js` 的 `buildThinkingParams`，同时同步 `public/shared.js` 的同名函数。
2. **厂商换了模型名前缀**（如 `kimi-k3` 改成 `kimi-pro`）—— 补 `detectThinkingProvider` 的一条前缀正则，两处同改。

题库退化的信号很明确：用官方直连跑标准档，通过率长期 ≥ 95% 就说明该加难度了。加题只需改 `verify/datasets/` 里的参数范围，不用碰探针逻辑。

### 历史与报告

每次检测都会落盘，历史区按时间倒序列出，每条显示四样东西：**中转站来源（host）**、**请求模型**、**指纹实判模型**、结论标签。

- 点整行 → 把该次结果载回主面板，证据时间线、候选分布都能重新展开。
- 点右侧「报告」→ 新标签打开**单文件 HTML 报告**，可直接另存 / 发给别人 / 打印成 PDF。

报告内容：结论与置信度 → **模型对照**（申报 / 下发 `model` / 上游回显 / 指纹实判）→ 各维度判定 → 指纹候选分布 → 能力题逐题（可展开看完整题面、模型回答、判分说明、`finish_reason`）→ 协议取证 → 上下文探针 → 下一步建议。

两个实现细节：

- **报告由服务端渲染**（`verify/report.js`），自带内联样式、不引任何外部资源，脱离本服务也能打开。
- **模型名做归一化比较**：`claude-sonnet-5-5` 与 `claude-sonnet-5.5` 视为同一模型，`gpt-6` 与 `gpt-6-mini` 视为不同 —— 否则会把写法差异误报成「被换模型」。

上游回显的 `model` 单独列一行，是因为它可以被中转站随意填写：回显对得上不代表没换，回显对不上反而更值得看指纹结论。

### 接口

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/api/verify/options` | 档位、专项题清单（`extras`）、参考库状态、结论字典、免责声明 |
| GET | `/api/verify/bank` | 参考库版本（`builtAt` / `refreshing` / `lastRefreshError`） |
| POST | `/api/verify/bank/refresh` | 重载参考库；`{force:true}` 丢缓存强制重下载 |
| POST | `/api/verify/run` | NDJSON 事件流：`start / result / round / question / summary / error / done` |
| GET | `/api/verify/history` | 报告列表（摘要） |
| GET | `/api/verify/history/:id` | 单份完整报告 JSON |
| GET | `/api/verify/report/:id` | 单文件 HTML 报告；`?download=1` 走附件下载 |
| DELETE | `/api/verify/history/:id` | 删除报告 |
| GET | `/api/verify/baselines` | 基线列表（摘要） |
| POST | `/api/verify/baseline/run` | NDJSON 采集基线（同一套事件） |
| DELETE | `/api/verify/baselines/:id` | 删除基线 |

报告落在 `logs/verify/YYYY-MM-DD/<runId>.json`，基线落在 `data/verify-baselines/<id>.json`，两者都只保留 Key 尾 4 位。

## 并发压测（Concurrency Load Test）

并发压测页（`/concurrency.html`）只回答一个问题：**上游 / 中转站在真实并发下能不能接住**。不评测回答质量，请求刻意做得极简。

> 为什么必须服务端发起：浏览器同源 HTTP/1.1 只有 6 条连接，页面里并发 20 个 `fetch` 会被浏览器排队，测出来的是浏览器而不是上游。压测请求全部由 Node 用 worker pool 派发。

### 两种模式

| 模式 | 参数 | 行为 |
| --- | --- | --- |
| **定压** | 并发数 N、总请求数 M | N 个 worker 共享 M 个任务，开头瞬间把 N 个请求一起发出去（真正的「一把压上去」），后续始终保持 N 个在飞 |
| **阶梯** | 起始并发、最大并发、每档请求数 | 按 2 倍递增（1→2→4→8→16），每档单独统计，用来找「从哪一档开始掉」 |

上限：并发 ≤ 64、单轮 ≤ 500 个请求。超出会直接拒绝（HTTP 400）而不是静默截断 —— 参数被悄悄改小，结果就不可信了。

### 请求口径

- 默认 prompt「只回复 OK 两个字」，`max_tokens` 64、思考默认关闭：压测关心接入与排队，不关心答得好不好。
- **避开缓存**默认开启：每个请求拼一个随机后缀，避免上游对同一 prompt 命中缓存，否则并发能力会被高估。
- 成功口径：HTTP 2xx 且拿到合法 `choices` / SSE 数据。内容为空（思考吃光 `max_tokens`）也算成功 —— 接住了就是接住了。
- 延迟百分位**只统计成功请求**：超时请求的延迟恒等于 timeout，混进去会把 P95 直接拉成超时值，反而掩盖真实分布。
- 勾「流式」可额外采 TTFT；若中转忽略 `stream` 直接回整段 JSON，仍记为成功（标 `streamFallback`），但不再输出 TTFT —— 拿整段耗时冒充首包会误导。

### 指标与结论

- 顶部 KPI：完成进度、成功率、QPS、P50 / P95 / P99、平均与最快/最慢、TTFT。
- 延迟时间线：横轴完成时刻、纵轴单请求延迟；红点为失败，阶梯模式画分档虚线与并发标签。
- 阶梯表：每档的完成 / 成功 / 成功率 / P50 / P95 / QPS / 主要错误。
- 失败原因：按 429 限流 / 5xx / 4xx / 上游业务错误 / 超时 / 连接失败 / 响应异常聚合，附首条样本。
- 结论阈值：成功率 ≥99% 稳定接住；≥95% 基本接住；≥80% 开始掉请求；<80% 接不住。若失败全是配置类错误（401、模型不存在），会先提示「先修配置」，不误判成并发顶不住。

### 停止与报告

- 停止：在飞请求立刻 abort，已完成的统计照常回传，结论标为「已停止」（不拿半程成功率评判上游）。
- 每轮自动落盘 `logs/concurrency/YYYY-MM-DD/<runId>.json`（含逐请求明细，**不含 API Key**），页面可另存 JSON。
- 成本量级：`请求数 × max_tokens` 就是最坏情况下的输出 token 消耗，页面按钮右侧会实时估算。

## 语言能力评估（`/eval.html`）

量化「像不像真人在聊天」，不只看单轮文笔。核心判断：**活人感不是一个分数，而是三层证据的合成** —— 可观测的行为痕迹（轮长节奏、语气词、助手腔）、与真人语料的分布对齐、人类盲判。没有真人基线时，分布型指标会退化为启发式区间，报告标 `no-baseline`，不假装有绝对值。

### 六个维度

| 维度 | 主要客观指标 | 说明 |
|---|---|---|
| 对话自然度 | 轮长分布 JSD、变异系数、语气词/百字、疑问句比例、助手腔命中率、列表化惩罚 | 有基线时按分布距离，无基线时按区间 |
| 上下文连贯性 | 事实针召回（人名/数字/约定）、指代针、跨轮自述矛盾 | 探针在对话结束后一次性回问 |
| 人设一致性 | 人设探针准确率、破角色率、年龄/城市/宠物等自述冲突 | 只检查低歧义槽位，开放描述交给裁判 |
| 情感贴合度 | 效价匹配率、唤醒度相关、共情率、过度说教率 | 词典法，只做相对比较 |
| 表达多样性 | Distinct-1/2、MTLD、开头模板 Top-1、句式熵 | **双侧指标**：偏离真人基线同样扣分 |
| 文笔质量 | 套话密度、具体词密度、句长熵 + 裁判 rubric | 创作场景权重上调 |

### 双渠道怎么合

1. **客观层**：零标注、全量跑，负责趋势与回归。最容易被刷，所以只作监控。
2. **裁判层**：rubric + 强制引用原文证据，不喂自动指标（避免自证）；多裁判逐维取中位数；按维度融合（连贯性更信裁判，自然度更信客观）。
3. **人工层**：盲评队列隐藏模型名与自动分，六维 1-5 + 整体 + 是否出戏/复读/说教/失忆。只用于**校准裁判**与终裁，不做全量打分。
4. **合成**：六维加权，任一维 < 40 直接封顶 59（短板降级）；总分带 bootstrap 置信区间，模型比较用配对 Wilcoxon + Cliff's delta。

人工与裁判的一致性看 Spearman ρ、二次加权 kappa、MAE 与偏差：**ρ ≥ 0.7 才建议用裁判分做发布判定**，0.5-0.7 只做诊断。

### 成对比较（A/B）

绝对分打平的时候，真正能区分模型的是「同一脚本下哪段更像真人」。结果页的「成对比较」做三件事：

- **位置交换**：同一对问两次（甲乙互换），两次都指向同一模型才算胜负；两次都选先出现的记平局并计入位置偏差率。
- **长度控制**：除原始胜率外，给长度匹配胜率与两参数逻辑回归的 LC 胜率（把长度差置零），并输出长度偏差系数 φ。参考 AlpacaEval 2.0，避免「越啰嗦越赢」。
- **Bradley-Terry / Elo**：平局按半胜，带拉普拉斯先验，样本少时不会拟合出 ±300 的假差距。

人工盲评页可切到「两两对比」：甲乙匿名、随机左右，只选「哪段更像真人 / 差不多」。人工 A/B 与裁判 A/B 的一致率单独统计，比绝对分校准更接近真实偏好。

### 人设维度补强

除了事实探针与破角色检测，还从 CharacterEval 借了两项便宜但高频的失败模式：

- **口头禅自然度**：从不出现 = 人设没立住，每句都挂 = 复读，按区间打分。
- **过度背设定**：单条回复堆 3 个以上人设事实即判「报户口」，扣分并打 `over-exposure` 标签。
- 前后半段的句长/语气词漂移只作诊断展示，不直接扣分（话题变化也会影响）。

### 测试流程

1. 配 2-4 个被测模型（可横向对比）+ 可选 1-3 个裁判（建议不同厂商）。
2. 导入真人基线：粘贴 20 行以上真人聊天发言，一行一句。基线决定「像不像人」的锚点。
3. 选人设（3 个可验证角色卡）与场景（日常 / 情绪 / 吐槽 / 角色扮演 / 计划 / 共创），默认每场景 2 段 × 10 轮。
4. 跑批：服务端逐段执行，每段结束落盘一次；可中止，已完成部分照常出报告。
5. 自动出六维雷达、逐段明细与 badcase（失忆/出戏/说教/复读/套话）。
6. 去「人工盲评」标 8 段左右，再回「校准」看裁判是否可信。
7. 每季度重标 100 条做元评估 —— 指标会腐化，模型进化后旧阈值会失效。

### 目录与接口

- 数据：`data/eval/runs/YYYY-MM-DD/<runId>.json`、`data/eval/human/<runId>.json`、`data/eval/pairwise/<runId>.json`、`data/eval/human-pairs/<runId>.json`、`data/eval/baseline.json`（已 gitignore）。
- 接口前缀 `/api/eval`：`options` / `baseline` / `run`（NDJSON）/ `stop` / `runs` / `run/:id` / `human/queue` / `human` / `human/pairs` / `human/pair` / `pairwise` / `calibration` / `export`。
- Key 只在请求里透传，落盘只保留尾 4 位；盲评队列接口不下发模型名。
- 方法调研与取舍见 `docs/eval-research.md`（CharacterEval / AlpacaEval / DeepEval G-Eval / InCharacter）。

### 注意

- **先看「能不能区分两个模型」，再谈绝对分**。没有基线时的绝对分只能自娱自乐。
- 样本量：每模型建议 ≥ 6 段对话；少于 3 对无法做配对检验，报告会标「样本不足」。
- 单轮评不出活人感：真正的退化（人设漂移、复读、忘前文）发生在第 8 轮之后，别把 `turns` 调到 6 以下做结论。
- 「LLM 改写」用户模拟会保留脚本中的人名/数字/约定，但仍是另一层噪声；跨模型比较默认用脚本模式。

## 语音合成测试（阿里云百炼 TTS）

语音合成页（`/tts.html`）把百炼 TTS 的可调参数全部放开，方便逐项试听对比。

### 支持的模型

百炼把 TTS 拆成几个模型家族，**端点与参数体系并不一致**，页面会按所选模型自动切换端点与参数集：

| 家族 | 模型 | 端点 | 参数丰富度 |
| --- | --- | --- | --- |
| **Qwen-Audio-TTS** | `qwen-audio-3.1-tts-plus`（旗舰音色 · 音质优先）、`qwen-audio-3.1-tts-flash`（低延迟）、`qwen-audio-3.0-tts-plus`、`qwen-audio-3.0-tts-flash` | `{base}/api/v1/services/audio/tts/SpeechSynthesizer` | 全参数 |
| **CosyVoice** | `cosyvoice-v3.5-plus/flash`、`cosyvoice-v3-plus/flash`、`cosyvoice-v2` | 同上 | 全参数 |
| **Qwen-TTS** | `qwen3-tts-flash` | `{base}/api/v1/services/aigc/multimodal-generation/generation` | 仅语种 |

> 接口地址只需填域名（如 `https://dashscope.aliyuncs.com`），路径按模型自动补全；
> 若使用百炼的**业务空间专属域名**（`<WorkspaceId>.cn-beijing.maas.aliyuncs.com`），可用性更好，同样只填域名即可。
> 填到 `/api/v1` 或填完整端点也能正确识别。

### 可调参数

Qwen-Audio-TTS / CosyVoice 家族支持以下全部参数（`input` 内）：

| 参数 | 说明 | 取值 / 默认 |
| --- | --- | --- |
| `text` | 待合成文本，支持 SSML 与 LaTeX；Qwen-Audio-TTS 3.x 可在文本内嵌情感 / 拟声标签 | 必填 |
| `voice` | 音色（与模型强绑定，不可跨模型混用） | 必填 |
| `format` | 音频编码格式 | `mp3`（默认）/ `wav` / `pcm` / `opus` |
| `sample_rate` | 采样率（Hz） | `22050`（默认）/ 8000 / 12000 / 16000 / 24000 / 44100 / 48000；opus 仅支持 8000/12000/16000/24000/48000 |
| `volume` | 音量 | `50`，范围 0–100 |
| `rate` | 语速 | `1.0`，范围 0.5–2.0 |
| `pitch` | 音调 | `1.0`，范围 0.5–2.0 |
| `bit_rate` | 码率（kbps），**仅 opus 生效** | `32`，范围 6–510 |
| `seed` | 随机种子，相同参数下可复现同一结果 | `0`，范围 0–65535 |
| `language_hints` | 目标语种提示，改善数字 / 符号 / 小语种读法（数组，仅取第一个） | zh / en / fr / de / ja / ko / ru / pt / th / id / vi / es / it / ms / fil / ar |
| `instruction` | 指令控制：用自然语言指定方言、情感、角色（≤100 字符） | 如「请用河南话表达。」 |
| `enable_ssml` | 开启 SSML 解析 | 默认关 |
| `word_timestamp_enabled` | 字级时间戳，**仅流式可用**，结果在 `words` 中返回 | 默认关 |
| `enable_aigc_tag` | 在音频中嵌入 AIGC 隐性标识（wav/mp3/opus 支持） | 默认关 |
| `aigc_propagator` | 标识中的 `ContentPropagator`（内容传播者），仅上一项为 true 时生效 | 默认阿里云 UID |
| `aigc_propagate_id` | 标识中的 `PropagateID`（传播行为唯一标识） | 默认本次 Request ID |
| `hot_fix` | 文本热修复：`pronunciation` 指定拼音纠正发音，`replace` 合成前替换文本 | JSON 对象 |

Qwen-TTS 家族只支持 `text` / `voice` / `language_type` 三项，页面会自动隐藏其余控件。

> **参数位置**：新版文档把上述参数放在请求体的 `input` 内（默认）。若对接的是旧版 SDK 习惯的
> `parameters` 位置，可在「高级选项 → 参数位置」切换，服务端会把 `text` / `voice` 留在 `input`、
> 其余字段搬进 `parameters`。

### 音色

音色库内置在 `public/tts-voices.js`，按「模型 → 分组」组织，页面切换模型时同步切换可选项：

| 模型 | 内置音色数 | 分组 |
| --- | --- | --- |
| `qwen-audio-3.1-tts-plus` | 4 | 旗舰音色（官方仅开放 4 个；按字符计费，适合精品内容 / 角色演绎） |
| `qwen-audio-3.1-tts-flash` | 68 | 精品中文（多语种/方言）、中文普通话、仅英文、角色/其他 |
| `qwen-audio-3.0-tts-plus` / `-flash` | 2 / 5 | 系统音色（另有 500+ 基础音色，需按 `qwen-audio-3.0-tts-{plus\|flash}-{后缀}` 手输） |
| `cosyvoice-v3-flash` | 43 | 标杆/社交陪伴、童声、方言、出海多语种、风格化 |
| `qwen3-tts-flash` | 48 | 中文普通话、中文方言 |

音色名支持搜索与分组筛选；**也可以直接在 voice 输入框手输**（用于声音复刻 / 声音设计音色，
或在 Excel 里查到的基础音色）。跨模型使用音色会被上游拒绝（`InvalidParameter`），页面已按模型隔离。

### 声音复刻（创建 / 拉取）

音色卡下方「**声音复刻 · 创建音色**」面板可以直接用一段参考音频创建专属音色，走百炼
`POST {base}/api/v1/services/audio/tts/customization`（`model=voice-enrollment`, `action=create_voice`）。

| 项目 | 说明 |
| --- | --- |
| 参考音频 | 3–60 秒干净人声；浏览器上传前自动转成 **24kHz 单声道 WAV**（解码失败则按原格式透传）；单文件 ≤20MB |
| `target_model` | 复刻音色与它强绑定，合成时必须用同一个模型；面板只列出 Qwen-Audio-TTS / CosyVoice（Qwen-TTS 不支持创建） |
| `prefix` | 1–10 位字母或数字，最终 voice_id 形如 `{target_model}-{prefix}-{唯一标识}` |
| 参考语种 | `language_hints` 只传一个，支持 zh/en/fr/de/ja/ko/ru/pt/th/id/vi/it/es/ms/fil/ar |
| 预处理 | `enable_preprocess`（降噪增强）与 `enable_volume_normalization`（音量归一）可选 |
| 创建结果 | 返回 `voice_id` 后自动刷新列表；状态为 `DEPLOYING` 时需等审核通过再合成 |

> **`qwen-audio-3.1-tts-plus` 的声音复刻**：官方 API 文档的 `target_model` 已包含它（创建示例即用 Plus），
> 但控制台「声音复刻」页面可能还没放出该模型。面板可以直接选 Plus 尝试；若上游返回不支持，
> 会提示并提供「改用 `qwen-audio-3.1-tts-flash` 创建」按钮。**复刻音色不能跨模型使用**，
> 用 flash 创建的音色无法在 Plus 合成时选用。

音色卡右上角「⟳ 拉取复刻音色」调用 `/api/tts/voices` 查询**本账号在百炼已复刻的音色**，
结果以「🎭 复刻 (N)」分组展示，点击 chip 直接填入 voice 参数；列表缓存在 localStorage，刷新不丢。
列表会按 `target_model`（缺失时按 voice_id 前缀反推）标记归属，**不属于当前模型的音色会置灰**，避免选错后合成失败。

| 状态徽标 | 上游状态 | 可否选用 |
| --- | --- | --- |
| 可用 | `OK`（审核通过） | 可点选 |
| 审核中 | `DEPLOYING`（审核/处理中） | 暂不可点选 |
| 未通过 | `UNDEPLOYED` | 不可点选 |

> MiniMax 不支持该查询接口，请到百炼控制台「声音管理」查看。

### 情感与拟声标签

`qwen-audio-3.1-tts-plus`、`qwen-audio-3.1-tts-flash`、`qwen-audio-3.0-tts-plus`、`qwen-audio-3.0-tts-flash` 支持在文本里直接写标签：

- **控制类**（作用于其后所有文本，直到下一个控制标签）：`[excited]` `[serious]` `[sad]` `[angry]` `[amazed]` `[curious]` `[crying]` `[whispers]` `[asmr]` `[mischievously]` `[very fast]` `[very slowly]` 等（官方共 24 个）
- **富语言类**（在当前位置插入拟声，不影响前后风格）：`[laughing]` `[giggles]` `[sighing]` `[gasp]` `[cough]` `[clears throat]` `[snorts]`

示例：`[excited]今天的天气真不错！[laughing]我们一起出去玩吧！`

### 指标说明

| 指标 | 含义 |
| --- | --- |
| **首包延迟 TTFA** | 从发出请求到收到第一个音频数据块的耗时 —— 实时语音场景的核心指标 |
| **总耗时** | 整段合成完成的时间 |
| **音频时长** | 由浏览器 Web Audio API 解码得到（精确值，不靠码率估算） |
| **实时率 RTF** | 总耗时 ÷ 音频时长。**< 1 表示合成比播放更快**（可边生成边播），越小越快 |
| **音频大小 / 计费字符** | 产物体积与本次计费字符数（来自 `usage.characters`） |

### 音频缓存

上游返回的是 **24 小时有效**的 OSS 直链。服务端会把音频字节下载到内存缓存（LRU，最多 80 条），
改用同源地址 `/api/tts/audio/:id` 提供给前端，好处是：

1. 历史记录里的音频不会因 24 小时过期而失效（但**服务重启后缓存清空**）
2. 前端可同源 fetch 音频字节，交给 Web Audio API 解码画波形、算精确时长
3. 不受 OSS 域名跨域策略影响

> 波形由解码后的 PCM 逐桶取峰值绘制，可点击波形或进度条定位播放位置。
> `pcm` 为裸流，浏览器无法解码（也无法直接播放），建议用 `mp3` / `wav` 试听。

## 链路联调（Pipeline Studio）

`/pipeline.html` 把实时语音拆成四段自己拼：**LLM 流式出字 → 流式分句 → TTS 逐句合成 → 浏览器 PCM 边收边播**。
阿里云 realtime 大模型虽然开箱即用，但分句、并发、起播缓冲都写在服务端，改不了；这一页就是把这些旋钮全部交出来。

### 怎么用

1. 左侧「API 资源池」填 LLM 与 TTS 两套配置并保存（可存多套随时切换）；也可以用「⇩ 导入渠道 / 导入配置」把测速页、聊天页、语音合成页现成的配置搬过来。
2. 中间写一句要问的话，调分句策略与 TTS 并发。
3. 点「▶ 跑一条链路」。右侧实时给出句子瀑布图与分段指标，下方是 LLM 全文、句级明细与历史对比。

两个省钱开关：

- **LLM 用内置稿（不花钱）**：不请求上游，用内置 300 字口播稿按 3 字/24ms 模拟出字，专门用来调分句。
- **只调分句（不合成）**：连 TTS 都不调用，只验证切分结果与首句节奏。

### 分句参数

| 参数 | 作用 | 默认 |
| --- | --- | --- |
| 首句最小 / 最大 | 首句的合并下限与硬切上限。**越小首音越快，但语气越碎** | 4 / 14 字 |
| 后续最小 / 最大 | 非首句的阈值 | 8 / 40 字 |
| 软分隔起点 | 达到该字数后，逗号 / 顿号 / 冒号也切（弱网、慢模型下把首句提前吐出来的关键） | 10 字 |
| 空闲 flush | 多久没有新字就把残留先送去合成 | 400 ms |
| 逗号也切 / 清理 Markdown / 保留 [情感标签] | 开关；标签保留时 `[excited]` 这类不会被当 Markdown 吃掉 | 开 / 开 / 开 |

分句器还会处理：代码块整段丢弃、URL 替换为「链接」、`3.14` 与 `1,000` 不误切、右引号跟随上一句、纯标点句不送 TTS、emoji 不切半。

### 合成与播放

- **并发 1/2/3**：后句可以先合成，但音频严格按句序下发（队头游标 + 后句缓冲），不会串音。
- **播放 lead**：WebAudio 起播前预留的缓冲（60/120/200/320ms）。越小首音越快，越容易欠载。
- **PCM 流式**（默认）：`format=pcm` 16bit LE 单声道，服务端把上游每片 base64 各自解码、按 2 字节对齐切成 100ms 一块推下来，前端逐块排播。
- **非 PCM 降级**：`mp3` / `wav` 与 Qwen-TTS 家族走「整句解码后排队播放」，能出声但首音延迟偏高，页面会提示。

### 指标

| 指标 | 含义 |
| --- | --- |
| LLM TTFT | 首个 token（含思考）到达耗时 |
| 首句切分 | 第一句被切出来的时刻 —— 分句策略的直接结果 |
| 服务端首块音频 | 服务端写出第一块音频的时刻（不含下行网络） |
| **端到端首音** | 浏览器真正开始出声的时刻 − 点击运行的时刻，含下行、SSE 解析与播放 lead —— 优化就看这一个 |
| 首句合成耗时 | 首句从切出到首块音频（= 首块音频 − 首句切分） |
| 句均 TTS TTFA | 每句「请求发出 → 首字节」的平均值 |
| 音频时长 / RTF | 产出音频总长；RTF = 音频时长 ÷ 总耗时，**>1 表示合成追得上播放** |
| 欠载次数 | 播放排播追不上当前时间的次数；>0 说明缓冲被打空，会听到卡顿 |

句子表里还有每句的切分时刻、TTFA、合成耗时、音频时长与字节数，失败句会标红并保留上游错误原文。

### 接口

`POST /api/pipeline/run`，请求体：

```json
{
  "llm": { "url": "https://dashscope.aliyuncs.com", "apiKey": "sk-xxx", "model": "qwen3-max",
           "system": "口语化，简短", "prompt": "介绍一下你自己", "maxTokens": 256,
           "temperature": 0.7, "thinking": { "enabled": false, "style": "auto" },
           "idleTimeoutSec": 20, "dryRun": false },
  "tts": { "kind": "aliyun", "url": "https://dashscope.aliyuncs.com", "apiKey": "sk-xxx",
           "family": "qwen-audio-tts", "model": "qwen-audio-3.1-tts-flash", "voice": "longanhuan_v3.1",
           "format": "pcm", "sampleRate": 24000, "rate": 1, "pitch": 1, "volume": 50,
           "instruction": "", "paramPlacement": "input", "timeoutSec": 30 },
  "split": { "firstMin": 4, "firstMax": 14, "minLen": 8, "maxLen": 40,
             "soft": true, "softMin": 10, "idleMs": 400,
             "stripMarkdown": true, "keepTags": true },
  "concurrency": 1,
  "skipTts": false,
  "maxTotalSec": 180
}
```

- `tts.kind`：`aliyun`（family 体系）或 `openai`（`/audio/speech`，PCM 固定 24000Hz）
- `llm.dryRun`：不请求上游，用内置稿模拟出字；`skipTts`：只跑 LLM + 分句
- 可选 `sessionId` / `turnIndex` / `source`：语音对话页多轮时带上，服务端据此把日志归到同一会话，`done` 事件回传 `logId`
- `llm.messages` 优先于 `llm.prompt`（多轮就是整段 messages，最多 80 条）

响应是一条 SSE，事件序列：

```
start → (llm_reasoning | llm_delta | sentence | tts_start | audio | tts_done | warn | error)*
      → llm_done → done → [DONE]
```

| 事件 | 关键字段 |
| --- | --- |
| `start` | `runId, endpoint{llm,tts}, body{llm,tts}`（Key 打码）、`effectiveSampleRate`、`warnings` |
| `sentence` | `seq, text, chars, reason(punct/soft/max/idle/end), atMs` |
| `audio` | `seq, chunk, bytes, durMs, data(base64)` |
| `tts_done` | `seq, ok, ttfaMs, synthMs, bytes, chunks, usage` |
| `done` | `metrics`：`llmTtftMs / firstSentenceMs / serverTtfaMs / firstAudioGapMs / ttsTtfaAvgMs / audioMs / rtf / sentences[] / partial` |

单句合成失败只跳过该句并继续（`error.fatal=false`），不会卡死整条链路；客户端断开时服务端会级联 abort 上游请求。

## 语音对话台（Voice Console）

`/voice.html` 把「说话」这一端也接进来：**浏览器录音 / 免提 VAD → 百炼 ASR → 多轮 LLM → 流式分句 → TTS → 边收边播**，
并且每一轮结束都把完整日志落到服务端，方便事后逐条审查。

### 怎么用

1. 左侧资源池分别填 **LLM / TTS / ASR** 三套配置（ASR 面板的「⇩ 复用 Key」可直接用同一个百炼账号的 Key）。
2. **免提**：点「🎧 开始免提」，直接说话，停一下自动识别发送；再说一句就是下一轮。句中出现停顿不会被抢话，AI 说话时开口可以打断。
3. **手动**：点麦克风开始，再点一下结束（最长 60 秒）；识别结果会填进输入框，可改。
4. 勾了「识别完自动发送」就直接跑一轮；也可以纯打字发送，用来对比文本与语音输入的差别。
5. 右侧看本轮指标、时序图与句级明细；下方「对话日志」可查看、回放、导出。

省钱三件套（都在「链路参数」里）：**LLM 用内置稿**（不请求上游）、**只跑文本（不合成）**、**存本轮回复音频**（关掉不落盘）。

### 录音与识别

- 浏览器用 WebAudio 采集，降采样成 **16kHz 单声道 16bit WAV** 后以裸字节上传（不走 base64，省 1/3 体积）。
- `getUserMedia` 需要安全上下文：`http://localhost` 可用；换成局域网 IP 时必须 https。
- ASR 走**录音文件识别**（回合制）：取上传凭证 → 上传临时 OSS → 提交异步任务 → 轮询 → 下载结果。
  「取凭证 / 上传 / 提交 / 轮询 / 下载」分段耗时都会记进日志，慢在哪一段一眼看得出。

### 免提对话（VAD / 防抢话）

点「🎧 开始免提」后麦克风常开，不用再按录音：VAD 自动判断你什么时候开口、什么时候说完，
说完自动走 ASR → LLM → TTS；句中的自然停顿不会急着把你打断。

```
麦克风(48k) ──降采样/20ms 帧──▶ /ws/vad ──▶ Python VAD 侧车
                                               ├─ Layer1 AGC + 软限幅
                                               ├─ Layer2 Silero 概率 AND 音量（动态底噪）
                                               ├─ Layer3 四态状态机 + 迟滞（开口 280ms / 闭口 650ms）
                                               └─ EoU 防抢话（说话时长 + 语义完整度）
                                                         │
         speech_started / paused / resumed / stopped ◀───┘
                       │
                       ├─ 闭口 → 整段 WAV → /api/asr/transcribe
                       └─ EoU 等待窗口内又开口 → 取消发送，并段后重新识别
```

**复用与修正**：管线移植自本地项目 `E:\MyProject\02mk\realtime-voice-agent`
（`audio_utils.py` / `vad_engine.py` / `eou_detector.py` / `asr_engine.py`），并按这里的运行环境改了四处：

1. 参考实现的 Silero 封装走 sherpa-onnx，且把二值结果硬编码成 0.8 概率；在 sherpa-onnx 1.13 上构造参数已经变了
   （`SileroVadModelConfig` 必须传 model 路径），实际一直没跑起来。这里改成 **onnxruntime + silero_vad.onnx**，
   拿到真正的逐帧概率，迟滞阈值（0.45 / 0.25）才真正生效。
2. 状态机的时间基准从墙上时钟改成**音频采样时钟**：推流有抖动、离线回放还能倍速，按采样点推进才能保证阈值含义稳定。
3. 动态底噪阈值加上限（`volume_threshold × 6`）：嘈杂环境里底噪估计会被抬高，不封顶会永远触发不了。
4. EoU 的等待时长扣掉 VAD 已经等过的闭口确认（650ms），否则短句会白等 1.2s。

**状态机**：`IDLE → SUSPECTED → SPEAKING → COOLDOWN → IDLE`。`SUSPECTED` 是「疑似开口」（等 280ms 确认），
`COOLDOWN` 是「疑似说完」（等 650ms 静默）；冷却期内又出声会回到 `SPEAKING`，不触发识别。
页面上的彩色胶囊和波形颜色就是这个状态。

**EoU（防抢话）**：闭口后先按说话时长给基础等待（短句 550 / 中句 900 / 长句 1400ms，扣掉 650ms 确认），
ASR 文本回来后再做一次语义完整度打分：

| 语义结尾 | 完整度 | 处理 |
| --- | --- | --- |
| 吗 / 呢 / 吧 / 好的 / 可以 … | ≥ 0.85 | 提前发（等待再减 200ms） |
| 普通陈述 | 0.55 | 按基础等待发 |
| 然后 / 就是 / 因为 / 我觉得 … | ≤ 0.30 | **再等 1.5s**，期间开口就并段重识别 |

并段时把上一段音频和新的一段拼起来重新跑 ASR（日志里 `vad.continued=true`，页面上标「并段」）。
代价是一句话被停顿切开时会多一次识别调用，换来的是不会把半句话丢给大模型。

**打断**：勾着「开口即打断当前播放」时，AI 说话期间 VAD 继续工作，但阈值抬高（概率 ≥0.65 且音量 ≥2.2 倍底噪）、
确认延长到 320ms；确认后立刻停播、abort 本轮 SSE，当前轮标记「被打断」，新的一段正常走识别。
不勾时改为 **AEC 门控**：AI 出声期间 VAD 直接静音，避免扬声器回声自我触发。

**参数**（页面「VAD / EoU 参数」里可调，存 localStorage）：

| 参数 | 默认 | 说明 |
| --- | --- | --- |
| 语音概率阈值 | 0.45 | Silero 概率；闭口阈值自动取 55%（迟滞） |
| 音量阈值（RMS） | 0.015 | 双信号 AND 的另一半；开 AGC 后主要由概率决定 |
| 开口确认 | 280ms | 太短会被咳嗽 / 键盘声触发 |
| 闭口确认 | 650ms | 太长每轮都慢；短句多可降到 400-500 |
| EoU 防抢话 | 开 | 关掉就纯按静音切句 |
| AGC / 动态底噪 | 开 | 远近场自适应；安静房间可关掉动态底噪 |

**运行依赖**：侧车是 Python 进程（`vad_service/`），依赖 `numpy` + `onnxruntime` + `websockets`，
模型 `vad_service/models/silero_vad.onnx`（Silero VAD v4，约 630KB，随仓库提供）。
`npm start` 时 Node 自动探测解释器（`VAD_PYTHON` → `CONDA_PREFIX` → `python` → `python3` → `py`，
逐个试 `import numpy, onnxruntime, websockets`），在 127.0.0.1:3221 拉起；页面只连 3210 的 `/ws/vad`，由 Node 原样转发。

```bash
python -m pip install -r vad_service/requirements.txt   # 装依赖
npm run vad                                            # 单独调试侧车
python -m vad_service.selftest 你的录音.wav             # 离线看分段 / 事件 / EoU 决策
```

依赖缺失或启动失败不影响其它功能：页面会显示原因，手写与手动录音仍可用。

**实测**（Chrome 假麦克风回放真实录音 + mock 百炼）：一句话 3.2s 语音 → 开口/闭口各一次，ASR 740ms，
EoU 250ms，端到端首音 316ms；AI 说话中再次开口 → 第 1 轮标记「被打断」、播放立即停止、第 2 轮正常完成；
句中停顿 1.4s 后继续 → 取消待发送并并段，1 轮完成、`continued=true`、2 次 ASR。

### 模型选型

| 模型 | 语种提示上限 | 上下文锚定 | 即时热词 | 说话人分离 | 说明 |
| --- | --- | --- | --- | --- | --- |
| `qwen-audio-3.1-asr-flash-filetrans` | 4（19 语种） | ✅ | ✅ | ✅ | 旗舰，额外支持 `keep_dialect` |
| `qwen-audio-3.0-asr-flash-filetrans` | 4 | ✅ | ✅ | ✅ | 无 `keep_dialect` |
| `fun-asr` / `fun-asr-mtl` | 1 | ✅ | ❌ | ✅ | 多语言灵活度高 |
| `qwen3-asr-flash-filetrans` | 1 | ❌ | ❌ | ❌ | `language` 单值；`enable_words` 才有词级时间戳 |
| `paraformer-v2` | 1 | ❌ | ✅ | ✅ | 最便宜（约为新一代 1/3） |
| `paraformer-8k-v2` | 1 | ❌ | ✅ | ✅ | 只吃 8kHz 音频 |
| `paraformer-mtl-v1` | 1 | ❌ | ✅ | ✅ | 多语种老一代 |

页面从 `/api/asr/models` 取这张能力表，按模型自动裁剪参数；不支持的项会跳过并**在页面上给出告警**，不会静默丢参数。

### 语种锚定（重要）

`language_hints` 只是「候选」，不是强制约束 —— 日语 / 韩语短音频极容易被识别成中文。
真正能定住语种的是 `input.context`：

```json
"input": {
  "file_urls": ["oss://..."],
  "context": [{"role": "user", "content": [{"type": "input_text",
    "text": "这是一段日语语音，说话者全程使用日语。请按日语转写，不要翻译成其他语言。"}]}]
}
```

页面默认勾选「语种锚定」，只在**实际只发一个语种**时注入（多语种是候选，说「全程日语」反而误导）；
中文另写了一套（不会说「不要输出中文」）。模型不支持 context 时会明确提示「已跳过」。

### 多轮对话

- 「带多少轮历史」= 发多少条消息（1 轮 = user + assistant 两条），设 0 则每轮独立。
- 历史就是完整的 `messages` 数组，服务端原样下发；空消息会被丢掉，最多 80 条。
- 刷新页面会恢复上次会话的对话区与上下文（存 localStorage）；「＋ 新会话」只清空上下文，**服务端日志不删**。
- 「开口即打断」：开始录音会停掉上一轮的播放，可关。

### 每轮日志（服务端落盘）

```
logs/
├── 2026-10-22/
│   ├── asr-mvj1hmxq-6e316e.json     # 一次识别
│   └── b3400886f04b.json            # 一轮对话（LLM + TTS）
└── audio/
    ├── asr-mvj1hmxq-6e316e.in.wav   # 用户录音
    └── b3400886f04b.out.wav         # 助手回复（PCM 拼成 WAV，可直接播）
```

`turn` 日志的字段：

| 字段 | 内容 |
| --- | --- |
| `config` | LLM / TTS / 分句 / 并发 / 实际下发的思考字段 / 完整 messages |
| `request` | 本次真正发出的 LLM 与 TTS 请求体（Key 打码） |
| `user` / `assistant` | 用户输入（`source: asr \| typed`）、助手回复、思考过程 |
| `metrics` | LLM TTFT、首句切分、服务端首块音频、句均 TTFA、音频时长、RTF、tokens、总耗时 |
| `sentences` | 句级明细（切分时刻 / TTFA / 合成耗时 / 时长 / 字节 / 成败） |
| `trace` | SSE 事件时间线（音频只记字节数与时长，不存 base64） |
| `browser` | 浏览器侧补写的端到端首音、欠载次数、PCM 采样率 |
| `asr` | 本轮对应的识别结果、任务 ID、分段耗时（前端补写） |
| `vad` | 免提才有：语音 / 静音时长、语音段长、是否并段、EoU 判定与等待、ASR 耗时 |
| `errors` / `warnings` | 失败原因与告警 |

- 日志页可按「整轮对话 / 仅识别」「全部会话 / 本会话」过滤；点「查看」能听录音与回复、看句级明细、展开原始 JSON。
- 「⬇ 导出本会话」把该会话所有轮次按时间顺序导出成一份 Markdown，直接贴进复盘文档。
- 只保留最近 **400 份**，超出按时间删最旧的；「清空」连同音频一起删（不可恢复）。
- **识别失败也留档**：参数被拒、结果为空、轮询超时，都能在日志里看到当时的参数与上游原文。

## 渠道监控（`/monitor.html` + `/wall.html`）

测速解决「这条渠道现在快不快」，监控解决「它今天是不是一直可用」。两套数据打通后，测好的渠道可以直接变成监控目标。

**与测速页互通**

- 测速页渠道条下方多了「渠道监控」一行：`全部上监控`、`从监控导入…`、`保存时自动上监控`（默认开）。保存渠道即同步，同步过的气泡右上角有绿点。「从监控导入…」同样走选择器，可只挑其中几个模型。
- 同一个上游按「**归一化地址 + Key**」判定：`https://x`、`https://x/v1`、`https://x/v1/chat/completions`、百炼的 `compatible-mode/v1` 都会收敛成同一个渠道；Key 不同视为两条独立渠道（配额来源不同）。重复同步完全幂等，不会堆出副本。
- 反向：管理台每个渠道有「导到测速…」，顶部也有「导到测速…」，都会先弹出**选择器**：按渠道分组、逐模型勾选，支持全选 / 反选 / 清空 / 搜索，已导入过的标灰并显示「已在测速页」，确认后只写入勾选的条目，把渠道 + 模型写回浏览器的 `llm-channels-v1`，回到测速页就能直接测。
- **批量操作**：渠道列表每张卡片左侧有勾选框，工具栏可全选 / 反选 / 清空；勾选后出现批量条，支持批量启用、批量停用、批量导到测速、批量删除（删除前二次确认）。
- **从本机导入**（管理台表单旁的按钮）：同样是选择器，只导入勾选的渠道 / 模型；**建出来的渠道默认停用**，导入后会自动勾选这些新渠道，点「批量启用」才开始探测 —— 不会一点导入就同时打上游。测速页的「保存时自动上监控」仍走 `/sync`，默认启用。
- 导出会带上 **明文 Key** 写入本机 localStorage（与测速页原先「Key 只存本地」的约定一致）。管理台设了 `MONITOR_TOKEN` 时，在 `/monitor.html?token=xxx` 打开一次即可，令牌会被记住，测速页复用。

**探测分级**

| 层级 | 做什么 | 说明 |
| --- | --- | --- |
| L1 | 连通性 | 每轮都跑，只用于区分「网络不通 / Key 无效」 |
| L2 | `/models` | 模型清单是否可读 |
| L3 | 最小真实生成 | **可用率只按 L3 统计**；L1/L2 成功不能把 degraded 抬回 up |
| L4 | 工具调用 | 可选，检查是否静默剥掉 `tools` |

**大屏与部署**

- `/wall.html` 是 SSE 实时大屏；Nginx 必须给它 `proxy_buffering off`，否则像卡死。`?kiosk=1` 进入投屏模式（隐藏入口），按 **Esc** 或点「退出大屏」退出。
- 数据在 `data/monitor/monitor.db`（Key 用 AES-256-GCM 加密，密钥取 `MONITOR_SECRET` 或 `data/monitor/.secret`），可用 `MONITOR_DATA_DIR` 换目录。
- 默认禁止探测私网 / 本机地址；要监控本机 new-api，在设置里打开「允许私网」或设 `MONITOR_ALLOW_PRIVATE=1`。
- Docker：`Dockerfile` + `docker-compose.yml` + `deploy/nginx.conf.example`。容器里没有 Python，VAD / 语音功能不可用，监控与测速不受影响。

## 接口说明

| 接口 | 方法 | 说明 |
| --- | --- | --- |
| `/api/test` | POST | 单次速度测试，返回 TTFT、总耗时、tokens/s 等指标 |
| `/api/test`（`live: true`） | POST | **流式模式**：返回 SSE（透传上游增量，可实时预览），结束时追加 `data: {"__metrics__": {...}}` 事件（含 `appliedThinking`） |
| `/api/test-multi` | POST | 连续测试 N 次（默认 3 次，最多 10 次），返回所有结果 |
| `/api/tool-probes` | GET | 工具调用探测项清单：`{ probes: [{ id, label, format, desc, advanced, defaultOn }] }`，前端据此渲染多选 |
| `/api/tool-test` | POST | 工具调用能力探测：默认返回 **NDJSON 流**（`start` / `probe` / `summary` 三种事件逐项落地），传 `stream: false` 则一次性返回 JSON；请求体 `{ url, apiKey, model, probes, timeoutSec, maxTokens, thinking }` |
| `/api/concurrency` | POST | 并发压测：请求体 `{ url, apiKey, model, mode: 'steady'\|'ramp', concurrency, total, startConcurrency, maxConcurrency, perStage, prompt, maxTokens, temperature, stream, timeoutSec, thinking, uniquePrompt }`；返回 **NDJSON**：`start`（计划）→ `request`×N（单请求结果）→ `stage`×档位（每档汇总）→ `summary`（总汇总 + 结论 + 报告路径） |
| `/api/concurrency/stop` | POST | 中止一轮压测（`{ runId }`）：在飞请求立刻 abort，已完成的结果照常汇总；没有该轮次时返回 404 |
| `/api/speed-history` | GET | 测速历史列表：`{ ok, records, total, max }`，按时间倒序，最多 1000 条 |
| `/api/speed-history` | DELETE | 清空全部测速历史（服务端为原子落盘失败会回滚并返回 500） |
| `/api/speed-history/import` | POST | 迁移旧版 `localStorage` 记录（`{ records: [...] }`，自动去重、清洗并截断到 1000 条） |
| `/api/chat` | POST | 聊天流式代理，将 SSE 流透传到浏览器，并在流结束时追加 `data: {"__metrics__": {...}}` 事件回传本轮速度指标 |
| `/api/tts` | POST | 语音合成代理：按模型家族路由到百炼对应端点，下载/拼接音频后缓存到内存，返回同源播放地址与指标 |
| `/api/tts/audio/:id` | GET | 读取缓存中的合成音频（同源，供播放、下载与波形解码） |
| `/api/tts/voices` | POST | 查询账号下已复刻的音色列表（百炼「声音复刻」customization 接口；Qwen-Audio-TTS/CosyVoice 走 `list_voice`，Qwen-TTS 走 `list`，MiniMax 不支持） |
| `/api/tts/clone` | POST | 创建复刻音色：请求体为参考音频裸字节（`audio/*`），Query 传 `base` / `targetModel` / `prefix` / `language` / `maxLen` / `preprocess` / `normalize`，`X-API-Key` 鉴权；服务端拼成 Base64 Data URI 调用 `create_voice` |
| `/api/pipeline/run` | POST | 链路联调：服务端完成 LLM 流式 → 分句 → TTS，用**一条 SSE** 回传文本增量、句子、音频块与分段指标（见下节）。额外可传 `sessionId` / `turnIndex` / `source`，`done` 事件会回传 `logId` |
| `/api/asr/models` | GET | ASR 模型能力注册表（模型 / 语种上限 / 是否支持 context、热词、分离、方言），前端据此渲染参数 |
| `/api/asr/transcribe` | POST | 录音文件识别：请求体是**裸音频字节**（`Content-Type: audio/wav`），配置走 query（`base` / `model` / `langs` / `anchor` / `context` / `hotWords` / `diarization` / `keepDialect` / `timeoutSec` / `storeAudio`），Key 走 `X-API-Key` 头；返回文本、句级时间戳、分段耗时与 `logId` |
| `/api/logs` | GET | 日志列表（`kind=turn\|asr\|all`、`sessionId`、`limit`），只返回摘要 |
| `/api/logs/:id` | GET | 单份日志完整 JSON（额外带 `audio` 文件大小） |
| `/api/logs/:id/append` | POST | 前端补写浏览器侧指标（`browser`）、本轮 `asr` 结果与免提的 `vad`（语音时长 / EoU 决策 / 并段） |
| `/api/logs/:id/audio` | POST / GET | POST 上传本轮回复 PCM（服务端补 WAV 头），GET 读取（支持 Range，可直接 `<audio>` 播放） |
| `/api/logs/:id` | DELETE | 删除单份日志（含音频）；`DELETE /api/logs` 清空全部 |
| `/api/vad/status` | GET | VAD 侧车状态（是否运行 / 解释器 / backend / 模型 / 最近日志），页面启动时自动调用 |
| `/api/vad/start` | POST | 拉起侧车（幂等，`?restart=1` 强制重启）；已就绪时直接返回 |
| `/api/vad/stop` | POST | 停止侧车（调试 / 清理用） |
| `/ws/vad` | WebSocket | 浏览器 ↔ 侧车的原样代理：二进制帧是 16kHz PCM16，文本帧是 VAD 事件 / 配置 / EoU 请求 |

### 渠道监控接口

前缀 `/api/monitor`；设了 `MONITOR_TOKEN` 时需 `Authorization: Bearer <token>` 或 `?token=`。

| 接口 | 方法 | 说明 |
| --- | --- | --- |
| `/channels` | GET / POST | 渠道列表（Key 只回掩码）/ 新建渠道（可带 models） |
| `/channels/:id` | PATCH / DELETE | 改渠道 / 删渠道及其模型、历史与事件 |
| `/channels/:id/targets` | POST | 追加模型目标（同渠道同模型唯一） |
| `/targets/:id` | PATCH / DELETE | 启停 / 删除单个模型目标 |
| `/targets/:id/probe` | POST | 手动探测，`level` 取 `l1`/`l2`/`l3`/`l4`/`all` |
| `/probe-temp` | POST | 未保存渠道的临时连通测试（加渠道前先验证） |
| `/sync` | POST | 测速页批量上监控：按「归一化地址 + Key」幂等合并，逐条返回 created / duplicate / blocked |
| `/import` | POST | 本机渠道导入：语义同 `sync`，但**新建渠道默认停用**（`enabled:false`），返回 `createdChannelIds` |
| `/export` | GET | 全量导出（**含明文 Key**），供测速页「从监控导入」 |
| `/channels/:id/export` | GET | 单渠道导出（含明文 Key；管理台的「导到测速…」统一走 `/export` 后前端筛选） |
| `/overview` | GET | 大屏快照：KPI / 卡片 / 24h 序列 / 未恢复事件 |
| `/incidents` | GET | 事件时间线，`open=1` 只看未恢复 |
| `/incidents/:id/ack` | POST | 确认事件 |
| `/settings` | GET / PUT | 全局设置（失败阈值 / 恢复次数 / 慢阈值 / 保留天数 / 私网开关） |
| `/notify-targets` | GET / POST | 通知出口；`/notify-targets/:id/test` 发测试消息 |
| `/stream` | GET | SSE：`overview` / `probe` / `state` / `incident` / `heartbeat` |

### 语音合成接口

`/api/tts` 请求体：

```json
{
  "url": "https://dashscope.aliyuncs.com",
  "apiKey": "sk-xxx",
  "family": "qwen-audio-tts",
  "model": "qwen-audio-3.1-tts-flash",
  "input": {
    "text": "你好，这是一段测试文本。",
    "voice": "longanhuan_v3.1",
    "format": "wav",
    "sample_rate": 24000,
    "volume": 50,
    "rate": 1,
    "pitch": 1,
    "instruction": "用温柔的语气，语速稍慢"
  },
  "stream": true,
  "live": true,
  "paramPlacement": "input",
  "timeoutSec": 120
}
```

- `family` 决定端点路径：`qwen-audio-tts` / `cosyvoice` → `services/audio/tts/SpeechSynthesizer`；`qwen-tts` → `services/aigc/multimodal-generation/generation`
- `stream`：让上游以 SSE 逐块返回（这样才能测出**首包延迟**）
- `live`：本服务以 SSE 向浏览器推送 `progress` 事件；`false` 时等合成完一次性返回 JSON
- 返回（`live: false`）：`{ type: "done", audioUrl, remoteUrl, metrics }`
- 返回（`live: true`）：SSE，事件序列 `start` → `progress`* → `done`（或 `error`），以 `data: [DONE]` 收尾

`metrics` 字段：

| 字段 | 说明 |
| --- | --- |
| `ttfaMs` | 首包延迟：第一个音频数据块到达耗时 |
| `totalMs` | 总耗时 |
| `chunks` / `sentences` | 音频分片数与句子数 |
| `bytes` | 音频字节数 |
| `chars` / `usage` | 计费字符数与上游完整 usage |
| `requestId` / `endpoint` | 上游请求 ID 与实际使用的端点（便于排查） |
| `format` / `sampleRate` | 实际下发的音频格式与采样率 |
| `streamed` | 上游是否真的走了 SSE |
| `words` | 字级时间戳（开启 `word_timestamp_enabled` 时返回，最多 300 字） |

> `/api/test` 不传 `live` 时保持旧行为：等整包结束后一次性返回 JSON。新版测速页会优先走 live 模式；
> 如果连到的是**未升级的旧版服务端**，会自动回退为一次性 JSON 模式（功能可用，只是没有实时流）。改完 `server.js` 需重启服务才生效。

### 测速历史

- 只有**成功**完成的 `/api/test` 才会记录；失败、超时、客户端中止、`/api/chat` 都不会写入。
- 记录保存在服务端 `logs/speed-history.json`，按时间倒序，最多 1000 条；临时文件 + `rename` 原子写入，重启后保留。
- 测速页会把匹配到的本地渠道随请求传入：`channelId`、`channelName`（未命中时为 URL 自动生成的显示名）。服务端生成的记录挂在 `metrics.historyRecord` 上，随 SSE `__metrics__` 或非流式 JSON 返回。
- `url` / `endpoint` 落盘前会去掉 query 与 hash；记录中不保存 API Key、Prompt、模型回复或思考正文。
- 旧版 `localStorage` 记录（`llm-speed-history-v1`）会在页面打开时自动导入服务端，去重后删除旧键；迁移标记为 `llm-speed-history-migrated-v1`。
- 历史存储单元测试：`npm test`（`tests/speed-history.test.mjs`）。

### 聊天页指标说明

`__metrics__` 事件字段：

| 字段 | 说明 |
| --- | --- |
| `ttft` | 首token 延迟（思考模型含思考阶段） |
| `answerTtft` | 首个**正文**字符延迟 —— 思考模型下这才是用户体感的首字延迟 |
| `thinkingTtft` | 思考阶段耗时（首个 reasoning token 到达时间） |
| `tokensPerSecond` | 输出速度 = 输出 token ÷（总耗时 − 首字延迟） |
| `outputTokens` / `reasoningTokens` / `inputTokens` | Token 用量（上游未给 usage 时 `estimated: true`） |
| `cacheReported` | 上游是否返回了 Prompt Cache 字段；`false` 表示无法判断是否命中 |
| `cachedTokens` / `cacheMissTokens` / `cacheWriteTokens` | 命中 / 未命中 / 写入缓存的 token 数 |
| `cacheHitRate` | 缓存命中率 = `cachedTokens ÷ (cachedTokens + cacheMissTokens + cacheWriteTokens)` |
| `prefixTokens` / `cacheMinPrefixTokens` | 按字符估算的稳定前缀长度与常见缓存阈值（1024） |
| `cacheRouting` | 本次下发的缓存路由信息：`applied` / `key` / `provider` |
| `interChunkAvg` / `interChunkMax` | 相邻增量块间隔的均值与峰值，反映流式均匀度与抖动 |
| `chunkCount` | 本次内容增量块数量 |
| `tokensPerSecond` | 输出速度。可信时是实测值；不可信时退化为保守下限（`tpsBasis: 'floor'`），前端显示成 `≥N` |
| `tokensPerSecondRaw` | 不做可信度修正的原始计算值，排查用 |
| `tpsReliable` / `tpsBasis` / `tpsReason` | 速度是否可信、展示口径（`measured` / `floor`）、不可信原因 |
| `tpsNote` | 口径调整说明（例如思考内容未下发，已改按正文 tokens 计算） |
| `deliveryMode` / `streamWindow` / `contentChunks` | 投递形态（`stream` / `burst` / `single` / `none`）、首末 token 到达窗口、内容块数 |
| `reasoningHidden` | `usage` 计了思考 tokens，但上游一个字都没下发 `reasoning_content` |

### 速度虚高与可信度判定

第三方中转站最常见的三种「假高分」，判别逻辑集中在 `speed-metrics.js`：

| 现象 | 成因 | 判定依据 | 处理 |
| --- | --- | --- | --- |
| 动辄 1000+ t/s | 网关缓冲后整段下发，`ttft ≈ totalTime`，分母趋近 0 | 内容块数 ≤ 1，或首末 token 窗口 < 150ms | `deliveryMode: single/burst`，速度退化为 `tokens ÷ 总耗时` 的保守下限 |
| 思考模型虚高数倍 | `usage` 计了 `reasoning_tokens`，但中转站吞掉 `reasoning_content`，分母只覆盖正文那段时间 | `reasoningTokens > 0` 且 `reasoningChars === 0` | 分子退回正文 tokens（`tpsScope: content`），并给出提示 |
| 仍是异常高值 | 上游攒批后快刷、或时间戳被改写 | 计算值 > `MAX_PLAUSIBLE_TPS`（默认 **500**，可用环境变量 `MAX_PLAUSIBLE_TPS` 放宽） | 标为不可信，展示实测值但不参与排名与均值 |

判定为不可信时，速度卡片显示 `≥N` —— 含义是「真实生成速度至少这么快」（生成 N 个 token 不可能比整段请求更短），
并挂一条说明 chip；历史记录、多次测试均值、渠道均值、🏆 最快都只采纳可信值。
`/api/health` 返回 `maxPlausibleTps` 与 `tps-reliability` feature，可据此确认服务端已是新版本。

### Prompt 缓存（命中率优化）

服务端与两个页面都已接入 Prompt Cache 观测与路由：

- `/api/chat` 会自动带 `stream_options: { include_usage: true }`，并解析各家的缓存字段：DeepSeek 的 `prompt_cache_hit_tokens` / `prompt_cache_miss_tokens`、OpenAI 的 `prompt_tokens_details.cached_tokens`、Anthropic 的 `cache_read_input_tokens` / `cache_creation_input_tokens`。
- 聊天页会为每个会话生成并持久化 `conversationId`，随请求下发；新建聊天会重置。测速页使用持久化的 `sessionId`，连续测试 / 多次测试共享同一标识。
- 服务端把稳定标识转成渠道认识的字段：DeepSeek 直连用 `user_id`；OpenAI 直连用 `prompt_cache_key`；中转站额外带 `user`（new-api 的渠道亲和性会用它把同一会话固定到同一上游渠道）。
- `/api/test-multi` 未显式传 `sessionId` 时会自动生成一个批次级 `sessionId`，保证同一批测试走同一渠道并复用前缀缓存。

命中的前提是**稳定且足够长的前缀**：DeepSeek / OpenAI 的自动缓存通常需要约 **1024 tokens** 的共享前缀（DeepSeek 当前文档不再承诺固定的 64-token 规则，但过短的前缀不会落盘；实践上 1024 tokens 以上命中更稳定）。聊天场景中 system prompt + 历史消息是天然稳定的前缀；如果每轮只有几十 tokens，上游不会建立缓存，命中率必然为 0。页面会显示「前缀约 N tok」并在低于阈值时给出提示。

`cacheReported: false` 时，页面显示「上游未上报缓存字段」——这通常意味着中转站没有透传 usage 中的缓存字段，而不是一定没命中。可换直连渠道或在中转站后台确认 usage 透传设置。

不同厂商的缓存策略不同：DeepSeek / OpenAI 是自动前缀缓存，通常需要约 1024 tokens 的稳定前缀；Qwen/百炼的显式缓存还需要 `cache_control` 且前缀 ≥1024 tokens；Anthropic 原生 Messages API 必须在 `system` / `messages` 中显式写入 `cache_control` 才会缓存。本工具会解析这些厂商的 usage 缓存字段，但不会自动注入 `cache_control`（聊天接口走 OpenAI 兼容格式，原生 Anthropic 请求需自行改造）。

接口均为 OpenAI 兼容协议，请求体示例：

```json
{
  "url": "https://api.openai.com/v1/chat/completions",
  "apiKey": "sk-xxx",
  "model": "gpt-4o",
  "prompt": "请介绍一下量子计算",
  "maxTokens": 512,
  "temperature": 0.7,
  "thinking": { "enabled": true, "style": "auto", "effort": "high", "budget": "" },
  "sessionId": "st-xxxxxxxx"
}
```

`thinking` 为可选项，不传则不下发任何思考参数。服务端按 `style` / `effort` / `budget` 展开成对应渠道认识的字段后合并进请求体（逻辑见 server.js 的 `buildThinkingParams`）。

`sessionId` 为可选项，用于让同一系列的测速请求命中渠道亲和性与前缀缓存；测速页会自动生成并持久化。聊天接口对应字段为 `conversationId`，由聊天页为每个会话生成并持久化。

`/api/test` 的返回中额外包含：

| 字段 | 说明 |
| --- | --- |
| `reasoningTokens` | 思考 token 数（上游给 `completion_tokens_details.reasoning_tokens` 时取真实值，否则按思考内容长度估算） |
| `appliedThinking` | 本次实际下发的思考参数，用于确认渠道是否支持 |
| `reasoningContent` | 思考内容（最多 4000 字） |

## 项目结构

```
01llmtext/
├── server.js          # Express 服务端：测速 / 聊天 / 语音合成 / 链路联调 / 语音对话 + VAD 侧车托管
├── speed-metrics.js   # 流式指标采集 + 速度可信度判定（整段返回 / 思考被吞 / 超常识上限）
├── speed-history.js   # 测速历史存储：清洗、去重、1000 条上限、原子写入
├── cache-usage.js     # Prompt Cache：usage 字段归一化 / 前缀估算 / 渠道路由标识
├── llm-endpoint.js    # 端点补全 + 思考参数构造（Node 侧唯一实现，前端 shared.js 仍需同步）
├── tool-probe.js      # 工具调用探测：11 项探测定义 / SSE 分片拼接 / 三态判定 / 能力汇总
├── concurrency-test.js # 并发压测：计划生成 / worker pool / 延迟与状态统计 / 错误分类 / 结论判定
├── monitor/           # 渠道监控子系统（node:sqlite，零原生依赖）
│   ├── index.js       # 装配 store / scheduler / alerter / router；初始化失败只降级监控
│   ├── store.js       # 渠道 / 目标 / 探测明细 / 分钟聚合 / 事件；渠道地址归一化
│   ├── scheduler.js   # 逐秒调度、分级探测、状态机与事件广播
│   ├── probe.js       # L1-L4 探测实现与错误分类
│   ├── score.js       # 健康分、可用率、百分位
│   ├── alerts.js      # 企微 / 飞书 / 钉钉 / Bark / 通用 Webhook
│   ├── api.js         # /api/monitor 路由：渠道 CRUD / 同步导入导出 / SSE
│   ├── hub.js         # SSE 客户端管理
│   ├── crypto.js      # 渠道 Key 的 AES-256-GCM
│   └── config.js      # 数据目录 / 主密钥 / 并发上限 / 鉴权 token
├── verify/            # 模型验真
│   ├── index.js       # 编排器：档位、基线对齐、诱饵、NDJSON 事件、报告落盘
│   ├── lmfpd.js       # 指纹库懒加载 / 本地缓存 / 失败降级 / 定时热更新
│   ├── baseline.js    # 官方直连基线：存取、按模型/host 自动匹配
│   ├── upstream.js    # 验真请求层：JSON + SSE 累积，复用端点补全
│   ├── score.js       # 证据融合 → 六档结论 + 基线对比 + 建议
│   ├── stats.js       # 多轮指纹汇总 / Wilson 区间 / 二项检验 / 混流判定
│   ├── store.js       # logs/verify 报告持久化与索引
│   ├── report.js      # 单文件 HTML 报告渲染（模型对照 / 维度 / 逐题 / 可打印）
│   ├── probes/        # protocol（协议）/ fingerprint（指纹）/ capability（能力）/ context（上下文窗口）
│   └── datasets/      # 参数化题库：数学 / 指令 / 代码（基础题）+ 糖果题 / 鹈鹕动画（默认关，勾选才跑）
├── tests/
│   ├── cache-usage.test.mjs    # 缓存字段解析与路由单元测试
│   ├── chat-cache.test.mjs     # /api/chat 缓存指标端到端测试
│   ├── speed-metrics.test.mjs  # 速度可信度判定（正常流式 / 整段返回 / 思考被吞 / 超上限）
│   ├── speed-history.test.mjs  # 历史存储单元测试（node --test）
│   ├── tool-probe.test.mjs     # 工具探测：分片拼接 / 判定 / mock 上游端到端
│   ├── verify-datasets.test.mjs # 题库可复现 / 数学与 JSON 判分 / vm 跑代码断言
│   ├── verify-score.test.mjs   # 六档结论融合与边界（混流优先、指纹缺失不误判降级、基线对比）
│   ├── verify-stats.test.mjs   # Wilson 区间 / 二项检验 / 多轮混流统计
│   ├── verify-baseline.test.mjs # 基线存取、模型/host 匹配、路径穿越防护
│   ├── verify-context.test.mjs  # 长文本构造与 needle 位置
│   ├── verify-upstream.test.mjs # mock 上游：SSE 累积 / JSON / 400 / 超时
│   ├── llm-endpoint.test.mjs    # 端点补全 / 思考参数 / 模型版本演进（glm-6、kimi-k4、gpt-7）
│   ├── verify-report.test.mjs   # 报告渲染：区块完整 / 转义 / 模型名归一化 / 旧报告容错
│   ├── verify-fingerprint.test.mjs # 指纹截断重试 / 有效样本归因（真实截断场景复现）
│   ├── verify-reasoning.test.mjs   # 糖果题答案穷举对拍 / 鹈鹕题面与人工审核标记
│   ├── concurrency-test.test.mjs   # 并发压测：计划 / 统计 / 结论 / 真实并发度 / 超时中止 / 接口 NDJSON
│   ├── monitor-sync.test.mjs   # 渠道同步：地址归一化 / 幂等合并 / 空 Key 补齐
│   └── test-multi.test.mjs     # /api/test-multi 接口回归测试
├── package.json
├── vad_service/       # 免提 VAD 侧车（Python，移植自 realtime-voice-agent）
│   ├── sidecar.py     # WebSocket 服务：收 PCM → 事件（含 /health）
│   ├── vad_engine.py  # Layer2+3：双信号 AND + 动态底噪 + 四态状态机
│   ├── silero.py      # Silero VAD（onnxruntime，真实逐帧概率）
│   ├── audio.py       # Layer1：AGC + 软限幅
│   ├── eou.py         # EoU：动态等待 + 语义完整度 + 语气词过滤
│   ├── selftest.py    # 离线自检：喂一个 wav，打印分段与决策
│   └── models/silero_vad.onnx
└── public/
    ├── index.html     # 测速页面（实时流式测速 + 两行表单 + 一屏布局）
    ├── chat.html      # 聊天页面（每轮指标挂在回复下方可折叠，顶部为会话平均）
    ├── tts.html       # 语音合成页面（全参数调试 + 波形播放器 + 指标 + 复刻音色拉取）
    ├── pipeline.html  # 链路联调页面（LLM → 流式分句 → TTS → PCM 播放 + 句级时序）
    ├── voice.html     # 语音对话页面（免提 VAD + 录音 + ASR + 多轮对话 + 日志审查）
    ├── tools.html     # 工具调用页（探测矩阵 + 能力矩阵 + 批量跑 + 导出报告）
    ├── verify.html    # 模型验真页（档位 + 证据时间线 + 候选条形图 + 历史）
    ├── verify.js      # 验真页逻辑（NDJSON 消费 / 结论渲染 / 历史报告）
    ├── concurrency.html # 并发压测页（定压/阶梯 + 实时 KPI + 延迟时间线 + 阶梯表 + 明细）
    ├── concurrency.js   # 压测页逻辑（NDJSON 消费 / 本地统计复算 / canvas 绘图 / 导出报告）
    ├── eval.html / eval.js # 语言能力评估页（六维评分 + 盲评 + 成对比较）
    ├── monitor.html / wall.html / monitor.css # 渠道管理台 / 中控大屏 / 两者共用样式
    ├── voice.js       # 语音对话页逻辑：免提编排 / 录音 / 播放器 / 轮次 / 日志渲染
    ├── vad.js         # 免提客户端：麦克风采集 / 16k 推流 / 语音段缓冲 / 并段
    ├── tts-voices.js  # 语音合成音色库（按模型分组的静态数据）
    └── shared.js      # 测速 / 聊天两页共用：渠道气泡 + 思考控件 + 本地持久化
```

`logs/` 不在仓库里，运行时自动创建：

```
logs/
├── YYYY-MM-DD/<runId>.json   # 每轮对话 / 每次识别的完整日志
├── audio/<runId>.{in,out}.wav
├── speed-history.json        # 测速历史（最多 1000 条，不含 Key / Prompt / 回复正文）
├── verify/YYYY-MM-DD/<runId>.json  # 验真报告（探针原始数据、指纹候选、结论；Key 只留尾 4 位）
├── concurrency/YYYY-MM-DD/<runId>.json  # 并发压测报告（计划、逐请求明细、汇总与结论；不含 Key）
└── vad-service.log           # VAD 侧车的 stdout/stderr（排查启动/崩溃）
```

> ⚠️ 新增页面 / 前端脚本时，`warmStaticCache()` 的文件列表与静态路由白名单（`app.get(/^\/(?:...)$/)`）**两处都要加**，否则页面会落到 `express.static` 的 1 小时强缓存，改完不生效。
>
> ⚠️ 修改思考参数规则时，Node 侧改 `llm-endpoint.js`，并同步 `public/shared.js` 里的同名函数（浏览器不能 import Node 模块），否则页面预览的参数和实际下发的不一致。
>
> ⚠️ 修改 TTS 端点路径规则时，`server.js` 的 `TTS_FAMILY_PATH` / `normalizeTtsEndpoint` 与 `tts.html` 里 `MODELS` 的 `family` 字段**必须保持一致**，否则端点预览与实际下发不符。

## 注意事项

- API Key 仅在前端输入、由服务端代理请求，**不会上传到任何第三方**；配置与渠道保存在浏览器 localStorage（本地），清除浏览器数据或删除对应渠道可移除
- 测速历史保存在服务端 `logs/speed-history.json`，只含渠道名、模型、指标与去掉 query/hash 的 URL，**不含 API Key、Prompt、回复正文**；点「清空记录」或删除该文件可移除
- 单次测速请求超时 120s，聊天请求超时 180s，语音合成请求超时默认 120s（可在「高级选项」调整）
- 请遵守各模型服务商的使用条款，避免高频并发请求触发限流
- **语音合成需注意**：音色与模型强绑定，跨模型使用会被上游拒绝（`InvalidParameter`）；合成的音频缓存在服务端内存中（最多 80 条，**重启即清空**），历史记录里的试听链接可能在重启后失效
- **页面刻意不引外部字体**：Google Fonts 的 CSS 是渲染阻塞资源，且会拉取约 40 个字体文件，
  在国内网络下容易让整页卡在白屏。需要自定义字体时，请下载到 `public/` 本地引用，别加 `<link href="https://fonts...">`
- 服务端对 html/js 做了 5 分钟内存缓存（过期后会自动重读），但**改了页面仍建议重启服务**，并用 Ctrl+F5 强刷，避免看到旧版本
- 链路联调页的音频只在两处存在：SSE 里的 base64（传完即弃）与浏览器的内存缓存（最多 5 次 / 20MB，仅用于回放）。**服务端不落盘、不缓存整段音频**，刷新即失效
- **语音对话页会落盘**：每轮 `logs/<日期>/<runId>.json` 与 `logs/audio/*.wav`，默认保留最近 400 份，超出自动删最旧的。日志里**不含 API Key**（已打码），但**含完整对话内容与录音**，分享日志前请注意脱敏
- **免提模式需要 Python 侧车**：依赖 `numpy / onnxruntime / websockets`（`vad_service/requirements.txt`），解释器可用 `VAD_PYTHON` 指定，端口可用 `VAD_PORT` 改（默认 3221）。没装依赖时免提会给出提示并降级，手写 / 手动录音不受影响；侧车日志在 `logs/vad-service.log`
- **声纹锁定未接入**：参考项目里的 CAM++ 声纹验证（Layer 4）需要单独注册音频与 27MB 模型，本项目只移植了 VAD / EoU / 预处理三层；需要「只认我的声音」时再补
- 免提的 `getUserMedia` 同样要求安全上下文（`localhost` 或 https）；用系统扬声器 + 麦克风外放时，建议保留浏览器默认的回声消除，或直接勾掉「开口即打断」改走 AEC 门控
- 麦克风只在 `localhost` 或 https 下可用；浏览器的自动播放策略要求首次交互后才能出声（点麦克风/发送本身就是交互，正常不会卡）
- 若仍觉得首屏慢，按 F12 打开 Network 面板勾选 Slow 项定位；本地工具正常应在几十毫秒内完成
