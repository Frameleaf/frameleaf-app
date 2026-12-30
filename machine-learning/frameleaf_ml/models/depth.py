"""Frame parallax depth maps: Depth Anything V2 Small (Apache-2.0, fp16 ONNX) through ONNX Runtime.

The server sends a photo preview and receives a 256-px-long-edge 8-bit greyscale PNG depth map
preserving the photo's aspect ratio (`{png, width, height, modelVersion}`).
"""

from __future__ import annotations

import base64
import hashlib
import io
from typing import Any

import numpy as np
from numpy.typing import NDArray
from PIL import Image

from frameleaf_ml.config import model_source_url
from frameleaf_ml.models.base import MODEL_SOURCE_ORG, InferenceModel
from frameleaf_ml.models.constants import get_depth_model_file, resolve_depth_model
from frameleaf_ml.schemas import ModelFormat, ModelSession, ModelTask, ModelType
from frameleaf_ml.sessions.ort import OrtSession

MAX_EDGE = 4096
# Depth Anything V2 ViT-S default input resolution (multiple of patch size 14).
DEFAULT_SIZE = 518
# Output depth map long edge in pixels (8-bit greyscale PNG).
OUTPUT_LONG_EDGE = 256

_IMAGENET_MEAN = np.array([0.485, 0.456, 0.406], dtype=np.float32).reshape(1, 1, 3)
_IMAGENET_STD = np.array([0.229, 0.224, 0.225], dtype=np.float32).reshape(1, 1, 3)


def _target_dimensions(width: int, height: int, long_edge: int = OUTPUT_LONG_EDGE) -> tuple[int, int]:
    """Compute output (width, height) with the longest edge equal to `long_edge`, preserving aspect ratio."""
    if width >= height:
        out_w = long_edge
        out_h = max(1, round(height * long_edge / width))
    else:
        out_h = long_edge
        out_w = max(1, round(width * long_edge / height))
    return out_w, out_h


class DepthEstimationModel(InferenceModel):
    depends = []
    identity = (ModelType.VISUAL, ModelTask.DEPTH_ESTIMATION)

    def __init__(self, model_name: str, **model_kwargs: Any) -> None:
        resolved = resolve_depth_model(model_name)
        super().__init__(resolved, **model_kwargs, model_format=ModelFormat.ONNX)
        source = get_depth_model_file(self.model_name)
        self.model_version = source.version if source is not None else self.model_name
        self.image_input = "image"
        self.input_dtype: np.dtype[Any] = np.dtype(np.float32)
        self.size = (DEFAULT_SIZE, DEFAULT_SIZE)

    def _download(self) -> None:
        source = get_depth_model_file(self.model_name)
        if source is None:
            raise self._unavailable(
                f"{MODEL_SOURCE_ORG}/{self.model_name}", model_source_url(), "is not a depth estimation model"
            )
        repo_id = f"{MODEL_SOURCE_ORG}/{source.repo}"
        self._download_from_source(source.repo, allow_patterns=[f"{self.model_type.value}/*"])
        if not self.model_path.is_file():
            raise self._unavailable(repo_id, model_source_url(), reason=f"has no {self.model_type.value}/model.onnx")
        if source.sha256 is not None:
            digest = hashlib.sha256()
            with self.model_path.open("rb") as file:
                for chunk in iter(lambda: file.read(1 << 20), b""):
                    digest.update(chunk)
            if digest.hexdigest() != source.sha256:
                self.model_path.unlink()
                raise self._unavailable(repo_id, model_source_url(), reason="failed its checksum")

    def _load(self) -> ModelSession:
        session = OrtSession(self.model_path, threads=self.threads)
        inputs = session.get_inputs()
        node = inputs[0]
        self.image_input = node.name
        node_type = getattr(node, "type", "")
        self.input_dtype = np.dtype(np.float16) if "float16" in str(node_type) else np.dtype(np.float32)
        shape = node.shape
        if len(shape) >= 2:
            height, width = shape[-2], shape[-1]
            self.size = (
                (int(width), int(height))
                if isinstance(width, int) and isinstance(height, int) and width > 0 and height > 0
                else (DEFAULT_SIZE, DEFAULT_SIZE)
            )
        else:
            self.size = (DEFAULT_SIZE, DEFAULT_SIZE)
        return session

    def _predict(self, image: Image.Image, **kwargs: Any) -> dict[str, Any]:
        if image.width <= 0 or image.height <= 0 or max(image.size) > MAX_EDGE:
            raise ValueError(f"Depth estimation needs an image of at most {MAX_EDGE} pixels a side")
        rgb = image.convert("RGB")
        resized = rgb.resize(self.size, Image.Resampling.BICUBIC)
        pixels = (np.asarray(resized, dtype=np.float32) / 255.0 - _IMAGENET_MEAN) / _IMAGENET_STD
        tensor: NDArray[Any] = np.ascontiguousarray(pixels.transpose(2, 0, 1)[None]).astype(self.input_dtype)

        raw = np.asarray(self.session.run(None, {self.image_input: tensor})[0], dtype=np.float32)
        depth_2d = np.squeeze(raw)
        if depth_2d.ndim != 2:
            raise ValueError(f"Depth model returned unexpected shape {raw.shape}")

        depth_2d = np.nan_to_num(depth_2d, nan=0.0, posinf=0.0, neginf=0.0)
        d_min = float(depth_2d.min())
        d_max = float(depth_2d.max())
        if d_max - d_min < 1e-6:
            normalized = np.full(depth_2d.shape, 128, dtype=np.uint8)
        else:
            scaled = (depth_2d - d_min) / (d_max - d_min)
            normalized = np.clip(scaled * 255.0, 0.0, 255.0).round().astype(np.uint8)

        out_size = _target_dimensions(rgb.width, rgb.height, OUTPUT_LONG_EDGE)
        depth_image = Image.fromarray(normalized, mode="L").resize(out_size, Image.Resampling.BILINEAR)
        return self._encode(depth_image)

    def _encode(self, depth_image: Image.Image) -> dict[str, Any]:
        png = io.BytesIO()
        depth_image.save(png, format="PNG", optimize=True)
        return {
            "png": base64.b64encode(png.getvalue()).decode(),
            "width": depth_image.width,
            "height": depth_image.height,
            "modelVersion": self.model_version,
        }
