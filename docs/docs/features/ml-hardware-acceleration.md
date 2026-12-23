---
title: Hardware-Accelerated Machine Learning
---

# GPU-Accelerated Machine Learning

import ComposeBuilder from '/docs/partials/_compose-builder.mdx';

Running machine-learning inference on a GPU speeds up Smart Search, facial recognition, and image enrichment while keeping host CPU usage low. Hardware acceleration remains experimental and behavior varies across GPU drivers and models.

:::info[No re-processing required]
Turning on GPU acceleration takes effect for all future machine-learning jobs without needing to re-run completed jobs.
:::

## Supported GPU backends

- **CUDA** — NVIDIA GPUs with [compute capability](https://developer.nvidia.com/cuda-gpus) `5.2` or newer
- **ROCm** — supported AMD GPUs
- **OpenVINO** — Intel GPUs including Iris Xe and Arc

## Platform constraints

- Examples on this page target Docker Compose; other runtimes need equivalent GPU pass-through settings.
- Supported hosts are Linux and Windows via WSL2.
- The CUDA container image supports `arm64` hosts equipped with an NVIDIA GPU (such as NVIDIA Grace); NVIDIA Jetson devices are not yet supported and run on CPU.
- Backend compatibility varies per model, with CUDA offering the broadest reliability.

## Image enrichment backend support

Image enrichment splits across two independent inference pipelines:

| Enrichment task             | CUDA image                                                  | OpenVINO image                      |
| --------------------------- | ----------------------------------------------------------- | ----------------------------------- |
| NSFW detection              | ONNX Runtime via `onnx-community/nsfw_image_detection-ONNX` | ONNX Runtime with OpenVINO provider |
| Image descriptions and tags | PyTorch / Transformers inside the CUDA container            | OpenVINO GenAI                      |

Standard ONNX workloads continue to use NVIDIA acceleration in the CUDA image—OpenVINO support never disables CUDA, and the service prefers `CUDAExecutionProvider` whenever the CUDA runtime is present.

The default captioning model is `Qwen/Qwen3.5-4B`, which runs through llama.cpp on a GPU the container reaches or on the processor, in either profile. A container that cannot run it uses `Qwen/Qwen2.5-VL-3B-Instruct`, as long as a **Backup model** is set. On the Intel iGPU profile, Frameleaf automatically maps that setting to the OpenVINO build `llmware/qwen2.5-vl-3b-ov`. On NVIDIA CUDA, the server loads the selected model directly through Transformers/PyTorch via `AutoModelForVision2Seq`, automatically choosing the appropriate conditional-generation architecture from `config.json` across Qwen2.5-VL (3B/7B/32B/72B) and Qwen3-VL (such as 30B-A3B MoE).

See [Image Enrichment → Hardware and model notes](/features/image-enrichment#hardware-and-model-notes) for the full curated model list and VRAM guidance, and [Fallback model behavior](/features/image-enrichment#fallback-model-behavior) for how the default `microsoft/Florence-2-base-ft` fallback operates.

### Model licensing

Certain bundled or selectable models carry non-commercial licence clauses. Following legal review (2026-10-17), they are permitted for personal use on your own server, a home-network worker, or a dedicated Frameleaf Cloud container rented for you. Review each licence before deploying a model outside personal installations.

| Model                                                      | Licence                                         |
| ---------------------------------------------------------- | ----------------------------------------------- |
| `Qwen/Qwen2.5-VL-3B-Instruct` (`llmware/qwen2.5-vl-3b-ov`) | Qwen Research License Agreement (Alibaba Cloud) |
| `nllb-clip` search models (base and large variants)        | CC-BY-NC-4.0                                    |
| MusicGen-small (`Xenova/musicgen-small`)                   | CC-BY-NC-4.0                                    |

### Selecting models per workload

Open **Settings → Computers & background work → Where work runs** (**Where each job runs**) to tune model size for each workload along a single slider from lighter to heavier models:

- **White stops** run on the server CPU; **green stops** fit the detected GPU from the latest graphics card check. Before a check has run, all stops appear white. Any model exceeding available VRAM or requiring CUDA on a non-CUDA GPU is crossed out with an explanation.

Picking a white or green stop updates the caption model setting as usual; on first job execution, the ML container downloads uncached weights (which may take several minutes). The **Backup model** and custom Hugging Face model IDs remain under **Settings → Search & intelligence → Descriptions & tags → Advanced: caption model and hardware**. Restoration workers supply their own models—for instance, Smooth motion runs RIFE on a local or LAN restoration worker with a qualified RIFE model (see `machine-learning/video-restoration/README.md`).

## Graphics card check and benchmarks

Because the server container (video transcoding and Studio exports) and the machine-learning container (AI analysis) access GPUs independently, **Settings → Computers & background work → Graphics card check** probes each container separately and reports three explicit facts:

- **GPU on the host** — whether PCI inspection inside the container detects a host GPU (WSL2 and Docker Desktop hide host PCI devices, so this shows **Not reported** unless exposed).
- **Visible to the container** — whether an NVIDIA device, `/dev/dri` render node, `/dev/kfd`, or `/dev/dxg` is passed into the container.
- **Used by the runtime** — whether the test transcode executed on the hardware video engine or whether CUDA, ROCm, or OpenVINO actively runs inference on the GPU.

Enrolled Studio render workers and restoration workers appear below the two core containers using only their self-reported diagnostics (**Not reported** whenever unmeasured, never guessed).

Whenever the probe identifies a configuration issue, it prints both the cause and—where Docker Compose can resolve it—a copy-ready snippet populated with detected host values (render group GID, PCI path, etc.). Detected issues include missing NVIDIA Container Toolkit, outdated drivers, missing `video` capability for NVENC, missing `/dev/dri`, render-node group mismatches, integrated GPU selected over a discrete GPU, RX 6000/7600 cards needing `HSA_OVERRIDE_GFX_VERSION`, WSL2/Unraid specifics, CPU-only images on GPU hosts, and Docker Desktop on macOS. Turing GPUs (compute capability `7.5`, e.g., GTX 16 series) include an informational note that bf16 and FlashAttention are unavailable and affected models run slower.

Selecting **Run a short benchmark** measures search embeddings and a test transcode, updating throughput estimates for the model sliders:

- **Descriptions and tags** — captions generated test images with your configured description model on the local ML container.
- **Restoration** — reports the speed recorded during worker qualification on its current GPU.
- **Upscale**, transcription workers, and Smooth motion (RIFE) workers report no local benchmark speed; the UI states that explicitly rather than guessing.

## Backend prerequisites

### CUDA (NVIDIA)

- GPU compute capability `5.2` or higher.
- Official NVIDIA driver version `545` or newer (CUDA 12.3 support).
- On Linux (excluding WSL2), install the [NVIDIA Container Toolkit](https://docs.nvidia.com/datacenter/cloud-native/container-toolkit/latest/install-guide.html).

### ROCm (AMD)

- Install the Linux [AMDGPU driver module](https://rocm.docs.amd.com/projects/install-on-linux/en/latest/how-to/docker.html); on Secure Boot systems, enroll the DKMS signing key in UEFI ([Debian SecureBoot guide](https://wiki.debian.org/SecureBoot)).
- If your GPU is not officially listed by ROCm, test `HSA_OVERRIDE_GFX_VERSION=<supported-arch>` (for example `10.3.0`), and try `HSA_USE_SVM=0` if instability persists.
- Reserve at least 35 GiB of free disk space for the initial ROCm image pull (subsequent updates reuse cached layers and download far less).
- After inference finishes, GPU idle power may remain elevated until models unload after 5 minutes of inactivity (tunable via [`MACHINE_LEARNING_MODEL_TTL`](/install/environment-variables)).
- MIGraphX compiles models on first run, so initial inferences take noticeably longer than steady-state runs.

### OpenVINO (Intel)

- Discrete Arc GPUs tend to be more stable than older integrated GPUs, especially on memory-constrained hosts.
- Run a recent Linux kernel supporting your Intel GPU.
- Plan for higher host RAM usage compared to CPU-only inference.

### OpenVINO on WSL2

Check that the ML container sees `/dev/dri` from your Compose folder:

```bash
docker compose exec -T frameleaf-machine-learning ls -la /dev/dri
```

If `/dev/dri` is inaccessible, run `getent group video` and `getent group render` on the WSL host and add their numeric GIDs to `hwaccel.ml.yml`:

```yaml
openvino-wsl:
  devices:
    - /dev/dri:/dev/dri
    - /dev/dxg:/dev/dxg
  volumes:
    - /dev/bus/usb:/dev/bus/usb
    - /usr/lib/wsl:/usr/lib/wsl
  group_add:
    - 44 # Replace with your host video GID
    - 992 # Replace with your host render GID
```

## Enabling GPU inference

<ComposeBuilder />

1. Download the release-matched [`hwaccel.ml.yml`](https://github.com/Frameleaf/frameleaf-app/releases/latest/download/hwaccel.ml.yml) into the same folder as your `docker-compose.yml`.
2. Append `-cuda`, `-rocm`, or `-openvino` to the `frameleaf-machine-learning` image tag (for example, `ghcr.io/frameleaf/frameleaf-machine-learning:${FRAMELEAF_VERSION:-latest}-cuda`).
3. Under `frameleaf-machine-learning` in `docker-compose.yml`, uncomment `extends` and replace `cpu` with the matching backend service.
4. Redeploy with `docker compose up -d frameleaf-machine-learning`.

### Verifying active GPU usage

Monitor live GPU load during Smart Search or Face Detection using `nvtop` (NVIDIA/Intel), `intel_gpu_top` (Intel), or `radeontop` (AMD). You can also inspect `frameleaf-machine-learning` logs when a job or text search runs—look for `Available ORT providers` listing your expected provider (such as `CUDAExecutionProvider`).

### Inlining into a single Compose file

On platforms that only accept a single Compose YAML (such as Unraid or Portainer), inline the target backend from [`hwaccel.ml.yml`](https://github.com/Frameleaf/frameleaf-app/releases/latest/download/hwaccel.ml.yml) directly inside `frameleaf-machine-learning`.

For CUDA, the reservation block is:

```yaml
deploy:
  resources:
    reservations:
      devices:
        - driver: nvidia
          count: 1
          capabilities:
            - gpu
```

Combined into the service definition without `extends`:

```yaml
frameleaf-machine-learning:
  container_name: frameleaf_machine_learning
  image: ghcr.io/frameleaf/frameleaf-machine-learning:${FRAMELEAF_VERSION:-latest}-cuda
  deploy:
    resources:
      reservations:
        devices:
          - driver: nvidia
            count: 1
            capabilities:
              - gpu
  volumes:
    - model-cache:/cache
  # Keep server credentials separate from the inference container.
  env_file:
    - path: .env.ml
      required: false
  restart: always
```

Redeploy `frameleaf-machine-learning` after saving.

### Distributing work across multiple GPUs

To use multiple NVIDIA or Intel GPUs (or pin inference to a specific GPU), pass comma-separated device indices in `MACHINE_LEARNING_DEVICE_IDS` and match `MACHINE_LEARNING_WORKERS` to the device count. Inspect device IDs with `nvidia-smi -L` or `glxinfo -B`:

```env
MACHINE_LEARNING_DEVICE_IDS=0,1
MACHINE_LEARNING_WORKERS=2
```

Each worker binds to one device index and serves incoming requests concurrently. Setting `MACHINE_LEARNING_DEVICE_IDS=1` alone forces inference onto device `1` instead of device `0`.

Raise job concurrency in Frameleaf settings so multiple GPUs stay busy. Every assigned GPU must have enough VRAM to host the active models independently—a single model cannot be sharded across GPUs, nor pinned per model to a specific card.

## Tuning tips

- If a specific model throws runtime errors on your GPU, switch models to verify whether the issue is model-specific.
- Raising job concurrency improves GPU utilization at the cost of higher VRAM consumption.
- Larger models gain the most speed from GPU acceleration when VRAM allows.
