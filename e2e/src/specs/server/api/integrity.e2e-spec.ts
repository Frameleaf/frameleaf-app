import {
  AdminConfigDto,
  AssetMediaResponseDto,
  createUserAdmin,
  getConfig,
  getQueuesLegacy,
  IntegrityReportResponseDto,
  login,
  LoginResponseDto,
  ManualJobName,
  QueueCommand,
  QueueName,
  runQueueCommandLegacy,
  signUpAdmin,
  updateAdminOnboarding,
  updateConfig,
} from '@frameleaf/sdk';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { withApiAssetReadiness } from 'src/api-asset-readiness.js';
import { loginDto, signupDto } from 'src/fixtures.js';
import { ownedWait } from 'src/harness-context.js';
import { resetWhilePaused } from 'src/harness-reset.js';
import { withDeadline, type WaitContext } from 'src/harness-wait.js';
import { app, asBearerAuth, testAssetDir, utils } from 'src/utils.js';
import request from 'supertest';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';

// Reset 8s + authentication 30s + schedules 5s + snapshot 5s + pause 10s + three uploads
// (60s CI / 10s local each) + backup 18s + empty 10s. Reserve another
// 9s for host settlement/self-termination, 10s restoration and 2s settlement.
const INTEGRITY_SETUP_WORK_TIMEOUT = process.env.CI ? 266_000 : 116_000;
const INTEGRITY_SETUP_TIMEOUT = INTEGRITY_SETUP_WORK_TIMEOUT + 21_000;

const assetFilepath = `${testAssetDir}/metadata/gps-position/thompson-springs.jpg`;
const asset1Filepath = `${testAssetDir}/albums/nature/el_torcal_rocks.jpg`;
const asset2Filepath = `${testAssetDir}/albums/nature/wood_anemones.jpg`;

type ScheduledLibraryScans = {
  healthScan: boolean;
  untrackedFiles: boolean;
  missingFiles: boolean;
  checksumFiles: boolean;
};

const readScheduledLibraryScans = (config: AdminConfigDto): ScheduledLibraryScans => {
  if (!config.libraryCare) {
    throw new TypeError('System config did not report the Library care schedule');
  }
  return {
    healthScan: config.libraryCare.healthScan,
    untrackedFiles: config.integrityChecks.untrackedFiles.enabled,
    missingFiles: config.integrityChecks.missingFiles.enabled,
    checksumFiles: config.integrityChecks.checksumFiles.enabled,
  };
};

const writeScheduledLibraryScans = (config: AdminConfigDto, scans: ScheduledLibraryScans): AdminConfigDto => ({
  ...config,
  libraryCare: { ...config.libraryCare!, healthScan: scans.healthScan },
  integrityChecks: {
    untrackedFiles: { ...config.integrityChecks.untrackedFiles, enabled: scans.untrackedFiles },
    missingFiles: { ...config.integrityChecks.missingFiles, enabled: scans.missingFiles },
    checksumFiles: { ...config.integrityChecks.checksumFiles, enabled: scans.checksumFiles },
  },
});

const runIntegrityFixtureCommand = async (context: WaitContext, args: string[], failureMessage: string) => {
  const nativeTimeout = Math.min(5000, Math.floor((context.remaining() - 3000) / 1000) * 1000);
  if (nativeTimeout <= 0) {
    throw new Error('Integrity fixture command refused without a complete native stop budget');
  }
  await new Promise<void>((resolve, reject) => {
    const marker = `FL333_INTEGRITY_DONE_${randomUUID()}`;
    let quarantined = false;
    const quarantine = () => {
      if (quarantined) {
        return;
      }
      quarantined = true;
      // Never resolve/reject into resetWhilePaused while remote work is uncertain.
      // Worker threads share this PID; no parent or unrelated process is killed.
      setTimeout(() => {
        try {
          process.kill(process.pid, 'SIGKILL');
        } catch {
          // eslint-disable-next-line unicorn/no-process-exit -- Throwing could restore queues while remote work remains uncertain.
          process.exit(1);
        }
      }, 1000);
      try {
        process.kill(process.pid, 'SIGTERM');
      } catch {
        try {
          process.kill(process.pid, 'SIGKILL');
        } catch {
          // eslint-disable-next-line unicorn/no-process-exit -- Throwing could restore queues while remote work remains uncertain.
          process.exit(1);
        }
      }
    };
    // Reserve the existing kill allowance 1s and transport settlement 2s.
    const hostTimer = setTimeout(quarantine, nativeTimeout + 3000);
    const child = spawn(
      'docker',
      [
        'exec',
        'immich-e2e-server',
        'sh',
        '-c',
        String.raw`marker=$1; duration=$2; shift 2; timeout --signal=TERM --kill-after=1s "$duration" "$@"; status=$?; printf "%s:%s\n" "$marker" "$status"; exit "$status"`,
        'integrity-fixture',
        marker,
        `${nativeTimeout / 1000}s`,
        ...args,
      ],
      { stdio: ['ignore', 'pipe', 'ignore'] },
    );
    let output = '';
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => {
      if (quarantined) {
        return;
      }
      if (output.length + chunk.length > 128) {
        quarantine();
        return;
      }
      output += chunk;
    });
    child.once('error', quarantine);
    child.once('close', (code, exitSignal) => {
      if (quarantined) {
        return;
      }
      clearTimeout(hostTimer);
      if (exitSignal || code === null || output !== `${marker}:${code}\n`) {
        quarantine();
      } else if (code === 0) {
        resolve();
      } else {
        reject(new Error(failureMessage));
      }
    });
  });
  context.remaining();
};

describe('/admin/integrity', () => {
  let admin: LoginResponseDto;
  let asset: AssetMediaResponseDto;

  let user1: LoginResponseDto;
  let asset1: AssetMediaResponseDto;

  let user2: LoginResponseDto;
  let asset2: AssetMediaResponseDto;
  let fixtureRestorationFailed = false;
  let fixtureRestorationFailure: unknown;
  let savedScheduledScans: ScheduledLibraryScans | undefined;

  beforeAll(
    withApiAssetReadiness(INTEGRITY_SETUP_WORK_TIMEOUT, async (signal) => {
      await utils.resetDatabase(undefined, signal);
      await ownedWait(
        'Create integrity fixture users',
        30_000,
        async (context) => {
          await signUpAdmin({ signUpDto: signupDto.admin }, { signal: context.signal });
          admin = await login({ loginCredentialDto: loginDto.admin }, { signal: context.signal });
          await updateAdminOnboarding(
            { adminOnboardingUpdateDto: { isOnboarded: true } },
            { headers: asBearerAuth(admin.accessToken), signal: context.signal },
          );
          const users: LoginResponseDto[] = [];
          for (const name of ['1', '2']) {
            context.remaining();
            const credentials = { email: `${name}@example.com`, password: name };
            await createUserAdmin(
              { userAdminCreateDto: { ...credentials, name, shouldChangePassword: false } },
              { headers: asBearerAuth(admin.accessToken), signal: context.signal },
            );
            users.push(await login({ loginCredentialDto: credentials }, { signal: context.signal }));
          }
          [user1, user2] = users;
        },
        signal,
      );

      // The server's own wall-clock schedules write the state these tests count: the 2 AM Library care
      // health scan imports media-named files it finds untracked in an upload folder (untracked1.png
      // here) as new assets, and the 3 AM integrity checks write integrity reports. A run that crosses
      // either time fails with counts one too high, so the fixture owns the schedule while it runs.
      // Jobs queued by the tests themselves still run with the schedules off.
      await ownedWait(
        'Stop scheduled library scans for the integrity fixture',
        5000,
        async (context) => {
          const options = { headers: asBearerAuth(admin.accessToken), signal: context.signal };
          const config = await getConfig(options);
          savedScheduledScans = readScheduledLibraryScans(config);
          context.remaining();
          await updateConfig(
            {
              adminConfigDto: writeScheduledLibraryScans(config, {
                healthScan: false,
                untrackedFiles: false,
                missingFiles: false,
                checksumFiles: false,
              }),
            },
            options,
          );
        },
        signal,
      );

      await resetWhilePaused({
        // Snapshot only: the first pause write must be inside the protected drain.
        pause: () =>
          ownedWait(
            'Snapshot integrity fixture queues',
            5000,
            async (context) => {
              const queues = await getQueuesLegacy({
                headers: asBearerAuth(admin.accessToken),
                signal: context.signal,
              });
              return Object.values(QueueName)
                .filter((name) => name !== QueueName.IntegrityCheck)
                .map((name) => {
                  const paused = queues[name].queueStatus.isPaused;
                  if (typeof paused !== 'boolean') {
                    throw new TypeError('Queue snapshot did not report authoritative pause state');
                  }
                  return { name, paused };
                });
            },
            signal,
          ),
        drain: async () => {
          await ownedWait(
            'Pause integrity fixture queues',
            10_000,
            async (context) => {
              for (const name of Object.values(QueueName)) {
                if (name === QueueName.IntegrityCheck) {
                  continue;
                }
                context.remaining();
                await runQueueCommandLegacy(
                  { name, queueCommandDto: { command: QueueCommand.Pause } },
                  { headers: asBearerAuth(admin.accessToken), signal: context.signal },
                );
              }
            },
            signal,
          );
          asset = await utils.createAsset(
            admin.accessToken,
            {
              assetData: { filename: 'asset.jpg', bytes: await readFile(assetFilepath, { signal }) },
            },
            { signal },
          );
          asset1 = await utils.createAsset(
            user1.accessToken,
            {
              assetData: { filename: 'asset.jpg', bytes: await readFile(asset1Filepath, { signal }) },
            },
            { signal },
          );
          asset2 = await utils.createAsset(
            user2.accessToken,
            {
              assetData: { filename: 'asset.jpg', bytes: await readFile(asset2Filepath, { signal }) },
            },
            { signal },
          );
          await ownedWait(
            'Back up integrity fixture files',
            18_000,
            async (context) => {
              for (const args of [
                ['mkdir', '-p', '/data/bak'],
                ['cp', '-r', `/data/upload/${admin.userId}`, `/data/bak/${admin.userId}`],
              ]) {
                context.remaining();
                // Only the native wrapper's marker plus matching normal CLI close proves
                // completion. An uncertain stop quarantines this runner before restoration.
                await runIntegrityFixtureCommand(
                  context,
                  args,
                  'Integrity fixture backup command failed after confirmed native completion',
                );
                context.remaining();
              }
            },
            signal,
          );
        },
        mutate: () =>
          ownedWait(
            'Empty integrity fixture queues',
            10_000,
            async (context) => {
              for (const name of Object.values(QueueName)) {
                if (name === QueueName.IntegrityCheck) {
                  continue;
                }
                context.remaining();
                await runQueueCommandLegacy(
                  { name, queueCommandDto: { command: QueueCommand.Empty } },
                  { headers: asBearerAuth(admin.accessToken), signal: context.signal },
                );
              }
            },
            signal,
          ),
        // Independent of the setup signal, including ambiguous/partially applied pauses.
        restore: (snapshot) =>
          withDeadline('Restore integrity fixture queue states', 10_000, async (context) => {
            const failures: unknown[] = [];
            for (const name of Object.values(QueueName)) {
              const queue = snapshot.find((entry) => entry.name === name);
              if (!queue) {
                continue;
              }
              try {
                context.remaining();
                await runQueueCommandLegacy(
                  {
                    name,
                    queueCommandDto: {
                      command: queue.paused ? QueueCommand.Pause : QueueCommand.Resume,
                    },
                  },
                  { headers: asBearerAuth(admin.accessToken), signal: context.signal },
                );
              } catch (error) {
                failures.push(error);
              }
            }
            if (failures.length > 0) {
              throw new AggregateError(failures, 'Integrity fixture queue restoration failed', { cause: failures[0] });
            }
          }),
      });
    }),
    INTEGRITY_SETUP_TIMEOUT,
  );

  afterAll(async () => {
    const saved = savedScheduledScans;
    if (!saved) {
      return;
    }
    await withDeadline('Restore scheduled library scans', 5000, async (context) => {
      const options = { headers: asBearerAuth(admin.accessToken), signal: context.signal };
      const config = await getConfig(options);
      context.remaining();
      await updateConfig({ adminConfigDto: writeScheduledLibraryScans(config, saved) }, options);
    });
  });

  beforeEach(() => {
    if (fixtureRestorationFailed) {
      throw fixtureRestorationFailure;
    }
  });

  afterEach(async ({ signal }) => {
    if (fixtureRestorationFailed) {
      throw fixtureRestorationFailure;
    }
    try {
      // A timed-out test signal cannot own this join. Refuse fixture replacement
      // unless admitted server work settles within the existing reset work budget.
      await withDeadline('Settle integrity work before fixture restoration', 8000, async (context) => {
        await utils.settlePendingWaits(signal);
        context.remaining();
        await utils.waitForQueue(admin.accessToken, QueueName.IntegrityCheck, context);
        await runIntegrityFixtureCommand(
          context,
          ['rm', '-rf', `/data/upload/${admin.userId}`],
          'Integrity fixture deletion failed after confirmed native completion',
        );
        await runIntegrityFixtureCommand(
          context,
          ['cp', '-r', `/data/bak/${admin.userId}`, `/data/upload/${admin.userId}`],
          'Integrity fixture restoration failed after confirmed native completion',
        );
      });
    } catch (error) {
      fixtureRestorationFailed = true;
      fixtureRestorationFailure = error;
      throw error;
    }
  });

  describe('GET /runs (FL-81)', async () => {
    it('records when each check last ran in full', { concurrent: false }, async () => {
      for (const name of [
        ManualJobName.IntegrityUntrackedFiles,
        ManualJobName.IntegrityMissingFiles,
        ManualJobName.IntegrityChecksumMismatch,
      ]) {
        await utils.createJob(admin.accessToken, { name });
      }
      await utils.waitForQueueFinish(admin.accessToken, QueueName.IntegrityCheck);

      const { status, body } = await request(app)
        .get('/admin/integrity/runs')
        .set('Authorization', `Bearer ${admin.accessToken}`);

      expect(status).toBe(200);
      expect(body).toEqual({
        missing_file: expect.any(String),
        untracked_file: expect.any(String),
        checksum_mismatch: expect.any(String),
      });
    });

    it('is for administrators only', async () => {
      const { status } = await request(app)
        .get('/admin/integrity/runs')
        .set('Authorization', `Bearer ${user1.accessToken}`);

      expect(status).toBe(403);
    });
  });

  describe('POST /summary (& jobs)', async () => {
    it('reports no issues', { concurrent: false }, async () => {
      await utils.createJob(admin.accessToken, {
        name: ManualJobName.IntegrityUntrackedFiles,
      });

      await utils.createJob(admin.accessToken, {
        name: ManualJobName.IntegrityMissingFiles,
      });

      await utils.createJob(admin.accessToken, {
        name: ManualJobName.IntegrityChecksumMismatch,
      });

      await utils.waitForQueueFinish(admin.accessToken, QueueName.IntegrityCheck);

      await utils.createJob(admin.accessToken, {
        name: ManualJobName.IntegrityUntrackedFilesDeleteAll,
      });

      await utils.waitForQueueFinish(admin.accessToken, QueueName.IntegrityCheck);

      const { status, body } = await request(app)
        .get('/admin/integrity/summary')
        .set('Authorization', `Bearer ${admin.accessToken}`)
        .send();

      expect(status).toBe(200);
      expect(body).toEqual({
        missing_file: 0,
        untracked_file: 0,
        checksum_mismatch: 0,
      });
    });

    it('should detect an untracked file (job: check untracked files)', { concurrent: false }, async () => {
      await utils.putTextFile('untracked', `/data/upload/${admin.userId}/untracked1.png`);

      await utils.createJob(admin.accessToken, {
        name: ManualJobName.IntegrityUntrackedFiles,
      });

      await utils.waitForQueueFinish(admin.accessToken, QueueName.IntegrityCheck);

      const { status, body } = await request(app)
        .get('/admin/integrity/summary')
        .set('Authorization', `Bearer ${admin.accessToken}`)
        .send();

      expect(status).toBe(200);
      expect(body).toEqual(
        expect.objectContaining({
          untracked_file: 1,
        }),
      );
    });

    it(
      'should detect outdated untracked file reports (job: refresh untracked files)',
      { concurrent: false },
      async () => {
        // these should not be detected:
        await utils.putTextFile('untracked', `/data/upload/${admin.userId}/untracked2.png`);
        await utils.putTextFile('untracked', `/data/upload/${admin.userId}/untracked3.png`);

        await utils.createJob(admin.accessToken, {
          name: ManualJobName.IntegrityUntrackedFilesRefresh,
        });

        await utils.waitForQueueFinish(admin.accessToken, QueueName.IntegrityCheck);

        const { status, body } = await request(app)
          .get('/admin/integrity/summary')
          .set('Authorization', `Bearer ${admin.accessToken}`)
          .send();

        expect(status).toBe(200);
        expect(body).toEqual(
          expect.objectContaining({
            untracked_file: 0,
          }),
        );
      },
    );

    it('should delete untracked files (job: delete all untracked file reports)', { concurrent: false }, async () => {
      await utils.putTextFile('untracked', `/data/upload/${admin.userId}/untracked1.png`);

      await utils.createJob(admin.accessToken, {
        name: ManualJobName.IntegrityUntrackedFiles,
      });

      await utils.waitForQueueFinish(admin.accessToken, QueueName.IntegrityCheck);

      await utils.createJob(admin.accessToken, {
        name: ManualJobName.IntegrityUntrackedFilesDeleteAll,
      });

      await utils.waitForQueueFinish(admin.accessToken, QueueName.IntegrityCheck);

      const { status, body } = await request(app)
        .get('/admin/integrity/summary')
        .set('Authorization', `Bearer ${admin.accessToken}`)
        .send();

      expect(status).toBe(200);
      expect(body).toEqual(
        expect.objectContaining({
          untracked_file: 0,
        }),
      );
    });

    it(
      'should detect a missing file and not a checksum mismatch (job: check missing files)',
      { concurrent: false },
      async () => {
        await utils.deleteFolder(`/data/upload/${admin.userId}`);

        await utils.createJob(admin.accessToken, {
          name: ManualJobName.IntegrityMissingFiles,
        });

        await utils.waitForQueueFinish(admin.accessToken, QueueName.IntegrityCheck);

        const { status, body } = await request(app)
          .get('/admin/integrity/summary')
          .set('Authorization', `Bearer ${admin.accessToken}`)
          .send();

        expect(status).toBe(200);
        expect(body).toEqual(
          expect.objectContaining({
            missing_file: 1,
            checksum_mismatch: 0,
          }),
        );
      },
    );

    it('should detect outdated missing file reports (job: refresh missing files)', { concurrent: false }, async () => {
      await utils.createJob(admin.accessToken, {
        name: ManualJobName.IntegrityMissingFilesRefresh,
      });

      await utils.waitForQueueFinish(admin.accessToken, QueueName.IntegrityCheck);

      const { status, body } = await request(app)
        .get('/admin/integrity/summary')
        .set('Authorization', `Bearer ${admin.accessToken}`)
        .send();

      expect(status).toBe(200);
      expect(body).toEqual(
        expect.objectContaining({
          missing_file: 0,
          checksum_mismatch: 0,
        }),
      );
    });

    it(
      'should delete assets with missing files (job: delete all missing file reports)',
      { concurrent: false },
      async () => {
        await utils.deleteFolder(`/data/upload/${user1.userId}`);

        await utils.createJob(admin.accessToken, {
          name: ManualJobName.IntegrityMissingFiles,
        });

        await utils.waitForQueueFinish(admin.accessToken, QueueName.IntegrityCheck);

        const { status: listStatus, body: listBody } = await request(app)
          .get('/admin/integrity/summary')
          .set('Authorization', `Bearer ${admin.accessToken}`)
          .send();

        expect(listStatus).toBe(200);
        expect(listBody).toEqual(
          expect.objectContaining({
            missing_file: 1,
          }),
        );

        await utils.createJob(admin.accessToken, {
          name: ManualJobName.IntegrityMissingFilesDeleteAll,
        });

        await utils.waitForQueueFinish(admin.accessToken, QueueName.IntegrityCheck);

        const { status, body } = await request(app)
          .get('/admin/integrity/summary')
          .set('Authorization', `Bearer ${admin.accessToken}`)
          .send();

        expect(status).toBe(200);
        expect(body).toEqual(
          expect.objectContaining({
            missing_file: 0,
          }),
        );

        await expect(utils.getAssetInfo(user1.accessToken, asset1.id)).resolves.toEqual(
          expect.objectContaining({
            isTrashed: true,
          }),
        );
      },
    );

    it('should detect a checksum mismatch (job: check file checksums)', { concurrent: false }, async () => {
      await utils.truncateFolder(`/data/upload/${admin.userId}`);

      await utils.createJob(admin.accessToken, {
        name: ManualJobName.IntegrityChecksumMismatch,
      });

      await utils.waitForQueueFinish(admin.accessToken, QueueName.IntegrityCheck);

      const { status, body } = await request(app)
        .get('/admin/integrity/summary')
        .set('Authorization', `Bearer ${admin.accessToken}`)
        .send();

      expect(status).toBe(200);
      expect(body).toEqual(
        expect.objectContaining({
          checksum_mismatch: 1,
        }),
      );
    });

    it(
      'should detect outdated checksum mismatch reports (job: refresh file checksums)',
      { concurrent: false },
      async () => {
        await utils.createJob(admin.accessToken, {
          name: ManualJobName.IntegrityChecksumMismatchRefresh,
        });

        await utils.waitForQueueFinish(admin.accessToken, QueueName.IntegrityCheck);

        const { status, body } = await request(app)
          .get('/admin/integrity/summary')
          .set('Authorization', `Bearer ${admin.accessToken}`)
          .send();

        expect(status).toBe(200);
        expect(body).toEqual(
          expect.objectContaining({
            checksum_mismatch: 0,
          }),
        );
      },
    );

    it(
      'should delete assets with mismatched checksum (job: delete all checksum mismatch reports)',
      { concurrent: false },
      async () => {
        await utils.truncateFolder(`/data/upload/${user2.userId}`);

        await utils.createJob(admin.accessToken, {
          name: ManualJobName.IntegrityChecksumMismatch,
        });

        await utils.waitForQueueFinish(admin.accessToken, QueueName.IntegrityCheck);

        const { status: listStatus, body: listBody } = await request(app)
          .get('/admin/integrity/summary')
          .set('Authorization', `Bearer ${admin.accessToken}`)
          .send();

        expect(listStatus).toBe(200);
        expect(listBody).toEqual(
          expect.objectContaining({
            checksum_mismatch: 1,
          }),
        );

        await utils.createJob(admin.accessToken, {
          name: ManualJobName.IntegrityChecksumMismatchDeleteAll,
        });

        await utils.waitForQueueFinish(admin.accessToken, QueueName.IntegrityCheck);

        const { status, body } = await request(app)
          .get('/admin/integrity/summary')
          .set('Authorization', `Bearer ${admin.accessToken}`)
          .send();

        expect(status).toBe(200);
        expect(body).toEqual(
          expect.objectContaining({
            checksum_mismatch: 0,
          }),
        );

        await expect(utils.getAssetInfo(user2.accessToken, asset2.id)).resolves.toEqual(
          expect.objectContaining({
            isTrashed: true,
          }),
        );
      },
    );
  });

  describe('POST /report', async () => {
    it('reports untracked files', { concurrent: false }, async () => {
      await utils.putTextFile('untracked', `/data/upload/${admin.userId}/untracked1.png`);

      await utils.createJob(admin.accessToken, {
        name: ManualJobName.IntegrityUntrackedFiles,
      });

      await utils.waitForQueueFinish(admin.accessToken, QueueName.IntegrityCheck);

      const { status, body } = await request(app)
        .get('/admin/integrity/report?type=untracked_file')
        .set('Authorization', `Bearer ${admin.accessToken}`)
        .send();

      expect(status).toBe(200);
      expect(body).toEqual({
        nextCursor: undefined,
        items: expect.arrayContaining([
          {
            id: expect.any(String),
            type: 'untracked_file',
            path: `/data/upload/${admin.userId}/untracked1.png`,
            assetId: null,
            fileAssetId: null,
            createdAt: expect.any(String),
            originalFileName: null,
          },
        ]),
      });
    });

    it('reports missing files', { concurrent: false }, async () => {
      await utils.deleteFolder(`/data/upload/${admin.userId}`);

      await utils.createJob(admin.accessToken, {
        name: ManualJobName.IntegrityMissingFiles,
      });

      await utils.waitForQueueFinish(admin.accessToken, QueueName.IntegrityCheck);

      const { status, body } = await request(app)
        .get('/admin/integrity/report?type=missing_file')
        .set('Authorization', `Bearer ${admin.accessToken}`)
        .send();

      expect(status).toBe(200);
      expect(body).toEqual({
        nextCursor: undefined,
        items: expect.arrayContaining([
          {
            id: expect.any(String),
            type: 'missing_file',
            path: expect.any(String),
            assetId: asset.id,
            fileAssetId: null,
            createdAt: expect.any(String),
            originalFileName: expect.any(String),
          },
        ]),
      });
    });

    it('reports checksum mismatched files', { concurrent: false }, async () => {
      await utils.truncateFolder(`/data/upload/${admin.userId}`);

      await utils.createJob(admin.accessToken, {
        name: ManualJobName.IntegrityChecksumMismatch,
      });

      await utils.waitForQueueFinish(admin.accessToken, QueueName.IntegrityCheck);

      const { status, body } = await request(app)
        .get('/admin/integrity/report?type=checksum_mismatch')
        .set('Authorization', `Bearer ${admin.accessToken}`)
        .send();

      expect(status).toBe(200);
      expect(body).toEqual({
        nextCursor: undefined,
        items: expect.arrayContaining([
          {
            id: expect.any(String),
            type: 'checksum_mismatch',
            path: expect.any(String),
            assetId: asset.id,
            fileAssetId: null,
            createdAt: expect.any(String),
            originalFileName: expect.any(String),
          },
        ]),
      });
    });
  });

  describe('DELETE /report/:id', async () => {
    it('delete untracked files', { concurrent: false }, async () => {
      await utils.putTextFile('untracked', `/data/upload/${admin.userId}/untracked1.png`);

      await utils.createJob(admin.accessToken, {
        name: ManualJobName.IntegrityUntrackedFiles,
      });

      await utils.waitForQueueFinish(admin.accessToken, QueueName.IntegrityCheck);

      const { status: listStatus, body: listBody } = await request(app)
        .get('/admin/integrity/report?type=untracked_file')
        .set('Authorization', `Bearer ${admin.accessToken}`)
        .send();

      expect(listStatus).toBe(200);

      const report = (listBody as IntegrityReportResponseDto).items.find(
        (item) => item.path === `/data/upload/${admin.userId}/untracked1.png`,
      )!;

      const { status } = await request(app)
        .delete(`/admin/integrity/report/${report.id}`)
        .set('Authorization', `Bearer ${admin.accessToken}`)
        .send();

      expect(status).toBe(200);

      await utils.createJob(admin.accessToken, {
        name: ManualJobName.IntegrityUntrackedFiles,
      });

      await utils.waitForQueueFinish(admin.accessToken, QueueName.IntegrityCheck);

      const { status: listStatus2, body: listBody2 } = await request(app)
        .get('/admin/integrity/report?type=untracked_file')
        .set('Authorization', `Bearer ${admin.accessToken}`)
        .send();

      expect(listStatus2).toBe(200);
      // toBe compares by identity, so the old not.toBe(objectContaining(...)) could never fail
      const paths = (listBody2 as IntegrityReportResponseDto).items.map((item) => item.path);
      expect(paths).not.toContain(`/data/upload/${admin.userId}/untracked1.png`);
    });

    it('delete assets missing files', { concurrent: false }, async () => {
      await utils.deleteFolder(`/data/upload/${admin.userId}`);

      await utils.createJob(admin.accessToken, {
        name: ManualJobName.IntegrityMissingFiles,
      });

      await utils.waitForQueueFinish(admin.accessToken, QueueName.IntegrityCheck);

      const { status: listStatus, body: listBody } = await request(app)
        .get('/admin/integrity/report?type=missing_file')
        .set('Authorization', `Bearer ${admin.accessToken}`)
        .send();

      expect(listStatus).toBe(200);
      expect(listBody.items.length).toBe(1);

      const report = (listBody as IntegrityReportResponseDto).items[0];

      const { status } = await request(app)
        .delete(`/admin/integrity/report/${report.id}`)
        .set('Authorization', `Bearer ${admin.accessToken}`)
        .send();

      expect(status).toBe(200);

      await utils.createJob(admin.accessToken, {
        name: ManualJobName.IntegrityMissingFiles,
      });

      await utils.waitForQueueFinish(admin.accessToken, QueueName.IntegrityCheck);

      const { status: listStatus2, body: listBody2 } = await request(app)
        .get('/admin/integrity/report?type=missing_file')
        .set('Authorization', `Bearer ${admin.accessToken}`)
        .send();

      expect(listStatus2).toBe(200);
      expect(listBody2.items.length).toBe(0);
    });

    it('delete assets with failing checksum', { concurrent: false }, async () => {
      await utils.truncateFolder(`/data/upload/${admin.userId}`);

      await utils.createJob(admin.accessToken, {
        name: ManualJobName.IntegrityChecksumMismatch,
      });

      await utils.waitForQueueFinish(admin.accessToken, QueueName.IntegrityCheck);

      const { status: listStatus, body: listBody } = await request(app)
        .get('/admin/integrity/report?type=checksum_mismatch')
        .set('Authorization', `Bearer ${admin.accessToken}`)
        .send();

      expect(listStatus).toBe(200);
      expect(listBody.items.length).toBe(1);

      const report = (listBody as IntegrityReportResponseDto).items[0];

      const { status } = await request(app)
        .delete(`/admin/integrity/report/${report.id}`)
        .set('Authorization', `Bearer ${admin.accessToken}`)
        .send();

      expect(status).toBe(200);

      await utils.createJob(admin.accessToken, {
        name: ManualJobName.IntegrityChecksumMismatch,
      });

      await utils.waitForQueueFinish(admin.accessToken, QueueName.IntegrityCheck);

      const { status: listStatus2, body: listBody2 } = await request(app)
        .get('/admin/integrity/report?type=checksum_mismatch')
        .set('Authorization', `Bearer ${admin.accessToken}`)
        .send();

      expect(listStatus2).toBe(200);
      expect(listBody2.items.length).toBe(0);
    });
  });

  describe('GET /report/:type/csv', () => {
    it('exports untracked files as csv', { concurrent: false }, async () => {
      await utils.putTextFile('untracked', `/data/upload/${admin.userId}/untracked1.png`);

      await utils.createJob(admin.accessToken, {
        name: ManualJobName.IntegrityUntrackedFiles,
      });

      await utils.waitForQueueFinish(admin.accessToken, QueueName.IntegrityCheck);

      const { status, headers, text } = await request(app)
        .get('/admin/integrity/report/untracked_file/csv')
        .set('Authorization', `Bearer ${admin.accessToken}`)
        .send();

      expect(status).toBe(200);
      expect(headers['content-type']).toContain('text/csv');
      expect(headers['content-disposition']).toContain('.csv');
      expect(text).toContain('id,type,assetId,fileAssetId,originalFileName,path');
      // a stray file has no photo, so no original file name
      expect(text).toContain(`untracked_file,null,null,,`);
      expect(text).toContain(`/data/upload/${admin.userId}/untracked1.png`);
    });
  });

  describe('GET /report/:id/file', () => {
    it('downloads untracked file', { concurrent: false }, async () => {
      await utils.putTextFile('untracked-content', `/data/upload/${admin.userId}/untracked1.png`);

      await utils.createJob(admin.accessToken, {
        name: ManualJobName.IntegrityUntrackedFiles,
      });

      await utils.waitForQueueFinish(admin.accessToken, QueueName.IntegrityCheck);

      const { body: listBody } = await request(app)
        .get('/admin/integrity/report?type=untracked_file')
        .set('Authorization', `Bearer ${admin.accessToken}`)
        .send();

      const report = (listBody as IntegrityReportResponseDto).items.find(
        (item) => item.path === `/data/upload/${admin.userId}/untracked1.png`,
      )!;

      const { status, headers, body } = await request(app)
        .get(`/admin/integrity/report/${report.id}/file`)
        .set('Authorization', `Bearer ${admin.accessToken}`)
        .buffer(true)
        .send();

      expect(status).toBe(200);
      expect(headers['content-type']).toContain('application/octet-stream');
      expect(body.toString()).toBe('untracked-content');
    });
  });
});
