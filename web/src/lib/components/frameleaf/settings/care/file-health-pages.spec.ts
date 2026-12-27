import type { AdminConfigDto } from '@frameleaf/sdk';
import { render, screen, within } from '@testing-library/svelte';
import { addMessages } from 'svelte-i18n';
import { sdkMock } from '$lib/__mocks__/sdk.mock';
import { SystemConfigDraftStore } from '$lib/frameleaf/system-config-draft.svelte';
import { locale } from '$lib/stores/preferences.store';
import en from '../../../../../../../i18n/en.json';
import Overview from '../overview/Overview.svelte';
import FileChecks from './FileChecks.svelte';
import LibraryCareLanding from './LibraryCareLanding.svelte';
import ThingsToFix from './ThingsToFix.svelte';

/**
 * FL-2105: one unreadable upload and one missing file, said the same way on every page. The file checks have
 * reported neither yet, which is what made File checks say every photo was fine.
 */
const draft = vi.hoisted(() => ({ store: undefined as unknown }));
vi.mock('$app/state', () => ({ page: { url: new URL('http://localhost/user-settings?area=care') } }));
vi.mock('$app/navigation', () => ({ goto: vi.fn() }));
vi.mock('$lib/managers/auth-manager.svelte', () => ({
  authManager: { user: { id: 'u1', isAdmin: true }, authenticated: true, captureSession: () => () => true },
}));
vi.mock('$lib/managers/feature-flags-manager.svelte', () => ({
  featureFlagsManager: { value: { configFile: false } },
}));
vi.mock('$lib/frameleaf/system-config-draft.svelte', async (original) => ({
  ...(await original<object>()),
  requireSystemConfigDraft: () => draft.store,
  getSystemConfigDraft: () => draft.store,
}));

const config = () =>
  ({
    integrityChecks: {
      missingFiles: { enabled: true },
      untrackedFiles: { enabled: true },
      checksumFiles: { enabled: true, timeLimit: 3_600_000, percentageLimit: 1 },
    },
    libraryCare: { healthScan: true, checksumScan: true, livePhotoRepair: true, rawRecovery: true },
  }) as unknown as AdminConfigDto;

const ran = '2026-12-14T07:00:00.000Z';
const region = async (name: string) => within(await screen.findByRole('region', { name }));

describe('the file health pages (FL-2105)', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    locale.set('en');
    addMessages('en', en);
    addMessages('dev', en);
    draft.store = new SystemConfigDraftStore(
      { config: config(), revision: 'r1' },
      { defaults: config(), load: vi.fn(), save: vi.fn() },
    );
    for (const name of Object.keys(sdkMock) as (keyof typeof sdkMock)[]) {
      if (vi.isMockFunction(sdkMock[name])) {
        (sdkMock[name] as unknown as ReturnType<typeof vi.fn>).mockRejectedValue(new Error('not in this test'));
      }
    }
    sdkMock.getIntegrityOverview.mockResolvedValue({
      missing: 1,
      missingKinds: { originals: 1, sidecars: 0, remakeable: 0 },
      damaged: 1,
      unreadable: 1,
      stray: 0,
      rawToMatch: 0,
      unreachable: [],
      running: [],
      history: [],
    });
    sdkMock.getIntegrityReportSummary.mockResolvedValue({ missing_file: 0, checksum_mismatch: 0, untracked_file: 0 });
    sdkMock.getIntegrityCheckRuns.mockResolvedValue({ missing_file: ran, checksum_mismatch: ran, untracked_file: ran });
    sdkMock.getIntegrityReport.mockResolvedValue({ items: [] });
    sdkMock.getAttention.mockResolvedValue({
      items: [],
      checks: [],
      dismissed: [],
      fileProblems: { fixed: 0, needsYou: 2, since: null, latest: null },
      processingFailures: { count: 0, setAside: 0 },
    } as never);
  });

  it('File checks', async () => {
    render(FileChecks, { pollMs: 60_000 });
    const hero = await region('File check status');
    expect(await hero.findByRole('heading', { name: '2 files need attention' })).toBeInTheDocument();
    expect(
      hero.getByText(/^1 file is missing and none is damaged\. 1 file won’t open and was probably already broken/),
    ).toBeInTheDocument();
    expect(screen.queryByText(/present and undamaged/)).not.toBeInTheDocument();
    expect(screen.queryByText('None damaged')).not.toBeInTheDocument();
    expect(screen.queryByText(/changed since Frameleaf stored it/)).not.toBeInTheDocument();
  });

  it('Library care', async () => {
    render(LibraryCareLanding);
    expect(await screen.findByText('2 files need attention')).toBeInTheDocument();
    expect(screen.getByText('1 missing file')).toBeInTheDocument();
    expect(screen.getByText('1 file won’t open')).toBeInTheDocument();
    expect(screen.queryByText('Changed since it was stored')).not.toBeInTheDocument();
  });

  it('Things to fix', async () => {
    render(ThingsToFix);
    const hero = await region('Things to fix');
    expect(await hero.findByRole('heading', { name: '2 files need attention' })).toBeInTheDocument();
    expect(hero.getByText(/^1 file is missing and none is damaged\. 1 file won’t open/)).toBeInTheDocument();
  });

  it('Overview', async () => {
    render(Overview);
    expect(await screen.findByText('2 photos need a look')).toBeInTheDocument();
    expect(screen.getByText('1 missing · 1 won’t open')).toBeInTheDocument();
  });
});
