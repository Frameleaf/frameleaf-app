"""Generative Develop (FL-748, FL-823): edit a photo by instruction, Extend it, relight it, replace its sky,
or move a person or object in from a second photo, with Qwen-Image-2.1 (chosen in FL-775).

The server sends the photo, the words a person typed, and per mode an optional mask (255 where the photo may
change), a second photo with the subject's cut-out mask and a placement box, or the sides to extend. The
answer is `{png, width, height, seed, model}`: an RGB PNG of the finished photo.

What never changes, whatever the model draws:
- With a mask, only masked pixels change: the result is put back through the mask, as the eraser does.
- Extend puts every original pixel back over the result, so only the new canvas carries generated pixels.
- Transfer changes nothing outside the placed subject's blend region.

The model generates at most 4 megapixels. An edit with a region is cut to the region plus a margin, so it
runs at full detail on a large photo; a whole-photo edit runs at a working size and is scaled back.

Files come only from the Frameleaf model source (`frameleaf/qwen-image-2.1`) at a pinned commit, each weight
file pinned by SHA-256. The task runs on NVIDIA with at least 16 GB of video memory and 32 GB of system memory;
anything less reports the task unavailable in `/capabilities` and never loads the model
(docs/docs/developer/generative-edit-model-spike.md).
"""

from __future__ import annotations

import base64
import hashlib
import importlib.util
import io
import math
import secrets
from collections.abc import Callable
from functools import lru_cache
from pathlib import Path
from typing import Any, Literal

from PIL import Image, ImageChops, ImageFilter
from pydantic import BaseModel, ConfigDict, Field, model_validator

from frameleaf_ml.config import clean_name, model_source_url
from frameleaf_ml.models.assistant_planner import clean_text, host_memory_mb
from frameleaf_ml.models.base import MODEL_SOURCE_ORG, InferenceModel
from frameleaf_ml.schemas import ModelFormat, ModelTask, ModelType

MODEL_NAME = "qwen-image-2.1"
# The Frameleaf Hugging Face commit of frameleaf/qwen-image-2.1, published from Qwen/Qwen-Image-2.1 at
# d26bb61231c349cf6b7896fa83353113880e1ba3 with the files unchanged.
REVISION = "08a984882342b8972859eef2752ebaa3bdd8363f"
WEIGHTS: tuple[tuple[str, str], ...] = (
    (
        "transformer/diffusion_pytorch_model-00001-of-00002.safetensors",
        "9e6bc2d641e67bf277895ea8777141044a38f3edb7101bc469b2961dd7c36b4b",
    ),
    (
        "transformer/diffusion_pytorch_model-00002-of-00002.safetensors",
        "3aaf234dcbe128530479735854a346b5e3e66283b7c11db56f836bbd1c13ebaa",
    ),
    (
        "text_encoder/model-00001-of-00004.safetensors",
        "dde00291b5f7fb92013895310a3da0ddba78674df9f10d505d375243dc01fc6f",
    ),
    (
        "text_encoder/model-00002-of-00004.safetensors",
        "9047faccc0a6d98496a52d55f27be1c94a9c259d1e283fbea0128d054a948d42",
    ),
    (
        "text_encoder/model-00003-of-00004.safetensors",
        "8c54187654c0176b73ae73785bf791dc9a14c9df7fb4310083a09d42048cb57e",
    ),
    (
        "text_encoder/model-00004-of-00004.safetensors",
        "5311532aaaeae3259eb6a7b2c600636be1159adf7ded35f53579f7d0e7d43cdd",
    ),
    ("vae/diffusion_pytorch_model.safetensors", "a07a1b7c4ee2966a1b3bdc37de9b4f983d56937e46619f709a80b6e490675417"),
)

MODES = ("instruct", "extend", "relight", "sky", "transfer")
# A "16 GB" card reports a little under 16 GiB; 32 GB of system memory reports a little under 32 GiB.
VRAM_FLOOR_MB = 15_000
MEMORY_FLOOR_MB = 30_000
# From 24 GB both 8-bit models stay on the card; from 40 GB they stay there at 16 bits (Cloud, 48 GB).
RESIDENT_VRAM_MB = 22_000
FULL_PRECISION_VRAM_MB = 40_000
MAX_PIXELS = 2048 * 2048
MAX_GENERATED_EDGE = 2048
# Larger than any photo the server sends; a canvas beyond it is not an edit request.
MAX_INPUT_EDGE = 16_384
MAX_PROMPT_CHARS = 1000
DEFAULT_STEPS = 40
# Sizes the model accepts are multiples of 32.
SIZE_STEP = 32
# Context kept around a region: a fraction of its size, at least this many pixels.
REGION_MARGIN = 0.25
MIN_REGION_MARGIN = 64
# How far a placed subject's blend region reaches beyond its box, so its shadow and edges can settle.
BLEND_MARGIN = 0.15
FEATHER = 8

# Words the modes put around what the person typed. The person's words only ever describe the picture.
TEMPLATES = {
    "instruct": "{prompt}",
    "extend": "Extend the photo outward into the empty border so the scene continues naturally. {prompt}",
    "relight": "Relight this photo: {prompt}. Keep every person, object and the composition exactly as they are.",
    "sky": "Replace the sky with {prompt}. Keep everything that is not sky exactly as it is.",
    "transfer": (
        "Blend the {prompt} placed in this photo, taken from the reference picture, naturally into the scene: "
        "match its light, colour, shadows, scale and perspective. Keep everything else exactly as it is."
    ),
}
DEFAULT_WORDS = {"extend": "", "relight": "soft natural light", "sky": "a clear blue sky", "transfer": "subject"}

# A generator: (prompt, condition images, width, height, steps, seed) -> image of that size.
Generate = Callable[[str, list[Image.Image], int, int, int, int], Image.Image]


class ExtendParams(BaseModel):
    """Either a new shape (`aspect`, "W:H") or more picture on named sides, as fractions of the photo's size."""

    model_config = ConfigDict(extra="forbid")
    aspect: str | None = Field(default=None, pattern=r"^[1-9][0-9]{0,2}:[1-9][0-9]{0,2}$")
    top: float = Field(default=0, ge=0, le=1)
    bottom: float = Field(default=0, ge=0, le=1)
    left: float = Field(default=0, ge=0, le=1)
    right: float = Field(default=0, ge=0, le=1)

    @model_validator(mode="after")
    def one_kind(self) -> ExtendParams:
        sides = self.top or self.bottom or self.left or self.right
        if (self.aspect is None) == (not sides):
            raise ValueError("Give either an aspect or at least one side to extend, not both")
        return self


class GenerativeEditParams(BaseModel):
    """The JSON `params` of `POST /generative-edit`. `placement` is `[x, y, width, height]` as fractions of the
    photo; `maxEdge` caps the size the model generates at (it never exceeds 4 megapixels)."""

    model_config = ConfigDict(extra="forbid")
    mode: Literal["instruct", "extend", "relight", "sky", "transfer"]
    prompt: str = Field(default="", max_length=4 * MAX_PROMPT_CHARS)
    seed: int | None = Field(default=None, ge=0, le=2**32 - 1)
    steps: int = Field(default=DEFAULT_STEPS, ge=1, le=60)
    maxEdge: int = Field(default=MAX_GENERATED_EDGE, ge=256, le=MAX_GENERATED_EDGE)  # noqa: N815 - JSON key
    extend: ExtendParams | None = None
    placement: list[float] | None = Field(default=None, min_length=4, max_length=4)

    @model_validator(mode="after")
    def mode_inputs(self) -> GenerativeEditParams:
        if (self.mode == "extend") != (self.extend is not None):
            raise ValueError("extend is given with, and only with, the extend mode")
        if (self.mode == "transfer") != (self.placement is not None):
            raise ValueError("placement is given with, and only with, the transfer mode")
        if self.placement is not None:
            x, y, width, height = self.placement
            if not (0 <= x < 1 and 0 <= y < 1 and width > 0 and height > 0 and x + width <= 1 and y + height <= 1):
                raise ValueError("placement must lie inside the photo")
        if self.mode == "instruct" and not clean_text(self.prompt, MAX_PROMPT_CHARS):
            raise ValueError("An instruction edit needs words")
        return self


def working_size(width: int, height: int, max_edge: int = MAX_GENERATED_EDGE) -> tuple[int, int]:
    """The size the model generates a `width` x `height` picture at: within `max_edge` and 4 megapixels, in steps
    of 32, keeping the shape."""
    scale = min(1.0, math.sqrt(MAX_PIXELS / (width * height)), max_edge / max(width, height))
    return (
        max(SIZE_STEP, int(width * scale) // SIZE_STEP * SIZE_STEP),
        max(SIZE_STEP, int(height * scale) // SIZE_STEP * SIZE_STEP),
    )


def prompt_for(params: GenerativeEditParams) -> str:
    words = clean_text(params.prompt, MAX_PROMPT_CHARS) or DEFAULT_WORDS.get(params.mode, "")
    return TEMPLATES[params.mode].format(prompt=words).strip()


def _region(alpha: Image.Image, margin: float, minimum: int) -> tuple[int, int, int, int] | None:
    """The box around `alpha`'s non-zero pixels plus a margin, inside the picture; None when nothing is set."""
    box = alpha.getbbox()
    if box is None:
        return None
    left, top, right, bottom = box
    pad_x = max(minimum, round((right - left) * margin))
    pad_y = max(minimum, round((bottom - top) * margin))
    return (
        max(0, left - pad_x),
        max(0, top - pad_y),
        min(alpha.width, right + pad_x),
        min(alpha.height, bottom + pad_y),
    )


def _run(
    generate: Generate, prompt: str, image: Image.Image, references: list[Image.Image], params: GenerativeEditParams
) -> Image.Image:
    """The model's picture of `image`, generated at working size and scaled back to `image`'s size."""
    width, height = working_size(image.width, image.height, params.maxEdge)
    condition = image.resize((width, height), Image.Resampling.LANCZOS)
    assert params.seed is not None
    result = generate(prompt, [*references, condition], width, height, params.steps, params.seed).convert("RGB")
    # ponytail: Lanczos scales a whole-photo result back up; the Clean Up upscaler is the upgrade if it looks soft.
    return result.resize(image.size, Image.Resampling.LANCZOS)


def edit(
    generate: Generate,
    image: Image.Image,
    params: GenerativeEditParams,
    alpha: Image.Image | None = None,
    references: list[Image.Image] | None = None,
) -> Image.Image:
    """Edit `image`. With `alpha` (255 where it may change) only that part changes: the region plus a margin is
    generated at full detail and put back through `alpha`."""
    prompt = prompt_for(params)
    references = references or []
    if alpha is None:
        return _run(generate, prompt, image, references, params)
    box = _region(alpha, REGION_MARGIN, MIN_REGION_MARGIN)
    if box is None:
        return image.copy()
    crop = image.crop(box)
    filled = _run(generate, prompt, crop, references, params)
    result = image.copy()
    result.paste(Image.composite(filled, crop, alpha.crop(box)), box[:2])
    return result


def extend_canvas(image: Image.Image, extend: ExtendParams) -> tuple[int, int, int, int]:
    """(canvas width, canvas height, left, top): the new canvas and where the photo sits on it."""
    width, height = image.size
    if extend.aspect is not None:
        aspect_w, aspect_h = (int(part) for part in extend.aspect.split(":"))
        if width * aspect_h < height * aspect_w:
            canvas = (round(height * aspect_w / aspect_h), height)
        else:
            canvas = (width, round(width * aspect_h / aspect_w))
        return canvas[0], canvas[1], (canvas[0] - width) // 2, (canvas[1] - height) // 2
    left, right = round(width * extend.left), round(width * extend.right)
    top, bottom = round(height * extend.top), round(height * extend.bottom)
    return width + left + right, height + top + bottom, left, top


def extend(generate: Generate, image: Image.Image, params: GenerativeEditParams) -> Image.Image:
    assert params.extend is not None
    canvas_width, canvas_height, left, top = extend_canvas(image, params.extend)
    if max(canvas_width, canvas_height) > MAX_INPUT_EDGE:
        raise ValueError(f"An extended photo can be at most {MAX_INPUT_EDGE} pixels a side")
    # The border starts as a blurred stretch of the photo, so the model sees the scene's colours there.
    canvas = image.resize((canvas_width, canvas_height), Image.Resampling.BILINEAR).filter(
        ImageFilter.GaussianBlur(max(canvas_width, canvas_height) / 32)
    )
    canvas.paste(image, (left, top))
    result = _run(generate, prompt_for(params), canvas, [], params)
    result.paste(image, (left, top))
    return result


def place_subject(
    image: Image.Image, reference: Image.Image, reference_mask: Image.Image, placement: list[float]
) -> tuple[Image.Image, Image.Image]:
    """The photo with the reference's cut-out subject fitted into `placement`, and the blend region's alpha (255
    over the subject and its surroundings, 0 everywhere outside, feathered)."""
    subject_box = reference_mask.getbbox()
    if subject_box is None:
        raise ValueError("The reference mask marks no subject")
    subject = reference.crop(subject_box)
    matte = reference_mask.crop(subject_box)
    x, y, box_width, box_height = placement
    left, top = round(x * image.width), round(y * image.height)
    box_width, box_height = max(1, round(box_width * image.width)), max(1, round(box_height * image.height))
    scale = min(box_width / subject.width, box_height / subject.height)
    size = (max(1, round(subject.width * scale)), max(1, round(subject.height * scale)))
    # Centred across the box and standing on its bottom edge, as a person or object would.
    at = (left + (box_width - size[0]) // 2, top + box_height - size[1])
    composite = image.copy()
    composite.paste(subject.resize(size, Image.Resampling.LANCZOS), at, matte.resize(size, Image.Resampling.LANCZOS))
    pad_x, pad_y = round(box_width * BLEND_MARGIN), round(box_height * BLEND_MARGIN)
    blend = Image.new("L", image.size, 0)
    region = (
        max(0, left - pad_x),
        max(0, top - pad_y),
        min(image.width, left + box_width + pad_x),
        min(image.height, top + box_height + pad_y),
    )
    blend.paste(255, region)
    # Feather inward only: the blur reaches past the region's edge, and multiplying by the hard region cuts it back.
    return composite, ImageChops.multiply(blend.filter(ImageFilter.GaussianBlur(FEATHER)), blend)


def transfer(
    generate: Generate,
    image: Image.Image,
    params: GenerativeEditParams,
    reference: Image.Image,
    reference_mask: Image.Image,
) -> Image.Image:
    assert params.placement is not None
    composite, blend = place_subject(image, reference, reference_mask, params.placement)
    return edit(generate, composite, params, blend, [reference])


def run_edit(
    generate: Generate,
    image: Image.Image,
    params: GenerativeEditParams,
    mask: Image.Image | None = None,
    reference: Image.Image | None = None,
    reference_mask: Image.Image | None = None,
) -> Image.Image:
    """One generative edit of `image` with `params` (whose seed is set), through `generate`."""
    image = image.convert("RGB")
    if max(image.size) > MAX_INPUT_EDGE:
        raise ValueError(f"A photo for a generative edit can be at most {MAX_INPUT_EDGE} pixels a side")
    if mask is not None and mask.size != image.size:
        raise ValueError("The mask must be the same size as the photo")
    if params.mode == "extend":
        if mask is not None:
            raise ValueError("Extend takes no mask: it fills the new canvas")
        return extend(generate, image, params)
    if params.mode == "transfer":
        if reference is None or reference_mask is None:
            raise ValueError("Moving a subject needs the reference photo and its subject mask")
        if reference_mask.size != reference.size:
            raise ValueError("The reference mask must be the same size as the reference photo")
        if mask is not None:
            raise ValueError("Moving a subject takes a placement, not a mask")
        return transfer(generate, image, params, reference.convert("RGB"), reference_mask.convert("L"))
    if reference is not None or reference_mask is not None:
        raise ValueError("Only moving a subject takes a reference photo")
    return edit(generate, image, params, None if mask is None else mask.convert("L"))


def _mps_available(torch: Any) -> bool:
    mps = getattr(getattr(torch, "backends", None), "mps", None)
    return bool(mps is not None and mps.is_available())


def _vram_mb() -> int | None:
    """Video memory (NVIDIA CUDA) or unified GPU working-set memory (Apple Silicon MPS), or None."""
    import torch

    if torch.cuda.is_available():
        return int(torch.cuda.get_device_properties(0).total_memory // (1024 * 1024))
    if _mps_available(torch):
        mps_mod = getattr(torch, "mps", None)
        if mps_mod is not None and hasattr(mps_mod, "recommended_max_memory"):
            return int(mps_mod.recommended_max_memory() // (1024 * 1024))
        return host_memory_mb()
    return None


@lru_cache(maxsize=1)
def generative_edit_status() -> dict[str, Any]:
    """What `/capabilities` reports for `generative-edit`. A host without the runtime, an NVIDIA card, 16 GB of
    video memory or 32 GB of system memory reports the task unavailable and never loads the model."""
    status: dict[str, Any] = {
        "available": False,
        "model": MODEL_NAME,
        "vramFloorMb": VRAM_FLOOR_MB,
        "memoryFloorMb": MEMORY_FLOOR_MB,
        "maxPixels": MAX_PIXELS,
        "maxEdge": MAX_GENERATED_EDGE,
        "modes": list(MODES),
        "reason": None,
    }
    if any(importlib.util.find_spec(module) is None for module in ("torch", "diffusers", "accelerate")):
        status["reason"] = "no-runtime"
        return status
    vram = _vram_mb()
    memory = host_memory_mb()
    if vram is None:
        status["reason"] = "no-gpu"
    elif vram < VRAM_FLOOR_MB:
        status["reason"] = "below-vram-floor"
    elif memory is not None and memory < MEMORY_FLOOR_MB:
        status["reason"] = "below-memory-floor"
    else:
        status["available"] = True
    return status


def encode(image: Image.Image, seed: int) -> dict[str, Any]:
    png = io.BytesIO()
    image.save(png, format="PNG")
    return {
        "png": base64.b64encode(png.getvalue()).decode(),
        "width": image.width,
        "height": image.height,
        "seed": seed,
        "model": MODEL_NAME,
    }


class GenerativeEditModel(InferenceModel):
    depends = []
    identity = (ModelType.VISUAL, ModelTask.GENERATIVE_EDIT)

    def __init__(self, model_name: str, **model_kwargs: Any) -> None:
        super().__init__(model_name, **model_kwargs, model_format=ModelFormat.ONNX)

    @property
    def model_path(self) -> Path:
        return self.cache_dir / "model_index.json"

    @property
    def cached(self) -> bool:
        return self.model_path.is_file() and all((self.cache_dir / path).is_file() for path, _ in WEIGHTS)

    def missing_runtime(self) -> str | None:
        status = generative_edit_status()
        return None if status["available"] else f"generative edits need an NVIDIA card ({status['reason']})"

    def _download(self) -> None:
        repo_id = f"{MODEL_SOURCE_ORG}/{MODEL_NAME}"
        # The cache folder is named by `clean_name`, which drops the dot (`qwen-image-21`).
        if self.model_name != clean_name(MODEL_NAME):
            raise self._unavailable(repo_id, model_source_url(), "is not a generative edit model")
        self._download_from_source(MODEL_NAME, revision=REVISION, ignore_patterns=["assets/*"])
        for path, expected in WEIGHTS:
            file = self.cache_dir / path
            if not file.is_file():
                raise self._unavailable(repo_id, model_source_url(), reason=f"has no {path}")
            digest = hashlib.sha256()
            with file.open("rb") as handle:
                for chunk in iter(lambda: handle.read(1 << 24), b""):
                    digest.update(chunk)
            if digest.hexdigest() != expected:
                file.unlink()
                raise self._unavailable(repo_id, model_source_url(), reason=f"failed the checksum of {path}")

    def _load(self) -> Any:
        import torch
        from diffusers import QwenImage21Pipeline
        from diffusers.hooks import apply_layerwise_casting

        pipeline = QwenImage21Pipeline.from_pretrained(
            self.cache_dir,
            torch_dtype=torch.bfloat16,
            local_files_only=True,
            use_safetensors=True,
        )
        vram = _vram_mb() or 0
        if vram < FULL_PRECISION_VRAM_MB:
            # 8-bit storage, 16-bit compute: 17 GB of weights instead of 33 (FL-775).
            for module in (pipeline.transformer, pipeline.text_encoder):
                apply_layerwise_casting(module, storage_dtype=torch.float8_e4m3fn, compute_dtype=torch.bfloat16)
        if torch.cuda.is_available():
            if vram < RESIDENT_VRAM_MB:
                # 16 GB: the encoder runs first and leaves the card; the decoder works in tiles above 1 megapixel.
                pipeline.enable_model_cpu_offload()
                pipeline.vae.enable_tiling()
            else:
                pipeline.to("cuda")
        elif _mps_available(torch):
            pipeline.to("mps")
            pipeline.vae.enable_tiling()
        else:
            pipeline.enable_model_cpu_offload()
        return pipeline

    def _generate(
        self, prompt: str, images: list[Image.Image], width: int, height: int, steps: int, seed: int
    ) -> Image.Image:
        import torch

        pipeline: Any = self.session  # a diffusers pipeline, not an ONNX session
        result = pipeline(
            prompt=prompt,
            image=images,
            width=width,
            height=height,
            num_inference_steps=steps,
            generator=torch.Generator("cpu").manual_seed(seed),
            output_resolution=round(math.sqrt(width * height)),
        )
        image: Image.Image = result.images[0]
        return image

    def _predict(
        self,
        image: Image.Image,
        params: GenerativeEditParams,
        mask: Image.Image | None = None,
        reference: Image.Image | None = None,
        reference_mask: Image.Image | None = None,
        **_: Any,
    ) -> dict[str, Any]:
        if params.seed is None:
            params = params.model_copy(update={"seed": secrets.randbelow(2**32)})
        assert params.seed is not None
        result = run_edit(self._generate, image, params, mask, reference, reference_mask)
        return encode(result, params.seed)
