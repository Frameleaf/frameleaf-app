<script lang="ts">
  /**
   * The Frameleaf viewer's complete "More" menu (FL-35).
   *
   * The grouping, the hiding rules and the labels live in `$lib/frameleaf/viewer-menu`, ported from
   * the approved template (`media-viewer.mjs` `viewerActionGroups` and the Viewer group of
   * `MediaViewer.jsx:1215-1282`). Every entry below is an existing production action — an
   * `ActionItem` from `asset.service` / `album.service` / `app.service`, or one of the
   * `asset-viewer/actions` components — so nothing here introduces a new endpoint.
   *
   * FL-1811 (prototype PR 102, `viewerMenuSections`): the everyday actions are a short list that is
   * always in view; everything else sits in sections (Share and export, Stack, Set as, Go to, Fix,
   * Viewer) that open in place, one at a time. A section with nothing to offer is not drawn.
   *
   * "Album cover" outside an album the user may change and "Featured photo for person" open the
   * template's chooser (`ViewerChooserDialog`, audit V-9) over the albums that hold the item and the
   * people tagged in it.
   */
  import type { OnAction, PreAction } from '$lib/components/asset-viewer/actions/action';
  import AddToStackAction from '$lib/components/asset-viewer/actions/AddToStackAction.svelte';
  import ArchiveAction from '$lib/components/asset-viewer/actions/ArchiveAction.svelte';
  import {
    confirmAndDeletePermanently,
    restoreFromTrash,
  } from '$lib/components/asset-viewer/actions/delete-permanently';
  import KeepThisDeleteOthersAction from '$lib/components/asset-viewer/actions/KeepThisDeleteOthers.svelte';
  import RemoveAssetFromStack from '$lib/components/asset-viewer/actions/RemoveAssetFromStack.svelte';
  import SetStackPrimaryAsset from '$lib/components/asset-viewer/actions/SetStackPrimaryAsset.svelte';
  import SetVisibilityAction from '$lib/components/asset-viewer/actions/SetVisibilityAction.svelte';
  import UnstackAction from '$lib/components/asset-viewer/actions/UnstackAction.svelte';
  import LibraryCareRepairDialog from '$lib/components/frameleaf/LibraryCareRepairDialog.svelte';
  import ViewerChooserDialog, { type ViewerChooserPick } from '$lib/components/frameleaf/ViewerChooserDialog.svelte';
  import MenuOption from '$lib/components/shared-components/context-menu/MenuOption.svelte';
  import { AssetAction } from '$lib/constants';
  import { mayLeave } from '$lib/frameleaf/may-leave';
  import { isRevealedLock } from '$lib/frameleaf/session-access.svelte';
  import { canSendCopies, sendCopyPermitted } from '$lib/frameleaf/send-copy';
  import { filmstrip } from '$lib/frameleaf/look2-filmstrip.svelte';
  import { look } from '$lib/frameleaf/look.svelte';
  import { menuName } from '$lib/frameleaf/menu-name';
  import { isJpegName } from '$lib/frameleaf/library-care';
  import { orderPrints } from '$lib/frameleaf/prints/entry';
  import { folderOf } from '$lib/frameleaf/viewer-headline';
  import { isImageAsset, isVideoAsset } from '$lib/frameleaf/viewer-media';
  import {
    viewerMenuChooser,
    viewerMenuGroups,
    viewerMenuLabelKey,
    viewerMenuSections,
    type ViewerActionId,
    type ViewerMenuContext,
    type ViewerMenuGroup,
    type ViewerMenuSectionId,
  } from '$lib/frameleaf/viewer-menu';
  import { imageViewingPreference } from '$lib/frameleaf/viewer-preferences';
  import type { FullscreenControl } from '$lib/frameleaf/viewer/viewer-session.svelte';
  import { assetViewerManager } from '$lib/managers/asset-viewer-manager.svelte';
  import { authManager } from '$lib/managers/auth-manager.svelte';
  import { castManager, CastDestinationType } from '$lib/managers/cast-manager.svelte';
  import { featureFlagsManager } from '$lib/managers/feature-flags-manager.svelte';
  import { getAlbumAssetActions } from '$lib/services/album.service';
  import { getGlobalActions } from '$lib/services/app.service';
  import { explainOnlyPreview, getAssetActions, showsEdit } from '$lib/services/asset.service';
  import { openScanSplit } from '$lib/services/scan-split.service.svelte';
  import { SlideshowState, slideshowStore } from '$lib/stores/slideshow.store';
  import { getSharedLink } from '$lib/utils';
  import { downloadAssetFile } from '$lib/utils/asset-utils';
  import { handleError } from '$lib/utils/handle-error';
  import { toTimelineAsset } from '$lib/utils/timeline-util';
  import {
    AlbumUserRole,
    AssetVisibility,
    getAllAlbums,
    updatePerson,
    type AlbumResponseDto,
    type AssetResponseDto,
    type PersonResponseDto,
    type StackResponseDto,
  } from '@frameleaf/sdk';
  import { modalManager, toastManager, type ActionItem } from '@frameleaf/ui';
  import {
    mdiAccountCircleOutline,
    mdiCheckCircleOutline,
    mdiCogOutline,
    mdiDeleteForeverOutline,
    mdiDeleteRestore,
    mdiExportVariant,
    mdiEyeOffOutline,
    mdiEyeOutline,
    mdiFullscreen,
    mdiFullscreenExit,
    mdiImageAlbum,
    mdiImageBrokenVariant,
    mdiImageMultipleOutline,
    mdiLayersOutline,
    mdiMapMarkerOutline,
    mdiMonitor,
    mdiPause,
    mdiPlayCircleOutline,
    mdiPrinterOutline,
    mdiWrenchOutline,
  } from '@mdi/js';
  import { MediaQuery } from 'svelte/reactivity';
  import { t, type Translations } from 'svelte-i18n';

  type Props = {
    asset: AssetResponseDto;
    album?: AlbumResponseDto;
    stack?: StackResponseDto | null;
    preAction: PreAction;
    onAction: OnAction;
    /** The viewer can move to another item, so the slideshow and filmstrip are meaningful. */
    canNavigateCollection?: boolean;
    /** The caller supplied a real list of neighbours for a filmstrip. */
    canShowFilmstrip?: boolean;
    /** FL-1457 (N1): the phone's toolbar has no room for Full screen, so it is the menu's last item. */
    onToggleFullscreen?: () => void;
    fullscreen?: boolean;
    /** What the control does: real full screen, or Hide controls where the page cannot go full screen. */
    fullscreenControl?: FullscreenControl;
    /** The bar is the short one (2.0 Everyday), so what it leaves out is here at every width. */
    allTools?: boolean;
  };

  let {
    asset,
    album,
    stack = null,
    preAction,
    onAction,
    canNavigateCollection = false,
    canShowFilmstrip = false,
    onToggleFullscreen,
    fullscreen = false,
    fullscreenControl,
    allTools = false,
  }: Props = $props();

  // The top bar's Full screen is left out at the viewer's phone width only (AssetViewerNavBar `.fl-roomy-only`).
  const phone = new MediaQuery('max-width: 700px');
  const control = $derived<FullscreenControl>(fullscreenControl ?? (fullscreen ? 'exit' : 'enter'));
  const FULLSCREEN_ROW: Record<FullscreenControl, { icon: string; label: Translations }> = {
    enter: { icon: mdiFullscreen, label: 'frameleaf_viewer_enter_fullscreen' },
    exit: { icon: mdiFullscreenExit, label: 'frameleaf_viewer_exit_fullscreen' },
    hide: { icon: mdiEyeOffOutline, label: 'frameleaf_viewer_hide_controls' },
    show: { icon: mdiEyeOutline, label: 'frameleaf_viewer_show_controls' },
  };

  const sharedLink = getSharedLink();
  const { slideshowState } = slideshowStore;
  const Actions = $derived(getAssetActions($t, { ...asset, stackPrimaryAssetId: stack?.primaryAssetId }, album));
  const { Cast } = $derived(getGlobalActions($t));

  const userId = $derived(authManager.authenticated ? authManager.user.id : undefined);
  const isOwner = $derived(!!userId && asset.ownerId === userId);

  /** Albums a user may change: their own, or one shared with them as an editor (`Permission.AlbumUpdate`). */
  const canEditAlbum = (candidate: AlbumResponseDto) =>
    !!userId &&
    candidate.albumUsers.some(
      ({ user, role }) => user.id === userId && (role === AlbumUserRole.Owner || role === AlbumUserRole.Editor),
    );

  const isLocked = $derived(asset.visibility === AssetVisibility.Locked);
  // The server takes a photo out of an album, or makes it the cover, only for the album's owner and editors.
  const contextAlbumEditable = $derived(!!album && canEditAlbum(album));

  /**
   * The albums that hold this item and whose cover the user may set, for the album chooser. They are
   * read only when the chooser could be offered (a still that is not Locked, outside an album the user
   * may change), after the viewer settles on the item, so stepping through a slideshow reads nothing.
   */
  let coverAlbums = $state<AlbumResponseDto[]>([]);
  $effect(() => {
    const id = asset.id;
    coverAlbums = [];
    if (!userId || sharedLink || !isImageAsset(asset) || isLocked || asset.isTrashed || contextAlbumEditable) {
      return;
    }
    let cancelled = false;
    const timer = setTimeout(() => {
      getAllAlbums({ assetId: id })
        .then((albums) => {
          if (!cancelled && asset.id === id) {
            coverAlbums = albums.filter((candidate) => canEditAlbum(candidate));
          }
        })
        .catch(() => {
          // The entry stays hidden; nothing was changed.
        });
    }, 250);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  });

  /** The people tagged in the item, named and not hidden: the person chooser's rows. */
  const taggedPeople = $derived(
    (asset.people ?? []).filter((candidate) => !!candidate.name && !candidate.isHidden) as PersonResponseDto[],
  );

  const context: ViewerMenuContext = $derived({
    isVideo: isVideoAsset(asset),
    isImage: isImageAsset(asset),
    isOwner,
    isTrashed: asset.isTrashed,
    isLocked,
    mayLeave: mayLeave(asset),
    isArchived: asset.isArchived,
    // An edited file or the owner's current develop version: Download is that, so the original is offered too.
    isEdited: showsEdit(asset),
    isSharedLink: !!sharedLink,
    canDownload: authManager.authenticated,
    canSendCopy: canSendCopies() && sendCopyPermitted(),
    canCopyImage: assetViewerManager.canCopyImage(),
    hasStack: !!stack,
    stackSize: stack?.assets.length ?? 0,
    isStackPrimary: !!stack && stack.primaryAssetId === asset.id,
    hasAlbumContext: !!album,
    canEditAlbum: contextAlbumEditable,
    canSetAlbumCover: contextAlbumEditable,
    albumCoverChoices: coverAlbums.length,
    peopleChoices: taggedPeople.length,
    hasOriginalPath: !!folderOf(asset.originalPath),
    hasCoordinates: typeof asset.exifInfo?.latitude === 'number' && typeof asset.exifInfo?.longitude === 'number',
    hasCastDestination:
      castManager.availableDestinations.length > 0 &&
      castManager.availableDestinations[0].type === CastDestinationType.GCAST,
    smartSearchEnabled: featureFlagsManager.value.smartSearch,
    foldersEnabled: authManager.authenticated && authManager.preferences.folders.enabled,
    canNavigateCollection,
    canShowFilmstrip,
    filmstripShown: filmstrip.shown,
    slideshowPlaying: $slideshowState === SlideshowState.PlaySlideshow,
    // the server checks the file when asked; the owner's own JPEGs only (FL-1273)
    canRepair: isOwner && isImageAsset(asset) && !asset.isTrashed && isJpegName(asset.originalFileName),
    canSplitScan:
      isOwner && !sharedLink && isImageAsset(asset) && !asset.duration && !asset.isTrashed && !asset.isOffline,
  });

  const repairPhoto = (source: AssetResponseDto) =>
    modalManager.show(LibraryCareRepairDialog, {
      assetId: source.id,
      name: source.originalFileName,
      onRepaired: () =>
        toastManager.primary($t('library_care_repair_done', { values: { name: source.originalFileName } })),
    });

  const stillExportFormats = $derived(
    isImageAsset(asset) &&
      !asset.duration &&
      !asset.isEdited &&
      !isLocked &&
      !asset.isTrashed &&
      authManager.authenticated &&
      !sharedLink
      ? ([
          'sdr-jpeg',
          ...(asset.imageEncoding?.reconstructionAvailable && asset.imageEncoding.dynamicRange === 'hdr'
            ? (featureFlagsManager.value.imageCapabilities?.export ?? []).filter(
                (format) => format === 'hdr-jpeg' || format === 'hdr-heic',
              )
            : []),
        ] as ('sdr-jpeg' | 'hdr-jpeg' | 'hdr-heic')[])
      : [],
  );
  const exportStill = (format: 'sdr-jpeg' | 'hdr-jpeg' | 'hdr-heic') => {
    // a still is made from the original: with only a preview left, it says so instead (FL-1338)
    if (explainOnlyPreview(asset, $t)) {
      return;
    }
    downloadAssetFile({
      id: asset.id,
      edited: false,
      format,
      // FL-2112: only an HDR copy says what it is, so it never clashes with the original or the JPEG copy
      filename: `${asset.originalFileName.replace(/\.[^.]+$/, '')}${format === 'sdr-jpeg' ? '' : '-HDR'}.${format === 'hdr-heic' ? 'heic' : 'jpg'}`,
    });
  };

  const groups: ViewerMenuGroup[] = $derived(viewerMenuGroups(context));

  // Rows that are not actions keep their section: the still exports, Full screen on a phone, the display choice.
  const fullscreenInMenu = $derived(!!onToggleFullscreen && (allTools || phone.current));
  const imageDisplayInMenu = $derived(isImageAsset(asset) && !asset.duration);
  const menu = $derived(
    viewerMenuSections(groups, [
      ...(stillExportFormats.length > 0 && groups.some((group) => group.items.includes('download'))
        ? (['share'] as const)
        : []),
      ...(fullscreenInMenu || imageDisplayInMenu ? (['viewer'] as const) : []),
    ]),
  );
  /** The one section that is open; opening another closes it. */
  let openSection = $state<ViewerMenuSectionId | null>(null);
  // Another item starts with every section closed (the menu stays mounted between items).
  $effect.pre(() => {
    void asset.id;
    openSection = null;
  });
  const SECTION_ICONS: Record<ViewerMenuSectionId, string> = {
    share: mdiExportVariant,
    stack: mdiLayersOutline,
    'set-as': mdiAccountCircleOutline,
    'go-to': mdiMapMarkerOutline,
    fix: mdiWrenchOutline,
    viewer: mdiMonitor,
  };
  /** FL-2513: the 2.0 menus take capitals in English, as the grid's right-click menu does. */
  const name: typeof $menuName = $derived(look.isV2 ? $menuName : $t);
  const label = (id: ViewerActionId) => name(viewerMenuLabelKey(id, context));
  const run = (action: ActionItem) => action.onAction(action);

  const setAlbumCover = (target: AlbumResponseDto, source: AssetResponseDto) =>
    run(getAlbumAssetActions($t, target, source).SetCover);

  const setPersonFeatured = async (target: PersonResponseDto, source: AssetResponseDto) => {
    const isCurrentSession = authManager.captureSession();
    try {
      const updated = await updatePerson({ id: target.id, personUpdateDto: { featureFaceAssetId: source.id } });
      if (!isCurrentSession()) {
        return;
      }
      onAction({ type: AssetAction.SET_PERSON_FEATURED_PHOTO, asset: source, person: { ...target, ...updated } });
      toastManager.primary($t('feature_photo_updated'));
    } catch (error) {
      if (isCurrentSession()) {
        handleError(error, $t('errors.unable_to_set_feature_photo'));
      }
    }
  };

  const choose = async (id: 'set-album-cover' | 'set-person-featured') => {
    const source = asset;
    const isCurrentSession = authManager.captureSession();
    const kind = viewerMenuChooser(id, context);
    if (kind === null && album) {
      await setAlbumCover(album, source);
      return;
    }
    const pick: ViewerChooserPick | undefined = await modalManager.show(ViewerChooserDialog, {
      kind: kind ?? 'album',
      albums: coverAlbums,
      people: taggedPeople,
    });
    if (!isCurrentSession()) {
      return;
    }
    if (pick?.kind === 'album') {
      await setAlbumCover(pick.album, source);
    } else if (pick?.kind === 'person') {
      await setPersonFeatured(pick.person, source);
    }
  };

  const toggleSlideshow = () =>
    slideshowState.set(
      $slideshowState === SlideshowState.PlaySlideshow ? SlideshowState.PauseSlideshow : SlideshowState.PlaySlideshow,
    );

  // Closing the settings returns focus to the More button they were opened from (MediaViewer.jsx:740-744).
  const openSlideshowSettings = () => {
    slideshowStore.openSettings(
      document.querySelector<HTMLElement>(
        '[data-testid="asset-viewer-navbar-actions"] [data-viewer-more] [aria-haspopup]',
      ),
    );
  };
</script>

<!-- One entry of the menu: every id maps to an existing production action. -->
{#snippet entry(id: ViewerActionId)}
  {#if id === 'download'}
    <MenuOption icon={Actions.Download.icon} text={label('download')} onClick={() => run(Actions.Download)} />
  {:else if id === 'download-original'}
    <MenuOption
      icon={Actions.DownloadOriginal.icon}
      text={label('download-original')}
      onClick={() => run(Actions.DownloadOriginal)}
    />
  {:else if id === 'send-copy'}
    <MenuOption icon={Actions.SendCopy.icon} text={label('send-copy')} onClick={() => run(Actions.SendCopy)} />
  {:else if id === 'copy-image'}
    <MenuOption icon={Actions.Copy.icon} text={label('copy-image')} onClick={() => run(Actions.Copy)} />
  {:else if id === 'restore'}
    <MenuOption icon={mdiDeleteRestore} text={label('restore')} onClick={() => restoreFromTrash({ asset, onAction })} />
  {:else if id === 'delete-permanently'}
    <MenuOption
      icon={mdiDeleteForeverOutline}
      text={label('delete-permanently')}
      danger
      onClick={() => confirmAndDeletePermanently({ asset, preAction, onAction })}
    />
  {:else if id === 'add-to-album'}
    <MenuOption icon={Actions.AddToAlbum.icon} text={label('add-to-album')} onClick={() => run(Actions.AddToAlbum)} />
  {:else if id === 'remove-from-album'}
    <MenuOption
      icon={Actions.RemoveFromAlbum.icon}
      text={label('remove-from-album')}
      onClick={() => run(Actions.RemoveFromAlbum)}
    />
  {:else if id === 'archive' || id === 'unarchive'}
    <ArchiveAction {asset} {onAction} {preAction} text={look.isV2 ? label(id) : undefined} />
  {:else if id === 'set-visibility-locked'}
    <SetVisibilityAction
      asset={toTimelineAsset(asset)}
      {onAction}
      {preAction}
      text={look.isV2 ? label(id) : undefined}
    />
  {:else if id === 'add-to-stack'}
    <AddToStackAction {asset} {stack} {onAction} text={label('add-to-stack')} />
  {:else if id === 'unstack' && stack}
    <UnstackAction {stack} {onAction} text={label('unstack')} />
  {:else if id === 'stack-keep-this' && stack}
    <KeepThisDeleteOthersAction {stack} {asset} {onAction} text={label('stack-keep-this')} />
  {:else if id === 'stack-set-primary' && stack}
    <SetStackPrimaryAsset {stack} {asset} {onAction} text={label('stack-set-primary')} />
  {:else if id === 'stack-remove-this' && stack}
    <RemoveAssetFromStack {asset} {stack} {onAction} text={label('stack-remove-this')} />
  {:else if id === 'set-album-cover'}
    <MenuOption icon={mdiImageAlbum} text={label('set-album-cover')} onClick={() => choose('set-album-cover')} />
  {:else if id === 'set-person-featured'}
    <MenuOption
      icon={mdiAccountCircleOutline}
      text={label('set-person-featured')}
      onClick={() => choose('set-person-featured')}
    />
  {:else if id === 'set-profile-picture'}
    <MenuOption
      icon={Actions.SetProfilePicture.icon}
      text={label('set-profile-picture')}
      onClick={() => run(Actions.SetProfilePicture)}
    />
  {:else if id === 'view-in-timeline'}
    <MenuOption
      icon={Actions.ViewInTimeline.icon}
      text={label('view-in-timeline')}
      onClick={() => run(Actions.ViewInTimeline)}
    />
  {:else if id === 'find-similar'}
    <MenuOption icon={Actions.ViewSimilar.icon} text={label('find-similar')} onClick={() => run(Actions.ViewSimilar)} />
  {:else if id === 'view-on-map'}
    <MenuOption icon={Actions.ViewOnMap.icon} text={label('view-on-map')} onClick={() => run(Actions.ViewOnMap)} />
  {:else if id === 'open-folder'}
    <MenuOption
      icon={Actions.ShowInFolder.icon}
      text={label('open-folder')}
      onClick={() => run(Actions.ShowInFolder)}
    />
  {:else if id === 'refresh-faces'}
    <MenuOption
      icon={Actions.RefreshFacesJob.icon}
      text={label('refresh-faces')}
      onClick={() => run(Actions.RefreshFacesJob)}
    />
  {:else if id === 'refresh-metadata'}
    <MenuOption
      icon={Actions.RefreshMetadataJob.icon}
      text={label('refresh-metadata')}
      onClick={() => run(Actions.RefreshMetadataJob)}
    />
  {:else if id === 'refresh-thumbnails'}
    <MenuOption
      icon={Actions.RegenerateThumbnailJob.icon}
      text={label('refresh-thumbnails')}
      onClick={() => run(Actions.RegenerateThumbnailJob)}
    />
  {:else if id === 'repair-photo'}
    <MenuOption icon={mdiImageBrokenVariant} text={label('repair-photo')} onClick={() => repairPhoto(asset)} />
  {:else if id === 'split-scan'}
    <MenuOption icon={mdiImageMultipleOutline} text={label('split-scan')} onClick={() => openScanSplit(asset.id)} />
  {:else if id === 'refresh-encoded'}
    <MenuOption
      icon={Actions.TranscodeVideoJob.icon}
      text={label('refresh-encoded')}
      onClick={() => run(Actions.TranscodeVideoJob)}
    />
  {:else if id === 'tag-people'}
    <MenuOption icon={Actions.TagPeople.icon} text={label('tag-people')} onClick={() => run(Actions.TagPeople)} />
  {:else if id === 'cast'}
    <MenuOption icon={Cast.icon} text={label('cast')} onClick={() => run(Cast)} />
  {:else if id === 'toggle-filmstrip'}
    <MenuOption
      icon={Actions.ToggleFilmstrip.icon}
      text={label('toggle-filmstrip')}
      onClick={() => filmstrip.toggle()}
    />
  {:else if id === 'play-slideshow'}
    <MenuOption
      icon={context.slideshowPlaying ? mdiPause : mdiPlayCircleOutline}
      text={label('play-slideshow')}
      onClick={toggleSlideshow}
    />
  {:else if id === 'slideshow-settings'}
    <MenuOption icon={mdiCogOutline} text={label('slideshow-settings')} onClick={openSlideshowSettings} />
  {/if}
{/snippet}

<!-- FL-1811: the everyday actions stay in view; the rest sits in sections that open in place, one at a time. -->
{#each menu.top as id (id)}
  {@render entry(id)}
{/each}
<!-- FL-1066 (approved mock FL-857): a print of this photo; never for a video, a trashed or shared-link item. A Locked one
     prints for its owner alone, after the PIN, and never as a partner's copy (as the server has it). -->
{#if featureFlagsManager.value.prints && userId && !sharedLink && isImageAsset(asset) && !asset.isTrashed && (!isLocked || (isOwner && isRevealedLock(asset) && !asset.origin))}
  <MenuOption
    icon={mdiPrinterOutline}
    text={name('frameleaf_prints_order_prints')}
    onClick={() => void orderPrints([asset.id])}
  />
{/if}

{#each menu.sections as section (section.id)}
  <MenuOption
    icon={SECTION_ICONS[section.id]}
    text={name(section.labelKey)}
    expanded={openSection === section.id}
    onClick={() => (openSection = openSection === section.id ? null : section.id)}
  />
  {#if openSection === section.id}
    {#if section.id === 'share'}
      {#each stillExportFormats as format (format)}
        <MenuOption
          icon={Actions.Download.icon}
          text={name(
            format === 'sdr-jpeg'
              ? 'frameleaf_editor_export_sdr_jpeg'
              : format === 'hdr-jpeg'
                ? 'frameleaf_editor_export_hdr_jpeg'
                : 'frameleaf_editor_export_hdr_heic',
          )}
          onClick={() => exportStill(format)}
        />
      {/each}
    {/if}
    {#each section.items as id (id)}
      {@render entry(id)}
    {/each}
    {#if section.id === 'viewer'}
      <!-- FL-1457 (N1): the phone's toolbar has no room for it, so Full screen ends the Viewer section there. -->
      {#if fullscreenInMenu}
        <MenuOption
          icon={FULLSCREEN_ROW[control].icon}
          text={name(FULLSCREEN_ROW[control].label)}
          onClick={() => onToggleFullscreen?.()}
        />
      {/if}
      {#if imageDisplayInMenu}
        <MenuOption
          text={`${name('frameleaf_image_display')}: ${name('frameleaf_image_display_auto')}`}
          subtitle={$imageViewingPreference === 'auto' ? $t('selected') : ''}
          icon={$imageViewingPreference === 'auto' ? mdiCheckCircleOutline : undefined}
          onClick={() => imageViewingPreference.set('auto')}
        />
        <MenuOption
          text={`${name('frameleaf_image_display')}: ${name('frameleaf_image_display_sdr')}`}
          subtitle={$imageViewingPreference === 'sdr' ? $t('selected') : ''}
          icon={$imageViewingPreference === 'sdr' ? mdiCheckCircleOutline : undefined}
          onClick={() => imageViewingPreference.set('sdr')}
        />
      {/if}
    {/if}
  {/if}
{/each}
