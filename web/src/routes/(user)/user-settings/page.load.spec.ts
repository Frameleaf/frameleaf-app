import { getAdminConfigWithRevision, getApiKeys, getConfigDefaults, getSessions } from '@frameleaf/sdk';
import { systemConfigManager } from '$lib/managers/system-config-manager.svelte';
import { load } from './+page';

const auth = vi.hoisted(() => ({ user: { isAdmin: false } }));
const look = vi.hoisted(() => ({ isV2: false, loadShell: vi.fn() }));
vi.mock('$lib/frameleaf/look.svelte', () => ({ look }));
vi.mock('$lib/frameleaf/look2-settings', () => ({}));
vi.mock('@frameleaf/sdk', () => ({
  getApiKeys: vi.fn().mockResolvedValue([]),
  getSessions: vi.fn().mockResolvedValue([]),
  getAdminConfigWithRevision: vi.fn().mockResolvedValue({ config: {}, revision: 1 }),
  getConfigDefaults: vi.fn().mockResolvedValue({}),
}));
vi.mock('$lib/utils/auth', () => ({ authenticate: vi.fn() }));
vi.mock('$lib/utils/i18n', () => ({ getFormatter: vi.fn().mockResolvedValue((key: string) => key) }));
vi.mock('$lib/managers/auth-manager.svelte', () => ({ authManager: auth }));
vi.mock('$lib/managers/system-config-manager.svelte', () => ({
  systemConfigManager: { init: vi.fn(), seed: vi.fn() },
}));

const open = (query: string) => load({ url: new URL(`https://example.test/user-settings${query}`) } as never);

describe('the Command Center page (FL-71)', () => {
  beforeEach(() => vi.clearAllMocks());

  it.each(['', '?area=utilities', '?area=utilities&section=duplicates', '?area=preferences&section=api-keys'])(
    'opens %s for an account without administration and never reads server settings',
    async (query) => {
      auth.user.isAdmin = false;
      await expect(open(query)).resolves.toMatchObject({ screen: 'settings', system: null });
      expect(getAdminConfigWithRevision).not.toHaveBeenCalled();
      expect(getConfigDefaults).not.toHaveBeenCalled();
      // Keys and devices load with their own sections, not with every Command Center page.
      expect(getApiKeys).not.toHaveBeenCalled();
      expect(getSessions).not.toHaveBeenCalled();
    },
  );

  it('loads the server settings with their revision for an administrator', async () => {
    auth.user.isAdmin = true;
    await expect(open('?area=storage')).resolves.toMatchObject({
      screen: 'settings',
      system: { current: { config: {}, revision: 1 }, defaultConfig: {} },
    });
    expect(getAdminConfigWithRevision).toHaveBeenCalledTimes(1);
    // The settings manager starts from the same answer instead of reading the settings again.
    expect(getConfigDefaults).toHaveBeenCalledTimes(1);
    expect(systemConfigManager.init).not.toHaveBeenCalled();
    expect(systemConfigManager.seed).toHaveBeenCalledWith({}, {});
  });

  it('fetches the 2.0 pages before they are drawn, and never for the classic look', async () => {
    auth.user.isAdmin = false;
    await open('');
    expect(look.loadShell).not.toHaveBeenCalled();
    look.isV2 = true;
    await open('');
    expect(look.loadShell).toHaveBeenCalledTimes(1);
    look.isV2 = false;
  });

  it('sends the old Library care screen to the Library care area', async () => {
    auth.user.isAdmin = true;
    await expect(open('?screen=care')).rejects.toMatchObject({ status: 307, location: '/user-settings?area=care' });
    expect(getAdminConfigWithRevision).not.toHaveBeenCalled();
  });
});
