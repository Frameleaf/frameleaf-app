"""PP-OCR text detector model wrapper."""

from __future__ import annotations

import math
from functools import cached_property
from typing import Any

import cv2
import numpy as np
from numpy.typing import NDArray
from PIL import Image

from frameleaf_ml.models.base import InferenceModel
from frameleaf_ml.schemas import ModelFormat, ModelSession, ModelTask, ModelType

from .postprocess import DBPostProcess
from .schemas import TextDetectionOutput
from .source import download_ocr_model

_MIN_IMAGE_SIDE = 32
_LINE_BREAK_PX = 10


class TextDetector(InferenceModel):
    depends = []
    identity = (ModelType.DETECTION, ModelTask.OCR)

    def __init__(self, model_name: str, **model_kwargs: Any) -> None:
        super().__init__(model_name, **model_kwargs, model_format=ModelFormat.ONNX)
        self.scale = np.float32(1.0 / 127.5)
        self._empty: TextDetectionOutput = {
            "boxes": np.empty(0, dtype=np.float32),
            "scores": np.empty(0, dtype=np.float32),
        }
        self.postprocess = DBPostProcess(thresh=0.3, max_candidates=1000, unclip_ratio=1.6, use_dilation=True)

    def _download(self) -> None:
        download_ocr_model(self)

    def _load(self) -> ModelSession:
        return self._make_session(self.model_path)

    def _predict(
        self,
        inputs: Image.Image,
        maxResolution: int = 736,
        minScore: float = 0.5,
        scoreMode: str = "fast",
    ) -> TextDetectionOutput:
        width, height = inputs.size
        if width < _MIN_IMAGE_SIDE or height < _MIN_IMAGE_SIDE:
            return self._empty

        tensor, (content_h, content_w) = self._transform(inputs, self._canvas_size(maxResolution))
        input_name = self.session.get_inputs()[0].name
        probs = self.session.run(None, {input_name: tensor})[0][0]
        if probs.ndim == 3:
            probs = probs[0]

        boxes, scores = self.postprocess(probs[:content_h, :content_w], (height, width), minScore, scoreMode)
        if len(boxes) == 0:
            return self._empty

        order = self.reading_order(boxes)
        return {"boxes": boxes[order], "scores": scores[order]}

    @cached_property
    def raw_input(self) -> bool:
        return self.session.get_inputs()[0].shape[-1] == 3

    def _transform(self, img: Image.Image, max_resolution: int) -> tuple[NDArray[Any], tuple[int, int]]:
        ratio = min(max_resolution / min(img.height, img.width), 1.0)
        target_h = max(self._round32(img.height * ratio), _MIN_IMAGE_SIDE)
        target_w = max(self._round32(img.width * ratio), _MIN_IMAGE_SIDE)

        rgb = img if img.mode == "RGB" else img.convert("RGB")
        pixels = np.asarray(rgb)
        if img.size != (target_w, target_h):
            method = cv2.INTER_AREA if target_h < img.height or target_w < img.width else cv2.INTER_LINEAR
            pixels = cv2.resize(pixels, (target_w, target_h), interpolation=method)

        if self.raw_input:
            return pixels[None], (target_h, target_w)

        # Write BGR planes directly into the preallocated NCHW tensor to avoid intermediate copies.
        tensor = np.empty((1, 3, target_h, target_w), dtype=np.float32)
        for ch in range(3):
            plane = tensor[0, 2 - ch]
            np.multiply(pixels[:, :, ch], self.scale, out=plane)
            plane -= 1.0
        return tensor, (target_h, target_w)

    @staticmethod
    def _canvas_size(max_resolution: int) -> int:
        return math.ceil(max_resolution / 32) * 32

    @staticmethod
    def _round32(value: float) -> int:
        return int(round(value / 32) * 32)

    def reading_order(self, boxes: NDArray[np.float32]) -> NDArray[np.intp]:
        """Sort text boxes top-to-bottom by line band, then left-to-right within each band."""
        y_order = np.argsort(boxes[:, 0, 1], kind="stable")
        bands = np.zeros(len(boxes), dtype=np.int32)
        np.cumsum(np.diff(boxes[y_order, 0, 1]) >= _LINE_BREAK_PX, out=bands[1:])
        order: NDArray[np.intp] = y_order[np.lexsort((boxes[y_order, 0, 0], bands))]
        return order
