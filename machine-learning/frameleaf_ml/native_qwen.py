"""Local Qwen / Gemma VLM candidate execution for a supervisor-bound native request."""

import asyncio
import base64
import hashlib
import json
import os
import re
import secrets
import socket
import tempfile
from collections.abc import Sequence
from dataclasses import dataclass, field
from pathlib import Path
from typing import TYPE_CHECKING, Any

import httpx2
import orjson

if TYPE_CHECKING:
    from .native_qualification import QualificationSpec

TASK = "image-description-tagging"
VIDEO_MOMENT_TASK = "video-moment-captions"
ASSISTANT_PLAN_TASK = "assistant-plan"

# Full Phase 1-4 Desktop VLM ladder (canonical cache keys + per-image timeouts on CPU/baseline).
MODELS: dict[str, int] = {
    "Qwen2.5-VL-3B-Instruct": 30,
    "Qwen3.5-4B": 30,
    "gemma-4-E4B": 45,
    "Qwen2.5-VL-7B-Instruct": 90,
    "Qwen3.5-9B": 90,
    "gemma-4-12B": 120,
    "Qwen3.5-27B": 150,
    "Qwen3.5-35B-A3B": 150,
    "Qwen2.5-VL-32B-Instruct": 180,
}

# Text-only GGUF planner models served through llama-server without a vision projector.
TEXT_MODELS: dict[str, int] = {
    "qwen3-8b-q4": 120,
}

MODEL_ALIASES: dict[str, str] = {
    "Qwen/Qwen2.5-VL-3B-Instruct": "Qwen2.5-VL-3B-Instruct",
    "Qwen/Qwen3.5-4B": "Qwen3.5-4B",
    "google/gemma-4-E4B": "gemma-4-E4B",
    "google/gemma-4-e4b-it": "gemma-4-E4B",
    "Qwen/Qwen2.5-VL-7B-Instruct": "Qwen2.5-VL-7B-Instruct",
    "Qwen/Qwen3.5-9B": "Qwen3.5-9B",
    "google/gemma-4-12B": "gemma-4-12B",
    "google/gemma-4-12b-it": "gemma-4-12B",
    "Qwen/Qwen3.5-27B": "Qwen3.5-27B",
    "Qwen/Qwen3.5-35B-A3B": "Qwen3.5-35B-A3B",
    "Qwen/Qwen2.5-VL-32B-Instruct": "Qwen2.5-VL-32B-Instruct",
    "Qwen/Qwen3-8B": "qwen3-8b-q4",
}


def _is_video_moment_request(runtime_options: dict[str, Any] | None) -> bool:
    if not runtime_options:
        return False
    return runtime_options.get("promptKind") in {"video-moment", VIDEO_MOMENT_TASK} or (
        runtime_options.get("task") in {"video-moment", VIDEO_MOMENT_TASK}
    )


SUPPORTED_QWEN_PROVIDERS = frozenset(
    {
        "CPUExecutionProvider",
        "MetalExecutionProvider",
        "CUDAExecutionProvider",
        "VulkanExecutionProvider",
        "CoreMLExecutionProvider",
        "OpenVINOExecutionProvider",
    }
)

BUILD = r"b[0-9]+-7fe450e19[a-f0-9]{0,31}"
ARTIFACTS = ("visual/model.gguf", "visual/mmproj.gguf")
BINARY = Path(__file__).parent / "native-bin" / ("llama-server.exe" if os.name == "nt" else "llama-server")
LIMIT = 64 * 1024
STRUCTURED_LIMIT = 256 * 1024

# Prevents the Qwen3.5-4B newline-padding bug at grammar decode time for default single-sentence output.
COMPACT_DESCRIPTION_PATTERN = r"^[^.\n\t\r]{1,238}[.]$"
# Structured field grammar forbids control characters / newline floods inside generated strings.
SAFE_STRING_PATTERN = r"^[^\n\t\r]{0,1200}$"
SAFE_DESCRIPTION_PATTERN = r"^[^\n\t\r]{1,1200}$"


TEXT_ARTIFACTS = ("textual/model.gguf",)
_CHAT_MARKER_RE = re.compile(
    r"<\|(?:im_start|im_end|endoftext|start_of_turn|end_of_turn)\|>|<</?SYS>>|(?:^|\s)(?:system|assistant|user)\s*:",
    re.IGNORECASE,
)


def _sanitize_prompt_fragment(text: str) -> str:
    from .models.image_description import _strip_dangerous_control_chars

    cleaned = _strip_dangerous_control_chars(text)
    cleaned = _CHAT_MARKER_RE.sub(" ", cleaned)
    cleaned = re.sub(r"[\r\n\t]+", " ", cleaned)
    return re.sub(r" {2,}", " ", cleaned).strip()


def resolve_qwen_model(model: str, *, allow_text: bool = False) -> str:
    canonical = MODEL_ALIASES.get(model, model)
    if canonical in MODELS:
        return canonical
    if allow_text and canonical in TEXT_MODELS:
        return canonical
    raise ValueError("native_qwen_inventory_invalid")


def model_directory(cache: Path, model: str, *, task: str | None = None) -> Path:
    canonical = resolve_qwen_model(model, allow_text=(task == ASSISTANT_PLAN_TASK or model in TEXT_MODELS))
    if canonical in TEXT_MODELS or task == ASSISTANT_PLAN_TASK:
        return cache / ASSISTANT_PLAN_TASK / canonical
    return cache / TASK / canonical


def verify_qwen(spec: "QualificationSpec", cache: Path) -> str:
    """The model the spec binds, once its staged files are the approved ones."""
    from .native_qualification import decisive_files
    from .staging import verify_staged

    if len(spec.models) != 1:
        raise ValueError("native_qwen_inventory_invalid")
    raw_name = spec.models[0].name
    is_text_planner = ASSISTANT_PLAN_TASK in spec.entries
    model = resolve_qwen_model(raw_name, allow_text=is_text_planner)
    if is_text_planner:
        allowed_entries = [
            {ASSISTANT_PLAN_TASK: {"planning": {"modelName": raw_name, "options": {}}}},
            {ASSISTANT_PLAN_TASK: {"planning": {"modelName": model, "options": {}}}},
            {ASSISTANT_PLAN_TASK: {"textual": {"modelName": raw_name, "options": {}}}},
            {ASSISTANT_PLAN_TASK: {"textual": {"modelName": model, "options": {}}}},
        ]
        if (
            spec.entries not in allowed_entries
            or spec.fixture_kind != "text"
            or spec.provider not in SUPPORTED_QWEN_PROVIDERS
        ):
            raise ValueError("native_qwen_binding_invalid")
        item = spec.models[0]
        required: tuple[str, ...] = TEXT_ARTIFACTS
        allowed = {
            *TEXT_ARTIFACTS,
            f"models--frameleaf--{model}/refs/main",
            f"models--frameleaf--{raw_name.replace('/', '--')}/refs/main",
            "LICENSE",
            "README.md",
            ".gitattributes",
        }
        if item.task != ASSISTANT_PLAN_TASK or item.type not in {"planning", "textual"}:
            raise ValueError("native_qwen_inventory_invalid")
    else:
        allowed_entries = [
            {TASK: {"visual": {"modelName": raw_name, "options": {}}}},
            {TASK: {"visual": {"modelName": model, "options": {}}}},
            {VIDEO_MOMENT_TASK: {"visual": {"modelName": raw_name, "options": {}}}},
            {VIDEO_MOMENT_TASK: {"visual": {"modelName": model, "options": {}}}},
        ]
        if (
            spec.entries not in allowed_entries
            or spec.fixture_kind not in {"image", "video"}
            or spec.provider not in SUPPORTED_QWEN_PROVIDERS
            or (spec.protocol_version == 1 and spec.provider != "CPUExecutionProvider")
        ):
            raise ValueError("native_qwen_binding_invalid")
        item = spec.models[0]
        expected_task = VIDEO_MOMENT_TASK if VIDEO_MOMENT_TASK in spec.entries else TASK
        required = ARTIFACTS
        # Beside the GGUF pair: the mirror's ref (the snapshot every catalogue profile names) and repo metadata.
        allowed = {
            *ARTIFACTS,
            f"models--frameleaf--{model}/refs/main",
            f"models--frameleaf--{raw_name.replace('/', '--')}/refs/main",
            "LICENSE",
            "README.md",
            ".gitattributes",
        }
        if item.task not in {TASK, VIDEO_MOMENT_TASK, expected_task} or item.type != "visual":
            raise ValueError("native_qwen_inventory_invalid")
    if not set(required) <= set(item.artifacts) <= allowed:
        raise ValueError("native_qwen_inventory_invalid")
    directory = model_directory(cache, model, task=item.task)
    if directory.is_symlink() or directory.parent.is_symlink():
        raise ValueError("native_qwen_directory_invalid")
    if decisive_files(verify_staged(directory)) != decisive_files(item.artifacts):
        raise ValueError("native_qwen_artifact_changed")
    for artifact in required:
        with (directory / artifact).open("rb") as stream:
            if stream.read(4) != b"GGUF":
                raise ValueError("native_qwen_artifact_invalid")
    return model


def _structured_mode(runtime_options: dict[str, Any] | None) -> bool:
    if not runtime_options:
        return False
    structured_keys = {
        "structured",
        "external_prompt",
        "externalPrompt",
        "customPrompt",
        "custom_prompt",
        "template",
        "look",
        "never",
        "extra",
        "names",
        "peopleNames",
        "people_names",
        "length",
        "tags",
        "includeTags",
        "maxTags",
        "max_tags",
        "maxTokens",
        "max_tokens",
        "nsfw",
        "nsfwContext",
        "promptKind",
        "task",
        "keyframes",
        "timestampsMs",
    }
    return any(
        key in runtime_options and runtime_options[key] not in (None, False, "", [], {}) for key in structured_keys
    )


def _strip_fences(text: str) -> str:
    cleaned = text.strip()
    fence_match = re.search(r"```(?:json)?\s*([\s\S]*?)\s*```", cleaned, re.IGNORECASE)
    if fence_match:
        cleaned = fence_match.group(1).strip()
    elif cleaned.startswith("```"):
        cleaned = re.sub(r"^```(?:json)?\s*", "", cleaned, flags=re.IGNORECASE)
        cleaned = re.sub(r"\s*```$", "", cleaned)
    if not cleaned.startswith("{"):
        start = cleaned.find("{")
        end = cleaned.rfind("}")
        if start >= 0 and end > start:
            cleaned = cleaned[start : end + 1]
    # Collapse pathological newline-padding loops before parsing or returning.
    cleaned = re.sub(r"\n{3,}", "\n\n", cleaned).strip()
    return cleaned


def _clean_text_field(value: Any, *, max_len: int = 1200) -> str:
    text = re.sub(r"[\r\n\t]+", " ", str(value or "")).strip()
    text = re.sub(r" {2,}", " ", text)
    if len(text) > max_len:
        text = text[:max_len].rstrip()
    return text


def _clean_str_list(value: Any, *, limit: int = 24) -> list[str]:
    if not isinstance(value, list):
        return []
    out: list[str] = []
    for item in value:
        text = _clean_text_field(item, max_len=160)
        if text and text not in out:
            out.append(text)
            if len(out) >= limit:
                break
    return out


def _clean_people_records(value: Any) -> list[dict[str, Any]]:
    if not isinstance(value, list):
        return []
    out: list[dict[str, Any]] = []
    for item in value:
        if isinstance(item, dict):
            out.append(
                {
                    "count": max(1, int(item.get("count", 1))) if isinstance(item.get("count"), (int, float)) else 1,
                    "apparent_age_group": _clean_text_field(item.get("apparent_age_group", "unknown"), max_len=80)
                    or "unknown",
                    "activity": _clean_text_field(item.get("activity", ""), max_len=240),
                    "confidence": _clean_text_field(item.get("confidence", "medium"), max_len=32) or "medium",
                }
            )
        elif isinstance(item, str) and item.strip():
            out.append(
                {
                    "count": 1,
                    "apparent_age_group": "unknown",
                    "activity": _clean_text_field(item, max_len=240),
                    "confidence": "medium",
                }
            )
    return out[:16]


def worker_output(raw: bytes, runtime_options: dict[str, Any] | None = None) -> dict[str, Any]:
    from .models.image_description import tags_from_text

    def unique(pairs: list[tuple[str, Any]]) -> dict[str, Any]:
        result = dict(pairs)
        if len(result) != len(pairs):
            raise ValueError("native_qwen_output_invalid")
        return result

    options = runtime_options or {}
    structured = _structured_mode(options)
    is_video_moments = _is_video_moment_request(options)

    try:
        envelope = json.loads(raw, object_pairs_hook=unique)
        choices = envelope["choices"]
        if not isinstance(choices, list) or len(choices) != 1:
            raise ValueError("native_qwen_output_invalid")
        choice = choices[0]
        message = choice["message"]
        if choice["finish_reason"] != "stop" or any(
            message.get(field) for field in ("reasoning", "reasoning_content", "tool_calls", "function_call")
        ):
            raise ValueError("native_qwen_output_invalid")
        content_raw = _strip_fences(str(message["content"]))
        value = json.loads(content_raw, object_pairs_hook=unique)
        if not isinstance(value, dict):
            raise ValueError("native_qwen_output_invalid")

        if is_video_moments:
            summary = _clean_text_field(value.get("summary") or value.get("description") or "")
            raw_moments = value.get("moments")
            moments: list[dict[str, Any]] = []
            if isinstance(raw_moments, list):
                for idx, entry in enumerate(raw_moments):
                    if not isinstance(entry, dict):
                        continue
                    desc = _clean_text_field(entry.get("description") or entry.get("caption") or "")
                    if not desc or re.search(r"[\x00-\x1f\x7f]|<\s*/?\s*think\b", desc, re.IGNORECASE):
                        continue
                    ts = entry.get("timestampMs")
                    moments.append(
                        {
                            "index": idx,
                            "timestampMs": int(ts) if isinstance(ts, (int, float)) else None,
                            "description": desc,
                            "tags": _clean_str_list(entry.get("tags"), limit=20) or tags_from_text(desc),
                        }
                    )
            if not summary and moments:
                summary = moments[0]["description"]
            if not summary:
                raise ValueError("native_qwen_output_invalid")
            return {
                VIDEO_MOMENT_TASK: {
                    "summary": summary,
                    "moments": moments,
                }
            }

        if not structured:
            if set(value) != {"description"}:
                raise ValueError("native_qwen_output_invalid")
            description = value["description"]
            if (
                not isinstance(description, str)
                or not description.strip()
                or len(description) > 240
                or re.search(r"[\x00-\x1f\x7f]|<\s*/?\s*think\b", description, re.IGNORECASE)
            ):
                raise ValueError("native_qwen_output_invalid")
            return {
                TASK: {
                    "description": description.strip(),
                    "people": [],
                    "environment": "",
                    "objects": [],
                    "visible_text": [],
                    "context": "",
                    "tags": [],
                }
            }

        description = _clean_text_field(value.get("description"), max_len=2400)
        if not description or re.search(r"[\x00-\x1f\x7f]|<\s*/?\s*think\b", description, re.IGNORECASE):
            raise ValueError("native_qwen_output_invalid")

        environment = _clean_text_field(value.get("environment"), max_len=400)
        context = _clean_text_field(value.get("context"), max_len=600)
        objects = _clean_str_list(value.get("objects"), limit=24)
        visible_text = _clean_str_list(value.get("visible_text"), limit=24)
        people = _clean_people_records(value.get("people"))
        max_tags = options.get("maxTags") or options.get("max_tags") or 20
        try:
            max_tags_int = max(0, min(int(max_tags), 32))
        except (TypeError, ValueError):
            max_tags_int = 20
        raw_tags = _clean_str_list(value.get("tags"), limit=max_tags_int or 20)
        include_tags = options.get("tags", options.get("includeTags", True))
        if include_tags is False:
            tags: list[str] = []
        elif raw_tags:
            tags = [t.lower().replace(" ", "-") for t in raw_tags if len(t) >= 2][:max_tags_int]
        else:
            tags = tags_from_text(" ".join([description, environment, context, *visible_text]), labels=objects)[
                :max_tags_int
            ]
    except (AttributeError, KeyError, TypeError, UnicodeError, json.JSONDecodeError) as error:
        raise ValueError("native_qwen_output_invalid") from error

    result: dict[str, Any] = {
        "description": description,
        "people": people,
        "environment": environment,
        "objects": objects,
        "visible_text": visible_text,
        "context": context,
        "tags": tags,
    }
    if isinstance(value.get("safety"), dict):
        result["safety"] = value["safety"]
    if isinstance(value.get("medical"), dict):
        result["medical"] = value["medical"]
    return {TASK: result}


def _image_data_url(image: bytes) -> str:
    if image.startswith(b"\x89PNG\r\n\x1a\n"):
        media_type = "image/png"
    elif image.startswith(b"\xff\xd8\xff"):
        media_type = "image/jpeg"
    elif image.startswith(b"RIFF") and image[8:12] == b"WEBP":
        media_type = "image/webp"
    else:
        raise ValueError("native_qwen_input_invalid")
    return f"data:{media_type};base64," + base64.b64encode(image).decode()


def _assemble_prompt(runtime_options: dict[str, Any] | None, *, frame_count: int = 1) -> str:
    from .models.image_description import IMAGE_DESCRIPTION_PROMPT, NSFW_PROMPT_SUFFIX, _strip_dangerous_control_chars

    options = runtime_options or {}
    if not _structured_mode(options):
        return "Describe the visible contents of this photo in one factual sentence. Do not infer details."

    external = options.get("external_prompt") or options.get("externalPrompt")
    if isinstance(external, str) and external.strip():
        prompt = _strip_dangerous_control_chars(_CHAT_MARKER_RE.sub(" ", external.strip()))
    else:
        parts = [IMAGE_DESCRIPTION_PROMPT.strip()]
        template = options.get("template")
        if isinstance(template, str) and template.strip():
            parts.append(f"Template instructions: {_sanitize_prompt_fragment(template)}")
        custom = options.get("customPrompt") or options.get("custom_prompt")
        if isinstance(custom, str) and custom.strip():
            parts.append(f"Custom prompt instructions: {_sanitize_prompt_fragment(custom)}")
        length = options.get("length")
        if isinstance(length, str) and length.strip():
            parts.append(f"Target description length: {_sanitize_prompt_fragment(length)}.")
        elif isinstance(length, int) and length > 0:
            parts.append(f"Keep the description concise (~{min(length, 500)} characters/words).")
        look = options.get("look")
        if isinstance(look, str) and look.strip():
            parts.append(f"Focus specifically on: {_sanitize_prompt_fragment(look)}")
        elif isinstance(look, list) and look:
            joined = ", ".join(_sanitize_prompt_fragment(str(item)) for item in look if str(item).strip())
            if joined:
                parts.append(f"Focus specifically on: {joined}")
        never = options.get("never")
        if isinstance(never, str) and never.strip():
            parts.append(f"Never include or claim: {_sanitize_prompt_fragment(never)}")
        elif isinstance(never, list) and never:
            joined = ", ".join(_sanitize_prompt_fragment(str(item)) for item in never if str(item).strip())
            if joined:
                parts.append(f"Never include or claim: {joined}")
        extra = options.get("extra")
        if isinstance(extra, str) and extra.strip():
            parts.append(f"Additional context: {_sanitize_prompt_fragment(extra)}")
        names = options.get("names") or options.get("peopleNames") or options.get("people_names")
        if isinstance(names, list) and names:
            clean_names = [_sanitize_prompt_fragment(str(name)) for name in names if str(name).strip()]
            clean_names = [name for name in clean_names if name]
            if clean_names:
                parts.append(
                    "Named people detected in this media (use exact names only when clearly matching visible people): "
                    + ", ".join(clean_names[:20])
                )
        max_tags = options.get("maxTags") or options.get("max_tags")
        if isinstance(max_tags, int) and max_tags > 0:
            parts.append(f"Emit at most {min(max_tags, 32)} lowercase search tags.")
        if options.get("tags") is False or options.get("includeTags") is False:
            parts.append("Leave the tags array empty [].")
        prompt = "\n\n".join(parts)

    if options.get("nsfw") or options.get("nsfwContext"):
        prompt = f"{prompt}\n\n{NSFW_PROMPT_SUFFIX.strip()}"

    if _is_video_moment_request(options):
        timestamps = options.get("timestampsMs") or options.get("keyframes")
        ts_hint = f" Timestamps (ms): {timestamps}." if timestamps else ""
        prompt = (
            f"{prompt}\n\nYou are viewing {frame_count} chronological video keyframes.{ts_hint} "
            "Return JSON with 'summary' (concise overall summary) and 'moments' (array of objects with "
            "'timestampMs', 'description', and 'tags' for each distinct visual moment)."
        )

    return _strip_dangerous_control_chars(prompt)


def request_body(
    image: bytes | Sequence[bytes],
    runtime_options: dict[str, Any] | None = None,
) -> dict[str, Any]:
    frames: list[bytes] = [image] if isinstance(image, (bytes, bytearray)) else list(image)
    if not frames or len(frames) > 32:
        raise ValueError("native_qwen_input_invalid")

    options = runtime_options or {}
    structured = _structured_mode(options)
    is_video_moments = _is_video_moment_request(options)
    prompt_text = _assemble_prompt(options, frame_count=len(frames))

    content: list[dict[str, Any]] = [
        {"type": "image_url", "image_url": {"url": _image_data_url(bytes(frame))}} for frame in frames
    ]
    content.append({"type": "text", "text": prompt_text})

    if is_video_moments:
        schema: dict[str, Any] = {
            "name": "video_moments",
            "strict": True,
            "schema": {
                "type": "object",
                "properties": {
                    "summary": {"type": "string", "pattern": SAFE_DESCRIPTION_PATTERN, "maxLength": 1200},
                    "moments": {
                        "type": "array",
                        "items": {
                            "type": "object",
                            "properties": {
                                "timestampMs": {"type": "integer"},
                                "description": {
                                    "type": "string",
                                    "pattern": SAFE_DESCRIPTION_PATTERN,
                                    "maxLength": 600,
                                },
                                "tags": {
                                    "type": "array",
                                    "items": {"type": "string", "pattern": SAFE_STRING_PATTERN, "maxLength": 64},
                                },
                            },
                            "required": ["description", "tags"],
                            "additionalProperties": False,
                        },
                    },
                },
                "required": ["summary", "moments"],
                "additionalProperties": False,
            },
        }
        default_max_tokens = 1024
    elif structured:
        schema = {
            "name": "image_record",
            "strict": True,
            "schema": {
                "type": "object",
                "properties": {
                    "description": {"type": "string", "pattern": SAFE_DESCRIPTION_PATTERN, "maxLength": 1200},
                    "people": {
                        "type": "array",
                        "items": {
                            "type": "object",
                            "properties": {
                                "count": {"type": "integer"},
                                "apparent_age_group": {"type": "string", "pattern": SAFE_STRING_PATTERN},
                                "activity": {"type": "string", "pattern": SAFE_STRING_PATTERN},
                                "confidence": {"type": "string", "pattern": SAFE_STRING_PATTERN},
                            },
                            "required": ["count", "apparent_age_group", "activity", "confidence"],
                            "additionalProperties": False,
                        },
                    },
                    "environment": {"type": "string", "pattern": SAFE_STRING_PATTERN, "maxLength": 300},
                    "objects": {
                        "type": "array",
                        "items": {"type": "string", "pattern": SAFE_STRING_PATTERN, "maxLength": 100},
                    },
                    "visible_text": {
                        "type": "array",
                        "items": {"type": "string", "pattern": SAFE_STRING_PATTERN, "maxLength": 200},
                    },
                    "context": {"type": "string", "pattern": SAFE_STRING_PATTERN, "maxLength": 400},
                    "tags": {
                        "type": "array",
                        "items": {"type": "string", "pattern": SAFE_STRING_PATTERN, "maxLength": 64},
                    },
                },
                "required": ["description", "people", "environment", "objects", "visible_text", "context", "tags"],
                "additionalProperties": False,
            },
        }
        default_max_tokens = 640
    else:
        schema = {
            "name": "description",
            "strict": True,
            "schema": {
                "type": "object",
                "properties": {
                    "description": {
                        "type": "string",
                        "pattern": COMPACT_DESCRIPTION_PATTERN,
                        "maxLength": 240,
                    }
                },
                "required": ["description"],
                "additionalProperties": False,
            },
        }
        default_max_tokens = 96

    requested_tokens = options.get("maxTokens") or options.get("max_tokens")
    try:
        max_tokens = max(64, min(int(requested_tokens), 1536)) if requested_tokens is not None else default_max_tokens
    except (TypeError, ValueError):
        max_tokens = default_max_tokens

    return {
        "messages": [{"role": "user", "content": content}],
        "chat_template_kwargs": {"enable_thinking": False},
        "response_format": {
            "type": "json_schema",
            "json_schema": schema,
        },
        "temperature": 0,
        "seed": 31,
        "max_tokens": max_tokens,
        "stream": False,
    }


def binary_sha256() -> str:
    if os.name not in {"posix", "nt"} or BINARY.parent.is_symlink() or BINARY.is_symlink() or not BINARY.is_file():
        raise ValueError("native_qwen_binary_unavailable")
    with BINARY.open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()


def _server_flags(
    *,
    listen: list[str],
    key_file: Path,
    model: Path,
    projector: Path | None,
    provider: str,
    ctx_size: int = 4096,
) -> list[str]:
    gpu_offload = provider != "CPUExecutionProvider"
    flags = [
        str(BINARY),
        *listen,
        "--offline",
        "--api-key-file",
        str(key_file),
        "--no-webui",
        "--no-ui-mcp-proxy",
        "--no-warmup",
        "--no-agent",
        "--no-cache-prompt",
        "-m",
        str(model),
    ]
    if projector is not None:
        flags.extend(["--mmproj", str(projector)])
    flags.extend(
        [
            "--ctx-size",
            str(ctx_size),
            "--threads",
            "4",
            "--parallel",
            "1",
            "--batch-size",
            "512" if gpu_offload else "128",
            "--ubatch-size",
            "512" if gpu_offload else "128",
            "--n-gpu-layers",
            "99" if gpu_offload else "0",
        ]
    )
    if not gpu_offload and projector is not None:
        flags.append("--no-mmproj-offload")
    flags.extend(["--reasoning", "off", "--reasoning-budget", "0"])
    return flags


async def _spawn_qwen_server(
    cache: Path,
    model_name: str,
    provider: str,
    *,
    ctx_size: int = 4096,
) -> "_ResidentQwenHandle":
    canonical = resolve_qwen_model(model_name, allow_text=True)
    if canonical in TEXT_MODELS:
        model_dir = model_directory(cache, canonical, task=ASSISTANT_PLAN_TASK)
        model_path = model_dir / TEXT_ARTIFACTS[0]
        projector_path: Path | None = None
    else:
        model_dir = model_directory(cache, canonical)
        model_path = model_dir / ARTIFACTS[0]
        projector_path = model_dir / ARTIFACTS[1]
    windows = os.name == "nt"
    scratch_dir = tempfile.TemporaryDirectory(prefix="frameleaf-qwen-", dir=Path.cwd() if windows else "/tmp")
    scratch = scratch_dir.name
    token = secrets.token_hex(32)
    key = Path(scratch) / "key"
    with os.fdopen(os.open(key, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600), "w") as stream:
        stream.write(token + "\n")
    socket_path = str(Path(scratch) / "llama.sock")
    environment = {"HOME": scratch, "TMPDIR": scratch, "PATH": "/usr/bin:/bin", "LC_ALL": "C"}
    port = None
    listen = ["--host", socket_path]
    if windows:
        from .native_qwen_windows import LOOPBACK

        system_root = os.environ.get("SystemRoot")
        if not system_root:
            scratch_dir.cleanup()
            raise ValueError("native_qwen_binary_unavailable")
        environment.update(
            {
                "SystemRoot": system_root,
                "PATH": str(Path(system_root) / "System32"),
                "TEMP": scratch,
                "TMP": scratch,
            }
        )
        with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as reservation:
            reservation.bind((LOOPBACK, 0))
            port = reservation.getsockname()[1]
        listen = ["--host", LOOPBACK, "--port", str(port)]

    try:
        process = await asyncio.create_subprocess_exec(
            *_server_flags(
                listen=listen,
                key_file=key,
                model=model_path,
                projector=projector_path,
                provider=provider,
                ctx_size=ctx_size,
            ),
            env=environment,
            cwd=scratch,
            stdin=asyncio.subprocess.DEVNULL,
            stdout=asyncio.subprocess.DEVNULL,
            stderr=asyncio.subprocess.DEVNULL,
        )
    except OSError as error:
        scratch_dir.cleanup()
        raise ValueError("native_qwen_binary_unavailable") from error

    client = (
        httpx2.AsyncClient(
            base_url="http://localhost",
            transport=httpx2.AsyncHTTPTransport(uds=socket_path, trust_env=False),
            headers={"Authorization": f"Bearer {token}"},
            trust_env=False,
            follow_redirects=False,
        )
        if port is None
        else None
    )
    handle = _ResidentQwenHandle(
        cache=cache,
        model_name=canonical,
        provider=provider,
        ctx_size=ctx_size,
        loop=asyncio.get_running_loop(),
        scratch_dir=scratch_dir,
        token=token,
        socket_path=socket_path,
        port=port,
        process=process,
        client=client,
        build="",
    )
    try:
        async with asyncio.timeout(45):
            while process.returncode is None:
                try:
                    raw = await handle.request("GET", "/props", timeout=1, limit=LIMIT)
                except (httpx2.TransportError, httpx2.HTTPStatusError, OSError):
                    await asyncio.sleep(0.1)
                    continue
                props = orjson.loads(raw)
                build = props.get("build_info") if isinstance(props, dict) else None
                if not isinstance(build, str) or re.fullmatch(BUILD, build) is None:
                    raise ValueError("native_qwen_build_invalid")
                handle.build = build
                break
            else:
                raise ValueError("native_qwen_process_exited")
    except (httpx2.HTTPError, OSError, TimeoutError, ValueError) as error:
        await handle.close()
        if isinstance(error, ValueError):
            raise
        raise ValueError("native_qwen_prediction_failed") from error
    return handle


@dataclass
class _ResidentQwenHandle:
    cache: Path
    model_name: str
    provider: str
    ctx_size: int
    loop: asyncio.AbstractEventLoop
    scratch_dir: tempfile.TemporaryDirectory[str]
    token: str
    socket_path: str
    port: int | None
    process: asyncio.subprocess.Process
    client: httpx2.AsyncClient | None
    build: str
    request_lock: asyncio.Lock = field(default_factory=asyncio.Lock)

    async def request(
        self,
        method: str,
        path: str,
        *,
        timeout: float,
        limit: int,
        payload: dict[str, Any] | None = None,
    ) -> bytes:
        if self.port is not None:
            from .native_qwen_windows import request_owned

            return await asyncio.to_thread(
                request_owned, self.port, self.process.pid, self.token, method, path, timeout, limit, payload
            )
        assert self.client is not None
        async with self.client.stream(method, path, timeout=timeout, json=payload) as reply:
            reply.raise_for_status()
            raw = bytearray()
            async for chunk in reply.aiter_bytes():
                raw.extend(chunk)
                if len(raw) > limit:
                    raise ValueError("native_qwen_output_invalid")
            return bytes(raw)

    async def close(self) -> None:
        try:
            if self.client is not None:
                await self.client.aclose()
        finally:
            if self.process.returncode is None:
                try:
                    self.process.kill()
                except ProcessLookupError:
                    pass
                await self.process.wait()
            self.scratch_dir.cleanup()


_RESIDENT_SERVERS: dict[tuple[Path, str, str, int], _ResidentQwenHandle] = {}


async def _get_resident_server(
    cache: Path,
    model_name: str,
    provider: str,
    *,
    ctx_size: int,
) -> _ResidentQwenHandle:
    loop = asyncio.get_running_loop()
    key = (cache.resolve(), resolve_qwen_model(model_name, allow_text=True), provider, ctx_size)
    existing = _RESIDENT_SERVERS.get(key)
    if existing is not None:
        if existing.loop is loop and existing.process.returncode is None:
            return existing
        _RESIDENT_SERVERS.pop(key, None)
        if existing.loop is loop:
            await existing.close()
        else:
            if existing.process.returncode is None:
                try:
                    existing.process.kill()
                except ProcessLookupError:
                    pass
            existing.scratch_dir.cleanup()
    handle = await _spawn_qwen_server(cache, model_name, provider, ctx_size=ctx_size)
    _RESIDENT_SERVERS[key] = handle
    return handle


async def shutdown_qwen_servers() -> None:
    """Terminate all warm resident llama-server processes owned by the current runtime."""
    loop = asyncio.get_running_loop()
    handles = list(_RESIDENT_SERVERS.items())
    _RESIDENT_SERVERS.clear()
    for _, handle in handles:
        if handle.loop is loop:
            await handle.close()
        else:
            if handle.process.returncode is None:
                try:
                    handle.process.kill()
                except ProcessLookupError:
                    pass
            handle.scratch_dir.cleanup()


async def predict_qwen(
    cache: Path,
    model_name: str,
    image: bytes | Sequence[bytes] | str,
    expected_binary: str | None = None,
    *,
    provider: str = "CPUExecutionProvider",
    runtime_options: dict[str, Any] | None = None,
    resident: bool = False,
) -> tuple[dict[str, Any], str]:
    if provider not in SUPPORTED_QWEN_PROVIDERS:
        raise ValueError("native_qwen_binding_invalid")
    canonical = resolve_qwen_model(model_name, allow_text=True)
    if canonical in TEXT_MODELS or isinstance(image, str):
        text_prompt = (
            image
            if isinstance(image, str)
            else bytes(image[0] if not isinstance(image, (bytes, bytearray)) else image).decode("utf-8")
        )
        body: dict[str, Any] = {
            "messages": [{"role": "user", "content": _sanitize_prompt_fragment(text_prompt)}],
            "chat_template_kwargs": {"enable_thinking": False},
            "temperature": 0,
            "seed": 31,
            "max_tokens": 512,
            "stream": False,
        }
        seconds = TEXT_MODELS.get(canonical, 120)
        ctx_size = 4096
        limit = STRUCTURED_LIMIT
        is_text_planner = True
    else:
        body = request_body(image, runtime_options=runtime_options)
        seconds = MODELS[canonical]
        if _is_video_moment_request(runtime_options):
            seconds = max(seconds, 120)
        ctx_size = 8192 if not isinstance(image, (bytes, bytearray)) and len(image) > 1 else 4096
        limit = STRUCTURED_LIMIT if _structured_mode(runtime_options) else LIMIT
        is_text_planner = False
    if expected_binary is not None and await asyncio.to_thread(binary_sha256) != expected_binary:
        raise ValueError("native_qwen_binary_changed")

    def parse_reply(raw_bytes: bytes) -> dict[str, Any]:
        if is_text_planner:
            envelope = json.loads(raw_bytes)
            content = str(envelope["choices"][0]["message"]["content"])
            return {ASSISTANT_PLAN_TASK: json.loads(_strip_fences(content))}
        return worker_output(raw_bytes, runtime_options=runtime_options)

    if resident:
        handle = await _get_resident_server(cache, canonical, provider, ctx_size=ctx_size)
        try:
            async with handle.request_lock:
                async with asyncio.timeout(seconds):
                    raw = await handle.request(
                        "POST", "/v1/chat/completions", payload=body, timeout=seconds, limit=limit
                    )
                    if handle.process.returncode is not None:
                        raise ValueError("native_qwen_process_exited")
                    return parse_reply(raw), handle.build
        except (
            httpx2.HTTPError,
            OSError,
            TimeoutError,
            ValueError,
            KeyError,
            IndexError,
            json.JSONDecodeError,
        ) as error:
            key = (cache.resolve(), canonical, provider, ctx_size)
            if _RESIDENT_SERVERS.get(key) is handle:
                _RESIDENT_SERVERS.pop(key, None)
            await handle.close()
            if isinstance(error, ValueError):
                raise
            raise ValueError("native_qwen_prediction_failed") from error

    handle = await _spawn_qwen_server(cache, canonical, provider, ctx_size=ctx_size)
    try:
        async with asyncio.timeout(seconds):
            raw = await handle.request("POST", "/v1/chat/completions", payload=body, timeout=seconds, limit=limit)
            if handle.process.returncode is not None:
                raise ValueError("native_qwen_process_exited")
            return parse_reply(raw), handle.build
    except (httpx2.HTTPError, OSError, TimeoutError, KeyError, IndexError, json.JSONDecodeError) as error:
        raise ValueError("native_qwen_prediction_failed") from error
    finally:
        await handle.close()
