import { BadRequestException, Injectable } from '@nestjs/common';
import type { AuthDto } from 'src/dtos/auth.dto.js';
import type { SearchFilter } from 'src/dtos/search.dto.js';
import {
  RewindDecision,
  TidyCountDto,
  TidyLane,
  TidyLanePageDto,
  TidyLaneQueryDto,
  TidyQueueDto,
  TidyRewindDecideDto,
  TidyRewindDto,
  TidyRewindTotalsDto,
  TidySummaryDto,
} from 'src/dtos/tidy.dto.js';
import { LibraryScope } from 'src/enum.js';
import { LoggingRepository } from 'src/repositories/logging.repository.js';
import { LaneCriteria, RewindRecord, RewindRow, TidyRepository } from 'src/repositories/tidy.repository.js';
import { AssetService } from 'src/services/asset.service.js';
import { ClassificationService } from 'src/services/classification.service.js';
import { TIDY_UP_PRESETS } from 'src/services/tidy-up.service.js';
import { TrashService } from 'src/services/trash.service.js';
import { getHiddenContentQueryOptions } from 'src/utils/hidden-content.js';

const isLeap = (year: number) => year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
const pad = (value: number) => String(value).padStart(2, '0');
const EARLIEST_YEAR = 1900;

/**
 * The dates Rewind looks back on for `date` (YYYY-MM-DD): the same day and month in every earlier year.
 * 29 February is looked back on in leap years, and on 28 February in the years between.
 */
export const rewindDates = (date: string, earliest = EARLIEST_YEAR): string[] => {
  const [year, month, day] = date.split('-').map(Number);
  const dates: string[] = [];
  for (let past = year - 1; past >= earliest; past--) {
    if (!(month === 2 && day === 29) || isLeap(past)) {
      dates.push(`${past}-${pad(month)}-${pad(day)}`);
    }
    if (month === 2 && day === 28 && !isLeap(year) && isLeap(past)) {
      dates.push(`${past}-02-29`);
    }
  }
  return dates;
};

const yearOf = (row: RewindRow) => new Date(row.localDateTime).getUTCFullYear();

/** Rewind's figures for the hub and the done screen. */
export const rewindTotals = (date: string, rows: RewindRow[]): TidyRewindTotalsDto => {
  const years = new Map<number, number>();
  const count = (decision: RewindDecision) => rows.filter((row) => row.rewind?.decision === decision).length;
  for (const row of rows) {
    years.set(yearOf(row), (years.get(yearOf(row)) ?? 0) + 1);
  }
  return {
    date,
    total: rows.length,
    years: [...years].map(([year, count]) => ({ year, count })).toSorted((a, b) => b.year - a.year),
    decided: rows.filter((row) => row.rewind).length,
    kept: count('keep'),
    favourited: count('favourite'),
    trashed: count('trash'),
    trashedBytes: rows.filter((row) => row.rewind?.decision === 'trash').reduce((sum, row) => sum + row.bytes, 0),
  };
};

const NO_CAMERA: SearchFilter = { make: { eq: null }, model: { eq: null } };
const NO_PEOPLE: SearchFilter = { hasPeople: { eq: false } };
/** Pictures saved from a browser: no camera, nobody in them, and a downloaded file's name or folder. */
const DOWNLOADS: SearchFilter = {
  ...NO_CAMERA,
  ...NO_PEOPLE,
  or: [{ originalFileName: { startsWith: 'download' } }, { originalPath: { like: '/Download' } }],
};

const QUEUE_ORDER: TidyLane[] = ['videos', 'blurry', 'screenshots', 'documents', 'memes', 'bursts'];
// ponytail: each pile's count and size are kept per person (and what their session hides) for ten minutes
// (FL-975), so paging a pile never recounts it; Tidy's own trash and restore clear them. Changes made elsewhere
// show within ten minutes. Move to a shared cache if the server ever runs twice.
const QUEUE_CACHE_MS = 10 * 60 * 1000;

/**
 * Tidy (FL-971, FL-975, FL-992): the daily Rewind, the cleanup queues and the clutter lanes. Every list is the
 * signed-in person's own photos. Nothing is deleted: "trash" is the normal move to trash (refused while the trash
 * is off), never removed from a phone; nothing moves until the person presses a button.
 */
@Injectable()
export class TidyService {
  private countCache = new Map<string, { at: number; count: number; bytes: number }>();

  constructor(
    private logger: LoggingRepository,
    private repository: TidyRepository,
    private classification: ClassificationService,
    private assets: AssetService,
    private trashService: TrashService,
  ) {
    this.logger.setContext(TidyService.name);
  }

  async getSummary(auth: AuthDto, date: string): Promise<TidySummaryDto> {
    const [rows, queues, freed] = await Promise.all([
      this.repository.getRewind(auth.user.id, rewindDates(date), date, getHiddenContentQueryOptions(auth)),
      this.getQueues(auth),
      this.settle(auth.user.id),
    ]);
    return { rewind: rewindTotals(date, rows), queues, freed };
  }

  async getRewind(auth: AuthDto, date: string): Promise<TidyRewindDto> {
    const rows = await this.repository.getRewind(
      auth.user.id,
      rewindDates(date),
      date,
      getHiddenContentQueryOptions(auth),
    );
    return {
      totals: rewindTotals(date, rows),
      items: rows.map((row) => ({
        id: row.id,
        year: yearOf(row),
        localDateTime: new Date(row.localDateTime).toISOString(),
        isFavorite: row.isFavorite,
        wasFavorite: row.rewind ? row.rewind.wasFavorite : row.isFavorite,
        decision: row.rewind?.decision ?? null,
        city: row.city,
        bytes: row.bytes,
      })),
    };
  }

  /**
   * Keep, favourite or trash photos as the person decides, one press at a time; undo puts back what Rewind did
   * to them today (out of the trash, or no longer a favourite if Rewind made it one). A new decision on a photo
   * first undoes the old one.
   */
  async decideRewind(auth: AuthDto, { date, assetIds, decision }: TidyRewindDecideDto): Promise<TidyCountDto> {
    const ids = [...new Set(assetIds)];
    const records = await this.repository.getRewindRecords(auth.user.id, ids);
    const today = (id: string) => (records.get(id)?.date === date ? records.get(id) : undefined);

    const changing = ids.filter((id) => today(id) && today(id)!.decision !== decision);
    await this.revert(
      auth,
      changing.map((id) => [id, today(id)!]),
    );
    if (decision === 'undo') {
      return { count: changing.length };
    }

    const fresh = ids.filter((id) => today(id)?.decision !== decision);
    if (fresh.length === 0) {
      return { count: 0 };
    }
    const favourites = await this.repository.getFavorites(auth.user.id, fresh);
    const owned = fresh.filter((id) => favourites.has(id));
    if (decision === 'favourite') {
      const toMark = owned.filter((id) => !favourites.get(id));
      if (toMark.length > 0) {
        await this.assets.updateAll(auth, { ids: toMark, isFavorite: true });
      }
    } else if (decision === 'trash') {
      await this.trash(auth, owned);
    }
    await this.repository.setRewind(
      auth.user.id,
      owned.map((assetId) => ({ assetId, record: { date, decision, wasFavorite: !!favourites.get(assetId) } })),
    );
    return { count: owned.length };
  }

  async getLane(auth: AuthDto, lane: TidyLane, { page, size }: TidyLaneQueryDto): Promise<TidyLanePageDto> {
    const { criteria, available } = await this.criteria(auth, lane);
    const offset = (page - 1) * size;
    const [totals, items] = await Promise.all([
      this.count(auth, criteria),
      this.repository.getLane(criteria, { offset, limit: size }),
    ]);
    return {
      lane,
      total: totals.count,
      bytes: totals.bytes,
      available,
      items: items.map((item) => ({
        ...item,
        localDateTime: new Date(item.localDateTime).toISOString(),
        durationMs: item.durationMs === null ? null : Number(item.durationMs),
      })),
      nextPage: items.length === size && offset + items.length < totals.count ? page + 1 : null,
    };
  }

  /**
   * Move photos to trash from a lane or queue, counting the space they free for "Freed so far". Refused while
   * the trash is turned off: there a move would be a permanent delete, which Tidy never does.
   */
  async trash(auth: AuthDto, assetIds: string[]): Promise<TidyCountDto> {
    if (assetIds.length === 0) {
      return { count: 0 };
    }
    const { trash } = await this.assets.getConfig({ withCache: true });
    if (!trash.enabled) {
      throw new BadRequestException('The trash is turned off, so Tidy cannot move photos to it');
    }
    const bytes = await this.repository.getFreeableBytes(auth.user.id, assetIds);
    // Photos only: an item that also shows in Boards stays there (FL-1986); Undo puts it back in Photos
    const result = await this.assets.deleteAll(auth, {
      ids: bytes.keys().toArray(),
      force: false,
      libraryScope: LibraryScope.Personal,
    });
    const kept = new Set(result?.keptInBoards);
    await this.repository.setKept(auth.user.id, [...kept]);
    await this.repository.changeLedger(
      auth.user.id,
      Object.fromEntries([...bytes].filter(([id]) => !kept.has(id))),
      [],
    );
    this.forget(auth.user.id);
    return { count: bytes.size };
  }

  /** Undo a move Tidy made: out of the trash, or back into Photos for an item that stayed in Boards. */
  async restore(auth: AuthDto, assetIds: string[]): Promise<TidyCountDto> {
    if (assetIds.length === 0) {
      return { count: 0 };
    }
    const kept = new Set(await this.repository.takeKept(auth.user.id, assetIds));
    if (kept.size > 0) {
      await this.assets.updateAll(auth, { ids: [...kept], libraryScope: LibraryScope.Both });
    }
    const trashed = assetIds.filter((id) => !kept.has(id));
    const { count } = trashed.length > 0 ? await this.trashService.restoreAssets(auth, { ids: trashed }) : { count: 0 };
    await this.repository.changeLedger(auth.user.id, {}, trashed);
    this.forget(auth.user.id);
    return { count: count + kept.size };
  }

  /* ---------------- internals ---------------- */

  private async revert(auth: AuthDto, changes: [string, RewindRecord][]) {
    if (changes.length === 0) {
      return;
    }
    const trashed = changes.filter(([, record]) => record.decision === 'trash').map(([id]) => id);
    const favourited = changes
      .filter(([, record]) => record.decision === 'favourite' && !record.wasFavorite)
      .map(([id]) => id);
    if (trashed.length > 0) {
      await this.restore(auth, trashed);
    }
    if (favourited.length > 0) {
      await this.assets.updateAll(auth, { ids: favourited, isFavorite: false });
    }
    await this.repository.clearRewind(
      auth.user.id,
      changes.map(([id]) => id),
    );
  }

  private async getQueues(auth: AuthDto): Promise<TidyQueueDto[]> {
    const queues: TidyQueueDto[] = [];
    // one pile at a time: on a large library each is a full read of the owner's photos
    for (const lane of QUEUE_ORDER) {
      const { criteria, available } = await this.criteria(auth, lane);
      const { count, bytes } = await this.count(auth, criteria);
      queues.push({ key: lane, count, bytes, available });
    }
    return queues;
  }

  /** A pile's count and size, from the ten-minute cache when there. */
  private async count(auth: AuthDto, criteria: LaneCriteria) {
    const key = `${auth.user.id}|${criteria.lane}|${JSON.stringify(criteria.hidden)}`;
    const cached = this.countCache.get(key);
    if (cached && Date.now() - cached.at < QUEUE_CACHE_MS) {
      return cached;
    }
    const fresh = { at: Date.now(), ...(await this.repository.countLane(criteria)) };
    this.countCache.set(key, fresh);
    return fresh;
  }

  private forget(ownerId: string) {
    for (const key of this.countCache.keys()) {
      if (key.startsWith(`${ownerId}|`)) {
        this.countCache.delete(key);
      }
    }
  }

  /**
   * What each lane looks for. Screenshots, receipts, memes and blurry shots use Tidy up's kinds (FL-1469) at
   * their balanced setting; memes also take forwarded chat pictures and downloads.
   */
  private async criteria(auth: AuthDto, lane: TidyLane): Promise<{ criteria: LaneCriteria; available: boolean }> {
    const criteria: LaneCriteria = {
      lane,
      ownerId: auth.user.id,
      hidden: getHiddenContentQueryOptions(auth),
      visual: [],
      filters: [],
    };
    const visual = async (reason: string, kind: 'documents' | 'memes') => {
      const preset = TIDY_UP_PRESETS[kind];
      const vectors = await this.classification.encodePhrases(preset.phrases);
      if (vectors) {
        // the score Balanced needs with the configured model: SigLIP scores sit far below CLIP's
        const threshold = await this.classification.tidyUpThreshold('balanced');
        criteria.visual.push({ reason, vectors, threshold, filter: preset.filter('balanced') });
      }
      return !!vectors;
    };

    switch (lane) {
      case 'screenshots': {
        criteria.filters.push({ reason: 'screenshot', filter: TIDY_UP_PRESETS.screenshots.filter('balanced') });
        return { criteria, available: true };
      }
      case 'documents': {
        return { criteria, available: await visual('document', 'documents') };
      }
      case 'memes': {
        criteria.filters.push(
          { reason: 'chat', filter: TIDY_UP_PRESETS.chat.filter('balanced') },
          { reason: 'download', filter: DOWNLOADS },
        );
        await visual('meme', 'memes');
        return { criteria, available: true };
      }
      case 'blurry': {
        criteria.filters.push({ reason: 'out-of-focus', filter: TIDY_UP_PRESETS.accidental.filter('balanced') });
        return { criteria, available: true };
      }
      default: {
        return { criteria, available: true };
      }
    }
  }

  /** "Freed so far": photos Tidy trashed that are now gone for good; drop those put back or kept in Boards. */
  private async settle(ownerId: string): Promise<TidySummaryDto['freed']> {
    const ledger = await this.repository.getLedger(ownerId);
    const ids = Object.keys(ledger.pending);
    const state = await this.repository.getTrashState(ids);
    let freed = 0;
    let inTrash = 0;
    const gone: string[] = [];
    const back: string[] = [];
    for (const id of ids) {
      const inTrashNow = state.get(id);
      if (inTrashNow === undefined) {
        freed += ledger.pending[id];
        gone.push(id);
      } else if (inTrashNow) {
        inTrash += ledger.pending[id];
      } else {
        back.push(id);
      }
    }
    if (gone.length > 0 || back.length > 0) {
      await this.repository.changeLedger(ownerId, {}, back, gone);
    }
    return { bytes: ledger.freedBytes + freed, since: ledger.since, inTrashBytes: inTrash };
  }
}
