from __future__ import annotations

import json
from functools import cached_property
from hashlib import sha256
from pathlib import Path
from typing import Any, cast

import numpy as np
from huggingface_hub import snapshot_download
from numpy.typing import NDArray
from PIL import Image

from frameleaf_ml.config import model_repository_url, model_source_token, settings
from frameleaf_ml.models.base import InferenceModel
from frameleaf_ml.models.hub_trust import check_repository_trust
from frameleaf_ml.schemas import ModelSession, ModelTask, ModelType
from frameleaf_ml.sessions.ort import OrtSession

# Hub owners whose ONNX classifiers this task downloads without further consent (the default is
# onnx-community/nsfw_image_detection-ONNX). Any other repository must be listed in
# TRUSTED_CUSTOM_MODELS_SETTING (models/hub_trust.py).
TRUSTED_MODEL_OWNERS = frozenset({"onnx-community", "AdamCodd", "Falconsai"})
TRUSTED_CUSTOM_MODELS_SETTING = "MACHINE_LEARNING_NSFW_DETECTION__TRUSTED_CUSTOM_MODELS"
# The files the classifier reads: its configs and the ONNX model (`model_path`); nothing else is fetched.
MODEL_FILE_PATTERNS = ["*.json", "*.txt", "*.onnx", "*.onnx_data", "onnx/*"]


class NsfwDetectionModel(InferenceModel):
    depends = []
    identity = (ModelType.CLASSIFICATION, ModelTask.NSFW_DETECTION)

    def __init__(self, model_name: str, **model_kwargs: Any) -> None:
        self.hf_model_name = model_name
        self.threshold = float(model_kwargs.get("threshold", 0.85))
        self.device = str(model_kwargs.get("device", "AUTO") or "AUTO")
        super().__init__(model_name, **model_kwargs)

    @property
    def _cache_dir_default(self) -> Path:
        return (
            settings.cache_folder
            / self.model_task.value
            / "repositories"
            / sha256(self.hf_model_name.encode()).hexdigest()
        )

    def configure(self, **kwargs: Any) -> None:
        if "device" in kwargs:
            device = str(kwargs["device"] or "AUTO")
            if device != self.device:
                self.device = device

    def _download(self) -> None:
        check_repository_trust(
            self.hf_model_name,
            owners=TRUSTED_MODEL_OWNERS,
            trusted=settings.nsfw_detection.trusted_custom_models,
            setting=TRUSTED_CUSTOM_MODELS_SETTING,
        )
        endpoint = model_repository_url()
        snapshot_download(
            self.hf_model_name,
            allow_patterns=MODEL_FILE_PATTERNS,
            cache_dir=self.cache_dir,
            local_dir=self.cache_dir,
            endpoint=endpoint,
            token=model_source_token(endpoint),
        )

    def _load(self) -> ModelSession:
        session = OrtSession(self.model_path, device_id=self.device)
        input_shape = session.get_inputs()[0].shape
        self.size = self._shape_size(input_shape)
        return session

    def _predict(self, image: Image.Image, **model_kwargs: Any) -> dict[str, Any]:
        logits = self.session.run(None, self.transform(image))[0]
        scores = self._softmax(np.squeeze(logits).astype(np.float32))
        labels = self._labels(scores)
        nsfw_score = self._nsfw_score(labels)

        return {
            "isNsfw": nsfw_score >= float(model_kwargs.get("threshold", self.threshold)),
            "score": nsfw_score,
            "labels": labels,
        }

    def transform(self, image: Image.Image) -> dict[str, NDArray[np.float32]]:
        if image.mode != "RGB":
            image = image.convert("RGB")
        image = image.resize((self.size, self.size))
        image_np = np.asarray(image, dtype=np.float32) * self.rescale_factor
        image_np = (image_np - self.image_mean) / self.image_std
        input_name = self.session.get_inputs()[0].name or "pixel_values"
        return {input_name: np.expand_dims(image_np.transpose(2, 0, 1), 0)}

    def _shape_size(self, shape: tuple[int, ...]) -> int:
        for dimension in reversed(shape):
            if isinstance(dimension, int) and dimension > 1:
                return dimension
        return int(self.preprocessor_config.get("size", {}).get("height", 224))

    def _softmax(self, logits: NDArray[np.float32]) -> NDArray[np.float32]:
        if np.isclose(float(logits.sum()), 1.0, atol=0.01) and np.all(logits >= 0):
            return logits

        exp = np.exp(logits - np.max(logits))
        return cast(NDArray[np.float32], exp / exp.sum())

    def _labels(self, scores: NDArray[np.float32]) -> dict[str, float]:
        labels: dict[str, float] = {}
        for index, score in enumerate(scores.tolist()):
            label = str(self.id_to_label.get(str(index), self.id_to_label.get(index, index))).lower()
            labels[label] = float(score)
        return labels

    def _nsfw_score(self, labels: dict[str, float]) -> float:
        score = 0.0
        for label, value in labels.items():
            normalized = label.lower()
            if normalized in {"nsfw", "porn", "sexy", "hentai", "explicit"} or "nsfw" in normalized:
                score = max(score, value)
        return score

    @cached_property
    def preprocessor_config(self) -> dict[str, Any]:
        path = self.cache_dir / "preprocessor_config.json"
        if not path.exists():
            return {}
        with path.open() as file:
            config = json.load(file)
        return cast(dict[str, Any], config) if isinstance(config, dict) else {}

    @cached_property
    def id_to_label(self) -> dict[str | int, str | int]:
        path = self.cache_dir / "config.json"
        if not path.exists():
            return {0: "normal", 1: "nsfw"}

        with path.open() as file:
            config = json.load(file)
        id_to_label = config.get("id2label")
        return id_to_label if isinstance(id_to_label, dict) else {0: "normal", 1: "nsfw"}

    @cached_property
    def image_mean(self) -> NDArray[np.float32]:
        return np.asarray(self.preprocessor_config.get("image_mean", [0.5, 0.5, 0.5]), dtype=np.float32)

    @cached_property
    def image_std(self) -> NDArray[np.float32]:
        return np.asarray(self.preprocessor_config.get("image_std", [0.5, 0.5, 0.5]), dtype=np.float32)

    @cached_property
    def rescale_factor(self) -> float:
        return float(self.preprocessor_config.get("rescale_factor", 1 / 255))

    @property
    def model_path(self) -> Path:
        candidates = [
            self.cache_dir / "onnx" / "model.onnx",
            self.cache_dir / "model.onnx",
            self.model_dir / "model.onnx",
        ]
        for candidate in candidates:
            if candidate.is_file():
                return candidate
        return candidates[0]
