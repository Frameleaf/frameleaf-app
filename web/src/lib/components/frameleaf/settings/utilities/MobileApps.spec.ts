import { fireEvent, render, screen } from '@testing-library/svelte';
import { addMessages } from 'svelte-i18n';
import { sdkMock } from '$lib/__mocks__/sdk.mock';
import MobileApps from '$lib/components/frameleaf/settings/utilities/MobileApps.svelte';
import en from '../../../../../../../i18n/en.json';

const server = vi.hoisted(() => ({ value: { externalDomain: 'https://photos.example.test' } }));
const account = vi.hoisted(() => ({ authenticated: true, user: { isAdmin: true } }));
const goto = vi.hoisted(() => vi.fn());
vi.mock('$app/navigation', () => ({ goto }));
vi.mock('$lib/managers/server-config-manager.svelte', () => ({ serverConfigManager: server }));
vi.mock('$lib/managers/auth-manager.svelte', () => ({ authManager: account }));
vi.mock('$lib/components/frameleaf/ApplicationSetup.svelte', () => ({ default: () => {} }));

describe('Mobile apps, first screen (FL-539)', () => {
  beforeAll(() => addMessages('dev', en));
  beforeEach(() => {
    vi.clearAllMocks();
    server.value.externalDomain = 'https://photos.example.test';
    account.user.isAdmin = true;
    sdkMock.getAppReleases.mockResolvedValue({ ios: { available: false }, android: { available: false } });
    sdkMock.listBackupDevices.mockResolvedValue({ devices: [], nextOffset: null });
  });

  // the test page itself is open at http://localhost
  it.each(['', 'http://localhost:2283', 'http://127.0.0.1:2283', 'http://[::1]:2283'])(
    'never gives phones an address only this computer can use ("%s"), and opens the setting (FL-2125)',
    async (externalDomain) => {
      server.value.externalDomain = externalDomain;
      render(MobileApps);

      expect(await screen.findByText('Phones can’t use the address this page is open at')).toBeInTheDocument();
      expect(screen.queryByText(/localhost|127\.0|::1/)).toBeNull();
      expect(screen.queryByRole('button', { name: 'Copy address' })).toBeNull();
      // nothing sends people to a code that is not there
      expect(await screen.findByText('No phone is connected yet')).toBeInTheDocument();
      expect(screen.queryByText(/scan the code|scan to connect|point it at this code/)).toBeNull();
      await fireEvent.click(screen.getByRole('button', { name: 'Set the server’s address' }));
      expect(goto).toHaveBeenCalledWith('/user-settings?area=server&section=server');
    },
  );

  it('sends a member to whoever looks after the server for the address', async () => {
    server.value.externalDomain = '';
    account.user.isAdmin = false;
    render(MobileApps);

    expect(await screen.findByText(/Ask the person who looks after this server/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Set the server’s address' })).toBeNull();
  });

  it('offers the stores, a code with this server’s address, and the phones of this account', async () => {
    sdkMock.getAppReleases.mockResolvedValue({
      ios: { available: true, url: 'https://apps.apple.com/app/frameleaf' },
      android: { available: false, storeUrl: 'https://play.google.com/store/apps/details?id=app.frameleaf' },
    });
    sdkMock.listBackupDevices.mockResolvedValue({
      devices: [
        {
          id: 'p1',
          displayName: 'Taylor’s iPhone',
          model: 'iPhone 16',
          platform: 'iOS',
          quietForDays: 0,
          lastSuccessfulBackupAt: new Date().toISOString(),
        },
      ],
      nextOffset: null,
    } as never);
    render(MobileApps);

    expect(await screen.findByRole('heading', { name: 'Your phones are backing up' })).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Get it on the App Store' })).toHaveAttribute(
      'href',
      'https://apps.apple.com/app/frameleaf',
    );
    expect(screen.getByRole('link', { name: 'Get it on Google Play' })).toBeInTheDocument();
    expect(screen.getByText('https://photos.example.test')).toBeInTheDocument();
    expect(screen.getByText('Taylor’s iPhone')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Open Taylor’s iPhone' })).toBeInTheDocument();
    // FL-1200: the apps come only from the stores
    expect(screen.queryByText(/install without a store/i)).toBeNull();
  });

  it('does not call a phone that went quiet "backing up", as Phones and the Overview do not (FL-2247)', async () => {
    sdkMock.getAppReleases.mockResolvedValue({ ios: { available: false }, android: { available: false } } as never);
    sdkMock.listBackupDevices.mockResolvedValue({
      devices: [
        {
          id: 'p1',
          displayName: 'iPhone (Frameleaf)',
          model: 'iPhone 16',
          platform: 'iOS',
          quietForDays: 9,
          lastSuccessfulBackupAt: new Date(Date.now() - 9 * 86_400_000).toISOString(),
        },
      ],
      nextOffset: null,
    } as never);
    render(MobileApps);

    expect(await screen.findByRole('heading', { name: '1 phone stopped sending photos' })).toBeInTheDocument();
    expect(screen.queryByRole('heading', { name: 'Your phones are backing up' })).toBeNull();
  });

  it('gives each phone its receipt line (FL-792)', async () => {
    sdkMock.getAppReleases.mockResolvedValue({ ios: { available: false }, android: { available: false } });
    sdkMock.getAuthStatus.mockResolvedValue({ isElevated: true } as never);
    sdkMock.listBackupDevices.mockResolvedValue({
      devices: [
        {
          id: 'p1',
          displayName: 'Taylor’s iPhone',
          quietForDays: 0,
          lastSuccessfulBackupAt: new Date().toISOString(),
          phoneItemCount: 12_348,
          pendingReasons: [{ code: 'wifi', count: 8 }],
          lastCheck: {
            id: 'r1',
            checkedAt: new Date().toISOString(),
            completedAt: new Date().toISOString(),
            itemsChecked: 12_340,
            itemsMissing: 0,
          },
        },
      ],
      nextOffset: null,
    } as never);
    render(MobileApps);

    expect(
      await screen.findByText('12,348 on this phone · 12,340 safely on the server · 8 waiting'),
    ).toBeInTheDocument();
  });

  it('says no phone is connected yet', async () => {
    sdkMock.getAppReleases.mockResolvedValue({ ios: { available: false }, android: { available: false } });
    sdkMock.listBackupDevices.mockResolvedValue({ devices: [], nextOffset: null });
    render(MobileApps);

    expect(await screen.findByRole('heading', { name: 'No phone is connected yet' })).toBeInTheDocument();
    expect(screen.getByText('No phones yet')).toBeInTheDocument();
  });
});
