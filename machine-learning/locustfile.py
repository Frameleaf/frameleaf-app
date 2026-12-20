"""Locust load-test scenarios targeting the Frameleaf ML `/predict` endpoint."""

from __future__ import annotations

import json
from argparse import ArgumentParser
from io import BytesIO
from typing import Any

from locust import HttpUser, events, task
from locust.env import Environment
from PIL import Image

byte_image: bytes = b""


@events.init_command_line_parser.add_listener
def _(parser: ArgumentParser) -> None:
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
    global byte_image
    assert environment.parsed_options is not None
    edge = int(environment.parsed_options.image_size)
    with Image.new("RGB", (edge, edge)) as image, BytesIO() as buf:
        image.save(buf, format="jpeg")
        byte_image = buf.getvalue()


class InferenceLoadTest(HttpUser):
    abstract: bool = True
    host = "http://127.0.0.1:3003"
    data: bytes

    def on_start(self) -> None:
        self.data = byte_image


class CLIPTextFormDataLoadTest(InferenceLoadTest):
    @task
    def encode_text(self) -> None:
        payload = {"clip": {"textual": {"modelName": self.environment.parsed_options.clip_model}}}
        self.client.post("/predict", data=[("entries", json.dumps(payload)), ("text", "test search query")])


class CLIPVisionFormDataLoadTest(InferenceLoadTest):
    @task
    def encode_image(self) -> None:
        payload = {"clip": {"visual": {"modelName": self.environment.parsed_options.clip_model, "options": {}}}}
        self.client.post("/predict", data=[("entries", json.dumps(payload))], files={"image": self.data})


class RecognitionFormDataLoadTest(InferenceLoadTest):
    @task
    def recognize(self) -> None:
        opts = self.environment.parsed_options
        payload = {
            "facial-recognition": {
                "recognition": {"modelName": opts.face_model},
                "detection": {"modelName": opts.face_model, "options": {"minScore": opts.face_min_score}},
            }
        }
        self.client.post("/predict", data=[("entries", json.dumps(payload))], files={"image": self.data})
