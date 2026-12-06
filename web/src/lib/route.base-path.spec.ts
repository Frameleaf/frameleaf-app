import { QueueName } from '@frameleaf/sdk';

vi.mock('$app/paths', () => ({ resolve: () => '/photos/' }));

const { Route } = await import('$lib/route');
const { commandCenterUrl, analyticsAreaUrl } = await import('$lib/frameleaf/settings-areas');
const { utilitiesUrl } = await import('$lib/frameleaf/utilities');
const { discoveryUrl, emptyDiscoveryQuery } = await import('$lib/components/discovery/query');

describe('Route under a base path (FL-962)', () => {
  it('puts every page under the base path once', () => {
    expect(Route.photos()).toBe('/photos/photos');
    expect(Route.viewAsset({ id: 'a' })).toBe('/photos/photos/a');
    expect(Route.viewAlbum({ id: '1' })).toBe('/photos/albums/1');
    expect(Route.login({ continue: '/photos/albums' })).toBe('/photos/auth/login?continue=%2Fphotos%2Falbums');
    expect(Route.viewSharedLink({ key: 'k' })).toBe('/photos/share/k');
  });

  it('does not add it twice to Command Center and Library care addresses', () => {
    expect(Route.libraries()).toBe('/photos/user-settings?area=libraries');
    expect(Route.viewQueue({ name: QueueName.ThumbnailGeneration })).toMatch(/^\/photos\/user-settings\?/);
    expect(Route.duplicatesUtility()).toBe('/photos/user-settings?area=utilities&section=duplicates');
    expect(Route.libraryAnalytics()).toBe('/photos/user-settings?area=analytics');
    expect(commandCenterUrl('care')).toBe('/photos/user-settings?area=care');
    expect(analyticsAreaUrl()).toBe('/photos/user-settings?area=analytics');
    expect(utilitiesUrl('duplicates')).toBe('/photos/user-settings?area=utilities&section=duplicates');
    expect(discoveryUrl(emptyDiscoveryQuery())).toMatch(/^\/photos\/search\?/);
  });

  it('keeps continue targets under the base path and still refuses sign-in pages', () => {
    expect(String(Route.continue('/photos/albums/1', Route.photos()))).toBe(`${location.origin}/photos/albums/1`);
    expect(Route.continue('/photos/auth/logout', Route.photos())).toBe('/photos/photos');
    expect(Route.setupContinue('/photos/auth/logout', location.origin)).toBe('/photos/photos');
    expect(Route.setupContinue('/photos/albums/1', location.origin)).toBe('/photos/albums/1');
  });
});
