<script lang="ts">
  /**
   * Composable Visual Query Ribbon & Date Density Sparkline.
   *
   * Sits directly above the sticky library toolbar so common filters (Favorites, 4★+, Videos, Ask…)
   * and month-level date slicing are one click away without adding height between the sticky
   * toolbar and the first timeline row.
   */
  import type { DiscoveryQuery } from '$lib/components/discovery/query';
  import {
    buildSparklineBuckets,
    type SparklineBucket,
    type SparklineMonthInput,
  } from '$lib/frameleaf/visual-query-ribbon';
  import { AssetTypeEnum } from '@frameleaf/sdk';
  import { Icon } from '@frameleaf/ui';
  import { mdiCreation, mdiHeartOutline, mdiPlayCircleOutline, mdiStarOutline } from '@mdi/js';
  import { locale, t } from 'svelte-i18n';

  type Props = {
    query: DiscoveryQuery;
    months: readonly SparklineMonthInput[];
    onApply: (next: DiscoveryQuery) => void;
    onOpenSearch?: () => void;
  };

  let { query, months, onApply, onOpenSearch }: Props = $props();

  const buckets = $derived(buildSparklineBuckets(months, $locale ?? 'en'));
  const favoriteActive = $derived(query.filter.isFavorite?.eq === true);
  const topRatedActive = $derived((query.filter.rating?.gte ?? 0) >= 4);
  const videosActive = $derived(query.filter.type?.eq === AssetTypeEnum.Video);
  const activeBucket = $derived(
    buckets.find((bucket) => query.filter.takenAt?.gte === bucket.from && query.filter.takenAt?.lte === bucket.to) ??
      null,
  );
  const hasAny = $derived(
    favoriteActive || topRatedActive || videosActive || Boolean(activeBucket) || Boolean(query.text.trim()),
  );

  const updateFilter = (patch: Partial<DiscoveryQuery['filter']>) => {
    const nextFilter = { ...query.filter };
    for (const [key, value] of Object.entries(patch)) {
      if (value === undefined) {
        delete nextFilter[key as keyof DiscoveryQuery['filter']];
      } else {
        (nextFilter as Record<string, unknown>)[key] = value;
      }
    }
    onApply({ ...query, filter: nextFilter });
  };

  const toggleBucket = (bucket: SparklineBucket) => {
    if (activeBucket?.key === bucket.key) {
      updateFilter({ takenAt: undefined });
    } else {
      updateFilter({ takenAt: { gte: bucket.from, lte: bucket.to } });
    }
  };
</script>

<div
  class="fl-query-ribbon"
  aria-label={$t('frameleaf_query_ribbon_label')}
  data-testid="frameleaf-visual-query-ribbon"
>
  <div class="fl-query-chips">
    <span class="fl-query-label">{$t('frameleaf_query_ribbon_label')}</span>

    <button
      type="button"
      class="fl-qchip"
      class:is-active={favoriteActive}
      aria-pressed={favoriteActive}
      onclick={() => updateFilter({ isFavorite: favoriteActive ? undefined : { eq: true } })}
    >
      <Icon icon={mdiHeartOutline} size="14" aria-hidden />
      <span>{$t('frameleaf_query_ribbon_favorites')}</span>
    </button>

    <button
      type="button"
      class="fl-qchip"
      class:is-active={topRatedActive}
      aria-pressed={topRatedActive}
      onclick={() => updateFilter({ rating: topRatedActive ? undefined : { gte: 4 } })}
    >
      <Icon icon={mdiStarOutline} size="14" aria-hidden />
      <span>{$t('frameleaf_query_ribbon_top_rated')}</span>
    </button>

    <button
      type="button"
      class="fl-qchip"
      class:is-active={videosActive}
      aria-pressed={videosActive}
      onclick={() => updateFilter({ type: videosActive ? undefined : { eq: AssetTypeEnum.Video } })}
    >
      <Icon icon={mdiPlayCircleOutline} size="14" aria-hidden />
      <span>{$t('frameleaf_query_ribbon_videos')}</span>
    </button>

    {#if onOpenSearch}
      <button type="button" class="fl-qchip is-ai" onclick={onOpenSearch}>
        <Icon icon={mdiCreation} size="14" aria-hidden />
        <span>{$t('frameleaf_query_ribbon_ask')}</span>
      </button>
    {/if}

    {#if hasAny}
      <button type="button" class="fl-qreset" onclick={() => onApply({ ...query, text: '', filter: {} })}>
        {$t('frameleaf_query_ribbon_reset')}
      </button>
    {/if}
  </div>

  {#if buckets.length > 1}
    <div class="fl-spark-wrap">
      <span class="fl-spark-readout">
        {#if activeBucket}
          {activeBucket.label}
        {:else}
          {buckets[0].label}–{buckets.at(-1)?.label}
        {/if}
      </span>
      <div class="fl-spark-bars" role="group" aria-label={$t('frameleaf_query_ribbon_sparkline')}>
        {#each buckets as bucket (bucket.key)}
          {@const selected = activeBucket?.key === bucket.key}
          {@const dimmed = Boolean(activeBucket) && !selected}
          <button
            type="button"
            class="fl-spark-bar"
            class:is-selected={selected}
            class:is-dim={dimmed}
            style:height="{bucket.heightPercent}%"
            aria-label={$t('frameleaf_query_ribbon_sparkline_bar', {
              values: { label: bucket.label, count: bucket.count },
            })}
            aria-pressed={selected}
            title={`${bucket.label} · ${bucket.count}`}
            onclick={() => toggleBucket(bucket)}
          ></button>
        {/each}
      </div>
    </div>
  {/if}
</div>

<style>
  .fl-query-ribbon {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: var(--fl-space-2) var(--fl-space-3);
    padding: var(--fl-space-2) var(--fl-space-4);
    border-bottom: 1px solid var(--fl-border);
    background: var(--fl-panel);
  }
  .fl-query-chips {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: var(--fl-space-2);
    min-width: 0;
  }
  .fl-query-label {
    font-size: var(--fl-font-micro);
    font-weight: 600;
    letter-spacing: 0.04em;
    text-transform: uppercase;
    color: var(--fl-muted);
  }
  .fl-qchip {
    display: inline-flex;
    align-items: center;
    gap: var(--fl-space-1);
    height: var(--fl-chip-height);
    min-height: 0;
    padding: 0 var(--fl-space-3);
    border: 1px solid var(--fl-border);
    border-radius: var(--fl-radius-control);
    background: var(--fl-raised);
    color: var(--fl-text);
    font-size: var(--fl-font-small);
    font-weight: 500;
    line-height: 1;
    cursor: pointer;
    transition:
      background-color var(--fl-motion-fast) var(--fl-ease),
      border-color var(--fl-motion-fast) var(--fl-ease);
  }
  .fl-qchip:hover {
    border-color: var(--fl-border-strong);
  }
  .fl-qchip.is-active {
    background: var(--fl-accent-soft);
    border-color: var(--fl-accent);
    color: var(--fl-accent);
  }
  .fl-qchip.is-ai {
    background: var(--fl-ai-soft);
    border-color: color-mix(in srgb, var(--fl-ai) 50%, transparent);
    color: var(--fl-ai-ink);
  }
  .fl-qreset {
    border: none;
    background: transparent;
    color: var(--fl-accent);
    font-size: var(--fl-font-small);
    font-weight: 600;
    padding: var(--fl-space-1) var(--fl-space-2);
    border-radius: var(--fl-radius-sm);
    cursor: pointer;
  }
  .fl-qreset:hover {
    background: var(--fl-accent-soft);
  }
  .fl-spark-wrap {
    display: flex;
    align-items: center;
    gap: var(--fl-space-2);
    flex-shrink: 0;
  }
  .fl-spark-readout {
    font-size: var(--fl-font-micro);
    font-variant-numeric: tabular-nums;
    color: var(--fl-muted);
    white-space: nowrap;
  }
  .fl-spark-bars {
    display: inline-flex;
    align-items: flex-end;
    gap: var(--fl-space-half);
    height: 28px;
    padding: var(--fl-space-1) var(--fl-space-2);
    border: 1px solid var(--fl-border);
    border-radius: var(--fl-radius-control-compact);
    background: var(--fl-canvas);
  }
  .fl-spark-bar {
    width: 7px;
    min-width: 7px;
    min-height: 4px;
    padding: 0;
    border: none;
    border-radius: var(--fl-radius-xs) var(--fl-radius-xs) 0 0;
    background: var(--fl-muted);
    opacity: 0.55;
    cursor: pointer;
    transition:
      opacity var(--fl-motion-fast) var(--fl-ease),
      background-color var(--fl-motion-fast) var(--fl-ease);
  }
  .fl-spark-bar:hover {
    opacity: 0.9;
  }
  .fl-spark-bar.is-selected {
    background: var(--fl-accent);
    opacity: 1;
  }
  .fl-spark-bar.is-dim {
    opacity: 0.22;
  }
</style>
