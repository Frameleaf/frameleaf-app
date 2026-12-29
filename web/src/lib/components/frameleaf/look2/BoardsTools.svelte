<script lang="ts">
  import ColorFilter from '$lib/components/frameleaf/ColorFilter.svelte';
  import DimensionFilters from '$lib/components/frameleaf/DimensionFilters.svelte';
  import BarPopover from '$lib/components/frameleaf/look2/BarPopover.svelte';
  import { activeFilterFields } from '$lib/components/discovery/query';
  import { t } from '$lib/frameleaf/american';
  import { boardsView } from '$lib/frameleaf/boards-view.svelte';
  import type { BoardsBar } from '$lib/frameleaf/boards2-bar';
  import { THUMBNAIL_SIZE_MAX, THUMBNAIL_SIZE_MIN, THUMBNAIL_SIZE_STEP } from '$lib/frameleaf/library-grid';
  import { look } from '$lib/frameleaf/look.svelte';
  import { menuName } from '$lib/frameleaf/menu-name';
  import { fold } from '$lib/frameleaf/search-palette';
  import { Icon } from '@frameleaf/ui';
  import {
    mdiCheckboxMultipleMarkedOutline,
    mdiContentSaveOutline,
    mdiEyeOutline,
    mdiFilterOutline,
    mdiSort,
  } from '@mdi/js';

  /**
   * Boards' tools in 2.0 (prototype `BoardsMain` tools): every filter behind one button, the order, and how the
   * items are drawn. Everyday has the order in View; Advanced shows it beside the others.
   */
  let { bar }: { bar: BoardsBar } = $props();

  let filterOpen = $state(false);
  let viewOpen = $state(false);
  let typed = $state('');
  const count = $derived(
    activeFilterFields(bar.query).filter((field) => !bar.scopeFields.includes(field) && field !== 'hasAlbums').length +
      (bar.kinds?.length ? 1 : 0),
  );
  const filterName = $derived($t('filter'));
  const TAGS_SHOWN = 12;
  /** The chosen one first, then what the box finds. */
  const tags = $derived(
    [
      ...(bar.tag ? [bar.tag] : []),
      ...bar.tags.filter((tag) => tag.id !== bar.tag?.id && fold(tag.value).includes(fold(typed.trim()))),
    ].slice(0, TAGS_SHOWN),
  );
  const run = (action: () => void) => {
    filterOpen = false;
    viewOpen = false;
    action();
  };
</script>

{#snippet sortOptions()}
  <option value="added">{$menuName('frameleaf_boards_sort_added')}</option>
  <option value="name">{$menuName('frameleaf_boards_sort_name')}</option>
  <option value="rating">{$menuName('frameleaf_boards_sort_rating')}</option>
  {#if bar.query.filter.color}<option value="color">{$menuName('frameleaf_pro_color_order')}</option>{/if}
{/snippet}
{#snippet chip(on: boolean, label: string, run: () => void, icon?: string)}
  <button type="button" class="fl2-bd-chip" aria-pressed={on} onclick={run}>
    {#if icon}<Icon {icon} size="16" aria-hidden />{/if}{label}
  </button>
{/snippet}

<div class="fl2-bd-tools" role="toolbar" aria-label={$t('frameleaf_boards_filters')}>
  <BarPopover
    label={filterName}
    name={count > 0 ? `${filterName} (${count})` : filterName}
    icon={mdiFilterOutline}
    {count}
    bind:open={filterOpen}
  >
    <div class="fl2-bd-filter">
      <section>
        <ColorFilter live color={bar.query.filter.color} onChange={bar.setColor} />
      </section>
      <section>
        <h3>{$t('type')}</h3>
        <div class="fl2-chips" role="group" aria-label={$t('type')}>
          {#each bar.types.slice(1) as type (type.id)}
            {@render chip(
              bar.type === type.id,
              $t(type.labelKey),
              () => bar.setType(bar.type === type.id ? 'all' : type.id),
              type.icon,
            )}
          {/each}
        </div>
      </section>
      <section>
        <DimensionFilters filter={bar.query.filter} onChange={bar.setFilter} />
      </section>
      {#if bar.tags.length > 0}
        <section>
          <h3>{$t('tags')}</h3>
          {#if bar.tags.length > TAGS_SHOWN}
            <input
              type="search"
              class="fl2-bd-find"
              placeholder={$t('frameleaf_rules_find_tag')}
              aria-label={$t('frameleaf_rules_find_tag')}
              autocomplete="off"
              bind:value={typed}
            />
          {/if}
          <div class="fl2-chips" role="group" aria-label={$t('tags')}>
            {#each tags as tag (tag.id)}
              {@render chip(bar.tag?.id === tag.id, tag.value, () => bar.setTag(bar.tag?.id === tag.id ? null : tag))}
            {/each}
          </div>
        </section>
      {/if}
      <section>
        <h3>{$t('frameleaf_boards_rating')}</h3>
        <div class="fl2-chips" role="group" aria-label={$t('frameleaf_boards_rating')}>
          {#each [3, 4, 5] as stars (stars)}
            {@render chip(
              bar.rating === stars,
              $t('frameleaf_boards_rating_at_least', { values: { count: stars } }),
              () => bar.setRating(bar.rating === stars ? 0 : stars),
            )}
          {/each}
          {@render chip(bar.rating === -1, $t('frameleaf_search_rating_rejected'), () =>
            bar.setRating(bar.rating === -1 ? 0 : -1),
          )}
        </div>
      </section>
      {#if bar.narrowed}
        <section class="fl2-bd-filter-foot">
          <button type="button" onclick={() => run(bar.save)}>
            <Icon icon={mdiContentSaveOutline} size="18" aria-hidden />{$t('frameleaf_boards_save_smart')}
          </button>
        </section>
      {/if}
    </div>
  </BarPopover>

  {#if look.isAdvanced}
    <label class="fl2-tool fl2-sort" title={$t('frameleaf_library_sort')}>
      <Icon icon={mdiSort} size="18" aria-hidden />
      <select
        aria-label={$t('frameleaf_library_sort')}
        value={bar.sort}
        disabled={bar.query.mode === 'smart'}
        onchange={(event) => bar.setSort(event.currentTarget.value)}
      >
        {@render sortOptions()}
      </select>
    </label>
  {/if}

  <BarPopover label={$t('view')} name={$t('frameleaf_boards_view_options')} icon={mdiEyeOutline} bind:open={viewOpen}>
    <div class="fl2-bd-view">
      {#if !look.isAdvanced}
        <label class="fl2-view-row">
          <span>{$t('frameleaf_library_sort')}</span>
          <select
            value={bar.sort}
            disabled={bar.query.mode === 'smart'}
            onchange={(event) => bar.setSort(event.currentTarget.value)}
          >
            {@render sortOptions()}
          </select>
        </label>
      {/if}
      <div class="fl2-chips" role="group" aria-label={$t('frameleaf_boards_layout')}>
        {@render chip(
          boardsView.layout === 'board',
          $t('frameleaf_boards_layout_board'),
          () => (boardsView.layout = 'board'),
        )}
        {@render chip(
          boardsView.layout === 'grid',
          $t('frameleaf_boards_layout_grid'),
          () => (boardsView.layout = 'grid'),
        )}
      </div>
      <p>{$t('frameleaf_boards_layout_hint')}</p>
      <label class="fl2-view-row">
        <span>{$t('frameleaf_library_thumbnail_size')}</span>
        <input
          type="range"
          min={THUMBNAIL_SIZE_MIN}
          max={THUMBNAIL_SIZE_MAX}
          step={THUMBNAIL_SIZE_STEP}
          value={bar.thumbnailSize}
          oninput={(event) => (bar.thumbnailSize = Number(event.currentTarget.value))}
        />
      </label>
      <label class="fl2-view-row">
        <span>{$t('frameleaf_library_show_file_names')}</span>
        <input
          type="checkbox"
          checked={bar.showFileNames}
          onchange={(event) => (bar.showFileNames = event.currentTarget.checked)}
        />
      </label>
      {#if look.isAdvanced}
        <label class="fl2-view-row">
          <span>{$t('frameleaf_boards2_show_stars')}</span>
          <input type="checkbox" bind:checked={boardsView.stars} />
        </label>
      {/if}
      <button type="button" class="fl2-view-row" disabled={!bar.select} onclick={() => run(bar.select!)}>
        <span>{$t('select')}</span>
        <Icon icon={mdiCheckboxMultipleMarkedOutline} size="18" aria-hidden />
      </button>
    </div>
  </BarPopover>
</div>
