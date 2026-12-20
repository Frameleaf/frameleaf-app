import { Kysely } from 'kysely';
import { AssetMetadataKey, SyncEntityType, SyncRequestType } from 'src/enum.js';
import { AssetRepository } from 'src/repositories/asset.repository.js';
import { DB } from 'src/schema/index.js';
import { SyncTestContext } from 'test/medium.factory.js';
import { getKyselyDB } from 'test/utils.js';

const METADATA_STREAM = [SyncRequestType.AssetMetadataV1];

let sharedDb: Kysely<DB>;

const completeMarker = () => expect.objectContaining({ type: SyncEntityType.SyncCompleteV1 });

const metadataUpsertPacket = (assetId: string, key: AssetMetadataKey, value: Record<string, unknown>) => ({
  ack: expect.any(String),
  type: SyncEntityType.AssetMetadataV1,
  data: { assetId, key, value },
});

const metadataDeletePacket = (assetId: string, key: AssetMetadataKey) => ({
  ack: expect.any(String),
  type: SyncEntityType.AssetMetadataDeleteV1,
  data: { assetId, key },
});

const createMetadataSyncHarness = async (database: Kysely<DB> = sharedDb) => {
  const syncCtx = new SyncTestContext(database);
  const { auth, user, session } = await syncCtx.newSyncAuthUser();
  const assetRepo = syncCtx.get(AssetRepository);

  const fetchMetadataStream = () => syncCtx.syncStream(auth, METADATA_STREAM);

  const ackAndAssertDrained = async (packets: Array<{ type: string; ack: string }>) => {
    await syncCtx.syncAckAll(auth, packets);
    await syncCtx.assertSyncIsComplete(auth, METADATA_STREAM);
  };

  return { syncCtx, auth, user, session, assetRepo, fetchMetadataStream, ackAndAssertDrained };
};

beforeAll(async () => {
  sharedDb = await getKyselyDB();
});

describe('Asset metadata sync stream (AssetMetadataV1)', () => {
  describe('upserts and updates', () => {
    it('emits newly inserted asset metadata and drains after acknowledgement', async () => {
      const { syncCtx, user, assetRepo, fetchMetadataStream, ackAndAssertDrained } = await createMetadataSyncHarness();
      const { asset } = await syncCtx.newAsset({ ownerId: user.id });

      await assetRepo.upsertMetadata(asset.id, [{ key: AssetMetadataKey.MobileApp, value: { iCloudId: 'abc123' } }]);

      const packets = await fetchMetadataStream();
      expect(packets).toEqual([
        metadataUpsertPacket(asset.id, AssetMetadataKey.MobileApp, { iCloudId: 'abc123' }),
        completeMarker(),
      ]);

      await ackAndAssertDrained(packets);
    });

    it('emits an updated metadata entry when an existing key is overwritten', async () => {
      const { syncCtx, auth, user, assetRepo, fetchMetadataStream, ackAndAssertDrained } =
        await createMetadataSyncHarness();
      const { asset } = await syncCtx.newAsset({ ownerId: user.id });

      await assetRepo.upsertMetadata(asset.id, [{ key: AssetMetadataKey.MobileApp, value: { iCloudId: 'abc123' } }]);

      const initialPackets = await fetchMetadataStream();
      expect(initialPackets).toEqual([
        metadataUpsertPacket(asset.id, AssetMetadataKey.MobileApp, { iCloudId: 'abc123' }),
        completeMarker(),
      ]);
      await syncCtx.syncAckAll(auth, initialPackets);

      await assetRepo.upsertMetadata(asset.id, [{ key: AssetMetadataKey.MobileApp, value: { iCloudId: 'abc456' } }]);

      const refreshedPackets = await fetchMetadataStream();
      expect(refreshedPackets).toEqual([
        metadataUpsertPacket(asset.id, AssetMetadataKey.MobileApp, { iCloudId: 'abc456' }),
        completeMarker(),
      ]);

      await ackAndAssertDrained(refreshedPackets);
    });
  });

  describe('deletions (AssetMetadataDeleteV1)', () => {
    it('emits a deletion event after removing a metadata key', async () => {
      const { syncCtx, auth, user, assetRepo, fetchMetadataStream } = await createMetadataSyncHarness();
      const { asset } = await syncCtx.newAsset({ ownerId: user.id });

      await assetRepo.upsertMetadata(asset.id, [{ key: AssetMetadataKey.MobileApp, value: { iCloudId: 'abc123' } }]);

      const initialPackets = await fetchMetadataStream();
      expect(initialPackets).toEqual([
        metadataUpsertPacket(asset.id, AssetMetadataKey.MobileApp, { iCloudId: 'abc123' }),
        completeMarker(),
      ]);
      await syncCtx.syncAckAll(auth, initialPackets);

      await assetRepo.deleteMetadataByKey(asset.id, AssetMetadataKey.MobileApp);

      await expect(fetchMetadataStream()).resolves.toEqual([
        metadataDeletePacket(asset.id, AssetMetadataKey.MobileApp),
        completeMarker(),
      ]);
    });
  });
});
