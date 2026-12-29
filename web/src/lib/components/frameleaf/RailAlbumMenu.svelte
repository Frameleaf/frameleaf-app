<script lang="ts">
  import { goto } from '$app/navigation';
  import type AlbumActions from '$lib/components/frameleaf/AlbumActions.svelte';
  import Menu from '$lib/components/frameleaf/Menu.svelte';
  import MenuItem from '$lib/components/frameleaf/MenuItem.svelte';
  import { boards2 } from '$lib/frameleaf/boards2.svelte';
  import { canEdit, canMerge, canTransfer, isOwner } from '$lib/frameleaf/album-directory';
  import { look } from '$lib/frameleaf/look.svelte';
  import { workspaceHref } from '$lib/frameleaf/search-context';
  import { pendingPins, togglePinned } from '$lib/frameleaf/pinned-albums';
  import { authManager } from '$lib/managers/auth-manager.svelte';
  import { Route } from '$lib/route';
  import { handleDownloadAlbum } from '$lib/services/album.service';
  import { handleError } from '$lib/utils/handle-error';
  import { openFileUploadDialog } from '$lib/utils/file-uploader';
  import {
    AlbumKind,
    getAlbumInfo,
    type AlbumRailItemDto,
    type AlbumResponseDto,
    LibraryViewScope,
    SidebarSection,
  } from '@frameleaf/sdk';
  import { Icon } from '@frameleaf/ui';
  import {
    mdiAccountGroupOutline,
    mdiAccountMultipleOutline,
    mdiAccountPlusOutline,
    mdiAccountSwitchOutline,
    mdiArrowCollapseUp,
    mdiArrowDown,
    mdiArrowUp,
    mdiAutoFix,
    mdiCallMerge,
    mdiDeleteOutline,
    mdiDownload,
    mdiFolderMoveOutline,
    mdiFolderMultiplePlusOutline,
    mdiFolderOpenOutline,
    mdiFolderPlusOutline,
    mdiLockOpenVariantOutline,
    mdiLockOutline,
    mdiLogoutVariant,
    mdiPaletteOutline,
    mdiPencilOutline,
    mdiPin,
    mdiPinOff,
    mdiPlus,
    mdiRefresh,
    mdiRenameOutline,
    mdiSortVariant,
    mdiUpload,
  } from '@mdi/js';
  import { untrack } from 'svelte';
  import { t } from '$lib/frameleaf/boards-words';

  /**
   * The sidebar's right-click menu (approved design, 2026-11-04, RailAlbumMenu.jsx): on an album,
   * collection or shared space, the useful commands for it, opened in place through the same
   * dialogs as the Albums page (AlbumActions); on the Albums or Shared spaces heading, what can be
   * created there. Rename happens in the sidebar row itself (`onRename`). The Albums heading and the
   * All albums row also offer "Sort albums…" (FL-2142).
   */
  interface Props {
    /** Every album, collection and space the sidebar shows, from the slim rail list (FL-1796). */
    albums: AlbumRailItemDto[];
    /**
     * The same albums in full (members, links, origin), which the dialogs need. Asked for when a menu
     * opens; a command waits for it.
     */
    fullAlbums: () => Promise<AlbumResponseDto[]>;
    onRename: (id: string) => void;
    onRefresh: () => Promise<void> | void;
    /** The library the sidebar is showing, which a saved order belongs to. */
    libraryScope?: LibraryViewScope;
    /** Moves an album one place up or down in the sidebar; undefined when it cannot go further. */
    step?: (id: string, by: -1 | 1) => (() => void) | undefined;
  }

  let { albums, fullAlbums, onRename, onRefresh, libraryScope, step }: Props = $props();
  let sortOpen = $state(false);

  type Target = { album: AlbumRailItemDto } | { section: 'albums' | 'shared' };
  /** The full albums once read, for the dialogs and for what only they tell (a partner copy cannot merge). */
  let full = $state<AlbumResponseDto[] | null>(null);
  let fullRequest: Promise<AlbumResponseDto[]> | null = null;
  const loadFull = () => {
    fullRequest ??= fullAlbums()
      .then((albums) => (full = albums))
      .catch((error: unknown) => {
        fullRequest = null;
        throw error;
      });
    return fullRequest;
  };
  // A new list from the server means the full albums are read again. What was read stays until the new
  // answer arrives, so a dialog that is open keeps its lists.
  $effect(() => {
    void albums;
    untrack(() => {
      fullRequest = null;
      if (full) {
        void loadFull().catch(() => {});
      }
    });
  });
  let target = $state<Target | null>(null);
  let at = $state<{ x: number; y: number } | null>(null);
  /** Rename edits the sidebar row in place, so a menu opened away from a row leaves it to "Edit details…". */
  let canRename = $state(true);
  let actions: AlbumActions | undefined = $state();
  // The dialogs (and the icon catalogue they read) load the first time a menu opens, not with every page.
  let used = $state(false);
  // A command chosen before they have loaded runs as soon as they are there.
  let pending: ((loaded: AlbumActions) => unknown) | null = null;
  const start = (command: (loaded: AlbumActions) => unknown) => {
    if (actions) {
      void command(actions);
    } else {
      pending = command;
    }
  };
  /** A command on the album the menu is open for: it gets the full album, read first if need be. */
  const runFor = (id: string, command: (loaded: AlbumActions, album: AlbumResponseDto) => unknown) =>
    void loadFull()
      .then((albums) => {
        // An album the full list does not hold yet (just created, or read a moment apart) is read on its own.
        const known = albums.find((candidate) => candidate.id === id);
        return Promise.resolve(known ?? getAlbumInfo({ id })).then((album) =>
          start((loaded) => command(loaded, album)),
        );
      })
      .catch((error: unknown) => handleError(error, $t('errors.frameleaf_unable_to_load_albums')));
  /** A command that needs no album (create), or only the directory the dialogs choose from. */
  const run = (command: (loaded: AlbumActions) => unknown) =>
    void loadFull()
      .catch(() => [])
      .then(() => start(command));
  $effect(() => {
    if (actions && pending) {
      const command = pending;
      pending = null;
      void command(actions);
    }
  });

  const currentUserId = $derived(authManager.user.id);
  // The dialogs choose parents and move targets by `parentId`, so the flat list serves as the directory.
  const tree = $derived({
    collections: [],
    albums: (full ?? []).filter(({ kind }) => kind !== AlbumKind.Space),
    spaces: (full ?? []).filter(({ kind }) => kind === AlbumKind.Space),
  });
  const nameOf = (album: { albumName: string } | undefined) => album?.albumName || $t('unnamed_album');

  /** Opens the menu for the album with this id at the point; false when the sidebar does not know it. */
  export const openFor = (id: string, point: { x: number; y: number }, onRow = true) => {
    const album = albums.find((candidate) => candidate.id === id);
    if (!album) {
      return false;
    }
    target = { album };
    canRename = onRow;
    at = point;
    used = true;
    void loadFull().catch(() => {
      // a command asks again, and says so if it still fails
    });
    return true;
  };
  export const openHeading = (section: 'albums' | 'shared', point: { x: number; y: number }) => {
    target = { section };
    at = point;
    used = true;
    void loadFull().catch(() => {});
  };

  const label = $derived(
    target && 'album' in target
      ? $t('frameleaf_albums_actions_for', { values: { name: nameOf(target.album) } })
      : $t('frameleaf_albums_new'),
  );
</script>

{#snippet arrange(section: SidebarSection)}
  {#if look.shell}
    <div class="menu-separator" role="separator"></div>
    <look.shell.SectionMenuItems {section} />
  {/if}
{/snippet}

<Menu {label} hideTrigger bind:at>
  {#if target && 'album' in target}
    {@const album = target.album}
    {@const owner = isOwner(album, currentUserId)}
    {@const editor = canEdit(album, currentUserId)}
    {@const space = album.kind === AlbumKind.Space}
    {@const parent = album.parentId ? albums.find(({ id }) => id === album.parentId) : undefined}
    {@const hasChildren = albums.some(({ parentId }) => parentId === album.id)}
    {@const isPinned = (
      $pendingPins ??
      (authManager.authenticated ? authManager.preferences.albums.pinned : undefined) ??
      []
    ).includes(album.id)}
    <!-- Each command once, in the order of the look that is on: Frameleaf 2.0 (FL-2481) groups them by what they are for. -->
    {#snippet create()}
      {#if editor && !space}
        <MenuItem onSelect={() => run((loaded) => loaded.create(AlbumKind.Album, album.id))}>
          <Icon icon={mdiPlus} size="18" aria-hidden={true} />
          {boards2.parts && libraryScope === LibraryViewScope.Design
            ? $t('frameleaf_boards_new_collection_inside')
            : $t('frameleaf_albums_new_album_in', { values: { name: nameOf(album) } })}
        </MenuItem>
        {#if album.kind === AlbumKind.Collection}
          <MenuItem onSelect={() => run((loaded) => loaded.create(AlbumKind.Album, album.id, true))}>
            <Icon icon={mdiAutoFix} size="18" aria-hidden={true} />
            {$t('frameleaf_albums_new_smart_in', { values: { name: nameOf(album) } })}
          </MenuItem>
        {/if}
      {/if}
    {/snippet}
    {#snippet rename()}
      {#if editor && canRename}
        <MenuItem onSelect={() => onRename(album.id)}>
          <Icon icon={mdiRenameOutline} size="18" aria-hidden={true} />{$t('rename')}
        </MenuItem>
      {/if}
    {/snippet}
    {#snippet pin()}
      <!-- Unpin where the pin shows: the Albums page hides an empty pinned album, so it could not be unpinned there. -->
      <MenuItem onSelect={() => void togglePinned(album.id)}>
        <Icon icon={isPinned ? mdiPinOff : mdiPin} size="18" aria-hidden={true} />
        {isPinned ? $t('frameleaf_albums_unpin') : $t('frameleaf_albums_pin')}
      </MenuItem>
    {/snippet}
    {#snippet inLibrary()}
      {#if boards2.parts && owner && !space && libraryScope === LibraryViewScope.Design}
        <boards2.parts.BoardsLibraryItem target={{ collectionId: album.id }} name={nameOf(album)} />
      {/if}
    {/snippet}
    {#snippet appearance()}
      {#if editor && !space}
        <MenuItem onSelect={() => runFor(album.id, (loaded, album) => loaded.appearance(album, hasChildren))}>
          <Icon icon={mdiPaletteOutline} size="18" aria-hidden={true} />{$t('frameleaf_album_color_menu')}
        </MenuItem>
      {/if}
    {/snippet}
    {#snippet edit()}
      {#if editor}
        <MenuItem onSelect={() => runFor(album.id, (loaded, album) => loaded.edit(album))}>
          <Icon icon={mdiPencilOutline} size="18" aria-hidden={true} />
          {album.smartRuleId ? $t('frameleaf_albums_edit_rules') : $t('frameleaf_album_edit_details')}
        </MenuItem>
      {/if}
    {/snippet}
    {#snippet move()}
      {#if owner && !space}
        <MenuItem onSelect={() => runFor(album.id, (loaded, album) => loaded.openMove(album))}>
          <Icon icon={mdiFolderMoveOutline} size="18" aria-hidden={true} />{$t('frameleaf_albums_move_to')}
        </MenuItem>
        {@const fullAlbum = full?.find(({ id }) => id === album.id)}
        <!-- Only the full album says whether this is a partner's copy, which cannot merge. Until it is read the
             entry holds its place, so nothing below it moves under the pointer. -->
        {#if fullAlbum ? canMerge(fullAlbum, currentUserId) : album.kind === AlbumKind.Album && !album.isSmart}
          <MenuItem disabled={!fullAlbum} onSelect={() => runFor(album.id, (loaded, album) => loaded.openMerge(album))}>
            <Icon icon={mdiCallMerge} size="18" aria-hidden={true} />{$t('frameleaf_albums_merge_with')}
          </MenuItem>
        {/if}
        {#if parent}
          <MenuItem onSelect={() => runFor(album.id, (loaded, album) => loaded.move(album, null))}>
            <Icon icon={mdiArrowCollapseUp} size="18" aria-hidden={true} />
            {$t('frameleaf_albums_take_out', { values: { name: nameOf(parent) } })}
          </MenuItem>
        {/if}
      {/if}
    {/snippet}
    {#snippet transfer()}
      {#if owner && album.kind !== AlbumKind.Collection && !album.isSmart && !album.isLocked}
        {@const fullAlbum = full?.find(({ id }) => id === album.id)}
        <!-- FL-846: only the full album says whether this is a partner's copy or a rule album, which stay put. -->
        {#if !fullAlbum || canTransfer(fullAlbum, currentUserId)}
          <MenuItem
            disabled={!fullAlbum}
            onSelect={() => runFor(album.id, (loaded, album) => loaded.openTransfer(album))}
          >
            <Icon icon={mdiAccountSwitchOutline} size="18" aria-hidden={true} />{$t('frameleaf_album_transfer_menu')}
          </MenuItem>
        {/if}
      {/if}
    {/snippet}
    {#snippet lock()}
      {#if owner && album.kind === AlbumKind.Album}
        <MenuItem onSelect={() => runFor(album.id, (loaded, album) => loaded.toggleLock(album))}>
          <Icon icon={album.isLocked ? mdiLockOpenVariantOutline : mdiLockOutline} size="18" aria-hidden={true} />
          {album.isLocked ? $t('frameleaf_albums_unlock') : $t('frameleaf_albums_lock')}
        </MenuItem>
      {/if}
    {/snippet}
    {#snippet upload()}
      {#if editor && album.kind === AlbumKind.Album && !album.isSmart}
        <MenuItem onSelect={() => void openFileUploadDialog({ albumId: album.id })}>
          <Icon icon={mdiUpload} size="18" aria-hidden={true} />{$t('frameleaf_albums_upload')}
        </MenuItem>
      {/if}
    {/snippet}
    {#snippet share()}
      {#if space}
        <!-- A space's people are invitations and roles, managed on the space's own Members panel. -->
        <MenuItem onSelect={() => goto(`${Route.viewSharedSpace({ id: album.id })}?panel=members`)}>
          <Icon icon={mdiAccountMultipleOutline} size="18" aria-hidden={true} />{$t('frameleaf_albums_members')}
        </MenuItem>
      {:else}
        <MenuItem onSelect={() => runFor(album.id, (loaded, album) => loaded.share(album))}>
          <Icon icon={owner ? mdiAccountPlusOutline : mdiAccountMultipleOutline} size="18" aria-hidden={true} />
          {owner ? $t('frameleaf_boards_share_menu') : $t('frameleaf_albums_members')}
        </MenuItem>
      {/if}
    {/snippet}
    {#snippet toSpace()}
      {#if owner && !space && !album.isLocked}
        <MenuItem onSelect={() => runFor(album.id, (loaded, album) => loaded.addToSpace(album))}>
          <Icon icon={mdiAccountGroupOutline} size="18" aria-hidden={true} />{$t('frameleaf_spaces_album_to_menu')}
        </MenuItem>
      {/if}
    {/snippet}
    {#snippet remove()}
      {#if owner}
        <MenuItem onSelect={() => runFor(album.id, (loaded, album) => loaded.remove(album))}>
          <Icon icon={mdiDeleteOutline} size="18" aria-hidden={true} />{$t('delete')}
        </MenuItem>
      {:else}
        <MenuItem onSelect={() => runFor(album.id, (loaded, album) => loaded.leave(album))}>
          <Icon icon={mdiLogoutVariant} size="18" aria-hidden={true} />{$t('leave')}
        </MenuItem>
      {/if}
    {/snippet}
    {#if look.shell}
      <MenuItem
        onSelect={() =>
          goto(
            space || !libraryScope
              ? Route.viewAlbum({ id: album.id })
              : workspaceHref(Route.viewAlbum({ id: album.id }), libraryScope, location.origin),
          )}
      >
        <Icon icon={mdiFolderOpenOutline} size="18" aria-hidden={true} />{$t('open')}
      </MenuItem>
      {@render share()}
      {#if album.kind !== AlbumKind.Collection}
        <MenuItem onSelect={() => runFor(album.id, (_, album) => handleDownloadAlbum(album))}>
          <Icon icon={mdiDownload} size="18" aria-hidden={true} />{$t('download')}
        </MenuItem>
      {/if}
      <div class="menu-separator" role="separator"></div>
      {#if editor && !space}
        {@render create()}
        {@render move()}
        {@render upload()}
        <div class="menu-separator" role="separator"></div>
      {/if}
      {#if album.isSmart && (album.smartRuleId || authManager.user.isAdmin)}
        <MenuItem onSelect={() => runFor(album.id, (loaded, album) => loaded.openReevaluate(album))}>
          <Icon icon={mdiRefresh} size="18" aria-hidden={true} />{$t('frameleaf_albums_smart_reevaluate')}
        </MenuItem>
      {/if}
      {@render pin()}
      {#if !space}
        {#each [-1, 1] as const as by (by)}
          {@const go = step?.(album.id, by)}
          <MenuItem disabled={!go} onSelect={() => go?.()}>
            <Icon icon={by === -1 ? mdiArrowUp : mdiArrowDown} size="18" aria-hidden={true} />
            {$t(by === -1 ? 'frameleaf_look_move_up' : 'frameleaf_look_move_down')}
          </MenuItem>
        {/each}
      {/if}
      {@render inLibrary()}
      <div class="menu-separator" role="separator"></div>
      {#if editor}
        {@render rename()}
        {@render edit()}
        {@render appearance()}
        {@render toSpace()}
        {@render transfer()}
        {@render lock()}
        <div class="menu-separator" role="separator"></div>
      {/if}
      {@render remove()}
    {:else}
      {@render create()}
      {#if editor && !space}<div class="menu-separator" role="separator"></div>{/if}
      {@render rename()}
      {@render pin()}
      {@render appearance()}
      {@render edit()}
      {@render move()}
      {@render transfer()}
      {@render lock()}
      {@render upload()}
      <div class="menu-separator" role="separator"></div>
      {@render share()}
      {@render toSpace()}
      <div class="menu-separator" role="separator"></div>
      {@render remove()}
    {/if}
  {:else if target?.section === 'albums'}
    <MenuItem onSelect={() => run((loaded) => loaded.create(AlbumKind.Album))}>
      <Icon icon={mdiPlus} size="18" aria-hidden={true} />{$t('frameleaf_albums_create_album')}
    </MenuItem>
    <MenuItem onSelect={() => run((loaded) => loaded.create(AlbumKind.Album, null, true))}>
      <Icon icon={mdiAutoFix} size="18" aria-hidden={true} />{$t('frameleaf_albums_create_smart')}
    </MenuItem>
    <MenuItem onSelect={() => run((loaded) => loaded.create(AlbumKind.Collection))}>
      <Icon icon={mdiFolderMultiplePlusOutline} size="18" aria-hidden={true} />{$t(
        'frameleaf_albums_create_collection',
      )}
    </MenuItem>
    <div class="menu-separator" role="separator"></div>
    <MenuItem onSelect={() => (sortOpen = true)}>
      <Icon icon={mdiSortVariant} size="18" aria-hidden={true} />{$t('frameleaf_rail_sort_albums')}
    </MenuItem>
    {@render arrange(SidebarSection.Albums)}
  {:else if target?.section === 'shared'}
    <MenuItem onSelect={() => run((loaded) => loaded.create(AlbumKind.Space))}>
      <Icon icon={mdiFolderPlusOutline} size="18" aria-hidden={true} />{$t('frameleaf_albums_create_space')}
    </MenuItem>
    {@render arrange(SidebarSection.Shared)}
  {/if}
</Menu>

<!-- Loaded when asked for, so the sidebar of every page does not carry it. -->
{#if sortOpen}{#await import('$lib/components/frameleaf/RailSortDialog.svelte') then { default: RailSortDialog }}
    <RailSortDialog bind:open={sortOpen} {albums} {fullAlbums} {libraryScope} {onRefresh} />
  {/await}{/if}

{#if used}{#await import('$lib/components/frameleaf/AlbumActions.svelte') then { default: LoadedAlbumActions }}
    <LoadedAlbumActions bind:this={actions} {tree} {onRefresh} />
  {/await}{/if}

<style>
  .menu-separator {
    height: 1px;
    margin: 0.25rem 0.375rem;
    background: var(--fl-border);
  }
</style>
