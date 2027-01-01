"""Desktop tasks that are more than one photo or line of text: speech, sound, translation, music, cut-outs, animals.

The container worker has a streamed route for each of these. A desktop task is one request with one answer, so
these collect the same models' streams and return the object the server's desktop path reads
(`server/src/repositories/machine-learning.repository.ts`).
"""

from __future__ import annotations

import hashlib
import os
import tempfile
import threading
from base64 import b64decode
from collections.abc import Awaitable, Callable
from pathlib import Path
from typing import Any

import orjson
from fastapi import HTTPException
from pydantic import ValidationError

from .config import settings
from .schemas import (
    InferenceEntry,
    MusicOptions,
    PetDetectionOptions,
    SemanticMaskOptions,
    SubjectMatteOptions,
    TranscribeOptions,
    TranslateOptions,
    VoiceCleanupOptions,
)

GRANT_PREFIX = "frameleaf-grant-"
# The server cuts a long video's speech into short chunks; four hours of 16 kHz sound is the model's own limit.
MAX_GRANT_BYTES = 512 * 1024 * 1024


def read_grant(descriptor: str) -> bytes:
    """A large input the desktop saved beside this runtime's own folder; no other file is ever read."""
    try:
        grant = orjson.loads(descriptor)
        path, size, expected = Path(grant["mediaGrantPath"]), grant["bytes"], grant["fileSha256"]
        root = Path(os.environ.get("TMPDIR") or os.environ["TEMP"]).resolve().parent
        if (
            path.is_symlink()
            or not path.name.startswith(GRANT_PREFIX)
            or not path.resolve().is_relative_to(root)
            or not 0 < size <= MAX_GRANT_BYTES
        ):
            raise ValueError("media grant outside the runtime folder")
        with path.open("rb") as stream:
            data = stream.read(size + 1)
        if len(data) != size or hashlib.sha256(data).hexdigest() != expected:
            raise ValueError("media grant changed")
        return data
    except (KeyError, OSError, TypeError, ValueError) as error:
        raise HTTPException(422, "The task's input file is missing or damaged") from error


def sound_result(wav: bytes, seconds: float) -> dict[str, Any]:
    from .native_restoration import media_result

    return media_result(wav, ".wav", "audio/wav", seconds=seconds)


def staged_folder(entry: InferenceEntry) -> Path:
    """Where the desktop puts a model: under its workload's task, which is not always the model class's own."""
    return settings.cache_folder / str(entry["task"]) / entry["name"]


async def _model(entry: InferenceEntry, cache_dir: Path | None = None) -> Any:
    from . import main

    model = await main.model_cache.get(
        entry["name"],
        entry["type"],
        entry["task"],
        ttl=settings.model_ttl,
        cache_dir=cache_dir or staged_folder(entry),
    )
    return await main.load(model)


async def _collect(items: Any) -> list[dict[str, Any]]:
    from . import main

    return await main.run(lambda: [item for item in items if item["type"] != "progress"])


async def _transcribe(entry: InferenceEntry, data: bytes, extra: dict[str, Any], runtime: dict[str, Any]) -> Any:
    from . import main
    from .models.transcribe import read_wav

    options = TranscribeOptions(
        language=runtime.get("language"), wordTimestamps=runtime.get("wordTimestamps", True)
    ).model_dump(include={"language", "wordTimestamps"})
    samples = await main.run(read_wav, data)
    model = await _model(entry)
    info, *segments = await _collect(model.stream(samples, **options))
    return {"info": info, "segments": segments}


async def _voice_cleanup(entry: InferenceEntry, data: bytes, extra: dict[str, Any], runtime: dict[str, Any]) -> Any:
    from . import main
    from .models.voice_cleanup import SAMPLE_RATE, read_voice_wav

    options = VoiceCleanupOptions.model_validate(extra.get("options") or {}).model_dump(exclude={"device"})
    samples = await main.run(read_voice_wav, data)
    model = await _model(entry)
    answer = (await _collect(model.stream(samples, **options)))[-1]
    if answer["type"] == "analysis":
        return {
            "noises": answer["noises"],
            "humHz": answer["humHz"],
            "seconds": round(len(samples) / SAMPLE_RATE, 3),
        }
    return await main.run(sound_result, answer["wav"], answer["seconds"])


async def _translate(entry: InferenceEntry, data: bytes, extra: dict[str, Any], runtime: dict[str, Any]) -> Any:
    from . import main

    request = orjson.loads(data)
    lines = request["lines"]
    if not isinstance(lines, list) or not all(isinstance(line, str) for line in lines):
        raise ValueError("The lines must be a list of text")
    options = TranslateOptions(source=request["source"], target=request["target"]).model_dump(exclude={"device"})
    model = await _model(entry)
    return await main.run(lambda: model.predict(lines, **options))


async def _music(entry: InferenceEntry, data: bytes, extra: dict[str, Any], runtime: dict[str, Any]) -> Any:
    from . import main

    options = MusicOptions.model_validate(orjson.loads(data)).model_dump(exclude={"device"})
    model = await _model(entry)
    answer = (await _collect(model.stream(**options)))[-1]
    return await main.run(sound_result, answer["wav"], answer["seconds"])


async def _eye_scores(entry: InferenceEntry, data: bytes, extra: dict[str, Any], runtime: dict[str, Any]) -> Any:
    from . import main

    boxes = [[float(edge) for edge in box] for box in extra["boxes"]]
    if not 0 < len(boxes) <= 256 or any(
        len(box) != 4
        or not all(abs(edge) <= main.MAX_EYE_BOX_COORDINATE for edge in box)
        or not (box[2] - box[0] >= 1 and box[3] - box[1] >= 1)
        for box in boxes
    ):
        raise ValueError("boxes must be 1 to 256 [x1, y1, x2, y2] lists")
    model = await _model(entry)
    return {"faces": await main.run(main._eye_scores_for_boxes, model, data, boxes)}


async def _animal_detect(entry: InferenceEntry, data: bytes, extra: dict[str, Any], runtime: dict[str, Any]) -> Any:
    from . import main

    # The server adds its container request, which carries the smallest score it wants.
    asked = (extra.get("pet-recognition") or {}).get("detection") or {}
    options = PetDetectionOptions.model_validate(asked.get("options") or {}).model_dump(exclude_none=True)
    image = await main._decode_uploaded_image(data)
    model = await _model(entry)
    found = await main.run(lambda: model.predict(image, **options))
    return {
        "animals": [
            {
                "boundingBox": dict(zip(("x1", "y1", "x2", "y2"), (int(value) for value in box))),
                "species": species,
                "score": float(score),
            }
            for box, score, species in zip(found["boxes"], found["scores"], found["species"])
        ],
        "imageWidth": image.width,
        "imageHeight": image.height,
    }


async def _animal_embed(entry: InferenceEntry, data: bytes, extra: dict[str, Any], runtime: dict[str, Any]) -> Any:
    import numpy as np

    from . import main

    image = await main._decode_uploaded_image(data)
    edges = [float(extra["boundingBox"][key]) for key in ("x1", "y1", "x2", "y2")]
    left, top, right, bottom = edges
    if not (0 <= left < right <= image.width and 0 <= top < bottom <= image.height):
        raise ValueError("The animal's box is outside the photo")
    animals = {"boxes": np.array([edges], dtype=np.float32), "scores": np.ones(1, np.float32), "species": ["animal"]}
    model = await _model(entry)
    found = await main.run(lambda: model.predict(image, animals))
    return {"embedding": found[0]["embedding"]}


_snapshot_lock = threading.Lock()


def pinned_snapshots(staged: Path) -> Path:
    """The staged `florence2/` and `sam2.1/` folders under the hub names and revisions the mask models load by."""
    from .models.semantic_mask import MANIFEST

    cache = Path(tempfile.gettempdir()) / "frameleaf-mask-models"
    for folder, model in zip(("florence2", "sam2.1"), MANIFEST, strict=True):
        snapshots = cache / "hub" / f"models--{model['repository'].replace('/', '--')}" / "snapshots"
        target = snapshots / str(model["revision"])
        with _snapshot_lock:  # two first requests at once would otherwise both publish the folder
            if target.is_dir():
                continue
            partial = Path(tempfile.mkdtemp(prefix="partial-", dir=_folder(snapshots)))
            for name in model["files"]:
                # A hard link costs no space; a cache on another drive is copied.
                _link_or_copy(staged / folder / name, partial / name)
            partial.rename(target)
    return cache


def _folder(path: Path) -> Path:
    path.mkdir(parents=True, exist_ok=True)
    return path


def _link_or_copy(source: Path, target: Path) -> None:
    import shutil

    try:
        os.link(source, target)
    except OSError:
        shutil.copyfile(source, target)


async def _mask_model(entry: InferenceEntry) -> Any:
    from . import main

    try:
        cache = await main.run(pinned_snapshots, staged_folder(entry))
    except FileNotFoundError as error:
        raise HTTPException(503, "The mask model's files are not complete on this computer") from error
    return await _model(entry, cache)


async def _semantic_mask(entry: InferenceEntry, data: bytes, extra: dict[str, Any], runtime: dict[str, Any]) -> Any:
    from . import main

    target = SemanticMaskOptions(target=extra.get("target", "subject")).target
    image = await main._decode_uploaded_image(data)
    model = await _mask_model(entry)
    return {"semantic-mask": await main.run(lambda: model.predict(image, target=target))}


async def _subject_matte(entry: InferenceEntry, data: bytes, extra: dict[str, Any], runtime: dict[str, Any]) -> Any:
    from . import main
    from .models.subject_matte import MAX_FRAMES, EncodedFrames, frame_size

    request = orjson.loads(data)
    frames = [b64decode(frame, validate=True) for frame in request["frames"]]
    if not 1 <= len(frames) <= MAX_FRAMES:
        raise ValueError(f"A cut-out needs between 1 and {MAX_FRAMES} frames")
    options = SubjectMatteOptions.model_validate(request.get("options") or {}).model_dump(exclude={"device"})
    size: tuple[int, int] | None = None
    for frame in frames:
        size = await main.run(frame_size, frame, size)
    assert size is not None
    model = await _mask_model(entry)
    async with main.subject_matte_turn:
        found = await _collect(model.stream(EncodedFrames(frames, size), **options))
    return {"frames": [{"index": item["index"], "png": item["png"]} for item in found if item["type"] == "frame"]}


async def _restore(entry: InferenceEntry, data: bytes, extra: dict[str, Any], runtime: dict[str, Any]) -> Any:
    from . import main
    from .native_restoration import restore_media

    return await main.run(restore_media, entry, staged_folder(entry), data, extra.get("options") or {})


Handler = Callable[[InferenceEntry, bytes, dict[str, Any], dict[str, Any]], Awaitable[Any]]
HANDLERS: dict[str, Handler] = {
    "speech-transcribe": _transcribe,
    "voice-cleanup": _voice_cleanup,
    "speech-translate": _translate,
    "music-gen": _music,
    "face-eye-score": _eye_scores,
    "animal-detect": _animal_detect,
    "animal-embed": _animal_embed,
    "semantic-mask": _semantic_mask,
    "subject-matte": _subject_matte,
    "restoration-faithful": _restore,
    "photo-repair": _restore,
    "colourise": _restore,
}


async def run_task(
    entry: InferenceEntry, data: bytes, extra: dict[str, Any], runtime: dict[str, Any]
) -> dict[str, Any]:
    """The answer to one task in `HANDLERS`. `extra` is what the server sent beside the model's own entries."""
    try:
        answer: dict[str, Any] = await HANDLERS[entry["task"]](entry, data, extra, runtime)
        return answer
    except (ValidationError, KeyError, TypeError) as error:
        raise HTTPException(422, "The task's settings are missing or damaged") from error
    except ValueError as error:
        raise HTTPException(400, str(error)[:512]) from error
