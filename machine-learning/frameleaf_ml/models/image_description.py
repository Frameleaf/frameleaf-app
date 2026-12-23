from __future__ import annotations

import hashlib
import json
import os
import re
import shutil
import threading
import time
import unicodedata
from collections.abc import Callable, Iterable
from functools import cache
from hashlib import sha256
from importlib import import_module
from importlib.util import find_spec
from io import BytesIO
from pathlib import Path
from typing import Any, cast
from urllib.parse import urlsplit

import numpy as np
import orjson
from huggingface_hub import snapshot_download
from PIL import Image

from frameleaf_ml.config import (
    HUGGING_FACE_HOST,
    log,
    model_repository_url,
    model_source,
    model_source_token,
    model_source_url,
    settings,
)
from frameleaf_ml.models.assistant_planner import LlamaServer, _llama_gpu_devices
from frameleaf_ml.models.base import MODEL_SOURCE_ORG, InferenceModel, ModelRuntimeUnavailable, ModelUnavailableError
from frameleaf_ml.models.florence_manifest import florence_manifest, verify_florence_snapshot
from frameleaf_ml.models.hub_trust import check_repository_trust
from frameleaf_ml.schemas import ImageDescriptionAcceleration, ModelTask, ModelType

# KEEP IN SYNC WITH: server/src/services/prompt-assembler.service.ts (JSON_SCHEMA_BLOCK)
IMAGE_DESCRIPTION_PROMPT = """You are generating a concise searchable image record from computer vision outputs.

Use only visible evidence from the image. If estimating age, use broad apparent age groups only,
such as baby, child, teenager, young adult, adult, older adult, or unknown.

Return valid JSON with this schema:

{
  "description": "Two or three factual sentences about the main subject, activity, environment, and visible objects.",
  "people": [
    {
      "count": 1,
      "apparent_age_group": "adult | young adult | teenager | child | older adult | unknown",
      "activity": "visible activity",
      "confidence": "low | medium | high"
    }
  ],
  "environment": "indoor office, outdoor street, kitchen, store, vehicle interior, etc.",
  "objects": ["object1", "object2", "object3"],
  "visible_text": ["text visible in image, if any"],
  "context": "brief inferred context, only if visually supported",
  "tags": ["tag1", "tag2", "tag3"],
  "safety": {
    "is_nsfw_likely": false,
    "confidence": "low | medium | high",
    "indicators": ["visible adult nudity, sexual activity, restraint, etc."],
    "reason": "brief visual evidence for the NSFW assessment"
  },
  "medical": {
    "is_medical_likely": false,
    "confidence": "low | medium | high",
    "indicators": ["visible medical setting, device, object, or body state"],
    "reason": "brief visual evidence for the medical assessment"
  }
}

Rules:
- Return only JSON. Do not wrap the response in markdown or explanatory text.
- Keep the description factual, searchable, and user-friendly. Never put raw JSON or schema text in the description.
- Prefer concrete nouns over vague adjectives.
- Include brands, signage, screens, documents, uniforms, tools, vehicles, animals, food, and landmarks only when
  visible.
- Use 8 to 20 tags.
- Tags should be lowercase, short, and useful for search.
- Preserve uncertainty in people fields when needed, including values like "young adult | adult".
- If visible evidence supports adult nudity or sexual content, say so factually with terms like naked, nudity,
  exposed genitals, bare buttocks, sexual activity, restraint, bondage, or sex toy. Do not treat bare chest, bed,
  swimwear, underwear, or ambiguous partial clothing as explicit by itself.
- If visible evidence supports a medical context, describe visible items such as hospital room, exam table, IV line,
  bandage, cast, wound, prescription bottle, pill organizer, syringe, medical monitor, wheelchair, crutches, x-ray,
  ultrasound, lab result, or medical paperwork. Do not infer diagnoses, procedures, pregnancy, disability,
  medication names, or medical conditions unless plainly visible as generic text or objects.
- Avoid moralizing language.
"""

NSFW_PROMPT_SUFFIX = """
The dedicated NSFW classifier flagged this image. Re-check the image visually. If visible evidence supports it,
include specific factual NSFW reasons in the description, tags, and safety.indicators, such as nudity, naked,
exposed genitals, bare buttocks, sexual activity, sex toy, restraint, bondage, explicit, or nsfw. If apparent age is
uncertain around NSFW content, use conservative tags such as nsfw_review rather than explicit age claims.
"""

# Curated VLM presets for `imageDescription.modelName`.
# - The first column is the model name an admin sets in config; on OpenVINO it
#   transparently resolves to the pre-quantized int4/int8 build below.
# - CUDA installs use the HF model name directly (left column).
#
# Supported families (loader compatibility): Qwen2.5-VL, Phi-3-vision,
# Phi-3.5-vision, Florence-2, and the llama.cpp models of LLAMA_MODELS below
# (Qwen3.5-4B). Models outside these families will not load.
OPENVINO_MODEL_ALIASES = {
    # Phi family
    "microsoft/Phi-3-vision-128k-instruct": "OpenVINO/Phi-3-vision-128k-instruct-int4-ov",
    "microsoft/Phi-3.5-vision-instruct": "OpenVINO/Phi-3.5-vision-instruct-int4-ov",
    # Qwen2.5-VL family (size scales quality and VRAM)
    "Qwen/Qwen2.5-VL-3B-Instruct": "llmware/qwen2.5-vl-3b-ov",
    "Qwen/Qwen2.5-VL-7B-Instruct": "llmware/qwen2.5-vl-7b-ov",
}
OPENVINO_GENAI_MISSING = "openvino-genai is required for image description models"
# Models that run as a GGUF with a vision projector through the image's llama-server, on the GPU it can
# use or else on the processor (FL-2374). Files come from `frameleaf/<repository>` on the model source,
# each pinned by SHA-256; no acceleration setting applies to them.
LLAMA_MODELS: dict[str, dict[str, Any]] = {
    entry["name"]: entry
    for entry in json.loads(Path(__file__).with_name("image-description-llama-models.json").read_text())
}
LLAMA_MISSING = "This worker has no llama.cpp runtime"
# One image, with a whole structured record to write: seconds on a GPU, minutes on a processor.
LLAMA_GPU_SECONDS = 60
LLAMA_CPU_SECONDS = 240
LLAMA_MAX_IMAGE_EDGE = 512
LLAMA_MAX_OUTPUT_TOKENS = 768
# Hub owners whose repositories this task downloads without further consent: the curated families
# above. Any other repository must be listed in TRUSTED_CUSTOM_MODELS_SETTING (models/hub_trust.py).
TRUSTED_MODEL_OWNERS = frozenset({"microsoft", "Qwen", "OpenVINO", "llmware"})
TRUSTED_CUSTOM_MODELS_SETTING = "MACHINE_LEARNING_IMAGE_DESCRIPTION__TRUSTED_CUSTOM_MODELS"
# The files the loaders read: configs, tokenizers and chat templates, safetensors weights for
# transformers, OpenVINO IR for GenAI. Nothing else in a repository is fetched; in particular no
# pickled weights. Explicitly trusted custom Florence repositories also need their Python.
MODEL_FILE_PATTERNS = [
    "*.json",
    "*.txt",
    "*.model",
    "*.jinja",
    "*.tiktoken",
    "*.safetensors",
    "*.xml",
    "openvino_*.bin",
]
# After an OpenVINO dimension failure the instance runs on the CPU; this long after, its cache entry
# is dropped so a request loads it on the configured device again (observability and recovery
# without reloading a multi-gigabyte model on every request).
FALLBACK_RELOAD_S = 300.0


@cache
def openvino_genai_importable() -> bool:
    """Whether OpenVINO GenAI really imports here (it can be found yet fail to load), probed once."""
    try:
        import_module("openvino_genai")
    except ImportError:
        return False
    return True


DEFAULT_OPENVINO_MAX_IMAGE_EDGE = 512
DEFAULT_TORCH_MAX_IMAGE_EDGE = 512
# Multi-billion-parameter CPU FP32 VLMs (e.g. Qwen2.5-VL-3B/7B) exceed 6 GiB RSS at load;
# refuse cleanly in tight cgroup containers so the server steps down to Florence instead of OOMing.
MIN_CPU_LARGE_VLM_MEMORY_BYTES = 6 * 1024**3
PHI_OPENVINO_IMAGE_TAG = "<|image_1|>"
QWEN_OPENVINO_IMAGE_TAG = "<|vision_start|><|image_pad|><|vision_end|>"

# Words that never make a useful tag on their own (FL-659). Descriptions are
# prose, so splitting them into words yields pronouns, prepositions, numbers,
# colours, positions and describing verbs ("her", "behind", "four", "white",
# "front", "wearing", "image"). Keep nouns: "dog", "beach", "table", "car".
# Mirrored in server/src/utils/description-tag-stop-words.ts, which removes filler tags made
# before this list (FL-667); a server test fails when the two copies differ.
TAG_STOP_WORDS = frozenset(
    {
        # articles, conjunctions, determiners, quantifiers
        *"the and but nor yet for are was were has had have been being does did not also than then".split(),
        *"this that these those there here what which who whom whose when where while why how".split(),
        *"all any each every both either neither few many much more most other others another some such".split(),
        *"only own same just very too quite rather really almost nearly mostly mainly partly several".split(),
        *"its it's one ones none nothing something someone somebody anything anyone everything everyone".split(),
        # pronouns
        *"you your yours she her hers him his they them their theirs our ours ourselves themselves".split(),
        *"himself herself itself yourself myself".split(),
        # prepositions and positions
        *"about above across after against along alongside amid among around atop before behind below".split(),
        *"beneath beside besides between beyond by down during except from inside into near nearby".split(),
        *"off onto out outside over past per since through throughout toward towards under underneath".split(),
        *"until upon via with within without top bottom front back side sides left right middle center".split(),
        *"centre corner edge foreground background distance upper lower far close away together".split(),
        # numbers and counting words
        *"two three four five six seven eight nine ten eleven twelve twenty thirty hundred thousand".split(),
        *"first second third fourth fifth last single double pair couple group number".split(),
        # colours and plain adjectives
        *"white black grey gray red blue green yellow orange purple pink brown beige gold silver".split(),
        *"dark light bright colorful colourful large small big little tall short long wide old new".split(),
        *"young various different several visible clear blurry full empty other".split(),
        # describing verbs and photo-framing words
        *"can could will would should may might must shall appears appear appearing seems seem".split(),
        *"wearing standing sitting holding looking showing shown seen looks wears holds stands sits".split(),
        *"shows depicts depicting featuring features captured taken placed located visible displayed".split(),
        *"image images photo photos photograph picture pictures shot scene view frame closeup close-up".split(),
        *"overall likely possibly perhaps something like looks kind type part parts area areas".split(),
    }
)
TAG_MIN_LENGTH = 3
TAG_LIMIT = 20


def _label_tag(label: str) -> str | None:
    """A detector label as one tag: it already names a thing, so only its form is checked."""
    tag = re.sub(r"-+", "-", re.sub(r"[^a-z0-9_-]+", "-", label.lower().strip())).strip("-")
    if len(tag) < TAG_MIN_LENGTH or any(char.isdigit() for char in tag):
        return None
    return tag


def _word_tag(word: str) -> str | None:
    """A word of free text as a tag, or None for filler, numbers and contractions."""
    word = word.strip("'_-")
    if word.endswith("'s"):
        word = word[:-2]
    # A contraction ("don't", "they're") or any word with a digit ("3d-rendering", "a4") is never a tag.
    if "'" in word or any(char.isdigit() for char in word):
        return None
    tag = re.sub(r"-+", "-", re.sub(r"[^a-z0-9_-]+", "-", word)).strip("-")
    if len(tag) < TAG_MIN_LENGTH or tag in TAG_STOP_WORDS:
        return None
    return tag


def tags_from_text(text: str, labels: Iterable[str] = ()) -> list[str]:
    """
    Searchable tags: detector `labels` first (kept whole, even when a label is also a colour such as
    "orange"), then single words of free text without filler words, numbers or duplicates.
    """
    candidates = [_label_tag(label) for label in labels]
    # Whole words only, so a digit anywhere in a word drops the word rather than leaving a fragment.
    candidates += [_word_tag(word) for word in re.findall(r"[a-z0-9][a-z0-9_'-]*", text.lower())]
    tags: list[str] = []
    for tag in candidates:
        if tag and tag not in tags:
            tags.append(tag)
            if len(tags) >= TAG_LIMIT:
                break
    return tags


NSFW_TAGS = {
    "adult-nudity",
    "bare-buttocks",
    "bondage",
    "explicit",
    "exposed-genitals",
    "naked",
    "nsfw",
    "nudity",
    "restraint",
    "sex-toy",
    "sexual-activity",
}
MEDICAL_TAGS = {
    "bandage",
    "cast",
    "crutches",
    "exam-table",
    "hospital",
    "iv-line",
    "lab-result",
    "medical",
    "medical-monitor",
    "medical-paperwork",
    "mobility-aid",
    "pill-organizer",
    "prescription",
    "syringe",
    "ultrasound",
    "wheelchair",
    "wound",
    "x-ray",
}

# The acknowledgement generator reads these public setting names.
FLORENCE_MODEL_NAMES = {
    "microsoft/Florence-2-base",
    "microsoft/Florence-2-base-ft",
    "microsoft/Florence-2-large",
    "microsoft/Florence-2-large-ft",
}

# NOTE: Person/face names never reach the ML side as standalone strings —
# the server (see ``server/src/services/prompt-assembler.service.ts``)
# performs the primary sanitization and emits a fully-assembled
# ``external_prompt`` that already contains the name bullets. The ML-side
# defense in depth lives in ``_strip_dangerous_control_chars`` below,
# applied to the entire ``external_prompt`` in ``_make_prompt``. A
# ``_sanitize_prompt_name`` helper that took a bare name was removed
# because no predict path receives a bare name on this side.

# Whitelist of control characters preserved in the assembled prompt: tab,
# newline, carriage return. The server's prompt assembler emits these
# legitimately for layout/structure.
_ALLOWED_CONTROL_CHARS = frozenset({"\t", "\n", "\r"})

# Legacy-cache warning is deduplicated per (model_name × base path) so we
# don't spam the log on every cache miss / model_cache.get. See
# _cache_dir_default below.
_legacy_cache_warned: set[Path] = set()
_legacy_cache_warned_lock = threading.Lock()


def _strip_dangerous_control_chars(text: str) -> str:
    """Remove non-printable / format-class characters from a prompt string,
    preserving only the structural whitespace the server's prompt assembler
    uses. Format-class (Cf) characters like zero-width joiners and BOMs are
    always stripped — they are a known prompt-injection vector and have no
    legitimate use in a VLM prompt.
    """
    if not text:
        return text
    out: list[str] = []
    for ch in text:
        if ch in _ALLOWED_CONTROL_CHARS:
            out.append(ch)
            continue
        category = unicodedata.category(ch)
        if category in {"Cc", "Cf"}:
            # Drop NUL, escape sequences, ZWJ, BOM, …
            continue
        out.append(ch)
    return "".join(out)


def llama_manifest(model_name: str) -> dict[str, Any] | None:
    """The pinned llama.cpp build of a description model, when it has one."""
    return LLAMA_MODELS.get(model_name)


def _file_sha256(file: Path) -> str:
    with file.open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()


def _signal_schema(boolean_key: str) -> dict[str, Any]:
    from frameleaf_ml.native_qwen import SAFE_STRING_PATTERN

    text = {"type": "string", "pattern": SAFE_STRING_PATTERN}
    return {
        "type": "object",
        "properties": {
            boolean_key: {"type": "boolean"},
            "confidence": {"type": "string", "enum": ["low", "medium", "high"]},
            "indicators": {"type": "array", "items": {**text, "maxLength": 100}},
            "reason": {**text, "maxLength": 300},
        },
        "required": [boolean_key, "confidence", "indicators", "reason"],
        "additionalProperties": False,
    }


class ImageDescriptionModel(InferenceModel):
    depends = []
    identity = (ModelType.VISUAL, ModelTask.IMAGE_DESCRIPTION)

    def __init__(self, model_name: str, **model_kwargs: Any) -> None:
        self.requested_acceleration = self._acceleration(model_kwargs.get("acceleration"))
        self.acceleration = self._resolve_acceleration(self.requested_acceleration)
        self.hf_model_name = self._model_name_for_acceleration(model_name, self.acceleration)
        self.device = str(model_kwargs.get("device", "AUTO") or "AUTO")
        # A single lock guards both swap-to-CPU on dimension failure AND each
        # OpenVINO generate(). A long-running generate on one thread will hold
        # the lock during the swap on another, which is the desired behavior:
        # we never want a swap concurrent with an in-flight generate. Do not
        # split this lock without re-validating the concurrent-CPU-fallback
        # invariants exercised in test_concurrent_cpu_fallback_does_not_spuriously_raise.
        self._openvino_lock = threading.Lock()
        # Mirror the OpenVINO inference serialization on the CUDA path. The
        # shared transformers model object is not safe for concurrent
        # `.generate()` calls — KV cache + tokenizer state races produce both
        # RuntimeErrors and silent caption swaps between requests. Single-flight
        # per-model instance is the right default for GPU-bound work.
        self._cuda_lock = threading.Lock()
        # llama-server answers one request at a time; waiting here keeps the wait out of the request's timeout.
        self._llama_lock = threading.Lock()
        super().__init__(model_name, **model_kwargs)

    @property
    def _cache_dir_default(self) -> Path:
        # Keep exact repository identity: clean_name drops owners and dots, allowing cache poisoning.
        root = settings.cache_folder / self.model_task.value
        base = root / "repositories" / sha256(self.hf_model_name.encode()).hexdigest()
        scoped = base / ("llamacpp" if llama_manifest(self.hf_model_name) else str(self.acceleration))
        legacy = root / self.model_name
        if legacy.exists():
            with _legacy_cache_warned_lock:
                already_warned = legacy in _legacy_cache_warned
                if not already_warned:
                    _legacy_cache_warned.add(legacy)
            if not already_warned:
                log.warning(
                    f"Legacy image-description cache detected at {legacy}. "
                    f"New runs will populate {scoped}. The old directory can be removed manually."
                )
        return scoped

    def predict(self, *inputs: Any, **model_kwargs: Any) -> Any:
        self.load()
        if model_kwargs:
            self.configure(**model_kwargs)
        result = self._predict(
            *inputs,
            nsfw=model_kwargs.get("nsfw"),
            external_prompt=model_kwargs.get("external_prompt"),
        )
        # FL-427: the device that actually ran it, after any CPU retry, so the server's benchmark
        # reports it instead of guessing from the GPUs present. "AUTO" means OpenVINO chose and did not say.
        return {**result, "device": self._execution_device()}

    def _execution_device(self) -> str:
        session = getattr(self, "session", None)
        return str(session["device"]) if isinstance(session, dict) else self.device

    def missing_runtime(self) -> str | None:
        # Florence runs on torch, which the CPU and CUDA images ship. Every other family runs through
        # OpenVINO GenAI unless CUDA was chosen, and only the OpenVINO image installs it (FL-676).
        if florence_manifest(self.hf_model_name):
            return None
        if llama_manifest(self.hf_model_name):
            # Only the x86-64 images ship llama-server. Refuse before the download, so the server steps down.
            if shutil.which("llama-server") is None:
                return LLAMA_MISSING
            return None if self._llama_uses_gpu() else self._low_cpu_memory()
        if self.acceleration == ImageDescriptionAcceleration.OPENVINO:
            if find_spec("openvino_genai") is None or not openvino_genai_importable():
                return OPENVINO_GENAI_MISSING
            return None
        if not self._is_florence_model():
            requested = self.device.strip()
            normalized = requested.lower()
            resolves_to_cpu = (
                normalized == "cpu"
                or normalized.startswith("cpu:")
                or (requested.upper() in {"", "AUTO", "GPU"} and not self._cuda_available())
            )
            if resolves_to_cpu:
                from frameleaf_ml.container_resources import container_resources

                memory = container_resources()["memoryBytes"]
                if memory["status"] == "limited" and memory["value"] is not None and int(memory["value"]) < 6 * 1024**3:
                    return (
                        f"Container memory limit ({int(memory['value']) // (1024**2)} MiB) is too low to load "
                        f"'{self.hf_model_name}' on CPU without risking OOM."
                    )
        return None

    def configure(self, **kwargs: Any) -> None:
        if "acceleration" in kwargs:
            acceleration = self._resolve_acceleration(self._acceleration(kwargs["acceleration"]))
            if acceleration != self.acceleration:
                log.warning("Ignoring image description acceleration change until the model is reloaded.")
        if "device" in kwargs:
            device = str(kwargs["device"] or "AUTO")
            if device != self.device:
                log.warning("Ignoring image description device change until the model is reloaded.")

    def _low_cpu_memory(self) -> str | None:
        from frameleaf_ml.container_resources import container_resources

        memory = container_resources()["memoryBytes"]
        if (
            memory["status"] == "limited"
            and memory["value"] is not None
            and int(memory["value"]) < MIN_CPU_LARGE_VLM_MEMORY_BYTES
        ):
            return (
                f"Container memory limit ({int(memory['value']) // (1024**2)} MiB) is too low to load "
                f"'{self.hf_model_name}' on CPU without risking OOM."
            )
        return None

    def _llama_uses_gpu(self) -> bool:
        cpu_requested = self.device.strip().lower().split(":", 1)[0] == "cpu"
        return not cpu_requested and bool(_llama_gpu_devices())

    def _download_llama(self, manifest: dict[str, Any]) -> None:
        if reason := self.missing_runtime():
            raise ModelRuntimeUnavailable(reason)
        repo_id = f"{MODEL_SOURCE_ORG}/{manifest['repository']}"
        files: dict[str, str] = manifest["files"]
        # only the pinned files, each checked before anything loads it
        self._download_from_source(manifest["repository"], revision=manifest["revision"], allow_patterns=list(files))
        for path, expected in files.items():
            file = self.cache_dir / path
            if not file.is_file():
                raise self._unavailable(repo_id, model_source_url(), reason=f"has no {path}")
            if _file_sha256(file) != expected:
                file.unlink()
                raise self._unavailable(repo_id, model_source_url(), reason=f"failed the checksum of {path}")

    def _load_llama(self, manifest: dict[str, Any]) -> dict[str, Any]:
        if reason := self.missing_runtime():
            raise ModelRuntimeUnavailable(reason)
        # llama-server is handed these two files by path and reads nothing else in the cache (the download
        # leaves its own bookkeeping beside them), so they are what must match the pins.
        try:
            for path, expected in manifest["files"].items():
                file = self.cache_dir / path
                if any(part.is_symlink() for part in (self.cache_dir, file.parent, file)):
                    raise ModelUnavailableError("Image description cache does not match the pinned files")
                if _file_sha256(file) != expected:
                    raise ModelUnavailableError("Image description cache does not match the pinned files")
        except OSError as error:
            raise ModelUnavailableError("Could not read the image description cache") from error
        gpu = self._llama_uses_gpu()
        binary = cast(str, shutil.which("llama-server"))
        log.info(f"Loading image description model '{self.hf_model_name}' with llama.cpp on {'GPU' if gpu else 'CPU'}")
        server = LlamaServer(
            binary, self.cache_dir / "visual/model.gguf", projector=self.cache_dir / "visual/mmproj.gguf", gpu=gpu
        )
        return {"server": server, "device": "GPU" if gpu else "CPU"}

    def _predict_llama(
        self, image: Image.Image, nsfw: Any = None, external_prompt: str | None = None
    ) -> dict[str, Any]:
        # The request Frameleaf Desktop sends this model, so both write the same record.
        from frameleaf_ml.native_qwen import request_body

        rgb = image.convert("RGB")
        if max(rgb.size) > LLAMA_MAX_IMAGE_EDGE:
            rgb.thumbnail((LLAMA_MAX_IMAGE_EDGE, LLAMA_MAX_IMAGE_EDGE), Image.Resampling.LANCZOS)
        jpeg = BytesIO()
        rgb.save(jpeg, "JPEG", quality=90)
        prompt = self._make_prompt(nsfw, external_prompt) or IMAGE_DESCRIPTION_PROMPT
        body = request_body(jpeg.getvalue(), {"external_prompt": prompt})
        # Desktop's record has no safety or medical signal; the prompt here asks for both.
        schema = body["response_format"]["json_schema"]["schema"]
        schema["properties"]["safety"] = _signal_schema("is_nsfw_likely")
        schema["properties"]["medical"] = _signal_schema("is_medical_likely")
        schema["required"] = [*schema["required"], "safety", "medical"]
        body["max_tokens"] = LLAMA_MAX_OUTPUT_TOKENS
        session = cast(dict[str, Any], self.session)
        seconds = LLAMA_GPU_SECONDS if session["device"] == "GPU" else LLAMA_CPU_SECONDS
        with self._llama_lock:
            text = session["server"].chat(body, timeout=seconds)
        return self._normalize_response(text)

    def _download(self) -> None:
        if manifest := llama_manifest(self.hf_model_name):
            self._download_llama(manifest)
            return
        if manifest := florence_manifest(self.hf_model_name):
            endpoint, source = model_source()
            # Preserve this path's public Hub source until an administrator selects a mirror.
            if source == "default":
                endpoint = "https://huggingface.co"
            repo = (
                manifest["repository"]
                if urlsplit(endpoint).hostname == HUGGING_FACE_HOST
                else manifest["mirrorRepository"]
            )
            snapshot_download(
                repo,
                revision=manifest["revision"],
                allow_patterns=list(manifest["files"]),
                cache_dir=self.cache_dir,
                local_dir=self.model_path,
                endpoint=endpoint,
                token=model_source_token(endpoint),
            )
            verify_florence_snapshot(self.model_path, manifest)
            return
        # The CPU image has no OpenVINO GenAI: fail before downloading gigabytes it can't load, so the
        # server moves straight on to its Florence fallback, which runs on the CPU image's torch.
        if reason := self.missing_runtime():
            raise ModelRuntimeUnavailable(reason)
        self._check_custom_florence_trust()
        check_repository_trust(
            self.hf_model_name,
            owners=TRUSTED_MODEL_OWNERS,
            trusted=settings.image_description.trusted_custom_models,
            setting=TRUSTED_CUSTOM_MODELS_SETTING,
        )
        endpoint = model_repository_url()
        snapshot_download(
            self.hf_model_name,
            allow_patterns=MODEL_FILE_PATTERNS + (["*.py"] if self._is_florence_model() else []),
            cache_dir=self.cache_dir,
            local_dir=self.cache_dir,
            endpoint=endpoint,
            token=model_source_token(endpoint),
        )

    def _load(self) -> Any:
        if manifest := llama_manifest(self.hf_model_name):
            return self._load_llama(manifest)
        if self.acceleration == ImageDescriptionAcceleration.CUDA or florence_manifest(self.hf_model_name):
            return self._load_cuda()

        return self._load_openvino(self.device)

    def _load_openvino(self, device: str) -> Any:
        try:
            import openvino_genai
        except ImportError as error:
            raise ModelRuntimeUnavailable(OPENVINO_GENAI_MISSING) from error

        return openvino_genai.VLMPipeline(str(self.cache_dir), device)

    def _predict(self, image: Image.Image, **model_kwargs: Any) -> dict[str, Any]:
        nsfw = model_kwargs.get("nsfw")
        external_prompt = model_kwargs.get("external_prompt")
        if llama_manifest(self.hf_model_name):
            return self._predict_llama(image, nsfw, external_prompt)
        if self.acceleration == ImageDescriptionAcceleration.CUDA or florence_manifest(self.hf_model_name):
            return self._predict_cuda(image, nsfw, external_prompt)

        prompt = self._make_openvino_prompt(nsfw, external_prompt)
        images = [self._to_openvino_tensor(image)]
        try:
            result = self._generate_openvino(prompt, images)
        except RuntimeError as error:
            if not self._is_openvino_dimension_error(error):
                raise
            with self._openvino_lock:
                if self.device.upper() != "CPU":
                    log.warning(
                        "OpenVINO image description failed on device "
                        f"'{self.device}' with '{error}'. Retrying image description on CPU."
                    )
                    self.session = self._load_openvino("CPU")
                    self.device = "CPU"
                    # The ModelCache key still names the configured device while this instance runs
                    # on the CPU. The cache drops the entry once this passes (models/cache.py), so a
                    # later request loads the model on the configured device again; until then the
                    # answers report the CPU as their device.
                    self.evict_at = time.monotonic() + FALLBACK_RELOAD_S
            result = self._generate_openvino(prompt, images)

        text = self._result_text(result)
        return self._normalize_response(text)

    def _generate_openvino(self, prompt: str, images: list[Any]) -> Any:
        with self._openvino_lock:
            session = cast(Any, self.session)
            return session.generate(
                prompt,
                images=images,
                generation_config=self._generation_config(),
            )

    def _is_openvino_dimension_error(self, error: RuntimeError) -> bool:
        return "accessing out-of-range dimension" in str(error).lower()

    def _load_cuda(self) -> dict[str, Any]:
        manifest = florence_manifest(self.hf_model_name)
        if manifest:
            verify_florence_snapshot(self.model_path, manifest)
        else:
            self._check_custom_florence_trust()
        try:
            import torch
            from transformers import (
                AutoModelForCausalLM,
                AutoModelForImageTextToText,
                AutoProcessor,
                Florence2ForConditionalGeneration,
                Florence2Processor,
            )
        except ImportError as error:
            raise ImportError(
                "torch and transformers are required for CUDA image description models. "
                "Use the CUDA machine-learning image/extra."
            ) from error

        device = self._torch_device(torch)
        device_type = torch.device(device).type if hasattr(torch, "device") else str(device).split(":", 1)[0].lower()
        if device_type == "cpu" and not self._is_florence_model():
            # Local imports keep _load_cuda self-contained for isolated AST boundary tests.
            from frameleaf_ml.container_resources import container_resources
            from frameleaf_ml.models.base import ModelRuntimeUnavailable as RuntimeUnavailable

            memory = container_resources()["memoryBytes"]
            if memory["status"] == "limited" and memory["value"] is not None and int(memory["value"]) < 6 * 1024**3:
                raise RuntimeUnavailable(
                    f"Container memory limit ({int(memory['value']) // (1024**2)} MiB) is too low to load "
                    f"'{self.hf_model_name}' on CPU without risking OOM."
                )
        torch_dtype = torch.float16 if str(device).startswith("cuda") else torch.float32
        trust_remote_code = self._is_florence_model() and manifest is None
        # AutoProcessor's dynamic factory is unannotated in Transformers 5.x.
        load_processor = cast(
            Callable[..., Any], Florence2Processor.from_pretrained if manifest else AutoProcessor.from_pretrained
        )
        processor = load_processor(str(self.model_path), trust_remote_code=trust_remote_code, local_files_only=True)

        model: Any
        if manifest:
            model = Florence2ForConditionalGeneration.from_pretrained(
                str(self.model_path),
                dtype=torch_dtype,
                use_safetensors=True,
                trust_remote_code=False,
                local_files_only=True,
            )
        elif self._is_florence_model():
            model = AutoModelForCausalLM.from_pretrained(
                str(self.cache_dir),
                torch_dtype=torch_dtype,
                trust_remote_code=trust_remote_code,
                local_files_only=True,
            )
        else:
            # AutoModelForImageTextToText dispatches to the right vision-LM class
            # via the model's config.json. Works for the full Qwen2.5-VL family
            # (3B/7B/32B/72B) and Qwen3-VL (e.g. 30B-A3B MoE) without hard-coding
            # a single Conditional Generation class. Replaces AutoModelForVision2Seq
            # which was removed in transformers 5.x.
            model = AutoModelForImageTextToText.from_pretrained(
                str(self.cache_dir),
                torch_dtype="auto",
                # Only safetensors are downloaded; never fall back to pickled weights left in a cache.
                use_safetensors=True,
                local_files_only=True,
            )

        # Move the loaded instance in place; the decorated .to return annotation is unreliable.
        cast(Callable[[str], object], getattr(model, "to"))(device)
        cast(Callable[[], object], getattr(model, "eval"))()
        return {"model": model, "processor": processor, "device": device, "torch": torch, "torch_dtype": torch_dtype}

    def _check_custom_florence_trust(self) -> None:
        if (
            self._is_florence_model()
            and florence_manifest(self.hf_model_name) is None
            and self.hf_model_name not in settings.image_description.trusted_custom_models
        ):
            raise ModelUnavailableError(
                "Custom Florence models execute repository Python. A worker administrator must explicitly "
                "allow this model in MACHINE_LEARNING_IMAGE_DESCRIPTION__TRUSTED_CUSTOM_MODELS "
                "and confine the worker before loading it."
            )

    def _predict_cuda(self, image: Image.Image, nsfw: Any = None, external_prompt: str | None = None) -> dict[str, Any]:
        if self._is_florence_model():
            # Florence uses task tokens, not prompts. external_prompt is ignored intentionally.
            return self._predict_florence(image)
        return self._predict_qwen(image, nsfw, external_prompt)

    def _is_florence_model(self) -> bool:
        """Keep built-in aliases and deliberately trusted custom Florence models on the task-token path."""
        return "florence-2" in self.hf_model_name.lower()

    def _predict_qwen(self, image: Image.Image, nsfw: Any = None, external_prompt: str | None = None) -> dict[str, Any]:
        prompt = self._make_prompt(nsfw, external_prompt)
        session = cast(dict[str, Any], self.session)
        model = session["model"]
        processor = session["processor"]
        device = session["device"]
        torch = session["torch"]
        rgb = image.convert("RGB")
        max_image_edge = self._torch_max_image_edge()
        if max(rgb.size) > max_image_edge:
            original_size = rgb.size
            rgb.thumbnail((max_image_edge, max_image_edge), Image.Resampling.LANCZOS)
            log.info(f"Resized PyTorch image description input from {original_size} to {rgb.size}.")
        messages = [
            {
                "role": "user",
                "content": [
                    {"type": "image", "image": rgb},
                    {"type": "text", "text": prompt},
                ],
            }
        ]
        text = processor.apply_chat_template(messages, tokenize=False, add_generation_prompt=True)

        try:
            from qwen_vl_utils import process_vision_info

            image_inputs, video_inputs = process_vision_info(messages)
            inputs = processor(
                text=[text],
                images=image_inputs,
                videos=video_inputs,
                padding=True,
                return_tensors="pt",
            )
        except ImportError:
            inputs = processor(text=[text], images=[rgb], padding=True, return_tensors="pt")

        inputs = inputs.to(device)
        # Serialize CUDA generate() calls per model instance. The shared
        # transformers model object is not safe for concurrent generates —
        # KV cache + tokenizer state races produce both RuntimeErrors and
        # silent caption swaps. Mirrors the OpenVINO _openvino_lock fix.
        with self._cuda_lock, torch.inference_mode():
            generated_ids = model.generate(**inputs, max_new_tokens=768, do_sample=False)
        generated_ids = [output_ids[len(input_ids) :] for input_ids, output_ids in zip(inputs.input_ids, generated_ids)]
        text = processor.batch_decode(
            generated_ids,
            skip_special_tokens=True,
            clean_up_tokenization_spaces=False,
        )[0]
        return self._normalize_response(text)

    def _predict_florence(self, image: Image.Image) -> dict[str, Any]:
        # Hold ``_cuda_lock`` across ALL THREE Florence sub-calls so two
        # concurrent Florence requests do not interleave (T1.caption →
        # T2.caption → T1.ocr → …). Interleaving still races on the shared
        # KV-cache / tokenizer state across sub-tasks even though each
        # individual generate is itself serialized. Per-request locking is
        # the right granularity here. See ml.md T4 (Florence inference lock
        # is per-task).
        session = cast(dict[str, Any], self.session)
        torch = session["torch"]
        with self._cuda_lock, torch.inference_mode():
            caption = self._run_florence_task("<MORE_DETAILED_CAPTION>", image)
            ocr = self._run_florence_task("<OCR>", image)
            detection = self._run_florence_task("<OD>", image)

        description = str(caption.get("<MORE_DETAILED_CAPTION>") or caption.get("<DETAILED_CAPTION>") or "").strip()
        visible_text = self._list_of_strings([ocr.get("<OCR>")])
        labels = detection.get("<OD>", {}).get("labels") if isinstance(detection.get("<OD>"), dict) else []
        objects = self._list_of_strings(labels)

        return {
            "description": description,
            "people": [],
            "environment": "",
            "objects": objects,
            "visible_text": visible_text,
            "context": "",
            # Detector labels are the most reliable tags, so they fill the tag budget first.
            "tags": self._tags_from_text(" ".join([description, *visible_text]), labels=objects),
        }

    def _run_florence_task(self, task_prompt: str, image: Image.Image) -> dict[str, Any]:
        # NOTE: lock acquisition lives in ``_predict_florence`` so two
        # concurrent Florence requests do not race on shared KV-cache /
        # tokenizer state across sub-tasks. Do not move the lock back in
        # here without re-reading ml.md T4.
        session = cast(dict[str, Any], self.session)
        model = session["model"]
        processor = session["processor"]
        device = session["device"]
        torch_dtype = session["torch_dtype"]
        inputs = processor(text=task_prompt, images=image.convert("RGB"), return_tensors="pt")
        inputs = {key: value.to(device) for key, value in inputs.items()}
        if "pixel_values" in inputs:
            inputs["pixel_values"] = inputs["pixel_values"].to(dtype=torch_dtype)

        generated_ids = model.generate(
            input_ids=inputs["input_ids"],
            pixel_values=inputs["pixel_values"],
            max_new_tokens=1024,
            num_beams=3,
            do_sample=False,
        )

        generated_text = processor.batch_decode(generated_ids, skip_special_tokens=False)[0]
        parsed = processor.post_process_generation(generated_text, task=task_prompt, image_size=image.size)
        return parsed if isinstance(parsed, dict) else {}

    def _acceleration(self, value: Any) -> ImageDescriptionAcceleration:
        acceleration = str(value or ImageDescriptionAcceleration.AUTO).lower()
        match acceleration:
            case ImageDescriptionAcceleration.CUDA:
                return ImageDescriptionAcceleration.CUDA
            case ImageDescriptionAcceleration.OPENVINO:
                return ImageDescriptionAcceleration.OPENVINO
            case _:
                return ImageDescriptionAcceleration.AUTO

    def _resolve_acceleration(self, acceleration: ImageDescriptionAcceleration) -> ImageDescriptionAcceleration:
        if acceleration != ImageDescriptionAcceleration.AUTO:
            return acceleration
        return ImageDescriptionAcceleration.CUDA if self._cuda_available() else ImageDescriptionAcceleration.OPENVINO

    def _model_name_for_acceleration(self, model_name: str, acceleration: ImageDescriptionAcceleration) -> str:
        if acceleration == ImageDescriptionAcceleration.OPENVINO:
            return OPENVINO_MODEL_ALIASES.get(model_name, model_name)
        return model_name

    def _cuda_available(self) -> bool:
        try:
            import torch
            import transformers
        except ImportError:
            return False
        _ = torch, transformers
        return bool(torch.cuda.is_available())

    def _torch_device(self, torch: Any) -> str:
        requested = self.device.strip()
        if requested.upper() in {"", "AUTO", "GPU"}:
            if not torch.cuda.is_available():
                log.warning("CUDA image description was requested, but CUDA is unavailable. Falling back to CPU.")
                return "cpu"
            return "cuda:0"

        if requested.isdigit():
            return f"cuda:{requested}"
        if requested.lower().startswith("cuda") or requested.lower() == "cpu":
            return requested.lower()
        return requested

    def _make_prompt(self, nsfw: Any = None, external_prompt: str | None = None) -> str:
        if external_prompt is not None:
            # Server-assembled prompt; server is responsible for including any
            # NSFW conditional content and structured fields. Any string
            # (including "") is treated as caller-provided; only None falls
            # back to the bundled default.
            #
            # Defensive sanitization: strip non-printable / format-class
            # control characters (zero-width joiners, BOMs, NULs, …) that
            # could be smuggled in via user-typed face names to break the
            # prompt structure or impersonate role markers. We intentionally
            # PRESERVE newlines and tabs — they are part of the structured
            # prompt the server assembles. The primary defense lives in
            # server/src; this is belt-and-braces against a regression.
            # See ml.md Critical #1 (prompt injection via face names).
            return _strip_dangerous_control_chars(external_prompt)
        prompt = IMAGE_DESCRIPTION_PROMPT
        if isinstance(nsfw, dict) and nsfw.get("isNsfw"):
            prompt += NSFW_PROMPT_SUFFIX
        return prompt

    def _make_openvino_prompt(self, nsfw: Any = None, external_prompt: str | None = None) -> str:
        prompt = self._make_prompt(nsfw, external_prompt)
        if self._uses_phi_openvino_model():
            return f"{PHI_OPENVINO_IMAGE_TAG}\n{prompt}"
        if self._uses_qwen_openvino_model():
            return f"{QWEN_OPENVINO_IMAGE_TAG}\n{prompt}"
        return prompt

    def _generation_config(self) -> Any:
        import openvino_genai

        config = openvino_genai.GenerationConfig()
        config.max_new_tokens = 768
        config.temperature = 0.0
        if self._uses_phi_openvino_model():
            self._set_openvino_eos_token_id(config)
        return config

    def _set_openvino_eos_token_id(self, config: Any) -> None:
        get_tokenizer = getattr(cast(Any, self.session), "get_tokenizer", None)
        set_eos_token_id = getattr(config, "set_eos_token_id", None)
        if not callable(get_tokenizer) or not callable(set_eos_token_id):
            return

        tokenizer = get_tokenizer()
        get_eos_token_id = getattr(tokenizer, "get_eos_token_id", None)
        if callable(get_eos_token_id):
            set_eos_token_id(get_eos_token_id())

    def _uses_phi_openvino_model(self) -> bool:
        return "phi-3.5-vision" in self.hf_model_name.lower()

    def _uses_qwen_openvino_model(self) -> bool:
        return "qwen2.5-vl" in self.hf_model_name.lower()

    def _to_openvino_tensor(self, image: Image.Image) -> Any:
        from openvino import Tensor

        rgb = image.convert("RGB")
        original_size = rgb.size
        max_image_edge = self._openvino_max_image_edge()
        if max(rgb.size) > max_image_edge:
            rgb.thumbnail((max_image_edge, max_image_edge), Image.Resampling.LANCZOS)
            log.info(f"Resized OpenVINO image description input from {original_size} to {rgb.size}.")
        image_data = np.asarray(rgb, dtype=np.uint8)[None]
        return Tensor(image_data)

    def _torch_max_image_edge(self) -> int:
        value = os.getenv("MACHINE_LEARNING_IMAGE_DESCRIPTION__TORCH_MAX_IMAGE_EDGE")
        if value is not None:
            try:
                return max(1, int(value))
            except ValueError:
                log.warning(
                    "Invalid MACHINE_LEARNING_IMAGE_DESCRIPTION__TORCH_MAX_IMAGE_EDGE "
                    f"value '{value}'. Using settings default."
                )

        configured = settings.image_description.torch_max_image_edge
        if configured > 0:
            return configured

        return DEFAULT_TORCH_MAX_IMAGE_EDGE

    def _openvino_max_image_edge(self) -> int:
        # Settings group is parsed once at boot (see config.ImageDescriptionRuntimeSettings).
        # An env-var change after boot does NOT take effect — this was true with
        # the previous per-request os.getenv read as well, since the process's
        # environ snapshot doesn't change. The legacy env-var read is preserved
        # below so tests that monkeypatch the env without rebuilding `settings`
        # still observe the override. See ml.md Medium "Per-request env-var read".
        value = os.getenv("MACHINE_LEARNING_IMAGE_DESCRIPTION__OPENVINO_MAX_IMAGE_EDGE")
        if value is not None:
            try:
                return max(1, int(value))
            except ValueError:
                log.warning(
                    "Invalid MACHINE_LEARNING_IMAGE_DESCRIPTION__OPENVINO_MAX_IMAGE_EDGE "
                    f"value '{value}'. Using settings default."
                )

        configured = settings.image_description.openvino_max_image_edge
        if configured > 0:
            return configured

        return DEFAULT_OPENVINO_MAX_IMAGE_EDGE

    def _result_text(self, result: Any) -> str:
        texts = getattr(result, "texts", None)
        if isinstance(texts, list) and texts:
            return str(texts[0])
        return str(result)

    def _normalize_response(self, text: str) -> dict[str, Any]:
        data = self._parse_json(text)
        description = self._clean_description(data.get("description"))
        people = self._list_of_records(data.get("people"))
        environment = str(data.get("environment") or "").strip()
        objects = self._list_of_strings(data.get("objects"))
        visible_text = self._list_of_strings(data.get("visible_text"))
        context = str(data.get("context") or "").strip()
        safety = self._normalize_signal(data.get("safety"), "is_nsfw_likely")
        medical = self._normalize_signal(data.get("medical"), "is_medical_likely")
        tags = self._list_of_strings(data.get("tags"))
        if not tags:
            tags = self._tags_from_text(
                " ".join(
                    [
                        description,
                        environment,
                        context,
                        *visible_text,
                        *self._signal_indicators(safety),
                        *self._signal_indicators(medical),
                    ]
                ),
                labels=objects,
            )
        tags = self._augment_tags(tags, safety, medical)

        return {
            "description": description,
            "people": people,
            "environment": environment,
            "objects": objects,
            "visible_text": visible_text,
            "context": context,
            "tags": tags[:20],
            "safety": safety,
            "medical": medical,
        }

    def _parse_json(self, text: str) -> dict[str, Any]:
        start = text.find("{")
        end = text.rfind("}")
        if start >= 0 and end > start:
            text = text[start : end + 1]

        try:
            parsed = orjson.loads(text)
            return parsed if isinstance(parsed, dict) else {}
        except orjson.JSONDecodeError:
            log.warning("Image description model returned invalid JSON; salvaging visible fields.")
            description = self._extract_string_field(text, "description")
            return {
                "description": description if description else self._plain_text_fallback(text),
                "tags": self._extract_string_array_field(text, "tags"),
                "objects": self._extract_string_array_field(text, "objects"),
                "visible_text": self._extract_string_array_field(text, "visible_text"),
                "safety": self._extract_signal_field(text, "safety", "is_nsfw_likely"),
                "medical": self._extract_signal_field(text, "medical", "is_medical_likely"),
            }

    def _plain_text_fallback(self, text: str) -> str:
        stripped = text.strip()
        return "" if stripped.startswith("{") else stripped

    def _clean_description(self, value: Any) -> str:
        description = str(value or "").strip()
        if description.startswith("{"):
            return self._extract_string_field(description, "description")
        return re.sub(r"^AI description:\s*", "", description, flags=re.IGNORECASE).strip()

    def _extract_string_field(self, text: str, field: str) -> str:
        match = re.search(rf'"{re.escape(field)}"\s*:\s*"((?:\\.|[^"\\])*)"', text, re.DOTALL)
        if not match:
            return ""
        return self._decode_json_string(match.group(1))

    def _extract_string_array_field(self, text: str, field: str) -> list[str]:
        match = re.search(rf'"{re.escape(field)}"\s*:\s*\[([^\]]*)', text, re.DOTALL)
        if not match:
            return []
        return [self._decode_json_string(item) for item in re.findall(r'"((?:\\.|[^"\\])*)"', match.group(1))]

    def _extract_signal_field(self, text: str, field: str, boolean_key: str) -> dict[str, Any]:
        match = re.search(rf'"{re.escape(field)}"\s*:\s*\{{(.*?)\}}', text, re.DOTALL)
        if not match:
            return {}

        body = match.group(1)
        boolean_match = re.search(rf'"{re.escape(boolean_key)}"\s*:\s*(true|false|"[^"]+")', body, re.IGNORECASE)
        boolean_value: Any = False
        if boolean_match:
            boolean_value = boolean_match.group(1).strip('"')

        # Coerce to bool here so salvaged and successful paths produce
        # identical shapes; downstream callers that read the dict directly
        # (e.g. future testing or telemetry) get the same shape as
        # _normalize_signal.
        return {
            boolean_key: self._bool_value(boolean_value),
            "confidence": self._extract_string_field(body, "confidence"),
            "indicators": self._extract_string_array_field(body, "indicators"),
            "reason": self._extract_string_field(body, "reason"),
        }

    def _decode_json_string(self, value: str) -> str:
        try:
            decoded = orjson.loads(f'"{value}"')
            return str(decoded).strip()
        except orjson.JSONDecodeError:
            return value.strip()

    def _normalize_signal(self, value: Any, boolean_key: str) -> dict[str, Any]:
        if not isinstance(value, dict):
            return {
                boolean_key: False,
                "confidence": "low",
                "indicators": [],
                "reason": "",
            }
        return {
            boolean_key: self._bool_value(value.get(boolean_key)),
            "confidence": str(value.get("confidence") or "low").strip().lower(),
            "indicators": self._list_of_strings(value.get("indicators")),
            "reason": str(value.get("reason") or "").strip(),
        }

    def _bool_value(self, value: Any) -> bool:
        if isinstance(value, bool):
            return value
        if isinstance(value, str):
            return value.strip().lower() in {"true", "yes", "1", "high"}
        return bool(value)

    def _signal_indicators(self, signal: dict[str, Any]) -> list[str]:
        indicators = signal.get("indicators")
        return indicators if isinstance(indicators, list) else []

    def _augment_tags(
        self,
        tags: list[str],
        safety: dict[str, Any],
        medical: dict[str, Any],
    ) -> list[str]:
        # Order matters: the response keeps only the first 20 tags. Safety and medical tags go first so
        # they are never cut, then the tags in the order given (detector labels before caption words).
        signal_tags: list[str] = []
        has_strong_nsfw_tag = False
        if safety.get("is_nsfw_likely") and safety.get("confidence") == "high":
            for indicator in self._signal_indicators(safety):
                tag = self._normalize_tag(indicator)
                if tag in NSFW_TAGS:
                    signal_tags.append(tag)
                    has_strong_nsfw_tag = True
        if has_strong_nsfw_tag:
            signal_tags.append("nsfw")

        if medical.get("is_medical_likely"):
            signal_tags.append("medical")
            for indicator in self._signal_indicators(medical):
                tag = self._normalize_tag(indicator)
                if tag in MEDICAL_TAGS:
                    signal_tags.append(tag)

        ordered = [*signal_tags, *(self._normalize_tag(tag) for tag in tags)]
        return list(dict.fromkeys(tag for tag in ordered if tag))

    def _list_of_strings(self, value: Any) -> list[str]:
        if not isinstance(value, list):
            return []
        return [str(item).strip() for item in value if str(item).strip()]

    def _list_of_records(self, value: Any) -> list[dict[str, Any]]:
        if not isinstance(value, list):
            return []
        return [item for item in value if isinstance(item, dict)]

    def _tags_from_text(self, text: str, labels: Iterable[str] = ()) -> list[str]:
        return tags_from_text(text, labels)

    def _normalize_tag(self, tag: str) -> str:
        return re.sub(r"-+", "-", re.sub(r"[^a-z0-9_-]+", "-", tag.lower().strip())).strip("-")

    @property
    def cached(self) -> bool:
        if manifest := llama_manifest(self.hf_model_name):
            return all((self.cache_dir / path).is_file() for path in manifest["files"])
        if manifest := florence_manifest(self.hf_model_name):
            # Existing revision directories must verify, never silently repair corruption on the inference path.
            # Files an interrupted download never wrote are fetched, as for any other model.
            if not all(os.path.lexists(self.model_path / name) for name in manifest["files"]):
                return False
            verify_florence_snapshot(self.model_path, manifest)
            return True
        # A non-empty directory is not enough: a partial download or operator
        # intervention can leave junk behind that ``snapshot_download`` will
        # silently skip over, then the loader crashes opaquely on missing
        # weight files. Require ``config.json`` (every Phi/Qwen/Florence
        # checkpoint ships one) as a cheap sanity marker. See ml.md
        # Critical #2 (cache marker absence).
        if not (self.cache_dir.exists() and any(self.cache_dir.iterdir())):
            return False
        config_path = self.cache_dir / "config.json"
        if not config_path.is_file():
            log.warning(
                f"Image-description cache at {self.cache_dir} is non-empty but missing config.json; "
                "treating as uncached and re-downloading. If this is unexpected, check the snapshot."
            )
            return False
        return True

    @property
    def model_path(self) -> Path:
        if manifest := florence_manifest(self.hf_model_name):
            return self.cache_dir / cast(str, manifest["revision"])
        return self.cache_dir
