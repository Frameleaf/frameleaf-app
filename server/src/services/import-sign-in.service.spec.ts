import { BadRequestException, NotFoundException } from '@nestjs/common';
import type { Mock } from 'vitest';
import {
  RemoteSourceError,
  registerRemoteSource,
  unregisterRemoteSource,
} from 'src/import-connectors/remote-source.js';
import { ImportSignInService } from 'src/services/import-sign-in.service.js';
import { readImportCredentials, sealImportCredentials } from 'src/utils/import-connector.js';
import { authStub } from 'test/fixtures/auth.stub.js';

const connectionId = '0195e2a0-0000-7000-8000-0000000000c1';
const ownerId = authStub.user1.user.id;
const seal = {
  crypto: { serverKeyedHash: vi.fn().mockResolvedValue('keyed-hash') },
  config: { getEnv: () => ({ frameleafCloud: { identityDir: '/identity' } }) },
};
const ready = (id: string | null = null) => ({
  state: 'ready',
  connectionId: id,
  tokens: { accessToken: 'access-secret', expiresInSec: 14_400, refreshToken: 'refresh-secret' },
});

describe(ImportSignInService.name, () => {
  let sut: ImportSignInService;
  let repository: Record<string, any>;
  let broker: Record<string, any>;
  let revoke: Mock<(credentials: Record<string, unknown>) => Promise<void>>;

  beforeEach(() => {
    repository = { create: vi.fn(), update: vi.fn(), get: vi.fn(), addRoots: vi.fn() };
    broker = {
      availability: vi.fn(),
      start: vi.fn(),
      finish: vi.fn(),
      startPick: vi.fn(),
      finishPick: vi.fn(),
    };
    revoke = vi.fn<(credentials: Record<string, unknown>) => Promise<void>>().mockResolvedValue(undefined);
    sut = new ImportSignInService(
      { setContext: vi.fn(), log: vi.fn(), warn: vi.fn() } as never,
      repository as never,
      { ...seal.crypto, randomUUID: () => connectionId } as never,
      seal.config as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
    );
    (sut as unknown as { broker: unknown }).broker = broker;
    registerRemoteSource({
      provider: 'dropbox',
      credentials: () => {
        throw new RemoteSourceError('Connect Dropbox by signing in');
      },
      open: () => ({}) as never,
      revoke,
      signIn: {
        service: 'dropbox',
        label: 'Dropbox',
        account: () => Promise.resolve({ id: 'dbid:sam', name: 'Sam' }),
      },
    });
  });

  afterEach(() => {
    unregisterRemoteSource('dropbox');
    unregisterRemoteSource('google-drive');
  });

  const pickAccessToken = vi.fn().mockResolvedValue('picker-access');
  const registerGoogle = () =>
    registerRemoteSource({
      provider: 'google-drive',
      credentials: () => ({}),
      open: () => ({}) as never,
      signIn: {
        service: 'google-drive',
        label: 'Google Drive',
        account: () => Promise.resolve({ id: 'perm-1', name: 'Sam' }),
        pick: { accessToken: pickAccessToken },
      },
    });

  it('says whether a provider is chosen in its own picker', async () => {
    broker.availability.mockResolvedValue({ available: true, reason: null });
    await expect(sut.availability('dropbox')).resolves.toEqual({
      available: true,
      reason: null,
      picks: false,
      picker: null,
    });
    registerGoogle();
    await expect(sut.availability('google-drive')).resolves.toEqual({
      available: true,
      reason: null,
      picks: true,
      picker: null,
    });
  });

  describe('choosing in the provider’s own window (FL-974)', () => {
    const roots = ['folder-a'];
    const owned = async () => ({
      id: connectionId,
      ownerId,
      provider: 'google-drive',
      roots: [...roots],
      sealedCredentials: await sealImportCredentials(seal as never, connectionId, {
        refreshToken: 'refresh-secret',
        accountId: 'perm-1',
      }),
    });

    beforeEach(() => registerGoogle());

    it('starts Cloud’s picker with a current access token and answers no token', async () => {
      repository.get.mockResolvedValue(await owned());
      broker.startPick.mockResolvedValue({
        pickerUrl: 'https://api.example/v1/provider-sign-in/pick/x?key=k',
        expiresAt: '2026-12-05T00:10:00.000Z',
        pickToken: 'sealed',
      });
      const answer = await sut.startPick(authStub.user1, 'google-drive', { connectionId });
      expect(answer.pickToken).toBe('sealed');
      expect(JSON.stringify(answer)).not.toContain('picker-access');
      expect(pickAccessToken).toHaveBeenCalledWith(
        { refreshToken: 'refresh-secret', accountId: 'perm-1' },
        expect.objectContaining({ renewCredentials: expect.any(Function) }),
      );
      expect(broker.startPick).toHaveBeenCalledWith('google-drive', {
        userId: ownerId,
        connectionId,
        accessToken: 'picker-access',
      });
    });

    it('refuses a provider without a picker and someone else’s connection', async () => {
      await expect(sut.startPick(authStub.user1, 'dropbox', { connectionId })).rejects.toBeInstanceOf(
        BadRequestException,
      );
      repository.get.mockResolvedValue(undefined);
      await expect(sut.startPick(authStub.user1, 'google-drive', { connectionId })).rejects.toBeInstanceOf(
        NotFoundException,
      );
      expect(broker.startPick).not.toHaveBeenCalled();
    });

    it('passes on why the picker could not start', async () => {
      repository.get.mockResolvedValue(await owned());
      broker.startPick.mockRejectedValue(new RemoteSourceError('Frameleaf Cloud does not offer choosing yet.'));
      await expect(sut.startPick(authStub.user1, 'google-drive', { connectionId })).rejects.toThrow(
        'does not offer choosing',
      );
    });

    it('changes nothing while the person is still choosing, or after they cancelled', async () => {
      for (const state of ['pending', 'cancelled', 'expired']) {
        broker.finishPick.mockResolvedValueOnce({ state });
        await expect(sut.completePick(authStub.user1, 'google-drive', { pickToken: 't' })).resolves.toEqual({
          state,
          connectionId: null,
          added: 0,
        });
      }
      expect(repository.addRoots).not.toHaveBeenCalled();
    });

    const picked = (items: Array<{ id: string; name: string; mimeType: string }>) =>
      broker.finishPick.mockImplementation(
        async (_service: string, _user: string, _token: string, ready: (id: string) => Promise<void>) => {
          await ready(connectionId);
          return { state: 'picked', connectionId, items };
        },
      );

    it('adds what was picked to the connection in one step', async () => {
      repository.get.mockResolvedValue(await owned());
      repository.addRoots.mockResolvedValue(2);
      picked([
        { id: 'folder-a', name: 'Old', mimeType: 'application/vnd.google-apps.folder' },
        { id: 'folder-b', name: 'New', mimeType: 'application/vnd.google-apps.folder' },
        { id: 'file-c', name: 'IMG.jpg', mimeType: 'image/jpeg' },
      ]);
      await expect(sut.completePick(authStub.user1, 'google-drive', { pickToken: 't' })).resolves.toEqual({
        state: 'picked',
        connectionId,
        added: 2,
      });
      expect(repository.addRoots).toHaveBeenCalledWith(connectionId, ownerId, ['folder-a', 'folder-b', 'file-c'], 1000);
    });

    it('says so when the connection would hold too many', async () => {
      repository.get.mockResolvedValue(await owned());
      repository.addRoots.mockResolvedValue(null);
      picked([{ id: 'file-c', name: 'IMG.jpg', mimeType: 'image/jpeg' }]);
      await expect(sut.completePick(authStub.user1, 'google-drive', { pickToken: 't' })).rejects.toThrow(
        'nothing was added',
      );
    });

    it('checks the connection is still the person’s before Cloud hands the pick over', async () => {
      repository.get.mockResolvedValue(undefined);
      picked([{ id: 'folder-b', name: 'New', mimeType: 'application/vnd.google-apps.folder' }]);
      await expect(sut.completePick(authStub.user1, 'google-drive', { pickToken: 't' })).rejects.toBeInstanceOf(
        NotFoundException,
      );
      expect(repository.addRoots).not.toHaveBeenCalled();
    });
  });

  const complete = () => sut.complete(authStub.user1, 'dropbox', { signInToken: 't', roots: [], dailyCheck: false });

  it('refuses a provider that does not sign in', async () => {
    await expect(sut.start(authStub.user1, 'webdav', {})).rejects.toBeInstanceOf(BadRequestException);
  });

  it('passes on the link-first message for an unlinked server', async () => {
    broker.start.mockRejectedValue(
      new RemoteSourceError('Link this server to a Frameleaf account first, then sign in.'),
    );
    await expect(sut.start(authStub.user1, 'dropbox', {})).rejects.toThrow('Link this server');
  });

  it('does not start a sign-in for someone else’s connection', async () => {
    repository.get.mockResolvedValue(undefined);
    await expect(sut.start(authStub.user1, 'dropbox', { connectionId })).rejects.toBeInstanceOf(NotFoundException);
    expect(broker.start).not.toHaveBeenCalled();
  });

  it('answers a sign-in still waiting without creating anything', async () => {
    broker.finish.mockResolvedValue({ state: 'pending' });
    await expect(complete()).resolves.toEqual({ state: 'pending', connectionId: null });
    expect(repository.create).not.toHaveBeenCalled();
  });

  it('creates a connection with the token sealed and none in the answer', async () => {
    broker.finish.mockResolvedValue(ready());
    const answer = await complete();
    expect(answer).toEqual({ state: 'connected', connectionId });
    const created = repository.create.mock.calls[0][0];
    expect(created.displayName).toBe('Dropbox (Sam)');
    expect(created.sealedCredentials.toString('latin1')).not.toContain('refresh-secret');
    await expect(
      readImportCredentials(seal as never, { id: connectionId, sealedCredentials: created.sealedCredentials }),
    ).resolves.toEqual({ refreshToken: 'refresh-secret', accountId: 'dbid:sam', accountName: 'Sam' });
    expect(JSON.stringify(answer)).not.toContain('secret');
  });

  it('signs an existing connection in again', async () => {
    const sealedCredentials = await sealImportCredentials(seal as never, connectionId, { accountId: 'dbid:sam' });
    repository.get.mockResolvedValue({ id: connectionId, ownerId, provider: 'dropbox', sealedCredentials });
    broker.finish.mockResolvedValue(ready(connectionId));
    await expect(complete()).resolves.toEqual({ state: 'connected', connectionId });
    expect(repository.update).toHaveBeenCalledWith(connectionId, { sealedCredentials: expect.any(Buffer) });
    expect(repository.create).not.toHaveBeenCalled();
  });

  it('refuses a different account and gives the new access back', async () => {
    const sealedCredentials = await sealImportCredentials(seal as never, connectionId, { accountId: 'dbid:other' });
    repository.get.mockResolvedValue({ id: connectionId, ownerId, provider: 'dropbox', sealedCredentials });
    broker.finish.mockResolvedValue(ready(connectionId));
    await expect(complete()).rejects.toThrow('different Dropbox account');
    expect(repository.update).not.toHaveBeenCalled();
    expect(revoke).toHaveBeenCalledTimes(1);
  });
});
