# LLM Speed Test（LLM 模型速度测试工具）

一个轻量的 LLM 速度测试工具，用于测量各家大模型 API 的**首包延迟（TTFT）、完整回答耗时、Token 生成速度**等关键指标，支持在线聊天体验，并内置**阿里云百炼语音合成（TTS）全参数调试台**、**LLM→TTS 链路联调台**、**带 ASR + 免提 VAD + 多轮记忆的语音对话台**、**上游工具调用（Function Calling）能力探测台**与**上游并发承载压测台**。

## 功能特性

- **十页互通**：顶部导航在「速度测试 / 聊天测试 / 语音合成 / 链路联调 / 语音对话 / 工具调用 / 模型验真 / 并发压测 / 语言评估 / 渠道监控」之间一键切换，渠道配置互通
- **渠道监控**：给测好的渠道加上持续探测（L1 连通 / L2 模型 / L3 真实生成 / L4 工具调用），按连续失败与恢复次数判定 up / degraded / down，事件时间线 + 大屏 + 企微·飞书·钉钉·Bark 告警；**测速页保存渠道会自动同步监控配置，新增项默认停用，手动启用后才发起探测；顶部导航新增“高可用路由”入口**，监控里的渠道可勾选后导回测速页；高可用中控台通过 `/ha.html` 管理路由与故障转移（详见 `docs/ha-routing.md`）（选择器支持全选 / 反选 / 搜索），列表本身也支持批量启停与删除
- **语言评估（活人感）**：六维打分（自然度 / 连贯性 / 人设 / 情感 / 多样性 / 文笔），自动指标（轮长分布、语气词、助手腔、列表化、口头禅、过度背设定、探针召回、Distinct-n、MTLD、套话密度）与 LLM 裁判融合，再叠加**人工盲评 + 人工 A/B**校准；支持真人基线导入、成对比较（位置交换 / 长度控制胜率 / Bradley-Terry Elo）、短板降级、bootstrap 置信区间、配对 Wilcoxon 与 Cliff's delta。另有**伴侣选型**模式：固定题包、参照 vs 候选匿名成对比较、本地估算→确认→快筛/复选→最多 6 张盲评→揭榜，给出 IM/RP 两条线的 `trial`/`keep`/`insufficient`/`hold` 结论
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
- **语音合成测试**：接入阿里云百炼 TTS（Qwen-Audio-TTS / CosyVoice / Qwen-TTS，含 2026-10 发布的 `qwen-audio-3.1-tts-plus` 旗舰音色）与 **Breeze Blue**（`breeze-tts-2` / `-multilingual`，情感指令 + 24kHz 流式 PCM），参数按家族自动切换，音色库按模型联动，波形可视化 + 首包延迟测量；支持**创建 / 拉取账号音色**（百炼可上传 3–60s 参考音频复刻，含审核状态与跨模型隔离），操作条吸底悬浮、滚动时随时可点「开始合成」
- **多模型对比**：可配置不同的 API 地址、Key、模型进行横向对比
- **渠道服务端持久化**：渠道列表（地址 / Key / 模型 / 思考设置）保存在**服务器**（`logs/channels.json`，API Key 以 AES-256-GCM 加密落盘），页面打开自动拉回、保存 / 删除自动同步，**换浏览器或清缓存不再丢渠道**；浏览器 localStorage 退化为缓存。API 配置、聊天记录与 TTS 参数仍保存在浏览器 localStorage，刷新页面后自动恢复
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

语音合成页选百炼模型时填百炼的 **API Key**（接口地址默认 `https://dashscope.aliyuncs.com`）；选 Breeze 模型时改填 Breeze 的 Key（地址自动切到 `https://api.breeze.blue`，认证走 `xi-api-key`）。用「⟳ 拉取音色」查本账号可用音色时也一样只需 Key 与地址；若百炼默认域名报错，可改用业务空间专属域名（`{WorkspaceId}.cn-beijing.maas.aliyuncs.com`）。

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

页面顶部「评估模式」提供两套互斥界面，默认经典评估；也可用 `?mode=companion` / `?mode=classic` 直接指定：

- **经典评估**：下文六维打分 + 人工盲评/校准，用于通用语言质量对比。
- **伴侣选型 v1**（新）：面向「现任伴侣模型该不该换」的小样本决策。同一套固定题包（4 张角色卡、12 个短题、6 段多轮共 48 轮）、2–4 个模型，参照现任 + 候选匿名成对比较；先本地估算调用数与 token（不花钱）→ 用户确认 → 运行快筛/复选 → 最多 6 张人工盲评 → 揭榜给出 IM（日常聊天）/ RP（角色扮演）两条线结论（`trial` 值得小范围试用 / `keep` 暂不替换 / `insufficient` 证据不足 / `hold` 暂缓）。裁判可关：有裁判时先跑 6 次控制题自检；无裁判只做人工盲评与规则定位，不自动选型、不产出 `trial`。无裁判且 3–4 模型跑完整模式时必须手动指定复选对象。停止、断线、刷新页面都不会重发已完成的收费请求；盲评阶段刷新只恢复队列，不重跑评测。

伴侣选型报告还提供**语言分（0–100）**：综合、IM、RP 各一个数，和模型能力测试的分数一样直观。口径是对参照的成对胜率分：`(胜 + 0.5×平) ÷ 已判对数 × 100`；50 = 与参照持平，人工改判后的生效结果计入，invalid / uncertain / position_unstable / 未判不入分母。每张分卡同时显示胜/负/平、已判/计划对数和「参考分」标记（覆盖不足时）；分数只用于展示，不参与 `trial/keep/hold` 判定，风险与结论以判定为准，也不是绝对拟人度。

伴侣选型的详细设计、预算真值表与验收记录见 `docs/lingfeng-companion-eval-plan.md` 与 `docs/lingfeng-companion-eval-implementation-plan.md`；题包单一运行源在 `eval/companion/suites/lingfeng-companion-cases.v1.json`。该模式默认开启，设 `EVAL_COMPANION_ENABLED=0` 可强制回退经典评估。

使用边界：打开页面、改配置、看估算都不会调用模型；只有点「开始测试」并在确认框确认后才产生请求和费用。估算按调用数与字符粗估 token，未填单价时明确显示「费用未知」而不按 0 计，估算不等于账单。人工盲评最多 6 张（可设 0–6），不做全量打分；无裁判或没有人审票时不会自动推荐。停止只关闭后续派发，已在途请求不会撤回、已花费用不退；断线或刷新不会自动重跑。结论仅代表本批固定题包的证据，不会自动修改或切换零风 App 里的模型。

**渠道直选与思考强度**：经典评估的「被测模型」和「裁判模型」都支持从已保存渠道直接载入（各有一个渠道选择器，载入裁判会新增完整裁判行并继承 `url / key / model / thinking`，空白裁判行不计入请求）。两种评估模式都为每个被测模型和裁判提供「开启思考 / 思考强度 / 思考预算」设置。从已保存渠道载入时自动继承该渠道的思考设置，也可逐行修改；强度分极简 / 低 / 中 / 高 / 极高，按厂商自动映射为对应参数（阿里云 `thinking_budget`、DeepSeek `reasoning_effort`、OpenAI `reasoning_effort` 等），预算留空时按强度自动取值。开启思考会改变回复质量、耗时和 token 用量，因此进入计划指纹：改动后必须重新估算并确认；裁判的思考设置变化会使控制题自检缓存失效。调用次数上限不因思考增减，但粗估费用不包含思考 token，开启时会显示 `THINKING_ENABLED` 提示，实际以 usage 与账单为准。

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

- 数据：`data/eval/runs/YYYY-MM-DD/<runId>.json`、`data/eval/human/<runId>.json`、`data/eval/pairwise/<runId>.json`、`data/eval/human-pairs/<runId>.json`、`data/eval/baseline.json`（已 gitignore）；伴侣选型运行数据单独在 `data/eval/companion-v1/`（含盲评票/导出，同样 gitignore）。
- 接口前缀 `/api/eval`：`options` / `baseline` / `run`（NDJSON）/ `stop` / `runs` / `run/:id` / `human/queue` / `human` / `human/pairs` / `human/pair` / `pairwise` / `calibration` / `export`；伴侣选型在 `/api/eval/companion/*`（options / estimate / runs / stop / review / votes / undo / reveal / risks / export / delete）。
- Key 只在请求里透传，落盘只保留尾 4 位；盲评队列接口不下发模型名。
- 方法调研与取舍见 `docs/eval-research.md`（CharacterEval / AlpacaEval / DeepEval G-Eval / InCharacter）。

### 注意

- **先看「能不能区分两个模型」，再谈绝对分**。没有基线时的绝对分只能自娱自乐。
- 样本量：每模型建议 ≥ 6 段对话；少于 3 对无法做配对检验，报告会标「样本不足」。
- 单轮评不出活人感：真正的退化（人设漂移、复读、忘前文）发生在第 8 轮之后，别把 `turns` 调到 6 以下做结论。
- 「LLM 改写」用户模拟会保留脚本中的人名/数字/约定，但仍是另一层噪声；跨模型比较默认用脚本模式。

## 语音合成测试（百炼 TTS + Breeze Blue）

语音合成页（`/tts.html`）把可调参数全部放开，方便逐项试听对比。已接入两家服务商：
**阿里云百炼**（Qwen-Audio-TTS / CosyVoice / Qwen-TTS）与 **Breeze Blue**（`breeze-tts-2`）。

### 支持的模型

两家的端点与参数体系并不一致，页面会按所选模型自动切换端点、参数集与请求体结构：

| 家族 | 模型 | 端点 | 参数丰富度 |
| --- | --- | --- | --- |
| **Qwen-Audio-TTS** | `qwen-audio-3.1-tts-plus`（旗舰音色 · 音质优先）、`qwen-audio-3.1-tts-flash`（低延迟）、`qwen-audio-3.0-tts-plus`、`qwen-audio-3.0-tts-flash` | `{base}/api/v1/services/audio/tts/SpeechSynthesizer` | 全参数 |
| **CosyVoice** | `cosyvoice-v3.5-plus/flash`、`cosyvoice-v3-plus/flash`、`cosyvoice-v2` | 同上 | 全参数 |
| **Qwen-TTS** | `qwen3-tts-flash` | `{base}/api/v1/services/aigc/multimodal-generation/generation` | 仅语种 |
| **Breeze Blue** | `breeze-tts-2`（中/英）、`breeze-tts-2-multilingual`（52 语言） | `{base}/v1/text-to-speech/{voice_id}/stream`（流式）<br>`{base}/v1/text-to-speech/{voice_id}`（整段） | 情感指令 + 音色参数 |

> 接口地址只需填域名（如 `https://dashscope.aliyuncs.com` 或 `https://api.breeze.blue`），路径按模型自动补全；
> 若使用百炼的**业务空间专属域名**（`<WorkspaceId>.cn-beijing.maas.aliyuncs.com`），可用性更好，同样只填域名即可。
> 填到 `/api/v1` 或填完整端点也能正确识别。切模型时会自动把默认地址换成对应服务商（手工改过的地址不会被覆盖）。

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

### Breeze Blue

Breeze 用的是 ElevenLabs 风格的 API：`xi-api-key` 认证、`voice_id` 写在路径里、流式响应是
**chunked 原始音频字节**（不是 SSE）。服务端为此单独走一条二进制流分支，但前端收到的仍是统一的
`audio` 分片事件，边收边播、首包延迟、波形与下载的行为和百炼完全一致。Pipecat 实时语音默认改用官方的
**realtime WebSocket**（`POST /v1/text-to-speech/{voice_id}/realtime-sessions` + `/stream-input`）承载整轮回复，
页面流式显示 LLM 文本。文本结束后，50 字符以内的回复整段合成，较长的回复只在有自然停顿且余下内容够长时分组。
WebSocket 在同一上游 turn 内分组调用 `text.flush`，最后一组由 `turn.end` 触发。`speed` / `volume` 为非默认值时走 HTTP `/stream`，
实时连接不可用时的 HTTP 回退也采用相同的分组策略。均衡档初次攒约 500 ms 的音频，欠载后攒约 600 ms 再继续，
合成结束会播放余下尾音。预缓冲可能增加首音等待，Pipecat 日志用 `ttsUpstreamFirstPcmMs` 和 `ttsFirstPcmMs`
分别记录上游首包与向传输层推送首包的时间。官方文档：<https://docs.breezeblue.ai/concepts/streaming>、
<https://docs.breezeblue.ai/guides/realtime-text-to-speech>。

| 参数 | 说明 | 取值 / 默认 |
| --- | --- | --- |
| `text` | 待合成文本，可内嵌 `(sighs)` 这类音频事件标签 | 必填，单次 ≤1000 字符 |
| `model_id` | 模型 | `breeze-tts-2`（中/英）/ `breeze-tts-2-multilingual`（52 语言） |
| `language_code` | ISO 639-1 两字母语种；省略时由模型自行判断 | 如 `zh` / `en` |
| `instructions` | 表演指令，需与文本同语言；可写长篇情绪 / 语气 / 角色描述 | 如 "Say it softly and emotionally." |
| `voice_settings.guidance_scale` | 指令遵循强度 | `1.0`，范围 1–10 |
| `voice_settings.speed` | 语速（不改音高） | `1.0`，范围 0.5–2.0 |
| `voice_settings.volume` | 音量线性倍数（非响度归一化） | `1.0`，范围 0.01–2.0 |
| `voice_settings.use_speaker_boost` | 相似度增强；写了 instructions 且 guidance_scale > 1 时会被忽略 | 默认随 instructions 自动判定 |
| `output_format` | 音频编码（Query 参数，页面叫「音频格式」） | 流式 `pcm`（默认）/ `mp3` / `wav`；**非流式**端点另支持 `opus` / `aac` / `flac` 与 `codec_samplerate_bitrate` profile |

> 采样率固定 **24kHz 单声道**，没有 `sample_rate` 参数；只有 PCM 能逐片播放，
> 选 mp3 / wav 时前端会退回整段播放（上游分片不保证帧边界）。
>
> ⚠️ **流式端点只认 `pcm` / `mp3` / `wav`**：页面开了「流式返回」却选了 opus 时，服务端会归一成
> `pcm` 再请求（选 opus 只有关掉流式才真正生效）。页面上的格式下拉在边播开启时会置灰并显示实际下发值。

**鉴权**：`xi-api-key`（文档：`Authorization: Bearer` 等价，同时存在时 `xi-api-key` 优先）。
百炼的 `sk-` Key 在 Breeze 侧无效，Breeze 的 `brz_` / `sk_` Key 在百炼侧也无效 ——
页面上的 API Key **按提供方分桶存放**（`llm-tts-keys-v1 = {aliyun, breeze}`），
切换模型 / 协议时一起切换地址与 Key，切回来能复原。老配置里平铺的 `apiKey` 会按
「`sk-` 开头 = 百炼」的格式特征归桶（这份老配置往往正是「模型已切 Breeze、Key 还是百炼」的错配状态）。

**参数越界不报 422，服务端先裁剪并提示**：
- `text` 超过 1000 字符 → 截断（`warn` 事件说明截了多少）
- `language_code` 不在 51 个受支持的 ISO 639-1 码里 → 忽略（上游对未知码回 `422 VALIDATION_ERROR`）
- `speed` 夹到 0.5–2.0、`volume` 夹到 0.01–2.0、`guidance_scale` 夹到 1–10、`instructions` 截到 1000 字符

**错误信息指方向**：上游统一信封 `{ok:false, code, detail}`。400/401/402/404/429/422 会在错误里
附一句原因（401 → 「两家的 Key 不通用」；404 → 「voice_id 不属于本账号」等），
不会再出现「只报 Invalid API Key、完全指不出拿错了哪家」的情况。

**边播分片**：上游 chunk 大小完全看网关心情（1–4KB 抖动），服务端按 2 字节对齐后
攒成 ~100ms 一包再下发（24kHz 下 4800 字节/包），比原样转发少一个数量级的 SSE 事件；
前端 PCM 播放器先攒 280ms 再起播，用缓冲吸收抖动 —— 小抖动不会再变成一句一停顿。
指标条里的「欠载」次数非 0 说明上游生产慢于播放，这时才需要调大缓冲或换成 mp3 整段播放。

音色是**账号级资源**（`voc_` 开头），页面不内置静态库：填好 Key 后点「⟳ 拉取音色」调
`GET /v1/voices` 拉取（百炼的复刻音色与 Breeze 音色按家族分桶缓存，互不串台），也可以直接手输 voice_id。
拉取时会按 `has_more` / `next_page_token` 自动翻页（上限 500 条，超过会标 `truncated`）——
只取第一页会让「音色拉不全」。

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
上游按 `voice_id` 升序分页返回，服务端会按 `page_index` 自动翻页取全（上限 1000 条，即官方每账号自定义音色配额）；
只取第一页（100 条）会让排在大量旧音色之后的新版（如 3.1）复刻音色看起来「拉不到」。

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

- 测速页渠道条下方首先有「**服务器**」一行：`从服务器拉取`、`上传覆盖服务器`，右侧显示「服务器 N 个渠道」。这是渠道配置的服务端权威副本（`/api/channels`），**页面打开时自动拉取合并**（本地没有「上次用的渠道」时自动载入服务端最新一条），**保存 / 删除渠道自动同步**；`从服务器拉取` 手动把服务端渠道并入本页（并把本页独有的补推上去），`上传覆盖服务器` 用本页全部渠道覆盖服务端（服务端多出来的会被删，有二次确认）。换浏览器 / 清缓存 / 换机器打开，渠道自动恢复，可直接测。
- 测速页渠道条下方再有「渠道监控」一行：`全部上监控`、`从监控导入…`、`保存时自动上监控`（默认开）。保存渠道即同步，同步过的气泡右上角有绿点。「从监控导入…」同样走选择器，可只挑其中几个模型；导入的渠道同时也会写进服务端渠道仓库。
- 同一个上游按「**归一化地址 + Key**」判定：`https://x`、`https://x/v1`、`https://x/v1/chat/completions`、百炼的 `compatible-mode/v1` 都会收敛成同一个渠道；Key 不同视为两条独立渠道（配额来源不同）。重复同步完全幂等，不会堆出副本。
- 反向：管理台每个渠道有「导到测速…」，顶部也有「导到测速…」，都会先弹出**选择器**：按渠道分组、逐模型勾选，支持全选 / 反选 / 清空 / 搜索，已导入过的标灰并显示「已在测速页」，确认后只写入勾选的条目，把渠道 + 模型写回浏览器的 `llm-channels-v1`，回到测速页就能直接测。
- **批量操作**：渠道列表每张卡片左侧有勾选框，工具栏可全选 / 反选 / 清空；勾选后出现批量条，支持批量启用、批量停用、批量导到测速、批量删除（删除前二次确认）。
- **从本机导入**（管理台表单旁的按钮）：同样是选择器，只导入勾选的渠道 / 模型；**建出来的渠道默认停用**，导入后会自动勾选这些新渠道，点「批量启用」才开始探测 —— 不会一点导入就同时打上游。测速页的「保存时自动上监控」仍走 `/sync`，默认启用。
- 导出会带上 **明文 Key** 写入本机 localStorage，并同步到服务端渠道仓库。管理台设了 `MONITOR_TOKEN` 时，在 `/monitor.html?token=xxx` 打开一次即可，令牌会被记住，测速页复用。

**探测分级**

| 层级 | 做什么 | 说明 |
| --- | --- | --- |
| L1 | 连通性 | 每轮都跑，只用于区分「网络不通 / Key 无效」 |
| L2 | `/models` | 模型清单是否可读 |
| L3 | 最小真实生成 | **可用率只按 L3 统计**；L1/L2 成功不能把 degraded 抬回 up |
| L4 | 工具调用 | 可选，检查是否静默剥掉 `tools` |

**自动化策略与通知**

- **探测节奏**：设置里的「默认探测间隔」（默认 300s）只作用于新建 / 导入的模型；每个模型可以有自己的间隔，点模型行的 `300s · 30s` 就能改。判定故障后按「故障复探间隔」（默认 60s）加快复探，但不会比模型自己的间隔更慢。
- **成功 / 失败怎么处理**：连续失败达到「连续失败多少次判故障」（默认 3）后状态转 `down` 并开一条事件；连续成功达到「连续成功多少次算恢复」（默认 2）后恢复，中间状态是 `recovering`。单次失败但未到阈值只是 `degraded`，不会直接判死。
- **告警时机**：一个事件只在 **opened**（故障 / 降级）和 **recovered**（恢复 / 恢复中）各发一次，不会每轮探测都轰炸；`silenceSec` 控制同一事件的最短发车间隔。关掉「降级也发告警」后只发故障与恢复。
- **通知出口可配**：支持企微 / 飞书 / 钉钉 / **QQ 机器人（OneBot v11）** / **QQ 官方机器人（QQ 开放平台）** / Bark / 通用 Webhook，每个出口可以单独订阅 **故障 / 降级 / 恢复** 中的任意组合，可编辑、启停、发测试；列表会显示最近一次发送是成功还是失败（失败带原因），不用去翻服务端日志。
- **QQ 用 OneBot 接**：类型选「QQ 机器人（OneBot v11）」，填 NapCat / Lagrange / LLOneBot 的 HTTP API 地址（如 `http://127.0.0.1:3000`）、可选的 `access_token`、发到群还是私聊、以及群号 / QQ 号。服务端会调 `POST /send_group_msg` 或 `/send_private_msg`，按 OneBot 的 `retcode` 判成败。Docker 部署时注意容器里的 `127.0.0.1` 不是宿主机，要填 `host.docker.internal` 或局域网地址。
- **QQ 官方机器人**：类型选「QQ 官方机器人（QQ 开放平台）」，填 AppID / AppSecret、发到群还是单聊、以及 `group_openid` / `user_openid`。官方**没有** webhook 直发入口，而且**发消息要求机器人保持 WebSocket 在线**：服务端会自动换 `access_token`（缓存 7200s、到期前 60s 续期）、连接 `/gateway`、按 `heartbeat_interval` 心跳并在断线后指数退避重连，不需要另开进程。AppSecret 与渠道 Key 一样用 **AES-256-GCM** 落库，接口只回显 `SECR****23` 这样的掩码，编辑时留空表示不修改。
- **openid 怎么来**：官方后台不展示群的 openid，只能从消息事件里拿。填好 AppID / AppSecret 后先点 **「连接 / 刷新会话」**（保存前也能连，服务端会建一条临时网关），把机器人拉进群并 @ 它一次，或先给它发一条私聊，openid 就会出现在输入框的下拉里；只读到一个会话时会自动填上。55 分钟内收到过消息时优先用 `msg_id` 做**被动回复**（群 60 分钟 / 5 次，开发者是群主或管理员时 50 次；单聊 4 次），不占主动额度；超出窗口或次数会自动退回主动消息。
- **官方侧还要配三处**：开放平台的 **IP 白名单**（填服务端出口 IP）、群里把机器人加进去、以及申请**主动消息**权限。缺权限时管理台会直接显示 `code 40034105 · 没有主动消息权限`，IP 不对通常表现为网关反复重连或发送被拒。沙箱环境的 openid 与正式环境不通用，调试时勾「使用沙箱环境」。
- 通知发送失败只记 `last_error` 并写 warning 日志，不会重试，也不会影响探测与状态机。

**日志与保留**

- **原始返回可见**：L2 / L3 / L4 会把上游真实报文写进 `probes.raw`（SSE 保留原始 `data:` 行，整包 JSON 原样保留），管理台模型行的「测试」和「历史」都能展开查看，排查 4xx/5xx、空回复、思考吃光配额时不用再靠猜。单条默认截断到 4000 字符，可在设置里调（200–20000）或关闭。
- **默认留一年**：明细写入 `data/monitor/monitor.db`（SQLite，WAL），默认保留 **365 天**，可配 1–3650 天；分钟级聚合不会短于明细，避免图上有时间轴却查不到数据。设置页会显示库路径、实际占用与时间跨度。
- **JSONL 归档**：开启后每条探测额外写一行到 `data/monitor/logs/YYYY-MM-DD.jsonl`（含 `raw`），SQLite 被清理或迁移后仍能 `grep` / `jq` 查历史；归档文件按同一保留期删除。
- **重启不丢**：数据与归档都在磁盘上，进程重启只重新加载；Docker 部署时 `./data:/app/data` 已挂载，重建容器也不丢。需要立即回收空间时，设置页有「立即清理过期数据」。
- 探测超时可全局设置（默认 30s，新建渠道继承），已有模型可按自己的值运行，点模型行的 `300s · 30s` 可单独修改间隔与超时。

**探测费用（每天花了多少）**

自动探测不是免费的：每次 L3 都会真实生成一次、L4 会带上 tools 再生成一次，上游按 token 计费。监控台为此提供费用统计，入口是 `/monitor.html?tab=costs`（左侧「观测 → 探测费用」也可以直接进）。

- **只算真花钱的层**：L1（DNS/TCP/TLS + HEAD）与 L2（`GET /models`）不发起计费请求，永远记 0；只有 L3 / L4 计入。L3 的卡流兜底会**再发一条非流式请求**，上游对两条都计费，所以两条都记（`billed_requests` 会显示 2）。
- **token 从哪来**：优先取上游 `usage`；上游没回 usage 时按字符估算（中文 1.5 字符/token，与测速页同口径），并把这次标成 `估算`，页面上显示「含估算」。关掉「估算也计入」后只统计真实回传的 usage。
- **按本地日切分**：默认跟随进程时区（UTC+8 环境下就是自然日），也可以在设置里写固定偏移 `+08:00` / `UTC+8` / `-05:30`。改日界不会丢历史，只会影响个别跨日边界的归属。
- **单价三级回落**：模型目标 > 渠道 > 全局默认，单位都是 **¥/百万 token**（与中转站报价口径一致）。填 0 表示未设置并回落到上一级；三处都没填时费用记 0，但 **token 照记**，以后补上价格历史会一起重算，不会丢账。
- **页面**：顶部四块 KPI（今天 / 近 7 天 / 近 30 天 / 按当前配置预估的每天·每月开销），左侧逐日柱状图（今天带描边、最高值标黄、悬浮看当天明细），右侧「消耗排行」按模型排序，底部逐日明细可展开看当天每个模型各花多少。渠道卡片显示该渠道今日合计，模型行显示「今日 ¥x.xxxx」；没填价格时显示「N 次 · 待填单价」，点开就是单价编辑。
- **手动复测也会记**：模型行的「复测」弹窗底部会显示这次花了多少（含分段 token 与单价来源）。
- **账本单独保留**：费用写在 `cost_daily` 表（一行 = 一个模型的一天），默认保留 **365 天**，与探测明细的保留期各自独立 —— 明细按天清、账本不该跟着消失。设置页的「存储」一栏会显示账本行数与最早日期。
- **别当成账单**：这是按公开单价折算的**估算**，不含中转站的倍率、缓存折扣、阶梯价与失败重试的上游实际计费口径；要精确对账请看渠道后台。

**大屏与部署**

- `/wall.html` 是 SSE 实时中控台；Nginx 需配置 `proxy_buffering off`。左上角展开导航。默认显示全部目标，不自动翻页；可按状态、渠道名或模型筛选，手动排序、分页，切换紧凑行距或收起概览。停用目标单列为「已停用」，不计入运行概览。
- 热力条和首包趋势按小时汇总（含当前小时），灰色为缺测；整体可用率按滚动 24 小时探测次数计算。趋势可选全部或单个已启用目标；全部模式的两条线分别表示各目标小时平均首包的均值和最大值。P95 独立使用各目标最近 60 次 L3 探测样本。
- 中央三维拓扑使用 Three.js，地图、字体与渲染库由 `/wall-assets/` 本地提供。轨道光点对应已启用的监控目标，位置和地表弧线是示意，不表示机房位置、实际路由或流量。拖动可旋转地球，点选节点可看详情。**P** 或顶部波形按钮暂停动效，数据仍持续刷新。无 WebGL 2 时保留监控表格、趋势图和状态统计。
- `?kiosk=1` 隐藏导航、管理和复测入口，按 **Esc** 或点「退出大屏」退出。它不是只读权限，不能替代服务端鉴权和对外数据脱敏。安装依赖后运行 `node tests/e2e/wall-preview.mjs` 可在 `http://127.0.0.1:3319/wall.html` 预览模拟数据，不连接真实监控库或执行探测。
- 数据在 `data/monitor/monitor.db`（Key 用 AES-256-GCM 加密，密钥取 `MONITOR_SECRET` 或 `data/monitor/.secret`），可用 `MONITOR_DATA_DIR` 换目录；同目录下的 `logs/` 是 JSONL 归档。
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
| `/api/channels` | GET | 渠道档案列表（含明文 Key）：`{ ok, records, total, max }`，按 updatedAt 倒序，最多 500 条；服务端落盘 `logs/channels.json`，Key 以 AES-256-GCM 加密 |
| `/api/channels` | POST | 批量合并渠道（`{ records: [...] }`）：按 id 匹配，`updatedAt` 新者胜，返回 `{ added, updated, skipped }`；保存渠道时自动调用 |
| `/api/channels` | PUT | 全量覆盖（`{ records: [...] }`）：传入列表成为服务端唯一真相，对应「上传覆盖服务器」 |
| `/api/channels/:id` | DELETE | 删除一条渠道，返回 `{ removed }`；删除渠道时自动调用 |
| `/api/channels` | DELETE | 清空全部渠道 |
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
| `/probes` | GET | 探测明细（含 `raw` 原始返回）；`hours` 支持 `0`/`all` 表示不限时间，`limit` 最大 2000 |
| `/settings` | GET / PUT | 全局设置（失败阈值 / 恢复次数 / 慢阈值 / 默认与故障复探间隔 / 探测超时 / 降级告警开关 / 原始返回开关与上限 / 明细与聚合保留天数 / 归档开关 / 私网开关 / **默认单价 `costPerMTokIn` `costPerMTokOut`、`costGlobalEnabled`、`costTz`、`costIncludeEstimated`、`costRetentionDays`**）；GET 同时返回 `storage`（库路径、大小、时间跨度、归档占用、费用账本行数与最早日期） |
| `/settings/prune` | POST | 按当前保留期立即清理一次明细、聚合、事件、**费用账本**与归档，返回清理条数与最新 `storage` |
| `/costs` | GET | 探测费用：`days`（默认 30，最大 365，`max` = 365）+ 可选 `targetId` 只看单个模型。返回 `today` / `last7` / `last30` / `total` / `forecast`（按最近 token 用量 × 探测间隔外推的每天·每月开销）/ `series[]`（每天合计 + `items[]` 当天各模型明细）/ `targets[]`（区间内消耗排行）/ `pricing`（是否有可用单价） |
| `/notify-targets` | GET / POST | 通知出口（含 `events` 订阅、QQ 的 `config`、`last_ok` / `last_error` / `last_sent_at`）；`PATCH` 改名称 / URL / 事件 / 启停，`/notify-targets/:id/test` 发测试并记录结果；官方 QQ 的 AppSecret 加密落库、只返回掩码，编辑时留空表示沿用 |
| `/qq/status` | GET | 官方 QQ 机器人的网关状态（在线 / 连接中 / 重连中 / 已停止、最近错误） |
| `/qq/chats` | GET | 已采集到的群 / 单聊 openid（`?appId=`），供管理台下拉选择 |
| `/qq/reconnect` | POST | 手动重建网关连接（改完 IP 白名单 / 权限后不用重启服务） |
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
│   ├── store.js       # 渠道 / 目标 / 探测明细 / 分钟聚合 / 事件 / 费用账本；渠道地址归一化
│   ├── scheduler.js   # 逐秒调度、分级探测、状态机与事件广播
│   ├── probe.js       # L1-L4 探测实现与错误分类
│   ├── pricing.js     # 费用折算：token × 单价 → 分、按本地日切分、兜底双花合并
│   ├── score.js       # 健康分、可用率、百分位
│   ├── alerts.js      # 企微 / 飞书 / 钉钉 / Bark / 通用 Webhook / QQ（OneBot、官方）
│   ├── qq-official.js # 官方 QQ 机器人：access_token、WebSocket 网关保活、openid 采集、被动回复
│   ├── api.js         # /api/monitor 路由：渠道 CRUD / 同步导入导出 / SSE
│   ├── hub.js         # SSE 客户端管理
│   ├── crypto.js      # 渠道 Key 的 AES-256-GCM
│   ├── archive.js     # JSONL 归档：按天一行、按保留期清理、归档占用统计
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
│   ├── monitor-log.test.mjs    # 探测日志：raw 落库 / 旧库迁移 / 保留期清理 / JSONL 归档
│   ├── monitor-notify.test.mjs # 通知出口：事件订阅 / 最近结果 / 旧库迁移 / 复探间隔 / 降级开关
│   ├── monitor-qq-official.test.mjs # 官方 QQ：token 缓存 / 群与单聊参数 / 被动回复降级 / 网关握手与 openid 采集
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

- API Key 仅在前端输入、由服务端代理请求，**不会上传到任何第三方**；渠道（含 Key）保存在服务端 `logs/channels.json`（AES-256-GCM 加密落盘，密钥在 `logs/.channels-secret` 或 `MONITOR_SECRET`），其余配置仍在浏览器 localStorage。清除方式：在页面删除对应渠道（会同步删服务端）或直接删 `logs/channels.json`
- **渠道接口默认不鉴权**（按部署决策），`GET /api/channels` 会返回明文 Key，请只在可信内网或反代后面暴露；公网部署务必在反代层加访问控制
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

## Pipecat 本机实时语音验证

启动后从「体验 → Pipecat 实时语音」进入 `http://localhost:3210/pipecat-voice.html`。Node 按需启动 Python runtime，浏览器通过 Node 完成信令，并与 Pipecat 建立 WebRTC 音频和 DataChannel。当前仅接受本机同源请求。可继续从 `/voice.html` 进入原语音对话台。

在仓库根目录使用 Python 3.13 和 uv 安装锁定依赖。`voice_runtime/pipecat/.venv` 供 Node 启动时使用。

```powershell
uv sync --locked --project voice_runtime/pipecat --python 3.13
npm start
```

项目使用 PyPI 发布包 `pipecat-ai[runner,webrtc]==1.18.0`，对应上游 `v1.18.0` 的 `8ffe55125d16cd5260fb4decd8cab3857f5b2879`。依赖解析与文件哈希见 `voice_runtime/pipecat/uv.lock`。Pipecat 的 BSD-2-Clause 许可见 `voice_runtime/pipecat/LICENSE.pipecat`。安装包保留各依赖自己的许可证元数据，分发整套虚拟环境前需审查整套依赖。

- 「检查 Runtime」会启动并显示版本、端口和活跃会话数量。用 `PIPECAT_PORT` 调整默认 `3222`，用 `PIPECAT_PYTHON` 指向其他已安装锁定依赖的绝对解释器路径。依赖缺失时按上面命令安装。端口冲突时换端口并重启 Node。
- 「麦克风回环」在检测到停说后把这一段音频送回浏览器，可用耳机验证麦克风、播放、打断和重新连接。这个模式没有供应商调用。
- Pipecat 和原语音对话台共用工作台。切到「ASR → LLM → TTS」后，可直接点资源池标题旁的「⇩ 一键导入配置」，从语音对话、语音合成与渠道配置一次带入 LLM / TTS / ASR；也可在左侧各标签页点「导入」逐项选择。TTS 支持 **Qwen-Audio 3.0/3.1 Flash/Plus（百炼 HTTP SSE）**、CosyVoice（百炼 WebSocket）和 Breeze Blue（`breeze-tts-2` / `breeze-tts-2-multilingual`）。模型、音色和 TTS Key 可从原语音资源池或语音合成页导入。ASR 支持 Qwen-Audio 流式和 Paraformer 实时；导入文件转写配置会转为实时模型。各工作台请用相同主机名与端口打开，浏览器才能共享配置。
- 通话使用当前表单值。Qwen-Audio 与 CosyVoice 使用 PCM，可调采样率、语速、音调和音量；Qwen-Audio 可导入合成指令和参数位置。Breeze 固定 24 kHz PCM，等正文生成完再合成，短回复不拆，长回复只在自然停顿处分组；默认走实时 WebSocket，自定义语速/音量或中转不支持实时会话时走 HTTP `/stream`。链路与会话区域可调分句、历史轮数、VAD 和开口打断，也可选「只跑文本」跳过 TTS。
- 每个上游可填各自的 API Key。ASR、百炼 TTS 和百炼 LLM 也可使用启动 Node 时提供的 `DASHSCOPE_API_KEY`。Pipecat 的 TTS 通道各自保存 Key。草稿按提供方和 API 地址记忆。切换模型、地址或账号后请重新选择音色。旧配置缺少已绑定的 TTS Key 时，请在当前通道补填，或从语音合成页显式导入。同一地址的不同账号请分别保存为通道。
- 轮次日志写入 `LOG_DIR/voice-pipecat`，默认保留最近 400 轮。启用 WAV 时每轮保存单声道 16 位 PCM 的输入与合成音频。文本日志会记录转写和回复，请在验证时使用有权处理的语料。
- 右侧「本轮耗时瀑布」拆开 VAD 静音确认、ASR 收尾、等文本、TTS 提交和预缓冲；Breeze WS 若上报 TTFA，单独显示供应商计时。展开「近 120 轮耗时统计」可按实际路由/缓冲、首轮与 Runtime、回退或回复长度查看 N/P50/P95 与失败率。浏览器片段只在页面与手动导出的事件 JSON；「静音候选」与「浏览器探针」均不等于设备回采的真实端到端首音。
- 通话连接后可在同一会话发送文字，复用当前历史并跳过本轮 ASR。页面显示转写、生成、合成和播放状态。
- 免提防误打断：复用原语音页的 Silero 概率 + RMS、动态底噪和开口确认。播放时提高语音/音量门槛，开口确认默认取 320 ms 和常规开口时长中的较大值（可调）。候选插话立即走流式 ASR，原回复不暂停；有稳定的有效文本时提前打断，否则等最终转写。单独的「嗯」「哦」、无有效文本不会取消原回复或触发 LLM，「好」「停」「嗯，好」这类有效内容仍可进入对话。手动打断不等 ASR，回环没有 ASR，仅使用音频门控。VAD 参数修改后重新连接生效。
- 「没说完时等待续说」默认开启。完整短句拿到最终转写即送 LLM；明显没说完才等到 VAD 确认停说后的续说窗口（默认 900 ms），扣除已经用掉的转写时间。窗口内确认再次开口，保留前段并合成一个用户输入；每轮最多 4 段。关掉后按 VAD 分段直接提交。
- 「流式识别失败时尝试文件转写」默认开启。停说后约 2.5 s 未收尾、连接异常，或长语音为空时，约 1.2 s 以上的有效采集片段可用同一个 ASR Key 走一次百炼文件转写；文件回退有独立约 12 s 的截止时间，可能产生额外识别费用。语气词、未确认的疑似插话和供应商主动拒绝不会走该回退。降级使用内存中的 WAV，不另外落盘录音，可关闭。
- 实时通话意外断线会尝试重建连接，最多连续尝试两次，保留当前页面已经完成的问答及静音状态，不会重播或重发中断的轮次。不跨刷新或浏览器关闭保存会话；主动结束后不会自动重连。
- Breeze 实时 WebSocket 在通话连接后预热，用户开口时也会检查连接。连续轮次复用已就绪的连接。确认打断时立即清本地播放，后台丢弃旧音频；只有确认上游旧轮已结束才复用，否则提前预热新连接。开始合成前最多等待约 800 ms，仍未就绪可在开始实时合成前回退 HTTP。鉴权、额度、参数拒绝会显示具体错误。链路设置可选低延迟（160 ms）、均衡（500 ms）或稳播（650 ms）起播缓冲，修改后重新连接生效。每轮日志记录实际 TTS 路径、连接复用、播放预缓冲、续说合并和识别回退。
- 通话面板分别画出浏览器收到的麦克风、WebRTC 回复波形，标示聆听、识别、生成、合成及播放状态。VAD 面板显示服务端实际的 Silero 概率、RMS 和开口门槛。波形采样不录音，实时电平不写入日志，静音或结束会清理相应显示。
- 右侧时间线以服务端轮次起点为准，可见 ASR、LLM、TTS 和输出阶段的重叠。指标区分停说确认到服务端首 PCM、浏览器收到停说事件到检测到音频，以及 WebRTC 接收抖动/累计丢包。Breeze 重缓冲是服务端估算；浏览器首音基于 Web Audio 电平，不等于扬声器实际出声时间。不适用或没有采到的指标标为「—」，字符数不代算 Token。
- 如遇无输出，先用回环确认麦克风和播放，再用页面错误定位到 ASR、LLM 或 TTS。`speechEndToPcmMs` 以服务端 VAD 确认停说为起点；实际首音和打断残音需要听测。

### 验收与对照

运行 `npm test`，并在 `voice_runtime/pipecat` 中用 `.venv` 的解释器运行 `python -B -m unittest discover -s tests`。浏览器回环测试见 `tests/e2e/pipecat-voice.test.mjs`。在本机 Node 启动后设置 `PIPECAT_E2E_URL`、`PIPECAT_E2E_BROWSER` 和 `PIPECAT_E2E_WAV`，再执行 `node --test tests/e2e/pipecat-voice.test.mjs`。WAV 使用虚构的短句，交替拼接约一秒静音、语音和约一秒静音，使测试能触发多个 VAD 轮次。

用同设备、同模型和同音色分别跑旧语音与 Pipecat，记录短句、长句、句中停顿、多轮追问和播放中抢话各场景。记录听感与分段错误，下载旧链路的轮次 JSON、Pipecat 的轮次日志及页面事件 JSON。用 `node scripts/compare-voice.mjs manifest.json` 导出对照报告。清单是配对数组，例如：

```json
[
  {
    "fixture": "短句-01",
    "legacy": { "log": "old.json", "asrMode": "streaming", "segmentationError": false },
    "pipecat": { "log": "new.json", "events": "browser.json", "segmentationError": false }
  }
]
```

日志缺失的失败案例仍应保留在清单，`log` 填 `null`。可在每侧加入 `notes`。报告按 ASR 模式标记旧链路，显示样本数、P50、P95、失败率和有人工标注时的分段错误率。旧链路估算首音、Pipecat 首 PCM 和浏览器检测音频分别呈现。
