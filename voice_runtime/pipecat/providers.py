"""Streaming provider protocols. Keep requests and raw provider errors out of diagnostics."""

import asyncio
import json
import re
from contextlib import aclosing
from urllib.parse import quote
from uuid import uuid4

import httpx
from openai import AsyncOpenAI
from websockets.asyncio.client import connect

ASR_RATE = 16000
BREEZE_RATE = 24000


class ProviderError(Exception):
    def __init__(self, code):
        super().__init__(code)
        self.code = code


class RealtimeUnavailable(Exception):
    """Breeze 实时 WebSocket 不可用（老中转/未开通/连接失败），调用方可退回 HTTP 流式。"""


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


async def dash_stream(config, task, function, parameters, source, *, socket_factory=connect):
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

        async def send():
            async for item in source:
                if task == "asr":
                    if not isinstance(item, bytes) or not item or len(item) % 2:
                        raise ProviderError("invalid_pcm")
                    await socket.send(item)
                else:
                    await socket.send(wire("continue-task", task_id, {"input": {"text": item}}))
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
                    return
                if name == "result-generated" and task == "asr":
                    yield payload.get("output", {}).get("sentence", {})
        finally:
            if receiver is not None:
                receiver.cancel()
            sender.cancel()
            await asyncio.gather(*[t for t in (sender, receiver) if t is not None], return_exceptions=True)


async def recognize(config, audio, partial, *, socket_factory=connect):
    parameters = {"format": "pcm", "sample_rate": ASR_RATE}
    if config["languages"]:
        parameters["language_hints"] = config["languages"]
    if config.get("hotWords"):
        parameters["vocabulary"] = dict.fromkeys(config["hotWords"], 5)
    if config["vocabularyId"]:
        parameters["vocabulary_id"] = config["vocabularyId"]
    sentences = {}
    async with aclosing(dash_stream(config, "asr", "recognition", parameters, audio, socket_factory=socket_factory)) as stream:
        async for sentence in stream:
            text = sentence.get("text", "").strip()
            if not text:
                continue
            if sentence.get("sentence_end"):
                sentences[sentence.get("begin_time", len(sentences))] = text
                partial("".join(sentences.values()))
            else:
                partial("".join(sentences.values()) + text)
    result = "".join(sentences.values()).strip()
    if not result:
        raise ProviderError("empty_transcript")
    return result


def synthesize(config, text, *, socket_factory=connect):
    parameters = {"text_type": "PlainText", "voice": config["voice"], "format": "pcm",
                  "sample_rate": config["sampleRate"], "rate": config["rate"],
                  "pitch": config.get("pitch", 1), "volume": config.get("volume", 50)}
    return dash_stream(config, "tts", "SpeechSynthesizer", parameters, text, socket_factory=socket_factory)


def _breeze_client():
    return httpx.AsyncClient(timeout=httpx.Timeout(20.0, connect=6.0))


async def synthesize_breeze(config, text_source, *, client_factory=None):
    """Breeze Blue 流式合成：每个分句一次 POST，响应为 chunked 裸 PCM 字节流。"""
    base = str(config["endpoint"]).rstrip("/")
    url = f"{base}/v1/text-to-speech/{quote(config['voice'], safe='')}/stream"
    headers = {"xi-api-key": config["apiKey"], "Content-Type": "application/json", "Accept": "audio/pcm"}
    factory = client_factory or _breeze_client
    async with factory() as client:
        async for text in text_source:
            text = (text or "").strip()
            if not text:
                continue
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
            if voice_settings:
                body["voice_settings"] = voice_settings
            async with client.stream("POST", url, params={"output_format": "pcm"}, headers=headers, json=body) as response:
                if response.status_code != 200:
                    raise ProviderError("provider_rejected")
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
    body = {"output_format": "pcm", "model_id": config["model"], "inactivity_timeout_seconds": 30}
    if config.get("languageCode"):
        body["language_code"] = config["languageCode"]
    instruction = (config.get("instruction") or "").strip()
    if instruction:
        body["instructions"] = instruction[:1000]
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
        raise RealtimeUnavailable() from None
    if response.status_code in (400, 401, 403, 422):
        # 参数/权限错误不是「不支持实时」，别静默退回 HTTP 掩盖真实错误
        raise ProviderError("provider_rejected")
    if response.status_code != 200:
        raise RealtimeUnavailable()
    try:
        session = response.json()
        secret = session["client_secret"]
        websocket_url = session["websocket_url"]
    except (ValueError, KeyError, TypeError):
        raise RealtimeUnavailable() from None
    if not isinstance(secret, str) or not isinstance(websocket_url, str) or not websocket_url:
        raise RealtimeUnavailable()
    return session


async def connect_breeze_realtime(session, *, connect_factory=connect):
    """Open the realtime WebSocket and wait for session.ready. Caller owns closing it."""
    secret = session.get("client_secret")
    direct = session.get("direct_websocket_url")
    options = {"open_timeout": 6, "close_timeout": 1, "max_size": 512_000}
    use_direct = isinstance(direct, str) and bool(direct)
    if use_direct:
        url = direct
        protocols = ["breeze-realtime-v1"]
        if isinstance(secret, str) and secret:
            protocols.append(f"breeze-realtime-token.{secret}")
        options["subprotocols"] = protocols
    else:
        url = session.get("websocket_url")
        if not isinstance(url, str) or not url:
            raise RealtimeUnavailable()
    try:
        socket = await connect_factory(url, **options)
    except Exception:
        raise RealtimeUnavailable() from None
    try:
        if use_direct and getattr(socket, "subprotocol", None) != "breeze-realtime-v1":
            raise RealtimeUnavailable()
        async with asyncio.timeout(7):
            while True:
                message = await socket.recv()
                if isinstance(message, bytes):
                    raise RealtimeUnavailable()
                body = json.loads(message)
                if isinstance(body, dict) and body.get("type") == "session.ready":
                    return socket
                if isinstance(body, dict) and body.get("type") == "error":
                    raise RealtimeUnavailable()
    except Exception:
        try:
            await socket.close()
        except Exception:
            pass
        raise RealtimeUnavailable() from None


def _append_chunks(text):
    """Split one delta into <=2048 UTF-8 byte pieces without cutting a code point."""
    data = text.encode("utf-8")
    while data:
        cut = min(2048, len(data))
        while cut < len(data) and (data[cut] & 0xC0) == 0x80:
            cut -= 1
        yield data[:cut].decode("utf-8")
        data = data[cut:]


async def synthesize_breeze_realtime(config, socket, text_source):
    """官方推荐：一条 WebSocket 承载整轮回复，LLM 增量文本按句 flush，实时返回裸 PCM。"""
    carry = b""
    sender = None
    receiver = None
    completed = False

    async def send_text():
        await socket.send(json.dumps({"type": "turn.start", "turn_id": "turn_1"}))
        unflushed = ""
        async for text in text_source:
            text = (text or "").strip()
            if not text:
                continue
            for piece in _append_chunks(text):
                await socket.send(json.dumps({"type": "text.append", "text": piece}, ensure_ascii=False))
            unflushed += text
            # 句末标点（含逗号/顿号这类自然停顿）立刻 flush；长句没有标点时也别一直攒到 turn.end
            if re.search(r"[。！？.!?；;…\n，,、：:]\s*$", text) or len(unflushed) >= 40:
                await socket.send(json.dumps({"type": "text.flush"}))
                unflushed = ""
        await socket.send(json.dumps({"type": "turn.end"}))

    try:
        sender = asyncio.create_task(send_text())
        while True:
            receiver = asyncio.create_task(socket.recv())
            async with asyncio.timeout(20):
                if not sender.done():
                    await asyncio.wait([sender, receiver], return_when=asyncio.FIRST_COMPLETED)
                if sender.done():
                    sender.result()
                message = await receiver
            if isinstance(message, bytes):
                data = carry + message
                if len(data) % 2:
                    carry, data = data[-1:], data[:-1]
                else:
                    carry = b""
                if data:
                    yield data
                continue
            try:
                body = json.loads(message)
            except (TypeError, ValueError):
                raise ProviderError("provider_rejected") from None
            kind = body.get("type") if isinstance(body, dict) else None
            if kind == "turn.done":
                if carry:
                    raise ProviderError("invalid_pcm")
                completed = True
                return
            if kind in ("error", "turn.cancelled", "session.closed"):
                raise ProviderError("provider_rejected")
    finally:
        if receiver is not None:
            receiver.cancel()
        if sender is not None:
            sender.cancel()
        await asyncio.gather(*[task for task in (sender, receiver) if task is not None], return_exceptions=True)
        try:
            if not completed:
                await asyncio.wait_for(socket.send(json.dumps({"type": "turn.cancel"})), 0.5)
        except Exception:
            pass
        try:
            await asyncio.wait_for(socket.send(json.dumps({"type": "session.close"})), 0.5)
        except Exception:
            pass
        try:
            await asyncio.wait_for(socket.close(), 1)
        except Exception:
            pass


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
