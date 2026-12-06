<script lang="ts">
  /**
   * Categories on the person page (FL-874), the Categories card of `PersonAbout` in the approved
   * prototype's QuickWinsJanMar.jsx: the person's categories as tags, and **Choose** to tick them. Each
   * tick is saved at once (`PUT /people/:id/categories`). The server sends `categoryIds` only to the
   * person's owner, so a person read without it (a partner's) shows no card at all.
   */
  import Button from '$lib/components/frameleaf/Button.svelte';
  import StatusLine from '$lib/components/frameleaf/StatusLine.svelte';
  import ManageCategoriesDialog from '$lib/components/frameleaf/people/ManageCategoriesDialog.svelte';
  import { librarySession } from '$lib/frameleaf/library-session.svelte';
  import {
    categoryColour,
    personCategories,
    refreshPersonCategories,
    withoutDeletedCategories,
  } from '$lib/frameleaf/person-categories.svelte';
  import { eventManager } from '$lib/managers/event-manager.svelte';
  import { setPersonCategories, type PersonResponseDto } from '@frameleaf/sdk';
  import { Icon } from '@frameleaf/ui';
  import { mdiTagMultipleOutline } from '@mdi/js';
  import { onDestroy, onMount } from 'svelte';
  import { t } from 'svelte-i18n';

  interface Props {
    person: PersonResponseDto;
    onPersonChange?: (person: PersonResponseDto) => void;
  }
  let { person, onPersonChange }: Props = $props();

  let picking = $state(false);
  let busy = $state(false);
  /** What last went wrong: reading the categories, or saving a tick. */
  let failed = $state<'load' | 'save'>();
  let editOpen = $state(false);

  const chosen = $derived(person.categoryIds ?? []);
  const mine = $derived(
    personCategories.list
      .map((category, index) => ({ category, colour: categoryColour(category, index) }))
      .filter(({ category }) => chosen.includes(category.id)),
  );
  const name = $derived(person.name || $t('unnamed_person'));

  onMount(() => {
    if (person.categoryIds !== undefined) {
      refreshPersonCategories().catch(() => (failed = 'load'));
    }
  });
  // Another person starts closed; the same person saved again (a tick, a rename) stays as it is.
  const personId = $derived(person.id);
  $effect(() => {
    void personId;
    picking = false;
    failed = undefined;
  });

  let alive = true;
  onDestroy(() => (alive = false));

  const toggle = async (id: string, box: HTMLInputElement) => {
    const personId = person.id;
    const categoryIds = chosen.includes(id) ? chosen.filter((other) => other !== id) : [...chosen, id];
    busy = true;
    failed = undefined;
    try {
      const response = await setPersonCategories({ id: personId, personCategoriesSetDto: { categoryIds } });
      if (!alive || person.id !== personId) {
        return;
      }
      const updated = { ...person, categoryIds: response.categoryIds };
      onPersonChange?.(updated);
      eventManager.emit('PersonUpdate', updated);
    } catch {
      if (alive && person.id === personId) {
        failed = 'save';
        // the box was ticked by the click; nothing changed, so it shows what is saved again
        box.checked = chosen.includes(id);
      }
    } finally {
      busy = false;
    }
  };

  /**
   * Categories deleted in Edit categories come off this person too; the other ticks stay. The person
   * page's own filter (its toolbar's Filters panel) stops asking for them as well.
   */
  const dropDeleted = (removed: string[]) => {
    const query = withoutDeletedCategories(librarySession.query, removed);
    if (query !== librarySession.query) {
      librarySession.setQuery(query);
    }
    if (removed.some((id) => chosen.includes(id))) {
      const updated = { ...person, categoryIds: chosen.filter((id) => !removed.includes(id)) };
      onPersonChange?.(updated);
      eventManager.emit('PersonUpdate', updated);
    }
  };
</script>

{#if person.categoryIds !== undefined}
  <div class="card" role="group" aria-label={$t('frameleaf_person_categories_for', { values: { name } })}>
    <div class="heading">
      <h2>{$t('frameleaf_person_categories_title')}</h2>
      <Button pressed={picking} onclick={() => (picking = !picking)}>
        <Icon icon={mdiTagMultipleOutline} size="18" aria-hidden="true" />
        {$t(picking ? 'done' : 'frameleaf_person_categories_choose')}
      </Button>
    </div>
    {#if picking}
      <div class="pick">
        {#each personCategories.list as category, index (category.id)}
          {@const on = chosen.includes(category.id)}
          <label class="option" class:on>
            <input
              type="checkbox"
              checked={on}
              disabled={busy}
              onchange={(event) => toggle(category.id, event.currentTarget)}
            />
            <span class="dot" style:background={categoryColour(category, index)} aria-hidden="true"></span>
            {category.name}
          </label>
        {/each}
        <button type="button" class="text-button" onclick={() => (editOpen = true)}>
          {$t('frameleaf_person_categories_edit_more')}
        </button>
      </div>
    {:else if mine.length > 0}
      <ul class="tags">
        {#each mine as { category, colour } (category.id)}
          <li><span class="dot" style:background={colour} aria-hidden="true"></span>{category.name}</li>
        {/each}
      </ul>
    {:else}
      <p class="quiet">{$t('frameleaf_person_categories_none')}</p>
    {/if}
    {#if failed}
      <StatusLine
        state="failed"
        message={$t(failed === 'load' ? 'frameleaf_person_categories_load_error' : 'frameleaf_person_categories_error')}
      />
    {/if}
  </div>
  <ManageCategoriesDialog
    bind:open={editOpen}
    onSaved={(_, removed) => dropDeleted(removed)}
    onPartlySaved={dropDeleted}
  />
{/if}

<style>
  /* The prototype's quick-wins.css `.qw-about-card`, `.qw-pick`, `.qw-tags`, `.qw-quiet`. */
  .card {
    display: grid;
    align-content: start;
    gap: var(--fl-space-3);
    padding: var(--fl-space-5) var(--fl-space-6);
    border: 1px solid var(--fl-border);
    border-radius: var(--fl-radius-card);
    background: var(--fl-panel);
  }
  .heading {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: var(--fl-space-3);
    min-height: 40px;
  }
  h2 {
    margin: 0;
    font-size: var(--fl-font-size);
    font-weight: 600;
  }
  .quiet {
    margin: 0;
    color: var(--fl-muted);
    font-size: var(--fl-font-small);
    line-height: 1.5;
  }
  .dot {
    display: inline-block;
    flex: none;
    width: 10px;
    height: 10px;
    border-radius: 50%;
  }
  .tags {
    display: flex;
    flex-wrap: wrap;
    gap: var(--fl-space-2);
    margin: 0;
    padding: 0;
    list-style: none;
  }
  .tags li {
    display: inline-flex;
    align-items: center;
    gap: var(--fl-space-2);
    min-height: 32px;
    padding: 0 var(--fl-space-3);
    border-radius: var(--fl-radius-pill);
    background: var(--fl-raised);
  }
  .pick {
    display: grid;
    gap: var(--fl-space-1);
  }
  .option {
    display: flex;
    align-items: center;
    gap: var(--fl-space-3);
    min-height: 40px;
    padding: 0 var(--fl-space-3);
    border-radius: var(--fl-radius-control);
    cursor: pointer;
  }
  .option.on {
    background: var(--fl-raised);
  }
  .text-button {
    justify-self: start;
    min-height: 40px;
    padding: 0 var(--fl-space-3);
    color: var(--fl-accent);
    background: none;
    border: 0;
    font: inherit;
    cursor: pointer;
  }
  .text-button:focus-visible {
    outline: var(--fl-focus-ring);
    outline-offset: var(--fl-focus-offset);
  }
</style>
