"""Run an approved fixture through production library inference in a fresh process."""

from __future__ import annotations

import argparse
import asyncio
import gc
import hashlib
import json
import os
import re
import shutil
import sys
import tempfile
import traceback
from pathlib import Path, PurePosixPath
from threading import Lock, Timer
from time import perf_counter, sleep
from typing import TYPE_CHECKING, Any, Literal

import onnx
import orjson
from pydantic import BaseModel, ConfigDict, Field, field_validator
from pydantic.alias_generators import to_camel

from frameleaf_ml.config import clean_name
from frameleaf_ml.native_hardware import snapshot
from frameleaf_ml.native_ort import NativeOrtPolicy, configure
from frameleaf_ml.qualification import compare_output, execution_evidence
from frameleaf_ml.schemas import InferenceEntries, ModelTask, ModelType, ORJSONResponse

if TYPE_CHECKING:
    from frameleaf_ml.models.base import InferenceModel
    from frameleaf_ml.native_device import DeviceObserver
    from frameleaf_ml.sessions.ort import OrtSession


def safe_relative(value: str) -> str:
    path = PurePosixPath(value)
    if (
        not value
        or path.is_absolute()
        or any(part in {"..", "."} for part in value.split("/"))
        or "\\" in value
        or ":" in value
    ):
        raise ValueError("native_artifact_path_invalid")
    return value


class Contract(BaseModel):
    model_config = ConfigDict(
        extra="forbid", frozen=True, alias_generator=to_camel, populate_by_name=True, allow_inf_nan=False
    )


_SNAPSHOT_REF = re.compile(r"^models--[^/]+/refs/")


def decisive_files(hashes: dict[str, str]) -> dict[str, str]:
    """The files that decide a model's output, by path: not snapshot refs, dotfiles or read-me files.

    A ref only names the revision a download came from, and a card or attributes file is never loaded, so the
    same model files from another host (the Frameleaf organisation on Hugging Face rather than the old mirror)
    still match a catalogue profile. Every other file, weights included, must match exactly. The server's Cloud
    identity leaves out the same files (`identityFilePaths` in server/src/utils/cloud-model-identity.ts).
    """
    return {
        name: digest
        for name, digest in hashes.items()
        if not _SNAPSHOT_REF.match(name)
        and not any(part.startswith(".") for part in name.split("/"))
        and not name.lower().endswith(".md")
    }


class StagedModel(Contract):
    name: str = Field(pattern=r"^[A-Za-z0-9_.-]{1,128}$")
    task: ModelTask
    type: ModelType
    artifacts: dict[str, str] = Field(min_length=1, max_length=4096)

    @field_validator("name")
    @classmethod
    def valid_name(cls, value: str) -> str:
        return safe_relative(value)

    @field_validator("artifacts")
    @classmethod
    def valid_artifacts(cls, value: dict[str, str]) -> dict[str, str]:
        for name, digest in value.items():
            safe_relative(name)
            if not re.fullmatch(r"[a-f0-9]{64}", digest):
                raise ValueError("native_artifact_hash_invalid")
        return value


class ModelBindingSpec(Contract):
    protocol_version: int = Field(ge=1, le=3)
    model_key: str = Field(min_length=1, max_length=256)
    models: list[StagedModel] = Field(min_length=1, max_length=64)
    entries: dict[str, Any]
    preprocessing_sha256: str = Field(pattern=r"^[a-f0-9]{64}$")


class QualificationSpec(ModelBindingSpec):
    engine: Literal["onnx", "qwen-gguf", "whisper", "ctranslate2", "torch", "pro-gpu"] = "onnx"
    provider: str
    fixture_file: str
    fixture_kind: str = Field(pattern=r"^(image|text|audio|video)$")
    fixture_sha256: str = Field(pattern=r"^[a-f0-9]{64}$")
    expected_output: dict[str, Any]
    min_memory_bytes: int = Field(ge=1, le=2**63 - 1)
    deadline_seconds: int = Field(default=120, ge=1, le=600)

    @field_validator("fixture_file")
    @classmethod
    def valid_fixture(cls, value: str) -> str:
        return safe_relative(value)


_PreprocessingSignature = tuple[tuple[str, int, int, int, int, int], ...]
_preprocessing_cache: dict[tuple[str, str], tuple[_PreprocessingSignature, str]] = {}
_preprocessing_cache_lock = Lock()


def _preprocessing_signature(root: Path, files: list[Path]) -> _PreprocessingSignature:
    entries: list[tuple[str, int, int, int, int, int]] = []
    for path in files:
        info = path.stat()
        entries.append(
            (
                path.relative_to(root).as_posix(),
                info.st_dev,
                info.st_ino,
                info.st_size,
                info.st_mtime_ns,
                info.st_ctime_ns,
            )
        )
    return tuple(entries)


def preprocessing_identity(engine: str = "onnx") -> str:
    root = Path(__file__).parent
    files = sorted((root / "models").rglob("*.py")) + [
        root / name for name in ("main.py", "schemas.py", "config.py", "producer_binding.py")
    ]
    if engine == "qwen-gguf":
        files.extend(
            root / name
            for name in ("native_qwen.py", "native_qwen_windows.py", "native_binding.py", "native_runtime.py")
        )
    cache_key = (engine, str(root))
    signature = _preprocessing_signature(root, files)
    with _preprocessing_cache_lock:
        cached = _preprocessing_cache.get(cache_key)
        if cached is not None and cached[0] == signature:
            return cached[1]
    digest = hashlib.sha256()
    for path in files:
        digest.update(path.relative_to(root).as_posix().encode() + b"\0" + path.read_bytes())
    result = digest.hexdigest()
    # Cache only if every file kept its stat metadata across the read (avoids caching a torn edit).
    if _preprocessing_signature(root, files) == signature:
        with _preprocessing_cache_lock:
            _preprocessing_cache[cache_key] = (signature, result)
    return result


def validate_external_weights(model_path: Path, root: Path, artifacts: dict[str, str]) -> None:
    proto = onnx.load(model_path, load_external_data=False)

    def visit(message: Any) -> None:
        if isinstance(message, onnx.TensorProto) and message.data_location == onnx.TensorProto.EXTERNAL:
            location = {entry.key: entry.value for entry in message.external_data}.get("location", "")
            safe_relative(location)
            path = (model_path.parent / location).resolve()
            if not path.is_relative_to(root.resolve()) or path.relative_to(root.resolve()).as_posix() not in artifacts:
                raise ValueError("native_external_weight_not_approved")
        for field, value in message.ListFields():
            if field.type == field.TYPE_MESSAGE:
                for child in value if field.is_repeated else [value]:
                    visit(child)

    visit(proto)


def accelerator_present(provider: str, facts: dict[str, Any]) -> bool:
    """Whether the runtime facts name a device the provider's nodes can have run on.

    The profile says which provider ran a node, not on what. CUDA needs a card its driver reports.
    OpenVINO also runs on the processor, so it needs one of its graphics devices. CoreML is proven
    separately, by its signed device collector.
    """
    if provider == "CPUExecutionProvider":
        return True
    if provider in {"CUDAExecutionProvider", "nv_tensorrt_rtx", "ProGpuCuda"}:
        return bool(facts.get("gpus"))
    if provider == "OpenVINOExecutionProvider":
        return any(str(device).upper().startswith("GPU") for device in facts.get("openvinoDevices", []))
    if provider == "DmlExecutionProvider":
        # A hardware DirectX 12 adapter; Windows' software renderer is excluded when the facts are taken.
        return bool(facts.get("directxAdapters"))
    if provider in {"MetalExecutionProvider", "ProGpuMps"}:
        return bool(facts.get("appleSilicon")) or (
            facts.get("system") == "Darwin" and facts.get("architecture") == "arm64"
        )
    if provider == "VulkanExecutionProvider":
        return bool(facts.get("gpus")) or bool(facts.get("directxAdapters")) or bool(facts.get("vulkanDevices"))
    if provider == "MIGraphXExecutionProvider":
        return bool(facts.get("rocmDevices"))
    return False


_validated_weights: dict[tuple[Any, ...], None] = {}
_validated_weights_lock = Lock()


def _validate_external_weights_once(model_path: Path, root: Path, artifacts: dict[str, str]) -> None:
    """`validate_external_weights`, parsing the ONNX file again only when it or an artifact changed.

    The caller has just checked every artifact's hash, so the same model file (by device, inode,
    size, modification and status-change time) with the same artifact hashes has the same answer.
    """
    info = model_path.stat()
    key = (
        str(model_path.resolve()),
        (info.st_dev, info.st_ino, info.st_size, info.st_mtime_ns, info.st_ctime_ns),
        str(root.resolve()),
        tuple(sorted(artifacts.items())),
    )
    with _validated_weights_lock:
        if key in _validated_weights:
            return
    validate_external_weights(model_path, root, artifacts)
    with _validated_weights_lock:
        if len(_validated_weights) >= 256:
            _validated_weights.clear()
        _validated_weights[key] = None


# Run by `native_restoration`, not by a model class, so the library's own list of models does not have them.
RESTORATION_TASKS = frozenset(
    {
        ModelTask.RESTORATION_FAITHFUL,
        ModelTask.RESTORATION_CREATIVE,
        ModelTask.PHOTO_REPAIR,
        ModelTask.COLOURISE,
        ModelTask.INTERPOLATION,
    }
)


def spec_entries(spec: ModelBindingSpec) -> InferenceEntries:
    """The entries a binding names: as the library reads them, or as written for a restoration model."""
    if spec.models and all(item.task in RESTORATION_TASKS for item in spec.models):
        return [
            {"name": value["modelName"], "task": ModelTask(task), "type": ModelType(kind), "options": {}}
            for task, kinds in spec.entries.items()
            for kind, value in kinds.items()
        ], []
    from frameleaf_ml.main import get_entries

    return get_entries(orjson.dumps(spec.entries).decode())


def verify_models(
    spec: ModelBindingSpec, cache_dir: Path, *, require_staged: bool = True, reuse_checks: bool = True
) -> tuple[InferenceEntries, list[InferenceModel]]:
    """The bound models, after checking their files still match the binding.

    Bound requests call this twice each, so by default a file hash or ONNX check is reused while
    the file is unchanged (see `cache_hashes`). Qualification passes `reuse_checks=False`.
    """
    from frameleaf_ml.models import from_model_type
    from frameleaf_ml.native_runtime import library_entries
    from frameleaf_ml.staging import cache_hashes, verify_staged

    entries = library_entries(orjson.dumps(spec.entries).decode()) if spec.protocol_version == 1 else spec_entries(spec)
    selected = {(entry["name"], entry["task"], entry["type"]): entry for group in entries for entry in group}
    if len(selected) != len(spec.models) or set(selected) != {
        (item.name, item.task, item.type) for item in spec.models
    }:
        raise ValueError("native_model_binding_mismatch")
    allowed_tasks = (
        {ModelTask.SEARCH, ModelTask.FACIAL_RECOGNITION, ModelTask.OCR}
        if spec.protocol_version == 1
        else {
            ModelTask.SEARCH,
            ModelTask.FACIAL_RECOGNITION,
            ModelTask.FACE_EYE_SCORE,
            ModelTask.OCR,
            ModelTask.NSFW_DETECTION,
            ModelTask.PET_RECOGNITION,
            ModelTask.ANIMAL_DETECT,
            ModelTask.ANIMAL_EMBED,
            ModelTask.INPAINT,
            ModelTask.SCAN_SPLIT,
            ModelTask.SUBJECT_MATTE,
            ModelTask.VOICE_CLEANUP,
            ModelTask.MUSIC,
            ModelTask.MUSIC_GEN,
            ModelTask.TRANSCRIBE,
            ModelTask.SPEECH_TRANSCRIBE,
            ModelTask.TRANSLATE,
            ModelTask.SPEECH_TRANSLATE,
            ModelTask.SEMANTIC_MASK,
            ModelTask.GENERATIVE_EDIT,
            ModelTask.RESTORATION_FAITHFUL,
            ModelTask.RESTORATION_CREATIVE,
            ModelTask.PHOTO_REPAIR,
            ModelTask.COLOURISE,
            ModelTask.INTERPOLATION,
        }
    )
    engine = getattr(spec, "engine", "onnx")
    models: list[InferenceModel] = []
    for item in spec.models:
        if item.task not in allowed_tasks:
            raise ValueError("native_engine_qualification_not_supported")
        if engine == "pro-gpu" or item.task in RESTORATION_TASKS:
            model_dir = (cache_dir / item.task.value / item.name).resolve()
            if not model_dir.is_relative_to(cache_dir.resolve()):
                raise ValueError("native_cache_directory_invalid")
            actual = (
                verify_staged(model_dir, reuse=reuse_checks)
                if require_staged
                else cache_hashes(model_dir, reuse=reuse_checks)
            )
            if decisive_files(actual) != decisive_files(item.artifacts):
                raise ValueError("native_staged_hash_mismatch")
            continue
        options = dict(selected[(item.name, item.task, item.type)]["options"])
        if spec.protocol_version == 3:
            # A desktop stages by workload task; several model classes are shared and name another task as theirs.
            options["cache_dir"] = cache_dir / item.task.value / item.name
        model = from_model_type(item.name, item.type, item.task, **options)
        if item.task == ModelTask.SCAN_SPLIT:
            models.append(model)
            continue
        # A model class keeps the cache-folder form of its name, which has no dots.
        if model.model_name not in (item.name, clean_name(item.name)):
            raise ValueError("native_model_name_not_canonical")
        if not model.cache_dir.resolve().is_relative_to(cache_dir.resolve()):
            raise ValueError("native_cache_directory_invalid")
        actual = (
            verify_staged(model.cache_dir, reuse=reuse_checks)
            if require_staged
            else cache_hashes(model.cache_dir, reuse=reuse_checks)
        )
        if decisive_files(actual) != decisive_files(item.artifacts):
            raise ValueError("native_staged_hash_mismatch")
        if engine == "onnx":
            if model.model_path.suffix != ".onnx":
                raise ValueError("native_engine_qualification_not_supported")
            if reuse_checks:
                _validate_external_weights_once(model.model_path, model.cache_dir, decisive_files(item.artifacts))
            else:
                validate_external_weights(model.model_path, model.cache_dir, decisive_files(item.artifacts))
        elif engine not in {"whisper", "ctranslate2", "torch"}:
            raise ValueError("native_engine_qualification_not_supported")
        models.append(model)
    return entries, models


async def qualify(
    spec: QualificationSpec,
    cache_dir: Path,
    fixture_root: Path,
    spec_sha256: str,
    *,
    observer: DeviceObserver | None = None,
) -> dict[str, Any]:
    if "frameleaf_ml.main" in sys.modules:
        raise RuntimeError("native_qualification_requires_fresh_process")
    from frameleaf_ml.config import settings
    from frameleaf_ml.native_device import confirm_coreml_execution, model_bindings
    from frameleaf_ml.staging import cache_hashes

    if cache_dir.is_symlink():
        raise ValueError("native_cache_directory_invalid")
    if preprocessing_identity(spec.engine) != spec.preprocessing_sha256:
        raise ValueError("native_preprocessing_changed")
    if observer is not None and (spec.provider != "CoreMLExecutionProvider" or observer.provider != spec.provider):
        raise ValueError("native_device_observer_invalid")
    before = snapshot(observer.facts()) if observer is not None else snapshot()
    if before["availableMemoryBytes"] < spec.min_memory_bytes:
        raise ValueError("native_memory_insufficient")
    settings.model_downloads = False
    settings.cache_folder = cache_dir.resolve()
    fixture = fixture_root / spec.fixture_file
    if (
        fixture.is_symlink()
        or not fixture.resolve().is_relative_to(fixture_root.resolve())
        or not fixture.is_file()
        or fixture.stat().st_size > 16 * 1024 * 1024
    ):
        raise ValueError("native_fixture_invalid")
    data = fixture.read_bytes()
    if hashlib.sha256(data).hexdigest() != spec.fixture_sha256:
        raise ValueError("native_fixture_changed")
    if spec.engine == "qwen-gguf":
        if observer is not None:
            raise ValueError("native_engine_qualification_not_supported")
        from frameleaf_ml.native_qwen import binary_sha256, predict_qwen, verify_qwen

        qwen_model = verify_qwen(spec, cache_dir)
        binary = binary_sha256()
        samples = []
        build = None
        for _ in range(2):
            start = perf_counter()
            output, observed_build = await predict_qwen(
                cache_dir, qwen_model, data, binary, provider=spec.provider, resident=False
            )
            samples.append((perf_counter() - start) * 1000)
            compare_output(output, spec.expected_output)
            if build is not None and observed_build != build:
                raise ValueError("native_qwen_build_changed")
            build = observed_build
            verify_qwen(spec, cache_dir)
        if binary_sha256() != binary or snapshot()["fingerprint"] != before["fingerprint"]:
            raise ValueError("native_runtime_or_driver_changed")
        qwen_state = "ready-cpu" if spec.provider == "CPUExecutionProvider" else "ready-accelerator"
        return {
            "protocolVersion": spec.protocol_version,
            "engine": "qwen-gguf",
            "modelKey": spec.model_key,
            "bindingSha256": spec_sha256,
            "preprocessingSha256": spec.preprocessing_sha256,
            "fixtureSha256": spec.fixture_sha256,
            "runtimeFingerprint": before["fingerprint"],
            "runtime": before["facts"],
            "state": qwen_state,
            "reason": None,
            "provider": spec.provider,
            "qwenExecution": {"build": build, "binarySha256": binary, "coldMilliseconds": samples},
        }
    entries, models = verify_models(spec, cache_dir, reuse_checks=False)
    session: OrtSession | None = None
    previous_temp = tempfile.tempdir
    completed = False
    # Removed by remove_profiles, which decides whether a removal failure may be raised.
    with tempfile.TemporaryDirectory(prefix="frameleaf-qualification-", ignore_cleanup_errors=True) as temporary:
        tempfile.tempdir = temporary
        try:
            policy = configure(spec.provider, Path(temporary) / "profiles", observer=observer)
            bindings = model_bindings(spec, models) if observer is not None else {}
            if observer is not None:
                observer.bind(bindings)
            from frameleaf_ml import main
            from frameleaf_ml.models.transforms import decode_pil

            payload = data.decode("utf-8") if spec.fixture_kind == "text" else decode_pil(data)
            latencies = []
            for _ in range(2):
                start = perf_counter()
                output = orjson.loads(ORJSONResponse(await main.run_inference(payload, entries)).body)
                compare_output(output, spec.expected_output)
                latencies.append((perf_counter() - start) * 1000)
            evidence = []
            executed = set()
            for session in policy.sessions:
                trace = Path(session.session.end_profiling())
                if (
                    trace.is_symlink()
                    or not trace.resolve().is_relative_to(Path(temporary).resolve())
                    or trace.stat().st_size > 32 * 1024 * 1024
                ):
                    raise ValueError("native_execution_profile_invalid")
                observed = execution_evidence(orjson.loads(trace.read_bytes()), spec.provider)
                if observed["nodes"]:
                    executed.add(session.source_model_path.resolve())
                    evidence.append(observed)
            if not evidence or not {model.model_path.resolve() for model in models}.issubset(executed):
                raise ValueError("native_model_execution_missing")
            for item, model in zip(spec.models, models):
                if decisive_files(cache_hashes(model.cache_dir)) != decisive_files(item.artifacts):
                    raise ValueError("native_staged_hash_changed_during_inference")
            after = snapshot()
            if before["fingerprint"] != after["fingerprint"]:
                raise ValueError("native_runtime_or_driver_changed")
            device_evidence = None
            if observer is not None:
                device_evidence = observer.evidence()
                evidence = confirm_coreml_execution(
                    device_evidence, set(bindings.values()), before["facts"]["deviceEvidence"], evidence
                )
            state = (
                "ready-cpu"
                if spec.provider == "CPUExecutionProvider"
                else "ready-mixed"
                if any(item["state"] == "ready-mixed" for item in evidence)
                else "ready-accelerator"
            )
            reason = None
            if any(item["state"] == "incompatible" for item in evidence):
                state, reason = "incompatible", "native_provider_execution_unproven"
            if not accelerator_present(spec.provider, before["facts"]):
                state, reason = "incompatible", "native_device_execution_evidence_required"
            if device_evidence is not None:
                state, reason = "ready-mixed", None
            completed = True
            return {
                "protocolVersion": spec.protocol_version,
                "modelKey": spec.model_key,
                "bindingSha256": spec_sha256,
                "preprocessingSha256": spec.preprocessing_sha256,
                "fixtureSha256": spec.fixture_sha256,
                "runtimeFingerprint": before["fingerprint"],
                "runtime": before["facts"],
                "state": state,
                "reason": reason,
                "provider": spec.provider,
                "execution": evidence,
                "coldMilliseconds": latencies[0],
                "warmMilliseconds": latencies[1],
                **({"deviceExecution": device_evidence} if device_evidence is not None else {}),
            }
        finally:
            tempfile.tempdir = previous_temp
            session = None
            loaded_main = sys.modules.get("frameleaf_ml.main")
            if loaded_main is not None:
                loaded_main.model_cache.cache._cache.clear()
            remove_profiles(locals().get("policy"), Path(temporary), raise_errors=completed)


def remove_profiles(policy: NativeOrtPolicy | None, folder: Path, *, raise_errors: bool) -> None:
    """Close every profile ONNX Runtime still has open, then delete the folder holding them.

    Windows refuses to delete an open file (WinError 32) where Linux and macOS unlink it. A session
    keeps its profile open until profiling ends or the session is freed, and after a failure the
    propagating error can still hold sessions, so every tracked profile is closed here first. A
    handle that closes a moment later is waited for briefly. One that stays open fails a
    qualification that had otherwise passed, and never replaces the error of one that had failed.
    """
    if policy is not None:
        for opened in policy.sessions:
            opened.session.end_profiling()
        policy.sessions.clear()
    gc.collect()
    attempts = 5
    for attempt in range(attempts):
        try:
            shutil.rmtree(folder)
            return
        except FileNotFoundError:
            return
        except OSError as error:
            if getattr(error, "winerror", None) == 32 and attempt < attempts - 1:
                sleep(0.2 * (attempt + 1))
                continue
            if raise_errors:
                raise
            print(f"native qualification cleanup failed: {type(error).__name__}: {error}", file=sys.stderr)
            return


def main(observer: DeviceObserver | None = None) -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--spec", type=Path, required=True)
    parser.add_argument("--cache-dir", type=Path, required=True)
    parser.add_argument("--output", type=Path, required=True)
    args = parser.parse_args()
    if args.spec.is_symlink() or args.spec.stat().st_size > 4 * 1024 * 1024 or args.output.is_symlink():
        parser.error("invalid_qualification_path")
    try:
        raw_spec = args.spec.read_bytes()
        spec = QualificationSpec.model_validate(orjson.loads(raw_spec))
    except ValueError:
        parser.error("native_spec_invalid")
    # The supervisor also bounds the child; this prevents a blocked native inference from hanging this CLI.
    watchdog = Timer(spec.deadline_seconds, lambda: os._exit(124))
    watchdog.daemon = True
    watchdog.start()
    try:
        try:
            report = asyncio.run(
                qualify(spec, args.cache_dir, args.spec.parent, hashlib.sha256(raw_spec).hexdigest(), observer=observer)
            )
        except Exception as error:
            # The report carries only a code; whoever started this process reads the cause here.
            print(f"native qualification failed: {type(error).__name__}: {str(error)[:2000]}", file=sys.stderr)
            traceback.print_exc(limit=12, file=sys.stderr)
            reason = (
                str(error)
                if isinstance(error, ValueError) and re.fullmatch(r"native_[a-z_]{1,100}", str(error))
                else "native_qualification_failed"
            )
            report = {
                "protocolVersion": 1,
                "modelKey": spec.model_key,
                "state": "incompatible",
                "reason": reason,
                # For whoever started this process; a refused report is never sent anywhere.
                "detail": f"{type(error).__name__}: {error}"[:500],
            }
        args.output.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
        with tempfile.NamedTemporaryFile(dir=args.output.parent, mode="w", encoding="utf-8", delete=False) as stream:
            candidate = Path(stream.name)
            json.dump(report, stream, sort_keys=True, allow_nan=False)
        candidate.replace(args.output)
        if report["state"] == "incompatible":
            print(f"native qualification incompatible: {report.get('reason')}", file=sys.stderr)
            raise SystemExit(1)
    finally:
        watchdog.cancel()


if __name__ == "__main__":
    main()
