"""Clean Up Remove's high version: ObjectClear's sizes, blending and availability, with a stand-in for the model."""

import asyncio
import base64
import gc
import io
import weakref
from pathlib import Path
from typing import Any
from unittest import mock

import numpy as np
import pytest
from PIL import Image

from frameleaf_ml import main
from frameleaf_ml.inference_executor import InferenceBusy
from frameleaf_ml.models import generative_edit, get_model_class, object_clear
from frameleaf_ml.models.inpaint import InpaintModel
from frameleaf_ml.models.object_clear import ObjectClearModel, blend, working_size
from frameleaf_ml.schemas import ModelTask, ModelType


def test_shares_the_inpaint_task_with_lama() -> None:
    assert get_model_class("objectclear", ModelType.VISUAL, ModelTask.INPAINT) is ObjectClearModel
    assert get_model_class("frameleaf-inpaint", ModelType.VISUAL, ModelTask.INPAINT) is InpaintModel


@pytest.mark.parametrize(
    ("photo", "expected"), [((1024, 1024), (512, 512)), ((1024, 768), (672, 512)), ((1024, 100), (1024, 96))]
)
def test_works_at_the_size_the_model_knows(photo: tuple[int, int], expected: tuple[int, int]) -> None:
    assert working_size(*photo) == expected


def test_blend_keeps_the_photo_where_nothing_changed() -> None:
    photo = np.full((128, 128, 3), 120, np.uint8)
    made = photo.copy()
    made[40:80, 40:100] = 30  # the object, and a shadow beyond the mask
    attention = np.zeros((16, 16), np.float32)
    attention[5:10, 5:13] = 1
    mask = np.zeros((128, 128), np.uint8)
    mask[40:80, 40:70] = 255
    picture, alpha = blend(photo, made, attention, mask)
    assert picture[60, 90].tolist() == [30, 30, 30]
    assert alpha[60, 90] == 255
    assert alpha[60, 50] == 255
    assert not alpha[:20].any()
    assert not alpha[100:].any()


def test_answers_a_picture_whose_alpha_is_what_changed(tmp_path: Path) -> None:
    sut = ObjectClearModel("objectclear", cache_dir=tmp_path)
    image = Image.new("RGB", (300, 200), (120, 120, 120))
    mask = Image.new("L", image.size)
    mask.paste(255, (100, 50, 160, 150))
    made = (Image.new("RGB", working_size(*image.size), (30, 30, 30)), np.zeros((8, 8), np.float32))
    with mock.patch.object(sut, "_generate", return_value=made) as generate:
        result = sut._predict(image, mask, seed=9)
    assert generate.call_args.args[2] == 9
    answer = Image.open(io.BytesIO(base64.b64decode(result["png"])))
    assert (answer.mode, answer.size) == ("RGBA", image.size)
    assert np.asarray(answer)[100, 130, 3] == 255
    with pytest.raises(ValueError, match="same size"):
        sut._predict(image, Image.new("L", (4, 4)))


def test_is_not_offered_before_it_is_published() -> None:
    assert object_clear.REVISION is not None or object_clear.object_clear_status() == {
        "available": False,
        "ready": False,
        "model": "objectclear",
        "reason": "not-published",
    }


def test_is_ready_only_once_its_files_are_here(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(object_clear, "REVISION", "a" * 40)
    monkeypatch.setattr(object_clear, "_host_reason", lambda: None)
    for cached in (False, True):
        monkeypatch.setattr(ObjectClearModel, "cached", cached)
        status = object_clear.object_clear_status()
        assert (status["available"], status["ready"]) == (True, cached)


@pytest.fixture
def card(monkeypatch: pytest.MonkeyPatch) -> list[str]:
    """ObjectClear with a stand-in for the model, and what happened in order."""
    events: list[str] = []
    drop = main.model_cache.drop

    async def dropped(name: str) -> None:
        events.append(f"drop {name}")
        await drop(name)

    def predict(*_: Any, **__: Any) -> dict[str, Any]:
        events.append("held" if main.generative_edit_turn.locked() else "alone")
        return {"png": ""}

    monkeypatch.setattr(main, "generative_edit_turn", asyncio.Lock())
    monkeypatch.setattr(main.model_cache, "drop", dropped)
    monkeypatch.setattr(ObjectClearModel, "missing_runtime", lambda _: None)
    monkeypatch.setattr(ObjectClearModel, "cached", True)
    monkeypatch.setattr(ObjectClearModel, "_load", lambda _: object())
    monkeypatch.setattr(ObjectClearModel, "_predict", predict)
    return events


def remove() -> Any:
    entry = {"name": "objectclear", "type": ModelType.VISUAL, "task": ModelTask.INPAINT, "options": {}}
    picture = Image.new("RGB", (64, 64))
    return main.run_inference(picture, ([entry], []), Image.new("L", (64, 64), 255))  # type: ignore[arg-type,list-item]


def test_takes_the_card_from_generate_and_gives_the_turn_back(card: list[str]) -> None:
    async def run() -> None:
        await remove()
        assert not main.generative_edit_turn.locked()

    asyncio.run(run())
    assert card == [f"drop {generative_edit.MODEL_NAME}", "held"]


def test_gives_up_while_a_generation_has_the_card(card: list[str], monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(main, "CARD_WAIT_SECONDS", 0.05)

    async def run() -> None:
        async with main.generative_edit_turn:
            with pytest.raises(InferenceBusy):
                await remove()
            assert main.generative_edit_turn.locked()

    asyncio.run(run())
    assert card == []


def test_a_waiting_remove_lets_go_of_the_model(card: list[str]) -> None:
    async def run() -> None:
        await remove()
        key = next(key for key in main.model_cache.cache._cache if key[0] == "objectclear")
        model = weakref.ref(await main.model_cache.get(*key[:3]))
        async with main.generative_edit_turn:
            waiting = asyncio.ensure_future(remove())
            await asyncio.sleep(0.3)
            assert not waiting.done()
            await main.model_cache.drop("objectclear")
            gc.collect()
            assert model() is None
        await waiting

    asyncio.run(run())


def test_the_cache_drops_a_model_by_name(card: list[str]) -> None:
    async def run() -> None:
        await remove()
        assert any(key[0] == "objectclear" for key in main.model_cache.cache._cache)
        await main.model_cache.drop("objectclear")
        assert not any(key[0] == "objectclear" for key in main.model_cache.cache._cache)

    asyncio.run(run())
