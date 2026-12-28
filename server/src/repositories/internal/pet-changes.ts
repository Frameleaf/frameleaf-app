import { type Kysely, type Transaction, sql } from 'kysely';
import type { Pet, PetObservation } from 'src/repositories/pet.repository.js';
import type { DB } from 'src/schema/index.js';
import { PetObservationState } from 'src/enum.js';
import { fillPetCovers } from 'src/utils/cover-references.js';
import { anyUuid, isNotLockedAsset } from 'src/utils/database.js';
import { asDateString } from 'src/utils/date.js';

/**
 * FL-2486: what a merge or a delete took away, so it can be undone for 30 days like an album merge.
 * One row per change in `system_metadata`, keyed by the owner, written in the transaction of the change itself.
 */
const PREFIX = 'frameleaf-pet-change:';
const KEPT_FOR_MS = 30 * 24 * 60 * 60 * 1000;
const INSERT_CHUNK = 1000;

type StoredPet = Omit<Pet, 'updateId' | 'birthDate'> & { birthDate: string | null };
type StoredObservation = Omit<PetObservation, 'updateId' | 'sourceChecksum'> & { sourceChecksum: string | null };

/** One pet that went away. A merge of several pets is several steps, undone last first. */
type PetChangeStep = {
  pet: StoredPet;
  /** Observations the surviving pet took over. */
  moved: string[];
  /** Observations deleted with the pet. */
  dropped: StoredObservation[];
  /** The surviving pet's own "not this pet" answers the merge turned into "this pet", and when. */
  promoted: string[];
  at: string;
};

export type PetChange = {
  id: string;
  /** The pet the others were merged into; null when the pet was deleted. */
  targetId: string | null;
  at: string;
  steps: PetChangeStep[];
};

export type PetChangeUndo = { status: 'missing' } | { status: 'blocked' } | { status: 'undone'; assetIds: string[] };

const ownerPrefix = (ownerId: string) => `${PREFIX}${ownerId}:`;
const expired = () => new Date(Date.now() - KEPT_FOR_MS).toISOString();
export const petIdsOf = ({ targetId, steps }: PetChange) => [
  ...(targetId ? [targetId] : []),
  ...steps.map(({ pet }) => pet.id),
];

export const storePet = ({ updateId: _, birthDate, ...pet }: Pet): StoredPet => ({
  ...pet,
  birthDate: asDateString(birthDate),
});
export const storeObservation = ({ updateId: _, sourceChecksum, ...observation }: PetObservation) => ({
  ...observation,
  sourceChecksum: sourceChecksum?.toString('hex') ?? null,
});

export const pruneExpiredPetChanges = async (db: Kysely<DB>): Promise<void> => {
  await sql`DELETE FROM system_metadata
    WHERE starts_with(key, ${PREFIX}) AND value ->> 'at' < ${expired()}`.execute(db);
};

export const deletePetChanges = async (db: Kysely<DB>, ownerId: string): Promise<void> => {
  await sql`DELETE FROM system_metadata WHERE starts_with(key, ${ownerPrefix(ownerId)})`.execute(db);
};

/** Adds one step to the change `id`, which the first step creates. */
export const recordPetChange = async (
  tx: Transaction<DB>,
  { id, ownerId, targetId, step }: { id: string; ownerId: string; targetId: string | null; step: PetChangeStep },
): Promise<void> => {
  await pruneExpiredPetChanges(tx);
  const change: PetChange = { id, targetId, at: step.at, steps: [step] };
  await sql`INSERT INTO system_metadata (key, value)
    VALUES (${ownerPrefix(ownerId) + id}, ${JSON.stringify(change)}::text::jsonb)
    ON CONFLICT (key) DO UPDATE SET value = jsonb_set(
      system_metadata.value, '{steps}', (system_metadata.value -> 'steps') || (excluded.value -> 'steps'))`.execute(tx);
};

/** This owner's changes that can be undone now, newest first: one a later change to the same pet covers waits for it. */
export const getPetChanges = async (db: Kysely<DB>, ownerId: string): Promise<PetChange[]> => {
  const { rows } = await sql<{ value: PetChange }>`SELECT value FROM system_metadata
    WHERE starts_with(key, ${ownerPrefix(ownerId)}) AND value ->> 'at' >= ${expired()}
    ORDER BY value ->> 'at' DESC, key`.execute(db);
  const later = new Set<string>();
  return rows
    .map(({ value }) => value)
    .filter((change) => {
      const ids = petIdsOf(change);
      const free = ids.every((id) => !later.has(id));
      for (const id of ids) {
        later.add(id);
      }
      return free;
    });
};

const undoStep = async (tx: Transaction<DB>, ownerId: string, targetId: string | null, step: PetChangeStep) => {
  const { pet, moved, dropped, promoted } = step;
  const now = new Date();
  const featured = pet.featuredAssetId
    ? await tx
        .selectFrom('asset')
        .select('asset.id')
        .where('asset.id', '=', pet.featuredAssetId)
        .where('asset.ownerId', '=', ownerId)
        .where('asset.deletedAt', 'is', null)
        // A photo Locked since then is never a cover (FL-53).
        .where((eb) => isNotLockedAsset(eb))
        .executeTakeFirst()
    : undefined;
  await tx
    .insertInto('pet')
    .values({ ...pet, ownerId, featuredAssetId: featured?.id ?? null, updatedAt: now })
    .execute();

  if (targetId && promoted.length > 0) {
    await tx
      .updateTable('pet_observation')
      .set({ state: PetObservationState.Rejected, updatedAt: now })
      .where('id', '=', anyUuid(promoted))
      // An answer given again since the merge is the owner's latest word and stays.
      .where('updatedAt', '=', new Date(step.at))
      .execute();
  }
  if (targetId && moved.length > 0) {
    await tx
      .updateTable('pet_observation')
      .set({ petId: pet.id, updatedAt: now })
      .where('id', '=', anyUuid(moved))
      .where('petId', '=', targetId)
      .execute();
  }

  // Photos deleted for good or handed to someone else since then do not come back with the pet.
  const assetIds = [...new Set(dropped.map(({ assetId }) => assetId))];
  const assets =
    assetIds.length > 0
      ? await tx
          .selectFrom('asset')
          .select(['id', 'checksum'])
          .where('id', '=', anyUuid(assetIds))
          .where('ownerId', '=', ownerId)
          .execute()
      : [];
  const checksums = new Map(assets.map(({ id, checksum }) => [id, checksum.toString('hex')]));
  const rows = dropped
    .filter(({ assetId }) => checksums.has(assetId))
    .map(({ sourceChecksum, ...observation }) => ({
      ...observation,
      sourceChecksum: sourceChecksum ? Buffer.from(sourceChecksum, 'hex') : null,
      // As `flagStaleRegions`: the original was replaced while the pet was gone.
      staleAt:
        observation.staleAt ??
        (observation.boundingBoxX1 !== null && sourceChecksum && sourceChecksum !== checksums.get(observation.assetId)
          ? now
          : null),
      updatedAt: now,
    }));
  for (let index = 0; index < rows.length; index += INSERT_CHUNK) {
    await tx
      .insertInto('pet_observation')
      .values(rows.slice(index, index + INSERT_CHUNK))
      .execute();
  }

  const kept = await tx.selectFrom('pet_observation').select('assetId').where('petId', '=', pet.id).execute();
  return kept.map(({ assetId }) => assetId);
};

export const undoPetChange = async (tx: Transaction<DB>, ownerId: string, id: string): Promise<PetChangeUndo> => {
  const key = ownerPrefix(ownerId) + id;
  const { rows } = await sql<{ value: PetChange }>`SELECT value FROM system_metadata
    WHERE key = ${key} AND value ->> 'at' >= ${expired()} FOR UPDATE`.execute(tx);
  const change = rows[0]?.value;
  if (!change) {
    return { status: 'missing' };
  }
  const undoable = await getPetChanges(tx, ownerId);
  if (undoable.every((item) => item.id !== id)) {
    return { status: 'blocked' };
  }
  const assetIds = new Set<string>();
  for (const step of change.steps.toReversed()) {
    for (const assetId of await undoStep(tx, ownerId, change.targetId, step)) {
      assetIds.add(assetId);
    }
  }
  if (assetIds.size > 0) {
    await fillPetCovers(tx, [...assetIds]);
  }
  await sql`DELETE FROM system_metadata WHERE key = ${key}`.execute(tx);
  return { status: 'undone', assetIds: [...assetIds] };
};
