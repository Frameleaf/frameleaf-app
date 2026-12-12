import hashlib
import json
from io import BytesIO
from unittest.mock import Mock

import numpy as np
import pytest
from PIL import Image


def seal(value):
    identity = {key: item for key, item in value.items() if key != "modelKey"}
    return {
        **identity,
        "modelKey": "face:"
        + hashlib.sha256(json.dumps(identity, sort_keys=True, separators=(",", ":")).encode()).hexdigest(),
    }


def specification():
    return seal(
        {
            "protocolVersion": 1,
            "models": [
                {"name": "buffalo_l", "task": "facial-recognition", "type": role, "artifacts": {"model.onnx": "a" * 64}}
                for role in ["detection", "recognition"]
            ],
            "entries": {
                "facial-recognition": {
                    "detection": {"modelName": "buffalo_l", "options": {"minScore": 0.7}},
                    "recognition": {"modelName": "buffalo_l"},
                }
            },
            "preprocessingSha256": "b" * 64,
        }
    )


def test_face_binding_uses_fresh_verified_models_without_mutating_batch_axes(monkeypatch, pil_image, tmp_path):
    from frameleaf_ml import face_producer_binding as module
    from frameleaf_ml.schemas import ModelType

    (tmp_path / "model.onnx").write_bytes(b"weights")
    detector = Mock(model_type=ModelType.DETECTION, cache_dir=tmp_path)
    recognizer = Mock(model_type=ModelType.RECOGNITION, cache_dir=tmp_path)
    detector.predict.return_value = {"boxes": np.array([[1, 2, 50, 60]], dtype=np.float32)}
    faces = [
        {
            "boundingBox": {
                "x1": np.float32(1),
                "y1": np.float32(2),
                "x2": np.float32(50),
                "y2": np.float32(60),
            },
            "embedding": json.dumps([0.25] * 512),
            "score": np.float32(0.9),
        }
    ]
    recognizer.predict.return_value = faces
    verify = Mock(return_value=(None, [detector, recognizer]))
    monkeypatch.setattr(module, "verify_models", verify)
    monkeypatch.setattr(module, "preprocessing_identity", lambda: "b" * 64)
    monkeypatch.setattr(module.settings, "cache_folder", tmp_path)
    image = BytesIO()
    pil_image.save(image, format="PNG")
    spec = specification()
    result = module.FaceBoundPredictor().predict(json.dumps(spec), image.getvalue(), None)
    assert result == {
        "protocolVersion": 1,
        "modelKey": spec["modelKey"],
        "preprocessingSha256": "b" * 64,
        "result": {
            "facial-recognition": [
                {
                    "boundingBox": {"x1": 1.0, "y1": 2.0, "x2": 50.0, "y2": 60.0},
                    "embedding": json.dumps([0.25] * 512),
                    "score": float(np.float32(0.9)),
                }
            ],
            "imageWidth": 600,
            "imageHeight": 800,
        },
    }
    assert recognizer.batch_size == 1
    detector.load.assert_called_once_with(allow_download=False)
    recognizer.load.assert_called_once_with(allow_download=False)
    assert verify.call_count == 1
    assert all(call.kwargs == {"require_staged": False} for call in verify.call_args_list)


def test_face_binding_reuses_verified_models_inside_private_runtime_cache(monkeypatch, pil_image, tmp_path):
    from frameleaf_ml import face_producer_binding as module
    from frameleaf_ml.schemas import ModelType
    from frameleaf_ml.sessions import _private_cache

    (tmp_path / "model.onnx").write_bytes(b"weights")

    def models():
        detector = Mock(model_type=ModelType.DETECTION, cache_dir=tmp_path)
        recognizer = Mock(model_type=ModelType.RECOGNITION, cache_dir=tmp_path)
        detector.predict.return_value = {}
        recognizer.predict.return_value = []
        for model in (detector, recognizer):
            model.load.side_effect = lambda **_: roots.append(_private_cache.get())
        return None, [detector, recognizer]

    roots: list = []
    first, second = models(), models()
    verify = Mock(side_effect=[first, second])
    monkeypatch.setattr(module, "verify_models", verify)
    monkeypatch.setattr(module, "preprocessing_identity", lambda: "b" * 64)
    monkeypatch.setattr(module.settings, "cache_folder", tmp_path)
    image = BytesIO()
    pil_image.save(image, format="PNG")
    predictor = module.FaceBoundPredictor()
    for _ in range(2):
        predictor.predict(json.dumps(specification()), image.getvalue(), None)
    assert verify.call_count == 1
    assert all(model.load.call_count == 2 for model in first[1])
    assert all(not model.load.called for model in second[1])
    assert len(roots) == 4 and None not in roots and len(set(roots)) == 1
    predictor.close()
    assert not roots[0].exists()


def test_face_binding_warm_requests_run_in_parallel_and_detect_artifact_changes(monkeypatch, pil_image, tmp_path):
    import threading
    from concurrent.futures import ThreadPoolExecutor

    from frameleaf_ml import face_producer_binding as module
    from frameleaf_ml.schemas import ModelType

    weights = tmp_path / "model.onnx"
    weights.write_bytes(b"weights")
    detector = Mock(model_type=ModelType.DETECTION, cache_dir=tmp_path)
    recognizer = Mock(model_type=ModelType.RECOGNITION, cache_dir=tmp_path)
    detector.predict.return_value = {}
    recognizer.predict.return_value = []
    verify = Mock(return_value=(None, [detector, recognizer]))
    monkeypatch.setattr(module, "verify_models", verify)
    monkeypatch.setattr(module, "preprocessing_identity", lambda: "b" * 64)
    monkeypatch.setattr(module.settings, "cache_folder", tmp_path)
    image = BytesIO()
    pil_image.save(image, format="PNG")
    raw = json.dumps(specification())
    predictor = module.FaceBoundPredictor()
    try:
        predictor.predict(raw, image.getvalue(), None)
        barrier = threading.Barrier(2)

        def concurrent_recognize(*args, **kwargs):
            barrier.wait(timeout=3)
            return []

        recognizer.predict.side_effect = concurrent_recognize
        with ThreadPoolExecutor(max_workers=2) as pool:
            a = pool.submit(predictor.predict, raw, image.getvalue(), None)
            b = pool.submit(predictor.predict, raw, image.getvalue(), None)
            assert a.result(timeout=5)["result"]["facial-recognition"] == []
            assert b.result(timeout=5)["result"]["facial-recognition"] == []
        assert verify.call_count == 1

        # Changing a weight file size forces re-verification and withholds output on failure.
        recognizer.predict.side_effect = None
        weights.write_bytes(b"weights-mutated")
        verify.side_effect = ValueError("native_staged_hash_mismatch")
        with pytest.raises(ValueError, match="producer_identity_unavailable"):
            predictor.predict(raw, image.getvalue(), None)
        assert verify.call_count == 2
    finally:
        predictor.close()


@pytest.mark.parametrize("change", ["key", "engine", "option", "workload", "empty-image", "preprocessing"])
def test_face_binding_rejects_unapproved_requests_before_loading_models(change, monkeypatch, tmp_path):
    from frameleaf_ml import face_producer_binding as module

    value = specification()
    image = BytesIO()
    Image.new("RGB", (10, 10)).save(image, format="PNG")
    data = image.getvalue()
    if change == "key":
        value["modelKey"] = "face:" + "f" * 64
    if change == "engine":
        value["models"].pop()
    if change == "option":
        value["entries"]["facial-recognition"]["detection"]["options"]["path"] = "/untrusted"
    if change == "workload":
        value["models"][0]["task"] = "clip"
    if change == "empty-image":
        data = b""
    if change != "key":
        value = seal(value)
    monkeypatch.setattr(module, "preprocessing_identity", lambda: "c" * 64 if change == "preprocessing" else "b" * 64)
    monkeypatch.setattr(module.settings, "cache_folder", tmp_path)
    verified = Mock(side_effect=AssertionError("must not read model cache"))
    monkeypatch.setattr(module, "verify_models", verified)
    with pytest.raises(ValueError):
        module.FaceBoundPredictor().predict(json.dumps(value), data, None)
    verified.assert_not_called()


@pytest.mark.parametrize("change", ["dimension", "empty-box", "score", "vector", "extra-field"])
def test_face_output_validation_rejects_malformed_results(change):
    from frameleaf_ml.face_producer_binding import validate_face_output

    value = {
        "imageWidth": 100,
        "imageHeight": 100,
        "facial-recognition": [
            {"boundingBox": {"x1": 1, "y1": 2, "x2": 50, "y2": 60}, "embedding": json.dumps([0.25] * 512), "score": 0.9}
        ],
    }
    if change == "dimension":
        value["imageWidth"] = 0
    if change == "empty-box":
        value["facial-recognition"][0]["boundingBox"]["x2"] = 1
    if change == "score":
        value["facial-recognition"][0]["score"] = float("nan")
    if change == "vector":
        value["facial-recognition"][0]["embedding"] = json.dumps([0.25] * 511)
    if change == "extra-field":
        value["facial-recognition"][0]["path"] = "/untrusted"
    with pytest.raises(ValueError):
        validate_face_output(value)
    validate_face_output({"imageWidth": 100, "imageHeight": 100, "facial-recognition": []})


def test_batch_derivative_preserves_approved_source_model_identity(monkeypatch, tmp_path):
    from types import SimpleNamespace

    from frameleaf_ml.models.facial_recognition import recognition as module

    class Session:
        def __init__(self, path):
            self.source_model_path = path

        def get_inputs(self):
            return [SimpleNamespace(shape=[1])]

    monkeypatch.setattr(module, "OrtSession", Session)
    original = tmp_path / "original.onnx"
    derived = tmp_path / "derived.onnx"
    recognizer = SimpleNamespace(
        model_path=original,
        batch_size=2,
        _make_session=Session,
        _add_batch_axis=lambda path: derived,
    )
    result = module.FaceRecognizer._load(recognizer)
    assert result.source_model_path == original


def test_face_binding_ignores_missing_non_decisive_snapshot_refs(monkeypatch, pil_image, tmp_path):
    from frameleaf_ml import face_producer_binding as module
    from frameleaf_ml.schemas import ModelType

    (tmp_path / "model.onnx").write_bytes(b"weights")
    detector = Mock(model_type=ModelType.DETECTION, cache_dir=tmp_path)
    recognizer = Mock(model_type=ModelType.RECOGNITION, cache_dir=tmp_path)
    detector.predict.return_value = {}
    recognizer.predict.return_value = []
    verify = Mock(return_value=(None, [detector, recognizer]))
    monkeypatch.setattr(module, "verify_models", verify)
    monkeypatch.setattr(module, "preprocessing_identity", lambda: "b" * 64)
    monkeypatch.setattr(module.settings, "cache_folder", tmp_path)

    spec = specification()
    for item in spec["models"]:
        # Listed by the catalogue, absent on another mirror — decisive_files() ignores these.
        item["artifacts"]["models--frameleaf--buffalo_l/refs/main"] = "c" * 64
        item["artifacts"]["README.md"] = "d" * 64
    spec = seal(spec)

    image = BytesIO()
    pil_image.save(image, format="PNG")
    raw = json.dumps(spec)
    predictor = module.FaceBoundPredictor()
    try:
        for _ in range(2):
            assert predictor.predict(raw, image.getvalue(), None)["result"]["facial-recognition"] == []
        assert verify.call_count == 1

        # Removing the decisive ONNX file still triggers re-verification and refusal.
        (tmp_path / "model.onnx").unlink()
        verify.side_effect = ValueError("native_staged_hash_mismatch")
        with pytest.raises(ValueError, match="producer_identity_unavailable"):
            predictor.predict(raw, image.getvalue(), None)
        assert verify.call_count == 2
    finally:
        predictor.close()


def test_face_binding_detects_same_size_weight_tampering_on_warm_and_final_checks(monkeypatch, pil_image, tmp_path):
    from frameleaf_ml import face_producer_binding as module
    from frameleaf_ml.schemas import ModelType

    def atomic_replace(target, data):
        staging = target.with_suffix(".tmp")
        staging.write_bytes(data)
        staging.replace(target)

    weights = tmp_path / "model.onnx"
    weights.write_bytes(b"weights")
    detector = Mock(model_type=ModelType.DETECTION, cache_dir=tmp_path)
    recognizer = Mock(model_type=ModelType.RECOGNITION, cache_dir=tmp_path)
    detector.predict.return_value = {}
    recognizer.predict.return_value = []
    verify = Mock(return_value=(None, [detector, recognizer]))
    monkeypatch.setattr(module, "verify_models", verify)
    monkeypatch.setattr(module, "preprocessing_identity", lambda: "b" * 64)
    monkeypatch.setattr(module.settings, "cache_folder", tmp_path)

    image = BytesIO()
    pil_image.save(image, format="PNG")
    raw = json.dumps(specification())
    predictor = module.FaceBoundPredictor()
    try:
        # 1) Final check: same-size replacement during load/inference must withhold output and evict the entry.
        detector.load.side_effect = lambda **_: atomic_replace(weights, b"tamperd")
        with pytest.raises(ValueError, match="producer_identity_unavailable"):
            predictor.predict(raw, image.getvalue(), None)
        assert not predictor._faces

        # 2) Warm check: cold verification succeeds, then same-size replacement between requests forces re-hash.
        detector.load.side_effect = None
        atomic_replace(weights, b"weights")
        assert predictor.predict(raw, image.getvalue(), None)["result"]["facial-recognition"] == []
        calls_before = verify.call_count

        atomic_replace(weights, b"tamperd")
        verify.side_effect = ValueError("native_staged_hash_mismatch")
        with pytest.raises(ValueError, match="producer_identity_unavailable"):
            predictor.predict(raw, image.getvalue(), None)
        assert verify.call_count == calls_before + 1
        assert not predictor._faces
    finally:
        predictor.close()


@pytest.mark.parametrize("should_fail", [False, True])
def test_face_binding_drops_session_references_before_read_lock_release(monkeypatch, pil_image, tmp_path, should_fail):
    import weakref

    from frameleaf_ml import face_producer_binding as module
    from frameleaf_ml.schemas import ModelType

    class _DummyModel:
        def __init__(self, model_type, cache_dir):
            self.model_type = model_type
            self.cache_dir = cache_dir
            self.batch_size = 1

        def load(self, allow_download=False):
            pass

        def predict(self, *args, **kwargs):
            if should_fail and self.model_type == ModelType.RECOGNITION:
                err = RuntimeError("synthetic face failure")
                err.__cause__ = ValueError("chained cause")
                raise err
            return {} if self.model_type == ModelType.DETECTION else []

    (tmp_path / "model.onnx").write_bytes(b"weights")
    detector = _DummyModel(ModelType.DETECTION, tmp_path)
    recognizer = _DummyModel(ModelType.RECOGNITION, tmp_path)
    det_ref = weakref.ref(detector)
    rec_ref = weakref.ref(recognizer)
    models = [detector, recognizer]
    del detector, recognizer

    def verify_once(*args, **kwargs):
        return None, list(models)

    monkeypatch.setattr(module, "verify_models", verify_once)
    monkeypatch.setattr(module, "preprocessing_identity", lambda: "b" * 64)
    monkeypatch.setattr(module.settings, "cache_folder", tmp_path)

    image = BytesIO()
    pil_image.save(image, format="PNG")
    raw = json.dumps(specification())
    predictor = module.FaceBoundPredictor()
    checked = False
    original_release = predictor._rwlock.release_read

    def spy_release():
        nonlocal checked
        try:
            if predictor._faces:
                models.clear()
                predictor._faces.clear()
                assert det_ref() is None and rec_ref() is None
                checked = True
        finally:
            original_release()

    monkeypatch.setattr(predictor._rwlock, "release_read", spy_release)
    try:
        if should_fail:
            with pytest.raises(ValueError, match="producer_identity_unavailable"):
                predictor.predict(raw, image.getvalue(), None)
        else:
            assert predictor.predict(raw, image.getvalue(), None)["result"]["facial-recognition"] == []
        assert checked
    finally:
        predictor.close()
