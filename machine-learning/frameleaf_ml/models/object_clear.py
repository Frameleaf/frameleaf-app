"""Clean Up Remove, the high version: ObjectClear takes an object away together with its shadow and reflection.

Same `inpaint` task as LaMa (`inpaint.py`), under the model name `objectclear`, for hosts with a graphics card.
The answer is `{png, width, height}` like LaMa's, but the PNG is RGBA: its alpha is where the picture changed,
which reaches past the mask wherever a shadow went too. Everything outside it is the photo's own pixels.

ObjectClear is SDXL inpainting with three changes, made here around diffusers' own pipeline: the object's picture
takes the place of the prompt's last word, the model sees the photo with the object still in it, and the attention
paid to that word says which places were the object's (its shadow included).
"""

from __future__ import annotations

import base64
import hashlib
import importlib.util
import io
import secrets
from functools import lru_cache
from threading import Lock
from typing import Any

import cv2
import numpy as np
from numpy.typing import NDArray
from PIL import Image

from frameleaf_ml.config import model_source_url
from frameleaf_ml.models.base import MODEL_SOURCE_ORG, InferenceModel
from frameleaf_ml.models.generative_edit import _mps_available, _vram_mb
from frameleaf_ml.models.inpaint import MAX_EDGE
from frameleaf_ml.schemas import ModelFormat, ModelTask, ModelType

MODEL_NAME = "objectclear"
# The published frameleaf/objectclear commit.
REVISION: str | None = "759aeb0888c2700d725add70e7e2640f91d299b6"
WEIGHTS: tuple[tuple[str, str], ...] = (
    (
        "image_prompt_encoder/model.fp16.safetensors",
        "b47855ae800bd22f5c4ea2ff232f7b7933b2d6b7fea5fcfd2401d0968f3c7858",
    ),
    ("postfuse_module/model.fp16.safetensors", "243ead83f739b78c412d91710fd639af85148c6983f964b24bf0b11784ae7dcb"),
    ("text_encoder/model.fp16.safetensors", "fc83cf401d930147807e7c44021c164bcc5508c9d4cc0ff35f4e354685ca9cd0"),
    ("text_encoder_2/model.fp16.safetensors", "a8622bd41f8d359df484fdf9de091edb9337a2fd747f0a5c9c320a62e24d1fd3"),
    (
        "unet/diffusion_pytorch_model.fp16.safetensors",
        "6be7ea28701076d2dcc86adbcbbbf931b3c6ab4ee3cb180e3e3d537d172d3923",
    ),
    (
        "vae/diffusion_pytorch_model.fp16.safetensors",
        "4ad62825e5c8b31eefb77355ba6693785619bf7d669d9b1a6fd9f19dec6d65b3",
    ),
)

PROMPT = "remove the instance of object"
OBJECT_TOKEN = 5  # "object" in PROMPT, after the start token
ATTENTION_LAYER = "down_blocks.1.attentions.0.transformer_blocks.0.attn2"
SHORT_SIDE = 512  # what the model was trained at
STEPS = 20
GUIDANCE = 2.5
CLIP_MEAN = (0.48145466, 0.4578275, 0.40821073)
CLIP_STD = (0.26862954, 0.26130258, 0.27577711)

VRAM_FLOOR_MB = 7_500  # an "8 GB" card, parts taking turns on it
RESIDENT_VRAM_MB = 11_000
UNIFIED_FLOOR_MB = 15_000  # Apple: the whole model stays in memory shared with everything else


@lru_cache(maxsize=1)
def _host_reason() -> str | None:
    if any(importlib.util.find_spec(module) is None for module in ("torch", "diffusers", "accelerate")):
        return "no-runtime"
    import torch

    vram = _vram_mb()
    if vram is None:
        return "no-gpu"
    return "below-vram-floor" if vram < (VRAM_FLOOR_MB if torch.cuda.is_available() else UNIFIED_FLOOR_MB) else None


def object_clear_status() -> dict[str, Any]:
    """Whether this host can run ObjectClear, and whether its files are here yet. `/capabilities` reports it; the
    server uses LaMa until both are true, so nobody waits for an 8 GB download with a photo open."""
    reason = "not-published" if REVISION is None else _host_reason()
    ready = reason is None and ObjectClearModel(MODEL_NAME).cached
    return {"available": reason is None, "ready": ready, "model": MODEL_NAME, "reason": reason}


def working_size(width: int, height: int) -> tuple[int, int]:
    """The short side at 512, the long side at most twice that, in steps of 32."""
    scale = min(SHORT_SIDE / min(width, height), 2 * SHORT_SIDE / max(width, height))
    return max(64, round(width * scale / 32) * 32), max(64, round(height * scale / 32) * 32)


def blend(
    photo: NDArray[np.uint8], made: NDArray[np.uint8], attention: NDArray[np.float32], mask: NDArray[np.uint8]
) -> tuple[NDArray[np.uint8], NDArray[np.uint8]]:
    """(picture, alpha) at the model's size: `made` where the object and its shadow were, elsewhere the photo's
    own detail in `made`'s colours, and an alpha that is zero where nothing visibly changed."""
    height, width = photo.shape[:2]
    core = cv2.resize((attention > 0.5).astype(np.float32), (width, height), interpolation=cv2.INTER_NEAREST)
    soft = cv2.dilate(core, cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (21, 21)))
    soft = np.maximum(core, cv2.GaussianBlur(soft, (9, 9), 2))[..., None]
    kept, drawn = photo * (1 - core[..., None]), made * (1 - core[..., None])
    around = kept + cv2.GaussianBlur((drawn - kept).astype(np.float32), (0, 0), 13)
    picture = np.clip(around * (1 - soft) + made * soft, 0, 255).round().astype(np.uint8)

    moved = np.abs(picture.astype(np.int16) - photo).max(-1).astype(np.uint8)
    alpha: Any = (cv2.GaussianBlur(moved, (0, 0), 3) > 14).astype(np.uint8) * 255
    alpha = cv2.GaussianBlur(cv2.dilate(alpha, np.ones((9, 9), np.uint8)), (0, 0), 3)
    grown = cv2.GaussianBlur(cv2.dilate(mask, np.ones((5, 5), np.uint8)), (0, 0), 1)
    return picture, np.maximum(alpha, grown)


class ObjectClearModel(InferenceModel):
    depends = []
    identity = (ModelType.VISUAL, ModelTask.INPAINT)

    def __init__(self, model_name: str, **model_kwargs: Any) -> None:
        super().__init__(model_name, **model_kwargs, model_format=ModelFormat.ONNX)
        self._turn = Lock()  # one picture at a time: they share the card and `self.attention`

    @property
    def cached(self) -> bool:
        return all((self.cache_dir / path).is_file() for path, _ in WEIGHTS)

    def missing_runtime(self) -> str | None:
        status = object_clear_status()
        return None if status["available"] else f"ObjectClear needs a graphics card ({status['reason']})"

    def _download(self) -> None:
        repo_id = f"{MODEL_SOURCE_ORG}/{MODEL_NAME}"
        if REVISION is None:
            raise self._unavailable(repo_id, model_source_url(), reason="is not published yet")
        self._download_from_source(MODEL_NAME, revision=REVISION)
        for path, expected in WEIGHTS:
            file = self.cache_dir / path
            if not file.is_file():
                raise self._unavailable(repo_id, model_source_url(), reason=f"has no {path}")
            with file.open("rb") as handle:
                digest = hashlib.file_digest(handle, "sha256").hexdigest()
            if digest != expected:
                file.unlink()
                raise self._unavailable(repo_id, model_source_url(), reason=f"failed the checksum of {path}")

    def _load(self) -> Any:
        import torch
        from diffusers import StableDiffusionXLInpaintPipeline
        from diffusers.models.attention_processor import AttnProcessor
        from safetensors.torch import load_file
        from torch import nn
        from transformers import CLIPVisionModelWithProjection

        half = torch.float16
        pipeline = StableDiffusionXLInpaintPipeline.from_pretrained(
            self.cache_dir, torch_dtype=half, variant="fp16", local_files_only=True, use_safetensors=True
        )
        pipeline.set_progress_bar_config(disable=True)
        # SDXL's decoder overflows at half precision, which gave a black picture for one of thirty test scenes.
        pipeline.vae.to(torch.float32)
        pipeline.vae.register_to_config(force_upcast=False)
        self.device = "cuda" if torch.cuda.is_available() else "mps" if _mps_available(torch) else "cpu"
        if self.device == "cuda" and (_vram_mb() or 0) < RESIDENT_VRAM_MB:
            pipeline.enable_model_cpu_offload()
        else:
            pipeline.to(self.device)

        # Small enough to stay in main memory: they run once per picture.
        self.see = CLIPVisionModelWithProjection.from_pretrained(  # type: ignore[no-untyped-call]
            self.cache_dir / "image_prompt_encoder", torch_dtype=torch.float32, variant="fp16", local_files_only=True
        ).eval()
        weights = load_file(self.cache_dir / "postfuse_module" / "model.fp16.safetensors")

        def layer(name: str, module: Any) -> Any:
            module.load_state_dict(
                {key.removeprefix(name + "."): v.float() for key, v in weights.items() if key.startswith(name + ".")}
            )
            return module

        self.fuse = {
            f"{mlp}.{part}": layer(f"{mlp}.{part}", module)
            for mlp, size in (("mlp1", 768), ("mlp2", 2048))
            for part, module in (
                ("layernorm", nn.LayerNorm(size)),
                ("fc1", nn.Linear(size, 2048)),
                ("fc2", nn.Linear(2048, 2048)),
            )
        } | {"layer_norm": layer("layer_norm", nn.LayerNorm(2048))}

        attention = pipeline.unet.get_submodule(ATTENTION_LAYER)
        attention.set_processor(AttnProcessor())
        # At half precision these scores overflow on some photos, and the whole picture comes out black.
        attention.upcast_attention = True
        scores = attention.get_attention_scores

        def remember(*args: Any, **kwargs: Any) -> Any:
            self.attention = scores(*args, **kwargs)
            return self.attention

        attention.get_attention_scores = remember
        return pipeline

    def _object_word(self, pixels: Any) -> Any:
        """The object's picture (0 to 1, the rest grey) as the word the prompt ends in."""
        import torch
        from torch.nn import functional

        pixels = functional.interpolate(pixels, (224, 224), mode="bilinear", antialias=True)
        pixels = (pixels - torch.tensor(CLIP_MEAN).view(3, 1, 1)) / torch.tensor(CLIP_STD).view(3, 1, 1)
        word = self.see(pixels).image_embeds
        for mlp in ("mlp1", "mlp2"):
            step = self.fuse[f"{mlp}.fc1"](self.fuse[f"{mlp}.layernorm"](word))
            step = self.fuse[f"{mlp}.fc2"](functional.gelu(step))
            word = step + word if mlp == "mlp2" else step
        return self.fuse["layer_norm"](word)

    def _generate(self, image: Image.Image, mask: Image.Image, seed: int) -> tuple[Image.Image, NDArray[np.float32]]:
        """The model's picture and, at a sixteenth of its size, how far each place belonged to the object."""
        import torch

        pipeline: Any = self.session
        half, device = torch.float16, self.device
        width, height = image.size
        with torch.inference_mode():
            pixels = torch.from_numpy(np.asarray(image, np.float32) / 127.5 - 1).permute(2, 0, 1)[None]
            covered = torch.from_numpy((np.asarray(mask) > 127).astype(np.float32))[None, None]
            words, empty, pooled, empty_pooled = pipeline.encode_prompt(PROMPT, device=device)
            words = words.clone()
            words[:, OBJECT_TOKEN] = self._object_word(pixels * covered).to(words)

            generator = torch.Generator("cpu").manual_seed(seed)
            shown = pipeline.vae.encode(pixels.to(device)).latent_dist
            scale = pipeline.vae.config.scaling_factor
            # Drawn in ObjectClear's own order, so a seed gives the picture its authors' code gives.
            latents = (shown.sample(generator) * scale).to(half)
            noise = torch.randn(latents.shape, generator=generator, dtype=half).to(device)
            seen = (shown.sample(generator) * scale).to(half)
            keep = torch.nn.functional.interpolate(covered, size=latents.shape[-2:]).to(latents)

            def hold(pipe: Any, step: int, _: Any, values: dict[str, Any]) -> dict[str, Any]:
                # After the first step, everything but the object starts again from the photo.
                if step == 0:
                    around = pipe.scheduler.add_noise(latents, noise, pipe.scheduler.timesteps[1:2])
                    values["latents"] = ((1 - keep) * around + keep * values["latents"]).to(half)
                return values

            result = pipeline(
                prompt_embeds=words,
                negative_prompt_embeds=empty,
                pooled_prompt_embeds=pooled,
                negative_pooled_prompt_embeds=empty_pooled,
                image=image,
                mask_image=mask,
                masked_image_latents=seen,
                latents=noise,
                width=width,
                height=height,
                strength=1.0,
                num_inference_steps=STEPS,
                guidance_scale=GUIDANCE,
                callback_on_step_end=hold,
                output_type="latent",
            ).images
            decoded = pipeline.vae.decode(result.float() / scale, return_dict=False)[0]
            made = pipeline.image_processor.postprocess(decoded, output_type="pil")[0]
            scores = self.attention.chunk(2)[1][:, :, OBJECT_TOKEN].float().mean(0).view(height // 16, width // 16)
            self.attention = None
            scores = (scores - scores.min()) / (scores.max() - scores.min() + 1e-8)
            # Doubled as ObjectClear does before it cuts at a half, which rounds the outline.
            scores = torch.nn.functional.interpolate(scores[None, None], scale_factor=2, mode="bilinear")[0, 0]
        if not np.asarray(made).any():
            raise RuntimeError("ObjectClear made an empty picture")
        return made, scores.cpu().numpy()

    def _predict(
        self, image: Image.Image, mask: Image.Image | None = None, seed: int | None = None, **_: Any
    ) -> dict[str, Any]:
        """Without a `seed` every request draws anew, so asking again gives another try."""
        if mask is None:
            raise ValueError("Inpainting needs a mask")
        if min(image.size) <= 0 or max(image.size) > MAX_EDGE:
            raise ValueError(f"Inpainting needs an image of at most {MAX_EDGE} pixels a side")
        if mask.size != image.size:
            raise ValueError("The mask must be the same size as the image")
        image, mask = image.convert("RGB"), mask.convert("L")
        if mask.getextrema()[1] == 0:
            return self._encode(image, Image.new("L", image.size))
        size = working_size(*image.size)
        small = image.resize(size, Image.Resampling.BICUBIC)
        # "Any coverage" keeps thin strokes that a plain downscale would drop.
        covered = mask.resize(size, Image.Resampling.BILINEAR).point(lambda value: 255 if value > 0 else 0)
        with self._turn:
            made, attention = self._generate(small, covered, secrets.randbelow(2**32) if seed is None else seed)
        picture, changed = blend(np.asarray(small), np.asarray(made), attention, np.asarray(covered))
        alpha = Image.fromarray(changed).resize(image.size, Image.Resampling.BILINEAR)
        alpha = Image.fromarray(np.maximum(np.asarray(alpha), np.asarray(mask)))
        filled = Image.fromarray(picture).resize(image.size, Image.Resampling.BICUBIC)
        return self._encode(Image.composite(filled, image, alpha), alpha)

    @staticmethod
    def _encode(image: Image.Image, alpha: Image.Image) -> dict[str, Any]:
        png = io.BytesIO()
        image = image.copy()
        image.putalpha(alpha)
        image.save(png, format="PNG")
        return {"png": base64.b64encode(png.getvalue()).decode(), "width": image.width, "height": image.height}
