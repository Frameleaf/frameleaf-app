import hashlib
import json
from pathlib import Path

import pytest

from frameleaf_ml import native_binding as module


@pytest.mark.asyncio
async def test_native_preload_loads_models_without_rechecking(tmp_path, monkeypatch):
    from types import SimpleNamespace
    from unittest.mock import Mock

    from frameleaf_ml import main

    entry = {"name": "fixture", "type": "textual", "task": "clip", "options": {"language": "en"}}
    spec = SimpleNamespace(entries={"clip": {}}, fixture_kind="text")
    binding = module.NativeBinding(spec, tmp_path, "d" * 64)
    events = []
    binding.resolve = Mock(side_effect=lambda *args: (events.append("resolve") or [entry], []))
    model = object()

    async def get(*args, **kwargs):
        assert args == ("fixture", "textual", "clip")
        assert kwargs == {"ttl": main.settings.model_ttl, "language": "en"}
        events.append("get")
        return model

    async def load(value):
        assert value is model
        events.append("load")

    monkeypatch.setattr(main.model_cache, "get", get)
    monkeypatch.setattr(main, "load", load)
    await binding.preload()
    assert events == ["resolve", "get", "load"]


def test_one_native_binding_set_selects_exact_roles_directly(tmp_path, monkeypatch):
    def binding(key, kind, options):
        model_type = "textual" if kind == "text" else "visual"
        spec = module.QualificationSpec.model_validate(
            {
                "protocolVersion": 1,
                "modelKey": key,
                "provider": "CPUExecutionProvider",
                "models": [
                    {"name": "fixture", "task": "clip", "type": model_type, "artifacts": {"model.onnx": "a" * 64}}
                ],
                "entries": {"clip": {model_type: {"modelName": "fixture", "options": options}}},
                "preprocessingSha256": "b" * 64,
                "fixtureFile": "fixture.txt" if kind == "text" else "fixture.png",
                "fixtureKind": kind,
                "fixtureSha256": "c" * 64,
                "expectedOutput": {"clip": "[1,2]"},
                "minMemoryBytes": 10,
            }
        )
        return module.NativeBinding(spec, tmp_path, "d" * 64)

    monkeypatch.setattr(module, "_entries_for_spec", lambda spec: ([spec.model_key], []))
    default = binding("default", "text", {})
    english = binding("english", "text", {"language": "en"})
    visual = binding("visual", "image", {})
    group = module.NativeBindingSet([default, english, visual])
    assert group.resolve(default.spec.entries, "text") == (["default"], [])
    assert group.resolve(english.spec.entries, "text") == (["english"], [])
    assert group.resolve(visual.spec.entries, "image") == (["visual"], [])
    numeric = binding("numeric", "text", {"length": 1})
    with pytest.raises(ValueError, match="request_binding"):
        module.NativeBindingSet([numeric]).resolve(
            {"clip": {"textual": {"modelName": "fixture", "options": {"length": True}}}}, "text"
        )
    with pytest.raises(ValueError, match="request_binding"):
        group.resolve(default.spec.entries, "image")
    with pytest.raises(ValueError, match="request_binding"):
        group.resolve({"clip": {"textual": {"modelName": "other"}}}, "text")
    with pytest.raises(ValueError, match="binding_set"):
        module.NativeBindingSet([default, default])
    with pytest.raises(ValueError, match="binding_set"):
        module.NativeBindingSet([])
    duplicate = binding("another-key", "text", {})
    with pytest.raises(ValueError, match="binding_set"):
        module.NativeBindingSet([default, duplicate])
    incompatible = binding("other-runtime", "image", {})
    incompatible.fingerprint = "e" * 64
    with pytest.raises(ValueError, match="binding_set"):
        module.NativeBindingSet([default, incompatible])
    with pytest.raises(ValueError, match="binding_set"):
        module.NativeBindingSet([binding(f"key-{index}", "text", {"language": str(index)}) for index in range(65)])
    with pytest.raises(ValueError, match="binding_set"):
        module.NativeBindingSet.load([], [], tmp_path, "CPUExecutionProvider")
    with pytest.raises(ValueError, match="binding_set"):
        module.NativeBindingSet.load_direct([], tmp_path, "CPUExecutionProvider")
    with pytest.raises(ValueError, match="binding_set"):
        module.NativeBindingSet.load([tmp_path / "absent"], [], tmp_path, "CPUExecutionProvider")

    specs, reports = [], []
    for index, item in enumerate([default, english, visual]):
        raw = item.spec.model_dump_json(by_alias=True).encode()
        path = tmp_path / f"spec-{index}.json"
        path.write_bytes(raw)
        specs.append(path)
        report = tmp_path / f"report-{index}.json"
        report.write_text(
            json.dumps(
                {
                    "modelKey": item.spec.model_key,
                    "provider": "CPUExecutionProvider",
                    "state": "ready-cpu",
                    "reason": None,
                    "runtimeFingerprint": "d" * 64,
                    "bindingSha256": hashlib.sha256(raw).hexdigest(),
                }
            )
        )
        reports.append(report)
    loaded = module.NativeBindingSet.load_direct(specs, tmp_path, "CPUExecutionProvider")
    with pytest.raises(ValueError, match="report_invalid"):
        module.NativeBindingSet.load(specs, reports[::-1], tmp_path, "CPUExecutionProvider")

    from fastapi.testclient import TestClient

    from frameleaf_ml import main
    from frameleaf_ml.native_runtime import create_native_app

    async def predict(**kwargs):
        return main.ORJSONResponse({"role": kwargs["entries"][0][0]})

    monkeypatch.setattr(main, "predict", predict)
    from unittest.mock import AsyncMock

    preload = AsyncMock()
    monkeypatch.setattr(module.NativeBinding, "preload", preload)
    with TestClient(create_native_app(loaded)) as client:
        assert preload.await_count == 3
        for item in [default, english, visual, default]:
            data = {"entries": json.dumps(item.spec.entries)}
            if item is visual:
                response = client.post("/predict", data=data, files={"image": ("fixture", b"image")})
            else:
                response = client.post("/predict", data={**data, "text": "fixture"})
            assert response.status_code == 200
            assert response.json() == {"role": item.spec.model_key}


def test_direct_binding_validates_request_and_caches_entries(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    spec = {
        "protocolVersion": 1,
        "modelKey": "fixture",
        "provider": "CPUExecutionProvider",
        "models": [{"name": "fixture", "task": "clip", "type": "textual", "artifacts": {"model.onnx": "a" * 64}}],
        "entries": {"clip": {"textual": {"modelName": "fixture"}}},
        "preprocessingSha256": "b" * 64,
        "fixtureFile": "fixture.txt",
        "fixtureKind": "text",
        "fixtureSha256": "c" * 64,
        "expectedOutput": {"clip": "[1,2]"},
        "minMemoryBytes": 10,
    }
    raw = json.dumps(spec).encode()
    spec_path = tmp_path / "spec.json"
    spec_path.write_bytes(raw)
    calls = []

    def build_entries(parsed_spec):
        calls.append(parsed_spec.model_key)
        return ([], [])

    monkeypatch.setattr(module, "_entries_for_spec", build_entries)
    binding = module.NativeBinding.load_direct(spec_path, tmp_path, "CPUExecutionProvider")
    binding.resolve(spec["entries"], "text")
    binding.resolve(spec["entries"], "text")
    assert len(calls) == 1
    with pytest.raises(ValueError, match="request_binding"):
        binding.resolve({}, "text")
    with pytest.raises(ValueError, match="request_binding"):
        binding.resolve(spec["entries"], "image")
    with pytest.raises(ValueError, match="report_invalid"):
        module.NativeBinding.load_direct(spec_path, tmp_path, "CUDAExecutionProvider")
