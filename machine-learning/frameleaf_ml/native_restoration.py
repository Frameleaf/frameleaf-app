"""Photo restoration on a desktop: upscaling and repair, as ONNX models any desktop runtime can run.

The restoration container runs each model in its own NVIDIA environment. Nothing here needs one: the same
rules (`video-restoration/runtimes/photo_repair.py`) and the same networks run through this runtime's own
provider, so a Mac uses its graphics with the pack it already has.
"""

from __future__ import annotations

import io
import runpy
from base64 import b64encode
from functools import lru_cache
from hashlib import sha256
from pathlib import Path
from tempfile import NamedTemporaryFile
from threading import Lock
from typing import Any

import numpy as np
from numpy.typing import NDArray
from PIL import Image

from .schemas import InferenceEntry

MAX_INLINE_BYTES = 8 * 1024 * 1024
UPSCALE = 4
TILE = 256
HALO = 34  # one more pixel than the upscaler's 33 convolutions can see
CORE = TILE - 2 * HALO
# ponytail: the whole 4x picture is held in memory (48 bytes a pixel); resize strip by strip to lift this.
MAX_UPSCALE_PIXELS = 25_000_000
FACE_CONFIDENCE = 0.3  # low on purpose: a false face only leaves a mark unrepaired

Pixels = NDArray[np.uint8]
# One restoration at a time: each holds a full-size picture, and they share the graphics card anyway.
_turn = Lock()


def media_result(data: bytes, suffix: str, mime_type: str, **details: Any) -> dict[str, Any]:
    """A file as an answer: whole when small, otherwise left beside the runtime for the desktop to upload."""
    if len(data) <= MAX_INLINE_BYTES:
        return {"base64": b64encode(data).decode("ascii"), "sha256": sha256(data).hexdigest(), **details}
    with NamedTemporaryFile(prefix="frameleaf-result-", suffix=suffix, delete=False) as stream:
        stream.write(data)
    return {
        "resultKind": "artifact-upload",
        "artifactFile": stream.name,
        "mimeType": mime_type,
        "metadata": details,
    }


def rules(name: str) -> dict[str, Any]:
    """A photo rule script: beside this module in a desktop pack, in `video-restoration` in the repository."""
    here = Path(__file__).parent
    packed = here / "video_restoration" / "runtimes" / name
    return runpy.run_path(str(packed if packed.is_file() else here.parent / "video-restoration" / "runtimes" / name))


@lru_cache(maxsize=2)
def _session(model: Path) -> Any:
    from .sessions.ort import OrtSession

    return OrtSession(model)


@lru_cache(maxsize=1)
def _face_finder(folder: Path) -> Any:
    from .models.facial_recognition.detection import FaceDetector

    finder = FaceDetector(folder.name, cache_dir=folder)
    finder.load()
    return finder


def read_photo(data: bytes) -> tuple[Pixels, bytes | None]:
    try:
        opened = Image.open(io.BytesIO(data), formats=["PNG", "JPEG", "WEBP"])
    except OSError as error:
        raise ValueError("The task's input is not a photo") from error
    with opened as image:
        if getattr(image, "n_frames", 1) != 1:
            raise ValueError("A single photo is required")
        if image.width * image.height > 200_000_000:
            raise ValueError("The photo is too large to restore on this computer")
        # A profile for another kind of picture (grey, CMYK) would be wrong on the RGB result.
        profile = image.info.get("icc_profile") if image.mode in ("RGB", "RGBA") else None
        return np.array(image.convert("RGB")), profile


def upscale(rgb: Pixels, session: Any) -> Pixels:
    """Four times the size, in overlapping tiles of one fixed shape so an accelerator compiles the model once."""
    height, width = rgb.shape[:2]
    if height * width > MAX_UPSCALE_PIXELS:
        raise ValueError("The photo is too large to upscale on this computer")
    name = session.get_inputs()[0].name
    # Mirrored edges, and enough of them that the last tile is always whole.
    bottom, right = -height % CORE + HALO, -width % CORE + HALO
    padded = np.pad(rgb, ((HALO, bottom), (HALO, right), (0, 0)), mode="symmetric")
    output = np.empty((height * UPSCALE, width * UPSCALE, 3), np.uint8)
    for top in range(0, height, CORE):
        for left in range(0, width, CORE):
            tile = padded[top : top + TILE, left : left + TILE].transpose(2, 0, 1)[None].astype(np.float32) / 255
            enlarged = np.asarray(session.run(None, {name: tile})[0])[0]
            if enlarged.shape != (3, TILE * UPSCALE, TILE * UPSCALE) or not np.isfinite(enlarged).all():
                raise RuntimeError("The upscaling model returned an invalid picture")
            core = enlarged[:, HALO * UPSCALE : -HALO * UPSCALE, HALO * UPSCALE : -HALO * UPSCALE]
            target = output[top * UPSCALE : (top + CORE) * UPSCALE, left * UPSCALE : (left + CORE) * UPSCALE]
            pixels = (core.clip(0, 1) * 255).round().astype(np.uint8).transpose(1, 2, 0)
            target[:] = pixels[: target.shape[0], : target.shape[1]]
    return output


def fitted(width: int, height: int, options: dict[str, Any]) -> tuple[int, int]:
    """The size asked for, kept inside the largest the server accepts."""
    scale = options["scale"]
    if scale not in (1, 2, 4):
        raise ValueError("A photo is restored at 1, 2 or 4 times its size")
    shrink = min(scale, options["maxWidth"] / width, options["maxHeight"] / height)
    return max(1, int(width * shrink)), max(1, int(height * shrink))


def find_faces(rgb: Pixels, finder: Any) -> list[tuple[int, int, int, int]]:
    """Faces in the whole photo and in its overlapping quarters, since the finder sees only 640 pixels."""
    height, width = rgb.shape[:2]
    views = [(0, 0, width, height)]
    if max(height, width) > 640:
        part_w, part_h = -(-width * 5 // 8), -(-height * 5 // 8)
        views += [(x, y, x + part_w, y + part_h) for x in {0, width - part_w} for y in {0, height - part_h}]
    faces = []
    for x0, y0, x1, y1 in views:
        found = finder.predict(rgb[y0:y1, x0:x1], minScore=FACE_CONFIDENCE)
        for left, top, right, bottom in found["boxes"]:
            faces.append((int(left) + x0, int(top) + y0, int(np.ceil(right)) + x0, int(np.ceil(bottom)) + y0))
    return faces


def repair(rgb: Pixels, folder: Path) -> tuple[Pixels, list[str]]:
    rule = rules("photo_repair.py")
    faces = find_faces(rgb, _face_finder(folder))
    session = _session(folder / "visual" / "model.onnx")
    names = [node.name for node in session.get_inputs()]
    mask_name = next((name for name in names if "mask" in name.lower()), names[-1])
    image_name = next(name for name in names if name != mask_name)

    def fill(window: Pixels, mask: Pixels) -> Pixels:
        feed = {
            image_name: np.ascontiguousarray(window.transpose(2, 0, 1)[None].astype(np.float32) / 255),
            mask_name: (mask > 0).astype(np.float32)[None, None],
        }
        output = np.asarray(session.run(None, feed)[0], dtype=np.float32)[0]
        if not np.isfinite(output).all():
            raise RuntimeError("The repair model returned an invalid picture")
        if float(output.max(initial=0.0)) <= 1.0:  # an export that answers in 0..1
            output = output * 255
        filled: Pixels = output.transpose(1, 2, 0).clip(0, 255).round().astype(np.uint8)
        return filled

    models = rule["Models"](detect=None, fill=fill)
    repaired, report = rule["fill_marks"](rgb, faces, rule["scratch_mask"](rgb, faces), models)
    return repaired, report.warnings


def restore_photo(entry: InferenceEntry, folder: Path, data: bytes, options: dict[str, Any]) -> dict[str, Any]:
    with _turn:
        rgb, profile = read_photo(data)
        height, width = rgb.shape[:2]
        warnings: list[str] = []
        if entry["task"] == "photo-repair":
            rgb, warnings = repair(rgb, folder)
        else:
            size = fitted(width, height, options)
            picture = Image.fromarray(upscale(rgb, _session(folder / "model.onnx")))
            rgb = np.asarray(picture if picture.size == size else picture.resize(size, Image.Resampling.LANCZOS))
        packed = io.BytesIO()
        Image.fromarray(rgb).save(packed, format="PNG", compress_level=1, icc_profile=profile)
        return media_result(
            packed.getvalue(), ".png", "image/png", width=rgb.shape[1], height=rgb.shape[0], warnings=warnings
        )
