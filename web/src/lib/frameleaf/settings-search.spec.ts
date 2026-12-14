import { addMessages, init, locale, t, type Translations } from 'svelte-i18n';
import { get } from 'svelte/store';
import { beforeAll, describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import en from '../../../../i18n/en.json';
import { personalSections } from '../../routes/(user)/user-settings/personal-sections';
import { ADMIN_SETTINGS_AREAS } from './command-index';
import { SETTINGS_AREAS } from './settings-areas';
import { searchSettings, type SearchablePage } from './settings-search';
import { SETTINGS_SEARCH_WORDS } from './settings-search-words';

describe('Settings search (FL-2110)', () => {
  beforeAll(async () => {
    addMessages('en', en);
    await init({ fallbackLocale: 'en', initialLocale: 'en' });
  });

  /** Every page with its own title and description, as Settings lists them. */
  const pages = (isAdmin: boolean): SearchablePage[] => {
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
      ...personalSections($t, { oauth: true }).map(({ key, title, subtitle }) => ({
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
  ])('finds the right page first for "%s"', (query, section, setting) => {
    const [first] = search(query);
    expect(first?.section).toBe(section);
    if (setting) {
      expect(first.setting).toBe(setting);
    }
  });

  it.each(['da', 'de', 'es', 'fr', 'it', 'nb_NO', 'nl', 'pl', 'pt', 'sv'])(
    'finds the same pages by the English words in %s',
    async (language) => {
      const code = language.replace('_', '-');
      addMessages(code, JSON.parse(readFileSync(`../i18n/${language}.json`, 'utf8')));
      await locale.set(code);
      try {
        const found = Object.fromEntries(
          ['dark mode', 'colour', 'color', 'quota', 'timezone', 'date format', 'expire', '2fa'].map((query) => [
            query,
            search(query)[0]?.section,
          ]),
        );
        expect(found).toEqual({
          'dark mode': 'app-settings',
          colour: 'account',
          color: 'account',
          quota: 'accounts',
          timezone: 'server',
          'date format': 'app-settings',
          expire: 'shared-link-defaults',
          '2fa': 'two-step',
        });
        for (const [query, section] of [
          ['license', 'cloud-license'],
          ['licence', 'cloud-license'],
          ['google photos', 'takeout'],
          ['person', 'accounts'],
          ['trash', 'trash'],
        ]) {
          expect(
            search(query).map((page) => page.section),
            query,
          ).toContain(section);
        }
      } finally {
        await locale.set('en');
      }
    },
  );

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
    const listed = Object.keys(SETTINGS_SEARCH_WORDS).map((key) => key.split('/').at(-1)!);
    expect(listed.filter((section) => !sections.has(section))).toEqual([]);
    const messages = en as Record<string, unknown>;
    const keys = Object.values(SETTINGS_SEARCH_WORDS).flatMap((list) =>
      list.flatMap(({ name, words }) => [name, words]),
    );
    expect(keys.filter((key): key is Translations => !!key && typeof messages[key] !== 'string')).toEqual([]);
  });
});
