import {
  AssetJobName,
  AssetMediaSize,
  AssetTypeEnum,
  AssetVisibility,
  DownloadFormat,
  getAssetInfo,
  removeAssetFromAlbum,
  runAssetJobs,
  updateAsset,
  type AlbumResponseDto,
  type AssetJobsDto,
  type AssetResponseDto,
} from '@frameleaf/sdk';
import { modalManager, toastManager, type ActionItem } from '@frameleaf/ui';
import {
  mdiAccountCircleOutline,
  mdiAlertOutline,
  mdiCogRefreshOutline,
  mdiCompare,
  mdiContentCopy,
  mdiDatabaseRefreshOutline,
  mdiDownload,
  mdiDownloadBox,
  mdiExportVariant,
  mdiFaceRecognition,
  mdiFilmstrip,
  mdiFolderOpenOutline,
  mdiHeadSyncOutline,
  mdiHeart,
  mdiHeartOutline,
  mdiImageRefreshOutline,
  mdiImageRemoveOutline,
  mdiImageSearch,
  mdiInformationOutline,
  mdiMagnifyMinusOutline,
  mdiMagnifyPlusOutline,
  mdiMapMarkerOutline,
  mdiMotionPauseOutline,
  mdiMotionPlayOutline,
  mdiPanorama,
  mdiPanoramaVariantOutline,
  mdiPlus,
  mdiPresentationPlay,
  mdiShareVariantOutline,
  mdiTagPlusOutline,
  mdiTune,
} from '@mdi/js';
import type { MessageFormatter, Translations } from 'svelte-i18n';
import { get } from 'svelte/store';
import { goto } from '$app/navigation';
import ShareSheetModal from '$lib/components/frameleaf/ShareSheetModal.svelte';
import { ProjectionType } from '$lib/constants';
import { isChildAccount } from '$lib/frameleaf/child-account';
import { askDownloadFormat, convertedFileName } from '$lib/frameleaf/download-format';
import { filmstrip } from '$lib/frameleaf/look2-filmstrip.svelte';
import { mayLeave } from '$lib/frameleaf/may-leave';
import { currentDevelopPlaybackRevision } from '$lib/frameleaf/playback-revision.svelte';
import { canSendCopies, isSendable, sendCopiesWithFeedback, sendCopyPermitted } from '$lib/frameleaf/send-copy';
import { actsAsRegular } from '$lib/frameleaf/session-access.svelte';
import { commandCenterUrl } from '$lib/frameleaf/settings-areas';
import { toastAction } from '$lib/frameleaf/toast';
import { folderOf } from '$lib/frameleaf/viewer-headline';
import { isPanorama, isStitchedVideoProjection } from '$lib/frameleaf/viewer-media';
import { assetViewerManager } from '$lib/managers/asset-viewer-manager.svelte';
import { authManager } from '$lib/managers/auth-manager.svelte';
import { eventManager } from '$lib/managers/event-manager.svelte';
import { featureFlagsManager } from '$lib/managers/feature-flags-manager.svelte';
import AssetAddToAlbumModal from '$lib/modals/AssetAddToAlbumModal.svelte';
import { Route } from '$lib/route';
import { SlideshowState, slideshowStore } from '$lib/stores/slideshow.store';
import { downloadUrl, getAssetMediaUrl, getSharedLink, sleep } from '$lib/utils';
import { downloadAssetFile } from '$lib/utils/asset-utils';
import { handleError } from '$lib/utils/handle-error';
import { getFormatter } from '$lib/utils/i18n';

const NON_EDITABLE_EXTENSIONS = ['.insp', '.gif', '.svg'] as const;
const SAFARI_MULTI_DOWNLOAD_DELAY_MS = 500;

const JOB_TOAST_KEYS: Record<AssetJobName, Translations> = {
  [AssetJobName.RefreshFaces]: 'refreshing_faces',
  [AssetJobName.RefreshMetadata]: 'refreshing_metadata',
  [AssetJobName.RefreshOcr]: 'frameleaf_documents_reading_again',
  [AssetJobName.RegenerateThumbnail]: 'regenerating_thumbnails',
  [AssetJobName.TranscodeVideo]: 'refreshing_encoded_video',
};

interface DownloadPart {
  id: string;
  filename: string;
  size?: number;
  revisionId?: string;
  format?: 'jpeg' | 'web';
}

const isEditableMedia = (asset: AssetResponseDto): boolean => {
  if (asset.type !== AssetTypeEnum.Image && asset.type !== AssetTypeEnum.Video) {
    return false;
  }

  if (asset.type === AssetTypeEnum.Video && Boolean(asset.livePhotoVideoId)) {
    return false;
  }

  const projection = asset.exifInfo?.projectionType;
  if (projection === ProjectionType.EQUIRECTANGULAR || isStitchedVideoProjection(projection)) {
    return false;
  }

  const lowerPath = asset.originalPath?.toLowerCase() ?? '';
  return NON_EDITABLE_EXTENSIONS.every((ext) => !lowerPath.endsWith(ext));
};

const isGeneratedEncodedVideoPath = (originalPath: string): boolean =>
  originalPath.split(/[\\/]/).slice(0, -1).includes('encoded-video');

const buildMotionFilename = (originalFileName: string): string => {
  const dotIndex = originalFileName.lastIndexOf('.');
  if (dotIndex > 0) {
    return `${originalFileName.slice(0, dotIndex)}-motion${originalFileName.slice(dotIndex)}`;
  }
  return `${originalFileName}-motion`;
};

const updateAssetFavoriteState = async (asset: AssetResponseDto, isFavorite: boolean) => {
  const $t = await getFormatter();

  try {
    const updated = await updateAsset({ id: asset.id, updateAssetDto: { isFavorite } });
    toastManager.primary($t(isFavorite ? 'added_to_favorites' : 'removed_from_favorites'));
    eventManager.emit('AssetUpdate', updated);
  } catch (error) {
    handleError(error, $t('errors.unable_to_add_remove_favorites', { values: { favorite: asset.isFavorite } }));
  }
};

const removeAssetsFromAlbum = async (assetIds: string[], album: AlbumResponseDto) => {
  const $t = await getFormatter();

  try {
    const outcomes = await removeAssetFromAlbum({
      id: album.id,
      bulkIdsDto: { ids: assetIds },
    });
    const removedCount = outcomes.filter((item) => item.success).length;
    toastManager.primary($t('assets_removed_count', { values: { count: removedCount } }));
    eventManager.emit('AlbumRemoveAssets', { assetIds, albumIds: [album.id] });
  } catch (error) {
    handleError(error, $t('errors.error_removing_assets_from_album'));
  }
};

const submitAssetJob = async (dto: AssetJobsDto) => {
  const $t = await getFormatter();

  try {
    await runAssetJobs({ assetJobsDto: dto });
    toastManager.primary($t(JOB_TOAST_KEYS[dto.name]));
  } catch (error) {
    handleError(error, $t('errors.unable_to_submit_job'));
  }
};

const buildAssetJobAction = (
  title: string,
  icon: string,
  jobName: AssetJobName,
  assetId: string,
  condition?: () => boolean,
): ActionItem => ({
  title,
  icon,
  ...(condition && { $if: condition }),
  onAction: () => submitAssetJob({ name: jobName, assetIds: [assetId] }),
});

/** Whether a slideshow can start from this asset. */
export const canPlaySlideshow = (asset: Pick<AssetResponseDto, 'visibility'>): boolean => actsAsRegular(asset);

/** Whether the viewer currently displays an edited version or active develop revision. */
export const showsEdit = (asset: Pick<AssetResponseDto, 'id' | 'ownerId' | 'isEdited'>): boolean =>
  asset.isEdited || currentDevelopPlaybackRevision(asset) !== null;

/**
 * Warn when only a preview remains because the original file is missing, linking to the Care view.
 * Returns true if the warning was shown and callers should stop.
 */
export const explainOnlyPreview = (asset: Pick<AssetResponseDto, 'fileProblem'>, $t: MessageFormatter): boolean => {
  const problem = asset.fileProblem;
  if (!problem?.missing) {
    return false;
  }

  toastAction($t('frameleaf_viewer_file_only_preview'), {
    label: $t('frameleaf_viewer_file_see_what_happened'),
    onAction: () => goto(commandCenterUrl('care', 'files', { file: problem.findingId })),
    tone: 'warning',
  });
  return true;
};

export const getAssetActions = (
  $t: MessageFormatter,
  asset: AssetResponseDto & { stackPrimaryAssetId?: string },
  album?: AlbumResponseDto,
) => {
  const sharedLink = getSharedLink();
  const currentUser = authManager.authenticated ? authManager.user : undefined;
  const isOwner = Boolean(currentUser && currentUser.id === asset.ownerId);
  const isAlbumOwner = Boolean(currentUser && currentUser.id === album?.albumUsers[0]?.user.id);
  const canToggleFavorite = isOwner || Boolean(currentUser && !sharedLink);
  const smartSearchEnabled = featureFlagsManager.value.smartSearch;

  const Share: ActionItem = {
    title: $t('share'),
    icon: mdiShareVariantOutline,
    $if: () =>
      Boolean(
        currentUser &&
        !sharedLink &&
        !asset.isTrashed &&
        mayLeave(asset) &&
        // somebody else's item can only be put in a public link, which a child account can't make
        (isOwner || !isChildAccount()),
      ),
    onAction: () =>
      modalManager.show(ShareSheetModal, {
        assetIds: [asset.id],
        assets: [
          {
            id: asset.id,
            isVideo: asset.type === AssetTypeEnum.Video,
            originalFileName: asset.originalFileName,
            size: asset.exifInfo?.fileSizeInByte ?? undefined,
            ownerId: asset.ownerId,
          },
        ],
        onlyPreview: () => explainOnlyPreview(asset, $t),
      }),
  };

  const Download: ActionItem = {
    title: $t(asset.livePhotoVideoId && showsEdit(asset) ? 'frameleaf_download_edited_still' : 'download'),
    icon: mdiDownload,
    shortcuts: { key: 'd', shift: true },
    $if: () => Boolean(currentUser) && (!sharedLink || sendCopyPermitted(sharedLink)),
    onAction: () => explainOnlyPreview(asset, $t) || handleDownloadAsset(asset, { edited: true }),
  };

  const DownloadOriginal: ActionItem = {
    title: $t('download_original'),
    icon: mdiDownloadBox,
    $if: () => Boolean(currentUser) && showsEdit(asset) && (!sharedLink || sendCopyPermitted(sharedLink)),
    onAction: () => explainOnlyPreview(asset, $t) || handleDownloadAsset(asset, { edited: false }),
  };

  const SharedLinkDownload: ActionItem = {
    ...Download,
    $if: () => Boolean(sharedLink) && sendCopyPermitted(sharedLink),
  };

  const SendCopy: ActionItem = {
    title: $t('frameleaf_send_copy'),
    icon: mdiExportVariant,
    $if: () => sendCopyPermitted(sharedLink) && isSendable(asset) && canSendCopies(),
    onAction: () => {
      if (!explainOnlyPreview(asset, $t)) {
        void sendCopiesWithFeedback([asset.id]);
      }
    },
  };

  const PlayMotionPhoto: ActionItem = {
    title: $t('play_motion_photo'),
    icon: mdiMotionPlayOutline,
    $if: () => Boolean(asset.livePhotoVideoId) && !assetViewerManager.isPlayingMotionPhoto,
    onAction: () => {
      assetViewerManager.isPlayingMotionPhoto = true;
    },
  };

  const StopMotionPhoto: ActionItem = {
    title: $t('stop_motion_photo'),
    icon: mdiMotionPauseOutline,
    $if: () => Boolean(asset.livePhotoVideoId) && assetViewerManager.isPlayingMotionPhoto,
    onAction: () => {
      assetViewerManager.isPlayingMotionPhoto = false;
    },
  };

  const PlaySlideshow: ActionItem = {
    title: $t('frameleaf_viewer_play_slideshow'),
    icon: mdiPresentationPlay,
    $if: () => canPlaySlideshow(asset),
    onAction: () => slideshowStore.slideshowState.set(SlideshowState.PlaySlideshow),
  };

  const Favorite: ActionItem = {
    title: $t('to_favorite'),
    icon: mdiHeartOutline,
    $if: () => canToggleFavorite && !asset.isFavorite,
    onAction: () => updateAssetFavoriteState(asset, true),
    shortcuts: [{ key: 'f' }],
  };

  const Unfavorite: ActionItem = {
    title: $t('unfavorite'),
    icon: mdiHeart,
    $if: () => canToggleFavorite && asset.isFavorite,
    onAction: () => updateAssetFavoriteState(asset, false),
    shortcuts: [{ key: 'f' }],
  };

  const AddToAlbum: ActionItem = {
    title: $t('add_to_album'),
    icon: mdiPlus,
    shortcuts: [{ key: 'l' }],
    $if: () => !asset.isTrashed,
    onAction: () => modalManager.show(AssetAddToAlbumModal, { assetIds: [asset.id] }),
  };

  const RemoveFromAlbum: ActionItem = {
    title: $t('remove_from_album'),
    icon: mdiImageRemoveOutline,
    $if: () => Boolean(album) && (isOwner || isAlbumOwner),
    onAction: () => removeAssetsFromAlbum([asset.id], album!),
  };

  const Offline: ActionItem = {
    title: $t('asset_offline'),
    icon: mdiAlertOutline,
    color: 'danger',
    $if: () => asset.isOffline,
    onAction: () => assetViewerManager.toggleDetailPanel(),
  };

  const ZoomIn: ActionItem = {
    title: $t('zoom_image'),
    icon: mdiMagnifyPlusOutline,
    $if: () => assetViewerManager.canZoomIn(),
    onAction: () => assetViewerManager.emit('Zoom'),
  };

  const ZoomOut: ActionItem = {
    title: $t('zoom_image'),
    icon: mdiMagnifyMinusOutline,
    $if: () => assetViewerManager.canZoomOut(),
    onAction: () => assetViewerManager.emit('Zoom'),
  };

  const Copy: ActionItem = {
    title: $t('copy_image'),
    icon: mdiContentCopy,
    // FL-2277: the photo viewer's image stays bound after it unmounts, so a video must not offer it.
    $if: () => asset.type === AssetTypeEnum.Image && assetViewerManager.canCopyImage(),
    onAction: () => assetViewerManager.emit('Copy'),
  };

  const Info: ActionItem = {
    title: $t('frameleaf_viewer_information'),
    icon: mdiInformationOutline,
    $if: () => asset.hasMetadata,
    onAction: () => assetViewerManager.toggleDetailPanel(),
    shortcuts: { key: 'i' },
  };

  const Tag: ActionItem = {
    title: $t('add_tag'),
    icon: mdiTagPlusOutline,
    $if: () => isOwner && !asset.isTrashed && authManager.preferences.tags.enabled,
    onAction: () => {
      if (get(slideshowStore.slideshowState) === SlideshowState.PlaySlideshow) {
        slideshowStore.slideshowState.set(SlideshowState.PauseSlideshow);
      }
      assetViewerManager.focusDetailField('tags');
    },
    shortcuts: { key: 't' },
  };

  const TagPeople: ActionItem = {
    title: $t('tag_people'),
    icon: mdiFaceRecognition,
    $if: () => isOwner && asset.type === AssetTypeEnum.Image && !asset.isTrashed,
    onAction: () => assetViewerManager.toggleFaceEditMode(),
    shortcuts: { key: 'p' },
  };

  const Edit: ActionItem = {
    title: $t('editor'),
    icon: mdiTune,
    $if: () => !sharedLink && isOwner && !asset.isTrashed && isEditableMedia(asset),
    onAction: () => explainOnlyPreview(asset, $t) || assetViewerManager.openEditor(),
    shortcuts: [{ key: 'e' }],
  };

  const SetProfilePicture: ActionItem = {
    title: $t('set_as_profile_picture'),
    icon: mdiAccountCircleOutline,
    $if: () => isOwner && asset.type === AssetTypeEnum.Image && asset.visibility !== AssetVisibility.Locked,
    onAction: async () => {
      const { default: ProfileImageCropperModal } = await import('$lib/modals/ProfileImageCropperModal.svelte');
      return modalManager.show(ProfileImageCropperModal, { asset });
    },
  };

  const ViewInTimeline: ActionItem = {
    title: $t('show_in_timeline'),
    icon: mdiImageSearch,
    $if: () => isOwner && !asset.isTrashed,
    onAction: () => {
      const targetId = asset.stackPrimaryAssetId ?? asset.id;
      if (!actsAsRegular(asset)) {
        return goto(Route.locked({ at: targetId }));
      }
      return goto(asset.isArchived ? Route.archive({ at: targetId }) : Route.photos({ at: targetId }));
    },
  };

  const ViewSimilar: ActionItem = {
    title: $t('view_similar_photos'),
    icon: mdiCompare,
    $if: () => actsAsRegular(asset) && !asset.isArchived && !asset.isTrashed && smartSearchEnabled,
    onAction: () => goto(Route.search({ queryAssetId: asset.stackPrimaryAssetId ?? asset.id })),
  };

  const ViewOnMap: ActionItem = {
    title: $t('frameleaf_viewer_view_on_map'),
    icon: mdiMapMarkerOutline,
    $if: () =>
      typeof asset.exifInfo?.latitude === 'number' &&
      typeof asset.exifInfo?.longitude === 'number' &&
      actsAsRegular(asset),
    onAction: () => goto(Route.map({ zoom: 14, lat: asset.exifInfo!.latitude!, lng: asset.exifInfo!.longitude! })),
  };

  const ShowInFolder: ActionItem = {
    title: $t('frameleaf_viewer_show_in_folder'),
    icon: mdiFolderOpenOutline,
    $if: () =>
      isOwner &&
      !sharedLink &&
      authManager.authenticated &&
      authManager.preferences.folders.enabled &&
      Boolean(folderOf(asset.originalPath)),
    onAction: () => goto(Route.folders({ path: folderOf(asset.originalPath) ?? undefined })),
  };

  const ToggleFilmstrip: ActionItem = {
    title: filmstrip.shown ? $t('frameleaf_viewer_hide_filmstrip') : $t('frameleaf_viewer_show_filmstrip'),
    icon: mdiFilmstrip,
    onAction: () => filmstrip.toggle(),
    shortcuts: [{ key: 'f', shift: true }],
  };

  const PanoramaLookAround: ActionItem = {
    title: assetViewerManager.isPanoramaFlattened
      ? $t('frameleaf_viewer_look_around_panorama')
      : $t('frameleaf_viewer_fit_panorama'),
    icon: assetViewerManager.isPanoramaFlattened ? mdiPanorama : mdiPanoramaVariantOutline,
    $if: () => isPanorama(asset),
    onAction: () => assetViewerManager.togglePanoramaView(),
  };

  const RefreshFacesJob = buildAssetJobAction(
    $t('refresh_faces'),
    mdiHeadSyncOutline,
    AssetJobName.RefreshFaces,
    asset.id,
  );
  const RefreshMetadataJob = buildAssetJobAction(
    $t('refresh_metadata'),
    mdiDatabaseRefreshOutline,
    AssetJobName.RefreshMetadata,
    asset.id,
  );
  const RegenerateThumbnailJob = buildAssetJobAction(
    $t('refresh_thumbnails'),
    mdiImageRefreshOutline,
    AssetJobName.RegenerateThumbnail,
    asset.id,
  );
  const TranscodeVideoJob = buildAssetJobAction(
    $t('refresh_encoded_videos'),
    mdiCogRefreshOutline,
    AssetJobName.TranscodeVideo,
    asset.id,
    () => asset.type === AssetTypeEnum.Video,
  );

  return {
    Share,
    Download,
    DownloadOriginal,
    SharedLinkDownload,
    SendCopy,
    Offline,
    Info,
    Favorite,
    Unfavorite,
    PlayMotionPhoto,
    StopMotionPhoto,
    PlaySlideshow,
    AddToAlbum,
    RemoveFromAlbum,
    ZoomIn,
    ZoomOut,
    Copy,
    Tag,
    TagPeople,
    Edit,
    SetProfilePicture,
    ViewInTimeline,
    ViewSimilar,
    ViewOnMap,
    ShowInFolder,
    ToggleFilmstrip,
    PanoramaLookAround,
    RefreshFacesJob,
    RefreshMetadataJob,
    RegenerateThumbnailJob,
    TranscodeVideoJob,
  };
};

export const handleDownloadAsset = async (asset: AssetResponseDto, { edited }: { edited: boolean }): Promise<void> => {
  const isSameSession = authManager.captureSession();
  const capturedParams = { ...authManager.params };
  const capturedSharedLink = authManager.isSharedLink;

  const isContextActive = (): boolean =>
    isSameSession() &&
    capturedSharedLink === authManager.isSharedLink &&
    capturedParams.key === authManager.params.key &&
    capturedParams.slug === authManager.params.slug;

  const selectedFormat =
    asset.type === AssetTypeEnum.Image
      ? await askDownloadFormat({ count: 1, info: { assetIds: [asset.id] }, withEdits: edited })
      : DownloadFormat.Original;

  if (!selectedFormat || !isContextActive()) {
    return;
  }

  const conversionFormat = selectedFormat === DownloadFormat.Original ? undefined : selectedFormat;
  const activeRevisionId = (edited && currentDevelopPlaybackRevision(asset)) || undefined;

  const parts: DownloadPart[] = [
    {
      id: asset.id,
      filename: conversionFormat ? convertedFileName(asset.originalFileName) : asset.originalFileName,
      size: asset.exifInfo?.fileSizeInByte ?? undefined,
      revisionId: conversionFormat ? undefined : activeRevisionId,
      format: conversionFormat,
    },
  ];

  // Include Live Photo companion motion clip only for unedited, unconverted originals.
  const shouldInspectMotion =
    Boolean(asset.livePhotoVideoId) && !conversionFormat && !(edited && (asset.isEdited || activeRevisionId));
  if (shouldInspectMotion && asset.livePhotoVideoId) {
    const motionAsset = await getAssetInfo({ ...capturedParams, id: asset.livePhotoVideoId });
    if (!isContextActive()) {
      return;
    }

    const allowEmbedded = authManager.authenticated && authManager.preferences.download.includeEmbeddedVideos;
    if (!isGeneratedEncodedVideoPath(motionAsset.originalPath) || allowEmbedded) {
      parts.push({
        id: asset.livePhotoVideoId,
        filename: buildMotionFilename(motionAsset.originalFileName),
        size: motionAsset.exifInfo?.fileSizeInByte ?? undefined,
      });
    }
  }

  if (authManager.isSharedLink) {
    for (const [index, part] of parts.entries()) {
      if (index > 0) {
        await sleep(SAFARI_MULTI_DOWNLOAD_DELAY_MS);
      }
      if (!isContextActive()) {
        return;
      }
      downloadUrl(
        getAssetMediaUrl({ id: part.id, size: AssetMediaSize.Original, edited, format: part.format }),
        part.filename,
      );
    }
    return;
  }

  for (const part of parts) {
    downloadAssetFile({
      id: part.id,
      filename: part.filename,
      edited,
      size: part.size,
      ...(part.revisionId && { revisionId: part.revisionId }),
      ...(part.format && { format: part.format }),
    });
  }
};
