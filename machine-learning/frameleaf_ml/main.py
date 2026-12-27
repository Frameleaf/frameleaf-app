import asyncio
import base64
import contextlib
import errno
import gc
import importlib.util
import io
import math
import os
import re
import secrets
import signal
import threading
import time
from concurrent.futures import Executor
from contextlib import ExitStack, asynccontextmanager
from functools import partial
from pathlib import Path
from typing import Any, AsyncGenerator, Callable
from zipfile import BadZipFile

import numpy as np
import onnxruntime as ort
import orjson
from fastapi import Depends, FastAPI, File, Form, HTTPException, Request, UploadFile
from fastapi.responses import FileResponse, PlainTextResponse, StreamingResponse
from huggingface_hub.errors import HfHubHTTPError
from onnxruntime.capi.onnxruntime_pybind11_state import InvalidProtobuf, NoSuchFile
from PIL import Image as PILImage
from PIL import UnidentifiedImageError
from PIL.Image import Image
from pydantic import BaseModel, Field, ValidationError
from starlette.formparsers import MultiPartParser
from starlette.responses import JSONResponse, Response
from starlette.types import ASGIApp, Message, Receive, Scope, Send

from frameleaf_ml import allocator
from frameleaf_ml.models import assistant_planner, generative_edit, get_model_deps, object_clear
from frameleaf_ml.models.base import InferenceModel, ModelDownloadError, ModelRuntimeUnavailable, ModelUnavailableError
from frameleaf_ml.models.clip.hugging_face import inspect_custom_clip_model
from frameleaf_ml.models.clip.phone import (
    PHONE_FILES,
    PHONE_MODELS,
    PhoneModelError,
    phone_model_folder,
    prepare_phone_model,
)
from frameleaf_ml.models.clip.textual import BaseCLIPTextualEncoder
from frameleaf_ml.models.clip.visual import BaseCLIPVisualEncoder
from frameleaf_ml.models.constants import (
    SUPPORTED_PROVIDERS,
    TRANSCRIBE_MODEL_ALIAS,
    get_model_source,
    is_custom_clip_model,
)
from frameleaf_ml.models.facial_recognition.landmarks import LANDMARK_REPO, FaceLandmarker, eye_scores, grey_image
from frameleaf_ml.models.musicgen import MusicGenModel
from frameleaf_ml.models.subject_matte import MAX_FRAME_BYTES as SUBJECT_MATTE_MAX_FRAME_BYTES
from frameleaf_ml.models.subject_matte import MAX_FRAMES as SUBJECT_MATTE_MAX_FRAMES
from frameleaf_ml.models.subject_matte import EncodedFrames, SubjectMatteModel
from frameleaf_ml.models.subject_matte import frame_size as subject_matte_frame_size
from frameleaf_ml.models.transcribe import (
    AudioFormatError,
    TranscribeModel,
    read_wav,
    transcription_identity,
    wav_memory_bytes,
)
from frameleaf_ml.models.transforms import MAX_IMAGE_PIXELS, decode_pil
from frameleaf_ml.models.translate import MAX_LINE_CHARS, MAX_LINES, TranslateModel
from frameleaf_ml.models.voice_cleanup import (
    MODEL_NOISES,
    VoiceAudioError,
    VoiceCleanupModel,
    read_voice_wav,
    voice_memory_bytes,
)
from frameleaf_ml.sessions.ort import flush_denormals

from .config import PreloadModelData, clean_name, log, model_source, settings
from .hardware_report import container_report
from .inference_executor import InferenceBusy, InferenceExecutor
from .metrics import InferenceMetrics, metrics_enabled, private_scraper
from .models.cache import ModelCache
from .producer_binding import BoundPredictor
from .schemas import (
    AssistantPlanRequest,
    ImageDescriptionAcceleration,
    InferenceEntries,
    InferenceEntry,
    InferenceResponse,
    ModelIdentity,
    ModelTask,
    ModelType,
    ORJSONResponse,
    PipelineRequest,
    T,
    validate_options,
)
from .transcription_memory import AudioMemoryBudget
from .worker_logs import WorkerLogs, local_log_reader

MultiPartParser.spool_max_size = 2**26  # spools to disk if payload is 64 MiB or larger

model_cache = ModelCache(revalidate=settings.model_ttl > 0, max_entries=settings.model_cache_max_entries)
bound_predictor = BoundPredictor()
shutdown_hooks: list[Callable[[], None]] = []
audio_memory_budget = AudioMemoryBudget(settings.transcription_max_memory_mb * 1024 * 1024)
thread_pool: InferenceExecutor | None = None
# Model loads run here, never in `thread_pool`: a load waiting for `lock` behind a multi-gigabyte
# download would otherwise hold an inference slot, and enough of them answer every request with 503.
load_pool: InferenceExecutor | None = None
lock = threading.Lock()
# Downloads are serialised on their own, outside `lock`, so loads of cached models never wait for them.
download_lock = threading.Lock()
# The cache directories a download is writing right now. A partly written directory can already
# report `cached`, so a load of that model still waits for its download instead of skipping the lock.
downloading: set[Path] = set()
downloading_lock = threading.Lock()
active_requests = 0
last_called: float | None = None
# Seconds before a model that still will not load has its folder checked for missing files again.
COMPLETE_INTERVAL = 600.0
OUT_OF_MEMORY = re.compile(r"out of memory|failed to allocate|not enough memory|bad alloc", re.IGNORECASE)
# Cut-outs run one at a time (see /subject-matte).
subject_matte_turn = asyncio.Lock()
# Hands the memory a burst of requests used back to the system shortly after the last one finishes,
# and periodically during sustained backfills when `active_requests` never drops to zero for 5 seconds.
ALLOCATOR_RELEASE_INTERVAL = 500
release: asyncio.TimerHandle | None = None
requests_since_release = 0


def _idle_release() -> None:
    global release, requests_since_release
    release = None
    requests_since_release = 0
    allocator.release()


@asynccontextmanager
async def lifespan(_: FastAPI) -> AsyncGenerator[None, None]:
    global thread_pool, load_pool, last_called, requests_since_release
    # A new worker has not been called yet. A `last_called` left by an earlier lifespan in this process (each
    # test client is one) made the idle task's first poll SIGINT the process at once (FL-1733).
    last_called = None
    requests_since_release = 0
    idle_task: asyncio.Task[None] | None = None
    source_url, source_setting = model_source()
    log.info(f"Downloading Frameleaf models from {source_url} ({source_setting}).")
    log.info(
        (
            "Created in-memory cache with unloading "
            f"{f'after {settings.model_ttl}s of inactivity' if settings.model_ttl > 0 else 'disabled'}."
        )
    )

    try:
        flush_denormals()  # for work that runs on the event loop's own thread
        if settings.request_threads > 0:
            # asyncio is a huge bottleneck for performance, so we use a thread pool to run blocking code
            thread_pool = InferenceExecutor(settings.request_threads, initializer=flush_denormals)
            load_pool = InferenceExecutor(
                max(2, settings.request_threads), initializer=flush_denormals, thread_name_prefix="model-load"
            )
            log.info(f"Initialized request thread pool with {settings.request_threads} threads.")
        if settings.model_ttl > 0 and settings.model_ttl_poll_s > 0:
            idle_task = asyncio.ensure_future(idle_shutdown_task())
        if settings.preload is not None:
            await preload_models(settings.preload)
            allocator.release()
        yield
    finally:
        if idle_task is not None:
            idle_task.cancel()
        global release
        if release is not None:
            release.cancel()
            release = None
        # IMPORTANT ordering for actual GPU memory release:
        #   1. Quiesce the thread pool so no in-flight `predict` thread still
        #      holds a model instance via its local stack.
        #   2. Drop the cache's strong refs to model instances.
        #   3. gc.collect() to release the now-unreferenced sessions.
        #   4. torch.cuda.empty_cache() to return pinned GPU memory.
        # `log.handlers.clear()` is deferred to the end so warnings emitted
        # by the shutdown branches above are still visible to operators.
        # See ml.md Medium "Lifespan teardown doesn't release model GPU memory".
        for pool in (thread_pool, load_pool):
            if pool is not None:
                try:
                    pool.shutdown(wait=True)
                except Exception as error:
                    log.warning(f"Failed to shut down thread pool during shutdown: {error}")
        bound_predictor.close()
        for hook in shutdown_hooks:
            try:
                hook()
            except Exception as error:
                log.warning(f"Shutdown hook failed: {error}")
        # Drop strong references held by the cache so Torch/OpenVINO sessions
        # (which may hold multi-GB of pinned GPU memory) are eligible for GC
        # before the worker is respawned. Without this, `del model` only
        # deleted the loop variable and the cache dict kept references alive.
        try:
            model_cache.cache._cache.clear()
        except Exception as error:
            log.warning(f"Failed to clear model cache during shutdown: {error}")
        gc.collect()
        allocator.release()
        # If torch is present, also drop any cached CUDA allocator state.
        try:
            import torch

            if torch.cuda.is_available():
                torch.cuda.empty_cache()
        except ImportError:
            pass
        except Exception as error:
            log.warning(f"Failed to empty CUDA cache during shutdown: {error}")
        # Final step — after this, log.warning is a no-op. Keep this LAST.
        log.handlers.clear()


async def preload_models(preload: PreloadModelData) -> None:
    log.info(
        f"Preloading models: clip:{preload.clip} facial_recognition:{preload.facial_recognition} "
        f"image_description:{preload.image_description}"
    )

    async def load_models(model_string: str, model_type: ModelType, model_task: ModelTask) -> None:
        for model_name in model_string.split(","):
            model_name = model_name.strip()
            model = await model_cache.get(model_name, model_type, model_task)
            if isinstance(model, InferenceModel) and (reason := await _missing_runtime(model)) is not None:
                # Startup must not fail on a model this container can't run; requests for it are refused.
                log.warning(f"Not preloading '{model_name}': {reason}.")
                continue
            await load(model)

    if preload.clip.textual is not None:
        await load_models(preload.clip.textual, ModelType.TEXTUAL, ModelTask.SEARCH)

    if preload.clip.visual is not None:
        await load_models(preload.clip.visual, ModelType.VISUAL, ModelTask.SEARCH)

    if preload.facial_recognition.detection is not None:
        await load_models(
            preload.facial_recognition.detection,
            ModelType.DETECTION,
            ModelTask.FACIAL_RECOGNITION,
        )

    if preload.facial_recognition.recognition is not None:
        await load_models(
            preload.facial_recognition.recognition,
            ModelType.RECOGNITION,
            ModelTask.FACIAL_RECOGNITION,
        )

    if preload.ocr.detection is not None:
        await load_models(
            preload.ocr.detection,
            ModelType.DETECTION,
            ModelTask.OCR,
        )

    if preload.ocr.recognition is not None:
        await load_models(
            preload.ocr.recognition,
            ModelType.RECOGNITION,
            ModelTask.OCR,
        )

    if preload.image_description.visual is not None:
        await load_models(
            preload.image_description.visual,
            ModelType.VISUAL,
            ModelTask.IMAGE_DESCRIPTION,
        )


def _begin_request() -> None:
    global active_requests, last_called, release
    active_requests += 1
    last_called = time.time()
    if release is not None:
        release.cancel()
        release = None


def _end_request() -> None:
    global active_requests, last_called, release, requests_since_release
    active_requests -= 1
    last_called = time.time()
    requests_since_release += 1
    if requests_since_release >= ALLOCATOR_RELEASE_INTERVAL:
        requests_since_release = 0
        allocator.release()
    elif not active_requests:
        try:
            loop = asyncio.get_running_loop()
        except RuntimeError:
            allocator.release()
        else:
            release = loop.call_later(5, _idle_release)


async def update_state() -> AsyncGenerator[None, None]:
    _begin_request()
    try:
        yield
    finally:
        _end_request()


MAX_PREDICT_IMAGE_BYTES = 16 * 1024 * 1024
MAX_GENERATIVE_EDIT_IMAGE_BYTES = 64 * 1024 * 1024
_UPLOAD_READ_CHUNK_BYTES = 1024 * 1024


async def _read_bounded_upload(
    upload: UploadFile,
    max_bytes: int,
    label: str = "Image",
    *,
    overflow_status: int = 413,
) -> bytes:
    """Stream an UploadFile up to `max_bytes`, failing before buffering oversized uploads in RAM."""
    if upload.size is not None and upload.size > max_bytes:
        raise HTTPException(overflow_status, f"{label} exceeds maximum size of {max_bytes // (1024 * 1024)} MiB")
    chunks: list[bytes] = []
    total = 0
    while chunk := await upload.read(_UPLOAD_READ_CHUNK_BYTES):
        total += len(chunk)
        if total > max_bytes:
            raise HTTPException(overflow_status, f"{label} exceeds maximum size of {max_bytes // (1024 * 1024)} MiB")
        chunks.append(chunk)
    data = b"".join(chunks)
    if not data:
        raise HTTPException(400, f"{label} is empty")
    return data


async def _decode_uploaded_image(data: bytes, label: str = "Image") -> Image:
    """Decode uploaded image bytes off the event loop, turning malformed or bomb inputs into 400/413."""
    try:
        return await run(lambda: decode_pil(data))
    except InferenceBusy:
        raise
    except PILImage.DecompressionBombError as error:
        raise HTTPException(413, f"{label} exceeds maximum allowed pixel count") from error
    except (UnidentifiedImageError, OSError, SyntaxError, ValueError) as error:
        raise HTTPException(400, f"{label} is not a valid image") from error


# Longer than any Hub `owner/name` (96 characters a side) or published model name.
MAX_MODEL_NAME_LENGTH = 256


def mark_called() -> None:
    """Hold off the idle shutdown for a request whose work has started but is not counted as active yet."""
    global last_called
    last_called = time.time()


def get_entries(entries: str = Form()) -> InferenceEntries:
    try:
        request: PipelineRequest = orjson.loads(entries)
        without_deps: list[InferenceEntry] = []
        with_deps: list[InferenceEntry] = []
        for task, types in request.items():
            # An unknown task or type is a malformed request (422), not a worker fault (500).
            ModelTask(task)
            for type, entry in types.items():
                ModelType(type)
                # Validate per-task option keyspace. Unknown keys are rejected
                # to prevent schema drift / arbitrary kwargs to model constructors.
                # See ml.md High concern "external_prompt and other ML model options".
                raw_options = entry.get("options", {}) or {}
                if not isinstance(raw_options, dict):
                    raise HTTPException(422, "Invalid request format: options must be an object.")
                validated_options = validate_options(task, type, raw_options)
                model_name = entry["modelName"]
                if not isinstance(model_name, str) or not 0 < len(model_name) <= MAX_MODEL_NAME_LENGTH:
                    raise HTTPException(422, "Invalid request format: modelName must be a short string.")
                parsed: InferenceEntry = {
                    "name": model_name,
                    "task": task,
                    "type": type,
                    "options": validated_options,
                }
                dep = get_model_deps(parsed["name"], type, task)
                (with_deps if dep else without_deps).append(parsed)
        return without_deps, with_deps
    except (orjson.JSONDecodeError, ValidationError, KeyError, AttributeError, ValueError, TypeError) as e:
        log.error(f"Invalid request format: {e}")
        raise HTTPException(422, "Invalid request format.")


app = FastAPI(lifespan=lifespan)


# Health endpoints stay unauthenticated so reverse-proxy probes and LAN deployments
# (the default UX) keep working unchanged. Auth only kicks in for paths that actually
# do inference, and only when FRAMELEAF_ML_AUTH_TOKEN is set in the environment.
# Normalised exempt paths — comparison strips trailing slash and lowercases.
_AUTH_EXEMPT_PATHS = frozenset({"/", "/ping"})
# Cap on the Authorization header byte length to avoid degenerate-input
# denial-of-service from arbitrary-length headers. Starlette already caps but
# making this explicit here is defensive and cheap.
_MAX_AUTH_HEADER_LENGTH = 8 * 1024


def _normalize_auth_path(path: str) -> str:
    """Lowercase + trailing-slash strip, but never strip the root '/'."""
    normalized = path.lower()
    if len(normalized) > 1 and normalized.endswith("/"):
        normalized = normalized.rstrip("/")
    return normalized


class BearerAuthMiddleware:
    def __init__(self, app: ASGIApp, expected_token: str | None) -> None:
        self.app = app
        # Encode once so compare_digest sees bytes of consistent type.
        self._expected_bytes: bytes | None = expected_token.encode("utf-8") if expected_token else None

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        # When FRAMELEAF_ML_AUTH_TOKEN is unset, bearer auth is disabled so trusted
        # local and loopback deployments work without extra configuration. Setting a
        # token enables enforcement for workers reachable across a LAN or reverse
        # proxy. Non-HTTP scopes (lifespan, websocket) always pass through.
        if self._expected_bytes is None or scope["type"] != "http":
            await self.app(scope, receive, send)
            return
        # Token configured: enforce bearer auth on everything except the health
        # endpoints, which stay open so proxy health probes keep working.
        if _normalize_auth_path(scope["path"]) in _AUTH_EXEMPT_PATHS:
            await self.app(scope, receive, send)
            return
        auth_bytes = b""
        for name, value in scope.get("headers", ()):
            if name == b"authorization":
                auth_bytes = value
                break
        if len(auth_bytes) > _MAX_AUTH_HEADER_LENGTH:
            await JSONResponse({"message": "Unauthorized"}, status_code=401)(scope, receive, send)
            return
        scheme, _, token = auth_bytes.partition(b" ")
        # Constant-time comparison to prevent the matching-prefix timing leak
        # that ``token != self._expected`` exposed. ml.md High #1.
        if scheme.lower() != b"bearer" or not secrets.compare_digest(token, self._expected_bytes):
            await JSONResponse({"message": "Unauthorized"}, status_code=401)(scope, receive, send)
            return
        await self.app(scope, receive, send)


_expected_token = os.environ.get("FRAMELEAF_ML_AUTH_TOKEN", "").strip() or None

# Log a prominent startup banner so operators can immediately confirm whether
# bearer authentication is active in gunicorn worker logs. Enforcement is opt-in
# via FRAMELEAF_ML_AUTH_TOKEN (for example on remote or LAN-exposed workers),
# while unconfigured local deployments remain open on the internal network.
_auth_state = (
    "ENABLED  (bearer token required for /predict)"
    if _expected_token
    else "DISABLED (no token; /predict open to anything that can reach this port)"
)
log.info("=" * 64)
log.info("Frameleaf ML auth: %s", _auth_state)
log.info("  FRAMELEAF_ML_AUTH_TOKEN set = %s", "yes" if _expected_token else "no")
log.info("=" * 64)
if not _expected_token:
    log.warning(
        "FRAMELEAF_ML_AUTH_TOKEN is not set; /predict is unauthenticated. Treat the "
        "ML service URL as a trusted internal endpoint — anything able to reach "
        "this port can submit inference requests."
    )

app.add_middleware(BearerAuthMiddleware, expected_token=_expected_token)
worker_log_path = os.environ.get("FRAMELEAF_INTERNAL_ML_LOG_SPOOL")
worker_logs = WorkerLogs(Path(worker_log_path) if worker_log_path else None)
log.addHandler(worker_logs)


@app.get("/logs", include_in_schema=False)
def get_worker_logs(request: Request, since: str = "") -> Response:
    if not local_log_reader(request.client.host if request.client else None) or any(
        header in request.headers
        for header in ("x-frameleaf-via", "x-frameleaf-via-auth", "forwarded", "x-forwarded-for", "x-forwarded-host")
    ):
        raise HTTPException(404)
    return Response(
        worker_logs.recent(since[:24]),
        media_type="application/x-ndjson",
        headers={"Cache-Control": "no-store"},
    )


inference_metrics = InferenceMetrics() if metrics_enabled() else None


def _inference_stream_error(task: ModelTask, message: str) -> bytes:
    if inference_metrics is not None:
        inference_metrics.request_errors.labels(task=task.value).inc()
    return orjson.dumps({"type": "error", "message": message}) + b"\n"


# Each of these routes has a fixed task. The generic /predict route can contain several tasks.
_INFERENCE_ROUTES = {
    "/predict-batch": ModelTask.SEARCH,
    "/predict-bound": ModelTask.SEARCH,
    "/predict-face-bound": ModelTask.FACIAL_RECOGNITION,
    "/face-eye-scores": ModelTask.FACIAL_RECOGNITION,
    "/transcribe": ModelTask.TRANSCRIBE,
    "/music": ModelTask.MUSIC,
    "/translate": ModelTask.TRANSLATE,
    "/voice-cleanup": ModelTask.VOICE_CLEANUP,
    "/subject-matte": ModelTask.SUBJECT_MATTE,
}


class InferenceMetricsMiddleware:
    def __init__(self, app: ASGIApp, metrics: InferenceMetrics) -> None:
        self.app = app
        self.metrics = metrics

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        task = _INFERENCE_ROUTES.get(scope["path"]) if scope["type"] == "http" and scope["method"] == "POST" else None
        if task is None:
            await self.app(scope, receive, send)
            return
        status = 200

        async def observe(message: Message) -> None:
            nonlocal status
            if message["type"] == "http.response.start":
                status = message["status"]
            await send(message)

        # ASGI returns after the last streaming chunk, not when the headers are sent.
        with self.metrics.request(task.value):
            await self.app(scope, receive, observe)
            if status >= 400:
                self.metrics.request_errors.labels(task=task.value).inc()


if inference_metrics is not None:
    app.add_middleware(InferenceMetricsMiddleware, metrics=inference_metrics)


@app.get("/metrics", include_in_schema=False)
def scrape_metrics(request: Request) -> Response:
    if (
        inference_metrics is None
        or not private_scraper(request.client.host if request.client else None)
        or any(
            name in request.headers
            for name in ("x-frameleaf-via", "x-frameleaf-via-auth", "forwarded", "x-forwarded-for", "x-forwarded-host")
        )
    ):
        raise HTTPException(404)
    body, content_type = inference_metrics.scrape()
    return Response(body, headers={"Content-Type": content_type, "Cache-Control": "no-store"})


@app.get("/")
async def root() -> ORJSONResponse:
    return ORJSONResponse({"message": "Frameleaf ML"})


@app.get("/ping")
def ping() -> PlainTextResponse:
    return PlainTextResponse("pong")


# The workloads this container serves (FL-110). The server's destination model asks every
# endpoint what it can run before admitting a request, instead of inferring capability from
# a successful /ping. This container is the ordinary /predict service: it serves the library
# workloads, plus Studio AI speech to text (`/transcribe`, Whisper, owner decision 2026-10-09) when
# its runtime is installed. Restoration needs a dedicated worker that publishes its own capabilities;
# listing it here would be a false claim.
#
# Public contract — KEEP IN SYNC WITH ``server/src/enum.ts`` (``MlWorkload``,
# ``LIBRARY_ML_WORKLOADS``) and ``MachineLearningRepository.probe``.
# "pet-recognition" (FL-58) is CLIP text encoding against the configured CLIP model, which this
# container serves whenever it serves "clip"; it is listed separately so it can be routed alone.
LIBRARY_WORKLOADS: tuple[str, ...] = ("face", "clip", "ocr", "enrichment", "pet-recognition")


def _has_transcription_runtime() -> bool:
    return importlib.util.find_spec("faster_whisper") is not None


SERVED_WORKLOADS: tuple[str, ...] = LIBRARY_WORKLOADS + (("studio-ai",) if _has_transcription_runtime() else ())
PREDICT_PROTOCOL = "predict-v1"


@app.get("/capabilities")
def capabilities() -> ORJSONResponse:
    # FL-847: text-only tasks report their own availability beside the workloads list, so a host below a
    # model's memory floor says so here instead of failing on its first request.
    return ORJSONResponse(
        {
            "protocol": PREDICT_PROTOCOL,
            "workloads": list(SERVED_WORKLOADS),
            "tasks": {
                ModelTask.ASSISTANT_PLAN.value: assistant_planner.planner_status(),
                # FL-823: NVIDIA with 16 GB or more only; everything else says why it is unavailable.
                ModelTask.GENERATIVE_EDIT.value: generative_edit.generative_edit_status(),
                # The high version of Clean Up Remove; without it the server uses LaMa.
                object_clear.MODEL_NAME: object_clear.object_clear_status(),
            },
        }
    )


@app.get("/hardware")
def hardware() -> ORJSONResponse:
    """Report available hardware acceleration providers.

    Public contract — KEEP IN SYNC WITH ``server/src/repositories/machine-learning.repository.ts``
    (``MachineLearningHardware``) and ``server/src/enum.ts`` (``MachineLearningHardwareAcceleration``).
    ``preferredAcceleration`` is serialized as the lowercase string value of
    ``ImageDescriptionAcceleration`` (``"cuda"`` / ``"openvino"`` / ``"auto"``).
    Changing the enum requires a coordinated update on the server side and
    a corresponding Zod schema parse — adding a new variant without updating
    the server will silently break the front-end auto-detect UX.
    """
    providers = ort.get_available_providers()
    openvino_device_ids = _openvino_device_ids(providers)
    torch_cuda_available, cuda_device_count = _torch_cuda_info()
    preferred_acceleration = ImageDescriptionAcceleration.AUTO

    # The CUDA provider is compiled into the -cuda image whether or not a GPU was passed in.
    if torch_cuda_available:
        preferred_acceleration = ImageDescriptionAcceleration.CUDA
    elif "OpenVINOExecutionProvider" in providers and openvino_device_ids:
        preferred_acceleration = ImageDescriptionAcceleration.OPENVINO

    return ORJSONResponse(
        {
            "providers": providers,
            "openvinoDeviceIds": openvino_device_ids,
            "torchCudaAvailable": torch_cuda_available,
            "cudaDeviceCount": cuda_device_count,
            "preferredAcceleration": preferred_acceleration,
            # FL-159: which GPU this container reaches, through which backend (Hardware & GPU).
            "container": container_report(providers, openvino_device_ids),
        }
    )


def _openvino_device_ids(providers: list[str]) -> list[str]:
    if "OpenVINOExecutionProvider" not in providers:
        return []

    try:
        # Keep this resilient across onnxruntime versions where internals may change.
        pybind_state = getattr(getattr(ort, "capi", None), "_pybind_state", None)
        get_ids = getattr(pybind_state, "get_available_openvino_device_ids", None)
        if not callable(get_ids):
            return []
        device_ids: list[str] = get_ids()
        return device_ids
    except Exception as error:
        log.warning(f"Unable to read OpenVINO device IDs: {error}")
        return []


def _torch_cuda_info() -> tuple[bool, int]:
    try:
        import torch
    except ImportError:
        return False, 0

    if not torch.cuda.is_available():
        return False, 0

    return True, torch.cuda.device_count()


@app.exception_handler(InferenceBusy)
async def inference_busy(_: Request, __: Exception) -> JSONResponse:
    return JSONResponse({"detail": "ml_worker_busy"}, status_code=503, headers={"Retry-After": "30"})


# Models this container was asked for but can never run, logged once each instead of a traceback per photo.
_missing_runtime_logged: set[str] = set()
_missing_runtime_lock = threading.Lock()


async def _missing_runtime(model: InferenceModel) -> str | None:
    # The first check may import a native runtime; keep it off the event loop (and out of the inference
    # pool, which refuses work when full). The answer is cached after that.
    return await asyncio.to_thread(model.missing_runtime)


def _refuse_missing_runtime(model_name: str, reason: str) -> None:
    with _missing_runtime_lock:
        first = model_name not in _missing_runtime_logged
        _missing_runtime_logged.add(model_name)
    if first:
        log.warning(f"Model '{model_name}' can't run in this container ({reason}); refusing requests for it.")
    raise ModelRuntimeUnavailable(reason)


@app.exception_handler(ModelRuntimeUnavailable)
async def model_runtime_unavailable(_: Request, error: Exception) -> JSONResponse:
    # FL-676: a stable code the server recognises, so it moves to its fallback model and stops asking.
    return JSONResponse({"detail": "model_runtime_unavailable", "reason": str(error)}, status_code=422)


class CustomClipModelRequest(BaseModel):
    modelName: str = Field(max_length=200)  # noqa: N815 - the JSON key the server sends


@app.post("/clip/custom-model", dependencies=[Depends(update_state)])
def custom_clip_model(request: CustomClipModelRequest) -> ORJSONResponse:
    """Check a person's own Hugging Face search model and report its embedding size, before it is saved."""
    if not is_custom_clip_model(request.modelName):
        raise HTTPException(422, f"'{request.modelName}' is not a Hugging Face model name (org/name).")
    try:
        return ORJSONResponse({"dimSize": inspect_custom_clip_model(request.modelName)})
    except ModelUnavailableError as error:
        raise HTTPException(422, str(error)) from error


@app.post("/clip/phone-model", dependencies=[Depends(update_state)])
def phone_model(request: CustomClipModelRequest) -> ORJSONResponse:
    """Prepare the text half of a search model for phones, once, and list its files. 404: phones can't run this one."""
    try:
        return ORJSONResponse({"files": prepare_phone_model(request.modelName)})
    except PhoneModelError as error:
        raise HTTPException(404, str(error)) from error
    except ModelUnavailableError as error:
        raise HTTPException(503, str(error)) from error


@app.get("/clip/phone-model/{model_name}/{name}")
def phone_model_file(model_name: str, name: str) -> FileResponse:
    path = phone_model_folder(model_name) / name
    if model_name not in PHONE_MODELS or name not in PHONE_FILES or not path.is_file():
        raise HTTPException(404, "Not prepared")
    return FileResponse(path, media_type="application/octet-stream")


@app.post("/predict-bound", dependencies=[Depends(update_state)])
async def predict_bound(
    binding: str = Form(), image: bytes | None = File(default=None), text: str | None = Form(default=None)
) -> ORJSONResponse:
    if (image is None) == (text is None):
        raise HTTPException(422, "Exactly one inference input required")
    try:
        result = await run(bound_predictor.predict, binding, image, text)
    except InferenceBusy:
        raise
    except Exception as error:
        raise HTTPException(409, "model_identity_unavailable") from error
    return ORJSONResponse(result)


MAX_EYE_BOX_COORDINATE = 1_000_000


def _eye_scores_for_boxes(
    landmarker: FaceLandmarker, image: bytes, boxes: list[list[float]]
) -> list[dict[str, float | None]]:
    pixels = np.asarray(decode_pil(image), dtype=np.uint8)
    array = np.asarray(boxes, dtype=np.float32).reshape(-1, 4)
    points = landmarker.predict(pixels, array)
    grey = grey_image(pixels)
    scores = [eye_scores(grey, box, face) for box, face in zip(array, points)]
    return [{"eyesOpen": open_, "eyeSharpness": sharp} for open_, sharp in scores]


@app.post("/face-eye-scores", dependencies=[Depends(update_state)])
async def face_eye_scores(image: UploadFile = File(), boxes: str = Form()) -> ORJSONResponse:
    """FL-863 backfill: eye scores for faces already found, from their stored boxes, without detecting again."""
    try:
        parsed = orjson.loads(boxes)
    except orjson.JSONDecodeError as error:
        raise HTTPException(422, "boxes must be JSON") from error
    if (
        not isinstance(parsed, list)
        or not 0 < len(parsed) <= 256
        or any(
            not isinstance(box, list)
            or len(box) != 4
            or any(type(v) not in (int, float) or not math.isfinite(v) for v in box)
            # Beyond these, the 32-bit box the landmarker reads turns infinite or loses its size.
            or any(abs(v) > MAX_EYE_BOX_COORDINATE for v in box)
            or not (box[2] - box[0] >= 1 and box[3] - box[1] >= 1)
            for box in parsed
        )
    ):
        raise HTTPException(422, "boxes must be 1 to 256 [x1, y1, x2, y2] lists")
    image_bytes = await _read_bounded_upload(image, MAX_PREDICT_IMAGE_BYTES, "Image")
    landmarker = await model_cache.get(
        LANDMARK_REPO,
        ModelType.DETECTION,
        ModelTask.FACIAL_RECOGNITION,
        ttl=settings.model_ttl,
        factory=FaceLandmarker,
    )
    assert isinstance(landmarker, FaceLandmarker)
    try:
        loaded_landmarker = await load(landmarker)
        assert isinstance(loaded_landmarker, FaceLandmarker)
        faces = await run(_eye_scores_for_boxes, loaded_landmarker, image_bytes, parsed)
    except InferenceBusy:
        raise
    except PILImage.DecompressionBombError as error:
        raise HTTPException(413, "Image exceeds maximum allowed pixel count") from error
    except (UnidentifiedImageError, OSError, SyntaxError, ValueError) as error:
        raise HTTPException(400, "Image is not a valid image") from error
    except ModelUnavailableError as error:
        raise HTTPException(503, str(error)) from error
    return ORJSONResponse({"faces": faces})


@app.post("/predict", dependencies=[Depends(update_state)])
async def predict(
    entries: InferenceEntries = Depends(get_entries),
    image: UploadFile | None = File(default=None),
    text: str | None = Form(default=None),
    mask: UploadFile | None = File(default=None),
) -> Any:
    with ExitStack() as observations:
        if inference_metrics is not None:
            for task in {str(entry["task"]) for stage in entries for entry in stage}:
                observations.enter_context(inference_metrics.request(task))
        if image is not None:
            image_bytes = await _read_bounded_upload(image, MAX_PREDICT_IMAGE_BYTES, "Image")
            decoded = await _decode_uploaded_image(image_bytes, "Image")
            if decoded.width == 0 or decoded.height == 0:
                raise HTTPException(400, "Image has zero width or height")
            inputs: Image | str = decoded
        elif text is not None:
            inputs = text
        else:
            raise HTTPException(400, "Either image or text must be provided")
        # Clean Up Remove fills (`inpaint`): a greyscale mask the same size as the image, 255 where content is removed.
        decoded_mask: Image | None = None
        if mask is not None:
            if not isinstance(inputs, Image):
                raise HTTPException(400, "A mask needs an image")
            mask_bytes = await _read_bounded_upload(mask, MAX_PREDICT_IMAGE_BYTES, "Mask")
            decoded_mask = await _decode_uploaded_image(mask_bytes, "Mask")
            if decoded_mask.size != inputs.size:
                raise HTTPException(400, "The mask must be the same size as the image")
        response = await run_inference(inputs, entries, decoded_mask)
        return ORJSONResponse(response)


MAX_PREDICT_BATCH_IMAGES = 16
MAX_PREDICT_BATCH_IMAGE_BYTES = 16 * 1024 * 1024
MAX_PREDICT_BATCH_TEXTS = 256
MAX_PREDICT_BATCH_TEXT_LENGTH = 4096


def _validate_batch_headers(raw_images: list[bytes]) -> None:
    """Validate image headers lazily without decoding full pixel buffers into memory."""
    for raw in raw_images:
        with PILImage.open(io.BytesIO(raw)) as header:
            if header.width == 0 or header.height == 0:
                raise ValueError("Image has zero width or height")


@app.post("/predict-batch", dependencies=[Depends(update_state)])
async def predict_batch(
    entries: InferenceEntries = Depends(get_entries),
    images: list[UploadFile] = File(),
) -> ORJSONResponse:
    """Batch CLIP visual encoding for multiple frames in a single HTTP request."""
    without_deps, with_deps = entries
    if (
        with_deps
        or len(without_deps) != 1
        or without_deps[0]["task"] != ModelTask.SEARCH
        or without_deps[0]["type"] != ModelType.VISUAL
    ):
        raise HTTPException(400, "Batch prediction supports a single CLIP visual entry")
    if not 1 <= len(images) <= MAX_PREDICT_BATCH_IMAGES:
        raise HTTPException(400, f"A batch request requires between 1 and {MAX_PREDICT_BATCH_IMAGES} images")

    raw_images: list[bytes] = []
    for upload in images:
        data = await _read_bounded_upload(
            upload,
            MAX_PREDICT_BATCH_IMAGE_BYTES,
            "Image",
            overflow_status=400,
        )
        raw_images.append(data)

    try:
        await run(_validate_batch_headers, raw_images)
    except InferenceBusy:
        raise
    except ValueError as error:
        raise HTTPException(400, str(error)) from error
    except Exception as error:
        raise HTTPException(400, "Batch contains an invalid image") from error

    entry = without_deps[0]
    model = await model_cache.get(
        entry["name"], entry["type"], entry["task"], ttl=settings.model_ttl, **entry["options"]
    )
    if isinstance(model, InferenceModel) and (reason := await _missing_runtime(model)) is not None:
        _refuse_missing_runtime(entry["name"], reason)
    model = await load(model)
    if not isinstance(model, BaseCLIPVisualEncoder):
        raise HTTPException(400, "Batch prediction supports CLIP visual models only")

    try:
        if inference_metrics is None:
            encoded = await run(model.predict_batch_with_sizes, raw_images)
        else:
            name = model.model_name
            label = name if get_model_source(name) is not None and not is_custom_clip_model(name) else "other"
            providers = getattr(getattr(model, "session", None), "providers", [])
            provider = next((p for p in providers if p in SUPPORTED_PROVIDERS), model.model_format.value)
            prediction = inference_metrics.inference_duration.labels(
                task=str(entry["task"]), model=label, provider=provider
            )
            with prediction.time():
                encoded = await run(model.predict_batch_with_sizes, raw_images)
    except InferenceBusy:
        raise
    except ValueError as error:
        raise HTTPException(400, str(error)) from error
    except UnidentifiedImageError as error:
        raise HTTPException(400, "Batch contains an invalid image") from error

    return ORJSONResponse(
        {
            "results": [
                {ModelTask.SEARCH.value: embedding, "imageHeight": height, "imageWidth": width}
                for embedding, width, height in encoded
            ]
        }
    )


@app.post("/predict-text-batch", dependencies=[Depends(update_state)])
async def predict_text_batch(
    entries: InferenceEntries = Depends(get_entries),
    texts: str = Form(),
) -> ORJSONResponse:
    """Batch CLIP textual encoding for multiple prompts in a single HTTP request."""
    without_deps, with_deps = entries
    if (
        with_deps
        or len(without_deps) != 1
        or without_deps[0]["task"] != ModelTask.SEARCH
        or without_deps[0]["type"] != ModelType.TEXTUAL
    ):
        raise HTTPException(400, "Batch text prediction supports a single CLIP textual entry")
    try:
        parsed = orjson.loads(texts)
    except Exception as error:
        raise HTTPException(400, "texts must be a JSON array of strings") from error
    if not isinstance(parsed, list) or not 1 <= len(parsed) <= MAX_PREDICT_BATCH_TEXTS:
        raise HTTPException(400, f"A text batch requires between 1 and {MAX_PREDICT_BATCH_TEXTS} strings")
    if not all(isinstance(item, str) and len(item) <= MAX_PREDICT_BATCH_TEXT_LENGTH for item in parsed):
        raise HTTPException(400, f"Each text must be a string of at most {MAX_PREDICT_BATCH_TEXT_LENGTH} characters")

    entry = without_deps[0]
    model = await model_cache.get(
        entry["name"], entry["type"], entry["task"], ttl=settings.model_ttl, **entry["options"]
    )
    if isinstance(model, InferenceModel) and (reason := await _missing_runtime(model)) is not None:
        _refuse_missing_runtime(entry["name"], reason)
    model = await load(model)
    if not isinstance(model, BaseCLIPTextualEncoder):
        raise HTTPException(400, "Batch text prediction supports CLIP textual models only")

    try:
        if inference_metrics is None:
            embeddings = await run(model.predict_batch, parsed, **entry["options"])
        else:
            name = model.model_name
            label = name if get_model_source(name) is not None and not is_custom_clip_model(name) else "other"
            providers = getattr(getattr(model, "session", None), "providers", [])
            provider = next((p for p in providers if p in SUPPORTED_PROVIDERS), model.model_format.value)
            prediction = inference_metrics.inference_duration.labels(
                task=str(entry["task"]), model=label, provider=provider
            )
            with prediction.time():
                embeddings = await run(model.predict_batch, parsed, **entry["options"])
    except InferenceBusy:
        raise
    except ValueError as error:
        raise HTTPException(400, str(error)) from error

    return ORJSONResponse({ModelTask.SEARCH.value: embeddings})


@app.get("/transcribe/info")
def transcribe_info(model: str = TRANSCRIBE_MODEL_ALIAS) -> ORJSONResponse:
    try:
        identity = transcription_identity(model)
        # Without downloads the identity is only real once its verified files are staged; otherwise the server
        # would advance its index to a model /transcribe cannot load.
        if not settings.model_downloads and not TranscribeModel(identity["model"]).cached:
            raise ModelUnavailableError("Transcription model is not staged")
        return ORJSONResponse(identity)
    except ModelUnavailableError as error:
        raise HTTPException(503, "Transcription model unavailable") from error


@app.post("/transcribe")
async def transcribe(
    entries: InferenceEntries = Depends(get_entries),
    audio: UploadFile = File(),
) -> StreamingResponse:
    """Studio captions: Whisper over one clip's audio (16 kHz mono 16-bit PCM WAV).

    The request names one entry, `{"transcribe": {"audio": {"modelName": "frameleaf-transcribe", "options":
    {"language"?, "wordTimestamps"?}}}}`. Problems found before any work starts are HTTP errors (400 bad
    audio or language, 503 no model or runtime). Otherwise the answer is newline-delimited JSON: one
    `info` line, a `segment` line per segment as it is decoded, then `done` (or `error`). Closing the
    connection stops the decoding at the next segment.
    """
    without_deps, with_deps = entries
    if with_deps or len(without_deps) != 1 or without_deps[0]["task"] != ModelTask.TRANSCRIBE:
        raise HTTPException(400, "A transcription request names exactly one transcribe entry")
    entry = without_deps[0]
    try:
        size = await run(wav_memory_bytes, audio.file)
        reservation = audio_memory_budget.reserve(size)
    except AudioFormatError as error:
        raise HTTPException(400, str(error)) from error
    _begin_request()
    released = False

    def release_request() -> None:
        nonlocal released
        if not released:
            released = True
            _end_request()
            reservation.release()

    samples = None
    try:
        samples = await reservation.run(thread_pool, read_wav, audio.file)
        model = await model_cache.get(
            entry["name"], entry["type"], entry["task"], ttl=settings.model_ttl, **entry["options"]
        )
        model = await load(model)
        assert isinstance(model, TranscribeModel)
        language = entry["options"].get("language")
        if language is not None and language not in model.languages:
            raise HTTPException(400, f"Whisper does not know the language '{language}'")
        items = model.stream(samples, **entry["options"])
        reservation.set_cleanup(items.close)
    except AudioFormatError as error:
        samples = None
        release_request()
        raise HTTPException(400, str(error)) from error
    except BaseException:
        samples = None
        release_request()
        raise

    async def body() -> AsyncGenerator[bytes, None]:
        global last_called
        try:
            while True:
                last_called = time.time()
                try:
                    item = await reservation.run(started_pool(), next, items, None)
                except Exception as error:
                    log.error(f"Transcription failed: {error}")
                    yield _inference_stream_error(ModelTask.TRANSCRIBE, "Transcription failed")
                    return
                if item is None:
                    break
                yield orjson.dumps(item) + b"\n"
            yield orjson.dumps({"type": "done"}) + b"\n"
        finally:
            release_request()

    class ReservedAudioStream(StreamingResponse):
        async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
            try:
                await super().__call__(scope, receive, send)
            finally:
                # A send failure can precede the first iteration of body().
                release_request()

    return ReservedAudioStream(body(), media_type="application/x-ndjson")


# Audio bytes per `audio` line of a music answer, before base64.
MUSIC_CHUNK_BYTES = 512 * 1024


@app.post("/music")
async def music(entries: InferenceEntries = Depends(get_entries)) -> StreamingResponse:
    """Make a movie (FL-561): new music from a prompt with MusicGen small.

    The request names one entry, `{"music": {"audio": {"modelName": "frameleaf-music", "options": {"prompt",
    "duration", "seed"?}}}}`. Problems found before any work starts are HTTP errors (422 bad options, 503
    no model). Otherwise the answer is newline-delimited JSON: `progress` lines (`done` of `total` decoder
    steps), then `info` (sample rate, seconds), the 16-bit mono WAV as base64 `audio` lines in order, then
    `done` (or `error`). Closing the connection stops the work at the next decoder step.
    """
    without_deps, with_deps = entries
    if with_deps or len(without_deps) != 1 or without_deps[0]["task"] != ModelTask.MUSIC:
        raise HTTPException(400, "A music request names exactly one music entry")
    entry = without_deps[0]
    options = dict(entry["options"])
    mark_called()
    model = await model_cache.get(entry["name"], entry["type"], entry["task"], ttl=settings.model_ttl)
    model = await load(model)
    assert isinstance(model, MusicGenModel)
    # A full worker refuses the request here; once admitted, every step of it waits for its slot.
    await run(lambda: None)
    items = model.stream(**options)

    async def body() -> AsyncGenerator[bytes, None]:
        global last_called
        # Counted here, as for /transcribe: the stream outlives the handler.
        _begin_request()
        try:
            while True:
                last_called = time.time()
                try:
                    item = await run_started(next, items, None)
                except Exception as error:
                    log.error(f"Music generation failed: {error}")
                    yield _inference_stream_error(ModelTask.MUSIC, "Music generation failed")
                    return
                if item is None:
                    break
                if item["type"] != "audio":
                    yield orjson.dumps(item) + b"\n"
                    continue
                wav: bytes = item["wav"]
                yield (
                    orjson.dumps({"type": "info", "sampleRate": item["sampleRate"], "seconds": item["seconds"]}) + b"\n"
                )
                for start in range(0, len(wav), MUSIC_CHUNK_BYTES):
                    chunk = base64.b64encode(wav[start : start + MUSIC_CHUNK_BYTES]).decode("ascii")
                    yield orjson.dumps({"type": "audio", "data": chunk}) + b"\n"
            yield orjson.dumps({"type": "done"}) + b"\n"
        finally:
            try:
                items.close()
            except ValueError:
                # Still writing in the thread pool after a disconnect; it is never advanced again.
                pass
            _end_request()

    return StreamingResponse(body(), media_type="application/x-ndjson")


@app.post("/voice-cleanup")
async def voice_cleanup(
    entries: InferenceEntries = Depends(get_entries),
    audio: UploadFile = File(),
) -> StreamingResponse:
    """Studio "Clean up voice" (FL-637): look at or clean one clip's sound (48 kHz mono 16-bit PCM WAV).

    The request names one entry, `{"voice-cleanup": {"audio": {"modelName": "frameleaf-voice-cleanup",
    "options": {"mode", "strength"?, "noises"?, "humHz"?}}}}`. Problems found before any work starts are
    HTTP errors (400 bad audio, 422 bad options, 503 no model). Otherwise the answer is newline-delimited
    JSON. For `analyze`: one `analysis` line (`noises`, `humHz`), then `done`. For `clean`: `progress`
    lines, `info` (sample rate, seconds), the cleaned WAV as base64 `audio` lines in order, then `done`
    (or `error`). Closing the connection stops the work at the next 30-second run of the model.
    """
    without_deps, with_deps = entries
    if with_deps or len(without_deps) != 1 or without_deps[0]["task"] != ModelTask.VOICE_CLEANUP:
        raise HTTPException(400, "A voice clean-up request names exactly one voice-cleanup entry")
    entry = without_deps[0]
    try:
        size = await run(voice_memory_bytes, audio.file)
        reservation = audio_memory_budget.reserve(size)
    except VoiceAudioError as error:
        raise HTTPException(400, str(error)) from error
    _begin_request()
    released = False

    def release_request() -> None:
        nonlocal released
        if not released:
            released = True
            _end_request()
            reservation.release()

    try:
        samples = await reservation.run(thread_pool, read_voice_wav, audio.file)
        model = await model_cache.get(entry["name"], entry["type"], entry["task"], ttl=settings.model_ttl)
        # Only the noises the model removes load it, so a worker without it can still analyse and remove hum.
        if entry["options"].get("mode") != "analyze" and MODEL_NOISES & set(entry["options"].get("noises", [])):
            model = await load(model)
        assert isinstance(model, VoiceCleanupModel)
        items = model.stream(samples, **entry["options"])
        reservation.set_cleanup(items.close)
    except VoiceAudioError as error:
        release_request()
        raise HTTPException(400, str(error)) from error
    except BaseException:
        release_request()
        raise

    async def body() -> AsyncGenerator[bytes, None]:
        global last_called
        try:
            while True:
                last_called = time.time()
                try:
                    item = await reservation.run(started_pool(), next, items, None)
                except Exception as error:
                    log.error(f"Voice clean-up failed: {error}")
                    yield _inference_stream_error(ModelTask.VOICE_CLEANUP, "Voice clean-up failed")
                    return
                if item is None:
                    break
                if item["type"] != "audio":
                    yield orjson.dumps(item) + b"\n"
                    continue
                wav: bytes = item["wav"]
                yield (
                    orjson.dumps({"type": "info", "sampleRate": item["sampleRate"], "seconds": item["seconds"]}) + b"\n"
                )
                for start in range(0, len(wav), MUSIC_CHUNK_BYTES):
                    chunk = base64.b64encode(wav[start : start + MUSIC_CHUNK_BYTES]).decode("ascii")
                    yield orjson.dumps({"type": "audio", "data": chunk}) + b"\n"
            yield orjson.dumps({"type": "done"}) + b"\n"
        finally:
            release_request()

    class ReservedAudioStream(StreamingResponse):
        async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
            try:
                await super().__call__(scope, receive, send)
            finally:
                release_request()

    return ReservedAudioStream(body(), media_type="application/x-ndjson")


# The largest `lines` field the server can send: MAX_LINES lines of MAX_LINE_CHARS characters, each
# character at most 6 bytes once JSON-escaped (`\uXXXX`), plus quotes, commas and brackets. Starlette's
# default 1 MiB form part limit would refuse a long project's captions.
TRANSLATE_FORM_PART_BYTES = MAX_LINES * (MAX_LINE_CHARS * 6 + 3) + 2


@app.post("/translate")
async def translate(request: Request) -> ORJSONResponse:
    """Studio captions in other languages (FL-641): caption lines translated with M2M100 418M.

    The request names one entry, `{"translate": {"textual": {"modelName": "frameleaf-translate", "options":
    {"source", "target"}}}}`, and `lines`, a JSON array of the caption lines as text. Only text is sent. The
    answer is `{"model", "translations"}`: one translation per line, in order. Problems are HTTP errors (400
    bad lines or language, 422 bad options, 503 no model or runtime).
    """
    async with request.form(max_files=0, max_fields=2, max_part_size=TRANSLATE_FORM_PART_BYTES) as form:
        raw_entries, lines = form.get("entries"), form.get("lines")
    if not isinstance(raw_entries, str):
        raise HTTPException(422, "Invalid request format.")
    if not isinstance(lines, str):
        raise HTTPException(400, "The lines must be a JSON array of text")
    without_deps, with_deps = get_entries(raw_entries)
    if with_deps or len(without_deps) != 1 or without_deps[0]["task"] != ModelTask.TRANSLATE:
        raise HTTPException(400, "A translation request names exactly one translate entry")
    entry = without_deps[0]
    try:
        texts = orjson.loads(lines)
    except orjson.JSONDecodeError as error:
        raise HTTPException(400, "The lines must be a JSON array of text") from error
    if (
        not isinstance(texts, list)
        or len(texts) > MAX_LINES
        or not all(isinstance(text, str) and len(text) <= MAX_LINE_CHARS for text in texts)
    ):
        raise HTTPException(400, f"Send at most {MAX_LINES} lines of at most {MAX_LINE_CHARS} characters")
    options = dict(entry["options"])
    model = await model_cache.get(entry["name"], entry["type"], entry["task"], ttl=settings.model_ttl)
    try:
        model = await load(model)
    except HTTPException as error:
        # After repeated failed loads `load` answers 500; for translation that still means "this worker
        # cannot translate now" (503), so the server tries the next place in the processing order.
        if error.status_code == 500:
            raise HTTPException(503, error.detail) from error
        raise
    assert isinstance(model, TranslateModel)
    _begin_request()
    try:
        result = await run(model.predict, texts, **options)
    except ValueError as error:
        raise HTTPException(400, str(error)) from error
    finally:
        _end_request()
    return ORJSONResponse(result)


@app.post("/assistant/plan")
async def assistant_plan(body: AssistantPlanRequest) -> ORJSONResponse:
    """Library Assistant planner (FL-847): a question and the library's name catalogue in, one
    `search_library` tool call (`{"tool", "arguments", "confidence"}`) or `{"clarify"}` out.

    Only text arrives here. The answer is validated against the caller's tool schema and catalogue, with one
    retry; a model that still writes something else is answered with 422 `invalid_plan`, never passed on.
    503 `assistant_planner_unavailable` means this worker has no planner model, runtime or memory for it.
    """
    try:
        assistant_planner.check_schema(body.tool_schema)
    except assistant_planner.SchemaError as error:
        raise HTTPException(400, str(error)) from error
    # The first check runs `llama-server --list-devices`, which can take seconds.
    status = await asyncio.to_thread(assistant_planner.planner_status, body.model_name)
    if not status["available"]:
        return ORJSONResponse({"detail": "assistant_planner_unavailable", "reason": status["reason"]}, status_code=503)
    question = assistant_planner.clean_text(body.question, assistant_planner.MAX_QUESTION_CHARS)
    if not question:
        raise HTTPException(400, "The question is empty")
    catalog = assistant_planner.clean_catalog(body.catalog.model_dump())
    messages = assistant_planner.build_messages(question, body.language, body.today, catalog, body.tool_schema)
    model = await model_cache.get(status["model"], ModelType.TEXTUAL, ModelTask.ASSISTANT_PLAN, ttl=settings.model_ttl)
    try:
        model = await load(model)
    except HTTPException as error:
        # repeated load failures still mean "no planner here now": the server answers with its rules
        if error.status_code == 500:
            return ORJSONResponse({"detail": "assistant_planner_unavailable", "reason": "load-failed"}, 503)
        raise
    _begin_request()
    try:
        for _attempt in range(2):
            raw = await run(model.predict, messages, body.tool_schema)
            plan = assistant_planner.validate_plan(str(raw), body.tool_schema, catalog)
            if plan is not None:
                return ORJSONResponse(plan)
            messages = [
                *messages,
                {"role": "assistant", "content": str(raw)[:2000]},
                {"role": "user", "content": assistant_planner.RETRY_PROMPT},
            ]
    finally:
        _end_request()
    log.debug("The assistant planner answered with an invalid plan twice")
    return ORJSONResponse({"detail": "invalid_plan"}, status_code=422)


# One generation at a time, Generate's or ObjectClear's: a second would share the card's memory with the first.
generative_edit_turn = asyncio.Lock()
# How long ObjectClear waits for its turn; then the server makes the ordinary Remove.
CARD_WAIT_SECONDS = 30.0


@app.post("/generative-edit")
async def generative_edit_endpoint(
    params: str = Form(),
    image: UploadFile = File(),
    mask: UploadFile | None = File(default=None),
    reference: UploadFile | None = File(default=None),
    referenceMask: UploadFile | None = File(default=None),  # noqa: N803 - the multipart field the server sends
) -> ORJSONResponse:
    """Generative Develop (FL-823): edit a photo with Qwen-Image-2.1 and answer `{png, width, height, seed, model}`.

    `params` is JSON (`generative_edit.GenerativeEditParams`): `mode` (instruct, extend, relight, sky, transfer),
    `prompt`, `seed`, `steps`, `maxEdge`, and per mode `extend` or `placement`. `mask` (greyscale, the photo's size,
    255 where it may change) limits instruct, relight and sky; transfer takes `reference` and its `referenceMask`.
    400 is a bad photo or request, 422 `generative_edit_unavailable` a host below the floor (no NVIDIA card with
    16 GB, no 32 GB of memory, no runtime), 503 a model that cannot be downloaded now.
    """
    try:
        parsed = generative_edit.GenerativeEditParams.model_validate_json(params)
    except ValidationError as error:
        raise HTTPException(400, f"Bad generative edit params: {error.errors(include_url=False)}") from error
    status = await asyncio.to_thread(generative_edit.generative_edit_status)
    if not status["available"]:
        return ORJSONResponse({"detail": "generative_edit_unavailable", "reason": status["reason"]}, status_code=422)

    uploads = {"image": image, "mask": mask, "reference": reference, "referenceMask": referenceMask}
    fields: dict[str, bytes | None] = {}
    for name, upload in uploads.items():
        fields[name] = (
            None if upload is None else await _read_bounded_upload(upload, MAX_GENERATIVE_EDIT_IMAGE_BYTES, name)
        )

    def check(name: str, data: bytes) -> None:
        try:
            # The header gives the size without decoding, so an oversized picture is refused before it fills memory.
            with PILImage.open(io.BytesIO(data)) as header:
                width, height = header.size
        except PILImage.DecompressionBombError as error:
            raise HTTPException(413, f"{name} exceeds maximum allowed pixel count") from error
        except Exception as error:
            raise HTTPException(400, f"{name} is not an image") from error
        if not (0 < width <= generative_edit.MAX_INPUT_EDGE and 0 < height <= generative_edit.MAX_INPUT_EDGE):
            raise HTTPException(400, f"{name} must be 1 to {generative_edit.MAX_INPUT_EDGE} pixels a side")
        if width * height > MAX_IMAGE_PIXELS:
            raise HTTPException(413, f"{name} exceeds maximum allowed pixel count")

    for name, data in fields.items():
        if data is not None:
            check(name, data)

    def inputs() -> list[Image | None]:
        return [None if data is None else decode_pil(data) for data in fields.values()]

    global last_called
    _begin_request()
    try:
        # Decoded and loaded only in turn: waiting requests hold bytes, not pictures, and never a second model.
        async with generative_edit_turn:
            last_called = time.time()
            try:
                photo, *extras = await run(inputs)
            except InferenceBusy:
                raise
            except PILImage.DecompressionBombError as error:
                raise HTTPException(413, "Image exceeds maximum allowed pixel count") from error
            except (UnidentifiedImageError, OSError, SyntaxError, ValueError) as error:
                raise HTTPException(400, "Invalid or corrupted image") from error
            key = (generative_edit.MODEL_NAME, ModelType.VISUAL, ModelTask.GENERATIVE_EDIT)
            await model_cache.drop(object_clear.MODEL_NAME)
            model = await load(await model_cache.get(*key, ttl=settings.model_ttl))
            generation = asyncio.ensure_future(run(model.predict, photo, parsed, *extras))
            try:
                result = await asyncio.shield(generation)
            except ValueError as error:
                raise HTTPException(400, str(error)) from error
            except asyncio.CancelledError:
                # The client went away, but the generation runs on in its thread: keep the turn until it stops,
                # so the next request never shares the card with it.
                with contextlib.suppress(Exception):
                    await generation
                raise
            # A generation can outlast the cache's idle time: touch the entry so the next request finds this model.
            await model_cache.get(*key, ttl=settings.model_ttl)
    finally:
        _end_request()
    return ORJSONResponse(result)


@app.post("/subject-matte")
async def subject_matte(
    entries: InferenceEntries = Depends(get_entries),
    frames: list[UploadFile] = File(),
) -> StreamingResponse:
    """Cut out the subject in a video (FL-639): SAM2.1 video follows one subject through a clip.

    The request names one entry, `{"subject-matte": {"visual": {"modelName": "frameleaf-florence2-sam2.1",
    "options": {"seedKind", "seedBox"?, "points"?, "matteWidth", "matteHeight"}}}}`, and sends the clip's
    frames in order as `frames` parts (JPEG or PNG, every one the same size). Problems found before any
    work starts are HTTP errors (400 bad frames, 422 bad options, 503 no model or runtime). Otherwise the
    answer is newline-delimited JSON: `progress` lines, a `frame` line per frame (its matte as a base64
    grayscale PNG), then `done` (or `error`). Closing the connection stops the work at the next frame.
    """
    without_deps, with_deps = entries
    if with_deps or len(without_deps) != 1 or without_deps[0]["task"] != ModelTask.SUBJECT_MATTE:
        raise HTTPException(400, "A cut-out request names exactly one subject-matte entry")
    if not 1 <= len(frames) <= SUBJECT_MATTE_MAX_FRAMES:
        raise HTTPException(400, f"A cut-out needs between 1 and {SUBJECT_MATTE_MAX_FRAMES} frames")
    entry = without_deps[0]
    options = dict(entry["options"])
    device = options.pop("device", None)
    # Every frame is checked from its header (size, equality with the first), so an oversized clip is
    # refused for the cost of one header read. Frames stay encoded and are decoded one at a time as the
    # model follows them, never MAX_FRAMES RGB buffers at once.
    encoded: list[bytes] = []
    size: tuple[int, int] | None = None
    try:
        for frame in frames:
            mark_called()
            if frame.size is not None and frame.size > SUBJECT_MATTE_MAX_FRAME_BYTES:
                raise ValueError(f"A cut-out frame is at most {SUBJECT_MATTE_MAX_FRAME_BYTES // (1024 * 1024)} MiB")
            data = await frame.read()
            size = await (run_started if encoded else run)(subject_matte_frame_size, data, size)
            encoded.append(data)
    except ValueError as error:
        raise HTTPException(400, str(error)[:512]) from error
    except InferenceBusy:
        raise
    except Exception as error:
        raise HTTPException(400, "A cut-out frame is not an image") from error
    if size is None or min(size) <= 0:
        raise HTTPException(400, "Every cut-out frame must be the same, non-empty size")
    images = EncodedFrames(encoded, size)
    mark_called()
    model = await model_cache.get(
        entry["name"], entry["type"], entry["task"], ttl=settings.model_ttl, **({"device": device} if device else {})
    )
    model = await load(model)
    assert isinstance(model, SubjectMatteModel)
    items = model.stream(images, **options)

    async def body() -> AsyncGenerator[bytes, None]:
        global last_called
        # Counted here, as for /music: the stream outlives the handler.
        _begin_request()
        try:
            last_called = time.time()
            # One cut-out runs at a time. Later ones wait here, on the event loop, rather than in pool
            # threads blocked on the model's lock, which could leave none for the running one.
            async with subject_matte_turn:
                while True:
                    last_called = time.time()
                    try:
                        item = await run_started(next, items, None)
                    except ValueError as error:
                        # The server reads at most 512 characters of a message (its stream schema).
                        yield _inference_stream_error(ModelTask.SUBJECT_MATTE, str(error)[:512])
                        return
                    except Exception as error:
                        log.error(f"Cut-out failed: {error}")
                        yield _inference_stream_error(ModelTask.SUBJECT_MATTE, "Cut-out failed")
                        return
                    if item is None:
                        break
                    yield orjson.dumps(item) + b"\n"
            yield orjson.dumps({"type": "done"}) + b"\n"
        finally:
            try:
                items.close()
            except ValueError:
                # Still running in the thread pool after a disconnect; it is never advanced again.
                pass
            _end_request()

    return StreamingResponse(body(), media_type="application/x-ndjson")


# The models that fill a graphics card, each with the one it cannot share the card with.
CARD_RIVALS = {
    clean_name(object_clear.MODEL_NAME): generative_edit.MODEL_NAME,
    clean_name(generative_edit.MODEL_NAME): object_clear.MODEL_NAME,
}


async def run_inference(
    payload: Image | str, entries: InferenceEntries, mask: Image | None = None
) -> InferenceResponse:
    outputs: dict[ModelIdentity, Any] = {}
    response: InferenceResponse = {}

    async def _run_inference(entry: InferenceEntry) -> None:
        model = await model_cache.get(
            entry["name"], entry["type"], entry["task"], ttl=settings.model_ttl, **entry["options"]
        )
        if isinstance(model, InferenceModel) and (reason := await _missing_runtime(model)) is not None:
            _refuse_missing_runtime(entry["name"], reason)
        inputs: list[Any] = [payload]
        if entry["task"] == ModelTask.INPAINT:
            if mask is None:
                raise HTTPException(400, "Inpainting needs a mask")
            inputs.append(mask)
        for dep in model.depends:
            dep_output = outputs.get(dep)
            if dep_output is None and dep == (ModelType.DETECTION, ModelTask.PET_RECOGNITION):
                dep_output = outputs.get((ModelType.DETECTION, ModelTask.ANIMAL_DETECT))
            if dep_output is None:
                message = f"Task {entry['task']} of type {entry['type']} depends on output of {dep}"
                raise HTTPException(400, message)
            inputs.append(dep_output)
        model = await load(model)
        # Share the model_cache-managed FaceLandmarker loaded via load_pool/download_lock so concurrent
        # /predict (eyeScores=true) and /face-eye-scores requests never race on the landmark cache directory
        # or hold duplicate sessions in memory.
        call_options = dict(entry["options"])
        if (
            entry["task"] == ModelTask.FACIAL_RECOGNITION
            and entry["type"] == ModelType.RECOGNITION
            and call_options.get("eyeScores")
        ):
            landmarker = await model_cache.get(
                LANDMARK_REPO,
                ModelType.DETECTION,
                ModelTask.FACIAL_RECOGNITION,
                ttl=settings.model_ttl,
                factory=FaceLandmarker,
            )
            assert isinstance(landmarker, FaceLandmarker)
            try:
                loaded_landmarker = await load(landmarker)
                assert isinstance(loaded_landmarker, FaceLandmarker)
                call_options["landmarker"] = loaded_landmarker
            except Exception as error:
                if is_out_of_memory(error):
                    raise
                log.warning(f"Eye scores skipped: the face landmark model isn't available ({error})")
                call_options["eyeScores"] = False
        if inference_metrics is None:
            output = await run(model.predict, *inputs, **call_options)
        else:
            # Only published, built-in identities reach labels. Private names share one bucket.
            name = model.model_name
            label = name if get_model_source(name) is not None and not is_custom_clip_model(name) else "other"
            providers = getattr(getattr(model, "session", None), "providers", [])
            provider = next((p for p in providers if p in SUPPORTED_PROVIDERS), model.model_format.value)
            prediction = inference_metrics.inference_duration.labels(
                task=str(entry["task"]), model=label, provider=provider
            )
            with prediction.time():
                output = await run(model.predict, *inputs, **call_options)
        outputs[model.identity] = output
        response[entry["task"]] = output

    capacity = asyncio.Semaphore(max(1, settings.request_threads))

    async def admitted(entry: InferenceEntry) -> None:
        async with capacity:
            other = CARD_RIVALS.get(clean_name(entry["name"]))
            await (_run_inference(entry) if other is None else on_the_card(entry, other))

    async def on_the_card(entry: InferenceEntry, other: str) -> None:
        """Run a model that fills the graphics card in its turn, with the other such model off the card."""
        model = await model_cache.get(
            entry["name"], entry["type"], entry["task"], ttl=settings.model_ttl, **entry["options"]
        )
        if (reason := await _missing_runtime(model)) is not None:
            _refuse_missing_runtime(entry["name"], reason)
        # A first download can take an hour: never while holding the turn.
        await run_load(fetch, model)
        del model  # held through the wait, it would stay on the card after Generate drops it
        try:
            await asyncio.wait_for(generative_edit_turn.acquire(), CARD_WAIT_SECONDS)
        except TimeoutError as error:
            raise InferenceBusy("ml_worker_busy") from error

        async def turn() -> None:
            try:
                # ponytail: always unloaded, even on a card that could hold both; compare free memory if reloads hurt
                await model_cache.drop(other)
                await _run_inference(entry)
            finally:
                generative_edit_turn.release()

        # Shielded: if the client goes away, the model runs on in its thread, and keeps the turn until it stops.
        await asyncio.shield(asyncio.ensure_future(turn()))

    without_deps, with_deps = entries
    await asyncio.gather(*[admitted(entry) for entry in without_deps])
    if with_deps:
        await asyncio.gather(*[admitted(entry) for entry in with_deps])
    if isinstance(payload, Image):
        response["imageHeight"], response["imageWidth"] = payload.height, payload.width

    return response


async def run(func: Callable[..., T], *args: Any, **kwargs: Any) -> T:
    if thread_pool is None:
        return func(*args, **kwargs)
    partial_func = partial(func, *args, **kwargs)
    return await asyncio.get_running_loop().run_in_executor(thread_pool, partial_func)


def started_pool() -> Executor | None:
    return None if thread_pool is None else thread_pool.started


async def run_started(func: Callable[..., T], *args: Any) -> T:
    """The next step of an admitted stream: on a full worker it waits for a slot (see `InferenceExecutor.started`)."""
    pool = started_pool()
    if pool is None:
        return func(*args)
    return await asyncio.get_running_loop().run_in_executor(pool, partial(func, *args))


async def run_load(func: Callable[..., T], *args: Any) -> T:
    pool = load_pool if load_pool is not None else thread_pool
    if pool is None:
        return func(*args)
    return await asyncio.get_running_loop().run_in_executor(pool, partial(func, *args))


def is_downloading(cache_dir: Path) -> bool:
    with downloading_lock:
        return cache_dir in downloading


def download_alone(model: InferenceModel, download: Callable[[], None]) -> None:
    with download_lock:
        if model.loaded:
            return
        with downloading_lock:
            downloading.add(model.cache_dir)
        try:
            download()
        finally:
            with downloading_lock:
                downloading.discard(model.cache_dir)


def unavailable(model: InferenceModel, error: ModelUnavailableError) -> HTTPException:
    """A 503 for a model this worker cannot get; a failed download is not tried again for 30 seconds."""
    if isinstance(error, ModelDownloadError):
        model.load_retry_at = time.monotonic() + 30.0
    return HTTPException(503, str(error))


def is_passing(error: BaseException) -> bool:
    """A load failure of the network or the machine (out of memory or file handles, an unreadable disk), not of the
    model's files: those stay as they are."""
    if isinstance(error, (FileNotFoundError, FileExistsError, IsADirectoryError, NotADirectoryError)):
        return False
    return isinstance(error, OSError) and (
        error.errno is not None or isinstance(error, (HfHubHTTPError, ConnectionError, TimeoutError))
    )


def is_out_of_memory(error: BaseException) -> bool:
    # torch, OpenVINO and ONNX Runtime each have an error type of their own for it; walk wrapped causes too
    # (e.g. load() wrapping OSError(ENOMEM) inside HTTPException(503)).
    seen: set[int] = set()
    current: BaseException | None = error
    while current is not None and id(current) not in seen:
        seen.add(id(current))
        if (
            isinstance(current, MemoryError)
            or (isinstance(current, OSError) and current.errno == errno.ENOMEM)
            or bool(OUT_OF_MEMORY.search(str(current)))
        ):
            return True
        current = current.__cause__ or current.__context__
    return False


def can_complete(model: InferenceModel) -> bool:
    """Whether a model whose files would not load should have missing ones downloaded, once in a while."""
    completed_at = getattr(model, "completed_at", None)
    return (
        settings.model_downloads
        and model.downloadable
        and (completed_at is None or time.monotonic() - completed_at >= COMPLETE_INTERVAL)
    )


def complete(model: InferenceModel) -> None:
    """Download what is missing from a model's folder, keeping what is there (an older release's interrupted one)."""
    model.completed_at = time.monotonic()
    try:
        download_alone(model, model.download_missing)
    except ModelUnavailableError as error:
        model.completed_at = None
        raise unavailable(model, error) from error


def fetch(model: InferenceModel) -> None:
    """Download a model (a no-op once cached) before the global load lock is taken.

    Only one download runs at a time, but loads of cached models never wait for it. A missing model or a
    failed download is reported as the load would report it; a cache folder that cannot be one (a file in
    its place) is left to the locked load, whose own repair and cooldown apply. Staged models (downloads
    off) are verified under the lock, which no download ever holds for long.
    """
    try:
        if model.loaded:
            return
        # `cached` is read before `downloading`: a download registers its directory before it writes
        # a byte, so a partial cache seen here is still found registered afterwards.
        if (
            settings.model_downloads
            and model.partial is not True
            and model.cached
            and not is_downloading(model.cache_dir)
        ):
            return
        download_alone(model, model.download)
    except ModelUnavailableError as error:
        raise unavailable(model, error) from error
    except (OSError, InvalidProtobuf, BadZipFile, NoSuchFile) as error:
        if not settings.model_downloads:
            model.load_retry_at = time.monotonic() + 30.0
            raise HTTPException(503, "Staged model failed to load; repair it with the model-staging command") from error
        log.warning(f"Failed to download model '{model.model_name}'; the load retries it.", exc_info=error)


async def load(model: InferenceModel) -> InferenceModel:
    if model.loaded:
        return model

    def _load(model: InferenceModel) -> InferenceModel:
        if model.loaded:
            return model
        retry_at = getattr(model, "load_retry_at", None)
        if retry_at is not None and time.monotonic() < retry_at:
            raise HTTPException(503, f"Model '{model.model_name}' is cooling down after a load failure")
        fetch(model)
        try:
            return locked_load(model)
        except (HTTPException, ModelUnavailableError, ImportError):
            raise
        except Exception as error:
            if is_passing(error) or is_out_of_memory(error) or not can_complete(model):
                raise
            # An incomplete folder fails in as many ways as there are libraries, so any failure is taken for one
            # once. Outside the global lock: other models keep loading meanwhile.
            log.warning(
                f"Failed to load model '{model.model_name}'; downloading any missing files before trying again.",
                exc_info=error,
            )
            try:
                complete(model)
            except HTTPException:
                raise error
        model.load_attempts = 0
        return locked_load(model)

    def locked_load(model: InferenceModel) -> InferenceModel:
        with lock:
            if model.loaded:
                return model
            retry_at = getattr(model, "load_retry_at", None)
            if retry_at is not None:
                if time.monotonic() < retry_at:
                    raise HTTPException(503, f"Model '{model.model_name}' is cooling down after a load failure")
                model.load_attempts = 0
                model.load_retry_at = None

            def attempt() -> InferenceModel:
                if model.load_attempts > 1:
                    model.load_retry_at = time.monotonic() + 30.0
                    raise HTTPException(500, f"Failed to load model '{model.model_name}'")
                model.load()
                return model

            try:
                try:
                    return attempt()
                except (OSError, InvalidProtobuf, BadZipFile, NoSuchFile) as error:
                    if not settings.model_downloads:
                        model.load_retry_at = time.monotonic() + 30.0
                        raise HTTPException(
                            503, "Staged model failed to load; repair it with the model-staging command"
                        ) from error
                    if is_passing(error):
                        model.load_retry_at = time.monotonic() + 30.0
                        log.warning(f"Failed to load model '{model.model_name}' for now.", exc_info=error)
                        raise HTTPException(503, f"Model '{model.model_name}' could not be loaded for now") from error
                    if not model.downloadable or not isinstance(
                        error, (InvalidProtobuf, BadZipFile, FileExistsError, NotADirectoryError)
                    ):
                        # A missing file is downloaded (`complete`); the files that are there stay.
                        raise
                    log.warning(
                        f"Failed to load {model.model_type.replace('_', ' ')} model '{model.model_name}'. "
                        "Clearing cache."
                    )
                    model.clear_cache()
                    return attempt()
            except ModelUnavailableError as error:
                # A missing model is a configuration problem; clearing the cache cannot fix it.
                raise unavailable(model, error) from error
            except (OSError, InvalidProtobuf, BadZipFile, NoSuchFile):
                # Cache hits extend TTL, so failed instances need a bounded recovery window of their own.
                if not can_complete(model):
                    model.load_retry_at = time.monotonic() + 30.0
                raise

    return await run_load(_load, model)


async def idle_shutdown_task() -> None:
    while True:
        if (
            last_called is not None
            and not active_requests
            and not lock.locked()
            and not download_lock.locked()
            and not (thread_pool is not None and thread_pool.busy)
            and not (load_pool is not None and load_pool.busy)
            and time.time() - last_called > settings.model_ttl
        ):
            log.info("Shutting down due to inactivity.")
            os.kill(os.getpid(), signal.SIGINT)
            break
        await asyncio.sleep(settings.model_ttl_poll_s)
