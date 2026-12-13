import { fireEvent, render, screen, within } from '@testing-library/svelte';
import { addMessages } from 'svelte-i18n';
import { sdkMock } from '$lib/__mocks__/sdk.mock';
import LibraryMoveBar from '$lib/components/frameleaf/LibraryMoveBar.svelte';
import { authManager } from '$lib/managers/auth-manager.svelte';
import { preferencesFactory } from '@test-data/factories/preferences-factory';
import { userAdminFactory } from '@test-data/factories/user-factory';
import en from '../../../../../i18n/en.json';

const stalled = {
  paused: true,
  stalled: true,
  lastContactAt: '2026-12-12T14:40:00.000Z',
  leaseExpiresAt: '2026-12-12T16:40:00.000Z',
};

describe('the library move bar (FL-2031)', () => {
  beforeAll(() => addMessages('dev', en));
  beforeEach(() => vi.resetAllMocks());
  afterEach(() => authManager.reset());
  const signIn = (isAdmin: boolean) => {
    authManager.setUser(userAdminFactory.build({ isAdmin }));
    authManager.setPreferences(preferencesFactory.build());
  };

  it('tells everyone that uploads and changes are paused, and shows nothing without a move', async () => {
    signIn(false);
    sdkMock.getLibraryMoveNotice.mockResolvedValue({ ...stalled, stalled: false });
    const view = render(LibraryMoveBar);
    expect(await screen.findByText('Your library is being moved')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Resume now' })).not.toBeInTheDocument();
    view.unmount();

    sdkMock.getLibraryMoveNotice.mockResolvedValue({
      paused: false,
      stalled: false,
      lastContactAt: null,
      leaseExpiresAt: null,
    });
    const { container } = render(LibraryMoveBar);
    await vi.waitFor(() => expect(sdkMock.getLibraryMoveNotice).toHaveBeenCalledTimes(2));
    expect(container.querySelector('[aria-live="polite"]')).toBeEmptyDOMElement();
    // It is on every page, so it must not stand beside a page's own status.
    expect(screen.queryByRole('status')).not.toBeInTheDocument();
  });

  it('offers the way out of an unfinished move to an administrator only', async () => {
    signIn(false);
    sdkMock.getLibraryMoveNotice.mockResolvedValue(stalled);
    const member = render(LibraryMoveBar);
    expect(await screen.findByText('Uploads and changes are paused')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Resume now' })).not.toBeInTheDocument();
    member.unmount();

    signIn(true);
    render(LibraryMoveBar);
    expect(await screen.findByText('The library move didn’t finish')).toBeInTheDocument();
    await fireEvent.click(screen.getByRole('button', { name: 'Resume now' }));
    const dialog = await screen.findByRole('dialog', { name: 'Turn uploads and changes back on?' });
    expect(sdkMock.resumeLibraryMovePause).not.toHaveBeenCalled();
    sdkMock.getLibraryMoveNotice.mockResolvedValue({
      paused: false,
      stalled: false,
      lastContactAt: null,
      leaseExpiresAt: null,
    });
    await fireEvent.click(within(dialog).getByRole('button', { name: 'Resume now' }));
    expect(sdkMock.resumeLibraryMovePause).toHaveBeenCalledTimes(1);
    expect(await screen.findByText('Uploads and changes are back on')).toBeInTheDocument();
    await fireEvent.click(screen.getByRole('button', { name: 'Close' }));
    expect(screen.queryByText('Uploads and changes are back on')).not.toBeInTheDocument();
  });
});
