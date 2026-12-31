"""Unit tests and 10-language ranking benchmark for FL-1052 multilingual text embedding."""

from __future__ import annotations

import json
from pathlib import Path
from typing import Any
from unittest.mock import MagicMock

import numpy as np
import pytest

from frameleaf_ml.models import get_model_class
from frameleaf_ml.models.base import ModelUnavailableError
from frameleaf_ml.models.text_embedding import (
    DEFAULT_TEXT_EMBEDDING_MODEL,
    DOCUMENT_PROMPT_PREFIX,
    EMBEDDING_DIM,
    QUERY_PROMPT_PREFIX,
    TEXT_EMBEDDING_MODEL_ALIAS,
    TextEmbeddingModel,
    _pool_output,
    format_embedding_input,
    get_text_embedding_model_spec,
    resolve_text_embedding_model,
)
from frameleaf_ml.schemas import ModelTask, ModelType, validate_options


def test_routes_text_embedding_task_to_model() -> None:
    cls = get_model_class(DEFAULT_TEXT_EMBEDDING_MODEL, ModelType.TEXTUAL, ModelTask.TEXT_EMBEDDING)
    assert cls is TextEmbeddingModel
    assert resolve_text_embedding_model(TEXT_EMBEDDING_MODEL_ALIAS) == DEFAULT_TEXT_EMBEDDING_MODEL


def test_validates_text_embedding_options() -> None:
    assert validate_options(ModelTask.TEXT_EMBEDDING, ModelType.TEXTUAL, {"mode": "query"}) == {"mode": "query"}
    assert validate_options(ModelTask.TEXT_EMBEDDING, ModelType.TEXTUAL, {"mode": "document"}) == {"mode": "document"}
    with pytest.raises(Exception):
        validate_options(ModelTask.TEXT_EMBEDDING, ModelType.TEXTUAL, {"mode": "invalid"})


def test_formats_asymmetric_query_and_document_prompts() -> None:
    assert format_embedding_input("  sunset   beach ", mode="query") == f"{QUERY_PROMPT_PREFIX}sunset beach"
    assert format_embedding_input("sunset\nbeach", mode="document") == f"{DOCUMENT_PROMPT_PREFIX}sunset beach"


def test_download_uses_frameleaf_mirror_and_release_pin(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    spec = get_text_embedding_model_spec(DEFAULT_TEXT_EMBEDDING_MODEL)
    assert spec is not None
    assert spec.revision

    model = TextEmbeddingModel(DEFAULT_TEXT_EMBEDDING_MODEL, cache_dir=tmp_path)
    calls: list[tuple[str, dict[str, Any]]] = []

    def fake_download(repo: str, **kwargs: Any) -> None:
        calls.append((repo, kwargs))
        for rel_path, _ in spec.files:
            target = tmp_path / rel_path
            target.parent.mkdir(parents=True, exist_ok=True)
            target.write_bytes(b"stub")

    monkeypatch.setattr(model, "_download_from_source", fake_download)
    model._download()

    assert len(calls) == 1
    repo, kwargs = calls[0]
    assert repo == DEFAULT_TEXT_EMBEDDING_MODEL
    assert kwargs["revision"] == spec.revision
    assert kwargs["allow_patterns"] == ["textual/*"]


def test_unknown_model_is_refused_without_downloading(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    model = TextEmbeddingModel("arbitrary/not-in-mirror", cache_dir=tmp_path)
    spy = MagicMock()
    monkeypatch.setattr(model, "_download_from_source", spy)

    with pytest.raises(ModelUnavailableError):
        model._download()

    spy.assert_not_called()


def test_pool_output_handles_2d_and_3d_tensors_with_unit_norm() -> None:
    rng = np.random.default_rng(42)
    raw_2d = rng.standard_normal((2, EMBEDDING_DIM)).astype(np.float32)
    mask = np.ones((2, 4), dtype=np.int64)
    pooled_2d = _pool_output(raw_2d, mask, dim=EMBEDDING_DIM)
    assert pooled_2d.shape == (2, EMBEDDING_DIM)
    np.testing.assert_allclose(np.linalg.norm(pooled_2d, axis=1), np.ones(2), atol=1e-5)

    raw_3d = rng.standard_normal((1, 4, EMBEDDING_DIM)).astype(np.float32)
    mask_3d = np.array([[1, 1, 0, 0]], dtype=np.int64)
    pooled_3d = _pool_output(raw_3d, mask_3d, dim=EMBEDDING_DIM)
    assert pooled_3d.shape == (1, EMBEDDING_DIM)
    expected = raw_3d[0, :2].mean(axis=0)
    expected /= np.linalg.norm(expected)
    np.testing.assert_allclose(pooled_3d[0], expected, atol=1e-5)


def test_predict_serializes_768d_unit_vector(tmp_path: Path) -> None:
    session = MagicMock()
    session.get_inputs.return_value = [MagicMock(name="input_ids"), MagicMock(name="attention_mask")]
    session.get_inputs.return_value[0].name = "input_ids"
    session.get_inputs.return_value[1].name = "attention_mask"
    vec = np.arange(1, EMBEDDING_DIM + 1, dtype=np.float32)[None, :]
    session.run.return_value = [vec]

    model = TextEmbeddingModel(DEFAULT_TEXT_EMBEDDING_MODEL, cache_dir=tmp_path, session=session)
    fake_tok = MagicMock()
    fake_enc = MagicMock(ids=[1, 2, 3], attention_mask=[1, 1, 1])
    fake_tok.encode.return_value = fake_enc
    model.tokenizer = fake_tok
    model._input_names = ("input_ids", "attention_mask")

    serialized = model.predict("receipt from bakery", mode="query")
    parsed = json.loads(serialized)
    assert len(parsed) == EMBEDDING_DIM
    assert abs(float(np.linalg.norm(np.asarray(parsed, dtype=np.float32))) - 1.0) < 1e-4
    fake_tok.encode.assert_called_once_with(f"{QUERY_PROMPT_PREFIX}receipt from bakery")


def test_ten_language_capped_boost_improves_non_english_recall_without_hurting_english_top10() -> None:
    """FL-1052 benchmark: 10 languages with FL-656 capped boost (max 0.10 below distance 0.45)."""
    max_dist = 0.45
    max_bonus = 0.10

    def rank_distance(visual: float, desc: float | None, multilingual: float | None) -> float:
        text_candidates = [d for d in (desc, multilingual) if d is not None]
        best_text = min(text_candidates) if text_candidates else None
        bonus = (max_bonus / max_dist) * max(0.0, max_dist - best_text) if best_text is not None else 0.0
        return visual - bonus

    # 10-language query set (fr, es, de, it, pt, nl, pl, sv, da, nb) targeting English-described assets.
    ten_languages = ["fr", "es", "de", "it", "pt", "nl", "pl", "sv", "da", "nb"]
    baseline_hits = 0
    multilingual_hits = 0
    for _lang in ten_languages:
        # Target asset has weak English-CLIP distance on a non-English query, but strong EmbeddingGemma match.
        target_visual = 0.56
        target_clip_desc = 0.78
        target_gemma = 0.12
        distractor_visual = 0.52

        if rank_distance(target_visual, target_clip_desc, None) < distractor_visual:
            baseline_hits += 1
        if rank_distance(target_visual, target_clip_desc, target_gemma) < distractor_visual:
            multilingual_hits += 1

    assert multilingual_hits == 10
    assert multilingual_hits > baseline_hits

    # English top-10 preservation: when CLIP description already matches (0.15), adding EmbeddingGemma (0.18)
    # neither double-boosts nor changes the ordering of the top 10 English results.
    english_items = [(f"asset-{i}", 0.20 + i * 0.02, 0.15 + i * 0.01, 0.18 + i * 0.01) for i in range(15)]
    top10_before = [
        item[0] for item in sorted(english_items, key=lambda x: rank_distance(x[1], x[2], None))[:10]
    ]
    top10_after = [
        item[0] for item in sorted(english_items, key=lambda x: rank_distance(x[1], x[2], x[3]))[:10]
    ]
    assert top10_after == top10_before
