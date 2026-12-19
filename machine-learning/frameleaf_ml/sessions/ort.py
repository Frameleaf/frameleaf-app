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

from frameleaf_ml.models.constants import SUPPORTED_PROVIDERS
from frameleaf_ml.native_ort import current_policy
from frameleaf_ml.schemas import ModelPrecision, SessionNode

# FL-997: arm64 CUDA images ship PyPI's CUDA 13 onnxruntime-gpu with CUDA and cuDNN as wheels; load
# those before any CUDA session so the image's CUDA 12 system libraries are not picked instead.
if sys.platform == "linux" and platform.machine() == "aarch64" and hasattr(ort, "preload_dlls"):
    if "CUDAExecutionProvider" in ort.get_available_providers():
        ort.preload_dlls(cuda=True, cudnn=True, msvc=False)
from frameleaf_ml.sessions import runtime_cache_dir

from ..config import log, settings

# TensorRT-RTX comes as a plugin provider (onnxruntime-ep-nv-tensorrt-rtx-cu12, the cuda extra): registered here,
# it is listed and taken by the name it gives itself rather than by an ...ExecutionProvider name
TRT_RTX = "nv_tensorrt_rtx"
try:
    import onnxruntime_ep_nv_tensorrt_rtx as nv_tensorrt_rtx
except ImportError:
    pass
else:
    try:
        ort.register_execution_provider_library(nv_tensorrt_rtx.get_ep_name(), nv_tensorrt_rtx.get_library_path())
    except Fail as e:
        log.info(f"TensorRT-RTX is unavailable: {e}")

# TensorRT-RTX records CUDA graphs in global capture mode, which fails any other thread's synchronizing call, and as its
# context memory can move between runs, any run may record: so its sessions open and run one at a time
_trt_rtx_lock = Lock()

# A protobuf model is at most this large; a larger one keeps its weights in other files.
_VERIFIED_MODEL_LIMIT = 2**31 - 1
_EXTERNAL_WEIGHTS_FOLDER = "session.model_external_initializers_file_folder_path"


def _read_model(path: Path) -> tuple[bytes, str] | None:
    """The model's bytes and their SHA-256, read once; None when it cannot be held in memory."""
    try:
        with path.open("rb") as stream:
            data = stream.read(_VERIFIED_MODEL_LIMIT + 1)
    except (OSError, MemoryError):
        return None
    if not 0 < len(data) <= _VERIFIED_MODEL_LIMIT:
        return None
    return data, hashlib.sha256(data).hexdigest()


def _same_model_but_for_declared_shapes(derived: bytes, source: bytes) -> bool:
    """Whether two models have the same nodes and weights, differing at most in the shapes they
    declare for their inputs and outputs (a batch axis made symbolic)."""
    try:
        left, right = onnx.load_model_from_string(derived), onnx.load_model_from_string(source)
        for mine, theirs in ((left.graph.input, right.graph.input), (left.graph.output, right.graph.output)):
            if [item.name for item in mine] != [item.name for item in theirs]:
                return False
            for item, original in zip(mine, theirs, strict=True):
                if item.type.tensor_type.elem_type != original.type.tensor_type.elem_type:
                    return False
                item.type.CopyFrom(original.type)
        return bool(left == right)
    except Exception:
        return False


MigraphxInputSignature = tuple[tuple[str, str, tuple[int, ...]], ...]

_migraphx_registry_lock = Lock()
_migraphx_model_locks: dict[str, Lock] = {}
_migraphx_compiled_inputs: set[tuple[str, MigraphxInputSignature]] = set()


def _coreml_input_signature(input_feed: Mapping[str, NDArray[Any]]) -> tuple[tuple[str, tuple[int, ...]], ...]:
    return tuple((name, tuple(value.shape)) for name, value in sorted(input_feed.items()))


class _CoreMLSessionGate:
    """Reader-writer gate for native CoreML sessions.

    Production inference (`observer is None`) acquires shared reader access so concurrent requests
    for the already-specialized input shape execute `session.run()` in parallel. Shape changes and
    observed qualification runs acquire exclusive writer access so `self.session` and its compiled
    cache directory are never replaced underneath an in-flight call.
    """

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
                        # Release the condition lock while compiling/specializing so waiters don't spin.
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


def _migraphx_input_signature(input_feed: dict[str, NDArray[Any]]) -> MigraphxInputSignature:
    return tuple((name, str(value.dtype), tuple(value.shape)) for name, value in sorted(input_feed.items()))


# FL-984: the models compiled for an Intel NPU, and why the others did not run there (shown in the hardware report).
npu_placements: dict[str, str] = {}


def _get_openvino_device_type(device_ids: list[str], configured_device_id: str, preferred: str = "AUTO") -> str:
    """The OpenVINO device for a session.

    `preferred` (`MACHINE_LEARNING_OPENVINO_DEVICE`) is AUTO, NPU, GPU or CPU. AUTO and NPU use an Intel NPU when
    OpenVINO reports one; without one, or with GPU, the GPU choice below applies as before.
    """
    choice = preferred.strip().upper() or "AUTO"
    npu = next((device_id for device_id in device_ids if device_id.upper().startswith("NPU")), None)
    if choice in ("AUTO", "NPU") and npu is not None:
        log.debug(f"OpenVINO: Using NPU device {npu}")
        return npu
    if choice == "NPU":
        log.info(f"OpenVINO: No NPU found among {device_ids}; using a GPU or the processor")
    if choice == "CPU":
        log.debug("OpenVINO: Using CPU device")
        return "CPU"

    gpu_devices = [device_id for device_id in device_ids if device_id.upper().startswith("GPU")]
    requested_id = configured_device_id.strip() or "AUTO"

    if requested_id.upper() == "CPU":
        log.debug("OpenVINO: Using CPU device")
        return "CPU"

    if not gpu_devices:
        log.debug("OpenVINO: No GPU found, using CPU")
        return "CPU"

    if requested_id.upper() == "AUTO":
        device_type = gpu_devices[0]
        log.debug(f"OpenVINO: AUTO selected {device_type}")
        return device_type

    if requested_id.upper().startswith("GPU"):
        requested_gpu = requested_id
    else:
        requested_gpu = f"GPU.{requested_id}"

    if requested_gpu in gpu_devices:
        log.debug(f"OpenVINO: Using GPU device {requested_gpu}")
        return requested_gpu

    if requested_gpu == "GPU.0" and "GPU" in gpu_devices:
        log.debug("OpenVINO: Using GPU device GPU")
        return "GPU"

    device_type = gpu_devices[0]
    log.warning(
        f"OpenVINO: Requested GPU device {requested_gpu} was not found. "
        f"Available OpenVINO devices: {device_ids}. Using {device_type}"
    )
    return device_type


def _npu_reshape(model_path: Path, spatial: int | None) -> str | None:
    """The fixed input shapes an NPU needs, as OpenVINO's `reshape_input` option, or None if they can't be fixed.

    A symbolic batch becomes 1 (`OrtSession.run` splits larger batches); a symbolic height and width of an
    image input become `spatial`, the size the model always receives. Any other symbolic dimension can't be fixed.
    """
    try:
        graph = onnx.load(model_path.as_posix(), load_external_data=False).graph
    except Exception:
        return None
    weights = {initializer.name for initializer in graph.initializer}
    parts: list[str] = []
    for node in graph.input:
        if node.name in weights:
            continue
        dims = node.type.tensor_type.shape.dim
        shape: list[int] = []
        for index, dim in enumerate(dims):
            if dim.HasField("dim_value") and dim.dim_value > 0:
                shape.append(dim.dim_value)
            elif index == 0:
                shape.append(1)
            elif spatial and len(dims) == 4 and index >= 2:
                shape.append(spatial)
            else:
                return None
        parts.append(f"{node.name}[{','.join(map(str, shape))}]")
    return ",".join(parts) or None


class OrtSession:
    session: ort.InferenceSession
    # FL-984 defaults, also for sessions a caller builds without __init__.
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
    ):
        self.model_path = Path(model_path)
        # FL-984: the height and width the model always receives (an NPU needs fixed shapes).
        self.static_hw = static_hw
        # The SHA-256 of the approved model this session provably runs: of the bytes it was created
        # from in memory, or of the model those bytes were derived from (see `source_model_path`).
        self.model_sha256: str | None = None
        self._source_model_path = self.model_path
        self.threads = threads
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
        self._coreml_shape: tuple[tuple[str, tuple[int, ...]], ...] | None = None
        self._coreml_cache: TemporaryDirectory[str] | None = None
        if native is not None:
            requested = [native.provider] + (
                [] if native.provider == "CPUExecutionProvider" else ["CPUExecutionProvider"]
            )
            if providers is not None and providers != requested:
                raise ValueError("native_provider_override_forbidden")
            providers = requested
        self.device_id = device_id
        self.providers = providers if providers is not None else self._providers_default
        if TRT_RTX in self.providers:
            self._run_lock: AbstractContextManager[Any] = _trt_rtx_lock
        elif "DmlExecutionProvider" in self.providers:
            # DirectML sessions are not thread-safe for concurrent InferenceSession.run() calls.
            self._run_lock = Lock()
        else:
            self._run_lock = nullcontext()
        self.disabled_optimizers = _disabled_optimizers_default(self.providers)
        log.debug(f"Setting disabled_optimizers to {self.disabled_optimizers}")
        self.provider_options = provider_options if provider_options is not None else self._provider_options_default

        def profiled(options: ort.SessionOptions) -> ort.SessionOptions:
            if native is not None and native.profile_dir is not None:
                options.enable_profiling = True
                options.profile_file_prefix = str(native.profile_dir / f"native-{uuid4().hex}")
            return options

        self.sess_options = profiled(sess_options if sess_options is not None else self._sess_options_default)
        with self._run_lock:
            try:
                self.session = self._open(
                    self.sess_options,
                    self.provider_options,
                    None if sess_options is not None else lambda: profiled(self._sess_options_default),
                )
            except Exception as error:
                if not self._npu_static_batch:
                    raise
                # An NPU compiles fewer operators than a GPU; the model runs where it can instead of failing.
                reason = f"failed to compile for the NPU: {error}"
                log.warning(f"OpenVINO: {self.model_path} {reason}; using a GPU or the processor")
                npu_placements[self.model_path.as_posix()] = reason
                self._npu_static_batch, self._exclude_npu = False, True
                self.provider_options = self._provider_options_default
                self.session = self._open(
                    self.sess_options,
                    self.provider_options,
                    None if sess_options is not None else lambda: profiled(self._sess_options_default),
                )
        if native is not None:
            self.session.disable_fallback()
            if native.provider not in self.session.get_providers():
                self._release_refused()
                raise RuntimeError("native_provider_not_loaded")
            if native.profile_dir is not None:
                if len(native.sessions) >= 64:
                    self._release_refused()
                    raise RuntimeError("native_session_limit")
                native.sessions.append(self)
        # FL-2097: text recognition takes images of any size, so pinning its shapes compiled the model again for
        # nearly every photo. CoreML runs such a model as it is, for every size. The text read is the same; a score
        # can move where two characters are nearly tied. Qualification still pins, so it does not cover this path.
        self._coreml_any_size = (
            self._coreml_gate is not None
            and native is not None
            and native.observer is None
            and native.profile_dir is None
            and static_hw is None
            and any(
                len(node.shape) == 4 and any(not isinstance(size, int) for size in node.shape[1:])
                for node in self.get_inputs()
            )
        )

    def _release_refused(self) -> None:
        """Close and drop a session the native policy refuses, before the refusal is raised.

        ONNX Runtime opens a session's profile when it creates the session. The error raised here
        keeps this object alive while it propagates, and Windows cannot delete an open file, so the
        profile folder could not be removed and that failure would replace the real reason.
        """
        self.session.end_profiling()
        del self.session

    def _open(
        self,
        options: ort.SessionOptions,
        provider_options: list[dict[str, Any]],
        fresh: Callable[[], ort.SessionOptions] | None,
    ) -> ort.InferenceSession:
        """Create the session, from memory where a device observer must know what ran.

        A session created from a path runs whatever the file held when ONNX Runtime read it, which
        no hash taken before or after can prove. Under a device observer the model is therefore
        read once, hashed, and the session is created from those same bytes: `model_sha256` is
        then the digest of what runs, and the observer needs no file hashing around a run. A model
        that cannot be loaded that way (weights in other files, too large, or custom options) is
        loaded from its path with `model_sha256` unset, and the observer hashes the file around
        every run as before.
        """
        native = current_policy()
        self.model_sha256 = None
        loaded = _read_model(self.model_path) if native is not None and native.observer is not None and fresh else None
        if loaded is not None and fresh is not None:
            data, digest = loaded
            # ONNX Runtime resolves the external weights of an in-memory model against the working
            # directory, which nothing has verified. An empty folder makes such a model fail here.
            with TemporaryDirectory(prefix="frameleaf-no-external-weights-") as empty:
                guarded = fresh()
                guarded.add_session_config_entry(_EXTERNAL_WEIGHTS_FOLDER, empty)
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
                    # onnxruntime keeps the serialized model only to rebuild a session whose provider failed,
                    # which a native session never does (fallback is disabled).
                    session._model_bytes = None
                    self.model_sha256, self.sess_options = digest, guarded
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
        """Name the approved model this session's model was derived from.

        A model with a batch axis added is written to the runtime cache and loaded from there, so
        the bytes in memory are not the approved file's. They stand for it only when they are that
        file's model with nothing but declared input and output shapes changed, which is checked
        here on the bytes themselves: those the session loaded and those of the approved file,
        each read and hashed once. `model_sha256` then names the approved bytes. If it cannot be
        shown, it is unset and the observer hashes the approved file around every run, as before.
        """
        self._source_model_path = Path(path)
        if self.model_sha256 is None or self._source_model_path == self.model_path:
            return
        loaded, self.model_sha256 = self.model_sha256, None
        derived, source = _read_model(self.model_path), _read_model(self._source_model_path)
        if (
            derived is not None
            and source is not None
            and derived[1] == loaded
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
        input_feed: dict[str, NDArray[np.float32]] | dict[str, NDArray[np.int32]] | dict[str, NDArray[np.uint8]],
        run_options: Any = None,
    ) -> list[NDArray[np.float32]]:
        if self._npu_static_batch:
            batch = max((len(value) for value in input_feed.values() if np.ndim(value)), default=1)
            if batch > 1:
                # Compiled for one item at a time: run each and join the results in order.
                items: list[Any] = [
                    {name: value[i : i + 1] for name, value in input_feed.items()} for i in range(batch)
                ]
                parts = [self.run(output_names, item, run_options) for item in items]
                return [np.concatenate([part[j] for part in parts], axis=0) for j in range(len(parts[0]))]
        native = current_policy()
        observer = native.observer if native is not None else None
        if self._coreml_gate is not None and not self._coreml_any_size:
            if observer is not None:
                with self._coreml_gate.exclusive():
                    self._specialize_coreml(input_feed)
                    with observer.observe(self.source_model_path, self.model_sha256):
                        coreml_outputs: list[NDArray[np.float32]] = self.session.run(
                            output_names, input_feed, run_options
                        )
                        return coreml_outputs
            signature = _coreml_input_signature(input_feed)
            with self._coreml_gate.shared_for_shape(
                lambda: self._coreml_shape == signature,
                lambda: self._specialize_coreml(input_feed),
            ):
                coreml_outputs = self.session.run(output_names, input_feed, run_options)
                return coreml_outputs
        with observer.observe(self.source_model_path, self.model_sha256) if observer is not None else nullcontext():
            if "MIGraphXExecutionProvider" in self.providers:
                model_key = self.model_path.resolve().as_posix()
                input_key = (model_key, _migraphx_input_signature(input_feed))
                if not _migraphx_has_compiled_input(input_key):
                    model_lock = _migraphx_get_model_lock(model_key)
                    with model_lock:
                        if not _migraphx_has_compiled_input(input_key):
                            outputs: list[NDArray[np.float32]] = self.session.run(output_names, input_feed, run_options)
                            _migraphx_mark_compiled_input(input_key)
                            return outputs

                outputs = self.session.run(output_names, input_feed, run_options)
                return outputs

            with self._run_lock:
                outputs = self.session.run(output_names, input_feed, run_options)
            return outputs

    def _specialize_coreml(self, input_feed: dict[str, NDArray[Any]]) -> None:
        signature = _coreml_input_signature(input_feed)
        if signature == self._coreml_shape:
            return
        native = current_policy()
        if native is None:
            raise RuntimeError("native_backend_requires_fresh_process")
        if self._coreml_shape is not None and native.profile_dir is not None:
            # Keep the complete execution trace for the qualification fixture.
            raise ValueError("native_profile_input_shape_changed")
        if self._coreml_input_shapes is None:
            self._coreml_input_shapes = [(item.name, tuple(item.shape)) for item in self.get_inputs()]
        dimensions: dict[str, int] = {}
        for name, shape in self._coreml_input_shapes:
            actual = input_feed[name].shape
            if len(actual) != len(shape):
                raise ValueError("native_input_shape_conflict")
            for dimension, size in zip(shape, actual, strict=True):
                if isinstance(dimension, str) and dimension:
                    if size <= 0 or dimension in dimensions and dimensions[dimension] != size:
                        raise ValueError("native_input_shape_conflict")
                    dimensions[dimension] = int(size)
        if not dimensions:
            self._coreml_shape = signature
            return

        def specialized() -> ort.SessionOptions:
            options = self._sess_options_default
            for dimension, size in dimensions.items():
                options.add_free_dimension_override_by_name(dimension, size)
            if native.profile_dir is not None:
                options.enable_profiling = True
                options.profile_file_prefix = str(native.profile_dir / f"native-{uuid4().hex}")
            return options

        cache_root = runtime_cache_dir(self.model_path) / "coreml"
        cache_root.mkdir(parents=True, exist_ok=True)
        cache = TemporaryDirectory(prefix="shape-", dir=cache_root)
        providers = [dict(value) for value in self.provider_options]
        for provider, value in zip(self.providers, providers, strict=True):
            if provider == "CoreMLExecutionProvider":
                value["ModelCacheDirectory"] = cache.name
        previous = self.session, self.sess_options, self.model_sha256
        try:
            options = specialized()
            self.sess_options = options
            session = self._open(options, providers, specialized)
            session.disable_fallback()
            if "CoreMLExecutionProvider" not in session.get_providers():
                raise RuntimeError("native_provider_not_loaded")
            if native.profile_dir is not None:
                self.session.end_profiling()
        except BaseException:
            self.session, self.sess_options, self.model_sha256 = previous
            cache.cleanup()
            raise
        previous_cache = self._coreml_cache
        self.session = session
        self._coreml_cache, self._coreml_shape = cache, signature
        # The specialized session loaded the derived model again: prove it against its source again.
        self.source_model_path = self._source_model_path
        if previous_cache is not None:
            previous_cache.cleanup()

    @property
    def providers(self) -> list[str]:
        return self._providers

    @providers.setter
    def providers(self, providers: list[str]) -> None:
        log.info(f"Setting execution providers to {providers}, in descending order of preference")
        self._providers = providers

    @property
    def _providers_default(self) -> list[str]:
        available_providers = set(ort.get_available_providers())
        log.debug(f"Available ORT providers: {available_providers}")
        providers = [provider for provider in SUPPORTED_PROVIDERS if provider in available_providers]
        if TRT_RTX in providers:
            providers.remove(
                "CUDAExecutionProvider"
            )  # CUDA EP syncs the legacy stream each run, which a recording fails
        return providers

    @property
    def provider_options(self) -> list[dict[str, Any]]:
        return self._provider_options

    @provider_options.setter
    def provider_options(self, provider_options: list[dict[str, Any]]) -> None:
        log.debug(f"Setting execution provider options to {provider_options}")
        self._provider_options = provider_options

    @property
    def _provider_options_default(self) -> list[dict[str, Any]]:
        policy = current_policy()
        native = policy is not None
        qualifying_coreml = policy is not None and (
            getattr(policy, "observer", None) is not None or getattr(policy, "profile_dir", None) is not None
        )
        provider_options = []
        for provider in self.providers:
            match provider:
                case "CPUExecutionProvider":
                    options = {"arena_extend_strategy": "kSameAsRequested"}
                case "CUDAExecutionProvider":
                    options = {"arena_extend_strategy": "kSameAsRequested", "device_id": settings.device_id}
                    if native:
                        # onnxruntime turns TF32 on by default: on cards that have it, convolutions and matrix
                        # products keep 10 bits of mantissa. Native fixtures need float32 accuracy, as on CoreML.
                        options["use_tf32"] = "0"
                case "nv_tensorrt_rtx":
                    trt_rtx_dir = runtime_cache_dir(self.model_path) / "trt-rtx"
                    trt_rtx_dir.mkdir(parents=True, exist_ok=True)
                    options = {"device_id": settings.device_id, "nv_runtime_cache_path": trt_rtx_dir.as_posix()}
                case "MIGraphXExecutionProvider":
                    migraphx_dir = runtime_cache_dir(self.model_path) / "migraphx"
                    # MIGraphX does not create the underlying folder and will crash if it does not exist
                    migraphx_dir.mkdir(parents=True, exist_ok=True)
                    options = {
                        "device_id": settings.device_id,
                        "migraphx_model_cache_dir": migraphx_dir.as_posix(),
                        "migraphx_fp16_enable": "1" if settings.rocm_precision == ModelPrecision.FP16 else "0",
                    }
                case "OpenVINOExecutionProvider":
                    device_ids: list[str] = ort.capi._pybind_state.get_available_openvino_device_ids()
                    if self._exclude_npu:
                        device_ids = [device_id for device_id in device_ids if not device_id.upper().startswith("NPU")]
                    configured = self.device_id or settings.device_id
                    device_type = _get_openvino_device_type(device_ids, configured, settings.openvino_device)
                    reshape = None
                    if device_type.upper().startswith("NPU"):
                        reshape = _npu_reshape(self.model_path, self.static_hw)
                        if reshape is None:
                            others = [device_id for device_id in device_ids if not device_id.upper().startswith("NPU")]
                            device_type = _get_openvino_device_type(others, configured)
                            reason = "has input shapes an NPU can't fix"
                            log.info(f"OpenVINO: {self.model_path} {reason}; using {device_type}")
                            npu_placements[self.model_path.as_posix()] = reason
                    options = {
                        "device_type": device_type,
                        "precision": settings.openvino_precision.value,
                        "cache_dir": (runtime_cache_dir(self.model_path) / "openvino").as_posix(),
                    }
                    if reshape is not None:
                        options["reshape_input"] = reshape
                        self._npu_static_batch = True
                        npu_placements[self.model_path.as_posix()] = device_type
                case "DmlExecutionProvider":
                    # The DirectX adapter index, as Windows lists the GPUs.
                    options = {"device_id": settings.device_id}
                case "CoreMLExecutionProvider":
                    # Qualification fixtures need float32 accuracy without the expensive prediction specialization;
                    # production desktop inference uses ALL compute units (including ANE) and fast FP16 execution.
                    options = {
                        "ModelFormat": "MLProgram",
                        "MLComputeUnits": "CPUAndGPU" if qualifying_coreml else "ALL",
                        "SpecializationStrategy": "Default" if qualifying_coreml else "FastPrediction",
                        "AllowLowPrecisionAccumulationOnGPU": "0" if qualifying_coreml else "1",
                        "ModelCacheDirectory": (runtime_cache_dir(self.model_path) / "coreml").as_posix(),
                    }
                case _:
                    options = {}
            provider_options.append(options)
        return provider_options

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
        sess_options = ort.SessionOptions()
        # some CPUs slow down many times over on subnormal operands, and ORT clears the flush in its threads otherwise
        sess_options.add_session_config_entry("session.set_denormal_as_zero", "1")
        sess_options.enable_cpu_mem_arena = settings.model_arena

        # avoid thread contention between models
        # Set inter_op threads
        if settings.model_inter_op_threads > 0:
            sess_options.inter_op_num_threads = settings.model_inter_op_threads
        # these defaults work well for CPU, but bottleneck GPU
        elif settings.model_inter_op_threads == 0 and self.providers == ["CPUExecutionProvider"]:
            sess_options.inter_op_num_threads = 1

        # Set intra_op threads (capped by cgroup/affinity request_threads so small containers don't oversubscribe)
        if settings.model_intra_op_threads > 0:
            sess_options.intra_op_num_threads = settings.model_intra_op_threads
        elif settings.model_intra_op_threads == 0 and self.providers == ["CPUExecutionProvider"]:
            req = settings.request_threads
            cap = max(1, req) if type(req) is int and req > 0 else self.threads
            sess_options.intra_op_num_threads = max(1, min(self.threads, cap))

        if sess_options.inter_op_num_threads > 1:
            sess_options.execution_mode = ort.ExecutionMode.ORT_PARALLEL

        if "DmlExecutionProvider" in self.providers:
            # DirectML supports neither memory patterns nor parallel execution (onnxruntime's DirectML docs).
            sess_options.enable_mem_pattern = False
            sess_options.execution_mode = ort.ExecutionMode.ORT_SEQUENTIAL

        return sess_options


def _disabled_optimizers_default(providers: list[str]) -> list[str]:
    disabled_optimizers: list[str] = []
    if platform.machine() in ("arm64", "aarch64"):  # as macOS and Linux name the same architecture
        disabled_optimizers.append("ConvAddActivationFusion")

    # the Gemm it makes runs slower than the pair it replaces there, and on CUDA it also keeps BiasGelu from fusing
    if "CoreMLExecutionProvider" in providers or "CUDAExecutionProvider" in providers:
        disabled_optimizers.append("MatMulAddFusion")

    return disabled_optimizers


def flush_denormals() -> None:
    """Reads subnormal floats as zero on the calling thread, which ORT does only on its own threads."""
    if sys.platform != "linux" or platform.machine() != "x86_64":
        return
    libm = ctypes.CDLL("libm.so.6")
    env = (ctypes.c_uint32 * 8)()  # glibc's fenv_t here: the x87 environment, then MXCSR
    libm.fegetenv(env)
    env[7] |= 0x8040  # denormals are zero, flush to zero
    libm.fesetenv(env)
