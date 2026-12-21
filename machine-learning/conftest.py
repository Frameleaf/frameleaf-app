"""Shared pytest fixtures for Frameleaf ML unit, session, and integration tests."""

from __future__ import annotations

import json
from collections.abc import Callable, Iterator
from pathlib import Path
from types import SimpleNamespace
from typing import Any
from unittest import mock

import pytest
from fastapi.testclient import TestClient
from PIL import Image

from frameleaf_ml.config import log
from frameleaf_ml.main import app


@pytest.fixture
def pil_image() -> Image.Image:
    return Image.new("RGB", (600, 800))


@pytest.fixture
def mock_get_model() -> Iterator[mock.Mock]:
    with mock.patch("frameleaf_ml.models.cache.from_model_type", autospec=True) as mocked:
        yield mocked


@pytest.fixture(autouse=True)
def isolated_thread_pool() -> Iterator[None]:
    """Reset module-level executors around each test to model a fresh worker process."""
    with mock.patch("frameleaf_ml.main.thread_pool", None), mock.patch("frameleaf_ml.main.load_pool", None):
        yield


@pytest.fixture
def deployed_app() -> Iterator[TestClient]:
    with TestClient(app) as client:
        yield client


@pytest.fixture(scope="session")
def responses() -> dict[str, Any]:
    with Path("responses.json").open(encoding="utf-8") as stream:
        payload: dict[str, Any] = json.load(stream)
    return payload


@pytest.fixture(scope="session")
def clip_model_cfg() -> dict[str, Any]:
    return {
        "embed_dim": 512,
        "vision_cfg": {"image_size": 224, "layers": 12, "width": 768, "patch_size": 32},
        "text_cfg": {"context_length": 77, "vocab_size": 49408, "width": 512, "heads": 8, "layers": 12},
    }


@pytest.fixture(scope="session")
def clip_preprocess_cfg() -> dict[str, Any]:
    return {
        "size": [224, 224],
        "mode": "RGB",
        "mean": [0.48145466, 0.4578275, 0.40821073],
        "std": [0.26862954, 0.26130258, 0.27577711],
        "interpolation": "bicubic",
        "resize_mode": "shortest",
        "fill_color": 0,
    }


@pytest.fixture(scope="session")
def clip_tokenizer_cfg() -> dict[str, Any]:
    return {
        "add_prefix_space": False,
        "added_tokens_decoder": {
            "49406": {
                "content": "<|startoftext|>",
                "lstrip": False,
                "normalized": True,
                "rstrip": False,
                "single_word": False,
                "special": True,
            },
            "49407": {
                "content": "<|endoftext|>",
                "lstrip": False,
                "normalized": True,
                "rstrip": False,
                "single_word": False,
                "special": True,
            },
        },
        "bos_token": "<|startoftext|>",
        "clean_up_tokenization_spaces": True,
        "do_lower_case": True,
        "eos_token": "<|endoftext|>",
        "errors": "replace",
        "model_max_length": 77,
        "pad_token": "<|endoftext|>",
        "tokenizer_class": "CLIPTokenizer",
        "unk_token": "<|endoftext|>",
    }


@pytest.fixture(scope="function")
def providers(request: pytest.FixtureRequest) -> Iterator[list[str]]:
    marker = request.node.get_closest_marker("providers")
    if marker is None:
        raise ValueError("Missing marker 'providers'")
    provider_list: list[str] = marker.args[0]
    with mock.patch("frameleaf_ml.sessions.ort.ort.get_available_providers", return_value=provider_list):
        yield provider_list


@pytest.fixture(scope="function")
def ort_pybind() -> Iterator[mock.Mock]:
    with mock.patch("frameleaf_ml.sessions.ort.ort.capi._pybind_state") as mocked:
        yield mocked


@pytest.fixture(scope="function")
def ov_device_ids(request: pytest.FixtureRequest, ort_pybind: mock.Mock) -> mock.Mock:
    marker = request.node.get_closest_marker("ov_device_ids")
    if marker is None:
        raise ValueError("Missing marker 'ov_device_ids'")
    ort_pybind.get_available_openvino_device_ids.return_value = marker.args[0]
    return ort_pybind


@pytest.fixture(scope="function")
def ort_session() -> Iterator[mock.Mock]:
    with mock.patch("frameleaf_ml.sessions.ort.ort.InferenceSession") as mocked:
        yield mocked


@pytest.fixture(scope="function")
def stub_session() -> Callable[..., mock.Mock]:
    def _build(shape: tuple[Any, ...], outputs: Any = None, name: str = "input.1") -> mock.Mock:
        session = mock.Mock()
        session.get_inputs.return_value = [SimpleNamespace(name=name, shape=shape)]
        if outputs is not None:
            session.run.return_value = outputs
        return session

    return _build


@pytest.fixture(scope="function")
def rmtree() -> Iterator[mock.Mock]:
    with mock.patch("frameleaf_ml.models.base.rmtree", autospec=True) as mocked:
        mocked.avoids_symlink_attacks = True
        yield mocked


@pytest.fixture(scope="function")
def path() -> Iterator[mock.Mock]:
    mock_path = mock.MagicMock()
    mock_path.exists.return_value = True
    mock_path.is_dir.return_value = True
    mock_path.is_file.return_value = True
    mock_path.with_suffix.return_value = mock_path
    mock_path.return_value = mock_path

    with mock.patch("frameleaf_ml.models.base.Path", return_value=mock_path) as mocked:
        yield mocked


@pytest.fixture(scope="function")
def info() -> Iterator[mock.Mock]:
    with mock.patch.object(log, "info") as mocked:
        yield mocked


@pytest.fixture(scope="function")
def warning() -> Iterator[mock.Mock]:
    with mock.patch.object(log, "warning") as mocked:
        yield mocked


@pytest.fixture(scope="function")
def exception() -> Iterator[mock.Mock]:
    with mock.patch.object(log, "exception") as mocked:
        yield mocked


@pytest.fixture(scope="function")
def snapshot_download() -> Iterator[mock.Mock]:
    with mock.patch("frameleaf_ml.models.base.snapshot_download") as mocked:
        yield mocked


@pytest.fixture
def synthetic_clip_cache(tmp_path: Path) -> tuple[str, Path, dict[str, str]]:
    import numpy as np
    import onnx
    from onnx import TensorProto, helper, numpy_helper
    from tokenizers import Tokenizer, models, pre_tokenizers

    from frameleaf_ml.staging import RECEIPT, cache_hashes

    model_name = "ViT-B-32__openai"
    cache_root = tmp_path / "cache" / "clip" / model_name
    textual_dir = cache_root / "textual"
    textual_dir.mkdir(parents=True)

    weights = numpy_helper.from_array(np.ones((4, 2), dtype=np.float32), name="weights")
    graph = helper.make_graph(
        [
            helper.make_node("Cast", ["text"], ["float"], to=TensorProto.FLOAT),
            helper.make_node("MatMul", ["float", "weights"], ["embedding"]),
        ],
        "synthetic-clip",
        [helper.make_tensor_value_info("text", TensorProto.INT32, [1, 4])],
        [helper.make_tensor_value_info("embedding", TensorProto.FLOAT, [1, 2])],
        [weights],
    )
    onnx.save(
        helper.make_model(graph, opset_imports=[helper.make_opsetid("", 17)], ir_version=9),
        textual_dir / "model.onnx",
    )

    tokenizer = Tokenizer(models.WordLevel({"<pad>": 0, "<unk>": 1, "frameleaf": 2, "fixture": 3}, unk_token="<unk>"))
    tokenizer.pre_tokenizer = pre_tokenizers.Whitespace()
    tokenizer.save(str(textual_dir / "tokenizer.json"))
    (textual_dir / "tokenizer_config.json").write_text(json.dumps({"pad_token": "<pad>"}), encoding="utf-8")
    (cache_root / "config.json").write_text(json.dumps({"text_cfg": {"context_length": 4}}), encoding="utf-8")

    hashes = cache_hashes(cache_root)
    (cache_root / RECEIPT).write_text(json.dumps(hashes), encoding="utf-8")
    return model_name, cache_root, hashes
