import { type Kysely, sql } from 'kysely';
import { InjectKysely } from 'nestjs-kysely';
import type { HiddenContentQueryOptions } from 'src/utils/hidden-content.js';
import { DummyValue, GenerateSql } from 'src/decorators.js';
import { DB } from 'src/schema/index.js';
import { asUuid, withExif, withHiddenContentFilter } from 'src/utils/database.js';
import { hasGoodDate } from 'src/utils/date-sanity.js';
import { displayPathSql } from 'src/utils/library-path.js';
import { isLocked, isTimelineVisible } from 'src/utils/locked.js';
import { escapeLikeTerm } from 'src/utils/trash-review.js';

/** The folder an original sits in: its path up to (not including) the last slash. */
const DIRECTORY_PATTERN = '^(.*/)[^/]*$';

/** How many items a folder's cover shows. */
const COVER_ASSETS = 4;

export type FolderSummaryRow = {
  path: string;
  count: number;
  size: number;
  coverAssetIds: string[];
  startDate: Date;
  endDate: Date;
  /** FL-1410: originals in this folder whose date cannot be right (`utils/date-sanity.ts`) */
  datesToCheck: number;
};

export class ViewRepository {
  constructor(@InjectKysely() private db: Kysely<DB>) {}

  /**
   * The owner's Timeline assets a folder view may list: nothing Locked (except, FL-195, the owner's own
   * revealed locks in an unlocked session), archived, trashed or (FL-46) hidden from the session, so a
   * folder never names an item its viewer could not open.
   */
  private folderAssets(userId: string, options?: HiddenContentQueryOptions) {
    return this.db
      .selectFrom('asset')
      .where('asset.ownerId', '=', asUuid(userId))
      .where(isTimelineVisible('asset', options?.revealLockedOwnerId))
      .where('asset.deletedAt', 'is', null)
      .where('asset.fileCreatedAt', 'is not', null)
      .where('asset.fileModifiedAt', 'is not', null)
      .where('asset.localDateTime', 'is not', null)
      .$call((qb) => withHiddenContentFilter(qb, options));
  }

  @GenerateSql({ params: [DummyValue.UUID] })
  async getUniqueOriginalPaths(userId: string, options?: HiddenContentQueryOptions) {
    const results = await this.db
      .selectFrom('asset')
      .select((eb) => eb.fn<string>('substring', [displayPathSql(), eb.val(DIRECTORY_PATTERN)]).as('directoryPath'))
      .distinct()
      .where('ownerId', '=', asUuid(userId))
      .where(isTimelineVisible('asset', options?.revealLockedOwnerId))
      .where('deletedAt', 'is', null)
      .where('fileCreatedAt', 'is not', null)
      .where('fileModifiedAt', 'is not', null)
      .where('localDateTime', 'is not', null)
      .$call((qb) => withHiddenContentFilter(qb, options))
      .orderBy('directoryPath', 'asc')
      .execute();

    return results.map((row) => row.directoryPath.replaceAll(/\/$/g, ''));
  }

  @GenerateSql(
    { params: [DummyValue.UUID, DummyValue.STRING] },
    { name: 'page', params: [DummyValue.UUID, DummyValue.STRING, {}, { take: 500, after: DummyValue.UUID }] },
  )
  async getAssetsByOriginalPath(
    userId: string,
    partialPath: string,
    options?: HiddenContentQueryOptions,
    /**
     * FL-1907: one page of the folder in file name order (numbers by value, as the browser sorts them),
     * starting after the file `after`.
     */
    page?: { take: number; after?: string },
  ) {
    const folder = partialPath.replaceAll(/\/$/g, '');
    const normalizedPath = escapeLikeTerm(folder);
    // An absolute path names one folder: anchored, so `/photos` never lists `/backup/photos`. A
    // relative one keeps matching a folder of that name wherever it is.
    const absolute = partialPath.startsWith('/');
    const prefix = absolute ? '' : '%';
    // the file's name as the web's grid sorts it (`sortFolderFiles`: `originalFileName`, then id), in ICU's
    // numeric collation, as `localeCompare(…, { numeric: true })` in the browser. Not the name on disk: a
    // storage template can name it otherwise, and moving a file there never changes this one.
    const nameOf = (table: string) => sql`${sql.ref(`${table}.originalFileName`)} collate "fl_natural"`;
    const name = nameOf('asset');

    return (
      this.db
        .selectFrom('asset')
        .selectAll('asset')
        // FL-195: a revealed lock reads as `locked` (`effectiveVisibilityOf`) so the web marks it
        .select(isLocked('asset').as('isLocked'))
        .$call(withExif)
        .where('ownerId', '=', asUuid(userId))
        .where(isTimelineVisible('asset', options?.revealLockedOwnerId))
        .where('deletedAt', 'is', null)
        .where('fileCreatedAt', 'is not', null)
        .where('fileModifiedAt', 'is not', null)
        .where('localDateTime', 'is not', null)
        // FL-1907: the folder's paths as a range `asset_owner_display_path_idx` reads, whatever the plan
        // makes of the patterns below; `0` is the byte after `/`
        .$if(absolute, (qb) =>
          qb.where(sql<boolean>`${displayPathSql()} ~>=~ ${`${folder}/`} and ${displayPathSql()} ~<~ ${`${folder}0`}`),
        )
        .where(displayPathSql(), 'like', `${prefix}${normalizedPath}/%`)
        .where(displayPathSql(), 'not like', `${prefix}${normalizedPath}/%/%`)
        .$call((qb) => withHiddenContentFilter(qb, options))
        .$if(!page, (qb) =>
          qb.orderBy(
            (eb) => eb.fn('regexp_replace', [displayPathSql(), eb.val('.*/(.+)'), eb.val(String.raw`\1`)]),
            'asc',
          ),
        )
        // a page is cut by (name, id): the id settles two files of one name
        .$if(!!page, (qb) => qb.orderBy(name, 'asc').orderBy('asset.id', 'asc').limit(page!.take))
        .$if(!!page?.after, (qb) =>
          qb.where(
            sql<boolean>`(${name}, ${sql.ref('asset.id')}) > (select ${nameOf('after')}, "after"."id" from "asset" as "after" where "after"."id" = ${asUuid(page!.after!)} and "after"."ownerId" = ${asUuid(userId)})`,
          ),
        )
        .execute()
    );
  }

  /**
   * FL-46: per folder, how many of the owner's listable originals sit directly in it and their bytes
   * (from the extracted file size), in the same scope as the two queries above. The Folders browser
   * adds these up the tree for a folder's total and size, so no folder needs its files fetched.
   *
   * Each folder also gets what its card shows of those originals: the newest few by capture time for a
   * cover, and the first and last capture day, read as an album's start and end dates are.
   */
  async getFolderSummary(userId: string, options?: HiddenContentQueryOptions): Promise<FolderSummaryRow[]> {
    // the pattern is a literal, not a bound parameter: Postgres works the folder out once per file only
    // when the partitioned expression is the selected one exactly, and two parameters with the same
    // value are two different expressions to it. Every file is sorted by its folder, so the folder is
    // compared byte by byte ("C"): the database's language collation made that sort the slowest part of
    // the query on a large library (2.2 s to 1.0 s for 120,000 files). The folders still come back in
    // the language's order.
    const directoryPath = sql<string>`substring(${displayPathSql()}, ${sql.lit(DIRECTORY_PATTERN)}) collate "C"`;
    const files = this.folderAssets(userId, options)
      .leftJoin('asset_exif', 'asset_exif.assetId', 'asset.id')
      .select([
        'asset.id',
        'asset.localDateTime',
        hasGoodDate().as('goodDate'),
        'asset_exif.fileSizeInByte',
        directoryPath.as('directoryPath'),
        sql<number>`row_number() over (partition by ${directoryPath} order by "asset"."localDateTime" desc, "asset"."id" asc)`.as(
          'rank',
        ),
      ]);
    const rows = await this.db
      .selectFrom(files.as('file'))
      .select((eb) => [
        'file.directoryPath',
        eb.fn.countAll<string>().as('count'),
        sql<string>`coalesce(sum("file"."fileSizeInByte"), 0)`.as('size'),
        sql<
          string[] | null
        >`array_agg("file"."id"::text order by "file"."rank") filter (where "file"."rank" <= ${sql.lit(COVER_ASSETS)})`.as(
          'coverAssetIds',
        ),
        // FL-1410: a date that cannot be right is left out of the range and counted to be checked; a
        // folder whose every date is one keeps the range it had, since the response always carries both
        sql<Date>`coalesce(
          min(("file"."localDateTime" AT TIME ZONE 'UTC'::text)::date) filter (where "file"."goodDate"),
          min(("file"."localDateTime" AT TIME ZONE 'UTC'::text)::date)
        )`.as('startDate'),
        sql<Date>`coalesce(
          max(("file"."localDateTime" AT TIME ZONE 'UTC'::text)::date) filter (where "file"."goodDate"),
          max(("file"."localDateTime" AT TIME ZONE 'UTC'::text)::date)
        )`.as('endDate'),
        sql<string>`count(*) filter (where not "file"."goodDate")`.as('datesToCheck'),
      ])
      .groupBy('file.directoryPath')
      .orderBy(sql`"file"."directoryPath" collate "default"`, 'asc')
      .execute();

    return rows.map((row) => ({
      path: row.directoryPath.replaceAll(/\/$/g, ''),
      count: Number(row.count),
      size: Number(row.size),
      coverAssetIds: row.coverAssetIds ?? [],
      startDate: row.startDate,
      endDate: row.endDate,
      datesToCheck: Number(row.datesToCheck),
    }));
  }
}
