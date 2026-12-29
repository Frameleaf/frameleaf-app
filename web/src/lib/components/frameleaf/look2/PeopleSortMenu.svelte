<script lang="ts">
  import Menu from '$lib/components/frameleaf/Menu.svelte';
  import MenuItem from '$lib/components/frameleaf/MenuItem.svelte';
  import { menuName } from '$lib/frameleaf/menu-name';
  import type { PeopleGridSort } from '$lib/frameleaf/people';
  import { Icon } from '@frameleaf/ui';
  import { mdiSortVariant } from '@mdi/js';
  import { t } from 'svelte-i18n';

  /** What People and Pets and Manage People are sorted by; on a phone the table has no headings to press. */
  let { sort, onSort }: { sort: PeopleGridSort; onSort: (sort: PeopleGridSort) => void } = $props();

  const SORTS = [
    ['count', 'frameleaf_people_sort_count'],
    ['name', 'name'],
    ['recent', 'frameleaf_people_sort_recent'],
  ] as const;
</script>

<Menu label={$t('frameleaf_people_sort')} align="end">
  {#snippet trigger()}
    <Icon icon={mdiSortVariant} size="18" aria-hidden={true} />
    <span class="fl2-pp-word">{$menuName(SORTS.find(([id]) => id === sort)![1])}</span>
  {/snippet}
  {#each SORTS as [id, label] (id)}
    <MenuItem checked={sort === id} onSelect={() => onSort(id)}>{$menuName(label)}</MenuItem>
  {/each}
</Menu>
