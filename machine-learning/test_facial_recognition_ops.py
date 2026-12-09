from fractions import Fraction

import cv2
import numpy as np
import pytest

from frameleaf_ml.models.facial_recognition._ops import ALIGNED_SIZE, ARCFACE_DST, align_face, umeyama


def test_face_crop_preserves_fractional_interpolation_values() -> None:
    pattern = ((np.indices((112, 112)).sum(axis=0) % 2) * 255).astype(np.uint8)
    image = np.repeat(pattern[:, :, None], 3, axis=2)
    landmarks = ARCFACE_DST + np.array([0.125, 0], dtype=np.float32)

    crop = align_face(image, landmarks)

    assert crop.dtype == np.float32
    np.testing.assert_allclose(crop[40, 40], [31.875] * 3, atol=1e-3, rtol=0)


@pytest.mark.parametrize("offset", [(0, 0), (8000, 5000)])
def test_face_alignment_matches_exact_similarity_fit(offset: tuple[int, int]) -> None:
    landmarks = np.array(
        [
            [204.32549, 100.87936],
            [247.2439, 102.92387],
            [224.07031, 128.71658],
            [202.70697, 139.07573],
            [244.81396, 141.07901],
        ],
        dtype=np.float32,
    ) + np.array(offset, dtype=np.float32)
    source = [[Fraction(float(value)) for value in point] for point in landmarks]
    target = [[Fraction(float(value)) for value in point] for point in ARCFACE_DST]
    source_mean = [sum(point[i] for point in source) / len(source) for i in range(2)]
    target_mean = [sum(point[i] for point in target) / len(target) for i in range(2)]
    centered_source = [[point[i] - source_mean[i] for i in range(2)] for point in source]
    centered_target = [[point[i] - target_mean[i] for i in range(2)] for point in target]
    denominator = sum(x * x + y * y for x, y in centered_source)
    pairs = list(zip(centered_source, centered_target, strict=True))
    a = sum(x * u + y * v for (x, y), (u, v) in pairs) / denominator
    b = sum(x * v - y * u for (x, y), (u, v) in pairs) / denominator
    expected = np.array(
        [
            [float(a), float(-b), float(target_mean[0] - a * source_mean[0] + b * source_mean[1])],
            [float(b), float(a), float(target_mean[1] - b * source_mean[0] - a * source_mean[1])],
        ],
        dtype=np.float32,
    )

    actual = umeyama(landmarks, ARCFACE_DST)

    assert actual.dtype == np.float32
    np.testing.assert_array_equal(actual, expected)


@pytest.mark.parametrize(
    ("angle_deg", "scale", "offset"),
    [
        (0.0, 1.0, (400.0, 300.0)),
        (27.5, 1.8, (512.3, 420.7)),
        (-35.0, 0.75, (-20.0, 10.0)),  # crosses left/top edges
        (18.0, 1.3, (960.0, 740.0)),  # crosses right/bottom edges
        (0.0, 1.0, (1500.0, 1500.0)),  # completely outside image
    ],
)
def test_align_face_roi_matches_full_image_warp(angle_deg: float, scale: float, offset: tuple[float, float]) -> None:
    rng = np.random.default_rng(42)
    image = rng.integers(0, 256, size=(800, 1000, 3), dtype=np.uint8)
    theta = np.deg2rad(angle_deg)
    rot = np.array([[np.cos(theta), -np.sin(theta)], [np.sin(theta), np.cos(theta)]], dtype=np.float32)
    kps = ((ARCFACE_DST - 56.0) * scale) @ rot.T + np.array(offset, dtype=np.float32)

    matrix = umeyama(kps, ARCFACE_DST)
    expected = cv2.warpAffine(image.astype(np.float32), matrix, (ALIGNED_SIZE, ALIGNED_SIZE)).astype(
        np.float32, copy=False
    )
    actual = align_face(image, kps)

    assert actual.dtype == np.float32
    assert actual.shape == (ALIGNED_SIZE, ALIGNED_SIZE, 3)
    # Shifting the ROI origin to (0, 0) slightly improves float32 subpixel precision in OpenCV's bilinear kernel;
    # on [0, 255] white-noise pixels max delta stays well below 0.05 (< 2e-4 normalized).
    np.testing.assert_allclose(actual, expected, atol=0.05, rtol=0)


def test_align_face_casts_only_small_roi(monkeypatch: pytest.MonkeyPatch) -> None:
    image = np.zeros((2000, 3000, 3), dtype=np.uint8)
    kps = ARCFACE_DST + np.array([1400.0, 900.0], dtype=np.float32)
    warped_shapes: list[tuple[int, ...]] = []
    original_warp = cv2.warpAffine

    def spy_warp(src: np.ndarray, *args: object, **kwargs: object) -> np.ndarray:
        warped_shapes.append(src.shape)
        return original_warp(src, *args, **kwargs)  # type: ignore[arg-type,return-value]

    monkeypatch.setattr(cv2, "warpAffine", spy_warp)
    align_face(image, kps)

    assert len(warped_shapes) == 1
    assert warped_shapes[0][0] < 200 and warped_shapes[0][1] < 200
