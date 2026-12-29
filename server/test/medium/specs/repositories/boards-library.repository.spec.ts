import { Kysely } from 'kysely';
import { randomUUID } from 'node:crypto';
import {
  AlbumKind,
  AlbumUserRole,
  AssetFileType,
  AssetType,
  AssetVisibility,
  JobName,
  LibraryScope,
  QueueName,
  SyncEntityType,
  SyncRequestType,
  UserMetadataKey,
} from 'src/enum.js';
import { AlbumRepository } from 'src/repositories/album.repository.js';
import { AssetJobRepository } from 'src/repositories/asset-job.repository.js';
import { AssetRepository } from 'src/repositories/asset.repository.js';
import { BoardsLibraryRepository } from 'src/repositories/boards-library.repository.js';
import { LoggingRepository } from 'src/repositories/logging.repository.js';
import { DB } from 'src/schema/index.js';
import { BaseService } from 'src/services/base.service.js';
import { ALL_CREATORS } from 'src/utils/boards-library.js';
import { emptyHiddenContentFilter } from 'src/utils/hidden-content.js';
import { BOARDS_LIBRARY_KEY, turnOnBoardsInPhotos } from 'src/utils/library-scope.js';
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
      const done = await sut.applyBatch(user.id, await sut.getPending(user.id, limit));
      if (!done?.items.length) return changed;
      changed.push(...done.items, ...done.videos);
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
    expect(await sut.getPending(user.id, 1)).toHaveLength(1);
    await show(top);
    expect(await sut.getPending(user.id, 1)).toEqual([]);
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

  it('puts back exactly what was there when hiding is undone, for a collection, a creator and every creator', async () => {
    const { sut, user, shelf, item, creator, from, settle, scope, setOwn } = await setup();
    const album = await shelf();
    const mara = await creator();
    const targets = [
      (shown: boolean, undo?: string) => sut.chooseCollection(user.id, album, shown, undo),
      (shown: boolean, undo?: string) => sut.chooseCreator(user.id, mara, shown, undo),
      (shown: boolean, undo?: string) => sut.chooseCreator(user.id, ALL_CREATORS, shown, undo),
    ];
    for (const choose of targets) {
      const [stays, takenOut] = [await item([album]), await item([album])];
      for (const id of [stays, takenOut]) await from(mara, id);
      const { collections, creators } = await choose(true);
      await settle();
      await setOwn(takenOut, Design);
      const { changedAt } = await choose(false);
      await settle();
      expect([await scope(stays), await scope(takenOut)]).toEqual([Design, Design]);

      expect(await choose(true, changedAt)).toMatchObject({ collections, creators });
      await settle();
      expect([await scope(stays), await scope(takenOut)]).toEqual([Both, Design]);
      await choose(false);
      await settle();
    }
  });

  it('brings an item back that was taken out when the collection inside is chosen again', async () => {
    const { shelf, item, show, scope, setOwn } = await setup();
    const top = await shelf();
    const inner = await shelf(top);
    const one = await item([inner]);
    await show(top);
    await setOwn(one, Design);
    await show(inner);
    expect(await scope(one)).toBe(Both);
  });

  it('keeps an item for good that its owner put in the Library by hand', async () => {
    const { shelf, item, settle, show, scope, setOwn } = await setup();
    const top = await shelf();
    const [again, never] = [await item([top]), await item([top])];
    await show(top);
    await setOwn(again, Design);
    await settle();
    await setOwn(again, Both);
    await setOwn(never, Both);
    await show(top, false);
    expect([await scope(again), await scope(never)]).toEqual([Both, Both]);
  });

  it('goes on with the other items when one has a mark it cannot read', async () => {
    const { ctx, shelf, item, show, scope } = await setup();
    const top = await shelf();
    const [odd, plain] = [await item([top]), await item([top])];
    await ctx.newMetadata({ assetId: odd, key: BOARDS_LIBRARY_KEY as never, value: { offAt: 'x' } as never });
    await show(top);
    expect([await scope(odd), await scope(plain)]).toEqual([Design, Both]);
    await show(top, false);
    expect(await scope(plain)).toBe(Design);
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

  it('keeps the video of a Live Photo with its photo, also when the video is in a collection itself', async () => {
    const { shelf, item, show, scope } = await setup();
    const [photos, videos] = [await shelf(), await shelf()];
    const video = await item([videos], { type: AssetType.Video, visibility: AssetVisibility.Hidden });
    await item([photos], { livePhotoVideoId: video });
    await show(videos);
    expect(await scope(video)).toBe(Design);
    await show(photos);
    await show(videos, false);
    expect(await scope(video)).toBe(Both);
  });

  it('checks each batch against the choices as they are then, and one process at a time does it', async () => {
    const { sut, user, shelf, item, scope } = await setup();
    const top = await shelf();
    const ids = [await item([top]), await item([top]), await item([top])];
    const other = await item([await shelf()]);
    await sut.chooseCollection(user.id, top, true);
    const list = await sut.getPending(user.id, 100);
    expect(list.toSorted()).toEqual(ids.toSorted());
    expect(await sut.getPending(user.id, 2)).toHaveLength(2);

    expect(await sut.applyBatch(user.id, [list[0], other])).toEqual({ items: [list[0]], videos: [] });
    const both = await Promise.all([sut.applyBatch(user.id, [list[1]]), sut.applyBatch(user.id, [list[1]])]);
    expect(both.flatMap((done) => done?.items ?? [])).toEqual([list[1]]);

    await sut.chooseCollection(user.id, top, false);
    expect(await sut.applyBatch(user.id, [list[2]])).toEqual({ items: [], videos: [] });
    expect(await scope(list[2])).toBe(Design);
  });

  it('keeps for good what Show Boards albums in Photos covers, and only that', async () => {
    const { user, sut, shelf, item, creator, from, settle, show, scope } = await setup();
    const [top, ann] = [await shelf(), await creator()];
    const [filed, loose] = [await from(ann, await item([top])), await from(ann, await item())];
    await show(top);
    await sut.chooseCreator(user.id, ann, true);
    await settle();
    await db.transaction().execute((tx) => turnOnBoardsInPhotos(tx, user.id));
    await show(top, false);
    await sut.chooseCreator(user.id, ann, false);
    await settle();
    expect([await scope(filed), await scope(loose)]).toEqual([Both, Design]);
  });

  it('keeps an item that is filed in a collection while Show Boards albums in Photos is on', async () => {
    const { ctx, user, sut, shelf, item, creator, from, settle, scope } = await setup();
    await db
      .insertInto('user_metadata')
      .values({ userId: user.id, key: UserMetadataKey.Preferences, value: { boards: { showInPhotos: true } } } as never)
      .execute();
    const ann = await creator();
    const [filed, loose] = [await from(ann, await item()), await from(ann, await item())];
    await sut.chooseCreator(user.id, ann, true);
    await settle();
    await ctx.get(AlbumRepository).addAssetIds(await shelf(), [filed]);
    await sut.chooseCreator(user.id, ann, false);
    await settle();
    expect([await scope(filed), await scope(loose)]).toEqual([Both, Design]);
  });

  it('takes the items of a shown collection out when it is merged into one that is not shown', async () => {
    const { ctx, shelf, item, settle, show, scope } = await setup();
    const [shown, other] = [await shelf(), await shelf()];
    const one = await item([shown]);
    await show(shown);
    await ctx.get(AlbumRepository).addAssetIds(other, [one]);
    await ctx.softDeleteAlbum(shown);
    await settle();
    expect(await scope(one)).toBe(Design);
  });

  it('follows a collection into the trash and back', async () => {
    const { ctx, user, shelf, item, settle, show, scope } = await setup();
    const top = await shelf();
    const one = await item([top]);
    await show(top);
    await ctx.softDeleteAlbum(top);
    await settle();
    expect(await scope(one)).toBe(Design);
    await ctx.get(AlbumRepository).restoreAll(user.id);
    await settle();
    expect(await scope(one)).toBe(Both);
  });

  it('follows a collection that is moved into a shown one, and out again', async () => {
    const { ctx, shelf, item, settle, show, scope } = await setup();
    const [top, moved] = [await shelf(), await shelf()];
    const one = await item([moved]);
    await show(top);
    const move = (to: string | null) =>
      db.transaction().execute((tx) => ctx.get(AlbumRepository).reparentIn(tx, moved, to));
    await move(top);
    await settle();
    expect(await scope(one)).toBe(Both);
    await move(null);
    await settle();
    expect(await scope(one)).toBe(Design);
  });

  it('keeps two choices made at the same time', async () => {
    const { sut, user, shelf } = await setup();
    const ids = [await shelf(), await shelf(), await shelf()];
    await Promise.all(ids.map((id) => sut.chooseCollection(user.id, id, true)));
    expect(Object.keys((await sut.getChoices(user.id)).collections).toSorted()).toEqual(ids.toSorted());
  });

  it('finds only the items that were never searched for faces', async () => {
    const { ctx, shelf, item, show } = await setup();
    const top = await shelf();
    const [fresh, done, outside] = [await item([top]), await item([top]), await item()];
    for (const assetId of [fresh, done, outside]) {
      await ctx.newJobStatus({ assetId, facesRecognizedAt: assetId === done ? new Date() : null });
      await ctx.newAssetFile({ assetId, type: AssetFileType.Preview, path: `/preview/${assetId}` });
    }
    await show(top);
    const options = { queue: QueueName.FaceDetection, fullsizeEnabled: false, videoPolicy: '' };
    const jobs = ctx.get(AssetJobRepository);
    expect(await jobs.getUnfinishedIds(JobName.AssetDetectFaces, options, [fresh, done, outside])).toEqual([fresh]);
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
    await sut.applyBatch(user.id, [asset.id]);
    expect(await next()).toEqual([
      expect.objectContaining({ type: SyncEntityType.AssetV3, data: expect.objectContaining({ id: asset.id }) }),
    ]);

    await sut.chooseCollection(user.id, album.id, false);
    await sut.applyBatch(user.id, [asset.id]);
    expect(await next()).toEqual([
      expect.objectContaining({ type: SyncEntityType.AssetDeleteV2, data: { assetId: asset.id } }),
    ]);
  });

  it('names only the accounts whose choices, collections or items changed', async () => {
    const [mine, theirs, idle] = [await setup(), await setup(), await setup()];
    const top = await mine.shelf();
    const [first, one] = [await theirs.shelf(), await mine.item([top])];
    await mine.sut.chooseCollection(mine.user.id, top, true);
    await theirs.sut.chooseCollection(theirs.user.id, first, true);
    const known = new Set([mine.user.id, theirs.user.id, idle.user.id]);
    const changed = async (since?: Date) => (await mine.sut.getOwners(since)).filter((id) => known.has(id));
    expect((await changed()).toSorted()).toEqual([mine.user.id, theirs.user.id].toSorted());

    const next = async () => {
      await new Promise((resolve) => setTimeout(resolve, 5));
      return mine.sut.getChangeFloor();
    };
    let since = await next();
    expect(await changed(since)).toEqual([]);
    await theirs.item([first]);
    await idle.item([await idle.shelf()]);
    expect(await changed(since)).toEqual([theirs.user.id]);
    since = await next();
    await mine.ctx.get(AlbumRepository).removeAssetIds(top, [one]);
    expect(await changed(since)).toEqual([mine.user.id]);
    since = await next();
    await mine.sut.chooseCollection(mine.user.id, top, false);
    expect(await changed(since)).toEqual([mine.user.id]);
  });

  it('does not move the check past a change that is still being written', async () => {
    const { sut, user, shelf, item } = await setup();
    const top = await shelf();
    const one = await item();
    await sut.chooseCollection(user.id, top, true);
    await new Promise((resolve) => setTimeout(resolve, 5));
    let since!: Date;
    await db.transaction().execute(async (tx) => {
      await tx.insertInto('album_asset').values({ albumId: top, assetId: one }).execute();
      await new Promise((resolve) => setTimeout(resolve, 20));
      since = await sut.getChangeFloor();
    });
    expect(await sut.getOwners(since)).toContain(user.id);
  });
});

describe('the pictures of a cover', () => {
  it('gives the newest first, and never a Locked, trashed, sensitive or hidden one, nor a file', async () => {
    const { ctx, user, shelf, item } = await setup();
    const top = await shelf();
    const file = async (minute: number, extra = {}) => {
      const id = await item([], extra);
      const createdAt = new Date(Date.UTC(2026, 0, 1, 0, minute));
      await db.insertInto('album_asset').values({ albumId: top, assetId: id, createdAt }).execute();
      return id;
    };
    const [middle, newest, oldest] = [await file(2), await file(3), await file(1)];
    await ctx.softDeleteAsset(await file(4));
    const sensitive = await file(5);
    await db.updateTable('asset').set({ is_nsfw: true }).where('id', '=', sensitive).execute();
    await file(6, { visibility: AssetVisibility.Locked });
    await file(7, { visibility: AssetVisibility.Hidden });
    await file(8, { type: AssetType.Other });
    const ruled = await file(9);
    const { tag } = await ctx.newTag({ userId: user.id, value: 'Private' });
    await ctx.newTagAsset({ tagIds: [tag.id], assetIds: [ruled] });
    const value = { privacy: { suppression: { tagIds: [tag.id] } } };
    await db
      .insertInto('user_metadata')
      .values({ userId: user.id, key: UserMetadataKey.Preferences, value } as never)
      .execute();
    const empty = await shelf();

    const albums = ctx.get(AlbumRepository);
    const pictures = await albums.getNewestPictureIds([top, empty], 4);
    expect(pictures).toEqual(new Map([[top, [newest, middle, oldest]]]));
    expect((await albums.getNewestPictureIds([top], 2)).get(top)).toEqual([newest, middle]);
    expect(await albums.getNewestPictureIds([], 4)).toEqual(new Map());
    const coversOf = async (cover: string) =>
      (await albums.getNewestPictureIds([top], 3, undefined, [cover])).get(top);
    expect(await coversOf(oldest)).toEqual([oldest, newest, middle]);
    // One from a collection inside it, and one that may not be shown.
    const deeper = await item([]);
    expect(await coversOf(deeper)).toEqual([deeper, newest, middle]);
    expect(await coversOf(sensitive)).toEqual([newest, middle, oldest]);
  });

  it("leaves out what the viewer's own rules hide, also in somebody else's photo", async () => {
    const mine = await setup();
    const theirs = await setup();
    const shared = await theirs.shelf();
    const [tagged, plain] = [await theirs.item([shared]), await theirs.item([shared])];
    const { tag } = await mine.ctx.newTag({ userId: mine.user.id, value: 'Spiders' });
    await mine.ctx.newTagAsset({ tagIds: [tag.id], assetIds: [tagged] });
    const viewer = { ...emptyHiddenContentFilter(mine.user.id), tagIds: [tag.id], scope: 'visible' as const };
    const sensitive = await theirs.item([shared]);
    await db.updateTable('asset').set({ is_nsfw: true }).where('id', '=', sensitive).execute();
    const albums = mine.ctx.get(AlbumRepository);
    expect(await albums.getNewestPictureIds([shared], 4, viewer)).toEqual(new Map([[shared, [plain]]]));
  });

  it('never gives an item of a Locked album, not even one that is not locked itself yet', async () => {
    const { ctx, shelf, item } = await setup();
    const [locked, plain] = [await shelf(undefined, { isLocked: true }), await shelf()];
    await item([locked]);
    await item([locked, plain]);
    const open = await item([plain]);
    expect(await ctx.get(AlbumRepository).getNewestPictureIds([locked, plain], 4)).toEqual(new Map([[plain, [open]]]));
  });
});
