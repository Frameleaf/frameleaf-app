import { Kysely } from 'kysely';
import { DateTime } from 'luxon';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buffer, text } from 'node:stream/consumers';
import { StorageCore } from 'src/cores/storage.core.js';
import { BulkIdErrorReason } from 'src/dtos/asset-ids.response.dto.js';
import { MemoryExportCreateDto } from 'src/dtos/memory.dto.js';
import {
  AlbumKind,
  AssetFileType,
  AssetLockReason,
  AssetVisibility,
  JobStatus,
  MediaOperationDestination,
  MediaOperationKind,
  MemoryExportFormat,
  MemoryExportStatus,
  MemoryShowLessKind,
  MemoryType,
  PetObservationState,
  StorageFolder,
  StudioExportScope,
  StudioExportVersionState,
  SystemMetadataKey,
} from 'src/enum.js';
import { AccessRepository } from 'src/repositories/access.repository.js';
import { AlbumUserRepository } from 'src/repositories/album-user.repository.js';
import { AlbumRepository } from 'src/repositories/album.repository.js';
import { AssetRepository } from 'src/repositories/asset.repository.js';
import { ConfigRepository } from 'src/repositories/config.repository.js';
import { CryptoRepository } from 'src/repositories/crypto.repository.js';
import { DatabaseRepository } from 'src/repositories/database.repository.js';
import { DerivativePrivacyRepository } from 'src/repositories/derivative-privacy.repository.js';
import { JobRepository } from 'src/repositories/job.repository.js';
import { LoggingRepository } from 'src/repositories/logging.repository.js';
import { MediaOperationRepository } from 'src/repositories/media-operation.repository.js';
import { MemoryRepository } from 'src/repositories/memory.repository.js';
import { PartnerRepository } from 'src/repositories/partner.repository.js';
import { PersonRepository } from 'src/repositories/person.repository.js';
import { StorageRepository } from 'src/repositories/storage.repository.js';
import { StudioExportRepository } from 'src/repositories/studio-export.repository.js';
import { StudioMovieRepository } from 'src/repositories/studio-movie.repository.js';
import { StudioProjectRepository } from 'src/repositories/studio-project.repository.js';
import { SystemMetadataRepository } from 'src/repositories/system-metadata.repository.js';
import { UserRepository } from 'src/repositories/user.repository.js';
import { DB } from 'src/schema/index.js';
import { MemoryHighlightService } from 'src/services/memory-highlight.service.js';
import { MemoryService } from 'src/services/memory.service.js';
import { StudioExportService } from 'src/services/studio-export.service.js';
import { emptyHiddenContentFilter } from 'src/utils/hidden-content.js';
import { studioExportProjectPath } from 'src/utils/studio-export.js';
import { newMediumService } from 'test/medium.factory.js';
import { factory } from 'test/small.factory.js';
import { getKyselyDB } from 'test/utils.js';

let testDb: Kysely<DB>;

const createCoreHarness = (database: Kysely<DB> = testDb) =>
  newMediumService(MemoryService, {
    database,
    real: [
      AccessRepository,
      AssetRepository,
      ConfigRepository,
      DatabaseRepository,
      MemoryRepository,
      UserRepository,
      SystemMetadataRepository,
      PartnerRepository,
      StorageRepository,
      PersonRepository,
    ],
    mock: [LoggingRepository],
  });

const createExportHarness = (database: Kysely<DB> = testDb) => {
  const harness = newMediumService(MemoryService, {
    database,
    real: [
      AccessRepository,
      AssetRepository,
      DatabaseRepository,
      MemoryRepository,
      UserRepository,
      SystemMetadataRepository,
      PartnerRepository,
      StorageRepository,
    ],
    mock: [JobRepository, LoggingRepository],
  });
  harness.ctx.getMock(JobRepository).queue.mockResolvedValue();
  return harness;
};

const createSpaceHarness = (database: Kysely<DB> = testDb) =>
  newMediumService(MemoryService, {
    database,
    real: [
      AccessRepository,
      AlbumRepository,
      AlbumUserRepository,
      AssetRepository,
      ConfigRepository,
      DatabaseRepository,
      MemoryRepository,
      PartnerRepository,
      PersonRepository,
      StorageRepository,
      SystemMetadataRepository,
      UserRepository,
    ],
    mock: [LoggingRepository],
  });

const createHighlightHarness = (database: Kysely<DB> = testDb) => {
  const harness = newMediumService(MemoryService, {
    database,
    real: [
      AccessRepository,
      AssetRepository,
      CryptoRepository,
      DatabaseRepository,
      MemoryRepository,
      UserRepository,
      SystemMetadataRepository,
      PartnerRepository,
      StorageRepository,
    ],
    mock: [JobRepository, LoggingRepository],
  });

  const { sut, ctx } = harness;
  const jobMock = ctx.getMock(JobRepository);
  jobMock.queue.mockResolvedValue();
  jobMock.queueInTransaction.mockResolvedValue();

  const loggerMock = ctx.getMock(LoggingRepository);
  const projectRepo = new StudioProjectRepository(database);
  const operationRepo = new MediaOperationRepository(database);
  const exportVersionRepo = new StudioExportRepository(database, new DerivativePrivacyRepository(database));

  const studioExportSvc = new StudioExportService(
    loggerMock as never,
    exportVersionRepo,
    operationRepo,
    projectRepo,
    {} as never,
    { verifiedExternalPaths: () => Promise.resolve(new Map()) } as never,
    ctx.get(UserRepository),
    ctx.get(AccessRepository),
    ctx.get(StorageRepository),
    ctx.get(CryptoRepository),
    jobMock as never,
    { getEnv: () => ({}) } as never,
    ctx.get(SystemMetadataRepository),
    {} as never,
    {} as never,
    {} as never,
    {} as never,
    { emit: vi.fn() } as never,
  );

  // Stub only the initial studio export creation so cancel, download, and library-save paths exercise real DB rows.
  vi.spyOn(studioExportSvc, 'create').mockImplementation(async (auth, projectId, dto, options) => {
    const renderSettings = { format: dto.format, color: dto.color, resolution: dto.resolution };
    const record = await exportVersionRepo.createWithRender(
      {
        ownerId: auth.user.id,
        kind: MediaOperationKind.StudioExport,
        destination: dto.destination,
        destinationDetail: null,
        label: 'highlight',
        assetId: null,
        resultAssetId: null,
        retryOfId: null,
        projectId,
        revisionId: 'digest-1',
        snapshot: { kind: 'studio-export', retain: options?.retainInProject ? 'project' : undefined },
        settings: renderSettings,
        estimate: null,
        totalUnits: null,
        maxAttempts: 3,
      },
      {
        ownerId: auth.user.id,
        projectId,
        revision: 1,
        revisionDigest: 'digest-1',
        destination: dto.destination,
        settings: renderSettings,
      },
    );
    return { version: record.version, operation: record.operation } as never;
  });

  const studioProjectStub = {
    create: (auth: { user: { id: string } }, dto: { name: string }) =>
      projectRepo.create({ ownerId: auth.user.id, name: dto.name, spaceId: null }),
    update: () => Promise.resolve(),
    forgetResolutions: () => {},
  };

  const highlightSvc = new MemoryHighlightService(
    loggerMock as never,
    ctx.get(MemoryRepository),
    studioProjectStub as never,
    studioExportSvc,
    projectRepo,
    exportVersionRepo,
    operationRepo,
    ctx.get(AssetRepository),
    ctx.get(AccessRepository),
    ctx.get(StorageRepository),
    new StudioMovieRepository(database),
    { getMediaFacts: () => Promise.resolve({ width: 4000, height: 3000, fps: 0, durationSeconds: 0 }) } as never,
  );
  (sut as unknown as { highlights: MemoryHighlightService }).highlights = highlightSvc;

  return { sut, ctx, projectRepo, exportVersionRepo, operationRepo };
};

type CoreContext = ReturnType<typeof createCoreHarness>['ctx'];
type ExportContext = ReturnType<typeof createExportHarness>['ctx'];
type HighlightContext = ReturnType<typeof createHighlightHarness>['ctx'];
type SpaceContext = ReturnType<typeof createSpaceHarness>['ctx'];

const withElevatedSession = <T extends Record<string, unknown>>(auth: T, sessionId = 'session') =>
  ({ ...auth, session: { id: sessionId, hasElevatedPermission: true } }) as T;

const sortedIds = (records: { id: string }[]) => records.map((item) => item.id).toSorted();

const seedOwnerBundle = async (ctx: CoreContext) => {
  const { user } = await ctx.newUser();
  const { memory } = await ctx.newMemory({ ownerId: user.id });
  const { asset } = await ctx.newAsset({ ownerId: user.id });
  return { user, memory, asset, auth: factory.auth({ user }) };
};

const attachMemoryReadyMetadata = async (
  ctx: CoreContext,
  assetId: string,
  options: {
    make?: string;
    lockedProperties?: Parameters<CoreContext['newExif']>[0]['lockedProperties'];
    includeThumbnail?: boolean;
    uniquePaths?: boolean;
  } = {},
) => {
  const { make = 'Canon', lockedProperties, includeThumbnail = true, uniquePaths = false } = options;
  const previewPath = uniquePaths ? `/path/to/${assetId}-preview.jpg` : '/path/to/preview.jpg';
  const thumbnailPath = uniquePaths ? `/path/to/${assetId}-thumbnail.jpg` : '/path/to/thumbnail.jpg';
  const files = [{ assetId, type: AssetFileType.Preview, path: previewPath }];
  if (includeThumbnail) {
    files.push({ assetId, type: AssetFileType.Thumbnail, path: thumbnailPath });
  }

  await Promise.all([
    ctx.newExif({ assetId, make, ...(lockedProperties ? { lockedProperties } : {}) }),
    ctx.newJobStatus({ assetId }),
    ctx.get(AssetRepository).upsertFiles(files),
  ]);
};

const seedPetPhotoMemory = async (
  ctx: CoreContext,
  options: { isHidden: boolean; observationState?: PetObservationState | 'none' },
) => {
  const { user } = await ctx.newUser();
  const { memory } = await ctx.newMemory({ ownerId: user.id });
  const { asset: petAsset } = await ctx.newAsset({ ownerId: user.id });
  const { asset: plainAsset } = await ctx.newAsset({ ownerId: user.id });
  await ctx.newMemoryAsset({ memoryId: memory.id, assetId: petAsset.id });
  await ctx.newMemoryAsset({ memoryId: memory.id, assetId: plainAsset.id });

  const pet = await ctx.database
    .insertInto('pet')
    .values({ ownerId: user.id, name: 'Biscuit', isHidden: options.isHidden })
    .returning('id')
    .executeTakeFirstOrThrow();

  if (options.observationState !== 'none') {
    await ctx.database
      .insertInto('pet_observation')
      .values({
        petId: pet.id,
        assetId: petAsset.id,
        ...(options.observationState ? { state: options.observationState } : {}),
      })
      .execute();
  }

  return { user, auth: factory.auth({ user }), memory, petAsset, plainAsset, pet };
};

const seedPersonSubjectMemory = async (ctx: CoreContext, type: MemoryType = MemoryType.Birthday) => {
  const { user } = await ctx.newUser();
  const { person: primaryPerson } = await ctx.newPerson({ ownerId: user.id, name: 'Ann' });
  const { person: secondaryPerson } = await ctx.newPerson({ ownerId: user.id, name: 'Bea' });
  const { asset: reassignedAsset } = await ctx.newAsset({ ownerId: user.id });
  const { asset: retainedAsset } = await ctx.newAsset({ ownerId: user.id });

  const { assetFace: movableFace } = await ctx.newAssetFace({
    assetId: reassignedAsset.id,
    personGroupId: primaryPerson.personGroupId,
  });
  await ctx.newAssetFace({ assetId: retainedAsset.id, personGroupId: primaryPerson.personGroupId });

  const { memory } = await ctx.newMemory({
    ownerId: user.id,
    type,
    data: {
      kind: type === MemoryType.Birthday ? 'birthday' : 'person_recap',
      year: 2026,
      subject: 'person',
      subjectId: primaryPerson.personGroupId,
      name: 'Ann',
    } as never,
  });

  await ctx.newMemoryAsset({ memoryId: memory.id, assetId: reassignedAsset.id });
  await ctx.newMemoryAsset({ memoryId: memory.id, assetId: retainedAsset.id });

  return {
    user,
    auth: factory.auth({ user }),
    primaryPerson,
    secondaryPerson,
    reassignedAsset,
    retainedAsset,
    movableFace,
    memory,
  };
};

const seedExportMediaBundle = async (ctx: ExportContext, mediaRoot: string) => {
  const { user } = await ctx.newUser();
  const { memory } = await ctx.newMemory({ ownerId: user.id });
  const uploadDir = join(mediaRoot, 'upload', user.id);
  mkdirSync(uploadDir, { recursive: true });

  const assets = [];
  for (const fileName of ['beach.jpg', 'sunset.jpg']) {
    const filePath = join(uploadDir, fileName);
    writeFileSync(filePath, `original bytes of ${fileName}`);
    const { asset } = await ctx.newAsset({ ownerId: user.id, originalPath: filePath, originalFileName: fileName });
    await ctx.newMemoryAsset({ memoryId: memory.id, assetId: asset.id });
    assets.push(asset);
  }

  return { user, memory, assets, auth: factory.auth({ user }) };
};

const exportZipPath = (ownerId: string, exportId: string) =>
  StorageCore.getNestedPath(StorageFolder.Exports, ownerId, `${exportId}.zip`);

const seedHighlightMemory = async (ctx: HighlightContext) => {
  const { user } = await ctx.newUser();
  const { memory } = await ctx.newMemory({ ownerId: user.id });
  for (let i = 0; i < 3; i += 1) {
    const { asset } = await ctx.newAsset({ ownerId: user.id });
    await ctx.newMemoryAsset({ memoryId: memory.id, assetId: asset.id });
  }
  return { user, memory, auth: factory.auth({ user }) };
};

const publishRetainedHighlight = async (database: Kysely<DB>, ownerId: string, versionId: string) => {
  const outputPath = studioExportProjectPath(ownerId, versionId, '.mp4');
  const payload = Buffer.from('a highlight video');
  mkdirSync(join(outputPath, '..'), { recursive: true });
  writeFileSync(outputPath, payload);

  await database
    .updateTable('studio_export_version')
    .set({
      state: StudioExportVersionState.Published,
      scope: StudioExportScope.Project,
      version: 1,
      outputPath,
      outputChecksum: createHash('sha256').update(payload).digest(),
      outputSizeInBytes: String(payload.length),
      outputContentType: 'video/mp4',
      privacy: { lockReason: null, scope: StudioExportScope.Project },
      publishedAt: new Date(),
    })
    .where('id', '=', versionId)
    .execute();

  return outputPath;
};

const seedSharedSpaceFixture = async (ctx: SpaceContext) => {
  const { user: spaceOwner } = await ctx.newUser();
  const { user: spaceMember } = await ctx.newUser();
  const todayStart = DateTime.utc().startOf('day');
  const capturedAt = todayStart.minus({ years: 2 }).plus({ hours: 10 }).toISO()!;

  const { asset: ownerAsset } = await ctx.newAsset({ ownerId: spaceOwner.id, localDateTime: capturedAt });
  const { asset: memberAsset } = await ctx.newAsset({ ownerId: spaceMember.id, localDateTime: capturedAt });

  for (const item of [ownerAsset, memberAsset]) {
    await ctx.newAssetFile({ assetId: item.id, type: AssetFileType.Preview, path: `/preview/${item.id}.jpg` });
  }

  const { album: space } = await ctx.newAlbum(
    { ownerId: spaceOwner.id, kind: AlbumKind.Space, albumName: 'Family Space' },
    [ownerAsset.id, memberAsset.id],
  );
  await ctx.newAlbumUser({ albumId: space.id, userId: spaceMember.id });

  return { spaceOwner, spaceMember, ownerAsset, memberAsset, space, todayStart };
};

describe(MemoryService.name, () => {
  beforeEach(async () => {
    testDb = await getKyselyDB();
  });

  // Reset fake timers after every test so time-pinned cases never bleed across tests.
  afterEach(() => {
    vi.useRealTimers();
  });

  describe('occasion memories and self-linked people (FL-880)', () => {
    const buildRecapSeed = (ownerId: string, subjectId: string, occasion: string | null) => ({
      ownerId,
      type: MemoryType.PersonRecap,
      occasion,
      data: {
        kind: 'person_recap',
        year: 2026,
        subject: 'person',
        subjectId,
        name: 'Margaret',
        assetCount: 3,
      },
    });

    it('resolves the owner self person and linked account people without cross-account leakage (FL-856)', async () => {
      const { ctx } = createCoreHarness();
      const { user: owner } = await ctx.newUser();
      const { user: contact } = await ctx.newUser();
      const personRepo = ctx.get(PersonRepository);

      await expect(personRepo.getSelfPersonId(owner.id)).resolves.toBeUndefined();

      const { person: linkedMother } = await ctx.newPerson({
        ownerId: owner.id,
        name: 'Margaret',
        linkedUserId: contact.id,
      });
      const { person: selfRecord } = await ctx.newPerson({
        ownerId: owner.id,
        name: 'Me',
        linkedUserId: owner.id,
      });
      await ctx.newPerson({
        ownerId: contact.id,
        name: 'Taylor',
        linkedUserId: owner.id,
      });

      await expect(personRepo.getSelfPersonId(owner.id)).resolves.toBe(selfRecord.personGroupId);
      await expect(personRepo.getSelfPersonId(contact.id)).resolves.toBeUndefined();
      await expect(personRepo.getLinkedPersonGroupId(owner.id, contact.id)).resolves.toBe(linkedMother.personGroupId);
    });

    it('matches occasion memories strictly by occasion, person, and calendar year', async () => {
      const { ctx } = createCoreHarness();
      const { user } = await ctx.newUser();
      const subjectId = factory.uuid();
      await ctx.newMemory(buildRecapSeed(user.id, subjectId, 'mothers_day'));
      const memoryRepo = ctx.get(MemoryRepository);

      await expect(memoryRepo.hasOccasionMemory(user.id, 'mothers_day', subjectId, 2026)).resolves.toBe(true);
      await expect(memoryRepo.hasOccasionMemory(user.id, 'mothers_day', subjectId, 2027)).resolves.toBe(false);
      await expect(memoryRepo.hasOccasionMemory(user.id, 'fathers_day', subjectId, 2026)).resolves.toBe(false);
      await expect(memoryRepo.hasOccasionMemory(user.id, 'mothers_day', factory.uuid(), 2026)).resolves.toBe(false);
    });

    it('keeps occasion memories distinct from the annual person recap check', async () => {
      const { ctx } = createCoreHarness();
      const { user } = await ctx.newUser();
      const subjectId = factory.uuid();
      await ctx.newMemory(buildRecapSeed(user.id, subjectId, 'mothers_day'));
      const memoryRepo = ctx.get(MemoryRepository);

      await expect(memoryRepo.hasSubjectMemory(user.id, MemoryType.PersonRecap, subjectId, 2026)).resolves.toBe(false);

      await ctx.newMemory(buildRecapSeed(user.id, subjectId, null));
      await expect(memoryRepo.hasSubjectMemory(user.id, MemoryType.PersonRecap, subjectId, 2026)).resolves.toBe(true);
    });

    it('excludes locked assets from subject queries when restricted to the open timeline', async () => {
      const { ctx } = createCoreHarness();
      const { user } = await ctx.newUser();
      const { person } = await ctx.newPerson({ ownerId: user.id });
      const { asset: visibleAsset } = await ctx.newAsset({ ownerId: user.id });
      const { asset: lockedAsset } = await ctx.newAsset({ ownerId: user.id, visibility: AssetVisibility.Locked });

      for (const item of [visibleAsset, lockedAsset]) {
        await ctx.newAssetFace({ assetId: item.id, personGroupId: person.personGroupId });
        await ctx.newAssetFile({ assetId: item.id, type: AssetFileType.Preview, path: `/preview/${item.id}.jpg` });
      }

      const memoryRepo = ctx.get(MemoryRepository);
      const everyAsset = await memoryRepo.getSubjectAssets(user.id, 'person', person.personGroupId);
      const openTimelineAssets = await memoryRepo.getSubjectAssets(
        user.id,
        'person',
        person.personGroupId,
        undefined,
        true,
      );

      expect(sortedIds(everyAsset)).toEqual([visibleAsset.id, lockedAsset.id].toSorted());
      expect(openTimelineAssets.map((item) => item.id)).toEqual([visibleAsset.id]);
    });
  });

  describe('fetching memories', () => {
    it('returns an owned memory by id', async () => {
      const { sut, ctx } = createCoreHarness();
      const { memory, auth } = await seedOwnerBundle(ctx);

      await expect(sut.get(auth, memory.id)).resolves.toEqual(expect.objectContaining({ id: memory.id }));
    });

    it('denies reading a memory owned by another account', async () => {
      const { sut, ctx } = createCoreHarness();
      const { memory } = await seedOwnerBundle(ctx);
      const { user: intruder } = await ctx.newUser();

      await expect(sut.get(factory.auth({ user: intruder }), memory.id)).rejects.toThrow(
        'Not found or no memory.read access',
      );
    });
  });

  describe('repository cleanup and lock transitions', () => {
    it('retains a locked asset across cleanup, hides the memory while locked, and restores access on unlock (FL-34, FL-195)', async () => {
      const { sut, ctx } = createCoreHarness();
      const { memory, asset, user, auth } = await seedOwnerBundle(ctx);
      const unlockedAuth = withElevatedSession(auth);

      await ctx.newMemoryAsset({ memoryId: memory.id, assetId: asset.id });
      const assetRepo = ctx.get(AssetRepository);
      await assetRepo.lock([asset.id], AssetLockReason.Marked, user.id);

      await ctx.get(MemoryRepository).cleanup();

      await expect(sut.get(auth, memory.id)).rejects.toThrow('Not found or no memory.read access');
      await expect(sut.search(auth, {})).resolves.not.toEqual(
        expect.arrayContaining([expect.objectContaining({ id: memory.id })]),
      );
      await expect(sut.get(unlockedAuth, memory.id)).resolves.toEqual(
        expect.objectContaining({ assets: [expect.objectContaining({ id: asset.id })] }),
      );

      await assetRepo.unlock([asset.id]);

      await expect(sut.get(auth, memory.id)).resolves.toEqual(
        expect.objectContaining({ assets: [expect.objectContaining({ id: asset.id })] }),
      );
    });
  });

  describe('updating memories', () => {
    it('persists updates for the memory owner', async () => {
      const { sut, ctx } = createCoreHarness();
      const { memory, auth } = await seedOwnerBundle(ctx);

      await expect(sut.get(auth, memory.id)).resolves.toEqual(expect.objectContaining({ isSaved: false }));
      await expect(sut.update(auth, memory.id, { isSaved: true })).resolves.toEqual(
        expect.objectContaining({ id: memory.id, isSaved: true }),
      );
    });

    it('rejects updates from a different user', async () => {
      const { sut, ctx } = createCoreHarness();
      const { memory } = await seedOwnerBundle(ctx);
      const { user: intruder } = await ctx.newUser();

      await expect(sut.update(factory.auth({ user: intruder }), memory.id, { isSaved: true })).rejects.toThrow(
        'Not found or no memory.update access',
      );
    });
  });

  describe('deleting memories', () => {
    it('deletes an owned memory so subsequent reads fail', async () => {
      const { sut, ctx } = createCoreHarness();
      const { memory, auth } = await seedOwnerBundle(ctx);

      await expect(sut.remove(auth, memory.id)).resolves.toBeUndefined();
      await expect(sut.get(auth, memory.id)).rejects.toThrow('Not found or no memory.read access');
    });

    it('rejects deletion by another user and preserves the memory', async () => {
      const { sut, ctx } = createCoreHarness();
      const { memory, auth } = await seedOwnerBundle(ctx);
      const { user: intruder } = await ctx.newUser();

      await expect(sut.remove(factory.auth({ user: intruder }), memory.id)).rejects.toThrow(
        'Not found or no memory.delete access',
      );
      await expect(sut.get(auth, memory.id)).resolves.toEqual(expect.objectContaining({ id: memory.id }));
    });
  });

  describe('attaching assets to a memory', () => {
    it('links assets owned by the caller', async () => {
      const { sut, ctx } = createCoreHarness();
      const { memory, asset, auth } = await seedOwnerBundle(ctx);

      await expect(sut.addAssets(auth, memory.id, { ids: [asset.id] })).resolves.toEqual([
        { id: asset.id, success: true },
      ]);
    });

    it('reports NO_PERMISSION for assets the caller cannot access', async () => {
      const { sut, ctx } = createCoreHarness();
      const { memory, auth } = await seedOwnerBundle(ctx);
      const { user: stranger } = await ctx.newUser();
      const { asset: strangerAsset } = await ctx.newAsset({ ownerId: stranger.id });

      await expect(sut.addAssets(auth, memory.id, { ids: [strangerAsset.id] })).resolves.toEqual([
        { id: strangerAsset.id, success: false, error: BulkIdErrorReason.NO_PERMISSION },
      ]);
    });

    it('rejects adding assets to another user memory', async () => {
      const { sut, ctx } = createCoreHarness();
      const { memory, asset } = await seedOwnerBundle(ctx);
      const { user: intruder } = await ctx.newUser();

      await expect(sut.addAssets(factory.auth({ user: intruder }), memory.id, { ids: [asset.id] })).rejects.toThrow(
        'Not found or no memory.read access',
      );
    });

    it('refuses to link a partner-shared asset into a memory', async () => {
      const { sut, ctx } = createCoreHarness();
      const { user: recipient } = await ctx.newUser();
      const { user: sharer } = await ctx.newUser();
      await ctx.newPartner({ sharedById: sharer.id, sharedWithId: recipient.id, inTimeline: true });
      const { asset: partnerAsset } = await ctx.newAsset({ ownerId: sharer.id });

      const auth = factory.auth({ user: recipient });
      const created = await sut.create(auth, {
        type: MemoryType.OnThisDay,
        data: { year: 2021 },
        memoryAt: new Date(2021),
      });

      await expect(sut.addAssets(auth, created.id, { ids: [partnerAsset.id] })).resolves.toEqual([
        { id: partnerAsset.id, success: false, error: BulkIdErrorReason.NO_PERMISSION },
      ]);
    });
  });

  describe('removing assets from a memory', () => {
    it('detaches an asset currently attached to the memory', async () => {
      const { sut, ctx } = createCoreHarness();
      const { memory, asset, auth } = await seedOwnerBundle(ctx);
      await ctx.newMemoryAsset({ memoryId: memory.id, assetId: asset.id });

      await expect(sut.removeAssets(auth, memory.id, { ids: [asset.id] })).resolves.toEqual([
        { id: asset.id, success: true },
      ]);
    });

    it('reports NOT_FOUND when the asset is not part of the memory', async () => {
      const { sut, ctx } = createCoreHarness();
      const { memory, asset, auth } = await seedOwnerBundle(ctx);

      await expect(sut.removeAssets(auth, memory.id, { ids: [asset.id] })).resolves.toEqual([
        { id: asset.id, success: false, error: BulkIdErrorReason.NOT_FOUND },
      ]);
    });

    it('forbids removing assets from another user memory', async () => {
      const { sut, ctx } = createCoreHarness();
      const { memory, asset } = await seedOwnerBundle(ctx);
      const { user: intruder } = await ctx.newUser();
      await ctx.newMemoryAsset({ memoryId: memory.id, assetId: asset.id });

      await expect(sut.removeAssets(factory.auth({ user: intruder }), memory.id, { ids: [asset.id] })).rejects.toThrow(
        'Not found or no memory.update access',
      );
    });
  });

  describe('creating memories', () => {
    it('creates an empty OnThisDay memory with empty places metadata (FL-1394)', async () => {
      const { sut, ctx } = createCoreHarness();
      const { user } = await ctx.newUser();
      const auth = factory.auth({ user });
      const payload = {
        type: MemoryType.OnThisDay,
        data: { year: 2021 },
        memoryAt: new Date(2021),
      };

      await expect(sut.create(auth, payload)).resolves.toEqual({
        id: expect.any(String),
        type: payload.type,
        data: { ...payload.data, places: [] },
        createdAt: expect.any(Date),
        updatedAt: expect.any(Date),
        isSaved: false,
        isHidden: false,
        title: null,
        memoryAt: payload.memoryAt,
        ownerId: user.id,
        assets: [],
        favoriteCount: 0,
        importanceScore: 20,
        importanceTier: 'compact',
        templateId: 'documentary',
        studioMovieReady: false,
      });
    });

    it('creates a memory with assets and ranks EXIF cities by frequency (FL-1394)', async () => {
      const { sut, ctx } = createCoreHarness();
      const { user } = await ctx.newUser();
      const { asset: first } = await ctx.newAsset({ ownerId: user.id });
      const { asset: second } = await ctx.newAsset({ ownerId: user.id });
      const { asset: third } = await ctx.newAsset({ ownerId: user.id });
      await ctx.newExif({ assetId: first.id, city: 'Banff' });
      await ctx.newExif({ assetId: second.id, city: 'Jasper' });
      await ctx.newExif({ assetId: third.id, city: 'Jasper' });

      const auth = factory.auth({ user });
      await expect(
        sut.create(auth, {
          type: MemoryType.OnThisDay,
          data: { year: 2021 },
          memoryAt: new Date(2021),
          assetIds: [first.id, second.id, third.id],
        }),
      ).resolves.toEqual(
        expect.objectContaining({
          id: expect.any(String),
          data: { year: 2021, places: ['Jasper', 'Banff'] },
          assets: [
            expect.objectContaining({ id: first.id }),
            expect.objectContaining({ id: second.id }),
            expect.objectContaining({ id: third.id }),
          ],
        }),
      );
    });

    it('drops asset ids owned by other users when creating a memory', async () => {
      const { sut, ctx } = createCoreHarness();
      const { user: owner } = await ctx.newUser();
      const { user: outsider } = await ctx.newUser();
      const { asset: ownAsset } = await ctx.newAsset({ ownerId: owner.id });
      const { asset: outsiderAsset } = await ctx.newAsset({ ownerId: outsider.id });

      await expect(
        sut.create(factory.auth({ user: owner }), {
          type: MemoryType.OnThisDay,
          data: { year: 2021 },
          memoryAt: new Date(2021),
          assetIds: [ownAsset.id, outsiderAsset.id],
        }),
      ).resolves.toEqual(
        expect.objectContaining({
          id: expect.any(String),
          assets: [expect.objectContaining({ id: ownAsset.id })],
        }),
      );
    });

    it('skips partner-shared assets during memory creation', async () => {
      const { sut, ctx } = createCoreHarness();
      const { user: recipient } = await ctx.newUser();
      const { user: sharer } = await ctx.newUser();
      await ctx.newPartner({ sharedById: sharer.id, sharedWithId: recipient.id, inTimeline: true });
      const { asset: sharedAsset } = await ctx.newAsset({ ownerId: sharer.id });

      await expect(
        sut.create(factory.auth({ user: recipient }), {
          type: MemoryType.OnThisDay,
          data: { year: 2021 },
          memoryAt: new Date(2021),
          assetIds: [sharedAsset.id],
        }),
      ).resolves.toEqual(expect.objectContaining({ assets: [] }));
    });
  });

  describe('scheduled memory generation (onMemoriesCreate)', () => {
    it('completes cleanly when no users or assets exist', async () => {
      const { sut } = createCoreHarness();
      await expect(sut.onMemoriesCreate()).resolves.not.toThrow();
    });

    it('generates an OnThisDay memory for an eligible photo from the prior year', async () => {
      const { sut, ctx } = createCoreHarness();
      const memoryRepo = ctx.get(MemoryRepository);
      const anchor = DateTime.fromObject({ year: 2025, month: 2, day: 25 }, { zone: 'utc' }) as DateTime<true>;
      const { user } = await ctx.newUser();
      const { asset } = await ctx.newAsset({ ownerId: user.id, localDateTime: anchor.minus({ years: 1 }).toISO() });
      await attachMemoryReadyMetadata(ctx, asset.id);

      vi.setSystemTime(anchor.toJSDate());
      await sut.onMemoriesCreate();

      const generated = await memoryRepo.search(user.id, {});
      expect(generated).toHaveLength(1);
      expect(generated[0]).toEqual(
        expect.objectContaining({
          id: expect.any(String),
          createdAt: expect.any(Date),
          memoryAt: expect.any(Date),
          updatedAt: expect.any(Date),
          deletedAt: null,
          ownerId: user.id,
          assets: expect.arrayContaining([expect.objectContaining({ id: asset.id })]),
          isSaved: false,
          showAt: anchor.startOf('day').toJSDate(),
          hideAt: anchor.endOf('day').toJSDate(),
          seenAt: null,
          type: 'on_this_day',
          data: { year: 2024 },
        }),
      );
    });

    it('ignores year-only and decade-only January 1 dates when generating OnThisDay memories (FL-936)', async () => {
      const { sut, ctx } = createCoreHarness();
      const assetRepo = ctx.get(AssetRepository);
      const memoryRepo = ctx.get(MemoryRepository);
      const newYearAnchor = DateTime.fromObject({ year: 2025, month: 1, day: 1 }, { zone: 'utc' }) as DateTime<true>;
      const { user } = await ctx.newUser();

      const { asset: exactDateAsset } = await ctx.newAsset({
        ownerId: user.id,
        localDateTime: '1976-01-01T10:00:00.000Z',
      });
      const { asset: yearOnlyAsset } = await ctx.newAsset({
        ownerId: user.id,
        fileCreatedAt: '1975-01-01T00:00:00.000Z',
        localDateTime: '1975-01-01T00:00:00.000Z',
        dateAccuracy: 'year',
      });
      const { asset: decadeOnlyAsset } = await ctx.newAsset({
        ownerId: user.id,
        fileCreatedAt: '1970-01-01T00:00:00.000Z',
        localDateTime: '1970-01-01T00:00:00.000Z',
        dateAccuracy: 'decade',
      });

      for (const candidate of [exactDateAsset, yearOnlyAsset, decadeOnlyAsset]) {
        await attachMemoryReadyMetadata(ctx, candidate.id, {
          make: 'Epson',
          lockedProperties: ['dateTimeOriginal', 'timeZone'],
          includeThumbnail: false,
        });
      }

      await expect(assetRepo.getByDayOfYear([user.id], { year: 2025, month: 1, day: 1 })).resolves.toEqual([
        expect.objectContaining({ year: 1976, assets: [expect.objectContaining({ id: exactDateAsset.id })] }),
      ]);

      vi.setSystemTime(newYearAnchor.toJSDate());
      await sut.onMemoriesCreate();

      const includedIds = (await memoryRepo.search(user.id, {})).flatMap((entry) =>
        entry.assets.map((item) => item.id),
      );
      expect(includedIds).toContain(exactDateAsset.id);
      expect(includedIds).not.toContain(yearOnlyAsset.id);
      expect(includedIds).not.toContain(decadeOnlyAsset.id);
    });

    it('generates OnThisDay memories for future system dates in advance', async () => {
      const { sut, ctx } = createCoreHarness();
      const memoryRepo = ctx.get(MemoryRepository);
      const futureAnchor = DateTime.fromObject({ year: 2035, month: 2, day: 26 }, { zone: 'utc' }) as DateTime<true>;
      const { user } = await ctx.newUser();
      const { asset } = await ctx.newAsset({
        ownerId: user.id,
        localDateTime: futureAnchor.minus({ years: 1 }).toISO(),
      });
      await attachMemoryReadyMetadata(ctx, asset.id);

      vi.setSystemTime(futureAnchor.toJSDate());
      await sut.onMemoriesCreate();

      const generated = await memoryRepo.search(user.id, {});
      expect(generated).toHaveLength(1);
      expect(generated[0]).toEqual(
        expect.objectContaining({
          id: expect.any(String),
          createdAt: expect.any(Date),
          memoryAt: expect.any(Date),
          updatedAt: expect.any(Date),
          deletedAt: null,
          ownerId: user.id,
          assets: expect.arrayContaining([expect.objectContaining({ id: asset.id })]),
          isSaved: false,
          showAt: futureAnchor.startOf('day').toJSDate(),
          hideAt: futureAnchor.endOf('day').toJSDate(),
          seenAt: null,
          type: 'on_this_day',
          data: { year: 2034 },
        }),
      );
    });

    it('avoids creating duplicate memories when invoked repeatedly on the same day', async () => {
      const { sut, ctx } = createCoreHarness();
      const memoryRepo = ctx.get(MemoryRepository);
      const anchor = DateTime.fromObject({ year: 2025, month: 2, day: 20 }, { zone: 'utc' }) as DateTime<true>;
      const { user } = await ctx.newUser();

      for (const offsetDays of [3, 4, 5]) {
        const { asset } = await ctx.newAsset({
          ownerId: user.id,
          localDateTime: anchor.minus({ year: 1 }).plus({ days: offsetDays }).toISO(),
        });
        await attachMemoryReadyMetadata(ctx, asset.id);
      }

      vi.setSystemTime(anchor.toJSDate());
      await sut.onMemoriesCreate();
      expect(await memoryRepo.search(user.id, {})).toHaveLength(1);

      await sut.onMemoriesCreate();
      expect(await memoryRepo.search(user.id, {})).toHaveLength(1);
    });

    it('reports preparing before first generation and groups sparse years into a shared memory (FL-1408)', async () => {
      const { sut, ctx } = createCoreHarness();
      const memoryRepo = ctx.get(MemoryRepository);
      const anchor = DateTime.fromObject({ year: 2025, month: 3, day: 14 }, { zone: 'utc' }) as DateTime<true>;
      const { user } = await ctx.newUser();
      const auth = factory.auth({ user });

      for (const yearsAgo of [1, 3, 6]) {
        const { asset } = await ctx.newAsset({
          ownerId: user.id,
          localDateTime: anchor.minus({ years: yearsAgo }).toISO(),
        });
        await attachMemoryReadyMetadata(ctx, asset.id, { includeThumbnail: false, uniquePaths: true });
      }

      vi.setSystemTime(anchor.toJSDate());
      await expect(sut.statistics(auth, {})).resolves.toEqual({ total: 0, preparing: true });

      await sut.onMemoriesCreate();

      const generated = await memoryRepo.search(user.id, {});
      expect(generated).toHaveLength(1);
      expect(generated[0]).toEqual(expect.objectContaining({ type: 'on_this_day', data: { year: 2024 } }));
      expect(generated[0].assets).toHaveLength(3);
      await expect(sut.statistics(auth, {})).resolves.toEqual({ total: 1 });
    });
  });

  describe('hidden and locked item enforcement (FL-195)', () => {
    it('counts only memories that contain searchable non-deleted assets', async () => {
      const { sut, ctx } = createCoreHarness();
      const { user } = await ctx.newUser();
      const auth = factory.auth({ user });
      const { memory } = await ctx.newMemory({ ownerId: user.id });
      const { asset: trashedAsset } = await ctx.newAsset({ ownerId: user.id, deletedAt: new Date() });
      await ctx.newMemoryAsset({ memoryId: memory.id, assetId: trashedAsset.id });

      await expect(sut.search(auth, {})).resolves.toEqual([]);
      await expect(sut.statistics(auth, {})).resolves.toEqual({ total: 0 });
    });

    it('conceals an entire memory containing any locked asset in standard sessions and reveals it only to the owner when elevated', async () => {
      const { sut, ctx } = createCoreHarness();
      const { user } = await ctx.newUser();
      const standardAuth = factory.auth({ user });
      const elevatedAuth = withElevatedSession(standardAuth);

      const { memory: mixedMemory } = await ctx.newMemory({ ownerId: user.id });
      const { memory: openMemory } = await ctx.newMemory({ ownerId: user.id });
      const { asset: openAsset } = await ctx.newAsset({ ownerId: user.id });
      const { asset: folderLockedAsset } = await ctx.newAsset({ ownerId: user.id });

      await ctx.newMemoryAsset({ memoryId: mixedMemory.id, assetId: openAsset.id });
      await ctx.newMemoryAsset({ memoryId: mixedMemory.id, assetId: folderLockedAsset.id });
      await ctx.newMemoryAsset({ memoryId: openMemory.id, assetId: openAsset.id });
      await ctx.database
        .insertInto('asset_lock')
        .values({ assetId: folderLockedAsset.id, reason: AssetLockReason.FrameleafLockedFolder })
        .execute();

      await expect(sut.search(standardAuth, {}).then(sortedIds)).resolves.toEqual([openMemory.id]);
      await expect(sut.statistics(standardAuth, {})).resolves.toEqual({ total: 1 });
      await expect(sut.get(standardAuth, mixedMemory.id)).rejects.toThrow();
      await expect(sut.update(standardAuth, mixedMemory.id, { isSaved: true })).rejects.toThrow();

      await expect(sut.search(elevatedAuth, {}).then(sortedIds)).resolves.toEqual(
        [mixedMemory.id, openMemory.id].toSorted(),
      );
      await expect(sut.statistics(elevatedAuth, {})).resolves.toEqual({ total: 2 });
      const revealed = await sut.get(elevatedAuth, mixedMemory.id);
      expect(sortedIds(revealed.assets)).toEqual([openAsset.id, folderLockedAsset.id].toSorted());

      const { user: anotherUser } = await ctx.newUser();
      const anotherElevated = withElevatedSession(factory.auth({ user: anotherUser }), 's2');
      await expect(sut.get(anotherElevated, mixedMemory.id)).rejects.toThrow();
    });

    it('hides a memory containing an asset matched by the owner hidden-content tag filter while locked', async () => {
      const { sut, ctx } = createCoreHarness();
      const { user } = await ctx.newUser();
      const { memory } = await ctx.newMemory({ ownerId: user.id });
      const { asset: regularAsset } = await ctx.newAsset({ ownerId: user.id });
      const { asset: taggedAsset } = await ctx.newAsset({ ownerId: user.id });
      await ctx.newMemoryAsset({ memoryId: memory.id, assetId: regularAsset.id });
      await ctx.newMemoryAsset({ memoryId: memory.id, assetId: taggedAsset.id });

      const { tag } = await ctx.newTag({ userId: user.id, value: 'Private' });
      await ctx.newTagAsset({ tagIds: [tag.id], assetIds: [taggedAsset.id] });

      const filteredAuth = factory.auth({ user });
      filteredAuth.hiddenContent = {
        userId: user.id,
        includeNsfw: false,
        tagIds: [tag.id],
        personIds: [],
        petIds: [],
        scope: 'owned',
      };

      await expect(sut.search(filteredAuth, {})).resolves.toEqual([]);
      await expect(sut.get(filteredAuth, memory.id)).rejects.toThrow();

      const elevatedAuth = withElevatedSession(factory.auth({ user }));
      await expect(sut.get(elevatedAuth, memory.id)).resolves.toEqual(
        expect.objectContaining({
          assets: expect.arrayContaining([expect.objectContaining({ id: taggedAsset.id })]),
        }),
      );
    });

    it('still generates memories from locked assets and restricts visibility to elevated sessions', async () => {
      const { sut, ctx } = createCoreHarness();
      const anchor = DateTime.fromObject({ year: 2025, month: 3, day: 12 }, { zone: 'utc' }) as DateTime<true>;
      const { user } = await ctx.newUser();
      const { asset } = await ctx.newAsset({ ownerId: user.id, localDateTime: anchor.minus({ years: 1 }).toISO() });
      await attachMemoryReadyMetadata(ctx, asset.id, { uniquePaths: true });
      await ctx.get(AssetRepository).lock([asset.id], AssetLockReason.Marked, user.id);

      vi.setSystemTime(anchor.toJSDate());
      await sut.onMemoriesCreate();

      const standardAuth = factory.auth({ user });
      const elevatedAuth = withElevatedSession(standardAuth);

      await expect(sut.search(standardAuth, {})).resolves.toEqual([]);
      const visible = await sut.search(elevatedAuth, {});
      expect(visible).toHaveLength(1);
      expect(visible[0].assets.map((item) => item.id)).toEqual([asset.id]);
    });
  });

  describe('pet filtering in search', () => {
    it('omits photos containing a hidden pet from search results', async () => {
      const { sut, ctx } = createCoreHarness();
      const { auth, plainAsset } = await seedPetPhotoMemory(ctx, { isHidden: true });

      const found = await sut.search(auth, {});
      expect(found).toHaveLength(1);
      expect(found[0].assets.map((item) => item.id)).toEqual([plainAsset.id]);
    });

    it('retains photos where the hidden pet observation was rejected by the owner', async () => {
      const { sut, ctx } = createCoreHarness();
      const { auth, petAsset } = await seedPetPhotoMemory(ctx, {
        isHidden: true,
        observationState: PetObservationState.Rejected,
      });

      const found = await sut.search(auth, {});
      expect(found[0].assets.map((item) => item.id)).toContain(petAsset.id);
    });
  });

  describe('single-memory reads and updates with filtered pets (FL-62)', () => {
    it('never exposes a hidden pet photo when hiding, restoring, or fetching a memory', async () => {
      const { sut, ctx } = createCoreHarness();
      const { auth, memory, plainAsset } = await seedPetPhotoMemory(ctx, { isHidden: true });

      const afterHide = await sut.update(auth, memory.id, { isHidden: true });
      const afterRestore = await sut.update(auth, memory.id, { isHidden: false });
      const fetched = await sut.get(auth, memory.id);

      for (const snapshot of [afterHide, afterRestore, fetched]) {
        expect(snapshot.assets.map((item) => item.id)).toEqual([plainAsset.id]);
      }
    });

    it('excludes photos of a pet marked show-less across update, get, and targeted search', async () => {
      const { sut, ctx } = createCoreHarness();
      const { auth, memory, plainAsset, pet } = await seedPetPhotoMemory(ctx, { isHidden: false });
      await sut.addShowLess(auth, { kind: MemoryShowLessKind.Pet, value: pet.id });

      const updated = await sut.update(auth, memory.id, { isHidden: false, title: 'Our walk' });
      const fetched = await sut.get(auth, memory.id);
      const [searched] = await sut.search(auth, { id: memory.id });

      for (const snapshot of [updated, fetched, searched]) {
        expect(snapshot.assets.map((item) => item.id)).toEqual([plainAsset.id]);
      }
    });
  });

  describe('person birthdays and recaps after face and identity edits (FL-57)', () => {
    it('reflects the person updated display name in both search and get responses', async () => {
      const { sut, ctx } = createCoreHarness();
      const { auth, primaryPerson, memory } = await seedPersonSubjectMemory(ctx);

      await ctx.database
        .updateTable('person')
        .set({ name: 'Anna' })
        .where('personGroupId', '=', primaryPerson.personGroupId)
        .execute();

      const [searched] = await sut.search(auth, {});
      const fetched = await sut.get(auth, memory.id);

      for (const snapshot of [searched, fetched]) {
        expect(snapshot.data).toEqual(expect.objectContaining({ name: 'Anna' }));
      }
    });

    it('drops a photo whose face was reassigned to another person and restores it when undone', async () => {
      const { sut, ctx } = createCoreHarness();
      const { user, auth, primaryPerson, secondaryPerson, reassignedAsset, retainedAsset, movableFace, memory } =
        await seedPersonSubjectMemory(ctx, MemoryType.PersonRecap);

      const { memory: dateMemory } = await ctx.newMemory({ ownerId: user.id, data: { year: 2020 } });
      await ctx.newMemoryAsset({ memoryId: dateMemory.id, assetId: reassignedAsset.id });

      const assignFaceTo = (personGroupId: string) =>
        ctx.database.updateTable('asset_face').set({ personGroupId }).where('id', '=', movableFace.id).execute();

      await assignFaceTo(secondaryPerson.personGroupId);
      const recapFromSearch = (await sut.search(auth, {})).find((item) => item.id === memory.id);
      expect(recapFromSearch?.assets.map((item) => item.id)).toEqual([retainedAsset.id]);
      expect((await sut.get(auth, memory.id)).assets.map((item) => item.id)).toEqual([retainedAsset.id]);
      expect((await sut.get(auth, dateMemory.id)).assets.map((item) => item.id)).toEqual([reassignedAsset.id]);

      await assignFaceTo(primaryPerson.personGroupId);
      expect(sortedIds((await sut.get(auth, memory.id)).assets)).toEqual(
        [reassignedAsset.id, retainedAsset.id].toSorted(),
      );
    });

    it('hides person memories when the person is suppressed by hidden-content rules, hidden, or deleted', async () => {
      const { sut, ctx } = createCoreHarness();
      const { user, auth, primaryPerson, memory } = await seedPersonSubjectMemory(ctx);
      const suppressedAuth = {
        ...factory.auth({ user }),
        hiddenContent: { ...emptyHiddenContentFilter(user.id), personIds: [primaryPerson.personGroupId] },
      };

      await expect(sut.search(suppressedAuth, {})).resolves.toEqual([]);
      await expect(sut.get(suppressedAuth, memory.id)).rejects.toThrow(/not found/i);

      await ctx.database
        .updateTable('person')
        .set({ isHidden: true })
        .where('personGroupId', '=', primaryPerson.personGroupId)
        .execute();
      await expect(sut.search(auth, {})).resolves.toEqual([]);
      await expect(sut.statistics(auth, {})).resolves.toEqual({ total: 0 });

      await ctx.database.deleteFrom('person').where('personGroupId', '=', primaryPerson.personGroupId).execute();
      await expect(sut.search(auth, {})).resolves.toEqual([]);
      await expect(sut.statistics(auth, { type: MemoryType.Birthday })).resolves.toEqual({ total: 0 });
      await expect(sut.get(auth, memory.id)).rejects.toThrow(/not found/i);
    });
  });

  describe('scheduled memory cleanup (onMemoriesCleanup)', () => {
    it('executes cleanly against an empty media directory', async () => {
      const { sut } = createCoreHarness();
      const tempMediaRoot = mkdtempSync(join(tmpdir(), 'memory-cleanup-'));
      StorageCore.setMediaLocation(tempMediaRoot);
      try {
        await expect(sut.onMemoriesCleanup()).resolves.not.toThrow();
      } finally {
        StorageCore.reset();
        rmSync(tempMediaRoot, { recursive: true, force: true });
      }
    });
  });

  describe('pet stories repository queries (FL-58)', () => {
    it('selects only confirmed owner photos of named visible pets within the date range', async () => {
      const { ctx } = createCoreHarness();
      const { user: owner } = await ctx.newUser();
      const { user: stranger } = await ctx.newUser();
      const takenAt = new Date('2026-08-10T12:00:00.000Z');

      const { asset: validPhoto } = await ctx.newAsset({ ownerId: owner.id, localDateTime: takenAt });
      const { asset: rejectedPhoto } = await ctx.newAsset({ ownerId: owner.id, localDateTime: takenAt });
      const { asset: strangerPhoto } = await ctx.newAsset({ ownerId: stranger.id, localDateTime: takenAt });

      const namedPet = await ctx.database
        .insertInto('pet')
        .values({ ownerId: owner.id, name: 'Biscuit' })
        .returningAll()
        .executeTakeFirstOrThrow();
      const unnamedPet = await ctx.database
        .insertInto('pet')
        .values({ ownerId: owner.id, name: '' })
        .returningAll()
        .executeTakeFirstOrThrow();

      await ctx.database
        .insertInto('pet_observation')
        .values([
          { petId: namedPet.id, assetId: validPhoto.id },
          { petId: namedPet.id, assetId: rejectedPhoto.id, state: PetObservationState.Rejected },
          { petId: namedPet.id, assetId: strangerPhoto.id },
          { petId: unnamedPet.id, assetId: validPhoto.id },
        ])
        .execute();

      const candidates = await ctx
        .get(MemoryRepository)
        .getPetStoryCandidates(owner.id, new Date('2026-08-01T00:00:00.000Z'), new Date('2026-08-31T23:59:59.000Z'));

      expect(candidates).toEqual([
        expect.objectContaining({ petId: namedPet.id, name: 'Biscuit', assetId: validPhoto.id }),
      ]);
    });

    it('tracks previously generated pet story keys in the window even after soft deletion', async () => {
      const { ctx } = createCoreHarness();
      const { user } = await ctx.newUser();
      const memoryRepo = ctx.get(MemoryRepository);

      const created = await memoryRepo.create(
        {
          ownerId: user.id,
          type: MemoryType.PetStory,
          data: { kind: 'pet_story', year: 2026, month: '2026-08', petId: 'pet-1', name: 'Biscuit' } as never,
          memoryAt: '2026-08-01T00:00:00.000Z',
          showAt: '2026-09-01T00:00:00.000Z',
        },
        new Set(),
      );
      await ctx.database.updateTable('memory').set({ deletedAt: new Date() }).where('id', '=', created.id).execute();

      await expect(
        memoryRepo.getPetStoryKeys(user.id, new Date('2026-07-01T00:00:00.000Z'), new Date('2026-09-30T00:00:00.000Z')),
      ).resolves.toEqual(new Set(['pet-1:2026-08']));
    });
  });

  describe('time-zone birthday scheduling (FL-62)', () => {
    it('celebrates a leap-day pet birthday on February 28 across all UTC offsets without duplicating on re-run', async () => {
      const { sut, ctx } = createCoreHarness();
      const { user } = await ctx.newUser();
      const pet = await ctx.database
        .insertInto('pet')
        .values({ ownerId: user.id, name: 'Biscuit', birthDate: '2024-02-29' })
        .returning('id')
        .executeTakeFirstOrThrow();

      for (const timestamp of ['2024-06-01T10:00:00Z', '2025-03-02T10:00:00Z', '2026-08-15T10:00:00Z']) {
        const { asset } = await ctx.newAsset({ ownerId: user.id, localDateTime: timestamp });
        await ctx
          .get(AssetRepository)
          .upsertFiles([{ assetId: asset.id, type: AssetFileType.Preview, path: '/path/to/preview.jpg' }]);
        await ctx.database.insertInto('pet_observation').values({ petId: pet.id, assetId: asset.id }).execute();
      }

      vi.setSystemTime(new Date('2027-02-28T12:00:00Z'));
      await sut.onMemoriesCreate();

      // Clear generation state to verify duplicate prevention still holds on a replay.
      await ctx.database.deleteFrom('system_metadata').where('key', '=', SystemMetadataKey.MemoriesState).execute();
      await sut.onMemoriesCreate();

      const birthdayMemories = await ctx.get(MemoryRepository).search(user.id, { type: MemoryType.Birthday });
      expect(birthdayMemories).toHaveLength(1);
      expect(birthdayMemories[0]).toEqual(
        expect.objectContaining({
          data: expect.objectContaining({ kind: 'birthday', date: '2027-02-28', subjectId: pet.id, age: 3 }),
          showAt: new Date('2027-02-27T10:00:00.000Z'),
          hideAt: new Date('2027-03-01T11:59:59.999Z'),
        }),
      );
      expect(birthdayMemories[0].assets).toHaveLength(3);
    });
  });

  describe('private archive exports (FL-62)', () => {
    let mediaRoot: string;

    beforeEach(() => {
      mediaRoot = mkdtempSync(join(tmpdir(), 'memory-export-'));
      StorageCore.reset();
      StorageCore.setMediaLocation(mediaRoot);
    });

    afterEach(() => {
      StorageCore.reset();
      rmSync(mediaRoot, { recursive: true, force: true });
    });

    it('freezes the asset list at request time and restricts status and downloads to the owner', async () => {
      const { sut, ctx } = createExportHarness();
      const { user, memory, assets, auth } = await seedExportMediaBundle(ctx, mediaRoot);
      const { user: outsider } = await ctx.newUser();

      const exportRun = await sut.createExport(auth, memory.id, {});
      await sut.removeAssets(auth, memory.id, { ids: [assets[1].id] });

      await expect(sut.handleMemoryExport({ id: exportRun.id })).resolves.toBe(JobStatus.Success);

      const completed = await sut.getExport(auth, exportRun.id);
      expect(completed).toEqual(
        expect.objectContaining({ status: MemoryExportStatus.Ready, assetCount: 2, processedAssets: 2 }),
      );
      expect(existsSync(exportZipPath(user.id, exportRun.id))).toBe(true);

      const download = await sut.downloadExport(auth, exportRun.id);
      // Consume the stream fully before afterEach removes mediaRoot so no lazy open fails asynchronously.
      const zipBytes = await buffer(download.stream);
      expect(download.length).toBe(completed.sizeInBytes);
      expect(zipBytes.length).toBe(completed.sizeInBytes);

      const outsiderAuth = factory.auth({ user: outsider });
      await expect(sut.getExport(outsiderAuth, exportRun.id)).rejects.toThrow();
      await expect(sut.downloadExport(outsiderAuth, exportRun.id)).rejects.toThrow();
      await expect(sut.getExports(outsiderAuth)).resolves.toEqual([]);
    });

    it('reuses an active export request and permits a fresh attempt once a run fails', async () => {
      const { sut, ctx } = createExportHarness();
      const { memory, auth } = await seedExportMediaBundle(ctx, mediaRoot);

      const initialRun = await sut.createExport(auth, memory.id, {});
      await expect(sut.createExport(auth, memory.id, {})).resolves.toEqual(
        expect.objectContaining({ id: initialRun.id }),
      );

      await ctx.get(MemoryRepository).updateExport(initialRun.id, { status: MemoryExportStatus.Failed });
      const retryRun = await sut.createExport(auth, memory.id, {});
      expect(retryRun.id).not.toBe(initialRun.id);
      expect(retryRun.status).toBe(MemoryExportStatus.Pending);
    });

    it('skips worker execution and writes no archive when an export is cancelled before starting', async () => {
      const { sut, ctx } = createExportHarness();
      const { user, memory, auth } = await seedExportMediaBundle(ctx, mediaRoot);

      const exportRun = await sut.createExport(auth, memory.id, {});
      await expect(sut.cancelExport(auth, exportRun.id)).resolves.toEqual(
        expect.objectContaining({ status: MemoryExportStatus.Cancelled }),
      );

      await expect(sut.handleMemoryExport({ id: exportRun.id })).resolves.toBe(JobStatus.Skipped);
      expect(existsSync(exportZipPath(user.id, exportRun.id))).toBe(false);
      await expect(sut.downloadExport(auth, exportRun.id)).rejects.toThrow('Export is not ready');
    });

    it('deletes the archive file and revokes download access when the memory is deleted', async () => {
      const { sut, ctx } = createExportHarness();
      const { user, memory, auth } = await seedExportMediaBundle(ctx, mediaRoot);
      const exportRun = await sut.createExport(auth, memory.id, {});
      await sut.handleMemoryExport({ id: exportRun.id });
      expect(existsSync(exportZipPath(user.id, exportRun.id))).toBe(true);

      await sut.remove(auth, memory.id);

      expect(existsSync(exportZipPath(user.id, exportRun.id))).toBe(false);
      await expect(sut.downloadExport(auth, exportRun.id)).rejects.toThrow();
    });

    it('prunes orphaned archive files left behind by cascade-deleted memories during cleanup', async () => {
      const { sut, ctx } = createExportHarness();
      const { user, memory, auth } = await seedExportMediaBundle(ctx, mediaRoot);
      const exportRun = await sut.createExport(auth, memory.id, {});
      await sut.handleMemoryExport({ id: exportRun.id });

      await ctx.database.deleteFrom('memory').where('id', '=', memory.id).execute();
      expect(existsSync(exportZipPath(user.id, exportRun.id))).toBe(true);

      await sut.onMemoriesCleanup();

      expect(existsSync(exportZipPath(user.id, exportRun.id))).toBe(false);
    });

    it('marks abandoned claimed exports failed, removes partial files, and skips redelivered jobs', async () => {
      const { sut, ctx } = createExportHarness();
      const { user, memory, auth } = await seedExportMediaBundle(ctx, mediaRoot);
      const exportRun = await sut.createExport(auth, memory.id, {});
      await ctx.get(MemoryRepository).claimExport(exportRun.id);

      const partialFile = `${exportZipPath(user.id, exportRun.id)}.partial`;
      mkdirSync(join(partialFile, '..'), { recursive: true });
      writeFileSync(partialFile, 'half an archive');

      await ctx.database
        .updateTable('memory_export')
        .set({ updatedAt: new Date(Date.now() - 2 * 60 * 60 * 1000) })
        .where('id', '=', exportRun.id)
        .execute();

      await sut.onMemoriesCleanup();

      await expect(sut.getExport(auth, exportRun.id)).resolves.toEqual(
        expect.objectContaining({
          status: MemoryExportStatus.Failed,
          error: 'Export was interrupted and did not resume',
        }),
      );
      expect(existsSync(partialFile)).toBe(false);
      await expect(sut.handleMemoryExport({ id: exportRun.id })).resolves.toBe(JobStatus.Skipped);
    });
  });

  describe('highlight video exports (FL-194)', () => {
    let mediaRoot: string;

    beforeEach(() => {
      // Resolve symlinked OS tmpdir paths so owner-restore path verification matches canonical paths.
      mediaRoot = realpathSync(mkdtempSync(join(tmpdir(), 'memory-highlight-')));
      StorageCore.reset();
      StorageCore.setMediaLocation(mediaRoot);
    });

    afterEach(() => {
      StorageCore.reset();
      rmSync(mediaRoot, { recursive: true, force: true });
    });

    it('creates a highlight render on demand, tracks render progress, streams output, and blocks other users', async () => {
      const harness = createHighlightHarness();
      const { sut, ctx, exportVersionRepo } = harness;
      const { user, memory, auth } = await seedHighlightMemory(ctx);
      const { user: outsider } = await ctx.newUser();
      const outsiderAuth = factory.auth({ user: outsider });

      await expect(sut.getExports(auth, memory.id)).resolves.toEqual([]);
      expect(await testDb.selectFrom('studio_project').where('ownerId', '=', user.id).execute()).toEqual([]);

      const requested = await sut.createExport(auth, memory.id, {
        format: MemoryExportFormat.Highlight,
        highlight: { lengthSeconds: 30, resolution: '1080p' },
      });
      expect(requested).toEqual(
        expect.objectContaining({
          status: MemoryExportStatus.Running,
          format: MemoryExportFormat.Highlight,
          highlight: expect.objectContaining({ lengthSeconds: 30, resolution: '1080p', progress: 0 }),
        }),
      );

      const storedExport = await ctx.get(MemoryRepository).getExport(requested.id, user.id);
      const versionRecord = await exportVersionRepo.getById(storedExport!.studioExportVersionId!);
      expect(versionRecord).toEqual(expect.objectContaining({ projectId: storedExport!.studioProjectId }));

      await testDb
        .updateTable('media_operation')
        .set({ progress: 40 })
        .where('id', '=', versionRecord!.renderOperationId!)
        .execute();
      await expect(sut.getExport(auth, requested.id)).resolves.toEqual(
        expect.objectContaining({ highlight: expect.objectContaining({ progress: 40 }) }),
      );

      await publishRetainedHighlight(testDb, user.id, versionRecord!.id);
      const ready = await sut.getExport(auth, requested.id);
      expect(ready).toEqual(expect.objectContaining({ status: MemoryExportStatus.Ready, isDownloadable: true }));

      const download = await sut.downloadExport(auth, requested.id);
      await expect(text(download.stream)).resolves.toBe('a highlight video');
      expect(download.disposition).toContain('.mp4');

      await expect(sut.getExport(outsiderAuth, requested.id)).rejects.toThrow();
      await expect(sut.downloadExport(outsiderAuth, requested.id)).rejects.toThrow();
      await expect(sut.saveExportToLibrary(outsiderAuth, requested.id)).rejects.toThrow();
    });

    it('cancels an active highlight, removes its studio project, and allows starting a new render', async () => {
      const { sut, ctx, projectRepo } = createHighlightHarness();
      const { user, memory, auth } = await seedHighlightMemory(ctx);

      const firstRender = await sut.createExport(auth, memory.id, { format: MemoryExportFormat.Highlight });
      const projectId = (await ctx.get(MemoryRepository).getExport(firstRender.id, user.id))!.studioProjectId!;

      await expect(sut.cancelExport(auth, firstRender.id)).resolves.toEqual(
        expect.objectContaining({ status: MemoryExportStatus.Cancelled }),
      );
      expect(await projectRepo.getById(projectId)).toBeUndefined();

      const secondRender = await sut.createExport(auth, memory.id, { format: MemoryExportFormat.Highlight });
      expect(secondRender.id).not.toBe(firstRender.id);
      expect(secondRender.status).toBe(MemoryExportStatus.Running);
    });

    it('saves a highlight to the library on request and preserves the saved asset after memory removal', async () => {
      const { sut, ctx } = createHighlightHarness();
      const { user, memory, auth } = await seedHighlightMemory(ctx);

      const render = await sut.createExport(auth, memory.id, { format: MemoryExportFormat.Highlight });
      const exportRow = await ctx.get(MemoryRepository).getExport(render.id, user.id);
      const retainedPath = await publishRetainedHighlight(testDb, user.id, exportRow!.studioExportVersionId!);
      await sut.getExport(auth, render.id);

      const savedExport = await sut.saveExportToLibrary(auth, render.id);
      const savedAssetId = savedExport.highlight!.savedAssetId!;
      expect(savedAssetId).toBeTruthy();
      expect(existsSync(retainedPath)).toBe(false);

      const persistedAsset = await testDb
        .selectFrom('asset')
        .select(['ownerId', 'originalPath', 'deletedAt'])
        .where('id', '=', savedAssetId)
        .executeTakeFirstOrThrow();
      expect(persistedAsset).toEqual(expect.objectContaining({ ownerId: user.id, deletedAt: null }));
      expect(existsSync(persistedAsset.originalPath)).toBe(true);

      await sut.remove(auth, memory.id);
      expect(existsSync(persistedAsset.originalPath)).toBe(true);
    });

    it('deletes the retained highlight file and studio project when the memory is deleted', async () => {
      const { sut, ctx, projectRepo } = createHighlightHarness();
      const { user, memory, auth } = await seedHighlightMemory(ctx);

      const render = await sut.createExport(auth, memory.id, { format: MemoryExportFormat.Highlight });
      const exportRow = await ctx.get(MemoryRepository).getExport(render.id, user.id);
      const retainedPath = await publishRetainedHighlight(testDb, user.id, exportRow!.studioExportVersionId!);
      await sut.getExport(auth, render.id);

      await sut.remove(auth, memory.id);

      expect(existsSync(retainedPath)).toBe(false);
      expect(await projectRepo.getById(exportRow!.studioProjectId!)).toBeUndefined();
      await expect(sut.downloadExport(auth, render.id)).rejects.toThrow();
    });

    it('cleans up studio projects for expired memories without failing long-running renders on saved memories', async () => {
      const { sut, ctx, projectRepo } = createHighlightHarness();
      const { user, memory: expiredMemory, auth: expiredAuth } = await seedHighlightMemory(ctx);
      const savedFixture = await seedHighlightMemory(ctx);

      const expiredRender = await sut.createExport(expiredAuth, expiredMemory.id, {
        format: MemoryExportFormat.Highlight,
      });
      const activeRender = await sut.createExport(savedFixture.auth, savedFixture.memory.id, {
        format: MemoryExportFormat.Highlight,
      });
      const expiredProjectId = (await ctx.get(MemoryRepository).getExport(expiredRender.id, user.id))!.studioProjectId!;

      await testDb
        .updateTable('memory')
        .set({ createdAt: DateTime.now().minus({ days: 31 }).toJSDate(), isSaved: false })
        .where('id', '=', expiredMemory.id)
        .execute();
      await testDb.updateTable('memory').set({ isSaved: true }).where('id', '=', savedFixture.memory.id).execute();
      await testDb
        .updateTable('memory_export')
        .set({ updatedAt: new Date(Date.now() - 3 * 60 * 60 * 1000) })
        .where('id', '=', activeRender.id)
        .execute();

      await sut.onMemoriesCleanup();

      expect(await projectRepo.getById(expiredProjectId)).toBeUndefined();
      await expect(sut.getExport(expiredAuth, expiredRender.id)).rejects.toThrow();
      await expect(sut.getExport(savedFixture.auth, activeRender.id)).resolves.toEqual(
        expect.objectContaining({ status: MemoryExportStatus.Running }),
      );
    });

    it('restricts highlight rendering destinations to local home targets and rejects cloud schema values', async () => {
      const { sut, ctx } = createHighlightHarness();
      const { memory, auth } = await seedHighlightMemory(ctx);

      const render = await sut.createExport(auth, memory.id, {
        format: MemoryExportFormat.Highlight,
        highlight: { destination: MediaOperationDestination.Lan },
      });
      expect(render.highlight?.destination).toBe(MediaOperationDestination.Lan);

      const cloudParse = MemoryExportCreateDto.schema.safeParse({
        format: MemoryExportFormat.Highlight,
        highlight: { destination: MediaOperationDestination.FrameleafCloud },
      });
      expect(cloudParse.success).toBe(false);
    });
  });

  describe('shared space memories (FL-829)', () => {
    it('surfaces only other members items for a space member and stops once memories are toggled off', async () => {
      const { ctx } = createSpaceHarness();
      const { spaceMember, ownerAsset, space, todayStart } = await seedSharedSpaceFixture(ctx);
      const memoryRepo = ctx.get(MemoryRepository);
      const targetDay = { year: todayStart.year, month: todayStart.month, day: todayStart.day };

      await expect(memoryRepo.getSpaceOnThisDayCandidates(spaceMember.id, targetDay, 60)).resolves.toEqual([
        expect.objectContaining({ spaceId: space.id, spaceName: 'Family Space', id: ownerAsset.id }),
      ]);

      await ctx.get(AlbumUserRepository).setIncludeInMemories({ albumId: space.id, userId: spaceMember.id }, false);
      await expect(memoryRepo.getSpaceOnThisDayCandidates(spaceMember.id, targetDay, 60)).resolves.toEqual([]);
    });

    it('attaches space metadata when opted in, respects toggle changes, and cleans up after leaving the space', async () => {
      const { sut, ctx } = createSpaceHarness();
      const { spaceMember, ownerAsset, space, todayStart } = await seedSharedSpaceFixture(ctx);
      const memberAuth = factory.auth({ user: spaceMember });

      const { result: spaceMemory } = await ctx.newMemory({
        ownerId: spaceMember.id,
        type: MemoryType.OnThisDay,
        data: { year: todayStart.year - 2 },
        sourceSpaceId: space.id,
      });
      await ctx.newMemoryAsset({ memoryId: spaceMemory.id, assetId: ownerAsset.id });

      await expect(sut.search(memberAuth, { includeSpaces: true })).resolves.toEqual([
        expect.objectContaining({ id: spaceMemory.id, sourceSpace: { id: space.id, name: 'Family Space' } }),
      ]);
      await expect(sut.search(memberAuth, {})).resolves.toEqual([]);

      const albumUserRepo = ctx.get(AlbumUserRepository);
      await albumUserRepo.setIncludeInMemories({ albumId: space.id, userId: spaceMember.id }, false);
      await expect(sut.search(memberAuth, { includeSpaces: true })).resolves.toEqual([]);
      await albumUserRepo.setIncludeInMemories({ albumId: space.id, userId: spaceMember.id }, true);
      await expect(sut.search(memberAuth, { includeSpaces: true })).resolves.toHaveLength(1);

      await albumUserRepo.delete({ albumId: space.id, userId: spaceMember.id });
      await expect(sut.search(memberAuth, { includeSpaces: true })).resolves.toEqual([]);
      await expect(sut.get(memberAuth, spaceMemory.id)).rejects.toThrow('Not found or no memory.read access');

      const memoryRepo = ctx.get(MemoryRepository);
      const orphaned = await memoryRepo.getLeftSpaceMemories();
      expect(orphaned).toContainEqual({ id: spaceMemory.id, ownerId: spaceMember.id });
      await memoryRepo.removeLeftSpaceMemories([spaceMemory.id]);
      await expect(memoryRepo.get(spaceMemory.id)).resolves.toBeUndefined();
    });

    it('filters locked and NSFW items from another member without dropping the remaining space memory items', async () => {
      const { sut, ctx } = createSpaceHarness();
      const { spaceOwner, spaceMember, ownerAsset, space, todayStart } = await seedSharedSpaceFixture(ctx);
      const memberAuth = factory.auth({ user: spaceMember });

      const { asset: lockedAsset } = await ctx.newAsset({ ownerId: spaceOwner.id, visibility: AssetVisibility.Locked });
      const { asset: nsfwAsset } = await ctx.newAsset({ ownerId: spaceOwner.id, is_nsfw: true });
      await ctx.get(AlbumRepository).addAssetIds(space.id, [lockedAsset.id, nsfwAsset.id]);

      const { result: spaceMemory } = await ctx.newMemory({
        ownerId: spaceMember.id,
        type: MemoryType.OnThisDay,
        data: { year: todayStart.year - 2 },
        sourceSpaceId: space.id,
      });
      for (const item of [ownerAsset, lockedAsset, nsfwAsset]) {
        await ctx.newMemoryAsset({ memoryId: spaceMemory.id, assetId: item.id });
      }

      const [visible] = await sut.search(memberAuth, { includeSpaces: true });
      expect(visible.assets.map((item) => item.id)).toEqual([ownerAsset.id]);
    });

    it('excludes a space asset from a member space memory once removed from the space', async () => {
      const { sut, ctx } = createSpaceHarness();
      const { spaceMember, ownerAsset, space, todayStart } = await seedSharedSpaceFixture(ctx);
      const memberAuth = factory.auth({ user: spaceMember });

      const { result: spaceMemory } = await ctx.newMemory({
        ownerId: spaceMember.id,
        type: MemoryType.OnThisDay,
        data: { year: todayStart.year - 2 },
        sourceSpaceId: space.id,
      });
      await ctx.newMemoryAsset({ memoryId: spaceMemory.id, assetId: ownerAsset.id });

      await ctx.get(AlbumRepository).removeAssetIds(space.id, [ownerAsset.id]);
      await expect(sut.search(memberAuth, { includeSpaces: true })).resolves.toEqual([]);
    });
  });
});
