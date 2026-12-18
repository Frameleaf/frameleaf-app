import { Kysely } from 'kysely';
import { AssetLockReason, AssetType } from 'src/enum.js';
import { AssetRepository } from 'src/repositories/asset.repository.js';
import { LoggingRepository } from 'src/repositories/logging.repository.js';
import { StackRepository } from 'src/repositories/stack.repository.js';
import { DB } from 'src/schema/index.js';
import { BaseService } from 'src/services/base.service.js';
import { newMediumService } from 'test/medium.factory.js';
import { getKyselyDB } from 'test/utils.js';

let db: Kysely<DB>;
beforeAll(async () => {
  db = await getKyselyDB();
});

const setup = async () => {
  const { ctx } = newMediumService(BaseService, { database: db, real: [StackRepository], mock: [LoggingRepository] });
  const { user } = await ctx.newUser();
  const add = async (
    originalFileName: string,
    type = AssetType.Image,
    takenAt = '2026-06-01T10:00:00.000Z',
    localAt = takenAt,
  ) => {
    const { asset } = await ctx.newAsset({
      ownerId: user.id,
      type,
      originalFileName,
      fileCreatedAt: new Date(takenAt),
      localDateTime: new Date(localAt),
    });
    return asset.id;
  };
  return { repository: new StackRepository(db), ownerId: user.id, add };
};

describe('automatic pair candidates (FL-2188)', () => {
  it("takes videos only under Apple's names, never with photos", async () => {
    const { repository, ownerId, add } = await setup();
    const photo = await add('IMG_1.HEIC');
    const original = await add('IMG_1.MOV', AssetType.Video);
    const edit = await add('IMG_E1.MOV', AssetType.Video);
    const render = await add('FullSizeRender.mov', AssetType.Video);
    await add('Holiday clip.MOV', AssetType.Video);

    const candidates = await repository.getAutoStackPairCandidates(ownerId);

    expect(candidates.map(({ id }) => id).toSorted()).toEqual([photo, original, edit, render].toSorted());
    const partition = (id: string) => candidates.find((candidate) => candidate.id === id)!.partitionKey;
    expect(partition(original)).toBe(partition(edit));
    expect(partition(original)).not.toBe(partition(photo));
  });

  it('reads only the counterparts of an asset just added: by name, and taken at the same instant', async () => {
    const { repository, ownerId, add } = await setup();
    const original = await add('IMG_7.HEIC');
    const edit = await add('img_e7.heic', AssetType.Image, '2026-06-01T10:00:01.000Z');
    const render = await add('FullSizeRender.heic');
    await add('IMG_8.HEIC', AssetType.Image, '2026-06-01T10:00:02.000Z');
    await add('IMG_E77.HEIC', AssetType.Image, '2026-06-01T10:00:03.000Z');

    const candidates = await repository.getAppleEditPairCandidates(ownerId, original, [String.raw`IMG\_E7.%`]);

    expect(candidates.map(({ id }) => id).toSorted()).toEqual([original, edit, render].toSorted());
  });

  it('finds the original of a FullSizeRender taken at the same instant on another local day', async () => {
    const { repository, ownerId, add } = await setup();
    const original = await add('IMG_9.HEIC', AssetType.Image, '2026-06-30T23:30:00.000Z', '2026-06-30T17:30:00.000Z');
    const render = await add(
      'FullSizeRender.heic',
      AssetType.Image,
      '2026-06-30T23:30:00.000Z',
      '2026-07-01T08:30:00.000Z',
    );
    await add('IMG_10.HEIC', AssetType.Image, '2026-06-30T23:30:01.000Z');

    const candidates = await repository.getAppleEditPairCandidates(ownerId, render, []);

    expect(candidates.map(({ id }) => id).toSorted()).toEqual([original, render].toSorted());
  });
});

describe('adjustment companions (FL-2188)', () => {
  it('are never given, plain, to a Locked asset', async () => {
    const { ownerId, add } = await setup();
    const assets = new AssetRepository(db);
    const open = await add('IMG_1.HEIC');
    const locked = await add('IMG_2.HEIC');
    await db
      .insertInto('asset_lock')
      .values({ assetId: locked, reason: AssetLockReason.Marked, lockedBy: null })
      .execute();

    await expect(assets.addAdjustmentCompanion(ownerId, open, '/a.aae', Buffer.alloc(32), 1)).resolves.toBe(true);
    await expect(assets.addAdjustmentCompanion(ownerId, locked, '/b.aae', Buffer.alloc(32), 1)).resolves.toBe(false);
  });
});
