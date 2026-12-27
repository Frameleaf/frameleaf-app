"""score.py <scenes> <name…>: how much of the hidden background's detail each model gives back, and a sheet to judge by eye."""
import json, sys
from pathlib import Path
import numpy as np
from PIL import Image, ImageDraw

root, models = Path(sys.argv[1]), sys.argv[2:]
scenes = json.loads((root / "scenes.json").read_text())


def lab(a):
    c = a.astype(np.float32) / 255
    c = np.where(c <= 0.04045, c / 12.92, ((c + 0.055) / 1.055) ** 2.4) @ np.array([[.4124, .2126, .0193], [.3576, .7152, .1192], [.1805, .0722, .9505]], np.float32) / np.array([.9505, 1, 1.089], np.float32)
    f = np.where(c > 216 / 24389, np.cbrt(c), (24389 / 27 * c + 16) / 116)
    return np.stack([116 * f[..., 1] - 16, 500 * (f[..., 0] - f[..., 1]), 200 * (f[..., 1] - f[..., 2])], -1)


def detail(L, m):
    e = np.abs(L - (np.roll(L, 1, 0) + np.roll(L, -1, 0) + np.roll(L, 1, 1) + np.roll(L, -1, 1)) / 4)
    return e[m].mean()


for n in models:
    rows = []
    for s in (s for s in scenes if s["kind"] == "known"):
        d = root / s["scene"]
        truth, got = (lab(np.asarray(Image.open(d / f"{k}.png").convert("RGB"))) for k in ("image", n))
        m = np.asarray(Image.open(d / "mask.png")) > 250
        blur = lambda a: np.asarray(Image.fromarray(a[..., 0].astype(np.float32)).resize((48, 48), Image.Resampling.BOX))
        # At 512 too: the size the models work at, so this one is not about scaling back up.
        k = 512 / min(m.shape[::-1])
        small = lambda a: np.asarray(Image.fromarray(a[..., 0].astype(np.float32)).resize((round(m.shape[1] * k), round(m.shape[0] * k)), Image.Resampling.BOX))
        sm = np.asarray(Image.fromarray(m).resize((round(m.shape[1] * k), round(m.shape[0] * k))))
        rows.append((detail(got[..., 0], m) / detail(truth[..., 0], m), np.abs(blur(truth) - blur(got)).max(), detail(small(got), sm) / detail(small(truth), sm), np.abs(truth - got)[m].mean()))
    r = np.array(rows)
    print(f"{n}: detail kept {np.median(r[:, 0]):.0%} (worst {r[:, 0].min():.0%}, best {r[:, 0].max():.0%}); largest patch of wrong brightness {np.median(r[:, 1]):.1f} L*; at 512 {np.median(r[:, 2]):.0%}; average distance from the truth {np.median(r[:, 3]):.1f}")
cell, cols = 300, 2 + len(models)
for part, kind in enumerate(("known", "real")):
    some = [s for s in scenes if s["kind"] == kind]
    sheet = Image.new("RGB", (cell * cols * 2, (cell + 4) * ((len(some) + 1) // 2)), "white")
    for i, s in enumerate(some):
        d = root / s["scene"]
        im, m = Image.open(d / "image.png").convert("RGB"), Image.open(d / "mask.png")
        marked = Image.composite(Image.new("RGB", im.size, (255, 0, 90)), im, m.point(lambda v: v * 6 // 10))
        for j, p in enumerate([im, marked, *(Image.open(d / f"{n}.png") for n in models)]):
            p = p.copy(); p.thumbnail((cell - 4, cell - 4)); sheet.paste(p, ((i % 2 * cols + j) * cell, i // 2 * (cell + 4)))
        ImageDraw.Draw(sheet).text((i % 2 * cols * cell + 4, i // 2 * (cell + 4) + 4), s["scene"], fill="yellow")
    sheet.save(root / f"sheet-{kind}.jpg", quality=88)
