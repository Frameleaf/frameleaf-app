import { Kysely } from 'kysely';
import type { AuthDto } from 'src/dtos/auth.dto.js';
import { SyncEntityType, SyncRequestType } from 'src/enum.js';
import { OcrRepository } from 'src/repositories/ocr.repository.js';
import { DB } from 'src/schema/index.js';
import { SyncTestContext } from 'test/medium.factory.js';
import { factory } from 'test/small.factory.js';
import { getKyselyDB } from 'test/utils.js';

const OCR_STREAM = [SyncRequestType.AssetOcrV1];

type OcrRegionInput = {
  assetId: string;
  x1: number;
  y1: number;
  x2: number;
  y2: number;
  x3: number;
  y3: number;
  x4: number;
  y4: number;
  boxScore: number;
  textScore: number;
  text: string;
  isVisible: boolean;
};

let sharedDb: Kysely<DB>;

const completeEvent = () => expect.objectContaining({ type: SyncEntityType.SyncCompleteV1 });

const buildOcrRegion = (assetId: string, overrides: Partial<OcrRegionInput> = {}): OcrRegionInput => ({
  assetId,
  x1: 0.1,
  y1: 0.2,
  x2: 0.9,
  y2: 0.2,
  x3: 0.9,
  y3: 0.8,
  x4: 0.1,
  y4: 0.8,
  boxScore: 0.95,
  textScore: 0.92,
  text: 'Hello World',
  isVisible: true,
  ...overrides,
});

const ocrUpsertEvent = (region: OcrRegionInput) => ({
  ack: expect.any(String),
  type: SyncEntityType.AssetOcrV1,
  data: {
    id: expect.any(String),
    ...region,
  },
});

const ocrDeleteEvent = (assetId: string) => ({
  ack: expect.any(String),
  type: SyncEntityType.AssetOcrDeleteV1,
  data: {
    id: expect.any(String),
    assetId,
    deletedAt: expect.any(String),
  },
});

const createOcrSyncHarness = async (database: Kysely<DB> = sharedDb) => {
  const syncCtx = new SyncTestContext(database);
  const { auth, user, session } = await syncCtx.newSyncAuthUser();
  const ocrRepo = syncCtx.get(OcrRepository);

  const streamOcr = (viewer: AuthDto = auth) => syncCtx.syncStream(viewer, OCR_STREAM);

  const ackAndVerifyDrained = async (events: Array<{ type: string; ack: string }>, viewer: AuthDto = auth) => {
    await syncCtx.syncAckAll(viewer, events);
    await syncCtx.assertSyncIsComplete(viewer, OCR_STREAM);
  };

  const seedInitialRegion = async (overrides: Partial<OcrRegionInput> = {}) => {
    const { asset } = await syncCtx.newAsset({ ownerId: user.id });
    const region = buildOcrRegion(asset.id, overrides);
    await ocrRepo.upsert(asset.id, [region], region.text);
    return { asset, region };
  };

  return { syncCtx, auth, user, session, ocrRepo, streamOcr, ackAndVerifyDrained, seedInitialRegion };
};

beforeAll(async () => {
  sharedDb = await getKyselyDB();
});

describe('Asset OCR sync stream (AssetOcrV1)', () => {
  it('emits newly persisted OCR boxes and drains after acknowledgement', async () => {
    const { streamOcr, ackAndVerifyDrained, seedInitialRegion } = await createOcrSyncHarness();
    const { region } = await seedInitialRegion();

    const events = await streamOcr();
    expect(events).toEqual([ocrUpsertEvent(region), completeEvent()]);

    await ackAndVerifyDrained(events);
  });

  it('emits delete followed by upsert when OCR data is replaced via upsert', async () => {
    const { auth, syncCtx, ocrRepo, streamOcr, ackAndVerifyDrained, seedInitialRegion } = await createOcrSyncHarness();
    const { asset, region: initialRegion } = await seedInitialRegion();

    const initialEvents = await streamOcr();
    expect(initialEvents).toEqual([ocrUpsertEvent(initialRegion), completeEvent()]);
    await syncCtx.syncAckAll(auth, initialEvents);

    const replacedRegion = buildOcrRegion(asset.id, {
      x1: 0.15,
      y1: 0.25,
      x2: 0.85,
      y2: 0.25,
      x3: 0.85,
      y3: 0.75,
      x4: 0.15,
      y4: 0.75,
      boxScore: 0.98,
      textScore: 0.96,
      text: 'Updated Text',
      isVisible: true,
    });
    await ocrRepo.upsert(asset.id, [replacedRegion], replacedRegion.text);

    const replacementEvents = await streamOcr();
    expect(replacementEvents).toEqual([ocrDeleteEvent(asset.id), ocrUpsertEvent(replacedRegion), completeEvent()]);

    await ackAndVerifyDrained(replacementEvents);
  });

  it('emits delete followed by upsert when OCR visibility changes through replacement', async () => {
    const { auth, syncCtx, ocrRepo, streamOcr, ackAndVerifyDrained, seedInitialRegion } = await createOcrSyncHarness();
    const { asset, region: initialRegion } = await seedInitialRegion();

    const initialEvents = await streamOcr();
    expect(initialEvents).toEqual([ocrUpsertEvent(initialRegion), completeEvent()]);
    await syncCtx.syncAckAll(auth, initialEvents);

    const hiddenRegion = buildOcrRegion(asset.id, { isVisible: false });
    await ocrRepo.upsert(asset.id, [hiddenRegion], hiddenRegion.text);

    const visibilityEvents = await streamOcr();
    expect(visibilityEvents).toEqual([ocrDeleteEvent(asset.id), ocrUpsertEvent(hiddenRegion), completeEvent()]);

    await ackAndVerifyDrained(visibilityEvents);
  });

  it('emits an in-place OCR update when visibility is toggled after an edit', async () => {
    const { auth, syncCtx, ocrRepo, streamOcr, ackAndVerifyDrained, seedInitialRegion } = await createOcrSyncHarness();
    const { asset } = await seedInitialRegion();

    const initialEvents = await streamOcr();
    const recordId = (initialEvents[0] as { data: { id: string } }).data.id;
    await syncCtx.syncAckAll(auth, initialEvents);

    await ocrRepo.updateOcrVisibilities(
      asset.id,
      [],
      [factory.assetOcr({ id: recordId, assetId: asset.id, text: 'Hello World' })],
    );

    const updatedEvents = await streamOcr();
    expect(updatedEvents).toEqual([
      {
        ack: expect.any(String),
        type: SyncEntityType.AssetOcrV1,
        data: expect.objectContaining({
          id: recordId,
          assetId: asset.id,
          isVisible: false,
        }),
      },
      completeEvent(),
    ]);

    await ackAndVerifyDrained(updatedEvents);
  });
});

describe('Asset OCR deletion stream (AssetOcrDeleteV1)', () => {
  it('emits an AssetOcrDeleteV1 event when all OCR rows for an asset are cleared', async () => {
    const { auth, syncCtx, ocrRepo, streamOcr, seedInitialRegion } = await createOcrSyncHarness();
    const { asset, region } = await seedInitialRegion();

    const initialEvents = await streamOcr();
    expect(initialEvents).toEqual([ocrUpsertEvent(region), completeEvent()]);
    await syncCtx.syncAckAll(auth, initialEvents);

    await ocrRepo.upsert(asset.id, [], '');

    await expect(streamOcr()).resolves.toEqual([ocrDeleteEvent(asset.id), completeEvent()]);
  });
});

describe('Hidden-content filtering on OCR sync', () => {
  it.each(['nsfw', 'suppression'] as const)(
    'withholds %s-restricted OCR upserts and deletions while delivering visible rows',
    async (restrictionMode) => {
      const { syncCtx, auth, user, streamOcr } = await createOcrSyncHarness();
      const { user: peerUser } = await syncCtx.newUser();
      const { asset: visibleAsset } = await syncCtx.newAsset({ ownerId: user.id });
      const { asset: nsfwAsset } = await syncCtx.newAsset({ ownerId: user.id, is_nsfw: true });
      const { asset: peerAsset } = await syncCtx.newAsset({ ownerId: peerUser.id });

      for (const candidate of [visibleAsset, nsfwAsset, peerAsset]) {
        // The database makes the change id. One from this computer's clock can lie after the cut-off of the sync.
        const { updateId: _, ...row } = factory.assetOcr({ assetId: candidate.id });
        await sharedDb.insertInto('asset_ocr').values(row).execute();
      }

      const restrictedAuth: AuthDto =
        restrictionMode === 'nsfw'
          ? { ...auth, hideNsfwAssets: true }
          : {
              ...auth,
              hiddenContent: {
                userId: user.id,
                includeNsfw: true,
                tagIds: [],
                personIds: [],
                petIds: [],
                scope: 'owned' as const,
              },
            };

      const nonCompleteEvents = async (viewer: AuthDto = restrictedAuth) =>
        (await streamOcr(viewer)).filter(({ type }) => type !== SyncEntityType.SyncCompleteV1);

      expect(await nonCompleteEvents(auth)).toHaveLength(2);
      expect(await nonCompleteEvents()).toEqual([
        expect.objectContaining({
          type: SyncEntityType.AssetOcrV1,
          data: expect.objectContaining({ assetId: visibleAsset.id }),
        }),
      ]);

      await sharedDb
        .deleteFrom('asset_ocr')
        .where('assetId', 'in', [visibleAsset.id, nsfwAsset.id, peerAsset.id])
        .execute();

      expect(await nonCompleteEvents(auth)).toHaveLength(2);
      expect(await nonCompleteEvents()).toEqual([
        expect.objectContaining({
          type: SyncEntityType.AssetOcrDeleteV1,
          data: expect.objectContaining({ assetId: visibleAsset.id }),
        }),
      ]);
    },
  );
});
