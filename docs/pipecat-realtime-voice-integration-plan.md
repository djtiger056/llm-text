# llmtext 接入 Pipecat 实时语音链路开发计划

- 编制日期 2026-12-14
- 文档状态为首期代码已接入，真实供应商与人工对照验收待完成
- 目标仓库 `E:\MyProject\01mk\01llmtext`
- Pipecat 本地参考源码 `E:\MyProject\01mk\01stream-voice-chain\pipecat`

## 1. 建议方案

在 `llmtext` 中新增独立的 Pipecat Python runtime 和验证页面。沿用 Pipecat 的 pipeline、SmallWebRTC transport、runner 与事件处理机制，在应用边界接入 llmtext 的渠道配置、会话日志和供应商适配器。现有语音对话页继续作为对照链路，Pipecat 链路拥有独立入口、配置、会话和日志标识。

建议的首期拓扑如下。

```mermaid
flowchart LR
    B[浏览器 Pipecat 验证页] -->|同源 HTTP 信令| N[llmtext Node 服务 :3210]
    N -->|本机 HTTP 代理| P[Pipecat Python runner :3222]
    B <-->|WebRTC 音频与 DataChannel 事件| P
    P --> S[ASR 适配器]
    P --> L[LLM 适配器]
    P --> T[TTS 适配器]
    N -->|启动、健康检查、退出回收| P
    B -->|现有入口| V[现有语音链路]
```

Node 代理浏览器的 WebRTC offer 和 ICE 更新请求。建立 PeerConnection 后，浏览器与 Pipecat runtime 之间传输媒体，Node 保留应用入口、配置校验、会话路由和服务进程管理职责。Pipecat runner 已提供 SmallWebRTC 的 `POST /api/offer` 与 `PATCH /api/offer` 路由，可先复用 runner 行为，再通过 Node 暴露同源 API。

## 2. 现状和接入约束

### 2.1 llmtext 现有能力

- Node 服务默认监听 `3210`，语音页位于 `public/voice.html`，主要交互逻辑位于 `public/voice.js`。
- 现有语音页支持录音文件识别、多轮 LLM、流式分句与 TTS 播放，并有免提模式。
- 免提 VAD 运行在独立 Python 侧车，Node 通过 `/ws/vad` 代理，默认侧车端口为 `3221`。
- 每轮语音日志已记录配置、请求、ASR 结果、事件时间线、句级指标和可选音频。现有日志最多保留 400 份，音频保存可关闭。
- ASR、LLM 与 TTS 已有独立配置区域。Pipecat 实时语音配置应继续独立保存，保存实时语音设置时不覆盖 TTS 调试台设置。使用阿里云服务时，两处可分别选择相同的音色标识。

### 2.2 Pipecat 本地参考代码

- `examples/transports/transports-small-webrtc.py` 展示了 SmallWebRTC transport 与 `Pipeline` 的组合方式。
- `src/pipecat/runner/run.py` 提供 SmallWebRTC offer 与 ICE patch 路由，并支持把 `request_data` 传入 bot 会话。
- `src/pipecat/transports/smallwebrtc/connection.py` 与 `transport.py` 提供应用消息 DataChannel 能力，可用于传送识别文本、状态和指标事件。
- 本地源码含 Qwen LLM service。当前检查没有发现与 llmtext 百炼录音文件 ASR 和 CosyVoice 流式 TTS 一一对应的现成 service adapter，需要先实现本项目适配层。
- 本地 `CHANGELOG.md` 标记版本 `1.18.0`，日期为 2026-12-04。该本地目录没有可用于依赖锁定的 Git 提交号，实施前要把源码快照映射到上游提交，或改用明确发布版本并生成依赖锁文件。

### 2.3 范围约束

- 首期仅用于本机浏览器的功能验证与链路比较，不自动切换到生产对话链路。
- Pipecat 路径由 Pipecat pipeline 处理 VAD、轮次和打断。现有 `/ws/vad` 路径保留给旧链路和比较测试使用。
- 日志不写 API Key、访问令牌或未脱敏的供应商凭证。音频文件默认关闭保存，测试录音应使用虚构或已获授权的语料。
- Pipecat 及其依赖的许可证要分别检查。Pipecat 当前本地 LICENSE 是 BSD 2-Clause，分发时按许可证保留版权、条件和免责声明。

## 3. 目标目录结构

以下是建议结构，开发时可按仓库既有命名调整，但 Node、浏览器和 Python runtime 的职责边界应保留。

```text
llmtext/
├── server.js
├── public/
│   ├── pipecat-voice.html
│   ├── pipecat-voice.js
│   └── pages/pipecat-voice.css
├── voice_runtime/
│   └── pipecat/
│       ├── pyproject.toml
│       ├── uv.lock
│       ├── app.py
│       ├── bot.py
│       ├── config.py
│       ├── adapters/
│       │   ├── dashscope_stt.py
│       │   └── cosyvoice_tts.py
│       ├── processors/
│       │   ├── event_bridge.py
│       │   └── turn_metrics.py
│       └── tests/
└── docs/
    └── pipecat-realtime-voice-integration-plan.md
```

Pipecat 本体以锁定版本的 Python 依赖引入。开发者可用本地源码做 API 对照和调试。只有在确实需要修复上游问题时，才评估维护补丁或 fork，并记录差异。不要把整个 Pipecat 源码目录复制进 `llmtext`。

Python 依赖应放入 Pipecat runtime 独立虚拟环境，避免与 `vad_service/requirements.txt` 的运行环境混装。当前 Pipecat `pyproject.toml` 声明 Python `>=3.11`，本机已有 Python 3.13.12 环境。先验证 `runner`、`webrtc` extras 与供应商 SDK 在目标解释器上的安装情况，再锁定运行版本。新增虚拟环境和缓存目录需要加入 Git 忽略规则。

## 4. 分阶段实现

### 阶段 A 固定依赖与基线

1. 在 Pipecat 本地源码中确认 `pyproject.toml`、`CHANGELOG.md`、`LICENSE` 与上游来源。
2. 找到 `1.18.0` 对应的上游 tag/commit，记录 commit SHA。若无法确认源码对应关系，则使用发布包 `pipecat-ai==1.18.0` 并通过锁文件固定全部解析结果。
3. 创建隔离的 `voice_runtime/pipecat` 项目，锁定 Python 版本和必要 extras。首期至少验证 `runner` 与 `webrtc` 所需依赖。
4. 编写无供应商调用的启动入口和健康检查。Node 服务未安装 Pipecat 依赖时，主站仍可启动，验证页显示明确的依赖状态。

本阶段完成时，同一组依赖应可重复安装，Python runner 能启动并返回版本、端口与就绪状态，启停过程不影响现有 VAD 侧车。

### 阶段 B WebRTC transport 冒烟验证

1. 以 Pipecat `transports-small-webrtc.py` 为代码参考，建立精简 bot pipeline。
2. 首先接入回环或固定音频响应，验证浏览器麦克风、SmallWebRTC 信令、音频输出和 DataChannel 消息。
3. 在 Node 中增加 Pipecat 服务管理器，负责启动、健康探测、日志重定向、异常退出检测和 Node 退出时的子进程回收。启动 Pipecat 时使用绝对解释器路径和参数数组，不通过 shell 拼接命令。
4. 默认 Pipecat 仅绑定 `127.0.0.1:3222`。端口通过 `PIPECAT_PORT` 配置，避免与 Node `3210` 和 VAD `3221` 冲突。
5. 浏览器只访问同源 Node API。Node 对 offer 与 ICE patch 做请求体大小限制、超时控制和会话关联，再转发到 Pipecat runner。

本阶段完成时，本机浏览器应能反复建立和关闭会话，麦克风音频抵达 Pipecat，输出音频可播放，断开后 pipeline 与 PeerConnection 均被回收。建议至少连续测试 10 次连接/断开，确认没有遗留子进程或会话。

### 阶段 C 验证页和控制事件

首期单独增加 `/pipecat-voice.html`，沿用 llmtext 的页面导航和视觉组件。页面提供连接/结束、麦克风静音、当前会话状态、用户识别文本、助手文本、实时语音配置、每轮耗时和错误详情。

推荐 Node API 草案如下。

| 路由 | 方法 | 用途 |
|---|---|---|
| `/api/pipecat/health` | GET | 启动或探测 runtime，返回 ready、版本和诊断信息 |
| `/api/pipecat/sessions` | POST | 接收本轮配置，创建短期会话并返回 sessionId |
| `/api/pipecat/sessions/:sessionId/offer` | POST | 接收 SDP offer，Node 将 offer 与服务端会话配置转到 Pipecat `/api/offer` |
| `/api/pipecat/sessions/:sessionId/offer` | PATCH | 转发该会话的 ICE candidate 更新到 Pipecat `/api/offer` |
| `/api/pipecat/sessions/:sessionId/end` | POST | 结束 PeerConnection 并释放会话配置、pipeline 与音频缓冲 |

创建会话时，浏览器通过同源 POST body 提交本轮选择的供应商配置和必要凭证。Node 只在内存中短期保存会话配置，设置空闲超时并在结束时清除。offer body 只包含 SDP、ICE 关联信息和 sessionId。Node 从内存取出会话配置，通过 loopback 请求填入 Pipecat `request_data`。Node 与 Pipecat 均不得记录原始 body 或 API Key，异常日志只记录脱敏后的错误类型、状态码和关联 ID。API Key 不进入 URL、查询参数、DataChannel 或持久化日志。

SmallWebRTC DataChannel 事件统一采用 JSON 包络，至少支持以下类型。

```json
{
  "type": "user.transcript.final",
  "sessionId": "session-id",
  "turnId": "turn-id",
  "timestamp": 1234567890,
  "data": { "text": "识别后的文本" }
}
```

需要覆盖 `session.state`、`user.transcript.partial`、`user.transcript.final`、`assistant.text.delta`、`assistant.text.final`、`turn.metrics`、`vad.state`、`assistant.interrupted` 和 `session.error`。客户端命令至少支持 `assistant.interrupt` 与 `session.end`。DataChannel 未建立或断开时，UI应显示连接状态，不能把缺少事件误报为模型无响应。

本阶段完成时，页面无需访问 Pipecat 额外端口，状态、转写、助手文本、打断和错误事件都能按 session/turn 关联显示。

### 阶段 D 供应商适配器

| 模块 | 首期实现 | 接入要求 |
|---|---|---|
| LLM | 优先复用 Pipecat 本地 `QwenLLMService`，或接入 llmtext 已支持的 OpenAI-compatible endpoint | 支持流式 token、会话上下文、system prompt、模型参数和取消当前生成 |
| ASR | 先确认所用 DashScope 模型是否提供实时流式接口。可用时实现实时 STT service；首期若复用现有录音文件识别，则在轮次结束后提交完整音频并标记为 batch ASR | 保留现有语言提示、锚定文本、热词等参数映射。记录首个 partial、final transcript 和上游任务耗时。batch 模式单独标示，不计为流式识别 |
| TTS | 实现 CosyVoice 流式 TTS adapter，把返回的音频块及时转换为 Pipecat audio frames | 保留音色、格式、采样率、语速等参数。取消或打断时停止上游任务并丢弃尚未播放的帧 |
| Turn/VAD | 使用 Pipecat lane 内的 VAD/turn processor 与打断控制 | 记录开始说话、轮次结束、误切分、恢复和打断时间。旧 VAD 参数只用于旧链路比较 |

Adapter 统一处理鉴权、超时、取消、上游错误、音频格式校验和指标发出。音频格式必须明确声道数、采样率、采样位宽和帧时长，转换仅发生在 adapter 边界，并记录输入、输出格式。

本阶段完成时，同一会话至少完成多轮 ASR→LLM→TTS，并支持用户打断正在播放的回答。上游超时、断流、空文本和格式错误均能结束当前轮，页面显示可读错误。

### 阶段 E 日志、指标与对照

每轮生成稳定的 `sessionId` 和 `turnId`，统一使用单调时钟测量本地时延，墙上时钟仅用于日志时间戳。记录以下指标。

- WebRTC offer 到连接建立耗时
- 用户开口到首个 partial transcript、final transcript 的耗时
- LLM TTFT、完整输出耗时
- TTS 请求到首个音频帧的耗时
- 浏览器收到首帧到实际首音的耗时
- 用户结束说话到助手首音的端到端时延
- 打断检测到播放停止的时延
- 上游调用耗时、超时、重试、断连和会话清理状态
- VAD 误切分、短句漏检、静音等待和 EoU 决策

日志沿用 `llmtext` 的 `logs` 根目录，新增独立的 `voice-pipecat` 命名空间。每轮 JSON 保存脱敏配置、供应商与模型标识、事件时间线、错误、文本和指标。音频默认不保存，用户明确打开“保存本轮音频”后才写入，并遵循现有日志保留策略。录音文件不得写入系统临时目录。清理测试产生的临时音频和截图，不清理用户主动保存的会话记录。

比较时准备一组固定短句、长句、带停顿句、连续多轮和打断场景。旧链路与 Pipecat 链路尽量使用同一设备、麦克风、网络、ASR/LLM/TTS 模型及音色设置。报告 P50/P95、失败率、分段错误率和人工体验评价。每种链路单独标出流式 ASR 或 batch ASR，确保统计口径清晰。

本阶段完成时，页面和服务端日志能按 session/turn 回放完整事件顺序，诊断不依赖控制台输出。相同测试集可导出旧链路与 Pipecat 的并排报告。

### 阶段 F 回归与验收

**自动检查**

- Node 端配置校验、代理状态码、超时和子进程生命周期测试。
- Python adapter 的音频格式、供应商错误、取消任务和空响应测试。
- DataChannel 事件包络、session/turn 关联和非法消息测试。
- 本机端到端测试覆盖启动、连接、完整对话、打断、断开和重新连接。

**人工测试矩阵**

- Chrome/Edge，允许与拒绝麦克风权限两种场景。
- 安静环境、背景噪声、句中停顿、短句、长句、连续说话和 AI 播放中抢话。
- 播放设备切换、刷新页面、服务进程异常退出、上游请求超时和网络断开。
- `localhost` 本机测试通过后，再验证局域网 HTTPS 与 WebRTC ICE/UDP 连通。麦克风权限和 ICE 网络条件分别记录。

**交付验收**

- 从 `llmtext` 正常启动后可打开 Pipecat 验证页，旧语音页仍能正常使用。
- Pipecat runtime 可独立诊断依赖缺失、启动失败和端口冲突，Node 停止时能回收自己启动的子进程。
- 同一会话支持双向音频、多轮上下文、可靠转写、TTS 播放和打断。
- 日志中的 API Key 已脱敏，关闭音频保存时没有生成录音或回复音频文件。
- 旧链路和 Pipecat 链路使用同一测试集完成对照，开发者提交指标结果和问题清单，用户据此决定是否扩大集成范围。

## 5. 错误处理和运行状态

| 情况 | 页面行为 | 服务端行为 |
|---|---|---|
| Pipecat 依赖未安装 | 显示安装/解释器诊断，旧语音功能可继续使用 | 健康检查返回明确的 unavailable 状态 |
| 端口被占用 | 显示端口及进程启动错误 | 不反复拉起进程，记录一次诊断并允许手动重试 |
| 信令或 ICE 失败 | 显示建立连接失败，保留可导出的错误摘要 | 记录 HTTP 状态和脱敏错误，不记录凭证 |
| ASR/LLM/TTS 超时 | 停止当前轮并允许重新开始 | 取消当前任务，释放音频缓冲与上游连接 |
| 浏览器断开 | UI回到待连接状态 | 取消 pipeline、关闭 PeerConnection、释放 session 资源 |
| Node 退出 | 页面提示服务已结束 | 仅终止本任务启动的 Pipecat 子进程，不影响其他用户进程 |

## 6. 实施检查清单

- [x] 锁定 PyPI `pipecat-ai==1.18.0`，上游 `v1.18.0` commit `8ffe55125d16cd5260fb4decd8cab3857f5b2879`，保留 Pipecat 许可证
- [x] 针对 Windows Python 3.13.12 验证 `runner`/`webrtc` extras 与供应商依赖安装
- [x] 建立独立 Python runtime、锁文件、忽略规则和健康检查
- [x] 以 SmallWebRTC loopback 完成音频与 DataChannel 冒烟测试
- [x] 增加 Node 代理、服务生命周期和同源验证页
- [x] 明确 ASR 实时或 batch 模式并完成 LLM、ASR、TTS adapter
- [x] 完成会话事件、打断、日志脱敏和可选音频保存
- [ ] 完成真实供应商端到端、人工浏览器与音频矩阵、旧链路对照
- [x] 更新 README 的安装、启动、配置和排错说明
- [x] 回收本轮测试环境，保留可重复运行的本机验证脚本

### 2026-12-14 实施补记

使用 Pipecat SmallWebRTC 请求处理器和 WorkerRunner，FastAPI 仅注册本项目需要的信令接口。Node 通过父子进程管道回收 runtime。Paraformer 以轮为单位建立 WebSocket 双工流，支持语言提示和已存在的热词表 ID。录音文件 ASR 的锚定文本不适用于 Paraformer 实时接口。

Chrome 和 Edge 各通过 10 次合成麦克风回环连接与回收。自动测试覆盖浏览器音频、DataChannel、手动打断及权限拒绝提示。已验证 Node 退出后 Pipecat 进程退出。模拟上游覆盖 ASR/TTS 协议、多轮上下文和凭证脱敏。运行步骤和对照报告工具见 [README](../README.md)。测试环境未配置真实供应商凭证，实际供应商成功率、首音和旧链路对照仍待采集。

## 7. 代码定位

- llmtext 服务入口位于 [server.js](../server.js)
- 现有语音页位于 [public/voice.html](../public/voice.html)
- 现有语音页面逻辑位于 [public/voice.js](../public/voice.js)
- VAD 侧车位于 [vad_service/sidecar.py](../vad_service/sidecar.py)
- 当前使用说明和语音日志约定见 [README.md](../README.md)
- Pipecat SmallWebRTC 示例位于 [transports-small-webrtc.py](E:/MyProject/01mk/01stream-voice-chain/pipecat/examples/transports/transports-small-webrtc.py)
- Pipecat SmallWebRTC runner 位于 [run.py](E:/MyProject/01mk/01stream-voice-chain/pipecat/src/pipecat/runner/run.py)
- Pipecat Qwen LLM adapter 位于 [llm.py](E:/MyProject/01mk/01stream-voice-chain/pipecat/src/pipecat/services/qwen/llm.py)
- Pipecat 许可证位于 [LICENSE](E:/MyProject/01mk/01stream-voice-chain/pipecat/LICENSE)



