import { derived, writable } from 'svelte/store';
import { UploadState, type UploadAsset } from '$lib/types';

interface UploadStats {
  errors: number;
  duplicates: number;
  success: number;
  total: number;
  skipped: number;
}

type TrackOutcome = 'success' | 'duplicate' | 'error' | 'skipped';

const emptyStats = (): UploadStats => ({
  errors: 0,
  duplicates: 0,
  success: 0,
  total: 0,
  skipped: 0,
});

/**
 * Compact ID-to-slot index supporting O(1) lookups for single-ID rows while also
 * tracking duplicate IDs safely when callers rewrite an item's `id`.
 */
class UploadSlotIndex {
  readonly #slots = new Map<string, number | number[]>();

  get(id: string): number | number[] | undefined {
    return this.#slots.get(id);
  }

  firstIndex(id: string): number | undefined {
    const entry = this.#slots.get(id);
    return typeof entry === 'number' ? entry : entry?.[0];
  }

  record(id: string, index: number): void {
    const current = this.#slots.get(id);
    if (current === undefined) {
      this.#slots.set(id, index);
    } else if (typeof current === 'number') {
      this.#slots.set(id, [current, index]);
    } else {
      current.push(index);
    }
  }

  rebuild(items: UploadAsset[]): void {
    this.#slots.clear();
    for (let i = 0; i < items.length; i++) {
      this.record(items[i].id, i);
    }
  }

  clear(): void {
    this.#slots.clear();
  }
}

function computeTransferMetrics(
  loaded: number,
  total: number,
  startDate: number | undefined,
): { progress: number; speed: number; eta: number } {
  const transferred = Number.isFinite(loaded) ? Math.max(0, loaded) : 0;
  const size = Number.isFinite(total) ? Math.max(0, total) : 0;
  const elapsedSeconds = startDate === undefined ? 0 : (Date.now() - startDate) / 1000;
  const rawSpeed = elapsedSeconds > 0 ? transferred / elapsedSeconds : 0;
  const speed = Number.isFinite(rawSpeed) ? rawSpeed : 0;
  const rawEta = speed > 0 ? Math.ceil(Math.max(0, size - transferred) / speed) : 0;
  const eta = Number.isFinite(rawEta) ? rawEta : 0;
  const progress = size > 0 ? Math.min(100, Math.floor((transferred / size) * 100)) : 0;

  return { progress, speed, eta };
}

function countByState(items: UploadAsset[], targetState: UploadState): number {
  let count = 0;
  for (const item of items) {
    if (item.state === targetState) {
      count += 1;
    }
  }
  return count;
}

function createUploadStore() {
  const rows = writable<UploadAsset[]>([]);
  const stats = writable<UploadStats>(emptyStats());
  const slotIndex = new UploadSlotIndex();

  const isUploading = derived(rows, (items) => items.length > 0);
  const remainingUploads = derived(rows, (items) => {
    let active = 0;
    for (const item of items) {
      if (item.state === UploadState.PENDING || item.state === UploadState.STARTED) {
        active += 1;
      }
    }
    return active;
  });

  const transformMatchingRows = (id: string, transform: (asset: UploadAsset) => UploadAsset): void => {
    rows.update((current) => {
      const next = current.slice();
      const target = slotIndex.get(id);
      if (target === undefined) {
        return next;
      }

      let idMutated = false;
      if (typeof target === 'number') {
        const updated = transform(next[target]);
        next[target] = updated;
        idMutated = updated.id !== id;
      } else {
        for (const index of target) {
          const updated = transform(next[index]);
          next[index] = updated;
          if (updated.id !== id) {
            idMutated = true;
          }
        }
      }

      if (idMutated) {
        slotIndex.rebuild(next);
      }
      return next;
    });
  };

  const addItem = (asset: UploadAsset): void => {
    rows.update((current) => {
      const existing = slotIndex.get(asset.id);
      if (existing !== undefined) {
        const next = current.slice();
        if (typeof existing === 'number') {
          next[existing] = asset;
        } else {
          for (const index of existing) {
            next[index] = asset;
          }
        }
        return next;
      }

      stats.update((currentStats) => ({ ...currentStats, total: currentStats.total + 1 }));

      slotIndex.record(asset.id, current.length);
      current.push({
        ...asset,
        speed: 0,
        state: UploadState.PENDING,
        progress: 0,
        eta: 0,
      });

      return current;
    });
  };

  const updateItem = (id: string, patch: Partial<UploadAsset>): void => {
    transformMatchingRows(id, (item) => ({ ...item, ...patch }));
  };

  const markStarted = (id: string): void => {
    updateItem(id, {
      state: UploadState.STARTED,
      startDate: Date.now(),
    });
  };

  const updateProgress = (id: string, loaded: number, total: number): void => {
    transformMatchingRows(id, (item) => ({
      ...item,
      ...computeTransferMetrics(loaded, total, item.startDate),
    }));
  };

  const removeItem = (id: string): void => {
    rows.update((current) => {
      const matchIndex = slotIndex.firstIndex(id);
      const removed = matchIndex === undefined ? undefined : current[matchIndex];

      if (removed) {
        stats.update((currentStats) => {
          switch (removed.state) {
            case UploadState.DUPLICATED: {
              return { ...currentStats, duplicates: currentStats.duplicates - 1 };
            }
            case UploadState.ERROR: {
              return { ...currentStats, errors: currentStats.errors - 1 };
            }
            case UploadState.SKIPPED: {
              return { ...currentStats, skipped: currentStats.skipped - 1 };
            }
            case UploadState.DONE: {
              return { ...currentStats, success: currentStats.success - 1, total: currentStats.total - 1 };
            }
            case UploadState.PENDING:
            case UploadState.STARTED:
            case undefined: {
              console.error('Cannot remove uploads in progress');
              return currentStats;
            }
          }
        });
      }

      const remaining = current.filter((item) => item.id !== id);
      slotIndex.rebuild(remaining);
      return remaining;
    });
  };

  /** Removes failed uploads from the queue and adjusts batch totals accordingly. */
  const dismissErrors = (): void => {
    rows.update((current) => {
      const errorCount = countByState(current, UploadState.ERROR);
      if (errorCount > 0) {
        stats.update((currentStats) => ({
          ...currentStats,
          errors: currentStats.errors - errorCount,
          total: currentStats.total - errorCount,
        }));
      }

      const remaining = current.filter((item) => item.state !== UploadState.ERROR);
      slotIndex.rebuild(remaining);
      return remaining;
    });
  };

  /** Clears completed, duplicate, and skipped rows while retaining active and failed uploads. */
  const clearFinished = (): void => {
    rows.update((current) => {
      const duplicateCount = countByState(current, UploadState.DUPLICATED);
      const skippedCount = countByState(current, UploadState.SKIPPED);
      if (duplicateCount > 0 || skippedCount > 0) {
        stats.update((currentStats) => ({
          ...currentStats,
          duplicates: currentStats.duplicates - duplicateCount,
          skipped: currentStats.skipped - skippedCount,
        }));
      }

      const remaining = current.filter(
        (item) =>
          item.state !== UploadState.DONE &&
          item.state !== UploadState.DUPLICATED &&
          item.state !== UploadState.SKIPPED,
      );
      slotIndex.rebuild(remaining);
      return remaining;
    });
  };

  const reset = (): void => {
    slotIndex.clear();
    rows.set([]);
    stats.set(emptyStats());
  };

  const track = (outcome: TrackOutcome): void => {
    stats.update((currentStats) => {
      switch (outcome) {
        case 'success': {
          return { ...currentStats, success: currentStats.success + 1 };
        }
        case 'duplicate': {
          return { ...currentStats, duplicates: currentStats.duplicates + 1 };
        }
        case 'error': {
          return { ...currentStats, errors: currentStats.errors + 1 };
        }
        case 'skipped': {
          return { ...currentStats, skipped: currentStats.skipped + 1 };
        }
      }
    });
  };

  return {
    stats,
    remainingUploads,
    isUploading,
    track,
    dismissErrors,
    clearFinished,
    reset,
    markStarted,
    addItem,
    updateItem,
    removeItem,
    updateProgress,
    subscribe: rows.subscribe,
  };
}

export const uploadAssetsStore = createUploadStore();
