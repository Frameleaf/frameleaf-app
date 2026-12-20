"""ArcFace face recognition model with dynamic batch-axis derivation and optional eye scoring."""

from __future__ import annotations

from pathlib import Path
from tempfile import TemporaryDirectory
from threading import Lock
from typing import Any

import numpy as np
import onnx
import onnxruntime as ort
from numpy.typing import NDArray
from onnx.external_data_helper import convert_model_from_external_data
from onnx.tools.update_model_dims import update_inputs_outputs_dims
from PIL import Image

from frameleaf_ml.config import log, settings
from frameleaf_ml.models.base import InferenceModel, ModelUnavailableError
from frameleaf_ml.models.transforms import decode_pil, normalize, serialize_np_array
from frameleaf_ml.schemas import (
    FaceDetectionOutput,
    FacialRecognitionOutput,
    ModelFormat,
    ModelSession,
    ModelTask,
    ModelType,
)
from frameleaf_ml.sessions import runtime_cache_dir
from frameleaf_ml.sessions.ort import OrtSession

from ._ops import ALIGNED_SIZE, align_face
from .landmarks import FaceLandmarker, eye_scores, grey_image

_UNBATCHED_PROVIDERS = frozenset({"MIGraphXExecutionProvider", "OpenVINOExecutionProvider"})


class FaceRecognizer(InferenceModel):
    depends = [(ModelType.DETECTION, ModelTask.FACIAL_RECOGNITION)]
    identity = (ModelType.RECOGNITION, ModelTask.FACIAL_RECOGNITION)

    def __init__(self, model_name: str, **model_kwargs: Any) -> None:
        super().__init__(model_name, **model_kwargs)
        configured = settings.max_batch_size.facial_recognition if settings.max_batch_size else None
        self.batch_size = configured if configured else self._batch_size_default
        self.landmarker: FaceLandmarker | None = None
        self._landmarker_lock = Lock()

    def download(self) -> None:
        if settings.model_downloads and self._changed_since_download():
            log.warning(f"Face model '{self.model_name}' changed since it was downloaded; downloading it again")
            try:
                self._download()
            except Exception as error:
                log.warning(f"Could not download face model '{self.model_name}' again: {error}")
        super().download()

    def _changed_since_download(self) -> bool:
        relative = self.model_path.relative_to(self.cache_dir).as_posix()
        meta_path = self.cache_dir / ".cache" / "huggingface" / "download" / f"{relative}.metadata"
        try:
            recorded_mtime = float(meta_path.read_text().splitlines()[2])
            return self.model_path.stat().st_mtime - 1 > recorded_mtime
        except (OSError, IndexError, ValueError):
            return False

    def _load(self) -> ModelSession:
        session = self._make_session(self.model_path)
        wants_batching = not self.batch_size or self.batch_size > 1
        if wants_batching and str(session.get_inputs()[0].shape[0]) != "batch":
            derived_path = self._add_batch_axis(self.model_path)
            session = self._make_session(derived_path)
            if isinstance(session, OrtSession):
                session.source_model_path = self.model_path
        return session

    def unload(self) -> None:
        with self._landmarker_lock:
            landmarker = self.landmarker
            self.landmarker = None
        if landmarker is not None:
            landmarker.unload()
        super().unload()

    def _predict(
        self,
        inputs: NDArray[np.uint8] | bytes | Image.Image,
        faces: FaceDetectionOutput,
        eyeScores: bool = False,
        landmarker: FaceLandmarker | None = None,
    ) -> FacialRecognitionOutput:
        if faces["boxes"].shape[0] == 0:
            return []

        image = np.asarray(decode_pil(inputs), dtype=np.uint8)
        landmarks = faces["landmarks"]
        total = len(landmarks)
        step = self.batch_size or total

        chunks: list[NDArray[np.float32]] = []
        for start in range(0, total, step):
            slice_kps = landmarks[start : start + step]
            # Preallocate the NCHW batch tensor to avoid an extra stack copy per batch.
            batch_crops = np.empty((len(slice_kps), 3, ALIGNED_SIZE, ALIGNED_SIZE), dtype=np.float32)
            for idx, kps in enumerate(slice_kps):
                batch_crops[idx] = align_face(image, kps).transpose(2, 0, 1)
            chunks.append(self._predict_batch(normalize(batch_crops, mean=127.5, std=127.5)))

        embeddings = chunks[0] if len(chunks) == 1 else np.concatenate(chunks, axis=0)
        results = self.postprocess(faces, embeddings)
        if eyeScores:
            self._add_eye_scores(image, faces, results, landmarker=landmarker)
        return results

    def _add_eye_scores(
        self,
        image: NDArray[np.uint8],
        faces: FaceDetectionOutput,
        output: FacialRecognitionOutput,
        landmarker: FaceLandmarker | None = None,
    ) -> None:
        active = landmarker or self.landmarker
        if active is None:
            with self._landmarker_lock:
                if self.landmarker is None:
                    self.landmarker = FaceLandmarker(cache_dir=self.cache_dir.parent / "buffalo_l-landmarks")
                active = self.landmarker
        try:
            points = active.predict(image, faces["boxes"])
        except ModelUnavailableError:
            log.warning("Eye scores skipped: the face landmark model isn't available")
            return
        grey = grey_image(image)
        for face, box, face_points in zip(output, faces["boxes"], points, strict=True):
            face["eyesOpen"], face["eyeSharpness"] = eye_scores(grey, box, face_points)

    def _predict_batch(self, crops: NDArray[np.float32]) -> NDArray[np.float32]:
        input_name = self.session.get_inputs()[0].name
        if not self.batch_size or crops.shape[0] <= self.batch_size:
            return self.session.run(None, {input_name: crops})[0]

        parts = [
            self.session.run(None, {input_name: crops[offset : offset + self.batch_size]})[0]
            for offset in range(0, crops.shape[0], self.batch_size)
        ]
        return np.concatenate(parts, axis=0)

    def postprocess(self, faces: FaceDetectionOutput, embeddings: NDArray[np.float32]) -> FacialRecognitionOutput:
        return [
            {
                "boundingBox": {"x1": x1, "y1": y1, "x2": x2, "y2": y2},
                "embedding": serialize_np_array(embedding),
                "score": score,
            }
            for (x1, y1, x2, y2), embedding, score in zip(faces["boxes"], embeddings, faces["scores"])
        ]

    def _add_batch_axis(self, model_path: Path) -> Path:
        log.debug(f"Adding batch axis to model {model_path}")
        proto = onnx.load(model_path)
        in_node = proto.graph.input[0]
        out_node = proto.graph.output[0]
        in_tail = [dim.dim_value for dim in in_node.type.tensor_type.shape.dim[1:]]
        out_tail = [dim.dim_value for dim in out_node.type.tensor_type.shape.dim[1:]]
        updated = update_inputs_outputs_dims(
            proto,
            {in_node.name: ["batch", *in_tail]},
            {out_node.name: ["batch", *out_tail]},
        )
        # Preserve original model hashes by writing the batched derivative into runtime cache.
        convert_model_from_external_data(updated)
        target = runtime_cache_dir(model_path, beside_model=False) / model_path.name
        with TemporaryDirectory(dir=target.parent) as tmp_dir:
            staged = Path(tmp_dir) / model_path.name
            onnx.save(updated, staged)
            staged.replace(target)
        return target

    @property
    def _batch_size_default(self) -> int | None:
        providers = ort.get_available_providers()
        if self.model_format == ModelFormat.ONNX and not any(p in _UNBATCHED_PROVIDERS for p in providers):
            return None
        return 1
