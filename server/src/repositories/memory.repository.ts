import { Injectable } from '@nestjs/common';
import {
  type ExpressionBuilder,
  type Insertable,
  type Kysely,
  type OrderByDirection,
  type SelectQueryBuilder,
  type Updateable,
  sql,
} from 'kysely';
import { jsonArrayFrom } from 'kysely/helpers/postgres';
import { DateTime } from 'luxon';
import { InjectKysely } from 'nestjs-kysely';
import type { IBulkAsset } from 'src/types.js';
import type { HiddenContentQueryOptions } from 'src/utils/hidden-content.js';
import { Chunked, ChunkedSet, DummyValue, GenerateSql } from 'src/decorators.js';
import { MemorySearchDto } from 'src/dtos/memory.dto.js';
import {
  AssetFileType,
  AssetOrderWithRandom,
  AssetStatus,
  AssetType,
  AssetVisibility,
  LibraryScope,
  MemoryExportFormat,
  MemoryExportStatus,
  MemoryType,
  PetObservationState,
} from 'src/enum.js';

import { DB } from 'src/schema/index.js';
import { MemoryExportTable } from 'src/schema/tables/memory-export.table.js';
import { MemoryTable } from 'src/schema/tables/memory.table.js';
import {
  asUuid,
  getHiddenContentFilter,
  hiddenFromSession,
  memoryHasNoHiddenItem,
  memoryInCurrentSpace,
  memoryItemStillInSpace,
  withHiddenContentFilter,
} from 'src/utils/database.js';
import { hasGoodDate } from 'src/utils/date-sanity.js';
import { libraryScopePredicate } from 'src/utils/library-scope.js';
import { isNotLocked, isOnTimelineWhateverLock, isTimelineVisible, revealedLockScope } from 'src/utils/locked.js';
/**
 * FL-62: the owner's own curation narrows what a search returns — memories they hid, and their
 * "show less" rules. Every field is optional and only changes the query when it is set.
 */
export type MemoryCurationFilter = {
  /** leave these memories out (the ones the owner hid) */
  excludeIds?: string[];
  /** only these memories (the hidden list) */
  onlyIds?: string[];
  /** memory types the owner asked for less of */
  excludeTypes?: string[];
  /** `MM-dd` days the owner asked for less of (on this day and birthdays) */
  excludeDates?: string[];
  /** people and pets the owner asked for less of: their birthdays and recaps */
  excludeSubjectIds?: string[];
  /** people the owner asked for less of: photos of them leave every memory */
  excludePersonIds?: string[];
  /** pets the owner asked for less of: photos of them leave every memory */
  excludePetIds?: string[];
};
type MemoryPrivacyOptions = HiddenContentQueryOptions & MemoryCurationFilter;
export type MemoryShowLessRow = {
  kind: string;
  value: string;
  createdAt: Date;
};
export type MemoryCurationRow = {
  memoryId: string;
  hiddenAt: Date | null;
  title: string | null;
  assetOrder: string[] | null;
};
const hasItems = (values?: string[]): values is string[] => !!values && values.length > 0;
const isUuid = (id: string) => /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id);
/**
 * FL-62: which of a memory's items any read of it may return: the viewer's hidden-content filter,
 * never a photo of a person or pet the owner hid, and never one of a person or pet the owner asked to
 * see less of. Search and every single-memory read (get, update, create) share it, so hiding,
 * restoring or renaming a memory can never bring such an item back.
 */
/**
 * FL-195: a memory keeps its Locked items (they hold their place), but one whose every item is hidden
 * from this session — locked and not revealed to it, or hidden content — is left out entirely, so its
 * title, date and count never show while the session is locked. With a hidden-content filter an item
 * must also be on the timeline and not trashed to count, as before; otherwise a memory of only trashed
 * or archived items is unaffected.
 */
const withoutPrivateOnlyMemories = (eb: ExpressionBuilder<DB, 'memory'>, options: MemoryPrivacyOptions) => {
  const strict = !!getHiddenContentFilter(options);
  return eb.or([
    eb.not((eb) =>
      eb.exists(
        eb
          .selectFrom('memory_asset')
          .select('memory_asset.memoriesId')
          .whereRef('memory_asset.memoriesId', '=', 'memory.id'),
      ),
    ),
    eb.exists(
      eb
        .selectFrom('memory_asset')
        .innerJoin('asset', 'asset.id', 'memory_asset.assetId')
        .select('memory_asset.memoriesId')
        .whereRef('memory_asset.memoriesId', '=', 'memory.id')
        .where(revealedLockScope(options.revealLockedOwnerId, 'asset'))
        .where(libraryScopePredicate(LibraryScope.Personal))
        .$if(strict, (qb) =>
          qb.where(isTimelineVisible('asset', options.revealLockedOwnerId)).where('asset.deletedAt', 'is', null),
        )
        .$call((qb) => withHiddenContentFilter(qb, options))
        // Inside an OR, Postgres would hash this subquery over every memory item and asset in the
        // library (most of a page's time at a million items); OFFSET 0 keeps it a per-memory lookup.
        .offset(0),
    ),
  ]);
};
/** FL-1793: the asset columns behind `MemorySlimAssetDto`. */
const memorySlimAssetColumns = [
  'asset.id',
  'asset.type',
  'asset.thumbhash',
  'asset.fileCreatedAt',
  'asset.localDateTime',
  'asset.width',
  'asset.height',
  'asset.visibility',
] as const;
/** FL-1394: the city each item was taken in, which names an "on this day" memory ("One year ago in Jasper"). */
const memoryAssetCity = (eb: ExpressionBuilder<DB, 'asset'>) =>
  eb.selectFrom('asset_exif').select('asset_exif.city').whereRef('asset_exif.assetId', '=', 'asset.id').as('city');
/** FL-829: the shared space a memory was made from, by its current name; null for the owner's own memories. */
const memorySourceSpace = () =>
  sql<{ id: string; name: string } | null>`(
    select json_build_object('id', source_space.id, 'name', source_space."albumName")
    from album as source_space
    where source_space.id = "memory"."sourceSpaceId"
  )`.as('sourceSpace');
const withMemoryAssetFilters = <O>(
  qb: SelectQueryBuilder<DB, 'asset' | 'memory_asset', O>,
  options: MemoryPrivacyOptions,
) =>
  withHiddenContentFilter(qb, options)
    .where(libraryScopePredicate(LibraryScope.Personal))
    // FL-829: an item of a space's memory only while the space still shows it
    .where(memoryItemStillInSpace())
    .where((eb) =>
      eb.not(
        eb.exists(
          eb
            .selectFrom('asset_face')
            .innerJoin('person', (join) =>
              join
                .onRef('person.personGroupId', '=', 'asset_face.personGroupId')
                .onRef('person.ownerId', '=', 'asset.ownerId'),
            )
            .select((eb) => eb.val(1).as('one'))
            .whereRef('asset_face.assetId', '=', 'asset.id')
            .where('person.isHidden', '=', true),
        ),
      ),
    )
    // FL-62: a photo of a pet its owner hid stays out of memories, as a photo of a hidden person
    // does. Only the owner's confirmed observations count; literals keep the parameter list
    // unchanged.
    .where((eb) =>
      eb.not(
        eb.exists(
          eb
            .selectFrom('pet_observation')
            .innerJoin('pet', (join) =>
              join.onRef('pet.id', '=', 'pet_observation.petId').onRef('pet.ownerId', '=', 'asset.ownerId'),
            )
            .select('pet_observation.assetId')
            .whereRef('pet_observation.assetId', '=', 'asset.id')
            .where('pet_observation.state', '=', sql.lit(PetObservationState.Confirmed))
            .where('pet.isHidden', 'is', true),
        ),
      ),
    )
    // FL-57: a birthday or recap shows only the photos that still show its person or pet, so a face
    // moved to someone else leaves it and comes back when the move is undone. Other memories are
    // untouched. Literals keep the parameter list unchanged.
    .where(
      sql<boolean>`(
        "memory"."type" not in (${sql.lit(MemoryType.Birthday)}, ${sql.lit(MemoryType.PersonRecap)})
        or ("memory"."data"->>'subject' = ${sql.lit('person')} and exists (
          select from "asset_face"
          where "asset_face"."assetId" = "asset"."id"
            and "asset_face"."deletedAt" is null
            and "asset_face"."isVisible" = true
            and "asset_face"."personGroupId"::text = "memory"."data"->>'subjectId'
        ))
        or ("memory"."data"->>'subject' = ${sql.lit('pet')} and exists (
          select from "pet_observation"
          where "pet_observation"."assetId" = "asset"."id"
            and "pet_observation"."state" = ${sql.lit(PetObservationState.Confirmed)}
            and "pet_observation"."petId"::text = "memory"."data"->>'subjectId'
        ))
      )`,
    )
    // FL-62: people and pets the owner asked to see less of leave every memory's photos.
    .$if(hasItems(options.excludePersonIds), (qb) =>
      qb.where((eb) =>
        eb.not(
          eb.exists(
            eb
              .selectFrom('asset_face')
              .innerJoin('person', (join) =>
                join
                  .onRef('person.personGroupId', '=', 'asset_face.personGroupId')
                  .onRef('person.ownerId', '=', 'asset.ownerId'),
              )
              .select((eb) => eb.val(1).as('one'))
              .whereRef('asset_face.assetId', '=', 'asset.id')
              .where('asset_face.personGroupId', 'in', options.excludePersonIds!),
          ),
        ),
      ),
    )
    .$if(hasItems(options.excludePetIds), (qb) =>
      qb.where((eb) =>
        eb.not(
          eb.exists(
            eb
              .selectFrom('pet_observation')
              .select('pet_observation.assetId')
              .whereRef('pet_observation.assetId', '=', 'asset.id')
              .where('pet_observation.state', '=', PetObservationState.Confirmed)
              .where('pet_observation.petId', 'in', options.excludePetIds!),
          ),
        ),
      ),
    );
/** FL-62, FL-864: a person or pet whose birthday, or whose date of passing, falls on a day memories are made for. */
export type BirthdaySubject = {
  subject: 'person' | 'pet';
  id: string;
  name: string;
  /** 'YYYY-MM-DD'; null for a person matched only by their date of passing */
  birthDate: string | null;
  /** 'YYYY-MM-DD' (FL-864); null when none is set, and always for a pet */
  deathDate?: string | null;
  /** FL-1814: set when the date is known only to its month or year; there is then no day to remember */
  birthDatePrecision?: string | null;
  deathDatePrecision?: string | null;
};
@Injectable()
export class MemoryRepository implements IBulkAsset {
  constructor(
    @InjectKysely()
    private db: Kysely<DB>,
  ) {}
  async cleanup() {
    await this.db
      .deleteFrom('memory_asset')
      .using('asset')
      .whereRef('memory_asset.assetId', '=', 'asset.id')
      // Stored visibility only, as upstream: a locked asset (FL-34) keeps its place in its memories and
      // every memory read hides it while it is locked, so unlocking it brings it back, as for albums.
      .where('asset.visibility', '!=', AssetVisibility.Timeline)
      .execute();
    return this.db
      .deleteFrom('memory')
      .where('createdAt', '<', DateTime.now().minus({ days: 30 }).toJSDate())
      .where('isSaved', '=', false)
      .execute();
  }
  searchBuilder(ownerId: string, dto: MemorySearchDto, options: MemoryPrivacyOptions = {}) {
    return (
      this.db
        .selectFrom('memory')
        .$if(dto.isSaved !== undefined, (qb) => qb.where('isSaved', '=', dto.isSaved!))
        .$if(dto.type !== undefined, (qb) => qb.where('type', '=', dto.type!))
        .$if(dto.for !== undefined, (qb) =>
          qb
            .where((where) => where.or([where('showAt', 'is', null), where('showAt', '<=', dto.for!)]))
            .where((where) => where.or([where('hideAt', 'is', null), where('hideAt', '>=', dto.for!)])),
        )
        .$if(dto.isUpcoming !== undefined, (qb) => {
          const now = DateTime.now().toJSDate();
          return dto.isUpcoming
            ? qb.where('showAt', '>', now)
            : qb.where((where) => where.or([where('showAt', 'is', null), where('showAt', '<=', now)]));
        })
        .where('deletedAt', dto.isTrashed ? 'is not' : 'is', null)
        // FL-829: only for a client that asks, as it must say whose items these are; one named by id is always read
        .$if(!dto.includeSpaces && dto.id === undefined, (qb) => qb.where('memory.sourceSpaceId', 'is', null))
        .where('ownerId', '=', ownerId)
        .$if(options.onlyIds !== undefined, (qb) =>
          hasItems(options.onlyIds) ? qb.where('memory.id', 'in', options.onlyIds) : qb.where(sql<boolean>`false`),
        )
        .$if(hasItems(options.excludeIds), (qb) => qb.where('memory.id', 'not in', options.excludeIds!))
        .$if(hasItems(options.excludeTypes), (qb) =>
          qb.where('memory.type', 'not in', options.excludeTypes! as MemoryType[]),
        )
        .$if(hasItems(options.excludeDates), (qb) =>
          qb.where((eb) =>
            eb.not(
              eb.and([
                // FL-880: a Mother's Day or Father's Day memory belongs to its date too
                eb.or([
                  eb('memory.type', 'in', [MemoryType.OnThisDay, MemoryType.Birthday]),
                  eb('memory.occasion', 'is not', null),
                ]),
                eb(sql`to_char("memory"."memoryAt" at time zone 'UTC', 'MM-DD')`, 'in', options.excludeDates!),
              ]),
            ),
          ),
        )
        .$if(hasItems(options.excludeSubjectIds), (qb) =>
          qb.where((eb) =>
            eb.or([
              // FL-58 pet stories name their pet as `petId`
              eb(sql`coalesce("memory"."data"->>'subjectId', "memory"."data"->>'petId')`, 'is', null),
              eb(
                sql`coalesce("memory"."data"->>'subjectId', "memory"."data"->>'petId')`,
                'not in',
                options.excludeSubjectIds!,
              ),
            ]),
          ),
        )
        .where((eb) =>
          eb.exists(
            eb
              .selectFrom('memory_asset')
              .innerJoin('asset', 'asset.id', 'memory_asset.assetId')
              .select('memory_asset.memoriesId')
              .whereRef('memory_asset.memoriesId', '=', 'memory.id')
              .where(isTimelineVisible('asset', options.revealLockedOwnerId))
              .where('asset.deletedAt', 'is', null)
              .$call((qb) => withMemoryAssetFilters(qb, options)),
          ),
        )
        .where((eb) => withoutPrivateOnlyMemories(eb, options))
        .where(memoryHasNoHiddenItem(sql.ref('memory.id'), options))
        .where(memoryInCurrentSpace())
    );
  }
  @GenerateSql(
    { params: [DummyValue.UUID, {}, { excludeNsfw: true }] },
    { name: 'date filter', params: [DummyValue.UUID, { for: DummyValue.DATE }, { excludeNsfw: true }] },
  )
  statistics(ownerId: string, dto: MemorySearchDto, options: MemoryPrivacyOptions = {}) {
    return this.searchBuilder(ownerId, dto, options)
      .select((qb) => qb.fn.countAll<number>().as('total'))
      .executeTakeFirstOrThrow();
  }
  @GenerateSql(
    { params: [DummyValue.UUID, {}, { excludeNsfw: true }] },
    { name: 'date filter', params: [DummyValue.UUID, { for: DummyValue.DATE }, { excludeNsfw: true }] },
    { name: 'upcoming filter', params: [DummyValue.UUID, { isUpcoming: true }, { excludeNsfw: true }] },
    { name: 'not upcoming filter', params: [DummyValue.UUID, { isUpcoming: false }, { excludeNsfw: true }] },
    { name: 'slim', params: [DummyValue.UUID, { slim: true }, { excludeNsfw: true }] },
  )
  search(ownerId: string, dto: MemorySearchDto, options: MemoryPrivacyOptions = {}) {
    return this.searchBuilder(ownerId, dto, options)
      .select((eb) =>
        jsonArrayFrom(
          eb
            .selectFrom('asset')
            // FL-1793: a list asks for `slim` and gets only what `mapMemory` puts in `slimAssets`
            .$if(!dto.slim, (qb) => qb.selectAll('asset'))
            .$if(!!dto.slim, (qb) => qb.select(memorySlimAssetColumns))
            .select(memoryAssetCity)
            .innerJoin('memory_asset', 'asset.id', 'memory_asset.assetId')
            .whereRef('memory_asset.memoriesId', '=', 'memory.id')
            .where(isTimelineVisible('asset', options.revealLockedOwnerId))
            .where('asset.deletedAt', 'is', null)
            .$call((qb) => withMemoryAssetFilters(qb, options))
            .orderBy('asset.fileCreatedAt', 'asc'),
        ).as('assets'),
      )
      .selectAll('memory')
      .select(memorySourceSpace())
      .$call((qb) => {
        if (dto.order === AssetOrderWithRandom.Random) {
          return qb.orderBy(sql`RANDOM()`);
        }
        const direction = (dto.order?.toLowerCase() || 'desc') as OrderByDirection;
        return qb
          .orderBy('showAt', (ob) => (direction === 'asc' ? ob.asc() : ob.desc()).nullsLast())
          .orderBy('memoryAt', direction);
      })
      .$if(dto.id !== undefined, (qb) => qb.where('id', '=', dto.id!))
      .$if(dto.size !== undefined, (qb) => qb.limit(dto.size!))
      .$if(dto.page !== undefined && dto.size !== undefined, (qb) => qb.offset((dto.page! - 1) * dto.size!))
      .execute();
  }
  @GenerateSql({ params: [DummyValue.UUID, { excludeNsfw: true }] })
  get(id: string, options: MemoryPrivacyOptions = {}) {
    return this.getByIdBuilder(id, options).executeTakeFirst();
  }
  async create(memory: Insertable<MemoryTable>, assetIds: Set<string>) {
    const id = await this.db.transaction().execute(async (tx) => {
      const { id } = await tx.insertInto('memory').values(memory).returning('id').executeTakeFirstOrThrow();
      if (assetIds.size > 0) {
        const values = [...assetIds].map((assetId) => ({ memoriesId: id, assetId }));
        await tx.insertInto('memory_asset').values(values).execute();
      }
      return id;
    });
    // generation's own read-back: whatever the memory holds (FL-195 follow-up); sessions re-read it
    return this.getByIdBuilder(id, {}, { system: true }).executeTakeFirstOrThrow();
  }
  @GenerateSql({ params: [DummyValue.UUID, { ownerId: DummyValue.UUID, isSaved: true }, { excludeNsfw: true }] })
  async update(id: string, memory: Updateable<MemoryTable>, options: MemoryPrivacyOptions = {}) {
    await this.db.updateTable('memory').set(memory).where('id', '=', id).execute();
    return this.getByIdBuilder(id, options).executeTakeFirstOrThrow();
  }
  @GenerateSql({ params: [DummyValue.UUID] })
  async delete(id: string) {
    await this.db.deleteFrom('memory').where('id', '=', id).execute();
  }
  @GenerateSql({ params: [DummyValue.UUID, [DummyValue.UUID]] })
  @ChunkedSet({ paramIndex: 1 })
  async getAssetIds(id: string, assetIds: string[]) {
    if (assetIds.length === 0) {
      return new Set<string>();
    }
    const results = await this.db
      .selectFrom('memory_asset')
      .select(['assetId'])
      .where('memoriesId', '=', id)
      .where('assetId', 'in', assetIds)
      .execute();
    return new Set(results.map(({ assetId }) => assetId));
  }
  @GenerateSql({ params: [DummyValue.UUID, [DummyValue.UUID]] })
  async addAssetIds(id: string, assetIds: string[]) {
    if (assetIds.length === 0) {
      return;
    }
    await this.db
      .insertInto('memory_asset')
      .values(assetIds.map((assetId) => ({ memoriesId: id, assetId })))
      .execute();
  }
  @Chunked({ paramIndex: 1 })
  @GenerateSql({ params: [DummyValue.UUID, [DummyValue.UUID]] })
  async removeAssetIds(id: string, assetIds: string[]) {
    if (assetIds.length === 0) {
      return;
    }
    await this.db.deleteFrom('memory_asset').where('memoriesId', '=', id).where('assetId', 'in', assetIds).execute();
  }
  /**
   * FL-873: the items of the owner's On this day memories of one calendar day (`yyyy-MM-dd`, the owner's
   * own), best first by Best Photos score, for a notification. The memories are the ones the owner's own
   * memories list shows (`searchBuilder` with the same `options`: hidden memories, "show less" rules, a
   * memory with one Locked or rule-hidden item), and the items the ones it shows of them.
   */
  getOnThisDayItems(ownerId: string, day: string, options: MemoryPrivacyOptions, limit = 5) {
    const memories = this.searchBuilder(ownerId, { type: MemoryType.OnThisDay }, options)
      // an On this day memory shows from the start of its day, which is kept as that day in UTC
      .where('memory.showAt', '=', new Date(`${day}T00:00:00.000Z`))
      // FL-829: memories from shared spaces are not announced (notifications for them are a later story)
      .where('memory.sourceSpaceId', 'is', null)
      .select('memory.id');
    return (
      this.db
        // each photo once, however many of the day's memories hold it
        .selectFrom('asset')
        .leftJoin('asset_best_photo_score', 'asset_best_photo_score.assetId', 'asset.id')
        .leftJoin('asset_exif', 'asset_exif.assetId', 'asset.id')
        .select(['asset.id', 'asset.localDateTime', 'asset_exif.city'])
        // the photos of each year's day, for "Moraine Lake · 14 photos"
        .select(
          sql<number>`(count(*) over (partition by date_part('year', asset."localDateTime")))::int`.as('yearCount'),
        )
        .where('asset.deletedAt', 'is', null)
        .where('asset.visibility', '=', AssetVisibility.Timeline)
        .where(isNotLocked('asset'))
        .where('asset.id', 'in', (eb) =>
          withMemoryAssetFilters(
            eb
              .selectFrom('memory_asset')
              .innerJoin('memory', 'memory.id', 'memory_asset.memoriesId')
              .innerJoin('asset', 'asset.id', 'memory_asset.assetId')
              .select('asset.id')
              .where('memory_asset.memoriesId', 'in', memories),
            options,
          ),
        )
        .orderBy(sql`coalesce(asset_best_photo_score.score, 0)`, 'desc')
        .orderBy('asset.id')
        .limit(limit)
        .execute()
    );
  }
  /**
   * The `memoryAt` instants of the owner's existing memories of one type in a window, used
   * to avoid regenerating a story that already exists. Deleted memories count: a story the
   * owner threw away must not come straight back on the next generation pass.
   */
  // No @GenerateSql here: the committed snapshots under server/src/queries are generated
  // against a live database, which this slice could not run. The integration owner can add
  // the decorator and regenerate in the same pass as the migration.
  async getExistingMemoryDates(ownerId: string, type: MemoryType, from: Date, to: Date): Promise<Date[]> {
    const rows = await this.db
      .selectFrom('memory')
      .select(['memoryAt'])
      .where('ownerId', '=', ownerId)
      .where('type', '=', type)
      .where('memoryAt', '>=', from)
      .where('memoryAt', '<=', to)
      // FL-829: a memory made from a shared space is not the owner's own one
      .where('sourceSpaceId', 'is', null)
      .execute();
    return rows.map(({ memoryAt }) => memoryAt);
  }
  /** FL-970: whether this owner already has the weekly recap of the week starting this Monday ('yyyy-MM-dd'). */
  async hasWeeklyRecap(ownerId: string, week: string): Promise<boolean> {
    const row = await this.db
      .selectFrom('memory')
      .select('memory.id')
      .where('ownerId', '=', ownerId)
      .where(sql`"memory"."data"->'recap'->>'week'`, '=', week)
      .limit(1)
      .executeTakeFirst();
    return !!row;
  }
  /**
   * FL-970: what a weekly recap may pick from. The owner's own photos and videos taken (owner's local time)
   * inside the window, as their open timeline shows them to a locked session: never Locked, matched by a
   * Locked rule, sensitive, archived, hidden, trashed or not yet Active. Best Photos score first; an item
   * that has no score yet ranks last. No @GenerateSql, as above.
   */
  getWeeklyRecapCandidates(
    ownerId: string,
    from: Date,
    to: Date,
    options: HiddenContentQueryOptions,
  ): Promise<{ id: string; localDateTime: Date; score: number | null }[]> {
    return (
      this.db
        .selectFrom('asset')
        .leftJoin('asset_best_photo_score', 'asset_best_photo_score.assetId', 'asset.id')
        .select(['asset.id', 'asset.localDateTime', 'asset_best_photo_score.score'])
        .where('asset.ownerId', '=', ownerId)
        .where(isTimelineVisible('asset'))
        .where(libraryScopePredicate(LibraryScope.Personal))
        .where('asset.deletedAt', 'is', null)
        .where('asset.status', '=', AssetStatus.Active)
        .where('asset.type', 'in', [AssetType.Image, AssetType.Video])
        // FL-936: a photo dated to a year or a decade is of no week
        .where('asset.dateAccuracy', 'is', null)
        .where('asset.localDateTime', '>=', from)
        .where('asset.localDateTime', '<=', to)
        .$call((qb) => withHiddenContentFilter(qb, options))
        .orderBy('asset_best_photo_score.score', (ob) => ob.desc().nullsLast())
        .orderBy('asset.localDateTime', 'asc')
        .execute()
    );
  }
  /**
   * FL-829: the shared spaces this owner already has a memory of this type from, shown from this instant, so a
   * second generation pass does not make another. No @GenerateSql, as above.
   */
  async getSpaceMemorySources(ownerId: string, type: MemoryType, showAt: Date): Promise<Set<string>> {
    const rows = await this.db
      .selectFrom('memory')
      .select(['sourceSpaceId'])
      .where('ownerId', '=', ownerId)
      .where('type', '=', type)
      .where('showAt', '=', showAt)
      .where('sourceSpaceId', 'is not', null)
      .execute();
    return new Set(rows.map(({ sourceSpaceId }) => sourceSpaceId!));
  }
  /** FL-1408: whether this owner has a memory of their own of any kind, shown or not. No @GenerateSql, as above. */
  async hasAny(ownerId: string): Promise<boolean> {
    const row = await this.db
      .selectFrom('memory')
      .select('id')
      .where('ownerId', '=', ownerId)
      // FL-829: a space's memories say nothing about the owner's own library
      .where('sourceSpaceId', 'is', null)
      .limit(1)
      .executeTakeFirst();
    return !!row;
  }
  /** FL-1408: when the first photo or video still in this owner's library arrived. No @GenerateSql, as above. */
  async getFirstAssetCreatedAt(ownerId: string): Promise<Date | null> {
    const row = await this.db
      .selectFrom('asset')
      .select((eb) => eb.fn.min('createdAt').as('first'))
      .where('ownerId', '=', ownerId)
      .where('deletedAt', 'is', null)
      .executeTakeFirst();
    return row?.first ?? null;
  }
  /**
   * FL-829: other members' items, from each shared space this user belongs to and has left on for memories,
   * taken on this calendar day in an earlier year. One query for every space, at most `perSpace` items from each,
   * newest first. These are candidates only: what the space itself shows (Locked, sensitive, rule-hidden) is
   * decided afterwards by the space's own visibility query. The user's own items are left out, as their own
   * "on this day" memory already has them. No @GenerateSql, as above.
   */
  async getSpaceOnThisDayCandidates(
    userId: string,
    { year, month, day }: { year: number; month: number; day: number },
    perSpace: number,
  ): Promise<Array<{ spaceId: string; spaceName: string; id: string; localDateTime: Date }>> {
    const { rows } = await sql<{ spaceId: string; spaceName: string; id: string; localDateTime: Date }>`
      SELECT space.id AS "spaceId", space."albumName" AS "spaceName", item.id, item."localDateTime"
      FROM public.album space
      INNER JOIN public.album_user member
        ON member."albumId" = space.id AND member."userId" = ${userId}::uuid AND member."includeInMemories"
      CROSS JOIN LATERAL (
        SELECT asset.id, asset."localDateTime"
        FROM public.album_asset
        INNER JOIN public.asset ON asset.id = album_asset."assetId"
        WHERE album_asset."albumId" = space.id
          AND asset."ownerId" <> ${userId}::uuid
          AND asset."deletedAt" IS NULL
          -- a memory never shows archived or sensitive items, so they don't take a place in the limit
          AND ${isTimelineVisible('asset')}
          AND asset.is_nsfw IS NOT TRUE
          AND ${libraryScopePredicate(LibraryScope.Personal)}
          AND date_part('month', (asset."localDateTime" at time zone 'UTC')::date) = ${month}
          AND date_part('day', (asset."localDateTime" at time zone 'UTC')::date) = ${day}
          AND date_part('year', (asset."localDateTime" at time zone 'UTC')::date) < ${year}
          AND ${hasGoodDate('asset')}
          AND asset."dateAccuracy" IS NULL
          AND EXISTS (
            SELECT FROM public.asset_file
            WHERE asset_file."assetId" = asset.id AND asset_file.type = ${AssetFileType.Preview}
          )
        ORDER BY asset."localDateTime" DESC, asset.id
        LIMIT ${perSpace}
      ) item
      WHERE space.kind = 'space' AND space."deletedAt" IS NULL
    `.execute(this.db);
    return rows;
  }
  /**
   * FL-829: a spread of other members' items across one calendar year, from each shared space this user belongs
   * to and has left on for memories, for that space's year in review. One query for every space; at most `perDay`
   * items from any one local day and `perMonth` from any one month of each space. Candidates only, as above.
   */
  async getSpaceYearInReviewCandidates(
    userId: string,
    year: number,
    perDay = 2,
    perMonth = 10,
  ): Promise<Array<{ spaceId: string; spaceName: string; id: string; month: number }>> {
    const { rows } = await sql<{ spaceId: string; spaceName: string; id: string; month: number }>`
      WITH candidate AS (
        SELECT
          space.id AS "spaceId",
          space."albumName" AS "spaceName",
          asset.id,
          asset."localDateTime",
          date_part('month', (asset."localDateTime" at time zone 'UTC')::date)::int AS month,
          row_number() OVER (
            PARTITION BY space.id, (asset."localDateTime" at time zone 'UTC')::date
            ORDER BY asset."localDateTime" ASC, asset.id ASC
          ) AS "dayRank"
        FROM public.album space
        INNER JOIN public.album_user member
          ON member."albumId" = space.id AND member."userId" = ${userId}::uuid AND member."includeInMemories"
        INNER JOIN public.album_asset ON album_asset."albumId" = space.id
        INNER JOIN public.asset ON asset.id = album_asset."assetId"
        WHERE space.kind = 'space'
          AND space."deletedAt" IS NULL
          AND asset."ownerId" <> ${userId}::uuid
          AND asset."deletedAt" IS NULL
          -- a memory never shows archived or sensitive items, so they don't take a place in the limit
          AND ${isTimelineVisible('asset')}
          AND asset.is_nsfw IS NOT TRUE
          AND ${libraryScopePredicate(LibraryScope.Personal)}
          AND asset."localDateTime" >= make_timestamptz(${year}::int, 1, 1, 0, 0, 0, 'UTC')
          AND asset."localDateTime" < make_timestamptz(${year + 1}::int, 1, 1, 0, 0, 0, 'UTC')
          AND EXISTS (
            SELECT FROM public.asset_file
            WHERE asset_file."assetId" = asset.id AND asset_file.type = ${AssetFileType.Preview}
          )
      ),
      ranked AS (
        SELECT *, row_number() OVER (PARTITION BY "spaceId", month ORDER BY "localDateTime" ASC, id ASC) AS "monthRank"
        FROM candidate
        WHERE "dayRank" <= ${perDay}
      )
      SELECT "spaceId", "spaceName", id, month FROM ranked
      WHERE "monthRank" <= ${perMonth}
      ORDER BY "spaceId", "localDateTime" ASC
    `.execute(this.db);
    return rows;
  }
  /**
   * FL-829: memories made from a shared space their owner is no longer in. Reads already hide them the moment
   * the owner leaves (`memoryInCurrentSpace`); this removes them, saved ones too, since none of their items can
   * be opened any more. A space switched off for memories keeps its memories, hidden, so switching it back on
   * brings them back. No @GenerateSql, as above.
   */
  async removeLeftSpaceMemories(ids: string[]): Promise<void> {
    if (ids.length > 0) {
      await this.db.deleteFrom('memory').where('id', 'in', ids).execute();
    }
  }
  /** FL-829: the memories `removeLeftSpaceMemories` is for, read first so their highlight videos can go too. */
  async getLeftSpaceMemories(): Promise<{ id: string; ownerId: string }[]> {
    const { rows } = await sql<{ id: string; ownerId: string }>`
      SELECT memory.id, memory."ownerId" FROM public.memory
      WHERE memory."sourceSpaceId" IS NOT NULL
        AND NOT EXISTS (
          SELECT FROM public.album_user member
          WHERE member."albumId" = memory."sourceSpaceId" AND member."userId" = memory."ownerId"
        )
    `.execute(this.db);
    return rows;
  }
  /**
   * Pet stories (FL-58): the photos the owner confirmed each of their named, visible pets in, captured
   * (owner's local time) inside the window. Timeline photos only, so archived and hidden photos never
   * reach a story; Locked ones do (FL-195 follow-up), and the story is then hidden while the session is
   * locked. Only the owner's own pets and own assets are read.
   */
  // No @GenerateSql: like getEventStoryCandidates, the snapshot needs a live database.
  getPetStoryCandidates(ownerId: string, from: Date, to: Date) {
    return (
      this.db
        .selectFrom('pet_observation')
        .innerJoin('pet', 'pet.id', 'pet_observation.petId')
        .innerJoin('asset', 'asset.id', 'pet_observation.assetId')
        .select([
          'pet.id as petId',
          'pet.name as name',
          'pet.species as species',
          'asset.id as assetId',
          'asset.localDateTime as localDateTime',
        ])
        .where('pet.ownerId', '=', ownerId)
        .where('pet.isHidden', '=', false)
        .where('pet.name', '!=', '')
        .where('pet_observation.state', '=', PetObservationState.Confirmed)
        .where('asset.ownerId', '=', ownerId)
        // FL-195 follow-up: Locked items make stories too; the story is then hidden while locked
        .where(isOnTimelineWhateverLock('asset'))
        .where(libraryScopePredicate(LibraryScope.Personal))
        .where('asset.deletedAt', 'is', null)
        // FL-936: a story is of a month; a photo dated to a year or a decade is of none
        .where('asset.dateAccuracy', 'is', null)
        .where('asset.localDateTime', '>=', from)
        .where('asset.localDateTime', '<=', to)
        .orderBy('asset.localDateTime', 'asc')
        .execute()
    );
  }
  /** `petId:month` of every pet story the owner already has in the window, deleted ones included. */
  async getPetStoryKeys(ownerId: string, from: Date, to: Date): Promise<Set<string>> {
    const rows = await this.db
      .selectFrom('memory')
      .select([sql<string>`memory.data->>'petId'`.as('petId'), sql<string>`memory.data->>'month'`.as('month')])
      .where('ownerId', '=', ownerId)
      .where('type', '=', MemoryType.PetStory)
      .where('memoryAt', '>=', from)
      .where('memoryAt', '<=', to)
      .execute();
    return new Set(rows.map(({ petId, month }) => `${petId}:${month}`));
  }
  /** The owner's pets a set of pet stories name, as they are now. */
  getStoryPets(ownerId: string, ids: string[]) {
    const petIds = ids.filter((id) => isUuid(id));
    if (petIds.length === 0) {
      return Promise.resolve([]);
    }
    return this.db
      .selectFrom('pet')
      .select(['pet.id', 'pet.name', 'pet.species', 'pet.isHidden'])
      .where('pet.ownerId', '=', ownerId)
      .where('pet.id', 'in', petIds)
      .execute();
  }
  /** FL-57: the owner's people a set of birthdays and recaps name, as they are now (FL-864: with their dates). */
  getStoryPeople(ownerId: string, ids: string[]) {
    const personGroupIds = ids.filter((id) => isUuid(id));
    if (personGroupIds.length === 0) {
      return Promise.resolve([]);
    }
    return this.db
      .selectFrom('person')
      .leftJoin('person_profile', (join) =>
        join
          .onRef('person_profile.ownerId', '=', 'person.ownerId')
          .onRef('person_profile.personId', '=', 'person.personGroupId'),
      )
      .select([
        'person.personGroupId as id',
        'person.name',
        'person.isHidden',
        sql<string | null>`to_char("person"."birthDate", 'YYYY-MM-DD')`.as('birthDate'),
        sql<string | null>`to_char("person_profile"."deathDate", 'YYYY-MM-DD')`.as('deathDate'),
      ])
      .where('person.ownerId', '=', ownerId)
      .where('person.personGroupId', 'in', personGroupIds)
      .execute();
  }
  /**
   * FL-195 follow-up: which of these items are hidden from a session with these options
   * (`hiddenFromSession`); an item that no longer exists is not.
   */
  @GenerateSql({ params: [[DummyValue.UUID], { excludeNsfw: true }] })
  async getHiddenItemIds(assetIds: string[], options: HiddenContentQueryOptions = {}): Promise<Set<string>> {
    const ids = assetIds.filter((id) => isUuid(id));
    if (ids.length === 0) {
      return new Set();
    }
    const rows = await this.db
      .selectFrom('asset')
      .select('asset.id')
      .where('asset.id', 'in', ids)
      .where(hiddenFromSession(options, 'asset'))
      .execute();
    return new Set(rows.map(({ id }) => id));
  }
  // Private highlight exports (FL-62). These live here rather than in their own repository
  // so the memory service keeps a single collaborator and `BaseService`'s shared dependency
  // list is untouched.
  async createExport(entry: Insertable<MemoryExportTable>) {
    return this.db.insertInto('memory_export').values(entry).returningAll().executeTakeFirstOrThrow();
  }
  /** Every export read is owner-scoped by construction; there is no unscoped getter. */
  getExport(id: string, ownerId: string) {
    return this.db
      .selectFrom('memory_export')
      .selectAll()
      .where('id', '=', asUuid(id))
      .where('ownerId', '=', ownerId)
      .executeTakeFirst();
  }
  /** The worker's own read: it has no `AuthDto`, so it reads by id and reports the owner. */
  getExportForJob(id: string) {
    return this.db.selectFrom('memory_export').selectAll().where('id', '=', asUuid(id)).executeTakeFirst();
  }
  searchExports(
    ownerId: string,
    {
      memoryId,
      status,
    }: {
      memoryId?: string;
      status?: MemoryExportStatus[];
    } = {},
  ) {
    return this.db
      .selectFrom('memory_export')
      .selectAll()
      .where('ownerId', '=', ownerId)
      .$if(memoryId !== undefined, (qb) => qb.where('memoryId', '=', asUuid(memoryId!)))
      .$if(status !== undefined && status.length > 0, (qb) => qb.where('status', 'in', status!))
      .orderBy('createdAt', 'desc')
      .execute();
  }
  async updateExport(id: string, update: Updateable<MemoryExportTable>) {
    return this.db
      .updateTable('memory_export')
      .set({ ...update, updatedAt: new Date() })
      .where('id', '=', asUuid(id))
      .returningAll()
      .executeTakeFirst();
  }
  /**
   * Moves a run from `pending` to `running` in one statement. A duplicate delivery of the
   * same queue job, or a worker that restarts while the row still says `running`, therefore
   * cannot produce two writers for one archive: only the update that matches `pending` wins.
   */
  async claimExport(id: string) {
    return this.db
      .updateTable('memory_export')
      .set({
        status: MemoryExportStatus.Running,
        startedAt: new Date(),
        processedAssets: 0,
        updatedAt: new Date(),
      })
      .where('id', '=', asUuid(id))
      .where('status', '=', MemoryExportStatus.Pending)
      .returningAll()
      .executeTakeFirst();
  }
  /**
   * Records the owner's cancel request. It only applies to a run that has not reached a
   * terminal state, and the worker is what actually finishes the run as cancelled.
   */
  async requestExportCancel(id: string, ownerId: string) {
    return this.db
      .updateTable('memory_export')
      .set({ cancelRequestedAt: new Date(), updatedAt: new Date() })
      .where('id', '=', asUuid(id))
      .where('ownerId', '=', ownerId)
      .where('status', 'in', [MemoryExportStatus.Pending, MemoryExportStatus.Running])
      .returningAll()
      .executeTakeFirst();
  }
  async deleteExport(id: string, ownerId: string) {
    return this.db
      .deleteFrom('memory_export')
      .where('id', '=', asUuid(id))
      .where('ownerId', '=', ownerId)
      .returningAll()
      .executeTakeFirst();
  }
  /** Which of these export ids still have a run row; the rest are archives left by a cascade. */
  async getExistingExportIds(ids: string[]): Promise<Set<string>> {
    if (ids.length === 0) {
      return new Set();
    }
    const rows = await this.db.selectFrom('memory_export').select('id').where('id', 'in', ids).execute();
    return new Set(rows.map(({ id }) => id));
  }
  /** Highlight runs (FL-194) of the unsaved memories the next `cleanup` deletes. */
  getHighlightsOfExpiredMemories() {
    return this.db
      .selectFrom('memory_export')
      .innerJoin('memory', 'memory.id', 'memory_export.memoryId')
      .selectAll('memory_export')
      .where('memory_export.format', '=', MemoryExportFormat.Highlight)
      .where('memory.createdAt', '<', DateTime.now().minus({ days: 30 }).toJSDate())
      .where('memory.isSaved', '=', false)
      .execute();
  }
  /** Runs whose archive has outlived its window, and runs abandoned by a lost worker. */
  getReclaimableExports(now: Date, staleBefore: Date) {
    return this.db
      .selectFrom('memory_export')
      .selectAll()
      .where((eb) =>
        eb.or([
          eb.and([eb('status', '=', MemoryExportStatus.Ready), eb('expiresAt', '<=', now)]),
          eb.and([
            eb('status', 'in', [MemoryExportStatus.Pending, MemoryExportStatus.Running, MemoryExportStatus.Cancelling]),
            eb('updatedAt', '<=', staleBefore),
            // a highlight renders as a Studio export, whose lease and sweep recover a lost worker (FL-194)
            eb('format', '=', MemoryExportFormat.Archive),
          ]),
        ]),
      )
      .execute();
  }
  /**
   * One memory as a session sees it. `system` is the generator's own read-back of a memory it just
   * wrote, with every item it holds, Locked or not; it never answers a session.
   */
  private getByIdBuilder(id: string, options: MemoryPrivacyOptions = {}, { system = false } = {}) {
    return this.db
      .selectFrom('memory')
      .selectAll('memory')
      .select(memorySourceSpace())
      .select((eb) =>
        jsonArrayFrom(
          eb
            .selectFrom('asset')
            .selectAll('asset')
            .select(memoryAssetCity)
            .innerJoin('memory_asset', 'asset.id', 'memory_asset.assetId')
            .whereRef('memory_asset.memoriesId', '=', 'memory.id')
            .orderBy('asset.fileCreatedAt', 'asc')
            .where(system ? isOnTimelineWhateverLock('asset') : isTimelineVisible('asset', options.revealLockedOwnerId))
            .where('asset.deletedAt', 'is', null)
            .$call((qb) => withMemoryAssetFilters(qb, options)),
        ).as('assets'),
      )
      .where('id', '=', id)
      .where('deletedAt', 'is', null)
      .$if(!system, (qb) =>
        qb
          .where((eb) => withoutPrivateOnlyMemories(eb, options))
          .where(memoryHasNoHiddenItem(sql.ref('memory.id'), options))
          .where(memoryInCurrentSpace()),
      );
  }
  /**
   * FL-62: the owner's curation of these memories (hidden, their own title, their item order).
   * Only the owner's own rows are read; a row for a memory that is gone is never looked up.
   */
  async getCurations(ownerId: string, memoryIds: string[]): Promise<Map<string, MemoryCurationRow>> {
    if (memoryIds.length === 0) {
      return new Map();
    }
    const { rows } = await sql<MemoryCurationRow>`
      SELECT "memoryId"::text AS "memoryId", "hiddenAt", title, "assetOrder"::text[] AS "assetOrder"
      FROM public.memory_curation
      WHERE "ownerId" = ${ownerId}::uuid AND "memoryId" = ANY(${memoryIds}::uuid[])
    `.execute(this.db);
    return new Map(rows.map((row) => [row.memoryId, row]));
  }
  /** FL-62: the ids of the memories the owner hid. */
  async getHiddenMemoryIds(ownerId: string): Promise<string[]> {
    const { rows } = await sql<{
      memoryId: string;
    }>`
      SELECT "memoryId"::text AS "memoryId"
      FROM public.memory_curation
      WHERE "ownerId" = ${ownerId}::uuid AND "hiddenAt" IS NOT NULL
    `.execute(this.db);
    return rows.map(({ memoryId }) => memoryId);
  }
  /**
   * FL-62: saves the owner's curation of one memory. Only the given fields change; `undefined`
   * keeps the stored value. Like every fork-owned writer, it refuses while a handoff runs.
   */
  async setCuration(
    ownerId: string,
    memoryId: string,
    patch: {
      hidden?: boolean;
      title?: string | null;
      assetOrder?: string[];
    },
  ): Promise<void> {
    await this.db.transaction().execute(async (tx) => {
      const setHidden = patch.hidden !== undefined;
      const setTitle = patch.title !== undefined;
      const setOrder = patch.assetOrder !== undefined;
      const hiddenAt = patch.hidden ? new Date() : null;
      await sql`
        INSERT INTO public.memory_curation ("memoryId", "ownerId", "hiddenAt", title, "assetOrder")
        VALUES (
          ${memoryId}::uuid,
          ${ownerId}::uuid,
          ${hiddenAt}::timestamptz,
          ${patch.title ?? null}::text,
          ${patch.assetOrder ?? null}::uuid[]
        )
        ON CONFLICT ("memoryId") DO UPDATE SET
          "hiddenAt" = CASE WHEN ${setHidden}::boolean THEN excluded."hiddenAt" ELSE memory_curation."hiddenAt" END,
          title = CASE WHEN ${setTitle}::boolean THEN excluded.title ELSE memory_curation.title END,
          "assetOrder" = CASE WHEN ${setOrder}::boolean THEN excluded."assetOrder" ELSE memory_curation."assetOrder" END,
          "updatedAt" = clock_timestamp()
        WHERE memory_curation."ownerId" = excluded."ownerId"
      `.execute(tx);
    });
  }
  /** FL-62: curation rows whose memory no longer exists, removed by the memories cleanup job. */
  async cleanupCurations(): Promise<void> {
    await this.db.transaction().execute(async (tx) => {
      await sql`
        DELETE FROM public.memory_curation curation
        WHERE NOT EXISTS (SELECT 1 FROM memory WHERE memory.id = curation."memoryId")
      `.execute(tx);
    });
  }
  /** FL-62: the owner's "show less" rules, oldest first. */
  async getShowLess(userId: string): Promise<MemoryShowLessRow[]> {
    const { rows } = await sql<MemoryShowLessRow>`
      SELECT kind, value, "createdAt"
      FROM public.memory_show_less
      WHERE "userId" = ${userId}::uuid
      ORDER BY "createdAt", kind, value
    `.execute(this.db);
    return rows;
  }
  async addShowLess(userId: string, kind: string, value: string): Promise<void> {
    await this.db.transaction().execute(async (tx) => {
      await sql`
        INSERT INTO public.memory_show_less ("userId", kind, value)
        VALUES (${userId}::uuid, ${kind}, ${value})
        ON CONFLICT ("userId", kind, value) DO NOTHING
      `.execute(tx);
    });
  }
  async removeShowLess(userId: string, kind: string, value: string): Promise<void> {
    await this.db.transaction().execute(async (tx) => {
      await sql`
        DELETE FROM public.memory_show_less
        WHERE "userId" = ${userId}::uuid AND kind = ${kind} AND value = ${value}
      `.execute(tx);
    });
  }
  /**
   * FL-62: the owner's named people and pets, not hidden, whose birth date falls on one of these
   * `MM-DD` days, and (FL-864) the people whose date of passing does. Only the owner's own rows are read.
   */
  async getBirthdaySubjects(ownerId: string, monthDays: string[]): Promise<BirthdaySubject[]> {
    if (monthDays.length === 0) {
      return [];
    }
    const { rows } = await sql<BirthdaySubject>`
      SELECT 'person' AS subject, person."personGroupId"::text AS id, person.name,
        to_char(person."birthDate", 'YYYY-MM-DD') AS "birthDate",
        to_char(person_profile."deathDate", 'YYYY-MM-DD') AS "deathDate",
        person_profile."birthDatePrecision", person_profile."deathDatePrecision"
      FROM person
      LEFT JOIN person_profile
        ON person_profile."ownerId" = person."ownerId" AND person_profile."personId" = person."personGroupId"
      WHERE person."ownerId" = ${ownerId}::uuid AND person."isHidden" = false AND person.name <> ''
        -- FL-1814: a date known only to the month or the year has no day to remember
        AND (
          (to_char(person."birthDate", 'MM-DD') = ANY(${monthDays}::text[])
            AND person_profile."birthDatePrecision" IS NULL)
          OR (to_char(person_profile."deathDate", 'MM-DD') = ANY(${monthDays}::text[])
            AND person_profile."deathDatePrecision" IS NULL)
        )
      UNION ALL
      SELECT 'pet' AS subject, id::text AS id, name, to_char("birthDate", 'YYYY-MM-DD') AS "birthDate",
        NULL::text AS "deathDate", NULL::text AS "birthDatePrecision", NULL::text AS "deathDatePrecision"
      FROM pet
      WHERE "ownerId" = ${ownerId}::uuid AND "isHidden" = false AND name <> '' AND "birthDate" IS NOT NULL
        AND to_char("birthDate", 'MM-DD') = ANY(${monthDays}::text[])
    `.execute(this.db);
    return rows;
  }
  /**
   * FL-62: the owner's own timeline photos and videos of one of their people or pets, oldest
   * first, optionally within a local-time window. Only items with a preview, never archived or
   * trashed ones; Locked ones count too (FL-195 follow-up), and the memory is then hidden while the
   * session is locked. A person counts only through the owner's own person row.
   */
  getSubjectAssets(
    ownerId: string,
    subject: 'person' | 'pet',
    subjectId: string,
    window?: {
      from: Date;
      to: Date;
    },
    /** FL-880: only items on the open timeline, never Locked ones (a Locked item still stores `timeline`) */
    timelineOnly = false,
  ): Promise<
    {
      id: string;
      localDateTime: Date;
    }[]
  > {
    return this.db
      .selectFrom('asset')
      .select(['asset.id', 'asset.localDateTime'])
      .where('asset.ownerId', '=', ownerId)
      .where(isOnTimelineWhateverLock('asset'))
      .$if(timelineOnly, (qb) => qb.where(isNotLocked('asset')))
      .where(libraryScopePredicate(LibraryScope.Personal))
      .where('asset.deletedAt', 'is', null)
      .where((eb) =>
        eb.exists((qb) =>
          qb
            .selectFrom('asset_file')
            .whereRef('asset_file.assetId', '=', 'asset.id')
            .where('asset_file.type', '=', AssetFileType.Preview),
        ),
      )
      .where((eb) =>
        subject === 'person'
          ? eb.exists((qb) =>
              qb
                .selectFrom('asset_face')
                .innerJoin('person', (join) =>
                  join
                    .onRef('person.personGroupId', '=', 'asset_face.personGroupId')
                    .onRef('person.ownerId', '=', 'asset.ownerId'),
                )
                .whereRef('asset_face.assetId', '=', 'asset.id')
                .where('asset_face.deletedAt', 'is', null)
                .where('asset_face.isVisible', '=', true)
                .where('asset_face.personGroupId', '=', subjectId),
            )
          : eb.exists((qb) =>
              qb
                .selectFrom('pet_observation')
                .innerJoin('pet', 'pet.id', 'pet_observation.petId')
                .whereRef('pet_observation.assetId', '=', 'asset.id')
                .whereRef('pet.ownerId', '=', 'asset.ownerId')
                .where('pet_observation.state', '=', PetObservationState.Confirmed)
                .where('pet.id', '=', subjectId),
            ),
      )
      .$if(!!window, (qb) =>
        qb.where('asset.localDateTime', '>=', window!.from).where('asset.localDateTime', '<', window!.to),
      )
      .orderBy('asset.localDateTime', 'asc')
      .limit(5000)
      .execute();
  }
  /**
   * FL-62: the owner's named, visible people and pets with at least `minAssets` of the owner's
   * timeline items in a local-time window, most items first.
   */
  async getRecapSubjects(
    ownerId: string,
    window: {
      from: Date;
      to: Date;
    },
    minAssets: number,
    limit: number,
  ): Promise<
    {
      subject: 'person' | 'pet';
      id: string;
      name: string;
      count: number;
    }[]
  > {
    const { rows } = await sql<{
      subject: 'person' | 'pet';
      id: string;
      name: string;
      count: number;
    }>`
      SELECT * FROM (
        SELECT 'person' AS subject, person."personGroupId"::text AS id, person.name, count(DISTINCT asset.id)::int AS count
        FROM person
        INNER JOIN asset_face ON asset_face."personGroupId" = person."personGroupId"
          AND asset_face."deletedAt" IS NULL AND asset_face."isVisible" = true
        INNER JOIN asset ON asset.id = asset_face."assetId" AND asset."ownerId" = person."ownerId"
        WHERE person."ownerId" = ${ownerId}::uuid AND person."isHidden" = false AND person.name <> ''
          AND asset.visibility = ${AssetVisibility.Timeline} AND asset."deletedAt" IS NULL
          AND ${libraryScopePredicate(LibraryScope.Personal)}
          AND asset."localDateTime" >= ${window.from} AND asset."localDateTime" < ${window.to}
        GROUP BY person."personGroupId", person.name
        UNION ALL
        SELECT 'pet' AS subject, pet.id::text AS id, pet.name, count(DISTINCT asset.id)::int AS count
        FROM pet
        INNER JOIN pet_observation ON pet_observation."petId" = pet.id
          AND pet_observation.state = ${PetObservationState.Confirmed}
        INNER JOIN asset ON asset.id = pet_observation."assetId" AND asset."ownerId" = pet."ownerId"
        WHERE pet."ownerId" = ${ownerId}::uuid AND pet."isHidden" = false AND pet.name <> ''
          AND asset.visibility = ${AssetVisibility.Timeline} AND asset."deletedAt" IS NULL
          AND ${libraryScopePredicate(LibraryScope.Personal)}
          AND asset."localDateTime" >= ${window.from} AND asset."localDateTime" < ${window.to}
        GROUP BY pet.id, pet.name
      ) subjects
      WHERE count >= ${minAssets}
      ORDER BY count DESC, name
      LIMIT ${limit}
    `.execute(this.db);
    return rows;
  }
  /**
   * FL-62: the owner's memories of one type whose data names this subject, for duplicate suppression. A
   * birthday and the anniversary of a passing (FL-864) in the same year are told apart by `deathAnniversary`.
   */
  async hasSubjectMemory(
    ownerId: string,
    type: MemoryType,
    subjectId: string,
    year: number,
    deathAnniversary = false,
  ): Promise<boolean> {
    const row = await this.db
      .selectFrom('memory')
      .select('memory.id')
      .where('ownerId', '=', ownerId)
      .where('type', '=', type)
      .where(sql`"memory"."data"->>'subjectId'`, '=', subjectId)
      .where(sql`("memory"."data"->>'year')::int`, '=', year)
      .where(sql`coalesce(("memory"."data"->>'deathAnniversary')::boolean, false)`, '=', deathAnniversary)
      // FL-880: a Mother's Day memory is a recap too, and must not stand in for the person's yearly one
      .where('memory.occasion', 'is', null)
      .limit(1)
      .executeTakeFirst();
    return !!row;
  }
  /** FL-880: whether this owner already has this occasion's memory of this person this year, deleted or not. */
  async hasOccasionMemory(ownerId: string, occasion: string, subjectId: string, year: number): Promise<boolean> {
    const row = await this.db
      .selectFrom('memory')
      .select('memory.id')
      .where('ownerId', '=', ownerId)
      .where('type', '=', MemoryType.PersonRecap)
      .where('memory.occasion', '=', occasion)
      .where(sql`"memory"."data"->>'subjectId'`, '=', subjectId)
      .where(sql`("memory"."data"->>'year')::int`, '=', year)
      .limit(1)
      .executeTakeFirst();
    return !!row;
  }
  /** FL-62: names of the owner's own people or pets among these ids; another owner's never match. */
  async getOwnSubjectNames(ownerId: string, subject: 'person' | 'pet', ids: string[]): Promise<Map<string, string>> {
    const valid = ids.filter((id) => isUuid(id));
    if (valid.length === 0) {
      return new Map();
    }
    const rows =
      subject === 'person'
        ? await this.db
            .selectFrom('person')
            .select(['person.personGroupId as id', 'person.name'])
            .where('person.ownerId', '=', ownerId)
            .where('person.personGroupId', 'in', valid)
            .execute()
        : await this.db
            .selectFrom('pet')
            .select(['pet.id', 'pet.name'])
            .where('pet.ownerId', '=', ownerId)
            .where('pet.id', 'in', valid)
            .execute();
    return new Map(rows.map(({ id, name }) => [id, name]));
  }
}
