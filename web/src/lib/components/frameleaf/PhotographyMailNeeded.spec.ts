import '@testing-library/jest-dom/vitest';
import { render, screen } from '@testing-library/svelte';
import { addMessages } from 'svelte-i18n';
import en from '$i18n/en.json';
import { authManager } from '$lib/managers/auth-manager.svelte';
import { preferencesFactory } from '@test-data/factories/preferences-factory';
import { userAdminFactory } from '@test-data/factories/user-factory';
import PhotographyMailNeeded from './PhotographyMailNeeded.svelte';

describe('PhotographyMailNeeded (FL-2116)', () => {
  beforeAll(() => addMessages('dev', en));
  beforeEach(() => authManager.setPreferences(preferencesFactory.build()));
  afterEach(() => authManager.reset());

  it('links an administrator to email delivery and the public server URL', () => {
    authManager.setUser(userAdminFactory.build({ isAdmin: true }));
    render(PhotographyMailNeeded, { message: 'Set up email.' });
    expect(screen.getByRole('link', { name: 'Email delivery' })).toHaveAttribute(
      'href',
      '/user-settings?area=notifications&section=notifications',
    );
    expect(screen.getByRole('link', { name: en.frameleaf_remote_public_url_title })).toHaveAttribute(
      'href',
      '/user-settings?area=server&section=server',
    );
  });

  it('tells anyone else who to ask, without links they cannot open', () => {
    authManager.setUser(userAdminFactory.build({ isAdmin: false }));
    render(PhotographyMailNeeded, { message: 'Set up email.' });
    expect(screen.getByRole('status')).toHaveTextContent(en.frameleaf_clients_ask_administrator);
    expect(screen.queryByRole('link')).toBeNull();
  });
});
