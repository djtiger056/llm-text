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
            ("ttsTotalMs", "ttsStart", "ttsDone"), ("speechEndToPcmMs", "speechEnd", "audio"),
            ("interruptToOutputStoppedMs", "interrupt", "outputStopped"),
        ):
            if end in self.marks and (start is None or start in self.marks):
                result[name] = round(self.marks[end] - self.marks.get(start, 0), 1)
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
            for key in ("split", "skipTts", "memoryTurns"):
                if key in config:
                    self.config[key] = config[key]
        for provider in ("asr", "llm", "tts"):
            if provider in config:
                self.config[provider] = {key: config[provider][key] for key in
                                         ("provider", "model", "voice", "rate", "pitch", "volume", "languages", "temperature", "maxTokens", "timeoutSec", "thinkingParams")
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
        if turn and len(turn.events) < 2000:
            turn.events.append({**envelope, "elapsedMs": turn.ms()})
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
