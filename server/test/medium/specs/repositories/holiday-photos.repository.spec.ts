import { Kysely } from 'kysely';
import { AssetFileType, AssetType, AssetVisibility, PetObservationState, PetSpecies } from 'src/enum.js';
import { LoggingRepository } from 'src/repositories/logging.repository.js';
import { MemoryRepository } from 'src/repositories/memory.repository.js';
import { DB } from 'src/schema/index.js';
import { BaseService } from 'src/services/base.service.js';
import { newMediumService } from 'test/medium.factory.js';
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
    { id: lately, tier: 3, merit: 6, localDateTime: expect.any(Date) },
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
