import { BadRequestException, ForbiddenException, NotFoundException, UnauthorizedException } from '@nestjs/common';
import { Kysely, sql } from 'kysely';
import { AssetLockReason, AssetType, AssetVisibility, UserMetadataKey } from 'src/enum.js';
import { AccessRepository } from 'src/repositories/access.repository.js';
import { AlbumRepository } from 'src/repositories/album.repository.js';
import { AssetRepository } from 'src/repositories/asset.repository.js';
import { FrameRepository } from 'src/repositories/frame.repository.js';
import { LoggingRepository } from 'src/repositories/logging.repository.js';
import { MemoryRepository } from 'src/repositories/memory.repository.js';
import { PersonRepository } from 'src/repositories/person.repository.js';
import { SystemMetadataRepository } from 'src/repositories/system-metadata.repository.js';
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
      real: [
        AccessRepository,
        AlbumRepository,
        AssetRepository,
        MemoryRepository,
        PersonRepository,
        SystemMetadataRepository,
        UserRepository,
      ],
      mock: [LoggingRepository],
    });
    const sut = new FrameService(
      new FrameRepository(database),
      ctx.get(AccessRepository),
      ctx.get(UserRepository),
      ctx.get(AssetRepository),
      ctx.get(SystemMetadataRepository),
    );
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
    // under another photo in a stack
    const top = await photo();
    const under = await photo();
    await ctx.newStack({ ownerId: user.id }, [top.id, under.id]);
    await sql`update asset set "deletedAt" = now() where id = ${top.id}::uuid`.execute(database);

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

  it('gives each viewer their own hearts', async () => {
    const { ctx, sut, user, photo } = await setup();
    const mine = await photo({ isFavorite: true });
    const plain = await photo();
    const { user: friend } = await ctx.newUser();
    const theirs = await photo({ ownerId: friend.id });
    // the owner's heart on their own photo is not the viewer's
    const ownersHeart = await photo({ ownerId: friend.id, isFavorite: true });
    await ctx.get(AssetRepository).setSharedFavorites(user.id, [theirs.id], true);
    const { album } = await ctx.newAlbum({ ownerId: user.id }, [mine.id, plain.id, theirs.id, ownersHeart.id]);

    const { items } = await sut.getFeed(factory.auth({ user }), { sources: `album:${album.id}` });
    expect(Object.fromEntries(items.map(({ assetId, isFavorite }) => [assetId, isFavorite]))).toEqual({
      [mine.id]: true,
      [plain.id]: false,
      [theirs.id]: true,
      [ownersHeart.id]: false,
    });
  });

  it('shows every photo once, scored ones first, then starts over', async () => {
    const { sut, user, photo } = await setup();
    const all: string[] = [];
    for (let index = 0; index < 320; index++) {
      all.push((await photo()).id);
    }
    const scored = all.slice(0, 70);
    await sql`
      insert into asset_best_photo_score ("assetId", "ownerId", score, "scoreVersion", "computedAt")
      select id, "ownerId", random(), 1, now() from asset where id = any(${scored}::uuid[])
    `.execute(database);
    const auth = factory.auth({ user });
    const pages: string[][] = [];
    let cursor: string | undefined;
    // 50 + 20 with a score, then 5 x 50 without
    for (let page = 0; page < 7; page++) {
      const { items, nextCursor } = await sut.getFeed(auth, { cursor });
      pages.push(items.map(({ assetId }) => assetId));
      expect(nextCursor).not.toBeNull();
      cursor = nextCursor!;
    }
    expect(pages.map((page) => page.length)).toEqual([50, 20, 50, 50, 50, 50, 50]);
    expect(new Set([...pages[0], ...pages[1]])).toEqual(new Set(scored));
    expect(new Set(pages.flat())).toEqual(new Set(all));
    const again = await sut.getFeed(auth, { cursor });
    expect(new Set(again.items.map(({ assetId }) => assetId))).toEqual(new Set(pages[0]));
  });

  it('shows all of a one-day album, however many photos the day has', async () => {
    const { ctx, user, photo, ids } = await setup();
    const { album } = await ctx.newAlbum({ ownerId: user.id });
    const day = Date.UTC(2023, 5, 17, 8);
    const wedding: string[] = [];
    for (let index = 0; index < 30; index++) {
      const taken = new Date(day + index * 15 * 60 * 1000);
      const asset = await photo({ fileCreatedAt: taken, localDateTime: taken });
      await ctx.newAlbumAsset({ albumId: album.id, assetId: asset.id });
      wedding.push(asset.id);
    }
    expect(new Set(await ids(undefined, `album:${album.id}`))).toEqual(new Set(wedding));
  });

  it('pairs a frame with a single-use code and scopes its token to its own feed (FL-858)', async () => {
    const { ctx, sut, user, photo } = await setup();
    const auth = factory.auth({ user });
    const shown = await photo();
    const locked = await photo();
    await ctx.get(AssetRepository).lock([locked.id], AssetLockReason.Marked, user.id);
    const { user: other } = await ctx.newUser();
    const { asset: theirs } = await ctx.newAsset({ ownerId: other.id });

    // a code that ran out
    const stale = await sut.startPairing();
    await sql`update frame_device set "pairExpiresAt" = now() - interval '1 minute'`.execute(database);
    await expect(sut.claimPairing(auth, { code: stale.code, name: 'Hall' })).rejects.toBeInstanceOf(
      BadRequestException,
    );
    await expect(sut.pollPairing(stale.pollId)).rejects.toBeInstanceOf(NotFoundException);

    const { code, pollId } = await sut.startPairing();
    await expect(sut.pollPairing(pollId)).resolves.toEqual({ paired: false, token: null });
    await expect(sut.claimPairing(auth, { code: 'ZZZZZZZZ', name: 'Hall' })).rejects.toBeInstanceOf(
      BadRequestException,
    );
    // someone else's album is not theirs to put on a frame
    const { album } = await ctx.newAlbum({ ownerId: other.id });
    await expect(
      sut.claimPairing(auth, {
        code,
        name: 'Hall',
        sources: { highlights: false, memories: false, albumIds: [album.id], personIds: [] },
      }),
    ).rejects.toBeInstanceOf(BadRequestException);
    const device = await sut.claimPairing(auth, { code: code.toLowerCase(), name: 'Hall' });
    expect(device).toMatchObject({ name: 'Hall', lastSeenAt: null, sources: { highlights: true } });
    await expect(sut.claimPairing(auth, { code, name: 'Again' })).rejects.toBeInstanceOf(BadRequestException);

    const { token } = await sut.pollPairing(pollId);
    expect(token).toEqual(expect.any(String));
    // the token is given once
    await expect(sut.pollPairing(pollId)).rejects.toBeInstanceOf(NotFoundException);

    const feed = await sut.getDeviceFeed(token!, 'lan');
    expect(feed.items.map(({ assetId }) => assetId)).toEqual([shown.id]);
    // in the feed, but this test library has no preview file
    await expect(sut.getDeviceImage(token!, 'lan', shown.id, 'preview')).rejects.toThrow('Photo not ready yet');
    await expect(sut.getDeviceImage(token!, 'lan', locked.id, 'preview')).rejects.toThrow('Photo not found');
    await expect(sut.getDeviceImage(token!, 'lan', theirs.id, 'thumbnail')).rejects.toThrow('Photo not found');
    await expect(sut.getDeviceFeed('not-a-token', 'lan')).rejects.toBeInstanceOf(UnauthorizedException);
    await expect(sut.getDeviceFeed(undefined, null)).rejects.toBeInstanceOf(UnauthorizedException);
    // through the relay, and this server has no plan
    await expect(sut.getDeviceFeed(token!, 'relay')).rejects.toBeInstanceOf(ForbiddenException);

    const [listed] = await sut.getDevices(auth);
    expect(listed).toMatchObject({ id: device.id, name: 'Hall' });
    expect(listed.lastSeenAt).not.toBeNull();
    await expect(sut.getDevices(factory.auth({ user: other }))).resolves.toEqual([]);
    await expect(sut.revokeDevice(factory.auth({ user: other }), device.id)).rejects.toBeInstanceOf(NotFoundException);

    await expect(sut.updateDevice(auth, device.id, { name: 'Kitchen' })).resolves.toMatchObject({ name: 'Kitchen' });
    await sut.updateDevice(auth, device.id, {
      sources: { highlights: false, memories: true, albumIds: [], personIds: [] },
    });
    await expect(sut.getDeviceFeed(token!, 'lan')).resolves.toEqual({ items: [], nextCursor: null });

    await sut.revokeDevice(auth, device.id);
    await expect(sut.getDeviceFeed(token!, 'lan')).rejects.toBeInstanceOf(UnauthorizedException);
    await expect(sut.getDevices(auth)).resolves.toEqual([]);
  });
});
