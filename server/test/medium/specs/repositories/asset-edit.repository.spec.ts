import { Kysely } from 'kysely';
import { AssetEditAction, MirrorAxis } from 'src/dtos/editing.dto.js';
import { AssetEditRepository } from 'src/repositories/asset-edit.repository.js';
import { LoggingRepository } from 'src/repositories/logging.repository.js';
import { DB } from 'src/schema/index.js';
import { BaseService } from 'src/services/base.service.js';
import { newMediumService } from 'test/medium.factory.js';
import { getKyselyDB } from 'test/utils.js';

const CROP_EDIT = {
  action: AssetEditAction.Crop,
  parameters: { height: 1, width: 1, x: 1, y: 1 },
} as const;

const MULTI_EDITS = [
  CROP_EDIT,
  { action: AssetEditAction.Mirror, parameters: { axis: MirrorAxis.Horizontal } },
  { action: AssetEditAction.Rotate, parameters: { angle: 90 } },
] as const;

let sharedDb: Kysely<DB>;

function createHarness(db: Kysely<DB> = sharedDb) {
  const { ctx } = newMediumService(BaseService, {
    database: db,
    real: [],
    mock: [LoggingRepository],
  });
  const repo = ctx.get(AssetEditRepository);

  const seedAsset = async () => {
    const { user } = await ctx.newUser();
    const { asset } = await ctx.newAsset({ ownerId: user.id });
    return asset;
  };

  const readEditedFlag = async (assetId: string) => {
    const row = await ctx.database
      .selectFrom('asset')
      .select('isEdited')
      .where('id', '=', assetId)
      .executeTakeFirstOrThrow();
    return row.isEdited;
  };

  return { ctx, repo, seedAsset, readEditedFlag };
}

beforeAll(async () => {
  sharedDb = await getKyselyDB();
});

describe(AssetEditRepository.name, () => {
  describe('replaceAll', () => {
    it('marks the asset as edited when saving a single edit', async () => {
      const { repo, seedAsset, readEditedFlag } = createHarness();
      const asset = await seedAsset();

      await expect(readEditedFlag(asset.id)).resolves.toBe(false);
      await repo.replaceAll(asset.id, [CROP_EDIT]);
      await expect(readEditedFlag(asset.id)).resolves.toBe(true);
    });

    it('marks the asset as edited when saving several edits at once', async () => {
      const { repo, seedAsset, readEditedFlag } = createHarness();
      const asset = await seedAsset();

      await expect(readEditedFlag(asset.id)).resolves.toBe(false);
      await repo.replaceAll(asset.id, [...MULTI_EDITS]);
      await expect(readEditedFlag(asset.id)).resolves.toBe(true);
    });

    it('preserves isEdited when replacing a multi-step list with a smaller non-empty list', async () => {
      const { repo, seedAsset, readEditedFlag } = createHarness();
      const asset = await seedAsset();

      await expect(readEditedFlag(asset.id)).resolves.toBe(false);
      await repo.replaceAll(asset.id, [...MULTI_EDITS]);
      await expect(readEditedFlag(asset.id)).resolves.toBe(true);

      await repo.replaceAll(asset.id, [CROP_EDIT]);
      await expect(readEditedFlag(asset.id)).resolves.toBe(true);
    });

    it('clears isEdited when replacing edits with an empty list', async () => {
      const { repo, seedAsset, readEditedFlag } = createHarness();
      const asset = await seedAsset();

      await expect(readEditedFlag(asset.id)).resolves.toBe(false);
      await repo.replaceAll(asset.id, [...MULTI_EDITS]);
      await repo.replaceAll(asset.id, []);
      await expect(readEditedFlag(asset.id)).resolves.toBe(false);
    });
  });
});
