import { LookDesign, LookView } from '@frameleaf/sdk';
import { fireEvent, render, screen, waitFor } from '@testing-library/svelte';
import { addMessages } from 'svelte-i18n';
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import en from '$i18n/en.json';
import { sdkMock } from '$lib/__mocks__/sdk.mock';
import TwoStepCodeStep from '$lib/components/frameleaf/TwoStepCodeStep.svelte';
import { look2Pages } from '$lib/frameleaf/look2-pages.svelte';
import { look } from '$lib/frameleaf/look.svelte';
import { commandCenterUrl } from '$lib/frameleaf/settings-areas';
import AuthShellHarness from '@test-data/frameleaf/AuthShellHarness.svelte';
import AllowExtension from './allow-extension/+page.svelte';
import ChangePassword from './change-password/+page.svelte';
import Login from './login/+page.svelte';
import RequestAccount from './request-account/+page.svelte';

vi.mock('$app/navigation', () => ({ goto: vi.fn(), invalidateAll: vi.fn() }));
vi.mock('$lib/managers/server-config-manager.svelte', () => ({
  serverConfigManager: {
    value: {
      isInitialized: true,
      serverName: '',
      serverLogo: '',
      accountRequests: true,
      frameleaf: { localHttps: null },
    },
    loadServerConfig: vi.fn(),
  },
}));
vi.mock('$lib/managers/auth-manager.svelte', () => ({ authManager: { user: { email: 'jamie@example.test' } } }));

const loginData = {
  meta: { title: 'Sign in' },
  continueUrl: '/photos',
  serverUrl: 'https://photos.example.test',
  publicConfig: {
    server: { loginPageMessage: '' },
    passwordLogin: { enabled: true },
    oauth: { enabled: false, autoLaunch: false, buttonText: '' },
    frameleafCloud: { signIn: { buttonText: '', showOnLocalLogin: false } },
    frameleaf: { signInAvailable: false, signInRequired: false, via: null, relayHost: null, localUrl: null },
  },
};

const twoStep = { email: 'jamie@example.test', twoFactorToken: 'made-up', onSignedIn: vi.fn(), onBack: vi.fn() };
const wear = (design: LookDesign) => look.set({ design, view: LookView.Everyday });

describe('sign in and the pages like it in Frameleaf 2.0 (FL-2497)', () => {
  beforeAll(() => addMessages('dev', en));

  beforeEach(async () => {
    vi.clearAllMocks();
    Element.prototype.scrollIntoView = vi.fn();
    await wear(LookDesign.V2);
    await look2Pages.loadSignIn();
  });

  it('wears the 2.0 logo, and the classic one without the 2.0 files', async () => {
    const { container, unmount } = render(AuthShellHarness);
    expect(container.querySelector(':scope .auth-brand .fl2-logo')).not.toBeNull();
    expect(screen.getByRole('img', { name: 'Frameleaf' })).toBeInTheDocument();
    unmount();
    const missing = vi.spyOn(look2Pages, 'signIn', 'get').mockReturnValue(undefined);
    const plain = render(AuthShellHarness);
    expect(plain.container.querySelector(':scope .auth-brand .fl2-logo')).toBeNull();
    expect(screen.getByRole('heading', { name: 'Sign in' })).toBeInTheDocument();
    missing.mockRestore();
    plain.unmount();
    await wear(LookDesign.Classic);
    expect(render(AuthShellHarness).container.querySelector(':scope .auth-brand .fl2-logo')).toBeNull();
  });

  it('says what a two-step code is missing; the classic look keeps its button off', async () => {
    const { unmount } = render(TwoStepCodeStep, twoStep);
    // the field takes the focus by itself when it is drawn
    document.querySelector<HTMLElement>('button[type="submit"]')!.focus();
    await fireEvent.submit(document.querySelector('form')!);
    const code = screen.getByLabelText(en.frameleaf_two_step_code_label);
    await waitFor(() => expect(code).toHaveFocus());
    expect(code).toHaveAccessibleDescription(en.frameleaf_signin2_code_missing);
    expect(sdkMock.loginTwoFactor).not.toHaveBeenCalled();
    unmount();
    await wear(LookDesign.Classic);
    render(TwoStepCodeStep, twoStep);
    expect(document.querySelector('button[type="submit"]')).toBeDisabled();
  });

  it('puts the focus in the first field an account request is missing', async () => {
    render(RequestAccount, { data: { meta: { title: 'Ask' } } } as never);
    // the field takes the focus by itself when it is drawn
    document.querySelector<HTMLElement>('button[type="submit"]')!.focus();
    await fireEvent.submit(document.querySelector('form')!);
    const name = document.querySelector('#request-name');
    await waitFor(() => expect(name).toHaveFocus());
    expect(name).toHaveAttribute('aria-invalid', 'true');
  });

  it('says at the field what signing in is missing, and one general line for what the server refuses', async () => {
    sdkMock.login.mockRejectedValue(new Error('Incorrect email or password'));
    render(Login, { data: loginData } as never);
    const email = await screen.findByLabelText(en.frameleaf_auth_email_or_username);
    await fireEvent.submit(email.closest('form')!);
    await waitFor(() => expect(email).toHaveFocus());
    expect(email).toHaveAccessibleDescription();
    await fireEvent.input(email, { target: { value: 'nobody@example.test' } });
    // gone with the first letters, and not moved up into the general line
    expect(email).not.toHaveAccessibleDescription();
    expect(document.querySelector('.auth-error')).toBeNull();
    await fireEvent.submit(email.closest('form')!);
    const password = screen.getByLabelText('Password');
    await waitFor(() => expect(password).toHaveFocus());
    expect(password).toHaveAccessibleDescription(en.frameleaf_auth_error_password_required);
    await fireEvent.input(password, { target: { value: 'made-up-words' } });
    await fireEvent.submit(email.closest('form')!);
    const line = await screen.findByText(en.errors.incorrect_email_or_password);
    expect(line.closest('.auth-error')).not.toBeNull();
    // the same line whichever of the two was wrong
    expect(document.querySelector('.auth-field-problem')).toBeNull();
  });

  it('calls the settings behind an extension what 2.0 calls them, and leads there', async () => {
    sdkMock.startBrowserExtensionSignIn.mockResolvedValue({
      accessName: 'Chrome on Mac',
      alreadyAllowed: false,
    } as never);
    render(AllowExtension, {
      data: {
        meta: { title: 'Allow' },
        request: { client: 'chrome', redirectUri: 'https://abc.chromiumapp.org/', state: 'made-up' },
      },
    } as never);
    const link = await screen.findByRole('link', { name: /^settings › sign-in and privacy$/i });
    expect(link).toHaveAttribute('href', commandCenterUrl('privacy'));
    // the request is still open on this page
    expect(link).toHaveAttribute('target', '_blank');
  });

  it('says what a new password is missing', async () => {
    render(ChangePassword, {
      data: { local: false, statusUnavailable: false, destination: '/photos', meta: { title: 'Change' } },
    } as never);
    const submit = document.querySelector<HTMLButtonElement>('button[type="submit"]')!;
    expect(submit).toBeEnabled();
    const [next, again] = ['new-password', 'confirm-password'].map((id) =>
      document.querySelector<HTMLInputElement>(`#${id}`)!,
    );
    await fireEvent.submit(submit.closest('form')!);
    await waitFor(() => expect(next).toHaveFocus());
    expect(screen.getByText(en.frameleaf_setup_error_password)).toBeInTheDocument();
    await fireEvent.input(next, { target: { value: 'four made up words' } });
    await fireEvent.submit(submit.closest('form')!);
    await waitFor(() => expect(again).toHaveFocus());
    expect(screen.getByText(en.frameleaf_setup_error_confirm)).toBeInTheDocument();
    // a password chosen after the first sign-in is saved with the account, not through changePassword
    expect(sdkMock.updateMyUser).not.toHaveBeenCalled();
    expect(sdkMock.changePassword).not.toHaveBeenCalled();
  });
});
