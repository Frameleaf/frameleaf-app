"""Add a desktop runtime source to the model catalogue: every model it can run, and none that is not published.

    python3 machine-learning/scripts/twin_desktop_catalogue.py --source-revision <40-character commit> \\
        --qwen-identity <preprocessing_identity("qwen-gguf") of that commit>

Each profile of the newest desktop runtime is repeated for the new source, with the corrections below. The new
source must keep the ONNX preprocessing identity of the old one, so the model keys stay the same. Only the
description models, whose identity also covers the worker's own files, get new keys.

Every model file is compared with Hugging Face first. A profile whose repository, revision or checksum is not
there is left out, because a desktop could never download it. Nothing already in the catalogue changes.
"""

import argparse
import hashlib
import json
import urllib.error
import urllib.request
from pathlib import Path
from typing import Any

CATALOGUE = Path(__file__).resolve().parents[2] / "server" / "resources" / "desktop" / "model-catalogue.json"
TWIN_FROM = "efe40ba9722bc39d1bb79ebc7764197e60c8e5cf"
GIB = 1024**3
CPU, COREML = "CPUExecutionProvider", "CoreMLExecutionProvider"
# Runs from code alone, with no files to publish.
CODE_ONLY = {"scan-split"}
# Replaced by ONNX models the desktop worker runs without NVIDIA.
REPLACED = {"ddcolor", "rife-4.25", "RealESRGAN_x4plus", "lama-photo-repair"}
# The mask models need their configuration files, not only their weights.
WHOLE_REPOSITORY = {"frameleaf-florence2-sam2.1"}
# Graphics memory on a Mac. Generate: PyTorch's Apple backend has no 8-bit floats, so the 33 GB model only runs at
# full precision (FULL_PRECISION_VRAM_MB). Remove with shadows: `object_clear.UNIFIED_FLOOR_MB`.
MAC_FLOORS = {"qwen-image-2.1": 40_000 * 1024**2, "objectclear": 15_000 * 1024**2}
# name, workload, revision, files, providers, memory floor (peak measured on an M2 Max plus 25%), deadline.
# Smooth motion needs FFmpeg, which only the processor and CoreML runtimes carry. CoreML never finishes loading color.
NEW: list[tuple[str, str, str, list[str], list[str], float, int]] = [
    (
        "realesr-general-x4v3",
        "restoration-faithful",
        "a07796c26ae159d057a7d72c6e121c16acde4951",
        ["model.onnx"],
        [CPU, COREML],
        1,
        600,
    ),
    (
        "rife-4.25-onnx",
        "restoration-faithful",
        "0e63eb92b47c7d5752c64ff5ca9155020eee54b6",
        ["model.onnx"],
        [CPU, COREML],
        2.5,
        600,
    ),
    (
        "frameleaf-photo-repair",
        "photo-repair",
        "04667978da4703d885e8e6fcd954395110d19d5a",
        ["detection/model.onnx", "visual/model.onnx"],
        [CPU, COREML],
        1.5,
        600,
    ),
    (
        "ddcolor-onnx",
        "colourise",
        "ce0058897eb0d0c751f689c605a86f35a6ae5c9e",
        ["model.onnx"],
        [CPU],
        4,
        180,
    ),
]
IMAGE_FIXTURE = "f8356c8231c4f6eb7d78b92c965fb9a840f8904d1d180a6d72014e9cace75b8c"

Files = dict[str, tuple[str | None, int]]
_published: dict[tuple[str, str], Files | None] = {}


def published(name: str, revision: str) -> Files | None:
    """Each file of a published model as (SHA-256 or None for a small file, size), or None."""
    if (name, revision) not in _published:
        _published[name, revision] = None
        for owner in ("frameleaf", "immich-app"):
            url = f"https://huggingface.co/api/models/{owner}/{name}/tree/{revision}?recursive=true"
            try:
                with urllib.request.urlopen(url, timeout=30) as response:
                    listing = json.load(response)
            except urllib.error.HTTPError as error:
                if error.code in (401, 404):
                    continue
                raise
            _published[name, revision] = {
                item["path"]: (item.get("lfs", {}).get("oid"), item["size"])
                for item in listing
                if item["type"] == "file"
            }
            break
    return _published[name, revision]


def small_file(name: str, revision: str, path: str) -> str:
    url = f"https://huggingface.co/frameleaf/{name}/resolve/{revision}/{path}"
    with urllib.request.urlopen(url, timeout=60) as response:
        return hashlib.sha256(response.read()).hexdigest()


def is_published(profile: dict[str, Any], revisions: dict[str, str]) -> bool:
    for model in profile["spec"]["models"]:
        name = model["name"]
        if name in CODE_ONLY:
            continue
        # A language's text reader shares the detector of the base model, which has its own revision.
        own = name == profile["modelName"]
        files = published(name, profile["modelSnapshotRevision"] if own else revisions[name])
        if files is None:
            return False
        for path, digest in model["artifacts"].items():
            if path.startswith("models--"):
                continue
            found = files.get(path)
            if found is None or found[0] not in (None, digest) or found[1] != profile["artifactBytes"][path]:
                return False
    return True


def artifacts_of(name: str, revision: str, paths: list[str] | None) -> tuple[dict[str, str], dict[str, int]]:
    files = published(name, revision)
    if files is None:
        raise SystemExit(f"{name}@{revision} is not published")
    wanted = paths or [path for path in files if not path.startswith(".") and Path(path).name != "README.md"]
    ref = f"models--frameleaf--{name}/refs/main"
    hashes = {path: files[path][0] or small_file(name, revision, path) for path in wanted}
    hashes[ref] = hashlib.sha256(revision.encode()).hexdigest()
    sizes = {path: files[path][1] for path in wanted} | {ref: len(revision)}
    return dict(sorted(hashes.items())), dict(sorted(sizes.items()))


def rekey(profile: dict[str, Any]) -> None:
    spec = profile["spec"]
    identity = {key: spec[key] for key in ("protocolVersion", "entries", "models", "preprocessingSha256")}
    text = json.dumps(identity, sort_keys=True, separators=(",", ":"), ensure_ascii=False)
    profile["modelKey"] = spec["modelKey"] = f"{profile['workload']}:{hashlib.sha256(text.encode()).hexdigest()}"


def twins(catalogue: dict[str, Any], source: str, qwen_identity: str) -> tuple[list[dict[str, Any]], set[str]]:
    made, left_out = [], set()
    originals = [profile for profile in catalogue["profiles"] if profile["runtimeSourceRevision"] == TWIN_FROM]
    revisions = {profile["modelName"]: profile["modelSnapshotRevision"] for profile in originals}
    for original in originals:
        name = original["modelName"]
        if name in REPLACED or not is_published(original, revisions):
            left_out.add(name)
            continue
        profile = json.loads(json.dumps(original))
        profile["runtimeSourceRevision"] = source
        spec = profile["spec"]
        before = profile["modelKey"]
        rekey(profile)
        if profile["modelKey"] != before:
            raise SystemExit(f"{name}: this script computes another key than the catalogue has")
        if spec.get("engine") == "qwen-gguf":
            spec["preprocessingSha256"] = qwen_identity
        if name in WHOLE_REPOSITORY:
            hashes, sizes = artifacts_of(name, profile["modelSnapshotRevision"], None)
            spec["models"][0]["artifacts"], profile["artifactBytes"] = hashes, sizes
        if spec["provider"] == "ProGpuMps" and name in MAC_FLOORS:
            spec["minMemoryBytes"] = MAC_FLOORS[name]
        rekey(profile)
        made.append(profile)
    identity = next(p["spec"]["preprocessingSha256"] for p in made if p["spec"].get("engine") == "onnx")
    for name, workload, revision, paths, providers, floor, deadline in NEW:
        hashes, sizes = artifacts_of(name, revision, paths)
        for provider in providers:
            spec = {
                "protocolVersion": 3,
                "modelKey": "",
                "provider": provider,
                "models": [{"name": name, "task": workload, "type": "restoration", "artifacts": hashes}],
                "entries": {workload: {"restoration": {"modelName": name, "options": {}}}},
                "preprocessingSha256": identity,
                "fixtureFile": "fixture.png",
                "fixtureKind": "image",
                "fixtureSha256": IMAGE_FIXTURE,
                "expectedOutput": {workload: {"ok": True}},
                "minMemoryBytes": int(floor * GIB),
                "deadlineSeconds": deadline,
                "engine": "onnx",
            }
            profile = {
                "modelKey": "",
                "modelName": name,
                "workload": workload,
                "runtimeSourceRevision": source,
                "modelSnapshotRevision": revision,
                "spec": spec,
                "artifactBytes": sizes,
            }
            rekey(profile)
            made.append(profile)
    return made, left_out


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--source-revision", required=True)
    parser.add_argument("--qwen-identity", required=True)
    args = parser.parse_args()
    catalogue = json.loads(CATALOGUE.read_text(encoding="utf-8"))
    if any(profile["runtimeSourceRevision"] == args.source_revision for profile in catalogue["profiles"]):
        raise SystemExit("The catalogue already has this source")
    made, left_out = twins(catalogue, args.source_revision, args.qwen_identity)
    catalogue["profiles"] += made
    catalogue["epoch"] += 1
    CATALOGUE.write_text(json.dumps(catalogue, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
    print(f"epoch {catalogue['epoch']}: {len(made)} profiles added; left out: {', '.join(sorted(left_out))}")


if __name__ == "__main__":
    main()
