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

from .env_aliases import apply_env_aliases
from .schemas import ModelPrecision

# FL-294: deprecated IMMICH_* names are copied to their FRAMELEAF_* names before any setting is read;
# a pair set to two different values stops the service here. __main__ logs the names in use once.
DEPRECATED_ENV = apply_env_aliases(os.environ)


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
    # Single visual VLM model for the image-description-tagging task.
    # When set, the model is downloaded and warmed into VRAM at container
    # boot — important for remote GPU workers with cold starts, where the model
    # download + load takes longer than the edge proxy's 30 s timeout.
    visual: str | None = None


class ImageDescriptionRuntimeSettings(BaseModel):
    # Pydantic-settings group for runtime tunables on the image-description path.
    # Cached module-level (read once on settings construction) so the value is
    # not re-parsed on every request — see ml.md Medium "Per-request env-var read
    # in OpenVINO image resize".
    openvino_max_image_edge: int = 512
    # Cap PyTorch VLM (e.g. Qwen2.5-VL) input edge to match OpenVINO so high-res photos
    # cannot explode vision-token RAM/VRAM quadratically.
    torch_max_image_edge: int = 512
    # Worker-admin consent only: API model selection must not authorize executable repository code.
    # Also the only way to download a repository outside the curated owners (models/hub_trust.py).
    trusted_custom_models: list[str] = []


class NsfwDetectionRuntimeSettings(BaseModel):
    # Hub repositories (owner/name) the worker may download for NSFW detection beyond the curated
    # owners; a request alone never makes the worker fetch an arbitrary repository into its cache.
    trusted_custom_models: list[str] = []


class PreloadModelData(BaseModel):
    clip: ClipSettings = ClipSettings()
    facial_recognition: FacialRecognitionSettings = FacialRecognitionSettings()
    ocr: OcrSettings = OcrSettings()
    image_description: ImageDescriptionSettings = ImageDescriptionSettings()


class MaxBatchSize(BaseModel):
    facial_recognition: int | None = None
    ocr: int | None = None


HUGGING_FACE_HOST = "huggingface.co"
# The frameleaf/<model> repositories live in the Frameleaf organisation on Hugging Face.
DEFAULT_MODEL_SOURCE_URL = "https://huggingface.co"


def default_worker_timeout() -> int:
    return 900 if os.environ.get("DEVICE") == "rocm" else 300


def default_request_threads() -> int:
    """One request thread per processor this worker may use: its CPU affinity, and no more than a
    container's CPU quota (rounded up). The host's processor count overstates a limited container,
    and each CPU inference also runs its own runtime threads, so the extra threads only contend."""
    affinity = getattr(os, "sched_getaffinity", None)  # Linux only
    try:
        usable = len(affinity(0)) if affinity is not None else os.cpu_count() or 4
    except OSError:
        usable = os.cpu_count() or 4
    from .container_resources import container_resources

    quota = container_resources()["cpuCores"]
    if quota["status"] == "limited" and quota["value"] is not None:
        usable = min(usable, max(1, math.ceil(quota["value"])))
    return max(1, usable)


_GIB = 1024**3


def default_model_cache_max_entries() -> int:
    """Cap simultaneously resident models based on visible container cgroup memory limits so
    low-RAM NAS/container deployments evict idle models instead of stacking CLIP, Face, OCR and VLM
    in RAM at once. Unrestricted or non-Linux hosts keep the default of 32."""
    from .container_resources import container_resources

    memory = container_resources()["memoryBytes"]
    if memory["status"] != "limited" or memory["value"] is None:
        return 32
    limit = int(memory["value"])
    if limit <= 6 * _GIB:
        # One face request uses three models in a fixed order (detector, recogniser, eye landmarker).
        # Fewer places than that reload every model for every photo and save no memory, as the
        # running request still holds all three.
        return 3
    if limit <= 10 * _GIB:
        return 4
    return 32


def default_model_arena() -> bool:
    """Disable ONNX Runtime's CPU memory arena in <= 4 GiB containers so temporary inference
    buffers are returned to the OS instead of staying retained per loaded model."""
    from .container_resources import container_resources

    memory = container_resources()["memoryBytes"]
    if memory["status"] == "limited" and memory["value"] is not None and int(memory["value"]) <= 4 * _GIB:
        return False
    return True


class Settings(BaseSettings):
    model_config = SettingsConfigDict(
        env_prefix="MACHINE_LEARNING_",
        case_sensitive=False,
        env_nested_delimiter="__",
        protected_namespaces=("settings_",),
    )

    cache_folder: Path = (Path.home() / ".cache" / "frameleaf_ml").resolve()
    # Online standalone/remote workers keep their existing download workflow.
    model_downloads: bool = True
    # Hub-compatible host serving the frameleaf/<model> repositories. Unset means
    # HF_ENDPOINT if that is set, otherwise Hugging Face (see model_source()).
    model_source_url: str | None = None
    # Token for a custom model source that needs authentication. Never logged.
    model_source_token: SecretStr | None = None
    # Optional Hugging Face access token: faster, less rate-limited downloads. Sent only to
    # https://huggingface.co, and only when set here; HF_TOKEN and saved logins are never inherited.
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
    ann: bool = True
    ann_fp16_turbo: bool = False
    ann_tuning_level: int = 2
    rknn: bool = True
    rknn_threads: int = 1
    preload: PreloadModelData | None = None
    max_batch_size: MaxBatchSize | None = None
    image_description: ImageDescriptionRuntimeSettings = ImageDescriptionRuntimeSettings()
    nsfw_detection: NsfwDetectionRuntimeSettings = NsfwDetectionRuntimeSettings()
    # Resident model instances in memory before the least recently used one is dropped.
    model_cache_max_entries: int = Field(default_factory=default_model_cache_max_entries, ge=1)
    # Opt in after qualifying the local CUDA runtime; auto retains a CPU-only host fallback.
    semantic_mask_device: Literal["cpu", "cuda", "auto"] = "cpu"
    # Studio captions: the Whisper model `frameleaf-transcribe` stands for. Unset picks
    # whisper-large-v3-turbo on a CUDA GPU and whisper-small otherwise (models/constants.py).
    transcription_model: str | None = None
    # PCM plus normalized samples; one four-hour clip needs 1,382,400,000 bytes, excluding model/runtime memory.
    transcription_max_memory_mb: int = Field(default=1536, gt=0)
    openvino_precision: ModelPrecision = ModelPrecision.FP32
    # FL-984 (MACHINE_LEARNING_OPENVINO_DEVICE): AUTO (an Intel NPU when present, else a GPU, else the processor),
    # NPU, GPU or CPU.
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
    """The model source URL and the setting it came from.

    Precedence: MACHINE_LEARNING_MODEL_SOURCE_URL, then HF_ENDPOINT (an admin who
    already chose a Hub mirror keeps it), then Hugging Face.
    """
    if settings.model_source_url and settings.model_source_url.strip():
        return settings.model_source_url.strip().rstrip("/"), "MACHINE_LEARNING_MODEL_SOURCE_URL"
    hf_endpoint = os.environ.get("HF_ENDPOINT", "").strip()
    if hf_endpoint:
        return hf_endpoint.rstrip("/"), "HF_ENDPOINT"
    return DEFAULT_MODEL_SOURCE_URL, "default"


def model_source_url() -> str:
    return model_source()[0]


def model_repository_url() -> str:
    """Repository models retain their public Hub default and explicit source overrides."""
    endpoint, setting = model_source()
    return "https://huggingface.co" if setting == "default" else endpoint


def model_source_token(endpoint: str | None = None) -> str | bool:
    """The token argument for downloads from the model source.

    Public downloads never inherit HF_TOKEN or a saved login. An intentional
    private source requires an explicit token, bound to its exact HTTPS origin.
    """
    url, setting = model_source()
    source = urlsplit(url)
    destination = urlsplit(endpoint or url)
    if (
        # The custom-source token belongs to a source an admin chose, never to the default.
        setting != "default"
        and source.scheme == destination.scheme == "https"
        and source.hostname == destination.hostname
        and (source.port or 443) == (destination.port or 443)
        and settings.model_source_token is not None
        and settings.model_source_token.get_secret_value()
    ):
        return settings.model_source_token.get_secret_value()
    if (
        destination.scheme == "https"
        and destination.hostname == HUGGING_FACE_HOST
        and (destination.port or 443) == 443
        and settings.hugging_face_token is not None
        and settings.hugging_face_token.get_secret_value()
    ):
        return settings.hugging_face_token.get_secret_value()
    return False


_clean_name = str.maketrans(":\\/", "___", ".")


def clean_name(model_name: str) -> str:
    return model_name.split("/")[-1].translate(_clean_name)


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
    def __init__(self) -> None:
        console = Console(color_system="standard", no_color=non_prefixed_settings.no_color)
        self.excluded = ["uvicorn", "starlette", "fastapi"]
        super().__init__(
            show_path=False,
            omit_repeated_times=False,
            console=console,
            rich_tracebacks=True,
            tracebacks_suppress=[*self.excluded, concurrent.futures],
            tracebacks_show_locals=LOG_LEVEL == logging.DEBUG,
        )

    # hack to exclude certain modules from rich tracebacks
    def emit(self, record: logging.LogRecord) -> None:
        if record.exc_info is not None:
            tb = record.exc_info[2]
            while tb is not None:
                if any(excluded in tb.tb_frame.f_code.co_filename for excluded in self.excluded):
                    tb.tb_frame.f_locals["_rich_traceback_omit"] = True
                tb = tb.tb_next

        return super().emit(record)


log = logging.getLogger("ml.log")
log.setLevel(LOG_LEVEL)


def __getattr__(name: str) -> type:
    # Gunicorn resolves its configured worker by this legacy module path.
    if name in {"CustomUvicornServer", "CustomUvicornWorker"}:
        from . import gunicorn_worker

        return (
            gunicorn_worker.CustomUvicornServer
            if name == "CustomUvicornServer"
            else gunicorn_worker.CustomUvicornWorker
        )
    raise AttributeError(name)
