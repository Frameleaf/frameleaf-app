import { BadRequestException, NotFoundException } from '@nestjs/common';
import {
  AssetStatus,
  AssetType,
  AssetVisibility,
  JobName,
  JobStatus,
  MlDestinationKind,
  MlWorkload,
  VideoUnderstandingState,
} from 'src/enum.js';
import { queueExecution } from 'src/queue/context.js';
import { JobDependencyUnavailable } from 'src/queue/dependency.js';
import { AssetOriginField } from 'src/repositories/partner-origin.repository.js';
import { VideoMomentRepository } from 'src/repositories/video-moment.repository.js';
import { VideoUnderstandingRepository } from 'src/repositories/video-understanding.repository.js';
import { VideoUnderstandingService } from 'src/services/video-understanding.service.js';
import { sourceFingerprint } from 'src/utils/enrichment-plan.js';
import { readVersion, uuidV7Floor } from 'src/utils/video-understanding.js';
import { authStub } from 'test/fixtures/auth.stub.js';
import { probeStub } from 'test/fixtures/media.stub.js';
import { newUuid } from 'test/small.factory.js';
import { AutoMocked, ServiceMocks, automock, newTestService } from 'test/utils.js';

const auth = authStub.user1;
const ownerId = auth.user.id;
const assetId = newUuid();
const jamie = newUuid();
const hidden = newUuid();
const since = '0193a000-0000-0000-0000-000000000000';

const source = (durationMs: number) => ({
  id: assetId,
  ownerId,
  type: AssetType.Video,
  status: AssetStatus.Active,
  deletedAt: null,
  visibility: AssetVisibility.Timeline,
  originalPath: '/library/does-not-exist.mp4',
  checksum: Buffer.from('aabb', 'hex'),
  fileModifiedAt: new Date('2026-01-01T00:00:00Z'),
  duration: durationMs,
  videoStream: probeStub.videoStream2160p.videoStream!,
  format: { ...probeStub.videoStream2160p.format, duration: durationMs },
});

const everything = { chapters: true, captions: true, faces: true };
const enabled = { machineLearning: { videoUnderstanding: { enabled: true } } };

describe(VideoUnderstandingService.name, () => {
  let sut: VideoUnderstandingService;
  let mocks: ServiceMocks;
  let repo: AutoMocked<VideoUnderstandingRepository>;
  let moments: AutoMocked<VideoMomentRepository>;

  beforeEach(() => {
    ({ sut, mocks } = newTestService(VideoUnderstandingService));
    repo = automock(VideoUnderstandingRepository, { args: [{} as never], strict: false });
    moments = automock(VideoMomentRepository, { args: [{} as never], strict: false });
    Object.assign(sut, { videoUnderstandingRepository: repo, videoMomentRepository: moments });
    mocks.access.asset.checkOwnerAccess.mockResolvedValue(new Set([assetId]));
    repo.getAsset.mockResolvedValue({ id: assetId, ownerId, type: AssetType.Video, duration: 24_000 });
    repo.startRead.mockResolvedValue({ since, renamed: [] });
    repo.finishRead.mockResolvedValue();
    repo.dropRead.mockResolvedValue();
    repo.getEarlierPerson.mockResolvedValue(undefined);
    repo.setState.mockResolvedValue();
    repo.insertFaces.mockResolvedValue();
    repo.insertChapter.mockResolvedValue();
    repo.getClusterGroupId.mockResolvedValue(newUuid());
  });

  describe('get', () => {
    it('is waiting with nothing found before a read', async () => {
      repo.getState.mockResolvedValue(undefined);
      await expect(sut.get(auth, assetId)).resolves.toEqual({
        enabled: false,
        state: VideoUnderstandingState.Waiting,
        progress: 0,
        readUpToMs: null,
        durationMs: 24_000,
        people: [],
        chapters: [],
      });
    });

    it('needs read access to the video', async () => {
      mocks.access.asset.checkOwnerAccess.mockResolvedValue(new Set());
      await expect(sut.get(auth, assetId)).rejects.toBeInstanceOf(BadRequestException);
    });

    it('lists the viewer’s people by name, unknown faces by group, and leaves out people the viewer hid', async () => {
      repo.getState.mockResolvedValue({
        assetId,
        state: VideoUnderstandingState.Short,
        progress: 1,
        readUpToMs: 24_000,
        durationMs: 24_000,
        sourceFingerprint: 'x',
        version: readVersion(everything),
        failureReason: null,
        readAt: new Date(),
        updatedAt: new Date(),
      });
      repo.getChapters.mockResolvedValue([]);
      // faces are looked for at 4, 12 and 20 seconds of a 24 second video
      repo.getFaces.mockResolvedValue([
        { id: newUuid(), assetId, timestampMs: 4000, personGroupId: jamie, clusterKey: 'u1' },
        { id: newUuid(), assetId, timestampMs: 12_000, personGroupId: jamie, clusterKey: 'u1' },
        { id: newUuid(), assetId, timestampMs: 12_000, personGroupId: null, clusterKey: 'u2' },
        { id: newUuid(), assetId, timestampMs: 20_000, personGroupId: hidden, clusterKey: 'u3' },
      ]);
      repo.getPeople.mockResolvedValue([
        { personGroupId: jamie, name: 'Jamie', isHidden: false },
        { personGroupId: hidden, name: 'Secret', isHidden: true },
      ]);

      const { people } = await sut.get(auth, assetId);
      expect(repo.getPeople).toHaveBeenCalledWith(ownerId, [jamie, hidden]);
      expect(people).toEqual([
        { personId: jamie, clusterKey: null, name: 'Jamie', appearances: [{ startMs: 4000, endMs: 12_000 }] },
        { personId: null, clusterKey: 'u2', name: null, appearances: [{ startMs: 12_000, endMs: 12_000 }] },
      ]);
    });

    it('leaves out a person the session keeps Locked', async () => {
      repo.getState.mockResolvedValue({ state: VideoUnderstandingState.Short, progress: 1 } as never);
      repo.getChapters.mockResolvedValue([]);
      repo.getFaces.mockResolvedValue([
        { id: newUuid(), assetId, timestampMs: 4000, personGroupId: jamie, clusterKey: 'u1' },
        { id: newUuid(), assetId, timestampMs: 4000, personGroupId: hidden, clusterKey: 'u2' },
      ]);
      repo.getPeople.mockResolvedValue([{ personGroupId: jamie, name: 'Jamie', isHidden: false }]);
      const locked = {
        ...auth,
        hiddenContent: {
          userId: ownerId,
          includeNsfw: false,
          tagIds: [],
          personIds: [hidden],
          petIds: [],
          scope: 'owned' as const,
        },
      };

      const { people } = await sut.get(locked, assetId);
      expect(repo.getPeople).toHaveBeenCalledWith(ownerId, [jamie]);
      expect(people.map(({ personId, clusterKey }) => personId ?? clusterKey)).toEqual([jamie]);
    });

    it('shows a renamed chapter title, and Frameleaf’s when it is not renamed', async () => {
      repo.getState.mockResolvedValue({
        assetId,
        state: VideoUnderstandingState.Reading,
        progress: 0.4,
        readUpToMs: 115_000,
        durationMs: 288_000,
        sourceFingerprint: 'x',
        version: readVersion(everything),
        failureReason: null,
        readAt: new Date('2026-12-10T12:00:00.123Z'),
        updatedAt: new Date(),
      });
      const chapter = {
        assetId,
        provenance: null,
        createdAt: new Date(),
        caption: 'Jamie skips stones across the lake.',
      };
      repo.getChapters.mockResolvedValue([
        {
          ...chapter,
          id: 'c1',
          startMs: 0,
          endMs: 60_000,
          frameMs: 30_000,
          generatedTitle: 'Jamie skips stones',
          title: null,
        },
        {
          ...chapter,
          id: 'c2',
          startMs: 60_000,
          endMs: 115_000,
          frameMs: 87_500,
          generatedTitle: 'Lake',
          title: 'Swim',
        },
      ]);
      repo.getFaces.mockResolvedValue([]);
      repo.getPeople.mockResolvedValue([]);

      const response = await sut.get(auth, assetId);
      // a read under way shows only what it found so far, not what the earlier read left until it finishes
      const started = uuidV7Floor(new Date('2026-12-10T12:00:00.123Z'));
      expect(repo.getChapters).toHaveBeenCalledWith(assetId, started);
      expect(repo.getFaces).toHaveBeenCalledWith([assetId], started);
      expect(response).toMatchObject({ state: VideoUnderstandingState.Reading, progress: 0.4, readUpToMs: 115_000 });
      expect(response.chapters.map(({ title, renamed }) => ({ title, renamed }))).toEqual([
        { title: 'Jamie skips stones', renamed: false },
        { title: 'Swim', renamed: true },
      ]);
    });
  });

  describe('handleVideoUnderstanding', () => {
    const selection = {
      destinationId: newUuid(),
      kind: MlDestinationKind.Local,
      workload: MlWorkload.Face,
    };

    beforeEach(() => {
      vi.spyOn(
        sut as unknown as { selectRoutedMlDestination: () => Promise<unknown> },
        'selectRoutedMlDestination',
      ).mockResolvedValue(selection);
      mocks.media.transcode.mockResolvedValue();
      mocks.storage.checkFileExists.mockResolvedValue(true);
      mocks.machineLearning.detectFaces.mockResolvedValue({
        imageWidth: 100,
        imageHeight: 100,
        faces: [{ boundingBox: { x1: 10, y1: 10, x2: 30, y2: 30 }, embedding: '[1,0]', score: 0.9 }],
      });
      mocks.search.searchFaces.mockResolvedValue([{ id: newUuid(), personGroupId: jamie, distance: 0.1 }]);
      mocks.person.getByGroupId.mockResolvedValue({ personGroupId: jamie, name: 'Jamie', isHidden: false } as never);
    });

    it('does nothing while reading videos is off', async () => {
      await expect(sut.handleVideoUnderstanding({ id: assetId })).resolves.toBe(JobStatus.Skipped);
      expect(moments.getVideoSource).not.toHaveBeenCalled();
    });

    it('skips a video already read from the same original', async () => {
      mocks.systemMetadata.get.mockResolvedValue(enabled);
      const video = source(24_000);
      moments.getVideoSource.mockResolvedValue(video as never);
      repo.getState.mockResolvedValue({
        state: VideoUnderstandingState.Short,
        sourceFingerprint: sourceFingerprint(video),
        version: readVersion(everything),
      } as never);
      await expect(sut.handleVideoUnderstanding({ id: assetId })).resolves.toBe(JobStatus.Skipped);
      expect(repo.startRead).not.toHaveBeenCalled();
    });

    it('reads a short video for people every ten seconds and makes no chapters', async () => {
      mocks.systemMetadata.get.mockResolvedValue(enabled);
      moments.getVideoSource.mockResolvedValue(source(24_000) as never);
      repo.getState.mockResolvedValue(undefined);

      await expect(sut.handleVideoUnderstanding({ id: assetId })).resolves.toBe(JobStatus.Success);

      expect(mocks.machineLearning.detectFaces).toHaveBeenCalledTimes(3);
      expect(repo.insertChapter).not.toHaveBeenCalled();
      const faces = repo.insertFaces.mock.calls.flatMap(([rows]) => rows);
      expect(faces.map(({ timestampMs }) => timestampMs)).toEqual([4000, 12_000, 20_000]);
      expect(faces.every(({ personGroupId, clusterKey }) => personGroupId === jamie && clusterKey === 'u1')).toBe(true);
      expect(repo.finishRead).toHaveBeenCalledWith(
        assetId,
        since,
        expect.objectContaining({ state: VideoUnderstandingState.Short, progress: 1, readUpToMs: 24_000 }),
        { chapters: false, faces: false },
      );
      expect(repo.dropRead).not.toHaveBeenCalled();
    });

    it('gives a face the person an earlier read or the owner gave the nearest face of the video', async () => {
      mocks.systemMetadata.get.mockResolvedValue(enabled);
      moments.getVideoSource.mockResolvedValue(source(5000) as never);
      repo.getState.mockResolvedValue(undefined);
      const named = newUuid();
      repo.getEarlierPerson.mockResolvedValue(named);
      mocks.person.getByGroupId.mockResolvedValue({ personGroupId: named, name: '', isHidden: false } as never);

      await sut.handleVideoUnderstanding({ id: assetId });
      expect(repo.getEarlierPerson).toHaveBeenCalledWith(assetId, since, '[1,0]', expect.any(Number));
      expect(mocks.search.searchFaces).not.toHaveBeenCalled();
      const [[rows]] = repo.insertFaces.mock.calls;
      expect(rows[0]).toMatchObject({ personGroupId: named });
    });

    it('keeps the earlier read when a read stops for a missing worker, and reads again later', async () => {
      mocks.systemMetadata.get.mockResolvedValue(enabled);
      moments.getVideoSource.mockResolvedValue(source(24_000) as never);
      repo.getState.mockResolvedValue(undefined);
      mocks.machineLearning.detectFaces.mockRejectedValue(new JobDependencyUnavailable('ml' as never));

      await expect(sut.handleVideoUnderstanding({ id: assetId })).rejects.toBeInstanceOf(JobDependencyUnavailable);
      expect(repo.dropRead).toHaveBeenCalledWith(assetId, since, {
        state: VideoUnderstandingState.Waiting,
        progress: 0,
      });
      expect(repo.finishRead).not.toHaveBeenCalled();
    });

    it('reads again for a part switched on since, and keeps the faces found before while faces are off', async () => {
      const video = source(24_000);
      moments.getVideoSource.mockResolvedValue(video as never);
      repo.getState.mockResolvedValue({
        state: VideoUnderstandingState.Short,
        sourceFingerprint: sourceFingerprint(video),
        version: readVersion({ ...everything, faces: false }),
      } as never);

      mocks.systemMetadata.get.mockResolvedValue({
        machineLearning: { videoUnderstanding: { enabled: true }, facialRecognition: { enabled: false } },
      });
      await expect(sut.handleVideoUnderstanding({ id: assetId })).resolves.toBe(JobStatus.Skipped);
      await expect(sut.handleVideoUnderstanding({ id: assetId, force: true })).resolves.toBe(JobStatus.Success);
      expect(repo.finishRead).toHaveBeenCalledWith(assetId, since, expect.anything(), { chapters: false, faces: true });
    });

    it('reads again for faces once they are switched on', async () => {
      mocks.systemMetadata.get.mockResolvedValue(enabled);
      const video = source(24_000);
      moments.getVideoSource.mockResolvedValue(video as never);
      repo.getState.mockResolvedValue({
        state: VideoUnderstandingState.Short,
        sourceFingerprint: sourceFingerprint(video),
        version: readVersion({ ...everything, faces: false }),
      } as never);
      await expect(sut.handleVideoUnderstanding({ id: assetId })).resolves.toBe(JobStatus.Success);
      expect(repo.startRead).toHaveBeenCalledWith(
        assetId,
        expect.objectContaining({ version: readVersion(everything) }),
      );
    });

    it('has the partner copies take the lock again after a read, which may have found someone Locked', async () => {
      mocks.systemMetadata.get.mockResolvedValue(enabled);
      moments.getVideoSource.mockResolvedValue(source(24_000) as never);
      repo.getState.mockResolvedValue(undefined);
      mocks.partnerOrigin.getIdsWithFollowers.mockResolvedValue([assetId]);

      await sut.handleVideoUnderstanding({ id: assetId });
      expect(mocks.job.queueOutsideRun).toHaveBeenCalledWith([
        {
          name: JobName.PartnerPropagate,
          data: { kind: 'asset', sourceId: assetId, fields: [AssetOriginField.Visibility] },
        },
      ]);
    });

    it('keeps a face the owner has no person for unnamed', async () => {
      mocks.systemMetadata.get.mockResolvedValue(enabled);
      moments.getVideoSource.mockResolvedValue(source(5000) as never);
      repo.getState.mockResolvedValue(undefined);
      mocks.person.getByGroupId.mockResolvedValue(undefined);

      await sut.handleVideoUnderstanding({ id: assetId });
      const [[rows]] = repo.insertFaces.mock.calls;
      expect(rows[0]).toMatchObject({ personGroupId: null, clusterKey: 'u1', matchedAt: null });
    });

    it('fails a video no frame can be cut from', async () => {
      mocks.systemMetadata.get.mockResolvedValue(enabled);
      moments.getVideoSource.mockResolvedValue(source(24_000) as never);
      repo.getState.mockResolvedValue(undefined);
      mocks.storage.checkFileExists.mockResolvedValue(false);

      await expect(sut.handleVideoUnderstanding({ id: assetId })).resolves.toBe(JobStatus.Failed);
      // only what this read wrote goes: renames and names from the earlier read stay
      expect(repo.dropRead).toHaveBeenCalledWith(assetId, since, {
        state: VideoUnderstandingState.Failed,
        failureReason: 'unreadable',
      });
      expect(repo.finishRead).not.toHaveBeenCalled();
    });
  });

  describe('lists', () => {
    const fileCreatedAt = new Date('2026-06-01T10:00:00Z');

    beforeEach(() => {
      repo.countLibrary.mockResolvedValue({ total: 10, remaining: 2 });
    });

    it('gives each of a person’s videos its file name, date and place', async () => {
      mocks.access.person.checkOwnerAccess.mockResolvedValue(new Set([jamie]));
      repo.getPersonVideos.mockResolvedValue({
        items: [{ id: assetId, originalFileName: 'lake.mp4', duration: 24_000, fileCreatedAt, city: null }],
        hasNextPage: false,
        total: 1,
      } as never);
      repo.getFaces.mockResolvedValue([]);
      repo.getChapterFrames.mockResolvedValue(new Map());

      const { items } = await sut.getPersonAppearances(auth, jamie, {});
      expect(items).toEqual([
        {
          assetId,
          originalFileName: 'lake.mp4',
          durationMs: 24_000,
          fileCreatedAt: fileCreatedAt.toISOString(),
          city: null,
          appearances: [],
        },
      ]);
    });

    it('gives each scene found its video’s file name, date and place', async () => {
      const chapterId = newUuid();
      repo.searchScenes.mockResolvedValue([
        {
          id: chapterId,
          assetId,
          startMs: 60_000,
          frameMs: 70_000,
          generatedTitle: 'Lake',
          title: null,
          caption: 'A lake at dawn.',
          originalFileName: 'lake.mp4',
          fileCreatedAt,
          city: 'Calgary',
        },
      ] as never);

      await expect(sut.searchScenes(auth, { query: 'lake' })).resolves.toEqual({
        items: [
          {
            assetId,
            chapterId,
            startMs: 60_000,
            title: 'Lake',
            caption: 'A lake at dawn.',
            originalFileName: 'lake.mp4',
            fileCreatedAt: fileCreatedAt.toISOString(),
            city: 'Calgary',
          },
        ],
        remaining: 2,
      });
    });
  });

  describe('captions', () => {
    it('never names anyone, since everyone who may open the video reads them', async () => {
      vi.spyOn(
        sut as unknown as { selectRoutedMlDestination: () => Promise<unknown> },
        'selectRoutedMlDestination',
      ).mockResolvedValue({ destinationId: null, kind: MlDestinationKind.Local, workload: MlWorkload.Enrichment });
      mocks.systemMetadata.get.mockResolvedValue({
        machineLearning: { videoUnderstanding: { enabled: true }, imageDescription: { enabled: true } },
      });
      mocks.machineLearning.describeImage.mockResolvedValue({ description: ' Two people at a lake. ' } as never);
      const build = vi.spyOn(sut['promptAssembler'], 'build');
      const config = await sut['getConfig']({ withCache: false });

      const caption = await sut['captioner'](ownerId, assetId, config);
      await expect(caption!('/frame.jpeg')).resolves.toBe('Two people at a lake.');
      expect(build).toHaveBeenCalledWith(expect.objectContaining({ knownPersons: [] }));

      // a model that is only away for now stops the read, so it is not finished without captions
      mocks.machineLearning.describeImage.mockRejectedValue(new JobDependencyUnavailable('ml' as never));
      await expect(caption!('/frame.jpeg')).rejects.toBeInstanceOf(JobDependencyUnavailable);

      // an empty wallet stays empty: the chapter goes without a caption rather than have the video wait
      mocks.machineLearning.describeImage.mockRejectedValue(new JobDependencyUnavailable('destination-budget'));
      await expect(caption!('/frame.jpeg')).resolves.toBeNull();
    });

    it('reads without captions when describing is refused until something is changed, and waits for an outage', async () => {
      const select = vi.spyOn(
        sut as unknown as { selectRoutedMlDestination: () => Promise<unknown> },
        'selectRoutedMlDestination',
      );
      mocks.systemMetadata.get.mockResolvedValue({
        machineLearning: { videoUnderstanding: { enabled: true }, imageDescription: { enabled: true } },
      });
      const config = await sut['getConfig']({ withCache: false });
      const dependencyContext = { dependencyReason: undefined as string | undefined };
      const run = () =>
        queueExecution.run(dependencyContext as never, () => sut['captioner'](ownerId, assetId, config));

      for (const reason of ['destination-consent', 'destination-budget', 'destination-configuration']) {
        select.mockImplementation(() => {
          dependencyContext.dependencyReason = reason;
          return Promise.reject(new Error('refused'));
        });
        await expect(run()).resolves.toBeUndefined();
        expect(dependencyContext.dependencyReason).toBeUndefined();
      }

      select.mockImplementation(() => {
        dependencyContext.dependencyReason = 'destination-unavailable';
        return Promise.reject(new Error('away'));
      });
      await expect(run()).rejects.toBeInstanceOf(JobDependencyUnavailable);
      expect(dependencyContext.dependencyReason).toBe('destination-unavailable');
    });
  });

  describe('queueing', () => {
    it('queues nothing for a new video while reading videos is off', async () => {
      await sut.onAssetMetadataExtracted({ assetId, userId: ownerId });
      expect(mocks.job.queue).not.toHaveBeenCalled();
    });

    it('queues a new video while reading videos is on', async () => {
      mocks.systemMetadata.get.mockResolvedValue(enabled);
      await sut.onAssetMetadataExtracted({ assetId, userId: ownerId });
      expect(mocks.job.queue).toHaveBeenCalledWith({ name: JobName.VideoUnderstanding, data: { id: assetId } });
    });
  });

  describe('renameChapter', () => {
    it('needs the chapter to belong to the video', async () => {
      repo.renameChapter.mockResolvedValue(undefined);
      await expect(sut.renameChapter(auth, assetId, newUuid(), { title: 'Swim' })).rejects.toBeInstanceOf(
        NotFoundException,
      );
    });
  });

  describe('nameFace', () => {
    it('makes a new named person, names the face group and looks in the other videos later', async () => {
      repo.hasCluster.mockResolvedValue(true);
      repo.assignCluster.mockResolvedValue(2);
      const group = newUuid();
      mocks.person.createGroup.mockResolvedValue({ id: group } as never);
      mocks.person.create.mockResolvedValue({} as never);

      await expect(sut.nameFace(auth, assetId, { clusterKey: 'u2', name: ' Taylor ' })).resolves.toEqual({
        personId: group,
        name: 'Taylor',
        created: true,
      });
      expect(mocks.person.create).toHaveBeenCalledWith({
        ownerId,
        personGroupId: group,
        name: 'Taylor',
        faceAssetId: null,
      });
      expect(repo.assignCluster).toHaveBeenCalledWith(assetId, 'u2', group, undefined);
      expect(mocks.job.queue).toHaveBeenCalledWith({
        name: JobName.VideoUnderstandingRematch,
        data: { id: assetId, personGroupId: group },
      });
      expect(mocks.person.forgetSummaries).toHaveBeenCalledWith(ownerId);
    });

    it('leaves nobody behind when the face was named or read again in between', async () => {
      repo.hasCluster.mockResolvedValue(true);
      repo.assignCluster.mockResolvedValue(0);
      const group = newUuid();
      mocks.person.createGroup.mockResolvedValue({ id: group } as never);
      mocks.person.create.mockResolvedValue({} as never);

      await expect(sut.nameFace(auth, assetId, { clusterKey: 'u2', name: 'Taylor' })).rejects.toBeInstanceOf(
        NotFoundException,
      );
      expect(mocks.person.delete).toHaveBeenCalledWith([group], ownerId);
      expect(mocks.job.queue).not.toHaveBeenCalled();
    });

    it('looks for a person named elsewhere by their faces in photos, and locks the copies of what it finds', async () => {
      mocks.systemMetadata.get.mockResolvedValue(enabled);
      const group = newUuid();
      await sut.onPersonNamed({ ownerId, personGroupId: group });
      expect(mocks.job.queue).toHaveBeenCalledWith({
        name: JobName.VideoUnderstandingRematch,
        data: { ownerId, personGroupId: group },
      });

      mocks.person.getByGroupId.mockResolvedValue({ personGroupId: group } as never);
      repo.getPhotoCentre.mockResolvedValue('[1,0]');
      repo.matchUnmatchedBatch.mockResolvedValue([assetId, assetId]);
      await expect(sut.handleRematch({ ownerId, personGroupId: group })).resolves.toBe(JobStatus.Success);
      expect(repo.matchUnmatchedBatch).toHaveBeenCalledWith(ownerId, group, '[1,0]', expect.any(Number), 500);
      expect(mocks.partnerOrigin.getIdsWithFollowers).toHaveBeenCalledWith('asset', [assetId]);
    });

    it('matches the owner’s other video faces near the person’s centre in capped batches', async () => {
      const group = newUuid();
      repo.getPersonEmbeddings.mockResolvedValue(['[1,0]', '[0,1]']);
      repo.matchUnmatchedBatch.mockResolvedValue(Array.from({ length: 500 }, () => assetId));
      mocks.person.getByGroupId.mockResolvedValue({ personGroupId: group } as never);

      await expect(sut.handleRematch({ id: assetId, personGroupId: group })).resolves.toBe(JobStatus.Success);
      expect(repo.matchUnmatchedBatch).toHaveBeenCalledTimes(20);
      expect(repo.matchUnmatchedBatch).toHaveBeenCalledWith(ownerId, group, '[0.5,0.5]', expect.any(Number), 500);
    });

    it('is only for the video’s owner', async () => {
      repo.getAsset.mockResolvedValue({ id: assetId, ownerId: newUuid(), type: AssetType.Video, duration: 1 });
      await expect(sut.nameFace(auth, assetId, { clusterKey: 'u1', name: 'Taylor' })).rejects.toBeInstanceOf(
        BadRequestException,
      );
    });
  });
});
