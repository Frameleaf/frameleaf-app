"""Model factory and dependency lookup for Frameleaf ML tasks."""

from __future__ import annotations

import importlib
from typing import Any, cast

from frameleaf_ml.config import clean_name
from frameleaf_ml.models.base import InferenceModel
from frameleaf_ml.models.clip.textual import MClipTextualEncoder, OpenClipTextualEncoder
from frameleaf_ml.models.clip.visual import OpenClipVisualEncoder
from frameleaf_ml.models.constants import get_model_source
from frameleaf_ml.models.facial_recognition.detection import FaceDetector
from frameleaf_ml.models.facial_recognition.landmarks import LANDMARK_REPO, FaceLandmarker
from frameleaf_ml.models.facial_recognition.recognition import FaceRecognizer
from frameleaf_ml.models.image_description import ImageDescriptionModel
from frameleaf_ml.models.nsfw_detection import NsfwDetectionModel
from frameleaf_ml.models.ocr.detection import TextDetector
from frameleaf_ml.models.ocr.recognition import TextRecognizer
from frameleaf_ml.schemas import ModelSource, ModelTask, ModelType

# Optional/heavy models are imported lazily so basic CPU/ONNX workers keep startup fast and lean.
_LAZY_MODEL_ROUTES: dict[tuple[str, str], tuple[str, str]] = {
    (ModelTask.SEMANTIC_MASK, ModelType.VISUAL): ("frameleaf_ml.models.semantic_mask", "SemanticMaskModel"),
    (ModelTask.SEMANTIC_MASK, ModelType.SEGMENTATION): ("frameleaf_ml.models.semantic_mask", "SemanticMaskModel"),
    (ModelTask.SUBJECT_MATTE, ModelType.VISUAL): ("frameleaf_ml.models.subject_matte", "SubjectMatteModel"),
    (ModelTask.SUBJECT_MATTE, ModelType.SEGMENTATION): ("frameleaf_ml.models.subject_matte", "SubjectMatteModel"),
    (ModelTask.INPAINT, ModelType.VISUAL): ("frameleaf_ml.models.inpaint", "InpaintModel"),
    (ModelTask.GENERATIVE_EDIT, ModelType.VISUAL): ("frameleaf_ml.models.generative_edit", "GenerativeEditModel"),
    (ModelTask.GENERATIVE_EDIT, ModelType.GENERATION): ("frameleaf_ml.models.generative_edit", "GenerativeEditModel"),
    (ModelTask.SCAN_SPLIT, ModelType.VISUAL): ("frameleaf_ml.models.scan_split", "ScanSplitModel"),
    (ModelTask.SCAN_SPLIT, ModelType.SPLIT): ("frameleaf_ml.models.scan_split", "ScanSplitModel"),
    (ModelTask.PET_RECOGNITION, ModelType.DETECTION): ("frameleaf_ml.models.pet_recognition", "PetDetector"),
    (ModelTask.ANIMAL_DETECT, ModelType.DETECTION): ("frameleaf_ml.models.pet_recognition", "PetDetector"),
    (ModelTask.PET_RECOGNITION, ModelType.RECOGNITION): ("frameleaf_ml.models.pet_recognition", "PetEmbedder"),
    (ModelTask.ANIMAL_EMBED, ModelType.EMBEDDING): ("frameleaf_ml.models.pet_recognition", "PetEmbedder"),
    (ModelTask.ANIMAL_EMBED, ModelType.RECOGNITION): ("frameleaf_ml.models.pet_recognition", "PetEmbedder"),
    (ModelTask.TRANSCRIBE, ModelType.AUDIO): ("frameleaf_ml.models.transcribe", "TranscribeModel"),
    (ModelTask.SPEECH_TRANSCRIBE, ModelType.AUDIO): ("frameleaf_ml.models.transcribe", "TranscribeModel"),
    (ModelTask.MUSIC, ModelType.AUDIO): ("frameleaf_ml.models.musicgen", "MusicGenModel"),
    (ModelTask.MUSIC_GEN, ModelType.AUDIO): ("frameleaf_ml.models.musicgen", "MusicGenModel"),
    (ModelTask.MUSIC_GEN, ModelType.GENERATION): ("frameleaf_ml.models.musicgen", "MusicGenModel"),
    (ModelTask.VOICE_CLEANUP, ModelType.AUDIO): ("frameleaf_ml.models.voice_cleanup", "VoiceCleanupModel"),
    (ModelTask.TRANSLATE, ModelType.TEXTUAL): ("frameleaf_ml.models.translate", "TranslateModel"),
    (ModelTask.SPEECH_TRANSLATE, ModelType.TEXTUAL): ("frameleaf_ml.models.translate", "TranslateModel"),
    (ModelTask.SPEECH_TRANSLATE, ModelType.TRANSLATION): ("frameleaf_ml.models.translate", "TranslateModel"),
    (ModelTask.ASSISTANT_PLAN, ModelType.TEXTUAL): ("frameleaf_ml.models.assistant_planner", "AssistantPlannerModel"),
    (ModelTask.ASSISTANT_PLAN, ModelType.PLANNING): ("frameleaf_ml.models.assistant_planner", "AssistantPlannerModel"),
    (ModelTask.DEPTH_ESTIMATION, ModelType.VISUAL): ("frameleaf_ml.models.depth", "DepthEstimationModel"),
    (ModelTask.TEXT_EMBEDDING, ModelType.TEXTUAL): ("frameleaf_ml.models.text_embedding", "TextEmbeddingModel"),
}


def get_model_class(model_name: str, model_type: ModelType, model_task: ModelTask) -> type[InferenceModel]:
    if model_type == ModelType.DETECTION and (
        model_task == ModelTask.FACE_EYE_SCORE
        or (model_task == ModelTask.FACIAL_RECOGNITION and model_name == LANDMARK_REPO)
    ):
        return FaceLandmarker

    if model_task == ModelTask.INPAINT and clean_name(model_name) == "objectclear":
        # The high version of Remove, for hosts with a graphics card; every other name is LaMa's to answer.
        from frameleaf_ml.models.object_clear import ObjectClearModel

        return ObjectClearModel

    if isinstance(model_task, str) and isinstance(model_type, str):
        if (lazy_target := _LAZY_MODEL_ROUTES.get((model_task, model_type))) is not None:
            module_name, class_name = lazy_target
            return cast(type[InferenceModel], getattr(importlib.import_module(module_name), class_name))

    source = get_model_source(model_name)
    match source, model_type, model_task:
        case ModelSource.OPENCLIP | ModelSource.MCLIP, ModelType.VISUAL, ModelTask.SEARCH:
            return OpenClipVisualEncoder
        case ModelSource.OPENCLIP, ModelType.TEXTUAL, ModelTask.SEARCH:
            return OpenClipTextualEncoder
        case ModelSource.MCLIP, ModelType.TEXTUAL, ModelTask.SEARCH:
            return MClipTextualEncoder
        case ModelSource.INSIGHTFACE, ModelType.DETECTION, ModelTask.FACIAL_RECOGNITION:
            return FaceDetector
        case ModelSource.INSIGHTFACE, ModelType.RECOGNITION, ModelTask.FACIAL_RECOGNITION:
            return FaceRecognizer
        case ModelSource.PADDLE, ModelType.DETECTION, ModelTask.OCR:
            return TextDetector
        case ModelSource.PADDLE, ModelType.RECOGNITION, ModelTask.OCR:
            return TextRecognizer
        case _, ModelType.VISUAL, ModelTask.IMAGE_DESCRIPTION | ModelTask.VIDEO_MOMENT_CAPTIONS:
            return ImageDescriptionModel
        case _, ModelType.CLASSIFICATION | ModelType.VISUAL, ModelTask.NSFW_DETECTION:
            return NsfwDetectionModel
        case _:
            raise ValueError(f"Unknown model combination: {source}, {model_type}, {model_task}")


def from_model_type(model_name: str, model_type: ModelType, model_task: ModelTask, **kwargs: Any) -> InferenceModel:
    return get_model_class(model_name, model_type, model_task)(model_name, **kwargs)


def get_model_deps(model_name: str, model_type: ModelType, model_task: ModelTask) -> list[tuple[ModelType, ModelTask]]:
    return get_model_class(model_name, model_type, model_task).depends
