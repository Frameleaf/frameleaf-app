import { Kysely } from 'kysely';
import type { AuthDto } from 'src/dtos/auth.dto.js';
import { AssetStatus, AssetVisibility, SyncEntityType, SyncRequestType } from 'src/enum.js';
import { PersonRepository } from 'src/repositories/person.repository.js';
import { TrashRepository } from 'src/repositories/trash.repository.js';
import { DB } from 'src/schema/index.js';
import { SyncTestContext } from 'test/medium.factory.js';
import { factory } from 'test/small.factory.js';
import { getKyselyDB, wait } from 'test/utils.js';

type SyncPacket = { type: string; ack: string; data?: any };

let sharedDb: Kysely<DB>;

const syncDone = () => expect.objectContaining({ type: SyncEntityType.SyncCompleteV1 });

const faceDeletePacket = (assetFaceId: string) => ({
  ack: expect.any(String),
  type: SyncEntityType.AssetFaceDeleteV1,
  data: { assetFaceId },
});

const facePayloadFields = (
  assetFace: {
    id: string;
    imageWidth: number;
    imageHeight: number;
    boundingBoxX1: number;
    boundingBoxY1: number;
    boundingBoxX2: number;
    boundingBoxY2: number;
    sourceType: string;
  },
  assetId: string,
  personId: string | null,
) => ({
  id: assetFace.id,
  assetId,
  personId,
  imageWidth: assetFace.imageWidth,
  imageHeight: assetFace.imageHeight,
  boundingBoxX1: assetFace.boundingBoxX1,
  boundingBoxY1: assetFace.boundingBoxY1,
  boundingBoxX2: assetFace.boundingBoxX2,
  boundingBoxY2: assetFace.boundingBoxY2,
  sourceType: assetFace.sourceType,
});

const createFaceSyncHarness = async (database: Kysely<DB> = sharedDb) => {
  const syncCtx = new SyncTestContext(database);
  const { auth, user, session } = await syncCtx.newSyncAuthUser();
  const personRepo = syncCtx.get(PersonRepository);

  const ackAndConfirmEmpty = async (viewer: AuthDto, requestType: SyncRequestType, packets: SyncPacket[]) => {
    await syncCtx.syncAckAll(viewer, packets);
    await syncCtx.assertSyncIsComplete(viewer, [requestType]);
  };

  return { syncCtx, auth, user, session, personRepo, ackAndConfirmEmpty };
};

const assertUnorderedStreamWithComplete = (packets: SyncPacket[], expectedEntries: unknown[]) => {
  expect(packets).toHaveLength(expectedEntries.length + 1);
  expect(packets.slice(0, -1)).toEqual(expect.arrayContaining(expectedEntries));
  expect(packets.at(-1)).toEqual(syncDone());
};

beforeAll(async () => {
  sharedDb = await getKyselyDB();
});

describe('Asset face sync stream (AssetFaceV2)', () => {
  it('streams a newly created face linked to a person and drains on ack', async () => {
    const { syncCtx, auth, ackAndConfirmEmpty } = await createFaceSyncHarness();
    const { asset } = await syncCtx.newAsset({ ownerId: auth.user.id });
    const { person } = await syncCtx.newPerson({ ownerId: auth.user.id });
    const { assetFace } = await syncCtx.newAssetFace({
      assetId: asset.id,
      personGroupId: person.personGroupId,
    });

    const packets = await syncCtx.syncStream(auth, [SyncRequestType.AssetFacesV2]);
    expect(packets).toEqual([
      {
        ack: expect.any(String),
        type: SyncEntityType.AssetFaceV2,
        data: expect.objectContaining(facePayloadFields(assetFace, asset.id, person.personGroupId)),
      },
      syncDone(),
    ]);

    await ackAndConfirmEmpty(auth, SyncRequestType.AssetFacesV2, packets);
  });

  it('includes deletedAt and isVisible metadata and later streams hard deletion', async () => {
    const { syncCtx, auth, personRepo, ackAndConfirmEmpty } = await createFaceSyncHarness();
    const { asset } = await syncCtx.newAsset({ ownerId: auth.user.id });
    const { person } = await syncCtx.newPerson({ ownerId: auth.user.id });
    const { assetFace } = await syncCtx.newAssetFace({
      assetId: asset.id,
      personGroupId: person.personGroupId,
    });

    const upsertPackets = await syncCtx.syncStream(auth, [SyncRequestType.AssetFacesV2]);
    expect(upsertPackets).toEqual([
      {
        ack: expect.any(String),
        type: SyncEntityType.AssetFaceV2,
        data: expect.objectContaining({
          ...facePayloadFields(assetFace, asset.id, person.personGroupId),
          deletedAt: null,
          isVisible: true,
        }),
      },
      syncDone(),
    ]);

    await ackAndConfirmEmpty(auth, SyncRequestType.AssetFacesV2, upsertPackets);

    await personRepo.deleteAssetFace(assetFace.id);

    const deletePackets = await syncCtx.syncStream(auth, [SyncRequestType.AssetFacesV2]);
    expect(deletePackets).toEqual([faceDeletePacket(assetFace.id), syncDone()]);

    await ackAndConfirmEmpty(auth, SyncRequestType.AssetFacesV2, deletePackets);
  });

  it('streams a deletion record when a face is removed prior to initial sync', async () => {
    const { syncCtx, auth, personRepo, ackAndConfirmEmpty } = await createFaceSyncHarness();
    const { asset } = await syncCtx.newAsset({ ownerId: auth.user.id });
    const { assetFace } = await syncCtx.newAssetFace({ assetId: asset.id });
    await personRepo.deleteAssetFace(assetFace.id);

    const packets = await syncCtx.syncStream(auth, [SyncRequestType.AssetFacesV2]);
    expect(packets).toEqual([faceDeletePacket(assetFace.id), syncDone()]);

    await ackAndConfirmEmpty(auth, SyncRequestType.AssetFacesV2, packets);
  });

  it('isolates face upserts and deletions from unrelated users', async () => {
    const { syncCtx, auth, personRepo } = await createFaceSyncHarness();
    const { user: otherUser } = await syncCtx.newUser();
    const { session: otherSession } = await syncCtx.newSession({ userId: otherUser.id });
    const otherAuth = factory.auth({ session: otherSession, user: otherUser });
    const { asset: otherAsset } = await syncCtx.newAsset({ ownerId: otherUser.id });
    const { assetFace } = await syncCtx.newAssetFace({ assetId: otherAsset.id });

    expect(await syncCtx.syncStream(otherAuth, [SyncRequestType.AssetFacesV2])).toEqual([
      expect.objectContaining({ type: SyncEntityType.AssetFaceV2 }),
      syncDone(),
    ]);
    await syncCtx.assertSyncIsComplete(auth, [SyncRequestType.AssetFacesV2]);

    await personRepo.deleteAssetFace(assetFace.id);

    expect(await syncCtx.syncStream(otherAuth, [SyncRequestType.AssetFacesV2])).toEqual([
      expect.objectContaining({ type: SyncEntityType.AssetFaceDeleteV1 }),
      syncDone(),
    ]);
    await syncCtx.assertSyncIsComplete(auth, [SyncRequestType.AssetFacesV2]);
  });
});

describe('Asset face sync stream (AssetFaceV3)', () => {
  it('streams the full V3 face payload for an owned asset and completes after ack', async () => {
    const { syncCtx, auth, ackAndConfirmEmpty } = await createFaceSyncHarness();
    const { asset } = await syncCtx.newAsset({ ownerId: auth.user.id });
    const { person } = await syncCtx.newPerson({ ownerId: auth.user.id });
    const { assetFace } = await syncCtx.newAssetFace({
      assetId: asset.id,
      personGroupId: person.personGroupId,
    });

    const packets = await syncCtx.syncStream(auth, [SyncRequestType.AssetFacesV3]);
    expect(packets).toEqual([
      {
        ack: expect.any(String),
        type: SyncEntityType.AssetFaceV3,
        data: {
          ...facePayloadFields(assetFace, asset.id, person.personGroupId),
          deletedAt: null,
          isVisible: true,
        },
      },
      syncDone(),
    ]);

    await ackAndConfirmEmpty(auth, SyncRequestType.AssetFacesV3, packets);
  });

  it('streams an unassigned face with null personId', async () => {
    const { syncCtx, auth } = await createFaceSyncHarness();
    const { asset } = await syncCtx.newAsset({ ownerId: auth.user.id });
    const { assetFace } = await syncCtx.newAssetFace({ assetId: asset.id });

    const packets = await syncCtx.syncStream(auth, [SyncRequestType.AssetFacesV3]);
    expect(packets).toEqual([
      {
        ack: expect.any(String),
        type: SyncEntityType.AssetFaceV3,
        data: expect.objectContaining({ id: assetFace.id, assetId: asset.id, personId: null }),
      },
      syncDone(),
    ]);
  });

  it('streams a hard deletion for an owned face assigned to a person', async () => {
    const { syncCtx, auth, personRepo, ackAndConfirmEmpty } = await createFaceSyncHarness();
    const { asset } = await syncCtx.newAsset({ ownerId: auth.user.id });
    const { person } = await syncCtx.newPerson({ ownerId: auth.user.id });
    const { assetFace } = await syncCtx.newAssetFace({
      assetId: asset.id,
      personGroupId: person.personGroupId,
    });
    await personRepo.deleteAssetFace(assetFace.id);

    const packets = await syncCtx.syncStream(auth, [SyncRequestType.AssetFacesV3]);
    expect(packets).toEqual([faceDeletePacket(assetFace.id), syncDone()]);

    await ackAndConfirmEmpty(auth, SyncRequestType.AssetFacesV3, packets);
  });

  it('streams a hard deletion for an owned face without an assigned person', async () => {
    const { syncCtx, auth, personRepo } = await createFaceSyncHarness();
    const { asset } = await syncCtx.newAsset({ ownerId: auth.user.id });
    const { assetFace } = await syncCtx.newAssetFace({ assetId: asset.id });
    await personRepo.deleteAssetFace(assetFace.id);

    expect(await syncCtx.syncStream(auth, [SyncRequestType.AssetFacesV3])).toEqual([
      faceDeletePacket(assetFace.id),
      syncDone(),
    ]);
  });

  describe('cluster-group sharing', () => {
    it('delivers faces owned by a peer in the same cluster group', async () => {
      const { syncCtx, auth, user, ackAndConfirmEmpty } = await createFaceSyncHarness();
      const { user: clusterPeer } = await syncCtx.newUser({ clusterGroupId: user.clusterGroupId });
      const { asset } = await syncCtx.newAsset({ ownerId: clusterPeer.id });
      const { person } = await syncCtx.newPerson({ ownerId: clusterPeer.id });
      const { assetFace } = await syncCtx.newAssetFace({
        assetId: asset.id,
        personGroupId: person.personGroupId,
      });

      const packets = await syncCtx.syncStream(auth, [SyncRequestType.AssetFacesV3]);
      expect(packets).toEqual([
        {
          ack: expect.any(String),
          type: SyncEntityType.AssetFaceV3,
          data: expect.objectContaining({
            id: assetFace.id,
            assetId: asset.id,
            personId: person.personGroupId,
          }),
        },
        syncDone(),
      ]);

      await ackAndConfirmEmpty(auth, SyncRequestType.AssetFacesV3, packets);
    });

    it('propagates soft-delete updates on faces from a peer in the same cluster group', async () => {
      const { syncCtx, auth, user, personRepo, ackAndConfirmEmpty } = await createFaceSyncHarness();
      const { user: clusterPeer } = await syncCtx.newUser({ clusterGroupId: user.clusterGroupId });
      const { asset } = await syncCtx.newAsset({ ownerId: clusterPeer.id });
      const { person } = await syncCtx.newPerson({ ownerId: clusterPeer.id });
      const { assetFace } = await syncCtx.newAssetFace({
        assetId: asset.id,
        personGroupId: person.personGroupId,
      });

      const initialPackets = await syncCtx.syncStream(auth, [SyncRequestType.AssetFacesV3]);
      expect(initialPackets).toEqual([expect.objectContaining({ type: SyncEntityType.AssetFaceV3 }), syncDone()]);
      await ackAndConfirmEmpty(auth, SyncRequestType.AssetFacesV3, initialPackets);

      await personRepo.softDeleteAssetFaces(assetFace.id);

      expect(await syncCtx.syncStream(auth, [SyncRequestType.AssetFacesV3])).toEqual([
        {
          ack: expect.any(String),
          type: SyncEntityType.AssetFaceV3,
          data: expect.objectContaining({ id: assetFace.id, deletedAt: expect.any(String) }),
        },
        syncDone(),
      ]);
    });

    it('propagates hard deletions on faces from a peer in the same cluster group', async () => {
      const { syncCtx, auth, user, personRepo } = await createFaceSyncHarness();
      const { user: clusterPeer } = await syncCtx.newUser({ clusterGroupId: user.clusterGroupId });
      const { asset } = await syncCtx.newAsset({ ownerId: clusterPeer.id });
      const { person } = await syncCtx.newPerson({ ownerId: clusterPeer.id });
      const { assetFace } = await syncCtx.newAssetFace({
        assetId: asset.id,
        personGroupId: person.personGroupId,
      });

      await personRepo.deleteAssetFace(assetFace.id);

      const packets = await syncCtx.syncStream(auth, [SyncRequestType.AssetFacesV3]);
      expect(packets).toEqual([faceDeletePacket(assetFace.id), syncDone()]);
    });

    it('blocks face upserts and deletions from users in a different cluster group', async () => {
      const { syncCtx, auth, personRepo } = await createFaceSyncHarness();
      const { user: outsider } = await syncCtx.newUser();
      const { session: outsiderSession } = await syncCtx.newSession({ userId: outsider.id });
      const outsiderAuth = factory.auth({ session: outsiderSession, user: outsider });
      const { asset } = await syncCtx.newAsset({ ownerId: outsider.id });
      const { person } = await syncCtx.newPerson({ ownerId: outsider.id });
      const { assetFace } = await syncCtx.newAssetFace({
        assetId: asset.id,
        personGroupId: person.personGroupId,
      });

      expect(await syncCtx.syncStream(outsiderAuth, [SyncRequestType.AssetFacesV3])).toEqual([
        expect.objectContaining({ type: SyncEntityType.AssetFaceV3 }),
        syncDone(),
      ]);
      await syncCtx.assertSyncIsComplete(auth, [SyncRequestType.AssetFacesV3]);

      await personRepo.deleteAssetFace(assetFace.id);

      expect(await syncCtx.syncStream(outsiderAuth, [SyncRequestType.AssetFacesV3])).toEqual([
        expect.objectContaining({ type: SyncEntityType.AssetFaceDeleteV1 }),
        syncDone(),
      ]);
      await syncCtx.assertSyncIsComplete(auth, [SyncRequestType.AssetFacesV3]);
    });

    it.each([true, false])(
      'suppresses faces on a cluster peer trashed asset until restored (syncedBefore=%s)',
      async (syncedBefore) => {
        const { syncCtx, auth, user } = await createFaceSyncHarness();
        const { user: clusterPeer } = await syncCtx.newUser({ clusterGroupId: user.clusterGroupId });
        const { asset } = await syncCtx.newAsset({ ownerId: clusterPeer.id });
        const { assetFace } = await syncCtx.newAssetFace({ assetId: asset.id });

        const drainFaceIds = async (viewer: AuthDto) => {
          await wait(2);
          const packets: SyncPacket[] = await syncCtx.syncStream(viewer, [SyncRequestType.AssetFacesV3]);
          await syncCtx.syncAckAll(viewer, packets);
          return packets.filter(({ type }) => type === SyncEntityType.AssetFaceV3).map(({ data }) => data.id as string);
        };

        if (syncedBefore) {
          await expect(drainFaceIds(auth)).resolves.toEqual([assetFace.id]);
        }

        await sharedDb
          .updateTable('asset')
          .set({ status: AssetStatus.Trashed, deletedAt: new Date() })
          .where('id', '=', asset.id)
          .execute();
        await sharedDb.updateTable('asset_face').set({ boundingBoxX1: 5 }).where('id', '=', assetFace.id).execute();

        await expect(drainFaceIds(auth)).resolves.toEqual([]);

        const { session: peerSession } = await syncCtx.newSession({ userId: clusterPeer.id });
        const peerAuth = factory.auth({
          session: peerSession,
          user: { id: clusterPeer.id, name: clusterPeer.name, email: clusterPeer.email },
        });
        await expect(drainFaceIds(peerAuth)).resolves.toEqual([assetFace.id]);

        const trashRepo = new TrashRepository(sharedDb);
        await expect(trashRepo.restoreAll([asset.id], peerAuth)).resolves.toEqual([asset.id]);
        await expect(drainFaceIds(auth)).resolves.toEqual([assetFace.id]);
      },
    );

    it('keeps face updateId untouched when restoring a trashed asset without cluster peers', async () => {
      const { syncCtx, auth } = await createFaceSyncHarness();
      const { asset } = await syncCtx.newAsset({
        ownerId: auth.user.id,
        status: AssetStatus.Trashed,
        deletedAt: new Date(),
      });
      const { assetFace } = await syncCtx.newAssetFace({ assetId: asset.id });

      const readUpdateId = () =>
        sharedDb.selectFrom('asset_face').select('updateId').where('id', '=', assetFace.id).executeTakeFirstOrThrow();

      const priorUpdate = await readUpdateId();
      const trashRepo = new TrashRepository(sharedDb);
      await expect(trashRepo.restoreAll([asset.id], auth)).resolves.toEqual([asset.id]);
      await expect(readUpdateId()).resolves.toEqual(priorUpdate);
    });
  });
});

describe.each([
  { requestType: SyncRequestType.AssetFacesV2, entityType: SyncEntityType.AssetFaceV2, sharedCluster: false },
  { requestType: SyncRequestType.AssetFacesV3, entityType: SyncEntityType.AssetFaceV3, sharedCluster: false },
  { requestType: SyncRequestType.AssetFacesV3, entityType: SyncEntityType.AssetFaceV3, sharedCluster: true },
])(
  'Hidden content filtering for face streams ($requestType, sharedCluster=$sharedCluster)',
  ({ requestType, entityType, sharedCluster }) => {
    it('hides NSFW face upserts and deletions unless the session has elevated access', async () => {
      const { syncCtx, auth, user, personRepo } = await createFaceSyncHarness();
      const { user: assetOwner } = sharedCluster
        ? await syncCtx.newUser({ clusterGroupId: user.clusterGroupId })
        : { user };

      const { asset: nsfwAsset } = await syncCtx.newAsset({ ownerId: assetOwner.id, is_nsfw: true });
      const { asset: safeAsset } = await syncCtx.newAsset({ ownerId: assetOwner.id, is_nsfw: false });
      const { assetFace: nsfwFace } = await syncCtx.newAssetFace({ assetId: nsfwAsset.id });
      const { assetFace: safeFace } = await syncCtx.newAssetFace({ assetId: safeAsset.id });

      const nsfwFilteredAuth: AuthDto = { ...auth, hideNsfwAssets: true };
      const elevatedAuth: AuthDto = {
        ...auth,
        session: { ...auth.session!, hasElevatedPermission: true },
      };

      expect(await syncCtx.syncStream(nsfwFilteredAuth, [requestType])).toEqual([
        expect.objectContaining({ type: entityType, data: expect.objectContaining({ id: safeFace.id }) }),
        syncDone(),
      ]);

      // Faces inserted within the same millisecond may arrive in any relative order.
      const elevatedUpserts = await syncCtx.syncStream(elevatedAuth, [requestType]);
      assertUnorderedStreamWithComplete(elevatedUpserts, [
        expect.objectContaining({ type: entityType, data: expect.objectContaining({ id: nsfwFace.id }) }),
        expect.objectContaining({ type: entityType, data: expect.objectContaining({ id: safeFace.id }) }),
      ]);

      await personRepo.deleteAssetFace(nsfwFace.id);
      await personRepo.deleteAssetFace(safeFace.id);

      expect(await syncCtx.syncStream(nsfwFilteredAuth, [requestType])).toEqual([
        expect.objectContaining({
          type: SyncEntityType.AssetFaceDeleteV1,
          data: { assetFaceId: safeFace.id },
        }),
        syncDone(),
      ]);

      const elevatedDeletes = await syncCtx.syncStream(elevatedAuth, [requestType]);
      assertUnorderedStreamWithComplete(elevatedDeletes, [
        expect.objectContaining({
          type: SyncEntityType.AssetFaceDeleteV1,
          data: { assetFaceId: nsfwFace.id },
        }),
        expect.objectContaining({
          type: SyncEntityType.AssetFaceDeleteV1,
          data: { assetFaceId: safeFace.id },
        }),
      ]);
    });

    it('suppresses tag-hidden face upserts and deletions for restricted viewers', async () => {
      const { syncCtx, auth, user, personRepo } = await createFaceSyncHarness();
      const { user: assetOwner } = sharedCluster
        ? await syncCtx.newUser({ clusterGroupId: user.clusterGroupId })
        : { user };

      const { asset } = await syncCtx.newAsset({ ownerId: assetOwner.id });
      const { assetFace } = await syncCtx.newAssetFace({ assetId: asset.id });
      const { tag } = await syncCtx.newTag({ userId: assetOwner.id, value: 'suppressed' });
      await syncCtx.newTagAsset({ tagIds: [tag.id!], assetIds: [asset.id] });

      const suppressedAuth: AuthDto = {
        ...auth,
        hiddenContent: {
          userId: user.id,
          includeNsfw: false,
          tagIds: [tag.id!],
          personIds: [],
          petIds: [],
          scope: 'visible' as const,
        },
      };

      await syncCtx.assertSyncIsComplete(suppressedAuth, [requestType]);

      expect(await syncCtx.syncStream(auth, [requestType])).toEqual([
        expect.objectContaining({ type: entityType, data: expect.objectContaining({ id: assetFace.id }) }),
        syncDone(),
      ]);

      await personRepo.deleteAssetFace(assetFace.id);
      await syncCtx.assertSyncIsComplete(suppressedAuth, [requestType]);
    });
  },
);

describe('Cluster visibility restrictions for AssetFaceV3', () => {
  it.each([AssetVisibility.Hidden, AssetVisibility.Locked])(
    'withholds %s asset face upserts and deletions from other cluster members',
    async (visibility) => {
      const { syncCtx, auth, user, personRepo } = await createFaceSyncHarness();
      const { user: clusterPeer } = await syncCtx.newUser({ clusterGroupId: user.clusterGroupId });
      const { asset } = await syncCtx.newAsset({ ownerId: clusterPeer.id, visibility });
      const { assetFace } = await syncCtx.newAssetFace({ assetId: asset.id });

      await syncCtx.assertSyncIsComplete(auth, [SyncRequestType.AssetFacesV3]);

      await personRepo.deleteAssetFace(assetFace.id);

      await syncCtx.assertSyncIsComplete(auth, [SyncRequestType.AssetFacesV3]);
    },
  );
});
