import { Kysely } from 'kysely';
import { StorageCore } from 'src/cores/storage.core.js';
import { AssetLockReason, JobName, JobStatus } from 'src/enum.js';
import { AccessRepository } from 'src/repositories/access.repository.js';
import { AssetRepository } from 'src/repositories/asset.repository.js';
import { ConfigRepository } from 'src/repositories/config.repository.js';
import { DatabaseRepository } from 'src/repositories/database.repository.js';
import { EventRepository } from 'src/repositories/event.repository.js';
import { JobRepository } from 'src/repositories/job.repository.js';
import { LoggingRepository } from 'src/repositories/logging.repository.js';
import { MediaRepository } from 'src/repositories/media.repository.js';
import { PartnerOriginRepository } from 'src/repositories/partner-origin.repository.js';
import { PersonRepository } from 'src/repositories/person.repository.js';
import { SearchRepository } from 'src/repositories/search.repository.js';
import { StorageRepository } from 'src/repositories/storage.repository.js';
import { SystemMetadataRepository } from 'src/repositories/system-metadata.repository.js';
import { UserRepository } from 'src/repositories/user.repository.js';
import { WebsocketRepository } from 'src/repositories/websocket.repository.js';
import { DB } from 'src/schema/index.js';
import { MediaService } from 'src/services/media.service.js';
import { PartnerPeopleService } from 'src/services/partner-people.service.js';
import { PersonService } from 'src/services/person.service.js';
import { newMediumService } from 'test/medium.factory.js';
import { newEmbedding } from 'test/small.factory.js';
import { getKyselyDB } from 'test/utils.js';

/** A copied person shows the picture their source already has; the recipient renders one only for a face of their own. */
let database: Kysely<DB>;
beforeAll(async () => {
  database = await getKyselyDB();
  StorageCore.setMediaLocation('/data');
});
afterAll(async () => {
  await database?.destroy();
});

const box = { boundingBoxX1: 10, boundingBoxY1: 10, boundingBoxX2: 90, boundingBoxY2: 90 };
const FACE = '/thumbs/alice/emma.jpeg';

const setup = async () => {
  const { sut: media, ctx } = newMediumService(MediaService, {
    database,
    real: [
      AccessRepository,
      AssetRepository,
      ConfigRepository,
      DatabaseRepository,
      PartnerOriginRepository,
      PersonRepository,
      SearchRepository,
      SystemMetadataRepository,
      UserRepository,
    ],
    mock: [EventRepository, JobRepository, LoggingRepository, MediaRepository, StorageRepository, WebsocketRepository],
  });
  ctx.getMock(EventRepository).emit.mockResolvedValue();
  const jobs = ctx.getMock(JobRepository);
  jobs.queue.mockResolvedValue();
  jobs.queueAll.mockResolvedValue();
  jobs.collectFollowups.mockImplementation((action) => action());
  ctx.getMock(StorageRepository).mkdirSync.mockReturnValue(void 0 as never);
  ctx.getMock(MediaRepository).generatePersonThumbnail.mockResolvedValue(void 0 as never);
  ctx.getMock(WebsocketRepository).clientSend.mockReturnValue();

  const { user: alice } = await ctx.newUser();
  const { user: bob } = await ctx.newUser();
  await ctx.newPartner({ sharedById: alice.id, sharedWithId: bob.id });
  const { person: emma } = await ctx.newPerson({ ownerId: alice.id, name: 'Emma', thumbnailPath: '' });
  const people = PartnerPeopleService.create(PartnerPeopleService, media);
  const origins = ctx.get(PartnerOriginRepository);

  /** One of Alice's photos of Emma. */
  const photo = async () => {
    const { asset } = await ctx.newAsset({ ownerId: alice.id });
    const { assetFace } = await ctx.newAssetFace({ assetId: asset.id, personGroupId: emma.personGroupId, ...box });
    await database.insertInto('face_search').values({ faceId: assetFace.id, embedding: newEmbedding() }).execute();
    return { asset, face: assetFace };
  };
  /** Copies a photo and its faces to `to`, as the copy engine does. */
  const copy = async (sourceId: string, to = bob.id, from = alice.id) => {
    const source = await ctx.get(AssetRepository).getById(sourceId);
    const { asset } = await ctx.newAsset({ ownerId: to, checksum: source!.checksum });
    await origins.createAssetOrigin({
      id: asset.id,
      sourceId,
      ownerId: to,
      rootOwnerId: alice.id,
      partnerSharedById: from,
    });
    await people.copyFaces({
      sourceAssetId: sourceId,
      targetAssetId: asset.id,
      targetOwnerId: to,
      partnerSharedById: from,
    });
    return asset;
  };
  const cover = (faceAssetId: string, thumbnailPath = FACE) =>
    database
      .updateTable('person')
      .set({ faceAssetId, thumbnailPath })
      .where('ownerId', '=', alice.id)
      .where('personGroupId', '=', emma.personGroupId)
      .execute();
  const copiedPerson = async (ownerId = bob.id) =>
    database.selectFrom('person').selectAll().where('ownerId', '=', ownerId).executeTakeFirstOrThrow();
  const rendersQueued = () =>
    [...jobs.queueAll.mock.calls.flatMap(([items]) => items), ...jobs.queue.mock.calls.map(([item]) => item)].filter(
      ({ name }) => name === JobName.PersonGenerateThumbnail,
    );
  return { ctx, media, people, origins, jobs, alice, bob, emma, photo, copy, cover, copiedPerson, rendersQueued };
};

describe('face thumbnails of copied people', () => {
  it('shares the source picture instead of rendering one for the recipient', async () => {
    const { photo, copy, cover, copiedPerson, rendersQueued } = await setup();
    const { asset, face } = await photo();
    await cover(face.id);

    const copied = await copy(asset.id);

    const person = await copiedPerson();
    expect(person.thumbnailPath).toBe(FACE);
    // the cover is the recipient's own copy of that face, so locking or trashing their photo still replaces it
    await expect(
      database.selectFrom('asset_face').select('assetId').where('id', '=', person.faceAssetId!).executeTakeFirst(),
    ).resolves.toEqual({ assetId: copied.id });
    expect(rendersQueued()).toEqual([]);
  });

  it('waits for the cover photo when it is still to come', async () => {
    const { photo, copy, cover, copiedPerson, rendersQueued } = await setup();
    const first = await photo();
    const second = await photo();
    await cover(second.face.id);

    await copy(first.asset.id);
    expect((await copiedPerson()).thumbnailPath).toBe('');
    expect(rendersQueued()).toEqual([]);

    await copy(second.asset.id);
    expect((await copiedPerson()).thumbnailPath).toBe(FACE);
    expect(rendersQueued()).toEqual([]);
  });

  it('renders from a photo the recipient has when the cover is never coming', async () => {
    const { photo, copy, cover, bob, rendersQueued } = await setup();
    const shared = await photo();
    const own = await photo();
    // outside what a partnership copies
    await database.updateTable('asset').set({ isOffline: true }).where('id', '=', own.asset.id).execute();
    await cover(own.face.id);

    await copy(shared.asset.id);

    expect(rendersQueued()).toEqual([
      { name: JobName.PersonGenerateThumbnail, data: expect.objectContaining({ ownerId: bob.id }) },
    ]);
  });

  it('never shows a picture from a photo that is Locked for the recipient', async () => {
    const { ctx, people, origins, photo, cover, copiedPerson, alice, bob } = await setup();
    const { asset, face } = await photo();
    await cover(face.id);
    const { asset: locked } = await ctx.newAsset({ ownerId: bob.id });
    await database
      .insertInto('asset_lock')
      .values({ assetId: locked.id, reason: AssetLockReason.Marked, lockedBy: null })
      .execute();
    await origins.createAssetOrigin({
      id: locked.id,
      sourceId: asset.id,
      ownerId: bob.id,
      rootOwnerId: alice.id,
      partnerSharedById: alice.id,
    });

    await people.copyFaces({
      sourceAssetId: asset.id,
      targetAssetId: locked.id,
      targetOwnerId: bob.id,
      partnerSharedById: alice.id,
    });

    expect((await copiedPerson()).thumbnailPath).toBe('');
  });

  it('hands a picture made later to every copy down the line', async () => {
    const { ctx, people, alice, bob, emma, photo, copy, cover, copiedPerson, rendersQueued } = await setup();
    const { user: carol } = await ctx.newUser();
    await ctx.newPartner({ sharedById: bob.id, sharedWithId: carol.id });
    const { asset, face } = await photo();
    const copied = await copy(asset.id);
    await copy(copied.id, carol.id, bob.id);
    expect(rendersQueued()).toEqual([]);

    await cover(face.id);
    await people.passOnThumbnail(alice.id, emma.personGroupId);

    expect((await copiedPerson(bob.id)).thumbnailPath).toBe(FACE);
    expect((await copiedPerson(carol.id)).thumbnailPath).toBe(FACE);
    expect(rendersQueued()).toEqual([]);

    // made again: the copies move to the new file, so the old one has no name left
    await cover(face.id, '/thumbs/alice/emma-2.jpeg');
    await people.passOnThumbnail(alice.id, emma.personGroupId);
    expect((await copiedPerson(carol.id)).thumbnailPath).toBe('/thumbs/alice/emma-2.jpeg');
  });

  it('links in the thumbnail job, and renders only after the recipient picks another face', async () => {
    const { ctx, media, photo, copy, cover, copiedPerson } = await setup();
    const first = await photo();
    const second = await photo();
    await cover(first.face.id);
    await copy(first.asset.id);
    const other = await copy(second.asset.id);
    const render = ctx.getMock(MediaRepository).generatePersonThumbnail;

    const { ownerId, personGroupId } = await copiedPerson();
    await expect(media.handleGeneratePersonThumbnail({ ownerId, personGroupId })).resolves.toBe(JobStatus.Skipped);
    expect(render).not.toHaveBeenCalled();

    const picked = await database
      .selectFrom('asset_face')
      .select('id')
      .where('assetId', '=', other.id)
      .executeTakeFirstOrThrow();
    await database
      .updateTable('person')
      .set({ faceAssetId: picked.id, isFeaturedFaceManual: true })
      .where('ownerId', '=', ownerId)
      .where('personGroupId', '=', personGroupId)
      .execute();
    await expect(media.handleGeneratePersonThumbnail({ ownerId, personGroupId })).resolves.toBe(JobStatus.Success);
    expect(render).toHaveBeenCalledOnce();
    expect((await copiedPerson()).thumbnailPath).not.toBe(FACE);
  });

  it('keeps the shared file when either person is deleted or moved', async () => {
    const { ctx, media, bob, photo, copy, cover, copiedPerson, jobs } = await setup();
    const { asset, face } = await photo();
    await cover(face.id);
    await copy(asset.id);
    const service = PersonService.create(PersonService, media);
    const person = await copiedPerson();

    await expect(service.handlePersonMigration({ ownerId: bob.id, personGroupId: person.personGroupId })).resolves.toBe(
      JobStatus.Skipped,
    );
    expect((await copiedPerson()).thumbnailPath).toBe(FACE);

    await service.cleanupRemovedPeople([{ thumbnailPath: FACE }], bob.id);
    expect(ctx.getMock(StorageRepository).unlink).not.toHaveBeenCalled();
    // FileDelete keeps any path another person still names
    expect(jobs.queue).toHaveBeenCalledWith({ name: JobName.FileDelete, data: { files: [FACE] } });
  });
});
