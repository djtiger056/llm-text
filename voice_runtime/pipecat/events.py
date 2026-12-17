"""Session events and opt-in, bounded WAV/JSON diagnostics."""

import json
import logging
import os
import time
import wave
from datetime import datetime, timezone
from pathlib import Path
from uuid import uuid4

MAX_TURNS = 400
MAX_AUDIO_BYTES = 8 * 1024 * 1024
REDACTED = "[redacted]"


class Turn:
    def __init__(self, save_audio):
        self.id = str(uuid4())
        self.origin = time.monotonic()
        self.started = datetime.now(timezone.utc).isoformat()
        self.events = []
        self.marks = {}
        self.reply_text = None
        self.continuations = 0
        self.eou_wait_ms = 0
        self.asr_route = None
        self.asr_fallback_reason = None
        self.tts_rebuffers = None
        self.tts_route = None
        self.tts_connection = None
        self.tts_fallback_reason = None
        self.output_samples = 0
        self.output_rate = None
        self.audio = {"user": bytearray(), "assistant": bytearray()} if save_audio else None

    def ms(self):
        return round((time.monotonic() - self.origin) * 1000, 1)

    def mark(self, name):
        self.marks.setdefault(name, self.ms())

    def capture(self, role, audio):
        if self.audio is not None:
            target = self.audio[role]
            remaining = MAX_AUDIO_BYTES - len(target)
            if remaining > 0:
                target.extend(audio[:remaining])

    def metrics(self):
        result = {}
        for name, start, end in (
            ("firstPartialMs", None, "partial"), ("asrFinalMs", None, "final"),
            ("asrUpstreamMs", "asrStart", "final"), ("llmTtftMs", "llmStart", "delta"),
            ("llmTotalMs", "llmStart", "llmFinal"), ("ttsFirstPcmMs", "ttsStart", "audio"),
            ("llmToTtsTextReadyMs", "llmStart", "ttsStart"),
            ("ttsUpstreamFirstPcmMs", "ttsStart", "upstreamPcm"),
            ("speechEndToAsrMs", "speechEnd", "final"), ("asrConnectMs", "asrStart", "asrReady"),
            ("asrFinishToFinalMs", "asrFinishSent", "final"),
            ("asrFallbackMs", "asrFallbackStart", "asrFallbackEnd"),
            ("ttsSetupWaitMs", "ttsSetupWaitStart", "ttsSetupWaitEnd"),
            ("ttsTextToPcmMs", "ttsText", "upstreamPcm"), ("ttsPrebufferMs", "upstreamPcm", "audio"),
            ("textSubmitToPcmMs", "textSubmit", "audio"),
            ("ttsTotalMs", "ttsStart", "ttsDone"), ("speechEndToPcmMs", "speechEnd", "audio"),
            ("bargeInAcceptedMs", None, "bargeIn"),
            ("interruptToOutputStoppedMs", "interrupt", "outputStopped"),
        ):
            if end in self.marks and (start is None or start in self.marks):
                result[name] = round(self.marks[end] - self.marks.get(start, 0), 1)
        if self.tts_route is not None:
            result["ttsRoute"] = self.tts_route
        if self.tts_connection is not None:
            result["ttsConnection"] = self.tts_connection
        if self.tts_fallback_reason is not None:
            result["ttsFallbackReason"] = self.tts_fallback_reason
        if self.tts_rebuffers is not None:
            result["ttsEstimatedRebuffers"] = self.tts_rebuffers
        if self.asr_route is not None:
            result.update(asrRoute=self.asr_route, continuations=self.continuations, eouWaitMs=self.eou_wait_ms)
        if self.asr_fallback_reason is not None:
            result["asrFallbackReason"] = self.asr_fallback_reason
        if self.reply_text is not None:
            result["assistantTextChars"] = len(self.reply_text)
        if self.output_rate:
            result["assistantPcmMs"] = round(self.output_samples * 1000 / self.output_rate, 1)
        phases = {name: [self.marks[start], self.marks.get(end)] for name, start, end in (
            ("asr", "asrStart", "final"), ("llm", "llmStart", "llmFinal"),
            ("tts", "ttsStart", "ttsDone"), ("output", "audio", "outputStopped"),
        ) if start in self.marks}
        if phases:
            result["phaseTimes"] = phases
        return result


class Events:
    def __init__(self, connection, session_id, config, signal_start):
        self.session_id = session_id
        self.connection = connection
        self.signal_start = signal_start
        self.signal_ms = None
        self.config = {"mode": config["mode"], "saveAudio": config["saveAudio"],
                       "asrMode": "streaming" if config["mode"] == "live" else "loopback",
                       "inputPcm": {"sampleRate": 16000, "channels": 1, "bitDepth": 16},
                       "outputPcm": {"sampleRate": config.get("tts", {}).get("sampleRate", 16000),
                                     "channels": 1, "bitDepth": 16}}
        if config.get("vad"):
            self.config["vad"] = config["vad"]
        if config["mode"] == "live":
            for key in ("split", "skipTts", "memoryTurns", "breezeBuffer"):
                if key in config:
                    self.config[key] = config[key]
        for provider in ("asr", "llm", "tts"):
            if provider in config:
                self.config[provider] = {key: config[provider][key] for key in
                                         ("provider", "model", "voice", "rate", "pitch", "volume", "languages", "temperature", "maxTokens", "timeoutSec", "thinkingParams", "fileFallback")
                                         if key in config[provider]}
        self.secrets = sorted({value["apiKey"] for value in config.values() if isinstance(value, dict) and value.get("apiKey")},
                              key=len, reverse=True)

    def redact(self, data):
        if isinstance(data, str):
            for key in self.secrets:
                data = data.replace(key, REDACTED)
            return data
        if isinstance(data, dict):
            return {key: self.redact(value) for key, value in data.items()}
        if isinstance(data, list):
            return [self.redact(value) for value in data]
        return data

    def send(self, event, data, turn=None):
        envelope = {"type": event, "sessionId": self.session_id, "turnId": turn.id if turn else None,
                    "timestamp": time.time_ns() // 1_000_000, "data": self.redact(data)}
        if turn:
            envelope["elapsedMs"] = turn.ms()
            if len(turn.events) < 2000:
                turn.events.append(envelope)
        self.connection.send_app_message(envelope)

    def finish(self, turn, status):
        metrics = {**turn.metrics(), "totalMs": turn.ms()}
        self.send("turn.metrics", {"status": status, **metrics}, turn)
        directory = Path(os.environ.get("PIPECAT_LOG_DIR", "logs/voice-pipecat"))
        try:
            directory.mkdir(parents=True, exist_ok=True)
            base = directory / turn.id
            audio_files = {}
            for role, audio in (turn.audio or {}).items():
                if audio:
                    rate = self.config[f"{'input' if role == 'user' else 'output'}Pcm"]["sampleRate"]
                    path = base.with_suffix(f".{role}.wav")
                    with wave.open(str(path), "wb") as writer:
                        writer.setparams((1, 2, rate, 0, "NONE", "not compressed"))
                        writer.writeframes(audio)
                    audio_files[role] = path.name
            base.with_suffix(".json").write_text(json.dumps({
                "sessionId": self.session_id, "turnId": turn.id, "startedAt": turn.started, "status": status,
                "config": self.redact(self.config), "offerToConnectedMs": self.signal_ms, "metrics": metrics,
                "events": turn.events, "audio": audio_files,
            }, ensure_ascii=False, indent=2), encoding="utf-8")
            history = sorted(directory.glob("*.json"), key=lambda path: path.stat().st_mtime_ns, reverse=True)
            for expired in history[MAX_TURNS:]:
                for suffix in (".user.wav", ".assistant.wav", ".json"):
                    expired.with_suffix(suffix).unlink(missing_ok=True)
        except OSError:
            logging.warning("pipecat_turn_log_write_failed")
