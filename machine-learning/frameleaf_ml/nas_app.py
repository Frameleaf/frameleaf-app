"""Container API additions kept outside the immutable library preprocessing identity."""

from contextlib import asynccontextmanager

from fastapi import Depends, File, Form, HTTPException
from fastapi.responses import FileResponse
from starlette.types import Receive, Scope, Send

from . import main
from .face_producer_binding import FaceBoundPredictor
from .inference_executor import InferenceBusy
from .models.base import ModelUnavailableError
from .phone_model import PHONE_FILES, PHONE_MODELS, PhoneModelError, phone_model_folder, prepare_phone_model
from .schemas import ORJSONResponse

app = main.app
producer = FaceBoundPredictor()
main.shutdown_hooks.append(producer.close)


@app.post("/predict-face-bound", dependencies=[Depends(main.update_state)])
async def predict_face_bound(binding: str = Form(), image: bytes = File()) -> ORJSONResponse:
    try:
        result = await main.run(producer.predict, binding, image, None)
    except InferenceBusy:
        raise
    except Exception as error:
        raise HTTPException(409, "face_model_identity_unavailable") from error
    return ORJSONResponse(result)


class _CountedFileResponse(FileResponse):
    """A file that keeps the worker busy until its last byte: one stopped for being idle would answer nobody else."""

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        async with asynccontextmanager(main.update_state)():
            await super().__call__(scope, receive, send)


@app.post("/clip/phone-model", dependencies=[Depends(main.update_state)])
def phone_model(request: main.CustomClipModelRequest) -> ORJSONResponse:
    """Prepare the text half of a search model for phones, once, and list its files. 404: phones can't run this one."""
    try:
        return ORJSONResponse({"files": prepare_phone_model(request.modelName)})
    except PhoneModelError as error:
        raise HTTPException(404, str(error)) from error
    except ModelUnavailableError as error:
        raise HTTPException(503, str(error)) from error


@app.get("/clip/phone-model/{model_name}/{name}")
def phone_model_file(model_name: str, name: str) -> FileResponse:
    path = phone_model_folder(model_name) / name
    if model_name not in PHONE_MODELS or name not in PHONE_FILES or not path.is_file():
        raise HTTPException(404, "Not prepared")
    return _CountedFileResponse(path, media_type="application/octet-stream")
