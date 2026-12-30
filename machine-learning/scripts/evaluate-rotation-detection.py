#!/usr/bin/env python3
"""
FL-958: Evaluate zero-shot CLIP sideways/upside-down photo rotation detection
against a labelled fixture set (target: precision >= 95% on 200 images).

Fixture manifest format (JSON list):
  [
    {"path": "img001.jpg", "expected_degrees": 0},
    {"path": "img002.jpg", "expected_degrees": 90},
    ...
  ]

Usage:
  python3 machine-learning/scripts/evaluate-rotation-detection.py \
    --manifest /path/to/fixture/manifest.json \
    --ml-url http://localhost:3003 \
    --model ViT-B-32__openai \
    --min-margin 0.045 \
    --min-precision 0.95
"""

from __future__ import annotations

import argparse
import io
import json
import math
import sys
import urllib.request
from pathlib import Path
from typing import Any

UPRIGHT_PROMPTS = [
    "an upright photo",
    "a properly oriented photograph, right side up",
    "a photo taken with the horizon level and people standing upright",
]

ROTATED_PROMPTS = [
    "a sideways photo rotated 90 degrees",
    "an upside down photo",
    "a photo tilted on its side in the wrong orientation",
]

ANGLES = (0, 90, 180, 270)


def l2_normalize(vec: list[float]) -> list[float]:
    norm = math.sqrt(sum(v * v for v in vec))
    if norm <= 1e-12:
        return vec
    return [v / norm for v in vec]


def dot(a: list[float], b: list[float]) -> float:
    return sum(x * y for x, y in zip(a, b))


def predict_angle(
    embeddings: dict[int, list[float]],
    upright: list[list[float]],
    rotated: list[list[float]],
    min_margin: float = 0.045,
    min_second_gap: float = 0.015,
) -> tuple[int, float]:
    scores: dict[int, float] = {}
    for angle in ANGLES:
        vec = l2_normalize(embeddings[angle])
        pos = sum(dot(vec, p) for p in upright) / len(upright)
        neg = sum(dot(vec, p) for p in rotated) / len(rotated)
        scores[angle] = pos - neg

    non_zero = sorted(((a, scores[a]) for a in (90, 180, 270)), key=lambda item: item[1], reverse=True)
    best_angle, best_score = non_zero[0]
    _, second_score = non_zero[1]
    margin = best_score - scores[0]
    if margin < min_margin or (best_score - second_score) < min_second_gap:
        return 0, margin
    return best_angle, margin


def encode_text(ml_url: str, model_name: str, text: str) -> list[float]:
    payload = json.dumps({"clip": {"textual": {"modelName": model_name}}}).encode("utf-8")
    boundary = "----FrameleafRotationEval"
    body = (
        f"--{boundary}\r\n"
        f'Content-Disposition: form-data; name="entries"\r\n\r\n'
        f"{payload.decode('utf-8')}\r\n"
        f"--{boundary}\r\n"
        f'Content-Disposition: form-data; name="text"\r\n\r\n'
        f"{text}\r\n"
        f"--{boundary}--\r\n"
    ).encode("utf-8")
    req = urllib.request.Request(
        f"{ml_url.rstrip('/')}/predict",
        data=body,
        headers={"Content-Type": f"multipart/form-data; boundary={boundary}"},
        method="POST",
    )
    with urllib.request.urlopen(req, timeout=60) as resp:
        data = json.loads(resp.read().decode("utf-8"))
    raw = data["clip"]
    return json.loads(raw) if isinstance(raw, str) else raw


def encode_image_bytes(ml_url: str, model_name: str, image_bytes: bytes) -> list[float]:
    entries = json.dumps({"clip": {"visual": {"modelName": model_name}}})
    boundary = "----FrameleafRotationEvalImg"
    head = (
        f"--{boundary}\r\n"
        f'Content-Disposition: form-data; name="entries"\r\n\r\n'
        f"{entries}\r\n"
        f"--{boundary}\r\n"
        f'Content-Disposition: form-data; name="image"; filename="preview.jpg"\r\n'
        f"Content-Type: image/jpeg\r\n\r\n"
    ).encode("utf-8")
    tail = f"\r\n--{boundary}--\r\n".encode("utf-8")
    req = urllib.request.Request(
        f"{ml_url.rstrip('/')}/predict",
        data=head + image_bytes + tail,
        headers={"Content-Type": f"multipart/form-data; boundary={boundary}"},
        method="POST",
    )
    with urllib.request.urlopen(req, timeout=60) as resp:
        data = json.loads(resp.read().decode("utf-8"))
    raw = data["clip"]
    return json.loads(raw) if isinstance(raw, str) else raw


def evaluate_manifest(args: argparse.Namespace) -> dict[str, Any]:
    from PIL import Image  # type: ignore

    manifest_path = Path(args.manifest)
    items = json.loads(manifest_path.read_text(encoding="utf-8"))
    base_dir = manifest_path.parent

    upright = [l2_normalize(encode_text(args.ml_url, args.model, p)) for p in UPRIGHT_PROMPTS]
    rotated = [l2_normalize(encode_text(args.ml_url, args.model, p)) for p in ROTATED_PROMPTS]

    tp = fp = fn = tn = 0
    for item in items:
        img_path = base_dir / item["path"]
        expected = int(item["expected_degrees"])
        with Image.open(img_path) as im:
            im = im.convert("RGB")
            im.thumbnail((384, 384))
            embs: dict[int, list[float]] = {}
            for angle in ANGLES:
                # PIL rotate is counter-clockwise; negate for clockwise rotation
                rot = im.rotate(-angle, expand=True) if angle else im
                buf = io.BytesIO()
                rot.save(buf, format="JPEG", quality=85)
                embs[angle] = encode_image_bytes(args.ml_url, args.model, buf.getvalue())

        predicted, _margin = predict_angle(
            embs, upright, rotated, min_margin=args.min_margin, min_second_gap=args.min_second_gap
        )
        if predicted == 0:
            if expected == 0:
                tn += 1
            else:
                fn += 1
        else:
            if predicted == expected:
                tp += 1
            else:
                fp += 1

    precision = tp / (tp + fp) if (tp + fp) > 0 else 1.0
    recall = tp / (tp + fn) if (tp + fn) > 0 else 1.0
    return {
        "total": len(items),
        "tp": tp,
        "fp": fp,
        "fn": fn,
        "tn": tn,
        "precision": round(precision, 4),
        "recall": round(recall, 4),
        "min_margin": args.min_margin,
        "passed": precision >= args.min_precision,
    }


def main() -> int:
    parser = argparse.ArgumentParser(description="Evaluate FL-958 zero-shot CLIP rotation detection")
    parser.add_argument("--manifest", required=True, help="Path to JSON fixture manifest")
    parser.add_argument("--ml-url", default="http://localhost:3003", help="Frameleaf ML server URL")
    parser.add_argument("--model", default="ViT-B-32__openai", help="CLIP model name")
    parser.add_argument("--min-margin", type=float, default=0.045, help="Minimum score margin over 0 degrees")
    parser.add_argument("--min-second-gap", type=float, default=0.015, help="Minimum gap over runner-up angle")
    parser.add_argument("--min-precision", type=float, default=0.95, help="Required precision threshold")
    args = parser.parse_args()

    result = evaluate_manifest(args)
    print(json.dumps(result, indent=2))
    return 0 if result["passed"] else 1


if __name__ == "__main__":
    sys.exit(main())
