from typing import Callable
from unittest import mock

import numpy as np
import orjson
import pytest
from PIL import Image
from pydantic import ValidationError

from frameleaf_ml.models import get_model_class, get_model_deps
from frameleaf_ml.models.pet_recognition import PetDetector, PetEmbedder
from frameleaf_ml.schemas import ModelTask, ModelType, validate_options

CAT, DOG, SHEEP, PERSON = 15, 16, 18, 0


def detector_outputs(*queries: tuple[int, float, tuple[float, float, float, float]]) -> list[np.ndarray]:
    """One query per (class, probability, (centre x, centre y, width, height) as fractions)."""
    logits = np.full((1, len(queries), 80), -10.0, dtype=np.float32)
    boxes = np.zeros((1, len(queries), 4), dtype=np.float32)
    for index, (label, probability, box) in enumerate(queries):
        logits[0, index, label] = np.log(probability / (1 - probability))
        boxes[0, index] = box
    return [logits, boxes]


def test_detector_answers_each_pet_in_image_pixels(stub_session: Callable[..., mock.Mock]) -> None:
    outputs = detector_outputs(
        (DOG, 0.7, (0.75, 0.5, 0.5, 1.0)),
        (CAT, 0.9, (0.25, 0.5, 0.5, 0.5)),
        (PERSON, 0.99, (0.5, 0.5, 0.2, 0.2)),  # not a pet
        (CAT, 0.2, (0.5, 0.2, 0.3, 0.3)),  # too uncertain
        (DOG, 0.8, (0.5, 0.5, 0.01, 0.01)),  # too small to tell apart
        (DOG, 0.5, (0.26, 0.5, 0.5, 0.5)),  # the cat again, read as a dog
        (SHEEP, 0.8, (0.5, 0.8, 0.3, 0.3)),  # a sheep that might be a dog is a sheep
    )
    outputs[0][0, 6, DOG] = 0.0  # probability 0.5, above the bar but not the first reading
    detector = PetDetector("dfine-s-coco", session=stub_session((1, 3, 640, 640), outputs=outputs))

    found = detector.predict(Image.new("RGB", (800, 400)), minScore=0.4)

    assert found["species"] == ["cat", "dog"]
    np.testing.assert_allclose(found["scores"], [0.9, 0.7], rtol=1e-5)
    np.testing.assert_array_equal(found["boxes"], [[0, 100, 400, 300], [400, 0, 800, 400]])
    blob = detector.session.run.call_args.args[1]["input.1"]
    assert blob.shape == (1, 3, 640, 640) and blob.dtype == np.float32 and blob.max() <= 1


def test_detector_finds_nothing_in_a_photo_without_pets(stub_session: Callable[..., mock.Mock]) -> None:
    outputs = detector_outputs((PERSON, 0.99, (0.5, 0.5, 0.5, 0.5)))
    detector = PetDetector("dfine-s-coco", session=stub_session((1, 3, 640, 640), outputs=outputs))

    found = detector.predict(Image.new("RGB", (640, 480)), minScore=0.4)

    assert found["species"] == [] and found["boxes"].shape == (0, 4)


def test_embedder_describes_each_animal_from_its_own_crop(stub_session: Callable[..., mock.Mock]) -> None:
    image = Image.new("RGB", (200, 100), (0, 0, 0))
    image.paste((255, 255, 255), (100, 0, 200, 100))
    session = stub_session((1, 3, 224, 224))
    # A stand-in model: the embedding is the crop's mean colour, so each animal's crop is visible in it.
    session.run.side_effect = lambda _, feed: [np.array([[feed["input.1"].mean(), 3.0]], dtype=np.float32)]
    embedder = PetEmbedder("dinov2-s-reg4", session=session)
    animals = {
        "boxes": np.array([[0, 0, 100, 100], [100, 0, 200, 100]], dtype=np.float32),
        "scores": np.array([0.9, 0.8], dtype=np.float32),
        "species": ["cat", "dog"],
    }

    found = embedder.predict(image, animals)

    assert [(pet["species"], pet["boundingBox"]) for pet in found] == [
        ("cat", {"x1": 0, "y1": 0, "x2": 100, "y2": 100}),
        ("dog", {"x1": 100, "y1": 0, "x2": 200, "y2": 100}),
    ]
    dark, light = (np.array(orjson.loads(pet["embedding"])) for pet in found)
    assert dark[0] < 0 < light[0]
    np.testing.assert_allclose([np.linalg.norm(dark), np.linalg.norm(light)], 1, rtol=1e-5)
    assert session.run.call_args.args[1]["input.1"].shape == (1, 3, 224, 224)


def test_pet_task_is_a_detector_then_an_embedder() -> None:
    assert get_model_class("dfine-s-coco", ModelType.DETECTION, ModelTask.PET_RECOGNITION) is PetDetector
    assert get_model_class("dinov2-s-reg4", ModelType.RECOGNITION, ModelTask.PET_RECOGNITION) is PetEmbedder
    assert get_model_deps("dinov2-s-reg4", ModelType.RECOGNITION, ModelTask.PET_RECOGNITION) == [
        (ModelType.DETECTION, ModelTask.PET_RECOGNITION)
    ]


def test_pet_options_are_a_closed_keyspace() -> None:
    assert validate_options(ModelTask.PET_RECOGNITION, ModelType.DETECTION, {"minScore": 0.4}) == {"minScore": 0.4}
    assert validate_options(ModelTask.PET_RECOGNITION, ModelType.RECOGNITION, {}) == {}
    with pytest.raises(ValidationError):
        validate_options(ModelTask.PET_RECOGNITION, ModelType.DETECTION, {"minScore": 2})
    with pytest.raises(ValidationError):
        validate_options(ModelTask.PET_RECOGNITION, ModelType.RECOGNITION, {"device": "cpu"})
