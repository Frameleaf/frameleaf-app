import { AccountKind } from '@frameleaf/sdk';
import type { MessageFormatter } from 'svelte-i18n';
import { authManager } from '$lib/managers/auth-manager.svelte';
import { preferencesFactory } from '@test-data/factories/preferences-factory';
import { userAdminFactory } from '@test-data/factories/user-factory';
import { personalSections } from './personal-sections';

describe('personalSections', () => {
  // FL-2053: Library care → Things to fix → Open re-rendered the overview for a member, whose section list lacked it.
  it('gives every account Things to fix', () => {
    const keys = personalSections(((key: string) => key) as MessageFormatter, { oauth: false }).map(({ key }) => key);
    expect(keys).toContain('repair');
  });

  it('leaves out what the server refuses a child account (FL-2513)', () => {
    const refused = ['shared-link-defaults', 'legacy-contact', 'frameleaf-account', 'children'];
    const keysFor = (accountKind: AccountKind) => {
      authManager.setUser(userAdminFactory.build({ accountKind }));
      authManager.setPreferences(preferencesFactory.build());
      return personalSections(((key: string) => key) as MessageFormatter, { oauth: false }).map(({ key }) => key);
    };
    try {
      expect(keysFor(AccountKind.Standard)).toEqual(expect.arrayContaining(refused));
      const child = keysFor(AccountKind.Child);
      expect(child.filter((key) => refused.includes(key))).toEqual([]);
      // How you sign in stays: a Frameleaf account linked before is unlinked there.
      expect(child).toEqual(expect.arrayContaining(['sharing', 'password']));
    } finally {
      authManager.reset();
    }
  });
});
