"""Abstract inference model lifecycle: staging, Hub acquisition, thread-safe loading, and sessions."""

from __future__ import annotations

import time
from abc import ABC, abstractmethod
from collections.abc import Iterator
from pathlib import Path
from shutil import rmtree
from threading import Lock
from typing import Any, ClassVar

from huggingface_hub import snapshot_download
from huggingface_hub.errors import (
    HfHubHTTPError,
    RemoteEntryNotFoundError,
    RepositoryNotFoundError,
    RevisionNotFoundError,
)

from frameleaf_ml.config import clean_name, log, model_source_token, model_source_url, settings
from frameleaf_ml.schemas import ModelFormat, ModelIdentity, ModelSession, ModelTask, ModelType
from frameleaf_ml.sessions.ort import OrtSession

MODEL_SOURCE_ORG = "frameleaf"
_UNAVAILABLE_HTTP_STATUSES = frozenset({401, 403, 404, 410})
_AUTH_REFUSED_STATUSES = frozenset({401, 403})
_DOWNLOAD_COOLDOWN_SECONDS = 30.0
_LEGACY_EXPORT_IGNORES = ["*.armnn", "*.rknn"]
_SELF_VERIFIED_TASKS = frozenset({ModelTask.SEMANTIC_MASK, ModelTask.SUBJECT_MATTE})


class ModelUnavailableError(RuntimeError):
    """Raised when the configured model source does not serve the requested artifact."""


class ModelDownloadError(ModelUnavailableError):
    """Raised on transient download failures; partial files remain on disk for resume."""


class ModelRuntimeUnavailable(ImportError):
    """Raised immediately when an optional runtime dependency is absent from this environment."""


def _cause_chain(error: BaseException) -> Iterator[BaseException]:
    current: BaseException | None = error
    while current is not None:
        yield current
        current = current.__cause__


def _is_missing_model(error: BaseException) -> bool:
    for cause in _cause_chain(error):
        if isinstance(cause, (RepositoryNotFoundError, RevisionNotFoundError, RemoteEntryNotFoundError)):
            return True
        if isinstance(cause, HfHubHTTPError) and cause.response.status_code in _UNAVAILABLE_HTTP_STATUSES:
            return True
    return False


def _refused_credentials(error: BaseException) -> bool:
    return any(
        isinstance(cause, HfHubHTTPError) and cause.response.status_code in _AUTH_REFUSED_STATUSES
        for cause in _cause_chain(error)
    )


class InferenceModel(ABC):
    """Base contract for cached Frameleaf ML models."""

    depends: ClassVar[list[ModelIdentity]]
    identity: ClassVar[ModelIdentity]
    downloadable: ClassVar[bool] = True
    threads: ClassVar[int] = 2
    static_input_hw: ClassVar[int | None] = None

    def __init__(
        self,
        model_name: str,
        cache_dir: Path | str | None = None,
        model_format: ModelFormat | None = None,
        session: ModelSession | None = None,
        **model_kwargs: Any,
    ) -> None:
        self._load_lock = Lock()
        self.loaded = session is not None
        self.load_attempts = 0
        self.load_retry_at: float | None = None
        self.completed_at: float | None = None
        self.model_name = clean_name(model_name)
        self.cache_dir = Path(cache_dir) if cache_dir is not None else self._cache_dir_default
        self.model_format = model_format if model_format is not None else self._model_format_default
        if session is not None:
            self.session = session

    def download(self) -> None:
        if not settings.model_downloads:
            from frameleaf_ml.staging import verify_staged

            if self.model_task not in _SELF_VERIFIED_TASKS:
                verify_staged(self.cache_dir)
            if not self.cached:
                raise ModelUnavailableError("Model is not staged; stop inference and run the model-staging command")
            return

        if self.partial or not self.cached:
            label = self.model_type.replace("-", " ")
            log.info(f"Downloading {label} model '{self.model_name}' to {self.model_path}. This may take a while.")
            self.download_missing(mark=True)

    def download_missing(self, *, mark: bool = False) -> None:
        """Fetch missing files into `cache_dir` without discarding completed files."""
        try:
            if mark:
                self._partial_mark.parent.mkdir(parents=True, exist_ok=True)
                self._partial_mark.touch()
            self._download()
        except (ModelUnavailableError, ImportError, FileExistsError, NotADirectoryError):
            raise
        except Exception as error:
            message = f"Model '{self.model_name}' could not be downloaded for now: {error}"
            log.warning(message, exc_info=error)
            self.load_retry_at = time.monotonic() + _DOWNLOAD_COOLDOWN_SECONDS
            raise ModelDownloadError(message) from error
        self._partial_mark.unlink(missing_ok=True)

    @property
    def partial(self) -> bool:
        return self._partial_mark.exists()

    @property
    def _partial_mark(self) -> Path:
        return self.cache_dir.with_name(f".{self.cache_dir.name}.{self.model_type.value}.partial")

    def load(self, *, allow_download: bool = True) -> None:
        with self._load_lock:
            if self.loaded:
                return
            if allow_download and self.load_retry_at is not None and time.monotonic() < self.load_retry_at:
                raise ModelDownloadError(f"Model '{self.model_name}' is cooling down after a failed download")
            self.load_attempts += 1

            if allow_download:
                self.download()
            elif not self.cached:
                raise ModelUnavailableError("Verified model cache is unavailable")

            prefix = f"Attempt #{self.load_attempts} to load" if self.load_attempts > 1 else "Loading"
            log.info(f"{prefix} {self.model_type.replace('-', ' ')} model '{self.model_name}' to memory")
            self.session = self._load()
            self.loaded = True

    def unload(self) -> None:
        with self._load_lock:
            if self.loaded:
                del self.session
                self.loaded = False
                self.load_attempts = 0
                self.load_retry_at = None

    def missing_runtime(self) -> str | None:
        return None

    def predict(self, *inputs: Any, **model_kwargs: Any) -> Any:
        self.load()
        if model_kwargs:
            self.configure(**model_kwargs)
        return self._predict(*inputs, **model_kwargs)

    @abstractmethod
    def _predict(self, *inputs: Any, **model_kwargs: Any) -> Any: ...

    def configure(self, **kwargs: Any) -> None:
        pass

    def _download(self) -> None:
        self._download_from_source(clean_name(self.model_name), ignore_patterns=_LEGACY_EXPORT_IGNORES)

    def _download_from_source(self, repo: str, **snapshot_kwargs: Any) -> None:
        """Download `MODEL_SOURCE_ORG/<repo>` from the configured Hub-compatible model source."""
        repo_id = f"{MODEL_SOURCE_ORG}/{repo}"
        endpoint = model_source_url()
        token = model_source_token()
        try:
            snapshot_download(
                repo_id,
                cache_dir=self.cache_dir,
                local_dir=self.cache_dir,
                endpoint=endpoint,
                token=token,
                **snapshot_kwargs,
            )
        except Exception as error:
            if not _is_missing_model(error):
                raise
            if token and _refused_credentials(error):
                message = (
                    f"The model source {endpoint} refused the access token while downloading '{self.model_name}'. "
                    "Check MACHINE_LEARNING_HUGGING_FACE_TOKEN (or MACHINE_LEARNING_MODEL_SOURCE_TOKEN for your own "
                    "source), or remove it to download without an account."
                )
                log.error(message)
                raise ModelUnavailableError(message) from error
            raise self._unavailable(repo_id, endpoint) from error

    def _unavailable(self, repo_id: str, endpoint: str, reason: str = "isn't available") -> ModelUnavailableError:
        message = (
            f"Model '{self.model_name}' {reason} from the model source {endpoint} "
            f"(looked for {repo_id}). An admin can set MACHINE_LEARNING_MODEL_SOURCE_URL "
            "to their own model source that serves this model."
        )
        log.error(message)
        return ModelUnavailableError(message)

    def _load(self) -> ModelSession:
        return self._make_session(self.model_path)

    def clear_cache(self) -> None:
        is_dir = self.cache_dir.is_dir()
        if not is_dir and not self.cache_dir.exists():
            log.warning(
                f"Attempted to clear cache for model '{self.model_name}', but cache directory does not exist",
            )
            return
        if not rmtree.avoids_symlink_attacks:
            raise RuntimeError("Attempted to clear cache, but rmtree is not safe on this platform")

        if is_dir:
            rmtree(self.cache_dir)
            log.info(f"Cleared cache directory for model '{self.model_name}'.")
        else:
            log.warning(
                f"Encountered file instead of directory at cache path "
                f"for '{self.model_name}'. Removing file and replacing with a directory.",
            )
            self.cache_dir.unlink()
        self.cache_dir.mkdir(parents=True, exist_ok=True)

    def _make_session(self, model_path: Path) -> ModelSession:
        if not model_path.is_file():
            raise FileNotFoundError(f"Model file not found: {model_path}")
        if model_path.suffix != ".onnx":
            raise ValueError(f"Unsupported model file type: {model_path.suffix}")
        return OrtSession(model_path, threads=self.threads, static_hw=self.static_input_hw)

    def model_path_for_format(self, model_format: ModelFormat) -> Path:
        return self.model_dir / f"model.{model_format}"

    @property
    def model_dir(self) -> Path:
        return self.cache_dir / self.model_type.value

    @property
    def model_path(self) -> Path:
        return self.model_path_for_format(self.model_format)

    @property
    def model_task(self) -> ModelTask:
        return self.identity[1]

    @property
    def model_type(self) -> ModelType:
        return self.identity[0]

    @property
    def cache_dir(self) -> Path:
        return self._cache_dir

    @cache_dir.setter
    def cache_dir(self, cache_dir: Path) -> None:
        self._cache_dir = cache_dir

    @property
    def _cache_dir_default(self) -> Path:
        return settings.cache_folder / self.model_task.value / self.model_name

    @property
    def cached(self) -> bool:
        return self.model_path.is_file()

    @property
    def model_format(self) -> ModelFormat:
        return self._model_format

    @model_format.setter
    def model_format(self, model_format: ModelFormat) -> None:
        log.debug(f"Setting model format to {model_format}")
        self._model_format = model_format

    @property
    def _model_format_default(self) -> ModelFormat:
        return ModelFormat.ONNX
