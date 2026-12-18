import hashlib
import json
import os
import subprocess
import sys
from pathlib import Path

import pytest

from frameleaf_ml import native_qwen
from frameleaf_ml.native_binding import NativeBinding
from frameleaf_ml.native_hardware import snapshot
from frameleaf_ml.native_qualification import QualificationSpec, preprocessing_identity
from frameleaf_ml.staging import RECEIPT, cache_hashes


@pytest.fixture(params=list(native_qwen.MODELS))
def qwen_binding(tmp_path, request):
    model = request.param
    cache = tmp_path / "cache"
    directory = native_qwen.model_directory(cache, model)
    (directory / "visual").mkdir(parents=True)
    for name in native_qwen.ARTIFACTS:
        (directory / name).write_bytes(b"GGUF" + name.encode())
    # as Desktop stages a catalogue profile: the mirror's ref and the licence beside the pair
    ref = directory / f"models--frameleaf--{model}" / "refs" / "main"
    ref.parent.mkdir(parents=True)
    ref.write_text("a" * 40)
    (directory / "LICENSE").write_text("Apache-2.0")
    hashes = cache_hashes(directory)
    (directory / RECEIPT).write_text(json.dumps(hashes))
    entries = {native_qwen.TASK: {"visual": {"modelName": model, "options": {}}}}
    fixture = b"\x89PNG\r\n\x1a\nfixture"
    (tmp_path / "test.png").write_bytes(fixture)
    expected = {
        native_qwen.TASK: {
            "description": "A red square.",
            "people": [],
            "environment": "",
            "objects": [],
            "visible_text": [],
            "context": "",
            "tags": [],
        }
    }
    spec = {
        "engine": "qwen-gguf",
        "protocolVersion": 1,
        "modelKey": "qwen-candidate",
        "models": [{"name": model, "task": native_qwen.TASK, "type": "visual", "artifacts": hashes}],
        "entries": entries,
        "preprocessingSha256": preprocessing_identity("qwen-gguf"),
        "provider": "CPUExecutionProvider",
        "fixtureFile": "test.png",
        "fixtureKind": "image",
        "fixtureSha256": hashlib.sha256(fixture).hexdigest(),
        "expectedOutput": expected,
        "minMemoryBytes": 1,
    }
    raw = json.dumps(spec).encode()
    specification = tmp_path / "spec.json"
    specification.write_bytes(raw)
    report = {
        "engine": spec["engine"],
        "protocolVersion": 1,
        "modelKey": spec["modelKey"],
        "bindingSha256": hashlib.sha256(raw).hexdigest(),
        "state": "ready-cpu",
        "provider": spec["provider"],
        "fixtureSha256": spec["fixtureSha256"],
        "preprocessingSha256": spec["preprocessingSha256"],
        "runtimeFingerprint": snapshot()["fingerprint"],
        "qwenExecution": {"build": "b1-7fe450e19", "binarySha256": "a" * 64, "coldMilliseconds": [1, 2]},
    }
    result = tmp_path / "report.json"
    result.write_text(json.dumps(report))
    return cache, specification, result, entries


def test_qwen_refuses_a_file_beside_the_pair_it_does_not_know(qwen_binding):
    cache, spec, _, _ = qwen_binding
    raw = json.loads(spec.read_bytes())
    raw["models"][0]["artifacts"]["visual/extra.gguf"] = "0" * 64
    with pytest.raises(ValueError, match="native_qwen_inventory_invalid"):
        native_qwen.verify_qwen(QualificationSpec.model_validate(raw), cache)


def test_qwen_accepts_repo_metadata_files_beside_gguf_pair(qwen_binding):
    cache, spec, _, _ = qwen_binding
    raw = json.loads(spec.read_bytes())
    raw["models"][0]["artifacts"][".gitattributes"] = "1" * 64
    raw["models"][0]["artifacts"]["README.md"] = "2" * 64
    assert native_qwen.verify_qwen(QualificationSpec.model_validate(raw), cache) == raw["models"][0]["name"]


def test_qwen_refuses_an_unapproved_model(qwen_binding):
    cache, spec, _, _ = qwen_binding
    raw = json.loads(spec.read_bytes())
    raw["models"][0]["name"] = raw["entries"][native_qwen.TASK]["visual"]["modelName"] = "Qwen2.5-VL-72B-Instruct"
    with pytest.raises(ValueError, match="native_qwen_inventory_invalid"):
        native_qwen.verify_qwen(QualificationSpec.model_validate(raw), cache)


@pytest.mark.parametrize("artifact", native_qwen.ARTIFACTS)
def test_qwen_refuses_changed_artifacts_even_if_staging_receipt_is_rewritten(qwen_binding, artifact):
    cache, spec, report, entries = qwen_binding
    binding = NativeBinding.load(spec, report, cache, "CPUExecutionProvider")
    directory = native_qwen.model_directory(cache, entries[native_qwen.TASK]["visual"]["modelName"])
    (directory / artifact).write_bytes(b"GGUFchanged")
    (directory / RECEIPT).write_text(json.dumps(cache_hashes(directory)))
    with pytest.raises(ValueError, match="native_qwen_artifact_changed"):
        binding.check(entries, "image")


def test_qwen_refuses_legacy_report(qwen_binding):
    cache, spec, report, _ = qwen_binding
    unbound = json.loads(report.read_bytes())
    del unbound["engine"]
    report.write_text(json.dumps(unbound))
    with pytest.raises(ValueError, match="native_binding_report_invalid"):
        NativeBinding.load(spec, report, cache, "CPUExecutionProvider")


@pytest.mark.skipif(os.name != "posix", reason="Qwen candidate uses a private Unix socket")
def test_authenticated_native_qwen_prediction(qwen_binding, tmp_path, monkeypatch):
    from fastapi.testclient import TestClient

    from frameleaf_ml.native_runtime import NativeScope, create_native_app

    cache, spec, report, entries = qwen_binding
    binary = tmp_path / "llama-server"
    binary.write_text(
        f"#!{sys.executable}\n"
        + """import json, os, socketserver, sys
from http.server import BaseHTTPRequestHandler
from pathlib import Path
args = sys.argv
Path(args[0]).with_suffix(".pid").write_text(str(os.getpid()))
token = Path(args[args.index("--api-key-file") + 1]).read_text().strip()
assert "--offline" in args and "--no-mmproj-offload" in args
assert Path(args[args.index("-m") + 1]).name == "model.gguf"
assert Path(args[args.index("--mmproj") + 1]).name == "mmproj.gguf"
class Handler(BaseHTTPRequestHandler):
    def log_message(self, *_args):
        pass
    def reply(self, body):
        assert self.headers["Authorization"] == "Bearer " + token
        self.send_response(200)
        self.end_headers()
        self.wfile.write(json.dumps(body).encode())
    def do_GET(self):
        assert self.path == "/props"
        self.reply({"build_info": "b1-7fe450e19"})
    def do_POST(self):
        assert self.path == "/v1/chat/completions"
        body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        assert body["messages"][0]["content"][0]["image_url"]["url"].startswith("data:image/png;base64,")
        assert body["chat_template_kwargs"] == {"enable_thinking": False}
        self.reply({"choices": [{"finish_reason": "stop", "message": {"content": '{"description":"A red square."}'}}]})
with socketserver.UnixStreamServer(args[args.index("--host") + 1], Handler) as server:
    server.serve_forever()
"""
    )
    binary.chmod(0o700)
    monkeypatch.setattr(native_qwen, "BINARY", binary)
    command = [
        sys.executable,
        "-c",
        "import sys; from pathlib import Path; from frameleaf_ml import native_qwen, native_qualification; "
        "native_qwen.BINARY = Path(sys.argv.pop(1)); native_qualification.main()",
        str(binary),
        "--spec",
        str(spec),
        "--cache-dir",
        str(cache),
        "--output",
        str(report),
    ]
    subprocess.run(command, check=True, timeout=30)
    evidence = json.loads(report.read_text())["qwenExecution"]
    assert evidence["binarySha256"] == hashlib.sha256(binary.read_bytes()).hexdigest()
    assert len(evidence["coldMilliseconds"]) == 2
    token = "x" * 64
    binding = NativeBinding.load(spec, report, cache, "CPUExecutionProvider")
    with TestClient(NativeScope(create_native_app(binding), token)) as client:
        body = {"entries": json.dumps(entries)}
        image = {"image": ("fixture.png", b"\x89PNG\r\n\x1a\nfixture", "image/png")}
        assert client.post("/predict", data=body, files=image).status_code == 401
        headers = {"Authorization": f"Bearer {token}"}
        assert client.post("/predict", data={"entries": "{}"}, files=image, headers=headers).status_code == 409
        response = client.post("/predict", data=body, files=image, headers=headers)
        assert response.status_code == 200
        assert response.json()[native_qwen.TASK]["description"] == "A red square."
        with pytest.raises(ProcessLookupError):
            os.kill(int(binary.with_suffix(".pid").read_text()), 0)
        with binary.open("a") as stream:
            stream.write("# changed after qualification\n")
        assert client.post("/predict", data=body, files=image, headers=headers).status_code == 409


def test_qwen_gpu_providers_set_gpu_offload_flags_and_cpu_keeps_zero_layers(tmp_path: Path) -> None:
    model = tmp_path / "model.gguf"
    mmproj = tmp_path / "mmproj.gguf"
    key = tmp_path / "key"
    for provider in ("MetalExecutionProvider", "CUDAExecutionProvider", "VulkanExecutionProvider"):
        flags = native_qwen._server_flags(
            listen=["--host", "/tmp/test.sock"],
            key_file=key,
            model=model,
            projector=mmproj,
            provider=provider,
        )
        assert flags[flags.index("--n-gpu-layers") + 1] == "99"
        assert "--no-mmproj-offload" not in flags
        assert flags[flags.index("--batch-size") + 1] == "512"

    cpu_flags = native_qwen._server_flags(
        listen=["--host", "/tmp/test.sock"],
        key_file=key,
        model=model,
        projector=mmproj,
        provider="CPUExecutionProvider",
    )
    assert cpu_flags[cpu_flags.index("--n-gpu-layers") + 1] == "0"
    assert "--no-mmproj-offload" in cpu_flags


def test_qwen35_4b_newline_padding_and_markdown_fences_are_handled_cleanly() -> None:
    image = b"\x89PNG\r\n\x1a\nfixture"
    compact_body = native_qwen.request_body(image)
    compact_pattern = compact_body["response_format"]["json_schema"]["schema"]["properties"]["description"]["pattern"]
    assert "\\n" in compact_pattern

    fenced_with_newlines = (
        b'{"choices":[{"finish_reason":"stop","message":{"content":"```json\\n'
        b'{\\"description\\":\\"A red square.\\"}\\n\\n\\n\\n\\n```"}}]}'
    )
    parsed = native_qwen.worker_output(fenced_with_newlines)
    assert parsed[native_qwen.TASK]["description"] == "A red square."


def test_qwen_structured_prompt_injects_names_constraints_tags_and_video_moments() -> None:
    image = b"\x89PNG\r\n\x1a\nfixture"
    opts = {
        "length": "detailed",
        "names": ["Ada Lovelace", "Grace Hopper"],
        "never": ["diagnoses", "medication names"],
        "maxTags": 6,
        "tags": True,
        "extra": "Be literal.",
        "nsfwContext": {"isNsfw": False},
    }
    body = native_qwen.request_body(image, runtime_options=opts)
    prompt_text = body["messages"][0]["content"][-1]["text"]
    assert "Ada Lovelace, Grace Hopper" in prompt_text
    assert "diagnoses, medication names" in prompt_text
    assert "Be literal." in prompt_text
    assert "Emit at most 6 lowercase search tags." in prompt_text

    structured_raw = json.dumps(
        {
            "choices": [
                {
                    "finish_reason": "stop",
                    "message": {
                        "content": json.dumps(
                            {
                                "description": "Ada Lovelace and Grace Hopper stand beside a chalkboard.",
                                "people": [
                                    {
                                        "count": 2,
                                        "apparent_age_group": "adult",
                                        "activity": "talking",
                                        "confidence": "high",
                                    }
                                ],
                                "environment": "university hall",
                                "objects": ["chalkboard"],
                                "visible_text": ["DIFF ENGINE"],
                                "context": "lecture",
                                "tags": [
                                    "Lecture",
                                    "University Hall",
                                    "Chalkboard",
                                    "Extra1",
                                    "Extra2",
                                    "Extra3",
                                    "Extra4",
                                ],
                            }
                        )
                    },
                }
            ]
        }
    ).encode()
    parsed = native_qwen.worker_output(structured_raw, runtime_options=opts)
    assert parsed[native_qwen.TASK]["tags"] == [
        "lecture",
        "university-hall",
        "chalkboard",
        "extra1",
        "extra2",
        "extra3",
    ]

    no_tags_parsed = native_qwen.worker_output(structured_raw, runtime_options={**opts, "tags": False})
    assert no_tags_parsed[native_qwen.TASK]["tags"] == []

    moment_opts = {"promptKind": native_qwen.VIDEO_MOMENT_TASK, "timestampsMs": [0, 3000]}
    moment_body = native_qwen.request_body([image, image], runtime_options=moment_opts)
    assert len(moment_body["messages"][0]["content"]) == 3  # 2 keyframes + 1 prompt
    moment_raw = json.dumps(
        {
            "choices": [
                {
                    "finish_reason": "stop",
                    "message": {
                        "content": json.dumps(
                            {
                                "summary": "Two clips of a red square.",
                                "moments": [
                                    {"timestampMs": 0, "description": "Start frame.", "tags": ["start"]},
                                    {"timestampMs": 3000, "description": "Second frame.", "tags": ["second"]},
                                ],
                            }
                        )
                    },
                }
            ]
        }
    ).encode()
    moment_parsed = native_qwen.worker_output(moment_raw, runtime_options=moment_opts)
    assert moment_parsed[native_qwen.VIDEO_MOMENT_TASK]["summary"] == "Two clips of a red square."
    assert len(moment_parsed[native_qwen.VIDEO_MOMENT_TASK]["moments"]) == 2


@pytest.mark.skipif(os.name != "posix", reason="Resident Qwen server uses a private Unix socket")
@pytest.mark.asyncio
async def test_resident_qwen_server_reuses_warm_process_and_shuts_down(tmp_path: Path, monkeypatch) -> None:
    cache = tmp_path / "cache"
    model_dir = native_qwen.model_directory(cache, "Qwen3.5-4B")
    (model_dir / "visual").mkdir(parents=True)
    for name in native_qwen.ARTIFACTS:
        (model_dir / name).write_bytes(b"GGUF" + name.encode())

    spawn_counter = tmp_path / "spawns.txt"
    binary = tmp_path / "llama-server"
    binary.write_text(
        f"#!{sys.executable}\n"
        + f"SPAWN_LOG = {str(spawn_counter)!r}\n"
        + """import json, os, socketserver, sys
from http.server import BaseHTTPRequestHandler
from pathlib import Path
with open(SPAWN_LOG, "a") as f:
    f.write(str(os.getpid()) + "\\n")
args = sys.argv
token = Path(args[args.index("--api-key-file") + 1]).read_text().strip()
class Handler(BaseHTTPRequestHandler):
    def log_message(self, *_args):
        pass
    def reply(self, body):
        assert self.headers["Authorization"] == "Bearer " + token
        self.send_response(200)
        self.end_headers()
        self.wfile.write(json.dumps(body).encode())
    def do_GET(self):
        self.reply({"build_info": "b1-7fe450e19"})
    def do_POST(self):
        self.rfile.read(int(self.headers["Content-Length"]))
        self.reply({"choices": [{"finish_reason": "stop", "message": {"content": '{"description":"Warm answer."}'}}]})
with socketserver.UnixStreamServer(args[args.index("--host") + 1], Handler) as server:
    server.serve_forever()
"""
    )
    binary.chmod(0o700)
    monkeypatch.setattr(native_qwen, "BINARY", binary)

    image = b"\x89PNG\r\n\x1a\nfixture"
    try:
        out1, _ = await native_qwen.predict_qwen(
            cache, "Qwen3.5-4B", image, provider="MetalExecutionProvider", resident=True
        )
        out2, _ = await native_qwen.predict_qwen(
            cache, "Qwen3.5-4B", image, provider="MetalExecutionProvider", resident=True
        )
        assert out1[native_qwen.TASK]["description"] == "Warm answer."
        assert out2[native_qwen.TASK]["description"] == "Warm answer."
        pids = [line.strip() for line in spawn_counter.read_text().splitlines() if line.strip()]
        assert len(pids) == 1, f"Expected warm resident reuse (1 spawn), got {pids}"
    finally:
        await native_qwen.shutdown_qwen_servers()
    assert len(native_qwen._RESIDENT_SERVERS) == 0
