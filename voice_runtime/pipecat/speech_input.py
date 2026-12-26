"""Reuse the workbench's speech gate without a second Silero model or sidecar."""

import re
import sys
import time
import unicodedata
from pathlib import Path

import numpy as np
from pipecat.audio.vad.silero import SileroVADAnalyzer
from pipecat.audio.vad.vad_analyzer import VADParams, VADState

# The runtime starts with voice_runtime/pipecat as its working directory.
_APP_DIR = str(Path(__file__).resolve().parents[2])
if _APP_DIR not in sys.path:
    sys.path.append(_APP_DIR)
from vad_service.audio import calculate_rms
from vad_service.eou import FILLER_WORDS, INCOMPLETE_ENDINGS
from vad_service.vad_engine import VADConfig, VADGate, VADState as GateState


class WorkbenchVAD(SileroVADAnalyzer):
    """Keep Pipecat inference/executor; use the old page's RMS, onset and hysteresis policy."""

    _states = {
        GateState.IDLE: VADState.QUIET, GateState.SUSPECTED: VADState.STARTING,
        GateState.SPEAKING: VADState.SPEAKING, GateState.COOLDOWN: VADState.STOPPING,
    }

    def __init__(self, settings):
        self.settings = settings
        self.playing = False
        self.level = None
        super().__init__(params=VADParams(
            confidence=settings.get("confidence", .45), min_volume=settings.get("volume", .015),
            start_secs=settings.get("startMs", 280) / 1000, stop_secs=settings.get("stopMs", 650) / 1000,
        ))

    def set_params(self, params):
        super().set_params(params)
        self._window_bytes = self.num_frames_required() * 2
        self._window_ms = self.num_frames_required() * 1000 / self.sample_rate
        self._pending_pcm = b""
        self._audio_ms = 0.
        self._quiet_at = None
        self._stop_timing = None
        self.level = None
        self.gate = VADGate(VADConfig(
            vad_start_threshold=params.confidence, vad_stop_threshold=min(.25, params.confidence),
            volume_threshold=params.min_volume, dynamic_volume_enabled=self.settings.get("dynamicVolume", True),
            speech_start_duration_ms=round(params.start_secs * 1000),
            speech_end_duration_ms=round(params.stop_secs * 1000), frame_ms=round(self._window_ms),
            barge_in_confirm_ms=self.settings.get("bargeInConfirmMs", 320),
            aec_gate_enabled=False,  # Browser echo cancellation stays on; don't mute genuine double-talk.
        ))

    def _run_analyzer(self, buffer):
        # This is the analyzer hook run by Pipecat 1.18's single-thread executor.
        # Do not run VAD twice or append an extra confirmation delay after speech starts.
        self._pending_pcm += buffer
        self.gate.set_ai_speaking(self.playing, self.settings.get("bargeIn", True))
        while len(self._pending_pcm) >= self._window_bytes:
            window, self._pending_pcm = self._pending_pcm[:self._window_bytes], self._pending_pcm[self._window_bytes:]
            rms = calculate_rms(np.frombuffer(window, dtype="<i2").astype(np.float32) / 32768.)
            self._audio_ms += self._window_ms
            confidence = np.asarray(self.voice_confidence(window)).item()
            event = self.gate.process_signal(confidence, rms, self._audio_ms)
            if event.transitioned:
                if event.state == GateState.COOLDOWN:
                    self._quiet_at = time.monotonic()
                elif event.state == GateState.SPEAKING:
                    self._quiet_at = self._stop_timing = None
                elif event.state == GateState.IDLE and self._quiet_at is not None:
                    if event.silence_duration_ms > 0:
                        # Runtime observation and PCM length are different clocks. Neither is the mic's acoustic end.
                        self._stop_timing = (self._quiet_at, event.silence_duration_ms)
                    self._quiet_at = None
            self._vad_state = self._states[event.state]
            # Publish a single immutable snapshot from the inference worker; no additional VAD pass.
            self.level = event, self.gate.ai_speaking and self.settings.get("bargeIn", True)
        return self._vad_state

    def take_stop_timing(self):
        timing, self._stop_timing = self._stop_timing, None
        return timing

    def level_snapshot(self):
        if self.level is None:
            return None
        event, stricter = self.level
        config = self.gate.config
        threshold = event.dynamic_threshold
        if stricter:
            threshold = max(threshold, config.volume_threshold) * config.barge_in_volume_multiplier
        return {"state": event.state.value, "probability": round(event.speech_probability, 3),
                "rms": round(event.smoothed_volume, 4), "onsetRms": round(threshold, 4),
                "strict": stricter}


_WORDS = re.compile(r"[^\W_]+")
_FILLER_CHARS = frozenset(word for word in FILLER_WORDS if len(word) == 1 and word.isalpha() and not word.isascii())


def speech_words(text):
    return _WORDS.findall(unicodedata.normalize("NFKC", text).casefold())


def speech_rejection(text):
    words = speech_words(text)
    if not words:
        return "empty"
    if all(word in FILLER_WORDS or all(char in _FILLER_CHARS for char in word) for word in words):
        return "filler"
    return None


_UNFINISHED_EN = ("because", "and then", "such as", "for example", "i mean")


def needs_continuation(text):
    """Only delay clear unfinished clauses. ASR's auto punctuation isn't evidence of completion."""
    normalized = unicodedata.normalize("NFKC", text).casefold().rstrip()
    if normalized.endswith(("?", "!", "？", "！")):
        return False
    words = speech_words(normalized)
    if not words:
        return False
    plain = " ".join(words)
    if plain.endswith(INCOMPLETE_ENDINGS + ("我想问的是", "我的意思是", "我想说的是")):
        # A question or a complete request can explicitly mention one of these words.
        return not any(plain.endswith(prefix + tail) for prefix in ("什么是", "什么意思是")
                       for tail in INCOMPLETE_ENDINGS)
    return any(plain == tail or plain.endswith(" " + tail) for tail in _UNFINISHED_EN)


def join_transcripts(prefix, text):
    if not prefix or not text:
        return prefix or text
    # Replace auto-added sentence punctuation only when it ended an unfinished clause.
    if needs_continuation(prefix):
        prefix = prefix.rstrip("。.…")
    separator = " " if prefix[-1].isascii() and text[0].isascii() else ""
    return prefix + separator + text


class BargeInEvidence:
    """An ASR-stable segment or a sustained meaningful prefix can stop the old reply."""

    def __init__(self):
        self.previous = ""

    def observe(self, text, committed=False):
        if speech_rejection(text):
            self.previous = ""
            return False
        words = " ".join(speech_words(text))
        previous, self.previous = self.previous, words
        return committed or (len(previous) >= 2 and words.startswith(previous))
