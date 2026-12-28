import { beforeEach, describe, expect, it, vi } from 'vitest';

const binding = {
  serverId: 'server-a',
  userId: '11111111-1111-4111-8111-111111111111',
  origin: 'https://photos.example',
  credentialId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
};
let values: Record<string, unknown>;
let local: {
  setAccessLevel: ReturnType<typeof vi.fn>;
  get: ReturnType<typeof vi.fn>;
  set: ReturnType<typeof vi.fn>;
  remove: ReturnType<typeof vi.fn>;
};
beforeEach(() => {
  vi.resetModules();
  values = {};
  local = {
    setAccessLevel: vi.fn().mockResolvedValue(undefined),
    get: vi.fn(async (key: string) => ({
      [key]: structuredClone(values[key]),
    })),
    set: vi.fn(async (input: Record<string, unknown>) => {
      Object.assign(values, structuredClone(input));
    }),
    remove: vi.fn(async (key: string) => {
      delete values[key];
    }),
  };
  vi.stubGlobal('chrome', { storage: { local } });
});

describe('trusted connection storage', () => {
  it('moves the connection to its secure address with its access, collections and last choice (FL-2476)', async () => {
    const settings = await import('./settings');
    const plain = { ...binding, origin: 'http://192.168.1.10:2283' };
    const secure = {
      ...binding,
      origin: 'https://192-168-1-10.abc123.frameleaf.net:2443',
      credentialId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
    };
    await settings.saveConnection(plain, 'private-key', {
      method: 'sign-in',
      apiKeyId: 'access-1',
      grant: 'media',
    });
    await settings.rememberServer(plain.origin, 'Taylor');
    await settings.rememberCollection(plain.origin, 'album');

    expect(
      await settings.moveConnection(plain, { ...secure, serverId: 'other' }),
    ).toBe(false);
    expect(await settings.moveConnection(plain, secure)).toBe(true);
    await settings.rememberServer(secure.origin, 'Taylor');

    expect(await settings.accessFor(secure)).toEqual({
      token: 'private-key',
      method: 'sign-in',
      apiKeyId: 'access-1',
    });
    expect((await settings.connectionStatus())?.grant).toBe('media');
    expect(await settings.lastCollection(secure.origin)).toBe('album');
    expect((await settings.recentServers()).map((item) => item.origin)).toEqual(
      [secure.origin],
    );
  });
  it('restricts access before writing a key and returns no key to UI callers', async () => {
    const gate = Promise.withResolvers<void>();
    local.setAccessLevel.mockReturnValue(gate.promise);
    const settings = await import('./settings');
    const pending = settings.saveConnection(binding, 'private-key');
    expect(local.setAccessLevel).toHaveBeenCalledWith({
      accessLevel: 'TRUSTED_CONTEXTS',
    });
    expect(local.set).not.toHaveBeenCalled();
    gate.resolve();
    await pending;
    expect(JSON.stringify(await settings.connectionStatus())).not.toContain(
      'private-key',
    );
    expect(await settings.credentialFor(binding)).toBe('private-key');
  });
  it('does not hand a credential to a stale or different server/account binding', async () => {
    const settings = await import('./settings');
    await settings.saveConnection(binding, 'private-key');
    for (const change of [
      { serverId: 'other' },
      { userId: 'other' },
      { origin: 'https://other.example' },
      { credentialId: 'other' },
    ]) {
      await expect(
        settings.credentialFor({ ...binding, ...change }),
      ).rejects.toThrow();
    }
  });
  it('clears private cached catalog and the key on revocation, while keeping the destination identity', async () => {
    const settings = await import('./settings');
    await settings.saveConnection(binding, 'private-key');
    await settings.saveCatalog(binding, { albums: [], tags: [] });
    await settings.pauseConnection(binding);
    expect(await settings.connectionStatus()).toEqual({
      binding,
      status: 'needs-attention',
      catalog: null,
      method: 'key',
    });
    expect(JSON.stringify(values)).not.toContain('private-key');
    await expect(settings.credentialFor(binding)).rejects.toThrow();
  });
  it('does not let a late old read replace or pause a new connection', async () => {
    const settings = await import('./settings');
    await settings.saveConnection(binding, 'old-key');
    const next = {
      ...binding,
      credentialId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
    };
    await settings.saveConnection(next, 'new-key');
    await settings.saveCatalog(binding, { albums: [], tags: [] });
    await settings.pauseConnection(binding);
    expect(await settings.connectionStatus()).toEqual({
      binding: next,
      status: 'connected',
      catalog: null,
      method: 'key',
    });
    expect(await settings.credentialFor(next)).toBe('new-key');
  });
  it('reports malformed stored state without exposing it as a connection', async () => {
    const settings = await import('./settings');
    values.frameleafConnectionV1 = {
      version: 1,
      binding: {},
      status: 'connected',
      token: 'private-key',
      catalog: null,
    };
    await expect(settings.connectionStatus()).rejects.toThrow('Connect again');
    expect(local.set).not.toHaveBeenCalled();
  });
  it('disconnect removes local credentials and catalog together', async () => {
    const settings = await import('./settings');
    await settings.saveConnection(binding, 'private-key');
    await settings.disconnect();
    expect(await settings.connectionStatus()).toBeNull();
    expect(values).toEqual({});
  });

  it('keeps a connection saved before sign-in working, as a key connection (FL-655)', async () => {
    const settings = await import('./settings');
    // exactly what an earlier version stored
    values.frameleafConnectionV1 = {
      version: 1,
      binding,
      token: 'old-key',
      status: 'connected',
      catalog: null,
    };
    expect(await settings.connectionStatus()).toEqual(
      expect.objectContaining({ status: 'connected', method: 'key' }),
    );
    expect(await settings.credentialFor(binding)).toBe('old-key');
    // and its server is offered under Recently used without typing it again
    expect(await settings.recentServers()).toEqual([
      { origin: binding.origin, account: undefined, usedAt: 0 },
    ]);
  });
  it('remembers an access added by signing in, and pausing keeps how it was added (FL-655)', async () => {
    const settings = await import('./settings');
    await settings.saveConnection(binding, 'signed-in-key', {
      method: 'sign-in',
      apiKeyId: 'access-1',
    });
    expect(await settings.accessFor(binding)).toEqual({
      token: 'signed-in-key',
      method: 'sign-in',
      apiKeyId: 'access-1',
    });
    expect(JSON.stringify(await settings.connectionStatus())).not.toContain(
      'access-1',
    );
    await settings.pauseConnection(binding);
    expect(await settings.connectionStatus()).toEqual(
      expect.objectContaining({ status: 'needs-attention', method: 'sign-in' }),
    );
    // the paused key can't save, and isn't shown, but Sign out can still remove it on the server
    await expect(settings.credentialFor(binding)).rejects.toThrow();
    expect(JSON.stringify(await settings.connectionStatus())).not.toContain(
      'signed-in-key',
    );
    expect(await settings.accessFor(binding)).toEqual(
      expect.objectContaining({ token: 'signed-in-key', method: 'sign-in' }),
    );
  });
  it('remembers what an access was allowed; one from before that is saving only (FL-1427)', async () => {
    const settings = await import('./settings');
    await settings.saveConnection(binding, 'older-key', { method: 'sign-in' });
    expect(await settings.connectionStatus()).not.toHaveProperty('grant');

    await settings.saveConnection(binding, 'media-key', {
      method: 'sign-in',
      grant: 'media',
    });
    expect((await settings.connectionStatus())?.grant).toBe('media');
    await settings.pauseConnection(binding);
    expect((await settings.connectionStatus())?.grant).toBe('media');
  });

  it('lists recently used servers newest first, without duplicates (FL-655)', async () => {
    const settings = await import('./settings');
    vi.spyOn(Date, 'now')
      .mockReturnValueOnce(1000)
      .mockReturnValueOnce(2000)
      .mockReturnValueOnce(3000);
    await settings.rememberServer('https://a.example', 'Taylor');
    await settings.rememberServer('https://b.example', 'Taylor');
    await settings.rememberServer('https://a.example', 'Taylor');
    expect((await settings.recentServers()).map((item) => item.origin)).toEqual(
      ['https://a.example', 'https://b.example'],
    );
    expect(JSON.stringify(values.frameleafRecentServersV1)).not.toMatch(
      /key|token|password/i,
    );
  });
  it('remembers the last collection saved into for each server', async () => {
    const settings = await import('./settings');
    expect(await settings.lastCollection('https://a.example')).toBe('');
    await settings.rememberCollection('https://a.example', 'album-1');
    await settings.rememberCollection('https://b.example', 'album-2');
    await settings.rememberCollection('https://a.example', 'album-3');
    expect(await settings.lastCollection('https://a.example')).toBe('album-3');
    expect(await settings.lastCollection('https://b.example')).toBe('album-2');
  });
  it('keeps the last sign-in notice for the next popup (FL-655)', async () => {
    const settings = await import('./settings');
    await settings.setSignInNotice({
      kind: 'problem',
      problem: 'cancelled',
      origin: 'https://a.example',
    });
    expect(await settings.signInNotice()).toEqual({
      kind: 'problem',
      problem: 'cancelled',
      origin: 'https://a.example',
    });
    values.frameleafSignInNoticeV1 = {
      kind: 'problem',
      problem: 'nonsense',
      origin: 'x',
    };
    expect(await settings.signInNotice()).toBeNull();
    await settings.setSignInNotice(null);
    expect(values.frameleafSignInNoticeV1).toBeUndefined();
  });
});
