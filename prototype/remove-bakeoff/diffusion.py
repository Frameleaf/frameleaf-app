"""diffusion.py <objectclear|rorem> <scenes> <weights> <code> [--short 512] [--name n] [scene…]: the two challengers, each with its own published settings."""
import argparse, json, sys, time
from pathlib import Path

a = argparse.ArgumentParser()
a.add_argument("model"); a.add_argument("scenes", type=Path); a.add_argument("weights"); a.add_argument("code")
a.add_argument("--short", type=int, default=512); a.add_argument("--steps", type=int); a.add_argument("--name"); a.add_argument("--full", action="store_true", help="full precision: half overflowed in the last step of one scene"); a.add_argument("only", nargs="*")
a = a.parse_args()
sys.path.insert(0, a.code)
import numpy as np
import torch
from PIL import Image, ImageFilter

name, dev = a.name or a.model, "mps"
if a.model == "objectclear":
    from objectclear.pipelines import ObjectClearPipeline
    pipe = ObjectClearPipeline.from_pretrained_with_custom_modules(a.weights, torch_dtype=torch.float16, apply_attention_guided_fusion=True, variant="fp16")
    if a.full:
        pipe.to(dtype=torch.float32)
else:
    from diffusers import StableDiffusionXLInpaintPipeline
    pipe = StableDiffusionXLInpaintPipeline.from_pretrained(a.weights, torch_dtype=torch.float16)
pipe.to(dev)
pipe.set_progress_bar_config(disable=True)
for s in json.loads((a.scenes / "scenes.json").read_text()):
    if a.only and s["scene"] not in a.only:
        continue
    d = a.scenes / s["scene"]
    if (d / f"{name}.png").exists():
        continue
    full, full_mask = Image.open(d / "covered.png" if (d / "covered.png").exists() else d / "image.png").convert("RGB"), Image.open(d / "mask.png").convert("L")
    k = a.short / min(full.size)
    size = tuple(round(v * k / 32) * 32 for v in full.size)
    im, m = full.resize(size, Image.Resampling.BICUBIC), full_mask.resize(size, Image.Resampling.BILINEAR).point(lambda v: 255 if v > 0 else 0)
    gen, t = torch.Generator("cpu").manual_seed(42), time.time()
    if a.model == "objectclear":
        out = pipe(prompt="remove the instance of object", image=im, mask_image=m, generator=gen, num_inference_steps=a.steps or 20, guidance_scale=2.5, height=size[1], width=size[0], return_attn_map=False).images[0]
    else:
        m = m.filter(ImageFilter.MaxFilter(21))
        out = pipe(prompt="4K, high quality, masterpiece, Highly detailed, Sharp focus, Professional, photorealistic, realistic",
                   negative_prompt="low quality, worst, bad proportions, blurry, extra finger, Deformed, disfigured, unclear background",
                   image=im, mask_image=m, generator=gen, num_inference_steps=a.steps or 50, guidance_scale=1.0, strength=0.99, height=size[1], width=size[0]).images[0]
    out = out.resize(size)
    seconds = time.time() - t
    # Untouched places keep their own pixels: blend where the object was, and where the model took away more (a shadow, a reflection).
    moved = np.abs(np.asarray(out, np.int16) - np.asarray(im, np.int16)).max(-1).astype(np.uint8)
    where = Image.fromarray(moved).filter(ImageFilter.GaussianBlur(3)).point(lambda v: 255 if v > 14 else 0).filter(ImageFilter.MaxFilter(9)).filter(ImageFilter.GaussianBlur(3))
    where = Image.fromarray(np.maximum(np.asarray(where), np.asarray(m.filter(ImageFilter.MaxFilter(5)).filter(ImageFilter.GaussianBlur(1)))))
    where = Image.fromarray(np.maximum(np.asarray(where.resize(full.size, Image.Resampling.BILINEAR)), np.asarray(full_mask)))
    Image.composite(out.resize(full.size, Image.Resampling.BICUBIC), full, where).save(d / f"{name}.png", compress_level=1)
    held = torch.mps.driver_allocated_memory()
    torch.mps.empty_cache()
    print(s["scene"], size, f"{seconds:.1f}s", f"memory {held / 2**30:.1f} GB", "BROKEN" if np.asarray(out).mean() < np.asarray(im).mean() / 2 else "", flush=True)
