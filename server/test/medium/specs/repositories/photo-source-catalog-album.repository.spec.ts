import { Kysely } from 'kysely';
import { randomBytes } from 'node:crypto';
import { AlbumKind, AlbumUserRole, SharedLinkType } from 'src/enum.js';
import { LoggingRepository } from 'src/repositories/logging.repository.js';
import { PhotoSourceRepository } from 'src/repositories/photo-source.repository.js';
import { DB } from 'src/schema/index.js';
import { BaseService } from 'src/services/base.service.js';
import { newMediumService } from 'test/medium.factory.js';
import { getKyselyDB } from 'test/utils.js';

let db: Kysely<DB>;

beforeAll(async () => {
  db = await getKyselyDB();
});

/** FL-2039: a catalog collection never fills an album of the same name that somebody else sees. */
describe(PhotoSourceRepository.prototype.findCatalogAlbum.name, () => {
  const setup = async () => {
    const { ctx } = newMediumService(BaseService, { database: db, real: [], mock: [LoggingRepository] });
    const { user: owner } = await ctx.newUser();
    const { album } = await ctx.newAlbum({ ownerId: owner.id, albumName: 'Family' });
    const find = () => new PhotoSourceRepository(db).findCatalogAlbum(owner.id, 'Family', null, true);
    return { ctx, owner, album, find };
  };

  it('reuses an album only its owner sees', async () => {
    const { album, find } = await setup();
    await expect(find()).resolves.toEqual({ id: album.id });
  });

  it('leaves an album with another member alone', async () => {
    const { ctx, album, find } = await setup();
    const { user: friend } = await ctx.newUser();
    await ctx.newAlbumUser({ albumId: album.id, userId: friend.id, role: AlbumUserRole.Viewer });
    await expect(find()).resolves.toBeUndefined();
  });

  it('leaves an album with a shared link alone', async () => {
    const { owner, album, find } = await setup();
    await db
      .insertInto('shared_link')
      .values({
        userId: owner.id,
        key: randomBytes(50),
        type: SharedLinkType.Album,
        albumId: album.id,
        allowUpload: false,
      })
      .execute();
    await expect(find()).resolves.toBeUndefined();
  });

  it('leaves an album chosen for a partner alone', async () => {
    const { ctx, owner, album, find } = await setup();
    const { user: partner } = await ctx.newUser();
    await ctx.newPartner({ sharedById: owner.id, sharedWithId: partner.id });
    await db
      .insertInto('partner_scope')
      .values({ sharedById: owner.id, sharedWithId: partner.id, albumIds: [album.id] })
      .execute();
    await expect(find()).resolves.toBeUndefined();
  });

  it('leaves an album that is in a shared space alone, and takes a private one of the same name', async () => {
    const { ctx, owner, album, find } = await setup();
    const { album: space } = await ctx.newAlbum({ ownerId: owner.id, kind: AlbumKind.Space });
    await db.insertInto('shared_space_album').values({ albumId: space.id, linkedAlbumId: album.id }).execute();
    await expect(find()).resolves.toBeUndefined();

    const { album: own } = await ctx.newAlbum({ ownerId: owner.id, albumName: 'Family' });
    await expect(find()).resolves.toEqual({ id: own.id });
  });
});
