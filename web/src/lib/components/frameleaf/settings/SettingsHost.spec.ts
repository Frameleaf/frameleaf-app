import type { AdminConfigDto } from '@frameleaf/sdk';
import { render, screen, waitFor, within } from '@testing-library/svelte';
import userEvent from '@testing-library/user-event';
import { addMessages } from 'svelte-i18n';
import { SvelteURL } from 'svelte/reactivity';
import { PAGE_MAIN_KEY } from '$lib/components/layouts/user-shell.svelte';
import type { SettingsHostSection } from '$lib/frameleaf/settings-areas';
import { SystemConfigDraftStore } from '$lib/frameleaf/system-config-draft.svelte';
import en from '../../../../../../i18n/en.json';
import MockText from '../../../../test-data/components/MockText.svelte';
import SettingsLibraryGroup from '../../../../test-data/frameleaf/SettingsLibraryGroup.svelte';
import SettingsHost from './SettingsHost.svelte';
import { ownPreferencesPending } from './own-preferences-pending.svelte';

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
const serverSection = (key: string, title: string): SettingsHostSection => ({
  key,
  title,
  subtitle: `${title} help`,
  icon: ICON,
  admin: true,
  component: key === 'external-library' ? SettingsLibraryGroup : MockText,
});
const accountSection = (key: string, title: string): SettingsHostSection => ({
  key,
  title,
  subtitle: `${title} help`,
  icon: ICON,
});

const sections = [
  serverSection('storage-template', 'Storage template'),
  serverSection('trash', 'Trash settings'),
  serverSection('backup', 'Backup schedule'),
  serverSection('backups', 'Backups & restore'),
  serverSection('mode', 'Maintenance mode'),
  serverSection('cloud-backup', 'Cloud backup'),
  serverSection('integrity-checks', 'Integrity checks'),
  serverSection('external-library', 'External libraries'),
  serverSection('notifications', 'Email delivery'),
  serverSection('queues', 'Job manager'),
  serverSection('accounts', 'People with server access'),
  serverSection('cloud-account', 'Account & link'),
  serverSection('cloud-remote', 'Remote access'),
  accountSection('account', 'Your profile'),
  accountSection('takeout', 'Google Photos imports'),
  accountSection('email-preferences', 'Your email notifications'),
  accountSection('oauth', 'Sign-in provider'),
  accountSection('contents', 'Trash'),
  accountSection('sharing', 'Partners & recipient groups'),
];

const open = (href: string, isAdmin = true) => {
  state.url = new SvelteURL(`http://localhost${href}`);
  state.user = { id: 'me', name: 'Ada', isAdmin };
  state.goto.mockReset().mockResolvedValue(undefined);
};

const groupNames = () =>
  [...screen.getByRole('navigation', { name: 'Settings navigation' }).querySelectorAll(':scope .cc-nav-group > p')].map(
    (heading) => heading.textContent?.trim(),
  );
const areaNames = () =>
  [...screen.getByRole('navigation', { name: 'Settings navigation' }).querySelectorAll('button.area')].map((button) =>
    button.textContent?.trim(),
  );

/** An area's own button in the navigation (a breadcrumb may carry the same name). */
const areaButton = (name: string) =>
  [
    ...screen.getByRole('navigation', { name: 'Settings navigation' }).querySelectorAll<HTMLElement>('button.area'),
  ].find((button) => button.getAttribute('aria-label') === name)!;

/** The Backup page the area is showing, once its code has loaded (FL-1799). */
// The first fetch of a page in a run also compiles it, which can take longer than the default wait.
const backupPage = async () => (await screen.findByTestId('backup-area', {}, { timeout: 5000 })).textContent;

describe('the Command Center (FL-71)', () => {
  beforeAll(() => addMessages('dev', en));

  it('is one full-screen shell with Back to library, collapse and the grouped areas', () => {
    open('/user-settings?area=storage');
    render(SettingsHost, { sections });
    expect(screen.getByRole('link', { name: 'Back to library' })).toHaveAttribute('href', '/photos');
    expect(screen.getByRole('button', { name: 'Collapse settings navigation' })).toBeInTheDocument();
    expect(screen.getByText('Administrator')).toBeInTheDocument();
    const names = areaNames();
    // FL-1806: the Overview, then You, Library and Server; Tools and Trash are
    // not in it. FL-2069: Library care is, with Automations under it. FL-1886: Import is back in the list, after Storage & originals.
    expect(groupNames()).toEqual(['Settings', 'You', 'Library', 'Server']);
    expect(names.slice(0, 4)).toEqual(['Overview', 'Your preferences', 'Your sign-in & privacy', 'Change history']);
    expect(names[4]).toBe('Library analytics');
    expect(names).toContain('Backup');
    expect(names.indexOf('Notifications')).toBeGreaterThan(names.indexOf('Backup'));
    expect(names).toContain('Library care');
    expect(screen.getByRole('link', { name: 'Automations' })).toHaveAttribute('href', '/automations');
    for (const place of ['Tools', 'Trash']) {
      expect(names).not.toContain(place);
    }
    expect(names.indexOf('Import')).toBe(names.indexOf('Storage & originals') + 1);
    expect(screen.getByRole('button', { name: 'Storage & originals' })).toHaveAttribute('aria-current', 'page');
  });

  it('is the main landmark standalone, and inside the library layout leaves that to the layout (FL-2258)', () => {
    open('/user-settings?area=storage');
    const standalone = render(SettingsHost, { sections });
    expect(standalone.container.querySelectorAll('main.cc-main')).toHaveLength(1);
    standalone.unmount();

    const inLayout = render(SettingsHost, { props: { sections }, context: new Map([[PAGE_MAIN_KEY, true]]) });
    expect(inLayout.container.querySelector('main')).toBeNull();
    expect(inLayout.container.querySelector('.cc-main')).not.toBeNull();
  });

  it('gives every area a plain icon, as in the main rail (UI review 2026-10-30 P3)', () => {
    open('/user-settings?area=storage');
    render(SettingsHost, { sections });
    for (const button of screen
      .getByRole('navigation', { name: 'Settings navigation' })
      .querySelectorAll('button.area')) {
      const tile = button.querySelector<HTMLElement>(':scope .tile')!;
      expect(tile.querySelector('svg')).not.toBeNull();
      expect(tile.style.getPropertyValue('--tile')).toBe('');
    }
  });

  it('scrolls its own list to the page that is open (FL-2129)', () => {
    open('/user-settings?area=storage');
    // the list shows 100px of itself, and the open page's entry is drawn below that
    const rects = vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (this: Element) {
      return this.getAttribute('aria-current') === 'page' ? new DOMRect(0, 300, 200, 40) : new DOMRect(0, 0, 200, 100);
    });
    render(SettingsHost, { sections });
    expect(screen.getByRole('navigation', { name: 'Settings navigation' }).scrollTop).toBe(240);
    rects.mockRestore();
  });

  it('opens a section one at a time, with the way back to its area', async () => {
    open('/user-settings?area=cloud&section=cloud-account');
    const { container } = render(SettingsHost, { sections });
    await waitFor(() => expect(container.querySelector('#setting-cloud-account')).not.toBeNull());
    expect(container.querySelector('#setting-cloud-remote')).toBeNull();
    expect(container.querySelector('.cc-directory')).toBeNull();
  });

  it('opens a plain-words area on its own landing page instead of a directory (FL-368)', () => {
    open('/user-settings?area=notifications');
    const { container } = render(SettingsHost, { sections });
    expect(container.querySelector('.cc-directory')).toBeNull();
    expect(screen.getByRole('heading', { level: 1, name: 'Notifications' })).toBeInTheDocument();
    // The landing page lists the area's pages, so the navigation does not repeat them.
    expect(screen.queryByLabelText('Notifications pages')).toBeNull();
  });

  it('opens Library care, Search & intelligence, Editing & playback and Maintenance on landing pages (FL-366)', () => {
    for (const [area, title] of [
      ['care', 'Library care'],
      ['intelligence', 'Search & intelligence'],
      ['editing', 'Editing & playback'],
      ['maintenance', 'Maintenance'],
    ]) {
      open(`/user-settings?area=${area}`);
      const { container, unmount } = render(SettingsHost, {
        sections: [
          ...sections,
          serverSection('smart-search', 'Visual search'),
          serverSection('image', 'Image previews'),
        ],
      });
      expect(container.querySelector('.cc-directory')).toBeNull();
      expect(screen.getByRole('heading', { level: 1, name: title })).toBeInTheDocument();
      unmount();
    }
  });

  it('does not repeat a page name that matches its area in the overline', () => {
    open('/user-settings?area=trash');
    render(SettingsHost, { sections });
    const heading = screen.getByRole('heading', { level: 1, name: 'Trash' }).parentElement!;
    expect(within(heading).queryByRole('button', { name: 'Trash' })).toBeNull();
    expect(heading.querySelector('.cc-overline')).toHaveTextContent('Library');
  });

  it('gives administration tools the page width without a card around their own grouped containers', () => {
    open('/user-settings?area=processing&section=computers');
    const { container } = render(SettingsHost, {
      sections: [...sections, serverSection('computers', 'Computers')],
    });
    expect(container.querySelector('#setting-computers')).toHaveClass('cc-manager');
  });

  describe('Computers & background work (FL-364)', () => {
    const pages = () => [
      ...sections,
      serverSection('computers', 'Computers'),
      serverSection('hardware', 'Graphics card check'),
    ];

    it('names the area in plain words and opens it on Background work, with no landing page (approved design, 2026-11-04)', () => {
      open('/user-settings?area=processing');
      const { container } = render(SettingsHost, { sections: pages() });

      expect(areaNames()).toContain('Computers & background work');
      expect(areaNames()).not.toContain('Compute & jobs');
      expect(container.querySelector('#setting-queues')).toBeInTheDocument();
      expect(screen.queryByTestId('computers-landing')).not.toBeInTheDocument();
    });

    it('has no way back to a landing page from one of its pages', () => {
      open('/user-settings?area=processing&section=hardware');
      render(SettingsHost, { sections: pages() });

      const heading = screen.getByRole('heading', { level: 1, name: 'Graphics card check' }).parentElement!;
      expect(screen.queryByRole('link', { name: 'Computers & background work' })).toBeNull();
      // It is opened from Computers and goes back there; the overline names the area, not a crumb.
      expect(screen.getByRole('link', { name: 'Computers' })).toHaveAttribute(
        'href',
        '/user-settings?area=processing&section=computers',
      );
      expect(heading.querySelector('.cc-overline')).toHaveTextContent('Computers & background work');
      expect(within(heading).queryByRole('button')).toBeNull();
    });

    it('keeps Graphics card check out of the rail and marks Computers there while it is open (SH6)', () => {
      open('/user-settings?area=processing&section=hardware');
      render(SettingsHost, { sections: pages() });

      const rail = screen.getByRole('group', { name: /Computers & background work/ });
      expect(within(rail).queryByRole('button', { name: 'Graphics card check' })).toBeNull();
      expect(within(rail).getByRole('button', { name: 'Computers' })).toHaveAttribute('aria-current', 'page');
    });

    it.each(['workers', 'render-workers', 'routing'])('opens Computers for the old address of "%s"', (section) => {
      open(`/user-settings?area=processing&section=${section}`);
      const { container } = render(SettingsHost, { sections: pages() });

      expect(screen.getByRole('heading', { level: 1, name: 'Computers' })).toBeInTheDocument();
      expect(container.querySelector('#setting-computers')).toBeInTheDocument();
    });
  });

  describe('the way back goes to the page a page was opened from (ADMIN-P9)', () => {
    const care = () => [
      ...sections,
      serverSection('duplicates', 'Duplicates'),
      serverSection('integrity', 'File checks'),
    ];

    it("takes one check's list back to File checks on the page it was opened from", () => {
      open('/user-settings?area=maintenance&section=integrity&report=missing_file');
      render(SettingsHost, { sections: care() });

      expect(screen.getByRole('link', { name: 'File checks' })).toHaveAttribute(
        'href',
        '/user-settings?area=maintenance&section=integrity',
      );
      expect(screen.queryByRole('link', { name: 'Maintenance' })).toBeNull();
    });

    it('takes File checks itself back to its area', () => {
      open('/user-settings?area=maintenance&section=integrity');
      render(SettingsHost, { sections: care() });

      expect(screen.getByRole('link', { name: 'Maintenance' })).toHaveAttribute(
        'href',
        '/user-settings?area=maintenance',
      );
    });

    // FL-1338: Damaged and missing files is opened from Things to fix (prototype `care/files.jsx` back), which
    // only an administrator has; a member's way back is Library care.
    it('takes Damaged and missing files back to Things to fix for an administrator', () => {
      open('/user-settings?area=care&section=files');
      render(SettingsHost, {
        sections: [
          ...care(),
          accountSection('repair', 'Things to fix'),
          accountSection('files', 'Damaged and missing files'),
        ],
      });

      expect(screen.getByRole('link', { name: 'Things to fix' })).toHaveAttribute(
        'href',
        '/user-settings?area=care&section=repair',
      );
      expect(screen.queryByRole('link', { name: 'Library care' })).toBeNull();
    });

    it('takes Damaged and missing files back to Library care for a member', () => {
      open('/user-settings?area=care&section=files', false);
      render(SettingsHost, {
        sections: [
          ...sections.filter((section) => !section.admin),
          accountSection('files', 'Damaged and missing files'),
        ],
      });

      expect(screen.getByRole('link', { name: 'Library care' })).toHaveAttribute('href', '/user-settings?area=care');
      expect(screen.queryByRole('link', { name: 'Things to fix' })).toBeNull();
    });
  });

  it('opens Storage & originals and Import & export on landing pages, and Deleted items at its old addresses (FL-365)', () => {
    for (const area of ['storage', 'backup']) {
      open(`/user-settings?area=${area}`);
      const { container, unmount } = render(SettingsHost, { sections });
      expect(container.querySelector('.cc-directory')).toBeNull();
      unmount();
    }
    open('/user-settings?area=storage&section=user-settings');
    const { container } = render(SettingsHost, { sections });
    expect(container.querySelector('#setting-trash')).not.toBeNull();
    expect(container.querySelector('#setting-trash')).toHaveClass('cc-manager');
  });

  it('names the server as its administrator set it, and never shows its host and port (CC-4)', () => {
    open('/user-settings?area=storage');
    serverConfig.value.serverName = 'Home archive';
    const { unmount } = render(SettingsHost, { sections });
    expect(document.querySelector('.cc-context')).toHaveTextContent('Home archive');
    unmount();

    serverConfig.value.serverName = '  ';
    render(SettingsHost, { sections });
    expect(document.querySelector('.cc-context')).toHaveTextContent('This server');
    expect(document.querySelector('.cc-context')).not.toHaveTextContent('localhost');
  });

  it('keeps the Viewing scope when moving between areas', async () => {
    open('/user-settings?area=storage&scope=user%3Aada');
    render(SettingsHost, { sections });
    await userEvent.click(screen.getByRole('button', { name: 'Library analytics' }));
    expect(state.goto).toHaveBeenCalledWith('/user-settings?area=analytics&scope=user%3Aada', expect.any(Object));
  });

  it('notes that queues filter by account when a library is the Viewing scope (CommandCenter.jsx:772-779)', async () => {
    open('/user-settings?area=processing&section=queues&scope=library%3Al1');
    render(SettingsHost, { sections });

    expect(
      await screen.findByText('Jobs are filtered by account, so this view includes every library owned by Ada.'),
    ).toBeInTheDocument();
  });

  it('opens a section an older isOpen link names, and a bare key as the account section', async () => {
    open('/user-settings?area=notifications&section=notifications&isOpen=notifications');
    const { unmount } = render(SettingsHost, { sections });
    expect(screen.getByRole('heading', { level: 1, name: 'Email delivery' })).toBeInTheDocument();
    unmount();
    open('/user-settings?isOpen=notifications');
    render(SettingsHost, { sections });
    expect(screen.getByRole('heading', { level: 1, name: 'Your email notifications' })).toBeInTheDocument();
  });

  it('opens the sign-in provider section when the provider returns to the page', () => {
    open('/user-settings?code=abc&state=xyz');
    render(SettingsHost, { sections });
    expect(screen.getByRole('heading', { level: 1, name: 'Sign-in provider' })).toBeInTheDocument();
  });

  it('offers an account without administration only its own areas and sections', () => {
    open('/user-settings?area=storage', false);
    render(SettingsHost, { sections: sections.filter((section) => !section.admin) });
    expect(areaNames()).toEqual([
      'Your preferences',
      'Your sign-in & privacy',
      'Change history',
      'Import',
      'People & sharing',
      'Library care',
      'Notifications',
    ]);
    // A server area falls back to the first area the account may open, never to a place.
    expect(screen.getByRole('button', { name: 'Your preferences' })).toHaveAttribute('aria-current', 'page');
    expect(screen.queryByRole('button', { name: /Backup schedule/ })).toBeNull();
    expect(screen.queryByRole('combobox', { name: 'Account or library scope' })).toBeNull();
    expect(screen.getByText('Ada’s library')).toBeInTheDocument();
  });

  it('shows an account without administration its own preference history (FL-71 CC-10)', async () => {
    open('/user-settings?area=history', false);
    render(SettingsHost, { sections: sections.filter((section) => !section.admin) });

    // In the words on the page the change came from, with the page named (FL-368).
    expect(await screen.findByText('Tags turned on')).toBeInTheDocument();
    expect(screen.getByText(/· Ada · iOS · Mobile$/)).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Open this setting' })).toHaveAttribute(
      'href',
      '/user-settings?area=preferences&section=feature',
    );
    expect(screen.getByText('Every change you saved to your own settings: what changed and when.')).toBeInTheDocument();
  });

  it('searches areas, sections and utility tools, and clears an empty search', async () => {
    open('/user-settings?area=storage');
    render(SettingsHost, { sections });
    const search = screen.getByRole('searchbox', { name: 'Search all settings' });
    await userEvent.type(search, 'email');
    // The Notifications area also mentions email delivery in its description; this is the page itself.
    const result = (await screen.findAllByRole('button', { name: /Email delivery/ })).find(
      (button) => button.querySelector('strong')?.textContent === 'Email delivery',
    )!;
    await userEvent.click(result);
    expect(state.goto).toHaveBeenCalledWith(
      '/user-settings?area=notifications&section=notifications',
      expect.any(Object),
    );
    await userEvent.type(search, 'zzzz');
    expect(await screen.findByText('No settings found')).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Clear search' }));
    expect(search).toHaveValue('');
  });

  it.each([true, false])(
    'suggests only words that find a page for this account when nothing matches (FL-2244, admin: %s)',
    async (isAdmin) => {
      open('/user-settings?area=preferences', isAdmin);
      render(SettingsHost, { sections });
      const search = screen.getByRole('searchbox', { name: 'Search all settings' });
      await userEvent.type(search, 'xyzzyq');
      expect(await screen.findByText('No settings found')).toBeInTheDocument();
      const hint = screen.getByText(/^Try /).textContent ?? '';
      const words = [...hint.matchAll(/“([^”]+)”/g)].map((match) => match[1]);
      expect(words.length).toBeGreaterThan(0);
      for (const word of words) {
        await userEvent.clear(search);
        await userEvent.type(search, word);
        await waitFor(() => expect(screen.queryByText('No settings found'), word).toBeNull());
      }
    },
  );

  it('keeps the search results up until the result page has opened, not the page it started from', async () => {
    open('/user-settings?area=overview');
    let arrive = () => {};
    state.goto.mockReturnValue(new Promise<void>((resolve) => (arrive = resolve)));
    render(SettingsHost, { sections });
    const search = screen.getByRole('searchbox', { name: 'Search all settings' });
    await userEvent.type(search, 'remote access');
    await userEvent.click(await screen.findByRole('button', { name: /Remote access/ }));
    // While the navigation runs, the results stay; the starting page does not flash back.
    expect(search).toHaveValue('remote access');
    expect(screen.getByRole('button', { name: /Remote access/ })).toBeInTheDocument();
    arrive();
    await waitFor(() => expect(search).toHaveValue(''));
  });

  it('tags Change history as the whole server for an administrator', () => {
    open('/user-settings?area=history');
    render(SettingsHost, { sections });
    expect(screen.getByText('Applies to the whole server')).toHaveClass('cc-scope-fixed');
    expect(screen.queryByText('Applies to your account')).toBeNull();
  });

  it('finds a section by a setting it holds: the Public server URL lands in Remote access (FL-168)', async () => {
    open('/user-settings?area=storage');
    render(SettingsHost, { sections });
    await userEvent.type(screen.getByRole('searchbox', { name: 'Search all settings' }), 'public server url');
    const result = await screen.findByRole('button', { name: /Remote access/ });
    // the result says which setting matched
    expect(result).toHaveTextContent('The address in links you share');
    await userEvent.click(result);
    expect(state.goto).toHaveBeenCalledWith('/user-settings?area=cloud&section=cloud-remote', expect.any(Object));
  });

  const pageBody = () => waitFor(() => document.querySelector('.cc-page') ?? Promise.reject(new Error('no page yet')));

  it('opens a result at the setting that matched, inside a closed Advanced too (FL-2110)', async () => {
    open('/user-settings?area=storage');
    render(SettingsHost, { sections });
    await userEvent.type(screen.getByRole('searchbox', { name: 'Search all settings' }), 'public server url');
    await userEvent.click(await screen.findByRole('button', { name: /Remote access/ }));
    // the page draws its settings a moment later
    const row = document.createElement('details');
    row.innerHTML = '<summary>Advanced</summary><strong>The address in links you share</strong>';
    (await pageBody()).append(row);
    await waitFor(() => expect(row.querySelector('strong')).toHaveFocus());
    expect(row.open).toBe(true);
  });

  it('opens a result at a control that only its accessible name says (FL-2110)', async () => {
    open('/user-settings?area=storage');
    render(SettingsHost, { sections });
    await userEvent.type(screen.getByRole('searchbox', { name: 'Search all settings' }), 'public server url');
    await userEvent.click(await screen.findByRole('button', { name: /Remote access/ }));
    const row = document.createElement('select');
    row.setAttribute('aria-label', 'The address in links you share');
    (await pageBody()).append(row);
    await waitFor(() => expect(row).toHaveFocus());
    // it was in the Tab order already, and stays there
    expect(row.hasAttribute('tabindex')).toBe(false);
  });

  it('opens a result at the row of a control that is turned off (FL-2110)', async () => {
    open('/user-settings?area=storage');
    render(SettingsHost, { sections });
    await userEvent.type(screen.getByRole('searchbox', { name: 'Search all settings' }), 'public server url');
    await userEvent.click(await screen.findByRole('button', { name: /Remote access/ }));
    const row = document.createElement('div');
    row.innerHTML = '<select disabled aria-label="The address in links you share"></select>';
    (await pageBody()).append(row);
    await waitFor(() => expect(row).toHaveFocus());
  });

  describe('while the page is still loading (FL-2110)', () => {
    beforeEach(() => void vi.useFakeTimers({ shouldAdvanceTime: true }));
    afterEach(() => void vi.useRealTimers());

    const choose = async () => {
      await userEvent.type(screen.getByRole('searchbox', { name: 'Search all settings' }), 'public server url');
      await userEvent.click(await screen.findByRole('button', { name: /Remote access/ }));
      return pageBody();
    };

    it('waits for a page that takes long to arrive', async () => {
      open('/user-settings?area=storage');
      render(SettingsHost, { sections });
      const body = await choose();
      const loading = document.createElement('div');
      loading.setAttribute('role', 'status');
      loading.setAttribute('aria-busy', 'true');
      body.append(loading);
      await vi.advanceTimersByTimeAsync(10_000);
      const row = document.createElement('strong');
      row.textContent = 'The address in links you share';
      loading.replaceWith(row);
      await vi.advanceTimersByTimeAsync(200);
      expect(row).toHaveFocus();
    });

    it.each([
      ['still opens the setting after the page’s own heading took the focus', 'h1', true],
      ['leaves the focus in a field someone has gone on to', 'input', false],
    ])('%s', async (_, tag, opened) => {
      open('/user-settings?area=storage');
      render(SettingsHost, { sections });
      const body = await choose();
      const late = document.createElement(tag);
      late.tabIndex = -1;
      body.append(late);
      late.focus();
      await vi.advanceTimersByTimeAsync(200);
      const row = document.createElement('strong');
      row.textContent = 'The address in links you share';
      body.append(row);
      await vi.advanceTimersByTimeAsync(200);
      expect(opened ? row : late).toHaveFocus();
    });
  });

  it('names the page every account has in the review of a change to the server (FL-2124)', async () => {
    const config = () => ({ sharedLinks: { defaultExpiryDays: null } }) as unknown as AdminConfigDto;
    const store = new SystemConfigDraftStore(
      { config: config(), revision: 'r1' },
      { defaults: config(), load: vi.fn(), save: vi.fn() },
    );
    store.draft.sharedLinks!.defaultExpiryDays = 30;
    state.draft = store;
    HTMLDialogElement.prototype.showModal ??= function (this: HTMLDialogElement) {
      this.open = true;
    };
    try {
      open('/user-settings?area=storage');
      render(SettingsHost, { sections });
      store.requestReview();
      await waitFor(() =>
        expect(document.querySelector('dialog[open]')).toHaveTextContent(/· Partners & recipient groups/),
      );
    } finally {
      state.draft = undefined;
    }
  });

  it('opens the Libraries manager alone, and Folder checks as a page of its own with ‹ Libraries', () => {
    open('/user-settings?area=libraries');
    const landing = render(SettingsHost, { sections });
    // The manager (the area panel) carries its own heading; Folder checks is not drawn under it.
    expect(screen.queryByRole('heading', { level: 1 })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Watch library' })).toBeNull();
    landing.unmount();

    open('/user-settings?area=libraries&isOpen=library-watch');
    render(SettingsHost, { sections });
    expect(screen.getByRole('button', { name: 'Watch library' })).toHaveAttribute('aria-expanded', 'true');
    expect(screen.getByRole('heading', { level: 1, name: 'External libraries' })).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Libraries' })).toHaveAttribute('href', '/user-settings?area=libraries');
  });

  describe('the Viewing scope (design review finding 65)', () => {
    it('offers the picker only where the page reads it', async () => {
      open('/user-settings?area=analytics');
      const { unmount } = render(SettingsHost, { sections });
      expect(await screen.findByRole('combobox', { name: 'Account or library scope' })).toBeInTheDocument();
      unmount();

      open('/user-settings?area=processing&section=queues');
      const jobs = render(SettingsHost, { sections });
      expect(await screen.findByRole('combobox', { name: 'Account or library scope' })).toBeInTheDocument();
      jobs.unmount();

      open('/user-settings?area=storage');
      render(SettingsHost, { sections });
      expect(await screen.findByText('Applies to the whole server')).toBeInTheDocument();
      expect(screen.queryByRole('combobox', { name: 'Account or library scope' })).toBeNull();
    });

    it('says a page of the account’s own applies to the account', async () => {
      open('/user-settings?area=preferences&section=account');
      render(SettingsHost, { sections });
      expect(await screen.findByText('Applies to your account')).toBeInTheDocument();
    });

    it('does not claim a queue filter on pages that do not apply one', async () => {
      open('/user-settings?area=utilities&scope=library%3Al1');
      render(SettingsHost, { sections });
      await screen.findByText('Applies to your account');
      expect(screen.queryByText(/Jobs are filtered by account/)).toBeNull();
    });
  });

  it("marks the page on screen while one of the account's own preference forms has changes (finding 70)", async () => {
    open('/user-settings?area=backups');
    const { container } = render(SettingsHost, { sections });
    // Let the page's code arrive before the test ends: a fetch still in flight would hand the next
    // test the real page instead of the stand-in.
    await backupPage();
    expect(container.querySelector('.pending')).toBeNull();

    const release = ownPreferencesPending.hold();
    try {
      await waitFor(() => expect(container.querySelector(':scope .area.selected .pending')).not.toBeNull());
      expect(container.querySelectorAll('.pending')).toHaveLength(1);
    } finally {
      release();
    }
    await waitFor(() => expect(container.querySelector('.pending')).toBeNull());
  });

  describe('one Backup area (FL-362, after design review finding 66)', () => {
    const backupHeading = () => screen.getByRole('heading', { level: 1, name: 'Backup' });

    it('opens on the Overview, under the one Backup heading and with no pages in the navigation', async () => {
      open('/user-settings?area=backups');
      render(SettingsHost, { sections });
      expect(backupHeading()).toBeInTheDocument();
      expect(await backupPage()).toBe('overview');
      const navigation = within(screen.getByRole('navigation', { name: 'Settings navigation' }));
      expect(navigation.queryByLabelText('Backup pages')).toBeNull();
    });

    it.each([
      ['schedule', 'schedule'],
      ['restore', 'restore'],
      ['cloud', 'cloud'],
      ['buddy', 'buddy'],
      ['local', 'local'],
      ['nonsense', 'overview'],
    ])('opens the %s page from its address', async (section, shown) => {
      open(`/user-settings?area=backups&section=${section}`);
      render(SettingsHost, { sections });
      expect(await backupPage()).toBe(shown);
    });

    it.each([
      ['/user-settings?area=backup&section=backup', 'schedule', 'Storage & originals'],
      ['/user-settings?area=maintenance&section=backups', 'local', 'Maintenance'],
      ['/user-settings?area=cloud&section=cloud-backup', 'cloud', 'Frameleaf Cloud'],
    ])('shows %s under Backup, at the address it always had', async (address, shown, formerArea) => {
      open(address);
      render(SettingsHost, { sections });
      expect(areaButton('Backup')).toHaveAttribute('aria-current', 'page');
      expect(screen.getByRole('button', { name: formerArea })).not.toHaveAttribute('aria-current');
      // One screen, one heading: the older page's own title is not a breadcrumb any more.
      expect(backupHeading()).toBeInTheDocument();
      expect(await backupPage()).toBe(shown);
    });

    it.each([
      ['status', 'overview'],
      ['cloud', 'cloud'],
      ['controls', 'buddy'],
      ['restore', 'restore'],
      ['compare', 'overview'],
    ])('opens the page that replaced the "%s" view', async (view, shown) => {
      open(`/user-settings?area=backups&backupView=${view}`);
      render(SettingsHost, { sections });
      expect(await backupPage()).toBe(shown);
    });

    it('no longer lists a backup page under Import & protection, Maintenance or Frameleaf Cloud', () => {
      for (const area of ['backup', 'maintenance', 'cloud']) {
        open(`/user-settings?area=${area}`);
        const { container, unmount } = render(SettingsHost, { sections });
        // Maintenance opens on its own landing page (FL-366), which links to the one Backup page.
        const page = within(container.querySelector<HTMLElement>('.cc-directory') ?? container);
        expect(page.queryByRole('button', { name: /Backup schedule|Backups & restore|Cloud backup/ })).toBeNull();
        unmount();
      }
    });

    it('finds the schedule from search under Backup', async () => {
      open('/user-settings?area=storage');
      render(SettingsHost, { sections });
      await userEvent.type(screen.getByRole('searchbox', { name: 'Search all settings' }), 'schedule');
      const result = await screen.findByRole('button', { name: /Backup schedule/ });
      expect(result.querySelector('small')).toHaveTextContent('Backup');
      await userEvent.click(result);
      expect(state.goto).toHaveBeenCalledWith('/user-settings?area=backup&section=backup', expect.any(Object));
    });
  });

  it('opens Import inside Settings, with its tools kept under Utilities (FL-1886)', () => {
    for (const address of ['/user-settings?area=backup', '/user-settings?area=utilities&section=icloud']) {
      open(address);
      const { unmount } = render(SettingsHost, { sections });
      expect(screen.getByRole('navigation', { name: 'Settings navigation' })).toBeInTheDocument();
      expect(screen.getByRole('button', { name: 'Import' })).toHaveAttribute('aria-current', 'page');
      expect(screen.getByRole('button', { name: 'Import' })).toHaveClass('selected');
      unmount();
    }
  });

  it('opens Trash as a place, without the Settings list (FL-1806)', () => {
    open('/user-settings?area=trash');
    const { container } = render(SettingsHost, { sections });
    expect(screen.queryByRole('navigation', { name: 'Settings navigation' })).toBeNull();
    expect(container.querySelector('.cc-context')).toHaveTextContent('Trash');
  });

  it('opens Library care and its tools in Settings, with Library care current (FL-2069)', () => {
    for (const address of [
      '/user-settings?area=care',
      '/user-settings?area=utilities&section=duplicates&from=care',
      '/user-settings?area=utilities&section=duplicates',
    ]) {
      open(address);
      const { unmount } = render(SettingsHost, { sections });
      const list = screen.getByRole('navigation', { name: 'Settings navigation' });
      expect(within(list).getByRole('button', { name: 'Library care' })).toHaveAttribute('aria-current', 'page');
      unmount();
    }
  });

  it('walks search results with the arrow keys and opens the first with Enter', async () => {
    open('/user-settings?area=storage');
    render(SettingsHost, { sections });
    const search = screen.getByRole('searchbox', { name: 'Search all settings' });
    await userEvent.type(search, 'email');
    const [first] = await screen.findAllByRole('button', { name: /Email delivery/ });
    await userEvent.keyboard('{ArrowDown}');
    expect(first.parentElement!.querySelector('button')).toHaveFocus();
    await userEvent.keyboard('{ArrowUp}');
    expect(search).toHaveFocus();
    await userEvent.keyboard('{Enter}');
    expect(state.goto).toHaveBeenCalled();
  });

  it('does not badge Change history with a count of every saved change', () => {
    open('/user-settings?area=storage');
    render(SettingsHost, { sections });
    expect(screen.getByRole('button', { name: 'Change history' }).querySelector('.count')).toBeNull();
  });

  it('opens on the Overview for an administrator, as the rail Settings does in the template', () => {
    open('/user-settings');
    render(SettingsHost, { sections });
    expect(screen.getByRole('button', { name: 'Overview' })).toHaveAttribute('aria-current', 'page');
    expect(screen.getByRole('heading', { level: 1, name: 'Overview' })).toBeInTheDocument();
    expect(areaNames()[0]).toBe('Overview');
  });

  it('opens Users and Trash on their one section, leaving the headings to the managers that carry them', () => {
    open('/user-settings?area=users');
    const { unmount } = render(SettingsHost, { sections });
    expect(screen.queryByRole('heading', { level: 1 })).toBeNull();
    // FL-1870: a sub-menu with one entry only repeats the area above it, so the rail draws none.
    expect(screen.queryByLabelText('Users pages')).toBeNull();
    unmount();
    open('/user-settings?area=trash');
    const { container } = render(SettingsHost, { sections });
    expect(container.querySelector('#setting-contents')).not.toBeNull();
    // As in the template, Trash lists no pages under it in the navigation.
    expect(screen.queryByLabelText('Trash pages')).toBeNull();
  });

  it('gives an account without administration its own sharing and Trash but none of the server pages', () => {
    open('/user-settings?area=users', false);
    render(SettingsHost, { sections: sections.filter((section) => !section.admin) });
    const names = areaNames();
    expect(names).toContain('People & sharing');
    expect(names).not.toContain('Trash');
    expect(names).not.toContain('Users');
    expect(names).not.toContain('Overview');
    expect(names).not.toContain('Computers & background work');
  });
});
