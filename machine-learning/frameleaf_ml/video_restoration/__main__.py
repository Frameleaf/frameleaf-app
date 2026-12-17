"""Run the restoration worker or single-shot desktop Pro GPU job.

- ``python -m frameleaf_ml.video_restoration`` starts the HTTP restoration worker.
- ``python -m frameleaf_ml.video_restoration fetch-weights [model-id ...]`` downloads & verifies
  pinned weights from the Frameleaf model source.
- ``python -m frameleaf_ml.video_restoration --run-job <settings.json>`` executes one bounded
  Pro GPU job (``restoration``, ``restoration_preview``, or ``quick_edit``) claimed by
  `frameleaf-desktop`'s `render_worker.rs`, writes `outputPath`, and exits non-zero on failure.
"""

import argparse
import base64
import json
import logging
import os
import shutil
import socket
import sys
import tempfile
from pathlib import Path
from typing import Any, Literal

import uvicorn
from fastapi import FastAPI
from pydantic import BaseModel, ConfigDict, Field, ValidationError

from . import media
from .app import WorkerSettings, create_app_from_env
from .gpu import query_gpus
from .models import Manifest, RestorationFailure, RestorationRegistry, fetch_weights
from .pipeline import restore
from .schemas import (
    PhotoOperation,
    RestorationMode,
    RestorationRequest,
    SourceDescription,
    TimeSegment,
)

MAX_JOB_SETTINGS_BYTES = 4 * 1024 * 1024


class RestorationServer(uvicorn.Server):
    async def shutdown(self, sockets: list[socket.socket] | None = None) -> None:
        # Uvicorn waits for active requests BEFORE sending lifespan.shutdown.
        # Stop the model first so a blocked inference cannot hold SIGTERM shutdown.
        assert isinstance(self.config.app, FastAPI)
        await self.config.app.state.shutdown_restoration()
        await super().shutdown(sockets)


class _CliJobPayload(BaseModel):
    model_config = ConfigDict(extra="ignore")

    operationId: str = Field(min_length=1, max_length=200)
    kind: Literal["restoration", "restoration_preview", "quick_edit"]
    settings: dict[str, Any] = Field(default_factory=dict)
    snapshot: dict[str, Any] = Field(default_factory=dict)
    inputPath: Path
    outputPath: Path


def fetch(model_ids: list[str]) -> int:
    settings = WorkerSettings.from_env()
    with settings.manifest.open("rb") as handle:
        manifest = Manifest.model_validate(json.load(handle))
    try:
        for line in fetch_weights(manifest, model_ids=model_ids or None):
            print(line)
    except RestorationFailure as failure:
        print(failure.message, file=sys.stderr)
        return 1
    return 0


def _validate_job_paths(input_path: Path, output_path: Path) -> tuple[Path, Path]:
    if input_path.is_symlink() or not input_path.is_file():
        raise ValueError(f"Input file is missing or invalid: {input_path}")
    if output_path.is_symlink():
        raise ValueError(f"Output path cannot be a symlink: {output_path}")
    output_path.parent.mkdir(parents=True, exist_ok=True)
    return input_path.resolve(), output_path.parent.resolve() / output_path.name


def _write_atomic(source: Path, destination: Path) -> None:
    tmp_fd, tmp_name = tempfile.mkstemp(prefix=".render-", dir=destination.parent)
    os.close(tmp_fd)
    tmp_path = Path(tmp_name)
    try:
        shutil.copyfile(source, tmp_path)
        os.replace(tmp_path, destination)
    except BaseException:
        tmp_path.unlink(missing_ok=True)
        raise


def _run_generative_quick_edit(payload: _CliJobPayload, input_path: Path, output_path: Path) -> None:
    from PIL import Image

    from frameleaf_ml.models.generative_edit import GenerativeEditModel, GenerativeEditParams

    raw_params = {
        key: payload.settings[key]
        for key in ("mode", "prompt", "extend", "placement", "steps", "seed", "maxEdge")
        if key in payload.settings
    }
    params = GenerativeEditParams.model_validate(raw_params)

    def open_optional(key: str) -> Image.Image | None:
        raw = payload.settings.get(key)
        if not raw:
            return None
        path = Path(str(raw))
        if path.is_symlink() or not path.is_file():
            raise ValueError(f"Invalid auxiliary image path for {key}: {path}")
        with Image.open(path) as img:
            return img.copy()

    model = GenerativeEditModel("qwen-image-2.1")
    with Image.open(input_path) as image:
        source_img = image.copy()
    mask = open_optional("maskPath")
    ref = open_optional("referencePath")
    ref_mask = open_optional("referenceMaskPath")
    result = model.predict(source_img, params, mask=mask, reference=ref, reference_mask=ref_mask)
    png_bytes = base64.b64decode(result["png"])
    tmp_fd, tmp_name = tempfile.mkstemp(prefix=".quick-edit-", suffix=".png", dir=output_path.parent)
    tmp_path = Path(tmp_name)
    try:
        with os.fdopen(tmp_fd, "wb") as stream:
            stream.write(png_bytes)
        os.replace(tmp_path, output_path)
    except BaseException:
        tmp_path.unlink(missing_ok=True)
        raise


def _resolve_operation(raw: Any) -> PhotoOperation | None:
    if raw is None:
        return None
    mapping = {
        "repair": PhotoOperation.REPAIR,
        "photo-repair": PhotoOperation.REPAIR,
        "colourise": PhotoOperation.COLOURISE,
    }
    if str(raw) in mapping:
        return mapping[str(raw)]
    raise ValueError(f"Unsupported quick_edit photo operation: {raw!r}")


def _resolve_mode(raw: Any) -> RestorationMode:
    if raw is None:
        return RestorationMode.FAITHFUL
    mapping = {
        "faithful": RestorationMode.FAITHFUL,
        "restoration-faithful": RestorationMode.FAITHFUL,
        "creative": RestorationMode.CREATIVE,
        "restoration-creative": RestorationMode.CREATIVE,
        "smooth_motion": RestorationMode.SMOOTH_MOTION,
        "interpolation": RestorationMode.SMOOTH_MOTION,
    }
    if str(raw) in mapping:
        return mapping[str(raw)]
    raise ValueError(f"Unsupported restoration mode: {raw!r}")


def run_job(settings_path: Path) -> int:
    try:
        if settings_path.is_symlink() or not settings_path.is_file():
            raise ValueError(f"Job settings file is missing or invalid: {settings_path}")
        raw_bytes = settings_path.read_bytes()
        if len(raw_bytes) > MAX_JOB_SETTINGS_BYTES:
            raise ValueError("Job settings file exceeds 4 MiB limit")
        payload = _CliJobPayload.model_validate(json.loads(raw_bytes))
        input_path, output_path = _validate_job_paths(payload.inputPath, payload.outputPath)

        if payload.kind == "quick_edit" and (
            payload.settings.get("mode") in {"instruct", "extend", "relight", "sky", "transfer"}
            or payload.settings.get("modelId") == "qwen-image-2.1"
        ):
            _run_generative_quick_edit(payload, input_path, output_path)
            return 0

        worker_settings = WorkerSettings.from_env()
        registry = RestorationRegistry(
            manifest_path=worker_settings.manifest,
            qualification_path=worker_settings.qualification,
            container_revision=worker_settings.image_revision,
            gpu_query=query_gpus,
        )
        still = payload.kind == "quick_edit"
        operation = _resolve_operation(payload.settings.get("operation"))
        mode = None if operation is not None else _resolve_mode(payload.settings.get("mode"))
        probed = media.probe(input_path, still=still)
        source = SourceDescription(
            width=probed.width,
            height=probed.height,
            durationMs=None if still else max(1, round(probed.duration_ms)),
            frameRate=None if still else probed.frame_rate_text,
            dynamicRange=probed.dynamic_range,
            bitDepth=probed.bit_depth,
        )
        raw_seg = payload.settings.get("segment")
        segment = TimeSegment.model_validate(raw_seg) if isinstance(raw_seg, dict) else None
        raw_scale = payload.settings.get("scale", 1 if operation is not None or still else 2)
        scale: Literal[1, 2, 4] = 1 if operation is not None else (raw_scale if raw_scale in (1, 2, 4) else 2)
        request = RestorationRequest(
            protocol="restoration-v1",
            requestId=payload.operationId,
            mode=mode,
            operation=operation,
            kind="image" if still else "video",
            modelId=payload.settings.get("modelId"),
            modelFingerprint=payload.settings.get("modelFingerprint"),
            scale=scale,
            maxWidth=int(payload.settings.get("maxWidth", 3840)),
            maxHeight=int(payload.settings.get("maxHeight", 3840)),
            keepGrain=bool(payload.settings.get("keepGrain", False)),
            segment=segment,
            interpolationFactor=payload.settings.get("interpolationFactor"),
            seed=int(payload.settings.get("seed", 0)),
            source=source,
        )
        with tempfile.TemporaryDirectory(prefix="frameleaf-job-", dir=output_path.parent) as work_dir:
            _, restored_file = restore(registry, request, input_path, Path(work_dir))
            _write_atomic(restored_file, output_path)
        return 0
    except (ValidationError, RestorationFailure, media.MediaError, ValueError, OSError, RuntimeError) as error:
        print(f"restoration job failed: {error}", file=sys.stderr)
        return 1


def main() -> None:
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(name)s: %(message)s")
    if len(sys.argv) > 1 and sys.argv[1] == "fetch-weights":
        sys.exit(fetch(sys.argv[2:]))
    parser = argparse.ArgumentParser(add_help=False)
    parser.add_argument("--run-job", type=Path, default=None)
    parsed, remaining = parser.parse_known_args(sys.argv[1:])
    if parsed.run_job is not None:
        if remaining:
            print(f"Unexpected arguments with --run-job: {remaining}", file=sys.stderr)
            sys.exit(2)
        sys.exit(run_job(parsed.run_job))
    app, settings = create_app_from_env()
    RestorationServer(uvicorn.Config(app, host=settings.host, port=settings.port, workers=1)).run()


if __name__ == "__main__":
    main()
