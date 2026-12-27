"""lama.py <scenes> <model.onnx>: today's server: the window at 1,024 px, the model at 512, scaled back up."""
import json, sys, time
from pathlib import Path
import numpy as np
import onnxruntime as ort
from PIL import Image

root = Path(sys.argv[1])
session = ort.InferenceSession(sys.argv[2], providers=["CPUExecutionProvider"])
names = [i.name for i in session.get_inputs()]
mask_in = next(n for n in names if "mask" in n)
image_in = next(n for n in names if n != mask_in)
for s in json.loads((root / "scenes.json").read_text()):
    d = root / s["scene"]
    full, full_mask = Image.open(d / "covered.png" if (d / "covered.png").exists() else d / "image.png").convert("RGB"), Image.open(d / "mask.png").convert("L")
    im = full.copy()
    im.thumbnail((1024, 1024), Image.Resampling.LANCZOS)
    t = time.time()
    x = np.asarray(im.resize((512, 512), Image.Resampling.BICUBIC), np.float32).transpose(2, 0, 1)[None] / 255
    m = (np.asarray(full_mask.resize((512, 512), Image.Resampling.BILINEAR)) > 0).astype(np.float32)[None, None]
    y = session.run(None, {image_in: np.ascontiguousarray(x), mask_in: m})[0][0]
    y = y * 255 if y.max() <= 1 else y
    fill = Image.fromarray(np.clip(y.transpose(1, 2, 0), 0, 255).round().astype(np.uint8)).resize(im.size, Image.Resampling.BICUBIC)
    Image.composite(fill.resize(full.size, Image.Resampling.BICUBIC), full, full_mask).save(d / "lama.png", compress_level=1)
    s["lama_seconds"] = round(time.time() - t, 2)
    print(s["scene"], s["lama_seconds"], flush=True)
