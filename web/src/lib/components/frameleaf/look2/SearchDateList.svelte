<script lang="ts">
  import { dateName, withCondition, type SearchWords } from '$lib/frameleaf/search-picks';
  import {
    captureDateControlValue,
    captureDateHasCustomCondition,
    updateCaptureDate,
  } from '$lib/frameleaf/search-filters';
  import { locale } from '$lib/stores/preferences.store';
  import type { SearchFilter, SearchHistogramBucketDto } from '@frameleaf/sdk';
  import { Icon } from '@frameleaf/ui';
  import { mdiChevronDown, mdiChevronUp } from '@mdi/js';
  import { t } from 'svelte-i18n';

  type Props = {
    /** Photos per month (`2026-08`), in any order. */
    months: SearchHistogramBucketDto[];
    /** Off while the counts would leave out the words searched for. */
    showCounts?: boolean;
    words: SearchWords;
    filter: SearchFilter;
    onFilter: (filter: SearchFilter) => void;
  };

  /** Years newest first, each opening to its months, with From and Through under them (prototype `DateList`). */
  let { months, showCounts = true, words, filter, onFilter }: Props = $props();

  /** FL-49: a link that already narrows the UTC `takenAt` keeps that condition instead of gaining a second one. */
  const field = $derived(filter.takenAt && !filter.localDateTime ? 'takenAt' : 'localDateTime');
  const value = $derived(filter[field] as Record<string, unknown> | undefined);
  let opened = $state<string>();
  const pickedYear = $derived(typeof value?.gte === 'string' ? value.gte.slice(0, 4) : undefined);

  const years = $derived.by(() => {
    const byYear = new Map<string, { count: number; months: { key: string; count: number }[] }>();
    for (const { date, count } of months) {
      const key = date.slice(0, 7);
      const year = byYear.get(key.slice(0, 4)) ?? { count: 0, months: [] };
      year.count += count;
      year.months.push({ key, count });
      byYear.set(key.slice(0, 4), year);
    }
    return [...byYear.entries()]
      .sort(([a], [b]) => b.localeCompare(a))
      .map(([year, item]) => ({ year, ...item, months: item.months.sort((a, b) => b.key.localeCompare(a.key)) }));
  });

  const range = (year: string, month?: string) => ({
    gte: new Date(Date.UTC(Number(year), month ? Number(month) - 1 : 0, 1)).toISOString(),
    lt: new Date(Date.UTC(Number(year) + (month ? 0 : 1), month ? Number(month) : 0, 1)).toISOString(),
  });
  const set = (condition: unknown) => onFilter(withCondition(filter, field, condition));
</script>

{#snippet line(condition: { gte: string; lt: string }, count: number, year?: string)}
  {@const on = value?.gte === condition.gte && value?.lt === condition.lt}
  {@const name = dateName(condition, { words, locale: $locale ?? undefined })}
  <div class="fl2-pick" class:is-with={on} class:is-in={!year}>
    <button type="button" aria-pressed={on} onclick={() => set(on ? null : condition)}>
      <span>{name}</span>
      {#if showCounts}<small>{count.toLocaleString($locale)}</small>{/if}
    </button>
    {#if year}
      {@const isOpen = (opened ?? pickedYear) === year}
      <button
        type="button"
        class="fl2-pick-out"
        aria-expanded={isOpen}
        aria-label={$t('frameleaf_search2_months_of', { values: { year } })}
        onclick={() => (opened = isOpen ? '' : year)}
      >
        <Icon icon={isOpen ? mdiChevronUp : mdiChevronDown} size="16" aria-hidden />
      </button>
    {/if}
  </div>
{/snippet}

{#each years as { year, count, months: inYear } (year)}
  {@render line(range(year), count, year)}
  {#if (opened ?? pickedYear) === year}
    {#each inYear as month (month.key)}
      {@render line(range(year, month.key.slice(5)), month.count)}
    {/each}
  {/if}
{/each}
{#if captureDateHasCustomCondition(value)}
  <p class="fl2-note">{$t('frameleaf_search_date_custom_condition')}</p>
{/if}
<div class="fl2-dates">
  {#each ['gte', 'lte'] as const as bound (bound)}
    <label>
      {$t(bound === 'gte' ? 'frameleaf_search_date_from' : 'frameleaf_search_date_through')}
      <input
        type="date"
        aria-label={$t(bound === 'gte' ? 'frameleaf_search_captured_from' : 'frameleaf_search_captured_through')}
        value={captureDateControlValue(value, bound)}
        onchange={(event) => set(updateCaptureDate(value, bound, event.currentTarget.value))}
      />
    </label>
  {/each}
</div>
