import { Injectable } from '@nestjs/common';
import { Kysely, type Transaction, sql } from 'kysely';
import { InjectKysely } from 'nestjs-kysely';
import type { DateLock } from 'src/schema/tables/date-fix.table.js';
import type { DateFinding, DateFindingCause, DateScanRow } from 'src/utils/date-doctor.js';
import type { DateAccuracy, DateDetail } from 'src/utils/date.js';
import { DummyValue, GenerateSql } from 'src/decorators.js';
import { JobName, QueueName } from 'src/enum.js';
import { publicationDatabase } from 'src/queue/transaction.js';
import { DB } from 'src/schema/index.js';
import { lockAssetRowsForExif } from 'src/utils/database.js';
import { hasDateToCheck } from 'src/utils/date-sanity.js';
import { isDefaultVisible } from 'src/utils/locked.js';

export type DateFindingRow = DateFinding & { createdAt: Date };

/** FL-930: a photo's date as a fix reads it, with what it had before an earlier fix that is still in place. */
export type DateFixCurrent = {
  assetId: string;
  takenAt: Date;
  localDateTime: Date;
  dateTimeOriginal: Date | null;
  timeZone: string | null;
  /** FL-936: `year` or `decade` when that is all the date says. */
  dateAccuracy: DateAccuracy | null;
  /** FL-1814: `month` or `about` beside a `year` date. */
  dateDetail: DateDetail | null;
  /** Which of the date and zone are locked now. */
  locks: DateLock[];
  earlier: Omit<
    DateFixWrite,
    | 'assetId'
    | 'currentTakenAt'
    | 'currentLocalDateTime'
    | 'currentZone'
    | 'newDate'
    | 'newZone'
    | 'newLocalDateTime'
    | 'newDateAccuracy'
    | 'newDateDetail'
  > | null;
};

/** FL-930: one photo of an Apply. `current*` must still hold when it is written, or the photo is left alone. */
export type DateFixWrite = {
  assetId: string;
  currentTakenAt: Date;
  currentLocalDateTime: Date;
  currentZone: string | null;
  previousDate: Date | null;
  previousZone: string | null;
  previousTakenAt: Date;
  previousLocalDateTime: Date;
  previousLocks: DateLock[];
  previousDateAccuracy: DateAccuracy | null;
  previousDateDetail: DateDetail | null;
  newDate: Date;
  newZone: string | null;
  newLocalDateTime: Date;
  /** FL-936: null for an exact date, which every fix but a year or a decade gives. */
  newDateAccuracy: DateAccuracy | null;
  /** FL-1814: `month` or `about` with a `year` fix; null for every other. */
  newDateDetail: DateDetail | null;
};

/** FL-930: an open proposal, with the date and zone the photo had when the scan made it. */
export type DateProposal = {
  assetId: string;
  cause: DateFindingCause;
  proposedDate: Date;
  proposedZone: string | null;
  currentDate: Date;
  currentZone: string | null;
};

/** FL-930: what an Apply was asked to do, kept with its batch. */
export type DateFixAsked = {
  cause: DateFindingCause | null;
  shiftMinutes: number | null;
  timeZone: string | null;
  dateAccuracy: DateAccuracy | null;
  periodStart: number | null;
};

/** FL-930: work that commits with the date change: partner copies, sidecars. */
export type DateFixEffects = (tx: Transaction<DB>, assetIds: string[]) => Promise<void>;

const asJson = (rows: unknown[]) => JSON.stringify(rows);

/** The month of a photo's clock time, exactly as `asset_owner_taken_page_idx` keys it. */
const TAKEN_MONTH = sql<Date>`(date_trunc('MONTH', asset."localDateTime" AT TIME ZONE 'UTC') AT TIME ZONE 'UTC')`;

/** FL-912: the Date & Time Doctor's reads and its findings. */
/**
 * The photo's `lock` (`asset_exif` and `asset` in scope) is set by hand. Not a lock an undone Doctor fix holds only until
 * its sidecar is rewritten (`releaseDateLock`): from the moment the undo commits, the photo is as it was before the fix,
 * and a scan run before the sidecar job would otherwise pass over it as dated by hand. Such a lock is one the photo
 * did not have before the fix, on a photo still holding exactly the values the undo put back. Once that date lock is
 * released by the sidecar or explicitly re-locked by hand (`settleUndoneDateLocks`), `previousLocks` records it so
 * subsequent manual re-locks are respected while unrelated EXIF writes (such as descriptions) keep undo eligibility.
 */
const lockedByHand = (lock: DateLock) => sql<boolean>`(
  coalesce(${sql.lit(lock)} = any(asset_exif."lockedProperties"), false)
  and not exists (
    select 1 from date_fix_item undone_item
    join date_fix_batch undone_batch on undone_batch.id = undone_item."batchId"
    where undone_item."assetId" = asset.id and undone_batch."undoneAt" is not null
      and not (${sql.lit(lock)} = any(undone_item."previousLocks"))
      and undone_item."previousTakenAt" = asset."fileCreatedAt"
      and undone_item."previousLocalDateTime" = asset."localDateTime"
      and undone_item."previousZone" is not distinct from asset_exif."timeZone"
  )
)`;

@Injectable()
export class DateDoctorRepository {
  constructor(@InjectKysely() private db: Kysely<DB>) {
    // a scan's findings commit with the job that found them, never from an attempt the queue gave up on
    this.db = publicationDatabase(this.db);
  }

  /** Everyone who owns a photo, for the weekly scan. */
  @GenerateSql()
  async getOwnerIds(): Promise<string[]> {
    const rows = await this.db.selectFrom('user').select('id').where('deletedAt', 'is', null).execute();
    return rows.map(({ id }) => id);
  }

  /**
   * The months (by clock time, as the timeline groups them) the owner has photos in, oldest first: a scan reads one
   * month at a time (`getScanRows` with a window) rather than the whole library at once.
   */
  @GenerateSql({ params: [DummyValue.UUID] })
  async getScanMonths(ownerId: string): Promise<Date[]> {
    const rows = await this.db
      .selectFrom('asset')
      .select(TAKEN_MONTH.as('month'))
      .distinct()
      .where('asset.ownerId', '=', ownerId)
      .where('asset.deletedAt', 'is', null)
      .orderBy('month')
      .execute();
    return rows.map(({ month }) => new Date(month));
  }

  /**
   * One owner's photos as the Doctor reads them, and as the timeline counts them: with an EXIF row, their own, not in
   * Trash, on the timeline or in the archive and not locked (`isDefaultVisible`; the hidden halves of Live Photos are
   * left out too). A partner's copy that still follows its source's date is left out: its date is the source's.
   * With `window`, only photos whose clock time is in `[from, to)`.
   */
  @GenerateSql({ params: [DummyValue.UUID, { from: DummyValue.DATE, to: DummyValue.DATE }] })
  getScanRows(ownerId: string, window?: { from: Date; to: Date }): Promise<DateScanRow[]> {
    return (
      this.db
        .selectFrom('asset')
        .innerJoin('asset_exif', 'asset_exif.assetId', 'asset.id')
        .select([
          'asset.id',
          'asset.originalFileName',
          'asset.fileCreatedAt as takenAt',
          'asset.localDateTime',
          'asset_exif.timeZone',
          'asset_exif.latitude',
          'asset_exif.longitude',
          'asset_exif.make',
          'asset_exif.model',
          'asset_exif.offsetTimeOriginal',
          'asset_exif.offsetTime',
          lockedByHand('dateTimeOriginal').as('dateLocked'),
          lockedByHand('timeZone').as('zoneLocked'),
          hasDateToCheck('asset').as('toCheck'),
        ])
        .where('asset.ownerId', '=', ownerId)
        .where('asset.deletedAt', 'is', null)
        // FL-936: a photo dated to a year or a decade has no clock to doubt, and vouches for no neighbour's zone
        .where('asset.dateAccuracy', 'is', null)
        .where(isDefaultVisible('asset'))
        .where(
          sql<boolean>`not exists (select 1 from public.asset_origin o where o."assetId" = asset.id and o.following
          and o."sourceAssetId" is not null and not ('dateTimeOriginal' = any(o."overriddenFields")))`,
        )
        .$if(!!window, (qb) =>
          qb
            // the months the window touches, as `asset_owner_taken_page_idx` holds them, then the window itself
            .where(
              TAKEN_MONTH,
              '>=',
              sql<Date>`date_trunc('MONTH', ${window!.from}::timestamptz at time zone 'UTC') at time zone 'UTC'`,
            )
            .where(
              TAKEN_MONTH,
              '<=',
              sql<Date>`date_trunc('MONTH', ${window!.to}::timestamptz at time zone 'UTC') at time zone 'UTC'`,
            )
            .where('asset.localDateTime', '>=', window!.from)
            .where('asset.localDateTime', '<', window!.to),
        )
        .execute() as Promise<DateScanRow[]>
    );
  }

  /**
   * A scan's result replaces the owner's open findings. A dismissed finding stays, and the same cause is not raised
   * again for that photo.
   */
  async replaceFindings(ownerId: string, findings: DateFinding[]): Promise<void> {
    await this.db.transaction().execute(async (tx) => {
      await tx
        .deleteFrom('asset_date_finding')
        .where('dismissedAt', 'is', null)
        .where('assetId', 'in', (eb) => eb.selectFrom('asset').select('id').where('ownerId', '=', ownerId))
        .execute();
      // ponytail: one statement per 1,000 rows keeps the bind count far below Postgres's 65,535
      for (let i = 0; i < findings.length; i += 1000) {
        await tx
          .insertInto('asset_date_finding')
          .values(findings.slice(i, i + 1000))
          .onConflict((oc) => oc.columns(['assetId', 'cause']).doNothing())
          .execute();
      }
    });
  }

  /**
   * FL-943: a scan of the owner's photos is waiting or running, so the page says it is checking. Only live scans are
   * read (`job_live_queue`), never the queue's history.
   */
  @GenerateSql({ params: [DummyValue.UUID] })
  async isScanning(ownerId: string): Promise<boolean> {
    const row = await this.db
      .selectFrom('job')
      .select('id')
      .where('queue', '=', QueueName.IntegrityCheck)
      .where('state', 'in', ['pending', 'waiting', 'active'])
      .where('name', '=', JobName.DateDoctorScan)
      .where(sql<string>`data->>'userId'`, '=', ownerId)
      .limit(1)
      .executeTakeFirst();
    return !!row;
  }

  /** The owner's open findings, a shoot (camera and day) together, newest day first. */
  @GenerateSql({ params: [DummyValue.UUID] })
  getFindings(ownerId: string): Promise<DateFindingRow[]> {
    return (
      this.db
        .selectFrom('asset_date_finding')
        .innerJoin('asset', 'asset.id', 'asset_date_finding.assetId')
        .selectAll('asset_date_finding')
        .where('asset.ownerId', '=', ownerId)
        .where('asset.deletedAt', 'is', null)
        .where('asset_date_finding.dismissedAt', 'is', null)
        // a photo locked or hidden since the scan stays out until the next one drops it
        .where(isDefaultVisible('asset'))
        // FL-930: a photo still carrying a fix is out; undoing the fix brings its findings back
        .where(({ not, exists, selectFrom }) =>
          not(
            exists(
              selectFrom('date_fix_item')
                .innerJoin('date_fix_batch', 'date_fix_batch.id', 'date_fix_item.batchId')
                .innerJoin('asset_exif', 'asset_exif.assetId', 'date_fix_item.assetId')
                .select('date_fix_item.assetId')
                .whereRef('date_fix_item.assetId', '=', 'asset.id')
                .where('date_fix_batch.undoneAt', 'is', null)
                .whereRef('date_fix_item.newDate', '=', 'asset.fileCreatedAt')
                .whereRef('date_fix_item.newLocalDateTime', '=', 'asset.localDateTime')
                .where(sql<boolean>`date_fix_item."newZone" is not distinct from asset_exif."timeZone"`),
            ),
          ),
        )
        .orderBy(sql`right(asset_date_finding."groupKey", 10)`, 'desc')
        .orderBy('asset_date_finding.groupKey')
        .orderBy('asset_date_finding.currentDate')
        .orderBy('asset_date_finding.assetId')
        .execute() as Promise<DateFindingRow[]>
    );
  }

  /** FL-930: each of the owner's photos among `ids` with an open proposal that has a date: its surest one. */
  @GenerateSql({ params: [DummyValue.UUID, [DummyValue.UUID]] })
  getProposals(ownerId: string, ids: string[]) {
    return this.db
      .selectFrom('asset_date_finding')
      .innerJoin('asset', 'asset.id', 'asset_date_finding.assetId')
      .distinctOn('asset_date_finding.assetId')
      .select([
        'asset_date_finding.assetId',
        'asset_date_finding.cause',
        'asset_date_finding.proposedDate',
        'asset_date_finding.proposedZone',
        'asset_date_finding.currentDate',
        'asset_date_finding.currentZone',
      ])
      .where(sql<boolean>`asset_date_finding."assetId" = any(${ids}::uuid[])`)
      .where('asset.ownerId', '=', ownerId)
      .where('asset_date_finding.dismissedAt', 'is', null)
      .where('asset_date_finding.proposedDate', 'is not', null)
      .orderBy('asset_date_finding.assetId')
      .orderBy('asset_date_finding.confidence', 'desc')
      .orderBy('asset_date_finding.cause')
      .execute() as Promise<DateProposal[]>;
  }

  /**
   * FL-930: the owner's photos among `ids` (not in Trash, with an EXIF row) as a fix reads them. `earlier` is the
   * newest batch not undone whose fix the photo still has: a second fix keeps what the photo had before the first.
   */
  @GenerateSql({ params: [DummyValue.UUID, [DummyValue.UUID]] })
  async getCurrent(ownerId: string, ids: string[]): Promise<DateFixCurrent[]> {
    const rows = await this.db
      .selectFrom('asset')
      .innerJoin('asset_exif', 'asset_exif.assetId', 'asset.id')
      .leftJoinLateral(
        (eb) =>
          eb
            .selectFrom('date_fix_item')
            .innerJoin('date_fix_batch', 'date_fix_batch.id', 'date_fix_item.batchId')
            .select([
              'date_fix_item.previousDate',
              'date_fix_item.previousZone',
              'date_fix_item.previousTakenAt',
              'date_fix_item.previousLocalDateTime',
              'date_fix_item.previousLocks',
              'date_fix_item.previousDateAccuracy',
              'date_fix_item.previousDateDetail',
            ])
            .whereRef('date_fix_item.assetId', '=', 'asset.id')
            .whereRef('date_fix_batch.userId', '=', 'asset.ownerId')
            .where('date_fix_batch.undoneAt', 'is', null)
            .whereRef('date_fix_item.newDate', '=', 'asset.fileCreatedAt')
            .whereRef('date_fix_item.newLocalDateTime', '=', 'asset.localDateTime')
            .where(sql<boolean>`date_fix_item."newZone" is not distinct from asset_exif."timeZone"`)
            // FL-1814: January, "around" and a plain year are the same moment; only these tell them apart
            .where(sql<boolean>`date_fix_item."newDateAccuracy" is not distinct from asset."dateAccuracy"`)
            .where(sql<boolean>`date_fix_item."newDateDetail" is not distinct from asset."dateDetail"`)
            .orderBy('date_fix_batch.createdAt', 'desc')
            .limit(1)
            .as('earlier'),
        (join) => join.onTrue(),
      )
      .select([
        'asset.id as assetId',
        'asset.fileCreatedAt as takenAt',
        'asset.localDateTime',
        'asset_exif.dateTimeOriginal',
        'asset_exif.timeZone',
        'asset.dateAccuracy',
        'asset.dateDetail',
        sql<DateLock[]>`array(select property from unnest(coalesce(asset_exif."lockedProperties", '{}')) property
          where property in ('dateTimeOriginal', 'timeZone') order by property)`.as('locks'),
        'earlier.previousDate',
        'earlier.previousZone',
        'earlier.previousTakenAt',
        'earlier.previousLocalDateTime',
        'earlier.previousLocks',
        'earlier.previousDateAccuracy',
        'earlier.previousDateDetail',
      ])
      .where(sql<boolean>`asset.id = any(${ids}::uuid[])`)
      .where('asset.ownerId', '=', ownerId)
      .where('asset.deletedAt', 'is', null)
      .execute();
    return rows.map(
      ({
        previousDate,
        previousZone,
        previousTakenAt,
        previousLocalDateTime,
        previousLocks,
        previousDateAccuracy,
        previousDateDetail,
        ...row
      }) => ({
        ...(row as Omit<DateFixCurrent, 'earlier'>),
        earlier:
          previousTakenAt && previousLocalDateTime
            ? {
                previousDate: previousDate as Date | null,
                previousZone,
                previousTakenAt: previousTakenAt as Date,
                previousLocalDateTime: previousLocalDateTime as Date,
                previousLocks: (previousLocks ?? []) as DateLock[],
                previousDateAccuracy: previousDateAccuracy ?? null,
                previousDateDetail: previousDateDetail ?? null,
              }
            : null,
      }),
    );
  }

  /**
   * FL-930: writes the new dates and zones, locked, and records them as one batch with what was asked. A photo whose
   * date moved since it was read is left out. Returns the batch and the photos written, or nothing when none was.
   */
  async applyFixes(ownerId: string, items: DateFixWrite[], asked: DateFixAsked, effects: DateFixEffects) {
    return this.db.transaction().execute(async (tx) => {
      // FL-2046: the asset rows before their exif rows, as metadata extraction takes them
      await lockAssetRowsForExif(
        tx,
        items.map(({ assetId }) => assetId),
      );
      // the EXIF rows are held from the zone check to the write, so an edit of the zone alone cannot slip in between
      await sql`select "assetId" from asset_exif where "assetId" = any(${items.map(({ assetId }) => assetId)}::uuid[])
        order by "assetId" for update`.execute(tx);
      const { rows } = await sql<{
        id: string;
      }>`update asset set "fileCreatedAt" = v."newDate", "localDateTime" = v."newLocalDateTime",
          "dateAccuracy" = v."newDateAccuracy", "dateDetail" = v."newDateDetail"
        from jsonb_to_recordset(${asJson(items)}::text::jsonb) as v("assetId" uuid, "currentTakenAt" timestamptz,
          "currentLocalDateTime" timestamptz, "currentZone" text, "newDate" timestamptz, "newLocalDateTime" timestamptz,
          "newDateAccuracy" text, "newDateDetail" text)
        where asset.id = v."assetId" and asset."ownerId" = ${ownerId}::uuid and asset."deletedAt" is null
          and asset."fileCreatedAt" = v."currentTakenAt" and asset."localDateTime" = v."currentLocalDateTime"
          and exists (select 1 from asset_exif exif where exif."assetId" = asset.id
            and exif."timeZone" is not distinct from v."currentZone")
        returning asset.id`.execute(tx);
      if (rows.length === 0) {
        return;
      }
      const written = new Set(rows.map(({ id }) => id));
      const kept = items.filter(({ assetId }) => written.has(assetId));
      await sql`update asset_exif set "dateTimeOriginal" = v."newDate", "timeZone" = v."newZone",
          "lockedProperties" = nullif(array(select distinct unnest(asset_exif."lockedProperties"
            || array['dateTimeOriginal', 'timeZone']::varchar[])), '{}')
        from jsonb_to_recordset(${asJson(kept)}::text::jsonb) as v("assetId" uuid, "newDate" timestamptz, "newZone" text)
        where asset_exif."assetId" = v."assetId"`.execute(tx);
      const batch = await tx
        .insertInto('date_fix_batch')
        .values({ userId: ownerId, count: kept.length, ...asked })
        .returningAll()
        .executeTakeFirstOrThrow();
      // ponytail: 1,000 rows (10,000 binds) a statement keeps far below Postgres's 65,535
      for (let i = 0; i < kept.length; i += 1000) {
        await tx
          .insertInto('date_fix_item')
          .values(
            kept.slice(i, i + 1000).map((item) => ({
              batchId: batch.id,
              assetId: item.assetId,
              previousDate: item.previousDate,
              previousZone: item.previousZone,
              previousTakenAt: item.previousTakenAt,
              previousLocalDateTime: item.previousLocalDateTime,
              previousLocks: item.previousLocks,
              previousDateAccuracy: item.previousDateAccuracy,
              previousDateDetail: item.previousDateDetail,
              newDate: item.newDate,
              newZone: item.newZone,
              newLocalDateTime: item.newLocalDateTime,
              newDateAccuracy: item.newDateAccuracy,
              newDateDetail: item.newDateDetail,
            })),
          )
          .execute();
      }
      await effects(tx, [...written]);
      return { batch, assetIds: [...written] };
    });
  }

  /**
   * FL-930: puts back what the batch's photos had before, where the batch's date is still theirs (a later edit
   * wins), and marks it undone. The date stays locked until the sidecar has been rewritten (`releaseDateLock`).
   * Nothing when the owner has no such batch since `since`.
   */
  async undoBatch(
    ownerId: string,
    batchId: string,
    since: Date,
    effects: (tx: Transaction<DB>, restored: { assetId: string; previousLocks: DateLock[] }[]) => Promise<void>,
  ) {
    return this.db.transaction().execute(async (tx) => {
      const batch = await tx
        .selectFrom('date_fix_batch')
        .selectAll()
        .where('id', '=', batchId)
        .where('userId', '=', ownerId)
        .where('createdAt', '>=', since)
        .forUpdate()
        .executeTakeFirst();
      if (!batch) {
        return;
      }
      if (batch.undoneAt) {
        return { batch, restored: [], alreadyUndone: true };
      }
      const batchItems = await tx
        .selectFrom('date_fix_item')
        .select('assetId')
        .where('batchId', '=', batchId)
        .execute();
      const batchAssetIds = [...new Set(batchItems.map(({ assetId }) => assetId))];
      if (batchAssetIds.length > 0) {
        // FL-2046: lock asset rows before asset_exif rows in deterministic sorted order, matching applyFixes & metadata extraction
        await lockAssetRowsForExif(tx, batchAssetIds);
        await sql`select "assetId" from asset_exif where "assetId" = any(${batchAssetIds}::uuid[])
          order by "assetId" for update`.execute(tx);
      }
      const { rows: restored } = await sql<{ assetId: string; previousLocks: DateLock[] }>`update asset
        set "fileCreatedAt" = item."previousTakenAt", "localDateTime" = item."previousLocalDateTime",
          "dateAccuracy" = item."previousDateAccuracy", "dateDetail" = item."previousDateDetail"
        from date_fix_item item join asset_exif exif on exif."assetId" = item."assetId"
        where item."batchId" = ${batchId}::uuid and asset.id = item."assetId" and asset."ownerId" = ${ownerId}::uuid
          and asset."fileCreatedAt" = item."newDate" and asset."localDateTime" = item."newLocalDateTime"
          and exif."timeZone" is not distinct from item."newZone"
          and asset."dateAccuracy" is not distinct from item."newDateAccuracy"
          and asset."dateDetail" is not distinct from item."newDateDetail"
        returning asset.id as "assetId", item."previousLocks"`.execute(tx);
      if (restored.length > 0) {
        await sql`update asset_exif set "dateTimeOriginal" = item."previousDate", "timeZone" = item."previousZone"
          from date_fix_item item
          where item."batchId" = ${batchId}::uuid and asset_exif."assetId" = item."assetId"
            and item."assetId" = any(${restored.map(({ assetId }) => assetId)}::uuid[])`.execute(tx);
      }
      const undone = await tx
        .updateTable('date_fix_batch')
        .set({ undoneAt: sql<Date>`clock_timestamp()` })
        .where('id', '=', batchId)
        .returningAll()
        .executeTakeFirstOrThrow();
      await effects(tx, restored);
      return { batch: undone, restored, alreadyUndone: false };
    });
  }

  /** FL-930: the owner's batches since `since`, newest first. */
  @GenerateSql({ params: [DummyValue.UUID, DummyValue.DATE] })
  getBatches(ownerId: string, since: Date) {
    return this.db
      .selectFrom('date_fix_batch')
      .selectAll()
      .where('userId', '=', ownerId)
      .where('createdAt', '>=', since)
      .orderBy('createdAt', 'desc')
      .orderBy('id', 'desc')
      .execute();
  }

  /** FL-930: batches older than `before` can no longer be undone; removes them and their items. */
  async pruneBatches(before: Date): Promise<number> {
    // ponytail: one batch (at most MAX_DATE_FIXES items, through the cascade) a statement keeps each delete small
    let removed = 0;
    for (;;) {
      const result = await this.db
        .deleteFrom('date_fix_batch')
        .where('id', 'in', (eb) =>
          eb.selectFrom('date_fix_batch').select('id').where('createdAt', '<', before).orderBy('createdAt').limit(50),
        )
        .executeTakeFirst();
      const deleted = Number(result.numDeletedRows);
      if (deleted === 0) {
        return removed;
      }
      removed += deleted;
    }
  }

  /** FL-930: the photos a batch of the owner's holds, for the undo's access check. */
  @GenerateSql({ params: [DummyValue.UUID, DummyValue.UUID] })
  async getBatchAssetIds(ownerId: string, batchId: string): Promise<string[]> {
    const rows = await this.db
      .selectFrom('date_fix_item')
      .innerJoin('date_fix_batch', 'date_fix_batch.id', 'date_fix_item.batchId')
      .select('date_fix_item.assetId')
      .where('date_fix_batch.id', '=', batchId)
      .where('date_fix_batch.userId', '=', ownerId)
      .execute();
    return rows.map(({ assetId }) => assetId);
  }
}
