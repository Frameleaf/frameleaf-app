# Frameleaf Machine Learning

The Frameleaf ML service provides local inference for CLIP search embeddings, facial detection and recognition (including eye quality scoring), OCR, image enrichment (descriptions, tags, NSFW detection), semantic masking, Studio audio/video helpers, and desktop sidecar execution.

## Privacy

Telemetry is hard-disabled at package initialization across every entry point (`frameleaf_ml/__init__.py`). Deployment variables cannot re-enable Hugging Face, ONNX Runtime, or OpenVINO reporting. Model downloads remain online when enabled, and local runtimes load downloaded artifacts from disk. See the [telemetry policy](../docs/docs/features/fork-privacy-suite.md#telemetry-and-automatic-reporting) for details.

## Local Setup

Install [uv](https://docs.astral.sh/uv/getting-started/installation/) and synchronize the virtual environment for your target backend:

```sh
uv sync --extra cpu
```

For hardware acceleration, replace `--extra cpu` with `--extra cuda` (NVIDIA compute capability 5.2+), `--extra rocm` (AMD MIGraphX), or `--extra openvino` (Intel iGPU/NPU). Manage dependencies with `uv add <package>` / `uv remove <package>` and keep `pyproject.toml` and `uv.lock` synchronized via `uv lock`.

Common verification tasks (`mise.toml`):

```sh
uv run --extra cpu ruff check frameleaf_ml
uv run --extra cpu mypy frameleaf_ml
uv run --extra cpu pytest -q
```

## Native Desktop Sidecar

Start the foreground loopback sidecar with:

```sh
python -m frameleaf_ml.native_runtime \
  --cache-dir <private-cache> \
  --port <loopback-port> \
  --provider CPUExecutionProvider
```

Provide `FRAMELEAF_ML_AUTH_TOKEN` via environment (at least 48 random alphanumeric characters). Runtime downloads are disabled; stage models offline beforehand via `python -m frameleaf_ml.staging`.

Run hardware qualification in a fresh process:

```sh
python -m frameleaf_ml.native_qualification \
  --spec approved-fixture.json \
  --cache-dir private-cache \
  --output qualification.json
```

`QualificationSpec` in `frameleaf_ml/native_qualification.py` defines the strict JSON contract (approved artifact hashes, preprocessing identity, fixture hashes, expected output, provider, memory floor, and deadline). Exit code `0` confirms qualification after binding verification; exit `1` refuses qualification; exit `124` signals a deadline timeout. Native Python provider fallback is disabled, and offline face batching writes derived ONNX graphs into private runtime storage while keeping approved source weights untouched.

## Image Enrichment & Vision-Language Models

Frameleaf ML supports image descriptions/tags and NSFW classification across CUDA and OpenVINO profiles:

| Task | Default model | Runtime backend |
| --- | --- | --- |
| Image descriptions & tags | `Qwen/Qwen3.5-4B` | llama.cpp (`llama-server`, shipped in the x86-64 CUDA, OpenVINO and ROCm images, not in the processor image) with the GGUF weights and vision projector of `frameleaf/Qwen3.5-4B`, pinned by SHA-256 in `frameleaf_ml/models/image-description-llama-models.json`; on a GPU llama.cpp reaches, else the processor |
| Image descriptions, first step down | `Qwen/Qwen2.5-VL-3B-Instruct` | OpenVINO GenAI (`llmware/qwen2.5-vl-3b-ov`) on Intel iGPU; Transformers/PyTorch on CUDA. The server asks for it when the worker cannot run Qwen3.5-4B and a fallback model is set; Qwen2.5-VL-7B, Phi-3/3.5-vision and Florence-2 stay selectable |
| Image description fallback | `microsoft/Florence-2-base-ft` | Transformers/PyTorch (CPU or CUDA) |
| NSFW detection | `onnx-community/nsfw_image_detection-ONNX` | ONNX Runtime (CUDA, OpenVINO, or CPU) |

### Florence Manifest Verification

Built-in presets (`microsoft/Florence-2-base`, `-base-ft`, `-large`, `-large-ft`) load native `florence-community` checkpoints pinned by revision and SHA-256 in [florence-models.json](frameleaf_ml/models/florence-models.json). Loading uses local safetensors with `trust_remote_code=False`; no repository Python is fetched or executed.

- `MACHINE_LEARNING_MODEL_SOURCE_URL` takes precedence over `HF_ENDPOINT` when overriding the default public Hub source; a failed source never falls back to another host.
- Description caches are isolated by SHA-256 of the resolved repository name under `<cache>/image-description-tagging/repositories/<hash>/<acceleration>/<revision>`.
- Custom Florence repositories require explicit administrator approval in `MACHINE_LEARNING_IMAGE_DESCRIPTION__TRUSTED_CUSTOM_MODELS` (empty by default).

## Load Testing

Measure deployed endpoint throughput and latency with [Locust](https://locust.io/) and `locustfile.py`:

```sh
locust --web-host 127.0.0.1
```

Open `http://localhost:8089` to adjust concurrency (`users`), models, and score thresholds. Because each user exercises one endpoint at a time, set `users = desired_per_endpoint_concurrency * active_endpoints`.

## Aesthetic Head Qualification

Evaluate candidate aesthetic scoring heads with:

```sh
python scripts/qualify-aesthetic-head.py HEAD.json FIXTURE.json
```

Use at least 500 held-out photos with human ratings and Library v1 scores. The script reports Spearman correlation gain and content hashes, failing if improvement is below `0.15`.

### Shipped Aesthetic Heads

| Model | Producer key | Head SHA-256 | Spearman v1 -> v2 (1,500 held out) |
| --- | --- | --- | --- |
| `ViT-B-16-SigLIP-384__webli` | `clip:723da31128e971640a42abb5301ca19adfe7a01248d90029e12e5325f492699d` | `34b3d58bd766eec3359a088e07d1fca85e2a4838575bb8d3589b7b5b8afed495` | 0.159 -> 0.700 (+0.541) |
| `ViT-B-32__openai` | `clip:c4410149fb53f66b0eb32c730448d479117f74227628fe1ca0b98737f21c74e7` | `1d00114c25e6c8146eeb2352ab84091ec66ebb374a671ce1994ff63f29847d24` | 0.159 -> 0.665 (+0.506) |

Training and held-out splits derive from AVA (Murray et al., CVPR 2012; `trojblue/AVA-aesthetics-10pct-min50-10bins`, 10,219 train / 1,500 test disjoint images).

## Facial Recognition & Eye Scoring

### Supported Packs

- `antelopev2`
- `buffalo_l`
- `buffalo_m`
- `buffalo_s`
- `buffalo_l-landmarks` (`2d106det.onnx` for 106-point eye quality scoring)

### Eye Quality Scores

Setting `eyeScores: true` in facial recognition options (or calling `POST /face-eye-scores` with an image and JSON box list of up to 256 `[x1, y1, x2, y2]` boxes) computes:

- `eyesOpen` in `[0, 1]`: logistic score over the narrower eye's aspect ratio (`null` on profile faces or heavy sunglasses).
- `eyeSharpness` in `[0, 1]`: `1 - exp(-variance / 200)` from the Laplacian variance of 48 px normalized eye crops (`null` with sunglasses).

If `frameleaf/buffalo_l-landmarks` cannot be fetched, facial recognition still succeeds without eye score fields.

### Third-Party Acknowledgements & Licensing

Facial recognition models and geometry originate from [InsightFace](https://github.com/deepinsight/insightface/tree/master/model_zoo). Please review the licensing terms in the [InsightFace repository](https://github.com/deepinsight/insightface) and [THIRD-PARTY-NOTICES.md](../licenses/THIRD-PARTY-NOTICES.md) regarding non-commercial and redistribution restrictions for pretrained InsightFace weights.
