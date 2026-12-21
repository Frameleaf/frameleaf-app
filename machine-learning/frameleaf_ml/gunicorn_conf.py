"""Gunicorn worker hook assigning GPU device IDs round-robin across forked workers."""

from __future__ import annotations

import os

from gunicorn.arbiter import Arbiter
from gunicorn.workers.base import Worker

_raw_ids = os.environ.get("MACHINE_LEARNING_DEVICE_IDS", "0")
device_ids: list[str] = [entry.strip() for entry in _raw_ids.split(",") if entry.strip()] or ["0"]
env = os.environ


def pre_fork(arbiter: Arbiter, _: Worker) -> None:
    env["MACHINE_LEARNING_DEVICE_ID"] = device_ids[len(arbiter.WORKERS) % len(device_ids)]
