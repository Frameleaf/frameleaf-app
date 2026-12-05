import { Kysely, sql } from 'kysely';
import { AssetDevelopRevisionKind, AssetDevelopRevisionStatus } from 'src/dtos/asset-develop.dto.js';
import { AccessRepository } from 'src/repositories/access.repository.js';
import { AssetDevelopRepository } from 'src/repositories/asset-develop.repository.js';
import { AssetJobRepository } from 'src/repositories/asset-job.repository.js';
import { AssetRepository } from 'src/repositories/asset.repository.js';
import { ConfigRepository } from 'src/repositories/config.repository.js';
import { CryptoRepository } from 'src/repositories/crypto.repository.js';
import { LoggingRepository } from 'src/repositories/logging.repository.js';
import { MediaOperationRepository } from 'src/repositories/media-operation.repository.js';
import { MediaRepository } from 'src/repositories/media.repository.js';
import { PhotoToolsRepository } from 'src/repositories/photo-tools.repository.js';
import { StorageRepository } from 'src/repositories/storage.repository.js';
import { SystemMetadataRepository } from 'src/repositories/system-metadata.repository.js';
import { DB } from 'src/schema/index.js';
import { AssetDevelopService } from 'src/services/asset-develop.service.js';
import { BaseService } from 'src/services/base.service.js';
import { defaultDevelopRecipe } from 'src/utils/develop-recipe.js';
import { newMediumService } from 'test/medium.factory.js';
import { getKyselyDB } from 'test/utils.js';

/** FL-1903: unsaved Generate tries the browser could not clean up are removed by the server, baseline first. */
let db: Kysely<DB>;
beforeAll(async () => {
  db = await getKyselyDB();
});
afterAll(async () => {
  await db?.destroy();
});

const logger = () =>
  ({
    setContext: () => {},
    log: () => {},
    warn: () => {},
    error: () => {},
    debug: () => {},
    verbose: () => {},
  }) as never;

const setup = () => {
  const { ctx } = newMediumService(BaseService, { database: db, real: [], mock: [LoggingRepository] });
  const revisions = new AssetDevelopRepository(db);
  const jobs = {
    queue: vi.fn().mockResolvedValue(undefined),
    queueAll: vi.fn().mockResolvedValue(undefined),
    collectFollowups: vi.fn((action: () => Promise<void>) => action()),
  };
  const events = { emit: vi.fn().mockResolvedValue(undefined) };
  const sut = new AssetDevelopService(
    logger(),
    new AccessRepository(db),
    new AssetRepository(db),
    new AssetJobRepository(db),
    revisions,
    new ConfigRepository(),
    new CryptoRepository(),
    jobs as never,
    new MediaRepository(logger()),
    new PhotoToolsRepository(db),
    new StorageRepository(logger()),
    new SystemMetadataRepository(db),
    new MediaOperationRepository(db),
    {} as never,
    events as never,
  );

  const version = (assetId: string, ownerId: string, status: AssetDevelopRevisionStatus) =>
    revisions.create({
      assetId,
      ownerId,
      recipe: defaultDevelopRecipe(),
      recipeVersion: 1,
      label: 'Version',
      status,
      kind: AssetDevelopRevisionKind.External,
    });
  /** A try asked for: its version and its edit, as the create endpoint (here or on Frameleaf Cloud) records them. */
  const ask = async (
    assetId: string,
    ownerId: string,
    status = AssetDevelopRevisionStatus.Queued,
    destination?: string,
  ) => {
    const revision = await version(assetId, ownerId, status);
    const edit = await revisions.createGenerativeEdit(
      {
        assetId,
        ownerId,
        revisionId: revision.id,
        mode: 'instruct',
        prompt: 'warmer',
        params: {},
        seed: 1,
        referenceAssetId: null,
        destination,
      },
      [],
    );
    return { revision, edit: edit! };
  };
  /** The render finished: the try has its files and, as every render does, becomes the working version. */
  const render = async (assetId: string, revisionId: string) => {
    await revisions.update(revisionId, {
      status: AssetDevelopRevisionStatus.Rendered,
      masterPath: `/thumbs/${revisionId}.png`,
      previewPath: `/thumbs/${revisionId}.jpg`,
    });
    await revisions.setCurrent(assetId, revisionId);
  };
  // asset_develop_revision is read with raw SQL: it is not in the typed DB interface
  const current = async (assetId: string) =>
    (
      await sql<{ id: string }>`
        SELECT id FROM asset_develop_revision WHERE "assetId" = ${assetId}::uuid AND "isCurrent"
      `.execute(db)
    ).rows[0]?.id ?? null;
  /** A day and an hour pass for this photo's tries only, so tries other specs are making stay fresh. */
  const age = (assetId: string) =>
    sql`UPDATE asset_generative_edit SET "unsavedAt" = now() - interval '25 hours'
      WHERE "assetId" = ${assetId}::uuid AND "unsavedAt" IS NOT NULL`.execute(db);

  return { ctx, sut, revisions, version, ask, render, current, age, events };
};

describe('unsaved generative tries (FL-1903)', () => {
  it('after a tab closed mid-run: puts the version before back and removes each try, the running one once it ends', async () => {
    const { ctx, sut, revisions, version, ask, render, current, age, events } = setup();
    const { user } = await ctx.newUser();
    const { asset } = await ctx.newAsset({ ownerId: user.id });
    const before = await version(asset.id, user.id, AssetDevelopRevisionStatus.Rendered);
    await revisions.setCurrent(asset.id, before.id, undefined, true);

    const one = await ask(asset.id, user.id);
    expect(one.edit).toMatchObject({ baselineRevisionId: before.id });
    expect(one.edit.unsavedAt).not.toBeNull();
    await render(asset.id, one.revision.id);
    // a later try of the same session remembers the version from before the first one, not the try now current
    const two = await ask(asset.id, user.id);
    expect(two.edit).toMatchObject({ baselineRevisionId: before.id });
    await revisions.update(two.revision.id, { status: AssetDevelopRevisionStatus.Rendering });
    // the tab closes here: nobody puts anything back

    // within the grace period nothing is touched: the person may still be trying
    await sut.removeAbandonedGenerativeTries();
    await expect(current(asset.id)).resolves.toBe(one.revision.id);

    // past it: the baseline goes back first, the finished try goes, the one still being made waits
    await age(asset.id);
    await sut.removeAbandonedGenerativeTries();
    await expect(current(asset.id)).resolves.toBe(before.id);
    await expect(revisions.get(one.revision.id)).resolves.toBeUndefined();
    await expect(revisions.get(two.revision.id)).resolves.toMatchObject({ id: two.revision.id });
    expect(events.emit).toHaveBeenCalledWith('AssetDevelopCurrentChanged', { assetId: asset.id });

    // it ends and, as renders do, becomes the working version; the next pass puts the baseline back again
    await render(asset.id, two.revision.id);
    await age(asset.id);
    await sut.removeAbandonedGenerativeTries();
    await expect(current(asset.id)).resolves.toBe(before.id);
    await expect(revisions.get(two.revision.id)).resolves.toBeUndefined();
    await expect(revisions.getGenerativeEditOfRevision(two.revision.id)).resolves.toBeUndefined();
    await expect(revisions.get(before.id)).resolves.toMatchObject({ isCurrent: true });
  });

  it('after a lost create response: the try the browser never heard of is removed and the original put back', async () => {
    const { ctx, sut, ask, render, current, age } = setup();
    const { user } = await ctx.newUser();
    const { asset } = await ctx.newAsset({ ownerId: user.id });
    // the server queued the render, but its answer never reached the browser
    const lost = await ask(asset.id, user.id);
    expect(lost.edit.baselineRevisionId).toBeNull();
    await render(asset.id, lost.revision.id);

    await age(asset.id);
    await sut.removeAbandonedGenerativeTries();
    await expect(current(asset.id)).resolves.toBeNull();
  });

  it('keeps a saved try, and a version made current elsewhere stays while the unsaved tries go', async () => {
    const { ctx, sut, revisions, version, ask, render, current, age } = setup();
    const { user } = await ctx.newUser();
    const { asset } = await ctx.newAsset({ ownerId: user.id });
    const saved = await ask(asset.id, user.id);
    await render(asset.id, saved.revision.id);
    // Save: the try is made the working version outright
    await expect(revisions.setCurrent(asset.id, saved.revision.id, undefined, true)).resolves.toBe(true);
    await expect(revisions.getGenerativeEdit(saved.edit.id)).resolves.toMatchObject({ unsavedAt: null });

    // a later session starts from the saved try
    const left = await ask(asset.id, user.id);
    expect(left.edit.baselineRevisionId).toBe(saved.revision.id);
    await render(asset.id, left.revision.id);
    // another version is made current elsewhere meanwhile
    const elsewhere = await version(asset.id, user.id, AssetDevelopRevisionStatus.Rendered);
    await revisions.setCurrent(asset.id, elsewhere.id);

    await age(asset.id);
    await sut.removeAbandonedGenerativeTries();
    await expect(current(asset.id)).resolves.toBe(elsewhere.id);
    await expect(revisions.get(saved.revision.id)).resolves.toMatchObject({ id: saved.revision.id });
    await expect(revisions.get(left.revision.id)).resolves.toBeUndefined();
  });

  it('puts the original back when the version before was removed meanwhile', async () => {
    const { ctx, sut, revisions, version, ask, render, current, age } = setup();
    const { user } = await ctx.newUser();
    const { asset } = await ctx.newAsset({ ownerId: user.id });
    const before = await version(asset.id, user.id, AssetDevelopRevisionStatus.Rendered);
    await revisions.setCurrent(asset.id, before.id);
    const one = await ask(asset.id, user.id);
    await render(asset.id, one.revision.id);
    await sql`DELETE FROM asset_develop_revision WHERE id = ${before.id}::uuid`.execute(db);

    await age(asset.id);
    await sut.removeAbandonedGenerativeTries();
    await expect(current(asset.id)).resolves.toBeNull();
  });

  it("puts back the current try's baseline, not an older session's", async () => {
    const { ctx, sut, revisions, version, ask, render, current, age } = setup();
    const { user } = await ctx.newUser();
    const { asset } = await ctx.newAsset({ ownerId: user.id });
    const x = await version(asset.id, user.id, AssetDevelopRevisionStatus.Rendered);
    await revisions.setCurrent(asset.id, x.id);
    // A, left unsaved from an earlier session whose B was saved
    const a = await ask(asset.id, user.id);
    await render(asset.id, a.revision.id);
    const b = await ask(asset.id, user.id);
    await render(asset.id, b.revision.id);
    await revisions.setCurrent(asset.id, b.revision.id, undefined, true);
    // C, started from the saved B and left current
    const c = await ask(asset.id, user.id);
    expect(c.edit.baselineRevisionId).toBe(b.revision.id);
    await render(asset.id, c.revision.id);

    await age(asset.id);
    await sut.removeAbandonedGenerativeTries();
    await expect(current(asset.id)).resolves.toBe(b.revision.id);
    await expect(revisions.get(a.revision.id)).resolves.toBeUndefined();
    await expect(revisions.get(c.revision.id)).resolves.toBeUndefined();
  });

  it('never removes a try saved after the photo was picked for cleanup', async () => {
    const { ctx, revisions, ask, render, current, age } = setup();
    const { user } = await ctx.newUser();
    const { asset } = await ctx.newAsset({ ownerId: user.id });
    const one = await ask(asset.id, user.id);
    await render(asset.id, one.revision.id);
    await age(asset.id);
    const before = new Date(Date.now() - 24 * 60 * 60 * 1000);
    await expect(revisions.getAbandonedGenerativeAssets(before, 1000)).resolves.toContain(asset.id);
    // Save lands between the listing and the photo's turn
    await revisions.setCurrent(asset.id, one.revision.id, undefined, true);

    const queue = vi.fn().mockResolvedValue(undefined);
    await expect(revisions.removeAbandonedGenerativeTries(asset.id, before, queue)).resolves.toEqual({
      changed: false,
      removed: 0,
    });
    await expect(current(asset.id)).resolves.toBe(one.revision.id);
    expect(queue).not.toHaveBeenCalled();
  });

  it('removes a try made here that was never queued, and leaves a Frameleaf Cloud try still waiting for its result', async () => {
    const { ctx, sut, revisions, ask, age } = setup();
    const { user } = await ctx.newUser();
    const { asset } = await ctx.newAsset({ ownerId: user.id });
    // queueing its render and removing it both failed while the database was away: it waits saved, unqueued
    const stranded = await ask(asset.id, user.id, AssetDevelopRevisionStatus.Saved);
    // confirmed on Frameleaf Cloud: saved until Cloud's result arrives
    const cloud = await ask(asset.id, user.id, AssetDevelopRevisionStatus.Saved, 'cloud');

    await age(asset.id);
    await sut.removeAbandonedGenerativeTries();
    await expect(revisions.get(stranded.revision.id)).resolves.toBeUndefined();
    await expect(revisions.getGenerativeEditOfRevision(stranded.revision.id)).resolves.toBeUndefined();
    await expect(revisions.get(cloud.revision.id)).resolves.toMatchObject({ id: cloud.revision.id });
  });
});
