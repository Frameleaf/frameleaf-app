import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  GoneException,
  NotFoundException,
  UnauthorizedException,
} from '@nestjs/common';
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

  it('skips photos with a face of nobody named, grouped or not, hidden or not', async () => {
    const { ctx, sut, user, photo, ids } = await setup();
    const settings = await sut.getSettings();
    const nobody = await photo();
    const named = await photo();
    const { person: ada } = await ctx.newPerson({ ownerId: user.id, name: 'Ada' });
    await ctx.newAssetFace({ assetId: named.id, personGroupId: ada.personGroupId });
    for (const isHidden of [false, true]) {
      const { person } = await ctx.newPerson({ ownerId: user.id, name: '', isHidden });
      await ctx.newAssetFace({ assetId: (await photo()).id, personGroupId: person.personGroupId });
    }
    // seen once, so never made a person; and one beside somebody named
    await ctx.newAssetFace({ assetId: (await photo()).id, personGroupId: null });
    const both = await photo();
    await ctx.newAssetFace({ assetId: both.id, personGroupId: ada.personGroupId });
    await ctx.newAssetFace({ assetId: both.id, personGroupId: null });

    await expect(ids()).resolves.toHaveLength(6);
    const feed = await sut.feedFor(
      user.id,
      { highlights: true, memories: false, albumIds: [], personIds: [] },
      undefined,
      { ...settings, skips: { ...settings.skips, unnamedPeople: true } },
    );
    expect(feed.items.map(({ assetId }) => assetId).toSorted()).toEqual([nobody.id, named.id].toSorted());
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

  /** An adult's or a child's session; `factory.auth` leaves the account kind out. */
  const authAs = (user: { id: string; name?: string }, accountKind = 'standard') => {
    const auth = factory.auth({ user, session: {} });
    auth.user.accountKind = accountKind;
    return auth;
  };

  it('pairs a frame the frame shows a code for, and scopes its token to its own feed (FL-858)', async () => {
    await sql`delete from frame_device`.execute(database);
    const { ctx, sut, user, photo } = await setup();
    const auth = authAs(user);
    const shown = await photo();
    const locked = await photo();
    await ctx.get(AssetRepository).lock([locked.id], AssetLockReason.Marked, user.id);
    const ruleHidden = await photo();
    const { person } = await ctx.newPerson({ ownerId: user.id, name: 'Secret' });
    await ctx.newAssetFace({ assetId: ruleHidden.id, personGroupId: person.personGroupId });
    await ctx.get(UserRepository).upsertMetadata(user.id, {
      key: UserMetadataKey.Preferences,
      value: { privacy: { suppression: { personIds: [person.personGroupId], tagIds: [], petIds: [] } } },
    });
    const { user: other } = await ctx.newUser();
    const { asset: theirs } = await ctx.newAsset({ ownerId: other.id });

    // a code that ran out
    const stale = await sut.startPairing({ kind: 'androidtv' });
    expect(stale.code).toMatch(/^[A-HJKMNP-Z2-9]{6}$/);
    await sql`update frame_device set "pairExpiresAt" = now() - interval '1 minute'`.execute(database);
    await expect(sut.claimPairing(auth, { code: stale.code })).rejects.toBeInstanceOf(BadRequestException);
    await expect(sut.pollPairing(stale.pollId)).rejects.toBeInstanceOf(NotFoundException);

    const { code, pollId } = await sut.startPairing({ kind: 'androidtv' });
    await expect(sut.pollPairing(pollId)).resolves.toEqual({ paired: false, token: null });
    await expect(sut.claimPairing(auth, { code: 'ZZZZZZ' })).rejects.toBeInstanceOf(BadRequestException);
    // a child or a guest can't pair
    // nor can an API key, even an adult's: the frame token it would mint reads the whole library
    await expect(sut.claimPairing(factory.auth({ user: other, apiKey: {} }), { code })).rejects.toBeInstanceOf(
      ForbiddenException,
    );
    for (const kind of ['child', 'guest']) {
      await expect(sut.claimPairing(authAs(other, kind), { code })).rejects.toBeInstanceOf(ForbiddenException);
    }
    const device = await sut.claimPairing(auth, { code: code.toLowerCase() });
    expect(device).toMatchObject({
      name: 'Frame',
      kind: 'androidtv',
      lastSeenAt: null,
      pairedBy: { id: user.id, name: user.name },
      pairedAt: expect.any(String),
    });
    await expect(sut.claimPairing(auth, { code })).rejects.toBeInstanceOf(BadRequestException);

    // one that was removed before it came back for its token is told so, and gets none
    const early = await sut.startPairing();
    const { id: earlyId } = await sut.claimPairing(auth, { code: early.code });
    await sut.revokeDevice(auth, earlyId);
    await expect(sut.pollPairing(early.pollId)).rejects.toMatchObject({
      status: 410,
      response: { code: 'frame_removed' },
    });

    const { token } = await sut.pollPairing(pollId);
    expect(token).toEqual(expect.any(String));
    // the token is given once
    await expect(sut.pollPairing(pollId)).rejects.toBeInstanceOf(NotFoundException);

    const feed = await sut.getDeviceFeed(token!, 'lan');
    expect(feed.items.map(({ assetId }) => assetId)).toEqual([shown.id]);
    expect(feed.items[0].reason).toEqual(expect.any(String));
    // in the feed, but this test library has no preview file
    await expect(sut.getDeviceImage(token!, 'lan', shown.id, 'preview')).rejects.toThrow('Photo not ready yet');
    for (const hidden of [locked, ruleHidden, theirs]) {
      await expect(sut.getDeviceImage(token!, 'lan', hidden.id, 'preview')).rejects.toThrow('Photo not found');
    }
    await expect(sut.getDeviceFeed('not-a-token', 'lan')).rejects.toBeInstanceOf(UnauthorizedException);
    await expect(sut.getDeviceFeed(undefined, null)).rejects.toBeInstanceOf(UnauthorizedException);
    // through the relay, and this server has no plan
    await expect(sut.getDeviceFeed(token!, 'relay')).rejects.toBeInstanceOf(ForbiddenException);

    // the whole household sees the frame
    const [listed] = await sut.getDevices();
    expect(listed).toMatchObject({ id: device.id, kind: 'androidtv', pairedBy: { id: user.id } });
    expect(listed.lastSeenAt).not.toBeNull();

    // a child can't rename or remove it; any other adult can
    await expect(sut.updateDevice(authAs(other, 'child'), device.id, { name: 'Den' })).rejects.toBeInstanceOf(
      ForbiddenException,
    );
    await expect(sut.revokeDevice(authAs(other, 'guest'), device.id)).rejects.toBeInstanceOf(ForbiddenException);
    await expect(sut.updateDevice(authAs(other), device.id, { name: 'Kitchen' })).resolves.toMatchObject({
      name: 'Kitchen',
    });
    await expect(sut.updateDevice(auth, device.id, {})).resolves.toMatchObject({ name: 'Kitchen', sources: null });
    // an album whoever paired the frame can't open would never show on it
    const { album } = await ctx.newAlbum({ ownerId: other.id });
    await expect(
      sut.updateDevice(authAs(other), device.id, {
        sources: { highlights: false, memories: false, albumIds: [album.id], personIds: [] },
      }),
    ).rejects.toBeInstanceOf(BadRequestException);

    await sut.revokeDevice(authAs(other), device.id);
    // the frame is told it was removed
    await expect(sut.getDeviceFeed(token!, 'lan')).rejects.toMatchObject({
      status: 410,
      response: { code: 'frame_removed' },
    });
    await expect(sut.getDeviceImage(token!, 'lan', shown.id, 'preview')).rejects.toBeInstanceOf(GoneException);
    await expect(sut.getDevices()).resolves.toEqual([]);
    await expect(sut.revokeDevice(auth, device.id)).rejects.toBeInstanceOf(NotFoundException);
  });

  it('pairs a frame that enters a code Settings shows, up to 10 frames (FL-858)', async () => {
    await sql`delete from frame_device`.execute(database);
    const { ctx, sut, user, photo } = await setup();
    const auth = authAs(user);
    const shown = await photo();
    const { user: child } = await ctx.newUser();
    await expect(sut.createOffer(authAs(child, 'child'))).rejects.toBeInstanceOf(ForbiddenException);

    const { offerId: id, code, expiresAt } = await sut.createOffer(auth);
    expect(code).toMatch(/^[A-HJKMNP-Z2-9]{6}$/);
    expect(new Date(expiresAt).getTime()).toBeGreaterThan(Date.now() + 9 * 60 * 1000);
    // not a frame until the frame entered the code
    await expect(sut.getDevices()).resolves.toEqual([]);
    await expect(sut.getOffer(auth, id)).resolves.toEqual({ status: 'pending', device: null });
    // only the one who made it polls it
    await expect(sut.getOffer(authAs(child), id)).resolves.toEqual({ status: 'expired', device: null });
    // a code made in Settings is not one an adult enters
    await expect(sut.claimPairing(auth, { code })).rejects.toBeInstanceOf(BadRequestException);
    await expect(sut.redeemCode({ code: 'ZZZZZZ' })).rejects.toBeInstanceOf(BadRequestException);

    const { token } = await sut.redeemCode({ code: code.toLowerCase(), kind: 'tablet', name: 'Kitchen' });
    // it works once
    await expect(sut.redeemCode({ code })).rejects.toBeInstanceOf(BadRequestException);
    const paired = expect.objectContaining({
      id,
      name: 'Kitchen',
      kind: 'tablet',
      // empty sources: the household mix
      sources: null,
      pairedBy: { id: user.id, name: user.name },
    });
    await expect(sut.getDevices()).resolves.toEqual([paired]);
    await expect(sut.getOffer(auth, id)).resolves.toEqual({ status: 'paired', device: paired });
    const feed = await sut.getDeviceFeed(token, 'lan');
    expect(feed.items.map(({ assetId }) => assetId)).toEqual([shown.id]);

    // a frame's own sources, then back to the household mix
    await expect(
      sut.updateDevice(auth, id, { sources: { highlights: false, memories: true, albumIds: [], personIds: [] } }),
    ).resolves.toMatchObject({ sources: { highlights: false, memories: true } });
    await expect(sut.getDeviceFeed(token, 'lan')).resolves.toEqual({ items: [], nextCursor: null });
    await expect(sut.updateDevice(auth, id, { sources: null })).resolves.toMatchObject({ sources: null });
    await expect(sut.getDeviceFeed(token, 'lan')).resolves.toMatchObject({ items: [{ assetId: shown.id }] });

    // an expired code
    const late = await sut.createOffer(auth);
    await sql`update frame_device set "pairExpiresAt" = now() - interval '1 minute' where id = ${late.offerId}::uuid`.execute(
      database,
    );
    await expect(sut.getOffer(auth, late.offerId)).resolves.toEqual({ status: 'expired', device: null });
    await expect(sut.redeemCode({ code: late.code })).rejects.toBeInstanceOf(BadRequestException);

    // ten frames, then the eleventh is refused
    for (let i = 1; i < 10; i++) {
      await sut.redeemCode({ code: (await sut.createOffer(auth)).code });
    }
    await expect(sut.getDevices()).resolves.toHaveLength(10);
    await expect(sut.createOffer(auth)).rejects.toMatchObject({ status: 409, response: { code: 'frame_limit' } });
    const { code: frameCode } = await sut.startPairing({});
    await expect(sut.claimPairing(auth, { code: frameCode })).rejects.toBeInstanceOf(ConflictException);

    // removing one makes room
    await sut.revokeDevice(auth, id);
    await expect(sut.claimPairing(auth, { code: frameCode, name: 'Hall' })).resolves.toMatchObject({ name: 'Hall' });
  });
});
