import { Kysely, sql } from 'kysely';
import { chunk } from 'lodash-es';
import { DB } from 'src/schema/index.js';
import { anyUuid } from 'src/utils/database.js';

/**
 * An item's details are not sent to anyone but its owner while it is in the trash or offline: its exif to the other
 * members of its albums (`SyncRepository.albumAssetExif`), its faces to the rest of the owner's people group
 * (`SyncRepository.assetFace`). Once it is back, devices that missed them are sent them. The update itself is what
 * moves the rows on in the sync stream. Call it once the change that brought the items back is committed, so it
 * holds no other lock while it waits for one.
 */
export const resendSharedDetails = async (db: Kysely<DB>, ids: string[]): Promise<void> => {
  // In short steps and one order: a row only reaches the sync stream once its step is committed, and others wait for it.
  for (const step of chunk(ids.toSorted(), 1000)) {
    await resend(db, step);
  }
};

const resend = async (db: Kysely<DB>, ids: string[]) => {
  const exif = db
    .updateTable('asset_exif')
    .where('assetId', '=', anyUuid(ids))
    .where((eb) =>
      eb.exists(
        eb
          .selectFrom('album_asset')
          .select(sql.lit(1).as('exists'))
          .whereRef('album_asset.assetId', '=', 'asset_exif.assetId'),
      ),
    )
    .set({ updatedAt: new Date() });
  const faces = db
    .updateTable('asset_face')
    .where('assetId', '=', anyUuid(ids))
    .where((eb) =>
      eb.exists(
        eb
          .selectFrom('asset')
          .innerJoin('user as owner', 'owner.id', 'asset.ownerId')
          .innerJoin('user as other', 'other.clusterGroupId', 'owner.clusterGroupId')
          .select(sql.lit(1).as('exists'))
          .whereRef('asset.id', '=', 'asset_face.assetId')
          .whereRef('other.id', '!=', 'owner.id'),
      ),
    )
    .set({ updatedAt: new Date() });
  for (const query of [exif, faces]) {
    // the items are back either way; a device that missed their details has them once they next change
    await query.execute().catch(() => {});
  }
};
