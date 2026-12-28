<script lang="ts">
  import Button from '$lib/components/frameleaf/Button.svelte';
  import Dialog from '$lib/components/frameleaf/Dialog.svelte';
  import { isUnnamedPerson } from '$lib/frameleaf/people';
  import { categoryColour, personCategories } from '$lib/frameleaf/person-categories.svelte';
  import type { PeopleListItemDto } from '@frameleaf/sdk';
  import { onDestroy } from 'svelte';
  import { SvelteMap } from 'svelte/reactivity';
  import { t } from 'svelte-i18n';

  /**
   * The categories of one person or several (FL-2486). A category only some of them are in stays as it is for each,
   * unless its box is pressed. Mount it anew for each selection.
   */
  interface Props {
    people: PeopleListItemDto[];
    open?: boolean;
    onEdit: () => void;
    /** Saves each person's whole list; true when all of them were saved. */
    onSave: (categoriesOf: (person: PeopleListItemDto) => string[]) => Promise<boolean>;
  }
  let { people, open = $bindable(false), onEdit, onSave }: Props = $props();

  const changes = new SvelteMap<string, boolean>();
  let busy = $state(false);
  // `open` is shared with the dialog that came after this one.
  let gone = false;
  onDestroy(() => (gone = true));

  const having = (id: string) => people.filter(({ categoryIds }) => categoryIds?.includes(id)).length;
  const title = $derived(
    people.length === 1
      ? $t('frameleaf_person_categories_for', {
          values: { name: isUnnamedPerson(people[0]) ? $t('unnamed_person') : people[0].name },
        })
      : $t('frameleaf_person_categories_for', {
          values: { name: $t('frameleaf_people_count', { values: { count: people.length } }) },
        }),
  );

  const save = async () => {
    busy = true;
    // One person is saved after the other: all of them get what was chosen when Save was pressed.
    const chosen = new Map(changes);
    const ids = personCategories.list.map(({ id }) => id);
    try {
      const saved = await onSave((person) =>
        ids.filter((id) => chosen.get(id) ?? person.categoryIds?.includes(id) ?? false),
      );
      if (saved && !gone) {
        open = false;
      }
    } finally {
      busy = false;
    }
  };
</script>

<Dialog {title} closeLabel={$t('close')} bind:open>
  <div class="list">
    {#each personCategories.list as category, index (category.id)}
      {@const count = having(category.id)}
      {@const some = !changes.has(category.id) && count > 0 && count < people.length}
      <label>
        <input
          type="checkbox"
          disabled={busy}
          checked={changes.get(category.id) ?? count === people.length}
          indeterminate={some}
          onchange={(event) => changes.set(category.id, event.currentTarget.checked)}
        />
        <i style:background={categoryColour(category, index)}></i>
        {category.name}
        {#if some}
          <small>{$t('frameleaf_compare_position', { values: { index: count, total: people.length } })}</small>
        {/if}
      </label>
    {:else}
      <p>{$t('frameleaf_person_categories_none')}</p>
    {/each}
  </div>
  <Button
    variant="quiet"
    onclick={() => {
      open = false;
      onEdit();
    }}>{$t('frameleaf_person_categories_edit_more')}</Button
  >
  {#snippet actions()}
    <Button onclick={() => (open = false)}>{$t('cancel')}</Button>
    <Button variant="primary" disabled={busy || changes.size === 0} onclick={() => void save()}>{$t('save')}</Button>
  {/snippet}
</Dialog>

<style>
  .list {
    display: grid;
    gap: var(--fl-space-1);
    margin-bottom: var(--fl-space-3);
  }
  label {
    display: flex;
    align-items: center;
    gap: var(--fl-space-3);
    min-height: 44px;
  }
  label input {
    width: 18px;
    height: 18px;
    accent-color: var(--fl-accent);
  }
  i {
    width: 10px;
    height: 10px;
    border-radius: 50%;
  }
  small {
    margin-inline-start: auto;
    color: var(--fl-muted);
  }
</style>
