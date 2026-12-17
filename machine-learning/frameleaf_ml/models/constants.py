import re
from typing import NamedTuple

from frameleaf_ml.config import clean_name
from frameleaf_ml.schemas import ModelSource, ModelType

_OPENCLIP_MODELS = {
    "RN101__openai",
    "RN101__yfcc15m",
    "RN50__cc12m",
    "RN50__openai",
    "RN50__yfcc15m",
    "RN50x16__openai",
    "RN50x4__openai",
    "RN50x64__openai",
    "ViT-B-16-SigLIP-256__webli",
    "ViT-B-16-SigLIP-384__webli",
    "ViT-B-16-SigLIP-512__webli",
    "ViT-B-16-SigLIP-i18n-256__webli",
    "ViT-B-16-SigLIP__webli",
    "ViT-B-16-plus-240__laion400m_e31",
    "ViT-B-16-plus-240__laion400m_e32",
    "ViT-B-16__laion400m_e31",
    "ViT-B-16__laion400m_e32",
    "ViT-B-16__openai",
    "ViT-B-32__laion2b-s34b-b79k",
    "ViT-B-32__laion2b_e16",
    "ViT-B-32__laion400m_e31",
    "ViT-B-32__laion400m_e32",
    "ViT-B-32__openai",
    "ViT-H-14-378-quickgelu__dfn5b",
    "ViT-H-14-quickgelu__dfn5b",
    "ViT-H-14__laion2b-s32b-b79k",
    "ViT-L-14-336__openai",
    "ViT-L-14-quickgelu__dfn2b",
    "ViT-L-14__laion2b-s32b-b82k",
    "ViT-L-14__laion400m_e31",
    "ViT-L-14__laion400m_e32",
    "ViT-L-14__openai",
    "ViT-L-16-SigLIP-256__webli",
    "ViT-L-16-SigLIP-384__webli",
    "ViT-SO400M-14-SigLIP-384__webli",
    "ViT-g-14__laion2b-s12b-b42k",
    "XLM-Roberta-Base-ViT-B-32__laion5b_s13b_b90k",
    "XLM-Roberta-Large-ViT-H-14__frozen_laion5b_s13b_b90k",
    "nllb-clip-base-siglip__mrl",
    "nllb-clip-base-siglip__v1",
    "nllb-clip-large-siglip__mrl",
    "nllb-clip-large-siglip__v1",
    "ViT-B-16-SigLIP2__webli",
    "ViT-B-32-SigLIP2-256__webli",
    "ViT-L-16-SigLIP2-256__webli",
    "ViT-L-16-SigLIP2-384__webli",
    "ViT-L-16-SigLIP2-512__webli",
    "ViT-SO400M-14-SigLIP2-378__webli",
    "ViT-SO400M-14-SigLIP2__webli",
    "ViT-SO400M-16-SigLIP2-256__webli",
    "ViT-SO400M-16-SigLIP2-384__webli",
    "ViT-SO400M-16-SigLIP2-512__webli",
    "ViT-gopt-16-SigLIP2-256__webli",
    "ViT-gopt-16-SigLIP2-384__webli",
}


_MCLIP_MODELS = {
    "LABSE-Vit-L-14",
    "XLM-Roberta-Large-Vit-B-16Plus",
    "XLM-Roberta-Large-Vit-B-32",
    "XLM-Roberta-Large-Vit-L-14",
}


_INSIGHTFACE_MODELS = {
    "antelopev2",
    "buffalo_s",
    "buffalo_m",
    "buffalo_l",
}


class OcrModelFile(NamedTuple):
    """Where an OCR model file lives on the model source.

    `repo` is a repository under the model source organisation, and the file is
    `<detection|recognition>/model.onnx` in it. `sha256` pins the exact export
    (RapidOCR's ONNX: 3.8.0 for PP-OCRv5, 3.10.0 for PP-OCRv6), so a mirror that
    serves other bytes is rejected.
    """

    repo: str
    sha256: str


_OCR_DET_MOBILE = OcrModelFile("PP-OCRv5_mobile", "4d97c44a20d30a81aad087d6a396b08f786c4635742afc391f6621f5c6ae78ae")
_OCR_DET_SERVER = OcrModelFile("PP-OCRv5_server", "0f8846b1d4bba223a2a2f9d9b44022fbc22cc019051a602b41a7fda9667e4cad")
_OCR_REC_MOBILE = OcrModelFile("PP-OCRv5_mobile", "5825fc7ebf84ae7a412be049820b4d86d77620f204a041697b0494669b1742c5")
_OCR_REC_SERVER = OcrModelFile("PP-OCRv5_server", "e09385400eaaaef34ceff54aeb7c4f0f1fe014c27fa8b9905d4709b65746562a")


def _ocr_lang(lang: str, sha256: str) -> tuple[OcrModelFile, OcrModelFile]:
    return _OCR_DET_MOBILE, OcrModelFile(f"{lang}__PP-OCRv5_mobile", sha256)


def _ocr_v6(size: str, detection_sha256: str, recognition_sha256: str) -> tuple[OcrModelFile, OcrModelFile]:
    """PP-OCRv6 ships a detector and a recogniser per size; both files live in `frameleaf/PP-OCRv6_<size>`."""
    return OcrModelFile(f"PP-OCRv6_{size}", detection_sha256), OcrModelFile(f"PP-OCRv6_{size}", recognition_sha256)


# The one place an OCR model name maps to its (detection, recognition) files on the model source.
# Language variants share the Chinese/English detector and only differ in the recogniser.
_PADDLE_MODELS: dict[str, tuple[OcrModelFile, OcrModelFile]] = {
    "PP-OCRv5_server": (_OCR_DET_SERVER, _OCR_REC_SERVER),
    "PP-OCRv5_mobile": (_OCR_DET_MOBILE, _OCR_REC_MOBILE),
    "CH__PP-OCRv5_server": (_OCR_DET_SERVER, _OCR_REC_SERVER),
    "CH__PP-OCRv5_mobile": (_OCR_DET_MOBILE, _OCR_REC_MOBILE),
    "EL__PP-OCRv5_mobile": _ocr_lang("EL", "b4368bccd557123c702b7549fee6cd1e94b581337d1c9b65310f109131542b7f"),
    "EN__PP-OCRv5_mobile": _ocr_lang("EN", "c3461add59bb4323ecba96a492ab75e06dda42467c9e3d0c18db5d1d21924be8"),
    "ESLAV__PP-OCRv5_mobile": _ocr_lang("ESLAV", "08705d6721849b1347d26187f15a5e362c431963a2a62bfff4feac578c489aab"),
    "KOREAN__PP-OCRv5_mobile": _ocr_lang("KOREAN", "cd6e2ea50f6943ca7271eb8c56a877a5a90720b7047fe9c41a2e541a25773c9b"),
    "LATIN__PP-OCRv5_mobile": _ocr_lang("LATIN", "b20bd37c168a570f583afbc8cd7925603890efbcdc000a59e22c269d160b5f5a"),
    "TH__PP-OCRv5_mobile": _ocr_lang("TH", "de541dd83161c241ff426f7ecfd602a0ba77d686cf3ab9a6c255ea82fd08006e"),
    # PP-OCRv6 (multilingual: Chinese, Japanese, English and Latin-script languages; tiny has no Japanese).
    # Pinned to RapidOCR 3.10.0's ONNX exports (its default_models.yaml), which embed their character set.
    "PP-OCRv6_tiny": _ocr_v6(
        "tiny",
        "f42c0fbd294d95eac1a550e131b277dac97462c8025fa4b6c3cec1b7894bd3d5",
        "e16e242de5937ad92609223f19bc2aff3727ee40b095f996907c24749bad251b",
    ),
    "PP-OCRv6_small": _ocr_v6(
        "small",
        "090f04abcd9d9a7498bc4ebf677e4cb9bdce1fe4197ddb7e529f1ef44e1ff94f",
        "6f327246b50388f3c176ae304bd95767ea6dc0c9ae92153ef8cbe210b3c14884",
    ),
    "PP-OCRv6_medium": _ocr_v6(
        "medium",
        "92078b7355007ccfffcd4c8cd441a3afd4538904d06881b29a155e1e679907c2",
        "eef444829dbbe18d7fea59a3f6eb75647518d2b3a9568d27c92e42940204894b",
    ),
}


def get_ocr_model_file(model_name: str, model_type: ModelType) -> OcrModelFile:
    detection, recognition = _PADDLE_MODELS[clean_name(model_name)]
    return detection if model_type == ModelType.DETECTION else recognition


class InpaintModelFile(NamedTuple):
    """Where an inpainting model lives on the model source: `visual/model.onnx` in `frameleaf/<repo>`.

    `sha256` pins the exact export, so a mirror that serves other bytes is rejected.
    """

    repo: str
    sha256: str
    source: str


# Clean Up Remove fills (owner decision 2026-10-08): LaMa big-lama, Apache-2.0
# (https://github.com/advimman/lama), as the fp32 ONNX export by Carve
# (https://huggingface.co/Carve/LaMa-ONNX, lama_fp32.onnx at revision c3c0c9e468934d62e79c329e35d82dd09ff8c444).
# The Frameleaf model mirror serves that file unchanged as frameleaf/frameleaf-inpaint/visual/model.onnx.
_INPAINT_MODELS: dict[str, InpaintModelFile] = {
    "frameleaf-inpaint": InpaintModelFile(
        "frameleaf-inpaint",
        "1faef5301d78db7dda502fe59966957ec4b79dd64e16f03ed96913c7a4eb68d6",
        "Carve/LaMa-ONNX@c3c0c9e468934d62e79c329e35d82dd09ff8c444:lama_fp32.onnx",
    ),
}


def get_inpaint_model_file(model_name: str) -> InpaintModelFile | None:
    return _INPAINT_MODELS.get(clean_name(model_name))


SUPPORTED_PROVIDERS = [
    "nv_tensorrt_rtx",
    "CUDAExecutionProvider",
    "MIGraphXExecutionProvider",
    "OpenVINOExecutionProvider",
    "DmlExecutionProvider",
    "CoreMLExecutionProvider",
    "CPUExecutionProvider",
]

RKNN_SUPPORTED_SOCS = ["rk3566", "rk3568", "rk3576", "rk3588"]
RKNN_COREMASK_SUPPORTED_SOCS = ["rk3576", "rk3588"]


WEBLATE_TO_FLORES200 = {
    "af": "afr_Latn",
    "ar": "arb_Arab",
    "az": "azj_Latn",
    "be": "bel_Cyrl",
    "bg": "bul_Cyrl",
    "ca": "cat_Latn",
    "cs": "ces_Latn",
    "da": "dan_Latn",
    "de": "deu_Latn",
    "el": "ell_Grek",
    "en": "eng_Latn",
    "es": "spa_Latn",
    "et": "est_Latn",
    "fa": "pes_Arab",
    "fi": "fin_Latn",
    "fr": "fra_Latn",
    "he": "heb_Hebr",
    "hi": "hin_Deva",
    "hr": "hrv_Latn",
    "hu": "hun_Latn",
    "hy": "hye_Armn",
    "id": "ind_Latn",
    "it": "ita_Latn",
    "ja": "jpn_Hira",
    "kmr": "kmr_Latn",
    "ko": "kor_Hang",
    "lb": "ltz_Latn",
    "lt": "lit_Latn",
    "lv": "lav_Latn",
    "mfa": "zsm_Latn",
    "mk": "mkd_Cyrl",
    "mn": "khk_Cyrl",
    "mr": "mar_Deva",
    "ms": "zsm_Latn",
    "nb-NO": "nob_Latn",
    "nn": "nno_Latn",
    "nl": "nld_Latn",
    "pl": "pol_Latn",
    "pt-BR": "por_Latn",
    "pt": "por_Latn",
    "ro": "ron_Latn",
    "ru": "rus_Cyrl",
    "sk": "slk_Latn",
    "sl": "slv_Latn",
    "sr-Cyrl": "srp_Cyrl",
    "sv": "swe_Latn",
    "ta": "tam_Taml",
    "te": "tel_Telu",
    "th": "tha_Thai",
    "tr": "tur_Latn",
    "uk": "ukr_Cyrl",
    "ur": "urd_Arab",
    "vi": "vie_Latn",
    "zh-CN": "zho_Hans",
    "zh-Hans": "zho_Hans",
    "zh-TW": "zho_Hant",
}


def _published_model_source(model_name: str) -> ModelSource | None:
    cleaned_name = clean_name(model_name)

    if cleaned_name in _INSIGHTFACE_MODELS:
        return ModelSource.INSIGHTFACE

    if cleaned_name in _MCLIP_MODELS:
        return ModelSource.MCLIP

    if cleaned_name in _OPENCLIP_MODELS:
        return ModelSource.OPENCLIP

    if cleaned_name in _PADDLE_MODELS:
        return ModelSource.PADDLE

    return None


_HUGGING_FACE_REPOSITORY = re.compile(r"[A-Za-z0-9][A-Za-z0-9_.-]{0,95}/[A-Za-z0-9][A-Za-z0-9_.-]{0,95}")


def is_custom_clip_model(model_name: str) -> bool:
    """A well-formed ``org/name`` outside the published lists: a person's own Hugging Face search model."""
    return (
        _HUGGING_FACE_REPOSITORY.fullmatch(model_name) is not None
        and ".." not in model_name
        and "--" not in model_name
        and _published_model_source(model_name) is None
    )


def get_model_source(model_name: str) -> ModelSource | None:
    if is_custom_clip_model(model_name):
        return ModelSource.OPENCLIP
    return _published_model_source(model_name)


class TranscribeModelFile(NamedTuple):
    """Where a Whisper model lives on the model source: the CTranslate2 conversion under `audio/` in
    `frameleaf/<repo>`.

    `files` pins every file by SHA-256, so a mirror that serves other bytes is rejected. `gpu` marks the
    model chosen when the worker has a CUDA GPU; the other is the CPU-friendly default.
    """

    repo: str
    files: tuple[tuple[str, str], ...]
    source: str
    gpu: bool


# The name the server asks for. The worker maps it to one of the models below (see transcribe.py).
TRANSCRIBE_MODEL_ALIAS = "frameleaf-transcribe"

# Studio captions (owner decision 2026-10-09): OpenAI Whisper (MIT, https://github.com/openai/whisper)
# as CTranslate2 conversions for faster-whisper. The Frameleaf model mirror serves each file unchanged
# under frameleaf/<repo>/audio/.
_TRANSCRIBE_MODELS: dict[str, TranscribeModelFile] = {
    "whisper-large-v3-turbo": TranscribeModelFile(
        "whisper-large-v3-turbo",
        (
            ("audio/model.bin", "e76620f83d5f5b69efd3d87e3dc180c1bd21df9fbebacfd4335e5e1efcc018da"),
            ("audio/config.json", "b0253ea6c0d3bea6b1e19e91a02acfd3b53f4467362efcb5a3e6b16c9b3a9b7e"),
            ("audio/preprocessor_config.json", "7ccc62c6f2765af1f3b46c00c9b5894426835a05021c8b9c01eecb6dfb542711"),
            ("audio/tokenizer.json", "297b13372ac43916285644fb9687add3cc62ee2a1adb60da3dc25cc94c1871fd"),
            ("audio/vocabulary.json", "c69260f2ab26d659b7c398f9a2b2b48ed0df16c3b47d7326782fd9cba71690c1"),
        ),
        "dropbox-dash/faster-whisper-large-v3-turbo@0a363e9161cbc7ed1431c9597a8ceaf0c4f78fcf",
        True,
    ),
    "whisper-small": TranscribeModelFile(
        "whisper-small",
        (
            ("audio/model.bin", "3e305921506d8872816023e4c273e75d2419fb89b24da97b4fe7bce14170d671"),
            ("audio/config.json", "b55496ac7940a7ae47d2c01eab40edfd8701feec1229d9cce3b40014383fb828"),
            ("audio/tokenizer.json", "fb7b63191e9bb045082c79fd742a3106a12c99513ab30df4a0d47fa6cb6fd0ab"),
            ("audio/vocabulary.txt", "34ce3fe1c5041027b3f8d42912270993f986dbc4bb34cf27f951e34a1e453913"),
        ),
        "Systran/faster-whisper-small@536b0662742c02347bc0e980a01041f333bce120",
        False,
    ),
    "whisper-large-v3": TranscribeModelFile(
        "whisper-large-v3",
        (
            ("audio/model.bin", "69f74147e3334731bc3a76048724833325d2ec74642fb52620eda87352e3d4f1"),
            ("audio/config.json", "a9306624f5ec14270a014b647e5c316b6e03a662c369758d1b90697a7b0655b9"),
            ("audio/preprocessor_config.json", "7ccc62c6f2765af1f3b46c00c9b5894426835a05021c8b9c01eecb6dfb542711"),
            ("audio/tokenizer.json", "6d8cbd7cd0d8d5815e478dac67b85a26bbe77c1f5e0c6d76d1ce2abc0e5f21ca"),
            ("audio/vocabulary.json", "c69260f2ab26d659b7c398f9a2b2b48ed0df16c3b47d7326782fd9cba71690c1"),
        ),
        "Systran/faster-whisper-large-v3@edaa852ec7e145841d8ffdb056a99866b5f0a478",
        True,
    ),
    "parakeet-tdt-0.6b-v3": TranscribeModelFile(
        "parakeet-tdt-0.6b-v3",
        (
            ("nemo128.onnx", "a9fde1486ebfcc08f328d75ad4610c67835fea58c73ba57e3209a6f6cf019e9f"),
            ("encoder-model.int8.onnx", "6841e49453924d6320df2e830d9916683857ef613c3662491c67a6ba8cf2016d"),
            ("decoder_joint-model.int8.onnx", "63a6cd892244e5dbdd8b41541514f2643c7d3c7c454f9adcdf99ca31acb802d0"),
            ("vocab.txt", "d58544679ea4bc6ac563d1f545eb7d474bd6cfa467f0a6e2c1dc1c7d37e3c35d"),
        ),
        "frameleaf/parakeet-tdt-0.6b-v3@9b7613c2e358251021f94da279da6d18ff39a623",
        True,
    ),
}


def is_parakeet_model(model_name: str) -> bool:
    short = model_name.rsplit("/", 1)[-1]
    return short in {"parakeet-tdt-0.6b-v3", "parakeet-tdt-06b-v3"}


def get_transcribe_model_file(model_name: str) -> TranscribeModelFile | None:
    short = model_name.rsplit("/", 1)[-1]
    if short in _TRANSCRIBE_MODELS:
        return _TRANSCRIBE_MODELS[short]
    cleaned = clean_name(short)
    for key, spec in _TRANSCRIBE_MODELS.items():
        if clean_name(key) == cleaned:
            return spec
    return None


def default_transcribe_model(gpu: bool) -> str:
    return next(name for name, model in _TRANSCRIBE_MODELS.items() if model.gpu == gpu)


class MusicModelFile(NamedTuple):
    """Where the music model lives on the model source: ONNX files under `audio/` in `frameleaf/<repo>`.

    `files` pins every file by SHA-256, so a mirror that serves other bytes is rejected.
    """

    repo: str
    files: tuple[tuple[str, str], ...]
    source: str


# The name the server asks for when it wants new music for a Studio movie (FL-561).
MUSIC_MODEL_ALIAS = "frameleaf-music"

# Make a movie (FL-561, owner decision 2026-10-26): MusicGen small (CC-BY-NC-4.0; personal use on the
# user's own server, a home-network worker or a Frameleaf Cloud container, FL-451) as the 8-bit ONNX
# export the Studio engine already admits (studio/rights-approval.json, model:Xenova/musicgen-small at
# 6a8096dabfff72909ef5eae41461408e29ae20fd). The Frameleaf model mirror serves each file unchanged
# under frameleaf/musicgen-small/audio/.
_MUSIC_MODELS: dict[str, MusicModelFile] = {
    "musicgen-small": MusicModelFile(
        "musicgen-small",
        (
            ("audio/tokenizer.json", "a45ba2af379e1d559dbbdf176bb6a338945019534a20e15e07d22bbd0a7544b3"),
            ("audio/text_encoder.onnx", "336afda84d24205409f20e71da691e5c21585e32aa86e3e38d73543ac6d481fc"),
            ("audio/decoder_model_merged.onnx", "9dade5431ef5f3690cde7449d8e881b2d596d1ee5c6472752787d7d470d67091"),
            ("audio/encodec_decode.onnx", "847918300a85c9a8f93333f482c5740e07c4e2599faed839bbec73fd0d588073"),
        ),
        "Xenova/musicgen-small@6a8096dabfff72909ef5eae41461408e29ae20fd",
    ),
}


def resolve_music_model(model_name: str) -> str:
    """The concrete music model a request names; the alias is MusicGen small."""
    name = clean_name(model_name)
    return "musicgen-small" if name == MUSIC_MODEL_ALIAS else name


def get_music_model_file(model_name: str) -> MusicModelFile | None:
    return _MUSIC_MODELS.get(resolve_music_model(model_name))


DESKTOP_VLM_MODELS: dict[str, str] = {
    "Qwen/Qwen2.5-VL-3B-Instruct": "Qwen2.5-VL-3B-Instruct",
    "Qwen2.5-VL-3B-Instruct": "Qwen2.5-VL-3B-Instruct",
    "Qwen/Qwen3.5-4B": "Qwen3.5-4B",
    "Qwen3.5-4B": "Qwen3.5-4B",
    "google/gemma-4-E4B": "gemma-4-E4B",
    "gemma-4-E4B": "gemma-4-E4B",
    "Qwen/Qwen2.5-VL-7B-Instruct": "Qwen2.5-VL-7B-Instruct",
    "Qwen2.5-VL-7B-Instruct": "Qwen2.5-VL-7B-Instruct",
    "Qwen/Qwen3.5-9B": "Qwen3.5-9B",
    "Qwen3.5-9B": "Qwen3.5-9B",
    "google/gemma-4-12B": "gemma-4-12B",
    "gemma-4-12B": "gemma-4-12B",
    "Qwen/Qwen3.5-27B": "Qwen3.5-27B",
    "Qwen3.5-27B": "Qwen3.5-27B",
    "Qwen/Qwen3.5-35B-A3B": "Qwen3.5-35B-A3B",
    "Qwen3.5-35B-A3B": "Qwen3.5-35B-A3B",
    "Qwen/Qwen2.5-VL-32B-Instruct": "Qwen2.5-VL-32B-Instruct",
    "Qwen2.5-VL-32B-Instruct": "Qwen2.5-VL-32B-Instruct",
}

DESKTOP_WORKLOAD_KEYS: tuple[str, ...] = (
    "clip",
    "ocr",
    "face",
    "description",
    "face-eye-score",
    "animal-detect",
    "animal-embed",
    "nsfw-detection",
    "inpaint",
    "scan-split",
    "video-moment-captions",
    "subject-matte",
    "voice-cleanup",
    "music-gen",
    "speech-transcribe",
    "speech-translate",
    "assistant-plan",
    "restoration-faithful",
    "restoration-creative",
    "photo-repair",
    "colourise",
    "interpolation",
    "generative-edit",
    "semantic-mask",
)
