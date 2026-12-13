"""Foreground inference sidecar owned by the desktop supervisor."""

from __future__ import annotations

import argparse
import asyncio
import hmac
import os
import sys
import tempfile
from collections.abc import AsyncIterator, Mapping
from contextlib import asynccontextmanager
from typing import TYPE_CHECKING

if TYPE_CHECKING:
    from .native_binding import NativeBinding, NativeBindingSet
    from .native_device import DeviceObserver
from dataclasses import dataclass
from pathlib import Path

import orjson
from fastapi import Depends, FastAPI, File, Form, HTTPException
from starlette.responses import JSONResponse
from starlette.types import ASGIApp, Receive, Scope, Send

from .schemas import InferenceEntries


@dataclass(frozen=True)
class NativeRuntimeOptions:
    cache_dir: Path
    port: int
    provider: str = "CPUExecutionProvider"


def configure_runtime(options: NativeRuntimeOptions, environment: Mapping[str, str]) -> dict[str, str]:
    token = environment.get("FRAMELEAF_ML_AUTH_TOKEN", "")
    if len(token) < 48 or not token.isascii() or not token.isalnum():
        raise ValueError("auth_token_required: provide a random alphanumeric token of at least 48 characters")
    if not 1024 <= options.port <= 65535:
        raise ValueError("invalid_native_port")
    if options.provider == "DmlExecutionProvider":
        # DirectML sessions are not thread-safe for concurrent Run() calls on the same session.
        request_threads = "1"
    else:
        raw_threads = environment.get("MACHINE_LEARNING_REQUEST_THREADS", "")
        try:
            parsed_threads = int(raw_threads)
            request_threads = str(max(1, min(16, parsed_threads)))
        except ValueError:
            request_threads = "4"
    # Keep admitted models resident until their supervisor stops this process.
    enforced = {
        "MACHINE_LEARNING_MODEL_DOWNLOADS": "false",
        "MACHINE_LEARNING_CACHE_FOLDER": str(options.cache_dir.resolve()),
        "MACHINE_LEARNING_WORKERS": "1",
        "MACHINE_LEARNING_ANN": "false",
        "MACHINE_LEARNING_RKNN": "false",
        "MACHINE_LEARNING_REQUEST_THREADS": request_threads,
        "MACHINE_LEARNING_MODEL_TTL": "0",
        "FRAMELEAF_HOST": "127.0.0.1",
        "FRAMELEAF_PORT": str(options.port),
    }
    configured = {
        key: value
        for key, value in environment.items()
        if key.upper() not in enforced and not key.upper().startswith("MACHINE_LEARNING_PRELOAD")
    }
    configured.update(enforced)
    return configured


def native_path_allowed(path: str) -> bool:
    return path in {"/predict", "/ping"}


def library_entries(entries: str = Form()) -> InferenceEntries:
    try:
        payload = orjson.loads(entries)
    except orjson.JSONDecodeError as error:
        raise HTTPException(422, "Invalid library inference request") from error
    allowed = {"clip", "facial-recognition", "ocr", "image-description-tagging", "nsfw-detection"}
    if not isinstance(payload, dict) or not payload or not set(payload).issubset(allowed):
        raise HTTPException(422, "Native worker accepts library inference only")
    from .main import get_entries

    return get_entries(entries)


class NativeScope:
    def __init__(self, app: ASGIApp, token: str) -> None:
        self.app = app
        self.authorization = f"Bearer {token}".encode("ascii")

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        if scope["type"] == "lifespan":
            await self.app(scope, receive, send)
            return
        if scope["type"] != "http":
            await send({"type": "websocket.close", "code": 1008})
            return
        headers = [value for key, value in scope.get("headers", []) if key.lower() == b"authorization"]
        if len(headers) != 1 or not hmac.compare_digest(headers[0], self.authorization):
            await JSONResponse({"message": "Unauthorized"}, status_code=401)(scope, receive, send)
            return
        path = scope.get("path", "")
        method = "POST" if path == "/predict" else "GET"
        if not native_path_allowed(path) or scope.get("method") != method:
            await JSONResponse({"message": "Not found"}, status_code=404)(scope, receive, send)
            return
        await self.app(scope, receive, send)


def create_native_app(binding: "NativeBinding | NativeBindingSet | None") -> FastAPI:
    from . import main

    @asynccontextmanager
    async def lifespan(app: FastAPI) -> AsyncIterator[None]:
        async with main.lifespan(app):
            if binding is not None:
                await binding.preload()
            yield

    app = FastAPI(lifespan=lifespan)
    from .inference_executor import InferenceBusy

    app.add_exception_handler(InferenceBusy, main.inference_busy)
    app.get("/ping")(main.ping)
    # Serialize Qwen GGUF subprocesses so higher uvicorn concurrency for ONNX never spawns parallel
    # multi-GB llama-server processes on desktop machines.
    qwen_lock = asyncio.Lock()

    @app.post("/predict", dependencies=[Depends(main.update_state)])
    async def predict(
        entries: str = Form(), image: bytes | None = File(default=None), text: str | None = Form(default=None)
    ) -> JSONResponse:
        if binding is None:
            raise HTTPException(503, "Native model qualification required")
        if (image is None) == (text is None):
            raise HTTPException(422, "Exactly one library input required")
        if image is not None:
            data = image
        else:
            assert text is not None
            data = text.encode("utf-8")
        if not data or len(data) > 16 * 1024 * 1024 or len(entries.encode()) > 65536:
            raise HTTPException(413, "Native inference input too large")
        try:
            value = orjson.loads(entries)
            kind = "image" if image is not None else "text"
            resolver = getattr(binding, "resolve", None) or binding.check
            selected = resolver(value, kind)
            from .native_binding import NativeBinding, NativeBindingSet

            qwen = binding.qwen(value, kind) if isinstance(binding, (NativeBinding, NativeBindingSet)) else None
            if qwen is not None:
                from .native_qwen import predict_qwen

                assert image is not None
                async with qwen_lock:
                    output, _ = await predict_qwen(qwen.cache, qwen.spec.models[0].name, image, qwen.qwen_binary)
                response = JSONResponse(output)
            else:
                response = await main.predict(entries=selected, image=image, text=text, mask=None)
            if len(response.body) > 4 * 1024 * 1024:
                raise HTTPException(413, "Native inference output too large")
            return response
        except ValueError as error:
            raise HTTPException(409, "Native model binding mismatch") from error

    return app


def main(observer: DeviceObserver | None = None) -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--cache-dir", type=Path, required=True)
    parser.add_argument("--port", type=int, required=True)
    parser.add_argument("--spec", type=Path, action="append", default=[])
    parser.add_argument("--qualification-report", type=Path, action="append", default=[])
    parser.add_argument("--binding-set", action="store_true")
    from .native_ort import PROVIDERS

    parser.add_argument("--provider", choices=PROVIDERS, default="CPUExecutionProvider")
    options = parser.parse_args()
    if options.qualification_report and len(options.spec) != len(options.qualification_report):
        parser.error("native_binding_pair_required")
    if options.binding_set and not options.spec:
        parser.error("native_binding_pair_required")
    if len(options.spec) > 1 and not options.binding_set:
        parser.error("native_binding_set_flag_required")
    configured = configure_runtime(NativeRuntimeOptions(options.cache_dir, options.port, options.provider), os.environ)
    # Settings are module-level singletons: this entry point must configure them before any model import.
    if "frameleaf_ml.config" in sys.modules:
        raise RuntimeError("native_runtime_must_start_in_fresh_process")
    os.environ.clear()
    os.environ.update(configured)

    import uvicorn

    from .native_ort import configure

    # Production sidecar runs without per-inference device observers for maximum throughput.
    configure(options.provider, observer=None)
    from .native_binding import NativeBindingSet

    if options.spec:
        binding = (
            NativeBindingSet.load(options.spec, options.qualification_report, options.cache_dir, options.provider)
            if options.qualification_report
            else NativeBindingSet.load_direct(options.spec, options.cache_dir, options.provider)
        )
    else:
        binding = None
    app = create_native_app(binding)

    previous_temp = tempfile.tempdir
    with tempfile.TemporaryDirectory(prefix="frameleaf-native-") as runtime:
        tempfile.tempdir = runtime
        try:
            uvicorn.run(
                NativeScope(app, configured["FRAMELEAF_ML_AUTH_TOKEN"]),
                host="127.0.0.1",
                port=options.port,
                workers=1,
                access_log=False,
                # Uvicorn rejects with 503 once len(connections) >= limit_concurrency (including
                # incoming and idle/closing keep-alive sockets), so leave headroom above 16 threads.
                limit_concurrency=32,
            )
        finally:
            tempfile.tempdir = previous_temp


if __name__ == "__main__":
    main()
