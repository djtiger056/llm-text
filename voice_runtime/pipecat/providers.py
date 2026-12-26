"""Streaming provider protocols. Keep requests and raw provider errors out of diagnostics."""

import asyncio
import base64
import binascii
import io
import json
import os
import re
import time
import wave
from contextlib import aclosing
from urllib.parse import quote, urlsplit
from uuid import uuid4

import httpx
from openai import AsyncOpenAI
from websockets.asyncio.client import connect
from websockets.exceptions import ConnectionClosed, InvalidStatus
from websockets.protocol import State

ASR_RATE = 16000
ASR_PACKET_BYTES = ASR_RATE * 2 // 10
ASR_FILE_TIMEOUT_SEC = 12
BREEZE_RATE = 24000
BREEZE_HTTP_TEXT_LIMIT = 1000
BREEZE_WHOLE_REPLY_CHARS = 50
BREEZE_GROUP_TARGET = 60
BREEZE_MIN_GROUP_CHARS = 24
BREEZE_GROUP_LOOKAHEAD = 80
BREEZE_IDLE_SECONDS = 60
BREEZE_WARMUP_SECONDS = 9
BREEZE_READY_WAIT_SECONDS = 0.8
BREEZE_CANCEL_WAIT_SECONDS = 0.35
BREEZE_SETUP_RETRY_SECONDS = 15

# Only recognized codes reach the event log. Arbitrary strings may contain credentials.
BREEZE_POLICY_CODES = frozenset({
    "AUTH_REQUIRED", "AUTH_INVALID_SESSION", "AUTH_SESSION_EXPIRED", "AUTH_USER_UNAVAILABLE", "FORBIDDEN",
    "RESOURCE_NOT_FOUND", "VOICE_NOT_FOUND", "VOICE_ACCESS_DENIED", "MODEL_NOT_FOUND", "MODEL_NOT_AVAILABLE",
    "VALIDATION_ERROR", "BAD_REQUEST", "BILLING_INSUFFICIENT_CREDITS", "API_KEY_CREDIT_LIMIT_EXCEEDED",
})
BREEZE_CAPACITY_CODES = frozenset({
    "RATE_LIMITED", "GENERATION_CAPACITY_EXCEEDED", "GENERATION_CONCURRENCY_EXCEEDED", "SESSION_LIMIT_EXCEEDED",
})
BREEZE_CODES = BREEZE_POLICY_CODES | BREEZE_CAPACITY_CODES | {
    "UPSTREAM_GENERATION_ERROR", "UPSTREAM_GENERATION_SERVICE_ERROR", "UPSTREAM_TIMEOUT",
    "GENERATION_INVALID_RESPONSE", "AUTH_CONFIG_MISSING",
    "IDLE_TIMEOUT", "SESSION_EXPIRED", "SERVICE_UNAVAILABLE", "INTERNAL_ERROR",
}
BREEZE_POLICY_STATUSES = {400, 401, 402, 403, 409, 422}
BREEZE_CONFIG_ERRORS = (BREEZE_POLICY_CODES - {"AUTH_INVALID_SESSION", "AUTH_SESSION_EXPIRED"}) | {
    f"HTTP_{status}" for status in BREEZE_POLICY_STATUSES
}
# Recognize complete tags before looking for pauses. ASCII punctuation inside words
# and decimals is not a sentence boundary.
BREEZE_BOUNDARY = re.compile(
    r"(?P<tag>\([^()\n]*\)|（[^（）\n]*）|<[^<>\n]*>|\[[^\[\]\n]*\])"
    r"|(?P<sentence>(?:[。！？]+|[.!?]+(?![\w./])|\n+)[\"'”’」』）)]*)"
    r"|(?P<clause>[，、；：;]|[:,](?![\w/]))"
    r"|(?P<space>[ \t]+)"
)


class ProviderError(Exception):
    def __init__(self, code, *, provider_code=None, phase=None, retry_after=None):
        super().__init__(code)
        self.code = code
        self.provider_code = provider_code
        self.phase = phase
        self.retry_after = retry_after


class RealtimeUnavailable(ProviderError):
    """A setup failure that permits HTTP synthesis before any realtime turn is sent."""

    def __init__(self, code="breeze_realtime_unavailable", **details):
        super().__init__(code, **details)


def _breeze_error(body, phase, status=None, retry_header=None, *, setup=False):
    body = body if isinstance(body, dict) else {}
    code = body.get("code")
    if not isinstance(code, str) or code not in BREEZE_CODES:
        code = f"HTTP_{status}" if isinstance(status, int) and 400 <= status <= 599 else None
    meta = body.get("meta")
    meta = meta if isinstance(meta, dict) else {}
    retry = None
    for value, multiplier in ((meta.get("retry_after_seconds"), 1), (meta.get("retry_after_ms"), .001), (retry_header, 1)):
        try:
            seconds = float(value) * multiplier
        except (ValueError, TypeError, OverflowError):
            continue
        if 0 < seconds <= 3600:
            retry = max(retry or 0, seconds)
    details = {"provider_code": code, "phase": phase, "retry_after": retry}
    refused = code in BREEZE_POLICY_CODES or code in BREEZE_CAPACITY_CODES or status in BREEZE_POLICY_STATUSES or status == 429
    if setup and not refused:
        return RealtimeUnavailable(**details)
    return ProviderError("breeze_rejected", **details)


def _json_error(response):
    try:
        return response.json()
    except (ValueError, AttributeError):
        return None


def ws_url(config):
    if config.get("endpoint"):
        return config["endpoint"]
    workspace = config.get("workspace")
    host = f"{workspace}.cn-beijing.maas.aliyuncs.com" if workspace else "dashscope.aliyuncs.com"
    return f"wss://{host}/api-ws/v1/inference"


def wire(action, task_id, payload):
    return json.dumps({
        "header": {"action": action, "task_id": task_id, "streaming": "duplex"},
        "payload": payload,
    }, ensure_ascii=False)


def event(message, task_id):
    body = json.loads(message)
    header = body.get("header", {})
    if header.get("task_id") != task_id:
        raise ProviderError("task_mismatch")
    name = header.get("event")
    if name == "task-failed":
        raise ProviderError("provider_rejected")
    return name, body.get("payload", {})


async def dash_stream(config, task, function, parameters, source, *, socket_factory=connect, mark=None):
    """Read output while sending audio/text. Closing this iterator cancels the sender and socket."""
    task_id = str(uuid4())
    async with socket_factory(ws_url(config), additional_headers={"Authorization": f"Bearer {config['apiKey']}"},
                              open_timeout=6, close_timeout=1, max_size=512_000) as socket:
        await socket.send(wire("run-task", task_id, {
            "task_group": "audio", "task": task, "function": function, "model": config["model"],
            "parameters": parameters, "input": {},
        }))
        async with asyncio.timeout(7):
            name, _ = event(await socket.recv(), task_id)
        if name != "task-started":
            raise ProviderError("start_missing")
        if mark and task == "asr":
            mark("asrReady")

        async def send():
            if task == "asr":
                # Match the voice workbench's 100 ms PCM packets and send the short tail before finish-task.
                pending = bytearray()
                async for item in source:
                    if not isinstance(item, bytes) or not item or len(item) % 2:
                        raise ProviderError("invalid_pcm")
                    pending.extend(item)
                    while len(pending) >= ASR_PACKET_BYTES:
                        packet = bytes(pending[:ASR_PACKET_BYTES])
                        del pending[:ASR_PACKET_BYTES]
                        await socket.send(packet)
                if pending:
                    await socket.send(bytes(pending))
            else:
                async for item in source:
                    await socket.send(wire("continue-task", task_id, {"input": {"text": item}}))
                    if mark:
                        mark("ttsSubmit")
            if mark and task == "asr":
                mark("asrFinishSent")
            await socket.send(wire("finish-task", task_id, {"input": {}}))

        sender = asyncio.create_task(send())
        receiver = None
        try:
            while True:
                receiver = asyncio.create_task(socket.recv())
                async with asyncio.timeout(20):
                    if not sender.done():
                        await asyncio.wait([sender, receiver], return_when=asyncio.FIRST_COMPLETED)
                    if sender.done():
                        sender.result()
                    message = await receiver
                if isinstance(message, bytes):
                    if task != "tts" or len(message) % 2:
                        raise ProviderError("invalid_pcm")
                    if message:
                        yield message
                    continue
                name, payload = event(message, task_id)
                if name == "task-finished":
                    if task == "asr":
                        if mark:
                            mark("asrFinalReceived")
                        yield None
                    return
                if name == "result-generated" and task == "asr":
                    yield payload.get("output", {}).get("sentence", {})
        finally:
            if receiver is not None:
                receiver.cancel()
            sender.cancel()
            await asyncio.gather(*[t for t in (sender, receiver) if t is not None], return_exceptions=True)


async def recognize(config, audio, partial, *, socket_factory=connect, on_final=None, mark=None):
    parameters = {"format": "pcm", "sample_rate": ASR_RATE}
    if config["languages"]:
        parameters["language_hints"] = config["languages"]
    if config.get("hotWords"):
        parameters["vocabulary"] = dict.fromkeys(config["hotWords"], 5)
    if config["vocabularyId"]:
        parameters["vocabulary_id"] = config["vocabularyId"]
    sentences = {}
    result = ""
    async with aclosing(dash_stream(config, "asr", "recognition", parameters, audio,
                                   socket_factory=socket_factory, mark=mark)) as stream:
        async for sentence in stream:
            if sentence is None:
                result = "".join(sentences.values()).strip()
                if not result:
                    raise ProviderError("empty_transcript")
                # The upstream final result is usable while the socket close handshake runs.
                if on_final:
                    on_final(result)
                continue
            text = sentence.get("text", "").strip()
            if not text:
                continue
            if sentence.get("sentence_end"):
                sentences[sentence.get("begin_time", len(sentences))] = text
                partial("".join(sentences.values()), True)
            else:
                partial("".join(sentences.values()) + text, False)
    return result


def asr_failure_reason(error):
    """Only allow empty or transient stream failures to submit the same audio as a file."""
    if isinstance(error, ProviderError):
        return "empty" if error.code == "empty_transcript" else None
    if isinstance(error, TimeoutError):
        return "stream_timeout"
    if isinstance(error, InvalidStatus):
        return "stream_unavailable" if error.response.status_code in (500, 502, 503, 504) else None
    if isinstance(error, ConnectionClosed):
        return "stream_disconnected" if not error.rcvd or error.rcvd.code in (1000, 1001, 1011, 1012, 1013) else None
    return "stream_disconnected" if isinstance(error, OSError) else None


async def recognize_file(config, pcm, *, client_factory=None):
    """Reuse Node's existing Aliyun file transcriber through an authenticated loopback route."""
    port = os.environ.get("PIPECAT_NODE_PORT", "")
    token = os.environ.get("PIPECAT_INTERNAL_TOKEN")
    if not token or not port.isascii() or not port.isdecimal() or not 1 <= int(port) <= 65535:
        raise ProviderError("asr_fallback_unavailable")
    wav = io.BytesIO()
    with wave.open(wav, "wb") as writer:
        writer.setparams((1, 2, ASR_RATE, 0, "NONE", "not compressed"))
        writer.writeframes(pcm)
    factory = client_factory or (lambda: httpx.AsyncClient(timeout=ASR_FILE_TIMEOUT_SEC, trust_env=False))
    try:
        async with asyncio.timeout(ASR_FILE_TIMEOUT_SEC), factory() as client:
            response = await client.post(f"http://127.0.0.1:{port}/api/pipecat/internal/asr-fallback",
                                         params={"base": ws_url(config), "langs": ",".join(config["languages"])},
                                         headers={"X-Pipecat-Token": token, "X-API-Key": config["apiKey"],
                                                  "Content-Type": "audio/wav"},
                                         content=wav.getvalue())
            if response.status_code != 200:
                raise ProviderError("asr_fallback_failed", provider_code=f"HTTP_{response.status_code}")
            text = response.json().get("text")
            if not isinstance(text, str) or len(text) > 16000:
                raise ValueError
            return text.strip()
    except (TimeoutError, httpx.TimeoutException):
        raise ProviderError("asr_fallback_timeout") from None
    except (httpx.HTTPError, AttributeError, ValueError):
        raise ProviderError("asr_fallback_failed") from None


def synthesize(config, text, *, socket_factory=connect, mark=None):
    parameters = {"text_type": "PlainText", "voice": config["voice"], "format": "pcm",
                  "sample_rate": config["sampleRate"], "rate": config["rate"],
                  "pitch": config.get("pitch", 1), "volume": config.get("volume", 50)}
    return dash_stream(config, "tts", "SpeechSynthesizer", parameters, text, socket_factory=socket_factory, mark=mark)


def _qwen_oss_audio_url(url):
    """Only use Aliyun's result URL, never forward the API key or follow redirects."""
    try:
        parts = urlsplit(url)
        return (parts.scheme == "https" and parts.port in (None, 443) and not parts.username
                and not parts.password and re.fullmatch(r"[a-z0-9.-]+\.oss-[a-z0-9-]+\.aliyuncs\.com",
                                                         parts.hostname or ""))
    except ValueError:
        return False


async def _qwen_audio_payloads(response):
    if "text/event-stream" in response.headers.get("content-type", "").lower():
        async for line in response.aiter_lines():
            if not line.startswith("data:"):
                continue
            data = line[5:].strip()
            if data == "[DONE]":
                return
            if data:
                yield json.loads(data)
    else:
        await response.aread()
        yield response.json()


async def _qwen_audio_segment(client, config, text, mark=None):
    params = {"format": "pcm", "sample_rate": config["sampleRate"], "rate": config["rate"],
              "volume": config["volume"], "pitch": config.get("pitch", 1)}
    if config.get("instruction"):
        params["instruction"] = config["instruction"]
    body = {"model": config["model"], "input": {"text": text, "voice": config["voice"]}}
    if config.get("paramPlacement") == "parameters":
        body["parameters"] = params
    else:
        body["input"].update(params)
    headers = {"Authorization": f"Bearer {config['apiKey']}", "X-DashScope-SSE": "enable", "Accept": "text/event-stream"}
    carry = b""
    got_bytes = False
    download = ""
    try:
        if mark:
            mark("ttsSubmit")  # HTTP request dispatch, not a wire timestamp.
        async with client.stream("POST", config["endpoint"], json=body, headers=headers) as response:
            if response.status_code != 200:
                raise ProviderError("qwen_tts_rejected", provider_code=f"HTTP_{response.status_code}")
            async with aclosing(_qwen_audio_payloads(response)) as payloads:
                async for payload in payloads:
                    if payload.get("code") or payload.get("error"):
                        raise ProviderError("qwen_tts_rejected")
                    audio = (payload.get("output") or {}).get("audio") or {}
                    if audio.get("url"):
                        download = audio["url"]
                    if data := audio.get("data"):
                        got_bytes = True
                        chunk = carry + base64.b64decode(data, validate=True)
                        aligned = len(chunk) & ~1
                        carry = chunk[aligned:]
                        if aligned:
                            yield chunk[:aligned]
        if not got_bytes and isinstance(download, str) and _qwen_oss_audio_url(download):
            async with client.stream("GET", download) as response:
                content_type = response.headers.get("content-type", "").split(";")[0].strip().lower()
                if response.status_code != 200 or content_type not in ("audio/pcm", "application/octet-stream"):
                    raise ProviderError("qwen_tts_protocol")
                async for data in response.aiter_bytes():
                    got_bytes = got_bytes or bool(data)
                    chunk = carry + data
                    aligned = len(chunk) & ~1
                    carry = chunk[aligned:]
                    if aligned:
                        yield chunk[:aligned]
    except (TypeError, ValueError, AttributeError, binascii.Error):
        raise ProviderError("qwen_tts_protocol") from None
    if carry:
        raise ProviderError("invalid_pcm")
    if not got_bytes:
        raise ProviderError("empty_audio")


async def synthesize_qwen_audio(config, text_source, *, client_factory=None, mark=None):
    """Stream PCM sentence-by-sentence using Qwen-Audio's HTTP SSE, not CosyVoice's WebSocket."""
    factory = client_factory or (lambda: httpx.AsyncClient(timeout=httpx.Timeout(20.0, connect=6.0)))
    async with factory() as client:
        async for text in text_source:
            async with aclosing(_qwen_audio_segment(client, config, text, mark)) as audio:
                async for chunk in audio:
                    yield chunk


def _breeze_client():
    return httpx.AsyncClient(timeout=httpx.Timeout(20.0, connect=6.0))


def _breeze_text_parts(text, limit, *, group_long=False):
    """Group long replies at natural pauses, subject to the provider character limit."""
    while len(text) > limit or (group_long and len(text) > BREEZE_WHOLE_REPLY_CHARS):
        matches = list(BREEZE_BOUNDARY.finditer(text))
        cut = None
        if group_long:
            # Skip the optional split if it would leave a short tail or require a mid-phrase cut.
            ceiling = min(limit, BREEZE_GROUP_LOOKAHEAD, len(text.rstrip()) - BREEZE_MIN_GROUP_CHARS)
            for kind in ("sentence", "clause"):
                pauses = [match.end() for match in matches if match.lastgroup == kind
                          and BREEZE_MIN_GROUP_CHARS <= match.end() <= ceiling
                          and len(text[match.end():].lstrip()) >= BREEZE_MIN_GROUP_CHARS]
                if pauses:
                    cut = min(pauses, key=lambda end: abs(end - BREEZE_GROUP_TARGET))
                    break
        if cut is None:
            if len(text) <= limit:
                break
            # When forced to split, prefer a pause near the limit, then a word or tag boundary.
            pauses = [match.end() for match in matches if match.lastgroup in ("sentence", "clause")
                      and limit // 2 <= match.end() <= limit]
            boundaries = [match.end() for match in matches if match.end() <= limit]
            for match in matches:
                if match.lastgroup == "tag" and 0 < match.start() <= limit < match.end():
                    boundaries.append(match.start())
            cut = max(pauses or boundaries, default=limit)
        yield text[:cut]
        text = text[cut:]
    if text:
        yield text


async def synthesize_breeze(config, text, *, client_factory=None, mark=None):
    """Stream raw PCM for each Breeze text group."""
    base = str(config["endpoint"]).rstrip("/")
    url = f"{base}/v1/text-to-speech/{quote(config['voice'], safe='')}/stream"
    headers = {"xi-api-key": config["apiKey"], "Content-Type": "application/json", "Accept": "audio/pcm"}
    factory = client_factory or _breeze_client
    async with factory() as client:
        for part in _breeze_text_parts(text, BREEZE_HTTP_TEXT_LIMIT, group_long=True):
            if not part.strip():
                continue
            async with aclosing(stream_breeze_segment(client, url, headers, config, part.strip(), mark)) as audio:
                async for chunk in audio:
                    yield chunk

async def stream_breeze_segment(client, url, headers, config, text, mark=None):
    body = {"text": text, "model_id": config["model"]}
    if config.get("instruction"):
        body["instructions"] = config["instruction"]
    if config.get("languageCode"):
        body["language_code"] = config["languageCode"]
    voice_settings = {}
    speed = config.get("rate", 1)
    if speed and speed != 1:
        voice_settings["speed"] = min(2, max(.5, float(speed)))
    volume = config.get("volume", 1)
    if volume and volume != 1:
        voice_settings["volume"] = min(2, max(.01, float(volume)))
    if config.get("guidanceScale", 1) != 1:
        voice_settings["guidance_scale"] = config["guidanceScale"]
    if voice_settings:
        body["voice_settings"] = voice_settings
    if mark:
        mark("ttsSubmit")  # HTTP request dispatch, not a wire timestamp.
    async with client.stream("POST", url, params={"output_format": "pcm"}, headers=headers, json=body) as response:
        if response.status_code != 200:
            headers = getattr(response, "headers", {})
            body = None
            if "json" in headers.get("Content-Type", "").lower():
                data = bytearray()
                async for chunk in response.aiter_bytes():
                    if len(data) + len(chunk) > 8192:
                        break
                    data.extend(chunk)
                else:
                    try:
                        body = json.loads(data)
                    except (UnicodeError, ValueError):
                        pass
            raise _breeze_error(body, "http", response.status_code, headers.get("Retry-After"))
        carry = b""
        async for chunk in response.aiter_bytes():
            if not chunk:
                continue
            # 网关分片常落在半个采样上：奇数尾字节留到下一片，保证 PCM 2 字节对齐。
            data = carry + chunk
            if len(data) % 2:
                carry, data = data[-1:], data[:-1]
            else:
                carry = b""
            if data:
                yield data
        if carry:
            raise ProviderError("invalid_pcm")


def _realtime_session_body(config):
    """Breeze realtime session：voice_settings 只接受 guidance_scale / use_speaker_boost。"""
    body = {"output_format": "pcm", "model_id": config["model"], "inactivity_timeout_seconds": BREEZE_IDLE_SECONDS}
    if config.get("languageCode"):
        body["language_code"] = config["languageCode"]
    instruction = (config.get("instruction") or "").strip()
    if instruction:
        body["instructions"] = instruction[:1000]
    if config.get("guidanceScale", 1) != 1:
        body["voice_settings"] = {"guidance_scale": config["guidanceScale"]}
    return body


async def create_breeze_realtime_session(config, *, client_factory=None):
    """Mint a short-lived realtime TTS session. Raises RealtimeUnavailable when detail is unsupported."""
    base = str(config["endpoint"]).rstrip("/")
    url = f"{base}/v1/text-to-speech/{quote(config['voice'], safe='')}/realtime-sessions"
    headers = {"xi-api-key": config["apiKey"], "Content-Type": "application/json"}
    factory = client_factory or _breeze_client
    try:
        async with factory() as client:
            response = await client.post(url, headers=headers, json=_realtime_session_body(config))
    except (httpx.HTTPError, TimeoutError, OSError):
        raise RealtimeUnavailable(phase="session") from None
    session = _json_error(response)
    if not 200 <= response.status_code < 300:
        raise _breeze_error(session, "session", response.status_code,
                            getattr(response, "headers", {}).get("Retry-After"), setup=True)
    if not isinstance(session, dict) or not (session.get("direct_websocket_url") or session.get("websocket_url")):
        raise RealtimeUnavailable(phase="session")
    return session


def _ready_limit(value, limit):
    return min(value, limit) if type(value) is int and value > 0 else limit


class BreezeConnection:
    def __init__(self, socket, ready):
        self.socket = socket
        self.max_append = _ready_limit(ready.get("max_append_bytes"), 2048)
        self.max_characters = _ready_limit(ready.get("max_turn_characters"), 1000)
        self.idle_seconds = _ready_limit(ready.get("inactivity_timeout_seconds"), BREEZE_IDLE_SECONDS)
        self.created = time.monotonic()
        self.recent = self.created
        self.lifetime = _ready_limit(ready.get("max_session_seconds"), 1800)
        self.used = False
        self.retire = False
        self.active_turn_id = None
        self.turn_committed = False
        self.require_audio_start = False

    def finish_turn(self):
        self.active_turn_id = None
        self.turn_committed = False
        self.used = True
        self.recent = time.monotonic()

    def available(self):
        now = time.monotonic()
        return (self.active_turn_id is None and not self.retire and self.socket.state is State.OPEN
                and now - self.recent < max(.1, self.idle_seconds - 2)
                and now - self.created < self.lifetime - min(120, self.lifetime / 2))


async def connect_breeze_realtime(session, *, connect_factory=connect):
    """Wait for session.ready. The returned connection is owned by the conversation."""
    secret = session.get("client_secret")
    direct = session.get("direct_websocket_url")
    options = {"open_timeout": 6, "close_timeout": .5, "max_size": 512_000}
    if isinstance(direct, str) and direct:
        url = direct
        protocols = ["breeze-realtime-v1"]
        if isinstance(secret, str) and secret:
            protocols.append(f"breeze-realtime-token.{secret}")
        options["subprotocols"] = protocols
    else:
        url = session.get("websocket_url")
        if not isinstance(url, str) or not url:
            raise RealtimeUnavailable(phase="connect")
    try:
        socket = await connect_factory(url, **options)
    except InvalidStatus as error:
        response = error.response
        try:
            body = json.loads(response.body) if response.body and len(response.body) <= 8192 else None
        except (UnicodeError, ValueError):
            body = None
        raise _breeze_error(body, "connect", response.status_code, response.headers.get("Retry-After"), setup=True) from None
    except Exception:
        raise RealtimeUnavailable(phase="connect") from None
    try:
        if direct and getattr(socket, "subprotocol", None) != "breeze-realtime-v1":
            raise RealtimeUnavailable(phase="ready")
        async with asyncio.timeout(7):
            while True:
                raw_event = await socket.recv()
                if isinstance(raw_event, bytes):
                    raise RealtimeUnavailable(phase="ready")
                body = json.loads(raw_event)
                kind = body.get("type") if isinstance(body, dict) else None
                if kind == "session.ready":
                    fmt = body.get("audio_format")
                    expected = {"codec": "pcm_s16le", "sample_rate": BREEZE_RATE, "channels": 1, "sample_width_bits": 16}
                    if isinstance(fmt, dict) and any(fmt.get(key, value) != value for key, value in expected.items()):
                        raise RealtimeUnavailable(phase="ready")
                    return BreezeConnection(socket, body)
                if kind == "error":
                    raise _breeze_error(body, "ready", setup=True)
                if kind == "session.closed":
                    raise RealtimeUnavailable(phase="ready")
    except (asyncio.CancelledError, ProviderError):
        await close_breeze_socket(socket)
        raise
    except Exception:
        await close_breeze_socket(socket)
        raise RealtimeUnavailable(phase="ready") from None


async def close_breeze_socket(socket):
    try:
        await asyncio.wait_for(socket.close(), 0.6)
    except Exception:
        pass


async def _settle_interrupted_breeze_turn(connection):
    """Drain old PCM without playing it. Only an unambiguous turn boundary is reusable."""
    socket, turn_id = connection.socket, connection.active_turn_id
    if turn_id is None or not connection.turn_committed or connection.retire or socket.state is not State.OPEN:
        return False

    async def terminal():
        # The old sender and reader have already exited. This task owns the socket until it is ready again.
        while True:
            message = await socket.recv()
            if isinstance(message, bytes):
                continue  # Binary PCM has no turn ID; never carry it into the next turn.
            event = json.loads(message)
            if not isinstance(event, dict):
                return None
            kind = event.get("type")
            if kind in ("turn.done", "turn.cancelled"):
                return kind if event.get("turn_id") == turn_id else None
            if kind in ("error", "session.closed", "session.expiring"):
                return None

    try:
        async with asyncio.timeout(BREEZE_CANCEL_WAIT_SECONDS):
            try:
                # The provider can have finished while the application was still pacing old audio.
                # Read what is already buffered without waiting. Cancelling websockets.recv() is safe.
                async with asyncio.timeout(0):
                    outcome = await terminal()
            except TimeoutError:
                await socket.send(json.dumps({"type": "turn.cancel"}))
                outcome = await terminal()
                # If completion raced the cancel, a cancel error may still follow turn.done.
                if outcome != "turn.cancelled":
                    return False
            if outcome is None:
                return False
    except (TimeoutError, ConnectionClosed, OSError, TypeError, ValueError):
        return False
    connection.finish_turn()
    connection.require_audio_start = True
    return True


class BreezeSession:
    """One physical connection and one bounded setup task per configured conversation."""

    def __init__(self, config):
        self.config = config
        self.connection = None
        self.setup = None
        self.failure = None
        self.retry_at = 0
        self.closed = False

    def warm(self):
        connection = self.connection
        if (self.closed or self.setup or time.monotonic() < self.retry_at
                or (connection and (connection.active_turn_id is not None or connection.available()))):
            return
        self.setup = asyncio.create_task(self._open())

    def recover_after_interrupt(self, connection):
        if not self.closed and not self.setup and self.connection is connection and not connection.available():
            # Neither cancellation acknowledgement nor reconnect should block ASR or clearing the output queue.
            self.setup = asyncio.create_task(self._open(recover=True))

    def _failed(self, error):
        self.failure = error
        if error.provider_code in BREEZE_CONFIG_ERRORS and error.phase != "connect":
            # Credentials and synthesis settings are fixed for this call.
            self.retry_at = float("inf")
        else:
            self.retry_at = time.monotonic() + max(BREEZE_SETUP_RETRY_SECONDS, error.retry_after or 0)

    async def _open(self, *, recover=False):
        try:
            stale = self.connection
            if stale:
                if recover and await _settle_interrupted_breeze_turn(stale) and stale.available():
                    return
                await self.discard(stale)
            if time.monotonic() < self.retry_at:
                return
            async with asyncio.timeout(BREEZE_WARMUP_SECONDS):
                session = await create_breeze_realtime_session(self.config)
                self.connection = await connect_breeze_realtime(session)
                self.failure = None
        except ProviderError as error:
            self._failed(error)
        except TimeoutError:
            self._failed(RealtimeUnavailable("breeze_setup_timeout", phase="ready"))
        finally:
            self.setup = None

    async def acquire(self):
        if self.closed:
            return None, "breeze_realtime_unavailable"
        self.warm()
        if self.setup:
            try:
                async with asyncio.timeout(BREEZE_READY_WAIT_SECONDS):
                    await asyncio.shield(self.setup)
            except TimeoutError:
                # Let the bounded background warm-up finish for later turns.
                return None, "breeze_setup_wait"
        if self.connection and self.connection.available():
            return self.connection, None
        if self.failure and not isinstance(self.failure, RealtimeUnavailable):
            raise self.failure
        reason = (self.failure.provider_code or self.failure.code) if self.failure else "breeze_realtime_unavailable"
        return None, reason

    async def discard(self, connection, error=None):
        connection.retire = True
        if error and (error.provider_code in BREEZE_CAPACITY_CODES or error.retry_after):
            self._failed(error)
        # Keep ownership until close completes so session shutdown can still close a cancelled setup's socket.
        await close_breeze_socket(connection.socket)
        if self.connection is connection:
            self.connection = None

    async def close(self):
        self.closed = True
        if self.setup:
            self.setup.cancel()
            await asyncio.gather(self.setup, return_exceptions=True)
            self.setup = None
        if self.connection:
            await self.discard(self.connection)


def _append_chunks(text, limit):
    """Split a text delta on UTF-8 character boundaries."""
    data = text.encode("utf-8")
    while data:
        cut = min(limit, len(data))
        while cut < len(data) and (data[cut] & 0xC0) == 0x80:
            cut -= 1
        if not cut:
            raise ProviderError("breeze_protocol", phase="turn")
        yield data[:cut].decode("utf-8")
        data = data[cut:]


async def _breeze_turn(connection, text, mark=None, on_ttfa=None):
    socket = connection.socket
    if connection.active_turn_id is not None:
        raise ProviderError("breeze_protocol", phase="turn")
    turn_id = connection.active_turn_id = uuid4().hex
    carry = b""
    receiver = None

    async def send_text():
        await socket.send(json.dumps({"type": "turn.start", "turn_id": turn_id}))
        groups = _breeze_text_parts(text, connection.max_characters, group_long=True)
        for index, group in enumerate(groups):
            if index:
                await socket.send(json.dumps({"type": "text.flush"}))
                if mark:
                    mark("ttsCommit")
            for piece in _append_chunks(group, connection.max_append):
                await socket.send(json.dumps({"type": "text.append", "text": piece}, ensure_ascii=False))
                if mark:
                    mark("ttsSubmit")
        await socket.send(json.dumps({"type": "turn.end"}))
        # If interrupted during a write, close instead of trying to reuse a possibly partial turn.
        connection.turn_committed = True
        if mark:
            mark("ttsCommit")

    sender = asyncio.create_task(send_text())
    try:
        while True:
            receiver = asyncio.create_task(socket.recv())
            async with asyncio.timeout(20):
                if not sender.done():
                    await asyncio.wait([sender, receiver], return_when=asyncio.FIRST_COMPLETED)
                # Preserve a structured rejection when close races send. Otherwise propagate LLM errors.
                if sender.done():
                    failure = sender.exception()
                    if failure is not None and not isinstance(failure, ConnectionClosed):
                        raise failure
                message = await receiver
            if isinstance(message, bytes):
                if connection.require_audio_start:
                    continue  # After recovery, accept PCM only after the new turn's matching audio.started.
                data = carry + message
                carry, data = (data[-1:], data[:-1]) if len(data) % 2 else (b"", data)
                if data:
                    yield data
                continue
            try:
                body = json.loads(message)
            except (TypeError, ValueError):
                raise ProviderError("breeze_protocol", phase="turn") from None
            kind = body.get("type") if isinstance(body, dict) else None
            if kind in ("audio.started", "turn.done", "turn.cancelled") and body.get("turn_id") == turn_id:
                if kind == "turn.cancelled":
                    raise ProviderError("breeze_turn_cancelled", phase="turn")
                if on_ttfa:
                    ttfa = body.get("ttfa_ms")
                    if type(ttfa) is int and 0 <= ttfa < 2**53:
                        on_ttfa(ttfa)
                if kind == "audio.started":
                    connection.require_audio_start = False
                    continue
                await sender
                if carry:
                    raise ProviderError("invalid_pcm", phase="turn")
                connection.finish_turn()
                return
            if kind == "error":
                raise _breeze_error(body, "turn")
            if kind == "session.closed":
                raise ProviderError("breeze_stream_closed", phase="turn")
            if kind == "session.expiring":
                connection.retire = True
    except (ConnectionClosed, OSError):
        raise ProviderError("breeze_stream_closed", phase="turn") from None
    except TimeoutError:
        raise ProviderError("breeze_stream_timeout", phase="turn") from None
    finally:
        if receiver is not None:
            receiver.cancel()
        sender.cancel()
        await asyncio.gather(*[task for task in (sender, receiver) if task is not None], return_exceptions=True)


async def synthesize_breeze_realtime(connection, text, *, mark=None, on_ttfa=None):
    """Stream audio. On interruption the owner settles or replaces the socket after the stream exits."""
    for part in _breeze_text_parts(text, connection.max_characters):
        if part.strip():
            async with aclosing(_breeze_turn(connection, part, mark, on_ttfa)) as audio:
                async for chunk in audio:
                    yield chunk
            # A very long reply can require multiple provider turns; report only the first.
            on_ttfa = None


async def complete(config, history):
    async with AsyncOpenAI(api_key=config["apiKey"], base_url=config["baseUrl"], timeout=20, max_retries=0) as client:
        async with await client.chat.completions.create(
            model=config["model"], messages=[{"role": "system", "content": config["prompt"]}, *history],
            stream=True, temperature=config["temperature"], max_tokens=config["maxTokens"],
            extra_body=config.get("thinkingParams") or None,
        ) as response:
            async for chunk in response:
                if chunk.choices:
                    content = chunk.choices[0].delta.content
                    if content:
                        yield content
