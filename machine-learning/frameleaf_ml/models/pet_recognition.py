"""Pet recognition per animal (FL-1880): find each animal in a photo, then describe each one on its own.

Two models, chained like face detection and recognition:

- `PetDetector` is D-FINE-S trained on COCO (Apache-2.0). Of its 80 classes only the four that are
  pets are read: bird, cat, dog and horse. It answers boxes in the pixels of the image that was sent.
- `PetEmbedder` is DINOv2 ViT-S/14 with registers (Apache-2.0). It turns each animal's crop into a
  unit-length identity embedding; the server compares those with the animals the owner has named.

The answer is one entry per animal, most certain first:

    [{"boundingBox": {"x1", "y1", "x2", "y2"}, "species": "cat", "score": 0.93, "embedding": "[...]"}]

Species the detector was never taught (rabbit, fish, reptile, small mammal) are simply not found;
the server keeps its whole-photo reading for those.
"""

from __future__ import annotations

from typing import Any

import numpy as np
from numpy.typing import NDArray
from PIL import Image

from frameleaf_ml.models.base import InferenceModel
from frameleaf_ml.models.facial_recognition._ops import nms
from frameleaf_ml.models.transforms import decode_pil, serialize_np_array
from frameleaf_ml.schemas import DetectedPet, ModelFormat, ModelTask, ModelType, PetDetectionOutput

DETECTOR_SIZE = 640
EMBEDDER_SIZE = 224
# COCO class index -> the server's species name.
SPECIES = {14: "bird", 15: "cat", 16: "dog", 17: "horse"}
# An animal smaller than this on its short side has too few pixels to tell one pet from another.
MIN_SIDE = 24
# A photo of a flock or a litter: the largest few are the ones a person would name.
MAX_ANIMALS = 8
# Two boxes overlapping this much are one animal read as two species; the more certain reading stays.
SAME_ANIMAL_OVERLAP = 0.6
IMAGENET_MEAN = np.array([0.485, 0.456, 0.406], dtype=np.float32)
IMAGENET_STD = np.array([0.229, 0.224, 0.225], dtype=np.float32)


def _pixels(image: Image.Image, size: int) -> NDArray[np.float32]:
    """The image squashed to `size` x `size` as 0..1 RGB, which is how both models were trained."""
    return np.asarray(image.resize((size, size), Image.Resampling.BILINEAR), dtype=np.float32) / np.float32(255)


class _OnnxOnly(InferenceModel):
    """Both models ship as ONNX only, whatever accelerator format the device prefers."""

    def __init__(self, model_name: str, **model_kwargs: Any) -> None:
        super().__init__(model_name, **{**model_kwargs, "model_format": ModelFormat.ONNX})


class PetDetector(_OnnxOnly):
    depends = []
    identity = (ModelType.DETECTION, ModelTask.PET_RECOGNITION)
    static_input_hw = DETECTOR_SIZE

    def _predict(self, inputs: NDArray[np.uint8] | bytes | Image.Image, minScore: float = 0.4) -> PetDetectionOutput:
        image = decode_pil(inputs)
        blob = _pixels(image, DETECTOR_SIZE).transpose(2, 0, 1)[None]
        logits, centres = self.session.run(None, {self.session.get_inputs()[0].name: blob})[:2]

        # A box counts only when a pet is the detector's first reading of it: a sheep that might be a dog is a sheep.
        best = logits[0].argmax(axis=1)
        scores = 1 / (1 + np.exp(-logits[0].max(axis=1).astype(np.float32)))
        # (centre x, centre y, width, height) as fractions of the image -> corner pixels of the image sent.
        cx, cy, w, h = centres[0].astype(np.float32).T
        boxes = np.stack([cx - w / 2, cy - h / 2, cx + w / 2, cy + h / 2], axis=1)
        boxes = (boxes.clip(0, 1) * [image.width, image.height, image.width, image.height]).round().astype(np.float32)

        sides = np.minimum(boxes[:, 2] - boxes[:, 0], boxes[:, 3] - boxes[:, 1])
        candidates = np.flatnonzero(np.isin(best, list(SPECIES)) & (scores >= minScore) & (sides >= MIN_SIDE))
        keep = candidates[nms(boxes[candidates], scores[candidates], SAME_ANIMAL_OVERLAP)]
        keep = keep[np.argsort(-scores[keep], kind="stable")][:MAX_ANIMALS]
        return {
            "boxes": boxes[keep],
            "scores": scores[keep],
            "species": [SPECIES[int(index)] for index in best[keep]],
        }


class PetEmbedder(_OnnxOnly):
    depends = [(ModelType.DETECTION, ModelTask.PET_RECOGNITION)]
    identity = (ModelType.RECOGNITION, ModelTask.PET_RECOGNITION)
    static_input_hw = EMBEDDER_SIZE

    def _predict(
        self, inputs: NDArray[np.uint8] | bytes | Image.Image, animals: PetDetectionOutput
    ) -> list[DetectedPet]:
        image = decode_pil(inputs)
        name = self.session.get_inputs()[0].name
        found: list[DetectedPet] = []
        for box, score, species in zip(animals["boxes"], animals["scores"], animals["species"]):
            x1, y1, x2, y2 = (int(value) for value in box)
            crop = (_pixels(image.crop((x1, y1, x2, y2)), EMBEDDER_SIZE) - IMAGENET_MEAN) / IMAGENET_STD
            # ponytail: one crop per run (at most MAX_ANIMALS a photo); batch them if this ever shows in a profile.
            embedding = self.session.run(None, {name: crop.transpose(2, 0, 1)[None].astype(np.float32)})[0][0]
            embedding = embedding.astype(np.float32) / max(float(np.linalg.norm(embedding)), 1e-12)
            found.append(
                {
                    "boundingBox": {"x1": x1, "y1": y1, "x2": x2, "y2": y2},
                    "species": species,
                    "score": float(score),
                    "embedding": serialize_np_array(embedding),
                }
            )
        return found
