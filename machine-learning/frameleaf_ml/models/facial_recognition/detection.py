"""SCRFD face detector model wrapper."""

from __future__ import annotations

import numpy as np
from numpy.typing import NDArray

from frameleaf_ml.models.base import InferenceModel
from frameleaf_ml.models.transforms import decode_pil, letterbox, normalize
from frameleaf_ml.schemas import FaceDetectionOutput, ModelTask, ModelType

from ._ops import DET_SIZE, decode_scrfd, nms


class FaceDetector(InferenceModel):
    depends = []
    identity = (ModelType.DETECTION, ModelTask.FACIAL_RECOGNITION)
    static_input_hw = DET_SIZE

    def _predict(
        self,
        inputs: NDArray[np.uint8] | bytes,
        minScore: float,
        maxFaces: int | None = None,
    ) -> FaceDetectionOutput:
        canvas, scale = letterbox(decode_pil(inputs), DET_SIZE)
        tensor = normalize(canvas.astype(np.float32), mean=127.5, std=128).transpose(2, 0, 1)[None]

        input_name = self.session.get_inputs()[0].name
        heads = self.session.run(None, {input_name: tensor})
        scores, boxes, keypoints = decode_scrfd(heads, DET_SIZE)

        above_threshold = scores >= minScore
        candidate_scores = scores[above_threshold]
        candidate_boxes = boxes[above_threshold] / scale
        kept = nms(candidate_boxes, candidate_scores)
        if maxFaces is not None and maxFaces > 0:
            kept = kept[:maxFaces]

        # Copy landmarks only for NMS-retained faces so suppressed candidates never allocate.
        retained_indices = np.flatnonzero(above_threshold)[kept]
        return {
            "boxes": candidate_boxes[kept].round(),
            "scores": candidate_scores[kept],
            "landmarks": keypoints.reshape(-1, 5, 2)[retained_indices] / scale,
        }
