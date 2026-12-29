<script lang="ts">
  import PersonAvatar from '$lib/components/frameleaf/PersonAvatar.svelte';
  import { pick, picksOf } from '$lib/frameleaf/search-picks';
  import { locale } from '$lib/stores/preferences.store';
  import type { PersonResponseDto, SearchFilter } from '@frameleaf/sdk';
  import { Icon } from '@frameleaf/ui';
  import { mdiMinus } from '@mdi/js';
  import type { Snippet } from 'svelte';
  import { t } from 'svelte-i18n';

  type Props = {
    field: string;
    value: string;
    label: string;
    /** How many match now; undefined while that is not known. */
    count?: number;
    person?: PersonResponseDto;
    filter: SearchFilter;
    onFilter: (filter: SearchFilter) => void;
    /** Drawn in place of the count while this is picked. */
    joined?: Snippet;
  };

  /** One thing to look for, with how many there are, and a minus to leave it out (prototype `PickRow`). */
  let { field, value, label, count, person, filter, onFilter, joined }: Props = $props();

  const picks = $derived(picksOf(filter, field));
  const on = $derived(
    picks.none.includes(value) ? 'none' : picks.all.includes(value) || picks.any.includes(value) ? 'with' : null,
  );
  const set = (how: 'with' | 'none') => onFilter(pick(filter, field, value, on === how ? null : how));
</script>

<div class="fl2-pick" class:is-with={on === 'with'} class:is-none={on === 'none'}>
  <button type="button" aria-pressed={on === 'with'} onclick={() => set('with')}>
    {#if person}<PersonAvatar {person} size={28} />{/if}
    <span>{label}</span>
    {#if !joined && count !== undefined}<small>{count.toLocaleString($locale)}</small>{/if}
  </button>
  {#if on === 'with'}{@render joined?.()}{/if}
  <button
    type="button"
    class="fl2-pick-out"
    aria-label={$t('frameleaf_search2_leave_out', { values: { name: label } })}
    title={$t('frameleaf_search2_leave_out_short')}
    aria-pressed={on === 'none'}
    onclick={() => set('none')}
  >
    <Icon icon={mdiMinus} size="16" aria-hidden />
  </button>
</div>
