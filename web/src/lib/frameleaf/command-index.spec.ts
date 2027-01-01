import { AccountKind, AlbumKind, AlbumUserRole } from '@frameleaf/sdk';
import type { MessageFormatter } from 'svelte-i18n';
import { describe, expect, it } from 'vitest';
import {
  ADMIN_SETTINGS_AREAS,
  buildCatalogueCommands,
  buildPageCommands,
  buildSettingsCommands,
  emptyCommandCatalogue,
  USER_SETTINGS_AREAS,
  type CommandIndexContext,
} from '$lib/frameleaf/command-index';
import { buildCommandIndex } from '$lib/frameleaf/command-palette';
import { defaultRailCapabilities } from '$lib/frameleaf/navigation';
import { SETTINGS_SEARCH_WORDS } from '$lib/frameleaf/settings-search-words';
import { authManager } from '$lib/managers/auth-manager.svelte';
import { Route } from '$lib/route';
import { preferencesFactory } from '@test-data/factories/preferences-factory';
import { userAdminFactory } from '@test-data/factories/user-factory';

const $t = ((key: string) => key) as unknown as MessageFormatter;

const context = (overrides: Partial<CommandIndexContext> = {}): CommandIndexContext => ({
  capabilities: defaultRailCapabilities(),
  isAdmin: false,
  ...overrides,
});

const everything = (): CommandIndexContext =>
  context({
    map: true,
    capabilities: {
      recentlyAdded: true,
      search: true,
      map: true,
      trash: true,
      people: true,
      pets: true,
      memories: true,
      tags: true,
      folders: true,
      sharedLinks: true,
      prints: true,
    },
  });

describe('buildPageCommands', () => {
  it('offers only destinations that resolve to an in-app path', () => {
    const pages = buildPageCommands($t, everything());
    expect(pages.length).toBeGreaterThan(0);
    for (const page of pages) {
      expect(page.href?.startsWith('/')).toBe(true);
      expect(page.title).toBeTruthy();
    }
  });

  it('lists Computers and Work once in 2.0, found by its old names too (FL-2543)', () => {
    const ids = (look2: boolean) => buildPageCommands($t, { ...everything(), isAdmin: true, look2 });
    expect(ids(false).map(({ id }) => id)).toEqual(expect.arrayContaining(['admin:queues', 'admin:workers']));
    const work = ids(true).filter(({ id }) => ['admin:queues', 'admin:workers', 'admin:work'].includes(id));
    expect(work).toHaveLength(1);
    expect(work[0]).toMatchObject({ title: 'frameleaf_server2_title', href: Route.queues() });
    expect(work[0].keywords).toContain('frameleaf_computers_page_queues');
  });

  it('hides destinations the account has switched off, exactly as the rail does', () => {
    const withAll = buildPageCommands($t, everything()).map((page) => page.id);
    const withNone = buildPageCommands($t, context()).map((page) => page.id);
    expect(withAll).toContain('rail:people');
    expect(withNone).not.toContain('rail:people');
    // Destinations that are not behind a preference stay in both.
    expect(withNone).toContain('rail:favorites');
    expect(withNone).toContain('primary:library');
  });

  it('offers the top bar destinations: Library home, Studio projects and Activity', () => {
    const pages = buildPageCommands($t, context());
    const hrefOf = (id: string) => pages.find((page) => page.id === id)?.href;

    expect(pages.slice(0, 4).map((page) => page.id)).toEqual([
      'primary:library',
      'primary:pro',
      'primary:clients',
      'primary:studio',
    ]);
    expect(hrefOf('primary:library')).toBe('/photos');
    expect(hrefOf('primary:studio')).toBe('/studio/projects');
    expect(hrefOf('primary:activity')).toBe('/activity');
  });

  it('still opens Pets, the Map and RAW support, which left the rail (FL-1806), and Automations once', () => {
    const hrefs = buildPageCommands($t, everything()).map((page) => page.href);

    expect(hrefs).toEqual(expect.arrayContaining(['/pets', '/map', '/raw-support']));
    expect(hrefs.filter((href) => href === Route.automations())).toHaveLength(1);
  });

  it('offers Library once and no Studio rail entry', () => {
    const pages = buildPageCommands($t, everything());
    const ids = pages.map((page) => page.id);

    expect(pages.filter((page) => page.href === '/photos')).toHaveLength(1);
    expect(ids).not.toContain('rail:library');
    expect(ids).not.toContain('rail:studio');
    expect(pages.filter((page) => page.href === '/studio/projects')).toHaveLength(1);
  });

  it('adds the admin pages only for an administrator', () => {
    const asUser = buildPageCommands($t, context()).map((page) => page.id);
    const asAdmin = buildPageCommands($t, context({ isAdmin: true })).map((page) => page.id);
    expect(asUser.some((id) => id.startsWith('admin:'))).toBe(false);
    expect(asAdmin).toContain('admin:users');
    expect(asAdmin).toContain('admin:maintenance');
  });
});

describe('settings areas', () => {
  it('declares unique keys', () => {
    for (const areas of [USER_SETTINGS_AREAS, ADMIN_SETTINGS_AREAS]) {
      expect(new Set(areas.map((area) => area.key)).size).toBe(areas.length);
    }
  });

  it('deep-links each account section by its key and each server section by its Command Center area', () => {
    const commands = buildSettingsCommands($t, context({ isAdmin: true }));
    const appSettings = commands.find((command) => command.id === 'user:app-settings');
    const adminTheme = commands.find((command) => command.id === 'admin:theme');
    expect(appSettings?.href).toBe('/user-settings?isOpen=app-settings');
    expect(adminTheme?.href).toBe('/user-settings?area=server&section=theme');
  });

  // Frameleaf account is a page to link one; a link from before is ended on How you sign in, which stays.
  it('finds no page the server refuses a child account, but the one that ends an earlier link (FL-2513)', () => {
    authManager.setUser(userAdminFactory.build({ accountKind: AccountKind.Child }));
    authManager.setPreferences(preferencesFactory.build());
    try {
      const ids = buildSettingsCommands($t, context()).map(({ id }) => id);
      for (const key of ['shared-link-defaults', 'legacy-contact', 'frameleaf-account']) {
        expect(USER_SETTINGS_AREAS.some((area) => area.key === key)).toBe(true);
        expect(ids).not.toContain(`user:${key}`);
      }
      expect(ids).toEqual(expect.arrayContaining(['user:app-settings', 'user:password']));
    } finally {
      authManager.reset();
    }
  });

  it('withholds the system settings areas from a non-administrator', () => {
    const commands = buildSettingsCommands($t, context());
    expect(commands).toHaveLength(USER_SETTINGS_AREAS.length);
    expect(commands.some((command) => command.id.startsWith('admin:'))).toBe(false);
  });

  it('registers every Frameleaf Cloud section and opens each from its deep link (FL-168)', () => {
    const commands = buildSettingsCommands($t, context({ isAdmin: true }));
    const hrefOf = (id: string) => commands.find((command) => command.id === id)?.href;
    for (const key of ['cloud-account', 'cloud-plan', 'cloud-remote', 'cloud-processing', 'cloud-backup']) {
      expect(hrefOf(`admin:${key}`), key).toBe(`/user-settings?area=cloud&section=${key}`);
    }
    // Plan and Licence are separate pages
    expect(hrefOf('user:frameleaf-account')).toBe('/user-settings?isOpen=frameleaf-account');
    for (const area of ADMIN_SETTINGS_AREAS) {
      expect(area.icon, area.key).toBeTruthy();
    }
  });

  it('finds Nothing lost by its search words for a member too (FL-940)', () => {
    const page = buildPageCommands($t, context()).find((command) => command.id === 'care-nothing-lost');
    expect(page?.keywords).toContain('frameleaf_ledger_search_keywords');
  });

  it('finds Deleted items by the Trash retention it holds', () => {
    const page = buildSettingsCommands($t, context({ isAdmin: true }), SETTINGS_SEARCH_WORDS).find(
      ({ id }) => id === 'admin:trash',
    );
    expect(page?.keywords).toEqual(
      expect.arrayContaining(['frameleaf_cc_words_trash', 'frameleaf_deleted_keep_photos']),
    );
  });

  it('finds a personal page by its other words, and tells a member of no server setting (FL-2110)', () => {
    const keywords = (key: string, isAdmin: boolean) =>
      buildSettingsCommands($t, context({ isAdmin }), SETTINGS_SEARCH_WORDS).find(({ id }) => id === `user:${key}`)
        ?.keywords;
    expect(keywords('two-step', false)).toContain('frameleaf_cc_words_two_step');
    expect(keywords('sharing', true)).toContain('frameleaf_link_expiry_everyone_label');
    expect(keywords('sharing', false)).not.toContain('frameleaf_link_expiry_everyone_label');
  });

  it('lands the Public server URL on Server & updates, which every server has (OPS-14)', () => {
    const commands = buildSettingsCommands($t, context({ isAdmin: true }), SETTINGS_SEARCH_WORDS);
    const publicUrl = commands.find((command) => command.id === 'admin:public-server-url');
    expect(publicUrl?.title).toBe('frameleaf_remote_public_url_title');
    expect(publicUrl?.href).toBe(commands.find((command) => command.id === 'admin:server')?.href);
    // Remote access keeps its copy, so both are found by it
    for (const id of ['admin:server', 'admin:cloud-remote']) {
      expect(commands.find((command) => command.id === id)?.keywords).toContain('frameleaf_remote_public_url_title');
    }
    const index = buildCommandIndex({ settings: commands });
    expect(index.find((item) => item.id === 'settings:admin:public-server-url')).toBeDefined();
  });

  it('always offers "Frameleaf account", as the prototype does (FL-158)', () => {
    expect(buildSettingsCommands($t, context()).map((command) => command.id)).toContain('user:frameleaf-account');
  });
});

describe('buildCatalogueCommands', () => {
  it('produces nothing before the catalogue has loaded', () => {
    const commands = buildCatalogueCommands($t, emptyCommandCatalogue());
    expect(commands.people).toEqual([]);
    expect(commands.collections).toEqual([]);
    expect(commands.places).toEqual([]);
  });

  it('points people and albums at their own pages and a place at its search results', () => {
    const commands = buildCatalogueCommands($t, {
      people: [{ id: 'p1', name: 'Ada' }] as never,
      albums: [
        {
          id: 'a1',
          albumName: 'Iceland',
          parentId: null,
          sortOrder: null,
          role: AlbumUserRole.Owner,
          isLocked: false,
          isSmart: false,
          smartRuleId: null,
          icon: null,
          color: null,
          kind: AlbumKind.Album,
          assetCount: 12,
          bookmarkCount: 0,
          updatedAt: '2026-01-01T00:00:00.000Z',
          shared: false,
        },
      ],
      places: [{ field: 'city', value: 'Banff' }],
    });
    expect(commands.people[0].href).toBe('/people/p1');
    expect(commands.collections[0].href).toBe('/albums/a1');
    expect(commands.places[0].href).toContain('/search?query=');
    expect(decodeURIComponent(commands.places[0].href as string)).toContain('"city":"Banff"');
  });

  it('opens a shared space on its own page', () => {
    const commands = buildCatalogueCommands($t, {
      ...emptyCommandCatalogue(),
      albums: [
        {
          id: 's1',
          albumName: 'Family',
          parentId: null,
          sortOrder: null,
          role: AlbumUserRole.Owner,
          isLocked: false,
          isSmart: false,
          smartRuleId: null,
          icon: null,
          color: null,
          kind: AlbumKind.Space,
          assetCount: 3,
          bookmarkCount: 0,
          updatedAt: '2026-01-01T00:00:00.000Z',
          shared: true,
        },
      ],
    });
    expect(commands.collections[0].href).toBe('/albums/s1');
  });

  it('names an unnamed person rather than offering a blank row', () => {
    const commands = buildCatalogueCommands($t, {
      ...emptyCommandCatalogue(),
      people: [{ id: 'p2', name: '' }] as never,
    });
    expect(commands.people[0].title).toBe('no_name');
  });

  it('combines with the static groups into one index', () => {
    const index = buildCommandIndex({
      pages: buildPageCommands($t, everything()),
      settings: buildSettingsCommands($t, context({ isAdmin: true })),
      ...buildCatalogueCommands($t, {
        people: [{ id: 'p1', name: 'Ada' }] as never,
        albums: [],
        places: [],
      }),
    });
    expect(index.some((item) => item.group === 'pages')).toBe(true);
    expect(index.some((item) => item.group === 'settings')).toBe(true);
    expect(index.some((item) => item.id === 'people:p1')).toBe(true);
  });
});
