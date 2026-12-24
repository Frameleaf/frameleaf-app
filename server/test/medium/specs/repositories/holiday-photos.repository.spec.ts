import { Kysely } from 'kysely';
import { AssetFileType, AssetType, AssetVisibility, PetObservationState, PetSpecies } from 'src/enum.js';
import { LoggingRepository } from 'src/repositories/logging.repository.js';
import { MemoryRepository } from 'src/repositories/memory.repository.js';
import { DB } from 'src/schema/index.js';
import { BaseService } from 'src/services/base.service.js';
import { newMediumService } from 'test/medium.factory.js';
import { newEmbedding } from 'test/small.factory.js';
import { getKyselyDB } from 'test/utils.js';

/** FL-2415: which of the owner's photos may appear in the holiday message. */
let db: Kysely<DB>;
beforeAll(async () => {
  db = await getKyselyDB();
});

const setup = async () => {
  const { ctx } = newMediumService(BaseService, { database: db, real: [MemoryRepository], mock: [LoggingRepository] });
  const { user } = await ctx.newUser();
  const add = async (taken: string, dto: Record<string, unknown> = {}, exif: Record<string, unknown> = {}) => {
    const date = new Date(`${taken}Z`);
    const { asset } = await ctx.newAsset({
      ownerId: user.id,
      isFavorite: true,
      originalFileName: 'IMG_1.jpg',
      localDateTime: date,
      fileCreatedAt: date,
      ...dto,
    });
    await ctx.newExif({ assetId: asset.id, make: 'Canon', dateTimeOriginal: date, ...exif });
    await ctx.newAssetFile({ assetId: asset.id, type: AssetFileType.Preview, path: `/preview/${asset.id}.jpg` });
    return asset.id;
  };
  const find = async (options = {}, exclude = {}, from: 'holidays' | 'past-year' = 'holidays') =>
    ctx
      .get(MemoryRepository)
      .getHolidayCandidates(user.id, options, { personIds: [], petIds: [], dates: [], ...exclude }, from);
  return { ctx, user, add, find };
};

it('sorts photos by how near Holiday Day they are and adds up what makes them good', async () => {
  const { ctx, user, add, find } = await setup();
  const { person } = await ctx.newPerson({ ownerId: user.id, birthDate: new Date('2015-06-02') });
  const child = await add('2021-12-25T09:00:00', {}, { rating: 5 });
  await ctx.newAssetFace({ assetId: child, personGroupId: person.personGroupId });
  const grown = await add('2015-01-01T09:00:00', { isFavorite: false });
  await ctx.newAssetFace({ assetId: grown, personGroupId: person.personGroupId });
  const eve = await add('2020-12-24T23:30:00');
  const week = await add('2019-12-31T12:00:00');
  await add('2020-12-25T12:00:00', { isFavorite: false }); // nothing says it is good
  await add('2020-07-01T12:00:00', {}, { rating: 5 }); // another season, long ago

  const recent = new Date(Date.now() - 60 * 24 * 3600 * 1000);
  recent.setUTCMonth(recent.getUTCMonth() === 11 ? 9 : recent.getUTCMonth());
  const lately = await add(recent.toISOString().slice(0, 19), {}, { rating: 5 });
  await expect(find({}, {}, 'past-year')).resolves.toEqual([
    { id: lately, tier: 3, merit: 6, x: null, y: null, localDateTime: expect.any(Date) },
  ]);

  const found = await find();
  expect(found.map(({ id, tier, merit }) => ({ id, tier, merit }))).toEqual([
    { id: child, tier: 0, merit: 10 },
    { id: eve, tier: 1, merit: 3 },
    { id: week, tier: 2, merit: 3 },
  ]);
  expect(found[0].localDateTime).toEqual(new Date('2021-12-25T09:00:00Z'));
});

it('never returns locked, hidden, archived, deleted, poor or shown-less photos', async () => {
  const { ctx, user, add, find } = await setup();
  const { person: hidden } = await ctx.newPerson({ ownerId: user.id, isHidden: true });
  const { person: less } = await ctx.newPerson({ ownerId: user.id });
  const day = '2021-12-25T09:00:00';
  const good = await add(day);
  await add(day, { visibility: AssetVisibility.Locked });
  await add(day, { visibility: AssetVisibility.Archive });
  await add(day, { deletedAt: new Date() });
  await add(day, { type: AssetType.Video });
  await add(day, { originalFileName: 'Screenshot 1.png' });
  await add(day, {}, { rating: 2 });
  await ctx.newAssetFace({ assetId: await add(day), personGroupId: hidden.personGroupId });
  const pet = await db
    .insertInto('pet')
    .values({ ownerId: user.id, name: 'Rex', species: PetSpecies.Dog, isHidden: true })
    .returning('id')
    .executeTakeFirstOrThrow();
  await db
    .insertInto('pet_observation')
    .values({ assetId: await add(day), petId: pet.id, state: PetObservationState.Confirmed } as never)
    .execute();
  const lessId = await add(day);
  await ctx.newAssetFace({ assetId: lessId, personGroupId: less.personGroupId });
  const { user: other } = await ctx.newUser();
  await add(day, { ownerId: other.id });

  const ids = async (...args: Parameters<typeof find>) => (await find(...args)).map(({ id }) => id).toSorted();
  await expect(ids()).resolves.toEqual([good, lessId].toSorted());
  await expect(ids({}, { personIds: [less.personGroupId] })).resolves.toEqual([good]);
  await expect(ids({}, { dates: ['12-25'] })).resolves.toEqual([]);
  // The owner's own hiding rules apply too.
  const hiddenContent = {
    userId: user.id,
    includeNsfw: false,
    tagIds: [],
    personIds: [less.personGroupId],
    petIds: [],
    scope: 'owned' as const,
  };
  await expect(ids({ hiddenContent })).resolves.toEqual([good]);
});

it('finds photos that show a phrase, under the same rules', async () => {
  const { ctx, user, add } = await setup();
  const phrase = newEmbedding(768);
  const show = async (assetId: string, embedding = phrase) => {
    await db.insertInto('smart_search').values({ assetId, embedding }).execute();
    return assetId;
  };
  const favorite = await show(await add('2019-07-01T09:00:00'));
  const plain = await show(await add('2019-07-02T09:00:00', { isFavorite: false }));
  await show(await add('2019-07-03T09:00:00', { visibility: AssetVisibility.Locked }));
  await show(await add('2019-07-04T09:00:00', {}, { rating: 1 }));
  await show(await add('2019-07-05T09:00:00'), newEmbedding(768));

  const match = async (leastMerit: number) => {
    const none = { personIds: [], petIds: [], dates: [] };
    const options = { embedding: phrase, maxDistance: 0.01, leastMerit };
    const found = await ctx.get(MemoryRepository).getHolidayMatches(user.id, {}, none, options);
    return found.map(({ id }) => id).toSorted();
  };
  await expect(match(0)).resolves.toEqual([favorite, plain].toSorted());
  await expect(match(3)).resolves.toEqual([favorite]);
});

it('knows where the faces are', async () => {
  const { ctx, add, find } = await setup();
  const id = await add('2021-12-25T09:00:00');
  await ctx.newAssetFace({
    assetId: id,
    imageWidth: 1000,
    imageHeight: 500,
    boundingBoxX1: 100,
    boundingBoxX2: 300,
    boundingBoxY1: 100,
    boundingBoxY2: 200,
  });
  await expect(find()).resolves.toEqual([expect.objectContaining({ id, x: 0.2, y: 0.3 })]);
});

it('prefers open eyes and a sharp, large picture, and knows what may still be shown', async () => {
  const { ctx, user, add, find } = await setup();
  const day = '2021-12-25T09:00:00';
  const large = { exifImageWidth: 4000, exifImageHeight: 3000 };
  const good = await add(day, {}, large);
  await ctx.newAssetFace({ assetId: good, eyesOpen: 0.9, eyeSharpness: 0.8 });
  const blinking = await add(day, {}, large);
  await ctx.newAssetFace({ assetId: blinking, eyesOpen: 0.1, eyeSharpness: 0.1 });
  const tiny = await add(day, {}, { exifImageWidth: 640, exifImageHeight: 480 });
  const locked = await add(day, { visibility: AssetVisibility.Locked });

  const merit = Object.fromEntries((await find()).map((photo) => [photo.id, photo.merit]));
  expect(merit[good]).toBeGreaterThan(3);
  expect(merit[blinking] ?? 0).toBeLessThan(merit[good] - 3);
  expect(merit[tiny] ?? 0).toBeLessThan(merit[good]);

  const none = { personIds: [], petIds: [], dates: [] };
  await expect(ctx.get(MemoryRepository).getHolidayShown(user.id, {}, none, [good, locked])).resolves.toEqual(
    new Set([good]),
  );
});

it('lets the owner choose a photo it would not choose itself, but never a locked or hidden one', async () => {
  const { ctx, user, add } = await setup();
  const { person } = await ctx.newPerson({ ownerId: user.id });
  const day = '2010-07-01T09:00:00';
  const screenshot = await add(day, { originalFileName: 'Screenshot 1.png', isFavorite: false }, { rating: 1 });
  await ctx.newAssetFace({
    assetId: screenshot,
    imageWidth: 1000,
    imageHeight: 500,
    boundingBoxX1: 100,
    boundingBoxX2: 300,
    boundingBoxY1: 100,
    boundingBoxY2: 200,
  });
  const suppressed = await add(day);
  await ctx.newAssetFace({ assetId: suppressed, personGroupId: person.personGroupId });
  const { user: other } = await ctx.newUser();
  const ids = [
    screenshot,
    suppressed,
    await add(day, { visibility: AssetVisibility.Locked }),
    await add(day, { deletedAt: new Date() }),
    await add(day, { type: AssetType.Video }),
    await add(day, { ownerId: other.id }),
  ];
  const personIds = [person.personGroupId];
  const hiddenContent = {
    userId: user.id,
    includeNsfw: false,
    tagIds: [],
    personIds,
    petIds: [],
    scope: 'owned' as const,
  };
  await expect(ctx.get(MemoryRepository).getHolidayPicks(user.id, { hiddenContent }, ids)).resolves.toEqual([
    { id: screenshot, x: 0.2, y: 0.3 },
  ]);
});
