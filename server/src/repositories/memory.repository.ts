import { Injectable } from '@nestjs/common';
import {
  type ExpressionBuilder,
  type Insertable,
  type Kysely,
  type NotNull,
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
import type { HolidayCandidate, HolidayExclusions, HolidayPhoto } from 'src/utils/holiday-photos.js';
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
import { configureHnswSession } from 'src/repositories/internal/search-queries.js';
import { DB } from 'src/schema/index.js';
import { MemoryExportTable } from 'src/schema/tables/memory-export.table.js';
import { MemoryTable } from 'src/schema/tables/memory.table.js';
import {
  anyUuid,
  asUuid,
  getHiddenContentFilter,
  hiddenFromSession,
  isScreenshotAsset,
  memoryHasNoHiddenItem,
  memoryInCurrentSpace,
  memoryItemStillInSpace,
  withHiddenContentFilter,
} from 'src/utils/database.js';
import { hasGoodDate } from 'src/utils/date-sanity.js';
import { libraryScopePredicate } from 'src/utils/library-scope.js';
import { isNotLocked, isOnTimelineWhateverLock, isTimelineVisible, revealedLockScope } from 'src/utils/locked.js';
import { HIGH_IMPORTANCE_RETENTION_THRESHOLD } from 'src/utils/memory-importance.js';

/** Owner-level curation and "show less" exclusions applied to memory queries. */
export type MemoryCurationFilter = {
  /** Memory ids hidden by the owner. */
  excludeIds?: string[];
  /** Restrict results exclusively to these memory ids. */
  onlyIds?: string[];
  /** Memory types suppressed via show-less preferences. */
  excludeTypes?: string[];
  /** `MM-DD` calendar dates suppressed for on-this-day, birthday, and occasion memories. */
  excludeDates?: string[];
  /** Person or pet subject ids suppressed from birthdays and recaps. */
  excludeSubjectIds?: string[];
  /** Person group ids whose photos are excluded from all memory asset lists. */
  excludePersonIds?: string[];
  /** Pet ids whose photos are excluded from all memory asset lists. */
  excludePetIds?: string[];
};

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

/** A person or pet whose birthday or passing anniversary falls on a memory generation date. */
export type BirthdaySubject = {
  subject: 'person' | 'pet';
  id: string;
  name: string;
  /** `YYYY-MM-DD`, or null when matched solely by date of passing. */
  birthDate: string | null;
  /** `YYYY-MM-DD`, or null when unset or for pets. */
  deathDate?: string | null;
  /** Set when birth date is known only to month or year precision. */
  birthDatePrecision?: string | null;
  deathDatePrecision?: string | null;
};

type MemoryPrivacyOptions = HiddenContentQueryOptions & MemoryCurationFilter;

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const SLIM_MEMORY_ASSET_COLUMNS = [
  'asset.id',
  'asset.ownerId',
  'asset.isFavorite',
  'asset.type',
  'asset.thumbhash',
  'asset.fileCreatedAt',
  'asset.localDateTime',
  'asset.width',
  'asset.height',
  'asset.visibility',
] as const;

const isNonEmpty = (values?: string[]): values is string[] => Boolean(values && values.length > 0);
const filterUuids = (ids: string[]): string[] => ids.filter((id) => UUID_PATTERN.test(id));

const selectAssetCity = (eb: ExpressionBuilder<DB, 'asset'>) =>
  eb.selectFrom('asset_exif').select('asset_exif.city').whereRef('asset_exif.assetId', '=', 'asset.id').as('city');

const selectSourceSpace = () =>
  sql<{ id: string; name: string } | null>`(
    select json_build_object('id', source_space.id, 'name', source_space."albumName")
    from album as source_space
    where source_space.id = "memory"."sourceSpaceId"
  )`.as('sourceSpace');

const excludeFullyPrivateMemories = (eb: ExpressionBuilder<DB, 'memory'>, options: MemoryPrivacyOptions) => {
  const hasStrictPrivacy = Boolean(getHiddenContentFilter(options));
  return eb.or([
    eb.not((subEb) =>
      subEb.exists(
        subEb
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
        .$if(hasStrictPrivacy, (qb) =>
          qb.where(isTimelineVisible('asset', options.revealLockedOwnerId)).where('asset.deletedAt', 'is', null),
        )
        .$call((qb) => withHiddenContentFilter(qb, options))
        .offset(0),
    ),
  ]);
};

const applyMemoryAssetVisibilityFilters = <O>(
  qb: SelectQueryBuilder<DB, 'asset' | 'memory_asset', O>,
  options: MemoryPrivacyOptions,
) =>
  withHiddenContentFilter(qb, options)
    .where(libraryScopePredicate(LibraryScope.Personal))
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
            .select((innerEb) => innerEb.val(1).as('one'))
            .whereRef('asset_face.assetId', '=', 'asset.id')
            .where('person.isHidden', '=', true),
        ),
      ),
    )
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
    .where(
      sql<boolean>`(
        "memory"."type" not in (${sql.lit(MemoryType.Birthday)}, ${sql.lit(MemoryType.PersonRecap)})
        or ("memory"."data"->>'subject' = ${sql.lit('person')} and exists (
          select from "asset_face"
          where "asset_face"."assetId" = "asset"."id"
            and "asset_face"."deletedAt" is null
            and "asset_face"."isVisible" = true
            and "asset_face"."personGroupId" = case
              when pg_input_is_valid("memory"."data"->>'subjectId', 'uuid')
              then ("memory"."data"->>'subjectId')::uuid
            end
        ))
        or ("memory"."data"->>'subject' = ${sql.lit('pet')} and exists (
          select from "pet_observation"
          where "pet_observation"."assetId" = "asset"."id"
            and "pet_observation"."state" = ${sql.lit(PetObservationState.Confirmed)}
            and "pet_observation"."petId" = case
              when pg_input_is_valid("memory"."data"->>'subjectId', 'uuid')
              then ("memory"."data"->>'subjectId')::uuid
            end
        ))
      )`,
    )
    .$if(isNonEmpty(options.excludePersonIds), (query) =>
      query.where((eb) =>
        eb.not(
          eb.exists(
            eb
              .selectFrom('asset_face')
              .innerJoin('person', (join) =>
                join
                  .onRef('person.personGroupId', '=', 'asset_face.personGroupId')
                  .onRef('person.ownerId', '=', 'asset.ownerId'),
              )
              .select((innerEb) => innerEb.val(1).as('one'))
              .whereRef('asset_face.assetId', '=', 'asset.id')
              .where('asset_face.personGroupId', 'in', options.excludePersonIds!),
          ),
        ),
      ),
    )
    .$if(isNonEmpty(options.excludePetIds), (query) =>
      query.where((eb) =>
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
      .where('asset.visibility', '!=', AssetVisibility.Timeline)
      .execute();

    // Retention uses the generation-time `importanceScore` stored in `memory.data` (high-importance
    // event stories >= threshold stay past 30 days even when unsaved; runtime boosts such as later
    // favorites do not retroactively alter retention unless the owner saves the memory).
    return this.db
      .deleteFrom('memory')
      .where('createdAt', '<', DateTime.now().minus({ days: 30 }).toJSDate())
      .where('isSaved', '=', false)
      .where((eb) =>
        eb.or([
          eb('type', '!=', MemoryType.EventStory),
          eb(
            sql<number>`COALESCE(("memory"."data"->>'importanceScore')::int, 0)`,
            '<',
            HIGH_IMPORTANCE_RETENTION_THRESHOLD,
          ),
        ]),
      )
      .execute();
  }

  searchBuilder(ownerId: string, dto: MemorySearchDto, options: MemoryPrivacyOptions = {}) {
    return this.db
      .selectFrom('memory')
      .$if(dto.isSaved !== undefined, (qb) => qb.where('isSaved', '=', dto.isSaved!))
      .$if(dto.type !== undefined, (qb) => qb.where('type', '=', dto.type!))
      .$if(dto.for !== undefined, (qb) =>
        qb
          .where((eb) => eb.or([eb('showAt', 'is', null), eb('showAt', '<=', dto.for!)]))
          .where((eb) => eb.or([eb('hideAt', 'is', null), eb('hideAt', '>=', dto.for!)])),
      )
      .$if(dto.isUpcoming !== undefined, (qb) => {
        const now = DateTime.now().toJSDate();
        return dto.isUpcoming
          ? qb.where('showAt', '>', now)
          : qb.where((eb) => eb.or([eb('showAt', 'is', null), eb('showAt', '<=', now)]));
      })
      .where('deletedAt', dto.isTrashed ? 'is not' : 'is', null)
      .$if(!dto.includeSpaces && dto.id === undefined, (qb) => qb.where('memory.sourceSpaceId', 'is', null))
      .where('ownerId', '=', ownerId)
      .$if(options.onlyIds !== undefined, (qb) =>
        isNonEmpty(options.onlyIds) ? qb.where('memory.id', 'in', options.onlyIds) : qb.where(sql<boolean>`false`),
      )
      .$if(isNonEmpty(options.excludeIds), (qb) => qb.where('memory.id', 'not in', options.excludeIds!))
      .$if(isNonEmpty(options.excludeTypes), (qb) =>
        qb.where('memory.type', 'not in', options.excludeTypes! as MemoryType[]),
      )
      .$if(isNonEmpty(options.excludeDates), (qb) =>
        qb.where((eb) =>
          eb.not(
            eb.and([
              eb.or([
                eb('memory.type', 'in', [MemoryType.OnThisDay, MemoryType.Birthday]),
                eb('memory.occasion', 'is not', null),
              ]),
              eb(sql`to_char("memory"."memoryAt" at time zone 'UTC', 'MM-DD')`, 'in', options.excludeDates!),
            ]),
          ),
        ),
      )
      .$if(isNonEmpty(options.excludeSubjectIds), (qb) =>
        qb.where((eb) =>
          eb.or([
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
            .$call((qb) => applyMemoryAssetVisibilityFilters(qb, options)),
        ),
      )
      .where((eb) => excludeFullyPrivateMemories(eb, options))
      .where(memoryHasNoHiddenItem(sql.ref('memory.id'), options))
      .where(memoryInCurrentSpace());
  }

  @GenerateSql(
    { params: [DummyValue.UUID, {}, { excludeNsfw: true }] },
    { name: 'date filter', params: [DummyValue.UUID, { for: DummyValue.DATE }, { excludeNsfw: true }] },
  )
  statistics(ownerId: string, dto: MemorySearchDto, options: MemoryPrivacyOptions = {}) {
    return this.searchBuilder(ownerId, dto, options)
      .select((eb) => eb.fn.countAll<number>().as('total'))
      .executeTakeFirstOrThrow();
  }

  @GenerateSql({
    params: [
      DummyValue.UUID,
      {},
      [MemoryType.PetStory, MemoryType.Birthday, MemoryType.PersonRecap],
      { excludeNsfw: true },
    ],
  })
  getSubjectMemories(
    ownerId: string,
    dto: MemorySearchDto,
    types: readonly MemoryType[],
    options: MemoryPrivacyOptions = {},
  ) {
    if (types.length === 0) {
      return Promise.resolve([]);
    }
    return this.searchBuilder(ownerId, { ...dto, type: undefined }, options)
      .select(['memory.id', 'memory.type', 'memory.data'])
      .where('memory.type', 'in', [...types])
      .execute();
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
            .$if(!dto.slim, (qb) => qb.selectAll('asset'))
            .$if(Boolean(dto.slim), (qb) => qb.select(SLIM_MEMORY_ASSET_COLUMNS))
            .select(selectAssetCity)
            .innerJoin('memory_asset', 'asset.id', 'memory_asset.assetId')
            .whereRef('memory_asset.memoriesId', '=', 'memory.id')
            .where(isTimelineVisible('asset', options.revealLockedOwnerId))
            .where('asset.deletedAt', 'is', null)
            .$call((qb) => applyMemoryAssetVisibilityFilters(qb, options))
            .orderBy('asset.fileCreatedAt', 'asc'),
        ).as('assets'),
      )
      .selectAll('memory')
      .select(selectSourceSpace())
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
    return this.buildGetByIdQuery(id, options).executeTakeFirst();
  }

  /** Where each of these items was taken and how good it is, in the order they were taken. */
  @GenerateSql({ params: [[DummyValue.UUID]] })
  getTripPhotos(assetIds: string[]) {
    return this.db
      .selectFrom('asset')
      .innerJoin('asset_exif', 'asset_exif.assetId', 'asset.id')
      .leftJoin('asset_best_photo_score', 'asset_best_photo_score.assetId', 'asset.id')
      .select([
        'asset.id',
        'asset.localDateTime',
        'asset_exif.latitude',
        'asset_exif.longitude',
        'asset_exif.city',
        'asset_exif.state',
        'asset_exif.country',
        'asset_best_photo_score.score',
      ])
      .where('asset.id', '=', anyUuid(assetIds))
      .where('asset_exif.latitude', 'is not', null)
      .where('asset_exif.longitude', 'is not', null)
      .$narrowType<{ latitude: NotNull; longitude: NotNull }>()
      .orderBy('asset.localDateTime')
      .orderBy('asset.id')
      .execute();
  }

  async create(memory: Insertable<MemoryTable>, assetIds: Set<string>) {
    const createdId = await this.db.transaction().execute(async (tx) => {
      const { id } = await tx.insertInto('memory').values(memory).returning('id').executeTakeFirstOrThrow();
      if (assetIds.size > 0) {
        const links = [...assetIds].map((assetId) => ({ memoriesId: id, assetId }));
        await tx.insertInto('memory_asset').values(links).execute();
      }
      return id;
    });

    return this.buildGetByIdQuery(createdId, {}, { system: true }).executeTakeFirstOrThrow();
  }

  @GenerateSql({ params: [DummyValue.UUID, { ownerId: DummyValue.UUID, isSaved: true }, { excludeNsfw: true }] })
  async update(id: string, memory: Updateable<MemoryTable>, options: MemoryPrivacyOptions = {}) {
    await this.db.updateTable('memory').set(memory).where('id', '=', id).execute();
    return this.buildGetByIdQuery(id, options).executeTakeFirstOrThrow();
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
    const rows = await this.db
      .selectFrom('memory_asset')
      .select(['assetId'])
      .where('memoriesId', '=', id)
      .where('assetId', 'in', assetIds)
      .execute();
    return new Set(rows.map(({ assetId }) => assetId));
  }

  @GenerateSql({ params: [DummyValue.UUID, [DummyValue.UUID]] })
  async addAssetIds(id: string, assetIds: string[]) {
    if (assetIds.length === 0) {
      return;
    }
    // one array parameter, so any number of items is one statement: all of them are added or none
    await sql`
      INSERT INTO memory_asset ("memoriesId", "assetId")
      SELECT ${id}::uuid, unnest(${assetIds}::uuid[])
    `.execute(this.db);
  }

  @GenerateSql({ params: [DummyValue.UUID, [DummyValue.UUID]] })
  @Chunked({ paramIndex: 1 })
  async removeAssetIds(id: string, assetIds: string[]) {
    if (assetIds.length === 0) {
      return;
    }
    await this.db.deleteFrom('memory_asset').where('memoriesId', '=', id).where('assetId', 'in', assetIds).execute();
  }

  /** Selects top-ranked items across the owner's visible "on this day" memories for a UTC day (`yyyy-MM-dd`). */
  getOnThisDayItems(ownerId: string, day: string, options: MemoryPrivacyOptions, limit = 5) {
    const visibleMemories = this.searchBuilder(ownerId, { type: MemoryType.OnThisDay }, options)
      .where('memory.showAt', '=', new Date(`${day}T00:00:00.000Z`))
      .where('memory.sourceSpaceId', 'is', null)
      .select('memory.id');

    return this.db
      .selectFrom('asset')
      .leftJoin('asset_best_photo_score', 'asset_best_photo_score.assetId', 'asset.id')
      .leftJoin('asset_exif', 'asset_exif.assetId', 'asset.id')
      .select(['asset.id', 'asset.localDateTime', 'asset_exif.city'])
      .select(sql<number>`(count(*) over (partition by date_part('year', asset."localDateTime")))::int`.as('yearCount'))
      .where('asset.deletedAt', 'is', null)
      .where('asset.visibility', '=', AssetVisibility.Timeline)
      .where(isNotLocked('asset'))
      .where('asset.id', 'in', (eb) =>
        applyMemoryAssetVisibilityFilters(
          eb
            .selectFrom('memory_asset')
            .innerJoin('memory', 'memory.id', 'memory_asset.memoriesId')
            .innerJoin('asset', 'asset.id', 'memory_asset.assetId')
            .select('asset.id')
            .where('memory_asset.memoriesId', 'in', visibleMemories),
          options,
        ),
      )
      .orderBy(sql`coalesce(asset_best_photo_score.score, 0)`, 'desc')
      .orderBy('asset.id')
      .limit(limit)
      .execute();
  }

  /** Lists existing `memoryAt` timestamps for an owner and memory type (including soft-deleted rows) in a window. */
  async getExistingMemoryDates(ownerId: string, type: MemoryType, from: Date, to: Date): Promise<Date[]> {
    const rows = await this.db
      .selectFrom('memory')
      .select(['memoryAt'])
      .where('ownerId', '=', ownerId)
      .where('type', '=', type)
      .where('memoryAt', '>=', from)
      .where('memoryAt', '<=', to)
      .where('sourceSpaceId', 'is', null)
      .execute();
    return rows.map(({ memoryAt }) => memoryAt);
  }

  /** Reports whether an owner already has a weekly recap for the Monday key `week` (`yyyy-MM-dd`). */
  async hasWeeklyRecap(ownerId: string, week: string): Promise<boolean> {
    const row = await this.db
      .selectFrom('memory')
      .select('memory.id')
      .where('ownerId', '=', ownerId)
      .where(sql`"memory"."data"->'recap'->>'week'`, '=', week)
      .limit(1)
      .executeTakeFirst();
    return Boolean(row);
  }

  /** Fetches open-timeline personal media candidates in `[from, to]` ordered by best-photo score for weekly recaps. */
  getWeeklyRecapCandidates(
    ownerId: string,
    from: Date,
    to: Date,
    options: HiddenContentQueryOptions,
  ): Promise<{ id: string; localDateTime: Date; score: number | null }[]> {
    return this.db
      .selectFrom('asset')
      .leftJoin('asset_best_photo_score', 'asset_best_photo_score.assetId', 'asset.id')
      .select(['asset.id', 'asset.localDateTime', 'asset_best_photo_score.score'])
      .where('asset.ownerId', '=', ownerId)
      .where(isTimelineVisible('asset'))
      .where(libraryScopePredicate(LibraryScope.Personal))
      .where('asset.deletedAt', 'is', null)
      .where('asset.status', '=', AssetStatus.Active)
      .where('asset.type', 'in', [AssetType.Image, AssetType.Video])
      .where('asset.dateAccuracy', 'is', null)
      .where('asset.localDateTime', '>=', from)
      .where('asset.localDateTime', '<=', to)
      .$call((qb) => withHiddenContentFilter(qb, options))
      .orderBy('asset_best_photo_score.score', (ob) => ob.desc().nullsLast())
      .orderBy('asset.localDateTime', 'asc')
      .execute();
  }

  /** Returns shared space ids that already generated a memory of `type` at `showAt` for `ownerId`. */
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

  /** Reports whether the owner has any personal (non-space) memory row. */
  async hasAny(ownerId: string): Promise<boolean> {
    const row = await this.db
      .selectFrom('memory')
      .select('id')
      .where('ownerId', '=', ownerId)
      .where('sourceSpaceId', 'is', null)
      .limit(1)
      .executeTakeFirst();
    return Boolean(row);
  }

  /** Returns the earliest `createdAt` timestamp among the owner's non-deleted assets. */
  async getFirstAssetCreatedAt(ownerId: string): Promise<Date | null> {
    const row = await this.db
      .selectFrom('asset')
      .select((eb) => eb.fn.min('createdAt').as('first'))
      .where('ownerId', '=', ownerId)
      .where('deletedAt', 'is', null)
      .executeTakeFirst();
    return row?.first ?? null;
  }

  /** Fetches up to `perSpace` prior-year "on this day" candidate items from other members in enabled shared spaces. */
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

  /** Fetches a calendar-year spread of candidate items from other members in enabled shared spaces. */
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

  /** Deletes space-sourced memories previously identified for owners who left their source space. */
  async removeLeftSpaceMemories(ids: string[]): Promise<void> {
    if (ids.length > 0) {
      await this.db.deleteFrom('memory').where('id', 'in', ids).execute();
    }
  }

  /** Finds space-sourced memories whose owners are no longer members of the originating space. */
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

  /** Lists confirmed photos of an owner's named, visible pets captured within `[from, to]`. */
  getPetStoryCandidates(ownerId: string, from: Date, to: Date) {
    return this.db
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
      .where(isOnTimelineWhateverLock('asset'))
      .where(libraryScopePredicate(LibraryScope.Personal))
      .where('asset.deletedAt', 'is', null)
      .where('asset.dateAccuracy', 'is', null)
      .where('asset.localDateTime', '>=', from)
      .where('asset.localDateTime', '<=', to)
      .orderBy('asset.localDateTime', 'asc')
      .execute();
  }

  /** Returns existing `petId:month` keys for pet stories in `[from, to]`. */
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

  /** Loads current pet metadata for the owner's pet story subject ids. */
  getStoryPets(ownerId: string, ids: string[]) {
    const petIds = filterUuids(ids);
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

  /** Loads current person names, visibility, and birth/passing dates for story subject ids. */
  getStoryPeople(ownerId: string, ids: string[]) {
    const personGroupIds = filterUuids(ids);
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

  /** Identifies which asset ids among `assetIds` are hidden from a session under `options`. */
  @GenerateSql({ params: [[DummyValue.UUID], { excludeNsfw: true }] })
  async getHiddenItemIds(assetIds: string[], options: HiddenContentQueryOptions = {}): Promise<Set<string>> {
    const validIds = filterUuids(assetIds);
    if (validIds.length === 0) {
      return new Set();
    }
    const rows = await this.db
      .selectFrom('asset')
      .select('asset.id')
      .where('asset.id', 'in', validIds)
      .where(hiddenFromSession(options, 'asset'))
      .execute();
    return new Set(rows.map(({ id }) => id));
  }

  /** FL-2415: which photos the owner may choose for the holiday message: never Locked, sensitive or hidden ones. */
  private holidayAllowed(ownerId: string, options: Pick<HiddenContentQueryOptions, 'hiddenContent'>) {
    return sql`asset."ownerId" = ${ownerId}::uuid
        and asset.type = ${AssetType.Image}
        and asset.status = ${AssetStatus.Active}
        and asset."deletedAt" is null
        and ${isTimelineVisible('asset')}
        and ${isNotLocked('asset')}
        and asset.is_nsfw is not true
        and not ${hiddenFromSession({ hiddenContent: options.hiddenContent }, 'asset')}
        and ${libraryScopePredicate(LibraryScope.Personal)}`;
  }

  /** What makes one of those fit to be chosen for them, whatever its date. */
  private holidayPhoto(
    ownerId: string,
    options: Pick<HiddenContentQueryOptions, 'hiddenContent'>,
    exclude: HolidayExclusions,
  ) {
    return sql`${this.holidayAllowed(ownerId, options)}
        and asset."localDateTime" <= now() + interval '14 hours'
        and ${hasGoodDate('asset')}
        and asset."dateAccuracy" is null
        and (asset."stackId" is null or stack."primaryAssetId" = asset.id)
        and not coalesce(${isScreenshotAsset}, false)
        and coalesce(asset_exif.rating, 0) not in (-1, 1, 2)
        and to_char(asset."localDateTime" at time zone 'UTC', 'MM-DD') <> all(${exclude.dates}::text[])
        and exists (
          select from public.asset_file
          where asset_file."assetId" = asset.id and asset_file.type = ${AssetFileType.Preview}
        )
        and not exists (
          select from public.asset_face
          inner join public.person
            on person."personGroupId" = asset_face."personGroupId" and person."ownerId" = asset."ownerId"
          where asset_face."assetId" = asset.id and asset_face."deletedAt" is null
            and (person."isHidden" or person."personGroupId" = any(${exclude.personIds}::uuid[]))
        )
        and not exists (
          select from public.pet_observation
          inner join public.pet on pet.id = pet_observation."petId" and pet."ownerId" = asset."ownerId"
          where pet_observation."assetId" = asset.id
            and pet_observation.state = ${PetObservationState.Confirmed}
            and (pet."isHidden" or pet.id = any(${exclude.petIds}::uuid[]))
        )`;
  }

  /** Favorite, star rating, children, people and the Best Photos score, added up. */
  /** What the owner thinks of it, who is in it, and how good a picture it is: eyes open and sharp, not blurred or tiny. */
  private holidayMerit = sql`(case when dated."isFavorite" then 3 else 0 end
            + case when asset_exif.rating >= 4 then asset_exif.rating - 2 else 0 end
            + case when people.child then 3 else 0 end
            + case when people.anyone then 1 else 0 end
            + case when people.eyes < 0.35 then -2 else 0 end
            + case when people.sharpness < 0.25 then -1.5 when people.sharpness > 0.5 then 1 else 0 end
            + case when asset_best_photo_score."technicalScore" < 0.35 then -2.5 else 0 end
            + case
                when asset_exif."exifImageWidth"::float8 * asset_exif."exifImageHeight" < 1000000 then -3
                when asset_exif."exifImageWidth"::float8 * asset_exif."exifImageHeight" < 2000000 then -1
                else 0
              end
            + coalesce(asset_best_photo_score.score, 0) * 2)::float8`;

  /** Who is in the photo, the middle of their faces as a part of its width and height, and how their eyes came out. */
  private holidayPeople = sql`select count(*) > 0 as anyone,
            coalesce(bool_or(
              dated."localDateTime" >= person."birthDate"
              and dated."localDateTime" < person."birthDate" + interval '13 years'
            ), false) as child,
            avg(asset_face."eyesOpen") as eyes,
            avg(asset_face."eyeSharpness") as sharpness,
            avg((asset_face."boundingBoxX1" + asset_face."boundingBoxX2") / 2.0 / nullif(asset_face."imageWidth", 0))::float8 as x,
            avg((asset_face."boundingBoxY1" + asset_face."boundingBoxY2") / 2.0 / nullif(asset_face."imageHeight", 0))::float8 as y
          from public.asset_face
          left join public.person
            on person."personGroupId" = asset_face."personGroupId" and person."ownerId" = dated."ownerId"
          where asset_face."assetId" = dated.id and asset_face."deletedAt" is null and asset_face."isVisible" = true`;

  /**
   * FL-2415: the owner's photos worth showing in the holiday message, at most twenty from each year and tier.
   * Locked and hidden items never qualify, whatever the session, nor does anything the owner asked memories to
   * show less of: `exclude` holds those people, pets and `MM-DD` dates. `from` is December 20 to 31 of every year,
   * or the rest of the past year.
   */
  async getHolidayCandidates(
    ownerId: string,
    options: Pick<HiddenContentQueryOptions, 'hiddenContent'>,
    exclude: HolidayExclusions,
    from: 'holidays' | 'past-year',
  ): Promise<HolidayCandidate[]> {
    const takenAt = sql`(asset."localDateTime" at time zone 'UTC')`;
    // Written as the index on the date has it, so a large library is not read from end to end.
    const inSeason =
      from === 'holidays'
        ? sql`${takenAt}::date = any(array(
            select make_date(year, 12, day)
            from generate_series(1900, extract(year from now())::int) year, generate_series(20, 31) day
          ))`
        : sql`${takenAt}::date > (now() - interval '1 year')::date
            and not (extract(month from ${takenAt}) = 12 and extract(day from ${takenAt}) >= 20)`;
    const { rows } = await sql<HolidayCandidate>`
      with dated as (
        select asset.id, asset."ownerId", asset."localDateTime", asset."isFavorite",
          extract(year from ${takenAt}) as year,
          case
            when extract(month from ${takenAt}) = 12 and extract(day from ${takenAt}) = 25 then 0
            when extract(month from ${takenAt}) = 12 and extract(day from ${takenAt}) = 24 then 1
            when extract(month from ${takenAt}) = 12 and extract(day from ${takenAt}) >= 20 then 2
            else 3
          end as tier
        from public.asset
        left join public.asset_exif on asset_exif."assetId" = asset.id
        left join public.stack on stack.id = asset."stackId"
        where ${this.holidayPhoto(ownerId, options, exclude)}
          and ${inSeason}
      ),
      judged as (
        select dated.id, dated."localDateTime", dated.year, dated.tier, people.x, people.y,
          ${this.holidayMerit} as merit
        from dated
        left join public.asset_exif on asset_exif."assetId" = dated.id
        left join public.asset_best_photo_score on asset_best_photo_score."assetId" = dated.id
        cross join lateral (
          ${this.holidayPeople}
        ) people
      ),
      ranked as (
        select *, row_number() over (partition by tier, year order by merit desc, id) as place
        from judged
        where merit >= case when tier = 3 then 4 else 3 end
      )
      select id, "localDateTime", tier, merit, x, y from ranked where place <= 20
      order by tier, merit desc, id
    `.execute(this.db);
    return rows;
  }

  /**
   * FL-2415: the owner's photos that show what `embedding` describes, closest first; none further than `maxDistance`,
   * and none with less merit than `leastMerit`.
   */
  getHolidayMatches(
    ownerId: string,
    options: Pick<HiddenContentQueryOptions, 'hiddenContent'>,
    exclude: HolidayExclusions,
    { embedding, maxDistance, leastMerit }: { embedding: string; maxDistance: number; leastMerit: number },
  ): Promise<HolidayPhoto[]> {
    return this.db.transaction().execute(async (trx) => {
      await configureHnswSession(trx);
      const { rows } = await sql<HolidayPhoto>`
        with dated as materialized (
          select asset.id, asset."ownerId", asset."localDateTime", asset."isFavorite",
            smart_search.embedding <=> ${embedding}::vector as distance
          from public.asset
          inner join public.smart_search on smart_search."assetId" = asset.id
          left join public.asset_exif on asset_exif."assetId" = asset.id
          left join public.stack on stack.id = asset."stackId"
          where ${this.holidayPhoto(ownerId, options, exclude)}
          order by smart_search.embedding <=> ${embedding}::vector
          limit 40
        )
        select dated.id, people.x, people.y
        from dated
        left join public.asset_exif on asset_exif."assetId" = dated.id
        left join public.asset_best_photo_score on asset_best_photo_score."assetId" = dated.id
        cross join lateral (
          ${this.holidayPeople}
        ) people
        where dated.distance <= ${maxDistance} and ${this.holidayMerit} >= ${leastMerit}
        order by dated.distance, dated.id
        limit 10
      `.execute(trx);
      return rows;
    });
  }

  /** FL-2415: which of these photos may still be shown in the holiday message. */
  async getHolidayShown(
    ownerId: string,
    options: Pick<HiddenContentQueryOptions, 'hiddenContent'>,
    exclude: HolidayExclusions,
    ids: string[],
  ): Promise<Set<string>> {
    const { rows } = await sql<{ id: string }>`
      select asset.id
      from public.asset
      left join public.asset_exif on asset_exif."assetId" = asset.id
      left join public.stack on stack.id = asset."stackId"
      where asset.id = any(${ids}::uuid[]) and ${this.holidayPhoto(ownerId, options, exclude)}
    `.execute(this.db);
    return new Set(rows.map(({ id }) => id));
  }

  /** Which of these photos the owner may choose for the holiday message, and where the faces in them are. */
  async getHolidayPicks(
    ownerId: string,
    options: Pick<HiddenContentQueryOptions, 'hiddenContent'>,
    ids: string[],
  ): Promise<HolidayPhoto[]> {
    const { rows } = await sql<HolidayPhoto>`
      with dated as (
        select asset.id, asset."ownerId", asset."localDateTime"
        from public.asset
        where asset.id = any(${ids}::uuid[]) and ${this.holidayAllowed(ownerId, options)}
      )
      select dated.id, people.x, people.y
      from dated
      cross join lateral (
        ${this.holidayPeople}
      ) people
    `.execute(this.db);
    return rows;
  }

  async createExport(entry: Insertable<MemoryExportTable>) {
    return this.db.insertInto('memory_export').values(entry).returningAll().executeTakeFirstOrThrow();
  }

  /** Reads an export row scoped strictly to `ownerId`. */
  getExport(id: string, ownerId: string) {
    return this.db
      .selectFrom('memory_export')
      .selectAll()
      .where('id', '=', asUuid(id))
      .where('ownerId', '=', ownerId)
      .executeTakeFirst();
  }

  /** Reads an export row by id for background worker execution. */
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

  /** Atomically transitions a pending export run to running, ensuring a single writer wins. */
  async claimExport(id: string) {
    const now = new Date();
    return this.db
      .updateTable('memory_export')
      .set({
        status: MemoryExportStatus.Running,
        startedAt: now,
        processedAssets: 0,
        updatedAt: now,
      })
      .where('id', '=', asUuid(id))
      .where('status', '=', MemoryExportStatus.Pending)
      .returningAll()
      .executeTakeFirst();
  }

  /** Marks an active or pending export run with a cancellation timestamp. */
  async requestExportCancel(id: string, ownerId: string) {
    const now = new Date();
    return this.db
      .updateTable('memory_export')
      .set({ cancelRequestedAt: now, updatedAt: now })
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

  /** Returns the subset of export ids that still exist in `memory_export`. */
  async getExistingExportIds(ids: string[]): Promise<Set<string>> {
    if (ids.length === 0) {
      return new Set();
    }
    const rows = await this.db.selectFrom('memory_export').select('id').where('id', 'in', ids).execute();
    return new Set(rows.map(({ id }) => id));
  }

  /**
   * Lists highlight export rows belonging to unsaved memories due for expiration cleanup.
   * Mirrors `cleanup()` by checking the generation-time stored `importanceScore` snapshot.
   */
  getHighlightsOfExpiredMemories() {
    return this.db
      .selectFrom('memory_export')
      .innerJoin('memory', 'memory.id', 'memory_export.memoryId')
      .selectAll('memory_export')
      .where('memory_export.format', '=', MemoryExportFormat.Highlight)
      .where('memory.createdAt', '<', DateTime.now().minus({ days: 30 }).toJSDate())
      .where('memory.isSaved', '=', false)
      .where((eb) =>
        eb.or([
          eb('memory.type', '!=', MemoryType.EventStory),
          eb(
            sql<number>`COALESCE(("memory"."data"->>'importanceScore')::int, 0)`,
            '<',
            HIGH_IMPORTANCE_RETENTION_THRESHOLD,
          ),
        ]),
      )
      .execute();
  }

  /** Finds expired ready exports and stale archive runs eligible for reclamation. */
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
            eb('format', '=', MemoryExportFormat.Archive),
          ]),
        ]),
      )
      .execute();
  }

  /** Loads owner curation overrides (hidden flag, custom title, item order) for `memoryIds`. */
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

  /** Returns all memory ids hidden by `ownerId`. */
  async getHiddenMemoryIds(ownerId: string): Promise<string[]> {
    const { rows } = await sql<{ memoryId: string }>`
      SELECT "memoryId"::text AS "memoryId"
      FROM public.memory_curation
      WHERE "ownerId" = ${ownerId}::uuid AND "hiddenAt" IS NOT NULL
    `.execute(this.db);
    return rows.map(({ memoryId }) => memoryId);
  }

  /** Upserts partial curation fields for a memory owned by `ownerId`. */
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
      const hasHidden = patch.hidden !== undefined;
      const hasTitle = patch.title !== undefined;
      const hasOrder = patch.assetOrder !== undefined;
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
          "hiddenAt" = CASE WHEN ${hasHidden}::boolean THEN excluded."hiddenAt" ELSE memory_curation."hiddenAt" END,
          title = CASE WHEN ${hasTitle}::boolean THEN excluded.title ELSE memory_curation.title END,
          "assetOrder" = CASE WHEN ${hasOrder}::boolean THEN excluded."assetOrder" ELSE memory_curation."assetOrder" END,
          "updatedAt" = clock_timestamp()
        WHERE memory_curation."ownerId" = excluded."ownerId"
      `.execute(tx);
    });
  }

  /** Removes orphaned curation records whose parent memory no longer exists. */
  async cleanupCurations(): Promise<void> {
    await this.db.transaction().execute(async (tx) => {
      await sql`
        DELETE FROM public.memory_curation curation
        WHERE NOT EXISTS (SELECT 1 FROM memory WHERE memory.id = curation."memoryId")
      `.execute(tx);
    });
  }

  /** Lists an account's "show less" memory rules ordered oldest first. */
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

  /** Finds an owner's visible named people and pets whose full-precision birth or passing date matches `monthDays`. */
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

  /** Lists timeline previewed assets depicting one of the owner's people or pets, optionally within a date window. */
  getSubjectAssets(
    ownerId: string,
    subject: 'person' | 'pet',
    subjectId: string,
    window?: {
      from: Date;
      to: Date;
    },
    timelineOnly = false,
  ): Promise<{ id: string; localDateTime: Date }[]> {
    return this.db
      .selectFrom('asset')
      .select(['asset.id', 'asset.localDateTime'])
      .where('asset.ownerId', '=', ownerId)
      .where(isOnTimelineWhateverLock('asset'))
      .$if(timelineOnly, (qb) => qb.where(isNotLocked('asset')))
      .where(libraryScopePredicate(LibraryScope.Personal))
      .where('asset.deletedAt', 'is', null)
      .where((eb) =>
        eb.exists((subEb) =>
          subEb
            .selectFrom('asset_file')
            .whereRef('asset_file.assetId', '=', 'asset.id')
            .where('asset_file.type', '=', AssetFileType.Preview),
        ),
      )
      .where((eb) =>
        subject === 'person'
          ? eb.exists((subEb) =>
              subEb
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
          : eb.exists((subEb) =>
              subEb
                .selectFrom('pet_observation')
                .innerJoin('pet', 'pet.id', 'pet_observation.petId')
                .whereRef('pet_observation.assetId', '=', 'asset.id')
                .whereRef('pet.ownerId', '=', 'asset.ownerId')
                .where('pet_observation.state', '=', PetObservationState.Confirmed)
                .where('pet.id', '=', subjectId),
            ),
      )
      .$if(Boolean(window), (qb) =>
        qb.where('asset.localDateTime', '>=', window!.from).where('asset.localDateTime', '<', window!.to),
      )
      .orderBy('asset.localDateTime', 'asc')
      .limit(5000)
      .execute();
  }

  /** Ranks an owner's visible named people and pets with at least `minAssets` timeline items inside `window`. */
  async getRecapSubjects(
    ownerId: string,
    window: { from: Date; to: Date },
    minAssets: number,
    limit: number,
  ): Promise<{ subject: 'person' | 'pet'; id: string; name: string; count: number }[]> {
    const { rows } = await sql<{ subject: 'person' | 'pet'; id: string; name: string; count: number }>`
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

  /** Checks whether an owner already has a non-occasion subject memory for `(type, subjectId, year, deathAnniversary)`. */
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
      .where('memory.occasion', 'is', null)
      .limit(1)
      .executeTakeFirst();
    return Boolean(row);
  }

  /** Checks whether an owner already has an occasion recap for `(occasion, subjectId, year)`. */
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
    return Boolean(row);
  }

  /** Maps valid owner-scoped person or pet ids to their current display names. */
  async getOwnSubjectNames(ownerId: string, subject: 'person' | 'pet', ids: string[]): Promise<Map<string, string>> {
    const validIds = filterUuids(ids);
    if (validIds.length === 0) {
      return new Map();
    }

    const rows =
      subject === 'person'
        ? await this.db
            .selectFrom('person')
            .select(['person.personGroupId as id', 'person.name'])
            .where('person.ownerId', '=', ownerId)
            .where('person.personGroupId', 'in', validIds)
            .execute()
        : await this.db
            .selectFrom('pet')
            .select(['pet.id', 'pet.name'])
            .where('pet.ownerId', '=', ownerId)
            .where('pet.id', 'in', validIds)
            .execute();

    return new Map(rows.map(({ id, name }) => [id, name]));
  }

  private buildGetByIdQuery(id: string, options: MemoryPrivacyOptions = {}, { system = false } = {}) {
    return this.db
      .selectFrom('memory')
      .selectAll('memory')
      .select(selectSourceSpace())
      .select((eb) =>
        jsonArrayFrom(
          eb
            .selectFrom('asset')
            .selectAll('asset')
            .select(selectAssetCity)
            .innerJoin('memory_asset', 'asset.id', 'memory_asset.assetId')
            .whereRef('memory_asset.memoriesId', '=', 'memory.id')
            .orderBy('asset.fileCreatedAt', 'asc')
            .where(system ? isOnTimelineWhateverLock('asset') : isTimelineVisible('asset', options.revealLockedOwnerId))
            .where('asset.deletedAt', 'is', null)
            .$call((qb) => applyMemoryAssetVisibilityFilters(qb, options)),
        ).as('assets'),
      )
      .where('id', '=', id)
      .where('deletedAt', 'is', null)
      .$if(!system, (qb) =>
        qb
          .where((eb) => excludeFullyPrivateMemories(eb, options))
          .where(memoryHasNoHiddenItem(sql.ref('memory.id'), options))
          .where(memoryInCurrentSpace()),
      );
  }
}
