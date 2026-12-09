import hashlib
import json
import os
import time
from pathlib import Path
from unittest.mock import patch

import numpy as np
import onnx
import pytest
from onnx import TensorProto, helper, numpy_helper

from frameleaf_ml.config import settings
from frameleaf_ml.sessions.ort import OrtSession


def graph(path: Path, batch: bool = False) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    shape = [1, 3, 2, 2] if batch else [1, 2]
    nodes = [
        helper.make_node("Flatten", ["input"], ["flat"]),
        helper.make_node("MatMul", ["flat", "weights"], ["output"]),
    ]
    weights = numpy_helper.from_array(np.ones((12 if batch else 2, 4), dtype=np.float32), name="weights")
    model = helper.make_model(
        helper.make_graph(
            nodes,
            "fixture",
            [helper.make_tensor_value_info("input", TensorProto.FLOAT, shape)],
            [helper.make_tensor_value_info("output", TensorProto.FLOAT, [1, 4])],
            [weights],
        ),
        opset_imports=[helper.make_opsetid("", 17)],
        ir_version=9,
    )
    onnx.save(model, path)


def test_native_provider_requires_availability_and_records_executed_cpu_nodes(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    from frameleaf_ml import native_ort
    from frameleaf_ml.qualification import execution_evidence

    monkeypatch.setattr(native_ort, "_policy", None)
    with pytest.raises(ValueError, match="provider_unavailable"):
        native_ort.configure("MissingExecutionProvider", tmp_path)
    policy = native_ort.configure("CPUExecutionProvider", tmp_path)
    model = tmp_path / "model.onnx"
    graph(model)
    session = OrtSession(model)
    output = session.run(None, {"input": np.ones((1, 2), dtype=np.float32)})[0]
    assert output.shape == (1, 4)
    profile = Path(session.session.end_profiling())
    evidence = execution_evidence(json.loads(profile.read_text()), policy.provider)
    assert evidence["state"] == "ready-cpu"
    assert evidence["nodes"]["CPUExecutionProvider"] > 0
    with pytest.raises(RuntimeError, match="fresh_process"):
        native_ort.configure("CPUExecutionProvider", tmp_path)


@pytest.mark.parametrize(
    ("providers", "requested", "state"),
    [
        (["CPUExecutionProvider"], "CUDAExecutionProvider", "incompatible"),
        (["CUDAExecutionProvider"], "CUDAExecutionProvider", "ready-accelerator"),
        (["CUDAExecutionProvider", "CPUExecutionProvider"], "CUDAExecutionProvider", "ready-mixed"),
        ([], "CPUExecutionProvider", "incompatible"),
        (["CoreMLExecutionProvider"], "CoreMLExecutionProvider", "incompatible"),
    ],
)
def test_registered_provider_without_executed_work_never_proves_acceleration(
    providers: list[str], requested: str, state: str
) -> None:
    from frameleaf_ml.qualification import execution_evidence

    events = [
        {"cat": "Node", "ph": "X", "name": "node_kernel_time", "dur": 5, "args": {"provider": provider}}
        for provider in providers
    ]
    assert execution_evidence(events, requested)["state"] == state


def test_native_disables_python_provider_fallback(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    from unittest.mock import Mock

    from frameleaf_ml import native_ort

    monkeypatch.setattr(native_ort, "_policy", None)
    native_ort.configure("CPUExecutionProvider", None)
    session = Mock()
    session.get_providers.return_value = ["CPUExecutionProvider"]
    factory = Mock(return_value=session)
    monkeypatch.setattr("onnxruntime.InferenceSession", factory)
    OrtSession(tmp_path / "model.onnx")
    session.disable_fallback.assert_called_once()


def test_offline_face_batching_does_not_rewrite_approved_weights(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    from frameleaf_ml import native_ort
    from frameleaf_ml.models.facial_recognition.recognition import FaceRecognizer
    from frameleaf_ml.staging import RECEIPT, cache_hashes

    monkeypatch.setattr(native_ort, "_policy", None)
    monkeypatch.setattr(settings, "model_downloads", False)
    monkeypatch.setattr("frameleaf_ml.sessions.gettempdir", lambda: str(tmp_path / "runtime"))
    monkeypatch.setattr("onnxruntime.get_available_providers", lambda: ["CPUExecutionProvider"])
    model = FaceRecognizer("buffalo_s", cache_dir=tmp_path / "approved")
    graph(model.model_path, batch=True)
    (model.cache_dir / RECEIPT).write_text(json.dumps(cache_hashes(model.cache_dir)))
    before = hashlib.sha256(model.model_path.read_bytes()).hexdigest()
    model.load()
    assert hashlib.sha256(model.model_path.read_bytes()).hexdigest() == before
    assert model.session.model_path != model.model_path
    assert model.session.source_model_path == model.model_path
    assert model.session.get_inputs()[0].shape[0] == "batch"


@pytest.mark.parametrize(
    ("actual", "expected"),
    [
        ({"clip": "[1,NaN]"}, {"clip": "[1,2]"}),
        ({"clip": "[1]"}, {"clip": "[1,2]"}),
        ({"score": float("inf")}, {"score": 1}),
        ({"score": True}, {"score": 1}),
        ({"other": 1}, {"score": 1}),
    ],
)
def test_fixture_output_rejects_changed_shapes_nonfinite_values_and_types(actual: object, expected: object) -> None:
    from frameleaf_ml.qualification import compare_output

    with pytest.raises(ValueError):
        compare_output(actual, expected)


def test_fixture_output_allows_only_bounded_numeric_backend_tolerance() -> None:
    from frameleaf_ml.qualification import compare_output

    compare_output({"clip": "[0.5,0.3]"}, {"clip": "[0.50001,0.3]"})
    with pytest.raises(ValueError):
        compare_output({"clip": "[0.8,0.3]"}, {"clip": "[0.5,0.3]"})


@pytest.mark.parametrize("require_staged", [True, False])
def test_verified_model_uses_one_fresh_hash_scan_for_receipt_and_approved_manifest(
    tmp_path, monkeypatch, synthetic_clip_cache, require_staged
):
    from frameleaf_ml import staging
    from frameleaf_ml.config import settings
    from frameleaf_ml.native_qualification import ModelBindingSpec, preprocessing_identity, verify_models

    name, cache, hashes = synthetic_clip_cache
    monkeypatch.setattr(settings, "cache_folder", tmp_path / "cache")
    spec = ModelBindingSpec.model_validate(
        {
            "protocolVersion": 1,
            "modelKey": "fixture",
            "preprocessingSha256": preprocessing_identity(),
            "entries": {"clip": {"textual": {"modelName": name}}},
            "models": [{"name": name, "task": "clip", "type": "textual", "artifacts": hashes}],
        }
    )
    calls = []
    original = staging.cache_hashes

    def observed(path, **kwargs):
        calls.append(path)
        return original(path, **kwargs)

    monkeypatch.setattr(staging, "cache_hashes", observed)
    verify_models(spec, tmp_path / "cache", require_staged=require_staged)
    assert calls == [cache]
    (cache / "unapproved.bin").write_bytes(b"not approved")
    (cache / staging.RECEIPT).write_text(json.dumps(original(cache)))
    with pytest.raises(ValueError, match="native_staged_hash_mismatch"):
        verify_models(spec, tmp_path / "cache", require_staged=require_staged)


@pytest.mark.parametrize("require_staged", [True, False])
def test_same_model_files_from_another_host_still_match(tmp_path, monkeypatch, synthetic_clip_cache, require_staged):
    """FL-1831: a Hugging Face download brings its own card, attributes file and revision ref."""
    from frameleaf_ml import staging
    from frameleaf_ml.config import settings
    from frameleaf_ml.native_qualification import ModelBindingSpec, preprocessing_identity, verify_models

    name, cache, hashes = synthetic_clip_cache
    monkeypatch.setattr(settings, "cache_folder", tmp_path / "cache")
    pinned = {
        **hashes,
        "README.md": "1" * 64,
        ".gitattributes": "2" * 64,
        f"models--frameleaf--{name}/refs/main": "3" * 64,
    }
    spec = ModelBindingSpec.model_validate(
        {
            "protocolVersion": 1,
            "modelKey": "fixture",
            "preprocessingSha256": preprocessing_identity(),
            "entries": {"clip": {"textual": {"modelName": name}}},
            "models": [{"name": name, "task": "clip", "type": "textual", "artifacts": pinned}],
        }
    )
    (cache / "README.md").write_text("# another card")
    (cache / ".gitattributes").write_text("*.onnx filter=lfs")
    ref = cache / f"models--frameleaf--{name}" / "refs" / "main"
    ref.parent.mkdir(parents=True)
    ref.write_text("f" * 40)
    (cache / staging.RECEIPT).write_text(json.dumps(staging.cache_hashes(cache)))
    verify_models(spec, tmp_path / "cache", require_staged=require_staged)

    weights = next(path for path in cache.rglob("*.onnx"))
    weights.write_bytes(weights.read_bytes() + b"\0")
    (cache / staging.RECEIPT).write_text(json.dumps(staging.cache_hashes(cache)))
    with pytest.raises(ValueError, match="native_staged_hash_mismatch"):
        verify_models(spec, tmp_path / "cache", require_staged=require_staged, reuse_checks=False)


def test_reused_hashes_follow_any_change_to_a_file(tmp_path) -> None:
    from frameleaf_ml import staging

    (tmp_path / "model.onnx").write_bytes(b"first")
    first = staging.cache_hashes(tmp_path, reuse=True)
    with patch.object(staging.hashlib, "file_digest", side_effect=AssertionError("hashed again")):
        assert staging.cache_hashes(tmp_path, reuse=True) == first
    # Same size, and the modification time put back: the status-change time still moves.
    stat_before = (tmp_path / "model.onnx").stat()
    # Linux keeps these times at clock-tick resolution (up to 10 ms), so a rewrite in the same tick
    # would leave the status-change time where it was; real replacements are never that close.
    time.sleep(0.05)
    (tmp_path / "model.onnx").write_bytes(b"other")
    os.utime(tmp_path / "model.onnx", ns=(stat_before.st_atime_ns, stat_before.st_mtime_ns))
    assert staging.cache_hashes(tmp_path, reuse=True) != first
    assert staging.cache_hashes(tmp_path) == staging.cache_hashes(tmp_path, reuse=True)


def test_openvino_devices_are_runtime_facts_only_where_the_provider_exists(monkeypatch: pytest.MonkeyPatch) -> None:
    from frameleaf_ml import native_hardware, native_ort

    monkeypatch.setattr(native_ort, "_policy", None)
    assert "openvinoDevices" not in native_hardware.snapshot()["facts"]
    monkeypatch.setattr(
        native_hardware.ort, "get_available_providers", lambda: ["OpenVINOExecutionProvider", "CPUExecutionProvider"]
    )
    devices = ["GPU.0", "CPU"]
    monkeypatch.setattr(
        native_hardware.ort.capi._pybind_state, "get_available_openvino_device_ids", lambda: devices, raising=False
    )
    first = native_hardware.snapshot()
    assert first["facts"]["openvinoDevices"] == ["CPU", "GPU.0"]
    devices.remove("GPU.0")
    assert native_hardware.snapshot()["fingerprint"] != first["fingerprint"]
    devices.append("x" * 65)
    with pytest.raises(ValueError, match="native_openvino_device_report_invalid"):
        native_hardware.snapshot()


def test_native_backend_loads_the_device_libraries_its_runtime_carries(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    import sys
    import types

    from frameleaf_ml import native_ort

    calls: list[object] = []
    monkeypatch.setattr(native_ort.ort, "preload_dlls", lambda **options: calls.append(options), raising=False)
    native_ort.load_device_libraries("CPUExecutionProvider")
    native_ort.load_device_libraries("CoreMLExecutionProvider")
    assert calls == []
    native_ort.load_device_libraries("CUDAExecutionProvider")
    assert calls == [{"directory": ""}]
    # An onnxruntime too old to preload relies on the system loader, as before.
    monkeypatch.delattr(native_ort.ort, "preload_dlls")
    native_ort.load_device_libraries("CUDAExecutionProvider")

    tool = types.ModuleType("onnxruntime.tools.add_openvino_win_libs")
    tool.add_openvino_libs_to_path = lambda: calls.append("openvino")  # type: ignore[attr-defined]
    monkeypatch.setitem(sys.modules, "onnxruntime.tools.add_openvino_win_libs", tool)
    monkeypatch.setattr(native_ort.sys, "platform", "linux")
    native_ort.load_device_libraries("OpenVINOExecutionProvider")
    assert calls == [{"directory": ""}]
    monkeypatch.setattr(native_ort.sys, "platform", "win32")
    native_ort.load_device_libraries("OpenVINOExecutionProvider")
    assert calls == [{"directory": ""}, "openvino"]

    def missing() -> None:
        raise SystemExit("Error: Please set the OPENVINO_LIB_PATHS environment variable.")

    tool.add_openvino_libs_to_path = missing  # type: ignore[attr-defined]
    with pytest.raises(ValueError, match="native_provider_unavailable"):
        native_ort.load_device_libraries("OpenVINOExecutionProvider")

    # The libraries are loaded when the backend is configured, before any session exists.
    monkeypatch.setattr(native_ort, "_policy", None)
    monkeypatch.setattr(native_ort.ort, "get_available_providers", lambda: ["CUDAExecutionProvider"])
    monkeypatch.setattr(native_ort.ort, "preload_dlls", lambda **options: calls.append("configured"), raising=False)
    native_ort.configure("CUDAExecutionProvider", tmp_path / "profiles")
    assert calls[-1] == "configured"


@pytest.mark.parametrize(
    ("provider", "facts", "present"),
    [
        ("CPUExecutionProvider", {"gpus": []}, True),
        ("CUDAExecutionProvider", {"gpus": []}, False),
        ("CUDAExecutionProvider", {"gpus": [{"index": "0"}]}, True),
        ("OpenVINOExecutionProvider", {"gpus": []}, False),
        ("OpenVINOExecutionProvider", {"gpus": [], "openvinoDevices": ["CPU", "NPU"]}, False),
        ("OpenVINOExecutionProvider", {"gpus": [{"index": "0"}], "openvinoDevices": ["CPU"]}, False),
        ("OpenVINOExecutionProvider", {"gpus": [], "openvinoDevices": ["CPU", "GPU.0"]}, True),
        ("OpenVINOExecutionProvider", {"gpus": [], "openvinoDevices": ["GPU"]}, True),
        ("CoreMLExecutionProvider", {"gpus": [{"index": "0"}], "openvinoDevices": ["GPU"]}, False),
        ("MIGraphXExecutionProvider", {"gpus": [{"index": "0"}]}, False),
        ("DmlExecutionProvider", {"gpus": []}, False),
        ("DmlExecutionProvider", {"gpus": [], "directxAdapters": []}, False),
        ("DmlExecutionProvider", {"gpus": [], "directxAdapters": ["AMD Radeon RX 7800 XT"]}, True),
    ],
)
def test_an_accelerator_report_needs_a_device_the_provider_can_have_used(
    provider: str, facts: dict[str, object], present: bool
) -> None:
    from frameleaf_ml.native_qualification import accelerator_present

    assert accelerator_present(provider, facts) is present


def test_native_cuda_sessions_keep_full_float32_precision(monkeypatch: pytest.MonkeyPatch) -> None:
    from frameleaf_ml import native_ort

    session = OrtSession.__new__(OrtSession)
    session._providers = ["CUDAExecutionProvider", "CPUExecutionProvider"]
    session.model_path = Path("model.onnx")
    session.device_id = None
    monkeypatch.setattr(native_ort, "_policy", None)
    # A container keeps onnxruntime's default (TF32 on).
    assert "use_tf32" not in session._provider_options_default[0]
    monkeypatch.setattr(native_ort, "_policy", native_ort.NativeOrtPolicy("CUDAExecutionProvider", None))
    # A native process is compared with a float32 reference.
    assert session._provider_options_default[0]["use_tf32"] == "0"
    assert "use_tf32" not in session._provider_options_default[1]


def test_a_failed_qualification_says_why_on_stderr_and_in_its_report(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    import sys

    from frameleaf_ml import native_qualification

    spec = {
        "protocolVersion": 1,
        "modelKey": "fixture",
        "provider": "CUDAExecutionProvider",
        "models": [{"name": "model", "task": "clip", "type": "textual", "artifacts": {"model.onnx": "a" * 64}}],
        "entries": {"clip": {"textual": {"modelName": "model"}}},
        "preprocessingSha256": "b" * 64,
        "fixtureFile": "fixture.txt",
        "fixtureKind": "text",
        "fixtureSha256": "c" * 64,
        "expectedOutput": {"clip": "[1.0]"},
        "minMemoryBytes": 1,
        "deadlineSeconds": 30,
    }
    (tmp_path / "spec.json").write_text(json.dumps(spec))
    report = tmp_path / "report.json"
    arguments = [
        "qualify",
        "--spec",
        str(tmp_path / "spec.json"),
        "--cache-dir",
        str(tmp_path),
        "--output",
        str(report),
    ]
    monkeypatch.setattr(sys, "argv", arguments)
    for failure, code, shown in [
        (RuntimeError("CUDA failure 2: out of memory"), "native_qualification_failed", "RuntimeError: CUDA failure 2"),
        (ValueError("native_output_value_mismatch"), "native_output_value_mismatch", "native_output_value_mismatch"),
    ]:

        async def fail(*args: object, **kwargs: object) -> dict[str, object]:
            raise failure

        monkeypatch.setattr(native_qualification, "qualify", fail)
        with pytest.raises(SystemExit) as stopped:
            native_qualification.main()
        assert stopped.value.code == 1
        assert json.loads(report.read_text())["reason"] == code
        assert json.loads(report.read_text())["detail"] == f"{type(failure).__name__}: {failure}"
        error = capsys.readouterr().err
        assert shown in error and f"native qualification incompatible: {code}" in error


def test_driver_changes_invalidate_fingerprint_without_using_free_memory() -> None:
    from frameleaf_ml.native_hardware import fingerprint

    assert fingerprint({"driver": "1", "model": "hash"}) != fingerprint({"driver": "2", "model": "hash"})


def test_production_text_pipeline_qualification_binds_artifacts_fixture_and_runtime(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, synthetic_clip_cache: tuple[str, Path, dict[str, str]]
) -> None:
    import os
    import subprocess
    import sys

    from frameleaf_ml.native_qualification import preprocessing_identity
    from frameleaf_ml.staging import RECEIPT, cache_hashes

    name, cache, hashes = synthetic_clip_cache
    textual = cache / "textual"
    fixture = tmp_path / "fixture.txt"
    fixture.write_text("frameleaf fixture")
    spec = {
        "protocolVersion": 1,
        "modelKey": "synthetic-clip-fixture",
        "provider": "CPUExecutionProvider",
        "models": [{"name": name, "task": "clip", "type": "textual", "artifacts": hashes}],
        "entries": {"clip": {"textual": {"modelName": name}}},
        "preprocessingSha256": preprocessing_identity(),
        "fixtureFile": fixture.name,
        "fixtureKind": "text",
        "fixtureSha256": hashlib.sha256(fixture.read_bytes()).hexdigest(),
        "expectedOutput": {"clip": "[5.0,5.0]"},
        "minMemoryBytes": 1,
        "deadlineSeconds": 30,
    }
    spec_path = tmp_path / "spec.json"
    report = tmp_path / "report.json"

    def run(value: dict[str, object]) -> subprocess.CompletedProcess[str]:
        spec_path.write_text(json.dumps(value))
        return subprocess.run(
            [
                sys.executable,
                "-m",
                "frameleaf_ml.native_qualification",
                "--spec",
                str(spec_path),
                "--cache-dir",
                str(tmp_path / "cache"),
                "--output",
                str(report),
            ],
            env={**os.environ, "MACHINE_LEARNING_MODEL_DOWNLOADS": "false"},
            capture_output=True,
            text=True,
            timeout=40,
        )

    passed = run(spec)
    assert passed.returncode == 0, passed.stderr
    result = json.loads(report.read_text())
    assert result["state"] == "ready-cpu"
    assert result["bindingSha256"] == hashlib.sha256(spec_path.read_bytes()).hexdigest()
    assert result["execution"][0]["nodes"]["CPUExecutionProvider"] > 0
    assert cache_hashes(cache) == hashes
    from fastapi.testclient import TestClient

    from frameleaf_ml import native_ort
    from frameleaf_ml.native_binding import NativeBinding
    from frameleaf_ml.native_runtime import create_native_app

    with monkeypatch.context() as patch:
        patch.setattr(native_ort, "_policy", None)
        native_ort.configure("CPUExecutionProvider", tmp_path / "live-profiles")
        patch.setattr(settings, "cache_folder", tmp_path / "cache")
        patch.setattr(settings, "model_downloads", False)
        binding = NativeBinding.load(spec_path, report, tmp_path / "cache", "CPUExecutionProvider")
        with TestClient(create_native_app(binding)) as client:
            from frameleaf_ml import main

            assert main.model_cache.cache._cache
            assert all(model.loaded for model in main.model_cache.cache._cache.values())
            data = {"entries": json.dumps(spec["entries"]), "text": "frameleaf fixture"}
            response = client.post("/predict", data=data)
            assert response.status_code == 200, response.text
            assert json.loads(response.json()["clip"]) == [5.0, 5.0]
            assert client.post("/predict", data={**data, "entries": "{}"}).status_code == 409
            original = (textual / "model.onnx").read_bytes()
            (textual / "model.onnx").write_bytes(b"changed after qualification")
            # Production /predict serves from the preloaded session without re-hashing disk files per request.
            assert client.post("/predict", data=data).status_code == 200
            with pytest.raises(ValueError, match="native_staged_model_unavailable"):
                binding.check(spec["entries"], "text")
            (textual / "model.onnx").write_bytes(original)
    changed = {**spec, "preprocessingSha256": "0" * 64}
    assert run(changed).returncode == 1
    assert json.loads(report.read_text())["reason"] == "native_preprocessing_changed"
    assert run({**spec, "minMemoryBytes": 2**62}).returncode == 1
    assert json.loads(report.read_text())["reason"] == "native_memory_insufficient"
    corrupt = textual / "model.onnx"
    corrupt.write_bytes(b"corrupt staged bytes")
    (cache / RECEIPT).write_text(json.dumps(cache_hashes(cache)))
    assert run(spec).returncode == 1
    assert json.loads(report.read_text())["reason"] == "native_staged_hash_mismatch"


def test_external_tensor_paths_cannot_read_outside_approved_model(tmp_path: Path) -> None:
    from frameleaf_ml.native_qualification import validate_external_weights

    tensor = onnx.TensorProto(
        name="weights", data_type=TensorProto.FLOAT, dims=[2, 4], data_location=TensorProto.EXTERNAL
    )
    entry = tensor.external_data.add()
    entry.key = "location"
    entry.value = "../private.bin"
    proto = helper.make_model(helper.make_graph([], "unsafe", [], [], [tensor]), ir_version=9)
    path = tmp_path / "model.onnx"
    path.write_bytes(proto.SerializeToString())
    with pytest.raises(ValueError, match="native_artifact_path_invalid"):
        validate_external_weights(path, tmp_path, {"model.onnx": "0" * 64})


def test_qualification_watchdog_terminates_blocked_inference(tmp_path: Path) -> None:
    import subprocess
    import sys

    spec = tmp_path / "spec.json"
    spec.write_text(
        json.dumps(
            {
                "protocolVersion": 1,
                "modelKey": "blocked-fixture",
                "provider": "CPUExecutionProvider",
                "models": [
                    {"name": "fixture", "task": "clip", "type": "textual", "artifacts": {"model.onnx": "0" * 64}}
                ],
                "entries": {},
                "preprocessingSha256": "0" * 64,
                "fixtureFile": "fixture.txt",
                "fixtureKind": "text",
                "fixtureSha256": "0" * 64,
                "expectedOutput": {},
                "minMemoryBytes": 1,
                "deadlineSeconds": 1,
            }
        )
    )
    script = """
import asyncio
from frameleaf_ml import native_qualification as module
async def blocked(*args, **kwargs):
    await asyncio.Event().wait()
module.qualify = blocked
module.main()
"""
    report = tmp_path / "report.json"
    result = subprocess.run(
        [sys.executable, "-c", script, "--spec", str(spec), "--cache-dir", str(tmp_path), "--output", str(report)],
        capture_output=True,
        timeout=10,
    )
    assert result.returncode == 124
    assert not report.exists()


def test_a_refused_session_closes_its_profile_while_the_refusal_propagates(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Without a card the CUDA provider fails and ONNX Runtime retries on the processor.

    The policy refuses that session, and the refusal's traceback keeps the half-built OrtSession
    alive while qualification removes its profile folder. Windows cannot delete an open file, so the
    profile must already be closed here (WinError 32 otherwise replaced the real reason).
    """
    import psutil

    from frameleaf_ml import native_ort

    profiles = tmp_path / "profiles"
    profiles.mkdir()
    monkeypatch.setattr(native_ort, "_policy", native_ort.NativeOrtPolicy("CUDAExecutionProvider", profiles))
    model = tmp_path / "model.onnx"
    graph(model)
    with pytest.raises(RuntimeError, match="native_provider_not_loaded") as refused:
        OrtSession(model, providers=["CUDAExecutionProvider", "CPUExecutionProvider"])
    assert refused.value.__traceback__ is not None
    written = {path.resolve() for path in profiles.iterdir()}
    assert written
    assert not written & {Path(item.path).resolve() for item in psutil.Process().open_files()}
    assert native_ort.current_policy().sessions == []


def test_profiles_are_closed_before_their_folder_goes_and_a_windows_sharing_violation_is_waited_out(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    import shutil
    from unittest.mock import Mock

    from frameleaf_ml import native_ort, native_qualification

    folder = tmp_path / "qualification"
    (folder / "profiles").mkdir(parents=True)
    (folder / "profiles" / "native.json").write_text("[]")
    events: list[str] = []
    tracked = Mock()
    tracked.session.end_profiling.side_effect = lambda: events.append("closed") or ""
    policy = native_ort.NativeOrtPolicy("CUDAExecutionProvider", folder / "profiles", sessions=[tracked])
    remove = shutil.rmtree

    def rmtree(path: Path) -> None:
        events.append("remove")
        if events.count("remove") < 3:
            error = PermissionError(13, "The process cannot access the file", str(path))
            error.winerror = 32  # type: ignore[attr-defined]
            raise error
        remove(path)

    monkeypatch.setattr(native_qualification.shutil, "rmtree", rmtree)
    monkeypatch.setattr(native_qualification, "sleep", lambda seconds: None)
    native_qualification.remove_profiles(policy, folder, raise_errors=True)
    assert events == ["closed", "remove", "remove", "remove"]
    assert not folder.exists()
    assert policy.sessions == []


def test_a_profile_that_stays_open_fails_a_passed_qualification_but_never_hides_a_failed_one(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    from frameleaf_ml import native_qualification

    calls: list[Path] = []

    def in_use(path: Path) -> None:
        calls.append(path)
        error = PermissionError(13, "The process cannot access the file", str(path))
        error.winerror = 32  # type: ignore[attr-defined]
        raise error

    def denied(path: Path) -> None:
        calls.append(path)
        raise PermissionError(13, "Access is denied", str(path))

    monkeypatch.setattr(native_qualification, "sleep", lambda seconds: None)
    monkeypatch.setattr(native_qualification.shutil, "rmtree", in_use)
    with pytest.raises(PermissionError):
        native_qualification.remove_profiles(None, tmp_path, raise_errors=True)
    assert len(calls) == 5
    native_qualification.remove_profiles(None, tmp_path, raise_errors=False)
    assert "native qualification cleanup failed: PermissionError" in capsys.readouterr().err
    calls.clear()
    monkeypatch.setattr(native_qualification.shutil, "rmtree", denied)
    with pytest.raises(PermissionError):
        native_qualification.remove_profiles(None, tmp_path, raise_errors=True)
    assert len(calls) == 1


def test_decisive_files_leave_out_refs_dotfiles_and_cards_only() -> None:
    from frameleaf_ml.native_qualification import decisive_files

    files = {
        "models--frameleaf--m/refs/main": "1" * 64,
        ".gitattributes": "2" * 64,
        "README.md": "3" * 64,
        "visual/.cache/x": "4" * 64,
        "visual/model.onnx": "5" * 64,
        "config.json": "6" * 64,
        "textual/tokenizer.json": "7" * 64,
        "models--frameleaf--m/blobs/abc": "8" * 64,
    }
    assert decisive_files(files) == {
        "visual/model.onnx": "5" * 64,
        "config.json": "6" * 64,
        "textual/tokenizer.json": "7" * 64,
        "models--frameleaf--m/blobs/abc": "8" * 64,
    }


def test_preprocessing_identity_caches_unchanged_sources_and_invalidates_on_edit(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    from frameleaf_ml import native_qualification

    fake_root = tmp_path / "pkg"
    (fake_root / "models").mkdir(parents=True)
    for name in ("main.py", "schemas.py", "config.py", "producer_binding.py"):
        (fake_root / name).write_text(f"# {name}\n")
    model_file = fake_root / "models" / "sample.py"
    model_file.write_text("value = 1\n")

    monkeypatch.setattr(native_qualification, "__file__", str(fake_root / "native_qualification.py"))
    monkeypatch.setattr(native_qualification, "_preprocessing_cache", {})

    first = native_qualification.preprocessing_identity()
    with patch.object(Path, "read_bytes", side_effect=AssertionError("unexpected disk read on warm cache")):
        assert native_qualification.preprocessing_identity() == first

    model_file.write_text("value = 222\n")
    second = native_qualification.preprocessing_identity()
    assert second != first

    with patch.object(Path, "read_bytes", side_effect=AssertionError("unexpected disk read after edit cache")):
        assert native_qualification.preprocessing_identity() == second
