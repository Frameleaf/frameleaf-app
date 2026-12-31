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

// Budget covers reset, auth, schedule toggle, queue pause/empty, three uploads, backup, plus restoration margin.
const SETUP_WORK_BUDGET_MS = process.env.CI ? 266_000 : 116_000;
const SETUP_HOOK_TIMEOUT_MS = SETUP_WORK_BUDGET_MS + 21_000;

const SAMPLE_FILES = {
  admin: `${testAssetDir}/metadata/gps-position/thompson-springs.jpg`,
  memberA: `${testAssetDir}/albums/nature/el_torcal_rocks.jpg`,
  memberB: `${testAssetDir}/albums/nature/wood_anemones.jpg`,
} as const;

type ScheduledScanToggles = {
  healthScan: boolean;
  untrackedFiles: boolean;
  missingFiles: boolean;
  checksumFiles: boolean;
};

const extractScanToggles = (cfg: AdminConfigDto): ScheduledScanToggles => {
  if (!cfg.libraryCare) {
    throw new TypeError('System configuration omitted libraryCare schedule state');
  }
  return {
    healthScan: cfg.libraryCare.healthScan,
    untrackedFiles: cfg.integrityChecks.untrackedFiles.enabled,
    missingFiles: cfg.integrityChecks.missingFiles.enabled,
    checksumFiles: cfg.integrityChecks.checksumFiles.enabled,
  };
};

const applyScanToggles = (cfg: AdminConfigDto, toggles: ScheduledScanToggles): AdminConfigDto => ({
  ...cfg,
  libraryCare: { ...cfg.libraryCare!, healthScan: toggles.healthScan },
  integrityChecks: {
    untrackedFiles: { ...cfg.integrityChecks.untrackedFiles, enabled: toggles.untrackedFiles },
    missingFiles: { ...cfg.integrityChecks.missingFiles, enabled: toggles.missingFiles },
    checksumFiles: { ...cfg.integrityChecks.checksumFiles, enabled: toggles.checksumFiles },
  },
});

const execContainerFixtureCmd = async (ctx: WaitContext, cmdArgs: string[], errText: string) => {
  const timeoutMs = Math.min(5000, Math.floor((ctx.remaining() - 3000) / 1000) * 1000);
  if (timeoutMs <= 0) {
    throw new Error('Refusing container fixture command without sufficient stop budget');
  }
  await new Promise<void>((resolve, reject) => {
    const sentinel = `FL333_INTEGRITY_DONE_${randomUUID()}`;
    let terminated = false;
    const abortRunner = () => {
      if (terminated) {
        return;
      }
      terminated = true;
      // Terminate worker on uncertain container exec stop so queue restoration never races remote IO.
      setTimeout(() => {
        try {
          process.kill(process.pid, 'SIGKILL');
        } catch {
          // eslint-disable-next-line unicorn/no-process-exit -- Avoid restoring queues after uncertain remote completion.
          process.exit(1);
        }
      }, 1000);
      try {
        process.kill(process.pid, 'SIGTERM');
      } catch {
        try {
          process.kill(process.pid, 'SIGKILL');
        } catch {
          // eslint-disable-next-line unicorn/no-process-exit -- Avoid restoring queues after uncertain remote completion.
          process.exit(1);
        }
      }
    };

    const watchdog = setTimeout(abortRunner, timeoutMs + 3000);
    const proc = spawn(
      'docker',
      [
        'exec',
        'immich-e2e-server',
        'sh',
        '-c',
        String.raw`marker=$1; duration=$2; shift 2; timeout --signal=TERM --kill-after=1s "$duration" "$@"; status=$?; printf "%s:%s\n" "$marker" "$status"; exit "$status"`,
        'integrity-fixture',
        sentinel,
        `${timeoutMs / 1000}s`,
        ...cmdArgs,
      ],
      { stdio: ['ignore', 'pipe', 'ignore'] },
    );

    let captured = '';
    proc.stdout.setEncoding('utf8');
    proc.stdout.on('data', (chunk: string) => {
      if (terminated) {
        return;
      }
      if (captured.length + chunk.length > 128) {
        abortRunner();
        return;
      }
      captured += chunk;
    });
    proc.once('error', abortRunner);
    proc.once('close', (exitCode, exitSig) => {
      if (terminated) {
        return;
      }
      clearTimeout(watchdog);
      if (exitSig || exitCode === null || captured !== `${sentinel}:${exitCode}\n`) {
        abortRunner();
      } else if (exitCode === 0) {
        resolve();
      } else {
        reject(new Error(errText));
      }
    });
  });
  ctx.remaining();
};

const bearer = (session: LoginResponseDto) => ({ Authorization: `Bearer ${session.accessToken}` });

const enqueueAndDrainIntegrity = async (token: string, ...jobs: ManualJobName[]) => {
  for (const name of jobs) {
    await utils.createJob(token, { name });
  }
  await utils.waitForQueueFinish(token, QueueName.IntegrityCheck);
};

const fetchSummary = (session: LoginResponseDto) => request(app).get('/admin/integrity/summary').set(bearer(session));

const fetchReport = (session: LoginResponseDto, type: string) =>
  request(app).get(`/admin/integrity/report?type=${type}`).set(bearer(session));

const removeReport = (session: LoginResponseDto, id: string) =>
  request(app).delete(`/admin/integrity/report/${id}`).set(bearer(session));

describe('/admin/integrity API', () => {
  let adminSession: LoginResponseDto;
  let adminAsset: AssetMediaResponseDto;

  let memberA: LoginResponseDto;
  let memberAAsset: AssetMediaResponseDto;

  let memberB: LoginResponseDto;
  let memberBAsset: AssetMediaResponseDto;

  let restoreErrored = false;
  let restoreCause: unknown;
  let originalScans: ScheduledScanToggles | undefined;

  beforeAll(
    withApiAssetReadiness(SETUP_WORK_BUDGET_MS, async (signal) => {
      await utils.resetDatabase(undefined, signal);

      await ownedWait(
        'Provision integrity suite accounts',
        30_000,
        async (ctx) => {
          await signUpAdmin({ signUpDto: signupDto.admin }, { signal: ctx.signal });
          adminSession = await login({ loginCredentialDto: loginDto.admin }, { signal: ctx.signal });
          await updateAdminOnboarding(
            { adminOnboardingUpdateDto: { isOnboarded: true } },
            { headers: asBearerAuth(adminSession.accessToken), signal: ctx.signal },
          );
          const createdMembers: LoginResponseDto[] = [];
          for (const tag of ['1', '2']) {
            ctx.remaining();
            const creds = { email: `${tag}@example.com`, password: tag };
            await createUserAdmin(
              { userAdminCreateDto: { ...creds, name: tag, shouldChangePassword: false } },
              { headers: asBearerAuth(adminSession.accessToken), signal: ctx.signal },
            );
            createdMembers.push(await login({ loginCredentialDto: creds }, { signal: ctx.signal }));
          }
          [memberA, memberB] = createdMembers;
        },
        signal,
      );

      // Pause scheduled wall-clock library scans for the duration of the suite so cron runs never skew counts.
      await ownedWait(
        'Disable scheduled library scans during integrity suite',
        5000,
        async (ctx) => {
          const opts = { headers: asBearerAuth(adminSession.accessToken), signal: ctx.signal };
          const current = await getConfig(opts);
          originalScans = extractScanToggles(current);
          ctx.remaining();
          await updateConfig(
            {
              adminConfigDto: applyScanToggles(current, {
                healthScan: false,
                untrackedFiles: false,
                missingFiles: false,
                checksumFiles: false,
              }),
            },
            opts,
          );
        },
        signal,
      );

      const nonIntegrityQueues = Object.values(QueueName).filter((q) => q !== QueueName.IntegrityCheck);

      await resetWhilePaused({
        pause: () =>
          ownedWait(
            'Snapshot non-integrity queue states',
            5000,
            async (ctx) => {
              const allQueues = await getQueuesLegacy({
                headers: asBearerAuth(adminSession.accessToken),
                signal: ctx.signal,
              });
              return nonIntegrityQueues.map((name) => {
                const paused = allQueues[name].queueStatus.isPaused;
                if (typeof paused !== 'boolean') {
                  throw new TypeError('Queue snapshot missing boolean pause state');
                }
                return { name, paused };
              });
            },
            signal,
          ),
        drain: async () => {
          await ownedWait(
            'Pause non-integrity queues',
            10_000,
            async (ctx) => {
              for (const name of nonIntegrityQueues) {
                ctx.remaining();
                await runQueueCommandLegacy(
                  { name, queueCommandDto: { command: QueueCommand.Pause } },
                  { headers: asBearerAuth(adminSession.accessToken), signal: ctx.signal },
                );
              }
            },
            signal,
          );

          adminAsset = await utils.createAsset(
            adminSession.accessToken,
            { assetData: { filename: 'asset.jpg', bytes: await readFile(SAMPLE_FILES.admin, { signal }) } },
            { signal },
          );
          memberAAsset = await utils.createAsset(
            memberA.accessToken,
            { assetData: { filename: 'asset.jpg', bytes: await readFile(SAMPLE_FILES.memberA, { signal }) } },
            { signal },
          );
          memberBAsset = await utils.createAsset(
            memberB.accessToken,
            { assetData: { filename: 'asset.jpg', bytes: await readFile(SAMPLE_FILES.memberB, { signal }) } },
            { signal },
          );

          await ownedWait(
            'Snapshot admin upload folder for per-test restoration',
            18_000,
            async (ctx) => {
              for (const args of [
                ['mkdir', '-p', '/data/bak'],
                ['cp', '-r', `/data/upload/${adminSession.userId}`, `/data/bak/${adminSession.userId}`],
              ]) {
                ctx.remaining();
                await execContainerFixtureCmd(ctx, args, 'Container backup command failed');
                ctx.remaining();
              }
            },
            signal,
          );
        },
        mutate: () =>
          ownedWait(
            'Empty non-integrity queues',
            10_000,
            async (ctx) => {
              for (const name of nonIntegrityQueues) {
                ctx.remaining();
                await runQueueCommandLegacy(
                  { name, queueCommandDto: { command: QueueCommand.Empty } },
                  { headers: asBearerAuth(adminSession.accessToken), signal: ctx.signal },
                );
              }
            },
            signal,
          ),
        restore: (snapshot) =>
          withDeadline('Restore non-integrity queue pause states', 10_000, async (ctx) => {
            const errs: unknown[] = [];
            for (const name of nonIntegrityQueues) {
              const entry = snapshot.find((item) => item.name === name);
              if (!entry) {
                continue;
              }
              try {
                ctx.remaining();
                await runQueueCommandLegacy(
                  {
                    name,
                    queueCommandDto: { command: entry.paused ? QueueCommand.Pause : QueueCommand.Resume },
                  },
                  { headers: asBearerAuth(adminSession.accessToken), signal: ctx.signal },
                );
              } catch (error) {
                errs.push(error);
              }
            }
            if (errs.length > 0) {
              throw new AggregateError(errs, 'Failed to restore queue pause states', { cause: errs[0] });
            }
          }),
      });
    }),
    SETUP_HOOK_TIMEOUT_MS,
  );

  afterAll(async () => {
    if (!originalScans) {
      return;
    }
    const saved = originalScans;
    await withDeadline('Restore scheduled library scans', 5000, async (ctx) => {
      const opts = { headers: asBearerAuth(adminSession.accessToken), signal: ctx.signal };
      const cfg = await getConfig(opts);
      ctx.remaining();
      await updateConfig({ adminConfigDto: applyScanToggles(cfg, saved) }, opts);
    });
  });

  beforeEach(() => {
    if (restoreErrored) {
      throw restoreCause;
    }
  });

  afterEach(async ({ signal }) => {
    if (restoreErrored) {
      throw restoreCause;
    }
    try {
      await withDeadline('Settle integrity queue and restore admin uploads', 8000, async (ctx) => {
        await utils.settlePendingWaits(signal);
        ctx.remaining();
        await utils.waitForQueue(adminSession.accessToken, QueueName.IntegrityCheck, ctx);
        await execContainerFixtureCmd(
          ctx,
          ['rm', '-rf', `/data/upload/${adminSession.userId}`],
          'Failed removing mutated admin upload directory',
        );
        await execContainerFixtureCmd(
          ctx,
          ['cp', '-r', `/data/bak/${adminSession.userId}`, `/data/upload/${adminSession.userId}`],
          'Failed restoring admin upload directory from backup',
        );
      });
    } catch (error) {
      restoreErrored = true;
      restoreCause = error;
      throw error;
    }
  });

  describe('check run timestamps (GET /admin/integrity/runs, FL-81)', () => {
    it('records completion timestamps for every integrity check type', { concurrent: false }, async () => {
      await enqueueAndDrainIntegrity(
        adminSession.accessToken,
        ManualJobName.IntegrityUntrackedFiles,
        ManualJobName.IntegrityMissingFiles,
        ManualJobName.IntegrityChecksumMismatch,
      );

      const res = await request(app).get('/admin/integrity/runs').set(bearer(adminSession));
      expect(res.status).toBe(200);
      expect(res.body).toEqual({
        missing_file: expect.any(String),
        untracked_file: expect.any(String),
        checksum_mismatch: expect.any(String),
      });
    });

    it('rejects non-admin callers with 403', async () => {
      const res = await request(app).get('/admin/integrity/runs').set(bearer(memberA));
      expect(res.status).toBe(403);
    });
  });

  describe('summary counters and repair jobs (GET /admin/integrity/summary)', () => {
    // Photos earlier spec files left on the drive: "delete all" keeps those, so untracked files are counted from here.
    let leftovers = 0;

    it('reports no missing or changed files on a clean library', { concurrent: false }, async () => {
      await enqueueAndDrainIntegrity(
        adminSession.accessToken,
        ManualJobName.IntegrityUntrackedFiles,
        ManualJobName.IntegrityMissingFiles,
        ManualJobName.IntegrityChecksumMismatch,
      );
      await enqueueAndDrainIntegrity(adminSession.accessToken, ManualJobName.IntegrityUntrackedFilesDeleteAll);

      const res = await fetchSummary(adminSession);
      expect(res.status).toBe(200);
      leftovers = res.body.untracked_file;
      expect(res.body).toEqual({ missing_file: 0, untracked_file: expect.any(Number), checksum_mismatch: 0 });
    });

    it('detects, refreshes, and purges untracked files', { concurrent: false }, async () => {
      await utils.putTextFile('untracked', `/data/upload/${adminSession.userId}/untracked1.png`);
      await enqueueAndDrainIntegrity(adminSession.accessToken, ManualJobName.IntegrityUntrackedFiles);

      const detected = await fetchSummary(adminSession);
      expect(detected.status).toBe(200);
      expect(detected.body).toEqual(expect.objectContaining({ untracked_file: leftovers + 1 }));
    });

    it(
      'clears stale untracked reports on refresh without scanning new stray files',
      { concurrent: false },
      async () => {
        await utils.putTextFile('untracked', `/data/upload/${adminSession.userId}/untracked2.png`);
        await utils.putTextFile('untracked', `/data/upload/${adminSession.userId}/untracked3.png`);
        await enqueueAndDrainIntegrity(adminSession.accessToken, ManualJobName.IntegrityUntrackedFilesRefresh);

        const refreshed = await fetchSummary(adminSession);
        expect(refreshed.status).toBe(200);
        expect(refreshed.body).toEqual(expect.objectContaining({ untracked_file: leftovers }));
      },
    );

    it('deletes only files Frameleaf made via bulk job, and keeps photos', { concurrent: false }, async () => {
      const photoPath = `/data/upload/${adminSession.userId}/untracked1.png`;
      const previewPath = '/data/thumbs/11111111-2222-4333-8444-555555555555_preview.jpeg';
      await utils.putTextFile('untracked', photoPath);
      await utils.putTextFile('untracked', previewPath);
      await enqueueAndDrainIntegrity(adminSession.accessToken, ManualJobName.IntegrityUntrackedFiles);
      const reportedPaths = async () => {
        const { body } = await fetchReport(adminSession, 'untracked_file');
        return (body as IntegrityReportResponseDto).items.map(({ path }) => path);
      };
      await expect(reportedPaths()).resolves.toEqual(expect.arrayContaining([photoPath, previewPath]));

      await enqueueAndDrainIntegrity(adminSession.accessToken, ManualJobName.IntegrityUntrackedFilesDeleteAll);
      // a file still on the drive would be reported again
      await enqueueAndDrainIntegrity(adminSession.accessToken, ManualJobName.IntegrityUntrackedFiles);

      const paths = await reportedPaths();
      expect(paths).toContain(photoPath);
      expect(paths).not.toContain(previewPath);
    });

    it('detects missing files without falsely flagging checksum mismatches', { concurrent: false }, async () => {
      await utils.deleteFolder(`/data/upload/${adminSession.userId}`);
      await enqueueAndDrainIntegrity(adminSession.accessToken, ManualJobName.IntegrityMissingFiles);

      const res = await fetchSummary(adminSession);
      expect(res.status).toBe(200);
      expect(res.body).toEqual(expect.objectContaining({ missing_file: 1, checksum_mismatch: 0 }));
    });

    it('clears resolved missing-file reports on refresh', { concurrent: false }, async () => {
      await enqueueAndDrainIntegrity(adminSession.accessToken, ManualJobName.IntegrityMissingFilesRefresh);

      const res = await fetchSummary(adminSession);
      expect(res.status).toBe(200);
      expect(res.body).toEqual(expect.objectContaining({ missing_file: 0, checksum_mismatch: 0 }));
    });

    it('refuses to trash every photo with a missing file at once', { concurrent: false }, async () => {
      await utils.deleteFolder(`/data/upload/${memberA.userId}`);
      await enqueueAndDrainIntegrity(adminSession.accessToken, ManualJobName.IntegrityMissingFiles);

      const before = await fetchSummary(adminSession);
      expect(before.status).toBe(200);
      expect(before.body).toEqual(expect.objectContaining({ missing_file: 1 }));

      const refused = await request(app)
        .post('/jobs')
        .set(bearer(adminSession))
        .send({ name: ManualJobName.IntegrityMissingFilesDeleteAll });
      expect(refused.status).toBe(400);
      expect(refused.body.message).toBe('Photos are moved to Trash one at a time');

      const after = await fetchReport(adminSession, 'missing_file');
      expect(after.status).toBe(200);
      const { items } = after.body as IntegrityReportResponseDto;
      expect(items).toEqual([expect.objectContaining({ assetId: memberAAsset.id })]);
      await expect(utils.getAssetInfo(memberA.accessToken, memberAAsset.id)).resolves.toEqual(
        expect.objectContaining({ isTrashed: false }),
      );

      // FL-2468: another account's file is locked against Delete, while Remove from list still works
      const single = await removeReport(adminSession, items[0].id);
      expect(single.status).toBe(403);
      await expect(utils.getAssetInfo(memberA.accessToken, memberAAsset.id)).resolves.toEqual(
        expect.objectContaining({ isTrashed: false }),
      );
      const dismissed = await request(app)
        .post(`/admin/integrity/report/${items[0].id}/dismiss`)
        .set(bearer(adminSession));
      expect(dismissed.status).toBe(200);
      await request(app)
        .delete('/assets')
        .set(bearer(memberA))
        .send({ ids: [memberAAsset.id] });
    });

    it('detects truncated files as checksum mismatches', { concurrent: false }, async () => {
      await utils.truncateFolder(`/data/upload/${adminSession.userId}`);
      await enqueueAndDrainIntegrity(adminSession.accessToken, ManualJobName.IntegrityChecksumMismatch);

      const res = await fetchSummary(adminSession);
      expect(res.status).toBe(200);
      expect(res.body).toEqual(expect.objectContaining({ checksum_mismatch: 1 }));
    });

    it('clears resolved checksum mismatch reports on refresh', { concurrent: false }, async () => {
      await enqueueAndDrainIntegrity(adminSession.accessToken, ManualJobName.IntegrityChecksumMismatchRefresh);

      const res = await fetchSummary(adminSession);
      expect(res.status).toBe(200);
      expect(res.body).toEqual(expect.objectContaining({ checksum_mismatch: 0 }));
    });

    it('refuses to trash every damaged photo at once', { concurrent: false }, async () => {
      await utils.truncateFolder(`/data/upload/${memberB.userId}`);
      await enqueueAndDrainIntegrity(adminSession.accessToken, ManualJobName.IntegrityChecksumMismatch);

      const before = await fetchSummary(adminSession);
      expect(before.status).toBe(200);
      expect(before.body).toEqual(expect.objectContaining({ checksum_mismatch: 1 }));

      const refused = await request(app)
        .post('/jobs')
        .set(bearer(adminSession))
        .send({ name: ManualJobName.IntegrityChecksumMismatchDeleteAll });
      expect(refused.status).toBe(400);
      expect(refused.body.message).toBe('Photos are moved to Trash one at a time');

      const after = await fetchReport(adminSession, 'checksum_mismatch');
      expect(after.status).toBe(200);
      const { items } = after.body as IntegrityReportResponseDto;
      expect(items).toEqual([expect.objectContaining({ assetId: memberBAsset.id })]);
      await expect(utils.getAssetInfo(memberB.accessToken, memberBAsset.id)).resolves.toEqual(
        expect.objectContaining({ isTrashed: false }),
      );

      // FL-2468: another account's file is locked against Delete, while Remove from list still works
      const single = await removeReport(adminSession, items[0].id);
      expect(single.status).toBe(403);
      await expect(utils.getAssetInfo(memberB.accessToken, memberBAsset.id)).resolves.toEqual(
        expect.objectContaining({ isTrashed: false }),
      );
      const dismissed = await request(app)
        .post(`/admin/integrity/report/${items[0].id}/dismiss`)
        .set(bearer(adminSession));
      expect(dismissed.status).toBe(200);
      await request(app)
        .delete('/assets')
        .set(bearer(memberB))
        .send({ ids: [memberBAsset.id] });
    });
  });

  describe('detailed report queries (GET /admin/integrity/report)', () => {
    it('lists untracked file report entries with null asset metadata', { concurrent: false }, async () => {
      const strayPath = `/data/upload/${adminSession.userId}/untracked1.png`;
      await utils.putTextFile('untracked', strayPath);
      await enqueueAndDrainIntegrity(adminSession.accessToken, ManualJobName.IntegrityUntrackedFiles);

      const res = await fetchReport(adminSession, 'untracked_file');
      expect(res.status).toBe(200);
      expect(res.body).toEqual({
        nextCursor: undefined,
        items: expect.arrayContaining([
          expect.objectContaining({
            id: expect.any(String),
            type: 'untracked_file',
            path: strayPath,
            assetId: null,
            fileAssetId: null,
            createdAt: expect.any(String),
            originalFileName: null,
            fileKind: 'photo',
            viewable: true,
          }),
        ]),
      });
    });

    it('lists missing file report entries linked to the affected asset', { concurrent: false }, async () => {
      await utils.deleteFolder(`/data/upload/${adminSession.userId}`);
      await enqueueAndDrainIntegrity(adminSession.accessToken, ManualJobName.IntegrityMissingFiles);

      const res = await fetchReport(adminSession, 'missing_file');
      expect(res.status).toBe(200);
      expect(res.body).toEqual({
        nextCursor: undefined,
        items: expect.arrayContaining([
          expect.objectContaining({
            id: expect.any(String),
            type: 'missing_file',
            path: expect.any(String),
            assetId: adminAsset.id,
            fileAssetId: null,
            createdAt: expect.any(String),
            originalFileName: expect.any(String),
            fileKind: 'photo',
            viewable: true,
          }),
        ]),
      });
    });

    it('lists checksum mismatch report entries linked to the affected asset', { concurrent: false }, async () => {
      await utils.truncateFolder(`/data/upload/${adminSession.userId}`);
      await enqueueAndDrainIntegrity(adminSession.accessToken, ManualJobName.IntegrityChecksumMismatch);

      const res = await fetchReport(adminSession, 'checksum_mismatch');
      expect(res.status).toBe(200);
      expect(res.body).toEqual({
        nextCursor: undefined,
        items: expect.arrayContaining([
          expect.objectContaining({
            id: expect.any(String),
            type: 'checksum_mismatch',
            path: expect.any(String),
            assetId: adminAsset.id,
            fileAssetId: null,
            createdAt: expect.any(String),
            originalFileName: expect.any(String),
            fileKind: 'photo',
            viewable: true,
          }),
        ]),
      });
    });
  });

  describe('deleting individual reports (DELETE /admin/integrity/report/:id)', () => {
    it('deletes a reported untracked file so subsequent scans omit it', { concurrent: false }, async () => {
      const strayPath = `/data/upload/${adminSession.userId}/untracked1.png`;
      await utils.putTextFile('untracked', strayPath);
      await enqueueAndDrainIntegrity(adminSession.accessToken, ManualJobName.IntegrityUntrackedFiles);

      const listed = await fetchReport(adminSession, 'untracked_file');
      expect(listed.status).toBe(200);
      const match = (listed.body as IntegrityReportResponseDto).items.find((row) => row.path === strayPath)!;

      const delRes = await removeReport(adminSession, match.id);
      expect(delRes.status).toBe(200);

      await enqueueAndDrainIntegrity(adminSession.accessToken, ManualJobName.IntegrityUntrackedFiles);
      const after = await fetchReport(adminSession, 'untracked_file');
      expect(after.status).toBe(200);
      expect((after.body as IntegrityReportResponseDto).items.map((row) => row.path)).not.toContain(strayPath);
    });

    it('deletes a missing-file report and its associated asset', { concurrent: false }, async () => {
      await utils.deleteFolder(`/data/upload/${adminSession.userId}`);
      await enqueueAndDrainIntegrity(adminSession.accessToken, ManualJobName.IntegrityMissingFiles);

      const listed = await fetchReport(adminSession, 'missing_file');
      expect(listed.status).toBe(200);
      expect(listed.body.items).toHaveLength(1);

      const delRes = await removeReport(adminSession, (listed.body as IntegrityReportResponseDto).items[0].id);
      expect(delRes.status).toBe(200);

      await enqueueAndDrainIntegrity(adminSession.accessToken, ManualJobName.IntegrityMissingFiles);
      const after = await fetchReport(adminSession, 'missing_file');
      expect(after.status).toBe(200);
      expect(after.body.items).toHaveLength(0);
    });

    it('deletes a checksum-mismatch report and its associated asset', { concurrent: false }, async () => {
      await utils.truncateFolder(`/data/upload/${adminSession.userId}`);
      await enqueueAndDrainIntegrity(adminSession.accessToken, ManualJobName.IntegrityChecksumMismatch);

      const listed = await fetchReport(adminSession, 'checksum_mismatch');
      expect(listed.status).toBe(200);
      expect(listed.body.items).toHaveLength(1);

      const delRes = await removeReport(adminSession, (listed.body as IntegrityReportResponseDto).items[0].id);
      expect(delRes.status).toBe(200);

      await enqueueAndDrainIntegrity(adminSession.accessToken, ManualJobName.IntegrityChecksumMismatch);
      const after = await fetchReport(adminSession, 'checksum_mismatch');
      expect(after.status).toBe(200);
      expect(after.body.items).toHaveLength(0);
    });
  });

  describe('report exports and file downloads', () => {
    it(
      'exports untracked file reports as CSV (GET /admin/integrity/report/:type/csv)',
      { concurrent: false },
      async () => {
        const strayPath = `/data/upload/${adminSession.userId}/untracked1.png`;
        await utils.putTextFile('untracked', strayPath);
        await enqueueAndDrainIntegrity(adminSession.accessToken, ManualJobName.IntegrityUntrackedFiles);

        const res = await request(app).get('/admin/integrity/report/untracked_file/csv').set(bearer(adminSession));

        expect(res.status).toBe(200);
        expect(res.headers['content-type']).toContain('text/csv');
        expect(res.headers['content-disposition']).toContain('.csv');
        expect(res.text).toContain('id,type,assetId,fileAssetId,originalFileName,path');
        expect(res.text).toContain('untracked_file,null,null,,');
        expect(res.text).toContain(strayPath);
      },
    );

    it(
      'downloads raw bytes of an untracked file report (GET /admin/integrity/report/:id/file)',
      { concurrent: false },
      async () => {
        const strayPath = `/data/upload/${adminSession.userId}/untracked1.png`;
        await utils.putTextFile('untracked-content', strayPath);
        await enqueueAndDrainIntegrity(adminSession.accessToken, ManualJobName.IntegrityUntrackedFiles);

        const listed = await fetchReport(adminSession, 'untracked_file');
        const match = (listed.body as IntegrityReportResponseDto).items.find((row) => row.path === strayPath)!;

        const download = await request(app)
          .get(`/admin/integrity/report/${match.id}/file`)
          .set(bearer(adminSession))
          .buffer(true);

        expect(download.status).toBe(200);
        expect(download.headers['content-type']).toContain('application/octet-stream');
        expect(download.body.toString()).toBe('untracked-content');
      },
    );
  });
});
