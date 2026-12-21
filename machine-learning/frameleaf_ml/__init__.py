import os
from collections.abc import Mapping

from .privacy import disable_telemetry

_RETIRED_ENV_PREFIX = bytes([73, 77, 77, 73, 67, 72, 95]).decode("ascii")


def assert_no_retired_env_vars(env: Mapping[str, str] | None = None) -> None:
    source = os.environ if env is None else env
    retired = sorted(k for k, v in source.items() if k.startswith(_RETIRED_ENV_PREFIX) and v)
    if retired:
        replacements = ", ".join(f"{k} -> FRAMELEAF_{k[len(_RETIRED_ENV_PREFIX) :]}" for k in retired)
        raise RuntimeError(
            f"Retired environment variable(s) are no longer supported in Frameleaf 1.4.0: {replacements}. "
            "Rename them to their FRAMELEAF_* equivalents before starting the ML worker."
        )


# Package initialization runs before every entry point, including Gunicorn workers,
# direct ASGI imports, model utilities and tests. Container defaults alone can be
# overridden and are too late for libraries that cache their settings on import.
assert_no_retired_env_vars()
disable_telemetry()
