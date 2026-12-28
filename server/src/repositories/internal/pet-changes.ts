import { type Kysely, type Transaction, sql } from 'kysely';
import { randomUUID } from 'node:crypto';
import type { Pet, PetObservation } from 'src/repositories/pet.repository.js';
import type { DB } from 'src/schema/index.js';
import type { HiddenContentQueryOptions } from 'src/utils/hidden-content.js';
import { PetObservationState } from 'src/enum.js';
import { fillPetCovers, getBestPhotoScoreTable, petFeaturedReplacement } from 'src/utils/cover-references.js';
import { anyUuid, getHiddenContentFilter, hiddenContentAssetIdExists, isNotLockedAsset } from 'src/utils/database.js';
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
  /** The surviving pet's cover before the merge. */
  targetCover?: string | null;
  at: string;
  steps: PetChangeStep[];
};

/** `conflict`: the caller's change id is one it used before. */
export type PetChangeResult = 'done' | 'missing' | 'conflict';
export type PetChangeUndo = { status: 'missing' } | { status: 'blocked' } | { status: 'undone'; assetIds: string[] };

const ownerPrefix = (ownerId: string) => `${PREFIX}${ownerId}:`;
const expired = () => new Date(Date.now() - KEPT_FOR_MS).toISOString();
const petIdsOf = ({ targetId, steps }: PetChange) => [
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

/**
 * When a change happens: later than the owner's newest one and than every answer it touches, also within one
 * millisecond or after the clock was set back, as `at` orders the changes and tells a later answer from a moved one.
 * Read it with the pets locked, so nothing about them can still come in between.
 */
export const petChangeTime = async (
  tx: Transaction<DB>,
  ownerId: string,
  answers: Array<{ updatedAt: Date }>,
): Promise<Date> => {
  const { rows } = await sql<{ at: string | null }>`SELECT max(value ->> 'at') AS at FROM system_metadata
    WHERE starts_with(key, ${ownerPrefix(ownerId)})`.execute(tx);
  let newest = rows[0]?.at ? Date.parse(rows[0].at) : 0;
  for (const { updatedAt } of answers) {
    newest = Math.max(newest, updatedAt.getTime());
  }
  return new Date(Math.max(Date.now(), newest + 1));
};

/** When a new answer about a pet is given: never the very time of a merge into it, whose answers count as unchanged. */
export const petAnswerTime = (petId: string) => sql<Date>`greatest(
  ${new Date()}::timestamptz,
  (SELECT max((value ->> 'at')::timestamptz) + interval '1 millisecond' FROM system_metadata
    WHERE starts_with(key, ${PREFIX}) AND value ->> 'targetId' = ${petId}::text)
)`;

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

const readPetChanges = async (db: Kysely<DB>, ownerId: string): Promise<PetChange[]> => {
  const { rows } = await sql<{ value: PetChange }>`SELECT value FROM system_metadata
    WHERE starts_with(key, ${ownerPrefix(ownerId)}) AND value ->> 'at' >= ${expired()}
    ORDER BY value ->> 'at' DESC, key`.execute(db);
  return rows.map(({ value }) => value);
};

/**
 * Whether a session that is not unlocked may hear of a change: not when it names a pet `PetRepository.getAll`
 * leaves out for it, one the owner suppressed or one whose every confirmed photo is hidden. A pet that is gone
 * is judged by the photos kept with it.
 */
const isTellable = async (
  db: Kysely<DB>,
  changes: PetChange[],
  options: HiddenContentQueryOptions,
): Promise<(change: PetChange) => boolean> => {
  const filter = getHiddenContentFilter(options);
  if (!filter || changes.length === 0) {
    return () => true;
  }
  const hidden = new Set(filter.petIds);
  const targetIds = changes.flatMap(({ targetId }) => targetId ?? []);
  const living = await db
    .selectFrom('pet_observation')
    .select('petId')
    .where('petId', '=', anyUuid(targetIds))
    .where('state', '=', PetObservationState.Confirmed)
    .groupBy('petId')
    .having(sql<boolean>`bool_and(${hiddenContentAssetIdExists(sql.ref('pet_observation.assetId'), filter)})`)
    .execute();
  for (const { petId } of living) {
    hidden.add(petId);
  }
  const steps = changes.flatMap((change) => change.steps);
  const confirmed = steps.map(({ pet, moved, dropped }) => ({
    petId: pet.id,
    assetIds: [...moved, ...dropped]
      .filter(({ state }) => state === PetObservationState.Confirmed)
      .map(({ assetId }) => assetId),
  }));
  const photos = await db
    .selectFrom('asset')
    .select('asset.id')
    .select(hiddenContentAssetIdExists(sql.ref('asset.id'), filter).as('isHidden'))
    .where('asset.id', '=', anyUuid([...new Set(confirmed.flatMap(({ assetIds }) => assetIds))]))
    .execute();
  const hiddenPhotos = new Map(photos.map(({ id, isHidden }) => [id, isHidden]));
  for (const { petId, assetIds } of confirmed) {
    const known = assetIds.filter((id) => hiddenPhotos.has(id));
    if (known.length > 0 && known.every((id) => hiddenPhotos.get(id))) {
      hidden.add(petId);
    }
  }
  return (change) => petIdsOf(change).every((id) => !hidden.has(id));
};

/** This owner's changes that can be undone now, newest first: one a later change to the same pet covers waits for it. */
export const getPetChanges = async (
  db: Kysely<DB>,
  ownerId: string,
  options: HiddenContentQueryOptions = {},
): Promise<PetChange[]> => {
  const later = new Set<string>();
  const free = (await readPetChanges(db, ownerId)).filter((change) => {
    const ids = petIdsOf(change);
    const isFree = ids.every((id) => !later.has(id));
    for (const id of ids) {
      later.add(id);
    }
    return isFree;
  });
  return free.filter(await isTellable(db, free, options));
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

/**
 * The surviving pet took a cover from a photo the undo gave back: another photo of it, or none, takes its place.
 * A cover from before the merge stays, also when the owner picked a photo without an answer.
 */
const releaseReturnedCover = async (tx: Transaction<DB>, ownerId: string, change: PetChange) => {
  if (!change.targetId) {
    return;
  }
  const returned = change.steps.flatMap(({ moved, promoted }) => [...moved, ...promoted].map(({ assetId }) => assetId));
  const scores = await getBestPhotoScoreTable(tx);
  await tx
    .updateTable('pet')
    .set((eb) => ({ featuredAssetId: petFeaturedReplacement(eb, scores), updatedAt: new Date() }))
    .where('pet.id', '=', change.targetId)
    .where('pet.ownerId', '=', ownerId)
    .where('pet.featuredAssetId', '=', anyUuid(returned.filter((assetId) => assetId !== change.targetCover)))
    .where((eb) =>
      eb.not(
        eb.exists(
          eb
            .selectFrom('pet_observation')
            .select('pet_observation.id')
            .whereRef('pet_observation.petId', '=', 'pet.id')
            .whereRef('pet_observation.assetId', '=', 'pet.featuredAssetId')
            .where('pet_observation.state', '=', PetObservationState.Confirmed),
        ),
      ),
    )
    .execute();
};

/**
 * `options`: in a session that is not unlocked, a change that names a pet it does not see answers like one that
 * does not exist, and so does one that waits for such a change.
 */
export const undoPetChange = async (
  tx: Transaction<DB>,
  ownerId: string,
  id: string,
  options: HiddenContentQueryOptions = {},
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
  if (!change) {
    return { status: 'missing' };
  }
  const changes = await readPetChanges(tx, ownerId);
  const petIds = new Set(petIdsOf(change));
  const later = changes
    .slice(
      0,
      changes.findIndex((item) => item.id === id),
    )
    .filter((item) => petIdsOf(item).some((petId) => petIds.has(petId)));
  if (![change, ...later].every(await isTellable(tx, [change, ...later], options))) {
    return { status: 'missing' };
  }
  if ((change.targetId && !target) || later.length > 0) {
    return { status: 'blocked' };
  }
  const assetIds = new Set<string>();
  for (const step of change.steps.toReversed()) {
    for (const assetId of await undoStep(tx, ownerId, change.targetId, step)) {
      assetIds.add(assetId);
    }
  }
  await releaseReturnedCover(tx, ownerId, change);
  if (assetIds.size > 0) {
    await fillPetCovers(tx, [...assetIds]);
  }
  await sql`DELETE FROM system_metadata WHERE key = ${key}`.execute(tx);
  return { status: 'undone', assetIds: [...assetIds] };
};
