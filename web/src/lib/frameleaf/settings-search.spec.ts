import { addMessages, init, t, type Translations } from 'svelte-i18n';
import { get } from 'svelte/store';
import { beforeAll, describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import en from '../../../../i18n/en.json';
import { personalSections } from '../../routes/(user)/user-settings/personal-sections';
import { ADMIN_SETTINGS_AREAS } from './command-index';
import { SETTINGS_AREAS } from './settings-areas';
import { searchHintWords, searchSettings, type SearchablePage } from './settings-search';
import { SETTINGS_SEARCH_WORDS } from './settings-search-words';

describe('Settings search (FL-2110)', () => {
  beforeAll(async () => {
    addMessages('en', en);
    await init({ fallbackLocale: 'en', initialLocale: 'en' });
  });

  /** Every page with its own title and description, as Settings lists them. */
  const pages = (isAdmin: boolean, oauth = true): SearchablePage[] => {
    const $t = get(t);
    const server = [
      ...ADMIN_SETTINGS_AREAS,
      // Users is listed by SystemSettings.svelte alone
      {
        key: 'accounts',
        titleKey: 'frameleaf_cc_section_accounts' as const,
        descriptionKey: 'frameleaf_cc_section_accounts_description' as const,
      },
    ].map(({ key, titleKey, descriptionKey }) => ({ key, title: $t(titleKey), subtitle: $t(descriptionKey) }));
    const place = (key: string, list: 'sections' | 'personal') =>
      SETTINGS_AREAS.find((area) => area[list]?.includes(key))!.id;
    return [
      ...(isAdmin ? server.map(({ key, ...page }) => ({ ...page, area: place(key, 'sections'), section: key })) : []),
      ...personalSections($t, { oauth }).map(({ key, title, subtitle }) => ({
        area: place(key, 'personal'),
        section: key,
        title,
        subtitle,
      })),
    ];
  };
  const search = (query: string, isAdmin = true) => searchSettings(get(t), pages(isAdmin), query, isAdmin);

  it.each([
    ['dark mode', 'app-settings', 'Light or dark'],
    ['colour', 'account', undefined],
    ['color', 'account', undefined],
    ['quota', 'accounts', 'Space for new people'],
    ['storage limit', 'accounts', 'Space for new people'],
    ['timezone', 'server', 'Time zone'],
    ['time zone', 'server', 'Time zone'],
    ['date format', 'app-settings', 'Date format'],
    ['expire', 'shared-link-defaults', 'New links expire after'],
    ['2fa', 'two-step', undefined],
    ['license', 'cloud-license', undefined],
    ['licence', 'cloud-license', undefined],
    ['person', 'accounts', 'Add a person'],
    ['trash', 'trash', undefined],
    // FL-2292: the words Immich users and the app's own copy use
    ['mcp', 'authentication', 'AI agents'],
    ['transcode', 'video-transcoding', undefined],
    ['ffmpeg', 'video-transcoding', undefined],
    ['machine learning', 'smart-search', undefined],
    ['smart search', 'smart-search', undefined],
    ['storage template', 'storage-template', undefined],
    ['reverse geocoding', 'location', undefined],
  ])('finds the right page first for "%s"', (query, section, setting) => {
    const [first] = search(query);
    expect(first?.section).toBe(section);
    if (setting) {
      expect(first.setting).toBe(setting);
    }
  });

  // FL-2244: "No settings found" never suggests a word that finds nothing for this account
  // Words a person might type (FL-2492): each finds a page, whatever the page calls it.
  it.each([
    'pin code',
    'thumbnail quality',
    'trash days',
    'dark mode',
    'change password',
    'forgot password',
    'delete after',
    'two factor',
    'email',
    'storage full',
    'disk space',
    'slow video',
    'who can see',
    'profile picture',
    'delete account',
    'log out',
    'language',
    'hide photos',
    'hide people',
    'download zip',
    'restore',
    'duplicates',
    'compress',
    'child',
  ])('finds something for "%s"', (query) => {
    expect(search(query)).not.toEqual([]);
  });

  it.each([true, false])('suggests only words that find a page (administrator: %s)', (isAdmin) => {
    const listed = pages(isAdmin, false);
    const words = searchHintWords(get(t), listed, isAdmin);
    expect(words.length).toBeGreaterThanOrEqual(3);
    for (const word of words) {
      expect(searchSettings(get(t), listed, word, isAdmin).length, word).toBeGreaterThan(0);
    }
    if (isAdmin) {
      expect(words).toEqual(['face', 'backup', 'OAuth', 'transcoding', 'originals']);
    } else {
      // a member on a server without OAuth sign-in (the QA walk's Taylor) finds neither
      expect(words).not.toContain('OAuth');
      expect(words).not.toContain('transcoding');
    }
  });

  // English text is not loaded beside another language, so each keeps the English words among its own.
  it.each(['da', 'de', 'es', 'fr', 'it', 'nb_NO', 'nl', 'pl', 'pt', 'sv'])(
    'keeps every English search word in %s',
    (language) => {
      const listed = (words: string) => words.split(',').map((word) => word.trim().toLowerCase());
      const messages = JSON.parse(readFileSync(`../i18n/${language}.json`, 'utf8')) as Record<string, string>;
      const missing = Object.entries(en as Record<string, unknown>)
        .filter(([key]) => key.startsWith('frameleaf_cc_words_'))
        .flatMap(([key, words]) => {
          const own = new Set(listed(messages[key]));
          return listed(words as string)
            .filter((word) => !own.has(word))
            .map((word) => `${key}: ${word}`);
        });
      expect(missing).toEqual([]);
    },
  );

  it('finds Connected apps for a member who asks for MCP (FL-2292)', () => {
    expect(search('mcp', false)[0]?.section).toBe('connected-apps');
  });

  it('takes either apostrophe', () => {
    const [page] = searchSettings(
      get(t),
      [{ area: 'history', section: 'a', title: 'File d’attente', subtitle: '' }],
      "file d'attente",
      true,
    );
    expect(page?.section).toBe('a');
  });

  it('answers a member with the pages they have', () => {
    expect(search('quota', false)[0]?.section).toBe('user-usage-info');
    expect(search('license', false)[0]?.section).toBe('user-purchase-settings');
    expect(search('  ')).toEqual([]);
    expect(search('webhook')).toEqual([]);
  });

  it('keeps a member away from server settings on a page they share with administrators', () => {
    const found = (query: string, isAdmin: boolean) => search(query, isAdmin).map(({ section }) => section);
    expect(found('expire', true)).toContain('sharing');
    expect(found('expire', false)).not.toContain('sharing');
    expect(found('ask phones', true)).toContain('files');
    expect(found('ask phones', false)).not.toContain('files');
  });

  it('tells the two Frameleaf Cloud processing pages apart', () => {
    expect(search('estimate').map(({ area }) => area)).not.toContain('preferences');
    expect(search('estimate').map(({ section }) => section)).toContain('cloud-processing');
  });

  it('finds the pages that set the address in links by what it used to be called', () => {
    const found = search('public server url').map(({ section }) => section);
    expect(found).toEqual(expect.arrayContaining(['server', 'cloud-remote']));
  });

  it('never names a setting that only a dialog asks for', () => {
    expect(search(get(t)('frameleaf_cloud_backup_where')).every(({ setting }) => !setting)).toBe(true);
  });

  it('finds the settings on a Backup page by their labels', () => {
    expect(search(get(t)('frameleaf_backup_schedule_upload_hours_switch'))[0]?.section).toBe('backup');
  });

  it('puts a whole word before the same letters inside another one', () => {
    const page = (section: string, title: string): SearchablePage => ({
      area: 'history',
      section,
      title,
      subtitle: '',
    });
    const found = searchSettings(
      get(t),
      [page('a', 'Impersonal'), page('b', 'Personal'), page('c', 'One person')],
      'person',
      true,
    );
    expect(found.map((item) => item.section)).toEqual(['c', 'b', 'a']);
  });

  it('has words for every settings page: give a new one a line in settings-search-words.ts', () => {
    const sections = new Set(SETTINGS_AREAS.flatMap((area) => [...area.sections, ...(area.personal ?? [])]));
    const missing = SETTINGS_AREAS.flatMap((area) =>
      [...area.sections, ...(area.personal ?? [])].filter(
        (section) => !(SETTINGS_SEARCH_WORDS[`${area.id}/${section}`] ?? SETTINGS_SEARCH_WORDS[section])?.length,
      ),
    );
    expect(missing).toEqual([]);
    const areas = new Set(SETTINGS_AREAS.map(({ id }) => `${id}/`));
    expect(
      Object.keys(SETTINGS_SEARCH_WORDS).filter((key) => !areas.has(key) && !sections.has(key.split('/').at(-1)!)),
    ).toEqual([]);
    const messages = en as Record<string, unknown>;
    const keys = Object.values(SETTINGS_SEARCH_WORDS).flatMap((list) =>
      list.flatMap(({ name, words }) => [name, words]),
    );
    expect(keys.filter((key): key is Translations => !!key && typeof messages[key] !== 'string')).toEqual([]);
  });
});
