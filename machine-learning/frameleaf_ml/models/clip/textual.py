"""CLIP and M-CLIP textual encoders backed by ONNX Runtime and Hugging Face tokenizers."""

from __future__ import annotations

import json
from abc import abstractmethod
from functools import cached_property
from pathlib import Path
from typing import Any

import numpy as np
from numpy.typing import NDArray
from tokenizers import Encoding, Tokenizer

from frameleaf_ml.config import log
from frameleaf_ml.models.clip.hugging_face import HubClipModel
from frameleaf_ml.models.constants import WEBLATE_TO_FLORES200
from frameleaf_ml.models.transforms import clean_text, serialize_np_array
from frameleaf_ml.schemas import ModelSession, ModelTask, ModelType

_SINGLE_ITEM_PROVIDERS = frozenset({"MIGraphXExecutionProvider", "OpenVINOExecutionProvider"})
_DEFAULT_CONTEXT_LENGTH = 77
_DEFAULT_FLORES_LANGUAGE = "eng_Latn"


def _load_json_utf8(path: Path) -> dict[str, Any]:
    with path.open(encoding="utf-8") as stream:
        data: dict[str, Any] = json.load(stream)
    return data


def _session_accepts_batch(session: ModelSession, batch_size: int) -> bool:
    session_inputs = session.get_inputs()
    batch_dim = session_inputs[0].shape[0] if session_inputs and session_inputs[0].shape else 1
    raw_providers = getattr(session, "providers", ())
    providers = raw_providers if isinstance(raw_providers, (list, tuple, set)) else ()
    if any(provider in _SINGLE_ITEM_PROVIDERS for provider in providers):
        return False
    return batch_dim is None or isinstance(batch_dim, str) or batch_dim == batch_size


class BaseCLIPTextualEncoder(HubClipModel):
    depends = []
    identity = (ModelType.TEXTUAL, ModelTask.SEARCH)
    threads = 4

    def predict(self, *inputs: Any, **model_kwargs: Any) -> str:
        # Thread per-request `language` as a call-local argument so concurrent queries never race on shared state.
        self.load()
        if model_kwargs:
            self.configure(**model_kwargs)
        return self._predict(*inputs, language=model_kwargs.get("language"))

    def predict_batch(self, texts: list[str], **model_kwargs: Any) -> list[str]:
        if not texts:
            return []
        self.load()
        if model_kwargs:
            self.configure(**model_kwargs)
        return self._predict_batch(texts, language=model_kwargs.get("language"))

    def _predict(self, inputs: str, *, language: str | None = None) -> str:
        feed = self.tokenize(inputs, language=language)
        embedding: NDArray[np.float32] = self.session.run(None, feed)[0][0]
        return serialize_np_array(embedding)

    def _predict_batch(self, inputs: list[str], *, language: str | None = None) -> list[str]:
        if len(inputs) == 1:
            return [self._predict(inputs[0], language=language)]
        if _session_accepts_batch(self.session, len(inputs)):
            feed = self.tokenize_batch(inputs, language=language)
            embeddings: NDArray[np.float32] = self.session.run(None, feed)[0]
            return [serialize_np_array(row) for row in embeddings]
        return [self._predict(text, language=language) for text in inputs]

    def _load(self) -> ModelSession:
        session = super()._load()
        log.debug(f"Loading tokenizer for CLIP model '{self.model_name}'")
        self.tokenizer = self._load_tokenizer()
        tokenizer_kwargs = self.text_cfg.get("tokenizer_kwargs")
        self.canonicalize = isinstance(tokenizer_kwargs, dict) and tokenizer_kwargs.get("clean") == "canonicalize"
        self.is_nllb = self.model_name.startswith("nllb")
        log.debug(f"Loaded tokenizer for CLIP model '{self.model_name}'")
        return session

    @abstractmethod
    def _load_tokenizer(self) -> Tokenizer: ...

    @abstractmethod
    def tokenize(self, text: str, language: str | None = None) -> dict[str, NDArray[np.int32]]: ...

    def tokenize_batch(self, texts: list[str], language: str | None = None) -> dict[str, NDArray[np.int32]]:
        encoded = [self.tokenize(text, language=language) for text in texts]
        return {key: np.concatenate([entry[key] for entry in encoded], axis=0) for key in encoded[0]}

    @property
    def model_cfg_path(self) -> Path:
        return self.cache_dir / "config.json"

    @property
    def tokenizer_file_path(self) -> Path:
        return self.model_dir / "tokenizer.json"

    @property
    def tokenizer_cfg_path(self) -> Path:
        return self.model_dir / "tokenizer_config.json"

    @cached_property
    def model_cfg(self) -> dict[str, Any]:
        log.debug(f"Loading model config for CLIP model '{self.model_name}'")
        cfg = _load_json_utf8(self.model_cfg_path)
        log.debug(f"Loaded model config for CLIP model '{self.model_name}'")
        return cfg

    @property
    def text_cfg(self) -> dict[str, Any]:
        cfg: dict[str, Any] = self.model_cfg["text_cfg"]
        return cfg

    @cached_property
    def tokenizer_file(self) -> dict[str, Any]:
        log.debug(f"Loading tokenizer file for CLIP model '{self.model_name}'")
        cfg = _load_json_utf8(self.tokenizer_file_path)
        log.debug(f"Loaded tokenizer file for CLIP model '{self.model_name}'")
        return cfg

    @cached_property
    def tokenizer_cfg(self) -> dict[str, Any]:
        log.debug(f"Loading tokenizer config for CLIP model '{self.model_name}'")
        cfg = _load_json_utf8(self.tokenizer_cfg_path)
        log.debug(f"Loaded tokenizer config for CLIP model '{self.model_name}'")
        return cfg


class OpenClipTextualEncoder(BaseCLIPTextualEncoder):
    def _load_tokenizer(self) -> Tokenizer:
        context_length = int(self.text_cfg.get("context_length", _DEFAULT_CONTEXT_LENGTH))
        pad_token = str(self.tokenizer_cfg["pad_token"])

        tokenizer = Tokenizer.from_file(self.tokenizer_file_path.as_posix())
        pad_id = tokenizer.token_to_id(pad_token)
        if pad_id is None:
            raise ValueError(f"Pad token '{pad_token}' not found in tokenizer vocab")
        tokenizer.enable_padding(length=context_length, pad_token=pad_token, pad_id=pad_id)
        tokenizer.enable_truncation(max_length=context_length)
        return tokenizer

    def _prepare_text(self, text: str, language: str | None = None) -> str:
        normalized = clean_text(text, canonicalize=self.canonicalize)
        if not (self.is_nllb and language is not None):
            return normalized
        flores = WEBLATE_TO_FLORES200.get(language) or WEBLATE_TO_FLORES200.get(language.split("-", 1)[0])
        if flores is None:
            log.warning(f"Language '{language}' not found, defaulting to 'en'")
            flores = _DEFAULT_FLORES_LANGUAGE
        return f"{flores}{normalized}"

    def tokenize(self, text: str, language: str | None = None) -> dict[str, NDArray[np.int32]]:
        encoding: Encoding = self.tokenizer.encode(self._prepare_text(text, language))
        return {"text": np.asarray([encoding.ids], dtype=np.int32)}

    def tokenize_batch(self, texts: list[str], language: str | None = None) -> dict[str, NDArray[np.int32]]:
        prepared = [self._prepare_text(text, language) for text in texts]
        encodings: list[Encoding] = self.tokenizer.encode_batch(prepared)
        return {"text": np.asarray([enc.ids for enc in encodings], dtype=np.int32)}


class MClipTextualEncoder(OpenClipTextualEncoder):
    def tokenize(self, text: str, language: str | None = None) -> dict[str, NDArray[np.int32]]:
        encoding: Encoding = self.tokenizer.encode(clean_text(text, canonicalize=self.canonicalize))
        return {
            "input_ids": np.asarray([encoding.ids], dtype=np.int32),
            "attention_mask": np.asarray([encoding.attention_mask], dtype=np.int32),
        }

    def tokenize_batch(self, texts: list[str], language: str | None = None) -> dict[str, NDArray[np.int32]]:
        prepared = [clean_text(text, canonicalize=self.canonicalize) for text in texts]
        encodings: list[Encoding] = self.tokenizer.encode_batch(prepared)
        return {
            "input_ids": np.asarray([enc.ids for enc in encodings], dtype=np.int32),
            "attention_mask": np.asarray([enc.attention_mask for enc in encodings], dtype=np.int32),
        }
