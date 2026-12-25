<script lang="ts">
  /**
   * FL-1054 (prototype `SearchVideoHits`): a row under "Moments in your videos", tiles the same size.
   * A person (a person filter, or words that are someone's name): "<Name> in your videos", one tile
   * per video opening where they first appear with them chosen (owner decision 11). Other words: "Scenes
   * in your videos", one tile per chapter whose title or caption matches (decision 12). Not shown when
   * nothing is found inside videos.
   *
   * FL-2283: the row follows the search's filter. A filter that only matches photos shows no row, and the
   * videos found are only those the filter keeps (a city, dates, albums, tags …), as in the grid below.
   */
  import Button from '$lib/components/frameleaf/Button.svelte';
  import PersonAvatar from '$lib/components/frameleaf/PersonAvatar.svelte';
  import VideoFrame from '$lib/components/frameleaf/video-understanding/VideoFrame.svelte';
  import { formatMomentTime } from '$lib/frameleaf/enrichment';
  import { resolveEntityName } from '$lib/frameleaf/filter-entity-names';
  import { videoTitle, videoWhere } from '$lib/frameleaf/video-hit-details';
  import { openVideoAt } from '$lib/frameleaf/video-understanding.svelte';
  import { filterAllowsVideos, keepVideosInFilter } from '$lib/frameleaf/video-hit-scope';
  import { locale } from '$lib/stores/preferences.store';
  import {
    getPersonVideoAppearances,
    searchPerson,
    searchVideoScenes,
    type PersonVideoDto,
    type SearchFilter,
    type VideoSceneHitDto,
  } from '@frameleaf/sdk';
  import { Icon } from '@frameleaf/ui';
  import { mdiAlertCircleOutline, mdiPlay, mdiProgressClock } from '@mdi/js';
  import { untrack } from 'svelte';
  import { t } from 'svelte-i18n';

  type Props = {
    /** The words searched for. */
    query?: string;
    /** A search narrowed to one person. */
    personId?: string | null;
    /** The search's structured filter, as the results request sends it; the videos shown must match it. */
    filter?: SearchFilter;
  };

  let { query = '', personId = null, filter }: Props = $props();

  /** Tiles the row shows at most. */
  const SHOWN = 24;
  /** The most the server returns at once, asked for when the filter dropped some of the first ones. */
  const WIDE_SIZE = 100;
  /** Wide pages of a person's videos looked through for ones the filter keeps. */
  const MAX_PAGES = 10;

  type Found =
    | { kind: 'person'; person: { id: string; name: string; updatedAt?: string }; videos: PersonVideoDto[] }
    | { kind: 'scenes'; scenes: VideoSceneHitDto[] };

  let found = $state<Found | null>(null);
  /** What is on the way: a person's videos, or scenes. */
  let loading = $state<{ kind: 'person'; name: string } | { kind: 'scenes' } | null>(null);
  let failed = $state(false);
  let remaining = $state(0);
  let latest = 0;

  const run = async (text: string, filterId: string | null, scope: SearchFilter | undefined, request: number) => {
    const current = () => request === latest;
    try {
      let person: { id: string; name: string; updatedAt?: string } | null = null;
      if (filterId) {
        // the search chips' lookup, so a hidden person's name stays hidden here too
        const name = await resolveEntityName('person', filterId);
        person = { id: filterId, name: name ?? $t('no_name') };
      } else {
        const wanted = text.toLocaleLowerCase();
        const matches = await searchPerson({ name: text, withHidden: false });
        person = matches.find((candidate) => candidate.name.trim().toLocaleLowerCase() === wanted) ?? null;
      }
      if (!current()) {
        return;
      }
      if (person) {
        loading = { kind: 'person', name: person.name };
        let result = await getPersonVideoAppearances({ id: person.id, page: 1, size: SHOWN });
        let videos = await keepVideosInFilter(scope, result.items);
        if (videos.length < result.items.length && result.hasNextPage && current()) {
          // the filter dropped some and there are more: look again from the start, in wide pages
          videos = [];
          for (let page = 1; page <= MAX_PAGES && videos.length < SHOWN && current(); page++) {
            result = await getPersonVideoAppearances({ id: person.id, page, size: WIDE_SIZE });
            const kept = await keepVideosInFilter(scope, result.items);
            // a video found meanwhile moves the rest along, so a page can repeat one of the last
            const seen = new Set(videos.map(({ assetId }) => assetId));
            videos.push(...kept.filter(({ assetId }) => !seen.has(assetId)));
            if (!result.hasNextPage) {
              break;
            }
          }
        }
        if (current()) {
          found = { kind: 'person', person, videos: videos.slice(0, SHOWN) };
          remaining = result.remaining;
        }
      } else {
        loading = { kind: 'scenes' };
        let result = await searchVideoScenes({ query: text, limit: SHOWN });
        let scenes = await keepVideosInFilter(scope, result.items);
        if (scenes.length < result.items.length && result.items.length === SHOWN && current()) {
          // the filter dropped some and there may be more
          result = await searchVideoScenes({ query: text, limit: WIDE_SIZE });
          scenes = await keepVideosInFilter(scope, result.items);
        }
        if (current()) {
          found = { kind: 'scenes', scenes: scenes.slice(0, SHOWN) };
          remaining = result.remaining;
        }
      }
    } catch {
      // results inside videos are an addition; the photo results below still stand
      if (current()) {
        failed = true;
      }
    } finally {
      if (current()) {
        loading = null;
      }
    }
  };

  const start = () => {
    const text = query.trim();
    const request = ++latest;
    found = null;
    failed = false;
    remaining = 0;
    loading = null;
    if ((text || personId) && filterAllowsVideos(filter)) {
      void run(text, personId, filter, request);
    }
  };

  // The filter arrives as a new object with every page render; only a change in what it says asks again
  const filterKey = $derived(JSON.stringify(filter ?? null));

  $effect(() => {
    void query;
    void personId;
    void filterKey;
    untrack(start);
  });

  const hits = $derived(
    found?.kind === 'person' ? found.videos.length : found?.kind === 'scenes' ? found.scenes.length : 0,
  );

  const heading = $derived(
    found?.kind === 'person' || loading?.kind === 'person'
      ? $t('frameleaf_video_search_person_title', {
          values: {
            name: found?.kind === 'person' ? found.person.name : loading?.kind === 'person' ? loading.name : '',
          },
        })
      : $t('frameleaf_video_search_scenes_title'),
  );
  const show = $derived(failed || !!loading || hits > 0);

  /** "Lake morning · Aug 16 · Lake Louise": the video and where it was taken. */
  const whereOf = (video: PersonVideoDto | VideoSceneHitDto) =>
    [videoTitle(video), videoWhere(video, $locale)].filter(Boolean).join(' · ');
</script>

{#if show}
  <section class="hits" aria-label={heading} data-testid="search-video-hits">
    <h2 class="heading">
      {heading}
      {#if !failed && hits > 0}
        <small>
          {found?.kind === 'person'
            ? $t('frameleaf_video_videos_count', { values: { count: hits } })
            : $t('frameleaf_video_scenes_count', { values: { count: hits } })}
        </small>
      {/if}
    </h2>
    {#if failed}
      <p class="note is-error" role="alert">
        <Icon icon={mdiAlertCircleOutline} size="18" aria-hidden />
        <span>{$t('frameleaf_video_search_failed')}</span>
        <Button onclick={start}>{$t('frameleaf_video_try_again')}</Button>
      </p>
    {:else if loading}
      <ul aria-busy="true" aria-label={$t('frameleaf_video_search_looking')}>
        {#each [0, 1, 2] as index (index)}
          <li class="is-loading">
            <span class="thumb"></span>
            <span class="skeleton"></span>
            <span class="skeleton short"></span>
          </li>
        {/each}
      </ul>
    {:else if found?.kind === 'person'}
      {@const person = found.person}
      <ul>
        {#each found.videos as video (video.assetId)}
          {@const first = video.appearances[0]?.startMs ?? 0}
          {@const time = formatMomentTime(first)}
          <li>
            <button
              type="button"
              onclick={() => void openVideoAt(video.assetId, first, person.id)}
              aria-label={$t('frameleaf_video_opens_at_label', {
                values: { name: videoTitle(video), time },
              })}
            >
              <span class="thumb">
                <VideoFrame assetId={video.assetId} ms={first + 1000} />
                <span class="time"><Icon icon={mdiPlay} size="12" aria-hidden />{time}</span>
                <span class="face"><PersonAvatar person={{ updatedAt: '', ...person }} size={28} /></span>
              </span>
              <span class="text">
                <strong>
                  {$t('frameleaf_video_person_appears_times', {
                    values: { name: person.name, count: video.appearances.length },
                  })}
                </strong>
                <span class="where">{whereOf(video)}</span>
                <span class="opens">{$t('frameleaf_video_opens_at', { values: { time } })}</span>
              </span>
            </button>
          </li>
        {/each}
      </ul>
    {:else if found?.kind === 'scenes'}
      <ul>
        {#each found.scenes as scene (scene.chapterId)}
          {@const time = formatMomentTime(scene.startMs)}
          <li>
            <button
              type="button"
              onclick={() => void openVideoAt(scene.assetId, scene.startMs)}
              aria-label={$t('frameleaf_video_opens_at_label', { values: { name: scene.title, time } })}
            >
              <span class="thumb">
                <VideoFrame assetId={scene.assetId} ms={scene.startMs + 1000} />
                <span class="time"><Icon icon={mdiPlay} size="12" aria-hidden />{time}</span>
              </span>
              <span class="text">
                <strong>{scene.title}</strong>
                {#if scene.caption}<span class="caption">{scene.caption}</span>{/if}
                <span class="where">{whereOf(scene)}</span>
                <span class="opens">{$t('frameleaf_video_opens_at', { values: { time } })}</span>
              </span>
            </button>
          </li>
        {/each}
      </ul>
    {/if}
    {#if !failed && remaining > 0 && hits > 0}
      <p class="note" role="status">
        <Icon icon={mdiProgressClock} size="18" aria-hidden />
        <span>{$t('frameleaf_video_search_still_reading', { values: { count: remaining } })}</span>
      </p>
    {/if}
  </section>
{/if}

<style>
  /* The tiles of `VideoMomentResults`, so the two rows line up. */
  .hits {
    margin: 0;
  }
  .heading {
    display: flex;
    align-items: baseline;
    gap: var(--fl-space-2);
    margin: 0;
    padding: var(--fl-space-5) 0 var(--fl-space-1);
    color: var(--fl-text);
    font-size: 17px;
    font-weight: 600;
  }
  .heading small {
    color: var(--fl-muted);
    font-size: var(--fl-font-small);
    font-weight: 400;
  }
  ul {
    display: flex;
    gap: var(--fl-space-3);
    margin: 0;
    padding: var(--fl-space-2) 0 var(--fl-space-3);
    overflow-x: auto;
    list-style: none;
  }
  li {
    display: grid;
    flex: 0 0 176px;
    align-content: start;
    gap: var(--fl-space-2);
    min-width: 0;
  }
  button {
    display: grid;
    gap: var(--fl-space-2);
    width: 100%;
    padding: 0;
    border: 0;
    background: none;
    color: inherit;
    font: inherit;
    text-align: start;
    cursor: pointer;
  }
  .thumb {
    position: relative;
    display: block;
    aspect-ratio: 16 / 10;
    overflow: hidden;
    border-radius: var(--fl-radius-control);
    background: var(--fl-panel);
  }
  .time {
    position: absolute;
    inset-inline-start: var(--fl-space-2);
    bottom: var(--fl-space-2);
    display: inline-flex;
    align-items: center;
    gap: var(--fl-space-1);
    padding: var(--fl-space-half) var(--fl-space-2);
    border-radius: var(--fl-radius-xs);
    background: rgb(0 0 0 / 62%);
    color: var(--fl-viewer-text);
    font-size: var(--fl-font-micro);
    font-variant-numeric: tabular-nums;
  }
  .face {
    position: absolute;
    top: var(--fl-space-2);
    left: var(--fl-space-2);
    display: grid;
    padding: 2px; /* fl-tokens-allow: a thin edge round the face */
    border-radius: var(--fl-radius-sm);
    background: rgb(0 0 0 / 50%); /* fl-tokens-allow: sits over a photo, in either theme */
  }
  .text {
    display: grid;
    gap: var(--fl-space-half);
    padding-inline: var(--fl-space-half);
    color: var(--fl-text);
    font-size: var(--fl-font-small);
  }
  .text strong {
    font-weight: 600;
  }
  .caption {
    display: -webkit-box;
    overflow: hidden;
    color: var(--fl-muted);
    font-size: var(--fl-font-micro);
    line-height: 1.4;
    -webkit-box-orient: vertical;
    -webkit-line-clamp: 3;
    line-clamp: 3;
  }
  .where {
    overflow: hidden;
    color: var(--fl-muted);
    font-size: var(--fl-font-micro);
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .opens {
    color: var(--fl-accent);
    font-size: var(--fl-font-micro);
    font-weight: 500;
  }
  button:focus-visible {
    outline: none;
  }
  button:focus-visible .thumb {
    outline: var(--fl-focus-ring);
    outline-offset: var(--fl-focus-offset);
  }
  .skeleton {
    display: block;
    width: 70%;
    height: 12px;
    border-radius: var(--fl-radius-xs);
    background: var(--fl-raised);
  }
  .skeleton.short {
    width: 40%;
  }
  .is-loading .thumb {
    animation: pulse 1.4s ease-in-out infinite;
  }
  @keyframes pulse {
    50% {
      opacity: 0.5;
    }
  }
  .note {
    display: flex;
    align-items: flex-start;
    gap: var(--fl-space-3);
    margin: var(--fl-space-1) 0 var(--fl-space-3);
    padding: var(--fl-space-3) var(--fl-space-4);
    border-radius: var(--fl-radius-card);
    background: var(--fl-raised);
    color: var(--fl-muted);
    line-height: 1.5;
  }
  .note > span {
    flex: 1;
  }
  .note.is-error {
    align-items: center;
  }
  .note > :global(svg) {
    flex: none;
  }
  @media (prefers-reduced-motion: reduce) {
    .is-loading .thumb {
      animation: none;
    }
  }
</style>
