import asyncio
import json
import os
import tempfile
import unittest
from contextlib import aclosing
from pathlib import Path
from unittest.mock import patch

from bot import Speech, VoiceTurns
from events import Events, Turn
from providers import (ProviderError, RealtimeUnavailable, connect_breeze_realtime,
                       create_breeze_realtime_session, recognize, synthesize, synthesize_breeze,
                       synthesize_breeze_realtime)

CONFIG = {"apiKey": "dummy-key", "model": "mock", "voice": "mock-voice", "sampleRate": 24000,
          "rate": 1, "languages": ["zh"], "vocabularyId": "vocab-123"}


async def items(*values):
    for item in values:
        yield item


class Socket:
    def __init__(self, script=(), receive_forever=False):
        self.script = script
        self.receive_forever = receive_forever
        self.incoming = asyncio.Queue()
        self.requests = []
        self.closed = False

    async def __aenter__(self):
        return self

    async def __aexit__(self, *exc):
        self.closed = True

    async def send(self, message):
        if isinstance(message, bytes):
            self.requests.append(message)
            return
        body = json.loads(message)
        self.requests.append(body)
        task = body["header"]["task_id"]
        action = body["header"]["action"]

        def emit(event, **payload):
            self.incoming.put_nowait(json.dumps({"header": {"event": event, "task_id": task}, "payload": payload}))

        if action == "run-task":
            emit("task-started")
        if action == "finish-task" and not self.receive_forever:
            for reply in self.script:
                if isinstance(reply, bytes):
                    self.incoming.put_nowait(reply)
                elif isinstance(reply, str):
                    emit(reply)
                else:
                    emit("result-generated", output={"sentence": reply})
            emit("task-finished")

    async def recv(self):
        return await self.incoming.get()


class ProvidersTest(unittest.IsolatedAsyncioTestCase):
    async def test_asr_and_hotword_parameters(self):
        socket = Socket([{"text": "你"}, {"text": "你好", "sentence_end": True, "begin_time": 0}])
        seen = []
        result = await recognize(CONFIG, items(b"\x01\0"), seen.append, socket_factory=lambda *_a, **_kw: socket)
        self.assertEqual(result, "你好")
        self.assertEqual(seen, ["你", "你好"])
        params = socket.requests[0]["payload"]["parameters"]
        self.assertEqual(params, {"format": "pcm", "sample_rate": 16000, "language_hints": ["zh"], "vocabulary_id": "vocab-123"})
        self.assertTrue(socket.closed)

    async def test_provider_error_and_empty(self):
        for name, script in [("empty_transcript", []), ("provider_rejected", ["task-failed"]), ("invalid_pcm", [b"bad"])]:
            socket = Socket(script)
            with self.assertRaisesRegex(ProviderError, name):
                await recognize(CONFIG, items(b"\0\0"), lambda text: None, socket_factory=lambda *_a, **_kw: socket)
            self.assertTrue(socket.closed)

    async def test_pcm_and_cancellation(self):
        socket = Socket([b"\x01\0"])
        chunks = [chunk async for chunk in synthesize(CONFIG, items("你好"), socket_factory=lambda *_a, **_kw: socket)]
        self.assertEqual(chunks, [b"\x01\0"])
        self.assertEqual(socket.requests[1]["payload"]["input"]["text"], "你好")
        bad = Socket([b"\0"])
        with self.assertRaisesRegex(ProviderError, "invalid_pcm"):
            async for _ in synthesize(CONFIG, items("text"), socket_factory=lambda *_a, **_kw: bad):
                pass
        hanging = Socket(receive_forever=True)
        async with aclosing(synthesize(CONFIG, items("text"), socket_factory=lambda *_a, **_kw: hanging)) as stream:
            task = asyncio.create_task(anext(stream))
            while len(hanging.requests) < 3:
                await asyncio.sleep(0)
            task.cancel()
            with self.assertRaises(asyncio.CancelledError):
                await task
        self.assertTrue(hanging.closed)


class BreezeResponse:
    def __init__(self, chunks, status=200):
        self.chunks = chunks
        self.status_code = status

    async def __aenter__(self):
        return self

    async def __aexit__(self, *exc):
        return None

    async def aiter_bytes(self):
        for chunk in self.chunks:
            yield chunk


class BreezeClient:
    def __init__(self, responses):
        self.responses = list(responses)
        self.calls = []

    async def __aenter__(self):
        return self

    async def __aexit__(self, *exc):
        return None

    def stream(self, method, url, params=None, headers=None, json=None):
        self.calls.append({"method": method, "url": url, "params": params, "headers": headers, "json": json})
        return self.responses.pop(0)


class BreezeProvidersTest(unittest.IsolatedAsyncioTestCase):
    BREEZE = {"provider": "breeze", "endpoint": "https://api.breeze.blue", "apiKey": "brz_test",
              "model": "breeze-tts-2", "voice": "voc_123", "sampleRate": 24000, "rate": 1.2,
              "volume": 0.8, "instruction": "温柔一点", "languageCode": "zh"}

    async def test_breeze_streams_aligned_pcm_per_sentence(self):
        client = BreezeClient([
            BreezeResponse([b"\x01\x02\x03", b"\x04\x05\x06"]),
            BreezeResponse([b"\x06\x07"]),
        ])
        chunks = [chunk async for chunk in synthesize_breeze(self.BREEZE, items("你好。", " ", "再见。"),
                                                           client_factory=lambda: client)]
        self.assertEqual(chunks, [b"\x01\x02", b"\x03\x04\x05\x06", b"\x06\x07"])
        self.assertTrue(all(len(chunk) % 2 == 0 for chunk in chunks))
        self.assertEqual(len(client.calls), 2)
        call = client.calls[0]
        self.assertEqual(call["method"], "POST")
        self.assertEqual(call["url"], "https://api.breeze.blue/v1/text-to-speech/voc_123/stream")
        self.assertEqual(call["params"], {"output_format": "pcm"})
        self.assertEqual(call["headers"]["xi-api-key"], "brz_test")
        self.assertEqual(call["json"]["model_id"], "breeze-tts-2")
        self.assertEqual(call["json"]["text"], "你好。")
        self.assertEqual(call["json"]["instructions"], "温柔一点")
        self.assertEqual(call["json"]["language_code"], "zh")
        self.assertEqual(call["json"]["voice_settings"], {"speed": 1.2, "volume": 0.8})
        self.assertEqual(client.calls[1]["json"]["text"], "再见。")

    async def test_breeze_errors_and_odd_tail(self):
        rejected = BreezeClient([BreezeResponse([b""], status=401)])
        with self.assertRaisesRegex(ProviderError, "provider_rejected"):
            async for _ in synthesize_breeze(self.BREEZE, items("你好"), client_factory=lambda: rejected):
                pass
        odd = BreezeClient([BreezeResponse([b"\x01\x02\x03"])])
        with self.assertRaisesRegex(ProviderError, "invalid_pcm"):
            async for _ in synthesize_breeze(self.BREEZE, items("你好"), client_factory=lambda: odd):
                pass


class SessionResponse:
    def __init__(self, status=200, payload=None):
        self.status_code = status
        self.payload = payload or {}

    def json(self):
        return self.payload


class SessionClient:
    def __init__(self, response):
        self.response = response
        self.calls = []

    async def __aenter__(self):
        return self

    async def __aexit__(self, *exc):
        return None

    async def post(self, url, headers=None, json=None):
        self.calls.append({"url": url, "headers": headers, "json": json})
        return self.response


class RealtimeSocket:
    def __init__(self, subprotocol=None, chunks=()):
        self.incoming = asyncio.Queue()
        self.sent = []
        self.closed = False
        self.subprotocol = subprotocol
        self.chunks = list(chunks)

    async def send(self, message):
        body = json.loads(message)
        self.sent.append(body)
        if body.get("type") == "turn.end":
            for item in self.chunks:
                self.incoming.put_nowait(item)
            self.incoming.put_nowait(json.dumps({"type": "turn.done", "turn_id": "turn_1"}))

    async def recv(self):
        return await self.incoming.get()

    async def close(self, code=None):
        self.closed = True


class BreezeRealtimeTest(unittest.IsolatedAsyncioTestCase):
    CONFIG = {**BreezeProvidersTest.BREEZE, "rate": 1, "volume": 1}

    async def test_session_fields_and_direct_websocket(self):
        client = SessionClient(SessionResponse(payload={
            "client_secret": "sec_1", "websocket_url": "wss://api.breeze.blue/v1/text-to-speech/voc_123/stream-input?client_secret=sec_1",
            "direct_websocket_url": "wss://api.breeze.blue/v1/text-to-speech/voc_123/stream-input",
            "expires_at": "2026-12-15T00:00:00Z",
        }))
        session = await create_breeze_realtime_session(self.CONFIG, client_factory=lambda: client)
        self.assertEqual(client.calls[0]["url"],
                         "https://api.breeze.blue/v1/text-to-speech/voc_123/realtime-sessions")
        self.assertEqual(client.calls[0]["headers"]["xi-api-key"], "brz_test")
        body = client.calls[0]["json"]
        self.assertEqual(body, {"output_format": "pcm", "model_id": "breeze-tts-2",
                                "inactivity_timeout_seconds": 30, "language_code": "zh",
                                "instructions": "温柔一点"})
        socket = RealtimeSocket(subprotocol="breeze-realtime-v1")
        socket.incoming.put_nowait(json.dumps({"type": "session.ready", "audio_format": {"codec": "pcm_s16le"}}))
        seen = {}

        async def connect_factory(url, **options):
            seen.update(url=url, options=options)
            return socket

        connected = await connect_breeze_realtime(session, connect_factory=connect_factory)
        self.assertIs(connected, socket)
        self.assertEqual(seen["url"], "wss://api.breeze.blue/v1/text-to-speech/voc_123/stream-input")
        self.assertEqual(seen["options"]["subprotocols"], ["breeze-realtime-v1", "breeze-realtime-token.sec_1"])

    async def test_streams_pcm_and_flushes_at_sentence_boundaries(self):
        socket = RealtimeSocket(chunks=[b"\x01\x02\x03", b"\x04\x05\x06"])
        chunks = [chunk async for chunk in synthesize_breeze_realtime(
            self.CONFIG, socket, items("你好。", "再见！"))]
        self.assertEqual(chunks, [b"\x01\x02", b"\x03\x04\x05\x06"])
        self.assertTrue(all(len(chunk) % 2 == 0 for chunk in chunks))
        self.assertEqual([m["type"] for m in socket.sent],
                         ["turn.start", "text.append", "text.flush", "text.append", "text.flush",
                          "turn.end", "session.close"])
        self.assertTrue(socket.closed)

    async def test_fallback_signals_and_cancel(self):
        unsupported = SessionClient(SessionResponse(status=404))
        with self.assertRaises(RealtimeUnavailable):
            await create_breeze_realtime_session(self.CONFIG, client_factory=lambda: unsupported)
        denied = SessionClient(SessionResponse(status=401))
        with self.assertRaises(ProviderError):
            await create_breeze_realtime_session(self.CONFIG, client_factory=lambda: denied)
        odd = RealtimeSocket(chunks=[b"\x01"])
        with self.assertRaisesRegex(ProviderError, "invalid_pcm"):
            async for _ in synthesize_breeze_realtime(self.CONFIG, odd, items("你好。")):
                pass

        hanging = RealtimeSocket()

        async def noop():
            await asyncio.sleep(60)

        hanging.recv = noop
        stream = synthesize_breeze_realtime(self.CONFIG, hanging, items("你好。"))
        task = asyncio.create_task(anext(stream))
        for _ in range(20):
            if any(m["type"] == "turn.end" for m in hanging.sent):
                break
            await asyncio.sleep(0.01)
        task.cancel()
        with self.assertRaises(asyncio.CancelledError):
            await task
        self.assertIn("turn.cancel", [m["type"] for m in hanging.sent])
        self.assertTrue(hanging.closed)


class Connection:
    def __init__(self):
        self.messages = []

    def send_app_message(self, message):
        self.messages.append(message)


class TurnsTest(unittest.IsolatedAsyncioTestCase):
    async def test_multi_turn_context_events_and_audio_opt_in(self):
        config = {"mode": "live", "saveAudio": False, "asr": CONFIG, "llm": CONFIG, "tts": CONFIG}
        connection = Connection()
        events = Events(connection, "test-session", config, 0)
        processor = VoiceTurns(config, events)
        llm_inputs = []

        async def asr(_config, frames, partial):
            async for _ in frames:
                partial("dummy-key")
            return "你好"

        async def llm(_config, history):
            llm_inputs.append(history)
            yield "回答。"

        async def tts(_config, text):
            async for _ in text:
                yield b"\0\0" * 240

        pushed = []

        async def capture(frame):
            pushed.append(frame)

        with tempfile.TemporaryDirectory() as path, patch.dict(os.environ, {"PIPECAT_LOG_DIR": path}), \
                patch("bot.recognize", asr), patch("bot.complete", llm), patch("bot.synthesize", tts), \
                patch.object(processor, "push_frame", capture):
            for _ in range(2):
                speech = Speech(False, [b"\0\0"])
                speech.audio.put_nowait(None)
                await processor.respond(speech)
            self.assertEqual([len(context) for context in llm_inputs], [1, 3])
            self.assertEqual(pushed[0].sample_rate, 24000)
            self.assertEqual(len(list(Path(path).glob("*.json"))), 2)
            self.assertFalse(list(Path(path).glob("*.wav")))
            for log in Path(path).glob("*.json"):
                self.assertNotIn("dummy-key", log.read_text(encoding="utf-8"))
            partial = next(event for event in connection.messages if event["type"] == "user.transcript.partial")
            self.assertEqual(partial["data"]["text"], "[redacted]")
            self.assertTrue(partial["turnId"])
            self.assertEqual(partial["sessionId"], "test-session")
            self.assertIsNone(await processor.command({"type": "session.end", "sessionId": "wrong"}))
            self.assertIsNone(await processor.command({"type": "session.end", "sessionId": "test-session", "data": {}}))
            self.assertEqual(await processor.command({"type": "session.end", "sessionId": "test-session"}), "session.end")
            turn = Turn(True)
            turn.capture("user", b"\0\0")
            events.finish(turn, "ok")
            self.assertEqual(len(list(Path(path).glob("*.wav"))), 1)

    async def test_breeze_selects_realtime_ws_and_falls_back_to_http(self):
        tts = {**CONFIG, "provider": "breeze", "rate": 1, "volume": 1}
        config = {"mode": "live", "saveAudio": False, "asr": CONFIG, "llm": CONFIG, "tts": tts}
        connection = Connection()
        events = Events(connection, "test-session", config, 0)
        processor = VoiceTurns(config, events)

        async def asr(_config, frames, partial):
            async for _ in frames:
                pass
            return "你好"

        async def llm(_config, history):
            yield "回答。"

        calls = []
        pushed = []

        async def capture(frame):
            pushed.append(frame)

        async def create(_tts):
            calls.append("session")
            return {"client_secret": "s", "websocket_url": "wss://example.invalid/stream-input"}

        async def connect(_session):
            calls.append("connect")
            return object()

        async def realtime(_config, _socket, text):
            calls.append("realtime")
            async for _ in text:
                pass
            yield b"\x01\x00" * 480

        async def speech():
            item = Speech(False, [])
            item.audio.put_nowait(None)
            return item

        with tempfile.TemporaryDirectory() as path, patch.dict(os.environ, {"PIPECAT_LOG_DIR": path}), \
                patch("bot.recognize", asr), patch("bot.complete", llm), patch.object(processor, "push_frame", capture), \
                patch("bot.create_breeze_realtime_session", create), patch("bot.connect_breeze_realtime", connect), \
                patch("bot.synthesize_breeze_realtime", realtime):
            await processor.respond(await speech())
        self.assertEqual(calls, ["session", "connect", "realtime"])
        self.assertTrue(any(getattr(frame, "audio", b"") for frame in pushed))

        calls.clear()
        pushed.clear()

        async def unavailable(_tts):
            calls.append("session")
            raise RealtimeUnavailable()

        async def http(_config, text):
            calls.append("http")
            async for _ in text:
                pass
            yield b"\x02\x00" * 480

        with tempfile.TemporaryDirectory() as path, patch.dict(os.environ, {"PIPECAT_LOG_DIR": path}), \
                patch("bot.recognize", asr), patch("bot.complete", llm), patch.object(processor, "push_frame", capture), \
                patch("bot.create_breeze_realtime_session", unavailable), patch("bot.synthesize_breeze", http):
            await processor.respond(await speech())
        self.assertEqual(calls, ["session", "http"])
        self.assertTrue(any(getattr(frame, "audio", b"") for frame in pushed))
