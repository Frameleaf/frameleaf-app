import { ConflictException } from '@nestjs/common';
import { Kysely, Transaction, sql } from 'kysely';
import { ConfigRepository } from 'src/repositories/config.repository.js';
import { lockICloudItemClaims } from 'src/repositories/icloud-item-claim-lock.js';
import { LoggingRepository } from 'src/repositories/logging.repository.js';
import { SystemMetadataRepository } from 'src/repositories/system-metadata.repository.js';
import { DB } from 'src/schema/index.js';
import { withEffectiveConfigRead } from 'src/utils/config.js';
import { parseCloudIdentifier } from 'src/utils/icloud-identity.js';

/**
 * The most photos, or iCloud items, one edit family may hold. A family takes in whole stacks and every selected photo,
 * so this is also the largest stack that may include an iCloud photo. It bounds the locks one transaction takes.
 */
export const EDIT_FAMILY_LIMIT = 1000;

type Family = { items: string[]; assetIds: string[] };
type Binding = { family: Family; epoch?: { epoch: number; digest: string; trashEnabled: boolean } };
const bindings = new WeakMap<Transaction<DB>, Binding>();
class ExpandFamily extends Error {
  constructor(
    readonly family: Family,
    readonly configuration: boolean,
  ) {
    super('edit_family_retry');
  }
}
const sorted = (values: string[]) => [...new Set(values)].sort();

/** Bounded complete current family, including retained Trash and Locked live-photo/derived members. */
async function discover(db: Kysely<DB>, ownerId: string, seed: Family): Promise<Family> {
  let items = sorted(seed.items.map((item) => item.toUpperCase()));
  let assetIds = sorted(seed.assetIds);
  for (let pass = 0; pass < 6; pass++) {
    const { rows } = await sql<{ id: string; item: string | null }>`WITH known AS (
      SELECT "assetId" AS id FROM icloud_edit_version WHERE "ownerId"=${ownerId}::uuid AND item=ANY(${items}::text[])
      UNION SELECT "assetId" FROM icloud_source_identity WHERE "ownerId"=${ownerId}::uuid AND upper("cplAssetRecordName")=ANY(${items}::text[])
      UNION SELECT unnest(${assetIds}::uuid[])
    ), expanded AS (
      SELECT id FROM known
      UNION SELECT id FROM asset WHERE "stackId" IN(SELECT "stackId" FROM asset WHERE id IN(SELECT id FROM known))
      UNION SELECT "livePhotoVideoId" FROM asset WHERE id IN(SELECT id FROM known) AND "livePhotoVideoId" IS NOT NULL
      UNION SELECT id FROM asset WHERE "livePhotoVideoId" IN(SELECT id FROM known)
      UNION SELECT v."resultAssetId" FROM studio_export_version_source s JOIN studio_export_version v ON v.id=s."versionId"
        WHERE s."assetId" IN(SELECT id FROM known) AND v.state='published' AND v."resultAssetId" IS NOT NULL
    ), owned AS (SELECT a.id FROM expanded e JOIN asset a ON a.id=e.id WHERE a."ownerId"=${ownerId}::uuid)
    SELECT o.id,v.item FROM owned o JOIN icloud_edit_version v ON v."assetId"=o.id AND v."ownerId"=${ownerId}::uuid
    UNION SELECT o.id,upper(i."cplAssetRecordName") FROM owned o JOIN icloud_source_identity i ON i."assetId"=o.id AND i."ownerId"=${ownerId}::uuid
    UNION SELECT id,NULL FROM owned ORDER BY id`.execute(db);
    const nextItems = sorted([...items, ...rows.flatMap((row) => (row.item ? [row.item] : []))]);
    const nextAssets = sorted([...assetIds, ...rows.map((row) => row.id)]);
    if (nextItems.length > EDIT_FAMILY_LIMIT || (nextItems.length > 0 && nextAssets.length > EDIT_FAMILY_LIMIT))
      throw new ConflictException('edit_family_too_large');
    if (JSON.stringify([items, assetIds]) === JSON.stringify([nextItems, nextAssets])) return { items, assetIds };
    items = nextItems;
    assetIds = nextAssets;
  }
  throw new ConflictException('edit_family_unstable');
}

/** Domain caller owns resource order; this prefix acquires only config and all sorted item keys. */
export async function withEditFamilyTransaction<T>(
  db: Kysely<DB>,
  ownerId: string,
  seed: Family,
  callback: (tx: Transaction<DB>) => Promise<T>,
  configuration = false,
): Promise<T> {
  let hints = seed,
    needsConfig = configuration;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      return await db.transaction().execute(async (tx) => {
        const execute = async (epoch?: Binding['epoch']) => {
          const family = await discover(tx, ownerId, hints);
          await lockICloudItemClaims(tx, ownerId, family.items);
          const current = await discover(tx, ownerId, family);
          if (
            current.items.some((item) => !family.items.includes(item)) ||
            current.assetIds.some((id) => !family.assetIds.includes(id))
          )
            throw new ExpandFamily(current, needsConfig);
          bindings.set(tx, { family: current, epoch });
          try {
            return await callback(tx);
          } finally {
            bindings.delete(tx);
          }
        };
        if (!needsConfig) return execute();
        return withEffectiveConfigRead(
          {
            configRepo: new ConfigRepository(),
            metadataRepo: new SystemMetadataRepository(tx),
            logger: LoggingRepository.create(),
          },
          tx,
          (_snapshot, epoch) => execute({ epoch: epoch.epoch, digest: epoch.digest, trashEnabled: epoch.trashEnabled }),
        );
      });
    } catch (error) {
      if (!(error instanceof ExpandFamily)) throw error;
      hints = {
        items: sorted([...hints.items, ...error.family.items]),
        assetIds: sorted([...hints.assetIds, ...error.family.assetIds]),
      };
      needsConfig ||= error.configuration;
    }
  }
  throw new ConflictException('edit_family_unstable');
}

type Resource = { channel: 'device' | 'icloud-sync'; id: string };
export async function withICloudPublicationTransaction<T>(
  db: Kysely<DB>,
  ownerId: string,
  resources: Resource[],
  callback: (tx: Transaction<DB>) => Promise<T>,
): Promise<T> {
  const items: string[] = [];
  let configuration = false;
  for (const source of resources) {
    if (source.channel === 'device') {
      const row = await db
        .selectFrom('asset_upload_resource')
        .select(['metadata', 'state', 'resultAssetId'])
        .where('id', '=', source.id)
        .where('ownerId', '=', ownerId)
        .executeTakeFirst();
      const identity = row?.metadata.sourceIdentity;
      if (identity?.kind === 'icloud' && identity.role === 'edit-render') {
        const parsed = parseCloudIdentifier(identity.cloudIdentifier);
        if (parsed) items.push(parsed.cplAssetRecordName.toUpperCase());
        configuration ||= row?.state !== 'published' && !row?.resultAssetId;
      }
    } else {
      const {
        rows: [row],
      } = await sql<{
        item: string;
        first: boolean;
      }>`SELECT upper("sourceAssetId") AS item,status NOT IN('committed','finalized') AS first
        FROM icloud_resource WHERE id=${source.id}::uuid AND "ownerId"=${ownerId}::uuid AND "auditRequestId" IS NULL AND role IN('edited-image','edited-video')`.execute(
        db,
      );
      if (row) {
        items.push(row.item);
        configuration ||= row.first;
      }
    }
  }
  return withEditFamilyTransaction(db, ownerId, { items, assetIds: [] }, callback, configuration);
}

/** First publication cannot turn an untrusted original/settlement hint into late config admission. */
export function requireEditPublicationBinding(tx: Transaction<DB>, item: string): Binding {
  const binding = bindings.get(tx);
  if (!binding?.epoch || !binding.family.items.includes(item))
    throw new ExpandFamily({ items: [item], assetIds: binding?.family.assetIds ?? [] }, true);
  return binding;
}

export const hasEditConfiguration = (tx: Transaction<DB>) => !!bindings.get(tx)?.epoch;

export async function lockEditFamilyAssets(tx: Transaction<DB>, ownerId: string): Promise<void> {
  const binding = bindings.get(tx);
  if (!binding) throw new ConflictException('edit_family_authority_required');
  if (binding.family.assetIds.length > 0)
    await tx
      .selectFrom('asset')
      .select('id')
      .where('ownerId', '=', ownerId)
      .where('id', 'in', binding.family.assetIds)
      .orderBy('id')
      .forUpdate()
      .execute();
}

/** Validate a fresh association read; expansion always rolls back before any late item/config lock. */
export function requireEditFamilyCoverage(tx: Transaction<DB>, family: Family, configuration = true): Binding {
  const binding = bindings.get(tx);
  if (
    !binding ||
    family.items.some((item) => !binding.family.items.includes(item)) ||
    family.assetIds.some((id) => !binding.family.assetIds.includes(id)) ||
    (configuration && family.items.length > 0 && !binding.epoch)
  ) {
    throw new ExpandFamily(family, configuration);
  }
  return binding;
}

/** Untrusted association hints only; reread after sorted family/asset waits before status mutation. */
export async function associatedSeeds(db: Kysely<DB>, ownerId: string, ids: string[]) {
  if (ids.length === 0) return { items: [] as string[], assetIds: [] as string[] };
  // Photos and items are read apart: a stack relates each of its photos to each of its items, so their pairs multiply.
  const {
    rows: [found],
  } = await sql<{ assetIds: string[]; items: string[] }>`WITH selected AS (
      SELECT id,"stackId","livePhotoVideoId" FROM asset WHERE "ownerId"=${ownerId}::uuid AND id=ANY(${ids}::uuid[])
    ), stacked AS (
      SELECT "stackId",id FROM asset WHERE "ownerId"=${ownerId}::uuid
        AND "stackId" IN (SELECT "stackId" FROM selected WHERE "stackId" IS NOT NULL)
    ), related AS (
      SELECT id AS "selectedId",id FROM selected
      UNION SELECT id,"livePhotoVideoId" FROM selected WHERE "livePhotoVideoId" IS NOT NULL
      UNION SELECT selected.id,still.id FROM selected JOIN asset still ON still."livePhotoVideoId"=selected.id AND still."ownerId"=${ownerId}::uuid
      UNION SELECT selected.id,source."assetId" FROM selected
        JOIN studio_export_version result ON result."resultAssetId"=selected.id AND result.state='published'
        JOIN studio_export_version_source source ON source."versionId"=result.id
    ), edited AS (
      SELECT version.item,base.id FROM icloud_edit_version version JOIN asset base ON base.id=version."assetId" AND base."ownerId"=version."ownerId"
      WHERE version."ownerId"=${ownerId}::uuid AND base.id IN (SELECT id FROM related UNION SELECT id FROM stacked)
    )
    SELECT to_json(ARRAY(SELECT id FROM selected WHERE id IN (SELECT "selectedId" FROM related WHERE id IN (SELECT id FROM edited))
        OR "stackId" IN (SELECT "stackId" FROM stacked WHERE id IN (SELECT id FROM edited))
        ORDER BY id LIMIT ${EDIT_FAMILY_LIMIT + 1})) AS "assetIds",
      to_json(ARRAY(SELECT DISTINCT item FROM edited ORDER BY item LIMIT ${EDIT_FAMILY_LIMIT + 1})) AS items`.execute(
    db,
  );
  if (found.assetIds.length > EDIT_FAMILY_LIMIT || found.items.length > EDIT_FAMILY_LIMIT)
    throw new ConflictException('edit_family_too_large');
  return { items: found.items.sort(), assetIds: found.assetIds };
}
