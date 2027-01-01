"""Desktop tasks end to end through the sidecar's own `/predict`, with the model itself replaced."""

import hashlib
import json
import shutil
from base64 import b64decode
from concurrent.futures import ThreadPoolExecutor
from contextlib import contextmanager
from fractions import Fraction

import numpy as np
import pytest

from frameleaf_ml import main, native_restoration, native_tasks
from frameleaf_ml.models.semantic_mask import MANIFEST
from frameleaf_ml.models.transcribe import TranscribeModel
from frameleaf_ml.models.voice_cleanup import to_voice_wav
from frameleaf_ml.native_binding import NativeBinding, NativeBindingSet
from frameleaf_ml.native_qualification import QualificationSpec, verify_models
from frameleaf_ml.native_runtime import create_native_app
from frameleaf_ml.staging import RECEIPT, cache_hashes


def speech_wav(seconds: float = 0.5) -> bytes:
    import io
    import wave

    out = io.BytesIO()
    with wave.open(out, "wb") as writer:
        writer.setnchannels(1)
        writer.setsampwidth(2)
        writer.setframerate(16_000)
        writer.writeframes(np.zeros(int(16_000 * seconds), dtype="<i2").tobytes())
    return out.getvalue()


def spec(task: str, kind: str, name: str, fixture: str, artifacts: dict[str, str] | None = None) -> QualificationSpec:
    return QualificationSpec.model_validate(
        {
            "protocolVersion": 3,
            "modelKey": f"{task}:a",
            "provider": "CPUExecutionProvider",
            "models": [{"name": name, "task": task, "type": kind, "artifacts": artifacts or {"model": "a" * 64}}],
            "entries": {task: {kind: {"modelName": name, "options": {}}}},
            "preprocessingSha256": "b" * 64,
            "fixtureFile": "fixture.bin",
            "fixtureKind": fixture,
            "fixtureSha256": "c" * 64,
            "expectedOutput": {"ok": True},
            "minMemoryBytes": 10,
        }
    )


@contextmanager
def desktop(monkeypatch, tmp_path, binding_spec: QualificationSpec, model: object):
    from fastapi.testclient import TestClient

    asked: list[dict] = []

    async def get(name, type, task, **options):
        asked.append({"name": name, **options})
        return model

    async def load(value):
        return value

    async def preload(self):
        pass

    scratch = tmp_path / "private" / "inference-1"
    scratch.mkdir(parents=True)
    monkeypatch.setenv("TMPDIR", str(scratch))
    monkeypatch.setattr(native_tasks.tempfile, "tempdir", str(scratch))
    monkeypatch.setattr(main.model_cache, "get", get)
    monkeypatch.setattr(main, "load", load)
    monkeypatch.setattr(NativeBinding, "preload", preload)
    bindings = NativeBindingSet([NativeBinding(binding_spec, tmp_path / "cache")])
    with TestClient(create_native_app(bindings)) as client:

        def ask(extra: dict | None = None, options: dict | None = None, **parts):
            fields = {"entries": json.dumps({**binding_spec.entries, **(extra or {})})}
            if options is not None:
                fields["runtimeOptions"] = json.dumps(options)
            files = {"image": ("input", parts.pop("image"))} if "image" in parts else None
            return client.post("/predict", data={**fields, **parts}, files=files)

        yield ask, asked, scratch


class Speech:
    def stream(self, samples, language, wordTimestamps):
        yield {"type": "info", "model": "parakeet", "language": language or "en", "duration": len(samples) / 16_000}
        yield {"type": "segment", "start": 0, "end": 0.5, "text": "hello", "words": [] if not wordTimestamps else [1]}


def test_speech_arrives_as_a_small_upload_or_a_saved_file(monkeypatch, tmp_path) -> None:
    wav = speech_wav()
    binding_spec = spec("speech-transcribe", "audio", "parakeet-tdt-0.6b-v3", "audio")
    with desktop(monkeypatch, tmp_path, binding_spec, Speech()) as (ask, asked, scratch):
        options = {"wordTimestamps": True, "language": "fr"}
        answer = ask(image=wav, options=options)
        assert answer.status_code == 200, answer.text
        assert answer.json()["info"]["language"] == "fr"
        assert answer.json()["segments"][0]["text"] == "hello"
        assert asked[0]["cache_dir"].parts[-2:] == ("speech-transcribe", "parakeet-tdt-0.6b-v3")

        saved = scratch.parent / "grants" / "frameleaf-grant-1.bin"
        saved.parent.mkdir()
        saved.write_bytes(wav)
        grant = {"mediaGrantPath": str(saved), "bytes": len(wav), "fileSha256": hashlib.sha256(wav).hexdigest()}
        assert ask(mediaGrant=json.dumps(grant)).json()["info"]["duration"] == 0.5

        outside = tmp_path / "frameleaf-grant-2.bin"
        outside.write_bytes(wav)
        link = saved.with_name("frameleaf-grant-3.bin")
        link.symlink_to(outside)
        for bad in ({"mediaGrantPath": str(outside)}, {"mediaGrantPath": str(link)}, {"fileSha256": "0" * 64}):
            assert ask(mediaGrant=json.dumps({**grant, **bad})).status_code == 422
        # A descriptor in the task's own text is only text: it never names a file to read.
        assert ask(text=json.dumps(grant)).status_code == 400


def test_voice_cleanup_takes_its_settings_and_hands_over_long_sound_as_a_file(monkeypatch, tmp_path) -> None:
    class Voice:
        wav = b"short"

        def stream(self, samples, mode, strength, noises, humHz):
            if mode == "analyze":
                yield {"type": "analysis", "noises": ["wind"], "humHz": None}
                return
            yield {"type": "progress", "done": 1, "total": 1}
            yield {"type": "audio", "wav": self.wav, "seconds": 2.0, "sampleRate": 48_000}

    wav, model = to_voice_wav(np.zeros(48_000, dtype=np.float32)), Voice()
    with desktop(monkeypatch, tmp_path, spec("voice-cleanup", "audio", "deepfilternet3", "audio"), model) as (
        ask,
        _,
        _s,
    ):
        analysed = ask({"options": {"mode": "analyze"}}, image=wav).json()
        assert analysed == {"noises": ["wind"], "humHz": None, "seconds": 1.0}
        clean = {"options": {"mode": "clean", "strength": "light", "noises": ["wind"]}}
        answer = ask(clean, image=wav).json()
        assert b64decode(answer["base64"]) == b"short"
        assert answer["sha256"] == hashlib.sha256(b"short").hexdigest() and answer["seconds"] == 2.0
        model.wav = bytes(native_restoration.MAX_INLINE_BYTES + 1)
        large = ask(clean, image=wav).json()
        assert large["resultKind"] == "artifact-upload" and large["metadata"] == {"seconds": 2.0}
        from pathlib import Path

        assert Path(large["artifactFile"]).stat().st_size == native_restoration.MAX_INLINE_BYTES + 1
        assert ask({"options": {"mode": "sing"}}, image=wav).status_code == 422


def test_translation_and_animals(monkeypatch, tmp_path) -> None:
    class Translator:
        def predict(self, lines, source, target):
            return {"model": "m2m100-418m", "translations": [f"{source}>{target}:{line}" for line in lines]}

    translate = spec("speech-translate", "translation", "m2m100-418m", "text")
    with desktop(monkeypatch, tmp_path / "a", translate, Translator()) as (ask, _, _s):
        text = json.dumps({"source": "en", "target": "fr", "lines": ["hi", ""]})
        answer = ask(text=text, options={"language": "en", "targetLanguage": "fr"}).json()
        assert answer["translations"] == ["en>fr:hi", "en>fr:"]
        assert ask(text="hello").status_code == 400

    class Detector:
        def predict(self, image, minScore):
            assert minScore == 0.6
            return {"boxes": np.array([[1, 2, 30, 40]], np.float32), "scores": np.array([0.9]), "species": ["cat"]}

    import io

    from PIL import Image

    photo = io.BytesIO()
    Image.new("RGB", (64, 48)).save(photo, format="PNG")
    request = {"pet-recognition": {"detection": {"modelName": "dfine-s-coco", "options": {"minScore": 0.6}}}}
    detect = spec("animal-detect", "detection", "dfine-s-coco", "image")
    with desktop(monkeypatch, tmp_path / "b", detect, Detector()) as (ask, _, _s):
        answer = ask(request, image=photo.getvalue()).json()
        box = {"x1": 1, "y1": 2, "x2": 30, "y2": 40}
        assert answer == {
            "animals": [{"boundingBox": box, "species": "cat", "score": 0.9}],
            "imageWidth": 64,
            "imageHeight": 48,
        }


def test_a_speech_model_is_checked_where_the_desktop_stages_it(tmp_path) -> None:
    folder = tmp_path / "speech-transcribe" / "whisper-small"
    (folder / "audio").mkdir(parents=True)
    (folder / "audio" / "model.bin").write_bytes(b"weights")
    hashes = cache_hashes(folder)
    (folder / RECEIPT).write_text(json.dumps(hashes))
    binding_spec = spec("speech-transcribe", "audio", "whisper-small", "audio", hashes)
    binding_spec = binding_spec.model_copy(update={"engine": "whisper"})
    _, models = verify_models(binding_spec, tmp_path)
    assert isinstance(models[0], TranscribeModel) and models[0].model_path.is_file()


def test_a_cut_out_model_with_a_dot_in_its_name_passes_the_check(tmp_path) -> None:
    name = "frameleaf-florence2-sam2.1"
    folder = tmp_path / "subject-matte" / name
    (folder / "sam2.1").mkdir(parents=True)
    (folder / "sam2.1" / "config.json").write_bytes(b"{}")
    hashes = cache_hashes(folder)
    (folder / RECEIPT).write_text(json.dumps(hashes))
    binding_spec = spec("subject-matte", "segmentation", name, "image", hashes)
    _, models = verify_models(binding_spec.model_copy(update={"engine": "torch"}), tmp_path)
    assert models[0].cache_dir == folder


def test_mask_models_load_from_the_staged_folders(monkeypatch, tmp_path) -> None:
    monkeypatch.setattr(native_tasks.tempfile, "tempdir", str(tmp_path))
    for folder, model in zip(("florence2", "sam2.1"), MANIFEST, strict=True):
        (tmp_path / "staged" / folder).mkdir(parents=True)
        for name in model["files"]:
            (tmp_path / "staged" / folder / name).write_text(name)
    with ThreadPoolExecutor(8) as pool:  # first requests that arrive together
        cache = list(pool.map(native_tasks.pinned_snapshots, [tmp_path / "staged"] * 8))[0]
    assert not list(cache.rglob("partial-*"))
    for model in MANIFEST:
        repository = cache / "hub" / f"models--{model['repository'].replace('/', '--')}"
        assert (repository / "snapshots" / model["revision"] / "config.json").read_text() == "config.json"
    (tmp_path / "staged" / "florence2" / "config.json").unlink()
    with pytest.raises(FileNotFoundError):
        native_tasks._link_or_copy(tmp_path / "staged" / "florence2" / "config.json", tmp_path / "copy")


def test_upscaling_has_no_seams_and_keeps_the_size_asked_for(monkeypatch, tmp_path) -> None:
    import io
    from types import SimpleNamespace

    from PIL import Image

    class Enlarge:
        """Nearest-neighbour: any misplaced tile or mirrored edge left in the picture shows as a changed pixel."""

        def get_inputs(self):
            return [SimpleNamespace(name="input")]

        def run(self, _, feed):
            assert feed["input"].shape == (1, 3, 256, 256)
            return [feed["input"].repeat(4, axis=2).repeat(4, axis=3)]

    pixels = np.random.default_rng(1).integers(0, 256, (377, 190, 3), dtype=np.uint8)
    for height, width in ((377, 190), (188, 1), (20, 189)):
        photo = pixels[:height, :width]
        assert (native_restoration.upscale(photo, Enlarge()) == photo.repeat(4, axis=0).repeat(4, axis=1)).all()

    monkeypatch.setattr(native_restoration, "_session", lambda _: Enlarge())
    packed = io.BytesIO()
    Image.fromarray(pixels).save(packed, format="PNG", icc_profile=b"a wide colour space")
    faithful = spec("restoration-faithful", "restoration", "realesr-general-x4v3", "image")
    with desktop(monkeypatch, tmp_path, faithful, None) as (ask, _, _s):
        options = {"scale": 2, "maxWidth": 3840, "maxHeight": 377}
        answer = ask({"options": options}, image=packed.getvalue()).json()
        assert (answer["width"], answer["height"]) == (190, 377)
        restored = Image.open(io.BytesIO(b64decode(answer["base64"])))
        assert restored.size == (190, 377) and restored.info["icc_profile"] == b"a wide colour space"
        assert ask({"options": {**options, "scale": 3}}, image=packed.getvalue()).status_code == 400
        assert ask(image=packed.getvalue()).status_code == 422
        assert ask({"options": options}, image=b"not a photo").status_code == 400


def test_repair_fills_a_scratch_and_never_touches_a_face(monkeypatch, tmp_path) -> None:
    from types import SimpleNamespace

    import cv2

    class Fill:
        def get_inputs(self):
            return [SimpleNamespace(name="image"), SimpleNamespace(name="mask")]

        def run(self, _, feed):
            return [np.full_like(feed["image"], 0.5)]

    class Finder:
        def predict(self, image, minScore):
            whole = image.shape[:2] == (700, 900)
            return {"boxes": np.array([[600, 100, 800, 300]], np.float32) if whole else np.empty((0, 4))}

    photo = np.full((700, 900, 3), 120, np.uint8)
    cv2.line(photo, (100, 400), (300, 520), (255, 255, 255), 2)
    cv2.line(photo, (650, 150), (750, 250), (255, 255, 255), 2)
    monkeypatch.setattr(native_restoration, "_session", lambda _: Fill())
    monkeypatch.setattr(native_restoration, "_face_finder", lambda _: Finder())
    repaired, warnings = native_restoration.repair(photo, tmp_path)
    assert not warnings
    assert repaired[460, 200].tolist() == [128] * 3
    assert (repaired[100:300, 600:800] == photo[100:300, 600:800]).all()


def test_restoration_files_are_checked_before_the_worker_starts(tmp_path) -> None:
    name = "frameleaf-photo-repair"
    folder = tmp_path / "photo-repair" / name
    for part in ("visual", "detection"):
        (folder / part).mkdir(parents=True)
        (folder / part / "model.onnx").write_bytes(part.encode())
    hashes = cache_hashes(folder)
    (folder / RECEIPT).write_text(json.dumps(hashes))
    entries, _ = verify_models(spec("photo-repair", "restoration", name, "image", hashes), tmp_path)
    assert [entry["name"] for group in entries for entry in group] == [name]
    changed = {**hashes, "visual/model.onnx": "0" * 64}
    with pytest.raises(ValueError, match="native_staged_hash_mismatch"):
        verify_models(spec("photo-repair", "restoration", name, "image", changed), tmp_path)


def test_color_follows_the_brightness_and_refuses_a_photo_already_in_color(monkeypatch, tmp_path) -> None:
    import io
    from types import SimpleNamespace

    from PIL import Image

    class Blue:
        def get_inputs(self):
            return [SimpleNamespace(name="input")]

        def run(self, _, feed):
            assert feed["input"].shape == (1, 3, 512, 512)
            return [np.stack([np.zeros((512, 512)), np.full((512, 512), -40)])[None].astype(np.float32)]

    def png(pixels):
        packed = io.BytesIO()
        Image.fromarray(pixels).save(packed, format="PNG")
        return packed.getvalue()

    monkeypatch.setattr(native_restoration, "_session", lambda _: Blue())
    grey = np.tile(np.linspace(60, 200, 300, dtype=np.uint8)[None, :, None], (200, 1, 3))
    in_color = np.random.default_rng(2).integers(0, 256, (200, 300, 3), dtype=np.uint8)
    with desktop(monkeypatch, tmp_path, spec("colourise", "restoration", "ddcolor-onnx", "image"), None) as found:
        ask = found[0]
        answer = ask({"options": {}}, image=png(grey)).json()
        made = np.array(Image.open(io.BytesIO(b64decode(answer["base64"]))))
        assert made.shape == grey.shape and (made[..., 2] > made[..., 0]).all()
        assert answer["warnings"][0].startswith("suggested-colours")
        refused = ask({"options": {}}, image=png(in_color))
        assert refused.status_code == 400 and "already has colour" in refused.text


@pytest.mark.skipif(shutil.which("ffmpeg") is None, reason="needs FFmpeg")
def test_smooth_motion_makes_exactly_the_frames_asked_for(monkeypatch, tmp_path) -> None:
    import subprocess

    from frameleaf_ml.video_restoration import media

    monkeypatch.setattr(media, "PASSTHROUGH_TIMING", media.PASSTHROUGH_TIMING)  # put back after the test

    class Between:
        def run(self, _, feed):
            left, right = feed["input"][:, :3], feed["input"][:, 3:]
            return [left + (right - left) * feed["timestep"]]

    def clip(name, *source):
        path = tmp_path / name
        encode = ("-c:v", "libx264", "-pix_fmt", "yuv420p", "-colorspace", "bt709", "-c:a", "aac", str(path))
        subprocess.run(["ffmpeg", "-v", "error", *source, *encode], check=True)
        return path.read_bytes()

    pictures = ("-f", "lavfi", "-i", "testsrc2=size=320x180:rate=30000/1001")
    moving = clip("moving.mp4", *pictures, "-f", "lavfi", "-i", "sine", "-frames:v", "10", "-shortest")
    uneven = clip("uneven.mp4", *pictures, "-frames:v", "6", "-vf", "setpts=N*N*1001", "-fps_mode", "passthrough")
    monkeypatch.setattr(native_restoration, "_motion_session", lambda *_: Between())
    motion = spec("restoration-faithful", "restoration", native_restoration.SMOOTH_MOTION, "image")
    with desktop(monkeypatch, tmp_path, motion, None) as found:
        ask = found[0]
        for factor, trailing, count in ((2, False, 20), (4, True, 36)):
            options = {"interpolationFactor": factor, "trailingContextFrame": trailing}
            answer = ask({"options": options}, image=moving).json()
            assert (answer["width"], answer["height"], answer["frames"]) == (320, 180, count)
            made = tmp_path / f"made-{factor}.mp4"
            made.write_bytes(b64decode(answer["base64"]))
            facts = native_restoration.clip_facts(made, "ffmpeg")
            assert facts.frame_rate == Fraction(30000 * factor, 1001)
            assert facts.duration_ms == round(count * 1001 / (30 * factor))
            assert facts.color_space == "bt709" and facts.audio_codecs == ("aac",)
        smaller = {"interpolationFactor": 2, "maxWidth": 200, "maxHeight": 180}
        answer = ask({"options": smaller}, image=moving).json()
        assert (answer["width"], answer["height"], answer["frames"]) == (200, 112, 20)
        made = tmp_path / "smaller.mp4"
        made.write_bytes(b64decode(answer["base64"]))
        facts = native_restoration.clip_facts(made, "ffmpeg")
        assert (facts.width, facts.height) == (200, 112)
        assert ask({"options": {"interpolationFactor": 3}}, image=moving).status_code == 400
        assert ask({"options": {"interpolationFactor": 2}}, image=b"not a video").status_code == 400
        assert "steady" in ask({"options": {"interpolationFactor": 2}}, image=uneven).text
