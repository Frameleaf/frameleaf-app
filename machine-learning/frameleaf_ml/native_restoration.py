"""Restoration on a desktop: upscaling, repair, color and Smooth motion, as ONNX models any desktop runtime can run.

The restoration container runs each model in its own NVIDIA environment. Nothing here needs one: the same
rules (`video-restoration/runtimes/photo_repair.py`) and the same networks run through this runtime's own
provider, so a Mac uses its graphics with the pack it already has.
"""

from __future__ import annotations

import io
import re
import runpy
import subprocess
from base64 import b64encode
from fractions import Fraction
from functools import lru_cache
from hashlib import sha256
from pathlib import Path
from tempfile import NamedTemporaryFile, TemporaryDirectory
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
SMOOTH_MOTION = "rife-4.25-onnx"
MAX_CLIP_FRAMES = 2400  # the server sends a few seconds at a time
MAX_CLIP_PIXELS = 4096 * 2304
CLIP_TIMEOUT_S = 300.0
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
def _motion_session(model: Path, width: int, height: int) -> Any:
    """Opened at the clip's own size: CoreML never finishes compiling this model with its size left open."""
    import onnxruntime as ort

    from .config import settings
    from .native_ort import current_policy
    from .sessions.ort import OrtSession

    options = ort.SessionOptions()
    options.intra_op_num_threads = settings.model_intra_op_threads
    options.inter_op_num_threads = 1
    for index, size in enumerate((1, 6, height, width)):
        options.add_free_dimension_override_by_name(f"dynamic_dim_{index}", size)
    policy = current_policy()
    if policy is None or policy.provider != "CoreMLExecutionProvider":
        return OrtSession(model, sess_options=options)
    # No model cache: CoreML would reuse one size's compiled model for another.
    apple = {"ModelFormat": "MLProgram", "MLComputeUnits": "ALL", "SpecializationStrategy": "FastPrediction"}
    return OrtSession(model, sess_options=options, provider_options=[apple, {}])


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


def colour(rgb: Pixels, model: Path, allow_hand_tinted: bool) -> tuple[Pixels, list[str]]:
    rule = rules("colourise.py")
    if rule["refuses"](rgb, allow_hand_tinted):
        raise ValueError(rule["HAND_TINTED_MESSAGE"])
    session = _session(model)
    name = session.get_inputs()[0].name

    def predict(grey: NDArray[np.float32]) -> NDArray[np.float32]:
        found: NDArray[np.float32] = np.asarray(session.run(None, {name: grey[None]})[0], dtype=np.float32)
        color: NDArray[np.float32] = found[0].transpose(1, 2, 0)
        return color

    return rule["colourise"](rgb, predict), [rule["SUGGESTED_COLOURS"]]


def clip_facts(clip: Path, ffmpeg: str) -> Any:
    """What `media.probe` reads, from FFmpeg alone: a desktop pack carries no ffprobe."""
    from .video_restoration import media
    from .video_restoration.schemas import DynamicRange

    log = subprocess.run(
        [ffmpeg, "-nostdin", "-hide_banner", "-i", str(clip), "-map", "0:v:0", "-vf", "showinfo", "-f", "null", "-"],
        capture_output=True,
        text=True,
        errors="replace",
        timeout=CLIP_TIMEOUT_S,
        check=False,
    )
    rate = re.search(r"frame_rate: (\d+)/([1-9]\d*)", log.stderr)
    size = re.search(r" s:(\d+)x(\d+) ", log.stderr)
    times = [float(value) for value in re.findall(r" pts_time:\s*(-?[\d.]+)", log.stderr)]
    if log.returncode or not rate or not size or not int(rate[1]) or len(times) < 2:
        raise ValueError("Smooth motion needs a video with at least two frames")
    frame_rate = Fraction(int(rate[1]), int(rate[2]))
    width, height = int(size[1]), int(size[2])
    step = float(1 / frame_rate)
    if any(abs(after - before - step) > step / 2 for before, after in zip(times, times[1:])):
        raise ValueError("Smooth motion needs a video with a steady frame rate")
    if len(times) > MAX_CLIP_FRAMES or width * height > MAX_CLIP_PIXELS:
        raise ValueError("The video is too large for Smooth motion on this computer")

    def tag(name: str) -> str | None:
        found = re.search(rf"\b{name}:(\S+)", log.stderr)
        return found[1] if found and found[1] not in ("unknown", "reserved") else None

    if tag("color_trc") in ("smpte2084", "arib-std-b67"):
        raise ValueError("Smooth motion cannot keep this video's HDR color")
    return media.SourceProbe(
        width=width,
        height=height,
        frame_rate=frame_rate,
        variable_frame_rate=False,
        duration_ms=round(len(times) * step * 1000),
        dynamic_range=DynamicRange.SDR,
        bit_depth=8,
        audio_codecs=tuple(re.findall(r"Stream #0:\d+.*?: Audio: (\w+)", log.stderr)),
        color_primaries=tag("color_primaries"),
        color_transfer=tag("color_trc"),
        color_space=tag("color_space"),
    )


def clip_target(size: tuple[int, int], options: dict[str, Any]) -> tuple[int, int]:
    """The clip's own size, or the largest even size inside what the server accepts."""
    width, height = size
    shrink = min(options.get("maxWidth", width) / width, options.get("maxHeight", height) / height)
    if shrink >= 1:
        return size
    return max(2, int(width * shrink) // 2 * 2), max(2, int(height * shrink) // 2 * 2)


def smooth(data: bytes, model: Path, options: dict[str, Any]) -> dict[str, Any]:
    """The clip at 2, 4 or 8 times its frame rate. A cut or a still moment holds its frame instead of blending."""
    from .video_restoration import media
    from .video_restoration.rife_candidate import interpolate, is_cut

    factor, trailing = options["interpolationFactor"], options.get("trailingContextFrame") is True
    if factor not in (2, 4, 8):
        raise ValueError("Smooth motion makes 2, 4 or 8 times the frames")
    # A desktop's FFmpeg is recent, and the spelling the container's old one needs is gone from the newest.
    media.PASSTHROUGH_TIMING = ["-fps_mode", "passthrough"]
    with TemporaryDirectory(prefix="smooth-") as folder:
        work = Path(folder)
        clip, source, made, output = work / "clip.mp4", work / "source", work / "made", work / "smooth.mp4"
        clip.write_bytes(data)
        made.mkdir()
        try:
            facts = clip_facts(clip, media.FFMPEG)
            media.extract_frames(
                clip, source, start_ms=None, end_ms=None, yuv_matrix=facts.yuv_matrix, timeout=CLIP_TIMEOUT_S
            )
            frames = media.list_frames(source)
            session = _motion_session(model, facts.width, facts.height)
            number = 0

            def write(pixels: Pixels) -> None:
                nonlocal number
                number += 1
                Image.fromarray(pixels).save(made / (media.FRAME_PATTERN % number), compress_level=1)

            left = np.array(Image.open(frames[0]).convert("RGB"))
            write(left)
            for path in frames[1:]:
                right = np.array(Image.open(path).convert("RGB"))
                hold = np.array_equal(left, right) or is_cut(left, right)
                for step in range(1, factor):
                    write(left if hold else interpolate(session, left, right, step / factor))
                write(right)
                left = right
            size = (facts.width, facts.height)
            media.validate_interpolated_frames(frames, media.list_frames(made), factor=factor, expected_size=size)
            count = media.conform_interpolated_frames(made, factor=factor, trailing_context=trailing)
            target = clip_target(size, options)
            media.encode_output(
                made,
                output,
                source=clip,
                source_probe=facts,
                target=target,
                start_ms=None,
                end_ms=None,
                timeout=CLIP_TIMEOUT_S,
                frame_rate=media.multiply_rate(facts.frame_rate, factor),
            )
        except (media.MediaError, subprocess.TimeoutExpired, FileNotFoundError) as error:
            raise RuntimeError("Smooth motion could not read or write this video") from error
        return media_result(
            output.read_bytes(), ".mp4", "video/mp4", width=target[0], height=target[1], frames=count, warnings=[]
        )


def restore_media(entry: InferenceEntry, folder: Path, data: bytes, options: dict[str, Any]) -> dict[str, Any]:
    if entry["name"] == SMOOTH_MOTION:
        with _turn:
            return smooth(data, folder / "model.onnx", options)
    return restore_photo(entry, folder, data, options)


def restore_photo(entry: InferenceEntry, folder: Path, data: bytes, options: dict[str, Any]) -> dict[str, Any]:
    with _turn:
        rgb, profile = read_photo(data)
        height, width = rgb.shape[:2]
        warnings: list[str] = []
        if entry["task"] == "photo-repair":
            rgb, warnings = repair(rgb, folder)
        elif entry["task"] == "colourise":
            rgb, warnings = colour(rgb, folder / "model.onnx", options.get("allowHandTinted") is True)
        else:
            size = fitted(width, height, options)
            picture = Image.fromarray(upscale(rgb, _session(folder / "model.onnx")))
            rgb = np.asarray(picture if picture.size == size else picture.resize(size, Image.Resampling.LANCZOS))
        packed = io.BytesIO()
        Image.fromarray(rgb).save(packed, format="PNG", compress_level=1, icc_profile=profile)
        return media_result(
            packed.getvalue(), ".png", "image/png", width=rgb.shape[1], height=rgb.shape[0], warnings=warnings
        )
