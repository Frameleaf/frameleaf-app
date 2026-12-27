"""scenes.py <photos> <masks> <out>: 30 busy scenes. 18 hide a piece of background we know (scored), 12 remove a real subject (judged by eye).

Each scene is the server's own fill window (developFillWindow) kept at full detail, up to 2,048 px: image.png, mask.png.
"""
import json, sys
from pathlib import Path
import numpy as np
from PIL import Image

photos, masks, out = map(Path, sys.argv[1:4])
Image.MAX_IMAGE_PIXELS = None
out.mkdir(parents=True, exist_ok=True)
found = {}
for f in sorted(masks.glob("*.png")):
    m = np.asarray(Image.open(f).convert("L")) > 127
    share = m.mean()
    if 0.02 < share < 0.3:
        found[f.name[:-4]] = m
names = list(found)
scenes = []


def save(name, kind, photo, mask):
    ys, xs = np.where(mask)
    box = [xs.min(), ys.min(), xs.max() + 1, ys.max() + 1]
    margin = max(box[2] - box[0], box[3] - box[1]) // 2 + 1
    window = [max(0, box[0] - margin), max(0, box[1] - margin), min(photo.width, box[2] + margin), min(photo.height, box[3] + margin)]
    crop = photo.crop([int(v) for v in window])
    m = Image.fromarray((mask[window[1]:window[3], window[0]:window[2]] * 255).astype(np.uint8))
    crop.thumbnail((2048, 2048), Image.Resampling.LANCZOS)
    m = m.resize(crop.size, Image.Resampling.BILINEAR)
    d = out / f"{len(scenes):02d}"
    d.mkdir(exist_ok=True)
    crop.save(d / "image.png", compress_level=1)
    m.save(d / "mask.png")
    scenes.append({"scene": d.name, "kind": kind, "photo": name})


# Known background: another photo's subject shape over the busiest place that isn't a subject itself.
busy = []
for f in sorted(photos.glob("*.jpg")):
    im = Image.open(f)
    im.draft("RGB", (3000, 3000))
    g = np.asarray(im.convert("L").resize((96, round(96 * im.height / im.width)), Image.Resampling.BOX), dtype=np.float32)
    own = found.get(f.name)
    if (masks / f"{f.name}.png").exists():
        own = np.asarray(Image.open(masks / f"{f.name}.png").convert("L").resize((g.shape[1], g.shape[0]))) > 40
    detail = np.abs(np.diff(g, axis=0, prepend=g[:1])) + np.abs(np.diff(g, axis=1, prepend=g[:, :1]))
    h, w = g.shape[0] // 3, g.shape[1] // 4
    best = max(((detail[y:y + h, x:x + w].mean() if own is None or not own[y:y + h, x:x + w].any() else -1, y / g.shape[0], x / g.shape[1])
                for y in range(4, g.shape[0] - h - 4, 4) for x in range(4, g.shape[1] - w - 4, 4)), default=(-1, 0, 0))
    busy.append((best[0], f, best[1], best[2]))
busy.sort(key=lambda b: -b[0])
for i, (_, f, y, x) in enumerate(busy[:18]):
    photo = Image.open(f).convert("RGB")
    shape = found[names[i % len(names)]]
    ys, xs = np.where(shape)
    shape = shape[ys.min():ys.max() + 1, xs.min():xs.max() + 1]
    bw, bh = photo.width // 4, photo.height // 3
    s = min(bw / shape.shape[1], bh / shape.shape[0])
    small = np.asarray(Image.fromarray(shape).resize((max(8, int(shape.shape[1] * s)), max(8, int(shape.shape[0] * s)))))
    mask = np.zeros((photo.height, photo.width), bool)
    top, left = int(y * photo.height), int(x * photo.width)
    mask[top:top + small.shape[0], left:left + small.shape[1]] = small
    save(f.name, "known", photo, mask)
for name in names[:12]:
    photo = Image.open(photos / name).convert("RGB")
    m = Image.fromarray((found[name] * 255).astype(np.uint8)).resize(photo.size)
    grow = max(3, max(photo.size) // 200) | 1  # a person's own selection reaches a little past the edge
    small = m.resize((photo.width // 8, photo.height // 8)).point(lambda v: 255 if v > 20 else 0)
    from PIL import ImageFilter
    small = small.filter(ImageFilter.MaxFilter(max(3, grow // 8 | 1)))
    save(name, "real", photo, np.asarray(small.resize(photo.size)) > 127)
(out / "scenes.json").write_text(json.dumps(scenes, indent=1))
print(len(scenes), "scenes")
