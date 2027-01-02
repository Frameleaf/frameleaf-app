<script lang="ts">
  import PageIcon from '$lib/components/frameleaf/look2/PageIcon.svelte';
  import ViewSwitch from '$lib/components/frameleaf/look2/ViewSwitch.svelte';
  import { LOOK_BLOCKS, type LookSpot, listed } from '$lib/frameleaf/look-layout';
  import { PAGE_ICONS, type PageIconName } from '$lib/frameleaf/page-icons';
  import { keepFocus, look2Places as places } from '$lib/frameleaf/look2-places.svelte';
  import { SIDEBAR_ALL } from '$lib/frameleaf/navigation';
  import { type LookFeature, SidebarSection } from '@frameleaf/sdk';
  import { Icon } from '@frameleaf/ui';
  import { mdiArrowDown, mdiArrowLeft, mdiArrowRight, mdiArrowUp, mdiHistory, mdiPinOutline } from '@mdi/js';
  import { t } from 'svelte-i18n';

  /** The top bar and sidebar as they will look, beside the choices on Tools and Sidebar. Everything in it moves. */
  let { selected = $bindable(null), viewName }: { selected?: LookFeature | null; viewName: string } = $props();

  let rail = $state<HTMLElement>();
  const layout = $derived(places.layout);
  const moving = $derived(places.held || places.heldSection);

  // What was just moved is brought into view, inside the picture only.
  $effect(() => {
    void layout;
    const item = selected && rail?.querySelector<HTMLElement>(`[data-feature="${CSS.escape(selected)}"]`);
    if (item && rail) {
      const frame = rail.getBoundingClientRect();
      const at = item.getBoundingClientRect();
      if (at.top < frame.top || at.bottom > frame.bottom) {
        rail.scrollTop += at.top - frame.top - frame.height / 2;
      }
    }
  });
  const rtl = $derived(moving !== undefined && document.documentElement.dir === 'rtl');
</script>

{#snippet still(icon: string | undefined, label: string, iconOnly = false)}
  <li class="still" title={iconOnly ? label : undefined}>
    {#if icon && Object.hasOwn(PAGE_ICONS, icon)}<PageIcon name={icon as PageIconName} size="20" />{:else if icon}<Icon
        {icon}
        size="20"
        aria-hidden={true}
      />{/if}<span class:sr-only={iconOnly}>{label}</span>
  </li>
{/snippet}

{#snippet arrows(name: string, can: (by: -1 | 1) => boolean, go: (by: -1 | 1) => void, across = false)}
  <span class="arrows">
    {#each [-1, 1] as const as by (by)}
      {@const left = (by === -1) !== rtl}
      <button
        type="button"
        aria-label={$t(
          across
            ? left
              ? 'frameleaf_look_move_named_left'
              : 'frameleaf_look_move_named_right'
            : by === -1
              ? 'frameleaf_order_up'
              : 'frameleaf_order_down',
          { values: { name } },
        )}
        disabled={!can(by)}
        onclick={(event) => {
          go(by);
          keepFocus(event);
        }}
      >
        <Icon
          icon={across ? (left ? mdiArrowLeft : mdiArrowRight) : by === -1 ? mdiArrowUp : mdiArrowDown}
          size="16"
          aria-hidden={true}
        />
      </button>
    {/each}
  </span>
{/snippet}

{#snippet item(id: LookFeature, spot: LookSpot)}
  {@const page = places.pages.get(id)!}
  {@const name = $t(page.labelKey)}
  {@const { onkeydown, ...drag } = places.pageAttrs(id, false)}
  <li class:selected={selected === id} {...drag}>
    <button
      type="button"
      class="item"
      aria-pressed={selected === id}
      aria-label={spot === 'foot' ? name : undefined}
      title={spot === 'foot' ? name : undefined}
      onclick={() => (selected = selected === id ? null : id)}
      {onkeydown}
    >
      {#if spot !== 'bar'}<PageIcon name={page.id} size="20" />{/if}
      {#if spot !== 'foot'}<span>{name}</span>{/if}
    </button>
    {#if selected === id}
      {@render arrows(
        name,
        (by) => places.canStep(id, by),
        (by) => places.stepPage(id, by),
        spot === 'bar' || spot === 'foot',
      )}
    {/if}
  </li>
{/snippet}

{#snippet inSpot(spot: LookSpot)}
  {#each listed(layout, places.pages, spot) as id (id)}{@render item(id, spot)}{/each}
{/snippet}

<aside class="fl2-preview" aria-label={$t('frameleaf_duplicates_preview_of', { values: { name: viewName } })}>
  <ul class="bar" aria-label={$t('frameleaf_look_spot_bar')} {...places.spotAttrs('bar')}>
    {#if places.bar.length > 0 || places.held}
      {@render still(undefined, $t('library'))}
    {:else}
      <li class="none">{$t('frameleaf_look_bar_empty')}</li>
    {/if}
    {@render inSpot('bar')}
    {#each places.bar.filter(({ id }) => layout.lists.used.includes(id)) as page (page.id)}
      {@render still(undefined, $t(page.labelKey))}
    {/each}
  </ul>
  <div class="rail" bind:this={rail}>
    <ViewSwitch />
    <ul aria-label={$t('frameleaf_look_spot_main')} {...places.spotAttrs('main')}>
      {@render still('library', $t('library'))}
      {@render inSpot('main')}
    </ul>
    {#each layout.sectionOrder as id (id)}
      {@const name = $t(LOOK_BLOCKS[id])}
      {#if id !== SidebarSection.Explore || listed(layout, places.pages, 'explore').length > 0 || moving}
        <div class="block" {...places.headingAttrs(id)}>
          <div class="head">
            <strong>{name}</strong>
            {@render arrows(
              name,
              (by) => places.canStepSection(id, by),
              (by) => places.stepSection(id, by),
            )}
          </div>
          <ul aria-label={name}>
            {#if id === SidebarSection.Albums}
              {#if layout.allAlbums}{@render still('allAlbums', $t('frameleaf_look_name_all_albums'))}{/if}
              {#if layout.albumsCount !== 0}
                {@render still(
                  'allAlbums',
                  layout.albumsCount === SIDEBAR_ALL
                    ? $t('frameleaf_prefs_sidebar_every_album')
                    : $t('frameleaf_prefs_sidebar_first_albums', { values: { count: layout.albumsCount } }),
                )}
              {/if}
              {@render still(mdiPinOutline, $t('frameleaf_prefs_sidebar_pinned'))}
              {#if layout.recentAlbumsCount !== 0}
                {@render still(mdiHistory, $t('frameleaf_prefs_sidebar_recent'))}
              {/if}
            {:else}
              {#if id === SidebarSection.Shared && layout.spacesCount !== 0}
                {@render still('allShared', $t('frameleaf_shared_spaces'))}
              {/if}
              {@render inSpot(id)}
            {/if}
          </ul>
        </div>
      {/if}
    {/each}
  </div>
  <ul class="foot" aria-label={$t('frameleaf_look_spot_foot')} {...places.spotAttrs('foot')}>
    {@render still('settings', $t('settings'), true)}
    {@render inSpot('foot')}
  </ul>
  <p>{$t('frameleaf_look_preview_hint')}</p>
</aside>

<style>
  .fl2-preview {
    position: sticky;
    top: var(--fl-space-4);
    display: flex;
    flex-direction: column;
    max-height: calc(100vh - 262px);
    min-height: 420px;
    overflow: hidden;
    border: 1px solid var(--fl-border);
    border-radius: var(--fl-radius-card);
    background: var(--fl-panel);
  }
  ul {
    display: grid;
    gap: 1px; /* fl-tokens-allow: a hairline between rows that light up */
    margin: 0;
    padding: 0;
    list-style: none;
  }
  .bar,
  .foot {
    display: flex;
    flex: none;
    flex-wrap: wrap;
    gap: var(--fl-space-half);
    min-height: 45px;
    padding: var(--fl-space-1h) var(--fl-space-2h);
  }
  .bar {
    border-bottom: 1px solid var(--fl-border);
  }
  .foot {
    border-top: 1px solid var(--fl-border);
  }
  .foot > .still {
    margin-inline-end: auto;
  }
  .rail {
    flex: 1;
    min-height: 0;
    padding: var(--fl-space-3) var(--fl-space-2h);
    overflow-y: auto;
    scrollbar-width: thin;
  }
  .rail > :global(.fl2-switch) {
    margin-bottom: var(--fl-space-2);
  }
  p {
    flex: none;
    margin: 0;
    padding: var(--fl-space-2h) var(--fl-space-4) var(--fl-space-3h);
    color: var(--fl-muted);
    font-size: var(--fl-font-small);
  }
  li {
    position: relative;
    display: flex;
    align-items: center;
    min-width: 0;
    border-radius: var(--fl-radius-control);
  }
  .still,
  .item {
    display: flex;
    align-items: center;
    gap: var(--fl-space-3);
    min-height: 32px;
    padding: 0 var(--fl-space-2h);
    font-size: var(--fl-font-callout);
    font-weight: 500;
  }
  .still {
    color: var(--fl-muted);
  }
  .none {
    min-height: 32px;
    padding: 0 var(--fl-space-2h);
    color: var(--fl-muted);
    font-size: var(--fl-font-small);
  }
  .item {
    flex: 1;
    min-width: 0;
    border: 0;
    border-radius: inherit;
    background: none;
    color: var(--fl-text);
    text-align: start;
    cursor: grab;
  }
  .item span {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .item:hover,
  li.selected {
    background: var(--fl-raised);
  }
  li.selected .item :global(svg) {
    color: var(--fl-accent);
  }
  .item:focus-visible,
  .arrows button:focus-visible {
    outline: 2px solid var(--fl-accent);
    outline-offset: -2px;
  }
  .block {
    position: relative;
    margin-top: var(--fl-space-2h);
    border-radius: var(--fl-radius-control);
  }
  .head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    padding-inline-start: var(--fl-space-2h);
    cursor: grab;
  }
  .head strong {
    color: var(--fl-muted);
    font-size: var(--fl-font-small);
    font-weight: 600;
  }
  .arrows {
    display: flex;
    flex: none;
  }
  .arrows button {
    display: grid;
    place-items: center;
    width: 28px;
    height: 28px;
    min-height: 0;
    padding: 0;
    border: 0;
    border-radius: var(--fl-radius-sm);
    background: none;
    color: var(--fl-muted);
  }
  .arrows button:hover:not(:disabled) {
    color: var(--fl-text);
  }
  .arrows button:disabled {
    opacity: 0.3;
  }
  @media (pointer: coarse) {
    .item,
    .still {
      min-height: 44px;
    }
    .arrows button {
      width: 44px;
      height: 44px;
    }
  }
  [data-held] {
    opacity: 0.4;
  }
  [data-land='into'] {
    background: var(--fl-raised);
  }
  /* Where the page lands: a line along the list, or upright in a row. */
  :is([data-land='before'], [data-land='after'])::after {
    content: '';
    position: absolute;
    inset-inline: 10px;
    height: 2px;
    background: var(--fl-accent);
    pointer-events: none;
  }
  [data-land='before']::after {
    top: -1px;
  }
  [data-land='after']::after {
    bottom: -1px;
  }
  :is(.bar, .foot) :is([data-land='before'], [data-land='after'])::after {
    inset: 4px auto;
    width: 2px;
    height: auto;
  }
  :is(.bar, .foot) [data-land='before']::after {
    inset-inline-start: 0;
  }
  :is(.bar, .foot) [data-land='after']::after {
    inset-inline-end: 0;
  }
</style>
