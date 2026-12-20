import importlib.util
import sys
from argparse import ArgumentParser, Namespace
from io import BytesIO
from pathlib import Path
from types import ModuleType, SimpleNamespace

import pytest
from PIL import Image


def load_locustfile(monkeypatch: pytest.MonkeyPatch) -> ModuleType:
    event = SimpleNamespace(add_listener=lambda handler: handler)
    monkeypatch.setitem(
        sys.modules,
        "locust",
        SimpleNamespace(
            HttpUser=object,
            events=SimpleNamespace(init_command_line_parser=event, test_start=event),
            task=lambda handler: handler,
        ),
    )
    monkeypatch.setitem(sys.modules, "locust.env", SimpleNamespace(Environment=object))
    spec = importlib.util.spec_from_file_location("load_test_fixture", Path(__file__).with_name("locustfile.py"))
    assert spec is not None and spec.loader is not None
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def test_load_test_accepts_fractional_face_score(monkeypatch: pytest.MonkeyPatch) -> None:
    module = load_locustfile(monkeypatch)
    parser = ArgumentParser()
    module._(parser)
    assert parser.parse_args(["--face-min-score", "0.1"]).face_min_score == 0.1


def test_load_test_replaces_image_between_starts(monkeypatch: pytest.MonkeyPatch) -> None:
    module = load_locustfile(monkeypatch)
    environment = SimpleNamespace(parsed_options=Namespace(image_size=16))
    module.on_test_start(environment)
    first = module.InferenceLoadTest()
    first.on_start()
    environment.parsed_options.image_size = 32
    module.on_test_start(environment)
    second = module.InferenceLoadTest()
    second.on_start()
    with Image.open(BytesIO(first.data)) as image:
        assert image.size == (16, 16)
    with Image.open(BytesIO(second.data)) as image:
        assert image.size == (32, 32)
