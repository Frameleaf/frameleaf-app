import ctypes
import sys

try:
    _process: ctypes.CDLL | None = None if sys.platform == "win32" else ctypes.CDLL(None)
except (OSError, TypeError):
    _process = None


def release() -> None:
    if _process is None:
        return
    if hasattr(_process, "mi_collect"):
        _process.mi_collect(True)
    elif hasattr(_process, "malloc_trim"):
        _process.malloc_trim(0)
