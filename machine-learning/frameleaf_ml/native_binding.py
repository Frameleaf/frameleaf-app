"""Bind desktop sidecar requests directly to preloaded model specs without per-request re-verification."""

from pathlib import Path
from typing import Any

import orjson

from .config import settings
from .models.base import ModelUnavailableError
from .native_hardware import snapshot
from .native_qualification import QualificationSpec, preprocessing_identity, verify_models
from .schemas import InferenceEntries


def _read_spec_bytes(path: Path) -> bytes:
    if path.is_symlink() or not path.is_file() or path.stat().st_size > 4 * 1024 * 1024:
        raise ValueError("native_binding_path_invalid")
    with path.open("rb") as stream:
        value = stream.read(4 * 1024 * 1024 + 1)
    if len(value) > 4 * 1024 * 1024:
        raise ValueError("native_binding_path_invalid")
    return value


def _entries_for_spec(spec: QualificationSpec) -> InferenceEntries:
    if getattr(spec, "engine", "onnx") == "qwen-gguf":
        return [], []
    from .main import get_entries

    return get_entries(orjson.dumps(spec.entries).decode("utf-8"))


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
                    verify_models(self.spec, self.cache)
            except (ModelUnavailableError, OSError) as error:
                raise ValueError("native_staged_model_unavailable") from error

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
                or report.get("state") != "ready-cpu"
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
        binding = cls(spec, cache, report["runtimeFingerprint"], binary)
        binding.check(spec.entries, spec.fixture_kind)
        return binding

    def matches(self, entries: Any, kind: str) -> bool:
        return (
            kind == self.spec.fixture_kind
            and isinstance(entries, dict)
            and orjson.dumps(entries, option=orjson.OPT_SORT_KEYS) == self._canonical_entries
        )

    def qwen(self, entries: Any, kind: str) -> "NativeBinding | None":
        return self if self.spec.engine == "qwen-gguf" and self.matches(entries, kind) else None

    def resolve(self, entries: Any, kind: str) -> InferenceEntries:
        """Fast O(1) request matching without per-request hashing, hardware snapshots, or re-verification."""
        if not self.matches(entries, kind):
            raise ValueError("native_request_binding_mismatch")
        return self._get_entries()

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

    async def preload(self) -> None:
        for binding in self.bindings:
            await binding.preload()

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

    def qwen(self, entries: Any, kind: str) -> NativeBinding | None:
        binding = self._lookup(entries, kind)
        if binding is not None and getattr(binding.spec, "engine", "onnx") == "qwen-gguf":
            return binding
        return None

    def resolve(self, entries: Any, kind: str) -> InferenceEntries:
        binding = self._lookup(entries, kind)
        if binding is None:
            raise ValueError("native_request_binding_mismatch")
        return binding._get_entries()

    def check(self, entries: Any, kind: str) -> InferenceEntries:
        binding = self._lookup(entries, kind)
        if binding is None:
            raise ValueError("native_request_binding_mismatch")
        return binding.check(entries, kind)
