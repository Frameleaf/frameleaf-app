import { Kysely, sql } from 'kysely';
import { randomBytes } from 'node:crypto';
import type { AuthDto } from 'src/dtos/auth.dto.js';
import { JobName } from 'src/enum.js';
import { AccessRepository } from 'src/repositories/access.repository.js';
import { AlbumRepository } from 'src/repositories/album.repository.js';
import { AssetRepository } from 'src/repositories/asset.repository.js';
import { ConfigRepository } from 'src/repositories/config.repository.js';
import { ConnectRepository } from 'src/repositories/connect.repository.js';
import { EventRepository } from 'src/repositories/event.repository.js';
import { JobRepository } from 'src/repositories/job.repository.js';
import { LoggingRepository } from 'src/repositories/logging.repository.js';
import { MapRepository } from 'src/repositories/map.repository.js';
import { OAuthAppRepository } from 'src/repositories/oauth-app.repository.js';
import { PartnerOriginRepository } from 'src/repositories/partner-origin.repository.js';
import { SearchRepository } from 'src/repositories/search.repository.js';
import { SystemMetadataRepository } from 'src/repositories/system-metadata.repository.js';
import { TagRepository } from 'src/repositories/tag.repository.js';
import { UserRepository } from 'src/repositories/user.repository.js';
import { DB } from 'src/schema/index.js';
import { AssetService } from 'src/services/asset.service.js';
import { ConnectService } from 'src/services/connect.service.js';
import { TagService } from 'src/services/tag.service.js';
import { connectCompetitor } from 'test/fixtures/connect-concurrency.js';
import { newMediumService } from 'test/medium.factory.js';
import { getKyselyDB } from 'test/utils.js';

let database: Kysely<DB>;
beforeAll(async () => {
  database = await getKyselyDB();
});
afterAll(async () => {
  await database?.destroy();
});

const setup = async () => {
  const options = {
    database,
    real: [
      AccessRepository,
      AlbumRepository,
      AssetRepository,
      ConfigRepository,
      MapRepository,
      PartnerOriginRepository,
      SearchRepository,
      SystemMetadataRepository,
      TagRepository,
      UserRepository,
    ],
    mock: [EventRepository, JobRepository, LoggingRepository],
  };
  const { sut, ctx } = newMediumService(ConnectService, options);
  const assets = newMediumService(AssetService, options);
  const tags = newMediumService(TagService, options);
  for (const context of [ctx, assets.ctx, tags.ctx]) {
    context.getMock(JobRepository).queue.mockResolvedValue();
    context.getMock(EventRepository).emit.mockResolvedValue();
  }
  Object.assign(sut, {
    connectRepository: new ConnectRepository(database),
    assetService: assets.sut,
    tagService: tags.sut,
  });

  const { user } = await ctx.newUser();
  const { album } = await ctx.newAlbum({ ownerId: user.id });
  const { asset } = await ctx.newAsset({
    ownerId: user.id,
    fileCreatedAt: new Date('2026-06-01T16:00:00Z'),
    localDateTime: new Date('2026-06-01T10:00:00Z'),
  });
  await ctx.newExif({
    assetId: asset.id,
    dateTimeOriginal: new Date('2026-06-01T16:00:00Z'),
    timeZone: 'America/Denver',
    city: 'Denver',
  });
  await ctx.newAlbumAsset({ albumId: album.id, assetId: asset.id });
  const connect = async (): Promise<AuthDto> => {
    const oauth = new OAuthAppRepository(database);
    const client = await oauth.createClient(
      { name: 'Lightroom', redirectUris: ['https://app.example/callback'], logoUri: null },
      500,
      7,
    );
    const accessPolicy = {
      version: 1 as const,
      readAlbumIds: [album.id],
      allLibraryRead: false,
      writableAlbumIds: [album.id],
      writeWorkspaces: [],
    };
    const grant = await oauth.createGrant({
      userId: user.id,
      clientId: client!.id,
      scopes: ['library:read', 'photos:upload', 'tags:write', 'albums:write'],
      resource: 'https://library.example/api/connect',
      accessPolicy,
      policyRevision: 1,
      refreshTokenHash: randomBytes(32),
      accessTokenHash: randomBytes(32),
      accessExpiresAt: new Date(Date.now() + 3_600_000),
    });
    return {
      user: { ...user, quotaUsageInBytes: 0 },
      oauthApp: {
        grantId: grant.id,
        clientId: client!.id,
        clientName: 'Lightroom',
        resource: grant.resource,
        scopes: grant.scopes,
        accessPolicy,
        policyRevision: 1,
      },
    };
  };
  const exif = () =>
    database.selectFrom('asset_exif').selectAll().where('assetId', '=', asset.id).executeTakeFirstOrThrow();
  const row = () => database.selectFrom('asset').selectAll().where('id', '=', asset.id).executeTakeFirstOrThrow();
  const tagNames = async () =>
    (
      await database
        .selectFrom('tag_asset')
        .innerJoin('tag', 'tag.id', 'tag_asset.tagId')
        .select('tag.value')
        .where('assetId', '=', asset.id)
        .orderBy('tag.value')
        .execute()
    ).map(({ value }) => value);
  return { sut, ctx, tags: tags.sut, auth: await connect(), connect, album, asset, user, exif, row, tagNames };
};

describe(ConnectService.name, () => {
  describe('updateAsset (FL-2194)', () => {
    it('edits a photo the way its owner does: locked fields, its date and place in the timeline, its sidecar', async () => {
      const { sut, ctx, auth, asset, exif, row } = await setup();
      await expect(
        sut.updateAsset(auth, asset.id, {
          description: 'A caption',
          title: 'A title',
          copyright: 'AJ',
          rating: 4,
          isFavorite: true,
          dateTimeOriginal: '2025-01-02T03:04:05+02:00',
          latitude: 51.5,
          longitude: -0.12,
        }),
      ).resolves.toMatchObject({ id: asset.id, description: 'A caption', rating: 4, isFavorite: true });
      const edited = await exif();
      expect(edited).toMatchObject({ title: 'A title', copyright: 'AJ', latitude: 51.5, longitude: -0.12 });
      expect(edited.lockedProperties).toEqual(
        expect.arrayContaining(['description', 'title', 'copyright', 'rating', 'dateTimeOriginal', 'latitude']),
      );
      expect(await row()).toMatchObject({
        isFavorite: true,
        fileCreatedAt: new Date('2025-01-02T01:04:05Z'),
        localDateTime: new Date('2025-01-02T03:04:05Z'),
      });
      expect(ctx.getMock(JobRepository).queue).toHaveBeenLastCalledWith({
        name: JobName.SidecarWrite,
        data: { id: asset.id },
      });
    });

    it('keeps a caption when the app has none, and clears it only when told to', async () => {
      const { sut, auth, asset, exif } = await setup();
      await sut.updateAsset(auth, asset.id, { description: 'Written in Frameleaf' });
      await sut.updateAsset(auth, asset.id, { description: '', rating: 3 });
      expect(await exif()).toMatchObject({ description: 'Written in Frameleaf', rating: 3 });
      await sut.updateAsset(auth, asset.id, { description: null, rating: 0 });
      expect(await exif()).toMatchObject({ description: '', rating: null });
    });

    it('leaves the date alone when the app sends the camera’s clock as UTC', async () => {
      const { sut, auth, asset, exif, row } = await setup();
      await sut.updateAsset(auth, asset.id, { dateTimeOriginal: '2026-06-01T10:00:00Z' });
      expect(await row()).toMatchObject({
        fileCreatedAt: new Date('2026-06-01T16:00:00Z'),
        localDateTime: new Date('2026-06-01T10:00:00Z'),
      });
      expect(await exif()).toMatchObject({ timeZone: 'America/Denver', lockedProperties: null });
    });
  });

  describe('updateAlbum (FL-2203)', () => {
    it('waits for the account before it locks a partner copy, as every other Connect write does', async () => {
      const { sut, ctx, auth, album, user } = await setup();
      const { user: sharer } = await ctx.newUser();
      const { album: source } = await ctx.newAlbum({ ownerId: sharer.id });
      await ctx.get(PartnerOriginRepository).createOrigin('album', {
        id: album.id,
        sourceId: source.id,
        ownerId: user.id,
        rootOwnerId: sharer.id,
        partnerSharedById: sharer.id,
      });
      const competing = await connectCompetitor(database);
      let write: Promise<unknown> | undefined;
      try {
        await competing.transaction().execute(async (tx) => {
          await sql`set local lock_timeout = '1s'`.execute(tx);
          await sql`select id from "user" where id = ${user.id}::uuid for update`.execute(tx);
          write = sut.updateAlbum(auth, album.id, { name: 'Renamed' });
          write.catch(() => {});
          await vi.waitFor(async () => {
            const { rows } = await sql`
              select pid from pg_stat_activity where pg_backend_pid() = any(pg_blocking_pids(pid))
            `.execute(tx);
            expect(rows).toHaveLength(1);
          });
          // adding photos takes this row next: it must still be free
          await sql`select 1 from public.album_origin where "albumId" = ${album.id}::uuid for update`.execute(tx);
        });
        await expect(write).resolves.toMatchObject({ name: 'Renamed' });
      } finally {
        await competing.destroy();
      }
      await expect(ctx.get(PartnerOriginRepository).getOrigin('album', album.id)).resolves.toMatchObject({
        overriddenFields: ['title'],
      });
    });
  });

  describe('replaceTags (FL-2194)', () => {
    it('takes away only the tags this app gave the photo', async () => {
      const { sut, tags, auth, connect, asset, user, tagNames } = await setup();
      const owner = { user: auth.user } as AuthDto;
      const mine = await tags.create(owner, { name: 'Family' });
      const shared = await tags.create(owner, { name: 'Summer' });
      await tags.addAssets(owner, mine.id, { ids: [asset.id] });
      await tags.addAssets(owner, shared.id, { ids: [asset.id] });

      await sut.addTags(auth, asset.id, { tags: ['Beach'] });
      await sut.replaceTags(auth, asset.id, { tags: ['Beach', 'Summer', 'Sea'] });
      expect(await tagNames()).toEqual(['Beach', 'Family', 'Sea', 'Summer']);

      // another app’s list says nothing about this one’s tags
      await sut.replaceTags(await connect(), asset.id, { tags: ['Print'] });
      expect(await tagNames()).toEqual(['Beach', 'Family', 'Print', 'Sea', 'Summer']);

      await sut.replaceTags(auth, asset.id, { tags: [] });
      expect(await tagNames()).toEqual(['Family', 'Print', 'Summer']);

      // removed and added again by the person: it is theirs now
      const { id } = await tags.create(owner, { name: 'Print' });
      await tags.removeAssets(owner, id, { ids: [asset.id] });
      await sut.addTags(auth, asset.id, { tags: ['Print'] });
      await tags.removeAssets(owner, id, { ids: [asset.id] });
      await tags.addAssets(owner, id, { ids: [asset.id] });
      await sut.replaceTags(auth, asset.id, { tags: [] });
      expect(await tagNames()).toEqual(['Family', 'Print', 'Summer']);
      expect(user.id).toBe(auth.user.id);
    });
  });
});
