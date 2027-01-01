"""Bind desktop sidecar requests directly to preloaded model specs without per-request re-verification."""

import logging
from pathlib import Path
from typing import Any

import orjson

from .config import settings
from .models.base import ModelUnavailableError
from .native_hardware import snapshot
from .native_qualification import QualificationSpec, preprocessing_identity, verify_models
from .schemas import InferenceEntries, InferenceEntry

_logger = logging.getLogger(__name__)


def _read_spec_bytes(path: Path) -> bytes:
    if path.is_symlink() or not path.is_file() or path.stat().st_size > 4 * 1024 * 1024:
        raise ValueError("native_binding_path_invalid")
    with path.open("rb") as stream:
        value = stream.read(4 * 1024 * 1024 + 1)
    if len(value) > 4 * 1024 * 1024:
        raise ValueError("native_binding_path_invalid")
    return value


def _expected_qwen_states(provider: str) -> set[str]:
    if provider == "CPUExecutionProvider":
        return {"ready-cpu"}
    return {"ready-cpu", "ready-accelerator"}


_QWEN_RUNTIME_OPTION_KEYS = frozenset(
    {
        "structured",
        "external_prompt",
        "externalPrompt",
        "customPrompt",
        "custom_prompt",
        "template",
        "look",
        "never",
        "extra",
        "names",
        "peopleNames",
        "people_names",
        "length",
        "tags",
        "includeTags",
        "maxTags",
        "max_tags",
        "maxTokens",
        "max_tokens",
        "nsfw",
        "nsfwContext",
        "promptKind",
        "task",
        "keyframes",
        "timestampsMs",
        "language",
        "temperature",
    }
)


def _check_score(score: Any) -> float:
    if isinstance(score, bool) or not isinstance(score, (int, float)) or not 0.1 <= float(score) <= 1.0:
        raise ValueError("invalid_runtime_options")
    return float(score)


def _check_resolution(res: Any) -> int:
    if isinstance(res, bool) or not isinstance(res, int) or not 512 <= res <= 8192:
        raise ValueError("invalid_runtime_options")
    return res


def _check_str_list(value: Any, *, max_items: int = 32, max_len: int = 80) -> list[str]:
    if not isinstance(value, list) or len(value) > max_items:
        raise ValueError("invalid_runtime_options")
    out: list[str] = []
    for item in value:
        if not isinstance(item, str) or not 1 <= len(item) <= max_len:
            raise ValueError("invalid_runtime_options")
        out.append(item)
    return out


def _validate_qwen_options(runtime_options: dict[str, Any]) -> dict[str, Any]:
    unknown = set(runtime_options) - _QWEN_RUNTIME_OPTION_KEYS
    if unknown:
        raise ValueError("invalid_runtime_options")
    for key in ("length",):
        if key in runtime_options and runtime_options[key] not in {"short", "medium", "detailed"}:
            if not (
                isinstance(runtime_options[key], int)
                and not isinstance(runtime_options[key], bool)
                and runtime_options[key] > 0
            ):
                raise ValueError("invalid_runtime_options")
    for key in ("maxTokens", "max_tokens"):
        if key in runtime_options:
            val = runtime_options[key]
            if isinstance(val, bool) or not isinstance(val, int) or not 64 <= val <= 1536:
                raise ValueError("invalid_runtime_options")
    for key in ("maxTags", "max_tags"):
        if key in runtime_options:
            val = runtime_options[key]
            if isinstance(val, bool) or not isinstance(val, int) or not 1 <= val <= 32:
                raise ValueError("invalid_runtime_options")
    for key in ("tags", "includeTags", "structured", "nsfw"):
        if key in runtime_options and not isinstance(runtime_options[key], bool):
            raise ValueError("invalid_runtime_options")
    for key in ("names", "peopleNames", "people_names"):
        if key in runtime_options:
            _check_str_list(runtime_options[key], max_items=24)
    for key in ("look", "never"):
        if key in runtime_options:
            val = runtime_options[key]
            if isinstance(val, list):
                _check_str_list(val, max_items=32)
            elif not (isinstance(val, str) and len(val) <= 500):
                raise ValueError("invalid_runtime_options")
    for key in ("extra", "template", "customPrompt", "custom_prompt", "external_prompt", "externalPrompt"):
        if key in runtime_options:
            val = runtime_options[key]
            max_l = 65536 if key in {"external_prompt", "externalPrompt"} else 1000
            if not isinstance(val, str) or len(val) > max_l:
                raise ValueError("invalid_runtime_options")
    if "temperature" in runtime_options:
        temp = runtime_options["temperature"]
        if isinstance(temp, bool) or not isinstance(temp, (int, float)) or not 0.0 <= float(temp) <= 1.0:
            raise ValueError("invalid_runtime_options")
    if "keyframes" in runtime_options:
        kf = runtime_options["keyframes"]
        if isinstance(kf, bool) or not isinstance(kf, int) or not 1 <= kf <= 12:
            raise ValueError("invalid_runtime_options")
    if "promptKind" in runtime_options and runtime_options["promptKind"] not in {
        "photo",
        "video-moment",
        "video-moment-captions",
    }:
        raise ValueError("invalid_runtime_options")
    if "nsfwContext" in runtime_options:
        ctx = runtime_options["nsfwContext"]
        if not isinstance(ctx, dict) or not isinstance(ctx.get("isNsfw"), bool):
            raise ValueError("invalid_runtime_options")
    if "language" in runtime_options and (
        not isinstance(runtime_options["language"], str) or not 2 <= len(runtime_options["language"]) <= 16
    ):
        raise ValueError("invalid_runtime_options")
    return dict(runtime_options)


def validate_runtime_options(spec: QualificationSpec, runtime_options: dict[str, Any] | None) -> dict[str, Any]:
    if not runtime_options:
        return {}
    if not isinstance(runtime_options, dict):
        raise ValueError("invalid_runtime_options")
    tasks = set(spec.entries.keys())
    if spec.engine == "qwen-gguf" or "image-description-tagging" in tasks or "video-moment-captions" in tasks:
        return _validate_qwen_options(runtime_options)
    if "ocr" in tasks:
        allowed = {"detection", "recognition", "minScore", "maxResolution", "scoreMode", "languageVariant"}
        if set(runtime_options) - allowed:
            raise ValueError("invalid_runtime_options")
        out: dict[str, Any] = {}
        det_opts: dict[str, Any] = {}
        rec_opts: dict[str, Any] = {}
        if "detection" in runtime_options:
            det = runtime_options["detection"]
            if not isinstance(det, dict) or set(det) - {"minScore", "maxResolution", "scoreMode"}:
                raise ValueError("invalid_runtime_options")
            if "minScore" in det:
                det_opts["minScore"] = _check_score(det["minScore"])
            if "maxResolution" in det:
                det_opts["maxResolution"] = _check_resolution(det["maxResolution"])
            if "scoreMode" in det:
                if det["scoreMode"] not in {"fast", "slow"}:
                    raise ValueError("invalid_runtime_options")
                det_opts["scoreMode"] = det["scoreMode"]
        if "recognition" in runtime_options:
            rec = runtime_options["recognition"]
            if not isinstance(rec, dict) or set(rec) - {"minScore"}:
                raise ValueError("invalid_runtime_options")
            if "minScore" in rec:
                rec_opts["minScore"] = _check_score(rec["minScore"])
        if "minScore" in runtime_options:
            score = _check_score(runtime_options["minScore"])
            det_opts.setdefault("minScore", score)
            rec_opts.setdefault("minScore", score)
        if "maxResolution" in runtime_options:
            det_opts.setdefault("maxResolution", _check_resolution(runtime_options["maxResolution"]))
        if "scoreMode" in runtime_options:
            mode = runtime_options["scoreMode"]
            if mode not in {"fast", "slow"}:
                raise ValueError("invalid_runtime_options")
            det_opts.setdefault("scoreMode", mode)
        if "languageVariant" in runtime_options:
            variant = runtime_options["languageVariant"]
            if not isinstance(variant, str) or not 2 <= len(variant) <= 24:
                raise ValueError("invalid_runtime_options")
            out["languageVariant"] = variant
        if det_opts:
            out["detection"] = det_opts
        if rec_opts:
            out["recognition"] = rec_opts
        return out
    if "facial-recognition" in tasks or "face-eye-score" in tasks:
        allowed = {"detection", "recognition", "minScore", "eyeScores", "maxFaces", "computeEyeScore"}
        if set(runtime_options) - allowed:
            raise ValueError("invalid_runtime_options")
        out = {}
        det_opts = {}
        rec_opts = {}
        if "detection" in runtime_options:
            det = runtime_options["detection"]
            if not isinstance(det, dict) or set(det) - {"minScore"}:
                raise ValueError("invalid_runtime_options")
            if "minScore" in det:
                det_opts["minScore"] = _check_score(det["minScore"])
        if "recognition" in runtime_options:
            rec = runtime_options["recognition"]
            if not isinstance(rec, dict) or set(rec) - {"eyeScores"}:
                raise ValueError("invalid_runtime_options")
            if "eyeScores" in rec:
                if not isinstance(rec["eyeScores"], bool):
                    raise ValueError("invalid_runtime_options")
                rec_opts["eyeScores"] = rec["eyeScores"]
        if "minScore" in runtime_options:
            det_opts.setdefault("minScore", _check_score(runtime_options["minScore"]))
        if "eyeScores" in runtime_options:
            if not isinstance(runtime_options["eyeScores"], bool):
                raise ValueError("invalid_runtime_options")
            rec_opts.setdefault("eyeScores", runtime_options["eyeScores"])
        if "computeEyeScore" in runtime_options:
            if not isinstance(runtime_options["computeEyeScore"], bool):
                raise ValueError("invalid_runtime_options")
            rec_opts.setdefault("eyeScores", runtime_options["computeEyeScore"])
        if "maxFaces" in runtime_options:
            mf = runtime_options["maxFaces"]
            if isinstance(mf, bool) or not isinstance(mf, int) or not 1 <= mf <= 256:
                raise ValueError("invalid_runtime_options")
            out["maxFaces"] = mf
        if det_opts:
            out["detection"] = det_opts
        if rec_opts:
            out["recognition"] = rec_opts
        return out
    if "clip" in tasks:
        if set(runtime_options) - {"language"}:
            raise ValueError("invalid_runtime_options")
        if "language" in runtime_options and (
            not isinstance(runtime_options["language"], str) or len(runtime_options["language"]) > 64
        ):
            raise ValueError("invalid_runtime_options")
        return dict(runtime_options)
    if "transcribe" in tasks or "speech-transcribe" in tasks or "translate" in tasks or "speech-translate" in tasks:
        allowed_speech = {"language", "targetLanguage", "timestamps", "wordTimestamps", "diarize"}
        if set(runtime_options) - allowed_speech:
            raise ValueError("invalid_runtime_options")
        for key in ("language", "targetLanguage"):
            if key in runtime_options:
                val = runtime_options[key]
                if not isinstance(val, str) or not 2 <= len(val) <= 16:
                    raise ValueError("invalid_runtime_options")
        for key in ("timestamps", "wordTimestamps", "diarize"):
            if key in runtime_options and not isinstance(runtime_options[key], bool):
                raise ValueError("invalid_runtime_options")
        return dict(runtime_options)
    if tasks & {
        "restoration-faithful",
        "restoration-creative",
        "photo-repair",
        "colourise",
        "interpolation",
        "generative-edit",
        "semantic-mask",
        "inpaint",
    }:
        allowed_pro = {"prompt", "negativePrompt", "strength", "scale", "targetFps", "seed"}
        if set(runtime_options) - allowed_pro:
            raise ValueError("invalid_runtime_options")
        if "prompt" in runtime_options and (
            not isinstance(runtime_options["prompt"], str) or len(runtime_options["prompt"]) > 1000
        ):
            raise ValueError("invalid_runtime_options")
        if "negativePrompt" in runtime_options and (
            not isinstance(runtime_options["negativePrompt"], str) or len(runtime_options["negativePrompt"]) > 500
        ):
            raise ValueError("invalid_runtime_options")
        if "strength" in runtime_options:
            s = runtime_options["strength"]
            if isinstance(s, bool) or not isinstance(s, (int, float)) or not 0.0 <= float(s) <= 1.0:
                raise ValueError("invalid_runtime_options")
        if "scale" in runtime_options:
            sc = runtime_options["scale"]
            if isinstance(sc, bool) or not isinstance(sc, (int, float)) or not 1.0 <= float(sc) <= 8.0:
                raise ValueError("invalid_runtime_options")
        if "targetFps" in runtime_options:
            fps = runtime_options["targetFps"]
            if isinstance(fps, bool) or not isinstance(fps, (int, float)) or not 12.0 <= float(fps) <= 240.0:
                raise ValueError("invalid_runtime_options")
        if "seed" in runtime_options:
            sd = runtime_options["seed"]
            if isinstance(sd, bool) or not isinstance(sd, int) or not 0 <= sd <= 2_147_483_647:
                raise ValueError("invalid_runtime_options")
        return dict(runtime_options)
    raise ValueError("invalid_runtime_options")


def _apply_runtime_options(resolved: InferenceEntries, runtime_options: dict[str, Any]) -> InferenceEntries:
    if not runtime_options:
        return resolved

    def patch_group(group: list[InferenceEntry]) -> list[InferenceEntry]:
        updated: list[InferenceEntry] = []
        for entry in group:
            opts = dict(entry["options"])
            task = entry["task"]
            entry_type = entry["type"]
            if task == "ocr":
                if entry_type == "detection" and isinstance(runtime_options.get("detection"), dict):
                    opts.update(runtime_options["detection"])
                elif entry_type == "recognition":
                    if isinstance(runtime_options.get("recognition"), dict):
                        opts.update(runtime_options["recognition"])
                    if "languageVariant" in runtime_options:
                        opts["languageVariant"] = runtime_options["languageVariant"]
            elif task == "facial-recognition":
                if entry_type == "detection":
                    if isinstance(runtime_options.get("detection"), dict):
                        opts.update(runtime_options["detection"])
                    if "maxFaces" in runtime_options:
                        opts["maxFaces"] = runtime_options["maxFaces"]
                elif entry_type == "recognition" and isinstance(runtime_options.get("recognition"), dict):
                    opts.update(runtime_options["recognition"])
            else:
                opts.update(runtime_options)
            updated.append(
                InferenceEntry(
                    name=entry["name"],
                    task=entry["task"],
                    type=entry["type"],
                    options=opts,
                )
            )
        return updated

    without_deps, with_deps = resolved
    return patch_group(without_deps), patch_group(with_deps)


def _entries_for_spec(spec: QualificationSpec) -> InferenceEntries:
    if getattr(spec, "engine", "onnx") == "qwen-gguf":
        return [], []
    from .main import get_entries

    return get_entries(orjson.dumps(spec.entries).decode("utf-8"))


CORE_PRELOAD_WORKLOADS = frozenset({"clip", "face", "ocr"})


class NativeBinding:
    def __init__(
        self,
        spec: QualificationSpec,
        cache: Path,
        fingerprint: str = "",
        qwen_binary: str | None = None,
    ) -> None:
        self.spec = spec
        self.cache = cache
        self.fingerprint = fingerprint
        self.qwen_binary = qwen_binary
        self._canonical_entries = orjson.dumps(spec.entries, option=orjson.OPT_SORT_KEYS)
        self._resolved_entries: InferenceEntries | None = None

    def _get_entries(self) -> InferenceEntries:
        if self._resolved_entries is None:
            self._resolved_entries = _entries_for_spec(self.spec)
        return self._resolved_entries

    async def preload(self) -> None:
        from . import main

        if isinstance(self.spec, QualificationSpec):
            if self.cache.is_symlink():
                raise ValueError("native_cache_directory_invalid")
            try:
                if self.spec.engine == "qwen-gguf":
                    from .native_qwen import verify_qwen

                    verify_qwen(self.spec, self.cache)
                else:
                    verify_models(self.spec, self.cache, reuse_checks=True)
            except (ModelUnavailableError, OSError) as error:
                raise ValueError("native_staged_model_unavailable") from error

        model_key = getattr(self.spec, "model_key", "")
        workload = model_key.split(":", 1)[0] if isinstance(model_key, str) and ":" in model_key else ""
        if workload and workload not in CORE_PRELOAD_WORKLOADS:
            # Staged artifacts are verified above; heavier / optional v3 workloads load lazily
            # on first prediction request and evict via model_cache TTL instead of pinning RAM at boot.
            return

        entries = self.resolve(self.spec.entries, self.spec.fixture_kind)
        if not any(entries):
            return
        for group in entries:
            for entry in group:
                model = await main.model_cache.get(
                    entry["name"], entry["type"], entry["task"], ttl=settings.model_ttl, **entry["options"]
                )
                await main.load(model)

    @classmethod
    def load_direct(cls, spec_path: Path, cache: Path, provider: str) -> "NativeBinding":
        """Load a model binding directly from its spec with zero qualification report or re-hashing."""
        raw = _read_spec_bytes(spec_path)
        spec = QualificationSpec.model_validate(orjson.loads(raw))
        if spec.provider != provider:
            raise ValueError("native_binding_report_invalid")
        if cache.is_symlink():
            raise ValueError("native_cache_directory_invalid")
        return cls(spec, cache, "", None)

    @classmethod
    def load(cls, spec_path: Path, report_path: Path | None, cache: Path, provider: str) -> "NativeBinding":
        if report_path is None:
            return cls.load_direct(spec_path, cache, provider)
        import hashlib
        import re

        raw = _read_spec_bytes(spec_path)
        spec = QualificationSpec.model_validate(orjson.loads(raw))
        report = orjson.loads(_read_spec_bytes(report_path))
        if (
            not isinstance(report, dict)
            or report.get("engine", "onnx") != spec.engine
            or spec.provider != provider
            or report.get("provider") != provider
            or report.get("state") not in {"ready-cpu", "ready-mixed", "ready-accelerator"}
            or report.get("reason") is not None
            or report.get("bindingSha256") != hashlib.sha256(raw).hexdigest()
            or report.get("modelKey") != spec.model_key
            or not isinstance(report.get("runtimeFingerprint"), str)
            or not re.fullmatch(r"[a-f0-9]{64}", report["runtimeFingerprint"])
        ):
            raise ValueError("native_binding_report_invalid")
        binary = None
        if spec.engine == "qwen-gguf":
            from .native_qwen import BUILD

            execution = report.get("qwenExecution")
            if (
                report.get("protocolVersion") != spec.protocol_version
                or report.get("state") not in _expected_qwen_states(provider)
                or report.get("fixtureSha256") != spec.fixture_sha256
                or report.get("preprocessingSha256") != spec.preprocessing_sha256
                or not isinstance(execution, dict)
                or set(execution) != {"build", "binarySha256", "coldMilliseconds"}
                or not isinstance(execution["build"], str)
                or re.fullmatch(BUILD, execution["build"]) is None
                or not isinstance(execution["binarySha256"], str)
                or re.fullmatch(r"[a-f0-9]{64}", execution["binarySha256"]) is None
                or not isinstance(execution["coldMilliseconds"], list)
                or len(execution["coldMilliseconds"]) != 2
                or any(
                    type(value) not in {int, float} or not 0 <= value <= 600_000
                    for value in execution["coldMilliseconds"]
                )
            ):
                raise ValueError("native_binding_report_invalid")
            binary = execution["binarySha256"]
        return cls(spec, cache, report["runtimeFingerprint"], binary)

    def matches(self, entries: Any, kind: str) -> bool:
        return (
            kind == self.spec.fixture_kind
            and isinstance(entries, dict)
            and orjson.dumps(entries, option=orjson.OPT_SORT_KEYS) == self._canonical_entries
        )

    def qwen(self, entries: Any, kind: str) -> "NativeBinding | None":
        return self if getattr(self.spec, "engine", "onnx") == "qwen-gguf" and self.matches(entries, kind) else None

    def matched_binding(self, entries: Any, kind: str) -> "NativeBinding | None":
        return self if self.matches(entries, kind) else None

    def resolve(self, entries: Any, kind: str) -> InferenceEntries:
        """Fast O(1) request matching without per-request hashing, hardware snapshots, or re-verification."""
        if not self.matches(entries, kind):
            raise ValueError("native_request_binding_mismatch")
        return self._get_entries()

    def resolve_with_options(
        self, entries: Any, kind: str, runtime_options: dict[str, Any] | None = None
    ) -> InferenceEntries:
        resolved = self.resolve(entries, kind)
        validated = validate_runtime_options(self.spec, runtime_options)
        return _apply_runtime_options(resolved, validated)

    def check(self, entries: Any, kind: str) -> InferenceEntries:
        """Legacy full verification check (not called on the production `/predict` hot path)."""
        if not self.matches(entries, kind):
            raise ValueError("native_request_binding_mismatch")
        facts = snapshot()
        if self.fingerprint and facts["fingerprint"] != self.fingerprint:
            raise ValueError("native_runtime_or_driver_changed")
        if facts["availableMemoryBytes"] < self.spec.min_memory_bytes:
            raise ValueError("native_memory_insufficient")
        preprocessing = (
            preprocessing_identity("qwen-gguf") if self.spec.engine == "qwen-gguf" else preprocessing_identity()
        )
        if preprocessing != self.spec.preprocessing_sha256:
            raise ValueError("native_preprocessing_changed")
        if self.cache.is_symlink():
            raise ValueError("native_cache_directory_invalid")
        try:
            if self.spec.engine == "qwen-gguf":
                from .native_qwen import verify_qwen

                verify_qwen(self.spec, self.cache)
                return [], []
            verified_entries, models = verify_models(self.spec, self.cache)
            from .native_device import model_bindings
            from .native_ort import current_policy

            policy = current_policy()
            if policy is not None and policy.observer is not None:
                if policy.provider != self.spec.provider:
                    raise ValueError("native_device_observer_invalid")
                policy.observer.bind(model_bindings(self.spec, models))
            return verified_entries
        except (ModelUnavailableError, OSError) as error:
            raise ValueError("native_staged_model_unavailable") from error


class NativeBindingSet:
    """One owned runtime with pre-indexed model bindings for every active role."""

    def __init__(self, bindings: list[NativeBinding]) -> None:
        if not 1 <= len(bindings) <= 64:
            raise ValueError("native_binding_set_invalid")
        keys = {binding.spec.model_key for binding in bindings}
        by_request: dict[tuple[str, bytes], NativeBinding] = {}
        for binding in bindings:
            request_key = (binding.spec.fixture_kind, binding._canonical_entries)
            if request_key in by_request:
                raise ValueError("native_binding_set_invalid")
            by_request[request_key] = binding
        runtimes = {(binding.spec.provider, binding.fingerprint, binding.cache.resolve()) for binding in bindings}
        if len(keys) != len(bindings) or len(runtimes) != 1:
            raise ValueError("native_binding_set_invalid")
        self.bindings = tuple(bindings)
        self._by_request = by_request
        self.failed_bindings: dict[str, str] = {}

    async def preload(self) -> None:
        self.failed_bindings.clear()
        first_error: Exception | None = None
        succeeded = 0
        for binding in self.bindings:
            try:
                await binding.preload()
                succeeded += 1
            except Exception as error:
                if first_error is None:
                    first_error = error
                model_key = getattr(binding.spec, "model_key", "unknown")
                self.failed_bindings[model_key] = str(error)
                request_key = (binding.spec.fixture_kind, binding._canonical_entries)
                self._by_request.pop(request_key, None)
                _logger.warning("Quarantining desktop model binding %s after preload failure: %s", model_key, error)
        if succeeded == 0 and first_error is not None:
            raise first_error

    @classmethod
    def load_direct(cls, specs: list[Path], cache: Path, provider: str) -> "NativeBindingSet":
        if not 1 <= len(specs) <= 64:
            raise ValueError("native_binding_set_invalid")
        return cls([NativeBinding.load_direct(spec, cache, provider) for spec in specs])

    @classmethod
    def load(cls, specs: list[Path], reports: list[Path], cache: Path, provider: str) -> "NativeBindingSet":
        if not 1 <= len(specs) <= 64 or len(specs) != len(reports):
            raise ValueError("native_binding_set_invalid")
        return cls(
            [NativeBinding.load(spec, report, cache, provider) for spec, report in zip(specs, reports, strict=True)]
        )

    def _lookup(self, entries: Any, kind: str) -> NativeBinding | None:
        if not isinstance(entries, dict):
            return None
        return self._by_request.get((kind, orjson.dumps(entries, option=orjson.OPT_SORT_KEYS)))

    def task_binding(self, entries: Any) -> "tuple[NativeBinding, dict[str, Any]] | None":
        """The v3 binding a task names, and what the server sent beside the model's own entries.

        The kind is not compared: a task arrives as a photo or as text, and the binding says what it holds.
        """
        if not isinstance(entries, dict):
            return None
        for binding in self._by_request.values():
            own = binding.spec.entries
            if binding.spec.protocol_version == 3 and all(entries.get(key) == value for key, value in own.items()):
                return binding, {key: value for key, value in entries.items() if key not in own}
        return None

    def qwen(self, entries: Any, kind: str) -> NativeBinding | None:
        binding = self._lookup(entries, kind)
        if binding is not None and getattr(binding.spec, "engine", "onnx") == "qwen-gguf":
            return binding
        return None

    def matched_binding(self, entries: Any, kind: str) -> NativeBinding | None:
        return self._lookup(entries, kind)

    def resolve(self, entries: Any, kind: str) -> InferenceEntries:
        binding = self._lookup(entries, kind)
        if binding is None:
            raise ValueError("native_request_binding_mismatch")
        return binding._get_entries()

    def resolve_with_options(
        self, entries: Any, kind: str, runtime_options: dict[str, Any] | None = None
    ) -> InferenceEntries:
        binding = self._lookup(entries, kind)
        if binding is None:
            raise ValueError("native_request_binding_mismatch")
        return binding.resolve_with_options(entries, kind, runtime_options)

    def check(self, entries: Any, kind: str) -> InferenceEntries:
        binding = self._lookup(entries, kind)
        if binding is None:
            raise ValueError("native_request_binding_mismatch")
        return binding.check(entries, kind)
