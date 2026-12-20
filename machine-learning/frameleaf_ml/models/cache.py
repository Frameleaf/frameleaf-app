import asyncio
import gc
import sys
import time
from asyncio import Lock
from collections import OrderedDict
from collections.abc import Callable
from typing import Any

from aiocache.backends.memory import SimpleMemoryCache

from frameleaf_ml import allocator
from frameleaf_ml.models import from_model_type
from frameleaf_ml.models.base import InferenceModel

from ..schemas import ImageDescriptionAcceleration, ModelTask, ModelType

ModelCacheKey = tuple[str, str, str, str, str]

# Resident model instances before the least recently used one is dropped. Every library task has a
# handful of instances; the bound stops caller-supplied device strings or model names from keeping an
# unbounded number of them alive when unloading is disabled.
DEFAULT_MAX_ENTRIES = 32


def normalize_identity(value: Any) -> str:
    """A cache identity field as the caller supplied it, less case and whitespace: "CPU" and " cpu " are one device."""
    return str(value or "").strip().lower()


def acceleration_identity(value: Any) -> str:
    """Models read anything but CUDA and OpenVINO as automatic, so those values must share one loaded instance."""
    acceleration = normalize_identity(value)
    explicit = (ImageDescriptionAcceleration.CUDA, ImageDescriptionAcceleration.OPENVINO)
    return acceleration if acceleration in explicit else ""


class _ReleasingMemoryCache(SimpleMemoryCache):
    """SimpleMemoryCache subclass that triggers allocator cleanup on timer-driven TTL expiry."""

    def __init__(self, on_expire: Callable[[Any], None], **kwargs: Any) -> None:
        super().__init__(**kwargs)
        self._on_expire = on_expire

    def _expire_key(self, key: Any) -> None:
        self._handlers.pop(key, None)
        if self._cache.pop(key, None) is not None:
            self._on_expire(key)

    async def _set(
        self,
        key: Any,
        value: Any,
        ttl: Any = None,
        _cas_token: Any = None,
        _conn: Any = None,
    ) -> Any:
        if _cas_token is not None and _cas_token != self._cache.get(key):
            return 0
        handle = self._handlers.pop(key, None)
        if handle:
            handle.cancel()
        self._cache[key] = value
        if ttl:
            loop = asyncio.get_running_loop()
            self._handlers[key] = loop.call_later(ttl, self._expire_key, key)
        return True

    async def _expire(self, key: Any, ttl: Any, _conn: Any = None) -> bool:
        if key in self._cache:
            handle = self._handlers.pop(key, None)
            if handle:
                handle.cancel()
            if ttl:
                loop = asyncio.get_running_loop()
                self._handlers[key] = loop.call_later(ttl, self._expire_key, key)
            return True
        return False


class ModelCache:
    """Fetches a model from an in-memory cache, instantiating it if it's missing."""

    def __init__(
        self,
        revalidate: bool = False,
        timeout: int | None = None,
        max_entries: int = DEFAULT_MAX_ENTRIES,
    ) -> None:
        """
        Args:
            revalidate: Resets TTL on cache hit. Useful to keep models in memory while active. Defaults to False.
            timeout: Maximum allowed time for model to load. Disabled if None. Defaults to None.
            max_entries: Resident instances kept; beyond it the least recently used is dropped.
        """

        self.should_revalidate = revalidate
        self.max_entries = max(1, max_entries)
        self._create_lock = Lock()
        # Keys in order of last use, for the eviction of the least recently used entry.
        self._recent: OrderedDict[ModelCacheKey, None] = OrderedDict()

        self.cache = _ReleasingMemoryCache(self._on_ttl_expire, timeout=timeout, namespace=None)

    async def get(
        self,
        model_name: str,
        model_type: ModelType,
        model_task: ModelTask,
        *,
        factory: Callable[[], InferenceModel] | None = None,
        **model_kwargs: Any,
    ) -> InferenceModel:
        key: ModelCacheKey = (
            model_name,
            str(model_type),
            str(model_task),
            normalize_identity(model_kwargs.get("device")),
            acceleration_identity(model_kwargs.get("acceleration")),
        )
        ttl = model_kwargs.get("ttl")
        model: InferenceModel | None = await self.cache.get(key)
        if model is not None and self._expired(model):
            # The instance asked to be replaced (it no longer runs where its key says); the next request
            # constructs one on the configured device again.
            await self.cache.delete(key)
            self._recent.pop(key, None)
            model = None
            self._release_evicted_memory()
        if model is None:
            # Serialize synchronous construction and publication, but leave cache hits unlocked.
            async with self._create_lock:
                model = await self.cache.get(key)
                if model is None:
                    # Constructors can import torch or a native runtime, which would stall the event loop.
                    if factory is not None:
                        model = await asyncio.to_thread(factory)
                    else:
                        model = await asyncio.to_thread(
                            from_model_type, model_name, model_type, model_task, **model_kwargs
                        )
                    await self.cache.set(key, model, ttl=ttl)
                    self._touch(key)
                    await self._evict_surplus()
                    return model
        self._touch(key)
        if self.should_revalidate:
            await self.revalidate(key, ttl)
        return model

    async def revalidate(self, key: ModelCacheKey, ttl: int | None) -> None:
        if ttl is not None and key in self.cache._handlers:
            await self.cache.expire(key, ttl)

    def _touch(self, key: ModelCacheKey) -> None:
        self._recent[key] = None
        self._recent.move_to_end(key)

    def _on_ttl_expire(self, key: ModelCacheKey) -> None:
        self._recent.pop(key, None)
        self._release_evicted_memory()

    async def _evict_surplus(self) -> None:
        # Entries dropped outside _on_ttl_expire are also forgotten and trigger memory cleanup.
        stale = [key for key in self._recent if key not in self.cache._cache]
        for key in stale:
            del self._recent[key]
        evicted = bool(stale)
        while len(self._recent) > self.max_entries:
            key, _ = self._recent.popitem(last=False)
            await self.cache.delete(key)
            evicted = True
        if evicted:
            self._release_evicted_memory()

    @staticmethod
    def _release_evicted_memory() -> None:
        gc.collect()
        allocator.release()
        torch = sys.modules.get("torch")
        if torch is not None and getattr(torch, "cuda", None) is not None and torch.cuda.is_available():
            torch.cuda.empty_cache()

    @staticmethod
    def _expired(model: Any) -> bool:
        evict_at = getattr(model, "evict_at", None)
        return isinstance(evict_at, (int, float)) and time.monotonic() >= evict_at
