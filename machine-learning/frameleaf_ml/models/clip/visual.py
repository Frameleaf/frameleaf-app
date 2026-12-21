"""CLIP visual encoder supporting single-image and memory-bounded batched ONNX inference."""

from __future__ import annotations

import json
from abc import abstractmethod
from collections.abc import Sequence
from functools import cached_property
from pathlib import Path
from typing import Any

import numpy as np
from numpy.typing import NDArray
from PIL import Image, UnidentifiedImageError

from frameleaf_ml.config import log
from frameleaf_ml.models.clip.hugging_face import HubClipModel
from frameleaf_ml.models.transforms import (
    crop_pil,
    decode_pil,
    get_pil_resampling,
    normalize,
    resize_pil,
    serialize_np_array,
    to_numpy,
)
from frameleaf_ml.schemas import ModelSession, ModelTask, ModelType

_SINGLE_ITEM_PROVIDERS = frozenset({"MIGraphXExecutionProvider", "OpenVINOExecutionProvider"})
_DECODE_ERRORS = (UnidentifiedImageError, OSError, SyntaxError)


def _read_json_utf8(path: Path) -> dict[str, Any]:
    with path.open(encoding="utf-8") as stream:
        payload: dict[str, Any] = json.load(stream)
    return payload


def _can_run_batched(session: ModelSession, batch_size: int) -> bool:
    session_inputs = session.get_inputs()
    batch_dim = session_inputs[0].shape[0] if session_inputs and session_inputs[0].shape else 1
    raw_providers = getattr(session, "providers", ())
    providers = raw_providers if isinstance(raw_providers, (list, tuple, set)) else ()
    if any(provider in _SINGLE_ITEM_PROVIDERS for provider in providers):
        return False
    return not isinstance(batch_dim, int) or batch_dim < 0 or batch_dim == batch_size


class BaseCLIPVisualEncoder(HubClipModel):
    depends = []
    identity = (ModelType.VISUAL, ModelTask.SEARCH)

    def _predict(self, inputs: Image.Image | bytes) -> str:
        image = decode_pil(inputs)
        embedding: NDArray[np.float32] = self.session.run(None, self.transform(image))[0][0]
        return serialize_np_array(embedding)

    def predict_batch_with_sizes(self, inputs: Sequence[Image.Image | bytes]) -> list[tuple[str, int, int]]:
        if not inputs:
            return []
        self.load()

        feeds: list[dict[str, NDArray[np.float32]]] = []
        dimensions: list[tuple[int, int]] = []
        for raw in inputs:
            # Decode and transform one frame at a time so full-resolution RGB buffers are released immediately.
            try:
                image = decode_pil(raw)
            except _DECODE_ERRORS as error:
                raise ValueError("Batch contains an invalid image") from error
            try:
                if image.width == 0 or image.height == 0:
                    raise ValueError("Image has zero width or height")
                dimensions.append((image.width, image.height))
                feeds.append(self.transform(image))
            except _DECODE_ERRORS as error:
                raise ValueError("Batch contains an invalid image") from error
            finally:
                if image is not raw:
                    image.close()

        if len(feeds) == 1:
            width, height = dimensions[0]
            return [(serialize_np_array(self.session.run(None, feeds[0])[0][0]), width, height)]

        if _can_run_batched(self.session, len(feeds)):
            batched_feed = {key: np.concatenate([feed[key] for feed in feeds], axis=0) for key in feeds[0]}
            outputs: NDArray[np.float32] = self.session.run(None, batched_feed)[0]
            return [
                (serialize_np_array(row), width, height)
                for row, (width, height) in zip(outputs, dimensions, strict=True)
            ]

        return [
            (serialize_np_array(self.session.run(None, feed)[0][0]), width, height)
            for feed, (width, height) in zip(feeds, dimensions, strict=True)
        ]

    def predict_batch(self, inputs: Sequence[Image.Image | bytes]) -> list[str]:
        return [embedding for embedding, _, _ in self.predict_batch_with_sizes(inputs)]

    @abstractmethod
    def transform(self, image: Image.Image) -> dict[str, NDArray[np.float32]]: ...

    @property
    def model_cfg_path(self) -> Path:
        return self.cache_dir / "config.json"

    @property
    def preprocess_cfg_path(self) -> Path:
        return self.model_dir / "preprocess_cfg.json"

    @cached_property
    def model_cfg(self) -> dict[str, Any]:
        log.debug(f"Loading model config for CLIP model '{self.model_name}'")
        cfg = _read_json_utf8(self.model_cfg_path)
        log.debug(f"Loaded model config for CLIP model '{self.model_name}'")
        return cfg

    @cached_property
    def preprocess_cfg(self) -> dict[str, Any]:
        log.debug(f"Loading visual preprocessing config for CLIP model '{self.model_name}'")
        cfg = _read_json_utf8(self.preprocess_cfg_path)
        log.debug(f"Loaded visual preprocessing config for CLIP model '{self.model_name}'")
        return cfg


class OpenClipVisualEncoder(BaseCLIPVisualEncoder):
    def _load(self) -> ModelSession:
        raw_size: list[int] | int = self.preprocess_cfg["size"]
        self.size = raw_size[0] if isinstance(raw_size, list) else raw_size
        self.resampling = get_pil_resampling(self.preprocess_cfg["interpolation"])
        self.mean = np.asarray(self.preprocess_cfg["mean"], dtype=np.float32)
        self.std = np.asarray(self.preprocess_cfg["std"], dtype=np.float32)
        return super()._load()

    def transform(self, image: Image.Image) -> dict[str, NDArray[np.float32]]:
        # Keep bicubic resampling so embeddings remain calibrated with stored library vectors.
        cropped = crop_pil(resize_pil(image, self.size), self.size)
        tensor = normalize(to_numpy(cropped), self.mean, self.std)
        return {"image": np.expand_dims(tensor.transpose(2, 0, 1), 0)}
