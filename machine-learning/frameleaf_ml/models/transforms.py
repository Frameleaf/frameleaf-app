"""Image, tensor, and text preprocessing primitives for Frameleaf ML inference pipelines."""

from __future__ import annotations

import string
from io import BytesIO

import cv2
import numpy as np
import orjson
from numpy.typing import NDArray
from PIL import Image

_RESAMPLING_BY_NAME: dict[str, Image.Resampling] = {mode.name.lower(): mode for mode in Image.Resampling}
_STRIP_PUNCTUATION = str.maketrans("", "", string.punctuation)
# Cap decoded images at 32 megapixels (~96 MiB RGB) so decompression bombs fail before pixel allocation.
MAX_IMAGE_PIXELS = 32 * 1024 * 1024
Image.MAX_IMAGE_PIXELS = MAX_IMAGE_PIXELS


def get_pil_resampling(resample: str) -> Image.Resampling:
    return _RESAMPLING_BY_NAME[resample.lower()]


def decode_pil(
    image_bytes: bytes | Image.Image | NDArray[np.uint8],
    *,
    max_pixels: int = MAX_IMAGE_PIXELS,
) -> Image.Image:
    """Decode bytes, a NumPy RGB buffer, or a PIL Image into an eagerly loaded RGB Image."""
    if isinstance(image_bytes, Image.Image):
        image = image_bytes
    elif isinstance(image_bytes, np.ndarray):
        image = Image.fromarray(image_bytes)
    elif isinstance(image_bytes, bytes):
        image = Image.open(BytesIO(image_bytes))
    else:
        raise TypeError(f"Unsupported image input type: {type(image_bytes).__name__}")

    if image.width * image.height > max_pixels:
        raise Image.DecompressionBombError(
            f"Image size ({image.width * image.height} pixels) exceeds limit of {max_pixels} pixels"
        )

    image.load()
    return image if image.mode == "RGB" else image.convert("RGB")


def resize_pil(img: Image.Image, size: int, resample: Image.Resampling = Image.Resampling.BICUBIC) -> Image.Image:
    """Resize `img` preserving aspect ratio so the shorter edge equals `size`."""
    w, h = img.size
    if w < h:
        target = (size, int((h / w) * size))
    else:
        target = (int((w / h) * size), size)
    return img.resize(target, resample=resample)


def crop_pil(img: Image.Image, size: int) -> Image.Image:
    """Return a centered square crop of side `size`."""
    w, h = img.size
    left = int((w / 2) - (size / 2))
    top = int((h / 2) - (size / 2))
    return img.crop((left, top, left + size, top + size))


def to_numpy(img: Image.Image) -> NDArray[np.float32]:
    """Convert a PIL image to a contiguous float32 RGB array scaled to [0, 1]."""
    rgb = img if img.mode == "RGB" else img.convert("RGB")
    buf = np.array(rgb, dtype=np.float32)
    buf /= np.float32(255.0)
    return buf


def normalize(
    img: NDArray[np.float32],
    mean: float | NDArray[np.float32],
    std: float | NDArray[np.float32],
) -> NDArray[np.float32]:
    """Apply channel-wise `(img - mean) / std` in place while preserving float32 calibration."""
    img *= 1.0 / std
    img -= mean / std
    return img


def letterbox(image: NDArray[np.uint8] | Image.Image, size: int) -> tuple[NDArray[np.uint8], float]:
    """Fit `image` into the top-left of a zero-padded square `size x size` uint8 canvas."""
    pixels = np.asarray(image) if isinstance(image, Image.Image) else image
    height, width = pixels.shape[:2]
    if height > width:
        dst_h, dst_w = size, int(size * width / height)
    else:
        dst_w, dst_h = size, int(size * height / width)

    canvas = np.zeros((size, size, 3), dtype=np.uint8)
    cv2.resize(pixels, (dst_w, dst_h), dst=canvas[:dst_h, :dst_w])
    return canvas, dst_h / height


def ensure_dims(array: NDArray[np.float32], ndim: int) -> NDArray[np.float32]:
    """Prepend leading singleton dimensions until `array.ndim >= ndim`."""
    deficit = ndim - array.ndim
    if deficit <= 0:
        return array
    return np.expand_dims(array, axis=tuple(range(deficit)))


def clean_text(text: str, canonicalize: bool = False) -> str:
    """Collapse whitespace and optionally lowercase and strip ASCII punctuation."""
    collapsed = " ".join(text.split())
    return collapsed.translate(_STRIP_PUNCTUATION).lower() if canonicalize else collapsed


def serialize_np_array(arr: NDArray[np.float32]) -> str:
    """Serialize a NumPy embedding vector to compact JSON text via orjson."""
    return orjson.dumps(arr, option=orjson.OPT_SERIALIZE_NUMPY).decode()
