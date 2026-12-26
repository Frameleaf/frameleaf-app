import {
  addMemoryAssets,
  addMemoryShowLess,
  deleteMemory,
  getMemoryShowLess,
  memoriesStatistics,
  MemorySearchOrder,
  removeMemoryAssets,
  removeMemoryShowLess,
  searchMemories,
  updateAsset,
  updateMemory,
  type AssetResponseDto,
  type MemoryResponseDto,
  type MemoryShowLessDto,
  type MemoryShowLessResponseDto,
  type MemorySlimAssetDto,
} from '@frameleaf/sdk';
import { toastManager } from '@frameleaf/ui';
import { isEqual, omitBy } from 'lodash-es';
import { DateTime } from 'luxon';
import { t } from 'svelte-i18n';
import { SvelteMap } from 'svelte/reactivity';
import { fromStore, get } from 'svelte/store';
import { goto } from '$app/navigation';
import { page } from '$app/state';
import { QueryParameter } from '$lib/constants';
import { onLibraryAccessChange } from '$lib/frameleaf/library-access';
import { trackSessionLockRefresh } from '$lib/frameleaf/session-access.svelte';
import { authManager } from '$lib/managers/auth-manager.svelte';
import { eventManager } from '$lib/managers/event-manager.svelte';
import type { TimelineAsset } from '$lib/managers/timeline-manager/types';
import { userPreferencesManager } from '$lib/managers/user-preferences-manager.svelte';
import { Route } from '$lib/route';
import { memoryHeadline } from '$lib/utils';
import { handleError } from '$lib/utils/handle-error';
import { toTimelineAsset } from '$lib/utils/timeline-util';

type MemoriesQuery = Parameters<typeof searchMemories>[0];

type MemoryIndexEntry = {
  memoryIndex: number;
  assetIndexes: Map<string, number>;
};

type AdjacentMemory = {
  href: string;
  assetId: string;
  title: string;
};

/**
 * FL-1793: list entries are loaded slim with `slimAssets` populated for covers, counts, and routes;
 * full `assets` are hydrated on demand when a memory is opened via `loadMemory()`.
 */
export type LoadedMemory = MemoryResponseDto & { slimAssets: MemorySlimAssetDto[] };

/** Active player state derived from the current memory route parameters. */
export type MemoryState = {
  memory: LoadedMemory;
  asset: TimelineAsset;
  /** Combined assets across previous, current, and next memories for viewer navigation. */
  viewerAssets: AssetResponseDto[];
  previousMemory?: AdjacentMemory;
  nextMemory?: AdjacentMemory;
  previousHref?: string;
  nextHref?: string;
  getAssetHref: (assetId: string) => string | undefined;
};

/** Undo duration for removing an asset from a memory before deleting an emptied memory. */
export const MEMORY_REMOVE_UNDO_TIMEOUT_MS = 6000;

const PAGE_SIZE = 250;
const HOURLY_REFRESH_MS = 60 * 60 * 1000;

const toSlimAsset = (asset: AssetResponseDto): MemorySlimAssetDto => ({
  id: asset.id,
  type: asset.type,
  thumbhash: asset.thumbhash,
  fileCreatedAt: asset.fileCreatedAt,
  localDateTime: asset.localDateTime,
  width: asset.width ?? null,
  height: asset.height ?? null,
  visibility: asset.visibility,
});

const hasMatchingAssetIds = (fullAssets: AssetResponseDto[], slimAssets: MemorySlimAssetDto[]): boolean =>
  fullAssets.length === slimAssets.length && slimAssets.every(({ id }) => fullAssets.some((asset) => asset.id === id));

const normalizeLoadedMemory = (memory: MemoryResponseDto): LoadedMemory =>
  Object.assign(memory, {
    slimAssets: memory.assets.length > 0 ? memory.assets.map((asset) => toSlimAsset(asset)) : (memory.slimAssets ?? []),
  });

const stripUndefinedFilters = (query: MemoriesQuery): MemoriesQuery => omitBy(query, (value) => value === undefined);

const reorderByAssetIds = <T extends { id: string }>(items: T[], desiredOrder: string[]): T[] => {
  const byId = new Map(items.map((item) => [item.id, item] as const));
  const ordered = desiredOrder.map((id) => byId.get(id)).filter((item) => item !== undefined);
  const placed = new Set(desiredOrder);
  return [...ordered, ...items.filter((item) => !placed.has(item.id))];
};

class MemoryStore {
  #loading = $state<Promise<void>>();
  #filters = $state<MemoriesQuery>({ size: PAGE_SIZE, order: MemorySearchOrder.Desc });
  #total = $state<number | undefined>();
  #memories = $state<LoadedMemory[]>([]);
  /** FL-1408: true while first memories are still being generated after initial import. */
  preparing = $state(false);
  /** FL-62: memories hidden by the owner, listed separately under Hidden memories. */
  #hidden = $state<LoadedMemory[]>([]);
  /** FL-62: show-less rules configured by the owner. */
  showLess = $state<MemoryShowLessResponseDto[]>([]);

  #hasNextPage = true;
  #nextPage = 1;
  /** Total memories returned by paginated queries, including empty ones excluded from display. */
  #receivedCount = 0;
  #queuedNextPage = false;
  #listEpoch = 0;
  /**
   * FL-1793: incremented on lock, unlock, and logout so hydrated items from a previous access boundary
   * are never carried across reloads.
   */
  #accessEpoch = 0;
  /** FL-1793: incremented on local item mutations so concurrent full-memory reads retry cleanly. */
  #editSeq = 0;
  /** Hydrated items preserved across ordinary reloads at the same `#accessEpoch`. */
  #preservedFullItems?: { accessEpoch: number; byMemoryId: Map<string, AssetResponseDto[]> };
  /** In-flight full-memory reads deduplicated per edit revision. */
  #inFlightFullReads = new Map<string, { editSeq: number; read: Promise<MemoryResponseDto | undefined> }>();

  #headlineStore = fromStore(memoryHeadline);

  #routeState = $derived({
    memoryId: page.params.id,
    assetId: page.url.searchParams.get(QueryParameter.ASSET_ID) ?? undefined,
    isSaved: page.url.searchParams.get(QueryParameter.IS_SAVED) === 'true' || undefined,
  });

  memoriesHref = $derived(Route.memories({ isSaved: this.#routeState.isSaved }));

  #index = $derived.by(() => {
    const map = new SvelteMap<string, MemoryIndexEntry>();
    for (const [memoryIndex, memory] of this.#memories.entries()) {
      const assetIndexes = new Map(memory.slimAssets.map((asset, assetIndex) => [asset.id, assetIndex] as const));
      map.set(memory.id, { memoryIndex, assetIndexes });
    }
    return map;
  });

  #activeLocation = $derived(this.#index.get(this.#routeState.memoryId ?? ''));

  #viewerAssets = $derived.by(() => {
    const location = this.#activeLocation;
    if (!location) {
      return [];
    }

    const idx = location.memoryIndex;
    return [
      ...(this.#memories[idx - 1]?.assets ?? []),
      ...this.#memories[idx].assets,
      ...(this.#memories[idx + 1]?.assets ?? []),
    ];
  });

  current = $derived.by((): MemoryState | undefined => {
    const { memoryId, assetId } = this.#routeState;
    if (memoryId === undefined || assetId === undefined) {
      return undefined;
    }

    const location = this.#activeLocation;
    if (!location) {
      return undefined;
    }

    const { memoryIndex, assetIndexes } = location;
    const assetIndex = assetIndexes.get(assetId);
    if (assetIndex === undefined) {
      return undefined;
    }

    const memory = this.#memories[memoryIndex];
    const asset = memory.assets.find(({ id }) => id === assetId);
    if (!asset) {
      return undefined;
    }

    const previousMemory = this.#memories[memoryIndex - 1];
    const nextMemory = this.#memories[memoryIndex + 1];

    return {
      memory,
      asset: toTimelineAsset(asset),
      viewerAssets: this.#viewerAssets,
      previousMemory: this.#formatAdjacentMemory(previousMemory),
      nextMemory: this.#formatAdjacentMemory(nextMemory),
      previousHref:
        assetIndex > 0
          ? this.#buildMemoryHref(memory, memory.slimAssets[assetIndex - 1])
          : this.#buildMemoryHref(previousMemory, previousMemory?.slimAssets.at(-1)),
      nextHref:
        assetIndex < memory.slimAssets.length - 1
          ? this.#buildMemoryHref(memory, memory.slimAssets[assetIndex + 1])
          : this.#buildMemoryHref(nextMemory, nextMemory?.slimAssets[0]),
      getAssetHref: (targetAssetId: string) => this.#buildMemoryHref(memory, { id: targetAssetId }),
    };
  });

  constructor() {
    // FL-62: initialize query filters from the user's saved memory preferences.
    this.#filters = stripUndefinedFilters(this.#buildPreferenceFilters());

    eventManager.on({
      AuthLogout: () => {
        this.#clearListCache();
        this.#accessEpoch += 1;
        this.hidden = [];
        this.showLess = [];
      },
      AuthUserLoaded: () => {
        if (!authManager.isSharedLink) {
          void this.#ensureInitialized();
        }
      },
    });

    // FL-195: reload memories whenever session lock access expands or restricts.
    onLibraryAccessChange((change) => {
      if (change === 'restricted' || change === 'expanded') {
        void trackSessionLockRefresh(this.reloadForSessionAccess());
      }
    });

    if (authManager.authenticated && !authManager.isSharedLink) {
      void this.#ensureInitialized();
    }

    this.#startHourlyRefresh();
  }

  get filters(): MemoriesQuery {
    return this.#filters;
  }

  get memories(): LoadedMemory[] {
    return this.#memories;
  }

  /** Normalizes assigned memories so `slimAssets` is always populated. */
  set memories(items: MemoryResponseDto[]) {
    this.#memories = items.map((memory) => normalizeLoadedMemory(memory));
  }

  get hidden(): LoadedMemory[] {
    return this.#hidden;
  }

  set hidden(items: MemoryResponseDto[]) {
    this.#hidden = items.map((memory) => normalizeLoadedMemory(memory));
  }

  get hasNextPage(): boolean {
    return this.#hasNextPage;
  }

  get total(): number | undefined {
    return this.#total;
  }

  get loading(): Promise<void> | undefined {
    return this.#loading;
  }

  setFilters(nextFilters: MemoriesQuery): void {
    const normalized = stripUndefinedFilters(nextFilters);
    if (isEqual(this.#filters, normalized)) {
      return;
    }

    this.#filters = normalized;
    this.#clearListCache();
    this.loadNextPage();
  }

  refresh(): Promise<void> {
    return this.#ensureInitialized();
  }

  /** Discards cached memories and reloads lists for the new session access boundary. */
  async reloadForSessionAccess(): Promise<void> {
    this.#clearListCache();
    this.#accessEpoch += 1;
    this.hidden = [];
    this.showLess = [];
    await Promise.all([this.#ensureInitialized(), this.loadHidden(), this.loadShowLess()]);
  }

  applyPreferences(): Promise<void> {
    this.setFilters(this.#buildPreferenceFilters());
    return this.refresh();
  }

  /** Locates the memory containing `assetId`, preferring `memoryId` and its immediate neighbours. */
  getMemoryWithAsset(assetId: string, memoryId: string): LoadedMemory | undefined {
    const location = this.#index.get(memoryId);
    if (!location) {
      return undefined;
    }

    const { memoryIndex } = location;
    for (const candidateIndex of [memoryIndex, memoryIndex - 1, memoryIndex + 1]) {
      const candidate = this.#memories[candidateIndex];
      if (candidate && this.#index.get(candidate.id)?.assetIndexes.has(assetId)) {
        return candidate;
      }
    }

    return undefined;
  }

  /**
   * Hydrates full assets for `id` (inserting it into the list if outside loaded pages) and prefetches
   * adjacent memories in the background for smooth viewer navigation.
   */
  async loadMemory(id: string): Promise<LoadedMemory | undefined> {
    const loaded = await this.#hydrateMemory(id);
    if (loaded) {
      const idx = this.#memories.findIndex((item) => item.id === id);
      for (const neighbour of [this.#memories[idx - 1], this.#memories[idx + 1]]) {
        if (neighbour) {
          void this.#hydrateMemory(neighbour.id);
        }
      }
    }

    return loaded;
  }

  async hideAssets(ids: string[]): Promise<void> {
    if (this.current && ids.includes(this.current.asset.id)) {
      await this.#navigateAwayFromCurrent();
    }

    const hiddenIds = new Set(ids);
    this.#editSeq += 1;
    for (const memory of this.#memories) {
      memory.assets = memory.assets.filter((asset) => !hiddenIds.has(asset.id));
      memory.slimAssets = memory.slimAssets.filter((asset) => !hiddenIds.has(asset.id));
    }

    this.#memories = this.#memories.filter((memory) => memory.slimAssets.length > 0);
  }

  /**
   * FL-83 (MPY-1): removes the active asset from its memory immediately on the server and offers an
   * Undo toast. Emptied memories leave the list immediately and are deleted once the Undo window ends.
   * The player stays in the memory while it still has items (FL-2453).
   */
  async removeCurrentAsset(): Promise<void> {
    const active = this.current;
    if (!active) {
      return;
    }

    const memory = this.#findMemory(active.memory.id);
    const assetIndex = memory?.assets.findIndex((asset) => asset.id === active.asset.id) ?? -1;
    if (!memory || assetIndex === -1) {
      return;
    }

    const isCurrentSession = authManager.captureSession();
    const removedAsset = memory.assets[assetIndex];

    const results = await removeMemoryAssets({ id: memory.id, bulkIdsDto: { ids: [removedAsset.id] } });
    if (!isCurrentSession()) {
      return;
    }
    if (results.find((entry) => entry.id === removedAsset.id)?.success !== true) {
      throw new Error('Unable to remove the item from this memory');
    }

    // FL-2453: move on before the item leaves the list. A player with no current item closes itself, and
    // that redirect would win over this move. Nothing to do when playback already moved on or was closed.
    if (this.current?.memory.id === memory.id && this.current.asset.id === removedAsset.id) {
      const index = memory.slimAssets.findIndex(({ id }) => id === removedAsset.id);
      const stayHref = this.#buildMemoryHref(memory, memory.slimAssets[index + 1] ?? memory.slimAssets[index - 1]);
      const { nextHref, previousHref } = this.current;
      await this.#navigate(stayHref ?? nextHref ?? previousHref ?? this.memoriesHref);
      if (!isCurrentSession()) {
        return;
      }
    }

    this.#editSeq += 1;
    // A reload during the request may have listed this memory anew, or kept its full items to reuse
    // (`#preservedFullItems` holds the same array): drop the item from both, in place.
    for (const entry of new Set([memory, this.#findMemory(memory.id) ?? memory])) {
      const index = entry.assets.findIndex(({ id }) => id === removedAsset.id);
      if (index !== -1) {
        entry.assets.splice(index, 1);
      }
      entry.slimAssets = entry.slimAssets.filter(({ id }) => id !== removedAsset.id);
    }

    const memoryIndex = this.#memories.findIndex(({ id }) => id === memory.id);
    const emptied = memory.slimAssets.length === 0;
    if (emptied) {
      this.#memories = this.#memories.filter(({ id }) => id !== memory.id);
    }

    const translate = get(t);
    let finalized = false;
    const deleteTimer = emptied
      ? setTimeout(() => {
          if (finalized || !isCurrentSession()) {
            return;
          }
          finalized = true;
          void deleteMemory({ id: memory.id }).catch((error) =>
            handleError(error, translate('errors.something_went_wrong')),
          );
        }, MEMORY_REMOVE_UNDO_TIMEOUT_MS)
      : undefined;

    toastManager.primary(
      {
        description: translate('frameleaf_memories_item_removed', {
          values: { name: removedAsset.originalFileName },
        }),
        button: (close) => ({
          label: translate('undo'),
          onclick: () => {
            close();
            if (finalized || !isCurrentSession()) {
              return;
            }
            finalized = true;
            clearTimeout(deleteTimer);
            void this.#restoreRemovedAsset(
              memory,
              memoryIndex,
              removedAsset,
              assetIndex,
              emptied,
              isCurrentSession,
            ).catch((error) => handleError(error, translate('errors.something_went_wrong')));
          },
        }),
      },
      { timeout: MEMORY_REMOVE_UNDO_TIMEOUT_MS },
    );
  }

  /** FL-83 (MPY-3): toggles the favorite flag of the currently displayed asset across loaded memories. */
  async toggleCurrentAssetFavorite(): Promise<void> {
    const active = this.current;
    if (!active) {
      return;
    }

    const { id } = active.asset;
    const nextFavorite = !active.asset.isFavorite;
    const isCurrentSession = authManager.captureSession();

    await updateAsset({ id, updateAssetDto: { isFavorite: nextFavorite } });
    if (!isCurrentSession()) {
      return;
    }

    for (const memory of this.#memories) {
      for (const asset of memory.assets) {
        if (asset.id === id) {
          asset.isFavorite = nextFavorite;
        }
      }
    }
  }

  /** Toggles the saved flag on a loaded memory so it is retained by the server. */
  async toggleMemorySaved(id: string): Promise<void> {
    const memory = this.#findMemory(id);
    if (!memory) {
      return;
    }

    const nextSaved = !memory.isSaved;
    const isCurrentSession = authManager.captureSession();
    await updateMemory({ id, memoryUpdateDto: { isSaved: nextSaved } });
    if (isCurrentSession()) {
      memory.isSaved = nextSaved;
    }
  }

  /** FL-62 (MI-1): hides a memory from the index/player and moves it to Hidden memories. */
  async hideMemory(id: string): Promise<void> {
    const memory = this.#findMemory(id);
    if (!memory) {
      return;
    }

    const isCurrentSession = authManager.captureSession();
    if (this.current?.memory.id === id) {
      await this.#navigate(this.current.nextMemory?.href ?? this.current.previousMemory?.href ?? this.memoriesHref);
    }
    if (!isCurrentSession()) {
      return;
    }

    const updated = await updateMemory({ id, memoryUpdateDto: { isHidden: true } });
    if (!isCurrentSession()) {
      return;
    }

    this.#memories = this.#memories.filter((item) => item.id !== id);
    this.hidden = [{ ...memory, ...updated, assets: updated.assets ?? memory.assets }, ...this.#hidden];
  }

  /** FL-62: restores a memory from Hidden memories back into chronological position in the index. */
  async restoreMemory(id: string): Promise<void> {
    const memory = this.#hidden.find((item) => item.id === id);
    if (!memory) {
      return;
    }

    const isCurrentSession = authManager.captureSession();
    const updated = await updateMemory({ id, memoryUpdateDto: { isHidden: false } });
    if (!isCurrentSession()) {
      return;
    }

    const restored = normalizeLoadedMemory({ ...memory, ...updated, assets: updated.assets ?? memory.assets });
    this.#hidden = this.#hidden.filter((item) => item.id !== id);

    if (restored.slimAssets.length > 0 && !this.#index.has(id)) {
      this.#insertMemoryChronologically(restored);
    }
  }

  /** Loads the owner's hidden memories for the Hidden memories section. */
  async loadHidden(): Promise<void> {
    const isCurrent = this.#captureListGuard();
    const items = await searchMemories({
      isHidden: true,
      includeSpaces: true,
      order: MemorySearchOrder.Desc,
      size: PAGE_SIZE,
      slim: true,
    });

    if (!isCurrent()) {
      return;
    }

    this.hidden = items.filter((item) => item.assets.length > 0 || (item.slimAssets?.length ?? 0) > 0);
  }

  /** FL-62: updates a memory's custom title and/or custom asset playback order. */
  async updateCuration(id: string, curation: { title?: string | null; assetOrder?: string[] }): Promise<void> {
    const memory = this.#findMemory(id);
    if (!memory) {
      return;
    }

    const isCurrentSession = authManager.captureSession();
    const updated = await updateMemory({ id, memoryUpdateDto: curation });
    if (!isCurrentSession()) {
      return;
    }

    if (curation.title !== undefined) {
      memory.title = updated.title ?? null;
    }
    if (curation.assetOrder) {
      this.#editSeq += 1;
      memory.assets = reorderByAssetIds(memory.assets, curation.assetOrder);
      memory.slimAssets = reorderByAssetIds(memory.slimAssets, curation.assetOrder);
    }
  }

  /** Loads the owner's show-less rules for memory preferences. */
  async loadShowLess(): Promise<void> {
    const isCurrent = this.#captureListGuard();
    const rules = await getMemoryShowLess();
    if (isCurrent()) {
      this.showLess = rules;
    }
  }

  /** FL-62: adds a show-less rule and reloads memories and rules from the server. */
  async addShowLess(rule: MemoryShowLessDto): Promise<void> {
    const isCurrentSession = authManager.captureSession();
    await addMemoryShowLess({ memoryShowLessDto: rule });
    if (!isCurrentSession()) {
      return;
    }

    const reloading = this.#reloadList();
    await Promise.all([this.loadShowLess(), reloading]);
  }

  /** FL-62: removes a show-less rule and reloads memories and rules from the server. */
  async removeShowLess(rule: MemoryShowLessDto): Promise<void> {
    const isCurrentSession = authManager.captureSession();
    await removeMemoryShowLess({ memoryShowLessDto: { kind: rule.kind, value: rule.value } });
    if (!isCurrentSession()) {
      return;
    }

    const reloading = this.#reloadList();
    await Promise.all([this.loadShowLess(), reloading]);
  }

  loadNextPage(): void {
    if (!this.#hasNextPage) {
      return;
    }

    if (this.#loading === undefined) {
      void this.#ensureInitialized().catch((error) => handleError(error, get(t)('errors.something_went_wrong')));
    } else {
      this.#queuedNextPage = true;
    }
  }

  #buildPreferenceFilters(): MemoriesQuery {
    const { showUpcoming, onlyFavorites } = userPreferencesManager.memories;
    return {
      size: PAGE_SIZE,
      order: MemorySearchOrder.Desc,
      isSaved: onlyFavorites ? true : undefined,
      isUpcoming: showUpcoming ? undefined : false,
    };
  }

  #buildMemoryHref(memory: { id: string } | undefined, asset: { id: string } | undefined): string | undefined {
    if (!memory || !asset) {
      return undefined;
    }

    return Route.viewMemory({ id: memory.id, assetId: asset.id, isSaved: this.#routeState.isSaved });
  }

  #formatAdjacentMemory(memory: LoadedMemory | undefined): AdjacentMemory | undefined {
    if (!memory) {
      return undefined;
    }

    const coverAsset = memory.slimAssets[0];
    const href = this.#buildMemoryHref(memory, coverAsset);
    if (!href) {
      return undefined;
    }

    return {
      href,
      assetId: coverAsset.id,
      title: this.#headlineStore.current(memory).title,
    };
  }

  #findMemory(id: string): LoadedMemory | undefined {
    const location = this.#index.get(id);
    return location ? this.#memories[location.memoryIndex] : undefined;
  }

  #captureListGuard(): () => boolean {
    const epoch = this.#listEpoch;
    const isCurrentSession = authManager.captureSession();
    return () => epoch === this.#listEpoch && isCurrentSession();
  }

  #insertMemoryChronologically(memory: LoadedMemory): void {
    const insertIndex = this.#memories.findIndex(({ memoryAt }) => memoryAt < memory.memoryAt);
    this.#memories.splice(insertIndex === -1 ? this.#memories.length : insertIndex, 0, memory);
  }

  async #hydrateMemory(id: string, retried = false): Promise<LoadedMemory | undefined> {
    const existing = this.#findMemory(id);
    if (existing && existing.assets.length > 0) {
      return existing;
    }

    const isCurrent = this.#captureListGuard();
    const editSeq = this.#editSeq;
    let pending = this.#inFlightFullReads.get(id);

    if (pending?.editSeq !== editSeq) {
      const read = searchMemories({ id })
        .then(([found]) => found)
        .catch(() => undefined)
        .finally(() => {
          if (this.#inFlightFullReads.get(id)?.read === read) {
            this.#inFlightFullReads.delete(id);
          }
        });
      pending = { editSeq, read };
      this.#inFlightFullReads.set(id, pending);
    }

    const found = await pending.read;
    if (!isCurrent()) {
      return undefined;
    }

    if (this.#editSeq !== editSeq) {
      return retried ? this.#findMemory(id) : this.#hydrateMemory(id, true);
    }

    if (!found && !retried) {
      return this.#hydrateMemory(id, true);
    }

    if (!found || found.assets.length === 0) {
      return undefined;
    }

    const hydrated = normalizeLoadedMemory(found);
    const listedIndex = this.#memories.findIndex((item) => item.id === id);
    if (listedIndex === -1) {
      this.#insertMemoryChronologically(hydrated);
    } else {
      this.#memories[listedIndex] = hydrated;
    }

    return this.#findMemory(id);
  }

  async #restoreRemovedAsset(
    memory: LoadedMemory,
    memoryIndex: number,
    asset: AssetResponseDto,
    assetIndex: number,
    emptied: boolean,
    isCurrentSession: () => boolean,
  ): Promise<void> {
    const results = await addMemoryAssets({ id: memory.id, bulkIdsDto: { ids: [asset.id] } });
    if (!isCurrentSession()) {
      return;
    }
    if (results.find((entry) => entry.id === asset.id)?.success !== true) {
      throw new Error('Unable to restore the item to this memory');
    }

    this.#editSeq += 1;
    memory.assets.splice(Math.min(assetIndex, memory.assets.length), 0, asset);
    memory.slimAssets.splice(Math.min(assetIndex, memory.slimAssets.length), 0, toSlimAsset(asset));
    if (emptied && !this.#memories.includes(memory)) {
      this.#memories.splice(Math.min(memoryIndex, this.#memories.length), 0, memory);
    }
  }

  #reloadList(): Promise<void> {
    this.#clearListCache();
    return this.#ensureInitialized();
  }

  #navigateAwayFromCurrent(): Promise<void> {
    const { nextHref, previousHref } = this.current ?? {};
    return this.#navigate(nextHref ?? previousHref ?? this.memoriesHref);
  }

  #navigate(href: string): Promise<void> {
    return goto(href, { replace: true, reset: false });
  }

  #clearListCache(): void {
    const byMemoryId = new Map(
      this.#memories.filter((memory) => memory.assets.length > 0).map((memory) => [memory.id, memory.assets] as const),
    );
    this.#preservedFullItems = byMemoryId.size > 0 ? { accessEpoch: this.#accessEpoch, byMemoryId } : undefined;
    this.#inFlightFullReads.clear();
    this.#listEpoch += 1;
    this.#loading = undefined;
    this.#queuedNextPage = false;
    this.#hasNextPage = true;
    this.#nextPage = 1;
    this.#total = undefined;
    this.#receivedCount = 0;
    this.#memories = [];
    this.preparing = false;
  }

  #ensureInitialized(): Promise<void> {
    if (!this.#loading) {
      const pending = this.#fetchPages(this.#listEpoch).finally(() => {
        if (this.#loading === pending) {
          this.#loading = undefined;
        }
      });
      this.#loading = pending;
    }

    return this.#loading;
  }

  async #fetchPages(epoch: number): Promise<void> {
    while (this.#hasNextPage) {
      this.#queuedNextPage = false;

      // FL-1793: list requests stay slim so thumbnails render without transferring full asset payloads.
      const items = await searchMemories({
        ...this.#filters,
        includeSpaces: true,
        slim: true,
        page: this.#nextPage,
      });
      if (epoch !== this.#listEpoch) {
        return;
      }

      const statistics =
        this.#total === undefined ? await memoriesStatistics({ ...this.#filters, includeSpaces: true }) : undefined;
      if (epoch !== this.#listEpoch) {
        return;
      }

      const total = statistics?.total ?? this.#total ?? 0;
      if (statistics) {
        this.preparing = statistics.preparing ?? false;
      }

      this.#nextPage += 1;
      this.#receivedCount += items.length;
      this.#total = total;

      const existingIds = new Set(this.#memories.map(({ id }) => id));
      const preserved =
        this.#preservedFullItems?.accessEpoch === this.#accessEpoch ? this.#preservedFullItems.byMemoryId : undefined;

      for (const raw of items) {
        const entry = normalizeLoadedMemory(raw);
        const keptAssets = preserved?.get(entry.id);
        if (keptAssets && hasMatchingAssetIds(keptAssets, entry.slimAssets)) {
          entry.assets = entry.slimAssets.map(({ id }) => keptAssets.find((asset) => asset.id === id)!);
        }

        // Empty memories advance pagination totals without being added to the visible list.
        if (entry.slimAssets.length > 0 && !existingIds.has(entry.id)) {
          existingIds.add(entry.id);
          this.#memories.push(entry);
        }
      }

      const openMemoryId = page.params?.id;
      if (openMemoryId && this.#findMemory(openMemoryId)?.assets.length === 0) {
        void this.loadMemory(openMemoryId);
      }

      this.#hasNextPage = this.#receivedCount < total;
      if (!this.#queuedNextPage) {
        break;
      }
    }
  }

  #startHourlyRefresh(): void {
    const now = DateTime.utc();
    let nextTick = now.set({ minute: 0, second: 5 });
    if (nextTick <= now) {
      nextTick = nextTick.plus({ hours: 1 });
    }

    const initialDelayMs = nextTick.diff(now).as('milliseconds');
    const triggerRefresh = () => {
      if (!authManager.authenticated || authManager.isSharedLink || this.#nextPage > 2) {
        return;
      }
      this.#clearListCache();
      this.loadNextPage();
    };

    setTimeout(() => {
      triggerRefresh();
      setInterval(triggerRefresh, HOURLY_REFRESH_MS);
    }, initialDelayMs);
  }
}

export const memoryManager = new MemoryStore();
