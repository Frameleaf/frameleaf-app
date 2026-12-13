import { BadRequestException, ConflictException } from '@nestjs/common';
import { Kysely, sql } from 'kysely';
import { randomUUID } from 'node:crypto';
import { AssetDevelopRevisionKind, AssetDevelopRevisionStatus } from 'src/dtos/asset-develop.dto.js';
import { AssetType, AssetVisibility } from 'src/enum.js';
import { AccessRepository } from 'src/repositories/access.repository.js';
import { AssetDevelopRepository, DEVELOP_ARTIFACT_PER_ASSET } from 'src/repositories/asset-develop.repository.js';
import { AssetRepository } from 'src/repositories/asset.repository.js';
import { LoggingRepository } from 'src/repositories/logging.repository.js';
import { PhotoToolsRepository } from 'src/repositories/photo-tools.repository.js';
import { PhysicalFileRepository } from 'src/repositories/physical-file.repository.js';
import { UserRepository } from 'src/repositories/user.repository.js';
import { DB } from 'src/schema/index.js';
import { AssetDevelopService } from 'src/services/asset-develop.service.js';
import { BaseService } from 'src/services/base.service.js';
import { defaultDevelopRecipe } from 'src/utils/develop-recipe.js';
import { expectCanonicalTables } from 'test/fixtures/canonical-database.js';
import { newMediumService } from 'test/medium.factory.js';
import { factory } from 'test/small.factory.js';
import { getKyselyDB, getMocks } from 'test/utils.js';

/** FL-233: develop artifacts are tracked, counted and released (fork migration 0212). */
let db: Kysely<DB>;
beforeAll(async () => {
  db = await getKyselyDB();
});
afterAll(async () => {
  await db?.destroy();
});

const setup = () => {
  const { ctx } = newMediumService(BaseService, { database: db, real: [], mock: [LoggingRepository] });
  return { ctx, sut: new AssetDevelopRepository(db) };
};

const sha = (character: string) => character.repeat(64);
/** The owner's storage usage as the quota checks read it. */
const usage = async (userId: string) =>
  Number(
    (
      await sql<{ bytes: string }>`SELECT "quotaUsageInBytes" AS bytes FROM "user" WHERE id = ${userId}::uuid`.execute(
        db,
      )
    ).rows[0].bytes,
  );
const stored = async (assetId: string) =>
  Number(
    (
      await sql<{ count: string }>`
        SELECT count(*) AS count FROM public.asset_develop_artifact WHERE "assetId" = ${assetId}::uuid
      `.execute(db)
    ).rows[0].count,
  );
const refusals = (results: PromiseSettledResult<boolean>[]) =>
  results.flatMap((result) => {
    if (result.status === 'fulfilled') {
      return [];
    }
    // Database/admission failures must surface themselves, never count as a quota refusal.
    if (!(result.reason instanceof BadRequestException)) {
      throw result.reason;
    }
    return [result.reason.getResponse() as { code: string }];
  });

it('installs feature tables in the real canonical baseline', async () => {
  await expectCanonicalTables(db, ['asset_develop_artifact', 'asset_develop_revision']);
});

it('records an artifact once, counts it, and releases unreferenced and removed ones', async () => {
  const { ctx, sut } = setup();
  const { user } = await ctx.newUser();
  const { asset } = await ctx.newAsset({ ownerId: user.id });
  const row = (id: string) => ({
    assetId: asset.id,
    id,
    ownerId: user.id,
    kind: 'mask' as const,
    path: `/thumbs/${asset.id}_develop_artifact_${id}.png`,
    bytes: 1000,
    width: 10,
    height: 10,
  });
  await expect(sut.addArtifact(row(sha('a')))).resolves.toBe(true);
  await expect(sut.addArtifact(row(sha('a')))).resolves.toBe(false);
  await expect(sut.addArtifact(row(sha('b')))).resolves.toBe(true);
  await expect(sut.addArtifact({ ...row('../escape'), path: '/elsewhere' })).rejects.toThrow(
    /asset_develop_artifact_id_check/,
  );
  await expect(sut.getArtifacts(asset.id, [sha('a'), sha('c')])).resolves.toEqual([
    expect.objectContaining({ id: sha('a'), bytes: 1000, kind: 'mask' }),
  ]);
  await expect(stored(asset.id)).resolves.toBe(2);
  // FL-304: each new artifact is charged to its owner once; the same one again is not
  await expect(usage(user.id)).resolves.toBe(2000);

  // a saved version references `a`; `b` is unused
  await sut.create({
    assetId: asset.id,
    ownerId: user.id,
    recipe: {
      ...defaultDevelopRecipe(),
      masks: [{ id: 's', kind: 'subject', x: 0.5, y: 0.5, artifact: sha('a') }],
    } as never,
    recipeVersion: 1,
    label: null,
    status: AssetDevelopRevisionStatus.Saved,
  });
  const queue = vi.fn().mockResolvedValue(undefined);
  // within the grace period nothing is released
  await expect(sut.releaseArtifacts(queue, { unreferencedBefore: new Date(Date.now() - 60_000) })).resolves.toEqual([]);
  await expect(sut.releaseArtifacts(queue, { unreferencedBefore: new Date(Date.now() + 60_000) })).resolves.toEqual([
    row(sha('b')).path,
  ]);
  expect(queue).toHaveBeenCalledWith([row(sha('b')).path]);
  await expect(stored(asset.id)).resolves.toBe(1);
  await expect(usage(user.id)).resolves.toBe(1000);

  // a removed photo takes its artifacts with it
  await sql`DELETE FROM public.asset WHERE id = ${asset.id}::uuid`.execute(db);
  await expect(sut.releaseArtifacts(queue, { assetId: asset.id })).resolves.toEqual([row(sha('a')).path]);
  await expect(usage(user.id)).resolves.toBe(0);
});

it('keeps a file recorded again before its queued deletion runs, and restarts the grace period on use', async () => {
  const { ctx, sut } = setup();
  const { user } = await ctx.newUser();
  const { asset } = await ctx.newAsset({ ownerId: user.id });
  const artifact = {
    assetId: asset.id,
    id: sha('e'),
    ownerId: user.id,
    kind: 'fill' as const,
    path: `/thumbs/${asset.id}_develop_artifact_${sha('e')}.png`,
    bytes: 10,
    width: 1,
    height: 1,
  };
  await sut.addArtifact(artifact);
  const age = async () =>
    (
      await sql<{
        createdAt: Date;
      }>`SELECT "createdAt" FROM public.asset_develop_artifact WHERE id = ${sha('e')}`.execute(db)
    ).rows[0]?.createdAt;
  await sql`UPDATE public.asset_develop_artifact SET "createdAt" = now() - interval '30 days' WHERE id = ${sha('e')}`.execute(
    db,
  );
  // uploading it again restarts its grace period
  await expect(sut.addArtifact(artifact)).resolves.toBe(false);
  expect((await age())!.getTime()).toBeGreaterThan(Date.now() - 60_000);

  // saving a version that uses it does too, and a render needs it
  await sql`UPDATE public.asset_develop_artifact SET "createdAt" = now() - interval '30 days' WHERE id = ${sha('e')}`.execute(
    db,
  );
  const recipe = {
    ...defaultDevelopRecipe(),
    cleanup: [{ id: 'x', method: 'remove', region: { x: 0, y: 0, w: 0.5, h: 0.5 }, fill: sha('e') }],
  } as never;
  await sut.create({
    assetId: asset.id,
    ownerId: user.id,
    recipe,
    recipeVersion: 1,
    label: null,
    status: AssetDevelopRevisionStatus.Saved,
  });
  expect((await age())!.getTime()).toBeGreaterThan(Date.now() - 60_000);
  const renderable = (extra: object) =>
    sut.create({
      assetId: asset.id,
      ownerId: user.id,
      recipe: { ...defaultDevelopRecipe(), ...extra } as never,
      recipeVersion: 1,
      requireRenderable: true,
      label: null,
      status: AssetDevelopRevisionStatus.Saved,
    });
  const sky = (artifact: string, enabled = true) => ({
    id: 's',
    kind: 'sky',
    x: 0.5,
    y: 0.5,
    enabled,
    artifact,
    adjustments: { exposure: 1 },
  });
  await expect(renderable({ masks: [sky(sha('f'))] })).rejects.toThrow('not uploaded for this photo');
  // a fill never stands in for a mask bitmap
  await expect(renderable({ masks: [sky(sha('e'))] })).rejects.toThrow('not uploaded for this photo');
  // what a render never reads is kept without being required: a disabled mask or Clean Up
  await expect(
    renderable({
      masks: [sky(sha('f'), false)],
      cleanup: [{ id: 'y', method: 'remove', enabled: false, region: { x: 0, y: 0, w: 0.5, h: 0.5 }, fill: sha('9') }],
    }),
  ).resolves.toMatchObject({ assetId: asset.id });

  // released, then recorded again before the queued deletion runs: the file stays
  await sql`DELETE FROM public.asset_develop_revision WHERE "assetId" = ${asset.id}::uuid`.execute(db);
  const queue = vi.fn().mockResolvedValue(undefined);
  await sut.releaseArtifacts(queue, { unreferencedBefore: new Date(Date.now() + 60_000) });
  expect(queue).toHaveBeenCalledWith([artifact.path]);
  await sut.addArtifact(artifact);
  const unlink = vi.fn().mockResolvedValue(undefined);
  const physical = new PhysicalFileRepository(db);
  await expect(physical.deleteUnreferencedPath(artifact.path, unlink)).resolves.toMatchObject({ deleted: false });
  expect(unlink).not.toHaveBeenCalled();
});

it('holds the per-photo limit when concurrent uploads race for the remaining slots (FL-304)', async () => {
  const { ctx, sut } = setup();
  const { user } = await ctx.newUser();
  const { asset } = await ctx.newAsset({ ownerId: user.id });
  const artifact = (index: number) => {
    const id = index.toString(16).padStart(64, '0');
    return {
      assetId: asset.id,
      id,
      ownerId: user.id,
      kind: 'mask' as const,
      path: `/thumbs/${asset.id}_develop_artifact_${id}.png`,
      bytes: 100,
      width: 10,
      height: 10,
    };
  };
  // Exercise the quota race below the separate database admission cap. There are still 80 distinct
  // uploads in total, with 20 competing for four remaining slots and 16 exact business refusals.
  const remaining = 4;
  const existing = DEVELOP_ARTIFACT_PER_ASSET - remaining;
  for (let index = 0; index < existing; index++) {
    await expect(sut.addArtifact(artifact(index))).resolves.toBe(true);
  }
  const results = await Promise.allSettled(
    Array.from({ length: remaining + 16 }, (_, index) => sut.addArtifact(artifact(existing + index))),
  );
  expect(results.filter((result) => result.status === 'fulfilled')).toEqual(
    Array.from({ length: remaining }, () => ({ status: 'fulfilled', value: true })),
  );
  expect(refusals(results)).toHaveLength(16);
  expect(refusals(results).every(({ code }) => code === 'develop_artifact_limit')).toBe(true);
  await expect(stored(asset.id)).resolves.toBe(DEVELOP_ARTIFACT_PER_ASSET);
  // a refused upload is not charged
  await expect(usage(user.id)).resolves.toBe(DEVELOP_ARTIFACT_PER_ASSET * 100);
}, 30_000);

it('holds the owner’s quota when uploads for several photos arrive at once, and counts them for later uploads (FL-304)', async () => {
  const { ctx, sut } = setup();
  const { user } = await ctx.newUser({ quotaSizeInBytes: 5500 });
  const assets = await Promise.all(Array.from({ length: 12 }, () => ctx.newAsset({ ownerId: user.id })));
  const results = await Promise.allSettled(
    assets.map(({ asset }) =>
      sut.addArtifact({
        assetId: asset.id,
        id: sha('a'),
        ownerId: user.id,
        kind: 'fill',
        path: `/thumbs/${asset.id}_develop_artifact_${sha('a')}.png`,
        bytes: 1000,
        width: 10,
        height: 10,
      }),
    ),
  );
  expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(5);
  expect(refusals(results)).toHaveLength(7);
  expect(refusals(results).every(({ code }) => code === 'develop_artifact_quota')).toBe(true);
  await expect(usage(user.id)).resolves.toBe(5000);
  const kept = await Promise.all(assets.map(({ asset }) => stored(asset.id)));
  expect(kept.filter((count) => count === 1)).toHaveLength(5);

  // the usage a photo upload is checked against includes them, and a recount keeps them: one
  // stored before FL-304 was never charged, and is from the next recount on
  const users = new UserRepository(db);
  await expect(users.get(user.id, {})).resolves.toMatchObject({ quotaUsageInBytes: 5000, quotaSizeInBytes: 5500 });
  await ctx.newExif({ assetId: assets[0].asset.id, fileSizeInByte: 300 });
  await sql`UPDATE "user" SET "quotaUsageInBytes" = 0 WHERE id = ${user.id}::uuid`.execute(db);
  await expect(sut.syncUsage(user.id)).resolves.toBe(true);
  await expect(usage(user.id)).resolves.toBe(5300);

  // released artifacts leave the usage again
  const before = new Date(Date.now() + 60_000);
  await sut.releaseArtifacts(vi.fn().mockResolvedValue(void 0), { unreferencedBefore: before });
  await expect(usage(user.id)).resolves.toBe(300);
}, 30_000);

it('preserves shared Live Photo originals through Develop save, cancellation, selection and reset', async () => {
  const { ctx, sut: revisions } = setup();
  const mocks = getMocks();
  mocks.mediaOperation.listActiveEditsOfRevision.mockResolvedValue([]);
  const service = new AssetDevelopService(
    mocks.logger as never,
    ctx.get(AccessRepository),
    ctx.get(AssetRepository),
    mocks.assetJob as never,
    revisions,
    mocks.config as never,
    mocks.crypto as never,
    mocks.job as never,
    mocks.media as never,
    {} as PhotoToolsRepository,
    mocks.storage as never,
    mocks.systemMetadata as never,
    mocks.mediaOperation as never,
    mocks.machineLearning as never,
    mocks.event as never,
  );
  const { user } = await ctx.newUser();
  const { user: stranger } = await ctx.newUser();
  const auth = factory.auth({ user: { id: user.id } });
  const foreign = factory.auth({ user: { id: stranger.id } });
  const { asset: motion } = await ctx.newAsset({
    ownerId: user.id,
    type: AssetType.Video,
    visibility: AssetVisibility.Hidden,
    originalFileName: 'motion.MOV',
  });
  const stills = await Promise.all(
    ['original.HEIC', 'related.HEIC'].map((originalFileName) =>
      ctx.newAsset({ ownerId: user.id, originalFileName, livePhotoVideoId: motion.id }),
    ),
  );
  const ids = [motion.id, ...stills.map(({ asset }) => asset.id)];
  for (const id of ids) await ctx.newExif({ assetId: id, livePhotoCID: 'same-original-pair' });
  const originals = await db.selectFrom('asset').selectAll().where('id', 'in', ids).orderBy('id').execute();
  const identifiers = await db
    .selectFrom('asset_exif')
    .selectAll()
    .where('assetId', 'in', ids)
    .orderBy('assetId')
    .execute();
  const preserved = async () => {
    expect(await db.selectFrom('asset').selectAll().where('id', 'in', ids).orderBy('id').execute()).toEqual(originals);
    expect(
      await db.selectFrom('asset_exif').selectAll().where('assetId', 'in', ids).orderBy('assetId').execute(),
    ).toEqual(identifiers);
    expect(mocks.job.queue).not.toHaveBeenCalled();
    expect(mocks.storage.createFile).not.toHaveBeenCalled();
    expect(mocks.storage.overwriteFile).not.toHaveBeenCalled();
    expect(mocks.storage.createOrOverwriteFile).not.toHaveBeenCalled();
    expect(mocks.storage.unlink).not.toHaveBeenCalled();
  };
  const id = stills[0].asset.id;
  const recipe = defaultDevelopRecipe();
  const first = await service.save(auth, id, { recipe, render: false });
  await preserved();
  // Codec acceptance is separate: seed its published result to exercise the real selection transaction.
  await revisions.update(first.id, {
    status: AssetDevelopRevisionStatus.Rendered,
    masterPath: '/develop/edited-still.jpg',
    previewPath: '/develop/edited-preview.jpg',
  });
  expect((await service.revert(auth, id, { revisionId: first.id })).currentRevisionId).toBe(first.id);
  await preserved();
  const second = await service.save(auth, id, { recipe: { ...recipe, exposure: 1 }, render: false });
  await revisions.update(second.id, { status: AssetDevelopRevisionStatus.Queued });
  expect((await service.cancel(auth, id, second.id)).status).toBe(AssetDevelopRevisionStatus.Cancelled);
  expect((await service.get(auth, id)).currentRevisionId).toBe(first.id);
  await preserved();
  await expect(service.save(foreign, id, { recipe, render: false })).rejects.toThrow();
  await expect(service.revert(foreign, id, {})).rejects.toThrow();
  expect((await service.revert(auth, id, {})).currentRevisionId).toBeNull();
  expect((await service.get(auth, id)).revisions.map((value) => value.id)).toEqual([second.id, first.id]);
  expect((await service.revert(auth, id, { revisionId: first.id })).currentRevisionId).toBe(first.id);
  expect((await service.get(auth, stills[1].asset.id)).currentRevisionId).toBeNull();
  await expect(service.revert(auth, stills[1].asset.id, { revisionId: first.id })).rejects.toThrow();
  await preserved();
});

it('refuses a save whose expected current version is stale, deciding under the per-asset lock (FL-431)', async () => {
  const { ctx, sut } = setup();
  const { user } = await ctx.newUser();
  const { asset } = await ctx.newAsset({ ownerId: user.id });
  const save = (expectedCurrentRevisionId?: string | null) =>
    sut.create({
      assetId: asset.id,
      ownerId: user.id,
      recipe: defaultDevelopRecipe() as never,
      recipeVersion: 1,
      expectedCurrentRevisionId,
      label: null,
      status: AssetDevelopRevisionStatus.Saved,
    });
  const conflict = async (promise: Promise<unknown>) => {
    let error: unknown;
    try {
      await promise;
    } catch (error_) {
      error = error_;
    }
    expect(error).toBeInstanceOf(ConflictException);
    return (error as ConflictException).getResponse();
  };
  const count = async () =>
    Number(
      (
        await sql<{ count: string }>`
          SELECT count(*) AS count FROM public.asset_develop_revision WHERE "assetId" = ${asset.id}::uuid
        `.execute(db)
      ).rows[0].count,
    );

  // null: the original is current.
  const first = await save(null);
  await sut.setCurrent(asset.id, first.id);
  expect(await conflict(save(null))).toEqual({
    message: 'This photo has a newer current version than the one this edit started from',
    error: 'Conflict',
    statusCode: 409,
    code: 'develop_current_revision_changed',
    currentRevisionId: first.id,
  });
  const second = await save(first.id);
  expect(second.revision).toBe(2);
  expect(await save()).toMatchObject({ revision: 3 });
  expect(await count()).toBe(3);

  // Another device makes `second` current while holding the per-asset lock; the save waiting
  // on that lock must judge the committed state, not a value read before it waited.
  let release!: () => void;
  const held = new Promise<void>((resolve) => (release = resolve));
  let locked!: () => void;
  const isLocked = new Promise<void>((resolve) => (locked = resolve));
  const other = db.transaction().execute(async (trx) => {
    await sql`SELECT pg_advisory_xact_lock(hashtextextended(${`asset_develop_revision:${asset.id}`}, 0))`.execute(trx);
    locked();
    await held;
    await sql`UPDATE public.asset_develop_revision SET "isCurrent" = false WHERE "assetId" = ${asset.id}::uuid`.execute(
      trx,
    );
    await sql`UPDATE public.asset_develop_revision SET "isCurrent" = true WHERE id = ${second.id}::uuid`.execute(trx);
  });
  await isLocked;
  const stale = save(first.id);
  await new Promise((resolve) => setTimeout(resolve, 200));
  release();
  await other;
  expect(await conflict(stale)).toMatchObject({ currentRevisionId: second.id });
  expect(await count()).toBe(3);
});

describe('generative edit masks (FL-871)', () => {
  const mask = (assetId: string, ownerId: string, character: string) => ({
    assetId,
    id: sha(character),
    ownerId,
    kind: 'mask' as const,
    path: `/thumbs/${assetId}_develop_artifact_${sha(character)}.png`,
    bytes: 100,
    width: 10,
    height: 10,
  });
  const edit = (assetId: string, ownerId: string, revisionId: string, maskId: string) => ({
    assetId,
    ownerId,
    revisionId,
    mode: 'sky',
    prompt: '',
    params: { maskArtifactId: maskId },
    seed: 1,
    referenceAssetId: null,
  });
  const generativeVersion = (sut: AssetDevelopRepository, assetId: string, ownerId: string) =>
    sut.create({
      assetId,
      ownerId,
      recipe: defaultDevelopRecipe(),
      recipeVersion: 1,
      label: 'New sky',
      status: AssetDevelopRevisionStatus.Saved,
      kind: AssetDevelopRevisionKind.External,
    });

  it('keeps a mask while its edit can still be made again, and releases it with the version', async () => {
    const { ctx, sut } = setup();
    const { user } = await ctx.newUser();
    const { asset } = await ctx.newAsset({ ownerId: user.id });
    await sut.addArtifact(mask(asset.id, user.id, 'f'));
    const revision = await generativeVersion(sut, asset.id, user.id);
    await expect(sut.createGenerativeEdit(edit(asset.id, user.id, revision.id, sha('f')), [sha('f')])).resolves.toEqual(
      expect.objectContaining({ revisionId: revision.id, params: { maskArtifactId: sha('f') } }),
    );
    const queue = vi.fn().mockResolvedValue(undefined);
    const later = new Date(Date.now() + 60_000);

    await expect(sut.releaseArtifacts(queue, { unreferencedBefore: later })).resolves.toEqual([]);

    // Made, then cancelled: its master is cleared and a retry reads the mask again.
    await sut.update(revision.id, { masterPath: '/thumbs/generated.png' });
    await expect(sut.releaseArtifacts(queue, { unreferencedBefore: later })).resolves.toEqual([]);
    await sut.update(revision.id, { status: AssetDevelopRevisionStatus.Cancelled });
    await expect(sut.clearCancelledGenerativeMaster(revision.id, '/thumbs/generated.png')).resolves.toBe(true);
    await expect(sut.releaseArtifacts(queue, { unreferencedBefore: later })).resolves.toEqual([]);
    await expect(sut.getArtifacts(asset.id, [sha('f')])).resolves.toHaveLength(1);

    // Once the version is gone, nothing reads the mask any more.
    await sql`DELETE FROM public.asset_develop_revision WHERE id = ${revision.id}::uuid`.execute(db);
    await expect(sut.releaseArtifacts(queue, { unreferencedBefore: later })).resolves.toEqual([
      mask(asset.id, user.id, 'f').path,
    ]);
  });

  it('attaches a Frameleaf Cloud master only to a version that still waits for it (FL-906)', async () => {
    const { ctx, sut } = setup();
    const { user } = await ctx.newUser();
    const { asset } = await ctx.newAsset({ ownerId: user.id });
    const revision = await generativeVersion(sut, asset.id, user.id);
    const created = await sut.createGenerativeEdit(
      { ...edit(asset.id, user.id, revision.id, sha('a')), params: {}, destination: 'cloud' },
      [],
    );
    expect(created).toMatchObject({ destination: 'cloud', model: null });
    const master = {
      revisionId: revision.id,
      editId: created!.id,
      masterPath: '/thumbs/cloud.png',
      renditionChecksum: Buffer.alloc(32, 3),
      model: 'Qwen-Image-2.1',
    };

    await expect(sut.attachCloudGenerativeMaster(master)).resolves.toBe(true);
    await expect(sut.get(revision.id)).resolves.toMatchObject({
      status: AssetDevelopRevisionStatus.Queued,
      masterPath: '/thumbs/cloud.png',
      attempts: 0,
    });
    await expect(sut.getGenerativeEdit(created!.id)).resolves.toMatchObject({
      model: 'Qwen-Image-2.1',
      destination: 'cloud',
    });
    // a second delivery finds it taken
    await expect(sut.attachCloudGenerativeMaster(master)).resolves.toBe(false);
    // and it is no longer a version waiting for Frameleaf Cloud
    await expect(sut.settleCloudGenerative(revision.id, AssetDevelopRevisionStatus.Failed, 'x')).resolves.toBe(false);
  });

  it('fails a waiting version in one step, and never a cancelled or finished one (FL-1023)', async () => {
    const { ctx, sut } = setup();
    const { user } = await ctx.newUser();
    const { asset } = await ctx.newAsset({ ownerId: user.id });
    const version = async (status: AssetDevelopRevisionStatus, cancelRequested = false) => {
      const revision = await generativeVersion(sut, asset.id, user.id);
      await sut.update(revision.id, { status, cancelRequested });
      return revision.id;
    };
    const waiting = await version(AssetDevelopRevisionStatus.Queued);
    await expect(sut.failUnlessCancelled(waiting, 'refused')).resolves.toBe(true);
    await expect(sut.get(waiting)).resolves.toMatchObject({
      status: AssetDevelopRevisionStatus.Failed,
      error: 'refused',
    });

    const cancelled = await version(AssetDevelopRevisionStatus.Cancelled, true);
    await expect(sut.failUnlessCancelled(cancelled, 'refused')).resolves.toBe(false);
    await expect(sut.get(cancelled)).resolves.toMatchObject({ status: AssetDevelopRevisionStatus.Cancelled });

    const finished = await version(AssetDevelopRevisionStatus.Rendered);
    await expect(sut.failUnlessCancelled(finished, 'refused')).resolves.toBe(false);
    await expect(sut.get(finished)).resolves.toMatchObject({ status: AssetDevelopRevisionStatus.Rendered });
  });

  it('fails or cancels a Frameleaf Cloud version that got no master, and never one that did (FL-906)', async () => {
    const { ctx, sut } = setup();
    const { user } = await ctx.newUser();
    const { asset } = await ctx.newAsset({ ownerId: user.id });
    const failed = await generativeVersion(sut, asset.id, user.id);
    const cancelled = await generativeVersion(sut, asset.id, user.id);

    await expect(
      sut.settleCloudGenerative(
        failed.id,
        AssetDevelopRevisionStatus.Failed,
        'Frameleaf Cloud couldn’t make this edit',
      ),
    ).resolves.toBe(true);
    await expect(sut.get(failed.id)).resolves.toMatchObject({
      status: AssetDevelopRevisionStatus.Failed,
      error: 'Frameleaf Cloud couldn’t make this edit',
    });
    await expect(sut.settleCloudGenerative(cancelled.id, AssetDevelopRevisionStatus.Cancelled, null)).resolves.toBe(
      true,
    );
    await expect(sut.get(cancelled.id)).resolves.toMatchObject({
      status: AssetDevelopRevisionStatus.Cancelled,
      cancelRequested: true,
    });
    // a cancelled version takes no master afterwards
    await expect(
      sut.attachCloudGenerativeMaster({
        revisionId: cancelled.id,
        editId: '00000000-0000-4000-8000-000000000000',
        masterPath: '/thumbs/late.png',
        renditionChecksum: Buffer.alloc(32, 4),
        model: 'Qwen-Image-2.1',
      }),
    ).resolves.toBe(false);
  });

  it('discards a generative try with its edit, but never the working version or one still being made (FL-945)', async () => {
    const { ctx, sut } = setup();
    const { user } = await ctx.newUser();
    const { asset } = await ctx.newAsset({ ownerId: user.id });
    const tryVersion = await generativeVersion(sut, asset.id, user.id);
    await sut.createGenerativeEdit({ ...edit(asset.id, user.id, tryVersion.id, sha('b')), params: {} }, []);

    const queued: string[][] = [];
    const queue = (files: string[]) => {
      queued.push(files);
      return Promise.resolve();
    };
    // still being made
    await expect(sut.deleteGenerativeTry(asset.id, tryVersion.id, queue)).resolves.toBe('in-use');
    // a version to put back that is not rendered yet does not matter while another version is current: it is kept
    await expect(sut.setCurrent(asset.id, tryVersion.id, [randomUUID()])).resolves.toBe('kept');
    await expect(sut.setCurrent(asset.id, tryVersion.id, [])).resolves.toBe('kept');
    await sut.update(tryVersion.id, {
      status: AssetDevelopRevisionStatus.Rendered,
      masterPath: '/thumbs/try.png',
      previewPath: '/thumbs/try.jpg',
    });
    // the working version
    await sut.setCurrent(asset.id, tryVersion.id);
    await expect(sut.deleteGenerativeTry(asset.id, tryVersion.id, queue)).resolves.toBe('in-use');
    // put back only while a try is current: with the try current it is, with the original current nothing changes
    await expect(sut.setCurrent(asset.id, null, [tryVersion.id])).resolves.toBe(true);
    await expect(sut.setCurrent(asset.id, tryVersion.id, [tryVersion.id])).resolves.toBe('kept');
    // a version to put back that is gone does not matter while another version is current: it is kept
    await expect(sut.setCurrent(asset.id, randomUUID(), [tryVersion.id])).resolves.toBe('kept');
    await expect(sut.get(tryVersion.id)).resolves.toMatchObject({ isCurrent: false });

    // a failure to queue its files keeps the try for another attempt
    await expect(
      sut.deleteGenerativeTry(asset.id, tryVersion.id, () => Promise.reject(new Error('queue down'))),
    ).rejects.toThrow('queue down');
    await expect(sut.get(tryVersion.id)).resolves.toMatchObject({ id: tryVersion.id });

    await expect(sut.deleteGenerativeTry(asset.id, tryVersion.id, queue)).resolves.toEqual([
      '/thumbs/try.jpg',
      '/thumbs/try.png',
    ]);
    expect(queued).toEqual([['/thumbs/try.jpg', '/thumbs/try.png']]);
    await expect(sut.get(tryVersion.id)).resolves.toBeUndefined();
    await expect(sut.getGenerativeEditOfRevision(tryVersion.id)).resolves.toBeUndefined();
    // asked again once it is gone: missing, not in use
    await expect(sut.deleteGenerativeTry(asset.id, tryVersion.id, queue)).resolves.toBe('missing');
    // a removed version is never made current
    await expect(sut.setCurrent(asset.id, tryVersion.id)).resolves.toBe(false);
  });

  it('waits for a cleanup in progress and refuses an edit whose mask it released', async () => {
    const { ctx, sut } = setup();
    const { user } = await ctx.newUser();
    const { asset } = await ctx.newAsset({ ownerId: user.id });
    await sut.addArtifact(mask(asset.id, user.id, '9'));
    const revision = await generativeVersion(sut, asset.id, user.id);
    let finish!: () => void;
    const gate = new Promise<void>((resolve) => (finish = resolve));
    let locked!: () => void;
    const holding = new Promise<void>((resolve) => (locked = resolve));
    // A cleanup that has taken its lock and deleted the mask, but not committed yet.
    const cleanup = db.transaction().execute(async (tx) => {
      await sql`SELECT pg_advisory_xact_lock(hashtextextended('asset_generative_edit:masks', 0))`.execute(tx);
      await sql`DELETE FROM public.asset_develop_artifact WHERE id = ${sha('9')}`.execute(tx);
      locked();
      await gate;
    });
    await holding;
    let settled = false;
    const created = sut.createGenerativeEdit(edit(asset.id, user.id, revision.id, sha('9')), [sha('9')]).finally(() => {
      settled = true;
    });
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(settled).toBe(false);

    finish();
    await cleanup;

    await expect(created).resolves.toBeUndefined();
    await expect(sut.getGenerativeEditOfRevision(revision.id)).resolves.toBeUndefined();
  });
});
