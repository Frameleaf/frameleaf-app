import { Kysely, sql } from 'kysely';
import { randomUUID } from 'node:crypto';
import { EYE_SCORE_VERSION } from 'src/constants.js';
import { JobName, QueueName } from 'src/enum.js';
import { AssetJobRepository } from 'src/repositories/asset-job.repository.js';
import { LoggingRepository } from 'src/repositories/logging.repository.js';
import { PartnerOriginRepository } from 'src/repositories/partner-origin.repository.js';
import { DB } from 'src/schema/index.js';
import { BaseService } from 'src/services/base.service.js';
import { newMediumService } from 'test/medium.factory.js';
import { getKyselyDB } from 'test/utils.js';

let database: Kysely<DB>;
beforeAll(async () => {
  database = await getKyselyDB();
});

const vector = `[${Array.from({ length: 768 }, (_, index) => (index === 0 ? 1 : 0)).join(',')}]`;

describe('visual search for partner copies', () => {
  it('queues a copy only once its source has been read', async () => {
    const { ctx } = newMediumService(BaseService, { database, real: [], mock: [LoggingRepository] });
    const jobs = ctx.get(AssetJobRepository);
    const { user: sharer } = await ctx.newUser();
    const { user: partner } = await ctx.newUser();
    const { asset: source } = await ctx.newAsset({ ownerId: sharer.id });
    const { asset: copy } = await ctx.newAsset({ ownerId: partner.id });
    for (const { id } of [source, copy]) {
      await ctx.newJobStatus({ assetId: id });
      await ctx.newAssetFile({ assetId: id, type: 'preview' as never, path: `/thumbs/${id}_preview.jpeg` });
    }
    await ctx.get(PartnerOriginRepository).createAssetOrigin({
      id: copy.id,
      sourceId: source.id,
      ownerId: partner.id,
      rootOwnerId: sharer.id,
      partnerSharedById: sharer.id,
    });
    const queued = async () =>
      (await jobs.selectionForEncodeClip(false).execute())
        .map(({ id }) => id)
        .filter((id) => id === source.id || id === copy.id);

    // the copy's job would only be skipped: it takes the source's result, and the source has none yet
    await expect(queued()).resolves.toEqual([source.id]);

    await database.insertInto('smart_search').values({ assetId: source.id, embedding: vector }).execute();
    await expect(queued()).resolves.toEqual([copy.id]);

    // a copy whose source is gone reads its own picture
    await database.deleteFrom('smart_search').where('assetId', '=', source.id).execute();
    await database.updateTable('asset').set({ deletedAt: new Date() }).where('id', '=', source.id).execute();
    await expect(queued()).resolves.toEqual([copy.id]);
  });
});

describe('face detection and eye-score selections', () => {
  it('keeps following partner copies out of face detection while their source has not been detected or on a forced rerun', async () => {
    const { ctx } = newMediumService(BaseService, { database, real: [], mock: [LoggingRepository] });
    const jobs = ctx.get(AssetJobRepository);
    const { user: sharer } = await ctx.newUser();
    const { user: partner } = await ctx.newUser();
    const { asset: source } = await ctx.newAsset({ ownerId: sharer.id });
    const { asset: copy } = await ctx.newAsset({ ownerId: partner.id });
    for (const { id } of [source, copy]) {
      await ctx.newJobStatus({ assetId: id, facesRecognizedAt: null });
      await ctx.newAssetFile({
        assetId: id,
        type: 'preview' as never,
        path: `/thumbs/${id}_preview.jpeg`,
        isEdited: false,
      });
    }
    await ctx.get(PartnerOriginRepository).createAssetOrigin({
      id: copy.id,
      sourceId: source.id,
      ownerId: partner.id,
      rootOwnerId: sharer.id,
      partnerSharedById: sharer.id,
    });
    const pick = async (force: boolean) =>
      (await jobs.selectionForDetectFacesJob(force).execute())
        .map(({ id }) => id)
        .filter((id) => id === source.id || id === copy.id);

    // Missing: copy waits until source finishes; Force: source propagates to copy so only source is queued
    await expect(pick(false)).resolves.toEqual([source.id]);
    await expect(pick(true)).resolves.toEqual([source.id]);

    // Once source is detected, Missing catches up a copy that was not stamped yet; Force still queues only source
    await database
      .updateTable('asset_job_status')
      .set({ facesRecognizedAt: new Date() })
      .where('assetId', '=', source.id)
      .execute();
    await expect(pick(false)).resolves.toEqual([copy.id]);
    await expect(pick(true)).resolves.toEqual([source.id]);

    // Once the source is deleted, the copy detects its own faces under both modes
    await database
      .updateTable('asset_job_status')
      .set({ facesRecognizedAt: null })
      .where('assetId', '=', source.id)
      .execute();
    await database.updateTable('asset').set({ deletedAt: new Date() }).where('id', '=', source.id).execute();
    await expect(pick(false)).resolves.toEqual([copy.id]);
    await expect(pick(true)).resolves.toEqual([copy.id]);
  });

  it('requires an unedited preview for face detection and eye scores, and skips live FaceEyeScore jobs', async () => {
    const { ctx } = newMediumService(BaseService, { database, real: [], mock: [LoggingRepository] });
    const jobs = ctx.get(AssetJobRepository);
    const { user } = await ctx.newUser();
    const { asset: editedOnly } = await ctx.newAsset({ ownerId: user.id });
    const { asset: unedited } = await ctx.newAsset({ ownerId: user.id });
    for (const { id } of [editedOnly, unedited]) {
      await ctx.newJobStatus({ assetId: id, facesRecognizedAt: null });
      await ctx.newAssetFace({ assetId: id });
    }
    await ctx.newAssetFile({
      assetId: editedOnly.id,
      type: 'preview' as never,
      path: `/thumbs/${editedOnly.id}_edited.jpeg`,
      isEdited: true,
    });
    await ctx.newAssetFile({
      assetId: unedited.id,
      type: 'preview' as never,
      path: `/thumbs/${unedited.id}_preview.jpeg`,
      isEdited: false,
    });

    const ids = new Set([editedOnly.id, unedited.id]);
    const detectIds = (await jobs.selectionForDetectFacesJob(false).execute())
      .map(({ id }) => id)
      .filter((id) => ids.has(id));
    expect(detectIds).toEqual([unedited.id]);

    const eyeScoreIds = async () =>
      (await jobs.selectionForFaceEyeScores({ force: false, inShoot: false, version: EYE_SCORE_VERSION }).execute())
        .map(({ id }) => id)
        .filter((id) => ids.has(id));
    await expect(eyeScoreIds()).resolves.toEqual([unedited.id]);

    // Once a live FaceEyeScore job exists for the asset, FaceEyeScoreQueueAll does not re-select it
    await sql`insert into job_queue(name) values (${QueueName.FaceDetection}) on conflict do nothing`.execute(database);
    await sql`insert into job(id, queue, name, data, state, "safeToRetry", "deadlineMs")
      values (${randomUUID()}::uuid, ${QueueName.FaceDetection}, ${JobName.FaceEyeScore},
        ${JSON.stringify({ id: unedited.id })}::text::jsonb, 'pending', true, 600000)`.execute(database);
    await expect(eyeScoreIds()).resolves.toEqual([]);
  });
});
