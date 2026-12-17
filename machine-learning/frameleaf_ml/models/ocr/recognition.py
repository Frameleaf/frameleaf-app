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
REC_BASE_RATIO = 320 / REC_HEIGHT  # PP-OCR's rec_image_shape floor
SCALE = np.float32(1.0 / 127.5)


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
        max_batch_size = settings.max_batch_size and settings.max_batch_size.ocr
        self.batch_size = max_batch_size if max_batch_size else 6

    def _download(self) -> None:
        download_ocr_model(self)

    def _load(self) -> ModelSession:
        # TODO: support other runtimes
        session = self._make_session(self.model_path)
        self.decoder = (
            CtcDecoder(character.splitlines())
            if (character := session.get_metadata().get("character")) is not None
            else CtcDecoder.from_file(self.model_dir / "charset.txt")
        )
        return session

    @cached_property
    def raw_input(self) -> bool:
        return self.session.get_inputs()[0].shape[-1] == 3  # NHWC models handle normalization and transpose internally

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
        upright = heights * 2 >= widths * 3  # PP-OCR stands a crop up when it is 1.5x taller than it is wide
        ratios = np.where(upright, heights / widths, widths / heights)
        order = np.argsort(ratios)  # group similar widths so each batch pads the least it can
        img_np = np.asarray(img if img.mode == "RGB" else img.convert("RGB"))

        text_list: list[str] = [""] * len(order)
        score_list = np.zeros(len(order), dtype=np.float32)
        input_name = self.session.get_inputs()[0].name
        for start in range(0, len(order), self.batch_size):
            chunk = order[start : start + self.batch_size]
            width = int(REC_HEIGHT * max(REC_BASE_RATIO, ratios[chunk[-1]]))
            images: NDArray[Any] = (
                np.full((len(chunk), REC_HEIGHT, width, 3), 127, dtype=np.uint8)
                if self.raw_input
                else np.zeros((len(chunk), 3, REC_HEIGHT, width), dtype=np.float32)
            )
            for i, index in enumerate(chunk):
                crop = self._crop(img_np, coeffs[index], widths[index], heights[index], upright[index])
                resized_w = max(1, min(width, math.ceil(REC_HEIGHT * ratios[index])))
                # Default bilinear rounding differs across CPU architectures and changes OCR confidence.
                if self.raw_input:
                    cv2.resize(
                        crop,
                        (resized_w, REC_HEIGHT),
                        dst=images[i, :, :resized_w],
                        interpolation=cv2.INTER_LINEAR_EXACT,
                    )
                    continue
                resized = cv2.resize(crop, (resized_w, REC_HEIGHT), interpolation=cv2.INTER_LINEAR_EXACT)
                view = images[i, :, :, :resized_w]
                np.multiply(resized.transpose(2, 0, 1)[::-1], SCALE, out=view)  # [::-1] is the RGB -> BGR swap
                view -= 1.0

            out_indices, out_probs = greedy(self.session.run(None, {input_name: images}))
            chunk_texts, chunk_scores = self.decoder.decode(out_indices, out_probs)
            for index, text, score in zip(chunk, chunk_texts, chunk_scores):
                text_list[index] = text
                score_list[index] = score

        valid = score_list > minScore
        boxes = boxes[valid]  # Keep the detector's pixel geometry intact and normalize only accepted boxes.
        boxes[:, :, 0] /= img.width
        boxes[:, :, 1] /= img.height
        valid_list = valid.tolist()
        return {
            "box": boxes.reshape(-1),
            "text": [text for text, keep in zip(text_list, valid_list) if keep],
            "boxScore": box_scores[valid],
            "textScore": score_list[valid],
        }

    def _crop_geometry(
        self, boxes: NDArray[np.float32]
    ) -> tuple[NDArray[np.int32], NDArray[np.int32], NDArray[np.float32]]:
        """Upright crop size for each box, and the perspective coefficients that map the box onto it."""
        widths = np.maximum(
            np.linalg.norm(boxes[:, 1] - boxes[:, 0], axis=1), np.linalg.norm(boxes[:, 2] - boxes[:, 3], axis=1)
        ).astype(np.int32)
        heights = np.maximum(
            np.linalg.norm(boxes[:, 0] - boxes[:, 3], axis=1), np.linalg.norm(boxes[:, 1] - boxes[:, 2], axis=1)
        ).astype(np.int32)
        pts_std = np.zeros((len(boxes), 4, 2), dtype=np.float32)
        pts_std[:, 1:3, 0] = widths[:, None]
        pts_std[:, 2:4, 1] = heights[:, None]
        return widths, heights, self._get_perspective_transform(pts_std, boxes)

    def _crop(
        self,
        img: Image.Image | NDArray[np.uint8],
        coeffs: NDArray[np.float32],
        width: int,
        height: int,
        upright: bool,
    ) -> NDArray[np.uint8]:
        src = img if isinstance(img, np.ndarray) else np.asarray(img if img.mode == "RGB" else img.convert("RGB"))
        matrix = np.empty((3, 3), dtype=np.float32)
        matrix[:2, :] = coeffs[:6].reshape(2, 3)
        matrix[2, :2] = coeffs[6:8]
        matrix[2, 2] = 1.0
        crop = cv2.warpPerspective(
            src,
            matrix,
            (int(width), int(height)),
            flags=cv2.INTER_CUBIC | cv2.WARP_INVERSE_MAP,
            borderMode=cv2.BORDER_CONSTANT,
            borderValue=(0, 0, 0),
        )
        return (
            cv2.rotate(crop, cv2.ROTATE_90_COUNTERCLOCKWISE) if upright else crop  # type: ignore[return-value]
        )

    def _get_perspective_transform(self, src: NDArray[np.float32], dst: NDArray[np.float32]) -> NDArray[np.float32]:
        N = src.shape[0]
        x, y = src[:, :, 0], src[:, :, 1]
        u, v = dst[:, :, 0], dst[:, :, 1]
        A = np.zeros((N, 8, 8), dtype=np.float32)
        b = np.empty((N, 8, 1), dtype=np.float32)

        # even rows [x, y, 1, 0, 0, 0, -u*x, -u*y] = u; odd [0, 0, 0, x, y, 1, -v*x, -v*y] = v
        A[:, ::2, 0] = x
        A[:, ::2, 1] = y
        A[:, ::2, 2] = 1
        A[:, ::2, 6] = -u * x
        A[:, ::2, 7] = -u * y
        b[:, ::2, 0] = u

        A[:, 1::2, 3] = x
        A[:, 1::2, 4] = y
        A[:, 1::2, 5] = 1
        A[:, 1::2, 6] = -v * x
        A[:, 1::2, 7] = -v * y
        b[:, 1::2, 0] = v

        # h22 is fixed at 1, so this is a determined system rather than a null space
        coeffs: NDArray[np.float32] = np.linalg.solve(A, b)[:, :, 0]
        return coeffs
