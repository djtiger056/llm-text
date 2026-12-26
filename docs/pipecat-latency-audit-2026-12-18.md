# Pipecat 实时语音延迟审计 · 2026-12-18

**范围**：`01llmtext` 本地 `main`，`929cf3c`；主审 `/pipecat-voice.html` 的 ASR → LLM → TTS 通话，另列旧 `/voice.html` 的差异。第 1–4 节是改动前的历史审计，数字来自仓库现存日志，不代表生产、远程设备或当前某个用户配置。第 5 节记录随后新增的无计费诊断及 Breeze 保留方案。

## 一眼看懂

```text
建连：点击 → 麦克风授权/启动 → Node 创建会话/启动 Python → SDP/ICE/DTLS → DataChannel 就绪
每轮：麦克风 → WebRTC 上行 → Silero 开口确认 → 流式上传 ASR（与说话重叠）
          实际说完 → VAD 闭口确认 → ASR 尾包/最终文本 → 条件性 EoU → LLM 首字
                  → 首个可合成片段（Breeze 等整段正文）→ TTS 上游首 PCM
                  → 应用预缓冲/排队 → WebRTC 下行 → 浏览器/设备实际出声
抢话：实际开口 → 严格 VAD → ASR 有效词 → 服务端取消/清队列 → 设备旧音停止
```

**优先看三件事**：① `650 ms` 停说确认藏在现有首音指标的起点之前；② Breeze 的 WS 是**音频实时下行**，现有编排并不边生成文字边合成，且会再做预缓冲；③ 几秒的长尾得按上游路由查，不能用改 WebRTC 打包抵消。建议先开一轮受控 A/B：停说 `650 / 500 / 450 ms`；Breeze 缓冲保留 balanced 作基线，将 fast 仅作实验；另用 Qwen-Audio SSE 做端到端参照。

## 1. 历史耗时：每个环节是多少

来源：`logs/voice-pipecat` 的 258 条服务端轮次（2026-12-15 至 12-17 UTC）。其中 246 条 live：189 `ok`、23 `interrupted`、20 `error`、8 `disconnected`、6 `ignored`。175 条为成功语音且有停说至首 PCM；下表主体用有细分字段的 104 条成功语音、22 个会话（均为 12 月 17 日 UTC），百分位采用最近秩。成功轮指标不代表失败/中断体验。每行各自取百分位，**不能把各行的 P50/P95 加起来**。

| 链路段 | P50 | P95 | N | 看数时注意 |
|---|---:|---:|---:|---|
| Python 收到 offer → 服务端连接事件 | 345 | 462 | 39 会话 | 对 175 条成功语音所涉会话去重；不含麦克风授权和 Runtime 冷启动 |
| 实际说完 → VAD 确认停说 | — | — | — | 配置 650 ms，不是实测墙钟；音频窗口、门限、噪声、队列影响判定 |
| ASR 启动 → 上游 task-started | 239 | 416 | 104 | 与用户说话重叠；用于诊断首 partial / 抢话，不全算入停说后等待 |
| VAD 开口确认 → ASR 首 partial | 406 | 783 | 104 | 不是物理开口 → partial；仍不含 VAD 开口确认 |
| VAD 确认停说 → ASR 最终文本 | 235 | 524 | 104 | 最大 1,931 ms；包含尾包、finish、ASR final/本地读到结果 |
| ASR 最终文本 → LLM 开始 | 0 | 0 | 104 | 有条件 EoU；全成功语音中带该字段 113 条，仅 1 条非零 589 ms |
| LLM 请求 → 首个可见正文 delta | 469 | 1,484 | 104 | 最大 6,829 ms；包含新客户端网络连接、上游排队、推理与 SSE |
| 首个正文 delta → 首段 TTS 文本可用 | 147 | 398 | 104 | 逐轮相减求百分位；量的是等分句或 Breeze 等全文，不包含实际提交线路 |
| 首段 TTS 文本可用 → 首 PCM 推入服务端管线 | 1,280 | 2,906 | 104 | 包含 TTS 建连/首 PCM/预缓冲；下三行是拆分，不是额外再加 |
| Breeze 可用连接等待（仅有字段） | 0 | 205 | 49 | 最大 805 ms；未就绪可能切 HTTP；这是临场等待，不是背景预热总耗时 |
| TTS 文本交付路径起点 → 上游首 PCM | 852 | 2,349 | 104 | 应用埋点，不是供应商纯推理；最大 4,650 ms |
| 上游首 PCM → 首 PCM 推入服务端管线 | 340 | 872 | 104 | 最大 1,833 ms；混合路由，Breeze WS 同口径 440 / 966 ms |
| **VAD 确认停说 → 服务端首 PCM** | **2,412** | **4,356** | **104** | 最大 9,573 ms；不是用户听到声音 |
| **加上配置中的 650 ms（粗估，不是实测）** | **3,062** | **5,006** | **104** | 仍不含浏览器硬件实际首音，也未实测 VAD 音频到达与判断偏移 |
| 服务端首 PCM → 浏览器检测音频 / 实际扬声器出声 | — | — | — | 浏览器浏览页可导出检测事件，但本地 258 条服务端 JSON 全部不含该事件 |

**TTS 路由对照**（175 条成功语音，包含不同代码时期；其余 11 条未记录路由。未控制模型、音色、回复长度、配置或网络，不是同条件跑分）：

| 实际路由 | N | VAD 停说 → 服务端首 PCM P50 / P95 | TTS 文本 → 上游首 PCM P50 / P95 | 上游首 PCM → 管线首 PCM P50 / P95 |
|---|---:|---:|---:|---:|
| Qwen-Audio SSE | 20 | 1,629 / 2,359 | 775 / 966 | 0 / 0 |
| Breeze 实时 WS | 100 | 2,236 / 4,731 | 629 / 1,122 | 431 / 966 |
| Breeze HTTP | 35 | 3,288 / 4,872 | 1,535 / 2,765 | 386 / 757 |
| Breeze WS 建连回退 HTTP | 9 | 4,707 / 8,499 | 1,770 / 4,650 | 375 / 831 |

同一批新版样本中，LLM 完整文本 P50/P95 为 768/6,020 ms，TTS 环节到应用结束为 4,355/12,146 ms，实际提交到管线的音频内容长度为 2,960/10,462 ms；三者不是可相加的延迟，前两项可能受消费节奏影响。另有 14 条成功文字轮，服务端收到文字→首 PCM P50/P95 为 1,501/4,355 ms，仅作隔离参考。

Qwen 的 `0` 表示首个上游块在记录精度内已满足输出条件，不是浏览器零缓冲。CosyVoice 没有这一批样本。Breeze WS 限定 47 条新版细分记录后，停说 → 首 PCM 为 2,140 / 3,254 ms；其中等完整文字在首 delta 后实际多等了 159 / 460 ms，最长 637 ms。Breeze WS 历史 fast 档仅 4 条、来自 1 个会话，4 条均有**服务端估算重缓冲**；balanced 为 21/87，stable 为 0/9。不能据此比较档位质量，但不该无验证地把 fast 设默认。

## 2. 全链路问题与可动的地方

| 位置 | 已确认的等待/盲区 | 建议与风险 |
|---|---|---|
| **点击 → 通话就绪** | 浏览器等 `getUserMedia` 后才 POST 创建会话，再创建 PeerConnection/offer；Node 新会话要 health，冷启动拉 Python，每 150 ms 轮询，约 15 s 启动预算。Python 收 offer 后才开始现有计时。 | 拆 `mic_permission / create_session / runtime_cold_or_warm / offer / ICE / DC ready / input ready`；用户进工作台预热或点连接时将 Runtime 预热与麦克风请求并行。预热 Runtime 不等于提前调用计费供应商。热会话不必动，除非数据表明 health 成本大。 |
| **麦克风、WebRTC 上行、VAD** | 浏览器 AEC/降噪/可选 AGC；采集、编解码、重采样、音频帧队列及 VAD 推理耗时均未拆。每个 PCM 窗口算 RMS + Silero，没看到重复两次推理。正常开口确认 280 ms；播放中更严且默认至少 320 ms，不是 280+320。未确认前有约 480 ms pre-roll，不是固定额外等待；ASR 此时还没启动。闭口默认 650 ms，从符合静音条件起算。 | 闭口先试 500/450 ms，配置差 150/200 ms；看句中截断/续说、噪声与短句。不要直接改到最小值。按近端音频或已知测试尾点测 VAD 决策实际耗时。开口 280 ms 后续再调，主要影响首 partial 和抢话；AEC 不要为降延迟默认关闭。 |
| **ASR 建连、发包、final** | 每段新建 WS，等 `task-started` 后推积攒音频；常规包 100 ms，实时途中有凑包等待，但停说立即刷小尾包，不应给每轮固定加 100 ms。`asrConnectMs` 混合握手和 task ack；ASR final 限制是 VAD 停说后 2.5 s，不是每轮固定等待。续说新段虽立即收音，但 `transcribe_turn` 串行读取段，前段未了可能延迟后段云端识别。 | 拆 `WS open / task-started / 首 PCM 发出 / finish-task / 上游 final / 本地采纳`。供应商允许才评估预热下个任务、会话级 WS 或更小发包；先算空闲成本/并发限制。先测连续续说才值得改并行发送，控制顺序和上下文。 |
| **ASR 文件回退、EoU** | 文件回退不是常规快路径；满足错误类型和约 1.2 s 有声门槛才走，Python→Node→上传凭证/上传/提交/300 ms 起步轮询（递增至 1.2 s）/下载结果；Python 总预算 12 s。本批 0 条回退。EoU 只对明显没说完的文本等，从闭口确认点算 900 ms 窗口，和 ASR final 等待部分重叠，不是每轮额外 900 ms。 | 将回退纳入单独失败/长尾统计。若通话目标比回退成功率重要，可对回退开关/预算做实验；不要为好看的报表隐藏失败。固定停说时间先单变量验证，再尝试稳定 ASR final + 自适应闭口。 |
| **LLM TTFT / 文本可合成** | 每轮新建并关闭 `AsyncOpenAI`，无跨轮 HTTP 连接复用；长系统提示词、历史（默认 8 轮）、思考参数、供应商/中转排队可能拖慢，但本地日志不能分摊。Breeze 只在 LLM 流结束后交付文本；Qwen/CosyVoice 默认首段按 4/14 字符级边界、后续 8/40，按配置软分隔，可先合成；无 Pipecat 空闲 flush，首段无合适边界时等更多 token 或 EOS。 | 首先会话级复用 LLM HTTP 客户端，区分会话首轮/后续轮，按 provider/model/endpoint 的脱敏标识、历史长度、思考档分组。通话提示词鼓励首句短且有用。仅对短句，无需把首段切得特别小；可 A/B 可控的首段 idle flush，录音验语义与韵律。统计真实请求预算，不把 `max_tokens` 当实际输出。 |
| **Breeze 第一段开始得晚** | 连接时和轮次开始已预热并能复用 WS；完整文本才分组并发到 WS，不能把“实时 WS”理解成 LLM→TTS 增量。未就绪最多临场再等 0.8 s；预热预算 9 s，连接过期或节流可回退。个性化语速/音量非默认时从一开始就走 HTTP；HTTP 长文分片串行。 | 保住可复用 WS，明确实际路由和回退原因、预热三段（session POST / WS connect / ready）。不把 0.8 s 一律取消，否则可能更频繁落到慢 HTTP。确认上游协议支持后做**增量首个自然短语 → TTS**试验，保留情绪标签、韵律、末句与抢话；不要在可能已提交合成后盲目再发 HTTP。 |
| **Qwen-Audio、CosyVoice** | Qwen 每轮新建 HTTP 客户端、复用仅限轮内，分段 POST SSE 串行；如果 SSE 只有音频 URL，当前等响应结束后再 GET。LLM 迭代由合成拉动，慢合成/播放节流可推迟后续消费，`llmTotalMs` 不能直接当供应商完整生成。CosyVoice 单轮 WS，首段文本准备好后才握手，等待 task-started 再送文本。 | Qwen 优先跨轮复用连接和补每分段首包/段间空白；有证据再加有限队列重叠后续准备，保证顺序/不独自扩大计费。区分 `inline_sse` 与 `url_download`。CosyVoice 可验证握手是否与 LLM 首段并行，但先取得基线。 |
| **TTS → 播放首包 / 中途连续性** | Breeze 起播/欠载再缓冲 fast 160/300、balanced 500/600、stable 650/750 ms，单位是**待播放的音频长度**，不是固定墙钟等待；尾包不足会在 EOS 放行。非 Breeze 聚 40 ms、传输配置 20 ms，应用限产出领先约 350 ms，非每轮首音强制等待 350 ms。`play_audio` 的节流与上游迭代在同一消费链，流尾和段间耗时可能混入应用节拍。 | 测首块 PCM 大小、到包间隔、队列深度、首包目标达成时间；试起播 250–350 ms、再缓冲先保持保守；只有在同时改善/不劣化断续、抢话才考虑自适应。40 ms 改小是低优先级，等传输证据。可把生产者与按序消费用有界队列解耦，把积压和生成速度拆开。 |
| **WebRTC 下行 → 浏览器 → 扬声器** | 页面显示的 RTT、RTP jitter、累计丢包不是播放等待。服务端 `assistant.audio.first` 在推 PCM 给传输之前发出；浏览器 DataChannel 收 marker 后才用 rAF + 0.007 幅值阈值检查远端媒体流，不保证与 RTP 到达顺序一致；静音前导、背景页、旧轮残音、autoplay/设备输出都可能使标记偏离听感。 | 看实际缓冲增量 `ΔjitterBufferDelay / ΔjitterBufferEmittedCount`（支持才取）、concealed samples、音频播放状态/输出设备，联动 runtime 队列。用有已知结束点的测试录音 + 回采/回录端到端校准；前后端各用单调时钟，未做对时不要跨机器相减。 |
| **抢话后旧音停止** | 严格 VAD 后还等非空非语气词的已提交段、持续 partial，或最终文本；取消后清服务端队列，但浏览器已收的音频可能继续响。服务端发送中断帧后仍 await 旧 job 收尾，包含 WS/ASR 清理和最多 250 ms 输出停止保护等待；部分操作在输入锁内，可能影响新轮接管。仅 2 条语音确认耗时样本、3 条服务端停止样本，不作体验分位。 | 分开显示“人开口→开始压低旧音”“人开口→旧音真停”“人开口→新轮首音”；实验本地临时压低后恢复，真正取消仍靠识别证据，避免噪声误打断。将不影响正确性的旧资源收尾移出新轮关键路径，不能因此留下跨轮音频或在途计费请求。 |
| **运行开销、并发、失败** | Python 事件循环同步写 JSON/可选 WAV，并扫目录、`stat` 排序、淘汰保留轮次；四会话共享 runtime，磁盘忙时可能拖下一轮或其他会话。浏览器按动画帧合并事件但重渲染轮次区；每 token 的 DataChannel/日志开销、多轮 DOM 和波形在低端机未量。20 个 live `error`（12 ASR、5 TTS、3 LLM）；连接/上游超时是上限，不能算固定耗时。 | 关注事件循环 lag、日志写耗时、队列高水位、浏览器长任务、并发下 P95；日志改有限后台写队列并按批清理，调试 WAV 默认关闭。不急着去掉波形；先比较页面诊断开/关。异常与失败记录阶段和耗时，不只看 successful P95。 |

## 3. 工作台怎么改最有用

1. **把主卡分成三个明确终点**：`真实停说→服务端首 PCM`（没有录音尾点就写未测）、`VAD 确认→服务端首 PCM`、`浏览器停说事件→远端音频检测`；再单列 `真出声（回采）`，拿不到不填 0。不把 `ttsTotalMs` 当纯合成；它在应用播放调度链结束后标记，`assistantPcmMs` 是内容音频长度。`totalMs` 从 VAD 开口确认或收到文字计起，含用户说话和收尾。
2. **每轮瀑布图补时间点**：物理/测试语音尾点 → VAD 决策 → ASR finish 发出/上游 final/采纳 → LLM 请求/首 delta → 首段可用 → TTS 请求真正发出/WS ready → 第一块 PCM/缓冲跨过门槛 → 第一个媒体帧送出 → 浏览器收到/检测到音 → 回采响声。保留各时钟域，不直接相减 DataChannel 与 RTP 两条路径上的不同时间戳；队列和并行阶段画重叠。
3. **分组而不是只看一轮**：语音/文字/回环、首轮/后续轮、同模型同音色、按 TTS route 和 warm/reused/fallback、Breeze 缓冲档位、回复字数或音频长度、并发数。卡片给 N/P50/P95/失败率，同时给断续率、误切率、漏打断/误打断。页面可导出事件 JSON，服务端已有按 `turnId` 的轮次 JSON；现有 `scripts/compare-voice.mjs` 已能匹配两者，但还不汇总详细分段，可在其上扩展。

### 可马上验证的顺序

- **基线与隔离**：同设备、同网、同上游配置和脚本；跑 WebRTC 回环（隔离媒体路径但仍含 VAD/回环整段等待）、文字+只跑文本（LLM）、文字+TTS（绕开麦克风/ASR）、完整通话。分别标记冷/热；不要把四种指标直接相减当精确分摊。
- **A/B 1**：仅改停说 `650/500/450 ms`，每个档位用相同短问句、句中停顿、长句、噪声和抢话材料，先做每组 20–30 轮看方向；发布前扩大样本验证 P95。主要验真实停说到首音和误切率，不用当前从 VAD 确认才起跑的数评价收益。
- **A/B 2**：Breeze 保同音色与路由，只改缓冲；先保留 balanced，fast 作对照，代码试验 250–350 ms 起播。验首音、断续、抢话旧音尾巴；供应商对比另外跑，不当作缓冲 A/B。
- **结构性方案**：如果 Breeze 必须保留，优先增量首段 + 会话级 HTTP 复用；测得消费反压和段间空白后，再拆有界队列。如果 Qwen 音色可接受，先做现有 Qwen-Audio SSE 配置对照，决策成本低于改协议。

## 4. 旧语音对话台（不要和 Pipecat 混算）

旧免提是浏览器 `ScriptProcessor(2048)` 和重采样，经 WS 发给 VAD sidecar；ASR 可用流式或停说后文件转写；文件模式经过上传/提交/轮询/下载。旧 EoU 有独立语义规则与续说等待：不完整分支配置额外 1.5 s，勿把它当 Pipecat 的 900 ms。回复走 Node `/api/pipeline/run` 的 SSE；已有空闲 flush 与分句 TTS 并发，后句先出音仍需等前句有序输出。浏览器 PCM 分块转换为 `AudioBuffer` 并提前排程，压缩音频另有解码；旧 `firstAudibleAt` 是计划播放时间。要做旧/新公平对比，旧版至少将 streaming 与 batch 分组，不与 Pipecat 的首 PCM 或实际扬声器首音混为一谈。

## 代码定位

- [浏览器建连、首音探针和展示](../public/pipecat-voice.js#L496)、[WebRTC 统计和波形](../public/pipecat-monitor.js#L204)、[工作台参数与卡片](../public/voice.html#L690)
- [Node Runtime 启动/信令](../pipecat-runtime.js#L242)、[Python offer](../voice_runtime/pipecat/app.py#L73)、[VAD 算法](../voice_runtime/pipecat/speech_input.py#L21) / [门控状态机](../vad_service/vad_engine.py#L144)
- [ASR 与 EoU](../voice_runtime/pipecat/bot.py#L414)、[抢话清队列](../voice_runtime/pipecat/bot.py#L350)、[合成编排](../voice_runtime/pipecat/bot.py#L519)、[应用预缓冲与下行](../voice_runtime/pipecat/bot.py#L657)
- [ASR / CosyVoice 双工](../voice_runtime/pipecat/providers.py#L135)、[Qwen-Audio](../voice_runtime/pipecat/providers.py#L315)、[Breeze 暖连接](../voice_runtime/pipecat/providers.py#L597)、[LLM 请求](../voice_runtime/pipecat/providers.py#L777)、[计时与持久化](../voice_runtime/pipecat/events.py#L57)
- [旧浏览器播放器](../public/voice.js#L1079)、[旧 TTS 队列](../server.js#L3604)、[文件 ASR 轮询](../server.js#L5023)、[对照脚本](../scripts/compare-voice.mjs)


## 5. 保留 Breeze：官方协议与后续实验

已确认不改 VAD、Breeze 音色、等正文结束后交付、现有分组、路由或起播/再缓冲。上文的换 TTS 或改 VAD 只是原审计中的对照建议，不是当前实施方案。

- **官方推荐缩短等待但不拆独立 TTS 请求的方式**：[Realtime Text to Speech](https://docs.breezeblue.ai/guides/realtime-text-to-speech)、[Streaming](https://docs.breezeblue.ai/concepts/streaming) 与 [Realtime Character Response](https://docs.breezeblue.ai/guides/realtime-character-response) 区分同一连接的会话和一次合成轮次。可在同一个 `turn.start` / `turn.end` 内 `text.append` 完整文本片段，在稳定的句子/短语边界用 `text.flush`；`turn.end` 结束输入并合成剩余文本。首个候选句后的增量继续追加，仍是一个 turn，不能把每个 token、情绪标签半截或孤字直接 flush。
- **仓库与官方机制的差距**：当前 Breeze WS 长回复的常见情况已经是在同一个 turn 内对自然分组 flush；短回复通常一次 append 后 end。`sentences()` 仍等 LLM 正文结束，才给 `_breeze_turn` 文本。机会是**更早提供一个有足够上下文的首段**，而不是把现有流程改回每段一个请求。HTTP / 超过会话单轮字数限制的切分不具备这个相同 turn 条件。保持整段基线，拿同一批已生成的回复在同一 turn 内比较不 flush、只在第一个完整句后 flush 一次、以及当前的自然分组，确认问题出现在独立请求还是同 turn 的 flush；仅在听感和连续性都合格时再实验提前第一次 flush，之后尽量少断点。不把这个方向当已解决。
- **听感边界**：文档称不自然边界可能损害韵律，但未承诺同 turn 内数次 flush 的响度与情绪恒定。现有「合成指令」可在不改音色下试较温和的基线，例如“自然接话，有情绪但整体响度平稳，不突然抬音，不刻意加重后半句”；[Voice Instruction Prompting](https://docs.breezeblue.ai/guides/voice-instruction-prompting) 建议写清情绪强度上限，并与输入语言一致。A/B 时可以优先减少容易制造突变的[音频标签](https://docs.breezeblue.ai/guides/audio-tags)，但不自动改标签。`guidance_scale`、`use_speaker_boost` 不是响度锁或跨分段一致性保证；HTTP `volume` 只是振幅倍率，不是响度归一化；不要用每块独立归一化治疗不连续，否则可能带来响度泵动。听测保持音色、语速、响度、播放缓冲和文本一致，记录首音、断续、响度跳变及情绪一致性。想区分合成和播出问题，可在同一版本先听上游 PCM：源音已跳变就查文本分组和指令，源音连贯而通话断续才查预缓冲、包间隔和浏览器播放。

### 新增诊断（不改发包或播放策略）

实时语音页右侧显示服务端耗时瀑布与浏览器探针，展开「建连、WebRTC 与播放」可见冷/热 Runtime、麦克风和 offer 耗时等。「近 120 轮耗时统计」是本页内存数据，按路由/缓冲、首轮/Runtime、回退或字数切换，语音/文字/回环始终分开。N 和 P50/P95 仅用有该指标的成功轮；失败是错误和已知意外断开，不含中断或忽略。

- 静音候选是**服务端 VAD 首次见到当前收尾静音窗**。服务端同时记录静音 PCM 长度和单调时钟到决策/首 PCM；都不是物理说完时间。ASR `finish-task` 发起到上游 `task-finished` 独立于采用最终文本；续说段的起止不跨段拼接。
- WS 提交指标始于客户端第一次将文本交给 socket；Breeze 另有第一次 `text.flush` / `turn.end` 到上游 PCM。如果 Breeze 实时回包带 `audio.started.ttfa_ms`，再单列其从收到 `turn.start` 到首音的服务端口径，不和本地指标硬减。HTTP 记客户端请求发起，不把它当成网络包时间或供应商纯推理时间。
- Pipecat 输出侧开始不是 RTP 真发出；浏览器首帧 marker 到音频探针也是独立口径。近期抖动缓冲用 [WebRTC Stats](https://www.w3.org/TR/webrtc-stats/#dom-rtcinboundrtpstreamstats-jitterbufferdelay) 同音频流相邻采样的 `ΔjitterBufferDelay / ΔjitterBufferEmittedCount`，不支持/无新样本时留空。真实说完到真实扬声器出声仍需要带已知语音尾点的测试录音和音频回采。本次没有加自动录音、也不跨时钟硬减。


## 6. 抢话后优先保住 Breeze WS

上一批实测的 9 次 `breeze_setup_wait` 回退中，6 次紧跟抢话、3 次是新会话首轮。这次先处理抢话：仍立即取消本地生产并清播放；后台读取旧轮已经排队的终结事件，旧轮仍在生成时发 `turn.cancel`。只在边界确定、连接健康时复用，并等新轮自己的 `audio.started` 才接收 PCM，防止旧音频串进来。取消/终结不明确则关闭旧连接，后台预热同一音色的新连接。单次恢复使用现有的连接管理，不重放中断轮，也不改变 800 ms 就绪预算、VAD、正文交付、Breeze 参数和起播缓冲。

重启本地 Runtime 后，固定音色，比较连续聊天与「AI 正在读 → 插话 → 听下一句」。在「近 120 轮耗时统计」按 TTS 路由查看，并核对下一轮的 TTS 等待连接、连接是否复用，以及是否有旧音、断续或音色变化。新会话首轮和已经复用但仍慢的起播预缓冲是另外两条路径，这次没有调整。
