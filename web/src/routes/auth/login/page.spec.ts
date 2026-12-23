import {
  createFrameleafHandoff,
  finishFrameleafSignIn,
  getAuthStatus,
  getPasskeyLoginOptions,
  isHttpError,
  login,
  loginTwoFactor,
  redeemFrameleafHandoff,
  startFrameleafSignIn,
} from '@frameleaf/sdk';
import type { LoginResponseDto } from '@frameleaf/sdk';
import { fireEvent, render, screen, waitFor } from '@testing-library/svelte';
import { tick } from 'svelte';
import { addMessages } from 'svelte-i18n';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { goto } from '$app/navigation';
import {
  getOAuthContinue,
  rememberMePreference,
  setOAuthContinue,
  setRememberMePreference,
} from '$lib/frameleaf/auth-session-preference';
import { localHttpsTarget, switchToLocalHttps } from '$lib/frameleaf/local-https';
import { eventManager } from '$lib/managers/event-manager.svelte';
import { serverConfigManager } from '$lib/managers/server-config-manager.svelte';
import { oauth } from '$lib/utils';
import { deferredPromise } from '@test-data/deferred';
import en from '../../../../../i18n/en.json';
import Page from './+page.svelte';

vi.mock('$app/navigation', () => ({ goto: vi.fn() }));
// The rest of the SDK stays real: the date helper's account lookup loads modules that name it (FL-1805).
vi.mock('@frameleaf/sdk', async (original) => ({
  ...(await original<typeof import('@frameleaf/sdk')>()),
  login: vi.fn(),
  loginTwoFactor: vi.fn(),
  isHttpError: vi.fn(() => false),
  startFrameleafSignIn: vi.fn(),
  finishFrameleafSignIn: vi.fn(),
  getAuthStatus: vi.fn(async () => ({ localPasswordRequired: false })),
  createFrameleafHandoff: vi.fn(),
  redeemFrameleafHandoff: vi.fn(),
  getPasskeyLoginOptions: vi.fn(),
  loginWithPasskey: vi.fn(),
}));
vi.mock('$lib/utils', () => ({
  oauth: {
    isCallback: vi.fn(),
    isAutoLaunchDisabled: vi.fn(),
    isAutoLaunchEnabled: vi.fn(),
    authorize: vi.fn(),
    login: vi.fn(),
  },
}));
vi.mock('$lib/managers/server-config-manager.svelte', () => ({
  serverConfigManager: { value: { isOnboarded: true, frameleaf: { localHttps: null } } },
}));
// The real thing unless a test says otherwise: this page is not at a home address, so a test names one.
vi.mock('$lib/frameleaf/local-https', async (original) => {
  const actual = await original<typeof import('$lib/frameleaf/local-https')>();
  return {
    ...actual,
    localHttpsTarget: vi.fn(actual.localHttpsTarget),
    switchToLocalHttps: vi.fn(actual.switchToLocalHttps),
  };
});
vi.mock('$lib/managers/event-manager.svelte', () => ({
  eventManager: { emit: vi.fn(), on: vi.fn() },
}));
// FL-426: the cleaning itself is tested with a browser-like DOM in welcome-message.spec.ts.
vi.mock('$lib/frameleaf/welcome-message', () => ({
  cleanWelcomeHtml: (html: string) => html.replaceAll(/<img[^>]*>|<script\b[\s\S]*?<\/script\s*>/gi, ''),
}));

const frameleafOff = {
  signInAvailable: false,
  signInRequired: false,
  via: null as string | null,
  relayHost: null as string | null,
  localUrl: null as string | null,
  sameNetwork: false,
  signInOrigin: null as string | null,
};
const data = (oauthEnabled: boolean) => ({
  continueUrl: '/photos',
  serverUrl: 'https://photos.example.test',
  publicConfig: {
    server: { loginPageMessage: '' },
    passwordLogin: { enabled: true },
    oauth: { enabled: oauthEnabled, autoLaunch: false, buttonText: 'Continue with provider' },
    frameleafCloud: { signIn: { buttonText: 'Sign in with Frameleaf', showOnLocalLogin: false } },
    frameleaf: { ...frameleafOff },
  },
});
const forced = {
  isAdmin: false,
  isOnboarded: true,
  shouldChangePassword: true,
};

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(goto).mockReset().mockResolvedValue();
  addMessages('dev', en);
  sessionStorage.clear();
  vi.mocked(oauth.isCallback).mockReturnValue(false);
  vi.mocked(oauth.isAutoLaunchEnabled).mockReturnValue(false);
  vi.mocked(oauth.isAutoLaunchDisabled).mockReturnValue(false);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('secure address on the home network (FL-2371)', () => {
  const config = serverConfigManager.value as unknown as { frameleaf: { localHttps: unknown } };

  afterEach(() => {
    config.frameleaf.localHttps = null;
  });

  it('asks nothing and says nothing where the page is not at a plain home address', async () => {
    // this page is at http://localhost: not a home address, so the secure one is never tried
    config.frameleaf.localHttps = { suffix: 'u225vlzhsdlhwh4l.frameleaf.net', port: 2443 };
    const fetcher = vi.fn();
    vi.stubGlobal('fetch', fetcher);
    render(Page, { data: data(false) } as never);
    await tick();
    expect(fetcher).not.toHaveBeenCalled();
    expect(screen.queryByTestId('local-https-unreachable')).not.toBeInTheDocument();
    expect(screen.getByLabelText(en.frameleaf_auth_password)).toBeInTheDocument();
    expect(screen.getByLabelText(en.frameleaf_auth_password)).toBeEnabled();
  });

  it('takes no email or password while it may still move, then opens the form where it stays', async () => {
    config.frameleaf.localHttps = { suffix: 'u225vlzhsdlhwh4l.frameleaf.net', port: 2443 };
    const answer = deferredPromise<'unreachable'>();
    vi.mocked(localHttpsTarget).mockReturnValueOnce('https://192-168-1-10.u225vlzhsdlhwh4l.frameleaf.net:2443');
    vi.mocked(switchToLocalHttps).mockReturnValueOnce(answer.promise);
    render(Page, { data: data(false) } as never);

    const password = screen.getByLabelText(en.frameleaf_auth_password);
    const email = document.querySelector('input[name="email"]');
    await waitFor(() => expect(password).toBeDisabled());
    expect(email).toBeDisabled();
    expect(screen.getByRole('button', { name: en.frameleaf_auth_sign_in })).toBeDisabled();
    // said, not only shown
    expect(screen.getByRole('status')).toHaveTextContent(en.frameleaf_local_https_checking);

    answer.resolve('unreachable');
    await waitFor(() => expect(password).toBeEnabled());
    expect(email).toBeEnabled();
    expect(screen.getByRole('button', { name: en.frameleaf_auth_sign_in })).toBeEnabled();
    expect(screen.getByTestId('local-https-unreachable')).toBeInTheDocument();
  });

  it('opens the form when the check itself breaks', async () => {
    config.frameleaf.localHttps = { suffix: 'u225vlzhsdlhwh4l.frameleaf.net', port: 2443 };
    vi.mocked(localHttpsTarget).mockReturnValueOnce('https://192-168-1-10.u225vlzhsdlhwh4l.frameleaf.net:2443');
    vi.mocked(switchToLocalHttps).mockRejectedValueOnce(new Error('broken'));
    render(Page, { data: data(false) } as never);
    await waitFor(() => expect(switchToLocalHttps).toHaveBeenCalled());
    await waitFor(() => expect(screen.getByLabelText(en.frameleaf_auth_password)).toBeEnabled());
  });
});

describe('login mandatory-change routing', () => {
  it('keeps Frameleaf accessible in both sign-in themes', async () => {
    // The lockup is an image named Frameleaf in both themes: the light version, or the brand kit's dark logo.
    render(Page, { data: data(false) } as never);
    const light = screen.getByRole('img', { name: 'Frameleaf' });
    expect(light).toBeVisible();
    expect(light.getAttribute('src')).toContain('frameleaf-logo-on-light');
    await fireEvent.click(screen.getByRole('button', { name: 'Switch to dark theme' }));
    const dark = screen.getByRole('img', { name: 'Frameleaf' });
    expect(dark).toBeVisible();
    expect(dark.getAttribute('src')).toContain('frameleaf-logo-dark');
    await fireEvent.click(screen.getByRole('button', { name: 'Switch to light theme' }));
  });

  it('greets with the hero heading, the brand rule and the logo arriving once (BRAND.md)', () => {
    const { container } = render(Page, { data: data(false) } as never);
    const heading = screen.getByRole('heading', { level: 1, name: 'Welcome back' });
    expect(heading.closest('.auth-heading')).toHaveClass('hero');
    expect(container.querySelector(':scope .auth-brand .fl-logo-arrive')).not.toBeNull();
    // the lockup stands on the page by itself: no plate behind it
    expect(container.querySelector('.auth-brand-plate')).toBeNull();
  });

  it('says when the sign-in is for Save to Frameleaf, and Allow comes next (FL-655)', () => {
    const extension = { ...data(false), continueUrl: '/auth/allow-extension?client=chrome' };
    render(Page, { data: extension } as never);
    expect(screen.getByText(en.frameleaf_auth_extension_note)).toBeInTheDocument();
  });

  describe('Sign in with a passkey (FL-859)', () => {
    afterEach(() => {
      Reflect.deleteProperty(globalThis, 'PublicKeyCredential');
    });

    it('is offered, with saved passkeys in the email field, where passkeys work', async () => {
      Object.assign(globalThis, { PublicKeyCredential: function PublicKeyCredential() {} });
      vi.mocked(getPasskeyLoginOptions).mockResolvedValue({
        passkeysAvailable: true,
        reason: null,
        options: { challenge: 'abc', rpId: 'localhost' },
      });
      render(Page, { data: data(false) as never });
      expect(await screen.findByRole('button', { name: 'Sign in with a passkey' })).toBeInTheDocument();
      expect(screen.getByLabelText('Email or username')).toHaveAttribute('autocomplete', 'username webauthn');
    });

    it('is not offered in a browser without passkeys', async () => {
      render(Page, { data: data(false) as never });
      await tick();
      expect(screen.queryByRole('button', { name: 'Sign in with a passkey' })).not.toBeInTheDocument();
      expect(getPasskeyLoginOptions).not.toHaveBeenCalled();
    });
  });

  it('says nothing about the extension for an ordinary sign-in (FL-655)', () => {
    render(Page, { data: data(false) } as never);
    expect(screen.queryByText(en.frameleaf_auth_extension_note)).not.toBeInTheDocument();
  });

  it('shows the welcome message as plain text, or as cleaned web formatting (FL-426)', () => {
    const message = 'Hello <b>family</b><img src="https://tracker.example/x.png" onerror="alert(1)">';
    const plainData = data(false);
    plainData.publicConfig.server = { loginPageMessage: message, loginPageMessageFormat: 'plain' } as never;
    const plain = render(Page, { data: plainData } as never);
    expect(screen.getByText(message)).toBeInTheDocument();
    expect(plain.container.querySelector(':scope .auth-info b')).toBeNull();
    plain.unmount();

    const formattedData = data(false);
    formattedData.publicConfig.server = { loginPageMessage: message, loginPageMessageFormat: 'html' } as never;
    const formatted = render(Page, { data: formattedData } as never);
    expect(formatted.container.querySelector(':scope .auth-info b')).toHaveTextContent('family');
    expect(formatted.container.querySelector(':scope .auth-info img')).toBeNull();
  });

  it('stores the deep-link continuation before auto-launch navigation reloads page data', async () => {
    const pageData = data(true);
    pageData.publicConfig.oauth.autoLaunch = true;
    pageData.continueUrl = '/albums?from=share';
    vi.mocked(goto).mockImplementation(async () => {
      pageData.continueUrl = '/photos';
    });
    vi.mocked(oauth.authorize).mockResolvedValue(true);

    render(Page, { data: pageData } as never);
    await waitFor(() => expect(oauth.authorize).toHaveBeenCalledOnce());
    expect(goto).toHaveBeenCalledWith('/auth/login?continue=%2Falbums%3Ffrom%3Dshare&autoLaunch=0', {
      replaceState: true,
    });
    expect(String(getOAuthContinue('/photos'))).toBe(new URL('/albums?from=share', location.origin).href);
  });

  it.each([
    ['/albums?from=share#top', '/auth/onboarding?continue=%2Falbums%3Ffrom%3Dshare%23top'],
    ['/photos', '/auth/onboarding'],
  ])('carries the page asked for (%s) through first-time setup (FL-146, FL-30)', async (continueUrl, expected) => {
    vi.mocked(login).mockResolvedValue({ isAdmin: false, isOnboarded: false, shouldChangePassword: false } as never);
    render(Page, { data: { ...data(false), continueUrl: new URL(continueUrl, location.origin) } } as never);
    await fireEvent.input(screen.getByLabelText('Email or username'), { target: { value: 'user@example.test' } });
    await fireEvent.input(screen.getByLabelText('Password'), { target: { value: 'password' } });
    await fireEvent.click(screen.getByRole('button', { name: 'Sign in' }));
    await waitFor(() => expect(goto).toHaveBeenCalledWith(expected));
  });

  it('routes a password login to the forced password screen before continuing', async () => {
    vi.mocked(login).mockResolvedValue(forced as never);
    render(Page, { data: data(false) } as never);
    await fireEvent.input(screen.getByLabelText('Email or username'), { target: { value: 'user@example.test' } });
    await fireEvent.input(screen.getByLabelText('Password'), { target: { value: 'temporary' } });
    await fireEvent.click(screen.getByRole('checkbox', { name: 'Keep me signed in' }));
    await fireEvent.click(screen.getByRole('button', { name: 'Sign in' }));
    await waitFor(() => expect(goto).toHaveBeenCalledWith('/auth/change-password'));
    expect(login).toHaveBeenCalledWith({
      loginCredentialDto: {
        email: 'user@example.test',
        password: 'temporary',
        rememberMe: false,
        twoFactor: true,
        capabilities: ['password_change'],
      },
    });
    expect(rememberMePreference()).toBe(false);
    expect(eventManager.emit).not.toHaveBeenCalled();
  });

  it('keeps upstream OAuth behaviour: a callback is never sent to the forced password change', async () => {
    setOAuthContinue('/locked?from=oauth');
    setRememberMePreference(false);
    vi.mocked(oauth.isCallback).mockReturnValue(true);
    vi.mocked(oauth.login).mockResolvedValue(forced as never);
    render(Page, { data: data(true) } as never);
    await waitFor(() =>
      expect(goto).toHaveBeenCalledWith(new URL('/locked?from=oauth', location.origin), { invalidateAll: true }),
    );
    expect(goto).not.toHaveBeenCalledWith('/auth/change-password');
    expect(oauth.login).toHaveBeenCalledWith(expect.anything(), false);
    expect(eventManager.emit).toHaveBeenCalledWith('AuthLogin', forced);
  });

  it.each(['admin@localhost', 'me@nas'])('lets the server validate a single-label address (%s)', async (email) => {
    vi.mocked(login).mockResolvedValue({ ...forced, shouldChangePassword: false } as never);
    render(Page, { data: data(false) } as never);
    await fireEvent.input(screen.getByLabelText('Email or username'), { target: { value: ` ${email} ` } });
    await fireEvent.input(screen.getByLabelText('Password'), { target: { value: 'secret' } });
    await fireEvent.click(screen.getByRole('button', { name: 'Sign in' }));
    await waitFor(() =>
      expect(login).toHaveBeenCalledWith({
        loginCredentialDto: {
          email,
          password: 'secret',
          rememberMe: true,
          twoFactor: true,
          capabilities: ['password_change'],
        },
      }),
    );
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('uses the same choice for OAuth-only sign-in and clears it after a completed callback', async () => {
    const oauthOnly = data(true);
    oauthOnly.publicConfig.passwordLogin.enabled = false;
    vi.mocked(oauth.authorize).mockResolvedValue(true);
    render(Page, { data: oauthOnly } as never);
    await screen.findByRole('button', { name: 'Continue with provider' });
    await fireEvent.click(screen.getByRole('checkbox', { name: 'Keep me signed in' }));
    await fireEvent.click(screen.getByRole('button', { name: 'Continue with provider' }));
    expect(rememberMePreference()).toBe(false);

    // The callback has its own page load after the provider redirects back.
    vi.mocked(oauth.isCallback).mockReturnValue(true);
    vi.mocked(oauth.login).mockResolvedValue({ ...forced, shouldChangePassword: false } as never);
    render(Page, { data: oauthOnly } as never);
    await waitFor(() =>
      expect(goto).toHaveBeenCalledWith(new URL('/photos', location.origin), { invalidateAll: true }),
    );
    expect(oauth.login).toHaveBeenCalledWith(expect.anything(), false);
    expect(rememberMePreference()).toBe(true);
  });
});

describe('OAuth callback refusals (FL-80)', () => {
  const refusal = 'The identity provider did not approve the sign-in. Try again.';

  it('shows the refusal, stays signed out and forgets where the sign-in was going', async () => {
    setOAuthContinue('/albums?from=share');
    vi.mocked(oauth.isCallback).mockReturnValue(true);
    vi.mocked(isHttpError).mockReturnValue(true);
    vi.mocked(oauth.login).mockRejectedValue({ status: 400, data: { message: refusal } });
    vi.spyOn(console, 'error').mockImplementation(() => {});

    render(Page, { data: data(true) } as never);
    expect(await screen.findByRole('alert')).toHaveTextContent(refusal);
    expect(goto).not.toHaveBeenCalled();
    expect(eventManager.emit).not.toHaveBeenCalled();
    expect(String(getOAuthContinue('/photos'))).toBe(new URL('/photos', location.origin).href);

    // retry: the provider button is back and starts a fresh sign-in
    vi.mocked(oauth.authorize).mockResolvedValue(true);
    await fireEvent.click(await screen.findByRole('button', { name: 'Continue with provider' }));
    expect(oauth.authorize).toHaveBeenCalledOnce();
  });

  it('never continues to another site after a callback, whatever was stored', async () => {
    setOAuthContinue('https://outside.example.test/steal');
    vi.mocked(oauth.isCallback).mockReturnValue(true);
    vi.mocked(oauth.login).mockResolvedValue({ ...forced, shouldChangePassword: false } as never);

    render(Page, { data: data(true) } as never);
    await waitFor(() => expect(goto).toHaveBeenCalledOnce());
    const target = String(vi.mocked(goto).mock.calls[0][0]);
    expect(new URL(target, location.origin).origin).toBe(location.origin);
    expect(target).not.toContain('outside.example.test');
  });
});

describe('Sign in with Frameleaf (FL-158)', () => {
  const relay = () => {
    const pageData = data(true);
    pageData.publicConfig.frameleaf = {
      signInAvailable: true,
      signInRequired: true,
      via: 'relay',
      relayHost: 'r.label.frameleaf.net',
      localUrl: 'http://192.168.1.10:2283',
      sameNetwork: false,
      signInOrigin: null,
    };
    return pageData;
  };

  it('is not offered at home unless the administrator turned it on', async () => {
    const pageData = data(true);
    pageData.publicConfig.frameleaf.signInAvailable = true;
    render(Page, { data: pageData } as never);
    await screen.findByRole('button', { name: 'Continue with provider' });
    expect(screen.queryByRole('button', { name: 'Sign in with Frameleaf' })).toBeNull();
  });

  it('is offered at home beside passwords and the own provider when turned on', async () => {
    const pageData = data(true);
    pageData.publicConfig.frameleaf.signInAvailable = true;
    pageData.publicConfig.frameleafCloud.signIn = { buttonText: 'Use Frameleaf', showOnLocalLogin: true };
    render(Page, { data: pageData } as never);
    expect(await screen.findByRole('button', { name: 'Use Frameleaf' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Continue with provider' })).toBeInTheDocument();
    expect(screen.getByLabelText('Password')).toBeInTheDocument();
    expect(screen.getByText(/A Frameleaf account is optional here/)).toBeInTheDocument();
  });

  it('offers only Sign in with Frameleaf through remote access', async () => {
    render(Page, { data: relay() } as never);
    expect(await screen.findByRole('button', { name: 'Sign in with Frameleaf' })).toBeInTheDocument();
    expect(screen.getByText(/connecting from outside your home network/)).toBeInTheDocument();
    expect(screen.getByRole('checkbox', { name: 'Keep me signed in' })).toBeInTheDocument();
    expect(screen.queryByLabelText('Password')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Continue with provider' })).toBeNull();
    expect(screen.getByText('Remote access')).toBeInTheDocument();
    expect(screen.getByText('r.label.frameleaf.net')).toBeInTheDocument();
    expect(screen.queryByText(/same network/)).toBeNull();
    expect(oauth.authorize).not.toHaveBeenCalled();
  });

  it('offers the local address to a visitor on the same network, or lets them stay', async () => {
    const pageData = relay();
    pageData.publicConfig.frameleaf.sameNetwork = true;
    render(Page, { data: pageData } as never);
    expect(await screen.findByText('You’re on the same network as this server')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Continue on 192.168.1.10:2283' })).toBeInTheDocument();
    await fireEvent.click(screen.getByRole('button', { name: 'Stay on remote access' }));
    expect(screen.queryByText('You’re on the same network as this server')).toBeNull();
  });

  it('says so when remote access has no Frameleaf sign-in to offer', async () => {
    const pageData = relay();
    pageData.publicConfig.frameleaf.signInAvailable = false;
    render(Page, { data: pageData } as never);
    expect(await screen.findByText(/isn’t available on this server right now/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Sign in with Frameleaf' })).toBeNull();
  });

  it('leaves for Frameleaf and finishes the sign-in when it comes back', async () => {
    const assign = vi.fn();
    vi.stubGlobal('location', { ...location, assign, href: 'https://photos.example.test/auth/login' });
    vi.mocked(startFrameleafSignIn).mockResolvedValue({ url: 'https://id.frameleaf.cloud/auth?state=fl-state' });
    render(Page, { data: relay() } as never);
    await fireEvent.click(await screen.findByRole('button', { name: 'Sign in with Frameleaf' }));
    await waitFor(() => expect(assign).toHaveBeenCalledWith('https://id.frameleaf.cloud/auth?state=fl-state'));
    expect(startFrameleafSignIn).toHaveBeenCalledWith({
      oAuthConfigDto: { redirectUri: 'https://photos.example.test/auth/login' },
    });
    vi.unstubAllGlobals();

    // back from Frameleaf: the callback carries the state recorded above
    vi.stubGlobal('location', {
      ...location,
      href: 'https://photos.example.test/auth/login?code=abc&state=fl-state',
      search: '?code=abc&state=fl-state',
    });
    vi.mocked(oauth.isCallback).mockReturnValue(true);
    vi.mocked(finishFrameleafSignIn).mockResolvedValue({ ...forced, shouldChangePassword: false } as never);
    render(Page, { data: relay() } as never);
    await waitFor(() =>
      expect(finishFrameleafSignIn).toHaveBeenCalledWith({
        oAuthCallbackDto: { url: 'https://photos.example.test/auth/login?code=abc&state=fl-state', rememberMe: true },
      }),
    );
    expect(oauth.login).not.toHaveBeenCalled();
    vi.unstubAllGlobals();
  });

  it.each([false, true])(
    'checks the local password before entry when the initial status check fails: %s',
    async (statusFailed) => {
      localStorage.setItem(
        'frameleaf.auth.frameleafRequest.paired',
        JSON.stringify({ purpose: 'sign-in', expiresAt: Date.now() + 60_000 }),
      );
      vi.stubGlobal('location', {
        ...location,
        href: 'https://photos.example.test/auth/login?code=abc&state=paired',
        search: '?code=abc&state=paired',
      });
      vi.mocked(oauth.isCallback).mockReturnValue(true);
      vi.mocked(finishFrameleafSignIn).mockResolvedValue({
        ...forced,
        isAdmin: true,
        shouldChangePassword: false,
      } as LoginResponseDto);
      if (statusFailed) {
        vi.mocked(getAuthStatus).mockRejectedValueOnce(new Error('Temporarily unavailable'));
      } else {
        vi.mocked(getAuthStatus).mockResolvedValueOnce({ localPasswordRequired: true } as Awaited<
          ReturnType<typeof getAuthStatus>
        >);
      }

      render(Page, { data: relay() } as never);
      await waitFor(() => expect(goto).toHaveBeenCalledWith('/auth/change-password?local=1', { invalidateAll: true }));
    },
  );
});

describe('Sign in with Frameleaf from a home address (FL-167)', () => {
  const LAN = 'https://192-168-1-10.u225vlzhsdlhwh4l.frameleaf.net:2443';
  const RELAY = 'https://r.u225vlzhsdlhwh4l.frameleaf.net';
  const at = (href: string, assign = vi.fn()) => {
    const url = new URL(href);
    vi.stubGlobal('location', {
      ...location,
      assign,
      href,
      origin: url.origin,
      pathname: url.pathname,
      search: url.search,
      hash: url.hash,
    });
    return assign;
  };
  const home = () => {
    const pageData = data(false);
    pageData.publicConfig.frameleafCloud.signIn = { buttonText: 'Sign in with Frameleaf', showOnLocalLogin: true };
    pageData.publicConfig.frameleaf = { ...frameleafOff, signInAvailable: true, via: 'lan', signInOrigin: RELAY };
    return pageData;
  };
  const remote = () => {
    const pageData = data(false);
    pageData.publicConfig.frameleaf = { ...frameleafOff, signInAvailable: true, signInRequired: true, via: 'relay' };
    return pageData;
  };

  it('signs in on the public address and comes back to the home address with a tagged session', async () => {
    // 1. on the home address: off to the public address, with where to come back to
    let assign = at(`${LAN}/auth/login`);
    render(Page, { data: home() } as never);
    await fireEvent.click(await screen.findByRole('button', { name: 'Sign in with Frameleaf' }));
    const bounced = new URL(assign.mock.calls[0][0] as string);
    const nonce = bounced.searchParams.get('frameleafNonce')!;
    expect(bounced.origin + bounced.pathname).toBe(`${RELAY}/auth/login`);
    expect(bounced.searchParams.get('frameleafReturn')).toBe(LAN);
    expect(bounced.searchParams.get('frameleafRemember')).toBe('1');
    expect(nonce).toMatch(/^[\w-]{16,64}$/);
    expect(startFrameleafSignIn).not.toHaveBeenCalled();
    vi.unstubAllGlobals();

    // 2. on the public address: straight on to Frameleaf, remembering the home address
    assign = at(
      `${RELAY}/auth/login?frameleafReturn=${encodeURIComponent(LAN)}&frameleafNonce=${nonce}&frameleafRemember=1`,
    );
    vi.mocked(startFrameleafSignIn).mockResolvedValue({ url: 'https://id.frameleaf.cloud/auth?state=bounce' });
    render(Page, { data: remote() } as never);
    await waitFor(() => expect(assign).toHaveBeenCalledWith('https://id.frameleaf.cloud/auth?state=bounce'));
    vi.unstubAllGlobals();

    // 3. back from Frameleaf on the public address: the session is handed to the home address
    assign = at(`${RELAY}/auth/login?code=abc&state=bounce`);
    vi.mocked(oauth.isCallback).mockReturnValue(true);
    vi.mocked(finishFrameleafSignIn).mockResolvedValue({ ...forced, shouldChangePassword: false } as never);
    vi.mocked(createFrameleafHandoff).mockResolvedValue({
      code: 'one-time',
      expiresAt: new Date().toISOString(),
      url: `${LAN}/auth/login#frameleafHandoff=one-time`,
    });
    render(Page, { data: remote() } as never);
    await waitFor(() =>
      expect(assign).toHaveBeenCalledWith(`${LAN}/auth/login#frameleafHandoff=one-time&frameleafNonce=${nonce}`),
    );
    expect(createFrameleafHandoff).toHaveBeenCalledWith({ frameleafHandoffCreateDto: { returnTo: LAN } });
    expect(goto).not.toHaveBeenCalled();
    vi.unstubAllGlobals();

    // 4. on the home address: the code signs in here, once
    vi.mocked(oauth.isCallback).mockReturnValue(false);
    at(`${LAN}/auth/login#frameleafHandoff=one-time&frameleafNonce=${nonce}`);
    vi.mocked(redeemFrameleafHandoff).mockResolvedValue({ ...forced, shouldChangePassword: false } as never);
    render(Page, { data: home() } as never);
    await waitFor(() =>
      expect(redeemFrameleafHandoff).toHaveBeenCalledWith({
        frameleafHandoffRedeemDto: { code: 'one-time', rememberMe: true },
      }),
    );
    await waitFor(() => expect(goto).toHaveBeenCalled());
    vi.unstubAllGlobals();
  });

  it('never redeems a code this tab did not ask for (login CSRF)', async () => {
    sessionStorage.clear();
    at(`${LAN}/auth/login#frameleafHandoff=attackers-code&frameleafNonce=${'a'.repeat(32)}`);
    render(Page, { data: home() } as never);
    await screen.findByRole('button', { name: 'Sign in with Frameleaf' });
    expect(redeemFrameleafHandoff).not.toHaveBeenCalled();
    vi.unstubAllGlobals();
  });

  it('never bounces to a return address that is not https', async () => {
    const assign = at(`${RELAY}/auth/login?frameleafReturn=${encodeURIComponent('javascript:alert(1)')}`);
    render(Page, { data: remote() } as never);
    await screen.findByRole('button', { name: 'Sign in with Frameleaf' });
    expect(startFrameleafSignIn).not.toHaveBeenCalled();
    expect(assign).not.toHaveBeenCalled();
    vi.unstubAllGlobals();
  });

  it('stays signed in on the public address when the home address is refused', async () => {
    at(`${RELAY}/auth/login?code=abc&state=refused`);
    localStorage.setItem(
      'frameleaf.auth.frameleafRequest.refused',
      JSON.stringify({
        purpose: 'sign-in',
        expiresAt: Date.now() + 60_000,
        returnTo: 'https://evil.example.com',
        nonce: 'n'.repeat(32),
      }),
    );
    vi.mocked(oauth.isCallback).mockReturnValue(true);
    vi.mocked(finishFrameleafSignIn).mockResolvedValue({ ...forced, shouldChangePassword: false } as never);
    vi.mocked(createFrameleafHandoff).mockRejectedValue(
      new Error('This address is not one of this server’s home addresses'),
    );
    render(Page, { data: remote() } as never);
    await waitFor(() => expect(goto).toHaveBeenCalled());
    vi.unstubAllGlobals();
  });
});

describe('abandoned sign-in work', () => {
  it.each(['ready', 'password change', 'onboarding'] as const)(
    'does not navigate after a retired local %s login',
    async (kind) => {
      const pending = deferredPromise<LoginResponseDto>();
      vi.mocked(login).mockReturnValue(pending.promise);
      const view = render(Page, { data: data(false) } as never);
      await fireEvent.input(screen.getByLabelText('Email or username'), { target: { value: 'user@example.test' } });
      await fireEvent.input(screen.getByLabelText('Password'), { target: { value: 'secret' } });
      await fireEvent.click(screen.getByRole('button', { name: 'Sign in' }));
      view.unmount();
      pending.resolve({
        ...forced,
        shouldChangePassword: kind === 'password change',
        isOnboarded: kind !== 'onboarding',
      } as LoginResponseDto);
      await pending.promise;
      await tick();
      expect(goto).not.toHaveBeenCalled();
      expect(eventManager.emit).not.toHaveBeenCalled();
    },
  );

  it('does not navigate after an abandoned OAuth callback', async () => {
    const pending = deferredPromise<LoginResponseDto>();
    vi.mocked(oauth.isCallback).mockReturnValue(true);
    vi.mocked(oauth.login).mockReturnValue(pending.promise);
    const view = render(Page, { data: data(true) } as never);
    view.unmount();
    pending.resolve({ ...forced, shouldChangePassword: false } as LoginResponseDto);
    await pending.promise;
    await tick();
    expect(goto).not.toHaveBeenCalled();
    expect(eventManager.emit).not.toHaveBeenCalled();
  });

  it('keeps AuthLogin after its successful navigation unmounts the login page', async () => {
    const navigated = deferredPromise<void>();
    const user = { ...forced, shouldChangePassword: false } as LoginResponseDto;
    vi.mocked(login).mockResolvedValue(user);
    vi.mocked(goto).mockReturnValue(navigated.promise);
    const view = render(Page, { data: data(false) } as never);
    await fireEvent.input(screen.getByLabelText('Email or username'), { target: { value: 'user@example.test' } });
    await fireEvent.input(screen.getByLabelText('Password'), { target: { value: 'secret' } });
    await fireEvent.click(screen.getByRole('button', { name: 'Sign in' }));
    await waitFor(() => expect(goto).toHaveBeenCalledOnce());
    view.unmount();
    navigated.resolve();
    await waitFor(() => expect(eventManager.emit).toHaveBeenCalledWith('AuthLogin', user));
  });
});

it('does not hand back a session after the Frameleaf callback view is abandoned', async () => {
  const pending = deferredPromise<LoginResponseDto>();
  localStorage.setItem(
    'frameleaf.auth.frameleafRequest.retired',
    JSON.stringify({
      purpose: 'sign-in',
      expiresAt: Date.now() + 60_000,
      returnTo: 'https://home.test',
      nonce: 'n'.repeat(32),
    }),
  );
  vi.stubGlobal('location', {
    ...location,
    href: 'http://localhost:3000/auth/login?code=abc&state=retired',
    search: '?code=abc&state=retired',
  });
  vi.mocked(oauth.isCallback).mockReturnValue(true);
  vi.mocked(finishFrameleafSignIn).mockReturnValue(pending.promise);
  try {
    const view = render(Page, { data: data(true) } as never);
    await waitFor(() => expect(finishFrameleafSignIn).toHaveBeenCalledOnce());
    view.unmount();
    pending.resolve({ ...forced, shouldChangePassword: false } as LoginResponseDto);
    await pending.promise;
    await tick();
    expect(createFrameleafHandoff).not.toHaveBeenCalled();
    expect(goto).not.toHaveBeenCalled();
  } finally {
    vi.unstubAllGlobals();
  }
});

it('does not navigate after an abandoned home-address handoff redemption', async () => {
  const pending = deferredPromise<LoginResponseDto>();
  const nonce = 'n'.repeat(32);
  sessionStorage.setItem('frameleaf.auth.handoffNonce', nonce);
  vi.stubGlobal('location', { ...location, hash: '#frameleafHandoff=code&frameleafNonce=' + nonce });
  vi.mocked(redeemFrameleafHandoff).mockReturnValue(pending.promise);
  try {
    const view = render(Page, { data: data(false) } as never);
    await waitFor(() => expect(redeemFrameleafHandoff).toHaveBeenCalledOnce());
    view.unmount();
    pending.resolve({ ...forced, shouldChangePassword: false } as LoginResponseDto);
    await pending.promise;
    await tick();
    expect(goto).not.toHaveBeenCalled();
    expect(eventManager.emit).not.toHaveBeenCalled();
  } finally {
    vi.unstubAllGlobals();
  }
});

it('does not clear a replacement sign-in continuation when an old callback fails', async () => {
  const pending = deferredPromise<LoginResponseDto>();
  vi.mocked(oauth.isCallback).mockReturnValue(true);
  vi.mocked(oauth.login).mockReturnValue(pending.promise);
  const view = render(Page, { data: data(true) } as never);
  view.unmount();
  setOAuthContinue('/albums?new-sign-in');
  pending.reject(new Error('Old callback failed'));
  await pending.promise.catch(() => {});
  await tick();
  expect(String(getOAuthContinue('/photos'))).toBe(new URL('/albums?new-sign-in', location.origin).href);
});

it('shows local browser callback setup guidance without leaving the login page', async () => {
  const message =
    'Set up remote access in Frameleaf Cloud settings, then sign in through this server’s public address.';
  vi.mocked(isHttpError).mockReturnValue(true);
  vi.mocked(startFrameleafSignIn).mockRejectedValue({ status: 400, data: { message } });
  const pageData = data(false);
  pageData.publicConfig.frameleaf.signInAvailable = true;
  pageData.publicConfig.frameleafCloud.signIn.showOnLocalLogin = true;
  render(Page, { data: pageData } as never);
  await fireEvent.click(screen.getByRole('button', { name: 'Sign in with Frameleaf' }));
  expect(await screen.findByRole('alert')).toHaveTextContent(message);
});

describe('Two-step sign-in (FL-831)', () => {
  const signedIn = { isAdmin: false, isOnboarded: true, shouldChangePassword: false } as LoginResponseDto;
  const challenge = { ...signedIn, accessToken: '', twoFactorRequired: true, twoFactorToken: 'challenge-token' };

  const signIn = async () => {
    vi.mocked(login).mockResolvedValue(challenge as never);
    render(Page, { data: data(false) } as never);
    await fireEvent.input(screen.getByLabelText('Email or username'), { target: { value: 'taylor@example.test' } });
    await fireEvent.input(screen.getByLabelText('Password'), { target: { value: 'secret' } });
    await fireEvent.click(screen.getByRole('button', { name: 'Sign in' }));
    return screen.findByRole('heading', { level: 1, name: en.frameleaf_two_step_code_title });
  };

  it('asks for the code after the password, then signs in and trusts the browser when ticked', async () => {
    vi.mocked(loginTwoFactor).mockResolvedValue(signedIn);
    await signIn();
    expect(login).toHaveBeenCalledWith({
      loginCredentialDto: {
        email: 'taylor@example.test',
        password: 'secret',
        rememberMe: true,
        twoFactor: true,
        capabilities: ['password_change'],
      },
    });
    expect(screen.getByText('taylor@example.test')).toBeInTheDocument();

    const field = screen.getByLabelText(en.frameleaf_two_step_code_label);
    expect(field).toHaveAttribute('autocomplete', 'one-time-code');
    expect(field).toHaveAttribute('inputmode', 'numeric');
    const continueButton = screen.getByRole('button', { name: en.frameleaf_two_step_continue });
    expect(continueButton).toBeDisabled();
    // No length limit on the field: a spaced paste is cleaned, not cut short
    expect(field).not.toHaveAttribute('maxlength');
    await fireEvent.input(field, { target: { value: '1 2 3 4 5 6' } });
    expect(field).toHaveValue('123456');
    // A pasted code keeps its digits only
    await fireEvent.input(field, { target: { value: ' 123-456 ' } });
    expect(field).toHaveValue('123456');
    await fireEvent.click(screen.getByRole('checkbox', { name: /Trust this browser for 30 days/ }));
    await fireEvent.click(continueButton);

    await waitFor(() =>
      expect(loginTwoFactor).toHaveBeenCalledWith({
        loginTwoFactorDto: { twoFactorToken: 'challenge-token', code: '123456', trustDevice: true },
      }),
    );
    await waitFor(() => expect(goto).toHaveBeenCalledWith('/photos', { invalidateAll: true }));
    expect(eventManager.emit).toHaveBeenCalledWith('AuthLogin', signedIn);
  });

  it('says a wrong code inline with the tries left, and the wait when signing in pauses', async () => {
    vi.mocked(isHttpError).mockReturnValue(true);
    vi.mocked(loginTwoFactor)
      .mockRejectedValueOnce({ status: 401, data: { message: 'That code didn’t work.' } })
      .mockRejectedValueOnce({ status: 429, data: { message: 'Too many requests.', retryAfter: 530 } });
    await signIn();

    const field = screen.getByLabelText(en.frameleaf_two_step_code_label);
    await fireEvent.input(field, { target: { value: '000000' } });
    await fireEvent.click(screen.getByRole('button', { name: en.frameleaf_two_step_continue }));
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent(en.frameleaf_two_step_wrong);
    expect(alert).toHaveTextContent('4 more tries, then signing in pauses for 10 minutes.');

    await fireEvent.input(screen.getByLabelText(en.frameleaf_two_step_code_label), { target: { value: '000000' } });
    await fireEvent.click(screen.getByRole('button', { name: en.frameleaf_two_step_continue }));
    expect(
      await screen.findByRole('heading', { level: 1, name: en.frameleaf_two_step_locked_title }),
    ).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Sign in again in 9 minutes' })).toBeDisabled();
  });

  it('takes a recovery code, and after the last one offers to make new codes', async () => {
    vi.mocked(loginTwoFactor).mockResolvedValue(signedIn);
    vi.mocked(getAuthStatus).mockResolvedValue({ twoFactorEnabled: true, recoveryCodesRemaining: 0 } as never);
    await signIn();

    await fireEvent.click(screen.getByRole('button', { name: en.frameleaf_two_step_use_recovery }));
    const field = screen.getByLabelText(en.frameleaf_two_step_recovery_label);
    // A line pasted from the downloaded codes file keeps the code, not its number
    await fireEvent.input(field, { target: { value: '1. aaaaa-bbbbb' } });
    expect(field).toHaveValue('aaaaa-bbbbb');
    await fireEvent.input(field, { target: { value: 'H7K2MXQ4RT' } });
    expect(field).toHaveValue('h7k2m-xq4rt');
    await fireEvent.click(screen.getByRole('button', { name: en.frameleaf_two_step_continue }));

    await waitFor(() =>
      expect(loginTwoFactor).toHaveBeenCalledWith({
        loginTwoFactorDto: { twoFactorToken: 'challenge-token', recoveryCode: 'h7k2m-xq4rt', trustDevice: false },
      }),
    );
    expect(
      await screen.findByRole('heading', { level: 1, name: en.frameleaf_two_step_last_title }),
    ).toBeInTheDocument();
    await fireEvent.click(screen.getByRole('button', { name: en.frameleaf_two_step_last_make }));
    await waitFor(() =>
      expect(goto).toHaveBeenCalledWith('/user-settings?area=privacy&section=two-step&show=new-codes', {
        invalidateAll: true,
      }),
    );
  });

  it('sends an expired sign-in back to the password, keeping the email', async () => {
    vi.mocked(isHttpError).mockReturnValue(true);
    vi.mocked(loginTwoFactor).mockRejectedValue({
      status: 401,
      data: { message: 'This sign-in expired. Enter your password again.' },
    });
    await signIn();
    await fireEvent.input(screen.getByLabelText(en.frameleaf_two_step_code_label), { target: { value: '123456' } });
    await fireEvent.click(screen.getByRole('button', { name: en.frameleaf_two_step_continue }));
    expect(
      await screen.findByRole('heading', { level: 1, name: en.frameleaf_two_step_expired_title }),
    ).toBeInTheDocument();
    await fireEvent.click(screen.getByRole('button', { name: en.frameleaf_two_step_expired_action }));
    expect(await screen.findByLabelText('Email or username')).toHaveValue('taylor@example.test');
    expect(screen.getByLabelText('Password')).toHaveValue('');
  });

  it('signs in with a username without an @ sign (FL-790)', async () => {
    vi.mocked(login).mockResolvedValue({
      userId: 'child-1',
      userEmail: '',
      name: 'Sam',
      shouldChangePassword: false,
      isAdmin: false,
      isOnboarded: true,
    } as never);
    render(Page, { data: data(false) } as never);
    const input = screen.getByLabelText('Email or username');
    expect(input).toHaveAttribute('type', 'text');
    await fireEvent.input(input, { target: { value: 'sam' } });
    await fireEvent.input(screen.getByLabelText('Password'), { target: { value: 'correct horse battery' } });
    await fireEvent.click(screen.getByRole('button', { name: 'Sign in' }));
    await waitFor(() =>
      expect(login).toHaveBeenCalledWith({
        loginCredentialDto: expect.objectContaining({ email: 'sam', password: 'correct horse battery' }),
      }),
    );
  });
});

describe('Request an account (FL-876)', () => {
  const config = serverConfigManager.value as { accountRequests?: boolean };
  afterEach(() => {
    delete config.accountRequests;
  });

  it('is not offered while the server is not taking requests', () => {
    render(Page, { data: data(false) } as never);
    expect(screen.queryByRole('link', { name: en.frameleaf_account_request_link })).not.toBeInTheDocument();
    expect(screen.queryByText(en.frameleaf_account_request_new_here)).not.toBeInTheDocument();
  });

  it('links to the request form when an administrator allows it', () => {
    config.accountRequests = true;
    render(Page, { data: data(false) } as never);
    expect(screen.getByText(en.frameleaf_account_request_new_here)).toBeInTheDocument();
    expect(screen.getByRole('link', { name: en.frameleaf_account_request_link })).toHaveAttribute(
      'href',
      '/auth/request-account',
    );
  });
});
