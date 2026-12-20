"""Locust load-test profiles for the Frameleaf ML inference endpoint."""

from __future__ import annotations

import json
from argparse import ArgumentParser
from io import BytesIO
from typing import Any

from locust import HttpUser, events, task
from locust.env import Environment
from PIL import Image

DEFAULT_HOST = "http://127.0.0.1:3003"
PREDICT_PATH = "/predict"

synthetic_jpeg: bytes = b""


def _render_test_jpeg(edge_px: int) -> bytes:
    with Image.new("RGB", (edge_px, edge_px)) as canvas, BytesIO() as stream:
        canvas.save(stream, format="jpeg")
        return stream.getvalue()


@events.init_command_line_parser.add_listener
def register_cli_flags(parser: ArgumentParser) -> None:
    parser.add_argument("--clip-model", type=str, default="ViT-B-32::openai")
    parser.add_argument("--face-model", type=str, default="buffalo_l")
    parser.add_argument(
        "--face-min-score",
        type=float,
        default=0.034,
        help="Minimum confidence threshold for returned face detections.",
    )
    parser.add_argument("--image-size", type=int, default=1000)


@events.test_start.add_listener
def on_test_start(environment: Environment, **kwargs: Any) -> None:
    global synthetic_jpeg
    options = environment.parsed_options
    assert options is not None
    synthetic_jpeg = _render_test_jpeg(int(options.image_size))


class InferenceLoadTest(HttpUser):
    abstract: bool = True
    host = DEFAULT_HOST
    data: bytes

    def on_start(self) -> None:
        self.data = synthetic_jpeg

    def _post_entries(self, entries: dict[str, Any], *, text: str | None = None, include_image: bool = False) -> None:
        form_fields: list[tuple[str, str]] = [("entries", json.dumps(entries))]
        if text is not None:
            form_fields.append(("text", text))
        files = {"image": self.data} if include_image else None
        self.client.post(PREDICT_PATH, data=form_fields, files=files)


class CLIPTextFormDataLoadTest(InferenceLoadTest):
    @task
    def encode_text(self) -> None:
        clip_model = self.environment.parsed_options.clip_model
        entries = {"clip": {"textual": {"modelName": clip_model}}}
        self._post_entries(entries, text="test search query")


class CLIPVisionFormDataLoadTest(InferenceLoadTest):
    @task
    def encode_image(self) -> None:
        clip_model = self.environment.parsed_options.clip_model
        entries = {"clip": {"visual": {"modelName": clip_model, "options": {}}}}
        self._post_entries(entries, include_image=True)


class RecognitionFormDataLoadTest(InferenceLoadTest):
    @task
    def recognize(self) -> None:
        options = self.environment.parsed_options
        entries = {
            "facial-recognition": {
                "recognition": {"modelName": options.face_model},
                "detection": {
                    "modelName": options.face_model,
                    "options": {"minScore": options.face_min_score},
                },
            }
        }
        self._post_entries(entries, include_image=True)
