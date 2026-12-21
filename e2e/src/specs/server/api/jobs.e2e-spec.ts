import { getQueue, JobName, LoginResponseDto, QueueCommand, QueueName, updateConfig } from '@frameleaf/sdk';
import { createHash, randomUUID } from 'node:crypto';
import { cpSync, rmSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { basename } from 'node:path';
import type { Client } from 'pg';
import { createUserDto } from 'src/fixtures.js';
import { app, asBearerAuth, testAssetDir, utils } from 'src/utils.js';
import request from 'supertest';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';

const MANAGED_QUEUES = [
  QueueName.MetadataExtraction,
  QueueName.ThumbnailGeneration,
  QueueName.FaceDetection,
  QueueName.SmartSearch,
  QueueName.DuplicateDetection,
] as const;

const sendQueueAction = (token: string, queue: QueueName, command: QueueCommand) =>
  utils.queueCommand(token, queue, { command, force: false });

const uploadDiskFile = async (token: string, filePath: string) =>
  utils.createAsset(token, { assetData: { bytes: await readFile(filePath), filename: basename(filePath) } });

describe('/jobs and /queues API', () => {
  let adminSession: LoginResponseDto;

  beforeAll(async () => {
    await utils.resetDatabase();
    adminSession = await utils.adminSetup({ onboarding: false });
  });

  describe('missing-work queue commands (PUT /jobs)', () => {
    afterEach(async () => {
      for (const queue of MANAGED_QUEUES) {
        await sendQueueAction(adminSession.accessToken, queue, QueueCommand.Resume);
      }

      const cfg = await utils.getSystemConfig(adminSession.accessToken);
      cfg.machineLearning.duplicateDetection.enabled = false;
      cfg.machineLearning.enabled = false;
      cfg.metadata.faces.import = false;
      cfg.machineLearning.clip.enabled = false;
      await updateConfig({ adminConfigDto: cfg }, { headers: asBearerAuth(adminSession.accessToken) });
    });

    it('queues metadata extraction for assets lacking EXIF data', async () => {
      const samplePath = `${testAssetDir}/formats/raw/Nikon/D700/philadelphia.nef`;
      await sendQueueAction(adminSession.accessToken, QueueName.MetadataExtraction, QueueCommand.Pause);

      const { id } = await uploadDiskFile(adminSession.accessToken, samplePath);
      const pausedState = await utils.waitForQueueIdle(adminSession.accessToken, 'metadataExtraction');
      expect(pausedState.isPaused).toBe(true);
      expect(pausedState.hasUnfinishedWork).toBe(true);
      expect(pausedState.statistics.paused).toBeGreaterThan(0);

      const before = await utils.getAssetInfo(adminSession.accessToken, id);
      expect(before.exifInfo).toBeDefined();
      expect(before.exifInfo?.make).toBeNull();

      await sendQueueAction(adminSession.accessToken, QueueName.MetadataExtraction, QueueCommand.Empty);
      await utils.waitForQueueFinish(adminSession.accessToken, 'metadataExtraction');

      await sendQueueAction(adminSession.accessToken, QueueName.MetadataExtraction, QueueCommand.Resume);
      await sendQueueAction(adminSession.accessToken, QueueName.MetadataExtraction, QueueCommand.Start);
      await utils.waitForQueueFinish(adminSession.accessToken, 'metadataExtraction');

      const after = await utils.getAssetInfo(adminSession.accessToken, id);
      expect(after.exifInfo).toBeDefined();
      expect(after.exifInfo?.make).toBe('NIKON CORPORATION');
    });

    it('skips metadata re-extraction for assets that already have EXIF data', async () => {
      const stagingPath = `${testAssetDir}/temp/metadata/asset.jpg`;
      cpSync(`${testAssetDir}/formats/raw/Nikon/D700/philadelphia.nef`, stagingPath);

      try {
        const { id } = await uploadDiskFile(adminSession.accessToken, stagingPath);
        await utils.waitForQueueFinish(adminSession.accessToken, 'metadataExtraction');

        const initial = await utils.getAssetInfo(adminSession.accessToken, id);
        expect(initial.exifInfo?.model).toBe('NIKON D700');

        cpSync(`${testAssetDir}/formats/raw/Nikon/D80/glarus.nef`, stagingPath);
        await sendQueueAction(adminSession.accessToken, QueueName.MetadataExtraction, QueueCommand.Start);
        await utils.waitForQueueFinish(adminSession.accessToken, 'metadataExtraction');

        const unchanged = await utils.getAssetInfo(adminSession.accessToken, id);
        expect(unchanged.exifInfo?.model).toBe('NIKON D700');
      } finally {
        rmSync(stagingPath);
      }
    });

    it('generates thumbnails for assets missing thumbhashes when triggered', async () => {
      const samplePath = `${testAssetDir}/albums/nature/tanners_ridge.jpg`;
      await sendQueueAction(adminSession.accessToken, QueueName.ThumbnailGeneration, QueueCommand.Pause);

      const { id } = await uploadDiskFile(adminSession.accessToken, samplePath);
      await utils.waitForQueueFinish(adminSession.accessToken, QueueName.MetadataExtraction);
      await utils.waitForQueueFinish(adminSession.accessToken, QueueName.StorageTemplateMigration);

      const pausedState = await utils.waitForQueueIdle(adminSession.accessToken, QueueName.ThumbnailGeneration);
      expect(pausedState.isPaused).toBe(true);
      expect(pausedState.hasUnfinishedWork).toBe(true);
      expect(pausedState.statistics.paused).toBeGreaterThan(0);

      const beforeThumb = await utils.getAssetInfo(adminSession.accessToken, id);
      expect(beforeThumb.thumbhash).toBeNull();

      await sendQueueAction(adminSession.accessToken, QueueName.ThumbnailGeneration, QueueCommand.Empty);
      await utils.waitForQueueFinish(adminSession.accessToken, QueueName.MetadataExtraction);
      await utils.waitForQueueFinish(adminSession.accessToken, QueueName.ThumbnailGeneration);

      await sendQueueAction(adminSession.accessToken, QueueName.ThumbnailGeneration, QueueCommand.Resume);
      await sendQueueAction(adminSession.accessToken, QueueName.ThumbnailGeneration, QueueCommand.Start);
      await utils.waitForQueueFinish(adminSession.accessToken, QueueName.MetadataExtraction);
      await utils.waitForQueueFinish(adminSession.accessToken, QueueName.ThumbnailGeneration);

      const afterThumb = await utils.getAssetInfo(adminSession.accessToken, id);
      expect(afterThumb.thumbhash).not.toBeNull();
    });

    it('preserves existing thumbnails when starting a missing-thumbnail pass', async () => {
      const stagingPath = `${testAssetDir}/temp/thumbs/asset1.jpg`;
      cpSync(`${testAssetDir}/albums/nature/tanners_ridge.jpg`, stagingPath);

      try {
        const { id } = await uploadDiskFile(adminSession.accessToken, stagingPath);
        await utils.waitForQueueFinish(adminSession.accessToken, QueueName.MetadataExtraction);
        await utils.waitForQueueFinish(adminSession.accessToken, QueueName.ThumbnailGeneration);

        const initial = await utils.getAssetInfo(adminSession.accessToken, id);
        cpSync(`${testAssetDir}/albums/nature/notocactus_minimus.jpg`, stagingPath);

        await sendQueueAction(adminSession.accessToken, QueueName.ThumbnailGeneration, QueueCommand.Resume);
        await sendQueueAction(adminSession.accessToken, QueueName.ThumbnailGeneration, QueueCommand.Start);
        await utils.waitForQueueFinish(adminSession.accessToken, QueueName.MetadataExtraction);
        await utils.waitForQueueFinish(adminSession.accessToken, QueueName.ThumbnailGeneration);

        const after = await utils.getAssetInfo(adminSession.accessToken, id);
        expect(after.thumbhash).toEqual(initial.thumbhash);
      } finally {
        rmSync(stagingPath);
      }
    });
  });

  describe('retrying failed queue jobs (POST /queues/:name/jobs/retry-failed, FL-71)', () => {
    const fixtureIds = {
      asset: randomUUID(),
      job: randomUUID(),
      run: randomUUID(),
      worker: randomUUID(),
    };
    const failureMessage = 'Seeded terminal failure for the queue API contract';

    let failedCount = 0;
    let pgClient: Client | undefined;
    let initPromise: Promise<void> | undefined;
    let fixtureCommitted = false;
    let commitAttempted = false;
    let priorPausedFlag = false;

    beforeAll(() => {
      initPromise = (async () => {
        const abortCtrl = new AbortController();
        const deadline = setTimeout(() => abortCtrl.abort(new Error('Terminal job fixture setup timed out')), 10_000);
        const sdkOpts = { headers: asBearerAuth(adminSession.accessToken), signal: abortCtrl.signal };
        let inTx = false;

        try {
          pgClient = await utils.connectDatabase();
          abortCtrl.signal.throwIfAborted();
          await pgClient.query("SET statement_timeout = '1s'; SET lock_timeout = '1s'");

          const baseline = await getQueue({ name: QueueName.ThumbnailGeneration }, sdkOpts);
          expect(baseline.hasUnfinishedWork).toBe(false);
          expect(baseline.statistics.failed).toBe(0);

          await pgClient.query('BEGIN');
          inTx = true;
          await pgClient.query("SET LOCAL statement_timeout = '1s'; SET LOCAL lock_timeout = '1s'");

          const { rows: lockRows } = await pgClient.query(
            'SELECT paused FROM job_queue WHERE name = $1 FOR NO KEY UPDATE',
            [QueueName.ThumbnailGeneration],
          );
          priorPausedFlag = lockRows[0].paused;
          await pgClient.query('UPDATE job_queue SET paused = true WHERE name = $1', [QueueName.ThumbnailGeneration]);
          abortCtrl.signal.throwIfAborted();

          // Insert synthetic failed job rows while queue remains paused so workers never dispatch the synthetic path.
          commitAttempted = true;
          const { rows: seededRows } = await pgClient.query(
            `
            WITH seed_asset AS (
              INSERT INTO asset (id, "ownerId", type, "originalPath", "originalFileName", checksum,
                "checksumAlgorithm", "fileCreatedAt", "fileModifiedAt", "localDateTime")
              VALUES ($1::uuid, $7::uuid, 'IMAGE', '/test-assets/seeded-job/' || $1::text || '.png',
                'seeded-terminal-job.png', $10::bytea, 'sha256', now(), now(), now()) RETURNING id
            ), seed_worker AS (
              INSERT INTO job_worker (id, "startedAt", "heartbeatAt", state)
              VALUES ($4::uuid, now() - interval '35 seconds', now() - interval '1 second', 'lost') RETURNING id
            ), seed_run AS (
              INSERT INTO job_run (id, kind, selection, "enumerationDone", "createdAt", "finishedAt")
              VALUES ($3::uuid, 'e2e-terminal-failed-api', jsonb_build_object('fixture', 'terminal-failed-api'),
                true, now() - interval '35 seconds', now() - interval '1 second') RETURNING id
            ), seed_job AS (
              INSERT INTO job (id, queue, name, data, state, "safeToRetry", sensitive, "deadlineMs", attempt,
                "retryBaseAttempt", "runId", "itemKey", "rootItemKey", "workerId", "availableAt", "createdAt",
                "startedAt", "finishedAt", "progressAt", error)
              SELECT $2::uuid, $8::text, $9::text, jsonb_build_object('id', a.id::text), 'failed', true, false,
                600000, 2, 0, r.id, a.id::text, a.id::text, w.id, now() + interval '29 seconds',
                now() - interval '35 seconds', now() - interval '2 seconds', now() - interval '1 second',
                now() - interval '2 seconds', $11::text
              FROM seed_run r CROSS JOIN seed_asset a CROSS JOIN seed_worker w RETURNING id
            ), seed_attempts AS (
              INSERT INTO job_attempt ("jobId", attempt, token, "workerId", "startedAt", "finishedAt", outcome, error)
              SELECT j.id, v.attempt, v.token, $4::uuid, now() - v.started, now() - v.finished, v.outcome, $11::text
              FROM seed_job j CROSS JOIN (VALUES
                (1, $5::uuid, interval '34 seconds', interval '33 seconds', 'pending'),
                (2, $6::uuid, interval '2 seconds', interval '1 second', 'failed')) v(attempt, token, started, finished, outcome)
              RETURNING "jobId"
            ) SELECT id, (SELECT count(*)::integer FROM seed_attempts) attempts FROM seed_job`,
            [
              fixtureIds.asset,
              fixtureIds.job,
              fixtureIds.run,
              fixtureIds.worker,
              randomUUID(),
              randomUUID(),
              adminSession.userId,
              QueueName.ThumbnailGeneration,
              JobName.AssetGenerateThumbnails,
              createHash('sha256').update(`seeded-terminal-api:${fixtureIds.asset}`).digest(),
              failureMessage,
            ],
          );
          expect(seededRows[0]).toEqual({ id: fixtureIds.job, attempts: 2 });
          abortCtrl.signal.throwIfAborted();

          await pgClient.query('COMMIT');
          inTx = false;
          fixtureCommitted = true;

          const afterSeed = await getQueue({ name: QueueName.ThumbnailGeneration }, sdkOpts);
          expect(afterSeed.isPaused).toBe(true);
          expect(afterSeed.hasUnfinishedWork).toBe(false);
          expect(afterSeed.statistics.failed).toBe(1);
          failedCount = afterSeed.statistics.failed;
        } catch (error) {
          if (inTx && pgClient) {
            try {
              await pgClient.query('ROLLBACK');
            } catch (error_) {
              throw new AggregateError([error, error_], 'Terminal fixture setup and rollback failed', {
                cause: error_,
              });
            }
          }
          throw error;
        } finally {
          clearTimeout(deadline);
          abortCtrl.abort(new Error('Terminal fixture setup settled'));
        }
      })();
      return initPromise;
    });

    afterAll(async () => {
      try {
        await initPromise;
      } catch {
        // Setup failure is reported by beforeAll; await settlement before using the same connection.
      }
      if (!pgClient) {
        return;
      }

      let teardownErr: unknown;
      let teardownFailed = false;
      try {
        if (commitAttempted && !fixtureCommitted) {
          const { rows } = await pgClient.query('SELECT EXISTS (SELECT 1 FROM job WHERE id = $1) present', [
            fixtureIds.job,
          ]);
          fixtureCommitted = rows[0].present;
        }

        if (fixtureCommitted) {
          await pgClient.query('BEGIN');
          try {
            await pgClient.query("SET LOCAL statement_timeout = '1s'; SET LOCAL lock_timeout = '1s'");
            const { rows: lockRows } = await pgClient.query(
              'SELECT paused FROM job_queue WHERE name = $1 FOR NO KEY UPDATE',
              [QueueName.ThumbnailGeneration],
            );
            expect(lockRows[0].paused).toBe(true);

            const deleted = await pgClient.query(
              `DELETE FROM job WHERE id = $1 AND "workerId" = $2 AND attempt = 2
               AND token IS NULL AND state IN ('failed', 'pending') RETURNING id`,
              [fixtureIds.job, fixtureIds.worker],
            );
            expect(deleted.rows).toEqual([{ id: fixtureIds.job }]);
            await pgClient.query('DELETE FROM job_run WHERE id = $1', [fixtureIds.run]);
            await pgClient.query('DELETE FROM job_worker WHERE id = $1', [fixtureIds.worker]);
            await pgClient.query('DELETE FROM asset WHERE id = $1 AND "ownerId" = $2', [
              fixtureIds.asset,
              adminSession.userId,
            ]);
            await pgClient.query('UPDATE job_queue SET paused = $2 WHERE name = $1', [
              QueueName.ThumbnailGeneration,
              priorPausedFlag,
            ]);
            await pgClient.query('COMMIT');
          } catch (error) {
            try {
              await pgClient.query('ROLLBACK');
            } catch (error_) {
              throw new AggregateError([error, error_], 'Terminal fixture cleanup and rollback failed', {
                cause: error_,
              });
            }
            throw error;
          }
        }
      } catch (error) {
        teardownErr = error;
        teardownFailed = true;
      }

      try {
        await utils.disconnectDatabase(pgClient);
      } catch (error) {
        if (teardownFailed) {
          throw new AggregateError([teardownErr, error], 'Terminal fixture cleanup and connection close failed', {
            cause: error,
          });
        }
        throw error;
      }
      if (teardownFailed) {
        throw teardownErr;
      }
    });

    it('lists the failed job with owner account metadata and server worker descriptor', async () => {
      expect(failedCount).toBe(1);
      const res = await request(app)
        .get(`/queues/${QueueName.ThumbnailGeneration}/jobs`)
        .query({ status: ['failed'] })
        .set('Authorization', `Bearer ${adminSession.accessToken}`);

      expect(res.status).toBe(200);
      expect(res.body).toHaveLength(failedCount);
      const entry = res.body.find((item: { id: string }) => item.id === fixtureIds.job);
      expect(entry).toBeDefined();
      expect(entry.data.id).toBe(fixtureIds.asset);
      expect(entry.attemptsMade).toBe(2);
      expect(entry.failedReason).toBe(failureMessage);
      expect(entry.account).toEqual({ id: adminSession.userId, name: expect.any(String) });
      expect(entry.worker).toEqual({ kind: 'server', name: null });
    });

    it('forbids non-admin accounts from retrying failed jobs', async () => {
      const member = await utils.userSetup(adminSession.accessToken, createUserDto.user1);
      const res = await request(app)
        .post(`/queues/${QueueName.ThumbnailGeneration}/jobs/retry-failed`)
        .set('Authorization', `Bearer ${member.accessToken}`);
      expect(res.status).toBe(403);
    });

    it('requeues failed jobs, reports requeued count, and updates job attempt state', async ({ signal }) => {
      expect(failedCount).toBe(1);
      const res = await request(app)
        .post(`/queues/${QueueName.ThumbnailGeneration}/jobs/retry-failed`)
        .set('Authorization', `Bearer ${adminSession.accessToken}`);

      expect(res.status).toBe(200);
      expect(res.body).toEqual({ count: failedCount });

      const queueState = await getQueue(
        { name: QueueName.ThumbnailGeneration },
        { headers: asBearerAuth(adminSession.accessToken), signal },
      );
      expect(queueState.isPaused).toBe(true);
      expect(queueState.hasUnfinishedWork).toBe(true);
      expect(queueState.statistics).toMatchObject({ failed: 0, paused: 1, active: 0 });

      const { rows: jobRows } = await pgClient!.query(
        `SELECT j.state, j.attempt, j."retryBaseAttempt", j.token, r."finishedAt" AS "runFinishedAt"
         FROM job j JOIN job_run r ON r.id = j."runId" WHERE j.id = $1`,
        [fixtureIds.job],
      );
      expect(jobRows[0]).toEqual({
        state: 'pending',
        attempt: 2,
        retryBaseAttempt: 2,
        token: null,
        runFinishedAt: null,
      });

      const { rows: attemptRows } = await pgClient!.query(
        'SELECT attempt, outcome FROM job_attempt WHERE "jobId" = $1 ORDER BY attempt',
        [fixtureIds.job],
      );
      expect(attemptRows).toEqual([
        { attempt: 1, outcome: 'pending' },
        { attempt: 2, outcome: 'failed' },
      ]);
    });
  });
});
