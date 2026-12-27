"""The text half of a search model as a phone gets it (FL-2464)."""

from __future__ import annotations

import asyncio
import json
from pathlib import Path
from typing import Any

import numpy as np
import onnx
import onnxruntime as ort
import pytest
from fastapi.testclient import TestClient
from onnx import TensorProto, helper, numpy_helper

from frameleaf_ml import main
from frameleaf_ml.config import settings
from frameleaf_ml.nas_app import app, phone_model_file
from frameleaf_ml.phone_model import PhoneModelError, prepare_phone_model

MODEL = "ViT-B-32__openai"
CONTEXT, WIDTH, LAYERS = 4, 32, 2


def text_model() -> onnx.ModelProto:
    """The weights, names and operations of a published text model, with far smaller sizes and no real attention."""
    random = np.random.default_rng(1)
    weights: list[TensorProto] = []
    nodes = []

    def weight(name: str, *shape: int) -> str:
        weights.append(numpy_helper.from_array(random.normal(0, 0.2, shape).astype(np.float32), name))
        return name

    def step(kind: str, *inputs: str, **attributes: Any) -> str:
        output = f"value{len(nodes)}"
        if kind == "LayerNormalization":
            attributes["epsilon"] = 1e-5
        nodes.append(helper.make_node(kind, list(inputs), [output], **attributes))
        return output

    value = step("Gather", weight("token_embedding.weight", 60, WIDTH), "text")
    value = step("Add", value, weight("onnx::Add_1", CONTEXT, WIDTH))
    for layer in range(LAYERS):
        at = f"transformer.resblocks.{layer}"
        kept = value
        value = step("LayerNormalization", value, weight(f"{at}.ln_1.weight", WIDTH), weight(f"{at}.ln_1.bias", WIDTH))
        value = step("MatMul", value, weight(f"onnx::MatMul_{layer}1", WIDTH, 3 * WIDTH))
        value = step("Softmax", step("Add", weight(f"{at}.attn.in_proj_bias", 3 * WIDTH), value))
        value = step("Slice", value, "start", "end", "axis")
        out = weight(f"{at}.attn.out_proj.weight", WIDTH, WIDTH), weight(f"{at}.attn.out_proj.bias", WIDTH)
        value = step("Add", step("MatMul", value, out[0]), out[1])
        value = step("Add", kept, value)
        kept = value
        value = step("LayerNormalization", value, weight(f"{at}.ln_2.weight", WIDTH), weight(f"{at}.ln_2.bias", WIDTH))
        value = step("MatMul", value, weight(f"onnx::MatMul_{layer}2", WIDTH, 4 * WIDTH))
        value = step("Erf", step("Add", weight(f"{at}.mlp.c_fc.bias", 4 * WIDTH), value))
        value = step("MatMul", value, weight(f"onnx::MatMul_{layer}3", 4 * WIDTH, WIDTH))
        value = step("Add", kept, step("Add", weight(f"{at}.mlp.c_proj.bias", WIDTH), value))
    value = step("LayerNormalization", value, weight("ln_final.weight", WIDTH), weight("ln_final.bias", WIDTH))
    nodes.append(helper.make_node("MatMul", [value, weight("text_projection", WIDTH, WIDTH)], ["embedding"]))
    for name, number in (("start", 0), ("end", WIDTH), ("axis", 2)):
        nodes.insert(0, helper.make_node("Constant", [], [name], value_ints=[number]))
    graph = helper.make_graph(
        nodes,
        "text",
        [helper.make_tensor_value_info("text", TensorProto.INT32, [1, CONTEXT])],
        [helper.make_tensor_value_info("embedding", TensorProto.FLOAT, [1, CONTEXT, WIDTH])],
        weights,
    )
    return helper.make_model(graph, opset_imports=[helper.make_opsetid("", 19)], ir_version=9)


@pytest.fixture
def cache(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Path:
    monkeypatch.setattr(settings, "cache_folder", tmp_path)
    folder = tmp_path / "clip" / MODEL
    (folder / "textual").mkdir(parents=True)
    onnx.save(text_model(), folder / "textual" / "model.onnx")
    (folder / "textual" / "tokenizer.json").write_text("{}")
    (folder / "textual" / "tokenizer_config.json").write_text('{"pad_token": "<pad>"}')
    (folder / "config.json").write_text(json.dumps({"text_cfg": {"heads": 4, "context_length": CONTEXT}}))
    return tmp_path


def run(path: Path) -> Any:
    session = ort.InferenceSession(path, providers=["CPUExecutionProvider"])
    return session.run(None, {"text": np.array([[1, 5, 40, 59]], dtype=np.int32)})[0]


def test_answers_like_the_full_size_model(cache: Path) -> None:
    prepare_phone_model(MODEL)
    full, phone = (
        run(cache / "clip" / MODEL / "textual" / "model.onnx"),
        run(cache / "phone-search" / MODEL / "model.onnx"),
    )
    assert np.abs(full - phone).max() < 0.02 * np.abs(full).max()


def test_config_says_where_each_weight_is(cache: Path) -> None:
    prepare_phone_model(MODEL)
    folder = cache / "phone-search" / MODEL
    config = json.loads((folder / "config.json").read_text())
    del config["epsilon"], config["format"]
    weights = config.pop("weights")
    assert config == {
        "context": CONTEXT,
        "width": WIDTH,
        "heads": 4,
        "layers": LAYERS,
        "causal": True,
        "linearProjection": False,
        "canonicalize": False,
        "padding": "<pad>",
    }
    data = (folder / "model.data").read_bytes()
    originals = {item.name: numpy_helper.to_array(item) for item in text_model().graph.initializer}
    for name, original in {
        "tokens": "token_embedding.weight",
        "positions": "onnx::Add_1",
        "1.attention.in.weight": "onnx::MatMul_11",
        "1.mlp.out.weight": "onnx::MatMul_13",
        "0.norm2.bias": "transformer.resblocks.0.ln_2.bias",
        "projection.weight": "text_projection",
    }.items():
        weight = weights[name]
        count = int(np.prod(weight["shape"]))
        values = np.frombuffer(data, "<f2" if weight["half"] else "<f4", count, weight["offset"])
        assert np.allclose(values.reshape(weight["shape"]), originals[original], atol=1e-3)


def test_made_once_and_again_for_other_files(cache: Path) -> None:
    first = prepare_phone_model(MODEL)
    data = cache / "phone-search" / MODEL / "model.data"
    made = data.stat().st_mtime_ns
    assert prepare_phone_model(MODEL) == first
    assert data.stat().st_mtime_ns == made
    data.write_bytes(b"cut short")
    assert prepare_phone_model(MODEL) == first
    assert data.stat().st_size == next(file["size"] for file in first if file["name"] == "model.data")


def test_refuses_other_models_and_layouts(cache: Path) -> None:
    with pytest.raises(PhoneModelError):
        prepare_phone_model("ViT-SO400M-16-SigLIP2-384__webli")
    path = cache / "clip" / MODEL / "textual" / "model.onnx"
    model = onnx.load(path)
    del model.graph.initializer[-1]
    onnx.save(model, path)
    with pytest.raises(PhoneModelError):
        prepare_phone_model(MODEL)
    assert not (cache / "phone-search" / MODEL).exists()


def test_endpoints(cache: Path) -> None:
    with TestClient(app) as client:
        assert client.get(f"/clip/phone-model/{MODEL}/model.data").status_code == 404
        assert client.post("/clip/phone-model", json={"modelName": "someone/else"}).status_code == 404
        files = client.post("/clip/phone-model", json={"modelName": MODEL}).json()["files"]
        assert [file["name"] for file in files] == ["config.json", "tokenizer.json", "model.onnx", "model.data"]
        for file in files:
            assert len(client.get(f"/clip/phone-model/{MODEL}/{file['name']}").content) == file["size"]
        assert client.get(f"/clip/phone-model/{MODEL}/files.json").status_code == 404
        assert client.get(f"/clip/phone-model/{MODEL}/..%2F..%2Fclip").status_code == 404


def test_a_download_counts_as_work_until_its_last_byte(cache: Path) -> None:
    prepare_phone_model(MODEL)
    active: list[int] = []

    async def receive() -> dict[str, Any]:
        await asyncio.Event().wait()
        return {}

    async def send(message: Any) -> None:
        active.append(main.active_requests)

    async def download() -> None:
        response = phone_model_file(MODEL, "model.data")
        await response({"type": "http", "method": "GET", "path": "/", "headers": []}, receive, send)

    before = main.active_requests
    asyncio.run(download())
    assert len(active) > 1 and set(active) == {before + 1}
    assert main.active_requests == before


def test_clears_what_a_stopped_worker_left(cache: Path) -> None:
    left = cache / "phone-search" / f".{MODEL}-abcd"
    left.mkdir(parents=True)
    prepare_phone_model(MODEL)
    assert not left.exists()
