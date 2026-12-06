import type { FaceFolderExclusionResponseDto } from '@frameleaf/sdk';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  generation: 0,
  logout: [] as Array<() => void>,
  get: vi.fn(),
  create: vi.fn(),
  remove: vi.fn(),
}));

vi.mock('@frameleaf/sdk', () => ({
  getFaceFolderExclusions: mocks.get,
  createFaceFolderExclusion: mocks.create,
  deleteFaceFolderExclusion: mocks.remove,
  previewFaceFolderExclusion: vi.fn(),
}));
vi.mock('$lib/managers/event-manager.svelte', () => ({
  eventManager: {
    on: ({ AuthLogout }: { AuthLogout: () => void }) => {
      mocks.logout.push(AuthLogout);
    },
  },
}));
vi.mock('$lib/managers/auth-manager.svelte', () => ({
  authManager: {
    captureSession: () => {
      const generation = mocks.generation;
      return () => generation === mocks.generation;
    },
  },
}));

const { faceFolderExclusions } = await import('$lib/frameleaf/face-folder-exclusions.svelte');

const exclusion = (id: string, pathPrefix: string): FaceFolderExclusionResponseDto => ({
  id,
  pathPrefix,
  createdAt: '2026-12-05T00:00:00.000Z',
});

const deferred = <T>() => {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => (resolve = done));
  return { promise, resolve };
};

// FL-934: the list of folders left out belongs to whoever is signed in
describe('faceFolderExclusions', () => {
  beforeEach(() => {
    mocks.generation++;
    mocks.get.mockReset();
    mocks.create.mockReset();
    mocks.remove.mockReset();
    faceFolderExclusions.reset();
  });

  it('never shows the previous account’s list, nor lets its late answer land', async () => {
    const accountA = deferred<FaceFolderExclusionResponseDto[]>();
    mocks.get.mockReturnValueOnce(accountA.promise);
    const readA = faceFolderExclusions.load({ refresh: true });

    // signed out and in as someone else, in the same page
    mocks.generation++;
    mocks.get.mockResolvedValueOnce([exclusion('b', '/b/')]);
    const readB = faceFolderExclusions.load({ refresh: true });
    expect(mocks.get).toHaveBeenCalledTimes(2);

    await expect(readB).resolves.toEqual([exclusion('b', '/b/')]);
    accountA.resolve([exclusion('a', '/a/')]);
    await expect(readA).resolves.toEqual([]);

    expect(faceFolderExclusions.list).toEqual([exclusion('b', '/b/')]);
  });

  it('forgets the list at sign-out', async () => {
    mocks.get.mockResolvedValueOnce([exclusion('a', '/a/')]);
    await faceFolderExclusions.load();

    for (const onLogout of mocks.logout) {
      onLogout();
    }

    expect(faceFolderExclusions.list).toEqual([]);
    expect(faceFolderExclusions.loaded).toBe(false);
  });

  it('does not add a folder a previous session left out after the account changed', async () => {
    const created = deferred<FaceFolderExclusionResponseDto & { removedFaceCount: number }>();
    mocks.create.mockReturnValueOnce(created.promise);
    const exclude = faceFolderExclusions.exclude('/a');

    mocks.generation++;
    mocks.get.mockResolvedValueOnce([]);
    await faceFolderExclusions.load();
    created.resolve({ ...exclusion('a', '/a/'), removedFaceCount: 0 });
    await exclude;

    expect(faceFolderExclusions.list).toEqual([]);
  });

  it('reads again when a folder is left out while the list is being read', async () => {
    const stale = deferred<FaceFolderExclusionResponseDto[]>();
    mocks.get.mockReturnValueOnce(stale.promise).mockResolvedValueOnce([exclusion('x', '/x/')]);
    mocks.create.mockResolvedValueOnce({ ...exclusion('x', '/x/'), removedFaceCount: 0 });
    const read = faceFolderExclusions.load({ refresh: true });

    await faceFolderExclusions.exclude('/x');
    stale.resolve([]);

    await expect(read).resolves.toEqual([exclusion('x', '/x/')]);
    expect(mocks.get).toHaveBeenCalledTimes(2);
    expect(faceFolderExclusions.list).toEqual([exclusion('x', '/x/')]);
  });

  it('reads once when nothing changes meanwhile', async () => {
    mocks.get.mockResolvedValueOnce([exclusion('a', '/a/')]);

    await expect(faceFolderExclusions.load()).resolves.toEqual([exclusion('a', '/a/')]);
    await expect(faceFolderExclusions.load()).resolves.toEqual([exclusion('a', '/a/')]);

    expect(mocks.get).toHaveBeenCalledOnce();
    expect(faceFolderExclusions.loaded).toBe(true);
  });
});
