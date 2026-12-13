import { UnauthorizedException } from '@nestjs/common';
import { Kysely, sql } from 'kysely';
import { LibraryItemSearchDto } from 'src/dtos/library-search.dto.js';
import { TrashBookmarkFilter, TrashItemSort } from 'src/dtos/trash.dto.js';
import { AlbumUserRole, AssetStatus, AssetType, LibraryScope, Permission } from 'src/enum.js';
import { AccessRepository } from 'src/repositories/access.repository.js';
import { AlbumRepository } from 'src/repositories/album.repository.js';
import { ApiKeyRepository } from 'src/repositories/api-key.repository.js';
import { BookmarkRepository } from 'src/repositories/bookmark.repository.js';
import { ConfigRepository } from 'src/repositories/config.repository.js';
import { CryptoRepository } from 'src/repositories/crypto.repository.js';
import { EventRepository } from 'src/repositories/event.repository.js';
import { JobRepository } from 'src/repositories/job.repository.js';
import { LoggingRepository } from 'src/repositories/logging.repository.js';
import { SystemMetadataRepository } from 'src/repositories/system-metadata.repository.js';
import { TagRepository } from 'src/repositories/tag.repository.js';
import { TrashRepository } from 'src/repositories/trash.repository.js';
import { UserRepository } from 'src/repositories/user.repository.js';
import { WebsocketRepository } from 'src/repositories/websocket.repository.js';
import { DB } from 'src/schema/index.js';
import { ApiKeyService } from 'src/services/api-key.service.js';
import { AuthService } from 'src/services/auth.service.js';
import { BaseService } from 'src/services/base.service.js';
import { BookmarkService } from 'src/services/bookmark.service.js';
import { TrashService } from 'src/services/trash.service.js';
import { TrashReviewAction } from 'src/utils/trash-review.js';
import { newMediumService } from 'test/medium.factory.js';
import { factory } from 'test/small.factory.js';
import { getActiveForkKyselyDB } from 'test/utils.js';

/**
 * Boards items end to end (FL-634): trash, restore and delete keep what the user organised, and a
 * revoked browser-extension key stops at once.
 */
let db: Kysely<DB>;
beforeAll(async () => {
  db = await getActiveForkKyselyDB();
});
afterAll(async () => {
  await db?.destroy();
});

const setup = () => newMediumService(BaseService, { database: db, real: [], mock: [LoggingRepository] }).ctx;
const trashService = () => {
  const { sut, ctx } = newMediumService(TrashService, {
    database: db,
    real: [AccessRepository, ConfigRepository, SystemMetadataRepository, TrashRepository],
    mock: [EventRepository, JobRepository, LoggingRepository],
  });
  ctx.getMock(EventRepository).emit.mockResolvedValue();
  return sut;
};
const scope = (id: string) => ({ userIds: [id], lockedOwnerId: '', viewingUserId: id });
const ALL = { assets: true, bookmarks: true };
const boards = (extra: Record<string, unknown> = {}) =>
  LibraryItemSearchDto.schema.parse({ filter: { libraryScope: 'design' }, ...extra });
const found = async (user: { id: string }, request = boards()) =>
  (await new BookmarkRepository(db).searchLibrary({ user } as never, request, scope(user.id), ALL)).candidates
    .map(({ id }) => id)
    .toSorted();

describe('Boards items through trash, restore and delete', () => {
  it('drops a trashed Design file from Boards search and restores it with its collections, tags, rating and note', async () => {
    const ctx = setup();
    const { user } = await ctx.newUser();
    const auth = factory.auth({ user });
    const { asset } = await ctx.newAsset({ ownerId: user.id, libraryScope: LibraryScope.Design });
    await ctx.newExif({ assetId: asset.id, rating: 4, description: 'Use for the spring mailer' });
    const { album } = await ctx.newAlbum({ ownerId: user.id, libraryScope: LibraryScope.Design }, [asset.id]);
    const { tag } = await ctx.newTag({ userId: user.id, value: 'Packaging' });
    await ctx.newTagAsset({ tagIds: [tag.id], assetIds: [asset.id] });
    const inCollection = boards({ filter: { libraryScope: 'design', albumIds: { any: [album.id] } } });
    const byNote = boards({ query: 'spring mailer' });
    expect(await found(user, inCollection)).toEqual([asset.id]);

    const sut = trashService();
    const review = await sut.review(auth, { action: TrashReviewAction.Trash, ids: [asset.id] });
    await expect(
      sut.apply(auth, { action: TrashReviewAction.Trash, ids: [asset.id], token: review.token }),
    ).resolves.toEqual({ count: 1 });
    expect(await found(user)).toEqual([]);
    expect(await found(user, inCollection)).toEqual([]);
    expect(await found(user, byNote)).toEqual([]);

    await expect(sut.restoreAssets(auth, { ids: [asset.id] })).resolves.toEqual({ count: 1 });
    expect(await found(user)).toEqual([asset.id]);
    expect(await found(user, inCollection)).toEqual([asset.id]);
    expect(await found(user, byNote)).toEqual([asset.id]);
    await expect(
      db
        .selectFrom('asset')
        .innerJoin('asset_exif', 'asset_exif.assetId', 'asset.id')
        .select(['asset.status', 'asset.deletedAt', 'asset_exif.rating', 'asset_exif.description'])
        .where('asset.id', '=', asset.id)
        .executeTakeFirstOrThrow(),
    ).resolves.toEqual({
      status: AssetStatus.Active,
      deletedAt: null,
      rating: 4,
      description: 'Use for the spring mailer',
    });
    await expect(db.selectFrom('tag_asset').select('tagId').where('assetId', '=', asset.id).execute()).resolves.toEqual(
      [{ tagId: tag.id }],
    );
  });

  it('drops a trashed saved link from Boards search and restores it with its collections, tags, rating and note', async () => {
    const ctx = setup();
    const { user } = await ctx.newUser();
    const auth = factory.auth({ user });
    const repo = new BookmarkRepository(db);
    const service = new BookmarkService(repo, new AccessRepository(db));
    const { album } = await ctx.newAlbum({ ownerId: user.id, libraryScope: LibraryScope.Design });
    const tag = await new TagRepository(db, LoggingRepository.create()).create({ userId: user.id, value: 'Type' });
    const link = await repo.create(user.id, {
      url: 'https://example.org/specimen',
      title: 'Type specimen',
      note: 'Licence before use',
      libraryScope: LibraryScope.Design,
    });
    await repo.addToAlbum(auth, album.id, [link.id]);
    await service.setTags(auth, link.id, [tag.id]);
    await service.update(auth, link.id, { rating: 5 });
    const inCollection = boards({ filter: { libraryScope: 'design', albumIds: { any: [album.id] } } });
    const byNote = boards({ query: 'Licence before use' });
    expect(await found(user, inCollection)).toEqual([link.id]);

    await service.trash(auth, link.id);
    expect(await found(user)).toEqual([]);
    expect(await found(user, inCollection)).toEqual([]);
    expect(await found(user, byNote)).toEqual([]);
    await expect(service.get(auth, link.id)).rejects.toThrow();

    await service.restore(auth, link.id);
    expect(await found(user)).toEqual([link.id]);
    expect(await found(user, inCollection)).toEqual([link.id]);
    expect(await found(user, byNote)).toEqual([link.id]);
    await expect(service.get(auth, link.id)).resolves.toMatchObject({
      note: 'Licence before use',
      rating: 5,
      deletedAt: null,
    });
    await expect(service.getTags(auth, link.id)).resolves.toEqual({ ids: [tag.id] });
    expect((await service.getForAlbum(auth, album.id)).map(({ id }) => id)).toEqual([link.id]);
  });

  it('keeps a deleted collection’s files and links in the library and moves its collections up a level', async () => {
    const ctx = setup();
    const { user } = await ctx.newUser();
    const auth = factory.auth({ user });
    const albums = ctx.get(AlbumRepository);
    const repo = new BookmarkRepository(db);
    const { album: parent } = await ctx.newAlbum({ ownerId: user.id, libraryScope: LibraryScope.Design });
    const { asset } = await ctx.newAsset({ ownerId: user.id, libraryScope: LibraryScope.Design });
    const { album: doomed } = await ctx.newAlbum({ ownerId: user.id, libraryScope: LibraryScope.Design }, [asset.id]);
    const { album: child } = await ctx.newAlbum({ ownerId: user.id, libraryScope: LibraryScope.Design });
    await albums.reparent(doomed.id, parent.id);
    await albums.reparent(child.id, doomed.id);
    const link = await repo.create(user.id, {
      url: 'https://example.org/moodboard',
      title: 'Moodboard',
      libraryScope: LibraryScope.Design,
    });
    await repo.addToAlbum(auth, doomed.id, [link.id]);
    await repo.addToAlbum(auth, child.id, [link.id]);

    await albums.delete(doomed.id);

    expect(await found(user)).toEqual([asset.id, link.id].toSorted());
    await expect(
      db.selectFrom('asset').select(['status', 'deletedAt']).where('id', '=', asset.id).executeTakeFirstOrThrow(),
    ).resolves.toEqual({ status: AssetStatus.Active, deletedAt: null });
    await expect(
      db.selectFrom('bookmark').select('deletedAt').where('id', '=', link.id).executeTakeFirstOrThrow(),
    ).resolves.toEqual({ deletedAt: null });
    await expect(
      db.selectFrom('album').select('parentId').where('id', '=', child.id).executeTakeFirstOrThrow(),
    ).resolves.toEqual({ parentId: parent.id });
    // the collection that moved up keeps what was filed in it
    expect(await found(user, boards({ filter: { libraryScope: 'design', albumIds: { any: [child.id] } } }))).toEqual([
      link.id,
    ]);
  });

  it('leaves the picture intact when a saved link whose picture is its preview is deleted', async () => {
    const ctx = setup();
    const { user } = await ctx.newUser();
    const auth = factory.auth({ user });
    const repo = new BookmarkRepository(db);
    const service = new BookmarkService(repo, new AccessRepository(db));
    const { asset: picture } = await ctx.newAsset({ ownerId: user.id, libraryScope: LibraryScope.Design });
    const link = await repo.create(user.id, {
      url: 'https://example.org/board',
      title: 'Board',
      previewAssetId: picture.id,
      libraryScope: LibraryScope.Design,
    });

    await service.trash(auth, link.id);

    await expect(
      db.selectFrom('asset').select(['status', 'deletedAt']).where('id', '=', picture.id).executeTakeFirstOrThrow(),
    ).resolves.toEqual({ status: AssetStatus.Active, deletedAt: null });
    await service.restore(auth, link.id);
    await expect(service.get(auth, link.id)).resolves.toMatchObject({ previewAssetId: picture.id });
  });

  it('does not leak another owner’s link notes through a saved search or a shared collection after a restore', async () => {
    const ctx = setup();
    const owner = await ctx.newUser();
    const viewer = await ctx.newUser();
    const ownerAuth = factory.auth({ user: owner.user });
    const viewerAuth = factory.auth({ user: viewer.user });
    const repo = new BookmarkRepository(db);
    const service = new BookmarkService(repo, new AccessRepository(db));
    const { album } = await ctx.newAlbum({ ownerId: owner.user.id, libraryScope: LibraryScope.Design });
    await ctx.newAlbumUser({ albumId: album.id, userId: viewer.user.id, role: AlbumUserRole.Viewer });
    const link = await repo.create(owner.user.id, {
      url: 'https://example.org/reference',
      title: 'Public reference',
      note: 'private-project',
      libraryScope: LibraryScope.Design,
    });
    await repo.addToAlbum(ownerAuth, album.id, [link.id]);
    await service.update(ownerAuth, link.id, { rating: 3 });
    await service.trash(ownerAuth, link.id);
    await service.restore(ownerAuth, link.id);

    // a smart collection is a saved Boards search: run it as each account
    const smart = (query: string) =>
      boards({ query, filter: { libraryScope: 'design', albumIds: { any: [album.id] } } });
    expect(await found(owner.user, smart('private-project'))).toEqual([link.id]);
    expect(await found(viewer.user, smart('private-project'))).toEqual([]);
    expect(await found(viewer.user, smart('Public reference'))).toEqual([link.id]);
    expect(await found(viewer.user, boards({ query: 'private-project' }))).toEqual([]);

    const [shared] = await service.getForAlbum(viewerAuth, album.id);
    expect(shared).toMatchObject({ id: link.id, note: null, rating: null });
    const [listed] = await service.getForSearch(viewerAuth, smart('Public reference'), [link.id]);
    expect(listed).toMatchObject({ id: link.id, note: null, rating: null });
    await expect(service.get(viewerAuth, link.id)).rejects.toThrow();
    await expect(service.get(ownerAuth, link.id)).resolves.toMatchObject({ note: 'private-project', rating: 3 });
  });
});

describe('revoking the browser-extension key', () => {
  it('makes capture and catalog calls fail with 401 at once', async () => {
    const authCtx = newMediumService(AuthService, {
      database: db,
      real: [
        AccessRepository,
        ApiKeyRepository,
        ConfigRepository,
        CryptoRepository,
        SystemMetadataRepository,
        UserRepository,
      ],
      mock: [LoggingRepository, EventRepository],
    });
    const keys = newMediumService(ApiKeyService, {
      database: db,
      real: [ApiKeyRepository, CryptoRepository, SystemMetadataRepository],
      mock: [LoggingRepository, WebsocketRepository],
    }).sut;
    const { user } = await authCtx.ctx.newUser();
    const auth = factory.auth({ user });
    const { secret, apiKey } = await keys.create(auth, {
      name: 'Frameleaf browser extension',
      permissions: [Permission.CaptureCreate, Permission.CaptureCatalogRead],
    });
    const call = (permission: Permission) =>
      authCtx.sut.authenticate({
        headers: { 'x-api-key': secret },
        queryParams: {},
        metadata: { adminRoute: false, sharedLinkRoute: false, uri: '/api/capture', permission },
      });
    await expect(call(Permission.CaptureCatalogRead)).resolves.toMatchObject({ user: { id: user.id } });
    await expect(call(Permission.CaptureCreate)).resolves.toMatchObject({ apiKey: { id: apiKey.id } });

    await keys.delete(auth, apiKey.id);

    for (const permission of [Permission.CaptureCatalogRead, Permission.CaptureCreate]) {
      const failure = await call(permission).catch((error: unknown) => error);
      expect(failure).toBeInstanceOf(UnauthorizedException);
      expect((failure as UnauthorizedException).getStatus()).toBe(401);
    }
  });
});

/** FL-2026: saved links in the Trash beside photos and videos. Deleting one for good cannot be undone. */
describe('saved links in the Trash', () => {
  const DAY = 86_400_000;
  const ago = (days: number) => new Date(Date.now() - days * DAY);
  const newLink = (ownerId: string, values: Record<string, unknown> = {}) =>
    db
      .insertInto('bookmark')
      .values({ ownerId, url: 'https://example.org/page', title: 'Quiet cabins', ...values })
      .returningAll()
      .executeTakeFirstOrThrow();
  const linkOf = (id: string) => db.selectFrom('bookmark').selectAll().where('id', '=', id).executeTakeFirst();
  const statusOf = (id: string) => db.selectFrom('asset').select('status').where('id', '=', id).executeTakeFirst();
  const keyAuth = (user: { id: string }, permissions: Permission[]) =>
    ({ ...factory.auth({ user }), session: undefined, apiKey: { id: factory.uuid(), permissions } }) as never;
  const run = async (
    auth: ReturnType<typeof factory.auth>,
    dto: { action: TrashReviewAction; ids?: string[]; bookmarkIds?: string[]; includeBookmarks?: boolean },
  ) => {
    const sut = trashService();
    const { token } = await sut.review(auth, dto);
    return sut.apply(auth, { ...dto, token });
  };

  it('lists, filters, searches and counts them beside photos, only when asked', async () => {
    const ctx = setup();
    const { user } = await ctx.newUser();
    const { user: other } = await ctx.newUser();
    const auth = factory.auth({ user });
    const { asset } = await ctx.newAsset({
      ownerId: user.id,
      originalFileName: 'Lake.jpg',
      status: AssetStatus.Trashed,
      deletedAt: ago(5),
    });
    const soon = await newLink(user.id, { title: 'Alder shelves', deletedAt: ago(28) });
    const untitled = await newLink(user.id, { title: ' ', url: 'https://lookbook.example/a', deletedAt: ago(1) });
    const live = await newLink(user.id, { title: 'Not trashed' });
    const theirs = await newLink(other.id, { title: 'Alder of theirs', deletedAt: ago(2) });
    const { album } = await ctx.newAlbum({
      ownerId: user.id,
      albumName: 'Warm outdoors',
      libraryScope: LibraryScope.Design,
    });
    await db.insertInto('album_bookmark').values({ albumId: album.id, bookmarkId: soon.id }).execute();
    const sut = trashService();
    const list = async (dto: Record<string, unknown> = {}) => {
      const page = await sut.getItems(auth, { page: 1, size: 200, sort: TrashItemSort.Soonest, ...dto } as never);
      return { ids: page.items.map(({ id }) => id), total: page.total, page };
    };

    await expect(list()).resolves.toMatchObject({ ids: [asset.id], total: 1 });
    const everything = await list({ bookmarks: TrashBookmarkFilter.Include });
    expect(everything).toMatchObject({ ids: [soon.id, asset.id, untitled.id], total: 3 });
    expect(everything.page.items[0]).toMatchObject({
      originalFileName: 'Alder shelves',
      type: AssetType.Other,
      fileSizeInByte: null,
      isOffline: false,
      bookmark: { url: soon.url, previewAssetId: null, albumNames: ['Warm outdoors'] },
    });
    expect(everything.page.items[1].bookmark).toBeUndefined();
    expect(everything.page.items[2].originalFileName).toBe('https://lookbook.example/a');

    const only = { bookmarks: TrashBookmarkFilter.Only };
    await expect(list(only)).resolves.toMatchObject({ ids: [soon.id, untitled.id], total: 2 });
    await expect(list({ ...only, query: 'alder' })).resolves.toMatchObject({ ids: [soon.id], total: 1 });
    await expect(list({ ...only, query: 'LOOKBOOK' })).resolves.toMatchObject({ ids: [untitled.id] });
    await expect(list({ bookmarks: TrashBookmarkFilter.Include, type: AssetType.Image })).resolves.toMatchObject({
      ids: [asset.id],
    });
    await expect(list({ bookmarks: TrashBookmarkFilter.Include, goingWithinDays: 7 })).resolves.toMatchObject({
      ids: [soon.id],
    });
    for (const sort of Object.values(TrashItemSort)) {
      const sorted = await list({ bookmarks: TrashBookmarkFilter.Include, sort });
      const paged = [];
      for (const page of [1, 2, 3]) {
        paged.push(...(await list({ bookmarks: TrashBookmarkFilter.Include, sort, page, size: 1 })).ids);
      }
      expect(paged).toEqual(sorted.ids);
      expect(new Set(paged)).toEqual(new Set([soon.id, asset.id, untitled.id]));
    }

    await expect(sut.getSummary(auth)).resolves.toMatchObject({ count: 1, bookmarks: { count: 2 } });
    await expect(linkOf(live.id)).resolves.toBeDefined();
    await expect(linkOf(theirs.id)).resolves.toBeDefined();
  });

  it('restores a link with its collections, tags, note and rating, and Undo puts it back', async () => {
    const ctx = setup();
    const { user } = await ctx.newUser();
    const auth = factory.auth({ user });
    const link = await newLink(user.id, { note: 'For the porch', rating: 4, deletedAt: ago(3) });
    const { album } = await ctx.newAlbum({ ownerId: user.id, libraryScope: LibraryScope.Design });
    const { tag } = await ctx.newTag({ userId: user.id, value: `Cabins-${link.id}` });
    await db.insertInto('album_bookmark').values({ albumId: album.id, bookmarkId: link.id }).execute();
    await db.insertInto('bookmark_tag').values({ bookmarkId: link.id, tagId: tag.id }).execute();

    await expect(run(auth, { action: TrashReviewAction.Restore, bookmarkIds: [link.id] })).resolves.toEqual({
      count: 1,
    });
    await expect(linkOf(link.id)).resolves.toMatchObject({ deletedAt: null, note: 'For the porch', rating: 4 });
    const kept = async () => [
      await db.selectFrom('album_bookmark').select('albumId').where('bookmarkId', '=', link.id).execute(),
      await db.selectFrom('bookmark_tag').select('tagId').where('bookmarkId', '=', link.id).execute(),
    ];
    await expect(kept()).resolves.toEqual([[{ albumId: album.id }], [{ tagId: tag.id }]]);

    await expect(run(auth, { action: TrashReviewAction.Trash, bookmarkIds: [link.id] })).resolves.toEqual({ count: 1 });
    expect((await linkOf(link.id))?.deletedAt).toBeInstanceOf(Date);
    await expect(kept()).resolves.toEqual([[{ albumId: album.id }], [{ tagId: tag.id }]]);
  });

  it('permanently deletes only the chosen links that are in the trash', async () => {
    const ctx = setup();
    const { user } = await ctx.newUser();
    const auth = factory.auth({ user });
    const chosen = await newLink(user.id, { deletedAt: ago(1) });
    const left = await newLink(user.id, { deletedAt: ago(1) });
    const live = await newLink(user.id);
    const sut = trashService();

    await expect(
      sut.review(auth, { action: TrashReviewAction.Delete, bookmarkIds: [chosen.id, live.id] }),
    ).rejects.toThrow('no longer');
    await expect(run(auth, { action: TrashReviewAction.Delete, bookmarkIds: [chosen.id] })).resolves.toEqual({
      count: 1,
    });
    await expect(linkOf(chosen.id)).resolves.toBeUndefined();
    await expect(linkOf(left.id)).resolves.toBeDefined();
    await expect(linkOf(live.id)).resolves.toBeDefined();
  });

  it('never shows, restores or deletes another person’s links, an administrator included', async () => {
    const ctx = setup();
    const { user: owner } = await ctx.newUser();
    const { user: admin } = await ctx.newUser({ isAdmin: true });
    const auth = factory.auth({ user: { id: admin.id, isAdmin: true } });
    const link = await newLink(owner.id, { deletedAt: ago(1) });
    const live = await newLink(owner.id);
    const mine = await newLink(admin.id, { deletedAt: ago(1) });
    const sut = trashService();

    for (const action of [TrashReviewAction.Restore, TrashReviewAction.Delete]) {
      await expect(sut.review(auth, { action, bookmarkIds: [link.id] })).rejects.toThrow('no longer');
      await expect(sut.review(auth, { action, bookmarkIds: [mine.id, link.id] })).rejects.toThrow('no longer');
      await expect(sut.apply(auth, { action, bookmarkIds: [link.id], token: 'a'.repeat(64) })).rejects.toThrow();
    }
    await expect(sut.review(auth, { action: TrashReviewAction.Trash, bookmarkIds: [live.id] })).rejects.toThrow(
      'no longer',
    );
    await expect(run(auth, { action: TrashReviewAction.Empty, includeBookmarks: true })).resolves.toEqual({ count: 1 });
    await expect(linkOf(mine.id)).resolves.toBeUndefined();
    await expect(linkOf(link.id)).resolves.toMatchObject({ ownerId: owner.id });
    expect((await linkOf(live.id))?.deletedAt).toBeNull();
  });

  it('empties and restores everything with the links only when the client says it shows them', async () => {
    const ctx = setup();
    const { user } = await ctx.newUser();
    const auth = factory.auth({ user });
    const newPhoto = () => ctx.newAsset({ ownerId: user.id, status: AssetStatus.Trashed, deletedAt: ago(1) });
    const { asset: first } = await newPhoto();
    const link = await newLink(user.id, { deletedAt: ago(1) });
    const live = await newLink(user.id);

    await expect(run(auth, { action: TrashReviewAction.RestoreAll })).resolves.toEqual({ count: 1 });
    expect((await linkOf(link.id))?.deletedAt).toBeInstanceOf(Date);
    await run(auth, { action: TrashReviewAction.Trash, ids: [first.id] });
    await expect(run(auth, { action: TrashReviewAction.RestoreAll, includeBookmarks: true })).resolves.toEqual({
      count: 2,
    });
    expect((await linkOf(link.id))?.deletedAt).toBeNull();

    await run(auth, { action: TrashReviewAction.Trash, ids: [first.id], bookmarkIds: [link.id] });
    await expect(run(auth, { action: TrashReviewAction.Empty })).resolves.toEqual({ count: 1 });
    await expect(linkOf(link.id)).resolves.toBeDefined();
    const { asset: second } = await newPhoto();
    const sut = trashService();
    const review = await sut.review(auth, { action: TrashReviewAction.Empty, includeBookmarks: true });
    expect(review).toMatchObject({ count: 2, bookmarkCount: 1 });
    expect(review.names).toContain('Quiet cabins');
    await expect(
      sut.apply(auth, { action: TrashReviewAction.Empty, includeBookmarks: true, token: review.token }),
    ).resolves.toEqual({ count: 2 });
    await expect(linkOf(link.id)).resolves.toBeUndefined();
    await expect(statusOf(second.id)).resolves.toEqual({ status: AssetStatus.Deleted });
    await expect(linkOf(live.id)).resolves.toBeDefined();
  });

  it('changes nothing when a link changed after the review, or the review left links out', async () => {
    const ctx = setup();
    const { user } = await ctx.newUser();
    const auth = factory.auth({ user });
    const { asset } = await ctx.newAsset({ ownerId: user.id, status: AssetStatus.Trashed, deletedAt: ago(1) });
    const link = await newLink(user.id, { deletedAt: ago(1) });
    const sut = trashService();
    const everything = { action: TrashReviewAction.Empty, includeBookmarks: true };
    const withLinks = await sut.review(auth, everything);
    const without = await sut.review(auth, { action: TrashReviewAction.Empty });

    await expect(sut.apply(auth, { ...everything, token: without.token })).rejects.toThrow('changed');
    await expect(sut.apply(auth, { action: TrashReviewAction.Empty, token: withLinks.token })).rejects.toThrow(
      'changed',
    );
    await newLink(user.id, { deletedAt: ago(1) });
    await expect(sut.apply(auth, { ...everything, token: withLinks.token })).rejects.toThrow('changed');
    await expect(linkOf(link.id)).resolves.toBeDefined();
    await expect(statusOf(asset.id)).resolves.toEqual({ status: AssetStatus.Trashed });
  });

  it('keeps Locked links out of an ordinary session and of what it empties', async () => {
    const ctx = setup();
    const { user } = await ctx.newUser();
    const auth = factory.auth({ user });
    const elevated = factory.auth({ user, session: { hasElevatedPermission: true } });
    const locked = await newLink(user.id, { isLocked: true, deletedAt: ago(1) });
    const open = await newLink(user.id, { deletedAt: ago(1) });
    const sut = trashService();

    await expect(sut.getSummary(auth)).resolves.toMatchObject({ bookmarks: { count: 1 } });
    await expect(sut.getSummary(elevated)).resolves.toMatchObject({ bookmarks: { count: 2 } });
    await expect(sut.review(auth, { action: TrashReviewAction.Delete, bookmarkIds: [locked.id] })).rejects.toThrow();
    await run(auth, { action: TrashReviewAction.Empty, includeBookmarks: true });
    await expect(linkOf(open.id)).resolves.toBeUndefined();
    await expect(linkOf(locked.id)).resolves.toBeDefined();
  });

  it('asks an API key for the bookmark permissions as well', async () => {
    const ctx = setup();
    const { user } = await ctx.newUser();
    const link = await newLink(user.id, { deletedAt: ago(1) });
    const sut = trashService();
    const assetsOnly = keyAuth(user, [Permission.AssetRead, Permission.AssetDelete]);
    const query = { page: 1, sort: TrashItemSort.Recent, bookmarks: TrashBookmarkFilter.Only };

    await expect(sut.getItems(assetsOnly, query as never)).rejects.toThrow('bookmark.read');
    expect((await sut.getSummary(assetsOnly)).bookmarks).toBeUndefined();
    await expect(sut.review(assetsOnly, { action: TrashReviewAction.Delete, bookmarkIds: [link.id] })).rejects.toThrow(
      'bookmark.delete',
    );
    await expect(sut.review(assetsOnly, { action: TrashReviewAction.Empty, includeBookmarks: true })).rejects.toThrow(
      'bookmark.delete',
    );
    await expect(
      sut.review(keyAuth(user, [Permission.AssetDelete, Permission.BookmarkUpdate]), {
        action: TrashReviewAction.Restore,
        bookmarkIds: [link.id],
      }),
    ).resolves.toMatchObject({ count: 1 });
  });

  it('starts the days of links trashed before this release once, so none goes before it was seen', async () => {
    const ctx = setup();
    const { user } = await ctx.newUser();
    const trash = new TrashRepository(db);
    await sql`delete from system_metadata where key = 'bookmark-trash-clock'`.execute(db);
    const old = await newLink(user.id, { deletedAt: ago(200) });
    const live = await newLink(user.id);

    await trash.deleteExpiredBookmarks(ago(30));
    expect((await linkOf(old.id))!.deletedAt!.getTime()).toBeGreaterThan(ago(1).getTime());
    expect((await linkOf(live.id))?.deletedAt).toBeNull();

    // only once: from then on a link keeps the day it was trashed
    const later = await newLink(user.id, { deletedAt: ago(10) });
    await trash.startBookmarkClock();
    await expect(linkOf(later.id)).resolves.toMatchObject({ deletedAt: later.deletedAt });
  });

  it('cleans out only links trashed before the cutoff, whoever owns them', async () => {
    const ctx = setup();
    const { user } = await ctx.newUser();
    const { user: other } = await ctx.newUser();
    const trash = new TrashRepository(db);
    await trash.startBookmarkClock();
    const cutoff = ago(30);
    const expired = await newLink(user.id, { deletedAt: new Date(cutoff.getTime() - 1000) });
    const theirs = await newLink(other.id, { deletedAt: ago(40), isLocked: true });
    const recent = await newLink(user.id, { deletedAt: new Date(cutoff.getTime() + 1000) });
    const live = await newLink(user.id, { createdAt: ago(400) });

    const due = await trash.countTrashedBefore(cutoff);
    expect(due).toBeGreaterThanOrEqual(2);
    const everyone = await trash.getEveryone(cutoff);
    expect(everyone.find(({ userId }) => userId === user.id)).toMatchObject({ count: 2, older: 1 });

    await trash.deleteExpiredBookmarks(cutoff);
    await expect(linkOf(expired.id)).resolves.toBeUndefined();
    await expect(linkOf(theirs.id)).resolves.toBeUndefined();
    await expect(linkOf(recent.id)).resolves.toBeDefined();
    await expect(linkOf(live.id)).resolves.toBeDefined();
    await expect(trash.deleteExpiredBookmarks(cutoff)).resolves.toEqual({ count: 0, pictureIds: [] });
  });

  it('removes the picture Save a link made, and never a photo a link only points at', async () => {
    const ctx = setup();
    const { user } = await ctx.newUser();
    const picture = async (originalFileName: string, values: Record<string, unknown> = {}) => {
      const { asset } = await ctx.newAsset({
        ownerId: user.id,
        originalFileName,
        libraryScope: LibraryScope.Design,
        ...values,
      });
      return asset.id;
    };
    const card = 'example.org-preview.jpg';
    const own = await picture(card);
    const photo = await picture('IMG_3156.jpg');
    const personal = await picture(card, { libraryScope: LibraryScope.Personal });
    const favorite = await picture(card, { isFavorite: true });
    const filed = await picture(card);
    await ctx.newAlbum({ ownerId: user.id, libraryScope: LibraryScope.Design }, [filed]);
    const rated = await picture(card);
    await ctx.newExif({ assetId: rated, rating: 5 });
    const shared = await picture(card);
    await newLink(user.id, { previewAssetId: shared });
    const kept = [photo, personal, favorite, filed, rated, shared];
    const links = [];
    for (const previewAssetId of [own, ...kept]) {
      links.push((await newLink(user.id, { previewAssetId, deletedAt: ago(1) })).id);
    }

    await expect(
      run(factory.auth({ user }), { action: TrashReviewAction.Delete, bookmarkIds: links }),
    ).resolves.toEqual({
      count: links.length,
    });
    await expect(statusOf(own)).resolves.toEqual({ status: AssetStatus.Deleted });
    for (const id of kept) {
      await expect(statusOf(id)).resolves.toEqual({ status: AssetStatus.Active });
    }
  });
});
