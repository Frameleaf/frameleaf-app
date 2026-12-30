import { AlbumUserRole, AssetVisibility } from '@frameleaf/sdk';
import { modalManager } from '@frameleaf/ui';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { sdkMock } from '$lib/__mocks__/sdk.mock';
import {
  ensureLockedPin,
  mayAddToAlbums,
  prepareAlbumLock,
  undoAlbumLocks,
  undoLock,
  withPinIfAsked,
  withUnlockedSession,
} from '$lib/frameleaf/locked-access';
import { sessionAccess } from '$lib/frameleaf/session-access.svelte';
import { authManager } from '$lib/managers/auth-manager.svelte';
import { handleError } from '$lib/utils/handle-error';
import { albumFactory } from '@test-data/factories/album-factory';
import { assetFactory } from '@test-data/factories/asset-factory';
import { userAdminFactory } from '@test-data/factories/user-factory';

vi.mock('$app/navigation', async (original) => ({
  ...(await original<typeof import('$app/navigation')>()),
  invalidateAll: vi.fn(),
}));
vi.mock('$lib/utils/handle-error', async (original) => ({ ...(await original<object>()), handleError: vi.fn() }));

describe('locked access (FL-2107)', () => {
  const me = userAdminFactory.build();
  const show = vi.spyOn(modalManager, 'show');

  beforeEach(() => {
    vi.clearAllMocks();
    show.mockResolvedValue(undefined as never);
    sessionAccess.isElevated = true;
    authManager.setUser(me);
  });
  afterEach(() => {
    sessionAccess.isElevated = false;
    authManager.reset();
  });

  it('asks nothing of an account that has a PIN', async () => {
    sdkMock.getAuthStatus.mockResolvedValue({ pinCode: true } as never);
    await expect(ensureLockedPin()).resolves.toBe(true);
    expect(show).not.toHaveBeenCalled();
  });

  it('asks for a PIN when there is none, saying why, and goes on only once it is set', async () => {
    sdkMock.getAuthStatus.mockResolvedValue({ pinCode: false } as never);
    show.mockResolvedValueOnce(true as never);
    await expect(ensureLockedPin()).resolves.toBe(true);
    expect(show).toHaveBeenCalledWith(expect.anything(), { mode: 'create', reason: expect.any(String) });

    await expect(ensureLockedPin()).resolves.toBe(false);
  });

  it('says so, and answers no, when the account cannot be read', async () => {
    sdkMock.getAuthStatus.mockRejectedValue(new Error('offline'));
    await expect(ensureLockedPin()).resolves.toBe(false);
    expect(handleError).toHaveBeenCalled();
    expect(show).not.toHaveBeenCalled();
  });

  it('says so, and answers no, when the prompt cannot be shown', async () => {
    sdkMock.getAuthStatus.mockResolvedValue({ pinCode: false } as never);
    show.mockRejectedValueOnce(new Error('not loaded'));
    await expect(ensureLockedPin()).resolves.toBe(false);
    expect(handleError).toHaveBeenCalled();
  });

  it('asks for a PIN before photos join a locked album, and only then', async () => {
    sdkMock.getAuthStatus.mockResolvedValue({ pinCode: false } as never);
    sdkMock.getAlbumInfo.mockResolvedValue(albumFactory.build({ isLocked: false }));
    await expect(mayAddToAlbums(['open'])).resolves.toBe(true);
    expect(show).not.toHaveBeenCalled();

    const locked = (user: typeof me) =>
      albumFactory.build({ isLocked: true, albumUsers: [{ user, role: AlbumUserRole.Owner }] });
    // another person's locked album leaves this account's photos as they are
    sdkMock.getAlbumInfo.mockResolvedValueOnce(locked(userAdminFactory.build()));
    await expect(mayAddToAlbums(['theirs'])).resolves.toBe(true);
    expect(show).not.toHaveBeenCalled();

    // an album that cannot be read does not hide a locked one
    sdkMock.getAlbumInfo.mockRejectedValueOnce(new Error('gone')).mockResolvedValueOnce(locked(me));
    await expect(mayAddToAlbums(['gone', 'locked'])).resolves.toBe(false);
    expect(show).toHaveBeenCalledTimes(1);

    sdkMock.getAuthStatus.mockRejectedValue(new Error('offline'));
    await expect(mayAddToAlbums(['locked'])).resolves.toBe(true);
  });

  it('undoes a lock at once in an unlocked session, and asks for the PIN in a locked one', async () => {
    await undoLock(['a']);
    expect(sdkMock.unlockAssets).toHaveBeenCalledWith({ bulkIdsDto: { ids: ['a'] } });
    expect(show).not.toHaveBeenCalled();

    sessionAccess.isElevated = false;
    sdkMock.unlockAssets.mockClear();
    await expect(undoLock(['a'])).resolves.toBe(false);
    expect(show).toHaveBeenCalledTimes(1);
    expect(sdkMock.unlockAssets).not.toHaveBeenCalled();

    show.mockResolvedValueOnce(true as never);
    await expect(withUnlockedSession(() => Promise.resolve())).resolves.toBe(true);
  });

  describe('withPinIfAsked (FL-2512)', () => {
    const refusal = (message: string, status = 403) =>
      Object.assign(new Error('refused'), { status, data: { message } });
    beforeEach(() => {
      sdkMock.isHttpError.mockImplementation((error) => typeof (error as { status?: unknown })?.status === 'number');
    });

    it('asks for nothing when the server does not', async () => {
      await expect(withPinIfAsked(() => Promise.resolve())).resolves.toBe(true);
      expect(show).not.toHaveBeenCalled();
    });

    it('asks for the PIN when the server wants one, then does the work again', async () => {
      const work = vi
        .fn()
        .mockRejectedValueOnce(refusal('Unlock your session to share'))
        .mockResolvedValueOnce(undefined);
      show.mockResolvedValueOnce(true as never);
      await expect(withPinIfAsked(work)).resolves.toBe(true);
      expect(show).toHaveBeenCalledTimes(1);
      expect(work).toHaveBeenCalledTimes(2);
    });

    // The server says it in words only, so its own words are the test: change them there and this fails.
    it.each(['partner', 'shared-space'])('knows each refusal of the %s service that a PIN lifts', async (name) => {
      const source = await readFile(resolve('../server/src/services', `${name}.service.ts`), 'utf8');
      const refusals = [
        ...source.matchAll(
          /if \((?:pinRecord\.pinCode \|\| hasLockedItems|credentials\.pinCode)\) \{\s*throw new ForbiddenException\('([^']+)'\)/g,
        ),
      ].map(([, message]) => message);
      expect(refusals).toHaveLength(2);
      for (const message of refusals) {
        show.mockResolvedValueOnce(true as never);
        const work = vi.fn().mockRejectedValueOnce(refusal(message)).mockResolvedValueOnce(undefined);
        await expect(withPinIfAsked(work)).resolves.toBe(true);
      }
    });

    it('does nothing more when the person cancels', async () => {
      const work = vi.fn().mockRejectedValue(refusal('Unlock your session to share'));
      show.mockResolvedValueOnce(undefined as never);
      await expect(withPinIfAsked(work)).resolves.toBe(false);
      expect(work).toHaveBeenCalledTimes(1);
    });

    it('passes any other refusal on, without a prompt', async () => {
      const work = () => Promise.reject(refusal('Not allowed'));
      await expect(withPinIfAsked(work)).rejects.toThrow('refused');
      expect(show).not.toHaveBeenCalled();
    });
  });

  it('remembers only the photos that locking an album will lock', async () => {
    const mine = assetFactory.build({ ownerId: me.id, visibility: AssetVisibility.Timeline });
    const theirs = assetFactory.build({ ownerId: 'someone-else', visibility: AssetVisibility.Timeline });
    sdkMock.searchAssets.mockResolvedValue({ assets: { items: [mine, theirs], nextCursor: null } } as never);
    const album = albumFactory.build({ assetCount: 2 });
    await expect(prepareAlbumLock(album)).resolves.toEqual({ albumId: album.id, ids: [mine.id] });
    await expect(prepareAlbumLock({ ...album, assetCount: 5000 })).resolves.toBeUndefined();
  });

  it('unlocks an album before its photos, or it would lock them again', async () => {
    sdkMock.updateAlbumInfo.mockResolvedValue(albumFactory.build());
    await undoAlbumLocks([{ albumId: 'album', ids: ['a'] }]);
    expect(sdkMock.updateAlbumInfo).toHaveBeenCalledWith({ id: 'album', updateAlbumDto: { isLocked: false } });
    expect(sdkMock.updateAlbumInfo.mock.invocationCallOrder[0]).toBeLessThan(
      sdkMock.unlockAssets.mock.invocationCallOrder[0],
    );
  });
});
