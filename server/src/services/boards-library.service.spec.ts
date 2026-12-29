import type { BoardsLibraryRepository } from 'src/repositories/boards-library.repository.js';
import type { CronRepository } from 'src/repositories/cron.repository.js';
import type { EventRepository } from 'src/repositories/event.repository.js';
import type { LoggingRepository } from 'src/repositories/logging.repository.js';
import type { AssetService } from 'src/services/asset.service.js';
import { BoardsLibraryService } from 'src/services/boards-library.service.js';
import { AuthFactory } from 'test/factories/auth.factory.js';

const choices = (changedAt = new Date().toISOString()) => ({
  collections: { shelf: { shown: true, at: changedAt } },
  creators: { all: { shown: true, at: changedAt }, one: { shown: false, at: changedAt } },
  changedAt,
});

const setup = () => {
  const repository = {
    getChoices: vi.fn().mockResolvedValue(choices()),
    chooseCollection: vi.fn().mockResolvedValue(choices()),
    chooseCreator: vi.fn().mockResolvedValue(choices()),
    getChangeFloor: vi.fn().mockImplementation(() => Promise.resolve(new Date())),
    getOwners: vi.fn().mockResolvedValue([]),
    getPending: vi.fn().mockResolvedValue([]),
    applyBatch: vi.fn().mockImplementation((_, items: string[]) => Promise.resolve({ items, videos: [] })),
  };
  const assets = { afterLibraryScopeChange: vi.fn() };
  const events = { emit: vi.fn() };
  const logger = { error: vi.fn() };
  const service = new BoardsLibraryService(
    repository as unknown as BoardsLibraryRepository,
    assets as unknown as AssetService,
    { create: vi.fn() } as unknown as CronRepository,
    events as unknown as EventRepository,
    logger as unknown as LoggingRepository,
  );
  return { repository, assets, events, logger, service };
};

const many = (count: number) => Array.from({ length: count }, (_, index) => `item-${index}`);

describe(BoardsLibraryService.name, () => {
  afterEach(() => vi.useRealTimers());

  it('answers with the ids and what was chosen', async () => {
    const { service, repository } = setup();
    repository.getPending.mockResolvedValue(['a']);
    await expect(service.get(AuthFactory.create())).resolves.toEqual({
      collections: [{ id: 'shelf', shown: true }],
      creators: [{ id: 'one', shown: false }],
      allCreators: true,
      changedAt: expect.any(String),
      updating: true,
    });
  });

  it('changes only the first items before it answers, and leaves the rest to the background worker', async () => {
    const { service, repository, assets } = setup();
    const auth = AuthFactory.create();
    repository.getPending.mockResolvedValueOnce(['a']).mockResolvedValue(['b']);
    await expect(service.update(auth, { collectionId: 'shelf', shown: true })).resolves.toMatchObject({
      updating: true,
    });
    expect(repository.chooseCollection).toHaveBeenCalledWith(auth.user.id, 'shelf', true, undefined);
    expect(repository.applyBatch.mock.calls).toEqual([[auth.user.id, ['a']]]);
    expect(assets.afterLibraryScopeChange.mock.calls).toEqual([[['a'], auth.user.id]]);
  });

  it('chooses for every creator only when asked to', async () => {
    const { service, repository } = setup();
    const auth = AuthFactory.create();
    await service.update(auth, { creatorId: 'one', shown: false });
    await service.update(auth, { allCreators: true, shown: true, undo: 'then' });
    expect(repository.chooseCreator.mock.calls).toEqual([
      [auth.user.id, 'one', false, undefined],
      [auth.user.id, 'all', true, 'then'],
    ]);
  });

  it('tells the rest of the server once per batch, as a change by hand does', async () => {
    const { service, repository, assets, events } = setup();
    repository.getOwners.mockResolvedValueOnce(['x']);
    repository.getPending.mockResolvedValueOnce(many(2500));
    repository.applyBatch.mockResolvedValueOnce({ items: ['photo'], videos: ['motion'] });
    await service.check();
    expect(repository.applyBatch.mock.calls.map(([, ids]) => ids.length)).toEqual([1000, 1000, 500]);
    expect(assets.afterLibraryScopeChange).toHaveBeenNthCalledWith(1, ['photo', 'motion'], 'x');
    expect(events.emit).toHaveBeenCalledTimes(3);
    expect(events.emit).toHaveBeenNthCalledWith(1, 'AssetsChanged', { assetIds: ['photo'] });
  });

  it('makes the list again when a batch finds that the choice was taken back', async () => {
    const { service, repository } = setup();
    repository.getOwners.mockResolvedValueOnce(['x']);
    repository.getPending.mockResolvedValueOnce(many(3000));
    repository.applyBatch
      .mockResolvedValueOnce({ items: many(1000), videos: [] })
      .mockResolvedValueOnce({ items: [], videos: [] });
    await service.check();
    expect(repository.applyBatch).toHaveBeenCalledTimes(2);
    expect(repository.getPending).toHaveBeenCalledTimes(2);
    expect(repository.getOwners).toHaveBeenCalledTimes(1);
  });

  it('asks for everyone at the start and each hour, and in between only for who changed since the last check', async () => {
    vi.useFakeTimers({ now: new Date('2026-12-29T10:00:00Z') });
    const { service, repository } = setup();
    await service.check();
    vi.setSystemTime(new Date('2026-12-29T10:05:00Z'));
    await service.check();
    await service.check();
    vi.setSystemTime(new Date('2026-12-29T11:00:00Z'));
    await service.check();
    expect(repository.getOwners.mock.calls).toEqual([
      [undefined],
      [new Date('2026-12-29T10:00:00Z')],
      [new Date('2026-12-29T10:05:00Z')],
      [undefined],
    ]);
    expect(repository.getPending).not.toHaveBeenCalled();
  });

  it('goes on with the next account when one fails, and tries it again', async () => {
    const { service, repository, logger } = setup();
    repository.getOwners.mockResolvedValueOnce(['x', 'y']);
    repository.getPending.mockRejectedValueOnce(new Error('no'));
    await service.check();
    expect(repository.getPending.mock.calls.map(([ownerId]) => ownerId)).toEqual(['x', 'y']);
    expect(logger.error).toHaveBeenCalledTimes(1);
    await service.check();
    await service.check();
    expect(repository.getPending.mock.calls.map(([ownerId]) => ownerId)).toEqual(['x', 'y', 'x']);
  });

  it('lets a small change of one account through while a very large one is shown', async () => {
    vi.useFakeTimers({ now: new Date('2026-12-29T10:00:00Z') });
    const { service, repository } = setup();
    const left = new Map([['large', 100_000]]);
    const batches: string[] = [];
    repository.getOwners.mockImplementation((since?: Date) => {
      if (since && !left.has('small')) left.set('small', 1);
      return Promise.resolve(since ? ['small'] : ['large']);
    });
    repository.getPending.mockImplementation((ownerId: string, limit: number) =>
      Promise.resolve(many(Math.min(limit, left.get(ownerId) ?? 0))),
    );
    repository.applyBatch.mockImplementation((ownerId: string, items: string[]) => {
      batches.push(ownerId);
      left.set(ownerId, left.get(ownerId)! - items.length);
      vi.setSystemTime(Date.now() + 2000);
      return Promise.resolve({ items, videos: [] });
    });
    await service.check();
    expect(batches.filter((ownerId) => ownerId === 'large')).toHaveLength(100);
    expect(batches.indexOf('small')).toBeGreaterThan(0);
    expect(batches.indexOf('small') * 2).toBeLessThanOrEqual(60);
    // The large list is made once for many batches, not for each turn.
    expect(repository.getPending.mock.calls.filter(([ownerId]) => ownerId === 'large')).toHaveLength(3);
  });

  it('tries a busy account again while a large one still goes on, but not in every turn', async () => {
    vi.useFakeTimers({ now: new Date('2026-12-29T10:00:00Z') });
    const { service, repository } = setup();
    let large = 50_000;
    let busy = 0;
    repository.getOwners.mockResolvedValueOnce(['busy', 'large']);
    repository.getPending.mockImplementation((ownerId: string, limit: number) =>
      Promise.resolve(ownerId === 'busy' ? ['a'] : many(Math.min(limit, large))),
    );
    repository.applyBatch.mockImplementation((ownerId: string, items: string[]) => {
      if (ownerId === 'busy') {
        busy++;
        return Promise.resolve();
      }
      large -= items.length;
      vi.setSystemTime(Date.now() + 2000);
      return Promise.resolve({ items, videos: [] });
    });
    await service.check();
    expect(large).toBe(0);
    expect(busy).toBeGreaterThan(1);
    expect(busy).toBeLessThanOrEqual(5);
  });

  it.each([undefined, { items: [], videos: [] }])(
    'tries again later when another process has the account or its items (%o)',
    async (busy) => {
      const { service, repository, assets, events } = setup();
      repository.getOwners.mockResolvedValueOnce(['x']);
      repository.getPending.mockResolvedValueOnce(['a']);
      repository.applyBatch.mockResolvedValueOnce(busy);
      await service.check();
      expect(repository.applyBatch).toHaveBeenCalledTimes(1);
      expect(assets.afterLibraryScopeChange).not.toHaveBeenCalled();
      expect(events.emit).not.toHaveBeenCalled();
      await service.check();
      expect(repository.getPending).toHaveBeenCalledTimes(2);
    },
  );
});
