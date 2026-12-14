import { getAssetInfo, getAssetOcr, getFaces } from '@frameleaf/sdk';
import { getAssetInfoFromParam } from '$lib/utils/navigation';
import { assetFactory } from '@test-data/factories/asset-factory';
import { userAdminFactory } from '@test-data/factories/user-factory';
import { ASSET_CACHE_MAX_SIZE, assetCacheManager } from './AssetCacheManager.svelte';
import { eventManager } from './event-manager.svelte';

vi.mock('@frameleaf/sdk', async (original) => ({
  ...(await original<object>()),
  getAssetInfo: vi.fn(),
  getAssetOcr: vi.fn(),
  getFaces: vi.fn(),
}));

beforeEach(() => {
  vi.clearAllMocks();
  assetCacheManager.invalidate();
});

const families = [
  {
    name: 'asset',
    fetch: vi.mocked(getAssetInfo),
    load: () => assetCacheManager.getAsset({ id: 'private' }),
    value: assetFactory.build({ id: 'private' }),
  },
  { name: 'faces', fetch: vi.mocked(getFaces), load: () => assetCacheManager.getAssetFaces('private'), value: [] },
  { name: 'OCR', fetch: vi.mocked(getAssetOcr), load: () => assetCacheManager.getAssetOcr('private'), value: [] },
] as const;

for (const family of families) {
  it.each(['lock', 'account', 'asset update', 'remote asset update'] as const)(
    `${family.name} rejects a pending response and clears cached evidence on %s`,
    async (change) => {
      const invalidate = () => {
        switch (change) {
          case 'lock': {
            eventManager.emit('SessionLocked');
            break;
          }
          case 'account': {
            eventManager.emit('AuthUserLoaded', userAdminFactory.build());
            break;
          }
          case 'remote asset update': {
            eventManager.emit('AssetRemoteUpdate', assetFactory.build({ id: 'private' }));
            break;
          }
          case 'asset update': {
            eventManager.emit('AssetUpdate', assetFactory.build({ id: 'private' }));
            break;
          }
        }
      };
      let resolve!: (value: unknown) => void;
      family.fetch.mockReturnValueOnce(
        new Promise((done) => {
          resolve = done;
        }) as never,
      );
      const pending = family.load();
      invalidate();
      resolve(family.value);
      await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
      family.fetch.mockResolvedValue(family.value as never);
      await family.load();
      await family.load();
      expect(family.fetch).toHaveBeenCalledTimes(2);
      invalidate();
      await family.load();
      expect(family.fetch).toHaveBeenCalledTimes(3);
    },
  );
}

it('lets a pending response resolve across a plain refresh', async () => {
  let resolve!: (value: unknown) => void;
  vi.mocked(getAssetOcr).mockReturnValueOnce(
    new Promise((done) => {
      resolve = done;
    }) as never,
  );
  const pending = assetCacheManager.getAssetOcr('neighbour');
  assetCacheManager.invalidate();
  resolve([]);
  await expect(pending).resolves.toEqual([]);
});

it('evicts the least-recently-used asset once the cache exceeds its bound', async () => {
  vi.mocked(getAssetInfo).mockImplementation(async ({ id }) => assetFactory.build({ id }));

  for (let i = 0; i < ASSET_CACHE_MAX_SIZE; i++) {
    await assetCacheManager.getAsset({ id: `asset-${i}` });
  }
  // Touch asset-0 so it becomes the most recently used; asset-1 is now oldest.
  await assetCacheManager.getAsset({ id: 'asset-0' });
  expect(getAssetInfo).toHaveBeenCalledTimes(ASSET_CACHE_MAX_SIZE);

  // Inserting one more evicts asset-1, not asset-0.
  await assetCacheManager.getAsset({ id: 'asset-overflow' });
  expect(getAssetInfo).toHaveBeenCalledTimes(ASSET_CACHE_MAX_SIZE + 1);

  await assetCacheManager.getAsset({ id: 'asset-0' });
  expect(getAssetInfo).toHaveBeenCalledTimes(ASSET_CACHE_MAX_SIZE + 1);

  await assetCacheManager.getAsset({ id: 'asset-1' });
  expect(getAssetInfo).toHaveBeenCalledTimes(ASSET_CACHE_MAX_SIZE + 2);
});

it('ignores invalidations for uncached assets without disturbing later fetches', async () => {
  for (let i = 0; i < 500; i++) {
    eventManager.emit('AssetRemoteUpdate', assetFactory.build({ id: `uncached-${i}` }));
  }
  const target = assetFactory.build({ id: 'uncached-42' });
  vi.mocked(getAssetInfo).mockResolvedValueOnce(target);
  await expect(assetCacheManager.getAsset({ id: 'uncached-42' })).resolves.toEqual(target);
  await expect(assetCacheManager.getAsset({ id: 'uncached-42' })).resolves.toEqual(target);
  expect(getAssetInfo).toHaveBeenCalledTimes(1);
});

// FL-2098: the page's loader has nothing else to ask again, and would end on the error page.
it('loads a page’s photo again when access changes mid-load, and never hands over the old answer', async () => {
  const [before, after] = ['before', 'after'].map((originalFileName) =>
    assetFactory.build({ id: 'private', originalFileName }),
  );
  let finish!: (value: typeof before) => void;
  vi.mocked(getAssetInfo)
    .mockReturnValueOnce(new Promise((resolve) => (finish = resolve)))
    .mockResolvedValueOnce(after);

  const pending = getAssetInfoFromParam({ assetId: 'private' });
  eventManager.emit('SessionLocked');
  finish(before);

  await expect(pending).resolves.toBe(after);
  expect(getAssetInfo).toHaveBeenCalledTimes(2);
});

it('reports a refusal under the new access instead of asking on', async () => {
  let finish!: (value: never) => void;
  vi.mocked(getAssetInfo)
    .mockReturnValueOnce(new Promise((resolve) => (finish = resolve)))
    .mockRejectedValueOnce(new Error('refused'));

  const pending = getAssetInfoFromParam({ assetId: 'private' });
  eventManager.emit('SessionLocked');
  finish(assetFactory.build({ id: 'private' }) as never);

  await expect(pending).rejects.toThrow('refused');
  expect(getAssetInfo).toHaveBeenCalledTimes(2);
});
