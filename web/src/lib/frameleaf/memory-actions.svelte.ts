import {
  updateMyPreferences,
  type MemoryShowLessDto,
  type MemoryShowLessResponseDto,
  type MemorySlimAssetDto,
} from '@frameleaf/sdk';
import { t } from 'svelte-i18n';
import { get } from 'svelte/store';
import { createLandmarkAlbum } from '$lib/frameleaf/landmark-albums';
import { enrichMemory, type StudioTemplateId } from '$lib/frameleaf/memory-intelligence';
import { eventStoryLandmark, isEventStory, showLessRuleLabel } from '$lib/frameleaf/memory-stories';
import type { MakeMovieSource } from '$lib/frameleaf/studio/make-movie';
import { toastUndo } from '$lib/frameleaf/toast';
import { authManager } from '$lib/managers/auth-manager.svelte';
import { memoryManager, type LoadedMemory } from '$lib/managers/memory-manager.svelte';
import { userPreferencesManager, type MemoriesPreferences } from '$lib/managers/user-preferences-manager.svelte';
import { Route } from '$lib/route';
import { locale } from '$lib/stores/preferences.store';
import { memoryHeadline } from '$lib/utils';
import { handleError } from '$lib/utils/handle-error';

/**
 * What can be done with memories from their page: the card menus, Memory settings and the retry (FL-62). The classic
 * index (MemoriesPanel) and the 2.0 page (look2/MemoriesPage) each hold one.
 */
export class MemoryActions {
  /** The memories could not be loaded: the page says so with a retry, never "no memories". */
  failed = $state(false);
  retrying = $state(false);
  /** A short message for the page's live region. */
  status = $state('');
  movieOpen = $state(false);
  movieSource = $state<MakeMovieSource | null>(null);
  autoMoviesSaving = $state(false);
  #autoMoviesLocal = $state<boolean>();

  constructor(failed: boolean) {
    this.failed = failed;
  }

  /** Whether memories are recommended for movies ("Made for You"). */
  get autoMovies() {
    return (
      this.#autoMoviesLocal ??
      (authManager.authenticated
        ? ((authManager.preferences?.memories as { autoMovies?: boolean } | undefined)?.autoMovies ?? true)
        : true)
    );
  }

  /** Reads what the page also lists: the hidden memories and the show-less rules. */
  load() {
    const report = (error: unknown) => handleError(error, get(t)('errors.something_went_wrong'));
    void memoryManager.loadHidden().catch(report);
    void memoryManager.loadShowLess().catch(report);
  }

  retry = async () => {
    this.retrying = true;
    await this.#apply();
    this.retrying = false;
  };

  applySetting = (patch: Partial<MemoriesPreferences>) => {
    userPreferencesManager.memories = { ...userPreferencesManager.memories, ...patch };
    return this.#apply();
  };

  async #apply() {
    try {
      await memoryManager.applyPreferences();
      this.failed = false;
    } catch {
      this.failed = true;
    }
  }

  toggleAutoMovies = async () => {
    if (this.autoMoviesSaving) {
      return;
    }
    const previous = this.autoMovies;
    this.autoMoviesSaving = true;
    this.#autoMoviesLocal = !previous;
    try {
      const updated = await updateMyPreferences({
        userPreferencesUpdateDto: { memories: { autoMovies: !previous } },
      });
      authManager.setPreferences(updated);
      this.#autoMoviesLocal = undefined;
    } catch (error) {
      this.#autoMoviesLocal = previous;
      handleError(error, get(t)('errors.something_went_wrong'));
    } finally {
      this.autoMoviesSaving = false;
    }
  };

  /** The memory in the player, from its first item. */
  hrefOf = (memory: LoadedMemory) => {
    const first: MemorySlimAssetDto | undefined = memory.slimAssets[0];
    return first
      ? Route.viewMemory({
          id: memory.id,
          assetId: first.id,
          isSaved: userPreferencesManager.memories.onlyFavorites || undefined,
        })
      : undefined;
  };

  /** Make a movie (FL-561) from a memory. */
  makeMovie = (memory: LoadedMemory, styleTemplate?: StudioTemplateId) => {
    this.movieSource = {
      kind: 'memory',
      memoryId: memory.id,
      name: this.#title(memory),
      itemCount: memory.slimAssets.length,
      previewIds: memory.slimAssets.slice(0, 3).map(({ id }) => id),
      styleTemplate: styleTemplate ?? enrichMemory(memory).templateId,
    };
    this.movieOpen = true;
  };

  toggleFavorite = (memory: LoadedMemory) =>
    this.#run(
      () => memoryManager.toggleMemorySaved(memory.id),
      get(t)(memory.isSaved ? 'frameleaf_memories_removed_from_favorites' : 'frameleaf_memories_added_to_favorites', {
        values: { title: this.#title(memory) },
      }),
    );

  /** Hides a memory; the message carries Undo, which restores it. False when it could not be hidden. */
  hide = async (memory: LoadedMemory, message: string) => {
    try {
      await memoryManager.hideMemory(memory.id);
    } catch (error) {
      handleError(error, get(t)('errors.something_went_wrong'));
      return false;
    }
    toastUndo(message, () => this.restore(memory));
    return true;
  };

  restore = (memory: LoadedMemory) =>
    this.#run(
      () => memoryManager.restoreMemory(memory.id),
      get(t)('frameleaf_memories_restored', { values: { title: this.#title(memory) } }),
    );

  /** FL-356: everything taken at the landmark on the days of the visit, as an album. */
  saveAsAlbum = async (memory: LoadedMemory) => {
    const landmark = eventStoryLandmark(memory);
    if (!landmark || !isEventStory(memory)) {
      return;
    }
    const { startDate, endDate } = memory.data;
    try {
      const albumId = await createLandmarkAlbum({
        landmarkId: landmark.id,
        startDate,
        endDate,
        albumName: this.#title(memory),
        assetIds: memory.slimAssets.map(({ id }) => id),
      });
      this.status = get(t)(albumId ? 'frameleaf_memories_saved_to_albums' : 'frameleaf_search_save_snapshot_empty');
    } catch (error) {
      handleError(error, get(t)('errors.something_went_wrong'));
    }
  };

  showLess = (rule: MemoryShowLessDto) =>
    this.#run(() => memoryManager.addShowLess(rule), get(t)('frameleaf_memories_show_less_added'));

  showAgain = (rule: MemoryShowLessResponseDto) =>
    this.#run(
      () => memoryManager.removeShowLess(rule),
      get(t)('frameleaf_memories_show_less_removed', {
        values: { label: showLessRuleLabel(rule, { t: get(t), locale: get(locale) }) },
      }),
    );

  #title(memory: LoadedMemory) {
    return get(memoryHeadline)(memory).title;
  }

  async #run(action: () => Promise<void>, message: string) {
    try {
      await action();
      this.status = message;
    } catch (error) {
      handleError(error, get(t)('errors.something_went_wrong'));
    }
  }
}
