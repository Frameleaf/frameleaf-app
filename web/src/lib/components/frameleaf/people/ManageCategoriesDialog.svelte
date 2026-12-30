<script lang="ts">
  /**
   * "Edit categories" (FL-874), `ManageCategoriesDialog` in the approved prototype's QuickWinsJanMar.jsx:
   * rename, recolour, delete and add the signed-in person's categories for people. Nothing is saved
   * until Save. Deleting a category only takes it off people; nobody is removed.
   */
  import Button from '$lib/components/frameleaf/Button.svelte';
  import Dialog from '$lib/components/frameleaf/Dialog.svelte';
  import {
    PERSON_CATEGORY_COLOURS,
    PERSON_CATEGORY_NAME_MAX,
    categoryColourId,
    colourHex,
    personCategories,
    refreshPersonCategories,
    saveCategoryEdits,
    type CategoryDraft,
  } from '$lib/frameleaf/person-categories.svelte';
  import { handleError } from '$lib/utils/handle-error';
  import type { PersonCategoryResponseDto } from '@frameleaf/sdk';
  import { Icon } from '@frameleaf/ui';
  import { mdiDeleteOutline, mdiPlus } from '@mdi/js';
  import { untrack } from 'svelte';
  import { t } from '$lib/frameleaf/american';

  interface Props {
    open?: boolean;
    /** The people the counts are read from; leave out where the page has no list (the person page). */
    people?: { categoryIds?: string[] }[];
    onSaved?: (categories: PersonCategoryResponseDto[], removed: string[]) => void;
    /** A save that failed part way: the categories it did delete before it stopped. */
    onPartlySaved?: (removed: string[]) => void;
  }
  let { open = $bindable(false), people, onSaved, onPartlySaved }: Props = $props();

  type Row = CategoryDraft & { key: string };
  let rows = $state<Row[]>([]);
  let removed = $state<string[]>([]);
  let name = $state('');
  let busy = $state(false);
  let original: PersonCategoryResponseDto[] = [];
  let nextKey = 0;

  const reset = () => {
    original = personCategories.list;
    rows = original.map((category, index) => ({
      key: category.id,
      id: category.id,
      name: category.name,
      colour: categoryColourId(category, index),
    }));
    removed = [];
    name = '';
  };
  /** Whether this opening's rows have been read from the saved categories; nothing is edited before. */
  let ready = $state(false);
  // Each opening starts from what is saved, once it has arrived (an early opening waits for the list).
  $effect(() => {
    if (!open) {
      ready = false;
      return;
    }
    if (untrack(() => ready)) {
      return;
    }
    if (personCategories.loaded) {
      untrack(reset);
      ready = true;
    } else {
      // rows from an earlier opening (another account's, after an access change) are not shown or edited
      untrack(() => {
        rows = [];
        removed = [];
      });
      untrack(() => refreshPersonCategories()).catch(() => {});
    }
  });

  const used = (id: string | undefined) =>
    id && people ? people.filter((person) => person.categoryIds?.includes(id)).length : undefined;

  const add = (event: Event) => {
    event.preventDefault();
    const clean = name.trim().slice(0, PERSON_CATEGORY_NAME_MAX);
    if (!clean || !ready) {
      return;
    }
    rows = [...rows, { key: `new-${nextKey++}`, name: clean, colour: 'grey' }];
    name = '';
  };

  const remove = (row: Row) => {
    rows = rows.filter((entry) => entry.key !== row.key);
    if (row.id) {
      removed = [...removed, row.id];
    }
  };

  const save = async () => {
    busy = true;
    const deleted: string[] = [];
    try {
      const saved = await saveCategoryEdits(original, rows, removed, (id) => {
        deleted.push(id);
      });
      const gone = [...removed];
      open = false;
      onSaved?.(saved, gone);
    } catch (error) {
      handleError(error, $t('frameleaf_person_categories_save_error'));
      // a category deleted before the failure is gone from people too, so nobody keeps asking for it
      if (deleted.length > 0) {
        onPartlySaved?.(deleted);
      }
      // part of it may have been saved: start again from what the server now has
      try {
        await refreshPersonCategories({ force: true });
        reset();
      } catch {
        // the rows stay as they were typed
      }
    } finally {
      busy = false;
    }
  };
</script>

<Dialog title={$t('frameleaf_person_categories_edit')} closeLabel={$t('close')} bind:open stay={busy}>
  <p class="hint">{$t('frameleaf_person_categories_private_hint')}</p>
  <ul class="list">
    {#each rows as row (row.key)}
      {@const count = used(row.id)}
      <li>
        <label class="colour">
          <span class="dot" style:background={colourHex(row.colour)} aria-hidden="true"></span>
          <select
            aria-label={$t('frameleaf_person_categories_colour_for', {
              values: { name: row.name || $t('frameleaf_person_categories_title') },
            })}
            bind:value={row.colour}
            disabled={busy || !ready}
          >
            {#each PERSON_CATEGORY_COLOURS as colour (colour.id)}
              <option value={colour.id}>{$t(colour.labelKey)}</option>
            {/each}
          </select>
        </label>
        <input
          aria-label={$t('frameleaf_person_categories_name')}
          bind:value={row.name}
          maxlength={PERSON_CATEGORY_NAME_MAX}
          disabled={busy || !ready}
        />
        {#if count !== undefined}
          <small class="used">{$t('frameleaf_person_categories_people_count', { values: { count } })}</small>
        {/if}
        <Button
          label={$t('frameleaf_person_categories_delete', { values: { name: row.name } })}
          disabled={busy || !ready}
          onclick={() => remove(row)}
        >
          <Icon icon={mdiDeleteOutline} size="18" aria-hidden="true" />
        </Button>
      </li>
    {/each}
  </ul>
  <form class="add" onsubmit={add}>
    <input
      aria-label={$t('frameleaf_person_categories_new')}
      placeholder={$t('frameleaf_person_categories_new_placeholder')}
      bind:value={name}
      maxlength={PERSON_CATEGORY_NAME_MAX}
      disabled={busy || !ready}
    />
    <Button type="submit" disabled={busy || !ready || !name.trim()}>
      <Icon icon={mdiPlus} size="18" aria-hidden="true" />
      {$t('add')}
    </Button>
  </form>
  {#if removed.length > 0}
    <p class="hint after">{$t('frameleaf_person_categories_delete_hint')}</p>
  {/if}
  {#snippet actions()}
    <Button disabled={busy} onclick={() => (open = false)}>{$t('cancel')}</Button>
    <Button variant="primary" disabled={busy || !ready || rows.some((row) => !row.name.trim())} onclick={save}>
      {$t('save')}
    </Button>
  {/snippet}
</Dialog>

<style>
  /* The prototype's quick-wins.css `.qw-cat-list`, `.qw-cat-add`, `.qw-colour`, `.qw-cat-used`. */
  .hint {
    margin: 0 0 var(--fl-space-4);
    color: var(--fl-muted);
    line-height: 1.5;
  }
  .hint.after {
    margin: var(--fl-space-4) 0 0;
  }
  .list {
    display: grid;
    gap: var(--fl-space-2);
    margin: 0 0 var(--fl-space-4);
    padding: 0;
    list-style: none;
  }
  .list li,
  .add {
    display: flex;
    align-items: center;
    gap: var(--fl-space-2);
  }
  input {
    flex: 1;
    min-width: 0;
    min-height: 40px;
    padding: 0 var(--fl-space-3);
    color: var(--fl-text);
    background: var(--fl-canvas);
    border: 1px solid var(--fl-border);
    border-radius: var(--fl-radius-control);
    font: inherit;
  }
  input:focus-visible,
  select:focus-visible {
    outline: var(--fl-focus-ring);
    outline-offset: var(--fl-focus-offset);
  }
  .colour {
    display: inline-flex;
    align-items: center;
    gap: var(--fl-space-2);
    min-height: 40px;
    padding-block: 0;
    padding-inline: var(--fl-space-3) var(--fl-space-2);
    border: 1px solid var(--fl-border);
    border-radius: var(--fl-radius-control);
    background: var(--fl-canvas);
  }
  .colour select {
    min-height: 38px;
    color: var(--fl-text);
    border: 0;
    background: transparent;
    font: inherit;
  }
  .dot {
    display: inline-block;
    flex: none;
    width: 10px;
    height: 10px;
    border-radius: 50%;
  }
  .used {
    min-width: 64px;
    color: var(--fl-muted);
    font-size: var(--fl-font-small);
    text-align: end;
  }
  @media (max-width: 560px) {
    .list {
      gap: var(--fl-space-3);
    }
    .list li {
      flex-wrap: wrap;
      padding-bottom: var(--fl-space-3);
      border-bottom: 1px solid var(--fl-border);
    }
    .list input {
      flex: 1 1 100%;
      order: -1;
    }
    .used {
      margin-inline-end: auto;
      text-align: start;
    }
  }
</style>
