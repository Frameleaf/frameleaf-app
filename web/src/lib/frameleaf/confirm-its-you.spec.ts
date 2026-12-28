import { getPublicConfig } from '@frameleaf/sdk';
import { getOAuthContinue, rememberMePreference } from '$lib/frameleaf/auth-session-preference';
import { confirmFrameleaf } from '$lib/frameleaf/confirm';
import { offerProviderSignIn } from '$lib/frameleaf/confirm-its-you';
import { oauth } from '$lib/utils';

const auth = vi.hoisted(() => ({ user: { oauthId: 'provider-sub' } }));
vi.mock('@frameleaf/sdk', () => ({ getPublicConfig: vi.fn() }));
vi.mock('$lib/managers/auth-manager.svelte', () => ({ authManager: auth }));
vi.mock('$lib/frameleaf/confirm', () => ({ confirmFrameleaf: vi.fn() }));
vi.mock('$lib/utils', () => ({ oauth: { authorize: vi.fn() } }));

const config = (enabled = true, signInRequired = false) =>
  vi.mocked(getPublicConfig).mockResolvedValue({
    oauth: { enabled, buttonText: 'Sign in with Example' },
    frameleaf: { signInRequired },
  } as never);

describe('offerProviderSignIn', () => {
  const fallback = vi.fn();

  beforeEach(() => {
    vi.clearAllMocks();
    sessionStorage.clear();
    auth.user.oauthId = 'provider-sub';
    config();
    vi.mocked(confirmFrameleaf).mockResolvedValue(true);
    vi.mocked(oauth.authorize).mockResolvedValue(true);
  });

  it('asks the provider for a new sign-in on the login page, and comes back here', async () => {
    await offerProviderSignIn(fallback);
    expect(confirmFrameleaf).toHaveBeenCalledWith(expect.objectContaining({ confirmText: 'Sign in with Example' }));
    const [address, , reauthenticate] = vi.mocked(oauth.authorize).mock.calls[0];
    expect(address.href).toBe(new URL('/auth/login', location.origin).href);
    expect(reauthenticate).toBe(true);
    expect(String(getOAuthContinue('/photos'))).toBe(location.href);
    // whether this browser was to be remembered is not known here, so it is not
    expect(rememberMePreference()).toBe(false);
    expect(fallback).not.toHaveBeenCalled();
  });

  it('leaves nothing behind when it is dismissed or the provider cannot be reached', async () => {
    vi.mocked(confirmFrameleaf).mockResolvedValueOnce(false);
    await offerProviderSignIn(fallback);
    expect(oauth.authorize).not.toHaveBeenCalled();
    vi.mocked(oauth.authorize).mockResolvedValue(false);
    await offerProviderSignIn(fallback);
    expect(sessionStorage).toHaveLength(0);
    expect(fallback).not.toHaveBeenCalled();
  });

  it.each([
    ['the provider is off', () => config(false)],
    ['the server is reached away from home', () => config(true, true)],
    ['the account does not use the provider', () => void (auth.user.oauthId = '')],
    ['the settings cannot be read', () => vi.mocked(getPublicConfig).mockRejectedValue(new Error('Offline'))],
  ])('shows the caller’s own error when %s', async (_name, arrange) => {
    arrange();
    await offerProviderSignIn(fallback);
    expect(fallback).toHaveBeenCalledOnce();
    expect(confirmFrameleaf).not.toHaveBeenCalled();
  });
});
