import { Kysely, sql } from 'kysely';
import { AlbumKind, AlbumUserRole, SharedLinkType } from 'src/enum.js';
import { AccessRepository } from 'src/repositories/access.repository.js';
import { AlbumMergeRepository } from 'src/repositories/album-merge.repository.js';
import { AlbumUserRepository } from 'src/repositories/album-user.repository.js';
import { AlbumRepository } from 'src/repositories/album.repository.js';
import { DownloadRepository } from 'src/repositories/download.repository.js';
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

const { Editor, Owner, Viewer } = AlbumUserRole;

/** trip > { day > evening, private } of one owner, and a friend to share with. */
const setup = async () => {
  const { ctx } = newMediumService(BaseService, { database, real: [], mock: [LoggingRepository] });
  const albums = ctx.get(AlbumRepository);
  const members = ctx.get(AlbumUserRepository);
  const { user: owner } = await ctx.newUser();
  const { user: friend } = await ctx.newUser();
  const { user: other } = await ctx.newUser();
  const create = async (albumName: string, parentId: string | null, ownerId = owner.id) => {
    const { id } = await albums.create(
      { albumName, parentId, kind: AlbumKind.Album },
      [],
      [{ userId: ownerId, role: Owner }],
      ownerId,
    );
    return id;
  };
  const trip = await create('trip', null);
  const day = await create('day', trip);
  const evening = await create('evening', day);
  const share = (albumId: string, role: AlbumUserRole, includeSubAlbums?: boolean, userId = friend.id) =>
    members.shareDirectly({ albumId, userId, role, invitedById: owner.id, space: false, includeSubAlbums });
  const roleIn = async (albumId: string, userId = friend.id) =>
    (
      await database
        .selectFrom('album_user')
        .select('role')
        .where('albumId', '=', albumId)
        .where('userId', '=', userId)
        .executeTakeFirst()
    )?.role;
  return { ctx, albums, members, owner, friend, other, create, trip, day, evening, share, roleIn };
};

describe('sharing an album with its sub-albums (FL-2068)', () => {
  describe('with people', () => {
    it('shares only the album itself unless asked', async () => {
      const { share, trip, day, roleIn } = await setup();
      await expect(share(trip, Viewer)).resolves.toEqual({ result: 'added', subAlbums: [] });
      await expect(roleIn(trip)).resolves.toBe(Viewer);
      await expect(roleIn(day)).resolves.toBeUndefined();
    });

    it('reaches every sub-album, and ones created or moved in later', async () => {
      const { albums, create, share, trip, day, evening, roleIn } = await setup();
      const { subAlbums } = await share(trip, Viewer, true);
      expect(subAlbums.map(({ albumId }) => albumId).sort()).toEqual([day, evening].sort());

      const later = await create('later', evening);
      await expect(roleIn(later)).resolves.toBe(Viewer);

      const elsewhere = await create('elsewhere', null);
      const below = await create('below', elsewhere);
      await expect(roleIn(below)).resolves.toBeUndefined();
      await albums.reparent(elsewhere, day);
      await expect(roleIn(elsewhere)).resolves.toBe(Viewer);
      await expect(roleIn(below)).resolves.toBe(Viewer);

      await albums.reparent(elsewhere, null);
      await expect(roleIn(elsewhere)).resolves.toBeUndefined();
      await expect(roleIn(below)).resolves.toBeUndefined();
    });

    it('never reaches a sub-album of somebody else, a Locked one, or what is below them', async () => {
      const { albums, create, owner, other, share, trip, day, evening, roleIn } = await setup();
      const theirs = await create('theirs', trip, other.id);
      const mineBelowTheirs = await create('mine below theirs', theirs);
      await share(trip, Viewer, true);
      await expect(roleIn(theirs)).resolves.toBeUndefined();
      await expect(roleIn(mineBelowTheirs)).resolves.toBeUndefined();

      await albums.update(day, { isLocked: true }, owner.id);
      await expect(roleIn(day)).resolves.toBeUndefined();
      await expect(roleIn(evening)).resolves.toBeUndefined();
      await albums.update(day, { isLocked: false }, owner.id);
      await expect(roleIn(day)).resolves.toBe(Viewer);
      await expect(roleIn(evening)).resolves.toBe(Viewer);
    });

    it('follows the role above, and leaves a direct share alone', async () => {
      const { members, friend, share, trip, day, evening, roleIn } = await setup();
      await share(day, Editor);
      await share(trip, Viewer, true);
      await expect(roleIn(day)).resolves.toBe(Editor);
      await expect(roleIn(evening)).resolves.toBe(Viewer);

      await members.update({ albumId: trip, userId: friend.id }, { role: Editor });
      await expect(roleIn(evening)).resolves.toBe(Editor);

      await members.update({ albumId: trip, userId: friend.id }, { role: Editor, includeSubAlbums: false });
      await expect(members.getSubtreeUserIds(trip)).resolves.toEqual([]);
      await expect(roleIn(trip)).resolves.toBe(Editor);
      await expect(roleIn(day)).resolves.toBe(Editor);
      await expect(roleIn(evening)).resolves.toBeUndefined();
    });

    it('ends with the share above, taking the links made through it', async () => {
      const { ctx, members, friend, share, trip, day, evening, roleIn } = await setup();
      await share(trip, Editor, true);
      const link = await ctx.get(SharedLinkRepository).create({
        userId: friend.id,
        albumId: day,
        type: SharedLinkType.Album,
        key: Buffer.from(day),
        allowUpload: false,
        allowDownload: true,
        showExif: true,
      });
      const ended = await members.delete({ albumId: trip, userId: friend.id });
      expect(ended).toHaveLength(2);
      expect(ended.every(({ role }) => role === null)).toBe(true);
      await expect(roleIn(day)).resolves.toBeUndefined();
      await expect(roleIn(evening)).resolves.toBeUndefined();
      const left = await database.selectFrom('shared_link').select('id').where('id', '=', link!.id).execute();
      expect(left).toEqual([]);
    });

    it('does not put back someone taken out of one sub-album by hand', async () => {
      const { albums, members, friend, share, trip, day, evening, roleIn } = await setup();
      await share(trip, Viewer, true);
      await members.delete({ albumId: day, userId: friend.id });
      await members.update({ albumId: trip, userId: friend.id }, { role: Editor });
      await albums.reparent(evening, trip);
      await expect(roleIn(day)).resolves.toBeUndefined();
      await expect(roleIn(evening)).resolves.toBe(Editor);
    });

    it('hands over to a household group and back, so neither takes the other access away', async () => {
      const { members, friend, owner, share, trip, day, roleIn } = await setup();
      const group = await members.createUserGroup({ name: 'Family' });
      await members.addUserGroupMembers(group.id, [friend.id]);
      await share(trip, Editor, true);
      await members.upsertGroupGrant({ albumId: day, groupId: group.id, role: Viewer });
      await members.reconcileGroupAccess(day, owner.id);
      await expect(roleIn(day)).resolves.toBe(Editor);

      await members.delete({ albumId: trip, userId: friend.id });
      await expect(roleIn(day)).resolves.toBe(Viewer);

      await share(trip, Editor, true);
      await members.reconcileGroupAccess(day, owner.id, group.id);
      await expect(roleIn(day)).resolves.toBe(Editor);
    });

    it('stops at an album that changed hands, was deleted, and returns when it is restored', async () => {
      const { members, owner, other, share, trip, day, evening, roleIn } = await setup();
      await share(trip, Viewer, true);
      const deletedAt = await new AlbumMergeRepository(database).softDelete(evening);
      expect(deletedAt).toBeInstanceOf(Date);
      await expect(roleIn(evening)).resolves.toBeUndefined();
      await new AlbumMergeRepository(database).reverseSoftDelete([{ albumId: evening } as never]);
      await expect(roleIn(evening)).resolves.toBe(Viewer);

      await members.transferOwnership(day, owner.id, other.id);
      await expect(roleIn(day)).resolves.toBeUndefined();
      await expect(roleIn(evening)).resolves.toBeUndefined();
      await expect(roleIn(day, owner.id)).resolves.toBe(Editor);
    });

    it('keeps access when the album in between is deleted', async () => {
      const { albums, share, trip, day, evening, roleIn } = await setup();
      await share(trip, Viewer, true);
      await albums.delete(day);
      await expect(roleIn(evening)).resolves.toBe(Viewer);
    });
  });

  describe('with a link', () => {
    const linkSetup = async (includeSubAlbums: boolean) => {
      const base = await setup();
      const { ctx, create, other, owner, trip, day, evening } = base;
      const theirs = await create('theirs', trip, other.id);
      const newIn = async (albumId: string, ownerId = owner.id) => {
        const { asset } = await ctx.newAsset({ ownerId });
        await ctx.newExif({ assetId: asset.id, fileSizeInByte: 1 });
        await ctx.newAlbumAsset({ albumId, assetId: asset.id });
        return asset.id;
      };
      const inTrip = await newIn(trip);
      const inDay = await newIn(day);
      const inEvening = await newIn(evening);
      const inTheirs = await newIn(theirs, other.id);
      const links = ctx.get(SharedLinkRepository);
      const link = await links.create({
        userId: owner.id,
        albumId: trip,
        type: SharedLinkType.Album,
        key: Buffer.from(trip),
        allowUpload: false,
        allowDownload: true,
        showExif: true,
        includeSubAlbums,
      });
      const access = ctx.get(AccessRepository);
      const all = new Set([inTrip, inDay, inEvening, inTheirs]);
      const reachable = () => access.asset.checkSharedLinkAccess(link!.id, all);
      const reachableAlbums = () => access.album.checkSharedLinkAccess(link!.id, new Set([trip, day, evening, theirs]));
      return { ...base, links, linkId: link!.id, theirs, inTrip, inDay, inEvening, reachable, reachableAlbums };
    };

    it('reaches the album alone by default', async () => {
      const { links, linkId, owner, reachable, reachableAlbums, trip, inTrip } = await linkSetup(false);
      await expect(reachable()).resolves.toEqual(new Set([inTrip]));
      await expect(reachableAlbums()).resolves.toEqual(new Set([trip]));
      await expect(links.get(owner.id, linkId)).resolves.toMatchObject({ includeSubAlbums: false });
    });

    it('reaches the sub-albums of the same owner with the option, in access, listing and download', async () => {
      const t = await linkSetup(true);
      await expect(t.reachable()).resolves.toEqual(new Set([t.inTrip, t.inDay, t.inEvening]));
      await expect(t.reachableAlbums()).resolves.toEqual(new Set([t.trip, t.day, t.evening]));

      const listed = await t.links.getSubAlbums(t.trip, t.owner.id);
      expect(new Map(listed.map(({ id, assetCount }) => [id, assetCount]))).toEqual(
        new Map([
          [t.day, 2],
          [t.evening, 1],
        ]),
      );

      const downloaded = [];
      for await (const { id } of t.ctx
        .get(DownloadRepository)
        .downloadAlbumIds([t.trip], { subAlbumsOf: t.owner.id })) {
        downloaded.push(id);
      }
      expect(downloaded.sort()).toEqual([t.inTrip, t.inDay, t.inEvening].sort());

      await t.albums.update(t.day, { isLocked: true }, t.owner.id);
      await expect(t.reachable()).resolves.toEqual(new Set([t.inTrip]));
      await expect(t.reachableAlbums()).resolves.toEqual(new Set([t.trip]));
      await expect(t.links.getSubAlbums(t.trip, t.owner.id)).resolves.toEqual([]);
    });

    it('turns off again without touching the other option', async () => {
      const { links, linkId, owner, reachable, inTrip } = await linkSetup(true);
      await links.update({ id: linkId, webSizeOnly: true });
      await links.update({ id: linkId, includeSubAlbums: false });
      await expect(links.get(owner.id, linkId)).resolves.toMatchObject({ includeSubAlbums: false, webSizeOnly: true });
      await expect(reachable()).resolves.toEqual(new Set([inTrip]));
    });
  });

  it('leaves no rows behind when the album goes', async () => {
    const { albums, share, trip } = await setup();
    await share(trip, Viewer, true);
    await albums.delete(trip);
    const { rows } = await sql`select 1 from album_user_subtree where "albumId" = ${trip}::uuid`.execute(database);
    expect(rows).toEqual([]);
  });
});
