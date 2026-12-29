import { Kysely } from 'kysely';
import { randomUUID } from 'node:crypto';
import {
  AlbumKind,
  AlbumUserRole,
  AssetType,
  AssetVisibility,
  LibraryScope,
  SyncEntityType,
  SyncRequestType,
} from 'src/enum.js';
import { AlbumRepository } from 'src/repositories/album.repository.js';
import { AssetRepository } from 'src/repositories/asset.repository.js';
import { BoardsLibraryRepository } from 'src/repositories/boards-library.repository.js';
import { LoggingRepository } from 'src/repositories/logging.repository.js';
import { DB } from 'src/schema/index.js';
import { BaseService } from 'src/services/base.service.js';
import { ALL_CREATORS } from 'src/utils/boards-library.js';
import { turnOnBoardsInPhotos } from 'src/utils/library-scope.js';
import { SyncTestContext, newMediumService } from 'test/medium.factory.js';
import { getActiveForkKyselyDB } from 'test/utils.js';

let db: Kysely<DB>;
beforeAll(async () => {
  db = await getActiveForkKyselyDB();
});
afterAll(async () => {
  await db?.destroy();
});

const { Design, Both, Personal } = LibraryScope;

const setup = async () => {
  const ctx = newMediumService(BaseService, { database: db, real: [], mock: [LoggingRepository] }).ctx;
  const { user } = await ctx.newUser();
  const sut = new BoardsLibraryRepository(db);
  const assets = ctx.get(AssetRepository);
  const shelf = async (parentId?: string, extra = {}) => {
    const { album } = await ctx.newAlbum({
      ownerId: user.id,
      libraryScope: Design,
      ...(parentId && { parentId }),
      ...extra,
    });
    return album.id as string;
  };
  const item = async (albumIds: string[] = [], extra = {}) => {
    const { asset } = await ctx.newAsset({ ownerId: user.id, libraryScope: Design, ...extra });
    for (const albumId of albumIds) await ctx.newAlbumAsset({ albumId, assetId: asset.id });
    return asset.id;
  };
  const creator = async () =>
    (
      await db
        .insertInto('media_creator')
        .values({ ownerId: user.id, provider: 'fixture', creatorId: randomUUID(), name: 'Mara Ellis' })
        .returning('id')
        .executeTakeFirstOrThrow()
    ).id;
  const from = async (mediaCreatorId: string, assetId: string) => {
    await db
      .insertInto('asset_source')
      .values({
        assetId,
        captureId: randomUUID(),
        pageUrl: 'https://example.com/post',
        title: 'Post',
        capturedAt: new Date(),
        mediaCreatorId,
      })
      .execute();
    return assetId;
  };
  const settle = async (limit = 100) => {
    const changed: string[] = [];
    for (;;) {
      const ids = await sut.applyBatch(user.id, limit);
      if (!ids?.length) return changed;
      changed.push(...ids);
    }
  };
  const show = async (albumId: string, shown = true) => {
    await sut.chooseCollection(user.id, albumId, shown);
    return settle();
  };
  const scope = async (id: string) =>
    (await db.selectFrom('asset').select('libraryScope').where('id', '=', id).executeTakeFirstOrThrow()).libraryScope;
  const setOwn = (id: string, to: LibraryScope) => assets.setLibraryScope([id], user.id, to);
  return { ctx, user, sut, shelf, item, creator, from, settle, show, scope, setOwn };
};

describe('showing Boards collections and creators in the Library', () => {
  it('shows a collection with everything inside it, and takes exactly that back', async () => {
    const { sut, user, shelf, item, show, scope } = await setup();
    const top = await shelf();
    const inner = await shelf(top);
    const [a, b, other] = [await item([top]), await item([inner]), await item([await shelf()])];

    await sut.chooseCollection(user.id, top, true);
    expect(await sut.isUpdating(user.id, await sut.getChoices(user.id))).toBe(true);
    await show(top);
    expect(await sut.isUpdating(user.id, await sut.getChoices(user.id))).toBe(false);
    expect([await scope(a), await scope(b), await scope(other)]).toEqual([Both, Both, Design]);

    await show(top, false);
    expect([await scope(a), await scope(b)]).toEqual([Design, Design]);
    expect(
      await db.selectFrom('album_asset').select('assetId').where('albumId', 'in', [top, inner]).execute(),
    ).toHaveLength(2);
    expect(
      await db.selectFrom('asset').select('id').where('id', 'in', [a, b]).where('deletedAt', 'is', null).execute(),
    ).toHaveLength(2);
    expect(await db.selectFrom('asset_metadata').select('key').where('assetId', 'in', [a, b]).execute()).toEqual([]);
  });

  it('includes what is added later, also in a new collection inside, and drops what is taken out', async () => {
    const { ctx, shelf, item, settle, show, scope } = await setup();
    const top = await shelf();
    await show(top);
    const late = await item([top]);
    const nested = await item([await shelf(await shelf(top))]);
    await settle();
    expect([await scope(late), await scope(nested)]).toEqual([Both, Both]);

    await ctx.get(AlbumRepository).removeAssetIds(top, [late]);
    await settle();
    expect(await scope(late)).toBe(Design);
  });

  it('never hides an item that was in the Library by itself', async () => {
    const { shelf, item, show, scope, setOwn } = await setup();
    const top = await shelf();
    const [own, photo] = [await item([top]), await item([], { libraryScope: Personal })];
    await setOwn(own, Both);
    await show(top);
    await show(top, false);
    expect([await scope(own), await scope(photo)]).toEqual([Both, Personal]);
  });

  it('keeps an item in two collections while one of them is still shown', async () => {
    const { shelf, item, show, scope } = await setup();
    const [first, second] = [await shelf(), await shelf()];
    const shared = await item([first, second]);
    await show(first);
    await show(second);
    await show(first, false);
    expect(await scope(shared)).toBe(Both);
    await show(second, false);
    expect(await scope(shared)).toBe(Design);
  });

  it('puts back the choice a collection inside had before the wider one', async () => {
    const { shelf, item, show, scope } = await setup();
    const top = await shelf();
    const inner = await shelf(top);
    const [a, b] = [await item([top]), await item([inner])];
    await show(inner);
    await show(top);
    await show(top, false);
    expect([await scope(a), await scope(b)]).toEqual([Design, Both]);
  });

  it('keeps an item out that its owner took out, until a later choice', async () => {
    const { shelf, item, settle, show, scope, setOwn } = await setup();
    const top = await shelf();
    const one = await item([top]);
    await show(top);
    await setOwn(one, Design);
    await settle();
    expect(await scope(one)).toBe(Design);

    await show(top);
    expect(await scope(one)).toBe(Both);
    await show(top, false);
    expect(await scope(one)).toBe(Design);
  });

  it('puts an item back as it was when taking it out is undone', async () => {
    const { shelf, item, show, scope, setOwn } = await setup();
    const top = await shelf();
    const [brought, own] = [await item([top]), await item([top], { libraryScope: Both })];
    await show(top);
    for (const id of [brought, own]) {
      await setOwn(id, Design);
      await setOwn(id, Both);
    }
    await show(top, false);
    expect([await scope(brought), await scope(own)]).toEqual([Design, Both]);
  });

  it('shows one creator, or every creator except one', async () => {
    const { sut, user, item, creator, from, settle, scope } = await setup();
    const [ann, ben] = [await creator(), await creator()];
    const [a, b] = [await from(ann, await item()), await from(ben, await item())];
    await sut.chooseCreator(user.id, ann, true);
    await settle();
    expect([await scope(a), await scope(b)]).toEqual([Both, Design]);

    await sut.chooseCreator(user.id, ALL_CREATORS, true);
    await sut.chooseCreator(user.id, ben, false);
    const late = await from(await creator(), await item());
    await settle();
    expect([await scope(a), await scope(b), await scope(late)]).toEqual([Both, Design, Both]);

    await sut.chooseCreator(user.id, ALL_CREATORS, false);
    await settle();
    expect([await scope(a), await scope(b), await scope(late)]).toEqual([Both, Design, Design]);
  });

  it('leaves fonts, design files and sound in Boards', async () => {
    const { shelf, item, show, scope } = await setup();
    const top = await shelf();
    const ids = [await item([top], { type: AssetType.Other }), await item([top], { type: AssetType.Audio })];
    await show(top);
    expect([await scope(ids[0]), await scope(ids[1])]).toEqual([Design, Design]);
  });

  it("never touches somebody else's items, collections or creators", async () => {
    const mine = await setup();
    const theirs = await setup();
    const shared = await theirs.shelf();
    await mine.ctx.newAlbumUser({ albumId: shared, userId: mine.user.id, role: AlbumUserRole.Editor });
    await expect(mine.sut.chooseCollection(mine.user.id, shared, true)).rejects.toThrow('Collection unavailable');
    await expect(mine.sut.chooseCreator(mine.user.id, await theirs.creator(), true)).rejects.toThrow(
      'Creator unavailable',
    );

    const top = await mine.shelf();
    const theirItem = await theirs.item([top]);
    await mine.show(top);
    expect(await theirs.scope(theirItem)).toBe(Design);
  });

  it('refuses a Library album, a shared space and an album in the trash', async () => {
    const { ctx, sut, user, shelf } = await setup();
    const trashed = await shelf();
    await ctx.softDeleteAlbum(trashed);
    for (const id of [
      await shelf(undefined, { libraryScope: Personal }),
      await shelf(undefined, { kind: AlbumKind.Space }),
      trashed,
    ]) {
      await expect(sut.chooseCollection(user.id, id, true)).rejects.toThrow('Collection unavailable');
    }
  });

  it('takes the video of a Live Photo along, both ways', async () => {
    const { shelf, item, show, scope } = await setup();
    const top = await shelf();
    const video = await item([], { type: AssetType.Video, visibility: AssetVisibility.Hidden });
    await item([top], { livePhotoVideoId: video });
    expect(await show(top)).toContain(video);
    expect(await scope(video)).toBe(Both);
    await show(top, false);
    expect(await scope(video)).toBe(Design);
  });

  it('works in batches and lets one process at a time do it', async () => {
    const { sut, user, shelf, item, settle } = await setup();
    const top = await shelf();
    for (let i = 0; i < 5; i++) await item([top]);
    await sut.chooseCollection(user.id, top, true);
    expect(await sut.applyBatch(user.id, 2)).toHaveLength(2);
    const [one, two] = await Promise.all([sut.applyBatch(user.id, 2), sut.applyBatch(user.id, 2)]);
    expect((one?.length ?? 0) + (two?.length ?? 0)).toBeGreaterThanOrEqual(2);
    await settle();
    expect(await sut.isUpdating(user.id, await sut.getChoices(user.id))).toBe(false);
  });

  it('keeps items for good once Show Boards albums in Photos covers them', async () => {
    const { user, shelf, item, show, scope } = await setup();
    const top = await shelf();
    const one = await item([top]);
    await show(top);
    await db.transaction().execute((tx) => turnOnBoardsInPhotos(tx, user.id));
    await show(top, false);
    expect(await scope(one)).toBe(Both);
  });

  it('keeps two choices made at the same time', async () => {
    const { sut, user, shelf } = await setup();
    const ids = [await shelf(), await shelf(), await shelf()];
    await Promise.all(ids.map((id) => sut.chooseCollection(user.id, id, true)));
    expect(Object.keys((await sut.getChoices(user.id)).collections).toSorted()).toEqual(ids.toSorted());
  });

  it('sends a phone the items that come and go, and nothing about the choice itself', async () => {
    const ctx = new SyncTestContext(db);
    const { auth, user } = await ctx.newSyncAuthUser();
    const sut = new BoardsLibraryRepository(db);
    const { album } = await ctx.newAlbum({ ownerId: user.id, libraryScope: Design });
    const { asset } = await ctx.newAsset({ ownerId: user.id, libraryScope: Design });
    await ctx.newAlbumAsset({ albumId: album.id, assetId: asset.id });
    const types = [SyncRequestType.AssetsV3, SyncRequestType.AssetMetadataV1, SyncRequestType.UserMetadataV1];
    const next = async () => {
      const rows = await ctx.syncStream(auth, types);
      await ctx.syncAckAll(auth, rows);
      return rows.filter(({ type }) => type !== SyncEntityType.SyncCompleteV1);
    };
    await next();

    await sut.chooseCollection(user.id, album.id, true);
    await sut.applyBatch(user.id, 10);
    expect(await next()).toEqual([
      expect.objectContaining({ type: SyncEntityType.AssetV3, data: expect.objectContaining({ id: asset.id }) }),
    ]);

    await sut.chooseCollection(user.id, album.id, false);
    await sut.applyBatch(user.id, 10);
    expect(await next()).toEqual([
      expect.objectContaining({ type: SyncEntityType.AssetDeleteV2, data: { assetId: asset.id } }),
    ]);
  });

  it('sees an album or its items change', async () => {
    const { sut, shelf, item } = await setup();
    const before = new Date(Date.now() - 1000);
    await item([await shelf()]);
    expect(await sut.hasChangedSince(before)).toBe(true);
    expect(await sut.hasChangedSince(new Date(Date.now() + 60_000))).toBe(false);
  });
});

describe('the pictures of a cover', () => {
  it('gives the newest ones, never a Locked, trashed, sensitive or archived-away one, nor a file', async () => {
    const { ctx, shelf, item } = await setup();
    const top = await shelf();
    const seen: string[] = [];
    for (let i = 0; i < 3; i++) seen.push(await item([top]));
    const trashed = await item([top]);
    await ctx.softDeleteAsset(trashed);
    const sensitive = await item([top]);
    await db.updateTable('asset').set({ is_nsfw: true }).where('id', '=', sensitive).execute();
    await item([top], { visibility: AssetVisibility.Locked });
    await item([top], { visibility: AssetVisibility.Hidden });
    await item([top], { type: AssetType.Other });
    const empty = await shelf();

    const albums = ctx.get(AlbumRepository);
    const pictures = await albums.getNewestPictureIds([top, empty], 4);
    expect(pictures.get(top)?.toSorted()).toEqual(seen.toSorted());
    expect(pictures.has(empty)).toBe(false);
    expect((await albums.getNewestPictureIds([top], 2)).get(top)).toHaveLength(2);
    expect(await albums.getNewestPictureIds([], 4)).toEqual(new Map());
  });
});
