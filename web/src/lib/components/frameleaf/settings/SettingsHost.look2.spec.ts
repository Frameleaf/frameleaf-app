import { LookDesign, LookView } from '@frameleaf/sdk';
import { cleanup, render, screen, waitFor, within } from '@testing-library/svelte';
import userEvent from '@testing-library/user-event';
import { addMessages, locale } from 'svelte-i18n';
import { SvelteURL } from 'svelte/reactivity';
import { pageAt } from '$lib/frameleaf/look2-settings-pages';
import { look } from '$lib/frameleaf/look.svelte';
import { isBackupSection, SETTINGS_AREAS, type SettingsHostSection } from '$lib/frameleaf/settings-areas';
import en from '../../../../../../i18n/en.json';
import MockText from '../../../../test-data/components/MockText.svelte';
import SettingsHost from './SettingsHost.svelte';

/**
 * FL-2492: Settings in Frameleaf 2.0, drawn for real. Every page the classic Settings has opens at its own address in
 * both views, the sidebar says where it is, and search finds it; nobody is offered a page they do not have today.
 */
const state = vi.hoisted(() => ({
  url: new URL('http://localhost/user-settings'),
  goto: vi.fn(),
  user: { id: 'me', name: 'Ada', isAdmin: true },
  draft: undefined as unknown,
}));
vi.mock('$app/state', () => ({
  page: {
    get url() {
      return state.url;
    },
  },
}));
vi.mock('$app/navigation', () => ({ goto: state.goto, beforeNavigate: vi.fn() }));
vi.mock('$lib/managers/auth-manager.svelte', () => ({
  authManager: {
    captureSession: () => () => true,
    get user() {
      return state.user;
    },
    params: {},
  },
}));
vi.mock('$lib/frameleaf/system-config-draft.svelte', async (importOriginal) => ({
  ...(await importOriginal<typeof import('$lib/frameleaf/system-config-draft.svelte')>()),
  getSystemConfigDraft: () => state.draft,
}));
const serverConfig = vi.hoisted(() => ({ value: { serverName: '' } }));
vi.mock('$lib/managers/server-config-manager.svelte', () => ({ serverConfigManager: serverConfig }));
vi.mock('$lib/components/frameleaf/analytics/AnalyticsArea.svelte', async () => ({
  default: (await import('../../../../test-data/components/MockText.svelte')).default,
}));
vi.mock('$lib/components/frameleaf/settings/CommandCenterOverview.svelte', async () => ({
  default: (await import('../../../../test-data/components/MockText.svelte')).default,
}));
vi.mock('$lib/components/frameleaf/backup/BackupArea.svelte', async () => ({
  default: (await import('../../../../test-data/components/MockBackupArea.svelte')).default,
}));
vi.mock('$lib/components/frameleaf/computers/ComputersLanding.svelte', async () => ({
  default: (await import('../../../../test-data/components/MockComputersLanding.svelte')).default,
}));
vi.mock('$lib/components/frameleaf/cloud/CloudTourHost.svelte', async () => ({
  default: (await import('../../../../test-data/components/MockText.svelte')).default,
}));
vi.mock('$lib/components/frameleaf/settings/UtilitiesArea.svelte', async () => ({
  default: (await import('../../../../test-data/components/MockText.svelte')).default,
}));
// FL-368: the landing pages read live state of their own; the host only has to mount them.
vi.mock('$lib/components/frameleaf/settings/notifications/NotificationsLanding.svelte', async () => ({
  default: (await import('../../../../test-data/components/MockText.svelte')).default,
}));
vi.mock('$lib/components/frameleaf/settings/server-settings/ServerLanding.svelte', async () => ({
  default: (await import('../../../../test-data/components/MockText.svelte')).default,
}));
vi.mock('$lib/components/frameleaf/settings/preferences/PreferencesLanding.svelte', async () => ({
  default: (await import('../../../../test-data/components/MockText.svelte')).default,
}));
// FL-366: so do Library care, Maintenance, Search & intelligence and Editing & playback.
vi.mock('$lib/components/frameleaf/settings/care/LibraryCareLanding.svelte', async () => ({
  default: (await import('../../../../test-data/components/MockText.svelte')).default,
}));
vi.mock('$lib/components/frameleaf/settings/care/MaintenanceLanding.svelte', async () => ({
  default: (await import('../../../../test-data/components/MockText.svelte')).default,
}));
vi.mock('$lib/components/frameleaf/settings/intelligence/SearchLanding.svelte', async () => ({
  default: (await import('../../../../test-data/components/MockText.svelte')).default,
}));
// FL-365: Storage & originals and Import & export open on landing pages of their own.
vi.mock('$lib/components/frameleaf/settings/storage/StorageLanding.svelte', async () => ({
  default: (await import('../../../../test-data/components/MockText.svelte')).default,
}));
vi.mock('$lib/components/frameleaf/settings/imports/ImportLanding.svelte', async () => ({
  default: (await import('../../../../test-data/components/MockText.svelte')).default,
}));
vi.mock('$lib/components/frameleaf/settings/editing/EditingLanding.svelte', async () => ({
  default: (await import('../../../../test-data/components/MockText.svelte')).default,
}));
vi.mock('@frameleaf/sdk', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@frameleaf/sdk')>()),
  getAdminConfigHistory: vi.fn().mockResolvedValue({ entries: [] }),
  getMyPreferenceHistory: vi.fn().mockResolvedValue({
    entries: [
      {
        id: 'pref-1',
        createdAt: '2026-09-24T10:00:00.000Z',
        deviceLabel: 'iOS · Mobile',
        changes: [{ path: 'tags.enabled', before: 'false', after: 'true' }],
        omittedChanges: 0,
      },
    ],
  }),
  getAnalyticsScopes: vi.fn().mockResolvedValue({
    scopes: [
      { kind: 'host', value: 'all', label: '', libraryId: null, removed: false, userId: null },
      { kind: 'account', value: 'user:ada', label: 'Ada', libraryId: null, removed: false, userId: 'ada' },
      { kind: 'library', value: 'library:l1', label: 'Archive', libraryId: 'l1', removed: false, userId: 'ada' },
    ],
  }),
}));

const ICON = 'M12 2L2 22h20Z';
/** Every section there is, titled so that search can tell them apart. */
const everySection: SettingsHostSection[] = SETTINGS_AREAS.flatMap(({ sections, personal = [] }) => [
  ...sections.map((key) => ({ key, title: `server ${key}`, admin: true })),
  ...personal.map((key) => ({ key, title: `own ${key}` })),
]).map((section) => ({ ...section, subtitle: '', icon: ICON, component: MockText }));
const ownSections = everySection.filter(({ admin }) => !admin);

const PLACES = SETTINGS_AREAS.filter(({ id }) => id !== 'trash').flatMap(({ id, sections, personal = [] }) =>
  [...sections, ...personal].map((key) => ({ area: id, key })),
);
const VIEWS = [LookView.Everyday, LookView.Advanced];

const open = async (href: string, { view = LookView.Everyday, isAdmin = true } = {}) => {
  await look.set({ design: LookDesign.V2, view });
  state.url = new SvelteURL(`http://localhost${href}`);
  state.user = { id: 'me', name: 'Ada', isAdmin };
  state.goto.mockReset().mockResolvedValue(undefined);
  const result = render(SettingsHost, { sections: isAdmin ? everySection : ownSections });
  await waitFor(() => expect(document.querySelector('.fl2-settings')).not.toBeNull(), { timeout: 20_000 });
  return result;
};
const nav = () => screen.getByRole('navigation', { name: 'Settings navigation' });
const names = () =>
  within(nav())
    .getAllByRole('link')
    .map((link) => link.getAttribute('aria-label'));
const current = () => nav().querySelector('[aria-current="page"]')?.getAttribute('aria-label');
const NAMES: Record<string, string> = {
  look: 'Profile and Look',
  signIn: 'Sign-In and Privacy',
  notifications: 'Notifications',
  import: 'Import and Export',
  storage: 'Storage and Trash',
  libraries: 'Libraries',
  search: 'Search and Faces',
  editing: 'Editing and Playback',
  care: 'Library Care',
  sharing: 'Sharing',
  users: 'Users',
  who: 'Who Can Sign In',
  backup: 'Backup',
  cloud: 'Frameleaf Cloud',
  work: 'Background Work',
  computers: 'Computers',
  night: 'Overnight Schedule',
  server: 'Server and Updates',
};

describe('Settings in Frameleaf 2.0', () => {
  beforeAll(async () => {
    addMessages('en', en);
    await locale.set('en');
  });
  afterAll(() => locale.set('dev'));
  afterEach(() => look.set({ design: LookDesign.Classic }));

  it.each(VIEWS)(
    'opens every settings page at its own address in %s and says where it is',
    async (view) => {
      const lost: string[] = [];
      for (const { area, key } of PLACES) {
        await open(`/user-settings?area=${area}&section=${key}`, { view });
        const page = pageAt(area, key)!;
        const drawn = isBackupSection(area, key)
          ? await screen.findByTestId('backup-area', {}, { timeout: 20_000 })
          : document.querySelector(`#setting-${key}`);
        if (!drawn || current() !== NAMES[page.id]) {
          lost.push(`${area}/${key}: ${drawn ? current() : 'not drawn'}`);
        }
        cleanup();
      }
      expect(lost).toEqual([]);
    },
    120_000,
  );

  it.each(VIEWS)(
    'finds every settings page by search in %s',
    async (view) => {
      await open('/user-settings', { view });
      const user = userEvent.setup();
      const field = screen.getByRole('searchbox', { name: /search/i });
      const lost: string[] = [];
      for (const { area, key } of PLACES) {
        const own = SETTINGS_AREAS.find(({ id }) => id === area)!.personal?.includes(key);
        const title = `${own ? 'own' : 'server'} ${key}`;
        await user.clear(field);
        await user.type(field, title);
        const found = [...document.querySelectorAll('#settings-search-results strong')].map((node) =>
          node.textContent?.toLowerCase(),
        );
        if (!found.includes(title)) {
          lost.push(title);
        }
      }
      expect(lost).toEqual([]);
    },
    120_000,
  );

  it('lists a few pages in Everyday and all of them in Advanced, with a way from one to the other', async () => {
    await open('/user-settings');
    expect(names()).toEqual([
      'Back to library',
      'Settings',
      'Profile and Look',
      'Sign-In and Privacy',
      'Notifications',
      'Import and Export',
      'Storage and Trash',
      'Search and Faces',
      'Sharing',
      'Backup',
      'Frameleaf Cloud',
    ]);
    cleanup();
    await open('/user-settings', { view: LookView.Advanced });
    expect(names()).toEqual(expect.arrayContaining([...Object.values(NAMES), 'Automations', 'Library Analytics']));
    expect(names()).toContain('Change History');
  });

  it('opens on a list of pages for a member, and offers them no page of the server', async () => {
    await open('/user-settings', { isAdmin: false });
    expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent('Settings');
    expect(current()).toBe('Settings');
    expect(names()).toEqual([
      'Back to library',
      'Settings',
      'Profile and Look',
      'Sign-In and Privacy',
      'Notifications',
      'Import and Export',
      'Sharing',
    ]);
    await userEvent.click(screen.getByRole('button', { name: 'See all settings in Advanced' }));
    await waitFor(() =>
      expect(names()).toEqual([
        'Back to library',
        'Settings',
        'Profile and Look',
        'Sign-In and Privacy',
        'Notifications',
        'Change History',
        'Import and Export',
        'Library Care',
        'Automations',
        'Sharing',
      ]),
    );
  });

  it.each(['storage', 'backups', 'users', 'server', 'cloud', 'security', 'processing', 'overview'])(
    'does not open %s for a member, whichever view they chose',
    async (area) => {
      for (const view of VIEWS) {
        await open(`/user-settings?area=${area}`, { isAdmin: false, view });
        expect(['Settings', 'Profile and Look']).toContain(current());
        expect(document.querySelector('[id^="setting-"]')).toBeNull();
        cleanup();
      }
    },
  );

  it('keeps older links working', async () => {
    for (const [href, name] of [
      ['?isOpen=storage-template', 'Storage and Trash'],
      ['?isOpen=job', 'Background Work'],
      ['?isOpen=nightly-tasks', 'Overnight Schedule'],
      ['?area=processing&section=workers', 'Computers'],
      ['?area=security&section=password', 'Sign-In and Privacy'],
      ['?open=oauth', 'Sign-In and Privacy'],
      ['?area=maintenance', 'Server and Updates'],
      ['?area=care&section=enrichment-care', 'Search and Faces'],
      ['?area=preferences&section=shared-link-defaults', 'Sharing'],
    ]) {
      await open(`/user-settings${href}`);
      expect(current(), href).toBe(name);
      cleanup();
    }
  });

  it('puts the way back above the title, to the page that lists this one', async () => {
    await open('/user-settings?area=preferences&section=shared-link-defaults');
    const back = document.querySelector('.kit-back')!;
    expect(back).toHaveTextContent('Sharing');
    expect(back).toHaveAttribute('href', '/user-settings?area=sharing');
    const title = screen.getByRole('heading', { level: 1 });
    expect(back.compareDocumentPosition(title) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    cleanup();
    await open('/user-settings?area=sharing');
    expect(screen.getByRole('link', { name: /Shared-link-defaults/ })).toBeInTheDocument();
  });

  it('leaves the classic Settings as it was', async () => {
    await look.set({ design: LookDesign.Classic });
    state.url = new SvelteURL('http://localhost/user-settings?area=storage');
    state.user = { id: 'me', name: 'Ada', isAdmin: true };
    render(SettingsHost, { sections: everySection });
    expect(document.querySelector('.fl2-settings')).toBeNull();
    expect(screen.getByRole('button', { name: 'Storage & originals' })).toHaveAttribute('aria-current', 'page');
  });
});
