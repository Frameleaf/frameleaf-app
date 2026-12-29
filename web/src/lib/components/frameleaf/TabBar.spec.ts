import { LibraryScope, LookDesign } from '@frameleaf/sdk';
import { fireEvent, render, screen } from '@testing-library/svelte';
import { addMessages } from 'svelte-i18n';
import { look } from '$lib/frameleaf/look.svelte';
import { SEARCH_SHORTCUT_EVENT } from '$lib/frameleaf/search-shortcuts';
import { authManager } from '$lib/managers/auth-manager.svelte';
import { Route } from '$lib/route';
import { sidebarStore } from '$lib/stores/sidebar.svelte';
import { preferencesFactory } from '@test-data/factories/preferences-factory';
import { userAdminFactory } from '@test-data/factories/user-factory';
import en from '../../../../../i18n/en.json';
import TabBar from './TabBar.svelte';

const app = vi.hoisted(() => ({
  page: { url: new URL('http://localhost/photos'), params: {}, data: {} as object },
  flags: { search: true },
  media: { isFullSidebar: false, maxMd: true, pointerCoarse: true, reducedMotion: false },
}));
vi.mock('$app/state', () => ({ page: app.page }));
vi.mock('$lib/managers/feature-flags-manager.svelte', () => ({ featureFlagsManager: { value: app.flags } }));
vi.mock('$lib/stores/media-query-manager.svelte', () => ({ mediaQueryManager: app.media }));

const signIn = (memories = true) => {
  authManager.setUser(userAdminFactory.build());
  authManager.setPreferences(
    preferencesFactory.build({ memories: { enabled: memories, duration: 5, sidebarWeb: memories } }),
  );
};

const at = (pathname: string) => {
  app.page.url = new URL(`http://localhost${pathname}`);
};

beforeEach(() => {
  addMessages('dev', en);
  at('/photos');
  app.flags.search = true;
  sidebarStore.isOpen = false;
  signIn();
});

afterEach(() => {
  authManager.reset();
});

describe('TabBar', () => {
  it('offers Library, Memories, Albums, Shared and Search, in that order', () => {
    render(TabBar, { theme: 'dark' });
    const bar = screen.getByRole('navigation', { name: 'Sections' });

    expect([...bar.querySelectorAll('a, button')].map((item) => item.textContent?.trim())).toEqual([
      'Library',
      'Memories',
      'Albums',
      'Shared',
      'Search',
    ]);
    expect(screen.getByRole('link', { name: 'Library' })).toHaveAttribute('href', Route.photos());
    expect(screen.getByRole('link', { name: 'Memories' })).toHaveAttribute('href', Route.memories());
    expect(screen.getByRole('link', { name: 'Albums' })).toHaveAttribute('href', Route.albums());
    expect(screen.getByRole('link', { name: 'Shared' })).toHaveAttribute('href', Route.sharing());
  });

  it('marks the current section', () => {
    at('/albums');
    render(TabBar, { theme: 'light' });

    expect(screen.getByRole('link', { name: 'Albums' })).toHaveAttribute('aria-current', 'page');
    expect(screen.getByRole('link', { name: 'Library' })).not.toHaveAttribute('aria-current');
  });

  it('lights no tab in an open Boards collection in 2.0, as Boards is none of them (FL-2493)', async () => {
    const lit = () => {
      const { container, unmount } = render(TabBar, { theme: 'dark' });
      const count = container.querySelectorAll('[aria-current]').length;
      unmount();
      return count;
    };
    app.page.data = { album: { libraryScope: LibraryScope.Design } };
    at('/albums/brand');
    const today = lit();
    await look.set({ design: LookDesign.V2 });
    expect([today, lit()]).toEqual([1, 0]);
    app.page.data = {};
    expect(lit()).toBe(1);
    await look.set({ design: LookDesign.Classic });
  });

  it('stays on Trash in the 2.0 look only, and on no other settings page', async () => {
    const bar = () => screen.queryByRole('navigation', { name: 'Sections' });
    const drawn = () => {
      const { unmount } = render(TabBar, { theme: 'dark' });
      const found = !!bar();
      unmount();
      return found;
    };
    at('/user-settings?area=trash&section=contents');
    expect(drawn()).toBe(false);
    await look.set({ design: LookDesign.V2 });
    expect(drawn()).toBe(true);
    at('/user-settings?area=look');
    expect(drawn()).toBe(false);
    await look.set({ design: LookDesign.Classic });
  });

  it('opens the one search entry instead of a second search surface', async () => {
    const opened = vi.fn();
    addEventListener(SEARCH_SHORTCUT_EVENT, opened);
    render(TabBar, { theme: 'dark' });

    await fireEvent.click(screen.getByRole('button', { name: 'Search' }));

    expect(opened).toHaveBeenCalledOnce();
    removeEventListener(SEARCH_SHORTCUT_EVENT, opened);
  });

  it('is not drawn in Studio or the settings screens', () => {
    at('/studio');
    const studio = render(TabBar, { theme: 'dark' });
    expect(screen.queryByRole('navigation', { name: 'Sections' })).toBeNull();
    studio.unmount();

    at('/user-settings');
    render(TabBar, { theme: 'dark' });
    expect(screen.queryByRole('navigation', { name: 'Sections' })).toBeNull();
  });

  it('follows the rail: no Memories when the account turned it off, no Search without the search feature', () => {
    authManager.reset();
    signIn(false);
    app.flags.search = false;
    render(TabBar, { theme: 'dark' });

    expect(screen.queryByRole('link', { name: 'Memories' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Search' })).toBeNull();
    expect(screen.getByRole('link', { name: 'Library' })).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Albums' })).toBeInTheDocument();
  });

  it('stays in place while the ☰ drawer is open (the drawer ends above it)', () => {
    sidebarStore.isOpen = true;
    render(TabBar, { theme: 'dark' });

    expect(screen.getByRole('navigation', { name: 'Sections' })).toBeInTheDocument();
  });
});
