from typing import Any

from frameleaf_ml.models.base import InferenceModel
from frameleaf_ml.models.clip.textual import MClipTextualEncoder, OpenClipTextualEncoder
from frameleaf_ml.models.clip.visual import OpenClipVisualEncoder
from frameleaf_ml.models.image_description import ImageDescriptionModel
from frameleaf_ml.models.nsfw_detection import NsfwDetectionModel
from frameleaf_ml.models.ocr.detection import TextDetector
from frameleaf_ml.models.ocr.recognition import TextRecognizer
from frameleaf_ml.schemas import ModelSource, ModelTask, ModelType

from .constants import get_model_source
from .facial_recognition.detection import FaceDetector
from .facial_recognition.landmarks import LANDMARK_REPO, FaceLandmarker
from .facial_recognition.recognition import FaceRecognizer


def get_model_class(model_name: str, model_type: ModelType, model_task: ModelTask) -> type[InferenceModel]:
    if (
        model_task == ModelTask.FACIAL_RECOGNITION and model_type == ModelType.DETECTION and model_name == LANDMARK_REPO
    ) or (model_task == ModelTask.FACE_EYE_SCORE and model_type == ModelType.DETECTION):
        return FaceLandmarker
    if model_task == ModelTask.SEMANTIC_MASK and model_type in (ModelType.VISUAL, ModelType.SEGMENTATION):
        from frameleaf_ml.models.semantic_mask import SemanticMaskModel

        return SemanticMaskModel
    if model_task == ModelTask.SUBJECT_MATTE and model_type in (ModelType.VISUAL, ModelType.SEGMENTATION):
        from frameleaf_ml.models.subject_matte import SubjectMatteModel

        return SubjectMatteModel
    if model_task == ModelTask.INPAINT and model_type == ModelType.VISUAL:
        from frameleaf_ml.models.inpaint import InpaintModel

        return InpaintModel
    if model_task == ModelTask.GENERATIVE_EDIT and model_type in (ModelType.VISUAL, ModelType.GENERATION):
        from frameleaf_ml.models.generative_edit import GenerativeEditModel

        return GenerativeEditModel
    if model_task == ModelTask.SCAN_SPLIT and model_type in (ModelType.VISUAL, ModelType.SPLIT):
        from frameleaf_ml.models.scan_split import ScanSplitModel

        return ScanSplitModel
    if model_task in (ModelTask.PET_RECOGNITION, ModelTask.ANIMAL_DETECT) and model_type == ModelType.DETECTION:
        from frameleaf_ml.models.pet_recognition import PetDetector

        return PetDetector
    if (model_task == ModelTask.PET_RECOGNITION and model_type == ModelType.RECOGNITION) or (
        model_task == ModelTask.ANIMAL_EMBED and model_type in (ModelType.EMBEDDING, ModelType.RECOGNITION)
    ):
        from frameleaf_ml.models.pet_recognition import PetEmbedder

        return PetEmbedder
    if model_task in (ModelTask.TRANSCRIBE, ModelTask.SPEECH_TRANSCRIBE) and model_type == ModelType.AUDIO:
        from frameleaf_ml.models.transcribe import TranscribeModel

        return TranscribeModel
    if (model_task == ModelTask.MUSIC and model_type == ModelType.AUDIO) or (
        model_task == ModelTask.MUSIC_GEN and model_type in (ModelType.AUDIO, ModelType.GENERATION)
    ):
        from frameleaf_ml.models.musicgen import MusicGenModel

        return MusicGenModel
    if model_task == ModelTask.VOICE_CLEANUP and model_type == ModelType.AUDIO:
        from frameleaf_ml.models.voice_cleanup import VoiceCleanupModel

        return VoiceCleanupModel
    if (model_task == ModelTask.TRANSLATE and model_type == ModelType.TEXTUAL) or (
        model_task == ModelTask.SPEECH_TRANSLATE and model_type in (ModelType.TEXTUAL, ModelType.TRANSLATION)
    ):
        from frameleaf_ml.models.translate import TranslateModel

        return TranslateModel
    if model_task == ModelTask.ASSISTANT_PLAN and model_type in (ModelType.TEXTUAL, ModelType.PLANNING):
        from frameleaf_ml.models.assistant_planner import AssistantPlannerModel

        return AssistantPlannerModel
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
