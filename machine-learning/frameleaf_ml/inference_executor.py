"""Bound native work until its concurrent future finishes, even after HTTP cancellation."""

from concurrent.futures import Executor, Future, ThreadPoolExecutor
from threading import Lock
from typing import Any, Callable, TypeVar

T = TypeVar("T")


class InferenceBusy(RuntimeError):
    pass


class InferenceExecutor(ThreadPoolExecutor):
    def __init__(self, max_workers: int, **kwargs: Any) -> None:
        super().__init__(max_workers, **kwargs)
        self._limit = max_workers
        self._pending_lock = Lock()
        self._pending = 0
        # Takes the next piece of work that was already admitted (a stream's next item): see `_StartedWork`.
        self.started: Executor = _StartedWork(self)

    @property
    def busy(self) -> bool:
        with self._pending_lock:
            return self._pending > 0

    def submit(self, fn: Callable[..., T], /, *args: Any, **kwargs: Any) -> Future[T]:
        # Admit only worker slots; overload stays in the durable server queue.
        return self._admit(self._limit, fn, *args, **kwargs)

    def _admit(self, limit: int | None, fn: Callable[..., T], /, *args: Any, **kwargs: Any) -> Future[T]:
        with self._pending_lock:
            if limit is not None and self._pending >= limit:
                raise InferenceBusy("ml_worker_busy")
            self._pending += 1
        try:
            future = super().submit(fn, *args, **kwargs)
        except BaseException:
            self._release()
            raise
        future.add_done_callback(lambda _: self._release())
        return future

    def _release(self) -> None:
        with self._pending_lock:
            self._pending -= 1


class _StartedWork(Executor):
    """Runs the next step of work in progress on its pool, waiting for a slot instead of being refused one.

    Between two steps a stream holds no slot, so other requests may take them all. Its next step then waits
    in the pool's own queue, ahead of requests not admitted yet, and counts against their admission.
    """

    def __init__(self, pool: InferenceExecutor) -> None:
        self._pool = pool

    def submit(self, fn: Callable[..., T], /, *args: Any, **kwargs: Any) -> Future[T]:
        return self._pool._admit(None, fn, *args, **kwargs)
