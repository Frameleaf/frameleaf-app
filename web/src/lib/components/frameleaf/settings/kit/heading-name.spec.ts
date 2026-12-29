import { LookDesign, LookView } from '@frameleaf/sdk';
import { addMessages, locale } from 'svelte-i18n';
import { get } from 'svelte/store';
import { globSync, readFileSync } from 'node:fs';
import { look } from '$lib/frameleaf/look.svelte';
import en from '../../../../../../../i18n/en.json';
import { foldName, headingName } from './heading-name';

describe('headings of a settings page', () => {
  beforeAll(async () => {
    addMessages('en', en);
    await locale.set('en');
  });
  afterEach(() => look.set({ design: LookDesign.Classic, view: LookView.Everyday }));
  afterAll(() => locale.set('dev'));

  it('writes names in title case in 2.0 and leaves sentences alone', async () => {
    await look.set({ design: LookDesign.V2 });
    const name = get(headingName);
    expect(name('Text, documents & receipts')).toBe('Text, Documents and Receipts');
    expect(name('Where photos are kept')).toBe('Where Photos Are Kept');
    expect(name('Two-step sign-in')).toBe('Two-Step Sign-In');
    expect(name('Signed-in devices')).toBe('Signed-In Devices');
    expect(name('Unused files: 0 files, 0 B')).toBe('Unused files: 0 files, 0 B');
    expect(name('Passkeys, your password and two-step sign-in')).toBe('Passkeys, your password and two-step sign-in');
    expect(get(foldName)(en.frameleaf_kit_advanced)).toBe('More options');
    expect(get(foldName)(`${en.frameleaf_kit_advanced}: clock`)).toBe('Clock');
    await locale.set('de');
    expect(get(headingName)('Wo Fotos liegen & warum')).toBe('Wo Fotos liegen & warum');
    await locale.set('en');
  });

  it('takes "Advanced:" off a closed group in every language, and nothing else off', async () => {
    await look.set({ design: LookDesign.V2 });
    const keys = new Set(
      globSync('src/**/*.svelte').flatMap((file) =>
        [...readFileSync(file, 'utf8').matchAll(/<Advanced[^>]*? summary=\{\$t\(\s*'([^']+)'/g)].map(([, key]) => key),
      ),
    );
    const advanced = [...keys].filter((key) => String((en as Record<string, unknown>)[key]).startsWith('Advanced: '));
    expect(advanced.length).toBeGreaterThan(25);
    const wrong: string[] = [];
    for (const file of globSync('../i18n/*.json')) {
      const messages = JSON.parse(readFileSync(file, 'utf8')) as Record<string, string>;
      const language = file.split('/').at(-1)!.replace('.json', '');
      await locale.set(language);
      const fold = get(foldName);
      for (const key of keys) {
        const text = messages[key];
        const rest = advanced.includes(key) ? text.replace(/^[^:：]*[:：]\s*/, '') : text;
        // The first letter may be a capital now.
        if (text !== messages.frameleaf_kit_advanced && fold(text).slice(1) !== rest.slice(1)) {
          wrong.push(`${language} ${key}: ${fold(text)}`);
        }
      }
    }
    await locale.set('en');
    expect(wrong).toEqual([]);
  });

  it("writes the first letter by the word's own language", async () => {
    await look.set({ design: LookDesign.V2 });
    await locale.set('tr');
    expect(get(foldName)('Gelişmiş: indirme sınırları')).toBe('İndirme sınırları');
    await locale.set('nb_NO');
    expect(get(foldName)('Avansert: klokke')).toBe('Klokke');
    await locale.set('en');
  });

  it('keeps the words of the classic look', () => {
    expect(get(headingName)('Storage & originals')).toBe('Storage & originals');
    expect(get(foldName)(undefined)).toBe(en.frameleaf_kit_advanced);
  });
});
