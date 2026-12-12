"""Produce faces from exact approved weights without borrowing the legacy warm cache."""

import hashlib
import json
import math
import time
from collections import OrderedDict
from io import BytesIO
from pathlib import Path
from tempfile import TemporaryDirectory
from typing import Any, NamedTuple, cast

import numpy as np
import orjson
from PIL import Image as PillowImage
from PIL import UnidentifiedImageError

from .config import settings
from .inference_executor import InferenceBusy
from .models.base import InferenceModel
from .models.facial_recognition.recognition import FaceRecognizer
from .models.transforms import decode_pil
from .native_qualification import ModelBindingSpec, preprocessing_identity, verify_models
from .producer_binding import (
    BoundPredictor,
    _ArtifactSnapshot,
    _BoundEntryFailure,
    _same_snapshot,
    _scrub_exception,
    _stat_snapshot,
)
from .schemas import ModelTask, ModelType
from .sessions import private_runtime_cache


class _FaceBoundEntry(NamedTuple):
    detector: InferenceModel
    recognizer: FaceRecognizer
    directory: TemporaryDirectory[str]
    snapshot: _ArtifactSnapshot
    generation: int


def _normalize_scalar(value: Any) -> Any:
    return value.item() if isinstance(value, (np.integer, np.floating)) else value


def _normalize_face_result(result: dict[str, Any]) -> dict[str, Any]:
    """Convert NumPy scalars to native Python numbers without an ORJSONResponse round-trip."""
    raw_faces = result.get("facial-recognition")
    if not isinstance(raw_faces, list):
        return result
    normalized_faces: list[Any] = []
    for face in raw_faces:
        if not isinstance(face, dict):
            normalized_faces.append(face)
            continue
        item = dict(face)
        box = item.get("boundingBox")
        if isinstance(box, dict):
            item["boundingBox"] = {k: _normalize_scalar(v) for k, v in box.items()}
        if "score" in item:
            item["score"] = _normalize_scalar(item["score"])
        normalized_faces.append(item)
    return {
        **result,
        "facial-recognition": normalized_faces,
        "imageWidth": _normalize_scalar(result.get("imageWidth")),
        "imageHeight": _normalize_scalar(result.get("imageHeight")),
    }


class FaceBoundPredictor(BoundPredictor):
    def __init__(self) -> None:
        super().__init__()
        self._faces: OrderedDict[tuple[str, str], _FaceBoundEntry] = OrderedDict()

    def _evict_face_key(self, key: tuple[str, str]) -> None:
        self._verified.pop(key, None)
        evicted = self._faces.pop(key, None)
        if evicted is not None:
            directory = evicted.directory
            del evicted
            directory.cleanup()

    def _invalidate_entry(self, key: tuple[str, str], generation: int) -> None:
        self._rwlock.acquire_write()
        try:
            current = self._faces.get(key)
            if current is not None and current.generation == generation:
                del current
                self._evict_face_key(key)
        finally:
            self._rwlock.release_write()

    def _clear(self) -> None:
        directories = [entry.directory for entry in self._faces.values()]
        self._faces.clear()  # Release sessions before removing their compiled runtime files.
        for directory in directories:
            directory.cleanup()
        super()._clear()

    def _acquire_faces(self, spec: ModelBindingSpec, cache: Path) -> _FaceBoundEntry:
        """Acquire a shared read lock and return the warm verified face pair; populate under write lock on miss."""
        key = (spec.model_key, str(cache.resolve()))
        deadline = time.monotonic() + self._lock_timeout
        if not self._rwlock.acquire_read(timeout=self._lock_timeout):
            raise InferenceBusy("ml_worker_busy")
        entry = self._faces.get(key)
        if entry is not None and _same_snapshot(entry.snapshot):
            with self._lru_lock:
                self._faces.move_to_end(key)
            return entry
        entry = None
        self._rwlock.release_read()

        remaining = deadline - time.monotonic()
        if remaining <= 0 or not self._rwlock.acquire_write(timeout=remaining):
            raise InferenceBusy("ml_worker_busy")
        try:
            entry = self._faces.get(key)
            if entry is not None and not _same_snapshot(entry.snapshot):
                del entry
                self._evict_face_key(key)
                entry = None
            if entry is None:
                _, models = verify_models(spec, cache, require_staged=False)
                snapshot = _stat_snapshot(models, spec)
                self._verified[key] = snapshot
                # Keep one verified detector/recognizer pair warm, with a fixed memory bound.
                if self._faces:
                    evicted_key, evicted = self._faces.popitem(last=False)
                    self._verified.pop(evicted_key, None)
                    evicted_dir = evicted.directory
                    del evicted
                    evicted_dir.cleanup()
                selected = {model.model_type: model for model in models}
                recognizer = cast(FaceRecognizer, selected[ModelType.RECOGNITION])
                # A single-item batch avoids the legacy loader rewriting the approved ONNX batch axis.
                recognizer.batch_size = 1
                directory = TemporaryDirectory(prefix="frameleaf-bound-face-")
                entry = _FaceBoundEntry(
                    selected[ModelType.DETECTION],
                    recognizer,
                    directory,
                    snapshot,
                    self._next_generation(),
                )
                self._faces[key] = entry
            self._faces.move_to_end(key)
            self._rwlock.downgrade_write_to_read()
        except BaseException:
            self._rwlock.release_write()
            raise
        return entry

    @staticmethod
    def _run_faces(
        entry: _FaceBoundEntry, spec: ModelBindingSpec, payload: PillowImage.Image, score: float
    ) -> dict[str, Any]:
        with private_runtime_cache(Path(entry.directory.name)):
            entry.detector.load(allow_download=False)
            entry.recognizer.load(allow_download=False)
            faces = entry.recognizer.predict(payload, entry.detector.predict(payload, minScore=score))
        value = _normalize_face_result(
            {"facial-recognition": faces, "imageWidth": payload.width, "imageHeight": payload.height}
        )
        validate_face_output(value)
        if len(orjson.dumps(value)) > 4 * 1024 * 1024:
            raise ValueError("face_binding_output_too_large")
        if not _same_snapshot(entry.snapshot):
            raise ValueError("face_binding_artifacts_changed")
        if preprocessing_identity() != spec.preprocessing_sha256:
            raise ValueError("face_binding_identity_changed")
        return value

    def _predict(self, raw: str, image: bytes | None, text: str | None) -> dict[str, Any]:
        if len(raw.encode()) > 4 * 1024 * 1024 or text is not None or not image or len(image) > 16 * 1024 * 1024:
            raise ValueError("face_binding_input_invalid")
        spec = ModelBindingSpec.model_validate_json(raw, strict=True)
        if (
            len(spec.models) != 2
            or {item.type for item in spec.models} != {ModelType.DETECTION, ModelType.RECOGNITION}
            or any(
                item.task != ModelTask.FACIAL_RECOGNITION or item.name != spec.models[0].name for item in spec.models
            )
        ):
            raise ValueError("face_binding_invalid")
        name = spec.models[0].name
        group = spec.entries.get("facial-recognition")
        if (
            not isinstance(group, dict)
            or set(spec.entries) != {"facial-recognition"}
            or set(group) != {"detection", "recognition"}
        ):
            raise ValueError("face_binding_invalid")
        detection, recognition = group["detection"], group["recognition"]
        if (
            not isinstance(detection, dict)
            or set(detection) != {"modelName", "options"}
            or detection["modelName"] != name
            or not isinstance(recognition, dict)
            or recognition != {"modelName": name}
        ):
            raise ValueError("face_binding_invalid")
        options = detection["options"]
        score = options.get("minScore") if isinstance(options, dict) else None
        if (
            not isinstance(options, dict)
            or set(options) != {"minScore"}
            or not isinstance(score, (float, int))
            or isinstance(score, bool)
            or not math.isfinite(score)
            or not 0.1 <= score <= 1
        ):
            raise ValueError("face_binding_invalid")
        identity = spec.model_dump(by_alias=True, exclude={"model_key"}, mode="json")
        expected = (
            "face:"
            + hashlib.sha256(
                json.dumps(identity, ensure_ascii=False, sort_keys=True, separators=(",", ":")).encode()
            ).hexdigest()
        )
        if spec.model_key != expected or preprocessing_identity() != spec.preprocessing_sha256:
            raise ValueError("face_binding_identity_changed")
        with PillowImage.open(BytesIO(image)) as header:
            if not header.width or not header.height or header.width * header.height > 16 * 1024 * 1024:
                raise ValueError("face_binding_input_invalid")
        # Decode before acquiring the cached face sessions so truncated/corrupt images fail validation
        # without invalidating healthy warm ONNX sessions or holding the read lock during decode.
        try:
            decoded_image = decode_pil(image)
        except (UnidentifiedImageError, OSError, SyntaxError, ValueError) as error:
            _scrub_exception(error)
            raise UnidentifiedImageError("face_binding_input_invalid") from None
        try:
            cache = Path(settings.cache_folder)
            if cache.is_symlink():
                raise ValueError("face_binding_cache_invalid")
            key = (spec.model_key, str(cache.resolve()))
            entry = self._acquire_faces(spec, cache)
            generation = entry.generation
            value: dict[str, Any] | None = None
            failure: _BoundEntryFailure | None = None
            unidentified = False
            try:
                try:
                    value = self._run_faces(entry, spec, decoded_image, score)
                except UnidentifiedImageError as error:
                    _scrub_exception(error)
                    unidentified = True
                except Exception as error:
                    _scrub_exception(error)
                    failure = _BoundEntryFailure(key, generation)
            finally:
                # Drop all request-owned references to cached sessions before releasing the read lock,
                # so a waiting writer cannot clean up their runtime directory while this thread retains them.
                del entry
                self._rwlock.release_read()
        finally:
            decoded_image.close()
        if unidentified:
            raise UnidentifiedImageError("face_binding_input_invalid")
        if failure is not None:
            raise failure
        assert value is not None
        return {
            "protocolVersion": 1,
            "modelKey": spec.model_key,
            "preprocessingSha256": spec.preprocessing_sha256,
            "result": value,
        }


def validate_face_output(value: Any) -> None:
    if not isinstance(value, dict) or set(value) != {"facial-recognition", "imageWidth", "imageHeight"}:
        raise ValueError("face_binding_output_invalid")
    width, height = value["imageWidth"], value["imageHeight"]
    if (
        type(width) is not int
        or type(height) is not int
        or not 0 < width <= 65536
        or not 0 < height <= 65536
        or width * height > 16 * 1024 * 1024
    ):
        raise ValueError("face_binding_output_invalid")
    faces = value["facial-recognition"]
    if not isinstance(faces, list) or len(faces) > 4096:
        raise ValueError("face_binding_output_invalid")
    for face in faces:
        if not isinstance(face, dict) or set(face) != {"boundingBox", "embedding", "score"}:
            raise ValueError("face_binding_output_invalid")
        box, score = face["boundingBox"], face["score"]
        if (
            not isinstance(box, dict)
            or set(box) != {"x1", "x2", "y1", "y2"}
            or any(type(n) not in (float, int) or not math.isfinite(n) for n in box.values())
            or not -width <= box["x1"] < box["x2"] <= width * 2
            or not -height <= box["y1"] < box["y2"] <= height * 2
            or type(score) not in (float, int)
            or not math.isfinite(score)
            or not 0 <= score <= 1
            or not isinstance(face["embedding"], str)
            or len(face["embedding"]) > 65536
        ):
            raise ValueError("face_binding_output_invalid")
        vector = orjson.loads(face["embedding"])
        if (
            not isinstance(vector, list)
            or len(vector) != 512
            or any(type(n) not in (float, int) or not math.isfinite(n) for n in vector)
        ):
            raise ValueError("face_binding_output_invalid")
