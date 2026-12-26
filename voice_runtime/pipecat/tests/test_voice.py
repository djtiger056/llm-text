import asyncio
import io
import json
import os
import tempfile
import unittest
import wave
from contextlib import aclosing
from pathlib import Path
from unittest.mock import patch

from bot import VoiceTurns
from pipecat.audio.vad.vad_analyzer import VADState
from pipecat.frames.frames import InterruptionFrame, TTSAudioRawFrame, TTSStoppedFrame
from events import Events, Turn
from speech_input import BargeInEvidence, WorkbenchVAD, join_transcripts, needs_continuation, speech_rejection
from websockets.protocol import State
import httpx
from providers import (BreezeConnection, BreezeSession, ProviderError, RealtimeUnavailable, _breeze_text_parts, connect_breeze_realtime,
                       create_breeze_realtime_session, recognize, recognize_file, synthesize, synthesize_breeze,
                       synthesize_breeze_realtime, synthesize_qwen_audio)

CONFIG = {"apiKey": "dummy-key", "model": "mock", "voice": "mock-voice", "sampleRate": 24000,
          "rate": 1, "languages": ["zh"], "vocabularyId": "vocab-123"}
LONG_BREEZE_START = "如果你现在感觉有点累，可以先把手头的事情放一放，喝口水休息一会儿。"
LONG_BREEZE_END = "等缓过来以后，我们再一起看哪些事情今天必须做完，其他的明天再说。"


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
        result = await recognize(CONFIG, items(b"\x01\0"), lambda *args: seen.append(args),
                                 socket_factory=lambda *_a, **_kw: socket)
        self.assertEqual(result, "你好")
        self.assertEqual(seen, [("你", False), ("你好", True)])
        params = socket.requests[0]["payload"]["parameters"]
        self.assertEqual(params, {"format": "pcm", "sample_rate": 16000, "language_hints": ["zh"], "vocabulary_id": "vocab-123"})
        self.assertTrue(socket.closed)

    async def test_file_fallback_sends_wav_in_memory_to_authenticated_local_bridge(self):
        pcm = b"\x01\x00" * 640
        requests = []

        async def handler(request):
            requests.append(request)
            self.assertEqual(request.url.host, "127.0.0.1")
            self.assertEqual(request.url.port, 43210)
            self.assertEqual(request.url.path, "/api/pipecat/internal/asr-fallback")
            self.assertEqual(request.headers["x-pipecat-token"], "internal-test")
            self.assertEqual(request.headers["x-api-key"], CONFIG["apiKey"])
            self.assertEqual(request.url.params["langs"], "zh")
            with wave.open(io.BytesIO(request.content), "rb") as wav:
                self.assertEqual(wav.getparams()[:3], (1, 2, 16000))
                self.assertEqual(wav.readframes(640), pcm)
            return httpx.Response(200, json={"text": "已补回"})

        with patch.dict(os.environ, {"PIPECAT_INTERNAL_TOKEN": "internal-test", "PIPECAT_NODE_PORT": "43210"}):
            result = await recognize_file(CONFIG, pcm, client_factory=lambda: httpx.AsyncClient(
                transport=httpx.MockTransport(handler)))
        self.assertEqual(result, "已补回")
        self.assertEqual(len(requests), 1)

    async def test_qwen_audio_sse_decodes_chunks_and_preserves_wire_parameters(self):
        config = {**CONFIG, "model": "qwen-audio-3.1-tts-flash", "endpoint": "https://dashscope.aliyuncs.com/api/v1/services/audio/tts/SpeechSynthesizer",
                  "instruction": "温柔一点", "paramPlacement": "parameters", "volume": 38, "pitch": 1.1}
        calls = []
        passed_first = asyncio.Event()

        class Chunks(httpx.AsyncByteStream):
            async def __aiter__(self):
                yield b'data: {"output":{"audio":{"data":"AAEC"}}}\n\n'
                await asyncio.wait_for(passed_first.wait(), 1)
                yield b'data: {"output":{"audio":{"data":"AwQF"}}}\n\ndata: [DONE]\n\n'

        async def handler(request):
            self.assertEqual(request.headers["x-dashscope-sse"], "enable")
            self.assertEqual(request.headers["authorization"], "Bearer dummy-key")
            calls.append(json.loads(request.content))
            return httpx.Response(200, headers={"Content-Type": "text/event-stream"}, stream=Chunks())

        async with aclosing(synthesize_qwen_audio(config, items("先回答。", "再回答。"), client_factory=lambda:
                            httpx.AsyncClient(transport=httpx.MockTransport(handler)))) as audio:
            self.assertEqual(await anext(audio), b"\x00\x01")
            passed_first.set()
            self.assertEqual(b"".join([chunk async for chunk in audio]), b"\x02\x03\x04\x05\x00\x01\x02\x03\x04\x05")
        self.assertEqual([body["input"] for body in calls],
                         [{"text": text, "voice": CONFIG["voice"]} for text in ("先回答。", "再回答。")])
        self.assertEqual(calls[0]["parameters"], {"format": "pcm", "sample_rate": 24000, "rate": 1,
                                                  "volume": 38, "pitch": 1.1, "instruction": "温柔一点"})

    async def test_qwen_audio_failure_does_not_repeat_billable_post_or_download_untrusted_url(self):
        config = {**CONFIG, "endpoint": "https://dashscope.aliyuncs.com/tts", "volume": 50}
        for reply, error in (({"code": "InvalidVoice", "message": CONFIG["apiKey"]}, "qwen_tts_rejected"),
                             ({"output": {"audio": {"url": "https://unrelated.example/audio"}}}, "empty_audio")):
            with self.subTest(error=error):
                calls = []
                async def handler(request):
                    calls.append(request.method)
                    return httpx.Response(200, json=reply)
                with self.assertRaisesRegex(ProviderError, error):
                    async for _ in synthesize_qwen_audio(config, items("回答"), client_factory=lambda:
                                                          httpx.AsyncClient(transport=httpx.MockTransport(handler))):
                        pass
                self.assertEqual(calls, ["POST"])

    async def test_asr_streams_100ms_packets_and_sends_tail_before_finish(self):
        packet_sent = asyncio.Event()

        class PacketSocket(Socket):
            async def send(self, message):
                await super().send(message)
                if isinstance(message, bytes):
                    packet_sent.set()

        socket = PacketSocket([{"text": "ready", "sentence_end": True}])
        chunk = b"\x01\0" * 320

        async def audio():
            for _ in range(5):
                yield chunk
            await asyncio.wait_for(packet_sent.wait(), 1)
            yield chunk

        marks = []
        result = await recognize(CONFIG, audio(), lambda *_args: None,
                                 socket_factory=lambda *_a, **_kw: socket, mark=marks.append)
        self.assertEqual(result, "ready")
        self.assertEqual(socket.requests[1:-1], [chunk * 5, chunk])
        self.assertEqual(socket.requests[-1]["header"]["action"], "finish-task")
        self.assertEqual(marks, ["asrReady", "asrFinishSent", "asrFinalReceived"])

    async def test_provider_error_and_empty(self):
        for name, script in [("empty_transcript", []), ("provider_rejected", ["task-failed"]), ("invalid_pcm", [b"bad"])]:
            socket = Socket(script)
            with self.assertRaisesRegex(ProviderError, name):
                await recognize(CONFIG, items(b"\0\0"), lambda *_args: None, socket_factory=lambda *_a, **_kw: socket)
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

    async def test_breeze_streams_aligned_pcm_for_whole_short_reply(self):
        client = BreezeClient([BreezeResponse([b"\x01\x02\x03", b"\x04\x05\x06"])])
        chunks = [chunk async for chunk in synthesize_breeze(self.BREEZE, "Hello, my friend. 再见。",
                                                           client_factory=lambda: client)]
        self.assertEqual(chunks, [b"\x01\x02", b"\x03\x04\x05\x06"])
        self.assertTrue(all(len(chunk) % 2 == 0 for chunk in chunks))
        self.assertEqual(len(client.calls), 1)
        call = client.calls[0]
        self.assertEqual(call["method"], "POST")
        self.assertEqual(call["url"], "https://api.breeze.blue/v1/text-to-speech/voc_123/stream")
        self.assertEqual(call["params"], {"output_format": "pcm"})
        self.assertEqual(call["headers"]["xi-api-key"], "brz_test")
        self.assertEqual(call["json"]["model_id"], "breeze-tts-2")
        self.assertEqual(call["json"]["text"], "Hello, my friend. 再见。")
        self.assertEqual(call["json"]["instructions"], "温柔一点")
        self.assertEqual(call["json"]["language_code"], "zh")
        self.assertEqual(call["json"]["voice_settings"], {"speed": 1.2, "volume": 0.8})

    async def test_breeze_http_groups_long_reply(self):
        client = BreezeClient([BreezeResponse([b"\x01\x02"]), BreezeResponse([b"\x03\x04"])])
        chunks = [chunk async for chunk in synthesize_breeze(self.BREEZE, LONG_BREEZE_START + LONG_BREEZE_END,
                                                           client_factory=lambda: client)]
        self.assertEqual(chunks, [b"\x01\x02", b"\x03\x04"])
        self.assertEqual([call["json"]["text"] for call in client.calls], [LONG_BREEZE_START, LONG_BREEZE_END])

    def test_breeze_text_groups_keep_short_replies_tags_and_small_tails_intact(self):
        fifty = "好" * 24 + "。" + "行" * 24 + "。"
        self.assertEqual(list(_breeze_text_parts(fifty, 1000, group_long=True)), [fifty])
        self.assertEqual(list(_breeze_text_parts(fifty + "嗯", 1000, group_long=True)), [fifty[:25], fifty[25:] + "嗯"])
        for text in ("长" * 55 + "。好。", "长" * 31 + "(pause. briefly)" + "长" * 32, "长" * 30 + "3.14" + "长" * 30):
            with self.subTest(text=text):
                self.assertEqual(list(_breeze_text_parts(text, 1000, group_long=True)), [text])
        text = "Look here (pause. briefly) next words"
        parts = list(_breeze_text_parts(text, 18))
        self.assertEqual("".join(parts), text)
        self.assertIn("(pause. briefly)", parts[1])
        self.assertTrue(all(len(part) <= 18 for part in parts))

    async def test_breeze_errors_and_odd_tail(self):
        rejected = BreezeClient([BreezeResponse([b""], status=401)])
        with self.assertRaisesRegex(ProviderError, "breeze_rejected") as rejected_error:
            async for _ in synthesize_breeze(self.BREEZE, "你好", client_factory=lambda: rejected):
                pass
        self.assertEqual(rejected_error.exception.provider_code, "HTTP_401")
        self.assertEqual(rejected_error.exception.phase, "http")
        odd = BreezeClient([BreezeResponse([b"\x01\x02\x03"])])
        with self.assertRaisesRegex(ProviderError, "invalid_pcm"):
            async for _ in synthesize_breeze(self.BREEZE, "你好", client_factory=lambda: odd):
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
    def __init__(self, subprotocol=None, chunks=(), ttfa=None):
        self.incoming = asyncio.Queue()
        self.sent = []
        self.closed = False
        self.subprotocol = subprotocol
        self.chunks = list(chunks)
        self.ttfa = ttfa
        self.state = State.OPEN
        self.turn_id = None

    async def send(self, message):
        body = json.loads(message)
        self.sent.append(body)
        if body.get("type") == "turn.start":
            self.turn_id = body["turn_id"]
        if body.get("type") == "turn.end":
            if self.ttfa is not None:
                for ttfa, turn_id in ((500, "wrong-turn"), ("123", self.turn_id), (self.ttfa, self.turn_id)):
                    self.incoming.put_nowait(json.dumps({"type": "audio.started", "turn_id": turn_id, "ttfa_ms": ttfa}))
            for item in self.chunks:
                self.incoming.put_nowait(item)
            self.incoming.put_nowait(json.dumps({"type": "turn.done", "turn_id": self.turn_id}))
            self.incoming.put_nowait(json.dumps({"type": "usage.committed", "turn_id": self.turn_id}))

    async def recv(self):
        return await self.incoming.get()

    async def close(self, code=None):
        self.closed = True
        self.state = State.CLOSED


class InterruptedRealtimeSocket(RealtimeSocket):
    """Hold the first turn open; tests control the old turn's terminal event."""

    def __init__(self, first_pcm=b"\x01\x02", **kwargs):
        super().__init__(**kwargs)
        self.first_pcm = first_pcm
        self.starts = 0
        self.first_commit = asyncio.Event()
        self.cancel_sent = asyncio.Event()

    def emit(self, kind, turn_id=None):
        self.incoming.put_nowait(json.dumps({"type": kind, "turn_id": turn_id or self.turn_id}))

    async def send(self, message):
        body = json.loads(message)
        if body["type"] == "turn.start":
            self.starts += 1
        if body["type"] == "turn.end" and self.starts == 1:
            self.sent.append(body)
            if self.first_pcm:
                self.emit("audio.started")
                self.incoming.put_nowait(self.first_pcm)
            self.first_commit.set()
        elif body["type"] == "turn.cancel":
            self.sent.append(body)
            self.cancel_sent.set()
        else:
            await super().send(message)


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
                                "inactivity_timeout_seconds": 60, "language_code": "zh",
                                "instructions": "温柔一点"})
        socket = RealtimeSocket(subprotocol="breeze-realtime-v1")
        socket.incoming.put_nowait(json.dumps({"type": "session.ready", "audio_format": {"codec": "pcm_s16le"}}))
        seen = {}

        async def connect_factory(url, **options):
            seen.update(url=url, options=options)
            return socket

        connected = await connect_breeze_realtime(session, connect_factory=connect_factory)
        self.assertIs(connected.socket, socket)
        self.assertEqual(seen["url"], "wss://api.breeze.blue/v1/text-to-speech/voc_123/stream-input")
        self.assertEqual(seen["options"]["subprotocols"], ["breeze-realtime-v1", "breeze-realtime-token.sec_1"])

    async def test_streams_pcm_with_no_flush_for_short_reply(self):
        socket = RealtimeSocket(chunks=[b"\x01\x02\x03", b"\x04\x05\x06"])
        connection = BreezeConnection(socket, {})
        marks = Turn(False)
        chunks = [chunk async for chunk in synthesize_breeze_realtime(connection, "Hello, friend. 再见！", mark=marks.mark)]
        self.assertEqual(list(marks.marks), ["ttsSubmit", "ttsCommit"])
        self.assertEqual(chunks, [b"\x01\x02", b"\x03\x04\x05\x06"])
        self.assertEqual([m["type"] for m in socket.sent], ["turn.start", "text.append", "turn.end"])
        self.assertEqual(socket.sent[1]["text"], "Hello, friend. 再见！")
        self.assertTrue(connection.used)
        self.assertTrue(connection.available())
        self.assertFalse(socket.closed)

    async def test_reports_only_valid_ttfa_for_the_matching_turn(self):
        socket = RealtimeSocket(chunks=[b"\x01\x02"], ttfa=123)
        seen = []
        chunks = [chunk async for chunk in synthesize_breeze_realtime(BreezeConnection(socket, {}), "你好。", on_ttfa=seen.append)]
        self.assertEqual(chunks, [b"\x01\x02"])
        self.assertEqual(seen, [123])

    async def test_long_reply_flushes_at_the_group_boundary_in_one_turn(self):
        socket = RealtimeSocket(chunks=[b"\x01\x02"])
        connection = BreezeConnection(socket, {})
        chunks = [chunk async for chunk in synthesize_breeze_realtime(connection, LONG_BREEZE_START + LONG_BREEZE_END)]
        self.assertEqual(chunks, [b"\x01\x02"])
        self.assertEqual([m["type"] for m in socket.sent],
                         ["turn.start", "text.append", "text.flush", "text.append", "turn.end"])
        self.assertEqual([m["text"] for m in socket.sent if m["type"] == "text.append"],
                         [LONG_BREEZE_START, LONG_BREEZE_END])
        self.assertTrue(connection.available())

    async def test_turn_limits_and_unique_ids_when_reusing_connection(self):
        socket = RealtimeSocket(chunks=[b"\x01\x02"])
        connection = BreezeConnection(socket, {"max_turn_characters": 5, "max_append_bytes": 4})
        audio = [chunk async for chunk in synthesize_breeze_realtime(connection, "你好，再见。")]
        self.assertEqual(audio, [b"\x01\x02"] * 2)
        self.assertEqual(len({m["turn_id"] for m in socket.sent if m["type"] == "turn.start"}), 2)
        pieces = [m["text"] for m in socket.sent if m["type"] == "text.append"]
        self.assertEqual("".join(pieces), "你好，再见。")
        self.assertTrue(all(len(piece.encode("utf-8")) <= 4 for piece in pieces))

    async def test_cancel_during_ready_closes_the_connected_socket(self):
        socket = RealtimeSocket()
        waiting = asyncio.Event()

        async def recv():
            waiting.set()
            await asyncio.Event().wait()

        async def connect_factory(_url, **_options):
            return socket

        socket.recv = recv
        task = asyncio.create_task(connect_breeze_realtime({"websocket_url": "wss://example.invalid/tts"},
                                                            connect_factory=connect_factory))
        await asyncio.wait_for(waiting.wait(), 1)
        task.cancel()
        with self.assertRaises(asyncio.CancelledError):
            await task
        self.assertTrue(socket.closed)

    async def test_fallback_signals_and_invalid_pcm(self):
        unsupported = SessionClient(SessionResponse(status=404))
        with self.assertRaises(RealtimeUnavailable):
            await create_breeze_realtime_session(self.CONFIG, client_factory=lambda: unsupported)
        denied = SessionClient(SessionResponse(status=401, payload={"code": "AUTH_REQUIRED", "detail": "secret"}))
        with self.assertRaisesRegex(ProviderError, "breeze_rejected") as denied_error:
            await create_breeze_realtime_session(self.CONFIG, client_factory=lambda: denied)
        self.assertNotIsInstance(denied_error.exception, RealtimeUnavailable)
        self.assertEqual(denied_error.exception.provider_code, "AUTH_REQUIRED")
        self.assertEqual(denied_error.exception.phase, "session")
        odd = RealtimeSocket(chunks=[b"\x01"])
        with self.assertRaisesRegex(ProviderError, "invalid_pcm"):
            async for _ in synthesize_breeze_realtime(BreezeConnection(odd, {}), "你好。"):
                pass

    async def test_pending_read_hands_socket_to_background_recovery(self):
        socket = InterruptedRealtimeSocket(first_pcm=b"")
        session = BreezeSession(self.CONFIG)
        connection = session.connection = BreezeConnection(socket, {})
        self.addAsyncCleanup(session.close)
        with patch("providers.BREEZE_CANCEL_WAIT_SECONDS", 2), \
                patch("providers.create_breeze_realtime_session") as create:
            async with aclosing(synthesize_breeze_realtime(connection, "你好。")) as stream:
                task = asyncio.create_task(anext(stream))
                try:
                    await asyncio.wait_for(socket.first_commit.wait(), 1)
                finally:
                    task.cancel()
                    with self.assertRaises(asyncio.CancelledError):
                        await task
            self.assertFalse(connection.available())
            self.assertFalse(socket.cancel_sent.is_set())
            session.recover_after_interrupt(connection)
            await asyncio.wait_for(socket.cancel_sent.wait(), 1)
            self.assertFalse(connection.available())
            socket.emit("turn.cancelled")
            self.assertEqual(await session.acquire(), (connection, None))
            self.assertTrue(connection.available())
            create.assert_not_called()

    async def test_queued_completion_can_be_reused_without_sending_cancel(self):
        session = BreezeSession(self.CONFIG)
        self.addAsyncCleanup(session.close)
        socket = InterruptedRealtimeSocket()
        connection = session.connection = BreezeConnection(socket, {})
        async with aclosing(synthesize_breeze_realtime(connection, "旧的回复。")) as stream:
            self.assertEqual(await anext(stream), socket.first_pcm)
            socket.incoming.put_nowait(b"\xaa\xbb")
            socket.emit("turn.done")
        with patch("providers.create_breeze_realtime_session") as create:
            session.recover_after_interrupt(connection)
            self.assertEqual(await session.acquire(), (connection, None))
            create.assert_not_called()
        self.assertFalse(socket.cancel_sent.is_set())
        self.assertFalse(socket.closed)

    async def test_missing_or_ambiguous_cancel_confirmation_opens_one_replacement(self):
        for outcome in ("timeout", "wrong-turn", "done-after-cancel"):
            with self.subTest(outcome=outcome):
                session = BreezeSession(self.CONFIG)
                socket = InterruptedRealtimeSocket()
                connection = session.connection = BreezeConnection(socket, {})
                replacement = BreezeConnection(RealtimeSocket(), {})
                async with aclosing(synthesize_breeze_realtime(connection, "旧的回复。")) as stream:
                    await anext(stream)
                # Only the timeout case needs a short deadline; the others send their event explicitly.
                deadline = .03 if outcome == "timeout" else 2
                with patch("providers.BREEZE_CANCEL_WAIT_SECONDS", deadline), \
                        patch("providers.create_breeze_realtime_session", return_value={}) as create, \
                        patch("providers.connect_breeze_realtime", return_value=replacement) as connect:
                    try:
                        session.recover_after_interrupt(connection)
                        await asyncio.wait_for(socket.cancel_sent.wait(), 1)
                        if outcome == "wrong-turn":
                            socket.emit("turn.cancelled", "another-turn")
                        elif outcome == "done-after-cancel":
                            socket.emit("turn.done")
                            socket.emit("error")  # May follow a late cancel when no turn remains.
                        session.warm()
                        session.recover_after_interrupt(connection)
                        self.assertEqual(await session.acquire(), (replacement, None))
                        self.assertTrue(socket.closed)
                        create.assert_awaited_once_with(self.CONFIG)
                        connect.assert_awaited_once_with({})
                    finally:
                        await session.close()

    async def test_closing_session_cancels_recovery_without_starting_a_replacement(self):
        session = BreezeSession(self.CONFIG)
        self.addAsyncCleanup(session.close)
        socket = InterruptedRealtimeSocket()
        connection = session.connection = BreezeConnection(socket, {})
        async with aclosing(synthesize_breeze_realtime(connection, "旧的回复。")) as stream:
            await anext(stream)
        with patch("providers.BREEZE_CANCEL_WAIT_SECONDS", 2), \
                patch("providers.create_breeze_realtime_session") as create:
            session.recover_after_interrupt(connection)
            await asyncio.wait_for(socket.cancel_sent.wait(), 1)
            await session.close()
            self.assertTrue(socket.closed)
            self.assertIsNone(session.setup)
            self.assertIsNone(session.connection)
            session.warm()
            create.assert_not_called()


class Connection:
    def __init__(self):
        self.messages = []

    def send_app_message(self, message):
        self.messages.append(message)


class PlaybackTest(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        config = {"mode": "loopback", "saveAudio": False}
        self.processor = VoiceTurns(config, Events(Connection(), "playback", config, 0))
        self.frames = []

        async def capture(frame):
            self.frames.append(frame)

        self.processor.push_frame = capture

    async def test_short_stream_delivers_every_sample_and_stops(self):
        pcm = bytes(range(256)) * 9
        for breeze in (False, True):
            with self.subTest(breeze=breeze):
                self.frames.clear()
                turn = Turn(False)
                await self.processor.play_audio(turn, items(pcm[:450], pcm[450:]), 24000, breeze=breeze)
                self.assertEqual([len(frame.audio) for frame in self.frames[:-1]], [1920, 384])
                self.assertEqual(b"".join(frame.audio for frame in self.frames[:-1]), pcm)
                self.assertIsInstance(self.frames[-1], TTSStoppedFrame)
                self.assertIsNone(turn.audio)  # Metering must not require keeping the actual audio.
                self.assertEqual(turn.metrics()["assistantPcmMs"], 48.0)
                self.assertEqual(turn.metrics()["phaseTimes"]["output"], [turn.marks["audio"], None])
                events = self.processor.events.connection.messages[-2:]
                self.assertEqual([event["type"] for event in events], ["assistant.audio.upstream", "assistant.audio.first"])
                self.assertLessEqual(events[0]["elapsedMs"], events[1]["elapsedMs"])

    async def test_phase_timing_preserves_overlap_and_separates_pcm_from_playback_stop(self):
        turn = Turn(False)
        turn.marks.update(asrStart=10, vadQuiet=100, speechEnd=180, asrFinishSent=190, asrFinalReceived=207,
                          final=210, llmStart=212, delta=440, llmFinal=650, ttsStart=450, ttsText=490,
                          ttsSubmit=520, ttsCommit=536, upstreamPcm=560, audio=580, outputStart=589,
                          ttsDone=800, outputStopped=920)
        turn.reply_text = "回答。"
        stats = turn.metrics()
        self.assertEqual(stats["phaseTimes"], {"vad": [100, 180], "asr": [10, 210], "asrTail": [190, 207],
                                                "llm": [212, 650], "textReady": [440, 450], "tts": [450, 800],
                                                "ttsUpstream": [520, 560], "buffer": [560, 580], "output": [580, 920]})
        self.assertEqual(stats["vadQuietToDecisionMs"], 80)
        self.assertEqual(stats["vadQuietToPcmMs"], 480)
        self.assertEqual(stats["asrFinishToProviderFinalMs"], 17)
        self.assertEqual(stats["asrFinishToFinalMs"], 20)
        self.assertEqual(stats["ttsSubmitToPcmMs"], 40)
        self.assertEqual(stats["ttsCommitToPcmMs"], 24)
        self.assertEqual(stats["pcmToOutputStartMs"], 9)
        self.assertEqual(stats["llmToTtsTextReadyMs"], 238)
        self.assertEqual(stats["assistantTextChars"], 3)
        self.assertEqual(stats["ttsPrebufferMs"], 20)
        self.assertNotIn("ttsEstimatedRebuffers", stats)

    async def test_rebuffer_once_after_starvation_then_deliver_remaining_pcm(self):
        now = [1.0]
        initial, later = b"\x00\x01" * 12480, b"\x00\x02" * 14400

        async def bursty():
            yield initial
            self.assertEqual(len(self.frames), 13)
            now[0] += 1
            yield later[:1920]
            self.assertEqual(len(self.frames), 13)
            yield later[1920:]
            self.assertEqual(len(self.frames), 28)

        async def sleep(seconds):
            now[0] += seconds

        turn = Turn(False)
        with patch("bot.time", monotonic=lambda: now[0]), patch("bot.asyncio.sleep", sleep):
            await self.processor.play_audio(turn, bursty(), 24000, breeze=True)
        self.assertEqual(b"".join(frame.audio for frame in self.frames[:-1]), initial + later)
        self.assertEqual(turn.metrics()["ttsEstimatedRebuffers"], 1)

    async def test_balanced_prefill_spans_early_pcm_gap_and_ignores_late_completion(self):
        now = [1.0]
        initial, later = b"\x00\x01" * 7680, b"\x00\x02" * 5760

        async def bursty():
            yield initial
            self.assertEqual(self.frames, [])  # 320 ms is below the 500 ms start threshold.
            now[0] += .45
            yield later
            self.assertEqual(len(self.frames), 14)
            now[0] += 1  # A late turn.done is not a gap in audio.

        async def sleep(seconds):
            now[0] += seconds

        turn = Turn(False)
        with patch("bot.time", monotonic=lambda: now[0]), patch("bot.asyncio.sleep", sleep):
            await self.processor.play_audio(turn, bursty(), 24000, breeze=True)
        self.assertEqual(b"".join(frame.audio for frame in self.frames[:-1]), initial + later)
        self.assertEqual(turn.metrics()["ttsEstimatedRebuffers"], 0)

    async def test_interruption_discards_partial_audio_without_flushing(self):
        playing = asyncio.Event()
        turn = Turn(False)

        async def hang():
            yield b"\x01\x00" * 12480
            playing.set()
            await asyncio.Event().wait()

        self.processor.active = turn
        self.processor.job = asyncio.create_task(self.processor.play_audio(turn, hang(), 24000, breeze=True))
        await asyncio.wait_for(playing.wait(), 1)
        await self.processor.interrupt("manual")
        self.assertTrue(all(isinstance(frame, TTSAudioRawFrame) and len(frame.audio) == 1920
                            for frame in self.frames[:-1]))
        self.assertIsInstance(self.frames[-1], InterruptionFrame)
        self.assertIsNone(self.processor.job)


class SpeechInputTest(unittest.IsolatedAsyncioTestCase):
    def test_only_clearly_incomplete_clauses_need_a_window(self):
        for text in ("我想问的是……", "是因为。", "然后，", "I am here because."):
            self.assertTrue(needs_continuation(text), text)
        for text in ("好", "停", "这个？", "什么是因为。", "我已经说完了。", "the cause"):
            self.assertFalse(needs_continuation(text), text)
        self.assertEqual(join_transcripts("是因为。", "刚才没听清。"), "是因为刚才没听清。")
        self.assertEqual(join_transcripts("I am here because.", "I need help."), "I am here because I need help.")

    def test_only_standalone_fillers_are_rejected(self):
        for text in ("嗯……", "嗯，啊，哦！", "Um, uh!", "哎呀"):
            self.assertEqual(speech_rejection(text), "filler", text)
        self.assertEqual(speech_rejection(" …？！ "), "empty")
        for text in ("嗯，好哇", "好", "停！", "嗯嗯你继续", "umbrella", "哦我明白了"):
            self.assertIsNone(speech_rejection(text), text)
        evidence = BargeInEvidence()
        self.assertFalse(evidence.observe("嗯嗯", True))
        self.assertFalse(evidence.observe("等一"))
        self.assertFalse(evidence.observe("啊"))
        self.assertFalse(evidence.observe("等一下"))
        self.assertTrue(evidence.observe("等一下我问个事"))
        self.assertTrue(BargeInEvidence().observe("停", True))

    async def test_vad_stop_timing_uses_final_cooldown_without_changing_gate(self):
        vad = WorkbenchVAD({"startMs": 100, "stopMs": 300, "dynamicVolume": False})
        vad.set_sample_rate(16000)
        voice = b"\x00\x10" * 512
        silence = b"\x00\x00" * 512
        try:
            with patch.object(vad, "voice_confidence", return_value=.95):
                for _ in range(10):
                    state = await vad.analyze_audio(voice)
                self.assertEqual(state, VADState.SPEAKING)
            with patch.object(vad, "voice_confidence", return_value=0):
                self.assertEqual(await vad.analyze_audio(silence), VADState.STOPPING)
            self.assertIsNone(vad.take_stop_timing())
            with patch.object(vad, "voice_confidence", return_value=.95):
                self.assertEqual(await vad.analyze_audio(voice), VADState.SPEAKING)
            with patch.object(vad, "voice_confidence", return_value=0):
                for _ in range(11):
                    state = await vad.analyze_audio(silence)
            self.assertEqual(state, VADState.QUIET)
            quiet_at, audio_ms = vad.take_stop_timing()
            self.assertGreater(quiet_at, 0)
            self.assertEqual(audio_ms, 320)
            self.assertIsNone(vad.take_stop_timing())
        finally:
            await vad.cleanup()

    async def test_playback_gate_needs_volume_probability_and_sustained_onset(self):
        vad = WorkbenchVAD({"startMs": 160, "bargeInConfirmMs": 320, "dynamicVolume": False})
        vad.set_sample_rate(16000)
        vad.playing = True

        async def sample(level, count):
            window = int(level * 32768).to_bytes(2, "little", signed=True) * 512
            states = [await vad.analyze_audio(window) for _ in range(count)]
            return states

        try:
            self.assertEqual(await vad.analyze_audio(b"\0" * 1024), VADState.QUIET)
            with patch.object(vad, "voice_confidence", return_value=.95):
                self.assertEqual(set(await sample(.01, 20)), {VADState.QUIET})
            with patch.object(vad, "voice_confidence", return_value=.5):
                self.assertEqual(set(await sample(.15, 20)), {VADState.QUIET})
            with patch.object(vad, "voice_confidence", return_value=.95):
                self.assertNotIn(VADState.SPEAKING, await sample(.15, 4))
            with patch.object(vad, "voice_confidence", return_value=.02):
                self.assertEqual((await sample(0, 5))[-1], VADState.QUIET)
            with patch.object(vad, "voice_confidence", return_value=.95):
                states = await sample(.15, 16)
                self.assertNotIn(VADState.SPEAKING, states[:10])
                self.assertEqual(states[-1], VADState.SPEAKING)
                level = vad.level_snapshot()
                self.assertEqual(level["state"], "SPEAKING")
                self.assertTrue(level["strict"])
                self.assertAlmostEqual(level["onsetRms"], .015 * 2.2)
                self.assertGreater(level["rms"], level["onsetRms"])
            with patch.object(vad, "voice_confidence", return_value=.02):
                self.assertEqual((await sample(0, 5))[-1], VADState.STOPPING)
            vad.playing = False
            with patch.object(vad, "voice_confidence", return_value=.45):
                self.assertEqual((await sample(.04, 8))[-1], VADState.SPEAKING)
        finally:
            await vad.cleanup()


class BargeInTest(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        folder = self.enterContext(tempfile.TemporaryDirectory())
        self.enterContext(patch.dict(os.environ, {"PIPECAT_LOG_DIR": folder}))
        config = {"mode": "live", "saveAudio": False, "skipTts": True, "asr": CONFIG, "llm": CONFIG}
        self.connection = Connection()
        self.processor = VoiceTurns(config, Events(self.connection, "barge-in", config, 0))
        self.frames = []
        self.llm_texts = []

        async def push(frame):
            self.frames.append(frame)

        async def llm(_config, history):
            self.llm_texts.append(history[-1]["content"])
            yield "新的回答。"

        self.processor.push_frame = push
        self.enterContext(patch("bot.complete", llm))
        self.old = self.processor.active = self.processor.output_turn = Turn(False)
        self.old_job = self.processor.job = asyncio.create_task(asyncio.Event().wait())
        self.addAsyncCleanup(self.processor.abort)

    async def start_speech(self):
        self.processor.remember_audio(b"\x01\x00" * 320)
        async with self.processor.lock:
            return await self.processor.start_input()

    def events(self, kind):
        return [event for event in self.connection.messages if event["type"] == kind]

    async def test_filler_and_no_text_do_not_interrupt_or_call_llm(self):
        for text in ("嗯，哦……", None):
            with self.subTest(text=text):
                async def asr(_config, audio, partial, **_kwargs):
                    partial("嗯。", True)
                    async for _ in audio:
                        pass
                    if text is None:
                        raise ProviderError("empty_transcript")
                    return text

                with patch("bot.recognize", asr):
                    speech = await self.start_speech()
                    await self.processor.stop_input()
                    await asyncio.wait_for(speech.task, 1)
                self.assertFalse(self.old_job.done())
                self.assertIs(self.processor.output_turn, self.old)
                self.assertFalse(self.events("assistant.interrupted"))
                self.assertFalse(self.events("session.error"))
                self.assertFalse(self.llm_texts)
                ignored = self.events("user.transcript.ignored")[-1]["data"]
                self.assertEqual(ignored["reason"], "empty" if text is None else "filler")
                self.assertTrue(ignored["replyActive"])
                self.assertEqual(self.events("turn.metrics")[-1]["data"]["status"], "ignored")

    async def test_meaningful_partial_interrupts_early_without_cancelling_its_asr(self):
        first_partial = asyncio.Event()
        next_partial = asyncio.Event()
        stopped_talking = asyncio.Event()

        async def asr(_config, audio, partial, **_kwargs):
            partial("嗯")
            partial("等一下")
            first_partial.set()
            await next_partial.wait()
            partial("等一下，我还有问题")
            async for _ in audio:
                pass
            stopped_talking.set()
            return "等一下，我还有问题。"

        with patch("bot.recognize", asr):
            speech = await self.start_speech()
            await asyncio.wait_for(first_partial.wait(), 1)
            self.assertFalse(self.old_job.done())
            next_partial.set()
            await asyncio.wait_for(speech_acceptance(speech), 1)
            self.assertTrue(self.old_job.cancelled())
            self.assertFalse(stopped_talking.is_set())
            self.assertFalse(self.llm_texts)
            self.assertIs(self.processor.speech, speech)
            self.assertEqual(self.events("assistant.interrupted")[0]["data"]["confirmedBy"], "partial")
            await self.processor.stop_input()
            await asyncio.wait_for(speech.task, 1)
        self.assertEqual(self.llm_texts, ["等一下，我还有问题。"])
        self.assertEqual(sum(isinstance(frame, InterruptionFrame) for frame in self.frames), 1)

    async def test_short_final_command_interrupts_and_manual_stop_does_not_wait_for_asr(self):
        async def asr(_config, audio, partial, **_kwargs):
            async for _ in audio:
                partial("停")
            return "停"

        with patch("bot.recognize", asr):
            speech = await self.start_speech()
            self.assertFalse(self.old_job.done())
            await self.processor.stop_input()
            await asyncio.wait_for(speech.task, 1)
        self.assertEqual(self.events("assistant.interrupted")[0]["data"]["confirmedBy"], "final")
        self.assertEqual(self.llm_texts, ["停"])

        self.processor.active = self.processor.output_turn = self.old = Turn(False)
        self.old_job = self.processor.job = asyncio.create_task(asyncio.Event().wait())
        with patch("bot.recognize", asr):
            speech = await self.start_speech()
            await self.processor.command({"type": "assistant.interrupt", "sessionId": "barge-in"})
            self.assertTrue(self.old_job.cancelled())
            self.assertIs(self.processor.speech, speech)
            self.assertFalse(speech.task.done())
            await self.processor.stop_input()
            await asyncio.wait_for(speech.task, 1)
        self.assertEqual(self.events("assistant.interrupted")[-1]["data"], {"source": "manual"})

    async def test_automatic_barge_in_off_still_allows_manual_stop(self):
        self.processor.barge_in = False
        self.assertIsNone(await self.start_speech())
        self.assertIsNone(self.processor.probe)
        self.assertFalse(self.old_job.done())
        await self.processor.command({"type": "assistant.interrupt", "sessionId": "barge-in"})
        self.assertTrue(self.old_job.cancelled())


async def speech_acceptance(speech):
    while not speech.barge_in_confirmed:
        await asyncio.sleep(.005)


class ContinuationAndFallbackTest(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.enterContext(patch.dict(os.environ, {"PIPECAT_LOG_DIR": self.enterContext(tempfile.TemporaryDirectory())}))
        config = {"mode": "live", "saveAudio": False, "skipTts": True, "asr": {**CONFIG, "fileFallback": True},
                  "llm": CONFIG, "vad": {"eouWaitMs": 600}}
        self.connection = Connection()
        self.processor = VoiceTurns(config, Events(self.connection, "continuation", config, 0))
        self.prompts = []
        self.addAsyncCleanup(self.processor.abort)

        async def llm(_config, history):
            self.prompts.append(history)
            yield "知道了。"

        self.enterContext(patch("bot.complete", llm))

    def events(self, kind):
        return [event for event in self.connection.messages if event["type"] == kind]

    async def until_event(self, kind):
        async with asyncio.timeout(.5):
            while not self.events(kind):
                await asyncio.sleep(.005)

    async def speech(self, pcm=b"\x01\x00" * 320, silent_ms=0):
        self.processor.remember_audio(pcm[:640])
        async with self.processor.lock:
            speech = await self.processor.start_input()
            if len(pcm) > 640:
                speech.segment.add(pcm[640:])
            await self.processor.stop_input(silent_ms=silent_ms)
        return speech

    async def test_unfinished_prefix_and_resume_are_one_llm_request(self):
        text = iter(["我想问的是……", "实时识别为什么这么慢？"])
        stream_bytes = []

        async def asr(_cfg, audio, _partial, **_kw):
            stream_bytes.append(b"".join([chunk async for chunk in audio]))
            return next(text)

        with patch("bot.recognize", asr):
            first = await self.speech()
            await self.until_event("user.eou.wait")
            self.assertFalse(self.prompts)
            second = await self.speech(b"\x02\x00" * 320)
            self.assertIs(first, second)
            await asyncio.wait_for(second.task, .5)
        self.assertEqual(stream_bytes, [b"\x01\x00" * 320, b"\x02\x00" * 320])
        self.assertEqual(self.prompts, [[{"role": "user", "content": "我想问的是实时识别为什么这么慢？"}]])
        self.assertEqual(len(self.events("user.transcript.final")), 1)
        self.assertEqual(self.events("turn.metrics")[-1]["data"]["continuations"], 1)

    async def test_resume_while_previous_recognition_is_finishing_keeps_prefix(self):
        first_done = asyncio.Event()
        unblock = asyncio.Event()

        async def asr(_cfg, audio, _partial, **_kw):
            data = b"".join([chunk async for chunk in audio])
            if data[0] == 1:
                first_done.set()
                await unblock.wait()
                return "我要查。"
            return "今天的天气。"

        with patch("bot.recognize", asr):
            first = await self.speech()
            await asyncio.wait_for(first_done.wait(), .5)
            second = await self.speech(b"\x02\x00" * 320)
            self.assertIs(first, second)
            unblock.set()
            await asyncio.wait_for(second.task, .5)
        self.assertEqual(self.prompts[0][-1]["content"], "我要查。今天的天气。")

    async def test_short_complete_reply_skips_wait_and_disabled_eou_does_not_defer(self):
        phrases = iter(["好", "然后。"])

        async def asr(_cfg, audio, _partial, **_kw):
            async for _ in audio:
                pass
            return next(phrases)

        with patch("bot.recognize", asr):
            await asyncio.wait_for((await self.speech()).task, .3)
            self.processor.eou_hold = 0
            await asyncio.wait_for((await self.speech()).task, .3)
        self.assertFalse(self.events("user.eou.wait"))
        self.assertEqual([history[-1]["content"] for history in self.prompts], ["好", "然后。"])

    async def test_unfinished_window_expires_without_resending_or_dropping_the_text(self):
        self.processor.eou_hold = .04

        async def asr(_cfg, audio, _partial, **_kw):
            async for _ in audio:
                pass
            return "因为。"

        with patch("bot.recognize", asr):
            await asyncio.wait_for((await self.speech()).task, .5)
        self.assertEqual(len(self.events("user.eou.wait")), 1)
        self.assertEqual(self.prompts, [[{"role": "user", "content": "因为。"}]])

    async def test_fallback_only_for_long_enough_transient_failure_not_filler_or_auth(self):
        mode = iter(["empty", "transport", "filler", "provider", "empty"])
        calls = []

        async def asr(_cfg, audio, _partial, **_kw):
            async for _ in audio:
                pass
            match next(mode):
                case "empty":
                    raise ProviderError("empty_transcript")
                case "transport":
                    raise OSError("transient connection failure")
                case "filler":
                    return "嗯。"
                case _:
                    raise ProviderError("provider_rejected")

        async def file(_cfg, pcm):
            calls.append(len(pcm))
            return "补回长语音。"

        long_pcm = b"\x01\x00" * (2 * 16000)
        with patch("bot.recognize", asr), patch("bot.recognize_file", file):
            for pcm in (b"\x01\x00" * 900, long_pcm, long_pcm, long_pcm, long_pcm):
                await asyncio.wait_for((await self.speech(pcm, silent_ms=600)).task, .5)
        self.assertEqual(calls, [len(long_pcm)] * 2)
        self.assertEqual([history[-1]["content"] for history in self.prompts], ["补回长语音。"] * 2)
        self.assertEqual([event["data"]["reason"] for event in self.events("user.asr.fallback")],
                         ["stream_disconnected", "empty"])
        self.assertEqual(len(self.events("session.error")), 1)
        self.assertEqual(self.events("turn.metrics")[-1]["data"]["asrRoute"], "file_fallback")

    async def test_new_typed_turn_cancels_pending_file_fallback_without_late_reply(self):
        begin = asyncio.Event()
        cancelled = asyncio.Event()

        async def asr(_cfg, audio, _partial, **_kw):
            async for _ in audio:
                pass
            raise TimeoutError

        async def file(_cfg, _pcm):
            begin.set()
            try:
                await asyncio.Event().wait()
            finally:
                cancelled.set()

        with patch("bot.recognize", asr), patch("bot.recognize_file", file):
            speech = await self.speech(b"\x01\x00" * (2 * 16000), silent_ms=600)
            await asyncio.wait_for(begin.wait(), .5)
            await self.processor.command({"type": "user.text.submit", "sessionId": "continuation", "text": "换成文字"})
            await asyncio.wait_for(self.processor.job, .5)
        self.assertTrue(cancelled.is_set())
        self.assertTrue(speech.task.cancelled())
        self.assertEqual(self.prompts, [[{"role": "user", "content": "换成文字"}]])


class TurnsTest(unittest.IsolatedAsyncioTestCase):
    async def test_qwen_audio_begins_before_the_complete_llm_reply(self):
        config = {"mode": "live", "saveAudio": False, "asr": CONFIG, "llm": CONFIG,
                  "tts": {**CONFIG, "provider": "qwen_audio"}}
        connection = Connection()
        processor = VoiceTurns(config, Events(connection, "qwen", config, 0))
        allow_llm_done = asyncio.Event()
        sentences = []

        async def llm(_config, _history):
            yield "第一句话。"
            await asyncio.wait_for(allow_llm_done.wait(), .5)
            yield "第二句。"

        async def tts(_config, source, **_kwargs):
            async for text in source:
                sentences.append(text)
                yield b"\x01\x02" * 960

        async def push(frame):
            if isinstance(frame, TTSAudioRawFrame):
                allow_llm_done.set()

        with tempfile.TemporaryDirectory() as path, patch.dict(os.environ, {"PIPECAT_LOG_DIR": path}), \
                patch("bot.complete", llm), patch("bot.synthesize_qwen_audio", tts), \
                patch.object(processor, "push_frame", push):
            await processor.respond(user_text="测试流式音频", turn=Turn(False))
        names = [event["type"] for event in connection.messages]
        self.assertLess(names.index("assistant.audio.first"), names.index("assistant.text.final"))
        self.assertEqual(sentences, ["第一句话。", "第二句。"])
        self.assertEqual(connection.messages[-1]["data"]["ttsRoute"], "qwen_audio_sse")

    async def test_final_transcript_reaches_llm_while_asr_socket_is_closing(self):
        closing = asyncio.Event()
        release_close = asyncio.Event()

        class SlowCloseSocket(Socket):
            async def __aexit__(self, *exc):
                closing.set()
                await asyncio.wait_for(release_close.wait(), 1)
                await super().__aexit__(*exc)

        socket = SlowCloseSocket([{"text": "final response", "sentence_end": True}])
        config = {"mode": "live", "saveAudio": False, "skipTts": True, "asr": CONFIG, "llm": CONFIG}
        connection = Connection()
        processor = VoiceTurns(config, Events(connection, "test-session", config, 0))

        async def asr(config, audio, partial, **kwargs):
            return await recognize(config, audio, partial, socket_factory=lambda *_a, **_kw: socket, **kwargs)

        llm_started = asyncio.Event()

        async def llm(_config, history):
            await asyncio.wait_for(closing.wait(), 0.5)
            self.assertFalse(socket.closed)
            self.assertEqual(history[-1]["content"], "final response")
            llm_started.set()
            release_close.set()
            yield "reply"

        with tempfile.TemporaryDirectory() as path, patch.dict(os.environ, {"PIPECAT_LOG_DIR": path}), \
                patch("bot.recognize", asr), patch("bot.complete", llm):
            processor.remember_audio(b"\0\0")
            speech = await processor.start_input()
            await processor.stop_input()
            await speech.task
        self.assertTrue(llm_started.is_set())
        self.assertTrue(socket.closed)
        final = next(event["data"] for event in connection.messages if event["type"] == "user.transcript.final")
        self.assertEqual(final["text"], "final response")
        self.assertIn("speechEndToAsrMs", final)
        self.assertIn("asrConnectMs", final)
        self.assertIn("asrFinishToFinalMs", final)
        self.assertEqual(connection.messages[-1]["data"]["status"], "ok")

    async def test_multi_turn_context_events_and_audio_opt_in(self):
        config = {"mode": "live", "saveAudio": False, "asr": CONFIG, "llm": CONFIG, "tts": CONFIG}
        connection = Connection()
        events = Events(connection, "test-session", config, 0)
        processor = VoiceTurns(config, events)
        llm_inputs = []

        async def asr(_config, frames, partial, **_kwargs):
            async for _ in frames:
                partial("dummy-key")
            return "你好"

        async def llm(_config, history):
            llm_inputs.append(history)
            yield "回答。"

        async def tts(_config, text, **_kwargs):
            async for _ in text:
                yield b"\0\0" * 240

        pushed = []

        async def capture(frame):
            pushed.append(frame)

        with tempfile.TemporaryDirectory() as path, patch.dict(os.environ, {"PIPECAT_LOG_DIR": path}), \
                patch("bot.recognize", asr), patch("bot.complete", llm), patch("bot.synthesize", tts), \
                patch.object(processor, "push_frame", capture):
            for _ in range(2):
                processor.remember_audio(b"\0\0")
                speech = await processor.start_input()
                await processor.stop_input()
                await speech.task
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

    async def test_breeze_bounds_cold_wait_and_reuses_ready_connection(self):
        tts = {**CONFIG, "provider": "breeze", "rate": 1, "volume": 1}
        config = {"mode": "live", "saveAudio": False, "llm": CONFIG, "tts": tts}
        connection = Connection()
        processor = VoiceTurns(config, Events(connection, "test-session", config, 0))
        permit_ready = asyncio.Event()
        sockets = []
        calls = []

        async def create(_tts):
            calls.append("session")
            await permit_ready.wait()
            return {"websocket_url": "wss://example.invalid/stream-input"}

        async def connect(_session):
            socket = RealtimeSocket(chunks=[b"\x01\x02" * 480])
            sockets.append(socket)
            return BreezeConnection(socket, {})

        async def llm(_config, history):
            yield "回答。"

        async def http(_config, text, **_kwargs):
            calls.append("http")
            self.assertEqual(text, "回答。")
            yield b"\x02\x00" * 480

        async def capture(_frame):
            pass

        with tempfile.TemporaryDirectory() as path, patch.dict(os.environ, {"PIPECAT_LOG_DIR": path}), \
                patch("bot.complete", llm), patch.object(processor, "push_frame", capture), \
                patch("providers.create_breeze_realtime_session", create), patch("providers.connect_breeze_realtime", connect), \
                patch("bot.synthesize_breeze", http), patch("providers.BREEZE_READY_WAIT_SECONDS", .05):
            try:
                processor.breeze.warm()
                await processor.respond(user_text="冷连接", turn=Turn(False))
                self.assertEqual(calls, ["session", "http"])
                permit_ready.set()
                await asyncio.wait_for(asyncio.shield(processor.breeze.setup), 1)
                for text in ("预热可用", "复用连接"):
                    await processor.respond(user_text=text, turn=Turn(False))
                self.assertFalse(sockets[0].closed)
                processor.breeze.connection.recent -= 600
                await processor.respond(user_text="空闲后重建", turn=Turn(False))
                self.assertTrue(sockets[0].closed)
            finally:
                await processor.breeze.close()
        self.assertTrue(all(socket.closed for socket in sockets))
        self.assertEqual(calls, ["session", "http", "session"])
        metrics = [event["data"] for event in connection.messages if event["type"] == "turn.metrics"]
        self.assertEqual([m["ttsRoute"] for m in metrics], ["breeze_http_fallback", "breeze_ws", "breeze_ws", "breeze_ws"])
        self.assertEqual(metrics[0]["ttsFallbackReason"], "breeze_setup_wait")
        self.assertLess(metrics[0]["ttsSetupWaitMs"], 300)
        self.assertEqual([m["ttsConnection"] for m in metrics[1:]], ["warm", "reused", "warm"])
        self.assertTrue(all(m["status"] == "ok" for m in metrics))

    async def test_breeze_barge_in_does_not_wait_for_cancel_and_next_reply_has_no_old_pcm(self):
        config = {"mode": "live", "saveAudio": False, "asr": CONFIG, "llm": CONFIG,
                  "tts": {**CONFIG, "provider": "breeze", "volume": 1}, "breezeBuffer": "stable"}
        connection = Connection()
        processor = VoiceTurns(config, Events(connection, "breeze-barge-in", config, 0))
        new_pcm = b"\x03\x04" * 480
        socket = InterruptedRealtimeSocket(first_pcm=b"\x01\x02" * 16000, chunks=[new_pcm], ttfa=74)
        processor.breeze.connection = BreezeConnection(socket, {})
        old_audio = asyncio.Event()
        second_llm = asyncio.Event()
        llm_done = asyncio.Event()
        frames = []

        async def push(frame):
            frames.append(frame)
            if isinstance(frame, TTSAudioRawFrame):
                old_audio.set()

        async def llm(_config, history):
            if history[-1]["content"] == "开始聊天":
                yield "先说一段话。"
            else:
                yield "现在回答你。"
                second_llm.set()
                await llm_done.wait()
                yield "继续说完。"

        async def asr(_config, audio, partial, **_kwargs):
            partial("等一下，我还有问题", committed=True)
            async for _ in audio:
                pass
            return "等一下，我还有问题。"

        with tempfile.TemporaryDirectory() as path, patch.dict(os.environ, {"PIPECAT_LOG_DIR": path}), \
                patch.object(processor, "push_frame", push), patch("bot.complete", llm), patch("bot.recognize", asr), \
                patch("providers.BREEZE_CANCEL_WAIT_SECONDS", 2), \
                patch("providers.create_breeze_realtime_session") as create, patch("bot.synthesize_breeze") as http:
            try:
                processor.active = Turn(False)
                old_job = processor.job = asyncio.create_task(processor.respond(user_text="开始聊天", turn=processor.active))
                await asyncio.wait_for(old_audio.wait(), 1)
                async with processor.lock:
                    speech = await processor.start_input()
                await asyncio.wait_for(socket.cancel_sent.wait(), 1)
                await asyncio.wait_for(speech_acceptance(speech), 1)
                self.assertTrue(old_job.cancelled())
                clear_at = next(i for i, frame in enumerate(frames) if isinstance(frame, InterruptionFrame))
                await processor.stop_input()
                await asyncio.wait_for(second_llm.wait(), 1)  # ASR/LLM are not blocked by the outstanding ACK.
                self.assertEqual(socket.starts, 1)  # The new reply still waits for complete LLM text.

                socket.incoming.put_nowait(b"\x09\x0a" * 100)
                socket.emit("turn.cancelled")
                socket.emit("audio.started")  # A stale marker and bytes must not unlock playback of the next turn.
                socket.incoming.put_nowait(b"\x0b\x0c" * 100)
                llm_done.set()
                await asyncio.wait_for(speech.task, 1)
                self.assertFalse(socket.closed)
                self.assertEqual(socket.starts, 2)
                self.assertEqual([m["text"] for m in socket.sent if m["type"] == "text.append"],
                                 ["先说一段话。", "现在回答你。继续说完。"])
                self.assertEqual(b"".join(f.audio for f in frames[clear_at + 1:] if isinstance(f, TTSAudioRawFrame)), new_pcm)
                create.assert_not_called()
                http.assert_not_called()
                metrics = [event["data"] for event in connection.messages if event["type"] == "turn.metrics"]
                self.assertEqual([m["status"] for m in metrics], ["interrupted", "ok"])
                self.assertEqual((metrics[-1]["ttsRoute"], metrics[-1]["ttsConnection"]), ("breeze_ws", "reused"))
            finally:
                await processor.abort()
                await processor.breeze.close()

    async def test_breeze_turn_error_is_safe_and_does_not_retry_over_http(self):
        tts = {**CONFIG, "provider": "breeze", "rate": 1, "volume": 1}
        config = {"mode": "live", "saveAudio": False, "llm": CONFIG, "tts": tts}
        connection = Connection()
        processor = VoiceTurns(config, Events(connection, "test-session", config, 0))
        socket = RealtimeSocket(chunks=[json.dumps({
            "type": "error", "code": "GENERATION_CAPACITY_EXCEEDED", "message": "private upstream detail",
            "meta": {"retry_after_seconds": 5, "upstream_code": CONFIG["apiKey"]},
        })])
        processor.breeze.connection = BreezeConnection(socket, {})

        async def llm(_config, history):
            yield "回答。"

        with tempfile.TemporaryDirectory() as path, patch.dict(os.environ, {"PIPECAT_LOG_DIR": path}), \
                patch("bot.complete", llm), patch("bot.synthesize_breeze") as http:
            await processor.respond(user_text="测试拒绝", turn=Turn(False))
            http.assert_not_called()
            self.assertNotIn("private upstream detail", next(Path(path).glob("*.json")).read_text(encoding="utf-8"))
        self.assertTrue(socket.closed)
        error = next(event["data"] for event in connection.messages if event["type"] == "session.error")
        self.assertEqual(error, {"stage": "tts", "code": "breeze_rejected", "providerCode": "GENERATION_CAPACITY_EXCEEDED",
                                 "phase": "turn", "retryAfterSec": 5})
        with self.assertRaises(ProviderError):
            await processor.breeze.acquire()
