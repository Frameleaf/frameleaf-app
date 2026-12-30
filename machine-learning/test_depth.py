"""Frame photo depth maps: the `depth-estimation` task with a tiny stand-in for Depth Anything V2 Small."""

import base64
import hashlib
import io
import json
import time
from pathlib import Path
from typing import Any
from unittest import mock

import numpy as np
import onnx
import pytest
from fastapi.testclient import TestClient
from onnx import TensorProto, helper
from PIL import Image
from pytest_mock import MockerFixture

from frameleaf_ml.models import get_model_class
from frameleaf_ml.models.base import ModelUnavailableError
from frameleaf_ml.models.constants import DEPTH_MODEL_ALIAS, get_depth_model_file
from frameleaf_ml.models.depth import OUTPUT_LONG_EDGE, DepthEstimationModel
from frameleaf_ml.schemas import ModelTask, ModelType, validate_options

SIZE = 14


def tiny_depth_onnx(path: Path, size: int = SIZE, *, fp16: bool = False) -> Path:
    """Stand-in ONNX depth model: takes `image` (1, 3, H, W) and returns mean across channels as (1, H, W)."""
    dtype = TensorProto.FLOAT16 if fp16 else TensorProto.FLOAT
    image = helper.make_tensor_value_info("image", dtype, [1, 3, size, size])
    depth = helper.make_tensor_value_info("depth", dtype, [1, size, size])
    axes = helper.make_tensor("axes", TensorProto.INT64, [1], [1])
    nodes = [
        helper.make_node("Constant", [], ["axes"], value=axes),
        helper.make_node("ReduceMean", ["image", "axes"], ["depth"], keepdims=0),
    ]
    graph = helper.make_graph(nodes, "tiny-depth-v2-small", [image], [depth])
    model = helper.make_model(graph, opset_imports=[helper.make_opsetid("", 18)])
    model.ir_version = 9
    onnx.checker.check_model(model)
    path.parent.mkdir(parents=True, exist_ok=True)
    onnx.save(model, path)
    return path


def png_bytes(image: Image.Image) -> bytes:
    buffer = io.BytesIO()
    image.save(buffer, format="PNG")
    return buffer.getvalue()


def decode_depth(result: dict[str, Any]) -> Image.Image:
    return Image.open(io.BytesIO(base64.b64decode(result["png"])))


@pytest.fixture
def model(tmp_path: Path) -> DepthEstimationModel:
    sut = DepthEstimationModel(DEPTH_MODEL_ALIAS, cache_dir=tmp_path)
    tiny_depth_onnx(sut.model_path, fp16=False)
    sut.load()
    return sut


class TestDepthEstimationModel:
    def test_routes_depth_estimation_task(self) -> None:
        assert (
            get_model_class("depth-anything-v2-small", ModelType.VISUAL, ModelTask.DEPTH_ESTIMATION)
            is DepthEstimationModel
        )

    def test_depth_model_is_registered_in_constants(self) -> None:
        source = get_depth_model_file("depth-anything-v2-small")
        assert source is not None
        assert source.repo == "depth-anything-v2-small"
        assert source.version == "depth-anything-v2-small-fp16-v1"
        assert get_depth_model_file("frameleaf-depth") == source

    def test_options_validation(self) -> None:
        assert validate_options(ModelTask.DEPTH_ESTIMATION, ModelType.VISUAL, {}) == {}
        with pytest.raises(Exception):
            validate_options(ModelTask.DEPTH_ESTIMATION, ModelType.VISUAL, {"unknownOption": 1})

    def test_returns_256px_long_edge_8bit_png_for_landscape_and_portrait(self, model: DepthEstimationModel) -> None:
        # Landscape 4:3 -> 256 x 192
        grad_x = np.linspace(0, 255, 400, dtype=np.uint8)
        landscape = Image.fromarray(np.tile(grad_x, (300, 1))[:, :, None].repeat(3, axis=2), mode="RGB")
        res_l = model.predict(landscape)
        assert (res_l["width"], res_l["height"]) == (OUTPUT_LONG_EDGE, 192)
        assert res_l["modelVersion"] == "depth-anything-v2-small-fp16-v1"
        img_l = decode_depth(res_l)
        assert img_l.mode == "L"
        assert img_l.size == (256, 192)
        arr_l = np.asarray(img_l)
        assert arr_l.min() == 0 and arr_l.max() == 255

        # Portrait 3:4 -> 192 x 256
        portrait = landscape.transpose(Image.Transpose.ROTATE_90)
        res_p = model.predict(portrait)
        assert (res_p["width"], res_p["height"]) == (192, OUTPUT_LONG_EDGE)
        img_p = decode_depth(res_p)
        assert img_p.mode == "L"
        assert img_p.size == (192, 256)

    def test_handles_fp16_onnx_export(self, tmp_path: Path) -> None:
        sut = DepthEstimationModel(DEPTH_MODEL_ALIAS, cache_dir=tmp_path)
        tiny_depth_onnx(sut.model_path, fp16=True)
        sut.load()
        assert sut.input_dtype == np.dtype(np.float16)
        grad = np.linspace(0, 255, 64, dtype=np.uint8)
        img = Image.fromarray(np.tile(grad, (64, 1))[:, :, None].repeat(3, axis=2), mode="RGB")
        result = sut.predict(img)
        assert (result["width"], result["height"]) == (256, 256)
        assert decode_depth(result).mode == "L"

    def test_handles_flat_constant_image_without_nan(self, model: DepthEstimationModel) -> None:
        flat = Image.new("RGB", (200, 100), (120, 120, 120))
        result = model.predict(flat)
        arr = np.asarray(decode_depth(result))
        assert arr.shape == (128, 256)
        assert int(arr.min()) == 128 and int(arr.max()) == 128

    def test_cpu_benchmark_under_400ms(self, model: DepthEstimationModel) -> None:
        photo = Image.new("RGB", (1440, 1080), (80, 140, 200))
        # Warm up once
        model.predict(photo)
        start = time.perf_counter()
        result = model.predict(photo)
        elapsed_ms = (time.perf_counter() - start) * 1000.0
        assert (result["width"], result["height"]) == (256, 192)
        assert elapsed_ms < 400.0, f"Depth map generation took {elapsed_ms:.1f} ms (>= 400 ms budget)"


class TestDepthEstimationDownload:
    def test_downloads_from_model_mirror_and_verifies_checksum(
        self, tmp_path: Path, mocker: MockerFixture
    ) -> None:
        sut = DepthEstimationModel(DEPTH_MODEL_ALIAS, cache_dir=tmp_path)
        content = b"depth-anything-v2-small-fp16"
        mocker.patch(
            "frameleaf_ml.models.depth.get_depth_model_file",
            return_value=mock.Mock(
                repo="depth-anything-v2-small",
                sha256=hashlib.sha256(content).hexdigest(),
                version="depth-anything-v2-small-fp16-v1",
            ),
        )

        def fake_download(repo: str, **kwargs: Any) -> None:
            assert repo == "depth-anything-v2-small"
            assert kwargs["allow_patterns"] == ["visual/*"]
            sut.model_path.parent.mkdir(parents=True)
            sut.model_path.write_bytes(content)

        mocker.patch.object(sut, "_download_from_source", side_effect=fake_download)
        sut.download()
        assert sut.model_path == tmp_path / "visual" / "model.onnx"
        assert sut.model_path.read_bytes() == content

    def test_rejects_checksum_mismatch(self, tmp_path: Path, mocker: MockerFixture) -> None:
        sut = DepthEstimationModel(DEPTH_MODEL_ALIAS, cache_dir=tmp_path)
        mocker.patch(
            "frameleaf_ml.models.depth.get_depth_model_file",
            return_value=mock.Mock(
                repo="depth-anything-v2-small",
                sha256="0" * 64,
                version="depth-anything-v2-small-fp16-v1",
            ),
        )

        def fake_download(repo: str, **kwargs: Any) -> None:
            sut.model_path.parent.mkdir(parents=True)
            sut.model_path.write_bytes(b"corrupt")

        mocker.patch.object(sut, "_download_from_source", side_effect=fake_download)
        with pytest.raises(ModelUnavailableError, match="checksum"):
            sut.download()
        assert not sut.model_path.exists()

    def test_rejects_unknown_model(self, tmp_path: Path) -> None:
        unknown = DepthEstimationModel("not-a-depth-model", cache_dir=tmp_path / "other")
        with pytest.raises(ModelUnavailableError, match="not a depth estimation model"):
            unknown.download()


class TestDepthPredictEndpoint:
    def test_predict_route_returns_depth_png(
        self, deployed_app: TestClient, model: DepthEstimationModel, mocker: MockerFixture
    ) -> None:
        mocker.patch("frameleaf_ml.main.model_cache.get", return_value=model)
        entries = {"depth-estimation": {"visual": {"modelName": DEPTH_MODEL_ALIAS, "options": {}}}}
        photo = Image.new("RGB", (320, 240), (30, 60, 90))
        response = deployed_app.post(
            "/predict",
            data={"entries": json.dumps(entries)},
            files={"image": ("photo.png", png_bytes(photo), "image/png")},
        )
        assert response.status_code == 200
        body = response.json()
        assert "depth-estimation" in body
        payload = body["depth-estimation"]
        assert payload["width"] == 256
        assert payload["height"] == 192
        assert payload["modelVersion"] == "depth-anything-v2-small-fp16-v1"
        assert decode_depth(payload).mode == "L"
