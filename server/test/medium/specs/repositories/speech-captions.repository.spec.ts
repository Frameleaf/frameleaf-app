import { Kysely } from 'kysely';
import { randomUUID } from 'node:crypto';
import { AssetType, AssetVisibility, MediaOperationKind } from 'src/enum.js';
import { LoggingRepository } from 'src/repositories/logging.repository.js';
import { MediaImportRepository } from 'src/repositories/media-import.repository.js';
import { MediaOperationRepository } from 'src/repositories/media-operation.repository.js';
import { SpeechRepository } from 'src/repositories/speech.repository.js';
import { DB } from 'src/schema/index.js';
import { BaseService } from 'src/services/base.service.js';
import { captionWords, speechQuery } from 'src/utils/speech.js';
import { newMediumService } from 'test/medium.factory.js';
import { factory } from 'test/small.factory.js';
import { getKyselyDB } from 'test/utils.js';

// FL-1901: Library search finds words in the captions a saved Creators video came with.
let db: Kysely<DB>;
let speech: SpeechRepository;
let imports: MediaImportRepository;
let operations: MediaOperationRepository;
beforeAll(async () => {
  db = await getKyselyDB();
  speech = new SpeechRepository(db);
  imports = new MediaImportRepository(db, {} as never);
  operations = new MediaOperationRepository(db);
});
afterAll(async () => {
  await db?.destroy();
});
afterEach(async () => {
  await db.deleteFrom('media_operation').execute();
});

const vtt = 'WEBVTT\n\n00:03:42.000 --> 00:03:45.000\nWatch the tenon on the left post.';

const setup = async () => {
  const { ctx } = newMediumService(BaseService, { database: db, real: [], mock: [LoggingRepository] });
  const { user } = await ctx.newUser();
  const auth = factory.auth({ user: { id: user.id } });
  const creator = await db
    .insertInto('media_creator')
    .values({ ownerId: user.id, provider: 'youtube', creatorId: randomUUID(), name: 'Mara Ellis' })
    .returning('id')
    .executeTakeFirstOrThrow();
  const captioned = async (text = vtt, extra = {}) => {
    const { asset } = await ctx.newAsset({ ownerId: user.id, type: AssetType.Video, ...extra });
    const source = await db
      .insertInto('asset_source')
      .values({
        assetId: asset.id,
        captureId: randomUUID(),
        pageUrl: 'https://www.youtube.com/watch?v=frame',
        title: 'Raising the frame',
        capturedAt: new Date(),
        mediaCreatorId: creator.id,
      })
      .returning('id')
      .executeTakeFirstOrThrow();
    await imports.indexCaptions(source.id, captionWords(text));
    return { asset, sourceId: source.id };
  };
  const search = (query = 'tenon', extra = {}) =>
    speech.search(auth, { query, size: 25, ...extra }, speechQuery(query));
  const enable = async () => {
    const saved = await speech.configure(user.id, {
      expectedGeneration: null,
      enabled: true,
      scope: 'library',
      albumIds: [],
      destinationId: randomUUID(),
    });
    await speech.setModel(user.id, saved.generation, 'a'.repeat(64));
  };
  return { ctx, user, auth, creatorId: creator.id, captioned, search, enable };
};

const transcribe = async (ownerId: string, words: string[]) => {
  await speech.reconcile(ownerId);
  const held = (await operations.claimNext({
    kinds: [MediaOperationKind.SpeechTranscription],
    workerId: 'captions-test',
    leaseMs: 60_000,
  }))!;
  expect(held).toBeDefined();
  expect(
    await speech.saveChunk(
      held.operation,
      held.claimToken,
      0,
      words.map((text, i) => ({ text, startMs: i * 1000, endMs: i * 1000 + 900 })),
      'whisper-small',
      'en',
    ),
  ).toBe(true);
  expect(await operations.beginValidation(held.operation.id, held.claimToken, true)).toBe(true);
  expect(await speech.publish(held.operation, held.claimToken, 'whisper-small', 'en')).toBe(true);
  return held.operation.id;
};

describe('spoken-words search over captions', () => {
  it('finds a captioned video at the moment it is said, with spoken words never turned on', async () => {
    const { search, captioned, creatorId } = await setup();
    const { asset, sourceId } = await captioned();
    const result = await search('"left post"');
    expect(result.total).toBe(1);
    expect(result.items[0]).toMatchObject({
      asset: { id: asset.id },
      transcriptId: sourceId,
      captions: { creatorId, creatorName: 'Mara Ellis' },
      hitsTotal: 1,
      hits: [{ startMs: 224_143, text: 'Watch the tenon on the left post.' }],
    });
    expect((await search('mortise')).total).toBe(0);
  });

  it('still searches captions with spoken words turned off, and uses a current model transcript instead', async () => {
    const { search, captioned, enable, user } = await setup();
    const { asset, sourceId } = await captioned();
    await enable();
    // Until the model has finished, the captions answer.
    await speech.reconcile(user.id);
    expect((await search()).items[0]).toMatchObject({ transcriptId: sourceId, captions: expect.any(Object) });

    const operationId = await transcribe(user.id, ['cut', 'the', 'mortise']);
    const modelOnly = await search('mortise');
    expect(modelOnly.items[0]).toMatchObject({ asset: { id: asset.id }, transcriptId: operationId, captions: null });
    // The model transcript wins: words only in the captions no longer find the video.
    expect((await search('tenon')).total).toBe(0);

    await speech.configure(user.id, {
      expectedGeneration: (await speech.settings(user.id))!.generation,
      enabled: false,
      scope: 'library',
      albumIds: [],
      destinationId: null,
    });
    expect((await search('tenon')).items[0]).toMatchObject({ transcriptId: sourceId });
    expect((await search('mortise')).total).toBe(0);
  });

  it('keeps caption windows when the model pass replaces the video’s transcript, and pages their hits', async () => {
    const { search, captioned, enable, user } = await setup();
    const cues = Array.from(
      { length: 30 },
      (_, i) =>
        `00:00:${String(i * 2).padStart(2, '0')}.000 --> 00:00:${String(i * 2 + 1).padStart(2, '0')}.000\ntenon ${i}`,
    );
    const { asset, sourceId } = await captioned(`WEBVTT\n\n${cues.join('\n\n')}`);
    await enable();
    await speech.reconcile(user.id);
    await speech.cleanup();
    const first = await search();
    expect(first.items[0]).toMatchObject({ transcriptId: sourceId, hitsTotal: 30 });
    expect(first.items[0].hits).toHaveLength(20);
    const next = await search('tenon', { assetId: asset.id, hitCursor: first.items[0].nextHitCursor });
    expect(next.items[0].hits.map((hit) => hit.startMs)).toEqual(Array.from({ length: 10 }, (_, i) => (i + 20) * 2000));
  });

  it('searches the caption file the Creators watch view shows when one creator saved the video twice', async () => {
    const { search, captioned, creatorId } = await setup();
    const { asset, sourceId } = await captioned('WEBVTT\n\n00:00:01.000 --> 00:00:02.000\nfirst save');
    const again = await db
      .insertInto('asset_source')
      .values({
        assetId: asset.id,
        captureId: randomUUID(),
        pageUrl: 'https://www.youtube.com/watch?v=frame',
        title: 'Raising the frame',
        capturedAt: new Date(),
        mediaCreatorId: creatorId,
      })
      .returning('id')
      .executeTakeFirstOrThrow();
    await imports.indexCaptions(again.id, captionWords('WEBVTT\n\n00:00:01.000 --> 00:00:02.000\nsecond save'));
    // MediaImportRepository.creatorSources keeps the source with the greatest id for each asset and creator.
    const shown = [again.id, sourceId].sort().at(-1);
    expect((await search('save')).items).toEqual([expect.objectContaining({ transcriptId: shown })]);
  });

  it('does not search captions of videos that are trashed, locked or another owner’s', async () => {
    const { search, captioned } = await setup();
    await captioned(vtt, { deletedAt: new Date() });
    await captioned(vtt, { visibility: AssetVisibility.Locked });
    const other = await setup();
    await other.captioned();
    expect((await search()).total).toBe(0);
    expect((await other.search()).total).toBe(1);
  });
});
