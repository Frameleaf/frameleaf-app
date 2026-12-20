import {
  getAssetsByOriginalPath,
  getFolderSummary,
  type AssetResponseDto,
  type FolderSummaryResponseDto,
} from '@frameleaf/sdk';
import { beforeEach, describe, expect, test as it, vi } from 'vitest';
import { FOLDER_FILES_KEPT, FOLDER_FILES_PAGE, foldersStore } from '$lib/stores/folders.svelte';
import { deferredPromise } from '@test-data/deferred';

vi.mock('$lib/managers/event-manager.svelte', () => ({ eventManager: { on: vi.fn() } }));
vi.mock('@frameleaf/sdk', () => ({ getFolderSummary: vi.fn(), getAssetsByOriginalPath: vi.fn() }));

const row = (path: string, count: number, size: number): FolderSummaryResponseDto => ({
  path,
  count,
  size,
  coverAssetIds: [`${path}-cover`],
  startDate: '2026-08-02T00:00:00.000Z',
  endDate: '2026-08-09T00:00:00.000Z',
});

const resetFoldersStore = () => {
  vi.clearAllMocks();
  foldersStore.clearCache();
};

describe('foldersStore', () => {
  describe('tree and file caching', () => {
    beforeEach(resetFoldersStore);

    it('returns the same non-null tree for concurrent fetchTree calls, from one request', async () => {
      const pending = deferredPromise<FolderSummaryResponseDto[]>();
      vi.mocked(getFolderSummary).mockReturnValue(pending.promise);

      const reqA = foldersStore.fetchTree();
      const reqB = foldersStore.fetchTree();

      await vi.waitFor(() => expect(getFolderSummary).toHaveBeenCalledTimes(1));
      pending.resolve([row('/photos/2026', 2, 10)]);

      const [treeA, treeB] = await Promise.all([reqA, reqB]);
      expect(treeA).not.toBeNull();
      expect(treeB).toBe(treeA);
      expect(getFolderSummary).toHaveBeenCalledTimes(1);
      expect(treeA.byPath.get('/photos')?.count).toBe(2);
      // a folder with only subfolders takes its cover and dates from below
      expect(treeA.byPath.get('/photos')).toMatchObject({
        coverAssetIds: ['/photos/2026-cover'],
        startDate: '2026-08-02T00:00:00.000Z',
        endDate: '2026-08-09T00:00:00.000Z',
      });
    });

    it('keeps the tree until a refresh asks for a new one', async () => {
      vi.mocked(getFolderSummary).mockResolvedValueOnce([row('/a', 1, 1)]);
      vi.mocked(getFolderSummary).mockResolvedValueOnce([row('/a', 3, 1)]);

      const cached = await foldersStore.fetchTree();
      expect(await foldersStore.fetchTree()).toBe(cached);
      const refreshed = await foldersStore.fetchTree({ refresh: true });

      expect(refreshed.byPath.get('/a')?.count).toBe(3);
      expect(getFolderSummary).toHaveBeenCalledTimes(2);
    });

    it("caches a folder's files until the cache is busted", async () => {
      vi.mocked(getAssetsByOriginalPath).mockResolvedValue([]);

      await foldersStore.fetchAssetsByPath('/a');
      await foldersStore.fetchAssetsByPath('/a');
      expect(getAssetsByOriginalPath).toHaveBeenCalledTimes(1);

      foldersStore.bustAssetCache();
      await foldersStore.fetchAssetsByPath('/a');
      expect(getAssetsByOriginalPath).toHaveBeenCalledTimes(2);
    });

    it('reads a folder a page at a time, in name order, and only when asked for more (FL-1907)', async () => {
      const page = (from: number, count: number) =>
        Array.from({ length: count }, (_, index) => ({ id: `file-${from + index}` }) as AssetResponseDto);
      vi.mocked(getAssetsByOriginalPath)
        .mockResolvedValueOnce(page(0, FOLDER_FILES_PAGE))
        .mockResolvedValueOnce(page(FOLDER_FILES_PAGE, FOLDER_FILES_PAGE))
        .mockResolvedValueOnce(page(FOLDER_FILES_PAGE * 2, 3));

      await expect(foldersStore.fetchAssetsByPath('/big')).resolves.toHaveLength(FOLDER_FILES_PAGE);
      expect(getAssetsByOriginalPath).toHaveBeenCalledExactlyOnceWith({ path: '/big', take: FOLDER_FILES_PAGE });
      expect(foldersStore.isComplete('/big')).toBe(false);

      // two readers at the end of the grid share one read of the next page
      await Promise.all([foldersStore.loadMoreByPath('/big'), foldersStore.loadMoreByPath('/big')]);
      expect(getAssetsByOriginalPath).toHaveBeenLastCalledWith({
        path: '/big',
        take: FOLDER_FILES_PAGE,
        after: `file-${FOLDER_FILES_PAGE - 1}`,
      });
      expect(foldersStore.cachedFiles('/big')).toHaveLength(FOLDER_FILES_PAGE * 2);

      // Select all reads the rest; a short page is the last one
      await foldersStore.loadAllByPath('/big');
      expect(foldersStore.cachedFiles('/big')).toHaveLength(FOLDER_FILES_PAGE * 2 + 3);
      expect(foldersStore.isComplete('/big')).toBe(true);
      await foldersStore.loadMoreByPath('/big');
      expect(getAssetsByOriginalPath).toHaveBeenCalledTimes(3);

      // the cached folder comes back whole, every page read so far
      await expect(foldersStore.fetchAssetsByPath('/big')).resolves.toHaveLength(FOLDER_FILES_PAGE * 2 + 3);
    });

    it('drops a page that answers after the folder was read afresh (FL-1907)', async () => {
      vi.mocked(getAssetsByOriginalPath).mockResolvedValueOnce(
        Array.from({ length: FOLDER_FILES_PAGE }, (_, index) => ({ id: `old-${index}` }) as AssetResponseDto),
      );
      await foldersStore.fetchAssetsByPath('/a');
      let answer: (value: AssetResponseDto[]) => void;
      vi.mocked(getAssetsByOriginalPath).mockReturnValueOnce(
        new Promise((resolve) => {
          answer = resolve;
        }),
      );
      const more = foldersStore.loadMoreByPath('/a');
      vi.mocked(getAssetsByOriginalPath).mockResolvedValueOnce([{ id: 'fresh' } as AssetResponseDto]);
      await foldersStore.refreshAssetsByPath('/a');
      answer!([{ id: 'stale' } as AssetResponseDto]);
      await more;

      expect(foldersStore.cachedFiles('/a')?.map(({ id }) => id)).toEqual(['fresh']);
      expect(foldersStore.isComplete('/a')).toBe(true);
    });

    it('reads on from the file before when the last file read was deleted since (FL-1907)', async () => {
      const page = Array.from(
        { length: FOLDER_FILES_PAGE },
        (_, index) => ({ id: `file-${index}` }) as AssetResponseDto,
      );
      vi.mocked(getAssetsByOriginalPath)
        .mockResolvedValueOnce(page)
        // the server no longer knows where the last file sorted
        .mockResolvedValueOnce([])
        .mockResolvedValueOnce([{ id: 'next' } as AssetResponseDto]);
      await foldersStore.fetchAssetsByPath('/a');
      await foldersStore.loadMoreByPath('/a');

      expect(getAssetsByOriginalPath).toHaveBeenLastCalledWith({
        path: '/a',
        take: FOLDER_FILES_PAGE,
        after: `file-${FOLDER_FILES_PAGE - 2}`,
      });
      const ids = foldersStore.cachedFiles('/a')!.map(({ id }) => id);
      expect(ids).toHaveLength(FOLDER_FILES_PAGE);
      expect(ids.at(-1)).toBe('next');
      expect(ids).not.toContain(`file-${FOLDER_FILES_PAGE - 1}`);
      expect(foldersStore.isComplete('/a')).toBe(true);
    });

    it('walks back past a file before it that was deleted too, never ending the folder early (FL-1907)', async () => {
      const page = Array.from(
        { length: FOLDER_FILES_PAGE },
        (_, index) => ({ id: `file-${index}` }) as AssetResponseDto,
      );
      vi.mocked(getAssetsByOriginalPath)
        .mockResolvedValueOnce(page)
        // the last two files read are gone: neither tells the server where to read on from
        .mockResolvedValueOnce([])
        .mockResolvedValueOnce([])
        .mockResolvedValueOnce([{ id: 'next' } as AssetResponseDto]);
      await foldersStore.fetchAssetsByPath('/a');
      await foldersStore.loadMoreByPath('/a');

      expect(getAssetsByOriginalPath).toHaveBeenLastCalledWith({
        path: '/a',
        take: FOLDER_FILES_PAGE,
        after: `file-${FOLDER_FILES_PAGE - 3}`,
      });
      const ids = foldersStore.cachedFiles('/a')!.map(({ id }) => id);
      expect(ids.at(-1)).toBe('next');
      expect(ids).not.toContain(`file-${FOLDER_FILES_PAGE - 2}`);
      expect(ids).not.toContain(`file-${FOLDER_FILES_PAGE - 1}`);
    });

    it('reads on to the end when the last files read are gone and the folder is read again from its start (FL-1907)', async () => {
      const page = (from: number) =>
        Array.from({ length: FOLDER_FILES_PAGE }, (_, index) => ({ id: `file-${from + index}` }) as AssetResponseDto);
      vi.mocked(getAssetsByOriginalPath)
        .mockResolvedValueOnce(page(0))
        // the last four files read are gone: three earlier starts find nothing after them
        .mockResolvedValueOnce([])
        .mockResolvedValueOnce([])
        .mockResolvedValueOnce([])
        .mockResolvedValueOnce([])
        // read from the start, a full page again, then the rest
        .mockResolvedValueOnce(page(1000))
        .mockResolvedValueOnce([{ id: 'last' } as AssetResponseDto]);
      await foldersStore.fetchAssetsByPath('/a');

      await expect(foldersStore.loadAllByPath('/a')).resolves.toBe(true);
      expect(foldersStore.cachedFiles('/a')?.at(-1)?.id).toBe('last');
      expect(foldersStore.isComplete('/a')).toBe(true);
    });

    it('says whether Select all found the whole folder (FL-1907)', async () => {
      vi.mocked(getAssetsByOriginalPath).mockResolvedValueOnce([{ id: 'only' } as AssetResponseDto]);
      await foldersStore.fetchAssetsByPath('/small');
      await expect(foldersStore.loadAllByPath('/small')).resolves.toBe(true);
      await expect(foldersStore.loadAllByPath('/never-opened')).resolves.toBe(false);
    });

    it('keeps the files of the last few folders only, the ones opened most recently (FL-1795)', async () => {
      vi.mocked(getAssetsByOriginalPath).mockResolvedValue([]);
      for (let index = 0; index < FOLDER_FILES_KEPT; index++) {
        await foldersStore.fetchAssetsByPath(`/folder-${index}`);
      }
      // opened again, so it is no longer the one opened longest ago
      await foldersStore.fetchAssetsByPath('/folder-0');
      await foldersStore.fetchAssetsByPath('/one-more');
      expect(getAssetsByOriginalPath).toHaveBeenCalledTimes(FOLDER_FILES_KEPT + 1);

      await foldersStore.fetchAssetsByPath('/folder-0');
      expect(getAssetsByOriginalPath).toHaveBeenCalledTimes(FOLDER_FILES_KEPT + 1);
      await foldersStore.fetchAssetsByPath('/folder-1');
      expect(getAssetsByOriginalPath).toHaveBeenCalledTimes(FOLDER_FILES_KEPT + 2);
    });

    it("never stores the previous account's tree or files when they arrive after logout", async () => {
      let resolveRows: (value: FolderSummaryResponseDto[]) => void;
      let resolveAssets: (value: []) => void;
      vi.mocked(getFolderSummary).mockReturnValue(
        new Promise<FolderSummaryResponseDto[]>((resolve) => {
          resolveRows = resolve;
        }),
      );
      vi.mocked(getAssetsByOriginalPath).mockReturnValue(
        new Promise<[]>((resolve) => {
          resolveAssets = resolve;
        }),
      );

      const tree = foldersStore.fetchTree();
      const files = foldersStore.fetchAssetsByPath('/a');
      await vi.waitFor(() => expect(getFolderSummary).toHaveBeenCalledTimes(1));
      await vi.waitFor(() => expect(getAssetsByOriginalPath).toHaveBeenCalledTimes(1));
      foldersStore.clearCache();
      resolveRows!([row('/private', 1, 1)]);
      resolveAssets!([]);
      await Promise.all([tree, files]);

      expect(foldersStore.folders).toBeNull();
      vi.mocked(getAssetsByOriginalPath).mockResolvedValue([]);
      await foldersStore.fetchAssetsByPath('/a');
      expect(getAssetsByOriginalPath).toHaveBeenCalledTimes(2);
    });
  });
});
