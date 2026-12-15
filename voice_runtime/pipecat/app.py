"""Loopback-only signaling for the Node-owned Pipecat runtime."""

import argparse
import asyncio
import hmac
import os
import sys
import time
from contextlib import asynccontextmanager
from importlib.metadata import version
from uuid import UUID

import uvicorn
from fastapi import FastAPI, Request
from fastapi.responses import JSONResponse
from loguru import logger
from pipecat.transports.smallwebrtc.request_handler import (IceCandidate, SmallWebRTCPatchRequest,
                                                             SmallWebRTCRequest, SmallWebRTCRequestHandler)

from bot import run_bot


def create_app(port, token):
    handler = SmallWebRTCRequestHandler()
    sessions = {}
    pending = {}
    server = None

    async def close_session(session_id):
        entry = sessions.get(session_id)
        if not entry:
            return
        task, connection = entry
        try:
            await connection.disconnect()
            await asyncio.wait_for(asyncio.shield(task), 3)
        except TimeoutError:
            task.cancel()
            await asyncio.gather(task, return_exceptions=True)

    @asynccontextmanager
    async def lifespan(_app):
        # EOF on the parent's pipe also handles a Node crash or hard termination.
        if server and not sys.stdin.isatty():
            import threading

            def watch_parent():
                sys.stdin.buffer.read()
                server.should_exit = True

            threading.Thread(target=watch_parent, daemon=True).start()
        yield
        await asyncio.gather(*(close_session(i) for i in list(sessions)), return_exceptions=True)
        await handler.close()

    app = FastAPI(lifespan=lifespan, docs_url=None, redoc_url=None, openapi_url=None)

    @app.middleware("http")
    async def authorize(request, call_next):
        if not token or not hmac.compare_digest(request.headers.get("X-Pipecat-Token", "").encode(), token.encode()):
            return JSONResponse({"error": "forbidden"}, status_code=403)
        try:
            return await call_next(request)
        except Exception:
            # Provider errors and request bodies are never copied to stdout or HTTP.
            return JSONResponse({"error": "runtime_request_failed"}, status_code=500)

    @app.get("/health")
    async def health():
        return {"ready": True, "version": version("pipecat-ai"), "port": port, "pid": os.getpid(),
                "activeSessions": len(sessions), "sessionIds": list(sessions)}

    @app.post("/api/offer")
    async def offer(request: Request):
        body = await request.json()
        data = body["request_data"]
        session_id = str(UUID(data["id"]))
        if session_id in sessions or session_id in pending:
            return JSONResponse({"error": "duplicate_offer"}, status_code=409)
        config = data["config"]
        signal_start = time.monotonic()
        pending[session_id] = asyncio.current_task()

        async def connected(connection):
            async def run():
                try:
                    async with asyncio.timeout(30 * 60):
                        await run_bot(connection, session_id, config, signal_start)
                except asyncio.CancelledError:
                    raise
                except Exception:
                    connection.send_app_message({"type": "session.error", "sessionId": session_id,
                                                 "turnId": None, "timestamp": time.time_ns() // 1_000_000,
                                                 "data": {"stage": "pipeline", "code": "runtime_failure"}})
                finally:
                    try:
                        await connection.disconnect()
                    finally:
                        sessions.pop(session_id, None)

            task = asyncio.create_task(run())
            sessions[session_id] = (task, connection)

        try:
            async with asyncio.timeout(10):
                # The upstream handler never receives credentials, including in its error representation.
                answer = await handler.handle_web_request(SmallWebRTCRequest(sdp=body["sdp"], type=body["type"]), connected)
            return answer
        except Exception:
            await close_session(session_id)
            return JSONResponse({"error": "offer_failed"}, status_code=422)
        finally:
            pending.pop(session_id, None)

    @app.patch("/api/offer")
    async def patch(request: Request):
        body = await request.json()
        await handler.handle_patch_request(SmallWebRTCPatchRequest(body["pc_id"], [IceCandidate(**c) for c in body["candidates"]]))
        return {"ok": True}

    @app.post("/api/sessions/{session_id}/end")
    async def end(session_id: str):
        if task := pending.get(session_id):
            await asyncio.gather(asyncio.shield(task), return_exceptions=True)
        await close_session(session_id)
        return {"ok": True}

    def attach_server(value):
        nonlocal server
        server = value

    return app, attach_server


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--port", type=int, default=3222)
    args = parser.parse_args()
    token = os.environ.get("PIPECAT_INTERNAL_TOKEN")
    if not token:
        parser.error("PIPECAT_INTERNAL_TOKEN is required")
    logger.remove()  # Pipecat debug/error messages may include raw DataChannel/SDP input.
    app, attach_server = create_app(args.port, token)
    server = uvicorn.Server(uvicorn.Config(app, host="127.0.0.1", port=args.port, access_log=False, log_level="warning"))
    attach_server(server)
    server.run()


if __name__ == "__main__":
    main()
