import { AssetTypeEnum, getAssetInfo, type AlbumResponseDto } from '@frameleaf/sdk';
import { modalManager, toastManager } from '@frameleaf/ui';
import { mdiTune } from '@mdi/js';
import { get } from 'svelte/store';
import { afterEach, beforeEach, describe, expect, it, vi, vitest } from 'vitest';
import { askDownloadFormat } from '$lib/frameleaf/download-format';
import { resetPlaybackRevisions, setDevelopPlaybackRevision } from '$lib/frameleaf/playback-revision.svelte';
import { sendCopiesWithFeedback } from '$lib/frameleaf/send-copy';
import { assetViewerManager } from '$lib/managers/asset-viewer-manager.svelte';
import * as authModule from '$lib/managers/auth-manager.svelte';
import * as assetService from '$lib/services/asset.service';
import { SlideshowState, slideshowStore } from '$lib/stores/slideshow.store';
import * as utils from '$lib/utils';
import { downloadAssetFile } from '$lib/utils/asset-utils';
import { deferredPromise } from '@test-data/deferred';
import { assetFactory as buildAssetFactory } from '@test-data/factories/asset-factory';
import { preferencesFactory as buildPreferencesFactory } from '@test-data/factories/preferences-factory';
import { sharedLinkFactory as buildSharedLinkFactory } from '@test-data/factories/shared-link-factory';
import { userAdminFactory as buildUserAdminFactory } from '@test-data/factories/user-factory';

const { authManager } = authModule;
const { getAssetActions, handleDownloadAsset } = assetService;
const { setSharedLink } = utils;
const assetFactory = buildAssetFactory;
const preferencesFactory = buildPreferencesFactory;
const sharedLinkFactory = buildSharedLinkFactory;
const userAdminFactory = buildUserAdminFactory;

vi.mock('@frameleaf/sdk');
vi.mock('@frameleaf/ui', () => ({
  modalManager: { show: vi.fn() },
  toastManager: { primary: vi.fn(), show: vi.fn() },
}));
vi.mock('$lib/frameleaf/send-copy', async (importOriginal) => ({
  ...(await importOriginal<typeof import('$lib/frameleaf/send-copy')>()),
  sendCopiesWithFeedback: vi.fn(),
}));
vi.mock('$lib/utils/i18n', () => ({ getFormatter: vi.fn(), getPreferredLocale: vi.fn() }));
vi.mock('$lib/utils/asset-utils', async (importOriginal) => ({
  ...(await importOriginal<typeof import('$lib/utils/asset-utils')>()),
  downloadAssetFile: vi.fn(),
}));
vi.mock('$lib/utils', async (importOriginal) => ({
  ...(await importOriginal<typeof import('$lib/utils')>()),
  sleep: vi.fn(),
}));
// FL-826: every download asks which format first; these tests answer Original unless they say otherwise.
const ask = vi.hoisted(() => ({ format: 'original' as string | undefined }));
vi.mock('$lib/frameleaf/download-format', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  askDownloadFormat: vi.fn(() => Promise.resolve(ask.format)),
}));
vi.mock('$lib/managers/feature-flags-manager.svelte', () => ({
  featureFlagsManager: { init: vi.fn(), loadFeatureFlags: vi.fn(), value: {} } as never,
}));

const resetActionSession = () => {
  authManager.reset();
  authManager.setPreferences(preferencesFactory.build());
  setSharedLink(undefined);
};

describe('getAssetActions', () => {
  beforeEach(resetActionSession);

  const ownerId = 'owner';

  const setOwnerUser = () => {
    authManager.setUser(userAdminFactory.build({ id: ownerId }));
  };

  const buildEditableVideo = (overrides = {}) =>
    assetFactory.build({
      ownerId,
      type: AssetTypeEnum.Video,
      originalPath: '/upload/video.mp4',
      originalFileName: 'video.mp4',
      width: 1920,
      height: 1080,
      duration: 10_000,
      ...overrides,
    });

  it('offers Copy image only on a photo, even with an image still bound from the last photo (FL-2277)', () => {
    setOwnerUser();
    const canCopy = vi.spyOn(assetViewerManager, 'canCopyImage').mockReturnValue(true);
    try {
      expect(getAssetActions(() => '', assetFactory.build({ ownerId, type: AssetTypeEnum.Image })).Copy.$if?.()).toBe(
        true,
      );
      expect(getAssetActions(() => '', buildEditableVideo()).Copy.$if?.()).toBe(false);
    } finally {
      canCopy.mockRestore();
    }
  });

  it('lets a member heart an item someone else owns, but never a shared link visitor (FL-786)', () => {
    authManager.setUser(userAdminFactory.build({ id: 'member' }));
    const asset = assetFactory.build({ ownerId, isFavorite: false });
    expect(getAssetActions(() => '', asset).Favorite.$if?.()).toBe(true);
    expect(getAssetActions(() => '', { ...asset, isFavorite: true }).Unfavorite.$if?.()).toBe(true);

    setSharedLink(sharedLinkFactory.build());
    expect(getAssetActions(() => '', asset).Favorite.$if?.()).toBe(false);
  });

  it.each([
    ['owner preview', ownerId],
    ['non-owner viewer', 'non-owner'],
  ])('disables SharedLinkDownload when downloads are forbidden (%s)', (_scenario, viewerId) => {
    authManager.setUser(userAdminFactory.build({ id: viewerId }));
    setSharedLink(sharedLinkFactory.build({ allowDownload: false }));
    const actions = getAssetActions(() => '', assetFactory.build({ ownerId }));
    expect(actions.SharedLinkDownload.$if?.()).toBe(false);
  });

  it('honors shared-link restrictions in the signed-in download commands', () => {
    setOwnerUser();
    const asset = assetFactory.build({ ownerId });
    expect(getAssetActions(() => '', asset).Download.$if?.()).toBe(true);
    setSharedLink(sharedLinkFactory.build({ userId: ownerId, allowDownload: false, showMetadata: false }));
    expect(getAssetActions(() => '', asset).Download.$if?.()).toBe(false);
  });

  it('hides Send a copy in the owner’s restricted shared-link preview', () => {
    vitest.stubGlobal('navigator', { share: vitest.fn(), canShare: () => true });
    try {
      setOwnerUser();
      const asset = assetFactory.build({ ownerId, isTrashed: false });
      expect(getAssetActions(() => '', asset).SendCopy.$if?.()).toBe(true);
      setSharedLink(sharedLinkFactory.build({ userId: ownerId, allowDownload: false, showMetadata: false }));
      expect(getAssetActions(() => '', asset).SendCopy.$if?.()).toBe(false);
    } finally {
      vitest.unstubAllGlobals();
    }
  });

  it('Send a copy explains that only a preview is left of a missing original, and sends nothing (FL-1338)', () => {
    setOwnerUser();
    const say = (key: string) => key;
    const missing = assetFactory.build({ ownerId, fileProblem: { findingId: 'finding-1', missing: true } });
    const action = getAssetActions(say as never, missing).SendCopy;
    action.onAction(action);
    expect(toastManager.show).toHaveBeenCalledWith(
      expect.objectContaining({ description: 'frameleaf_viewer_file_only_preview' }),
      expect.anything(),
    );
    expect(sendCopiesWithFeedback).not.toHaveBeenCalled();

    // a damaged file is still there: it is sent
    const damaged = assetFactory.build({ ownerId, fileProblem: { findingId: 'finding-2', missing: false } });
    const send = getAssetActions(say as never, damaged).SendCopy;
    send.onAction(send);
    expect(sendCopiesWithFeedback).toHaveBeenCalledWith([damaged.id]);
  });

  it('Share hands its sheet the same explanation for a missing original, for Download and Send a copy (FL-1347)', () => {
    setOwnerUser();
    const say = (key: string) => key;
    const shareSheetOf = (asset: ReturnType<typeof assetFactory.build>) => {
      vitest.mocked(modalManager.show).mockClear();
      const action = getAssetActions(say as never, asset).Share;
      action.onAction(action);
      return vitest.mocked(modalManager.show).mock.calls[0][1] as { onlyPreview?: () => boolean };
    };

    const missing = assetFactory.build({ ownerId, fileProblem: { findingId: 'finding-1', missing: true } });
    expect(shareSheetOf(missing).onlyPreview?.()).toBe(true);
    expect(toastManager.show).toHaveBeenCalledWith(
      expect.objectContaining({ description: 'frameleaf_viewer_file_only_preview' }),
      expect.anything(),
    );

    // a damaged file is still there: the sheet downloads and sends it
    vitest.mocked(toastManager.show).mockClear();
    const damaged = assetFactory.build({ ownerId, fileProblem: { findingId: 'finding-2', missing: false } });
    expect(shareSheetOf(damaged).onlyPreview?.()).toBe(false);
    expect(toastManager.show).not.toHaveBeenCalled();
  });

  it('offers no Share inside a public link, even to a signed-in visitor (FL-56)', () => {
    authManager.setUser(userAdminFactory.build({ id: 'visitor' }));
    const asset = assetFactory.build({ ownerId });
    expect(getAssetActions(() => '', asset).Share.$if?.()).toBe(true);

    setSharedLink(sharedLinkFactory.build());

    expect(getAssetActions(() => '', asset).Share.$if?.()).toBe(false);
  });

  it('opens a shared album link for a signed-in visitor, whose album carries no members (FL-56)', () => {
    authManager.setUser(userAdminFactory.build({ id: 'visitor' }));
    setSharedLink(sharedLinkFactory.build({ allowDownload: false }));
    // A link's album comes without its members (shared-link.service strips them).
    const album = { id: 'album-1', albumUsers: [] } as unknown as AlbumResponseDto;

    const assetActions = getAssetActions(() => '', assetFactory.build({ ownerId }), album);

    expect(assetActions.RemoveFromAlbum.$if?.()).toBe(false);
  });

  it('enables SharedLinkDownload when link downloads are permitted without an active user', () => {
    setSharedLink(sharedLinkFactory.build({ allowDownload: true, showMetadata: true }));
    const actions = getAssetActions(() => '', assetFactory.build());
    expect(actions.SharedLinkDownload.$if?.()).toBe(true);
  });

  it('should pause a running slideshow when T opens the tag box (MediaViewer.jsx:803-807)', () => {
    setOwnerUser();
    const asset = assetFactory.build({ ownerId, isTrashed: false });
    slideshowStore.slideshowState.set(SlideshowState.PlaySlideshow);
    getAssetActions(() => '', asset).Tag.onAction?.({} as never);
    expect(get(slideshowStore.slideshowState)).toBe(SlideshowState.PauseSlideshow);
    expect(assetViewerManager.focusRequest).toBe('tags');
    slideshowStore.slideshowState.set(SlideshowState.None);
    getAssetActions(() => '', asset).Tag.onAction?.({} as never);
    expect(get(slideshowStore.slideshowState)).toBe(SlideshowState.None);
    assetViewerManager.focusRequest = null;
  });

  it('should allow editing owned videos with dimensions and duration', () => {
    setOwnerUser();
    const asset = buildEditableVideo();
    const assetActions = getAssetActions(() => '', asset);
    expect(assetActions.Edit.$if?.()).toStrictEqual(true);
  });

  it.each([{ width: null }, { height: null }, { duration: null }, { width: 0 }, { height: 0 }, { duration: 0 }])(
    'should still show the video editor action when client metadata is missing: %o',
    (overrides) => {
      setOwnerUser();
      const asset = buildEditableVideo(overrides);
      const assetActions = getAssetActions(() => '', asset);
      expect(assetActions.Edit.$if?.()).toStrictEqual(true);
    },
  );

  it('should use the tuning icon for image and video editing', () => {
    setOwnerUser();
    const video = buildEditableVideo();
    const image = assetFactory.build({
      ownerId,
      type: AssetTypeEnum.Image,
      originalPath: '/upload/photo.jpg',
      originalFileName: 'photo.jpg',
    });

    expect(getAssetActions(() => '', video).Edit.icon).toBe(mdiTune);
    expect(getAssetActions(() => '', image).Edit.icon).toBe(mdiTune);
  });

  it('should build actions for shared link assets with hidden metadata', () => {
    setSharedLink(sharedLinkFactory.build({ allowDownload: true, showMetadata: false }));
    const asset = assetFactory.build({
      type: AssetTypeEnum.Image,
      originalPath: undefined as never,
      hasMetadata: false,
    });

    const assetActions = getAssetActions(() => '', asset);

    expect(assetActions.SharedLinkDownload.$if?.()).toStrictEqual(false);
    expect(assetActions.Info.$if?.()).toStrictEqual(false);
  });

  it('should not allow editing videos from shared links', () => {
    setOwnerUser();
    setSharedLink(sharedLinkFactory.build({ allowDownload: true }));
    const asset = buildEditableVideo();
    const assetActions = getAssetActions(() => '', asset);
    expect(assetActions.Edit.$if?.()).toStrictEqual(false);
  });

  it('should not allow editing trashed videos', () => {
    setOwnerUser();
    const asset = buildEditableVideo({ isTrashed: true });
    const assetActions = getAssetActions(() => '', asset);
    expect(assetActions.Edit.$if?.()).toStrictEqual(false);
  });

  it.each(['jpg', 'heic'])('allows editing the %s still of a Live Photo', (extension) => {
    setOwnerUser();
    // Fixed path and state: a random factory path ending in .gif or .svg, or a trashed asset, is correctly not editable.
    const asset = assetFactory.build({
      type: AssetTypeEnum.Image,
      livePhotoVideoId: 'motion',
      ownerId,
      originalPath: `/upload/photo.${extension}`,
      originalFileName: `photo.${extension}`,
      originalMimeType: extension === 'jpg' ? 'image/jpeg' : 'image/heic',
      isTrashed: false,
      exifInfo: undefined,
    });
    expect(getAssetActions(() => '', asset).Edit.$if?.()).toBe(true);
  });

  it.each(['gif', 'svg', 'insp'])('does not allow editing an unsupported %s still with a motion pair', (extension) => {
    setOwnerUser();
    const asset = assetFactory.build({
      type: AssetTypeEnum.Image,
      livePhotoVideoId: 'motion',
      ownerId,
      originalPath: `/upload/photo.${extension}`,
    });
    expect(getAssetActions(() => '', asset).Edit.$if?.()).toBe(false);
  });

  it('should not allow editing live-photo companion videos', () => {
    setOwnerUser();
    const asset = buildEditableVideo({ livePhotoVideoId: 'live-photo-video-id' });
    const assetActions = getAssetActions(() => '', asset);
    expect(assetActions.Edit.$if?.()).toStrictEqual(false);
  });
});

describe('handleDownloadAsset', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('exports an edited Live Photo still without downloading its original motion', async () => {
    const asset = assetFactory.build({ livePhotoVideoId: 'motion', isEdited: true });
    await handleDownloadAsset(asset, { edited: true });
    expect(downloadAssetFile).toHaveBeenCalledTimes(1);
    expect(downloadAssetFile).toHaveBeenCalledWith(expect.objectContaining({ id: asset.id, edited: true }));
    expect(getAssetInfo).not.toHaveBeenCalled();
  });

  // FL-45 D-3: a single download goes through the download panel, one row per file.
  it('adds the asset to the download panel under its originalFileName', async () => {
    const singleAsset = assetFactory.build({ originalFileName: 'asset.heic', livePhotoVideoId: null });
    await handleDownloadAsset(singleAsset, { edited: false });
    expect(downloadAssetFile).toHaveBeenCalledTimes(1);
    expect(downloadAssetFile).toHaveBeenCalledWith(
      expect.objectContaining({ id: singleAsset.id, filename: 'asset.heic', edited: false }),
    );
    expect(toastManager.primary).not.toHaveBeenCalled();
  });

  it('downloads a photo in the chosen format as a .jpg, without its motion part (FL-826)', async () => {
    ask.format = 'web';
    try {
      const asset = assetFactory.build({
        type: AssetTypeEnum.Image,
        originalFileName: 'asset.heic',
        livePhotoVideoId: 'motion',
      });
      await handleDownloadAsset(asset, { edited: true });
      expect(getAssetInfo).not.toHaveBeenCalled();
      expect(downloadAssetFile).toHaveBeenCalledTimes(1);
      expect(downloadAssetFile).toHaveBeenCalledWith(
        expect.objectContaining({ id: asset.id, filename: 'asset.jpg', format: 'web' }),
      );
    } finally {
      ask.format = 'original';
    }
  });

  // Download sends the edit, so its question says Original carries the edits; Download original does not.
  it('asks with the edits only for the download that sends them', async () => {
    const asset = assetFactory.build({ type: AssetTypeEnum.Image, livePhotoVideoId: null, isEdited: true });
    await handleDownloadAsset(asset, { edited: true });
    expect(askDownloadFormat).toHaveBeenLastCalledWith(expect.objectContaining({ withEdits: true }));
    await handleDownloadAsset(asset, { edited: false });
    expect(askDownloadFormat).toHaveBeenLastCalledWith(expect.objectContaining({ withEdits: false }));
  });

  it('downloads nothing when the format question is cancelled (FL-826)', async () => {
    ask.format = undefined;
    try {
      const asset = assetFactory.build({ type: AssetTypeEnum.Image, livePhotoVideoId: null });
      await handleDownloadAsset(asset, { edited: false });
      expect(downloadAssetFile).not.toHaveBeenCalled();
    } finally {
      ask.format = 'original';
    }
  });

  it('saves the file directly on a public share, as its lightbox does (PublicViewer.jsx:508-517)', async () => {
    const downloadUrl = vitest.spyOn(utils, 'downloadUrl').mockImplementation(() => {});
    const isSharedLink = vitest.spyOn(authManager, 'isSharedLink', 'get').mockReturnValue(true);
    try {
      const asset = assetFactory.build({ originalFileName: 'shared.heic', livePhotoVideoId: null });
      await handleDownloadAsset(asset, { edited: false });
      expect(downloadAssetFile).not.toHaveBeenCalled();
      // `@frameleaf/sdk` is mocked here, so only the file name is meaningful.
      expect(downloadUrl).toHaveBeenCalledWith(expect.any(String), 'shared.heic');
    } finally {
      isSharedLink.mockRestore();
      downloadUrl.mockRestore();
    }
  });

  describe('the version on screen (owner, 2026-10-16)', () => {
    // The formatter returns the key itself, so a title is checked by its key.
    const keyOnly = String as never;
    const showVersion = () => {
      authManager.reset();
      const owner = userAdminFactory.build();
      authManager.setUser(owner);
      authManager.setPreferences(preferencesFactory.build());
      const asset = assetFactory.build({ ownerId: owner.id, livePhotoVideoId: 'motion', isEdited: false });
      setDevelopPlaybackRevision(asset.id, 'revision-2');
      return asset;
    };
    afterEach(() => {
      resetPlaybackRevisions();
      authManager.reset();
    });

    it("downloads the owner's develop version on screen by name, without the original's motion", async () => {
      const asset = showVersion();

      await handleDownloadAsset(asset, { edited: true });

      expect(downloadAssetFile).toHaveBeenCalledTimes(1);
      expect(downloadAssetFile).toHaveBeenCalledWith(
        expect.objectContaining({ id: asset.id, edited: true, revisionId: 'revision-2' }),
      );
      expect(getAssetInfo).not.toHaveBeenCalled();
      // The original stays one choice away, and the still is named as the edit it is.
      const actions = getAssetActions(keyOnly, asset);
      expect(actions.DownloadOriginal.$if?.()).toBe(true);
      expect(actions.Download.title).toBe('frameleaf_download_edited_still');
    });

    it('downloads the original, with its motion, when the original is asked for', async () => {
      vitest.mocked(getAssetInfo).mockResolvedValue(assetFactory.build({ originalPath: '/library/motion.mov' }));
      const asset = showVersion();

      await handleDownloadAsset(asset, { edited: false });

      expect(downloadAssetFile).toHaveBeenCalledTimes(2);
      expect(downloadAssetFile).toHaveBeenNthCalledWith(
        1,
        expect.not.objectContaining({ revisionId: expect.anything() }),
      );
    });

    it('offers no "Download original" for an item shown as its original', () => {
      authManager.reset();
      const owner = userAdminFactory.build();
      authManager.setUser(owner);
      authManager.setPreferences(preferencesFactory.build());
      const asset = assetFactory.build({ ownerId: owner.id, isEdited: false });
      setDevelopPlaybackRevision(asset.id, null);

      expect(getAssetActions(keyOnly, asset).DownloadOriginal.$if?.()).toBe(false);
    });
  });

  it('adds the motion part as its own row with a -motion name', async () => {
    vi.mocked(getAssetInfo).mockResolvedValue(assetFactory.build({ originalFileName: 'asset.mov' }));
    const stillAsset = assetFactory.build({ originalFileName: 'asset.heic', livePhotoVideoId: '1' });
    await handleDownloadAsset(stillAsset, { edited: true });
    expect(downloadAssetFile).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({ id: stillAsset.id, filename: 'asset.heic', edited: true }),
    );
    expect(downloadAssetFile).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({ id: '1', filename: 'asset-motion.mov', edited: true }),
    );
  });
});

it('does not add a download after the session changes during motion lookup', async () => {
  vi.clearAllMocks();
  const motion = assetFactory.build();
  const response = deferredPromise<typeof motion>();
  vi.mocked(getAssetInfo).mockReturnValueOnce(response.promise);
  // Not a photo, so nothing is asked first and the lookup starts at once.
  const pending = handleDownloadAsset(assetFactory.build({ type: AssetTypeEnum.Video, livePhotoVideoId: motion.id }), {
    edited: false,
  });
  authManager.reset();
  response.resolve(motion);
  await pending;
  expect(downloadAssetFile).not.toHaveBeenCalled();
});

it('does not download after the session changes while the format question is open (FL-826)', async () => {
  vi.clearAllMocks();
  const pending = handleDownloadAsset(assetFactory.build({ type: AssetTypeEnum.Image, livePhotoVideoId: null }), {
    edited: false,
  });
  authManager.reset();
  await pending;
  expect(getAssetInfo).not.toHaveBeenCalled();
  expect(downloadAssetFile).not.toHaveBeenCalled();
});

it.each([
  ['/library/encoded-video-holiday/clip.mov', 2],
  ['/data/encoded-video/owner/motion.mp4', 1],
] as const)('only omits motion files from the generated storage folder (%s)', async (originalPath, count) => {
  vi.clearAllMocks();
  authManager.reset();
  authManager.setUser(userAdminFactory.build());
  authManager.setPreferences(preferencesFactory.build({ download: { includeEmbeddedVideos: false } }));
  vi.mocked(getAssetInfo).mockResolvedValueOnce(assetFactory.build({ originalPath }));
  await handleDownloadAsset(assetFactory.build({ livePhotoVideoId: 'motion' }), { edited: false });
  expect(downloadAssetFile).toHaveBeenCalledTimes(count);
});

it('does not start the next public download after a session change during the Safari delay', async () => {
  vi.clearAllMocks();
  const download = vi.spyOn(utils, 'downloadUrl').mockImplementation(() => {});
  const shared = vi.spyOn(authManager, 'isSharedLink', 'get').mockReturnValue(true);
  const delay = deferredPromise<void>();
  vi.mocked(utils.sleep).mockReturnValueOnce(delay.promise);
  vi.mocked(getAssetInfo).mockResolvedValueOnce(assetFactory.build({ originalPath: '/library/motion.mov' }));
  try {
    const pending = handleDownloadAsset(assetFactory.build({ livePhotoVideoId: 'motion' }), { edited: false });
    await vi.waitFor(() => expect(utils.sleep).toHaveBeenCalledOnce());
    authManager.reset();
    delay.resolve();
    await pending;
    expect(download).toHaveBeenCalledOnce();
  } finally {
    shared.mockRestore();
    download.mockRestore();
  }
});
