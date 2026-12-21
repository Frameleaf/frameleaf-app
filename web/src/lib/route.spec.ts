import { beforeEach, describe, expect, it, vi } from 'vitest';
import { OpenQueryParam as SettingsParam } from '$lib/constants';
import { Route as AppRoute } from '$lib/route';

describe('Route.login', () => {
  it('percent-encodes the continue path alongside autoLaunch', () => {
    const target = AppRoute.login({ continue: '/some/path?with=query', autoLaunch: 1 });
    expect(target).toBe('/auth/login?continue=%2Fsome%2Fpath%3Fwith%3Dquery&autoLaunch=1');
  });
});

describe('Route.search', () => {
  it.each([
    [{}, '/search'],
    [{ make: undefined, model: 'Frameleaf' }, '/search?query=%7B%22model%22%3A%22Frameleaf%22%7D'],
  ])('builds the search path for %o', (filters, expected) => {
    expect(AppRoute.search(filters)).toBe(expected);
  });

  it('builds the OAuth authentication query when requested on systemSettings', () => {
    expect(AppRoute.systemSettings({ isOpen: SettingsParam.OAUTH })).toBe(
      '/user-settings?area=security&section=authentication&isOpen=oauth',
    );
  });
});

describe('Route.physicalDeduplication', () => {
  it('should work', () => {
    expect(AppRoute.physicalDeduplication()).toBe('/user-settings?area=care&section=duplicates');
  });
});

describe('Route.viewSharedLink', () => {
  it.each([
    [{ key: 'uuid-key' }, '/share/uuid-key'],
    [{ key: 'uuid-key', slug: 'custom-slug' }, '/s/custom-slug'],
    [{ key: 'uuid-key', slug: 'albums/the-moon?' }, '/s/albums%2Fthe-moon%3F'],
  ])('formats shared link route for %o', (params, expected) => {
    expect(AppRoute.viewSharedLink(params)).toBe(expected);
  });
});

describe('Route.viewSharedSpaceAsset', () => {
  it('keeps the viewer inside the shared space', () => {
    expect(AppRoute.viewSharedSpace({ id: 'space-1' })).toBe('/sharing/space-1');
    expect(AppRoute.viewSharedSpaceAsset({ spaceId: 'space-1', assetId: 'asset-1' })).toBe(
      '/sharing/space-1/photos/asset-1',
    );
  });
});

describe('Route.tags', () => {
  it.each([
    [undefined, '/tags'],
    [{ path: '/some/path' }, '/tags?path=%2Fsome%2Fpath'],
    [{ path: '' }, '/tags'],
  ])('resolves tags route for %o', (params, expected) => {
    expect(AppRoute.tags(params)).toBe(expected);
  });
});

describe('Route.recentlyAdded', () => {
  it('returns the recently added route', () => {
    expect(AppRoute.recentlyAdded()).toBe('/recently-added');
    expect(AppRoute.recentlyAdded({ at: 'asset-1' })).toBe('/recently-added?at=asset-1');
  });

  it('returns the recently added asset route', () => {
    expect(AppRoute.viewRecentlyAddedAsset({ id: 'asset-1' })).toBe('/recently-added/asset-1');
  });
});

describe('Route.bestPhotos', () => {
  it('returns the best photos route', () => {
    expect(AppRoute.bestPhotos()).toBe('/best-photos');
    expect(AppRoute.bestPhotos({ page: 2, limit: 50, minScore: 0.75 })).toBe(
      '/best-photos?page=2&limit=50&minScore=0.75',
    );
  });

  it('returns the best photos asset route', () => {
    expect(AppRoute.viewBestPhotosAsset({ id: 'asset-1' })).toBe('/best-photos/photos/asset-1');
  });
});

describe('Route.systemSettings', () => {
  it.each([
    [undefined, '/user-settings'],
    [{ isOpen: SettingsParam.OAUTH }, '/user-settings?area=security&section=authentication&isOpen=oauth'],
  ])('resolves system settings route for %o', (params, expected) => {
    expect(AppRoute.systemSettings(params)).toBe(expected);
  });
});

describe('Route.continue', () => {
  const appOrigin = 'https://photos.example.com';

  beforeEach(() => {
    Object.defineProperty(globalThis, 'location', {
      configurable: true,
      value: new URL(appOrigin),
      writable: true,
    });
    vi.spyOn(document, 'baseURI', 'get').mockReturnValue(`${appOrigin}/`);
  });

  it.each([
    ['/some/path', `${appOrigin}/some/path`],
    [`${appOrigin}/some/path`, `${appOrigin}/some/path`],
    [null, `${appOrigin}/fallback`],
  ])('resolves allowed continue target %s', (target, expectedHref) => {
    expect(AppRoute.continue(target, '/fallback')).property('href', expectedHref);
  });

  it.each(['https://malicious.site/evil', 'javascript:alert(1)', String.raw`\/malicious.com`])(
    'rejects disallowed continue target %s with fallback',
    (target) => {
      expect(AppRoute.continue(target, '/fallback')).toBe('/fallback');
    },
  );

  it.each([
    '/auth/logout',
    '/auth/logout/',
    '/auth',
    '/auth/change-password?x=1',
    '/auth/login#top',
    '/%61uth/logout',
    '/auth/%6Cogout',
    '/auth/%E0%A4%A',
  ])('should return fallback for the sign-in page %s', (target) => {
    expect(AppRoute.continue(target, '/fallback')).toBe('/fallback');
    expect(AppRoute.continue(`https://photos.example.com${target}`, '/fallback')).toBe('/fallback');
  });

  it('should return fallback for an address that cannot be parsed', () => {
    expect(AppRoute.continue('http://', '/fallback')).toBe('/fallback');
  });

  it('should keep the extension allow page (FL-655)', () => {
    expect(AppRoute.continue('/auth/allow-extension?client=chrome', '/fallback')).property(
      'href',
      'https://photos.example.com/auth/allow-extension?client=chrome',
    );
  });

  it('should keep the connected app allow page (FL-860)', () => {
    expect(AppRoute.continue('/auth/allow-app?client_id=app', '/fallback')).property(
      'href',
      'https://photos.example.com/auth/allow-app?client_id=app',
    );
  });

  it('should keep an asset id from a link inside the asset route', () => {
    expect(AppRoute.viewAsset({ id: '../auth/logout' })).toBe('/photos/..%2Fauth%2Flogout');
  });

  it('should not land first-time setup on an encoded sign-in page', () => {
    expect(AppRoute.setupContinue('/%61uth/logout', 'https://photos.example.com/')).toBe('/photos');
    expect(AppRoute.setupContinue('/albums?x=1#y', 'https://photos.example.com/')).toBe('/albums?x=1#y');
  });

  it('should land first-time setup on the Allow pages but no other sign-in page (FL-1771)', () => {
    const base = 'https://photos.example.com/';
    expect(AppRoute.setupContinue('/auth/allow-app?client_id=app', base)).toBe('/auth/allow-app?client_id=app');
    expect(AppRoute.setupContinue('/auth/allow-extension?x=1', base)).toBe('/auth/allow-extension?x=1');
    expect(AppRoute.setupContinue('/auth/%61llow-app?client_id=app', base)).toBe('/auth/%61llow-app?client_id=app');
    expect(AppRoute.setupContinue('/auth/onboarding', base)).toBe('/photos');
    expect(AppRoute.setupContinue('/auth/allow-app/../logout', base)).toBe('/photos');
    // another host's address keeps only its path, here
    expect(AppRoute.setupContinue('//evil.example/auth/allow-app', base)).toBe('/auth/allow-app');
    expect(AppRoute.setupContinue('/auth', base)).toBe('/photos');
  });

  it('should keep paths that only start with auth', () => {
    expect(AppRoute.continue('/authors', '/fallback')).property('href', 'https://photos.example.com/authors');
  });
});
