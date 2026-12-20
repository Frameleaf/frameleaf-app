"""CLI supervisor entrypoint for launching Frameleaf ML under Gunicorn."""

from __future__ import annotations

import os
import signal
import sqlite3
import subprocess
from contextlib import ExitStack
from ipaddress import ip_address
from pathlib import Path
from tempfile import TemporaryDirectory

from .config import log, non_prefixed_settings, settings
from .studio_worker import start_studio_worker
from .worker_logs import initialize_worker_log_spool

_PACKAGE_DIR = Path(__file__).parent
_MIMALLOC_PRELOAD_FILE = Path("/etc/frameleaf-mimalloc-preload")
_TRUTHY_FLAGS = frozenset({"1", "true", "yes", "on"})


def is_ipv6(host: str) -> bool:
    try:
        return ip_address(host).version == 6
    except ValueError:
        return False


def _format_bind_address(host: str, port: int) -> str:
    formatted_host = f"[{host}]" if is_ipv6(host) else host
    return f"{formatted_host}:{port}"


def _apply_intel_i915_defaults() -> None:
    """Avoid per-run full-process allocation submission on Intel i915 OpenVINO GPU nodes."""
    drm_root = Path("/sys/class/drm")
    if any(driver.resolve().name == "i915" for driver in drm_root.glob("renderD*/device/driver")):
        os.environ.setdefault("NEOReadDebugKeys", "1")
        os.environ.setdefault("EnableDirectSubmission", "0")


def _build_worker_env(stack: ExitStack) -> dict[str, str]:
    worker_env = os.environ.copy()

    if _MIMALLOC_PRELOAD_FILE.is_file():
        preload_library = _MIMALLOC_PRELOAD_FILE.read_text(encoding="utf-8").strip()
        if preload_library:
            worker_env["LD_PRELOAD"] = preload_library

    if settings.workers > 1:
        try:
            log_dir = stack.enter_context(TemporaryDirectory(prefix="frameleaf-ml-logs-"))
            spool_path = Path(log_dir) / "recent.sqlite3"
            initialize_worker_log_spool(spool_path)
            worker_env["FRAMELEAF_INTERNAL_ML_LOG_SPOOL"] = str(spool_path)
        except (OSError, sqlite3.Error):
            log.warning("Could not initialize the shared worker log spool")

    metrics_flag = os.environ.get("FRAMELEAF_ML_METRICS_ENABLED", "").strip().lower()
    if metrics_flag in _TRUTHY_FLAGS:
        metrics_dir = stack.enter_context(TemporaryDirectory(prefix="frameleaf-ml-metrics-"))
        worker_env["PROMETHEUS_MULTIPROC_DIR"] = metrics_dir

    return worker_env


def _gunicorn_command(bind_address: str) -> list[str | Path]:
    return [
        "python",
        "-m",
        "gunicorn",
        "frameleaf_ml.nas_app:app",
        "-k",
        "frameleaf_ml.config.CustomUvicornWorker",
        "-c",
        _PACKAGE_DIR / "gunicorn_conf.py",
        "-b",
        bind_address,
        "-w",
        str(settings.workers),
        "-t",
        str(settings.worker_timeout),
        "--log-config-json",
        _PACKAGE_DIR / "log_conf.json",
        "--keep-alive",
        str(settings.http_keepalive_timeout_s),
        "--graceful-timeout",
        "10",
        "--no-control-socket",
    ]


def run_supervisor() -> int:
    source_ref = os.getenv("FRAMELEAF_SOURCE_REF")
    log.info(f"Initializing Frameleaf ML [{source_ref}]" if source_ref else "Initializing Frameleaf ML")

    bind_address = _format_bind_address(non_prefixed_settings.frameleaf_host, non_prefixed_settings.frameleaf_port)
    studio_worker = start_studio_worker()
    _apply_intel_i915_defaults()

    with ExitStack() as stack:
        if studio_worker is not None:
            stack.callback(studio_worker.stop)

        worker_env = _build_worker_env(stack)
        command = _gunicorn_command(bind_address)
        with subprocess.Popen(command, env=worker_env) as process:
            try:
                process.wait()
            except KeyboardInterrupt:
                process.send_signal(signal.SIGINT)
                process.wait()
            return int(process.returncode)


if __name__ == "__main__":
    raise SystemExit(run_supervisor())
