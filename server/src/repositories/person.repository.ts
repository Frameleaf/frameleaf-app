import { Injectable } from '@nestjs/common';
import AsyncLock from 'async-lock';
import { type Insertable, type Kysely, type Updateable, sql } from 'kysely';
import { jsonObjectFrom } from 'kysely/helpers/postgres';
import { InjectKysely } from 'nestjs-kysely';
import { validate as isUuid } from 'uuid';
import type { MergeDetails } from 'src/repositories/person-reset.repository.js';
import type { FaceFolderExclusionTables } from 'src/schema/tables/face-folder-exclusion.table.js';
import type { TreePersonTables } from 'src/schema/tables/tree-person.table.js';
import type { LifeDatePrecision } from 'src/utils/date.js';
import type { HiddenContentQueryOptions } from 'src/utils/hidden-content.js';
import type { PersonRelationshipEdge, StoredRelationship } from 'src/utils/person-relationship.js';
import { AssetFace } from 'src/database.js';
import { Chunked, ChunkedArray, DummyValue, GenerateSql } from 'src/decorators.js';
import { AssetFileType, AssetType, AssetVisibility, LibraryScope, SourceType, UserMetadataKey } from 'src/enum.js';
import { isLockContention, retryLockContention } from 'src/queue/catalogue.js';
import { publicationDatabase, publicationTransaction } from 'src/queue/transaction.js';
import { uuidV7Floor } from 'src/repositories/album-summary.repository.js';
import { mayHaveHiddenSince } from 'src/repositories/internal/hidden-since.js';
import {
  FACE_CORRECTION_COLUMNS,
  MERGE_CENTRE_FACES,
  PERSON_PROFILE_COLUMNS,
  SUMMARY_CHANGE_MARGIN_MS,
  SUMMARY_MAX_AGE_MS,
  computePeopleChangeToken,
  escapeLike,
  executeCopyFacesToAsset,
  executeReassignCluster,
  executeSplitEvidenceBatch,
  faceFrameShare,
  faceIsPoorMainPhoto,
  faceIsUnconfirmed,
  faceLooksSidewaysSql,
  facesInVideosQuery,
  getSummaryStateRow,
  personCategoryIds,
  rebuildPersonSummaries,
  splitCandidateIsOpen,
  withFaceSearch,
  withPerson,
} from 'src/repositories/internal/person-helpers.js';
import { DB } from 'src/schema/index.js';
import { AssetFaceTable } from 'src/schema/tables/asset-face.table.js';
import { FaceSearchTable } from 'src/schema/tables/face-search.table.js';
import { PersonGroupTable } from 'src/schema/tables/person-group.table.js';
import { PersonTable } from 'src/schema/tables/person.table.js';
import {
  anyUuid,
  asUuid,
  dummy,
  inSharedAlbum,
  isNotLockedAsset,
  noteTimelineChange,
  nsfwAssetIdExists,
  removeUndefinedKeys,
  withDefaultVisibility,
  withEdits,
  withFilePath,
  withHiddenContentFilter,
} from 'src/utils/database.js';
import { faceFolderExcluded, inFaceFolder } from 'src/utils/face-folder-exclusion.js';
import { libraryScopePredicate } from 'src/utils/library-scope.js';
import { effectiveVisibility, isNotLocked, revealedLockScope } from 'src/utils/locked.js';
import { changedOwnSince } from 'src/utils/own-changes.js';
import { type PaginationOptions, paginationHelper } from 'src/utils/pagination.js';
import { archivedAllowedInPeople, isPeopleVisible, peopleIncludeArchived } from 'src/utils/people-visibility.js';
import { personViewerKey } from 'src/utils/person-summary.js';

// ============================================================================
// Exported Domain Types
// ============================================================================

/** A person counted in a summary was removed before the count was saved. */
const isCountedPersonGone = (error: unknown) =>
  (error as { constraint_name?: unknown }).constraint_name === 'person_summary_personGroupId_fkey';

export type PeopleSort = 'name' | 'count' | 'recent';

export interface PersonSearchOptions extends HiddenContentQueryOptions {
  withHidden: boolean;
  closestFaceAssetId?: string;
  name?: string;
  sort?: PeopleSort;
}

export interface PersonNameSearchOptions extends HiddenContentQueryOptions {
  withHidden?: boolean;
  matchNotes?: boolean;
}

export type PersonProfile = {
  deathDate: Date | string | null;
  notes: string | null;
  birthDatePrecision?: LifeDatePrecision | null;
  deathDatePrecision?: LifeDatePrecision | null;
};

export interface PersonNameResponse {
  personGroupId: string;
  name: string;
}

export interface AssetFaceId {
  assetId: string;
  personGroupId: string;
}

export interface UpdateFacesData {
  oldPersonGroupId?: string;
  faceIds?: string[];
  ownerId?: string;
  newPersonGroupId: string;
  corrected?: boolean;
  onlyUndecided?: boolean;
}

export interface PersonStatistics {
  assets: number;
  photos: number;
  videos: number;
}

export interface DeleteFacesOptions {
  sourceType: SourceType;
}

export interface GetAllPeopleOptions {
  ownerId?: string;
  thumbnailPath?: string;
  faceAssetId?: string | null;
  isHidden?: boolean;
}

export interface GetAllFacesOptions {
  personGroupId?: string | null;
  assetId?: string;
  sourceType?: SourceType;
  clusterGroupId?: string;
}

export type UnassignFacesOptions = DeleteFacesOptions & {
  clusterGroupId?: string;
};

export type PersonMergeVerdict = 'different' | 'later' | 'ignore';

export type FaceCorrectionAction =
  'reassign' | 'new-person' | 'unassign' | 'remove' | 'merge' | 'box-move' | 'partner-merge';

export interface FaceCorrectionInput {
  ownerId: string;
  actorId: string;
  action: FaceCorrectionAction;
  faceId?: string | null;
  fromPersonId?: string | null;
  toPersonId?: string | null;
  fromPersonName?: string | null;
  toPersonName?: string | null;
  /** FL-2385, merges only: what undoing the merge restores, and how many people it moved in all */
  mergeDetails?: MergeDetails;
  mergedCount?: number;
}

export interface FaceCorrection {
  id: string;
  ownerId: string;
  actorId: string;
  action: FaceCorrectionAction;
  faceId: string | null;
  assetId: string | null;
  assetChecksum: Buffer | null;
  boxX1: number | null;
  boxY1: number | null;
  boxX2: number | null;
  boxY2: number | null;
  fromPersonId: string | null;
  toPersonId: string | null;
  fromPersonName: string | null;
  toPersonName: string | null;
  createdAt: Date;
  undoneAt: Date | null;
}

export interface ReferenceFace {
  personGroupId: string;
  faceId: string;
  assetId: string;
  imageWidth: number;
  imageHeight: number;
  boundingBoxX1: number;
  boundingBoxY1: number;
  boundingBoxX2: number;
  boundingBoxY2: number;
}

export type GetFacesOptions = WithPersonOptions & {
  isVisible?: boolean;
  withHidden?: boolean;
};

export type FaceBoxPixels = {
  imageWidth: number;
  imageHeight: number;
  boundingBoxX1: number;
  boundingBoxY1: number;
  boundingBoxX2: number;
  boundingBoxY2: number;
};

export type FaceCorrectionChange = {
  personGroupId?: string | null;
  box?: FaceBoxPixels;
  hidden?: boolean;
};

export type PersonId = {
  ownerId: string;
  personGroupId: string;
};

export type PartnerPersonLink = {
  ownerId: string;
  sourcePersonGroupId: string;
  personGroupId: string;
  kind: 'created' | 'merged';
  partnerSharedById: string | null;
  sharedSpaceId?: string | null;
  sourceOwnerId?: string | null;
  correctionId: string | null;
};

export type PartnerCopyFace = {
  id: string;
  personGroupId: string | null;
  hasEmbedding: boolean;
};

export type ReassignCluster = {
  userId: string;
  newClusterId: string;
};

export type WithPersonOptions = {
  viewingUserId: string;
};

const privacyOf = (options: Partial<PersonSearchOptions> = {}): HiddenContentQueryOptions => {
  const { withHidden: _withHidden, closestFaceAssetId: _closest, name: _name, sort: _sort, ...privacy } = options;
  return privacy;
};

// ============================================================================
// Person Repository
// ============================================================================

const SUMMARY_REST_FACTOR = 10;

/**
 * Whether a person's name may be shared with the recognition group: named, not hidden, and seen in a photo that is
 * neither Locked nor in the trash. Needs the owner joined as `owner`.
 */
const sharesFamilyName = (person: string) => sql<boolean>`(
  btrim(${sql.ref(`${person}.name`)}) != '' AND NOT ${sql.ref(`${person}.isHidden`)} AND owner."deletedAt" IS NULL
  AND EXISTS (
    SELECT 1 FROM asset_face
    JOIN asset ON asset.id = asset_face."assetId"
    WHERE asset_face."personGroupId" = ${sql.ref(`${person}.personGroupId`)}
      AND asset_face."deletedAt" IS NULL AND asset_face."isVisible"
      AND asset."ownerId" = ${sql.ref(`${person}.ownerId`)} AND asset."deletedAt" IS NULL
      AND ${isNotLocked('asset')}
  )
)`;

@Injectable()
export class PersonRepository {
  private readonly summaryLock = new AsyncLock();
  private readonly summaryInFlight = new Map<string, Promise<void>>();
  /** When each summary may be counted again behind a page: a count rests ten times as long as it took. */
  private readonly summaryNotBefore = new Map<string, number>();
  private readonly summaryCheckInFlight = new Map<string, Promise<string>>();

  constructor(
    @InjectKysely()
    private db: Kysely<DB>,
  ) {
    this.db = publicationDatabase(this.db);
  }

  // --------------------------------------------------------------------------
  // Serialization & Core Face/Person Mutations
  // --------------------------------------------------------------------------

  async withMergeWrite<T>(write: () => Promise<T>, ownerId: string): Promise<T> {
    return this.db.transaction().execute(async (tx) => {
      await sql`SET LOCAL lock_timeout = '60s'`.execute(tx);
      await sql`SELECT pg_advisory_xact_lock(hashtextextended(${`partner-person-owner:v1:${ownerId.toLowerCase()}`},0))`.execute(
        tx,
      );
      await sql`SET LOCAL lock_timeout TO DEFAULT`.execute(tx);
      return publicationTransaction.run(tx, write);
    });
  }

  @GenerateSql({ params: [{ oldPersonGroupId: DummyValue.UUID, newPersonGroupId: DummyValue.UUID }] })
  async reassignFaces({
    oldPersonGroupId,
    faceIds,
    ownerId,
    newPersonGroupId,
    corrected,
    onlyUndecided,
  }: UpdateFacesData): Promise<{ faceIds: string[]; videoFaceIds: string[] }> {
    const moved = await this.db
      .updateTable('asset_face')
      .from('asset')
      .whereRef('asset_face.assetId', '=', 'asset.id')
      .set(
        corrected
          ? { personGroupId: newPersonGroupId, correctedAt: sql`clock_timestamp()` }
          : { personGroupId: newPersonGroupId },
      )
      .$if(Boolean(oldPersonGroupId), (qb) => qb.where('asset_face.personGroupId', '=', oldPersonGroupId!))
      .$if(Boolean(faceIds), (qb) => qb.where('asset_face.id', 'in', faceIds!))
      .$if(Boolean(ownerId), (qb) => qb.where('asset.ownerId', '=', ownerId!))
      .$if(Boolean(onlyUndecided), (qb) =>
        qb.where('asset_face.personGroupId', 'is', null).where('asset_face.correctedAt', 'is', null),
      )
      .returning('asset_face.id')
      .execute();

    let videoFaceIds: string[] = [];
    if (oldPersonGroupId && !faceIds && !onlyUndecided) {
      const { rows } = await sql<{ id: string }>`with noted as (${noteTimelineChange})
        update video_face set "personGroupId" = ${newPersonGroupId}::uuid, "matchedAt" = now()
        from asset
        where asset.id = video_face."assetId"
          and video_face."personGroupId" = ${oldPersonGroupId}::uuid
          ${ownerId ? sql`and asset."ownerId" = ${ownerId}::uuid` : sql``}
        returning video_face.id`.execute(this.db);
      videoFaceIds = rows.map(({ id }) => id);
    }

    return { faceIds: moved.map(({ id }) => id), videoFaceIds };
  }

  @GenerateSql({ params: [{ sourceType: SourceType.MachineLearning, clusterGroupId: DummyValue.UUID }] })
  async unassignFaces({ sourceType, clusterGroupId }: UnassignFacesOptions): Promise<void> {
    await this.db
      .updateTable('asset_face')
      .set({ personGroupId: null })
      .from('asset')
      .whereRef('asset_face.assetId', '=', 'asset.id')
      .where('asset_face.sourceType', '=', sourceType)
      .where('asset_face.correctedAt', 'is', null)
      .$if(Boolean(clusterGroupId), (qb) =>
        qb.innerJoin('user', 'user.id', 'asset.ownerId').where('user.clusterGroupId', '=', clusterGroupId!),
      )
      .execute();
  }

  @GenerateSql({ params: [[DummyValue.UUID], DummyValue.UUID] })
  @Chunked()
  async delete(personGroupIds: string[], ownerId?: string) {
    if (personGroupIds.length === 0) {
      return [];
    }
    const deleted = await this.db
      .deleteFrom('person')
      .$if(Boolean(ownerId), (qb) => qb.where('ownerId', '=', ownerId!))
      .where('person.personGroupId', 'in', personGroupIds)
      .returning(['personGroupId', 'ownerId', 'thumbnailPath'])
      .execute();

    if (deleted.length > 0) {
      await this.db
        .deleteFrom('person_profile')
        .where((eb) =>
          eb.or(
            deleted.map((person) =>
              eb.and([eb('ownerId', '=', person.ownerId), eb('personId', '=', person.personGroupId)]),
            ),
          ),
        )
        .execute();
    }
    return deleted;
  }

  @GenerateSql({ params: [[DummyValue.UUID]] })
  @Chunked()
  async deleteGroups(ids: string[]): Promise<void> {
    if (ids.length === 0) {
      return;
    }
    await this.db.deleteFrom('person_group').where('person_group.id', 'in', ids).execute();
  }

  @GenerateSql()
  async deleteEmptyGroups(): Promise<number> {
    // takes each person's counts and suggestions along, which a count or a comparison may be holding
    const result = await retryLockContention(undefined, () =>
      this.db
        .deleteFrom('person_group')
        .where(({ not, exists, selectFrom }) =>
          not(
            exists(
              selectFrom('person')
                .whereRef('person.personGroupId', '=', 'person_group.id')
                .select('person.personGroupId'),
            ),
          ),
        )
        .executeTakeFirst(),
    );
    return Number(result.numDeletedRows);
  }

  @GenerateSql()
  async deleteOrphanedClusterGroups(): Promise<number> {
    const result = await this.db
      .deleteFrom('cluster_group')
      .where(({ not, exists, selectFrom }) =>
        not(exists(selectFrom('user').whereRef('user.clusterGroupId', '=', 'cluster_group.id').select('user.id'))),
      )
      .executeTakeFirst();
    return Number(result.numDeletedRows);
  }

  async deleteFaces({ sourceType }: DeleteFacesOptions): Promise<void> {
    await this.db
      .deleteFrom('asset_face')
      .where('asset_face.sourceType', '=', sourceType)
      .where((eb) =>
        eb.not(
          eb.and([
            eb.or([eb('asset_face.correctedAt', 'is not', null), eb('asset_face.deletedAt', 'is not', null)]),
            sql<boolean>`not exists (
              select 1 from public.face_correction correction
              inner join asset on asset.id = correction."assetId"
              where correction."faceId" = asset_face.id
                and correction."undoneAt" is null
                and correction."assetChecksum" is distinct from asset.checksum
            )`,
          ]),
        ),
      )
      .execute();
  }

  // --------------------------------------------------------------------------
  // Face & Person Streams, Thumbnails & Summary Synchronization
  // --------------------------------------------------------------------------

  @GenerateSql({
    params: [{ personGroupId: null, sourceType: SourceType.MachineLearning, clusterGroupId: DummyValue.UUID }],
    stream: true,
  })
  getAllFaces(options: GetAllFacesOptions = {}) {
    return this.selectionForFaces(options).stream();
  }

  selectionForFaces(options: GetAllFacesOptions = {}) {
    return this.db
      .selectFrom('asset_face')
      .where((eb) =>
        eb.exists(
          eb
            .selectFrom('asset as scope_asset')
            .select('scope_asset.id')
            .whereRef('scope_asset.id', '=', 'asset_face.assetId')
            .where(libraryScopePredicate(LibraryScope.Personal, 'scope_asset')),
        ),
      )
      .selectAll('asset_face')
      .$if(options.personGroupId === null, (qb) => qb.where('asset_face.personGroupId', 'is', null))
      .$if(Boolean(options.personGroupId), (qb) => qb.where('asset_face.personGroupId', '=', options.personGroupId!))
      .$if(Boolean(options.sourceType), (qb) => qb.where('asset_face.sourceType', '=', options.sourceType!))
      .$if(Boolean(options.assetId), (qb) => qb.where('asset_face.assetId', '=', options.assetId!))
      .$if(Boolean(options.clusterGroupId), (qb) =>
        qb
          .innerJoin('asset', 'asset.id', 'asset_face.assetId')
          .innerJoin('user', 'user.id', 'asset.ownerId')
          .where('user.clusterGroupId', '=', options.clusterGroupId!),
      )
      .where('asset_face.deletedAt', 'is', null)
      .where('asset_face.isVisible', 'is', true);
  }

  selectionForThumbnails(force: boolean, ownerId?: string, ownAssetsOnly = false) {
    return this.db
      .selectFrom('person')
      .innerJoinLateral(
        (eb) =>
          eb
            .selectFrom('asset_face')
            .innerJoin('asset', 'asset.id', 'asset_face.assetId')
            .select(['asset_face.id', 'asset_face.assetId'])
            .where(libraryScopePredicate(LibraryScope.Personal))
            .whereRef('asset_face.personGroupId', '=', 'person.personGroupId')
            .$if(ownAssetsOnly, (qb) => qb.whereRef('asset.ownerId', '=', 'person.ownerId'))
            .$if(ownerId !== undefined, (qb) => qb.where('asset.ownerId', '=', ownerId!))
            .where('asset_face.deletedAt', 'is', null)
            .where('asset_face.isVisible', '=', true)
            .where((eb) => isNotLockedAsset(eb))
            .where(
              (eb) =>
                sql<boolean>`(${archivedAllowedInPeople(sql.ref('person.ownerId'))} or ${eb.ref('asset_face.id')} = ${eb.ref('person.faceAssetId')})`,
            )
            .orderBy(sql`(asset_face.id = person."faceAssetId") desc nulls last`)
            .orderBy(sql`${nsfwAssetIdExists(sql.ref('asset_face.assetId'))} asc`)
            .orderBy('asset_face.id')
            .limit(1)
            .as('face'),
        (join) => join.onTrue(),
      )
      .select([
        sql<string>`person."ownerId"::text || '/' || person."personGroupId"::text`.as('id'),
        'face.assetId as rootItemKey',
        sql<{
          ownerId: string;
          personGroupId: string;
          selectionFaceId: string;
        }>`jsonb_build_object('ownerId', person."ownerId", 'personGroupId', person."personGroupId", 'selectionFaceId', face.id)`.as(
          'data',
        ),
      ])
      .$if(ownerId !== undefined, (qb) => qb.where('person.ownerId', '=', ownerId!))
      .$if(!force, (qb) => qb.where('person.thumbnailPath', '=', ''));
  }

  getAll(options: GetAllPeopleOptions = {}) {
    return this.db
      .selectFrom('person')
      .selectAll('person')
      .$if(Boolean(options.ownerId), (qb) => qb.where('person.ownerId', '=', options.ownerId!))
      .$if(options.thumbnailPath !== undefined, (qb) => qb.where('person.thumbnailPath', '=', options.thumbnailPath!))
      .$if(options.faceAssetId === null, (qb) => qb.where('person.faceAssetId', 'is', null))
      .$if(Boolean(options.faceAssetId), (qb) => qb.where('person.faceAssetId', '=', options.faceAssetId!))
      .$if(options.isHidden !== undefined, (qb) => qb.where('person.isHidden', '=', options.isHidden!))
      .stream();
  }

  /** Whether another person shows the same thumbnail file (a copied person shares their source's). */
  @GenerateSql({ params: [{ ownerId: DummyValue.UUID, personGroupId: DummyValue.UUID, thumbnailPath: '/face.jpeg' }] })
  async isThumbnailShared({ ownerId, personGroupId, thumbnailPath }: PersonId & { thumbnailPath: string }) {
    const row = await this.db
      .selectFrom('person')
      .select('personGroupId')
      .where('thumbnailPath', '=', thumbnailPath)
      .where((eb) => eb.or([eb('ownerId', '!=', ownerId), eb('personGroupId', '!=', personGroupId)]))
      .limit(1)
      .executeTakeFirst();
    return !!row;
  }

  @GenerateSql()
  getFileSamples() {
    return this.db
      .selectFrom('person')
      .select(['ownerId', 'personGroupId', 'thumbnailPath'])
      .where('thumbnailPath', '!=', sql.lit(''))
      .limit(sql.lit(3))
      .execute();
  }

  @GenerateSql({ params: [DummyValue.UUID] })
  async syncSummaries(userId: string, options: HiddenContentQueryOptions = {}): Promise<string> {
    const checkKey = `${userId}:${personViewerKey(options, false)}`;
    const activeCheck = this.summaryCheckInFlight.get(checkKey);
    if (activeCheck) {
      return activeCheck;
    }
    const work = this.runSyncSummaries(userId, options).finally(() => {
      if (this.summaryCheckInFlight.get(checkKey) === work) {
        this.summaryCheckInFlight.delete(checkKey);
      }
    });
    this.summaryCheckInFlight.set(checkKey, work);
    return work;
  }

  private async runSyncSummaries(userId: string, options: HiddenContentQueryOptions = {}): Promise<string> {
    const { includeArchived } = await this.db
      .selectNoFrom(peopleIncludeArchived(userId).as('includeArchived'))
      .executeTakeFirstOrThrow();
    const viewerKey = personViewerKey(options, includeArchived);
    const state = await getSummaryStateRow(this.db, userId, viewerKey);
    const startedAt = new Date();

    if (state && startedAt.getTime() - new Date(state.computedAt).getTime() < SUMMARY_MAX_AGE_MS) {
      const checkedFrom = new Date(state.checkedFrom);
      const token = await computePeopleChangeToken(this.db, userId, checkedFrom);
      if (token !== null && token === state.changeToken) {
        if (startedAt.getTime() - checkedFrom.getTime() > 2 * SUMMARY_CHANGE_MARGIN_MS) {
          const nextFrom = new Date(startedAt.getTime() - SUMMARY_CHANGE_MARGIN_MS);
          const nextToken = await computePeopleChangeToken(this.db, userId, nextFrom);
          if (nextToken !== null) {
            await this.db
              .updateTable('person_summary_state')
              .set({ checkedFrom: nextFrom, changeToken: nextToken })
              .where('ownerId', '=', userId)
              .where('viewerKey', '=', viewerKey)
              .where('computedAt', '=', state.computedAt)
              .execute();
          }
        }
        return viewerKey;
      }
    }

    // Numbers that are only out of date are shown, and counted again behind the page: while photos are processed the
    // faces change all day, and a million photos took 6 s to count on every visit (FL-2529).
    if (
      state &&
      !changedOwnSince([userId], new Date(state.computedAt).getTime(), startedAt.getTime(), 0) &&
      !(await mayHaveHiddenSince(this.db, [userId], options, new Date(state.computedAt)))
    ) {
      this.rebuildBehind(userId, viewerKey, options);
      return viewerKey;
    }

    await this.rebuildSummaries(userId, viewerKey, options, startedAt);
    return viewerKey;
  }

  private rebuildBehind(userId: string, viewerKey: string, options: HiddenContentQueryOptions) {
    const lockKey = `${userId}:${viewerKey}`;
    const startedAt = Date.now();
    if (this.summaryInFlight.has(lockKey) || startedAt < (this.summaryNotBefore.get(lockKey) ?? 0)) {
      return;
    }
    void this.rebuildSummaries(userId, viewerKey, options, new Date(startedAt))
      // the numbers stay as they are, and the next visit tries again
      .catch(() => {})
      .finally(() => {
        const now = Date.now();
        this.summaryNotBefore.set(lockKey, now + SUMMARY_REST_FACTOR * (now - startedAt));
      });
  }

  private async rebuildSummaries(
    userId: string,
    viewerKey: string,
    options: HiddenContentQueryOptions,
    startedAt: Date,
  ): Promise<void> {
    // Coalesce concurrent rebuilds for the same viewer variant, then re-verify the stored change token
    // so a face change committed after the joined rebuild started is never missed.
    const lockKey = `${userId}:${viewerKey}`;
    const existing = this.summaryInFlight.get(lockKey);
    if (existing) {
      await existing;
      const updated = await getSummaryStateRow(this.db, userId, viewerKey);
      if (updated) {
        const currentToken = await computePeopleChangeToken(this.db, userId, new Date(updated.checkedFrom));
        if (currentToken !== null && currentToken === updated.changeToken) {
          return;
        }
      }
    }

    // a person removed during the count takes their rows away under it: a lost lock, or a row for nobody
    const rebuild = this.summaryLock.acquire(lockKey, () =>
      retryLockContention(
        undefined,
        () => rebuildPersonSummaries(this.db, userId, viewerKey, options, startedAt),
        undefined,
        (error) => isLockContention(error) || isCountedPersonGone(error),
      ),
    );
    this.summaryInFlight.set(lockKey, rebuild);
    try {
      await rebuild;
    } finally {
      if (this.summaryInFlight.get(lockKey) === rebuild) {
        this.summaryInFlight.delete(lockKey);
      }
    }
  }

  @GenerateSql({ params: [DummyValue.UUID] })
  async forgetSummaries(userId: string): Promise<void> {
    await this.db.deleteFrom('person_summary_state').where('ownerId', '=', userId).execute();
  }

  @GenerateSql({ params: [DummyValue.UUID, DummyValue.UUID] })
  async getVideoIdsForPerson(userId: string, personGroupId: string): Promise<string[]> {
    const { rows } = await sql<{ assetId: string }>`
      select distinct video_face."assetId" from video_face
      inner join asset on asset.id = video_face."assetId"
      where video_face."personGroupId" = ${personGroupId}::uuid and asset."ownerId" = ${userId}::uuid`.execute(this.db);
    return rows.map(({ assetId }) => assetId);
  }

  @GenerateSql({ params: [DummyValue.DATE] })
  async deleteSummariesComputedBefore(date: Date): Promise<void> {
    await this.db.transaction().execute(async (tx) => {
      const stale = await tx
        .deleteFrom('person_summary_state')
        .where('computedAt', '<', date)
        .returning(['ownerId', 'viewerKey'])
        .execute();
      if (stale.length > 0) {
        const ownerIds = stale.map(({ ownerId }) => ownerId);
        const viewerKeys = stale.map(({ viewerKey }) => viewerKey);
        await tx
          .deleteFrom('person_summary')
          .where(
            sql<boolean>`("ownerId", "viewerKey") in (select * from unnest(${ownerIds}::uuid[], ${viewerKeys}::text[]))`,
          )
          .execute();
      }
    });
  }

  // --------------------------------------------------------------------------
  // People Listings, Profiles, Statistics & Queries
  // --------------------------------------------------------------------------

  private listedPeople(userId: string, viewerKey: string, options?: PersonSearchOptions) {
    const name = options?.name?.trim();
    return this.db
      .selectFrom('person')
      .innerJoin('person_summary', (join) =>
        join
          .onRef('person_summary.ownerId', '=', 'person.ownerId')
          .onRef('person_summary.personGroupId', '=', 'person.personGroupId')
          .on('person_summary.viewerKey', '=', viewerKey),
      )
      .where('person.ownerId', '=', userId)
      .where((eb) =>
        eb.or([
          eb('person.name', '!=', ''),
          eb(
            'person_summary.faceCount',
            '>=',
            sql<number>`COALESCE(
              (SELECT value -> 'people' ->> 'minimumFaces'
              FROM user_metadata
              WHERE "userId" = ${userId}
                AND key = ${sql.lit(UserMetadataKey.Preferences)}),
              '3'
            )::int `,
          ),
        ]),
      )
      .$if(Boolean(name), (qb) =>
        qb.where(sql<boolean>`f_unaccent("person"."name") ilike ('%' || f_unaccent(${escapeLike(name!)}) || '%')`),
      )
      .$if(!options?.withHidden, (qb) => qb.where('person.isHidden', '=', false))
      .$if(Boolean(options?.closestFaceAssetId), (qb) =>
        qb
          .orderBy('person.isHidden', 'asc')
          .orderBy('person.isFavorite', 'desc')
          .orderBy((eb) =>
            eb(
              (eb) =>
                eb
                  .selectFrom('face_search')
                  .select('face_search.embedding')
                  .whereRef('face_search.faceId', '=', 'person.faceAssetId'),
              '<=>',
              (eb) =>
                eb
                  .selectFrom('face_search')
                  .select('face_search.embedding')
                  .where('face_search.faceId', '=', options!.closestFaceAssetId!),
            ),
          ),
      )
      .$if(!options?.closestFaceAssetId && !options?.sort, (qb) =>
        qb
          .orderBy('person.isHidden', 'asc')
          .orderBy('person.isFavorite', 'desc')
          .orderBy(sql`NULLIF(person.name, '') is null`, 'asc')
          .orderBy('person_summary.faceCount', 'desc')
          .orderBy(sql`NULLIF(person.name, '')`, (om) => om.asc().nullsLast())
          .orderBy('person.createdAt'),
      )
      .$if(!options?.closestFaceAssetId && options?.sort === 'count', (qb) =>
        qb.orderBy('person_summary.assetCount', 'desc'),
      )
      .$if(!options?.closestFaceAssetId && options?.sort === 'recent', (qb) =>
        qb.orderBy('person_summary.lastSeenAt', (om) => om.desc().nullsLast()),
      )
      .$if(!options?.closestFaceAssetId && Boolean(options?.sort), (qb) =>
        qb
          .orderBy(sql`NULLIF(btrim(person.name), '') is null`, 'asc')
          .orderBy(sql`person.name collate "und-x-icu"`, 'asc'),
      )
      .orderBy('person.personGroupId');
  }

  @GenerateSql({ params: [{ take: 1, skip: 0 }, DummyValue.UUID] })
  async getAllForUser(
    pagination: PaginationOptions,
    userId: string,
    options?: PersonSearchOptions,
    syncedKey?: string,
  ) {
    const viewerKey = syncedKey ?? (await this.syncSummaries(userId, privacyOf(options)));
    const items = await this.listedPeople(userId, viewerKey, options)
      .selectAll('person')
      .leftJoin('person_profile', (join) =>
        join
          .onRef('person_profile.ownerId', '=', 'person.ownerId')
          .onRef('person_profile.personId', '=', 'person.personGroupId'),
      )
      .select([...PERSON_PROFILE_COLUMNS])
      .select(['person_summary.assetCount', 'person_summary.lastSeenAt', personCategoryIds.as('categoryIds')])
      .offset(pagination.skip ?? 0)
      .limit(pagination.take + 1)
      .execute();
    return paginationHelper(items, pagination.take);
  }

  @GenerateSql({ params: [{ take: 1, skip: 0 }, DummyValue.UUID] })
  async getPickerPage(
    pagination: PaginationOptions,
    userId: string,
    options?: PersonSearchOptions,
    syncedKey?: string,
  ) {
    const viewerKey = syncedKey ?? (await this.syncSummaries(userId, privacyOf(options)));
    const items = await this.listedPeople(userId, viewerKey, options)
      .select(['person.personGroupId', 'person.name', 'person.updatedAt', 'person_summary.assetCount'])
      .offset(pagination.skip ?? 0)
      .limit(pagination.take + 1)
      .execute();
    return paginationHelper(items, pagination.take);
  }

  @GenerateSql()
  getAllWithoutFaces() {
    return this.db
      .selectFrom('person')
      .selectAll('person')
      .leftJoin('asset_face', 'asset_face.personGroupId', 'person.personGroupId')
      .where('asset_face.deletedAt', 'is', null)
      .where((eb) => eb.or([eb('asset_face.isVisible', 'is', null), eb('asset_face.isVisible', '=', true)]))
      .having((eb) => eb.fn.count('asset_face.assetId'), '=', 0)
      .where(
        sql<boolean>`not exists (select 1 from video_face where video_face."personGroupId" = "person"."personGroupId")`,
      )
      .groupBy(['person.ownerId', 'person.personGroupId'])
      .execute();
  }

  @GenerateSql({ params: [DummyValue.UUID, { viewingUserId: DummyValue.UUID, isVisible: true }] })
  getFaces(assetId: string, options: GetFacesOptions) {
    const { viewingUserId, isVisible, withHidden } = options;
    return this.db
      .selectFrom('asset_face')
      .selectAll('asset_face')
      .select(withPerson({ viewingUserId }))
      .where('asset_face.assetId', '=', assetId)
      .$if(!withHidden, (qb) => qb.where('asset_face.deletedAt', 'is', null))
      .$if(isVisible !== undefined, (qb) => qb.where('asset_face.isVisible', '=', isVisible!))
      .orderBy('asset_face.boundingBoxX1', 'asc')
      .execute();
  }

  @GenerateSql({ params: [DummyValue.UUID, { viewingUserId: DummyValue.UUID }] })
  getFaceById(id: string, { viewingUserId }: WithPersonOptions) {
    return this.db
      .selectFrom('asset_face')
      .selectAll('asset_face')
      .select(withPerson({ viewingUserId }))
      .where('asset_face.id', '=', id)
      .where('asset_face.deletedAt', 'is', null)
      .executeTakeFirstOrThrow();
  }

  getFaceForCorrection(id: string, { viewingUserId }: WithPersonOptions) {
    return this.db
      .selectFrom('asset_face')
      .selectAll('asset_face')
      .select(withPerson({ viewingUserId }))
      .where('asset_face.id', '=', id)
      .executeTakeFirst();
  }

  async correctFace(id: string, expectedRevision: string, { personGroupId, box, hidden }: FaceCorrectionChange) {
    const corrected = personGroupId !== undefined || box !== undefined;
    const result = await this.db
      .updateTable('asset_face')
      .set({
        ...(personGroupId !== undefined && { personGroupId }),
        ...(box && { ...box, isVisible: true, eyesOpen: null, eyeSharpness: null, eyeScoreVersion: null }),
        ...(hidden !== undefined && { deletedAt: hidden ? sql<Date>`clock_timestamp()` : null }),
        ...(corrected && { correctedAt: sql<Date>`clock_timestamp()` }),
      })
      .where('asset_face.id', '=', id)
      .where('asset_face.updateId', '=', expectedRevision)
      .executeTakeFirst();
    return Number(result.numUpdatedRows);
  }

  async deleteFaceAtRevision(id: string, expectedRevision: string, { force }: { force: boolean }) {
    if (!isUuid(expectedRevision)) {
      return 0;
    }
    const result = force
      ? await this.db
          .deleteFrom('asset_face')
          .where('asset_face.id', '=', id)
          .where('asset_face.updateId', '=', expectedRevision)
          .executeTakeFirst()
      : await this.db
          .updateTable('asset_face')
          .set({ deletedAt: sql<Date>`clock_timestamp()` })
          .where('asset_face.id', '=', id)
          .where('asset_face.updateId', '=', expectedRevision)
          .executeTakeFirst();
    return Number('numDeletedRows' in result ? result.numDeletedRows : result.numUpdatedRows);
  }

  @GenerateSql({ params: [DummyValue.UUID] })
  getFaceForFacialRecognitionJob(id: string) {
    return this.db
      .selectFrom('asset_face')
      .where((eb) =>
        eb.exists(
          eb
            .selectFrom('asset as scope_asset')
            .select('scope_asset.id')
            .whereRef('scope_asset.id', '=', 'asset_face.assetId')
            .where(libraryScopePredicate(LibraryScope.Personal, 'scope_asset')),
        ),
      )
      .select([
        'asset_face.id',
        'asset_face.assetId',
        'asset_face.personGroupId',
        'asset_face.sourceType',
        'asset_face.correctedAt',
      ])
      .select((eb) =>
        jsonObjectFrom(
          eb
            .selectFrom('asset')
            .innerJoin('user', 'user.id', 'asset.ownerId')
            .select([
              'asset.ownerId',
              effectiveVisibility('asset').as('visibility'),
              'asset.fileCreatedAt',
              'user.clusterGroupId',
            ])
            .whereRef('asset.id', '=', 'asset_face.assetId'),
        ).as('asset'),
      )
      .select(withFaceSearch)
      .where('asset_face.id', '=', id)
      .where('asset_face.deletedAt', 'is', null)
      .executeTakeFirst();
  }

  @GenerateSql({ params: [{ ownerId: DummyValue.UUID, personGroupId: DummyValue.UUID }] })
  getDataForThumbnailGenerationJob({ ownerId, personGroupId }: PersonId, selectedFaceId?: string) {
    return this.db
      .selectFrom('person')
      .innerJoin('asset_face', (join) =>
        selectedFaceId
          ? join.on('asset_face.id', '=', selectedFaceId)
          : join.onRef('asset_face.id', '=', 'person.faceAssetId'),
      )
      .innerJoin('asset', 'asset_face.assetId', 'asset.id')
      .where(libraryScopePredicate(LibraryScope.Personal))
      .leftJoin('asset_exif', 'asset_exif.assetId', 'asset.id')
      .select([
        'person.ownerId',
        'asset_face.boundingBoxX1 as x1',
        'asset_face.boundingBoxY1 as y1',
        'asset_face.boundingBoxX2 as x2',
        'asset_face.boundingBoxY2 as y2',
        'asset_face.imageWidth as oldWidth',
        'asset_face.imageHeight as oldHeight',
        'asset.type',
        'asset.originalPath',
        'asset_exif.orientation as exifOrientation',
      ])
      .select((eb) => withFilePath(eb, AssetFileType.Preview).as('previewPath'))
      .where('person.ownerId', '=', ownerId)
      .where('person.personGroupId', '=', personGroupId)
      .where('asset_face.deletedAt', 'is', null)
      .whereRef('asset_face.personGroupId', '=', 'person.personGroupId')
      .where('asset_face.isVisible', '=', true)
      .where((eb) => isNotLockedAsset(eb))
      .executeTakeFirst();
  }

  @GenerateSql({ params: [DummyValue.UUID, DummyValue.UUID] })
  async reassignFace(assetFaceId: string, newPersonGroupId: string): Promise<number> {
    const result = await this.db
      .updateTable('asset_face')
      .set({ personGroupId: newPersonGroupId, correctedAt: sql`clock_timestamp()` })
      .where('asset_face.id', '=', assetFaceId)
      .executeTakeFirst();
    return Number(result.numUpdatedRows);
  }

  @GenerateSql({ params: [DummyValue.UUID, DummyValue.UUID, {}, 50] })
  getAlbumPeople(albumId: string, viewerId: string, options: HiddenContentQueryOptions = {}, limit = 50) {
    return this.db
      .selectFrom('asset')
      .$call((qb) => withDefaultVisibility(qb))
      .$call((qb) => withHiddenContentFilter(qb, options))
      .innerJoin('album_asset', 'album_asset.assetId', 'asset.id')
      .innerJoin('asset_face', 'asset_face.assetId', 'asset.id')
      .innerJoin('person', (join) =>
        join.onRef('person.personGroupId', '=', 'asset_face.personGroupId').on('person.ownerId', '=', viewerId),
      )
      .where('album_asset.albumId', '=', albumId)
      .where('asset.deletedAt', 'is', null)
      .where('asset_face.deletedAt', 'is', null)
      .where('asset_face.isVisible', 'is', true)
      .where('person.isHidden', 'is', false)
      .where('person.name', '!=', '')
      .select(['person.personGroupId as id', 'person.name', 'person.updatedAt'])
      .select(sql<number>`count(distinct "asset"."id")::int`.as('count'))
      .groupBy(['person.personGroupId', 'person.name', 'person.updatedAt'])
      .orderBy('count', 'desc')
      .orderBy('person.name', 'asc')
      .orderBy('person.personGroupId', 'asc')
      .limit(limit)
      .execute();
  }

  /**
   * `lock` holds until the transaction ends: 'keep' for giving the person a face (they cannot be merged away
   * meanwhile), 'merge' for merging them away (waits for the faces being given to them).
   */
  @GenerateSql(
    { params: [{ ownerId: DummyValue.UUID, personGroupId: DummyValue.UUID }] },
    { name: 'keep', params: [{ ownerId: DummyValue.UUID, personGroupId: DummyValue.UUID }, 'keep'] },
    { name: 'merge', params: [{ ownerId: DummyValue.UUID, personGroupId: DummyValue.UUID }, 'merge'] },
  )
  getByGroupId({ ownerId, personGroupId }: PersonId, lock?: 'keep' | 'merge') {
    return this.db
      .selectFrom('person')
      .selectAll('person')
      .where('person.personGroupId', '=', personGroupId)
      .where('person.ownerId', '=', ownerId)
      .$if(lock === 'keep', (qb) => qb.forKeyShare())
      .$if(lock === 'merge', (qb) => qb.forUpdate())
      .executeTakeFirst();
  }

  @GenerateSql({ params: [{ ownerId: DummyValue.UUID, personGroupId: DummyValue.UUID }] })
  getProfile({ ownerId, personGroupId }: PersonId): Promise<PersonProfile | undefined> {
    return this.db
      .selectFrom('person_profile')
      .select([...PERSON_PROFILE_COLUMNS])
      .where('person_profile.ownerId', '=', ownerId)
      .where('person_profile.personId', '=', personGroupId)
      .executeTakeFirst();
  }

  async upsertProfile({ ownerId, personGroupId }: PersonId, values: Partial<PersonProfile>): Promise<PersonProfile> {
    const changes = {
      ...(values.deathDate !== undefined && { deathDate: values.deathDate }),
      ...(values.notes !== undefined && { notes: values.notes }),
      ...(values.birthDatePrecision !== undefined && { birthDatePrecision: values.birthDatePrecision }),
      ...(values.deathDatePrecision !== undefined && { deathDatePrecision: values.deathDatePrecision }),
    };
    return this.db
      .insertInto('person_profile')
      .values({ ownerId, personId: personGroupId, ...changes })
      .onConflict((oc) => oc.columns(['ownerId', 'personId']).doUpdateSet({ ...changes, updatedAt: sql<Date>`now()` }))
      .returning([...PERSON_PROFILE_COLUMNS])
      .executeTakeFirstOrThrow();
  }

  @GenerateSql({ params: [DummyValue.UUID, DummyValue.STRING, { withHidden: true }] })
  getByName(userId: string, personName: string, options: PersonNameSearchOptions) {
    return this.db
      .with('similarity_threshold', (db) =>
        db.selectNoFrom(sql`set_config('pg_trgm.word_similarity_threshold', '0.5', true)`.as('thresh')),
      )
      .selectFrom(['similarity_threshold', 'person'])
      .selectAll('person')
      .leftJoin('person_profile', (join) =>
        join
          .onRef('person_profile.ownerId', '=', 'person.ownerId')
          .onRef('person_profile.personId', '=', 'person.personGroupId'),
      )
      .select([...PERSON_PROFILE_COLUMNS])
      .where('person.ownerId', '=', userId)
      .where((eb) =>
        options.matchNotes
          ? eb.or([
              sql<boolean>`f_unaccent("person"."name") %> f_unaccent(${personName})`,
              sql<boolean>`f_unaccent("person_profile"."notes") ilike ('%' || f_unaccent(${escapeLike(personName)}) || '%')`,
            ])
          : sql<boolean>`f_unaccent("person"."name") %> f_unaccent(${personName})`,
      )
      .orderBy(sql`f_unaccent("person"."name") <->>> f_unaccent(${personName})`)
      .limit(100)
      .$if(!options.withHidden, (qb) => qb.where('person.isHidden', '=', false))
      .where((eb) =>
        eb.or([
          eb.exists((eb) =>
            eb
              .selectFrom('asset_face')
              .innerJoin('asset', (join) =>
                join
                  .onRef('asset.id', '=', 'asset_face.assetId')
                  .on(isPeopleVisible(userId, 'asset', options.revealLockedOwnerId))
                  .on('asset.deletedAt', 'is', null),
              )
              .where(libraryScopePredicate(LibraryScope.Personal))
              .whereRef('asset_face.personGroupId', '=', 'person.personGroupId')
              .where('asset_face.deletedAt', 'is', null)
              .where('asset_face.isVisible', 'is', true)
              .$call((qb) => withHiddenContentFilter(qb, options)),
          ),
          eb.exists(
            facesInVideosQuery(this.db, userId, options)
              .where(sql<boolean>`video_face."personGroupId" = "person"."personGroupId"`)
              .select('video_face.id'),
          ),
        ]),
      )
      .execute();
  }

  @GenerateSql({ params: [DummyValue.UUID, { withHidden: true }] })
  getDistinctNames(userId: string, { withHidden }: PersonNameSearchOptions): Promise<PersonNameResponse[]> {
    return this.db
      .selectFrom('person')
      .select(['person.personGroupId', 'person.name'])
      .distinctOn((eb) => eb.fn('lower', ['person.name']))
      .where((eb) => eb.and([eb('person.ownerId', '=', userId), eb('person.name', '!=', '')]))
      .$if(!withHidden, (qb) => qb.where('person.isHidden', '=', false))
      .execute();
  }

  @GenerateSql({ params: [DummyValue.UUID, DummyValue.UUID] })
  async getStatistics(
    personGroupId: string,
    userId: string,
    options: HiddenContentQueryOptions = {},
  ): Promise<PersonStatistics> {
    const distinctAssets = this.db
      .selectFrom('asset_face')
      .innerJoin('asset', (join) =>
        join
          .onRef('asset.id', '=', 'asset_face.assetId')
          .on(isPeopleVisible(userId, 'asset', options.revealLockedOwnerId))
          .on('asset.deletedAt', 'is', null)
          .on((eb) => eb.or([eb('asset.ownerId', '=', asUuid(userId)), inSharedAlbum(eb, userId)])),
      )
      .$call((qb) => withHiddenContentFilter(qb, options))
      .where('asset_face.deletedAt', 'is', null)
      .where('asset_face.isVisible', 'is', true)
      .where('asset_face.personGroupId', '=', personGroupId)
      .select(['asset.id', 'asset.type'])
      .distinct()
      .as('person_assets');

    const result = await this.db
      .selectFrom(distinctAssets)
      .select((eb) => [
        eb.fn.countAll<number>().as('count'),
        eb.fn.countAll<number>().filterWhere('person_assets.type', '=', sql.lit(AssetType.Image)).as('photos'),
        eb.fn.countAll<number>().filterWhere('person_assets.type', '=', sql.lit(AssetType.Video)).as('videos'),
      ])
      .executeTakeFirst();
    return {
      assets: result ? Number(result.count) : 0,
      photos: result ? Number(result.photos) : 0,
      videos: result ? Number(result.videos) : 0,
    };
  }

  @GenerateSql({ params: [DummyValue.UUID] })
  getNumberOfPeople(userId: string, options: HiddenContentQueryOptions = {}) {
    const zero = sql.lit(0);
    return this.db
      .selectFrom('person')
      .where((eb) =>
        eb.exists((eb) =>
          eb
            .selectFrom('asset_face')
            .whereRef('asset_face.personGroupId', '=', 'person.personGroupId')
            .where('asset_face.deletedAt', 'is', null)
            .where('asset_face.isVisible', '=', true)
            .where((eb) =>
              eb.exists((eb) =>
                eb
                  .selectFrom('asset')
                  .whereRef('asset.id', '=', 'asset_face.assetId')
                  .whereRef('asset.ownerId', '=', 'person.ownerId')
                  .where(isPeopleVisible(userId, 'asset', options.revealLockedOwnerId))
                  .where('asset.deletedAt', 'is', null)
                  .$call((qb) => withHiddenContentFilter(qb, options)),
              ),
            ),
        ),
      )
      .where('person.ownerId', '=', userId)
      .select((eb) => eb.fn.coalesce(eb.fn.countAll<number>(), zero).as('total'))
      .select((eb) => eb.fn.coalesce(eb.fn.countAll<number>().filterWhere('isHidden', '=', true), zero).as('hidden'))
      .executeTakeFirstOrThrow();
  }

  @GenerateSql({ params: [DummyValue.UUID] })
  async getListedTotals(userId: string, options: HiddenContentQueryOptions = {}, syncedKey?: string) {
    const zero = sql.lit(0);
    const viewerKey = syncedKey ?? (await this.syncSummaries(userId, privacyOf(options)));
    return this.db
      .selectFrom('person')
      .innerJoin('person_summary', (join) =>
        join
          .onRef('person_summary.ownerId', '=', 'person.ownerId')
          .onRef('person_summary.personGroupId', '=', 'person.personGroupId')
          .on('person_summary.viewerKey', '=', viewerKey),
      )
      .where('person.ownerId', '=', userId)
      .select((eb) => eb.fn.coalesce(eb.fn.countAll<number>(), zero).as('total'))
      .select((eb) => eb.fn.coalesce(eb.fn.countAll<number>().filterWhere('isHidden', '=', true), zero).as('hidden'))
      .executeTakeFirstOrThrow();
  }

  // --------------------------------------------------------------------------
  // Person, Group, Cluster & Face CRUD + Quality Scoring
  // --------------------------------------------------------------------------

  create(person: Insertable<PersonTable>) {
    return this.db.insertInto('person').values(person).returningAll().executeTakeFirstOrThrow();
  }

  async createAll(people: Insertable<PersonTable>[]) {
    if (people.length === 0) {
      return [];
    }
    return this.db.insertInto('person').values(people).returningAll().execute();
  }

  async lockPersonCreation(clusterGroupId: string) {
    await sql`SELECT pg_advisory_xact_lock(hashtextextended(${'face-recognition-create:' + clusterGroupId}, 0))`.execute(
      this.db,
    );
  }

  @GenerateSql({ params: [DummyValue.UUID] })
  async getFaceGroup(faceId: string): Promise<string | undefined> {
    const face = await this.db
      .selectFrom('asset_face')
      .select('personGroupId')
      .where('id', '=', faceId)
      .executeTakeFirst();
    return face?.personGroupId ?? undefined;
  }

  @GenerateSql({ params: [DummyValue.UUID] })
  createGroup(ownerId: string) {
    return this.db
      .insertInto('person_group')
      .columns(['clusterGroupId'])
      .expression((eb) => eb.selectFrom('user').select('user.clusterGroupId').where('user.id', '=', ownerId))
      .returningAll()
      .executeTakeFirstOrThrow();
  }

  @GenerateSql({ params: [{ userId: DummyValue.UUID, newClusterId: DummyValue.UUID }] })
  async reassignCluster(params: ReassignCluster): Promise<void> {
    await executeReassignCluster(this.db, params);
  }

  @GenerateSql({ params: [DummyValue.UUID, 2] })
  async createGroups(personGroups: Insertable<PersonGroupTable>[]) {
    if (personGroups.length === 0) {
      return [];
    }
    return this.db.insertInto('person_group').values(personGroups).returningAll().execute();
  }

  async moveDetectedFace(id: string, box: FaceBoxPixels & { isVisible: boolean }): Promise<PersonId[]> {
    await this.db
      .updateTable('asset_face')
      .set({ ...box, eyesOpen: null, eyeSharpness: null, eyeScoreVersion: null })
      .where('asset_face.id', '=', id)
      .execute();
    return this.db
      .selectFrom('person')
      .select(['person.ownerId', 'person.personGroupId'])
      .where('person.faceAssetId', '=', id)
      .execute();
  }

  @GenerateSql({ params: [DummyValue.UUID, 1] })
  async hasUnscoredFaces(assetId: string, version: number): Promise<boolean> {
    const row = await this.db
      .selectFrom('asset_face')
      .select('id')
      .where('assetId', '=', assetId)
      .where('deletedAt', 'is', null)
      .where((eb) => eb.or([eb('eyeScoreVersion', 'is', null), eb('eyeScoreVersion', '<', version)]))
      .limit(1)
      .executeTakeFirst();
    return Boolean(row);
  }

  @GenerateSql({ params: [[{ id: DummyValue.UUID, eyesOpen: 0.9, eyeSharpness: 0.8 }], 1] })
  async updateEyeScores(
    scores: Array<{ id: string; eyesOpen: number | null; eyeSharpness: number | null }>,
    version: number,
  ): Promise<void> {
    await this.db.transaction().execute(async (tx) => {
      for (const { id, eyesOpen, eyeSharpness } of scores) {
        await tx
          .updateTable('asset_face')
          .set({ eyesOpen, eyeSharpness, eyeScoreVersion: version })
          .where('asset_face.id', '=', id)
          .execute();
      }
    });
  }

  @GenerateSql({ params: [[], [], [{ faceId: DummyValue.UUID, embedding: DummyValue.VECTOR }]] })
  async refreshFaces(
    facesToAdd: (Insertable<AssetFaceTable> & { assetId: string })[],
    faceIdsToRemove: string[],
    embeddingsToAdd?: Insertable<FaceSearchTable>[],
  ): Promise<void> {
    let query = this.db;
    if (facesToAdd.length > 0) {
      (query as any) = query.with('added', (db) => db.insertInto('asset_face').values(facesToAdd));
    }
    if (faceIdsToRemove.length > 0) {
      (query as any) = query.with('removed', (db) =>
        db.deleteFrom('asset_face').where('asset_face.id', '=', (eb) => eb.fn.any(eb.val(faceIdsToRemove))),
      );
    }
    if (embeddingsToAdd?.length) {
      (query as any) = query.with('added_embeddings', (db) =>
        db
          .insertInto('face_search')
          .values(embeddingsToAdd)
          .onConflict((oc) => oc.column('faceId').doUpdateSet((eb) => ({ embedding: eb.ref('excluded.embedding') }))),
      );
    }
    await query.selectFrom(dummy).execute();
  }

  async update(person: Updateable<PersonTable> & PersonId) {
    return this.db
      .updateTable('person')
      .set(person)
      .where('person.ownerId', '=', person.ownerId)
      .where('person.personGroupId', '=', person.personGroupId)
      .returningAll()
      .executeTakeFirstOrThrow();
  }

  /**
   * Gives unnamed people the name the rest of their recognition group uses for the same person. Nothing is filled in
   * while members call that person by different names.
   */
  async fillFamilyNames({ ownerId, personGroupId }: Partial<PersonId> = {}): Promise<PersonId[]> {
    const { rows } = await sql<PersonId>`
      UPDATE person SET name = agreed.name
      FROM (
        SELECT named."personGroupId", owner."clusterGroupId", min(named.name) AS name
        FROM person named
        JOIN "user" owner ON owner.id = named."ownerId"
        WHERE ${personGroupId ? sql`named."personGroupId" = ${personGroupId}::uuid AND` : sql``} ${sharesFamilyName('named')}
        GROUP BY named."personGroupId", owner."clusterGroupId"
        HAVING count(DISTINCT named.name) = 1
      ) agreed, "user" member
      WHERE person."personGroupId" = agreed."personGroupId" AND btrim(person.name) = ''
        AND member.id = person."ownerId" AND member."clusterGroupId" = agreed."clusterGroupId"
        AND member."deletedAt" IS NULL
        ${ownerId ? sql`AND person."ownerId" = ${ownerId}::uuid` : sql``}
      RETURNING person."ownerId", person."personGroupId"
    `.execute(this.db);
    return rows;
  }

  /** Carries a rename to the recognition group members whose card still has the old name. */
  async renameFamilyNames({ ownerId, personGroupId }: PersonId, previousName: string): Promise<PersonId[]> {
    const { rows } = await sql<PersonId>`
      UPDATE person SET name = named.name
      FROM person named, "user" owner, "user" member
      WHERE named."ownerId" = ${ownerId}::uuid AND named."personGroupId" = ${personGroupId}::uuid
        AND owner.id = named."ownerId" AND ${sharesFamilyName('named')}
        AND person."personGroupId" = named."personGroupId" AND person."ownerId" != named."ownerId"
        AND person.name = ${previousName} AND person.name != named.name
        AND member.id = person."ownerId" AND member."clusterGroupId" = owner."clusterGroupId"
        AND member."deletedAt" IS NULL
      RETURNING person."ownerId", person."personGroupId"
    `.execute(this.db);
    return rows;
  }

  async replaceAutomaticFeaturedFace({ ownerId, personGroupId }: PersonId, expectedFaceId: string, faceId: string) {
    const result = await this.db
      .updateTable('person')
      .set({ faceAssetId: faceId })
      .where('person.ownerId', '=', ownerId)
      .where('person.personGroupId', '=', personGroupId)
      .where('person.faceAssetId', '=', expectedFaceId)
      .where('person.isFeaturedFaceManual', '=', false)
      .executeTakeFirst();
    return Number(result.numUpdatedRows) > 0;
  }

  async updateAll(people: Insertable<PersonTable>[]): Promise<void> {
    if (people.length === 0) {
      return;
    }
    await this.db
      .insertInto('person')
      .values(people)
      .onConflict((oc) =>
        oc.columns(['ownerId', 'personGroupId']).doUpdateSet((eb) =>
          removeUndefinedKeys(
            {
              name: eb.ref('excluded.name'),
              birthDate: eb.ref('excluded.birthDate'),
              thumbnailPath: eb.ref('excluded.thumbnailPath'),
              faceAssetId: eb.ref('excluded.faceAssetId'),
              isHidden: eb.ref('excluded.isHidden'),
              isFavorite: eb.ref('excluded.isFavorite'),
              color: eb.ref('excluded.color'),
            },
            people[0],
          ),
        ),
      )
      .execute();
  }

  @GenerateSql({
    params: [[{ assetId: DummyValue.UUID, personGroupId: DummyValue.UUID }], { viewingUserId: DummyValue.UUID }],
  })
  @ChunkedArray()
  getFacesByIds(ids: AssetFaceId[], { viewingUserId }: WithPersonOptions) {
    if (ids.length === 0) {
      return Promise.resolve([]);
    }
    return this.db
      .selectFrom('asset_face')
      .selectAll('asset_face')
      .select(withPerson({ viewingUserId }))
      .where((eb) =>
        eb(
          eb.refTuple('asset_face.assetId', 'asset_face.personGroupId'),
          'in',
          ids.map(({ assetId, personGroupId }) => eb.tuple(eb.val(assetId), eb.val(personGroupId))),
        ),
      )
      .where('asset_face.deletedAt', 'is', null)
      .execute();
  }

  @GenerateSql({ params: [DummyValue.UUID, DummyValue.UUID] })
  getBestFace(personGroupId: string, ownerId: string) {
    const centre = sql`(
      select avg(sample.embedding) from (
        select face_search.embedding
        from face_search
        inner join asset_face as member on member.id = face_search."faceId"
        where member."personGroupId" = ${personGroupId}
          and member."deletedAt" is null
          and member."isVisible" is true
        order by member.id
        limit 500
      ) as sample
    )`;
    return this.db
      .with('candidate', (qb) =>
        qb
          .selectFrom('asset_face')
          .selectAll('asset_face')
          .innerJoin('asset', (join) =>
            join.onRef('asset.id', '=', 'asset_face.assetId').on((eb) => isNotLockedAsset(eb)),
          )
          .select([
            nsfwAssetIdExists(sql.ref('asset_face.assetId')).as('nsfw'),
            faceIsPoorMainPhoto.as('poor'),
            faceLooksSidewaysSql.as('sideways'),
            sql<boolean>`asset.type = ${sql.lit(AssetType.Image)}`.as('still'),
            faceFrameShare.as('share'),
          ])
          .where(archivedAllowedInPeople(ownerId))
          .where(libraryScopePredicate(LibraryScope.Personal))
          .where('asset_face.personGroupId', '=', personGroupId)
          .where('asset_face.deletedAt', 'is', null)
          .where('asset_face.isVisible', 'is', true)
          .orderBy(sql`${nsfwAssetIdExists(sql.ref('asset_face.assetId'))} asc`)
          .orderBy(sql`${faceIsPoorMainPhoto} asc`)
          .orderBy(sql`${faceLooksSidewaysSql} asc`)
          .orderBy(sql`asset.type = ${sql.lit(AssetType.Image)} desc`)
          .orderBy(sql`${faceFrameShare} desc`)
          .limit(200),
      )
      .selectFrom('candidate')
      .leftJoin('face_search', 'face_search.faceId', 'candidate.id')
      .select(['candidate.id', 'candidate.poor'])
      .orderBy('candidate.nsfw', 'asc')
      .orderBy('candidate.poor', 'asc')
      .orderBy('candidate.sideways', 'asc')
      .orderBy('candidate.still', 'desc')
      .orderBy(sql`face_search.embedding <=> ${centre} asc nulls last`)
      .orderBy('candidate.share', 'desc')
      .orderBy('candidate.id')
      .limit(1)
      .executeTakeFirst();
  }

  @GenerateSql()
  getPeopleWithPoorMainPhoto() {
    return this.db
      .selectFrom('person')
      .innerJoin('asset_face', 'asset_face.id', 'person.faceAssetId')
      .select([
        'person.ownerId',
        'person.personGroupId',
        'asset_face.id as faceId',
        'person.isFeaturedFaceManual as manual',
        faceLooksSidewaysSql.as('sideways'),
      ])
      .where('asset_face.deletedAt', 'is', null)
      .where(faceIsPoorMainPhoto)
      .execute();
  }

  @GenerateSql({ params: [[DummyValue.UUID]] })
  @ChunkedArray()
  getMissingThumbnailsForAssets(assetIds: string[]): Promise<PersonId[]> {
    if (assetIds.length === 0) {
      return Promise.resolve([]);
    }
    return this.db
      .selectFrom('person')
      .select(['person.ownerId', 'person.personGroupId'])
      .where('person.thumbnailPath', '=', sql.lit(''))
      .where('person.faceAssetId', 'is not', null)
      .where((eb) =>
        eb.exists(
          eb
            .selectFrom('asset_face')
            .whereRef('asset_face.personGroupId', '=', 'person.personGroupId')
            .where((eb) =>
              eb.or([
                eb('asset_face.assetId', '=', anyUuid(assetIds)),
                eb(
                  'asset_face.assetId',
                  'in',
                  eb
                    .selectFrom('asset as stacked')
                    .innerJoin('asset as moved', 'moved.stackId', 'stacked.stackId')
                    .select('stacked.id')
                    .where('moved.id', '=', anyUuid(assetIds)),
                ),
              ]),
            ),
        ),
      )
      .execute();
  }

  @GenerateSql()
  async getLatestFaceDate(): Promise<string | undefined> {
    const result = (await this.db
      .selectFrom('asset_job_status')
      .select((eb) => sql`${eb.fn.max('asset_job_status.facesRecognizedAt')}::text`.as('latestDate'))
      .executeTakeFirst()) as { latestDate: string } | undefined;
    return result?.latestDate;
  }

  async createAssetFace(face: Insertable<AssetFaceTable>): Promise<void> {
    await this.db.insertInto('asset_face').values(face).execute();
  }

  async deleteFacesOfAsset(assetId: string): Promise<void> {
    await this.db.deleteFrom('asset_face').where('asset_face.assetId', '=', assetId).execute();
  }

  @GenerateSql({ params: [DummyValue.UUID] })
  async deleteAssetFace(id: string): Promise<void> {
    await this.db.deleteFrom('asset_face').where('asset_face.id', '=', id).execute();
  }

  @GenerateSql({ params: [DummyValue.UUID] })
  async softDeleteAssetFaces(id: string): Promise<void> {
    await this.db.updateTable('asset_face').set({ deletedAt: new Date() }).where('asset_face.id', '=', id).execute();
  }

  async vacuum({ reindexVectors }: { reindexVectors: boolean }): Promise<void> {
    await sql`VACUUM ANALYZE asset_face, face_search, person`.execute(this.db);
    await sql`REINDEX TABLE CONCURRENTLY asset_face`.execute(this.db);
    await sql`REINDEX TABLE CONCURRENTLY person`.execute(this.db);
    if (reindexVectors) {
      await sql`REINDEX TABLE CONCURRENTLY face_search`.execute(this.db);
    }
  }

  @GenerateSql({ params: [[{ id: DummyValue.UUID }], [{ id: DummyValue.UUID_1 }]] })
  async updateVisibility(visible: Pick<AssetFace, 'id'>[], hidden: Pick<AssetFace, 'id'>[]): Promise<void> {
    if (visible.length === 0 && hidden.length === 0) {
      return;
    }
    const hiddenIds = hidden.map(({ id }) => id);
    const ids = [...visible.map(({ id }) => id), ...hiddenIds];
    await this.db
      .updateTable('asset_face')
      .set((eb) => ({ isVisible: eb.not(eb('asset_face.id', '=', anyUuid(hiddenIds))).$castTo<boolean>() }))
      .where('asset_face.id', '=', anyUuid(ids))
      .execute();
  }

  @GenerateSql({ params: [{ personGroupId: DummyValue.UUID, assetId: DummyValue.UUID }] })
  getForFeatureFaceUpdate({ personGroupId, assetId }: { personGroupId: string; assetId: string }) {
    return this.db
      .selectFrom('asset_face')
      .select('asset_face.id')
      .innerJoin('asset', (join) => join.onRef('asset.id', '=', 'asset_face.assetId').on('asset.isOffline', '=', false))
      .select(['asset.ownerId', effectiveVisibility('asset').as('visibility')])
      .where('asset_face.assetId', '=', assetId)
      .where('asset_face.personGroupId', '=', personGroupId)
      .where('asset_face.deletedAt', 'is', null)
      .executeTakeFirst();
  }

  @GenerateSql({ params: [DummyValue.UUID, DummyValue.UUID] })
  getFeaturedAsset(faceId: string, ownerId: string) {
    return this.db
      .selectFrom('asset_face')
      .innerJoin('asset', 'asset.id', 'asset_face.assetId')
      .where(libraryScopePredicate(LibraryScope.Personal))
      .select(['asset.id', effectiveVisibility('asset').as('visibility'), 'asset.deletedAt'])
      .where('asset_face.id', '=', faceId)
      .where('asset_face.deletedAt', 'is', null)
      .where('asset_face.isVisible', '=', true)
      .where('asset.ownerId', '=', ownerId)
      .executeTakeFirst();
  }

  @GenerateSql({ params: [[DummyValue.UUID]] })
  getForMergePerson(personGroupIds: string[]) {
    return this.db
      .selectFrom('person')
      .selectAll('person')
      .where('person.personGroupId', 'in', personGroupIds)
      .orderBy('person.ownerId')
      .execute();
  }

  // --------------------------------------------------------------------------
  // Merge Suggestions, Split Candidates & Verdicts
  // --------------------------------------------------------------------------

  @GenerateSql({ params: [DummyValue.UUID, { maxDistance: 0.5, limit: 20 }] })
  getMergeSuggestions(ownerId: string, { maxDistance, limit = 20 }: { maxDistance: number; limit?: number }) {
    const unanswered = sql<boolean>`not exists (
      select 1 from public.person_merge_verdict verdict
      where verdict."ownerId" = ${ownerId}::uuid
        and verdict."personId" = "candidates"."personId"
        and verdict."suggestionId" = "candidates"."suggestionId"
        and (verdict.verdict = 'different' or verdict."createdAt" > now() - interval '30 days')
    ) and not exists (
      select 1 from public.person_merge_verdict verdict
      where verdict."ownerId" = ${ownerId}::uuid
        and verdict.verdict = 'ignore'
        and verdict."personId" in ("candidates"."personId", "candidates"."suggestionId")
    )`;
    const named = (alias: 'first' | 'second') => sql<string>`lower(f_unaccent(trim(${sql.ref(`${alias}.name`)})))`;
    const changedAt = sql<Date>`greatest(p1."updatedAt", p2."updatedAt")`;

    const pairs = this.db
      .selectFrom((eb) =>
        eb
          .selectFrom('person_merge_candidate')
          .select(['personId', 'suggestionId', 'distance'])
          .where('ownerId', '=', ownerId)
          .where('distance', '<', maxDistance)
          .unionAll(
            eb
              .selectFrom('person as first')
              .innerJoin('person as second', (join) =>
                join
                  .onRef('second.ownerId', '=', 'first.ownerId')
                  .onRef('second.personGroupId', '>', 'first.personGroupId')
                  .on(named('second'), '=', named('first')),
              )
              .select([
                'first.personGroupId as personId',
                'second.personGroupId as suggestionId',
                sql<number>`0`.as('distance'),
              ])
              .where('first.ownerId', '=', ownerId)
              .where(named('first'), '!=', ''),
          )
          .as('candidates'),
      )
      .innerJoin('person as p1', (join) =>
        join.on('p1.ownerId', '=', ownerId).onRef('p1.personGroupId', '=', 'candidates.personId'),
      )
      .innerJoin('person as p2', (join) =>
        join.on('p2.ownerId', '=', ownerId).onRef('p2.personGroupId', '=', 'candidates.suggestionId'),
      )
      .select(['candidates.personId', 'candidates.suggestionId'])
      .select((eb) => eb.fn.min('candidates.distance').as('distance'))
      .where('p1.isHidden', '=', false)
      .where('p2.isHidden', '=', false)
      .where(unanswered)
      .select(changedAt.as('changedAt'))
      .select(
        sql<number>`row_number() over (
          partition by min("candidates"."distance") = 0
          order by ${changedAt} desc, "candidates"."personId", "candidates"."suggestionId"
        )`.as('place'),
      )
      .groupBy(['candidates.personId', 'candidates.suggestionId', 'p1.updatedAt', 'p2.updatedAt']);

    return this.db
      .selectFrom(pairs.as('pairs'))
      .select(['personId', 'suggestionId', 'distance'])
      .where((eb) => eb.or([eb('distance', '>', 0), eb('place', '<=', Math.ceil(limit / 2))]))
      .orderBy('distance', 'asc')
      .orderBy('changedAt', 'desc')
      .orderBy('personId')
      .orderBy('suggestionId')
      .limit(limit)
      .execute();
  }

  @GenerateSql({ params: [DummyValue.UUID, 0.5] })
  refreshMergeCandidates(ownerId: string, maxDistance: number): Promise<number> {
    return this.db.transaction().execute(async (tx) => {
      await tx.deleteFrom('person_merge_candidate').where('ownerId', '=', ownerId).execute();
      const { numAffectedRows } = await sql`
        with centre as materialized (
          select person."personGroupId" as id, l2_normalize(sample.embedding) as embedding
          from person
          cross join lateral (
            select avg(member.embedding) as embedding
            from (
              select face_search.embedding
              from asset_face
              inner join face_search on face_search."faceId" = asset_face.id
              where asset_face."personGroupId" = person."personGroupId"
                and asset_face."deletedAt" is null
                and asset_face."isVisible" is true
              order by asset_face."assetId", asset_face.id
              limit ${sql.lit(MERGE_CENTRE_FACES)}
            ) as member
          ) as sample
          where person."ownerId" = ${ownerId}
            and sample.embedding is not null
            and vector_norm(sample.embedding) > 0
        )
        insert into person_merge_candidate ("ownerId", "personId", "suggestionId", distance)
        select ${ownerId}, a.id, b.id, pair.distance
        from centre as a
        inner join centre as b on b.id > a.id
        cross join lateral (
          select greatest(0::double precision, 1 + (a.embedding <#> b.embedding)) as distance
        ) as pair
        where pair.distance < ${maxDistance}
        on conflict do nothing
      `.execute(tx);
      return Number(numAffectedRows ?? 0);
    });
  }

  @GenerateSql()
  async getPersonOwnerIds(): Promise<string[]> {
    const rows = await this.db.selectFrom('person').select('person.ownerId').distinct().execute();
    return rows.map(({ ownerId }) => ownerId);
  }

  async getPersonOwnerIdsWithFaceChangesSince(since: Date): Promise<string[]> {
    const rows = await this.db
      .selectFrom('asset_face')
      .innerJoin('person', 'person.personGroupId', 'asset_face.personGroupId')
      .select('person.ownerId')
      .where('asset_face.updateId', '>=', uuidV7Floor(since))
      .where('asset_face.updatedAt', '>', since)
      .distinct()
      .execute();
    return rows.map(({ ownerId }) => ownerId);
  }

  @GenerateSql({ params: [DummyValue.DATE] })
  async hasFaceChangesSince(since: Date): Promise<boolean> {
    const row = await this.db
      .selectFrom('asset_face')
      .select('asset_face.id')
      .where('asset_face.updateId', '>=', uuidV7Floor(since))
      .where('asset_face.updatedAt', '>', since)
      .limit(1)
      .executeTakeFirst();
    return Boolean(row);
  }

  @GenerateSql({ params: [6] })
  getPeopleForSplitCheck(minFaces: number, since?: Date) {
    const enoughFaces = sql<boolean>`(
      select count(*)
      from (
        select 1
        from asset_face
        inner join face_search on face_search."faceId" = asset_face.id
        where asset_face."personGroupId" = person."personGroupId"
          and asset_face."deletedAt" is null
          and asset_face."isVisible" is true
        limit ${minFaces}
      ) as sampled
    ) >= ${minFaces}`;
    const changed = since
      ? sql<boolean>`exists (
          select 1 from asset_face
          where asset_face."personGroupId" = person."personGroupId"
            and asset_face."updateId" >= ${uuidV7Floor(since)}::uuid
            and asset_face."updatedAt" > ${since}
        )`
      : sql<boolean>`true`;
    const hasCandidate = sql<boolean>`exists (
      select 1 from person_split_candidate
      where person_split_candidate."ownerId" = person."ownerId"
        and person_split_candidate."personId" = person."personGroupId"
    )`;
    return this.db
      .selectFrom('person')
      .select(['person.ownerId', 'person.personGroupId'])
      .where(sql<boolean>`(${hasCandidate} or (${changed} and ${enoughFaces}))`)
      .execute();
  }

  @GenerateSql({ params: [DummyValue.UUID, 200] })
  getFaceEmbeddings(personGroupId: string, limit: number) {
    return this.db
      .selectFrom('asset_face')
      .innerJoin('face_search', 'face_search.faceId', 'asset_face.id')
      .select(['asset_face.id', 'face_search.embedding'])
      .where('asset_face.personGroupId', '=', personGroupId)
      .where('asset_face.deletedAt', 'is', null)
      .where('asset_face.isVisible', 'is', true)
      .orderBy('asset_face.id')
      .limit(limit)
      .execute();
  }

  @GenerateSql({ params: [DummyValue.UUID, DummyValue.VECTOR, DummyValue.VECTOR] })
  async getFacesNearerTo(personGroupId: string, nearer: string, than: string, limit = 5000): Promise<string[]> {
    const rows = await this.db
      .selectFrom('asset_face')
      .innerJoin('face_search', 'face_search.faceId', 'asset_face.id')
      .select('asset_face.id')
      .where('asset_face.personGroupId', '=', personGroupId)
      .where('asset_face.deletedAt', 'is', null)
      .where('asset_face.isVisible', 'is', true)
      .where(sql<boolean>`(face_search.embedding <=> ${nearer}::vector) < (face_search.embedding <=> ${than}::vector)`)
      .limit(limit)
      .execute();
    return rows.map(({ id }) => id);
  }

  async upsertSplitCandidate(candidate: { ownerId: string; personId: string; faceIds: string[]; distance: number }) {
    const faceIds = sql<string[]>`${`{${candidate.faceIds}}`}::uuid[]`;
    await this.db
      .insertInto('person_split_candidate')
      .values({ ...candidate, faceIds })
      .onConflict((oc) => oc.columns(['ownerId', 'personId']).doUpdateSet({ faceIds, distance: candidate.distance }))
      .execute();
  }

  async deleteSplitCandidate(ownerId: string, personId: string, { keepAnswered = false } = {}): Promise<void> {
    await this.db
      .deleteFrom('person_split_candidate')
      .where('ownerId', '=', ownerId)
      .where('personId', '=', personId)
      .$if(keepAnswered, (qb) => qb.where(splitCandidateIsOpen))
      .execute();
  }

  getSplitCandidate(ownerId: string, personId: string) {
    return this.db
      .selectFrom('person_split_candidate')
      .selectAll()
      .select(splitCandidateIsOpen.as('open'))
      .where('ownerId', '=', ownerId)
      .where('personId', '=', personId)
      .executeTakeFirst();
  }

  @GenerateSql({ params: [DummyValue.UUID] })
  getSplitCandidates(ownerId: string, limit = 20) {
    return this.db
      .selectFrom('person_split_candidate')
      .innerJoin('person', (join) =>
        join
          .onRef('person.ownerId', '=', 'person_split_candidate.ownerId')
          .onRef('person.personGroupId', '=', 'person_split_candidate.personId'),
      )
      .select(['person_split_candidate.personId', 'person_split_candidate.faceIds', 'person_split_candidate.distance'])
      .where('person_split_candidate.ownerId', '=', ownerId)
      .where('person.isHidden', '=', false)
      .where(splitCandidateIsOpen)
      .orderBy('person_split_candidate.distance', 'desc')
      .limit(limit)
      .execute();
  }

  async setSplitDismissal(ownerId: string, personId: string, until: Date | 'infinity' | null): Promise<boolean> {
    const result = await this.db
      .updateTable('person_split_candidate')
      .set({ dismissedUntil: until === 'infinity' ? sql<Date>`'infinity'::timestamptz` : until })
      .where('ownerId', '=', ownerId)
      .where('personId', '=', personId)
      .executeTakeFirst();
    return Number(result.numUpdatedRows) > 0;
  }

  @GenerateSql({ params: [DummyValue.UUID, [DummyValue.UUID]] })
  async getSplitFaceCounts(personGroupId: string, faceIds: string[]) {
    const rows = await this.db
      .selectFrom('asset_face')
      .select(['asset_face.id', sql<boolean>`asset_face.id = ${anyUuid(faceIds)}`.as('other')])
      .where('asset_face.personGroupId', '=', personGroupId)
      .where('asset_face.deletedAt', 'is', null)
      .where('asset_face.isVisible', 'is', true)
      .execute();
    return { total: rows.length, faceIds: rows.filter(({ other }) => other).map(({ id }) => id) };
  }

  async getSplitFaceCountsBatch(
    candidates: Array<{ personGroupId: string; faceIds: string[] }>,
  ): Promise<Map<string, { total: number; faceIds: string[] }>> {
    const result = new Map<string, { total: number; faceIds: string[] }>();
    if (candidates.length === 0) {
      return result;
    }
    const personGroupIds = candidates.map(({ personGroupId }) => personGroupId);
    const faceIdArrays = candidates.map(({ faceIds }) => `{${faceIds.join(',')}}`);
    const { rows } = await sql<{ personGroupId: string; total: number; faceIds: string[] | null }>`
      with targets as (
        select "personGroupId", "faceIds"::uuid[] as "faceIds"
        from unnest(${personGroupIds}::uuid[], ${faceIdArrays}::text[]) as t("personGroupId", "faceIds")
      )
      select
        t."personGroupId"::text as "personGroupId",
        count(af.id)::int as total,
        coalesce(array_agg(af.id::text) filter (where af.id = any(t."faceIds")), '{}'::text[]) as "faceIds"
      from targets t
      left join asset_face af
        on af."personGroupId" = t."personGroupId"
        and af."deletedAt" is null
        and af."isVisible" is true
      group by t."personGroupId"
    `.execute(this.db);
    for (const row of rows) {
      result.set(row.personGroupId, { total: Number(row.total), faceIds: row.faceIds ?? [] });
    }
    return result;
  }

  getSplitEvidenceBatch(
    viewerId: string,
    candidates: Array<{ personGroupId: string; faceIds: string[] }>,
    options: HiddenContentQueryOptions = {},
    limit = 3,
  ): Promise<Map<string, { person: ReferenceFace[]; other: ReferenceFace[] }>> {
    return executeSplitEvidenceBatch(this.db, viewerId, candidates, options, limit);
  }

  @GenerateSql({ params: [DummyValue.UUID, DummyValue.UUID, [DummyValue.UUID], true] })
  getSplitEvidence(
    viewerId: string,
    personGroupId: string,
    faceIds: string[],
    other: boolean,
    options: HiddenContentQueryOptions = {},
    limit = 3,
  ): Promise<ReferenceFace[]> {
    return this.db
      .selectFrom('asset_face')
      .innerJoin('asset', 'asset.id', 'asset_face.assetId')
      .select([
        sql<string>`asset_face."personGroupId"`.as('personGroupId'),
        'asset_face.id as faceId',
        'asset_face.assetId',
        'asset_face.imageWidth',
        'asset_face.imageHeight',
        'asset_face.boundingBoxX1',
        'asset_face.boundingBoxY1',
        'asset_face.boundingBoxX2',
        'asset_face.boundingBoxY2',
      ])
      .where('asset_face.personGroupId', '=', personGroupId)
      .where(sql<boolean>`(asset_face.id = ${anyUuid(faceIds)}) = ${other}`)
      .where('asset_face.deletedAt', 'is', null)
      .where('asset_face.isVisible', 'is', true)
      .where('asset.ownerId', '=', viewerId)
      .where(libraryScopePredicate(LibraryScope.Personal))
      .where('asset.deletedAt', 'is', null)
      .where('asset.visibility', 'in', [sql.lit(AssetVisibility.Timeline), sql.lit(AssetVisibility.Archive)])
      .where(revealedLockScope(options.revealLockedOwnerId, 'asset'))
      .$call((qb) => withHiddenContentFilter(qb, options))
      .orderBy(sql`${faceFrameShare} desc`)
      .orderBy('asset_face.id')
      .limit(limit)
      .execute();
  }

  @GenerateSql({ params: [DummyValue.UUID, [DummyValue.UUID]] })
  async getReferenceFaces(
    viewerId: string,
    personGroupIds: string[],
    options: HiddenContentQueryOptions = {},
  ): Promise<ReferenceFace[]> {
    if (personGroupIds.length === 0) {
      return [];
    }

    const featured = await this.db
      .selectFrom('person')
      .innerJoin('asset_face', 'asset_face.id', 'person.faceAssetId')
      .innerJoin('asset', 'asset.id', 'asset_face.assetId')
      .select([
        'person.personGroupId',
        'asset_face.id as faceId',
        'asset_face.assetId',
        'asset_face.imageWidth',
        'asset_face.imageHeight',
        'asset_face.boundingBoxX1',
        'asset_face.boundingBoxY1',
        'asset_face.boundingBoxX2',
        'asset_face.boundingBoxY2',
      ])
      .where('person.ownerId', '=', viewerId)
      .where('person.personGroupId', '=', anyUuid(personGroupIds))
      .whereRef('asset_face.personGroupId', '=', 'person.personGroupId')
      .where('asset_face.deletedAt', 'is', null)
      .where('asset_face.isVisible', 'is', true)
      .where('asset.ownerId', '=', viewerId)
      .where(libraryScopePredicate(LibraryScope.Personal))
      .where('asset.deletedAt', 'is', null)
      .where('asset.visibility', 'in', [sql.lit(AssetVisibility.Timeline), sql.lit(AssetVisibility.Archive)])
      .where(revealedLockScope(options.revealLockedOwnerId, 'asset'))
      .$call((qb) => withHiddenContentFilter(qb, options))
      .execute();

    const foundGroupIds = new Set(featured.map((row) => row.personGroupId));
    const missingGroupIds = personGroupIds.filter((groupId) => !foundGroupIds.has(groupId));
    if (missingGroupIds.length === 0) {
      return featured;
    }

    const fallback = await this.db
      .selectFrom('person')
      .innerJoin('asset_face', 'asset_face.personGroupId', 'person.personGroupId')
      .innerJoin('asset', 'asset.id', 'asset_face.assetId')
      .distinctOn('person.personGroupId')
      .select([
        'person.personGroupId',
        'asset_face.id as faceId',
        'asset_face.assetId',
        'asset_face.imageWidth',
        'asset_face.imageHeight',
        'asset_face.boundingBoxX1',
        'asset_face.boundingBoxY1',
        'asset_face.boundingBoxX2',
        'asset_face.boundingBoxY2',
      ])
      .where('person.ownerId', '=', viewerId)
      .where('person.personGroupId', '=', anyUuid(missingGroupIds))
      .where('asset_face.deletedAt', 'is', null)
      .where('asset_face.isVisible', 'is', true)
      .where('asset.ownerId', '=', viewerId)
      .where(libraryScopePredicate(LibraryScope.Personal))
      .where('asset.deletedAt', 'is', null)
      .where('asset.visibility', 'in', [sql.lit(AssetVisibility.Timeline), sql.lit(AssetVisibility.Archive)])
      .where(revealedLockScope(options.revealLockedOwnerId, 'asset'))
      .$call((qb) => withHiddenContentFilter(qb, options))
      .orderBy('person.personGroupId')
      .orderBy(sql`asset_face.id = person."faceAssetId"`, 'desc')
      .orderBy('asset.fileCreatedAt', 'desc')
      .execute();

    return [...featured, ...fallback];
  }

  @GenerateSql({ params: [[DummyValue.UUID]] })
  getAssetsForFaceBoxes(assetIds: string[]) {
    return this.db
      .selectFrom('asset')
      .innerJoin('asset_exif', (join) => join.onRef('asset_exif.assetId', '=', 'asset.id'))
      .select(['asset.id', 'asset_exif.exifImageHeight', 'asset_exif.exifImageWidth', 'asset_exif.orientation'])
      .select(withEdits)
      .where('asset.id', '=', anyUuid(assetIds))
      .execute();
  }

  @GenerateSql({ params: [DummyValue.UUID, [DummyValue.UUID]] })
  async getVisibleEvidenceAssetIds(
    viewerId: string,
    assetIds: string[],
    options: HiddenContentQueryOptions = {},
  ): Promise<Set<string>> {
    if (assetIds.length === 0) {
      return new Set();
    }
    const rows = await this.db
      .selectFrom('asset')
      .select('asset.id')
      .where('asset.id', '=', anyUuid(assetIds))
      .where('asset.ownerId', '=', viewerId)
      .where('asset.deletedAt', 'is', null)
      .where('asset.visibility', 'in', [sql.lit(AssetVisibility.Timeline), sql.lit(AssetVisibility.Archive)])
      .where(revealedLockScope(options.revealLockedOwnerId, 'asset'))
      .$call((qb) => withHiddenContentFilter(qb, options))
      .execute();
    return new Set(rows.map(({ id }) => id));
  }

  @GenerateSql({ params: [DummyValue.UUID, [DummyValue.UUID], { limit: 500 }] })
  async getAssetIdsForPeople(
    ownerId: string,
    personGroupIds: string[],
    { after, limit }: { after?: string; limit: number },
  ): Promise<string[]> {
    if (personGroupIds.length === 0) {
      return [];
    }
    const rows = await this.db
      .selectFrom('asset')
      .select('asset.id')
      .where('asset.ownerId', '=', ownerId)
      .where('asset.deletedAt', 'is', null)
      .where((eb) =>
        eb.exists(
          eb
            .selectFrom('asset_face')
            .select('asset_face.id')
            .whereRef('asset_face.assetId', '=', 'asset.id')
            .where('asset_face.personGroupId', '=', anyUuid(personGroupIds)),
        ),
      )
      .$if(Boolean(after), (qb) => qb.where('asset.id', '>', after!))
      .orderBy('asset.id')
      .limit(limit)
      .execute();
    return rows.map(({ id }) => id);
  }

  setMergeVerdict(ownerId: string, personId: string, suggestionId: string, verdict: PersonMergeVerdict) {
    return this.db.transaction().execute(async (tx) => {
      const { rows } = await sql<{ verdict: PersonMergeVerdict; createdAt: Date }>`
        INSERT INTO public.person_merge_verdict
          ("ownerId", "personId", "suggestionId", verdict, "personFaceId", "suggestionFaceId")
        VALUES (
          ${ownerId}::uuid, ${personId}::uuid, ${suggestionId}::uuid, ${verdict},
          (SELECT "faceAssetId" FROM public.person WHERE "ownerId" = ${ownerId}::uuid AND "personGroupId" = ${personId}::uuid),
          (SELECT "faceAssetId" FROM public.person WHERE "ownerId" = ${ownerId}::uuid AND "personGroupId" = ${suggestionId}::uuid)
        )
        ON CONFLICT ("ownerId", "personId", "suggestionId")
        DO UPDATE SET verdict = excluded.verdict, "createdAt" = excluded."createdAt",
          "personFaceId" = excluded."personFaceId", "suggestionFaceId" = excluded."suggestionFaceId"
        WHERE NOT (excluded.verdict = 'later' AND public.person_merge_verdict.verdict = 'different')
        RETURNING verdict, "createdAt"
      `.execute(tx);
      if (rows[0]) {
        return rows[0];
      }
      const stored = await sql<{ verdict: PersonMergeVerdict; createdAt: Date }>`
        SELECT verdict, "createdAt" FROM public.person_merge_verdict
        WHERE "ownerId" = ${ownerId}::uuid AND "personId" = ${personId}::uuid AND "suggestionId" = ${suggestionId}::uuid
      `.execute(tx);
      return stored.rows[0];
    });
  }

  deleteMergeVerdict(ownerId: string, personId: string, suggestionId: string) {
    return this.db.transaction().execute(async (tx) => {
      const { numAffectedRows } = await sql`
        DELETE FROM public.person_merge_verdict
        WHERE "ownerId" = ${ownerId}::uuid AND "personId" = ${personId}::uuid AND "suggestionId" = ${suggestionId}::uuid
      `.execute(tx);
      return (numAffectedRows ?? 0n) > 0n;
    });
  }

  async reanchorMergeVerdicts(ownerId?: string): Promise<number> {
    return this.db.transaction().execute(async (tx) => {
      const { rows } = await sql<{
        ownerId: string;
        personId: string;
        suggestionId: string;
        verdict: PersonMergeVerdict;
        createdAt: Date;
        personFaceId: string | null;
        suggestionFaceId: string | null;
        personExists: boolean;
        suggestionExists: boolean;
        personAnchor: string | null;
        personAnchorLive: boolean;
        suggestionAnchor: string | null;
        suggestionAnchorLive: boolean;
      }>`
        SELECT verdict."ownerId", verdict."personId", verdict."suggestionId", verdict.verdict, verdict."createdAt",
          verdict."personFaceId", verdict."suggestionFaceId",
          EXISTS (SELECT 1 FROM public.person p WHERE p."ownerId" = verdict."ownerId" AND p."personGroupId" = verdict."personId") AS "personExists",
          EXISTS (SELECT 1 FROM public.person p WHERE p."ownerId" = verdict."ownerId" AND p."personGroupId" = verdict."suggestionId") AS "suggestionExists",
          (SELECT p."personGroupId" FROM public.person p WHERE p."ownerId" = verdict."ownerId" AND p."personGroupId" = pf."personGroupId") AS "personAnchor",
          (pf.id IS NOT NULL AND pf."deletedAt" IS NULL) AS "personAnchorLive",
          (SELECT p."personGroupId" FROM public.person p WHERE p."ownerId" = verdict."ownerId" AND p."personGroupId" = sf."personGroupId") AS "suggestionAnchor",
          (sf.id IS NOT NULL AND sf."deletedAt" IS NULL) AS "suggestionAnchorLive"
        FROM public.person_merge_verdict verdict
        LEFT JOIN public.asset_face pf ON pf.id = verdict."personFaceId"
        LEFT JOIN public.asset_face sf ON sf.id = verdict."suggestionFaceId"
        WHERE (${ownerId ?? null}::uuid IS NULL OR verdict."ownerId" = ${ownerId ?? null}::uuid)
          AND (
            NOT EXISTS (SELECT 1 FROM public.person p WHERE p."ownerId" = verdict."ownerId" AND p."personGroupId" = verdict."personId")
            OR NOT EXISTS (SELECT 1 FROM public.person p WHERE p."ownerId" = verdict."ownerId" AND p."personGroupId" = verdict."suggestionId")
          )
      `.execute(tx);

      const resolveEndpoint = (exists: boolean, id: string, anchor: string | null, live: boolean) =>
        exists ? id : anchor || (live ? ('pending' as const) : ('gone' as const));

      let dropped = 0;
      for (const row of rows) {
        const first = resolveEndpoint(row.personExists, row.personId, row.personAnchor, row.personAnchorLive);
        const second = resolveEndpoint(
          row.suggestionExists,
          row.suggestionId,
          row.suggestionAnchor,
          row.suggestionAnchorLive,
        );
        if (first === 'pending' || second === 'pending') {
          continue;
        }
        await sql`
          DELETE FROM public.person_merge_verdict
          WHERE "ownerId" = ${row.ownerId}::uuid AND "personId" = ${row.personId}::uuid AND "suggestionId" = ${row.suggestionId}::uuid
        `.execute(tx);
        const merged = row.verdict !== 'ignore' && first === second;
        if (first === 'gone' || second === 'gone' || merged) {
          dropped++;
          continue;
        }
        const [personId, suggestionId] = first < second ? [first, second] : [second, first];
        const [personFaceId, suggestionFaceId] =
          first < second ? [row.personFaceId, row.suggestionFaceId] : [row.suggestionFaceId, row.personFaceId];
        await sql`
          INSERT INTO public.person_merge_verdict
            ("ownerId", "personId", "suggestionId", verdict, "createdAt", "personFaceId", "suggestionFaceId")
          VALUES (${row.ownerId}::uuid, ${personId}::uuid, ${suggestionId}::uuid, ${row.verdict}, ${row.createdAt},
            ${personFaceId}::uuid, ${suggestionFaceId}::uuid)
          ON CONFLICT ("ownerId", "personId", "suggestionId") DO NOTHING
        `.execute(tx);
      }
      return dropped;
    });
  }

  async deleteForkPeopleData(ownerId: string): Promise<void> {
    await this.db.transaction().execute(async (tx) => {
      await sql`DELETE FROM public.person_merge_verdict WHERE "ownerId" = ${ownerId}::uuid`.execute(tx);
      await sql`DELETE FROM public.face_correction WHERE "ownerId" = ${ownerId}::uuid`.execute(tx);
    });
  }

  // --------------------------------------------------------------------------
  // Face Correction History & Partner Person Links
  // --------------------------------------------------------------------------

  async recordFaceCorrections(entries: FaceCorrectionInput[]): Promise<FaceCorrection[]> {
    if (entries.length === 0) {
      return [];
    }
    return this.db.transaction().execute(async (tx) => {
      const recorded: FaceCorrection[] = [];
      for (const entry of entries) {
        const values = sql`
          ${entry.ownerId}::uuid AS "ownerId", ${entry.actorId}::uuid AS "actorId", ${entry.action}::text AS action,
          ${entry.fromPersonId ?? null}::uuid AS "fromPersonId", ${entry.toPersonId ?? null}::uuid AS "toPersonId",
          ${entry.fromPersonName ?? null}::text AS "fromPersonName", ${entry.toPersonName ?? null}::text AS "toPersonName"`;
        const { rows } = entry.faceId
          ? await sql<FaceCorrection>`
              INSERT INTO public.face_correction
                ("ownerId", "actorId", action, "fromPersonId", "toPersonId", "fromPersonName", "toPersonName",
                 "faceId", "assetId", "assetChecksum", "boxX1", "boxY1", "boxX2", "boxY2")
              SELECT entry.*, face.id, face."assetId", asset.checksum,
                CASE WHEN face."imageWidth" > 0 AND face."imageHeight" > 0 THEN face."boundingBoxX1"::float8 / face."imageWidth" END,
                CASE WHEN face."imageWidth" > 0 AND face."imageHeight" > 0 THEN face."boundingBoxY1"::float8 / face."imageHeight" END,
                CASE WHEN face."imageWidth" > 0 AND face."imageHeight" > 0 THEN face."boundingBoxX2"::float8 / face."imageWidth" END,
                CASE WHEN face."imageWidth" > 0 AND face."imageHeight" > 0 THEN face."boundingBoxY2"::float8 / face."imageHeight" END
              FROM (SELECT ${values}) entry, public.asset_face face
              INNER JOIN public.asset asset ON asset.id = face."assetId"
              WHERE face.id = ${entry.faceId}::uuid
              RETURNING ${FACE_CORRECTION_COLUMNS}
            `.execute(tx)
          : await sql<FaceCorrection>`
              INSERT INTO public.face_correction
                ("ownerId", "actorId", action, "fromPersonId", "toPersonId", "fromPersonName", "toPersonName",
                 "mergeDetails", "mergedCount")
              SELECT entry.*, ${entry.mergeDetails ?? null}::jsonb, ${entry.mergedCount ?? null}::integer
              FROM (SELECT ${values}) entry
              RETURNING ${FACE_CORRECTION_COLUMNS}
            `.execute(tx);
        recorded.push(...rows);
      }
      return recorded;
    });
  }

  async getFaceCorrections(
    ownerId: string,
    personGroupId: string,
    { withMerges = true, ...pagination }: PaginationOptions & { withMerges?: boolean },
  ) {
    const { rows } = await sql<FaceCorrection>`
      SELECT ${FACE_CORRECTION_COLUMNS} FROM public.face_correction
      WHERE "ownerId" = ${ownerId}::uuid
        AND ("toPersonId" = ${personGroupId}::uuid OR "fromPersonId" = ${personGroupId}::uuid)
        ${withMerges ? sql`` : sql`AND action <> 'merge'`}
      ORDER BY "createdAt" DESC, id DESC
      OFFSET ${pagination.skip ?? 0} LIMIT ${pagination.take + 1}
    `.execute(this.db);
    return paginationHelper(rows, pagination.take);
  }

  async getFaceCorrection(ownerId: string, id: string): Promise<FaceCorrection | undefined> {
    const { rows } = await sql<FaceCorrection>`
      SELECT ${FACE_CORRECTION_COLUMNS} FROM public.face_correction
      WHERE "ownerId" = ${ownerId}::uuid AND id = ${id}::uuid
    `.execute(this.db);
    return rows[0];
  }

  async deleteFaceCorrection(id: string): Promise<void> {
    await this.db.transaction().execute(async (tx) => {
      await sql`DELETE FROM public.face_correction WHERE id = ${id}::uuid`.execute(tx);
    });
  }

  async undoFaceCorrection(
    id: string,
    face: { id: string; expectedRevision: string },
    change: { restore: true } | { personGroupId: string | null },
  ): Promise<'undone' | 'already-undone' | 'face-changed'> {
    const faceChanged = new Error('face-changed');
    try {
      return await this.db.transaction().execute(async (tx) => {
        const { numAffectedRows } = await sql`
          UPDATE public.face_correction SET "undoneAt" = clock_timestamp()
          WHERE id = ${id}::uuid AND "undoneAt" IS NULL
        `.execute(tx);
        if ((numAffectedRows ?? 0n) === 0n) {
          return 'already-undone' as const;
        }
        const result = await tx
          .updateTable('asset_face')
          .set(
            'restore' in change
              ? { deletedAt: null, correctedAt: sql`clock_timestamp()` }
              : { personGroupId: change.personGroupId, correctedAt: sql`clock_timestamp()` },
          )
          .where('asset_face.id', '=', face.id)
          .where('asset_face.updateId', '=', face.expectedRevision)
          .executeTakeFirst();
        if (Number(result.numUpdatedRows) === 0) {
          throw faceChanged;
        }
        return 'undone' as const;
      });
    } catch (error) {
      if (error === faceChanged) {
        return 'face-changed';
      }
      throw error;
    }
  }

  async getOrphanedFaceCorrections(assetId: string): Promise<FaceCorrection[]> {
    const { rows } = await sql<FaceCorrection>`
      SELECT DISTINCT ON ("faceId") ${FACE_CORRECTION_COLUMNS} FROM public.face_correction correction
      WHERE "assetId" = ${assetId}::uuid
        AND "faceId" IS NOT NULL
        AND "undoneAt" IS NULL
        AND action NOT IN ('merge', 'box-move')
        AND "boxX1" IS NOT NULL
        AND NOT EXISTS (SELECT 1 FROM public.asset_face face WHERE face.id = correction."faceId")
      ORDER BY "faceId", "createdAt" DESC, id DESC
    `.execute(this.db);
    return rows;
  }

  async reanchorFaceCorrections(oldFaceId: string, newFaceId: string): Promise<void> {
    await this.db.transaction().execute(async (tx) => {
      await sql`
        UPDATE public.face_correction SET "faceId" = ${newFaceId}::uuid WHERE "faceId" = ${oldFaceId}::uuid
      `.execute(tx);
    });
  }

  @GenerateSql({ params: [DummyValue.UUID] })
  getAllFacesOfAsset(assetId: string) {
    return this.db.selectFrom('asset_face').selectAll('asset_face').where('asset_face.assetId', '=', assetId).execute();
  }

  async getFaceDecisionChecksums(faceIds: string[]): Promise<Map<string, Buffer | null>> {
    if (faceIds.length === 0) {
      return new Map();
    }
    const { rows } = await sql<{ faceId: string; assetChecksum: Buffer | null }>`
      SELECT DISTINCT ON ("faceId") "faceId", "assetChecksum" FROM public.face_correction
      WHERE "faceId" = ANY(${`{${faceIds.join(',')}}`}::uuid[]) AND "undoneAt" IS NULL AND action <> 'merge'
      ORDER BY "faceId", "createdAt" DESC, id DESC
    `.execute(this.db);
    return new Map(rows.map(({ faceId, assetChecksum }) => [faceId, assetChecksum]));
  }

  async getUnembeddedFaceIds(faceIds: string[]): Promise<Set<string>> {
    if (faceIds.length === 0) {
      return new Set();
    }
    const { rows } = await sql<{ id: string }>`
      SELECT f.id FROM public.asset_face f WHERE f.id = ANY(${`{${faceIds.join(',')}}`}::uuid[])
        AND NOT EXISTS (SELECT 1 FROM public.face_search s WHERE s."faceId" = f.id)
    `.execute(this.db);
    return new Set(rows.map(({ id }) => id));
  }

  async hasFaces(personGroupId: string): Promise<boolean> {
    const row = await this.db
      .selectFrom('asset_face')
      .select('asset_face.id')
      .where('asset_face.personGroupId', '=', personGroupId)
      .limit(1)
      .executeTakeFirst();
    return Boolean(row);
  }

  async getPartnerPersonLink(ownerId: string, sourcePersonGroupId: string): Promise<PartnerPersonLink | undefined> {
    const { rows } = await sql<PartnerPersonLink>`
      SELECT link."ownerId", link."sourcePersonGroupId", link."personGroupId", link.kind, link."partnerSharedById",
        link."sharedSpaceId", link."sourceOwnerId", link."correctionId"
      FROM public.partner_person_link link
      JOIN public.person person ON person."ownerId" = link."ownerId" AND person."personGroupId" = link."personGroupId"
      WHERE link."ownerId" = ${ownerId}::uuid AND link."sourcePersonGroupId" = ${sourcePersonGroupId}::uuid
    `.execute(this.db);
    return rows[0];
  }

  async savePartnerPersonLink(link: PartnerPersonLink): Promise<void> {
    await this.db.transaction().execute(async (tx) => {
      await sql`
        INSERT INTO public.partner_person_link
          ("ownerId", "sourcePersonGroupId", "personGroupId", kind, "partnerSharedById", "sharedSpaceId",
            "sourceOwnerId", "correctionId")
        VALUES (${link.ownerId}::uuid, ${link.sourcePersonGroupId}::uuid, ${link.personGroupId}::uuid, ${link.kind},
          ${link.partnerSharedById}::uuid, ${link.sharedSpaceId ?? null}::uuid,
          ${link.sourceOwnerId ?? link.partnerSharedById}::uuid, ${link.correctionId}::uuid)
        ON CONFLICT ("ownerId", "sourcePersonGroupId") DO UPDATE
        SET "personGroupId" = excluded."personGroupId", kind = excluded.kind,
          "partnerSharedById" = excluded."partnerSharedById", "sharedSpaceId" = excluded."sharedSpaceId",
          "sourceOwnerId" = excluded."sourceOwnerId", "correctionId" = excluded."correctionId"
      `.execute(tx);
    });
  }

  async getGroupClusterId(personGroupId: string): Promise<string | undefined> {
    const row = await this.db
      .selectFrom('person_group')
      .select('person_group.clusterGroupId')
      .where('person_group.id', '=', personGroupId)
      .executeTakeFirst();
    return row?.clusterGroupId;
  }

  async getPersonOriginRoot(ownerId: string, personGroupId: string): Promise<string | undefined> {
    const { rows } = await sql<{ rootOwnerId: string }>`
      SELECT "rootOwnerId" FROM public.person_origin
      WHERE "ownerId" = ${ownerId}::uuid AND "personGroupId" = ${personGroupId}::uuid
    `.execute(this.db);
    return rows[0]?.rootOwnerId;
  }

  async repointPartnerPersonLinks(ownerId: string, fromPersonGroupId: string, toPersonGroupId: string): Promise<void> {
    await this.db.transaction().execute(async (tx) => {
      await sql`
        UPDATE public.partner_person_link
        SET "personGroupId" = ${toPersonGroupId}::uuid, kind = 'merged', "correctionId" = NULL
        WHERE "ownerId" = ${ownerId}::uuid AND "personGroupId" = ${fromPersonGroupId}::uuid
      `.execute(tx);
    });
  }

  async getPartnerPersonLinkByCorrection(
    ownerId: string,
    correctionId: string,
  ): Promise<PartnerPersonLink | undefined> {
    const { rows } = await sql<PartnerPersonLink>`
      SELECT "ownerId", "sourcePersonGroupId", "personGroupId", kind, "partnerSharedById",
        "sharedSpaceId", "sourceOwnerId", "correctionId"
      FROM public.partner_person_link
      WHERE "ownerId" = ${ownerId}::uuid AND "correctionId" = ${correctionId}::uuid
    `.execute(this.db);
    return rows[0];
  }

  async getFacesForPartnerCopy(assetId: string): Promise<PartnerCopyFace[]> {
    const { rows } = await sql<PartnerCopyFace>`
      SELECT face.id, face."personGroupId",
        EXISTS (SELECT 1 FROM face_search WHERE face_search."faceId" = face.id) AS "hasEmbedding"
      FROM asset_face face
      WHERE face."assetId" = ${assetId}::uuid AND face."deletedAt" IS NULL
      ORDER BY face.id
    `.execute(this.db);
    return rows;
  }

  async getFaceEmbedding(faceId: string): Promise<string | undefined> {
    const row = await this.db
      .selectFrom('face_search')
      .select('face_search.embedding')
      .where('face_search.faceId', '=', faceId)
      .executeTakeFirst();
    return row?.embedding;
  }

  copyFacesToAsset(
    targetAssetId: string,
    faces: Array<{ sourceFaceId: string; faceId: string; personGroupId: string | null }>,
  ): Promise<number> {
    return executeCopyFacesToAsset(this.db, targetAssetId, faces);
  }

  async getPartnerMergedFaceIds(
    ownerId: string,
    sourcePersonGroupId: string,
    personGroupId: string,
  ): Promise<string[]> {
    const { rows } = await sql<{ id: string }>`
      SELECT face.id
      FROM asset_face face
      JOIN asset ON asset.id = face."assetId"
      JOIN public.asset_origin origin ON origin."assetId" = asset.id
      WHERE asset."ownerId" = ${ownerId}::uuid
        AND face."personGroupId" = ${personGroupId}::uuid
        AND face."deletedAt" IS NULL
        AND EXISTS (
          SELECT 1 FROM asset_face source
          WHERE source."assetId" = origin."sourceAssetId"
            AND source."personGroupId" = ${sourcePersonGroupId}::uuid
            AND source."boundingBoxX1" = face."boundingBoxX1" AND source."boundingBoxY1" = face."boundingBoxY1"
            AND source."boundingBoxX2" = face."boundingBoxX2" AND source."boundingBoxY2" = face."boundingBoxY2"
        )
      ORDER BY face.id
    `.execute(this.db);
    return rows.map(({ id }) => id);
  }

  async undoPartnerMerge(correctionId: string, faceIds: string[], personGroupId: string): Promise<boolean> {
    return this.db.transaction().execute(async (tx) => {
      const { numAffectedRows } = await sql`
        UPDATE public.face_correction SET "undoneAt" = clock_timestamp()
        WHERE id = ${correctionId}::uuid AND "undoneAt" IS NULL
      `.execute(tx);
      if ((numAffectedRows ?? 0n) === 0n) {
        return false;
      }
      if (faceIds.length > 0) {
        await tx
          .updateTable('asset_face')
          .set({ personGroupId, correctedAt: sql`clock_timestamp()` })
          .where('asset_face.id', 'in', faceIds)
          .execute();
      }
      return true;
    });
  }

  async resetFaceRecognition(id: string): Promise<boolean> {
    const { numUpdatedRows } = await this.db
      .updateTable('asset_face')
      .set({ personGroupId: null })
      .where('id', '=', id)
      .where('sourceType', '=', SourceType.MachineLearning)
      .where('isVisible', '=', true)
      .where('deletedAt', 'is', null)
      .where('correctedAt', 'is', null)
      .executeTakeFirst();
    return Number(numUpdatedRows) === 1;
  }

  async setFacePerson(id: string, personGroupId: string | null): Promise<void> {
    await this.db
      .updateTable('asset_face')
      .set({ personGroupId, correctedAt: sql`clock_timestamp()` })
      .where('asset_face.id', '=', id)
      .execute();
  }

  // --------------------------------------------------------------------------
  // Categories, Family Tree Relationships & Folder Exclusions
  // --------------------------------------------------------------------------

  @GenerateSql({ params: [DummyValue.UUID] })
  getCategories(ownerId: string) {
    return this.db
      .selectFrom('person_category')
      .selectAll('person_category')
      .where('person_category.ownerId', '=', ownerId)
      .orderBy('person_category.order', 'asc')
      .orderBy('person_category.createdAt', 'asc')
      .orderBy('person_category.id', 'asc')
      .execute();
  }

  async seedCategories(ownerId: string, categories: { name: string; color: string | null }[]): Promise<boolean> {
    return this.db.transaction().execute(async (tx) => {
      const marker = await tx
        .insertInto('person_category_seed')
        .values({ ownerId })
        .onConflict((oc) => oc.column('ownerId').doNothing())
        .returning('person_category_seed.ownerId')
        .executeTakeFirst();
      if (!marker) {
        return false;
      }
      if (categories.length > 0) {
        await tx
          .insertInto('person_category')
          .values(categories.map(({ name, color }, order) => ({ ownerId, name, color, order })))
          .execute();
      }
      return true;
    });
  }

  @GenerateSql({ params: [DummyValue.UUID, [DummyValue.UUID]] })
  async getOwnCategoryIds(ownerId: string, ids: string[]): Promise<string[]> {
    if (ids.length === 0) {
      return [];
    }
    const rows = await this.db
      .selectFrom('person_category')
      .select('person_category.id')
      .where('person_category.ownerId', '=', ownerId)
      .where('person_category.id', 'in', ids)
      .execute();
    return rows.map(({ id }) => id);
  }

  @GenerateSql({ params: [{ ownerId: DummyValue.UUID, name: DummyValue.STRING, color: null }] })
  createCategory({
    ownerId,
    name,
    color,
    order,
  }: {
    ownerId: string;
    name: string;
    color: string | null;
    order?: number;
  }) {
    return this.db
      .insertInto('person_category')
      .values({
        ownerId,
        name,
        color,
        order:
          order ??
          sql<number>`(select coalesce(max("order") + 1, 0) from "person_category" where "ownerId" = ${ownerId})`,
      })
      .returningAll()
      .executeTakeFirstOrThrow();
  }

  @GenerateSql({ params: [DummyValue.UUID, DummyValue.UUID, { name: DummyValue.STRING }] })
  updateCategory(ownerId: string, id: string, changes: { name?: string; color?: string | null; order?: number }) {
    return this.db
      .updateTable('person_category')
      .set({
        ...(changes.name !== undefined && { name: changes.name }),
        ...(changes.color !== undefined && { color: changes.color }),
        ...(changes.order !== undefined && { order: changes.order }),
        updatedAt: sql<Date>`now()`,
      })
      .where('person_category.ownerId', '=', ownerId)
      .where('person_category.id', '=', id)
      .returningAll()
      .executeTakeFirst();
  }

  @GenerateSql({ params: [DummyValue.UUID, DummyValue.UUID] })
  async deleteCategory(ownerId: string, id: string): Promise<boolean> {
    const { numDeletedRows } = await this.db
      .deleteFrom('person_category')
      .where('person_category.ownerId', '=', ownerId)
      .where('person_category.id', '=', id)
      .executeTakeFirst();
    return Number(numDeletedRows) > 0;
  }

  @GenerateSql({ params: [{ ownerId: DummyValue.UUID, personGroupId: DummyValue.UUID }] })
  async getPersonCategoryIds({ ownerId, personGroupId }: PersonId): Promise<string[]> {
    const rows = await this.db
      .selectFrom('person_category_member')
      .select('person_category_member.categoryId')
      .where('person_category_member.ownerId', '=', ownerId)
      .where('person_category_member.personId', '=', personGroupId)
      .orderBy('person_category_member.categoryId')
      .execute();
    return rows.map(({ categoryId }) => categoryId);
  }

  async setPersonCategories({ ownerId, personGroupId }: PersonId, categoryIds: string[]): Promise<void> {
    await this.db.transaction().execute(async (tx) => {
      await tx
        .deleteFrom('person_category_member')
        .where('person_category_member.ownerId', '=', ownerId)
        .where('person_category_member.personId', '=', personGroupId)
        .$if(categoryIds.length > 0, (qb) => qb.where('person_category_member.categoryId', 'not in', categoryIds))
        .execute();
      if (categoryIds.length > 0) {
        await tx
          .insertInto('person_category_member')
          .values(categoryIds.map((categoryId) => ({ ownerId, personId: personGroupId, categoryId })))
          .onConflict((oc) => oc.doNothing())
          .execute();
      }
    });
  }

  @GenerateSql({ params: [DummyValue.UUID, DummyValue.UUID, DummyValue.UUID] })
  async copyCategoryMembers(ownerId: string, fromPersonGroupId: string, toPersonGroupId: string): Promise<void> {
    await this.db
      .insertInto('person_category_member')
      .columns(['ownerId', 'personId', 'categoryId'])
      .expression((eb) =>
        eb
          .selectFrom('person_category_member')
          .select([
            'person_category_member.ownerId',
            sql<string>`${toPersonGroupId}::uuid`.as('personId'),
            'person_category_member.categoryId',
          ])
          .where('person_category_member.ownerId', '=', ownerId)
          .where('person_category_member.personId', '=', fromPersonGroupId),
      )
      .onConflict((oc) => oc.doNothing())
      .execute();
  }

  @GenerateSql({ params: [DummyValue.UUID] })
  async getRelationships(ownerId: string): Promise<PersonRelationshipEdge[]> {
    const rows = await this.db
      .selectFrom('person_relationship')
      .select([
        'person_relationship.personGroupId',
        'person_relationship.relatedPersonGroupId',
        'person_relationship.kind',
        'person_relationship.parentRole',
      ])
      .where('person_relationship.ownerId', '=', ownerId)
      .where('person_relationship.personGroupId', 'is not', null)
      .where('person_relationship.relatedPersonGroupId', 'is not', null)
      .orderBy('person_relationship.createdAt')
      .orderBy('person_relationship.id')
      .execute();
    return rows.map((row) => ({
      personGroupId: row.personGroupId!,
      relatedPersonGroupId: row.relatedPersonGroupId!,
      kind: row.kind,
      parentRole: row.parentRole,
    }));
  }

  /** FL-985: all relationships for an owner, including those joining face-less `tree_person` rows. */
  async getAllFamilyRelationships(ownerId: string): Promise<
    Array<{
      personGroupId: string | null;
      treePersonId: string | null;
      relatedPersonGroupId: string | null;
      relatedTreePersonId: string | null;
      kind: string;
      parentRole: string | null;
    }>
  > {
    return this.db
      .selectFrom('person_relationship')
      .select([
        'person_relationship.personGroupId',
        'person_relationship.treePersonId',
        'person_relationship.relatedPersonGroupId',
        'person_relationship.relatedTreePersonId',
        'person_relationship.kind',
        'person_relationship.parentRole',
      ])
      .where('person_relationship.ownerId', '=', ownerId)
      .orderBy('person_relationship.createdAt')
      .orderBy('person_relationship.id')
      .execute();
  }

  /** Returns the ones that were not recorded yet. */
  async createRelationships(ownerId: string, edges: PersonRelationshipEdge[]): Promise<StoredRelationship[]> {
    if (edges.length === 0) {
      return [];
    }
    const rows = await this.db
      .insertInto('person_relationship')
      .values(
        edges.map(({ personGroupId, relatedPersonGroupId, kind, parentRole }) => ({
          ownerId,
          personGroupId,
          relatedPersonGroupId,
          treePersonId: null,
          relatedTreePersonId: null,
          kind,
          parentRole,
        })),
      )
      .onConflict((oc) => oc.doNothing())
      .returning(['id', 'personGroupId', 'relatedPersonGroupId', 'kind', 'parentRole'])
      .execute();
    return rows.map((row) => ({
      id: row.id,
      personGroupId: row.personGroupId!,
      relatedPersonGroupId: row.relatedPersonGroupId!,
      kind: row.kind,
      parentRole: row.parentRole,
    }));
  }

  /** FL-985: insert relationships where either side may be a library person or a `tree_person`. */
  async createFamilyRelationships(
    ownerId: string,
    edges: Array<{
      personGroupId: string | null;
      treePersonId: string | null;
      relatedPersonGroupId: string | null;
      relatedTreePersonId: string | null;
      kind: string;
      parentRole: string | null;
    }>,
  ): Promise<number> {
    if (edges.length === 0) {
      return 0;
    }
    const inserted = await this.db
      .insertInto('person_relationship')
      .values(
        edges.map((edge) => ({
          ownerId,
          personGroupId: edge.personGroupId,
          treePersonId: edge.treePersonId,
          relatedPersonGroupId: edge.relatedPersonGroupId,
          relatedTreePersonId: edge.relatedTreePersonId,
          kind: edge.kind,
          parentRole: edge.parentRole,
        })),
      )
      .onConflict((oc) => oc.doNothing())
      .returning('id')
      .execute();
    return inserted.length;
  }

  private get treePersonDb() {
    return this.db.withTables<TreePersonTables>();
  }

  /** FL-985: read an owner's face-less tree people (all of them, or a specific id subset). */
  getTreePeople(ownerId: string, ids?: string[]) {
    if (ids && ids.length === 0) {
      return Promise.resolve([]);
    }
    let query = this.treePersonDb
      .selectFrom('tree_person')
      .select([
        'tree_person.id',
        'tree_person.ownerId',
        'tree_person.name',
        'tree_person.birthDate',
        'tree_person.birthDatePrecision',
        'tree_person.deathDate',
        'tree_person.deathDatePrecision',
        'tree_person.gedcomId',
        'tree_person.updatedAt',
      ])
      .where('tree_person.ownerId', '=', ownerId);
    if (ids) {
      query = query.where('tree_person.id', 'in', ids);
    }
    return query.orderBy('tree_person.createdAt').orderBy('tree_person.id').execute();
  }

  /** FL-985: create or update a tree person matched by `(ownerId, gedcomId)` so re-imports never duplicate. */
  async upsertTreePerson(
    ownerId: string,
    data: {
      name: string;
      birthDate: string | null;
      birthDatePrecision: string | null;
      deathDate: string | null;
      deathDatePrecision: string | null;
      gedcomId: string | null;
    },
  ): Promise<{ id: string; created: boolean }> {
    if (data.gedcomId) {
      const existing = await this.treePersonDb
        .selectFrom('tree_person')
        .select(['id'])
        .where('ownerId', '=', ownerId)
        .where('gedcomId', '=', data.gedcomId)
        .executeTakeFirst();
      if (existing) {
        await this.treePersonDb
          .updateTable('tree_person')
          .set({
            name: data.name,
            birthDate: data.birthDate,
            birthDatePrecision: data.birthDatePrecision,
            deathDate: data.deathDate,
            deathDatePrecision: data.deathDatePrecision,
            updatedAt: new Date(),
          })
          .where('ownerId', '=', ownerId)
          .where('id', '=', existing.id)
          .execute();
        return { id: existing.id, created: false };
      }
    }
    const inserted = await this.treePersonDb
      .insertInto('tree_person')
      .values({
        ownerId,
        name: data.name,
        birthDate: data.birthDate,
        birthDatePrecision: data.birthDatePrecision,
        deathDate: data.deathDate,
        deathDatePrecision: data.deathDatePrecision,
        gedcomId: data.gedcomId,
      })
      .returning('id')
      .executeTakeFirstOrThrow();
    return { id: inserted.id, created: true };
  }

  /** FL-985: all library people for an owner (for GEDCOM export and import match proposal). */
  getAllPeopleForGedcom(ownerId: string) {
    return this.db
      .selectFrom('person')
      .leftJoin('person_profile', (join) =>
        join
          .onRef('person_profile.ownerId', '=', 'person.ownerId')
          .onRef('person_profile.personId', '=', 'person.personGroupId'),
      )
      .select([
        'person.personGroupId',
        'person.name',
        'person.birthDate',
        'person.thumbnailPath',
        'person.isHidden',
        'person.updatedAt',
        'person_profile.deathDate',
        'person_profile.birthDatePrecision',
        'person_profile.deathDatePrecision',
      ])
      .where('person.ownerId', '=', ownerId)
      .orderBy('person.name')
      .orderBy('person.personGroupId')
      .execute();
  }

  @GenerateSql({ params: [DummyValue.UUID, DummyValue.UUID, DummyValue.UUID] })
  async deleteRelationship(ownerId: string, personGroupId: string, relatedPersonGroupId: string): Promise<boolean> {
    const result = await this.db
      .deleteFrom('person_relationship')
      .where('person_relationship.ownerId', '=', ownerId)
      .where((eb) =>
        eb.or([
          eb.and([
            eb('person_relationship.personGroupId', '=', personGroupId),
            eb('person_relationship.relatedPersonGroupId', '=', relatedPersonGroupId),
          ]),
          eb.and([
            eb('person_relationship.personGroupId', '=', relatedPersonGroupId),
            eb('person_relationship.relatedPersonGroupId', '=', personGroupId),
          ]),
        ]),
      )
      .executeTakeFirst();
    return Number(result.numDeletedRows ?? 0) > 0;
  }

  @GenerateSql({ params: [DummyValue.UUID] })
  async getSelfPersonId(ownerId: string): Promise<string | undefined> {
    return this.getLinkedPersonGroupId(ownerId, ownerId);
  }

  @GenerateSql({ params: [DummyValue.UUID, DummyValue.UUID] })
  async getLinkedPersonGroupId(ownerId: string, linkedUserId: string): Promise<string | undefined> {
    const row = await this.db
      .selectFrom('person')
      .select('person.personGroupId')
      .where('person.ownerId', '=', ownerId)
      .where('person.linkedUserId', '=', linkedUserId)
      .executeTakeFirst();
    return row?.personGroupId;
  }

  @GenerateSql({ params: [DummyValue.UUID, [DummyValue.UUID]] })
  getOwnPeople(ownerId: string, personGroupIds: string[]) {
    if (personGroupIds.length === 0) {
      return Promise.resolve([]);
    }
    return this.db
      .selectFrom('person')
      .selectAll('person')
      .where('person.ownerId', '=', ownerId)
      .where('person.personGroupId', 'in', personGroupIds)
      .execute();
  }

  @GenerateSql({ params: [DummyValue.UUID, [DummyValue.UUID]] })
  getFamilyTreePeople(ownerId: string, personGroupIds: string[]) {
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
        'person.personGroupId',
        'person.name',
        'person.birthDate',
        'person.thumbnailPath',
        'person.isHidden',
        'person.updatedAt',
        'person_profile.deathDate',
        'person_profile.birthDatePrecision',
        'person_profile.deathDatePrecision',
      ])
      .where('person.ownerId', '=', ownerId)
      .where('person.personGroupId', 'in', personGroupIds)
      .execute();
  }

  async lockOwnerFaceWrites(ownerId: string): Promise<void> {
    await sql`SELECT pg_advisory_xact_lock(hashtextextended(${`partner-person-owner:v1:${ownerId.toLowerCase()}`},0))`.execute(
      this.db,
    );
    await this.lockFaceFolders(ownerId);
  }

  async lockFaceFolders(ownerId: string): Promise<void> {
    await sql`SELECT pg_advisory_xact_lock(hashtextextended(${`face-folder:v1:${ownerId.toLowerCase()}`},0))`.execute(
      this.db,
    );
  }

  async lockFaceFoldersShared(ownerId: string): Promise<void> {
    await sql`SELECT pg_advisory_xact_lock_shared(hashtextextended(${`face-folder:v1:${ownerId.toLowerCase()}`},0))`.execute(
      this.db,
    );
  }

  private get exclusionDb() {
    return this.db.withTables<FaceFolderExclusionTables>();
  }

  @GenerateSql({ params: [DummyValue.UUID] })
  getFaceFolderExclusions(ownerId: string) {
    return this.exclusionDb
      .selectFrom('face_folder_exclusion')
      .select(['id', 'pathPrefix', 'createdAt'])
      .where('ownerId', '=', ownerId)
      .orderBy('pathPrefix')
      .execute();
  }

  async createFaceFolderExclusion(ownerId: string, pathPrefix: string) {
    const created = await this.exclusionDb
      .insertInto('face_folder_exclusion')
      .values({ ownerId, pathPrefix })
      .onConflict((oc) => oc.columns(['ownerId', 'pathPrefix']).doNothing())
      .returning(['id', 'pathPrefix', 'createdAt'])
      .executeTakeFirst();
    return (
      created ??
      this.exclusionDb
        .selectFrom('face_folder_exclusion')
        .select(['id', 'pathPrefix', 'createdAt'])
        .where('ownerId', '=', ownerId)
        .where('pathPrefix', '=', pathPrefix)
        .executeTakeFirstOrThrow()
    );
  }

  async deleteFaceFolderExclusion(ownerId: string, id: string) {
    return this.exclusionDb
      .deleteFrom('face_folder_exclusion')
      .where('id', '=', id)
      .where('ownerId', '=', ownerId)
      .returning(['id', 'pathPrefix', 'createdAt'])
      .executeTakeFirst();
  }

  @GenerateSql({ params: [DummyValue.UUID, '/photos/scans/'] })
  async getFaceFolderPreview(ownerId: string, pathPrefix: string) {
    return this.db
      .selectFrom('asset')
      .leftJoin('asset_face', (join) =>
        join.onRef('asset_face.assetId', '=', 'asset.id').on('asset_face.deletedAt', 'is', null),
      )
      .select([
        sql<number>`count(distinct asset.id)::int`.as('assetCount'),
        sql<number>`(count(asset_face.id) filter (where ${faceIsUnconfirmed}))::int`.as('removableFaceCount'),
        sql<number>`(count(asset_face.id) filter (where not ${faceIsUnconfirmed}))::int`.as('keptFaceCount'),
      ])
      .where('asset.ownerId', '=', ownerId)
      .where(inFaceFolder(pathPrefix))
      .executeTakeFirstOrThrow();
  }

  async removeUnconfirmedFolderFaces(ownerId: string, pathPrefix: string) {
    const inFolder = sql<boolean>`asset."ownerId" = ${ownerId} and ${inFaceFolder(pathPrefix)}
      and asset_face."deletedAt" is null and ${faceIsUnconfirmed}`;
    const featured = await this.db
      .selectFrom('person')
      .innerJoin('asset_face', 'asset_face.id', 'person.faceAssetId')
      .innerJoin('asset', 'asset.id', 'asset_face.assetId')
      .select(['person.ownerId', 'person.personGroupId'])
      .where(inFolder)
      .execute();
    const removed = await this.db
      .deleteFrom('asset_face')
      .using('asset')
      .whereRef('asset_face.assetId', '=', 'asset.id')
      .where(inFolder)
      .returning('asset_face.assetId')
      .execute();
    return {
      faceCount: removed.length,
      assetIds: [...new Set(removed.map(({ assetId }) => assetId))],
      featured,
    };
  }

  @GenerateSql({ params: [DummyValue.UUID] })
  async markFaceFolderExcludedDetected(ownerId?: string): Promise<number> {
    const result = await this.db
      .updateTable('asset_job_status')
      .from('asset')
      .set({ facesRecognizedAt: sql`now()` })
      .whereRef('asset_job_status.assetId', '=', 'asset.id')
      .where('asset_job_status.facesRecognizedAt', 'is', null)
      .$if(ownerId !== undefined, (qb) => qb.where('asset.ownerId', '=', ownerId!))
      .where(faceFolderExcluded())
      .executeTakeFirst();
    return Number(result.numUpdatedRows ?? 0);
  }

  @GenerateSql({ params: [DummyValue.UUID, '/photos/scans/'] })
  async resetFaceFolderDetected(ownerId: string, pathPrefix: string): Promise<number> {
    const result = await this.db
      .updateTable('asset_job_status')
      .from('asset')
      .set({ facesRecognizedAt: null })
      .whereRef('asset_job_status.assetId', '=', 'asset.id')
      .where('asset.ownerId', '=', ownerId)
      .where(inFaceFolder(pathPrefix))
      .where(sql<boolean>`not ${faceFolderExcluded()}`)
      .where(libraryScopePredicate(LibraryScope.Personal))
      .executeTakeFirst();
    return Number(result.numUpdatedRows ?? 0);
  }

  async getFaceFolderExcludedAssetIds(assetIds: string[]): Promise<Set<string>> {
    if (assetIds.length === 0) {
      return new Set();
    }
    const rows = await this.db
      .selectFrom('asset')
      .select('asset.id')
      .where('asset.id', '=', anyUuid(assetIds))
      .where(faceFolderExcluded())
      .execute();
    return new Set(rows.map(({ id }) => id));
  }
}
