"""Studio captions in other languages (FL-641, FL-2377): M2M100 418M (default) and optional TranslateGemma 4B.

The server sends a project's caption lines, as text only, and asks for `frameleaf-translate` (which maps to
M2M100 418M) or `translategemma-4b` from one language into another.
- M2M100 418M (MIT, int8 CTranslate2 conversion) is the default and runs on CPU or GPU via CTranslate2.
- TranslateGemma 4B (Gemma Terms of Use, Q4_K_M GGUF) is an optional higher-quality model that runs through
  `llama-server` on workers with a GPU only.

Files come from the model source (`frameleaf/<model>/textual/*`) and are pinned by SHA-256 in
`translation-models.json`.

Lines keep their order and their count: line N of the answer is the translation of line N of the
request, so the caller keeps each line's timing. Blank lines stay blank.
"""

from __future__ import annotations

import hashlib
import json
import shutil
import threading
from pathlib import Path
from typing import Any, Literal, NamedTuple

from frameleaf_ml.config import log, model_source_url, settings
from frameleaf_ml.models.assistant_planner import LlamaServer, _llama_gpu_devices
from frameleaf_ml.models.base import MODEL_SOURCE_ORG, InferenceModel, ModelRuntimeUnavailable, ModelUnavailableError
from frameleaf_ml.schemas import ModelFormat, ModelTask, ModelType

# The name the server asks for by default. The worker maps it to M2M100 418M.
TRANSLATE_MODEL_ALIAS = "frameleaf-translate"
DEFAULT_TRANSLATE_MODEL = "m2m100-418m"
TRANSLATEGEMMA_MODEL = "translategemma-4b"

# The languages Studio offers (the ten app languages and English, FL-641), as the request names them
# (BCP 47 primary tags), mapped to M2M100's own codes. Norwegian Bokmål is `no` in M2M100.
TRANSLATION_LANGUAGES: dict[str, str] = {
    "en": "en",
    "fr": "fr",
    "es": "es",
    "de": "de",
    "it": "it",
    "pt": "pt",
    "nl": "nl",
    "pl": "pl",
    "sv": "sv",
    "da": "da",
    "nb": "no",
}

# Language names matching TranslateGemma's official prompt template.
TRANSLATEGEMMA_LANGUAGE_NAMES: dict[str, str] = {
    "en": "English",
    "fr": "French",
    "es": "Spanish",
    "de": "German",
    "it": "Italian",
    "pt": "Portuguese",
    "nl": "Dutch",
    "pl": "Polish",
    "sv": "Swedish",
    "da": "Danish",
    "nb": "Norwegian Bokmål",
}

# Bounds of one request; the server refuses larger requests before sending them.
MAX_LINES = 2000
MAX_LINE_CHARS = 1000
# Lines are translated in small batches for CTranslate2 so a long project does not hold one huge batch in memory.
BATCH_LINES = 32
LLAMA_TRANSLATE_LINE_SECONDS = 60
LLAMA_TRANSLATE_MAX_TOKENS = 512


class TranslateModelFile(NamedTuple):
    """Where a translation model lives on the model source: files under `textual/` in
    `frameleaf/<repo>`, each pinned by SHA-256."""

    repo: str
    files: tuple[tuple[str, str], ...]
    source: str
    runtime: Literal["ctranslate2", "llamacpp"] = "ctranslate2"


def _load_manifest() -> dict[str, TranslateModelFile]:
    entries: list[dict[str, Any]] = json.loads(Path(__file__).with_name("translation-models.json").read_text())
    return {
        entry["name"]: TranslateModelFile(
            entry["name"],
            tuple(sorted(entry["files"].items())),
            f"{entry['repository']}@{entry['revision']}",
            entry.get("runtime", "ctranslate2"),
        )
        for entry in entries
    }


TRANSLATE_MODELS: dict[str, TranslateModelFile] = _load_manifest()


def resolve_translate_model(model_name: str) -> str:
    """The concrete model a request names; the alias is M2M100 418M."""
    name = model_name.strip().lower()
    return DEFAULT_TRANSLATE_MODEL if name == TRANSLATE_MODEL_ALIAS else name


def get_translate_model_file(model_name: str) -> TranslateModelFile | None:
    return TRANSLATE_MODELS.get(resolve_translate_model(model_name))


def m2m_language(tag: str) -> str:
    """M2M100's code for a language Studio offers; anything else is refused."""
    code = TRANSLATION_LANGUAGES.get(tag)
    if code is None:
        raise ValueError(f"Captions cannot be translated into or from '{tag}'")
    return code


def translategemma_prompt(source: str, target: str, text: str) -> str:
    """Official Gemma 3 / TranslateGemma prompt for one caption line."""
    source_name = TRANSLATEGEMMA_LANGUAGE_NAMES.get(source)
    target_name = TRANSLATEGEMMA_LANGUAGE_NAMES.get(target)
    if source_name is None or target_name is None:
        bad = source if source_name is None else target
        raise ValueError(f"Captions cannot be translated into or from '{bad}'")
    return (
        "<start_of_turn>user\n"
        f"You are a professional {source_name} ({source}) to {target_name} ({target}) translator. "
        f"Your goal is to accurately convey the meaning and nuances of the original {source_name} text "
        f"while adhering to {target_name} grammar, vocabulary, and cultural sensitivities.\n"
        f"Produce only the {target_name} translation, without any additional explanations or commentary. "
        f"Please translate the following {source_name} text into {target_name}:\n\n\n"
        f"{text.strip()}<end_of_turn>\n"
        "<start_of_turn>model\n"
    )


def translategemma_status() -> dict[str, Any]:
    """Whether this worker can run TranslateGemma 4B (requires llama-server and a GPU)."""
    if shutil.which("llama-server") is None:
        return {"available": False, "model": TRANSLATEGEMMA_MODEL, "reason": "no-runtime"}
    if not _llama_gpu_devices():
        return {"available": False, "model": TRANSLATEGEMMA_MODEL, "reason": "no-gpu"}
    return {"available": True, "model": TRANSLATEGEMMA_MODEL, "reason": None}


def cuda_device_count() -> int:
    try:
        import ctranslate2

        return int(ctranslate2.get_cuda_device_count())
    except Exception:
        return 0


class TranslateModel(InferenceModel):
    depends = []
    identity = (ModelType.TEXTUAL, ModelTask.TRANSLATE)

    def __init__(self, model_name: str, **model_kwargs: Any) -> None:
        super().__init__(resolve_translate_model(model_name), **model_kwargs, model_format=ModelFormat.ONNX)
        self._generate_lock = threading.Lock()

    @property
    def model_path(self) -> Path:
        source = get_translate_model_file(self.model_name)
        if source is not None and source.runtime == "llamacpp":
            return self.model_dir / "model.gguf"
        return self.model_dir / "model.bin"

    @property
    def cached(self) -> bool:
        source = get_translate_model_file(self.model_name)
        return source is not None and all((self.cache_dir / path).is_file() for path, _ in source.files)

    def _download(self) -> None:
        source = get_translate_model_file(self.model_name)
        if source is None:
            # An unknown name is a missing model (503), never a generic download from the source.
            raise self._unavailable(
                f"{MODEL_SOURCE_ORG}/{self.model_name}", model_source_url(), "is not a translation model"
            )
        repo_id = f"{MODEL_SOURCE_ORG}/{source.repo}"
        self._download_from_source(source.repo, allow_patterns=[path for path, _ in source.files])
        for path, expected in source.files:
            file = self.cache_dir / path
            if not file.is_file():
                raise self._unavailable(repo_id, model_source_url(), reason=f"has no {path}")
            digest = hashlib.sha256()
            with file.open("rb") as stream:
                for chunk in iter(lambda: stream.read(1 << 20), b""):
                    digest.update(chunk)
            if digest.hexdigest() != expected:
                file.unlink()
                raise self._unavailable(repo_id, model_source_url(), reason=f"failed the checksum of {path}")

    def _load(self) -> Any:
        source = get_translate_model_file(self.model_name)
        if source is not None and source.runtime == "llamacpp":
            from frameleaf_ml.staging import cache_hashes

            binary = shutil.which("llama-server")
            if binary is None or not _llama_gpu_devices():
                raise ModelRuntimeUnavailable("TranslateGemma 4B requires a worker with a GPU and llama.cpp")
            try:
                if self.cache_dir.is_symlink() or cache_hashes(self.cache_dir) != dict(source.files):
                    raise ModelUnavailableError("Translation model cache does not match the pinned files")
            except OSError as error:
                raise ModelUnavailableError("Could not read the translation model cache") from error
            weights = next((self.cache_dir / path for path, _ in source.files if path.endswith(".gguf")), None)
            if weights is None:
                raise ModelUnavailableError("The translation model has no GGUF file")
            log.info(f"Loading translation model '{self.model_name}' with llama.cpp on GPU")
            return {"runtime": "llamacpp", "server": LlamaServer(binary, weights, gpu=True)}

        try:
            import ctranslate2
            import sentencepiece
        except ImportError as error:
            raise ModelUnavailableError(
                "This worker has no translation runtime (CTranslate2, SentencePiece)"
            ) from error
        if cuda_device_count() > 0:
            device, compute_type = "cuda", "int8_float16"
        else:
            device, compute_type = "cpu", "int8"
        log.info(f"Loading translation model '{self.model_name}' on {device} ({compute_type})")
        translator = ctranslate2.Translator(
            str(self.model_dir),
            device=device,
            compute_type=compute_type,
            intra_threads=settings.model_intra_op_threads,
        )
        tokenizer = sentencepiece.SentencePieceProcessor(model_file=str(self.model_dir / "sentencepiece.bpe.model"))
        return {"runtime": "ctranslate2", "translator": translator, "tokenizer": tokenizer}

    def _predict(self, lines: list[str], source: str, target: str, **_: Any) -> dict[str, Any]:
        """One translation per line, in order. Blank lines stay blank and are not sent to the model."""
        if len(lines) > MAX_LINES:
            raise ValueError(f"At most {MAX_LINES} lines can be translated at once")
        if any(len(line) > MAX_LINE_CHARS for line in lines):
            raise ValueError(f"A line is longer than {MAX_LINE_CHARS} characters")
        source_code, target_code = m2m_language(source), m2m_language(target)
        self.load()
        session: Any = self.session
        results = [""] * len(lines)
        pending = [(index, line.strip()) for index, line in enumerate(lines) if line.strip()]
        if source_code == target_code:
            for index, text in pending:
                results[index] = text
            return {"model": self.model_name, "translations": results}

        if session.get("runtime") == "llamacpp":
            server = session["server"]
            with self._generate_lock:
                for index, text in pending:
                    prompt = translategemma_prompt(source, target, text)
                    translated = server.complete(
                        {
                            "prompt": prompt,
                            "temperature": 0,
                            "n_predict": LLAMA_TRANSLATE_MAX_TOKENS,
                            "stop": ["<end_of_turn>", "<eos>"],
                        },
                        timeout=LLAMA_TRANSLATE_LINE_SECONDS,
                    )
                    results[index] = translated.strip()
            return {"model": self.model_name, "translations": results}

        translator, tokenizer = session["translator"], session["tokenizer"]
        for start in range(0, len(pending), BATCH_LINES):
            batch = pending[start : start + BATCH_LINES]
            tokens = [[f"__{source_code}__", *tokenizer.encode(text, out_type=str), "</s>"] for _index, text in batch]
            outputs = translator.translate_batch(
                tokens,
                target_prefix=[[f"__{target_code}__"]] * len(batch),
                beam_size=4,
                max_decoding_length=512,
            )
            for (index, _text), output in zip(batch, outputs):
                hypothesis = [token for token in output.hypotheses[0] if token != f"__{target_code}__"]
                results[index] = str(tokenizer.decode(hypothesis)).strip()
        return {"model": self.model_name, "translations": results}
