"""FL-823: the generative edit task, with a fake model in place of Qwen-Image-2.1."""

import base64
import io
import json
from typing import Any

import numpy as np
import pytest
from fastapi.testclient import TestClient
from PIL import Image
from pydantic import ValidationError
from pytest_mock import MockerFixture

from frameleaf_ml.models import generative_edit as ge
from frameleaf_ml.models.base import ModelUnavailableError
from frameleaf_ml.models.generative_edit import GenerativeEditParams, run_edit

RED = (200, 30, 30)


class FakeModel:
    """Answers every request with a red picture of the size asked for, and keeps what it was asked."""

    def __init__(self) -> None:
        self.calls: list[dict[str, Any]] = []

    def __call__(
        self, prompt: str, images: list[Image.Image], width: int, height: int, steps: int, seed: int
    ) -> Image.Image:
        self.calls.append({"prompt": prompt, "images": images, "width": width, "height": height, "seed": seed})
        return Image.new("RGB", (width, height), RED)


def photo(width: int = 640, height: int = 480) -> Image.Image:
    rng = np.random.default_rng(7)
    return Image.fromarray(rng.integers(0, 255, (height, width, 3), dtype=np.uint8))


def params(**values: Any) -> GenerativeEditParams:
    return GenerativeEditParams.model_validate({"seed": 1, **values})


def pixels(image: Image.Image) -> np.ndarray:
    return np.asarray(image.convert("RGB"), dtype=np.int16)


def test_instruct_edits_the_whole_photo_at_its_size() -> None:
    fake = FakeModel()
    result = run_edit(fake, photo(), params(mode="instruct", prompt="Remove the cars"))

    assert result.size == (640, 480)
    assert pixels(result)[240, 320].tolist() == list(RED)
    assert fake.calls[0]["prompt"] == "Remove the cars"
    assert (fake.calls[0]["width"], fake.calls[0]["height"]) == (640, 480)


def test_a_large_photo_is_generated_within_four_megapixels() -> None:
    fake = FakeModel()
    result = run_edit(fake, photo(4000, 3000), params(mode="relight", prompt="golden hour"))

    call = fake.calls[0]
    assert result.size == (4000, 3000)
    assert call["width"] * call["height"] <= ge.MAX_PIXELS
    assert call["width"] % 32 == 0 and call["height"] % 32 == 0
    assert "golden hour" in call["prompt"]


def test_a_mask_changes_only_its_pixels_and_sends_the_region_at_full_detail() -> None:
    original = photo(2400, 1800)
    mask = Image.new("L", original.size, 0)
    mask.paste(255, (1000, 800, 1200, 1000))
    fake = FakeModel()

    result = run_edit(fake, original, params(mode="sky", prompt="a stormy sky"), mask)

    before, after = pixels(original), pixels(result)
    inside = np.asarray(mask) == 255
    assert (after[inside] == RED).all()
    assert (after[~inside] == before[~inside]).all()
    # The region plus its margin, not the whole photo scaled down.
    assert fake.calls[0]["width"] < 600 and fake.calls[0]["height"] < 600


def test_an_empty_mask_returns_the_photo_untouched() -> None:
    original = photo()
    fake = FakeModel()

    result = run_edit(fake, original, params(mode="instruct", prompt="x"), Image.new("L", original.size, 0))

    assert (pixels(result) == pixels(original)).all()
    assert fake.calls == []


@pytest.mark.parametrize(("aspect", "size"), [("16:9", (853, 480)), ("1:1", (640, 640)), ("9:16", (640, 1138))])
def test_extend_to_an_aspect_keeps_every_original_pixel(aspect: str, size: tuple[int, int]) -> None:
    original = photo()
    canvas_width, canvas_height, left, top = ge.extend_canvas(original, ge.ExtendParams(aspect=aspect))

    result = run_edit(FakeModel(), original, params(mode="extend", extend={"aspect": aspect}))

    assert result.size == size == (canvas_width, canvas_height)
    aspect_w, aspect_h = (int(part) for part in aspect.split(":"))
    assert abs(result.width / result.height - aspect_w / aspect_h) < 0.005
    kept = pixels(result)[top : top + 480, left : left + 640]
    assert (kept == pixels(original)).all()


def test_extend_by_sides_adds_canvas_where_asked() -> None:
    original = photo()

    result = run_edit(FakeModel(), original, params(mode="extend", extend={"top": 0.5, "right": 0.25}))

    assert result.size == (800, 720)
    assert (pixels(result)[240:, :640] == pixels(original)).all()
    assert pixels(result)[10, 700].tolist() == list(RED)


def test_transfer_changes_nothing_outside_the_blend_region() -> None:
    scene = photo(800, 600)
    reference = Image.new("RGB", (300, 400), (20, 200, 20))
    subject = Image.new("L", reference.size, 0)
    subject.paste(255, (100, 50, 200, 350))
    fake = FakeModel()

    result = run_edit(
        fake, scene, params(mode="transfer", prompt="dog", placement=[0.5, 0.5, 0.25, 0.25]), None, reference, subject
    )

    assert result.size == scene.size
    box = (400, 300, 600, 450)
    pad = (30, 23)  # BLEND_MARGIN of the box
    region = np.zeros((600, 800), dtype=bool)
    region[box[1] - pad[1] : box[3] + pad[1], box[0] - pad[0] : box[2] + pad[0]] = True
    assert (pixels(result)[~region] == pixels(scene)[~region]).all()
    # The middle of the blend region carries the model's picture.
    assert pixels(result)[400, 500].tolist() == list(RED)
    # The reference reaches the model first; the scene with the subject placed in it comes last.
    images = fake.calls[0]["images"]
    assert len(images) == 2 and images[0].size == reference.size
    assert "dog" in fake.calls[0]["prompt"]


def test_place_subject_fits_the_cut_out_inside_the_box() -> None:
    scene = Image.new("RGB", (800, 600), (0, 0, 0))
    reference = Image.new("RGB", (300, 400), (20, 200, 20))
    subject = Image.new("L", reference.size, 0)
    subject.paste(255, (100, 50, 200, 350))

    composite, blend = ge.place_subject(scene, reference, subject, [0.5, 0.5, 0.25, 0.25])

    green = np.argwhere((pixels(composite) == (20, 200, 20)).all(axis=2))
    top, left = green.min(axis=0)
    bottom, right = green.max(axis=0)
    assert 400 <= left and right < 600 and 300 <= top and bottom < 450
    assert bottom == 449  # standing on the box's bottom edge
    assert np.asarray(blend)[0, 0] == 0 and np.asarray(blend)[375, 500] == 255


def test_prompts_lose_control_and_format_characters() -> None:
    fake = FakeModel()

    run_edit(fake, photo(), params(mode="instruct", prompt="Remove​ the\x00 cars‮\n\nplease"))

    assert fake.calls[0]["prompt"] == "Remove the cars please"


def test_mode_presets_fill_in_when_no_words_are_given() -> None:
    fake = FakeModel()

    run_edit(fake, photo(), params(mode="sky"))

    assert fake.calls[0]["prompt"].startswith("Replace the sky with a clear blue sky.")


@pytest.mark.parametrize(
    "bad",
    [
        {"mode": "instruct", "prompt": "  "},
        {"mode": "extend"},
        {"mode": "extend", "extend": {"aspect": "16:9", "top": 0.2}},
        {"mode": "instruct", "prompt": "x", "extend": {"top": 0.2}},
        {"mode": "transfer"},
        {"mode": "transfer", "placement": [0.8, 0.8, 0.5, 0.5]},
        {"mode": "paint", "prompt": "x"},
        {"mode": "instruct", "prompt": "x", "maxEdge": 4096},
        {"mode": "instruct", "prompt": "x", "strength": 0.5},
    ],
)
def test_bad_params_are_refused(bad: dict[str, Any]) -> None:
    with pytest.raises(ValidationError):
        GenerativeEditParams.model_validate(bad)


def test_working_size_keeps_the_shape_in_steps_of_32() -> None:
    assert ge.working_size(1024, 768) == (1024, 768)
    assert ge.working_size(6000, 4000, 2048) == (2048, 1344)
    assert ge.working_size(4000, 4000) == (2048, 2048)


@pytest.mark.parametrize(
    ("vram", "memory", "reason"),
    [(None, 65_536, "no-gpu"), (12_288, 65_536, "below-vram-floor"), (16_303, 16_384, "below-memory-floor")],
)
def test_hosts_below_the_floor_report_the_task_unavailable(
    mocker: MockerFixture, vram: int | None, memory: int, reason: str
) -> None:
    mocker.patch.object(ge, "_vram_mb", return_value=vram)
    mocker.patch.object(ge, "host_memory_mb", return_value=memory)
    mocker.patch("frameleaf_ml.models.generative_edit.importlib.util.find_spec", return_value=object())
    ge.generative_edit_status.cache_clear()
    try:
        status = ge.generative_edit_status()
    finally:
        ge.generative_edit_status.cache_clear()

    assert status["available"] is False and status["reason"] == reason
    assert status["model"] == "qwen-image-2.1" and status["vramFloorMb"] == ge.VRAM_FLOOR_MB


def test_a_16_gb_card_with_32_gb_of_memory_offers_the_task(mocker: MockerFixture) -> None:
    mocker.patch.object(ge, "_vram_mb", return_value=16_303)
    mocker.patch.object(ge, "host_memory_mb", return_value=31_900)
    mocker.patch("frameleaf_ml.models.generative_edit.importlib.util.find_spec", return_value=object())
    ge.generative_edit_status.cache_clear()
    try:
        assert ge.generative_edit_status()["available"] is True
    finally:
        ge.generative_edit_status.cache_clear()


def test_a_wrong_weight_file_is_refused_and_removed(tmp_path: Any, mocker: MockerFixture) -> None:
    model = ge.GenerativeEditModel("qwen-image-2.1", cache_dir=tmp_path)

    def fake_download(repo: str, **kwargs: Any) -> None:
        assert repo == "qwen-image-2.1" and kwargs["revision"] == ge.REVISION
        for path, _ in ge.WEIGHTS:
            (tmp_path / path).parent.mkdir(parents=True, exist_ok=True)
            (tmp_path / path).write_bytes(b"not the model")

    mocker.patch.object(model, "_download_from_source", side_effect=fake_download)

    with pytest.raises(ModelUnavailableError, match="checksum"):
        model._download()
    assert not (tmp_path / ge.WEIGHTS[0][0]).exists()


def png(image: Image.Image) -> bytes:
    buffer = io.BytesIO()
    image.save(buffer, format="PNG")
    return buffer.getvalue()


def test_capabilities_report_the_generative_edit_task(deployed_app: TestClient, mocker: MockerFixture) -> None:
    status = {"available": False, "model": "qwen-image-2.1", "reason": "no-gpu"}
    mocker.patch.object(ge, "generative_edit_status", return_value=status)

    body = deployed_app.get("http://localhost:3003/capabilities").json()

    assert body["tasks"]["generative-edit"] == status


def test_the_endpoint_refuses_a_host_below_the_floor(deployed_app: TestClient, mocker: MockerFixture) -> None:
    mocker.patch.object(ge, "generative_edit_status", return_value={"available": False, "reason": "below-vram-floor"})

    response = deployed_app.post(
        "http://localhost:3003/generative-edit",
        data={"params": json.dumps({"mode": "instruct", "prompt": "Remove the cars"})},
        files={"image": png(photo())},
    )

    assert response.status_code == 422
    assert response.json() == {"detail": "generative_edit_unavailable", "reason": "below-vram-floor"}


def test_the_endpoint_answers_a_png_of_the_edit(deployed_app: TestClient, mocker: MockerFixture) -> None:
    mocker.patch.object(ge, "generative_edit_status", return_value={"available": True})
    fake = FakeModel()

    def pipeline(**kwargs: Any) -> Any:
        image = fake(kwargs["prompt"], kwargs["image"], kwargs["width"], kwargs["height"], 0, 0)
        return type("Result", (), {"images": [image]})()

    mocker.patch.object(ge.GenerativeEditModel, "cached", True)
    mocker.patch.object(ge.GenerativeEditModel, "_load", return_value=pipeline)

    response = deployed_app.post(
        "http://localhost:3003/generative-edit",
        data={"params": json.dumps({"mode": "extend", "seed": 42, "extend": {"aspect": "1:1"}})},
        files={"image": png(photo())},
    )

    assert response.status_code == 200, response.text
    body = response.json()
    assert body["seed"] == 42 and body["model"] == "qwen-image-2.1"
    assert (body["width"], body["height"]) == (640, 640)
    assert Image.open(io.BytesIO(base64.b64decode(body["png"]))).size == (640, 640)


def test_the_endpoint_refuses_bad_params(deployed_app: TestClient) -> None:
    response = deployed_app.post(
        "http://localhost:3003/generative-edit",
        data={"params": json.dumps({"mode": "transfer", "prompt": "dog"})},
        files={"image": png(photo())},
    )

    assert response.status_code == 400


def test_the_endpoint_refuses_an_oversized_picture_before_decoding_it(
    deployed_app: TestClient, mocker: MockerFixture
) -> None:
    mocker.patch.object(ge, "generative_edit_status", return_value={"available": True})
    decode = mocker.patch("frameleaf_ml.main.decode_pil")

    response = deployed_app.post(
        "http://localhost:3003/generative-edit",
        data={"params": json.dumps({"mode": "instruct", "prompt": "x"})},
        files={"image": png(photo()), "reference": png(Image.new("L", (ge.MAX_INPUT_EDGE + 1, 1)))},
    )

    assert response.status_code == 400
    assert "reference" in response.json()["detail"]
    decode.assert_not_called()


def test_load_passes_local_files_only_and_use_safetensors(tmp_path: Any, mocker: MockerFixture) -> None:
    import sys
    from types import SimpleNamespace

    fake_pipeline = mocker.Mock()
    from_pretrained = mocker.Mock(return_value=fake_pipeline)
    fake_diffusers = SimpleNamespace(QwenImage21Pipeline=SimpleNamespace(from_pretrained=from_pretrained))
    fake_hooks = SimpleNamespace(apply_layerwise_casting=mocker.Mock())
    mocker.patch.dict(sys.modules, {"diffusers": fake_diffusers, "diffusers.hooks": fake_hooks})
    mocker.patch.object(ge, "_vram_mb", return_value=ge.FULL_PRECISION_VRAM_MB)
    mocker.patch("torch.cuda.is_available", return_value=False)
    mocker.patch.object(ge, "_mps_available", return_value=False)

    model = ge.GenerativeEditModel("qwen-image-2.1", cache_dir=tmp_path)
    loaded = model._load()

    assert loaded is fake_pipeline
    assert from_pretrained.call_args.kwargs["local_files_only"] is True
    assert from_pretrained.call_args.kwargs["use_safetensors"] is True


def test_the_endpoint_refuses_oversized_upload_and_decompression_bomb(
    deployed_app: TestClient, mocker: MockerFixture
) -> None:
    from frameleaf_ml import main

    mocker.patch.object(ge, "generative_edit_status", return_value={"available": True})
    mocker.patch.object(main, "MAX_GENERATIVE_EDIT_IMAGE_BYTES", 64)

    too_large = deployed_app.post(
        "http://localhost:3003/generative-edit",
        data={"params": json.dumps({"mode": "instruct", "prompt": "x"})},
        files={"image": b"x" * 128},
    )
    assert too_large.status_code == 413

    mocker.patch.object(main, "MAX_GENERATIVE_EDIT_IMAGE_BYTES", 64 * 1024 * 1024)
    mocker.patch.object(main, "MAX_IMAGE_PIXELS", 100)
    bomb = deployed_app.post(
        "http://localhost:3003/generative-edit",
        data={"params": json.dumps({"mode": "instruct", "prompt": "x"})},
        files={"image": png(photo(20, 20))},
    )
    assert bomb.status_code == 413
