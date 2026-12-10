import { BadRequestException } from '@nestjs/common';
import { Kysely, sql } from 'kysely';
import { AssetLockReason, AssetType, AssetVisibility, UserMetadataKey } from 'src/enum.js';
import { AccessRepository } from 'src/repositories/access.repository.js';
import { AlbumRepository } from 'src/repositories/album.repository.js';
import { AssetRepository } from 'src/repositories/asset.repository.js';
import { FrameRepository } from 'src/repositories/frame.repository.js';
import { LoggingRepository } from 'src/repositories/logging.repository.js';
import { MemoryRepository } from 'src/repositories/memory.repository.js';
import { PersonRepository } from 'src/repositories/person.repository.js';
import { UserRepository } from 'src/repositories/user.repository.js';
import { DB } from 'src/schema/index.js';
import { BaseService } from 'src/services/base.service.js';
import { FrameService } from 'src/services/frame.service.js';
import { newMediumService } from 'test/medium.factory.js';
import { factory } from 'test/small.factory.js';
import { getActiveForkKyselyDB } from 'test/utils.js';

/** FL-815: the frame feed against real PostgreSQL: what never shows, the sources, and paging without repeats. */
describe('FrameService (medium)', () => {
  let database: Kysely<DB>;

  beforeAll(async () => {
    database = await getActiveForkKyselyDB();
  });

  const setup = async () => {
    const { ctx } = newMediumService(BaseService, {
      database,
      real: [AccessRepository, AlbumRepository, AssetRepository, MemoryRepository, PersonRepository, UserRepository],
      mock: [LoggingRepository],
    });
    const sut = new FrameService(new FrameRepository(database), ctx.get(AccessRepository), ctx.get(UserRepository));
    const { user } = await ctx.newUser();
    let minute = 0;
    /** A photo of its own day, so the page rules drop none. */
    const photo = async (dto: Parameters<typeof ctx.newAsset>[0] = {}, exif: Record<string, unknown> = {}) => {
      const taken = new Date(Date.UTC(2020, 0, 1) + minute++ * 24 * 60 * 60 * 1000);
      const { asset } = await ctx.newAsset({
        ownerId: user.id,
        originalFileName: `IMG_${minute}.jpg`,
        fileCreatedAt: taken,
        localDateTime: taken,
        ...dto,
      });
      await ctx.newExif({ assetId: asset.id, make: 'Canon', ...exif });
      return asset;
    };
    const ids = async (auth = factory.auth({ user }), sources?: string) =>
      (await sut.getFeed(auth, { sources })).items.map(({ assetId }) => assetId);
    return { ctx, sut, user, photo, ids };
  };

  it('never shows a Locked, hidden, sensitive, screenshot, document, video, archived or trashed item', async () => {
    const { ctx, sut, user, photo, ids } = await setup();
    const shown = await photo({}, { city: 'Calgary' });

    const locked = await photo();
    await ctx.get(AssetRepository).lock([locked.id], AssetLockReason.Marked, user.id);
    const byPerson = await photo();
    const { person } = await ctx.newPerson({ ownerId: user.id, name: 'Secret' });
    await ctx.newAssetFace({ assetId: byPerson.id, personGroupId: person.personGroupId });
    await ctx.get(UserRepository).upsertMetadata(user.id, {
      key: UserMetadataKey.Preferences,
      value: { privacy: { suppression: { personIds: [person.personGroupId], tagIds: [], petIds: [] } } },
    });
    const sensitive = await photo();
    await sql`update asset set is_nsfw = true where id = ${sensitive.id}::uuid`.execute(database);
    await photo({ originalFileName: 'Screenshot 2024-01-01.png' });
    await photo({ originalFileName: 'receipt.jpg' });
    const page = await photo();
    await sql`insert into ocr_search ("assetId", text) values (${page.id}::uuid, ${'word '.repeat(60)})`.execute(
      database,
    );
    await photo({ type: AssetType.Video });
    await photo({ visibility: AssetVisibility.Archive });
    await photo({ deletedAt: new Date() });
    const { user: stranger } = await ctx.newUser();
    await ctx.newAsset({ ownerId: stranger.id });

    // an elevated session changes nothing: a frame hangs on a wall
    for (const auth of [factory.auth({ user }), factory.auth({ user, session: { hasElevatedPermission: true } })]) {
      await expect(ids(auth)).resolves.toEqual([shown.id]);
    }
    const [item] = (await sut.getFeed(factory.auth({ user }), {})).items;
    expect(item).toMatchObject({ assetId: shown.id, caption: 'Calgary, 2020' });
  });

  it('narrows to albums, people and memories the viewer may see', async () => {
    const { ctx, user, photo, ids } = await setup();
    await photo();
    const inAlbum = await photo();
    const { album } = await ctx.newAlbum({ ownerId: user.id }, [inAlbum.id]);
    const ofPerson = await photo();
    const { person } = await ctx.newPerson({ ownerId: user.id, name: 'Ada' });
    await ctx.newAssetFace({ assetId: ofPerson.id, personGroupId: person.personGroupId });
    const inMemory = await photo();
    const { memory } = await ctx.newMemory({ ownerId: user.id });
    await ctx.newMemoryAsset({ memoryId: memory.id, assetId: inMemory.id });

    await expect(ids(undefined, `album:${album.id}`)).resolves.toEqual([inAlbum.id]);
    await expect(ids(undefined, `person:${person.personGroupId}`)).resolves.toEqual([ofPerson.id]);
    await expect(ids(undefined, 'memories')).resolves.toEqual([inMemory.id]);
    await expect(ids(undefined, 'highlights')).resolves.toHaveLength(4);

    const { user: stranger } = await ctx.newUser();
    const { album: theirs } = await ctx.newAlbum({ ownerId: stranger.id });
    await expect(ids(undefined, `album:${theirs.id}`)).rejects.toBeInstanceOf(BadRequestException);
  });

  it('pages without repeats and starts over at the end', async () => {
    const { sut, user, photo } = await setup();
    const all = new Set<string>();
    for (let index = 0; index < 320; index++) {
      all.add((await photo()).id);
    }
    const auth = factory.auth({ user });
    const seen: string[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < 3; page++) {
      const { items, nextCursor } = await sut.getFeed(auth, { cursor });
      seen.push(...items.map(({ assetId }) => assetId));
      expect(nextCursor).not.toBeNull();
      cursor = nextCursor!;
    }
    // 150 ranked photos feed each page: 50 + 50, then 20 from the last 20
    expect(seen).toHaveLength(120);
    expect(new Set(seen).size).toBe(120);
    expect(seen.every((id) => all.has(id))).toBe(true);
    const again = await sut.getFeed(auth, { cursor });
    expect(seen.slice(0, 50)).toEqual(again.items.map(({ assetId }) => assetId));
  });
});
