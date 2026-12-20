import { Kysely, sql } from 'kysely';
import { createHash, randomBytes } from 'node:crypto';
import type { AuthDto } from 'src/dtos/auth.dto.js';
import { AssetVisibility, ChecksumAlgorithm, SyncEntityType, SyncRequestType } from 'src/enum.js';
import { AssetChecksumRepository } from 'src/repositories/asset-checksum.repository.js';
import { AssetRepository } from 'src/repositories/asset.repository.js';
import { DB } from 'src/schema/index.js';
import { SyncTestContext } from 'test/medium.factory.js';
import { factory } from 'test/small.factory.js';
import { getKyselyDB } from 'test/utils.js';

type SyncEnvelope = { type: string; ack: string; data?: any };

type SyntheticFile = {
  payload: Buffer;
  sha1: Buffer;
  sha256: Buffer;
};

let sharedDb: Kysely<DB>;

const completeMarker = () => expect.objectContaining({ type: SyncEntityType.SyncCompleteV1 });

const synthesizeFile = (payload: Buffer = randomBytes(64)): SyntheticFile => ({
  payload,
  sha1: createHash('sha1').update(payload).digest(),
  sha256: createHash('sha256').update(payload).digest(),
});

const persistChecksumRecord = (
  syncCtx: SyncTestContext,
  asset: { id: string; originalPath: string },
  file: SyntheticFile,
  source: 'upload' | 'integrity',
) =>
  syncCtx.get(AssetChecksumRepository).recordAssetChecksums({
    assetId: asset.id,
    sha1: file.sha1,
    sha256: file.sha256,
    sizeInBytes: file.payload.length,
    path: asset.originalPath,
    source,
  });

const findStreamedChecksum = (
  envelopes: SyncEnvelope[],
  entityType: SyncEntityType,
  assetId: string,
): string | undefined =>
  envelopes.find((entry) => entry.type === entityType && entry.data?.id === assetId)?.data?.checksum;

const createAssetSyncHarness = async (database: Kysely<DB> = sharedDb) => {
  const syncCtx = new SyncTestContext(database);
  const { auth, user, session } = await syncCtx.newSyncAuthUser();

  const ackAndConfirmComplete = async (viewer: AuthDto, requests: SyncRequestType[], envelopes: SyncEnvelope[]) => {
    await syncCtx.syncAckAll(viewer, envelopes);
    await syncCtx.assertSyncIsComplete(viewer, requests);
  };

  return { syncCtx, auth, user, session, ackAndConfirmComplete };
};

beforeAll(async () => {
  sharedDb = await getKyselyDB();
});

describe('Asset sync stream (AssetV2 and AssetV3)', () => {
  describe('lifecycle and ownership', () => {
    it('streams the full AssetV2 record for an initial asset and completes after ack', async () => {
      const fileName = 'firstAsset';
      const checksumBase64 = '1115vHcVkZzNp3Q9G+FEA0nu6zUbGb4Tj4UOXkN0wRA=';
      const thumbhashBase64 = '2225vHcVkZzNp3Q9G+FEA0nu6zUbGb4Tj4UOXkN0wRA=';
      const timestamp = new Date().toISOString();

      const { syncCtx, auth, ackAndConfirmComplete } = await createAssetSyncHarness();
      const { asset } = await syncCtx.newAsset({
        originalFileName: fileName,
        ownerId: auth.user.id,
        checksum: Buffer.from(checksumBase64, 'base64'),
        thumbhash: Buffer.from(thumbhashBase64, 'base64'),
        fileCreatedAt: timestamp,
        fileModifiedAt: timestamp,
        localDateTime: timestamp,
        createdAt: timestamp,
        deletedAt: null,
        duration: 600_000,
        libraryId: null,
        width: 1920,
        height: 1080,
      });

      const envelopes = await syncCtx.syncStream(auth, [SyncRequestType.AssetsV2]);
      expect(envelopes).toEqual([
        {
          ack: expect.any(String),
          type: SyncEntityType.AssetV2,
          data: {
            id: asset.id,
            originalFileName: fileName,
            ownerId: asset.ownerId,
            thumbhash: thumbhashBase64,
            checksum: checksumBase64,
            deletedAt: asset.deletedAt,
            fileCreatedAt: asset.fileCreatedAt,
            fileModifiedAt: asset.fileModifiedAt,
            createdAt: asset.createdAt,
            isFavorite: asset.isFavorite,
            localDateTime: asset.localDateTime,
            type: asset.type,
            visibility: asset.visibility,
            duration: asset.duration,
            stackId: null,
            livePhotoVideoId: null,
            libraryId: asset.libraryId,
            width: asset.width,
            height: asset.height,
            isEdited: asset.isEdited,
          },
        },
        completeMarker(),
      ]);

      await ackAndConfirmComplete(auth, [SyncRequestType.AssetsV2], envelopes);
    });

    it('streams an AssetDeleteV1 event after removing an owned asset', async () => {
      const { syncCtx, auth, ackAndConfirmComplete } = await createAssetSyncHarness();
      const assetRepo = syncCtx.get(AssetRepository);
      const { asset } = await syncCtx.newAsset({ ownerId: auth.user.id });

      await assetRepo.remove(asset);

      const envelopes = await syncCtx.syncStream(auth, [SyncRequestType.AssetsV2]);
      expect(envelopes).toEqual([
        {
          ack: expect.any(String),
          type: SyncEntityType.AssetDeleteV1,
          data: { assetId: asset.id },
        },
        completeMarker(),
      ]);

      await ackAndConfirmComplete(auth, [SyncRequestType.AssetsV2], envelopes);
    });

    it('isolates asset upserts and deletions from unrelated users', async () => {
      const { syncCtx, auth } = await createAssetSyncHarness();
      const assetRepo = syncCtx.get(AssetRepository);
      const { user: otherUser } = await syncCtx.newUser();
      const { session: otherSession } = await syncCtx.newSession({ userId: otherUser.id });
      const otherAuth = factory.auth({ session: otherSession, user: otherUser });
      const { asset: otherAsset } = await syncCtx.newAsset({ ownerId: otherUser.id });

      expect(await syncCtx.syncStream(otherAuth, [SyncRequestType.AssetsV2])).toEqual([
        expect.objectContaining({ type: SyncEntityType.AssetV2 }),
        completeMarker(),
      ]);
      await syncCtx.assertSyncIsComplete(auth, [SyncRequestType.AssetsV2]);

      await assetRepo.remove(otherAsset);

      expect(await syncCtx.syncStream(otherAuth, [SyncRequestType.AssetsV2])).toEqual([
        expect.objectContaining({ type: SyncEntityType.AssetDeleteV1 }),
        completeMarker(),
      ]);
      await syncCtx.assertSyncIsComplete(auth, [SyncRequestType.AssetsV2]);
    });
  });

  describe('checksum selection and SHA-256 promotion', () => {
    it('retains the path-derived checksum for external path-hashed assets even with recorded digests (FL-69)', async () => {
      const { syncCtx, auth } = await createAssetSyncHarness();
      const pathDigest = randomBytes(20);
      const { asset } = await syncCtx.newAsset({
        ownerId: auth.user.id,
        checksum: pathDigest,
        checksumAlgorithm: ChecksumAlgorithm.sha1Path,
        originalPath: '/external/photos/lake.png',
      });

      // Simulates an external recovery checksum entry attached to a path-hashed asset.
      await sql`INSERT INTO public.asset_checksum ("assetId", sha1, sha256, "sizeInBytes", "verifiedPaths", "linkCount", evidence, "verifiedAt", "updatedAt")
        VALUES (${asset.id}::uuid, ${randomBytes(20)}, ${randomBytes(32)}, 5, ARRAY[${asset.originalPath}]::text[], 1,
          '{"source":"recovery"}'::jsonb, now(), now())`.execute(sharedDb);

      const envelopes = await syncCtx.syncStream(auth, [SyncRequestType.AssetsV2]);
      expect(envelopes).toEqual([
        expect.objectContaining({
          type: SyncEntityType.AssetV2,
          data: expect.objectContaining({
            id: asset.id,
            checksum: pathDigest.toString('base64'),
          }),
        }),
        completeMarker(),
      ]);
    });

    it('emits the upload-recorded SHA-256 digest rather than the companion SHA-1 digest', async () => {
      const { syncCtx, auth } = await createAssetSyncHarness();
      const sampleFile = synthesizeFile();
      const { asset } = await syncCtx.newAsset({
        ownerId: auth.user.id,
        checksum: sampleFile.sha256,
        checksumAlgorithm: ChecksumAlgorithm.sha256File,
      });
      await persistChecksumRecord(syncCtx, asset, sampleFile, 'upload');

      const envelopes = await syncCtx.syncStream(auth, [SyncRequestType.AssetsV2]);
      expect(envelopes).toEqual([expect.objectContaining({ type: SyncEntityType.AssetV2 }), completeMarker()]);
      expect(findStreamedChecksum(envelopes, SyncEntityType.AssetV2, asset.id)).toBe(
        sampleFile.sha256.toString('base64'),
      );
    });

    it('emits integrity-verified SHA-256 for checked SHA-1 assets while falling back to SHA-1 for unchecked assets', async () => {
      const { syncCtx, auth } = await createAssetSyncHarness();
      const checkedFile = synthesizeFile();
      const uncheckedFile = synthesizeFile();

      const { asset: verifiedAsset } = await syncCtx.newAsset({
        ownerId: auth.user.id,
        checksum: checkedFile.sha1,
        checksumAlgorithm: ChecksumAlgorithm.sha1File,
      });
      const { asset: unverifiedAsset } = await syncCtx.newAsset({
        ownerId: auth.user.id,
        checksum: uncheckedFile.sha1,
        checksumAlgorithm: ChecksumAlgorithm.sha1File,
      });

      await persistChecksumRecord(syncCtx, verifiedAsset, checkedFile, 'integrity');

      const envelopes = await syncCtx.syncStream(auth, [SyncRequestType.AssetsV2]);
      expect(findStreamedChecksum(envelopes, SyncEntityType.AssetV2, verifiedAsset.id)).toBe(
        checkedFile.sha256.toString('base64'),
      );
      expect(findStreamedChecksum(envelopes, SyncEntityType.AssetV2, unverifiedAsset.id)).toBe(
        uncheckedFile.sha1.toString('base64'),
      );
    });

    it('re-emits a legacy SHA-1 asset on both V2 and V3 streams once promoted to SHA-256', async () => {
      const { syncCtx, auth, ackAndConfirmComplete } = await createAssetSyncHarness();
      const sampleFile = synthesizeFile();
      const dualRequests = [SyncRequestType.AssetsV2, SyncRequestType.AssetsV3];

      const { asset } = await syncCtx.newAsset({
        ownerId: auth.user.id,
        checksum: sampleFile.sha1,
        checksumAlgorithm: ChecksumAlgorithm.sha1File,
      });

      const initialStream = await syncCtx.syncStream(auth, dualRequests);
      expect(findStreamedChecksum(initialStream, SyncEntityType.AssetV2, asset.id)).toBe(
        sampleFile.sha1.toString('base64'),
      );
      expect(findStreamedChecksum(initialStream, SyncEntityType.AssetV3, asset.id)).toBe(
        sampleFile.sha1.toString('base64'),
      );
      await ackAndConfirmComplete(auth, dualRequests, initialStream);

      await persistChecksumRecord(syncCtx, asset, sampleFile, 'integrity');
      await expect(
        syncCtx
          .get(AssetChecksumRepository)
          .promoteToSha256({ assetId: asset.id, sha1: sampleFile.sha1, sha256: sampleFile.sha256 }),
      ).resolves.toBe(true);

      const promotedStream = await syncCtx.syncStream(auth, dualRequests);
      expect(promotedStream.filter((entry) => entry.type !== SyncEntityType.SyncCompleteV1)).toEqual([
        expect.objectContaining({
          type: SyncEntityType.AssetV2,
          data: expect.objectContaining({ id: asset.id }),
        }),
        expect.objectContaining({
          type: SyncEntityType.AssetV3,
          data: expect.objectContaining({ id: asset.id }),
        }),
      ]);
      expect(findStreamedChecksum(promotedStream, SyncEntityType.AssetV2, asset.id)).toBe(
        sampleFile.sha256.toString('base64'),
      );
      expect(findStreamedChecksum(promotedStream, SyncEntityType.AssetV3, asset.id)).toBe(
        sampleFile.sha256.toString('base64'),
      );
      await ackAndConfirmComplete(auth, dualRequests, promotedStream);
    });
  });
});

describe('Locked visibility handling in own-asset sync streams (FL-1767)', () => {
  const seedLockedAsset = (syncCtx: SyncTestContext, ownerId: string) =>
    syncCtx.newAsset({
      ownerId,
      visibility: AssetVisibility.Locked,
      originalFileName: 'private.jpg',
      thumbhash: Buffer.from('2225vHcVkZzNp3Q9G+FEA0nu6zUbGb4Tj4UOXkN0wRA=', 'base64'),
      width: 1920,
      height: 1080,
    });

  it('redacts locked asset fields on AssetV2 and omits EXIF when session lacks elevation', async () => {
    const { syncCtx, auth } = await createAssetSyncHarness();
    const { asset } = await seedLockedAsset(syncCtx, auth.user.id);
    await syncCtx.newExif({ assetId: asset.id, make: 'Canon', latitude: 51.5, longitude: -0.12 });

    const envelopes = await syncCtx.syncStream(auth, [SyncRequestType.AssetsV2, SyncRequestType.AssetExifsV1]);
    expect(envelopes).toEqual([
      {
        ack: expect.any(String),
        type: SyncEntityType.AssetV2,
        data: {
          id: asset.id,
          ownerId: auth.user.id,
          originalFileName: '',
          thumbhash: null,
          checksum: '',
          fileCreatedAt: null,
          fileModifiedAt: null,
          createdAt: null,
          localDateTime: null,
          duration: null,
          type: asset.type,
          deletedAt: null,
          isFavorite: false,
          visibility: AssetVisibility.Locked,
          livePhotoVideoId: null,
          stackId: null,
          libraryId: null,
          width: null,
          height: null,
          isEdited: false,
        },
      },
      completeMarker(),
    ]);
  });

  it('omits locked assets from the AssetV3 stream for a non-elevated session', async () => {
    const { syncCtx, auth } = await createAssetSyncHarness();
    await seedLockedAsset(syncCtx, auth.user.id);
    const { asset: standardAsset } = await syncCtx.newAsset({ ownerId: auth.user.id });

    const envelopes = await syncCtx.syncStream(auth, [SyncRequestType.AssetsV3]);
    const returnedIds = envelopes
      .filter(({ type }) => type === SyncEntityType.AssetV3)
      .map(({ data }: SyncEnvelope) => data.id);
    expect(returnedIds).toEqual([standardAsset.id]);
  });

  it('streams complete locked asset metadata and EXIF for an elevated session', async () => {
    const { syncCtx, auth } = await createAssetSyncHarness();
    const { asset } = await seedLockedAsset(syncCtx, auth.user.id);
    await syncCtx.newExif({ assetId: asset.id, make: 'Canon' });

    const elevatedAuth: AuthDto = {
      ...auth,
      session: { ...auth.session!, hasElevatedPermission: true },
    };

    const envelopes = await syncCtx.syncStream(elevatedAuth, [SyncRequestType.AssetsV2, SyncRequestType.AssetExifsV1]);
    expect(envelopes).toEqual([
      expect.objectContaining({
        type: SyncEntityType.AssetV2,
        data: expect.objectContaining({
          id: asset.id,
          originalFileName: 'private.jpg',
          width: 1920,
          visibility: AssetVisibility.Locked,
        }),
      }),
      expect.objectContaining({
        type: SyncEntityType.AssetExifV1,
        data: expect.objectContaining({ assetId: asset.id, make: 'Canon' }),
      }),
      completeMarker(),
    ]);
  });
});
