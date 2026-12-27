"""cover.py <photos> <masks> <scenes>: put a real subject over each known background (covered.png).

ObjectClear is shown the photo with the object still in it, so a bare mask over an untouched photo would hand it the answer.
"""
import json, sys
from pathlib import Path
import numpy as np
from PIL import Image, ImageFilter

photos, masks, root = map(Path, sys.argv[1:4])
Image.MAX_IMAGE_PIXELS = None
subjects = [f for f in sorted(masks.glob("*.png")) if 0.02 < (np.asarray(Image.open(f).convert("L")) > 127).mean() < 0.3]
known = [s for s in json.loads((root / "scenes.json").read_text()) if s["kind"] == "known"]
for i, s in enumerate(known):
    d = root / s["scene"]
    f = subjects[i % len(subjects)]
    scene, hole = Image.open(d / "image.png").convert("RGB"), Image.open(d / "mask.png").convert("L").point(lambda v: 255 if v > 127 else 0)
    own = Image.open(f).convert("L").point(lambda v: 255 if v > 127 else 0)
    photo = Image.open(photos / f.name[:-4]).convert("RGB")
    box, to = own.getbbox(), hole.getbbox()
    k = photo.width / own.width
    size = (to[2] - to[0], to[3] - to[1])
    subject = photo.crop([round(v * k) for v in box]).resize(size, Image.Resampling.LANCZOS)
    # A little inside the mask, as a person's own selection reaches past the edge.
    inside = hole.filter(ImageFilter.MinFilter(max(3, max(scene.size) // 200) | 1)).filter(ImageFilter.GaussianBlur(1))
    layer = scene.copy()
    layer.paste(subject, to[:2])
    Image.composite(layer, scene, inside).save(d / "covered.png", compress_level=1)
print(len(known), "covered")
