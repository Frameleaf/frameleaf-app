import { Kysely, sql } from 'kysely';
import { SharedLinkType } from 'src/enum.js';
import { LoggingRepository } from 'src/repositories/logging.repository.js';
import { SharedLinkRepository } from 'src/repositories/shared-link.repository.js';
import { DB } from 'src/schema/index.js';
import { BaseService } from 'src/services/base.service.js';
import { newMediumService } from 'test/medium.factory.js';
import { getKyselyDB } from 'test/utils.js';

let database: Kysely<DB>;
beforeAll(async () => {
  database = await getKyselyDB();
});
afterAll(async () => {
  await database?.destroy();
});

const setup = async () => {
  const { ctx } = newMediumService(BaseService, { database, real: [], mock: [LoggingRepository] });
  const repository = ctx.get(SharedLinkRepository);
  const { user } = await ctx.newUser();
  const { album } = await ctx.newAlbum({ ownerId: user.id });
  const key = Buffer.from(crypto.getRandomValues(new Uint8Array(50)));
  const link = await repository.create({
    key,
    userId: user.id,
    type: SharedLinkType.Album,
    albumId: album.id,
    allowUpload: true,
    allowDownload: false,
    showExif: false,
    uploadOnly: true,
    askUploaderName: true,
    uploadLimit: 3,
  });
  return { ctx, repository, user, album, link, key };
};

describe('shared link upload log (FL-887)', () => {
  it('loads the upload-only options with the link a visitor signs in with', async () => {
    const { repository, key, link } = await setup();
    await expect(repository.getByKey(key)).resolves.toMatchObject({
      id: link.id,
      uploadOnly: true,
      askUploaderName: true,
      uploadLimit: 3,
    });
  });

  it('records each item once, counts them for the limit and lists them newest first', async () => {
    const { ctx, repository, user, link } = await setup();
    const { asset: first } = await ctx.newAsset({ ownerId: user.id });
    const { asset: second } = await ctx.newAsset({ ownerId: user.id });

    await repository.recordUpload(link.id, first.id, 'Ruth');
    await repository.recordUpload(link.id, second.id, null);
    // the same item again (a duplicate upload) keeps its first entry and counts once
    await repository.recordUpload(link.id, first.id, 'Someone else');
    await sql`update shared_link_upload set "createdAt" = now() - interval '1 hour' where "assetId" = ${first.id}`.execute(
      database,
    );

    await expect(repository.countUploads(link.id)).resolves.toBe(2);
    await expect(repository.getUploads(link.id)).resolves.toEqual([
      expect.objectContaining({ assetId: second.id, uploaderName: null, type: second.type }),
      expect.objectContaining({ assetId: first.id, uploaderName: 'Ruth' }),
    ]);
    await expect(repository.get(user.id, link.id)).resolves.toMatchObject({ uploadCount: 2 });
  });

  it('leaves trashed items out of the log but still counts them against the limit', async () => {
    const { ctx, repository, user, link } = await setup();
    const { asset: kept } = await ctx.newAsset({ ownerId: user.id });
    const { asset: trashed } = await ctx.newAsset({ ownerId: user.id, deletedAt: new Date() });
    await repository.recordUpload(link.id, kept.id, 'Dev');
    await repository.recordUpload(link.id, trashed.id, 'Dev');

    await expect(repository.getUploads(link.id)).resolves.toEqual([expect.objectContaining({ assetId: kept.id })]);
    await expect(repository.countUploads(link.id)).resolves.toBe(2);
  });

  it('keeps each link to its own log and removes the log with the link', async () => {
    const { ctx, repository, user, link } = await setup();
    const other = await setup();
    const { asset } = await ctx.newAsset({ ownerId: user.id });
    await repository.recordUpload(link.id, asset.id, 'Ruth');

    await expect(repository.countUploads(other.link.id)).resolves.toBe(0);
    await repository.remove(link.id);
    const { count } = await sql<{
      count: number;
    }>`select count(*)::int as count from shared_link_upload where "linkId" = ${link.id}`
      .execute(database)
      .then(({ rows }) => rows[0]);
    expect(count).toBe(0);
  });
});
