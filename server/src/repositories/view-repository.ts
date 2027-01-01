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

const PARENT_DIR_REGEX = '^(.*/)[^/]*$';
const MAX_COVER_ITEMS = 4;

export type FolderSummaryRow = {
  path: string;
  count: number;
  size: number;
  coverAssetIds: string[];
  startDate: Date;
  endDate: Date;
  datesToCheck: number;
};

const stripTrailingSlash = (value: string): string => value.replaceAll(/\/$/g, '');

const naturalFileName = (alias: string) => sql`${sql.ref(`${alias}.originalFileName`)} collate "fl_natural"`;

export class ViewRepository {
  constructor(@InjectKysely() private db: Kysely<DB>) {}

  @GenerateSql({ params: [DummyValue.UUID] })
  async getUniqueOriginalPaths(userId: string, options?: HiddenContentQueryOptions) {
    const directories = await this.db
      .selectFrom('asset')
      .select((eb) => eb.fn<string>('substring', [displayPathSql(), eb.val(PARENT_DIR_REGEX)]).as('directoryPath'))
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

    return directories.map((entry) => stripTrailingSlash(entry.directoryPath));
  }

  @GenerateSql(
    { params: [DummyValue.UUID, DummyValue.STRING] },
    { name: 'page', params: [DummyValue.UUID, DummyValue.STRING, {}, { take: 500, after: DummyValue.UUID }] },
  )
  async getAssetsByOriginalPath(
    userId: string,
    partialPath: string,
    options?: HiddenContentQueryOptions,
    page?: { take: number; after?: string },
  ) {
    const cleanFolder = stripTrailingSlash(partialPath);
    const escapedFolder = escapeLikeTerm(cleanFolder);
    const isAbsolute = partialPath.startsWith('/');
    const likePrefix = isAbsolute ? '' : '%';
    const sortedName = naturalFileName('asset');

    const base = this.db
      .selectFrom('asset')
      .where('ownerId', '=', asUuid(userId))
      .where(isTimelineVisible('asset', options?.revealLockedOwnerId))
      .where('deletedAt', 'is', null)
      .where('fileCreatedAt', 'is not', null)
      .where('fileModifiedAt', 'is not', null)
      .where('localDateTime', 'is not', null)
      .$if(isAbsolute, (qb) =>
        qb.where(
          sql<boolean>`${displayPathSql()} ~>=~ ${`${cleanFolder}/`} and ${displayPathSql()} ~<~ ${`${cleanFolder}0`}`,
        ),
      )
      .where(displayPathSql(), 'like', `${likePrefix}${escapedFolder}/%`)
      .where(displayPathSql(), 'not like', `${likePrefix}${escapedFolder}/%/%`)
      .$call((qb) => withHiddenContentFilter(qb, options));

    if (page) {
      return this.db
        .with('picked', () =>
          base
            .select(['asset.id', sortedName.as('sortedName')])
            .$if(Boolean(page.after), (qb) =>
              qb.where(
                sql<boolean>`(${sortedName}, ${sql.ref('asset.id')}) > (select ${naturalFileName('after')}, "after"."id" from "asset" as "after" where "after"."id" = ${asUuid(page.after!)} and "after"."ownerId" = ${asUuid(userId)})`,
              ),
            )
            .orderBy(sortedName, 'asc')
            .orderBy('asset.id', 'asc')
            .limit(page.take),
        )
        .selectFrom('picked')
        .innerJoin('asset', 'asset.id', 'picked.id')
        .selectAll('asset')
        .select(isLocked('asset').as('isLocked'))
        .$call(withExif)
        .orderBy(sql`picked."sortedName"`, 'asc')
        .orderBy('asset.id', 'asc')
        .execute();
    }

    return base
      .selectAll('asset')
      .select(isLocked('asset').as('isLocked'))
      .$call(withExif)
      .orderBy((eb) => eb.fn('regexp_replace', [displayPathSql(), eb.val('.*/(.+)'), eb.val(String.raw`\1`)]), 'asc')
      .execute();
  }

  async getFolderSummary(userId: string, options?: HiddenContentQueryOptions): Promise<FolderSummaryRow[]> {
    const dirByteOrder = sql<string>`substring(${displayPathSql()}, ${sql.lit(PARENT_DIR_REGEX)}) collate "C"`;

    const rankedFiles = this.visibleFolderAssets(userId, options)
      .leftJoin('asset_exif', 'asset_exif.assetId', 'asset.id')
      .select([
        'asset.id',
        'asset.localDateTime',
        hasGoodDate().as('goodDate'),
        'asset_exif.fileSizeInByte',
        dirByteOrder.as('directoryPath'),
        sql<number>`row_number() over (partition by ${dirByteOrder} order by "asset"."localDateTime" desc, "asset"."id" asc)`.as(
          'rank',
        ),
      ]);

    const aggregates = await this.db
      .selectFrom(rankedFiles.as('file'))
      .select((eb) => [
        'file.directoryPath',
        eb.fn.countAll<string>().as('count'),
        sql<string>`coalesce(sum("file"."fileSizeInByte"), 0)`.as('size'),
        sql<
          string[] | null
        >`array_agg("file"."id"::text order by "file"."rank") filter (where "file"."rank" <= ${sql.lit(MAX_COVER_ITEMS)})`.as(
          'coverAssetIds',
        ),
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

    return aggregates.map((entry) => ({
      path: stripTrailingSlash(entry.directoryPath),
      count: Number(entry.count),
      size: Number(entry.size),
      coverAssetIds: entry.coverAssetIds ?? [],
      startDate: entry.startDate,
      endDate: entry.endDate,
      datesToCheck: Number(entry.datesToCheck),
    }));
  }

  private visibleFolderAssets(userId: string, options?: HiddenContentQueryOptions) {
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
}
