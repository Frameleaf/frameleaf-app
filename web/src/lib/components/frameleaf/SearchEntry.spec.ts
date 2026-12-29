import { LibraryScope, LookDesign } from '@frameleaf/sdk';
import { fireEvent, render, screen, waitFor } from '@testing-library/svelte';
import { tick } from 'svelte';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { sdkMock } from '$lib/__mocks__/sdk.mock';
import { look } from '$lib/frameleaf/look.svelte';
import { SEARCH_SHORTCUT_EVENT } from '$lib/frameleaf/search-shortcuts';
import { authManager } from '$lib/managers/auth-manager.svelte';
import { eventManager } from '$lib/managers/event-manager.svelte';
import { preferencesFactory } from '@test-data/factories/preferences-factory';
import { userAdminFactory } from '@test-data/factories/user-factory';
import SearchEntry from './SearchEntry.svelte';

const app = vi.hoisted(() => ({
  page: {
    url: new URL('http://localhost/photos'),
    route: { id: '/(user)/photos' },
    params: {},
    data: {} as { album?: { id: string; libraryScope: LibraryScope } },
  },
}));
vi.mock('$app/state', () => ({ page: app.page }));
vi.mock('$app/navigation', () => ({ goto: vi.fn(), beforeNavigate: vi.fn() }));
vi.mock('$lib/managers/feature-flags-manager.svelte', () => ({
  featureFlagsManager: { value: { search: true, map: true, trash: true } },
}));

/** Design review, section 1 item 4: settings has one search field, not two. */
describe('SearchEntry', () => {
  beforeEach(() => {
    app.page.url = new URL('http://localhost/photos');
    app.page.data = {};
    document.body.replaceChildren();
  });

  it('opens an album deep link in its actual Design workspace', async () => {
    app.page.url = new URL('http://localhost/albums/11111111-1111-4111-8111-111111111111');
    app.page.data = { album: { id: '11111111-1111-4111-8111-111111111111', libraryScope: LibraryScope.Design } };
    sdkMock.searchLibraryItems.mockResolvedValue({ count: 0, countCapped: false, items: [], nextCursor: null });
    HTMLDialogElement.prototype.showModal ??= function (this: HTMLDialogElement) {
      this.open = true;
    };
    render(SearchEntry);
    await fireEvent.click(screen.getByTestId('search-entry'));
    await waitFor(() =>
      expect(sdkMock.searchLibraryItems).toHaveBeenCalledWith(
        expect.objectContaining({
          libraryItemSearchDto: expect.objectContaining({
            filter: expect.objectContaining({
              libraryScope: 'design',
              albumIds: { any: ['11111111-1111-4111-8111-111111111111'] },
            }),
          }),
        }),
        expect.anything(),
      ),
    );
  });

  it('is the top bar search on library pages', () => {
    render(SearchEntry);
    expect(screen.getByTestId('search-entry')).toBeInTheDocument();
  });

  it('suggests the prototype actions first in the empty command palette (SHELL-P3)', async () => {
    HTMLDialogElement.prototype.showModal ??= function (this: HTMLDialogElement) {
      this.open = true;
    };
    Element.prototype.scrollIntoView ??= () => {};
    localStorage.clear();
    render(SearchEntry, { onToggleLocked: vi.fn() });

    await fireEvent.keyDown(document, { key: 'p', ctrlKey: true, shiftKey: true });
    const titles = (await screen.findAllByRole('option')).map((option) => option.querySelector('strong')?.textContent);

    expect(titles.slice(0, 8)).toEqual([
      'frameleaf_search_command_upload_photos',
      'frameleaf_albums_create_album',
      'keyboard_shortcuts',
      'dark_theme',
      'frameleaf_locked_unlock_content',
      'support_and_feedback',
      'frameleaf_about_menu_item',
      'sign_out',
    ]);
  });

  it('finds the theme switch by the name of either theme (FL-2114)', async () => {
    HTMLDialogElement.prototype.showModal ??= function (this: HTMLDialogElement) {
      this.open = true;
    };
    Element.prototype.scrollIntoView ??= () => {};
    render(SearchEntry);

    await fireEvent.keyDown(document, { key: 'p', ctrlKey: true, shiftKey: true });
    for (const value of ['>dark', '>light']) {
      await fireEvent.input(await screen.findByRole('combobox'), { target: { value } });
      expect(await screen.findByRole('option', { name: /dark_theme/ })).toBeInTheDocument();
    }
  });

  it('has the library search on Trash in the 2.0 look, as beside the rest of the library', async () => {
    app.page.url = new URL('http://localhost/user-settings?area=trash&section=contents');
    const { unmount } = render(SearchEntry);
    expect(document.querySelector('.fl2-search')).toBeNull();
    unmount();
    await look.set({ design: LookDesign.V2 });
    await look.loadShell();
    render(SearchEntry);
    expect(document.querySelector('.fl2-search')).not.toBeNull();
    await look.set({ design: LookDesign.Classic });
  });

  it('draws nothing on settings pages, and the shortcut still reaches the page’s own field', async () => {
    app.page.url = new URL('http://localhost/user-settings?area=care');
    const field = document.createElement('input');
    field.id = 'settings-search';
    document.body.append(field);

    render(SearchEntry);
    expect(screen.queryByTestId('search-entry')).not.toBeInTheDocument();

    dispatchEvent(new CustomEvent(SEARCH_SHORTCUT_EVENT));
    await tick();
    expect(document.activeElement).toBe(field);
  });

  it('finds a server settings page by the words loaded once the palette opens (FL-2110)', async () => {
    HTMLDialogElement.prototype.showModal ??= function (this: HTMLDialogElement) {
      this.open = true;
    };
    Element.prototype.scrollIntoView ??= () => {};
    localStorage.clear();
    authManager.setUser(userAdminFactory.build({ isAdmin: true }));
    authManager.setPreferences(preferencesFactory.build());
    try {
      render(SearchEntry);
      await fireEvent.keyDown(document, { key: 'p', ctrlKey: true, shiftKey: true });
      await fireEvent.input(await screen.findByRole('combobox'), { target: { value: 'frameleaf_cc_words_trash' } });
      expect(await screen.findByRole('option', { name: /frameleaf_cc_section_retention/ })).toBeInTheDocument();
    } finally {
      authManager.reset();
    }
  });

  it('drops people, albums and places from the command palette when access changes', async () => {
    HTMLDialogElement.prototype.showModal ??= function (this: HTMLDialogElement) {
      this.open = true;
    };
    Element.prototype.scrollIntoView ??= () => {};
    localStorage.clear();
    sdkMock.getAllPeople.mockResolvedValue({ people: [{ id: 'p1', name: 'Locked Person' }] } as never);
    sdkMock.getAlbumTree.mockResolvedValue({ albums: [], collections: [], spaces: [] } as never);
    sdkMock.getSearchSuggestions.mockResolvedValue([]);
    render(SearchEntry);

    await fireEvent.keyDown(document, { key: 'p', ctrlKey: true, shiftKey: true });
    await fireEvent.input(await screen.findByRole('combobox'), { target: { value: 'Locked Person' } });
    expect(await screen.findByRole('option', { name: /Locked Person/ })).toBeInTheDocument();

    // The narrower session no longer lists that person; nothing from the earlier answer stays.
    sdkMock.getAllPeople.mockResolvedValue({ people: [] } as never);
    eventManager.emit('SessionLocked');
    await waitFor(() => expect(screen.queryByRole('option', { name: /Locked Person/ })).not.toBeInTheDocument());
  });
});
