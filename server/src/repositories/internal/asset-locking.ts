import { type Kysely, sql } from 'kysely';
import type { DB } from 'src/schema/index.js';
import { AssetLockReason } from 'src/enum.js';
import { refreshNewestCoversAfterUnlock, releaseLockedCoverReferences } from 'src/utils/cover-references.js';
import { anyUuid } from 'src/utils/database.js';
import { lockDerivedResults, releaseDerivedResults } from 'src/utils/derivative-locks.js';
import { encryptsFilesOf } from 'src/utils/locked-encryption-set.js';
import { lockAssetRowsInOrder } from 'src/utils/locked-stacks.js';

/**
 * Expands `ids` into the full lock group: assets themselves, stills paired with any live-photo
 * video, all stack siblings, their live-photo videos, and paired print backs (FL-34, FL-967).
 */
export const getLockGroupIdsQuery = async (db: Kysely<DB>, ids: string[]): Promise<string[]> => {
  const { rows } = await sql<{ id: string }>`
      with direct as (
        select asset.id, asset."stackId" from asset where asset.id = ${anyUuid(ids)}
        union
        select still.id, still."stackId" from asset as still where still."livePhotoVideoId" = ${anyUuid(ids)}
        union
        select front.id, front."stackId" from asset_print_back as pair
        inner join asset as front on front.id = pair."frontAssetId"
        where pair."backAssetId" = ${anyUuid(ids)}
      ),
      grouped as (
        select direct.id from direct
        union
        select member.id from asset as member inner join direct on member."stackId" = direct."stackId"
      )
      select grouped.id from grouped
      union
      select asset."livePhotoVideoId" as id
      from asset
      inner join grouped on grouped.id = asset.id
      where asset."livePhotoVideoId" is not null
      union
      select pair."backAssetId" as id
      from asset_print_back as pair
      inner join grouped on grouped.id = pair."frontAssetId"
    `.execute(db);
  return rows.map(({ id }) => id);
};

/**
 * FL-2160: serializes lock/unlock commits with `LockedFileRepository.withFileLock`
 * in DAG order `(-721) -> asset rows -> (-722)`.
 */
export const serializeLockedFileCommitTx = async (tx: Kysely<DB>, targetIds: string[]): Promise<void> => {
  await sql`
      select pg_advisory_xact_lock(-722, hashtext(owner_id)::int)
      from (
        select distinct a."ownerId"::text as owner_id
        from public.asset a
        join public.locked_encryption e on e."userId" = a."ownerId"
        where a.id = any(${`{${targetIds}}`}::uuid[])
        order by owner_id
      ) owners
    `.execute(tx);
};

export const executeLockInTx = async (
  tx: Kysely<DB>,
  ids: string[],
  reason: AssetLockReason,
  lockedBy: string | null,
): Promise<string[]> => {
  const targetIds = await getLockGroupIdsQuery(tx, ids);
  if (targetIds.length === 0) {
    return [];
  }

  await lockAssetRowsInOrder(tx, targetIds);
  await serializeLockedFileCommitTx(tx, targetIds);

  await sql`
      update asset_lock
      set inherited = false, "lockedBy" = coalesce(${lockedBy}::uuid, "lockedBy")
      where "assetId" = any(${`{${targetIds}}`}::uuid[]) and inherited = true
    `.execute(tx);

  const { rows: relocked } = await sql<{ assetId: string }>`
      update asset_lock set "pendingUnlockAt" = null
      where "assetId" = any(${`{${targetIds}}`}::uuid[]) and "pendingUnlockAt" is not null
      returning "assetId"
    `.execute(tx);

  const { rows } = await sql<{ assetId: string }>`
      insert into asset_lock ("assetId", "reason", "lockedBy")
      select target.id, ${reason}, ${lockedBy}::uuid
      from unnest(${`{${targetIds}}`}::uuid[]) as target(id)
      on conflict ("assetId") do nothing
      returning "assetId"
    `.execute(tx);

  const lockedIds = [...rows.map(({ assetId }) => assetId), ...relocked.map(({ assetId }) => assetId)];
  if (lockedIds.length > 0) {
    await tx.updateTable('asset').set({ updatedAt: new Date() }).where('id', '=', anyUuid(lockedIds)).execute();
    lockedIds.push(...(await lockDerivedResults(tx, lockedIds)));
    await releaseLockedCoverReferences(tx, lockedIds);
  }
  return lockedIds;
};

export const executeUnlockInTx = async (
  tx: Kysely<DB>,
  ids: string[],
  reasons?: AssetLockReason[],
): Promise<{ assetId: string; reason: AssetLockReason }[]> => {
  const targetIds = await getLockGroupIdsQuery(tx, ids);
  if (targetIds.length === 0) {
    return [];
  }

  await lockAssetRowsInOrder(tx, targetIds);
  await serializeLockedFileCommitTx(tx, targetIds);

  const pending = await tx
    .updateTable('asset_lock')
    .set((eb) => ({ pendingUnlockAt: eb.fn.coalesce('asset_lock.pendingUnlockAt', sql<Date>`now()`) }))
    .where('asset_lock.assetId', '=', anyUuid(targetIds))
    .$if(Boolean(reasons), (qb) => qb.where('asset_lock.reason', 'in', reasons!))
    .where((eb) =>
      eb.exists(
        eb
          .selectFrom('asset')
          .select('asset.id')
          .whereRef('asset.id', '=', 'asset_lock.assetId')
          .where(encryptsFilesOf('asset')),
      ),
    )
    .returning(['asset_lock.assetId', 'asset_lock.reason'])
    .execute();

  const marked = new Set(pending.map(({ assetId }) => assetId));
  const removed = await tx
    .deleteFrom('asset_lock')
    .where('asset_lock.assetId', '=', anyUuid(targetIds.filter((id) => !marked.has(id))))
    .$if(Boolean(reasons), (qb) => qb.where('asset_lock.reason', 'in', reasons!))
    .returning(['asset_lock.assetId', 'asset_lock.reason'])
    .execute();

  const unlocked = [...removed, ...pending];
  if (removed.length > 0) {
    const unlockedIds = removed.map(({ assetId }) => assetId);
    await tx.updateTable('asset').set({ updatedAt: new Date() }).where('id', '=', anyUuid(unlockedIds)).execute();
    const releasedDerived = await releaseDerivedResults(tx, unlockedIds);
    await refreshNewestCoversAfterUnlock(tx, [...unlockedIds, ...releasedDerived]);
  }
  return unlocked;
};
