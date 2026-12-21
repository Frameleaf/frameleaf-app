"""Differentiable Binarization (DB) text-box extraction and polygon postprocessing.

Algorithmic postprocessing follows RapidOCR's DBNet detector (Apache-2.0,
https://github.com/RapidAI/RapidOCR), operating on single-image `[H, W]` maps with
direct minimum-area rectangle expansion.
"""

from __future__ import annotations

import math

import cv2
import numpy as np
from numpy.typing import NDArray

_MIN_BOX_SIDE_SQ = 16


def order_points_clockwise(points: NDArray[np.float32]) -> NDArray[np.float32]:
    """Order every quadrilateral in `points` as (top-left, top-right, bottom-right, bottom-left)."""
    order_x = np.argsort(points[..., 0], axis=-1)[..., None]
    grouped = np.take_along_axis(points, order_x, axis=-2).reshape(*points.shape[:-2], 2, 2, 2)
    a, b = grouped[..., 0, :], grouped[..., 1, :]
    invert = (a[..., 1] > b[..., 1])[..., None]
    upper = np.where(invert, b, a)
    lower = np.where(invert, a, b)
    return np.concatenate((upper, lower[..., ::-1, :]), axis=-2)


def _clamped_bounds(coords: cv2.typing.MatLike, upper_exclusive: int) -> tuple[int, int]:
    lo = min(max(math.floor(coords.min()), 0), upper_exclusive - 1)
    hi = min(max(math.ceil(coords.max()), 0), upper_exclusive - 1)
    return lo, hi


class DBPostProcess:
    """Extract oriented quadrilaterals and confidence scores from DBNet probability maps."""

    def __init__(
        self,
        thresh: float = 0.3,
        max_candidates: int = 1000,
        unclip_ratio: float = 2.0,
        use_dilation: bool = False,
    ) -> None:
        self.thresh = thresh
        self.max_candidates = max_candidates
        self.unclip_ratio = unclip_ratio
        self.min_size = 3
        self.dilation_kernel: NDArray[np.uint8] | None = np.ones((2, 2), dtype=np.uint8) if use_dilation else None

    def __call__(
        self,
        probs: NDArray[np.float32],
        ori_shape: tuple[int, int],
        box_thresh: float,
        score_mode: str = "fast",
    ) -> tuple[NDArray[np.float32], NDArray[np.float32]]:
        mask: NDArray[np.uint8] = (probs > self.thresh).view(np.uint8)
        if self.dilation_kernel is not None:
            cv2.dilate(mask, self.dilation_kernel, dst=mask)
        ori_h, ori_w = ori_shape
        boxes, scores = self.boxes_from_bitmap(probs, mask, ori_w, ori_h, box_thresh, score_mode)
        return self.filter_det_res(boxes, scores, ori_h, ori_w)

    def boxes_from_bitmap(
        self,
        pred: NDArray[np.float32],
        bitmap: NDArray[np.uint8],
        dest_width: int,
        dest_height: int,
        box_thresh: float,
        score_mode: str,
    ) -> tuple[NDArray[np.float32], NDArray[np.float32]]:
        map_h, map_w = bitmap.shape
        contours, _ = cv2.findContours(bitmap, cv2.RETR_LIST, cv2.CHAIN_APPROX_SIMPLE)

        kept_boxes: list[NDArray[np.float32]] = []
        kept_scores: list[float] = []
        min_unclipped = self.min_size + 2
        fast_mode = score_mode == "fast"

        for contour in contours[: self.max_candidates]:
            rect = cv2.minAreaRect(contour)
            if min(rect[1]) < self.min_size:
                continue

            score = self.box_score(pred, cv2.boxPoints(rect) if fast_mode else contour)
            if score < box_thresh:
                continue

            expanded, short_side = self.unclip(rect)
            if short_side < min_unclipped:
                continue

            kept_boxes.append(expanded)
            kept_scores.append(score)

        if not kept_boxes:
            return np.empty((0, 4, 2), dtype=np.float32), np.empty(0, dtype=np.float32)

        stacked = np.stack(kept_boxes)
        # in place with full-precision factors, as before 1.4.0; a float32 factor moves a few corners by a pixel
        stacked *= [dest_width / map_w, dest_height / map_h]
        np.round(stacked, out=stacked)
        np.clip(stacked, 0, (dest_width, dest_height), out=stacked)
        return stacked, np.asarray(kept_scores, dtype=np.float32)

    @staticmethod
    def box_score(probs: NDArray[np.float32], poly: cv2.typing.MatLike) -> float:
        """Compute mean probability inside `poly`."""
        height, width = probs.shape[:2]
        xs, ys = poly.reshape(-1, 2).T
        x0, x1 = _clamped_bounds(xs, width)
        y0, y1 = _clamped_bounds(ys, height)

        mask = np.zeros((y1 - y0 + 1, x1 - x0 + 1), dtype=np.uint8)
        vertices = poly.reshape(1, -1, 2).astype(np.int32, copy=False)
        cv2.fillPoly(mask, vertices, 1, offset=(-x0, -y0))  # type: ignore[call-overload]
        mean = cv2.mean(probs[y0 : y1 + 1, x0 : x1 + 1], mask)
        return mean if isinstance(mean, float) else mean[0]

    def unclip(self, rect: cv2.typing.RotatedRect) -> tuple[NDArray[np.float32], float]:
        w, h = rect[1]
        delta = (w * h * self.unclip_ratio) / (w + h)
        corners = cv2.boxPoints((rect[0], (w + delta, h + delta), rect[2])).astype(np.float32, copy=False)
        return corners, min(w, h) + delta

    def filter_det_res(
        self,
        dt_boxes: NDArray[np.float32],
        scores: NDArray[np.float32],
        img_height: int,
        img_width: int,
    ) -> tuple[NDArray[np.float32], NDArray[np.float32]]:
        if len(dt_boxes) == 0:
            return dt_boxes, scores

        ordered = order_points_clockwise(dt_boxes)
        np.clip(ordered, 0, (img_width - 1, img_height - 1), out=ordered)
        edges = ordered[:, 1:4:2] - ordered[:, :1]
        np.square(edges, out=edges)
        valid = edges.sum(axis=2).min(axis=1) >= _MIN_BOX_SIDE_SQ
        return ordered[valid], scores[valid]
