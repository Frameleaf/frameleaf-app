import { BadRequestException, ForbiddenException } from '@nestjs/common';
import { Kysely } from 'kysely';
import type { AuthDto } from 'src/dtos/auth.dto.js';
import { AlbumKind, AlbumUserRole, AssetLockReason, SharedLinkType } from 'src/enum.js';
import { AccessRepository } from 'src/repositories/access.repository.js';
import { AlbumSummaryRepository } from 'src/repositories/album-summary.repository.js';
import { AlbumUserRepository } from 'src/repositories/album-user.repository.js';
import { AlbumRepository } from 'src/repositories/album.repository.js';
import { AssetRepository } from 'src/repositories/asset.repository.js';
import { DownloadRepository } from 'src/repositories/download.repository.js';
import { EventRepository } from 'src/repositories/event.repository.js';
import { JobRepository } from 'src/repositories/job.repository.js';
import { LoggingRepository } from 'src/repositories/logging.repository.js';
import { PartnerOriginRepository } from 'src/repositories/partner-origin.repository.js';
import { PartnerRepository } from 'src/repositories/partner.repository.js';
import { SharedLinkRepository } from 'src/repositories/shared-link.repository.js';
import { UserRepository } from 'src/repositories/user.repository.js';
import { WebsocketRepository } from 'src/repositories/websocket.repository.js';
import { DB } from 'src/schema/index.js';
import { AlbumService } from 'src/services/album.service.js';
import { BaseService } from 'src/services/base.service.js';
import { SharedSpaceService } from 'src/services/shared-space.service.js';
import { newMediumService } from 'test/medium.factory.js';
import { factory } from 'test/small.factory.js';
import { getKyselyDB } from 'test/utils.js';

let database: Kysely<DB>;
beforeAll(async () => {
  database = await getKyselyDB();
});
afterAll(async () => {
  await database?.destroy();
});

const { Editor, Owner, Viewer } = AlbumUserRole;
const authOf = (id: string): AuthDto => factory.auth({ user: { id } });
const setOf = (...ids: string[]) => new Set(ids);

/** `me` owns trip > day and party, each holding one item; `other` owns an album of their own. */
const setup = async () => {
  const { sut, ctx } = newMediumService(SharedSpaceService, {
    database,
    real: [
      AccessRepository,
      AlbumRepository,
      AlbumSummaryRepository,
      AlbumUserRepository,
      AssetRepository,
      PartnerOriginRepository,
      PartnerRepository,
      SharedLinkRepository,
      UserRepository,
    ],
    mock: [EventRepository, JobRepository, LoggingRepository, WebsocketRepository],
  });
  ctx.getMock(EventRepository).emit.mockResolvedValue();
  const albumService = BaseService.create(AlbumService, sut);
  const albums = ctx.get(AlbumRepository);
  const { user: me } = await ctx.newUser();
  const { user: other } = await ctx.newUser();
  const { user: viewer } = await ctx.newUser();
  const create = async (albumName: string, parentId: string | null = null, ownerId = me.id) => {
    const { id } = await albums.create(
      { albumName, parentId, kind: AlbumKind.Album },
      [],
      [{ userId: ownerId, role: Owner }],
      ownerId,
    );
    const { asset } = await ctx.newAsset({ ownerId });
    await ctx.newExif({ assetId: asset.id, fileSizeInByte: 1 });
    await ctx.newAlbumAsset({ albumId: id, assetId: asset.id });
    return { id, assetId: asset.id };
  };
  const trip = await create('trip');
  const day = await create('day', trip.id);
  const party = await create('party');
  const theirs = await create('theirs', null, other.id);

  const access = ctx.get(AccessRepository);
  const links = ctx.get(SharedLinkRepository);
  const everyAsset = () => setOf(trip.assetId, day.assetId, party.assetId, theirs.assetId);
  const memberSees = (userId: string) => access.asset.checkAlbumAccess(userId, everyAsset());
  const newLink = async (albumId: string, includeSubAlbums?: boolean, userId = me.id) => {
    const link = await links.create({
      id: factory.uuid(),
      key: Buffer.from(factory.uuid()),
      userId,
      albumId,
      type: SharedLinkType.Album,
      allowUpload: false,
      includeSubAlbums,
    });
    return link.id;
  };
  const visitorSees = (linkId: string) => access.asset.checkSharedLinkAccess(linkId, everyAsset());
  const spacesOf = (ownerId: string) =>
    database
      .selectFrom('album')
      .innerJoin('album_user', 'album_user.albumId', 'album.id')
      .select('album.id')
      .where('album.kind', '=', AlbumKind.Space)
      .where('album_user.userId', '=', ownerId)
      .execute();
  return {
    sut,
    ctx,
    albumService,
    albums,
    access,
    links,
    me,
    other,
    viewer,
    trip,
    day,
    party,
    theirs,
    create,
    memberSees,
    newLink,
    visitorSees,
    spacesOf,
  };
};

describe('sharing several albums as one space (FL-2485)', () => {
  it('makes a space with the albums and what is below them, and leaves them where they were', async () => {
    const t = await setup();
    const space = await t.sut.create(authOf(t.me.id), { albumName: 'Summer', albumIds: [t.trip.id, t.party.id] });

    expect(space).toMatchObject({ albumName: 'Summer', kind: AlbumKind.Space });
    const { albums } = await t.sut.getLinkedAlbums(authOf(t.me.id), space.id);
    expect(albums.map(({ id, includeSubAlbums, assetCount }) => [id, includeSubAlbums, assetCount])).toEqual([
      [t.party.id, true, 1],
      [t.trip.id, true, 2],
    ]);
    await expect(t.albums.getById(t.day.id, { withAssets: false }, t.me.id)).resolves.toMatchObject({
      parentId: t.trip.id,
    });
  });

  it('shows an invited viewer the albums once they join, and nothing after they are removed', async () => {
    const t = await setup();
    const space = await t.sut.create(authOf(t.me.id), {
      albumName: 'Summer',
      albumIds: [t.trip.id, t.party.id],
      albumUsers: [{ userId: t.viewer.id, role: Viewer }],
    });
    await expect(t.memberSees(t.viewer.id)).resolves.toEqual(new Set());

    await t.sut.accept(authOf(t.viewer.id), space.id);
    await expect(t.memberSees(t.viewer.id)).resolves.toEqual(setOf(t.trip.assetId, t.day.assetId, t.party.assetId));
    const editable = await t.access.album.checkSharedAlbumAccess(t.viewer.id, setOf(t.trip.id, t.party.id), Editor);
    expect(editable).toEqual(new Set());

    await t.albumService.removeUser(authOf(t.me.id), space.id, t.viewer.id);
    await expect(t.memberSees(t.viewer.id)).resolves.toEqual(new Set());
  });

  it.each([
    ['an album of somebody else', (t: Awaited<ReturnType<typeof setup>>) => Promise.resolve(t.theirs.id)],
    [
      'an album shared with them as an editor',
      async (t: Awaited<ReturnType<typeof setup>>) => {
        await t.ctx.newAlbumUser({ albumId: t.theirs.id, userId: t.me.id, role: Editor });
        return t.theirs.id;
      },
    ],
    [
      'a Locked album',
      async (t: Awaited<ReturnType<typeof setup>>) => {
        await t.albums.update(t.party.id, { isLocked: true }, t.me.id);
        return t.party.id;
      },
    ],
    [
      'another space',
      async (t: Awaited<ReturnType<typeof setup>>) => {
        const { id } = await t.sut.create(authOf(t.me.id), { albumName: 'First', albumIds: [t.party.id] });
        return id;
      },
    ],
  ])('refuses %s and makes nothing', async (_name, albumOf) => {
    const t = await setup();
    const refused = await albumOf(t);
    const before = await t.spacesOf(t.me.id);
    await expect(t.sut.create(authOf(t.me.id), { albumName: 'No', albumIds: [t.trip.id, refused] })).rejects.toSatisfy(
      (error) => error instanceof BadRequestException || error instanceof ForbiddenException,
    );
    await expect(t.spacesOf(t.me.id)).resolves.toEqual(before);
  });

  it('leaves nothing behind when an album changes hands or an invitation fails half way', async () => {
    const t = await setup();
    const members = t.ctx.get(AlbumUserRepository);
    const space = { name: 'No', ownerId: t.me.id, order: 'desc' as never, invites: [] };
    await expect(
      members.createSpaceWithAlbums({ ...space, albums: [{ id: t.theirs.id, albumName: 'theirs' }] }),
    ).rejects.toThrow('can no longer be shared');
    await expect(
      members.createSpaceWithAlbums({
        ...space,
        albums: [{ id: t.trip.id, albumName: 'trip' }],
        invites: [{ userId: factory.uuid(), role: Viewer }],
      }),
    ).rejects.toThrow();
    await expect(t.spacesOf(t.me.id)).resolves.toEqual([]);
  });
});

describe('a link to a space with albums in it (FL-2485)', () => {
  const spaceOf = async () => {
    const t = await setup();
    const space = await t.sut.create(authOf(t.me.id), { albumName: 'Summer', albumIds: [t.trip.id, t.party.id] });
    return { ...t, space };
  };

  it('shows only the space’s own items until its owner includes the albums', async () => {
    const t = await spaceOf();
    const linkId = await t.newLink(t.space.id);
    await expect(t.visitorSees(linkId)).resolves.toEqual(new Set());

    await t.links.update({ id: linkId, includeSubAlbums: true });
    await expect(t.visitorSees(linkId)).resolves.toEqual(setOf(t.trip.assetId, t.day.assetId, t.party.assetId));
    await expect(
      t.access.album.checkSharedLinkAccess(linkId, setOf(t.space.id, t.trip.id, t.day.id, t.party.id, t.theirs.id)),
    ).resolves.toEqual(setOf(t.space.id, t.trip.id, t.day.id, t.party.id));
  });

  it('lists the albums without telling where they sit in their owner’s library', async () => {
    const t = await spaceOf();
    const hidden = await t.create('not shared');
    await t.albums.reparent(t.party.id, hidden.id);
    const listed = await t.links.getSubAlbums(t.space.id, t.me.id);
    expect(new Map(listed.map(({ id, parentId, assetCount }) => [id, [parentId, assetCount]]))).toEqual(
      new Map([
        [t.trip.id, [t.space.id, 2]],
        [t.day.id, [t.trip.id, 1]],
        [t.party.id, [t.space.id, 1]],
      ]),
    );
  });

  it('never shows Locked items, a Locked album, or an album somebody else put in the space', async () => {
    const t = await spaceOf();
    await t.ctx.newAlbumUser({ albumId: t.space.id, userId: t.other.id, role: Editor });
    await t.sut.linkAlbum(authOf(t.other.id), t.space.id, t.theirs.id, { includeSubAlbums: true });
    const linkId = await t.newLink(t.space.id, true);
    await expect(t.visitorSees(linkId)).resolves.toEqual(setOf(t.trip.assetId, t.day.assetId, t.party.assetId));

    await database
      .insertInto('asset_lock')
      .values({ assetId: t.trip.assetId, reason: AssetLockReason.Marked, lockedBy: t.me.id })
      .execute();
    await t.albums.update(t.party.id, { isLocked: true }, t.me.id);
    await expect(t.visitorSees(linkId)).resolves.toEqual(setOf(t.day.assetId));

    await t.albums.update(t.space.id, { isLocked: true }, t.me.id);
    await expect(t.visitorSees(linkId)).resolves.toEqual(new Set());
  });

  it('keeps sub-albums out of an album the space holds without them, opened by itself too', async () => {
    const t = await spaceOf();
    await t.sut.linkAlbum(authOf(t.me.id), t.space.id, t.trip.id, { includeSubAlbums: false });
    const linkId = await t.newLink(t.space.id, true);
    await expect(t.visitorSees(linkId)).resolves.toEqual(setOf(t.trip.assetId, t.party.assetId));

    const downloaded: string[] = [];
    const scope = { subAlbumsOf: t.me.id, linkAlbumId: t.space.id };
    for await (const { id } of t.ctx.get(DownloadRepository).downloadAlbumIds([t.trip.id], scope)) {
      downloaded.push(id);
    }
    expect(downloaded).toEqual([t.trip.assetId]);
    const buckets = await t.ctx.get(AssetRepository).getTimeBuckets({ albumId: t.trip.id, ...scope });
    expect(buckets.reduce((sum, { count }) => sum + Number(count), 0)).toBe(1);
  });

  it('stops showing an album taken out of the space', async () => {
    const t = await spaceOf();
    const linkId = await t.newLink(t.space.id, true);
    await t.sut.unlinkAlbum(authOf(t.me.id), t.space.id, t.trip.id);
    await expect(t.visitorSees(linkId)).resolves.toEqual(setOf(t.party.assetId));
  });
});

describe('downloading several albums (FL-2485)', () => {
  it('takes an item in two of them once', async () => {
    const t = await setup();
    await t.ctx.newAlbumAsset({ albumId: t.party.id, assetId: t.trip.assetId });
    const downloaded: string[] = [];
    for await (const { id } of t.ctx
      .get(DownloadRepository)
      .downloadAlbumIds([t.trip.id, t.party.id], { withSpaceContent: true })) {
      downloaded.push(id);
    }
    expect(downloaded.toSorted()).toEqual([t.trip.assetId, t.party.assetId].toSorted());
  });
});
