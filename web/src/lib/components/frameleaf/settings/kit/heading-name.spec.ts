import { LookDesign, LookView } from '@frameleaf/sdk';
import { addMessages, locale } from 'svelte-i18n';
import { get } from 'svelte/store';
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
    expect(name('Signed-in devices')).toBe('Signed-In Devices');
    expect(name('Unused files: 0 files, 0 B')).toBe('Unused files: 0 files, 0 B');
    expect(name('Passkeys, your password and two-step sign-in')).toBe('Passkeys, your password and two-step sign-in');
    expect(get(foldName)(en.frameleaf_kit_advanced)).toBe('More options');
    expect(get(foldName)(`${en.frameleaf_kit_advanced}: clock`)).toBe('Clock');
    await locale.set('de');
    expect(get(headingName)('Wo Fotos liegen & warum')).toBe('Wo Fotos liegen & warum');
    await locale.set('en');
  });

  it('keeps the words of the classic look', () => {
    expect(get(headingName)('Storage & originals')).toBe('Storage & originals');
    expect(get(foldName)(undefined)).toBe(en.frameleaf_kit_advanced);
  });
});
