"""Vectorized greedy CTC decoder for PP-OCR recognition outputs."""

from __future__ import annotations

from collections.abc import Sequence
from pathlib import Path
from typing import Any, Self

import numpy as np
from numpy.typing import NDArray


def greedy(outputs: Sequence[NDArray[Any]]) -> tuple[NDArray[np.int32], NDArray[np.float32]]:
    """Return `(indices, probs)` directly when fused in-graph, or argmax over raw logits."""
    if len(outputs) == 2:
        return outputs[0], outputs[1]
    (logits,) = outputs
    indices = logits.argmax(axis=2)
    probs = np.take_along_axis(logits, indices[:, :, None], axis=2)[:, :, 0]
    return indices.astype(np.int32), probs


class CtcDecoder:
    """Decode CTC class-index trajectories into strings and mean character probabilities."""

    def __init__(self, charset: list[str]) -> None:
        # PP-OCR convention: index 0 is CTC blank, final index is ASCII space.
        self.charset = ["", *charset, " "]

    @classmethod
    def from_file(cls, charset_path: Path) -> Self:
        if not charset_path.is_file():
            raise FileNotFoundError(f"Recognition charset not found: {charset_path}")
        return cls(charset_path.read_text(encoding="utf-8").splitlines())

    def __len__(self) -> int:
        return len(self.charset)

    def decode(self, indices: NDArray[np.int32], probs: NDArray[np.float32]) -> tuple[list[str], NDArray[np.float32]]:
        active = np.empty(indices.shape, dtype=bool)
        active[:, :1] = True
        np.not_equal(indices[:, 1:], indices[:, :-1], out=active[:, 1:])
        active &= indices != 0

        counts = np.maximum(active.sum(axis=1), 1)
        scores: NDArray[np.float32] = np.where(active, probs, 0).sum(axis=1)
        scores /= counts
        lookup = self.charset.__getitem__
        texts = ["".join(map(lookup, row[mask])) for row, mask in zip(indices, active, strict=True)]
        return texts, scores
