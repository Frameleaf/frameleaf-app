<script lang="ts">
  import {
    AssetVisibility,
    CalendarHeatmapType,
    getAlbumStatistics,
    getAssetStatistics,
    getMyCalendarHeatmap,
    getTrashSummary,
    type AlbumStatisticsResponseDto,
    type AssetStatsResponseDto,
    type CalendarHeatmapResponseDto,
  } from '@frameleaf/sdk';
  import { mdiAlertOutline, mdiImageMultipleOutline } from '@mdi/js';
  import { onMount } from 'svelte';
  import { t } from '$lib/frameleaf/american';
  import { goto } from '$app/navigation';
  import { getHeatmapRange } from '$lib';
  import CalendarHeatmap from '$lib/components/CalendarHeatmap.svelte';
  import Button from '$lib/components/frameleaf/Button.svelte';
  import InlineError from '$lib/components/frameleaf/InlineError.svelte';
  import Facts from '$lib/components/frameleaf/settings/kit/Facts.svelte';
  import Hero from '$lib/components/frameleaf/settings/kit/Hero.svelte';
  import KitPage from '$lib/components/frameleaf/settings/kit/KitPage.svelte';
  import Meter from '$lib/components/frameleaf/settings/kit/Meter.svelte';
  import Section from '$lib/components/frameleaf/settings/kit/Section.svelte';
  import Skeleton from '$lib/elements/Skeleton.svelte';
  import { formatCount } from '$lib/frameleaf/number-format';
  import { commandCenterUrl } from '$lib/frameleaf/settings-areas';
  import { authManager } from '$lib/managers/auth-manager.svelte';
  import { locale } from '$lib/stores/preferences.store';
  import { getByteUnitString } from '$lib/utils/byte-units';

  interface LibrarySummary {
    timeline: AssetStatsResponseDto;
    favorites: AssetStatsResponseDto;
    archive: AssetStatsResponseDto;
    trashCount: number;
    albums: AlbumStatisticsResponseDto;
  }

  let summary = $state<LibrarySummary | null>(null);
  let loadFailed = $state(false);
  let uploadHeatmap = $state<CalendarHeatmapResponseDto | null | undefined>(undefined);
  let captureHeatmap = $state<CalendarHeatmapResponseDto | null | undefined>(undefined);

  async function fetchStatistics() {
    loadFailed = false;
    try {
      const [timeline, favorites, archive, trashSummary, albums] = await Promise.all([
        getAssetStatistics({ visibility: AssetVisibility.Timeline }),
        getAssetStatistics({ isFavorite: true }),
        getAssetStatistics({ visibility: AssetVisibility.Archive }),
        getTrashSummary(),
        getAlbumStatistics(),
      ]);
      summary = {
        timeline,
        favorites,
        archive,
        trashCount: trashSummary.count + (trashSummary.bookmarks?.count ?? 0),
        albums,
      };
    } catch {
      loadFailed = true;
    }
  }

  onMount(() => {
    void fetchStatistics();

    const dateRange = getHeatmapRange();
    getMyCalendarHeatmap({ ...dateRange, $type: CalendarHeatmapType.Upload })
      .then((res) => {
        uploadHeatmap = res;
      })
      .catch(() => {
        uploadHeatmap = null;
      });
    getMyCalendarHeatmap({ ...dateRange, $type: CalendarHeatmapType.Taken })
      .then((res) => {
        captureHeatmap = res;
      })
      .catch(() => {
        captureHeatmap = null;
      });
  });

  const formatNum = (value: number) => formatCount(value, $locale);
  const formatBytes = (value: number) => getByteUnitString(value, $locale);

  const bytesUsed = $derived(authManager.user.quotaUsageInBytes ?? 0);
  const bytesLimit = $derived(authManager.user.quotaSizeInBytes ?? 0);
  const quotaRatio = $derived(bytesLimit > 0 ? bytesUsed / bytesLimit : undefined);
  const quotaWarning = $derived(quotaRatio !== undefined && quotaRatio >= 0.9);

  const headline = $derived(
    summary && summary.timeline.total > 0
      ? $t('frameleaf_prefs_numbers_have', {
          values: { photos: summary.timeline.images, videos: summary.timeline.videos },
        })
      : $t('frameleaf_prefs_numbers_empty'),
  );

  const storageSentence = $derived(
    bytesLimit > 0
      ? $t('frameleaf_prefs_numbers_use_limit', {
          values: { used: formatBytes(bytesUsed), limit: formatBytes(bytesLimit) },
        })
      : $t('frameleaf_prefs_numbers_use', { values: { used: formatBytes(bytesUsed) } }),
  );
</script>

<KitPage>
  {#if loadFailed}
    <InlineError message={$t('frameleaf_prefs_numbers_failed')} onRetry={fetchStatistics} />
  {:else if !summary}
    <div class="hero-loading" role="status" aria-busy="true">
      <span class="sr-only">{$t('loading')}</span>
      <Skeleton height={114} class="rounded-2xl" />
    </div>
  {:else}
    <Hero
      tone={quotaWarning ? 'warn' : 'good'}
      icon={quotaWarning ? mdiAlertOutline : mdiImageMultipleOutline}
      title={headline}
      body={quotaWarning ? `${storageSentence} ${$t('frameleaf_prefs_numbers_nearly_full')}` : storageSentence}
      label={$t('frameleaf_prefs_numbers_title')}
    >
      {#snippet actions()}
        {#if quotaWarning}
          <Button onclick={() => goto(commandCenterUrl('trash'))}>{$t('frameleaf_prefs_numbers_open_trash')}</Button>
        {/if}
      {/snippet}
    </Hero>

    {#if quotaRatio !== undefined}
      <Section title={$t('frameleaf_prefs_numbers_room')}>
        <div class="meter">
          <Meter
            label={$t('frameleaf_prefs_numbers_meter')}
            value={formatBytes(bytesUsed)}
            max={$t('frameleaf_prefs_numbers_of', { values: { limit: formatBytes(bytesLimit) } })}
            fraction={quotaRatio}
          />
        </div>
      </Section>
    {/if}

    <Section
      title={$t('frameleaf_prefs_numbers_inside')}
      description={$t('frameleaf_prefs_numbers_inside_description')}
    >
      <Facts
        rows={[
          { label: $t('favorites'), value: formatNum(summary.favorites.total) },
          { label: $t('frameleaf_prefs_numbers_archived'), value: formatNum(summary.archive.total) },
          { label: $t('frameleaf_prefs_numbers_trash'), value: formatNum(summary.trashCount) },
          {
            label: $t('albums'),
            value: formatNum(summary.albums.owned),
            detail: $t('frameleaf_prefs_numbers_albums_shared', { values: { count: summary.albums.shared } }),
          },
        ]}
      />
    </Section>
  {/if}

  <Section
    title={$t('frameleaf_prefs_numbers_added')}
    description={uploadHeatmap
      ? $t('frameleaf_prefs_numbers_added_total', { values: { count: uploadHeatmap.totalCount } })
      : undefined}
  >
    <div class="grid">
      {#if uploadHeatmap}
        <CalendarHeatmap
          data={uploadHeatmap}
          itemLabel={(entry) => $t('upload_day_count', { values: entry })}
          totalLabel={() => ''}
        />
      {:else if uploadHeatmap === undefined}
        <Skeleton height={80} class="rounded-lg" />
      {/if}
    </div>
  </Section>

  <Section
    title={$t('frameleaf_prefs_numbers_taken')}
    description={captureHeatmap
      ? $t('frameleaf_prefs_numbers_taken_total', { values: { count: captureHeatmap.totalCount } })
      : undefined}
  >
    <div class="grid">
      {#if captureHeatmap}
        <CalendarHeatmap
          data={captureHeatmap}
          itemLabel={(entry) => $t('asset_day_count', { values: entry })}
          totalLabel={() => ''}
        />
      {:else if captureHeatmap === undefined}
        <Skeleton height={80} class="rounded-lg" />
      {/if}
    </div>
  </Section>
</KitPage>

<style>
  .meter,
  .grid {
    padding-bottom: var(--fl-space-5);
  }
</style>
