<script lang="ts">
  import SearchPickRow from '$lib/components/frameleaf/look2/SearchPickRow.svelte';
  import { pick, picksOf, pickTogether } from '$lib/frameleaf/search-picks';
  import type { PickItem } from '$lib/frameleaf/search-words';
  import type { SearchFilter } from '@frameleaf/sdk';
  import { t } from 'svelte-i18n';

  type Props = {
    field: string;
    /** A heading, where a section holds more than one list. */
    name?: string;
    items: PickItem[];
    /** Two picked can mean both together, not only either one. */
    together?: boolean;
    /** Each picked one can be made a must or one of several. */
    mix?: boolean;
    /** Every item, because the list was already narrowed by the find box. */
    all?: boolean;
    filter: SearchFilter;
    onFilter: (filter: SearchFilter) => void;
  };

  /** People, places, tags and the like: the busiest few first, the rest one press away (prototype `PickList`). */
  let { field, name, items, together = false, mix = false, all = false, filter, onFilter }: Props = $props();

  const FEW = 6;
  let every = $state(false);
  let mixing = $state(false);

  const picks = $derived(picksOf(filter, field));
  const chosen = $derived([...picks.all, ...picks.any]);
  const picked = $derived(new Set([...chosen, ...picks.none]));
  const sorted = $derived(
    [...items].sort(
      (a, b) =>
        Number(picked.has(b.value)) - Number(picked.has(a.value)) ||
        (b.rank ?? 0) - (a.rank ?? 0) ||
        a.label.localeCompare(b.label),
    ),
  );
  const first = $derived(sorted.filter((item, index) => picked.has(item.value) || (index < FEW && item.rank !== 0)));
  const shown = $derived(all || every ? sorted : first);
  const mixed = $derived(picks.all.length > 0 && picks.any.length > 0);
  const joined = $derived(together && chosen.length > 1);
</script>

<div class="fl2-pick-list">
  {#if name}<h4>{name}</h4>{/if}
  {#if joined}
    <div class="fl2-choices is-wide" role="group" aria-label={$t('frameleaf_search2_match')}>
      {#each [true, false] as both (both)}
        <button
          type="button"
          aria-pressed={!mixed && both === picks.all.length > 0}
          onclick={() => onFilter(pickTogether(filter, field, both))}
        >
          {$t(both ? 'frameleaf_search2_all_together' : 'frameleaf_search2_any_of_them')}
        </button>
      {/each}
    </div>
  {/if}
  {#snippet row(item: PickItem)}
    {@const must = picks.all.includes(item.value)}
    {#snippet each()}
      <button
        type="button"
        class="fl2-pick-must"
        aria-label={$t(must ? 'frameleaf_search2_must_label' : 'frameleaf_search2_any_label', {
          values: { name: item.label },
        })}
        onclick={() => onFilter(pick(filter, field, item.value, must ? 'any' : 'all'))}
      >
        {$t(must ? 'frameleaf_search2_must' : 'frameleaf_search_any')}
      </button>
    {/snippet}
    <SearchPickRow
      {field}
      value={item.value}
      label={item.label}
      count={item.count}
      person={item.person}
      {filter}
      {onFilter}
      joined={joined && (mixing || mixed) ? each : undefined}
    />
  {/snippet}
  {#each shown as item (item.value)}{@render row(item)}{/each}
  {#if sorted.length === 0}<p class="fl2-note">{$t('frameleaf_search2_none_yet')}</p>{/if}
  {#if !all && sorted.length > first.length}
    <button type="button" class="fl2-link" onclick={() => (every = !every)}>
      {every
        ? $t('frameleaf_eagle_show_fewer')
        : $t('frameleaf_search2_show_all', { values: { count: sorted.length } })}
    </button>
  {/if}
  {#if mix && joined && !mixing && !mixed}
    <button type="button" class="fl2-link" onclick={() => (mixing = true)}>
      {$t('frameleaf_search2_choose_each')}
    </button>
  {/if}
</div>
