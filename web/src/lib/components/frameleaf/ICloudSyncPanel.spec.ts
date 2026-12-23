import { ICloudTwoFactorMode, MediaOperationStatus, type ICloudConnectionResponseDto } from '@frameleaf/sdk';
import { fireEvent, render, screen, waitFor } from '@testing-library/svelte';
import { addMessages } from 'svelte-i18n';
import { authManager } from '$lib/managers/auth-manager.svelte';
import { serverConfigManager } from '$lib/managers/server-config-manager.svelte';
import { userAdminFactory } from '@test-data/factories/user-factory';
import en from '../../../../../i18n/en.json';
import ICloudSyncPanel from './ICloudSyncPanel.svelte';

const mocks = vi.hoisted(() => ({
  authenticateICloudConnection: vi.fn(),
  controlICloudConnection: vi.fn(),
  createICloudConnection: vi.fn(),
  disconnectICloudConnection: vi.fn(),
  getAuthStatus: vi.fn(),
  getICloudInventory: vi.fn(),
  getServerConfig: vi.fn(),
  listICloudConnections: vi.fn(),
  removeICloudConnection: vi.fn(),
  updateICloudConnection: vi.fn(),
  updateICloudIdentityReuseAuthority: vi.fn(),
  goto: vi.fn(),
}));

vi.mock('@frameleaf/sdk', async (originalImport) => ({
  ...(await originalImport<typeof import('@frameleaf/sdk')>()),
  authenticateICloudConnection: mocks.authenticateICloudConnection,
  controlICloudConnection: mocks.controlICloudConnection,
  createICloudConnection: mocks.createICloudConnection,
  disconnectICloudConnection: mocks.disconnectICloudConnection,
  getAuthStatus: mocks.getAuthStatus,
  getICloudInventory: mocks.getICloudInventory,
  getServerConfig: mocks.getServerConfig,
  listICloudConnections: mocks.listICloudConnections,
  removeICloudConnection: mocks.removeICloudConnection,
  updateICloudConnection: mocks.updateICloudConnection,
  updateICloudIdentityReuseAuthority: mocks.updateICloudIdentityReuseAuthority,
}));
vi.mock('$app/navigation', () => ({ goto: mocks.goto }));
vi.mock('$app/state', () => ({
  page: { url: new URL('https://frameleaf.example/user-settings?area=utilities&section=icloud') },
}));

const id = '00000000-0000-4000-8000-000000000001';

const connection = (overrides: Partial<ICloudConnectionResponseDto> = {}): ICloudConnectionResponseDto => ({
  id,
  label: 'Personal iCloud',
  state: 'connected',
  authenticated: true,
  lastError: null,
  nextRunAt: null,
  counts: { imported: 128, reused: 42, 'needs-review': 3 },
  run: null,
  config: {
    libraries: [],
    albums: [],
    includeEdits: true,
    includeHidden: false,
    recoverExternalAsManaged: false,
    intervalHours: 24,
    automatic: true,
    concurrency: 1,
    stagingBytes: 20 * 1024 ** 3,
  },
  ...overrides,
});

const inventory = {
  complete: true,
  libraries: [{ id: 'personal', name: 'PrimarySync', area: 'private', supported: true }],
  albums: [{ id: 'personal:summer', libraryId: 'personal', name: 'Summer trip', parentId: null }],
  recent: [],
  review: [
    {
      resourceId: '00000000-0000-4000-8000-0000000000a1',
      kind: 'review',
      reason: 'live_photo_identity_conflict',
      fileName: 'IMG_1104.MOV',
      role: 'original',
      assetId: null,
    },
  ],
};

/** The header's connection button; the dialog's own submit can carry the same words. */
const openConnectionDialog = async (name: string) => {
  await fireEvent.click(screen.getAllByRole('button', { name })[0]);
};

beforeEach(() => {
  vi.resetAllMocks();
  sessionStorage.clear();
  addMessages('dev', en);
  authManager.setUser(userAdminFactory.build({ name: 'Taylor', isAdmin: false }));
  mocks.getICloudInventory.mockResolvedValue(inventory);
  mocks.getServerConfig.mockResolvedValue({ frameleaf: { localHttps: null } });
  mocks.goto.mockResolvedValue(undefined);
});

describe('ICloudSyncPanel', () => {
  it('does not show the identity reuse section, which does nothing yet', () => {
    render(ICloudSyncPanel, { initial: { enabled: true, connections: [connection()] } });
    expect(screen.queryByText(/identity reuse/i)).toBeNull();
    expect(mocks.updateICloudIdentityReuseAuthority).not.toHaveBeenCalled();
  });

  it('stays unavailable until the server enables the connector', () => {
    render(ICloudSyncPanel, { initial: { enabled: false, connections: [] } });
    expect(screen.getByText(en.frameleaf_icloud_disabled_title)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: en.frameleaf_icloud_add_connection })).toBeNull();
  });

  it('adds an independent, named connection from the empty state', async () => {
    mocks.createICloudConnection.mockResolvedValue(connection({ state: 'paused', authenticated: false }));
    render(ICloudSyncPanel, { initial: { enabled: true, connections: [] } });
    expect(screen.getByText(en.frameleaf_icloud_empty_title)).toBeInTheDocument();
    await fireEvent.click(screen.getByRole('button', { name: en.frameleaf_icloud_add_connection }));
    await waitFor(() =>
      expect(mocks.createICloudConnection).toHaveBeenCalledWith({
        iCloudConnectionCreateDto: { label: 'iCloud connection 1' },
      }),
    );
  });

  it('clears the password as soon as it is sent, even when Apple refuses it', async () => {
    mocks.authenticateICloudConnection.mockRejectedValue(new Error('reauthentication_required'));
    render(ICloudSyncPanel, {
      initial: { enabled: true, connections: [connection({ state: 'paused', authenticated: false })] },
    });
    await openConnectionDialog(en.frameleaf_icloud_connect_account);
    const password = screen.getByLabelText(en.frameleaf_icloud_password);
    await fireEvent.input(screen.getByLabelText(en.frameleaf_icloud_apple_id), {
      target: { value: 'owner@example.com' },
    });
    await fireEvent.input(password, { target: { value: 'not-a-real-password' } });
    await fireEvent.submit(password.closest('form')!);
    await waitFor(() =>
      expect(mocks.authenticateICloudConnection).toHaveBeenCalledWith({
        id,
        iCloudAuthDto: { action: 'login', appleId: 'owner@example.com', password: 'not-a-real-password' },
      }),
    );
    expect(password).toHaveValue('');
    expect(mocks.controlICloudConnection).not.toHaveBeenCalled();
  });

  it('offers the secure home address once it works, without the page being opened again (FL-2371)', async () => {
    // a page at the plain home address, on a server whose secure address was not ready when it loaded
    vi.stubGlobal('location', {
      protocol: 'http:',
      hostname: '192.168.1.10',
      host: '192.168.1.10:2283',
      origin: 'http://192.168.1.10:2283',
      pathname: '/user-settings',
      search: '?area=utilities',
      hash: '',
    });
    await serverConfigManager.loadServerConfig();
    const unverified = {
      initial: { enabled: true, connections: [connection({ state: 'paused', authenticated: false })] },
    };
    const { unmount } = render(ICloudSyncPanel, unverified);
    await openConnectionDialog(en.frameleaf_icloud_connect_account);
    expect(screen.queryByRole('link', { name: en.frameleaf_local_https_open })).not.toBeInTheDocument();

    // it becomes ready: opening the sign-in asks the server again, and the link is there
    mocks.getServerConfig.mockResolvedValue({
      frameleaf: { localHttps: { suffix: 'u225vlzhsdlhwh4l.frameleaf.net', port: 2443 } },
    });
    unmount();
    render(ICloudSyncPanel, unverified);
    await openConnectionDialog(en.frameleaf_icloud_connect_account);
    expect(await screen.findByRole('link', { name: en.frameleaf_local_https_open })).toHaveAttribute(
      'href',
      'https://192-168-1-10.u225vlzhsdlhwh4l.frameleaf.net:2443/user-settings?area=utilities',
    );
    vi.unstubAllGlobals();
  });

  it('offers no password form for an account Apple locked until its owner says it is unlocked', async () => {
    const locked = connection({ state: 'reauthentication-required', lastError: 'account_locked' });
    mocks.authenticateICloudConnection.mockResolvedValue(locked);
    render(ICloudSyncPanel, { initial: { enabled: true, connections: [locked] } });
    await openConnectionDialog(en.frameleaf_icloud_connect_account);
    expect(screen.queryByLabelText(en.frameleaf_icloud_password)).toBeNull();
    expect(screen.getByRole('link', { name: en.frameleaf_icloud_locked_unlock })).toHaveAttribute(
      'href',
      'https://iforgot.apple.com',
    );
    await fireEvent.click(screen.getByRole('button', { name: en.frameleaf_icloud_locked_confirm }));
    const password = screen.getByLabelText(en.frameleaf_icloud_password);
    await fireEvent.input(screen.getByLabelText(en.frameleaf_icloud_apple_id), {
      target: { value: 'owner@example.com' },
    });
    await fireEvent.input(password, { target: { value: 'not-a-real-password' } });
    await fireEvent.submit(password.closest('form')!);
    await waitFor(() =>
      expect(mocks.authenticateICloudConnection).toHaveBeenCalledWith({
        id,
        iCloudAuthDto: {
          action: 'login',
          appleId: 'owner@example.com',
          password: 'not-a-real-password',
          accountUnlocked: true,
        },
      }),
    );
    // still locked: the confirmation counts for one attempt
    await waitFor(() => expect(screen.queryByLabelText(en.frameleaf_icloud_password)).toBeNull());
  });

  it('asks for a six-digit code and sends it once per click', async () => {
    mocks.authenticateICloudConnection.mockResolvedValue(connection({ state: 'awaiting-2fa' }));
    render(ICloudSyncPanel, { initial: { enabled: true, connections: [connection({ state: 'awaiting-2fa' })] } });
    await openConnectionDialog(en.frameleaf_icloud_connect_account);
    const verify = screen.getByRole('button', { name: en.frameleaf_icloud_verify });
    const code = screen.getByLabelText(en.frameleaf_icloud_code);
    await fireEvent.input(code, { target: { value: '1234' } });
    expect(verify).toBeDisabled();
    await fireEvent.input(code, { target: { value: '123456' } });
    await fireEvent.click(verify);
    await waitFor(() => expect(mocks.authenticateICloudConnection).toHaveBeenCalledTimes(1));
    expect(mocks.authenticateICloudConnection).toHaveBeenCalledWith({
      id,
      iCloudAuthDto: { action: 'two-factor', code: '123456' },
    });
    expect(code).toHaveValue('');
  });

  it('supports SMS two-factor fallback with masked trusted phone numbers', async () => {
    mocks.authenticateICloudConnection
      .mockResolvedValueOnce(
        connection({
          state: 'awaiting-2fa',
          twoFactorPhones: [{ id: 7, maskedNumber: '••• 42', mode: ICloudTwoFactorMode.Sms }],
        }),
      )
      .mockResolvedValueOnce(connection({ state: 'awaiting-2fa' }))
      .mockResolvedValueOnce(connection({ state: 'connected' }));
    render(ICloudSyncPanel, { initial: { enabled: true, connections: [connection({ state: 'awaiting-2fa' })] } });
    await openConnectionDialog(en.frameleaf_icloud_connect_account);

    await fireEvent.click(screen.getByRole('button', { name: en.frameleaf_icloud_sms_fallback }));
    await waitFor(() =>
      expect(mocks.authenticateICloudConnection).toHaveBeenCalledWith({
        id,
        iCloudAuthDto: { action: 'sms-options' },
      }),
    );
    expect(await screen.findByText(/••• 42/)).toBeInTheDocument();

    await fireEvent.click(screen.getByRole('button', { name: en.frameleaf_icloud_sms_send }));
    await waitFor(() =>
      expect(mocks.authenticateICloudConnection).toHaveBeenCalledWith({
        id,
        iCloudAuthDto: { action: 'sms-request', phoneId: 7, mode: 'sms' },
      }),
    );

    const code = screen.getByLabelText(en.frameleaf_icloud_code);
    await fireEvent.input(code, { target: { value: '654321' } });
    await fireEvent.click(screen.getByRole('button', { name: en.frameleaf_icloud_verify }));
    await waitFor(() =>
      expect(mocks.authenticateICloudConnection).toHaveBeenCalledWith({
        id,
        iCloudAuthDto: { action: 'sms-verify', code: '654321', phoneId: 7, mode: 'sms' },
      }),
    );
  });

  it('renders live byte-level progress and throughput for active transfers and saves per-connection bandwidth limit', async () => {
    mocks.updateICloudConnection.mockResolvedValue(
      connection({ config: { ...connection().config, maxBandwidthMbps: 150 } }),
    );
    const running = connection({
      run: {
        id: '0195e2a0-0000-7000-8000-000000000001',
        status: MediaOperationStatus.Rendering,
        progress: 40,
        processedUnits: 4,
        totalUnits: 10,
        retrying: false,
        waiting: false,
        pauseRequested: false,
        errorCode: null,
        startedAt: null,
        finishedAt: null,
        createdAt: '2026-09-23T10:00:00.000Z',
        activeTransfers: [
          {
            fileName: 'VACATION_50GB.MOV',
            bytesReceived: 12_500_000_000,
            expectedSize: 50_000_000_000,
            bytesPerSec: 85_000_000,
          },
        ],
      },
    });
    render(ICloudSyncPanel, { initial: { enabled: true, connections: [running] } });
    expect(screen.getByText('VACATION_50GB.MOV')).toBeInTheDocument();
    expect(screen.getByText(/12\.5 GB.*50\.0 GB.*85\.0 MB\/s/)).toBeInTheDocument();

    const bandwidthInput = screen.getByLabelText(en.frameleaf_icloud_bandwidth_limit);
    await fireEvent.input(bandwidthInput, { target: { value: '150' } });
    await fireEvent.click(screen.getByRole('button', { name: en.frameleaf_icloud_save }));
    await waitFor(() => expect(mocks.updateICloudConnection).toHaveBeenCalled());
    expect(mocks.updateICloudConnection.mock.calls[0][0].iCloudConnectionUpdateDto.config.maxBandwidthMbps).toBe(150);
  });

  it('always brings hidden photos in as Locked, with no switch or unlock to save', async () => {
    mocks.updateICloudConnection.mockResolvedValue(connection());
    render(ICloudSyncPanel, { initial: { enabled: true, connections: [connection()] } });
    expect(screen.queryByRole('switch', { name: 'Hidden photos' })).not.toBeInTheDocument();
    expect(screen.getByText(en.frameleaf_icloud_hidden_always_locked)).toBeInTheDocument();
    await fireEvent.click(screen.getByRole('button', { name: en.frameleaf_icloud_save }));
    await waitFor(() => expect(mocks.updateICloudConnection).toHaveBeenCalled());
    expect(mocks.goto).not.toHaveBeenCalled();
  });

  it('checks by itself or only when asked, per connection (FL-539)', async () => {
    mocks.updateICloudConnection.mockResolvedValue(connection());
    render(ICloudSyncPanel, { initial: { enabled: true, connections: [connection()] } });
    expect(screen.getByText(en.frameleaf_icloud_check_auto_help)).toBeInTheDocument();
    await fireEvent.click(screen.getByRole('button', { name: en.frameleaf_icloud_check_manual }));
    expect(screen.getByText(en.frameleaf_icloud_check_manual_help)).toBeInTheDocument();
    await fireEvent.click(screen.getByRole('button', { name: en.frameleaf_icloud_save }));
    await waitFor(() => expect(mocks.updateICloudConnection).toHaveBeenCalled());
    expect(mocks.updateICloudConnection.mock.calls[0][0].iCloudConnectionUpdateDto.config.automatic).toBe(false);
  });

  it('controls the durable run it shows', async () => {
    mocks.controlICloudConnection.mockResolvedValue(connection());
    const running = connection({
      run: {
        id: '0195e2a0-0000-7000-8000-000000000001',
        status: MediaOperationStatus.Rendering,
        progress: 40,
        processedUnits: 4,
        totalUnits: 10,
        retrying: false,
        waiting: false,
        pauseRequested: false,
        errorCode: null,
        startedAt: null,
        finishedAt: null,
        createdAt: '2026-09-23T10:00:00.000Z',
      },
    });
    render(ICloudSyncPanel, { initial: { enabled: true, connections: [running] } });
    expect(screen.getByRole('button', { name: en.frameleaf_icloud_sync_now })).toBeDisabled();
    expect(screen.getByRole('progressbar')).toHaveAttribute('aria-valuenow', '40');
    await fireEvent.click(screen.getByRole('button', { name: en.frameleaf_icloud_pause }));
    await waitFor(() =>
      expect(mocks.controlICloudConnection).toHaveBeenCalledWith({ id, iCloudControlDto: { action: 'pause' } }),
    );
  });

  it('opens the review page from the count of photos waiting', async () => {
    render(ICloudSyncPanel, {
      initial: { enabled: true, connections: [connection({ counts: { ...connection().counts, 'needs-review': 3 } })] },
    });
    await fireEvent.click(await screen.findByRole('button', { name: en.frameleaf_icloud_review_cta }));
    expect(String(mocks.goto.mock.calls.at(-1)?.[0])).toContain(`review=${id}`);
  });

  it('removes a disconnected connection and says its photos stay', async () => {
    mocks.removeICloudConnection.mockResolvedValue(undefined);
    mocks.listICloudConnections.mockResolvedValue({ enabled: true, connections: [] });
    render(ICloudSyncPanel, {
      initial: { enabled: true, connections: [connection({ state: 'disconnected', authenticated: false })] },
    });
    await openConnectionDialog(en.frameleaf_icloud_connect_account);
    await fireEvent.click(screen.getByRole('button', { name: en.frameleaf_icloud_remove }));
    await waitFor(() => expect(mocks.removeICloudConnection).toHaveBeenCalledWith({ id }));
    expect(await screen.findByText(en.frameleaf_icloud_notice_removed)).toBeInTheDocument();
    expect(mocks.disconnectICloudConnection).not.toHaveBeenCalled();
  });

  it('offers Remove for a connection that never signed in and says nothing is being read (FL-2305)', async () => {
    mocks.getICloudInventory.mockResolvedValue({ ...inventory, complete: false, libraries: [], albums: [] });
    render(ICloudSyncPanel, {
      initial: { enabled: true, connections: [connection({ state: 'paused', authenticated: false, counts: {} })] },
    });
    await waitFor(() => expect(mocks.getICloudInventory).toHaveBeenCalled());
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(screen.queryByText(en.frameleaf_icloud_inventory_partial)).toBeNull();
    await openConnectionDialog(en.frameleaf_icloud_connect_account);
    expect(screen.getByRole('button', { name: en.frameleaf_icloud_remove })).toBeInTheDocument();
  });

  it('discards stale background poll responses that resolve after a newer mutation', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    try {
      const running = connection({
        run: {
          id: '0195e2a0-0000-7000-8000-000000000001',
          status: MediaOperationStatus.Rendering,
          progress: 40,
          processedUnits: 4,
          totalUnits: 10,
          retrying: false,
          waiting: false,
          pauseRequested: false,
          errorCode: null,
          startedAt: null,
          finishedAt: null,
          createdAt: '2026-09-23T10:00:00.000Z',
        },
      });
      const paused = connection({
        run: {
          ...running.run!,
          status: MediaOperationStatus.Paused,
          pauseRequested: true,
        },
      });
      let resolveStalePoll!: (value: { enabled: boolean; connections: ICloudConnectionResponseDto[] }) => void;
      const stalePollPromise = new Promise<{ enabled: boolean; connections: ICloudConnectionResponseDto[] }>(
        (resolve) => {
          resolveStalePoll = resolve;
        },
      );
      mocks.listICloudConnections.mockReturnValueOnce(stalePollPromise);
      mocks.controlICloudConnection.mockResolvedValueOnce(paused);

      render(ICloudSyncPanel, { initial: { enabled: true, connections: [running] } });

      // Trigger the 5-second background poll so it is in flight.
      await vi.advanceTimersByTimeAsync(5000);
      expect(mocks.listICloudConnections).toHaveBeenCalledTimes(1);

      // User clicks Pause while the poll is still in flight; control() resolves with Paused state.
      await fireEvent.click(screen.getByRole('button', { name: en.frameleaf_icloud_pause }));
      await waitFor(() => expect(screen.getByRole('button', { name: en.frameleaf_icloud_resume })).toBeInTheDocument());

      // Now the stale poll resolves with the old Rendering snapshot; UI must keep Paused state.
      resolveStalePoll({ enabled: true, connections: [running] });
      await Promise.resolve();
      await Promise.resolve();
      expect(screen.getByRole('button', { name: en.frameleaf_icloud_resume })).toBeInTheDocument();
    } finally {
      vi.useRealTimers();
    }
  });

  it('renders inline validation messages and visible range labels even when Advanced sections are collapsed', async () => {
    render(ICloudSyncPanel, { initial: { enabled: true, connections: [connection()] } });

    const startDate = screen.getByLabelText(en.frameleaf_icloud_start_date);
    const endDate = screen.getByLabelText(en.frameleaf_icloud_end_date);
    // Visible labels for paired date inputs exist in the DOM.
    expect(screen.getByText(en.frameleaf_icloud_start_date)).toBeInTheDocument();
    expect(screen.getByText(en.frameleaf_icloud_end_date)).toBeInTheDocument();

    // Enter an inverted date range while Filters & schedule is collapsed -> Save is disabled and error is shown near Save.
    await fireEvent.input(startDate, { target: { value: '2026-06-10' } });
    await fireEvent.input(endDate, { target: { value: '2026-06-01' } });
    expect(screen.getByRole('button', { name: en.frameleaf_icloud_save })).toBeDisabled();
    expect(screen.getAllByText(en.frameleaf_icloud_error_invalid_date_range).length).toBeGreaterThanOrEqual(2);

    // Fix date range and clear label -> inline label problem message appears.
    await fireEvent.input(endDate, { target: { value: '2026-06-20' } });
    await fireEvent.input(screen.getByLabelText(en.frameleaf_icloud_connection_name), {
      target: { value: ' '.repeat(3) },
    });
    expect(screen.getByText(en.frameleaf_icloud_problem_label)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: en.frameleaf_icloud_save })).toBeDisabled();
  });

  it('reloads inventory when Save accepts a completed run while a stale completion poll is discarded', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    try {
      const running = connection({
        run: {
          id: '0195e2a0-0000-7000-8000-000000000002',
          status: MediaOperationStatus.Rendering,
          progress: 80,
          processedUnits: 8,
          totalUnits: 10,
          retrying: false,
          waiting: false,
          pauseRequested: false,
          errorCode: null,
          startedAt: null,
          finishedAt: null,
          createdAt: '2026-09-23T10:00:00.000Z',
        },
      });
      const completed = connection({
        label: 'Updated label',
        run: {
          ...running.run!,
          status: MediaOperationStatus.Completed,
          progress: 100,
          processedUnits: 10,
          finishedAt: '2026-09-23T10:05:00.000Z',
        },
      });
      let resolveStalePoll!: (value: { enabled: boolean; connections: ICloudConnectionResponseDto[] }) => void;
      const stalePollPromise = new Promise<{ enabled: boolean; connections: ICloudConnectionResponseDto[] }>(
        (resolve) => {
          resolveStalePoll = resolve;
        },
      );
      mocks.listICloudConnections.mockReturnValueOnce(stalePollPromise);
      mocks.updateICloudConnection.mockResolvedValueOnce(completed);

      render(ICloudSyncPanel, { initial: { enabled: true, connections: [running] } });
      await waitFor(() => expect(mocks.getICloudInventory).toHaveBeenCalledTimes(1));

      await vi.advanceTimersByTimeAsync(5000);
      expect(mocks.listICloudConnections).toHaveBeenCalledTimes(1);

      await fireEvent.input(screen.getByLabelText(en.frameleaf_icloud_connection_name), {
        target: { value: 'Updated label' },
      });
      await fireEvent.click(screen.getByRole('button', { name: en.frameleaf_icloud_save }));
      await waitFor(() => expect(mocks.getICloudInventory).toHaveBeenCalledTimes(2));

      // Discarded stale poll with the completed run must not trigger a duplicate reload.
      resolveStalePoll({ enabled: true, connections: [completed] });
      await Promise.resolve();
      await Promise.resolve();
      expect(mocks.getICloudInventory).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });
});
