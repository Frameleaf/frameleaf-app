"""Multilingual text embedding (FL-1052): EmbeddingGemma 300M via ONNX Runtime.

Serves optional multilingual text embeddings for AI descriptions, OCR text, and video
transcript summaries so queries in any language match text channels alongside visual search.

Artifacts are downloaded exclusively from the Frameleaf model mirror (`frameleaf/<repo>`)
with a pinned release revision declared in `text-embedding-models.json`. Arbitrary repositories
and direct Hugging Face downloads are refused.
"""

from __future__ import annotations

import hashlib
import json
from pathlib import Path
from typing import Any, Literal, NamedTuple

import numpy as np
from numpy.typing import NDArray
from tokenizers import Encoding, Tokenizer

from frameleaf_ml.config import clean_name, log, model_source_url
from frameleaf_ml.models.base import MODEL_SOURCE_ORG, InferenceModel
from frameleaf_ml.models.transforms import serialize_np_array
from frameleaf_ml.schemas import ModelFormat, ModelSession, ModelTask, ModelType

TEXT_EMBEDDING_MODEL_ALIAS = "frameleaf-text-embedding"
DEFAULT_TEXT_EMBEDDING_MODEL = "embeddinggemma-300m"
EMBEDDING_DIM = 768
DEFAULT_MAX_LENGTH = 512

# EmbeddingGemma official asymmetric retrieval prompts.
QUERY_PROMPT_PREFIX = "task: search result | query: "
DOCUMENT_PROMPT_PREFIX = "title: none | text: "

EmbeddingMode = Literal["query", "document"]


class TextEmbeddingModelSpec(NamedTuple):
    """Pinned model manifest entry served from the Frameleaf model mirror."""

    repo: str
    revision: str
    dim: int
    max_length: int
    files: tuple[tuple[str, str], ...]
    source: str


def _load_manifest() -> dict[str, TextEmbeddingModelSpec]:
    entries: list[dict[str, Any]] = json.loads(Path(__file__).with_name("text-embedding-models.json").read_text())
    return {
        entry["name"]: TextEmbeddingModelSpec(
            repo=entry["name"],
            revision=entry["revision"],
            dim=int(entry.get("dim", EMBEDDING_DIM)),
            max_length=int(entry.get("maxLength", DEFAULT_MAX_LENGTH)),
            files=tuple(sorted(entry["files"].items())),
            source=f"{entry['repository']}@{entry['revision']}",
        )
        for entry in entries
    }


TEXT_EMBEDDING_MODELS: dict[str, TextEmbeddingModelSpec] = _load_manifest()


def resolve_text_embedding_model(model_name: str) -> str:
    cleaned = clean_name(model_name)
    if cleaned == TEXT_EMBEDDING_MODEL_ALIAS:
        return DEFAULT_TEXT_EMBEDDING_MODEL
    return cleaned


def get_text_embedding_model_spec(model_name: str) -> TextEmbeddingModelSpec | None:
    return TEXT_EMBEDDING_MODELS.get(resolve_text_embedding_model(model_name))


def format_embedding_input(text: str, mode: EmbeddingMode = "document") -> str:
    """Apply EmbeddingGemma's asymmetric retrieval prefix for queries vs indexed documents."""
    normalized = " ".join(text.split())
    prefix = QUERY_PROMPT_PREFIX if mode == "query" else DOCUMENT_PROMPT_PREFIX
    return f"{prefix}{normalized}"


def _l2_normalize(vector: NDArray[np.float32]) -> NDArray[np.float32]:
    norm = float(np.linalg.norm(vector))
    if norm > 0.0:
        return (vector / norm).astype(np.float32)
    return vector.astype(np.float32)


def _pool_output(
    output: NDArray[np.float32],
    attention_mask: NDArray[np.int64],
    dim: int = EMBEDDING_DIM,
) -> NDArray[np.float32]:
    """Convert either 2D `[batch, dim]` or 3D `[batch, seq, dim]` ONNX output into normalized `[batch, dim]` vectors."""
    arr = np.asarray(output, dtype=np.float32)
    if arr.ndim == 3:
        mask = attention_mask.astype(np.float32)[..., None]
        summed = (arr * mask).sum(axis=1)
        counts = np.clip(mask.sum(axis=1), 1.0, None)
        pooled = summed / counts
    elif arr.ndim == 2:
        pooled = arr
    else:
        raise ValueError(f"Unexpected text embedding output rank: {arr.ndim}")

    if pooled.shape[-1] < dim:
        raise ValueError(f"Text embedding dimension {pooled.shape[-1]} is smaller than expected {dim}")
    # Matryoshka truncation to the configured 768-d space followed by unit L2 normalization.
    sliced = pooled[:, :dim]
    norms = np.linalg.norm(sliced, axis=1, keepdims=True)
    norms = np.where(norms > 0.0, norms, 1.0)
    return (sliced / norms).astype(np.float32)


class TextEmbeddingModel(InferenceModel):
    depends = []
    identity = (ModelType.TEXTUAL, ModelTask.TEXT_EMBEDDING)
    threads = 4

    def __init__(self, model_name: str, **model_kwargs: Any) -> None:
        resolved = resolve_text_embedding_model(model_name)
        super().__init__(resolved, **model_kwargs, model_format=ModelFormat.ONNX)
        self._spec = get_text_embedding_model_spec(resolved)
        self.tokenizer: Tokenizer | None = None
        self._input_names: tuple[str, ...] = ()
        self._max_length = min(self._spec.max_length, DEFAULT_MAX_LENGTH) if self._spec else DEFAULT_MAX_LENGTH
        self._dim = self._spec.dim if self._spec else EMBEDDING_DIM

    @property
    def tokenizer_file_path(self) -> Path:
        return self.model_dir / "tokenizer.json"

    @property
    def config_file_path(self) -> Path:
        return self.model_dir / "config.json"

    @property
    def cached(self) -> bool:
        return self.model_path.is_file() and self.tokenizer_file_path.is_file()

    def _download(self) -> None:
        spec = self._spec
        if spec is None:
            raise self._unavailable(
                f"{MODEL_SOURCE_ORG}/{self.model_name}",
                model_source_url(),
                "is not a supported multilingual text embedding model",
            )
        repo_id = f"{MODEL_SOURCE_ORG}/{spec.repo}"
        self._download_from_source(
            spec.repo,
            revision=spec.revision,
            allow_patterns=[f"{self.model_type.value}/*"],
        )
        for rel_path, expected_sha256 in spec.files:
            file_path = self.cache_dir / rel_path
            if not file_path.is_file():
                raise self._unavailable(repo_id, model_source_url(), reason=f"has no {rel_path}")
            if expected_sha256:
                digest = hashlib.sha256()
                with file_path.open("rb") as stream:
                    for chunk in iter(lambda: stream.read(1 << 20), b""):
                        digest.update(chunk)
                if digest.hexdigest() != expected_sha256:
                    file_path.unlink()
                    raise self._unavailable(repo_id, model_source_url(), reason=f"{rel_path} failed its checksum")

    def _load(self) -> ModelSession:
        session = super()._load()
        self._input_names = tuple(node.name for node in session.get_inputs())
        if self.config_file_path.is_file():
            try:
                cfg = json.loads(self.config_file_path.read_text(encoding="utf-8"))
                max_pos = cfg.get("max_position_embeddings") or cfg.get("max_length")
                if isinstance(max_pos, int) and max_pos > 0:
                    self._max_length = min(max_pos, DEFAULT_MAX_LENGTH)
            except Exception as error:
                log.warning(f"Could not read config for text embedding model '{self.model_name}': {error}")
        tokenizer = Tokenizer.from_file(self.tokenizer_file_path.as_posix())
        tokenizer.enable_truncation(max_length=self._max_length)
        self.tokenizer = tokenizer
        return session

    def _encode_inputs(self, texts: list[str], mode: EmbeddingMode) -> tuple[dict[str, Any], NDArray[np.int64]]:
        if self.tokenizer is None:
            raise RuntimeError("Tokenizer is not loaded")
        formatted = [format_embedding_input(text, mode=mode) for text in texts]
        encodings: list[Encoding] = [self.tokenizer.encode(item) for item in formatted]
        max_len = max((len(enc.ids) for enc in encodings), default=1)
        max_len = max(1, min(max_len, self._max_length))

        input_ids = np.zeros((len(encodings), max_len), dtype=np.int64)
        attention_mask = np.zeros((len(encodings), max_len), dtype=np.int64)
        for idx, enc in enumerate(encodings):
            length = min(len(enc.ids), max_len)
            if length > 0:
                input_ids[idx, :length] = enc.ids[:length]
                attention_mask[idx, :length] = enc.attention_mask[:length]

        feed: dict[str, Any] = {}
        if not self._input_names or "input_ids" in self._input_names:
            feed["input_ids"] = input_ids
        if not self._input_names or "attention_mask" in self._input_names:
            feed["attention_mask"] = attention_mask
        if "token_type_ids" in self._input_names:
            feed["token_type_ids"] = np.zeros_like(input_ids, dtype=np.int64)
        return feed, attention_mask

    def predict(self, *inputs: Any, **model_kwargs: Any) -> str:
        self.load()
        mode: EmbeddingMode = "query" if model_kwargs.get("mode") == "query" else "document"
        return self._predict(*inputs, mode=mode)

    def _predict(self, text: str, *, mode: EmbeddingMode = "document") -> str:
        feed, attention_mask = self._encode_inputs([text], mode=mode)
        outputs = self.session.run(None, feed)
        # Prefer a dedicated 2D sentence_embedding output when exported alongside 3D token embeddings.
        chosen = next((out for out in outputs if np.asarray(out).ndim == 2), outputs[0])
        pooled = _pool_output(chosen, attention_mask, dim=self._dim)
        return serialize_np_array(_l2_normalize(pooled[0]))

    def predict_batch(self, texts: list[str], *, mode: EmbeddingMode = "document") -> list[str]:
        if not texts:
            return []
        self.load()
        feed, attention_mask = self._encode_inputs(texts, mode=mode)
        outputs = self.session.run(None, feed)
        chosen = next((out for out in outputs if np.asarray(out).ndim == 2), outputs[0])
        pooled = _pool_output(chosen, attention_mask, dim=self._dim)
        return [serialize_np_array(row) for row in pooled]
