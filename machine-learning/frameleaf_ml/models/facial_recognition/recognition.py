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

from ._ops import align_face
from .landmarks import FaceLandmarker, eye_scores, grey_image


class FaceRecognizer(InferenceModel):
    depends = [(ModelType.DETECTION, ModelTask.FACIAL_RECOGNITION)]
    identity = (ModelType.RECOGNITION, ModelTask.FACIAL_RECOGNITION)

    def __init__(self, model_name: str, **model_kwargs: Any) -> None:
        super().__init__(model_name, **model_kwargs)
        max_batch_size = settings.max_batch_size and settings.max_batch_size.facial_recognition
        self.batch_size = max_batch_size if max_batch_size else self._batch_size_default
        self.landmarker: FaceLandmarker | None = None
        self._landmarker_lock = Lock()

    def download(self) -> None:
        if settings.model_downloads and self._changed_since_download():
            # FL-1775: older releases saved the batch-axis copy over model.onnx; fetch the original again.
            log.warning(f"Face model '{self.model_name}' changed since it was downloaded; downloading it again")
            try:
                self._download()
            except Exception as error:
                log.warning(f"Could not download face model '{self.model_name}' again: {error}")
        super().download()

    def _changed_since_download(self) -> bool:
        relative = self.model_path.relative_to(self.cache_dir).as_posix()
        metadata = self.cache_dir / ".cache" / "huggingface" / "download" / f"{relative}.metadata"
        try:
            timestamp = float(metadata.read_text().splitlines()[2])
            # Same 1s tolerance huggingface_hub uses before it re-hashes a local file.
            return self.model_path.stat().st_mtime - 1 > timestamp
        except (OSError, IndexError, ValueError):
            return False

    def _load(self) -> ModelSession:
        session = self._make_session(self.model_path)
        if (not self.batch_size or self.batch_size > 1) and str(session.get_inputs()[0].shape[0]) != "batch":
            derived = self._add_batch_axis(self.model_path)
            session = self._make_session(derived)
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
        batch_size = self.batch_size or len(landmarks)
        batches = []
        for i in range(0, len(landmarks), batch_size):
            crops = np.stack([align_face(image, kps).transpose(2, 0, 1) for kps in landmarks[i : i + batch_size]])
            batches.append(self._predict_batch(normalize(crops, mean=127.5, std=127.5)))
        embeddings = batches[0] if len(batches) == 1 else np.concatenate(batches, axis=0)
        output = self.postprocess(faces, embeddings)
        if eyeScores:
            self._add_eye_scores(image, faces, output, landmarker=landmarker)
        return output

    def _add_eye_scores(
        self,
        image: NDArray[np.uint8],
        faces: FaceDetectionOutput,
        output: FacialRecognitionOutput,
        landmarker: FaceLandmarker | None = None,
    ) -> None:
        """FL-843: `eyesOpen` and `eyeSharpness` on each face, only when the request asks (`eyeScores`)."""
        active_landmarker = landmarker or self.landmarker
        if active_landmarker is None:
            with self._landmarker_lock:
                if self.landmarker is None:
                    self.landmarker = FaceLandmarker(cache_dir=self.cache_dir.parent / "buffalo_l-landmarks")
                active_landmarker = self.landmarker
        try:
            points = active_landmarker.predict(image, faces["boxes"])
        except ModelUnavailableError:
            # The faces still count; their eye scores stay empty until the landmark model can be fetched.
            log.warning("Eye scores skipped: the face landmark model isn't available")
            return
        grey = grey_image(image)
        for face, box, face_points in zip(output, faces["boxes"], points):
            face["eyesOpen"], face["eyeSharpness"] = eye_scores(grey, box, face_points)

    def _predict_batch(self, crops: NDArray[np.float32]) -> NDArray[np.float32]:
        input_name = self.session.get_inputs()[0].name
        if not self.batch_size or crops.shape[0] <= self.batch_size:
            return self.session.run(None, {input_name: crops})[0]

        batches = [
            self.session.run(None, {input_name: crops[i : i + self.batch_size]})[0]
            for i in range(0, crops.shape[0], self.batch_size)
        ]
        return np.concatenate(batches, axis=0)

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
        static_input_dims = [shape.dim_value for shape in proto.graph.input[0].type.tensor_type.shape.dim[1:]]
        static_output_dims = [shape.dim_value for shape in proto.graph.output[0].type.tensor_type.shape.dim[1:]]
        input_dims = {proto.graph.input[0].name: ["batch"] + static_input_dims}
        output_dims = {proto.graph.output[0].name: ["batch"] + static_output_dims}
        updated_proto = update_inputs_outputs_dims(proto, input_dims, output_dims)
        # FL-1775: model files must keep their catalogue hashes (staged or downloaded); embed external tensors in a
        # derivative outside the model folder instead.
        convert_model_from_external_data(updated_proto)
        output_path = runtime_cache_dir(model_path, beside_model=False) / model_path.name
        with TemporaryDirectory(dir=output_path.parent) as directory:
            temporary_path = Path(directory) / model_path.name
            onnx.save(updated_proto, temporary_path)
            temporary_path.replace(output_path)
        return output_path

    @property
    def _batch_size_default(self) -> int | None:
        providers = ort.get_available_providers()
        if (
            self.model_format == ModelFormat.ONNX
            and "MIGraphXExecutionProvider" not in providers
            and "OpenVINOExecutionProvider" not in providers
        ):
            return None
        return 1
