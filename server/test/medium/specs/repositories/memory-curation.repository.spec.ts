import { Kysely, sql } from 'kysely';
import { randomUUID } from 'node:crypto';
import { AssetLockReason, AssetStatus, AssetVisibility, MemoryShowLessKind, MemoryType } from 'src/enum.js';
import { BestPhotosRepository } from 'src/repositories/best-photos.repository.js';
import { LoggingRepository } from 'src/repositories/logging.repository.js';
import { MemoryRepository } from 'src/repositories/memory.repository.js';
import { DB } from 'src/schema/index.js';
import { BaseService } from 'src/services/base.service.js';
import { expectCanonicalTables } from 'test/fixtures/canonical-database.js';
import { newMediumService } from 'test/medium.factory.js';
import { getKyselyDB } from 'test/utils.js';

/** FL-62: the owner's memory curation and "show less" rules, fork-owned tables. */
let db: Kysely<DB>;
beforeAll(async () => {
  db = await getKyselyDB();
});

const setup = () =>
  newMediumService(BaseService, { database: db, real: [MemoryRepository], mock: [LoggingRepository] });

it('installs feature tables in the real canonical baseline', async () => {
  await expectCanonicalTables(db, ['memory_curation', 'memory_show_less']);
});

it('hides, titles and orders a memory for its owner only, and restores it', async () => {
  const { ctx } = setup();
  const sut = ctx.get(MemoryRepository);
  const { user } = await ctx.newUser();
  const { memory } = await ctx.newMemory({ ownerId: user.id, type: MemoryType.OnThisDay, data: { year: 2020 } });
  const [first, second] = [randomUUID(), randomUUID()];

  await sut.setCuration(user.id, memory.id, { hidden: true, title: 'Beach day', assetOrder: [second, first] });
  await expect(sut.getHiddenMemoryIds(user.id)).resolves.toEqual([memory.id]);
  await expect(sut.getHiddenMemoryIds(randomUUID())).resolves.toEqual([]);

  // only the given field changes
  await sut.setCuration(user.id, memory.id, { hidden: false });
  const curations = await sut.getCurations(user.id, [memory.id]);
  expect(curations.get(memory.id)).toEqual(
    expect.objectContaining({ hiddenAt: null, title: 'Beach day', assetOrder: [second, first] }),
  );
  await expect(sut.getCurations(randomUUID(), [memory.id])).resolves.toEqual(new Map());

  // another owner's write never lands on this row
  await sut.setCuration(randomUUID(), memory.id, { title: 'Not yours' });
  expect((await sut.getCurations(user.id, [memory.id])).get(memory.id)?.title).toBe('Beach day');
});

it('leaves hidden memories and shown-less kinds and dates out of a search', async () => {
  const { ctx } = setup();
  const sut = ctx.get(MemoryRepository);
  const { user } = await ctx.newUser();
  const { memory: hidden } = await ctx.newMemory({ ownerId: user.id, memoryAt: new Date('2020-09-25T00:00:00Z') });
  const { person } = await ctx.newPerson({ ownerId: user.id, name: 'Ann' });
  const { memory: birthday } = await ctx.newMemory({
    ownerId: user.id,
    type: MemoryType.Birthday,
    memoryAt: new Date('2026-03-01T00:00:00Z'),
    data: { kind: 'birthday', year: 2026, subject: 'person', subjectId: person.personGroupId, name: 'Ann' } as never,
  });
  const { memory: kept } = await ctx.newMemory({ ownerId: user.id, memoryAt: new Date('2020-01-01T00:00:00Z') });
  // a search returns only memories holding an item it can return, so each one gets a photo; a
  // birthday's photo must show its person
  for (const memory of [hidden, birthday, kept]) {
    const { asset } = await ctx.newAsset({ ownerId: user.id });
    await ctx.newMemoryAsset({ memoryId: memory.id, assetId: asset.id });
    if (memory === birthday) {
      await ctx.newAssetFace({ assetId: asset.id, personGroupId: person.personGroupId });
    }
  }

  const ids = async (options: Parameters<MemoryRepository['search']>[2]) =>
    (await sut.search(user.id, {}, options)).map(({ id }) => id).toSorted();

  await expect(ids({ excludeIds: [hidden.id], excludeTypes: [MemoryType.Birthday] })).resolves.toEqual([kept.id]);
  await expect(ids({ excludeDates: ['09-25'] })).resolves.toEqual([birthday.id, kept.id].toSorted());
  await expect(ids({ onlyIds: [hidden.id] })).resolves.toEqual([hidden.id]);
  await expect(ids({ onlyIds: [] })).resolves.toEqual([]);
});

it('keeps each owner’s show-less rules, refuses unknown kinds', async () => {
  const { ctx } = setup();
  const sut = ctx.get(MemoryRepository);
  const ada = randomUUID();

  await sut.addShowLess(ada, MemoryShowLessKind.Date, '09-25');
  await sut.addShowLess(ada, MemoryShowLessKind.Date, '09-25');
  await sut.addShowLess(ada, MemoryShowLessKind.Type, MemoryType.EventStory);
  await expect(sut.getShowLess(ada)).resolves.toEqual([
    expect.objectContaining({ kind: 'date', value: '09-25' }),
    expect.objectContaining({ kind: 'type', value: 'event_story' }),
  ]);
  await expect(sut.getShowLess(randomUUID())).resolves.toEqual([]);

  await sut.removeShowLess(ada, MemoryShowLessKind.Date, '09-25');
  await expect(sut.getShowLess(ada)).resolves.toEqual([expect.objectContaining({ kind: 'type' })]);

  await expect(
    sql`INSERT INTO public.memory_show_less ("userId", kind, value) VALUES (${ada}::uuid, 'album', 'x')`.execute(db),
  ).rejects.toThrow();
});

// FL-970
it('offers a weekly recap only what the open timeline shows, best first, and keeps recaps out of the nightly count', async () => {
  const { ctx } = setup();
  const sut = ctx.get(MemoryRepository);
  const { user } = await ctx.newUser();
  const { user: other } = await ctx.newUser();
  const taken = new Date('2026-11-04T10:00:00.000Z');
  const on = async (ownerId: string, dto: Parameters<typeof ctx.newAsset>[0] = {}) =>
    (await ctx.newAsset({ ownerId, localDateTime: taken, fileCreatedAt: taken, ...dto })).asset;

  const good = await on(user.id);
  const best = await on(user.id);
  const unscored = await on(user.id);
  const locked = await on(user.id, { visibility: AssetVisibility.Locked });
  const marked = await on(user.id);
  const archived = await on(user.id, { visibility: AssetVisibility.Archive });
  const hidden = await on(user.id, { visibility: AssetVisibility.Hidden });
  const trashed = await on(user.id);
  const deleted = await on(user.id);
  const ruled = await on(user.id);
  const lastWeek = await on(user.id, { localDateTime: new Date('2026-11-01T23:59:59.000Z') });
  const theirs = await on(other.id);
  await db.updateTable('asset').set({ status: AssetStatus.Active }).execute();
  await db
    .updateTable('asset')
    .set({ status: AssetStatus.Trashed, deletedAt: new Date() })
    .where('id', '=', trashed.id)
    .execute();
  await db.updateTable('asset').set({ status: AssetStatus.Deleted }).where('id', '=', deleted.id).execute();
  // Locked by a mark: still on the timeline, but held by an asset_lock record
  await db.insertInto('asset_lock').values({ assetId: marked.id, reason: AssetLockReason.Marked }).execute();
  // a Locked rule: everything with this tag is hidden while the session is locked
  const { tag } = await ctx.newTag({ userId: user.id, value: 'Private' });
  await ctx.newTagAsset({ tagIds: [tag.id], assetIds: [ruled.id] });

  const scores = new BestPhotosRepository(db);
  const scored = [good, best, locked, marked, archived, hidden, trashed, deleted, ruled, lastWeek, theirs];
  for (const [index, asset] of scored.entries()) {
    const score = asset.id === best.id ? 0.9 : asset.id === good.id ? 0.5 : 0.95 + index / 1000;
    await scores.upsertScore({
      assetId: asset.id,
      ownerId: asset.ownerId,
      score,
      aestheticScore: score,
      technicalScore: score,
      subjectScore: score,
      diversityScore: score,
      scoreVersion: 1,
      computedAt: new Date(),
      metadata: {},
      bestFrameTimestampMs: null,
      frameScore: null,
      frameMetadata: null,
    });
  }

  const candidates = await sut.getWeeklyRecapCandidates(
    user.id,
    new Date('2026-11-02T00:00:00.000Z'),
    new Date('2026-11-08T23:59:59.999Z'),
    {
      hiddenContent: {
        userId: user.id,
        includeNsfw: true,
        tagIds: [tag.id],
        personIds: [],
        petIds: [],
        scope: 'owned',
      },
    },
  );

  // never Locked, rule-hidden, archived, hidden, trashed, not Active, another week's or another owner's
  expect(candidates.map(({ id }) => id)).toEqual([best.id, good.id, unscored.id]);

  const { memory } = await ctx.newMemory({ ownerId: user.id, type: MemoryType.OnThisDay, data: { year: 2020 } });
  await ctx.newMemory({
    ownerId: user.id,
    type: MemoryType.EventStory,
    data: { kind: 'event_story', recap: { week: '2026-11-02', generatedBy: 'template' } },
  });
  await expect(sut.hasWeeklyRecap(user.id, '2026-11-02')).resolves.toBe(true);
  await expect(sut.hasWeeklyRecap(user.id, '2026-10-26')).resolves.toBe(false);
  await expect(sut.hasWeeklyRecap(other.id, '2026-11-02')).resolves.toBe(false);

  // the recap has its own opt-in push; the nightly "new memories" count leaves it out
  const since = new Date(memory.createdAt as Date);
  since.setDate(since.getDate() - 1);
  const summaries = await sut.getNewlyVisibleSummaries(since, new Date(Date.now() + 60_000));
  expect(summaries.find(({ ownerId }) => ownerId === user.id)?.count).toBe(1);
});
