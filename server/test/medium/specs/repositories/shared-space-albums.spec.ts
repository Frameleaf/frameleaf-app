import { Kysely } from 'kysely';
import { AlbumKind, AlbumUserRole } from 'src/enum.js';
import { AccessRepository } from 'src/repositories/access.repository.js';
import { AlbumUserRepository } from 'src/repositories/album-user.repository.js';
import { AlbumRepository } from 'src/repositories/album.repository.js';
import { LoggingRepository } from 'src/repositories/logging.repository.js';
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

const { Editor, Owner, Viewer } = AlbumUserRole;

/** A space of `host` with `owner` and `friend` in it, and the owner's own trip > { day > evening }. */
const setup = async () => {
  const { ctx } = newMediumService(BaseService, { database, real: [], mock: [LoggingRepository] });
  const albums = ctx.get(AlbumRepository);
  const members = ctx.get(AlbumUserRepository);
  const { user: host } = await ctx.newUser();
  const { user: owner } = await ctx.newUser();
  const { user: friend } = await ctx.newUser();
  const { user: late } = await ctx.newUser();
  const create = async (albumName: string, parentId: string | null, kind = AlbumKind.Album, ownerId = owner.id) => {
    const { id } = await albums.create({ albumName, parentId, kind }, [], [{ userId: ownerId, role: Owner }], ownerId);
    return id;
  };
  const space = await create('space', null, AlbumKind.Space, host.id);
  await ctx.newAlbumUser({ albumId: space, userId: owner.id, role: Editor });
  await ctx.newAlbumUser({ albumId: space, userId: friend.id, role: Editor });
  const trip = await create('trip', null, AlbumKind.Collection);
  const day = await create('day', trip);
  const evening = await create('evening', day);
  const add = (linkedAlbumId: string, includeSubAlbums: boolean | null = false, userId = owner.id) =>
    members.createLinkedAlbum({ albumId: space, linkedAlbumId, userId, includeSubAlbums });
  const roleIn = async (albumId: string, userId = friend.id) =>
    (
      await database
        .selectFrom('album_user')
        .select('role')
        .where('albumId', '=', albumId)
        .where('userId', '=', userId)
        .executeTakeFirst()
    )?.role;
  return { ctx, albums, members, host, owner, friend, late, create, space, trip, day, evening, add, roleIn };
};

describe('albums in a shared space (FL-2070)', () => {
  it('shares nothing for an app that does not say, and leaves an album already shared as it is', async () => {
    const { trip, day, add, roleIn } = await setup();
    await expect(add(trip, null)).resolves.toEqual([]);
    await expect(roleIn(trip)).resolves.toBeUndefined();

    await add(trip, true);
    await expect(add(trip, null)).resolves.toEqual([]);
    await expect(roleIn(trip)).resolves.toBe(Viewer);
    await expect(roleIn(day)).resolves.toBe(Viewer);
  });

  it('lets everyone in the space view the album and its items, later ones too, and nothing below it', async () => {
    const { ctx, host, owner, friend, trip, day, add, roleIn } = await setup();
    const changes = await add(trip);
    expect(changes.map(({ userId, role }) => `${userId} ${role}`).sort()).toEqual(
      [`${host.id} viewer`, `${friend.id} viewer`].sort(),
    );
    // an editor of the space still only views the album
    await expect(roleIn(trip)).resolves.toBe(Viewer);
    await expect(roleIn(trip, owner.id)).resolves.toBe(Owner);
    await expect(roleIn(day)).resolves.toBeUndefined();

    await add(day);
    const { asset } = await ctx.newAsset({ ownerId: owner.id });
    await ctx.newAlbumAsset({ albumId: day, assetId: asset.id });
    const { asset: elsewhere } = await ctx.newAsset({ ownerId: owner.id });
    const ids = new Set([asset.id, elsewhere.id]);
    await expect(ctx.get(AccessRepository).asset.checkAlbumAccess(friend.id, ids)).resolves.toEqual(
      new Set([asset.id]),
    );
  });

  it('brings the sub-albums when asked, follows moves, and stops when turned off', async () => {
    const { albums, create, trip, day, evening, add, roleIn } = await setup();
    await add(trip, true);
    await expect(roleIn(evening)).resolves.toBe(Viewer);
    const later = await create('later', day);
    await expect(roleIn(later)).resolves.toBe(Viewer);
    await albums.reparent(later, null);
    await expect(roleIn(later)).resolves.toBeUndefined();

    await add(trip, false);
    await expect(roleIn(trip)).resolves.toBe(Viewer);
    await expect(roleIn(day)).resolves.toBeUndefined();
    await expect(roleIn(evening)).resolves.toBeUndefined();
  });

  it('keeps Locked albums and what is below them private', async () => {
    const { albums, members, owner, space, trip, day, evening, add, roleIn } = await setup();
    await add(trip, true);
    await albums.update(day, { isLocked: true }, owner.id);
    await expect(roleIn(trip)).resolves.toBe(Viewer);
    await expect(roleIn(day)).resolves.toBeUndefined();
    await expect(roleIn(evening)).resolves.toBeUndefined();

    await albums.update(trip, { isLocked: true }, owner.id);
    await expect(roleIn(trip)).resolves.toBeUndefined();
    await expect(members.getLinkedAlbums(space)).resolves.toEqual([]);
    await albums.update(trip, { isLocked: false }, owner.id);
    await expect(roleIn(trip)).resolves.toBe(Viewer);
  });

  it('follows who is in the space', async () => {
    const { members, friend, late, space, trip, add, roleIn } = await setup();
    await add(trip);
    await members.createInvite({ albumId: space, userId: late.id, role: Viewer });
    await expect(roleIn(trip, late.id)).resolves.toBeUndefined();
    await expect(members.acceptInvite({ albumId: space, userId: late.id })).resolves.toEqual([
      { albumId: trip, userId: late.id, role: Viewer },
    ]);
    await expect(members.delete({ albumId: space, userId: friend.id })).resolves.toEqual([
      { albumId: trip, userId: friend.id, role: null },
    ]);
    await expect(roleIn(trip, late.id)).resolves.toBe(Viewer);
  });

  it('takes the albums of an owner who leaves the space with them', async () => {
    const { members, host, owner, space, trip, day, add, roleIn } = await setup();
    await add(trip, true);
    await members.delete({ albumId: space, userId: owner.id });
    await expect(members.getLinkedAlbums(space)).resolves.toEqual([]);
    for (const userId of [host.id, undefined]) {
      await expect(roleIn(trip, userId)).resolves.toBeUndefined();
      await expect(roleIn(day, userId)).resolves.toBeUndefined();
    }
    await expect(roleIn(trip, owner.id)).resolves.toBe(Owner);
  });

  it('leaves a direct share alone, before and after', async () => {
    const { members, friend, owner, space, trip, add, roleIn } = await setup();
    await members.shareDirectly({
      albumId: trip,
      userId: friend.id,
      role: Editor,
      invitedById: owner.id,
      space: false,
    });
    await add(trip);
    await expect(roleIn(trip)).resolves.toBe(Editor);
    await members.deleteLinkedAlbum(space, trip);
    await expect(roleIn(trip)).resolves.toBe(Editor);
  });

  it('keeps access while another space still has the album', async () => {
    const { ctx, members, create, friend, owner, space, trip, add, roleIn } = await setup();
    const second = await create('second', null, AlbumKind.Space, friend.id);
    await ctx.newAlbumUser({ albumId: second, userId: owner.id, role: Editor });
    await add(trip);
    await members.createLinkedAlbum({
      albumId: second,
      linkedAlbumId: trip,
      userId: owner.id,
      includeSubAlbums: false,
    });
    await members.deleteLinkedAlbum(space, trip);
    await expect(roleIn(trip)).resolves.toBe(Viewer);
    await members.deleteLinkedAlbum(second, trip);
    await expect(roleIn(trip)).resolves.toBeUndefined();
  });

  it('ends with the space, and comes back when its owner’s account is restored', async () => {
    const { albums, host, space, trip, add, roleIn } = await setup();
    await add(trip);
    await albums.softDeleteAll(host.id);
    await expect(roleIn(trip)).resolves.toBeUndefined();
    await albums.restoreAll(host.id);
    await expect(roleIn(trip)).resolves.toBe(Viewer);
    await albums.delete(space);
    await expect(roleIn(trip)).resolves.toBeUndefined();

    const again = await setup();
    await again.add(again.trip);
    await again.albums.deleteAll(again.host.id);
    await expect(again.roleIn(again.trip)).resolves.toBeUndefined();
  });

  it('comes back with an album restored with its owner’s account, though the space changed meanwhile', async () => {
    const { albums, members, owner, friend, late, space, trip, add, roleIn } = await setup();
    await add(trip);
    await albums.softDeleteAll(owner.id);
    // any change to who is in the space brings its albums up to date, which ends the access to a deleted one
    await members.shareDirectly({
      albumId: space,
      userId: late.id,
      role: Viewer,
      invitedById: owner.id,
      space: true,
    });
    await members.acceptInvite({ albumId: space, userId: late.id });
    await expect(roleIn(trip)).resolves.toBeUndefined();

    const changes = await albums.restoreAll(owner.id);
    expect(changes).toContainEqual({ albumId: trip, userId: late.id, role: Viewer });
    await expect(roleIn(trip, friend.id)).resolves.toBe(Viewer);
    await expect(roleIn(trip, late.id)).resolves.toBe(Viewer);
  });

  it('ends when the album changes hands', async () => {
    const { members, late, owner, space, trip, add, roleIn } = await setup();
    await add(trip);
    await members.transferOwnership(trip, owner.id, late.id);
    await expect(roleIn(trip)).resolves.toBeUndefined();
    await expect(members.getLinkedAlbums(space)).resolves.toEqual([]);
  });

  it('gives a link from before FL-2070 no access, and counts only what is in the space too', async () => {
    const { ctx, members, owner, space, trip, day, add, roleIn } = await setup();
    const { asset } = await ctx.newAsset({ ownerId: owner.id });
    const { asset: inSpace } = await ctx.newAsset({ ownerId: owner.id });
    for (const assetId of [asset.id, inSpace.id]) {
      await ctx.newAlbumAsset({ albumId: day, assetId });
    }
    await ctx.newAlbumAsset({ albumId: space, assetId: inSpace.id });
    await database
      .insertInto('shared_space_album')
      .values({ albumId: space, linkedAlbumId: day, linkedById: owner.id })
      .execute();
    await add(trip, true);
    const counts = async () =>
      Object.fromEntries(
        (await members.getLinkedAlbumCounts(space, [trip, day])).map((r) => [r.albumId, r.assetCount]),
      );
    await expect(counts()).resolves.toEqual({ [trip]: 2, [day]: 1 });
    await members.deleteLinkedAlbum(space, trip);
    await expect(roleIn(day)).resolves.toBeUndefined();
    await expect(counts()).resolves.toEqual({ [day]: 1 });

    // adding it now shares it
    await add(day);
    await expect(roleIn(day)).resolves.toBe(Viewer);
    await expect(counts()).resolves.toEqual({ [day]: 2 });
  });
});
