<script lang="ts">
  /**
   * A strip of moments inside videos (FL-59, `REC-101`), for frame-to-moment search
   * (`VideoMomentsPanel`). Each hit is a time in one of the person's own videos, shown by its frame
   * when it has one. Choosing a hit is the caller's; the default opens the video at that moment
   * instead of at its start. A library search shows one tile per video instead (`SearchMoments`).
   */
  import { formatMomentTime } from '$lib/frameleaf/enrichment';
  import { momentImageUrl } from '$lib/frameleaf/video-moment-image';
  import { videoSeek } from '$lib/frameleaf/video-seek.svelte';
  import { videoUnderstanding } from '$lib/frameleaf/video-understanding.svelte';
  import { navigate } from '$lib/utils/navigation';
  import { VideoMomentMatch, type VideoMomentSearchHitDto } from '@frameleaf/sdk';
  import type { Snippet } from 'svelte';
  import { t } from 'svelte-i18n';

  type Props = {
    hits: VideoMomentSearchHitDto[];
    title: string;
    /** Rendered beside the title, for example a close button. */
    actions?: Snippet;
    /** Rendered in place of the strip while there are no hits: loading, empty or failed. */
    children?: Snippet;
    onopen?: (hit: VideoMomentSearchHitDto) => void | Promise<void>;
  };

  let { hits, title, actions, children, onopen }: Props = $props();

  const matchKey = (hit: VideoMomentSearchHitDto) =>
    hit.match === VideoMomentMatch.Visual
      ? 'frameleaf_moments_match_visual'
      : hit.match === VideoMomentMatch.Caption
        ? 'frameleaf_moments_match_caption'
        : 'frameleaf_moments_match_transcript';

  /** In the open video, the time its player shows. */
  const shownTime = (hit: VideoMomentSearchHitDto) =>
    formatMomentTime(videoUnderstanding.playedAt(hit.assetId, hit.timestampMs) ?? hit.timestampMs);

  const openVideo = async (hit: VideoMomentSearchHitDto) => {
    videoSeek.request(hit.assetId, hit.timestampMs);
    await navigate({ targetRoute: 'current', assetId: hit.assetId });
  };

  const open = (hit: VideoMomentSearchHitDto) => void (onopen ?? openVideo)(hit);
</script>

<section class="moments" aria-label={title}>
  <div class="heading">
    <h2>{title}</h2>
    {@render actions?.()}
  </div>
  {#if hits.length === 0}
    {@render children?.()}
  {:else}
    <ul>
      {#each hits as hit (`${hit.assetId}:${hit.timestampMs}`)}
        <li>
          <button
            type="button"
            onclick={() => open(hit)}
            aria-label={$t('frameleaf_moments_play_from', { values: { time: shownTime(hit) } })}
          >
            <img src={momentImageUrl(hit)} alt="" loading="lazy" />
            <span class="time">{shownTime(hit)}</span>
          </button>
          <p class="caption">{hit.caption ?? $t(matchKey(hit))}</p>
        </li>
      {/each}
    </ul>
  {/if}
</section>

<style>
  .moments {
    margin: 0 0 1rem;
  }
  .heading {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 0.5rem;
    margin: 0 0 0.5rem;
  }
  h2 {
    margin: 0;
    font-size: 0.875rem;
    font-weight: 600;
  }
  ul {
    display: flex;
    gap: 0.75rem;
    margin: 0;
    padding: 0 0 0.25rem;
    overflow-x: auto;
    list-style: none;
  }
  li {
    flex: 0 0 10rem;
    min-width: 0;
  }
  button {
    position: relative;
    display: block;
    width: 100%;
    aspect-ratio: 16 / 9;
    overflow: hidden;
    border-radius: 8px;
    background: rgb(0 0 0 / 20%);
  }
  button:focus-visible {
    outline: var(--fl-focus-ring);
    outline-offset: var(--fl-focus-offset);
  }
  img {
    width: 100%;
    height: 100%;
    object-fit: cover;
  }
  .time {
    position: absolute;
    left: 0.375rem;
    bottom: 0.375rem;
    padding: 0 0.3rem;
    font-size: 11px;
    color: var(--fl-viewer-text);
    background: rgb(0 0 0 / 60%);
    border-radius: 4px;
  }
  .caption {
    margin: 0.25rem 0 0;
    font-size: 12px;
    line-height: 1.4;
    overflow: hidden;
    display: -webkit-box;
    -webkit-line-clamp: 2;
    line-clamp: 2;
    -webkit-box-orient: vertical;
  }
</style>
