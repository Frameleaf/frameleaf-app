<script lang="ts">
  import AlbumMark from '$lib/components/frameleaf/AlbumMark.svelte';
  import InlineError from '$lib/components/frameleaf/InlineError.svelte';
  import ListSkeleton from '$lib/components/frameleaf/ListSkeleton.svelte';
  import BulkFormDialog from '$lib/components/frameleaf/BulkFormDialog.svelte';
  import {
    albumTargetRows,
    buildAlbumTargets,
    countAlbumTargets,
    flattenAlbumTargets,
    searchAlbumTargets,
    withoutAlbumTargets,
    type AlbumTarget,
  } from '$lib/frameleaf/album-targets';
  import { albumAncestorNames } from '$lib/frameleaf/album-tree';
  import type { BulkPayload } from '$lib/frameleaf/bulk-operations';
  import { authManager } from '$lib/managers/auth-manager.svelte';
  import { eventManager } from '$lib/managers/event-manager.svelte';
  import { getAssetMediaUrl } from '$lib/utils';
  import { handleError } from '$lib/utils/handle-error';
  import { onMount, onDestroy, tick } from 'svelte';
  import { onLibraryAccessChange } from '$lib/frameleaf/library-access';
  import { railSession } from '$lib/frameleaf/rail-session.svelte';
  import { AlbumKind, createAlbum, getRecentlyAddedAlbums, LibraryScope, LibraryViewScope } from '@frameleaf/sdk';
  import { Icon } from '@frameleaf/ui';
  import { mdiMagnify, mdiPlus } from '@mdi/js';
  import { t } from '$lib/frameleaf/boards-words';

  /**
   * Add to album. The dialog reads its own destinations (every album and shared space the signed-in
   * user owns or edits, from the list the sidebar keeps, read again behind it), so it works the same
   * from every view — Photos, search, the Locked folder, people, pets, spaces, an album — with nothing passed in. Albums are
   * what photos go into; a collection only heads the albums inside it (one level deep) and is never
   * a destination itself; shared spaces stay at the top level. A long list opens a page at a time.
   *
   * Each album and collection shows its own icon in its own colour (README point 22), and a search
   * result says where it lives ("Brand › Spring"), as every Boards picker does.
   *
   * Several albums can be ticked, and a typed name that doesn't exist becomes a new album. New albums
   * are only made on Add, so Cancel never leaves an empty one behind. "Used lately" leads the list:
   * the five albums this account itself last added to (FL-1814; the server keeps that record, so it
   * follows the person between devices and never shows anyone else's adds).
   *
   * FL-846 Move to album (`moveFrom`): the same picker, choosing one album. The items leave `moveFrom`
   * and go into it; shared spaces and the album itself are not offered, and no album is made here.
   */
  const PAGE = 60;
  const RECENT_ALBUMS = 5;
  /** How long the list waits for "Used lately"; an answer after that is left out, so rows never move under a click. */
  const RECENT_WAIT_MS = 400;

  const sameName = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase();

  let {
    count,
    open = $bindable(true),
    onSubmit,
    onClosed,
    libraryScope,
    moveFrom,
  }: {
    count: number;
    /** FL-846: move out of this album instead of adding; one album is chosen. */
    moveFrom?: string;
    libraryScope?: LibraryViewScope;
    open?: boolean;
    /** Giving false keeps the dialog open with its choices, for a retry. */
    onSubmit: (payload: BulkPayload) => void | Promise<boolean>;
    onClosed?: () => void;
  } = $props();

  /** The album list the targets are built from, for each row's icon, colour and path. */
  const albums = $derived(railSession.albums[libraryScope ?? '']?.records ?? []);
  const directory = $derived(
    buildAlbumTargets(
      moveFrom ? albums.filter((album) => album.id !== moveFrom && album.kind !== AlbumKind.Space) : albums,
      authManager.user.id,
      $t('unnamed_album'),
    ),
  );
  const byId = $derived(new Map(albums.map((album) => [album.id, album])));
  let status = $state<'loading' | 'ready' | 'failed'>('loading');
  let query = $state('');
  let chosen = $state<string[]>([]);
  /** Names of albums to create when Add is pressed. */
  let drafts = $state<string[]>([]);
  /** Read once per load, so rows don't move while someone is ticking them. */
  let recentIds = $state<string[]>([]);
  let limit = $state(PAGE);
  let searchInput: HTMLInputElement | undefined = $state();

  /** Best effort: the picker works the same, without "Used lately", if this can't be read. */
  const loadRecentIds = async () => {
    try {
      const { usedAlbumIds, albumIds } = await getRecentlyAddedAlbums(libraryScope ? { libraryScope } : {});
      // Until this account has added something since the record began, the albums that recently
      // received items stand in, so nobody opens an empty "Used lately" after the update.
      return usedAlbumIds.length > 0 ? usedAlbumIds : albumIds;
    } catch {
      return [];
    }
  };
  let generation = 0;
  onDestroy(() => generation++);
  const load = async () => {
    const version = ++generation;
    const current = authManager.captureSession();
    status = 'loading';
    try {
      const lately = Promise.race([
        loadRecentIds(),
        new Promise<string[]>((resolve) => setTimeout(() => resolve([]), RECENT_WAIT_MS)),
      ]);
      // Albums already kept are shown at once; the read behind them brings what changed.
      const [recent] = await Promise.all([lately, railSession.loadAlbums(libraryScope, { refresh: true })]);
      if (!current() || version !== generation) {
        return;
      }
      recentIds = recent;
      status = 'ready';
    } catch {
      if (!current() || version !== generation) {
        return;
      }
      status = 'failed';
    }
  };

  // Try again unmounts its own button; the cursor goes back to the search field (pickers focus their field).
  const retry = async () => {
    const reading = load();
    await tick();
    searchInput?.focus();
    await reading;
  };

  onMount(() => {
    void load();
    return onLibraryAccessChange(() => {
      generation++;
      asked.clear();
      recentIds = [];
      chosen = [];
      drafts = [];
      if (authManager.authenticated) {
        void load();
      } else {
        status = 'failed';
      }
    }, authManager.user.id);
  });

  const onSearch = () => {
    limit = PAGE;
  };

  let searching = $derived(query.trim().length > 0);
  let matches = $derived(searchAlbumTargets(directory, query));
  const targets = $derived(flattenAlbumTargets(directory));
  const recent = $derived.by(() => {
    const byTargetId = new Map(targets.map((target) => [target.id, target]));
    return recentIds.flatMap((id) => byTargetId.get(id) ?? []).slice(0, RECENT_ALBUMS);
  });
  const pathOf = (id: string) => albumAncestorNames(byId, id, $t('unnamed_album')).join(' › ');
  let page = $derived(
    albumTargetRows(searching ? matches : withoutAlbumTargets(directory, new Set(recent.map(({ id }) => id))), limit),
  );
  /** Covers are read for the rows on screen only, once per opening. Not state: nothing draws from it. */
  const asked = new Set<string>();
  $effect(() => {
    if (status !== 'ready') {
      return;
    }
    const rows = [...recent, ...page.rows.flatMap((row) => (row.type === 'target' ? [row.target] : []))];
    const ids = rows.map(({ id }) => id).filter((id) => !asked.has(id));
    // Typing changes the rows with every letter: ask once it pauses.
    const timer = setTimeout(() => {
      for (const id of ids) {
        asked.add(id);
      }
      void railSession.loadCovers(ids);
    }, 100);
    return () => clearTimeout(timer);
  });
  let albumTotal = $derived(countAlbumTargets(directory));
  // FL-1810: a failed read is said once, in place of the list; the line under it is for "no albums".
  let preview = $derived(status === 'ready' && albumTotal === 0 ? $t('frameleaf_bulk_album_none') : undefined);

  const typed = $derived(query.trim());
  const exact = $derived(typed ? targets.find((target) => sameName(target.name, typed)) : undefined);
  const canCreate = $derived(
    !moveFrom && status === 'ready' && !!typed && !exact && drafts.every((name) => !sameName(name, typed)),
  );
  const sourceName = $derived(moveFrom ? byId.get(moveFrom)?.albumName || $t('unnamed_album') : '');
  const shownDrafts = $derived(drafts.filter((name) => name.toLowerCase().includes(typed.toLowerCase())));
  const total = $derived(chosen.length + drafts.length);
  const chosenNames = $derived([...targets.filter(({ id }) => chosen.includes(id)).map(({ name }) => name), ...drafts]);

  const toggle = (id: string) => {
    if (moveFrom) {
      chosen = [id];
      return;
    }
    chosen = chosen.includes(id) ? chosen.filter((item) => item !== id) : [...chosen, id];
  };
  const addDraft = () => {
    drafts = [...drafts, typed];
    query = '';
    limit = PAGE;
  };
  const onSearchKeydown = (event: KeyboardEvent & { currentTarget: HTMLInputElement }) => {
    if (event.key !== 'Enter') {
      return;
    }
    event.preventDefault();
    if (!typed) {
      event.currentTarget.form?.requestSubmit();
    } else if (canCreate) {
      addDraft();
    } else if (exact) {
      toggle(exact.id);
      query = '';
    }
  };

  /** Albums made by this dialog, whose rows may not have loaded yet. */
  const createdNames: Record<string, string> = {};
  const send = () =>
    onSubmit(
      moveFrom
        ? {
            albumId: moveFrom,
            targetAlbumId: chosen[0],
            albumNames: Object.fromEntries(
              targets.filter(({ id }) => id === chosen[0]).map(({ id, name }) => [id, name]),
            ),
          }
        : chosen.length === 1
          ? { albumId: chosen[0] }
          : {
              albumId: chosen[0],
              albumIds: chosen,
              albumNames: { ...Object.fromEntries(targets.map(({ id, name }) => [id, name])), ...createdNames },
            },
    );

  /** Makes the new albums, then adds. A failure keeps the dialog open, and a retry won't remake any album. */
  const createThenSend = async () => {
    const current = authManager.captureSession();
    const scope = libraryScope === LibraryViewScope.Design ? { libraryScope: LibraryScope.Design } : {};
    const creating = drafts.length > 0;
    try {
      for (const albumName of drafts) {
        // Cancel stops here: nothing further is created or added.
        if (!open) {
          return false;
        }
        const album = await createAlbum({ createAlbumDto: { albumName, ...scope } });
        if (!current()) {
          return false;
        }
        eventManager.emit('AlbumCreate', album);
        drafts = drafts.filter((name) => name !== albumName);
        createdNames[album.id] = albumName;
        chosen = [...chosen, album.id];
      }
    } catch (error) {
      handleError(error, $t('errors.failed_to_create_album'));
      void load();
      return false;
    }
    if (!open) {
      return false;
    }
    if ((await send()) === false) {
      // The albums just made need rows, so they stay ticked and visible for the retry.
      if (creating) {
        void load();
      }
      return false;
    }
    return true;
  };
</script>

{#snippet targetRow(target: AlbumTarget, nested: boolean, path: string)}
  {@const album = byId.get(target.id)}
  {@const cover = railSession.covers.get(target.id)}
  <li class:nested>
    <label class="row">
      <input
        type={moveFrom ? 'radio' : 'checkbox'}
        name={moveFrom ? 'move-target' : undefined}
        checked={chosen.includes(target.id)}
        onchange={() => toggle(target.id)}
      />
      {#if cover}
        <img class="thumb" src={getAssetMediaUrl({ id: cover })} alt="" loading="lazy" />
      {:else}
        <span class="thumb">
          <AlbumMark icon={album?.icon} color={album?.color} kind={album?.kind ?? target.kind} size="18" />
        </span>
      {/if}
      <span class="target">
        {#if path}<small class="path">{path}</small>{/if}
        <span class="name">{target.name}</span>
      </span>
      {#if target.kind === 'space'}<em>{$t('frameleaf_bulk_album_space')}</em>{/if}
      <small>{target.count}</small>
    </label>
  </li>
{/snippet}

<BulkFormDialog
  bind:open
  title={moveFrom ? $t('frameleaf_bulk_move_to_album_title', { values: { count } }) : $t('frameleaf_bulk_add_to_album')}
  submitLabel={moveFrom
    ? $t('frameleaf_bulk_move_to_album_apply', { values: { count } })
    : total > 1
      ? $t('frameleaf_bulk_add_to_albums_apply', { values: { count, albums: total } })
      : $t('frameleaf_bulk_add_to_album_apply', { values: { count } })}
  valid={total > 0}
  {preview}
  waitForSubmit
  onSubmit={createThenSend}
  {onClosed}
>
  <label class="search">
    <Icon icon={mdiMagnify} size="18" aria-hidden={true} />
    <!-- Stays enabled while albums load: a disabled field can't take the cursor when the dialog opens. -->
    <input
      type="search"
      bind:value={query}
      bind:this={searchInput}
      oninput={onSearch}
      onkeydown={onSearchKeydown}
      placeholder={moveFrom ? $t('frameleaf_album_merge_search') : $t('frameleaf_bulk_album_search_or_new')}
      aria-label={moveFrom ? $t('frameleaf_album_merge_search') : $t('frameleaf_bulk_album_search_or_new')}
      autocomplete="off"
      disabled={status === 'failed'}
      data-initial-focus
    />
  </label>
  <ul>
    {#if status === 'loading'}
      <li class="empty"><ListSkeleton rows={3} /></li>
    {:else if status === 'failed'}
      <li class="empty">
        <InlineError compact message={$t('frameleaf_bulk_album_load_failed')} onRetry={retry} />
      </li>
    {:else}
      {#if canCreate}
        <li>
          <button type="button" class="row create" onclick={addDraft}>
            <span class="thumb"><Icon icon={mdiPlus} size="18" aria-hidden={true} /></span>
            <span class="name">{$t('frameleaf_bulk_album_new', { values: { name: typed } })}</span>
          </button>
        </li>
      {:else if !typed && !moveFrom}
        <!-- FL-1814: New album is always offered, as the approved picker does; it asks for the name in the search field. -->
        <li>
          <button type="button" class="row create" onclick={() => searchInput?.focus()}>
            <span class="thumb"><Icon icon={mdiPlus} size="18" aria-hidden={true} /></span>
            <span class="name">{$t('new_album')}</span>
          </button>
        </li>
      {/if}
      {#each shownDrafts as name (name)}
        <li>
          <label class="row">
            <input type="checkbox" checked onchange={() => (drafts = drafts.filter((item) => item !== name))} />
            <span class="thumb"><Icon icon={mdiPlus} size="18" aria-hidden={true} /></span>
            <span class="target"><span class="name">{name}</span></span>
            <small>{$t('frameleaf_bulk_album_new_label')}</small>
          </label>
        </li>
      {/each}
      {#if !searching && recent.length > 0}
        <li class="group"><span>{$t('frameleaf_album_picker_used_lately')}</span></li>
        {#each recent as target (target.id)}
          {@render targetRow(target, false, '')}
        {/each}
        {#if page.rows.length > 0}
          <li class="group"><span>{$t('all_albums')}</span></li>
        {/if}
      {/if}
      {#each page.rows as row (row.type === 'collection' ? `collection:${row.id}` : row.target.id)}
        {#if row.type === 'collection'}
          {@const collection = byId.get(row.id)}
          <li class="group">
            <AlbumMark icon={collection?.icon} color={collection?.color} kind={collection?.kind} size="14" />
            <span>{row.name}</span>
          </li>
        {:else}
          {@render targetRow(row.target, row.nested, searching ? pathOf(row.target.id) : '')}
        {/if}
      {:else}
        {#if albumTotal > 0 && searching && !canCreate && shownDrafts.length === 0}
          <li class="empty">{$t('frameleaf_bulk_album_no_matches')}</li>
        {/if}
      {/each}
      {#if page.hasMore}
        <li class="empty">
          <button type="button" class="more" onclick={() => (limit += PAGE)}>
            {$t('frameleaf_bulk_album_show_more')}
          </button>
        </li>
      {/if}
    {/if}
  </ul>
  <p class="summary" aria-live="polite">
    {#if moveFrom}
      {total > 0
        ? $t('frameleaf_bulk_move_to_album_summary', { values: { from: sourceName, to: chosenNames[0] } })
        : $t('frameleaf_bulk_move_to_album_choose')}
    {:else}
      {total > 0
        ? $t('frameleaf_bulk_album_adding_to', { values: { names: chosenNames.join(', ') } })
        : $t('frameleaf_bulk_album_choose')}
    {/if}
  </p>
</BulkFormDialog>

<style>
  .search {
    display: flex;
    align-items: center;
    gap: 0.5rem;
    padding: 0 0.75rem;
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
    min-height: 40px;
    padding: 0;
    border: 0;
    outline: none;
    background: transparent;
    color: var(--fl-text);
    font: inherit;
  }
  ul {
    display: grid;
    align-content: start;
    gap: var(--fl-space-half);
    list-style: none;
    margin: 0;
    padding: var(--fl-space-1);
    height: min(40dvh, 18rem);
    overflow: auto;
    border: 1px solid var(--fl-border);
    border-radius: var(--fl-radius);
  }
  li :global(.row) {
    display: flex;
    align-items: center;
    gap: 0.75rem;
    width: 100%;
    min-width: 0;
    min-height: 48px;
    padding: var(--fl-space-1) 0.75rem;
    border: 0;
    border-radius: var(--fl-radius);
    background: none;
    color: var(--fl-text);
    font: inherit;
    font-size: 0.875rem;
    text-align: start;
    cursor: pointer;
  }
  li :global(.row:hover),
  li :global(.row:has(input:checked)) {
    background: var(--fl-raised);
  }
  li.nested :global(.row) {
    padding-inline-start: 1.5rem;
  }
  li :global(.row input) {
    flex-shrink: 0;
    width: 18px;
    height: 18px;
    margin: 0;
    padding: 0;
    accent-color: var(--fl-accent);
  }
  .create {
    color: var(--fl-accent);
  }
  .thumb {
    display: inline-flex;
    flex-shrink: 0;
    align-items: center;
    justify-content: center;
    box-sizing: border-box;
    width: 36px;
    height: 36px;
    border: 1px solid var(--fl-border);
    border-radius: var(--fl-radius);
    background: var(--fl-raised);
    object-fit: cover;
  }
  .group {
    display: flex;
    align-items: center;
    gap: 0.375rem;
    color: var(--fl-muted);
    font-size: 0.75rem;
    font-weight: 600;
    padding: 0.75rem 0.75rem 0.25rem;
  }
  .target {
    display: flex;
    flex: 1;
    flex-direction: column;
    min-width: 0;
  }
  .name,
  .path {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .create .name {
    flex: 1;
    min-width: 0;
  }
  .path {
    margin: 0;
    color: var(--fl-muted);
    font-size: 0.7rem;
  }
  li :global(.row:focus-visible),
  li :global(.row:has(input:focus-visible)) {
    outline: 2px solid var(--fl-accent);
    outline-offset: -2px;
  }
  em {
    color: var(--fl-muted);
    font-size: 0.7rem;
    font-style: normal;
  }
  label > small {
    flex-shrink: 0;
    margin-inline-start: auto;
    color: var(--fl-muted);
    font-size: 0.75rem;
  }
  .empty {
    color: var(--fl-muted);
    font-size: 0.75rem;
    padding: 0.4rem 0.6rem;
  }
  .more {
    background: none;
    border: none;
    padding: 0;
    color: var(--fl-accent);
    font: inherit;
    cursor: pointer;
  }
  .summary {
    margin: 0;
    overflow: hidden;
    color: var(--fl-muted);
    font-size: 0.75rem;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
</style>
