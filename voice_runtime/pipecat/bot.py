"""Pipecat audio pipeline with VAD-driven turns and cancelable provider streams."""

import asyncio
import re
import time
from collections import deque
from contextlib import aclosing

from pipecat.frames.frames import (BotStartedSpeakingFrame, BotStoppedSpeakingFrame, CancelFrame, InputAudioRawFrame,
                                    InterruptionFrame, TTSAudioRawFrame, TTSStoppedFrame, VADUserStartedSpeakingFrame,
                                    VADUserStoppedSpeakingFrame)
from pipecat.pipeline.pipeline import Pipeline
from pipecat.pipeline.worker import PipelineParams, PipelineWorker
from pipecat.processors.audio.vad_processor import VADProcessor
from pipecat.processors.frame_processor import FrameDirection, FrameProcessor
from pipecat.transports.base_transport import TransportParams
from pipecat.transports.smallwebrtc.transport import SmallWebRTCTransport
from pipecat.workers.runner import WorkerRunner

from events import Events, Turn
from providers import (ASR_RATE, BreezeSession, ProviderError, asr_failure_reason, complete, recognize,
                       recognize_file, synthesize, synthesize_breeze, synthesize_breeze_realtime,
                       synthesize_qwen_audio)
from speech_input import BargeInEvidence, WorkbenchVAD, join_transcripts, needs_continuation, speech_rejection

TTS_LEAD_SEC = 0.35
BREEZE_BUFFERS = {"fast": (.16, .30), "balanced": (.50, .60), "stable": (.65, .75)}
PCM_PACKET_SEC = 0.04
VAD_LEVEL_INTERVAL_SEC = 0.2
SPEECH_LIMIT_SEC = 25
MAX_SPEECH_SEGMENTS = 4
ASR_FINAL_TIMEOUT_SEC = 2.5
ASR_FALLBACK_MIN_MS = 1200
EOU_HOLD_MS = 900
_VAD_TIMING = "workbench_vad_stop_timing"


class TimedVADProcessor(VADProcessor):
    def __init__(self, analyzer):
        super().__init__(vad_analyzer=analyzer)
        self.analyzer = analyzer

    async def push_frame(self, frame, direction=FrameDirection.DOWNSTREAM):
        if isinstance(frame, VADUserStoppedSpeakingFrame) and direction == FrameDirection.DOWNSTREAM:
            # Attach the snapshot *before* queuing the exact VAD decision frame, not on later consumption.
            timing = self.analyzer.take_stop_timing()
            if timing is not None:
                frame.metadata[_VAD_TIMING] = timing
        await super().push_frame(frame, direction)


class SpeechSegment:
    def __init__(self, speech, pre_roll):
        self.turn = speech.turn
        self.audio = asyncio.Queue(maxsize=1500)
        loop = asyncio.get_running_loop()
        self.ended = loop.create_future()
        self.resumed = asyncio.Event()
        self.pcm = bytearray() if speech.file_fallback else None
        self.audio_bytes = 0
        for chunk in pre_roll:
            self.add(chunk)

    def add(self, chunk):
        self.audio.put_nowait(chunk)
        self.audio_bytes += len(chunk)
        if self.pcm is not None:
            self.pcm.extend(chunk)
        self.turn.capture("user", chunk)

    def end(self, silent_ms):
        if self.audio.full():
            self.audio.get_nowait()
        self.audio.put_nowait(None)
        self.ended.set_result((asyncio.get_running_loop().time(), silent_ms))

    async def frames(self):
        while (chunk := await self.audio.get()) is not None:
            yield chunk


class Speech:
    def __init__(self, save_audio, pre_roll, *, checking_barge_in=False, file_fallback=False):
        self.turn = Turn(save_audio)
        self.checking_barge_in = checking_barge_in
        self.barge_in_confirmed = False
        self.file_fallback = file_fallback
        self.fallback_used = False
        self.task = None
        self.discard_reason = None
        self.segments = [SpeechSegment(self, pre_roll)]

    @property
    def segment(self):
        return self.segments[-1]

    def resume(self, pre_roll):
        self.segment.resumed.set()
        self.segments.append(SpeechSegment(self, pre_roll))
        self.turn.continuations = len(self.segments) - 1
        for name in ("final", "speechEnd", "vadQuiet", "asrFinishSent", "asrFinalReceived"):
            self.turn.marks.pop(name, None)
        self.turn.vad_silence_audio_ms = None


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
    def __init__(self, config, events, vad=None):
        super().__init__()
        self.config = config
        self.events = events
        self.vad = vad
        self.next_vad_level = 0.
        settings = config.get("vad", {})
        self.barge_in = settings.get("bargeIn", True)
        self.eou_hold = settings.get("eouWaitMs", EOU_HOLD_MS) / 1000 if settings.get("eou", True) else 0
        self.file_fallback = config.get("asr", {}).get("fileFallback", False)
        onset_ms = max(settings.get("startMs", 280), settings.get("bargeInConfirmMs", 320))
        self.pre_roll_limit = round((onset_ms + 160) * ASR_RATE / 1000) * 2
        self.pre_roll = deque()
        self.pre_roll_bytes = 0
        self.speech = None
        self.probe = None  # Transcribe the new voice without cancelling the incumbent reply.
        self.active = None
        self.job = None
        self.history = list(config.get("initialHistory", []))
        self.timer = None
        self.lock = asyncio.Lock()
        self.output_turn = None
        self.output_stopped = asyncio.Event()
        self.output_stopped.set()
        tts = config.get("tts", {})
        self.breeze = None
        if (config["mode"] == "live" and not config.get("skipTts") and tts.get("provider") == "breeze"
                and tts.get("rate", 1) == 1 and tts.get("volume", 1) == 1):
            self.breeze = BreezeSession(tts)

    async def process_frame(self, frame, direction):
        await super().process_frame(frame, direction)
        if isinstance(frame, InputAudioRawFrame) and direction == FrameDirection.DOWNSTREAM:
            if frame.sample_rate != ASR_RATE or frame.num_channels != 1 or len(frame.audio) % 2:
                self.events.send("session.error", {"stage": "input", "code": "invalid_pcm"}, self.active)
                return
            if not frame.audio:
                return
            if self.vad:
                now = time.monotonic()
                if now >= self.next_vad_level and (level := self.vad.level_snapshot()) is not None:
                    self.next_vad_level = now + VAD_LEVEL_INTERVAL_SEC
                    self.events.send("vad.level", level)
            async with self.lock:
                if self.speech:
                    try:
                        self.speech.segment.add(frame.audio)
                    except asyncio.QueueFull:
                        await self.stop_input()
                else:
                    self.remember_audio(frame.audio)
        elif isinstance(frame, VADUserStartedSpeakingFrame) and direction == FrameDirection.DOWNSTREAM:
            async with self.lock:
                if not await self.start_input():
                    return
        elif isinstance(frame, VADUserStoppedSpeakingFrame) and direction == FrameDirection.DOWNSTREAM:
            async with self.lock:
                await self.stop_input(silent_ms=round(frame.stop_secs * 1000),
                                      vad_timing=frame.metadata.get(_VAD_TIMING))
        elif isinstance(frame, BotStartedSpeakingFrame) and direction == FrameDirection.UPSTREAM:
            self.output_stopped.clear()
            if self.output_turn:
                self.output_turn.mark("outputStart")
            if self.vad:
                self.vad.playing = True
        elif isinstance(frame, BotStoppedSpeakingFrame) and direction == FrameDirection.UPSTREAM:
            self.output_stopped.set()
            if self.vad:
                self.vad.playing = False
            if self.output_turn:
                self.output_turn.mark("outputStopped")
                self.events.send("assistant.audio.stopped", self.output_turn.metrics(), self.output_turn)
            self.output_turn = None
        elif isinstance(frame, CancelFrame):
            async with self.lock:
                await self.abort()
        await self.push_frame(frame, direction)

    def remember_audio(self, audio):
        self.pre_roll.append(audio)
        self.pre_roll_bytes += len(audio)
        while self.pre_roll_bytes > self.pre_roll_limit:
            excess = self.pre_roll_bytes - self.pre_roll_limit
            oldest = self.pre_roll.popleft()
            drop = min(len(oldest), excess)
            self.pre_roll_bytes -= drop
            if drop < len(oldest):
                self.pre_roll.appendleft(oldest[drop:])

    def reply_in_progress(self):
        return self.output_turn is not None or not self.output_stopped.is_set() or (
            self.job is not None and not self.job.done()
        )

    async def start_input(self):
        if self.speech:
            return None
        live = self.config["mode"] == "live"
        checking = self.reply_in_progress()
        if checking and not self.barge_in:
            return None
        speech = self.probe
        continued = False
        if live and speech and self.eou_hold:
            segment = speech.segment
            now = asyncio.get_running_loop().time()
            if segment.ended.done() and now <= segment.ended.result()[0] + self.eou_hold:
                # Until the pending sentence is actually sent, a new start can keep its prefix.
                # Keep the utterance bounded even if the caller repeatedly pauses.
                if len(speech.segments) >= MAX_SPEECH_SEGMENTS or speech.turn.ms() >= SPEECH_LIMIT_SEC * 1000:
                    return None
                speech.resume(self.pre_roll)
                continued = True
        if not continued:
            await self.cancel_probe("superseded")
            if checking and not live:
                await self.interrupt("vad")
            speech = Speech(self.config["saveAudio"], self.pre_roll, checking_barge_in=live and checking,
                            file_fallback=live and self.file_fallback)
        self.pre_roll.clear()
        self.pre_roll_bytes = 0
        self.speech = speech
        self.events.send("vad.state", {"state": "speaking", "decision": "silero",
                                       "continued": continued,
                                       "checkingBargeIn": speech.checking_barge_in and not speech.barge_in_confirmed,
                                       **(speech.turn.metrics() if continued else {})}, speech.turn)
        if not continued:
            speech.task = asyncio.create_task(self.respond(speech))
            if live:
                self.probe = speech
            else:
                self.active, self.job = speech.turn, speech.task
        self.timer = asyncio.create_task(self.input_limit(speech))
        return speech

    async def confirm_barge_in(self, speech, evidence):
        # Caller holds the lock. The new input remains a probe so it can still be continued.
        if self.probe is not speech:
            raise asyncio.CancelledError
        if not speech.barge_in_confirmed and await self.interrupt("vad", confirmed_by=evidence):
            speech.barge_in_confirmed = True
            speech.turn.mark("bargeIn")
            self.events.send("user.speech.accepted", {"confirmedBy": evidence}, speech.turn)
            if self.breeze:
                self.breeze.warm()  # An interrupted LLM/HTTP reply may not have owned a WS yet.

    async def admit_input(self, speech, segment):
        async with self.lock:
            if self.probe is not speech:
                raise asyncio.CancelledError
            if speech.segment is not segment:
                return False
            await self.confirm_barge_in(speech, "final")
            self.active, self.job = speech.turn, speech.task
            self.probe = None
            return True

    async def input_limit(self, speech):
        await asyncio.sleep(max(0, SPEECH_LIMIT_SEC - speech.turn.ms() / 1000))
        async with self.lock:
            if self.speech is speech:
                await self.stop_input("limit")

    def cancel_timer(self):
        if self.timer and self.timer is not asyncio.current_task():
            self.timer.cancel()
        self.timer = None

    async def stop_input(self, reason="silero", *, silent_ms=0, vad_timing=None):
        if self.speech:
            speech, self.speech = self.speech, None
            turn = speech.turn
            turn.marks["speechEnd"] = turn.ms()
            if vad_timing is not None:
                quiet_at, audio_ms = vad_timing
                quiet = turn.ms(quiet_at)
                if 0 <= quiet <= turn.marks["speechEnd"]:
                    turn.marks["vadQuiet"] = quiet
                    turn.vad_silence_audio_ms = round(audio_ms, 1)
            self.events.send("vad.state", {"state": "quiet", "decision": reason, **speech.turn.metrics()}, speech.turn)
            self.cancel_timer()
            speech.segment.end(silent_ms)

    async def cancel_probe(self, reason=None):
        probe, self.probe = self.probe, None
        if probe is None:
            return
        if self.speech is probe:
            self.speech = None
            self.cancel_timer()
        probe.discard_reason = reason
        probe.task.cancel()
        await asyncio.gather(probe.task, return_exceptions=True)

    async def abort(self):
        await self.cancel_probe()
        self.cancel_timer()
        self.speech = None
        if self.job and not self.job.done():
            if not self.job.cancelling():
                self.job.cancel()
            await asyncio.gather(self.job, return_exceptions=True)
        self.job = None

    async def interrupt(self, source, *, confirmed_by=None):
        turn = self.active
        if not turn or (turn is not self.output_turn and (not self.job or self.job.done())):
            return False
        turn.mark("interrupt")
        details = {"source": source}
        if confirmed_by:
            details["confirmedBy"] = confirmed_by
        self.events.send("assistant.interrupted", details, turn)
        # Stop producing audio before clearing Pipecat's output queue.
        job, self.job = self.job, None
        if job and not job.done():
            job.cancel()
        await self.push_frame(InterruptionFrame())
        # A manual stop or accepted barge-in must not cancel the new microphone/ASR probe.
        if job is not None:
            await asyncio.gather(job, return_exceptions=True)
        self.output_turn = None
        return True

    async def command(self, message):
        if not isinstance(message, dict) or message.get("sessionId") != self.events.session_id:
            return None
        kind = message.get("type")
        if kind == "user.text.submit" and set(message) == {"type", "sessionId", "text"}:
            text = message["text"]
            if self.config["mode"] != "live" or not isinstance(text, str) or not text.strip() or len(text) > 2000:
                return None
            async with self.lock:
                if self.speech:
                    self.events.send("user.text.result", {"accepted": False, "reason": "speaking"})
                else:
                    await self.cancel_probe("superseded")
                    await self.interrupt("text")
                    turn = Turn(self.config["saveAudio"])
                    turn.mark("textSubmit")
                    self.active = turn
                    self.events.send("user.text.result", {"accepted": True})
                    self.job = asyncio.create_task(self.respond(user_text=text.strip(), turn=turn))
            return None
        if set(message) != {"type", "sessionId"} or kind not in ("assistant.interrupt", "session.end"):
            return None
        if kind == "assistant.interrupt":
            async with self.lock:
                if not self.speech or self.speech.turn is not self.active:
                    await self.interrupt("manual")
        return message["type"]

    async def emit_audio(self, turn, audio, sample_rate):
        if not audio or len(audio) % 2:
            raise ProviderError("invalid_pcm")
        turn.output_samples += len(audio) // 2
        turn.output_rate = sample_rate
        if "audio" not in turn.marks:
            turn.mark("audio")
            self.events.send("assistant.audio.first", turn.metrics(), turn)
        self.output_turn = turn
        turn.capture("assistant", audio)
        await self.push_frame(TTSAudioRawFrame(audio=audio, sample_rate=sample_rate, num_channels=1))

    def ignored_input(self, turn, reason, text=""):
        self.events.send("user.transcript.ignored", {"reason": reason, "text": text,
                         "replyActive": self.active is not turn and self.reply_in_progress()}, turn)

    async def read_segment(self, speech, segment, prefix, asr_tasks):
        turn = speech.turn
        config = self.config["asr"]
        loop = asyncio.get_running_loop()
        final = loop.create_future()
        early = loop.create_future() if speech.checking_barge_in and not speech.barge_in_confirmed else None
        evidence = BargeInEvidence() if early is not None else None

        def partial(text, committed=False):
            first = "partial" not in turn.marks
            turn.mark("partial")
            self.events.send("user.transcript.partial", {"text": join_transcripts(prefix, text),
                             **(turn.metrics() if first else {})}, turn)
            if early is not None and not early.done() and evidence.observe(text, committed):
                early.set_result("segment" if committed else "partial")

        def mark(name):
            # Keep finish/final on the same ASR task if the user has already started a continuation.
            if name in ("asrFinishSent", "asrFinalReceived") and speech.segment is not segment:
                return
            turn.mark(name)

        task = asyncio.create_task(recognize(config, segment.frames(), partial, on_final=final.set_result, mark=mark))
        asr_tasks.append(task)
        try:
            async with asyncio.timeout(config.get("timeoutSec", 90)) as limit:
                watching = {task, final, segment.ended}
                if early is not None:
                    watching.add(early)
                while True:
                    done, _ = await asyncio.wait(watching, return_when=asyncio.FIRST_COMPLETED)
                    if final in done or task in done:
                        text = final.result() if final.done() else task.result()
                        break
                    if segment.ended in done:
                        watching.remove(segment.ended)
                        ended_at, _ = segment.ended.result()
                        limit.reschedule(min(limit.when(), ended_at + ASR_FINAL_TIMEOUT_SEC))
                    if early is not None and early in done:
                        async with self.lock:
                            await self.confirm_barge_in(speech, early.result())
                        watching.remove(early)
            if speech_rejection(text) != "empty":
                return text
            failure = ProviderError("empty_transcript")
        except Exception as error:
            failure = error
        reason = asr_failure_reason(failure)
        if reason is None:
            raise failure
        if not task.done():
            task.cancel()
        fallback_allowed = (speech.file_fallback and not speech.fallback_used and segment.pcm
                            and (not speech.checking_barge_in or speech.barge_in_confirmed))
        if fallback_allowed:
            _, silence_ms = await asyncio.shield(segment.ended)
            # Exclude the safety lead-in and VAD's trailing silence from the retry threshold.
            voiced_ms = segment.audio_bytes / (ASR_RATE * 2) * 1000 - 160 - silence_ms
            if voiced_ms >= ASR_FALLBACK_MIN_MS:
                speech.fallback_used = True
                turn.asr_route = "file_fallback"
                turn.asr_fallback_reason = reason
                turn.mark("asrFallbackStart")
                self.events.send("user.asr.fallback", {"reason": reason}, turn)
                try:
                    return await recognize_file(config, segment.pcm)
                finally:
                    turn.mark("asrFallbackEnd")
        if reason == "empty":
            return ""
        raise failure

    async def transcribe_turn(self, speech, asr_tasks):
        turn = speech.turn
        text, rejected = "", ""
        turn.asr_route = "streaming"
        turn.mark("asrStart")
        # A continuation appends a segment to the same turn while the preceding ASR finishes.
        # Only one final message is admitted to the LLM, without sending the first PCM twice.
        for segment in speech.segments:
            recognized = await self.read_segment(speech, segment, text, asr_tasks)
            ended_at, _ = await asyncio.shield(segment.ended)
            if speech_rejection(recognized):
                rejected = recognized
            else:
                text = join_transcripts(text, recognized)
            if segment.resumed.is_set():
                continue
            turn.marks["final"] = turn.ms()
            if not text:
                return rejected, speech_rejection(rejected)
            now = asyncio.get_running_loop().time()
            wait = ended_at + self.eou_hold - now
            if self.eou_hold and wait > 0 and needs_continuation(text):
                self.events.send("user.eou.wait", {"text": text, "waitMs": round(wait * 1000)}, turn)
                try:
                    await asyncio.wait_for(segment.resumed.wait(), wait)
                except TimeoutError:
                    pass
                finally:
                    turn.eou_wait_ms += round((asyncio.get_running_loop().time() - now) * 1000)
            if await self.admit_input(speech, segment):
                return text, None
        raise asyncio.CancelledError

    async def respond(self, speech=None, *, user_text=None, turn=None):
        turn = speech.turn if speech else turn
        status = "ok"
        stage = "asr" if speech else "llm"
        asr_tasks = []
        breeze_connection = None
        tts_failure = None
        try:
            async with asyncio.timeout(self.config.get("asr", {}).get("timeoutSec", 90) + 90):
                if self.config["mode"] == "loopback":
                    audio = bytearray()
                    async for chunk in speech.segment.frames():
                        audio.extend(chunk)
                    self.events.send("user.transcript.final", {"text": "[回环音频]"}, turn)
                    if audio:
                        await self.play_audio(turn, self.single_audio(bytes(audio)), ASR_RATE)
                    return
                tts_cfg = self.config.get("tts", {})
                breeze = tts_cfg.get("provider") == "breeze"
                if self.breeze and not (speech and speech.checking_barge_in):
                    self.breeze.warm()
                if speech:
                    user_text, reason = await self.transcribe_turn(speech, asr_tasks)
                    if reason:
                        status = "ignored"
                        self.ignored_input(turn, reason, user_text)
                        return
                    if self.breeze and speech.checking_barge_in:
                        self.breeze.warm()
                self.events.send("user.transcript.final", {
                    "text": user_text, "source": "asr" if speech else "typed", **turn.metrics(),
                }, turn)
                context = [*self.history, {"role": "user", "content": user_text}]
                stage = "llm"
                turn.mark("llmStart")
                if self.config.get("skipTts"):
                    async for _ in self.sentences(turn, context):
                        pass
                    return
                sample_rate = self.config["tts"]["sampleRate"]
                # Breeze yields the finished reply here. The handshake can already be running.
                chunks = self.sentences(turn, context)
                async with aclosing(chunks):
                    first = await anext(chunks, None)
                    if not first:
                        raise ProviderError("empty_llm")
                    stage = "tts"
                    turn.mark("ttsStart")

                    async def text_source():
                        turn.mark("ttsText")
                        yield first
                        async for chunk in chunks:
                            yield chunk

                    stream = None
                    if self.breeze:
                        turn.tts_route = "breeze_ws"
                        turn.mark("ttsSetupWaitStart")
                        try:
                            breeze_connection, turn.tts_fallback_reason = await self.breeze.acquire()
                        finally:
                            turn.mark("ttsSetupWaitEnd")
                        if breeze_connection is not None:
                            turn.tts_connection = "reused" if breeze_connection.used else "warm"
                            stream = synthesize_breeze_realtime(breeze_connection, first, mark=turn.mark,
                                                                on_ttfa=turn.note_breeze_ttfa)
                    if stream is None:
                        if breeze:
                            turn.tts_route = "breeze_http_fallback" if self.breeze else "breeze_http"
                            stream = synthesize_breeze(tts_cfg, first, mark=turn.mark)
                        elif tts_cfg.get("provider") == "qwen_audio":
                            turn.tts_route = "qwen_audio_sse"
                            stream = synthesize_qwen_audio(tts_cfg, text_source(), mark=turn.mark)
                        else:
                            turn.tts_route = "cosyvoice_ws"
                            stream = synthesize(tts_cfg, text_source(), mark=turn.mark)

                    self.events.send("assistant.tts.start", turn.metrics(), turn)
                    if breeze:
                        turn.mark("ttsText")
                    async with aclosing(stream) as audio:
                        await self.play_audio(turn, audio, sample_rate, breeze=breeze)
                    turn.mark("ttsDone")
                    if "audio" not in turn.marks:
                        raise ProviderError("empty_audio")
        except asyncio.CancelledError:
            if speech and speech.discard_reason:
                status = "ignored"
                self.ignored_input(turn, speech.discard_reason)
            else:
                status = "interrupted" if "interrupt" in turn.marks else "disconnected"
            raise
        except Exception as error:
            status = "error"
            details = {}
            if isinstance(error, ProviderError):
                code = error.code
                tts_failure = error
                if error.provider_code:
                    details["providerCode"] = error.provider_code
                if error.phase:
                    details["phase"] = error.phase
                if error.retry_after:
                    details["retryAfterSec"] = error.retry_after
                if code.startswith('llm_') or code == 'empty_llm':
                    stage = 'llm'
            elif isinstance(error, TimeoutError):
                code = "timeout"
            else:
                code = "upstream_failure"
            self.events.send("session.error", {"stage": stage, "code": code, **details}, turn)
            if speech and self.speech is speech:
                await self.stop_input("error")
        finally:
            for task in asr_tasks:
                if status != "ok" and not task.done():
                    task.cancel()
            if asr_tasks:
                await asyncio.gather(*asr_tasks, return_exceptions=True)
            if breeze_connection:
                if status == "interrupted":
                    self.breeze.recover_after_interrupt(breeze_connection)
                elif status != "ok" or not breeze_connection.available():
                    await self.breeze.discard(breeze_connection, tts_failure)
            if status == 'interrupted' and not self.output_stopped.is_set():
                try:
                    await asyncio.wait_for(self.output_stopped.wait(), 0.25)
                except TimeoutError:
                    pass
            if self.probe is speech:
                self.probe = None
            if status == "ok" and turn.reply_text:
                memory = self.config.get("memoryTurns", 8)
                self.history = [*context, {"role": "assistant", "content": turn.reply_text}][-2 * memory:] if memory else []
            self.events.finish(turn, status)

    @staticmethod
    async def single_audio(audio):
        yield audio

    async def play_audio(self, turn, stream, sample_rate, *, breeze=False):
        bytes_per_sec = 2 * sample_rate
        packet_size = round(sample_rate * PCM_PACKET_SEC) * 2
        prefill, rebuffer = BREEZE_BUFFERS[self.config.get("breezeBuffer", "balanced")]
        threshold = round(sample_rate * prefill) * 2 if breeze else packet_size
        pending = bytearray()
        play_until = None
        if breeze:
            turn.tts_rebuffers = 0

        async def drain(*, final=False):
            nonlocal play_until, threshold
            if not pending:
                return
            now = time.monotonic()
            if breeze and play_until is not None and now >= play_until:
                play_until = None
                threshold = round(sample_rate * rebuffer) * 2
                turn.tts_rebuffers += 1
            if play_until is None and len(pending) < threshold and not final:
                return
            # Keep partial packets across reads. Only the final packet may be shorter.
            offset = 0
            while len(pending) - offset >= packet_size or (final and offset < len(pending)):
                piece = bytes(pending[offset:offset + packet_size])
                offset += len(piece)
                now = time.monotonic()
                play_until = max(now, play_until or now) + len(piece) / bytes_per_sec
                await self.emit_audio(turn, piece, sample_rate)
                ahead = play_until - time.monotonic()
                if ahead > TTS_LEAD_SEC:
                    await asyncio.sleep(ahead - TTS_LEAD_SEC)
            del pending[:offset]

        try:
            async for pcm in stream:
                if not pcm:
                    continue
                if len(pcm) % 2:
                    raise ProviderError("invalid_pcm")
                if "upstreamPcm" not in turn.marks:
                    turn.mark("upstreamPcm")
                    self.events.send("assistant.audio.upstream", turn.metrics(), turn)
                pending.extend(pcm)
                await drain()
            await drain(final=True)
        finally:
            # A normal stop flushes Pipecat's resampler and final incomplete transport packet.
            # Interruption uses InterruptionFrame to discard both instead.
            if "audio" in turn.marks and "interrupt" not in turn.marks and not asyncio.current_task().cancelling():
                await self.push_frame(TTSStoppedFrame())

    async def sentences(self, turn, context):
        parts = []
        breeze = self.config.get("tts", {}).get("provider") == "breeze"
        splitter = SentenceSplitter(self.config.get("split", {}))
        try:
            async with aclosing(complete(self.config["llm"], context)) as stream:
                async for delta in stream:
                    parts.append(delta)
                    if "delta" not in turn.marks:
                        turn.mark("delta")
                        self.events.send("assistant.text.first", turn.metrics(), turn)
                    self.events.send("assistant.text.delta", {"text": delta}, turn)
                    if not breeze:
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
        turn.reply_text = text
        self.events.send("assistant.text.final", {"text": text, **turn.metrics()}, turn)
        final = splitter.clean(text if breeze else splitter.pending)
        if final:
            yield final


async def run_bot(connection, session_id, config, signal_start):
    events = Events(connection, session_id, config, signal_start)
    transport = SmallWebRTCTransport(connection, TransportParams(audio_in_enabled=True, audio_out_enabled=True,
                                                                audio_out_10ms_chunks=2))
    analyzer = WorkbenchVAD(config.get("vad", {}))
    vad = TimedVADProcessor(analyzer)
    turns = VoiceTurns(config, events, analyzer)
    worker = PipelineWorker(Pipeline([transport.input(), vad, turns, transport.output()]),
                            params=PipelineParams(audio_in_sample_rate=ASR_RATE, audio_out_sample_rate=24000))
    runner = WorkerRunner(handle_sigint=False, handle_sigterm=False)
    await runner.add_workers(worker)

    @transport.event_handler("on_client_connected")
    async def on_connected(_transport, _client):
        events.signal_ms = round((time.monotonic() - signal_start) * 1000, 1)
        events.send("session.state", {"state": "connected", "offerToConnectedMs": events.signal_ms,
                                      "asrMode": events.config["asrMode"]})
        if turns.breeze:
            turns.breeze.warm()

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
        try:
            await turns.abort()
        finally:
            if turns.breeze:
                await turns.breeze.close()
