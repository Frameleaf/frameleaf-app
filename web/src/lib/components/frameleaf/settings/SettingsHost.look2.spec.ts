import { LookDesign, LookView } from '@frameleaf/sdk';
import { cleanup, render, screen, waitFor, within } from '@testing-library/svelte';
import userEvent from '@testing-library/user-event';
import { addMessages, locale } from 'svelte-i18n';
import { SvelteURL } from 'svelte/reactivity';
import { pageAt, SETTINGS_PAGES } from '$lib/frameleaf/look2-settings-pages';
import { look } from '$lib/frameleaf/look.svelte';
import { isBackupSection, SETTINGS_AREAS, type SettingsHostSection } from '$lib/frameleaf/settings-areas';
import { mediaQueryManager } from '$lib/stores/media-query-manager.svelte';
import { sidebarCollapsed } from '$lib/stores/preferences.store';
import { sidebarStore } from '$lib/stores/sidebar.svelte';
import en from '../../../../../../i18n/en.json';
import KeyedTool from '../../../../test-data/components/KeyedTool.svelte';
import MockText from '../../../../test-data/components/MockText.svelte';
import QuietField from '../../../../test-data/components/QuietField.svelte';
import UnsavedField from '../../../../test-data/components/UnsavedField.svelte';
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
  guards: [] as (() => void)[],
}));
vi.mock('$app/state', () => ({
  page: {
    get url() {
      return state.url;
    },
  },
}));
vi.mock('$app/navigation', () => ({
  goto: state.goto,
  beforeNavigate: (guard: () => void) => {
    state.guards.push(guard);
  },
}));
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
  default: (await import('../../../../test-data/components/KeyedTool.svelte')).default,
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
  getMaintenanceStatus: vi.fn().mockResolvedValue({ active: false }),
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
    'shows Trash in the 2.0 look beside the library, without the Settings sidebar, in %s',
    async (view) => {
      await open('/user-settings?area=trash&section=contents', { view });
      expect(await screen.findByRole('heading', { level: 1, name: 'Own Contents' })).toBeInTheDocument();
      expect(document.querySelector('#setting-contents')).not.toBeNull();
      // Whose Trash it is stays on the page; the library's own sidebar and search take the place of the Settings ones.
      expect(screen.getByText(en.frameleaf_cc_scope_applies_account)).toBeInTheDocument();
      expect(screen.queryByRole('navigation', { name: 'Settings navigation' })).toBeNull();
      expect(document.querySelector('.cc-context-bar')).toBeNull();
    },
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

  it('reaches every page Everyday does not list from the link at the foot of its list', async () => {
    await open('/user-settings');
    const listed = new Set(names());
    await userEvent.click(await screen.findByRole('button', { name: 'See all settings in Advanced' }));
    await waitFor(() => expect(names().length).toBeGreaterThan(listed.size));
    const led = Object.fromEntries(
      within(nav())
        .getAllByRole('link')
        .map((link) => [link.getAttribute('aria-label'), link.getAttribute('href')]),
    );
    const others = SETTINGS_PAGES.filter(({ id }) => id !== 'home' && !listed.has(NAMES[id]));
    expect(others.length).toBeGreaterThan(8);
    for (const { id } of others) {
      const name =
        NAMES[id] ??
        { automations: 'Automations', analytics: 'Library Analytics', history: 'Change History' }[id as 'history'];
      expect(led[name], id).toBeTruthy();
    }
    // The list it was on is gone, so the new page's title has the focus.
    expect(document.activeElement).toBe(screen.getByRole('heading', { level: 1 }));
  });

  it("moves to the new page's title when a page is opened from the list", async () => {
    await open('/user-settings');
    const list = await waitFor(() => {
      const drawn = document.querySelector<HTMLElement>('.fl2-set-home');
      expect(drawn).not.toBeNull();
      return drawn!;
    });
    await userEvent.click(within(list).getByRole('link', { name: /Search and Faces/ }));
    expect(state.goto).toHaveBeenCalledWith('/user-settings?area=intelligence', expect.anything());
    await waitFor(() => expect(document.activeElement).toBe(screen.getByRole('heading', { level: 1 })));
  });

  it('keeps whose photos are shown in every link, for a new tab', async () => {
    await open('/user-settings?area=analytics&scope=user%3Aada', { view: LookView.Advanced });
    const work = within(nav()).getByRole('link', { name: 'Background Work' });
    expect(work).toHaveAttribute('href', '/user-settings?area=processing&section=queues&scope=user%3Aada');
    cleanup();
    await open('/user-settings?scope=user%3Aada', { isAdmin: false });
    const list = document.querySelector<HTMLElement>('.fl2-set-home')!;
    expect(
      within(list)
        .getByRole('link', { name: /Sharing/ })
        .getAttribute('href'),
    ).toContain('scope=user%3Aada');
    cleanup();
    await open('/user-settings?area=sharing&scope=user%3Aada');
    expect(screen.getByRole('link', { name: /Shared-link-defaults/ }).getAttribute('href')).toContain(
      'scope=user%3Aada',
    );
  });

  it.each([true, false])(
    'opens an address that names only a section where the classic look does (administrator: %s)',
    async (isAdmin) => {
      const drawn = () => document.querySelector('[id^="setting-"]')?.id;
      const wrong: string[] = [];
      for (const key of new Set(PLACES.map((place) => place.key))) {
        await look.set({ design: LookDesign.Classic });
        state.url = new SvelteURL(`http://localhost/user-settings?section=${key}`);
        state.user = { id: 'me', name: 'Ada', isAdmin };
        render(SettingsHost, { sections: isAdmin ? everySection : ownSections });
        const classic = drawn();
        cleanup();
        await open(`/user-settings?section=${key}`, { isAdmin });
        if (drawn() !== classic) {
          wrong.push(`${key}: ${drawn()} instead of ${classic}`);
        }
        cleanup();
      }
      expect(wrong).toEqual([]);
    },
    120_000,
  );

  it('keeps a page and what is on it when only its view leaves the address', async () => {
    await open('/user-settings?area=processing&section=computers&view=advanced');
    const page = document.querySelector('#setting-computers')!;
    state.url.searchParams.delete('view');
    await waitFor(() => expect(state.url.search).not.toContain('view'));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(document.querySelector('#setting-computers')).toBe(page);
  });

  it.each([LookDesign.V2, LookDesign.Classic])(
    'keeps a page with unsaved changes while searching, out of sight and reach (%s)',
    async (design) => {
      await look.set({ design, view: LookView.Everyday });
      state.url = new SvelteURL('http://localhost/user-settings?area=storage&section=trash');
      state.user = { id: 'me', name: 'Ada', isAdmin: true };
      render(SettingsHost, {
        sections: everySection.map((section) => ({ ...section, component: UnsavedField })),
      });
      const user = userEvent.setup();
      const search = await screen.findByRole('searchbox', { name: /search/i });

      // nothing unsaved: a page is taken away as before, with any keys it listens to
      await user.type(search, 'server');
      expect(screen.queryByLabelText('Nickname')).toBeNull();
      await user.clear(search);

      const field = await screen.findByLabelText('Nickname');
      await user.type(field, 'Ada');
      await user.type(search, 'server');
      expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent('Search results');
      expect(field).toBeInTheDocument();
      expect(field).not.toBeVisible();
      expect(field.closest('[inert]')).not.toBeNull();

      // Leaving asks its question on the page, so the page is there to ask it.
      for (const guard of state.guards) {
        guard();
      }
      await waitFor(() => expect(search).toHaveValue(''));
      expect(screen.getByLabelText('Nickname')).toBe(field);
      expect(field).toBeVisible();
      expect(field).toHaveValue('Ada');
    },
  );

  it('keeps a form that does not report its own changes, once something was typed on it', async () => {
    state.url = new SvelteURL('http://localhost/user-settings?area=storage&section=trash');
    state.user = { id: 'me', name: 'Ada', isAdmin: true };
    render(SettingsHost, {
      sections: everySection.map((section) => ({ ...section, component: QuietField })),
    });
    const user = userEvent.setup();
    const search = await screen.findByRole('searchbox', { name: /search/i });
    await user.type(search, 'server');
    expect(screen.queryByLabelText('Nickname')).toBeNull();
    await user.clear(search);

    await user.type(await screen.findByLabelText('Nickname'), 'Ada');
    await user.type(search, 'server');
    await user.clear(search);
    expect(screen.getByLabelText('Nickname')).toHaveValue('Ada');
  });

  it('never keeps a tool while searching: some act on keys pressed anywhere', async () => {
    delete document.body.dataset.kept;
    await open('/user-settings?area=utilities');
    const user = userEvent.setup();
    await user.type(await screen.findByLabelText('Find a group'), 'lake');
    await user.selectOptions(screen.getByLabelText('Show'), 'All');
    await user.type(screen.getByLabelText('Group name'), 'Lake');
    await user.click(screen.getByRole('switch', { name: 'Turned on' }));
    await user.type(screen.getByRole('searchbox', { name: /search/i }), 'server');
    expect(screen.queryByLabelText('Find a group', { selector: '*' })).toBeNull();

    // the focus is on a search result, where a letter is typed into nothing
    const results = screen.getByRole('main');
    within(results).getAllByRole('button')[0].focus();
    expect(results).toContainElement(document.activeElement as HTMLElement);
    await user.keyboard('k');
    expect(document.body.dataset.kept).toBeUndefined();
  });

  it('keeps a form for a switch or a choice made on it, but not for a search, a filter or a button', async () => {
    state.url = new SvelteURL('http://localhost/user-settings?area=storage&section=trash');
    state.user = { id: 'me', name: 'Ada', isAdmin: true };
    render(SettingsHost, { sections: everySection.map((section) => ({ ...section, component: KeyedTool })) });
    const user = userEvent.setup();
    const search = await screen.findByRole('searchbox', { name: /search/i });
    await user.type(await screen.findByLabelText('Find a group'), 'lake');
    await user.selectOptions(screen.getByLabelText('Show'), 'All');
    await user.click(screen.getByRole('button', { name: 'Everyone' }));
    await user.click(screen.getByRole('button', { name: 'Refresh' }));
    await user.type(search, 'server');
    expect(screen.queryByLabelText('Group name')).toBeNull();
    await user.clear(search);

    await user.click(await screen.findByRole('switch', { name: 'Turned on' }));
    await user.type(search, 'server');
    expect(screen.getByLabelText('Group name')).toBeInTheDocument();
    await user.clear(search);

    // Another page starts clean, and so does this one on coming back.
    state.url.searchParams.set('section', 'computers');
    await waitFor(() => expect(document.querySelector('#setting-trash')).toBeNull());
    state.url.searchParams.set('section', 'trash');
    await screen.findByLabelText('Group name');
    await user.type(search, 'server');
    expect(screen.queryByLabelText('Group name')).toBeNull();
  });

  it('finds the keyboard shortcuts, which are no page of their own', async () => {
    await look.set({ design: LookDesign.V2, view: LookView.Everyday });
    state.url = new SvelteURL('http://localhost/user-settings');
    state.user = { id: 'me', name: 'Ada', isAdmin: false };
    render(SettingsHost, { sections: everySection });
    const user = userEvent.setup();
    const search = await screen.findByRole('searchbox', { name: /search/i });
    await user.type(search, 'keyboard');
    expect(await screen.findByRole('button', { name: /Keyboard Shortcuts/ })).toBeInTheDocument();
    await user.type(search, '{Enter}');
    expect(await screen.findByRole('dialog', { name: 'Keyboard shortcuts' })).toBeInTheDocument();
  });

  it('narrows its sidebar only in Advanced on a wide page, with the "Viewing" choice above the page', async () => {
    const wide = vi.spyOn(mediaQueryManager, 'isFullSidebar', 'get').mockReturnValue(true);
    sidebarCollapsed.set(true);
    try {
      await open('/user-settings?area=analytics', { view: LookView.Advanced });
      expect(document.querySelector('.cc-collapsed')).not.toBeNull();
      expect(screen.getByRole('button', { name: en.frameleaf_cc_expand })).toBeInTheDocument();
      const choice = await screen.findByRole('combobox');
      expect(nav().parentElement!.contains(choice)).toBe(false);
      expect(
        choice.compareDocumentPosition(document.querySelector('.cc-main')!) & Node.DOCUMENT_POSITION_FOLLOWING,
      ).toBeTruthy();
      cleanup();

      // A drawer keeps its names, and has nothing to fold it with.
      wide.mockReturnValue(false);
      await open('/user-settings?area=analytics', { view: LookView.Advanced });
      expect(document.querySelector('.cc-collapsed')).toBeNull();
      expect(screen.queryByRole('button', { name: en.frameleaf_cc_expand })).toBeNull();
      expect(screen.queryByRole('button', { name: en.frameleaf_cc_collapse })).toBeNull();
      expect(within(nav()).getByText('Background Work')).toBeInTheDocument();
      expect(nav().parentElement!.contains(await screen.findByRole('combobox'))).toBe(true);
    } finally {
      sidebarCollapsed.set(false);
      wide.mockRestore();
    }
  });

  it('says whether maintenance is on, on its row', async () => {
    const { getMaintenanceStatus } = await import('@frameleaf/sdk');
    vi.mocked(getMaintenanceStatus).mockResolvedValue({ active: true } as never);
    await open('/user-settings?area=server');
    expect(await screen.findByText(en.frameleaf_carehome_maint_on)).toBeInTheDocument();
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

  it("has a search row in a phone's sidebar only, which closes it and goes to the search field (FL-2499)", async () => {
    const row = () => screen.queryByRole('button', { name: en.frameleaf_settings_search_label });
    for (const view of [LookView.Everyday, LookView.Advanced]) {
      await open('/user-settings', { view });
      expect(row()).toBeNull();
      cleanup();
    }
    vi.mocked(matchMedia).mockImplementation(
      (query: string) =>
        ({
          matches: query.includes('max-width: 700px'),
          media: query,
          addEventListener: vi.fn(),
          removeEventListener: vi.fn(),
        }) as unknown as MediaQueryList,
    );
    await open('/user-settings');
    sidebarStore.isOpen = true;
    await userEvent.click(row()!);
    expect(document.querySelector('#settings-search')).toHaveFocus();
    expect(sidebarStore.isOpen).toBe(false);
  });

  it('closes the phone navigation drawer on Escape unless already handled (FL-2499)', async () => {
    vi.spyOn(mediaQueryManager, 'isFullSidebar', 'get').mockReturnValue(false);
    await open('/user-settings');
    const menuButton = document.createElement('button');
    menuButton.id = 'top-menu-button';
    document.body.append(menuButton);
    try {
      sidebarStore.isOpen = true;

      const handled = new KeyboardEvent('keydown', { key: 'Escape', cancelable: true });
      handled.preventDefault();
      globalThis.dispatchEvent(handled);
      expect(sidebarStore.isOpen).toBe(true);

      const drawerButton = document.querySelector<HTMLElement>('.cc-nav button, .cc-nav a');
      drawerButton?.focus();
      await userEvent.keyboard('{Escape}');
      expect(sidebarStore.isOpen).toBe(false);
      if (drawerButton) {
        expect(menuButton).toHaveFocus();
      }
    } finally {
      menuButton.remove();
    }
  });
});
