import { Kysely, sql } from 'kysely';
import { DB } from 'src/schema/index.js';
import { anyUuid } from 'src/utils/database.js';

/**
 * An item's details are not sent to the other members of its albums while it is in the trash or offline
 * (`SyncRepository.albumAssetExif`): once it is back, devices that missed them are sent them. The update itself
 * is what moves the rows on in the sync stream. Call it once the change that brought the items back is committed,
 * so it holds no other lock while it waits for one.
 */
export const resendAlbumExif = async (db: Kysely<DB>, ids: string[]): Promise<void> => {
  if (ids.length === 0) {
    return;
  }
  await db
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
    .set({ updatedAt: new Date() })
    .execute()
    // the items are back either way; a device that missed their details has them once they next change
    .catch(() => undefined);
};
