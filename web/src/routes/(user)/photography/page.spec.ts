import { toastManager } from '@frameleaf/ui';
import '@testing-library/jest-dom/vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/svelte';
import { tick } from 'svelte';
import { addMessages } from 'svelte-i18n';
import en from '$i18n/en.json';
import { sdkMock } from '$lib/__mocks__/sdk.mock';
import { look } from '$lib/frameleaf/look.svelte';
import { authManager } from '$lib/managers/auth-manager.svelte';
import { preferencesFactory } from '@test-data/factories/preferences-factory';
import { userAdminFactory } from '@test-data/factories/user-factory';
import type { PageData } from './$types';
import PhotographyPage from './+page.svelte';

const app = vi.hoisted(() => ({
  goto: vi.fn().mockResolvedValue(undefined),
  workspace: undefined as undefined | { onRemoveFromTopBar?: () => void; initialSection?: string },
  mounts: 0,
  afterNavigate: undefined as undefined | ((navigation: unknown) => void),
}));

vi.mock('$app/navigation', () => ({
  goto: app.goto,
  afterNavigate: (callback: (navigation: unknown) => void) => (app.afterNavigate = callback),
}));
vi.mock(
  '$lib/components/layouts/UserPageLayout.svelte',
  async () => import('@test-data/mocks/UserPageLayout.mock.svelte'),
);
// The workspace has its own spec; here it only shows that it is the one on the page.
vi.mock('$lib/components/frameleaf/PhotographyWorkspace.svelte', () => ({
  default: (_anchor: unknown, props: { onRemoveFromTopBar?: () => void }) => {
    app.workspace = props;
    app.mounts++;
  },
}));

const data = { meta: { title: 'Clients' }, place: { section: 'shoots' } } as unknown as PageData;
const withClients = (enabled: boolean) => preferencesFactory.build({ clients: { enabled } });

describe('Clients page (opt-in, owner October 28)', () => {
  beforeAll(() => addMessages('dev', en));

  beforeEach(() => {
    vi.clearAllMocks();
    app.workspace = undefined;
    app.mounts = 0;
    authManager.setUser(userAdminFactory.build());
  });

  afterEach(() => authManager.reset());

  it('shows the introduction while Clients is off, and starting it turns the preference on', async () => {
    authManager.setPreferences(withClients(false));
    sdkMock.updateMyPreferences.mockResolvedValue(withClients(true));
    render(PhotographyPage, { data });

    expect(screen.getByRole('heading', { name: 'Clients' })).toBeInTheDocument();
    expect(app.workspace).toBeUndefined();
    await fireEvent.click(screen.getByRole('button', { name: 'Start using Clients' }));

    expect(sdkMock.updateMyPreferences).toHaveBeenCalledWith({
      userPreferencesUpdateDto: { clients: { enabled: true }, topNav: { clients: true } },
    });
    await waitFor(() => expect(app.workspace).toBeDefined());
    expect(authManager.preferences.clients?.enabled).toBe(true);
    expect(screen.queryByRole('button', { name: 'Start using Clients' })).toBeNull();
  });

  it('reads a preference without Clients as off', () => {
    const preferences = preferencesFactory.build();
    delete (preferences as { clients?: unknown }).clients;
    authManager.setPreferences(preferences);
    render(PhotographyPage, { data });

    expect(screen.getByRole('button', { name: 'Start using Clients' })).toBeInTheDocument();
  });

  it('keeps the introduction when the preference cannot be saved', async () => {
    authManager.setPreferences(withClients(false));
    sdkMock.updateMyPreferences.mockRejectedValue(new Error('offline'));
    render(PhotographyPage, { data });

    await fireEvent.click(screen.getByRole('button', { name: 'Start using Clients' }));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Start using Clients' })).toBeEnabled());
    expect(app.workspace).toBeUndefined();
  });

  it('opens the page a notification names while Clients is already on screen (FL-2116)', async () => {
    authManager.setPreferences(withClients(true));
    render(PhotographyPage, { data: { ...data, place: { section: 'inquiries' } } as PageData });
    app.afterNavigate?.({ from: null, to: { route: { id: '/(user)/photography' } } });
    expect(app.mounts).toBe(1);
    // the same address again, after moving to another page of the workspace
    app.afterNavigate?.({
      from: { route: { id: '/(user)/photography' } },
      to: { route: { id: '/(user)/photography' } },
    });
    await waitFor(() => expect(app.mounts).toBe(2));
    expect(app.workspace?.initialSection).toBe('inquiries');
  });

  it('follows the address in 2.0 instead of starting again, unless it is the same address', async () => {
    authManager.setPreferences(withClients(true));
    const isV2 = vi.spyOn(look, 'isV2', 'get').mockReturnValue(true);
    render(PhotographyPage, { data });
    const at = (query: string) => ({
      route: { id: '/(user)/photography' },
      url: new URL(`http://localhost/photography${query}`),
    });
    app.afterNavigate?.({ from: at(''), to: at('?shoot=a') });
    await tick();
    expect(app.mounts).toBe(1);
    app.afterNavigate?.({ from: at('?shoot=a'), to: at('?shoot=a') });
    await waitFor(() => expect(app.mounts).toBe(2));
    isV2.mockRestore();
  });

  it('removes Clients from the top bar: preference off, back to Library, and says what was kept', async () => {
    const toast = vi.spyOn(toastManager, 'primary').mockImplementation(() => {});
    authManager.setPreferences(withClients(true));
    sdkMock.updateMyPreferences.mockResolvedValue(withClients(false));
    render(PhotographyPage, { data });

    expect(app.workspace?.onRemoveFromTopBar).toBeTypeOf('function');
    app.workspace?.onRemoveFromTopBar?.();

    await waitFor(() => expect(app.goto).toHaveBeenCalledWith('/photos'));
    expect(sdkMock.updateMyPreferences).toHaveBeenCalledWith({
      userPreferencesUpdateDto: { clients: { enabled: false }, topNav: { clients: false } },
    });
    expect(authManager.preferences.clients?.enabled).toBe(false);
    expect(toast).toHaveBeenCalledWith(
      'Clients is off. Your shoots and galleries are kept for when you start it again.',
    );
  });
});
