import { Permission } from '@frameleaf/sdk';
import { randomUUID } from 'node:crypto';
import { stat } from 'node:fs/promises';
import { app, immichCli, utils } from 'src/utils.js';
import { beforeEach, describe, expect, it } from 'vitest';

const AUTH_FILE_PATH = '/tmp/immich/auth.yml';

describe('CLI login', () => {
  beforeEach(async () => {
    await utils.resetDatabase();
  });

  it.each([
    { label: 'url', args: ['login'], expectedError: "error: missing required argument 'url'" },
    { label: 'key', args: ['login', app], expectedError: "error: missing required argument 'key'" },
  ])('fails when required argument $label is missing', async ({ args, expectedError }) => {
    const result = await immichCli(args);
    expect(result.stderr).toBe(expectedError);
    expect(result.exitCode).toBe(1);
  });

  it('rejects an invalid API key', async () => {
    const result = await immichCli(['login', app, 'invalid-api-key-value']);
    expect(result.stderr).toContain('Failed to connect to server');
    expect(result.stderr).toContain('Invalid API key');
    expect(result.stderr).toContain('401');
    expect(result.exitCode).toBe(1);
  });

  it('cancels unclaimed periodic jobs on reset without leaving a transient admin', { timeout: 60_000 }, async () => {
    const db = await utils.connectDatabase();
    const countQuery = `SELECT
      (SELECT count(*)::int FROM "user") AS users,
      (SELECT count(*)::int FROM cluster_group) AS groups,
      (SELECT count(*)::int FROM session) AS sessions,
      (SELECT count(*)::int FROM user_audit) AS audits`;
    const metadataQuery =
      "SELECT key, value FROM system_metadata WHERE key IN ('admin-onboarding', 'frameleaf-setup') ORDER BY key";

    const countsBefore = await db.query(countQuery);
    expect(countsBefore.rows[0].users).toBe(0);
    const metaBefore = await db.query(metadataQuery);
    const { rows: queueBefore } = await db.query("SELECT paused FROM job_queue WHERE name = 'backgroundTask'");

    const pendingJobIds = [randomUUID(), randomUUID()];
    try {
      await db.query("UPDATE job_queue SET paused = true WHERE name = 'backgroundTask'");
      await db.query(
        `INSERT INTO job (id, queue, name, data, "safeToRetry", "deadlineMs") VALUES
          ($1, 'backgroundTask', 'CloudMlDescriptionBatch', '{}'::jsonb, false, 60000),
          ($2, 'backgroundTask', 'FrameleafHeartbeat', '{}'::jsonb, false, 60000)`,
        pendingJobIds,
      );

      // Reset with an empty table list to verify job cancellation happens independently of truncation.
      await utils.resetDatabase([]);

      const jobStates = await db.query(
        'SELECT state, attempt, token, "finishedAt" IS NOT NULL AS finished FROM job WHERE id = ANY($1::uuid[])',
        [pendingJobIds],
      );
      expect(jobStates.rows).toHaveLength(2);
      for (const row of jobStates.rows) {
        expect(row).toEqual({ state: 'cancelled', attempt: 0, token: null, finished: true });
      }

      const [countsAfter, metaAfter, queueAfter] = await Promise.all([
        db.query(countQuery),
        db.query(metadataQuery),
        db.query("SELECT paused FROM job_queue WHERE name = 'backgroundTask'"),
      ]);
      expect(countsAfter.rows).toEqual(countsBefore.rows);
      expect(metaAfter.rows).toEqual(metaBefore.rows);
      expect(queueAfter.rows).toEqual([{ paused: true }]);
    } finally {
      await db.query("UPDATE job_queue SET paused = $1 WHERE name = 'backgroundTask'", [queueBefore[0].paused]);
    }

    await expect(utils.adminSetup()).resolves.toMatchObject({ isAdmin: true });
  });

  it('authenticates with an /api URL and writes auth.yml with 0600 permissions', async () => {
    const adminAccount = await utils.adminSetup();
    const { secret } = await utils.createApiKey(adminAccount.accessToken, [Permission.All]);

    const result = await immichCli(['login', app, secret]);
    expect(result.stdout.split('\n')).toEqual([
      'Logging in to http://127.0.0.1:2285/api',
      'Logged in as admin@example.com',
      `Wrote auth info to ${AUTH_FILE_PATH}`,
    ]);
    expect(result.stderr).toBe('');
    expect(result.exitCode).toBe(0);

    const fileStat = await stat(AUTH_FILE_PATH);
    expect((fileStat.mode & 0o777).toString(8)).toBe('600');
  });

  it('discovers /api automatically when given a root server URL', async () => {
    const adminAccount = await utils.adminSetup();
    const { secret } = await utils.createApiKey(adminAccount.accessToken, [Permission.All]);
    const rootUrl = app.replaceAll('/api', '');

    const result = await immichCli(['login', rootUrl, secret]);
    expect(result.stdout.split('\n')).toEqual([
      'Logging in to http://127.0.0.1:2285',
      'Discovered API at http://127.0.0.1:2285/api',
      'Logged in as admin@example.com',
      `Wrote auth info to ${AUTH_FILE_PATH}`,
    ]);
    expect(result.stderr).toBe('');
    expect(result.exitCode).toBe(0);
  });
});
