import { AssetTypeEnum } from '@frameleaf/sdk';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  bumpPlaybackRevision,
  markDevelopPlaybackUnresolved,
  resetPlaybackRevisions,
  setDevelopPlaybackRevision,
} from '$lib/frameleaf/playback-revision.svelte';
import { authManager } from '$lib/managers/auth-manager.svelte';
import {
  AbortError,
  cancelUploadRequests,
  copyToClipboard,
  getAssetUrl,
  getAssetUrls,
  semverToName,
  uploadRequest,
} from '$lib/utils';
import { assetFactory as assetBuilder } from '@test-data/factories/asset-factory';
import { preferencesFactory } from '@test-data/factories/preferences-factory';
import { sharedLinkFactory as sharedLinkBuilder } from '@test-data/factories/shared-link-factory';
import { userAdminFactory as adminUserBuilder } from '@test-data/factories/user-factory';

const assetFactory = assetBuilder;
const userAdminFactory = adminUserBuilder;

function assetUrlSuite() {
  const buildMediaAsset = (
    originalPath: string,
    originalMimeType: string,
    options: { type?: AssetTypeEnum; duration?: number } = {},
  ) => {
    const payload = {
      originalPath,
      originalMimeType,
      type: options.type ?? AssetTypeEnum.Image,
      ...(options.duration !== undefined && { duration: options.duration }),
    };
    return assetBuilder.build(payload);
  };

  function checkStaticAsset(_label: string, path: string, mime: string) {
    const media = buildMediaAsset(path, mime);
    const resolved = getAssetUrl({ asset: media });
    expect(resolved).toContain('/thumbnail');
    expect(resolved).toContain(media.id);
  }

  function checkAnimatedAsset(_label: string, path: string, mime: string) {
    const media = buildMediaAsset(path, mime, { duration: 2000 });
    const resolved = getAssetUrl({ asset: media });
    expect(resolved).toContain('/original');
    expect(resolved).toContain(media.id);
  }

  function checkVideoAsset(forceOriginal: boolean, expectedSegment: string) {
    const video = buildMediaAsset('video.mp4', 'video/mp4', { type: AssetTypeEnum.Video });
    const resolved = getAssetUrl({ asset: video, ...(forceOriginal && { forceOriginal: true }) });
    expect(resolved).toContain(expectedSegment);
    expect(resolved).toContain(video.id);
  }

  function checkStaticSharedLink() {
    const media = buildMediaAsset('image.gif', 'image/gif');
    const link = sharedLinkBuilder.build({ allowDownload: true, showMetadata: true, assets: [media] });
    const resolved = getAssetUrl({ asset: media, sharedLink: link });
    expect(resolved).toContain('/thumbnail');
    expect(resolved).toContain(media.id);
  }

  function checkAnimatedSharedLinkAllowed() {
    const media = buildMediaAsset('image.gif', 'image/gif', { duration: 2000 });
    const link = sharedLinkBuilder.build({ allowDownload: true, showMetadata: true, assets: [media] });
    const resolved = getAssetUrl({ asset: media, sharedLink: link });
    expect(resolved).toContain('/original');
    expect(resolved).toContain(media.id);
  }

  function checkAnimatedSharedLinkRestricted(
    _label: string,
    linkOverrides: { allowDownload?: boolean; showMetadata?: boolean },
  ) {
    const media = buildMediaAsset('image.gif', 'image/gif', { duration: 2000 });
    const link = sharedLinkBuilder.build({ ...linkOverrides, assets: [media] });
    const resolved = getAssetUrl({ asset: media, sharedLink: link });
    expect(resolved).toContain('/thumbnail');
    expect(resolved).not.toContain('/original');
    expect(resolved).toContain(media.id);
  }

  it.each([
    ['static JPEG', 'image.jpg', 'image/jpeg'],
    ['static GIF', 'image.gif', 'image/gif'],
    ['static WebP', 'image.webp', 'image/webp'],
  ] as const)('resolves the thumbnail endpoint for a %s', checkStaticAsset);

  it.each([
    ['animated GIF', 'image.gif', 'image/gif'],
    ['animated WebP', 'image.webp', 'image/webp'],
  ] as const)('resolves the original endpoint for an %s', checkAnimatedAsset);

  it.each([
    [true, '/original'],
    [false, '/thumbnail'],
  ] as const)('selects %s for video assets when forceOriginal=%s', checkVideoAsset);

  it(
    'uses the thumbnail endpoint for static shared-link assets even when download and metadata are allowed',
    checkStaticSharedLink,
  );

  it(
    'uses the original endpoint for animated shared-link assets when download and metadata are allowed',
    checkAnimatedSharedLinkAllowed,
  );

  it.each([
    ['download is disabled', { allowDownload: false }],
    ['metadata visibility is disabled', { showMetadata: false }],
  ] as const)(
    'falls back to the thumbnail endpoint for animated shared-link assets when %s',
    checkAnimatedSharedLinkRestricted,
  );
}

function semverFormattingSuite() {
  function checksStableVersion() {
    expect(semverToName({ major: 3, minor: 0, patch: 0, prerelease: null })).toBe('v3.0.0');
  }

  function checksNumericPrerelease() {
    expect(semverToName({ major: 3, minor: 0, patch: 0, prerelease: 0 })).toBe('v3.0.0-rc.0');
  }

  it('omits any prerelease suffix when prerelease is null', checksStableVersion);
  it('appends the rc tag when a numeric prerelease is provided', checksNumericPrerelease);
}

function frameleafUtilsSuite() {
  describe('FL-45 cancelling uploads', () => {
    class FakeXhr extends EventTarget {
      upload = new EventTarget();
      readyState = 0;
      status = 0;
      response = null;
      responseType = '';
      open() {}
      send() {}
      abort() {
        this.dispatchEvent(new Event('abort'));
      }
    }

    beforeEach(() => vi.stubGlobal('XMLHttpRequest', FakeXhr));
    afterEach(() => vi.unstubAllGlobals());

    it('settles an in-flight upload as aborted when uploads are cancelled', async () => {
      const request = uploadRequest({ url: '/api/assets', data: new FormData() });
      cancelUploadRequests();
      await expect(request).rejects.toBeInstanceOf(AbortError);
    });

    it.each(['open', 'send'] as const)('forgets an upload when %s throws synchronously', async (method) => {
      const failure = new Error(`${method} failed`);
      const abort = vi.spyOn(FakeXhr.prototype, 'abort');
      const failed = vi.spyOn(FakeXhr.prototype, method).mockImplementation(() => {
        throw failure;
      });
      try {
        await expect(uploadRequest({ url: '/api/assets', data: new FormData() })).rejects.toBe(failure);
        cancelUploadRequests();
        expect(abort).not.toHaveBeenCalled();
      } finally {
        failed.mockRestore();
        abort.mockRestore();
      }
    });
  });

  describe('FL-115 playback cache key', () => {
    afterEach(() => {
      resetPlaybackRevisions();
      authManager.reset();
    });

    const photo = () =>
      assetFactory.build({
        originalPath: 'image.heic',
        originalMimeType: 'image/heic',
        type: AssetTypeEnum.Image,
        thumbhash: 'hash',
      });

    it('focused Auto/SDR uses derivatives without changing grids or original downloads', () => {
      const asset = photo();
      const original = getAssetUrls(asset);
      const auto = getAssetUrls(asset, undefined, 'auto');
      const sdr = getAssetUrls(asset, undefined, 'sdr');
      expect(auto.thumbnail).toBe(original.thumbnail);
      expect(new URL(auto.preview, 'http://x').searchParams.get('dynamicRange')).toBe('auto');
      const full = new URL(auto.original, 'http://x');
      expect(full.pathname).toContain('/thumbnail');
      expect(full.searchParams.get('size')).toBe('fullsize');
      expect(full.searchParams.get('edited')).toBe('true');
      expect(new URL(sdr.original, 'http://x').searchParams.get('dynamicRange')).toBe('sdr');
      expect(getAssetUrls(asset)).toEqual(original);
      const animated = { ...asset, originalMimeType: 'image/gif', duration: 1 };
      expect(getAssetUrls(animated, undefined, 'auto')).toEqual(getAssetUrls(animated));
    });

    it('keys photo preview and full-size URLs on the thumbhash until the playback choice changes', () => {
      const asset = photo();
      const urls = getAssetUrls(asset);
      expect(new URL(urls.preview, 'http://x').searchParams.get('c')).toBe('hash');
      expect(new URL(urls.original, 'http://x').searchParams.get('c')).toBe('hash');
    });

    it('gives the photo preview and full-size URLs a fresh cache key after the playback choice changes', () => {
      const asset = photo();
      const before = getAssetUrls(asset);

      bumpPlaybackRevision(asset.id);
      const after = getAssetUrls(asset);

      expect(after.preview).not.toBe(before.preview);
      expect(after.original).not.toBe(before.original);
      expect(new URL(after.preview, 'http://x').searchParams.get('c')).toBe('hash-1');
      expect(new URL(after.original, 'http://x').searchParams.get('c')).toBe('hash-1');
      // Thumbnails are never replaced by a playback choice.
      expect(after.thumbnail).toBe(before.thumbnail);
    });

    it('only changes the cache key of the asset whose choice changed', () => {
      const chosen = photo();
      const other = photo();
      const otherBefore = getAssetUrls(other).preview;

      bumpPlaybackRevision(chosen.id);

      expect(getAssetUrls(other).preview).toBe(otherBefore);
    });

    it('uses the current develop revision in owner photo preview URLs across a fresh viewer load', () => {
      const asset = photo();
      const original = getAssetUrls(asset);
      authManager.setUser(userAdminFactory.build({ id: asset.ownerId }));
      authManager.setPreferences(preferencesFactory.build());
      setDevelopPlaybackRevision(asset.id, 'rendered-revision');
      const developed = getAssetUrls(asset);

      expect(new URL(developed.preview, 'http://x').searchParams.get('c')).toBe('hash-develop-rendered-revision');
      expect(developed.original).not.toBe(original.original);
      expect(developed.thumbnail).toBe(original.thumbnail);
      authManager.reset();
      expect(new URL(getAssetUrls(asset).preview, 'http://x').searchParams.get('c')).toBe('hash');
    });

    it('loads a developed JPEG master through full-size media instead of the original endpoint', () => {
      const asset = assetFactory.build({
        originalPath: 'image.jpg',
        originalMimeType: 'image/jpeg',
        type: AssetTypeEnum.Image,
        thumbhash: 'jpeg-hash',
      });
      authManager.setUser(userAdminFactory.build({ id: asset.ownerId }));
      authManager.setPreferences(preferencesFactory.build());
      expect(getAssetUrls(asset).original).toContain(`/${asset.id}/original`);

      setDevelopPlaybackRevision(asset.id, 'rendered-jpeg');

      const original = new URL(getAssetUrls(asset).original, 'http://x');
      expect(original.pathname).toContain(`/${asset.id}/thumbnail`);
      expect(original.searchParams.get('size')).toBe('fullsize');
      expect(original.searchParams.get('c')).toBe('jpeg-hash-develop-rendered-jpeg');
    });

    it('keeps preview and zoom on the media route when the current develop lookup fails', () => {
      const asset = assetFactory.build({
        originalPath: 'image.jpg',
        originalMimeType: 'image/jpeg',
        type: AssetTypeEnum.Image,
      });
      authManager.setUser(userAdminFactory.build({ id: asset.ownerId }));
      authManager.setPreferences(preferencesFactory.build());
      markDevelopPlaybackUnresolved(asset.id);
      bumpPlaybackRevision(asset.id);

      const urls = getAssetUrls(asset);
      expect(new URL(urls.preview, 'http://x').searchParams.get('size')).toBe('preview');
      expect(new URL(urls.original, 'http://x').searchParams.get('size')).toBe('fullsize');
      expect(new URL(urls.original, 'http://x').pathname).toContain(`/${asset.id}/thumbnail`);
    });
  });

  function fl80SemverSuite() {
    it('uses the full pre-release identifier when the server sends it (FL-80)', () => {
      expect(semverToName({ major: 3, minor: 3, patch: 0, prerelease: 2, prereleaseName: 'beta.2' })).toEqual(
        'v3.3.0-beta.2',
      );
      expect(semverToName({ major: 3, minor: 3, patch: 0, prerelease: null, prereleaseName: 'alpha' })).toEqual(
        'v3.3.0-alpha',
      );
    });
  }
  describe('semverToName (FL-80)', fl80SemverSuite);
}

describe('Frameleaf web utilities', frameleafUtilsSuite);
describe('getAssetUrl media endpoint selection', assetUrlSuite);
describe('semverToName formatting', semverFormattingSuite);

describe('copying text', () => {
  const clipboard = (writeText?: () => Promise<void>) =>
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: writeText && { writeText } });
  let copied: string | undefined;
  let within: Element | null | undefined;

  beforeEach(() => {
    copied = within = undefined;
    document.body.innerHTML = '<button id="page">x</button><div role="dialog"><button id="dialog">x</button></div>';
    document.execCommand = vi.fn(() => {
      const field = document.activeElement as HTMLTextAreaElement;
      copied = field.value.slice(field.selectionStart, field.selectionEnd);
      within = field.closest('[role="dialog"]');
      return true;
    });
  });
  afterEach(() => {
    clipboard();
    document.body.replaceChildren();
    Reflect.deleteProperty(document, 'execCommand');
  });

  it('uses the browser clipboard where there is one', async () => {
    const writeText = vi.fn(() => Promise.resolve());
    clipboard(writeText);
    expect(await copyToClipboard('a link')).toBe(true);
    expect(writeText).toHaveBeenCalledWith('a link');
    expect(document.execCommand).not.toHaveBeenCalled();
  });

  it.each([
    ['is missing, as on plain http', undefined],
    ['refuses', () => Promise.reject(new Error('denied'))],
  ])('copies from a hidden field when the clipboard %s, and gives the focus back', async (_, writeText) => {
    clipboard(writeText);
    for (const id of ['page', 'dialog']) {
      const button = document.querySelector<HTMLElement>(`#${id}`)!;
      button.focus();
      expect(await copyToClipboard('two\nlines')).toBe(true);
      expect(copied).toBe('two\nlines');
      // a dialog holds the focus, so the field has to be in it
      expect(Boolean(within)).toBe(id === 'dialog');
      expect(button).toHaveFocus();
    }
    expect(document.querySelector('textarea')).toBeNull();
  });

  it('says so only when neither way works', async () => {
    clipboard();
    document.execCommand = vi.fn(() => false);
    expect(await copyToClipboard('a link')).toBe(false);
    expect(document.querySelector('textarea')).toBeNull();
  });
});
