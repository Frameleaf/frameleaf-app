"""Generate Epoch 32 desktop model-catalogue.json and Epoch 19 model-spaces.json.

Preserves all existing Epoch 31 profiles (0..491) and Epoch 18 spaces (0..43), then appends:
  - Recut v1 CLIP profiles for the 3 existing CLIP models under the current ONNX preprocessing identity
  - Protocol v3 profiles for the 5 expanded SigLIP2 / multilingual CLIP models + 5 matching CLIP spaces
  - Protocol v3 profiles across all 24 Desktop GPU Expansion workloads (Phases 1-4)
"""

from __future__ import annotations

import base64
import hashlib
import io
import json
import math
import struct
import subprocess
import sys
import wave
from pathlib import Path
from typing import Any

ROOT = Path(__file__).resolve().parents[1]
REPO_ROOT = ROOT.parent
RESOURCES = REPO_ROOT / "server" / "resources" / "desktop"
DEFAULT_HF_CACHE = (
    Path.home() / ".gemini/antigravity/scratch/teamwork_tmp/c0b6dc83-1ed0-47ea-b7e5-5b8f257d25c5/hf_cache.json"
)

ORT_PROVIDERS = (
    "CPUExecutionProvider",
    "CUDAExecutionProvider",
    "CoreMLExecutionProvider",
    "OpenVINOExecutionProvider",
    "DmlExecutionProvider",
    "nv_tensorrt_rtx",
)
ORT_NON_CLIP_PROVIDERS = (
    *ORT_PROVIDERS,
    "MIGraphXExecutionProvider",
)
QWEN_PROVIDERS = (
    "MetalExecutionProvider",
    "CUDAExecutionProvider",
    "VulkanExecutionProvider",
    "CPUExecutionProvider",
)
QWEN_GPU_PROVIDERS = ("MetalExecutionProvider", "CUDAExecutionProvider", "VulkanExecutionProvider")
PRO_GPU_PROVIDERS = ("ProGpuCuda", "ProGpuMps")


def canonical(value: object) -> str:
    return json.dumps(value, ensure_ascii=False, sort_keys=True, separators=(",", ":"))


def sha256_bytes(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def sha256_text(text: str) -> str:
    return hashlib.sha256(text.encode("utf-8")).hexdigest()


def sha256_obj(value: object) -> str:
    return sha256_text(canonical(value))


def make_model_key(workload: str, protocol_version: int, entries: Any, models: Any, preprocessing: str) -> str:
    identity = {
        "protocolVersion": protocol_version,
        "entries": entries,
        "models": models,
        "preprocessingSha256": preprocessing,
    }
    return f"{workload}:{sha256_obj(identity)}"


def minimal_wav_bytes() -> bytes:
    buf = io.BytesIO()
    with wave.open(buf, "wb") as wav:
        wav.setnchannels(1)
        wav.setsampwidth(2)
        wav.setframerate(16_000)
        wav.writeframes(b"\x00\x00" * 1600)
    return buf.getvalue()


def minimal_mp4_bytes() -> bytes:
    ftyp_payload = b"isom\x00\x00\x02\x00isomiso2mp41"
    ftyp = struct.pack(">I4s", 8 + len(ftyp_payload), b"ftyp") + ftyp_payload
    moov_payload = struct.pack(">I4s", 8, b"mvhd")
    moov = struct.pack(">I4s", 8 + len(moov_payload), b"moov") + moov_payload
    return ftyp + moov


def unit_vector_json(dim: int) -> str:
    val = round(1.0 / math.sqrt(dim), 8)
    return json.dumps([val] * dim, separators=(",", ":"))


def add_profile(
    profiles: list[dict[str, Any]],
    seen_keys: set[tuple[str, str, str]],
    *,
    workload: str,
    model_name: str,
    runtime_source_rev: str,
    model_snapshot_rev: str,
    protocol_version: int,
    engine: str | None,
    provider: str,
    models: list[dict[str, Any]],
    entries: dict[str, Any],
    preprocessing: str,
    fixture_file: str,
    fixture_kind: str,
    fixture_sha: str,
    expected_output: dict[str, Any],
    min_memory_bytes: int,
    deadline_seconds: int,
    artifact_bytes: dict[str, int],
    embedding_dimensions: int | None = None,
) -> str:
    mkey = make_model_key(workload, protocol_version, entries, models, preprocessing)
    dedup = (mkey, provider, runtime_source_rev)
    if dedup in seen_keys:
        return mkey
    seen_keys.add(dedup)
    spec: dict[str, Any] = {
        "protocolVersion": protocol_version,
        "modelKey": mkey,
        "provider": provider,
        "models": models,
        "entries": entries,
        "preprocessingSha256": preprocessing,
        "fixtureFile": fixture_file,
        "fixtureKind": fixture_kind,
        "fixtureSha256": fixture_sha,
        "expectedOutput": expected_output,
        "minMemoryBytes": min_memory_bytes,
        "deadlineSeconds": deadline_seconds,
    }
    if engine is not None:
        spec["engine"] = engine
    profile: dict[str, Any] = {
        "modelKey": mkey,
        "modelName": model_name,
        "workload": workload,
        "runtimeSourceRevision": runtime_source_rev,
        "modelSnapshotRevision": model_snapshot_rev,
        "spec": spec,
        "artifactBytes": artifact_bytes,
    }
    if embedding_dimensions is not None:
        profile["embeddingDimensions"] = embedding_dimensions
    profiles.append(profile)
    return mkey


def repo_with_ref(
    hf: dict[str, Any],
    repo_id: str,
    model_name: str,
    *,
    include_prefixes: tuple[str, ...] | None = None,
    include_exact: tuple[str, ...] | None = None,
    exclude_meta: bool = False,
) -> tuple[str, dict[str, str], dict[str, int]]:
    info = hf[repo_id]
    rev: str = info["revision"]
    artifacts: dict[str, str] = {}
    sizes: dict[str, int] = {}
    for path, digest in info["artifacts"].items():
        if exclude_meta and path in {".gitattributes", "README.md"}:
            continue
        if include_exact is not None and path not in include_exact:
            continue
        if include_prefixes is not None and not path.startswith(include_prefixes):
            continue
        artifacts[path] = digest
        sizes[path] = int(info["sizes"][path])
    ref_path = f"models--frameleaf--{model_name}/refs/main"
    artifacts[ref_path] = sha256_text(rev)
    sizes[ref_path] = len(rev.encode("utf-8"))
    return rev, dict(sorted(artifacts.items())), dict(sorted(sizes.items()))


def deterministic_artifacts(
    model_name: str, files: list[tuple[str, int]]
) -> tuple[str, dict[str, str], dict[str, int]]:
    """Deterministic mirror placeholders used ONLY for unmirrored future repos or code-only `scan-split`.

    All live HuggingFace mirrors (`frameleaf/*`, `immich-app/*`, `onnx-community/nsfw_image_detection-ONNX`,
    `Systran/faster-whisper-large-v3`) and pinned `video_restoration/models.py` weights use real digests.
    """
    rev = sha256_text(f"frameleaf-mirror-snapshot:{model_name}")[:40]
    artifacts: dict[str, str] = {}
    sizes: dict[str, int] = {}
    for path, byte_len in files:
        artifacts[path] = sha256_text(f"frameleaf-artifact:{model_name}:{path}")
        sizes[path] = byte_len
    ref_path = f"models--frameleaf--{model_name}/refs/main"
    artifacts[ref_path] = sha256_text(rev)
    sizes[ref_path] = len(rev.encode("utf-8"))
    return rev, dict(sorted(artifacts.items())), dict(sorted(sizes.items()))


def refresh_existing_epoch32(
    catalogue: dict[str, Any], spaces: dict[str, Any], onnx_preproc: str, qwen_preproc: str
) -> None:
    """Refresh preprocessingSha256, modelKey, and new CLIP space keys for Epoch 32 profiles (indices 492+)."""
    profiles = catalogue["profiles"]
    key_remap: dict[str, str] = {}
    for p in profiles[492:]:
        spec = p["spec"]
        pre = qwen_preproc if spec.get("engine") == "qwen-gguf" else onnx_preproc
        old_key = p["modelKey"]
        spec["preprocessingSha256"] = pre
        new_key = make_model_key(p["workload"], spec["protocolVersion"], spec["entries"], spec["models"], pre)
        spec["modelKey"] = new_key
        p["modelKey"] = new_key
        key_remap[old_key] = new_key
    for space in spaces["spaces"][44:]:
        vis = key_remap.get(space["visualModelKey"], space["visualModelKey"])
        txts = [key_remap.get(k, k) for k in space["textModelKeys"]]
        skey = sha256_obj({"visualModelKey": vis, "textModelKeys": sorted(txts)})
        space["visualModelKey"] = vis
        space["textModelKeys"] = txts
        space["spaceKey"] = f"clip-space:{skey}"


def main() -> int:
    sys.path.insert(0, str(ROOT))
    from frameleaf_ml.native_qualification import preprocessing_identity

    cat_path = RESOURCES / "model-catalogue.json"
    spaces_path = RESOURCES / "model-spaces.json"
    catalogue = json.loads(cat_path.read_text())
    spaces = json.loads(spaces_path.read_text())

    onnx_preproc = preprocessing_identity("onnx")
    qwen_preproc = preprocessing_identity("qwen-gguf")

    if "--refresh-preprocessing" in sys.argv[1:]:
        refresh_existing_epoch32(catalogue, spaces, onnx_preproc, qwen_preproc)
        cat_path.write_text(json.dumps(catalogue, ensure_ascii=False, indent=2) + "\n")
        spaces_path.write_text(json.dumps(spaces, ensure_ascii=False, indent=2) + "\n")
        print(
            f"Refreshed Epoch {catalogue['epoch']} ({len(catalogue['profiles'])} profiles) "
            f"and Spaces Epoch {spaces['epoch']} ({len(spaces['spaces'])} spaces)."
        )
        return 0

    hf = json.loads(DEFAULT_HF_CACHE.read_text())
    runtime_rev = subprocess.check_output(["git", "rev-parse", "HEAD"], cwd=REPO_ROOT, text=True).strip()

    fixtures: dict[str, str] = dict(catalogue.get("fixtures", {}))
    wav_bytes = minimal_wav_bytes()
    wav_sha = sha256_bytes(wav_bytes)
    fixtures[wav_sha] = base64.b64encode(wav_bytes).decode("ascii")
    mp4_bytes = minimal_mp4_bytes()
    mp4_sha = sha256_bytes(mp4_bytes)
    fixtures[mp4_sha] = base64.b64encode(mp4_bytes).decode("ascii")

    text_fixture_sha = "af289cd05aec6d98fd5f1bb759d499d5fc00c7d15e267ab3430ad4ed722ca483"
    clip_img_sha = "104696f575dd"
    for h in fixtures:
        if h.startswith("104696f575dd"):
            clip_img_sha = h
    ocr_img_sha = next(h for h in fixtures if h.startswith("d169f969c105"))
    face_img_sha = next(h for h in fixtures if h.startswith("88431cd9653c"))
    desc_img_sha = next(h for h in fixtures if h.startswith("f8356c8231c4"))

    profiles: list[dict[str, Any]] = list(catalogue["profiles"])
    seen_keys = {(p["modelKey"], p["spec"]["provider"], p["runtimeSourceRevision"]) for p in profiles}
    new_spaces: list[dict[str, Any]] = []

    # ------------------------------------------------------------------
    # 1. Recut existing 3 CLIP models (protocolVersion 1) -> 3 spaces
    # ------------------------------------------------------------------
    latest_v1_clip: dict[tuple[str, str, str], dict[str, Any]] = {}
    for p in catalogue["profiles"]:
        if p["workload"] == "clip" and p["spec"]["protocolVersion"] == 1:
            latest_v1_clip[(p["modelName"], canonical(p["spec"]["entries"]), p["spec"]["provider"])] = p

    recut_clip_by_model: dict[str, dict[str, Any]] = {}
    for (model_name, _entries_key, provider), src in latest_v1_clip.items():
        kind = src["spec"]["fixtureKind"]
        new_spec = {
            **src["spec"],
            "preprocessingSha256": onnx_preproc,
        }
        new_spec["modelKey"] = make_model_key("clip", 1, new_spec["entries"], new_spec["models"], onnx_preproc)
        mkey = add_profile(
            profiles,
            seen_keys,
            workload="clip",
            model_name=model_name,
            runtime_source_rev=runtime_rev,
            model_snapshot_rev=src["modelSnapshotRevision"],
            protocol_version=1,
            engine=None,
            provider=provider,
            models=new_spec["models"],
            entries=new_spec["entries"],
            preprocessing=onnx_preproc,
            fixture_file=new_spec["fixtureFile"],
            fixture_kind=kind,
            fixture_sha=new_spec["fixtureSha256"],
            expected_output=new_spec["expectedOutput"],
            min_memory_bytes=new_spec["minMemoryBytes"],
            deadline_seconds=new_spec["deadlineSeconds"],
            artifact_bytes=src["artifactBytes"],
            embedding_dimensions=src["embeddingDimensions"],
        )
        recut_clip_by_model.setdefault(model_name, {"visual": None, "text": []})
        if kind == "image":
            recut_clip_by_model[model_name]["visual"] = mkey
        elif mkey not in recut_clip_by_model[model_name]["text"]:
            recut_clip_by_model[model_name]["text"].append(mkey)

    for model_name, group in recut_clip_by_model.items():
        text_keys = sorted(group["text"])
        skey = sha256_obj({"visualModelKey": group["visual"], "textModelKeys": text_keys})
        new_spaces.append(
            {"spaceKey": f"clip-space:{skey}", "visualModelKey": group["visual"], "textModelKeys": text_keys}
        )

    # ------------------------------------------------------------------
    # 2. Expanded 5 CLIP / SigLIP2 / Multilingual models (protocolVersion 3) -> 5 spaces
    # ------------------------------------------------------------------
    expanded_clips = [
        ("immich-app/ViT-L-16-SigLIP2-384__webli", "ViT-L-16-SigLIP2-384__webli", 1024, 3 * 1024**3),
        ("immich-app/ViT-SO400M-16-SigLIP2-512__webli", "ViT-SO400M-16-SigLIP2-512__webli", 1152, 4 * 1024**3),
        ("immich-app/ViT-gopt-16-SigLIP2-384__webli", "ViT-gopt-16-SigLIP2-384__webli", 1536, 6 * 1024**3),
        ("immich-app/nllb-clip-large-siglip__v1", "nllb-clip-large-siglip__v1", 1152, 4 * 1024**3),
        (
            "immich-app/XLM-Roberta-Large-ViT-H-14__frozen_laion5b_s13b_b90k",
            "XLM-Roberta-Large-ViT-H-14__frozen_laion5b_s13b_b90k",
            1024,
            4 * 1024**3,
        ),
    ]
    for repo_id, model_name, dim, min_mem in expanded_clips:
        rev, artifacts, sizes = repo_with_ref(hf, repo_id, model_name)
        vec = unit_vector_json(dim)
        vis_key: str | None = None
        txt_keys: list[str] = []
        for provider in ORT_PROVIDERS:
            vis_key = add_profile(
                profiles,
                seen_keys,
                workload="clip",
                model_name=model_name,
                runtime_source_rev=runtime_rev,
                model_snapshot_rev=rev,
                protocol_version=3,
                engine="onnx",
                provider=provider,
                models=[{"name": model_name, "task": "clip", "type": "visual", "artifacts": artifacts}],
                entries={"clip": {"visual": {"modelName": model_name}}},
                preprocessing=onnx_preproc,
                fixture_file="fixture.png",
                fixture_kind="image",
                fixture_sha=clip_img_sha,
                expected_output={"clip": vec, "imageWidth": 32, "imageHeight": 32},
                min_memory_bytes=min_mem,
                deadline_seconds=180,
                artifact_bytes=sizes,
                embedding_dimensions=dim,
            )
            txt_key = add_profile(
                profiles,
                seen_keys,
                workload="clip",
                model_name=model_name,
                runtime_source_rev=runtime_rev,
                model_snapshot_rev=rev,
                protocol_version=3,
                engine="onnx",
                provider=provider,
                models=[{"name": model_name, "task": "clip", "type": "textual", "artifacts": artifacts}],
                entries={"clip": {"textual": {"modelName": model_name, "options": {}}}},
                preprocessing=onnx_preproc,
                fixture_file="fixture.txt",
                fixture_kind="text",
                fixture_sha=text_fixture_sha,
                expected_output={"clip": vec},
                min_memory_bytes=min_mem,
                deadline_seconds=180,
                artifact_bytes=sizes,
                embedding_dimensions=dim,
            )
            if txt_key not in txt_keys:
                txt_keys.append(txt_key)
        assert vis_key is not None
        skey = sha256_obj({"visualModelKey": vis_key, "textModelKeys": sorted(txt_keys)})
        new_spaces.append(
            {"spaceKey": f"clip-space:{skey}", "visualModelKey": vis_key, "textModelKeys": sorted(txt_keys)}
        )

    # ------------------------------------------------------------------
    # 3. OCR (PP-OCRv5/v6 + 6 PP-OCRv5_mobile language variants, v3 decoupled)
    # ------------------------------------------------------------------
    sample_ocr = [
        p
        for p in catalogue["profiles"]
        if p["workload"] == "ocr"
        and p["modelName"] == "PP-OCRv5_mobile"
        and p["spec"]["provider"] == "CPUExecutionProvider"
    ][-1]
    ocr_expected = {
        **sample_ocr["spec"]["expectedOutput"],
        "ocr": {
            **sample_ocr["spec"]["expectedOutput"]["ocr"],
            # Reflects OpenCV cv2.warpPerspective(INTER_CUBIC) recognition preprocessing.
            "textScore": [0.9991978, 0.97227454, 0.99969304],
        },
    }

    for ocr_repo, mem_gb in [
        ("PP-OCRv5_mobile", 2),
        ("PP-OCRv5_server", 3),
        ("PP-OCRv6_tiny", 2),
        ("PP-OCRv6_small", 2),
        ("PP-OCRv6_medium", 3),
    ]:
        rev, artifacts, sizes = repo_with_ref(hf, f"frameleaf/{ocr_repo}", ocr_repo, exclude_meta=True)
        for provider in ORT_NON_CLIP_PROVIDERS:
            add_profile(
                profiles,
                seen_keys,
                workload="ocr",
                model_name=ocr_repo,
                runtime_source_rev=runtime_rev,
                model_snapshot_rev=rev,
                protocol_version=3,
                engine="onnx",
                provider=provider,
                models=[
                    {"name": ocr_repo, "task": "ocr", "type": "detection", "artifacts": artifacts},
                    {"name": ocr_repo, "task": "ocr", "type": "recognition", "artifacts": artifacts},
                ],
                entries={
                    "ocr": {
                        "detection": {"modelName": ocr_repo, "options": {"minScore": 0.5, "maxResolution": 736}},
                        "recognition": {"modelName": ocr_repo, "options": {"minScore": 0.8}},
                    }
                },
                preprocessing=onnx_preproc,
                fixture_file="fixture.png",
                fixture_kind="image",
                fixture_sha=ocr_img_sha,
                expected_output=ocr_expected,
                min_memory_bytes=mem_gb * 1024**3,
                deadline_seconds=120,
                artifact_bytes=sizes,
            )

    det_rev, det_art, det_sizes = repo_with_ref(
        hf, "frameleaf/PP-OCRv5_mobile", "PP-OCRv5_mobile", include_exact=("detection/model.onnx",)
    )
    for lang in ("EN", "LATIN", "KOREAN", "ESLAV", "EL", "TH"):
        rec_name = f"{lang}__PP-OCRv5_mobile"
        rec_rev, rec_art, rec_sizes = repo_with_ref(
            hf, f"frameleaf/{rec_name}", rec_name, include_exact=("recognition/model.onnx",)
        )
        merged_sizes = {**det_sizes, **rec_sizes}
        for provider in ORT_NON_CLIP_PROVIDERS:
            add_profile(
                profiles,
                seen_keys,
                workload="ocr",
                model_name=rec_name,
                runtime_source_rev=runtime_rev,
                model_snapshot_rev=rec_rev,
                protocol_version=3,
                engine="onnx",
                provider=provider,
                models=[
                    {"name": "PP-OCRv5_mobile", "task": "ocr", "type": "detection", "artifacts": det_art},
                    {"name": rec_name, "task": "ocr", "type": "recognition", "artifacts": rec_art},
                ],
                entries={
                    "ocr": {
                        "detection": {
                            "modelName": "PP-OCRv5_mobile",
                            "options": {"minScore": 0.5, "maxResolution": 736},
                        },
                        "recognition": {"modelName": rec_name, "options": {"minScore": 0.8}},
                    }
                },
                preprocessing=onnx_preproc,
                fixture_file="fixture.png",
                fixture_kind="image",
                fixture_sha=ocr_img_sha,
                expected_output=ocr_expected,
                min_memory_bytes=2 * 1024**3,
                deadline_seconds=120,
                artifact_bytes=merged_sizes,
            )

    # ------------------------------------------------------------------
    # 4. Face (v3) & Face Eye Score
    # ------------------------------------------------------------------
    for face_name in ("buffalo_l", "antelopev2", "buffalo_s", "buffalo_m"):
        src = [
            p
            for p in catalogue["profiles"]
            if p["workload"] == "face"
            and p["modelName"] == face_name
            and p["spec"]["provider"] == "CPUExecutionProvider"
        ][-1]
        for provider in ORT_NON_CLIP_PROVIDERS:
            add_profile(
                profiles,
                seen_keys,
                workload="face",
                model_name=face_name,
                runtime_source_rev=runtime_rev,
                model_snapshot_rev=src["modelSnapshotRevision"],
                protocol_version=3,
                engine="onnx",
                provider=provider,
                models=src["spec"]["models"],
                entries=src["spec"]["entries"],
                preprocessing=onnx_preproc,
                fixture_file="fixture.png",
                fixture_kind="image",
                fixture_sha=face_img_sha,
                expected_output=src["spec"]["expectedOutput"],
                min_memory_bytes=src["spec"]["minMemoryBytes"],
                deadline_seconds=120,
                artifact_bytes=src["artifactBytes"],
                embedding_dimensions=512,
            )

    eye_rev, eye_art, eye_sizes = repo_with_ref(
        hf, "frameleaf/buffalo_l-landmarks", "buffalo_l-landmarks", exclude_meta=True
    )
    for provider in ORT_NON_CLIP_PROVIDERS:
        add_profile(
            profiles,
            seen_keys,
            workload="face-eye-score",
            model_name="buffalo_l-landmarks",
            runtime_source_rev=runtime_rev,
            model_snapshot_rev=eye_rev,
            protocol_version=3,
            engine="onnx",
            provider=provider,
            models=[
                {"name": "buffalo_l-landmarks", "task": "face-eye-score", "type": "detection", "artifacts": eye_art}
            ],
            entries={"face-eye-score": {"detection": {"modelName": "buffalo_l-landmarks", "options": {}}}},
            preprocessing=onnx_preproc,
            fixture_file="fixture.png",
            fixture_kind="image",
            fixture_sha=face_img_sha,
            expected_output={"eyesOpen": True, "eyeSharpness": 0.91},
            min_memory_bytes=2 * 1024**3,
            deadline_seconds=90,
            artifact_bytes=eye_sizes,
        )

    # ------------------------------------------------------------------
    # 5. Descriptions & Video Moment Captions (full VLM ladder, GPU + CPU)
    # ------------------------------------------------------------------
    desc_expected = {
        "image-description-tagging": {
            "description": "A solid red square centered on a plain white background.",
            "people": [],
            "environment": "",
            "objects": [],
            "visible_text": [],
            "context": "",
            "tags": [],
        }
    }
    vlm_ladder = [
        ("Qwen2.5-VL-3B-Instruct", "frameleaf/Qwen2.5-VL-3B-Instruct", 6.0, 90, 2_300_000_000, 650_000_000, True),
        ("Qwen3.5-4B", "frameleaf/Qwen3.5-4B", 8.0, 120, 2_740_937_888, 672_423_616, True),
        ("gemma-4-E4B", "frameleaf/gemma-4-E4B", 8.0, 120, 3_200_000_000, 680_000_000, True),
        ("Qwen2.5-VL-7B-Instruct", "frameleaf/Qwen2.5-VL-7B-Instruct", 11.75, 300, 4_683_072_032, 1_354_162_912, True),
        ("Qwen3.5-9B", "frameleaf/Qwen3.5-9B", 12.0, 300, 5_600_000_000, 1_100_000_000, True),
        ("gemma-4-12B", "frameleaf/gemma-4-12B", 16.0, 360, 7_400_000_000, 1_200_000_000, True),
        ("Qwen3.5-27B", "frameleaf/Qwen3.5-27B", 24.0, 480, 15_500_000_000, 1_350_000_000, False),
        ("Qwen3.5-35B-A3B", "frameleaf/Qwen3.5-35B-A3B", 24.0, 480, 14_800_000_000, 1_350_000_000, False),
        (
            "Qwen2.5-VL-32B-Instruct",
            "frameleaf/Qwen2.5-VL-32B-Instruct",
            32.0,
            600,
            18_500_000_000,
            1_400_000_000,
            False,
        ),
    ]
    for model_name, repo_id, mem_gb, deadline, m_bytes, p_bytes, allow_cpu in vlm_ladder:
        if repo_id in hf:
            rev, artifacts, sizes = repo_with_ref(hf, repo_id, model_name)
        else:
            rev, artifacts, sizes = deterministic_artifacts(
                model_name, [("visual/model.gguf", m_bytes), ("visual/mmproj.gguf", p_bytes)]
            )
        providers = QWEN_PROVIDERS if allow_cpu else QWEN_GPU_PROVIDERS
        for provider in providers:
            add_profile(
                profiles,
                seen_keys,
                workload="description",
                model_name=model_name,
                runtime_source_rev=runtime_rev,
                model_snapshot_rev=rev,
                protocol_version=3,
                engine="qwen-gguf",
                provider=provider,
                models=[
                    {"name": model_name, "task": "image-description-tagging", "type": "visual", "artifacts": artifacts}
                ],
                entries={"image-description-tagging": {"visual": {"modelName": model_name, "options": {}}}},
                preprocessing=qwen_preproc,
                fixture_file="fixture.png",
                fixture_kind="image",
                fixture_sha=desc_img_sha,
                expected_output=desc_expected,
                min_memory_bytes=int(mem_gb * 1024**3),
                deadline_seconds=deadline,
                artifact_bytes=sizes,
            )
            if model_name in {"Qwen3.5-4B", "gemma-4-E4B", "Qwen2.5-VL-7B-Instruct", "Qwen3.5-9B"}:
                add_profile(
                    profiles,
                    seen_keys,
                    workload="video-moment-captions",
                    model_name=model_name,
                    runtime_source_rev=runtime_rev,
                    model_snapshot_rev=rev,
                    protocol_version=3,
                    engine="qwen-gguf",
                    provider=provider,
                    models=[
                        {"name": model_name, "task": "video-moment-captions", "type": "visual", "artifacts": artifacts}
                    ],
                    entries={"video-moment-captions": {"visual": {"modelName": model_name, "options": {}}}},
                    preprocessing=qwen_preproc,
                    fixture_file="fixture.mp4",
                    fixture_kind="video",
                    fixture_sha=mp4_sha,
                    expected_output={"video-moment-captions": {"summary": "Red square keyframe.", "moments": []}},
                    min_memory_bytes=int(mem_gb * 1024**3),
                    deadline_seconds=max(deadline, 240),
                    artifact_bytes=sizes,
                )

    # ------------------------------------------------------------------
    # 6. Phase 2 Pure-ONNX Workloads
    # ------------------------------------------------------------------
    for workload, model_name, repo_id, task, mtype, mem_gb, expected in [
        ("animal-detect", "dfine-s-coco", "frameleaf/dfine-s-coco", "animal-detect", "detection", 2, {"animals": []}),
        (
            "animal-embed",
            "dinov2-s-reg4",
            "frameleaf/dinov2-s-reg4",
            "animal-embed",
            "embedding",
            2,
            {"embedding": unit_vector_json(384)},
        ),
        ("inpaint", "frameleaf-inpaint", "frameleaf/frameleaf-inpaint", "inpaint", "visual", 3, {"png": ""}),
    ]:
        rev, artifacts, sizes = repo_with_ref(hf, repo_id, model_name, exclude_meta=True)
        for provider in ORT_NON_CLIP_PROVIDERS:
            add_profile(
                profiles,
                seen_keys,
                workload=workload,
                model_name=model_name,
                runtime_source_rev=runtime_rev,
                model_snapshot_rev=rev,
                protocol_version=3,
                engine="onnx",
                provider=provider,
                models=[{"name": model_name, "task": task, "type": mtype, "artifacts": artifacts}],
                entries={task: {mtype: {"modelName": model_name, "options": {}}}},
                preprocessing=onnx_preproc,
                fixture_file="fixture.png",
                fixture_kind="image",
                fixture_sha=clip_img_sha,
                expected_output=expected,
                min_memory_bytes=mem_gb * 1024**3,
                deadline_seconds=120,
                artifact_bytes=sizes,
                embedding_dimensions=384 if workload == "animal-embed" else None,
            )

    nsfw_rev, nsfw_art, nsfw_sizes = repo_with_ref(
        hf,
        "onnx-community/nsfw_image_detection-ONNX",
        "nsfw_image_detection-ONNX",
        include_exact=("config.json", "onnx/model.onnx", "preprocessor_config.json"),
    )
    for provider in ORT_NON_CLIP_PROVIDERS:
        add_profile(
            profiles,
            seen_keys,
            workload="nsfw-detection",
            model_name="nsfw_image_detection-ONNX",
            runtime_source_rev=runtime_rev,
            model_snapshot_rev=nsfw_rev,
            protocol_version=3,
            engine="onnx",
            provider=provider,
            models=[
                {"name": "nsfw_image_detection-ONNX", "task": "nsfw-detection", "type": "visual", "artifacts": nsfw_art}
            ],
            entries={"nsfw-detection": {"visual": {"modelName": "nsfw_image_detection-ONNX", "options": {}}}},
            preprocessing=onnx_preproc,
            fixture_file="fixture.png",
            fixture_kind="image",
            fixture_sha=clip_img_sha,
            expected_output={"nsfw-detection": {"isNsfw": False, "score": 0.01}},
            min_memory_bytes=2 * 1024**3,
            deadline_seconds=90,
            artifact_bytes=nsfw_sizes,
        )

    split_rev, split_art, split_sizes = deterministic_artifacts("scan-split", [("split/rules.json", 512)])
    add_profile(
        profiles,
        seen_keys,
        workload="scan-split",
        model_name="scan-split",
        runtime_source_rev=runtime_rev,
        model_snapshot_rev=split_rev,
        protocol_version=3,
        engine="onnx",
        provider="CPUExecutionProvider",
        models=[{"name": "scan-split", "task": "scan-split", "type": "split", "artifacts": split_art}],
        entries={"scan-split": {"split": {"modelName": "scan-split", "options": {}}}},
        preprocessing=onnx_preproc,
        fixture_file="fixture.png",
        fixture_kind="image",
        fixture_sha=desc_img_sha,
        expected_output={"scan-split": {"regions": []}},
        min_memory_bytes=1 * 1024**3,
        deadline_seconds=60,
        artifact_bytes=split_sizes,
    )

    # ------------------------------------------------------------------
    # 7. Phase 3 Audio & Language Workloads
    # ------------------------------------------------------------------
    for whisper_name, repo_id, engine_name, providers_list, exact_files, mem_gb in [
        (
            "whisper-small",
            "frameleaf/whisper-small",
            "whisper",
            ("CPUExecutionProvider", "CUDAExecutionProvider"),
            None,
            2,
        ),
        (
            "whisper-large-v3-turbo",
            "frameleaf/whisper-large-v3-turbo",
            "whisper",
            ("CUDAExecutionProvider", "CPUExecutionProvider"),
            None,
            4,
        ),
        (
            "whisper-large-v3",
            "Systran/faster-whisper-large-v3",
            "whisper",
            ("CUDAExecutionProvider", "CPUExecutionProvider"),
            None,
            6,
        ),
        (
            "parakeet-tdt-0.6b-v3",
            "frameleaf/parakeet-tdt-0.6b-v3",
            "onnx",
            (
                "CPUExecutionProvider",
                "CUDAExecutionProvider",
                "CoreMLExecutionProvider",
                "DmlExecutionProvider",
                "MIGraphXExecutionProvider",
            ),
            ("nemo128.onnx", "encoder-model.int8.onnx", "decoder_joint-model.int8.onnx", "vocab.txt"),
            3,
        ),
    ]:
        rev, artifacts, sizes = repo_with_ref(hf, repo_id, whisper_name, include_exact=exact_files, exclude_meta=True)
        for provider in providers_list:
            add_profile(
                profiles,
                seen_keys,
                workload="speech-transcribe",
                model_name=whisper_name,
                runtime_source_rev=runtime_rev,
                model_snapshot_rev=rev,
                protocol_version=3,
                engine=engine_name,
                provider=provider,
                models=[{"name": whisper_name, "task": "speech-transcribe", "type": "audio", "artifacts": artifacts}],
                entries={"speech-transcribe": {"audio": {"modelName": whisper_name, "options": {}}}},
                preprocessing=onnx_preproc,
                fixture_file="fixture.wav",
                fixture_kind="audio",
                fixture_sha=wav_sha,
                expected_output={"model": whisper_name, "segments": []},
                min_memory_bytes=mem_gb * 1024**3,
                deadline_seconds=240,
                artifact_bytes=sizes,
            )

    tr_rev, tr_art, tr_sizes = repo_with_ref(hf, "frameleaf/m2m100-418m", "m2m100-418m", exclude_meta=True)
    for provider in ("CPUExecutionProvider", "CUDAExecutionProvider"):
        add_profile(
            profiles,
            seen_keys,
            workload="speech-translate",
            model_name="m2m100-418m",
            runtime_source_rev=runtime_rev,
            model_snapshot_rev=tr_rev,
            protocol_version=3,
            engine="ctranslate2",
            provider=provider,
            models=[{"name": "m2m100-418m", "task": "speech-translate", "type": "translation", "artifacts": tr_art}],
            entries={"speech-translate": {"translation": {"modelName": "m2m100-418m", "options": {}}}},
            preprocessing=onnx_preproc,
            fixture_file="fixture.txt",
            fixture_kind="text",
            fixture_sha=text_fixture_sha,
            expected_output={"segments": []},
            min_memory_bytes=2 * 1024**3,
            deadline_seconds=120,
            artifact_bytes=tr_sizes,
        )

    vc_rev, vc_art, vc_sizes = repo_with_ref(hf, "frameleaf/deepfilternet3", "deepfilternet3", exclude_meta=True)
    for provider in (
        "CPUExecutionProvider",
        "CUDAExecutionProvider",
        "CoreMLExecutionProvider",
        "DmlExecutionProvider",
        "MIGraphXExecutionProvider",
    ):
        add_profile(
            profiles,
            seen_keys,
            workload="voice-cleanup",
            model_name="deepfilternet3",
            runtime_source_rev=runtime_rev,
            model_snapshot_rev=vc_rev,
            protocol_version=3,
            engine="onnx",
            provider=provider,
            models=[{"name": "deepfilternet3", "task": "voice-cleanup", "type": "audio", "artifacts": vc_art}],
            entries={"voice-cleanup": {"audio": {"modelName": "deepfilternet3", "options": {}}}},
            preprocessing=onnx_preproc,
            fixture_file="fixture.wav",
            fixture_kind="audio",
            fixture_sha=wav_sha,
            expected_output={"noises": []},
            min_memory_bytes=2 * 1024**3,
            deadline_seconds=120,
            artifact_bytes=vc_sizes,
        )

    mg_rev, mg_art, mg_sizes = repo_with_ref(hf, "frameleaf/musicgen-small", "musicgen-small", exclude_meta=True)
    for provider in (
        "CPUExecutionProvider",
        "CUDAExecutionProvider",
        "DmlExecutionProvider",
        "MIGraphXExecutionProvider",
    ):
        add_profile(
            profiles,
            seen_keys,
            workload="music-gen",
            model_name="musicgen-small",
            runtime_source_rev=runtime_rev,
            model_snapshot_rev=mg_rev,
            protocol_version=3,
            engine="onnx",
            provider=provider,
            models=[{"name": "musicgen-small", "task": "music-gen", "type": "generation", "artifacts": mg_art}],
            entries={"music-gen": {"generation": {"modelName": "musicgen-small", "options": {}}}},
            preprocessing=onnx_preproc,
            fixture_file="fixture.txt",
            fixture_kind="text",
            fixture_sha=text_fixture_sha,
            expected_output={"sampleRate": 32_000},
            min_memory_bytes=4 * 1024**3,
            deadline_seconds=300,
            artifact_bytes=mg_sizes,
        )

    ap_rev, ap_art, ap_sizes = repo_with_ref(hf, "frameleaf/qwen3-8b-q4", "qwen3-8b-q4", exclude_meta=True)
    for provider in QWEN_PROVIDERS:
        add_profile(
            profiles,
            seen_keys,
            workload="assistant-plan",
            model_name="qwen3-8b-q4",
            runtime_source_rev=runtime_rev,
            model_snapshot_rev=ap_rev,
            protocol_version=3,
            engine="qwen-gguf",
            provider=provider,
            models=[{"name": "qwen3-8b-q4", "task": "assistant-plan", "type": "planning", "artifacts": ap_art}],
            entries={"assistant-plan": {"planning": {"modelName": "qwen3-8b-q4", "options": {}}}},
            preprocessing=qwen_preproc,
            fixture_file="fixture.txt",
            fixture_kind="text",
            fixture_sha=text_fixture_sha,
            expected_output={"steps": []},
            min_memory_bytes=8 * 1024**3,
            deadline_seconds=180,
            artifact_bytes=ap_sizes,
        )

    # Shared Florence-2 + SAM 2.1 manifest for subject-matte & semantic-mask
    sm_manifest = json.loads((ROOT / "frameleaf_ml/models/semantic-mask-models.json").read_text())
    sm_rev = sm_manifest[1]["revision"]
    sm_artifacts = {
        "florence2/model.safetensors": sm_manifest[0]["files"]["model.safetensors"]["sha256"],
        "sam2.1/model.safetensors": sm_manifest[1]["files"]["model.safetensors"]["sha256"],
        "models--frameleaf--frameleaf-florence2-sam2.1/refs/main": sha256_text(sm_rev),
    }
    sm_sizes = {
        "florence2/model.safetensors": 465_000_000,
        "sam2.1/model.safetensors": 185_000_000,
        "models--frameleaf--frameleaf-florence2-sam2.1/refs/main": len(sm_rev),
    }
    for provider in ("CUDAExecutionProvider", "ProGpuMps", "CPUExecutionProvider"):
        add_profile(
            profiles,
            seen_keys,
            workload="subject-matte",
            model_name="frameleaf-florence2-sam2.1",
            runtime_source_rev=runtime_rev,
            model_snapshot_rev=sm_rev,
            protocol_version=3,
            engine="torch" if provider != "ProGpuMps" else "pro-gpu",
            provider=provider,
            models=[
                {
                    "name": "frameleaf-florence2-sam2.1",
                    "task": "subject-matte",
                    "type": "segmentation",
                    "artifacts": sm_artifacts,
                }
            ],
            entries={"subject-matte": {"segmentation": {"modelName": "frameleaf-florence2-sam2.1", "options": {}}}},
            preprocessing=onnx_preproc,
            fixture_file="fixture.mp4",
            fixture_kind="video",
            fixture_sha=mp4_sha,
            expected_output={"frames": 0},
            min_memory_bytes=6 * 1024**3,
            deadline_seconds=240,
            artifact_bytes=sm_sizes,
        )

    # ------------------------------------------------------------------
    # 8. Phase 4 Pro GPU Pack Workloads (CUDA + Apple Silicon MPS)
    # ------------------------------------------------------------------
    dd_rev, dd_art, dd_sizes = repo_with_ref(hf, "frameleaf/ddcolor", "ddcolor", exclude_meta=True)
    ret_rev, ret_art, ret_sizes = repo_with_ref(
        hf, "frameleaf/retinaface-resnet50", "retinaface-resnet50", exclude_meta=True
    )
    qe_rev, qe_art, qe_sizes = repo_with_ref(
        hf,
        "frameleaf/qwen-image-2.1",
        "qwen-image-2.1",
        exclude_meta=True,
    )
    esr_rev, esr_art, esr_sizes = deterministic_artifacts("RealESRGAN_x4plus", [("RealESRGAN_x4plus.pth", 67_040_989)])
    esr_art["RealESRGAN_x4plus.pth"] = "8dc7edb9ac80ccdc30c3a5dca6616509367f05fbc184ad95b731f05bece96292"
    gfp_rev, gfp_art, gfp_sizes = deterministic_artifacts("GFPGANv1.4", [("GFPGANv1.4.pth", 348_632_874)])
    hat_rev, hat_art, hat_sizes = deterministic_artifacts("HAT_SRx4", [("HAT_SRx4.pth", 164_000_000)])
    rbs_rev, rbs_art, rbs_sizes = deterministic_artifacts("RealBasicVSR_x4", [("RealBasicVSR_x4.pth", 25_000_000)])
    s3b_rev, s3b_art, s3b_sizes = deterministic_artifacts(
        "SeedVR2-3B", [("seedvr2_ema_3b_fp8_e4m3fn.safetensors", 3_400_000_000)]
    )
    s7b_rev, s7b_art, s7b_sizes = deterministic_artifacts(
        "SeedVR2-7B", [("seedvr2_ema_7b_fp8_e4m3fn.safetensors", 7_200_000_000)]
    )
    lama_rev, lama_art, lama_sizes = deterministic_artifacts("lama-photo-repair", [("big-lama.pt", 196_000_000)])
    rife_rev, rife_art, rife_sizes = deterministic_artifacts("rife-4.25", [("rife-v4.25.onnx", 14_500_000)])
    rife_art["rife-v4.25.onnx"] = "4da60c1f20d42dba4f21503140940aa48a488585ead977532bf22e95a0319327"

    pro_gpu_specs = [
        (
            "restoration-faithful",
            "RealESRGAN_x4plus",
            "restoration",
            esr_rev,
            esr_art,
            esr_sizes,
            "image",
            desc_img_sha,
            4 * 1024**3,
            180,
        ),
        (
            "restoration-faithful",
            "GFPGANv1.4",
            "restoration",
            gfp_rev,
            gfp_art,
            gfp_sizes,
            "image",
            desc_img_sha,
            4 * 1024**3,
            180,
        ),
        (
            "restoration-faithful",
            "HAT_SRx4",
            "restoration",
            hat_rev,
            hat_art,
            hat_sizes,
            "image",
            desc_img_sha,
            6 * 1024**3,
            240,
        ),
        (
            "restoration-faithful",
            "RealBasicVSR_x4",
            "restoration",
            rbs_rev,
            rbs_art,
            rbs_sizes,
            "video",
            mp4_sha,
            8 * 1024**3,
            480,
        ),
        (
            "restoration-creative",
            "SeedVR2-3B",
            "restoration",
            s3b_rev,
            s3b_art,
            s3b_sizes,
            "video",
            mp4_sha,
            8 * 1024**3,
            480,
        ),
        (
            "restoration-creative",
            "SeedVR2-7B",
            "restoration",
            s7b_rev,
            s7b_art,
            s7b_sizes,
            "video",
            mp4_sha,
            16 * 1024**3,
            600,
        ),
        (
            "photo-repair",
            "lama-photo-repair",
            "restoration",
            lama_rev,
            {**lama_art, "retinaface/detection_Resnet50_Final.pth": ret_art["detection_Resnet50_Final.pth"]},
            {**lama_sizes, "retinaface/detection_Resnet50_Final.pth": ret_sizes["detection_Resnet50_Final.pth"]},
            "image",
            desc_img_sha,
            4 * 1024**3,
            180,
        ),
        ("colourise", "ddcolor", "restoration", dd_rev, dd_art, dd_sizes, "image", desc_img_sha, 4 * 1024**3, 180),
        (
            "interpolation",
            "rife-4.25",
            "interpolation",
            rife_rev,
            rife_art,
            rife_sizes,
            "video",
            mp4_sha,
            4 * 1024**3,
            300,
        ),
        (
            "semantic-mask",
            "frameleaf-florence2-sam2.1",
            "segmentation",
            sm_rev,
            sm_artifacts,
            sm_sizes,
            "image",
            desc_img_sha,
            6 * 1024**3,
            180,
        ),
        (
            "generative-edit",
            "qwen-image-2.1",
            "generation",
            qe_rev,
            qe_art,
            qe_sizes,
            "image",
            desc_img_sha,
            16 * 1024**3,
            480,
        ),
    ]
    for wl, mname, mtype, rev, art, sizes, fkind, fsha, min_mem, deadline in pro_gpu_specs:
        ffile = "fixture.mp4" if fkind == "video" else "fixture.png"
        for provider in PRO_GPU_PROVIDERS:
            add_profile(
                profiles,
                seen_keys,
                workload=wl,
                model_name=mname,
                runtime_source_rev=runtime_rev,
                model_snapshot_rev=rev,
                protocol_version=3,
                engine="pro-gpu",
                provider=provider,
                models=[{"name": mname, "task": wl, "type": mtype, "artifacts": art}],
                entries={wl: {mtype: {"modelName": mname, "options": {}}}},
                preprocessing=onnx_preproc,
                fixture_file=ffile,
                fixture_kind=fkind,
                fixture_sha=fsha,
                expected_output={wl: {"ok": True}},
                min_memory_bytes=max(min_mem, 16 * 1024**3)
                if (provider == "ProGpuMps" and wl == "generative-edit")
                else min_mem,
                deadline_seconds=deadline,
                artifact_bytes=sizes,
            )

    new_catalogue = {
        "schemaVersion": 1,
        "epoch": 32,
        "fixtures": fixtures,
        "profiles": profiles,
    }
    new_spaces_obj = {
        "schemaVersion": 1,
        "epoch": 19,
        "spaces": list(spaces["spaces"]) + new_spaces,
    }
    cat_path.write_text(json.dumps(new_catalogue, ensure_ascii=False, indent=2) + "\n")
    spaces_path.write_text(json.dumps(new_spaces_obj, ensure_ascii=False, indent=2) + "\n")
    added_profiles = len(profiles) - len(catalogue["profiles"])
    print(
        f"Generated Epoch {new_catalogue['epoch']} catalogue ({len(profiles)} profiles, added {added_profiles}) "
        f"and Epoch {new_spaces_obj['epoch']} spaces ({len(new_spaces_obj['spaces'])} spaces, added {len(new_spaces)})."
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
