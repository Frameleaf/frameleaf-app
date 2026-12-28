<script lang="ts">
  /**
   * Highlights & Memories rail displayed directly beneath the Library toolbar on `/photos`
   * when expanded and not in Work layout or an active filter/search view.
   *
   * Expanded by default with a remembered 1-click collapse row, plus a View menu switch
   * (`preferences.libraryView.highlights`) to hide it completely. It has no box of its own: the
   * cards are the content, and the row runs off the page's end edge to show that it scrolls.
   */
  import { AssetMediaSize } from '@frameleaf/sdk';
  import { Icon } from '@frameleaf/ui';
  import {
    mdiChevronDown,
    mdiChevronLeft,
    mdiChevronRight,
    mdiChevronUp,
    mdiCreation,
    mdiHeart,
    mdiMovieOpenPlayOutline,
    mdiPlay,
  } from '@mdi/js';
  import { t } from 'svelte-i18n';
  import {
    pickLibraryHighlights,
    studioTemplateById,
    type EnrichedMemory,
    type StudioTemplateId,
  } from '$lib/frameleaf/memory-intelligence';
  import { memoryOverlineKey, memoryPreviewMotion, memoryMotionStyle } from '$lib/frameleaf/memory-engine';
  import { memoryOccasion, memoryStoryKind, occasionOverlineKey } from '$lib/frameleaf/memory-stories';
  import { look } from '$lib/frameleaf/look.svelte';
  import { prefersReducedMotion } from '$lib/frameleaf/motion';
  import { authManager } from '$lib/managers/auth-manager.svelte';
  import type { LoadedMemory } from '$lib/managers/memory-manager.svelte';
  import { Route } from '$lib/route';
  import { getAssetMediaUrl, memoryHeadline } from '$lib/utils';

  const STORAGE_KEY = 'frameleaf:library-highlights-collapsed';

  interface Props {
    memories: readonly LoadedMemory[];
    autoMovies?: boolean;
    onMakeMovie?: (memory: LoadedMemory, title: string, templateId: StudioTemplateId) => void;
  }

  let { memories, autoMovies, onMakeMovie }: Props = $props();

  const readCollapsed = (): boolean => {
    try {
      return typeof localStorage !== 'undefined' && localStorage.getItem(STORAGE_KEY) === 'true';
    } catch {
      return false;
    }
  };

  const writeCollapsed = (value: boolean): void => {
    try {
      if (typeof localStorage !== 'undefined') {
        localStorage.setItem(STORAGE_KEY, value ? 'true' : 'false');
      }
    } catch {
      // Storage may be blocked or full; keep the toggle working in memory.
    }
  };

  /** 2.0 draws the row alone: View hides it and the sidebar has Memories (FL-2482). */
  const Arrows = $derived(look.shell?.RowArrows);
  let folded = $state(readCollapsed());
  const collapsed = $derived(folded && !Arrows);
  let track = $state<HTMLElement>();

  const autoMoviesEnabled = $derived(
    autoMovies ??
      (authManager.authenticated
        ? ((authManager.preferences?.memories as { autoMovies?: boolean } | undefined)?.autoMovies ?? true)
        : true),
  );
  const highlights = $derived(pickLibraryHighlights(memories, 8));

  const toggleCollapsed = () => {
    folded = !folded;
    writeCollapsed(folded);
  };

  const scrollTrack = (direction: -1 | 1) => {
    if (!track) {
      return;
    }
    const distance = Math.max(260, Math.round(track.clientWidth * 0.72));
    track.scrollBy({ left: direction * distance, behavior: prefersReducedMotion() ? 'auto' : 'smooth' });
  };

  const memoryHref = (memory: LoadedMemory) => {
    const first = memory.slimAssets[0];
    return first ? Route.viewMemory({ id: memory.id, assetId: first.id }) : Route.memories();
  };

  const coverUrl = (id: string, size: AssetMediaSize = AssetMediaSize.Preview) => getAssetMediaUrl({ id, size });

  const overlineFor = (item: EnrichedMemory<LoadedMemory>) => {
    const occasion = memoryOccasion(item.memory);
    if (occasion) {
      return $t(occasionOverlineKey(occasion));
    }
    if (item.isHoliday) {
      return $t('frameleaf_memories_filter_holidays');
    }
    if (item.isTrip) {
      return $t('frameleaf_memories_filter_trips');
    }
    return $t(memoryOverlineKey(memoryStoryKind(item.memory)));
  };
</script>

{#if highlights.length > 0}
  <section
    class="fl-hl"
    class:is-collapsed={collapsed}
    aria-label={$t('frameleaf_library_highlights_title')}
    data-testid="library-highlights-rail"
  >
    {#if collapsed}
      <div class="fl-hl-pill">
        <button type="button" class="fl-hl-pill-toggle" aria-expanded="false" onclick={toggleCollapsed}>
          <span class="fl-hl-spark" aria-hidden="true"><Icon icon={mdiCreation} size="15" /></span>
          <strong>{$t('frameleaf_library_highlights_title')}</strong>
          <span class="fl-hl-pill-count">
            {$t('frameleaf_library_highlights_story_count', { values: { count: highlights.length } })}
          </span>
          <Icon icon={mdiChevronDown} size="16" aria-hidden="true" />
        </button>
        <a class="fl-hl-all" href={Route.memories()}>
          {$t('frameleaf_library_highlights_see_all')}
          <Icon icon={mdiChevronRight} size="15" aria-hidden="true" />
        </a>
      </div>
    {:else}
      {#if !Arrows}
        <div class="fl-hl-header">
          <div class="fl-hl-heading">
            <span class="fl-hl-spark" aria-hidden="true"><Icon icon={mdiCreation} size="16" /></span>
            <h2>{$t('frameleaf_library_highlights_title')}</h2>
            <span class="fl-hl-sub">
              {$t('frameleaf_library_highlights_story_count', { values: { count: highlights.length } })}
            </span>
          </div>
          <div class="fl-hl-actions">
            <button type="button" class="fl-hl-btn" aria-expanded="true" onclick={toggleCollapsed}>
              <Icon icon={mdiChevronUp} size="16" aria-hidden="true" />
              {$t('frameleaf_library_highlights_collapse')}
            </button>
            <a class="fl-hl-all" href={Route.memories()}>
              {$t('frameleaf_library_highlights_see_all')}
              <Icon icon={mdiChevronRight} size="15" aria-hidden="true" />
            </a>
          </div>
        </div>
      {/if}

      <div class="fl-hl-stage" class:fl2-arrow-row={!!Arrows}>
        {#if !Arrows}
          <button type="button" class="fl-hl-nav is-prev" aria-label={$t('previous')} onclick={() => scrollTrack(-1)}>
            <Icon icon={mdiChevronLeft} size="20" aria-hidden="true" />
          </button>
        {/if}

        <div class="fl-hl-rail" bind:this={track}>
          {#each highlights as item, index (item.memory.id)}
            {@const headline = $memoryHeadline(item.memory)}
            {@const isLead = index === 0 && item.coverIds.length >= 3}
            {@const template = studioTemplateById(item.templateId)}
            <article class="fl-hl-card" class:is-lead={isLead}>
              <a
                class="fl-hl-card-link"
                href={memoryHref(item.memory)}
                aria-label={$t('frameleaf_memories_play_label', {
                  values: {
                    title: headline.title,
                    subtitle: headline.subtitle,
                    count: $t('frameleaf_memories_item_count', { values: { count: item.memory.slimAssets.length } }),
                  },
                })}
              >
                {#if isLead}
                  <div class="fl-hl-triptych" aria-hidden="true">
                    <img
                      class="fl-hl-img is-main"
                      src={coverUrl(item.coverIds[0], AssetMediaSize.Preview)}
                      alt=""
                      loading="lazy"
                      draggable="false"
                      style={memoryMotionStyle(memoryPreviewMotion(item.coverIds[0], prefersReducedMotion()))}
                    />
                    <div class="fl-hl-triptych-side">
                      <img
                        class="fl-hl-img"
                        src={coverUrl(item.coverIds[1], AssetMediaSize.Thumbnail)}
                        alt=""
                        loading="lazy"
                        draggable="false"
                      />
                      <img
                        class="fl-hl-img"
                        src={coverUrl(item.coverIds[2], AssetMediaSize.Thumbnail)}
                        alt=""
                        loading="lazy"
                        draggable="false"
                      />
                    </div>
                  </div>
                {:else}
                  <img
                    class="fl-hl-img is-single"
                    src={coverUrl(item.coverIds[0], AssetMediaSize.Preview)}
                    alt=""
                    loading="lazy"
                    draggable="false"
                    style={memoryMotionStyle(memoryPreviewMotion(item.coverIds[0], prefersReducedMotion()))}
                  />
                {/if}
                <span class="fl-hl-shade" aria-hidden="true"></span>

                {#if autoMoviesEnabled && item.isMadeForYou}
                  <span class="fl-hl-badge">
                    <Icon icon={mdiCreation} size="12" aria-hidden="true" />
                    {$t(isLead ? 'frameleaf_memories_filter_made_for_you' : 'frameleaf_library_highlights_movie_badge')}
                  </span>
                {/if}

                <span class="fl-hl-copy">
                  <span class="fl-hl-overline">{overlineFor(item)}</span>
                  <strong>{headline.title}</strong>
                  <small>
                    {#if item.places.length > 1}
                      {item.places.slice(0, 2).join(' · ')}
                    {:else if headline.subtitle}
                      {headline.subtitle}
                    {:else}
                      {$t('frameleaf_memories_item_count', { values: { count: item.memory.slimAssets.length } })}
                    {/if}
                    {#if item.favoriteCount > 0}
                      <span aria-hidden="true">&nbsp;·&nbsp;</span><Icon icon={mdiHeart} size="11" aria-hidden="true" />
                      {item.favoriteCount}
                    {/if}
                  </small>
                </span>
                <span class="fl-hl-play" aria-hidden="true"><Icon icon={mdiPlay} size="18" /></span>
              </a>

              {#if autoMoviesEnabled && item.isMadeForYou && onMakeMovie}
                <button
                  type="button"
                  class="fl-hl-studio"
                  title={$t('frameleaf_movie_make')}
                  aria-label={$t('frameleaf_library_highlights_make_movie_for', {
                    values: { title: headline.title, template: $t(template.labelKey) },
                  })}
                  onclick={(event) => {
                    event.preventDefault();
                    event.stopPropagation();
                    onMakeMovie(item.memory, headline.title, item.templateId);
                  }}
                >
                  <Icon icon={mdiMovieOpenPlayOutline} size="15" aria-hidden="true" />
                </button>
              {/if}
            </article>
          {/each}
        </div>

        {#if Arrows}
          <Arrows row={track} />
        {:else}
          <button type="button" class="fl-hl-nav is-next" aria-label={$t('next')} onclick={() => scrollTrack(1)}>
            <Icon icon={mdiChevronRight} size="20" aria-hidden="true" />
          </button>
        {/if}
      </div>
    {/if}
  </section>
{/if}

<style>
  .fl-hl {
    margin: 0.5rem 0 0.875rem;
    padding-inline: var(--fl-page-inline, 1rem) 0;
    /* Through the timeline's end gutter, so the cut-off card is cut by the page edge. */
    margin-inline-end: calc(-1 * var(--fl-library-gutter-end, 0px));
  }

  .fl-hl-pill {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 0.75rem;
    padding-inline-end: var(--fl-page-inline, 1rem);
  }

  .fl-hl-pill-toggle {
    display: inline-flex;
    align-items: center;
    gap: 0.5rem;
    min-height: 2rem;
    padding: 0;
    color: var(--fl-text);
    font-size: var(--fl-font-small);
    background: none;
    border: 0;
    cursor: pointer;
  }

  .fl-hl-pill-count {
    color: var(--fl-muted);
    font-weight: 400;
  }

  .fl-hl-header {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 0.75rem;
    margin-block-end: 0.625rem;
    padding-inline-end: var(--fl-page-inline, 1rem);
  }

  .fl-hl-heading {
    display: flex;
    align-items: center;
    gap: 0.5rem;
    min-width: 0;
  }

  /* The reserved indigo sparkle on its own, without a filled tile. */
  .fl-hl-spark {
    display: inline-grid;
    place-items: center;
    color: var(--fl-ai-ink);
    flex-shrink: 0;
  }

  .fl-hl-heading h2 {
    margin: 0;
    font-size: 0.9375rem;
    font-weight: 600;
    letter-spacing: -0.01em;
    color: var(--fl-text);
  }

  .fl-hl-sub {
    color: var(--fl-muted);
    font-size: var(--fl-font-small);
    white-space: nowrap;
  }

  .fl-hl-actions {
    display: flex;
    align-items: center;
    gap: 0.5rem;
    flex-shrink: 0;
  }

  .fl-hl-btn {
    display: inline-flex;
    align-items: center;
    gap: 0.25rem;
    min-height: 1.875rem;
    padding: 0 0.375rem;
    color: var(--fl-muted);
    font-size: var(--fl-font-small);
    background: none;
    border: 0;
    border-radius: var(--fl-radius-control);
    cursor: pointer;
  }

  .fl-hl-btn:hover {
    color: var(--fl-text);
    background: var(--fl-raised);
  }

  .fl-hl-all {
    display: inline-flex;
    align-items: center;
    gap: 0.125rem;
    color: var(--fl-muted);
    font-size: var(--fl-font-small);
    font-weight: 500;
    text-decoration: none;
    white-space: nowrap;
  }

  .fl-hl-all:hover {
    color: var(--fl-text);
  }

  .fl-hl-stage {
    position: relative;
  }

  .fl-hl-rail {
    display: flex;
    gap: 0.75rem;
    overflow-x: auto;
    scroll-snap-type: x proximity;
    scrollbar-width: none;
    padding-block-end: 0.25rem;
  }

  .fl-hl-rail::-webkit-scrollbar {
    display: none;
  }

  .fl-hl-card {
    position: relative;
    flex: 0 0 10.5rem;
    height: 13.25rem;
    scroll-snap-align: start;
    border-radius: var(--fl-radius-card);
    background: var(--fl-raised);
  }

  .fl-hl-card.is-lead {
    flex: 0 0 min(24rem, 78vw);
  }

  .fl-hl-card-link {
    position: absolute;
    inset: 0;
    display: block;
    overflow: hidden;
    border-radius: var(--fl-radius-card);
    color: var(--fl-viewer-text);
    text-decoration: none;
  }

  .fl-hl-triptych {
    position: absolute;
    inset: 0;
    display: grid;
    grid-template-columns: 1.45fr 1fr;
    gap: 2px; /* fl-tokens-allow: 2px triptych photo seam */
    background: var(--fl-viewer-canvas);
  }

  .fl-hl-triptych-side {
    display: grid;
    grid-template-rows: 1fr 1fr;
    gap: 2px; /* fl-tokens-allow: 2px triptych photo seam */
    min-height: 0;
  }

  .fl-hl-img {
    width: 100%;
    height: 100%;
    object-fit: cover;
    display: block;
    transition: transform 0.45s var(--fl-ease, ease-out);
  }

  .fl-hl-img.is-single {
    position: absolute;
    inset: 0;
  }

  .fl-hl-card-link:is(:hover, :focus-visible) .fl-hl-img {
    transform: scale(1.04);
  }

  @media (prefers-reduced-motion: reduce) {
    .fl-hl-card-link:is(:hover, :focus-visible) .fl-hl-img {
      transform: none;
    }
  }

  .fl-hl-shade {
    position: absolute;
    inset: 0;
    pointer-events: none;
    background: linear-gradient(180deg, rgb(0 0 0 / 12%) 0%, transparent 40%, rgb(0 0 0 / 80%) 100%);
  }

  .fl-hl-badge {
    position: absolute;
    inset-block-start: 0.5rem;
    inset-inline-start: 0.5rem;
    display: inline-flex;
    align-items: center;
    gap: 0.25rem;
    padding: 0.1875rem 0.5rem;
    border-radius: var(--fl-radius-pill);
    background: color-mix(in srgb, var(--fl-ai) 88%, transparent);
    color: var(--fl-ai-text);
    font-size: 0.6875rem;
    font-weight: 600;
    white-space: nowrap;
    backdrop-filter: blur(6px);
  }

  .fl-hl-copy {
    position: absolute;
    inset-inline: 0.75rem;
    inset-block-end: 0.75rem;
    display: flex;
    flex-direction: column;
    gap: 0.125rem;
    min-width: 0;
  }

  .fl-hl-card.is-lead .fl-hl-copy {
    inset-inline: 1rem;
    inset-block-end: 0.875rem;
  }

  .fl-hl-overline {
    font-size: 0.625rem;
    font-weight: 600;
    letter-spacing: 0.06em;
    text-transform: uppercase;
    color: rgb(255 255 255 / 82%);
  }

  .fl-hl-copy strong {
    font-size: 0.875rem;
    font-weight: 600;
    line-height: 1.2;
    overflow: hidden;
    text-overflow: ellipsis;
    display: -webkit-box;
    -webkit-line-clamp: 2;
    line-clamp: 2;
    -webkit-box-orient: vertical;
  }

  .fl-hl-card.is-lead .fl-hl-copy strong {
    font-size: 1.0625rem;
  }

  .fl-hl-copy small {
    display: inline-flex;
    align-items: center;
    gap: 0.1875rem;
    font-size: 0.75rem;
    color: rgb(255 255 255 / 82%);
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }

  .fl-hl-play {
    position: absolute;
    inset-inline-end: 0.625rem;
    inset-block-end: 0.625rem;
    display: grid;
    place-items: center;
    width: 2rem;
    height: 2rem;
    border-radius: 50%;
    background: rgb(255 255 255 / 20%);
    opacity: 0;
    transition: opacity var(--fl-motion, 180ms) var(--fl-ease, ease-out);
  }

  .fl-hl-card-link:is(:hover, :focus-visible) .fl-hl-play {
    opacity: 1;
  }

  .fl-hl-studio {
    position: absolute;
    inset-block-start: 0.5rem;
    inset-inline-end: 0.5rem;
    display: inline-grid;
    place-items: center;
    width: 1.875rem;
    height: 1.875rem;
    color: var(--fl-viewer-text);
    background: rgb(0 0 0 / 54%);
    border: 1px solid rgb(255 255 255 / 18%);
    border-radius: 50%;
    cursor: pointer;
    opacity: 0.9;
    transition:
      opacity var(--fl-motion, 180ms) var(--fl-ease, ease-out),
      background var(--fl-motion, 180ms) var(--fl-ease, ease-out);
  }

  .fl-hl-studio:hover {
    opacity: 1;
    background: rgb(79 70 229 / 90%);
  }

  .fl-hl-nav {
    position: absolute;
    top: 50%;
    transform: translateY(-50%);
    z-index: 2;
    display: grid;
    place-items: center;
    width: 2rem;
    height: 2rem;
    color: var(--fl-text);
    background: var(--fl-panel);
    border: 1px solid var(--fl-border);
    border-radius: 50%;
    box-shadow: var(--fl-shadow-1, 0 2px 8px rgb(0 0 0 / 24%));
    opacity: 0;
    transition: opacity var(--fl-motion, 180ms) var(--fl-ease, ease-out);
    cursor: pointer;
  }

  .fl-hl-nav.is-prev {
    inset-inline-start: 0.375rem;
  }

  .fl-hl-nav.is-next {
    inset-inline-end: 0.375rem;
  }

  .fl-hl-stage:hover .fl-hl-nav,
  .fl-hl-nav:focus-visible {
    opacity: 1;
  }

  @media (max-width: 700px) {
    .fl-hl-nav {
      display: none;
    }

    .fl-hl-card {
      flex-basis: 9.25rem;
      height: 11.75rem;
    }

    .fl-hl-card.is-lead {
      flex-basis: min(19.5rem, 82vw);
    }
  }
</style>
