"""A cached model can recover without request-driven load/repair storms."""

import errno
import os
from pathlib import Path
from typing import Any
from unittest.mock import patch

import pytest
from fastapi import HTTPException
from huggingface_hub.errors import HfHubHTTPError
from onnxruntime.capi.onnxruntime_pybind11_state import Fail, InvalidProtobuf

from frameleaf_ml import main
from frameleaf_ml.config import settings
from frameleaf_ml.main import load
from frameleaf_ml.models.base import InferenceModel, ModelUnavailableError
from frameleaf_ml.models.cache import ModelCache
from frameleaf_ml.schemas import ModelFormat, ModelTask, ModelType
from frameleaf_ml.staging import stage_model, verify_staged


class RecoveringModel(InferenceModel):
    identity = (ModelType.VISUAL, ModelTask.SEARCH)
    depends = []

    def __init__(self, cache_dir: Path, failures: list[Exception]) -> None:
        super().__init__("synthetic", cache_dir=cache_dir)
        self.failures = failures
        self.loads = 0
        self.downloads = 0

    def _download(self) -> None:
        self.downloads += 1
        self.model_path.parent.mkdir(parents=True, exist_ok=True)
        self.model_path.write_bytes(b"synthetic model")

    def _load(self) -> Any:
        self.loads += 1
        if self.failures:
            raise self.failures.pop(0)
        return self.model_path.read_bytes()

    def _predict(self, *inputs: Any, **kwargs: Any) -> Any:
        return self.session


@pytest.mark.asyncio
async def test_revalidated_cached_model_recovers_after_cooldown(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(settings, "model_downloads", True)
    model = RecoveringModel(tmp_path, [OSError(errno.ENOMEM, "memory")])
    kept = model.cache_dir / "visual" / "sibling.onnx"
    kept.parent.mkdir(parents=True)
    kept.write_bytes(b"another file of the folder")
    cache = ModelCache(revalidate=True)
    with patch("frameleaf_ml.models.cache.from_model_type", return_value=model):
        with patch("frameleaf_ml.main.time.monotonic", return_value=100.0) as clock:
            with pytest.raises(HTTPException) as error:
                await load(await cache.get("synthetic", *model.identity, ttl=60))
            assert error.value.status_code == 503
            assert model.loads == 1
            for now in (101.0, 129.0):
                clock.return_value = now
                with pytest.raises(HTTPException):
                    await load(await cache.get("synthetic", *model.identity, ttl=60))
                assert model.loads == 1
                assert model.downloads == 1
            clock.return_value = 130.0
            assert await load(await cache.get("synthetic", *model.identity, ttl=60)) is model
    assert model.loaded
    assert model.loads == 2
    assert model.downloads == 1 and kept.is_file()
    assert model.session == b"synthetic model"
    await cache.cache.clear()


@pytest.mark.asyncio
@pytest.mark.parametrize("tamper", [False, True])
async def test_offline_recovery_reverifies_staged_cache(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, tamper: bool
) -> None:
    monkeypatch.setattr(settings, "model_downloads", True)
    model = RecoveringModel(tmp_path / "model", [OSError(errno.ENOMEM, "memory")])
    stage_model(model)
    monkeypatch.setattr(settings, "model_downloads", False)
    with patch("frameleaf_ml.main.time.monotonic", return_value=100.0) as clock:
        with pytest.raises(HTTPException) as error:
            await load(model)
        assert error.value.status_code == 503
        assert "model-staging" in error.value.detail
        with pytest.raises(HTTPException):
            await load(model)
        assert model.loads == 1
        if tamper:
            model.model_path.write_bytes(b"tampered")
        clock.return_value = 130.0
        if tamper:
            with pytest.raises(HTTPException) as error:
                await load(model)
            assert error.value.status_code == 503
            assert model.loads == 1
        else:
            assert await load(model) is model
            assert model.loaded
            verify_staged(model.cache_dir)
        assert model.downloads == 1  # staging was the only acquisition


@pytest.mark.asyncio
async def test_permanent_model_source_error_never_clears_cache(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(settings, "model_downloads", True)
    model = RecoveringModel(tmp_path, [ModelUnavailableError("Configure the model source")])
    with patch.object(model, "clear_cache") as clear:
        with pytest.raises(HTTPException) as error:
            await load(model)
        assert error.value.status_code == 503
        assert error.value.detail == "Configure the model source"
        clear.assert_not_called()


@pytest.mark.asyncio
async def test_accelerator_fallback_failure_recovers_after_cooldown(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(settings, "model_downloads", True)
    model = RecoveringModel(tmp_path, [FileNotFoundError("accelerator absent"), OSError(errno.EIO, "transient")])
    model.model_format = ModelFormat.ARMNN
    with patch("frameleaf_ml.main.time.monotonic", return_value=100.0) as clock:
        with pytest.raises(HTTPException):
            await load(model)
        assert model.loads == 2
        assert model.model_format == ModelFormat.ONNX
        clock.return_value = 129.0
        with pytest.raises(HTTPException):
            await load(model)
        assert model.loads == 2
        clock.return_value = 130.0
        assert await load(model) is model
        assert model.loaded
        assert model.loads == 3


@pytest.mark.asyncio
async def test_successful_repair_can_be_unloaded_and_loaded_again(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(settings, "model_downloads", True)
    model = RecoveringModel(tmp_path, [InvalidProtobuf("repairable cache failure")])
    assert await load(model) is model
    assert model.loaded
    assert model.loads == 2
    model.unload()
    assert not model.loaded
    assert await load(model) is model
    assert model.loaded
    assert model.loads == 3


class InterruptedModel(InferenceModel):
    """Writes a small file first and its weights second, as a Hub download may; `cached` sees only the first."""

    identity = (ModelType.VISUAL, ModelTask.SEARCH)
    depends = []

    def __init__(self, cache_dir: Path, failures: list[BaseException]) -> None:
        super().__init__("synthetic", cache_dir=cache_dir)
        self.failures = failures
        self.downloads_started = 0

    @property
    def cached(self) -> bool:
        return (self.cache_dir / "config.json").is_file()

    def _download(self) -> None:
        self.downloads_started += 1
        self.cache_dir.mkdir(parents=True, exist_ok=True)
        (self.cache_dir / "config.json").write_text("{}")
        if self.failures:
            raise self.failures.pop(0)
        (self.cache_dir / "weights").write_text("weights")

    def _load(self) -> Any:
        if not (self.cache_dir / "weights").is_file():
            raise RuntimeError("the runtime's own words for a missing file")
        return object()

    def _predict(self, *inputs: Any, **kwargs: Any) -> Any:
        return self.session


def refused(status: int) -> HfHubHTTPError:
    import httpx2

    response = httpx2.Response(status, request=httpx2.Request("GET", "https://huggingface.co"))
    return HfHubHTTPError(f"{status}", response=response)


@pytest.fixture
def loader(monkeypatch: pytest.MonkeyPatch) -> Any:
    monkeypatch.setattr(settings, "model_downloads", True)
    with patch("frameleaf_ml.main.time.monotonic", return_value=100.0) as clock:
        yield clock


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "failure",
    [refused(429), refused(503), ConnectionError("offline"), OSError(errno.ENOSPC, "disk full"), RuntimeError("xet")],
)
async def test_a_failed_download_is_tried_again_later_and_keeps_what_arrived(
    tmp_path: Path, loader: Any, failure: Exception
) -> None:
    model = InterruptedModel(tmp_path / "model", [failure])
    with patch.object(model, "clear_cache") as clear:
        with pytest.raises(HTTPException) as error:
            await load(model)
        assert error.value.status_code == 503
        assert model.downloads_started == 1
        loader.return_value = 129.0
        with pytest.raises(HTTPException):
            await load(model)
        assert model.downloads_started == 1
        loader.return_value = 130.0
        # `cached` is already true by its first file: the unfinished download is what is remembered.
        assert model.cached and model.partial
        assert await load(model) is model
        clear.assert_not_called()
    assert model.loaded and not model.partial
    assert model.downloads_started == 2


@pytest.mark.asyncio
async def test_a_download_cut_off_by_a_restart_is_finished(tmp_path: Path, loader: Any) -> None:
    stopped = InterruptedModel(tmp_path / "model", [KeyboardInterrupt()])
    with pytest.raises(KeyboardInterrupt):
        stopped.download()
    model = InterruptedModel(tmp_path / "model", [])
    assert model.cached
    assert await load(model) is model
    assert model.downloads_started == 1
    assert os.listdir(tmp_path) == ["model"]


@pytest.mark.asyncio
@pytest.mark.parametrize("failure", [RuntimeError("runtime"), Fail("no data"), FileNotFoundError("tokenizer.json")])
async def test_a_folder_an_older_release_left_unfinished_is_completed_once(
    tmp_path: Path, loader: Any, failure: Exception
) -> None:
    model = InterruptedModel(tmp_path / "model", [])
    model.cache_dir.mkdir()
    (model.cache_dir / "config.json").write_text("{}")
    (model.cache_dir / "other.weights").write_text("kept")
    load_model = model._load

    def first(*_: Any) -> Any:
        if model.downloads_started == 0:
            assert main.lock.locked()
            raise failure
        return load_model()

    download = model._download

    def unlocked() -> None:
        assert not main.lock.locked()
        download()

    with patch.object(model, "_load", side_effect=first), patch.object(model, "_download", side_effect=unlocked):
        assert await load(model) is model
    assert model.downloads_started == 1
    assert (model.cache_dir / "other.weights").is_file()


@pytest.mark.asyncio
async def test_a_complete_folder_that_will_not_load_is_not_fetched_over_and_over(tmp_path: Path, loader: Any) -> None:
    model = InterruptedModel(tmp_path / "model", [])
    with patch.object(model, "_load", side_effect=RuntimeError("no memory on the accelerator")):
        with patch.object(model, "clear_cache") as clear:
            for now in (100.0, 131.0, 162.0):
                loader.return_value = now
                with pytest.raises((RuntimeError, HTTPException)):
                    await load(model)
            # The first download and one look for missing files.
            assert model.downloads_started == 2
            clear.assert_not_called()


@pytest.mark.asyncio
async def test_a_complete_folder_stays_usable_when_its_source_is_out_of_reach(tmp_path: Path, loader: Any) -> None:
    InterruptedModel(tmp_path / "model", []).download()
    model = InterruptedModel(tmp_path / "model", [ConnectionError("offline")])
    with patch.object(model, "_load", side_effect=RuntimeError("the accelerator went away")):
        with pytest.raises(RuntimeError):  # why it would not load, not that it could not be downloaded
            await load(model)
    assert model.downloads_started == 1 and not model.partial
    loader.return_value = 130.0
    assert await load(model) is model
    assert model.downloads_started == 1


@pytest.mark.asyncio
@pytest.mark.parametrize("reached", [True, False])
async def test_a_file_that_stays_missing_never_costs_the_others(tmp_path: Path, loader: Any, reached: bool) -> None:
    InterruptedModel(tmp_path / "model", []).download()
    model = InterruptedModel(tmp_path / "model", [] if reached else [ConnectionError("offline")] * 3)
    with patch.object(model, "_load", side_effect=FileNotFoundError("tokenizer.json")):
        for now in (100.0, 131.0, 162.0, 800.0):
            loader.return_value = now
            with pytest.raises((FileNotFoundError, HTTPException)):
                await load(model)
    assert (model.cache_dir / "weights").is_file() and not model.partial


def test_a_model_used_without_the_load_queue_cools_down_after_a_failed_download(tmp_path: Path, loader: Any) -> None:
    model = InterruptedModel(tmp_path / "model", [ConnectionError("offline")])
    for _ in range(3):
        with pytest.raises(ModelUnavailableError):
            model.predict()
    assert model.downloads_started == 1
    loader.return_value = 130.0
    model.predict()
    assert model.loaded


@pytest.mark.asyncio
@pytest.mark.parametrize("failure", [MemoryError(), RuntimeError("CUDA out of memory. Tried to allocate 2 GiB")])
async def test_a_load_without_enough_memory_downloads_nothing(tmp_path: Path, loader: Any, failure: Exception) -> None:
    InterruptedModel(tmp_path / "model", []).download()
    model = InterruptedModel(tmp_path / "model", [])
    with patch.object(model, "_load", side_effect=failure):
        with pytest.raises(type(failure)):
            await load(model)
    assert model.downloads_started == 0


@pytest.mark.asyncio
async def test_a_file_where_the_folder_belongs_is_replaced_at_once(tmp_path: Path, loader: Any) -> None:
    model = RecoveringModel(tmp_path / "model", [])
    model.cache_dir.write_text("not a folder")
    assert await load(model) is model


@pytest.mark.asyncio
async def test_a_custom_search_model_out_of_reach_cools_down(tmp_path: Path, loader: Any) -> None:
    from frameleaf_ml.models.clip.hugging_face import HubClipModel

    class Custom(HubClipModel):
        identity = (ModelType.VISUAL, ModelTask.SEARCH)
        depends = []

        def _predict(self, *inputs: Any, **kwargs: Any) -> Any:
            return None

    model = Custom("someone/clip", cache_dir=tmp_path / "model")
    with patch("frameleaf_ml.models.clip.hugging_face.HfApi") as api:
        api.return_value.model_info.side_effect = ConnectionError("offline")
        for _ in range(3):
            with pytest.raises(HTTPException) as error:
                await load(model)
            assert error.value.status_code == 503
        assert api.return_value.model_info.call_count == 1


@pytest.mark.asyncio
async def test_provisioned_snapshots_are_neither_cleared_nor_downloaded(tmp_path: Path, loader: Any) -> None:
    model = RecoveringModel(tmp_path / "model", [OSError("no file named model.safetensors"), RuntimeError("x")])
    model._download()
    model.downloadable = False  # type: ignore[assignment]
    with patch.object(model, "clear_cache") as clear, patch.object(model, "_download") as download:
        with pytest.raises(OSError):
            await load(model)
        clear.assert_not_called()
        download.assert_not_called()
