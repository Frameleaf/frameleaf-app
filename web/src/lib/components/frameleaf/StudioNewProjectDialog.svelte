<script lang="ts" module>
  export type StudioStart = 'blank' | 'movie' | 'years';
</script>

<script lang="ts">
  /**
   * "New project" asks how to start (FL-1026, approved mock `NewProject` in the prototype's
   * `StudioProjects.jsx`, styles `quick-wins.css` `.sp-start*`): a blank project, Make a movie, or
   * Through the years. The caller acts on the choice.
   */
  import { Icon } from '@frameleaf/ui';
  import { mdiAccountClockOutline, mdiChevronRight, mdiFilmstrip, mdiMovieOpenPlayOutline } from '@mdi/js';
  import type { Translations } from 'svelte-i18n';
  import { t } from '$lib/frameleaf/american';
  import Button from '$lib/components/frameleaf/Button.svelte';
  import Dialog from '$lib/components/frameleaf/Dialog.svelte';

  let {
    open = $bindable(false),
    onChoose,
  }: {
    open?: boolean;
    onChoose: (start: StudioStart) => void;
  } = $props();

  const starts: ReadonlyArray<{ id: StudioStart; icon: string; name: Translations; note: Translations }> = [
    { id: 'blank', icon: mdiFilmstrip, name: 'frameleaf_studio_new_blank', note: 'frameleaf_studio_new_blank_note' },
    {
      id: 'movie',
      icon: mdiMovieOpenPlayOutline,
      name: 'frameleaf_movie_make',
      note: 'frameleaf_studio_new_movie_note',
    },
    {
      id: 'years',
      icon: mdiAccountClockOutline,
      name: 'frameleaf_years_title',
      note: 'frameleaf_studio_new_years_note',
    },
  ];

  const choose = (start: StudioStart) => {
    open = false;
    onChoose(start);
  };
</script>

<Dialog bind:open title={$t('frameleaf_studio_library_new')} closeLabel={$t('close')}>
  <ul class="starts" data-testid="studio-new-project">
    {#each starts as start (start.id)}
      <li>
        <button type="button" class="start" onclick={() => choose(start.id)}>
          <span class="start-icon" aria-hidden="true"><Icon icon={start.icon} size="22" /></span>
          <span class="words">
            <b>
              {$t(start.name)}
              {#if start.id === 'years'}<span class="new">{$t('frameleaf_studio_new_badge')}</span>{/if}
            </b>
            <small>{$t(start.note)}</small>
          </span>
          <span class="chevron" aria-hidden="true"><Icon icon={mdiChevronRight} size="18" /></span>
        </button>
      </li>
    {/each}
  </ul>
  {#snippet actions()}
    <Button onclick={() => (open = false)}>{$t('cancel')}</Button>
  {/snippet}
</Dialog>

<style>
  .starts {
    display: grid;
    gap: var(--fl-space-2);
    margin: 0;
    padding: 0;
    list-style: none;
  }
  .start {
    display: grid;
    width: 100%;
    grid-template-columns: auto minmax(0, 1fr) auto;
    align-items: center;
    gap: var(--fl-space-4);
    min-height: 72px;
    padding: var(--fl-space-3) var(--fl-space-4);
    border: 1px solid var(--fl-border);
    border-radius: var(--fl-radius-card);
    background: transparent;
    color: var(--fl-text);
    font: inherit;
    text-align: start;
    cursor: pointer;
  }
  .start:hover {
    background: var(--fl-raised);
  }
  .words {
    display: grid;
    gap: var(--fl-space-1);
  }
  .words b {
    display: flex;
    align-items: center;
    gap: var(--fl-space-2);
  }
  .words small {
    color: var(--fl-muted);
    font-size: var(--fl-font-small);
    line-height: 1.4;
  }
  .chevron {
    display: inline-flex;
    color: var(--fl-muted);
  }
  .start-icon {
    display: grid;
    place-items: center;
    width: 44px;
    height: 44px;
    border-radius: var(--fl-radius-control);
    background: var(--fl-accent-soft);
    color: var(--fl-accent);
  }
  .new {
    padding: var(--fl-space-half) var(--fl-space-2);
    border-radius: var(--fl-radius-pill);
    background: var(--fl-accent-soft);
    color: var(--fl-accent);
    font-size: var(--fl-font-micro);
    font-weight: 600;
  }
</style>
