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


class BaseCLIPVisualEncoder(HubClipModel):
    depends = []
    identity = (ModelType.VISUAL, ModelTask.SEARCH)

    def _predict(self, inputs: Image.Image | bytes) -> str:
        image = decode_pil(inputs)
        res: NDArray[np.float32] = self.session.run(None, self.transform(image))[0][0]
        return serialize_np_array(res)

    def predict_batch_with_sizes(self, inputs: Sequence[Image.Image | bytes]) -> list[tuple[str, int, int]]:
        if not inputs:
            return []
        self.load()
        transformed: list[dict[str, NDArray[np.float32]]] = []
        sizes: list[tuple[int, int]] = []
        for item in inputs:
            # Decode and transform one image at a time so large batches never retain full-res RGB buffers.
            try:
                image = decode_pil(item)
            except (UnidentifiedImageError, OSError, SyntaxError) as error:
                raise ValueError("Batch contains an invalid image") from error
            try:
                if image.width == 0 or image.height == 0:
                    raise ValueError("Image has zero width or height")
                sizes.append((image.width, image.height))
                transformed.append(self.transform(image))
            except (UnidentifiedImageError, OSError, SyntaxError) as error:
                raise ValueError("Batch contains an invalid image") from error
            finally:
                if image is not item:
                    image.close()
                del image

        if len(transformed) == 1:
            embedding = serialize_np_array(self.session.run(None, transformed[0])[0][0])
            width, height = sizes[0]
            return [(embedding, width, height)]

        session_inputs = self.session.get_inputs()
        batch_dim = session_inputs[0].shape[0] if session_inputs and session_inputs[0].shape else 1
        raw_providers = getattr(self.session, "providers", ())
        providers = raw_providers if isinstance(raw_providers, (list, tuple, set)) else ()
        provider_supports_batch = (
            "MIGraphXExecutionProvider" not in providers and "OpenVINOExecutionProvider" not in providers
        )
        supports_batch = provider_supports_batch and (
            not isinstance(batch_dim, int) or batch_dim < 0 or batch_dim == len(transformed)
        )
        if supports_batch:
            batched_feed = {key: np.concatenate([item[key] for item in transformed], axis=0) for key in transformed[0]}
            outputs: NDArray[np.float32] = self.session.run(None, batched_feed)[0]
            return [
                (serialize_np_array(row), width, height) for row, (width, height) in zip(outputs, sizes, strict=True)
            ]

        return [
            (serialize_np_array(self.session.run(None, feed)[0][0]), width, height)
            for feed, (width, height) in zip(transformed, sizes, strict=True)
        ]

    def predict_batch(self, inputs: Sequence[Image.Image | bytes]) -> list[str]:
        return [embedding for embedding, _, _ in self.predict_batch_with_sizes(inputs)]

    @abstractmethod
    def transform(self, image: Image.Image) -> dict[str, NDArray[np.float32]]:
        pass

    @property
    def model_cfg_path(self) -> Path:
        return self.cache_dir / "config.json"

    @property
    def preprocess_cfg_path(self) -> Path:
        return self.model_dir / "preprocess_cfg.json"

    @cached_property
    def model_cfg(self) -> dict[str, Any]:
        log.debug(f"Loading model config for CLIP model '{self.model_name}'")
        with self.model_cfg_path.open(encoding="utf-8") as stream:
            model_cfg: dict[str, Any] = json.load(stream)
        log.debug(f"Loaded model config for CLIP model '{self.model_name}'")
        return model_cfg

    @cached_property
    def preprocess_cfg(self) -> dict[str, Any]:
        log.debug(f"Loading visual preprocessing config for CLIP model '{self.model_name}'")
        with self.preprocess_cfg_path.open(encoding="utf-8") as stream:
            preprocess_cfg: dict[str, Any] = json.load(stream)
        log.debug(f"Loaded visual preprocessing config for CLIP model '{self.model_name}'")
        return preprocess_cfg


class OpenClipVisualEncoder(BaseCLIPVisualEncoder):
    def _load(self) -> ModelSession:
        size: list[int] | int = self.preprocess_cfg["size"]
        self.size = size[0] if isinstance(size, list) else size

        self.resampling = get_pil_resampling(self.preprocess_cfg["interpolation"])
        self.mean = np.array(self.preprocess_cfg["mean"], dtype=np.float32)
        self.std = np.array(self.preprocess_cfg["std"], dtype=np.float32)

        return super()._load()

    def transform(self, image: Image.Image) -> dict[str, NDArray[np.float32]]:
        # shortcut: preserve bicubic embedding calibration until stored vectors can be regenerated together.
        image = resize_pil(image, self.size)
        image = crop_pil(image, self.size)
        image_np = to_numpy(image)
        image_np = normalize(image_np, self.mean, self.std)
        return {"image": np.expand_dims(image_np.transpose(2, 0, 1), 0)}
