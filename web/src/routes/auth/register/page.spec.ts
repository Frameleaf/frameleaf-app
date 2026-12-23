import { fireEvent, render, screen, waitFor } from '@testing-library/svelte';
import { addMessages } from 'svelte-i18n';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { sdkMock } from '$lib/__mocks__/sdk.mock';
import FirstRunSetup from '$lib/components/frameleaf/setup/FirstRunSetup.svelte';
import { createSetup, flowSteps, saveLocalSetup } from '$lib/frameleaf/first-run-setup';
import { localHttpsTarget, switchToLocalHttps } from '$lib/frameleaf/local-https';
import { authManager } from '$lib/managers/auth-manager.svelte';
import en from '../../../../../i18n/en.json';
import Page from './+page.svelte';

vi.mock('$app/navigation', () => ({ goto: vi.fn(), invalidateAll: vi.fn() }));
vi.mock('$lib/managers/server-config-manager.svelte', () => ({
  serverConfigManager: {
    loadServerConfig: vi.fn().mockResolvedValue(undefined),
    value: { frameleaf: { localHttps: null } },
  },
}));
vi.mock('$lib/frameleaf/local-https', async (original) => ({
  ...(await original<typeof import('$lib/frameleaf/local-https')>()),
  localHttpsTarget: vi.fn(() => null as string | null),
  switchToLocalHttps: vi.fn(),
}));
vi.mock('$lib/managers/auth-manager.svelte', () => ({
  authManager: { authenticated: false, load: vi.fn().mockResolvedValue(undefined), captureSession: () => () => true },
}));

beforeEach(() => {
  vi.clearAllMocks();
  localStorage.clear();
  addMessages('dev', en);
  sdkMock.signUpAdmin.mockResolvedValue({} as never);
  sdkMock.login.mockResolvedValue({ isAdmin: true } as never);
  sdkMock.getFrameleafSetupStorage.mockResolvedValue({
    path: '/data',
    writable: true,
    freeBytes: 2e12,
    totalBytes: 4e12,
  });
  sdkMock.updateFrameleafSetup.mockResolvedValue({} as never);
  sdkMock.getCloudStatus.mockResolvedValue({ state: 'unlinked', configured: true, pending: null } as never);
  sdkMock.getLicenseStatus.mockResolvedValue({} as never);
  sdkMock.getLicenseProducts.mockResolvedValue({} as never);
});

describe('new server setup (FL-176)', () => {
  it('opens on the welcome stage', () => {
    render(Page);
    expect(screen.getByRole('button', { name: /Continue setup/ })).toBeInTheDocument();
  });

  it('creates the admin with the sign-up API, signs in and moves on to the Frameleaf account step', async () => {
    const state = createSetup('new');
    const account = flowSteps('new').findIndex((entry) => entry.id === 'account');
    saveLocalSetup({ ...state, step: account, reached: account });
    render(Page);

    await fireEvent.input(screen.getByLabelText(en.frameleaf_auth_name), { target: { value: 'Ada' } });
    await fireEvent.input(screen.getByLabelText(en.frameleaf_auth_email), { target: { value: 'ada@example.test' } });
    await fireEvent.input(screen.getByLabelText(en.frameleaf_auth_password), { target: { value: 'Correct-Horse-9' } });
    await fireEvent.input(screen.getByLabelText(en.frameleaf_auth_confirm_password), {
      target: { value: 'Correct-Horse-9' },
    });
    await fireEvent.click(screen.getByRole('button', { name: /Continue/ }));

    await waitFor(() =>
      expect(sdkMock.signUpAdmin).toHaveBeenCalledWith({
        signUpDto: { email: 'ada@example.test', password: 'Correct-Horse-9', name: 'Ada' },
      }),
    );
    expect(sdkMock.login).toHaveBeenCalledWith({
      loginCredentialDto: { email: 'ada@example.test', password: 'Correct-Horse-9' },
    });
    // The new-server flow is saved straight away at the next step, before the session loads (which
    // redraws the page) and before the debounced progress save (FL-176 N2). FL-708: the next step is
    // the optional Frameleaf account.
    await waitFor(() => expect(sdkMock.getFrameleafSetupStorage).toHaveBeenCalled());
    expect(sdkMock.updateFrameleafSetup).toHaveBeenNthCalledWith(1, {
      frameleafSetupUpdateDto: expect.objectContaining({
        flow: 'new',
        progress: expect.objectContaining({ step: 'frameleaf-account' }),
      }),
    });
    const firstSave = sdkMock.updateFrameleafSetup.mock.invocationCallOrder[0];
    expect(firstSave).toBeLessThan(vi.mocked(authManager.load).mock.invocationCallOrder[0]);
    expect(firstSave).toBeLessThan(sdkMock.getFrameleafSetupStorage.mock.invocationCallOrder[0]);
    expect(await screen.findByRole('heading', { name: en.frameleaf_setup_frameleaf_account_add })).toBeInTheDocument();
    await waitFor(() => expect(sdkMock.updateFrameleafSetup).toHaveBeenCalled());
    const saved = JSON.stringify(sdkMock.updateFrameleafSetup.mock.calls);
    expect(saved).not.toContain('Correct-Horse-9');
    expect(saved).toContain('"flow":"new"');
  });
});

describe('secure address on the home network (FL-2371)', () => {
  const SECURE = 'https://192-168-1-10.u225vlzhsdlhwh4l.frameleaf.net:2443';
  const account = flowSteps('new').findIndex((entry) => entry.id === 'account');

  it('moves a setup that is only starting, a first visit or one that left a copy at the welcome', async () => {
    vi.mocked(localHttpsTarget).mockReturnValue(SECURE);
    vi.mocked(switchToLocalHttps).mockResolvedValue('switched');
    render(Page);
    await waitFor(() => expect(switchToLocalHttps).toHaveBeenCalledTimes(1));

    // every visit saves a copy: one still at the welcome has nothing to lose
    saveLocalSetup(createSetup('new'));
    render(Page);
    await waitFor(() => expect(switchToLocalHttps).toHaveBeenCalledTimes(2));
  });

  it('stays at this address when a setup under way is saved here: it would start again over there', async () => {
    vi.mocked(localHttpsTarget).mockReturnValue(SECURE);
    saveLocalSetup({ ...createSetup('new'), step: account, reached: account });
    render(Page);
    expect(await screen.findByLabelText(en.frameleaf_auth_password)).toBeEnabled();
    expect(localHttpsTarget).not.toHaveBeenCalled();
    expect(switchToLocalHttps).not.toHaveBeenCalled();
  });

  it('takes no administrator password while the page may still move', async () => {
    const initial = { ...createSetup('new'), step: account, reached: account };
    const { rerender } = render(FirstRunSetup, { initial, authenticated: false, credentialsHeld: true });
    expect(screen.getByLabelText(en.frameleaf_auth_password)).toBeDisabled();
    expect(screen.getByLabelText(en.frameleaf_auth_confirm_password)).toBeDisabled();
    await rerender({ initial, authenticated: false, credentialsHeld: false });
    expect(screen.getByLabelText(en.frameleaf_auth_password)).toBeEnabled();
    expect(screen.getByLabelText(en.frameleaf_auth_confirm_password)).toBeEnabled();
  });
});
