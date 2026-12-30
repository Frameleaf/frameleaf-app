"""Export Depth Anything V2 Small (Apache-2.0) to fp16 ONNX for the Frameleaf model mirror.

Usage:
    uv run python scripts/export-depth-anything-v2-small.py --output ./depth-anything-v2-small/visual/model.onnx
"""

from __future__ import annotations

import argparse
import hashlib
from pathlib import Path


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "--model-id",
        default="depth-anything/Depth-Anything-V2-Small-hf",
        help="Upstream Hugging Face model id (Apache-2.0)",
    )
    parser.add_argument("--size", type=int, default=518, help="Square input resolution (multiple of 14)")
    parser.add_argument("--opset", type=int, default=18, help="ONNX opset version")
    parser.add_argument("--output", type=Path, required=True, help="Output path for visual/model.onnx")
    args = parser.parse_args()

    import onnx
    import torch
    from onnxconverter_common import float16
    from transformers import AutoModelForDepthEstimation

    model = AutoModelForDepthEstimation.from_pretrained(args.model_id).eval()
    dummy = torch.randn(1, 3, args.size, args.size, dtype=torch.float32)

    args.output.parent.mkdir(parents=True, exist_ok=True)
    fp32_path = args.output.with_suffix(".fp32.onnx")
    torch.onnx.export(
        model,
        (dummy,),
        str(fp32_path),
        input_names=["image"],
        output_names=["depth"],
        opset_version=args.opset,
        do_constant_folding=True,
    )

    fp32_model = onnx.load(str(fp32_path))
    fp16_model = float16.convert_float_to_float16(fp32_model, keep_io_types=False)
    onnx.save(fp16_model, str(args.output))
    fp32_path.unlink(missing_ok=True)

    digest = hashlib.sha256(args.output.read_bytes()).hexdigest()
    print(f"Exported {args.output} ({args.output.stat().st_size} bytes) sha256={digest}")


if __name__ == "__main__":
    main()
