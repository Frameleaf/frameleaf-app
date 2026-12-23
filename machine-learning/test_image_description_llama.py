"""FL-2374: Qwen3.5-4B in the server worker's description task, through a mocked llama-server."""

import base64
import hashlib
import json
from io import BytesIO
from pathlib import Path
from types import SimpleNamespace
from typing import Any

import pytest
from PIL import Image
from pytest_mock import MockerFixture

from frameleaf_ml.models import assistant_planner, get_model_class, image_description
from frameleaf_ml.models.assistant_planner import LlamaServer
from frameleaf_ml.models.base import ModelRuntimeUnavailable, ModelUnavailableError
from frameleaf_ml.models.image_description import (
    LLAMA_CPU_SECONDS,
    LLAMA_GPU_SECONDS,
    LLAMA_MISSING,
    LLAMA_MODELS,
    ImageDescriptionModel,
    llama_manifest,
)
from frameleaf_ml.schemas import ModelTask, ModelType

NAME = "Qwen/Qwen3.5-4B"
FILES = {"visual/model.gguf": b"GGUF weights", "visual/mmproj.gguf": b"GGUF projector"}
RECORD = {
    "description": "A dog runs on a beach.",
    "people": [],
    "environment": "outdoor beach",
    "objects": ["dog"],
    "visible_text": [],
    "context": "",
    "tags": ["dog", "beach"],
    "safety": {"is_nsfw_likely": False, "confidence": "high", "indicators": [], "reason": ""},
    "medical": {"is_medical_likely": False, "confidence": "high", "indicators": [], "reason": ""},
}


@pytest.fixture
def pinned(mocker: MockerFixture) -> dict[str, Any]:
    """The manifest entry with small stand-in files, so a test can write files that match the pins."""
    manifest = {
        **LLAMA_MODELS[NAME],
        "files": {path: hashlib.sha256(body).hexdigest() for path, body in FILES.items()},
    }
    mocker.patch.dict(LLAMA_MODELS, {NAME: manifest})
    return manifest


@pytest.fixture
def runtime(mocker: MockerFixture) -> Any:
    """A worker with llama-server, a real GPU and no memory limit; returns the LlamaServer mock."""
    mocker.patch.object(image_description.shutil, "which", return_value="/opt/llama.cpp/llama-server")
    mocker.patch.object(image_description, "_llama_gpu_devices", return_value=("Vulkan0: NVIDIA GeForce RTX 3060",))
    return mocker.patch.object(image_description, "LlamaServer")


def stage(model: ImageDescriptionModel) -> None:
    for path, body in FILES.items():
        file = model.cache_dir / path
        file.parent.mkdir(parents=True, exist_ok=True)
        file.write_bytes(body)


def limit_memory(mocker: MockerFixture, gibibytes: int) -> None:
    mocker.patch(
        "frameleaf_ml.container_resources.container_resources",
        return_value={"memoryBytes": {"status": "limited", "value": gibibytes * 1024**3}},
    )


class TestManifest:
    def test_pins_both_gguf_files_of_the_default_model(self) -> None:
        manifest = llama_manifest(NAME)
        assert manifest is not None
        assert manifest["repository"] == "Qwen3.5-4B"
        assert set(manifest["files"]) == set(FILES)
        assert all(len(digest) == 64 and int(digest, 16) for digest in manifest["files"].values())
        assert len(manifest["revision"]) == 40

    def test_manifest_never_names_a_download_site(self) -> None:
        text = Path(image_description.__file__).with_name("image-description-llama-models.json").read_text()
        assert "http" not in text

    def test_other_description_models_keep_their_loaders(self) -> None:
        for name in (
            "Qwen/Qwen2.5-VL-3B-Instruct",
            "microsoft/Phi-3.5-vision-instruct",
            "microsoft/Florence-2-base-ft",
        ):
            assert llama_manifest(name) is None

    def test_runs_in_the_description_task_whatever_the_acceleration(self, tmp_path: Path) -> None:
        assert get_model_class(NAME, ModelType.VISUAL, ModelTask.IMAGE_DESCRIPTION) is ImageDescriptionModel
        caches = {ImageDescriptionModel(NAME, acceleration=value).cache_dir for value in ("cuda", "openvino")}
        assert len(caches) == 1
        assert caches.pop().name == "llamacpp"


class TestRuntime:
    def test_without_llama_server_the_runtime_is_unavailable(self, mocker: MockerFixture, tmp_path: Path) -> None:
        # the processor and arm64 images have no llama-server: refuse before downloading, so the server steps down
        mocker.patch.object(image_description.shutil, "which", return_value=None)
        model = ImageDescriptionModel(NAME, cache_dir=tmp_path)
        download = mocker.patch.object(model, "_download_from_source")

        assert model.missing_runtime() == LLAMA_MISSING
        with pytest.raises(ModelRuntimeUnavailable, match=LLAMA_MISSING):
            model.load()
        download.assert_not_called()

    def test_a_staged_model_without_llama_server_is_unavailable(
        self, mocker: MockerFixture, tmp_path: Path, pinned: dict[str, Any]
    ) -> None:
        mocker.patch.object(image_description.shutil, "which", return_value=None)
        model = ImageDescriptionModel(NAME, cache_dir=tmp_path)
        stage(model)
        with pytest.raises(ModelRuntimeUnavailable, match=LLAMA_MISSING):
            model.load(allow_download=False)

    def test_processor_with_too_little_memory_is_unavailable(
        self, mocker: MockerFixture, tmp_path: Path, runtime: Any
    ) -> None:
        mocker.patch.object(image_description, "_llama_gpu_devices", return_value=())
        limit_memory(mocker, 4)
        model = ImageDescriptionModel(NAME, cache_dir=tmp_path)
        assert "too low" in (model.missing_runtime() or "")

    def test_gpu_does_not_need_the_processor_memory(self, mocker: MockerFixture, tmp_path: Path, runtime: Any) -> None:
        limit_memory(mocker, 4)
        assert ImageDescriptionModel(NAME, cache_dir=tmp_path).missing_runtime() is None


class TestDownload:
    def test_downloads_only_the_pinned_files(
        self, mocker: MockerFixture, tmp_path: Path, runtime: Any, pinned: dict[str, Any]
    ) -> None:
        model = ImageDescriptionModel(NAME, cache_dir=tmp_path)
        download = mocker.patch.object(model, "_download_from_source", side_effect=lambda *_, **__: stage(model))

        model._download()

        download.assert_called_once_with("Qwen3.5-4B", revision=pinned["revision"], allow_patterns=list(FILES))
        assert model.cached

    def test_a_file_that_fails_its_checksum_is_removed(
        self, mocker: MockerFixture, tmp_path: Path, runtime: Any, pinned: dict[str, Any]
    ) -> None:
        model = ImageDescriptionModel(NAME, cache_dir=tmp_path)

        def tampered(*_: Any, **__: Any) -> None:
            stage(model)
            (model.cache_dir / "visual/mmproj.gguf").write_bytes(b"something else")

        mocker.patch.object(model, "_download_from_source", side_effect=tampered)

        with pytest.raises(ModelUnavailableError, match="checksum of visual/mmproj.gguf"):
            model._download()
        assert not (model.cache_dir / "visual/mmproj.gguf").exists()
        assert not model.cached

    def test_a_missing_file_is_refused(
        self, mocker: MockerFixture, tmp_path: Path, runtime: Any, pinned: dict[str, Any]
    ) -> None:
        model = ImageDescriptionModel(NAME, cache_dir=tmp_path)
        mocker.patch.object(model, "_download_from_source")
        with pytest.raises(ModelUnavailableError, match="has no visual/model.gguf"):
            model._download()


class TestLoad:
    @pytest.mark.parametrize(
        ("device", "devices", "gpu"),
        [
            ("AUTO", ("Vulkan0: NVIDIA GeForce RTX 3060",), True),
            ("CPU", ("Vulkan0: NVIDIA GeForce RTX 3060",), False),
            ("AUTO", (), False),
        ],
    )
    def test_loads_on_the_gpu_or_else_the_processor(
        self,
        mocker: MockerFixture,
        tmp_path: Path,
        runtime: Any,
        pinned: dict[str, Any],
        device: str,
        devices: tuple[str, ...],
        gpu: bool,
    ) -> None:
        mocker.patch.object(image_description, "_llama_gpu_devices", return_value=devices)
        model = ImageDescriptionModel(NAME, cache_dir=tmp_path, device=device)
        stage(model)
        # what a download leaves beside the pinned files; llama-server is never pointed at it
        (model.cache_dir / "models--frameleaf--Qwen3.5-4B" / "refs").mkdir(parents=True)
        (model.cache_dir / "models--frameleaf--Qwen3.5-4B" / "refs" / "main").write_text("0" * 40)

        model.load(allow_download=False)

        runtime.assert_called_once_with(
            "/opt/llama.cpp/llama-server",
            model.cache_dir / "visual/model.gguf",
            projector=model.cache_dir / "visual/mmproj.gguf",
            gpu=gpu,
        )
        assert model._execution_device() == ("GPU" if gpu else "CPU")

    @pytest.mark.parametrize("change", ["weights", "symlink"])
    def test_a_changed_cache_is_never_loaded(
        self, tmp_path: Path, runtime: Any, pinned: dict[str, Any], change: str
    ) -> None:
        model = ImageDescriptionModel(NAME, cache_dir=tmp_path)
        stage(model)
        if change == "weights":
            (model.cache_dir / "visual/model.gguf").write_bytes(b"other weights")
        else:
            # the right bytes, but outside the cache: never followed
            outside = tmp_path.with_name("outside.gguf")
            outside.write_bytes(FILES["visual/model.gguf"])
            (model.cache_dir / "visual/model.gguf").unlink()
            (model.cache_dir / "visual/model.gguf").symlink_to(outside)

        with pytest.raises(ModelUnavailableError, match="does not match the pinned files"):
            model.load(allow_download=False)
        runtime.assert_not_called()


class TestPredict:
    def loaded(self, tmp_path: Path, runtime: Any, answer: str, device: str = "AUTO") -> ImageDescriptionModel:
        runtime.return_value.chat.return_value = answer
        model = ImageDescriptionModel(NAME, cache_dir=tmp_path, device=device)
        stage(model)
        model.load(allow_download=False)
        return model

    def test_sends_the_image_and_prompt_and_returns_the_record(
        self, tmp_path: Path, runtime: Any, pinned: dict[str, Any]
    ) -> None:
        model = self.loaded(tmp_path, runtime, json.dumps(RECORD))

        result = model.predict(Image.new("RGB", (2048, 1024), "red"), external_prompt="Describe\u200b the photo.")

        body = runtime.return_value.chat.call_args.args[0]
        assert runtime.return_value.chat.call_args.kwargs == {"timeout": LLAMA_GPU_SECONDS}
        image, text = body["messages"][0]["content"]
        assert text == {"type": "text", "text": "Describe the photo."}
        prefix, encoded = image["image_url"]["url"].split(",", 1)
        assert prefix == "data:image/jpeg;base64"
        assert Image.open(BytesIO(base64.b64decode(encoded))).size == (512, 256)
        assert body["chat_template_kwargs"] == {"enable_thinking": False}
        assert body["temperature"] == 0
        assert body["max_tokens"] == 768
        schema = body["response_format"]["json_schema"]["schema"]
        assert schema["additionalProperties"] is False
        assert {"description", "tags", "safety", "medical"} <= set(schema["required"])
        assert schema["properties"]["safety"]["required"][0] == "is_nsfw_likely"
        assert schema["properties"]["medical"]["required"][0] == "is_medical_likely"

        assert result["description"] == "A dog runs on a beach."
        assert result["tags"] == ["dog", "beach"]
        assert result["safety"]["is_nsfw_likely"] is False
        assert result["device"] == "GPU"

    def test_uses_the_bundled_prompt_and_the_processor_timeout(
        self, tmp_path: Path, runtime: Any, pinned: dict[str, Any]
    ) -> None:
        model = self.loaded(tmp_path, runtime, json.dumps(RECORD), device="CPU")

        result = model.predict(Image.new("RGB", (64, 64)), nsfw={"isNsfw": True})

        body = runtime.return_value.chat.call_args.args[0]
        prompt = body["messages"][0]["content"][1]["text"]
        assert prompt.startswith("You are generating a concise searchable image record")
        assert "The dedicated NSFW classifier flagged this image" in prompt
        assert runtime.return_value.chat.call_args.kwargs == {"timeout": LLAMA_CPU_SECONDS}
        assert result["device"] == "CPU"

    def test_a_cut_off_answer_keeps_its_description(self, tmp_path: Path, runtime: Any, pinned: dict[str, Any]) -> None:
        model = self.loaded(tmp_path, runtime, '{"description": "A dog runs on a beach.", "tags": ["dog", "bea')
        result = model.predict(Image.new("RGB", (64, 64)))
        assert result["description"] == "A dog runs on a beach."


class TestLlamaServer:
    def command(self, mocker: MockerFixture, **kwargs: Any) -> list[str]:
        popen = mocker.patch.object(assistant_planner.subprocess, "Popen")
        mocker.patch.object(LlamaServer, "_wait_until_ready")
        LlamaServer("/opt/llama.cpp/llama-server", Path("/cache/model.gguf"), **kwargs)
        return list(popen.call_args.args[0])

    def test_vision_model_on_the_processor(self, mocker: MockerFixture) -> None:
        command = self.command(mocker, projector=Path("/cache/mmproj.gguf"), gpu=False)
        assert command[command.index("-ngl") + 1] == "0"
        assert command[command.index("--mmproj") + 1] == "/cache/mmproj.gguf"
        assert "--no-mmproj-offload" in command
        assert {"--offline", "--no-webui"} <= set(command)

    def test_vision_model_on_the_gpu(self, mocker: MockerFixture) -> None:
        command = self.command(mocker, projector=Path("/cache/mmproj.gguf"))
        assert command[command.index("-ngl") + 1] == "99"
        assert "--mmproj" in command
        assert "--no-mmproj-offload" not in command

    def test_the_planner_command_is_unchanged(self, mocker: MockerFixture) -> None:
        command = self.command(mocker)
        assert command[command.index("-ngl") + 1] == "99"
        assert "--mmproj" not in command

    def test_chat_sends_the_key_and_honours_the_timeout(self, mocker: MockerFixture) -> None:
        mocker.patch.object(assistant_planner.subprocess, "Popen")
        mocker.patch.object(LlamaServer, "_wait_until_ready")
        server = LlamaServer("/opt/llama.cpp/llama-server", Path("/cache/model.gguf"))
        reply = BytesIO(json.dumps({"choices": [{"message": {"content": "hello"}}]}).encode())
        opened = mocker.patch.object(server, "opener", SimpleNamespace(open=mocker.Mock(return_value=reply)))

        assert server.chat({"messages": []}, timeout=240) == "hello"

        request = opened.open.call_args.args[0]
        assert request.full_url == f"{server.url}/v1/chat/completions"
        assert request.get_header("Authorization") == f"Bearer {server.key}"
        assert opened.open.call_args.kwargs == {"timeout": 240}
