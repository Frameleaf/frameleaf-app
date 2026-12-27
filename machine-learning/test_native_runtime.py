import json
import os
import subprocess
import sys
from pathlib import Path


def test_native_startup_preloads_before_health() -> None:
    from fastapi.testclient import TestClient

    from frameleaf_ml.native_runtime import create_native_app

    class Binding:
        loaded = False

        async def preload(self):
            self.loaded = True

    binding = Binding()
    with TestClient(create_native_app(binding)) as client:
        assert binding.loaded
        assert client.get("/ping").status_code == 200


def test_failed_native_preload_prevents_readiness() -> None:
    import pytest
    from fastapi.testclient import TestClient

    from frameleaf_ml.native_runtime import create_native_app

    class Binding:
        async def preload(self):
            raise ValueError("native_staged_hash_mismatch")

    with pytest.raises(ValueError, match="native_staged_hash_mismatch"):
        with TestClient(create_native_app(Binding())):
            raise AssertionError("startup published readiness after preload failure")


def test_native_settings_pin_models_and_refuse_conflicting_preload_aliases(tmp_path: Path, monkeypatch) -> None:
    from frameleaf_ml.config import Settings
    from frameleaf_ml.native_runtime import NativeRuntimeOptions, configure_runtime

    environment = {"FRAMELEAF_ML_AUTH_TOKEN": "x" * 48}
    for key, value in {
        "MACHINE_LEARNING_MODEL_DOWNLOADS": "true",
        "MACHINE_LEARNING_MODEL_TTL": "1",
        "MACHINE_LEARNING_PRELOAD__CLIP__VISUAL": "unapproved",
        "MACHINE_LEARNING_CACHE_FOLDER": "/unapproved",
    }.items():
        environment[key] = environment[key.lower()] = value
    configured = configure_runtime(NativeRuntimeOptions(tmp_path, 34219), environment)
    assert not any(key.upper().startswith("MACHINE_LEARNING_PRELOAD") for key in configured)
    for key in list(os.environ):
        if key.upper().startswith("MACHINE_LEARNING_"):
            monkeypatch.delenv(key)
    for key, value in configured.items():
        monkeypatch.setenv(key, value)
    actual = Settings()
    assert actual.model_downloads is False
    assert actual.model_ttl == 0
    assert actual.cache_folder == tmp_path.resolve()
    assert actual.preload is None


def test_shared_config_does_not_import_unix_worker_dependencies() -> None:
    script = """
import importlib.abc
import sys
class NoUnixWorker(importlib.abc.MetaPathFinder):
    def find_spec(self, fullname, path=None, target=None):
        if fullname == "fcntl" or fullname.startswith("gunicorn") or fullname == "uvicorn.workers":
            raise ImportError("Unix worker dependency imported by native configuration: " + fullname)
sys.meta_path.insert(0, NoUnixWorker())
import frameleaf_ml.config
assert "gunicorn.arbiter" not in sys.modules
"""
    result = subprocess.run([sys.executable, "-c", script], cwd=Path(__file__).parent, capture_output=True, text=True)
    assert result.returncode == 0, result.stderr


def test_native_settings_require_auth_and_only_use_private_verified_models(tmp_path: Path) -> None:
    import pytest

    from frameleaf_ml.native_runtime import NativeRuntimeOptions, configure_runtime

    options = NativeRuntimeOptions(cache_dir=tmp_path, port=34219)
    configured = configure_runtime(options, {"FRAMELEAF_ML_AUTH_TOKEN": "x" * 48})
    assert configured["MACHINE_LEARNING_MODEL_DOWNLOADS"] == "false"
    assert configured["MACHINE_LEARNING_WORKERS"] == "1"
    assert configured["MACHINE_LEARNING_REQUEST_THREADS"] == "4"
    assert (
        configure_runtime(options, {"FRAMELEAF_ML_AUTH_TOKEN": "x" * 48, "MACHINE_LEARNING_REQUEST_THREADS": "8"})[
            "MACHINE_LEARNING_REQUEST_THREADS"
        ]
        == "8"
    )
    dml_options = NativeRuntimeOptions(cache_dir=tmp_path, port=34219, provider="DmlExecutionProvider")
    assert (
        configure_runtime(dml_options, {"FRAMELEAF_ML_AUTH_TOKEN": "x" * 48, "MACHINE_LEARNING_REQUEST_THREADS": "8"})[
            "MACHINE_LEARNING_REQUEST_THREADS"
        ]
        == "1"
    )
    assert configured["MACHINE_LEARNING_CACHE_FOLDER"] == str(tmp_path.resolve())
    assert configured["FRAMELEAF_HOST"] == "127.0.0.1"
    with pytest.raises(ValueError, match="auth_token_required"):
        configure_runtime(options, {})


def test_native_scope_refuses_transcription_and_unrelated_container_routes() -> None:
    from frameleaf_ml.native_runtime import native_path_allowed

    assert native_path_allowed("/predict")
    assert native_path_allowed("/ping")
    for path in ["/hardware", "/transcribe", "/capabilities", "/docs", "/studio", "/predict/../hardware"]:
        assert not native_path_allowed(path)


def test_container_worker_legacy_import_stays_available() -> None:
    if os.name == "nt":
        return
    from frameleaf_ml.config import CustomUvicornWorker

    assert CustomUvicornWorker.__name__ == "CustomUvicornWorker"


def test_native_transport_authenticates_health_and_blocks_container_routes() -> None:
    from fastapi import FastAPI
    from fastapi.testclient import TestClient

    from frameleaf_ml.native_runtime import NativeScope

    app = FastAPI()

    @app.get("/ping")
    def ping() -> dict[str, bool]:
        return {"ready": True}

    token = "a" * 48
    with TestClient(NativeScope(app, token)) as client:
        assert client.get("/ping").status_code == 401
        assert client.get("/ping", headers={"Authorization": "Bearer wrong"}).status_code == 401
        headers = {"Authorization": "Bearer " + token}
        assert client.get("/ping", headers=headers).json() == {"ready": True}
        assert client.get("/hardware", headers=headers).status_code == 404
        assert client.get("/docs", headers=headers).status_code == 404
        assert client.get("/predict", headers=headers).status_code == 404
        assert client.post("/ping", headers=headers).status_code == 404
        assert client.get("/ping", headers=[("Authorization", "Bearer " + token)] * 2).status_code == 401


def test_native_process_starts_without_gunicorn_and_requires_auth(tmp_path: Path) -> None:
    import socket
    import time
    from urllib.error import HTTPError, URLError
    from urllib.request import Request, urlopen

    with socket.socket() as reservation:
        reservation.bind(("127.0.0.1", 0))
        port = reservation.getsockname()[1]
    token = "b" * 48
    environment = dict(os.environ, FRAMELEAF_ML_AUTH_TOKEN=token)
    with (tmp_path / "runtime.log").open("w+") as output:
        process = subprocess.Popen(
            [sys.executable, "-m", "frameleaf_ml.native_runtime", "--cache-dir", str(tmp_path), "--port", str(port)],
            cwd=Path(__file__).parent,
            env=environment,
            stdout=output,
            stderr=subprocess.STDOUT,
        )
        try:
            deadline = time.monotonic() + 30
            while True:
                assert process.poll() is None, "native process exited before becoming ready"
                try:
                    with urlopen(Request(f"http://127.0.0.1:{port}/ping"), timeout=1):
                        raise AssertionError("health exposed without authentication")
                except HTTPError as error:
                    assert error.code == 401
                    break
                except URLError:
                    assert time.monotonic() < deadline, "native process did not start"
                    time.sleep(0.1)
            request = Request(f"http://127.0.0.1:{port}/ping", headers={"Authorization": "Bearer " + token})
            with urlopen(request, timeout=5) as response:
                assert response.status == 200
        finally:
            process.terminate()
            process.wait(timeout=15)
        output.seek(0)
        log = output.read()
        assert token not in log
        assert "Starting gunicorn" not in log


def test_native_predict_rejects_studio_tasks_before_model_loading() -> None:
    import pytest
    from fastapi import HTTPException

    from frameleaf_ml.native_runtime import library_entries

    for task in ["inpaint", "semantic-mask", "transcribe"]:
        with pytest.raises(HTTPException) as error:
            library_entries('{"' + task + '": {"visual": {"modelName": "unapproved"}}}')
        assert error.value.status_code == 422
    entries = library_entries('{"clip": {"textual": {"modelName": "ViT-B-32__openai"}}}')
    assert entries[0][0]["task"] == "clip"


def test_unqualified_native_app_cannot_predict() -> None:
    from fastapi.testclient import TestClient

    from frameleaf_ml.native_runtime import create_native_app

    with TestClient(create_native_app(None)) as client:
        response = client.post("/predict", data={"entries": "{}", "text": "fixture"})
        assert response.status_code == 503


def test_bound_native_app_refuses_changed_request_and_runs_without_post_recheck(monkeypatch) -> None:
    from fastapi.testclient import TestClient

    from frameleaf_ml import main
    from frameleaf_ml.native_runtime import create_native_app

    class Binding:
        calls = 0

        async def preload(self):
            pass

        def resolve(self, entries, kind):
            self.calls += 1
            if entries != {"clip": {"textual": {"modelName": "ViT-B-32__openai"}}} or kind != "text":
                raise ValueError("native_request_binding_mismatch")
            return ([], [])

    binding = Binding()

    async def predict(**kwargs):
        assert main.active_requests > 0, "native request must retain existing idle-shutdown fencing"
        return main.ORJSONResponse({"clip": "[1,2]"})

    monkeypatch.setattr(main, "predict", predict)
    entries = '{"clip":{"textual":{"modelName":"ViT-B-32__openai"}}}'
    with TestClient(create_native_app(binding)) as client:
        assert client.post("/predict", data={"entries": "{}", "text": "fixture"}).status_code == 409
        assert binding.calls == 1
        response = client.post("/predict", data={"entries": entries, "text": "fixture"})
        assert response.status_code == 200
        assert response.json() == {"clip": "[1,2]"}
        assert binding.calls == 2


def test_remove_reaches_the_model_with_its_photo_and_mask(monkeypatch) -> None:
    from base64 import b64encode

    from fastapi.testclient import TestClient

    from frameleaf_ml import main
    from frameleaf_ml.native_runtime import create_native_app

    entries = {"inpaint": {"visual": {"modelName": "frameleaf-inpaint"}}}

    class Binding:
        async def preload(self):
            pass

        def resolve(self, value, kind):
            if value != entries or kind != "image":  # the catalogue lists it as an image task
                raise ValueError("native_request_binding_mismatch")
            return ([], [])

    async def predict(entries, image, text, mask):
        return main.ORJSONResponse([len(await image.read()), text, (await mask.read()).decode()])

    monkeypatch.setattr(main, "predict", predict)
    packed = {"image": b64encode(bytes(3_000_000)).decode(), "mask": b64encode(b"mask").decode()}
    with TestClient(create_native_app(Binding())) as client:

        def ask(text: str):
            return client.post("/predict", data={"entries": json.dumps(entries), "text": text})

        assert ask(json.dumps(packed)).json() == [3_000_000, None, "mask"]
        for bad in ("not json", "[]", json.dumps({"image": packed["image"]}), json.dumps({**packed, "mask": "!"})):
            assert ask(bad).status_code == 422
        assert ask("x" * (16 * 1024 * 1024 + 1)).status_code == 400


def test_generate_runs_on_a_desktop_with_its_pictures_and_params(monkeypatch) -> None:
    import io
    import os
    from base64 import b64decode, b64encode

    from fastapi.testclient import TestClient
    from PIL import Image

    from frameleaf_ml.models import generative_edit as ge
    from frameleaf_ml.native_binding import NativeBinding
    from frameleaf_ml.native_qualification import QualificationSpec
    from frameleaf_ml.native_runtime import MAX_PNG_BYTES, create_native_app

    catalogue = json.loads((Path(__file__).parent.parent / "server/resources/desktop/model-catalogue.json").read_text())
    spec = next(item["spec"] for item in catalogue["profiles"] if item["workload"] == "generative-edit")
    binding = NativeBinding(QualificationSpec.model_validate(spec), Path("/none"))

    async def preload() -> None:
        pass

    seen = {}

    def noise(width: int, height: int) -> Image.Image:
        return Image.frombytes("RGB", (width, height), os.urandom(width * height * 3))

    def pipeline(**kwargs):
        seen.update(kwargs)
        return type("Result", (), {"images": [noise(kwargs["width"], kwargs["height"])]})()

    monkeypatch.setattr(binding, "preload", preload)
    monkeypatch.setattr(ge, "generative_edit_status", lambda: {"available": True})
    monkeypatch.setattr(ge.GenerativeEditModel, "missing_runtime", lambda self: None)
    monkeypatch.setattr(ge.GenerativeEditModel, "cached", True)
    monkeypatch.setattr(ge.GenerativeEditModel, "_load", lambda self: pipeline)

    def packed(size, form="JPEG", mode="RGB"):
        picture = io.BytesIO()
        noise(*size).convert(mode).save(picture, format=form, quality=95)
        return b64encode(picture.getvalue()).decode()

    with TestClient(create_native_app(binding)) as client:

        def ask(task):
            return client.post("/predict", data={"entries": json.dumps(spec["entries"]), "text": json.dumps(task)})

        photo = packed((2048, 2048))
        response = ask({"params": {"mode": "sky", "prompt": "a storm", "seed": 7}, "image": photo})
        assert response.status_code == 200, response.text[:300]
        result = response.json()
        picture = b64decode(result.pop("png"))
        assert result == {"width": 2048, "height": 2048, "seed": 7, "model": "qwen-image-2.1"}
        assert "a storm" in seen["prompt"]
        # Pure noise makes a 12 MB PNG, so this one comes back as a JPEG that fits.
        assert len(picture) <= MAX_PNG_BYTES
        assert Image.open(io.BytesIO(picture)).size == (2048, 2048)

        placed = {"mode": "transfer", "prompt": "dog", "seed": 7, "placement": [0.2, 0.2, 0.5, 0.5]}
        small = {"image": packed((320, 240)), "reference": packed((200, 100))}
        assert ask({"params": placed, **small, "referenceMask": packed((200, 100), "PNG", "L")}).status_code == 200
        assert len(seen["image"]) == 2
        assert ask({"params": placed, **small}).status_code == 400
        assert ask({"params": {"mode": "nonsense"}, **small}).status_code == 400
        assert ask({"params": placed}).status_code == 422


def test_binding_set_cli_is_explicit_and_checks_pair_counts_before_imports(tmp_path):
    for args, reason in [
        (
            ["--spec", "a", "--qualification-report", "b", "--spec", "c", "--qualification-report", "d"],
            "native_binding_set_flag_required",
        ),
        (
            ["--binding-set", "--spec", "a", "--spec", "b", "--qualification-report", "r"],
            "native_binding_pair_required",
        ),
        (["--binding-set"], "native_binding_pair_required"),
    ]:
        result = subprocess.run(
            [
                sys.executable,
                "-m",
                "frameleaf_ml.native_runtime",
                "--cache-dir",
                str(tmp_path),
                "--port",
                "19999",
                *args,
            ],
            cwd=Path(__file__).parent,
            capture_output=True,
            text=True,
            timeout=15,
            env={},
        )
        assert result.returncode == 2
        assert reason in result.stderr
