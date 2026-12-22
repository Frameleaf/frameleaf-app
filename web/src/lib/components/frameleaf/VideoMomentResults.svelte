<script lang="ts">
  import { placeNames } from '$lib/utils/place-names';
  /**
   * Moments inside videos for a search (FL-59, `REC-101`; FL-1393, UI review 11-10 B4).
   *
   * A strip above the search results with one tile per video that holds a matching moment: how
   * many moments match, the time of the first, and when and where the video was taken. Choosing a
   * tile opens the video at that first moment instead of at its start. The server groups the
   * matches (FL-1439): frames found by meaning against the frame index, and the words of captions
   * and typed transcripts, one entry per video counted from all of its matching moments. Nothing
   * is shown when no video matches.
   *
   * FL-2283: the strip follows the search's filter, as the grid does: none under a photos-only filter
   * ("Media type: Image"), and only the videos the filter keeps (a city, dates, people, albums …).
   */
  import { formatLuxon } from '$lib/frameleaf/date-format';
  import { formatMomentTime } from '$lib/frameleaf/enrichment';
  import { filterAllowsVideos, keepVideosInFilter } from '$lib/frameleaf/video-hit-scope';
  import { momentImageUrl } from '$lib/frameleaf/video-moment-image';
  import { videoSeek } from '$lib/frameleaf/video-seek.svelte';
  import { locale } from '$lib/stores/preferences.store';
  import { parseUtcDate } from '$lib/utils/date-time';
  import { navigate } from '$lib/utils/navigation';
  import {
    getAssetInfo,
    searchVideoMoments,
    type AssetResponseDto,
    type SearchFilter,
    type VideoMomentSearchVideoDto,
  } from '@frameleaf/sdk';
  import { Icon } from '@frameleaf/ui';
  import { mdiPlay } from '@mdi/js';
  import { DateTime } from 'luxon';
  import { untrack } from 'svelte';
  import { t } from 'svelte-i18n';

  type Props = {
    query: string;
    /** The search's structured filter, as the results request sends it; the videos shown must match it. */
    filter?: SearchFilter;
    /** The results already on the page: a video among them needs no lookup for its date and place. */
    assets?: AssetResponseDto[];
    /**
     * FL-1457 (N2): how many videos the strip shows, so a page with no photo results can point at them; undefined
     * while the moments for the current query are still on their way.
     */
    onFound?: (count: number | undefined) => void;
  };

  let { query, filter, assets = [], onFound }: Props = $props();

  let videos = $state<VideoMomentSearchVideoDto[]>([]);
  let searching = $state(false);
  /** The latest request: only its answer counts, even when an earlier one for the same words arrives later. */
  let latest = 0;
  /**
   * FL-1457: the search page waits for the moments before calling a search empty, so a stalled request gives up and
   * counts as no moments rather than holding the page blank.
   */
  const MOMENTS_TIMEOUT_MS = 10_000;

  const search = async (text: string, scope: SearchFilter | undefined, request: number) => {
    try {
      const signal = AbortSignal.timeout(MOMENTS_TIMEOUT_MS);
      // Up to 24 videos, each counted from all of its matching moments (FL-1439).
      const response = await searchVideoMoments({ videoMomentSearchDto: { query: text, limit: 24 } }, { signal });
      const kept = await keepVideosInFilter(scope, response.videos ?? [], signal);
      if (request === latest) {
        videos = kept;
      }
    } catch {
      // Moments are an addition to the results, never a reason for the search to fail.
      if (request === latest) {
        videos = [];
      }
    } finally {
      if (request === latest) {
        searching = false;
      }
    }
  };

  // Read through deriveds, so a page render that hands over the same words and filter asks nothing again
  const text = $derived(query.trim());
  // The filter arrives as a new object with every page render; only a change in what it says counts
  const filterKey = $derived(JSON.stringify(filter ?? null));

  const start = () => {
    const request = ++latest;
    // Another query's moments are not this one's: the strip, and the count it reports (FL-1457), start empty.
    videos = [];
    searching = !!text && filterAllowsVideos(filter);
    if (searching) {
      void search(text, filter, request);
    }
  };

  $effect(() => {
    void text;
    void filterKey;
    untrack(start);
  });

  $effect(() => {
    onFound?.(searching ? undefined : videos.length);
  });

  /** Videos that are not among the results on the page, looked up once for their date and place. */
  let lookedUp = $state<Record<string, AssetResponseDto>>({});
  const asked = new Set<string>();
  const lookUp = async (id: string) => {
    try {
      lookedUp[id] = await getAssetInfo({ id });
    } catch {
      // The tile still opens the video; it only goes without its date and place.
    }
  };
  const onPage = $derived(new Map(assets.map((asset) => [asset.id, asset])));
  $effect(() => {
    for (const { assetId } of videos) {
      if (!onPage.has(assetId) && !asked.has(assetId)) {
        asked.add(assetId);
        void lookUp(assetId);
      }
    }
  });

  /** "Jul 4 · Banff": the day (with its year when that is not this year) and the place. */
  const whereOf = (assetId: string) => {
    const asset = onPage.get(assetId) ?? lookedUp[assetId];
    if (!asset) {
      return '';
    }
    const taken = parseUtcDate(asset.localDateTime);
    const day = taken.isValid
      ? formatLuxon(
          taken,
          { month: 'short', day: 'numeric', ...(taken.year !== DateTime.now().year && { year: 'numeric' }) },
          $locale,
        )
      : '';
    return [day, placeNames(asset.exifInfo).city].filter(Boolean).join(' · ');
  };

  const open = async (assetId: string, firstMs: number) => {
    videoSeek.request(assetId, firstMs);
    await navigate({ targetRoute: 'current', assetId });
  };
</script>

{#if videos.length > 0}
  <section class="moments" aria-label={$t('frameleaf_moments_search_title')} data-testid="search-moments">
    <h2 class="heading">
      {$t('frameleaf_moments_search_title')}
      <small>{$t('frameleaf_moments_videos', { values: { count: videos.length } })}</small>
    </h2>
    <ul>
      {#each videos as video (video.assetId)}
        {@const where = whereOf(video.assetId)}
        {@const time = formatMomentTime(video.firstMs)}
        <li>
          <button
            type="button"
            onclick={() => void open(video.assetId, video.firstMs)}
            aria-label={$t('frameleaf_moments_video_label', {
              values: { count: video.momentCount, place: where ? 'yes' : 'no', where, time },
            })}
          >
            <span class="thumb">
              <img src={momentImageUrl(video.first)} alt="" loading="lazy" />
              <span class="time"><Icon icon={mdiPlay} size="12" aria-hidden />{time}</span>
            </span>
            <span class="text">
              <strong>{$t('frameleaf_moments_video_count', { values: { count: video.momentCount } })}</strong>
              {#if where}<span>{where}</span>{/if}
            </span>
          </button>
        </li>
      {/each}
    </ul>
  </section>
{/if}

<style>
  /* Prototype `review-1110.css` `.search-moments` and `.search-section`. */
  .moments {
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
    flex: 0 0 176px;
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
  img {
    display: block;
    width: 100%;
    height: 100%;
    object-fit: cover;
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
  .text span {
    overflow: hidden;
    color: var(--fl-muted);
    font-size: var(--fl-font-micro);
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  button:focus-visible {
    outline: none;
  }
  button:focus-visible .thumb {
    outline: var(--fl-focus-ring);
    outline-offset: var(--fl-focus-offset);
  }
</style>
