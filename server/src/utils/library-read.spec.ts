import { setTimeout as delay } from 'node:timers/promises';
import { of } from 'rxjs';
import type { AssetRepository } from 'src/repositories/asset.repository.js';
import { OwnChangeInterceptor } from 'src/middleware/own-change.interceptor.js';
import { libraryRead } from 'src/utils/library-read.js';
import { noteOwnChange } from 'src/utils/own-changes.js';

/** FL-2529: when a kept count may still be shown after something changed. */
describe('libraryRead', () => {
  const setup = (owner: string) => {
    const assets = {
      currentSnapshot: vi.fn(() => Promise.resolve({ snapshot: 'now', takenAt: Date.now() })),
      timelineUnchangedSince: vi.fn().mockResolvedValue(undefined),
      mayHaveHiddenSince: vi.fn().mockResolvedValue(false),
    };
    let count = 0;
    const read = libraryRead(
      () => assets as unknown as AssetRepository,
      () => Promise.resolve({ count: ++count }),
      (key: string) => ({ ownerIds: [key], options: {} }),
      { minCostMs: 0, factor: 0 },
    );
    return { assets, read: () => read(owner) };
  };

  it('shows the kept count after a change behind the page, and counts again behind it', async () => {
    const { read } = setup('behind');
    await expect(read()).resolves.toEqual({ count: 1 });
    await delay(5);
    await expect(read()).resolves.toEqual({ count: 1 });
    await delay(5);
    await expect(read()).resolves.toEqual({ count: 2 });
  });

  it('counts again before answering when something may have been hidden, or that cannot be told', async () => {
    const { assets, read } = setup('hidden');
    await read();
    assets.mayHaveHiddenSince.mockResolvedValueOnce(true);
    await expect(read()).resolves.toEqual({ count: 2 });
    assets.mayHaveHiddenSince.mockRejectedValueOnce(new Error('database away'));
    await expect(read()).resolves.toEqual({ count: 3 });
  });

  it('counts again before answering the person who changed something, and nobody else', async () => {
    const mine = setup('me');
    const theirs = setup('them');
    await mine.read();
    await theirs.read();
    noteOwnChange('me');
    await expect(mine.read()).resolves.toEqual({ count: 2 });
    await expect(theirs.read()).resolves.toEqual({ count: 1 });
  });

  it.each([
    ['PUT', '/api/assets', 2],
    ['DELETE', '/api/albums/1', 2],
    ['POST', '/api/searches', 2],
    ['GET', '/api/assets/1', 1],
    ['POST', '/api/search/statistics', 1],
    ['POST', '/api/auth/session/lock', 1],
  ])('takes %s %s for a change only when it is one', async (method, path, expected) => {
    const owner = `${method} ${path}`;
    const { read } = setup(owner);
    await read();
    const request = { method, path, user: { user: { id: owner } } };
    new OwnChangeInterceptor().intercept(
      { getType: () => 'http', switchToHttp: () => ({ getRequest: () => request }) } as never,
      { handle: () => of(null) },
    );
    await expect(read()).resolves.toEqual({ count: expected });
  });
});
