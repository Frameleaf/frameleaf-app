import { BadRequestException, ConflictException } from '@nestjs/common';
import { sql } from 'kysely';
import { randomUUID } from 'node:crypto';
import { Writable } from 'node:stream';
import type { AuthDto } from 'src/dtos/auth.dto.js';
import { FrameleafLibrarySetupController } from 'src/controllers/frameleaf-library-setup.controller.js';
import { JobName, QueueName, SyncEntityType } from 'src/enum.js';
import {
  IMPORT_DERIVED_RUN_KIND,
  IMPORT_DERIVED_RUN_STAGES,
  importDerivedRunId,
  insertRunJobs,
} from 'src/immich-import/derived-work.js';
import { JobRepository } from 'src/repositories/job.repository.js';
import { LoggingRepository } from 'src/repositories/logging.repository.js';
import { SessionRepository } from 'src/repositories/session.repository.js';
import { SyncCheckpointRepository } from 'src/repositories/sync-checkpoint.repository.js';
import { SyncRepository } from 'src/repositories/sync.repository.js';
import { FrameleafLibrarySetupService } from 'src/services/frameleaf-library-setup.service.js';
import { SyncService } from 'src/services/sync.service.js';
import { newMediumService } from 'test/medium.factory.js';
import { getKyselyDB } from 'test/utils.js';

it('starts the retained import regeneration during first setup once ready, resumes the same run and reports background errors', async () => {
  const db = await getKyselyDB('fl333_manager_regeneration');
  const previous = {
    installation: process.env.FRAMELEAF_MANAGER_INSTALLATION,
    origin: process.env.FRAMELEAF_MANAGER_ORIGIN,
    ml: process.env.FRAMELEAF_MANAGER_ML_ENABLED,
  };
  const installation = '333333334444';
  const key = `frameleaf-manager-library-setup:${installation}`;
  const source = 'verified-source',
    configFingerprint = 'verified-config';
  const id = importDerivedRunId(source, configFingerprint);
  const stages = [...IMPORT_DERIVED_RUN_STAGES];
  const users = {
    hasAdmin: vi.fn().mockResolvedValue(false),
    getAdmin: vi.fn().mockResolvedValue({ id: randomUUID() }),
  };
  const config = {
    getAdminConfigWithRevision: vi.fn().mockResolvedValue({
      config: {
        machineLearning: { enabled: true, urls: [], clip: { enabled: true }, facialRecognition: { enabled: true } },
      },
      revision: 'first',
    }),
    updateAdminConfigWithRevision: vi.fn().mockResolvedValue({}),
  };
  const jobs = new JobRepository({} as never, {} as never, {} as never, { setContext: vi.fn() } as never, db);
  for (const jobName of stages)
    jobs['handlers'][jobName] = {
      jobName,
      queueName: 'manager-regeneration' as QueueName,
      handler: vi.fn(),
      label: 'synthetic',
    };
  const make = () =>
    new FrameleafLibrarySetupService(
      db,
      { getAll: vi.fn().mockResolvedValue([]) } as never,
      {} as never,
      Object.assign(jobs, {
        getJobCounts: vi.fn().mockResolvedValue({ active: 0, waiting: 0, delayed: 0, paused: 0, failed: 0 }),
      }),
      users as never,
      {} as never,
      {} as never,
      config as never,
      {} as never,
    );
  const run = async () =>
    (
      await sql<{ selection: { managerSetup: { startedAt: string | null } } }>`
    SELECT selection FROM job_run WHERE id=${id}::uuid`.execute(db)
    ).rows[0];
  const holds = async () =>
    (await sql<{ holds: unknown }>`SELECT selection->'holds' AS holds FROM job_run WHERE id=${id}::uuid`.execute(db))
      .rows[0].holds;
  const waiting = Object.fromEntries(
    [JobName.SmartSearch, JobName.AssetDetectFaces, JobName.PersonGenerateThumbnail, JobName.IdenticalFilesCheck].map(
      (stage) => [stage, 'setup'],
    ),
  );
  try {
    process.env.FRAMELEAF_MANAGER_INSTALLATION = installation;
    process.env.FRAMELEAF_MANAGER_ORIGIN = 'new_import';
    delete process.env.FRAMELEAF_MANAGER_ML_ENABLED;
    await sql`INSERT INTO frameleaf_immich_import(source_fingerprint,config_fingerprint,source_version,status)
      VALUES (${source},${configFingerprint},'frozen-fixture','verifying')`.execute(db);
    await sql`INSERT INTO job_queue(name) VALUES ('manager-regeneration')`.execute(db);
    const prepared = Object.fromEntries(stages.map((stage) => [stage, 'setup']));
    await sql`INSERT INTO job_run(id,kind,selection,"enumerationDone") VALUES (${id}::uuid,${IMPORT_DERIVED_RUN_KIND},
      ${JSON.stringify({ source, config: configFingerprint, holds: prepared, managerSetup: { installation, operationId: randomUUID(), preparedAt: null, startedAt: null } })}::text::jsonb,false)`.execute(
      db,
    );
    for (const name of stages)
      await insertRunJobs(
        db,
        id,
        { queue: 'manager-regeneration', name, data: {}, safeToRetry: true, sensitive: false, deadlineMs: 1000 },
        db.selectNoFrom(sql<string>`'asset'::text`.as('id')),
      );
    // A cancelled stage is never revived by setup.
    await sql`UPDATE job SET state='cancelled',"finishedAt"=now() WHERE name=${JobName.AssetGenerateThumbnails}`.execute(
      db,
    );
    const service = make();
    await service.begin();
    expect((await service.status()).regeneration).toMatchObject({
      runId: id,
      state: 'pending_first_setup',
      startedAt: null,
      reasons: ['settings_not_ready'],
    });
    expect(config.updateAdminConfigWithRevision).not.toHaveBeenCalled();
    process.env.FRAMELEAF_MANAGER_ML_ENABLED = 'invalid';
    await expect(service.begin()).rejects.toThrow('Invalid Manager processing choice');
    expect((await run()).selection.managerSetup.startedAt).toBeNull();
    process.env.FRAMELEAF_MANAGER_ML_ENABLED = 'false';
    await service.begin(); // Choice persisted; account and activated/prepared import still required.
    expect(config.updateAdminConfigWithRevision).toHaveBeenCalledTimes(1);
    expect((await run()).selection.managerSetup.startedAt).toBeNull();
    users.hasAdmin.mockResolvedValue(true);
    await service.begin();
    expect((await run()).selection.managerSetup.startedAt).toBeNull();
    await sql`UPDATE frameleaf_immich_import SET status='activated'`.execute(db);
    await service.begin(); // Activated, but its work is not prepared yet.
    expect((await run()).selection.managerSetup.startedAt).toBeNull();
    expect(await holds()).toEqual(prepared);
    await sql`UPDATE job_run SET "enumerationDone"=true,selection=jsonb_set(selection,'{managerSetup,preparedAt}',to_jsonb(now()::text)) WHERE id=${id}::uuid`.execute(
      db,
    );
    await sql`UPDATE job_run SET selection=jsonb_set(selection,'{managerSetup,installation}','"555555556666"'::jsonb) WHERE id=${id}::uuid`.execute(
      db,
    );
    await service.begin();
    expect((await run()).selection.managerSetup.startedAt).toBeNull();
    expect((await service.status()).regeneration).toMatchObject({
      state: 'needs_attention',
      reasons: ['import_not_prepared'],
    });
    await sql`UPDATE job_run SET selection=jsonb_set(selection,'{managerSetup,installation}',${JSON.stringify(installation)}::text::jsonb) WHERE id=${id}::uuid`.execute(
      db,
    );
    await Promise.all([service.begin(), make().begin()]);
    const startedAt = (await run()).selection.managerSetup.startedAt;
    expect(startedAt).toEqual(expect.any(String));
    // FL-1146: metadata (and thumbnails) start at once; the rest wait for the original-file check.
    expect(await holds()).toEqual(waiting);
    // FL-1146 setup bar: smart search and faces wait for the original-file check; pause holds every stage.
    const progress = await make().progress();
    expect(progress).toMatchObject({ active: true, paused: false, completedAt: null, people: 0, albums: 0 });
    expect(progress.stages.map(({ id, status }) => ({ id, status }))).toEqual([
      { id: 'check', status: 'running' },
      { id: 'thumbnails', status: 'running' },
      { id: 'search', status: 'waiting' },
    ]);
    const held = await make().setPaused(true);
    expect(held.paused).toBe(true);
    expect(await holds()).toEqual(Object.fromEntries(stages.map((stage) => [stage, 'paused'])));
    await make().setPaused(false);
    expect(await holds()).toEqual(waiting);
    await make().begin(true); // Restart/retry must not mint a run or revive cancellation.
    expect((await run()).selection.managerSetup.startedAt).toBe(startedAt);
    expect((await sql<{ count: number }>`SELECT count(*)::int AS count FROM job_run`.execute(db)).rows[0].count).toBe(
      1,
    );
    expect((await sql<{ count: number }>`SELECT count(*)::int AS count FROM job`.execute(db)).rows[0].count).toBe(
      stages.length,
    );
    expect(
      (await sql<{ state: string }>`SELECT state FROM job WHERE name=${JobName.AssetGenerateThumbnails}`.execute(db))
        .rows,
    ).toEqual([{ state: 'cancelled' }]);
    // Existing phone/setup completion is independent of this durable run's work.
    const revision = randomUUID(),
      sessionId = randomUUID();
    await sql`UPDATE system_metadata SET value=value || ${JSON.stringify({ phase: 'complete', revision })}::text::jsonb WHERE key=${key}`.execute(
      db,
    );
    await sql`INSERT INTO system_metadata(key,value) VALUES (${key + ':phone:' + sessionId},${JSON.stringify({ revision, tokenHash: 'fixture', finished: true })}::text::jsonb)`.execute(
      db,
    );
    // Everything else ran; one person thumbnail waits for its destination.
    await sql`UPDATE job SET state='completed',"finishedAt"=now() WHERE "runId"=${id}::uuid AND state='pending'`.execute(
      db,
    );
    await sql`UPDATE job_run SET selection=selection || '{"holds":{}}'::jsonb WHERE id=${id}::uuid`.execute(db);
    const jobId = randomUUID();
    await sql`INSERT INTO job(id,queue,name,data,"safeToRetry",sensitive,"deadlineMs","runId","itemKey","rootItemKey","dependencyReason")
      VALUES (${jobId}::uuid,'manager-regeneration',${JobName.PersonGenerateThumbnail},'{}',true,false,1000,${id}::uuid,
        'private-person','private-asset','destination-unavailable')`.execute(db);
    const pending = await make().status();
    expect(pending.canFinish).toBe(true);
    expect(pending.regeneration).toMatchObject({ runId: id, state: 'blocked', startedAt, blocked: 1 });
    await sql`UPDATE job SET state='failed',"finishedAt"=now() WHERE id=${jobId}::uuid`.execute(db);
    expect((await make().status()).regeneration).toMatchObject({
      runId: id,
      state: 'completed_with_errors',
      failed: 1,
    });
    const privateStatus = await make().status({ user: { isAdmin: false }, session: { id: sessionId } } as AuthDto);
    expect(privateStatus.regeneration).toBeNull();
    expect(privateStatus.canFinish).toBe(true);
    expect(JSON.stringify(pending.regeneration)).not.toMatch(
      /private-person|private-asset|verified-source|verified-config/,
    );
  } finally {
    for (const [name, value] of [
      ['FRAMELEAF_MANAGER_INSTALLATION', previous.installation],
      ['FRAMELEAF_MANAGER_ORIGIN', previous.origin],
      ['FRAMELEAF_MANAGER_ML_ENABLED', previous.ml],
    ]) {
      if (value === undefined) delete process.env[name!];
      else process.env[name!] = value;
    }
    await db.destroy();
  }
});

it('applies the initial machine learning choice once through normal settings and preserves restored settings', async () => {
  const db = await getKyselyDB('fl334_manager_settings');
  const previous = {
    installation: process.env.FRAMELEAF_MANAGER_INSTALLATION,
    origin: process.env.FRAMELEAF_MANAGER_ORIGIN,
    ml: process.env.FRAMELEAF_MANAGER_ML_ENABLED,
  };
  const saved = { machineLearning: { enabled: true, urls: ['http://previous:3003'] }, trash: { days: 17 } };
  const config = {
    getAdminConfigWithRevision: vi.fn().mockResolvedValue({ config: saved, revision: 'current' }),
    updateAdminConfigWithRevision: vi.fn().mockResolvedValue({}),
  };
  const service = new FrameleafLibrarySetupService(
    db,
    {} as never,
    {} as never,
    // starting setup records each queue's failed count as its baseline
    { getJobCounts: vi.fn().mockResolvedValue({ active: 0, waiting: 0, delayed: 0, paused: 0, failed: 0 }) } as never,
    { hasAdmin: vi.fn().mockResolvedValue(false) } as never,
    {} as never,
    {} as never,
    config as never,
    {} as never,
  );
  try {
    process.env.FRAMELEAF_MANAGER_INSTALLATION = 'aaaaaaaabbbb';
    process.env.FRAMELEAF_MANAGER_ORIGIN = 'new_library';
    process.env.FRAMELEAF_MANAGER_ML_ENABLED = 'false';
    await service.begin();
    await service.begin(); // Still waiting for an account; do not overwrite later administrator choices.
    expect((await service.status()).regeneration).toBeNull(); // A fresh installation has no import run to start.
    expect(config.updateAdminConfigWithRevision).toHaveBeenCalledExactlyOnceWith({
      config: {
        machineLearning: { enabled: false, urls: ['http://frameleaf-machine-learning:3003'] },
        trash: { days: 17 },
      },
      expectedRevision: 'current',
    });
    process.env.FRAMELEAF_MANAGER_INSTALLATION = 'ccccccccdddd';
    process.env.FRAMELEAF_MANAGER_ORIGIN = 'restored_library';
    await service.begin();
    expect(config.getAdminConfigWithRevision).toHaveBeenCalledTimes(1);
  } finally {
    for (const [key, value] of [
      ['FRAMELEAF_MANAGER_INSTALLATION', previous.installation],
      ['FRAMELEAF_MANAGER_ORIGIN', previous.origin],
      ['FRAMELEAF_MANAGER_ML_ENABLED', previous.ml],
    ]) {
      if (value === undefined) {
        delete process.env[key!];
      } else {
        process.env[key!] = value;
      }
    }
    await db.destroy();
  }
});

it('starts an import whose settings file already carries the processing choice', async () => {
  const db = await getKyselyDB('fl_manager_file_settings');
  const names = ['FRAMELEAF_MANAGER_INSTALLATION', 'FRAMELEAF_MANAGER_ORIGIN', 'FRAMELEAF_MANAGER_ML_ENABLED'];
  const legacy = ['IMMICH_CONFIG_FILE', 'FRAMELEAF_CONFIG_FILE'];
  const previous = Object.fromEntries([...names, ...legacy].map((name) => [name, process.env[name]]));
  const config = { getAdminConfigWithRevision: vi.fn(), updateAdminConfigWithRevision: vi.fn() };
  const service = new FrameleafLibrarySetupService(
    db,
    { getAll: vi.fn().mockResolvedValue([]) } as never,
    {} as never,
    { getJobCounts: vi.fn().mockResolvedValue({ active: 0, waiting: 0, delayed: 0, paused: 0, failed: 0 }) } as never,
    { hasAdmin: vi.fn().mockResolvedValue(true) } as never,
    {} as never,
    {} as never,
    config as never,
    {} as never,
  );
  const phase = async (installation: string) =>
    (
      await sql<{ value: { phase: string } }>`SELECT value FROM system_metadata
        WHERE key=${`frameleaf-manager-library-setup:${installation}`}`.execute(db)
    ).rows[0]?.value.phase;
  try {
    process.env.FRAMELEAF_MANAGER_ORIGIN = 'new_import';
    delete process.env.FRAMELEAF_MANAGER_ML_ENABLED;
    for (const name of legacy) delete process.env[name];
    process.env.FRAMELEAF_MANAGER_INSTALLATION = 'eeeeeeeeffff';
    await service.begin();
    expect(await phase('eeeeeeeeffff')).toBe('awaiting-account'); // database settings still wait for Manager's choice
    // Manager mounts the imported server's settings file under FRAMELEAF_CONFIG_FILE and sets no ML variable.
    process.env.FRAMELEAF_CONFIG_FILE = '/run/frameleaf/settings.json';
    process.env.FRAMELEAF_MANAGER_INSTALLATION = 'eeeeeeee0000';
    await service.begin();
    expect(await phase('eeeeeeee0000')).toBe('rescanning');
    expect(config.updateAdminConfigWithRevision).not.toHaveBeenCalled();
  } finally {
    for (const [name, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    await db.destroy();
  }
});

it('waits for a fresh full integrity scan when the existing operation is incremental or predates discovery', async () => {
  const db = await getKyselyDB('fl334_manager_full_scan');
  const { ctx } = newMediumService(SyncService, { database: db, real: [], mock: [LoggingRepository] });
  const previous = {
    installation: process.env.FRAMELEAF_MANAGER_INSTALLATION,
    origin: process.env.FRAMELEAF_MANAGER_ORIGIN,
    ml: process.env.FRAMELEAF_MANAGER_ML_ENABLED,
  };
  try {
    const { user } = await ctx.newUser();
    await ctx.newAsset({ ownerId: user.id });
    // Photos that survive only as untracked files in the upload folder still need the scan.
    const { user: filesOnly } = await ctx.newUser();
    process.env.FRAMELEAF_MANAGER_INSTALLATION = 'eeeeeeeeffff';
    process.env.FRAMELEAF_MANAGER_ORIGIN = 'new_library';
    delete process.env.FRAMELEAF_MANAGER_ML_ENABLED;
    const key = 'frameleaf-manager-library-setup:eeeeeeeeffff';
    const incremental = randomUUID(),
      oldFull = randomUUID(),
      freshFull = randomUUID();
    const mediaHealth = { startMissingScan: vi.fn().mockResolvedValue({ operationId: incremental }) };
    const service = new FrameleafLibrarySetupService(
      db,
      { getAll: vi.fn().mockResolvedValue([]) } as never,
      {} as never,
      { getJobCounts: vi.fn().mockResolvedValue({ active: 0, waiting: 0, delayed: 0, paused: 0, failed: 0 }) } as never,
      { hasAdmin: vi.fn().mockResolvedValue(true), getAdmin: vi.fn().mockResolvedValue(user) } as never,
      {} as never,
      mediaHealth as never,
      {} as never,
      {} as never,
    );
    await service.status(); // Persist the full-scan admission boundary after discovery.
    for (const [id, snapshot, createdAt] of [
      [incremental, { mode: 'scan', changedSince: new Date().toISOString() }, new Date()],
      [oldFull, { mode: 'scan' }, new Date(Date.now() - 60_000)],
    ] as const) {
      await sql`INSERT INTO media_operation (id, "ownerId", kind, destination, label, snapshot, settings, "createdAt")
        VALUES (${id}::uuid, ${user.id}::uuid, 'media_health', 'local', 'Fixture integrity scan',
        ${JSON.stringify(snapshot)}::text::jsonb, '{}'::jsonb, ${createdAt})`.execute(db);
    }
    await service.status();
    let state = await sql<{
      value: { health: Record<string, string> };
    }>`SELECT value FROM system_metadata WHERE key=${key}`.execute(db);
    expect(state.rows[0].value.health).toEqual({});
    mediaHealth.startMissingScan.mockResolvedValue({ operationId: oldFull });
    await service.status();
    state = await sql<{
      value: { health: Record<string, string> };
    }>`SELECT value FROM system_metadata WHERE key=${key}`.execute(db);
    expect(state.rows[0].value.health).toEqual({});
    await sql`INSERT INTO media_operation (id, "ownerId", kind, destination, label, snapshot, settings)
      VALUES (${freshFull}::uuid, ${user.id}::uuid, 'media_health', 'local', 'Fixture full scan', '{"mode":"scan"}'::jsonb, '{}'::jsonb)`.execute(
      db,
    );
    // A fresh full operation can be recovered after a lost queue acknowledgement.
    expect((await service.status()).phase).not.toBe('complete');
    state = await sql<{
      value: { health: Record<string, string> };
    }>`SELECT value FROM system_metadata WHERE key=${key}`.execute(db);
    expect(state.rows[0].value.health).toEqual({ [user.id]: freshFull });
    expect(mediaHealth.startMissingScan).toHaveBeenCalledWith({ user: { id: filesOnly.id } }, undefined, undefined);
    const owners = await sql<{
      value: { owners: string[] };
    }>`SELECT value FROM system_metadata WHERE key=${key}`.execute(db);
    expect(owners.rows[0].value.owners.sort()).toEqual([user.id, filesOnly.id].sort());
  } finally {
    for (const [key, value] of [
      ['FRAMELEAF_MANAGER_INSTALLATION', previous.installation],
      ['FRAMELEAF_MANAGER_ORIGIN', previous.origin],
      ['FRAMELEAF_MANAGER_ML_ENABLED', previous.ml],
    ]) {
      if (value === undefined) {
        delete process.env[key!];
      } else {
        process.env[key!] = value;
      }
    }
    await db.destroy();
  }
});

it('keeps the file check moving past libraries and accounts it cannot check, and never adopts a scan of chosen photos', async () => {
  const db = await getKyselyDB('fl_manager_unscannable');
  const { ctx } = newMediumService(SyncService, { database: db, real: [], mock: [LoggingRepository] });
  const names = ['FRAMELEAF_MANAGER_INSTALLATION', 'FRAMELEAF_MANAGER_ORIGIN', 'FRAMELEAF_MANAGER_ML_ENABLED'];
  const previous = Object.fromEntries(names.map((name) => [name, process.env[name]]));
  const key = 'frameleaf-manager-library-setup:ddddddddeeee';
  const state = async () =>
    (
      await sql<{
        value: { libraries: string[]; owners: string[]; health: Record<string, string> };
      }>`SELECT value FROM system_metadata WHERE key=${key}`.execute(db)
    ).rows[0].value;
  try {
    const { user } = await ctx.newUser();
    await ctx.newAsset({ ownerId: user.id });
    const { user: leaving } = await ctx.newUser();
    process.env.FRAMELEAF_MANAGER_INSTALLATION = 'ddddddddeeee';
    process.env.FRAMELEAF_MANAGER_ORIGIN = 'new_library';
    delete process.env.FRAMELEAF_MANAGER_ML_ENABLED;
    const { user: trashedOwner } = await ctx.newUser();
    await sql`UPDATE "user" SET "deletedAt"=now() WHERE id=${trashedOwner.id}::uuid`.execute(db);
    const [empty, trashed, removed] = [randomUUID(), randomUUID(), randomUUID()];
    const libraries = {
      getAll: vi.fn().mockResolvedValue([{ id: empty }, { id: trashed }, { id: removed }]),
      get: vi
        .fn()
        .mockImplementation((id: string) =>
          Promise.resolve(id === removed ? undefined : { id, ownerId: id === trashed ? trashedOwner.id : user.id }),
        ),
    };
    // What LibraryScanService.queue refuses on every try: a library with no import folder.
    const scans = { queue: vi.fn().mockRejectedValue(new BadRequestException('Add at least one import folder')) };
    const fresh = randomUUID();
    const mediaHealth = {
      startMissingScan: vi
        .fn()
        .mockImplementation(({ user: { id } }: AuthDto) =>
          id === user.id
            ? Promise.reject(new ConflictException('A scan of other photos is running'))
            : Promise.resolve({ operationId: fresh }),
        ),
    };
    const service = new FrameleafLibrarySetupService(
      db,
      libraries as never,
      scans as never,
      { getJobCounts: vi.fn().mockResolvedValue({ active: 0, waiting: 0, delayed: 0, paused: 0, failed: 0 }) } as never,
      { hasAdmin: vi.fn().mockResolvedValue(true), getAdmin: vi.fn().mockResolvedValue(user) } as never,
      {} as never,
      mediaHealth as never,
      {} as never,
      {} as never,
    );
    await service.status();
    expect((await state()).libraries).toEqual([]);
    expect(scans.queue).toHaveBeenCalledOnce(); // only the library with a live owner was asked to scan
    expect((await service.status()).phase).toBe('rescanning'); // the integrity check starts
    // Chosen photos, scanned after the check began, are no full check of the account.
    const chosen = randomUUID();
    await sql`INSERT INTO media_operation (id, "ownerId", kind, destination, label, snapshot, settings)
      VALUES (${chosen}::uuid, ${user.id}::uuid, 'media_health', 'local', 'Chosen photos',
      ${JSON.stringify({ mode: 'scan', assetIds: [randomUUID()] })}::text::jsonb, '{}'::jsonb)`.execute(db);
    await sql`INSERT INTO media_operation (id, "ownerId", kind, destination, label, snapshot, settings)
      VALUES (${fresh}::uuid, ${leaving.id}::uuid, 'media_health', 'local', 'Full scan', '{"mode":"scan"}'::jsonb, '{}'::jsonb)`.execute(
      db,
    );
    await service.status();
    expect((await state()).health).toEqual({ [leaving.id]: fresh });
    // The account removed mid-check takes its scan with it and is no longer waited on.
    await sql`DELETE FROM media_operation WHERE id=${fresh}::uuid`.execute(db);
    await sql`DELETE FROM "user" WHERE id=${leaving.id}::uuid`.execute(db);
    await service.status();
    expect((await state()).owners).toEqual([user.id]);
  } finally {
    for (const [name, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    await db.destroy();
  }
});

it('forgets the scans of deleted libraries and trashed owners, and a recorded scan that is not a full check', async () => {
  const db = await getKyselyDB('fl_manager_forget_scans');
  const { ctx } = newMediumService(SyncService, { database: db, real: [], mock: [LoggingRepository] });
  const names = ['FRAMELEAF_MANAGER_INSTALLATION', 'FRAMELEAF_MANAGER_ORIGIN', 'FRAMELEAF_MANAGER_ML_ENABLED'];
  const previous = Object.fromEntries(names.map((name) => [name, process.env[name]]));
  const key = 'frameleaf-manager-library-setup:dddddddd2222';
  const value = async () =>
    (
      await sql<{
        value: { phase: string; libraries: string[]; scans: Record<string, string>; health: Record<string, string> };
      }>`SELECT value FROM system_metadata WHERE key=${key}`.execute(db)
    ).rows[0].value;
  try {
    const { user } = await ctx.newUser();
    await ctx.newAsset({ ownerId: user.id });
    process.env.FRAMELEAF_MANAGER_INSTALLATION = 'dddddddd2222';
    process.env.FRAMELEAF_MANAGER_ORIGIN = 'new_library';
    delete process.env.FRAMELEAF_MANAGER_ML_ENABLED;
    const { user: lender } = await ctx.newUser();
    const [libraryId, lent, scan, lentScan, chosen, full] = Array.from({ length: 6 }, () => randomUUID());
    await sql`INSERT INTO media_operation (id, "ownerId", kind, destination, label, snapshot, settings)
      VALUES (${scan}::uuid, ${user.id}::uuid, 'library_scan', 'local', 'Library', '{}'::jsonb, '{}'::jsonb),
      (${lentScan}::uuid, ${user.id}::uuid, 'library_scan', 'local', 'Lent', '{}'::jsonb, '{}'::jsonb)`.execute(db);
    let deleted = false;
    const libraries = {
      getAll: vi.fn().mockResolvedValue([{ id: libraryId }, { id: lent }]),
      get: vi
        .fn()
        .mockImplementation((id: string) =>
          Promise.resolve(
            id === lent ? { id, ownerId: lender.id } : deleted ? undefined : { id: libraryId, ownerId: user.id },
          ),
        ),
    };
    const scans = {
      queue: vi
        .fn()
        .mockImplementation(({ id }: { id: string }) =>
          Promise.resolve({ operation: { id: id === lent ? lentScan : scan } }),
        ),
    };
    const mediaHealth = { startMissingScan: vi.fn().mockResolvedValue({ operationId: full }) };
    const service = new FrameleafLibrarySetupService(
      db,
      libraries as never,
      scans as never,
      { getJobCounts: vi.fn().mockResolvedValue({ active: 0, waiting: 0, delayed: 0, paused: 0, failed: 0 }) } as never,
      { hasAdmin: vi.fn().mockResolvedValue(true), getAdmin: vi.fn().mockResolvedValue(user) } as never,
      {} as never,
      mediaHealth as never,
      {} as never,
      {} as never,
    );
    await service.status();
    expect((await value()).scans).toEqual({ [libraryId]: scan, [lent]: lentScan });
    // Removing a library, or trashing its owner's account, stops its scan; setup carries on without either.
    deleted = true;
    await sql`UPDATE "user" SET "deletedAt"=now() WHERE id=${lender.id}::uuid`.execute(db);
    await sql`UPDATE media_operation SET status='cancelled' WHERE id=ANY(${[scan, lentScan]}::uuid[])`.execute(db);
    await service.status();
    expect(await value()).toMatchObject({ phase: 'rescanning', libraries: [], scans: {} });
    await service.status(); // the integrity check starts
    // A setup that adopted a scan of chosen photos (before they were told apart) starts a full check instead.
    await sql`INSERT INTO media_operation (id, "ownerId", kind, destination, label, snapshot, settings)
      VALUES (${chosen}::uuid, ${user.id}::uuid, 'media_health', 'local', 'Chosen photos',
      ${JSON.stringify({ mode: 'scan', assetIds: [randomUUID()] })}::text::jsonb, '{}'::jsonb),
      (${full}::uuid, ${user.id}::uuid, 'media_health', 'local', 'Full scan', '{"mode":"scan"}'::jsonb, '{}'::jsonb)`.execute(
      db,
    );
    await sql`UPDATE system_metadata SET value=jsonb_set(value, '{health}', ${JSON.stringify({ [user.id]: chosen })}::text::jsonb)
      WHERE key=${key}`.execute(db);
    await service.status();
    expect((await value()).health).toEqual({ [user.id]: full });
  } finally {
    for (const [name, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    await db.destroy();
  }
});

it('keeps a retried setup paused, and resuming it resumes the scans the earlier attempt held', async () => {
  const db = await getKyselyDB('fl_manager_retry_paused');
  const { ctx } = newMediumService(SyncService, { database: db, real: [], mock: [LoggingRepository] });
  const names = ['FRAMELEAF_MANAGER_INSTALLATION', 'FRAMELEAF_MANAGER_ORIGIN', 'FRAMELEAF_MANAGER_ML_ENABLED'];
  const previous = Object.fromEntries(names.map((name) => [name, process.env[name]]));
  const key = 'frameleaf-manager-library-setup:cccccccc1111';
  try {
    const { user } = await ctx.newUser();
    process.env.FRAMELEAF_MANAGER_INSTALLATION = 'cccccccc1111';
    process.env.FRAMELEAF_MANAGER_ORIGIN = 'new_library';
    delete process.env.FRAMELEAF_MANAGER_ML_ENABLED;
    const [libraryId, scan, check] = [randomUUID(), randomUUID(), randomUUID()];
    await sql`INSERT INTO media_operation (id, "ownerId", kind, destination, label, snapshot, settings)
      VALUES (${scan}::uuid, ${user.id}::uuid, 'library_scan', 'local', 'Library', '{}'::jsonb, '{}'::jsonb)`.execute(
      db,
    );
    await sql`INSERT INTO media_operation (id, "ownerId", kind, destination, label, snapshot, settings)
      VALUES (${check}::uuid, ${user.id}::uuid, 'media_health', 'local', 'Full scan', '{"mode":"scan"}'::jsonb, '{}'::jsonb)`.execute(
      db,
    );
    const operations = {
      resume: vi.fn().mockImplementation((id: string) => Promise.resolve({ id })),
      notifyCancellation: vi.fn(),
    };
    const service = new FrameleafLibrarySetupService(
      db,
      { getAll: vi.fn().mockResolvedValue([]) } as never,
      {} as never,
      { getJobCounts: vi.fn().mockResolvedValue({ active: 0, waiting: 0, delayed: 0, paused: 0, failed: 0 }) } as never,
      { hasAdmin: vi.fn().mockResolvedValue(true) } as never,
      {} as never,
      {} as never,
      {} as never,
      operations as never,
    );
    await service.begin();
    await sql`UPDATE system_metadata SET value=value || ${JSON.stringify({
      phase: 'needs-attention',
      paused: true,
      libraries: [libraryId],
      scans: { [libraryId]: scan },
      health: { [user.id]: check },
    })}::text::jsonb WHERE key=${key}`.execute(db);
    await service.begin(true);
    const value = async () =>
      (
        await sql<{ value: { phase: string; paused: boolean; scans: object } }>`SELECT value FROM system_metadata
          WHERE key=${key}`.execute(db)
      ).rows[0].value;
    // FL-1146: a retry keeps the owner's pause; it starts its own scans, forgetting the earlier ones.
    expect(await value()).toMatchObject({ phase: 'rescanning', paused: true, scans: {} });
    expect(operations.resume).not.toHaveBeenCalled();
    await service.setPaused(false);
    expect(operations.resume).toHaveBeenCalledWith(scan, user.id, expect.anything());
    expect(operations.resume).toHaveBeenCalledWith(check, user.id, expect.anything());
    expect(await value()).toMatchObject({ paused: false });
  } finally {
    for (const [name, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    await db.destroy();
  }
});

it('carries a retried file check on from where the stopped one got to', async () => {
  const db = await getKyselyDB('fl_manager_retry_resume_check');
  const { ctx } = newMediumService(SyncService, { database: db, real: [], mock: [LoggingRepository] });
  const names = ['FRAMELEAF_MANAGER_INSTALLATION', 'FRAMELEAF_MANAGER_ORIGIN', 'FRAMELEAF_MANAGER_ML_ENABLED'];
  const previous = Object.fromEntries(names.map((name) => [name, process.env[name]]));
  const key = 'frameleaf-manager-library-setup:eeeeeeee3333';
  const value = async () =>
    (
      await sql<{
        value: { phase: string; health: Record<string, string>; resumeHealth?: Record<string, string> };
      }>`SELECT value FROM system_metadata WHERE key=${key}`.execute(db)
    ).rows[0].value;
  try {
    const { user } = await ctx.newUser();
    const { asset } = await ctx.newAsset({ ownerId: user.id });
    process.env.FRAMELEAF_MANAGER_INSTALLATION = 'eeeeeeee3333';
    process.env.FRAMELEAF_MANAGER_ORIGIN = 'new_library';
    delete process.env.FRAMELEAF_MANAGER_ML_ENABLED;
    const [stopped, next] = [randomUUID(), randomUUID()];
    const checkpoint = { cursor: asset.id, total: 10, checked: 6, missing: 1, corrupt: 0, restored: false };
    await sql`INSERT INTO media_operation (id, "ownerId", kind, destination, label, snapshot, settings, status, result)
      VALUES (${stopped}::uuid, ${user.id}::uuid, 'media_health', 'local', 'Full scan', '{"mode":"scan"}'::jsonb,
        '{}'::jsonb, 'failed', ${JSON.stringify(checkpoint)}::text::jsonb)`.execute(db);
    const mediaHealth = {
      startMissingScan: vi.fn().mockImplementation(async () => {
        await sql`INSERT INTO media_operation (id, "ownerId", kind, destination, label, snapshot, settings)
          VALUES (${next}::uuid, ${user.id}::uuid, 'media_health', 'local', 'Full scan', '{"mode":"scan"}'::jsonb,
          '{}'::jsonb)`.execute(db);
        return { operationId: next };
      }),
    };
    const service = new FrameleafLibrarySetupService(
      db,
      { getAll: vi.fn().mockResolvedValue([]) } as never,
      {} as never,
      { getJobCounts: vi.fn().mockResolvedValue({ active: 0, waiting: 0, delayed: 0, paused: 0, failed: 0 }) } as never,
      { hasAdmin: vi.fn().mockResolvedValue(true), getAdmin: vi.fn().mockResolvedValue(user) } as never,
      {} as never,
      mediaHealth as never,
      {} as never,
      {} as never,
    );
    await service.begin();
    await sql`UPDATE system_metadata SET value=value || ${JSON.stringify({
      phase: 'needs-attention',
      health: { [user.id]: stopped },
    })}::text::jsonb WHERE key=${key}`.execute(db);
    await service.begin(true);
    expect(await value()).toMatchObject({ phase: 'rescanning', health: {}, resumeHealth: { [user.id]: stopped } });
    await service.status(); // discovery ends
    await service.status(); // the check starts again
    expect(mediaHealth.startMissingScan).toHaveBeenCalledWith({ user: { id: user.id } }, undefined, checkpoint);
    expect(await value()).toMatchObject({ health: { [user.id]: next }, resumeHealth: {} });

    // A photo added since a stopped check began, below its cursor, would be skipped: the whole check runs again.
    const late = randomUUID();
    const highest = { ...checkpoint, cursor: 'ffffffff-ffff-4fff-bfff-ffffffffffff' };
    // Stopped before this attempt began, as a real retry's predecessor is.
    await sql`INSERT INTO media_operation (id, "ownerId", kind, destination, label, snapshot, settings, status, result,
        "createdAt")
      VALUES (${late}::uuid, ${user.id}::uuid, 'media_health', 'local', 'Full scan', '{"mode":"scan"}'::jsonb,
        '{}'::jsonb, 'failed', ${JSON.stringify(highest)}::text::jsonb, now() - interval '1 hour')`.execute(db);
    await ctx.newAsset({ ownerId: user.id });
    await sql`DELETE FROM media_operation WHERE id=${next}::uuid`.execute(db);
    await sql`UPDATE system_metadata SET value=value || ${JSON.stringify({
      health: {},
      resumeHealth: { [user.id]: late },
    })}::text::jsonb WHERE key=${key}`.execute(db);
    mediaHealth.startMissingScan.mockClear();
    await service.status();
    expect(mediaHealth.startMissingScan).toHaveBeenCalledWith({ user: { id: user.id } }, undefined, undefined);
  } finally {
    for (const [name, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    await db.destroy();
  }
});

it('serializes setup, resumes from persisted intent and keeps device completion scoped to its session', async () => {
  const db = await getKyselyDB('fl334_manager_setup');
  const installation = 'abcdabcdabcd';
  const revision = '019b0000-0000-7000-8000-000000000001';
  const oldInstallation = process.env.FRAMELEAF_MANAGER_INSTALLATION;
  const oldOrigin = process.env.FRAMELEAF_MANAGER_ORIGIN;
  process.env.FRAMELEAF_MANAGER_INSTALLATION = installation;
  process.env.FRAMELEAF_MANAGER_ORIGIN = 'new_library';
  const session = randomUUID(),
    otherSession = randomUUID();
  const auth = { user: { id: randomUUID() }, session: { id: session } } as AuthDto;
  const other = { user: { id: randomUUID() }, session: { id: otherSession } } as AuthDto;
  const counts = { active: 0, waiting: 0, delayed: 0, paused: 0, failed: 3 };
  let acknowledged = false;
  let sidecarWaiting = 0;
  let thumbnailFailures = 0;
  const make = () =>
    new FrameleafLibrarySetupService(
      db,
      { getAll: vi.fn().mockResolvedValue([]) } as never,
      {} as never,
      {
        getJobCounts: (queue: QueueName) =>
          Promise.resolve({
            ...counts,
            failed: queue === QueueName.ThumbnailGeneration ? counts.failed + thumbnailFailures : counts.failed,
            waiting: queue === QueueName.Sidecar ? sidecarWaiting : 0,
          }),
      } as never,
      { hasAdmin: vi.fn().mockResolvedValue(true), getAdmin: vi.fn().mockResolvedValue({ id: auth.user.id }) } as never,
      {
        getNow: vi.fn().mockResolvedValue({ nowId: revision }),
        getAll: (id: string) =>
          Promise.resolve(
            id === session && acknowledged
              ? [{ type: SyncEntityType.SyncCompleteV1, ack: `${SyncEntityType.SyncCompleteV1}|${revision}` }]
              : [],
          ),
      } as never,
      {} as never,
      {} as never,
      {} as never,
    );
  try {
    const first = make(),
      second = make();
    await Promise.all([first.begin(), second.begin()]);
    const key = `frameleaf-manager-library-setup:${installation}`;
    const persisted = await sql<{ type: string; origin: string }>`SELECT jsonb_typeof(value) AS type,
      value->>'origin' AS origin FROM system_metadata WHERE key=${key}`.execute(db);
    expect(persisted.rows).toEqual([{ type: 'object', origin: 'new_library' }]);
    expect((await first.status(auth)).canFinish).toBe(false);
    // FL-1165: a thumbnail failing on a damaged original is listed, not a reason to stop setup
    thumbnailFailures = 40;
    expect((await first.status(auth)).phase).not.toBe('needs-attention');
    expect((await first.status(auth)).checkProblem).toBe(false);
    // FL-1265: a library scan or file check job failing is reported, never a stop; Retry checks again.
    counts.failed = 4;
    const reported = await first.status(auth);
    expect(reported.checkProblem).toBe(true);
    expect(reported.phase).not.toBe('needs-attention');
    await first.begin(true);
    // a retry starts over with today's failures as its baseline: the first poll commits the
    // integrity-scan admission again, the next one verifies
    expect((await first.status(auth)).phase).toBe('rescanning');
    expect((await first.status(auth)).phase).toBe('verifying');
    await sql`UPDATE system_metadata SET value=jsonb_set(value, '{quietSince}', to_jsonb(${Date.now() - 20_000}::bigint)) WHERE key=${key}`.execute(
      db,
    );
    sidecarWaiting = 1;
    expect((await first.status(auth)).phase).not.toBe('complete');
    sidecarWaiting = 0;
    await first.status(auth);
    await sql`UPDATE system_metadata SET value=jsonb_set(value, '{quietSince}', to_jsonb(${Date.now() - 20_000}::bigint)) WHERE key=${key}`.execute(
      db,
    );
    const statuses = await Promise.all([first.status(auth), second.status(other)]);
    expect(statuses.every((status) => status.phase === 'complete' && status.revision === revision)).toBe(true);
    expect(statuses.every((status) => !status.canFinish)).toBe(true);
    const receipt = await second.syncReceipt(auth, revision);
    await expect(first.finish(auth, revision, receipt, true)).rejects.toThrow('Finish syncing');
    acknowledged = true;
    await expect(first.finish(other, revision, receipt, true)).rejects.toThrow('Finish syncing');
    await expect(first.finish(auth, revision, 'f'.repeat(64), true)).rejects.toThrow('Finish syncing');
    await expect(first.finish(auth, revision, receipt, false)).rejects.toThrow('Finish syncing');
    expect((await first.finish(auth, revision, receipt, true)).canFinish).toBe(true);
    // A replacement service sees durable completion, while another account still has work to do.
    expect((await make().status(auth)).canFinish).toBe(true);
    expect((await make().status(other)).canFinish).toBe(false);
    expect((await make().status()).canFinish).toBe(true);
    const serialized = JSON.stringify(await make().status(other));
    expect(serialized).not.toContain(session);
    expect(serialized).not.toContain(receipt);
    // Replaying a catalog sync must not revoke an already completed phone.
    await first.syncReceipt(auth, revision);
    expect((await second.status(auth)).canFinish).toBe(true);
    // A restored installation cannot inherit another installation's setup or device receipts.
    process.env.FRAMELEAF_MANAGER_INSTALLATION = 'dcbaabcdabcd';
    expect((await make().status(auth)).canFinish).toBe(false);
    // Managed uploads require their durable integrity receipt even when every queue is idle.
    const pendingKey = 'frameleaf-manager-library-setup:dcbaabcdabcd';
    const { user: owner } = await newMediumService(SyncService, {
      database: db,
      real: [],
      mock: [LoggingRepository],
    }).ctx.newUser();
    // Its full check is admitted but has not finished.
    const pendingCheck = randomUUID();
    await sql`INSERT INTO media_operation (id, "ownerId", kind, destination, label, snapshot, settings)
      VALUES (${pendingCheck}::uuid, ${owner.id}::uuid, 'media_health', 'local', 'Full scan', '{"mode":"scan"}'::jsonb, '{}'::jsonb)`.execute(
      db,
    );
    await sql`UPDATE system_metadata SET value=value || ${JSON.stringify({ owners: [owner.id], health: { [owner.id]: pendingCheck }, quietSince: Date.now() - 20_000 })}::text::jsonb WHERE key=${pendingKey}`.execute(
      db,
    );
    expect((await make().status(auth)).phase).not.toBe('complete');
  } finally {
    if (oldInstallation === undefined) {
      delete process.env.FRAMELEAF_MANAGER_INSTALLATION;
    } else {
      process.env.FRAMELEAF_MANAGER_INSTALLATION = oldInstallation;
    }
    if (oldOrigin === undefined) {
      delete process.env.FRAMELEAF_MANAGER_ORIGIN;
    } else {
      process.env.FRAMELEAF_MANAGER_ORIGIN = oldOrigin;
    }
    await db.destroy();
  }
});

it('streams the supported setup protocol through the actual SyncService and only includes permitted assets', async () => {
  const db = await getKyselyDB('fl334_manager_sync');
  const { sut: sync, ctx } = newMediumService(SyncService, {
    database: db,
    real: [SessionRepository, SyncCheckpointRepository, SyncRepository],
    mock: [LoggingRepository],
  });
  Object.assign(sync, { pins: { get: vi.fn().mockResolvedValue({ pins: [], revision: null }) } });
  try {
    const { auth, user } = await ctx.newSyncAuthUser();
    const { user: anotherUser } = await ctx.newUser();
    const { asset: own } = await ctx.newAsset({ ownerId: user.id });
    const { asset: privateAsset } = await ctx.newAsset({ ownerId: anotherUser.id });
    const revision = (await ctx.get(SyncCheckpointRepository).getNow()).nowId;
    const setup = {
      status: vi.fn().mockResolvedValue({ phase: 'complete', revision }),
      syncReceipt: vi.fn().mockResolvedValue('receipt'),
    };
    let result = '';
    const response = Object.assign(
      new Writable({
        write(chunk, _encoding, done) {
          result += String(chunk);
          done();
        },
      }),
      { setHeader: vi.fn() },
    );
    await new FrameleafLibrarySetupController(setup as never, sync).warm(auth, {}, response as never);
    expect(result).toContain(own.id);
    expect(result).not.toContain(privateAsset.id);
    expect(result).toContain(SyncEntityType.SyncCompleteV1);
    expect(result).toContain('FrameleafSetupRevisionV1');
    expect(setup.syncReceipt).toHaveBeenCalledWith(auth, revision);
  } finally {
    await db.destroy();
  }
});
