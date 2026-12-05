import { fireEvent, render, screen, waitFor } from '@testing-library/svelte';
import { init, register, waitLocale } from 'svelte-i18n';
import { sdkMock } from '$lib/__mocks__/sdk.mock';
import { authManager } from '$lib/managers/auth-manager.svelte';
import { preferencesFactory } from '@test-data/factories/preferences-factory';
import { userAdminFactory } from '@test-data/factories/user-factory';
import AutoStackQuestion from './AutoStackQuestion.svelte';

/** FL-953 (frameleaf-prototype #71): an account from before automatic stacking is asked once. */
describe('AutoStackQuestion', () => {
  beforeAll(async () => {
    await init({ fallbackLocale: 'en-US' });
    register('en-US', () => import('$i18n/en.json'));
    await waitLocale('en-US');
  });

  const signIn = (ask: boolean) => {
    authManager.setUser(userAdminFactory.build());
    authManager.setPreferences(preferencesFactory.build({ autoStack: { enabled: false, ask } }));
  };

  beforeEach(() => {
    vi.resetAllMocks();
  });

  afterEach(() => {
    authManager.reset();
  });

  it('is not asked of an account that has answered, or never needed to', () => {
    signIn(false);
    render(AutoStackQuestion);
    expect(screen.queryByText('Stack bursts automatically?')).toBeNull();
  });

  it.each([
    ['Turn on', { ask: false, enabled: true }],
    ['Not now', { ask: false }],
  ])('%s answers it for good', async (button, autoStack: { ask: boolean; enabled?: boolean }) => {
    signIn(true);
    sdkMock.updateMyPreferences.mockResolvedValue(
      preferencesFactory.build({ autoStack: { enabled: !!autoStack.enabled, ask: false } }),
    );
    render(AutoStackQuestion);

    expect(screen.getByText('Stack bursts automatically?')).toBeTruthy();
    await fireEvent.click(screen.getByRole('button', { name: button }));

    expect(sdkMock.updateMyPreferences).toHaveBeenCalledWith({ userPreferencesUpdateDto: { autoStack } });
    await waitFor(() => expect(screen.queryByText('Stack bursts automatically?')).toBeNull());
  });
});
