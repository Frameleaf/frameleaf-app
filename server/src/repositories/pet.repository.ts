import { Injectable } from '@nestjs/common';
import { type Insertable, type Kysely, type Selectable, type Transaction, type Updateable, sql } from 'kysely';
import { InjectKysely } from 'nestjs-kysely';
import { randomUUID } from 'node:crypto';
import type { AssetVisibility } from 'src/enum.js';
import type { HiddenContentQueryOptions } from 'src/utils/hidden-content.js';
import type { LockedVisibilityOptions } from 'src/utils/locked-visibility.js';
import {
  AssetFileType,
  JobName,
  LibraryScope,
  PetObservationState,
  PetRecognitionRunStatus,
  PetSpecies,
} from 'src/enum.js';
import { publicationDatabase } from 'src/queue/transaction.js';
import {
  type PetChange,
  type PetChangeResult,
  type PetChangeStep,
  type PetChangeUndo,
  getPetChanges,
  petAnswerTime,
  petChangeTime,
  pruneExpiredPetChanges,
  recordPetChange,
  storeObservation,
  storePet,
  undoPetChange,
} from 'src/repositories/internal/pet-changes.js';
import { LoggingRepository } from 'src/repositories/logging.repository.js';
import { DB } from 'src/schema/index.js';
import {
  PetCandidateTable,
  PetDetectionEmbeddingTable,
  PetDetectionTable,
  PetObservationTable,
  PetTable,
} from 'src/schema/tables/pet.table.js';
import { fillPetCovers, releaseTrashedPetCovers } from 'src/utils/cover-references.js';
import {
  anyUuid,
  getHiddenContentFilter,
  hiddenContentAssetIdExists,
  isLockedAsset,
  isNotLockedAsset,
  lockedOwnerScope,
  withHiddenContentFilter,
} from 'src/utils/database.js';
import { libraryScopePredicate } from 'src/utils/library-scope.js';
import { type ModelRevision, type PetRegion, planObservationMerge } from 'src/utils/pets.js';

export type Pet = Selectable<PetTable>;
export type PetObservation = Selectable<PetObservationTable>;
export type PetDetection = Selectable<PetDetectionTable>;
type Nullable<T> = { [K in keyof T]: T[K] | null };
const OBSERVATION_REGION = [
  'pet_observation.boundingBoxX1',
  'pet_observation.boundingBoxY1',
  'pet_observation.boundingBoxX2',
  'pet_observation.boundingBoxY2',
  'pet_observation.imageWidth',
  'pet_observation.imageHeight',
] as const;
/** `placesAnimal` (utils/pets.ts) in SQL: a detection whose box is the photo, as every pre-FL-1880 one is. */
const WHOLE_PHOTO_DETECTION = sql<boolean>`(pet_detection."boundingBoxX2" - pet_detection."boundingBoxX1")::float8 * (pet_detection."boundingBoxY2" - pet_detection."boundingBoxY1") >= 0.95 * pet_detection."imageWidth"::float8 * pet_detection."imageHeight"`;
/**
 * `isSameAnimal` (utils/pets.ts) in SQL: the observation draws a region that places an animal, and it
 * overlaps this detection enough to be that animal. Each box is a fraction of its own image. A region
 * drawn on an original that was since replaced (`staleAt`) is about the old picture and names no animal.
 */
const NAMED_THIS_ANIMAL = sql<boolean>`pet_observation."staleAt" is null and exists (
  select 1
  from (select
      pet_observation."boundingBoxX1"::float8 / nullif(pet_observation."imageWidth", 0) as ox1,
      pet_observation."boundingBoxY1"::float8 / nullif(pet_observation."imageHeight", 0) as oy1,
      pet_observation."boundingBoxX2"::float8 / nullif(pet_observation."imageWidth", 0) as ox2,
      pet_observation."boundingBoxY2"::float8 / nullif(pet_observation."imageHeight", 0) as oy2,
      pet_detection."boundingBoxX1"::float8 / nullif(pet_detection."imageWidth", 0) as dx1,
      pet_detection."boundingBoxY1"::float8 / nullif(pet_detection."imageHeight", 0) as dy1,
      pet_detection."boundingBoxX2"::float8 / nullif(pet_detection."imageWidth", 0) as dx2,
      pet_detection."boundingBoxY2"::float8 / nullif(pet_detection."imageHeight", 0) as dy2) box
  cross join lateral (select
      greatest(0, least(ox2, dx2) - greatest(ox1, dx1)) * greatest(0, least(oy2, dy2) - greatest(oy1, dy1)) as shared,
      (ox2 - ox1) * (oy2 - oy1) as named,
      (dx2 - dx1) * (dy2 - dy1) as found) area
  where named > 0 and named < 0.95 and shared > 0 and shared >= 0.3 * (named + found - shared))`;
export interface RecognitionAsset {
  id: string;
  ownerId: string;
  visibility: AssetVisibility;
  deletedAt: Date | null;
  updatedAt: Date;
  width: number | null;
  height: number | null;
  exifImageWidth: number | null;
  exifImageHeight: number | null;
  embedding: string;
}
/** An owner's latest pet recognition run (`public.pet_recognition_run`, FL-58). */
export interface PetRecognitionRun {
  ownerId: string;
  id: string;
  status: PetRecognitionRunStatus;
  assetCount: number;
  processedCount: number;
  proposalCount: number;
  destinationKind: string | null;
  error: string | null;
  createdAt: Date;
  updatedAt: Date;
  finishedAt: Date | null;
}
export interface PetWithCounts extends Pet {
  /** Durable `confirmed` observations. Never a count of detections. */
  assetCount: number;
  /** When the newest photo in the count was taken; only the list reads it. */
  lastSeenAt?: Date | null;
}
/**
 * `lockedOwnerId`: the owner, when their session is elevated. Only then do counts, observations and
 * proposals include their Locked media (FL-34). `withLocked` is for writes that must see every
 * observation (merging), never for a response.
 */
type PetListOptions = {
  withHidden: boolean;
  forSync?: boolean;
  id?: string | string[];
} & HiddenContentQueryOptions &
  LockedVisibilityOptions;
export type PetLockedOptions = LockedVisibilityOptions &
  HiddenContentQueryOptions & {
    withLocked?: boolean;
    forSync?: boolean;
    observationId?: string | string[];
  };
export interface PetReviewCandidate {
  id: string;
  score: number;
  petId: string;
  assetId: string;
  /** The asset's current checksum, which a review answer names so it lands on this original (FL-58). */
  assetChecksum: Buffer;
  detectionId: string;
  detectedSpecies: string | null;
  modelName: string;
  modelRevision: string;
  boundingBoxX1: number;
  boundingBoxY1: number;
  boundingBoxX2: number;
  boundingBoxY2: number;
  imageWidth: number;
  imageHeight: number;
}
/**
 * Pet identities and recognition review (FL-58).
 *
 * Every read and write here is filtered by `pet.ownerId` (and, for anything reached
 * through an asset, by `asset.ownerId`). The repository never widens access on its own;
 * the service still performs the asset access check before annotating an asset, but a
 * bug there cannot leak another account's pets through these queries.
 *
 * This repository carries no `@GenerateSql` decorators, matching the other fork-owned
 * repositories (`smart-album`, `media-health`), so it adds no file under `src/queries`.
 */
@Injectable()
export class PetRepository {
  constructor(
    @InjectKysely()
    private db: Kysely<DB>,
    private logger: LoggingRepository,
  ) {
    this.db = publicationDatabase(db);
    this.logger.setContext(PetRepository.name);
  }
  /**
   * The same database, typed with the embeddings table. That table stays out of `DB`, as the desktop
   * worker's tables do: one more table there and checking a transaction against `Kysely<DB>` passes
   * TypeScript's union limit (TS2590) in unrelated repositories.
   */
  private get embeddings() {
    return this.db as unknown as Kysely<DB & { pet_detection_embedding: PetDetectionEmbeddingTable }>;
  }
  // ---------------------------------------------------------------- durable: identity
  /**
   * The owner's pets. With a hidden-content filter (a session that is not unlocked while the owner
   * suppresses content, FL-58) a pet behaves like a suppressed person or tag: a pet the owner
   * suppressed is left out, so is a pet whose every confirmed photo is hidden, and the count covers
   * only the photos that session may see. A pet with no confirmed photo yet stays listed, as an
   * empty tag does. The count includes the owner's Locked photos only in their elevated session
   * (`lockedOwnerId`, FL-34).
   */
  getAll(
    ownerId: string,
    { withHidden, lockedOwnerId, forSync, id, ...privacy }: PetListOptions,
  ): Promise<PetWithCounts[]> {
    const hiddenContent = getHiddenContentFilter(privacy);
    const visiblePhoto = hiddenContent
      ? sql<boolean>`not ${hiddenContentAssetIdExists(sql.ref('pet_observation.assetId'), hiddenContent)}`
      : undefined;
    const suppressedPetIds = hiddenContent?.petIds ?? [];
    const petCounts = this.db
      .selectFrom('pet_observation')
      .innerJoin('pet as count_pet', 'count_pet.id', 'pet_observation.petId')
      .innerJoin('asset', 'asset.id', 'pet_observation.assetId')
      .where('count_pet.ownerId', '=', ownerId)
      .$if(!!id, (qb) =>
        Array.isArray(id)
          ? qb.where('pet_observation.petId', '=', anyUuid(id))
          : qb.where('pet_observation.petId', '=', id!),
      )
      .where('pet_observation.state', '=', PetObservationState.Confirmed)
      .where('asset.deletedAt', 'is', null)
      .where(libraryScopePredicate(LibraryScope.Personal))
      .$if(!!forSync, (qb) => qb.where('asset.ownerId', '=', ownerId))
      .where((eb) => lockedOwnerScope(eb, lockedOwnerId))
      .$if(!!visiblePhoto, (qb) => qb.where(visiblePhoto!))
      .select((eb) => [
        'pet_observation.petId as petId',
        eb.fn.countAll<number>().as('assetCount'),
        eb.fn.max('asset.fileCreatedAt').as('lastSeenAt'),
      ])
      .groupBy('pet_observation.petId')
      .as('pet_counts');

    return (
      this.db
        .selectFrom('pet')
        .leftJoin(petCounts, 'pet_counts.petId', 'pet.id')
        .selectAll('pet')
        .$if(!!id, (qb) => (Array.isArray(id) ? qb.where('pet.id', '=', anyUuid(id)) : qb.where('pet.id', '=', id!)))
        .$if(!!forSync, (qb) =>
          qb.select((eb) =>
            eb
              .selectFrom('asset')
              .select('asset.id')
              .whereRef('asset.id', '=', 'pet.featuredAssetId')
              .where('asset.ownerId', '=', ownerId)
              .where('asset.deletedAt', 'is', null)
              .where(libraryScopePredicate(LibraryScope.Personal))
              .where((inner) => inner.not(isLockedAsset(inner)))
              .$if(!!hiddenContent, (inner) =>
                inner.where(sql<boolean>`not ${hiddenContentAssetIdExists(sql.ref('asset.id'), hiddenContent!)}`),
              )
              .as('featuredAssetId'),
          ),
        )
        .select([
          sql<number>`coalesce(pet_counts."assetCount", 0)::int`.as('assetCount'),
          sql<Date | null>`pet_counts."lastSeenAt"`.as('lastSeenAt'),
        ])
        .where('pet.ownerId', '=', ownerId)
        .$if(!withHidden, (qb) => qb.where('pet.isHidden', '=', false))
        .$if(suppressedPetIds.length > 0, (qb) =>
          qb.where((eb) => eb.not(eb('pet.id', '=', anyUuid(suppressedPetIds)))),
        )
        .$if(!!visiblePhoto, (qb) =>
          qb.where((eb) => {
            const confirmed = () =>
              eb
                .selectFrom('pet_observation')
                .select('pet_observation.id')
                .whereRef('pet_observation.petId', '=', 'pet.id')
                .where('pet_observation.state', '=', PetObservationState.Confirmed);
            return eb.or([eb.not(eb.exists(confirmed())), eb.exists(confirmed().where(visiblePhoto!))]);
          }),
        )
        .$if(!!forSync, (qb) =>
          qb.where((eb) => {
            const confirmed = () =>
              eb
                .selectFrom('pet_observation')
                .select('pet_observation.id')
                .whereRef('pet_observation.petId', '=', 'pet.id')
                .where('pet_observation.state', '=', PetObservationState.Confirmed);
            const visible = confirmed()
              .innerJoin('asset', 'asset.id', 'pet_observation.assetId')
              .where('asset.ownerId', '=', ownerId)
              .where('asset.deletedAt', 'is', null)
              .where(libraryScopePredicate(LibraryScope.Personal))
              .where((inner) => lockedOwnerScope(inner, lockedOwnerId))
              .$if(!!visiblePhoto, (inner) => inner.where(visiblePhoto!));
            return eb.or([eb.not(eb.exists(confirmed())), eb.exists(visible)]);
          }),
        )
        // Favorites first and then oldest first, which is a stable order for paging. The
        // display order the design asks for (favorites, named alphabetically, unnamed last)
        // is applied in `web/src/lib/frameleaf/pets.ts`, where it is unit tested and where
        // the locale-aware comparison belongs.
        .orderBy('pet.isFavorite', 'desc')
        .orderBy('pet.createdAt', 'asc')
        .execute()
        .then((rows) => rows.map((row) => ({ ...row, assetCount: Number(row.assetCount ?? 0) })))
    );
  }
  /** Owner-scoped by construction: a wrong owner gets `undefined`, never another's pet. */
  getById(
    ownerId: string,
    id: string,
    { lockedOwnerId, ...privacy }: LockedVisibilityOptions & HiddenContentQueryOptions = {},
  ): Promise<PetWithCounts | undefined> {
    return this.db
      .selectFrom('pet')
      .selectAll('pet')
      .select((eb) =>
        eb
          .selectFrom('pet_observation')
          .innerJoin('asset', 'asset.id', 'pet_observation.assetId')
          .whereRef('pet_observation.petId', '=', 'pet.id')
          .where('pet_observation.state', '=', PetObservationState.Confirmed)
          .where('asset.deletedAt', 'is', null)
          .where(libraryScopePredicate(LibraryScope.Personal))
          .$call((qb) => withHiddenContentFilter(qb, privacy))
          .where((eb) => lockedOwnerScope(eb, lockedOwnerId))
          .select((inner) => inner.fn.countAll<number>().as('count'))
          .as('assetCount'),
      )
      .where('pet.id', '=', id)
      .where('pet.ownerId', '=', ownerId)
      .executeTakeFirst()
      .then((row) => (row ? { ...row, assetCount: Number(row.assetCount ?? 0) } : undefined));
  }
  getByIds(ownerId: string, ids: string[]): Promise<Pet[]> {
    if (ids.length === 0) {
      return Promise.resolve([]);
    }
    return this.db.selectFrom('pet').selectAll().where('id', 'in', ids).where('ownerId', '=', ownerId).execute();
  }
  create(pet: Insertable<PetTable>): Promise<Pet> {
    return this.db.insertInto('pet').values(pet).returningAll().executeTakeFirstOrThrow();
  }
  update(ownerId: string, id: string, pet: Updateable<PetTable>): Promise<Pet | undefined> {
    return this.db
      .updateTable('pet')
      .set({ ...pet, updatedAt: new Date() })
      .where('id', '=', id)
      .where('ownerId', '=', ownerId)
      .returningAll()
      .executeTakeFirst();
  }
  /**
   * Moves a pet's featured photo from `from` to `to` only while it is still `from` (null: none set),
   * so a cover the owner picks in the meantime is never overwritten.
   */
  async replaceFeaturedAsset(ownerId: string, id: string, from: string | null, to: string | null): Promise<void> {
    await this.db
      .updateTable('pet')
      .set({ featuredAssetId: to, updatedAt: new Date() })
      .where('id', '=', id)
      .where('ownerId', '=', ownerId)
      .where('featuredAssetId', from === null ? 'is' : '=', from)
      .execute();
  }

  /** Covers on photos in the Trash, among these or all, move to another photo of the pet (FL-2127). */
  releaseTrashedCovers(assetIds?: string[]): Promise<void> {
    return releaseTrashedPetCovers(this.db, assetIds);
  }

  /** Pets without a cover take one again once one of these photos is back from the Trash (FL-2127). */
  fillCovers(assetIds: string[]): Promise<void> {
    return fillPetCovers(this.db, assetIds);
  }

  /** Deletes a pet and its observations, and keeps both for `undoChange` as the change `changeId`. */
  async delete(ownerId: string, id: string, changeId: string = randomUUID()): Promise<PetChangeResult> {
    return this.db.transaction().execute(async (tx) => {
      const pet = await tx
        .selectFrom('pet')
        .selectAll()
        .where('id', '=', id)
        .where('ownerId', '=', ownerId)
        .forUpdate()
        .executeTakeFirst();
      if (!pet) {
        return 'missing';
      }
      const observations = await tx.selectFrom('pet_observation').selectAll().where('petId', '=', id).execute();
      const step = {
        pet: storePet(pet),
        moved: [],
        dropped: observations.map((observation) => storeObservation(observation)),
        promoted: [],
        at: (await petChangeTime(tx, ownerId, observations)).toISOString(),
      };
      if (!(await recordPetChange(tx, ownerId, { id: changeId, targetId: null, steps: [step] }))) {
        return 'conflict';
      }
      await tx.deleteFrom('pet').where('id', '=', id).where('ownerId', '=', ownerId).execute();
      return 'done';
    });
  }

  /** The merges and deletes of the last 30 days this owner can undo now, newest first. */
  getChanges(ownerId: string, options: HiddenContentQueryOptions = {}): Promise<PetChange[]> {
    return getPetChanges(this.db, ownerId, options);
  }

  undoChange(ownerId: string, changeId: string, options: HiddenContentQueryOptions = {}): Promise<PetChangeUndo> {
    return this.db.transaction().execute((tx) => undoPetChange(tx, ownerId, changeId, options));
  }

  pruneChanges(): Promise<void> {
    return pruneExpiredPetChanges(this.db);
  }
  /** Whether an asset is one this owner may be shown as a pet's featured photo. */
  async isOwnedAsset(ownerId: string, assetId: string): Promise<boolean> {
    const row = await this.db
      .selectFrom('asset')
      .select('asset.id')
      .where('asset.id', '=', assetId)
      .where('asset.ownerId', '=', ownerId)
      .where('asset.deletedAt', 'is', null)
      .executeTakeFirst();
    return !!row;
  }
  /** Whether an asset is this owner's own and locked (FL-34), which is never a featured photo (FL-53). */
  async isOwnLockedAsset(ownerId: string, assetId: string): Promise<boolean> {
    const row = await this.db
      .selectFrom('asset')
      .select('asset.id')
      .where('asset.id', '=', assetId)
      .where('asset.ownerId', '=', ownerId)
      .where((eb) => isLockedAsset(eb))
      .executeTakeFirst();
    return !!row;
  }
  // ------------------------------------------------------------- durable: observations
  getObservations(
    ownerId: string,
    petId: string | string[],
    options: PetLockedOptions = {},
  ): Promise<PetObservation[]> {
    return this.db
      .selectFrom('pet_observation')
      .innerJoin('pet', 'pet.id', 'pet_observation.petId')
      .innerJoin('asset', 'asset.id', 'pet_observation.assetId')
      .selectAll('pet_observation')
      .where('pet_observation.petId', Array.isArray(petId) ? 'in' : '=', petId)
      .$if(!!options.observationId, (qb) =>
        Array.isArray(options.observationId)
          ? qb.where('pet_observation.id', '=', anyUuid(options.observationId))
          : qb.where('pet_observation.id', '=', options.observationId!),
      )
      .$if(!!options.forSync, (qb) => qb.where('asset.ownerId', '=', ownerId))
      .$if(!options.withLocked, (qb) => qb.where('asset.deletedAt', 'is', null))
      .$call((qb) => withHiddenContentFilter(qb, options))
      .where('pet.ownerId', '=', ownerId)
      .$if(!options.withLocked, (qb) => qb.where((eb) => lockedOwnerScope(eb, options.lockedOwnerId)))
      .orderBy('pet_observation.createdAt', 'desc')
      .execute();
  }
  getObservationById(
    ownerId: string,
    id: string,
    { lockedOwnerId }: LockedVisibilityOptions = {},
  ): Promise<PetObservation | undefined> {
    return this.db
      .selectFrom('pet_observation')
      .innerJoin('pet', 'pet.id', 'pet_observation.petId')
      .innerJoin('asset', 'asset.id', 'pet_observation.assetId')
      .selectAll('pet_observation')
      .where('pet_observation.id', '=', id)
      .where('pet.ownerId', '=', ownerId)
      .where((eb) => lockedOwnerScope(eb, lockedOwnerId))
      .executeTakeFirst();
  }
  /**
   * Record or replace the owner's decision about one (pet, asset) pair.
   *
   * Upsert rather than insert: answering the same pairing again is a correction, not a
   * duplicate, and the unique constraint makes that explicit. Nothing in the recognition
   * path calls this.
   */
  upsertObservation(
    observation: Omit<Insertable<PetObservationTable>, 'sourceChecksum' | 'staleAt'>,
  ): Promise<PetObservation> {
    // FL-58: the decision records the checksum of the original as it is now, read in the same
    // statement, and a fresh decision is never stale.
    const sourceChecksum = this.db
      .selectFrom('asset')
      .select('asset.checksum')
      .where('asset.id', '=', observation.assetId);
    return this.db
      .insertInto('pet_observation')
      .values({ ...observation, sourceChecksum, staleAt: null, updatedAt: petAnswerTime(observation.petId) })
      .onConflict((oc) =>
        oc.columns(['petId', 'assetId']).doUpdateSet((eb) => ({
          state: observation.state,
          source: observation.source,
          boundingBoxX1: observation.boundingBoxX1 ?? null,
          boundingBoxY1: observation.boundingBoxY1 ?? null,
          boundingBoxX2: observation.boundingBoxX2 ?? null,
          boundingBoxY2: observation.boundingBoxY2 ?? null,
          imageWidth: observation.imageWidth ?? null,
          imageHeight: observation.imageHeight ?? null,
          sourceChecksum: eb.ref('excluded.sourceChecksum'),
          staleAt: null,
          // Later than the answer it replaces, also one that a merge moved here a moment ago.
          updatedAt: sql<Date>`greatest(excluded."updatedAt", pet_observation."updatedAt" + interval '1 millisecond')`,
        })),
      )
      .returningAll()
      .executeTakeFirstOrThrow();
  }
  /** The current checksum of one of this owner's assets, or undefined when it is not theirs. */
  async getOwnedAssetChecksum(ownerId: string, assetId: string): Promise<Buffer | undefined> {
    const row = await this.db
      .selectFrom('asset')
      .select('asset.checksum')
      .where('asset.id', '=', assetId)
      .where('asset.ownerId', '=', ownerId)
      .executeTakeFirst();
    return row?.checksum;
  }
  /**
   * This owner's decisions about one asset, for the viewer's "Pets in this photo". Only the owner's
   * pets appear; a Locked asset is left out unless the owner's session is elevated.
   */
  getObservationsForAsset(
    ownerId: string,
    assetId: string,
    { lockedOwnerId }: LockedVisibilityOptions = {},
  ): Promise<PetObservation[]> {
    return this.db
      .selectFrom('pet_observation')
      .innerJoin('pet', 'pet.id', 'pet_observation.petId')
      .innerJoin('asset', 'asset.id', 'pet_observation.assetId')
      .selectAll('pet_observation')
      .where('pet_observation.assetId', '=', assetId)
      .where('pet.ownerId', '=', ownerId)
      .where((eb) => lockedOwnerScope(eb, lockedOwnerId))
      .orderBy('pet_observation.createdAt', 'asc')
      .execute();
  }
  /**
   * After an original was replaced (FL-58): every drawn region on it whose recorded checksum no
   * longer matches is marked stale for review. Nothing is deleted and no state changes, so the
   * identity the owner confirmed stays confirmed. Returns how many were flagged.
   */
  async flagStaleRegions(assetId: string): Promise<number> {
    const result = await this.db
      .updateTable('pet_observation')
      .set({ staleAt: new Date() })
      .from('asset')
      .whereRef('asset.id', '=', 'pet_observation.assetId')
      .where('pet_observation.assetId', '=', assetId)
      .where('pet_observation.boundingBoxX1', 'is not', null)
      .where('pet_observation.sourceChecksum', 'is not', null)
      .where('pet_observation.staleAt', 'is', null)
      .whereRef('pet_observation.sourceChecksum', '!=', 'asset.checksum')
      .executeTakeFirst();
    return Number(result.numUpdatedRows ?? 0);
  }
  /**
   * The owner filter is repeated in the delete itself, not left to the caller's earlier
   * read, so a row that changed owner between the two statements is still not removed.
   */
  async deleteObservation(ownerId: string, id: string): Promise<boolean> {
    const result = await this.db
      .deleteFrom('pet_observation')
      .where('id', '=', id)
      .where('petId', 'in', this.db.selectFrom('pet').select('pet.id').where('pet.ownerId', '=', ownerId))
      .executeTakeFirst();
    return Number(result.numDeletedRows ?? 0) > 0;
  }
  /** Durable decisions this owner has made, optionally scoped to candidate `assetIds` for the review queue. */
  async getDecisions(
    ownerId: string,
    assetIds?: string[],
  ): Promise<
    Array<
      {
        id: string;
        assetId: string;
        petId: string;
        state: PetObservationState;
        staleAt: Date | null;
      } & Nullable<PetRegion>
    >
  > {
    if (assetIds && assetIds.length === 0) {
      return [];
    }
    return this.db
      .selectFrom('pet_observation')
      .innerJoin('pet', 'pet.id', 'pet_observation.petId')
      .select([
        'pet_observation.id as id',
        'pet_observation.assetId as assetId',
        'pet_observation.petId as petId',
        'pet_observation.state as state',
        'pet_observation.staleAt as staleAt',
      ])
      .select(OBSERVATION_REGION)
      .where('pet.ownerId', '=', ownerId)
      .$if(Boolean(assetIds), (qb) => qb.where('pet_observation.assetId', '=', anyUuid(assetIds!)))
      .execute();
  }
  /** The owner's decisions about one asset, in either direction: those pets are never proposed for it. */
  getDecisionsForAsset(
    ownerId: string,
    assetId: string,
  ): Promise<
    Array<
      { petId: string; state: PetObservationState; species: PetSpecies; staleAt: Date | null } & Nullable<PetRegion>
    >
  > {
    return this.db
      .selectFrom('pet_observation')
      .innerJoin('pet', 'pet.id', 'pet_observation.petId')
      .select([
        'pet_observation.petId as petId',
        'pet_observation.state as state',
        'pet.species as species',
        'pet_observation.staleAt as staleAt',
      ])
      .select(OBSERVATION_REGION)
      .where('pet.ownerId', '=', ownerId)
      .where('pet_observation.assetId', '=', assetId)
      .execute();
  }
  // ------------------------------------------------------------------- merge (durable)
  /**
   * Move the whole durable side of these pets onto another, inside one transaction: one request is one
   * change, undone as a whole, and nothing is merged unless every pet is still there.
   *
   * Plan from current decisions under row locks; the conflict rule stays in `planObservationMerge`.
   */
  async mergeInto(
    ownerId: string,
    { sourceIds, targetId, changeId = randomUUID() }: { sourceIds: string[]; targetId: string; changeId?: string },
  ): Promise<PetChangeResult> {
    return this.db.transaction().execute(async (tx) => {
      const petIds = [targetId, ...sourceIds];
      const owned = await tx
        .selectFrom('pet')
        .selectAll()
        .where('id', 'in', petIds)
        .where('ownerId', '=', ownerId)
        .orderBy('id')
        .forUpdate()
        .execute();
      if (owned.length !== petIds.length) {
        // Re-checked inside the transaction so a concurrent delete or owner change
        // cannot let a merge land on a pet the caller no longer owns.
        return 'missing';
      }
      const observations = await tx
        .selectFrom('pet_observation')
        .selectAll()
        .where('petId', 'in', petIds)
        .orderBy('id')
        .forUpdate()
        .execute();

      const now = await petChangeTime(tx, ownerId, observations);
      let answers = observations.filter(({ petId }) => petId === targetId);
      const plans = sourceIds.map((sourceId) => {
        const own = observations.filter(({ petId }) => petId === sourceId);
        const plan = planObservationMerge(own, answers);
        const [reassign, promote, discard] = [plan.reassign, plan.promote, plan.discard].map((ids) => new Set(ids));
        const moved = own.filter(({ id }) => reassign.has(id));
        const step: PetChangeStep = {
          pet: storePet(owned.find(({ id }) => id === sourceId)!),
          moved: moved.map((observation) => storeObservation(observation)),
          dropped: own.filter(({ id }) => discard.has(id)).map((observation) => storeObservation(observation)),
          promoted: answers
            .filter(({ id }) => promote.has(id))
            .map(({ assetId, updatedAt }) => ({ assetId, updatedAt })),
          at: now.toISOString(),
        };
        // The next pet meets what this one left behind.
        answers = [
          ...answers.map((answer) =>
            promote.has(answer.id) ? { ...answer, state: PetObservationState.Confirmed, updatedAt: now } : answer,
          ),
          ...moved.map((answer) => ({ ...answer, petId: targetId, updatedAt: now })),
        ];
        return { plan, step };
      });
      const targetCover = owned.find(({ id }) => id === targetId)!.featuredAssetId;
      const steps = plans.map(({ step }) => step);
      if (!(await recordPetChange(tx, ownerId, { id: changeId, targetId, targetCover, steps }))) {
        return 'conflict';
      }

      const discard = plans.flatMap(({ plan }) => plan.discard);
      const promote = plans.flatMap(({ plan }) => plan.promote);
      const reassign = plans.flatMap(({ plan }) => plan.reassign);
      if (discard.length > 0) {
        await tx.deleteFrom('pet_observation').where('id', 'in', discard).execute();
      }
      if (promote.length > 0) {
        await tx
          .updateTable('pet_observation')
          .set({ state: PetObservationState.Confirmed, updatedAt: now })
          .where('id', 'in', promote)
          .execute();
      }
      if (reassign.length > 0) {
        await tx
          .updateTable('pet_observation')
          .set({ petId: targetId, updatedAt: now })
          .where('id', 'in', reassign)
          .execute();
      }
      // The candidates of the disappearing pets are replaceable; they go with them.
      await tx.deleteFrom('pet').where('id', 'in', sourceIds).where('ownerId', '=', ownerId).execute();
      return 'done';
    });
  }
  // ----------------------------------------------------------- replaceable: model side
  /**
   * The review queue: proposals over this owner's own assets and this owner's own pets.
   *
   * Durable decisions are NOT filtered out here; the service applies
   * `filterReviewedCandidates`, so the rule that a rejection survives reprocessing is a
   * tested pure function rather than a join nobody reads.
   */
  getCandidates(
    ownerId: string,
    limit: number,
    { lockedOwnerId }: LockedVisibilityOptions = {},
  ): Promise<PetReviewCandidate[]> {
    // Answered pairs, and whole-photo proposals for photos with a confirmed pet, are left out before the
    // limit, so they never crowd out the proposals still waiting; `filterReviewedCandidates` states the
    // same rule. A proposal for one placed animal stays when another animal in the photo was named, and
    // goes once that animal itself was (FL-1880).
    return this.db
      .selectFrom('pet_candidate')
      .innerJoin('pet_detection', 'pet_detection.id', 'pet_candidate.detectionId')
      .innerJoin('pet', 'pet.id', 'pet_candidate.petId')
      .innerJoin('asset', 'asset.id', 'pet_detection.assetId')
      .select([
        'pet_candidate.id as id',
        'pet_candidate.score as score',
        'pet_candidate.petId as petId',
        'pet_detection.id as detectionId',
        'pet_detection.assetId as assetId',
        'asset.checksum as assetChecksum',
        'pet_detection.species as detectedSpecies',
        'pet_detection.modelName as modelName',
        'pet_detection.modelRevision as modelRevision',
        'pet_detection.boundingBoxX1 as boundingBoxX1',
        'pet_detection.boundingBoxY1 as boundingBoxY1',
        'pet_detection.boundingBoxX2 as boundingBoxX2',
        'pet_detection.boundingBoxY2 as boundingBoxY2',
        'pet_detection.imageWidth as imageWidth',
        'pet_detection.imageHeight as imageHeight',
      ])
      .where('pet.ownerId', '=', ownerId)
      .where('asset.ownerId', '=', ownerId)
      .where(libraryScopePredicate(LibraryScope.Personal))
      .where('asset.deletedAt', 'is', null)
      .where((eb) => lockedOwnerScope(eb, lockedOwnerId))
      .where(({ not, exists, selectFrom }) =>
        not(
          exists(
            selectFrom('pet_observation')
              .innerJoin('pet as decided', 'decided.id', 'pet_observation.petId')
              .select('pet_observation.id')
              .where('decided.ownerId', '=', ownerId)
              .whereRef('pet_observation.assetId', '=', 'pet_detection.assetId')
              .where((eb) =>
                eb.or([
                  eb.and([
                    eb('pet_observation.state', '=', PetObservationState.Confirmed),
                    eb.or([WHOLE_PHOTO_DETECTION, NAMED_THIS_ANIMAL]),
                  ]),
                  eb('pet_observation.petId', '=', eb.ref('pet_candidate.petId')),
                ]),
              ),
          ),
        ),
      )
      .limit(limit)
      .execute()
      .then((rows) => rows.map((row) => ({ ...row, score: Number(row.score ?? 0) })));
  }
  getCandidateById(
    ownerId: string,
    id: string,
    { lockedOwnerId }: LockedVisibilityOptions = {},
  ): Promise<PetReviewCandidate | undefined> {
    return this.db
      .selectFrom('pet_candidate')
      .innerJoin('pet_detection', 'pet_detection.id', 'pet_candidate.detectionId')
      .innerJoin('pet', 'pet.id', 'pet_candidate.petId')
      .innerJoin('asset', 'asset.id', 'pet_detection.assetId')
      .select([
        'pet_candidate.id as id',
        'pet_candidate.score as score',
        'pet_candidate.petId as petId',
        'pet_detection.id as detectionId',
        'pet_detection.assetId as assetId',
        'asset.checksum as assetChecksum',
        'pet_detection.species as detectedSpecies',
        'pet_detection.modelName as modelName',
        'pet_detection.modelRevision as modelRevision',
        'pet_detection.boundingBoxX1 as boundingBoxX1',
        'pet_detection.boundingBoxY1 as boundingBoxY1',
        'pet_detection.boundingBoxX2 as boundingBoxX2',
        'pet_detection.boundingBoxY2 as boundingBoxY2',
        'pet_detection.imageWidth as imageWidth',
        'pet_detection.imageHeight as imageHeight',
      ])
      .where('pet_candidate.id', '=', id)
      .where('pet.ownerId', '=', ownerId)
      .where('asset.ownerId', '=', ownerId)
      .where(libraryScopePredicate(LibraryScope.Personal))
      .where((eb) => lockedOwnerScope(eb, lockedOwnerId))
      .executeTakeFirst()
      .then((row) => (row ? { ...row, score: Number(row.score ?? 0) } : undefined));
  }
  /**
   * Remove the proposals the owner just answered. Only the named pets' proposals go: a detection
   * made on the whole photo (FL-58, CLIP) can carry proposals for several pets that are all in it,
   * and answering one says nothing about the others.
   */
  async deleteCandidates(detectionId: string, petIds: string[]): Promise<void> {
    if (petIds.length === 0) {
      return;
    }
    await this.db
      .deleteFrom('pet_candidate')
      .where('detectionId', '=', detectionId)
      .where('petId', 'in', petIds)
      .execute();
  }
  /** FL-1880: the owner named the one animal this detection places, so every other proposal for it is moot. */
  async deleteDetectionCandidates(detectionId: string): Promise<void> {
    await this.db.deleteFrom('pet_candidate').where('detectionId', '=', detectionId).execute();
  }
  getDetectionsForAsset(assetId: string): Promise<PetDetection[]> {
    return this.db.selectFrom('pet_detection').selectAll().where('assetId', '=', assetId).execute();
  }
  /**
   * Replace the model side for one asset.
   *
   * `detectionIds` is always a list of `pet_detection` ids, so the cascade reaches
   * `pet_candidate` and stops. Nothing in this method can touch `pet` or
   * `pet_observation`; that is what makes a recognition rerun safe for manual choices.
   */
  async replaceDetections(
    assetId: string,
    detectionIds: string[],
    detections: Array<Omit<Insertable<PetDetectionTable>, 'assetId'>>,
  ): Promise<PetDetection[]> {
    return this.db.transaction().execute(async (tx) => {
      if (detectionIds.length > 0) {
        await tx.deleteFrom('pet_detection').where('id', 'in', detectionIds).where('assetId', '=', assetId).execute();
      }
      if (detections.length === 0) {
        return [];
      }
      return tx
        .insertInto('pet_detection')
        .values(detections.map((detection) => ({ ...detection, assetId })))
        .returningAll()
        .execute();
    });
  }
  /** FL-1880: the identity embedding of each animal just written by `replaceDetections`. */
  async insertDetectionEmbeddings(embeddings: Array<{ detectionId: string; embedding: number[] }>): Promise<void> {
    if (embeddings.length > 0) {
      await this.embeddings.insertInto('pet_detection_embedding').values(embeddings).execute();
    }
  }
  /**
   * FL-1880: the animals this run's models already placed in these photos, with their embeddings. A photo
   * with no row here has not been read by this run since it last changed (or held nothing the detector knows).
   */
  getStoredAnimals(assetIds: string[], run: ModelRevision) {
    if (assetIds.length === 0) {
      return Promise.resolve([]);
    }
    return (
      this.embeddings
        .selectFrom('pet_detection')
        .innerJoin('pet_detection_embedding', 'pet_detection_embedding.detectionId', 'pet_detection.id')
        .select([
          'pet_detection.id',
          'pet_detection.assetId',
          'pet_detection.species',
          'pet_detection.score',
          'pet_detection.createdAt',
          'pet_detection.boundingBoxX1',
          'pet_detection.boundingBoxY1',
          'pet_detection.boundingBoxX2',
          'pet_detection.boundingBoxY2',
          'pet_detection.imageWidth',
          'pet_detection.imageHeight',
          'pet_detection_embedding.embedding',
        ])
        .innerJoin('asset', 'asset.id', 'pet_detection.assetId')
        // An original replaced since (FL-58) is another picture: its animals are looked for again.
        .whereRef('pet_detection.createdAt', '>', 'asset.updatedAt')
        .where('pet_detection.assetId', '=', anyUuid(assetIds))
        .where('pet_detection.modelName', '=', run.modelName)
        .where('pet_detection.modelRevision', '=', run.modelRevision)
        .execute()
    );
  }
  /**
   * FL-1880: the upright, unedited preview the detector reads, as face detection does. Locked media has
   * none here: it is never sent for pet recognition.
   */
  async getAnimalPreviewPath(assetId: string): Promise<string | undefined> {
    const row = await this.db
      .selectFrom('asset_file')
      .innerJoin('asset', 'asset.id', 'asset_file.assetId')
      .select('asset_file.path')
      .where('asset_file.assetId', '=', assetId)
      .where('asset_file.type', '=', AssetFileType.Preview)
      .where('asset_file.isEdited', '=', false)
      .where('asset.deletedAt', 'is', null)
      .where(libraryScopePredicate(LibraryScope.Personal))
      .where((eb) => isNotLockedAsset(eb))
      .executeTakeFirst();
    return row?.path;
  }
  async upsertCandidates(candidates: Array<Insertable<PetCandidateTable>>): Promise<void> {
    if (candidates.length === 0) {
      return;
    }
    await this.db
      .insertInto('pet_candidate')
      .values(candidates)
      .onConflict((oc) =>
        oc.columns(['detectionId', 'petId']).doUpdateSet((eb) => ({ score: eb.ref('excluded.score') })),
      )
      .execute();
  }
  // --------------------------------------------------------- recognition inputs (FL-58)
  /**
   * One asset as pet recognition reads it: its owner, whether it may be read at all, its size for
   * the whole-photo region and its CLIP embedding from smart search. No embedding, no recognition.
   */
  getRecognitionAsset(assetId: string): Promise<RecognitionAsset | undefined> {
    return this.db
      .selectFrom('asset')
      .where(libraryScopePredicate(LibraryScope.Personal))
      .innerJoin('smart_search', 'smart_search.assetId', 'asset.id')
      .leftJoin('asset_exif', 'asset_exif.assetId', 'asset.id')
      .select([
        'asset.id',
        'asset.ownerId',
        'asset.visibility',
        'asset.deletedAt',
        'asset.updatedAt',
        'asset.width',
        'asset.height',
        'asset_exif.exifImageWidth',
        'asset_exif.exifImageHeight',
        sql<string>`smart_search.embedding::text`.as('embedding'),
      ])
      .where('asset.id', '=', assetId)
      .executeTakeFirst();
  }
  /**
   * What the owner has confirmed each of their visible pets in, as CLIP embeddings: at most
   * `perPet` photos per pet, newest decisions first. A region flagged stale still names the right
   * pet for the photo, so it counts; the photo being recognised never counts for itself.
   */
  async getRecognitionReferences(
    ownerId: string,
    excludeAssetId: string,
    perPet: number,
  ): Promise<
    Array<
      {
        petId: string;
        species: PetSpecies;
        embedding: string;
        assetId: string;
        staleAt: Date | null;
        assetUpdatedAt: Date;
      } & Nullable<PetRegion>
    >
  > {
    const rows = await this.db
      .selectFrom((eb) =>
        eb
          .selectFrom('pet_observation')
          .innerJoin('pet', 'pet.id', 'pet_observation.petId')
          .innerJoin('asset', 'asset.id', 'pet_observation.assetId')
          .innerJoin('smart_search', 'smart_search.assetId', 'pet_observation.assetId')
          .select([
            'pet.id as petId',
            'pet.species as species',
            'pet_observation.assetId as assetId',
            'pet_observation.staleAt as staleAt',
            'asset.updatedAt as assetUpdatedAt',
            sql<string>`smart_search.embedding::text`.as('embedding'),
          ])
          .select(OBSERVATION_REGION)
          .select([
            sql<number>`row_number() over (partition by pet.id order by pet_observation."updatedAt" desc)`.as('rank'),
          ])
          .where('pet.ownerId', '=', ownerId)
          .where('pet.isHidden', '=', false)
          .where('pet_observation.state', '=', PetObservationState.Confirmed)
          .where('pet_observation.assetId', '!=', excludeAssetId)
          .where('asset.ownerId', '=', ownerId)
          .where(libraryScopePredicate(LibraryScope.Personal))
          .where('asset.deletedAt', 'is', null)
          .as('ranked'),
      )
      .selectAll('ranked')
      .where('ranked.rank', '<=', perPet)
      .execute();
    return rows as Array<
      {
        petId: string;
        species: PetSpecies;
        embedding: string;
        assetId: string;
        staleAt: Date | null;
        assetUpdatedAt: Date;
      } & Nullable<PetRegion>
    >;
  }
  /** Whether this owner has confirmed any visible pet in any photo, which recognition needs to start. */
  async hasConfirmedObservations(ownerId: string): Promise<boolean> {
    const row = await this.db
      .selectFrom('pet_observation')
      .innerJoin('pet', 'pet.id', 'pet_observation.petId')
      .select('pet_observation.id')
      .where('pet.ownerId', '=', ownerId)
      .where('pet.isHidden', '=', false)
      .where('pet_observation.state', '=', PetObservationState.Confirmed)
      .limit(1)
      .executeTakeFirst();
    return !!row;
  }
  /** The owners with at least one confirmed pet photo; only their libraries are worth a run. */
  async getOwnersWithConfirmedPets(): Promise<string[]> {
    const rows = await this.db
      .selectFrom('pet')
      .innerJoin('pet_observation', 'pet_observation.petId', 'pet.id')
      .select('pet.ownerId')
      .where('pet.isHidden', '=', false)
      .where('pet_observation.state', '=', PetObservationState.Confirmed)
      .groupBy('pet.ownerId')
      .execute();
    return rows.map(({ ownerId }) => ownerId);
  }
  selectionForPetRecognition(runs: Array<{ ownerId: string; id: string }>) {
    return this.db
      .selectFrom('asset')
      .where(libraryScopePredicate(LibraryScope.Personal))
      .innerJoin('smart_search', 'smart_search.assetId', 'asset.id')
      .innerJoin(
        sql<{
          ownerId: string;
          id: string;
        }>`(select * from jsonb_to_recordset(${JSON.stringify(runs)}::text::jsonb) as selected_runs("ownerId" uuid, id uuid))`.as(
          'r',
        ),
        (join) => join.onRef('r.ownerId', '=', 'asset.ownerId'),
      )
      .select(['asset.id', sql<Record<string, unknown>>`jsonb_build_object('runId', r.id)`.as('data')])
      .where('asset.deletedAt', 'is', null)
      .where((eb) => isNotLockedAsset(eb));
  }

  async setSelectedRunAssets(runId: string, queueRunId: string) {
    const {
      rows: [count],
    } = await sql<{ count: number }>`select count(*)::int count from job
      where "runId" = ${queueRunId}::uuid and name = ${JobName.PetRecognition} and data->>'runId' = ${runId}`.execute(
      this.db,
    );
    await this.setRunAssets(runId, count.count);
  }

  /** Every asset of one owner that has a CLIP embedding and is not in the trash. */
  getRecognizableAssetIds(ownerId: string): Promise<string[]> {
    return this.db
      .selectFrom('asset')
      .where(libraryScopePredicate(LibraryScope.Personal))
      .innerJoin('smart_search', 'smart_search.assetId', 'asset.id')
      .select('asset.id')
      .where('asset.ownerId', '=', ownerId)
      .where('asset.deletedAt', 'is', null)
      .orderBy('asset.id')
      .execute()
      .then((rows) => rows.map(({ id }) => id));
  }
  /**
   * The owner's photos that look most like one photo, by CLIP distance: where a newly confirmed pet
   * is most likely to be found again. Bounded by `limit`, owner's assets only.
   */
  async getNearestAssetIds(ownerId: string, assetId: string, limit: number): Promise<string[]> {
    const reference = await this.db
      .selectFrom('smart_search')
      .innerJoin('asset', 'asset.id', 'smart_search.assetId')
      .where('asset.ownerId', '=', ownerId)
      .where(libraryScopePredicate(LibraryScope.Personal))
      .select(sql<string>`smart_search.embedding::text`.as('embedding'))
      .where('smart_search.assetId', '=', assetId)
      .executeTakeFirst();
    if (!reference) {
      return [];
    }
    // The CLIP index needs its probe count set, as `SearchRepository.searchSmart` does.
    return this.db.transaction().execute(async (trx) => {
      await sql`set local hnsw.ef_search = 100`.execute(trx);
      const rows = await trx
        .selectFrom('asset')
        .where(libraryScopePredicate(LibraryScope.Personal))
        .innerJoin('smart_search', 'smart_search.assetId', 'asset.id')
        .select('asset.id')
        .where('asset.ownerId', '=', ownerId)
        .where('asset.deletedAt', 'is', null)
        .where('asset.id', '!=', assetId)
        .orderBy(sql`smart_search.embedding <=> ${reference.embedding}`)
        .limit(limit)
        .execute();
      return rows.map(({ id }) => id);
    });
  }
  // ---------------------------------------------------------- recognition runs (FL-58)
  async getRun(ownerId: string, requestedQueueRunId?: string): Promise<PetRecognitionRun | undefined> {
    // FL-1265: a finished queue run settles a live domain run from the summary written once when it
    // finished. Queue retries, pauses and dependency deferrals keep the run open until then; this read
    // never enqueues or resets anything.
    const count = (key: string) => sql`coalesce((r.summary->'counts'->>${key}::text)::int, 0)`;
    // A failed producer is a task, not a photo: only the task totals hold it.
    const task = (key: string) => sql`coalesce((r.summary->'stageTotals'->>${key}::text)::int, 0)`;
    const failed = sql`${count('failed')} + ${count('needsAttention')} + ${count('blocked')}
      + ${task('failed')} + ${task('needsAttention')} + ${task('blocked')} > 0`;
    await sql`update public.pet_recognition_run p set
      status = case when ${failed} then ${PetRecognitionRunStatus.Failed}
        when ${count('cancelled')} > 0 then ${PetRecognitionRunStatus.Cancelled}
        else ${PetRecognitionRunStatus.Completed} end,
      error = case when ${failed}
          then 'Pet recognition queue run ended with errors; review the job run before retrying.' else null end,
      "finishedAt" = r."finishedAt", "updatedAt" = clock_timestamp()
      from system_metadata m join job_run r on r.id = (m.value->>'queueRunId')::uuid
      where p."ownerId" = ${ownerId}::uuid and m.key = ${'frameleaf-pet-run:' + ownerId}
        and m.value->>'petRunId' = p.id::text
        and p.status in (${PetRecognitionRunStatus.Queued}, ${PetRecognitionRunStatus.Running})
        and r."enumerationDone" and r."finishedAt" is not null
        and r.summary->>'complete' = 'true' and (r.summary->>'finishedAt')::timestamptz = r."finishedAt"
        and ${count('total')} > 0`.execute(this.db);
    return sql<PetRecognitionRun>`
      SELECT p.* FROM public.pet_recognition_run p WHERE p."ownerId" = ${ownerId}
        and (${requestedQueueRunId ?? null}::uuid is null or exists (
          select 1 from job_run r where r.id = ${requestedQueueRunId ?? null}::uuid
            and r.selection->>'petRunId' = p.id::text and r.selection->>'ownerId' = p."ownerId"::text))
    `
      .execute(this.db)
      .then(({ rows }) => rows[0]);
  }
  /** Start (or restart) the owner's run: a new run id, so jobs of an earlier run stop counting. */
  startRun(
    ownerId: string,
    destinationKind: string | null,
    enqueue?: (tx: Transaction<DB>, runId: string) => Promise<void>,
  ): Promise<PetRecognitionRun> {
    return this.forkWrite(async (tx) => {
      const {
        rows: [run],
      } = await sql<PetRecognitionRun>`
      INSERT INTO public.pet_recognition_run ("ownerId", id, status, "destinationKind")
      VALUES (${ownerId}, gen_random_uuid(), ${PetRecognitionRunStatus.Queued}, ${destinationKind})
      ON CONFLICT ("ownerId") DO UPDATE SET
        id = gen_random_uuid(),
        status = ${PetRecognitionRunStatus.Queued},
        "assetCount" = 0,
        "processedCount" = 0,
        "proposalCount" = 0,
        "destinationKind" = excluded."destinationKind",
        error = NULL,
        "createdAt" = clock_timestamp(),
        "updatedAt" = clock_timestamp(),
        "finishedAt" = NULL
      RETURNING *
    `.execute(tx);
      await sql`delete from system_metadata where key = ${'frameleaf-pet-run:' + ownerId}`.execute(tx);
      if (enqueue) {
        // The live producer job keeps the run open; enumeration has nothing else to wait for.
        await sql`insert into job_run(id, kind, selection, "enumerationDone")
          values (${run.id}::uuid, ${JobName.PetRecognitionQueueAll}, ${JSON.stringify({ ownerId, petRunId: run.id })}::text::jsonb, true)`.execute(
          tx,
        );
        await this.linkRun(run.id, run.id, tx);
        await enqueue(tx, run.id);
      }
      return run;
    });
  }

  /** One bounded association per owner, replaced atomically with that owner's domain run. */
  async linkRun(runId: string, queueRunId: string, db: Kysely<DB> = this.db): Promise<void> {
    await sql`insert into system_metadata(key, value)
      select 'frameleaf-pet-run:' || "ownerId"::text,
        jsonb_build_object('petRunId', id::text, 'queueRunId', ${queueRunId}::text)
      from public.pet_recognition_run where id = ${runId}::uuid
      on conflict (key) do update set value = excluded.value`.execute(db);
  }
  /**
   * Every pet_recognition_run write takes the fork-state lock first (as face_correction writes do),
   * so it is refused cleanly (ConflictException) during a database handoff.
   */
  private forkWrite<T>(write: (tx: Transaction<DB>) => Promise<T>): Promise<T> {
    return this.db.transaction().execute(async (tx) => {
      return write(tx);
    });
  }
  /** The run found its assets; with none it is complete at once. Only the named run is touched. */
  async setRunAssets(runId: string, assetCount: number): Promise<void> {
    await this.forkWrite((tx) =>
      sql`
      UPDATE public.pet_recognition_run
      SET "assetCount" = ${assetCount},
        status = CASE WHEN ${assetCount}::integer = 0 THEN ${PetRecognitionRunStatus.Completed} ELSE ${PetRecognitionRunStatus.Running} END,
        "finishedAt" = CASE WHEN ${assetCount}::integer = 0 THEN clock_timestamp() ELSE NULL END,
        "updatedAt" = clock_timestamp()
      WHERE id = ${runId} AND status IN (${PetRecognitionRunStatus.Queued}, ${PetRecognitionRunStatus.Running})
    `.execute(tx),
    );
  }
  /** Whether the run a job belongs to is still wanted. A cancelled or replaced run is not. */
  async isRunActive(runId: string): Promise<boolean> {
    const { rows } = await sql<{
      active: boolean;
    }>`
      SELECT EXISTS (
        SELECT 1 FROM public.pet_recognition_run
        WHERE id = ${runId} AND status IN (${PetRecognitionRunStatus.Queued}, ${PetRecognitionRunStatus.Running})
      ) AS active
    `.execute(this.db);
    return !!rows[0]?.active;
  }
  /** One asset of the run is done; the last one completes the run. */
  async recordRunProgress(runId: string, proposals: number): Promise<void> {
    await this.forkWrite((tx) =>
      sql`
      UPDATE public.pet_recognition_run
      SET "processedCount" = LEAST("assetCount", "processedCount" + 1),
        "proposalCount" = "proposalCount" + ${proposals},
        status = CASE WHEN "processedCount" + 1 >= "assetCount" THEN ${PetRecognitionRunStatus.Completed} ELSE status END,
        "finishedAt" = CASE WHEN "processedCount" + 1 >= "assetCount" THEN clock_timestamp() ELSE "finishedAt" END,
        "updatedAt" = clock_timestamp()
      WHERE id = ${runId} AND status IN (${PetRecognitionRunStatus.Queued}, ${PetRecognitionRunStatus.Running})
    `.execute(tx),
    );
  }
  /** The owner cancelled; jobs still queued for this run see it and stop. Returns the run as it is now. */
  cancelRun(ownerId: string): Promise<PetRecognitionRun | undefined> {
    return this.forkWrite((tx) =>
      sql<PetRecognitionRun>`
      UPDATE public.pet_recognition_run
      SET status = ${PetRecognitionRunStatus.Cancelled}, "finishedAt" = clock_timestamp(), "updatedAt" = clock_timestamp()
      WHERE "ownerId" = ${ownerId} AND status IN (${PetRecognitionRunStatus.Queued}, ${PetRecognitionRunStatus.Running})
      RETURNING *
    `
        .execute(tx)
        .then(({ rows }) => rows[0]),
    );
  }
  async failRun(runId: string, error: string): Promise<void> {
    await this.forkWrite((tx) =>
      sql`
      UPDATE public.pet_recognition_run
      SET status = ${PetRecognitionRunStatus.Failed}, error = ${error.slice(0, 500)},
        "finishedAt" = clock_timestamp(), "updatedAt" = clock_timestamp()
      WHERE id = ${runId} AND status IN (${PetRecognitionRunStatus.Queued}, ${PetRecognitionRunStatus.Running})
    `.execute(tx),
    );
  }
}
