import { type Mock, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AuthDto } from 'src/dtos/auth.dto.js';
import type { RewindRow } from 'src/repositories/tidy.repository.js';
import { LibraryScope } from 'src/enum.js';
import { TidyService, rewindDates, rewindTotals } from 'src/services/tidy.service.js';

const auth = { user: { id: 'owner' } } as AuthDto;
const DATE = '2026-12-10';

const row = (id: string, year: number, decision?: string): RewindRow => ({
  id,
  localDateTime: new Date(`${year}-12-10T10:00:00Z`),
  isFavorite: false,
  city: null,
  bytes: 1000,
  rewind: decision ? { date: DATE, decision, wasFavorite: false } : null,
});

describe('rewindDates', () => {
  it('looks back on the same day in every earlier year', () => {
    const dates = rewindDates('2026-12-10', 2023);
    expect(dates).toEqual(['2025-12-10', '2024-12-10', '2023-12-10']);
  });

  it('shows 29 February on 28 February in a year without one', () => {
    expect(rewindDates('2026-02-28', 2023)).toEqual(['2025-02-28', '2024-02-28', '2024-02-29', '2023-02-28']);
  });

  it('keeps 28 February to itself in a leap year, and 29 February to leap years', () => {
    expect(rewindDates('2028-02-28', 2023)).not.toContain('2024-02-29');
    expect(rewindDates('2028-02-29', 2019)).toEqual(['2024-02-29', '2020-02-29']);
  });
});

describe('rewindTotals', () => {
  it('counts each year, newest first, and what was decided', () => {
    const totals = rewindTotals(DATE, [row('a', 2025, 'keep'), row('b', 2020, 'trash'), row('c', 2025)]);
    expect(totals).toMatchObject({
      total: 3,
      years: [
        { year: 2025, count: 2 },
        { year: 2020, count: 1 },
      ],
      decided: 2,
      kept: 1,
      trashed: 1,
      trashedBytes: 1000,
    });
  });
});

describe(TidyService.name, () => {
  let repository: Record<string, Mock<(...args: any[]) => any>>;
  let assets: Record<string, Mock<(...args: any[]) => any>>;
  let trash: Record<string, Mock<(...args: any[]) => any>>;
  let classification: Record<string, Mock<(...args: any[]) => any>>;
  let sut: TidyService;

  beforeEach(() => {
    repository = {
      getRewindRecords: vi.fn().mockResolvedValue(new Map()),
      getFavorites: vi.fn().mockResolvedValue(new Map([['a', false]])),
      setRewind: vi.fn(),
      clearRewind: vi.fn(),
      getFreeableBytes: vi.fn().mockResolvedValue(new Map([['a', 500]])),
      changeLedger: vi.fn(),
      getLedger: vi.fn(),
      getTrashState: vi.fn(),
      setKept: vi.fn(),
      takeKept: vi.fn().mockResolvedValue([]),
    };
    assets = {
      updateAll: vi.fn(),
      deleteAll: vi.fn().mockResolvedValue({ keptInBoards: [] }),
      getConfig: vi.fn().mockResolvedValue({ trash: { enabled: true, days: 30 } }),
    };
    trash = { restoreAssets: vi.fn().mockResolvedValue({ count: 1 }) };
    classification = {
      encodePhrases: vi.fn().mockResolvedValue(['[0.1,0.2]']),
      tidyUpThreshold: vi.fn().mockResolvedValue(0.09),
    };
    sut = new TidyService(
      { setContext: vi.fn() } as never,
      repository as never,
      classification as never,
      assets as never,
      trash as never,
    );
  });

  it('moves a photo to trash from Photos only and counts the space it frees', async () => {
    await sut.decideRewind(auth, { date: DATE, assetIds: ['a'], decision: 'trash' });
    expect(assets.deleteAll).toHaveBeenCalledWith(auth, {
      ids: ['a'],
      force: false,
      libraryScope: LibraryScope.Personal,
    });
    expect(repository.changeLedger).toHaveBeenCalledWith('owner', { a: 500 }, []);
    expect(repository.setRewind).toHaveBeenCalledWith('owner', [
      { assetId: 'a', record: { date: DATE, decision: 'trash', wasFavorite: false } },
    ]);
  });

  it('never moves anything while the trash is off, as that would delete it for good', async () => {
    assets.getConfig.mockResolvedValue({ trash: { enabled: false, days: 30 } });
    await expect(sut.trash(auth, ['a'])).rejects.toThrow();
    expect(assets.deleteAll).not.toHaveBeenCalled();
  });

  it('an item that stays in Boards is not counted as freed, and Undo puts it back in Photos', async () => {
    assets.deleteAll.mockResolvedValue({ keptInBoards: ['a'] });
    await sut.trash(auth, ['a']);
    expect(repository.setKept).toHaveBeenCalledWith('owner', ['a']);
    expect(repository.changeLedger).toHaveBeenCalledWith('owner', {}, []);

    repository.takeKept.mockResolvedValue(['a']);
    const result = await sut.restore(auth, ['a']);
    expect(assets.updateAll).toHaveBeenCalledWith(auth, { ids: ['a'], libraryScope: LibraryScope.Both });
    expect(trash.restoreAssets).not.toHaveBeenCalled();
    expect(result).toEqual({ count: 1 });
  });

  it('never favourites or trashes photos of another account', async () => {
    repository.getFavorites.mockResolvedValue(new Map());
    await sut.decideRewind(auth, { date: DATE, assetIds: ['other'], decision: 'favourite' });
    expect(assets.updateAll).not.toHaveBeenCalled();
    expect(repository.setRewind).toHaveBeenCalledWith('owner', []);
  });

  it('undo takes a trashed photo out of the trash and forgets the decision', async () => {
    repository.getRewindRecords.mockResolvedValue(
      new Map([['a', { date: DATE, decision: 'trash', wasFavorite: false }]]),
    );
    const result = await sut.decideRewind(auth, { date: DATE, assetIds: ['a'], decision: 'undo' });
    expect(trash.restoreAssets).toHaveBeenCalledWith(auth, { ids: ['a'] });
    expect(repository.changeLedger).toHaveBeenCalledWith('owner', {}, ['a']);
    expect(repository.clearRewind).toHaveBeenCalledWith('owner', ['a']);
    expect(result).toEqual({ count: 1 });
  });

  it('undo leaves a photo that was already a favourite a favourite', async () => {
    repository.getRewindRecords.mockResolvedValue(
      new Map([['a', { date: DATE, decision: 'favourite', wasFavorite: true }]]),
    );
    await sut.decideRewind(auth, { date: DATE, assetIds: ['a'], decision: 'undo' });
    expect(assets.updateAll).not.toHaveBeenCalled();
  });

  it('changing favourite to keep takes back the favourite Rewind added', async () => {
    repository.getRewindRecords.mockResolvedValue(
      new Map([['a', { date: DATE, decision: 'favourite', wasFavorite: false }]]),
    );
    await sut.decideRewind(auth, { date: DATE, assetIds: ['a'], decision: 'keep' });
    expect(assets.updateAll).toHaveBeenCalledWith(auth, { ids: ['a'], isFavorite: false });
    expect(repository.setRewind).toHaveBeenCalledWith('owner', [
      { assetId: 'a', record: { date: DATE, decision: 'keep', wasFavorite: false } },
    ]);
  });

  it("ignores yesterday's decisions", async () => {
    repository.getRewindRecords.mockResolvedValue(
      new Map([['a', { date: '2025-12-10', decision: 'trash', wasFavorite: false }]]),
    );
    await sut.decideRewind(auth, { date: DATE, assetIds: ['a'], decision: 'undo' });
    expect(trash.restoreAssets).not.toHaveBeenCalled();
  });

  it('looks for receipts at the score Balanced needs with the configured model, not a fixed CLIP score', async () => {
    repository.countLane = vi.fn().mockResolvedValue({ count: 0, bytes: 0 });
    repository.getLane = vi.fn().mockResolvedValue([]);
    await sut.getLane(auth, 'documents', { page: 1, size: 10 });
    expect(classification.tidyUpThreshold).toHaveBeenCalledWith('balanced');
    expect(repository.getLane).toHaveBeenCalledWith(
      expect.objectContaining({ visual: [expect.objectContaining({ reason: 'document', threshold: 0.09 })] }),
      expect.anything(),
    );
  });

  it('settles freed space once the trash has emptied', async () => {
    repository.getLedger.mockResolvedValue({ since: '2026-01-01', freedBytes: 100, pending: { a: 10, b: 20, c: 30 } });
    // a is gone for good, b still in the trash, c was put back
    repository.getTrashState.mockResolvedValue(
      new Map([
        ['b', true],
        ['c', false],
      ]),
    );
    const freed = await (sut as any).settle('owner');
    expect(freed).toEqual({ bytes: 110, since: '2026-01-01', inTrashBytes: 20 });
    expect(repository.changeLedger).toHaveBeenCalledWith('owner', {}, ['c'], ['a']);
  });
});
