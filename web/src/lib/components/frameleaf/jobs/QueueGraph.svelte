<script lang="ts">
  import { cleanClass } from '$lib';
  import { queueManager } from '$lib/managers/queue-manager.svelte';
  import { mediaQueryManager } from '$lib/stores/media-query-manager.svelte';
  import type { QueueSnapshot } from '$lib/types';
  import type { QueueResponseDto } from '@frameleaf/sdk';
  import { LoadingSpinner, themeManager } from '@frameleaf/ui';
  import { DateTime } from 'luxon';
  import { untrack } from 'svelte';
  import uPlot, { type AlignedData, type Axis } from 'uplot';
  import 'uplot/dist/uPlot.min.css';

  interface Props {
    queue: QueueResponseDto;
    class?: string;
  }

  const { queue, class: className }: Props = $props();

  type SeriesPoint = number | null;
  type QueueSeries = [SeriesPoint[], SeriesPoint[], SeriesPoint[], SeriesPoint[]];

  const buildSeries = (snapshots: QueueSnapshot[], queueName: string): QueueSeries => {
    const timestamps: SeriesPoint[] = [];
    const failed: SeriesPoint[] = [];
    const active: SeriesPoint[] = [];
    const pending: SeriesPoint[] = [];

    for (const entry of snapshots) {
      timestamps.push(entry.timestamp);
      const stats = entry.snapshot?.find((item) => item.name === queueName)?.statistics;

      if (stats) {
        failed.push(stats.failed);
        active.push(stats.active);
        pending.push(stats.waiting + stats.paused);
      } else {
        failed.push(null);
        active.push(null);
        pending.push(null);
      }
    }

    // Extend the trailing horizon so the live plot scrolls smoothly ahead of the latest sample.
    timestamps.push(Date.now() + 5000);
    failed.push(failed.at(-1) ?? 0);
    active.push(active.at(-1) ?? 0);
    pending.push(pending.at(-1) ?? 0);

    return [timestamps, failed, active, pending];
  };

  const seriesData = $derived(buildSeries(queueManager.snapshots, queue.name));

  let hostEl = $state<HTMLDivElement | undefined>();
  let chart: uPlot | undefined;

  // Read Frameleaf CSS tokens off the mounted container and invalidate when the theme switches.
  const tokenCache = new Map<string, string>();

  const readColorToken = (cssVar: string): string => {
    const cached = tokenCache.get(cssVar);
    if (cached !== undefined) {
      return cached;
    }
    if (!hostEl) {
      return 'gray';
    }
    const computed = getComputedStyle(hostEl).getPropertyValue(cssVar).trim() || 'gray';
    tokenCache.set(cssVar, computed);
    return computed;
  };

  const createPlotOptions = (): uPlot.Options => {
    const baseAxis: Axis = {
      stroke: () => readColorToken('--fl-muted'),
      ticks: { show: false, stroke: () => readColorToken('--fl-border') },
      grid: { show: true, stroke: () => readColorToken('--fl-border') },
    };

    const baseLine: uPlot.Series = {
      spanGaps: false,
      points: { show: false },
      width: 2,
      pxAlign: 0,
    };

    return {
      width: 200,
      height: 200,
      ms: 1,
      pxAlign: 0,
      legend: { show: false },
      cursor: {
        show: false,
        lock: true,
        drag: { setScale: false },
      },
      scales: {
        y: { distr: 1 },
      },
      series: [
        {},
        { ...baseLine, stroke: () => readColorToken('--fl-danger') },
        { ...baseLine, stroke: () => readColorToken('--fl-accent') },
        { ...baseLine, stroke: () => readColorToken('--fl-blue') },
      ],
      axes: [
        {
          ...baseAxis,
          size: 40,
          ticks: { show: true },
          values: (_self, ticks) => ticks.map((ms) => (ms ? DateTime.fromMillis(ms).toFormat('hh:mm:ss') : '')),
        },
        {
          ...baseAxis,
          size: 60,
        },
      ],
    };
  };

  const renderFrame = () => {
    if (!chart || !hostEl || seriesData[0].length === 0) {
      return;
    }
    const now = Date.now();
    chart.setData(seriesData as AlignedData, false);
    chart.setScale('x', { min: now - hostEl.clientWidth * 100, max: now });
    chart.setSize({ width: hostEl.clientWidth, height: hostEl.clientHeight });
  };

  $effect(() => {
    void themeManager.value;
    tokenCache.clear();
    chart?.redraw(false);
    const timer = setTimeout(() => tokenCache.clear(), 0);
    return () => clearTimeout(timer);
  });

  $effect(() => {
    const container = hostEl;
    if (!container) {
      return;
    }
    const initialData = untrack(() => seriesData);
    const instance = new uPlot(createPlotOptions(), initialData as AlignedData, container);
    chart = instance;
    return () => {
      instance.destroy();
      if (chart === instance) {
        chart = undefined;
      }
    };
  });

  $effect(() => {
    if (mediaQueryManager.reducedMotion) {
      untrack(renderFrame);
      const timerId = setInterval(renderFrame, 1000);
      return () => clearInterval(timerId);
    }

    let rafId = requestAnimationFrame(function step() {
      renderFrame();
      rafId = requestAnimationFrame(step);
    });
    return () => cancelAnimationFrame(rafId);
  });
</script>

<div class={cleanClass('w-full', className)} bind:this={hostEl}>
  {#if seriesData[0].length === 0}
    <LoadingSpinner size="giant" />
  {/if}
</div>
