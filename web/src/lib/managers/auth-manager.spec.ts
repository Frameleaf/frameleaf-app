import { goto } from '$app/navigation';
import { sdkMock } from '$lib/__mocks__/sdk.mock';
import { forgetOtherAccountsEagleImports } from '$lib/frameleaf/eagle/eagle-import-record';
import { clearPrivateBrowserState } from '$lib/frameleaf/private-browser-state';
import { authManager } from '$lib/managers/auth-manager.svelte';
import { eventManager } from '$lib/managers/event-manager.svelte';

vi.mock('$app/navigation', () => ({ goto: vi.fn().mockResolvedValue(undefined) }));
vi.mock('$lib/frameleaf/eagle/eagle-import-record', () => ({
  forgetOtherAccountsEagleImports: vi.fn().mockResolvedValue(undefined),
}));

class FakeHttpError extends Error {
  constructor(
    readonly status: number,
    readonly data: unknown = {},
  ) {
    super(`HTTP ${status}`);
  }
}

/** FL-1771: a sign-out the server could not complete is not shown as done. */
describe('authManager.logout', () => {
  const user = { id: 'user-1', name: 'Ada', email: 'ada@example.test' };

  beforeEach(() => {
    vi.resetAllMocks();
    vi.mocked(goto).mockResolvedValue(undefined);
    sdkMock.isHttpError.mockImplementation((error: unknown) => error instanceof FakeHttpError);
    vi.spyOn(console, 'error').mockImplementation(() => {});
    authManager.reset();
    authManager.setUser(user as never);
    // signed in means a user and their preferences
    authManager.setPreferences({} as never);
  });

  it('signs out and goes to the sign-in page when the server ends the session', async () => {
    sdkMock.logout.mockResolvedValue({ successful: true, redirectUri: '/auth/login' } as never);
    const emit = vi.spyOn(eventManager, 'emit');

    await expect(authManager.logout()).resolves.toBe(true);

    expect(authManager.authenticated).toBe(false);
    expect(emit).toHaveBeenCalledWith('AuthLogout');
    expect(goto).toHaveBeenCalledWith('/auth/login');
  });

  it.each([
    ['an expired session', new FakeHttpError(401)],
    ['a session remote access refuses', new FakeHttpError(403, { code: 'frameleaf_sign_in_required' })],
  ])('signs out here after %s', async (_name, error) => {
    sdkMock.logout.mockRejectedValue(error);
    localStorage.setItem('frameleaf-frame-token', 'secret');

    await expect(authManager.logout()).resolves.toBe(true);
    // FL-858: nobody signed out, so a frame paired in this browser stays paired
    expect(localStorage.getItem('frameleaf-frame-token')).toBe('secret');
    localStorage.removeItem('frameleaf-frame-token');

    expect(authManager.authenticated).toBe(false);
    expect(sdkMock.logout).toHaveBeenCalledTimes(1);
  });

  it('retries once, then stays signed in when the session could not be ended', async () => {
    sdkMock.logout.mockRejectedValue(new TypeError('Failed to fetch'));
    const emit = vi.spyOn(eventManager, 'emit');

    await expect(authManager.logout()).resolves.toBe(false);

    expect(sdkMock.logout).toHaveBeenCalledTimes(2);
    expect(authManager.authenticated).toBe(true);
    expect(emit).not.toHaveBeenCalledWith('AuthLogout');
    expect(goto).not.toHaveBeenCalled();
  });

  it('signs out when the retry succeeds', async () => {
    sdkMock.logout
      .mockRejectedValueOnce(new FakeHttpError(502))
      .mockResolvedValueOnce({ successful: true, redirectUri: '/auth/login' } as never);

    await expect(authManager.logout()).resolves.toBe(true);

    expect(authManager.authenticated).toBe(false);
  });
});

/** FL-1771: another account's Eagle import records are deleted once an account signs in. */
describe('authManager.refresh Eagle import records', () => {
  it("forgets other accounts' records for the account that signed in", async () => {
    vi.resetAllMocks();
    authManager.reset();
    const user = { id: 'user-2', name: 'Bo', email: 'bo@example.test', license: { activatedAt: 'x' } };
    sdkMock.getMyUser.mockResolvedValue(user as never);
    sdkMock.getMyPreferences.mockResolvedValue({
      privacy: { suppression: { personIds: [], tagIds: [], petIds: [] } },
    } as never);
    vi.mocked(forgetOtherAccountsEagleImports).mockResolvedValue(undefined);

    await authManager.refresh();

    expect(forgetOtherAccountsEagleImports).toHaveBeenCalledWith('user-2');
  });

  it.each([
    [{ supporter: false }, false],
    [{ supporter: true }, true],
    [undefined, true],
  ])('takes the supporter badge from the server answer %o (FL-1771)', async (features, purchased) => {
    vi.resetAllMocks();
    authManager.reset();
    sdkMock.getMyUser.mockResolvedValue({ id: 'user-3', name: 'Cy', email: 'cy@example.test' } as never);
    sdkMock.getMyPreferences.mockResolvedValue({
      privacy: { suppression: { personIds: [], tagIds: [], petIds: [] } },
    } as never);
    if (features) {
      sdkMock.getServerFeatures.mockResolvedValue(features as never);
    } else {
      sdkMock.getServerFeatures.mockRejectedValue(new Error('offline'));
    }
    await authManager.refresh();
    // the same account read again, with the supporter key now as the server says
    authManager.isPurchased = true;

    await authManager.refresh();

    expect(authManager.isPurchased).toBe(purchased);
  });
});

/** FL-146 (FL-77): an administrator's change to this account's preferences reaches open sessions live. */
describe('authManager.refreshPreferences', () => {
  const user = { id: 'user-1', name: 'Ada', email: 'ada@example.test' };
  const preferences = (memories: boolean) =>
    ({ memories: { enabled: memories }, privacy: { suppression: { personIds: [], tagIds: [], petIds: [] } } }) as never;

  beforeEach(() => {
    vi.resetAllMocks();
    authManager.reset();
    authManager.setUser(user as never);
    authManager.setPreferences(preferences(true));
  });

  it('reads the preferences again and says so', async () => {
    const emit = vi.spyOn(eventManager, 'emit');
    sdkMock.getMyPreferences.mockResolvedValue(preferences(false));

    await expect(authManager.refreshPreferences()).resolves.toBe(true);

    expect(authManager.preferences.memories.enabled).toBe(false);
    expect(emit).toHaveBeenCalledWith('UserPreferencesRemoteUpdate');
  });

  it('keeps what the session has when the read fails', async () => {
    sdkMock.getMyPreferences.mockRejectedValue(new Error('offline'));

    await expect(authManager.refreshPreferences()).resolves.toBe(false);

    expect(authManager.preferences.memories.enabled).toBe(true);
  });

  it.each(['reset', 'switch', 'relogin', 'private-clear'] as const)(
    'discards a preferences read after %s',
    async (change) => {
      let finish!: (value: never) => void;
      sdkMock.getMyPreferences.mockReturnValueOnce(
        new Promise((resolve) => {
          finish = resolve;
        }),
      );
      const emit = vi.spyOn(eventManager, 'emit');
      const pending = authManager.refreshPreferences();
      if (change === 'private-clear') {
        clearPrivateBrowserState();
      } else {
        authManager.reset();
        if (change !== 'reset') {
          authManager.setUser({ ...user, id: change === 'switch' ? 'user-2' : user.id } as never);
          authManager.setPreferences(preferences(true));
        }
      }
      finish(preferences(false));
      await pending;
      if (change === 'reset') {
        expect(() => authManager.preferences).toThrow('AuthManager.preferences is undefined');
      } else {
        expect(authManager.preferences.memories.enabled).toBe(true);
      }
      expect(emit).not.toHaveBeenCalledWith('UserPreferencesRemoteUpdate');
    },
  );

  it('does not restore a reset account from a late user/preferences read', async () => {
    let finish!: (value: never) => void;
    sdkMock.getMyUser.mockReturnValueOnce(
      new Promise((resolve) => {
        finish = resolve;
      }),
    );
    sdkMock.getMyPreferences.mockResolvedValue(preferences(false));
    sdkMock.getServerFeatures.mockResolvedValue({ supporter: true } as never);
    const emit = vi.spyOn(eventManager, 'emit');
    const pending = authManager.refresh();
    authManager.reset();
    finish(user as never);
    await pending;
    expect(authManager.authenticated).toBe(false);
    expect(sdkMock.getServerFeatures).not.toHaveBeenCalled();
    expect(emit).not.toHaveBeenCalledWith('AuthUserLoaded', expect.anything());
  });

  it('discards a late supporter response after reset, and announces the account only once', async () => {
    let finish!: (value: never) => void;
    let requested!: () => void;
    const started = new Promise<void>((resolve) => {
      requested = resolve;
    });
    sdkMock.getMyUser.mockResolvedValue(user as never);
    sdkMock.getMyPreferences.mockResolvedValue(preferences(false));
    sdkMock.getServerFeatures.mockImplementationOnce(() => {
      requested();
      return new Promise((resolve) => {
        finish = resolve;
      });
    });
    const emit = vi.spyOn(eventManager, 'emit');
    authManager.isPurchased = false;
    const pending = authManager.refresh();
    await started;
    authManager.reset();
    emit.mockClear();
    finish({ supporter: true } as never);
    await pending;
    expect(authManager.isPurchased).toBe(false);
    expect(emit).not.toHaveBeenCalledWith('AuthUserLoaded', expect.anything());
  });
});

/** FL-1798: a cold load reads the account once, however many loaders ask. */
describe('authManager.load', () => {
  const user = { id: 'user-1', name: 'Ada', email: 'ada@example.test', license: { activatedAt: 'x' } };
  const preferences = { revision: 'r1', privacy: { suppression: { personIds: [], tagIds: [], petIds: [] } } };
  let cookie: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    vi.resetAllMocks();
    authManager.reset();
    cookie = vi.spyOn(document, 'cookie', 'get').mockReturnValue('theme=dark; frameleaf_is_authenticated=true');
    sdkMock.getMyUser.mockResolvedValue(user as never);
    sdkMock.getMyPreferences.mockResolvedValue(preferences as never);
  });

  afterEach(() => cookie.mockRestore());

  it('shares one in-flight read between concurrent callers', async () => {
    const first = authManager.load();
    expect(authManager.load()).toBe(first);
    await Promise.all([first, authManager.load()]);
    expect(sdkMock.getMyUser).toHaveBeenCalledTimes(1);
    expect(sdkMock.getMyPreferences).toHaveBeenCalledTimes(1);
    expect(authManager.authenticated).toBe(true);
    await authManager.load();
    expect(sdkMock.getMyUser).toHaveBeenCalledTimes(1);
  });

  it('announces the account before a page can act on it', async () => {
    // Without a licence the read goes on to the server's features; `authenticated` is already true then,
    // so a later announcement would cancel what a page had started to load.
    sdkMock.getMyUser.mockResolvedValue({ ...user, license: null } as never);
    let finish!: (value: never) => void;
    sdkMock.getServerFeatures.mockReturnValueOnce(
      new Promise((resolve) => {
        finish = resolve;
      }),
    );
    const emit = vi.spyOn(eventManager, 'emit');
    const pending = authManager.load();
    await vi.waitFor(() => expect(sdkMock.getServerFeatures).toHaveBeenCalled());

    expect(authManager.authenticated).toBe(true);
    expect(emit).toHaveBeenCalledWith('AuthUserLoaded', expect.objectContaining({ id: user.id }));
    emit.mockClear();
    finish({ supporter: true } as never);
    await pending;
    expect(emit).not.toHaveBeenCalledWith('AuthUserLoaded', expect.anything());
    expect(authManager.isPurchased).toBe(true);
  });

  it('asks again after a failed read', async () => {
    sdkMock.getMyUser.mockRejectedValueOnce(new Error('offline'));
    await authManager.load();
    expect(authManager.authenticated).toBe(false);
    await authManager.load();
    expect(sdkMock.getMyUser).toHaveBeenCalledTimes(2);
    expect(authManager.authenticated).toBe(true);
  });

  it('does not join a read that a sign-out discarded', async () => {
    let finish!: (value: never) => void;
    sdkMock.getMyUser.mockReturnValueOnce(
      new Promise((resolve) => {
        finish = resolve;
      }),
    );
    const stale = authManager.load();
    authManager.reset();
    const next = authManager.load();
    expect(next).not.toBe(stale);
    finish(user as never);
    await Promise.all([stale, next]);
    expect(authManager.authenticated).toBe(true);
  });

  it('asks without a sign-in cookie for nothing', async () => {
    cookie.mockReturnValue('theme=dark');
    await authManager.load();
    expect(sdkMock.getMyUser).not.toHaveBeenCalled();
  });

  it('hands the preferences it just read to one reader, and not across a lock', async () => {
    await authManager.load();
    expect(authManager.takeFreshPreferences()?.revision).toBe('r1');
    expect(authManager.takeFreshPreferences()).toBeUndefined();

    await authManager.refresh();
    eventManager.emit('SessionLocked');
    expect(authManager.takeFreshPreferences()).toBeUndefined();

    await authManager.refresh();
    expect(authManager.takeFreshPreferences(-1)).toBeUndefined();
  });
});
