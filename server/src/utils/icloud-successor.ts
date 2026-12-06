import { Kysely, sql } from 'kysely';
import { DB } from 'src/schema/index.js';

/**
 * FL-1958: when a duplicate merge trashes the photo an iCloud item maps to, the item records the photo
 * that was kept (`_sync.successor`) and when the copy was trashed. `assetId` is never re-pointed: the
 * kept photo can be another file, and verification keeps checking the original identity.
 *
 * The successor holds only while the mapped copy is still the one that merge trashed (or is gone for
 * good) and the kept photo is live: a restore voids it, and a trashed successor is never followed
 * further or brought back.
 */
export const liveICloudSuccessor = (alias: string) => {
  const source = sql.ref(`${alias}.source`);
  return sql<boolean>`(EXISTS (SELECT 1 FROM asset k WHERE k.id=(${source}#>>'{_sync,successor,assetId}')::uuid
      AND k."ownerId"=${sql.ref(`${alias}.ownerId`)} AND k."deletedAt" IS NULL)
    AND NOT EXISTS (SELECT 1 FROM asset o WHERE o.id=${sql.ref(`${alias}.assetId`)}
      AND o."deletedAt" IS DISTINCT FROM (${source}#>>'{_sync,successor,trashedAt}')::timestamptz))`;
};

/** The photo iCloud changes for this item go to: its live successor, else the mapped photo. */
export const iCloudTargetAssetId = (alias: string) =>
  sql<string>`CASE WHEN ${sql.ref(`${alias}.source`)}#>'{_sync,successor}' IS NULL THEN ${sql.ref(`${alias}.assetId`)}
    WHEN ${liveICloudSuccessor(alias)} THEN (${sql.ref(`${alias}.source`)}#>>'{_sync,successor,assetId}')::uuid
    ELSE ${sql.ref(`${alias}.assetId`)} END`;

/**
 * Called after a merge that kept exactly one photo; `trashedAt` must be the `deletedAt` it gave the copies.
 * A copy restored or trashed again since, or recorded by a later merge (a late retry of an older one), is left alone.
 */
export const recordICloudSuccessor = (
  db: Kysely<DB>,
  ownerId: string,
  keptId: string,
  trashedIds: string[],
  trashedAt: Date,
) =>
  sql`UPDATE public.icloud_resource SET source=jsonb_set(source,'{_sync}',coalesce(source->'_sync','{}')
      || jsonb_build_object('successor',jsonb_build_object('assetId',${keptId}::text,'trashedAt',${trashedAt.toISOString()}::text)))
    WHERE "ownerId"=${ownerId}::uuid AND "assetId"=ANY(${trashedIds}::uuid[])
      AND NOT EXISTS (SELECT 1 FROM asset o WHERE o.id=icloud_resource."assetId" AND o."deletedAt" IS DISTINCT FROM ${trashedAt}::timestamptz)
      AND coalesce((source#>>'{_sync,successor,trashedAt}')::timestamptz <= ${trashedAt}::timestamptz,true)`.execute(
    db,
  );

/** A restored photo is its items' target again; undoing a merge clears what it recorded. */
export const clearICloudSuccessor = (db: Kysely<DB>, assetIds: string[]) =>
  assetIds.length === 0
    ? Promise.resolve()
    : sql`UPDATE public.icloud_resource SET source=source #- '{_sync,successor}'
        WHERE "assetId"=ANY(${assetIds}::uuid[]) AND source#>'{_sync,successor}' IS NOT NULL`.execute(db);
