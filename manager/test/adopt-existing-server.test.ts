import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { Discovery, isExistingFrameleafServer } from '../src/discovery.js';
import type { Container, Docker } from '../src/docker.js';
import { Store } from '../src/store.js';
import { Operations } from '../src/operations.js';
import { operationNames, operationProgress, readable } from '../ui/src/presentation.js';
import { checkOrder, checkSummary } from '../ui/src/server-check.js';

const id = (ch: string) => ch.repeat(64);
const digest = (ch: string) => `sha256:${ch.repeat(64)}`;

function frameleafStack(mediaDir: string, externalDir: string): Container[] {
  return [
    {
      Id: id('a'),
      Name: '/frameleaf_server',
      Image: digest('1'),
      State: { Running: true },
      Config: {
        Image: 'ghcr.io/frameleaf/frameleaf-server:v1.3.8',
        Env: [
          'DB_HOSTNAME=database',
          'DB_USERNAME=frameleaf',
          'DB_DATABASE_NAME=frameleaf',
          'DB_PASSWORD=existing-secret-password-value',
          'TZ=America/Chicago',
        ],
        Labels: {
          'com.docker.compose.project': 'frameleaf',
          'com.docker.compose.service': 'frameleaf-server',
        },
        Entrypoint: null,
        Cmd: null,
      },
      HostConfig: {
        RestartPolicy: { Name: 'always', MaximumRetryCount: 0 },
        NetworkMode: 'frameleaf_default',
        PortBindings: { '2283/tcp': [{ HostIp: '0.0.0.0', HostPort: '2283' }] },
      },
      Mounts: [
        { Type: 'bind', Source: mediaDir, Destination: '/data', RW: true },
        { Type: 'bind', Source: externalDir, Destination: '/photos', RW: false },
        { Type: 'bind', Source: '/etc/localtime', Destination: '/etc/localtime', RW: false },
        { Type: 'volume', Name: 'frameleaf_studio-worker', Source: '/var/lib/docker/volumes/sw', Destination: '/run/frameleaf/studio-worker', RW: true },
      ],
      NetworkSettings: { Networks: { frameleaf_default: { IPAddress: '172.20.0.3', Aliases: ['frameleaf-server'] } } },
    },
    {
      Id: id('b'),
      Name: '/frameleaf_machine_learning',
      Image: digest('2'),
      State: { Running: true },
      Config: {
        Image: 'ghcr.io/frameleaf/frameleaf-machine-learning:v1.3.8',
        Env: [],
        Labels: {
          'com.docker.compose.project': 'frameleaf',
          'com.docker.compose.service': 'frameleaf-machine-learning',
        },
        Entrypoint: null,
        Cmd: null,
      },
      HostConfig: { RestartPolicy: { Name: 'always', MaximumRetryCount: 0 }, NetworkMode: 'frameleaf_default', PortBindings: {} },
      Mounts: [],
      NetworkSettings: { Networks: { frameleaf_default: { IPAddress: '172.20.0.4', Aliases: ['frameleaf-machine-learning'] } } },
    },
    {
      Id: id('c'),
      Name: '/frameleaf-lan-discovery-1',
      Image: digest('1'),
      State: { Running: true },
      Config: {
        Image: 'ghcr.io/frameleaf/frameleaf-server:v1.3.8',
        Env: ['FRAMELEAF_DISCOVERY_URL=http://127.0.0.1:2283'],
        Labels: {
          'com.docker.compose.project': 'frameleaf',
          'com.docker.compose.service': 'frameleaf-lan-discovery',
        },
        Entrypoint: ['node', '/usr/src/app/server/bin/frameleaf-lan-discovery.mjs'],
        Cmd: null,
      },
      HostConfig: { RestartPolicy: { Name: 'always', MaximumRetryCount: 0 }, NetworkMode: 'host', PortBindings: {} },
      Mounts: [],
      NetworkSettings: { Networks: { host: { IPAddress: '' } } },
    },
    {
      Id: id('d'),
      Name: '/frameleaf_postgres',
      Image: digest('3'),
      State: { Running: true },
      Config: {
        Image: 'ghcr.io/frameleaf/frameleaf-postgres:19.0-pgvector0.8.7',
        Env: [],
        Labels: {
          'com.docker.compose.project': 'frameleaf',
          'com.docker.compose.service': 'database',
        },
        Entrypoint: null,
        Cmd: null,
      },
      HostConfig: { RestartPolicy: { Name: 'always', MaximumRetryCount: 0 }, NetworkMode: 'frameleaf_default', PortBindings: {} },
      Mounts: [{ Type: 'bind', Source: '/var/lib/existing-pg', Destination: '/var/lib/postgresql', RW: true }],
      NetworkSettings: { Networks: { frameleaf_default: { IPAddress: '172.20.0.2', Aliases: ['database'] } } },
    },
  ];
}

test('Discovery detects unmanaged Docker Frameleaf servers and excludes managed and LAN-discovery containers', async () => {
  const root = await mkdtemp(join(tmpdir(), 'frameleaf-adopt-disc-'));
  try {
    const media = join(root, 'media'),
      external = join(root, 'external');
    await mkdir(media);
    await mkdir(external);
    const stack = frameleafStack(media, external);
    const managed: Container = {
      ...structuredClone(stack[0]),
      Id: id('e'),
      Name: '/managed_frameleaf',
      Config: {
        ...structuredClone(stack[0].Config),
        Labels: { ...stack[0].Config.Labels, 'app.frameleaf.manager': 'abcdef123456' },
      },
    };
    assert.equal(isExistingFrameleafServer(stack[0]), true);
    assert.equal(isExistingFrameleafServer(stack[1]), false);
    assert.equal(isExistingFrameleafServer(stack[2]), false);
    assert.equal(isExistingFrameleafServer(stack[3]), false);
    assert.equal(isExistingFrameleafServer(managed), false);

    const docker = {
      inventory: async () => [...stack, managed],
      sql: async () =>
        JSON.stringify({
          postgres: { version: '19.0', major: 19, identity: '12345:frameleaf', extensions: [{ name: 'vector', version: '0.8.7' }] },
          summary: { users: 2, assets: 150, albums: 4, databaseBytes: 64 * 1024 * 1024 },
          settings: { server: { externalDomain: '' } },
          noodle: false,
          paths: ['/photos'],
        }),
      node: async () => 'v1.3.8',
    } as unknown as Docker;

    const result = await new Discovery(docker).list();
    assert.deepEqual(result.sources, []);
    assert.deepEqual(result.refused, []);
    assert.equal(result.existingServers.length, 1);
    const found = result.existingServers[0];
    assert.equal(found.product, 'Frameleaf');
    assert.equal(found.version, 'v1.3.8');
    assert.equal(found.port, 2283);
    assert.equal(found.ml, true);
    assert.deepEqual(found.workers.sort(), [id('a'), id('b'), id('c')].sort());
    assert.deepEqual(found.mounts, [
      { type: 'bind', source: media, target: '/data', readOnly: false },
      { type: 'bind', source: external, target: '/photos', readOnly: true },
    ]);
    assert.deepEqual(found.unsupportedSettings, []);
    assert.equal(found.database.name, 'frameleaf');
    assert.equal(found.database.user, 'frameleaf');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('Operations review, adopt cutover, canonical checkpoint, and pre-takeover recovery', async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'frameleaf-adopt-ops-')));
  const prevBackup = process.env.MANAGER_BACKUP_ROOT;
  try {
    const stateDir = join(root, 'state');
    const mediaDir = join(root, 'media');
    const externalDir = join(root, 'external');
    const dbRoot = join(root, 'databases');
    const backupDir = join(root, 'backups');
    const releaseDir = join(root, 'release-1.3.8');
    for (const dir of [stateDir, mediaDir, externalDir, dbRoot, backupDir, releaseDir]) await mkdir(dir, { recursive: true });
    process.env.MANAGER_BACKUP_ROOT = backupDir;
    await writeFile(
      join(releaseDir, 'docker-compose.yml'),
      `services:\n  database:\n    image: ghcr.io/frameleaf/frameleaf-postgres:19.0-pgvector0.8.7\n  frameleaf-server:\n    image: ghcr.io/frameleaf/frameleaf-server:v1.3.8\n    healthcheck:\n      test: ["CMD", "true"]\n  frameleaf-machine-learning:\n    image: ghcr.io/frameleaf/frameleaf-machine-learning:v1.3.8\n`,
    );

    const containers = frameleafStack(mediaDir, externalDir);
    let targetDbRestored = false;
    let managedDbPath = '';
    let managedId = '';
    const checkpointFormats: string[] = [];
    const composeCalls: { action: string; services: string[] }[] = [];

    const store = new Store(stateDir);
    const docker = {
      inventory: async () => structuredClone(containers),
      compatibility: async () => ({
        platform: 'linux/amd64',
        version: '27.0.0',
        compose: '2.29.0',
        dataRoot: '/var/lib/docker',
        memory: 16 * 1024 ** 3,
        processors: 4,
      }),
      sql: async (db: { container: string }, statement: string) => {
        if (statement.includes('pg_control_system')) {
          return JSON.stringify({
            postgres: { version: '19.0', major: 19, identity: '12345:frameleaf', extensions: [] },
            summary: { users: 2, assets: 150, albums: 4, databaseBytes: 16 * 1024 * 1024 },
            settings: null,
            noodle: false,
            paths: ['/photos'],
          });
        }
        if (statement.includes('information_schema.tables')) return targetDbRestored ? '5' : '0';
        if (statement.includes('public.asset')) return JSON.stringify({ users: 2, assets: 150, albums: 4 });
        return '';
      },
      node: async () => 'v1.3.8',
      pull: async () => {},
      restartPolicy: async (cid: string, policy: string) => {
        const c = containers.find((item) => item.Id === cid);
        if (c) c.HostConfig.RestartPolicy.Name = policy;
      },
      stop: async (cid: string) => {
        const c = containers.find((item) => item.Id === cid);
        if (c) c.State.Running = false;
      },
      start: async (cid: string) => {
        const c = containers.find((item) => item.Id === cid);
        if (c) c.State.Running = true;
      },
      dump: async (_db: unknown, dest: string) => {
        await writeFile(dest, 'PGDMP-fixture');
      },
      verifyDump: async () => {},
      restore: async () => {
        targetDbRestored = true;
      },
      compose: async (_dir: string, project: string, action: string, services: string[] = []) => {
        composeCalls.push({ action, services });
        if (action === 'up' && services.includes('database') && !containers.some((c) => c.Config.Labels['app.frameleaf.manager'] === managedId && c.Config.Labels['com.docker.compose.service'] === 'database')) {
          containers.push({
            Id: id('f'),
            Name: `/${project}-database-1`,
            Image: digest('9'),
            State: { Running: true },
            Config: {
              Image: `ghcr.io/frameleaf/frameleaf-postgres:19.0-pgvector0.8.7@${digest('9')}`,
              Env: [],
              Labels: { 'app.frameleaf.manager': managedId, 'com.docker.compose.service': 'database', 'com.docker.compose.project': project },
              Entrypoint: null,
              Cmd: null,
            },
            HostConfig: { RestartPolicy: { Name: 'unless-stopped', MaximumRetryCount: 0 }, NetworkMode: `${project}_default`, PortBindings: {} },
            Mounts: [{ Type: 'bind', Source: managedDbPath, Destination: '/var/lib/postgresql', RW: true }],
            NetworkSettings: { Networks: { [`${project}_default`]: { IPAddress: '172.21.0.2' } } },
          });
        }
      },
    } as unknown as Docker;

    const releases = {
      acquire: async (tag: string) => ({
        directory: releaseDir,
        nas: {
          schemaVersion: 3,
          tag,
          sourceCommit: 'a'.repeat(40),
          buildRun: 'https://github.com/Frameleaf/frameleaf-app/actions/runs/1',
          images: {
            server: `ghcr.io/frameleaf/frameleaf-server@${digest('7')}`,
            machineLearning: `ghcr.io/frameleaf/frameleaf-machine-learning@${digest('8')}`,
            machineLearningVariants: {},
            postgres: `ghcr.io/frameleaf/frameleaf-postgres:19.0-pgvector0.8.7@${digest('9')}`,
          },
          platforms: ['linux/amd64', 'linux/arm64'],
          minimumVersions: { synologyDsm: '7.2', truenas: '24', unraid: '6.12' },
        },
      }),
      eligible: async () => {},
      verify: async (_dir: string, tag: string) => releases.acquire(tag),
    };
    const backups = {
      initialize: async () => {},
      snapshot: async (checkpointDir: string) => {
        const recovery = JSON.parse(await readFile(join(checkpointDir, 'recovery.json'), 'utf8'));
        checkpointFormats.push(recovery.databaseFormat);
        // Older Managers refuse a recovery point that names the HTTPS port Manager picked.
        assert.equal('httpsPort' in recovery.installation, false);
        return 'b'.repeat(64);
      },
    };
    const databaseStorage = {
      validate: async (path: string) => ({ root: path, path }),
      allocate: async (base: string, suffix: string) => {
        managedId = suffix;
        managedDbPath = join(base, `frameleaf-${suffix}-postgres-1`);
        await mkdir(managedDbPath, { recursive: true });
        return managedDbPath;
      },
      verify: async () => {},
    };

    const operations = new Operations(
      store,
      docker,
      releases as never,
      { ...backups, status: async () => ({ configured: false, unlocked: false }) } as never,
      [mediaDir, externalDir],
      databaseStorage as never,
    );
    operations.probes = {
      dockerFree: async () => 50 * 1024 ** 3,
      reaches: async () => true,
      dockermanMapped: async () => false,
      hostFreePorts: async (ports: number[]) => ports,
      memory: () => 16 * 1024 ** 3,
    };

    const discovered = await operations.discover();
    assert.equal(discovered.existingServers.length, 1);
    const serverId = discovered.existingServers[0].id;

    // Using kind='import' on an existing Frameleaf server is refused.
    await assert.rejects(
      operations.review({
        kind: 'import',
        tag: 'frameleaf-v1.3.8',
        sourceId: serverId,
        databaseRoot: dbRoot,
        port: 2283,
        ml: true,
        lifecycle: 'docker-only',
      }),
      /use_adopt_for_frameleaf_server/,
    );

    // Downgrading below the running server version is blocked by the release check.
    const older = await operations.review({
      kind: 'adopt',
      tag: 'frameleaf-v1.3.7',
      sourceId: serverId,
      databaseRoot: dbRoot,
      port: 2283,
      ml: true,
      lifecycle: 'docker-only',
    });
    assert.equal(older.ready, false);
    assert.equal(
      older.checks.find((c) => c.id === 'release')?.code,
      'adopt_release_older_than_server',
      `Unexpected checks: ${JSON.stringify(older.checks)}`,
    );

    // Valid review passes all checks and allows reusing port 2283.
    const reviewed = await operations.review({
      kind: 'adopt',
      name: 'Existing NAS Library',
      tag: 'frameleaf-v1.3.8',
      sourceId: serverId,
      databaseRoot: dbRoot,
      port: 2283,
      ml: true,
      lifecycle: 'docker-only',
    });
    assert.equal(reviewed.ready, true);
    if (!reviewed.ready) throw new Error('expected ready review');

    const op = operations.start(reviewed.id, '11111111-1111-4111-8111-111111111111');
    // Up to 30 s: rendering asks the real `docker info`, which takes seconds on a cold CI runner.
    for (let i = 0; i < 1500; i++) {
      const current = operations.history().find((item) => item.id === op.id)!;
      if (current.state !== 'running') break;
      await new Promise((r) => setTimeout(r, 20));
    }
    const done = operations.history().find((item) => item.id === op.id)!;
    assert.equal(done.state, 'complete', `Adopt failed: ${done.error} (${done.detail})`);
    assert.equal(done.kind, 'adopt');
    assert.deepEqual(done.completed, [
      'preflight',
      'download-images',
      'configure',
      'review-source',
      'fence-source',
      'start-database',
      'copy-current-database',
      'restore-new-database',
      'database-backup',
      'retire-source-services',
      'start-frameleaf',
    ]);
    const installed = operations.installation()!;
    assert.equal(installed.origin, 'new_library');
    assert.equal(installed.name, 'Existing NAS Library');
    assert.equal(installed.port, 2283);
    assert.equal(installed.ml, true);
    assert.deepEqual(installed.mounts, [
      { type: 'bind', source: mediaDir, target: '/data', readOnly: false },
      { type: 'bind', source: externalDir, target: '/photos', readOnly: true },
    ]);
    assert.ok(store.get('onboarding-finished'), 'Adopted server skips first-run onboarding');
    assert.deepEqual(checkpointFormats, ['frameleaf-canonical']);
    // Original unmanaged containers are stopped with restart=no, never deleted.
    for (const orig of [id('a'), id('b'), id('c'), id('d')]) {
      const c = containers.find((item) => item.Id === orig)!;
      assert.equal(c.State.Running, false);
      assert.equal(c.HostConfig.RestartPolicy.Name, 'no');
    }
    assert.ok(composeCalls.some((call) => call.action === 'up' && call.services.length === 0));
    store.close();
  } finally {
    if (prevBackup === undefined) delete process.env.MANAGER_BACKUP_ROOT;
    else process.env.MANAGER_BACKUP_ROOT = prevBackup;
    await rm(root, { recursive: true, force: true });
  }
});

test('failed adopt before server start can recover original containers safely', async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'frameleaf-adopt-recover-')));
  const prevBackup = process.env.MANAGER_BACKUP_ROOT;
  try {
    const stateDir = join(root, 'state');
    const mediaDir = join(root, 'media');
    const externalDir = join(root, 'external');
    const dbRoot = join(root, 'databases');
    const backupDir = join(root, 'backups');
    const releaseDir = join(root, 'release-1.3.8');
    for (const dir of [stateDir, mediaDir, externalDir, dbRoot, backupDir, releaseDir]) await mkdir(dir, { recursive: true });
    process.env.MANAGER_BACKUP_ROOT = backupDir;
    await writeFile(
      join(releaseDir, 'docker-compose.yml'),
      `services:\n  database:\n    image: ghcr.io/frameleaf/frameleaf-postgres:19.0-pgvector0.8.7\n  frameleaf-server:\n    image: ghcr.io/frameleaf/frameleaf-server:v1.3.8\n    healthcheck:\n      test: ["CMD", "true"]\n  frameleaf-machine-learning:\n    image: ghcr.io/frameleaf/frameleaf-machine-learning:v1.3.8\n`,
    );
    const containers = frameleafStack(mediaDir, externalDir);
    let managedId = '';
    let managedDbPath = '';
    const store = new Store(stateDir);
    const docker = {
      inventory: async () => structuredClone(containers),
      compatibility: async () => ({ platform: 'linux/amd64', version: '27.0.0', compose: '2.29.0', dataRoot: '/var/lib/docker', memory: 16 * 1024 ** 3, processors: 4 }),
      sql: async (_db: unknown, statement: string) => {
        if (statement.includes('pg_control_system')) {
          return JSON.stringify({
            postgres: { version: '19.0', major: 19, identity: '12345:frameleaf', extensions: [] },
            summary: { users: 1, assets: 10, albums: 1, databaseBytes: 1024 * 1024 },
            settings: null,
            noodle: false,
            paths: ['/photos'],
          });
        }
        if (statement.includes('information_schema.tables')) return '0';
        if (statement.includes('public.asset')) return JSON.stringify({ users: 1, assets: 10, albums: 1 });
        return '';
      },
      node: async () => 'v1.3.8',
      pull: async () => {},
      restartPolicy: async (cid: string, policy: string) => {
        const c = containers.find((item) => item.Id === cid);
        if (c) c.HostConfig.RestartPolicy.Name = policy;
      },
      stop: async (cid: string) => {
        const c = containers.find((item) => item.Id === cid);
        if (c) c.State.Running = false;
      },
      start: async (cid: string) => {
        const c = containers.find((item) => item.Id === cid);
        if (c) c.State.Running = true;
      },
      dump: async (_db: unknown, dest: string) => { await writeFile(dest, 'PGDMP-fixture'); },
      verifyDump: async () => {},
      restore: async () => { throw new Error('simulated pg_restore failure'); },
      compose: async (_dir: string, project: string, action: string, services: string[] = []) => {
        if (action === 'up' && services.includes('database')) {
          containers.push({
            Id: id('f'),
            Name: `/${project}-database-1`,
            Image: digest('9'),
            State: { Running: true },
            Config: { Image: `ghcr.io/frameleaf/frameleaf-postgres:19.0-pgvector0.8.7@${digest('9')}`, Env: [], Labels: { 'app.frameleaf.manager': managedId, 'com.docker.compose.service': 'database', 'com.docker.compose.project': project }, Entrypoint: null, Cmd: null },
            HostConfig: { RestartPolicy: { Name: 'unless-stopped', MaximumRetryCount: 0 }, NetworkMode: `${project}_default`, PortBindings: {} },
            Mounts: [{ Type: 'bind', Source: managedDbPath, Destination: '/var/lib/postgresql', RW: true }],
            NetworkSettings: { Networks: { [`${project}_default`]: { IPAddress: '172.21.0.2' } } },
          });
        }
      },
    } as unknown as Docker;
    const releases = {
      acquire: async (tag: string) => ({
        directory: releaseDir,
        nas: {
          schemaVersion: 3, tag, sourceCommit: 'a'.repeat(40), buildRun: 'https://github.com/Frameleaf/frameleaf-app/actions/runs/1',
          images: { server: `ghcr.io/frameleaf/frameleaf-server@${digest('7')}`, machineLearning: `ghcr.io/frameleaf/frameleaf-machine-learning@${digest('8')}`, machineLearningVariants: {}, postgres: `ghcr.io/frameleaf/frameleaf-postgres:19.0-pgvector0.8.7@${digest('9')}` },
          platforms: ['linux/amd64', 'linux/arm64'], minimumVersions: { synologyDsm: '7.2', truenas: '24', unraid: '6.12' },
        },
      }),
      eligible: async () => {},
      verify: async (_dir: string, tag: string) => releases.acquire(tag),
    };
    const databaseStorage = {
      validate: async (path: string) => ({ root: path, path }),
      allocate: async (base: string, suffix: string) => {
        managedId = suffix;
        managedDbPath = join(base, `frameleaf-${suffix}-postgres-1`);
        await mkdir(managedDbPath, { recursive: true });
        return managedDbPath;
      },
      verify: async () => {},
    };
    const operations = new Operations(
      store,
      docker,
      releases as never,
      { initialize: async () => {}, snapshot: async () => 'b'.repeat(64), status: async () => ({ configured: false, unlocked: false }) } as never,
      [mediaDir, externalDir],
      databaseStorage as never,
    );
    operations.probes = {
      dockerFree: async () => 50 * 1024 ** 3,
      reaches: async () => true,
      dockermanMapped: async () => false,
      memory: () => 16 * 1024 ** 3,
    };
    const discovered = await operations.discover();
    const reviewed = await operations.review({
      kind: 'adopt', name: 'Recoverable', tag: 'frameleaf-v1.3.8', sourceId: discovered.existingServers[0].id, databaseRoot: dbRoot, port: 2283, ml: true, lifecycle: 'docker-only',
    });
    assert.equal(reviewed.ready, true);
    if (!reviewed.ready) throw new Error('expected ready');
    const op = operations.start(reviewed.id, '22222222-2222-4222-8222-222222222222');
    for (let i = 0; i < 1500; i++) {
      if (operations.history().find((item) => item.id === op.id)!.state !== 'running') break;
      await new Promise((r) => setTimeout(r, 20));
    }
    const failed = operations.history().find((item) => item.id === op.id)!;
    assert.equal(failed.state, 'failed');
    assert.equal(failed.step, 'restore-new-database');
    await operations.recover(op.id);
    assert.equal(operations.installation(), null);
    for (const orig of [id('a'), id('b'), id('c')]) {
      assert.equal(containers.find((item) => item.Id === orig)!.HostConfig.RestartPolicy.Name, 'always');
    }
    assert.equal(containers.find((item) => item.Id === id('d'))!.State.Running, true);
    store.close();
  } finally {
    if (prevBackup === undefined) delete process.env.MANAGER_BACKUP_ROOT;
    else process.env.MANAGER_BACKUP_ROOT = prevBackup;
    await rm(root, { recursive: true, force: true });
  }
});

test('UI presentation and server-check support the adopt flow', () => {
  assert.equal(operationNames.adopt, 'Adding your Frameleaf server');
  const progress = operationProgress({
    kind: 'adopt',
    state: 'running',
    step: 'restore-new-database',
    completed: ['preflight', 'download-images', 'configure', 'review-source', 'fence-source', 'start-database', 'copy-current-database'],
    error: null,
  });
  assert.equal(progress.steps.length, 11);
  assert.equal(progress.steps.find((s) => s.id === 'restore-new-database')?.state, 'running');
  assert.match(readable('adopt_release_older_than_server'), /matches or is newer/);
  assert.deepEqual(checkOrder('adopt', false, 'linux'), checkOrder('import', false, 'linux'));
  assert.match(checkSummary([{ id: 'release', label: 'Release', status: 'problem' }], 'adopt').title, /before adding this server/);
});
