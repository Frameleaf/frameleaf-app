"""Runtime configuration, model source resolution, and logging setup for Frameleaf ML."""

from __future__ import annotations

import concurrent.futures
import logging
import math
import os
from pathlib import Path
from typing import Literal
from urllib.parse import urlsplit

from pydantic import BaseModel, Field, SecretStr
from pydantic_settings import BaseSettings, SettingsConfigDict
from rich.console import Console
from rich.logging import RichHandler

from .schemas import ModelPrecision

HUGGING_FACE_HOST = "huggingface.co"
DEFAULT_MODEL_SOURCE_URL = "https://huggingface.co"

_BYTES_PER_GIB = 1024**3
_DEFAULT_FALLBACK_CPUS = 4
_DEFAULT_MAX_CACHE_ENTRIES = 32
_LOW_RAM_CACHE_ENTRIES = 3
_MID_RAM_CACHE_ENTRIES = 4
_ARENA_DISABLE_THRESHOLD_GIB = 4
_LOW_RAM_THRESHOLD_GIB = 6
_MID_RAM_THRESHOLD_GIB = 10

_SANITIZE_MODEL_NAME = str.maketrans({":": "_", "\\": "_", "/": "_", ".": None})
_TRACEBACK_EXCLUDED_MODULES = ("uvicorn", "starlette", "fastapi")
_LAZY_WORKER_EXPORTS = frozenset({"CustomUvicornServer", "CustomUvicornWorker"})


class ClipSettings(BaseModel):
    textual: str | None = None
    visual: str | None = None


class FacialRecognitionSettings(BaseModel):
    recognition: str | None = None
    detection: str | None = None


class OcrSettings(BaseModel):
    recognition: str | None = None
    detection: str | None = None


class ImageDescriptionSettings(BaseModel):
    """Preload configuration for the visual image-description VLM."""

    visual: str | None = None


class ImageDescriptionRuntimeSettings(BaseModel):
    """Runtime tunables for VLM image description and tagging."""

    openvino_max_image_edge: int = 512
    torch_max_image_edge: int = 512
    trusted_custom_models: list[str] = Field(default_factory=list)


class NsfwDetectionRuntimeSettings(BaseModel):
    """Runtime tunables for NSFW classification."""

    trusted_custom_models: list[str] = Field(default_factory=list)


class PreloadModelData(BaseModel):
    clip: ClipSettings = Field(default_factory=ClipSettings)
    facial_recognition: FacialRecognitionSettings = Field(default_factory=FacialRecognitionSettings)
    ocr: OcrSettings = Field(default_factory=OcrSettings)
    image_description: ImageDescriptionSettings = Field(default_factory=ImageDescriptionSettings)


class MaxBatchSize(BaseModel):
    facial_recognition: int | None = None
    ocr: int | None = None


def _memory_limit_bytes() -> int | None:
    from .container_resources import container_resources

    memory_info = container_resources()["memoryBytes"]
    if memory_info["status"] != "limited" or memory_info["value"] is None:
        return None
    return int(memory_info["value"])


def default_worker_timeout() -> int:
    """Use a longer worker timeout on ROCm to accommodate first-run MIGraphX graph compilation."""
    return 900 if os.environ.get("DEVICE") == "rocm" else 300


def default_request_threads() -> int:
    """Compute default request concurrency from CPU affinity bounded by any container CPU quota."""
    sched_getaffinity = getattr(os, "sched_getaffinity", None)
    try:
        available = (
            len(sched_getaffinity(0))
            if sched_getaffinity is not None
            else (os.cpu_count() or _DEFAULT_FALLBACK_CPUS)
        )
    except OSError:
        available = os.cpu_count() or _DEFAULT_FALLBACK_CPUS

    from .container_resources import container_resources

    cpu_quota = container_resources()["cpuCores"]
    if cpu_quota["status"] == "limited" and cpu_quota["value"] is not None:
        available = min(available, max(1, math.ceil(cpu_quota["value"])))
    return max(1, available)


def default_model_cache_max_entries() -> int:
    """Select an LRU resident-model cap tailored to the container's cgroup memory ceiling."""
    limit = _memory_limit_bytes()
    if limit is None:
        return _DEFAULT_MAX_CACHE_ENTRIES
    if limit <= _LOW_RAM_THRESHOLD_GIB * _BYTES_PER_GIB:
        # A single face request uses detector, recognizer, and eye landmarker together.
        return _LOW_RAM_CACHE_ENTRIES
    if limit <= _MID_RAM_THRESHOLD_GIB * _BYTES_PER_GIB:
        return _MID_RAM_CACHE_ENTRIES
    return _DEFAULT_MAX_CACHE_ENTRIES


def default_model_arena() -> bool:
    """Disable ONNX Runtime's CPU memory arena in <= 4 GiB containers to return transient buffers."""
    limit = _memory_limit_bytes()
    return not (limit is not None and limit <= _ARENA_DISABLE_THRESHOLD_GIB * _BYTES_PER_GIB)


def _default_cache_folder() -> Path:
    return (Path.home() / ".cache" / "frameleaf_ml").resolve()


class Settings(BaseSettings):
    model_config = SettingsConfigDict(
        env_prefix="MACHINE_LEARNING_",
        case_sensitive=False,
        env_nested_delimiter="__",
        protected_namespaces=("settings_",),
    )

    cache_folder: Path = Field(default_factory=_default_cache_folder)
    model_downloads: bool = True
    model_source_url: str | None = None
    model_source_token: SecretStr | None = None
    hugging_face_token: SecretStr | None = None
    model_ttl: int = 300
    model_ttl_poll_s: int = 10
    workers: int = 1
    worker_timeout: int = Field(default_factory=default_worker_timeout)
    http_keepalive_timeout_s: int = 2
    test_full: bool = False
    request_threads: int = Field(default_factory=default_request_threads)
    model_inter_op_threads: int = 0
    model_intra_op_threads: int = 0
    model_arena: bool = Field(default_factory=default_model_arena)
    preload: PreloadModelData | None = None
    max_batch_size: MaxBatchSize | None = None
    image_description: ImageDescriptionRuntimeSettings = Field(default_factory=ImageDescriptionRuntimeSettings)
    nsfw_detection: NsfwDetectionRuntimeSettings = Field(default_factory=NsfwDetectionRuntimeSettings)
    model_cache_max_entries: int = Field(default_factory=default_model_cache_max_entries, ge=1)
    semantic_mask_device: Literal["cpu", "cuda", "auto"] = "cpu"
    transcription_model: str | None = None
    transcription_max_memory_mb: int = Field(default=1536, gt=0)
    openvino_precision: ModelPrecision = ModelPrecision.FP32
    openvino_device: str = "AUTO"
    rocm_precision: ModelPrecision = ModelPrecision.FP32

    @property
    def device_id(self) -> str:
        return os.environ.get("MACHINE_LEARNING_DEVICE_ID", "0")


class NonPrefixedSettings(BaseSettings):
    model_config = SettingsConfigDict(case_sensitive=False)

    frameleaf_host: str = "[::]"
    frameleaf_port: int = 3003
    frameleaf_log_level: str = "info"
    no_color: bool = False


def model_source() -> tuple[str, str]:
    """Return `(endpoint_url, source_setting_name)` for Frameleaf model downloads.

    Resolution order: `MACHINE_LEARNING_MODEL_SOURCE_URL`, then `HF_ENDPOINT`, then Hugging Face.
    """
    configured = (settings.model_source_url or "").strip()
    if configured:
        return configured.rstrip("/"), "MACHINE_LEARNING_MODEL_SOURCE_URL"
    hf_endpoint = os.environ.get("HF_ENDPOINT", "").strip()
    if hf_endpoint:
        return hf_endpoint.rstrip("/"), "HF_ENDPOINT"
    return DEFAULT_MODEL_SOURCE_URL, "default"


def model_source_url() -> str:
    return model_source()[0]


def model_repository_url() -> str:
    """Return the active repository host URL, defaulting to public Hugging Face."""
    endpoint, origin = model_source()
    return DEFAULT_MODEL_SOURCE_URL if origin == "default" else endpoint


def _same_https_origin(left_url: str, right_url: str) -> bool:
    left = urlsplit(left_url)
    right = urlsplit(right_url)
    return (
        left.scheme == "https"
        and right.scheme == "https"
        and left.hostname == right.hostname
        and (left.port or 443) == (right.port or 443)
    )


def model_source_token(endpoint: str | None = None) -> str | bool:
    """Return the credential token bound to `endpoint`, or `False` to suppress ambient auth."""
    source_url, origin = model_source()
    target_url = endpoint or source_url

    if origin != "default" and _same_https_origin(source_url, target_url):
        secret = settings.model_source_token.get_secret_value() if settings.model_source_token is not None else ""
        if secret:
            return secret

    if _same_https_origin(DEFAULT_MODEL_SOURCE_URL, target_url):
        hf_secret = settings.hugging_face_token.get_secret_value() if settings.hugging_face_token is not None else ""
        if hf_secret:
            return hf_secret

    return False


def clean_name(model_name: str) -> str:
    """Convert a model identifier into a filesystem-safe cache directory component."""
    return model_name.rsplit("/", maxsplit=1)[-1].translate(_SANITIZE_MODEL_NAME)


LOG_LEVELS: dict[str, int] = {
    "critical": logging.ERROR,
    "error": logging.ERROR,
    "warning": logging.WARNING,
    "warn": logging.WARNING,
    "info": logging.INFO,
    "log": logging.INFO,
    "debug": logging.DEBUG,
    "verbose": logging.DEBUG,
}

settings = Settings()
non_prefixed_settings = NonPrefixedSettings()

LOG_LEVEL = LOG_LEVELS.get(non_prefixed_settings.frameleaf_log_level.lower(), logging.INFO)


class CustomRichHandler(RichHandler):
    """Rich logging handler that hides web-framework internals from tracebacks."""

    def __init__(self) -> None:
        self.excluded = list(_TRACEBACK_EXCLUDED_MODULES)
        console = Console(color_system="standard", no_color=non_prefixed_settings.no_color)
        super().__init__(
            show_path=False,
            omit_repeated_times=False,
            console=console,
            rich_tracebacks=True,
            tracebacks_suppress=[*self.excluded, concurrent.futures],
            tracebacks_show_locals=LOG_LEVEL == logging.DEBUG,
        )

    def emit(self, record: logging.LogRecord) -> None:
        if record.exc_info is not None:
            tb = record.exc_info[2]
            while tb is not None:
                filename = tb.tb_frame.f_code.co_filename
                if any(module in filename for module in self.excluded):
                    tb.tb_frame.f_locals["_rich_traceback_omit"] = True
                tb = tb.tb_next
        super().emit(record)


log = logging.getLogger("ml.log")
log.setLevel(LOG_LEVEL)


def __getattr__(name: str) -> type:
    """Lazily expose Unix Gunicorn worker classes so native/Windows callers avoid Unix imports."""
    if name in _LAZY_WORKER_EXPORTS:
        from . import gunicorn_worker

        worker_cls: type = getattr(gunicorn_worker, name)
        return worker_cls
    raise AttributeError(f"module {__name__!r} has no attribute {name!r}")
