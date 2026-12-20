"""Typed output dictionaries for the Frameleaf OCR detection and recognition stages."""

from __future__ import annotations

from collections.abc import Iterable
from typing import TypedDict

import numpy as np
import numpy.typing as npt

Float32Array = npt.NDArray[np.float32]


class TextDetectionOutput(TypedDict):
    boxes: Float32Array
    scores: Float32Array


class TextRecognitionOutput(TypedDict):
    box: Float32Array
    boxScore: Float32Array
    text: Iterable[str]
    textScore: Float32Array
