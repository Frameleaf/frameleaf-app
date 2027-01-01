from pathlib import Path
from types import SimpleNamespace

import numpy as np
import pytest

from frameleaf_ml import native_ort
from frameleaf_ml.sessions.ort import OrtSession


@pytest.fixture
def coreml(tmp_path, monkeypatch):
    import frameleaf_ml.sessions.ort as sessions
    from test_native_device import Observer

    observer = Observer()
    policy = native_ort.NativeOrtPolicy("CoreMLExecutionProvider", None, observer=observer)
    monkeypatch.setattr(native_ort, "_policy", policy)
    monkeypatch.setattr(sessions, "runtime_cache_dir", lambda path: tmp_path / "cache")
    made = []

    class Options:
        def __init__(self):
            self.execution_mode = SimpleNamespace(name="ORT_SEQUENTIAL")
            self.inter_op_num_threads = self.intra_op_num_threads = 0
            self.overrides = {}

        def add_free_dimension_override_by_name(self, name, size):
            self.overrides[name] = size

        def add_session_config_entry(self, key, value):
            pass

    class Session:
        def __init__(self, model, *, providers, provider_options, sess_options, disabled_optimizers=()):
            assert not observer.active
            self.providers, self.options = providers, sess_options
            self.provider_options = provider_options
            self.disabled = False
            self.inputs = [
                SimpleNamespace(
                    name="input", shape=[sess_options.overrides.get(d, d) for d in ["batch", 3, "height", "width"]]
                )
            ]
            made.append(self)

        def get_inputs(self):
            return self.inputs

        def get_providers(self):
            return self.providers

        def disable_fallback(self):
            self.disabled = True

        def end_profiling(self):
            return str(tmp_path / "initial.json")

        def run(self, names, feed, options):
            assert observer.active and self.disabled
            return [feed["input"]]

    monkeypatch.setattr(sessions.ort, "SessionOptions", Options)
    monkeypatch.setattr(sessions.ort, "InferenceSession", Session)
    return SimpleNamespace(
        policy=policy, made=made, observer=observer, model=tmp_path / "model.onnx", options=Options, factory=Session
    )


def test_native_coreml_specializes_actual_shapes_and_bounds_cache(coreml):
    session = OrtSession(coreml.model)
    first = np.zeros((1, 3, 2, 4), dtype=np.float32)
    assert session.run(None, {"input": first})[0] is first
    assert len(coreml.made) == 2
    assert coreml.made[-1].options.overrides == {"batch": 1, "height": 2, "width": 4}
    cache = Path(coreml.made[-1].provider_options[0]["ModelCacheDirectory"])
    assert cache.is_dir()
    session.run(None, {"input": first})
    assert len(coreml.made) == 2
    second = np.zeros((1, 3, 4, 6), dtype=np.float32)
    assert session.run(None, {"input": second})[0] is second
    assert len(coreml.made) == 3 and not cache.exists()
    assert len(coreml.observer.calls) == 3


def test_qualification_rejects_shape_change_without_discarding_used_profile(coreml, tmp_path):
    coreml.policy.profile_dir = tmp_path
    session = OrtSession(coreml.model)
    session.run(None, {"input": np.zeros((1, 3, 2, 4), dtype=np.float32)})
    active = session.session
    with pytest.raises(ValueError, match="native_profile_input_shape_changed"):
        session.run(None, {"input": np.zeros((1, 3, 4, 6), dtype=np.float32)})
    assert session.session is active and len(coreml.made) == 2


def test_conflicting_symbolic_dimensions_fail_before_rebuild(coreml):
    session = OrtSession(coreml.model)
    coreml.made[0].inputs[0].shape = ["batch", 3, "size", "size"]
    with pytest.raises(ValueError, match="native_input_shape_conflict"):
        session.run(None, {"input": np.zeros((1, 3, 2, 4), dtype=np.float32)})
    assert len(coreml.made) == 1 and not coreml.observer.calls


@pytest.mark.parametrize("custom", ["sess_options", "provider_options"])
def test_custom_session_configuration_is_preserved(coreml, custom):
    value = coreml.options() if custom == "sess_options" else [{"ModelFormat": "MLProgram"}, {}]
    session = OrtSession(coreml.model, **{custom: value})
    session.run(None, {"input": np.zeros((1, 3, 2, 4), dtype=np.float32)})
    assert len(coreml.made) == 1


@pytest.mark.parametrize("failure", ["compile", "provider"])
def test_failed_specialization_retains_session_and_removes_temporary_cache(coreml, monkeypatch, failure):
    session = OrtSession(coreml.model)
    original = session.session

    def fail(*args, **kwargs):
        if failure == "compile":
            raise RuntimeError("compile_failed")
        replacement = coreml.factory(*args, **kwargs)
        replacement.get_providers = lambda: ["CPUExecutionProvider"]
        return replacement

    monkeypatch.setattr("onnxruntime.InferenceSession", fail)
    with pytest.raises(RuntimeError, match="compile_failed|native_provider_not_loaded"):
        session.run(None, {"input": np.zeros((1, 3, 2, 4), dtype=np.float32)})
    assert session.session is original and not coreml.observer.calls
    assert not list((coreml.model.parent / "cache/coreml").iterdir())


def test_specialization_proves_a_derived_model_against_its_source_again(coreml, monkeypatch):
    import frameleaf_ml.sessions.ort as sessions

    source = coreml.model.with_name("approved.onnx")
    source.write_bytes(b"approved")
    coreml.model.write_bytes(b"derived")
    monkeypatch.setattr(sessions, "_same_model_but_for_declared_shapes", lambda derived, original: True)

    class Bytes(coreml.factory):
        def __init__(self, model, **options):
            options.pop("disabled_optimizers", None)
            super().__init__(model, **options)
            self._model_bytes = model if isinstance(model, bytes) else None

    monkeypatch.setattr(sessions.ort, "InferenceSession", Bytes)
    coreml.options.add_session_config_entry = lambda self, key, value: None
    session = OrtSession(coreml.model)
    session.source_model_path = source
    approved = sessions._read_model(source)[1]
    assert session.model_sha256 == approved
    session.run(None, {"input": np.zeros((1, 3, 2, 4), dtype=np.float32)})
    # The specialized session read the derived file again; it must still name the approved model.
    assert len(coreml.made) == 2 and session.model_sha256 == approved
    assert coreml.observer.loaded == [approved]


@pytest.mark.parametrize(
    ("shape", "static_hw", "sessions"),
    [
        (["batch", 3, "height", "width"], None, 1),  # text detection
        (["batch", 3, 48, "width"], None, 1),  # text recognition
        (["batch", 3, "height", "width"], 640, 4),  # face detection: one size, named by the caller
        (["batch", 3, 112, 112], None, 4),  # face recognition: only the number of faces varies
    ],
)
def test_production_coreml_loads_a_model_for_any_image_size_once(coreml, monkeypatch, shape, static_hw, sessions):
    coreml.policy.observer = None
    original = coreml.factory.__init__

    def declared(self, *args, **kwargs):
        original(self, *args, **kwargs)
        self.inputs[0].shape = list(shape)

    monkeypatch.setattr(coreml.factory, "__init__", declared)
    monkeypatch.setattr(coreml.factory, "run", lambda self, names, feed, options: [feed["input"]])
    session = OrtSession(coreml.model, static_hw=static_hw)
    for batch in (1, 2, 3):
        size = [batch if i == 0 else d if isinstance(d, int) else 32 * batch for i, d in enumerate(shape)]
        sample = np.zeros(size, dtype=np.float32)
        assert session.run(None, {"input": sample})[0] is sample
    assert len(coreml.made) == sessions


def test_production_coreml_runs_concurrent_inferences_for_same_shape(coreml):
    import threading
    from concurrent.futures import ThreadPoolExecutor

    coreml.policy.observer = None
    session = OrtSession(coreml.model, static_hw=640)
    workers = 4
    barrier = threading.Barrier(workers, timeout=5)
    active = 0
    peak = 0
    guard = threading.Lock()

    def concurrent_run(self, names, feed, options):
        nonlocal active, peak
        with guard:
            active += 1
            peak = max(peak, active)
        try:
            # All 4 threads must enter run() simultaneously; serializing would hit BrokenBarrierError.
            barrier.wait()
            return [feed["input"]]
        finally:
            with guard:
                active -= 1

    coreml.factory.run = concurrent_run
    sample = np.zeros((1, 3, 2, 4), dtype=np.float32)
    with ThreadPoolExecutor(max_workers=workers) as pool:
        futures = [pool.submit(session.run, None, {"input": sample}) for _ in range(workers)]
        results = [f.result(timeout=10) for f in futures]
    assert all(result[0] is sample for result in results)
    assert peak == workers
    # Cold-start threads share the single specialized session instead of rebuilding once per thread.
    assert len(coreml.made) == 2


def test_production_coreml_waits_for_active_readers_before_respecializing(coreml):
    import threading
    from concurrent.futures import ThreadPoolExecutor

    coreml.policy.observer = None
    session = OrtSession(coreml.model, static_hw=640)
    first = np.zeros((1, 3, 2, 4), dtype=np.float32)
    second = np.zeros((1, 3, 4, 6), dtype=np.float32)

    entered_first = threading.Event()
    release_first = threading.Event()
    respecialized_while_active = False

    original_init = coreml.factory.__init__

    def checked_init(self, *args, **kwargs):
        nonlocal respecialized_while_active
        if entered_first.is_set() and not release_first.is_set():
            respecialized_while_active = True
        original_init(self, *args, **kwargs)

    def controlled_run(self, names, feed, options):
        if feed["input"].shape == first.shape:
            entered_first.set()
            assert release_first.wait(timeout=5)
            # Cache directory for this specialized session must remain intact while in flight.
            assert Path(self.provider_options[0]["ModelCacheDirectory"]).is_dir()
        return [feed["input"]]

    coreml.factory.__init__ = checked_init
    coreml.factory.run = controlled_run

    # Warm up shape `first` so the first call below enters on the shared reader path.
    release_first.set()
    session.run(None, {"input": first})
    entered_first.clear()
    release_first.clear()

    with ThreadPoolExecutor(max_workers=2) as pool:
        first_future = pool.submit(session.run, None, {"input": first})
        assert entered_first.wait(timeout=5)
        second_future = pool.submit(session.run, None, {"input": second})
        # Give the second thread time to reach the gate and block behind the active reader.
        threading.Event().wait(0.1)
        assert not second_future.done()
        assert not respecialized_while_active
        release_first.set()
        assert first_future.result(timeout=5)[0] is first
        assert second_future.result(timeout=5)[0] is second

    assert not respecialized_while_active
    assert len(coreml.made) == 3


def test_observed_coreml_serializes_concurrent_inferences(coreml):
    import threading
    from concurrent.futures import ThreadPoolExecutor

    session = OrtSession(coreml.model)
    in_run = 0
    overlap = False
    guard = threading.Lock()

    def observed_run(self, names, feed, options):
        nonlocal in_run, overlap
        assert coreml.observer.active
        with guard:
            in_run += 1
            if in_run > 1:
                overlap = True
        try:
            threading.Event().wait(0.02)
            return [feed["input"]]
        finally:
            with guard:
                in_run -= 1

    coreml.factory.run = observed_run
    sample = np.zeros((1, 3, 2, 4), dtype=np.float32)
    with ThreadPoolExecutor(max_workers=4) as pool:
        futures = [pool.submit(session.run, None, {"input": sample}) for _ in range(4)]
        for f in futures:
            f.result(timeout=10)
    assert not overlap
    assert len(coreml.observer.calls) == 4


@pytest.mark.parametrize("moment", ["opening", "first run"])
def test_a_model_coreml_cannot_compile_runs_on_the_processor(coreml, monkeypatch, moment):
    coreml.policy.observer = None  # answering tasks, not qualifying a device

    class Refusing(coreml.factory):
        def __init__(self, *args, **kwargs):
            super().__init__(*args, **kwargs)
            if moment == "first run":  # sound, unlike a photo, is compiled again for each length
                self.inputs[0].shape = self.inputs[0].shape[1:]
            on_coreml = "CoreMLExecutionProvider" in self.providers
            if on_coreml and (moment == "opening" or self.options.overrides):
                raise RuntimeError("compile_failed")

        def run(self, names, feed, options):
            assert self.disabled and self.providers == ["CPUExecutionProvider"]
            return [feed["input"]]

    monkeypatch.setattr("onnxruntime.InferenceSession", Refusing)
    session = OrtSession(coreml.model)
    for size in (4, 6):
        data = np.zeros((1, 3, 2, size) if moment == "opening" else (3, 2, size), dtype=np.float32)
        assert session.run(None, {"input": data})[0] is data
    opened = [made.providers for made in coreml.made]
    assert opened.count(["CPUExecutionProvider"]) == 1 and opened[-1] == ["CPUExecutionProvider"]


def test_a_processor_that_cannot_open_a_model_once_is_tried_again(coreml, monkeypatch):
    coreml.policy.observer = None
    refusals = ["processor_busy"]

    class Refusing(coreml.factory):
        def __init__(self, *args, **kwargs):
            super().__init__(*args, **kwargs)
            self.inputs[0].shape = self.inputs[0].shape[1:]
            if "CoreMLExecutionProvider" not in self.providers:
                if refusals:
                    raise RuntimeError(refusals.pop())
            elif 6 in self.options.overrides.values():
                raise RuntimeError("compile_failed")

        def run(self, names, feed, options):
            return [feed["input"]]

    monkeypatch.setattr("onnxruntime.InferenceSession", Refusing)
    session = OrtSession(coreml.model)
    session.run(None, {"input": np.zeros((3, 2, 4), dtype=np.float32)})
    data = np.zeros((3, 2, 6), dtype=np.float32)
    with pytest.raises(RuntimeError, match="processor_busy"):
        session.run(None, {"input": data})
    assert "CoreMLExecutionProvider" in session.providers
    assert session.run(None, {"input": data})[0] is data
    assert session.providers == session.session.providers == ["CPUExecutionProvider"]
