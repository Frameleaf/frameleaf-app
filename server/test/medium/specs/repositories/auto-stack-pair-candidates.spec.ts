import { Kysely } from 'kysely';
import { AssetType } from 'src/enum.js';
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
  const add = async (originalFileName: string, type = AssetType.Image, takenAt = '2026-06-01T10:00:00.000Z') => {
    const { asset } = await ctx.newAsset({
      ownerId: user.id,
      type,
      originalFileName,
      fileCreatedAt: new Date(takenAt),
      localDateTime: new Date(takenAt),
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
});
