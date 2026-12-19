import { Injectable } from '@nestjs/common';
import AsyncLock from 'async-lock';
import { type ExpressionBuilder, type Insertable, type Kysely, type Updateable, sql } from 'kysely';
import { jsonObjectFrom } from 'kysely/helpers/postgres';
import { InjectKysely } from 'nestjs-kysely';
import { validate as isUuid } from 'uuid';
import type { FaceFolderExclusionTables } from 'src/schema/tables/face-folder-exclusion.table.js';
import type { VideoUnderstandingTables } from 'src/schema/tables/video-understanding.table.js';
import type { LifeDatePrecision } from 'src/utils/date.js';
import type { HiddenContentQueryOptions } from 'src/utils/hidden-content.js';
import type { PersonRelationshipEdge } from 'src/utils/person-relationship.js';
import { AssetFace } from 'src/database.js';
import { Chunked, ChunkedArray, DummyValue, GenerateSql } from 'src/decorators.js';
import { AssetFileType, AssetType, AssetVisibility, LibraryScope, SourceType, UserMetadataKey } from 'src/enum.js';
import { publicationDatabase, publicationTransaction } from 'src/queue/transaction.js';
import { uuidV7Floor } from 'src/repositories/album-summary.repository.js';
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
import { FACE_MIN_FRAME_SHARE, FACE_SIDEWAYS_RATIO } from 'src/utils/face-quality.js';
import { libraryScopePredicate } from 'src/utils/library-scope.js';
import { effectiveVisibility, revealedLockScope } from 'src/utils/locked.js';
import { type PaginationOptions, paginationHelper } from 'src/utils/pagination.js';
import { archivedAllowedInPeople, isPeopleVisible, peopleIncludeArchived } from 'src/utils/people-visibility.js';
import { personViewerKey } from 'src/utils/person-summary.js';

// FL-1383: a face's box as a main photo (see `face-quality.ts` for the measurements behind the numbers).
const faceBoxWidth = sql<number>`(asset_face."boundingBoxX2" - asset_face."boundingBoxX1")`;
const faceBoxHeight = sql<number>`(asset_face."boundingBoxY2" - asset_face."boundingBoxY1")`;
const faceLooksSidewaysSql = sql<boolean>`(${faceBoxWidth} > ${sql.lit(FACE_SIDEWAYS_RATIO)} * ${faceBoxHeight})`;
/** The face's longer side as a share of the frame's longer side. */
const faceFrameShare = sql<number>`(greatest(${faceBoxWidth}, ${faceBoxHeight})::float8 / greatest(asset_face."imageWidth", asset_face."imageHeight", 1))`;
/** FL-1385: a candidate the owner has not answered, or answered "later" long enough ago. */
const splitCandidateIsOpen = sql<boolean>`(person_split_candidate."dismissedUntil" is null or person_split_candidate."dismissedUntil" < now())`;
/** FL-874: the categories the row's owner put the row's person in (always the person's own owner's). */
const personCategoryIds = sql<string[]>`array(
  select "person_category_member"."categoryId"::text
  from "person_category_member"
  where "person_category_member"."ownerId" = "person"."ownerId"
    and "person_category_member"."personId" = "person"."personGroupId"
  order by "person_category_member"."categoryId"
)`;
/** FL-1384: how many of a person's faces their centre is read from when people are compared. */
const MERGE_CENTRE_FACES = 10;
/**
 * FL-934: a face no one confirmed, so leaving its folder out of face recognition removes it: found by machine
 * learning, never moved or decided about by a person (FL-57), and not on a person the photo's owner named.
 * Expects `asset_face` joined to its `asset`.
 */
const faceIsUnconfirmed = sql<boolean>`(
  asset_face."sourceType" = ${sql.lit(SourceType.MachineLearning)}
  and asset_face."correctedAt" is null
  and not exists (
    select 1 from person named
    where named."ownerId" = asset."ownerId" and named."personGroupId" = asset_face."personGroupId" and named.name <> ''
  )
)`;
/** Sideways, cut off by the frame, or tiny. */
const faceIsPoorMainPhoto = sql<boolean>`(
  ${faceLooksSidewaysSql}
  or asset_face."boundingBoxX1" <= 0
  or asset_face."boundingBoxY1" <= 0
  or asset_face."boundingBoxX2" >= asset_face."imageWidth" - 1
  or asset_face."boundingBoxY2" >= asset_face."imageHeight" - 1
  or ${faceFrameShare} < ${sql.lit(FACE_MIN_FRAME_SHARE)}
)`;

export type PeopleSort = 'name' | 'count' | 'recent';
export interface PersonSearchOptions extends HiddenContentQueryOptions {
  withHidden: boolean;
  closestFaceAssetId?: string;
  /** FL-1789: only people whose name contains this, whatever the case */
  name?: string;
  /** FL-1789: the People grid's sorts; without one, the order the list always had */
  sort?: PeopleSort;
}
export interface PersonNameSearchOptions extends HiddenContentQueryOptions {
  withHidden?: boolean;
  /** FL-941: also match the owner's own notes about the person (the People search box only) */
  matchNotes?: boolean;
}
/** FL-864, FL-941: what `person_profile` holds about one of an owner's people. */
export type PersonProfile = {
  deathDate: Date | string | null;
  notes: string | null;
  /** FL-1814: null is the exact day */
  birthDatePrecision?: LifeDatePrecision | null;
  deathDatePrecision?: LifeDatePrecision | null;
};
/** `\`, `%` and `_` stand for themselves in an ILIKE pattern. */
/** FL-1789: a summary is counted again after this long whatever was seen, for rules that change no photo. */
const SUMMARY_MAX_AGE_MS = 24 * 60 * 60 * 1000;
/**
 * A change committed after a count started can carry an earlier time; look back far enough to catch it.
 * Above the 10-minute job deadline (`FRAMELEAF_JOB_DEADLINE_MS`), so a job's own writes are always caught.
 */
const SUMMARY_CHANGE_MARGIN_MS = 20 * 60 * 1000;
/** Past this many changes of one kind for the owner the summaries are simply counted again. */
const SUMMARY_CHANGES_CAP = 10_000;
/** At most this many server-wide changes of one kind are read to find the owner's; past it, count again. */
const SUMMARY_SCAN_CAP = 50_000;
/** What decides which photos count for a person: the read's options without what only shapes the list. */
const privacyOf = (options: Partial<PersonSearchOptions> = {}): HiddenContentQueryOptions => {
  const { withHidden: _withHidden, closestFaceAssetId: _closest, name: _name, sort: _sort, ...privacy } = options;
  return privacy;
};
const escapeLike = (value: string) => value.replaceAll(/[\\%_]/g, (character) => `\\${character}`);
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
  /**
   * FL-57: a person's explicit decision (a merge or a split), not recognition: stamps `correctedAt`,
   * which keeps these faces out of a forced recognition rebuild.
   */
  corrected?: boolean;
  /**
   * FL-57: recognition's own assignment. Only a face that is still unassigned and carries no explicit
   * decision is moved, so a recognition job started before a correction can never overwrite it.
   */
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
/**
 * FL-57: an owner's answer to a merge suggestion they did not accept. `different` never suggests the
 * pair again, `later` skips it for 30 days, and `ignore` stops suggesting the person with anyone
 * (stored as the person paired with itself).
 */
export type PersonMergeVerdict = 'different' | 'later' | 'ignore';
/**
 * FL-57: the kinds of manual face decisions kept in `public.face_correction`. `box-move` is
 * written by the FL-38 face editor when it moves a face box.
 */
export type FaceCorrectionAction =
  | 'reassign'
  | 'new-person'
  | 'unassign'
  | 'remove'
  | 'merge'
  | 'box-move'
  /** FL-326: a partner's person auto-merged into one of the owner's people by face similarity. */
  | 'partner-merge';
/**
 * One manual face decision to record (FL-57). For a face decision (`faceId` set), the asset, the
 * original's checksum and the face box (normalized to 0..1) are read from the face row as it is when
 * the entry is written, so record the decision after the change was made.
 */
export interface FaceCorrectionInput {
  /** The account whose people and history it belongs to. */
  ownerId: string;
  /** Who made it. */
  actorId: string;
  action: FaceCorrectionAction;
  faceId?: string | null;
  fromPersonId?: string | null;
  toPersonId?: string | null;
  /** The names at the time, shown when a person no longer exists (e.g. merged away). */
  fromPersonName?: string | null;
  toPersonName?: string | null;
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
/** A face that stands for a person in a merge suggestion (FL-57): on the viewer's own, visible media. */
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
const FACE_CORRECTION_COLUMNS =
  sql.raw(`id, "ownerId", "actorId", action, "faceId", "assetId", "assetChecksum", "boxX1", "boxY1", "boxX2", "boxY2",
   "fromPersonId", "toPersonId", "fromPersonName", "toPersonName", "createdAt", "undoneAt"`);
export type GetFacesOptions = WithPersonOptions & {
  isVisible?: boolean;
  /** FL-38: also return faces the owner hid (soft-deleted, `deletedAt` set). */
  withHidden?: boolean;
};
/** FL-38: a face box in pixels of an image of `imageWidth` x `imageHeight`. */
export type FaceBoxPixels = {
  imageWidth: number;
  imageHeight: number;
  boundingBoxX1: number;
  boundingBoxY1: number;
  boundingBoxX2: number;
  boundingBoxY2: number;
};
/**
 * FL-38: one revision-checked correction of a face. `personGroupId: null` unassigns it, a box
 * moves or resizes it (in original-image pixels) and `hidden` hides or restores it.
 */
export type FaceCorrectionChange = {
  personGroupId?: string | null;
  box?: FaceBoxPixels;
  hidden?: boolean;
};
/** a person is identified by its owner and the group it belongs to */
export type PersonId = {
  ownerId: string;
  personGroupId: string;
};
/** FL-326: a recipient's mapping of a partner's person onto one of their own (`partner_person_link`). */
export type PartnerPersonLink = {
  ownerId: string;
  sourcePersonGroupId: string;
  personGroupId: string;
  /** `merged`: an existing person matched by face similarity; `created`: a new person made for it. */
  kind: 'created' | 'merged';
  partnerSharedById: string;
  /** The auto-merge's correction history entry, for `merged`. */
  correctionId: string | null;
};
/** FL-326: a face a partner copy carries over. */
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
  /** whose version of the person to select */
  viewingUserId: string;
};
const withPerson = ({ viewingUserId }: WithPersonOptions) => {
  return (eb: ExpressionBuilder<DB, 'asset_face'>) =>
    jsonObjectFrom(
      eb
        .selectFrom('person')
        .selectAll('person')
        .whereRef('person.personGroupId', '=', 'asset_face.personGroupId')
        .where('person.ownerId', '=', viewingUserId),
    ).as('person');
};
const withFaceSearch = (eb: ExpressionBuilder<DB, 'asset_face'>) => {
  return jsonObjectFrom(
    eb.selectFrom('face_search').selectAll('face_search').whereRef('face_search.faceId', '=', 'asset_face.id'),
  ).as('faceSearch');
};
@Injectable()
export class PersonRepository {
  private readonly summaryLock = new AsyncLock();
  constructor(
    @InjectKysely()
    private db: Kysely<DB>,
  ) {
    this.db = publicationDatabase(this.db);
  }
  /**
   * Copy, merge and undo serialize recipient mappings through their face writes; no I/O inside.
   * FL-1530: this lock is a queue (a run of merges, a partner library being copied), so a waiter takes its
   * turn for up to a minute instead of failing at the pool's 5 s lock_timeout; the writes keep the pool limit.
   */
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
  }: UpdateFacesData): Promise<number> {
    const result = await this.db
      .updateTable('asset_face')
      .from('asset')
      .whereRef('asset_face.assetId', '=', 'asset.id')
      .set(
        corrected
          ? { personGroupId: newPersonGroupId, correctedAt: sql`clock_timestamp()` }
          : { personGroupId: newPersonGroupId },
      )
      .$if(!!oldPersonGroupId, (qb) => qb.where('asset_face.personGroupId', '=', oldPersonGroupId!))
      .$if(!!faceIds, (qb) => qb.where('asset_face.id', 'in', faceIds!))
      .$if(!!ownerId, (qb) => qb.where('asset.ownerId', '=', ownerId!))
      .$if(!!onlyUndecided, (qb) =>
        qb.where('asset_face.personGroupId', 'is', null).where('asset_face.correctedAt', 'is', null),
      )
      .executeTakeFirst();
    if (oldPersonGroupId && !faceIds && !onlyUndecided) {
      // FL-1022: a whole person moving takes their faces in videos along (typed outside DB, so plain SQL)
      await sql`with noted as (${noteTimelineChange})
        update video_face set "personGroupId" = ${newPersonGroupId}::uuid
        from asset
        where asset.id = video_face."assetId"
          and video_face."personGroupId" = ${oldPersonGroupId}::uuid
          ${ownerId ? sql`and asset."ownerId" = ${ownerId}::uuid` : sql``}`.execute(this.db);
    }
    return Number(result.numUpdatedRows ?? 0);
  }
  /**
   * Takes recognition's assignments off faces before a forced recognition rebuild. FL-57: a face with
   * an explicit decision (`correctedAt`: moved, split or merged by a person) keeps its person, so a
   * rebuild re-clusters only what recognition decided on its own.
   */
  @GenerateSql({ params: [{ sourceType: SourceType.MachineLearning, clusterGroupId: DummyValue.UUID }] })
  async unassignFaces({ sourceType, clusterGroupId }: UnassignFacesOptions): Promise<void> {
    await this.db
      .updateTable('asset_face')
      // FL-57: a face with an explicit decision keeps it, even through a forced rebuild (this
      // supersedes FL-38's reset of corrections on a forced re-run)
      .set({ personGroupId: null })
      .from('asset')
      .whereRef('asset_face.assetId', '=', 'asset.id')
      .where('asset_face.sourceType', '=', sourceType)
      .where('asset_face.correctedAt', 'is', null)
      .$if(!!clusterGroupId, (qb) =>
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
      .$if(!!ownerId, (qb) => qb.where('ownerId', '=', ownerId!))
      .where('person.personGroupId', 'in', personGroupIds)
      .returning(['personGroupId', 'ownerId', 'thumbnailPath'])
      .execute();
    // FL-864, FL-941: a deleted person's date of passing and notes go with them, so a person later made again
    // in the same group starts without them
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
    const result = await this.db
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
      .executeTakeFirst();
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
  /**
   * Removes every face of a source before a forced detection rebuild. FL-57: a face carrying an
   * explicit decision (moved to someone, or "not a face of anyone") stays, so the decision survives the
   * rebuild; the new detection matches it by overlap instead of adding a duplicate. A decision anchored
   * to an original that has since been replaced (another checksum) no longer protects its face.
   */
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
      .$if(!!options.personGroupId, (qb) => qb.where('asset_face.personGroupId', '=', options.personGroupId!))
      .$if(!!options.sourceType, (qb) => qb.where('asset_face.sourceType', '=', options.sourceType!))
      .$if(!!options.assetId, (qb) => qb.where('asset_face.assetId', '=', options.assetId!))
      .$if(!!options.clusterGroupId, (qb) =>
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
            // FL-795: an archived face only when the owner includes archived photos in People, or when it
            // is already the person's featured face (one picked by hand stays)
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
      .$if(!!options.ownerId, (qb) => qb.where('person.ownerId', '=', options.ownerId!))
      .$if(options.thumbnailPath !== undefined, (qb) => qb.where('person.thumbnailPath', '=', options.thumbnailPath!))
      .$if(options.faceAssetId === null, (qb) => qb.where('person.faceAssetId', 'is', null))
      .$if(!!options.faceAssetId, (qb) => qb.where('person.faceAssetId', '=', options.faceAssetId!))
      .$if(options.isHidden !== undefined, (qb) => qb.where('person.isHidden', '=', options.isHidden!))
      .stream();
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
  /**
   * FL-1789: brings the stored summaries of this viewer variant up to date and returns their key. With
   * nothing changed since they were counted this is a few small reads; otherwise the owner's people are
   * counted again, once, and every page read with the returned key uses that count.
   *
   * A change is any write that can alter which of the owner's photos count for a person: a face or a
   * photo with faces (visibility, trash, Lock and NSFW are on the photo row), a tag on a photo or a tag
   * moved (Locked tag rules), a pet observation (Locked pet rules), or a deletion of any of these. They
   * are read from `checkedFrom`, which lies `SUMMARY_CHANGE_MARGIN_MS` before the count, because a change
   * committed after the count can carry an earlier time; the digest kept with the state tells a later
   * read whether that window holds anything it did not hold then.
   * ponytail: a transaction that writes one of these and commits more than `SUMMARY_CHANGE_MARGIN_MS`
   * later is missed until the next change or the daily recount (`SUMMARY_MAX_AGE_MS`). Jobs are cut off
   * after 10 minutes, so the margin is set above that; a per-owner counter kept by triggers on every one
   * of those tables would remove the ceiling.
   * ponytail: any change counts every person of the owner again (one aggregation, what one page cost
   * before). Count only the people a change touched if imports make this too slow; that needs the person
   * a moved face left, which no column records today.
   */
  @GenerateSql({ params: [DummyValue.UUID] })
  async syncSummaries(userId: string, options: HiddenContentQueryOptions = {}): Promise<string> {
    const { includeArchived } = await this.db
      .selectNoFrom(peopleIncludeArchived(userId).as('includeArchived'))
      .executeTakeFirstOrThrow();
    const viewerKey = personViewerKey(options, includeArchived);
    const state = await this.getSummaryState(userId, viewerKey);
    const startedAt = new Date();
    if (state && startedAt.getTime() - new Date(state.computedAt).getTime() < SUMMARY_MAX_AGE_MS) {
      const checkedFrom = new Date(state.checkedFrom);
      const token = await this.peopleChangeToken(userId, checkedFrom);
      if (token !== null && token === state.changeToken) {
        // nothing new: once the window has grown, it starts again a margin back from now, so a quiet
        // library is not read further and further back on every visit
        if (startedAt.getTime() - checkedFrom.getTime() > 2 * SUMMARY_CHANGE_MARGIN_MS) {
          const nextFrom = new Date(startedAt.getTime() - SUMMARY_CHANGE_MARGIN_MS);
          const nextToken = await this.peopleChangeToken(userId, nextFrom);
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
    // FL-1845: reads of this process wait here, not on a database connection each: the first one to wait counts for all.
    await this.summaryLock.acquire(`${userId}:${viewerKey}`, () =>
      this.countSummaries(userId, viewerKey, options, startedAt),
    );
    return viewerKey;
  }
  private getSummaryState(userId: string, viewerKey: string, db: Kysely<DB> = this.db) {
    return db
      .selectFrom('person_summary_state')
      .select(['computedAt', 'checkedFrom', 'changeToken'])
      .where('ownerId', '=', userId)
      .where('viewerKey', '=', viewerKey)
      .executeTakeFirst();
  }
  /**
   * FL-1789: counts the owner's people again for one viewer variant. One transaction under a lock per
   * variant: two reads that both found a change count once, and nobody reads rows from two counts.
   */
  private async countSummaries(userId: string, viewerKey: string, options: HiddenContentQueryOptions, startedAt: Date) {
    await this.db.transaction().execute(async (tx) => {
      // FL-1845: a large library takes longer to count than the pool's 5 s lock_timeout, so waiting reads failed.
      // At most one read of each process waits here.
      await sql`SET LOCAL lock_timeout = '20s'`.execute(tx);
      await sql`SELECT pg_advisory_xact_lock(hashtextextended(${`person-summary:${userId}:${viewerKey}`}, 0))`.execute(
        tx,
      );
      await sql`SET LOCAL lock_timeout TO DEFAULT`.execute(tx);
      const current = await this.getSummaryState(userId, viewerKey, tx);
      if (current && new Date(current.computedAt).getTime() >= startedAt.getTime()) {
        // counted by another read while this one waited
        return;
      }
      if (current && startedAt.getTime() - new Date(current.computedAt).getTime() < SUMMARY_MAX_AGE_MS) {
        // FL-1845: a count that began before this read is still right when nothing has changed since
        const token = await this.peopleChangeToken(userId, new Date(current.checkedFrom), tx);
        if (token !== null && token === current.changeToken) return;
      }
      const computedAt = new Date();
      const checkedFrom = new Date(computedAt.getTime() - SUMMARY_CHANGE_MARGIN_MS);
      // read before the people are counted: a change that lands in between is counted, and its absence
      // from this digest only means one more count on the next read
      const changeToken = await this.peopleChangeToken(userId, checkedFrom, tx);
      await tx.deleteFrom('person_summary').where('ownerId', '=', userId).where('viewerKey', '=', viewerKey).execute();
      await tx
        .insertInto('person_summary')
        .columns(['ownerId', 'viewerKey', 'personGroupId', 'assetCount', 'faceCount', 'lastSeenAt'])
        .expression(
          tx
            .selectFrom('person')
            .innerJoin('asset_face', 'asset_face.personGroupId', 'person.personGroupId')
            .innerJoin('asset', (join) =>
              join
                .onRef('asset_face.assetId', '=', 'asset.id')
                .onRef('asset.ownerId', '=', 'person.ownerId')
                // FL-795: archived photos too when the viewer includes them in People
                .on(isPeopleVisible(userId, 'asset', options.revealLockedOwnerId))
                .on('asset.deletedAt', 'is', null),
            )
            // FL-37: only what the grid would show counts (timeline-visible, or archived when the viewer
            // includes those; not deleted, not locked, not hidden by the viewer's rules)
            .$call((qb) => withHiddenContentFilter(qb, options))
            .where('person.ownerId', '=', userId)
            .where(libraryScopePredicate(LibraryScope.Personal))
            .where('asset_face.deletedAt', 'is', null)
            .where('asset_face.isVisible', 'is', true)
            .groupBy(['person.ownerId', 'person.personGroupId'])
            .select((eb) => [
              'person.ownerId',
              sql<string>`${viewerKey}`.as('viewerKey'),
              'person.personGroupId',
              eb.fn.count<number>('asset_face.assetId').distinct().as('assetCount'),
              eb.fn.count<number>('asset_face.assetId').as('faceCount'),
              eb.fn.max('asset.fileCreatedAt').as('lastSeenAt'),
            ]),
        )
        .execute();
      // FL-1022: someone only seen in videos is counted by those videos
      await tx
        .insertInto('person_summary')
        .columns(['ownerId', 'viewerKey', 'personGroupId', 'assetCount', 'faceCount', 'lastSeenAt'])
        .expression(
          this.facesInVideos(userId, options, tx)
            .innerJoin('person', (join) =>
              join
                .onRef('person.personGroupId', '=', 'video_face.personGroupId')
                .onRef('person.ownerId', '=', 'asset.ownerId'),
            )
            .where(
              sql<boolean>`not exists (
                select 1 from person_summary counted
                where counted."ownerId" = "person"."ownerId" and counted."viewerKey" = ${viewerKey}
                  and counted."personGroupId" = "person"."personGroupId"
              )`,
            )
            .groupBy(['person.ownerId', 'person.personGroupId'])
            .select((eb) => [
              'person.ownerId',
              sql<string>`${viewerKey}`.as('viewerKey'),
              'person.personGroupId',
              eb.fn.count<number>('video_face.assetId').distinct().as('assetCount'),
              eb.fn.count<number>('video_face.assetId').as('faceCount'),
              eb.fn.max('asset.fileCreatedAt').as('lastSeenAt'),
            ]),
        )
        .execute();
      await tx
        .insertInto('person_summary_state')
        .values({ ownerId: userId, viewerKey, computedAt, checkedFrom, changeToken })
        .onConflict((oc) => oc.columns(['ownerId', 'viewerKey']).doUpdateSet({ computedAt, checkedFrom, changeToken }))
        .execute();
    });
  }
  /** FL-1022: the faces found reading the owner's videos, in the videos this viewer sees (`video_face` is typed outside DB). */
  private facesInVideos(userId: string, options: HiddenContentQueryOptions, db: Kysely<DB> = this.db) {
    return (db as unknown as Kysely<Pick<DB, 'asset' | 'person'> & VideoUnderstandingTables>)
      .selectFrom('video_face')
      .innerJoin('asset', (join) =>
        join
          .onRef('asset.id', '=', 'video_face.assetId')
          .on(isPeopleVisible(userId, 'asset', options.revealLockedOwnerId))
          .on('asset.deletedAt', 'is', null),
      )
      .where('asset.ownerId', '=', userId)
      .where(libraryScopePredicate(LibraryScope.Personal))
      .$call((qb) => withHiddenContentFilter(qb, options));
  }
  /**
   * FL-1022: counts the owner's people again on the next read. Naming a face in a video writes nothing
   * `peopleChangeToken` looks at.
   */
  @GenerateSql({ params: [DummyValue.UUID] })
  async forgetSummaries(userId: string): Promise<void> {
    await this.db.deleteFrom('person_summary_state').where('ownerId', '=', userId).execute();
  }
  /** FL-1022: the owner's videos this person was found in. */
  @GenerateSql({ params: [DummyValue.UUID, DummyValue.UUID] })
  async getVideoIdsForPerson(userId: string, personGroupId: string): Promise<string[]> {
    const { rows } = await sql<{ assetId: string }>`
      select distinct video_face."assetId" from video_face
      inner join asset on asset.id = video_face."assetId"
      where video_face."personGroupId" = ${personGroupId}::uuid and asset."ownerId" = ${userId}::uuid`.execute(this.db);
    return rows.map(({ assetId }) => assetId);
  }
  /**
   * FL-1789: a digest of this owner's changes written since `from` (see `syncSummaries` for what counts):
   * the change ids of the rows and the ids of the deletions. A face moved again has a new change id, so
   * the digest differs even when the number of changes does not. Null when there are too many to compare:
   * more than `SUMMARY_CHANGES_CAP` of one kind for the owner, or more than `SUMMARY_SCAN_CAP` of one kind
   * on the whole server (those change ids are not kept per owner, so others' writes are read too).
   */
  private async peopleChangeToken(userId: string, from: Date, db: Kysely<DB> = this.db): Promise<string | null> {
    const updateId = uuidV7Floor(from);
    const cap = sql.lit(SUMMARY_CHANGES_CAP);
    const scan = sql.lit(SUMMARY_SCAN_CAP);
    const { rows } = await sql<{ token: string; most: number; scanned: number }>`
      with
        recent_face as materialized (
          select "updateId", "assetId" from asset_face where "updateId" >= ${updateId}::uuid order by "updateId" limit ${scan}
        ),
        recent_asset as materialized (
          select id, "updateId", "ownerId" from asset where "updateId" >= ${updateId}::uuid order by "updateId" limit ${scan}
        ),
        gone_face as materialized (
          select id, "assetId" from asset_face_audit where "deletedAt" >= ${from} order by "deletedAt" limit ${scan}
        ),
        recent_tag_asset as materialized (
          select "updateId", "tagId" from tag_asset where "updateId" >= ${updateId}::uuid order by "updateId" limit ${scan}
        ),
        recent_pet as materialized (
          select "updateId", "assetId" from pet_observation where "updateId" >= ${updateId}::uuid order by "updateId" limit ${scan}
        ),
        kinds as (
          (select 1 as kind, recent_face."updateId" as id from recent_face
            inner join asset on asset.id = recent_face."assetId" where asset."ownerId" = ${userId} limit ${cap})
          union all
          (select 2, recent_asset."updateId" from recent_asset
            where recent_asset."ownerId" = ${userId}
              and (exists (select 1 from asset_face where asset_face."assetId" = recent_asset.id)
                or exists (select 1 from video_face where video_face."assetId" = recent_asset.id))
            limit ${cap})
          union all
          (select 3, asset_audit.id from asset_audit
            where asset_audit."ownerId" = ${userId} and asset_audit."deletedAt" >= ${from} limit ${cap})
          union all
          (select 4, gone_face.id from gone_face
            inner join asset on asset.id = gone_face."assetId" where asset."ownerId" = ${userId} limit ${cap})
          union all
          (select 5, recent_tag_asset."updateId" from recent_tag_asset
            inner join tag on tag.id = recent_tag_asset."tagId" where tag."userId" = ${userId} limit ${cap})
          union all
          (select 6, tag_asset_audit.id from tag_asset_audit
            where tag_asset_audit."userId" = ${userId} and tag_asset_audit."deletedAt" >= ${from} limit ${cap})
          union all
          (select 7, tag."updateId" from tag
            where tag."userId" = ${userId} and tag."updateId" >= ${updateId}::uuid limit ${cap})
          union all
          (select 8, tag_audit.id from tag_audit
            where tag_audit."userId" = ${userId} and tag_audit."deletedAt" >= ${from} limit ${cap})
          union all
          (select 9, recent_pet."updateId" from recent_pet
            inner join asset on asset.id = recent_pet."assetId" where asset."ownerId" = ${userId} limit ${cap})
          union all
          (select 10, pet_observation_audit.id from pet_observation_audit
            where pet_observation_audit."ownerId" = ${userId} and pet_observation_audit."deletedAt" >= ${from} limit ${cap})
        ),
        counted as (select kind, id, count(*) over (partition by kind) as of_kind from kinds)
      select
        (select md5(coalesce(string_agg(counted.id::text, ',' order by counted.kind, counted.id), '')) from counted) as token,
        (select coalesce(max(counted.of_kind), 0)::integer from counted) as most,
        greatest(
          (select count(*) from recent_face), (select count(*) from recent_asset), (select count(*) from gone_face),
          (select count(*) from recent_tag_asset), (select count(*) from recent_pet)
        )::integer as scanned
    `.execute(db);
    const { token, most, scanned } = rows[0];
    return most >= SUMMARY_CHANGES_CAP || scanned >= SUMMARY_SCAN_CAP ? null : token;
  }
  /** FL-1789: summaries of viewer variants not counted for a long time (a variant in use is counted daily). */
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
  /**
   * FL-1789: the people a list shows, from the stored summaries: named people, and unnamed ones with at
   * least the viewer's "minimum faces". No face is read here.
   */
  private listedPeople(userId: string, viewerKey: string, options?: PersonSearchOptions) {
    const name = options?.name?.trim();
    return (
      this.db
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
        // FL-1814: accents ignored, as the name search the pickers used before ("zoe" finds "Zoë")
        .$if(!!name, (qb) =>
          qb.where(sql<boolean>`f_unaccent("person"."name") ilike ('%' || f_unaccent(${escapeLike(name!)}) || '%')`),
        )
        .$if(!options?.withHidden, (qb) => qb.where('person.isHidden', '=', false))
        .$if(!!options?.closestFaceAssetId, (qb) =>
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
        // the People grid's sorts (`sortPeopleForGrid` on the web): Photo count and Recently seen fall back
        // to Name on a tie, and Name keeps unnamed people last
        .$if(!options?.closestFaceAssetId && options?.sort === 'count', (qb) =>
          qb.orderBy('person_summary.assetCount', 'desc'),
        )
        .$if(!options?.closestFaceAssetId && options?.sort === 'recent', (qb) =>
          qb.orderBy('person_summary.lastSeenAt', (om) => om.desc().nullsLast()),
        )
        .$if(!options?.closestFaceAssetId && !!options?.sort, (qb) =>
          qb
            .orderBy(sql`NULLIF(btrim(person.name), '') is null`, 'asc')
            .orderBy(sql`person.name collate "und-x-icu"`, 'asc'),
        )
        // a last word on the order, so a person is never on two pages or on none
        .orderBy('person.personGroupId')
    );
  }
  @GenerateSql({ params: [{ take: 1, skip: 0 }, DummyValue.UUID] })
  async getAllForUser(
    pagination: PaginationOptions,
    userId: string,
    options?: PersonSearchOptions,
    // FL-1789: the key a `syncSummaries` of this request returned; without it the summaries are brought up to date here
    syncedKey?: string,
  ) {
    const viewerKey = syncedKey ?? (await this.syncSummaries(userId, privacyOf(options)));
    const items = await this.listedPeople(userId, viewerKey, options)
      .selectAll('person')
      // FL-864, FL-941: the owner's date of passing and notes, read with the page rather than per person
      .leftJoin('person_profile', (join) =>
        join
          .onRef('person_profile.ownerId', '=', 'person.ownerId')
          .onRef('person_profile.personId', '=', 'person.personGroupId'),
      )
      .select([
        'person_profile.deathDate',
        'person_profile.notes',
        'person_profile.birthDatePrecision',
        'person_profile.deathDatePrecision',
      ])
      // FL-37: the People grid shows "N items" per card and sorts by photo count or by the most recent
      // capture; FL-874: the owner's categories for each person, read with the page rather than per person
      .select(['person_summary.assetCount', 'person_summary.lastSeenAt', personCategoryIds.as('categoryIds')])
      .offset(pagination.skip ?? 0)
      .limit(pagination.take + 1)
      .execute();
    return paginationHelper(items, pagination.take);
  }
  /** FL-1789: the same list for a picker or a filter's vocabulary: what a row needs to be drawn, no more. */
  @GenerateSql({ params: [{ take: 1, skip: 0 }, DummyValue.UUID] })
  async getPickerPage(
    pagination: PaginationOptions,
    userId: string,
    options?: PersonSearchOptions,
    // FL-1789: the key a `syncSummaries` of this request returned; without it the summaries are brought up to date here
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
    return (
      this.db
        .selectFrom('person')
        .selectAll('person')
        .leftJoin('asset_face', 'asset_face.personGroupId', 'person.personGroupId')
        .where('asset_face.deletedAt', 'is', null)
        .where((eb) => eb.or([eb('asset_face.isVisible', 'is', null), eb('asset_face.isVisible', '=', true)]))
        .having((eb) => eb.fn.count('asset_face.assetId'), '=', 0)
        // FL-1022: a person named from a video only has faces there
        .where(
          sql<boolean>`not exists (select 1 from video_face where video_face."personGroupId" = "person"."personGroupId")`,
        )
        .groupBy(['person.ownerId', 'person.personGroupId'])
        .execute()
    );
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
    // TODO return null instead of find or fail
    return this.db
      .selectFrom('asset_face')
      .selectAll('asset_face')
      .select(withPerson({ viewingUserId }))
      .where('asset_face.id', '=', id)
      .where('asset_face.deletedAt', 'is', null)
      .executeTakeFirstOrThrow();
  }
  /** FL-38: a face for a correction, including one its owner hid (so it can be shown again). */
  getFaceForCorrection(id: string, { viewingUserId }: WithPersonOptions) {
    return this.db
      .selectFrom('asset_face')
      .selectAll('asset_face')
      .select(withPerson({ viewingUserId }))
      .where('asset_face.id', '=', id)
      .executeTakeFirst();
  }
  /**
   * FL-38: applies a correction only while the face is still at `expectedRevision` (its
   * `updateId`, renewed by the `asset_face_updatedAt` trigger on every update), so a correction
   * made against an older face never overwrites a newer change. Returns the rows changed (0 when
   * the face moved on). Person and box changes stamp `correctedAt` like `reassignFace`; hiding or
   * showing a face does not, since it corrects neither identity nor position.
   */
  async correctFace(id: string, expectedRevision: string, { personGroupId, box, hidden }: FaceCorrectionChange) {
    const corrected = personGroupId !== undefined || box !== undefined;
    const result = await this.db
      .updateTable('asset_face')
      .set({
        ...(personGroupId !== undefined && { personGroupId }),
        // a box is drawn on the displayed image, so it is visible there by construction;
        // eye scores belong to the old box, so clear them to let eye scoring run again
        ...(box && { ...box, isVisible: true, eyesOpen: null, eyeSharpness: null, eyeScoreVersion: null }),
        ...(hidden !== undefined && { deletedAt: hidden ? sql<Date>`clock_timestamp()` : null }),
        ...(corrected && { correctedAt: sql<Date>`clock_timestamp()` }),
      })
      .where('asset_face.id', '=', id)
      .where('asset_face.updateId', '=', expectedRevision)
      .executeTakeFirst();
    return Number(result.numUpdatedRows);
  }
  /** FL-38: deletes (or soft-deletes) a face only while it is still at `expectedRevision`. */
  async deleteFaceAtRevision(
    id: string,
    expectedRevision: string,
    {
      force,
    }: {
      force: boolean;
    },
  ) {
    // a revision is opaque to clients: one that is not a face's `updateId` matches nothing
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
    // FL-57: stamps `correctedAt`, the explicit-decision marker that keeps a face a person moved
    // between people out of recognition rebuilds. The history itself is kept in
    // `public.face_correction` (`recordFaceCorrections`).
    const result = await this.db
      .updateTable('asset_face')
      .set({ personGroupId: newPersonGroupId, correctedAt: sql`clock_timestamp()` })
      .where('asset_face.id', '=', assetFaceId)
      .executeTakeFirst();
    return Number(result.numUpdatedRows);
  }
  /**
   * FL-809: the named people `viewerId` sees in an album, most often first. A person is the viewer's own
   * name for a face group, so a member sees the names they gave. Only Timeline and Archive items count:
   * never Locked (anyone's, whatever the session), trashed, or hidden by the viewer's privacy options.
   */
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

  @GenerateSql({ params: [{ ownerId: DummyValue.UUID, personGroupId: DummyValue.UUID }] })
  getByGroupId({ ownerId, personGroupId }: PersonId) {
    return this.db //
      .selectFrom('person')
      .selectAll('person')
      .where('person.personGroupId', '=', personGroupId)
      .where('person.ownerId', '=', ownerId)
      .executeTakeFirst();
  }
  /** FL-864, FL-941: the owner's date of passing and notes for one of their people, if any were kept. */
  @GenerateSql({ params: [{ ownerId: DummyValue.UUID, personGroupId: DummyValue.UUID }] })
  getProfile({ ownerId, personGroupId }: PersonId): Promise<PersonProfile | undefined> {
    return this.db
      .selectFrom('person_profile')
      .select([
        'person_profile.deathDate',
        'person_profile.notes',
        'person_profile.birthDatePrecision',
        'person_profile.deathDatePrecision',
      ])
      .where('person_profile.ownerId', '=', ownerId)
      .where('person_profile.personId', '=', personGroupId)
      .executeTakeFirst();
  }
  /** FL-864, FL-941: sets the given details of a person's profile, leaving the others as they are. */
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
      .returning([
        'person_profile.deathDate',
        'person_profile.notes',
        'person_profile.birthDatePrecision',
        'person_profile.deathDatePrecision',
      ])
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
      .select([
        'person_profile.deathDate',
        'person_profile.notes',
        'person_profile.birthDatePrecision',
        'person_profile.deathDatePrecision',
      ])
      .where('person.ownerId', '=', userId)
      .where((eb) =>
        options.matchNotes
          ? // FL-941: the owner's own notes match too; `person.ownerId` above keeps them to the owner's people
            eb.or([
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
          // FL-1022: or someone only seen in videos
          eb.exists(
            this.facesInVideos(userId, options)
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
    const result = await this.db
      .selectFrom('asset_face')
      .leftJoin('asset', (join) =>
        join
          .onRef('asset.id', '=', 'asset_face.assetId')
          // FL-795: the viewer's own choice decides whether archived photos count, partners' included
          .on(isPeopleVisible(userId, 'asset', options.revealLockedOwnerId))
          .on('asset.deletedAt', 'is', null)
          .on((eb) => eb.or([eb('asset.ownerId', '=', asUuid(userId)), inSharedAlbum(eb, userId)])),
      )
      .select((eb) => [
        eb.fn.count(eb.fn('distinct', ['asset.id'])).as('count'),
        // FL-37: the person page says "N photos · N videos" (PersonDetail.jsx:257-264)
        eb.fn
          .count(eb.fn('distinct', ['asset.id']))
          .filterWhere('asset.type', '=', sql.lit(AssetType.Image))
          .as('photos'),
        eb.fn
          .count(eb.fn('distinct', ['asset.id']))
          .filterWhere('asset.type', '=', sql.lit(AssetType.Video))
          .as('videos'),
      ])
      .$call((qb) => withHiddenContentFilter(qb, options))
      .where('asset_face.deletedAt', 'is', null)
      .where('asset_face.isVisible', 'is', true)
      .where('asset_face.personGroupId', '=', personGroupId)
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
                  // FL-1365: only the owner's own photos, as in the People list (getAllForUser)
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
  /**
   * FL-1789: how many of the owner's people have a photo this viewer may see, and how many of those are hidden,
   * as the people list counts them: from the stored summaries, beside each page.
   */
  @GenerateSql({ params: [DummyValue.UUID] })
  async getListedTotals(userId: string, options: HiddenContentQueryOptions = {}, syncedKey?: string) {
    const zero = sql.lit(0);
    // a person has a row only with such a photo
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
  create(person: Insertable<PersonTable>) {
    return this.db.insertInto('person').values(person).returningAll().executeTakeFirstOrThrow();
  }
  async createAll(people: Insertable<PersonTable>[]) {
    if (people.length === 0) {
      return [];
    }
    return this.db.insertInto('person').values(people).returningAll().execute();
  }
  /**
   * Recognition runs several faces at once. A face that would create a person (or a person group) holds this until
   * its transaction ends, so the next one in the same cluster group searches again and finds that person instead of
   * starting another. Outside a transaction it is released at once.
   */
  async lockPersonCreation(clusterGroupId: string) {
    await sql`SELECT pg_advisory_xact_lock(hashtextextended(${'face-recognition-create:' + clusterGroupId}, 0))`.execute(
      this.db,
    );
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
  async reassignCluster({ userId, newClusterId }: ReassignCluster): Promise<void> {
    await this.db.transaction().execute(async (trx) => {
      // a group nobody else has people in moves across as it is
      await trx
        .updateTable('person_group')
        .set({ clusterGroupId: newClusterId })
        .where('person_group.id', 'in', (eb) =>
          eb.selectFrom('person').select('person.personGroupId').where('person.ownerId', '=', userId),
        )
        .where(({ not, exists, selectFrom }) =>
          not(
            exists(
              selectFrom('person')
                .select('person.personGroupId')
                .whereRef('person.personGroupId', '=', 'person_group.id')
                .where('person.ownerId', '!=', userId),
            ),
          ),
        )
        .execute();
      // the rest is shared with someone else, so this user gets a group of their own for each
      const moved = await trx
        .with('shared', (db) =>
          db
            .selectFrom('person')
            .select('person.personGroupId as oldId')
            .distinct()
            .where('person.ownerId', '=', userId)
            .where(({ exists, selectFrom }) =>
              exists(
                selectFrom('person as other')
                  .select('other.personGroupId')
                  .whereRef('other.personGroupId', '=', 'person.personGroupId')
                  .where('other.ownerId', '!=', userId),
              ),
            ),
        )
        .with(
          (cte) => cte('mapping').materialized(),
          (db) => db.selectFrom('shared').select(['shared.oldId', sql<string>`uuid_generate_v4()`.as('newId')]),
        )
        .with('created', (db) =>
          db
            .insertInto('person_group')
            .columns(['id', 'clusterGroupId'])
            .expression((eb) =>
              eb.selectFrom('mapping').select(['mapping.newId', sql.val(newClusterId).as('clusterGroupId')]),
            )
            .returning('id'),
        )
        // These dependencies preserve the original write order for sync metadata.
        .with('moved_people', (db) =>
          db
            .updateTable('person')
            .from('mapping')
            .innerJoin('created', 'created.id', 'mapping.newId')
            .set((eb) => ({ personGroupId: eb.ref('mapping.newId') }))
            .whereRef('person.personGroupId', '=', 'mapping.oldId')
            .where('person.ownerId', '=', userId)
            .returning('person.personGroupId'),
        )
        .with('moved_faces', (db) =>
          db
            .updateTable('asset_face')
            .from('mapping')
            .innerJoin('moved_people', 'moved_people.personGroupId', 'mapping.newId')
            .set((eb) => ({ personGroupId: eb.ref('mapping.newId') }))
            .whereRef('asset_face.personGroupId', '=', 'mapping.oldId')
            .where(({ exists, selectFrom }) =>
              exists(
                selectFrom('asset')
                  .select('asset.id')
                  .whereRef('asset.id', '=', 'asset_face.assetId')
                  .where('asset.ownerId', '=', userId),
              ),
            )
            .returning('asset_face.id'),
        )
        .selectFrom('mapping')
        .innerJoin('moved_people', 'moved_people.personGroupId', 'mapping.newId')
        .select(['mapping.oldId', 'mapping.newId'])
        .execute();
      if (moved.length > 0) {
        // FL-1022: the user's faces in videos follow their people to the new groups (video_face is typed outside DB)
        const ids = (key: 'oldId' | 'newId') => `{${moved.map((row) => row[key]).join(',')}}`;
        await sql`update video_face set "personGroupId" = moved."newId"
          from asset, unnest(${ids('oldId')}::uuid[], ${ids('newId')}::uuid[]) as moved("oldId", "newId")
          where asset.id = video_face."assetId"
            and asset."ownerId" = ${userId}::uuid
            and video_face."personGroupId" = moved."oldId"`.execute(trx);
      }
    });
  }
  @GenerateSql({ params: [DummyValue.UUID, 2] })
  async createGroups(personGroups: Insertable<PersonGroupTable>[]) {
    if (personGroups.length === 0) {
      return [];
    }
    return this.db.insertInto('person_group').values(personGroups).returningAll().execute();
  }
  /**
   * FL-1387: a machine-learning face found again takes the new detection's box and whether a crop shows it.
   * Returns the people whose main photo is cut from this face.
   */
  async moveDetectedFace(id: string, box: FaceBoxPixels & { isVisible: boolean }): Promise<PersonId[]> {
    // FL-863: eye scores belong to the old box; the face is scored again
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
  /** FL-863: whether this asset has at least one non-deleted face still missing eye scores at `version`. */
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
    return !!row;
  }

  /** FL-863: one asset's faces' eye scores. ponytail: one update a face; a photo has a handful of faces. */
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
    facesToAdd: (Insertable<AssetFaceTable> & {
      assetId: string;
    })[],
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
      // FL-57: a face kept for its explicit decision takes the new detection's embedding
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
   * FL-1383: gives a person a better main photo, only while theirs is still the automatic one that was
   * read (`expectedFaceId`). A photo the owner picked meanwhile stands; true when the person changed.
   */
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
  /**
   * FL-1383: the face that best stands for a person, or none when no face qualifies. In order: not
   * sensitive, not a poor main photo (sideways, cut off by the frame or tiny, see `faceIsPoorMainPhoto`),
   * a photo before a video frame, then the face closest to the person's typical look (the centre of their
   * face embeddings), then the larger one. `poor` says the best there is still fails the box checks.
   */
  @GenerateSql({ params: [DummyValue.UUID, DummyValue.UUID] })
  getBestFace(personGroupId: string, ownerId: string) {
    // ponytail: the centre is read from 500 of the person's faces (the same ones on every run) and the
    // ranking from their 200 best boxes, so a person with 50,000 faces costs the same as one with 500;
    // widen both if picks look off.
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
          // A Locked photo is never a face thumbnail (FL-53): the thumbnail is shown on the people page
          // and wherever the person is listed, whatever the session.
          .innerJoin('asset', (join) =>
            join.onRef('asset.id', '=', 'asset_face.assetId').on((eb) => isNotLockedAsset(eb)),
          )
          .select([
            // Prefer a non-NSFW face for person thumbnails; NSFW-only people still get one.
            nsfwAssetIdExists(sql.ref('asset_face.assetId')).as('nsfw'),
            faceIsPoorMainPhoto.as('poor'),
            faceLooksSidewaysSql.as('sideways'),
            sql<boolean>`asset.type = ${sql.lit(AssetType.Image)}`.as('still'),
            faceFrameShare.as('share'),
          ])
          // FL-795: nor an archived photo, unless the person's owner includes archived photos in People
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
  /**
   * FL-1383: people whose main photo fails the box checks. `manual` is one the owner picked (it is never
   * replaced); `sideways` is the one check a thumbnail can still put right, by turning the crop.
   */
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
  /**
   * People with a face on one of `assetIds`, or on another photo of their stacks, who have a featured
   * face but no thumbnail: after those assets move into the Locked folder, taking the rest of their
   * stacks with them, the people whose featured face was on them (FL-53). Their thumbnail is
   * generated anew from the face that replaced it.
   */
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
      .executeTakeFirst()) as
      | {
          latestDate: string;
        }
      | undefined;
    return result?.latestDate;
  }
  async createAssetFace(face: Insertable<AssetFaceTable>): Promise<void> {
    await this.db.insertInto('asset_face').values(face).execute();
  }
  /** FL-326: a followed partner copy's faces, replaced by its source's when they change. */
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
    return (
      this.db
        .selectFrom('asset_face')
        .select('asset_face.id')
        .innerJoin('asset', (join) =>
          join.onRef('asset.id', '=', 'asset_face.assetId').on('asset.isOffline', '=', false),
        )
        // the caller refuses a Locked photo as a featured face (FL-53)
        .select(['asset.ownerId', effectiveVisibility('asset').as('visibility')])
        .where('asset_face.assetId', '=', assetId)
        .where('asset_face.personGroupId', '=', personGroupId)
        .where('asset_face.deletedAt', 'is', null)
        .executeTakeFirst()
    );
  }
  /**
   * FL-37: the photo a person's featured face is in, with what decides whether it may be shown. A
   * person group can span the accounts of a cluster, so the featured face may sit on another
   * account's photo: only a photo `ownerId` owns is returned, and only for a face that still stands
   * (not soft-deleted) and is visible.
   */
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
  /**
   * FL-57: guided merge-suggestion candidates, closest first. The pairs are worked out overnight
   * (`refreshMergeCandidates`, FL-1384) with the same cosine distance the facial-recognition job
   * clusters faces with; this read keeps the ones still under `maxDistance` whose people are both
   * visible and that the owner has not answered.
   *
   * FL-2127: two people given the same name are a pair too, whatever their faces look like, and come
   * first. Read from the names themselves, so the question is there as soon as a person is renamed and
   * stays until it is answered or one of them is renamed.
   */
  @GenerateSql({ params: [DummyValue.UUID, { maxDistance: 0.5, limit: 20 }] })
  getMergeSuggestions(
    ownerId: string,
    {
      maxDistance,
      limit = 20,
    }: {
      maxDistance: number;
      limit?: number;
    },
  ) {
    // a pair the owner answered "different" is never suggested again, one deferred with "later" not for
    // 30 days (see `setMergeVerdict`), and a person the owner chose to ignore is not suggested at all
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
    // Several people of one name make many pairs, so those take at most half the places, the newest name
    // first; the rest stay for people whose faces are alike.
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
  /**
   * FL-1384: works out an owner's merge candidates again. Each person is stood for by the centre of a
   * few of their faces, not by one face, so two groups of one person pair up even when their main photos
   * differ (age, glasses, angle). Measured with buffalo_l: different people's centres sit 0.6 or more
   * apart, two halves of one person 0.1 to 0.35, so the recognition distance (0.5) divides them.
   */
  @GenerateSql({ params: [DummyValue.UUID, 0.5] })
  refreshMergeCandidates(ownerId: string, maxDistance: number): Promise<number> {
    return this.db.transaction().execute(async (tx) => {
      await tx.deleteFrom('person_merge_candidate').where('ownerId', '=', ownerId).execute();
      // Pre-normalize each person's centre once (P normalizations instead of P² norms inside <=>),
      // sample faces in `(personGroupId, assetId)` partial-index order, and evaluate exact cosine
      // distance via inner product `1 + (a.embedding <#> b.embedding)` once per pair.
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
  /** FL-1384: the accounts that have people, and whether any face was added, moved or changed since `since`. */
  @GenerateSql()
  async getPersonOwnerIds(): Promise<string[]> {
    const rows = await this.db.selectFrom('person').select('person.ownerId').distinct().execute();
    return rows.map(({ ownerId }) => ownerId);
  }
  /** Owners whose assigned faces actually changed since `since`, avoiding full-household merge recomputes. */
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
    return !!row;
  }
  /**
   * FL-1385: the people worth checking for two different people held as one: at least `minFaces` visible
   * faces with an embedding and, with `since`, a face added, moved or changed after it. A person who
   * already has a candidate is always checked again, since faces moved away from them no longer count
   * as theirs.
   */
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
  /** FL-1385: up to `limit` of a person's visible faces with their embeddings (`[0.1,0.2,…]` text). */
  @GenerateSql({ params: [DummyValue.UUID, 200] })
  getFaceEmbeddings(personGroupId: string, limit: number) {
    return (
      this.db
        .selectFrom('asset_face')
        .innerJoin('face_search', 'face_search.faceId', 'asset_face.id')
        .select(['asset_face.id', 'face_search.embedding'])
        .where('asset_face.personGroupId', '=', personGroupId)
        .where('asset_face.deletedAt', 'is', null)
        .where('asset_face.isVisible', 'is', true)
        // a stable order, so the same faces are read on every run
        .orderBy('asset_face.id')
        .limit(limit)
        .execute()
    );
  }
  /**
   * FL-1385: the person's visible faces that look more like `nearer` than like `than` (two embeddings,
   * the centres of the two groups a sample of the faces fell into). At most `limit` faces.
   */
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
  /** FL-1385: stores what the nightly check found for a person. An answer the owner gave stays. */
  async upsertSplitCandidate(candidate: { ownerId: string; personId: string; faceIds: string[]; distance: number }) {
    const faceIds = sql<string[]>`${`{${candidate.faceIds}}`}::uuid[]`;
    await this.db
      .insertInto('person_split_candidate')
      .values({ ...candidate, faceIds })
      .onConflict((oc) => oc.columns(['ownerId', 'personId']).doUpdateSet({ faceIds, distance: candidate.distance }))
      .execute();
  }
  /**
   * FL-1385: forgets a candidate. With `keepAnswered`, one the owner answered "same person" or "later"
   * stays, so the answer still stands if the same faces are found again.
   */
  async deleteSplitCandidate(ownerId: string, personId: string, { keepAnswered = false } = {}): Promise<void> {
    await this.db
      .deleteFrom('person_split_candidate')
      .where('ownerId', '=', ownerId)
      .where('personId', '=', personId)
      .$if(keepAnswered, (qb) => qb.where(splitCandidateIsOpen))
      .execute();
  }
  /** FL-1385: a person's candidate; `open` is false once the owner answered "same person", or "later" not long ago. */
  getSplitCandidate(ownerId: string, personId: string) {
    return this.db
      .selectFrom('person_split_candidate')
      .selectAll()
      .select(splitCandidateIsOpen.as('open'))
      .where('ownerId', '=', ownerId)
      .where('personId', '=', personId)
      .executeTakeFirst();
  }
  /** FL-1385: the candidates the owner has not answered (or answered "later" long enough ago), clearest first. */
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
  /**
   * FL-1385: the owner's answer to a candidate: not asked again before `until` (`'infinity'` is "same
   * person", null asks again). True when there was a candidate to answer.
   */
  async setSplitDismissal(ownerId: string, personId: string, until: Date | 'infinity' | null): Promise<boolean> {
    const result = await this.db
      .updateTable('person_split_candidate')
      .set({ dismissedUntil: until === 'infinity' ? sql<Date>`'infinity'::timestamptz` : until })
      .where('ownerId', '=', ownerId)
      .where('personId', '=', personId)
      .executeTakeFirst();
    return Number(result.numUpdatedRows) > 0;
  }
  /** FL-1385: which of `faceIds` are still visible faces of the person, and how many faces the person has. */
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
  /** Batched variant of {@link getSplitFaceCounts} across multiple split candidates in one query. */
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
  /**
   * Batched variant of {@link getSplitEvidence} across multiple split candidates and both sides (`other`
   * false/true) in one query, preserving the exact visibility, privacy, frame-share ordering and per-side limit.
   */
  async getSplitEvidenceBatch(
    viewerId: string,
    candidates: Array<{ personGroupId: string; faceIds: string[] }>,
    options: HiddenContentQueryOptions = {},
    limit = 3,
  ): Promise<Map<string, { person: ReferenceFace[]; other: ReferenceFace[] }>> {
    const result = new Map<string, { person: ReferenceFace[]; other: ReferenceFace[] }>();
    if (candidates.length === 0) {
      return result;
    }
    for (const { personGroupId } of candidates) {
      result.set(personGroupId, { person: [], other: [] });
    }
    const personGroupIds = candidates.map(({ personGroupId }) => personGroupId);
    const faceIdArrays = candidates.map(({ faceIds }) => `{${faceIds.join(',')}}`);
    const visibleFaces = this.db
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
        sql<number>`${faceFrameShare}`.as('frameShare'),
      ])
      .where('asset_face.personGroupId', '=', anyUuid(personGroupIds))
      .where('asset_face.deletedAt', 'is', null)
      .where('asset_face.isVisible', 'is', true)
      .where('asset.ownerId', '=', viewerId)
      .where(libraryScopePredicate(LibraryScope.Personal))
      .where('asset.deletedAt', 'is', null)
      .where('asset.visibility', 'in', [sql.lit(AssetVisibility.Timeline), sql.lit(AssetVisibility.Archive)])
      .where(revealedLockScope(options.revealLockedOwnerId, 'asset'))
      .$call((qb) => withHiddenContentFilter(qb, options));

    const { rows } = await sql<ReferenceFace & { other: boolean }>`
      with targets as (
        select "personGroupId", "faceIds"::uuid[] as "faceIds"
        from unnest(${personGroupIds}::uuid[], ${faceIdArrays}::text[]) as t("personGroupId", "faceIds")
      ),
      ranked as (
        select
          f."personGroupId"::text as "personGroupId",
          (f."faceId" = any(t."faceIds")) as other,
          f."faceId",
          f."assetId",
          f."imageWidth",
          f."imageHeight",
          f."boundingBoxX1",
          f."boundingBoxY1",
          f."boundingBoxX2",
          f."boundingBoxY2",
          row_number() over (
            partition by f."personGroupId", (f."faceId" = any(t."faceIds"))
            order by f."frameShare" desc, f."faceId" asc
          ) as rn
        from (${visibleFaces}) f
        inner join targets t on t."personGroupId" = f."personGroupId"
      )
      select
        "personGroupId",
        other,
        "faceId",
        "assetId",
        "imageWidth",
        "imageHeight",
        "boundingBoxX1",
        "boundingBoxY1",
        "boundingBoxX2",
        "boundingBoxY2"
      from ranked
      where rn <= ${limit}
      order by "personGroupId", other, rn
    `.execute(this.db);

    for (const { other, ...face } of rows) {
      const entry = result.get(face.personGroupId);
      if (entry) {
        (other ? entry.other : entry.person).push(face);
      }
    }
    return result;
  }
  /**
   * FL-1385: a few of the person's faces to show beside the question, from the faces in `faceIds`
   * (`other`) or from the rest, the larger faces first. Only media the viewer may be shown qualifies, as
   * for `getReferenceFaces`.
   */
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
  /**
   * FL-57: the face that stands for each person in a merge suggestion, with its complete photo. Only
   * media the viewer may be shown qualifies: their own (never someone else's in the cluster), not in the
   * trash, in the timeline or archive, never Locked, and not hidden by their suppression rules. The
   * featured face is preferred when it qualifies, then the most recent photo.
   */
  @GenerateSql({ params: [DummyValue.UUID, [DummyValue.UUID]] })
  async getReferenceFaces(
    viewerId: string,
    personGroupIds: string[],
    options: HiddenContentQueryOptions = {},
  ): Promise<ReferenceFace[]> {
    if (personGroupIds.length === 0) {
      return [];
    }
    return (
      this.db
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
        .where('person.personGroupId', '=', anyUuid(personGroupIds))
        .where('asset_face.deletedAt', 'is', null)
        .where('asset_face.isVisible', 'is', true)
        .where('asset.ownerId', '=', viewerId)
        .where(libraryScopePredicate(LibraryScope.Personal))
        .where('asset.deletedAt', 'is', null)
        .where('asset.visibility', 'in', [sql.lit(AssetVisibility.Timeline), sql.lit(AssetVisibility.Archive)])
        // FL-195: the viewer's own revealed locks qualify in an unlocked session, like any other item
        .where(revealedLockScope(options.revealLockedOwnerId, 'asset'))
        .$call((qb) => withHiddenContentFilter(qb, options))
        .orderBy('person.personGroupId')
        .orderBy(sql`asset_face.id = person."faceAssetId"`, 'desc')
        .orderBy('asset.fileCreatedAt', 'desc')
        .execute()
    );
  }
  /** FL-1790: what a face box needs to be drawn on each photo as it is displayed, in one read. */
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
  /**
   * FL-57: which of `assetIds` the viewer may still be shown as evidence (a correction history
   * thumbnail): their own, not in the trash, in the timeline or archive, never Locked, and not hidden by
   * their suppression rules. Anything else is "no longer available".
   */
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
      // FL-195: the viewer's own revealed locks qualify in an unlocked session, like any other item
      .where(revealedLockScope(options.revealLockedOwnerId, 'asset'))
      .$call((qb) => withHiddenContentFilter(qb, options))
      .execute();
    return new Set(rows.map(({ id }) => id));
  }
  /**
   * FL-57: the owner's assets showing any of `personGroupIds`, a page at a time from `after`, for
   * invalidating the generated text that named them.
   */
  @GenerateSql({ params: [DummyValue.UUID, [DummyValue.UUID], { limit: 500 }] })
  async getAssetIdsForPeople(
    ownerId: string,
    personGroupIds: string[],
    {
      after,
      limit,
    }: {
      after?: string;
      limit: number;
    },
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
      .$if(!!after, (qb) => qb.where('asset.id', '>', after!))
      .orderBy('asset.id')
      .limit(limit)
      .execute();
    return rows.map(({ id }) => id);
  }
  /**
   * FL-57: records an owner's answer to a merge suggestion, replacing any earlier one for the pair.
   * `personId` must sort before `suggestionId` (the order `getMergeSuggestions` returns pairs in); for
   * `ignore` both are the ignored person. Each person's featured face is kept as the answer's anchor, so
   * the answer follows its people when recognition rebuilds them (`reanchorMergeVerdicts`).
   *
   * An explicit "different" or "ignore" is never replaced by "later" (a stale banner in another tab):
   * the stored answer is returned instead. Like every fork-owned writer, it refuses while the fork
   * schema is not writable or a handoff runs.
   */
  setMergeVerdict(ownerId: string, personId: string, suggestionId: string, verdict: PersonMergeVerdict) {
    return this.db.transaction().execute(async (tx) => {
      const { rows } = await sql<{
        verdict: PersonMergeVerdict;
        createdAt: Date;
      }>`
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
      const stored = await sql<{
        verdict: PersonMergeVerdict;
        createdAt: Date;
      }>`
        SELECT verdict, "createdAt" FROM public.person_merge_verdict
        WHERE "ownerId" = ${ownerId}::uuid AND "personId" = ${personId}::uuid AND "suggestionId" = ${suggestionId}::uuid
      `.execute(tx);
      return stored.rows[0];
    });
  }
  /** FL-57: undoes a merge-suggestion answer; true when there was one. */
  deleteMergeVerdict(ownerId: string, personId: string, suggestionId: string) {
    return this.db.transaction().execute(async (tx) => {
      const { numAffectedRows } = await sql`
        DELETE FROM public.person_merge_verdict
        WHERE "ownerId" = ${ownerId}::uuid AND "personId" = ${personId}::uuid AND "suggestionId" = ${suggestionId}::uuid
      `.execute(tx);
      return (numAffectedRows ?? 0n) > 0n;
    });
  }
  /**
   * FL-57: keeps merge-suggestion answers with their people. An answer naming a person the owner no
   * longer has (merged away, or rebuilt by a forced recognition run) moves to the person that now holds
   * its anchor face. It waits while an anchor face is still unassigned (recognition has not reached
   * it yet), and is dropped when an anchor face is gone, or when both anchors now belong to one person
   * (the pair was merged). `ownerId` narrows it to one owner; without it every owner is checked.
   * Returns the number of answers dropped.
   */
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
      let dropped = 0;
      for (const row of rows) {
        const resolve = (exists: boolean, id: string, anchor: string | null, live: boolean) => {
          if (exists) {
            return id;
          }
          return anchor || (live ? ('pending' as const) : ('gone' as const));
        };
        const first = resolve(row.personExists, row.personId, row.personAnchor, row.personAnchorLive);
        const second = resolve(row.suggestionExists, row.suggestionId, row.suggestionAnchor, row.suggestionAnchorLive);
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
  /** FL-57: a deleted account's merge answers and correction history go with it. */
  async deleteForkPeopleData(ownerId: string): Promise<void> {
    await this.db.transaction().execute(async (tx) => {
      await sql`DELETE FROM public.person_merge_verdict WHERE "ownerId" = ${ownerId}::uuid`.execute(tx);
      await sql`DELETE FROM public.face_correction WHERE "ownerId" = ${ownerId}::uuid`.execute(tx);
    });
  }

  /* ------------------------------------------------------------------------------------------ */
  /* FL-57: face correction history (public.face_correction)                               */
  /* ------------------------------------------------------------------------------------------ */
  /**
   * Records manual face decisions (see {@link FaceCorrectionInput}). A face decision copies the face's
   * asset, the original's checksum and the normalized box from the face row now, soft-deleted or not;
   * a face that no longer exists is skipped. Refuses (ConflictException) during a database handoff.
   */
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
                ("ownerId", "actorId", action, "fromPersonId", "toPersonId", "fromPersonName", "toPersonName")
              SELECT entry.* FROM (SELECT ${values}) entry
              RETURNING ${FACE_CORRECTION_COLUMNS}
            `.execute(tx);
        recorded.push(...rows);
      }
      return recorded;
    });
  }
  /** The owner's decisions that moved a face onto or off `personGroupId`, newest first, a page at a time. */
  async getFaceCorrections(ownerId: string, personGroupId: string, pagination: PaginationOptions) {
    const { rows } = await sql<FaceCorrection>`
      SELECT ${FACE_CORRECTION_COLUMNS} FROM public.face_correction
      WHERE "ownerId" = ${ownerId}::uuid
        AND ("toPersonId" = ${personGroupId}::uuid OR "fromPersonId" = ${personGroupId}::uuid)
      ORDER BY "createdAt" DESC, id DESC
      OFFSET ${pagination.skip ?? 0} LIMIT ${pagination.take + 1}
    `.execute(this.db);
    return paginationHelper(rows, pagination.take);
  }
  getFaceCorrection(ownerId: string, id: string): Promise<FaceCorrection | undefined> {
    return sql<FaceCorrection>`
      SELECT ${FACE_CORRECTION_COLUMNS} FROM public.face_correction
      WHERE "ownerId" = ${ownerId}::uuid AND id = ${id}::uuid
    `
      .execute(this.db)
      .then(({ rows }) => rows[0]);
  }
  /** Withdraws a decision recorded ahead of a change that was then refused (FL-57 with FL-38). */
  async deleteFaceCorrection(id: string): Promise<void> {
    await this.db.transaction().execute(async (tx) => {
      await sql`DELETE FROM public.face_correction WHERE id = ${id}::uuid`.execute(tx);
    });
  }
  /**
   * Undoes one decision in a single transaction (FL-57 with FL-38): the history entry is marked
   * undone and the face is put back (restored, or given `personGroupId`) only while the face is
   * still at `expectedRevision` (its `updateId` when the undo was checked). A face another view
   * changed meanwhile is left alone and nothing is marked undone.
   */
  async undoFaceCorrection(
    id: string,
    face: {
      id: string;
      expectedRevision: string;
    },
    change:
      | {
          restore: true;
        }
      | {
          personGroupId: string | null;
        },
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
          // rolls the history update back with it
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
  /**
   * The latest standing decision about each face of `assetId` whose face row no longer exists: what a
   * new detection of the same face (overlapping box, same original) takes over.
   */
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
  /** Points every decision about a replaced face at the face that replaced it. */
  async reanchorFaceCorrections(oldFaceId: string, newFaceId: string): Promise<void> {
    await this.db.transaction().execute(async (tx) => {
      await sql`
        UPDATE public.face_correction SET "faceId" = ${newFaceId}::uuid WHERE "faceId" = ${oldFaceId}::uuid
      `.execute(tx);
    });
  }
  /** Every face of an asset, soft-deleted ones included (FL-57: undo and re-applied decisions). */
  @GenerateSql({ params: [DummyValue.UUID] })
  getAllFacesOfAsset(assetId: string) {
    return this.db.selectFrom('asset_face').selectAll('asset_face').where('asset_face.assetId', '=', assetId).execute();
  }
  /**
   * The checksum each face's standing decision was anchored to (its latest decision not undone), for
   * the faces that have one (FL-57).
   */
  async getFaceDecisionChecksums(faceIds: string[]): Promise<Map<string, Buffer | null>> {
    if (faceIds.length === 0) {
      return new Map();
    }
    const { rows } = await sql<{
      faceId: string;
      assetChecksum: Buffer | null;
    }>`
      SELECT DISTINCT ON ("faceId") "faceId", "assetChecksum" FROM public.face_correction
      WHERE "faceId" = ANY(${`{${faceIds.join(',')}}`}::uuid[]) AND "undoneAt" IS NULL AND action <> 'merge'
      ORDER BY "faceId", "createdAt" DESC, id DESC
    `.execute(this.db);
    return new Map(rows.map(({ faceId, assetChecksum }) => [faceId, assetChecksum]));
  }
  /** The faces without an embedding: imported ones, since every face detected here is stored with one. */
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
  /** Whether a person has any face at all (FL-57: a move to a person with none is a move to someone new). */
  async hasFaces(personGroupId: string): Promise<boolean> {
    const row = await this.db
      .selectFrom('asset_face')
      .select('asset_face.id')
      .where('asset_face.personGroupId', '=', personGroupId)
      .limit(1)
      .executeTakeFirst();
    return !!row;
  }
  /**
   * FL-326: how a recipient maps a partner's person (`sourcePersonGroupId`) onto one of their own, while
   * that person still exists (`public.partner_person_link`, fork migration 0000000000221).
   */
  async getPartnerPersonLink(ownerId: string, sourcePersonGroupId: string): Promise<PartnerPersonLink | undefined> {
    const { rows } = await sql<PartnerPersonLink>`
      SELECT link."ownerId", link."sourcePersonGroupId", link."personGroupId", link.kind, link."partnerSharedById",
        link."correctionId"
      FROM public.partner_person_link link
      JOIN public.person person ON person."ownerId" = link."ownerId" AND person."personGroupId" = link."personGroupId"
      WHERE link."ownerId" = ${ownerId}::uuid AND link."sourcePersonGroupId" = ${sourcePersonGroupId}::uuid
    `.execute(this.db);
    return rows[0];
  }
  /** FL-326: records (or replaces) a recipient's mapping of a partner's person. */
  async savePartnerPersonLink(link: PartnerPersonLink): Promise<void> {
    await this.db.transaction().execute(async (tx) => {
      await sql`
        INSERT INTO public.partner_person_link
          ("ownerId", "sourcePersonGroupId", "personGroupId", kind, "partnerSharedById", "correctionId")
        VALUES (${link.ownerId}::uuid, ${link.sourcePersonGroupId}::uuid, ${link.personGroupId}::uuid, ${link.kind},
          ${link.partnerSharedById}::uuid, ${link.correctionId}::uuid)
        ON CONFLICT ("ownerId", "sourcePersonGroupId") DO UPDATE
        SET "personGroupId" = excluded."personGroupId", kind = excluded.kind,
          "partnerSharedById" = excluded."partnerSharedById", "correctionId" = excluded."correctionId"
      `.execute(tx);
    });
  }
  /** FL-326: a person group's recognition (cluster) group. */
  async getGroupClusterId(personGroupId: string): Promise<string | undefined> {
    const row = await this.db
      .selectFrom('person_group')
      .select('person_group.clusterGroupId')
      .where('person_group.id', '=', personGroupId)
      .executeTakeFirst();
    return row?.clusterGroupId;
  }
  /** FL-326: the original uploader behind a person that is itself a partner copy, if it is one. */
  async getPersonOriginRoot(ownerId: string, personGroupId: string): Promise<string | undefined> {
    const { rows } = await sql<{
      rootOwnerId: string;
    }>`
      SELECT "rootOwnerId" FROM public.person_origin
      WHERE "ownerId" = ${ownerId}::uuid AND "personGroupId" = ${personGroupId}::uuid
    `.execute(this.db);
    return rows[0]?.rootOwnerId;
  }
  /**
   * FL-326: after the owner merged `fromPersonGroupId` into `toPersonGroupId`, partner people mapped to the
   * merged-away person map to the survivor, which is the owner's own (it never follows a partner).
   */
  async repointPartnerPersonLinks(ownerId: string, fromPersonGroupId: string, toPersonGroupId: string): Promise<void> {
    await this.db.transaction().execute(async (tx) => {
      await sql`
        UPDATE public.partner_person_link
        SET "personGroupId" = ${toPersonGroupId}::uuid, kind = 'merged', "correctionId" = NULL
        WHERE "ownerId" = ${ownerId}::uuid AND "personGroupId" = ${fromPersonGroupId}::uuid
      `.execute(tx);
    });
  }
  /** FL-326: the mapping an auto-merge correction made, for its undo. */
  async getPartnerPersonLinkByCorrection(
    ownerId: string,
    correctionId: string,
  ): Promise<PartnerPersonLink | undefined> {
    const { rows } = await sql<PartnerPersonLink>`
      SELECT "ownerId", "sourcePersonGroupId", "personGroupId", kind, "partnerSharedById", "correctionId"
      FROM public.partner_person_link
      WHERE "ownerId" = ${ownerId}::uuid AND "correctionId" = ${correctionId}::uuid
    `.execute(this.db);
    return rows[0];
  }
  /**
   * FL-326: the faces of a source asset a partner copy carries over: the ones not hidden, with their
   * person and whether recognition has an embedding for them.
   */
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
  /** FL-326: the stored embedding of one face, as recognition's searches take it. */
  async getFaceEmbedding(faceId: string): Promise<string | undefined> {
    const row = await this.db
      .selectFrom('face_search')
      .select('face_search.embedding')
      .where('face_search.faceId', '=', faceId)
      .executeTakeFirst();
    return row?.embedding;
  }
  /**
   * FL-326: copies faces onto a partner copy with no ML re-run: the exact boxes, detection source and
   * visibility, the owner's eye scores (FL-863), the recognition embedding, and the person each maps to in
   * the recipient's library. A box the target already has is left alone, so copying twice is harmless.
   */
  async copyFacesToAsset(
    targetAssetId: string,
    faces: Array<{
      sourceFaceId: string;
      faceId: string;
      personGroupId: string | null;
    }>,
  ): Promise<number> {
    if (faces.length === 0) {
      return 0;
    }
    const values = sql.join(
      faces.map(
        ({ sourceFaceId, faceId, personGroupId }) =>
          sql`(${sourceFaceId}::uuid, ${faceId}::uuid, ${personGroupId}::uuid)`,
      ),
    );
    return this.db.transaction().execute(async (tx) => {
      const { rows } = await sql<{
        id: string;
      }>`
        WITH map ("sourceFaceId", "faceId", "personGroupId") AS (VALUES ${values})
        INSERT INTO asset_face (id, "assetId", "personGroupId", "imageWidth", "imageHeight", "boundingBoxX1",
          "boundingBoxY1", "boundingBoxX2", "boundingBoxY2", "sourceType", "isVisible", "eyesOpen", "eyeSharpness",
          "eyeScoreVersion")
        SELECT map."faceId", ${targetAssetId}::uuid, map."personGroupId", face."imageWidth", face."imageHeight",
          face."boundingBoxX1", face."boundingBoxY1", face."boundingBoxX2", face."boundingBoxY2", face."sourceType",
          face."isVisible", face."eyesOpen", face."eyeSharpness", face."eyeScoreVersion"
        FROM map JOIN asset_face face ON face.id = map."sourceFaceId"
        WHERE NOT EXISTS (
          SELECT 1 FROM asset_face existing
          WHERE existing."assetId" = ${targetAssetId}::uuid
            AND existing."boundingBoxX1" = face."boundingBoxX1" AND existing."boundingBoxY1" = face."boundingBoxY1"
            AND existing."boundingBoxX2" = face."boundingBoxX2" AND existing."boundingBoxY2" = face."boundingBoxY2"
        )
        RETURNING id
      `.execute(tx);
      if (rows.length > 0) {
        await sql`
          WITH map ("sourceFaceId", "faceId", "personGroupId") AS (VALUES ${values})
          INSERT INTO face_search ("faceId", embedding)
          SELECT map."faceId", source.embedding
          FROM map JOIN face_search source ON source."faceId" = map."sourceFaceId"
          WHERE map."faceId" = ANY(${rows.map(({ id }) => id)}::uuid[])
        `.execute(tx);
      }
      return rows.length;
    });
  }
  /**
   * FL-326: the recipient's faces an auto-merge put on `personGroupId`: faces of their partner copies whose
   * source face (same box, on the asset the copy came from) belongs to `sourcePersonGroupId`, and that
   * still sit on that person.
   */
  async getPartnerMergedFaceIds(
    ownerId: string,
    sourcePersonGroupId: string,
    personGroupId: string,
  ): Promise<string[]> {
    const { rows } = await sql<{
      id: string;
    }>`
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
  /**
   * FL-326: undoes a partner auto-merge in one transaction: the history entry is marked undone and the
   * merged faces move to `personGroupId` (the recipient's new person for the partner's person). Returns
   * false, changing nothing, when the entry was already undone.
   */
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
  /** Reset one automatic assignment without creating or overwriting an owner decision. */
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

  /** Sets a face's person as an explicit decision (FL-57), or clears it (`null`). */
  async setFacePerson(id: string, personGroupId: string | null): Promise<void> {
    await this.db
      .updateTable('asset_face')
      .set({ personGroupId, correctedAt: sql`clock_timestamp()` })
      .where('asset_face.id', '=', id)
      .execute();
  }

  /** FL-874: the owner's categories for their people, in their order. */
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

  /**
   * FL-874: makes the owner's starting categories, once. The `person_category_seed` row marks an account whose
   * categories were made, so deleting them all never brings them back; two first reads at the same moment make
   * them once, as the second waits on the first's marker. True when they were made now.
   */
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

  /** FL-874: which of these categories are the owner's. */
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

  /** FL-874: a new category for the owner, after their others unless an order is given. */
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

  /** FL-874: changes one of the owner's categories; undefined when it is missing or someone else's. */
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

  /** FL-874: deletes one of the owner's categories; its people stay, only their place in it goes. */
  @GenerateSql({ params: [DummyValue.UUID, DummyValue.UUID] })
  async deleteCategory(ownerId: string, id: string): Promise<boolean> {
    const { numDeletedRows } = await this.db
      .deleteFrom('person_category')
      .where('person_category.ownerId', '=', ownerId)
      .where('person_category.id', '=', id)
      .executeTakeFirst();
    return Number(numDeletedRows) > 0;
  }

  /** FL-874: the categories one of the owner's people is in. */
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

  /** FL-874: puts one of the owner's people in exactly these categories (the owner's own, checked by the caller). */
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

  /** FL-874: a merge keeps the merged-away person's categories on the person who stays. */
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

  /** FL-842: every relationship between the owner's people. A family is small, so the rules are applied in memory. */
  @GenerateSql({ params: [DummyValue.UUID] })
  getRelationships(ownerId: string): Promise<PersonRelationshipEdge[]> {
    return this.db
      .selectFrom('person_relationship')
      .select([
        'person_relationship.personGroupId',
        'person_relationship.relatedPersonGroupId',
        'person_relationship.kind',
        'person_relationship.parentRole',
      ])
      .where('person_relationship.ownerId', '=', ownerId)
      .orderBy('person_relationship.createdAt')
      .orderBy('person_relationship.id')
      .execute();
  }

  /** FL-842: records relationships between the owner's people; a pair that already has one keeps it. */
  async createRelationships(ownerId: string, edges: PersonRelationshipEdge[]): Promise<void> {
    if (edges.length === 0) {
      return;
    }
    await this.db
      .insertInto('person_relationship')
      .values(
        edges.map(({ personGroupId, relatedPersonGroupId, kind, parentRole }) => ({
          ownerId,
          personGroupId,
          relatedPersonGroupId,
          kind,
          parentRole,
        })),
      )
      .onConflict((oc) => oc.doNothing())
      .execute();
  }

  /** FL-842: removes whatever relationship joins two of the owner's people, whichever way round it is stored. */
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

  /**
   * FL-880: which of the owner's people is the owner. The one place that answers it: the person the owner linked
   * to their own account (FL-856).
   */
  @GenerateSql({ params: [DummyValue.UUID] })
  async getSelfPersonId(ownerId: string): Promise<string | undefined> {
    return this.getLinkedPersonGroupId(ownerId, ownerId);
  }

  /** FL-856: the one of the owner's people linked to this account, if any. */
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

  /** FL-842: the owner's own people among these ids, for listing relatives. */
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

  /**
   * FL-981: what the family tree shows of the owner's own people among these ids: name, dates and whether there is
   * a face, read for the whole tree at once.
   */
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

  /**
   * FL-934: waits for, then holds until the surrounding transaction ends, the locks `withMergeWrite` and a face
   * publication take for this owner, so copying faces and leaving a folder out of face recognition never interleave.
   */
  async lockOwnerFaceWrites(ownerId: string): Promise<void> {
    await sql`SELECT pg_advisory_xact_lock(hashtextextended(${`partner-person-owner:v1:${ownerId.toLowerCase()}`},0))`.execute(
      this.db,
    );
    await this.lockFaceFolders(ownerId);
  }

  /**
   * FL-934: held while a folder is left out of face recognition, or taken back in, so no face publication is under
   * way. Always after `withMergeWrite`'s lock. FL-2202: apart from that one, which a run of merges queues for, up to
   * a minute each; every photo's faces waited behind them, and failed.
   */
  async lockFaceFolders(ownerId: string): Promise<void> {
    await sql`SELECT pg_advisory_xact_lock(hashtextextended(${`face-folder:v1:${ownerId.toLowerCase()}`},0))`.execute(
      this.db,
    );
  }

  /**
   * FL-934: face detection publications only need to exclude a folder exclusion (`lockFaceFolders`), not each other.
   * A transaction holding this must never go on to `withMergeWrite`: two of them would deadlock.
   */
  async lockFaceFoldersShared(ownerId: string): Promise<void> {
    await sql`SELECT pg_advisory_xact_lock_shared(hashtextextended(${`face-folder:v1:${ownerId.toLowerCase()}`},0))`.execute(
      this.db,
    );
  }

  /** FL-934: the exclusion table, which the shared `DB` interface leaves out (see `FaceFolderExclusionTables`). */
  private get exclusionDb() {
    return this.db.withTables<FaceFolderExclusionTables>();
  }

  /** FL-934: the folders this owner left out of face recognition. */
  @GenerateSql({ params: [DummyValue.UUID] })
  getFaceFolderExclusions(ownerId: string) {
    return this.exclusionDb
      .selectFrom('face_folder_exclusion')
      .select(['id', 'pathPrefix', 'createdAt'])
      .where('ownerId', '=', ownerId)
      .orderBy('pathPrefix')
      .execute();
  }

  /** FL-934: leaves a folder out of face recognition; the same folder twice keeps the first one. */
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

  /** FL-934: takes a folder back into face recognition; undefined when the owner has no such exclusion. */
  async deleteFaceFolderExclusion(ownerId: string, id: string) {
    return this.exclusionDb
      .deleteFrom('face_folder_exclusion')
      .where('id', '=', id)
      .where('ownerId', '=', ownerId)
      .returning(['id', 'pathPrefix', 'createdAt'])
      .executeTakeFirst();
  }

  /**
   * FL-934: what leaving `pathPrefix` out of face recognition would do to this owner's photos: how many are in
   * it, how many of their faces would be removed (unconfirmed) and how many stay. Trashed photos count too.
   */
  @GenerateSql({ params: [DummyValue.UUID, '/photos/scans/'] })
  async getFaceFolderPreview(ownerId: string, pathPrefix: string) {
    const row = await this.db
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
    return row;
  }

  /**
   * FL-934: removes the unconfirmed faces of this owner's photos in `pathPrefix` (see `faceIsUnconfirmed`).
   * Returns how many went, the photos they were on and the people whose main photo was one of them.
   */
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

  /**
   * FL-934: marks faces as found on photos in a folder their owner left out of face recognition (all owners,
   * or one), so the overnight check does not wait for them.
   */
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

  /**
   * FL-934: a folder taken back into face recognition waits for faces again, except where another of the
   * owner's exclusions still holds a photo.
   */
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
      // FL-1946: hidden and trashed photos too. `markFaceFolderExcludedDetected` marked them done while the folder
      // was out, and a photo left marked would never get faces found once it is shown or restored. Unfinished
      // is what such a photo is anyway until face detection can read it.
      .where(libraryScopePredicate(LibraryScope.Personal))
      .executeTakeFirst();
    return Number(result.numUpdatedRows ?? 0);
  }

  /** FL-934: which of these photos are in a folder their own owner left out of face recognition. */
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
