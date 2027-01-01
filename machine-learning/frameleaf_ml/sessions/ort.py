"""ONNX Runtime session wrapper for Frameleaf ML.

Manages execution-provider prioritization, per-backend runtime caches, OpenVINO NPU static-shape
fallback, CoreML reader-writer shape specialization, MIGraphX first-shape compilation locks,
TensorRT-RTX serialization, DirectML safety, and verified in-memory native loading.
"""

from __future__ import annotations

import ctypes
import hashlib
import platform
import sys
from collections.abc import Callable, Iterator, Mapping, Sequence
from contextlib import AbstractContextManager, contextmanager, nullcontext
from pathlib import Path
from tempfile import TemporaryDirectory
from threading import Condition, Lock
from typing import Any
from uuid import uuid4

import numpy as np
import onnx
import onnxruntime as ort
from numpy.typing import NDArray
from onnxruntime.capi.onnxruntime_pybind11_state import Fail

from frameleaf_ml.config import log, settings
from frameleaf_ml.models.constants import SUPPORTED_PROVIDERS
from frameleaf_ml.native_ort import current_policy
from frameleaf_ml.schemas import ModelPrecision, SessionNode
from frameleaf_ml.sessions import runtime_cache_dir

TRT_RTX = "nv_tensorrt_rtx"
_VERIFIED_MODEL_LIMIT = 2**31 - 1
_EXTERNAL_WEIGHTS_FOLDER = "session.model_external_initializers_file_folder_path"
_MAX_PROFILED_SESSIONS = 64

type MigraphxInputSignature = tuple[tuple[str, str, tuple[int, ...]], ...]
type CoreMLInputSignature = tuple[tuple[str, tuple[int, ...]], ...]


def _init_ort_plugins() -> None:
    """Preload bundled CUDA wheels on Linux arm64 and register the TensorRT-RTX plugin when installed."""
    if sys.platform == "linux" and platform.machine() == "aarch64" and hasattr(ort, "preload_dlls"):
        if "CUDAExecutionProvider" in ort.get_available_providers():
            ort.preload_dlls(cuda=True, cudnn=True, msvc=False)

    try:
        import onnxruntime_ep_nv_tensorrt_rtx as nv_tensorrt_rtx
    except ImportError:
        return
    try:
        ort.register_execution_provider_library(nv_tensorrt_rtx.get_ep_name(), nv_tensorrt_rtx.get_library_path())
    except Fail as error:
        log.info(f"TensorRT-RTX is unavailable: {error}")


_init_ort_plugins()

# TensorRT-RTX captures CUDA graphs globally across threads, so session open and run are serialized.
_trt_rtx_lock = Lock()

_migraphx_registry_lock = Lock()
_migraphx_model_locks: dict[str, Lock] = {}
_migraphx_compiled_inputs: set[tuple[str, MigraphxInputSignature]] = set()

# Records Intel NPU placement decisions (model path -> device or fallback reason) for hardware reporting.
npu_placements: dict[str, str] = {}


def _read_model(path: Path) -> tuple[bytes, str] | None:
    """Read an ONNX file once and return `(bytes, sha256)` if it fits within the protobuf limit."""
    try:
        with path.open("rb") as stream:
            data = stream.read(_VERIFIED_MODEL_LIMIT + 1)
    except (OSError, MemoryError):
        return None
    if not 0 < len(data) <= _VERIFIED_MODEL_LIMIT:
        return None
    return data, hashlib.sha256(data).hexdigest()


def _same_model_but_for_declared_shapes(derived: bytes, source: bytes) -> bool:
    """Verify two ONNX graphs are byte-identical except for declared input/output tensor shapes."""
    try:
        lhs = onnx.load_model_from_string(derived)
        rhs = onnx.load_model_from_string(source)
        for lhs_io, rhs_io in ((lhs.graph.input, rhs.graph.input), (lhs.graph.output, rhs.graph.output)):
            if [node.name for node in lhs_io] != [node.name for node in rhs_io]:
                return False
            for left_node, right_node in zip(lhs_io, rhs_io, strict=True):
                if left_node.type.tensor_type.elem_type != right_node.type.tensor_type.elem_type:
                    return False
                left_node.type.CopyFrom(right_node.type)
        return bool(lhs == rhs)
    except Exception:
        return False


def _coreml_input_signature(input_feed: Mapping[str, NDArray[Any]]) -> CoreMLInputSignature:
    return tuple((name, tuple(value.shape)) for name, value in sorted(input_feed.items()))


def _migraphx_get_model_lock(model_key: str) -> Lock:
    with _migraphx_registry_lock:
        lock = _migraphx_model_locks.get(model_key)
        if lock is None:
            lock = Lock()
            _migraphx_model_locks[model_key] = lock
        return lock


def _migraphx_has_compiled_input(key: tuple[str, MigraphxInputSignature]) -> bool:
    with _migraphx_registry_lock:
        return key in _migraphx_compiled_inputs


def _migraphx_mark_compiled_input(key: tuple[str, MigraphxInputSignature]) -> None:
    with _migraphx_registry_lock:
        _migraphx_compiled_inputs.add(key)


def _migraphx_input_signature(input_feed: Mapping[str, NDArray[Any]]) -> MigraphxInputSignature:
    return tuple((name, str(value.dtype), tuple(value.shape)) for name, value in sorted(input_feed.items()))


class _CoreMLSessionGate:
    """Writer-preferring reader-writer gate coordinating concurrent CoreML runs and shape specialization."""

    def __init__(self) -> None:
        self._cond = Condition()
        self._readers = 0
        self._writer = False
        self._waiting_writers = 0

    @contextmanager
    def exclusive(self) -> Iterator[None]:
        with self._cond:
            self._waiting_writers += 1
            try:
                while self._writer or self._readers > 0:
                    self._cond.wait()
                self._writer = True
            finally:
                self._waiting_writers -= 1
                if self._waiting_writers == 0:
                    self._cond.notify_all()
        try:
            yield
        finally:
            with self._cond:
                self._writer = False
                self._cond.notify_all()

    @contextmanager
    def shared_for_shape(self, matches: Callable[[], bool], specialize: Callable[[], None]) -> Iterator[None]:
        with self._cond:
            while True:
                if not self._writer and matches():
                    if self._waiting_writers == 0:
                        self._readers += 1
                        break
                    self._cond.wait()
                    continue
                if not self._writer and self._readers == 0:
                    self._writer = True
                    try:
                        # Compile outside the monitor lock so waiting threads sleep instead of spinning.
                        self._cond.release()
                        try:
                            if not matches():
                                specialize()
                        finally:
                            self._cond.acquire()
                    except BaseException:
                        self._writer = False
                        self._cond.notify_all()
                        raise
                    self._writer = False
                    self._readers += 1
                    self._cond.notify_all()
                    break
                self._waiting_writers += 1
                try:
                    while self._writer or (self._readers > 0 and not matches()):
                        self._cond.wait()
                finally:
                    self._waiting_writers -= 1
                    if self._waiting_writers == 0:
                        self._cond.notify_all()
        try:
            yield
        finally:
            with self._cond:
                self._readers -= 1
                if self._readers == 0:
                    self._cond.notify_all()


def _get_openvino_device_type(device_ids: list[str], configured_device_id: str, preferred: str = "AUTO") -> str:
    """Resolve the OpenVINO execution target honoring NPU preference, GPU index, and CPU fallback."""
    choice = preferred.strip().upper() or "AUTO"
    npu = next((dev for dev in device_ids if dev.upper().startswith("NPU")), None)
    if choice in ("AUTO", "NPU") and npu is not None:
        log.debug(f"OpenVINO: Using NPU device {npu}")
        return npu
    if choice == "NPU":
        log.info(f"OpenVINO: No NPU found among {device_ids}; using a GPU or the processor")
    if choice == "CPU":
        log.debug("OpenVINO: Using CPU device")
        return "CPU"

    requested = configured_device_id.strip() or "AUTO"
    requested_upper = requested.upper()
    if requested_upper == "CPU":
        log.debug("OpenVINO: Using CPU device")
        return "CPU"

    gpu_devices = [dev for dev in device_ids if dev.upper().startswith("GPU")]
    if not gpu_devices:
        log.debug("OpenVINO: No GPU found, using CPU")
        return "CPU"

    if requested_upper == "AUTO":
        selected = gpu_devices[0]
        log.debug(f"OpenVINO: AUTO selected {selected}")
        return selected

    requested_gpu = requested if requested_upper.startswith("GPU") else f"GPU.{requested}"
    if requested_gpu in gpu_devices:
        log.debug(f"OpenVINO: Using GPU device {requested_gpu}")
        return requested_gpu
    if requested_gpu == "GPU.0" and "GPU" in gpu_devices:
        log.debug("OpenVINO: Using GPU device GPU")
        return "GPU"

    fallback = gpu_devices[0]
    log.warning(
        f"OpenVINO: Requested GPU device {requested_gpu} was not found. "
        f"Available OpenVINO devices: {device_ids}. Using {fallback}"
    )
    return fallback


def _npu_reshape(model_path: Path, spatial: int | None) -> str | None:
    """Build OpenVINO `reshape_input` with batch=1 and fixed spatial dims for NPU compilation."""
    try:
        graph = onnx.load(model_path.as_posix(), load_external_data=False).graph
    except Exception:
        return None
    initializers = {init.name for init in graph.initializer}
    specs: list[str] = []
    for node in graph.input:
        if node.name in initializers:
            continue
        dims = node.type.tensor_type.shape.dim
        fixed: list[int] = []
        for idx, dim in enumerate(dims):
            if dim.HasField("dim_value") and dim.dim_value > 0:
                fixed.append(dim.dim_value)
            elif idx == 0:
                fixed.append(1)
            elif spatial and len(dims) == 4 and idx >= 2:
                fixed.append(spatial)
            else:
                return None
        specs.append(f"{node.name}[{','.join(map(str, fixed))}]")
    return ",".join(specs) or None


class OrtSession:
    """Frameleaf ONNX Runtime inference session wrapper."""

    session: ort.InferenceSession
    static_hw: int | None = None
    _npu_static_batch = False
    _exclude_npu = False
    _coreml_any_size = False

    def __init__(
        self,
        model_path: Path | str,
        providers: list[str] | None = None,
        provider_options: list[dict[str, Any]] | None = None,
        sess_options: ort.SessionOptions | None = None,
        device_id: str | None = None,
        threads: int = 2,
        static_hw: int | None = None,
    ) -> None:
        self.model_path = Path(model_path)
        self.static_hw = static_hw
        self.model_sha256: str | None = None
        self._source_model_path = self.model_path
        self.threads = threads
        self.device_id = device_id

        native = current_policy()
        self._coreml_gate = (
            _CoreMLSessionGate()
            if native is not None
            and native.provider == "CoreMLExecutionProvider"
            and sess_options is None
            and provider_options is None
            else None
        )
        self._coreml_input_shapes: list[tuple[str, tuple[int | str | None, ...]]] | None = None
        self._coreml_shape: CoreMLInputSignature | None = None
        self._coreml_cache: TemporaryDirectory[str] | None = None

        if native is not None:
            enforced = [native.provider] + (
                [] if native.provider == "CPUExecutionProvider" else ["CPUExecutionProvider"]
            )
            if providers is not None and providers != enforced:
                raise ValueError("native_provider_override_forbidden")
            providers = enforced

        self.providers = providers if providers is not None else self._providers_default
        self._run_lock: AbstractContextManager[Any] = self._select_run_lock()
        self.disabled_optimizers = _disabled_optimizers_default(self.providers)
        log.debug(f"Setting disabled_optimizers to {self.disabled_optimizers}")
        self.provider_options = provider_options if provider_options is not None else self._provider_options_default

        def _with_profile(options: ort.SessionOptions) -> ort.SessionOptions:
            if native is not None and native.profile_dir is not None:
                options.enable_profiling = True
                options.profile_file_prefix = str(native.profile_dir / f"native-{uuid4().hex}")
            return options

        fresh_factory = None if sess_options is not None else lambda: _with_profile(self._sess_options_default)
        self.sess_options = _with_profile(sess_options if sess_options is not None else self._sess_options_default)

        with self._run_lock:
            try:
                self.session = self._open(self.sess_options, self.provider_options, fresh_factory)
            except Exception as error:
                if self._coreml_gate is not None and native is not None and self._serving(native):
                    self._use_processor(error)
                elif not self._npu_static_batch:
                    raise
                else:
                    self._open_without_npu(error, fresh_factory)

        if native is not None:
            self.session.disable_fallback()
            if self.providers[0] not in self.session.get_providers():
                self._release_refused()
                raise RuntimeError("native_provider_not_loaded")
            if native.profile_dir is not None:
                if len(native.sessions) >= _MAX_PROFILED_SESSIONS:
                    self._release_refused()
                    raise RuntimeError("native_session_limit")
                native.sessions.append(self)

        # Unconstrained 4D spatial inputs (e.g. OCR) run directly on CoreML without per-photo recompilation.
        self._coreml_any_size = "CoreMLExecutionProvider" not in self.providers or (
            self._coreml_gate is not None
            and native is not None
            and native.observer is None
            and native.profile_dir is None
            and static_hw is None
            and any(
                len(node.shape) == 4 and any(not isinstance(dim, int) for dim in node.shape[1:])
                for node in self.get_inputs()
            )
        )

    @staticmethod
    def _serving(native: Any) -> bool:
        """Answering tasks, not proving what a device ran: a qualification must still fail on its own provider."""
        return native.observer is None and native.profile_dir is None

    def _use_processor(self, error: Exception) -> None:
        """CoreML accepts parts of some models (Remove's fill, compressed speech) and then cannot compile them.

        The processor runs the same model, so the task is answered, only slower.
        """
        log.warning(f"CoreML cannot compile {self.model_path.name}; using the processor: {error}")
        settings_before = ("providers", "disabled_optimizers", "provider_options", "sess_options", "model_sha256")
        before = {name: getattr(self, name) for name in settings_before if hasattr(self, name)}
        try:
            self.providers = ["CPUExecutionProvider"]
            self.disabled_optimizers = _disabled_optimizers_default(self.providers)
            self.provider_options = self._provider_options_default
            self.sess_options = self._sess_options_default
            session = self._open(self.sess_options, self.provider_options, lambda: self._sess_options_default)
            session.disable_fallback()
        except BaseException:
            # Still on CoreML, so the next task tries again instead of using a session for another shape.
            for name, value in before.items():
                setattr(self, name, value)
            raise
        self.session = session
        self._coreml_any_size = True

    def _open_without_npu(self, error: Exception, fresh: Callable[[], ort.SessionOptions] | None) -> None:
        reason = f"failed to compile for the NPU: {error}"
        log.warning(f"OpenVINO: {self.model_path} {reason}; using a GPU or the processor")
        npu_placements[self.model_path.as_posix()] = reason
        self._npu_static_batch = False
        self._exclude_npu = True
        self.provider_options = self._provider_options_default
        self.session = self._open(self.sess_options, self.provider_options, fresh)

    def _select_run_lock(self) -> AbstractContextManager[Any]:
        if TRT_RTX in self.providers:
            return _trt_rtx_lock
        if "DmlExecutionProvider" in self.providers:
            return Lock()
        return nullcontext()

    def _release_refused(self) -> None:
        self.session.end_profiling()
        del self.session

    def _open(
        self,
        options: ort.SessionOptions,
        provider_options: list[dict[str, Any]],
        fresh: Callable[[], ort.SessionOptions] | None,
    ) -> ort.InferenceSession:
        """Open an ORT session, loading from verified in-memory bytes when a native observer is active."""
        native = current_policy()
        self.model_sha256 = None
        loaded = _read_model(self.model_path) if native is not None and native.observer is not None and fresh else None
        if loaded is not None and fresh is not None:
            data, digest = loaded
            with TemporaryDirectory(prefix="frameleaf-no-external-weights-") as empty_dir:
                guarded = fresh()
                guarded.add_session_config_entry(_EXTERNAL_WEIGHTS_FOLDER, empty_dir)
                try:
                    session = ort.InferenceSession(
                        data,
                        providers=self.providers,
                        provider_options=provider_options,
                        sess_options=guarded,
                        disabled_optimizers=self.disabled_optimizers,
                    )
                except Exception:
                    log.info("Model is not loadable from memory; loading its file, to be hashed around every run")
                else:
                    session._model_bytes = None
                    self.model_sha256 = digest
                    self.sess_options = guarded
                    return session
                finally:
                    del data

        return ort.InferenceSession(
            self.model_path.as_posix(),
            providers=self.providers,
            provider_options=provider_options,
            sess_options=options,
            disabled_optimizers=self.disabled_optimizers,
        )

    @property
    def source_model_path(self) -> Path:
        return self._source_model_path

    @source_model_path.setter
    def source_model_path(self, path: Path) -> None:
        self._source_model_path = Path(path)
        if self.model_sha256 is None or self._source_model_path == self.model_path:
            return
        loaded_digest, self.model_sha256 = self.model_sha256, None
        derived = _read_model(self.model_path)
        source = _read_model(self._source_model_path)
        if (
            derived is not None
            and source is not None
            and derived[1] == loaded_digest
            and _same_model_but_for_declared_shapes(derived[0], source[0])
        ):
            self.model_sha256 = source[1]

    def get_inputs(self) -> Sequence[SessionNode]:
        inputs: Sequence[SessionNode] = self.session.get_inputs()
        return inputs

    def get_outputs(self) -> Sequence[SessionNode]:
        outputs: Sequence[SessionNode] = self.session.get_outputs()
        return outputs

    def get_metadata(self) -> dict[str, str]:
        metadata: dict[str, str] = self.session.get_modelmeta().custom_metadata_map
        return metadata

    def run(
        self,
        output_names: list[str] | None,
        input_feed: (dict[str, NDArray[np.float32]] | dict[str, NDArray[np.int32]] | dict[str, NDArray[np.uint8]]),
        run_options: Any = None,
    ) -> list[NDArray[np.float32]]:
        if self._npu_static_batch:
            batch = max((len(val) for val in input_feed.values() if np.ndim(val)), default=1)
            if batch > 1:
                slices: list[Any] = [{name: val[i : i + 1] for name, val in input_feed.items()} for i in range(batch)]
                parts = [self.run(output_names, item, run_options) for item in slices]
                return [np.concatenate([part[col] for part in parts], axis=0) for col in range(len(parts[0]))]

        native = current_policy()
        observer = native.observer if native is not None else None

        if self._coreml_gate is not None and not self._coreml_any_size:
            return self._run_coreml_specialized(output_names, input_feed, run_options, observer)

        observe_ctx = (
            observer.observe(self.source_model_path, self.model_sha256) if observer is not None else nullcontext()
        )
        with observe_ctx:
            if "MIGraphXExecutionProvider" in self.providers:
                return self._run_migraphx(output_names, input_feed, run_options)
            with self._run_lock:
                outputs: list[NDArray[np.float32]] = self.session.run(output_names, input_feed, run_options)
            return outputs

    def _run_coreml_specialized(
        self,
        output_names: list[str] | None,
        input_feed: Mapping[str, NDArray[Any]],
        run_options: Any,
        observer: Any,
    ) -> list[NDArray[np.float32]]:
        assert self._coreml_gate is not None
        if observer is not None:
            with self._coreml_gate.exclusive():
                self._specialize_coreml(input_feed)
                with observer.observe(self.source_model_path, self.model_sha256):
                    outputs: list[NDArray[np.float32]] = self.session.run(output_names, input_feed, run_options)
                    return outputs

        signature = _coreml_input_signature(input_feed)
        with self._coreml_gate.shared_for_shape(
            lambda: self._coreml_shape == signature,
            lambda: self._specialize_coreml(input_feed),
        ):
            outputs = self.session.run(output_names, input_feed, run_options)
            return outputs

    def _run_migraphx(
        self,
        output_names: list[str] | None,
        input_feed: Mapping[str, NDArray[Any]],
        run_options: Any,
    ) -> list[NDArray[np.float32]]:
        model_key = self.model_path.resolve().as_posix()
        input_key = (model_key, _migraphx_input_signature(input_feed))
        if not _migraphx_has_compiled_input(input_key):
            with _migraphx_get_model_lock(model_key):
                if not _migraphx_has_compiled_input(input_key):
                    outputs: list[NDArray[np.float32]] = self.session.run(output_names, input_feed, run_options)
                    _migraphx_mark_compiled_input(input_key)
                    return outputs
        outputs = self.session.run(output_names, input_feed, run_options)
        return outputs

    def _specialize_coreml(self, input_feed: Mapping[str, NDArray[Any]]) -> None:
        signature = _coreml_input_signature(input_feed)
        if signature == self._coreml_shape:
            return
        if "CoreMLExecutionProvider" not in self.providers:  # another task moved this model to the processor
            self._coreml_shape = signature
            return
        native = current_policy()
        if native is None:
            raise RuntimeError("native_backend_requires_fresh_process")
        if self._coreml_shape is not None and native.profile_dir is not None:
            raise ValueError("native_profile_input_shape_changed")
        if self._coreml_input_shapes is None:
            self._coreml_input_shapes = [(node.name, tuple(node.shape)) for node in self.get_inputs()]

        overrides: dict[str, int] = {}
        for name, declared in self._coreml_input_shapes:
            actual = input_feed[name].shape
            if len(actual) != len(declared):
                raise ValueError("native_input_shape_conflict")
            for dim_spec, size in zip(declared, actual, strict=True):
                if isinstance(dim_spec, str) and dim_spec:
                    if size <= 0 or (dim_spec in overrides and overrides[dim_spec] != size):
                        raise ValueError("native_input_shape_conflict")
                    overrides[dim_spec] = int(size)

        if not overrides:
            self._coreml_shape = signature
            return

        def _specialized_options() -> ort.SessionOptions:
            opts = self._sess_options_default
            for dim_name, dim_size in overrides.items():
                opts.add_free_dimension_override_by_name(dim_name, dim_size)
            if native.profile_dir is not None:
                opts.enable_profiling = True
                opts.profile_file_prefix = str(native.profile_dir / f"native-{uuid4().hex}")
            return opts

        cache_root = runtime_cache_dir(self.model_path) / "coreml"
        cache_root.mkdir(parents=True, exist_ok=True)
        temp_cache = TemporaryDirectory(prefix="shape-", dir=cache_root)
        specialized_providers = [dict(opts) for opts in self.provider_options]
        for provider, opts in zip(self.providers, specialized_providers, strict=True):
            if provider == "CoreMLExecutionProvider":
                opts["ModelCacheDirectory"] = temp_cache.name

        snapshot = (self.session, self.sess_options, self.model_sha256)
        try:
            new_opts = _specialized_options()
            self.sess_options = new_opts
            replacement = self._open(new_opts, specialized_providers, _specialized_options)
            replacement.disable_fallback()
            if "CoreMLExecutionProvider" not in replacement.get_providers():
                raise RuntimeError("native_provider_not_loaded")
            if native.profile_dir is not None:
                self.session.end_profiling()
        except BaseException as error:
            self.session, self.sess_options, self.model_sha256 = snapshot
            temp_cache.cleanup()
            if not isinstance(error, Exception) or not self._serving(native):
                raise
            self._use_processor(error)
            self._coreml_shape = signature
            return

        old_cache = self._coreml_cache
        self.session = replacement
        self._coreml_cache = temp_cache
        self._coreml_shape = signature
        self.source_model_path = self._source_model_path
        if old_cache is not None:
            old_cache.cleanup()

    @property
    def providers(self) -> list[str]:
        return self._providers

    @providers.setter
    def providers(self, providers: list[str]) -> None:
        log.info(f"Setting execution providers to {providers}, in descending order of preference")
        self._providers = providers

    @property
    def _providers_default(self) -> list[str]:
        available = set(ort.get_available_providers())
        log.debug(f"Available ORT providers: {available}")
        selected = [provider for provider in SUPPORTED_PROVIDERS if provider in available]
        if TRT_RTX in selected and "CUDAExecutionProvider" in selected:
            selected.remove("CUDAExecutionProvider")
        return selected

    @property
    def provider_options(self) -> list[dict[str, Any]]:
        return self._provider_options

    @provider_options.setter
    def provider_options(self, provider_options: list[dict[str, Any]]) -> None:
        log.debug(f"Setting execution provider options to {provider_options}")
        self._provider_options = provider_options

    def _build_openvino_options(self) -> dict[str, Any]:
        device_ids: list[str] = ort.capi._pybind_state.get_available_openvino_device_ids()
        if self._exclude_npu:
            device_ids = [dev for dev in device_ids if not dev.upper().startswith("NPU")]
        configured = self.device_id or settings.device_id
        device_type = _get_openvino_device_type(device_ids, configured, settings.openvino_device)
        reshape: str | None = None
        if device_type.upper().startswith("NPU"):
            reshape = _npu_reshape(self.model_path, self.static_hw)
            if reshape is None:
                non_npu = [dev for dev in device_ids if not dev.upper().startswith("NPU")]
                device_type = _get_openvino_device_type(non_npu, configured)
                reason = "has input shapes an NPU can't fix"
                log.info(f"OpenVINO: {self.model_path} {reason}; using {device_type}")
                npu_placements[self.model_path.as_posix()] = reason

        options: dict[str, Any] = {
            "device_type": device_type,
            "precision": settings.openvino_precision.value,
            "cache_dir": (runtime_cache_dir(self.model_path) / "openvino").as_posix(),
        }
        if reshape is not None:
            options["reshape_input"] = reshape
            self._npu_static_batch = True
            npu_placements[self.model_path.as_posix()] = device_type
        return options

    @property
    def _provider_options_default(self) -> list[dict[str, Any]]:
        policy = current_policy()
        is_native = policy is not None
        qualifying_coreml = policy is not None and (
            getattr(policy, "observer", None) is not None or getattr(policy, "profile_dir", None) is not None
        )
        all_options: list[dict[str, Any]] = []
        for provider in self.providers:
            match provider:
                case "CPUExecutionProvider":
                    opts: dict[str, Any] = {"arena_extend_strategy": "kSameAsRequested"}
                case "CUDAExecutionProvider":
                    opts = {"arena_extend_strategy": "kSameAsRequested", "device_id": settings.device_id}
                    if is_native:
                        opts["use_tf32"] = "0"
                case "nv_tensorrt_rtx":
                    cache_dir = runtime_cache_dir(self.model_path) / "trt-rtx"
                    cache_dir.mkdir(parents=True, exist_ok=True)
                    opts = {"device_id": settings.device_id, "nv_runtime_cache_path": cache_dir.as_posix()}
                case "MIGraphXExecutionProvider":
                    cache_dir = runtime_cache_dir(self.model_path) / "migraphx"
                    cache_dir.mkdir(parents=True, exist_ok=True)
                    opts = {
                        "device_id": settings.device_id,
                        "migraphx_model_cache_dir": cache_dir.as_posix(),
                        "migraphx_fp16_enable": "1" if settings.rocm_precision == ModelPrecision.FP16 else "0",
                    }
                case "OpenVINOExecutionProvider":
                    opts = self._build_openvino_options()
                case "DmlExecutionProvider":
                    opts = {"device_id": settings.device_id}
                case "CoreMLExecutionProvider":
                    opts = {
                        "ModelFormat": "MLProgram",
                        "MLComputeUnits": "CPUAndGPU" if qualifying_coreml else "ALL",
                        "SpecializationStrategy": "Default" if qualifying_coreml else "FastPrediction",
                        "AllowLowPrecisionAccumulationOnGPU": "0" if qualifying_coreml else "1",
                        "ModelCacheDirectory": (runtime_cache_dir(self.model_path) / "coreml").as_posix(),
                    }
                case _:
                    opts = {}
            all_options.append(opts)
        return all_options

    @property
    def sess_options(self) -> ort.SessionOptions:
        return self._sess_options

    @sess_options.setter
    def sess_options(self, sess_options: ort.SessionOptions) -> None:
        log.debug(f"Setting execution_mode to {sess_options.execution_mode.name}")
        log.debug(f"Setting inter_op_num_threads to {sess_options.inter_op_num_threads}")
        log.debug(f"Setting intra_op_num_threads to {sess_options.intra_op_num_threads}")
        self._sess_options = sess_options

    @property
    def _sess_options_default(self) -> ort.SessionOptions:
        opts = ort.SessionOptions()
        opts.add_session_config_entry("session.set_denormal_as_zero", "1")
        opts.enable_cpu_mem_arena = settings.model_arena

        cpu_only = self.providers == ["CPUExecutionProvider"]
        if settings.model_inter_op_threads > 0:
            opts.inter_op_num_threads = settings.model_inter_op_threads
        elif settings.model_inter_op_threads == 0 and cpu_only:
            opts.inter_op_num_threads = 1

        if settings.model_intra_op_threads > 0:
            opts.intra_op_num_threads = settings.model_intra_op_threads
        elif settings.model_intra_op_threads == 0 and cpu_only:
            req = settings.request_threads
            cap = max(1, req) if type(req) is int and req > 0 else self.threads
            opts.intra_op_num_threads = max(1, min(self.threads, cap))

        if opts.inter_op_num_threads > 1:
            opts.execution_mode = ort.ExecutionMode.ORT_PARALLEL

        if "DmlExecutionProvider" in self.providers:
            opts.enable_mem_pattern = False
            opts.execution_mode = ort.ExecutionMode.ORT_SEQUENTIAL

        return opts


def _disabled_optimizers_default(providers: list[str]) -> list[str]:
    disabled: list[str] = []
    if platform.machine() in ("arm64", "aarch64"):
        disabled.append("ConvAddActivationFusion")
    if "CoreMLExecutionProvider" in providers or "CUDAExecutionProvider" in providers:
        disabled.append("MatMulAddFusion")
    return disabled


def flush_denormals() -> None:
    """Enable FTZ/DAZ in MXCSR on Linux x86_64 so host threads avoid subnormal slowdowns."""
    if sys.platform != "linux" or platform.machine() != "x86_64":
        return
    libm = ctypes.CDLL("libm.so.6")
    fenv = (ctypes.c_uint32 * 8)()
    libm.fegetenv(fenv)
    fenv[7] |= 0x8040
    libm.fesetenv(fenv)
