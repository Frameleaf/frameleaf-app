import { Kysely } from 'kysely';
import { AssetVisibility, SystemMetadataKey } from 'src/enum.js';
import { AccessRepository } from 'src/repositories/access.repository.js';
import { AssetRepository } from 'src/repositories/asset.repository.js';
import { ConfigRepository } from 'src/repositories/config.repository.js';
import { CryptoRepository } from 'src/repositories/crypto.repository.js';
import { DatabaseRepository } from 'src/repositories/database.repository.js';
import { EventRepository } from 'src/repositories/event.repository.js';
import { JobRepository } from 'src/repositories/job.repository.js';
import { LoggingRepository } from 'src/repositories/logging.repository.js';
import { PartnerOriginRepository } from 'src/repositories/partner-origin.repository.js';
import { PersonResetRepository } from 'src/repositories/person-reset.repository.js';
import { PersonRepository } from 'src/repositories/person.repository.js';
import { SearchRepository } from 'src/repositories/search.repository.js';
import { SystemMetadataRepository } from 'src/repositories/system-metadata.repository.js';
import { UserRepository } from 'src/repositories/user.repository.js';
import { DB } from 'src/schema/index.js';
import { PersonService } from 'src/services/person.service.js';
import { useRealJobPublication } from 'test/fixtures/job-publication.js';
import { newMediumService } from 'test/medium.factory.js';
import { factory, newEmbedding } from 'test/small.factory.js';
import { getKyselyDB } from 'test/utils.js';

let database: Kysely<DB>;

beforeAll(async () => {
  database = await getKyselyDB();
});

const setup = async () => {
  const { sut, ctx } = newMediumService(PersonService, {
    database,
    real: [
      AccessRepository,
      AssetRepository,
      ConfigRepository,
      CryptoRepository,
      DatabaseRepository,
      PartnerOriginRepository,
      PersonRepository,
      PersonResetRepository,
      SearchRepository,
      SystemMetadataRepository,
      UserRepository,
    ],
    mock: [EventRepository, JobRepository, LoggingRepository],
  });
  const events = ctx.getMock(EventRepository).emit;
  events.mockResolvedValue();
  ctx.getMock(JobRepository).queue.mockResolvedValue();
  ctx.getMock(JobRepository).queueAll.mockResolvedValue();
  useRealJobPublication(ctx.database, ctx.getMock(JobRepository), [sut]);

  const { user: ann } = await ctx.newUser();
  const clusterGroupId = (
    await database.selectFrom('user').select('clusterGroupId').where('id', '=', ann.id).executeTakeFirstOrThrow()
  ).clusterGroupId;
  const { user: bob } = await ctx.newUser({ clusterGroupId });
  const { user: cat } = await ctx.newUser({ clusterGroupId });

  /** A person's card with one photo of them. */
  const card = async (
    ownerId: string,
    name: string,
    personGroupId?: string,
    { visibility, isHidden }: { visibility?: AssetVisibility; isHidden?: boolean } = {},
  ) => {
    const { person } = await ctx.newPerson({ ownerId, name, personGroupId, isHidden });
    const { asset } = await ctx.newAsset({ ownerId, visibility });
    await ctx.newAssetFace({ assetId: asset.id, personGroupId: person.personGroupId });
    return person.personGroupId;
  };
  const nameOf = async (ownerId: string, personGroupId: string) =>
    (await ctx.get(PersonRepository).getByGroupId({ ownerId, personGroupId }))?.name;
  const rename = (user: { id: string }, personGroupId: string, name: string) =>
    sut.update(factory.auth({ user }), personGroupId, { name });

  return { sut, ctx, events, ann, bob, cat, card, nameOf, rename };
};

describe('names shared with family (FL-2557)', () => {
  it('gives a new name to members without one, and carries later renames', async () => {
    const { ann, bob, card, nameOf, rename, events } = await setup();
    const person = await card(ann.id, '');
    await card(bob.id, '', person);

    await rename(ann, person, 'Grandma');
    await expect(nameOf(bob.id, person)).resolves.toBe('Grandma');
    expect(events).toHaveBeenCalledWith('PersonNamed', { ownerId: bob.id, personGroupId: person });

    events.mockClear();
    await rename(bob, person, 'Grandma Rose');
    await expect(nameOf(ann.id, person)).resolves.toBe('Grandma Rose');
    expect(events).toHaveBeenCalledWith('PersonChanged', { ownerId: ann.id, personGroupId: person });
    expect(events).not.toHaveBeenCalledWith('PersonNamed', expect.anything());
  });

  it('keeps a name a member chose, and fills nothing in while members disagree', async () => {
    const { ann, bob, cat, card, nameOf, rename } = await setup();
    const person = await card(ann.id, 'Rose');
    await card(bob.id, 'Nana', person);
    await card(cat.id, '', person);

    await rename(ann, person, 'Rose Marie');

    await expect(nameOf(bob.id, person)).resolves.toBe('Nana');
    await expect(nameOf(cat.id, person)).resolves.toBe('');
  });

  it('leaves the others named when a member clears their name', async () => {
    const { ann, bob, card, nameOf, rename } = await setup();
    const person = await card(ann.id, 'Rose');
    await card(bob.id, 'Rose', person);

    await rename(ann, person, '');

    await expect(nameOf(ann.id, person)).resolves.toBe('');
    await expect(nameOf(bob.id, person)).resolves.toBe('Rose');
  });

  it.each([
    ['hidden', { isHidden: true }],
    ['only in Locked photos', { visibility: AssetVisibility.Locked }],
  ])('does not share the name of a person who is %s', async (_, options) => {
    const { ann, bob, card, nameOf, rename } = await setup();
    const person = await card(ann.id, 'Old', undefined, options);
    await card(bob.id, '', person);

    await rename(ann, person, 'Secret');

    await expect(nameOf(bob.id, person)).resolves.toBe('');
  });

  it('shares nothing with an account outside the recognition group', async () => {
    const { ctx, ann, card, nameOf, rename } = await setup();
    const { user: stranger } = await ctx.newUser();
    const person = await card(ann.id, '');
    await card(stranger.id, '', person);

    await rename(ann, person, 'Rose');

    await expect(nameOf(stranger.id, person)).resolves.toBe('');
  });

  it('names a new card recognition makes for someone the family already named', async () => {
    const { sut, ctx, ann, bob, nameOf } = await setup();
    const embedding = newEmbedding();
    const { person } = await ctx.newPerson({ ownerId: ann.id, name: 'Rose' });
    const addFace = async (ownerId: string, personGroupId?: string) => {
      const { asset } = await ctx.newAsset({ ownerId });
      const { assetFace } = await ctx.newAssetFace({ assetId: asset.id, personGroupId });
      await database.insertInto('face_search').values({ faceId: assetFace.id, embedding }).execute();
      return assetFace.id;
    };
    await addFace(ann.id, person.personGroupId);
    await addFace(ann.id, person.personGroupId);
    const faceId = await addFace(bob.id);

    await sut.handleRecognizeFaces({ id: faceId, deferred: true });

    await expect(nameOf(bob.id, person.personGroupId)).resolves.toBe('Rose');
  });

  it('still merges a member whose names both came from the person merging', async () => {
    const { sut, ann, bob, cat, card, nameOf } = await setup();
    const rose = await card(ann.id, 'Rose');
    const nana = await card(ann.id, 'Nana');
    await card(bob.id, 'Rose', rose);
    await card(bob.id, 'Nana', nana);
    await card(cat.id, 'Rose', rose);
    await card(cat.id, 'My aunt', nana);

    await sut.mergePerson(factory.auth({ user: ann }), rose, { ids: [nana] });

    await expect(nameOf(bob.id, nana)).resolves.toBeUndefined();
    await expect(nameOf(cat.id, nana)).resolves.toBe('My aunt');
  });

  it('merges a whole list for a member whose unnamed person took a shared name on the way', async () => {
    const { sut, ann, bob, card, nameOf } = await setup();
    const unnamed = await card(ann.id, '');
    const rose = await card(ann.id, 'Rose');
    const nana = await card(ann.id, 'Nana');
    await card(bob.id, '', unnamed);
    await card(bob.id, 'Rose', rose);
    await card(bob.id, 'Nana', nana);

    await sut.mergePerson(factory.auth({ user: ann }), unnamed, { ids: [rose, nana] });

    await expect(nameOf(bob.id, unnamed)).resolves.toBe('Rose');
    await expect(nameOf(bob.id, rose)).resolves.toBeUndefined();
    await expect(nameOf(bob.id, nana)).resolves.toBeUndefined();
  });

  it('keeps a card its owner renames while someone else is merging', async () => {
    const { sut, ctx, ann, bob, card, nameOf } = await setup();
    const rose = await card(ann.id, 'Rose');
    const nana = await card(ann.id, 'Nana');
    await card(bob.id, 'Rose', rose);
    await card(bob.id, 'Nana', nana);
    const listAssets = sut.workflowPersonAssets.bind(sut);
    vi.spyOn(sut, 'workflowPersonAssets').mockImplementation(async (ownerId, ids) => {
      if (ownerId === bob.id) {
        await ctx.get(PersonRepository).update({ ownerId, personGroupId: nana, name: 'My aunt' });
      }
      return listAssets(ownerId, ids);
    });

    await sut.mergePerson(factory.auth({ user: ann }), rose, { ids: [nana] });

    await expect(nameOf(ann.id, nana)).resolves.toBeUndefined();
    await expect(nameOf(bob.id, nana)).resolves.toBe('My aunt');
  });

  it('names people already shared once, and not again after a member clears one', async () => {
    const { sut, ctx, ann, bob, card, nameOf, rename } = await setup();
    await ctx.get(SystemMetadataRepository).delete(SystemMetadataKey.PeopleCareState);
    const person = await card(ann.id, 'Rose');
    await card(bob.id, '', person);

    await sut.handlePersonCleanup();
    await expect(nameOf(bob.id, person)).resolves.toBe('Rose');

    await rename(bob, person, '');
    await sut.handlePersonCleanup();
    await expect(nameOf(bob.id, person)).resolves.toBe('');
  });
});
