import {
  CloudBackupBrowseEntryType,
  CloudBackupKeyMode,
  CloudBackupManifestStatus,
  ICloudMediaTypesFilter,
  ICloudSyncOrder,
  LockedEncryptionMode,
  SpeechScope,
  SuppressionScope,
  type CloudBackupManifestDto,
  type CloudBackupStatusResponseDto,
  type CloudMlWalletDto,
  type ICloudConnectionResponseDto,
  type ImportConnectionResponseDto,
} from '@frameleaf/sdk';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/svelte';
import { init, register, waitLocale } from 'svelte-i18n';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { sdkMock } from '$lib/__mocks__/sdk.mock';
import AddFolderPage from '$lib/components/frameleaf/AddFolderPage.svelte';
import ICloudSyncPanel from '$lib/components/frameleaf/ICloudSyncPanel.svelte';
import LockedRulesPanel from '$lib/components/frameleaf/access/LockedRulesPanel.svelte';
import SupporterSection from '$lib/components/frameleaf/access/SupporterSection.svelte';
import BackupBrowse from '$lib/components/frameleaf/backup/BackupBrowse.svelte';
import CloudBackupRestoreSection from '$lib/components/frameleaf/cloud/CloudBackupRestoreSection.svelte';
import CloudMlWalletCard from '$lib/components/frameleaf/cloud/CloudMlWalletCard.svelte';
import FrameleafName from '$lib/components/frameleaf/cloud/FrameleafName.svelte';
import LicenseSection from '$lib/components/frameleaf/cloud/LicenseSection.svelte';
import PhotoLocationScan from '$lib/components/frameleaf/settings/care/PhotoLocationScan.svelte';
import DriveConnectForm from '$lib/components/frameleaf/settings/imports/drives/DriveConnectForm.svelte';
import DriveFolders from '$lib/components/frameleaf/settings/imports/drives/DriveFolders.svelte';
import SpokenWordsSettings from '$lib/components/frameleaf/settings/intelligence/SpokenWordsSettings.svelte';
import Words from '$lib/components/frameleaf/settings/intelligence/Words.svelte';
import AddPerson from '$lib/components/frameleaf/settings/people/AddPerson.svelte';
import PersonPage from '$lib/components/frameleaf/settings/people/PersonPage.svelte';
import LockedEncryptionPage from '$lib/components/frameleaf/settings/security/locked-encryption/LockedEncryptionPage.svelte';
import { DRIVE_SOURCES } from '$lib/frameleaf/cloud-drives';
import { authManager } from '$lib/managers/auth-manager.svelte';
import { featureFlagsManager } from '$lib/managers/feature-flags-manager.svelte';
import { userAdminFactory } from '@test-data/factories/user-factory';
import { ownPreferencesPending } from './own-preferences-pending.svelte';

const nav = vi.hoisted(() => ({
  guard: undefined as
    | ((event: { cancel: () => void; from: { url: URL } | null; to: { url: URL } | null; type: string }) => void)
    | undefined,
  goto: vi.fn<(url: URL) => Promise<void>>(),
}));

const confirmFrameleaf = vi.hoisted(() => vi.fn<() => Promise<boolean>>());

vi.mock('$app/navigation', () => ({
  beforeNavigate: (cb: typeof nav.guard) => {
    nav.guard = cb;
  },
  goto: nav.goto,
}));

vi.mock('$lib/frameleaf/confirm', () => ({
  confirmFrameleaf,
  confirm: confirmFrameleaf,
}));

const FROM = { url: new URL('http://localhost/user-settings?area=preferences&section=account') };
const TO = { url: new URL('http://localhost/user-settings?area=preferences&section=app-settings') };

const assertCleanNavigationAllowed = (from = FROM, to = TO) => {
  expect(ownPreferencesPending.dirty).toBe(false);
  const cancel = vi.fn();
  nav.guard!({ cancel, from, to, type: 'link' });
  expect(cancel).not.toHaveBeenCalled();
  expect(confirmFrameleaf).not.toHaveBeenCalled();
};

const assertDirtyNavigationGuarded = async (from = FROM, to = TO) => {
  await waitFor(() => expect(ownPreferencesPending.dirty).toBe(true));

  // Choosing "Keep editing" cancels navigation and does not call goto.
  confirmFrameleaf.mockResolvedValueOnce(false);
  const cancelKeep = vi.fn();
  nav.guard!({ cancel: cancelKeep, from, to, type: 'link' });
  expect(cancelKeep).toHaveBeenCalledOnce();
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(nav.goto).not.toHaveBeenCalled();

  // Choosing "Discard and continue" calls goto(destination).
  confirmFrameleaf.mockResolvedValueOnce(true);
  const cancelDiscard = vi.fn();
  nav.guard!({ cancel: cancelDiscard, from, to, type: 'link' });
  expect(cancelDiscard).toHaveBeenCalledOnce();
  await waitFor(() => expect(nav.goto).toHaveBeenCalledWith(to.url));
};

const adminUser = userAdminFactory.build({
  id: 'u-1',
  name: 'Alex Taylor',
  email: 'alex@example.com',
  isAdmin: true,
  username: null,
  quotaSizeInBytes: null,
  storageLabel: null,
  license: null,
});

const manifestFixture: CloudBackupManifestDto = {
  key: '2026-12-30T00:00:00Z',
  status: CloudBackupManifestStatus.Complete,
  createdAt: '2026-12-30T00:00:00.000Z',
  finishedAt: null,
  assets: 12,
  files: 12,
  bytes: 1024,
  databaseKey: null,
} as unknown as CloudBackupManifestDto;

describe('Settings forms unsaved-changes guard (FL-2520)', () => {
  beforeAll(async () => {
    await init({ fallbackLocale: 'en-US' });
    register('en-US', () => import('$i18n/en.json'));
    await waitLocale('en-US');
  });

  beforeEach(async () => {
    vi.clearAllMocks();
    nav.guard = undefined;
    nav.goto.mockResolvedValue(undefined);
    authManager.setUser(adminUser);
    authManager.setPreferences({
      revision: 'rev-1',
      purchase: { showSupportBadge: false },
      folders: { enabled: false, sidebarWeb: false },
      memories: { enabled: true, duration: 7 },
      ratings: { enabled: true },
      people: { enabled: true, sidebarWeb: false },
      sharedLinks: { enabled: true, sidebarWeb: false },
      tags: { enabled: true, sidebarWeb: false },
      download: { archiveSize: 4_294_967_296, includeEmbeddedVideos: false },
      albums: { defaultAssetOrder: 'desc' },
      cast: { gCastEnabled: false },
      emailNotifications: { enabled: true, albumInvite: true, albumUpdate: true },
    } as never);
    sdkMock.getServerFeatures.mockResolvedValue({
      email: false,
      oauth: false,
      supporter: false,
      configFile: false,
      smartSearch: true,
      facialRecognition: true,
      duplicateDetection: true,
      map: true,
      reverseGeocoding: true,
      importFaces: false,
      sidecar: true,
      search: true,
      trash: true,
      oauthAutoLaunch: false,
      passwordLogin: true,
      ocr: true,
    } as never);
    await featureFlagsManager.init();
    sdkMock.getCloudStatus.mockResolvedValue({ state: 'unlinked' } as never);
    sdkMock.getLicenseStatus.mockResolvedValue({
      state: 'none',
      kind: null,
      keyHint: null,
      expiresAt: null,
      graceUntil: null,
      fingerprint: { instanceId: 'inst-1', jkt: 'kid' },
      entitlements: {
        frameleafCloud: false,
        remoteAccess: false,
        cloudMl: false,
        cloudBackup: false,
        supporter: false,
      },
      licensed: false,
      refresh: { refreshedAt: null, nextRefreshAt: null, lastError: null },
      offline: false,
      linked: false,
      configured: true,
      key: null,
      plan: null,
    } as never);
    sdkMock.getLicenseProducts.mockResolvedValue({ products: [], licensedDiscount: 0 } as never);
    sdkMock.getAlbumRail.mockResolvedValue({ albums: [] } as never);
  });

  afterEach(() => {
    cleanup();
    expect(ownPreferencesPending.dirty).toBe(false);
  });

  it('1. SupporterSection: holds unsaved supporter key and releases when cleared', async () => {
    sdkMock.getLicenseProducts.mockResolvedValue({ products: [], licensedDiscount: 0 } as never);
    const { container } = render(SupporterSection);
    assertCleanNavigationAllowed();

    const input = container.querySelector(':scope form input') as HTMLInputElement;
    await fireEvent.input(input, { target: { value: 'FL-I-TEST-1234' } });
    await waitFor(() => expect(ownPreferencesPending.dirty).toBe(true));

    await fireEvent.input(input, { target: { value: '' } });
    await waitFor(() => expect(ownPreferencesPending.dirty).toBe(false));

    await fireEvent.input(input, { target: { value: 'FL-I-TEST-1234' } });
    await assertDirtyNavigationGuarded();
  });

  it('2. LicenseSection: holds unsaved licence key and releases when cleared', async () => {
    render(LicenseSection);
    const input = await screen.findByRole('textbox');
    assertCleanNavigationAllowed();

    await fireEvent.input(input, { target: { value: 'FL-S-TEST-9999' } });
    await waitFor(() => expect(ownPreferencesPending.dirty).toBe(true));

    await fireEvent.input(input, { target: { value: '' } });
    await waitFor(() => expect(ownPreferencesPending.dirty).toBe(false));

    await fireEvent.input(input, { target: { value: 'FL-S-TEST-9999' } });
    await assertDirtyNavigationGuarded();
  });

  it('3. FrameleafName: holds only when typed name differs from saved name', async () => {
    sdkMock.checkRemoteName.mockResolvedValue({
      name: 'cedar-home',
      address: 'cedar-home.frameleaf.net',
      verdict: 'available',
      reason: null,
      message: null,
    } as never);
    render(FrameleafName, { name: 'taylor-home', onSaved: vi.fn() });
    assertCleanNavigationAllowed();

    await fireEvent.click(screen.getByRole('button', { name: 'Change name…' }));
    // Opening with the saved name prefilled is still unchanged.
    assertCleanNavigationAllowed();

    const input = screen.getByRole('textbox', { name: 'Name for this server on frameleaf.net' });
    await fireEvent.input(input, { target: { value: 'cedar-home' } });
    await waitFor(() => expect(ownPreferencesPending.dirty).toBe(true));

    // Reverting to the saved name releases the hold.
    await fireEvent.input(input, { target: { value: 'taylor-home' } });
    await waitFor(() => expect(ownPreferencesPending.dirty).toBe(false));

    await fireEvent.input(input, { target: { value: 'cedar-home' } });
    await assertDirtyNavigationGuarded();
  });

  it('4. LockedRulesPanel: holds when draft rules differ from baseline', async () => {
    sdkMock.getAuthStatus.mockResolvedValue({ pinCode: true, isElevated: true, password: true } as never);
    sdkMock.getMyPreferences.mockResolvedValue({
      revision: 'rev-1',
      lockedRulesRevealed: true,
      privacy: {
        suppression: {
          personIds: [],
          petIds: [],
          tagIds: [],
          scope: Object.values(SuppressionScope)[0],
        },
      },
    } as never);
    sdkMock.getAllTags.mockResolvedValue([]);
    sdkMock.getAllPets.mockResolvedValue([]);
    sdkMock.getAllPeople.mockResolvedValue({ people: [], total: 0, hidden: 0, hasNextPage: false } as never);

    render(LockedRulesPanel);
    await waitFor(() => expect(sdkMock.getMyPreferences).toHaveBeenCalled());
    const radios = await screen.findAllByRole('radio');
    assertCleanNavigationAllowed();

    const otherRadio = radios.find((r) => !(r as HTMLInputElement).checked)!;
    await fireEvent.click(otherRadio);
    await assertDirtyNavigationGuarded();
  });

  it('5. LockedEncryptionPage: holds unsaved unlock passphrase', async () => {
    sdkMock.getAuthStatus.mockResolvedValue({ pinCode: true, isElevated: false, password: true } as never);
    sdkMock.getLockedEncryption.mockResolvedValue({
      enabled: true,
      mode: LockedEncryptionMode.Advanced,
      unlocked: false,
      askAgainHours: 72,
      counts: { encrypted: 5, unencrypted: 0, missing: 0 },
      progress: null,
      expiresAt: null,
      recoveryKeyCreatedAt: null,
    } as never);

    const { container } = render(LockedEncryptionPage);
    await waitFor(() => expect(container.querySelector(':scope form input')).not.toBeNull());
    assertCleanNavigationAllowed();

    const input = container.querySelector(':scope form input') as HTMLInputElement;
    await fireEvent.input(input, { target: { value: 'my-secret-passphrase' } });
    await assertDirtyNavigationGuarded();
  });

  it('6. SpokenWordsSettings: holds when toggled away from saved status', async () => {
    sdkMock.getSpeechCapabilities.mockResolvedValue({ version: 1 } as never);
    sdkMock.getSpeechStatus.mockResolvedValue({
      enabled: false,
      scope: SpeechScope.Library,
      albumIds: [],
      destinationId: null,
      generation: 1,
      indexedCount: 0,
      pendingCount: 0,
      failedCount: 0,
    } as never);
    sdkMock.getMlCapabilities.mockResolvedValue({ workloads: [] } as never);

    render(SpokenWordsSettings);
    const toggle = await screen.findByRole('switch');
    assertCleanNavigationAllowed();

    await fireEvent.click(toggle);
    await waitFor(() => expect(ownPreferencesPending.dirty).toBe(true));

    // Toggling back to saved value releases the hold.
    await fireEvent.click(toggle);
    await waitFor(() => expect(ownPreferencesPending.dirty).toBe(false));

    await fireEvent.click(toggle);
    await assertDirtyNavigationGuarded();
  });

  it('7. Words: holds unsaved word in chip-adder input', async () => {
    render(Words, { label: 'Topics', words: ['wedding'], onChange: vi.fn() });
    assertCleanNavigationAllowed();

    const input = screen.getByRole('textbox');
    await fireEvent.input(input, { target: { value: 'birthday' } });
    await assertDirtyNavigationGuarded();
  });

  it('8. AddPerson: holds unsaved new-person details and prompts on back navigation', async () => {
    sdkMock.getConfig.mockResolvedValue({ user: { newUserStorageQuota: null } } as never);
    const { container } = render(AddPerson, { users: [adminUser], onDone: vi.fn() });
    const addFrom = { url: new URL('http://localhost/user-settings?area=users&section=accounts&create=1') };
    const usersTo = { url: new URL('http://localhost/user-settings?area=users&section=accounts') };
    assertCleanNavigationAllowed(addFrom, usersTo);

    const input = container.querySelector('input') as HTMLInputElement;
    await fireEvent.input(input, { target: { value: 'Jordan' } });
    await assertDirtyNavigationGuarded(addFrom, usersTo);
  });

  it('9. PersonPage: holds when person details differ from saved user', async () => {
    sdkMock.getUserPinCodeStateAdmin.mockResolvedValue({
      pinCode: false,
      passkeys: 0,
      twoFactorEnabled: false,
    } as never);
    sdkMock.getUserHistoryAdmin.mockResolvedValue([] as never);
    const { container } = render(PersonPage, {
      user: adminUser,
      users: [adminUser],
      preferences: authManager.preferences,
      sessions: [],
      savePreferences: vi.fn(),
      loadPreferences: vi.fn(),
    });
    const personFrom = { url: new URL('http://localhost/user-settings?area=users&section=accounts&user=u-1') };
    const usersTo = { url: new URL('http://localhost/user-settings?area=users&section=accounts') };
    assertCleanNavigationAllowed(personFrom, usersTo);

    const nameInput = container.querySelector('input') as HTMLInputElement;
    await fireEvent.input(nameInput, { target: { value: 'Alex Changed' } });
    await waitFor(() => expect(ownPreferencesPending.dirty).toBe(true));

    await fireEvent.input(nameInput, { target: { value: adminUser.name } });
    await waitFor(() => expect(ownPreferencesPending.dirty).toBe(false));

    await fireEvent.input(nameInput, { target: { value: 'Alex Changed' } });
    await assertDirtyNavigationGuarded(personFrom, usersTo);
  });

  it('10. AddFolderPage: holds unsaved folder details', async () => {
    const { container } = render(AddFolderPage, {
      owners: [adminUser],
      onAdded: vi.fn(),
      onCancel: vi.fn(),
      onOpenChecks: vi.fn(),
    });
    assertCleanNavigationAllowed();

    const nameInput = container.querySelector('input[type="text"], input:not([type])') as HTMLInputElement;
    await fireEvent.input(nameInput, { target: { value: 'Family Archive' } });
    await assertDirtyNavigationGuarded();
  });

  it('11. DriveConnectForm: holds unsaved Nextcloud/WebDAV credentials', async () => {
    const { container } = render(DriveConnectForm, { onConnected: vi.fn() });
    assertCleanNavigationAllowed();

    const urlInput = container.querySelector('input[type="url"]') as HTMLInputElement;
    await fireEvent.input(urlInput, { target: { value: 'https://cloud.example.com' } });
    await assertDirtyNavigationGuarded();
  });

  it('12. DriveFolders: holds when folder selection differs from saved roots', async () => {
    sdkMock.getImportConnectionFolders.mockResolvedValue({
      folders: [{ path: '/Photos', name: 'Photos', hasChildren: false }],
      loose: 0,
    } as never);
    const connection = {
      id: 'conn-1',
      provider: 'webdav',
      displayName: 'Nextcloud',
      roots: [],
      lastScanAt: null,
    } as unknown as ImportConnectionResponseDto;

    render(DriveFolders, {
      source: DRIVE_SOURCES.webdav,
      connection,
      onBack: vi.fn(),
      onNext: vi.fn(),
    });
    const checkboxes = await screen.findAllByRole('checkbox');
    assertCleanNavigationAllowed();

    await fireEvent.click(checkboxes[0]);
    await assertDirtyNavigationGuarded();
  });

  it('13. ICloudSyncPanel: holds unsaved connection draft edits', async () => {
    const conn: ICloudConnectionResponseDto = {
      id: 'ic-1',
      label: 'Family iCloud',
      state: 'connected',
      authenticated: true,
      config: {
        libraries: [],
        albums: [],
        includeEdits: true,
        importPeopleNames: false,
        automatic: true,
        intervalHours: 6,
        syncOrder: ICloudSyncOrder.NewestFirst,
        mediaTypes: ICloudMediaTypesFilter.All,
        startDate: null,
        endDate: null,
        maxFileSizeMb: null,
        quietHoursEnabled: false,
        quietHoursStart: '22:00',
        quietHoursEnd: '07:00',
        quietHoursBandwidthMbps: null,
        concurrency: 2,
        stagingGb: 10,
        bandwidthMbps: null,
      },
      counts: {},
      run: null,
    } as unknown as ICloudConnectionResponseDto;
    sdkMock.getICloudInventory.mockResolvedValue({ libraries: [], albums: [], review: [] } as never);

    render(ICloudSyncPanel, { initial: { enabled: true, connections: [conn] } });
    assertCleanNavigationAllowed();

    const labelInput = screen.getAllByDisplayValue('Family iCloud').find((el) => el.tagName === 'INPUT')!;
    await fireEvent.input(labelInput, { target: { value: 'Family iCloud Renamed' } });
    await waitFor(() => expect(ownPreferencesPending.dirty).toBe(true));

    await fireEvent.input(labelInput, { target: { value: 'Family iCloud' } });
    await waitFor(() => expect(ownPreferencesPending.dirty).toBe(false));

    await fireEvent.input(labelInput, { target: { value: 'Family iCloud Renamed' } });
    await assertDirtyNavigationGuarded();
  });

  it('14. PhotoLocationScan: holds when scan options differ from defaults', async () => {
    sdkMock.getLocationScanStatus.mockResolvedValue({
      enabled: true,
      available: true,
      scan: null,
    } as never);

    render(PhotoLocationScan);
    const spendInput = await screen.findByRole('spinbutton');
    assertCleanNavigationAllowed();

    await fireEvent.input(spendInput, { target: { value: '12' } });
    await assertDirtyNavigationGuarded();
  });

  it('15. CloudMlWalletCard: holds when daily cap differs from saved wallet cap', async () => {
    const wallet = {
      balanceUsd: 25,
      heldUsd: 0,
      availableUsd: 25,
      dailyCapUsd: 20,
      spentTodayUsd: 0,
      autoTopUp: false,
      updatedAt: '2026-12-30T00:00:00.000Z',
      topUpUrl: null,
      settingsUrl: null,
    } as unknown as CloudMlWalletDto;

    render(CloudMlWalletCard, { wallet, ready: true });
    assertCleanNavigationAllowed();

    const capInput = screen.getByRole('spinbutton');
    await fireEvent.input(capInput, { target: { value: '15' } });
    await waitFor(() => expect(ownPreferencesPending.dirty).toBe(true));

    await fireEvent.input(capInput, { target: { value: '20' } });
    await waitFor(() => expect(ownPreferencesPending.dirty).toBe(false));

    await fireEvent.input(capInput, { target: { value: '15' } });
    await assertDirtyNavigationGuarded();
  });

  it('16. CloudBackupRestoreSection: holds unsaved whole-library confirmation text', async () => {
    sdkMock.getCloudBackupManifests.mockResolvedValue({ manifests: [manifestFixture] } as never);
    sdkMock.searchCloudBackupManifestItems.mockResolvedValue({ items: [], total: 0 } as never);
    const status = {
      configured: true,
      keyMode: CloudBackupKeyMode.Server,
      keyLoaded: true,
      activeRun: null,
      activeRestore: null,
    } as unknown as CloudBackupStatusResponseDto;

    const { container } = render(CloudBackupRestoreSection, {
      status,
      formatWhen: () => 'now',
      onStatus: vi.fn(),
    });
    await waitFor(() => expect(sdkMock.getCloudBackupManifests).toHaveBeenCalled());
    assertCleanNavigationAllowed();

    const wholeLibrary = await screen.findByRole('radio', { name: 'Whole library' });
    await fireEvent.click(wholeLibrary);
    const confirmInput = container.querySelector('input[type="text"], input:not([type])') as HTMLInputElement;
    await fireEvent.input(confirmInput, { target: { value: 'RESTORE' } });
    await assertDirtyNavigationGuarded();
  });

  it('17. BackupBrowse: holds when backup files/folders are picked for restore', async () => {
    sdkMock.browseCloudBackup.mockResolvedValue({
      entries: [
        {
          path: '/Photos',
          name: 'Photos',
          type: CloudBackupBrowseEntryType.Folder,
          sizeBytes: 2048,
          itemCount: 4,
        },
      ],
      hasMore: false,
    } as never);

    render(BackupBrowse, { manifests: [manifestFixture], onDone: vi.fn() });
    const checkbox = await screen.findByRole('checkbox');
    assertCleanNavigationAllowed();

    await fireEvent.click(checkbox);
    await waitFor(() => expect(ownPreferencesPending.dirty).toBe(true));

    await fireEvent.click(checkbox);
    await waitFor(() => expect(ownPreferencesPending.dirty).toBe(false));

    await fireEvent.click(checkbox);
    await assertDirtyNavigationGuarded();
  });
});
