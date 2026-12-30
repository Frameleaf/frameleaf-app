from __future__ import annotations

from collections.abc import Sequence
from enum import StrEnum
from typing import Any, Literal, NotRequired, Protocol, TypedDict, TypeVar

import numpy as np
import numpy.typing as npt
import orjson
from fastapi.responses import JSONResponse
from pydantic import BaseModel, ConfigDict, Field, field_validator

T = TypeVar("T")

# Hard upper bound on externally provided VLM prompts as defense-in-depth alongside multipart caps.
MAX_EXTERNAL_PROMPT_LENGTH = 64 * 1024


class ORJSONResponse(JSONResponse):
    """FastAPI JSON response backed by orjson with native NumPy serialization."""

    def render(self, content: Any) -> bytes:
        return orjson.dumps(content, option=orjson.OPT_SERIALIZE_NUMPY)


class BoundingBox(TypedDict):
    x1: int
    y1: int
    x2: int
    y2: int


class ModelTask(StrEnum):
    FACIAL_RECOGNITION = "facial-recognition"
    FACE_EYE_SCORE = "face-eye-score"
    SEARCH = "clip"
    TEXT_EMBEDDING = "text-embedding"
    OCR = "ocr"
    IMAGE_DESCRIPTION = "image-description-tagging"
    VIDEO_MOMENT_CAPTIONS = "video-moment-captions"
    NSFW_DETECTION = "nsfw-detection"
    SEMANTIC_MASK = "semantic-mask"
    INPAINT = "inpaint"
    TRANSCRIBE = "transcribe"
    SPEECH_TRANSCRIBE = "speech-transcribe"
    MUSIC = "music"
    MUSIC_GEN = "music-gen"
    SUBJECT_MATTE = "subject-matte"
    VOICE_CLEANUP = "voice-cleanup"
    TRANSLATE = "translate"
    SPEECH_TRANSLATE = "speech-translate"
    ASSISTANT_PLAN = "assistant-plan"
    SCAN_SPLIT = "scan-split"
    PET_RECOGNITION = "pet-recognition"
    ANIMAL_DETECT = "animal-detect"
    ANIMAL_EMBED = "animal-embed"
    GENERATIVE_EDIT = "generative-edit"
    RESTORATION_FAITHFUL = "restoration-faithful"
    RESTORATION_CREATIVE = "restoration-creative"
    PHOTO_REPAIR = "photo-repair"
    COLOURISE = "colourise"
    INTERPOLATION = "interpolation"
    DEPTH_ESTIMATION = "depth-estimation"


class ModelType(StrEnum):
    CLASSIFICATION = "classification"
    DETECTION = "detection"
    RECOGNITION = "recognition"
    EMBEDDING = "embedding"
    TEXTUAL = "textual"
    VISUAL = "visual"
    AUDIO = "audio"
    GENERATION = "generation"
    RESTORATION = "restoration"
    INTERPOLATION = "interpolation"
    SEGMENTATION = "segmentation"
    TRANSLATION = "translation"
    PLANNING = "planning"
    SPLIT = "split"


class ModelFormat(StrEnum):
    ONNX = "onnx"


class ModelSource(StrEnum):
    INSIGHTFACE = "insightface"
    MCLIP = "mclip"
    OPENCLIP = "openclip"
    PADDLE = "paddle"


class ModelPrecision(StrEnum):
    FP16 = "FP16"
    FP32 = "FP32"


class ImageDescriptionAcceleration(StrEnum):
    AUTO = "auto"
    OPENVINO = "openvino"
    CUDA = "cuda"


type ModelIdentity = tuple[ModelType, ModelTask]


class SessionNode(Protocol):
    @property
    def name(self) -> str: ...

    @property
    def shape(self) -> tuple[int, ...]: ...


class ModelSession(Protocol):
    def run(
        self,
        output_names: list[str] | None,
        input_feed: (
            dict[str, npt.NDArray[np.float32]]
            | dict[str, npt.NDArray[np.int32]]
            | dict[str, npt.NDArray[np.uint8]]
        ),
        run_options: Any = None,
    ) -> list[npt.NDArray[np.float32]]: ...

    def get_inputs(self) -> Sequence[SessionNode]: ...

    def get_outputs(self) -> Sequence[SessionNode]: ...

    def get_metadata(self) -> dict[str, str]: ...


class FaceDetectionOutput(TypedDict):
    boxes: npt.NDArray[np.float32]
    scores: npt.NDArray[np.float32]
    landmarks: npt.NDArray[np.float32]


class DetectedFace(TypedDict):
    boundingBox: BoundingBox
    embedding: str
    score: float
    eyesOpen: NotRequired[float | None]
    eyeSharpness: NotRequired[float | None]


FacialRecognitionOutput = list[DetectedFace]


class PetDetectionOutput(TypedDict):
    boxes: npt.NDArray[np.float32]
    scores: npt.NDArray[np.float32]
    species: list[str]


class DetectedPet(TypedDict):
    boundingBox: BoundingBox
    species: str
    score: float
    embedding: str


class PipelineEntry(TypedDict):
    modelName: str
    options: dict[str, Any]


PipelineRequest = dict[ModelTask, dict[ModelType, PipelineEntry]]


class InferenceEntry(TypedDict):
    name: str
    task: ModelTask
    type: ModelType
    options: dict[str, Any]


InferenceEntries = tuple[list[InferenceEntry], list[InferenceEntry]]
InferenceResponse = dict[ModelTask | Literal["imageHeight", "imageWidth"], Any]


class _ClosedOptions(BaseModel):
    """Strict option schema rejecting unknown keys and disallowing a `device` override."""

    model_config = ConfigDict(extra="forbid")


class _OptionsBase(_ClosedOptions):
    """Strict option schema allowing an optional bounded `device` selector.

    `ttl` is intentionally excluded because the inference router supplies it explicitly to
    `ModelCache.get`; admitting it here would collide with that keyword argument.
    """

    device: str | None = Field(default=None, max_length=64)


class ClipVisualOptions(_ClosedOptions):
    """Visual CLIP encoders take no per-request options."""


class ClipOptions(_OptionsBase):
    """Per-request options for CLIP textual encoders."""

    language: str | None = Field(default=None, max_length=64)


class TextEmbeddingOptions(_OptionsBase):
    """Per-request options for multilingual text embedding (FL-1052)."""

    mode: Literal["query", "document"] = "document"


class FacialRecognitionDetectionOptions(_OptionsBase):
    """Per-request options for face detection."""

    minScore: float | None = Field(default=None, ge=0.0, le=1.0)
    maxFaces: int | None = Field(default=None, ge=1, le=256)


class FacialRecognitionRecognitionOptions(_OptionsBase):
    """Per-request options for face recognition."""

    eyeScores: bool | None = None


class OcrDetectionOptions(_ClosedOptions):
    """Per-request options for OCR text detection."""

    minScore: float | None = Field(default=None, ge=0.0, le=1.0)
    maxResolution: int | None = Field(default=None, ge=1)


class OcrRecognitionOptions(_ClosedOptions):
    """Per-request options for OCR text recognition."""

    minScore: float | None = Field(default=None, ge=0.0, le=1.0)
    languageVariant: str | None = Field(default=None, min_length=2, max_length=24)


class PetDetectionOptions(_ClosedOptions):
    """Per-request options for animal detection."""

    minScore: float | None = Field(default=None, ge=0.0, le=1.0)


class NsfwDetectionOptions(_OptionsBase):
    """Per-request options for NSFW classification."""

    threshold: float | None = Field(default=None, ge=0.0, le=1.0)


class ImageDescriptionOptions(_OptionsBase):
    """Per-request options for image description and video moment captioning."""

    external_prompt: str | None = None
    nsfw: dict[str, Any] | None = None
    acceleration: ImageDescriptionAcceleration | str | None = None

    @field_validator("external_prompt")
    @classmethod
    def _cap_prompt_length(cls, value: str | None) -> str | None:
        if value is not None and len(value) > MAX_EXTERNAL_PROMPT_LENGTH:
            raise ValueError(f"external_prompt exceeds maximum length of {MAX_EXTERNAL_PROMPT_LENGTH} characters")
        return value


class SemanticMaskOptions(_OptionsBase):
    target: Literal["subject", "sky"] = "subject"
    device: Literal["cpu", "cuda", "mps"] | None = None


class SubjectMattePoint(_OptionsBase):
    """Interactive foreground (1) or background (0) point in normalized frame coordinates."""

    frame: int = Field(ge=0, lt=600)
    x: float = Field(ge=0, le=1)
    y: float = Field(ge=0, le=1)
    label: Literal[0, 1]


class SubjectMatteOptions(_OptionsBase):
    """Per-request options for video subject matting."""

    seedKind: Literal["face", "subject"] = "subject"
    seedBox: list[float] | None = Field(default=None, min_length=4, max_length=4)
    points: list[SubjectMattePoint] = Field(default_factory=list, max_length=64)
    matteWidth: int = Field(default=256, ge=1, le=512)
    matteHeight: int = Field(default=256, ge=1, le=512)
    device: Literal["cpu", "cuda", "mps"] | None = None


class InpaintOptions(_OptionsBase):
    """Per-request options for Clean Up inpainting."""


class ScanSplitOptions(_OptionsBase):
    """Per-request options for flatbed scan splitting."""


class DepthEstimationOptions(_OptionsBase):
    """Per-request options for frame photo depth estimation."""


class TranscribeOptions(_OptionsBase):
    """Per-request options for speech transcription."""

    language: str | None = Field(default=None, pattern=r"^[a-z]{2,3}$")
    wordTimestamps: bool = True


class MusicOptions(_OptionsBase):
    """Per-request options for Studio music generation."""

    prompt: str = Field(min_length=1, max_length=500)
    duration: float = Field(gt=0, le=300)
    seed: int = Field(default=0, ge=0, le=2**31 - 1)


class VoiceCleanupOptions(_OptionsBase):
    """Per-request options for Studio voice clean-up."""

    mode: Literal["analyze", "clean"] = "clean"
    strength: Literal["light", "standard", "strong"] = "standard"
    noises: list[Literal["wind", "hum", "background", "echo"]] = Field(default_factory=list, max_length=4)
    humHz: Literal[50, 60] | None = None


class AssistantPlanOptions(_OptionsBase):
    """Per-request options for the Library Assistant planner (strictly closed)."""


class TranslateOptions(_OptionsBase):
    """Per-request options for caption translation."""

    source: str = Field(pattern=r"^[a-z]{2,3}$")
    target: str = Field(pattern=r"^[a-z]{2,3}$")


OPTIONS_VALIDATORS: dict[tuple[ModelTask, ModelType], type[BaseModel]] = {
    (ModelTask.SEARCH, ModelType.TEXTUAL): ClipOptions,
    (ModelTask.SEARCH, ModelType.VISUAL): ClipVisualOptions,
    (ModelTask.TEXT_EMBEDDING, ModelType.TEXTUAL): TextEmbeddingOptions,
    (ModelTask.FACIAL_RECOGNITION, ModelType.DETECTION): FacialRecognitionDetectionOptions,
    (ModelTask.FACIAL_RECOGNITION, ModelType.RECOGNITION): FacialRecognitionRecognitionOptions,
    (ModelTask.FACE_EYE_SCORE, ModelType.DETECTION): _ClosedOptions,
    (ModelTask.OCR, ModelType.DETECTION): OcrDetectionOptions,
    (ModelTask.OCR, ModelType.RECOGNITION): OcrRecognitionOptions,
    (ModelTask.IMAGE_DESCRIPTION, ModelType.VISUAL): ImageDescriptionOptions,
    (ModelTask.VIDEO_MOMENT_CAPTIONS, ModelType.VISUAL): ImageDescriptionOptions,
    (ModelTask.NSFW_DETECTION, ModelType.CLASSIFICATION): NsfwDetectionOptions,
    (ModelTask.NSFW_DETECTION, ModelType.VISUAL): NsfwDetectionOptions,
    (ModelTask.SEMANTIC_MASK, ModelType.VISUAL): SemanticMaskOptions,
    (ModelTask.SEMANTIC_MASK, ModelType.SEGMENTATION): SemanticMaskOptions,
    (ModelTask.INPAINT, ModelType.VISUAL): InpaintOptions,
    (ModelTask.TRANSCRIBE, ModelType.AUDIO): TranscribeOptions,
    (ModelTask.SPEECH_TRANSCRIBE, ModelType.AUDIO): TranscribeOptions,
    (ModelTask.MUSIC, ModelType.AUDIO): MusicOptions,
    (ModelTask.MUSIC_GEN, ModelType.GENERATION): _OptionsBase,
    (ModelTask.SUBJECT_MATTE, ModelType.VISUAL): SubjectMatteOptions,
    (ModelTask.SUBJECT_MATTE, ModelType.SEGMENTATION): SubjectMatteOptions,
    (ModelTask.VOICE_CLEANUP, ModelType.AUDIO): VoiceCleanupOptions,
    (ModelTask.TRANSLATE, ModelType.TEXTUAL): TranslateOptions,
    (ModelTask.SPEECH_TRANSLATE, ModelType.TRANSLATION): _OptionsBase,
    (ModelTask.ASSISTANT_PLAN, ModelType.TEXTUAL): AssistantPlanOptions,
    (ModelTask.ASSISTANT_PLAN, ModelType.PLANNING): AssistantPlanOptions,
    (ModelTask.SCAN_SPLIT, ModelType.VISUAL): ScanSplitOptions,
    (ModelTask.SCAN_SPLIT, ModelType.SPLIT): ScanSplitOptions,
    (ModelTask.PET_RECOGNITION, ModelType.DETECTION): PetDetectionOptions,
    (ModelTask.PET_RECOGNITION, ModelType.RECOGNITION): _ClosedOptions,
    (ModelTask.ANIMAL_DETECT, ModelType.DETECTION): PetDetectionOptions,
    (ModelTask.ANIMAL_EMBED, ModelType.EMBEDDING): _ClosedOptions,
    (ModelTask.GENERATIVE_EDIT, ModelType.GENERATION): _OptionsBase,
    (ModelTask.DEPTH_ESTIMATION, ModelType.VISUAL): DepthEstimationOptions,
}


def validate_options(task: ModelTask, type_: ModelType, options: dict[str, Any]) -> dict[str, Any]:
    """Validate per-task options against the registered Pydantic schema, omitting None defaults."""
    validator = OPTIONS_VALIDATORS.get((task, type_))
    if validator is None:
        return options
    return validator.model_validate(options).model_dump(exclude_none=True)


class AssistantPlanCatalog(BaseModel):
    """Display names visible to the caller for Library Assistant query planning."""

    model_config = ConfigDict(extra="ignore")
    people: list[str] = Field(default_factory=list, max_length=500)
    pets: list[str] = Field(default_factory=list, max_length=500)
    albums: list[str] = Field(default_factory=list, max_length=500)
    tags: list[str] = Field(default_factory=list, max_length=500)
    places: list[str] = Field(default_factory=list, max_length=500)


class AssistantPlanRequest(BaseModel):
    """Request body for `POST /assistant/plan`."""

    model_config = ConfigDict(extra="ignore", populate_by_name=True)
    question: str = Field(min_length=1, max_length=1000)
    language: str = Field(default="en", min_length=1, max_length=16)
    today: str = Field(pattern=r"^\d{4}-\d{2}-\d{2}$")
    catalog: AssistantPlanCatalog = Field(default_factory=AssistantPlanCatalog)
    tool_schema: dict[str, Any] = Field(alias="toolSchema")
    model_name: str | None = Field(default=None, alias="modelName", max_length=128)
