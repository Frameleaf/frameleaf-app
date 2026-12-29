import { LookDesign, LookView } from '@frameleaf/sdk';
import { render, screen } from '@testing-library/svelte';
import { createRawSnippet, tick } from 'svelte';
import { addMessages, locale } from 'svelte-i18n';
import AccountLifecyclePanel from '$lib/components/frameleaf/AccountLifecyclePanel.svelte';
import PreferencesLanding from '$lib/components/frameleaf/settings/preferences/PreferencesLanding.svelte';
import { look } from '$lib/frameleaf/look.svelte';
import { authManager } from '$lib/managers/auth-manager.svelte';
import { preferencesFactory } from '@test-data/factories/preferences-factory';
import { userAdminFactory } from '@test-data/factories/user-factory';
import en from '../../../../../../../i18n/en.json';
import Advanced from './Advanced.svelte';
import Section from './Section.svelte';

vi.mock('$lib/managers/server-config-manager.svelte', () => ({
  serverConfigManager: { value: { userDeleteDelay: 7 } },
}));

/** FL-2492: what the settings kit does only in 2.0. */
describe('settings kit in 2.0', () => {
  beforeAll(async () => {
    addMessages('en', en);
    await locale.set('en');
  });
  afterEach(() => look.set({ design: LookDesign.Classic, view: LookView.Everyday }));
  afterAll(() => locale.set('dev'));
  const children = createRawSnippet(() => ({ render: () => '<p>inside</p>' }));

  it('leaves a name somebody typed as they wrote it', async () => {
    await look.set({ design: LookDesign.V2 });
    render(Section, { title: 'Remove sam & jo from here', typed: true });
    render(Section, { title: 'Storage & originals' });
    expect(screen.getByRole('heading', { name: 'Remove sam & jo from here' })).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: 'Storage and Originals' })).toBeInTheDocument();
  });

  it('has a section called Everyday only in the classic look, where no view has that name', async () => {
    authManager.setUser(userAdminFactory.build());
    authManager.setPreferences(preferencesFactory.build());
    await look.set({ design: LookDesign.Classic });
    const classic = render(PreferencesLanding, { sections: [] });
    expect(screen.getByRole('heading', { name: 'Everyday' })).toBeInTheDocument();
    classic.unmount();
    await look.set({ design: LookDesign.V2 });
    render(PreferencesLanding, { sections: [] });
    expect(screen.getByRole('heading', { name: 'Look and Tools' })).toBeInTheDocument();
    expect(screen.queryByRole('heading', { name: 'Everyday' })).toBeNull();
  });

  it("keeps a person's name as typed where their account is removed", async () => {
    authManager.setUser(userAdminFactory.build());
    await look.set({ design: LookDesign.V2 });
    render(AccountLifecyclePanel, { user: userAdminFactory.build({ name: 'sam & jo', deletedAt: null }) });
    expect(screen.getByRole('heading', { name: /sam & jo/ })).toBeInTheDocument();
  });

  it('opens closed groups when Advanced is chosen, and keeps one the person closed closed', async () => {
    await look.set({ design: LookDesign.V2, view: LookView.Everyday });
    const { container } = render(Advanced, { summary: 'Advanced: clock', children });
    const group = container.querySelector('details')!;
    expect(group.open).toBe(false);
    await look.set({ view: LookView.Advanced });
    await tick();
    expect(group.open).toBe(true);

    group.open = false;
    group.dispatchEvent(new Event('toggle'));
    await tick();
    // Any saved preference replaces them all.
    authManager.setPreferences(preferencesFactory.build());
    await look.set({ used: [] });
    await tick();
    expect(group.open).toBe(false);
  });
});
