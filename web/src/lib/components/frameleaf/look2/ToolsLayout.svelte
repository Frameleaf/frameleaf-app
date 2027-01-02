<script lang="ts">
  import PageIcon from '$lib/components/frameleaf/look2/PageIcon.svelte';
  import Button from '$lib/components/frameleaf/Button.svelte';
  import ToolsPreview from '$lib/components/frameleaf/look2/ToolsPreview.svelte';
  import SegmentedControl from '$lib/components/frameleaf/SegmentedControl.svelte';
  import Row from '$lib/components/frameleaf/settings/kit/Row.svelte';
  import Section from '$lib/components/frameleaf/settings/kit/Section.svelte';
  import Switch from '$lib/components/frameleaf/settings/kit/Switch.svelte';
  import {
    forView,
    isWorkspace,
    LOOK_SPOTS,
    type LookSpot,
    spotOf,
    USUAL_LOOK_LAYOUTS,
  } from '$lib/frameleaf/look-layout';
  import { look } from '$lib/frameleaf/look.svelte';
  import { look2Places as places } from '$lib/frameleaf/look2-places.svelte';
  import { SIDEBAR_ALL } from '$lib/frameleaf/navigation';
  import { authManager } from '$lib/managers/auth-manager.svelte';
  import { handleError } from '$lib/utils/handle-error';
  import { LookFeature, LookView, updateMyPreferences } from '@frameleaf/sdk';
  import { Icon } from '@frameleaf/ui';
  import { mdiRestore } from '@mdi/js';
  import { isEqual } from 'lodash-es';
  import { type Snippet, untrack } from 'svelte';
  import { t, type Translations } from 'svelte-i18n';

  /**
   * Tools and Sidebar in 2.0 (FL-2481): where every page appears, for the view that is on, with the result beside it.
   * Each choice is saved at once. `children` holds the features' own switches, which keep their Save bar.
   */
  let { children }: { children: Snippet } = $props();

  const GROUPS: { labelKey: Translations; ids: LookFeature[] }[] = [
    {
      labelKey: 'photos',
      ids: [
        LookFeature.Favorites,
        LookFeature.BestPhotos,
        LookFeature.RecentlyAdded,
        LookFeature.Memories,
        LookFeature.People,
        LookFeature.Places,
        LookFeature.Explore,
        LookFeature.Documents,
        LookFeature.Tags,
        LookFeature.Folders,
      ],
    },
    { labelKey: 'sharing', ids: [LookFeature.Feed, LookFeature.AllShared, LookFeature.SharedLinks] },
    {
      labelKey: 'frameleaf_look_group_making',
      ids: [
        LookFeature.Boards,
        LookFeature.Studio,
        LookFeature.Clients,
        LookFeature.Create,
        LookFeature.Prints,
        LookFeature.SentOut,
      ],
    },
    {
      labelKey: 'frameleaf_look_group_looking_after',
      ids: [
        LookFeature.Tidy,
        LookFeature.LibraryCare,
        LookFeature.Activity,
        LookFeature.Automations,
        LookFeature.Support,
      ],
    },
    { labelKey: 'frameleaf_look_group_set_aside', ids: [LookFeature.Locked, LookFeature.Archive, LookFeature.Trash] },
  ];

  let selected = $state<LookFeature | null>(null);
  let turningOn = $state(false);
  const view = $derived(look.view);
  const other = $derived(view === LookView.Everyday ? LookView.Advanced : LookView.Everyday);
  const nameOf = (id: LookView) => $t(id === LookView.Advanced ? 'frameleaf_look_advanced' : 'frameleaf_look_everyday');
  const layout = $derived(places.layout);
  const change = (next: typeof layout) => void look.setLayout(next);
  $effect(() => {
    void view;
    untrack(() => (selected = null));
  });
  const copied = $derived(isEqual(look.layoutOf(other), forView(layout, other)));

  const spotsFor = (id: LookFeature, spot: LookSpot) =>
    LOOK_SPOTS.filter(
      (choice) => choice.id !== 'used' || spot === 'used' || (view === LookView.Everyday && isWorkspace(id)),
    );
  const place = (id: LookFeature, spot: string) => {
    places.movePage(id, spot as LookSpot);
    selected = id;
  };
  const turnOn = async (id: LookFeature) => {
    turningOn = true;
    const isCurrentSession = authManager.captureSession();
    try {
      const preferences = await updateMyPreferences({ userPreferencesUpdateDto: { [id]: { enabled: true } } });
      if (isCurrentSession()) {
        authManager.setPreferences(preferences);
      }
    } catch (error) {
      handleError(error, $t('frameleaf_library_view_save_failed'));
    } finally {
      turningOn = false;
    }
  };

  const counts = (presets: number[], value: number, all = true) => [
    { value: '0', label: $t('none') },
    ...[...new Set([...presets, ...(value > 0 ? [value] : [])])]
      .sort((a, b) => a - b)
      .map((count) => ({ value: String(count), label: String(count) })),
    ...(all ? [{ value: String(SIDEBAR_ALL), label: $t('all') }] : []),
  ];
</script>

{#snippet countRow(
  key: 'albumsCount' | 'recentAlbumsCount' | 'spacesCount',
  label: string,
  help: string,
  presets: number[],
  all = true,
)}
  <Row {label} {help}>
    <SegmentedControl
      {label}
      options={counts(presets, layout[key], all)}
      value={String(layout[key])}
      onChange={(value) => change({ ...layout, [key]: Number(value) })}
    />
  </Row>
{/snippet}

<p class="lead">
  {$t('frameleaf_look_arranging', { values: { view: nameOf(view), other: nameOf(other) } })}
</p>
<div class="columns">
  <div class="stack">
    <Section title={$t('frameleaf_look_where')} description={$t('frameleaf_look_where_description')}>
      {#each GROUPS as group (group.labelKey)}
        {@const ids = group.ids.filter((id) => places.offered.has(id))}
        <div class="group" role="group" aria-label={$t(group.labelKey)}>
          <h3>{$t(group.labelKey)}</h3>
          {#each ids as id (id)}
            {@const page = places.pages.get(id) ?? places.offered.get(id)!}
            {@const name = $t(page.labelKey)}
            {@const spot = spotOf(layout, id)}
            <div class="row" class:selected={selected === id}>
              <PageIcon name={page.id} size="22" />
              <span>{name}</span>
              {#if places.pages.has(id)}
                <select
                  aria-label={$t('frameleaf_look_where_named', { values: { name } })}
                  value={spot}
                  onchange={(event) => place(id, event.currentTarget.value)}
                >
                  {#each spotsFor(id, spot) as choice (choice.id)}
                    {@const full = choice.id === 'bar' && !places.canMoveTo(id, 'bar')}
                    <option value={choice.id} disabled={full}>
                      {$t(full ? 'frameleaf_look_spot_bar_full' : choice.labelKey)}
                    </option>
                  {/each}
                </select>
              {:else}
                <small>{$t('frameleaf_kit_off')}</small>
                <Button
                  label="{$t('frameleaf_two_step_row_turn_on')}: {name}"
                  disabled={turningOn}
                  onclick={() => void turnOn(id)}>{$t('frameleaf_two_step_row_turn_on')}</Button
                >
              {/if}
            </div>
          {/each}
        </div>
      {/each}
      <div class="actions">
        <Button disabled={copied} onclick={() => void look.setLayout(forView(layout, other), other)}>
          {$t(copied ? 'frameleaf_look_copied' : 'frameleaf_look_copy', { values: { view: nameOf(other) } })}
        </Button>
        {#if !isEqual(layout, USUAL_LOOK_LAYOUTS[view])}
          <Button
            onclick={() => {
              places.settle(USUAL_LOOK_LAYOUTS[view], $t('frameleaf_look_usual'));
              selected = null;
            }}
          >
            <Icon icon={mdiRestore} size="18" aria-hidden={true} />{$t('frameleaf_look_usual')}
          </Button>
        {/if}
      </div>
    </Section>

    <Section title={$t('frameleaf_look_albums')} description={$t('frameleaf_prefs_sidebar_albums_description')}>
      {@render countRow(
        'albumsCount',
        $t('frameleaf_rail_your_albums'),
        $t('frameleaf_prefs_sidebar_your_albums_help'),
        [5, 10, 25, 50],
      )}
      {@render countRow(
        'recentAlbumsCount',
        $t('frameleaf_prefs_sidebar_recent'),
        $t('frameleaf_prefs_sidebar_recent_help'),
        [3, 5, 10],
        false,
      )}
      <Row label={$t('all_albums')} help={$t('frameleaf_prefs_sidebar_all_albums_help')}>
        <Switch
          label={$t('frameleaf_prefs_tools_show', { values: { tool: $t('all_albums') } })}
          checked={layout.allAlbums}
          onChange={(allAlbums) => change({ ...layout, allAlbums })}
        />
      </Row>
      {@render countRow(
        'spacesCount',
        $t('frameleaf_shared_spaces'),
        $t('frameleaf_prefs_sidebar_spaces_help'),
        [5, 10],
      )}
    </Section>

    {@render children()}
  </div>
  <ToolsPreview bind:selected viewName={nameOf(view)} />
</div>

<style>
  .lead {
    margin: 0;
    color: var(--fl-muted);
    font-size: var(--fl-font-size);
  }
  .columns {
    display: grid;
    grid-template-columns: minmax(0, 1fr) 300px;
    align-items: start;
    gap: var(--fl-space-10);
  }
  .stack {
    display: grid;
    gap: var(--fl-space-6);
    min-width: 0;
  }
  /* The sections sit on the page, not on cards. */
  .stack :global(.kit-section) {
    padding: 0;
    border: 0;
    border-radius: 0;
    background: none;
  }
  .stack :global(.kit-section .heading) {
    padding-top: 0;
  }
  .stack :global(.kit-section h2) {
    font-size: 20px;
    font-weight: 700;
  }
  h3 {
    margin: var(--fl-space-6) 0 var(--fl-space-1);
    color: var(--fl-muted);
    font-size: var(--fl-font-small);
    font-weight: 600;
  }
  .group:first-of-type h3 {
    margin-top: 0;
  }
  .row {
    display: grid;
    grid-template-columns: 20px minmax(0, 1fr) auto auto;
    align-items: center;
    gap: var(--fl-space-3h);
    min-height: 48px;
    border-bottom: 1px solid var(--fl-border);
  }
  .row > span {
    font-weight: 600;
  }
  .row > :global(svg) {
    color: var(--fl-muted);
  }
  .row.selected > :global(svg) {
    color: var(--fl-accent);
  }
  small {
    color: var(--fl-muted);
    font-size: var(--fl-font-callout);
  }
  select {
    grid-column: -3 / -1;
    width: 196px;
    min-height: 38px;
    padding: 0 var(--fl-space-3h);
    border: 0;
    border-radius: var(--fl-shape-choice);
    background: var(--fl-raised);
    color: var(--fl-text);
    font: inherit;
  }
  select:focus-visible {
    outline: var(--fl-focus-ring);
    outline-offset: var(--fl-focus-offset);
  }
  .actions {
    display: flex;
    flex-wrap: wrap;
    gap: var(--fl-space-2);
    padding: var(--fl-space-5) 0;
  }
  @media (pointer: coarse) {
    select {
      min-height: 44px;
    }
  }
  @container kit (max-width: 860px) {
    .columns {
      grid-template-columns: minmax(0, 1fr) 252px;
      gap: var(--fl-space-6);
    }
  }
  @container kit (max-width: 640px) {
    .columns {
      grid-template-columns: minmax(0, 1fr);
    }
    .columns > :global(.fl2-preview) {
      position: static;
      max-height: none;
    }
    select {
      width: 172px;
    }
  }
</style>
