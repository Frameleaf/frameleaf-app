import { LibraryScope, LookDesign } from '@frameleaf/sdk';
import { addMessages } from 'svelte-i18n';
import { get } from 'svelte/store';
import { sdkMock } from '$lib/__mocks__/sdk.mock';
import { boards2 } from '$lib/frameleaf/boards2.svelte';
import { t } from '$lib/frameleaf/boards-words';
import { COLLECTION_WORDS } from '$lib/frameleaf/look2-boards';
import { look } from '$lib/frameleaf/look.svelte';
import { authManager } from '$lib/managers/auth-manager.svelte';
import { preferencesFactory } from '@test-data/factories/preferences-factory';
import { userAdminFactory } from '@test-data/factories/user-factory';
import en from '../../../../i18n/en.json';

const app = vi.hoisted(() => ({ page: { url: new URL('http://localhost/pro'), data: {} as object } }));
vi.mock('$app/state', () => ({ page: app.page }));

const message = (key: string): string | undefined => {
  let found: unknown = en;
  for (const part of key.split('.')) {
    found = (found as Record<string, unknown> | undefined)?.[part];
  }
  return typeof found === 'string' ? found : undefined;
};
const placeholders = (text = '') => new Set([...text.matchAll(/\{(\w+)[,}]/g)].map(([, name]) => name));

describe('the words of Boards (FL-2493)', () => {
  it('has a message for each, that asks for nothing the usual one is not given', () => {
    for (const [usual, words] of Object.entries(COLLECTION_WORDS)) {
      expect(message(usual), usual).toBeTruthy();
      expect(message(words!), words).toBeTruthy();
      expect(message(words!)?.replaceAll(/\{\w+/g, '').replace('Phone albums', '')).not.toMatch(/\balbums?\b/i);
      expect([...placeholders(message(words!))].filter((name) => !placeholders(message(usual)).has(name))).toEqual([]);
    }
  });

  it('says collection in Boards in 2.0, and album everywhere else', async () => {
    addMessages('dev', en);
    authManager.setUser(userAdminFactory.build());
    authManager.setPreferences(preferencesFactory.build());
    sdkMock.updateMyPreferences.mockImplementation((({ userPreferencesUpdateDto }: never) =>
      Promise.resolve({ ...authManager.preferences, ...(userPreferencesUpdateDto as object) })) as never);
    const already = () => get(t)('assets_were_part_of_album_count', { values: { count: 1 } });
    expect(already()).toContain('album');
    await look.set({ design: LookDesign.V2 });
    await boards2.load();
    expect(already()).toBe('Item is already in this collection');
    app.page.url = new URL('http://localhost/albums/one');
    expect(already()).toContain('album');
    app.page.data = { album: { libraryScope: LibraryScope.Design } };
    expect(already()).toContain('collection');
    await look.set({ design: LookDesign.Classic });
    expect(already()).toContain('album');
    authManager.reset();
  });
});
