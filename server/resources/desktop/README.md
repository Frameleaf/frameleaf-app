# Native model catalogue

This release-owned catalogue pins Frameleaf's default `ViT-B-16-SigLIP-384__webli` model for image encoding and text requests with empty options or `language: en`. All three profiles produce 768-dimensional embeddings. Other models, configurations, providers or runtime source revisions remain unsupported until separately approved; selection never replaces a configured model.

The catalogue includes complete staged artifact hashes/sizes, the immutable model snapshot revision, preprocessing identity, project-generated text/PNG fixtures, CPU reference outputs and conservative memory floors. Text profiles share the larger measured text floor (1.75 GiB); the visual floor is 1 GiB. These are initial admission floors, not maximum memory guarantees or performance claims. Raw hardware receipts remain outside source control.

References were generated and passed through the production native qualifier using the signed private CPU runtime at source `fc1a63223ccfe43f5f9d8dd4e27c9d977f5c9176`. Each client must complete fresh qualification for its runtime, provider and device. Current reference evidence is macOS CPU; installed Windows/Linux and GPU acceptance remain required.

The desktop compiles an identical copy at `runtime/model-catalogue.json`. TypeScript and Rust tests assert identical canonical challenge digests: a fresh NAS UUID changes only the fixture filename and raw-spec binding. Catalogue parsing and challenge construction do not issue worker grants or change routes. Durable challenge state, authorization/revocation checks, result admission and the automatic worker loop remain separate required integrations.

To requalify a profile, decode its `fixtureBase64` into `spec.fixtureFile`, write `spec` as UTF-8 JSON, and run the existing `immich_ml.native_qualification` entrypoint with that spec and a cache matching every approved artifact. Retain successful reports privately before changing reference outputs, memory floors, snapshot revisions or runtime bindings.

## Epoch 13: every selectable model a desktop runtime can run

Epoch 13 appends profiles for the other models the server's settings offer and the native qualifier supports: `ViT-B-32__openai` and `ViT-SO400M-16-SigLIP2-384__webli` (smart search, each with its image and both text profiles and its own space in `model-spaces.json` epoch 7), `antelopev2`, `buffalo_s` and `buffalo_m` (faces) and `PP-OCRv5_server` (text recognition). Each is qualified on CPU for the factory desktop runtime `25b22c16` and for `f2c451a6`, with CoreML, CUDA and OpenVINO twins of the `f2c451a6` profiles. The fixtures and request options are those of the existing profile of the same workload. Memory floors are the larger of that workload's existing floor and the measured peak resident memory plus 25%, rounded up to a quarter GiB (SigLIP2 SO400M: 4.25 GiB image, 2.75 GiB text). `desktopImageModelKeys` names the released `f2c451a6` face and OCR key of each model; the earlier runtimes still serve only smart search.

The `ViT-B-32__openai` image profile and the `antelopev2` profile have the model keys of their Cloud pins below, so they replace those pins without changing stored producer keys. `ViT-SO400M-16-SigLIP2-384__webli` is pinned at its upstream snapshot `immich-app/ViT-SO400M-16-SigLIP2-384__webli@19baa26af70bd3639ca0ca17d1560cb8056dd983`. The model mirror must serve that revision before a desktop can download it. Not qualified: the PP-OCRv5 language variants (their mirror repositories hold only the recognizer, while a desktop stages every file of a profile from one repository), PP-OCRv6 (no released runtime has its code), and photo descriptions and safety (the native qualifier covers search, faces and text only).

## Epoch 14: a runtime that verifies the model bytes it loads

Epoch 14 appends a twin of every `f2c451a6` profile (15 models on CPU, CoreML, CUDA and OpenVINO; 60 profiles) for runtime source `c2203495` (`c2203495fa2400e369604347557473d81f0b9b6b`, branch `aj/fl-1509-runtime-source`: `f2c451a6` plus three commits). Nothing before them changes. That source changes no file of the preprocessing identity, so every twin has the model key, files, fixture and reference output of its original and the stored producer keys stay the same.

What the source changes, in `sessions/ort.py`, `native_device.py`, `native_ort.py`, `native_hardware.py` and `native_qualification.py`:

- Under a device observer (CoreML) the model is read once, hashed, and the ONNX Runtime session is created from those bytes, so the digest in the device evidence is the digest of what ran and nothing is hashed around a run. External weights of an in-memory model would be resolved against the working directory (onnxruntime 1.31.0), so such a model, and one given custom session options, is loaded from its file and hashed around every run as before. The face recognizer's batch-axis copy stands for its approved model only after the two models are compared (same nodes and weights; only declared input and output shapes may differ).
- OpenVINO can qualify. It was always reported `native_device_execution_evidence_required` because only CUDA could qualify without a device collector. The runtime now states `openvinoDevices` among its facts where it has that provider, and a report needs one of OpenVINO's graphics devices (`GPU…`) there; on the processor or an NPU it stays incompatible. The server requires the same and accepts `onnxruntime-openvino` as the package that provides `ort`.
- CUDA and, on Windows, OpenVINO libraries are loaded from the wheels a desktop runtime carries (`onnxruntime.preload_dlls`, `add_openvino_libs_to_path`), since a desktop has no system installation of them.

Only the CoreML twins have been qualified on hardware (Apple Silicon). The CUDA and OpenVINO twins are unverified on NVIDIA and Intel hardware. Desktop builds no Windows OpenVINO runtime: `onnxruntime-openvino` 1.24.1 on Windows needs the OpenVINO 2025.4 libraries it was built with, the lock has only `openvino` 2026.4.1, and with those its provider library does not load (Windows error 127, seen in Desktop CI). The server's request-time checks (`binding.check`: staged files, preprocessing, runtime facts) still run before and after every prediction on every provider.

## Epoch 15: the runtime source that works on every provider

Epoch 15 re-points the 60 epoch 14 twins from runtime source `c2203495` to `a70fd7dc` (`a70fd7dcee16526cb913308e9ea9596489b24ff6`, the head of `aj/fl-1509-runtime-source`: `c2203495` plus three commits). No pack was ever built or signed from `c2203495`, so its profiles are not kept beside the new ones; everything before them is unchanged, and so are the model keys, fixtures and reference outputs (no file of the preprocessing identity changes).

What the three commits fix:

- Faces on CoreML. After CoreML shape specialization the face recognizer's batch-axis copy was not proven against its approved model again, so the session named the copy's digest and the device collector refused every run (fail closed, processor used). The proof is repeated.
- CUDA on Windows. `onnxruntime_providers_cuda.dll` of onnxruntime-gpu 1.29.0 imports `cudaKernelSetAttributeForDevice`, `cudaLibraryGetKernel`, `cudaLibraryLoadData` and `cudaLibraryUnload` from `cudart64_12.dll`, which `nvidia-cuda-runtime-cu12` 12.6.77 (the version the torch build pins) does not export: Windows error 127 at load. The same functions are missing on Linux, where the failure would only show when they are first called.
- OpenVINO on Windows. `onnxruntime_providers_openvino.dll` of onnxruntime-openvino 1.24.1 is built for OpenVINO 2025.4.1 and imports 40 functions that `openvino.dll` 2026.4.1 does not export.

- CUDA precision and silent failures. A native CUDA session now turns TF32 off (onnxruntime turns it on by default; on cards that have it, convolutions and matrix products keep 10 bits of mantissa, and native fixtures are compared with a float32 reference). A qualification that fails writes the cause to stderr and a `detail` into its refused report instead of leaving only a code. On an RTX 4090 the previous source qualified smart search on CUDA and failed faces and text recognition without saying why; whether TF32 was the cause is not yet confirmed on hardware.

`pyproject.toml` gains two extras for desktop runtime packs, `desktop-cuda` and `desktop-openvino`, which lock what each provider library was built against (CUDA runtime 12.9.79; on Windows `openvino` 2025.4.1, whose metadata is restated without its numpy cap because only its native libraries are used). No existing pin moves. `runtime-profiles.json` names those extras for `cuda-ort` and `openvino-ort`.

Checked from the import and export tables of the locked Windows files: with these versions every import of both provider libraries is satisfied. Not run on NVIDIA or Intel hardware.

## Epoch 16: a failed Windows qualification says why

Epoch 16 re-points the same 60 twins from runtime source `a70fd7dc` to `b3905b4a` (`b3905b4aebd22e48a1a3843c2831efcef543336e`, branch `aj/fl-1581-windows-qualification-profiles-source`: `a70fd7dc` plus one commit). No released desktop carries a pack built from `a70fd7dc`. Model keys, fixtures and reference outputs are unchanged (no file of the preprocessing identity changes).

What the commit fixes: ONNX Runtime opens a session's profile when it creates the session. Without a card the CUDA provider fails, ONNX Runtime retries on the processor, and the native policy refuses that session (`native_provider_not_loaded`) without closing it; the refusal kept the profile open while qualification removed its folder. Windows cannot delete an open file, so every such qualification reported `PermissionError` (WinError 32) instead of its reason. A refused session is now closed before the refusal is raised, every tracked profile is closed before the folder is removed (also after a failure), a sharing violation is waited out briefly, and a removal failure never replaces the error of a failed qualification. A qualification that passes was not affected: each profile is closed by `end_profiling()` before the folder goes, which is why processor qualification already passed on Windows.

## Epoch 17: the server's own AI build as a smart-search revision

Epoch 17 appends nine processor profiles for runtime source `95593fc6` (`95593fc6887c74a705c85b0ab8c9685c79afb0e4`, the last commit on `main` that changed `machine-learning/`): the image encoder and both text encoders of `ViT-B-16-SigLIP-384__webli`, `ViT-B-32__openai` and `ViT-SO400M-16-SigLIP2-384__webli`. `model-spaces.json` epoch 8 gives each model's three a space. Nothing before them changes.

Why: the preprocessing identity covers `models/**/*.py`, `main.py`, `schemas.py`, `config.py` and `producer_binding.py`, and three changes since `b3905b4a` touched those files (FL-984, FL-1001, FL-843). The machine-learning service only produces under an identity whose hash is its own, so the server's own AI was no revision the catalogue named. Once a desktop is granted smart search the server asks its own AI under a catalogue identity (any revision's key of the same encoder: they name one embedding space), and it refused them all. Each new profile is a twin of the newest processor profile of the same request: the same model files, fixture and reference output, under the new identity `3ab4312c80dd…`, so with a model key of its own.

How: `machine-learning/scripts/recut_desktop_catalogue.py`. For each profile it stages the model from the model mirror and runs `frameleaf_ml.native_qualification` from the source tree; a twin is appended only when the reference output is reproduced (`ready-cpu`). All nine passed on macOS arm64, onnxruntime 1.31.0. `server/scripts/check-ml-catalogue-identity.mjs` fails when a search request of some model has no profile for the tree's build; the server's CI runs it.

What this is not: no desktop runtime has been built or factory-signed from `95593fc6`, and the qualifier ran from the source tree, not from a signed pack. No desktop can qualify under these profiles until such a runtime exists; they are there for the server's own AI. Faces and text recognition are not included: the server does not ask its own AI for them under a catalogue identity, and `desktopImageModelKeys` still names the `f2c451a6` keys.

## Cloud pins (`model-pins.json`)

A model Frameleaf Cloud may run for smart search or faces must be exactly the model this server would run (FL-455): the server compares the Cloud catalogue entry and every result with its release pin. A qualified profile above is that pin. A model the mirror serves but no signed runtime has qualified yet is pinned in `model-pins.json` instead: the same model name, snapshot revision, every model file with its size and SHA-256 (hashed from the bytes `models.frameleaf.cloud` serves), request entries, the current runtime's preprocessing identity and the producer model key, with no fixture or reference output. Epoch 1 pins `ViT-B-32__openai` (image encoder, 512 dimensions; the text tower is listed for the server) and `antelopev2` (512 dimensions). A pin only lets the Cloud identity guard match and ingest; it never issues a desktop challenge, and a catalogue profile for the same model comes first. To promote a pin, qualify the model as described above with the same preprocessing identity and append the profile; the model key, and so the stored producer keys, stay the same.

## GPU runtime profiles

`runtime-profiles.json` approves `cuda-ort` (`CUDAExecutionProvider`, the `cuda` extra, Windows and Linux x86_64) and `openvino-ort` (`OpenVINOExecutionProvider`, the `openvino` extra, Windows and Linux x86_64) next to `cpu-ort` and `coreml-ort`. Epoch 12 of the catalogue adds a CUDA and an OpenVINO twin of each current CPU profile (runtime `f2c451a6`), the way the CoreML twins were added: the same model, fixture and CPU reference output under the other provider, so a signed GPU runtime can be challenged and its report validated. An OpenVINO report is validated like a CUDA one (no device collector; mixed when nodes stay on the processor); CoreML keeps its signed-collector proof. A GPU qualification still requires a signed runtime built for that provider; none is claimed here.

The NAS release trust and runtime profile files match the desktop's public
release authority. Runtime attestation verifies the existing Ed25519 signature
over the exact decompressed manifest, then checks epoch, approved OS/architecture,
complete bounded inventory shape and exact catalogue source/provider identity.
The transport accepts at most 2 MiB of canonical gzip bytes and decompresses at
most 8 MiB. It carries no user files or release private keys.

A valid signature establishes factory release identity. It does not prove that
a computer executed that runtime, validate its qualification report, authorize
a model grant, or resolve legacy embedding-index compatibility. Session-bound
challenge/admission must perform those additional checks before issuing work.

Desktop qualification challenges are persisted with a NAS-generated nonce,
credential generation, exact approved profile/specification, factory runtime
identity and expiry. Issuance retries must keep the same profile/runtime binding.
Each device retains at most 16 current challenges, for at most ten minutes and
never beyond the worker credential's expiry. Rotation, revocation and photo
logout fence pending evidence.

Validated receipts bind provider execution, stable runtime facts, fixture/model/
preprocessing identity and inference deadline. The fingerprint encoder matches
Python's sorted ASCII-escaped JSON, including UTF-16 surrogates. Only the report
digest and runtime fingerprint are retained; database errors redact challenge
parameters. Recording a receipt does not grant model scope. Selected NAS model/
index authority, admission endpoints and automatic worker orchestration remain
required before inference can be enabled.

Signed qualification HTTP operations use the existing worker credential and
installation proof, over the exact UTF-8 payload string:

- POST `/desktop/worker/challenges`, operation `challenge`: request ID, compiled
  model key/provider/source and factory manifest envelope. The NAS verifies the
  signature and chooses a release-owned profile matching its current enabled
  model. It returns the nonce, exact spec/fixture, manifest binding and expiry.
- GET `/desktop/worker/challenges/:id`, operation `challenge:<id>`: recover the
  current credential's unexpired challenge and any recorded report digest.
- POST `/desktop/worker/challenges/:id/report`, operation
  `qualification:<id>`: validate and record the exact qualification report.
  An accepted acknowledgment means evidence was recorded; inference scope
  still requires separate admission and expiring model grants.

API arrival and edge forwarding preserve only the explicitly permitted desktop
proof header; the worker authentication layer validates it. Client-supplied
arrival claims continue to be stripped or rejected.

Worker sign-in replaces the session ID under the device lock and deletes prior qualification challenges. Ordinary token renewal preserves that session ID and existing leases. Reapproving the same model after a new sign-in cannot revive an earlier attempt or staged result; orphaned running attempts remain bounded by their existing lease deadline.

Validated challenge reports now persist a separate accepted-runtime qualification with a one-hour absolute lifetime. Token renewal neither replaces nor extends it. Fresh sign-in removes it; a new qualification for the same model replaces its UUID. Broker claims require current model scope plus live qualification matching the exact model/configuration/input kind. Every attempt and staged-result adoption stays bound to that UUID and cannot be revived by replacement evidence. Qualification storage alone still does not issue model scope or enable worker readiness; NAS model/index and routing admission remain separate.

`GET /api/desktop/worker/qualifications/:id` uses signed operation `accepted-qualification:<id>`. It returns only accepted identity/configuration/report digests and absolute times after rechecking current worker, selected profile and release epoch. It does not grant processing scope. Claims carry the exact `qualificationId` and `qualificationExpiresAt`; the native runtime binds these to its sealed local qualification before starting inference or fetching input.

The NAS ML service exposes `POST /predict-bound` for producer evidence. The server's `encodeBoundClip` sends the release-owned profile's exact entries, artifact digests and preprocessing identity to its explicitly selected endpoint, with existing authentication and authority rechecks. It accepts only the matching producer key and finite vectors with the expected dimensions. A bound refusal cannot fall back to `/predict`, another model or another destination. Existing `/predict` calls retain their behavior.

Bound prediction verifies current artifacts and preprocessing before and after inference, loads without downloading or clearing the model cache, and writes accelerator-derived files only into an owned temporary directory. Failed inference detaches retained exception frames before removing derived files. The initial contract permits one CLIP text/image model, at most 16 MiB input, 16 Mi pixels, and a 4 MiB result. Sessions currently reload per request; practical NAS performance and a protected immutable-session cache still need qualification.

Changing the producer implementation changes preprocessing identity. The existing signed CPU runtime and catalogue remain pinned to their independently qualified fc1a632 bytes; this endpoint does not qualify a replacement runtime or authorize model scope. A freshly signed runtime/catalogue, producer-pair/index admission, explicit pool/LAN authority and automatic orchestration remain required. Never relabel existing unknown vectors or reindex on sign-in.

## Epoch 46: the server's own AI after optional TranslateGemma 4B caption translation (FL-2377)

Epoch 46 appends 19 processor profiles for runtime source `da0399e4` (`da0399e4b682b3bae6f29f01114abaa9c039ba63`): a twin of every smart-search request, as in epoch 44. `model-spaces.json` epoch 32 gives each of the eight models' twins a space. Nothing before them changes.

Why: FL-2377 changed `main.py`, `models/assistant_planner.py` and `models/translate.py` to support optional TranslateGemma 4B caption translation on GPU workers via `llama-server`, so the preprocessing identity became `079825a8…`. None changes a search model's input or output.

How: `machine-learning/scripts/recut_desktop_catalogue.py`. The nine reproduced their reference output (`ready-cpu`, macOS arm64, onnxruntime 1.31.0); the ten protocol 3 profiles are cloned. No desktop runtime has been built or factory-signed from `da0399e4`.

## Epoch 45: desktop runtime refresh (`efe40ba972`) and ObjectClear `object-removal` (FD-128)

Epoch 45 appends 339 profiles for runtime source `efe40ba972` (`efe40ba9722bc39d1bb79ebc7764197e60c8e5cf`), preserving profiles 0..1056 unchanged:

- 337 full-matrix profiles (CPU, CoreML, CUDA, OpenVINO, DirectML, TensorRT-RTX, ROCm/MIGraphX, Metal, Vulkan, ProGpuCuda, ProGpuMps) recut from Epoch 32 under `efe40ba972`'s preprocessing identities (ONNX `2e8b604b…`, identical to Epoch 44 so every smart-search profile reuses its existing space in `model-spaces.json` epoch 31; Qwen GGUF `f1c7526c…`).
- 2 new `object-removal` (`objectclear`) profiles on `ProGpuCuda` (8 GiB floor) and `ProGpuMps` (16 GiB floor) pinned to `frameleaf/objectclear@759aeb0888c2700d725add70e7e2640f91d299b6` (all 23 repository files verified by SHA-256 and byte size against Hugging Face, including the six fp16 safetensors pinned in `machine-learning/frameleaf_ml/models/object_clear.py`, plus `refs/main`).

Earlier desktop runtimes (`64eae8b8b2` and prior) keep their 24 workloads and never see `object-removal`. Note: `ViT-B-16-SigLIP2__webli` (the new FL-2376 default for new servers) is not yet published on `huggingface.co/frameleaf`, so it has no Desktop catalogue profiles here until mirror publication and qualification complete.

## Epoch 44: the server's own AI after a waiting Remove lets go of its model (FL-2456)

Epoch 44 appends 19 processor profiles for runtime source `4e54a324` (`4e54a3244556ca5036e40a6a0dc0c992f51b0326`): a twin of every smart-search request, as in epoch 43. `model-spaces.json` epoch 31 gives each of the eight models' twins a space. Nothing before them changes.

Why: one line in `main.py` changed, so the preprocessing identity became `2e8b604b…`. It changes no search model's input or output.

How: `machine-learning/scripts/recut_desktop_catalogue.py`. The nine reproduced their reference output (`ready-cpu`, macOS arm64, onnxruntime 1.31.0); the ten protocol 3 profiles are cloned. No desktop runtime has been built or factory-signed from `4e54a324`.

## Epoch 43: the server's own AI after ObjectClear and Generate take turns (FL-2456)

Epoch 43 appends 19 processor profiles for runtime source `6e528585` (`6e528585c9c998a722d177336172f4b117131eae`): a twin of every smart-search request, as in epoch 42. `model-spaces.json` epoch 30 gives each of the eight models' twins a space. Nothing before them changes.

Why: FL-2456 changed `main.py` and `models/cache.py` so that ObjectClear and Generate never share a graphics card, so the preprocessing identity became `821508e8…`. Neither changes a search model's input or output.

How: `machine-learning/scripts/recut_desktop_catalogue.py`. The nine reproduced their reference output (`ready-cpu`, macOS arm64, onnxruntime 1.31.0); the ten protocol 3 profiles are cloned. No desktop runtime has been built or factory-signed from `6e528585`.

## Epoch 42: the server's own AI after ObjectClear and Generate on desktops (FL-2456)

Epoch 42 appends 19 processor profiles for runtime source `761e1a28` (`761e1a283974a38fdcc4095c3a591208dca76cfe`): a twin of every smart-search request the catalogue has, the nine of `ViT-B-16-SigLIP-384__webli`, `ViT-B-32__openai` and `ViT-SO400M-16-SigLIP2-384__webli` and the ten protocol 3 ones of the five expanded models. `model-spaces.json` epoch 29 gives each of the eight models' twins a space. Nothing before them changes.

Why: FL-2456 added `models/object_clear.py` and changed `main.py`, `models/__init__.py` and `models/constants.py`, so the preprocessing identity became `576b2431…`. None changes a search model's input or output.

How: `machine-learning/scripts/recut_desktop_catalogue.py`. The nine reproduced their reference output (`ready-cpu`, macOS arm64, onnxruntime 1.31.0); the ten protocol 3 profiles carry placeholder reference outputs and are cloned, as the script does for them.

What this is not: no desktop runtime has been built or factory-signed from `761e1a28`, and there is no `object-removal` profile yet. Like the server-only recuts before it (epochs 33 to 41), these profiles are there for the server's own AI; Desktop compiles them and never stages them.

## Epoch 41: the server's own AI after 5 minute movie music (FL-2454)

Epoch 41 appends 19 processor profiles for runtime source `22cb89e0` (`22cb89e0d7e35c37706dce81e08a4a4043456b58`): a twin of every smart-search request the catalogue has, the nine of `ViT-B-16-SigLIP-384__webli`, `ViT-B-32__openai` and `ViT-SO400M-16-SigLIP2-384__webli` and the ten protocol 3 ones of the five expanded models. `model-spaces.json` epoch 28 gives each of the eight models' twins a space. Nothing before them changes.

Why: FL-2454 raised the longest music from 180 to 300 seconds in `models/musicgen.py` and `schemas.py`, so the preprocessing identity became `e94a4679…`. Neither changes a search model's input or output.

How: `machine-learning/scripts/recut_desktop_catalogue.py`. The nine reproduced their reference output (`ready-cpu`, macOS arm64, onnxruntime 1.31.0); the ten protocol 3 profiles carry placeholder reference outputs and are cloned, as the script does for them.

What this is not: no desktop runtime has been built or factory-signed from `22cb89e0`. Like the server-only recuts before it (epochs 33 to 40), these profiles are there for the server's own AI; Desktop compiles them and never stages them.

## Epoch 40: the server's own AI after the Qwen3.5-4B description loader (FL-2374)

Epoch 40 appends 19 processor profiles for runtime source `13be975a` (`13be975a95ae220a92cd5792340b2d27b3db7252`): a twin of every smart-search request the catalogue has, the nine of `ViT-B-16-SigLIP-384__webli`, `ViT-B-32__openai` and `ViT-SO400M-16-SigLIP2-384__webli` and the ten protocol 3 ones of the five expanded models. `model-spaces.json` epoch 27 gives each of the eight models' twins a space. Nothing before them changes.

Why: FL-2374 changed `models/image_description.py` and `models/assistant_planner.py` (a llama.cpp loader for Qwen3.5-4B in the description task, and the projector, processor and chat options it needs on `LlamaServer`, with BLAS no longer counted as a GPU), on top of the FL-2375 speech sources of epoch 39, so the preprocessing identity became `9a9974ec…`. Neither changes a search model's input or output.

How: `machine-learning/scripts/recut_desktop_catalogue.py`. The nine reproduced their reference output (`ready-cpu`, macOS arm64, onnxruntime 1.31.0); the ten protocol 3 profiles carry placeholder reference outputs and are cloned, as the script does for them.

What this is not: no desktop runtime has been built or factory-signed from `13be975a`. Like the server-only recuts before it (`5485717d` at epoch 33, `ef88a7d7` at 34, `4bf4c477` at 35, `98f672e6` at 36, `4c79a91b` at 37, `53aab483` at 38, `ae95e1bc` at 39), these profiles are there for the server's own AI; Desktop compiles them and never stages them.

## Epoch 39: the server's own AI after the Parakeet and Whisper combined speech model (FL-2375)

Epoch 39 appends 19 processor profiles for runtime source `ae95e1bc` (`ae95e1bcd8ef5d3d2edafb3670be9b6a6f5a842e`): a twin of every smart-search request the catalogue has, the nine of `ViT-B-16-SigLIP-384__webli`, `ViT-B-32__openai` and `ViT-SO400M-16-SigLIP2-384__webli` and the ten protocol 3 ones of the five expanded models. `model-spaces.json` epoch 26 gives each of the eight models' twins a space. Nothing before them changes.

Why: FL-2375 changed `main.py`, `models/constants.py` and `models/transcribe.py` (the `parakeet-auto` speech model, which detects the language with Whisper and transcribes with Parakeet or Whisper under one identity), so the preprocessing identity became `9b029f25…`. None of them changes a search model's input or output.

How: `machine-learning/scripts/recut_desktop_catalogue.py`. The nine reproduced their reference output (`ready-cpu`, macOS arm64, onnxruntime 1.31.0); the ten protocol 3 profiles carry placeholder reference outputs and are cloned, as the script does for them.

What this is not: no desktop runtime has been built or factory-signed from `ae95e1bc`. Like the server-only recuts before it (`5485717d` at epoch 33, `ef88a7d7` at 34, `4bf4c477` at 35, `98f672e6` at 36, `4c79a91b` at 37, `53aab483` at 38), these profiles are there for the server's own AI; Desktop compiles them and never stages them.

## Epoch 38: the server's own AI after the 1.4.1 Studio and ML hardening fixes (FL-2276)

Epoch 38 appends 19 processor profiles for runtime source `53aab483` (`53aab4832ed3549baf6cf3fdd405b891e5436576`): a twin of every smart-search request the catalogue has, the nine of `ViT-B-16-SigLIP-384__webli`, `ViT-B-32__openai` and `ViT-SO400M-16-SigLIP2-384__webli` and the ten protocol 3 ones of the five expanded models. `model-spaces.json` epoch 25 gives each of the eight models' twins a space. Nothing before them changes.

Why: FL-2276 changed `main.py`, `models/assistant_planner.py`, `models/generative_edit.py`, `models/musicgen.py`, `models/transcribe.py`, `models/transforms.py` and `models/voice_cleanup.py` (ML input caps, OrtSession routing for MusicGen and DeepFilterNet3, Parakeet chunking, and assistant/edit/eye-score guards), so the preprocessing identity became `04a48e9b…`. None of them changes a search model's input or output.

How: `machine-learning/scripts/recut_desktop_catalogue.py`. The nine reproduced their reference output (`ready-cpu`, macOS arm64, onnxruntime 1.31.0); the ten protocol 3 profiles carry placeholder reference outputs and are cloned, as the script does for them.

What this is not: no desktop runtime has been built or factory-signed from `53aab483`. Like the server-only recuts before it (`5485717d` at epoch 33, `ef88a7d7` at 34, `4bf4c477` at 35, `98f672e6` at 36, `4c79a91b` at 37), these profiles are there for the server's own AI; Desktop compiles them and never stages them.

## Epoch 37: the server's own AI after the face alignment and OCR scaling fixes (FL-2221)

Epoch 37 appends 19 processor profiles for runtime source `4c79a91b` (`4c79a91b6302cc5c918d9a3da63c02186cea716c`): a twin of every smart-search request the catalogue has, the nine of `ViT-B-16-SigLIP-384__webli`, `ViT-B-32__openai` and `ViT-SO400M-16-SigLIP2-384__webli` and the ten protocol 3 ones of the five expanded models. `model-spaces.json` epoch 24 gives each of the eight models' twins a space. Nothing before them changes.

Why: FL-2221 changed `models/facial_recognition/_ops.py` (identical face landmarks no longer raise) and `models/ocr/postprocess.py` (box scaling at full precision), so the preprocessing identity became `bfff9320…`. Neither changes a search model's input or output.

How: `machine-learning/scripts/recut_desktop_catalogue.py`. The nine reproduced their reference output (`ready-cpu`, macOS arm64, onnxruntime 1.31.0); the ten protocol 3 profiles carry placeholder reference outputs and are cloned, as the script does for them.

What this is not: no desktop runtime has been built or factory-signed from `4c79a91b`. Like the server-only recuts before it (`5485717d` at epoch 33, `ef88a7d7` at 34, `4bf4c477` at 35, `98f672e6` at 36), these profiles are there for the server's own AI; Desktop compiles them and never stages them.

## Epoch 31: concurrent CoreML inference and fast ANE/FP16 desktop accelerated runtime

Epoch 31 appends a twin of every `da044eba` profile (60: CPU, CoreML, CUDA and OpenVINO) for runtime source `172bdf68` (`172bdf687cba1f0a041a9c6d92497af355d4896c`, branch `aj/desktop-runtime-accelerated-concurrent`). The source is `da044eba` plus PR #1862: replaces `OrtSession._coreml_lock` with reader-writer `_CoreMLSessionGate` so production CoreML inference runs concurrently on the same model while shape changes and observed qualification remain exclusive, enables `MLComputeUnits="ALL"`, `SpecializationStrategy="FastPrediction"`, and `AllowLowPrecisionAccumulationOnGPU="1"` in production native CoreML (preserving float32 `CPUAndGPU` / `Default` during qualification), and raises `uvicorn` `limit_concurrency` to 32. None of the 60 ONNX profiles change preprocessing identity (`8d9fc77d…`), so their model keys, fixtures and reference outputs are identical to epoch 29. Nothing before epoch 31 changes.

To keep `model-catalogue.json` well under Git's 100 MB file limit, shared `fixtureBase64` payloads are stored once in a top-level `fixtures` map keyed by `spec.fixtureSha256` and hydrated onto every profile on load (`hydrateDesktopModelCatalogue` / `parseDesktopModelCatalogue`), so every parsed profile and HTTP inventory response remains byte-for-byte identical.

## Epoch 29: direct zero-qualification desktop runtime sources

Epoch 29 appends a twin of every `8f59d32a` profile (60: CPU, CoreML, CUDA and OpenVINO) for runtime source `da044eba` (`da044eba26913a6ee8339ac51071cc03bd244479`, branch `aj/desktop-runtime-accelerated-direct`), and of every `eab83324` profile (17: smart search, faces, text recognition and both photo descriptions) for runtime source `ea52acac` (`ea52acac2cef1bf4e6ba1c8d07f625185ac1194d`, branch `aj/desktop-runtime-cpu-direct`). Each source is its epoch 22 predecessor plus the direct-mode sidecar port (PR #1799 + Qwen subprocess lock): `--spec` without `--qualification-report` via `NativeBindingSet.load_direct`, preloaded binding resolution without per-request disk re-hashing, configurable `MACHINE_LEARNING_REQUEST_THREADS`, and `limit_concurrency=16`.

None of the 75 ONNX profiles change preprocessing identity, so their model keys, fixtures and reference outputs are identical to epoch 22. The two `qwen-gguf` description profiles include `native_binding.py`, `native_runtime.py` and `native_qwen.py` in `preprocessing_identity("qwen-gguf")`, so their preprocessing identity updates to `729694f2…` with new `description:` model keys grouped as equivalent to their epoch 20/22 keys in `equivalentDesktopModelKeys`. Nothing before epoch 29 changes.

## Epoch 24: the server's own AI after pet recognition per animal (FL-1880)

Epoch 24 appends nine processor profiles for runtime source `2317badd` (`2317baddc5be676dbdebbb93f988c09672fcfba2`, kept on branch `aj/fl-1880-runtime-source`): the image encoder and both text encoders of `ViT-B-16-SigLIP-384__webli`, `ViT-B-32__openai` and `ViT-SO400M-16-SigLIP2-384__webli`. `model-spaces.json` epoch 13 gives each model's three a space. Nothing before them changes.

Why: FL-1880 added `models/pet_recognition.py` and changed `models/__init__.py` and `schemas.py` (the `pet-recognition` task: an animal detector and an identity embedding per animal), so the preprocessing identity became `ac1d9754…`. None of them changes a search model's input or output.

How: `machine-learning/scripts/recut_desktop_catalogue.py`. All nine reproduced their reference output (`ready-cpu`, macOS arm64, onnxruntime 1.31.0).

## Epoch 23: the server's own AI after the 1.3.0 worker fixes (FL-1862)

Epoch 23 appends nine processor profiles for runtime source `6b841ea9` (`6b841ea98948d3da0f9a75f49406f615bc8c9280`, kept on branch `aj/fl-1862-runtime-source`): the image encoder and both text encoders of `ViT-B-16-SigLIP-384__webli`, `ViT-B-32__openai` and `ViT-SO400M-16-SigLIP2-384__webli`. `model-spaces.json` epoch 12 gives each model's three a space. Nothing before them changes.

Why: FL-1862 changed `main.py`, `models/base.py`, `models/clip/hugging_face.py`, `models/image_description.py`, `models/scan_split.py`, `models/semantic_mask.py` and `models/subject_matte.py` (streams on a busy worker, interrupted downloads, passing errors, cut-out memory), so the preprocessing identity became `d0271546…`. None of them changes a search model's input or output.

How: `machine-learning/scripts/recut_desktop_catalogue.py`, once for all of these changes. All nine reproduced their reference output (`ready-cpu`, macOS arm64, onnxruntime 1.31.0).

## Epoch 22: desktop runtimes that take their models from Hugging Face (FL-1839)

Epoch 22 appends a twin of every `b3905b4a` profile (60: CPU, CoreML, CUDA and OpenVINO) for runtime source `8f59d32a` (`8f59d32af167975a3469c53fa7d8f7dc96ae0aeb`, branch `aj/fl-1839-runtime-accelerated-decisive`), and of every `35ba35dd` profile (17: smart search, faces, text recognition and both photo descriptions) for runtime source `eab83324` (`eab833240036a10b33c1eff5155be154793143cc`, branch `aj/fl-1839-runtime-cpu-decisive`). Each source is its original plus one commit. Nothing before them changes.

What the commit changes: FL-1831's rule in `native_qualification.py` alone. Qualification and bound requests compare only the files that decide a model's output (`decisive_files()`: not snapshot refs, dotfiles or read-me files), so a desktop can download its models from the Frameleaf organisation on Hugging Face, whose repositories carry new model cards. Every model file still matches the profile exactly. No file of the preprocessing identity changes (ONNX `8d9fc77d…`, Qwen `b0bb536f…` on `eab83324`), so every twin has its original's model key, files, fixture and reference output, and stored producer keys stay the same. `native_qwen.py` is not changed: the description profiles pin no model card, and their Hugging Face files match the profile exactly.

How: Each model was staged as Frameleaf Desktop now stages it for these sources: only the output-deciding files, downloaded from `huggingface.co/frameleaf` at a fixed commit and checked against the profile's SHA-256, with `refs/main` written locally and a receipt of the files on disk, so no model card. `frameleaf_ml.native_qualification`, run from each source tree, reproduced the reference output of all 15 processor profiles of smart search, faces and text recognition on each source (`ready-cpu`, macOS arm64; 30 runs). On the same caches the released `35ba35dd` refuses the 12 profiles that pin a model card (`native_staged_hash_mismatch`) and passes the other three, which is the difference this epoch makes. The two description profiles were not run end to end (no pinned `llama-server` on the qualifying Mac); their staged-file check, `native_qwen.verify_qwen` from `eab83324`, passes on the Hugging Face files, and `native_qwen.py` is unchanged from `35ba35dd`. The CoreML, CUDA and OpenVINO twins are not qualified on hardware: CoreML needs the signed device collector of a factory pack, and CUDA and OpenVINO need their cards, as for epochs 14 to 16.

A desktop takes a profile's files from Hugging Face only with a runtime that compares output-deciding files (Frameleaf Desktop `DECISIVE_RUNTIMES`). Until factory-signed packs built from these sources ship, desktops keep using the mirror for the profiles that pin a model card.

## Epoch 21: the server's own AI after the model source change (FL-1831)

Epoch 21 appends nine processor profiles for runtime source `594a747f` (`594a747fc8c50e6b7108cd0a58e21cae775ed381`, the FL-1825 merge, the last commit on `main` that changed the preprocessing sources): the image encoder and both text encoders of `ViT-B-16-SigLIP-384__webli`, `ViT-B-32__openai` and `ViT-SO400M-16-SigLIP2-384__webli`. `model-spaces.json` epoch 11 gives each model's three a space. Nothing before them changes.

Why: FL-1825 changed `config.py` and `models/base.py` (the model source became the Frameleaf organisation on Hugging Face, with an optional access token), so the preprocessing identity became `c6d907a7…` and `check-ml-catalogue-identity.mjs` failed. Each new profile is a twin of the newest processor profile of the same request: the same model files, fixture and reference output, under the new identity.

How: `machine-learning/scripts/recut_desktop_catalogue.py`, which staged each model from the default source, now Hugging Face, and qualified it from the source tree. All nine reproduced their reference output (`ready-cpu`, macOS arm64, onnxruntime 1.31.0). A Hugging Face download carries its own `README.md`, `.gitattributes` and `refs/main` revision, so since FL-1831 the qualifier and the server's bound requests compare only the files that decide a model's output (not snapshot refs, dotfiles or read-me files); every model file still matches the profile exactly.

Frameleaf Desktop still downloads every catalogue file, card included, from the mirror at the profile's revision.

## Epoch 20: photo descriptions on Frameleaf Desktop (FD-31)

Epoch 20 appends 17 profiles for the desktop runtime source `35ba35dd` (`35ba35dda671b99eb9c027e9168e185c31ebabf1`, branch `aj/fd-31-runtime-source`: `b3905b4a` plus the native Qwen binding of FL-1424 and FD-31). Nothing before them changes.

- Fifteen processor twins of the `b3905b4a` profiles (smart search, faces and text recognition). The source changes no file of the ONNX preprocessing identity (`8d9fc77d…`), so each has its original's model key, files, fixture and reference output.
- The `description` profile of Qwen3.5-4B (owner decision 2026-11-24: Qwen3.5-4B and Qwen2.5-VL-7B-Instruct). It runs in the runtime's own llama.cpp process (engine `qwen-gguf`, processor only, the pinned llama.cpp `b11146-7fe450e19`) with the model mirror's `frameleaf/Qwen3.5-4B` at revision `90ad97bb`. That is the unsloth Q4_K_M export with its F16 projector and Qwen's LICENSE. Its fixture is a red square on white, and its reference is the binding's description of it: "A solid red square centered on a plain white background." Floor 8 GiB (peak resident memory 6.21 GiB plus 25%), deadline 120 s.
- The `description` profile of Qwen2.5-VL-7B-Instruct, with the mirror's `frameleaf/Qwen2.5-VL-7B-Instruct` at revision `b58477fc`. That is the ggml-org Q4_K_M export with its F16 projector, and the Apache-2.0 text as LICENSE. Its reference description of the same fixture is "The image shows a red square." Floor 11.75 GiB (9.39 GiB plus 25%), deadline 300 s.

How: `machine-learning/scripts/add_desktop_description_profiles.py`, run with the runtime source's own environment. The profile was staged as a desktop stages it, and `frameleaf_ml.native_qualification` reproduced its reference in two cold runs (`ready-cpu`, about 4 s each for the 4B and 8 s each for the 7B, macOS arm64). The 7B was added in a second run of the script, once the computer had its floor free.

A desktop runs these profiles only once a factory-signed CPU runtime built from `35ba35dd` carries `llama-server`, and the mirror serves both models (frameleaf-cloud `infra/models/models.json`, audience `desktop`).

## Epoch 48: every model Frameleaf Desktop can run (FL-2544, FD-129)

Epoch 48 appends 295 profiles for the desktop runtime source `c14b772a3d` (`c14b772a3dadca377d84316f2154b0402f999603`, branch `aj/fl-2544-runtime-source`: `efe40ba972` plus the worker changes of FL-2544). Nothing before them changes. The source changes no file of the ONNX preprocessing identity, so the twins keep their originals' model keys. The description models' identity also covers the worker's own files, so they have new keys, as with every runtime source before this one.

- **New:** `realesr-general-x4v3` (photo upscaling), `rife-4.25-onnx` (Smooth motion) and `frameleaf-photo-repair` on the processor and CoreML, and `ddcolor-onnx` (color) on the processor. They replace the `RealESRGAN_x4plus`, `rife-4.25`, `lama-photo-repair` and `ddcolor` entries. Smooth motion needs the FFmpeg that the processor and CoreML runtimes carry.
- **Left out:** models that are not published, so no desktop could ever download them: `GFPGANv1.4`, `HAT_SRx4`, `RealBasicVSR_x4`, both `SeedVR2` models, and for descriptions `Qwen2.5-VL-3B-Instruct`, `Qwen2.5-VL-32B-Instruct`, `Qwen3.5-9B`, `Qwen3.5-27B`, `Qwen3.5-35B-A3B`, `gemma-4-E4B` and `gemma-4-12B`.
- **Corrected:** the mask and cut-out model lists all of its files. On a Mac, `qwen-image-2.1` (Generate) needs 40,000 MiB of graphics memory, because PyTorch's Apple backend cannot use the 8-bit format that fits it on smaller cards, and `objectclear` (Remove with shadows) needs 15,000 MiB.

How: `machine-learning/scripts/twin_desktop_catalogue.py`, which compares every file with Hugging Face before it adds a profile. The new models' memory floors are the measured peak plus 25% on an M2 Max. Run there with the real models through the real worker: the four new models, Whisper Small, Parakeet, M2M100, DeepFilterNet3, MusicGen Small, D-FINE, DINOv2, masks, cut-outs and Remove with shadows. Not run: Generate on a Mac, and anything in this epoch on NVIDIA, Intel, AMD, Windows or Linux.
