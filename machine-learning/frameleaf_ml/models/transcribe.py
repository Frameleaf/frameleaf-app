"""Studio captions: Whisper speech to text through faster-whisper (CTranslate2), owner decision 2026-10-09.

Speech indexing asks for `parakeet-auto` by default (FL-2375): Parakeet TDT for a clip in one of its 25
languages, this worker's Whisper model for anything else, reported under one model name and fingerprint.

The server sends one clip's audio as a 16 kHz mono 16-bit PCM WAV and asks for `frameleaf-transcribe`.
That name stands for the worker's own choice of model: `MACHINE_LEARNING_TRANSCRIPTION_MODEL` when an
administrator set one, otherwise whisper-large-v3-turbo on a CUDA GPU and whisper-small on a CPU. The
model files come from the model source (`frameleaf/<model>/audio/*`) and are pinned by SHA-256.

The answer is a stream (`stream()`): the detected language first, then one segment at a time with its
words, so the server can report progress and stop the work by closing the connection
(docs/docs/developer/studio-graph-protocol-v1.md, section 15.1).
"""

from __future__ import annotations

import hashlib
import io
import struct
import wave
from collections.abc import Generator
from pathlib import Path
from typing import Any, BinaryIO

import numpy as np
from numpy.typing import NDArray

from frameleaf_ml.config import log, model_source_url, settings
from frameleaf_ml.models.base import MODEL_SOURCE_ORG, InferenceModel, ModelUnavailableError
from frameleaf_ml.models.constants import (
    PARAKEET_LANGUAGES,
    PARAKEET_MODEL,
    TRANSCRIBE_AUTO_MODEL,
    TRANSCRIBE_MODEL_ALIAS,
    default_transcribe_model,
    get_transcribe_model_file,
    is_parakeet_model,
)
from frameleaf_ml.schemas import ModelFormat, ModelTask, ModelType

SAMPLE_RATE = 16_000
# Four hours of 16 kHz mono 16-bit audio; the server refuses longer clips before sending them.
MAX_SECONDS = 4 * 60 * 60
# Parakeet Conformer attention scales quadratically with length and the server enforces a 4096-char / 2048-word
# ceiling per NDJSON segment; process long clips in bounded 30-second windows split on local quiet points.
PARAKEET_CHUNK_SECONDS = 30
PARAKEET_SEARCH_TAIL_SECONDS = 5
PARAKEET_MAX_SEGMENT_WORDS = 512
PARAKEET_MAX_SEGMENT_CHARS = 3000
# `parakeet-auto` hands a clip to Parakeet only when Whisper is at least this sure of a Parakeet language.
AUTO_LANGUAGE_CONFIDENCE = 0.6


class AudioFormatError(ValueError):
    """The upload is not 16 kHz mono 16-bit PCM WAV, or is empty or too long."""


def wav_memory_bytes(file: BinaryIO | bytes) -> int:
    """Validate without reading PCM; size PCM plus one float buffer and restore the caller's offset."""
    stream = io.BytesIO(file) if isinstance(file, bytes) else file
    start = stream.tell()
    try:
        with wave.open(stream, "rb") as reader:
            if reader.getnchannels() != 1 or reader.getsampwidth() != 2 or reader.getframerate() != SAMPLE_RATE:
                raise AudioFormatError("Audio must be 16 kHz mono 16-bit PCM WAV")
            frames = reader.getnframes()
            if frames <= 0:
                raise AudioFormatError("The audio is empty")
            if frames > MAX_SECONDS * SAMPLE_RATE:
                raise AudioFormatError(f"The audio is longer than {MAX_SECONDS // 3600} hours")
        stream.seek(0, io.SEEK_END)
        physical_end = stream.tell()
        stream.seek(start)
        riff, size, kind = struct.unpack("<4sI4s", stream.read(12))
        riff_end = start + 8 + size
        if riff != b"RIFF" or kind != b"WAVE" or riff_end > physical_end:
            raise AudioFormatError("The WAV is truncated")
        data_bytes: int | None = None
        while stream.tell() < riff_end:
            if riff_end - stream.tell() < 8:
                raise AudioFormatError("The WAV chunk header is truncated")
            chunk, length = struct.unpack("<4sI", stream.read(8))
            chunk_end = stream.tell() + length
            if chunk_end + (length % 2) > riff_end:
                raise AudioFormatError("The WAV chunk is truncated")
            if chunk == b"fmt ":
                if length < 16:
                    raise AudioFormatError("The WAV format is truncated")
                _, _, _, byte_rate, alignment, bits = struct.unpack("<HHIIHH", stream.read(16))
                if byte_rate != SAMPLE_RATE * 2 or alignment != 2 or bits != 16:
                    raise AudioFormatError("Audio must be 16 kHz mono 16-bit PCM WAV")
            elif chunk == b"data":
                if data_bytes is not None or length != frames * 2:
                    raise AudioFormatError("The WAV has invalid PCM frames")
                data_bytes = length
            stream.seek(chunk_end + (length % 2))
        if data_bytes is None:
            raise AudioFormatError("The WAV has no PCM frames")
        return data_bytes * 3
    except (wave.Error, EOFError, struct.error, RuntimeError) as error:
        raise AudioFormatError("Audio must be 16 kHz mono 16-bit PCM WAV") from error
    finally:
        stream.seek(start)


def read_wav(file: BinaryIO | bytes) -> NDArray[np.float32]:
    """Samples in -1..1 from validated 16 kHz mono 16-bit PCM WAV, never resampled."""
    frames = wav_memory_bytes(file) // 6
    with wave.open(io.BytesIO(file) if isinstance(file, bytes) else file, "rb") as reader:
        data = reader.readframes(frames)
    if len(data) != frames * 2:
        raise AudioFormatError("The WAV is truncated")
    samples = np.frombuffer(data, dtype="<i2").astype(np.float32)
    samples /= 32768.0
    return samples


def cuda_device_count() -> int:
    try:
        import ctranslate2

        return int(ctranslate2.get_cuda_device_count())
    except Exception:
        return 0


def resolve_transcribe_model(model_name: str) -> str:
    """The concrete Whisper model a request names; the alias resolves to this worker's choice."""
    if model_name != TRANSCRIBE_MODEL_ALIAS:
        return model_name
    configured = (settings.transcription_model or "").strip()
    if configured:
        return configured
    return default_transcribe_model(gpu=cuda_device_count() > 0)


def auto_whisper_model() -> str:
    """The Whisper half of `parakeet-auto`: this worker's own model when that is a pinned Whisper model."""
    chosen = resolve_transcribe_model(TRANSCRIBE_MODEL_ALIAS)
    if get_transcribe_model_file(chosen) is None or is_parakeet_model(chosen):
        return default_transcribe_model(gpu=cuda_device_count() > 0)
    return chosen


def transcription_identity(model_name: str = TRANSCRIBE_MODEL_ALIAS) -> dict[str, str]:
    model = resolve_transcribe_model(model_name)
    if model == TRANSCRIBE_AUTO_MODEL:
        # One identity for both halves, whichever of them transcribes a clip and whether or not Parakeet loads.
        halves = [transcription_identity(name)["fingerprint"] for name in (PARAKEET_MODEL, auto_whisper_model())]
        return {"model": model, "fingerprint": hashlib.sha256("\n".join(halves).encode()).hexdigest()}
    source = get_transcribe_model_file(model)
    if source is None:
        raise ModelUnavailableError("No pinned transcription model is configured")
    digest = hashlib.sha256("\n".join(f"{path}:{sha}" for path, sha in sorted(source.files)).encode()).hexdigest()
    return {"model": source.repo, "fingerprint": digest}


# ponytail: memo keyed by (path, size, mtime) so the multi-GB model.bin is hashed once per change, not per call.
_verified_digests: dict[tuple[str, int, int], str] = {}


def file_sha256(file: Path) -> str:
    stat = file.stat()
    key = (str(file), stat.st_size, stat.st_mtime_ns)
    if key not in _verified_digests:
        digest = hashlib.sha256()
        with file.open("rb") as stream:
            for chunk in iter(lambda: stream.read(1 << 20), b""):
                digest.update(chunk)
        _verified_digests[key] = digest.hexdigest()
    return _verified_digests[key]


class TranscribeModel(InferenceModel):
    depends = []
    identity = (ModelType.AUDIO, ModelTask.TRANSCRIBE)

    def __init__(self, model_name: str, **model_kwargs: Any) -> None:
        super().__init__(resolve_transcribe_model(model_name), **model_kwargs, model_format=ModelFormat.ONNX)

    @property
    def model_path(self) -> Path:
        if is_parakeet_model(self.model_name):
            candidate = self.cache_dir / "encoder-model.int8.onnx"
            return (
                candidate
                if candidate.is_file() or not (self.model_dir / "encoder-model.int8.onnx").is_file()
                else self.model_dir / "encoder-model.int8.onnx"
            )
        return self.model_dir / "model.bin"

    @property
    def cached(self) -> bool:
        """Every pinned file is present and matches its pin; a stale file from an older pin is removed as a miss,
        so the reported fingerprint always describes the files that load."""
        if self.model_name == TRANSCRIBE_AUTO_MODEL:
            # Whisper alone is enough; Parakeet is used when it is there.
            return TranscribeModel(auto_whisper_model()).cached
        source = get_transcribe_model_file(self.model_name)
        if source is None:
            return False
        for path, expected in source.files:
            file = self.cache_dir / path
            if not file.is_file():
                return False
            if file_sha256(file) != expected:
                file.unlink()
                return False
        return True

    def download(self) -> None:
        # `parakeet-auto` has no files of its own; its two halves fetch and verify theirs as they load.
        if self.model_name != TRANSCRIBE_AUTO_MODEL:
            super().download()

    def _download(self) -> None:
        source = get_transcribe_model_file(self.model_name)
        if source is None:
            # An unknown name is a missing model (503), never a generic download from the source.
            raise self._unavailable(
                f"{MODEL_SOURCE_ORG}/{self.model_name}", model_source_url(), "is not a transcription model"
            )
        repo_id = f"{MODEL_SOURCE_ORG}/{source.repo}"
        allow_patterns = (
            [path for path, _ in source.files] if is_parakeet_model(self.model_name) else [f"{self.model_type.value}/*"]
        )
        self._download_from_source(source.repo, allow_patterns=allow_patterns)
        for path, expected in source.files:
            file = self.cache_dir / path
            if not file.is_file():
                raise self._unavailable(repo_id, model_source_url(), reason=f"has no {path}")
            if file_sha256(file) != expected:
                file.unlink()
                raise self._unavailable(repo_id, model_source_url(), reason=f"failed the checksum of {path}")

    def _load(self) -> Any:
        if self.model_name == TRANSCRIBE_AUTO_MODEL:
            return self._load_auto()
        if is_parakeet_model(self.model_name):
            return self._load_parakeet()
        try:
            from faster_whisper import WhisperModel
        except ImportError as error:
            raise ModelUnavailableError("This worker has no Whisper runtime (faster-whisper)") from error
        if cuda_device_count() > 0:
            device, compute_type = "cuda", "float16"
        else:
            device, compute_type = "cpu", "int8"
        log.info(f"Loading Whisper model '{self.model_name}' on {device} ({compute_type})")
        return WhisperModel(
            str(self.model_dir),
            device=device,
            compute_type=compute_type,
            cpu_threads=settings.model_intra_op_threads,
            local_files_only=True,
        )

    def _load_auto(self) -> Any:
        whisper = TranscribeModel(auto_whisper_model())
        whisper.load()
        parakeet = TranscribeModel(PARAKEET_MODEL)
        try:
            parakeet.load()
        except Exception as error:
            # Missing files or runtime: the same identity keeps working on Whisper alone until the next load.
            log.warning(f"Parakeet is unavailable, '{self.model_name}' is using Whisper alone: {error}")
            return {"kind": "auto", "whisper": whisper, "parakeet": None}
        return {"kind": "auto", "whisper": whisper, "parakeet": parakeet}

    def _load_parakeet(self) -> Any:
        from frameleaf_ml.sessions.ort import OrtSession

        root = self.cache_dir if (self.cache_dir / "vocab.txt").is_file() else self.model_dir
        vocab: dict[int, str] = {}
        blank_id = 8192
        for line in (root / "vocab.txt").read_text(encoding="utf-8").splitlines():
            parts = line.rsplit(" ", 1)
            if len(parts) == 2:
                token, idx_str = parts
                idx = int(idx_str)
                vocab[idx] = token
                if token == "<blk>":
                    blank_id = idx
        log.info(f"Loading Parakeet TDT ONNX model '{self.model_name}'")
        threads = settings.model_intra_op_threads if settings.model_intra_op_threads > 0 else self.threads
        return {
            "kind": "parakeet",
            "preprocessor": OrtSession(root / "nemo128.onnx", threads=threads),
            "encoder": OrtSession(root / "encoder-model.int8.onnx", threads=threads),
            "decoder": OrtSession(root / "decoder_joint-model.int8.onnx", threads=threads),
            "vocab": vocab,
            "blank_id": blank_id,
        }

    @property
    def languages(self) -> set[str]:
        self.load()
        if isinstance(self.session, dict) and self.session.get("kind") == "auto":
            whisper: TranscribeModel = self.session["whisper"]
            return whisper.languages | (set(PARAKEET_LANGUAGES) if self.session["parakeet"] else set())
        if isinstance(self.session, dict) and self.session.get("kind") == "parakeet":
            return set(PARAKEET_LANGUAGES)
        return set(getattr(self.session, "supported_languages", None) or [])

    def _stream_parakeet(
        self, audio: NDArray[np.float32], language: str | None = None, wordTimestamps: bool = True
    ) -> Generator[dict[str, Any], None, None]:
        session: dict[str, Any] = self.session  # type: ignore[assignment]
        duration = round(len(audio) / SAMPLE_RATE, 3)
        yield {
            "type": "info",
            **transcription_identity(self.model_name),
            "language": language or "en",
            "languageProbability": 1.0,
            "duration": duration,
        }
        if len(audio) == 0:
            return
        pre_in = session["preprocessor"].get_inputs()
        enc_in = session["encoder"].get_inputs()
        blank_id: int = session["blank_id"]
        vocab: dict[int, str] = session["vocab"]
        dec = session["decoder"]
        frame_seconds = 0.08
        max_symbols_per_step = 10
        chunk_samples = PARAKEET_CHUNK_SECONDS * SAMPLE_RATE

        chunk_start = 0
        while chunk_start < len(audio):
            chunk_end = _parakeet_chunk_end(audio, chunk_start, chunk_samples)
            chunk = audio[chunk_start:chunk_end]
            offset_seconds = chunk_start / SAMPLE_RATE
            chunk_start = chunk_end

            pre_feed = {
                pre_in[0].name: chunk[None].astype(np.float32),
                pre_in[1].name: np.array([len(chunk)], dtype=np.int64),
            }
            features, features_lens = session["preprocessor"].run(None, pre_feed)
            enc_feed = {
                enc_in[0].name: features.astype(np.float32),
                enc_in[1].name: features_lens.astype(np.int64),
            }
            encoded, encoded_lens = session["encoder"].run(None, enc_feed)
            t_len = int(encoded_lens[0]) if np.ndim(encoded_lens) else int(encoded_lens)
            state1 = np.zeros((2, 1, 640), dtype=np.float32)
            state2 = np.zeros((2, 1, 640), dtype=np.float32)
            target = np.array([[blank_id]], dtype=np.int32)
            target_len = np.array([1], dtype=np.int32)
            tokens_with_time: list[tuple[str, float]] = []
            t = 0
            while t < t_len:
                enc_step = encoded[:, :, t : t + 1].astype(np.float32)
                emitted = 0
                advanced = False
                while emitted < max_symbols_per_step:
                    outputs = dec.run(
                        None,
                        {
                            "encoder_outputs": enc_step,
                            "targets": target,
                            "target_length": target_len,
                            "input_states_1": state1,
                            "input_states_2": state2,
                        },
                    )
                    logits = np.asarray(outputs[0]).reshape(-1)
                    vocab_size = len(vocab)
                    token_id = int(np.argmax(logits[:vocab_size]))
                    dur_logits = logits[vocab_size:]
                    step = int(np.argmax(dur_logits)) if dur_logits.size > 0 else 1
                    if token_id != blank_id:
                        state1, state2 = outputs[2], outputs[3]
                        target = np.array([[token_id]], dtype=np.int32)
                        piece = vocab.get(token_id, "")
                        if piece and not (piece.startswith("<|") and piece.endswith("|>")):
                            tokens_with_time.append((piece, offset_seconds + t * frame_seconds))
                        emitted += 1
                    if step > 0 or token_id == blank_id:
                        t += max(1, step)
                        advanced = True
                        break
                if not advanced:
                    t += 1
            if not tokens_with_time:
                continue
            words: list[dict[str, Any]] = []
            for piece, start_t in tokens_with_time:
                clean = piece.replace("\u2581", " ")
                if clean.startswith(" ") or not words:
                    words.append({"start": round(start_t, 3), "end": round(start_t + frame_seconds, 3), "text": clean})
                else:
                    words[-1]["text"] += clean
                    words[-1]["end"] = round(start_t + frame_seconds, 3)
            yield from _split_parakeet_segments(words, duration, wordTimestamps)

    def _stream_auto(
        self, audio: NDArray[np.float32], language: str | None = None, wordTimestamps: bool = True
    ) -> Generator[dict[str, Any], None, None]:
        """Parakeet when the language is one of its own, Whisper otherwise; a named language is not detected again."""
        session: dict[str, Any] = self.session  # type: ignore[assignment]
        engine: TranscribeModel = session["whisper"]
        parakeet: TranscribeModel | None = session["parakeet"]
        probability: float | None = None
        if parakeet is not None and language is None:
            try:
                # Judged on the speech in the clip, so a quiet or musical opening does not decide it.
                detected, score, _ = engine.session.detect_language(audio, vad_filter=True)  # type: ignore[attr-defined]
            except Exception as error:
                log.warning(f"Language detection failed, '{self.model_name}' is using Whisper: {error}")
            else:
                if float(score) >= AUTO_LANGUAGE_CONFIDENCE:
                    language, probability = detected, float(score)
        if parakeet is not None and language in PARAKEET_LANGUAGES:
            engine = parakeet
        identity = transcription_identity(self.model_name)
        for item in engine.stream(audio, language=language, wordTimestamps=wordTimestamps):
            if item["type"] == "info":
                item = {**item, **identity}
                if engine is parakeet and probability is not None:
                    item["languageProbability"] = round(probability, 4)
            yield item

    def stream(
        self, audio: NDArray[np.float32], language: str | None = None, wordTimestamps: bool = True, **_: Any
    ) -> Generator[dict[str, Any], None, None]:
        """`info` first (language, duration, model), then one `segment` at a time. Lazy: no decoding
        happens until the first item is taken, and none after the consumer stops taking them."""
        self.load()
        if isinstance(self.session, dict) and self.session.get("kind") == "auto":
            yield from self._stream_auto(audio, language=language, wordTimestamps=wordTimestamps)
            return
        if isinstance(self.session, dict) and self.session.get("kind") == "parakeet":
            yield from self._stream_parakeet(audio, language=language, wordTimestamps=wordTimestamps)
            return
        whisper: Any = self.session
        segments, info = whisper.transcribe(
            audio,
            language=language,
            word_timestamps=wordTimestamps,
            vad_filter=True,
            condition_on_previous_text=False,
        )
        yield {
            "type": "info",
            **transcription_identity(self.model_name),
            "language": info.language,
            "languageProbability": round(float(info.language_probability), 4),
            "duration": round(float(info.duration), 3),
        }
        for segment in segments:
            words = [
                {"start": round(float(w.start), 3), "end": round(float(w.end), 3), "text": w.word}
                for w in (segment.words or [])
            ]
            yield {
                "type": "segment",
                "start": round(float(segment.start), 3),
                "end": round(float(segment.end), 3),
                "text": segment.text.strip(),
                "words": words,
            }

    def _predict(self, audio: NDArray[np.float32], **options: Any) -> dict[str, Any]:
        """The whole transcript at once (the stream collected)."""
        items = list(self.stream(audio, **options))
        info = items[0]
        return {**{k: v for k, v in info.items() if k != "type"}, "segments": items[1:]}


def _parakeet_chunk_end(audio: NDArray[np.float32], start: int, max_samples: int) -> int:
    """Choose a chunk boundary up to `max_samples` ahead, preferring the quietest 20 ms frame in the final tail."""
    hard_end = start + max_samples
    if hard_end >= len(audio):
        return len(audio)
    tail_samples = min(PARAKEET_SEARCH_TAIL_SECONDS * SAMPLE_RATE, max_samples // 2)
    search_start = hard_end - tail_samples
    frame = SAMPLE_RATE // 50  # 20 ms (320 samples)
    count = (hard_end - search_start) // frame
    if count <= 1:
        return hard_end
    windows = audio[search_start : search_start + count * frame].reshape(count, frame)
    energies = np.mean(windows * windows, axis=1)
    if float(energies.max() - energies.min()) == 0.0:
        return hard_end
    quietest = int(np.argmin(energies))
    return search_start + quietest * frame + frame // 2


def _split_parakeet_segments(
    words: list[dict[str, Any]],
    duration: float,
    word_timestamps: bool,
) -> Generator[dict[str, Any], None, None]:
    """Emit one or more bounded NDJSON segments staying well below the server's Zod char and word limits."""
    batch: list[dict[str, Any]] = []
    batch_chars = 0

    def flush() -> dict[str, Any] | None:
        nonlocal batch, batch_chars
        if not batch:
            return None
        current = batch
        batch = []
        batch_chars = 0
        text = "".join(w["text"] for w in current).strip()
        if not text:
            return None
        start = min(duration, current[0]["start"])
        end = max(start, min(duration, current[-1]["end"]))
        return {
            "type": "segment",
            "start": start,
            "end": end,
            "text": text,
            "words": current if word_timestamps else [],
        }

    for word in words:
        word_len = len(word["text"])
        if batch and (len(batch) >= PARAKEET_MAX_SEGMENT_WORDS or batch_chars + word_len > PARAKEET_MAX_SEGMENT_CHARS):
            segment = flush()
            if segment is not None:
                yield segment
        batch.append(word)
        batch_chars += word_len

    segment = flush()
    if segment is not None:
        yield segment
