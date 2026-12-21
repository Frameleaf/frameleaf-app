import { AssetEditAction } from 'src/dtos/editing.dto.js';
import { AssetEditRepository } from 'src/repositories/asset-edit.repository.js';
import { LoggingRepository } from 'src/repositories/logging.repository.js';
import { PartnerRepository } from 'src/repositories/partner.repository.js';
import { UserRepository } from 'src/repositories/user.repository.js';
import { partner_delete_audit, stack_delete_audit } from 'src/schema/functions.js';
import { BaseService } from 'src/services/base.service.js';
import { MediumTestContext } from 'test/medium.factory.js';
import { getKyselyDB } from 'test/utils.js';

describe('database audit triggers', () => {
  let testCtx: MediumTestContext;

  beforeAll(async () => {
    testCtx = new MediumTestContext(BaseService, {
      database: await getKyselyDB(),
      real: [],
      mock: [LoggingRepository],
    });
  });

  describe(partner_delete_audit.name, () => {
    it('omits partner_audit rows when a user is hard-deleted', async () => {
      const partners = testCtx.get(PartnerRepository);
      const users = testCtx.get(UserRepository);
      const { user: sharer } = await testCtx.newUser();
      const { user: recipient } = await testCtx.newUser();

      await partners.create({ sharedById: sharer.id, sharedWithId: recipient.id });
      await users.delete(sharer, true);

      const auditRows = await testCtx.database
        .selectFrom('partner_audit')
        .select(['id'])
        .where('sharedById', '=', sharer.id)
        .execute();

      expect(auditRows).toHaveLength(0);
    });
  });

  describe(stack_delete_audit.name, () => {
    it('omits stack_audit rows when the stack owner is hard-deleted', async () => {
      const users = testCtx.get(UserRepository);
      const { user: owner } = await testCtx.newUser();
      const { asset: primary } = await testCtx.newAsset({ ownerId: owner.id });
      const { asset: secondary } = await testCtx.newAsset({ ownerId: owner.id });

      await testCtx.newStack({ ownerId: owner.id }, [primary.id, secondary.id]);
      await users.delete(owner, true);

      const auditRows = await testCtx.database
        .selectFrom('stack_audit')
        .select(['id'])
        .where('userId', '=', owner.id)
        .execute();

      expect(auditRows).toHaveLength(0);
    });
  });

  describe('asset_edit_audit', () => {
    it('omits asset_edit_audit rows when the parent asset is deleted', async () => {
      const edits = testCtx.get(AssetEditRepository);
      const { user: owner } = await testCtx.newUser();
      const { asset } = await testCtx.newAsset({ ownerId: owner.id });

      await edits.replaceAll(asset.id, [
        {
          action: AssetEditAction.Crop,
          parameters: { x: 10, y: 20, width: 100, height: 200 },
        },
      ]);

      await testCtx.database.deleteFrom('asset').where('id', '=', asset.id).execute();

      const auditRows = await testCtx.database
        .selectFrom('asset_edit_audit')
        .select(['id'])
        .where('assetId', '=', asset.id)
        .execute();

      expect(auditRows).toHaveLength(0);
    });
  });

  describe('assets_audit', () => {
    it('omits asset_audit rows when the asset owner is hard-deleted', async () => {
      const users = testCtx.get(UserRepository);
      const { user: owner } = await testCtx.newUser();
      const { asset } = await testCtx.newAsset({ ownerId: owner.id });

      await users.delete(owner, true);

      const auditRows = await testCtx.database
        .selectFrom('asset_audit')
        .select(['id'])
        .where('assetId', '=', asset.id)
        .execute();

      expect(auditRows).toHaveLength(0);
    });
  });

  describe('asset_exif metadata timestamps', () => {
    it('refreshes updatedAt and updateId automatically on exif updates', async () => {
      const { user: owner } = await testCtx.newUser();
      const { asset } = await testCtx.newAsset({ ownerId: owner.id });
      const readExifStamp = () =>
        testCtx.database
          .selectFrom('asset_exif')
          .select(['updatedAt', 'updateId'])
          .where('assetId', '=', asset.id)
          .executeTakeFirstOrThrow();

      await testCtx.newExif({ assetId: asset.id, make: 'Canon' });
      const initialStamp = await readExifStamp();

      await testCtx.newExif({ assetId: asset.id, make: 'Canon 2' });
      const refreshedStamp = await readExifStamp();

      expect(initialStamp.updateId).not.toEqual(refreshedStamp.updateId);
      expect(initialStamp.updatedAt).not.toEqual(refreshedStamp.updatedAt);
    });
  });
});
