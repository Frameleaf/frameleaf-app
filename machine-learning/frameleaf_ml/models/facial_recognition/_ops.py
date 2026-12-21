"""Host-side SCRFD decoding, NMS, and ArcFace similarity alignment for facial recognition.

Geometry constants and Umeyama similarity alignment follow InsightFace (Apache-2.0,
https://github.com/deepinsight/insightface).
"""

from __future__ import annotations

from functools import lru_cache

import cv2
import numpy as np
from numpy.typing import NDArray

from frameleaf_ml.models.transforms import ensure_dims

DET_SIZE = 640
ALIGNED_SIZE = 112
DET_STRIDES: tuple[int, ...] = (8, 16, 32)
ANCHORS_PER_CELL = 2

ARCFACE_DST: NDArray[np.float32] = np.array(
    [
        [38.2946, 51.6963],
        [73.5318, 51.5014],
        [56.0252, 71.7366],
        [41.5493, 92.3655],
        [70.7299, 92.2041],
    ],
    dtype=np.float32,
)

_ALIGNED_CORNERS = np.array(
    [
        [0.0, 0.0],
        [float(ALIGNED_SIZE), 0.0],
        [0.0, float(ALIGNED_SIZE)],
        [float(ALIGNED_SIZE), float(ALIGNED_SIZE)],
    ],
    dtype=np.float64,
)
_ROI_MARGIN = 2


@lru_cache(maxsize=len(DET_STRIDES))
def _anchor_centers(size: int, stride: int) -> NDArray[np.float32]:
    grid = size // stride
    ys, xs = np.mgrid[:grid, :grid]
    centers = np.stack((xs, ys), axis=-1, dtype=np.float32).reshape(-1, 2)
    centers *= stride
    return np.repeat(centers, ANCHORS_PER_CELL, axis=0)


def decode_scrfd(
    heads: list[NDArray[np.float32]],
    size: int = DET_SIZE,
) -> tuple[NDArray[np.float32], NDArray[np.float32], NDArray[np.float32]]:
    """Decode 9 SCRFD FPN heads (scores, box distances, keypoint offsets) into image-space tensors."""
    normalized = [ensure_dims(head, 4) for head in heads]
    num_levels = len(DET_STRIDES)
    batch = normalized[0].shape[1]
    level_counts = [normalized[level].shape[2] for level in range(num_levels)]
    total_anchors = sum(level_counts)
    kp_channels = normalized[2 * num_levels].shape[3]

    all_scores = np.empty((batch, total_anchors), dtype=np.float32)
    all_boxes = np.empty((batch, total_anchors, 4), dtype=np.float32)
    all_kps = np.empty((batch, total_anchors, kp_channels), dtype=np.float32)

    offset = 0
    for level, (stride, count) in enumerate(zip(DET_STRIDES, level_counts, strict=True)):
        end = offset + count
        centers = _anchor_centers(size, stride)
        dists = normalized[level + num_levels][0] * stride
        kp_offsets = normalized[level + 2 * num_levels][0] * stride

        all_scores[:, offset:end] = normalized[level][0].squeeze(-1)
        all_boxes[:, offset:end, :2] = centers[None] - dists[:, :, :2]
        all_boxes[:, offset:end, 2:] = centers[None] + dists[:, :, 2:]
        all_kps[:, offset:end] = np.tile(centers, kp_channels // 2) + kp_offsets
        offset = end

    return all_scores, all_boxes, all_kps


def nms(boxes: NDArray[np.float32], scores: NDArray[np.float32], threshold: float = 0.4) -> NDArray[np.intp]:
    """Run non-maximum suppression over `[x1, y1, x2, y2]` boxes and return kept indices."""
    if boxes.shape[0] == 0:
        return np.empty(0, dtype=np.intp)
    xywh = np.empty_like(boxes)
    xywh[:, :2] = boxes[:, :2]
    np.subtract(boxes[:, 2:], boxes[:, :2], out=xywh[:, 2:])
    indices = cv2.dnn.NMSBoxes(xywh.tolist(), scores.tolist(), 0.0, threshold)
    return np.asarray(indices, dtype=np.intp).reshape(-1)


def umeyama(src: NDArray[np.float32], dst: NDArray[np.float32]) -> NDArray[np.float32]:
    """Fit a 2D similarity transform mapping `src` landmarks onto `dst` in float64, returned as 2x3 float32."""
    src64 = src.astype(np.float64)
    dst64 = dst.astype(np.float64)
    n = src64.shape[0]

    src_mean = src64.mean(axis=0)
    dst_mean = dst64.mean(axis=0)
    src_centered = src64 - src_mean
    dst_centered = dst64 - dst_mean

    cov = (dst_centered.T @ src_centered) / n
    u, singular_values, vt = np.linalg.svd(cov)
    sign = np.sign(np.linalg.det(u @ vt))
    reflection = np.array([1.0, sign], dtype=np.float64)

    rotation = (u * reflection) @ vt
    variance = float(np.square(src_centered).sum()) / n
    # numpy division: identical landmarks give a non-finite matrix that align_face handles, not a ZeroDivisionError
    with np.errstate(divide="ignore", invalid="ignore"):
        scale = np.dot(singular_values, reflection) / np.float64(variance)
    scaled_rot = scale * rotation
    translation = dst_mean - scaled_rot @ src_mean
    return np.hstack((scaled_rot, translation[:, None]), dtype=np.float32)


def align_face(image: NDArray[np.uint8], kps: NDArray[np.float32]) -> NDArray[np.float32]:
    """Warp the face region defined by 5-point landmarks into a 112x112 float32 ArcFace crop."""
    transform = umeyama(kps, ARCFACE_DST)
    m64 = transform.astype(np.float64)
    det = float(m64[0, 0] * m64[1, 1] - m64[0, 1] * m64[1, 0])
    if not np.isfinite(det) or abs(det) < 1e-12 or not np.all(np.isfinite(m64)):
        return cv2.warpAffine(image.astype(np.float32), transform, (ALIGNED_SIZE, ALIGNED_SIZE)).astype(
            np.float32, copy=False
        )

    # Invert once and crop only the tight source ROI so large images avoid full-frame float32 conversion.
    inverse = cv2.invertAffineTransform(m64)
    mapped = _ALIGNED_CORNERS @ inverse[:, :2].T + inverse[:, 2]
    height, width = image.shape[:2]
    x0 = max(0, int(np.floor(mapped[:, 0].min())) - _ROI_MARGIN)
    y0 = max(0, int(np.floor(mapped[:, 1].min())) - _ROI_MARGIN)
    x1 = min(width, int(np.ceil(mapped[:, 0].max())) + _ROI_MARGIN + 1)
    y1 = min(height, int(np.ceil(mapped[:, 1].max())) + _ROI_MARGIN + 1)
    if x0 >= x1 or y0 >= y1:
        return np.zeros((ALIGNED_SIZE, ALIGNED_SIZE, *image.shape[2:]), dtype=np.float32)

    roi_inverse = inverse.copy()
    roi_inverse[0, 2] -= x0
    roi_inverse[1, 2] -= y0
    return cv2.warpAffine(
        image[y0:y1, x0:x1].astype(np.float32),
        roi_inverse,
        (ALIGNED_SIZE, ALIGNED_SIZE),
        flags=cv2.INTER_LINEAR | cv2.WARP_INVERSE_MAP,
    ).astype(np.float32, copy=False)
