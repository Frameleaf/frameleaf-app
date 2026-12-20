import { Kysely } from 'kysely';
import { AssetEditAction, MirrorAxis } from 'src/dtos/editing.dto.js';
import { SyncEntityType, SyncRequestType } from 'src/enum.js';
import { AssetEditRepository } from 'src/repositories/asset-edit.repository.js';
import { DB } from 'src/schema/index.js';
import { SyncTestContext } from 'test/medium.factory.js';
import { factory } from 'test/small.factory.js';
import { getKyselyDB } from 'test/utils.js';

const REQUEST_TYPES = [SyncRequestType.AssetEditsV1];

const INITIAL_CROP = {
  action: AssetEditAction.Crop,
  parameters: { x: 10, y: 20, width: 100, height: 200 },
} as const;

const REVISED_CROP_PARAMS = { x: 50, y: 60, width: 150, height: 250 };

const QUARTER_TURN = {
  action: AssetEditAction.Rotate,
  parameters: { angle: 90 },
} as const;

const THREE_QUARTER_TURN = {
  action: AssetEditAction.Rotate,
  parameters: { angle: 270 },
} as const;

const HORIZONTAL_FLIP = {
  action: AssetEditAction.Mirror,
  parameters: { axis: MirrorAxis.Horizontal },
} as const;

let sharedDb: Kysely<DB>;

const completeEvent = () => expect.objectContaining({ type: SyncEntityType.SyncCompleteV1 });

const editUpsertEvent = (
  assetId: string,
  action: AssetEditAction,
  parameters: Record<string, unknown>,
  sequence: number,
) => ({
  ack: expect.any(String),
  type: SyncEntityType.AssetEditV1,
  data: {
    id: expect.any(String),
    assetId,
    action,
    parameters,
    sequence,
  },
});

const editDeleteEvent = (editId: string) => ({
  ack: expect.any(String),
  type: SyncEntityType.AssetEditDeleteV1,
  data: { editId },
});

const createEditSyncHarness = async (database: Kysely<DB> = sharedDb) => {
  const syncCtx = new SyncTestContext(database);
  const { auth, user, session } = await syncCtx.newSyncAuthUser();
  const editRepo = syncCtx.get(AssetEditRepository);

  const streamEdits = (viewer = auth) => syncCtx.syncStream(viewer, REQUEST_TYPES);

  const ackAndVerifyDrained = async (events: Array<{ type: string; ack: string }>, viewer = auth) => {
    await syncCtx.syncAckAll(viewer, events);
    await syncCtx.assertSyncIsComplete(viewer, REQUEST_TYPES);
  };

  return { syncCtx, auth, user, session, editRepo, streamEdits, ackAndVerifyDrained };
};

beforeAll(async () => {
  sharedDb = await getKyselyDB();
});

describe('Asset edits sync stream (AssetEditsV1)', () => {
  describe('lifecycle events', () => {
    it('emits an initial edit record and drains once acknowledged', async () => {
      const { syncCtx, auth, editRepo, streamEdits, ackAndVerifyDrained } = await createEditSyncHarness();
      const { asset } = await syncCtx.newAsset({ ownerId: auth.user.id });

      await editRepo.replaceAll(asset.id, [{ ...INITIAL_CROP, parameters: { ...INITIAL_CROP.parameters } }]);

      const events = await streamEdits();
      expect(events).toEqual([
        editUpsertEvent(asset.id, AssetEditAction.Crop, { ...INITIAL_CROP.parameters }, 0),
        completeEvent(),
      ]);

      await ackAndVerifyDrained(events);
    });

    it('emits sequenced edits when an asset has a multi-step edit stack', async () => {
      const { syncCtx, auth, editRepo, streamEdits, ackAndVerifyDrained } = await createEditSyncHarness();
      const { asset } = await syncCtx.newAsset({ ownerId: auth.user.id });

      await editRepo.replaceAll(asset.id, [
        { ...INITIAL_CROP, parameters: { ...INITIAL_CROP.parameters } },
        { ...QUARTER_TURN, parameters: { ...QUARTER_TURN.parameters } },
        { ...HORIZONTAL_FLIP, parameters: { ...HORIZONTAL_FLIP.parameters } },
      ]);

      const events = await streamEdits();
      expect(events).toEqual(
        expect.arrayContaining([
          editUpsertEvent(asset.id, AssetEditAction.Crop, { ...INITIAL_CROP.parameters }, 0),
          editUpsertEvent(asset.id, AssetEditAction.Rotate, { ...QUARTER_TURN.parameters }, 1),
          editUpsertEvent(asset.id, AssetEditAction.Mirror, { ...HORIZONTAL_FLIP.parameters }, 2),
          completeEvent(),
        ]),
      );

      await ackAndVerifyDrained(events);
    });

    it('re-emits an edit when its stored parameters are modified', async () => {
      const { syncCtx, auth, editRepo, streamEdits, ackAndVerifyDrained } = await createEditSyncHarness();
      const { asset } = await syncCtx.newAsset({ ownerId: auth.user.id });

      const inserted = await editRepo.replaceAll(asset.id, [
        { ...INITIAL_CROP, parameters: { ...INITIAL_CROP.parameters } },
      ]);

      const initialEvents = await streamEdits();
      await ackAndVerifyDrained(initialEvents);

      await syncCtx.database
        .updateTable('asset_edit')
        .set({ parameters: REVISED_CROP_PARAMS })
        .where('id', '=', inserted[0].id)
        .execute();

      const updatedEvents = await streamEdits();
      expect(updatedEvents).toEqual(
        expect.arrayContaining([
          editUpsertEvent(asset.id, AssetEditAction.Crop, REVISED_CROP_PARAMS, 0),
          completeEvent(),
        ]),
      );

      await ackAndVerifyDrained(updatedEvents);
    });

    it('emits an AssetEditDeleteV1 event after edits are cleared', async () => {
      const { syncCtx, auth, editRepo, streamEdits, ackAndVerifyDrained } = await createEditSyncHarness();
      const { asset } = await syncCtx.newAsset({ ownerId: auth.user.id });

      const inserted = await editRepo.replaceAll(asset.id, [
        { ...INITIAL_CROP, parameters: { ...INITIAL_CROP.parameters } },
      ]);

      const initialEvents = await streamEdits();
      await ackAndVerifyDrained(initialEvents);

      await editRepo.replaceAll(asset.id, []);

      const deletionEvents = await streamEdits();
      expect(deletionEvents).toEqual(expect.arrayContaining([editDeleteEvent(inserted[0].id), completeEvent()]));

      await ackAndVerifyDrained(deletionEvents);
    });

    it('delivers edits belonging to multiple assets owned by the same user', async () => {
      const { syncCtx, auth, editRepo, streamEdits, ackAndVerifyDrained } = await createEditSyncHarness();
      const { asset: firstAsset } = await syncCtx.newAsset({ ownerId: auth.user.id });
      const { asset: secondAsset } = await syncCtx.newAsset({ ownerId: auth.user.id });

      await editRepo.replaceAll(firstAsset.id, [{ ...INITIAL_CROP, parameters: { ...INITIAL_CROP.parameters } }]);
      await editRepo.replaceAll(secondAsset.id, [
        { ...THREE_QUARTER_TURN, parameters: { ...THREE_QUARTER_TURN.parameters } },
      ]);

      const events = await streamEdits();
      expect(events).toEqual(
        expect.arrayContaining([
          editUpsertEvent(firstAsset.id, AssetEditAction.Crop, { ...INITIAL_CROP.parameters }, 0),
          editUpsertEvent(secondAsset.id, AssetEditAction.Rotate, { ...THREE_QUARTER_TURN.parameters }, 0),
          completeEvent(),
        ]),
      );

      await ackAndVerifyDrained(events);
    });
  });

  describe('user and partner boundaries', () => {
    it('restricts edit delivery to the asset owner', async () => {
      const { syncCtx, auth, editRepo, streamEdits } = await createEditSyncHarness();
      const { user: peerUser } = await syncCtx.newUser();
      const { session: peerSession } = await syncCtx.newSession({ userId: peerUser.id });
      const peerAuth = factory.auth({ session: peerSession, user: peerUser });
      const { asset: peerAsset } = await syncCtx.newAsset({ ownerId: peerUser.id });

      await editRepo.replaceAll(peerAsset.id, [{ ...INITIAL_CROP, parameters: { ...INITIAL_CROP.parameters } }]);

      await expect(streamEdits(peerAuth)).resolves.toEqual([
        expect.objectContaining({ type: SyncEntityType.AssetEditV1 }),
        completeEvent(),
      ]);
      await syncCtx.assertSyncIsComplete(auth, REQUEST_TYPES);
    });

    it('excludes edits made on partner-shared assets from own sync stream', async () => {
      const { syncCtx, auth, editRepo } = await createEditSyncHarness();
      const { user: partnerUser } = await syncCtx.newUser();
      await syncCtx.newPartner({ sharedById: partnerUser.id, sharedWithId: auth.user.id });
      const { asset: partnerAsset } = await syncCtx.newAsset({ ownerId: partnerUser.id });

      await editRepo.replaceAll(partnerAsset.id, [{ ...INITIAL_CROP, parameters: { ...INITIAL_CROP.parameters } }]);

      await syncCtx.assertSyncIsComplete(auth, REQUEST_TYPES);
    });
  });
});
