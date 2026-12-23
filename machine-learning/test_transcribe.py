"""Studio captions: the `transcribe` task with a tiny fake Whisper model in place of faster-whisper."""

import hashlib
import io
import json
import wave
from pathlib import Path
from types import SimpleNamespace
from typing import Any, Iterator, cast

import numpy as np
import pytest
from fastapi.testclient import TestClient
from pydantic import ValidationError
from pytest_mock import MockerFixture

from frameleaf_ml import main
from frameleaf_ml.config import settings
from frameleaf_ml.metrics import InferenceMetrics
from frameleaf_ml.models import get_model_class
from frameleaf_ml.models.base import ModelUnavailableError
from frameleaf_ml.models.constants import TRANSCRIBE_MODEL_ALIAS, get_transcribe_model_file
from frameleaf_ml.models.transcribe import AudioFormatError, TranscribeModel, read_wav, resolve_transcribe_model
from frameleaf_ml.schemas import ModelTask, ModelType, validate_options


def wav(seconds: float = 1.0, rate: int = 16_000, channels: int = 1, width: int = 2) -> bytes:
    buffer = io.BytesIO()
    with wave.open(buffer, "wb") as writer:
        writer.setnchannels(channels)
        writer.setsampwidth(width)
        writer.setframerate(rate)
        frames = int(seconds * rate)
        tone = (np.sin(np.arange(frames * channels) / 10) * 8000).astype("<i2")
        writer.writeframes(tone.tobytes() if width == 2 else bytes(frames * channels * width))
    return buffer.getvalue()


class FakeWhisper:
    """faster-whisper's WhisperModel surface: `transcribe` answers lazy segments and the info."""

    supported_languages = ["en", "de", "yue"]

    def __init__(self, segments: list[tuple[float, float, str]], language: str = "en") -> None:
        self.segments = segments
        self.language = language
        self.calls: list[dict[str, Any]] = []
        self.decoded = 0

    def transcribe(self, audio: np.ndarray, **kwargs: Any) -> tuple[Iterator[Any], Any]:
        self.calls.append({"samples": len(audio), **kwargs})

        def generate() -> Iterator[Any]:
            for start, end, text in self.segments:
                self.decoded += 1
                words = [
                    SimpleNamespace(start=start + i * 0.25, end=start + (i + 1) * 0.25, word=f" {w}", probability=0.9)
                    for i, w in enumerate(text.split())
                ]
                yield SimpleNamespace(start=start, end=end, text=f" {text}", words=words)

        language = kwargs.get("language") or self.language
        return generate(), SimpleNamespace(
            language=language, language_probability=0.987654, duration=len(audio) / 16000
        )


def fake(model: TranscribeModel) -> FakeWhisper:
    return cast(FakeWhisper, model.session)


@pytest.fixture
def fake_model(tmp_path: Path) -> TranscribeModel:
    model = TranscribeModel("whisper-small", cache_dir=tmp_path)
    whisper = FakeWhisper([(0.0, 1.5, "hello there world"), (2.0, 3.25, "second line")])
    model.session = whisper  # type: ignore[assignment]
    model.loaded = True
    return model


class TestModel:
    def test_speech_identity_is_available_without_loading_model(self, mocker: MockerFixture) -> None:
        from frameleaf_ml.main import app

        mocker.patch.object(settings, "transcription_model", "whisper-small")
        response = TestClient(app).get("/transcribe/info")
        assert response.status_code == 200
        identity = response.json()
        assert identity["model"] == "whisper-small"
        assert len(identity["fingerprint"]) == 64
        mocker.patch.object(settings, "transcription_model", "whisper-large-v3-turbo")
        assert TestClient(app).get("/transcribe/info").json()["fingerprint"] != identity["fingerprint"]

    def test_speech_identity_is_unavailable_until_the_model_is_staged_when_downloads_are_off(
        self, tmp_path: Path, mocker: MockerFixture
    ) -> None:
        from frameleaf_ml.main import app

        mocker.patch.object(settings, "transcription_model", "whisper-small")
        mocker.patch.object(settings, "model_downloads", False)
        mocker.patch.object(TranscribeModel, "cached", new_callable=mocker.PropertyMock, return_value=False)
        assert TestClient(app).get("/transcribe/info").status_code == 503
        mocker.patch.object(TranscribeModel, "cached", new_callable=mocker.PropertyMock, return_value=True)
        assert TestClient(app).get("/transcribe/info").status_code == 200

    def test_routes_the_transcribe_task_to_whisper(self) -> None:
        assert get_model_class(TRANSCRIBE_MODEL_ALIAS, ModelType.AUDIO, ModelTask.TRANSCRIBE) is TranscribeModel

    def test_both_models_pin_every_file(self) -> None:
        for name, gpu in (("whisper-large-v3-turbo", True), ("whisper-small", False)):
            source = get_transcribe_model_file(name)
            assert source is not None and source.gpu is gpu and source.repo == name
            assert "audio/model.bin" in dict(source.files)
            assert all(path.startswith("audio/") and len(sha) == 64 for path, sha in source.files)

    def test_the_alias_picks_turbo_on_a_gpu_and_small_on_a_cpu(self, mocker: MockerFixture) -> None:
        mocker.patch.object(settings, "transcription_model", None)
        mocker.patch("frameleaf_ml.models.transcribe.cuda_device_count", return_value=1)
        assert resolve_transcribe_model(TRANSCRIBE_MODEL_ALIAS) == "whisper-large-v3-turbo"
        mocker.patch("frameleaf_ml.models.transcribe.cuda_device_count", return_value=0)
        assert resolve_transcribe_model(TRANSCRIBE_MODEL_ALIAS) == "whisper-small"
        mocker.patch.object(settings, "transcription_model", "whisper-large-v3-turbo")
        assert resolve_transcribe_model(TRANSCRIBE_MODEL_ALIAS) == "whisper-large-v3-turbo"
        assert resolve_transcribe_model("whisper-small") == "whisper-small"

    def test_options_are_a_closed_set(self) -> None:
        assert validate_options(ModelTask.TRANSCRIBE, ModelType.AUDIO, {"language": "en", "wordTimestamps": False}) == {
            "language": "en",
            "wordTimestamps": False,
        }
        for bad in ({"language": "en-US"}, {"temperature": 0.2}, {"language": "../x"}):
            with pytest.raises(ValidationError):
                validate_options(ModelTask.TRANSCRIBE, ModelType.AUDIO, bad)

    def test_streams_info_then_segments_with_words(self, fake_model: TranscribeModel) -> None:
        items = list(fake_model.stream(np.zeros(16000 * 4, dtype=np.float32), language=None))
        assert items[0] == {
            "type": "info",
            "model": "whisper-small",
            "fingerprint": "74e53dc16856b9772f1896b6b6421b5a05b9dab636ea690351022efd8f53fabc",
            "language": "en",
            "languageProbability": 0.9877,
            "duration": 4.0,
        }
        assert items[1]["text"] == "hello there world"
        assert [w["text"] for w in items[1]["words"]] == [" hello", " there", " world"]
        assert items[2] == {
            "type": "segment",
            "start": 2.0,
            "end": 3.25,
            "text": "second line",
            "words": [
                {"start": 2.0, "end": 2.25, "text": " second"},
                {"start": 2.25, "end": 2.5, "text": " line"},
            ],
        }
        call = fake(fake_model).calls[0]
        assert call["word_timestamps"] is True and call["vad_filter"] is True and call["language"] is None

    def test_decoding_is_lazy(self, fake_model: TranscribeModel) -> None:
        items = fake_model.stream(np.zeros(16000, dtype=np.float32))
        next(items)
        next(items)
        items.close()
        assert fake(fake_model).decoded == 1

    def test_predict_collects_the_stream(self, fake_model: TranscribeModel) -> None:
        result = fake_model.predict(np.zeros(16000, dtype=np.float32), language="de")
        assert result["language"] == "de" and len(result["segments"]) == 2

    def test_reads_only_16khz_mono_pcm(self) -> None:
        samples = read_wav(wav(0.5))
        assert samples.dtype == np.float32 and samples.size == 8000 and np.abs(samples).max() <= 1.0
        for bad in (wav(0.5, rate=44_100), wav(0.5, channels=2), b"not a wav", wav(0)):
            with pytest.raises(AudioFormatError):
                read_wav(bad)

    def test_downloads_and_checks_every_pinned_file(self, tmp_path: Path, mocker: MockerFixture) -> None:
        sut = TranscribeModel("whisper-small", cache_dir=tmp_path)
        source = get_transcribe_model_file("whisper-small")
        assert source is not None
        contents = {path: path.encode() for path, _ in source.files}
        pinned = {path: hashlib.sha256(data).hexdigest() for path, data in contents.items()}

        def fake_download(repo: str, **kwargs: Any) -> None:
            assert repo == "whisper-small" and kwargs == {"allow_patterns": ["audio/*"]}
            for path, data in contents.items():
                (tmp_path / path).parent.mkdir(parents=True, exist_ok=True)
                (tmp_path / path).write_bytes(data)

        mocker.patch(
            "frameleaf_ml.models.transcribe.get_transcribe_model_file",
            return_value=source._replace(files=tuple(pinned.items())),
        )
        mocker.patch.object(sut, "_download_from_source", side_effect=fake_download)
        sut.download()
        assert all((tmp_path / path).is_file() for path in pinned)

    def test_rejects_and_removes_a_file_that_fails_its_checksum(self, tmp_path: Path, mocker: MockerFixture) -> None:
        sut = TranscribeModel("whisper-small", cache_dir=tmp_path)
        source = get_transcribe_model_file("whisper-small")
        assert source is not None

        def fake_download(repo: str, **kwargs: Any) -> None:
            for path, _ in source.files:
                (tmp_path / path).parent.mkdir(parents=True, exist_ok=True)
                (tmp_path / path).write_bytes(b"other bytes")

        mocker.patch.object(sut, "_download_from_source", side_effect=fake_download)
        with pytest.raises(ModelUnavailableError, match="checksum"):
            sut.download()
        assert not sut.cached

    def test_a_cached_file_from_an_older_pin_is_a_miss_and_is_removed(
        self, tmp_path: Path, mocker: MockerFixture
    ) -> None:
        sut = TranscribeModel("whisper-small", cache_dir=tmp_path)
        source = get_transcribe_model_file("whisper-small")
        assert source is not None
        pinned = {path: hashlib.sha256(path.encode()).hexdigest() for path, _ in source.files}
        mocker.patch(
            "frameleaf_ml.models.transcribe.get_transcribe_model_file",
            return_value=source._replace(files=tuple(pinned.items())),
        )
        for path in pinned:
            (tmp_path / path).parent.mkdir(parents=True, exist_ok=True)
            (tmp_path / path).write_bytes(path.encode())
        assert sut.cached
        stale = next(iter(pinned))
        (tmp_path / stale).write_bytes(b"an older model")
        assert not sut.cached
        assert not (tmp_path / stale).exists()

    def test_an_unknown_model_name_is_unavailable(self, tmp_path: Path, mocker: MockerFixture) -> None:
        sut = TranscribeModel("whisper-enormous", cache_dir=tmp_path)
        download = mocker.patch.object(sut, "_download_from_source")
        with pytest.raises(ModelUnavailableError, match="not a transcription model"):
            sut.download()
        download.assert_not_called()


def entries(**options: Any) -> str:
    return json.dumps({"transcribe": {"audio": {"modelName": TRANSCRIBE_MODEL_ALIAS, "options": options}}})


def lines(body: str) -> list[dict[str, Any]]:
    return [json.loads(line) for line in body.splitlines() if line]


class TestEndpoint:
    @pytest.fixture
    def served(self, fake_model: TranscribeModel, mocker: MockerFixture) -> TranscribeModel:
        async def get(*args: Any, **kwargs: Any) -> TranscribeModel:
            assert args[:3] == (TRANSCRIBE_MODEL_ALIAS, ModelType.AUDIO, ModelTask.TRANSCRIBE)
            return fake_model

        mocker.patch("frameleaf_ml.main.model_cache.get", side_effect=get)
        return fake_model

    def test_streams_ndjson(self, served: TranscribeModel, deployed_app: TestClient) -> None:
        response = deployed_app.post(
            "http://localhost:3003/transcribe",
            data={"entries": entries(language="en")},
            files={"audio": wav(4.0)},
        )
        assert response.status_code == 200
        assert response.headers["content-type"].startswith("application/x-ndjson")
        body = lines(response.text)
        assert [item["type"] for item in body] == ["info", "segment", "segment", "done"]
        assert body[0]["language"] == "en" and body[0]["model"] == "whisper-small"
        assert fake(served).calls[0]["samples"] == 64_000

    def test_speech_identity_survives_memory_pressure_and_reuses_the_transcription_session(
        self, served: TranscribeModel, deployed_app: TestClient, mocker: MockerFixture
    ) -> None:
        from frameleaf_ml import main
        from frameleaf_ml.transcription_memory import AudioMemoryBudget

        mocker.patch.object(settings, "transcription_model", "whisper-small")
        mocker.patch.object(main, "audio_memory_budget", AudioMemoryBudget(1))
        session = served.session
        active = main.active_requests
        identity = deployed_app.get("/transcribe/info").json()
        assert main.active_requests == active
        busy = deployed_app.post("/transcribe", data={"entries": entries()}, files={"audio": wav()})
        assert busy.status_code == 503 and busy.json()["detail"] == "ml_worker_busy"
        assert not fake(served).calls
        mocker.patch.object(main, "audio_memory_budget", AudioMemoryBudget(16000 * 6))
        answer = deployed_app.post("/transcribe", data={"entries": entries()}, files={"audio": wav()})
        assert answer.status_code == 200
        assert lines(answer.text)[0]["fingerprint"] == identity["fingerprint"]
        assert served.session is session and main.active_requests == active

    def test_refuses_audio_that_is_not_16khz_mono_pcm(self, served: TranscribeModel, deployed_app: TestClient) -> None:
        response = deployed_app.post(
            "http://localhost:3003/transcribe", data={"entries": entries()}, files={"audio": wav(1.0, rate=48_000)}
        )
        assert response.status_code == 400

    def test_refuses_a_language_whisper_does_not_know(self, served: TranscribeModel, deployed_app: TestClient) -> None:
        response = deployed_app.post(
            "http://localhost:3003/transcribe", data={"entries": entries(language="xx")}, files={"audio": wav(1.0)}
        )
        assert response.status_code == 400

    def test_refuses_unknown_options(self, deployed_app: TestClient) -> None:
        response = deployed_app.post(
            "http://localhost:3003/transcribe", data={"entries": entries(beam=9)}, files={"audio": wav(1.0)}
        )
        assert response.status_code == 422

    def test_refuses_other_tasks(self, deployed_app: TestClient) -> None:
        response = deployed_app.post(
            "http://localhost:3003/transcribe",
            data={"entries": json.dumps({"inpaint": {"visual": {"modelName": "frameleaf-inpaint"}}})},
            files={"audio": wav(1.0)},
        )
        assert response.status_code == 400

    def test_a_failure_after_the_stream_starts_is_an_error_line(
        self, served: TranscribeModel, deployed_app: TestClient, mocker: MockerFixture
    ) -> None:
        def broken(audio: np.ndarray, **kwargs: Any) -> tuple[Iterator[Any], Any]:
            def generate() -> Iterator[Any]:
                raise RuntimeError("CUDA out of memory")
                yield  # pragma: no cover

            return generate(), SimpleNamespace(language="en", language_probability=1.0, duration=1.0)

        metrics = InferenceMetrics()
        mocker.patch.object(main, "inference_metrics", metrics)
        mocker.patch.object(served.session, "transcribe", side_effect=broken)
        response = deployed_app.post(
            "http://localhost:3003/transcribe", data={"entries": entries()}, files={"audio": wav(1.0)}
        )
        body = lines(response.text)
        assert response.status_code == 200
        assert body[-1] == {"type": "error", "message": "Transcription failed"}
        assert metrics.registry.get_sample_value("frameleaf_ml_request_errors_total", {"task": "transcribe"}) == 1

    def test_a_worker_without_the_model_answers_503(
        self, tmp_path: Path, mocker: MockerFixture, deployed_app: TestClient
    ) -> None:
        sut = TranscribeModel("whisper-small", cache_dir=tmp_path)
        mocker.patch.object(sut, "_download", side_effect=ModelUnavailableError("not on the mirror"))

        async def get(*args: Any, **kwargs: Any) -> TranscribeModel:
            return sut

        mocker.patch("frameleaf_ml.main.model_cache.get", side_effect=get)
        response = deployed_app.post(
            "http://localhost:3003/transcribe", data={"entries": entries()}, files={"audio": wav(1.0)}
        )
        assert response.status_code == 503


@pytest.mark.asyncio
async def test_transcription_is_active_before_stream_start_and_releases_on_send_failure(fake_model, monkeypatch):
    from unittest.mock import AsyncMock

    from fastapi import UploadFile

    from frameleaf_ml import main
    from frameleaf_ml.transcription_memory import AudioMemoryBudget

    budget = AudioMemoryBudget(16000 * 6)
    monkeypatch.setattr(main, "audio_memory_budget", budget)
    monkeypatch.setattr(main.model_cache, "get", AsyncMock(return_value=fake_model))
    before = main.active_requests
    response = await main.transcribe(
        entries=(
            [{"name": TRANSCRIBE_MODEL_ALIAS, "type": ModelType.AUDIO, "task": ModelTask.TRANSCRIBE, "options": {}}],
            [],
        ),
        audio=UploadFile(file=io.BytesIO(wav())),
    )
    try:
        assert main.active_requests == before + 1
    finally:

        async def disconnected(message):
            raise OSError("synthetic disconnect before stream start")

        with pytest.raises(Exception):
            await response({"type": "http", "asgi": {"spec_version": "2.4"}}, AsyncMock(), disconnected)
    assert main.active_requests == before
    # A new full-size reservation is possible after the response fails before its first segment.
    budget.reserve(16000 * 6).release()


@pytest.mark.asyncio
async def test_transcription_refuses_memory_pressure_before_decoding(fake_model, monkeypatch):
    from unittest.mock import Mock

    from fastapi import UploadFile

    from frameleaf_ml import main
    from frameleaf_ml.inference_executor import InferenceBusy
    from frameleaf_ml.transcription_memory import AudioMemoryBudget

    decode = Mock(side_effect=AssertionError("decoded before memory admission"))
    monkeypatch.setattr(main, "audio_memory_budget", AudioMemoryBudget(1))
    monkeypatch.setattr(main, "read_wav", decode)
    with pytest.raises(InferenceBusy):
        await main.transcribe(
            entries=(
                [
                    {
                        "name": TRANSCRIBE_MODEL_ALIAS,
                        "type": ModelType.AUDIO,
                        "task": ModelTask.TRANSCRIBE,
                        "options": {},
                    }
                ],
                [],
            ),
            audio=UploadFile(file=io.BytesIO(wav())),
        )
    decode.assert_not_called()


@pytest.mark.asyncio
async def test_model_load_failure_does_not_retain_decoded_audio_in_its_traceback(monkeypatch):
    import weakref
    from unittest.mock import AsyncMock

    from fastapi import HTTPException, UploadFile

    from frameleaf_ml import main
    from frameleaf_ml.transcription_memory import AudioMemoryBudget

    references = []

    def decode(_file):
        result = np.zeros(16000, dtype=np.float32)
        references.append(weakref.ref(result))
        return result

    monkeypatch.setattr(main, "audio_memory_budget", AudioMemoryBudget(16000 * 6))
    monkeypatch.setattr(main, "read_wav", decode)
    monkeypatch.setattr(main.model_cache, "get", AsyncMock(side_effect=HTTPException(503, "synthetic unavailable")))
    with pytest.raises(HTTPException) as failure:
        await main.transcribe(
            entries=(
                [
                    {
                        "name": TRANSCRIBE_MODEL_ALIAS,
                        "type": ModelType.AUDIO,
                        "task": ModelTask.TRANSCRIBE,
                        "options": {},
                    }
                ],
                [],
            ),
            audio=UploadFile(file=io.BytesIO(wav())),
        )
    assert failure.value.status_code == 503
    assert references and references[0]() is None


def test_expanded_speech_models_pin_whisper_large_v3_and_parakeet_tdt() -> None:
    whisper = get_transcribe_model_file("whisper-large-v3")
    assert whisper is not None and whisper.gpu is True
    assert "audio/model.bin" in dict(whisper.files)
    assert all(len(sha) == 64 for _, sha in whisper.files)

    parakeet = get_transcribe_model_file("parakeet-tdt-0.6b-v3")
    assert parakeet is not None and parakeet.gpu is True
    files = dict(parakeet.files)
    assert {"nemo128.onnx", "encoder-model.int8.onnx", "decoder_joint-model.int8.onnx", "vocab.txt"} <= set(files)
    assert all(len(sha) == 64 for sha in files.values())


def test_parakeet_tdt_streams_info_and_decoded_words_and_supports_25_languages(tmp_path: Path) -> None:
    vocab = {0: "\u2581hello", 1: "\u2581world", 2: "<blk>"}

    class FakePre:
        def get_inputs(self):
            return [SimpleNamespace(name="audio_signal"), SimpleNamespace(name="length")]

        def run(self, _names, feed):
            n = int(feed["length"][0])
            return np.zeros((1, 80, max(1, n // 160)), dtype=np.float32), np.array([2], dtype=np.int64)

    class FakeEnc:
        def get_inputs(self):
            return [SimpleNamespace(name="audio_signal"), SimpleNamespace(name="length")]

        def run(self, _names, _feed):
            return np.zeros((1, 512, 2), dtype=np.float32), np.array([2], dtype=np.int64)

    class FakeDec:
        def __init__(self) -> None:
            self.step = 0

        def run(self, _names, _feed):
            # vocab_size=3, duration buckets=[0, 1] -> step=1 advances t by 1
            logits = np.full((1, 1, 5), -10.0, dtype=np.float32)
            if self.step == 0:
                logits[0, 0, 0] = 10.0  # "▁hello"
                logits[0, 0, 4] = 10.0  # step=1
            elif self.step == 1:
                logits[0, 0, 1] = 10.0  # "▁world"
                logits[0, 0, 4] = 10.0  # step=1
            else:
                logits[0, 0, 2] = 10.0  # "<blk>"
                logits[0, 0, 4] = 10.0
            self.step += 1
            s1 = np.zeros((2, 1, 640), dtype=np.float32)
            s2 = np.zeros((2, 1, 640), dtype=np.float32)
            return [logits, None, s1, s2]

    model = TranscribeModel("parakeet-tdt-0.6b-v3", cache_dir=tmp_path)
    model.session = {  # type: ignore[assignment]
        "kind": "parakeet",
        "preprocessor": FakePre(),
        "encoder": FakeEnc(),
        "decoder": FakeDec(),
        "vocab": vocab,
        "blank_id": 2,
    }
    model.loaded = True

    assert {"en", "fr", "de", "es", "pl", "uk"} <= model.languages
    assert len(model.languages) == 25

    events = list(model.stream(np.zeros(16000, dtype=np.float32), language="en", wordTimestamps=True))
    assert events[0]["type"] == "info"
    assert events[0]["model"] == "parakeet-tdt-0.6b-v3"
    assert events[0]["duration"] == 1.0
    assert events[1]["type"] == "segment"
    assert events[1]["text"] == "hello world"
    assert [w["text"] for w in events[1]["words"]] == [" hello", " world"]

    model.session["decoder"] = FakeDec()  # type: ignore[index]
    no_words = list(model.stream(np.zeros(16000, dtype=np.float32), wordTimestamps=False))
    assert no_words[1]["words"] == []

    empty_events = list(model.stream(np.zeros(0, dtype=np.float32)))
    assert len(empty_events) == 1 and empty_events[0]["duration"] == 0.0


def test_parakeet_tdt_chunks_long_audio_and_offsets_timestamps(tmp_path: Path) -> None:
    from frameleaf_ml.models.transcribe import (
        PARAKEET_CHUNK_SECONDS,
        PARAKEET_MAX_SEGMENT_CHARS,
        PARAKEET_MAX_SEGMENT_WORDS,
        SAMPLE_RATE,
        _split_parakeet_segments,
    )

    vocab = {0: "\u2581hello", 1: "<blk>"}
    chunk_lengths: list[int] = []

    class FakePre:
        def get_inputs(self):
            return [SimpleNamespace(name="audio_signal"), SimpleNamespace(name="length")]

        def run(self, _names, feed):
            n = int(feed["length"][0])
            chunk_lengths.append(n)
            return np.zeros((1, 80, 2), dtype=np.float32), np.array([1], dtype=np.int64)

    class FakeEnc:
        def get_inputs(self):
            return [SimpleNamespace(name="audio_signal"), SimpleNamespace(name="length")]

        def run(self, _names, _feed):
            return np.zeros((1, 512, 1), dtype=np.float32), np.array([1], dtype=np.int64)

    class FakeDec:
        def run(self, _names, _feed):
            # vocab_size=2, duration buckets=[0, 1] -> emit "▁hello" and advance by 1
            logits = np.full((1, 1, 4), -10.0, dtype=np.float32)
            logits[0, 0, 0] = 10.0
            logits[0, 0, 3] = 10.0
            return [logits, None, np.zeros((2, 1, 640), dtype=np.float32), np.zeros((2, 1, 640), dtype=np.float32)]

    model = TranscribeModel("parakeet-tdt-0.6b-v3", cache_dir=tmp_path)
    model.session = {  # type: ignore[assignment]
        "kind": "parakeet",
        "preprocessor": FakePre(),
        "encoder": FakeEnc(),
        "decoder": FakeDec(),
        "vocab": vocab,
        "blank_id": 1,
    }
    model.loaded = True

    total_seconds = PARAKEET_CHUNK_SECONDS * 2 + 5
    audio = np.zeros(total_seconds * SAMPLE_RATE, dtype=np.float32)
    events = list(model.stream(audio, language="en", wordTimestamps=True))

    assert len(chunk_lengths) == 3
    assert all(length <= PARAKEET_CHUNK_SECONDS * SAMPLE_RATE for length in chunk_lengths)
    assert sum(chunk_lengths) == len(audio)

    segments = [event for event in events if event["type"] == "segment"]
    assert len(segments) == 3
    assert [seg["start"] for seg in segments] == [0.0, float(PARAKEET_CHUNK_SECONDS), float(PARAKEET_CHUNK_SECONDS * 2)]

    # Verify _split_parakeet_segments caps very dense segments below server Zod bounds.
    many_words = [{"start": i * 0.01, "end": (i + 1) * 0.01, "text": " word"} for i in range(1200)]
    split = list(_split_parakeet_segments(many_words, 20.0, True))
    assert len(split) >= 3
    assert all(len(seg["words"]) <= PARAKEET_MAX_SEGMENT_WORDS for seg in split)
    assert all(len(seg["text"]) <= PARAKEET_MAX_SEGMENT_CHARS for seg in split)


def test_parakeet_load_uses_model_default_threads_when_intra_op_setting_is_zero(
    tmp_path: Path, mocker: MockerFixture
) -> None:
    (tmp_path / "vocab.txt").write_text("\u2581hi 0\n<blk> 1\n", encoding="utf-8")
    mocker.patch.object(settings, "model_intra_op_threads", 0)
    ort_mock = mocker.patch("frameleaf_ml.sessions.ort.OrtSession", return_value=mocker.Mock())

    model = TranscribeModel("parakeet-tdt-0.6b-v3", cache_dir=tmp_path)
    loaded = model._load_parakeet()

    assert loaded["kind"] == "parakeet"
    assert ort_mock.call_count == 3
    assert all(
        call.kwargs["threads"] == model.threads and call.kwargs["threads"] > 0 for call in ort_mock.call_args_list
    )


class FakeDetector(FakeWhisper):
    """A Whisper that also answers `detect_language`, as faster-whisper does."""

    def __init__(self, language: str, probability: float) -> None:
        super().__init__([(0.0, 1.0, "from whisper")], language)
        self.probability = probability
        self.detections = 0

    def detect_language(self, audio: np.ndarray, **kwargs: Any) -> tuple[str, float, list[tuple[str, float]]]:
        self.detections += 1
        assert kwargs == {"vad_filter": True}
        return self.language, self.probability, [(self.language, self.probability)]


def auto_model(
    tmp_path: Path, mocker: MockerFixture, language: str, probability: float, with_parakeet: bool = True
) -> tuple[TranscribeModel, FakeDetector, Any]:
    """`parakeet-auto` over a fake Whisper and a Parakeet half that answers one fixed segment."""
    mocker.patch.object(settings, "transcription_model", "whisper-small")
    whisper = TranscribeModel("whisper-small", cache_dir=tmp_path)
    detector = FakeDetector(language, probability)
    detector.supported_languages = ["en", "de", "ja"]
    whisper.session = detector  # type: ignore[assignment]
    whisper.loaded = True
    parakeet = TranscribeModel("parakeet-tdt-0.6b-v3", cache_dir=tmp_path)
    parakeet.session = {"kind": "parakeet"}  # type: ignore[assignment]
    parakeet.loaded = True
    mocker.patch.object(
        TranscribeModel,
        "_stream_parakeet",
        autospec=True,
        side_effect=lambda self, audio, language=None, wordTimestamps=True: iter(
            [
                {
                    "type": "info",
                    "model": "parakeet-tdt-0.6b-v3",
                    "fingerprint": "0" * 64,
                    "language": language or "en",
                    "languageProbability": 1.0,
                    "duration": 1.0,
                },
                {"type": "segment", "start": 0.0, "end": 1.0, "text": "from parakeet", "words": []},
            ]
        ),
    )
    model = TranscribeModel("parakeet-auto", cache_dir=tmp_path)
    model.session = {"kind": "auto", "whisper": whisper, "parakeet": parakeet if with_parakeet else None}  # type: ignore[assignment]
    model.loaded = True
    return model, detector, TranscribeModel._stream_parakeet


class TestParakeetAuto:
    """FL-2375: Parakeet only for its own languages, Whisper otherwise, one identity either way."""

    audio = np.zeros(16000, dtype=np.float32)

    def identity(self) -> dict[str, str]:
        from frameleaf_ml.models.transcribe import transcription_identity

        return transcription_identity("parakeet-auto")

    def test_identity_names_the_composite_and_follows_both_pins(self, mocker: MockerFixture) -> None:
        from frameleaf_ml.models.transcribe import transcription_identity

        mocker.patch.object(settings, "transcription_model", "whisper-small")
        small = self.identity()
        assert small["model"] == "parakeet-auto" and len(small["fingerprint"]) == 64
        assert small["fingerprint"] not in {
            transcription_identity("whisper-small")["fingerprint"],
            transcription_identity("parakeet-tdt-0.6b-v3")["fingerprint"],
        }
        mocker.patch.object(settings, "transcription_model", "whisper-large-v3-turbo")
        assert self.identity()["fingerprint"] != small["fingerprint"]
        # A worker told to use Parakeet (or the composite itself) still needs a Whisper half.
        mocker.patch("frameleaf_ml.models.transcribe.cuda_device_count", return_value=0)
        for configured in ("parakeet-tdt-0.6b-v3", "parakeet-auto"):
            mocker.patch.object(settings, "transcription_model", configured)
            assert self.identity() == small

    def test_a_supported_language_goes_to_parakeet(self, tmp_path: Path, mocker: MockerFixture) -> None:
        model, detector, parakeet = auto_model(tmp_path, mocker, "de", 0.93)
        items = list(model.stream(self.audio, language=None))
        assert items[0] == {
            "type": "info",
            **self.identity(),
            "language": "de",
            "languageProbability": 0.93,
            "duration": 1.0,
        }
        assert [item["text"] for item in items[1:]] == ["from parakeet"]
        assert detector.detections == 1 and detector.calls == []
        assert parakeet.call_args.kwargs["language"] == "de"  # type: ignore[attr-defined]

    def test_an_unsupported_language_goes_to_whisper(self, tmp_path: Path, mocker: MockerFixture) -> None:
        model, detector, parakeet = auto_model(tmp_path, mocker, "ja", 0.97)
        items = list(model.stream(self.audio, language=None))
        assert {k: items[0][k] for k in ("model", "fingerprint", "language")} == {**self.identity(), "language": "ja"}
        assert [item["text"] for item in items[1:]] == ["from whisper"]
        assert detector.calls[0]["language"] == "ja"
        parakeet.assert_not_called()  # type: ignore[attr-defined]

    def test_an_unsure_detection_goes_to_whisper_undecided(self, tmp_path: Path, mocker: MockerFixture) -> None:
        model, detector, parakeet = auto_model(tmp_path, mocker, "en", 0.41)
        items = list(model.stream(self.audio, language=None))
        assert {k: items[0][k] for k in ("model", "fingerprint")} == self.identity()
        assert [item["text"] for item in items[1:]] == ["from whisper"]
        assert detector.calls[0]["language"] is None
        parakeet.assert_not_called()  # type: ignore[attr-defined]

    def test_a_failed_detection_goes_to_whisper(self, tmp_path: Path, mocker: MockerFixture) -> None:
        model, detector, parakeet = auto_model(tmp_path, mocker, "en", 0.99)
        mocker.patch.object(detector, "detect_language", side_effect=ValueError("no speech"))
        assert [item["text"] for item in list(model.stream(self.audio))[1:]] == ["from whisper"]
        parakeet.assert_not_called()  # type: ignore[attr-defined]

    @pytest.mark.parametrize(("language", "engine"), [("fr", "from parakeet"), ("ja", "from whisper")])
    def test_a_named_language_is_routed_without_detection(
        self, tmp_path: Path, mocker: MockerFixture, language: str, engine: str
    ) -> None:
        model, detector, _ = auto_model(tmp_path, mocker, "en", 0.99)
        items = list(model.stream(self.audio, language=language))
        assert {k: items[0][k] for k in ("model", "fingerprint", "language")} == {
            **self.identity(),
            "language": language,
        }
        assert [item["text"] for item in items[1:]] == [engine]
        assert detector.detections == 0

    def test_without_parakeet_everything_goes_to_whisper(self, tmp_path: Path, mocker: MockerFixture) -> None:
        model, detector, parakeet = auto_model(tmp_path, mocker, "de", 0.93, with_parakeet=False)
        for language in (None, "de"):
            items = list(model.stream(self.audio, language=language))
            assert {k: items[0][k] for k in ("model", "fingerprint")} == self.identity()
            assert [item["text"] for item in items[1:]] == ["from whisper"]
        assert detector.detections == 0
        assert model.languages == {"en", "de", "ja"}
        parakeet.assert_not_called()  # type: ignore[attr-defined]

    def test_loads_whisper_alone_when_parakeet_cannot_load(self, tmp_path: Path, mocker: MockerFixture) -> None:
        mocker.patch.object(settings, "transcription_model", "whisper-small")
        loaded: list[str] = []

        def load(self: TranscribeModel, **_: Any) -> None:
            if self.model_name != "whisper-small":
                raise ModelUnavailableError("Parakeet is not staged")
            loaded.append(self.model_name)

        model = TranscribeModel("parakeet-auto", cache_dir=tmp_path)
        mocker.patch.object(TranscribeModel, "load", autospec=True, side_effect=load)
        session = model._load()
        assert loaded == ["whisper-small"] and session["parakeet"] is None
        assert session["whisper"].model_name == "whisper-small"

    def test_is_staged_when_its_whisper_half_is(self, tmp_path: Path, mocker: MockerFixture) -> None:
        from frameleaf_ml.main import app

        mocker.patch.object(settings, "transcription_model", "whisper-small")
        mocker.patch.object(settings, "model_downloads", False)
        mocker.patch.object(settings, "cache_folder", tmp_path)
        client = TestClient(app)
        assert client.get("/transcribe/info", params={"model": "parakeet-auto"}).status_code == 503
        source = get_transcribe_model_file("whisper-small")
        assert source is not None
        mocker.patch(
            "frameleaf_ml.models.transcribe.file_sha256",
            side_effect=lambda file: dict(source.files)[f"audio/{file.name}"],
        )
        (tmp_path / "transcribe" / "whisper-small" / "audio").mkdir(parents=True)
        for path, _ in source.files:
            (tmp_path / "transcribe" / "whisper-small" / path).write_bytes(b"x")
        response = client.get("/transcribe/info", params={"model": "parakeet-auto"})
        assert response.status_code == 200 and response.json() == self.identity()
        assert client.get("/transcribe/info", params={"model": "nope"}).status_code == 503
        assert client.get("/transcribe/info").json()["model"] == "whisper-small"
