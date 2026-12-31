<script lang="ts">
  import { isChildAccount } from '$lib/frameleaf/child-account';
  import type { AnyAlbum } from '$lib/frameleaf/album-tree';
  import { goto, replaceState } from '$app/navigation';
  import { page } from '$app/state';
  import ConfirmDialog from '$lib/components/frameleaf/ConfirmDialog.svelte';
  import AlbumCreateDialog from '$lib/components/frameleaf/AlbumCreateDialog.svelte';
  import AlbumAvatarStack from '$lib/components/frameleaf/AlbumAvatarStack.svelte';
  import AlbumIcon from '$lib/components/frameleaf/AlbumIcon.svelte';
  import AlbumInlineEdit from '$lib/components/frameleaf/AlbumInlineEdit.svelte';
  import IconChooser from '$lib/components/frameleaf/IconChooser.svelte';
  import Menu from '$lib/components/frameleaf/Menu.svelte';
  import MenuItem from '$lib/components/frameleaf/MenuItem.svelte';
  import ResultsAssetViewer from '$lib/components/frameleaf/ResultsAssetViewer.svelte';
  import SegmentedControl from '$lib/components/frameleaf/SegmentedControl.svelte';
  import SharedSpaceAlbums from '$lib/components/frameleaf/SharedSpaceAlbums.svelte';
  import SharedSpaceActivity from '$lib/components/frameleaf/SharedSpaceActivity.svelte';
  import SharedSpaceAddMatching from '$lib/components/frameleaf/SharedSpaceAddMatching.svelte';
  import SharedSpaceMap from '$lib/components/frameleaf/SharedSpaceMap.svelte';
  import HouseholdSpaceStatus from '$lib/components/frameleaf/households/HouseholdSpaceStatus.svelte';
  import SharedSpaceLockedNotice from '$lib/components/frameleaf/SharedSpaceLockedNotice.svelte';
  import SharedSpaceMembers from '$lib/components/frameleaf/SharedSpaceMembers.svelte';
  import SharedSpaceNewSince from '$lib/components/frameleaf/SharedSpaceNewSince.svelte';
  import SharedSpacePeople from '$lib/components/frameleaf/SharedSpacePeople.svelte';
  import SpaceTabs from '$lib/components/frameleaf/look2/SpaceTabs.svelte';
  import SharedLinkForm from '$lib/components/frameleaf/SharedLinkForm.svelte';
  import SharedSpaceTimeline from '$lib/components/frameleaf/SharedSpaceTimeline.svelte';
  import { deleteAlbumsWithUndo } from '$lib/frameleaf/album-delete.svelte';
  import { headingName } from '$lib/components/frameleaf/settings/kit/heading-name';
  import { look } from '$lib/frameleaf/look.svelte';
  import SpaceMediaComments from '$lib/components/frameleaf/SpaceMediaComments.svelte';
  import Status from '$lib/components/frameleaf/Status.svelte';
  import { spaceDetails } from '$lib/frameleaf/space-details.svelte';
  import { fetchPlace, SpacePhotoSet } from '$lib/frameleaf/space-photos.svelte';
  import { shouldPageForViewer, spaceAssetHref, spaceViewerList } from '$lib/frameleaf/space-viewer';
  import { assetViewerManager } from '$lib/managers/asset-viewer-manager.svelte';
  import { authManager } from '$lib/managers/auth-manager.svelte';
  import { eventManager } from '$lib/managers/event-manager.svelte';
  import {
    activityUnreadHint,
    canContribute,
    isSpaceOwner,
    newSinceFilter,
    panelFromSearch,
    spaceOwner,
    SPACE_PANELS,
    type SpacePanel,
    type SpacePlace,
  } from '$lib/frameleaf/shared-space';
  import { addToAlbumTarget } from '$lib/frameleaf/add-to-album-target.svelte';
  import {
    defaultIconFor,
    othersOf,
    removalOutcome,
    spaceContents,
    type AlbumDetailsDraft,
  } from '$lib/frameleaf/album-directory';
  import { Route } from '$lib/route';
  import {
    handleDeleteAlbum,
    handleDownloadAlbum,
    handleEditAlbumDetails,
    handleLeaveAlbum,
    handleUpdateAlbumInfo,
    leftLocally,
  } from '$lib/services/album.service';
  import { SlideshowNavigation, SlideshowState, slideshowStore } from '$lib/stores/slideshow.store';
  import { openFileUploadDialog } from '$lib/utils/file-uploader';
  import { handleError } from '$lib/utils/handle-error';
  import {
    AlbumKind,
    AssetOrder,
    getAllSharedLinks,
    getHouseholdShares,
    getSharedSpaceHouseholds,
    SharedLinkType,
    type AlbumResponseDto,
    type AssetResponseDto,
    type HouseholdInboundShareDto,
    type SharedSpaceActivityResponseDto,
    type SharedSpaceAlbumResponseDto,
    type SharedSpaceMemberResponseDto,
    type SharedSpaceNewResponseDto,
    type SharedSpacePeopleResponseDto,
    type SharedSpaceSyncResponseDto,
  } from '@frameleaf/sdk';
  import { Icon, toastManager } from '@frameleaf/ui';
  import {
    mdiAccountClockOutline,
    mdiAccountMultipleOutline,
    mdiAccountPlusOutline,
    mdiArrowLeft,
    mdiChevronRight,
    mdiCommentTextOutline,
    mdiDeleteOutline,
    mdiDotsHorizontal,
    mdiDownloadOutline,
    mdiFolderOpenOutline,
    mdiHomeGroup,
    mdiImageMultipleOutline,
    mdiLinkVariant,
    mdiLogoutVariant,
    mdiMapMarkerOutline,
    mdiMapOutline,
    mdiPencilOutline,
    mdiPlayCircleOutline,
    mdiPlaylistPlus,
    mdiPlus,
    mdiUpload,
  } from '@mdi/js';
  import { onMount, untrack } from 'svelte';
  import { t } from 'svelte-i18n';
  import { MediaQuery } from 'svelte/reactivity';

  /**
   * One shared space (FL-55).
   *
   * This page is the space's home, and a space is its own context: its panels
   * are the ways into it — the photos (with what is new since this member's
   * last visit), the albums members have linked, the people members have named
   * for everyone, where the photos were taken, the conversation, and who is in
   * it with what role — and every photo they open, opens in the space's own
   * viewer at `/sharing/{spaceId}/photos/{assetId}`. Next and previous there
   * walk the space's photos in the grid's order, and closing it comes back to
   * this page on the same panel. The open panel is in the address, so a link
   * or a reload lands on the same one.
   *
   * A space is still an album underneath, so the album view of it keeps the
   * slideshow and adding photos.
   *
   * Leaving and deleting mean what they say: leaving takes you out and keeps
   * the space, deleting removes the space and keeps every original file in its
   * owner's library.
   */
  interface Props {
    space: AlbumResponseDto;
    members: SharedSpaceMemberResponseDto[];
    /** Albums the signed-in person can read, offered as bulk-add sources and to link. */
    albums?: AnyAlbum[];
    linkedAlbums?: SharedSpaceAlbumResponseDto[];
    people?: SharedSpacePeopleResponseDto;
    newSince?: SharedSpaceNewResponseDto | null;
    /** The first page of the activity feed, so the Activity panel opens at once and its badge is right. */
    activity?: SharedSpaceActivityResponseDto | null;
    /** FL-794: whether the signed-in person may change details here, and the owner's switch for editors. */
    canEditDetails?: boolean;
    editorsCanEditDetails?: boolean;
    /** FL-829: the signed-in member's own switch for this space's items in their memories. */
    includeInMemories?: boolean;
    /** Per-member library sync status for this shared space. */
    sync?: SharedSpaceSyncResponseDto | null;
    /** Re-fetch after a change; the route owns the loader. */
    onRefresh: () => Promise<void> | void;
  }

  let {
    space,
    members,
    albums = [],
    linkedAlbums = [],
    people = { linked: [], candidates: [] },
    newSince = null,
    activity = null,
    canEditDetails = false,
    editorsCanEditDetails = true,
    includeInMemories = true,
    sync = null,
    onRefresh,
  }: Props = $props();

  // FL-794: the viewer opened over this page changes details through the space while it is open
  $effect(() => {
    const spaceId = space.id;
    spaceDetails.spaceId = spaceId;
    spaceDetails.spaceName = space.albumName;
    spaceDetails.canEditDetails = canEditDetails;
    return () => {
      if (spaceDetails.spaceId === spaceId) {
        spaceDetails.spaceId = null;
        spaceDetails.canEditDetails = false;
      }
    };
  });

  const currentUserId = $derived(authManager.user.id);
  const owner = $derived(isSpaceOwner(space, currentUserId));
  const contributor = $derived(canContribute(space, currentUserId));
  const ownerUser = $derived(spaceOwner(space));
  /** FL-2261: the albums linked into the space and what they hold count towards it, as on its tile and header (FL-2257). */
  const contents = $derived(spaceContents(space) ?? { albums: 0, items: space.assetCount });
  /** FL-2279: a space holding only linked albums is not empty; its photos, map and download include them. */
  const empty = $derived(contents.items === 0);
  const deleteKeepNote = $derived(
    [
      contents.albums > 0 && space.assetCount === 0
        ? undefined
        : $t('frameleaf_album_delete_keep', { values: { count: space.assetCount } }),
      contents.albums > 0
        ? $t('frameleaf_space_delete_albums_stay', { values: { count: contents.albums } })
        : undefined,
    ]
      .filter(Boolean)
      .join(' '),
  );
  const others = $derived(othersOf(space, currentUserId));
  /** Invitations nobody has answered yet: the space is not private while one is waiting. */
  const pendingCount = $derived(members.filter((member) => member.pending).length);
  const name = $derived(space.albumName || $t('unnamed_album'));

  // FL-998: people from linked households are not album members, so a space shared only with them
  // would read "Private". Asked only in that case, because the answer comes from the other server.
  let remoteMembers = $state(0);
  $effect(() => {
    const id = space.id;
    if (!owner || others.length > 0 || pendingCount > 0) {
      remoteMembers = 0;
      return;
    }
    void members;
    void untrack(async () => {
      try {
        const links = (await getSharedSpaceHouseholds({ id })) ?? [];
        if (id === untrack(() => space.id)) {
          remoteMembers = links.flatMap((link) => link.members).filter((member) => member.state !== 'left').length;
        }
      } catch {
        remoteMembers = 0;
      }
    });
  });

  // FL-998: a space received from a linked household says where it came from and how its copies are doing.
  let received = $state<HouseholdInboundShareDto>();
  $effect(() => {
    const id = space.id;
    void untrack(async () => {
      try {
        const shares = (await getHouseholdShares()) ?? [];
        if (id === untrack(() => space.id)) {
          received = shares.find((share) => share.albumId === id && share.state !== 'invited');
        }
      } catch {
        received = undefined;
      }
    });
  });
  /** SHARING-P4, as on the album header: on phones the secondary actions move into "…". */
  const phone = new MediaQuery('max-width: 700px');
  const compact = $derived(phone.current);
  let addMatchingOpen = $state(false);

  /* ------------------------------------------------------------------ */
  /* Panels                                                              */
  /* ------------------------------------------------------------------ */
  let chosenPanel = $derived(panelFromSearch(new URLSearchParams(page.url.searchParams.toString())));
  /** The classic look has comments and activity on one page. */
  const panel = $derived(chosenPanel === 'comments' && !look.isV2 ? 'activity' : chosenPanel);

  const panelLabels: Record<SpacePanel, string> = $derived({
    timeline: $t('frameleaf_spaces_panel_timeline'),
    albums: $t('frameleaf_spaces_panel_albums'),
    people: $t('frameleaf_spaces_panel_people'),
    places: $t('frameleaf_spaces_panel_places'),
    // Owner, 2026-10-16: "Comments", so it is never taken for the app's own Activity.
    activity: $t('frameleaf_spaces_panel_comments'),
    comments: $t('frameleaf_spaces_panel_comments'),
    members: $t('frameleaf_spaces_panel_members'),
  });
  // The loader's feed until the member marks the space seen; then the server's newer one.
  let activityFeed = $derived<SharedSpaceActivityResponseDto | null>(activity);
  // The Comments segment carries how much has happened since this member last marked the space seen.
  const panelOptions = $derived(
    SPACE_PANELS.map((value) => ({
      value,
      label: panelLabels[value],
      hint: value === 'activity' ? activityUnreadHint(activityFeed) : undefined,
    })),
  );

  // A shallow replace: the address follows the panel without re-running the loader. FL-2287: it starts
  // from the address bar, not `page.url`, which a shallow `replaceState` never updates: from
  // `?panel=members`, Photos compared against the first address, found nothing to change and left
  // the old panel in the address for a reload to open.
  const choosePanel = (next: string) => {
    chosenPanel = panelFromSearch(new URLSearchParams({ panel: next }));
    if (panel !== 'timeline') {
      shownPlace = undefined;
    }
    const current = new URL(globalThis.location?.href ?? page.url.href);
    const url = new URL(current);
    if (panel === 'timeline') {
      url.searchParams.delete('panel');
    } else {
      url.searchParams.set('panel', panel);
    }
    if (url.href !== current.href) {
      replaceState(url, page.state).catch((error) => handleError(error, $t('error')));
    }
  };

  /* ------------------------------------------------------------------ */
  /* New since the last visit                                            */
  /* ------------------------------------------------------------------ */
  // The loader's answer until the member marks the space seen; then the server's newer one, until
  // the loader runs again.
  let newInfo = $derived<SharedSpaceNewResponseDto | null>(newSince);
  let showingNew = $state(false);

  /* ------------------------------------------------------------------ */
  /* The space's photos and its own viewer                              */
  /* ------------------------------------------------------------------ */
  // One set per space and order, shared by the grid and the viewer. Keyed on the values, not the
  // space object, so a refresh after a membership change keeps what is already loaded.
  const spaceId = $derived(space.id);
  const spaceOrder = $derived(space.order);
  /** 2.0's Places: the photos of one place, shown on the Photos tab until "Show everything". */
  let shownPlace = $derived.by<SpacePlace | undefined>(() => void spaceId);
  const timelineFilter = $derived(newSinceFilter(newInfo, showingNew));
  const showPlace = (place: SpacePlace) => {
    showingNew = false;
    shownPlace = place;
    choosePanel('timeline');
  };
  const spacePhotos = $derived(
    new SpacePhotoSet({
      spaceId,
      order: spaceOrder,
      onError: (error) => handleError(error, $t('frameleaf_spaces_error_timeline')),
    }),
  );

  /** What the grid, the viewer and the slideshow walk: one place's photos while it is chosen, else the whole space. */
  const photos = $derived(
    shownPlace
      ? new SpacePhotoSet({
          spaceId,
          fetch: fetchPlace(spaceOrder === AssetOrder.Asc ? [...shownPlace.assetIds].reverse() : shownPlace.assetIds),
          whole: spacePhotos,
          onError: (error) => handleError(error, $t('frameleaf_spaces_error_timeline')),
        })
      : spacePhotos,
  );

  const viewingId = $derived(assetViewerManager.isViewing ? assetViewerManager.asset?.id : undefined);
  const viewerAssets = $derived(spaceViewerList(photos.assets, timelineFilter, viewingId));

  // An item opened from the map, a comment or a linked album may not be loaded yet, and one near
  // the end of what is loaded needs the next page before "next" can reach it.
  $effect(() => {
    if (!viewingId) {
      return;
    }
    const next = shouldPageForViewer({
      index: photos.indexOf(viewingId),
      length: photos.assets.length,
      page: photos.page,
      exhausted: photos.exhausted,
      loading: photos.loading,
      failed: photos.failed,
    });
    if (next) {
      untrack(() => void photos.loadMore());
    }
  });

  // The address keeps the open panel, so closing the viewer lands on it again.
  const openAsset = (assetId: string) => goto(spaceAssetHref(space.id, assetId, globalThis.location?.search ?? ''));

  // Removing an item from the space in the viewer takes it out of the grid too.
  onMount(() =>
    eventManager.on({
      AlbumRemoveAssets: ({ assetIds, albumIds }) => {
        if (!albumIds.includes(space.id)) {
          return;
        }

        photos.remove(assetIds);
        void onRefresh();
      },
      // FL-55: a role changed elsewhere (the server's AlbumUserUpdateV1) re-reads the space, so a
      // downgraded contributor loses "Add everything matching" and the other contributor controls
      // at once. The server refuses the same actions again.
      AlbumUserUpdate: ({ albumId }) => {
        if (albumId === space.id) {
          void onRefresh();
        }
      },
      // Taken out of the space while it is open: nothing loaded for it stays on screen.
      AlbumUserDelete: (removal) => {
        const outcome = removalOutcome(removal, {
          albumId: space.id,
          userId: currentUserId,
          isOwner: isSpaceOwner(space, currentUserId),
          leftLocally: leftLocally(space.id),
        });
        if (outcome === 'refresh') {
          void onRefresh();
        }
        if (outcome !== 'exit') {
          return;
        }
        assetViewerManager.showAssetViewer(false);
        shownPlace = undefined;
        photos.remove(photos.assets.map(({ id }) => id));
        toastManager.primary($t('frameleaf_album_access_removed', { values: { name: space.albumName } }));
        void goto(Route.sharing());
      },
      // Deleted elsewhere while it is open (the sidebar's menu, FL-1244): back to the shared spaces, as
      // the album page goes back to Albums.
      AlbumDelete: ({ id }) => {
        if (id !== space.id) {
          return;
        }
        assetViewerManager.showAssetViewer(false);
        void goto(Route.sharing());
      },
      // Unlocking or locking the PIN session reveals or hides Locked items shared in this space.
      SessionAccessChanged: () => {
        void spacePhotos.reload();
        if (shownPlace) {
          void photos.reload();
        }
      },
    }),
  );

  /** A map pin can stand for several items; the viewer opens on the first of them. */
  const openFirst = (assetIds: string[]) => {
    if (assetIds.length > 0) {
      void openAsset(assetIds[0]);
    }
  };

  let busy = $state(false);
  let status = $state('');

  let editOpen = $state(false);
  let leaveOpen = $state(false);
  let deleteOpen = $state(false);
  let iconOpen = $state(false);
  let linkFormOpen = $state(false);

  /* ------------------------------------------------------------------ */
  /* The collection header (CollectionHeader.jsx:1100-1352), AL-42       */
  /* ------------------------------------------------------------------ */
  /** Inline title, description and icon: `PATCH /albums/{id}`, since a space is an album underneath. */
  const save = async (dto: Parameters<typeof handleUpdateAlbumInfo>[1], message: string) => {
    const updated = await handleUpdateAlbumInfo(space.id, dto, { message });
    if (!updated) {
      return false;
    }
    status = message;
    await onRefresh();
    return true;
  };

  /** The space's own public links (`GET /shared-links?albumId=`): the owner creates and manages them. */
  let linkCount = $state(0);
  $effect(() => {
    const id = space.id;
    if (!owner) {
      linkCount = 0;
      return;
    }
    let cancelled = false;
    getAllSharedLinks({ albumId: id })
      .then((links) => {
        if (!cancelled) {
          linkCount = links?.length ?? 0;
        }
      })
      .catch(() => {
        // Without the list the button offers to create a link; the Shared links page lists them all.
        if (!cancelled) {
          linkCount = 0;
        }
      });
    return () => {
      cancelled = true;
    };
  });
  /** A child account can't make public links; ones from before still lead to their page. */
  const hasLinks = $derived(owner && (linkCount > 0 || !isChildAccount()));
  const openLinks = () => {
    if (linkCount > 0) {
      void goto(Route.sharedLinks());
      return;
    }
    linkFormOpen = true;
  };
  const linkTarget = $derived({
    type: SharedLinkType.Album,
    albumId: space.id,
    name,
    previewAssetIds: space.albumThumbnailAssetId ? [space.albumThumbnailAssetId] : [],
    count: space.assetCount,
    isSpace: true,
  });

  /** "Select from library": the Library picks, its selection bar adds straight to this space (as on an album). */
  const addFromLibrary = () => addToAlbumTarget.pick({ id: space.id, name });
  /** Its dialog belongs to the Photos tab, so from another one that opens first. */
  const addMatching = () => {
    choosePanel('timeline');
    addMatchingOpen = true;
  };
  const upload = async () => {
    try {
      await openFileUploadDialog({ albumId: space.id });
    } catch (error) {
      handleError(error, $t('errors.unable_to_upload_file'));
    }
  };

  /** The slideshow plays in the space's own viewer, over the space's photos in the grid's order. */
  const { slideshowState, slideshowNavigation } = slideshowStore;
  const startSlideshow = async () => {
    if (photos.assets.length === 0) {
      await photos.reload();
    }
    const list = photos.assets;
    if (list.length === 0) {
      return;
    }
    const first =
      $slideshowNavigation === SlideshowNavigation.Shuffle ? list[Math.floor(Math.random() * list.length)] : list[0];
    await openAsset(first.id);
    slideshowState.set(SlideshowState.PlaySlideshow);
  };

  const activityCount = $derived(activityFeed?.unreadCount ?? 0);

  /** The Frameleaf edit dialog (`CollectionFormDialog`) in place of the legacy modal (AL-42). */
  const saveDetails = async (draft: AlbumDetailsDraft) => {
    const saved = await handleEditAlbumDetails(space, draft);
    if (saved) {
      status = $t('frameleaf_albums_saved', { values: { name: saved.albumName || $t('unnamed_album') } });
      await onRefresh();
    }
    return !!saved;
  };

  /** Leave and delete confirm in the Frameleaf dialogs (`LeaveDialog`, `DeleteDialog`); AL-43. */
  const confirmLeave = async () => {
    busy = true;
    try {
      if (await handleLeaveAlbum(space)) {
        await goto(Route.sharing());
      }
    } finally {
      busy = false;
    }
  };

  const confirmDelete = async () => {
    if (look.isV2) {
      deleteAlbumsWithUndo([space], $t('frameleaf_albums_deleted', { values: { name } }));
      await goto(Route.sharing());
      return;
    }
    busy = true;
    try {
      if (await handleDeleteAlbum(space)) {
        await goto(Route.sharing());
      }
    } finally {
      busy = false;
    }
  };
</script>

<section class="space fl2-shared-space" aria-label={name}>
  {#if look.isV2}
    {@render look2Head()}
  {:else}
    {@render classicHead()}
  {/if}

  <Status message={status} {busy} />

  <div class="panels-row">
    {#if look.isV2}
      <SpaceTabs {panel} unread={activityUnreadHint(activityFeed)} onChoose={choosePanel} />
    {:else}
      <div class="panels">
        <SegmentedControl
          label={$t('frameleaf_spaces_panels')}
          options={panelOptions}
          value={panel}
          onChange={choosePanel}
        />
      </div>
    {/if}
    {#if contributor && panel === 'timeline' && look.isV2 && !compact}
      <Menu label={$t('add_photos')} align="end">
        {#snippet trigger()}
          <span class="trigger-content"><Icon icon={mdiPlus} size="18" />{$t('add_photos')}</span>
        {/snippet}
        {@render addItems()}
        {@render matchingItem()}
      </Menu>
    {:else if contributor && panel === 'timeline' && !look.isV2}
      <!-- SHARING-P5: "Add everything matching" waits behind a button, so the tab opens on its photos. -->
      <button type="button" class="action fl-control" aria-haspopup="dialog" onclick={() => (addMatchingOpen = true)}>
        <Icon icon={mdiPlaylistPlus} size="18" />
        <span>{$t('frameleaf_spaces_add_matching_open')}</span>
      </button>
    {/if}
  </div>

  <!-- Moving to another space starts every panel afresh, so nothing loaded for one space shows in the next. -->
  {#key space.id}
    <div class="panel" data-panel={panel}>
      {#if panel === 'timeline'}
        {#if shownPlace}
          <p class="fl2-sp-only">
            <Icon icon={mdiMapMarkerOutline} size="18" aria-hidden />{shownPlace.name}
            <button type="button" class="fl-control" onclick={() => (shownPlace = undefined)}>
              {$t('frameleaf_spaces_new_show_all')}
            </button>
          </p>
        {:else}
          <SharedSpaceNewSince
            {space}
            info={newInfo}
            showing={showingNew}
            onToggle={(next) => (showingNew = next)}
            onMarked={(next) => (newInfo = next)}
          />
        {/if}
        {#if contributor}
          <SharedSpaceAddMatching {space} {albums} bind:open={addMatchingOpen} />
        {/if}
        <SharedSpaceLockedNotice
          lockedItemsShared={Boolean(sync?.lockedItemsShared)}
          onUnlocked={() => void spacePhotos.reload()}
        />
        <SharedSpaceTimeline
          {space}
          {photos}
          filter={timelineFilter}
          place={shownPlace?.name}
          isViewer={!contributor}
          onOpen={(asset) => void openAsset(asset.id)}
          onChanged={onRefresh}
        />
      {:else if panel === 'albums'}
        <SharedSpaceAlbums {space} albums={linkedAlbums} library={albums} showEmpty onChanged={onRefresh} />
      {:else if panel === 'people'}
        <SharedSpacePeople
          {space}
          linked={people.linked}
          candidates={people.candidates}
          {canEditDetails}
          showChanges={!look.isV2}
          onChanged={onRefresh}
        />
      {:else if panel === 'places'}
        <SharedSpaceMap {space} onSelect={openFirst} onPlace={look.isV2 ? showPlace : undefined} />
      {:else if panel === 'comments'}
        <SpaceMediaComments spaceId={space.id} canComment={space.isActivityEnabled} />
      {:else if panel === 'activity'}
        {#if look.isV2}
          <!-- 2.0 keeps the changes people can undo with the rest of the activity, not on People. -->
          {#await import('$lib/components/frameleaf/SharedSpaceChanges.svelte') then { default: SharedSpaceChanges }}
            <SharedSpaceChanges
              spaceId={space.id}
              title={$headingName($t('frameleaf_library_page_history'))}
              onUndone={() => void onRefresh()}
            />
          {/await}
        {/if}
        <SharedSpaceActivity
          title={look.isV2 ? $t('activity') : undefined}
          {space}
          {members}
          feed={activityFeed}
          onClose={() => choosePanel('timeline')}
          onOpenAsset={(assetId) => void openAsset(assetId)}
          onMarked={(next) => (activityFeed = next)}
        />
      {:else}
        <SharedSpaceMembers
          {space}
          {members}
          {editorsCanEditDetails}
          {includeInMemories}
          {sync}
          onChanged={onRefresh}
        />
      {/if}
    </div>
  {/key}
</section>

{#snippet classicHead()}
  <header class="head" aria-label={$t('frameleaf_album_kind_space')}>
    <nav class="crumbs" aria-label={$t('frameleaf_album_breadcrumb')}>
      <a href={Route.sharing()}>{$t('frameleaf_shared_spaces')}</a>
      <span aria-hidden="true"><Icon icon={mdiChevronRight} size="16" /></span>
      <span aria-current="page">{name}</span>
    </nav>

    <div class="main">
      <div class="icon-wrap">
        {#if contributor}
          <button
            type="button"
            class="icon-button"
            class:open={iconOpen}
            aria-haspopup="dialog"
            aria-expanded={iconOpen}
            aria-label={$t('frameleaf_album_change_icon')}
            onclick={() => (iconOpen = !iconOpen)}
          >
            <AlbumIcon name={space.icon ?? defaultIconFor(space.kind)} size="26" />
            <span class="badge" aria-hidden="true"><Icon icon={mdiPencilOutline} size="12" /></span>
          </button>
          {#if iconOpen}
            <div class="popover">
              <IconChooser
                value={space.icon ?? defaultIconFor(space.kind)}
                label={$t('frameleaf_album_icon_for', { values: { name } })}
                onClose={() => (iconOpen = false)}
                onChange={(icon) => void save({ icon }, $t('frameleaf_album_icon_updated'))}
              />
            </div>
          {/if}
        {:else}
          <span class="icon-button static" aria-hidden="true">
            <AlbumIcon name={space.icon ?? defaultIconFor(space.kind)} size="26" />
          </span>
        {/if}
      </div>

      <div class="text">
        <div class="title-row">
          {@render title()}
          <span class="badge-pill">{$t('frameleaf_album_kind_space')}</span>
          {#if received}
            <span class="badge-pill origin">
              <Icon icon={mdiHomeGroup} size="14" aria-hidden />
              {$t('frameleaf_households_from', { values: { name: received.householdName } })}
            </span>
          {/if}
          {#if !owner && ownerUser}
            <span class="shared-by">{$t('frameleaf_spaces_owned_by', { values: { name: ownerUser.name } })}</span>
          {/if}
        </div>

        {@render description()}

        <div class="summary">
          {@render counts()}
          {@render sharedWith()}
        </div>
        {#if received}
          <HouseholdSpaceStatus share={received} />
        {/if}
      </div>
    </div>

    <div class="actions" role="toolbar" aria-label={$t('frameleaf_album_actions', { values: { kind: name } })}>
      {#if contributor}
        <!-- The space's primary action, filled like the album header's Add photos (CollectionHeader.jsx). -->
        <div class="primary-menu">
          <Menu label={$t('add_photos')} align="start">
            {#snippet trigger()}
              <span class="trigger-content"><Icon icon={mdiPlus} size="18" />{$t('add_photos')}</span>
            {/snippet}
            {@render addItems()}
          </Menu>
        </div>
      {/if}

      <!-- A space's people are invitations and roles, managed on its Members panel. -->
      <button type="button" class="action fl-control" onclick={() => choosePanel('members')}>
        <Icon icon={owner ? mdiAccountPlusOutline : mdiAccountMultipleOutline} size="18" />
        <span>{owner ? $t('share') : $t('frameleaf_albums_members')}</span>
      </button>

      <!-- On phones these move into the "…" menu, as on the album header (SHARING-P4). -->
      {#if !compact}
        {#if hasLinks}
          <button
            type="button"
            class="action fl-control"
            aria-label={linkCount > 0
              ? $t('frameleaf_spaces_links_count', { values: { count: linkCount } })
              : $t('frameleaf_albums_create_link')}
            onclick={openLinks}
          >
            <Icon icon={mdiLinkVariant} size="18" />
            <span>{$t('frameleaf_spaces_links')}</span>
            {#if linkCount > 0}
              <span class="count" aria-hidden="true">{linkCount}</span>
            {/if}
          </button>
        {/if}

        <!-- The space's own map and conversation are its Places and Comments panels. -->
        <button type="button" class="action fl-control" disabled={empty} onclick={() => choosePanel('places')}>
          <Icon icon={mdiMapOutline} size="18" />
          <span>{$t('map')}</span>
        </button>

        <button type="button" class="action fl-control" disabled={empty} onclick={() => void startSlideshow()}>
          <Icon icon={mdiPlayCircleOutline} size="18" />
          <span>{$t('slideshow')}</span>
        </button>

        <button type="button" class="action fl-control" disabled={empty} onclick={() => handleDownloadAlbum(space)}>
          <Icon icon={mdiDownloadOutline} size="18" />
          <span>{$t('download')}</span>
        </button>

        <!-- SHARING-P7: "Comments", as on the album header. -->
        <button
          type="button"
          class="action fl-control"
          aria-pressed={panel === 'activity'}
          aria-label={$t('frameleaf_spaces_activity_button', { values: { count: activityCount } })}
          onclick={() => choosePanel('activity')}
        >
          <Icon icon={mdiCommentTextOutline} size="18" />
          <span>{$t('frameleaf_album_comments_title')}</span>
          {#if activityCount > 0}
            <span class="count" aria-hidden="true">{activityCount}</span>
          {/if}
        </button>
      {/if}

      <span class="spacer"></span>

      <Menu label={$t('frameleaf_album_more_actions')} align="end">
        {#snippet trigger()}
          <span class="trigger-content"><Icon icon={mdiDotsHorizontal} size="18" /></span>
        {/snippet}
        {#if compact}
          {@render linksItem()}
          <MenuItem disabled={empty} onSelect={() => choosePanel('places')}>
            <Icon icon={mdiMapOutline} size="18" />
            {$t('map')}
          </MenuItem>
          {@render playItems()}
          <MenuItem checked={panel === 'activity'} onSelect={() => choosePanel('activity')}>
            <Icon icon={mdiCommentTextOutline} size="18" />
            {activityCount > 0
              ? $t('frameleaf_album_activity_menu', { values: { count: activityCount } })
              : $t('frameleaf_album_comments_title')}
          </MenuItem>
          <div class="menu-separator" role="separator"></div>
        {/if}
        <MenuItem onSelect={() => goto(Route.viewAlbum({ id: space.id }))}>
          <Icon icon={mdiFolderOpenOutline} size="18" />
          {$t('frameleaf_spaces_open_photos')}
        </MenuItem>
        {@render spaceItems()}
      </Menu>
    </div>
  </header>
{/snippet}

{#snippet look2Head()}
  <!-- FL-2499: a way back, the name, one quiet line and one button; the rest is in "…" or on a tab. -->
  <header class="fl2-sp-head" aria-label={$t('frameleaf_album_kind_space')}>
    <div class="text">
      <a class="fl2-back" href={Route.sharing()}>
        <Icon icon={mdiArrowLeft} size="18" aria-hidden />{$t('frameleaf_look_name_all_shared')}
      </a>
      <div class="title-row">{@render title()}</div>
      <div class="summary">
        {@render counts()}
        {@render sharedWith()}
        {#if !owner && ownerUser}
          <span class="dot" aria-hidden="true"></span>
          <span>{$t('frameleaf_spaces_owned_by', { values: { name: ownerUser.name } })}</span>
        {/if}
        {#if received}
          <span class="dot" aria-hidden="true"></span>
          <span>{$t('frameleaf_households_from', { values: { name: received.householdName } })}</span>
        {/if}
      </div>
      {#if space.description}{@render description()}{/if}
      {#if received}<HouseholdSpaceStatus share={received} />{/if}
    </div>
    <div class="actions" role="toolbar" aria-label={$t('frameleaf_album_actions', { values: { kind: name } })}>
      <a class="fl2-sp-open" href={Route.viewAlbum({ id: space.id })}>
        <Icon icon={mdiImageMultipleOutline} size="18" aria-hidden />{$t('frameleaf_spaces_open_photos_short')}
      </a>
      <Menu label={$t('frameleaf_album_more_actions')} align="end">
        {#snippet trigger()}
          <span class="trigger-content"><Icon icon={mdiDotsHorizontal} size="18" /></span>
        {/snippet}
        {#if contributor}
          {@render addItems()}
          {@render matchingItem()}
          <div class="menu-separator" role="separator"></div>
        {/if}
        {@render linksItem()}
        {@render playItems()}
        {#if contributor}<div class="menu-separator" role="separator"></div>{/if}
        {@render spaceItems()}
      </Menu>
    </div>
  </header>
{/snippet}

{#snippet title()}
  <AlbumInlineEdit
    as="h1"
    label={$t('frameleaf_album_edit_title')}
    value={space.albumName}
    editable={contributor}
    placeholder={$t('unnamed_album')}
    onSave={(albumName) => save({ albumName }, $t('frameleaf_album_title_saved'))}
  />
{/snippet}

{#snippet description()}
  <AlbumInlineEdit
    as="p"
    label={$t('frameleaf_album_edit_description')}
    value={space.description}
    editable={contributor}
    multiline
    placeholder={contributor ? $t('frameleaf_album_add_description') : ''}
    onSave={(description) => save({ description }, $t('frameleaf_album_description_saved'))}
  />
{/snippet}

{#snippet counts()}
  {#if contents.albums > 0}
    <span>{$t('frameleaf_albums_count', { values: { count: contents.albums } })}</span>
    <span class="dot" aria-hidden="true"></span>
  {/if}
  {#if contents.albums === 0 || contents.items > 0}
    <span>{$t('frameleaf_albums_items', { values: { count: contents.items } })}</span>
    <span class="dot" aria-hidden="true"></span>
  {/if}
{/snippet}

{#snippet sharedWith()}
  {#if others.length > 0}
    <button
      type="button"
      class="members"
      aria-label={look.isV2 ? undefined : $t('frameleaf_spaces_manage_members', { values: { count: others.length } })}
      onclick={() => choosePanel('members')}
    >
      {#if look.isV2}
        <span>{$t('frameleaf_viewer_sharing_members', { values: { count: space.albumUsers.length } })}</span>
      {:else}
        <AlbumAvatarStack users={others} />
        <span>{$t('frameleaf_album_shared_with_count', { values: { count: others.length } })}</span>
      {/if}
    </button>
  {:else if pendingCount > 0}
    <!-- Nobody has joined yet, but the space is shared: an invitation is waiting. -->
    <button
      type="button"
      class="members"
      aria-label={$t('frameleaf_spaces_invited_manage', { values: { count: pendingCount } })}
      onclick={() => choosePanel('members')}
    >
      <span aria-hidden="true"><Icon icon={mdiAccountClockOutline} size="16" /></span>
      <span>{$t('frameleaf_spaces_invited_count', { values: { count: pendingCount } })}</span>
    </button>
  {:else if remoteMembers > 0}
    <button type="button" class="members" onclick={() => choosePanel('members')}>
      <span aria-hidden="true"><Icon icon={mdiHomeGroup} size="16" /></span>
      <span>{$t('frameleaf_album_shared_with_count', { values: { count: remoteMembers } })}</span>
    </button>
  {:else if owner && !received}
    <button type="button" class="members" onclick={() => choosePanel('members')}>
      <span aria-hidden="true"><Icon icon={mdiAccountPlusOutline} size="16" /></span>
      <span>{$t('frameleaf_album_private_share_it')}</span>
    </button>
  {:else if !received}
    <span>{$t('frameleaf_album_private')}</span>
  {/if}
  {#if received}
    <!-- A received space is not "private": it says whose it was. The dot before the first part is the one above. -->
    {#if received.ownerName}
      {#if others.length > 0 || pendingCount > 0 || remoteMembers > 0}<span class="dot" aria-hidden="true"></span>{/if}
      <span>{$t('frameleaf_households_shared_by', { values: { name: received.ownerName } })}</span>
    {/if}
    {#if received.ownerName || others.length > 0 || pendingCount > 0 || remoteMembers > 0}
      <span class="dot" aria-hidden="true"></span>
    {/if}
    <span>{$t('frameleaf_households_own_copies')}</span>
  {/if}
{/snippet}

{#snippet addItems()}
  <MenuItem onSelect={() => void addFromLibrary()}>
    <Icon icon={mdiImageMultipleOutline} size="18" />
    {$t('frameleaf_album_select_from_library')}
  </MenuItem>
  <MenuItem onSelect={() => void upload()}>
    <Icon icon={mdiUpload} size="18" />
    {$t('frameleaf_album_upload_from_computer')}
  </MenuItem>
{/snippet}

{#snippet matchingItem()}
  <MenuItem onSelect={addMatching}>
    <Icon icon={mdiPlaylistPlus} size="18" />
    {$t('frameleaf_spaces_add_matching_open')}
  </MenuItem>
{/snippet}

{#snippet linksItem()}
  {#if hasLinks}
    <MenuItem onSelect={openLinks}>
      <Icon icon={mdiLinkVariant} size="18" />
      {$t('frameleaf_spaces_links')}
    </MenuItem>
  {/if}
{/snippet}

{#snippet playItems()}
  <MenuItem disabled={empty} onSelect={() => void startSlideshow()}>
    <Icon icon={mdiPlayCircleOutline} size="18" />
    {$t('slideshow')}
  </MenuItem>
  <MenuItem disabled={empty} onSelect={() => handleDownloadAlbum(space)}>
    <Icon icon={mdiDownloadOutline} size="18" />
    {$t('download')}
  </MenuItem>
{/snippet}

{#snippet spaceItems()}
  {#if contributor}
    <MenuItem onSelect={() => (editOpen = true)}>
      <Icon icon={mdiPencilOutline} size="18" />
      {$t('frameleaf_album_edit_details')}
    </MenuItem>
  {/if}
  <div class="menu-separator" role="separator"></div>
  {#if owner}
    <MenuItem disabled={busy} onSelect={() => (deleteOpen = true)}>
      <span class="danger-item">
        <Icon icon={mdiDeleteOutline} size="18" />
        {$t('frameleaf_spaces_delete')}
      </span>
    </MenuItem>
  {:else}
    <MenuItem disabled={busy} onSelect={() => (leaveOpen = true)}>
      <span class="danger-item">
        <Icon icon={mdiLogoutVariant} size="18" />
        {$t('frameleaf_spaces_leave')}
      </span>
    </MenuItem>
  {/if}
{/snippet}

<AlbumCreateDialog
  bind:open={editOpen}
  kind={AlbumKind.Space}
  album={space}
  collections={[]}
  onCreate={() => Promise.resolve(false)}
  onSave={saveDetails}
/>

{#if owner}
  <SharedLinkForm bind:open={linkFormOpen} target={linkTarget} />
{/if}

<ConfirmDialog
  title={$t('frameleaf_album_delete_title', { values: { name: space.albumName || $t('unnamed_album') } })}
  prompt={$t('frameleaf_album_delete_space_body')}
  keepNote={deleteKeepNote}
  confirmText={$t('frameleaf_album_delete', { values: { kind: $t('frameleaf_album_kind_space') } })}
  danger
  bind:open={deleteOpen}
  onConfirm={confirmDelete}
/>

<ConfirmDialog
  title={$t('frameleaf_album_leave_title', { values: { name: space.albumName || $t('unnamed_album') } })}
  prompt={$t('frameleaf_album_leave_body')}
  confirmText={$t('frameleaf_album_leave', { values: { kind: $t('frameleaf_album_kind_space') } })}
  danger
  bind:open={leaveOpen}
  onConfirm={confirmLeave}
/>

<!--
  The space's own viewer. It walks the same photo set the grid draws, and its side panel is the
  space's conversation about the open item: comments with @mentions, edit and delete of one's own,
  and owner/editor moderation, through the shared space comment endpoints.
-->
<ResultsAssetViewer
  assets={viewerAssets}
  album={space}
  isShared={true}
  emptyRoute={Route.viewSharedSpace({ id: space.id })}
  onAssetChange={(asset) => photos.replace(asset)}
  onRemove={(id) => {
    photos.remove([id]);
    void onRefresh();
  }}
  activityPanel={spaceComments}
/>

{#snippet spaceComments(asset: AssetResponseDto, onActivity: () => void, seenBefore: string | null | undefined)}
  <div class="space-comments" data-space-comments-mount data-space-id={space.id} data-comments-asset-id={asset.id}>
    <SpaceMediaComments
      spaceId={space.id}
      assetId={asset.id}
      canComment={space.isActivityEnabled}
      {onActivity}
      {seenBefore}
      onClose={() => assetViewerManager.closeActivityPanel()}
    />
  </div>
{/snippet}

<style>
  .space {
    --space-gap: var(--fl-space-6);
    display: flex;
    flex-direction: column;
    gap: var(--space-gap);
    padding: 1rem;
    color: var(--fl-text);
  }
  /* The status line stays a live region, but while it says nothing it adds no second section gap. */
  .space > :global(p[role='status']:empty) {
    margin-block-start: calc(-1 * var(--space-gap));
  }
  .head {
    display: flex;
    flex-direction: column;
    gap: 0.75rem;
  }
  /* The album header's values (AlbumHeader.svelte), kept in step with it. */
  .crumbs {
    display: flex;
    align-items: center;
    gap: 0.25rem;
    /* A link's hover box hangs outside, so its text starts on the content edge. */
    margin-inline-start: calc(-1 * var(--fl-space-2));
    font-size: 0.75rem;
    color: var(--fl-muted);
    flex-wrap: wrap;
  }
  .crumbs a,
  .crumbs span[aria-current='page'] {
    padding: var(--fl-space-1) var(--fl-space-2);
  }
  .crumbs a {
    color: var(--fl-muted);
    text-decoration: none;
    border-radius: var(--fl-radius);
  }
  .crumbs a:hover {
    background: var(--fl-raised);
    color: var(--fl-text);
  }
  .crumbs span[aria-current='page'] {
    color: var(--fl-text);
  }
  .main {
    display: flex;
    /* The title's edit button hangs 8px outside the text column and stays 12px clear of the icon. */
    gap: var(--fl-space-5);
    align-items: flex-start;
  }
  .icon-wrap {
    position: relative;
    flex-shrink: 0;
  }
  .icon-button {
    position: relative;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    inline-size: 3rem;
    block-size: 3rem;
    padding: 0;
    color: var(--fl-text);
    background: var(--fl-raised);
    border: 1px solid var(--fl-border);
    border-radius: var(--fl-radius-card);
  }
  .icon-button.static {
    cursor: default;
  }
  .badge {
    position: absolute;
    inset-block-end: -0.25rem;
    inset-inline-end: -0.25rem;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    inline-size: 1.25rem;
    block-size: 1.25rem;
    color: var(--fl-accent-text);
    background: var(--fl-accent);
    border-radius: 50%;
    opacity: 0;
    transition: opacity var(--fl-motion-fast) var(--fl-ease);
  }
  .icon-button:hover .badge,
  .icon-button:focus-visible .badge,
  .icon-button.open .badge {
    opacity: 1;
  }
  .popover {
    position: absolute;
    inset-block-start: calc(100% + 0.375rem);
    inset-inline-start: 0;
    z-index: 40;
  }
  .text {
    flex: 1;
    min-inline-size: 0;
    display: flex;
    flex-direction: column;
    gap: 0.25rem;
  }
  .title-row {
    display: flex;
    align-items: center;
    gap: 0.5rem;
    flex-wrap: wrap;
  }
  /* collections.css .ch-badge, as on the album header: filled, borderless, sentence case. */
  .badge-pill {
    display: inline-block;
    line-height: 22px;
    padding: 0 0.5rem;
    font-size: 0.75rem;
    font-weight: 600;
    color: var(--fl-muted);
    background: var(--fl-raised);
    border-radius: var(--fl-radius-pill);
  }
  .badge-pill.origin {
    display: inline-flex;
    align-items: center;
    gap: var(--fl-space-2);
  }
  .badge-pill::first-letter {
    text-transform: uppercase;
  }
  .badge-pill::first-letter {
    text-transform: uppercase;
  }
  .shared-by {
    font-size: 0.75rem;
    color: var(--fl-muted);
  }
  .summary {
    display: flex;
    align-items: center;
    gap: 0.5rem;
    flex-wrap: wrap;
    font-size: 0.75rem;
    color: var(--fl-muted);
  }
  .dot {
    inline-size: 3px;
    block-size: 3px;
    border-radius: 50%;
    background: currentColor;
  }
  .members {
    display: inline-flex;
    align-items: center;
    gap: 0.375rem;
    padding: 0.125rem var(--fl-space-2);
    font: inherit;
    color: var(--fl-muted);
    background: transparent;
    border: 1px solid transparent;
    border-radius: var(--fl-radius);
  }
  .members:hover {
    background: var(--fl-raised);
    border-color: var(--fl-border);
    color: var(--fl-text);
  }
  /*
   * SHARING-P3, as on the album header: the text rows keep the prototype's 4px rhythm, and each
   * control keeps its 44px target (48px on touch) as an invisible box centred on it.
   */
  .text :global(.trigger),
  .members {
    position: relative;
    min-height: 0;
  }
  .text :global(.trigger)::after,
  .members::after {
    content: '';
    position: absolute;
    inset-inline: 0;
    inset-block: min(0px, calc((100% - 44px) / 2));
  }
  @media (pointer: coarse) {
    .text :global(.trigger),
    .members {
      min-height: 0;
    }
    .text :global(.trigger)::after,
    .members::after {
      inset-block: min(0px, calc((100% - 48px) / 2));
    }
  }
  .primary-menu {
    display: contents;
  }
  .primary-menu :global(.menu-root > button) {
    font-weight: 600;
    color: var(--fl-accent-text);
    background: var(--fl-accent);
    border-color: var(--fl-accent);
  }
  .actions :global([role='menu']) {
    width: max-content;
  }
  .actions {
    display: flex;
    align-items: center;
    /* 8px between buttons, 12px between the rows they wrap into. */
    gap: var(--fl-space-3) var(--fl-space-2);
    flex-wrap: wrap;
  }
  .action,
  .trigger-content {
    display: inline-flex;
    align-items: center;
    gap: 0.375rem;
    white-space: nowrap;
  }
  .action {
    padding: 0 var(--fl-space-3);
    min-height: var(--fl-control-height);
    font: inherit;
    color: var(--fl-text);
    background: var(--fl-raised);
    border: 1px solid var(--fl-border);
    border-radius: var(--fl-radius-control);
  }
  .action:hover:not(:disabled) {
    background: color-mix(in srgb, var(--fl-raised), var(--fl-text) 8%);
  }
  .action[aria-pressed='true'] {
    color: var(--fl-accent);
    border-color: var(--fl-accent);
  }
  .action:disabled {
    color: var(--fl-muted);
    background: var(--fl-canvas);
  }
  .count {
    font-variant-numeric: var(--fl-numeric);
    padding: 0 0.375rem;
    font-size: 0.75rem;
    color: var(--fl-accent-text);
    background: var(--fl-accent);
    border-radius: var(--fl-radius-pill);
  }
  .spacer {
    flex: 1;
  }
  .menu-separator {
    height: 1px;
    margin: 0.25rem 0.375rem;
    background: var(--fl-border);
  }
  .danger-item {
    display: inline-flex;
    align-items: center;
    gap: 0.5rem;
    color: var(--fl-danger);
  }
  /* The collection header's large title, shrinking as the page scrolls (apple-style.css:219-244). */
  .title-row :global(h1) {
    margin: 0;
    /* One page-title size on every page (tokens.css --fl-type-display: 28px / 600). */
    font-size: var(--fl-font-display);
    font-weight: 600;
    letter-spacing: -0.02em;
    transform-origin: left bottom;
  }
  @supports (animation-timeline: scroll()) {
    .title-row :global(h1) {
      animation: fl-space-title-shrink linear both;
      animation-timeline: scroll(nearest block);
      animation-range: 0 90px;
    }
    @media (prefers-reduced-motion: reduce) {
      .title-row :global(h1) {
        animation-name: fl-space-title-fade;
      }
    }
  }
  @keyframes fl-space-title-shrink {
    to {
      scale: 0.62;
      opacity: 0.2;
    }
  }
  @keyframes fl-space-title-fade {
    to {
      opacity: 0.2;
    }
  }
  /* The panel switch, and on Photos the "Add matching…" button at the row's end. */
  .panels-row {
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    gap: var(--fl-space-3) var(--fl-space-2);
    justify-content: space-between;
  }
  /* Six panels do not fit a phone's width; the row scrolls sideways instead of the page. */
  /*
   * A scroll box clips what reaches past it: 4px above and below hold the segments' 44px click area
   * around the 36px track (FL-1390), and the negative margin keeps the row where it was.
   */
  .panels {
    max-width: 100%;
    overflow-x: auto;
    overflow-y: hidden;
    padding-block: calc((var(--fl-control-target) - var(--fl-control-height)) / 2);
    margin-block: calc((var(--fl-control-height) - var(--fl-control-target)) / 2);
    scrollbar-width: thin;
  }
  .panels :global(.segments) {
    flex-wrap: nowrap;
    white-space: nowrap;
  }
  .space-comments {
    block-size: 100%;
  }
  .panel {
    display: flex;
    flex-direction: column;
    gap: 1rem;
    min-width: 0;
  }
  /* With the page area's 8px, the 16px phone gutter, and 16px between sections. */
  @media (max-width: 700px) {
    .space {
      --space-gap: var(--fl-space-4);
      padding: var(--fl-space-2);
    }
  }
  /* collections.css:1800, as on the album header: phones drop the icon tile so the text uses the full width. */
  @media (max-width: 700px) {
    .icon-wrap {
      display: none;
    }
    /* collections.css:1874: on phones More sits right after the other actions. */
    .spacer {
      display: none;
    }
    /* D9: the phone title is the prototype's 19px (collections.css:1803). */
    .title-row :global(h1) {
      font-size: 19px;
    }
  }
</style>
