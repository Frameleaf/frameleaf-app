"""Foreground inference sidecar owned by the desktop supervisor."""

from __future__ import annotations

import argparse
import asyncio
import hmac
import io
import os
import sys
import tempfile
from base64 import b64decode, b64encode
from collections.abc import AsyncIterator, Callable, Coroutine, Mapping
from contextlib import asynccontextmanager
from typing import TYPE_CHECKING, Any

if TYPE_CHECKING:
    from .native_binding import NativeBinding, NativeBindingSet
    from .native_device import DeviceObserver
from dataclasses import dataclass
from pathlib import Path

import orjson
from fastapi import Depends, FastAPI, File, Form, HTTPException, Request, UploadFile
from fastapi.routing import APIRoute
from starlette.responses import JSONResponse, Response
from starlette.types import ASGIApp, Receive, Scope, Send

from .schemas import InferenceEntries, InferenceEntry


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
    if options.provider in {"ProGpuCuda", "ProGpuMps"}:
        configured["MACHINE_LEARNING_SEMANTIC_MASK_DEVICE"] = "auto"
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


MAX_INPUT_BYTES = 16 * 1024 * 1024


class LargeTextRoute(APIRoute):
    """Starlette refuses a text field over 1 MB, and a photo packed into one is larger."""

    def get_route_handler(self) -> Callable[[Request], Coroutine[Any, Any, Response]]:
        handler = super().get_route_handler()

        async def read_form_first(request: Request) -> Response:
            await request.form(max_part_size=MAX_INPUT_BYTES + 1)
            return await handler(request)

        return read_form_first


# A generated picture larger than this answers as a JPEG: as base64 a bigger PNG would not fit the result limit.
MAX_PNG_BYTES = 8 * 1024 * 1024


def unpack_pictures(entries: object, text: str) -> tuple[dict[str, bytes], str] | None:
    """A desktop task carries one input, so the server sends Remove's and Generate's pictures as JSON text. Their
    bytes by name and Generate's `params` as JSON, or None for every other task, whose text is its input."""
    if entries_of(entries) not in ("inpaint", "generative-edit"):
        return None
    try:
        packed = orjson.loads(text)
        names = ["image"] + (["mask"] if entries_of(entries) == "inpaint" else [])
        names += [name for name in ("mask", "reference", "referenceMask") if name in packed and name not in names]
        pictures = {name: b64decode(packed[name], validate=True) for name in names}
        return pictures, orjson.dumps(packed["params"]).decode() if "params" in packed else "{}"
    except (KeyError, TypeError, ValueError) as error:
        raise HTTPException(422, "The task's pictures are missing or damaged") from error


def entries_of(entries: object) -> str | None:
    """The one task these entries name, or None."""
    return next(iter(entries)) if isinstance(entries, dict) and len(entries) == 1 else None


def fit_result(body: bytes) -> bytes:
    """A generative edit's answer, its picture as a JPEG when the PNG is too large to send back."""
    result = orjson.loads(body)
    png = b64decode(result["png"])
    if len(png) <= MAX_PNG_BYTES:
        return body
    from PIL import Image

    jpeg = io.BytesIO()
    with Image.open(io.BytesIO(png)) as picture:
        picture.save(jpeg, format="JPEG", quality=95)
    return orjson.dumps({**result, "png": b64encode(jpeg.getvalue()).decode()})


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
            try:
                yield
            finally:
                from .native_qwen import shutdown_qwen_servers

                await shutdown_qwen_servers()

    app = FastAPI(lifespan=lifespan)
    app.router.route_class = LargeTextRoute
    from .inference_executor import InferenceBusy

    app.add_exception_handler(InferenceBusy, main.inference_busy)
    app.get("/ping")(main.ping)
    # Serialize Qwen GGUF subprocesses so higher uvicorn concurrency for ONNX never spawns parallel
    # multi-GB llama-server processes on desktop machines.
    qwen_lock = asyncio.Lock()

    @app.post("/predict", dependencies=[Depends(main.update_state)])
    async def predict(
        entries: str = Form(),
        image: bytes | None = File(default=None),
        text: str | None = Form(default=None),
        runtimeOptions: str | None = Form(default=None),
        mediaGrant: str | None = Form(default=None),
    ) -> Response:
        if binding is None:
            raise HTTPException(503, "Native model qualification required")
        if sum(part is not None for part in (image, text, mediaGrant)) != 1:
            raise HTTPException(422, "Exactly one library input required")
        if mediaGrant is not None:
            from .native_tasks import read_grant

            data = await asyncio.to_thread(read_grant, mediaGrant)
        elif image is not None:
            data = image
        else:
            assert text is not None
            data = text.encode("utf-8")
        if not data or (mediaGrant is None and len(data) > MAX_INPUT_BYTES) or len(entries.encode()) > 65536:
            raise HTTPException(413, "Native inference input too large")
        parsed_runtime_options: dict[str, object] | None = None
        if runtimeOptions is not None:
            if len(runtimeOptions.encode("utf-8")) > 128 * 1024:
                raise HTTPException(413, "Native runtimeOptions too large")
            try:
                loaded_opts = orjson.loads(runtimeOptions)
            except orjson.JSONDecodeError as error:
                raise HTTPException(422, "Invalid runtimeOptions") from error
            if not isinstance(loaded_opts, dict):
                raise HTTPException(422, "Invalid runtimeOptions")
            parsed_runtime_options = loaded_opts
        response: Response
        try:
            value = orjson.loads(entries)
            from .native_binding import NativeBinding, NativeBindingSet, validate_runtime_options
            from .native_tasks import HANDLERS, run_task

            matched_task = binding.task_binding(value) if isinstance(binding, NativeBindingSet) else None
            if matched_task is not None and entries_of(matched_task[0].spec.entries) in HANDLERS:
                task_binding, extra = matched_task
                task_options = validate_runtime_options(task_binding.spec, parsed_runtime_options)
                model = task_binding.spec.models[0]
                task_entry: InferenceEntry = {"name": model.name, "task": model.task, "type": model.type, "options": {}}
                body = orjson.dumps(await run_task(task_entry, data, extra, task_options))
                if len(body) > 12 * 1024 * 1024:
                    raise HTTPException(413, "Native inference output too large")
                return Response(body, media_type="application/json")
            if mediaGrant is not None:
                raise HTTPException(422, "This task does not take a file")
            pictures: dict[str, bytes] = {}
            params = "{}"
            if text is not None and (packed := unpack_pictures(value, text)) is not None:
                (pictures, params), text = packed, None
                image = pictures["image"]
            kind = "image" if image is not None else "text"
            if parsed_runtime_options is not None and hasattr(binding, "resolve_with_options"):
                selected = binding.resolve_with_options(value, kind, parsed_runtime_options)
            else:
                resolver = getattr(binding, "resolve", None) or binding.check
                selected = resolver(value, kind)

            qwen = binding.qwen(value, kind) if isinstance(binding, (NativeBinding, NativeBindingSet)) else None
            if qwen is not None:
                from .native_qwen import predict_qwen

                validated_qwen_options = validate_runtime_options(qwen.spec, parsed_runtime_options)
                qwen_input: bytes | str = image if image is not None else (text or "")
                resident = qwen.spec.provider != "CPUExecutionProvider" or qwen.spec.protocol_version >= 3
                async with qwen_lock:
                    output, _ = await predict_qwen(
                        qwen.cache,
                        qwen.spec.models[0].name,
                        qwen_input,
                        qwen.qwen_binary,
                        provider=qwen.spec.provider,
                        runtime_options=validated_qwen_options,
                        resident=resident,
                    )
                response = JSONResponse(output)
                max_output_bytes = 12 * 1024 * 1024 if qwen.spec.protocol_version >= 3 else 4 * 1024 * 1024
            else:
                uploads = {name: UploadFile(file=io.BytesIO(data), filename=name) for name, data in pictures.items()}
                if image is not None:
                    uploads.setdefault("image", UploadFile(file=io.BytesIO(image), filename="image"))
                if pictures and entries_of(value) == "generative-edit":
                    response = await main.generative_edit_endpoint(
                        params=params,
                        image=uploads["image"],
                        mask=uploads.get("mask"),
                        reference=uploads.get("reference"),
                        referenceMask=uploads.get("referenceMask"),
                    )
                    if response.status_code == 200:
                        response = Response(fit_result(bytes(response.body)), media_type="application/json")
                else:
                    response = await main.predict(
                        entries=selected, image=uploads.get("image"), text=text, mask=uploads.get("mask")
                    )
                matched = binding.matched_binding(value, kind) if hasattr(binding, "matched_binding") else None
                protocol_version = getattr(
                    getattr(matched, "spec", None),
                    "protocol_version",
                    getattr(getattr(binding, "spec", None), "protocol_version", 1),
                )
                max_output_bytes = 12 * 1024 * 1024 if protocol_version >= 3 else 4 * 1024 * 1024
            if len(response.body) > max_output_bytes:
                raise HTTPException(413, "Native inference output too large")
            return response
        except ValueError as error:
            if str(error) == "invalid_runtime_options":
                raise HTTPException(422, "Invalid runtimeOptions") from error
            raise HTTPException(409, "Native model binding mismatch") from error

    return app


def main(observer: DeviceObserver | None = None) -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--cache-dir", type=Path, required=True)
    parser.add_argument("--port", type=int, required=True)
    parser.add_argument("--spec", type=Path, action="append", default=[])
    parser.add_argument("--qualification-report", type=Path, action="append", default=[])
    parser.add_argument("--binding-set", action="store_true")
    from .native_ort import DESKTOP_PROVIDERS, PROVIDERS

    parser.add_argument("--provider", choices=DESKTOP_PROVIDERS, default="CPUExecutionProvider")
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
    if options.provider in PROVIDERS:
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
