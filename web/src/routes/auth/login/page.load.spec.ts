import { recordOAuthRequest, restoreOAuthRequest, setOAuthContinue } from '$lib/frameleaf/auth-session-preference';
import { load } from './+page';

const auth = vi.hoisted(() => ({ authenticated: false, user: { id: 'admin-1' } }));
const onboarding = vi.hoisted(() => ({ read: vi.fn() }));
vi.mock('@frameleaf/sdk', () => ({
  getPublicConfig: vi.fn().mockResolvedValue({}),
  getUserOnboarding: onboarding.read,
}));
vi.mock('$lib/utils/i18n', () => ({ getFormatter: vi.fn().mockResolvedValue((key: string) => key) }));
vi.mock('$lib/managers/auth-manager.svelte', () => ({ authManager: auth }));
vi.mock('$lib/managers/server-config-manager.svelte', () => ({
  serverConfigManager: { value: { isInitialized: true } },
}));

const open = (query: string) =>
  load({ url: new URL(`/auth/login${query}`, location.origin), parent: vi.fn() } as never);
const at = (path: string) => new URL(path, location.origin).href;

describe('the sign-in page load (FL-80)', () => {
  beforeEach(() => {
    sessionStorage.clear();
    localStorage.clear();
    auth.authenticated = false;
    onboarding.read.mockReset().mockResolvedValue({ isOnboarded: true });
  });

  it('continues a signed-in visitor to the continue address', async () => {
    auth.authenticated = true;
    await expect(open('?continue=%2Falbums')).rejects.toMatchObject({ status: 307, location: at('/albums') });
  });

  it('leads someone who has not set up their account there, and keeps where they were going', async () => {
    auth.authenticated = true;
    onboarding.read.mockResolvedValue({ isOnboarded: false });
    await expect(open('')).rejects.toMatchObject({ status: 307, location: '/auth/onboarding' });
    await expect(open('?continue=%2Falbums')).rejects.toMatchObject({
      status: 307,
      location: '/auth/onboarding?continue=%2Falbums',
    });
  });

  it('continues a signed-in visitor when the account setup cannot be read', async () => {
    auth.authenticated = true;
    onboarding.read.mockRejectedValue(new Error('offline'));
    await expect(open('?continue=%2Falbums')).rejects.toMatchObject({ status: 307, location: at('/albums') });
  });

  it('continues a finished OAuth callback where its sign-in started, not to the library', async () => {
    // the callback address carries no `continue`; the sign-in kept it before leaving for the provider
    setOAuthContinue(at('/albums?from=share'));
    auth.authenticated = true;
    await expect(open('?code=abc&state=xyz')).rejects.toMatchObject({
      status: 307,
      location: at('/albums?from=share'),
    });
  });

  it('lets a signed-in person finish signing in again, once, when this browser asked for it', async () => {
    setOAuthContinue(at('/admin'));
    auth.authenticated = true;
    recordOAuthRequest('https://provider.test/authorize?state=again', undefined, true);
    recordOAuthRequest('https://provider.test/authorize?state=ordinary');
    await expect(open('?code=abc&state=again')).resolves.toMatchObject({ signedInUserId: 'admin-1' });
    await expect(open('?code=abc&state=ordinary')).rejects.toMatchObject({ status: 307 });
    // the callback page takes the record before it exchanges the code
    restoreOAuthRequest('/auth/login?code=abc&state=again');
    await expect(open('?code=abc&state=again')).rejects.toMatchObject({ status: 307, location: at('/admin') });
  });

  it('hands the stored continuation to the callback page', async () => {
    setOAuthContinue(at('/locked'));
    const data = (await open('?code=abc&state=xyz')) as { continueUrl: string | URL };
    expect(String(data.continueUrl)).toBe(at('/locked'));
  });

  it('never continues a callback to another site, whatever was stored', async () => {
    setOAuthContinue('https://outside.example.test/steal');
    auth.authenticated = true;
    await expect(open('?code=abc&state=xyz')).rejects.toMatchObject({ status: 307, location: at('/photos') });
  });

  it('ignores a stored continuation outside a callback', async () => {
    setOAuthContinue(at('/albums'));
    auth.authenticated = true;
    await expect(open('')).rejects.toMatchObject({ status: 307, location: at('/photos') });
  });
});
