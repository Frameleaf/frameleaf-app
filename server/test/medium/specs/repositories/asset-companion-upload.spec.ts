import { Kysely, sql } from 'kysely';
import { randomBytes, randomUUID } from 'node:crypto';
import { AssetMediaStatus } from 'src/dtos/asset-media-response.dto.js';
import { AssetType, AssetVisibility, ChecksumAlgorithm } from 'src/enum.js';
import { AssetUploadResourceRepository } from 'src/repositories/asset-upload-resource.repository.js';
import { LoggingRepository } from 'src/repositories/logging.repository.js';
import { PartnerOriginRepository } from 'src/repositories/partner-origin.repository.js';
import { DB } from 'src/schema/index.js';
import { BaseService } from 'src/services/base.service.js';
import { newMediumService } from 'test/medium.factory.js';
import { getKyselyDB } from 'test/utils.js';

let db: Kysely<DB>;
let uploads: AssetUploadResourceRepository;
beforeAll(async () => {
  db = await getKyselyDB();
  uploads = new AssetUploadResourceRepository(db);
});
afterAll(async () => {
  await db.destroy();
});

const setup = async (quotaSizeInBytes: number | null) => {
  const { ctx } = newMediumService(BaseService, { database: db, real: [], mock: [LoggingRepository] });
  const { user } = await ctx.newUser({ quotaSizeInBytes, quotaUsageInBytes: 0 });
  const checksum = randomBytes(32);
  /** The same 4-byte photo, sent with an unedited original of `size` bytes. */
  const send = async (size: number) => {
    const { id } = await uploads.create(randomUUID(), user.id, {
      checksum,
      contentType: 'image/jpeg',
      size: 4,
      metadata: { filename: 'edited.jpg', fileCreatedAt: new Date(), fileModifiedAt: new Date() },
    });
    const path = `/private/${id}/edited.jpg`;
    await db
      .updateTable('asset_upload_resource')
      .set({
        state: 'verified',
        offset: 4,
        verifiedChecksum: checksum,
        legacyChecksum: randomBytes(20),
        finalPath: path,
      })
      .where('id', '=', id)
      .execute();
    const asset = {
      ownerId: user.id,
      libraryId: null,
      checksum,
      checksumAlgorithm: ChecksumAlgorithm.sha256File,
      originalPath: path,
      originalFileName: 'edited.jpg',
      type: AssetType.Image,
      fileCreatedAt: new Date(),
      fileModifiedAt: new Date(),
      localDateTime: new Date(),
      visibility: AssetVisibility.Timeline,
    };
    const companions = [
      { kind: 'ios-unadjusted' as const, path: `/private/${id}/original.heic`, checksum: randomBytes(32), size },
    ];
    return uploads.locked(id, user.id, (tx, row) =>
      uploads.publish(tx, row, { asset, lock: undefined }, { companions }),
    );
  };
  const state = async (assetId: string) => {
    const { rows } = await sql<{ size: number }>`
      SELECT size::float8 AS size FROM asset_companion_file WHERE "assetId" = ${assetId}::uuid`.execute(db);
    const { quotaUsageInBytes } = await db
      .selectFrom('user')
      .select('quotaUsageInBytes')
      .where('id', '=', user.id)
      .executeTakeFirstOrThrow();
    return { sizes: rows.map(({ size }) => size), used: Number(quotaUsageInBytes) };
  };
  return { ctx, user, send, state };
};

describe('unedited iPhone originals and the quota (FL-1036)', () => {
  it('charges one sent again only for the difference', async () => {
    const { send, state } = await setup(null);
    const { resultAssetId } = await send(1000);
    expect(await state(resultAssetId!)).toEqual({ sizes: [1000], used: 1004 });
    expect((await send(1000)).resultAssetId).toBe(resultAssetId);
    expect(await state(resultAssetId!)).toEqual({ sizes: [1000], used: 1004 });
    await send(600);
    expect(await state(resultAssetId!)).toEqual({ sizes: [600], used: 604 });
  });

  it('keeps the photo and leaves out an unedited original over the quota, new or sent again', async () => {
    const { send, state } = await setup(500);
    const { resultAssetId } = await send(1000);
    expect(await state(resultAssetId!)).toEqual({ sizes: [], used: 4 });
    await send(1000);
    expect(await state(resultAssetId!)).toEqual({ sizes: [], used: 4 });
    await send(400);
    expect(await state(resultAssetId!)).toEqual({ sizes: [400], used: 404 });
  });
});

it('keeps a received copy out of copy removal once its owner uploads the same photo', async () => {
  const { ctx, user, send } = await setup(null);
  const { user: sharer } = await ctx.newUser();
  const origins = new PartnerOriginRepository(db);
  const { resultAssetId } = await send(1000);
  await origins.createOrigin('asset', {
    id: resultAssetId!,
    sourceId: randomUUID(),
    ownerId: user.id,
    rootOwnerId: sharer.id,
    partnerSharedById: sharer.id,
  });
  await expect(origins.getPartnerCopyAssetBatch(user.id, sharer.id, null, 10)).resolves.toEqual([resultAssetId]);

  await expect(send(1000)).resolves.toMatchObject({ resultAssetId, resultStatus: AssetMediaStatus.DUPLICATE });

  await expect(origins.getPartnerCopyAssetBatch(user.id, sharer.id, null, 10)).resolves.toEqual([]);
});
