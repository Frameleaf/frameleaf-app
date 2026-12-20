<script lang="ts">
  import type { CalendarHeatmapResponseDto } from '@frameleaf/sdk';
  import { DateTime } from 'luxon';
  import { t } from 'svelte-i18n';
  import { formatLuxon } from '$lib/frameleaf/date-format';
  import { locale } from '$lib/stores/preferences.store';

  type HeatmapProps = {
    data: CalendarHeatmapResponseDto;
    itemLabel: (item: { date: string; count: number }) => string;
    totalLabel: (count: number) => string;
  };

  let { data, itemLabel, totalLabel }: HeatmapProps = $props();

  const LEGEND_SWATCHES = [
    'bg-gray-200 dark:bg-gray-700',
    'bg-primary/30',
    'bg-primary/50',
    'bg-primary/70',
    'bg-primary',
  ] as const;

  const firstDay = $derived(DateTime.fromISO(data.from, { zone: 'utc' }));
  const leadingOffset = $derived(firstDay.diff(firstDay.startOf('week', { useLocaleWeeks: true })).as('days'));
  const weekColumns = $derived(Math.max(1, Math.ceil((leadingOffset + data.series.length) / 7)));

  const monthMarkers = $derived.by(() => {
    const anchors: Array<{ column: number; label: string }> = [];
    for (let index = 0; index < data.series.length; index++) {
      const parsed = DateTime.fromISO(data.series[index].date, { zone: 'utc' });
      if (index === 0 || parsed.day === 1) {
        anchors.push({
          column: Math.floor((leadingOffset + index) / 7),
          label: formatLuxon(parsed, { month: 'short' }, $locale),
        });
      }
    }

    const visible = anchors.filter((entry, index) => {
      const following = anchors[index + 1];
      return index > 0 || !following || following.column - entry.column >= 3;
    });

    return visible.map((entry, index) => {
      const following = visible.at(index + 1);
      return {
        column: entry.column,
        label: entry.label,
        end: following ? following.column + 1 : -1,
        last: index === visible.length - 1,
      };
    });
  });

  const peakCount = $derived.by(() => {
    let highest = 0;
    for (const point of data.series) {
      if (point.count > highest) {
        highest = point.count;
      }
    }
    return highest;
  });

  const quartileBounds = $derived([
    Math.ceil(peakCount * 0.25),
    Math.ceil(peakCount * 0.5),
    Math.ceil(peakCount * 0.75),
  ]);

  const resolveCellTone = (count: number): string => {
    if (count === 0 || peakCount === 0) {
      return LEGEND_SWATCHES[0];
    }
    if (count <= quartileBounds[0]) {
      return LEGEND_SWATCHES[1];
    }
    if (count <= quartileBounds[1]) {
      return LEGEND_SWATCHES[2];
    }
    if (count <= quartileBounds[2]) {
      return LEGEND_SWATCHES[3];
    }
    return LEGEND_SWATCHES[4];
  };
</script>

<div class="heatmap mt-4 w-full" style:--weeks={weekColumns}>
  <div class="heat">
    {#each data.series as entry, index (entry.date)}
      {@const formattedDate = formatLuxon(
        DateTime.fromISO(entry.date, { zone: 'utc' }),
        { month: 'short', day: 'numeric' },
        $locale,
      )}
      {@const accessibleText = itemLabel({ date: formattedDate, count: entry.count })}
      <div
        class="cell {resolveCellTone(entry.count)}"
        role="img"
        style:grid-row-start={index === 0 ? leadingOffset + 1 : undefined}
        title={accessibleText}
        aria-label={accessibleText}
      ></div>
    {/each}
  </div>

  <div class="months" aria-hidden="true">
    {#each monthMarkers as marker (marker.column)}
      <span class:last={marker.last} style:grid-column-start={marker.column + 1} style:grid-column-end={marker.end}>
        {marker.label}
      </span>
    {/each}
  </div>

  <div class="mt-2 flex flex-wrap items-center gap-2 text-xs text-gray-500 dark:text-gray-400">
    <span>{$t('less')}</span>
    {#each LEGEND_SWATCHES as swatch (swatch)}
      <span class="size-3 rounded-sm {swatch}"></span>
    {/each}
    <span>{$t('more')}</span>
    <span class="ms-4">{totalLabel(data.totalCount)}</span>
  </div>
</div>

<style>
  .heatmap {
    container-type: inline-size;
    min-width: 0;
  }

  .heat,
  .months {
    display: grid;
    grid-template-columns: repeat(var(--weeks), minmax(0, 1fr));
    column-gap: min(var(--fl-space-1), 0.5cqi);
    max-inline-size: 980px;
  }

  .heat {
    grid-template-rows: repeat(7, auto);
    grid-auto-flow: column;
    row-gap: min(var(--fl-space-1), 0.5cqi);
  }

  .cell {
    aspect-ratio: 1;
    border-radius: 25%;
  }

  .months {
    margin-top: var(--fl-space-2);
    color: var(--fl-muted);
    font-size: 11px;
    line-height: 1.2;
  }

  .months span {
    grid-row: 1;
    white-space: nowrap;
  }

  .months span.last {
    justify-self: end;
  }
</style>
