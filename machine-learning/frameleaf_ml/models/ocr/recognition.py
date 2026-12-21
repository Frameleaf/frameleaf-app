"""PP-OCR text recognition model wrapper with width-sorted batching and perspective rectification."""

from __future__ import annotations

import math
from functools import cached_property
from typing import Any

import cv2
import numpy as np
from numpy.typing import NDArray
from PIL import Image

from frameleaf_ml.config import settings
from frameleaf_ml.models.base import InferenceModel
from frameleaf_ml.schemas import ModelFormat, ModelSession, ModelTask, ModelType

from .ctc import CtcDecoder, greedy
from .schemas import TextDetectionOutput, TextRecognitionOutput
from .source import download_ocr_model

REC_HEIGHT = 48
REC_BASE_RATIO = 320 / REC_HEIGHT
SCALE = np.float32(1.0 / 127.5)
_DEFAULT_BATCH_SIZE = 6
_RAW_PAD_VALUE = 127


class TextRecognizer(InferenceModel):
    depends = [(ModelType.DETECTION, ModelTask.OCR)]
    identity = (ModelType.RECOGNITION, ModelTask.OCR)

    def __init__(self, model_name: str, **model_kwargs: Any) -> None:
        self._empty: TextRecognitionOutput = {
            "box": np.empty(0, dtype=np.float32),
            "boxScore": np.empty(0, dtype=np.float32),
            "text": [],
            "textScore": np.empty(0, dtype=np.float32),
        }
        super().__init__(model_name, **model_kwargs, model_format=ModelFormat.ONNX)
        configured = settings.max_batch_size.ocr if settings.max_batch_size else None
        self.batch_size = configured if configured else _DEFAULT_BATCH_SIZE

    def _download(self) -> None:
        download_ocr_model(self)

    def _load(self) -> ModelSession:
        session = self._make_session(self.model_path)
        embedded = session.get_metadata().get("character")
        self.decoder = (
            CtcDecoder(embedded.splitlines())
            if embedded is not None
            else CtcDecoder.from_file(self.model_dir / "charset.txt")
        )
        return session

    @cached_property
    def raw_input(self) -> bool:
        return self.session.get_inputs()[0].shape[-1] == 3

    def _predict(
        self,
        img: Image.Image,
        texts: TextDetectionOutput,
        minScore: float = 0.9,
        languageVariant: str | None = None,
    ) -> TextRecognitionOutput:
        boxes, box_scores = texts["boxes"], texts["scores"]
        if boxes.shape[0] == 0:
            return self._empty

        widths, heights, coeffs = self._crop_geometry(boxes)
        upright = heights * 2 >= widths * 3
        ratios = np.where(upright, heights / widths, widths / heights)
        order = np.argsort(ratios)
        pixels = np.asarray(img if img.mode == "RGB" else img.convert("RGB"))

        count = len(order)
        decoded_texts: list[str] = [""] * count
        decoded_scores = np.zeros(count, dtype=np.float32)
        input_name = self.session.get_inputs()[0].name
        raw = self.raw_input

        for start in range(0, count, self.batch_size):
            chunk = order[start : start + self.batch_size]
            batch_width = int(REC_HEIGHT * max(REC_BASE_RATIO, ratios[chunk[-1]]))
            batch: NDArray[Any] = (
                np.full((len(chunk), REC_HEIGHT, batch_width, 3), _RAW_PAD_VALUE, dtype=np.uint8)
                if raw
                else np.zeros((len(chunk), 3, REC_HEIGHT, batch_width), dtype=np.float32)
            )
            for slot, idx in enumerate(chunk):
                crop = self._crop(pixels, coeffs[idx], int(widths[idx]), int(heights[idx]), bool(upright[idx]))
                resized_w = max(1, min(batch_width, math.ceil(REC_HEIGHT * ratios[idx])))
                if raw:
                    cv2.resize(
                        crop,
                        (resized_w, REC_HEIGHT),
                        dst=batch[slot, :, :resized_w],
                        interpolation=cv2.INTER_LINEAR_EXACT,
                    )
                else:
                    resized = cv2.resize(crop, (resized_w, REC_HEIGHT), interpolation=cv2.INTER_LINEAR_EXACT)
                    target = batch[slot, :, :, :resized_w]
                    np.multiply(resized.transpose(2, 0, 1)[::-1], SCALE, out=target)
                    target -= 1.0

            indices, probs = greedy(self.session.run(None, {input_name: batch}))
            chunk_texts, chunk_scores = self.decoder.decode(indices, probs)
            for idx, text, score in zip(chunk, chunk_texts, chunk_scores, strict=True):
                decoded_texts[idx] = text
                decoded_scores[idx] = score

        accepted = decoded_scores > minScore
        normalized_boxes = boxes[accepted]
        normalized_boxes[:, :, 0] /= img.width
        normalized_boxes[:, :, 1] /= img.height
        return {
            "box": normalized_boxes.reshape(-1),
            "text": [text for text, keep in zip(decoded_texts, accepted.tolist(), strict=True) if keep],
            "boxScore": box_scores[accepted],
            "textScore": decoded_scores[accepted],
        }

    def _crop_geometry(
        self, boxes: NDArray[np.float32]
    ) -> tuple[NDArray[np.int32], NDArray[np.int32], NDArray[np.float32]]:
        widths = np.maximum(
            np.linalg.norm(boxes[:, 1] - boxes[:, 0], axis=1),
            np.linalg.norm(boxes[:, 2] - boxes[:, 3], axis=1),
        ).astype(np.int32)
        heights = np.maximum(
            np.linalg.norm(boxes[:, 0] - boxes[:, 3], axis=1),
            np.linalg.norm(boxes[:, 1] - boxes[:, 2], axis=1),
        ).astype(np.int32)
        dst_rect = np.zeros((len(boxes), 4, 2), dtype=np.float32)
        dst_rect[:, 1:3, 0] = widths[:, None]
        dst_rect[:, 2:4, 1] = heights[:, None]
        return widths, heights, self._get_perspective_transform(dst_rect, boxes)

    def _crop(
        self,
        img: Image.Image | NDArray[np.uint8],
        coeffs: NDArray[np.float32],
        width: int,
        height: int,
        upright: bool,
    ) -> NDArray[np.uint8]:
        src = img if isinstance(img, np.ndarray) else np.asarray(img if img.mode == "RGB" else img.convert("RGB"))
        homography = np.empty((3, 3), dtype=np.float32)
        homography[:2, :] = coeffs[:6].reshape(2, 3)
        homography[2, :2] = coeffs[6:8]
        homography[2, 2] = 1.0
        warped = cv2.warpPerspective(
            src,
            homography,
            (int(width), int(height)),
            flags=cv2.INTER_CUBIC | cv2.WARP_INVERSE_MAP,
            borderMode=cv2.BORDER_CONSTANT,
            borderValue=(0, 0, 0),
        )
        return (
            cv2.rotate(warped, cv2.ROTATE_90_COUNTERCLOCKWISE) if upright else warped  # type: ignore[return-value]
        )

    def _get_perspective_transform(self, src: NDArray[np.float32], dst: NDArray[np.float32]) -> NDArray[np.float32]:
        count = src.shape[0]
        x, y = src[:, :, 0], src[:, :, 1]
        u, v = dst[:, :, 0], dst[:, :, 1]

        system = np.zeros((count, 8, 8), dtype=np.float32)
        rhs = np.empty((count, 8, 1), dtype=np.float32)

        system[:, 0::2, 0] = x
        system[:, 0::2, 1] = y
        system[:, 0::2, 2] = 1.0
        system[:, 0::2, 6] = -u * x
        system[:, 0::2, 7] = -u * y
        rhs[:, 0::2, 0] = u

        system[:, 1::2, 3] = x
        system[:, 1::2, 4] = y
        system[:, 1::2, 5] = 1.0
        system[:, 1::2, 6] = -v * x
        system[:, 1::2, 7] = -v * y
        rhs[:, 1::2, 0] = v

        solution: NDArray[np.float32] = np.linalg.solve(system, rhs)[:, :, 0]
        return solution
