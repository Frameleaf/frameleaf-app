import { addMessages, init, t, type Translations } from 'svelte-i18n';
import { get } from 'svelte/store';
import { beforeAll, describe, expect, it } from 'vitest';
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
  const search = (query: string, isAdmin = true) => searchSettings(get(t), pages(isAdmin), query);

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

  it('answers a member with the pages they have', () => {
    expect(search('quota', false)[0]?.section).toBe('user-usage-info');
    expect(search('license', false)[0]?.section).toBe('user-purchase-settings');
    expect(search('  ')).toEqual([]);
    expect(search('webhook')).toEqual([]);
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
    );
    expect(found.map((item) => item.section)).toEqual(['c', 'b', 'a']);
  });

  it('has words for every settings page: give a new one a line in settings-search-words.ts', () => {
    const sections = SETTINGS_AREAS.flatMap((area) => [...area.sections, ...(area.personal ?? [])]);
    expect(sections.filter((section) => !SETTINGS_SEARCH_WORDS[section]?.length)).toEqual([]);
    expect(Object.keys(SETTINGS_SEARCH_WORDS).filter((section) => !sections.includes(section))).toEqual([]);
    const messages = en as Record<string, unknown>;
    const keys = Object.values(SETTINGS_SEARCH_WORDS).flatMap((list) =>
      list.flatMap(({ name, words }) => [name, words]),
    );
    expect(keys.filter((key): key is Translations => !!key && typeof messages[key] !== 'string')).toEqual([]);
  });
});
