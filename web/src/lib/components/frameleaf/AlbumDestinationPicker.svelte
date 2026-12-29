<script lang="ts">
  import AlbumMark from '$lib/components/frameleaf/AlbumMark.svelte';
  import {
    albumAncestorNames,
    albumPickerTree,
    searchAlbums,
    type AlbumPickerNode,
    type AnyAlbum,
  } from '$lib/frameleaf/album-tree';
  import { LibraryScope } from '@frameleaf/sdk';
  import MoreRows, { rowPage } from '$lib/components/frameleaf/MoreRows.svelte';
  import { Icon } from '@frameleaf/ui';
  import { mdiChevronRight, mdiFolderHomeOutline, mdiMagnify } from '@mdi/js';
  import { untrack } from 'svelte';
  import { SvelteSet } from 'svelte/reactivity';
  import { t } from '$lib/frameleaf/boards-words';

  /**
   * Where something goes (prototype `DestinationPicker`): a search field over a nested tree of
   * albums and collections, each in its own icon and colour. While searching, matches are listed
   * flat with the path above them. A destination that may not be chosen stays visible, disabled,
   * with the reason written under it (moving a collection into itself or anything inside it).
   *
   * Every choice is a native radio in one group, so arrow keys move through the visible rows and
   * the expand buttons sit beside them in the tab order.
   */
  interface Props {
    albums: AnyAlbum[];
    value: string | null;
    onChange: (id: string | null) => void;
    /** Offer "Top level" (null) as the first choice, as moving and creating do. */
    allowTop?: boolean;
    topLabel?: string;
    /** Why an album may not be chosen, or null when it may. */
    refusal?: (album: AnyAlbum) => string | null;
    name?: string;
    label?: string;
    /** These are Boards collections. Told by the albums themselves unless there may be none yet. */
    boards?: boolean;
    /**
     * Large libraries: before anything is typed, list only this many most recently changed albums
     * (and the current choice) instead of the whole tree; typing searches every album.
     */
    recent?: number;
  }

  /** Search results drawn at once; typing more narrows them. */
  const RESULT_LIMIT = 50;
  /** Top-level rows drawn so far; more are drawn as the end is scrolled near. */
  let rootLimit = $state(rowPage());

  let {
    albums,
    value,
    onChange,
    allowTop = false,
    topLabel,
    refusal = () => null,
    name = 'album-destination',
    label,
    boards: inBoards,
    recent,
  }: Props = $props();

  let query = $state('');
  /** Boards files things in collections; everywhere else these are albums (FL-2121). */
  const boards = $derived(
    inBoards ?? albums.some((album) => 'libraryScope' in album && album.libraryScope === LibraryScope.Design),
  );
  const searchLabel = $derived(
    boards ? $t('frameleaf_boards_find_collection') : $t('frameleaf_album_cleanup_find_album'),
  );
  const byId = $derived(new Map(albums.map((album) => [album.id, album])));
  const parentIds = $derived(new Set(albums.map(({ parentId }) => parentId)));
  const tree = $derived(recent ? [] : albumPickerTree(albums));
  const searching = $derived(query.trim().length > 0);
  const allMatches = $derived(searching ? searchAlbums(albums, query) : []);
  const matches = $derived(allMatches.slice(0, RESULT_LIMIT));
  /** The current choice first, then the most recently changed albums. */
  const recentAlbums = $derived.by(() => {
    if (!recent) {
      return [];
    }
    const current = value ? byId.get(value) : undefined;
    const latest = albums
      .filter(({ id }) => id !== current?.id)
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
      .slice(0, recent);
    return current ? [current, ...latest] : latest;
  });

  /** Open by default: the top level, and every collection above the current choice. */
  const open = new SvelteSet<string>();
  $effect(() => {
    const roots = tree;
    const current = value;
    untrack(() => {
      for (const root of roots) {
        open.add(root.album.id);
      }
      let parentId = current ? byId.get(current)?.parentId : undefined;
      const seen = new Set<string>();
      while (parentId && !seen.has(parentId)) {
        seen.add(parentId);
        open.add(parentId);
        parentId = byId.get(parentId)?.parentId;
      }
    });
  });
  const toggle = (id: string) => (open.has(id) ? open.delete(id) : open.add(id));
  const unnamed = $derived($t('unnamed_album'));
</script>

{#snippet choice(album: AnyAlbum, hasChildren: boolean, path: string[] | null)}
  {@const reason = refusal(album)}
  <label class="row" class:chosen={value === album.id} class:blocked={!!reason}>
    <input
      type="radio"
      {name}
      checked={value === album.id}
      disabled={!!reason}
      aria-describedby={reason ? `${name}-why-${album.id}` : undefined}
      onchange={() => onChange(album.id)}
    />
    <AlbumMark icon={album.icon} color={album.color} kind={album.kind} {hasChildren} size="18" />
    <span class="text">
      {#if path && path.length > 0}<small class="path">{path.join(' › ')}</small>{/if}
      <span class="name">{album.albumName || unnamed}</span>
      {#if reason}<small class="why" id="{name}-why-{album.id}">{reason}</small>{/if}
    </span>
    <small class="count">{album.assetCount}</small>
  </label>
{/snippet}

{#snippet branch(nodes: AlbumPickerNode[], level: number)}
  <ul class="tree" role={level === 0 ? undefined : 'group'}>
    {#each level === 0 ? nodes.slice(0, rootLimit) : nodes as node (node.album.id)}
      {@const hasChildren = node.children.length > 0}
      {@const expanded = open.has(node.album.id)}
      <li style="--level: {level}">
        <div class="line">
          {#if hasChildren}
            <button
              type="button"
              class="twisty"
              class:expanded
              aria-expanded={expanded}
              aria-label={$t(expanded ? 'frameleaf_rail_collapse_collection' : 'frameleaf_rail_expand_collection', {
                values: { name: node.album.albumName || unnamed },
              })}
              onclick={() => toggle(node.album.id)}
            >
              <Icon icon={mdiChevronRight} size="16" aria-hidden={true} />
            </button>
          {:else}
            <span class="twisty" aria-hidden="true"></span>
          {/if}
          {@render choice(node.album, hasChildren, null)}
        </div>
        {#if hasChildren && expanded}
          {@render branch(node.children, level + 1)}
        {/if}
      </li>
    {/each}
    {#if level === 0 && nodes.length > rootLimit}
      {#key rootLimit}<MoreRows onNear={() => (rootLimit += rowPage())} />{/key}
    {/if}
  </ul>
{/snippet}

<div class="picker">
  <label class="search">
    <Icon icon={mdiMagnify} size="16" aria-hidden={true} />
    <input type="search" bind:value={query} placeholder={searchLabel} aria-label={searchLabel} autocomplete="off" />
  </label>
  <fieldset class="list">
    <legend class="sr-only">{label ?? $t('frameleaf_albums_move_to')}</legend>
    {#if allowTop && !searching}
      <!-- "Top level" sits flush (prototype .pro-tree-row.top): it has no twisty column. -->
      <div class="line">
        <label class="row" class:chosen={value === null}>
          <input type="radio" {name} checked={value === null} onchange={() => onChange(null)} />
          <span class="top-icon" aria-hidden="true"><Icon icon={mdiFolderHomeOutline} size="18" /></span>
          <span class="text"><span class="name">{topLabel ?? $t('frameleaf_albums_no_collection')}</span></span>
        </label>
      </div>
    {/if}
    {#snippet flat(list: AnyAlbum[])}
      <ul class="tree">
        {#each list as album (album.id)}
          <li>
            {@render choice(album, parentIds.has(album.id), albumAncestorNames(byId, album.id, unnamed))}
          </li>
        {/each}
      </ul>
    {/snippet}
    {#if searching}
      {#if matches.length > 0}
        {@render flat(matches)}
        {#if allMatches.length > matches.length}
          <p class="empty" role="status">
            {$t('frameleaf_albums_picker_more', { values: { count: allMatches.length - matches.length } })}
          </p>
        {/if}
      {:else}
        <p class="empty" role="status">
          {boards ? $t('frameleaf_boards_no_collection_called', { values: { query } }) : $t('album_search_not_found')}
        </p>
      {/if}
    {:else if recent && recentAlbums.length > 0}
      <p class="hint">{$t('frameleaf_albums_picker_recent')}</p>
      {@render flat(recentAlbums)}
    {:else if tree.length > 0}
      {@render branch(tree, 0)}
    {:else}
      <p class="empty">
        <!-- FL-2324: Boards lists only its own collections, so it never speaks of albums. -->
        {boards ? $t('frameleaf_boards_no_other_collections') : $t('frameleaf_albums_move_no_collections')}
      </p>
    {/if}
  </fieldset>
</div>

<style>
  .picker {
    display: flex;
    flex-direction: column;
    gap: var(--fl-space-2);
    min-width: 0;
  }
  .search {
    display: flex;
    align-items: center;
    gap: 0.5rem;
    padding: 0 var(--fl-space-3);
    border: 1px solid var(--fl-border);
    border-radius: var(--fl-radius);
    background: var(--fl-raised);
    color: var(--fl-muted);
  }
  .search:focus-within {
    outline: 2px solid var(--fl-accent);
    outline-offset: 1px;
  }
  .search input {
    flex: 1;
    min-width: 0;
    min-height: 36px;
    border: 0;
    background: transparent;
    color: var(--fl-text);
    font: inherit;
    outline: none;
  }
  .list {
    margin: 0;
    padding: var(--fl-space-1);
    min-width: 0;
    max-height: min(45dvh, 22rem);
    overflow-y: auto;
    border: 1px solid var(--fl-border);
    border-radius: var(--fl-radius);
  }
  .tree {
    margin: 0;
    padding: 0;
    list-style: none;
  }
  .tree .tree {
    margin-inline-start: var(--fl-space-4);
  }
  .line {
    display: flex;
    align-items: center;
    gap: var(--fl-space-half);
  }
  .twisty {
    display: inline-flex;
    flex-shrink: 0;
    align-items: center;
    justify-content: center;
    width: 28px;
    height: 28px;
    padding: 0;
    border: 0;
    border-radius: var(--fl-radius);
    background: none;
    color: var(--fl-muted);
    cursor: pointer;
  }
  .twisty :global(svg) {
    transition: transform var(--fl-motion-fast, 120ms) var(--fl-ease, ease);
  }
  .twisty.expanded :global(svg) {
    transform: rotate(90deg);
  }
  .twisty:focus-visible {
    outline: 2px solid var(--fl-accent);
    outline-offset: 1px;
  }
  .row {
    position: relative;
    display: flex;
    flex: 1;
    align-items: center;
    gap: 0.5rem;
    min-width: 0;
    min-height: 40px;
    padding: var(--fl-space-1) var(--fl-space-2);
    border-radius: var(--fl-radius);
    color: var(--fl-text);
    font-size: 0.875rem;
    cursor: pointer;
  }
  .row:hover:not(.blocked) {
    background: var(--fl-raised);
  }
  .row.chosen {
    background: var(--fl-accent-soft, var(--fl-raised));
    box-shadow: inset 2px 0 0 var(--fl-accent);
  }
  .row.blocked {
    cursor: not-allowed;
    color: var(--fl-muted);
  }
  .row input {
    position: absolute;
    inset: 0;
    width: 100%;
    height: 100%;
    margin: 0;
    opacity: 0;
    cursor: inherit;
  }
  .row:has(input:focus-visible) {
    outline: 2px solid var(--fl-accent);
    outline-offset: -2px;
  }
  .top-icon {
    display: inline-flex;
    color: var(--fl-muted);
  }
  .text {
    display: flex;
    flex: 1;
    flex-direction: column;
    min-width: 0;
  }
  .name {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .path,
  .why,
  .count {
    color: var(--fl-muted);
    font-size: 0.75rem;
  }
  .path {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .count {
    flex-shrink: 0;
  }
  .hint {
    margin: 0;
    padding: 0.5rem 0.5rem 0.25rem;
    color: var(--fl-muted);
    font-size: 0.75rem;
  }
  .empty {
    margin: 0;
    padding: 0.5rem;
    color: var(--fl-muted);
    font-size: 0.875rem;
  }
  .sr-only {
    position: absolute;
    width: 1px;
    height: 1px;
    overflow: hidden;
    clip: rect(0 0 0 0);
    white-space: nowrap;
  }
</style>
