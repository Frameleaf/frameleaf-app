import { type Kysely, type Transaction, sql } from 'kysely';
import { randomUUID } from 'node:crypto';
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
export type PetChangeStep = {
  pet: StoredPet;
  /** Observations the surviving pet took over, as they were on this pet. */
  moved: StoredObservation[];
  /** Observations deleted with the pet. */
  dropped: StoredObservation[];
  /** The surviving pet's own "not this pet" answers the merge turned into "this pet", and when they were given. */
  promoted: Array<{ assetId: string; updatedAt: Date }>;
  /** The `updatedAt` the merge gave what it moved and promoted: still that, and nobody answered again. */
  at: string;
};

export type PetChange = {
  id: string;
  /** The pet the others were merged into; null when the pet was deleted. */
  targetId: string | null;
  at: string;
  steps: PetChangeStep[];
};

/** `conflict`: the caller's change id is one it used before. */
export type PetChangeResult = 'done' | 'missing' | 'conflict';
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

/** What is left of accounts that are gone; `deletePetChanges` goes with the account itself. */
export const sweepOrphanedPetChanges = async (db: Kysely<DB>): Promise<number> => {
  const { numAffectedRows } = await sql`DELETE FROM system_metadata
    WHERE starts_with(key, ${PREFIX})
      AND NOT EXISTS (SELECT 1 FROM "user" WHERE "user".id::text = split_part(key, ':', 2))`.execute(db);
  return Number(numAffectedRows ?? 0);
};

/** Keeps a change. False, with nothing written, when this owner already has one with that id. */
export const recordPetChange = async (
  tx: Transaction<DB>,
  ownerId: string,
  change: Omit<PetChange, 'at'>,
): Promise<boolean> => {
  await pruneExpiredPetChanges(tx);
  const value: PetChange = { ...change, at: change.steps[0].at };
  const { numAffectedRows } = await sql`INSERT INTO system_metadata (key, value)
    VALUES (${ownerPrefix(ownerId) + change.id}, ${JSON.stringify(value)}::text::jsonb)
    ON CONFLICT (key) DO NOTHING`.execute(tx);
  return Number(numAffectedRows ?? 0) > 0;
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

/** Puts rows back with the time of the answer itself, so an older change still recognises them; sync gets a new `updateId`. */
const rewind = async (
  tx: Transaction<DB>,
  rows: Array<{ id: string; updatedAt: Date | string }>,
  change: { petId: string } | { state: PetObservationState },
) => {
  if (rows.length === 0) {
    return;
  }
  const answers = JSON.stringify(rows.map(({ id, updatedAt }) => ({ id, at: updatedAt })));
  const column = 'petId' in change ? sql`"petId" = ${change.petId}` : sql`state = ${change.state}`;
  await sql`UPDATE pet_observation SET ${column}, "updatedAt" = answer.at
    FROM jsonb_to_recordset(${answers}::text::jsonb) AS answer(id uuid, at timestamptz)
    WHERE pet_observation.id = answer.id`.execute(tx);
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

  const answered = [...moved, ...promoted].map(({ assetId }) => assetId);
  const current =
    targetId && answered.length > 0
      ? await tx
          .selectFrom('pet_observation')
          .select(['id', 'assetId', 'updatedAt'])
          .where('petId', '=', targetId)
          .where('assetId', '=', anyUuid(answered))
          .orderBy('id')
          .forUpdate()
          .execute()
      : [];
  // An answer given again since the merge is about the surviving pet: it stays there, as it is.
  const unchanged = new Map(
    current.filter(({ updatedAt }) => updatedAt.toISOString() === step.at).map(({ assetId, id }) => [assetId, id]),
  );
  const withIds = <T extends { assetId: string; updatedAt: Date | string }>(rows: T[]) =>
    rows.flatMap(({ assetId, updatedAt }) => {
      const id = unchanged.get(assetId);
      return id ? [{ id, updatedAt }] : [];
    });
  await rewind(tx, withIds(promoted), { state: PetObservationState.Rejected });
  await rewind(tx, withIds(moved), { petId: pet.id });

  // The rest comes back from the record. A moved answer's id may still be the surviving pet's.
  const lost = moved
    .filter(({ assetId }) => !unchanged.has(assetId))
    .map((observation) => ({ ...observation, id: randomUUID() }));
  const missing = [...dropped, ...lost];
  // Photos deleted for good or handed to someone else since then do not come back with the pet.
  const assets =
    missing.length > 0
      ? await tx
          .selectFrom('asset')
          .select(['id', 'checksum'])
          .where('id', '=', anyUuid(missing.map(({ assetId }) => assetId)))
          .where('ownerId', '=', ownerId)
          .execute()
      : [];
  const checksums = new Map(assets.map(({ id, checksum }) => [id, checksum.toString('hex')]));
  const rows = missing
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

const readPetChange = async (tx: Transaction<DB>, key: string, lock: boolean) => {
  const { rows } = await sql<{ value: PetChange }>`SELECT value FROM system_metadata
    WHERE key = ${key} AND value ->> 'at' >= ${expired()} ${lock ? sql`FOR UPDATE` : sql``}`.execute(tx);
  return rows[0]?.value;
};

/** `suppressedPetIds`: a change with one of these answers like one that does not exist, whatever its state. */
export const undoPetChange = async (
  tx: Transaction<DB>,
  ownerId: string,
  id: string,
  suppressedPetIds: string[] = [],
): Promise<PetChangeUndo> => {
  const key = ownerPrefix(ownerId) + id;
  // The surviving pet before the record, as a merge and a delete take them: none of the three can then
  // come between this one's check and its writes.
  const targetId = (await readPetChange(tx, key, false))?.targetId;
  const target = targetId
    ? await tx
        .selectFrom('pet')
        .select('id')
        .where('id', '=', targetId)
        .where('ownerId', '=', ownerId)
        .forUpdate()
        .executeTakeFirst()
    : undefined;
  const change = await readPetChange(tx, key, true);
  if (!change || petIdsOf(change).some((petId) => suppressedPetIds.includes(petId))) {
    return { status: 'missing' };
  }
  const undoable = await getPetChanges(tx, ownerId);
  if ((change.targetId && !target) || undoable.every((item) => item.id !== id)) {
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
