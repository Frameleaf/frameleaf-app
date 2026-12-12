"""Produce CLIP output only from the exact requested artifacts and preprocessing."""

import hashlib
import json
import math
import re
import stat
import threading
import time
from collections import OrderedDict
from io import BytesIO
from pathlib import Path
from tempfile import TemporaryDirectory
from typing import Any, NamedTuple

import orjson
from PIL import Image as PillowImage
from PIL import UnidentifiedImageError
from PIL.Image import Image

from .config import log, settings
from .inference_executor import InferenceBusy
from .models.base import InferenceModel, ModelUnavailableError
from .models.transforms import decode_pil
from .native_qualification import ModelBindingSpec, decisive_files, preprocessing_identity, verify_models
from .schemas import ModelTask, ModelType
from .sessions import private_runtime_cache

_LOCK_TIMEOUT_SECONDS = 300.0
_ArtifactSnapshot = dict[Path, tuple[int, int, int, int, int]]


class _RWLock:
    """Writer-preferring readers-writer lock with timeout and atomic write-to-read downgrade."""

    def __init__(self) -> None:
        self._cond = threading.Condition(threading.Lock())
        self._readers = 0
        self._writer = False
        self._waiting_writers = 0

    def acquire_read(self, timeout: float = -1) -> bool:
        deadline = None if timeout < 0 else time.monotonic() + timeout
        with self._cond:
            while self._writer or self._waiting_writers > 0:
                if deadline is not None:
                    remaining = deadline - time.monotonic()
                    if remaining <= 0:
                        return False
                    self._cond.wait(remaining)
                else:
                    self._cond.wait()
            self._readers += 1
            return True

    def release_read(self) -> None:
        with self._cond:
            self._readers -= 1
            if self._readers == 0:
                self._cond.notify_all()

    def acquire_write(self, timeout: float = -1) -> bool:
        deadline = None if timeout < 0 else time.monotonic() + timeout
        with self._cond:
            self._waiting_writers += 1
            try:
                while self._writer or self._readers > 0:
                    if deadline is not None:
                        remaining = deadline - time.monotonic()
                        if remaining <= 0:
                            return False
                        self._cond.wait(remaining)
                    else:
                        self._cond.wait()
                self._writer = True
                return True
            finally:
                self._waiting_writers -= 1
                if not self._writer and self._waiting_writers == 0:
                    self._cond.notify_all()

    def downgrade_write_to_read(self) -> None:
        with self._cond:
            self._writer = False
            self._readers += 1
            self._cond.notify_all()

    def release_write(self) -> None:
        with self._cond:
            self._writer = False
            self._cond.notify_all()


def _stat_snapshot(models: list[InferenceModel], spec: ModelBindingSpec) -> _ArtifactSnapshot:
    """Record regular-file stat metadata for every decisive artifact listed by the binding."""
    snapshot: _ArtifactSnapshot = {}
    for model, item in zip(models, spec.models, strict=True):
        for name in decisive_files(item.artifacts):
            path = model.cache_dir / name
            info = path.lstat()
            if not stat.S_ISREG(info.st_mode):
                raise ValueError("producer_artifacts_changed")
            snapshot[path] = (info.st_dev, info.st_ino, info.st_size, info.st_mtime_ns, info.st_ctime_ns)
    return snapshot


def _same_snapshot(snapshot: _ArtifactSnapshot) -> bool:
    """Every decisive file a bound model was verified with still has the same regular-file stat metadata."""
    for path, expected in snapshot.items():
        try:
            info = path.lstat()
        except OSError:
            return False
        if not stat.S_ISREG(info.st_mode):
            return False
        if (info.st_dev, info.st_ino, info.st_size, info.st_mtime_ns, info.st_ctime_ns) != expected:
            return False
    return True


def _scrub_exception(error: BaseException) -> None:
    """Clear tracebacks and exception chains so frame locals do not retain sessions."""
    pending: list[BaseException] = [error]
    seen: set[int] = set()
    while pending:
        current = pending.pop()
        if id(current) in seen:
            continue
        seen.add(id(current))
        pending.extend(cause for cause in (current.__cause__, current.__context__) if cause is not None)
        current.__traceback__ = current.__cause__ = current.__context__ = None


class _BoundEntryFailure(Exception):
    """Failure tied to a specific cached entry generation, without retaining session references."""

    def __init__(self, key: tuple[str, str], generation: int) -> None:
        super().__init__("bound_entry_failed")
        self.key = key
        self.generation = generation


class _BoundEntry(NamedTuple):
    model: InferenceModel
    directory: TemporaryDirectory[str]
    snapshot: _ArtifactSnapshot
    generation: int


def _bound_models(spec: ModelBindingSpec) -> list[InferenceModel]:
    """An unloaded model for each model the binding names, with the options its entries give it."""
    from .models import from_model_type
    from .native_runtime import library_entries

    groups = library_entries(orjson.dumps(spec.entries).decode())
    options = {(entry["name"], entry["task"], entry["type"]): entry["options"] for group in groups for entry in group}
    return [
        from_model_type(item.name, item.type, item.task, **options.get((item.name, item.task, item.type), {}))
        for item in spec.models
    ]


class BoundPredictor:
    def __init__(self) -> None:
        self._rwlock = _RWLock()
        self._lru_lock = threading.Lock()
        self._lock_timeout: float = _LOCK_TIMEOUT_SECONDS
        self._generation = 0
        self._models: OrderedDict[tuple[str, str], _BoundEntry] = OrderedDict()
        # Stat metadata of each decisive file when its files were hashed (`_verified_models`). Metadata only:
        # holding the models here would keep their sessions alive after eviction.
        self._verified: dict[tuple[str, str], _ArtifactSnapshot] = {}

    def _next_generation(self) -> int:
        self._generation += 1
        return self._generation

    def _verified_models(self, spec: ModelBindingSpec, cache: Path) -> list[InferenceModel]:
        """The bound model, its files hashed against the binding the first time and then checked by stat metadata.

        Hashing a large model's files at every request made each one read gigabytes (owner, 2026-11-23: hash once,
        then check presence and metadata). Files a binding needs and this cache lacks are staged from the model
        source first, when model downloads are allowed: a server whose computers do its search work has never
        downloaded the model it now needs for search text.
        """
        key = (spec.model_key, str(cache.resolve()))
        snapshot = self._verified.get(key)
        if snapshot is not None and _same_snapshot(snapshot):
            return _bound_models(spec)
        self._verified.pop(key, None)
        try:
            _, models = verify_models(spec, cache, require_staged=False)
        except (ValueError, ModelUnavailableError):
            if not (settings.model_downloads and self._stage_missing(spec)):
                raise
            _, models = verify_models(spec, cache, require_staged=False)
        self._verified[key] = _stat_snapshot(models, spec)
        return models

    @staticmethod
    def _stage_missing(spec: ModelBindingSpec) -> bool:
        """Stage each bound model whose cache lacks a decisive file it lists; whether any was staged."""
        from .staging import stage_model

        staged = False
        for model, item in zip(_bound_models(spec), spec.models, strict=True):
            if all((model.cache_dir / name).exists() for name in decisive_files(item.artifacts)):
                continue
            # ponytail: staged under the write lock, so other bound requests wait for this download.
            log.info(f"Downloading {item.name} for bound {item.type.value} requests: its files are not in the cache")
            stage_model(model)
            staged = True
        return staged

    def _evict_model_key(self, key: tuple[str, str]) -> None:
        self._verified.pop(key, None)
        evicted = self._models.pop(key, None)
        if evicted is not None:
            directory = evicted.directory
            del evicted
            directory.cleanup()

    def _invalidate_entry(self, key: tuple[str, str], generation: int) -> None:
        self._rwlock.acquire_write()
        try:
            current = self._models.get(key)
            if current is not None and current.generation == generation:
                del current
                self._evict_model_key(key)
        finally:
            self._rwlock.release_write()

    def _clear(self) -> None:
        directories = [entry.directory for entry in self._models.values()]
        self._models.clear()  # Release sessions before removing their compiled runtime files.
        self._verified.clear()
        for directory in directories:
            directory.cleanup()

    def close(self) -> None:
        self._rwlock.acquire_write()
        try:
            self._clear()
        finally:
            self._rwlock.release_write()

    def predict(self, raw: str, image: bytes | None, text: str | None) -> dict[str, Any]:
        result = None
        try:
            result = self._predict(raw, image, text)
        except InferenceBusy:
            raise
        except UnidentifiedImageError:
            # Refused from its header, before any model was touched: one bad file keeps the warm models.
            raise ValueError("producer_input_invalid") from None
        except _BoundEntryFailure as failure:
            # Invalidate only the exact cached entry generation that failed; never clear healthy models
            # loaded concurrently or after the failure.
            self._invalidate_entry(failure.key, failure.generation)
        except Exception as error:
            # Failures before acquiring a cached model never clear other healthy warm models.
            _scrub_exception(error)
        if result is None:
            raise ValueError("producer_identity_unavailable")
        return result

    def _acquire_model(self, spec: ModelBindingSpec, cache: Path) -> _BoundEntry:
        """Acquire a shared read lock and return the warm verified model; populate under write lock on miss."""
        key = (spec.model_key, str(cache.resolve()))
        deadline = time.monotonic() + self._lock_timeout
        if not self._rwlock.acquire_read(timeout=self._lock_timeout):
            raise InferenceBusy("ml_worker_busy")
        entry = self._models.get(key)
        if entry is not None and _same_snapshot(entry.snapshot):
            with self._lru_lock:
                self._models.move_to_end(key)
            return entry
        entry = None
        self._rwlock.release_read()

        remaining = deadline - time.monotonic()
        if remaining <= 0 or not self._rwlock.acquire_write(timeout=remaining):
            raise InferenceBusy("ml_worker_busy")
        try:
            entry = self._models.get(key)
            if entry is not None and not _same_snapshot(entry.snapshot):
                del entry
                self._evict_model_key(key)
                entry = None
            if entry is None:
                verified = self._verified_models(spec, cache)
                snapshot = self._verified[key]
                # Keep the usual visual/textual pair warm, with a fixed memory bound.
                if len(self._models) >= 2:
                    evicted_key, evicted = self._models.popitem(last=False)
                    self._verified.pop(evicted_key, None)
                    evicted_dir = evicted.directory
                    del evicted
                    evicted_dir.cleanup()
                directory = TemporaryDirectory(prefix="frameleaf-bound-")
                entry = _BoundEntry(verified[0], directory, snapshot, self._next_generation())
                self._models[key] = entry
            self._models.move_to_end(key)
            self._rwlock.downgrade_write_to_read()
        except BaseException:
            self._rwlock.release_write()
            raise
        return entry

    @staticmethod
    def _run_model(
        entry: _BoundEntry,
        spec: ModelBindingSpec,
        payload: Image | str,
        options: dict[str, Any],
    ) -> dict[str, Any]:
        with private_runtime_cache(Path(entry.directory.name)):
            entry.model.load(allow_download=False)
            result: dict[str, Any] = {"clip": entry.model.predict(payload, **options)}
        vector = orjson.loads(result["clip"])
        if (
            not isinstance(vector, list)
            or not 1 <= len(vector) <= 65_536
            or any(type(value) not in (float, int) or not math.isfinite(value) for value in vector)
        ):
            raise ValueError("producer_output_invalid")
        if isinstance(payload, Image):
            result.update(imageWidth=payload.width, imageHeight=payload.height)
        # Loaded models never borrow trust from the legacy cache or a client-supplied label: a file that changed
        # during inference withholds the output, and the next request hashes the files again.
        if not _same_snapshot(entry.snapshot):
            raise ValueError("producer_artifacts_changed")
        if preprocessing_identity() != spec.preprocessing_sha256:
            raise ValueError("producer_preprocessing_changed")
        if len(orjson.dumps(result)) > 4 * 1024 * 1024:
            raise ValueError("producer_output_too_large")
        return result

    def _predict(self, raw: str, image: bytes | None, text: str | None) -> dict[str, Any]:
        if len(raw.encode()) > 4 * 1024 * 1024:
            raise ValueError("producer_binding_too_large")
        spec = ModelBindingSpec.model_validate_json(raw, strict=True)
        if len(spec.models) != 1 or (image is None) == (text is None):
            raise ValueError("producer_binding_invalid")
        selected = spec.models[0]
        type_ = ModelType.VISUAL if image is not None else ModelType.TEXTUAL
        if (
            selected.task != ModelTask.SEARCH
            or selected.type != type_
            or set(spec.entries) != {"clip"}
            or not isinstance(spec.entries["clip"], dict)
            or set(spec.entries["clip"]) != {type_.value}
        ):
            raise ValueError("producer_binding_invalid")
        entry_spec = spec.entries["clip"][type_.value]
        if (
            not isinstance(entry_spec, dict)
            or set(entry_spec) - {"modelName", "options"}
            or entry_spec.get("modelName") != selected.name
        ):
            raise ValueError("producer_binding_invalid")
        options = entry_spec.get("options", {})
        if not isinstance(options, dict) or set(options) - {"language"}:
            raise ValueError("producer_binding_invalid")
        if "language" in options and (
            type_ != ModelType.TEXTUAL
            or not isinstance(options["language"], str)
            or not re.fullmatch(r"[A-Za-z0-9_-]{1,35}", options["language"])
        ):
            raise ValueError("producer_binding_invalid")
        if any(not name.isascii() or len(name) > 4096 or any(ord(c) < 32 for c in name) for name in selected.artifacts):
            raise ValueError("producer_binding_invalid")
        identity = spec.model_dump(by_alias=True, exclude={"model_key"}, mode="json")
        encoded = json.dumps(identity, ensure_ascii=False, sort_keys=True, separators=(",", ":")).encode()
        if spec.model_key != "clip:" + hashlib.sha256(encoded).hexdigest():
            raise ValueError("producer_key_invalid")
        if preprocessing_identity() != spec.preprocessing_sha256:
            raise ValueError("producer_preprocessing_changed")
        data = image if image is not None else (text or "").encode()
        if not data or len(data) > 16 * 1024 * 1024:
            raise ValueError("producer_input_invalid")
        decoded_image: Image | None = None
        if image is not None:
            with PillowImage.open(BytesIO(image)) as header:
                if not header.width or not header.height or header.width * header.height > 16 * 1024 * 1024:
                    raise ValueError("producer_input_invalid")
            # Decode before acquiring the cached model so truncated/corrupt images fail validation
            # without invalidating healthy warm ONNX sessions or holding the read lock during decode.
            try:
                decoded_image = decode_pil(image)
            except (UnidentifiedImageError, OSError, SyntaxError, ValueError) as error:
                _scrub_exception(error)
                raise UnidentifiedImageError("producer_input_invalid") from None
        try:
            cache = Path(settings.cache_folder)
            if cache.is_symlink():
                raise ValueError("producer_cache_invalid")
            key = (spec.model_key, str(cache.resolve()))
            entry = self._acquire_model(spec, cache)
            generation = entry.generation
            result: dict[str, Any] | None = None
            failure: _BoundEntryFailure | None = None
            unidentified = False
            try:
                try:
                    payload: Image | str = decoded_image if decoded_image is not None else text or ""
                    result = self._run_model(entry, spec, payload, options)
                except UnidentifiedImageError as error:
                    _scrub_exception(error)
                    unidentified = True
                except Exception as error:
                    _scrub_exception(error)
                    failure = _BoundEntryFailure(key, generation)
            finally:
                # Drop all request-owned references to the cached session before releasing the read lock,
                # so a waiting writer cannot clean up its runtime directory while this thread retains them.
                del entry
                self._rwlock.release_read()
        finally:
            if decoded_image is not None:
                decoded_image.close()
        if unidentified:
            raise UnidentifiedImageError("producer_input_invalid")
        if failure is not None:
            raise failure
        assert result is not None
        return {
            "protocolVersion": 1,
            "modelKey": spec.model_key,
            "preprocessingSha256": spec.preprocessing_sha256,
            "result": result,
        }
