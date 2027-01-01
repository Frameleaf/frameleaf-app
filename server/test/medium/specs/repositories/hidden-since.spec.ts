import { Kysely, sql } from 'kysely';
import { AssetStatus } from 'src/enum.js';
import { mayHaveHiddenSince } from 'src/repositories/internal/hidden-since.js';
import { LoggingRepository } from 'src/repositories/logging.repository.js';
import { PersonRepository } from 'src/repositories/person.repository.js';
import { DB } from 'src/schema/index.js';
import { BaseService } from 'src/services/base.service.js';
import { type HiddenContentQueryOptions, emptyHiddenContentFilter } from 'src/utils/hidden-content.js';
import { newMediumService } from 'test/medium.factory.js';
import { getKyselyDB } from 'test/utils.js';

let database: Kysely<DB>;

beforeAll(async () => {
  database = await getKyselyDB();
});

afterAll(async () => {
  await database?.destroy();
});

/** FL-2529, FL-2501: a kept count is never shown once something in it was hidden. */
describe('mayHaveHiddenSince', () => {
  const setup = async () => {
    const { ctx } = newMediumService(BaseService, { database, real: [], mock: [LoggingRepository] });
    const { user } = await ctx.newUser();
    const { asset } = await ctx.newAsset({ ownerId: user.id });
    const hidden = (options: HiddenContentQueryOptions = {}) =>
      mayHaveHiddenSince(database, [user.id], options, new Date());
    return { ctx, user, asset, hidden };
  };

  it('finds nothing when photos were only added', async () => {
    const { hidden } = await setup();
    await expect(hidden()).resolves.toBe(false);
  });

  it('vouches for nothing so old that the record of a deletion may be gone', async () => {
    const { user } = await setup();
    const since = (days: number) => new Date(Date.now() - days * 24 * 60 * 60_000);
    await expect(mayHaveHiddenSince(database, [user.id], {}, since(6))).resolves.toBe(false);
    await expect(mayHaveHiddenSince(database, [user.id], {}, since(8))).resolves.toBe(true);
  });

  it('finds a photo locked since, unless the viewer sees their own locks', async () => {
    const { user, asset, hidden } = await setup();
    await sql`insert into asset_lock ("assetId", reason) values (${asset.id}, 'marked')`.execute(database);
    await expect(hidden()).resolves.toBe(true);
    await expect(hidden({ revealLockedOwnerId: user.id })).resolves.toBe(false);
  });

  it('finds a photo trashed or deleted since', async () => {
    const { user, asset, hidden } = await setup();
    await database
      .updateTable('asset')
      .set({ deletedAt: new Date(), status: AssetStatus.Trashed })
      .where('id', '=', asset.id)
      .execute();
    await expect(hidden()).resolves.toBe(true);
    await database.deleteFrom('asset').where('id', '=', asset.id).execute();
    await expect(database.selectFrom('asset').select('id').where('ownerId', '=', user.id).execute()).resolves.toEqual(
      [],
    );
    await expect(hidden()).resolves.toBe(true);
  });

  it('finds a photo that a Locked rule hides since, for a person and for a tag', async () => {
    const { ctx, user, asset, hidden } = await setup();
    const { person } = await ctx.newPerson({ ownerId: user.id });
    const { tag: parent } = await ctx.newTag({ userId: user.id, value: 'private' });
    const rules = { ...emptyHiddenContentFilter(user.id), personIds: [person.personGroupId], tagIds: [] as string[] };

    await expect(hidden({ hiddenContent: rules })).resolves.toBe(false);
    await ctx.newAssetFace({ assetId: asset.id, personGroupId: person.personGroupId });
    await expect(hidden({ hiddenContent: rules })).resolves.toBe(true);
    await expect(hidden()).resolves.toBe(false);

    await ctx.newTagAsset({ tagIds: [parent.id], assetIds: [asset.id] });
    await expect(hidden({ hiddenContent: { ...rules, personIds: [], tagIds: [parent.id] } })).resolves.toBe(true);
  });

  it('finds a video hidden since by merging its person into a Locked one', async () => {
    const { ctx, user, asset } = await setup();
    const { person: from } = await ctx.newPerson({ ownerId: user.id });
    const { person: locked } = await ctx.newPerson({ ownerId: user.id });
    await sql`insert into video_face ("assetId", "timestampMs", "boundingBoxX1", "boundingBoxY1", "boundingBoxX2",
        "boundingBoxY2", "imageWidth", "imageHeight", embedding, "personGroupId", "matchedAt")
      values (${asset.id}, 0, 0, 0, 1, 1, 10, 10, ${JSON.stringify(Array.from({ length: 512 }, () => 0.1))}::vector,
        ${from.personGroupId}, now() - interval '1 day')`.execute(database);
    const options = { hiddenContent: { ...emptyHiddenContentFilter(user.id), personIds: [locked.personGroupId] } };
    await expect(mayHaveHiddenSince(database, [user.id], options, new Date())).resolves.toBe(false);

    await new PersonRepository(database).reassignFaces({
      oldPersonGroupId: from.personGroupId,
      newPersonGroupId: locked.personGroupId,
      ownerId: user.id,
      corrected: true,
    });
    await expect(mayHaveHiddenSince(database, [user.id], options, new Date())).resolves.toBe(true);
  });
});
