"""Bounded LRU + TTL in-memory cache for resident Frameleaf ML model instances."""

from __future__ import annotations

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
from frameleaf_ml.config import clean_name
from frameleaf_ml.models import from_model_type
from frameleaf_ml.models.base import InferenceModel
from frameleaf_ml.schemas import ImageDescriptionAcceleration, ModelTask, ModelType

type ModelCacheKey = tuple[str, str, str, str, str]

DEFAULT_MAX_ENTRIES = 32
_EXPLICIT_ACCELERATIONS = frozenset({ImageDescriptionAcceleration.CUDA, ImageDescriptionAcceleration.OPENVINO})


def normalize_identity(value: Any) -> str:
    """Normalize a caller-provided identity field (trimmed, lowercase)."""
    return str(value or "").strip().lower()


def acceleration_identity(value: Any) -> str:
    """Collapse non-explicit acceleration modes to automatic so they share one cached instance."""
    normalized = normalize_identity(value)
    return normalized if normalized in _EXPLICIT_ACCELERATIONS else ""


class ModelCache:
    """Async in-memory model instance cache with bounded LRU eviction and TTL memory reclamation."""

    def __init__(
        self,
        revalidate: bool = False,
        timeout: int | None = None,
        max_entries: int = DEFAULT_MAX_ENTRIES,
    ) -> None:
        self.should_revalidate = revalidate
        self.max_entries = max(1, max_entries)
        self._create_lock = Lock()
        self._recent: OrderedDict[ModelCacheKey, None] = OrderedDict()
        self.cache = SimpleMemoryCache(timeout=timeout, namespace=None)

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
            await self.cache.delete(key)
            self._recent.pop(key, None)
            model = None
            self._release_evicted_memory()

        if model is None:
            async with self._create_lock:
                model = await self.cache.get(key)
                if model is None:
                    if factory is not None:
                        model = await asyncio.to_thread(factory)
                    else:
                        model = await asyncio.to_thread(
                            from_model_type, model_name, model_type, model_task, **model_kwargs
                        )
                    await self.cache.set(key, model, ttl=ttl)
                    self._attach_ttl_cleanup(key, ttl)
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
            self._attach_ttl_cleanup(key, ttl)

    async def drop(self, model_name: str) -> None:
        """Forget a model now, whatever its options, so its memory is free for another."""
        keys = [key for key in self.cache._cache if clean_name(key[0]) == clean_name(model_name)]
        for key in keys:
            await self.cache.delete(key)
            self._recent.pop(key, None)
        if keys:
            self._release_evicted_memory()

    def _attach_ttl_cleanup(self, key: ModelCacheKey, ttl: int | float | None) -> None:
        if not ttl or key not in self.cache._handlers:
            return
        existing = self.cache._handlers.pop(key, None)
        if existing is not None:
            existing.cancel()
        loop = asyncio.get_running_loop()
        self.cache._handlers[key] = loop.call_later(ttl, self._on_ttl_expire, key)

    def _touch(self, key: ModelCacheKey) -> None:
        self._recent[key] = None
        self._recent.move_to_end(key)

    def _on_ttl_expire(self, key: ModelCacheKey) -> None:
        self.cache._handlers.pop(key, None)
        removed = self.cache._cache.pop(key, None) is not None
        self._recent.pop(key, None)
        if removed:
            self._release_evicted_memory()

    async def _evict_surplus(self) -> None:
        stale = [key for key in self._recent if key not in self.cache._cache]
        for key in stale:
            del self._recent[key]

        evicted = bool(stale)
        while len(self._recent) > self.max_entries:
            oldest, _ = self._recent.popitem(last=False)
            await self.cache.delete(oldest)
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
