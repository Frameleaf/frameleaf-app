import { InjectKysely } from 'nestjs-kysely';
import type { Kysely } from 'kysely';
import { DummyValue, GenerateSql } from 'src/decorators.js';
import { DB } from 'src/schema/index.js';

export class SharedLinkAssetRepository {
  constructor(@InjectKysely() private db: Kysely<DB>) {}

  async remove(sharedLinkId: string, assetId: string[]) {
    const removedRows = await this.db
      .deleteFrom('shared_link_asset')
      .where('shared_link_asset.sharedLinkId', '=', sharedLinkId)
      .where('shared_link_asset.assetId', 'in', assetId)
      .returning('assetId')
      .execute();

    return removedRows.map(({ assetId: removedAssetId }) => removedAssetId);
  }

  @GenerateSql({ params: [{ sourceAssetId: DummyValue.UUID, targetAssetId: DummyValue.UUID }] })
  async copySharedLinks({ sourceAssetId, targetAssetId }: { sourceAssetId: string; targetAssetId: string }) {
    return this.db
      .insertInto('shared_link_asset')
      .expression((qb) =>
        qb
          .selectFrom('shared_link_asset')
          .select((eb) => [eb.val(targetAssetId).as('assetId'), 'shared_link_asset.sharedLinkId'])
          .where('shared_link_asset.assetId', '=', sourceAssetId),
      )
      .onConflict((conflict) => conflict.doNothing())
      .execute();
  }
}
