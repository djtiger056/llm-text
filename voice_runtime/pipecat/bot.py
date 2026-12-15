"""Pipecat audio pipeline with VAD-driven turns and cancelable provider streams."""

import asyncio
import re
import time
from collections import deque
from contextlib import aclosing

from pipecat.audio.vad.silero import SileroVADAnalyzer
from pipecat.audio.vad.vad_analyzer import VADParams
from pipecat.frames.frames import (BotStartedSpeakingFrame, BotStoppedSpeakingFrame, CancelFrame, InputAudioRawFrame,
                                    InterruptionFrame, TTSAudioRawFrame, VADUserStartedSpeakingFrame,
                                    VADUserStoppedSpeakingFrame)
from pipecat.pipeline.pipeline import Pipeline
from pipecat.pipeline.worker import PipelineParams, PipelineWorker
from pipecat.processors.audio.vad_processor import VADProcessor
from pipecat.processors.frame_processor import FrameDirection, FrameProcessor
from pipecat.transports.base_transport import TransportParams
from pipecat.transports.smallwebrtc.transport import SmallWebRTCTransport
from pipecat.workers.runner import WorkerRunner

from events import Events, Turn
from providers import (ASR_RATE, ProviderError, RealtimeUnavailable, complete, connect_breeze_realtime,
                       create_breeze_realtime_session, recognize, synthesize, synthesize_breeze,
                       synthesize_breeze_realtime)

TTS_LEAD_SEC = 0.35


class Speech:
    def __init__(self, save_audio, pre_roll):
        self.turn = Turn(save_audio)
        self.audio = asyncio.Queue(maxsize=1500)
        for chunk in pre_roll:
            self.add(chunk)

    def add(self, chunk):
        self.audio.put_nowait(chunk)
        self.turn.capture("user", chunk)

    async def frames(self):
        while (chunk := await self.audio.get()) is not None:
            yield chunk


class SentenceSplitter:
    def __init__(self, settings):
        self.settings = settings
        self.pending = ""
        self.first = True

    def clean(self, text):
        if not self.settings.get("keepTags", True):
            text = re.sub(r"</?[a-zA-Z][^>]*>", "", text)
        if self.settings.get("stripMarkdown", True):
            text = re.sub(r"\[([^]\n]+)\]\([^)]+\)", r"\1", text)
            text = re.sub(r"(?m)^\s*(?:#{1,6}\s+|>\s+|[-*+]\s+)", "", text)
            text = re.sub(r"[`*_~]", "", text)
        return text.strip()

    def feed(self, delta):
        self.pending += delta
        while self.pending:
            minimum = self.settings.get("firstMin", 4) if self.first else self.settings.get("minLen", 8)
            maximum = self.settings.get("firstMax", 14) if self.first else self.settings.get("maxLen", 40)
            boundary = None
            for match in re.finditer(r"<[^>]*>?|[\s\S]", self.pending):
                end = match.end()
                token = match.group()
                if token.startswith("<") and not token.endswith(">") and end < 300:
                    break
                if end >= maximum or (end >= minimum and token in "。！？.!?；;\n") or (
                    self.settings.get("soft", True) and end >= max(minimum, self.settings.get("softMin", 10))
                    and token in "，、,:："
                ):
                    boundary = end
                    break
            if boundary is None:
                return
            chunk = self.clean(self.pending[:boundary])
            self.pending = self.pending[boundary:]
            if chunk:
                self.first = False
                yield chunk


class VoiceTurns(FrameProcessor):
    def __init__(self, config, events):
        super().__init__()
        self.config = config
        self.events = events
        self.pre_roll = deque(maxlen=12)  # ~240 ms at SmallWebRTC's 20 ms input cadence
        self.speech = None
        self.active = None
        self.job = None
        self.history = []
        self.timer = None
        self.lock = asyncio.Lock()
        self.output_turn = None
        self.output_stopped = asyncio.Event()
        self.output_stopped.set()

    async def process_frame(self, frame, direction):
        await super().process_frame(frame, direction)
        if isinstance(frame, InputAudioRawFrame) and direction == FrameDirection.DOWNSTREAM:
            if frame.sample_rate != ASR_RATE or frame.num_channels != 1 or len(frame.audio) % 2:
                self.events.send("session.error", {"stage": "input", "code": "invalid_pcm"}, self.active)
                return
            async with self.lock:
                if self.speech:
                    try:
                        self.speech.add(frame.audio)
                    except asyncio.QueueFull:
                        await self.stop_input()
                self.pre_roll.append(frame.audio)
        elif isinstance(frame, VADUserStartedSpeakingFrame) and direction == FrameDirection.DOWNSTREAM:
            async with self.lock:
                if not self.speech:
                    if self.config.get("vad", {}).get("bargeIn", True):
                        await self.interrupt("vad")
                    elif (self.job and not self.job.done()) or not self.output_stopped.is_set():
                        return
                    speech = Speech(self.config["saveAudio"], self.pre_roll)
                    self.speech = speech
                    self.active = speech.turn
                    self.events.send("vad.state", {"state": "speaking", "decision": "silero"}, speech.turn)
                    self.job = asyncio.create_task(self.respond(speech))
                    self.timer = asyncio.create_task(self.input_limit(speech))
        elif isinstance(frame, VADUserStoppedSpeakingFrame) and direction == FrameDirection.DOWNSTREAM:
            async with self.lock:
                await self.stop_input()
        elif isinstance(frame, BotStartedSpeakingFrame) and direction == FrameDirection.UPSTREAM:
            self.output_stopped.clear()
        elif isinstance(frame, BotStoppedSpeakingFrame) and direction == FrameDirection.UPSTREAM:
            self.output_stopped.set()
            if self.output_turn and "interrupt" in self.output_turn.marks:
                self.output_turn.mark("outputStopped")
            self.output_turn = None
        elif isinstance(frame, CancelFrame):
            async with self.lock:
                await self.abort()
        await self.push_frame(frame, direction)

    async def input_limit(self, speech):
        await asyncio.sleep(25)
        async with self.lock:
            if self.speech is speech:
                await self.stop_input("limit")

    async def stop_input(self, reason="silero"):
        if self.speech:
            speech, self.speech = self.speech, None
            speech.turn.mark("speechEnd")
            self.events.send("vad.state", {"state": "quiet", "decision": reason}, speech.turn)
            if self.timer and self.timer is not asyncio.current_task():
                self.timer.cancel()
            self.timer = None
            # Leave space for the sentinel even if input overran the bounded queue.
            if speech.audio.full():
                speech.audio.get_nowait()
            speech.audio.put_nowait(None)
            self.pre_roll.clear()

    async def abort(self):
        if self.timer:
            self.timer.cancel()
            self.timer = None
        self.speech = None
        if self.job and not self.job.done():
            self.job.cancel()
            await asyncio.gather(self.job, return_exceptions=True)
        self.job = None

    async def interrupt(self, source):
        turn = self.active
        if not turn or (not self.job and not self.output_turn):
            return
        if turn is not self.output_turn and (not self.job or self.job.done()):
            return
        turn.mark("interrupt")
        self.events.send("assistant.interrupted", {"source": source}, turn)
        # Pipecat clears queued output using its native interruption frame.
        await self.push_frame(InterruptionFrame())
        await self.abort()
        self.output_turn = None

    async def command(self, message):
        if (not isinstance(message, dict) or set(message) != {"type", "sessionId"}
                or message["sessionId"] != self.events.session_id
                or message["type"] not in ("assistant.interrupt", "session.end")):
            return None
        if message["type"] == "assistant.interrupt":
            async with self.lock:
                if not self.speech:
                    await self.interrupt("manual")
        return message["type"]

    async def emit_audio(self, turn, audio, sample_rate):
        if not audio or len(audio) % 2:
            raise ProviderError("invalid_pcm")
        if "audio" not in turn.marks:
            turn.mark("audio")
            self.events.send("assistant.audio.first", {}, turn)
        self.output_turn = turn
        turn.capture("assistant", audio)
        await self.push_frame(TTSAudioRawFrame(audio=audio, sample_rate=sample_rate, num_channels=1))

    async def respond(self, speech):
        turn = speech.turn
        status = "ok"
        stage = "asr"
        session_task = None
        try:
            async with asyncio.timeout(self.config.get("asr", {}).get("timeoutSec", 90) + 90):
                if self.config["mode"] == "loopback":
                    audio = bytearray()
                    async for chunk in speech.frames():
                        audio.extend(chunk)
                    self.events.send("user.transcript.final", {"text": "[回环音频]"}, turn)
                    for start in range(0, len(audio), 640):
                        await self.emit_audio(turn, bytes(audio[start:start + 640]), ASR_RATE)
                        await asyncio.sleep(0.02)
                    return
                turn.mark("asrStart")

                def partial(text):
                    turn.mark("partial")
                    self.events.send("user.transcript.partial", {"text": text}, turn)

                async with asyncio.timeout(self.config["asr"].get("timeoutSec", 90)):
                    user_text = await recognize(self.config["asr"], speech.frames(), partial)
                turn.mark("final")
                self.events.send("user.transcript.final", {"text": user_text}, turn)
                context = [*self.history, {"role": "user", "content": user_text}]
                stage = "llm"
                turn.mark("llmStart")
                tts_cfg = self.config.get("tts", {})
                # 官方建议实时对话用 stream-input WebSocket：一条连接承载整轮文本，
                # 按句 flush，避免每句一次 HTTP 请求首包延迟叠加造成句间停顿。
                # 会话创建与 LLM 并行，放在关键路径之外；speed/volume 仅 HTTP 支持。
                if (not self.config.get("skipTts") and tts_cfg.get("provider") == "breeze"
                        and tts_cfg.get("rate", 1) == 1 and tts_cfg.get("volume", 1) == 1):
                    session_task = asyncio.create_task(create_breeze_realtime_session(tts_cfg))
                if self.config.get("skipTts"):
                    async for _ in self.sentences(turn, context):
                        pass
                    return
                sample_rate = self.config["tts"]["sampleRate"]
                # Pull the first sentence before opening TTS to measure the stages independently.
                chunks = self.sentences(turn, context)
                async with aclosing(chunks):
                    first = await anext(chunks, None)
                    if not first:
                        raise ProviderError("empty_llm")
                    stage = "tts"
                    turn.mark("ttsStart")

                    async def text_source():
                        yield first
                        async for chunk in chunks:
                            yield chunk

                    stream = None
                    if session_task is not None:
                        try:
                            session = await session_task
                            socket = await connect_breeze_realtime(session)
                        except RealtimeUnavailable:
                            socket = None
                        if socket is not None:
                            stream = synthesize_breeze_realtime(self.config["tts"], socket, text_source())
                    if stream is None:
                        maker = synthesize_breeze if self.config["tts"].get("provider") == "breeze" else synthesize
                        stream = maker(self.config["tts"], text_source())

                    playback_start = None
                    emitted = 0.0

                    async def emit_paced(pcm, sample_rate):
                        nonlocal playback_start, emitted
                        # Pipecat 的输出 transport 自己按实时节奏消费音频，这里不能再按
                        # 「发 100ms 睡 100ms」去卡生产者，否则输出队列周期性断粮，
                        # 每 100ms 掉一拍，听感就是持续卡顿/爆音。
                        # 改成只允许领先真实播放 TTS_LEAD_SEC：既留抖动缓冲，又限制打断积压。
                        step = max(2, sample_rate * 2 // 25)  # 40ms
                        step -= step % 2
                        for start in range(0, len(pcm), step):
                            piece = pcm[start:start + step]
                            if not piece:
                                continue
                            await self.emit_audio(turn, piece, sample_rate)
                            emitted += len(piece) / (2 * sample_rate)
                            if playback_start is None:
                                playback_start = time.monotonic()
                            ahead = playback_start + emitted - time.monotonic()
                            if ahead > TTS_LEAD_SEC:
                                await asyncio.sleep(ahead - TTS_LEAD_SEC)

                    async with aclosing(stream) as audio:
                        async for pcm in audio:
                            await emit_paced(pcm, sample_rate)
                    turn.mark("ttsDone")
                    if "audio" not in turn.marks:
                        raise ProviderError("empty_audio")
        except asyncio.CancelledError:
            status = "interrupted" if "interrupt" in turn.marks else "disconnected"
            raise
        except Exception as error:
            status = "error"
            if isinstance(error, ProviderError):
                code = error.code
                if code.startswith('llm_') or code == 'empty_llm':
                    stage = 'llm'
            elif isinstance(error, TimeoutError):
                code = "timeout"
            else:
                code = "upstream_failure"
            self.events.send("session.error", {"stage": stage, "code": code}, turn)
            if self.speech is speech:
                await self.stop_input("error")
        finally:
            if session_task is not None:
                if not session_task.done():
                    session_task.cancel()
                await asyncio.gather(session_task, return_exceptions=True)
            if status == 'interrupted' and not self.output_stopped.is_set():
                try:
                    await asyncio.wait_for(self.output_stopped.wait(), 0.25)
                except TimeoutError:
                    pass
            self.events.finish(turn, status)

    async def sentences(self, turn, context):
        parts = []
        splitter = SentenceSplitter(self.config.get("split", {}))
        try:
            async with aclosing(complete(self.config["llm"], context)) as stream:
                async for delta in stream:
                    parts.append(delta)
                    turn.mark("delta")
                    self.events.send("assistant.text.delta", {"text": delta}, turn)
                    for sentence in splitter.feed(delta):
                        yield sentence
        except asyncio.CancelledError:
            raise
        except Exception as error:
            raise ProviderError("llm_timeout" if isinstance(error, TimeoutError) else "llm_failure") from None
        text = "".join(parts).strip()
        if not text:
            raise ProviderError("empty_llm")
        turn.mark("llmFinal")
        self.events.send("assistant.text.final", {"text": text}, turn)
        memory = self.config.get("memoryTurns", 8)
        self.history = [*context, {"role": "assistant", "content": text}][-2 * memory:] if memory else []
        final = splitter.clean(splitter.pending)
        if final:
            yield final


async def run_bot(connection, session_id, config, signal_start):
    events = Events(connection, session_id, config, signal_start)
    transport = SmallWebRTCTransport(connection, TransportParams(audio_in_enabled=True, audio_out_enabled=True,
                                                                audio_out_10ms_chunks=2))
    settings = config.get("vad", {})
    vad = VADProcessor(vad_analyzer=SileroVADAnalyzer(params=VADParams(
        confidence=settings.get("confidence", .7), min_volume=settings.get("volume", .6),
        start_secs=settings.get("startMs", 120) / 1000, stop_secs=settings.get("stopMs", 550) / 1000,
    )))
    turns = VoiceTurns(config, events)
    worker = PipelineWorker(Pipeline([transport.input(), vad, turns, transport.output()]),
                            params=PipelineParams(audio_in_sample_rate=ASR_RATE, audio_out_sample_rate=24000))
    runner = WorkerRunner(handle_sigint=False, handle_sigterm=False)
    await runner.add_workers(worker)

    @transport.event_handler("on_client_connected")
    async def on_connected(_transport, _client):
        events.signal_ms = round((time.monotonic() - signal_start) * 1000, 1)
        events.send("session.state", {"state": "connected", "offerToConnectedMs": events.signal_ms,
                                      "asrMode": events.config["asrMode"]})

    @transport.event_handler("on_client_disconnected")
    async def on_disconnected(_transport, _client):
        await runner.cancel()

    @transport.event_handler("on_app_message")
    async def on_message(_transport, message, _sender):
        if await turns.command(message) == "session.end":
            await runner.cancel()

    try:
        await runner.run()
    finally:
        await turns.abort()
