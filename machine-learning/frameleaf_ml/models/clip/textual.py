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


class BaseCLIPTextualEncoder(HubClipModel):
    depends = []
    identity = (ModelType.TEXTUAL, ModelTask.SEARCH)
    threads = 4  # lower search latency

    def predict(self, *inputs: Any, **model_kwargs: Any) -> str:
        # `language` is a per-request option (the query locale). The base
        # predict() applies options via configure() and then calls _predict()
        # without forwarding them — stashing `language` on the instance would
        # put per-request state on the shared, cached encoder (ModelCache reuses
        # one instance across requests) and race across concurrent searches in
        # different languages. Mirror the base flow but thread `language`
        # straight through to _predict() as a call-local argument, so there is
        # no shared mutable state to race on.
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
        tokens = self.tokenize(inputs, language=language)
        res: NDArray[np.float32] = self.session.run(None, tokens)[0][0]
        return serialize_np_array(res)

    def _predict_batch(self, inputs: list[str], *, language: str | None = None) -> list[str]:
        if len(inputs) == 1:
            return [self._predict(inputs[0], language=language)]
        session_inputs = self.session.get_inputs()
        batch_dim = session_inputs[0].shape[0] if session_inputs and session_inputs[0].shape else 1
        raw_providers = getattr(self.session, "providers", ())
        providers = raw_providers if isinstance(raw_providers, (list, tuple, set)) else ()
        provider_supports_batch = (
            "MIGraphXExecutionProvider" not in providers and "OpenVINOExecutionProvider" not in providers
        )
        if provider_supports_batch and (batch_dim is None or isinstance(batch_dim, str) or batch_dim == len(inputs)):
            tokens = self.tokenize_batch(inputs, language=language)
            res: NDArray[np.float32] = self.session.run(None, tokens)[0]
            return [serialize_np_array(row) for row in res]
        return [self._predict(text, language=language) for text in inputs]

    def _load(self) -> ModelSession:
        session = super()._load()
        log.debug(f"Loading tokenizer for CLIP model '{self.model_name}'")
        self.tokenizer = self._load_tokenizer()
        tokenizer_kwargs: dict[str, Any] | None = self.text_cfg.get("tokenizer_kwargs")
        self.canonicalize = tokenizer_kwargs is not None and tokenizer_kwargs.get("clean") == "canonicalize"
        self.is_nllb = self.model_name.startswith("nllb")
        log.debug(f"Loaded tokenizer for CLIP model '{self.model_name}'")

        return session

    @abstractmethod
    def _load_tokenizer(self) -> Tokenizer:
        pass

    @abstractmethod
    def tokenize(self, text: str, language: str | None = None) -> dict[str, NDArray[np.int32]]:
        pass

    def tokenize_batch(self, texts: list[str], language: str | None = None) -> dict[str, NDArray[np.int32]]:
        per_item = [self.tokenize(text, language=language) for text in texts]
        return {key: np.concatenate([item[key] for item in per_item], axis=0) for key in per_item[0]}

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
        with self.model_cfg_path.open(encoding="utf-8") as stream:
            model_cfg: dict[str, Any] = json.load(stream)
        log.debug(f"Loaded model config for CLIP model '{self.model_name}'")
        return model_cfg

    @property
    def text_cfg(self) -> dict[str, Any]:
        text_cfg: dict[str, Any] = self.model_cfg["text_cfg"]
        return text_cfg

    @cached_property
    def tokenizer_file(self) -> dict[str, Any]:
        log.debug(f"Loading tokenizer file for CLIP model '{self.model_name}'")
        with self.tokenizer_file_path.open(encoding="utf-8") as stream:
            tokenizer_file: dict[str, Any] = json.load(stream)
        log.debug(f"Loaded tokenizer file for CLIP model '{self.model_name}'")
        return tokenizer_file

    @cached_property
    def tokenizer_cfg(self) -> dict[str, Any]:
        log.debug(f"Loading tokenizer config for CLIP model '{self.model_name}'")
        with self.tokenizer_cfg_path.open(encoding="utf-8") as stream:
            tokenizer_cfg: dict[str, Any] = json.load(stream)
        log.debug(f"Loaded tokenizer config for CLIP model '{self.model_name}'")
        return tokenizer_cfg


class OpenClipTextualEncoder(BaseCLIPTextualEncoder):
    def _load_tokenizer(self) -> Tokenizer:
        context_length: int = self.text_cfg.get("context_length", 77)
        pad_token: str = self.tokenizer_cfg["pad_token"]

        tokenizer: Tokenizer = Tokenizer.from_file(self.tokenizer_file_path.as_posix())

        pad_id = tokenizer.token_to_id(pad_token)
        if pad_id is None:
            raise ValueError(f"Pad token '{pad_token}' not found in tokenizer vocab")
        tokenizer.enable_padding(length=context_length, pad_token=pad_token, pad_id=pad_id)
        tokenizer.enable_truncation(max_length=context_length)

        return tokenizer

    def _prepare_text(self, text: str, language: str | None = None) -> str:
        text = clean_text(text, canonicalize=self.canonicalize)
        if self.is_nllb and language is not None:
            flores_code = WEBLATE_TO_FLORES200.get(language)
            if flores_code is None:
                no_country = language.split("-")[0]
                flores_code = WEBLATE_TO_FLORES200.get(no_country)
                if flores_code is None:
                    log.warning(f"Language '{language}' not found, defaulting to 'en'")
                    flores_code = "eng_Latn"
            text = f"{flores_code}{text}"
        return text

    def tokenize(self, text: str, language: str | None = None) -> dict[str, NDArray[np.int32]]:
        tokens: Encoding = self.tokenizer.encode(self._prepare_text(text, language))
        return {"text": np.array([tokens.ids], dtype=np.int32)}

    def tokenize_batch(self, texts: list[str], language: str | None = None) -> dict[str, NDArray[np.int32]]:
        prepared = [self._prepare_text(text, language) for text in texts]
        encodings: list[Encoding] = self.tokenizer.encode_batch(prepared)
        return {"text": np.array([encoding.ids for encoding in encodings], dtype=np.int32)}


class MClipTextualEncoder(OpenClipTextualEncoder):
    def tokenize(self, text: str, language: str | None = None) -> dict[str, NDArray[np.int32]]:
        text = clean_text(text, canonicalize=self.canonicalize)
        tokens: Encoding = self.tokenizer.encode(text)
        return {
            "input_ids": np.array([tokens.ids], dtype=np.int32),
            "attention_mask": np.array([tokens.attention_mask], dtype=np.int32),
        }

    def tokenize_batch(self, texts: list[str], language: str | None = None) -> dict[str, NDArray[np.int32]]:
        prepared = [clean_text(text, canonicalize=self.canonicalize) for text in texts]
        encodings: list[Encoding] = self.tokenizer.encode_batch(prepared)
        return {
            "input_ids": np.array([encoding.ids for encoding in encodings], dtype=np.int32),
            "attention_mask": np.array([encoding.attention_mask for encoding in encodings], dtype=np.int32),
        }
