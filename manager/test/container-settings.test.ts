import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { Store } from '../src/store.js';
import { Operations } from '../src/operations.js';
import { ServiceOverrides } from '../src/compose.js';
import type { Installation } from '../src/contracts.js';
import type { Docker } from '../src/docker.js';
import { containerText, parseContainerSettings } from '../ui/src/presentation.js';

// Changing the advanced container settings of an installed stack: journaled, re-rendered, cancellable.

// Rendering probes the host's GPU via `docker info` on x64 (up to 10 s on CI runners); keep the test off the host.
process.env.MANAGER_ML_ACCELERATION = 'cpu';

const image = 'ghcr.io/frameleaf/server@sha256:' + 'a'.repeat(64);
const installation = {
  id: 'a'.repeat(12),
  project: 'frameleaf-aaaaaaaaaaaa',
  release: 'frameleaf-v3.2.0-1',
  port: 2283,
  ml: true,
  origin: 'new_library',
  sourceId: null,
  mayHaveWrittenMedia: true,
  mounts: [{ type: 'bind', source: '/mnt/user/photos', target: '/data', readOnly: false }],
  databasePath: '/fixtures/db',
} as unknown as Installation;
const settled = async (store: Store) => {
  for (const deadline = Date.now() + 30_000; store.history()[0].state === 'running' && Date.now() < deadline; )
    await new Promise((resolve) => setTimeout(resolve, 5));
  return store.history()[0];
};

async function fixture() {
  const directory = await mkdtemp(join(tmpdir(), 'manager-container-settings-'));
  const bundle = join(directory, 'bundle');
  await mkdir(bundle);
  await writeFile(join(bundle, 'docker-compose.yml'), JSON.stringify({ services: { database: {}, 'frameleaf-server': {}, 'frameleaf-machine-learning': {} } }));
  const store = new Store(join(directory, 'state'));
  store.set('installation', installation);
  store.set('database-password', 'pw');
  store.set('application-config', { environment: { TZ: 'UTC' }, settings: null, services: { database: { environment: {}, mounts: [], cpus: 2 } } });
  const compose: unknown[][] = [];
  let fail = false;
  const docker = { compose: (...args: unknown[]) => { compose.push(args); return fail ? Promise.reject(new Error('down')) : Promise.resolve(); }, inventory: () => Promise.resolve([]) } as unknown as Docker;
  const registries: unknown[] = [];
  const releases = { acquire: (tag: string, registry?: string) => (registries.push(registry), Promise.resolve({ directory: bundle, tag, nas: { images: { server: image, machineLearning: image, postgres: image } } })) } as never;
  const operations = new Operations(store, docker, releases, {} as never, [], { verify: () => Promise.resolve() } as never);
  const rendered = async () => JSON.parse(await readFile(join(operations.directory(), 'compose.json'), 'utf8'));
  return { directory, store, operations, compose, rendered, registries, setFail: (value: boolean) => (fail = value) };
}

test('saving new settings journals them, re-renders the stack and brings it up', async () => {
  const { directory, store, operations, compose, rendered, registries } = await fixture();
  try {
    assert.deepEqual(operations.containerSettings(), { services: { database: { environment: {}, mounts: [], cpus: 2 } } });
    const services = ServiceOverrides.parse({ 'frameleaf-server': { environment: { TZ: 'America/Toronto' }, mounts: [{ source: '/mnt/user/archive', target: '/archive', readOnly: true }] } });
    const operation = operations.reconfigure(services, 'key-1');
    assert.equal(operation.kind, 'reconfigure');
    // Idempotent: the same key returns the same operation instead of a second apply.
    assert.equal(operations.reconfigure(services, 'key-1').id, operation.id);
    const done = await settled(store);
    assert.equal(done.state, 'complete', done.error ?? undefined);
    assert.deepEqual(done.completed, ['apply-container-settings', 'start']);
    assert.deepEqual(done.receipts['previous-container-settings'], { database: { environment: {}, mounts: [], cpus: 2 } });
    assert.deepEqual(operations.containerSettings().services, services);
    const stack = await rendered();
    assert.ok(stack.services['frameleaf-server'].volumes.some((m: any) => m.target === '/archive' && m.read_only));
    assert.equal(stack.services['frameleaf-server'].environment.TZ, 'America/Toronto');
    assert.equal(stack.services.database.deploy, undefined);
    assert.deepEqual(compose, [[operations.directory(), installation.project, 'up']]);
    // FL-1885: the installed release is asked for on the registry the stack already runs from, so a settings
    // change never renames (and so never downloads or recreates) the images.
    assert.deepEqual(registries, [undefined]);
    for (const [registry, server] of [['ghcr.io', 'ghcr.io/frameleaf/frameleaf-server@sha256:' + 'a'.repeat(64)], ['docker.io', 'docker.io/frameleaf/frameleaf-server@sha256:' + 'a'.repeat(64)]]) {
      const stackNow = await rendered();
      stackNow.services['frameleaf-server'].image = server;
      await writeFile(join(operations.directory(), 'compose.json'), JSON.stringify(stackNow));
      operations.reconfigure(ServiceOverrides.parse({ 'frameleaf-server': { environment: { TZ: registry } } }), `key-${registry}`);
      assert.equal((await settled(store)).state, 'complete');
      assert.equal(registries.at(-1), registry);
    }
  } finally {
    store.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test('a folder that shadows a managed mount is refused before anything is journaled; no installation, no route', async () => {
  const { directory, store, operations, compose } = await fixture();
  try {
    assert.throws(
      () => operations.reconfigure(ServiceOverrides.parse({ 'frameleaf-server': { mounts: [{ source: '/x', target: '/data', readOnly: false }] } }), 'key-2'),
      (error: any) => error.code === 'service_override_conflict' && error.detail.includes('/data'),
    );
    assert.throws(
      () => operations.reconfigure(ServiceOverrides.parse({ database: { mounts: [{ source: '/x', target: '/var/lib/postgresql/extra', readOnly: false }] } }), 'key-3'),
      /service_override_conflict/,
    );
    assert.equal(store.history().length, 0);
    assert.deepEqual(compose, []);
    store.set('installation', null);
    assert.throws(() => operations.containerSettings(), /no_installation/);
    assert.throws(() => operations.reconfigure({}, 'key-4'), /no_installation/);
  } finally {
    store.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test('a failed apply blocks other operations until it is resumed or cancelled back to the previous settings', async () => {
  const { directory, store, operations, compose, rendered, setFail } = await fixture();
  try {
    setFail(true);
    const services = ServiceOverrides.parse({ 'frameleaf-server': { memory: '4g' } });
    const operation = operations.reconfigure(services, 'key-5');
    let failed = await settled(store);
    assert.equal(failed.state, 'failed');
    assert.equal(failed.step, 'start');
    assert.equal((await rendered()).services['frameleaf-server'].deploy.resources.limits.memory, '4g');
    assert.ok(operations.history()[0].canCancel);
    assert.throws(() => operations.reconfigure(services, 'key-6'), /operation_in_progress/);
    assert.throws(() => operations.control('restart', 'key-7'), /operation_in_progress/);
    // Resume retries the journaled step; still failing, it stays recoverable.
    operations.resume(operation.id);
    failed = await settled(store);
    assert.equal(failed.state, 'failed');
    assert.deepEqual(failed.completed, ['apply-container-settings']);
    // Cancel renders the previous settings again and brings the stack up with them.
    setFail(false);
    await operations.recover(operation.id);
    const cancelled = store.history()[0];
    assert.equal(cancelled.state, 'complete');
    assert.equal(cancelled.error, 'reconfigure_cancelled_previous_settings_running');
    assert.deepEqual(operations.containerSettings().services, { database: { environment: {}, mounts: [], cpus: 2 } });
    const stack = await rendered();
    assert.equal(stack.services['frameleaf-server'].deploy, undefined);
    assert.equal(stack.services.database.deploy.resources.limits.cpus, '2');
    assert.equal(compose.length, 3);
    assert.equal(store.start('restart', 'key-8', {}).created, true);
  } finally {
    store.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test('a Restart after a failed pull still brings the saved ML image up (#1954)', async () => {
  const { directory, store, operations, compose, rendered, setFail } = await fixture();
  try {
    operations.reconfigure(ServiceOverrides.parse({}), 'key-render');
    assert.equal((await settled(store)).state, 'complete');
    // The graphics choice changes; the stack is rendered for it, but its up fails (say the image pull).
    process.env.MANAGER_ML_ACCELERATION = 'openvino';
    setFail(true);
    const restart = operations.control('restart', 'key-restart-1');
    assert.equal((await settled(store)).state, 'failed');
    assert.equal((await rendered()).services['frameleaf-machine-learning'].labels['app.frameleaf.ml-acceleration'], 'openvino');
    // The label already matches on the retry, so nothing is rendered; Restart must still apply the saved stack.
    setFail(false);
    compose.length = 0;
    operations.resume(restart.id);
    assert.equal((await settled(store)).state, 'complete');
    assert.deepEqual(compose, [[operations.directory(), installation.project, 'up'], [operations.directory(), installation.project, 'restart']]);
  } finally {
    process.env.MANAGER_ML_ACCELERATION = 'cpu';
    store.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test('the Services card shows stored settings as text and reads them back unchanged', () => {
  const services = {
    'frameleaf-server': { environment: { TZ: 'UTC', IMMICH_LOG_LEVEL: 'verbose' }, mounts: [{ source: '/mnt/a', target: '/a', readOnly: true }, { source: '/mnt/b', target: '/b', readOnly: false }], memory: '4g' },
    database: { environment: {}, mounts: [], cpus: 1.5 },
  };
  const text = containerText(services);
  assert.deepEqual(text['frameleaf-server'], { environment: 'TZ=UTC\nIMMICH_LOG_LEVEL=verbose', mounts: '/mnt/a:/a:ro\n/mnt/b:/b', memory: '4g', cpus: '' });
  assert.deepEqual(text['frameleaf-machine-learning'], { environment: '', mounts: '', memory: '', cpus: '' });
  for (const id of ['frameleaf-server', 'database'] as const) {
    const { errors, ...parsed } = parseContainerSettings(text[id]);
    assert.deepEqual(errors, []);
    assert.deepEqual(parsed, services[id]);
  }
});

test('the rendered stack is readable for the Containers page, with passwords only as files', async () => {
  const { directory, store, operations } = await fixture();
  try {
    assert.equal(await operations.renderedStack(), null);
    operations.reconfigure(ServiceOverrides.parse({ 'frameleaf-server': { environment: { FRAMELEAF_LOG_LEVEL: 'debug' } } }), 'key-stack');
    assert.equal((await settled(store)).state, 'complete');
    const stack = (await operations.renderedStack()) as Record<string, any>;
    const server = stack['frameleaf-server'];
    assert.equal(server.environment.DB_HOSTNAME, 'database');
    assert.equal(server.environment.FRAMELEAF_LOG_LEVEL, 'debug');
    assert.equal(server.shm_size, '2gb');
    assert.ok(server.volumes.some((v: { target: string }) => v.target === '/data'));
    assert.equal(stack.database.volumes[0].target, '/var/lib/postgresql');
    assert.ok(!JSON.stringify(stack).includes('"pw"'));
    store.set('installation', null);
    await assert.rejects(operations.renderedStack(), /no_installation/);
  } finally {
    store.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test('settings added in Docker or Unraid are found; the image’s own variables and anonymous volumes are not', async () => {
  const { changedOutsideManager, RESERVED_ENVIRONMENT } = await import('../src/compose.js');
  for (const name of ['FRAMELEAF_MEDIA_LOCATION', 'FRAMELEAF_CONFIG_FILE', 'IMMICH_MEDIA_LOCATION', 'DB_PASSWORD']) assert.ok(RESERVED_ENVIRONMENT.test(name), name);
  const service = { environment: { TZ: 'UTC', DB_HOSTNAME: 'database' }, volumes: [{ target: '/data' }, { target: '/run/frameleaf/manager-token' }] };
  const container = {
    Config: { Env: ['TZ=UTC', 'DB_HOSTNAME=database', 'PATH=/usr/bin', 'NODE_ENV=production', 'IMMICH_LOG_LEVEL=debug', 'DB_PORT=1'] },
    Mounts: [
      { Type: 'bind', Source: '/mnt/user/photos', Destination: '/data', RW: true },
      { Type: 'bind', Source: '/mnt/user/scans', Destination: '/scans', RW: false },
      { Type: 'volume', Source: '/var/lib/docker/volumes/x', Name: 'a'.repeat(64), Destination: '/tmp/anon', RW: true },
      { Type: 'bind', Source: '/elsewhere', Destination: '/run/frameleaf/other', RW: true },
    ],
  };
  assert.deepEqual(changedOutsideManager(service, container, ['PATH=/usr/bin', 'NODE_ENV=production']), {
    environment: { IMMICH_LOG_LEVEL: 'debug' },
    mounts: [{ source: '/mnt/user/scans', target: '/scans', readOnly: true }],
  });
  // A value changed in Docker is reported; one equal to Manager's or the image's is not.
  assert.deepEqual(changedOutsideManager(service, { ...container, Config: { Env: ['TZ=Europe/London', 'PATH=/usr/bin'] }, Mounts: [] }, ['PATH=/usr/bin'])?.environment, { TZ: 'Europe/London' });
  assert.equal(changedOutsideManager(service, { Config: { Env: ['TZ=UTC'] }, Mounts: [] }, []), null);
});

test('changedOutside reads the running containers of this installation only', async () => {
  const { directory, store, operations } = await fixture();
  try {
    assert.deepEqual(await operations.changedOutside(), {});
    operations.reconfigure(ServiceOverrides.parse({}), 'key-outside');
    await settled(store);
    const labels = (service: string, id = 'a'.repeat(12)) => ({ 'app.frameleaf.manager': id, 'com.docker.compose.service': service });
    const docker = (operations as any).docker;
    docker.inventory = () => Promise.resolve([
      { Config: { Image: 'img', Env: ['TZ=UTC', 'FRAMELEAF_LOG_LEVEL=debug'], Labels: labels('frameleaf-server') }, Mounts: [] },
      { Config: { Image: 'img', Env: ['FRAMELEAF_LOG_LEVEL=debug'], Labels: labels('frameleaf-server', 'b'.repeat(12)) }, Mounts: [] },
    ]);
    docker.imageEnvironment = () => Promise.resolve([]);
    assert.deepEqual(await operations.changedOutside(), { 'frameleaf-server': { environment: { FRAMELEAF_LOG_LEVEL: 'debug' }, mounts: [] } });
  } finally {
    store.close();
    await rm(directory, { recursive: true, force: true });
  }
});
