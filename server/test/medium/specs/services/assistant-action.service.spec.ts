import { UnauthorizedException } from '@nestjs/common';
import { Kysely } from 'kysely';
import type { AuthDto } from 'src/dtos/auth.dto.js';
import { StudioMovieResultSchema } from 'src/dtos/studio-movie.dto.js';
import { AssetVisibility, MediaOperationKind, MediaOperationStatus, UserMetadataKey } from 'src/enum.js';
import { AccessRepository } from 'src/repositories/access.repository.js';
import { AccountEventRepository } from 'src/repositories/account-event.repository.js';
import { AlbumRepository } from 'src/repositories/album.repository.js';
import { ApiKeyRepository } from 'src/repositories/api-key.repository.js';
import { AssetEditRepository } from 'src/repositories/asset-edit.repository.js';
import { AssetJobRepository } from 'src/repositories/asset-job.repository.js';
import { AssetRepository } from 'src/repositories/asset.repository.js';
import { AssistantActionRepository } from 'src/repositories/assistant-action.repository.js';
import { ConfigRepository } from 'src/repositories/config.repository.js';
import { CryptoRepository } from 'src/repositories/crypto.repository.js';
import { DatabaseRepository } from 'src/repositories/database.repository.js';
import { DuplicateRepository } from 'src/repositories/duplicate.repository.js';
import { EventRepository } from 'src/repositories/event.repository.js';
import { IntegrityRepository } from 'src/repositories/integrity.repository.js';
import { ItemShareRepository } from 'src/repositories/item-share.repository.js';
import { JobRepository } from 'src/repositories/job.repository.js';
import { LoggingRepository } from 'src/repositories/logging.repository.js';
import { MachineLearningRepository } from 'src/repositories/machine-learning.repository.js';
import { MapRepository } from 'src/repositories/map.repository.js';
import { MediaOperationRepository } from 'src/repositories/media-operation.repository.js';
import { MlDestinationRepository } from 'src/repositories/ml-destination.repository.js';
import { OcrRepository } from 'src/repositories/ocr.repository.js';
import { PartnerRepository } from 'src/repositories/partner.repository.js';
import { PersonRepository } from 'src/repositories/person.repository.js';
import { PhysicalFileRepository } from 'src/repositories/physical-file.repository.js';
import { SearchRepository } from 'src/repositories/search.repository.js';
import { SessionRepository } from 'src/repositories/session.repository.js';
import { SharedLinkAssetRepository } from 'src/repositories/shared-link-asset.repository.js';
import { StackRepository } from 'src/repositories/stack.repository.js';
import { StorageRepository } from 'src/repositories/storage.repository.js';
import { StudioMovieRepository } from 'src/repositories/studio-movie.repository.js';
import { StudioProjectRepository } from 'src/repositories/studio-project.repository.js';
import { SystemMetadataRepository } from 'src/repositories/system-metadata.repository.js';
import { TagRepository } from 'src/repositories/tag.repository.js';
import { TrashRepository } from 'src/repositories/trash.repository.js';
import { UserRepository } from 'src/repositories/user.repository.js';
import { WebsocketRepository } from 'src/repositories/websocket.repository.js';
import { DB } from 'src/schema/index.js';
import { AssetService } from 'src/services/asset.service.js';
import { AssistantActionService } from 'src/services/assistant-action.service.js';
import { BulkOperationService } from 'src/services/bulk-operation.service.js';
import { ImageEnrichmentService } from 'src/services/image-enrichment.service.js';
import { ItemShareService } from 'src/services/item-share.service.js';
import { MediaOperationService } from 'src/services/media-operation.service.js';
import { StudioMovieService, studioMovieClientId } from 'src/services/studio-movie.service.js';
import { StudioProjectService } from 'src/services/studio-project.service.js';
import { StudioResourceService } from 'src/services/studio-resource.service.js';
import { clearConfigCache } from 'src/utils/config.js';
import { STUDIO_ENGINE, STUDIO_ENVELOPE_SCHEMA_VERSION } from 'src/utils/studio-project.js';
import { useRealJobPublication } from 'test/fixtures/job-publication.js';
import { newMediumService } from 'test/medium.factory.js';
import { factory } from 'test/small.factory.js';
import { automock, getKyselyDB } from 'test/utils.js';

/**
 * FL-965: the assistant's Locked, sharing and movie changes, and the undo of each, on a real database.
 *
 * Real here: the action journal, the durable job rows (`MediaOperationService` and its repository), the
 * bulk worker that carries out Lock and Unlock (`BulkOperationService` over `AssetService.lock` and
 * `ImageEnrichmentService.unlockAssets`), item shares (`ItemShareService`), partnerships, the Locked-rule
 * lookup, Make a movie's submit (`StudioMovieService.create`) and Studio projects (`StudioProjectService`).
 *
 * Stood in for: whether the assistant is turned on (a settings read, covered by its own specs); logging,
 * events, websockets and background job queues; and the part of the Make a movie worker that needs music
 * and decoded audio (machine learning and ffmpeg). `movieWorker` does what that worker records instead: it
 * claims the job, creates the Studio project under the job's request key, saves the cut as a revision and
 * completes the job with it, each through the same repository and service calls the worker makes.
 */
let database: Kysely<DB>;
beforeAll(async () => {
  database = await getKyselyDB();
});
afterAll(async () => {
  clearConfigCache();
  await database?.destroy();
});
beforeEach(() => clearConfigCache());

/** A Studio document the project service accepts; `step` makes each one a different document. */
const envelope = (step: number) => ({
  schemaVersion: STUDIO_ENVELOPE_SCHEMA_VERSION,
  engine: STUDIO_ENGINE,
  engineRevision: 'assistant-undo',
  graph: { tracks: [], step },
});

/** A service these changes never reach: any call into it fails the test. */
const unused = new Proxy(
  {},
  {
    get: (_, key) => () => {
      throw new Error(`Unexpected call into an unrelated service: ${String(key)}`);
    },
  },
) as never;

const setup = () => {
  const { sut: itemShares, ctx } = newMediumService(ItemShareService, {
    database,
    real: [
      AccessRepository,
      AssetRepository,
      ConfigRepository,
      ItemShareRepository,
      SystemMetadataRepository,
      UserRepository,
    ],
    mock: [EventRepository, LoggingRepository, WebsocketRepository],
  });
  ctx.getMock(EventRepository).emit.mockResolvedValue();
  const logger = ctx.getMock(LoggingRepository);
  const access = ctx.get(AccessRepository);

  const { sut: assets, ctx: assetCtx } = newMediumService(AssetService, {
    database,
    real: [
      SessionRepository,
      AssetRepository,
      DuplicateRepository,
      AssetEditRepository,
      AssetJobRepository,
      AlbumRepository,
      AccessRepository,
      PersonRepository,
      SharedLinkAssetRepository,
      StackRepository,
      UserRepository,
      MapRepository,
      MediaOperationRepository,
      PhysicalFileRepository,
      ConfigRepository,
      SearchRepository,
      SystemMetadataRepository,
      TrashRepository,
    ],
    mock: [EventRepository, LoggingRepository, JobRepository, StorageRepository, OcrRepository, WebsocketRepository],
  });
  assetCtx.getMock(EventRepository).emit.mockResolvedValue();

  const { sut: enrichment, ctx: enrichmentCtx } = newMediumService(ImageEnrichmentService, {
    database,
    real: [
      AccessRepository,
      AssetRepository,
      DatabaseRepository,
      ConfigRepository,
      PersonRepository,
      TagRepository,
      UserRepository,
    ],
    mock: [
      EventRepository,
      JobRepository,
      LoggingRepository,
      AssetJobRepository,
      MachineLearningRepository,
      MlDestinationRepository,
      SystemMetadataRepository,
      WebsocketRepository,
    ],
  });
  Object.assign(enrichment, { db: database });
  useRealJobPublication(database, enrichmentCtx.getMock(JobRepository), [enrichment]);
  enrichmentCtx.getMock(JobRepository).queue.mockResolvedValue();
  enrichmentCtx.getMock(EventRepository).emit.mockResolvedValue();

  // The durable jobs: real rows, queued by the real service and carried out by the real bulk worker.
  const operationRepository = new MediaOperationRepository(database);
  const operations = new MediaOperationService(
    logger,
    operationRepository,
    access,
    unused,
    unused,
    unused,
    unused,
    unused,
    new AccountEventRepository(database),
  );
  const bulkWorker = new BulkOperationService(
    logger,
    operationRepository,
    access,
    ctx.get(UserRepository),
    ctx.get(ApiKeyRepository),
    assets,
    unused,
    unused,
    unused,
    unused,
    enrichment,
    unused,
    unused,
    unused,
    unused,
    unused,
    unused,
  );

  // Studio projects and Make a movie's submit, as the Studio specs build them.
  const { sut: resources } = newMediumService(StudioResourceService, {
    database,
    real: [AccessRepository, AssetRepository, CryptoRepository, IntegrityRepository],
    mock: [LoggingRepository],
  });
  const studioProjects = new StudioProjectRepository(database);
  const studio = new StudioProjectService(
    logger,
    studioProjects,
    access,
    resources,
    automock(WebsocketRepository, { args: [undefined, logger], strict: false }),
  );
  const movies = new StudioMovieService(
    logger,
    access,
    operationRepository,
    new StudioMovieRepository(database),
    studio,
    unused,
    unused,
    ctx.get(UserRepository),
    unused,
    unused,
    unused,
    unused,
  );

  const sut = new AssistantActionService(
    logger,
    new AssistantActionRepository(database),
    { requireAvailable: () => Promise.resolve({}) } as never,
    operations,
    operationRepository,
    ctx.get(AssetRepository),
    unused,
    access,
    ctx.get(AccountEventRepository),
    assets,
    unused,
    unused,
    itemShares,
    ctx.get(ItemShareRepository),
    ctx.get(PartnerRepository),
    movies,
    studio,
    studioProjects,
  );

  /**
   * The Make a movie worker, without the music. `begin` is the worker as far as its project (claimed,
   * project made, nothing saved yet); `finish` saves the cut and completes the job as the worker does.
   */
  const movieWorker = {
    begin: async (auth: AuthDto, operationId: string) => {
      const claim = await operationRepository.claimNext({
        kinds: [MediaOperationKind.StudioMovie],
        workerId: 'assistant-undo-spec',
        leaseMs: 60_000,
      });
      expect(claim?.operation.id).toBe(operationId);
      const clientId = studioMovieClientId(operationId);
      const project = await studio.create(auth, { name: 'Movie', clientId, requestKey: clientId } as never);
      return { claimToken: claim!.claimToken, clientId, projectId: project.id };
    },
    finish: async (auth: AuthDto, operationId: string) => {
      const { claimToken, clientId, projectId } = await movieWorker.begin(auth, operationId);
      const head = await studio.get(auth, projectId, clientId);
      const saved = await studio.save(auth, projectId, {
        envelope: envelope(1),
        expectedRevision: head.revision,
        requestKey: clientId,
        clientId,
      } as never);
      await studio.releaseLease(auth, projectId, { clientId } as never);
      const result = StudioMovieResultSchema.parse({
        projectId,
        revision: saved.revision,
        version: 1,
        title: 'Movie',
        sourceName: 'Your photos',
        lengthSeconds: 30,
        bpm: 120,
        bars: [0],
        beats: [0],
        downbeat: 0,
        shots: [],
        music: 'generated',
        mood: null,
        musicName: '',
        musicImportId: factory.uuid(),
        musicSeconds: 30,
      });
      await expect(operationRepository.beginValidation(operationId, claimToken, true)).resolves.toBe(true);
      await expect(
        operationRepository.publishValidated(operationId, claimToken, async (tx) => {
          await tx
            .updateTable('media_operation')
            .set({ result, projectId, processedUnits: '100' } as never)
            .where('id', '=', operationId)
            .execute();
          return true;
        }),
      ).resolves.toBe('completed');
      return { projectId, revision: saved.revision };
    },
  };

  const lockedIds = async (ids: string[]) =>
    (await database.selectFrom('asset_lock').select('assetId').where('assetId', 'in', ids).execute())
      .map(({ assetId }) => assetId)
      .toSorted();
  const visibilityOf = async (id: string) =>
    (await database.selectFrom('asset').select('visibility').where('id', '=', id).executeTakeFirstOrThrow()).visibility;
  const ownAssetIds = async (ownerId: string) =>
    (await database.selectFrom('asset').select('id').where('ownerId', '=', ownerId).execute()).map(({ id }) => id);
  const sharedIds = async (ownerId: string, userId: string) =>
    (await ctx.get(ItemShareRepository).getForAssets(ownerId, await ownAssetIds(ownerId)))
      .filter((share) => share.sharedWithId === userId)
      .map(({ assetId }) => assetId)
      .toSorted();
  const jobsOf = (ownerId: string) =>
    database.selectFrom('media_operation').select(['id', 'kind', 'status']).where('ownerId', '=', ownerId).execute();
  const jobOf = (id: string) =>
    database
      .selectFrom('media_operation')
      .select(['kind', 'status', 'result', 'snapshot'])
      .where('id', '=', id)
      .executeTakeFirstOrThrow();

  return {
    sut,
    ctx,
    assets,
    itemShares,
    enrichment,
    bulkWorker,
    studio,
    studioProjects,
    movieWorker,
    lockedIds,
    visibilityOf,
    sharedIds,
    jobsOf,
    jobOf,
  };
};

const skippedCount = (skipped: { reason: string; count: number }[], reason: string) =>
  skipped.find((entry) => entry.reason === reason)?.count ?? 0;

describe(AssistantActionService.name, () => {
  describe('share_with', () => {
    it('never shares Locked or rule-hidden items, and undo removes only the shares it added', async () => {
      const { sut, ctx, assets, itemShares, sharedIds, jobsOf } = setup();
      const { user: owner } = await ctx.newUser();
      const { user: partner } = await ctx.newUser();
      await ctx.newPartner({ sharedById: owner.id, sharedWithId: partner.id });
      const session = { id: factory.uuid() };
      const auth = factory.auth({ user: owner, session });
      const withPin = factory.auth({ user: owner, session: { ...session, hasElevatedPermission: true } });

      const { asset: first } = await ctx.newAsset({ ownerId: owner.id });
      const { asset: second } = await ctx.newAsset({ ownerId: owner.id });
      const { asset: already } = await ctx.newAsset({ ownerId: owner.id });
      const { asset: locked } = await ctx.newAsset({ ownerId: owner.id });
      await assets.lock(withPin, { ids: [locked.id] });
      const { asset: ruleHidden } = await ctx.newAsset({ ownerId: owner.id });
      const { tag } = await ctx.newTag({ userId: owner.id, value: `Medical ${factory.uuid()}` });
      await ctx.newTagAsset({ tagIds: [tag.id], assetIds: [ruleHidden.id] });
      await ctx.database
        .insertInto('user_metadata')
        .values({
          userId: owner.id,
          key: UserMetadataKey.Preferences,
          value: { privacy: { suppression: { tagIds: [tag.id], scope: 'visible' } } },
        } as never)
        .execute();
      await itemShares.share(auth, { assetIds: [already.id], userIds: [partner.id] });

      const proposal = await sut.propose(auth, {
        tool: 'share_with',
        arguments: { person: partner.name },
        assetIds: [first.id, second.id, already.id, locked.id, ruleHidden.id],
      } as never);

      expect(proposal).toMatchObject({ status: 'proposed', total: 2, sharedWith: partner.name });
      expect(skippedCount(proposal.skipped, 'locked')).toBe(2);
      expect(skippedCount(proposal.skipped, 'already_done')).toBe(1);
      // a session without the PIN is not told which items are Locked or rule-hidden
      const named = proposal.skipped.flatMap(({ sampleAssetIds }) => sampleAssetIds);
      expect(named).not.toContain(locked.id);
      expect(named).not.toContain(ruleHidden.id);
      // nothing is shared by a proposal
      await expect(sharedIds(owner.id, partner.id)).resolves.toEqual([already.id]);

      const applied = await sut.apply(auth, proposal.id);

      expect(applied).toMatchObject({ status: 'applied', total: 2, canUndo: true, mediaOperationId: null });
      // the Locked and the rule-hidden item are shared with nobody
      await expect(sharedIds(owner.id, partner.id)).resolves.toEqual([already.id, first.id, second.id].toSorted());
      // sharing is not a bulk job
      await expect(jobsOf(owner.id)).resolves.toEqual([]);

      // the owner takes one share back themself; undo leaves that item alone and says so
      await itemShares.unshare(auth, { assetIds: [second.id], userIds: [partner.id] });
      const undone = await sut.undo(auth, proposal.id);

      expect(undone).toMatchObject({ status: 'undone', canUndo: false, undo: { restored: 1 } });
      expect(skippedCount(undone.undo!.skipped, 'changed_since')).toBe(1);
      // the share that was there before the change is still there
      await expect(sharedIds(owner.id, partner.id)).resolves.toEqual([already.id]);
      await expect(sut.undo(auth, proposal.id)).rejects.toThrow('Only a change that was confirmed');
    });

    it('takes back the share of an item Locked since only from a session unlocked with the PIN', async () => {
      const { sut, ctx, assets, sharedIds } = setup();
      const { user: owner } = await ctx.newUser();
      const { user: partner } = await ctx.newUser();
      // either direction of a partnership counts
      await ctx.newPartner({ sharedById: partner.id, sharedWithId: owner.id });
      const session = { id: factory.uuid() };
      const auth = factory.auth({ user: owner, session });
      const withPin = factory.auth({ user: owner, session: { ...session, hasElevatedPermission: true } });
      const { asset } = await ctx.newAsset({ ownerId: owner.id });

      const proposal = await sut.propose(auth, {
        tool: 'share_with',
        arguments: { person: partner.name },
        assetIds: [asset.id],
      } as never);
      await sut.apply(auth, proposal.id);
      await expect(sharedIds(owner.id, partner.id)).resolves.toEqual([asset.id]);

      await assets.lock(withPin, { ids: [asset.id] });

      await expect(sut.undo(auth, proposal.id)).rejects.toBeInstanceOf(UnauthorizedException);
      // refused before anything was written: the change can still be undone
      await expect(sut.getAll(withPin, {})).resolves.toMatchObject({
        actions: [{ id: proposal.id, status: 'applied', canUndo: true }],
      });

      const undone = await sut.undo(withPin, proposal.id);
      expect(undone).toMatchObject({ status: 'undone', undo: { restored: 1, skipped: [] } });
      await expect(sharedIds(owner.id, partner.id)).resolves.toEqual([]);
    });

    it('refuses somebody who is not a partner', async () => {
      const { sut, ctx } = setup();
      const { user: owner } = await ctx.newUser();
      const { user: stranger } = await ctx.newUser();
      const { asset } = await ctx.newAsset({ ownerId: owner.id });

      await expect(
        sut.propose(factory.auth({ user: owner, session: {} }), {
          tool: 'share_with',
          arguments: { person: stranger.name },
          assetIds: [asset.id],
        } as never),
      ).rejects.toThrow('No partner of yours has that name');
    });

    it('shares nothing when the partnership ended after the proposal', async () => {
      const { sut, ctx, sharedIds } = setup();
      const { user: owner } = await ctx.newUser();
      const { user: partner } = await ctx.newUser();
      await ctx.newPartner({ sharedById: owner.id, sharedWithId: partner.id });
      const auth = factory.auth({ user: owner, session: {} });
      const { asset } = await ctx.newAsset({ ownerId: owner.id });

      const proposal = await sut.propose(auth, {
        tool: 'share_with',
        arguments: { person: partner.name },
        assetIds: [asset.id],
      } as never);
      await ctx.database
        .deleteFrom('partner')
        .where((eb) =>
          eb.or([
            eb.and([eb('sharedById', '=', owner.id), eb('sharedWithId', '=', partner.id)]),
            eb.and([eb('sharedById', '=', partner.id), eb('sharedWithId', '=', owner.id)]),
          ]),
        )
        .execute();

      await expect(sut.apply(auth, proposal.id)).rejects.toThrow('That person is no longer your partner');
      await expect(sharedIds(owner.id, partner.id)).resolves.toEqual([]);
    });

    it('leaves a share made between the proposal and Confirm in place on undo', async () => {
      const { sut, ctx, itemShares, sharedIds } = setup();
      const { user: owner } = await ctx.newUser();
      const { user: partner } = await ctx.newUser();
      await ctx.newPartner({ sharedById: owner.id, sharedWithId: partner.id });
      const auth = factory.auth({ user: owner, session: {} });
      const { asset: first } = await ctx.newAsset({ ownerId: owner.id });
      const { asset: second } = await ctx.newAsset({ ownerId: owner.id });

      const proposal = await sut.propose(auth, {
        tool: 'share_with',
        arguments: { person: partner.name },
        assetIds: [first.id, second.id],
      } as never);
      expect(proposal).toMatchObject({ total: 2 });
      // the owner shares one of them by hand before confirming
      await itemShares.share(auth, { assetIds: [first.id], userIds: [partner.id] });

      const applied = await sut.apply(auth, proposal.id);
      expect(applied).toMatchObject({ status: 'applied', total: 1 });

      await sut.undo(auth, proposal.id);
      // only the share the change added is taken back
      await expect(sharedIds(owner.id, partner.id)).resolves.toEqual([first.id]);
    });
  });

  describe('move_to_locked', () => {
    it('locks only with the PIN, and undo puts each item back as it was', async () => {
      const { sut, ctx, assets, enrichment, bulkWorker, lockedIds, visibilityOf, jobsOf, jobOf } = setup();
      const { user: owner } = await ctx.newUser();
      const session = { id: factory.uuid() };
      const withoutPin = factory.auth({ user: owner, session });
      const withPin = factory.auth({ user: owner, session: { ...session, hasElevatedPermission: true } });

      const { asset: plain } = await ctx.newAsset({ ownerId: owner.id });
      const { asset: archived } = await ctx.newAsset({ ownerId: owner.id, visibility: AssetVisibility.Archive });
      // only the first photo of the stack is asked for; a stack is Locked and unlocked whole
      const { asset: stacked } = await ctx.newAsset({ ownerId: owner.id });
      const { asset: stackMate } = await ctx.newAsset({ ownerId: owner.id });
      await ctx.newStack({ ownerId: owner.id }, [stacked.id, stackMate.id]);
      const { asset: lockedBefore } = await ctx.newAsset({ ownerId: owner.id });
      await assets.lock(withPin, { ids: [lockedBefore.id] });
      const all = [plain.id, archived.id, stacked.id, stackMate.id, lockedBefore.id];

      const proposal = await sut.propose(withoutPin, {
        tool: 'move_to_locked',
        assetIds: [plain.id, archived.id, stacked.id, lockedBefore.id],
      } as never);
      expect(proposal).toMatchObject({ status: 'proposed', total: 3, needsUnlock: true });
      // what is Locked already is left out, and stays Locked when the change is undone
      expect(skippedCount(proposal.skipped, 'locked')).toBe(1);

      await expect(sut.apply(withoutPin, proposal.id)).rejects.toBeInstanceOf(UnauthorizedException);
      await expect(lockedIds(all)).resolves.toEqual([lockedBefore.id]);
      await expect(jobsOf(owner.id)).resolves.toEqual([]);

      const applied = await sut.apply(withPin, proposal.id);
      expect(applied).toMatchObject({ status: 'applied', total: 3, needsUnlock: false, canUndo: true });
      expect(applied.mediaOperationId).toEqual(expect.any(String));
      // the Lock is a durable job: nothing is Locked until its worker runs, and undo waits for it
      await expect(lockedIds(all)).resolves.toEqual([lockedBefore.id]);
      await expect(sut.undo(withPin, proposal.id)).rejects.toThrow('This change is still being applied');

      await bulkWorker.drain();
      await expect(jobOf(applied.mediaOperationId!)).resolves.toMatchObject({
        kind: MediaOperationKind.Bulk,
        status: MediaOperationStatus.Completed,
        result: { succeeded: 3, failed: 0 },
        snapshot: { scope: { assistantActionId: proposal.id, undo: false } },
      });
      await expect(lockedIds(all)).resolves.toEqual(all.toSorted());

      // without the PIN the answer names no Locked item, and undo is refused
      const listed = await sut.getAll(withoutPin, {});
      expect(listed.actions[0]).toMatchObject({ id: proposal.id, total: 3, sampleAssetIds: [], needsUnlock: true });
      await expect(sut.undo(withoutPin, proposal.id)).rejects.toBeInstanceOf(UnauthorizedException);
      await expect(lockedIds(all)).resolves.toEqual(all.toSorted());

      // the owner unlocks one themself; undo unlocks the rest and reports that one as changed
      await enrichment.unlockAssets(withPin, { ids: [plain.id] });
      const undone = await sut.undo(withPin, proposal.id);

      expect(undone).toMatchObject({ status: 'undone', canUndo: false, undo: { restored: 2 } });
      expect(skippedCount(undone.undo!.skipped, 'changed_since')).toBe(1);
      expect(undone.undo!.mediaOperationIds).toHaveLength(1);

      await bulkWorker.drain();
      await expect(jobOf(undone.undo!.mediaOperationIds[0])).resolves.toMatchObject({
        kind: MediaOperationKind.Bulk,
        status: MediaOperationStatus.Completed,
        result: { succeeded: 2, failed: 0 },
        snapshot: { scope: { assistantActionId: proposal.id, undo: true } },
      });
      // only what was Locked before the change is Locked now: the whole stack is out again
      await expect(lockedIds(all)).resolves.toEqual([lockedBefore.id]);
      // and each item is where it was: the archived photo is still archived, the others on the timeline
      await expect(visibilityOf(archived.id)).resolves.toBe(AssetVisibility.Archive);
      await expect(visibilityOf(plain.id)).resolves.toBe(AssetVisibility.Timeline);
      await expect(visibilityOf(stacked.id)).resolves.toBe(AssetVisibility.Timeline);
      await expect(visibilityOf(stackMate.id)).resolves.toBe(AssetVisibility.Timeline);
      await expect(sut.undo(withPin, proposal.id)).rejects.toThrow('Only a change that was confirmed');

      await bulkWorker.onShutdown();
    });
  });

  describe('make_movie', () => {
    const movieOf = async (fixture: ReturnType<typeof setup>, title: string) => {
      const { sut, ctx, assets } = fixture;
      const { user: owner } = await ctx.newUser();
      const session = { id: factory.uuid() };
      const auth = factory.auth({ user: owner, session });
      const withPin = factory.auth({ user: owner, session: { ...session, hasElevatedPermission: true } });
      const { asset: first } = await ctx.newAsset({ ownerId: owner.id });
      const { asset: second } = await ctx.newAsset({ ownerId: owner.id });
      const { asset: locked } = await ctx.newAsset({ ownerId: owner.id });
      await assets.lock(withPin, { ids: [locked.id] });

      const proposal = await sut.propose(auth, {
        tool: 'make_movie',
        arguments: { title },
        assetIds: [first.id, second.id, locked.id],
      } as never);
      return { owner, auth, first, second, locked, proposal };
    };

    it('queues the movie from the unlocked items, and undo moves an untouched movie to the Studio trash', async () => {
      const fixture = setup();
      const { sut, studio, studioProjects, movieWorker, jobsOf, jobOf } = fixture;
      const { owner, auth, first, second, proposal } = await movieOf(fixture, 'Summer');

      expect(proposal).toMatchObject({ status: 'proposed', total: 2, movieTitle: 'Summer', studioProjectId: null });
      expect(skippedCount(proposal.skipped, 'locked')).toBe(1);
      // a proposal queues nothing
      await expect(jobsOf(owner.id)).resolves.toEqual([]);

      const applied = await sut.apply(auth, proposal.id);

      // the movie is a job still to be made: there is no project to name yet
      expect(applied).toMatchObject({ status: 'applied', total: 2, canUndo: true, studioProjectId: null });
      const job = await jobOf(applied.mediaOperationId!);
      expect(job).toMatchObject({ kind: MediaOperationKind.StudioMovie, status: MediaOperationStatus.Queued });
      // exactly the items of the change: the Locked one is in no movie
      expect((job.snapshot as { assetIds: string[] }).assetIds.toSorted()).toEqual([first.id, second.id].toSorted());

      const made = await movieWorker.finish(auth, applied.mediaOperationId!);

      // once it is made the answer names its Studio project
      const listed = await sut.getAll(auth, {});
      expect(listed.actions[0]).toMatchObject({ id: proposal.id, studioProjectId: made.projectId, canUndo: true });
      await expect(studio.search(auth, { shelf: 'active' } as never)).resolves.toMatchObject({
        items: [{ id: made.projectId }],
      });

      const undone = await sut.undo(auth, proposal.id);

      expect(undone).toMatchObject({ status: 'undone', canUndo: false, undo: { movieRemoved: true, skipped: [] } });
      // in the Studio trash, not deleted for good: the person can still restore it there
      const project = await studioProjects.getById(made.projectId);
      expect(project?.deletedAt).not.toBeNull();
      expect(project?.currentRevision).toBe(made.revision);
      await expect(studio.search(auth, { shelf: 'active' } as never)).resolves.toMatchObject({ items: [] });
      await expect(studio.search(auth, { shelf: 'trash' } as never)).resolves.toMatchObject({
        items: [{ id: made.projectId }],
      });
      await expect(sut.undo(auth, proposal.id)).rejects.toThrow('Only a change that was confirmed');
    });

    it('keeps a movie that was edited since it was made, and reports it as edited_since', async () => {
      const fixture = setup();
      const { sut, studio, studioProjects, movieWorker } = fixture;
      const { auth, proposal } = await movieOf(fixture, 'Winter');
      const applied = await sut.apply(auth, proposal.id);
      const made = await movieWorker.finish(auth, applied.mediaOperationId!);

      // the person opens the movie in Studio and saves an edit
      await studio.acquireLease(auth, made.projectId, { clientId: 'tab-a' } as never);
      const edited = await studio.save(auth, made.projectId, {
        envelope: envelope(2),
        expectedRevision: made.revision,
        requestKey: 'edit',
        clientId: 'tab-a',
      } as never);
      expect(edited.revision).toBe(made.revision + 1);

      const undone = await sut.undo(auth, proposal.id);

      // the change is closed, but the edited movie is kept and every item of it is reported
      expect(undone).toMatchObject({ status: 'undone', canUndo: false, undo: { movieRemoved: false, restored: 0 } });
      expect(undone.undo!.skipped).toEqual([expect.objectContaining({ reason: 'edited_since', count: 2 })]);
      const project = await studioProjects.getById(made.projectId);
      expect(project?.deletedAt).toBeNull();
      expect(project?.currentRevision).toBe(edited.revision);
      await expect(studio.search(auth, { shelf: 'active' } as never)).resolves.toMatchObject({
        items: [{ id: made.projectId }],
      });
    });

    it('stops a movie that is still being made and takes away the empty project it began', async () => {
      const fixture = setup();
      const { sut, studio, studioProjects, movieWorker, jobOf } = fixture;
      const { auth, proposal } = await movieOf(fixture, 'Spring');
      const applied = await sut.apply(auth, proposal.id);
      // the worker has claimed the job and made its project, with no cut saved in it yet
      const begun = await movieWorker.begin(auth, applied.mediaOperationId!);

      const undone = await sut.undo(auth, proposal.id);

      expect(undone).toMatchObject({ status: 'undone', undo: { movieRemoved: true, skipped: [] } });
      // a claimed job is asked to stop; its worker acknowledges at its next step
      await expect(jobOf(applied.mediaOperationId!)).resolves.toMatchObject({
        status: MediaOperationStatus.Cancelling,
      });
      const project = await studioProjects.getById(begun.projectId);
      expect(project?.deletedAt).not.toBeNull();
      await expect(studio.search(auth, { shelf: 'active' } as never)).resolves.toMatchObject({ items: [] });
      // and no movie is ever named for it
      const listed = await sut.getAll(auth, {});
      expect(listed.actions[0]).toMatchObject({ id: proposal.id, status: 'undone', studioProjectId: null });
    });

    it('stops a movie no worker has started yet', async () => {
      const fixture = setup();
      const { sut, studio, jobOf } = fixture;
      const { auth, proposal } = await movieOf(fixture, 'Autumn');
      const applied = await sut.apply(auth, proposal.id);

      const undone = await sut.undo(auth, proposal.id);

      expect(undone).toMatchObject({ status: 'undone', undo: { movieRemoved: true, skipped: [] } });
      await expect(jobOf(applied.mediaOperationId!)).resolves.toMatchObject({
        status: MediaOperationStatus.Cancelled,
      });
      await expect(studio.search(auth, { shelf: 'active' } as never)).resolves.toMatchObject({ items: [] });
      await expect(studio.search(auth, { shelf: 'trash' } as never)).resolves.toMatchObject({ items: [] });
    });
  });
});
