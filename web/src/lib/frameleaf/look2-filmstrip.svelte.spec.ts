import { LookDesign, LookView, type LookResponse } from '@frameleaf/sdk';
import { get } from 'svelte/store';
import { filmstrip } from '$lib/frameleaf/look2-filmstrip.svelte';
import { showFilmstrip } from '$lib/frameleaf/viewer-preferences';
import { authManager } from '$lib/managers/auth-manager.svelte';
import { preferencesFactory } from '@test-data/factories/preferences-factory';
import { userAdminFactory } from '@test-data/factories/user-factory';

// The screen is wide: read once, when the module loads.
vi.hoisted(() => {
  window.matchMedia = (() => ({ matches: true, addEventListener: () => {}, removeEventListener: () => {} })) as never;
});

const wear = (design: LookDesign, view: LookView) =>
  authManager.setPreferences({
    ...preferencesFactory.build(),
    look: { design, view, used: [] } as unknown as LookResponse,
  });

describe('filmstrip', () => {
  beforeEach(() => {
    authManager.setUser(userAdminFactory.build());
  });
  afterEach(() => {
    authManager.reset();
  });

  it('remembers a choice for each 2.0 view and leaves the classic one alone', () => {
    wear(LookDesign.V2, LookView.Everyday);
    expect(filmstrip.shown).toBe(false);
    wear(LookDesign.V2, LookView.Advanced);
    expect(filmstrip.shown).toBe(true);
    filmstrip.toggle();
    expect(filmstrip.shown).toBe(false);
    wear(LookDesign.V2, LookView.Everyday);
    filmstrip.toggle();
    expect(filmstrip.shown).toBe(true);
    expect(get(showFilmstrip)).toBe(false);

    wear(LookDesign.Classic, LookView.Advanced);
    expect(filmstrip.shown).toBe(false);
    filmstrip.toggle();
    expect(get(showFilmstrip)).toBe(true);
    wear(LookDesign.V2, LookView.Advanced);
    expect(filmstrip.shown).toBe(false);
  });
});
