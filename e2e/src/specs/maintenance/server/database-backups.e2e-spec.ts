import { type LoginResponseDto, ManualJobName } from '@frameleaf/sdk';
import { ownedWait } from 'src/harness-context.js';
import { pollRequest } from 'src/harness-wait.js';
import { settleMaintenanceCleanup } from 'src/maintenance-cleanup.js';
import { errorDto } from 'src/responses.js';
import { app, utils } from 'src/utils.js';
import request from 'supertest';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const BACKUP_FILE_PATTERN =
  /^frameleaf-db-backup-\d{8}T\d{6}-[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}-v[^/]+-pg19(?:[.\d]+|(?:alpha|beta|rc)\d+)\.sql\.gz$/;

const authOf = (token: string) => ({ Authorization: `Bearer ${token}` });

const readServerConfig = (timeoutMs?: number) => {
  const req = request(app).get('/server/config');
  return timeoutMs ? req.timeout({ deadline: timeoutMs }) : req;
};

const postMaintenance = (
  payload: Record<string, unknown>,
  opts: { token?: string; cookie?: string; deadline?: number },
) => {
  let req = request(app).post('/admin/maintenance');
  if (opts.token) {
    req = req.set(authOf(opts.token));
  }
  if (opts.cookie) {
    req = req.set('cookie', opts.cookie);
  }
  req = req.send(payload);
  return opts.deadline ? req.timeout({ deadline: opts.deadline }) : req;
};

const readMaintenanceStatus = (opts?: { cookie?: string; deadline?: number; withTokenBody?: boolean }) => {
  let req = request(app).get('/admin/maintenance/status');
  if (opts?.cookie) {
    req = req.set('cookie', opts.cookie);
  }
  if (opts?.withTokenBody) {
    req = req.send({ token: 'token' });
  }
  return opts?.deadline ? req.timeout({ deadline: opts.deadline }) : req;
};

const firstCookiePair = (headers: Record<string, string | string[] | undefined>) => {
  const raw = headers['set-cookie'];
  const entry = Array.isArray(raw) ? raw[0] : raw;
  return entry?.split(';', 1)[0];
};

const awaitNormalOperation = () =>
  ownedWait('Waiting for server to exit maintenance mode', 60_000, (ctx) =>
    pollRequest(
      ctx,
      () => readServerConfig(),
      ({ status, body }) => {
        if (status >= 500) {
          throw new Error(`Server restart failed: HTTP ${status}`);
        }
        return status === 200 && !body.maintenanceMode;
      },
    ),
  );

const pollMaintenanceMode = async (expected: boolean, timeout: number) => {
  await expect
    .poll(
      async () => {
        const res = await readServerConfig();
        expect(res.status).toBe(200);
        return Boolean(res.body.maintenanceMode);
      },
      { interval: 500, timeout },
    )
    .toBe(expected);
};

describe('Database backup and restore API (/admin/database-backups)', () => {
  let maintenanceCookie: string | undefined;
  let adminAccount: LoginResponseDto;

  const beginRestore = async (restoreBackupFilename: string) => {
    const res = await postMaintenance(
      { action: 'restore_database', restoreBackupFilename },
      { token: adminAccount.accessToken },
    );
    maintenanceCookie = firstCookiePair(res.headers);
    expect(res.status).toBe(201);
    return res;
  };

  const finishMaintenance = () => postMaintenance({ action: 'end' }, { cookie: maintenanceCookie! }).expect(201);

  beforeAll(async () => {
    await utils.resetDatabase();
    adminAccount = await utils.adminSetup({ onboarding: false });
  });

  beforeEach(async () => {
    await utils.resetBackups(adminAccount.accessToken);
  });

  describe('listing and deleting backups', () => {
    it('starts empty before any backup is taken', async () => {
      const res = await request(app).get('/admin/database-backups').set(authOf(adminAccount.accessToken));
      expect(res.status).toBe(200);
      expect(res.body).toEqual({ backups: [] });
    });

    it('lists a backup once the manual BackupDatabase job finishes', async () => {
      await utils.createJob(adminAccount.accessToken, { name: ManualJobName.BackupDatabase });
      await utils.waitForQueueFinish(adminAccount.accessToken, 'backupDatabase');

      await expect
        .poll(
          async () => {
            const res = await request(app).get('/admin/database-backups').set(authOf(adminAccount.accessToken));
            expect(res.status).toBe(200);
            return res.body;
          },
          { interval: 500, timeout: 10_000 },
        )
        .toEqual(
          expect.objectContaining({
            backups: [
              expect.objectContaining({
                filename: expect.stringMatching(BACKUP_FILE_PATTERN),
                filesize: expect.any(Number),
              }),
            ],
          }),
        );
    });

    it('removes a backup via DELETE /admin/database-backups', async () => {
      const filename = await utils.createBackup(adminAccount.accessToken);
      const delPayload = { backups: [filename] };

      const delRes = await request(app)
        .delete('/admin/database-backups')
        .set(authOf(adminAccount.accessToken))
        .send(delPayload);
      expect(delRes.status).toBe(200);

      const listRes = await request(app).get('/admin/database-backups').set(authOf(adminAccount.accessToken));
      expect(listRes.status).toBe(200);
      expect(listRes.body).toEqual(expect.objectContaining({ backups: [] }));
    });
  });

  describe('POST /admin/database-backups/start-restore', { concurrent: false }, () => {
    afterAll(async () => {
      await postMaintenance({ action: 'end' }, { cookie: maintenanceCookie!, deadline: 5000 }).expect(201);

      await vi.waitFor(
        async () => {
          const res = await readServerConfig(5000);
          expect({ status: res.status, maintenanceMode: res.body.maintenanceMode }).toEqual({
            status: 200,
            maintenanceMode: false,
          });
        },
        { interval: 500, timeout: 60_000 },
      );

      adminAccount = await utils.adminSetup({ onboarding: false });
    }, 70_000);

    it('rejects start-restore when an administrator already exists', { concurrent: false }, async () => {
      const res = await request(app).post('/admin/database-backups/start-restore');
      expect(res.status).toBe(400);
      expect(res.body).toEqual(errorDto.badRequest('Admin setup is not available'));
    });

    it(
      'enters select_database_restore maintenance mode on an unconfigured server',
      { concurrent: false, timeout: 60_000 },
      async () => {
        await utils.resetDatabase();

        const res = await request(app).post('/admin/database-backups/start-restore');
        expect(res.status).toBe(201);
        maintenanceCookie = firstCookiePair(res.headers);

        await pollMaintenanceMode(true, 10_000);

        const statusRes = await readMaintenanceStatus({ withTokenBody: true });
        expect(statusRes.status).toBe(200);
        expect(statusRes.body).toEqual({ active: true, action: 'select_database_restore' });
      },
    );
  });

  describe('restore_database maintenance flows', { concurrent: false }, () => {
    afterEach(async () => {
      if (!maintenanceCookie) {
        return;
      }
      await settleMaintenanceCleanup({
        config: async (timeoutMs) => {
          const res = await readServerConfig(timeoutMs);
          expect(res.status).toBe(200);
          return res.body;
        },
        status: async (timeoutMs) => {
          const res = await readMaintenanceStatus({ cookie: maintenanceCookie!, deadline: timeoutMs });
          expect(res.status).toBe(200);
          return res.body;
        },
        end: (timeoutMs) =>
          postMaintenance({ action: 'end' }, { cookie: maintenanceCookie!, deadline: timeoutMs }).expect(201),
      });
      maintenanceCookie = undefined;
    }, 60_000);

    beforeAll(async () => {
      await utils.disconnectDatabase();
    });

    afterAll(async () => {
      await utils.connectDatabase();
    });

    // Keep test timeout above the 150 s poll so CI runner load does not cut off a healthy restore (FL-1721).
    it(
      'restores a valid backup and repopulates landmark metadata after worker restart',
      { concurrent: false, timeout: 180_000 },
      async () => {
        const asset = await utils.createAsset(adminAccount.accessToken);
        await request(app)
          .put(`/assets/${asset.id}`)
          .set(authOf(adminAccount.accessToken))
          .send({ latitude: 33.8121, longitude: -117.919 })
          .expect(200);

        const prior = await utils.getAssetInfo(adminAccount.accessToken, asset.id);
        expect(prior.landmarks?.map(({ id }) => id)).toContain('Q181185');

        const filename = await utils.createBackup(adminAccount.accessToken);
        await beginRestore(filename);
        await pollMaintenanceMode(true, 10_000);

        const statusRes = await readMaintenanceStatus({ withTokenBody: true });
        expect(statusRes.status).toBe(200);
        expect(statusRes.body).toMatchObject({ active: true, action: 'restore_database' });

        await pollMaintenanceMode(false, 150_000);

        await expect
          .poll(
            async () => {
              const info = await utils.getAssetInfo(adminAccount.accessToken, asset.id);
              return info.landmarks;
            },
            {
              interval: 500,
              timeout: 10_000,
            },
          )
          .toEqual(prior.landmarks);
      },
    );

    it(
      'rejects a noncanonical SQL file without modifying the live database',
      { concurrent: false, timeout: 120_000 },
      async () => {
        const filename = 'noncanonical.sql';
        await utils.putTextFile('SELECT 1;\n-- PostgreSQL database dump complete\n', `/data/backups/${filename}`);
        await beginRestore(filename);

        await expect
          .poll(
            async () => {
              const res = await readMaintenanceStatus({ cookie: maintenanceCookie! });
              expect(res.status).toBe(200);
              return res.body;
            },
            { interval: 500, timeout: 10_000 },
          )
          .toMatchObject({
            active: true,
            action: 'restore_database',
            error: expect.stringContaining('Restore requires a complete Frameleaf PostgreSQL 19 backup.'),
          });

        await finishMaintenance();
        await expect
          .poll(
            async () => {
              const res = await request(app).get('/users/me').set(authOf(adminAccount.accessToken));
              expect(res.status).toBe(200);
              return res.body.id;
            },
            { interval: 500, timeout: 60_000 },
          )
          .toBe(adminAccount.userId);
      },
    );

    it(
      'reports detailed failure only to authenticated maintenance sessions for corrupted backups',
      { concurrent: false, timeout: 60_000 },
      async () => {
        const filename = await utils.prepareTestBackup('corrupted', adminAccount.accessToken);
        await beginRestore(filename);
        await pollMaintenanceMode(true, 10_000);

        await expect
          .poll(
            async () => {
              const res = await readMaintenanceStatus({ withTokenBody: true });
              expect(res.status).toBe(200);
              return res.body;
            },
            { interval: 500, timeout: 30_000 },
          )
          .toMatchObject({
            active: true,
            action: 'restore_database',
            error: 'Something went wrong, see logs!',
          });

        const detailRes = await readMaintenanceStatus({ cookie: maintenanceCookie!, withTokenBody: true });
        expect(detailRes.status).toBe(200);
        expect(detailRes.body).toMatchObject({
          active: true,
          action: 'restore_database',
          error: expect.stringContaining('IM CORRUPTED'),
        });

        await finishMaintenance();
        await awaitNormalOperation();
      },
    );

    it(
      'rolls back to the restore point when a backup lacks an administrator account',
      { concurrent: false, timeout: 120_000 },
      async () => {
        const filename = await utils.prepareTestBackup('empty', adminAccount.accessToken);
        await beginRestore(filename);
        await pollMaintenanceMode(true, 10_000);

        await ownedWait('Waiting for missing-admin restore to enter rollback', 60_000, (ctx) =>
          pollRequest(
            ctx,
            () => readMaintenanceStatus({ withTokenBody: true }),
            ({ status, body }) => {
              expect(status).toBe(200);
              return body.task === 'rollback' || body.task === 'error';
            },
          ),
        );

        const finalStatus = await ownedWait('Waiting for missing-admin rollback completion', 60_000, (ctx) =>
          pollRequest(
            ctx,
            () => readMaintenanceStatus({ withTokenBody: true }),
            ({ status, body }) => {
              expect(status).toBe(200);
              return body.task === 'error';
            },
          ),
        );
        expect(finalStatus.body).toMatchObject({
          active: true,
          action: 'restore_database',
          error: 'Something went wrong, see logs!',
        });

        const detailRes = await readMaintenanceStatus({ cookie: maintenanceCookie!, withTokenBody: true });
        expect(detailRes.status).toBe(200);
        expect(detailRes.body).toMatchObject({
          active: true,
          action: 'restore_database',
          error: expect.stringContaining('Server health check failed, no admin exists.'),
        });

        await finishMaintenance();
        await awaitNormalOperation();

        const meRes = await request(app).get('/users/me').set(authOf(adminAccount.accessToken));
        expect(meRes.status).toBe(200);
        expect(meRes.body).toMatchObject({ id: adminAccount.userId, isAdmin: true });
      },
    );

    // FL-81: refuses restoring a backup produced by a newer server release
    it('refuses a backup created by a newer server version', { concurrent: false, timeout: 60_000 }, async () => {
      const original = await utils.createBackup(adminAccount.accessToken);
      const futureName = original.replace(/-v.+-pg/, '-v999.0.0-pg');
      expect(futureName).not.toBe(original);
      await utils.move(`/data/backups/${original}`, `/data/backups/${futureName}`);

      await beginRestore(futureName);

      await expect
        .poll(
          async () => {
            const res = await readMaintenanceStatus({ cookie: maintenanceCookie! });
            expect(res.status).toBe(200);
            return res.body;
          },
          { interval: 500, timeout: 30_000 },
        )
        .toMatchObject({
          action: 'restore_database',
          task: 'error',
          error: expect.stringContaining('This backup was made by a newer server (v999.0.0)'),
        });

      await finishMaintenance();
      await awaitNormalOperation();
    });

    // FL-81: concurrent end/restore requests during an active restore return 409
    it(
      'rejects conflicting maintenance actions while a restore is in progress',
      { concurrent: false, timeout: 180_000 },
      async () => {
        const filename = await utils.createBackup(adminAccount.accessToken);
        await beginRestore(filename);

        await expect
          .poll(
            async () => {
              const res = await readMaintenanceStatus({ cookie: maintenanceCookie! });
              return res.status === 200 && res.body.action === 'restore_database' && res.body.task !== undefined;
            },
            { interval: 250, timeout: 30_000 },
          )
          .toBe(true);

        for (const payload of [{ action: 'end' }, { action: 'restore_database', restoreBackupFilename: filename }]) {
          const res = await postMaintenance(payload, { cookie: maintenanceCookie! });
          expect(res.status).toBe(409);
        }

        await pollMaintenanceMode(false, 150_000);
      },
    );
  });
});
