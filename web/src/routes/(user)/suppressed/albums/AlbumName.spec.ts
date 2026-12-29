import { LookDesign } from '@frameleaf/sdk';
import { render, screen } from '@testing-library/svelte';
import { init, locale } from 'svelte-i18n';
import { sdkMock } from '$lib/__mocks__/sdk.mock';
import { look } from '$lib/frameleaf/look.svelte';
import { authManager } from '$lib/managers/auth-manager.svelte';
import { albumFactory } from '@test-data/factories/album-factory';
import { preferencesFactory } from '@test-data/factories/preferences-factory';
import { userAdminFactory } from '@test-data/factories/user-factory';
import AlbumPage from './[albumId=id]/[[photos=photos]]/[[assetId=id]]/+page.svelte';

vi.mock(
  '$lib/components/layouts/UserPageLayout.svelte',
  async () => await import('@test-data/mocks/PageTitle.mock.svelte'),
);
vi.mock(
  '$lib/components/frameleaf/LibraryView.svelte',
  async () => await import('@test-data/mocks/PassThrough.mock.svelte'),
);
vi.mock('$lib/components/timeline/TimelineAssetViewer.svelte', () => ({ default: () => {} }));

describe('an album hidden by a rule in Frameleaf 2.0', () => {
  beforeEach(async () => {
    const user = userAdminFactory.build();
    authManager.setUser(user);
    const preferences = preferencesFactory.build();
    authManager.setPreferences(preferences);
    sdkMock.updateMyPreferences.mockImplementation(({ userPreferencesUpdateDto }) =>
      Promise.resolve({ ...preferences, look: { ...preferences.look, ...userPreferencesUpdateDto.look } } as never),
    );
    await init({ fallbackLocale: 'en' });
    await locale.set('en');
    await look.set({ design: LookDesign.V2 });
  });
  afterEach(async () => {
    await look.set({ design: LookDesign.Classic });
    await locale.set('dev');
    authManager.reset();
  });

  it('keeps the name as somebody typed it', () => {
    const albumName = 'mom & dad in paris';
    const album = albumFactory.build({ albumName, assetCount: 0 });
    render(AlbumPage, { data: { album, meta: { title: albumName } } as never });
    expect(screen.getByTestId('page-title').textContent).toBe(albumName);
    expect(screen.getByRole('heading', { level: 1 }).textContent?.trim()).toBe(albumName);
  });
});
