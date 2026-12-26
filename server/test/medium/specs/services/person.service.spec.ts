import { Kysely, sql } from 'kysely';
import { DateTime } from 'luxon';
import { randomUUID } from 'node:crypto';
import { StorageCore } from 'src/cores/storage.core.js';
import { AssetEditAction, MirrorAxis } from 'src/dtos/editing.dto.js';
import { AssetFaceCreateDto } from 'src/dtos/person.dto.js';
import {
  AssetFileType,
  AssetMetadataKey,
  AssetType,
  AssetVisibility,
  JobName,
  JobStatus,
  MlWorkload,
  SourceType,
} from 'src/enum.js';
import { queueExecution } from 'src/queue/context.js';
import { SqlQueueStore } from 'src/queue/store.js';
import { publicationTransaction } from 'src/queue/transaction.js';
import { QueueExecution } from 'src/queue/types.js';
import { AccessRepository } from 'src/repositories/access.repository.js';
import { AssetEditRepository } from 'src/repositories/asset-edit.repository.js';
import { AssetJobRepository } from 'src/repositories/asset-job.repository.js';
import { AssetRepository } from 'src/repositories/asset.repository.js';
import { ConfigRepository } from 'src/repositories/config.repository.js';
import { CryptoRepository } from 'src/repositories/crypto.repository.js';
import { DatabaseRepository } from 'src/repositories/database.repository.js';
import { EventRepository } from 'src/repositories/event.repository.js';
import { JobRepository } from 'src/repositories/job.repository.js';
import { LoggingRepository } from 'src/repositories/logging.repository.js';
import { MachineLearningRepository } from 'src/repositories/machine-learning.repository.js';
import { MediaRepository } from 'src/repositories/media.repository.js';
import { MlDestinationRepository } from 'src/repositories/ml-destination.repository.js';
import { PersonResetRepository } from 'src/repositories/person-reset.repository.js';
import { PersonRepository } from 'src/repositories/person.repository.js';
import { StorageRepository } from 'src/repositories/storage.repository.js';
import { SystemMetadataRepository } from 'src/repositories/system-metadata.repository.js';
import { DB } from 'src/schema/index.js';
import { up as redetectFacesOfEditedPhotos } from 'src/schema/migrations/1794351387000-RedetectFacesOfEditedPhotos.js';
import { BaseService } from 'src/services/base.service.js';
import { MediaService } from 'src/services/media.service.js';
import { PartnerPeopleService } from 'src/services/partner-people.service.js';
import { PersonService } from 'src/services/person.service.js';
import { JobOf } from 'src/types.js';
import { useRealJobPublication } from 'test/fixtures/job-publication.js';
import { newMediumService } from 'test/medium.factory.js';
import { factory, newEmbedding } from 'test/small.factory.js';
import { getKyselyDB } from 'test/utils.js';

let sharedDatabase: Kysely<DB>;

type PersonHarness = ReturnType<typeof createPersonServiceHarness>;

const createPersonServiceHarness = (database?: Kysely<DB>) => {
  const harness = newMediumService(PersonService, {
    database: database ?? sharedDatabase,
    real: [
      AccessRepository,
      AssetJobRepository,
      ConfigRepository,
      CryptoRepository,
      DatabaseRepository,
      PersonRepository,
      PersonResetRepository,
      AssetRepository,
      AssetEditRepository,
      SystemMetadataRepository,
    ],
    mock: [
      EventRepository,
      JobRepository,
      LoggingRepository,
      StorageRepository,
      MachineLearningRepository,
      MlDestinationRepository,
    ],
  });

  harness.ctx.getMock(EventRepository).emit.mockResolvedValue();
  // Face mutations enqueue generated-text refresh jobs (FL-57)
  harness.ctx.getMock(JobRepository).queue.mockResolvedValue();
  useRealJobPublication(harness.ctx.database, harness.ctx.getMock(JobRepository), [harness.sut]);
  return harness;
};

const createIsolatedHarness = async (): Promise<PersonHarness> => createPersonServiceHarness(await getKyselyDB());

const buildNsfwEnrichment = (flagged: boolean, review?: { action: string; isNsfw: boolean }) => ({
  nsfwDetection: {
    status: 'success',
    result: {
      isNsfw: flagged,
      score: flagged ? 0.95 : 0.05,
      labels: { explicit: flagged ? 0.95 : 0.05 },
    },
    ...(review ? { review } : {}),
  },
});

const buildAxisEmbedding = (axisIndex: number) =>
  JSON.stringify(Array.from({ length: 512 }, (_, idx) => Number(idx === axisIndex)));

const buildDetectedFacePayload = (
  imageWidth: number,
  imageHeight: number,
  boxes: Array<{ x1: number; y1: number; x2: number; y2: number; embedding?: string; score?: number }>,
) => ({
  imageWidth,
  imageHeight,
  faces: boxes.map(({ x1, y1, x2, y2, embedding, score }) => ({
    boundingBox: { x1, y1, x2, y2 },
    embedding: embedding ?? newEmbedding(),
    score: score ?? 1,
  })),
});

const collectOwnerPeople = async (repo: PersonRepository, ownerId: string) => Array.fromAsync(repo.getAll({ ownerId }));

const fetchQueuedRecognitionJobs = async (db: Kysely<DB>, faceIds: [string, string]) => {
  const result = await sql<{
    itemKey: string;
    rootItemKey: string;
    selection: JobOf<JobName.FacialRecognition>;
    state: string;
  }>`select "itemKey", "rootItemKey", data selection, state from job
    where name = ${JobName.FacialRecognition}
    and "itemKey" in (${faceIds[0]}, ${faceIds[1]})`.execute(db);
  return result.rows;
};

type ExpectedBounds = {
  x1: number;
  y1: number;
  x2: number;
  y2: number;
  approximate?: boolean;
};

const expectSingleFaceMatch = async (
  service: PersonService,
  auth: ReturnType<typeof factory.auth>,
  assetId: string,
  personGroupId: string,
  bounds: ExpectedBounds,
) => {
  const facesPromise = service.getFacesById(auth, { id: assetId });
  await expect(facesPromise).resolves.toHaveLength(1);
  const matcher = (value: number) => (bounds.approximate ? expect.closeTo(value, 1) : value);
  await expect(facesPromise).resolves.toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        person: expect.objectContaining({ id: personGroupId }),
        boundingBoxX1: matcher(bounds.x1),
        boundingBoxY1: matcher(bounds.y1),
        boundingBoxX2: matcher(bounds.x2),
        boundingBoxY2: matcher(bounds.y2),
      }),
    ]),
  );
};

beforeAll(async () => {
  sharedDatabase = await getKyselyDB();
});

describe(PersonService.name, () => {
  describe('NSFW privacy controls and timeline counts', () => {
    it('omits people whose only faces belong to private NSFW assets when hide mode is enabled', async () => {
      const { sut, ctx } = await createIsolatedHarness();
      const { user } = await ctx.newUser();
      const { person: cleanPerson } = await ctx.newPerson({ ownerId: user.id, name: 'Safe' });
      const { person: privateOnlyPerson } = await ctx.newPerson({ ownerId: user.id, name: 'NSFW only' });
      const { person: combinedPerson } = await ctx.newPerson({ ownerId: user.id, name: 'Mixed' });

      const { asset: cleanAsset } = await ctx.newAsset({ ownerId: user.id });
      const { asset: privateAsset } = await ctx.newAsset({ ownerId: user.id });
      const { asset: combinedCleanAsset } = await ctx.newAsset({ ownerId: user.id });
      const { asset: combinedPrivateAsset } = await ctx.newAsset({ ownerId: user.id });

      for (const flaggedAsset of [privateAsset, combinedPrivateAsset]) {
        await ctx.newMetadata({
          assetId: flaggedAsset.id,
          key: AssetMetadataKey.MlEnrichment,
          value: buildNsfwEnrichment(true),
        });
      }

      await ctx.newAssetFace({ personGroupId: cleanPerson.personGroupId, assetId: cleanAsset.id });
      await ctx.newAssetFace({ personGroupId: privateOnlyPerson.personGroupId, assetId: privateAsset.id });
      await ctx.newAssetFace({ personGroupId: combinedPerson.personGroupId, assetId: combinedCleanAsset.id });
      await ctx.newAssetFace({ personGroupId: combinedPerson.personGroupId, assetId: combinedPrivateAsset.id });

      const baseAuth = factory.auth({ user });
      const hideNsfwAuth = { ...baseAuth, hideNsfwAssets: true };

      await expect(sut.getAll(baseAuth, { page: 1, size: 100 })).resolves.toEqual(
        expect.objectContaining({
          total: 3,
          people: expect.arrayContaining([
            expect.objectContaining({ id: cleanPerson.personGroupId }),
            expect.objectContaining({ id: privateOnlyPerson.personGroupId }),
            expect.objectContaining({ id: combinedPerson.personGroupId }),
          ]),
        }),
      );

      const filtered = await sut.getAll(hideNsfwAuth, { page: 1, size: 100 });
      expect(filtered.total).toBe(2);
      expect(filtered.people).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ id: cleanPerson.personGroupId }),
          expect.objectContaining({ id: combinedPerson.personGroupId }),
        ]),
      );
      expect(filtered.people).not.toEqual(
        expect.arrayContaining([expect.objectContaining({ id: privateOnlyPerson.personGroupId })]),
      );
    });

    it('restricts detail lookups and excludes NSFW assets from statistics when hide mode is enabled', async () => {
      const { sut, ctx } = await createIsolatedHarness();
      const { user } = await ctx.newUser();
      const { person: privateOnlyPerson } = await ctx.newPerson({ ownerId: user.id, name: 'NSFW only' });
      const { person: combinedPerson } = await ctx.newPerson({ ownerId: user.id, name: 'Mixed' });

      const { asset: privateAsset } = await ctx.newAsset({ ownerId: user.id });
      const { asset: combinedCleanAsset } = await ctx.newAsset({ ownerId: user.id });
      const { asset: combinedPrivateAsset } = await ctx.newAsset({ ownerId: user.id });

      for (const flaggedAsset of [privateAsset, combinedPrivateAsset]) {
        await ctx.newMetadata({
          assetId: flaggedAsset.id,
          key: AssetMetadataKey.MlEnrichment,
          value: buildNsfwEnrichment(true),
        });
      }

      await ctx.newAssetFace({ personGroupId: privateOnlyPerson.personGroupId, assetId: privateAsset.id });
      await ctx.newAssetFace({ personGroupId: combinedPerson.personGroupId, assetId: combinedCleanAsset.id });
      await ctx.newAssetFace({ personGroupId: combinedPerson.personGroupId, assetId: combinedPrivateAsset.id });

      const baseAuth = factory.auth({ user });
      const hideNsfwAuth = { ...baseAuth, hideNsfwAssets: true };

      await expect(sut.getById(hideNsfwAuth, privateOnlyPerson.personGroupId)).rejects.toThrow('Person not found');
      await expect(sut.getById(hideNsfwAuth, combinedPerson.personGroupId)).resolves.toEqual(
        expect.objectContaining({ id: combinedPerson.personGroupId }),
      );
      await expect(sut.getStatistics(baseAuth, combinedPerson.personGroupId)).resolves.toEqual(
        expect.objectContaining({ assets: 2 }),
      );
      await expect(sut.getStatistics(hideNsfwAuth, combinedPerson.personGroupId)).resolves.toEqual(
        expect.objectContaining({ assets: 1 }),
      );
    });

    it('breaks down statistics into unique timeline photos and videos (FL-37)', async () => {
      const { sut, ctx } = await createIsolatedHarness();
      const { user } = await ctx.newUser();
      const { person } = await ctx.newPerson({ ownerId: user.id, name: 'Counted' });

      const { asset: timelinePhoto } = await ctx.newAsset({ ownerId: user.id, type: AssetType.Image });
      const { asset: timelineVideo } = await ctx.newAsset({ ownerId: user.id, type: AssetType.Video });
      const { asset: archivedPhoto } = await ctx.newAsset({
        ownerId: user.id,
        type: AssetType.Image,
        visibility: AssetVisibility.Archive,
      });
      const { asset: deletedVideo } = await ctx.newAsset({
        ownerId: user.id,
        type: AssetType.Video,
        deletedAt: new Date(),
      });

      for (const candidate of [timelinePhoto, timelineVideo, archivedPhoto, deletedVideo]) {
        await ctx.newAssetFace({ personGroupId: person.personGroupId, assetId: candidate.id });
      }
      // Duplicate face occurrences on the same image should not inflate the photo count
      await ctx.newAssetFace({ personGroupId: person.personGroupId, assetId: timelinePhoto.id });

      await expect(sut.getStatistics(factory.auth({ user }), person.personGroupId)).resolves.toEqual({
        assets: 2,
        photos: 1,
        videos: 1,
      });
    });

    it('blocks thumbnails sourced from private NSFW feature faces until switched to a safe face', async () => {
      const { sut, ctx } = await createIsolatedHarness();
      const { user } = await ctx.newUser();
      const { person } = await ctx.newPerson({ ownerId: user.id, thumbnailPath: '/person/thumbnail.jpg' });
      const { asset: safeAsset } = await ctx.newAsset({ ownerId: user.id });
      const { asset: privateAsset } = await ctx.newAsset({ ownerId: user.id });

      await ctx.newMetadata({
        assetId: privateAsset.id,
        key: AssetMetadataKey.MlEnrichment,
        value: buildNsfwEnrichment(true),
      });

      const { assetFace: safeFace } = await ctx.newAssetFace({
        personGroupId: person.personGroupId,
        assetId: safeAsset.id,
      });
      const { assetFace: privateFace } = await ctx.newAssetFace({
        personGroupId: person.personGroupId,
        assetId: privateAsset.id,
      });

      const personRepo = ctx.get(PersonRepository);
      await personRepo.update({
        ownerId: person.ownerId,
        personGroupId: person.personGroupId,
        faceAssetId: privateFace.id,
      });

      const baseAuth = factory.auth({ user });
      const hideNsfwAuth = { ...baseAuth, hideNsfwAssets: true };

      await expect(sut.getThumbnail(baseAuth, person.personGroupId)).resolves.toEqual(
        expect.objectContaining({ path: '/person/thumbnail.jpg' }),
      );
      await expect(sut.getThumbnail(hideNsfwAuth, person.personGroupId)).rejects.toThrow();

      await personRepo.update({
        ownerId: person.ownerId,
        personGroupId: person.personGroupId,
        faceAssetId: safeFace.id,
      });

      await expect(sut.getThumbnail(hideNsfwAuth, person.personGroupId)).resolves.toEqual(
        expect.objectContaining({ path: '/person/thumbnail.jpg' }),
      );
    });
  });

  // FL-1408 (M9): indicate active initial face scanning when no people exist yet
  describe('initial face scan status on empty people list', () => {
    it('reports scanning while previewed assets await face recognition and clears once processed', async () => {
      const { sut, ctx } = createPersonServiceHarness();
      const { user } = await ctx.newUser();
      const auth = factory.auth({ user });
      const { asset } = await ctx.newAsset({ ownerId: user.id });
      await ctx.newJobStatus({ assetId: asset.id, facesRecognizedAt: null });
      await ctx.newAssetFile({ assetId: asset.id, type: AssetFileType.Preview, path: 'waiting-preview.jpg' });

      await expect(sut.getAll(auth, { page: 1, size: 100 })).resolves.toEqual(
        expect.objectContaining({ total: 0, scanning: true }),
      );

      await ctx.newJobStatus({ assetId: asset.id, facesRecognizedAt: new Date().toISOString() });
      await expect(sut.getAll(auth, { page: 1, size: 100 })).resolves.not.toHaveProperty('scanning');
    });
  });

  describe('locked media isolation (FL-34)', () => {
    it('withholds locked and foreign media from correction history evidence unless unlocked by owner (FL-57, FL-195)', async () => {
      // Isolated DB ensures correction records do not spill into later forced-recognition tests
      const { sut, ctx } = await createIsolatedHarness();
      const personRepo = ctx.get(PersonRepository);
      const { user: owner } = await ctx.newUser();
      const { user: partner } = await ctx.newUser({ clusterGroupId: owner.clusterGroupId });
      const { person } = await ctx.newPerson({ ownerId: owner.id });
      await ctx.newPerson({ ownerId: partner.id, personGroupId: person.personGroupId });

      const { asset: ownerLocked } = await ctx.newAsset({ ownerId: owner.id, visibility: AssetVisibility.Locked });
      const { asset: ownerTimeline } = await ctx.newAsset({ ownerId: owner.id });
      const { asset: partnerTimeline } = await ctx.newAsset({ ownerId: partner.id });

      for (const targetAsset of [ownerLocked, ownerTimeline, partnerTimeline]) {
        const { assetFace } = await ctx.newAssetFace({ assetId: targetAsset.id, imageWidth: 100, imageHeight: 100 });
        await personRepo.reassignFace(assetFace.id, person.personGroupId);
        await personRepo.recordFaceCorrections([
          {
            ownerId: owner.id,
            actorId: owner.id,
            action: 'reassign',
            faceId: assetFace.id,
            toPersonId: person.personGroupId,
          },
        ]);
      }

      const standardHistory = await sut.getCorrectionHistory(factory.auth({ user: owner }), person.personGroupId, {
        page: 1,
        size: 25,
      });
      expect(standardHistory.corrections).toHaveLength(3);
      expect(
        standardHistory.corrections.filter((entry) => entry.evidence).map((entry) => entry.evidence!.assetId),
      ).toEqual([ownerTimeline.id]);
      expect(standardHistory.corrections.filter((entry) => entry.evidenceRevoked)).toHaveLength(2);

      // FL-195: an elevated owner session can view their own locked evidence, while foreign media stays revoked
      const elevatedHistory = await sut.getCorrectionHistory(
        factory.auth({ user: owner, session: { hasElevatedPermission: true } }),
        person.personGroupId,
        { page: 1, size: 25 },
      );
      expect(elevatedHistory.corrections).toHaveLength(3);
      expect(
        elevatedHistory.corrections
          .filter((entry) => entry.evidence)
          .map((entry) => entry.evidence!.assetId)
          .toSorted(),
      ).toEqual([ownerLocked.id, ownerTimeline.id].toSorted());
      expect(elevatedHistory.corrections.filter((entry) => entry.evidenceRevoked)).toHaveLength(1);

      // Correction history is scoped to the owner; partners see an empty log
      await expect(
        sut.getCorrectionHistory(factory.auth({ user: partner }), person.personGroupId, { page: 1, size: 25 }),
      ).resolves.toEqual({ corrections: [], hasNextPage: false });
    });

    it('permits deleting a face on owned locked media only with an elevated session', async () => {
      const { sut, ctx } = createPersonServiceHarness();
      const { user } = await ctx.newUser();
      const { asset } = await ctx.newAsset({ ownerId: user.id, visibility: AssetVisibility.Locked });
      const { assetFace } = await ctx.newAssetFace({ assetId: asset.id });

      await expect(sut.deleteFace(factory.auth({ user }), assetFace.id, { force: false })).rejects.toThrow(
        'Not found or no face.delete access',
      );
      await expect(
        sut.deleteFace(factory.auth({ user, session: { hasElevatedPermission: true } }), assetFace.id, {
          force: false,
        }),
      ).resolves.toBeUndefined();
    });
  });

  describe('suppressed people masking (owner decision, September 22, 2026)', () => {
    it('treats suppressed people identically to nonexistent records while locked regardless of photo presence', async () => {
      const { sut, ctx } = await createIsolatedHarness();
      const { user } = await ctx.newUser();
      const { person: photographed } = await ctx.newPerson({ ownerId: user.id, name: 'With photo' });
      const { person: unphotographed } = await ctx.newPerson({ ownerId: user.id, name: 'Without photo' });
      const { person: shown } = await ctx.newPerson({ ownerId: user.id, name: 'Visible' });
      const { asset: suppressedAsset } = await ctx.newAsset({ ownerId: user.id });
      const { asset: visibleAsset } = await ctx.newAsset({ ownerId: user.id });

      await ctx.newAssetFace({ personGroupId: photographed.personGroupId, assetId: suppressedAsset.id });
      await ctx.newAssetFace({ personGroupId: shown.personGroupId, assetId: visibleAsset.id });

      const baseAuth = factory.auth({ user });
      const suppressionFilter = {
        userId: user.id,
        includeNsfw: false,
        tagIds: [],
        personIds: [photographed.personGroupId, unphotographed.personGroupId],
        petIds: [],
        scope: 'owned' as const,
      };
      const lockedAuth = { ...baseAuth, hideNsfwAssets: true, hiddenContent: suppressionFilter };
      const unlockedAuth = { ...baseAuth, suppressedContent: suppressionFilter };

      const notFoundMessage = await sut.getById(lockedAuth, factory.uuid()).catch((error: Error) => error.message);
      expect(notFoundMessage).toBe('Person not found');

      for (const suppressed of [photographed, unphotographed]) {
        await expect(sut.getById(lockedAuth, suppressed.personGroupId)).rejects.toThrow(notFoundMessage);
        await expect(sut.getStatistics(lockedAuth, suppressed.personGroupId)).rejects.toThrow(notFoundMessage);
        await expect(sut.update(lockedAuth, suppressed.personGroupId, { name: 'Renamed' })).rejects.toThrow(
          notFoundMessage,
        );
        await expect(sut.getById(unlockedAuth, suppressed.personGroupId)).resolves.toEqual(
          expect.objectContaining({ id: suppressed.personGroupId }),
        );
      }

      await expect(sut.getById(lockedAuth, shown.personGroupId)).resolves.toEqual(
        expect.objectContaining({ id: shown.personGroupId }),
      );
      await expect(ctx.get(PersonRepository).getByGroupId(unphotographed)).resolves.toEqual(
        expect.objectContaining({ name: 'Without photo' }),
      );
    });
  });

  describe('person deletion', () => {
    it('rejects single-person deletion when caller lacks access', async () => {
      const { sut } = createPersonServiceHarness();
      await expect(sut.delete(factory.auth(), factory.uuid())).rejects.toThrow('Person not found');
    });

    it('removes a single person record and queues its stored thumbnail for deletion', async () => {
      const { sut, ctx } = createPersonServiceHarness();
      const personRepo = ctx.get(PersonRepository);
      const storageMock = ctx.getMock(StorageRepository);
      const { user } = await ctx.newUser();
      const { person } = await ctx.newPerson({ ownerId: user.id });
      const auth = factory.auth({ user });

      await expect(personRepo.getByGroupId(person)).resolves.toEqual(
        expect.objectContaining({ personGroupId: person.personGroupId }),
      );
      await expect(sut.delete(auth, person.personGroupId)).resolves.toBeUndefined();
      await expect(personRepo.getByGroupId(person)).resolves.toBeUndefined();
      expect(storageMock.unlink).not.toHaveBeenCalled();
      expect(ctx.getMock(JobRepository).queue).toHaveBeenCalledWith({
        name: JobName.FileDelete,
        data: { files: [person.thumbnailPath] },
      });
    });

    it('rejects bulk person deletion when caller lacks access', async () => {
      const { sut } = createPersonServiceHarness();
      await expect(sut.deleteAll(factory.auth(), { ids: [factory.uuid()] })).rejects.toThrow(
        'Not found or no person.delete access',
      );
    });

    it('removes all requested people and queues each stored thumbnail for deletion', async () => {
      const { sut, ctx } = createPersonServiceHarness();
      const storageMock = ctx.getMock(StorageRepository);
      const personRepo = ctx.get(PersonRepository);
      const { user } = await ctx.newUser();
      const { person: firstPerson } = await ctx.newPerson({ ownerId: user.id });
      const { person: secondPerson } = await ctx.newPerson({ ownerId: user.id });
      const auth = factory.auth({ user });

      await expect(
        sut.deleteAll(auth, { ids: [firstPerson.personGroupId, secondPerson.personGroupId] }),
      ).resolves.toBeUndefined();
      await expect(personRepo.getByGroupId(firstPerson)).resolves.toBeUndefined();
      await expect(personRepo.getByGroupId(secondPerson)).resolves.toBeUndefined();

      expect(storageMock.unlink).not.toHaveBeenCalled();
      expect(ctx.getMock(JobRepository).queue).toHaveBeenCalledWith({
        name: JobName.FileDelete,
        data: { files: expect.arrayContaining([firstPerson.thumbnailPath, secondPerson.thumbnailPath]) },
      });
    });
  });

  describe('face detection job execution', () => {
    it.each(['empty', 'nonmatching'] as const)(
      'preserves imported faces, people, and feature faces during %s detection output',
      async (detectorOutcome) => {
        const { sut, ctx } = createPersonServiceHarness();
        const { user } = await ctx.newUser();
        const { person } = await ctx.newPerson({ ownerId: user.id, name: 'Imported person', isHidden: true });
        const { asset } = await ctx.newAsset({ ownerId: user.id });
        await ctx.newExif({ assetId: asset.id, description: '' });
        await ctx.newAssetFile({ assetId: asset.id, type: AssetFileType.Preview, path: 'imported-preview.jpg' });

        const { assetFace } = await ctx.newAssetFace({
          assetId: asset.id,
          personGroupId: person.personGroupId,
          sourceType: SourceType.MachineLearning,
          correctedAt: null,
          deletedAt: null,
          imageWidth: 100,
          imageHeight: 100,
          boundingBoxX1: 10,
          boundingBoxY1: 10,
          boundingBoxX2: 30,
          boundingBoxY2: 30,
        });
        await ctx.get(PersonRepository).update({ ...person, faceAssetId: assetFace.id });

        const loadFaces = () =>
          ctx.database.selectFrom('asset_face').selectAll().where('assetId', '=', asset.id).execute();
        const loadPerson = () =>
          ctx.database
            .selectFrom('person')
            .selectAll()
            .where('ownerId', '=', user.id)
            .where('personGroupId', '=', person.personGroupId)
            .executeTakeFirstOrThrow();

        const initialFaces = await loadFaces();
        const initialPerson = await loadPerson();

        ctx
          .getMock(MachineLearningRepository)
          .detectFaces.mockResolvedValue(
            buildDetectedFacePayload(100, 100, detectorOutcome === 'empty' ? [] : [{ x1: 70, y1: 70, x2: 90, y2: 90 }]),
          );

        const queueName = `import-faces-${randomUUID()}`;
        const workerId = randomUUID();
        const runId = randomUUID();
        const queueStore = new SqlQueueStore(ctx.database);
        await queueStore.initialize([queueName], workerId);
        await sql`insert into job_run(id, kind, selection) values (${runId}::uuid, 'immich-import-derived', '{}'::jsonb)`.execute(
          ctx.database,
        );
        await queueStore.enqueue([
          {
            queue: queueName,
            name: JobName.AssetDetectFaces,
            data: { id: asset.id, preserveImportedFaces: true },
            runId,
            itemKey: asset.id,
            rootItemKey: asset.id,
            safeToRetry: true,
            sensitive: false,
            deadlineMs: 60_000,
          },
        ]);
        await queueStore.finishEnumeration(runId);

        ctx.getMock(JobRepository).queueAll.mockResolvedValue();
        const [claimedJob] = await queueStore.claim(queueName, workerId);
        expect(claimedJob).toMatchObject({
          attempt: 1,
          runId,
          data: { id: asset.id, preserveImportedFaces: true },
        });

        const execContext: QueueExecution = {
          claim: claimedJob,
          signal: new AbortController().signal,
          progress: vi.fn(),
          progressUnits: 0,
          adoptions: [],
          followups: [],
          buffering: false,
        };

        await queueExecution.run(execContext, () =>
          sut.handleDetectFaces(claimedJob.data as unknown as JobOf<JobName.AssetDetectFaces>),
        );
        await queueStore.complete(claimedJob, execContext.followups, (tx) =>
          publicationTransaction.run(tx, () =>
            queueExecution.run(execContext, async () => {
              execContext.buffering = true;
              for (const adopt of execContext.adoptions) {
                await adopt(tx);
              }
            }),
          ),
        );

        const updatedFaces = await loadFaces();
        expect(updatedFaces).toEqual(expect.arrayContaining(initialFaces));
        expect(updatedFaces).toHaveLength(detectorOutcome === 'empty' ? 1 : 2);
        expect(await loadPerson()).toEqual(initialPerson);

        const newlyAddedIds = updatedFaces.filter(({ id }) => id !== assetFace.id).map(({ id }) => id);
        const searchRows = await ctx.database
          .selectFrom('face_search')
          .select('faceId')
          .where('faceId', 'in', [assetFace.id, ...newlyAddedIds])
          .execute();
        expect(searchRows.map(({ faceId }) => faceId)).toEqual(newlyAddedIds);

        // Marked recognized so subsequent missing-face scans skip this asset
        await expect(
          ctx.database
            .selectFrom('asset_job_status')
            .select('facesRecognizedAt')
            .where('assetId', '=', asset.id)
            .executeTakeFirstOrThrow(),
        ).resolves.toEqual({ facesRecognizedAt: expect.any(Date) });

        const jobStates = await sql`select state from job where "runId" = ${runId}::uuid`.execute(ctx.database);
        expect(jobStates.rows).toEqual([{ state: 'completed' }]);
        expect(ctx.getMock(JobRepository).queueAll).toHaveBeenCalledTimes(detectorOutcome === 'empty' ? 0 : 1);
      },
    );

    it('drops locally detected faces that vanish while keeping imported faces intact', async () => {
      const { sut, ctx } = createPersonServiceHarness();
      ctx.getMock(JobRepository).queueAll.mockResolvedValue();
      const { user } = await ctx.newUser();
      const { person } = await ctx.newPerson({ ownerId: user.id });
      const { asset } = await ctx.newAsset({ ownerId: user.id });
      await ctx.newExif({ assetId: asset.id, description: '' });
      await ctx.newAssetFile({ assetId: asset.id, type: AssetFileType.Preview, path: 'detected-preview.jpg' });

      const { assetFace: localFace } = await ctx.newAssetFace({
        assetId: asset.id,
        personGroupId: person.personGroupId,
        sourceType: SourceType.MachineLearning,
        imageWidth: 100,
        imageHeight: 100,
        boundingBoxX1: 10,
        boundingBoxY1: 10,
        boundingBoxX2: 30,
        boundingBoxY2: 30,
      });
      // Local detection has an embedding row; imported face does not
      await ctx.database
        .insertInto('face_search')
        .values({ faceId: localFace.id, embedding: newEmbedding() })
        .execute();

      const { assetFace: importedFace } = await ctx.newAssetFace({
        assetId: asset.id,
        personGroupId: person.personGroupId,
        sourceType: SourceType.MachineLearning,
        imageWidth: 100,
        imageHeight: 100,
        boundingBoxX1: 60,
        boundingBoxY1: 60,
        boundingBoxX2: 90,
        boundingBoxY2: 90,
      });

      ctx.getMock(MachineLearningRepository).detectFaces.mockResolvedValue(buildDetectedFacePayload(100, 100, []));

      await expect(sut.handleDetectFaces({ id: asset.id, preserveImportedFaces: true })).resolves.toBe(
        JobStatus.Success,
      );
      expect(
        await ctx.database.selectFrom('asset_face').select('id').where('assetId', '=', asset.id).execute(),
      ).toEqual([{ id: importedFace.id }]);
    });

    it.each([false, true])('keeps overlapping manual faces matched to embeddings (contested=%s)', async (contested) => {
      const { sut, ctx } = createPersonServiceHarness();
      ctx.getMock(JobRepository).queueAll.mockResolvedValue();
      const { user } = await ctx.newUser();
      const { asset } = await ctx.newAsset({ ownerId: user.id });
      await ctx.newExif({ assetId: asset.id, description: '' });
      await ctx.newAssetFile({
        assetId: asset.id,
        type: AssetFileType.Preview,
        isEdited: false,
        path: 'overlapping-preview.jpg',
      });

      const manualBoxes = [
        {
          imageWidth: 800,
          imageHeight: 1000,
          boundingBoxX1: 200,
          boundingBoxY1: 200,
          boundingBoxX2: 400,
          boundingBoxY2: 400,
        },
        {
          imageWidth: 200,
          imageHeight: 250,
          boundingBoxX1: contested ? 60 : 55,
          boundingBoxY1: contested ? 60 : 55,
          boundingBoxX2: contested ? 110 : 105,
          boundingBoxY2: contested ? 110 : 105,
        },
      ];

      const manualFaceIds: string[] = [];
      for (const box of manualBoxes) {
        const { person } = await ctx.newPerson({ ownerId: user.id });
        const { assetFace } = await ctx.newAssetFace({
          ...box,
          assetId: asset.id,
          personGroupId: person.personGroupId,
          sourceType: SourceType.Manual,
        });
        manualFaceIds.push(assetFace.id);
      }

      const loadFaces = () =>
        ctx.database.selectFrom('asset_face').selectAll().where('assetId', '=', asset.id).orderBy('id').execute();
      const loadPeople = () =>
        ctx.database.selectFrom('person').selectAll().where('ownerId', '=', user.id).orderBy('personGroupId').execute();

      const facesSnapshot = await loadFaces();
      const peopleSnapshot = await loadPeople();

      const unitEmbeddings = [buildAxisEmbedding(0), buildAxisEmbedding(1)];
      ctx.getMock(MachineLearningRepository).detectFaces.mockResolvedValue(
        buildDetectedFacePayload(400, 500, [
          {
            ...(contested ? { x1: 105, y1: 105, x2: 205, y2: 205 } : { x1: 100, y1: 100, x2: 200, y2: 200 }),
            embedding: unitEmbeddings[0],
          },
          {
            ...(contested ? { x1: 90, y1: 90, x2: 190, y2: 190 } : { x1: 110, y1: 110, x2: 210, y2: 210 }),
            embedding: unitEmbeddings[1],
          },
        ]),
      );

      await expect(sut.handleDetectFaces({ id: asset.id, preserveImportedFaces: true })).resolves.toBe(
        JobStatus.Success,
      );
      expect(await loadFaces()).toEqual(facesSnapshot);
      expect(await loadPeople()).toEqual(peopleSnapshot);
      expect(
        await ctx.database
          .selectFrom('face_search')
          .select(['faceId', 'embedding'])
          .where('faceId', 'in', manualFaceIds)
          .orderBy('faceId')
          .execute(),
      ).toEqual(
        manualFaceIds
          .map((faceId, idx) => ({ faceId, embedding: unitEmbeddings[contested ? 1 - idx : idx] }))
          .sort((left, right) => left.faceId.localeCompare(right.faceId)),
      );
      expect(ctx.getMock(JobRepository).queueAll).not.toHaveBeenCalled();
    });

    it.each([false, true].flatMap((corrected) => [0.5, 1, 2].map((scale) => ({ corrected, scale }))))(
      'backfills missing face_search embeddings for imported ML faces idempotently (corrected=$corrected, scale=$scale)',
      async ({ corrected, scale }) => {
        const { sut, ctx } = createPersonServiceHarness();
        const { user } = await ctx.newUser();
        const { person } = await ctx.newPerson({ ownerId: user.id });
        const { asset } = await ctx.newAsset({ ownerId: user.id });
        await ctx.newExif({ assetId: asset.id, description: '' });
        await ctx.newAssetFile({
          assetId: asset.id,
          type: AssetFileType.Preview,
          isEdited: false,
          path: 'imported-preview.jpg',
        });

        const { assetFace } = await ctx.newAssetFace({
          assetId: asset.id,
          personGroupId: person.personGroupId,
          sourceType: SourceType.MachineLearning,
          correctedAt: corrected ? new Date() : null,
          deletedAt: null,
        });
        await ctx.get(PersonRepository).update({ ...person, faceAssetId: assetFace.id });

        const loadFace = () =>
          ctx.database.selectFrom('asset_face').selectAll().where('id', '=', assetFace.id).executeTakeFirstOrThrow();
        const loadEmbeddings = () =>
          ctx.database.selectFrom('face_search').selectAll().where('faceId', '=', assetFace.id).execute();
        const loadPerson = () =>
          ctx.database
            .selectFrom('person')
            .selectAll()
            .where('ownerId', '=', user.id)
            .where('personGroupId', '=', person.personGroupId)
            .executeTakeFirstOrThrow();

        const initialFace = await loadFace();
        const initialPerson = await loadPerson();
        expect(await loadEmbeddings()).toEqual([]);

        ctx.getMock(MachineLearningRepository).detectFaces.mockResolvedValue(
          buildDetectedFacePayload(assetFace.imageWidth * scale, assetFace.imageHeight * scale, [
            {
              x1: assetFace.boundingBoxX1 * scale,
              y1: assetFace.boundingBoxY1 * scale,
              x2: assetFace.boundingBoxX2 * scale,
              y2: assetFace.boundingBoxY2 * scale,
              embedding: newEmbedding(),
            },
          ]),
        );

        await expect(sut.handleDetectFaces({ id: asset.id, preserveImportedFaces: true })).resolves.toBe(
          JobStatus.Success,
        );
        expect(await loadEmbeddings()).toEqual([{ faceId: assetFace.id, embedding: expect.any(String) }]);
        expect(await loadFace()).toEqual(initialFace);

        // Second execution upserts the existing embedding without duplicating faces or queueing recognition
        await expect(sut.handleDetectFaces({ id: asset.id, preserveImportedFaces: true })).resolves.toBe(
          JobStatus.Success,
        );
        expect(await loadEmbeddings()).toHaveLength(1);
        expect(
          await ctx.database.selectFrom('asset_face').select('id').where('assetId', '=', asset.id).execute(),
        ).toEqual([{ id: assetFace.id }]);
        expect(await loadFace()).toEqual(initialFace);
        expect(await loadPerson()).toEqual(initialPerson);
        expect(ctx.getMock(JobRepository).queueAll).not.toHaveBeenCalled();
      },
    );

    // FL-1387: face detection runs on the unedited preview so stored boxes align with the original image
    it('detects faces on the unedited preview of a rotated photo and transforms them for display and thumbnails', async () => {
      const { sut, ctx } = createPersonServiceHarness();
      ctx.getMock(JobRepository).queueAll.mockResolvedValue();
      const systemConfig = await ctx.getConfig();
      const { user } = await ctx.newUser();
      const { person } = await ctx.newPerson({ ownerId: user.id });

      // Original 1000x500 image rotated 90 degrees so displayed dimensions are 500x1000
      const { asset } = await ctx.newAsset({ ownerId: user.id, width: 500, height: 1000 });
      await ctx.newExif({ assetId: asset.id, description: '', exifImageWidth: 1000, exifImageHeight: 500 });
      await ctx.newEdits(asset.id, { edits: [{ action: AssetEditAction.Rotate, parameters: { angle: 90 } }] });
      await ctx.newAssetFile({ assetId: asset.id, type: AssetFileType.Preview, isEdited: true, path: 'edited.jpg' });
      await ctx.newAssetFile({ assetId: asset.id, type: AssetFileType.Preview, isEdited: false, path: 'unedited.jpg' });

      ctx
        .getMock(MachineLearningRepository)
        .detectFaces.mockImplementation((_destination, previewPath) =>
          Promise.resolve(
            previewPath === 'edited.jpg'
              ? buildDetectedFacePayload(500, 1000, [{ x1: 100, y1: 100, x2: 300, y2: 300 }])
              : buildDetectedFacePayload(1000, 500, [{ x1: 100, y1: 200, x2: 300, y2: 400 }]),
          ),
        );

      await expect(sut.handleDetectFaces({ id: asset.id })).resolves.toBe(JobStatus.Success);

      expect(ctx.getMock(MachineLearningRepository).detectFaces).toHaveBeenCalledWith(
        expect.objectContaining({ workload: MlWorkload.Face }),
        'unedited.jpg',
        { ...systemConfig.machineLearning.facialRecognition, eyeScores: true },
      );

      const displayedBox = { boundingBoxX1: 100, boundingBoxY1: 100, boundingBoxX2: 300, boundingBoxY2: 300 };
      const auth = factory.auth({ user });
      await expect(sut.getFacesById(auth, { id: asset.id })).resolves.toEqual([
        expect.objectContaining({ ...displayedBox, imageWidth: 500, imageHeight: 1000 }),
      ]);

      // Person thumbnail generation crops from original unedited coordinates
      const [storedFace] = await ctx.database
        .selectFrom('asset_face')
        .select('id')
        .where('assetId', '=', asset.id)
        .execute();
      await ctx.get(PersonRepository).reassignFace(storedFace.id, person.personGroupId);

      StorageCore.reset();
      try {
        const mediaHarness = newMediumService(MediaService, {
          database: ctx.database,
          real: [ConfigRepository, PersonRepository, SystemMetadataRepository],
          mock: [JobRepository, LoggingRepository, MediaRepository, StorageRepository],
        });
        StorageCore.setMediaLocation('/data');
        mediaHarness.ctx.getMock(JobRepository).guardAssetSource.mockResolvedValue();
        mediaHarness.ctx.getMock(StorageRepository).mkdirSync.mockReturnValue(undefined);
        mediaHarness.ctx.getMock(MediaRepository).generatePersonThumbnail.mockResolvedValue({});

        await expect(
          mediaHarness.sut.handleGeneratePersonThumbnail({
            ownerId: user.id,
            personGroupId: person.personGroupId,
            selectionFaceId: storedFace.id,
          }),
        ).resolves.toBe(JobStatus.Success);

        expect(mediaHarness.ctx.getMock(MediaRepository).generatePersonThumbnail).toHaveBeenCalledWith(
          expect.anything(),
          expect.any(Object),
          expect.objectContaining({
            box: { x1: 100, y1: 200, x2: 300, y2: 400 },
            oldWidth: 1000,
            oldHeight: 500,
          }),
          expect.any(String),
        );
      } finally {
        StorageCore.reset();
      }

      // Re-running detection preserves the face identity and assigned person
      await expect(sut.handleDetectFaces({ id: asset.id })).resolves.toBe(JobStatus.Success);
      await expect(sut.getFacesById(auth, { id: asset.id })).resolves.toEqual([
        expect.objectContaining({
          ...displayedBox,
          id: storedFace.id,
          person: expect.objectContaining({ id: person.personGroupId }),
        }),
      ]);
    });

    it('migrates previously cropped face coordinates back to unedited space and hides cropped-out faces', async () => {
      const { sut, ctx } = createPersonServiceHarness();
      ctx.getMock(JobRepository).queueAll.mockResolvedValue();
      const { user } = await ctx.newUser();
      const { person } = await ctx.newPerson({ ownerId: user.id });

      // 1000x500 original cropped to centered 800x400 window
      const { asset } = await ctx.newAsset({ ownerId: user.id, width: 800, height: 400 });
      await ctx.newExif({ assetId: asset.id, description: '', exifImageWidth: 1000, exifImageHeight: 500 });
      await ctx.newEdits(asset.id, {
        edits: [{ action: AssetEditAction.Crop, parameters: { x: 100, y: 50, width: 800, height: 400 } }],
      });
      await ctx.newAssetFile({ assetId: asset.id, type: AssetFileType.Preview, isEdited: true, path: 'edited.jpg' });
      await ctx.newAssetFile({ assetId: asset.id, type: AssetFileType.Preview, isEdited: false, path: 'unedited.jpg' });

      await expect(ctx.get(AssetJobRepository).getForDetectFacesJob(asset.id)).resolves.toMatchObject({
        files: [{ path: 'unedited.jpg' }],
      });

      const croppedBox = { boundingBoxX1: 300, boundingBoxY1: 150, boundingBoxX2: 500, boundingBoxY2: 250 };
      const { assetFace } = await ctx.newAssetFace({
        assetId: asset.id,
        personGroupId: person.personGroupId,
        sourceType: SourceType.MachineLearning,
        imageWidth: 800,
        imageHeight: 400,
        ...croppedBox,
      });
      await ctx.get(PersonRepository).update({ ...person, faceAssetId: assetFace.id });

      ctx.getMock(MachineLearningRepository).detectFaces.mockResolvedValue(
        buildDetectedFacePayload(1000, 500, [
          { x1: 400, y1: 200, x2: 600, y2: 300 },
          // Outside the cropped viewport
          { x1: 10, y1: 100, x2: 60, y2: 150 },
        ]),
      );

      await expect(sut.handleDetectFaces({ id: asset.id })).resolves.toBe(JobStatus.Success);

      await expect(sut.getFacesById(factory.auth({ user }), { id: asset.id })).resolves.toEqual([
        expect.objectContaining({
          ...croppedBox,
          id: assetFace.id,
          imageWidth: 800,
          imageHeight: 400,
          person: expect.objectContaining({ id: person.personGroupId }),
        }),
      ]);

      await expect(
        ctx.database
          .selectFrom('asset_face')
          .select(['boundingBoxX1', 'imageWidth', 'isVisible'])
          .where('assetId', '=', asset.id)
          .orderBy('boundingBoxX1')
          .execute(),
      ).resolves.toEqual([
        { boundingBoxX1: 10, imageWidth: 1000, isVisible: false },
        { boundingBoxX1: 400, imageWidth: 1000, isVisible: true },
      ]);

      expect(ctx.getMock(JobRepository).queueAll).toHaveBeenCalledWith([
        {
          name: JobName.PersonGenerateThumbnail,
          data: { ownerId: user.id, personGroupId: person.personGroupId },
        },
      ]);
    });

    it('clears facesRecognizedAt via FL-1387 migration only for assets last scanned on an edited preview', async () => {
      const { ctx } = await createIsolatedHarness();
      const { user } = await ctx.newUser();
      const scannedTimestamp = new Date('2026-11-01T12:00:00Z');

      const seedScannedAsset = async (editedTimestamp?: string) => {
        const { asset } = await ctx.newAsset({ ownerId: user.id });
        await ctx.newAssetFile({ assetId: asset.id, type: AssetFileType.Preview, path: `${asset.id}.jpg` });
        if (editedTimestamp) {
          const editedPath = `${asset.id}_edited.jpg`;
          await ctx.newAssetFile({ assetId: asset.id, type: AssetFileType.Preview, isEdited: true, path: editedPath });
          await ctx.database
            .updateTable('asset_file')
            .set({ createdAt: new Date(editedTimestamp) })
            .where('path', '=', editedPath)
            .execute();
        }
        await ctx.get(AssetRepository).upsertJobStatus({ assetId: asset.id, facesRecognizedAt: scannedTimestamp });
        return asset.id;
      };

      const uneditedAssetId = await seedScannedAsset();
      const editedBeforeScanId = await seedScannedAsset('2026-10-31T12:00:00Z');
      const editedAfterScanId = await seedScannedAsset('2026-11-02T12:00:00Z');
      // Assets carrying imported faces (without embeddings) must not be queued for destructive redetection
      const importedFaceAssetId = await seedScannedAsset('2026-10-31T12:00:00Z');
      await ctx.newAssetFace({ assetId: importedFaceAssetId, sourceType: SourceType.MachineLearning });

      await redetectFacesOfEditedPhotos(ctx.database);

      const statusRows = await ctx.database
        .selectFrom('asset_job_status')
        .select(['assetId', 'facesRecognizedAt'])
        .execute();
      expect(Object.fromEntries(statusRows.map((entry) => [entry.assetId, entry.facesRecognizedAt]))).toEqual({
        [uneditedAssetId]: scannedTimestamp,
        [editedBeforeScanId]: null,
        [editedAfterScanId]: scannedTimestamp,
        [importedFaceAssetId]: scannedTimestamp,
      });
    });
  });

  describe('forced facial recognition queueing', () => {
    it('enqueues pending recognition jobs for every owner without deleting existing people beforehand', async () => {
      const { sut, ctx } = createPersonServiceHarness();
      const jobMock = ctx.getMock(JobRepository);
      ctx.getMock(StorageRepository).unlink.mockResolvedValue();
      jobMock.waitForQueueCompletion.mockResolvedValue();
      jobMock.getJobCounts.mockResolvedValue({ active: 0, waiting: 0, completed: 0, delayed: 0, failed: 0, paused: 0 });
      jobMock.queueAll.mockResolvedValue();

      const { user: ownerA } = await ctx.newUser();
      const { user: ownerB } = await ctx.newUser();
      const { asset: assetA } = await ctx.newAsset({ ownerId: ownerA.id });
      const { asset: assetB } = await ctx.newAsset({ ownerId: ownerB.id });
      const { person: personA } = await ctx.newPerson({ ownerId: ownerA.id });
      const { person: personB } = await ctx.newPerson({ ownerId: ownerB.id });
      const { assetFace: faceA } = await ctx.newAssetFace({
        assetId: assetA.id,
        personGroupId: personA.personGroupId,
      });
      const { assetFace: faceB } = await ctx.newAssetFace({
        assetId: assetB.id,
        personGroupId: personB.personGroupId,
      });

      await sut.handleQueueRecognizeFaces({ force: true });

      await expect(
        ctx.database
          .selectFrom('person')
          .select(['ownerId', 'personGroupId'])
          .where('ownerId', 'in', [ownerA.id, ownerB.id])
          .orderBy('ownerId')
          .execute(),
      ).resolves.toEqual(
        [
          { ownerId: ownerA.id, personGroupId: personA.personGroupId },
          { ownerId: ownerB.id, personGroupId: personB.personGroupId },
        ].toSorted((a, b) => a.ownerId.localeCompare(b.ownerId)),
      );

      await expect(
        ctx.database
          .selectFrom('asset_face')
          .select(['id', 'personGroupId'])
          .where('id', 'in', [faceA.id, faceB.id])
          .orderBy('id')
          .execute(),
      ).resolves.toEqual(
        [
          { id: faceA.id, personGroupId: personA.personGroupId },
          { id: faceB.id, personGroupId: personB.personGroupId },
        ].toSorted((a, b) => a.id.localeCompare(b.id)),
      );

      const queuedJobs = await fetchQueuedRecognitionJobs(ctx.database, [faceA.id, faceB.id]);
      expect(queuedJobs).toHaveLength(2);
      expect(queuedJobs).toEqual(
        expect.arrayContaining([
          {
            itemKey: faceA.id,
            rootItemKey: assetA.id,
            selection: { id: faceA.id, deferred: false, force: true },
            state: 'pending',
          },
          {
            itemKey: faceB.id,
            rootItemKey: assetB.id,
            selection: { id: faceB.id, deferred: false, force: true },
            state: 'pending',
          },
        ]),
      );
      expect(jobMock.queueAll).not.toHaveBeenCalled();
    });

    it('restricts forced recognition queueing to the requested cluster group while leaving people intact', async () => {
      const { sut, ctx } = createPersonServiceHarness();
      const jobMock = ctx.getMock(JobRepository);
      ctx.getMock(StorageRepository).unlink.mockResolvedValue();
      jobMock.waitForQueueCompletion.mockResolvedValue();
      jobMock.getJobCounts.mockResolvedValue({ active: 0, waiting: 0, completed: 0, delayed: 0, failed: 0, paused: 0 });
      jobMock.queueAll.mockResolvedValue();

      const { user: targetOwner } = await ctx.newUser();
      const { user: otherOwner } = await ctx.newUser();
      const { asset: targetAsset } = await ctx.newAsset({ ownerId: targetOwner.id });
      const { asset: otherAsset } = await ctx.newAsset({ ownerId: otherOwner.id });
      const { person: targetPerson } = await ctx.newPerson({ ownerId: targetOwner.id });
      const { person: otherPerson } = await ctx.newPerson({ ownerId: otherOwner.id });
      const { assetFace: targetFace } = await ctx.newAssetFace({
        assetId: targetAsset.id,
        personGroupId: targetPerson.personGroupId,
      });
      const { assetFace: otherFace } = await ctx.newAssetFace({
        assetId: otherAsset.id,
        personGroupId: otherPerson.personGroupId,
      });

      await sut.handleQueueRecognizeFaces({ force: true, clusterGroupId: targetOwner.clusterGroupId });

      await expect(
        ctx.database
          .selectFrom('person')
          .select(['ownerId', 'personGroupId'])
          .where('ownerId', 'in', [targetOwner.id, otherOwner.id])
          .orderBy('ownerId')
          .execute(),
      ).resolves.toEqual(
        [
          { ownerId: targetOwner.id, personGroupId: targetPerson.personGroupId },
          { ownerId: otherOwner.id, personGroupId: otherPerson.personGroupId },
        ].toSorted((a, b) => a.ownerId.localeCompare(b.ownerId)),
      );

      await expect(
        ctx.database
          .selectFrom('asset_face')
          .select(['id', 'personGroupId'])
          .where('id', 'in', [targetFace.id, otherFace.id])
          .orderBy('id')
          .execute(),
      ).resolves.toEqual(
        [
          { id: targetFace.id, personGroupId: targetPerson.personGroupId },
          { id: otherFace.id, personGroupId: otherPerson.personGroupId },
        ].toSorted((a, b) => a.id.localeCompare(b.id)),
      );

      const queuedJobs = await fetchQueuedRecognitionJobs(ctx.database, [targetFace.id, otherFace.id]);
      expect(queuedJobs).toEqual([
        {
          itemKey: targetFace.id,
          rootItemKey: targetAsset.id,
          selection: { id: targetFace.id, deferred: false, force: true },
          state: 'pending',
        },
      ]);
      expect(queuedJobs.some(({ itemKey }) => itemKey === otherFace.id)).toBe(false);
      expect(jobMock.queueAll).not.toHaveBeenCalled();
    });
  });

  describe('merging people and cluster groups', () => {
    it.each(['mapping failure', 'deletion failure', 'queue failure'] as const)(
      'maintains consistent partner person link ownership on %s',
      async (failureKind) => {
        const { sut, ctx } = createPersonServiceHarness();
        const { user } = await ctx.newUser();
        const auth = factory.auth({ user });
        const { person: primaryPerson } = await ctx.newPerson({ ownerId: user.id, name: 'Alice' });
        const { person: absorbedPerson } = await ctx.newPerson({ ownerId: user.id, name: 'Alicia' });
        const { asset } = await ctx.newAsset({ ownerId: user.id });
        const { assetFace: existingFace } = await ctx.newAssetFace({
          assetId: asset.id,
          personGroupId: absorbedPerson.personGroupId,
        });
        const { user: partnerOwner } = await ctx.newUser();
        const { person: partnerSourcePerson } = await ctx.newPerson({ ownerId: partnerOwner.id, name: 'Alice' });

        const personRepo = ctx.get(PersonRepository);
        await personRepo.savePartnerPersonLink({
          ownerId: user.id,
          sourcePersonGroupId: partnerSourcePerson.personGroupId,
          personGroupId: absorbedPerson.personGroupId,
          kind: 'created',
          partnerSharedById: partnerOwner.id,
          correctionId: null,
        });

        ctx.getMock(StorageRepository).unlink.mockResolvedValue();
        const jobMock = ctx.getMock(JobRepository);

        const baseRepoint = personRepo.repointPartnerPersonLinks.bind(personRepo);
        const repointSpy =
          failureKind === 'mapping failure'
            ? vi.spyOn(personRepo, 'repointPartnerPersonLinks').mockImplementationOnce(async (...args) => {
                await baseRepoint(...args);
                throw new Error('mapping failed');
              })
            : undefined;

        const baseDelete = personRepo.delete.bind(personRepo);
        const deleteSpy =
          failureKind === 'deletion failure'
            ? vi.spyOn(personRepo, 'delete').mockImplementationOnce(async (...args) => {
                await baseDelete(...args);
                throw new Error('deletion failed');
              })
            : undefined;

        if (failureKind === 'queue failure') {
          jobMock.queue.mockRejectedValueOnce(new Error('queue failed'));
        }

        let mergeOutcome;
        try {
          mergeOutcome = await sut.mergePeople(auth, {
            ids: [primaryPerson.personGroupId, absorbedPerson.personGroupId],
          });
        } finally {
          repointSpy?.mockRestore();
          deleteSpy?.mockRestore();
        }

        if (failureKind !== 'queue failure') {
          expect(mergeOutcome).toEqual([{ id: absorbedPerson.personGroupId, success: false, error: 'unknown' }]);
          expect((await personRepo.getFaceById(existingFace.id, { viewingUserId: user.id })).personGroupId).toBe(
            absorbedPerson.personGroupId,
          );
          expect(
            (await personRepo.getPartnerPersonLink(user.id, partnerSourcePerson.personGroupId))?.personGroupId,
          ).toBe(absorbedPerson.personGroupId);
          expect(ctx.getMock(StorageRepository).unlink).not.toHaveBeenCalled();
          expect(jobMock.queue).not.toHaveBeenCalled();
          return;
        }

        expect(mergeOutcome).toEqual([{ id: absorbedPerson.personGroupId, success: true }]);
        expect((await personRepo.getPartnerPersonLink(user.id, partnerSourcePerson.personGroupId))?.personGroupId).toBe(
          primaryPerson.personGroupId,
        );

        const { asset: sharedSource } = await ctx.newAsset({ ownerId: partnerOwner.id });
        const { asset: copiedTarget } = await ctx.newAsset({ ownerId: user.id });
        await ctx.newAssetFace({ assetId: sharedSource.id, personGroupId: partnerSourcePerson.personGroupId });

        await BaseService.create(PartnerPeopleService, sut).copyFaces({
          sourceAssetId: sharedSource.id,
          targetAssetId: copiedTarget.id,
          targetOwnerId: user.id,
          partnerSharedById: partnerOwner.id,
        });
        expect(await personRepo.getFaces(copiedTarget.id, { viewingUserId: user.id })).toEqual([
          expect.objectContaining({ personGroupId: primaryPerson.personGroupId }),
        ]);
      },
    );

    it("merges an owner's differently named people in input order and retains the target name", async () => {
      const { sut, ctx } = createPersonServiceHarness();
      const { user } = await ctx.newUser();
      const { person: targetPerson } = await ctx.newPerson({ ownerId: user.id, name: 'Alice' });
      const { person: sourcePerson } = await ctx.newPerson({ ownerId: user.id, name: 'Alicia' });
      const { asset } = await ctx.newAsset({ ownerId: user.id });
      await ctx.newAssetFace({ assetId: asset.id, personGroupId: sourcePerson.personGroupId });
      ctx.getMock(StorageRepository).unlink.mockResolvedValue();

      await expect(
        sut.mergePeople(factory.auth({ user }), { ids: [targetPerson.personGroupId, sourcePerson.personGroupId] }),
      ).resolves.toEqual([{ id: sourcePerson.personGroupId, success: true }]);

      const personRepo = ctx.get(PersonRepository);
      await expect(
        personRepo.getByGroupId({ ownerId: user.id, personGroupId: targetPerson.personGroupId }),
      ).resolves.toMatchObject({ name: 'Alice' });
      await expect(personRepo.getFaces(asset.id, { viewingUserId: user.id })).resolves.toEqual([
        expect.objectContaining({ personGroupId: targetPerson.personGroupId }),
      ]);
    });

    it('propagates a merge across compatible people belonging to co-clustered users', async () => {
      const { sut, ctx } = createPersonServiceHarness();
      const { user: primaryUser } = await ctx.newUser();
      const { user: companionUser } = await ctx.newUser({ clusterGroupId: primaryUser.clusterGroupId });
      const { person: targetPerson } = await ctx.newPerson({ ownerId: primaryUser.id, name: undefined });
      const { person: sourcePerson } = await ctx.newPerson({ ownerId: primaryUser.id });

      await ctx.newPerson({ ownerId: companionUser.id, personGroupId: targetPerson.personGroupId });
      await ctx.newPerson({ ownerId: companionUser.id, personGroupId: sourcePerson.personGroupId, name: undefined });

      const { asset: companionAsset } = await ctx.newAsset({ ownerId: companionUser.id });
      await ctx.newAssetFace({ assetId: companionAsset.id, personGroupId: sourcePerson.personGroupId });
      ctx.getMock(StorageRepository).unlink.mockResolvedValue();

      await sut.mergePeople(factory.auth({ user: primaryUser }), {
        ids: [targetPerson.personGroupId, sourcePerson.personGroupId],
      });

      const personRepo = ctx.get(PersonRepository);
      expect(await collectOwnerPeople(personRepo, primaryUser.id)).toEqual([
        expect.objectContaining({ personGroupId: targetPerson.personGroupId }),
      ]);
      expect(await collectOwnerPeople(personRepo, companionUser.id)).toEqual([
        expect.objectContaining({ personGroupId: targetPerson.personGroupId }),
      ]);
      await expect(personRepo.getFaces(companionAsset.id, { viewingUserId: companionAsset.ownerId })).resolves.toEqual([
        expect.objectContaining({ personGroupId: targetPerson.personGroupId }),
      ]);
    });

    it("leaves another cluster member's people unmerged when they have conflicting names", async () => {
      const { sut, ctx } = createPersonServiceHarness();
      const { user: primaryUser } = await ctx.newUser();
      const { user: companionUser } = await ctx.newUser({ clusterGroupId: primaryUser.clusterGroupId });
      const { person: targetPerson } = await ctx.newPerson({ ownerId: primaryUser.id });
      const { person: sourcePerson } = await ctx.newPerson({ ownerId: primaryUser.id });

      await ctx.newPerson({ ownerId: companionUser.id, personGroupId: targetPerson.personGroupId, name: 'Person 1' });
      await ctx.newPerson({ ownerId: companionUser.id, personGroupId: sourcePerson.personGroupId, name: 'Person 2' });
      ctx.getMock(StorageRepository).unlink.mockResolvedValue();

      await sut.mergePeople(factory.auth({ user: primaryUser }), {
        ids: [targetPerson.personGroupId, sourcePerson.personGroupId],
      });

      const personRepo = ctx.get(PersonRepository);
      expect(await collectOwnerPeople(personRepo, primaryUser.id)).toEqual([
        expect.objectContaining({ personGroupId: targetPerson.personGroupId }),
      ]);
      expect(await collectOwnerPeople(personRepo, companionUser.id)).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ personGroupId: targetPerson.personGroupId }),
          expect.objectContaining({ personGroupId: sourcePerson.personGroupId }),
        ]),
      );
    });

    it("leaves another cluster member's people unmerged when they have conflicting birth dates", async () => {
      const { sut, ctx } = createPersonServiceHarness();
      const { user: primaryUser } = await ctx.newUser();
      const { user: companionUser } = await ctx.newUser({ clusterGroupId: primaryUser.clusterGroupId });
      const { person: targetPerson } = await ctx.newPerson({ ownerId: primaryUser.id });
      const { person: sourcePerson } = await ctx.newPerson({ ownerId: primaryUser.id });

      await ctx.newPerson({
        ownerId: companionUser.id,
        personGroupId: targetPerson.personGroupId,
        birthDate: DateTime.now().minus({ years: 1 }).toJSDate(),
      });
      await ctx.newPerson({
        ownerId: companionUser.id,
        personGroupId: sourcePerson.personGroupId,
        birthDate: DateTime.now().minus({ years: 2 }).toJSDate(),
      });
      ctx.getMock(StorageRepository).unlink.mockResolvedValue();

      await sut.mergePeople(factory.auth({ user: primaryUser }), {
        ids: [targetPerson.personGroupId, sourcePerson.personGroupId],
      });

      const personRepo = ctx.get(PersonRepository);
      expect(await collectOwnerPeople(personRepo, primaryUser.id)).toEqual([
        expect.objectContaining({ personGroupId: targetPerson.personGroupId }),
      ]);
      expect(await collectOwnerPeople(personRepo, companionUser.id)).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ personGroupId: targetPerson.personGroupId }),
          expect.objectContaining({ personGroupId: sourcePerson.personGroupId }),
        ]),
      );
    });

    it("does not fold another cluster member's person into a group they do not own", async () => {
      const { sut, ctx } = createPersonServiceHarness();
      const { user: primaryUser } = await ctx.newUser();
      const { user: companionUser } = await ctx.newUser({ clusterGroupId: primaryUser.clusterGroupId });
      const { person: targetPerson } = await ctx.newPerson({ ownerId: primaryUser.id });
      const { person: sourcePerson } = await ctx.newPerson({ ownerId: primaryUser.id });

      await ctx.newPerson({ ownerId: companionUser.id, personGroupId: sourcePerson.personGroupId });
      const { asset: companionAsset } = await ctx.newAsset({ ownerId: companionUser.id });
      await ctx.newAssetFace({ assetId: companionAsset.id, personGroupId: sourcePerson.personGroupId });
      ctx.getMock(StorageRepository).unlink.mockResolvedValue();

      await sut.mergePeople(factory.auth({ user: primaryUser }), {
        ids: [targetPerson.personGroupId, sourcePerson.personGroupId],
      });

      const personRepo = ctx.get(PersonRepository);
      expect(await collectOwnerPeople(personRepo, primaryUser.id)).toEqual([
        expect.objectContaining({ personGroupId: targetPerson.personGroupId }),
      ]);
      expect(await collectOwnerPeople(personRepo, companionUser.id)).toEqual([
        expect.objectContaining({ personGroupId: sourcePerson.personGroupId }),
      ]);
      await expect(personRepo.getFaces(companionAsset.id, { viewingUserId: companionAsset.ownerId })).resolves.toEqual([
        expect.objectContaining({ personGroupId: sourcePerson.personGroupId }),
      ]);
    });
  });

  describe('manual face creation and edit coordinate transforms', () => {
    it('persists and reads back exact coordinates on an unedited asset', async () => {
      const { sut, ctx } = createPersonServiceHarness();
      const { user } = await ctx.newUser();
      const { person } = await ctx.newPerson({ ownerId: user.id });
      const { asset } = await ctx.newAsset({ id: factory.uuid(), ownerId: user.id, width: 200, height: 200 });
      await ctx.newExif({ assetId: asset.id, exifImageWidth: 200, exifImageHeight: 200 });
      ctx.getMock(JobRepository).queueAll.mockResolvedValue();

      const auth = factory.auth({ user });
      const payload: AssetFaceCreateDto = {
        imageWidth: 200,
        imageHeight: 200,
        x: 50,
        y: 50,
        width: 150,
        height: 150,
        personId: person.personGroupId,
        assetId: asset.id,
      };

      await sut.createFace(auth, payload);
      await expectSingleFaceMatch(sut, auth, asset.id, person.personGroupId, {
        x1: 50,
        y1: 50,
        x2: 200,
        y2: 200,
      });
    });

    it('inverts and reapplies coordinates across a crop edit', async () => {
      const { sut, ctx } = createPersonServiceHarness();
      const { user } = await ctx.newUser();
      const { person } = await ctx.newPerson({ ownerId: user.id });
      const { asset } = await ctx.newAsset({ id: factory.uuid(), ownerId: user.id, width: 150, height: 200 });
      await ctx.newExif({ assetId: asset.id, exifImageWidth: 200, exifImageHeight: 200 });
      ctx.getMock(JobRepository).queueAll.mockResolvedValue();

      await ctx.newEdits(asset.id, {
        edits: [{ action: AssetEditAction.Crop, parameters: { x: 50, y: 50, width: 150, height: 200 } }],
      });

      const auth = factory.auth({ user });
      await sut.createFace(auth, {
        imageWidth: 150,
        imageHeight: 200,
        x: 0,
        y: 0,
        width: 100,
        height: 100,
        personId: person.personGroupId,
        assetId: asset.id,
      });

      await expectSingleFaceMatch(sut, auth, asset.id, person.personGroupId, {
        x1: 0,
        y1: 0,
        x2: 100,
        y2: 100,
      });

      await ctx.newEdits(asset.id, { edits: [] });
      await expectSingleFaceMatch(sut, auth, asset.id, person.personGroupId, {
        x1: 50,
        y1: 50,
        x2: 150,
        y2: 150,
      });
    });

    it('inverts and reapplies coordinates across a 90-degree rotation', async () => {
      const { sut, ctx } = createPersonServiceHarness();
      const { user } = await ctx.newUser();
      const { person } = await ctx.newPerson({ ownerId: user.id });
      const { asset } = await ctx.newAsset({ id: factory.uuid(), ownerId: user.id, width: 100, height: 200 });
      await ctx.newExif({ assetId: asset.id, exifImageWidth: 200, exifImageHeight: 100 });
      ctx.getMock(JobRepository).queueAll.mockResolvedValue();

      await ctx.newEdits(asset.id, {
        edits: [{ action: AssetEditAction.Rotate, parameters: { angle: 90 } }],
      });

      const auth = factory.auth({ user });
      await sut.createFace(auth, {
        imageWidth: 100,
        imageHeight: 200,
        x: 25,
        y: 50,
        width: 10,
        height: 10,
        personId: person.personGroupId,
        assetId: asset.id,
      });

      await expectSingleFaceMatch(sut, auth, asset.id, person.personGroupId, {
        x1: 25,
        y1: 50,
        x2: 35,
        y2: 60,
        approximate: true,
      });

      await ctx.newEdits(asset.id, { edits: [] });
      await expectSingleFaceMatch(sut, auth, asset.id, person.personGroupId, {
        x1: 50,
        y1: 65,
        x2: 60,
        y2: 75,
      });
    });

    it('inverts and reapplies coordinates across a horizontal mirror', async () => {
      const { sut, ctx } = createPersonServiceHarness();
      const { user } = await ctx.newUser();
      const { person } = await ctx.newPerson({ ownerId: user.id });
      const { asset } = await ctx.newAsset({ id: factory.uuid(), ownerId: user.id, width: 200, height: 100 });
      await ctx.newExif({ assetId: asset.id, exifImageWidth: 200, exifImageHeight: 100 });
      ctx.getMock(JobRepository).queueAll.mockResolvedValue();

      await ctx.newEdits(asset.id, {
        edits: [{ action: AssetEditAction.Mirror, parameters: { axis: MirrorAxis.Horizontal } }],
      });

      const auth = factory.auth({ user });
      await sut.createFace(auth, {
        imageWidth: 200,
        imageHeight: 100,
        x: 50,
        y: 25,
        width: 100,
        height: 50,
        personId: person.personGroupId,
        assetId: asset.id,
      });

      await expectSingleFaceMatch(sut, auth, asset.id, person.personGroupId, {
        x1: 50,
        y1: 25,
        x2: 150,
        y2: 75,
      });

      await ctx.newEdits(asset.id, { edits: [] });
      await expectSingleFaceMatch(sut, auth, asset.id, person.personGroupId, {
        x1: 50,
        y1: 25,
        x2: 150,
        y2: 75,
      });
    });

    it('inverts and reapplies coordinates across combined crop and rotation edits', async () => {
      const { sut, ctx } = createPersonServiceHarness();
      const { user } = await ctx.newUser();
      const { person } = await ctx.newPerson({ ownerId: user.id });
      const { asset } = await ctx.newAsset({ id: factory.uuid(), ownerId: user.id, width: 200, height: 150 });
      await ctx.newExif({ assetId: asset.id, exifImageWidth: 200, exifImageHeight: 200 });
      ctx.getMock(JobRepository).queueAll.mockResolvedValue();

      await ctx.newEdits(asset.id, {
        edits: [
          { action: AssetEditAction.Crop, parameters: { x: 50, y: 0, width: 150, height: 200 } },
          { action: AssetEditAction.Rotate, parameters: { angle: 90 } },
        ],
      });

      const auth = factory.auth({ user });
      await sut.createFace(auth, {
        imageWidth: 200,
        imageHeight: 150,
        x: 50,
        y: 25,
        width: 10,
        height: 20,
        personId: person.personGroupId,
        assetId: asset.id,
      });

      await expectSingleFaceMatch(sut, auth, asset.id, person.personGroupId, {
        x1: 50,
        y1: 25,
        x2: 60,
        y2: 45,
        approximate: true,
      });

      await ctx.newEdits(asset.id, { edits: [] });
      await expectSingleFaceMatch(sut, auth, asset.id, person.personGroupId, {
        x1: 75,
        y1: 140,
        x2: 95,
        y2: 150,
      });
    });

    it('inverts and reapplies coordinates across combined crop and horizontal mirror edits', async () => {
      const { sut, ctx } = createPersonServiceHarness();
      const { user } = await ctx.newUser();
      const { person } = await ctx.newPerson({ ownerId: user.id });
      const { asset } = await ctx.newAsset({ id: factory.uuid(), ownerId: user.id, width: 150, height: 100 });
      await ctx.newExif({ assetId: asset.id, exifImageWidth: 200, exifImageHeight: 100 });
      ctx.getMock(JobRepository).queueAll.mockResolvedValue();

      await ctx.newEdits(asset.id, {
        edits: [
          { action: AssetEditAction.Crop, parameters: { x: 50, y: 0, width: 150, height: 100 } },
          { action: AssetEditAction.Mirror, parameters: { axis: MirrorAxis.Horizontal } },
        ],
      });

      const auth = factory.auth({ user });
      await sut.createFace(auth, {
        imageWidth: 150,
        imageHeight: 100,
        x: 25,
        y: 25,
        width: 75,
        height: 50,
        personId: person.personGroupId,
        assetId: asset.id,
      });

      await expectSingleFaceMatch(sut, auth, asset.id, person.personGroupId, {
        x1: 25,
        y1: 25,
        x2: 100,
        y2: 75,
      });

      await ctx.newEdits(asset.id, { edits: [] });
      await expectSingleFaceMatch(sut, auth, asset.id, person.personGroupId, {
        x1: 100,
        y1: 25,
        x2: 175,
        y2: 75,
      });
    });

    it('inverts and reapplies coordinates across combined rotation and horizontal mirror edits', async () => {
      const { sut, ctx } = createPersonServiceHarness();
      const { user } = await ctx.newUser();
      const { person } = await ctx.newPerson({ ownerId: user.id });
      const { asset } = await ctx.newAsset({ id: factory.uuid(), ownerId: user.id, width: 200, height: 150 });
      await ctx.newExif({ assetId: asset.id, exifImageWidth: 150, exifImageHeight: 200 });
      ctx.getMock(JobRepository).queueAll.mockResolvedValue();

      await ctx.newEdits(asset.id, {
        edits: [
          { action: AssetEditAction.Rotate, parameters: { angle: 90 } },
          { action: AssetEditAction.Mirror, parameters: { axis: MirrorAxis.Horizontal } },
        ],
      });

      const auth = factory.auth({ user });
      await sut.createFace(auth, {
        imageWidth: 200,
        imageHeight: 150,
        x: 50,
        y: 25,
        width: 15,
        height: 20,
        personId: person.personGroupId,
        assetId: asset.id,
      });

      await expectSingleFaceMatch(sut, auth, asset.id, person.personGroupId, {
        x1: 50,
        y1: 25,
        x2: 65,
        y2: 45,
        approximate: true,
      });

      await ctx.newEdits(asset.id, { edits: [] });
      await expectSingleFaceMatch(sut, auth, asset.id, person.personGroupId, {
        x1: 25,
        y1: 50,
        x2: 45,
        y2: 65,
      });
    });

    it('inverts and reapplies coordinates across crop, 270-degree rotation, and mirror edits', async () => {
      const { sut, ctx } = createPersonServiceHarness();
      const { user } = await ctx.newUser();
      const { person } = await ctx.newPerson({ ownerId: user.id });
      const { asset } = await ctx.newAsset({ id: factory.uuid(), ownerId: user.id, width: 150, height: 100 });
      await ctx.newExif({ assetId: asset.id, exifImageWidth: 200, exifImageHeight: 200 });
      ctx.getMock(JobRepository).queueAll.mockResolvedValue();

      await ctx.newEdits(asset.id, {
        edits: [
          { action: AssetEditAction.Crop, parameters: { x: 50, y: 25, width: 100, height: 150 } },
          { action: AssetEditAction.Rotate, parameters: { angle: 270 } },
          { action: AssetEditAction.Mirror, parameters: { axis: MirrorAxis.Horizontal } },
        ],
      });

      const auth = factory.auth({ user });
      await sut.createFace(auth, {
        imageWidth: 150,
        imageHeight: 150,
        x: 25,
        y: 50,
        width: 75,
        height: 50,
        personId: person.personGroupId,
        assetId: asset.id,
      });

      await expectSingleFaceMatch(sut, auth, asset.id, person.personGroupId, {
        x1: 25,
        y1: 49,
        x2: 99,
        y2: 100,
      });

      await ctx.newEdits(asset.id, { edits: [] });
      await expectSingleFaceMatch(sut, auth, asset.id, person.personGroupId, {
        x1: 50,
        y1: 75,
        x2: 100,
        y2: 150,
      });
    });

    it('inverts and reapplies coordinates across chained horizontal and vertical mirrors', async () => {
      const { sut, ctx } = createPersonServiceHarness();
      const { user } = await ctx.newUser();
      const { person } = await ctx.newPerson({ ownerId: user.id });
      const { asset } = await ctx.newAsset({ id: factory.uuid(), ownerId: user.id, width: 100, height: 100 });
      await ctx.newExif({ assetId: asset.id, exifImageWidth: 100, exifImageHeight: 100 });
      ctx.getMock(JobRepository).queueAll.mockResolvedValue();

      await ctx.newEdits(asset.id, {
        edits: [
          { action: AssetEditAction.Mirror, parameters: { axis: MirrorAxis.Horizontal } },
          { action: AssetEditAction.Mirror, parameters: { axis: MirrorAxis.Vertical } },
        ],
      });

      const auth = factory.auth({ user });
      await sut.createFace(auth, {
        imageWidth: 100,
        imageHeight: 100,
        x: 10,
        y: 10,
        width: 80,
        height: 80,
        personId: person.personGroupId,
        assetId: asset.id,
      });

      await expectSingleFaceMatch(sut, auth, asset.id, person.personGroupId, {
        x1: 10,
        y1: 10,
        x2: 90,
        y2: 90,
      });

      await ctx.newEdits(asset.id, { edits: [] });
      await expectSingleFaceMatch(sut, auth, asset.id, person.personGroupId, {
        x1: 10,
        y1: 10,
        x2: 90,
        y2: 90,
      });
    });

    it('accounts for EXIF orientation metadata when transforming manual face boxes on edited assets', async () => {
      const { sut, ctx } = createPersonServiceHarness();
      const { user } = await ctx.newUser();
      const { person } = await ctx.newPerson({ ownerId: user.id });
      const { asset } = await ctx.newAsset({ id: factory.uuid(), ownerId: user.id, width: 100, height: 100 });
      await ctx.newExif({ assetId: asset.id, exifImageWidth: 100, exifImageHeight: 200, orientation: '6' });
      ctx.getMock(JobRepository).queueAll.mockResolvedValue();

      await ctx.newEdits(asset.id, {
        edits: [
          { action: AssetEditAction.Mirror, parameters: { axis: MirrorAxis.Horizontal } },
          { action: AssetEditAction.Mirror, parameters: { axis: MirrorAxis.Vertical } },
        ],
      });

      const auth = factory.auth({ user });
      await sut.createFace(auth, {
        imageWidth: 100,
        imageHeight: 100,
        x: 10,
        y: 10,
        width: 80,
        height: 80,
        personId: person.personGroupId,
        assetId: asset.id,
      });

      await expectSingleFaceMatch(sut, auth, asset.id, person.personGroupId, {
        x1: 110,
        y1: 10,
        x2: 190,
        y2: 90,
      });

      await ctx.newEdits(asset.id, { edits: [] });
      await expectSingleFaceMatch(sut, auth, asset.id, person.personGroupId, {
        x1: 10,
        y1: 10,
        x2: 90,
        y2: 90,
      });
    });
  });

  describe('choosing a featured photo', () => {
    it('shows the chosen photo as the person thumbnail once the job has run', async () => {
      const { sut, ctx } = await createIsolatedHarness();
      const { user } = await ctx.newUser();
      const auth = factory.auth({ user });
      const { person } = await ctx.newPerson({ ownerId: user.id, name: 'Ada' });
      const personId = { ownerId: user.id, personGroupId: person.personGroupId };
      const photos = [];
      for (const path of ['/data/first.jpg', '/data/second.jpg']) {
        const { asset } = await ctx.newAsset({ ownerId: user.id, originalPath: path });
        const { assetFace } = await ctx.newAssetFace({ assetId: asset.id, personGroupId: person.personGroupId });
        photos.push({ asset, face: assetFace });
      }
      const [first, second] = photos;
      await ctx
        .get(PersonRepository)
        .update({ ...personId, faceAssetId: first.face.id, thumbnailPath: '/data/thumbs/old.jpeg' });
      const loadPerson = () => ctx.get(PersonRepository).getByGroupId(personId);

      await expect(
        sut.update(auth, person.personGroupId, { featureFaceAssetId: second.asset.id }),
      ).resolves.toMatchObject({ featuredAssetId: second.asset.id });
      await expect(loadPerson()).resolves.toMatchObject({ faceAssetId: second.face.id, isFeaturedFaceManual: true });
      const queued = ctx
        .getMock(JobRepository)
        .queue.mock.calls.map(([item]) => item)
        .find((item) => item.name === JobName.PersonGenerateThumbnail);
      expect(queued).toEqual({ name: JobName.PersonGenerateThumbnail, data: { ...personId, onDemand: true } });

      const queueName = `person-thumbnail-${randomUUID()}`;
      const workerId = randomUUID();
      const queueStore = new SqlQueueStore(ctx.database);
      await queueStore.initialize([queueName], workerId);
      await queueStore.enqueue([
        {
          queue: queueName,
          name: JobName.PersonGenerateThumbnail,
          data: personId,
          safeToRetry: true,
          sensitive: false,
          deadlineMs: 60_000,
        },
      ]);
      const [claim] = await queueStore.claim(queueName, workerId);
      const execution: QueueExecution = {
        claim,
        signal: new AbortController().signal,
        progress: vi.fn(),
        progressUnits: 0,
        adoptions: [],
        followups: [],
        buffering: false,
      };

      StorageCore.reset();
      try {
        const media = newMediumService(MediaService, {
          database: ctx.database,
          real: [ConfigRepository, PersonRepository, SystemMetadataRepository],
          mock: [JobRepository, LoggingRepository, MediaRepository, StorageRepository],
        });
        StorageCore.setMediaLocation('/data');
        useRealJobPublication(ctx.database, media.ctx.getMock(JobRepository), [media.sut]);
        media.ctx.getMock(JobRepository).queue.mockResolvedValue();
        media.ctx.getMock(StorageRepository).mkdirSync.mockReturnValue(undefined);
        media.ctx.getMock(MediaRepository).generatePersonThumbnail.mockResolvedValue({});

        await expect(
          queueExecution.run(execution, () => media.sut.handleGeneratePersonThumbnail(personId)),
        ).resolves.toBe(JobStatus.Success);
        await queueStore.complete(claim, execution.followups, (tx) =>
          publicationTransaction.run(tx, () =>
            queueExecution.run(execution, async () => {
              execution.buffering = true;
              for (const adopt of execution.adoptions) {
                await adopt(tx);
              }
            }),
          ),
        );

        expect(media.ctx.getMock(MediaRepository).generatePersonThumbnail).toHaveBeenCalledWith(
          '/data/second.jpg',
          expect.any(Object),
          expect.any(Object),
          expect.any(String),
        );
      } finally {
        StorageCore.reset();
      }

      const saved = await loadPerson();
      expect(saved).toMatchObject({ faceAssetId: second.face.id });
      expect(saved?.thumbnailPath).not.toBe('/data/thumbs/old.jpeg');
      await expect(sut.getById(auth, person.personGroupId)).resolves.toMatchObject({
        featuredAssetId: second.asset.id,
      });
    });
  });
});
