"""Core unit and integration tests for Frameleaf ML configuration, models, sessions, cache, and HTTP endpoints."""

from __future__ import annotations

import asyncio
import hashlib
import json
import os
import re
import sys
import threading
import time
import weakref
from collections.abc import Callable
from concurrent.futures import ThreadPoolExecutor
from io import BytesIO
from pathlib import Path
from types import SimpleNamespace
from typing import Any
from unittest import mock

import httpx
import numpy as np
import onnxruntime as ort
import orjson
import pytest
from fastapi import HTTPException
from fastapi.testclient import TestClient
from huggingface_hub.errors import HfHubHTTPError, LocalEntryNotFoundError, RepositoryNotFoundError
from onnxruntime.capi.onnxruntime_pybind11_state import InvalidProtobuf
from PIL import Image
from pydantic import SecretStr, ValidationError
from pytest import MonkeyPatch
from pytest_mock import MockerFixture
from starlette.applications import Starlette
from starlette.middleware.base import BaseHTTPMiddleware
from starlette.responses import JSONResponse, PlainTextResponse
from starlette.routing import Route

from frameleaf_ml import hardware_report
from frameleaf_ml import main as ml_main
from frameleaf_ml.config import MaxBatchSize, Settings, log, model_source, settings
from frameleaf_ml.inference_executor import InferenceExecutor
from frameleaf_ml.main import BearerAuthMiddleware, load, preload_models, run
from frameleaf_ml.models.base import InferenceModel, ModelDownloadError, ModelUnavailableError
from frameleaf_ml.models.cache import ModelCache
from frameleaf_ml.models.clip.textual import MClipTextualEncoder, OpenClipTextualEncoder
from frameleaf_ml.models.clip.visual import OpenClipVisualEncoder
from frameleaf_ml.models.constants import _PADDLE_MODELS, get_model_source, get_ocr_model_file
from frameleaf_ml.models.facial_recognition._ops import ARCFACE_DST, align_face
from frameleaf_ml.models.facial_recognition.detection import FaceDetector
from frameleaf_ml.models.facial_recognition.recognition import FaceRecognizer
from frameleaf_ml.models.image_description import (
    IMAGE_DESCRIPTION_PROMPT,
    ImageDescriptionModel,
    openvino_genai_importable,
)
from frameleaf_ml.models.ocr.detection import TextDetector
from frameleaf_ml.models.ocr.recognition import TextRecognizer
from frameleaf_ml.schemas import (
    MAX_EXTERNAL_PROMPT_LENGTH,
    FaceDetectionOutput,
    ModelFormat,
    ModelPrecision,
    ModelSource,
    ModelTask,
    ModelType,
    validate_options,
)
from frameleaf_ml.sessions.ort import OrtSession, flush_denormals

_CLIP_MODEL = "ViT-B-32__openai"
_QWEN_MODEL = "Qwen/Qwen2.5-VL-3B-Instruct"
_PHI_MODEL = "microsoft/Phi-3.5-vision-instruct"
_FLORENCE_MODEL = "microsoft/Florence-2-base"
_NLLB_MODEL = "nllb-clip-base-siglip__mrl"
_MCLIP_MODEL = "XLM-Roberta-Large-Vit-B-32"


class SpyLock:
    """Context-manager stub that counts lock acquisitions and releases."""

    def __init__(self) -> None:
        self.enter = mock.Mock()
        self.exit = mock.Mock()

    def __enter__(self) -> None:
        self.enter()

    def __exit__(self, *args: object) -> None:
        self.exit(*args)


class _FakeTorchRuntime:
    """Minimal torch-like runtime providing a no-op `inference_mode()` context manager."""

    class _Context:
        def __enter__(self) -> _FakeTorchRuntime._Context:
            return self

        def __exit__(self, *args: Any) -> None:
            return None

    def inference_mode(self) -> _FakeTorchRuntime._Context:
        return self._Context()


def _install_openvino_tensor_recorder(monkeypatch: MonkeyPatch) -> list[np.ndarray]:
    recorded: list[np.ndarray] = []

    class _Tensor:
        def __init__(self, data: np.ndarray) -> None:
            self.data = data
            recorded.append(data)

    monkeypatch.setitem(sys.modules, "openvino", SimpleNamespace(Tensor=_Tensor))
    return recorded


def _encode_png(width: int = 8, height: int = 6, color: tuple[int, int, int] = (20, 40, 60)) -> bytes:
    buf = BytesIO()
    Image.new("RGB", (width, height), color=color).save(buf, format="PNG")
    return buf.getvalue()


def _build_auth_client(expected_token: str | None) -> TestClient:
    async def ok(_req: Any) -> PlainTextResponse:
        return PlainTextResponse("ok")

    async def pong(_req: Any) -> PlainTextResponse:
        return PlainTextResponse("pong")

    async def caps(_req: Any) -> JSONResponse:
        return JSONResponse({"workloads": ["face"]})

    app = Starlette(
        routes=[
            Route("/", ok),
            Route("/ping", pong),
            Route("/PING", pong),
            Route("/capabilities", caps),
            Route("/predict", ok, methods=["POST"]),
        ]
    )
    app.add_middleware(BearerAuthMiddleware, expected_token=expected_token)
    return TestClient(app)


def make_scrfd_heads(detections: list[tuple[int, int, float]]) -> list[np.ndarray]:
    """Build the 9 SCRFD output tensors for a 640x640 input with synthetic stride-8 detections.

    Each `(cell_x, cell_y, score)` entry populates stride-8 anchor 0 with deterministic geometry:
        box = [cx - 8, cy - 16, cx + 24, cy + 32]
        kps = ([cx, cy] + [0..9] * 8).reshape(5, 2)
    """
    anchor_counts = [(640 // stride) ** 2 * 2 for stride in (8, 16, 32)]
    heads = [
        np.zeros((count, channels), dtype=np.float32)
        for channels in (1, 4, 10)
        for count in anchor_counts
    ]
    for cell_x, cell_y, score in detections:
        idx = 2 * (cell_y * 80 + cell_x)
        heads[0][idx] = score
        heads[3][idx] = [1.0, 2.0, 3.0, 4.0]
        heads[6][idx] = np.arange(10, dtype=np.float32)
    return heads


def _scrfd_box_at(cell_x: int, cell_y: int) -> list[float]:
    cx, cy = cell_x * 8, cell_y * 8
    return [cx - 8, cy - 16, cx + 24, cy + 32]


def _scrfd_landmarks_at(cell_x: int, cell_y: int) -> np.ndarray:
    cx, cy = cell_x * 8, cell_y * 8
    return (np.tile([cx, cy], 5) + np.arange(10) * 8).reshape(5, 2).astype(np.float32)


def _make_mock_inference_model(
    *,
    name: str = "fixture",
    model_type: ModelType = ModelType.VISUAL,
    model_task: ModelTask = ModelTask.SEARCH,
    cached: bool = False,
    loaded: bool = False,
    load_attempts: int = 0,
    cache_dir: Path | None = None,
) -> mock.Mock:
    model = mock.Mock(spec=InferenceModel)
    model.model_name = name
    model.model_type = model_type
    model.model_task = model_task
    model.cached = cached
    model.loaded = loaded
    model.load_attempts = load_attempts
    model.load_retry_at = None
    if cache_dir is not None:
        model.cache_dir = cache_dir
    return model


class TestBase:
    @pytest.fixture(autouse=True)
    def reset_model_source(self, monkeypatch: MonkeyPatch, mocker: MockerFixture) -> None:
        monkeypatch.delenv("HF_ENDPOINT", raising=False)
        mocker.patch.object(settings, "model_source_url", None)
        mocker.patch.object(settings, "model_source_token", None)

    def test_worker_timeout_defaults_by_device_and_env(self, monkeypatch: MonkeyPatch) -> None:
        monkeypatch.delenv("DEVICE", raising=False)
        monkeypatch.delenv("MACHINE_LEARNING_WORKER_TIMEOUT", raising=False)
        assert Settings().worker_timeout == 300

    def test_worker_timeout_rocm_default(self, monkeypatch: MonkeyPatch) -> None:
        monkeypatch.setenv("DEVICE", "rocm")
        monkeypatch.delenv("MACHINE_LEARNING_WORKER_TIMEOUT", raising=False)
        assert Settings().worker_timeout == 900

    def test_worker_timeout_explicit_override_beats_rocm_default(self, monkeypatch: MonkeyPatch) -> None:
        monkeypatch.setenv("DEVICE", "rocm")
        monkeypatch.setenv("MACHINE_LEARNING_WORKER_TIMEOUT", "1200")
        assert Settings().worker_timeout == 1200

    def test_default_cache_dir_layout(self) -> None:
        encoder = OpenClipTextualEncoder(_CLIP_MODEL)
        assert encoder.cache_dir == Path(settings.cache_folder) / "clip" / _CLIP_MODEL

    def test_explicit_cache_dir_path_kwarg(self) -> None:
        target = Path("/test_cache")
        encoder = OpenClipTextualEncoder(_CLIP_MODEL, cache_dir=target)
        assert encoder.cache_dir == target

    def test_explicit_cache_dir_string_converted_to_path(self) -> None:
        encoder = OpenClipTextualEncoder(_CLIP_MODEL, cache_dir="/test_cache")
        assert encoder.cache_dir == Path("/test_cache")

    def test_default_and_explicit_model_format(self) -> None:
        assert OpenClipTextualEncoder(_CLIP_MODEL).model_format == ModelFormat.ONNX
        assert OpenClipTextualEncoder(_CLIP_MODEL, model_format=ModelFormat.ONNX).model_format == ModelFormat.ONNX

    def test_clear_cache_removes_directory_and_logs(
        self, rmtree: mock.Mock, path: mock.Mock, info: mock.Mock
    ) -> None:
        encoder = OpenClipTextualEncoder(_CLIP_MODEL, cache_dir=path)
        encoder.clear_cache()

        rmtree.assert_called_once_with(encoder.cache_dir)
        info.assert_called_with(f"Cleared cache directory for model '{encoder.model_name}'.")

    def test_clear_cache_performs_single_stat_call(self, tmp_path: Path, monkeypatch: MonkeyPatch) -> None:
        cache = tmp_path / "model"
        cache.mkdir()
        (cache / "weights").write_bytes(b"fixture")
        encoder = OpenClipTextualEncoder("fixture", cache_dir=cache)

        real_stat = Path.stat
        seen: list[Path] = []

        def tracked_stat(target: Path, *args: Any, **kwargs: Any) -> os.stat_result:
            if target == cache:
                seen.append(target)
            return real_stat(target, *args, **kwargs)

        monkeypatch.setattr(Path, "stat", tracked_stat)
        encoder.clear_cache()

        assert list(cache.iterdir()) == []
        assert seen == [cache]

    def test_clear_cache_skips_success_log_when_removal_fails(
        self, rmtree: mock.Mock, path: mock.Mock, info: mock.Mock
    ) -> None:
        rmtree.side_effect = OSError("cannot remove cache")
        encoder = OpenClipTextualEncoder("fixture", cache_dir=path)

        with pytest.raises(OSError, match="cannot remove cache"):
            encoder.clear_cache()
        assert mock.call("Cleared cache directory for model 'fixture'.") not in info.call_args_list

    def test_clear_cache_warns_when_directory_absent(
        self, rmtree: mock.Mock, path: mock.Mock, warning: mock.Mock
    ) -> None:
        path.return_value.is_dir.return_value = False
        path.return_value.exists.return_value = False

        OpenClipTextualEncoder(_CLIP_MODEL, cache_dir=path).clear_cache()

        rmtree.assert_not_called()
        warning.assert_called_once()

    def test_clear_cache_refuses_unsafe_rmtree(self, rmtree: mock.Mock, path: mock.Mock) -> None:
        rmtree.avoids_symlink_attacks = False

        with pytest.raises(RuntimeError):
            OpenClipTextualEncoder(_CLIP_MODEL, cache_dir=path).clear_cache()
        rmtree.assert_not_called()

    def test_clear_cache_replaces_regular_file_with_directory(
        self, rmtree: mock.Mock, path: mock.Mock, warning: mock.Mock
    ) -> None:
        path.return_value.is_dir.return_value = False

        OpenClipTextualEncoder(_CLIP_MODEL, cache_dir=path).clear_cache()

        rmtree.assert_not_called()
        path.return_value.unlink.assert_called_once()
        path.return_value.mkdir.assert_called_once()
        warning.assert_called_once()

    def test_download_uses_default_huggingface_endpoint(self, snapshot_download: mock.Mock, tmp_path: Path) -> None:
        encoder = OpenClipTextualEncoder(_CLIP_MODEL, cache_dir=tmp_path / "model")
        encoder.download()

        snapshot_download.assert_called_once_with(
            f"frameleaf/{_CLIP_MODEL}",
            cache_dir=encoder.cache_dir,
            local_dir=encoder.cache_dir,
            ignore_patterns=["*.armnn", "*.rknn"],
            endpoint="https://huggingface.co",
            token=False,
        )

    def test_download_passes_hugging_face_token_only_to_hugging_face(
        self, snapshot_download: mock.Mock, mocker: MockerFixture, tmp_path: Path
    ) -> None:
        mocker.patch.object(settings, "hugging_face_token", SecretStr("fake-hf-token"))
        OpenClipTextualEncoder(_CLIP_MODEL, cache_dir=tmp_path / "model").download()
        assert snapshot_download.call_args.kwargs["endpoint"] == "https://huggingface.co"
        assert snapshot_download.call_args.kwargs["token"] == "fake-hf-token"

        snapshot_download.reset_mock()
        mocker.patch.object(settings, "model_source_url", "https://models.example.com")
        OpenClipTextualEncoder(_CLIP_MODEL, cache_dir=tmp_path / "model2").download()
        assert snapshot_download.call_args.kwargs["token"] is False

    def test_download_reports_refused_hugging_face_token_without_leaking_secret(
        self, snapshot_download: mock.Mock, mocker: MockerFixture, tmp_path: Path
    ) -> None:
        mocker.patch.object(settings, "hugging_face_token", SecretStr("fake-hf-token"))
        mocker.patch.object(log, "error")
        req = httpx.Request("GET", "https://huggingface.co/api/models/frameleaf/buffalo_l/revision/main")
        snapshot_download.side_effect = RepositoryNotFoundError(
            "Invalid credentials", response=httpx.Response(401, request=req)
        )

        with pytest.raises(ModelUnavailableError) as exc_info:
            FaceRecognizer("buffalo_l", cache_dir=tmp_path / "model").download()

        detail = str(exc_info.value)
        assert "refused the access token" in detail
        assert "MACHINE_LEARNING_HUGGING_FACE_TOKEN" in detail
        assert "fake-hf-token" not in detail

    def test_download_uses_explicit_model_source_url(
        self, snapshot_download: mock.Mock, mocker: MockerFixture, tmp_path: Path
    ) -> None:
        mocker.patch.object(settings, "model_source_url", "https://models.example.com/")
        encoder = OpenClipTextualEncoder(_CLIP_MODEL, cache_dir=tmp_path / "model")
        encoder.download()

        snapshot_download.assert_called_once_with(
            f"frameleaf/{_CLIP_MODEL}",
            cache_dir=encoder.cache_dir,
            local_dir=encoder.cache_dir,
            ignore_patterns=["*.armnn", "*.rknn"],
            endpoint="https://models.example.com",
            token=False,
        )

    def test_model_source_precedence(
        self, snapshot_download: mock.Mock, monkeypatch: MonkeyPatch, mocker: MockerFixture, tmp_path: Path
    ) -> None:
        assert model_source() == ("https://huggingface.co", "default")

        monkeypatch.setenv("HF_ENDPOINT", "https://hub-mirror.example.com/")
        OpenClipTextualEncoder(_CLIP_MODEL, cache_dir=tmp_path / "m1").download()
        assert snapshot_download.call_args.kwargs["endpoint"] == "https://hub-mirror.example.com"
        assert snapshot_download.call_args.kwargs["token"] is False
        assert model_source() == ("https://hub-mirror.example.com", "HF_ENDPOINT")

        mocker.patch.object(settings, "model_source_url", "https://models.example.com")
        OpenClipTextualEncoder(_CLIP_MODEL, cache_dir=tmp_path / "m2").download()
        assert snapshot_download.call_args.kwargs["endpoint"] == "https://models.example.com"
        assert model_source() == ("https://models.example.com", "MACHINE_LEARNING_MODEL_SOURCE_URL")

    @pytest.mark.parametrize("status_code", [401, 404])
    def test_download_reports_missing_model_and_source(
        self, snapshot_download: mock.Mock, mocker: MockerFixture, status_code: int, tmp_path: Path
    ) -> None:
        err_log = mocker.patch.object(log, "error")
        req = httpx.Request("GET", "https://huggingface.co/api/models/frameleaf/buffalo_l/revision/main")
        snapshot_download.side_effect = RepositoryNotFoundError(
            "Repository not found", response=httpx.Response(status_code, request=req)
        )

        with pytest.raises(ModelUnavailableError) as exc_info:
            FaceRecognizer("buffalo_l", cache_dir=tmp_path / "model").download()

        message = str(exc_info.value)
        assert "'buffalo_l'" in message
        assert "https://huggingface.co" in message
        assert "frameleaf/buffalo_l" in message
        assert "MACHINE_LEARNING_MODEL_SOURCE_URL" in message
        assert "immich" not in message.lower()
        err_log.assert_called_once_with(message)
        snapshot_download.assert_called_once()

    def test_download_treats_uncached_404_cause_as_unavailable(self, snapshot_download: mock.Mock) -> None:
        req = httpx.Request("GET", "https://huggingface.co/api/models/frameleaf/antelopev2/revision/main")
        cause = HfHubHTTPError("Not found", response=httpx.Response(404, request=req))
        err = LocalEntryNotFoundError("Cannot find an appropriate cached snapshot folder")
        err.__cause__ = cause
        snapshot_download.side_effect = err

        with pytest.raises(ModelUnavailableError, match="antelopev2"):
            FaceDetector("antelopev2", cache_dir="/path/to/cache").download()

    def test_download_preserves_transient_http_errors(self, snapshot_download: mock.Mock, tmp_path: Path) -> None:
        req = httpx.Request("GET", "https://huggingface.co/api/models/frameleaf/buffalo_l/revision/main")
        outage = HfHubHTTPError("Service unavailable", response=httpx.Response(503, request=req))
        snapshot_download.side_effect = outage

        with pytest.raises(ModelDownloadError, match="could not be downloaded for now") as exc_info:
            FaceRecognizer("buffalo_l", cache_dir=tmp_path / "model").download()

        assert exc_info.value.__cause__ is outage

    def test_load_raises_when_downloaded_model_file_missing(
        self, snapshot_download: mock.Mock, ort_session: mock.Mock, path: mock.Mock
    ) -> None:
        path.return_value.__truediv__.return_value.__truediv__.return_value.is_file.return_value = False
        encoder = OpenClipTextualEncoder(_CLIP_MODEL, cache_dir=path)

        with pytest.raises(FileNotFoundError):
            encoder.load()

        snapshot_download.assert_called_once()
        ort_session.assert_not_called()

    def test_unload_clears_session_and_allows_reload(
        self, snapshot_download: mock.Mock, ort_session: mock.Mock, path: mock.Mock
    ) -> None:
        path.return_value.__truediv__.return_value.__truediv__.return_value.suffix = ".onnx"
        detector = FaceDetector("buffalo_s", cache_dir=path)

        detector.load()
        detector.unload()
        assert not detector.loaded
        assert not hasattr(detector, "session")

        detector.load()
        assert detector.loaded
        assert ort_session.call_count == 2

    def test_concurrent_loads_initialize_once(
        self, snapshot_download: mock.Mock, ort_session: mock.Mock, path: mock.Mock
    ) -> None:
        path.return_value.__truediv__.return_value.__truediv__.return_value.suffix = ".onnx"
        detector = FaceDetector("buffalo_s", cache_dir=path)
        barrier = threading.Barrier(2)

        def delayed_session(*args: Any, **kwargs: Any) -> mock.Mock:
            time.sleep(0.05)
            return mock.Mock()

        ort_session.side_effect = delayed_session

        def worker() -> None:
            barrier.wait()
            detector.load()

        workers = [threading.Thread(target=worker) for _ in range(2)]
        for thread in workers:
            thread.start()
        for thread in workers:
            thread.join()

        assert detector.loaded
        assert detector.load_attempts == 1
        ort_session.assert_called_once()


class TestImageDescriptionModel:
    @pytest.mark.parametrize(
        ("model_name", "acceleration", "expected_repo"),
        [
            (_QWEN_MODEL, "openvino", "llmware/qwen2.5-vl-3b-ov"),
            (_PHI_MODEL, "openvino", "OpenVINO/Phi-3.5-vision-instruct-int4-ov"),
            (_QWEN_MODEL, "cuda", _QWEN_MODEL),
            (_PHI_MODEL, "cuda", _PHI_MODEL),
        ],
    )
    def test_resolves_backend_specific_hf_repo(
        self, model_name: str, acceleration: str, expected_repo: str
    ) -> None:
        model = ImageDescriptionModel(model_name, acceleration=acceleration)
        assert model.hf_model_name == expected_repo

    def test_refuses_download_when_openvino_genai_absent(self, monkeypatch: MonkeyPatch) -> None:
        monkeypatch.setattr("frameleaf_ml.models.image_description.find_spec", lambda _: None)
        download = mock.Mock()
        monkeypatch.setattr("frameleaf_ml.models.image_description.snapshot_download", download)

        model = ImageDescriptionModel(_QWEN_MODEL, acceleration="openvino")
        with pytest.raises(ImportError, match="openvino-genai"):
            model._download()
        download.assert_not_called()

    def test_missing_runtime_reports_openvino_genai_only_when_required(self, monkeypatch: MonkeyPatch) -> None:
        monkeypatch.setattr("frameleaf_ml.models.image_description.find_spec", lambda _: None)
        assert "openvino-genai" in (
            ImageDescriptionModel(_QWEN_MODEL, acceleration="openvino").missing_runtime() or ""
        )
        assert ImageDescriptionModel("microsoft/Florence-2-base-ft", acceleration="openvino").missing_runtime() is None
        assert ImageDescriptionModel(_QWEN_MODEL, acceleration="cuda").missing_runtime() is None

        monkeypatch.setattr("frameleaf_ml.models.image_description.find_spec", lambda _: object())
        monkeypatch.setattr("frameleaf_ml.models.image_description.openvino_genai_importable", lambda: True)
        assert ImageDescriptionModel(_QWEN_MODEL, acceleration="openvino").missing_runtime() is None

    def test_missing_runtime_catches_broken_openvino_genai_import(self, monkeypatch: MonkeyPatch) -> None:
        monkeypatch.setattr("frameleaf_ml.models.image_description.find_spec", lambda _: object())
        monkeypatch.setitem(sys.modules, "openvino_genai", None)
        download = mock.Mock()
        monkeypatch.setattr("frameleaf_ml.models.image_description.snapshot_download", download)
        openvino_genai_importable.cache_clear()
        try:
            model = ImageDescriptionModel(_QWEN_MODEL, acceleration="openvino")
            assert "openvino-genai" in (model.missing_runtime() or "")
            with pytest.raises(ImportError, match="openvino-genai"):
                model._download()
            download.assert_not_called()
        finally:
            openvino_genai_importable.cache_clear()

    def test_auto_acceleration_prefers_cuda_when_available(self, monkeypatch: MonkeyPatch) -> None:
        monkeypatch.setattr(ImageDescriptionModel, "_cuda_available", lambda _: True)
        assert ImageDescriptionModel(_QWEN_MODEL, acceleration="auto").acceleration == "cuda"

    def test_openvino_tensor_conversion_and_resizing(self, monkeypatch: MonkeyPatch) -> None:
        recorded = _install_openvino_tensor_recorder(monkeypatch)
        model = ImageDescriptionModel(_QWEN_MODEL, acceleration="openvino")

        model._to_openvino_tensor(Image.new("RGB", (3, 2), (1, 2, 3)))
        assert recorded[-1].shape == (1, 2, 3, 3)
        assert recorded[-1].dtype == np.uint8

        model._to_openvino_tensor(Image.new("RGB", (2000, 1000), (1, 2, 3)))
        assert recorded[-1].shape == (1, 256, 512, 3)

    def test_openvino_tensor_honors_max_edge_env_override(self, monkeypatch: MonkeyPatch) -> None:
        recorded = _install_openvino_tensor_recorder(monkeypatch)
        monkeypatch.setenv("MACHINE_LEARNING_IMAGE_DESCRIPTION__OPENVINO_MAX_IMAGE_EDGE", "256")

        model = ImageDescriptionModel(_QWEN_MODEL, acceleration="openvino")
        model._to_openvino_tensor(Image.new("RGB", (2000, 1000), (1, 2, 3)))
        assert recorded[0].shape == (1, 128, 256, 3)

    @pytest.mark.parametrize(
        ("model_name", "expected_prefix"),
        [
            (_QWEN_MODEL, "<|vision_start|><|image_pad|><|vision_end|>\n"),
            (_PHI_MODEL, "<|image_1|>\n"),
        ],
    )
    def test_openvino_prompt_includes_model_image_tag(self, model_name: str, expected_prefix: str) -> None:
        model = ImageDescriptionModel(model_name, acceleration="openvino")
        assert model._make_openvino_prompt().startswith(expected_prefix)

    def test_phi_openvino_generation_config_sets_eos_token(self, monkeypatch: MonkeyPatch) -> None:
        eos_ids: list[int] = []

        class _GenConfig:
            max_new_tokens: int
            temperature: float

            def set_eos_token_id(self, token_id: int) -> None:
                eos_ids.append(token_id)

        session = SimpleNamespace(get_tokenizer=lambda: SimpleNamespace(get_eos_token_id=lambda: 32000))
        monkeypatch.setitem(sys.modules, "openvino_genai", SimpleNamespace(GenerationConfig=_GenConfig))

        cfg = ImageDescriptionModel(_PHI_MODEL, acceleration="openvino", session=session)._generation_config()
        assert cfg.max_new_tokens == 768
        assert cfg.temperature == 0.0
        assert eos_ids == [32000]

    def test_normalize_response_salvages_truncated_json(self) -> None:
        model = ImageDescriptionModel(_PHI_MODEL, acceleration="openvino")
        raw = """
        {
          "description": "A naked adult man is lying on a bed under a gray blanket.",
          "people": [
            {
              "count": 1,
              "apparent_age_group": "young adult | adult",
              "activity": "lying down",
              "confidence": "high"
            }
        """
        result = model._normalize_response(raw)
        assert result["description"] == "A naked adult man is lying on a bed under a gray blanket."
        assert not str(result["description"]).startswith("{")
        assert "naked" in result["tags"]

    def test_normalize_response_preserves_people_and_backfills_signal_tags(self) -> None:
        model = ImageDescriptionModel(_PHI_MODEL, acceleration="openvino")

        people_out = model._normalize_response(
            json.dumps(
                {
                    "description": "A person is lying on a bed.",
                    "people": [
                        {
                            "count": 1,
                            "apparent_age_group": "young adult | adult",
                            "activity": "lying down",
                            "confidence": "high",
                        }
                    ],
                    "tags": ["person"],
                }
            )
        )
        assert people_out["people"][0]["apparent_age_group"] == "young adult | adult"

        medical_out = model._normalize_response(
            json.dumps(
                {
                    "description": "A person is lying in a hospital bed with an IV line nearby.",
                    "medical": {
                        "is_medical_likely": True,
                        "confidence": "high",
                        "indicators": ["hospital", "iv line"],
                        "reason": "A hospital bed and IV line are visible.",
                    },
                    "tags": [],
                }
            )
        )
        assert {"medical", "hospital", "iv-line"} <= set(medical_out["tags"])

        safety_out = model._normalize_response(
            json.dumps(
                {
                    "description": "A naked adult man is lying on a bed.",
                    "safety": {
                        "is_nsfw_likely": True,
                        "confidence": "high",
                        "indicators": ["nudity", "naked"],
                        "reason": "Adult nudity is visible.",
                    },
                    "tags": [],
                }
            )
        )
        assert {"nsfw", "nudity", "naked"} <= set(safety_out["tags"])

    def test_openvino_dimension_error_retries_on_cpu_and_reports_device(self, monkeypatch: MonkeyPatch) -> None:
        _install_openvino_tensor_recorder(monkeypatch)

        class _StubSession:
            def __init__(self, output: Any = None) -> None:
                self.calls = 0
                self.output = output

            def generate(self, *args: Any, **kwargs: Any) -> Any:
                self.calls += 1
                if self.output is None:
                    raise RuntimeError("Accessing out-of-range dimension")
                return self.output

        payload = json.dumps(
            {
                "description": "A room.",
                "people": [],
                "environment": "indoor",
                "objects": [],
                "visible_text": [],
                "context": "",
                "tags": ["room"],
            }
        )
        gpu_session = _StubSession()
        cpu_session = _StubSession(SimpleNamespace(texts=[payload]))

        monkeypatch.setattr(ImageDescriptionModel, "_load_openvino", lambda self, device: cpu_session)
        monkeypatch.setattr(ImageDescriptionModel, "_generation_config", lambda self: None)

        model = ImageDescriptionModel(_QWEN_MODEL, acceleration="openvino", session=gpu_session)
        result = model.predict(Image.new("RGB", (3, 2), (1, 2, 3)))

        assert result["description"] == "A room."
        assert result["device"] == "CPU"
        assert model.device == "CPU"
        assert gpu_session.calls == 1
        assert cpu_session.calls == 1

    def test_torch_predict_attaches_execution_device(self, monkeypatch: MonkeyPatch) -> None:
        model = ImageDescriptionModel(
            "microsoft/Florence-2-base-ft", acceleration="cuda", session={"device": "cpu", "torch": None}
        )
        monkeypatch.setattr(ImageDescriptionModel, "_predict_florence", lambda self, img: {"description": "A cat."})
        assert model.predict(Image.new("RGB", (3, 2))) == {"description": "A cat.", "device": "cpu"}

    def test_prompt_resolution_and_sanitization(self, monkeypatch: MonkeyPatch) -> None:
        model = ImageDescriptionModel(_QWEN_MODEL, acceleration="cuda")

        assert model._make_prompt(nsfw=None, external_prompt="CUSTOM PROMPT FROM SERVER") == "CUSTOM PROMPT FROM SERVER"
        assert model._make_prompt(nsfw=None, external_prompt=None) == IMAGE_DESCRIPTION_PROMPT
        assert model._make_prompt(nsfw={"isNsfw": True}, external_prompt="CUSTOM") == "CUSTOM"
        assert model._make_prompt(nsfw=None, external_prompt="") == ""
        assert model._make_prompt(external_prompt="Hello\u200b\x00World\n\tnext line") == "HelloWorld\n\tnext line"

        legit = "Line 1\nLine 2\r\n  indented\ttabbed"
        assert model._make_prompt(external_prompt=legit) == legit

        florence = ImageDescriptionModel(_FLORENCE_MODEL, acceleration="cuda")
        monkeypatch.setattr(
            ImageDescriptionModel,
            "_predict_florence",
            lambda self, img: {"description": "florence output", "tags": []},
        )
        florence_out = florence._predict_cuda(image=None, nsfw=None, external_prompt="IGNORED")
        assert florence_out["description"] == "florence output"

        captured: dict[str, Any] = {}
        monkeypatch.setattr(ImageDescriptionModel, "load", lambda self: None)
        monkeypatch.setattr(
            ImageDescriptionModel,
            "_predict",
            lambda self, *inputs, **kwargs: captured.update(kwargs) or {"description": "stub"},
        )
        model.predict("image", external_prompt="HELLO FROM SERVER", nsfw=None)
        assert captured.get("external_prompt") == "HELLO FROM SERVER"

    def test_concurrent_openvino_cpu_fallback_succeeds_for_all_callers(self, monkeypatch: MonkeyPatch) -> None:
        _install_openvino_tensor_recorder(monkeypatch)
        two_failed = threading.Event()
        gpu_calls = 0

        def fail_on_gpu(*args: Any, **kwargs: Any) -> Any:
            nonlocal gpu_calls
            gpu_calls += 1
            if gpu_calls >= 2:
                two_failed.set()
            raise RuntimeError("Accessing out-of-range dimension")

        cpu_reply = SimpleNamespace(texts=[json.dumps({"description": "A room.", "tags": ["room"]})])
        cpu_session = SimpleNamespace(generate=lambda *args, **kwargs: cpu_reply)
        gpu_session = SimpleNamespace(generate=fail_on_gpu)

        orig_dim_check = ImageDescriptionModel._is_openvino_dimension_error

        def gated_check(self: ImageDescriptionModel, err: RuntimeError) -> bool:
            assert two_failed.wait(timeout=2)
            return orig_dim_check(self, err)

        monkeypatch.setattr(ImageDescriptionModel, "_load_openvino", lambda self, device: cpu_session)
        monkeypatch.setattr(ImageDescriptionModel, "_generation_config", lambda self: None)
        monkeypatch.setattr(ImageDescriptionModel, "_is_openvino_dimension_error", gated_check)

        model = ImageDescriptionModel(_QWEN_MODEL, acceleration="openvino", session=gpu_session)
        image = Image.new("RGB", (3, 2), (1, 2, 3))

        with ThreadPoolExecutor(max_workers=8) as pool:
            results = [fut.result() for fut in [pool.submit(model.predict, image) for _ in range(8)]]

        assert all(item["description"] == "A room." for item in results)
        assert model.device == "CPU"
        assert gpu_calls >= 2

    def test_openvino_generate_calls_are_serialized(self, monkeypatch: MonkeyPatch) -> None:
        _install_openvino_tensor_recorder(monkeypatch)
        reply = SimpleNamespace(texts=[json.dumps({"description": "A room.", "tags": ["room"]})])
        in_flight = 0
        peak = 0
        guard = threading.Lock()

        def generate(*args: Any, **kwargs: Any) -> Any:
            nonlocal in_flight, peak
            with guard:
                in_flight += 1
                peak = max(peak, in_flight)
            time.sleep(0.05)
            with guard:
                in_flight -= 1
            return reply

        monkeypatch.setattr(ImageDescriptionModel, "_generation_config", lambda self: None)
        model = ImageDescriptionModel(_QWEN_MODEL, acceleration="openvino", session=SimpleNamespace(generate=generate))
        image = Image.new("RGB", (3, 2), (1, 2, 3))

        with ThreadPoolExecutor(max_workers=4) as pool:
            results = [fut.result() for fut in [pool.submit(model.predict, image) for _ in range(4)]]

        assert peak == 1
        assert all(item["description"] == "A room." for item in results)

    def test_cache_dir_scoped_by_acceleration(self) -> None:
        ov_model = ImageDescriptionModel(_QWEN_MODEL, acceleration="openvino")
        cuda_model = ImageDescriptionModel(_QWEN_MODEL, acceleration="cuda")

        assert ov_model.cache_dir.parts[-1] == "openvino"
        assert ov_model.cache_dir.parts[-2] == hashlib.sha256(ov_model.hf_model_name.encode()).hexdigest()
        assert cuda_model.cache_dir.parts[-1] == "cuda"
        assert cuda_model.cache_dir.parts[-2] == hashlib.sha256(cuda_model.hf_model_name.encode()).hexdigest()
        assert cuda_model.cache_dir != ov_model.cache_dir

    def test_cached_property_requires_config_json(self, tmp_path: Path) -> None:
        model = ImageDescriptionModel(_QWEN_MODEL, acceleration="cuda", cache_dir=tmp_path)
        assert model.cached is False

        (tmp_path / "stray.txt").write_text("partial", encoding="utf-8")
        assert model.cached is False

        (tmp_path / "config.json").write_text("{}", encoding="utf-8")
        assert model.cached is True

    def test_cuda_qwen_predict_serializes_generate(self) -> None:
        model = ImageDescriptionModel(_QWEN_MODEL, acceleration="cuda")
        in_flight = 0
        peak = 0
        guard = threading.Lock()

        class _Inputs(dict[str, Any]):
            input_ids = [[0, 1, 2]]

            def to(self, _device: Any) -> _Inputs:
                return self

        class _Processor:
            def apply_chat_template(self, *args: Any, **kwargs: Any) -> str:
                return "text"

            def __call__(self, *args: Any, **kwargs: Any) -> _Inputs:
                return _Inputs()

            def batch_decode(self, *args: Any, **kwargs: Any) -> list[str]:
                return [json.dumps({"description": "A room.", "tags": ["room"]})]

        class _Model:
            def generate(self, **kwargs: Any) -> list[list[int]]:
                nonlocal in_flight, peak
                with guard:
                    in_flight += 1
                    peak = max(peak, in_flight)
                time.sleep(0.05)
                with guard:
                    in_flight -= 1
                return [[0, 1, 2, 3, 4, 5]]

        model.session = {
            "model": _Model(),
            "processor": _Processor(),
            "device": "cuda:0",
            "torch": _FakeTorchRuntime(),
            "torch_dtype": "float16",
        }
        model.loaded = True

        image = Image.new("RGB", (3, 2), (1, 2, 3))
        with ThreadPoolExecutor(max_workers=4) as pool:
            for fut in [pool.submit(model._predict_qwen, image, None, "p") for _ in range(4)]:
                fut.result()

        assert peak == 1

    def test_florence_holds_cuda_lock_once_across_all_subtasks(self) -> None:
        model = ImageDescriptionModel(_FLORENCE_MODEL, acceleration="cuda")
        assert model._is_florence_model() is True

        events: list[str] = []
        guard = threading.Lock()

        class _TracingLock:
            def __init__(self) -> None:
                self._lock = threading.Lock()

            def __enter__(self) -> _TracingLock:
                self._lock.acquire()
                with guard:
                    events.append("acquire")
                return self

            def __exit__(self, *args: Any) -> None:
                with guard:
                    events.append("release")
                self._lock.release()

        model._cuda_lock = _TracingLock()  # type: ignore[assignment]

        class _TensorProxy:
            def to(self, *args: Any, **kwargs: Any) -> _TensorProxy:
                return self

        class _Processor:
            def __call__(self, *args: Any, **kwargs: Any) -> dict[str, _TensorProxy]:
                return {"input_ids": _TensorProxy(), "pixel_values": _TensorProxy()}

            def batch_decode(self, *args: Any, **kwargs: Any) -> list[str]:
                return ["<MORE_DETAILED_CAPTION>some-caption"]

            def post_process_generation(self, *args: Any, **kwargs: Any) -> dict[str, Any]:
                task = kwargs.get("task")
                if task == "<MORE_DETAILED_CAPTION>":
                    return {"<MORE_DETAILED_CAPTION>": "A room."}
                if task == "<OCR>":
                    return {"<OCR>": "sign"}
                return {"<OD>": {"labels": ["chair"]}}

        model.session = {
            "model": SimpleNamespace(generate=lambda **kwargs: [[0, 1, 2, 3, 4, 5]]),
            "processor": _Processor(),
            "device": "cuda:0",
            "torch": _FakeTorchRuntime(),
            "torch_dtype": "float16",
        }
        model.loaded = True

        image = Image.new("RGB", (3, 2), (1, 2, 3))
        with ThreadPoolExecutor(max_workers=2) as pool:
            for fut in [pool.submit(model._predict_florence, image) for _ in range(2)]:
                fut.result()

        assert events == ["acquire", "release", "acquire", "release"]


@pytest.mark.usefixtures("ort_session")
class TestOrtSession:
    CPU_EP = ["CPUExecutionProvider"]
    CUDA_EP = ["CUDAExecutionProvider", "CPUExecutionProvider"]
    OV_EP = ["OpenVINOExecutionProvider", "CPUExecutionProvider"]
    CUDA_EP_OUT_OF_ORDER = ["CPUExecutionProvider", "CUDAExecutionProvider"]
    TRT_EP = ["TensorrtExecutionProvider", "CUDAExecutionProvider", "CPUExecutionProvider"]
    TRT_RTX_EP = ["nv_tensorrt_rtx", "CUDAExecutionProvider", "CPUExecutionProvider"]
    ROCM_EP = ["MIGraphXExecutionProvider", "CPUExecutionProvider"]
    COREML_EP = ["CoreMLExecutionProvider", "CPUExecutionProvider"]

    @pytest.mark.parametrize(
        ("available", "expected"),
        [
            (CPU_EP, CPU_EP),
            (CUDA_EP, CUDA_EP),
            (CUDA_EP_OUT_OF_ORDER, CUDA_EP),
            (TRT_EP, CUDA_EP),
            (TRT_RTX_EP, ["nv_tensorrt_rtx", "CPUExecutionProvider"]),
            (ROCM_EP, ROCM_EP),
            (COREML_EP, COREML_EP),
        ],
    )
    def test_selects_and_orders_supported_providers(
        self, mocker: MockerFixture, available: list[str], expected: list[str]
    ) -> None:
        mocker.patch("frameleaf_ml.sessions.ort.ort.get_available_providers", return_value=available)
        assert OrtSession(_CLIP_MODEL).providers == expected

    @pytest.mark.ov_device_ids(["GPU.0", "CPU"])
    @pytest.mark.providers(OV_EP)
    def test_selects_openvino_provider_when_available(self, providers: list[str], ov_device_ids: list[str]) -> None:
        assert OrtSession(_CLIP_MODEL).providers == self.OV_EP

    def test_respects_explicit_providers_and_options_kwargs(self) -> None:
        assert OrtSession(_CLIP_MODEL, providers=["CUDAExecutionProvider"]).providers == ["CUDAExecutionProvider"]
        session = OrtSession(_CLIP_MODEL, providers=self.OV_EP, provider_options=[])
        assert session.provider_options == []

    @pytest.mark.ov_device_ids(["GPU.0", "CPU"])
    def test_openvino_default_provider_options(self, ov_device_ids: list[str], monkeypatch: MonkeyPatch) -> None:
        monkeypatch.delenv("MACHINE_LEARNING_DEVICE_ID", raising=False)
        session = OrtSession("/cache/ViT-B-32__openai/textual/model.onnx", providers=self.OV_EP)
        assert session.provider_options == [
            {"device_type": "GPU.0", "precision": "FP32", "cache_dir": "/cache/ViT-B-32__openai/textual/openvino"},
            {"arena_extend_strategy": "kSameAsRequested"},
        ]

    @pytest.mark.ov_device_ids(["GPU", "CPU"])
    def test_openvino_unindexed_gpu_provider_options(self, ov_device_ids: list[str], monkeypatch: MonkeyPatch) -> None:
        monkeypatch.delenv("MACHINE_LEARNING_DEVICE_ID", raising=False)
        session = OrtSession(
            "/cache/ViT-B-32__openai/textual/model.onnx", providers=["OpenVINOExecutionProvider"]
        )
        assert session.provider_options == [
            {"device_type": "GPU", "precision": "FP32", "cache_dir": "/cache/ViT-B-32__openai/textual/openvino"}
        ]

    @pytest.mark.ov_device_ids(["GPU.0", "GPU.1", "CPU"])
    def test_openvino_selected_gpu_and_fp16_precision(
        self, ov_device_ids: list[str], monkeypatch: MonkeyPatch, mocker: MockerFixture
    ) -> None:
        monkeypatch.setenv("MACHINE_LEARNING_DEVICE_ID", "1")
        model_path = "/cache/ViT-B-32__openai/textual/model.onnx"

        fp32 = OrtSession(model_path, providers=["OpenVINOExecutionProvider"])
        assert fp32.provider_options == [
            {"device_type": "GPU.1", "precision": "FP32", "cache_dir": "/cache/ViT-B-32__openai/textual/openvino"}
        ]

        mocker.patch.object(settings, "openvino_precision", ModelPrecision.FP16)
        fp16 = OrtSession(model_path, providers=["OpenVINOExecutionProvider"])
        assert fp16.provider_options == [
            {"device_type": "GPU.1", "precision": "FP16", "cache_dir": "/cache/ViT-B-32__openai/textual/openvino"}
        ]

    @pytest.mark.ov_device_ids(["GPU.0", "CPU"])
    def test_openvino_auto_and_missing_gpu_fallback(
        self, ov_device_ids: list[str], monkeypatch: MonkeyPatch, warning: mock.Mock
    ) -> None:
        auto_session = OrtSession(
            "/cache/ViT-B-32__openai/textual/model.onnx",
            providers=["OpenVINOExecutionProvider"],
            device_id="AUTO",
        )
        assert auto_session.provider_options == [
            {"device_type": "GPU.0", "precision": "FP32", "cache_dir": "/cache/ViT-B-32__openai/textual/openvino"}
        ]

        monkeypatch.setenv("MACHINE_LEARNING_DEVICE_ID", "1")
        fallback_session = OrtSession("/cache/ViT-B-32__openai/model.onnx", providers=["OpenVINOExecutionProvider"])
        assert fallback_session.provider_options == [
            {"device_type": "GPU.0", "precision": "FP32", "cache_dir": "/cache/ViT-B-32__openai/openvino"}
        ]
        warning.assert_called_once()

    @pytest.mark.ov_device_ids(["CPU"])
    def test_openvino_cpu_provider_and_session_options(self, ov_device_ids: list[str]) -> None:
        session = OrtSession("/cache/ViT-B-32__openai/model.onnx", providers=["OpenVINOExecutionProvider"])
        assert session.provider_options == [
            {"device_type": "CPU", "precision": "FP32", "cache_dir": "/cache/ViT-B-32__openai/openvino"}
        ]
        assert session.sess_options.execution_mode == ort.ExecutionMode.ORT_SEQUENTIAL
        assert session.sess_options.inter_op_num_threads == 0
        assert session.sess_options.intra_op_num_threads == 0

    @pytest.mark.ov_device_ids(["GPU.0", "CPU"])
    def test_openvino_gpu_leaves_thread_counts_default(self, ov_device_ids: list[str]) -> None:
        session = OrtSession("/cache/ViT-B-32__openai/model.onnx", providers=["OpenVINOExecutionProvider"])
        assert session.sess_options.inter_op_num_threads == 0
        assert session.sess_options.intra_op_num_threads == 0

    def test_cuda_provider_options(self, monkeypatch: MonkeyPatch) -> None:
        monkeypatch.setenv("MACHINE_LEARNING_DEVICE_ID", "1")
        session = OrtSession(_CLIP_MODEL, providers=["CUDAExecutionProvider"])
        assert session.provider_options == [{"arena_extend_strategy": "kSameAsRequested", "device_id": "1"}]

    def test_tensorrt_rtx_provider_options_and_serialization(
        self, monkeypatch: MonkeyPatch, mocker: MockerFixture
    ) -> None:
        monkeypatch.setenv("MACHINE_LEARNING_DEVICE_ID", "1")
        mkdir = mocker.patch("frameleaf_ml.sessions.ort.Path.mkdir")
        session = OrtSession(
            "/cache/ViT-B-32__openai/textual/model.onnx", providers=["nv_tensorrt_rtx", "CPUExecutionProvider"]
        )
        assert session.provider_options == [
            {"device_id": "1", "nv_runtime_cache_path": "/cache/ViT-B-32__openai/textual/trt-rtx"},
            {"arena_extend_strategy": "kSameAsRequested"},
        ]
        mkdir.assert_called_once_with(parents=True, exist_ok=True)

        lock = SpyLock()
        mocker.patch("frameleaf_ml.sessions.ort._trt_rtx_lock", lock)
        feed = {"input": np.random.rand(1, 3, 224, 224).astype(np.float32)}
        locked_session = OrtSession("/cache/ViT-B-32__openai/model.onnx", providers=["nv_tensorrt_rtx"])
        assert lock.enter.call_count == 1
        locked_session.run(None, feed)
        locked_session.run(None, feed)
        assert lock.enter.call_count == 3
        assert lock.exit.call_count == 3
        locked_session.session.run.assert_has_calls([mock.call(None, feed, None), mock.call(None, feed, None)])

    def test_rocm_provider_options_fp32_and_fp16(self, monkeypatch: MonkeyPatch, mocker: MockerFixture) -> None:
        monkeypatch.setenv("MACHINE_LEARNING_DEVICE_ID", "1")
        mkdir = mocker.patch("frameleaf_ml.sessions.ort.Path.mkdir")
        model_path = "/cache/ViT-B-32__openai/textual/model.onnx"

        fp32 = OrtSession(model_path, providers=["MIGraphXExecutionProvider"])
        assert fp32.provider_options == [
            {
                "device_id": "1",
                "migraphx_model_cache_dir": "/cache/ViT-B-32__openai/textual/migraphx",
                "migraphx_fp16_enable": "0",
            }
        ]

        mocker.patch.object(settings, "rocm_precision", ModelPrecision.FP16)
        fp16 = OrtSession(model_path, providers=["MIGraphXExecutionProvider"])
        assert fp16.provider_options == [
            {
                "device_id": "1",
                "migraphx_model_cache_dir": "/cache/ViT-B-32__openai/textual/migraphx",
                "migraphx_fp16_enable": "1",
            }
        ]
        assert mkdir.call_count == 2

    def test_cpu_session_threads_denormals_and_custom_sess_options(self) -> None:
        cpu = OrtSession(_CLIP_MODEL, providers=self.CPU_EP)
        assert cpu.sess_options.execution_mode == ort.ExecutionMode.ORT_SEQUENTIAL
        assert cpu.sess_options.inter_op_num_threads == 1
        assert cpu.sess_options.intra_op_num_threads == 2
        assert cpu.sess_options.get_session_config_entry("session.set_denormal_as_zero") == "1"

        threaded = OrtSession(_CLIP_MODEL, providers=self.CPU_EP, threads=4)
        assert threaded.sess_options.intra_op_num_threads == 4

        explicit = ort.SessionOptions()
        wrapped = OrtSession(_CLIP_MODEL, providers=self.OV_EP, provider_options=[], sess_options=explicit)
        assert wrapped.sess_options is explicit

    @pytest.mark.parametrize(
        ("machine", "providers", "expected_disabled"),
        [
            ("x86_64", ["CPUExecutionProvider"], []),
            ("aarch64", ["CPUExecutionProvider"], ["ConvAddActivationFusion"]),
            ("x86_64", ["CUDAExecutionProvider", "CPUExecutionProvider"], ["MatMulAddFusion"]),
            (
                "arm64",
                ["CoreMLExecutionProvider", "CPUExecutionProvider"],
                ["ConvAddActivationFusion", "MatMulAddFusion"],
            ),
        ],
    )
    def test_disables_problematic_graph_optimizers_per_arch_and_provider(
        self,
        ort_session: mock.Mock,
        mocker: MockerFixture,
        machine: str,
        providers: list[str],
        expected_disabled: list[str],
    ) -> None:
        mocker.patch("frameleaf_ml.sessions.ort.platform.machine", return_value=machine)
        session = OrtSession(_CLIP_MODEL, providers=providers)
        assert session.disabled_optimizers == expected_disabled
        assert ort_session.call_args.kwargs["disabled_optimizers"] == expected_disabled

    def test_flush_denormals_noops_outside_linux_x86_64(self, mocker: MockerFixture) -> None:
        mocker.patch("frameleaf_ml.sessions.ort.sys.platform", "darwin")
        cdll = mocker.patch("frameleaf_ml.sessions.ort.ctypes.CDLL")
        flush_denormals()
        cdll.assert_not_called()

    def test_non_cpu_threads_and_cpu_arena_settings(self, mocker: MockerFixture) -> None:
        default_cuda = OrtSession(_CLIP_MODEL, providers=self.CUDA_EP)
        assert default_cuda.sess_options.inter_op_num_threads == 0
        assert default_cuda.sess_options.intra_op_num_threads == 0

        patched = mocker.patch("frameleaf_ml.sessions.ort.settings", autospec=True)
        patched.model_inter_op_threads = 2
        patched.model_intra_op_threads = 4
        custom_cuda = OrtSession(_CLIP_MODEL, providers=self.CUDA_EP)
        assert custom_cuda.sess_options.inter_op_num_threads == 2
        assert custom_cuda.sess_options.intra_op_num_threads == 4

        patched.model_inter_op_threads = 0
        patched.model_intra_op_threads = 0
        patched.model_arena = True
        assert OrtSession(_CLIP_MODEL, providers=self.CPU_EP).sess_options.enable_cpu_mem_arena is True

        patched.model_arena = False
        assert OrtSession(_CLIP_MODEL, providers=self.CPU_EP).sess_options.enable_cpu_mem_arena is False

    def test_rocm_serializes_compilation_per_input_shape_signature(self, mocker: MockerFixture) -> None:
        lock = SpyLock()
        get_lock = mocker.patch("frameleaf_ml.sessions.ort._migraphx_get_model_lock", return_value=lock)
        mocker.patch("frameleaf_ml.sessions.ort._migraphx_compiled_inputs", set())
        mocker.patch("frameleaf_ml.sessions.ort.Path.mkdir")

        session = OrtSession("/cache/ViT-B-32__openai/model.onnx", providers=["MIGraphXExecutionProvider"])
        shape_a = {"input": np.random.rand(1, 3, 224, 224).astype(np.float32)}
        shape_b = {"input": np.random.rand(2, 3, 224, 224).astype(np.float32)}

        session.run(None, shape_a)
        session.run(None, shape_a)
        assert lock.enter.call_count == 1
        assert lock.exit.call_count == 1

        session.run(None, shape_b)
        assert lock.enter.call_count == 2
        assert lock.exit.call_count == 2
        assert get_lock.call_count == 2

    def test_cpu_session_skips_migraphx_lock(self, mocker: MockerFixture) -> None:
        lock = SpyLock()
        get_lock = mocker.patch("frameleaf_ml.sessions.ort._migraphx_get_model_lock", return_value=lock)
        session = OrtSession("/cache/ViT-B-32__openai/model.onnx", providers=self.CPU_EP)
        feed = {"input": np.random.rand(1, 3, 224, 224).astype(np.float32)}

        session.run(None, feed)
        get_lock.assert_not_called()
        lock.enter.assert_not_called()
        session.session.run.assert_called_once_with(None, feed, None)


class TestCLIP:
    embedding = np.random.default_rng(7).random(512, dtype=np.float32)

    @staticmethod
    def _patch_textual_encoder(
        mocker: MockerFixture,
        encoder_cls: type[OpenClipTextualEncoder] | type[MClipTextualEncoder],
        model_cfg: dict[str, Any],
        tokenizer_cfg: dict[str, Any],
        *,
        ids: list[int] | None = None,
        attention_mask: list[int] | None = None,
    ) -> tuple[mock.Mock, mock.Mock]:
        mocker.patch.object(encoder_cls, "download")
        mocker.patch.object(encoder_cls, "model_cfg", model_cfg)
        mocker.patch.object(encoder_cls, "tokenizer_cfg", tokenizer_cfg)
        session = mocker.patch.object(InferenceModel, "_make_session", autospec=True).return_value
        tokenizer = mocker.patch("frameleaf_ml.models.clip.textual.Tokenizer.from_file", autospec=True).return_value
        if ids is not None:
            encoded = SimpleNamespace(ids=ids) if attention_mask is None else SimpleNamespace(
                ids=ids, attention_mask=attention_mask
            )
            tokenizer.encode.return_value = encoded
        return session, tokenizer

    def test_model_configs_decoded_as_utf8_regardless_of_locale(
        self, mocker: MockerFixture, tmp_path: Path
    ) -> None:
        real_open = Path.open

        def ascii_default_open(self: Path, mode: str = "r", *args: Any, **kwargs: Any) -> Any:
            if "b" not in mode and kwargs.get("encoding") is None:
                kwargs["encoding"] = "ascii"
            return real_open(self, mode, *args, **kwargs)

        mocker.patch.object(OpenClipTextualEncoder, "download")
        mocker.patch.object(OpenClipVisualEncoder, "download")

        textual = OpenClipTextualEncoder(_CLIP_MODEL, cache_dir=tmp_path)
        visual = OpenClipVisualEncoder(_CLIP_MODEL, cache_dir=tmp_path)
        config_paths = (
            textual.model_cfg_path,
            textual.tokenizer_file_path,
            textual.tokenizer_cfg_path,
            visual.model_cfg_path,
            visual.preprocess_cfg_path,
        )
        for cfg_path in config_paths:
            cfg_path.parent.mkdir(parents=True, exist_ok=True)
            cfg_path.write_text(orjson.dumps({"eos_token": "<|café|>"}).decode(), encoding="utf-8")

        mocker.patch.object(Path, "open", ascii_default_open)
        assert textual.model_cfg["eos_token"] == "<|café|>"
        assert textual.tokenizer_file["eos_token"] == "<|café|>"
        assert textual.tokenizer_cfg["eos_token"] == "<|café|>"
        assert visual.model_cfg["eos_token"] == "<|café|>"
        assert visual.preprocess_cfg["eos_token"] == "<|café|>"

    def test_visual_encoder_returns_json_embedding(
        self,
        pil_image: Image.Image,
        mocker: MockerFixture,
        clip_model_cfg: dict[str, Any],
        clip_preprocess_cfg: dict[str, Any],
    ) -> None:
        mocker.patch.object(OpenClipVisualEncoder, "download")
        mocker.patch.object(OpenClipVisualEncoder, "model_cfg", clip_model_cfg)
        mocker.patch.object(OpenClipVisualEncoder, "preprocess_cfg", clip_preprocess_cfg)
        session = mocker.patch.object(InferenceModel, "_make_session", autospec=True).return_value
        session.run.return_value = [[self.embedding]]

        encoded = OpenClipVisualEncoder(_CLIP_MODEL, cache_dir="test_cache").predict(pil_image)
        assert isinstance(encoded, str)
        parsed = orjson.loads(encoded)
        assert isinstance(parsed, list) and len(parsed) == clip_model_cfg["embed_dim"]
        session.run.assert_called_once()

    def test_textual_encoder_returns_json_embedding(
        self,
        mocker: MockerFixture,
        clip_model_cfg: dict[str, Any],
        clip_tokenizer_cfg: dict[str, Any],
    ) -> None:
        session, _ = self._patch_textual_encoder(mocker, OpenClipTextualEncoder, clip_model_cfg, clip_tokenizer_cfg)
        session.run.return_value = [[self.embedding]]

        encoded = OpenClipTextualEncoder(_CLIP_MODEL, cache_dir="test_cache").predict("test search query")
        assert isinstance(encoded, str)
        parsed = orjson.loads(encoded)
        assert isinstance(parsed, list) and len(parsed) == clip_model_cfg["embed_dim"]
        session.run.assert_called_once()

    def test_predict_forwards_per_call_language_for_nllb_without_persisting(
        self,
        mocker: MockerFixture,
        clip_model_cfg: dict[str, Any],
        clip_tokenizer_cfg: dict[str, Any],
    ) -> None:
        ids = list(range(77))
        session, tokenizer = self._patch_textual_encoder(
            mocker, OpenClipTextualEncoder, clip_model_cfg, clip_tokenizer_cfg, ids=ids
        )
        session.run.return_value = [[self.embedding]]

        encoder = OpenClipTextualEncoder(_NLLB_MODEL, cache_dir="test_cache")
        encoder.predict("test search query", language="de")
        tokenizer.encode.assert_called_once_with("deu_Latntest search query")

        tokenizer.encode.reset_mock()
        encoder.predict("another query")
        tokenizer.encode.assert_called_once_with("another query")

    @pytest.mark.parametrize(
        ("extra_text_cfg", "raw_text", "expected_text"),
        [
            ({}, "test   search query", "test search query"),
            ({"tokenizer_kwargs": {"clean": "canonicalize"}}, "Test   Search Query!", "test search query"),
        ],
    )
    def test_openclip_tokenizer_whitespace_and_canonicalize(
        self,
        mocker: MockerFixture,
        clip_model_cfg: dict[str, Any],
        clip_tokenizer_cfg: dict[str, Any],
        extra_text_cfg: dict[str, Any],
        raw_text: str,
        expected_text: str,
    ) -> None:
        ids = list(range(10, 87))
        cfg = {**clip_model_cfg, "text_cfg": {**clip_model_cfg["text_cfg"], **extra_text_cfg}}
        _, tokenizer = self._patch_textual_encoder(
            mocker, OpenClipTextualEncoder, cfg, clip_tokenizer_cfg, ids=ids
        )

        encoder = OpenClipTextualEncoder(_CLIP_MODEL, cache_dir="test_cache")
        encoder._load()
        tokens = encoder.tokenize(raw_text)
        assert tokens["text"].shape == (1, 77)
        assert tokens["text"].dtype == np.int32
        np.testing.assert_array_equal(tokens["text"], np.array([ids], dtype=np.int32))
        tokenizer.encode.assert_called_once_with(expected_text)

    @pytest.mark.parametrize(
        ("model_name", "language", "expected_text", "warns"),
        [
            (_NLLB_MODEL, "de", "deu_Latntest search query", False),
            (_NLLB_MODEL, "de-CH", "deu_Latntest search query", False),
            (_NLLB_MODEL, "unknown", "eng_Latntest search query", True),
            (_CLIP_MODEL, "de", "test search query", False),
        ],
    )
    def test_openclip_tokenizer_flores_language_handling(
        self,
        mocker: MockerFixture,
        clip_model_cfg: dict[str, Any],
        clip_tokenizer_cfg: dict[str, Any],
        warning: mock.Mock,
        model_name: str,
        language: str,
        expected_text: str,
        warns: bool,
    ) -> None:
        ids = list(range(77))
        _, tokenizer = self._patch_textual_encoder(
            mocker, OpenClipTextualEncoder, clip_model_cfg, clip_tokenizer_cfg, ids=ids
        )
        encoder = OpenClipTextualEncoder(model_name, cache_dir="test_cache")
        encoder._load()
        encoder.tokenize("test search query", language=language)

        tokenizer.encode.assert_called_once_with(expected_text)
        if warns:
            warning.assert_called_once_with("Language 'unknown' not found, defaulting to 'en'")
        else:
            warning.assert_not_called()

    def test_mclip_tokenizer_outputs_ids_and_attention_mask(
        self,
        mocker: MockerFixture,
        clip_model_cfg: dict[str, Any],
        clip_tokenizer_cfg: dict[str, Any],
    ) -> None:
        ids = list(range(77))
        mask = [1 if i < 20 else 0 for i in range(77)]
        self._patch_textual_encoder(
            mocker, MClipTextualEncoder, clip_model_cfg, clip_tokenizer_cfg, ids=ids, attention_mask=mask
        )

        encoder = MClipTextualEncoder(_CLIP_MODEL, cache_dir="test_cache")
        encoder._load()
        tokens = encoder.tokenize("test search query")

        assert set(tokens) >= {"input_ids", "attention_mask"}
        assert tokens["input_ids"].shape == (1, 77)
        assert tokens["attention_mask"].shape == (1, 77)
        np.testing.assert_array_equal(tokens["input_ids"], np.array([ids], dtype=np.int32))
        np.testing.assert_array_equal(tokens["attention_mask"], np.array([mask], dtype=np.int32))


@pytest.fixture
def batch_axis(mocker: MockerFixture) -> SimpleNamespace:
    """Stub ONNX rewriting dependencies exercised by `FaceRecognizer._add_batch_axis`."""
    mocker.patch("frameleaf_ml.models.base.InferenceModel.download")
    mocker.patch.object(FaceRecognizer, "download")
    mocker.patch("frameleaf_ml.models.facial_recognition.recognition.convert_model_from_external_data")
    mocker.patch("frameleaf_ml.models.facial_recognition.recognition.TemporaryDirectory")
    mocker.patch("frameleaf_ml.models.facial_recognition.recognition.Path")
    return SimpleNamespace(
        runtime_cache=mocker.patch("frameleaf_ml.models.facial_recognition.recognition.runtime_cache_dir"),
        onnx=mocker.patch("frameleaf_ml.models.facial_recognition.recognition.onnx", autospec=True),
        update_dims=mocker.patch(
            "frameleaf_ml.models.facial_recognition.recognition.update_inputs_outputs_dims", autospec=True
        ),
    )


class TestFaceRecognition:
    def test_detection_decodes_sorts_and_filters_per_request(
        self, stub_session: Callable[..., mock.Mock], mocker: MockerFixture
    ) -> None:
        mocker.patch.object(FaceDetector, "load")
        detector = FaceDetector("buffalo_s", cache_dir="test_cache")
        detector.session = stub_session((1, 3, 640, 640), outputs=make_scrfd_heads([(10, 10, 0.9), (50, 50, 0.8)]))

        faces = detector.predict(Image.new("RGB", (640, 640)), minScore=0.7)
        assert set(faces) == {"boxes", "scores", "landmarks"}
        assert faces["boxes"].tolist() == [_scrfd_box_at(10, 10), _scrfd_box_at(50, 50)]
        assert np.allclose(faces["scores"], [0.9, 0.8])
        assert faces["landmarks"].shape == (2, 5, 2)
        assert np.allclose(faces["landmarks"][0], _scrfd_landmarks_at(10, 10))
        assert np.allclose(faces["landmarks"][1], _scrfd_landmarks_at(50, 50))

        detector.session = stub_session((1, 3, 640, 640), outputs=make_scrfd_heads([(10, 10, 0.9), (50, 50, 0.5)]))
        assert detector.predict(Image.new("RGB", (640, 640)), minScore=0.7)["boxes"].shape[0] == 1
        assert detector.predict(Image.new("RGB", (640, 640)), minScore=0.4)["boxes"].shape[0] == 2

    def test_detection_rescales_coordinates_to_original_image_dimensions(
        self, stub_session: Callable[..., mock.Mock], mocker: MockerFixture
    ) -> None:
        mocker.patch.object(FaceDetector, "load")
        detector = FaceDetector("buffalo_s", cache_dir="test_cache")
        detector.session = stub_session((1, 3, 640, 640), outputs=make_scrfd_heads([(10, 10, 0.9)]))

        faces = detector.predict(Image.new("RGB", (320, 320)), minScore=0.7)
        assert faces["boxes"].tolist() == [[coord / 2 for coord in _scrfd_box_at(10, 10)]]
        assert np.allclose(faces["landmarks"][0], _scrfd_landmarks_at(10, 10) / 2)

    def test_recognition_normalizes_crops_and_serializes_embeddings(
        self, stub_session: Callable[..., mock.Mock], mocker: MockerFixture
    ) -> None:
        mocker.patch.object(FaceRecognizer, "load")
        mocker.patch(
            "frameleaf_ml.models.facial_recognition.recognition.ort.get_available_providers",
            return_value=["CPUExecutionProvider"],
        )
        recognizer = FaceRecognizer("buffalo_s", cache_dir="test_cache")

        image = Image.new("RGB", (600, 800), (128, 128, 128))
        num_faces = 2
        landmarks = np.stack([ARCFACE_DST * 2 + [200, 300], ARCFACE_DST * 2 + [220, 320]]).astype(np.float32)
        boxes = np.random.default_rng(1).random((num_faces, 4), dtype=np.float32)
        scores = np.array([0.67] * num_faces, dtype=np.float32)
        embeddings = np.random.default_rng(2).random((num_faces, 512), dtype=np.float32)

        session = stub_session(("batch", 3, 112, 112), outputs=[embeddings])
        recognizer.session = session

        faces = recognizer.predict(image, {"boxes": boxes, "landmarks": landmarks, "scores": scores})
        assert len(faces) == num_faces
        for face in faces:
            assert set(face["boundingBox"]) == {"x1", "y1", "x2", "y2"}
            assert all(isinstance(v, np.float32) for v in face["boundingBox"].values())
            parsed = orjson.loads(face["embedding"])
            assert isinstance(parsed, list) and len(parsed) == 512
            assert isinstance(face.get("score"), np.float32)

        session.run.assert_called_once()
        crops = session.run.call_args.args[1]["input.1"]
        assert crops.shape == (num_faces, 3, 112, 112)
        assert crops.dtype == np.float32
        assert np.allclose(crops, (128 - 127.5) / 127.5, atol=1e-6)

    def test_recognition_short_circuits_empty_detections(
        self, pil_image: Image.Image, mocker: MockerFixture
    ) -> None:
        mocker.patch.object(FaceRecognizer, "load")
        mocker.patch(
            "frameleaf_ml.models.facial_recognition.recognition.ort.get_available_providers",
            return_value=["CPUExecutionProvider"],
        )
        recognizer = FaceRecognizer("buffalo_s", cache_dir="test_cache")
        session = mock.Mock()
        recognizer.session = session

        empty: FaceDetectionOutput = {
            "boxes": np.empty((0, 4), dtype=np.float32),
            "landmarks": np.empty((0, 5, 2), dtype=np.float32),
            "scores": np.empty(0, dtype=np.float32),
        }
        assert recognizer.predict(pil_image, empty) == []
        session.run.assert_not_called()

    def test_recognition_splits_faces_according_to_batch_size(
        self, pil_image: Image.Image, stub_session: Callable[..., mock.Mock], mocker: MockerFixture
    ) -> None:
        mocker.patch.object(FaceRecognizer, "load")
        mocker.patch(
            "frameleaf_ml.models.facial_recognition.recognition.ort.get_available_providers",
            return_value=["CPUExecutionProvider"],
        )
        recognizer = FaceRecognizer("buffalo_s", cache_dir="test_cache")
        recognizer.batch_size = 2

        session = stub_session((1, 3, 112, 112))
        session.run.side_effect = lambda _, feed: [np.zeros((feed["input.1"].shape[0], 512), dtype=np.float32)]
        recognizer.session = session

        rng = np.random.default_rng(3)
        detections: FaceDetectionOutput = {
            "boxes": rng.random((5, 4), dtype=np.float32),
            "landmarks": (rng.random((5, 5, 2), dtype=np.float32) * 100),
            "scores": np.array([0.67] * 5, dtype=np.float32),
        }
        assert len(recognizer.predict(pil_image, detections)) == 5
        assert [call.args[1]["input.1"].shape[0] for call in session.run.call_args_list] == [2, 2, 1]

    @pytest.mark.parametrize(
        ("num_faces", "batch_size"), [(0, 2), (1, 1), (1, 4), (5, 2), (17, 4), (17, 1), (17, None)]
    )
    @pytest.mark.parametrize("image_type", ["array", "pil", "bytes", "grayscale"])
    def test_recognition_prepares_crops_incrementally_with_exact_pixels(
        self,
        num_faces: int,
        batch_size: int | None,
        image_type: str,
        stub_session: Callable[..., mock.Mock],
        mocker: MockerFixture,
    ) -> None:
        mocker.patch.object(FaceRecognizer, "load")
        recognizer = FaceRecognizer("buffalo_s", cache_dir="test_cache")
        recognizer.batch_size = batch_size

        rgb_array = np.random.default_rng(42).integers(0, 256, (240, 320, 3), dtype=np.uint8)
        pil = Image.fromarray(rgb_array)
        if image_type == "grayscale":
            pil = pil.convert("L")
            rgb_array = np.asarray(pil.convert("RGB"))
        image_input: Any = rgb_array if image_type == "array" else pil
        if image_type == "bytes":
            buf = BytesIO()
            pil.save(buf, format="PNG")
            image_input = buf.getvalue()

        landmarks = np.stack(
            [ARCFACE_DST * (1 + i / 20) + [i * 7 - 15, i * 5] for i in range(max(num_faces, 1))]
        ).astype(np.float32)[:num_faces]
        detections: FaceDetectionOutput = {
            "boxes": np.arange(num_faces * 4, dtype=np.float32).reshape(num_faces, 4),
            "landmarks": landmarks,
            "scores": np.linspace(0.5, 0.9, num_faces, dtype=np.float32),
        }

        expected = (
            np.stack([align_face(rgb_array, kps).transpose(2, 0, 1) for kps in landmarks]) if num_faces else None
        )
        if expected is not None:
            expected *= 1.0 / 127.5
            expected -= 1.0

        prepared = 0
        consumed = 0

        def counting_align(img: Any, kps: Any) -> Any:
            nonlocal prepared
            prepared += 1
            return align_face(img, kps)

        def infer(_: Any, feed: Any) -> list[np.ndarray]:
            nonlocal consumed
            crops = feed["input.1"]
            count = crops.shape[0]
            consumed += count
            assert prepared == consumed
            assert count <= (batch_size or num_faces)
            assert expected is not None
            assert crops.shape[1:] == (3, 112, 112)
            assert crops.dtype == np.float32
            assert crops.tobytes() == expected[consumed - count : consumed].tobytes()
            return [crops.reshape(count, -1)[:, :512].copy()]

        mocker.patch("frameleaf_ml.models.facial_recognition.recognition.align_face", side_effect=counting_align)
        session = stub_session(("batch", 3, 112, 112))
        session.run.side_effect = infer
        recognizer.session = session

        result = recognizer.predict(image_input if num_faces else b"not an image", detections)
        assert prepared == consumed == num_faces
        assert len(result) == num_faces
        for idx, face in enumerate(result):
            assert expected is not None
            expected_json = orjson.dumps(expected[idx].reshape(-1)[:512], option=orjson.OPT_SERIALIZE_NUMPY).decode()
            assert face["embedding"] == expected_json
            assert list(face["boundingBox"].values()) == detections["boxes"][idx].tolist()
            assert face["score"] == detections["scores"][idx]

    def test_recognition_rewrites_static_batch_axis_into_runtime_cache(
        self, batch_axis: SimpleNamespace, ort_session: mock.Mock, path: mock.Mock, mocker: MockerFixture
    ) -> None:
        mocker.patch(
            "frameleaf_ml.models.facial_recognition.recognition.ort.get_available_providers",
            return_value=["CPUExecutionProvider"],
        )
        ort_session.return_value.get_inputs.return_value = [SimpleNamespace(name="input.1", shape=(1, 3, 224, 224))]
        ort_session.return_value.get_outputs.return_value = [SimpleNamespace(name="output.1", shape=(1, 800))]
        path.return_value.__truediv__.return_value.__truediv__.return_value.suffix = ".onnx"

        proto = mock.Mock()
        in_info = mock.Mock(name="input_info")
        in_info.name = "input.1"
        in_info.type.tensor_type.shape.dim = [SimpleNamespace(dim_value=d) for d in (1, 3, 224, 224)]
        out_info = mock.Mock(name="output_info")
        out_info.name = "output.1"
        out_info.type.tensor_type.shape.dim = [SimpleNamespace(dim_value=d) for d in (1, 800)]
        proto.graph.input = [in_info]
        proto.graph.output = [out_info]

        batch_axis.onnx.load.return_value = proto
        batch_axis.runtime_cache.return_value.__truediv__.return_value.suffix = ".onnx"

        recognizer = FaceRecognizer("buffalo_s", cache_dir=path)
        recognizer.load()

        assert recognizer.batch_size is None
        batch_axis.update_dims.assert_called_once_with(
            proto, {"input.1": ["batch", 3, 224, 224]}, {"output.1": ["batch", 800]}
        )
        batch_axis.runtime_cache.assert_called_once_with(recognizer.model_path, beside_model=False)
        batch_axis.onnx.save.assert_called_once()
        assert batch_axis.onnx.save.call_args.args[1] != recognizer.model_path

    def test_recognition_skips_batch_axis_rewrite_when_dynamic_already(
        self, batch_axis: SimpleNamespace, ort_session: mock.Mock, path: mock.Mock, mocker: MockerFixture
    ) -> None:
        mocker.patch(
            "frameleaf_ml.models.facial_recognition.recognition.ort.get_available_providers",
            return_value=["CPUExecutionProvider"],
        )
        path.return_value.__truediv__.return_value.__truediv__.return_value.suffix = ".onnx"
        ort_session.return_value.get_inputs.return_value = [
            SimpleNamespace(name="input.1", shape=("batch", 3, 224, 224))
        ]
        ort_session.return_value.get_outputs.return_value = [SimpleNamespace(name="output.1", shape=("batch", 800))]

        recognizer = FaceRecognizer("buffalo_s", cache_dir=path)
        recognizer.load()

        assert recognizer.batch_size is None
        batch_axis.update_dims.assert_not_called()
        batch_axis.onnx.load.assert_not_called()
        batch_axis.onnx.save.assert_not_called()

    @pytest.mark.parametrize(
        "available_providers",
        [
            pytest.param(["OpenVINOExecutionProvider", "CPUExecutionProvider"], id="openvino"),
            pytest.param(["MIGraphXExecutionProvider", "CPUExecutionProvider"], id="migraphx"),
        ],
    )
    def test_recognition_keeps_batch_size_one_on_static_only_providers(
        self,
        batch_axis: SimpleNamespace,
        ort_session: mock.Mock,
        path: mock.Mock,
        ort_pybind: mock.Mock,
        mocker: MockerFixture,
        available_providers: list[str],
    ) -> None:
        ort_pybind.get_available_openvino_device_ids.return_value = ["CPU"]
        mocker.patch(
            "frameleaf_ml.models.facial_recognition.recognition.ort.get_available_providers",
            return_value=available_providers,
        )
        path.return_value.__truediv__.return_value.__truediv__.return_value.suffix = ".onnx"
        ort_session.return_value.get_inputs.return_value = [SimpleNamespace(name="input.1", shape=(1, 3, 224, 224))]
        ort_session.return_value.get_outputs.return_value = [SimpleNamespace(name="output.1", shape=(1, 800))]

        recognizer = FaceRecognizer("buffalo_s", cache_dir=path)
        recognizer.load()

        assert recognizer.batch_size == 1
        batch_axis.update_dims.assert_not_called()
        batch_axis.onnx.load.assert_not_called()
        batch_axis.onnx.save.assert_not_called()

    def test_recognition_applies_only_matching_max_batch_size_setting(self, mocker: MockerFixture) -> None:
        mocker.patch(
            "frameleaf_ml.models.facial_recognition.recognition.ort.get_available_providers",
            return_value=["CPUExecutionProvider"],
        )
        mocker.patch.object(settings, "max_batch_size", MaxBatchSize(facial_recognition=2))
        assert FaceRecognizer("buffalo_l", cache_dir="test_cache").batch_size == 2

        mocker.patch.object(settings, "max_batch_size", MaxBatchSize(ocr=2))
        assert FaceRecognizer("buffalo_l", cache_dir="test_cache").batch_size is None


class TestOcr:
    @staticmethod
    def _mock_model_payload(snapshot_download: mock.Mock, payload: bytes) -> None:
        def _fake_download(repo_id: str, *, local_dir: Path, allow_patterns: list[str], **kwargs: Any) -> str:
            subdir = allow_patterns[0].removesuffix("/*")
            dest = Path(local_dir) / subdir / "model.onnx"
            dest.parent.mkdir(parents=True, exist_ok=True)
            dest.write_bytes(payload)
            return str(local_dir)

        snapshot_download.side_effect = _fake_download

    @pytest.mark.parametrize(
        ("model_cls", "model_name", "repo"),
        [
            (TextDetector, "PP-OCRv5_mobile", "frameleaf/PP-OCRv5_mobile"),
            (TextRecognizer, "PP-OCRv5_mobile", "frameleaf/PP-OCRv5_mobile"),
            (TextDetector, "PP-OCRv5_server", "frameleaf/PP-OCRv5_server"),
            (TextRecognizer, "CH__PP-OCRv5_server", "frameleaf/PP-OCRv5_server"),
            (TextDetector, "LATIN__PP-OCRv5_mobile", "frameleaf/PP-OCRv5_mobile"),
            (TextRecognizer, "LATIN__PP-OCRv5_mobile", "frameleaf/LATIN__PP-OCRv5_mobile"),
            (TextRecognizer, "KOREAN__PP-OCRv5_mobile", "frameleaf/KOREAN__PP-OCRv5_mobile"),
            (TextDetector, "PP-OCRv6_tiny", "frameleaf/PP-OCRv6_tiny"),
            (TextRecognizer, "PP-OCRv6_medium", "frameleaf/PP-OCRv6_medium"),
        ],
    )
    def test_ocr_download_fetches_from_configured_source_and_verifies_hash(
        self,
        snapshot_download: mock.Mock,
        mocker: MockerFixture,
        tmp_path: Path,
        model_cls: type[InferenceModel],
        model_name: str,
        repo: str,
    ) -> None:
        mocker.patch.object(settings, "model_source_url", "https://models.example.com/")
        payload = b"onnx bytes"
        pinned = get_ocr_model_file(model_name, model_cls.identity[0])
        mocker.patch(
            "frameleaf_ml.models.ocr.source.get_ocr_model_file",
            return_value=pinned._replace(sha256=hashlib.sha256(payload).hexdigest()),
        )
        self._mock_model_payload(snapshot_download, payload)

        model = model_cls(model_name, cache_dir=tmp_path)
        model.download()

        snapshot_download.assert_called_once_with(
            repo,
            cache_dir=tmp_path,
            local_dir=tmp_path,
            allow_patterns=[f"{model.model_type.value}/*"],
            endpoint="https://models.example.com",
            token=False,
        )
        assert model.model_path == tmp_path / model.model_type.value / "model.onnx"
        assert model.model_path.read_bytes() == payload

    @pytest.mark.parametrize("model_cls", [TextDetector, TextRecognizer])
    def test_ocr_download_removes_corrupted_file_on_checksum_mismatch(
        self, snapshot_download: mock.Mock, tmp_path: Path, model_cls: type[InferenceModel]
    ) -> None:
        self._mock_model_payload(snapshot_download, b"not the pinned export")
        model = model_cls("PP-OCRv5_mobile", cache_dir=tmp_path)

        with pytest.raises(ModelUnavailableError, match="checksum") as exc_info:
            model.download()
        assert "frameleaf/PP-OCRv5_mobile" in str(exc_info.value)
        assert not model.model_path.exists()

    def test_ocr_download_reports_missing_expected_file(
        self, snapshot_download: mock.Mock, tmp_path: Path
    ) -> None:
        model = TextRecognizer("EN__PP-OCRv5_mobile", cache_dir=tmp_path)
        with pytest.raises(ModelUnavailableError, match="recognition/model.onnx") as exc_info:
            model.download()
        assert "frameleaf/EN__PP-OCRv5_mobile" in str(exc_info.value)
        assert "https://huggingface.co" in str(exc_info.value)

    def test_all_paddle_ocr_models_have_valid_sha256_pins(self) -> None:
        pattern = re.compile(r"([A-Z]+__)?PP-OCRv5_(mobile|server)|PP-OCRv6_(tiny|small|medium)")
        for model_name in _PADDLE_MODELS:
            assert get_model_source(model_name) == ModelSource.PADDLE
            for model_type in (ModelType.DETECTION, ModelType.RECOGNITION):
                pin = get_ocr_model_file(model_name, model_type)
                assert pattern.fullmatch(pin.repo)
                assert len(pin.sha256) == 64
                int(pin.sha256, 16)

        for size in ("tiny", "small", "medium"):
            det_pin = get_ocr_model_file(f"PP-OCRv6_{size}", ModelType.DETECTION)
            rec_pin = get_ocr_model_file(f"PP-OCRv6_{size}", ModelType.RECOGNITION)
            assert det_pin.repo == rec_pin.repo == f"PP-OCRv6_{size}"
            assert det_pin.sha256 != rec_pin.sha256

    def test_detector_min_score_applies_per_request_without_mutating_default(self, path: mock.Mock) -> None:
        path.return_value.__truediv__.return_value.__truediv__.return_value.suffix = ".onnx"
        detector = TextDetector("PP-OCRv5_mobile", cache_dir="test_cache")
        probs = np.zeros((1, 1, 64, 64), dtype=np.float32)
        probs[..., 16:32, 8:56] = 0.6
        detector.session = mock.Mock()
        detector.session.get_inputs.return_value = [SimpleNamespace(name="input.1", shape=(1, 3, 64, 64))]
        detector.session.run.return_value = [probs]
        image = Image.new("RGB", (64, 64))

        assert len(detector._predict(image, minScore=0.5)["boxes"]) == 1
        assert len(detector._predict(image, minScore=0.9)["boxes"]) == 0
        assert len(detector._predict(image)["boxes"]) == 1

    @pytest.mark.parametrize(("max_resolution", "short_side"), [(736, 736), (1000, 1024), (1080, 1088), (1088, 1088)])
    def test_detector_rounds_max_resolution_up_to_multiple_of_32(
        self, path: mock.Mock, max_resolution: int, short_side: int
    ) -> None:
        path.return_value.__truediv__.return_value.__truediv__.return_value.suffix = ".onnx"
        detector = TextDetector("PP-OCRv5_mobile", cache_dir="test_cache")
        detector.session = mock.Mock()
        detector.session.get_inputs.return_value = [SimpleNamespace(name="input.1", shape=(1, 3, -1, -1))]
        detector.session.run.return_value = [np.zeros((1, 1, short_side, 2 * short_side), dtype=np.float32)]

        detector._predict(Image.new("RGB", (4000, 2000)), maxResolution=max_resolution)
        fed = detector.session.run.call_args.args[1]["input.1"]
        assert fed.shape == (1, 3, short_side, 2 * short_side)

    def test_recognizer_min_score_is_per_request(self, path: mock.Mock, mocker: MockerFixture) -> None:
        path.return_value.__truediv__.return_value.__truediv__.return_value.suffix = ".onnx"
        recognizer = TextRecognizer("PP-OCRv5_mobile", cache_dir="test_cache")
        recognizer.session = mock.Mock()
        recognizer.session.get_inputs.return_value = [SimpleNamespace(name="input.1", shape=(1, 3, 48, 96))]
        recognizer.session.run.return_value = [np.zeros((1, 4, 8), dtype=np.float32)]
        recognizer.decoder = mock.Mock()
        recognizer.decoder.decode.return_value = (["hello"], np.array([0.8], dtype=np.float32))
        mocker.patch.object(recognizer, "_crop", return_value=np.zeros((48, 96, 3), dtype=np.uint8))

        image = Image.new("RGB", (100, 50))
        texts = {
            "boxes": np.array([[[0, 0], [96, 0], [96, 48], [0, 48]]], dtype=np.float32),
            "scores": np.array([0.9], dtype=np.float32),
        }
        assert recognizer._predict(image, texts, minScore=0.7)["text"] == ["hello"]
        assert recognizer._predict(image, texts)["text"] == []

    def test_recognizer_batch_size_defaults_and_overrides(
        self, ort_session: mock.Mock, path: mock.Mock, mocker: MockerFixture
    ) -> None:
        path.return_value.__truediv__.return_value.__truediv__.return_value.suffix = ".onnx"
        mocker.patch("frameleaf_ml.models.base.InferenceModel.download")

        assert TextRecognizer("PP-OCRv5_mobile", cache_dir="test_cache").batch_size == 6

        mocker.patch.object(settings, "max_batch_size", MaxBatchSize(ocr=4))
        assert TextRecognizer("PP-OCRv5_mobile", cache_dir="test_cache").batch_size == 4

        mocker.patch.object(settings, "max_batch_size", MaxBatchSize(facial_recognition=3))
        assert TextRecognizer("PP-OCRv5_mobile", cache_dir="test_cache").batch_size == 6


@pytest.mark.asyncio
class TestCache:
    async def test_caches_instances_and_forwards_kwargs(self, mock_get_model: mock.Mock) -> None:
        cache = ModelCache()
        await cache.get("test_model", ModelType.RECOGNITION, ModelTask.FACIAL_RECOGNITION, cache_dir="test_cache")
        await cache.get("test_model", ModelType.RECOGNITION, ModelTask.FACIAL_RECOGNITION, cache_dir="test_cache")
        assert len(cache.cache._cache) == 1
        mock_get_model.assert_called_once_with(
            "test_model", ModelType.RECOGNITION, ModelTask.FACIAL_RECOGNITION, cache_dir="test_cache"
        )

    async def test_separates_entries_by_type_and_acceleration(self, mock_get_model: mock.Mock) -> None:
        cache = ModelCache()
        await cache.get("clip_model", ModelType.VISUAL, ModelTask.SEARCH)
        await cache.get("clip_model", ModelType.TEXTUAL, ModelTask.SEARCH)
        assert len(cache.cache._cache) == 2

        await cache.get(
            _QWEN_MODEL, ModelType.VISUAL, ModelTask.IMAGE_DESCRIPTION, acceleration="openvino", device="AUTO"
        )
        await cache.get(_QWEN_MODEL, ModelType.VISUAL, ModelTask.IMAGE_DESCRIPTION, acceleration="cuda", device="AUTO")
        assert len(cache.cache._cache) == 4
        assert mock_get_model.call_count == 4

    async def test_coalesces_concurrent_cache_misses(
        self, mock_get_model: mock.Mock, monkeypatch: MonkeyPatch
    ) -> None:
        cache = ModelCache(timeout=1)
        mock_get_model.side_effect = lambda *args, **kwargs: SimpleNamespace()
        real_get = cache.cache.get

        async def yielding_get(*args: Any, **kwargs: Any) -> Any:
            val = await real_get(*args, **kwargs)
            await asyncio.sleep(0)
            return val

        monkeypatch.setattr(cache.cache, "get", yielding_get)
        instances = await asyncio.gather(*[cache.get("test", ModelType.VISUAL, ModelTask.SEARCH) for _ in range(20)])
        assert mock_get_model.call_count == 1
        assert all(inst is instances[0] for inst in instances)

    @pytest.mark.parametrize(
        ("first", "second"),
        [
            ({"device": "CPU", "acceleration": "cuda"}, {"device": "GPU", "acceleration": "cuda"}),
            ({"device": "CPU", "acceleration": "cuda"}, {"device": "CPU", "acceleration": "openvino"}),
            ({"device": "ab", "acceleration": "c"}, {"device": "a", "acceleration": "bc"}),
        ],
    )
    async def test_distinct_identity_fields_never_collide(
        self, mock_get_model: mock.Mock, first: dict[str, str], second: dict[str, str]
    ) -> None:
        cache = ModelCache()
        mock_get_model.side_effect = lambda *args, **kwargs: SimpleNamespace()
        one = await cache.get("test", ModelType.VISUAL, ModelTask.IMAGE_DESCRIPTION, **first)
        two = await cache.get("test", ModelType.VISUAL, ModelTask.IMAGE_DESCRIPTION, **second)
        assert one is not two
        assert await cache.get("test", ModelType.VISUAL, ModelTask.IMAGE_DESCRIPTION, **first) is one
        assert mock_get_model.call_count == 2

    async def test_prediction_options_do_not_split_cache_entries(self, mock_get_model: mock.Mock) -> None:
        cache = ModelCache()
        one = await cache.get("test", ModelType.VISUAL, ModelTask.SEARCH, ttl=100, threshold=0.5)
        two = await cache.get("test", ModelType.VISUAL, ModelTask.SEARCH, ttl=200, threshold=0.8)
        assert one is two
        mock_get_model.assert_called_once()

    async def test_ttl_expiration_evicts_and_reconstructs_model(
        self, mock_get_model: mock.Mock, monkeypatch: MonkeyPatch
    ) -> None:
        loop = asyncio.get_running_loop()
        monkeypatch.setattr(loop, "time", lambda: 1000.0)
        cache = ModelCache()
        mock_get_model.side_effect = lambda *args, **kwargs: SimpleNamespace()

        first = await cache.get("test", ModelType.VISUAL, ModelTask.SEARCH, ttl=100)
        key = next(iter(cache.cache._cache))
        timer = cache.cache._handlers[key]
        assert timer.when() == 1100.0

        timer._run()
        timer.cancel()
        assert key not in cache.cache._cache

        second = await cache.get("test", ModelType.VISUAL, ModelTask.SEARCH, ttl=100)
        assert second is not first
        assert mock_get_model.call_count == 2

    @pytest.mark.parametrize("revalidate", [False, True])
    async def test_ttl_revalidation_extends_timer_only_when_enabled(
        self, mock_get_model: mock.Mock, monkeypatch: MonkeyPatch, revalidate: bool
    ) -> None:
        loop = asyncio.get_running_loop()
        clock = 1000.0
        monkeypatch.setattr(loop, "time", lambda: clock)
        cache = ModelCache(revalidate=revalidate)

        entry = await cache.get("test", ModelType.VISUAL, ModelTask.SEARCH, ttl=100)
        key = next(iter(cache.cache._cache))
        initial_timer = cache.cache._handlers[key]

        clock = 1050.0
        assert await cache.get("test", ModelType.VISUAL, ModelTask.SEARCH, ttl=100) is entry
        assert cache.cache._handlers[key].when() == (1150.0 if revalidate else 1100.0)
        assert initial_timer.cancelled() == revalidate

    async def test_revalidation_preserves_infinite_ttl_entries(self, mock_get_model: mock.Mock) -> None:
        cache = ModelCache(revalidate=True)
        entry = await cache.get("test", ModelType.VISUAL, ModelTask.SEARCH, ttl=0)
        assert await cache.get("test", ModelType.VISUAL, ModelTask.SEARCH, ttl=100) is entry
        assert not cache.cache._handlers

    @mock.patch("frameleaf_ml.models.cache.SimpleMemoryCache.expire")
    async def test_revalidation_delegates_to_memory_cache_expire(
        self, mock_expire: mock.Mock, mock_get_model: mock.Mock
    ) -> None:
        cache = ModelCache(revalidate=True)
        await cache.get("test_model", ModelType.RECOGNITION, ModelTask.FACIAL_RECOGNITION, ttl=100)
        await cache.get("test_model", ModelType.RECOGNITION, ModelTask.FACIAL_RECOGNITION, ttl=100)
        mock_expire.assert_called_once_with(mock.ANY, 100)

    async def test_failed_creation_or_cancelled_write_remains_retryable(
        self, mock_get_model: mock.Mock, monkeypatch: MonkeyPatch
    ) -> None:
        cache = ModelCache()
        instance = SimpleNamespace()
        mock_get_model.side_effect = [ValueError("construction failed"), instance]
        with pytest.raises(ValueError, match="construction failed"):
            await cache.get("test", ModelType.VISUAL, ModelTask.SEARCH)
        assert not cache.cache._cache
        assert await cache.get("test", ModelType.VISUAL, ModelTask.SEARCH) is instance

        cache2 = ModelCache()
        mock_get_model.side_effect = lambda *args, **kwargs: SimpleNamespace()
        started = asyncio.Event()
        real_set = cache2.cache.set

        async def stalled_set(*args: Any, **kwargs: Any) -> None:
            started.set()
            await asyncio.Event().wait()

        monkeypatch.setattr(cache2.cache, "set", stalled_set)
        task = asyncio.create_task(cache2.get("test", ModelType.VISUAL, ModelTask.SEARCH))
        await asyncio.wait_for(started.wait(), timeout=1)
        task.cancel()
        with pytest.raises(asyncio.CancelledError):
            await task

        monkeypatch.setattr(cache2.cache, "set", real_set)
        recovered = await asyncio.wait_for(cache2.get("test", ModelType.VISUAL, ModelTask.SEARCH), timeout=1)
        assert await cache2.get("test", ModelType.VISUAL, ModelTask.SEARCH) is recovered

    async def test_identity_normalization_and_unknown_acceleration_coalescing(self, mock_get_model: mock.Mock) -> None:
        cache = ModelCache()
        mock_get_model.side_effect = lambda *args, **kwargs: SimpleNamespace()

        one = await cache.get(
            "test", ModelType.VISUAL, ModelTask.IMAGE_DESCRIPTION, device="CPU", acceleration="OpenVINO"
        )
        same = await cache.get(
            "test", ModelType.VISUAL, ModelTask.IMAGE_DESCRIPTION, device=" cpu ", acceleration="openvino"
        )
        assert same is one
        assert mock_get_model.call_count == 1
        assert mock_get_model.call_args.kwargs["device"] == "CPU"

        cache2 = ModelCache()
        mock_get_model.reset_mock()
        auto = await cache2.get("test", ModelType.VISUAL, ModelTask.IMAGE_DESCRIPTION, acceleration="auto")
        assert await cache2.get("test", ModelType.VISUAL, ModelTask.IMAGE_DESCRIPTION, acceleration="made-up") is auto
        assert await cache2.get("test", ModelType.VISUAL, ModelTask.IMAGE_DESCRIPTION) is auto
        assert await cache2.get("test", ModelType.VISUAL, ModelTask.IMAGE_DESCRIPTION, acceleration="cuda") is not auto
        assert mock_get_model.call_count == 2

    async def test_lru_eviction_and_self_eviction_deadline(
        self, mock_get_model: mock.Mock, monkeypatch: MonkeyPatch
    ) -> None:
        cache = ModelCache(max_entries=2)
        mock_get_model.side_effect = lambda *args, **kwargs: SimpleNamespace()

        first = await cache.get("a", ModelType.VISUAL, ModelTask.SEARCH)
        second = await cache.get("b", ModelType.VISUAL, ModelTask.SEARCH)
        assert await cache.get("a", ModelType.VISUAL, ModelTask.SEARCH) is first
        await cache.get("c", ModelType.VISUAL, ModelTask.SEARCH)
        assert {key[0] for key in cache.cache._cache} == {"a", "c"}
        assert await cache.get("b", ModelType.VISUAL, ModelTask.SEARCH) is not second
        assert {key[0] for key in cache.cache._cache} == {"c", "b"}
        assert mock_get_model.call_count == 4

        cache2 = ModelCache()
        mock_get_model.reset_mock()
        item = await cache2.get("test", ModelType.VISUAL, ModelTask.IMAGE_DESCRIPTION, device="GPU")
        item.evict_at = 100.0
        monkeypatch.setattr("frameleaf_ml.models.cache.time.monotonic", lambda: 99.0)
        assert await cache2.get("test", ModelType.VISUAL, ModelTask.IMAGE_DESCRIPTION, device="GPU") is item
        monkeypatch.setattr("frameleaf_ml.models.cache.time.monotonic", lambda: 100.0)
        assert await cache2.get("test", ModelType.VISUAL, ModelTask.IMAGE_DESCRIPTION, device="GPU") is not item
        assert mock_get_model.call_count == 2

    async def test_resolves_mclip_and_rejects_invalid_model_specs(self) -> None:
        cache = ModelCache()
        model = await cache.get(_MCLIP_MODEL, ModelType.TEXTUAL, ModelTask.SEARCH)
        assert isinstance(model, MClipTextualEncoder)
        assert model.model_name == _MCLIP_MODEL

        invalid_task: Any = SimpleNamespace(value="invalid")
        with pytest.raises(ValueError):
            await cache.get(_MCLIP_MODEL, ModelType.TEXTUAL, invalid_task)
        with pytest.raises(ValueError):
            await cache.get("unknown_model_name", ModelType.TEXTUAL, ModelTask.SEARCH)

    @pytest.mark.parametrize(
        ("env_vars", "expected_calls"),
        [
            (
                {
                    "MACHINE_LEARNING_PRELOAD__CLIP__TEXTUAL": _CLIP_MODEL,
                    "MACHINE_LEARNING_PRELOAD__CLIP__VISUAL": _CLIP_MODEL,
                },
                [
                    mock.call(_CLIP_MODEL, ModelType.TEXTUAL, ModelTask.SEARCH),
                    mock.call(_CLIP_MODEL, ModelType.VISUAL, ModelTask.SEARCH),
                ],
            ),
            (
                {
                    "MACHINE_LEARNING_PRELOAD__FACIAL_RECOGNITION__DETECTION": "buffalo_s",
                    "MACHINE_LEARNING_PRELOAD__FACIAL_RECOGNITION__RECOGNITION": "buffalo_s",
                },
                [
                    mock.call("buffalo_s", ModelType.DETECTION, ModelTask.FACIAL_RECOGNITION),
                    mock.call("buffalo_s", ModelType.RECOGNITION, ModelTask.FACIAL_RECOGNITION),
                ],
            ),
            (
                {
                    "MACHINE_LEARNING_PRELOAD__OCR__DETECTION": "PP-OCRv5_mobile",
                    "MACHINE_LEARNING_PRELOAD__OCR__RECOGNITION": "PP-OCRv5_mobile",
                },
                [
                    mock.call("PP-OCRv5_mobile", ModelType.DETECTION, ModelTask.OCR),
                    mock.call("PP-OCRv5_mobile", ModelType.RECOGNITION, ModelTask.OCR),
                ],
            ),
            (
                {
                    "MACHINE_LEARNING_PRELOAD__CLIP__TEXTUAL": _CLIP_MODEL,
                    "MACHINE_LEARNING_PRELOAD__CLIP__VISUAL": _CLIP_MODEL,
                    "MACHINE_LEARNING_PRELOAD__FACIAL_RECOGNITION__DETECTION": "buffalo_s",
                    "MACHINE_LEARNING_PRELOAD__FACIAL_RECOGNITION__RECOGNITION": "buffalo_s",
                    "MACHINE_LEARNING_PRELOAD__OCR__DETECTION": "PP-OCRv5_mobile",
                    "MACHINE_LEARNING_PRELOAD__OCR__RECOGNITION": "PP-OCRv5_mobile",
                },
                [
                    mock.call(_CLIP_MODEL, ModelType.TEXTUAL, ModelTask.SEARCH),
                    mock.call(_CLIP_MODEL, ModelType.VISUAL, ModelTask.SEARCH),
                    mock.call("buffalo_s", ModelType.DETECTION, ModelTask.FACIAL_RECOGNITION),
                    mock.call("buffalo_s", ModelType.RECOGNITION, ModelTask.FACIAL_RECOGNITION),
                    mock.call("PP-OCRv5_mobile", ModelType.DETECTION, ModelTask.OCR),
                    mock.call("PP-OCRv5_mobile", ModelType.RECOGNITION, ModelTask.OCR),
                ],
            ),
        ],
    )
    async def test_preloads_configured_model_groups(
        self,
        monkeypatch: MonkeyPatch,
        mock_get_model: mock.Mock,
        env_vars: dict[str, str],
        expected_calls: list[Any],
    ) -> None:
        for key, value in env_vars.items():
            monkeypatch.setenv(key, value)

        loaded_settings = Settings()
        assert loaded_settings.preload is not None

        monkeypatch.setattr("frameleaf_ml.main.model_cache", ModelCache())
        await preload_models(loaded_settings.preload)
        mock_get_model.assert_has_calls(expected_calls, any_order=True)
        assert mock_get_model.call_count == len(expected_calls)


@pytest.mark.asyncio
class TestRequestState:
    async def test_schedules_and_cancels_idle_allocator_release(self, mocker: MockerFixture) -> None:
        release = mocker.patch("frameleaf_ml.main.allocator.release")
        mocker.patch.object(ml_main, "release", None)
        mocker.patch.object(ml_main, "active_requests", 0)
        mocker.patch.object(ml_main, "requests_since_release", 0)

        req1, req2 = ml_main.update_state(), ml_main.update_state()
        await req1.__anext__()
        await req2.__anext__()
        assert ml_main.active_requests == 2

        with pytest.raises(StopAsyncIteration):
            await req1.__anext__()
        assert ml_main.release is None

        with pytest.raises(StopAsyncIteration):
            await req2.__anext__()
        assert ml_main.active_requests == 0
        timer = ml_main.release
        assert timer is not None
        assert timer.when() - asyncio.get_running_loop().time() == pytest.approx(5, abs=0.5)
        release.assert_not_called()

        req3 = ml_main.update_state()
        await req3.__anext__()
        assert ml_main.release is None
        assert timer.cancelled()
        with pytest.raises(StopAsyncIteration):
            await req3.__anext__()
        assert ml_main.release is not None
        ml_main.release.cancel()

    async def test_releases_allocator_periodically_under_sustained_load(self, mocker: MockerFixture) -> None:
        release = mocker.patch("frameleaf_ml.main.allocator.release")
        mocker.patch.object(ml_main, "release", None)
        mocker.patch.object(ml_main, "active_requests", 0)
        mocker.patch.object(ml_main, "requests_since_release", 0)
        mocker.patch.object(ml_main, "ALLOCATOR_RELEASE_INTERVAL", 3)

        anchor = ml_main.update_state()
        await anchor.__anext__()
        for expected in (0, 0, 1, 1, 1, 2):
            req = ml_main.update_state()
            await req.__anext__()
            with pytest.raises(StopAsyncIteration):
                await req.__anext__()
            assert release.call_count == expected
            assert ml_main.release is None

        with pytest.raises(StopAsyncIteration):
            await anchor.__anext__()
        assert ml_main.release is not None
        ml_main.release.cancel()


@pytest.mark.asyncio
class TestLoad:
    async def test_load_clears_corrupt_cache_under_load_lock(self, monkeypatch: MonkeyPatch) -> None:
        monkeypatch.setattr("frameleaf_ml.main.thread_pool", None)
        model = _make_mock_inference_model()
        model.load.side_effect = [InvalidProtobuf("broken cache"), None]
        held = False

        def on_enter() -> None:
            nonlocal held
            held = True

        def on_exit(*args: Any) -> None:
            nonlocal held
            held = False

        def on_clear() -> None:
            assert held

        model.clear_cache.side_effect = on_clear
        with mock.patch("frameleaf_ml.main.lock") as load_lock:
            load_lock.__enter__.side_effect = on_enter
            load_lock.__exit__.side_effect = on_exit
            assert await load(model) is model

        assert not held
        assert model.load.call_count == 2

    async def test_load_rechecks_loaded_flag_after_lock_acquisition(self, monkeypatch: MonkeyPatch) -> None:
        monkeypatch.setattr("frameleaf_ml.main.thread_pool", None)
        model = _make_mock_inference_model()

        def mark_loaded() -> None:
            model.loaded, model.load_attempts = True, 2

        with mock.patch("frameleaf_ml.main.lock") as load_lock:
            load_lock.__enter__.side_effect = mark_loaded
            assert await load(model) is model
        model.load.assert_not_called()
        model.clear_cache.assert_not_called()

    async def test_load_basic_already_loaded_and_corrupt_retry(self) -> None:
        fresh = _make_mock_inference_model()
        assert await load(fresh) is fresh
        fresh.load.assert_called_once()
        fresh.clear_cache.assert_not_called()

        ready = _make_mock_inference_model(loaded=True)
        assert await load(ready) is ready
        ready.load.assert_not_called()

        corrupt = _make_mock_inference_model(name="corrupt_model")
        corrupt.load.side_effect = [InvalidProtobuf("corrupt"), None]
        assert await load(corrupt) is corrupt
        corrupt.clear_cache.assert_called_once()
        assert corrupt.load.call_count == 2

    async def test_load_error_handling_unavailable_and_exhausted_retries(self) -> None:
        missing = _make_mock_inference_model(
            name="buffalo_l", model_type=ModelType.RECOGNITION, model_task=ModelTask.FACIAL_RECOGNITION
        )
        missing.load.side_effect = ModelUnavailableError("Model 'buffalo_l' isn't available")
        with pytest.raises(HTTPException) as exc_info:
            await load(missing)
        assert exc_info.value.status_code == 503
        assert exc_info.value.detail == "Model 'buffalo_l' isn't available"
        missing.clear_cache.assert_not_called()
        missing.load.assert_called_once()

        exhausted = _make_mock_inference_model(load_attempts=2)
        with pytest.raises(HTTPException):
            await load(exhausted)
        exhausted.clear_cache.assert_not_called()
        exhausted.load.assert_not_called()

    async def test_download_runs_before_global_load_lock_and_propagates_unavailable(
        self, monkeypatch: MonkeyPatch
    ) -> None:
        monkeypatch.setattr("frameleaf_ml.main.thread_pool", None)
        events: list[str] = []
        model = _make_mock_inference_model()
        model.download.side_effect = lambda: events.append("download")
        model.load.side_effect = lambda: events.append("load")

        with mock.patch("frameleaf_ml.main.lock") as load_lock:
            load_lock.__enter__.side_effect = lambda: events.append("lock")
            assert await load(model) is model
        assert events == ["download", "lock", "load"]

        monkeypatch.setattr(settings, "model_downloads", True)
        transient = _make_mock_inference_model()
        transient.download.side_effect = OSError("network")
        assert await load(transient) is transient
        transient.load.assert_called_once()
        transient.clear_cache.assert_not_called()

        unavailable = _make_mock_inference_model()
        unavailable.download.side_effect = ModelUnavailableError("Model 'fixture' isn't available")
        with pytest.raises(HTTPException) as exc_info:
            await load(unavailable)
        assert exc_info.value.status_code == 503
        unavailable.load.assert_not_called()

    async def test_pending_loads_never_starve_inference_executor(self, monkeypatch: MonkeyPatch) -> None:
        inference_pool = InferenceExecutor(1)
        load_pool = InferenceExecutor(2)
        monkeypatch.setattr("frameleaf_ml.main.thread_pool", inference_pool)
        monkeypatch.setattr("frameleaf_ml.main.load_pool", load_pool)

        started = threading.Event()
        release = threading.Event()
        slow = _make_mock_inference_model(name="slow")
        other = _make_mock_inference_model(name="other")

        def block_load() -> None:
            started.set()
            assert release.wait(5)
            slow.loaded = True

        slow.load.side_effect = block_load
        try:
            first = asyncio.create_task(load(slow))
            assert await asyncio.to_thread(started.wait, 5)
            second = asyncio.create_task(load(other))
            await asyncio.sleep(0.05)
            assert not second.done()
            assert load_pool.busy

            assert await run(lambda: "served") == "served"
            assert not inference_pool.busy

            release.set()
            assert await first is slow
            assert await second is other
        finally:
            release.set()
            inference_pool.shutdown(wait=True)
            load_pool.shutdown(wait=True)

    async def test_cached_model_loads_concurrently_with_unrelated_download(self, monkeypatch: MonkeyPatch) -> None:
        monkeypatch.setattr(settings, "model_downloads", True)
        monkeypatch.setattr("frameleaf_ml.main.thread_pool", None)
        load_pool = InferenceExecutor(3)
        monkeypatch.setattr("frameleaf_ml.main.load_pool", load_pool)

        started = threading.Event()
        release = threading.Event()
        slow = _make_mock_inference_model(name="slow", cached=False, cache_dir=Path("/cache/slow"))
        cached = _make_mock_inference_model(name="cached", cached=True, cache_dir=Path("/cache/cached"))
        same_dir = _make_mock_inference_model(name="partial", cached=True, cache_dir=slow.cache_dir)

        def block_download() -> None:
            started.set()
            assert release.wait(5)

        slow.download.side_effect = block_download
        try:
            first = asyncio.create_task(load(slow))
            assert await asyncio.to_thread(started.wait, 5)

            assert await asyncio.wait_for(load(cached), 5) is cached
            cached.download.assert_not_called()
            cached.load.assert_called_once()

            third = asyncio.create_task(load(same_dir))
            await asyncio.sleep(0.05)
            assert not third.done()
            same_dir.load.assert_not_called()

            release.set()
            assert await first is slow
            assert await third is same_dir
            same_dir.download.assert_called_once()
        finally:
            release.set()
            load_pool.shutdown(wait=True)


@pytest.mark.parametrize("size", [(0, 100), (100, 0), (0, 0)])
def test_predict_rejects_zero_dimension_images(size: tuple[int, int], deployed_app: TestClient) -> None:
    with mock.patch("frameleaf_ml.main.decode_pil", return_value=Image.new("RGB", size)):
        response = deployed_app.post(
            "http://localhost:3003/predict",
            data={"entries": json.dumps({"clip": {"visual": {"modelName": _CLIP_MODEL}}})},
            files={"image": b"fake image bytes"},
        )
    assert response.status_code == 400
    assert "zero" in response.json()["detail"].lower()


def test_root_and_ping_endpoints(deployed_app: TestClient) -> None:
    root = deployed_app.get("http://localhost:3003")
    assert root.status_code == 200
    assert root.json() == {"message": "Frameleaf ML"}

    ping = deployed_app.get("http://localhost:3003/ping")
    assert ping.status_code == 200
    assert ping.text == "pong"


def test_bearer_auth_middleware_enforces_token_and_path_exemptions() -> None:
    client = _build_auth_client("my-token")

    assert client.get("/ping").status_code == 200
    assert client.get("/PING/").status_code == 200
    assert client.post("/predict").status_code == 401
    assert client.post("/predict", headers={"Authorization": "Basic x"}).status_code == 401
    assert client.post("/predict", headers={"Authorization": "Bearer wrong"}).status_code == 401
    assert client.post("/predict", headers={"Authorization": "Bearer " + ("x" * (16 * 1024))}).status_code == 401
    assert client.post("/predict", headers={"Authorization": "Bearer my-token"}).status_code == 200
    assert client.get("/capabilities").status_code == 401
    assert client.get("/capabilities", headers={"Authorization": "Bearer my-token"}).status_code == 200


def test_bearer_auth_middleware_allows_requests_when_token_unset() -> None:
    client = _build_auth_client(None)
    assert client.get("/ping").status_code == 200
    assert client.post("/predict").status_code == 200
    assert client.post("/predict", headers={"Authorization": "Bearer anything"}).status_code == 200


@pytest.mark.asyncio
async def test_bearer_auth_middleware_is_pure_asgi_and_forwards_non_http_scopes() -> None:
    assert not issubclass(BearerAuthMiddleware, BaseHTTPMiddleware)
    seen: list[dict[str, Any]] = []

    async def inner(scope: dict[str, Any], receive: Any, send: Any) -> None:
        seen.append(scope)

    middleware = BearerAuthMiddleware(inner, expected_token="secret-token")

    async def noop_receive() -> dict[str, Any]:
        return {}

    async def noop_send(_msg: Any) -> None:
        return None

    scope = {"type": "lifespan"}
    await middleware(scope, noop_receive, noop_send)
    assert seen == [scope]


def test_predict_refuses_unavailable_runtime_without_downloading_and_logs_once(
    deployed_app: TestClient, monkeypatch: MonkeyPatch
) -> None:
    monkeypatch.setattr("frameleaf_ml.models.image_description.find_spec", lambda _: None)
    download = mock.Mock()
    monkeypatch.setattr("frameleaf_ml.models.image_description.snapshot_download", download)
    warning = mock.Mock()
    monkeypatch.setattr("frameleaf_ml.main.log.warning", warning)
    monkeypatch.setattr("frameleaf_ml.main._missing_runtime_logged", set())
    to_thread = mock.AsyncMock(side_effect=asyncio.to_thread)
    monkeypatch.setattr("frameleaf_ml.main.asyncio.to_thread", to_thread)

    entries = {
        "image-description-tagging": {"visual": {"modelName": _QWEN_MODEL, "options": {"acceleration": "openvino"}}}
    }
    image_bytes = _encode_png(8, 8)
    for _ in range(2):
        response = deployed_app.post(
            "http://localhost:3003/predict",
            data={"entries": json.dumps(entries)},
            files={"image": image_bytes},
        )
        assert response.status_code == 422
        assert response.json()["detail"] == "model_runtime_unavailable"

    download.assert_not_called()
    assert warning.call_count == 1
    probes = [call for call in to_thread.await_args_list if call.args[0].__name__ == "missing_runtime"]
    assert len(probes) == 2


def test_predict_rejects_malformed_tasks_and_disallowed_options(deployed_app: TestClient) -> None:
    invalid_payloads: tuple[dict[str, Any], ...] = (
        {"clip": {"audio": {"modelName": _CLIP_MODEL}}},
        {"bogus-task": {"visual": {"modelName": _CLIP_MODEL}}},
        {"clip": "not an object"},
        {"clip": {"visual": {"modelName": 42}}},
        {"image-description-tagging": {"visual": {"modelName": _QWEN_MODEL, "options": {"some_unknown_key": "x"}}}},
        {
            "image-description-tagging": {
                "visual": {
                    "modelName": _QWEN_MODEL,
                    "options": {"external_prompt": "x" * (MAX_EXTERNAL_PROMPT_LENGTH + 1)},
                }
            }
        },
        {"image-description-tagging": {"visual": {"modelName": _QWEN_MODEL, "options": {"ttl": 60}}}},
    )
    for entries in invalid_payloads:
        response = deployed_app.post(
            "http://localhost:3003/predict",
            data={"entries": json.dumps(entries)},
            files={"image": b"fake"},
        )
        assert response.status_code == 422, entries


def test_validate_options_keyspace_rules() -> None:
    assert validate_options(ModelTask.SEARCH, ModelType.TEXTUAL, {"language": "en-US"}) == {"language": "en-US"}
    assert validate_options(ModelTask.SEARCH, ModelType.TEXTUAL, {}) == {}
    assert validate_options(ModelTask.SEARCH, ModelType.VISUAL, {}) == {}
    assert validate_options(ModelTask.SCAN_SPLIT, ModelType.VISUAL, {}) == {}
    assert validate_options(ModelTask.OCR, ModelType.DETECTION, {"maxResolution": 736}) == {"maxResolution": 736}
    assert validate_options(ModelTask.OCR, ModelType.DETECTION, {"minScore": 0.5, "maxResolution": 1500}) == {
        "minScore": 0.5,
        "maxResolution": 1500,
    }
    assert validate_options(ModelTask.OCR, ModelType.DETECTION, {}) == {}
    assert validate_options(ModelTask.SEMANTIC_MASK, ModelType.VISUAL, {"target": "sky"}) == {"target": "sky"}
    assert validate_options(ModelTask.SEMANTIC_MASK, ModelType.VISUAL, {"device": "cuda"})["device"] == "cuda"

    for task, model_type, bad_options in (
        (ModelTask.SEARCH, ModelType.TEXTUAL, {"bogus": "x"}),
        (ModelTask.SEARCH, ModelType.VISUAL, {"device": "cuda"}),
        (ModelTask.SEARCH, ModelType.VISUAL, {"language": "de"}),
        (ModelTask.OCR, ModelType.DETECTION, {"device": "cuda"}),
        (ModelTask.OCR, ModelType.DETECTION, {"maxResolution": 0}),
        (ModelTask.OCR, ModelType.DETECTION, {"bogus": "x"}),
        (ModelTask.OCR, ModelType.RECOGNITION, {"device": "cuda"}),
        (ModelTask.SCAN_SPLIT, ModelType.VISUAL, {"minArea": 0.1}),
    ):
        with pytest.raises(ValidationError):
            validate_options(task, model_type, bad_options)


def test_extract_signal_field_coerces_truthy_strings_to_bool() -> None:
    model = ImageDescriptionModel(_QWEN_MODEL, acceleration="openvino")
    body = '"safety": {"is_nsfw_likely": "high", "confidence": "high"}'
    extracted = model._extract_signal_field(body, "safety", "is_nsfw_likely")
    assert extracted["is_nsfw_likely"] is True


def test_capabilities_endpoint_reports_predict_workloads(deployed_app: TestClient) -> None:
    response = deployed_app.get("http://localhost:3003/capabilities")
    assert response.status_code == 200
    body = response.json()
    assert body["protocol"] == "predict-v1"
    assert body["workloads"] == ["face", "clip", "ocr", "enrichment", "pet-recognition", "studio-ai"]
    assert not ({"restoration-faithful", "restoration-creative"} & set(body["workloads"]))


def test_hardware_endpoint_reports_cuda_openvino_and_device_requirements(
    deployed_app: TestClient, monkeypatch: MonkeyPatch
) -> None:
    monkeypatch.setattr(
        "frameleaf_ml.main.ort.get_available_providers",
        lambda: ["CUDAExecutionProvider", "CPUExecutionProvider"],
    )
    monkeypatch.setattr("frameleaf_ml.main._torch_cuda_info", lambda: (True, 1))
    stub_container = {
        "image": "cuda",
        "backend": "CUDA",
        "gpus": [],
        "driver": None,
        "nvidiaError": None,
        "devices": {},
    }
    monkeypatch.setattr("frameleaf_ml.main.container_report", lambda _p, _ids: stub_container)

    cuda_resp = deployed_app.get("http://localhost:3003/hardware")
    assert cuda_resp.status_code == 200
    assert cuda_resp.json() == {
        "container": stub_container,
        "providers": ["CUDAExecutionProvider", "CPUExecutionProvider"],
        "openvinoDeviceIds": [],
        "torchCudaAvailable": True,
        "cudaDeviceCount": 1,
        "preferredAcceleration": "cuda",
    }

    monkeypatch.setattr(
        "frameleaf_ml.main.ort.get_available_providers",
        lambda: ["TensorrtExecutionProvider", "CUDAExecutionProvider", "CPUExecutionProvider"],
    )
    monkeypatch.setattr("frameleaf_ml.main._torch_cuda_info", lambda: (False, 0))
    no_gpu_resp = deployed_app.get("http://localhost:3003/hardware")
    assert no_gpu_resp.status_code == 200
    assert no_gpu_resp.json()["preferredAcceleration"] == "auto"

    monkeypatch.setattr(
        "frameleaf_ml.main.ort.get_available_providers",
        lambda: ["OpenVINOExecutionProvider", "CPUExecutionProvider"],
    )
    monkeypatch.setattr("frameleaf_ml.main._openvino_device_ids", lambda _: ["GPU.0", "CPU"])
    ov_resp = deployed_app.get("http://localhost:3003/hardware")
    assert ov_resp.status_code == 200
    assert ov_resp.json()["preferredAcceleration"] == "openvino"
    assert ov_resp.json()["openvinoDeviceIds"] == ["GPU.0", "CPU"]


@pytest.mark.skipif(not settings.test_full, reason="Requires full model downloads and live inference.")
class TestPredictionEndpoints:
    def test_clip_image_endpoint(
        self, pil_image: Image.Image, responses: dict[str, Any], deployed_app: TestClient
    ) -> None:
        buf = BytesIO()
        pil_image.save(buf, format="jpeg")
        response = deployed_app.post(
            "http://localhost:3003/predict",
            data={"entries": json.dumps({"clip": {"visual": {"modelName": _CLIP_MODEL}}})},
            files={"image": buf.getvalue()},
        )
        assert response.status_code == 200
        actual = response.json()
        assert isinstance(actual.get("clip"), str)
        assert np.allclose(responses["clip"]["image"], orjson.loads(actual["clip"]))

    def test_clip_text_endpoint(self, responses: dict[str, Any], deployed_app: TestClient) -> None:
        response = deployed_app.post(
            "http://localhost:3003/predict",
            data={
                "entries": json.dumps({"clip": {"textual": {"modelName": _CLIP_MODEL}}}),
                "text": "test search query",
            },
        )
        assert response.status_code == 200
        actual = response.json()
        assert isinstance(actual.get("clip"), str)
        assert np.allclose(responses["clip"]["text"], orjson.loads(actual["clip"]))

    def test_face_endpoint(self, pil_image: Image.Image, responses: dict[str, Any], deployed_app: TestClient) -> None:
        buf = BytesIO()
        pil_image.save(buf, format="jpeg")
        entries = {
            "facial-recognition": {
                "detection": {"modelName": "buffalo_l", "options": {"minScore": 0.034}},
                "recognition": {"modelName": "buffalo_l"},
            }
        }
        response = deployed_app.post(
            "http://localhost:3003/predict",
            data={"entries": json.dumps(entries)},
            files={"image": buf.getvalue()},
        )
        assert response.status_code == 200
        actual = response.json()
        assert actual.get("imageHeight") == responses["imageHeight"]
        assert actual.get("imageWidth") == responses["imageWidth"]
        assert isinstance(actual.get("facial-recognition"), list)
        assert len(actual["facial-recognition"]) == len(responses["facial-recognition"])
        for expected_face, actual_face in zip(responses["facial-recognition"], actual["facial-recognition"]):
            assert expected_face["boundingBox"] == actual_face["boundingBox"]
            assert isinstance(actual_face.get("embedding"), str)
            assert np.allclose(expected_face["embedding"], orjson.loads(actual_face["embedding"]))
            assert np.allclose(expected_face["score"], actual_face["score"])


def test_hardware_report_cuda_driver_and_compute_capability(monkeypatch: MonkeyPatch) -> None:
    monkeypatch.setattr(
        hardware_report,
        "_torch_gpus",
        lambda: (
            [{"name": "NVIDIA GeForce RTX 3060", "vendor": "NVIDIA", "memoryTotalBytes": 12884901888}],
            "CUDA 12.4",
            "CUDA",
        ),
    )
    monkeypatch.setattr(
        hardware_report, "_nvidia_smi", lambda: {"name": "x", "memoryTotalBytes": 1, "driver": "550.107"}
    )
    monkeypatch.setattr(hardware_report, "_render_nodes", lambda: [])
    monkeypatch.setattr(hardware_report, "_compute_capability", lambda: "7.5")
    monkeypatch.setenv("DEVICE", "cuda")

    report = hardware_report.container_report(["CUDAExecutionProvider"], [])
    assert report["backend"] == "CUDA"
    assert report["image"] == "cuda"
    assert report["gpus"][0]["name"] == "NVIDIA GeForce RTX 3060"
    assert report["driver"] == "Driver 550.107 · CUDA 12.4"
    assert report["computeCapability"] == "7.5"
    assert report["rocm"] is None


def test_hardware_report_cpu_fallback_and_render_nodes(monkeypatch: MonkeyPatch, tmp_path: Path) -> None:
    dev_dir = tmp_path / "dri"
    dev_dir.mkdir()
    (dev_dir / "renderD128").write_text("", encoding="utf-8")
    sys_drm = tmp_path / "drm"
    (sys_drm / "renderD128" / "device").mkdir(parents=True)
    (sys_drm / "renderD128" / "device" / "vendor").write_text("0x8086\n", encoding="utf-8")

    nodes = hardware_report._render_nodes(dev_dir, sys_drm)
    assert nodes == [
        {
            "node": "renderD128",
            "vendor": "Intel",
            "accessible": True,
            "memoryTotalBytes": None,
            "gid": (dev_dir / "renderD128").stat().st_gid,
            "hostNode": None,
        }
    ]

    monkeypatch.setattr(hardware_report, "_torch_gpus", lambda: ([], None, None))
    monkeypatch.setattr(hardware_report, "_nvidia_smi", lambda: None)
    monkeypatch.setattr(hardware_report, "_render_nodes", lambda: nodes)
    resources = {
        "memoryBytes": {"status": "limited", "value": 1073741824},
        "cpuCores": {"status": "limited", "value": 0.5},
    }
    monkeypatch.setattr(hardware_report, "container_resources", lambda: resources)

    report = hardware_report.container_report(["CPUExecutionProvider"], ["CPU"])
    assert report["resources"] == resources
    assert report["backend"] == "CPU"
    assert report["gpus"] == []
    assert report["devices"]["renderNodes"] == nodes
    assert report["computeCapability"] is None
    assert set(report["host"]) == {"kernel", "gpus", "dxg", "groups", "root"}


def test_hardware_report_rocm_gpu_discovery_and_topology(tmp_path: Path, monkeypatch: MonkeyPatch) -> None:
    monkeypatch.setattr(hardware_report, "_torch_gpus", lambda: ([], None, None))
    monkeypatch.setattr(hardware_report, "_nvidia_smi", lambda: None)
    monkeypatch.setattr(hardware_report, "_render_nodes", lambda: [])
    monkeypatch.setattr(
        hardware_report,
        "_rocm_smi",
        lambda: [{"name": "Navi 31 [Radeon RX 7900 XTX]", "vendor": "AMD", "memoryTotalBytes": 24 * 1024**3}],
    )
    monkeypatch.setenv("DEVICE", "rocm")

    report = hardware_report.container_report(["MIGraphXExecutionProvider", "CPUExecutionProvider"], [])
    assert report["backend"] == "ROCm"
    assert report["gpus"] == [
        {"name": "Navi 31 [Radeon RX 7900 XTX]", "vendor": "AMD", "memoryTotalBytes": 24 * 1024**3}
    ]
    assert report["rocm"] is not None

    cards = {
        "card1": {"Card Series": "Radeon RX 6800 XT", "VRAM Total Memory (B)": "17163091968"},
        "card0": {"Device Name": "AMD Radeon Graphics", "VRAM Total Memory (B)": "536870912"},
        "system": {"Driver version": "6.12.12"},
    }
    monkeypatch.undo()
    monkeypatch.setattr(hardware_report.shutil, "which", lambda _name: "/opt/rocm/bin/rocm-smi")
    monkeypatch.setattr(
        hardware_report.subprocess,
        "run",
        lambda *args, **kwargs: SimpleNamespace(returncode=0, stdout=json.dumps(cards), stderr=""),
    )
    assert hardware_report._rocm_smi() == [
        {"name": "AMD Radeon Graphics", "vendor": "AMD", "memoryTotalBytes": 536870912},
        {"name": "Radeon RX 6800 XT", "vendor": "AMD", "memoryTotalBytes": 17163091968},
    ]
    monkeypatch.setattr(hardware_report.shutil, "which", lambda _name: None)
    assert hardware_report._rocm_smi() == []

    sys_drm = tmp_path / "drm"
    (sys_drm / "renderD129" / "device").mkdir(parents=True)
    (sys_drm / "renderD129" / "device" / "product_name").write_text("Radeon RX 7600\n", encoding="utf-8")
    (sys_drm / "renderD130" / "device").mkdir(parents=True)
    nodes = [
        {"node": "renderD128", "vendor": "Intel", "accessible": True, "memoryTotalBytes": None},
        {"node": "renderD129", "vendor": "AMD", "accessible": True, "memoryTotalBytes": 8 * 1024**3},
        {"node": "renderD130", "vendor": "AMD", "accessible": True, "memoryTotalBytes": None},
    ]
    monkeypatch.setattr(hardware_report, "_rocm_smi", lambda: [])
    monkeypatch.setattr(
        hardware_report, "rocm_facts", lambda: {"gfxTargets": ["gfx1102", "gfx1036"], "hsaOverride": None}
    )
    assert hardware_report._amd_gpus(nodes, sys_drm) == [
        {"name": "Radeon RX 7600", "vendor": "AMD", "memoryTotalBytes": 8 * 1024**3},
        {"name": "AMD gfx1036", "vendor": "AMD", "memoryTotalBytes": None},
    ]

    topology = tmp_path / "nodes"
    for node_id, props in (
        ("0", "cpu_cores_count 16\ngfx_target_version 0\n"),
        ("1", "simd_count 64\ngfx_target_version 100302\n"),
        ("2", "gfx_target_version 90010\n"),
    ):
        (topology / node_id).mkdir(parents=True)
        (topology / node_id / "properties").write_text(props, encoding="utf-8")
    monkeypatch.undo()
    monkeypatch.delenv("HSA_OVERRIDE_GFX_VERSION", raising=False)
    assert hardware_report.rocm_facts(topology) == {"gfxTargets": ["gfx1032", "gfx90a"], "hsaOverride": None}
    monkeypatch.setenv("HSA_OVERRIDE_GFX_VERSION", "10.3.0")
    assert hardware_report.rocm_facts(topology)["hsaOverride"] == "10.3.0"


def test_hardware_report_parses_host_pci_gpus(tmp_path: Path) -> None:
    pci_root = tmp_path / "pci"
    entries = (
        ("0000:00:02.0", "0x8086", "0x030000", None, "renderD128"),
        ("0000:03:00.0", "0x1002", "0x030000", str(16 * 1024**3), "renderD129"),
        ("0000:00:1f.3", "0x8086", "0x040300", None, None),
        ("0000:05:00.0", "0x1a03", "0x030000", None, None),
    )
    for address, vendor, cls_code, vram, render_node in entries:
        dev = pci_root / address
        dev.mkdir(parents=True)
        (dev / "vendor").write_text(f"{vendor}\n", encoding="utf-8")
        (dev / "class").write_text(f"{cls_code}\n", encoding="utf-8")
        if vram is not None:
            (dev / "mem_info_vram_total").write_text(f"{vram}\n", encoding="utf-8")
        if render_node is not None:
            (dev / "drm" / render_node).mkdir(parents=True)

    assert hardware_report._host_gpus(pci_root) == [
        {
            "pciAddress": "0000:00:02.0",
            "vendor": "Intel",
            "renderNode": "renderD128",
            "integrated": True,
            "memoryTotalBytes": None,
        },
        {
            "pciAddress": "0000:03:00.0",
            "vendor": "AMD",
            "renderNode": "renderD129",
            "integrated": False,
            "memoryTotalBytes": 16 * 1024**3,
        },
    ]
    assert hardware_report._host_gpus(tmp_path / "missing") is None


def test_fresh_lifespan_resets_idle_clock_and_cancels_background_task(monkeypatch: MonkeyPatch) -> None:
    monkeypatch.setattr(ml_main.settings, "model_ttl", 300)
    monkeypatch.setattr(ml_main.settings, "model_ttl_poll_s", 10)
    monkeypatch.setattr(ml_main, "last_called", time.time() - 3600)

    spawned: list[asyncio.Task[None]] = []
    real_ensure_future = asyncio.ensure_future

    def track_future(coro: Any) -> Any:
        task = real_ensure_future(coro)
        spawned.append(task)
        return task

    with (
        mock.patch("frameleaf_ml.main.os.kill") as kill_mock,
        mock.patch("frameleaf_ml.main.asyncio.ensure_future", side_effect=track_future),
    ):
        with TestClient(ml_main.app) as client:
            for _ in range(3):
                assert client.get("/ping").status_code == 200
        kill_mock.assert_not_called()

    assert len(spawned) == 1 and spawned[0].cancelled()


class TestPredictBatch:
    @staticmethod
    def _build_visual_encoder(batch_dim: int | str | None) -> OpenClipVisualEncoder:
        session = mock.Mock()
        session.get_inputs.return_value = [SimpleNamespace(name="image", shape=(batch_dim, 3, 4, 4))]
        session.run.side_effect = lambda _, feed: [
            np.arange(feed["image"].shape[0] * 3, dtype=np.float32).reshape(feed["image"].shape[0], 3)
        ]
        encoder = OpenClipVisualEncoder(_CLIP_MODEL, session=session)
        encoder.size = 4
        encoder.resampling = Image.Resampling.BICUBIC
        encoder.mean = np.array([0.0, 0.0, 0.0], dtype=np.float32)
        encoder.std = np.array([1.0, 1.0, 1.0], dtype=np.float32)
        return encoder

    @pytest.mark.parametrize(("batch_dim", "expected_runs"), [("batch", 1), (None, 1), (1, 3)])
    def test_encodes_images_preserving_order_and_batching(
        self,
        deployed_app: TestClient,
        mocker: MockerFixture,
        batch_dim: int | str | None,
        expected_runs: int,
    ) -> None:
        encoder = self._build_visual_encoder(batch_dim)
        mocker.patch("frameleaf_ml.main.model_cache.get", return_value=encoder)

        entries = orjson.dumps({"clip": {"visual": {"modelName": _CLIP_MODEL}}}).decode()
        files = [
            ("images", ("f0.png", _encode_png(10, 6, (10, 20, 30)), "image/png")),
            ("images", ("f1.png", _encode_png(12, 8, (40, 50, 60)), "image/png")),
            ("images", ("f2.png", _encode_png(14, 10, (70, 80, 90)), "image/png")),
        ]
        response = deployed_app.post("/predict-batch", data={"entries": entries}, files=files)
        assert response.status_code == 200
        results = response.json()["results"]
        assert [(item["imageWidth"], item["imageHeight"]) for item in results] == [(10, 6), (12, 8), (14, 10)]
        assert all(isinstance(item["clip"], str) and item["clip"].startswith("[") for item in results)
        assert encoder.session.run.call_count == expected_runs

    def test_rejects_invalid_batch_requests(self, deployed_app: TestClient) -> None:
        textual = orjson.dumps({"clip": {"textual": {"modelName": _CLIP_MODEL}}}).decode()
        assert (
            deployed_app.post(
                "/predict-batch",
                data={"entries": textual},
                files=[("images", ("f0.png", _encode_png(), "image/png"))],
            ).status_code
            == 400
        )

        visual = orjson.dumps({"clip": {"visual": {"modelName": _CLIP_MODEL}}}).decode()
        png = _encode_png()
        too_many = [("images", (f"f{i}.png", png, "image/png")) for i in range(17)]
        assert deployed_app.post("/predict-batch", data={"entries": visual}, files=too_many).status_code == 400
        assert (
            deployed_app.post(
                "/predict-batch",
                data={"entries": visual},
                files=[("images", ("bad.png", b"not-an-image", "image/png"))],
            ).status_code
            == 400
        )

    def test_decodes_images_incrementally_without_retaining_previous_frames(
        self, deployed_app: TestClient, mocker: MockerFixture, monkeypatch: MonkeyPatch
    ) -> None:
        encoder = self._build_visual_encoder("batch")
        refs: list[weakref.ref[Image.Image]] = []
        peak_live = 0
        original_transform = encoder.transform

        def tracked_transform(image: Image.Image) -> dict[str, np.ndarray]:
            nonlocal peak_live
            refs.append(weakref.ref(image))
            peak_live = max(peak_live, sum(ref() is not None for ref in refs))
            return original_transform(image)

        monkeypatch.setattr(encoder, "transform", tracked_transform)
        mocker.patch("frameleaf_ml.main.model_cache.get", return_value=encoder)

        entries = orjson.dumps({"clip": {"visual": {"modelName": _CLIP_MODEL}}}).decode()
        files = [("images", (f"f{i}.png", _encode_png(10 + i, 6 + i, (10, 20, 30)), "image/png")) for i in range(4)]
        response = deployed_app.post("/predict-batch", data={"entries": entries}, files=files)
        assert response.status_code == 200
        assert len(response.json()["results"]) == 4
        assert peak_live == 1


class TestPredictTextBatch:
    @staticmethod
    def _build_textual_encoder(batch_dim: int | str | None) -> OpenClipTextualEncoder:
        session_input = mock.MagicMock(shape=[batch_dim, 4])
        session = mock.MagicMock(providers=["CPUExecutionProvider"])
        session.get_inputs.return_value = [session_input]
        session.run.side_effect = lambda _, feed: [
            np.arange(feed["text"].shape[0] * 4, dtype=np.float32).reshape(feed["text"].shape[0], 4)
        ]

        encoder = OpenClipTextualEncoder(_CLIP_MODEL, session=session)
        encoder.canonicalize = False
        encoder.is_nllb = False
        encoder.tokenizer = mock.MagicMock()

        def encode_single(_text: str) -> mock.MagicMock:
            out = mock.MagicMock()
            out.ids = [1, 2, 3, 4]
            return out

        encoder.tokenizer.encode.side_effect = encode_single
        encoder.tokenizer.encode_batch.side_effect = lambda texts: [encode_single(t) for t in texts]
        return encoder

    @pytest.mark.parametrize(("batch_dim", "expected_runs"), [("batch", 1), (None, 1), (1, 3)])
    def test_batches_dynamic_models_and_falls_back_when_static(
        self,
        deployed_app: TestClient,
        mocker: MockerFixture,
        batch_dim: int | str | None,
        expected_runs: int,
    ) -> None:
        encoder = self._build_textual_encoder(batch_dim)
        mocker.patch("frameleaf_ml.main.model_cache.get", return_value=encoder)

        entries = orjson.dumps({"clip": {"textual": {"modelName": _CLIP_MODEL}}}).decode()
        texts = orjson.dumps(["a photo of a dog", "a photo of a beach", "a photo of snow"]).decode()
        response = deployed_app.post("/predict-text-batch", data={"entries": entries, "texts": texts})
        assert response.status_code == 200
        body = response.json()
        assert len(body["clip"]) == 3
        assert all(isinstance(item, str) and item.startswith("[") for item in body["clip"])
        assert encoder.session.run.call_count == expected_runs

    def test_rejects_invalid_text_batch_payloads(self, deployed_app: TestClient) -> None:
        textual = orjson.dumps({"clip": {"textual": {"modelName": _CLIP_MODEL}}}).decode()
        assert deployed_app.post("/predict-text-batch", data={"entries": textual, "texts": "[]"}).status_code == 400
        assert (
            deployed_app.post("/predict-text-batch", data={"entries": textual, "texts": "not-json"}).status_code == 400
        )

        visual = orjson.dumps({"clip": {"visual": {"modelName": _CLIP_MODEL}}}).decode()
        assert (
            deployed_app.post(
                "/predict-text-batch",
                data={"entries": visual, "texts": orjson.dumps(["dog"]).decode()},
            ).status_code
            == 400
        )


def test_face_alignment_does_not_raise_on_identical_landmarks() -> None:
    """Five identical landmarks have zero variance; the crop is unusable, but the photo's other faces must still run."""
    image = np.zeros((64, 64, 3), dtype=np.uint8)
    aligned = align_face(image, np.full((5, 2), 10.0, dtype=np.float32))
    assert aligned.shape == (112, 112, 3)


def test_predict_rejects_corrupted_oversized_and_bomb_images(deployed_app: TestClient, mocker: MockerFixture) -> None:
    from frameleaf_ml import main
    from frameleaf_ml.models.transforms import decode_pil

    entries = json.dumps({"clip": {"visual": {"modelName": _CLIP_MODEL}}})

    corrupt = deployed_app.post(
        "http://localhost:3003/predict",
        data={"entries": entries},
        files={"image": ("corrupt.png", b"not-an-image", "image/png")},
    )
    assert corrupt.status_code == 400

    # Decompression bomb guard triggers before image.load()
    with pytest.raises(Image.DecompressionBombError):
        decode_pil(_encode_png(20, 20), max_pixels=100)

    mocker.patch.object(main, "decode_pil", side_effect=Image.DecompressionBombError("too many pixels"))
    bomb = deployed_app.post(
        "http://localhost:3003/predict",
        data={"entries": entries},
        files={"image": ("bomb.png", _encode_png(10, 10), "image/png")},
    )
    assert bomb.status_code == 413

    mocker.patch.object(main, "MAX_PREDICT_IMAGE_BYTES", 64)
    oversized = deployed_app.post(
        "http://localhost:3003/predict",
        data={"entries": entries},
        files={"image": ("big.png", b"x" * 128, "image/png")},
    )
    assert oversized.status_code == 413


@pytest.mark.asyncio
async def test_heavy_endpoint_end_request_schedules_idle_allocator_release(mocker: MockerFixture) -> None:
    from frameleaf_ml import main

    release_mock = mocker.patch.object(main.allocator, "release")
    main.requests_since_release = 0
    if main.release is not None:
        main.release.cancel()
        main.release = None
    before_active = main.active_requests
    main._begin_request()
    assert main.active_requests == before_active + 1
    assert main.release is None
    main._end_request()
    assert main.active_requests == before_active
    assert main.release is not None
    # Firing the scheduled callback trims native heap pages.
    main._idle_release()
    release_mock.assert_called_once()
