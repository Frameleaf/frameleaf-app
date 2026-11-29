import { getAdminConfigWithRevision, updateAdminConfigWithRevision } from '@frameleaf/sdk';
import { render, screen, waitFor } from '@testing-library/svelte';
import userEvent from '@testing-library/user-event';
import { SvelteURL } from 'svelte/reactivity';
import { systemConfigManager } from '$lib/managers/system-config-manager.svelte';
import { websocketEvents } from '$lib/stores/websocket';
import Page from './+page.svelte';

const mocks = vi.hoisted(() => ({ url: undefined as unknown as URL }));
vi.mock('$app/state', () => ({
  page: {
    get url() {
      return mocks.url;
    },
    route: { id: '/(user)/user-settings' },
    params: {},
    data: {},
  },
}));
vi.mock(
  '$lib/components/frameleaf/settings/SettingsHost.svelte',
  () => import('@test-data/mocks/SettingsDraftProbe.mock.svelte'),
);
vi.mock('$lib/components/layouts/UserPageLayout.svelte', () => import('@test-data/mocks/PassThrough.mock.svelte'));
vi.mock(
  '$lib/components/shared-components/navigation-bar/NavigationBar.svelte',
  () => import('@test-data/mocks/PassThrough.mock.svelte'),
);
vi.mock('$lib/managers/auth-manager.svelte', () => ({
  authManager: {
    authenticated: true,
    user: { id: 'admin', isAdmin: true, name: 'Admin' },
    preferences: {},
    captureSession: () => () => true,
  },
}));
vi.mock('$lib/managers/feature-flags-manager.svelte', () => ({ featureFlagsManager: { value: {} } }));
vi.mock('$lib/frameleaf/unused-files.svelte', () => ({
  unusedFilesAccess: { loadForCurrentUser: vi.fn(), isOwner: false },
}));
vi.mock('@frameleaf/sdk', async (original) => ({
  ...(await original<object>()),
  getAdminConfigWithRevision: vi.fn(),
  getServerConfig: vi.fn().mockResolvedValue({}),
  updateAdminConfigWithRevision: vi.fn(),
}));

vi.mock('$lib/stores/websocket', async (original) => ({
  ...(await original<object>()),
  websocketEvents: { on: vi.fn(() => () => {}) },
}));

const settings = (days: number) => ({
  trash: { days, enabled: true },
  oauth: { enabled: false },
  passwordLogin: { enabled: true },
  machineLearning: {},
  icloud: {},
});
// `trash` and `care` are places (the library's shell); `storage` is Settings (its own frame).
const open = async (area: string, section: string) => {
  mocks.url.searchParams.set('area', area);
  mocks.url.searchParams.set('section', section);
  await waitFor(() => expect(screen.getByTestId('days')).toBeInTheDocument());
};
const days = () => screen.getByTestId('days').textContent;
const revision = () => screen.getByTestId('revision').textContent;

describe('the settings page across its two frames', () => {
  beforeEach(() => {
    sessionStorage.clear();
    mocks.url = new SvelteURL('https://example.test/user-settings?area=storage&section=trash');
    vi.mocked(updateAdminConfigWithRevision).mockImplementation(({ adminConfigRevisionUpdateDto: { config } }) =>
      Promise.resolve({ config: structuredClone(config), revision: 'r1' } as never),
    );
    vi.mocked(getAdminConfigWithRevision).mockReset();
    vi.mocked(websocketEvents.on).mockClear();
    const config = settings(30);
    render(Page, {
      data: {
        screen: 'settings',
        system: { current: { config, revision: 'r0' }, defaultConfig: structuredClone(config) },
        meta: {},
      },
    } as never);
  });

  it('keeps showing what was saved', async () => {
    const first = screen.getByTestId('days');
    await userEvent.click(screen.getByText('edit'));
    await userEvent.click(screen.getByText('save'));
    await waitFor(() => expect(revision()).toBe('r1'));
    await open('trash', 'contents');
    expect(screen.getByTestId('days')).not.toBe(first);
    expect([days(), revision()]).toEqual(['60', 'r1']);
    await open('storage', 'trash');
    expect([days(), revision()]).toEqual(['60', 'r1']);
    expect(systemConfigManager.value.trash.days).toBe(60);
    // A later save is made against the revision just saved, so it is not refused.
    await userEvent.click(screen.getByText('edit more'));
    await userEvent.click(screen.getByText('save'));
    expect(
      vi.mocked(updateAdminConfigWithRevision).mock.lastCall![0].adminConfigRevisionUpdateDto.expectedRevision,
    ).toBe('r1');
  });

  it('keeps an unsaved draft without recovering it, even with no session storage', async () => {
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('storage is blocked');
    });
    await userEvent.click(screen.getByText('edit'));
    await open('trash', 'contents');
    await open('storage', 'trash');
    expect([days(), revision()]).toEqual(['60', 'r0']);
    expect(screen.getByTestId('notice').textContent).toBe('');
    vi.restoreAllMocks();
  });

  it('follows the saves of others, once each', async () => {
    const follow = vi.mocked(websocketEvents.on).mock.calls.find(([event]) => event === 'on_config_update')![1];
    vi.mocked(getAdminConfigWithRevision).mockResolvedValue({ config: settings(45), revision: 'r7' } as never);
    await open('trash', 'contents');
    await open('storage', 'trash');
    expect(vi.mocked(websocketEvents.on).mock.calls.filter(([event]) => event === 'on_config_update')).toHaveLength(1);
    (follow as () => void)();
    await waitFor(() => expect([days(), revision()]).toEqual(['45', 'r7']));
    expect(getAdminConfigWithRevision).toHaveBeenCalledOnce();
  });
});
