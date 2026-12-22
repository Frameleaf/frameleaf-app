<script lang="ts">
  /**
   * Frameleaf Memories index (FL-62), ported from the September 24 prototype
   * (`design/frameleaf/template/src/Memories.jsx`, `discovery.css:887-1070`, `memories.css`) and built
   * entirely on the real memories API through `memoryManager`, never on the prototype's sample data.
   *
   * - Sections Today, Upcoming ("Next 14 days") and Earlier ("Trips and highlights"), decided from the
   *   viewer's own local date (Memories.jsx:260-360): a birthday by the local date in its data, an "on
   *   this day" memory by its show window; trips, highlights and recaps are Earlier. Upcoming cards read
   *   "Tomorrow" / "In N days", recently passed ones "Yesterday" / "N days ago".
   * - With nothing for today, one quiet row says so and when the next memory arrives (FL-1394). The
   *   day after a first import the same row says the memories are being prepared, and nothing else
   *   (FL-1408).
   * - Each card's menu: Play, Favorite or Remove from favorites, then show less of its person or pet,
   *   its day or its kind (not in the prototype; composed as more menu items, like its menu), then
   *   Hide memory. Hiding replaces deletion (MI-1): hidden memories wait under "Hidden memories",
   *   collapsed to "Show N", where Restore brings them back.
   * - Memory settings (the gear): Show upcoming, Only favorites and the owner's show-less rules, each
   *   of which can be removed again.
   * - The card overline comes from the shared Memories engine and the cover plays its slow pan-and-zoom
   *   preview on hover and keyboard focus; under Reduce Motion the cover holds still.
   *
   * The server already leaves Locked items out of memories; a cover is never a Locked item regardless.
   */
  import { goto } from '$app/navigation';
  import { clickOutside } from '$lib/actions/click-outside';
  import Button from '$lib/components/frameleaf/Button.svelte';
  import EmptyState from '$lib/components/frameleaf/EmptyState.svelte';
  import IconButton from '$lib/components/frameleaf/IconButton.svelte';
  import InlineError from '$lib/components/frameleaf/InlineError.svelte';
  import LandmarkBadge from '$lib/components/frameleaf/LandmarkBadge.svelte';
  import MakeMovieSheet from '$lib/components/frameleaf/MakeMovieSheet.svelte';
  import Menu from '$lib/components/frameleaf/Menu.svelte';
  import { makeMovieSourceKey, type MakeMovieSource } from '$lib/frameleaf/studio/make-movie';
  import MenuItem from '$lib/components/frameleaf/MenuItem.svelte';
  import Skeleton from '$lib/components/frameleaf/Skeleton.svelte';
  import Status from '$lib/components/frameleaf/Status.svelte';
  import { formatLuxon } from '$lib/frameleaf/date-format';
  import { createLandmarkAlbum } from '$lib/frameleaf/landmark-albums';
  import { memoryMotionStyle, memoryOverlineKey, memoryPreviewMotion } from '$lib/frameleaf/memory-engine';
  import {
    assignBentoVariants,
    enrichMemory,
    extractMemoryYears,
    filterEnrichedMemories,
    MEMORY_FILTER_CATEGORIES,
    pickMadeForYou,
    studioTemplateById,
    type BentoVariant,
    type EnrichedMemory,
    type MemoryFilterCategory,
    type StudioTemplateId,
  } from '$lib/frameleaf/memory-intelligence';
  import {
    eventStoryLandmark,
    groupMemories,
    isEventStory,
    localToday,
    memoryOccasion,
    memoryStoryKind,
    occasionOverlineKey,
    showLessOptions,
    showLessRuleLabel,
    type MemoryEntry,
    type MemoryStoryKind,
  } from '$lib/frameleaf/memory-stories';
  import { FLIP_DURATION_MS, prefersReducedMotion } from '$lib/frameleaf/motion';
  import { toastUndo } from '$lib/frameleaf/toast';
  import { authManager } from '$lib/managers/auth-manager.svelte';
  import { featureFlagsManager } from '$lib/managers/feature-flags-manager.svelte';
  import { type LoadedMemory, memoryManager } from '$lib/managers/memory-manager.svelte';
  import { userPreferencesManager, type MemoriesPreferences } from '$lib/managers/user-preferences-manager.svelte';
  import { Route } from '$lib/route';
  import { locale } from '$lib/stores/preferences.store';
  import { getAssetMediaUrl, memoryHeadline } from '$lib/utils';
  import { handleError } from '$lib/utils/handle-error';
  import {
    AssetMediaSize,
    AssetVisibility,
    updateMyPreferences,
    type MemoryShowLessDto,
    type MemoryShowLessResponseDto,
  } from '@frameleaf/sdk';
  import { Icon } from '@frameleaf/ui';
  import {
    mdiAccountHeartOutline,
    mdiCakeVariantOutline,
    mdiCalendarTodayOutline,
    mdiChevronDown,
    mdiChevronUp,
    mdiClose,
    mdiCogOutline,
    mdiCreation,
    mdiDotsVertical,
    mdiEyeOffOutline,
    mdiFlowerTulipOutline,
    mdiHeart,
    mdiHeartOutline,
    mdiHistory,
    mdiImageAlbum,
    mdiImageMultipleOutline,
    mdiMapMarkerOutline,
    mdiMinusCircleOutline,
    mdiPawOutline,
    mdiMovieOpenPlayOutline,
    mdiBookOpenPageVariantOutline,
    mdiPlay,
    mdiRestore,
    mdiStarOutline,
  } from '@mdi/js';
  import { DateTime } from 'luxon';
  import { onMount, tick } from 'svelte';
  import type { Attachment } from 'svelte/attachments';
  import { t } from 'svelte-i18n';

  interface Props {
    /** The page could not load the memories: the index says so with a retry, never "no memories". */
    loadFailed?: boolean;
  }

  let { loadFailed = false }: Props = $props();

  // svelte-ignore state_referenced_locally
  let failed = $state(loadFailed);
  let retrying = $state(false);
  const retry = async () => {
    retrying = true;
    try {
      await memoryManager.applyPreferences();
      failed = false;
    } catch {
      failed = true;
    } finally {
      retrying = false;
    }
  };

  /** Memories.jsx:20-25, plus the two server kinds the template has no card for. */
  const KIND_ICON: Record<MemoryStoryKind, string> = {
    on_this_day: mdiCalendarTodayOutline,
    event_story: mdiMapMarkerOutline,
    year_in_review: mdiStarOutline,
    birthday: mdiCakeVariantOutline,
    person_recap: mdiAccountHeartOutline,
    pet_story: mdiPawOutline,
  };

  // "Today" is the viewer's local day, and it moves on at midnight while the page stays open.
  let today = $state(localToday());
  onMount(() => {
    const timer = setInterval(() => (today = localToday()), 60_000);
    void memoryManager.loadHidden().catch((error) => handleError(error, $t('errors.something_went_wrong')));
    void memoryManager.loadShowLess().catch((error) => handleError(error, $t('errors.something_went_wrong')));
    return () => clearInterval(timer);
  });

  const preferences = $derived(userPreferencesManager.memories);
  const sections = $derived(groupMemories(memoryManager.memories, { today, showUpcoming: preferences.showUpcoming }));
  const nothing = $derived(
    sections.today.length === 0 && sections.upcoming.length === 0 && sections.earlier.length === 0,
  );
  const nextUp = $derived(sections.upcoming[0]);
  // FL-1408 (M8): the day after a first import, before the overnight look through the library
  const preparing = $derived(memoryManager.preparing && nothing);
  const longToday = $derived(formatLuxon(DateTime.fromISO(today).setLocale($locale ?? 'en'), DateTime.DATE_FULL));

  let activeCategory = $state<MemoryFilterCategory>('all');
  let activeYear = $state<number | null>(null);
  let autoMoviesLocal = $state<boolean | undefined>(undefined);
  let autoMoviesSaving = $state(false);
  const autoMoviesEnabled = $derived(
    autoMoviesLocal ??
      (authManager.authenticated
        ? ((authManager.preferences?.memories as { autoMovies?: boolean } | undefined)?.autoMovies ?? true)
        : true),
  );

  const toggleAutoMovies = async () => {
    if (autoMoviesSaving) {
      return;
    }
    const previous = autoMoviesEnabled;
    const next = !previous;
    autoMoviesSaving = true;
    autoMoviesLocal = next;
    try {
      const updated = await updateMyPreferences({
        userPreferencesUpdateDto: { memories: { autoMovies: next } },
      });
      authManager.setPreferences(updated);
      autoMoviesLocal = undefined;
    } catch (error) {
      autoMoviesLocal = previous;
      handleError(error, $t('errors.something_went_wrong'));
    } finally {
      autoMoviesSaving = false;
    }
  };

  const allEnriched = $derived(memoryManager.memories.map((memory) => enrichMemory(memory)));
  const enrichedById = $derived(
    new Map<string, EnrichedMemory<LoadedMemory>>(allEnriched.map((item) => [item.memory.id, item])),
  );
  const availableYears = $derived(extractMemoryYears(allEnriched));
  const madeForYouItems = $derived(autoMoviesEnabled ? pickMadeForYou(memoryManager.memories, 6) : []);
  const visibleFilterCategories = $derived(
    autoMoviesEnabled
      ? MEMORY_FILTER_CATEGORIES
      : MEMORY_FILTER_CATEGORIES.filter((category) => category.id !== 'made_for_you'),
  );
  $effect(() => {
    if (!autoMoviesEnabled && activeCategory === 'made_for_you') {
      activeCategory = 'all';
    }
  });
  const isFiltered = $derived(activeCategory !== 'all' || activeYear !== null);

  const earlierBentoEntries = $derived.by(() => {
    const enrichedEarlier = sections.earlier.map((entry) => ({
      entry,
      enriched: enrichedById.get(entry.memory.id) ?? enrichMemory(entry.memory),
    }));
    const laidOut = assignBentoVariants(enrichedEarlier.map(({ enriched }) => enriched));
    return enrichedEarlier.map(({ entry }, index) => ({
      entry,
      enriched: laidOut[index],
      variant: laidOut[index].layoutVariant,
    }));
  });

  const filteredBentoEntries = $derived.by(() => {
    if (!isFiltered) {
      return [];
    }
    const allEntries = [...sections.today, ...sections.upcoming, ...sections.earlier];
    const entryById = new Map(allEntries.map((entry) => [entry.memory.id, entry]));
    const matching = filterEnrichedMemories(allEnriched, activeCategory, activeYear);
    const laidOut = assignBentoVariants(matching);
    return laidOut.map((item) => ({
      entry: entryById.get(item.memory.id) ?? { memory: item.memory, bucket: 'earlier' as const },
      enriched: item,
      variant: item.layoutVariant,
    }));
  });

  const yearChapters = $derived.by(() => {
    if (availableYears.length < 2) {
      return [];
    }
    return availableYears.slice(0, 8).map((year) => {
      const matches = allEnriched.filter((item) => item.year === year && item.coverIds.length > 0);
      const lead = [...matches].sort((a, b) => b.importanceScore - a.importanceScore)[0];
      return {
        year,
        count: matches.length,
        coverId: lead?.coverIds[0] ?? null,
      };
    });
  });

  const coverOf = (memory: LoadedMemory | undefined) =>
    memory?.slimAssets.find((asset) => asset.visibility !== AssetVisibility.Locked);

  let status = $state('');
  let settingsOpen = $state(false);
  let showHidden = $state(false);
  let gear: HTMLButtonElement | undefined = $state();

  const cardHref = (memory: LoadedMemory) => {
    const first = memory.slimAssets[0];
    return first
      ? Route.viewMemory({ id: memory.id, assetId: first.id, isSaved: preferences.onlyFavorites || undefined })
      : undefined;
  };

  const play = (memory: LoadedMemory) => {
    const href = cardHref(memory);
    if (href) {
      void goto(href);
    }
  };

  /** Make a movie (FL-561) from a memory, from its card's "…" menu. */
  let movieOpen = $state(false);
  let movieSource = $state<MakeMovieSource | null>(null);
  const makeMovie = (memory: LoadedMemory, title: string, styleTemplate?: StudioTemplateId) => {
    movieSource = {
      kind: 'memory',
      memoryId: memory.id,
      name: title,
      itemCount: memory.slimAssets.length,
      previewIds: memory.slimAssets.slice(0, 3).map(({ id }) => id),
      styleTemplate: styleTemplate ?? enrichedById.get(memory.id)?.templateId,
    };
    movieOpen = true;
  };

  const run = async (action: () => Promise<void>, message: string) => {
    try {
      await action();
      status = message;
    } catch (error) {
      handleError(error, $t('errors.something_went_wrong'));
    }
  };

  const toggleFavorite = (memory: LoadedMemory) => {
    const title = $memoryHeadline(memory).title;
    const message = memory.isSaved
      ? $t('frameleaf_memories_removed_from_favorites', { values: { title } })
      : $t('frameleaf_memories_added_to_favorites', { values: { title } });
    return run(() => memoryManager.toggleMemorySaved(memory.id), message);
  };

  /**
   * Hiding a memory: the cards that remain slide into the space it leaves instead of jumping, and
   * the message carries Undo, which restores it. Under Reduce Motion the cards take their new
   * places at once.
   */
  let root = $state<HTMLElement>();
  const hide = async (memory: LoadedMemory) => {
    const message = $t('frameleaf_memories_hidden_status', { values: { title: $memoryHeadline(memory).title } });
    const cards = [...(root?.querySelectorAll<HTMLElement>('.fm-card') ?? [])];
    const before = new Map(cards.map((card) => [card, card.getBoundingClientRect()]));
    try {
      await memoryManager.hideMemory(memory.id);
    } catch (error) {
      handleError(error, $t('errors.something_went_wrong'));
      return;
    }
    toastUndo(message, () => restore(memory));
    await tick();
    if (!root || prefersReducedMotion()) {
      return;
    }
    const easing = getComputedStyle(root).getPropertyValue('--fl-spring').trim() || 'ease-out';
    for (const [card, from] of before) {
      if (!card.isConnected || typeof card.animate !== 'function') {
        continue;
      }
      const to = card.getBoundingClientRect();
      const [x, y] = [from.left - to.left, from.top - to.top];
      if (x || y) {
        card.animate([{ transform: `translate(${x}px, ${y}px)` }, { transform: 'none' }], {
          duration: FLIP_DURATION_MS,
          easing,
        });
      }
    }
  };

  /** FL-356: everything taken at the landmark on the days of the visit, as an album. */
  const saveAsAlbum = async (memory: LoadedMemory) => {
    const landmark = eventStoryLandmark(memory);
    if (!landmark || !isEventStory(memory)) {
      return;
    }
    const { startDate, endDate } = memory.data;
    const albumName = $memoryHeadline(memory).title;
    try {
      const albumId = await createLandmarkAlbum({
        landmarkId: landmark.id,
        startDate,
        endDate,
        albumName,
        assetIds: memory.slimAssets.map(({ id }) => id),
      });
      status = albumId ? $t('frameleaf_memories_saved_to_albums') : $t('frameleaf_search_save_snapshot_empty');
    } catch (error) {
      handleError(error, $t('errors.something_went_wrong'));
    }
  };

  const restore = (memory: LoadedMemory) =>
    run(
      () => memoryManager.restoreMemory(memory.id),
      $t('frameleaf_memories_restored', { values: { title: $memoryHeadline(memory).title } }),
    );

  const showLess = (rule: MemoryShowLessDto) =>
    run(() => memoryManager.addShowLess(rule), $t('frameleaf_memories_show_less_added'));

  const showAgain = (rule: MemoryShowLessResponseDto) =>
    run(
      () => memoryManager.removeShowLess(rule),
      $t('frameleaf_memories_show_less_removed', { values: { label: ruleLabel(rule) } }),
    );

  const ruleLabel = (rule: MemoryShowLessResponseDto) => showLessRuleLabel(rule, { t: $t, locale: $locale });

  const applySetting = async (patch: Partial<MemoriesPreferences>) => {
    userPreferencesManager.memories = { ...userPreferencesManager.memories, ...patch };
    try {
      await memoryManager.applyPreferences();
      failed = false;
    } catch {
      failed = true;
    }
  };

  const closeSettings = (refocus: boolean) => {
    settingsOpen = false;
    if (refocus) {
      gear?.focus();
    }
  };

  /** Memories.jsx:238: the first switch takes focus when the popover opens. */
  const focusFirst: Attachment<HTMLElement> = (element) => {
    element.querySelector<HTMLElement>('[role="switch"]')?.focus();
  };

  const badge = (entry: MemoryEntry<LoadedMemory>) => {
    if (entry.inDays) {
      return $t('frameleaf_memories_in_days', { values: { count: entry.inDays } });
    }
    if (entry.passedDays) {
      return $t('frameleaf_memories_days_ago', { values: { count: entry.passedDays } });
    }
  };
</script>

{#snippet coverImage(memory: LoadedMemory | undefined, motion: boolean)}
  {@const cover = coverOf(memory)}
  {#if cover}
    <!-- `data-fl-shared` (cards only): the card's cover travels into the player's stage, and back (BRAND.md "Hero"). -->
    <img
      class="fm-cover"
      data-fl-shared={memory && motion ? `memory:${memory.id}` : undefined}
      src={getAssetMediaUrl({ id: cover.id, size: AssetMediaSize.Preview })}
      alt=""
      loading="lazy"
      draggable="false"
      style={motion ? memoryMotionStyle(memoryPreviewMotion(cover.id, prefersReducedMotion())) : undefined}
    />
  {:else}
    <span class="fm-cover-empty" aria-hidden="true"><Icon icon={mdiImageMultipleOutline} size="28" /></span>
  {/if}
{/snippet}

{#snippet card(entry: MemoryEntry<LoadedMemory>, size: 'hero' | 'regular', bentoVariant?: BentoVariant)}
  {@const memory = entry.memory}
  {@const headline = $memoryHeadline(memory)}
  {@const count = $t('frameleaf_memories_item_count', { values: { count: memory.slimAssets.length } })}
  {@const kind = memoryStoryKind(memory)}
  {@const landmark = eventStoryLandmark(memory)}
  {@const occasion = memoryOccasion(memory)}
  {@const enriched = enrichedById.get(memory.id)}
  {@const coverIds = enriched?.coverIds ?? []}
  {@const isTriptych = bentoVariant === 'triptych' && coverIds.length >= 3}
  <article
    class="fm-card {size}"
    class:is-triptych={isTriptych}
    class:is-portrait={bentoVariant === 'portrait'}
    class:favorite={memory.isSaved}
  >
    <a
      class="fm-card-main"
      href={cardHref(memory)}
      aria-label={$t('frameleaf_memories_play_label', {
        values: { title: headline.title, subtitle: headline.subtitle, count },
      })}
    >
      {#if isTriptych}
        <span class="fm-triptych" aria-hidden="true">
          <img
            class="fm-cover"
            data-fl-shared={`memory:${memory.id}`}
            src={getAssetMediaUrl({ id: coverIds[0], size: AssetMediaSize.Preview })}
            alt=""
            loading="lazy"
            draggable="false"
            style={memoryMotionStyle(memoryPreviewMotion(coverIds[0], prefersReducedMotion()))}
          />
          <span class="fm-triptych-side">
            <img
              class="fm-cover"
              src={getAssetMediaUrl({ id: coverIds[1], size: AssetMediaSize.Thumbnail })}
              alt=""
              loading="lazy"
              draggable="false"
            />
            <img
              class="fm-cover"
              src={getAssetMediaUrl({ id: coverIds[2], size: AssetMediaSize.Thumbnail })}
              alt=""
              loading="lazy"
              draggable="false"
            />
          </span>
        </span>
      {:else}
        {@render coverImage(memory, true)}
      {/if}
      <span class="fm-shade" aria-hidden="true"></span>
      {#if autoMoviesEnabled && enriched?.isMadeForYou && size === 'hero'}
        <span class="fm-movie-chip">
          <Icon icon={mdiCreation} size="12" aria-hidden="true" />
          {$t(studioTemplateById(enriched.templateId).labelKey)}
        </span>
      {/if}
      <span class="fm-card-copy">
        <span class="fm-overline">
          {#if memory.sourceSpace}
            <!-- FL-829: a memory from a shared space says which one, in place of its kind -->
            <span class="fm-space-label">
              <Icon icon={mdiImageMultipleOutline} size="14" aria-hidden="true" />
              {$t('frameleaf_memories_in_space', { values: { name: memory.sourceSpace.name } })}
            </span>
          {:else}
            {#if landmark}
              <LandmarkBadge {landmark} size={20} />
            {:else}
              <Icon icon={occasion ? mdiFlowerTulipOutline : KIND_ICON[kind]} size="14" aria-hidden="true" />
            {/if}
            {badge(entry) ?? $t(occasion ? occasionOverlineKey(occasion) : memoryOverlineKey(kind))}
          {/if}
        </span>
        <strong>{headline.title}</strong>
        {#if headline.subtitle}
          <small>{headline.subtitle}</small>
        {/if}
        <small class="fm-card-count">
          {count}
          {#if enriched && enriched.places.length > 1 && !headline.subtitle?.includes(enriched.places[0])}
            <span aria-hidden="true">&nbsp;·&nbsp;</span>{enriched.places.slice(0, 2).join(' → ')}
          {/if}
          {#if memory.isSaved}
            <span aria-hidden="true">&nbsp;·&nbsp;</span><Icon icon={mdiHeart} size="12" aria-hidden="true" />
            {$t('favorite')}
          {/if}
        </small>
      </span>
      <span class="fm-card-play" aria-hidden="true"><Icon icon={mdiPlay} size="20" /></span>
    </a>
    <div class="fm-card-menu">
      <Menu label={$t('frameleaf_memories_more_actions', { values: { title: headline.title } })} align="end">
        {#snippet trigger()}<Icon icon={mdiDotsVertical} size="18" aria-hidden="true" />{/snippet}
        <MenuItem onSelect={() => play(memory)}>
          <Icon icon={mdiPlay} size="16" aria-hidden="true" />
          {$t('frameleaf_memories_play')}
        </MenuItem>
        <MenuItem disabled={memory.slimAssets.length === 0} onSelect={() => makeMovie(memory, headline.title)}>
          <Icon icon={mdiMovieOpenPlayOutline} size="16" aria-hidden="true" />
          {$t('frameleaf_movie_make')}
        </MenuItem>
        {#if featureFlagsManager.value.prints}
          <!-- FL-1068 (approved mock FL-857): a photo book from this memory. -->
          <MenuItem
            disabled={memory.slimAssets.length === 0}
            onSelect={() => void goto(Route.prints({ view: 'book', source: `memory:${memory.id}` }))}
          >
            <Icon icon={mdiBookOpenPageVariantOutline} size="16" aria-hidden="true" />
            {$t('frameleaf_prints_make_book')}
          </MenuItem>
        {/if}
        <MenuItem onSelect={() => void toggleFavorite(memory)}>
          <Icon icon={memory.isSaved ? mdiHeart : mdiHeartOutline} size="16" aria-hidden="true" />
          {memory.isSaved ? $t('frameleaf_memories_remove_from_favorites') : $t('favorite')}
        </MenuItem>
        {#if landmark}
          <MenuItem onSelect={() => void saveAsAlbum(memory)}>
            <Icon icon={mdiImageAlbum} size="16" aria-hidden="true" />
            {$t('frameleaf_memories_save_as_album')}
          </MenuItem>
        {/if}
        <hr class="fm-menu-separator" />
        {#each showLessOptions(memory, { t: $t, locale: $locale }) as option (option.rule.kind + option.rule.value)}
          <MenuItem onSelect={() => void showLess(option.rule)}>
            <Icon icon={mdiMinusCircleOutline} size="16" aria-hidden="true" />
            {option.label}
          </MenuItem>
        {/each}
        <MenuItem onSelect={() => void hide(memory)}>
          <Icon icon={mdiEyeOffOutline} size="16" aria-hidden="true" />
          {$t('frameleaf_memories_hide')}
        </MenuItem>
      </Menu>
    </div>
  </article>
{/snippet}

<div class="fm" bind:this={root}>
  <header class="fm-header">
    <div>
      <h1>{$t('memories')}</h1>
      <p>{$t('frameleaf_memories_subtitle_day', { values: { day: longToday } })}</p>
    </div>
    <div class="fm-popover-wrap" use:clickOutside={{ onOutclick: () => closeSettings(false) }}>
      <button
        bind:this={gear}
        type="button"
        class="fm-icon-button"
        class:active={settingsOpen}
        aria-label={$t('frameleaf_memories_settings')}
        title={$t('frameleaf_memories_settings')}
        aria-haspopup="dialog"
        aria-expanded={settingsOpen}
        aria-controls={settingsOpen ? 'fm-settings' : undefined}
        onclick={() => (settingsOpen = !settingsOpen)}
      >
        <Icon icon={mdiCogOutline} size="18" aria-hidden="true" />
      </button>
      {#if settingsOpen}
        <div
          id="fm-settings"
          class="fm-popover"
          role="dialog"
          tabindex="-1"
          aria-label={$t('frameleaf_memories_settings')}
          onkeydown={(event) => {
            if (event.key !== 'Escape') {
              return;
            }
            event.stopPropagation();
            closeSettings(true);
          }}
          {@attach focusFirst}
        >
          <strong>{$t('frameleaf_memories_settings')}</strong>
          <button
            type="button"
            role="switch"
            aria-checked={preferences.showUpcoming}
            class="fm-switch"
            class:on={preferences.showUpcoming}
            onclick={() => void applySetting({ showUpcoming: !preferences.showUpcoming })}
          >
            <span class="fm-switch-track" aria-hidden="true"></span>
            <span>
              {$t('frameleaf_memories_show_upcoming')}
              <small>{$t('frameleaf_memories_show_upcoming_description')}</small>
            </span>
          </button>
          <button
            type="button"
            role="switch"
            aria-checked={preferences.onlyFavorites}
            class="fm-switch"
            class:on={preferences.onlyFavorites}
            onclick={() => void applySetting({ onlyFavorites: !preferences.onlyFavorites })}
          >
            <span class="fm-switch-track" aria-hidden="true"></span>
            <span>
              {$t('only_favorites')}
              <small>{$t('frameleaf_memories_only_favorites_description')}</small>
            </span>
          </button>
          <button
            type="button"
            role="switch"
            aria-checked={autoMoviesEnabled}
            disabled={autoMoviesSaving}
            class="fm-switch"
            class:on={autoMoviesEnabled}
            onclick={() => void toggleAutoMovies()}
          >
            <span class="fm-switch-track" aria-hidden="true"></span>
            <span>
              {$t('frameleaf_memories_auto_movies')}
              <small>{$t('frameleaf_memories_auto_movies_description')}</small>
            </span>
          </button>
          {#if memoryManager.showLess.length > 0}
            <div class="fm-show-less">
              <small>{$t('frameleaf_memories_show_less_heading')}</small>
              <ul>
                {#each memoryManager.showLess as rule (rule.kind + rule.value)}
                  <li>
                    <span>{ruleLabel(rule)}</span>
                    <IconButton
                      label={$t('frameleaf_memories_show_less_remove', { values: { label: ruleLabel(rule) } })}
                      onclick={() => void showAgain(rule)}
                    >
                      <Icon icon={mdiRestore} size="16" />
                    </IconButton>
                  </li>
                {/each}
              </ul>
            </div>
          {/if}
          <p class="fm-popover-note">{$t('frameleaf_memories_spaces_note')}</p>
        </div>
      {/if}
    </div>
  </header>

  <Status message={status} />

  {#if nothing && !failed && !memoryManager.loading}
    <!-- FL-1412 (M13): with no memory to show at all the page is one message, in the pattern every
         empty page uses: being prepared the day after a first import (FL-1408), or a quiet day (FL-1394). -->
    <EmptyState
      icon={preparing ? mdiHistory : mdiCalendarTodayOutline}
      title={preparing ? $t('frameleaf_memories_preparing_title') : $t('frameleaf_memories_nothing_today')}
      message={preparing
        ? $t('frameleaf_memories_preparing_description')
        : preferences.onlyFavorites
          ? $t('frameleaf_memories_quiet_favorites')
          : $t('frameleaf_memories_quiet_description')}
    />
  {:else}
    {#if !nothing && memoryManager.memories.length > 0}
      <nav class="fm-filters" aria-label={$t('frameleaf_memories_filters_label')}>
        <div class="fm-filter-pills" role="group" aria-label={$t('frameleaf_memories_filters_label')}>
          {#each visibleFilterCategories as category (category.id)}
            <button
              type="button"
              aria-pressed={activeCategory === category.id}
              class="fm-filter-pill"
              class:is-active={activeCategory === category.id}
              onclick={() => (activeCategory = category.id)}
            >
              {#if category.id === 'made_for_you'}
                <Icon icon={mdiCreation} size="14" aria-hidden="true" />
              {/if}
              {$t(category.labelKey)}
            </button>
          {/each}
        </div>
        {#if activeYear !== null}
          <button type="button" class="fm-year-active" onclick={() => (activeYear = null)}>
            {activeYear}
            <Icon icon={mdiClose} size="14" aria-hidden="true" />
          </button>
        {/if}
      </nav>
    {/if}

    {#if isFiltered}
      <section class="fm-section" aria-label={$t('frameleaf_memories_filtered_heading')}>
        <div class="fm-section-heading">
          <h2>
            {activeYear !== null
              ? String(activeYear)
              : $t(MEMORY_FILTER_CATEGORIES.find((c) => c.id === activeCategory)?.labelKey ?? 'memories')}
          </h2>
          <small>{$t('frameleaf_memories_subtitle', { values: { count: filteredBentoEntries.length } })}</small>
          <button
            type="button"
            class="fm-link"
            onclick={() => {
              activeCategory = 'all';
              activeYear = null;
            }}
          >
            {$t('reset')}
          </button>
        </div>
        {#if filteredBentoEntries.length > 0}
          <div class="fm-bento-grid">
            {#each filteredBentoEntries as item (item.entry.memory.id)}
              {@render card(item.entry, 'regular', item.variant)}
            {/each}
          </div>
        {:else}
          <EmptyState
            compact
            icon={mdiHistory}
            title={$t('frameleaf_memories_filtered_empty_title')}
            message={$t('frameleaf_memories_filtered_empty_body')}
          />
        {/if}
      </section>
    {:else}
      <section class="fm-section fm-today" aria-label={$t('frameleaf_memories_today')}>
        <div class="fm-section-heading">
          <h2>{$t('frameleaf_memories_today')}</h2>
          {#if sections.today.length > 0}
            <small>{$t('frameleaf_memories_subtitle', { values: { count: sections.today.length } })}</small>
          {/if}
        </div>
        {#if sections.today.length > 0}
          <div class="fm-hero">
            {#each sections.today as entry, position (entry.memory.id)}
              {@render card(entry, position === 0 ? 'hero' : 'regular')}
            {/each}
          </div>
        {:else if failed && nothing}
          <InlineError
            title={$t('frameleaf_memories_failed_title')}
            message={$t('frameleaf_memories_failed_body')}
            onRetry={retry}
            {retrying}
          />
        {:else if memoryManager.loading && nothing}
          <!-- The shape of what is coming: the day's lead memory and two beside it. -->
          <div class="fm-hero frameleaf" style:background="transparent" aria-busy="true">
            <span class="sr-only">{$t('loading')}</span>
            <Skeleton variant="block" height="20rem" />
            <Skeleton variant="block" height="20rem" />
            <Skeleton variant="block" height="20rem" />
          </div>
        {:else}
          <!-- FL-1394 (B8): a day with nothing to show is one quiet row, not a banner over another day's photo. -->
          <p class="fm-quiet">
            <strong>{$t('frameleaf_memories_nothing_today')}</strong>
            <small>
              {#if nextUp}
                {$t('frameleaf_memories_next_arrives', {
                  values: { count: nextUp.inDays ?? 1, title: $memoryHeadline(nextUp.memory).title },
                })}
              {:else if preferences.onlyFavorites}
                {$t('frameleaf_memories_quiet_favorites')}
              {:else}
                {$t('frameleaf_memories_quiet_description')}
              {/if}
            </small>
          </p>
        {/if}
      </section>

      {#if autoMoviesEnabled && madeForYouItems.length > 0}
        <section class="fm-section fm-made-for-you" aria-label={$t('frameleaf_memories_made_for_you_heading')}>
          <div class="fm-section-heading">
            <h2>
              <span class="fm-section-spark" aria-hidden="true"><Icon icon={mdiCreation} size="16" /></span>
              {$t('frameleaf_memories_made_for_you_heading')}
            </h2>
            <small>{$t('frameleaf_memories_made_for_you_caption')}</small>
          </div>
          <div class="fm-mfy-row">
            {#each madeForYouItems as item (item.memory.id)}
              {@const headline = $memoryHeadline(item.memory)}
              {@const template = studioTemplateById(item.templateId)}
              <article class="fm-mfy-card">
                <a class="fm-mfy-link" href={cardHref(item.memory)}>
                  <img
                    class="fm-cover"
                    src={getAssetMediaUrl({ id: item.coverIds[0], size: AssetMediaSize.Preview })}
                    alt=""
                    loading="lazy"
                    draggable="false"
                  />
                  <span class="fm-shade" aria-hidden="true"></span>
                  <span class="fm-movie-chip" style:--chip-accent={template.accent}>
                    <Icon icon={mdiCreation} size="12" aria-hidden="true" />
                    {$t(template.labelKey)}
                  </span>
                  <span class="fm-mfy-copy">
                    <strong>{headline.title}</strong>
                    <small>
                      {$t('frameleaf_memories_item_count', { values: { count: item.memory.slimAssets.length } })}
                    </small>
                  </span>
                </a>
                <button
                  type="button"
                  class="fm-mfy-studio"
                  onclick={() => makeMovie(item.memory, headline.title, item.templateId)}
                >
                  <Icon icon={mdiMovieOpenPlayOutline} size="15" aria-hidden="true" />
                  {$t('frameleaf_movie_make')}
                </button>
              </article>
            {/each}
          </div>
        </section>
      {/if}

      {#if preferences.showUpcoming && sections.upcoming.length > 0}
        <section class="fm-section fm-upcoming" aria-label={$t('memories_upcoming')}>
          <div class="fm-section-heading">
            <h2>{$t('memories_upcoming')}</h2>
            <small>{$t('frameleaf_memories_next_14_days')}</small>
          </div>
          <div class="fm-row">
            {#each sections.upcoming as entry (entry.memory.id)}
              {@render card(entry, 'regular')}
            {/each}
          </div>
        </section>
      {/if}

      <!-- When nothing loaded, the retry above speaks for the page: no empty "Earlier" under it. Nor under
         the quiet Today row (FL-1412): a page never carries two empty messages. -->
      {#if !(failed && nothing) && (sections.earlier.length > 0 || sections.today.length > 0 || memoryManager.loading)}
        <section class="fm-section" aria-label={$t('frameleaf_memories_earlier')}>
          <div class="fm-section-heading">
            <h2>{$t('frameleaf_memories_earlier')}</h2>
            {#if sections.earlier.length > 0}
              <small>{$t('frameleaf_memories_earlier_caption')}</small>
            {/if}
          </div>
          {#if earlierBentoEntries.length > 0}
            <div class="fm-bento-grid">
              {#each earlierBentoEntries as item (item.entry.memory.id)}
                {@render card(item.entry, 'regular', item.variant)}
              {/each}
            </div>
          {:else if !memoryManager.loading && !failed}
            <EmptyState
              compact
              icon={mdiHistory}
              title={$t('frameleaf_memories_nothing_earlier')}
              message={preferences.onlyFavorites
                ? $t('frameleaf_memories_empty_favorites')
                : $t('frameleaf_memories_empty_description')}
            />
          {/if}
        </section>
      {/if}

      {#if yearChapters.length > 0}
        <section class="fm-section fm-years" aria-label={$t('frameleaf_memories_through_years_heading')}>
          <div class="fm-section-heading">
            <h2>{$t('frameleaf_memories_through_years_heading')}</h2>
            <small>{$t('frameleaf_memories_through_years_caption')}</small>
          </div>
          <div class="fm-years-row">
            {#each yearChapters as chapter (chapter.year)}
              <button type="button" class="fm-year-card" onclick={() => (activeYear = chapter.year)}>
                {#if chapter.coverId}
                  <img
                    src={getAssetMediaUrl({ id: chapter.coverId, size: AssetMediaSize.Thumbnail })}
                    alt=""
                    loading="lazy"
                    draggable="false"
                  />
                {/if}
                <span class="fm-shade" aria-hidden="true"></span>
                <span class="fm-year-copy">
                  <strong>{chapter.year}</strong>
                  <small>{$t('frameleaf_memories_subtitle', { values: { count: chapter.count } })}</small>
                </span>
              </button>
            {/each}
          </div>
        </section>
      {/if}
    {/if}
  {/if}

  {#if memoryManager.hidden.length > 0}
    <section class="fm-section fm-hidden" aria-label={$t('frameleaf_memories_hidden')}>
      <div class="fm-section-heading">
        <h2>{$t('frameleaf_memories_hidden')}</h2>
        <button type="button" class="fm-link" aria-expanded={showHidden} onclick={() => (showHidden = !showHidden)}>
          {showHidden
            ? $t('frameleaf_memories_hide_list')
            : $t('frameleaf_memories_show_hidden', { values: { count: memoryManager.hidden.length } })}
          <Icon icon={showHidden ? mdiChevronUp : mdiChevronDown} size="16" aria-hidden="true" />
        </button>
      </div>
      {#if showHidden}
        <ul class="fm-hidden-list">
          {#each memoryManager.hidden as memory (memory.id)}
            {@const headline = $memoryHeadline(memory)}
            <li>
              {@render coverImage(memory, false)}
              <span>
                <strong>{headline.title}</strong>
                <small>{headline.subtitle}</small>
              </span>
              <Button onclick={() => void restore(memory)}>
                <Icon icon={mdiRestore} size="16" aria-hidden="true" />
                {$t('restore')}
              </Button>
            </li>
          {/each}
        </ul>
      {/if}
    </section>
  {/if}
</div>

{#if movieSource}
  {#key makeMovieSourceKey(movieSource)}
    <MakeMovieSheet bind:open={movieOpen} source={movieSource} />
  {/key}
{/if}

<style>
  /* The same page frame as Explore, Places, Tags and Folders (discovery.css `.fl-discovery`). */
  .fm {
    display: flex;
    flex-direction: column;
    box-sizing: border-box;
    width: 100%;
    max-width: 1400px;
    margin: 0 auto;
    /* The one page gutter: the page area's 8px + --fl-page-inline = 24px desktop, 16px phone. */
    padding: var(--fl-space-8) var(--fl-page-inline) var(--fl-space-10);
    color: var(--fl-text);
    font-size: var(--fl-font-size);
  }
  @media (max-width: 640px) {
    .fm {
      padding-bottom: var(--fl-space-6);
    }
  }
  /* discovery.css:56-75 */
  .fm-header {
    display: flex;
    flex-wrap: wrap;
    align-items: flex-start;
    justify-content: space-between;
    gap: 1rem;
    margin-block-end: 1.5rem;
  }
  .fm-header h1 {
    margin: 0;
    font: var(--fl-type-display);
    letter-spacing: var(--fl-tracking-display);
  }
  .fm-header p {
    margin: 0.5rem 0 0;
    color: var(--fl-muted);
    font-size: 0.8125rem;
    line-height: 1.6;
  }
  /* The app's 44px control floor (discovery.css draws 34px). */
  .fm-icon-button {
    display: inline-grid;
    place-items: center;
    width: var(--fl-control-height);
    height: var(--fl-control-height);
    color: var(--fl-text);
    background: var(--fl-raised);
    border: 1px solid var(--fl-border);
    border-radius: var(--fl-radius-control);
  }
  .fm-icon-button.active {
    color: var(--fl-accent-text);
    background: var(--fl-accent);
    border-color: var(--fl-accent);
  }
  /* discovery.css:284-352 */
  .fm-popover-wrap {
    position: relative;
  }
  .fm-popover {
    position: absolute;
    inset-inline-end: 0;
    top: calc(100% + 0.5rem);
    z-index: 20;
    width: min(18.75rem, calc(100vw - 2rem));
    padding: 0.875rem 1rem 0.75rem;
    background: var(--fl-panel);
    border: 1px solid var(--fl-border);
    border-radius: var(--fl-radius-card);
    box-shadow: var(--fl-shadow-2);
  }
  .fm-popover > strong {
    display: block;
    margin-block-end: 0.5rem;
  }
  .fm-switch {
    display: flex;
    align-items: flex-start;
    gap: 0.75rem;
    width: 100%;
    min-height: 2.5rem;
    padding: 0.5rem 0;
    color: var(--fl-text);
    font-size: var(--fl-font-small);
    text-align: start;
    background: none;
    border: 0;
  }
  .fm-switch > span:last-child {
    display: flex;
    flex-direction: column;
    gap: 0.1875rem;
    min-width: 0;
  }
  .fm-switch small {
    color: var(--fl-muted);
    line-height: 1.4;
  }
  .fm-switch-track {
    position: relative;
    flex-shrink: 0;
    width: 2rem;
    height: 1.125rem;
    margin-block-start: 1px; /* fl-tokens-allow: hairline under the 2px step */
    background: var(--fl-border);
    border-radius: 0.75rem;
    transition: background var(--fl-motion) var(--fl-ease);
  }
  .fm-switch-track::after {
    content: '';
    position: absolute;
    top: 3px;
    inset-inline-start: 3px;
    width: 0.75rem;
    height: 0.75rem;
    background: var(--fl-text);
    border-radius: 50%;
    transition: transform var(--fl-motion) var(--fl-ease);
  }
  .fm-switch.on .fm-switch-track {
    background: var(--fl-accent);
  }
  .fm-switch.on .fm-switch-track::after {
    background: var(--fl-accent-text);
    transform: translateX(0.875rem);
  }
  :global([dir='rtl']) .fm-switch.on .fm-switch-track::after {
    transform: translateX(-0.875rem);
  }
  /* FL-829: memories.css .dv-popover-note */
  .fm-popover-note {
    margin: 0.5rem 0 0;
    padding-block-start: 0.75rem;
    border-block-start: 1px solid var(--fl-border);
    color: var(--fl-muted);
    font-size: var(--fl-font-small);
    line-height: 1.5;
  }
  .fm-show-less {
    margin-block-start: 0.5rem;
    padding-block-start: 0.5rem;
    border-block-start: 1px solid var(--fl-border);
  }
  .fm-show-less small {
    color: var(--fl-muted);
    font-size: var(--fl-font-small);
  }
  .fm-show-less ul {
    display: flex;
    flex-direction: column;
    margin: 0.25rem 0 0;
    padding: 0;
    list-style: none;
  }
  .fm-show-less li {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 0.5rem;
    font-size: var(--fl-font-small);
  }
  /* discovery.css:117-145 */
  .fm-section {
    min-width: 0;
    margin: 0 0 1.75rem;
  }
  .fm-section-heading {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 0.75rem;
    margin-block-end: 0.875rem;
  }
  .fm-section-heading h2 {
    margin: 0;
    font: var(--fl-type-headline);
    letter-spacing: var(--fl-tracking-headline);
  }
  .fm-section-heading > small {
    flex: 1;
    color: var(--fl-muted);
    font-size: var(--fl-font-small);
  }
  .fm-link {
    display: inline-flex;
    align-items: center;
    gap: 0.25rem;
    min-height: 1.875rem;
    padding: 0.3125rem 0 0.3125rem 0.5rem;
    color: var(--fl-muted);
    font-size: var(--fl-font-small);
    background: none;
    border: 0;
  }
  .fm-link:hover {
    color: var(--fl-text);
  }
  /* discovery.css:887-1003 */
  .fm-hero {
    display: grid;
    /* The lead column needs a real minimum: with 0, auto-fit fills the row with 12.5rem columns on a
       day with many memories and the hero (and every card wrapping under it) gets the leftover sliver. */
    grid-template-columns: minmax(min(100%, 20rem), 1.6fr) repeat(auto-fit, minmax(12.5rem, 1fr));
    gap: 0.875rem;
  }
  .fm-row {
    display: grid;
    grid-auto-columns: minmax(var(--fm-tile, 13.75rem), 1fr);
    grid-auto-flow: column;
    gap: 0.75rem;
    overflow-x: auto;
    padding-block-end: 0.375rem;
  }
  /* A row up to 2.5rem short of fitting N whole cards (N * 14.5rem - 0.75rem) narrows them to fit
     instead of scrolling by those few pixels. The last band reaches the page's widest row. */
  .fm-upcoming {
    container-type: inline-size;
  }
  @container (25.75rem <= width < 28.25rem) {
    .fm-row {
      --fm-tile: calc((100% - 0.75rem) / 2);
    }
  }
  @container (40.25rem <= width < 42.75rem) {
    .fm-row {
      --fm-tile: calc((100% - 1.5rem) / 3);
    }
  }
  @container (54.75rem <= width < 57.25rem) {
    .fm-row {
      --fm-tile: calc((100% - 2.25rem) / 4);
    }
  }
  @container (69.25rem <= width < 71.75rem) {
    .fm-row {
      --fm-tile: calc((100% - 3rem) / 5);
    }
  }
  @container (83.75rem <= width < 86.25rem) {
    .fm-row {
      --fm-tile: calc((100% - 3.75rem) / 6);
    }
  }
  .fm-bento-grid {
    display: grid;
    grid-template-columns: repeat(4, minmax(0, 1fr));
    grid-auto-rows: 15.5rem;
    grid-auto-flow: dense;
    gap: 0.875rem;
  }
  .fm-bento-grid > .fm-card {
    min-height: 0;
  }
  .fm-bento-grid > .fm-card.is-triptych {
    grid-column: span 2;
  }
  .fm-bento-grid > .fm-card.is-portrait {
    grid-row: span 2;
  }
  @media (max-width: 1120px) {
    .fm-bento-grid {
      grid-template-columns: repeat(3, minmax(0, 1fr));
    }
  }
  @media (max-width: 780px) {
    .fm-bento-grid {
      grid-template-columns: repeat(2, minmax(0, 1fr));
      grid-auto-rows: 13.75rem;
    }
  }
  @media (max-width: 520px) {
    .fm-bento-grid {
      grid-template-columns: 1fr;
      grid-auto-rows: 15rem;
    }
    .fm-bento-grid > .fm-card.is-triptych,
    .fm-bento-grid > .fm-card.is-portrait {
      grid-column: auto;
      grid-row: auto;
    }
  }
  .fm-triptych {
    position: absolute;
    inset: 0;
    display: grid;
    grid-template-columns: 1.5fr 1fr;
    gap: 2px; /* fl-tokens-allow: 2px triptych photo seam */
    background: var(--fl-viewer-canvas);
  }
  .fm-triptych-side {
    display: grid;
    grid-template-rows: 1fr 1fr;
    gap: 2px; /* fl-tokens-allow: 2px triptych photo seam */
    min-height: 0;
  }
  .fm-triptych img {
    width: 100%;
    height: 100%;
    object-fit: cover;
    display: block;
  }
  .fm-filters {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: 0.625rem;
    margin-block-end: 1.25rem;
  }
  .fm-filter-pills {
    display: flex;
    flex-wrap: wrap;
    gap: 0.375rem;
  }
  .fm-filter-pill {
    display: inline-flex;
    align-items: center;
    gap: 0.3125rem;
    min-height: 2rem;
    padding: 0 0.75rem;
    color: var(--fl-muted);
    font-size: var(--fl-font-small);
    font-weight: 500;
    background: var(--fl-raised);
    border: 1px solid var(--fl-border);
    border-radius: var(--fl-radius-pill);
    cursor: pointer;
    transition:
      background var(--fl-motion) var(--fl-ease),
      color var(--fl-motion) var(--fl-ease),
      border-color var(--fl-motion) var(--fl-ease);
  }
  .fm-filter-pill:hover {
    color: var(--fl-text);
  }
  .fm-filter-pill.is-active {
    color: var(--fl-accent-text);
    background: var(--fl-accent);
    border-color: var(--fl-accent);
  }
  .fm-year-active {
    display: inline-flex;
    align-items: center;
    gap: 0.25rem;
    min-height: 2rem;
    padding: 0 0.625rem;
    color: var(--fl-accent-text);
    font-size: var(--fl-font-small);
    font-weight: 600;
    background: var(--fl-accent);
    border: 0;
    border-radius: var(--fl-radius-pill);
    cursor: pointer;
  }
  .fm-section-spark {
    display: inline-flex;
    align-items: center;
    color: var(--fl-ai-ink);
    margin-inline-end: 0.25rem;
    vertical-align: -2px;
  }
  .fm-movie-chip {
    position: absolute;
    inset-block-start: 0.75rem;
    inset-inline-start: 0.75rem;
    z-index: 2;
    display: inline-flex;
    align-items: center;
    gap: 0.25rem;
    padding: 0.25rem 0.625rem;
    border-radius: var(--fl-radius-pill);
    background: color-mix(in srgb, var(--chip-accent, var(--fl-ai)) 86%, var(--fl-viewer-canvas));
    color: var(--fl-viewer-text);
    font-size: 0.6875rem;
    font-weight: 600;
    white-space: nowrap;
  }
  .fm-mfy-row {
    display: grid;
    grid-auto-columns: minmax(16rem, 19rem);
    grid-auto-flow: column;
    gap: 0.875rem;
    overflow-x: auto;
    padding-block-end: 0.375rem;
  }
  .fm-mfy-card {
    position: relative;
    height: 12.25rem;
    border-radius: var(--fl-radius-card);
    overflow: hidden;
    background: var(--fl-raised);
  }
  .fm-mfy-link {
    position: absolute;
    inset: 0;
    display: block;
    color: var(--fl-viewer-text);
    text-decoration: none;
  }
  .fm-mfy-link .fm-cover {
    position: absolute;
    inset: 0;
    width: 100%;
    height: 100%;
    object-fit: cover;
  }
  .fm-mfy-copy {
    position: absolute;
    inset-inline: 0.875rem;
    inset-block-end: 0.875rem;
    display: flex;
    flex-direction: column;
    gap: 0.125rem;
    padding-inline-end: 6.25rem;
  }
  .fm-mfy-copy strong {
    font-size: 0.9375rem;
    line-height: 1.25;
  }
  .fm-mfy-copy small {
    font-size: var(--fl-font-small);
    color: rgb(255 255 255 / 82%);
  }
  .fm-mfy-studio {
    position: absolute;
    inset-inline-end: 0.75rem;
    inset-block-end: 0.75rem;
    z-index: 2;
    display: inline-flex;
    align-items: center;
    gap: 0.25rem;
    min-height: 2rem;
    padding: 0 0.625rem;
    color: var(--fl-viewer-text);
    font-size: 0.75rem;
    font-weight: 600;
    background: rgb(0 0 0 / 58%);
    border: 1px solid rgb(255 255 255 / 22%);
    border-radius: var(--fl-radius-pill);
    cursor: pointer;
    backdrop-filter: blur(6px);
  }
  .fm-mfy-studio:hover {
    background: rgb(79 70 229 / 90%);
  }
  .fm-years-row {
    display: grid;
    grid-auto-columns: minmax(9.5rem, 11.5rem);
    grid-auto-flow: column;
    gap: 0.75rem;
    overflow-x: auto;
    padding-block-end: 0.375rem;
  }
  .fm-year-card {
    position: relative;
    height: 7.25rem;
    padding: 0;
    border: 0;
    border-radius: var(--fl-radius-card);
    overflow: hidden;
    background: var(--fl-raised);
    color: var(--fl-viewer-text);
    text-align: start;
    cursor: pointer;
  }
  .fm-year-card img {
    position: absolute;
    inset: 0;
    width: 100%;
    height: 100%;
    object-fit: cover;
  }
  .fm-year-copy {
    position: absolute;
    inset-inline: 0.75rem;
    inset-block-end: 0.625rem;
    display: flex;
    flex-direction: column;
    gap: 0.125rem;
  }
  .fm-year-copy strong {
    font-size: 1.25rem;
    font-weight: 700;
    letter-spacing: -0.02em;
  }
  .fm-year-copy small {
    font-size: var(--fl-font-micro);
    color: rgb(255 255 255 / 82%);
  }
  /* One column once the section (not the window: the library rail takes width) can't hold the
     lead column's 20rem plus one 12.5rem card and the gap. */
  .fm-today {
    container-type: inline-size;
  }
  @container (width < 33.375rem) {
    .fm-hero {
      grid-template-columns: minmax(0, 1fr);
    }
  }
  /* Overflow stays visible on the card (unlike .fm-card-main) so its menu is never clipped. */
  .fm-card {
    position: relative;
    min-height: 15rem;
    background: var(--fl-raised);
    border-radius: var(--fl-radius-card);
  }
  .fm-card.hero {
    min-height: 20rem;
  }
  .fm-card-main {
    position: absolute;
    inset: 0;
    display: block;
    overflow: hidden;
    color: var(--fl-viewer-text);
    background: var(--fl-raised);
    border-radius: var(--fl-radius-card);
  }
  .fm-card-main > :global(.fm-cover) {
    position: absolute;
    inset: 0;
    width: 100%;
    height: 100%;
    object-fit: cover;
  }
  /* memories.css:107-109: the engine sets --kb-* only when motion is allowed. */
  .fm-card-main:is(:hover, :focus-visible) > :global(.fm-cover[style*='--kb-from']),
  .fm-card-main:is(:hover, :focus-visible) :global(.fm-triptych > .fm-cover[style*='--kb-from']) {
    animation: fl-ken-burns var(--kb-duration, 9s) ease-in-out infinite alternate;
  }
  @media (prefers-reduced-motion: reduce) {
    .fm-card-main:is(:hover, :focus-visible) > :global(.fm-cover),
    .fm-card-main:is(:hover, :focus-visible) :global(.fm-triptych > .fm-cover) {
      animation: none;
      transform: none;
    }
  }
  :global(.fm-cover-empty) {
    display: grid;
    place-items: center;
    width: 100%;
    height: 100%;
    min-height: 3.875rem;
    color: var(--fl-muted);
    background: var(--fl-raised);
  }
  .fm-shade {
    position: absolute;
    inset: 0;
    pointer-events: none;
    background: linear-gradient(180deg, transparent 30%, rgb(0 0 0 / 74%));
  }
  .fm-card-copy {
    position: absolute;
    inset-inline: 1.125rem;
    inset-block-end: 1rem;
    display: flex;
    flex-direction: column;
    gap: 0.25rem;
  }
  .fm-card.hero .fm-card-copy {
    inset-inline: 1.5rem;
    inset-block-end: 1.375rem;
  }
  .fm-overline {
    display: inline-flex;
    align-items: center;
    gap: 0.375rem;
    margin-block-end: 0.25rem;
    color: var(--fl-viewer-text);
    font-size: var(--fl-font-micro);
    letter-spacing: 0.06em;
    text-transform: uppercase;
  }
  /* FL-829: memories.css .dv-space-label */
  .fm-space-label {
    display: inline-flex;
    align-items: center;
    gap: 0.375rem;
    min-height: 1.5rem;
    padding: 0 0.625rem;
    border-radius: var(--fl-radius-pill);
    background: var(--fl-scrim);
    backdrop-filter: var(--fl-scrim-blur);
    color: var(--fl-viewer-text);
    font-size: var(--fl-font-small);
    font-weight: 600;
    letter-spacing: 0;
    text-transform: none;
  }
  .fm-card-copy strong {
    font-size: 1.0625rem;
    letter-spacing: -0.015em;
    line-height: 1.25;
  }
  .fm-card.hero .fm-card-copy strong {
    font-size: 1.5rem;
  }
  .fm-card-copy small {
    color: var(--fl-viewer-text);
    font-size: var(--fl-font-small);
  }
  .fm-card-count {
    display: inline-flex;
    align-items: center;
    gap: 0.25rem;
  }
  .fm-card-play {
    position: absolute;
    inset-inline-end: 1rem;
    inset-block-end: 1rem;
    display: grid;
    place-items: center;
    width: 2.5rem;
    height: 2.5rem;
    background: rgb(255 255 255 / 16%);
    border-radius: 50%;
    opacity: 0;
    transform: translateY(4px);
    transition:
      opacity var(--fl-motion) var(--fl-ease),
      transform var(--fl-motion) var(--fl-ease);
  }
  @supports (backdrop-filter: blur(6px)) {
    .fm-card-play {
      backdrop-filter: blur(6px);
    }
  }
  .fm-card-main:is(:hover, :focus-visible) .fm-card-play {
    opacity: 1;
    transform: none;
  }
  .fm-card-menu {
    position: absolute;
    inset-inline-end: 0.5rem;
    inset-block-start: 0.5rem;
  }
  .fm-card-menu :global(button[aria-haspopup]) {
    min-width: var(--fl-control-height);
    min-height: var(--fl-control-height);
    color: var(--fl-viewer-text);
    background: rgb(0 0 0 / 55%);
    border-color: transparent;
  }
  .fm-card-menu :global(.fm-menu-separator) {
    margin: 0.25rem 0;
    border: 0;
    border-block-start: 1px solid var(--fl-border);
  }
  /* review-1110.css "B8": no photo and no overline, only the line and its border. */
  .fm-quiet {
    display: flex;
    flex-direction: column;
    gap: 0.25rem;
    margin: 0;
    padding: 0.875rem 1.125rem;
    color: var(--fl-text);
    background: var(--fl-panel);
    border-radius: var(--fl-radius-card);
    box-shadow: inset 0 0 0 1px var(--fl-border);
  }
  .fm-quiet strong {
    font-size: var(--fl-font-callout);
    font-weight: 600;
    line-height: 1.25;
  }
  .fm-quiet small {
    color: var(--fl-muted);
    font-size: var(--fl-font-small);
    line-height: 1.5;
  }

  /* discovery.css:173-190 */
  /* discovery.css:1037-1070 */
  .fm-hidden .fm-section-heading h2 {
    color: var(--fl-muted);
  }
  .fm-hidden-list {
    display: flex;
    flex-direction: column;
    gap: 0.375rem;
    margin: 0;
    padding: 0;
    list-style: none;
  }
  .fm-hidden-list li {
    display: flex;
    align-items: center;
    gap: 0.75rem;
    padding: 0.5rem;
    background: var(--fl-panel);
    border-radius: var(--fl-radius-card);
  }
  .fm-hidden-list li > :global(:is(.fm-cover, .fm-cover-empty)) {
    flex-shrink: 0;
    width: 3.5rem;
    height: 3.5rem;
    min-height: 0;
    object-fit: cover;
    border-radius: var(--fl-radius-control);
  }
  .fm-hidden-list li > span {
    display: flex;
    flex: 1;
    flex-direction: column;
    gap: 0.1875rem;
    min-width: 0;
  }
  .fm-hidden-list small {
    color: var(--fl-muted);
    font-size: var(--fl-font-small);
  }
  /* FL-707 P1: one top padding above every library-side page heading (28px, 16px on phones);
     the page area already adds 8px. */
  .fm {
    padding-top: calc(var(--fl-page-top) - var(--fl-space-2));
  }
  /* The discovery pages' phone title size (after .fm-header h1, so it wins). */
  @media (max-width: 700px) {
    .fm-header h1 {
      font-size: var(--fl-font-title);
    }
  }
</style>
