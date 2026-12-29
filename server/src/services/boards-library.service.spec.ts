import type { BoardsLibraryRepository } from 'src/repositories/boards-library.repository.js';
import type { CronRepository } from 'src/repositories/cron.repository.js';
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
    getOwners: vi.fn().mockResolvedValue([]),
    hasChangedSince: vi.fn().mockResolvedValue(false),
    isUpdating: vi.fn().mockResolvedValue(false),
    applyBatch: vi.fn().mockResolvedValue([]),
  };
  const assets = { afterLibraryScopeChange: vi.fn() };
  const logger = { error: vi.fn() };
  const service = new BoardsLibraryService(
    repository as unknown as BoardsLibraryRepository,
    assets as unknown as AssetService,
    { create: vi.fn() } as unknown as CronRepository,
    logger as unknown as LoggingRepository,
  );
  return { repository, assets, logger, service };
};

describe(BoardsLibraryService.name, () => {
  afterEach(() => vi.useRealTimers());

  it('answers with the ids and what was chosen', async () => {
    const { service, repository } = setup();
    repository.isUpdating.mockResolvedValue(true);
    await expect(service.get(AuthFactory.create())).resolves.toEqual({
      collections: [{ id: 'shelf', shown: true }],
      creators: [{ id: 'one', shown: false }],
      allCreators: true,
      updating: true,
    });
  });

  it('changes the first items before it answers and the rest after', async () => {
    const { service, repository, assets } = setup();
    const auth = AuthFactory.create();
    let release!: (ids: string[]) => void;
    repository.applyBatch
      .mockResolvedValueOnce(['a'])
      .mockReturnValueOnce(new Promise((resolve) => (release = resolve)))
      .mockResolvedValue([]);
    await service.update(auth, { collectionId: 'shelf', shown: true });
    expect(repository.chooseCollection).toHaveBeenCalledWith(auth.user.id, 'shelf', true);
    expect(assets.afterLibraryScopeChange.mock.calls).toEqual([[['a'], auth.user.id]]);
    release(['b']);
    await vi.waitFor(() => expect(assets.afterLibraryScopeChange).toHaveBeenCalledWith(['b'], auth.user.id));
    await vi.waitFor(() => expect(repository.applyBatch).toHaveBeenCalledTimes(3));
  });

  it('chooses for every creator only when asked to', async () => {
    const { service, repository } = setup();
    const auth = AuthFactory.create();
    await service.update(auth, { creatorId: 'one', shown: false });
    await service.update(auth, { allCreators: true, shown: true });
    expect(repository.chooseCreator.mock.calls).toEqual([
      [auth.user.id, 'one', false],
      [auth.user.id, 'all', true],
    ]);
  });

  it('leaves the work to the server process that is already doing it', async () => {
    const { service, repository, assets } = setup();
    repository.applyBatch.mockResolvedValue(undefined);
    await service.update(AuthFactory.create(), { allCreators: true, shown: true });
    expect(repository.applyBatch).toHaveBeenCalledTimes(1);
    expect(assets.afterLibraryScopeChange).not.toHaveBeenCalled();
  });

  it('checks everyone at the start and each hour, and in between only after a change', async () => {
    vi.useFakeTimers({ now: new Date('2026-12-29T10:00:00Z') });
    const { service, repository } = setup();
    repository.getOwners.mockResolvedValue([{ ownerId: 'x', choices: choices('2026-12-01T00:00:00.000Z') }]);
    await service.check();
    expect(repository.applyBatch).toHaveBeenCalledTimes(1);

    vi.setSystemTime(new Date('2026-12-29T10:05:00Z'));
    await service.check();
    expect(repository.hasChangedSince).toHaveBeenCalledWith(new Date('2026-12-29T09:58:00Z'));
    expect(repository.applyBatch).toHaveBeenCalledTimes(1);

    repository.hasChangedSince.mockResolvedValueOnce(true);
    await service.check();
    expect(repository.applyBatch).toHaveBeenCalledTimes(2);

    // A choice whose work a restart cut short.
    repository.getOwners.mockResolvedValueOnce([{ ownerId: 'x', choices: choices('2026-12-29T10:04:00.000Z') }]);
    await service.check();
    expect(repository.applyBatch).toHaveBeenCalledTimes(3);

    vi.setSystemTime(new Date('2026-12-29T11:00:00Z'));
    await service.check();
    expect(repository.applyBatch).toHaveBeenCalledTimes(4);
  });

  it('goes on with the next account when one fails', async () => {
    const { service, repository, logger } = setup();
    repository.getOwners.mockResolvedValue([
      { ownerId: 'x', choices: choices() },
      { ownerId: 'y', choices: choices() },
    ]);
    repository.applyBatch.mockRejectedValueOnce(new Error('no'));
    await service.check();
    expect(repository.applyBatch).toHaveBeenLastCalledWith('y', expect.any(Number));
    expect(logger.error).toHaveBeenCalledTimes(1);
  });
});
