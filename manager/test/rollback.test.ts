import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../src/store.js';
import { fileHash } from '../src/files.js';
import { Operations, ROLLBACK_DAYS } from '../src/operations.js';

// FL-973: going back to the release before the last update, with the database as it was just before it.
const image = (name: string) => `fixture.invalid/${name}@sha256:${'a'.repeat(64)}`;

async function fixture(
  options: { snapshotRelease?: string; snapshotUnreadable?: boolean; check?: () => string; serverFiles?: Map<string, string> } = {},
) {
  const directory = await mkdtemp(join(tmpdir(), 'manager-rollback-'));
  const store = new Store(directory);
  const media = join(directory, 'photos');
  await mkdir(media);
  const previous = {
    id: 'a'.repeat(12),
    project: `frameleaf-${'a'.repeat(12)}`,
    release: 'frameleaf-v1.2.13',
    port: 2283,
    ml: false,
    origin: 'new_library' as const,
    sourceId: null,
    mayHaveWrittenMedia: true,
    databaseRoot: directory,
    databasePath: join(directory, 'db-$before'),
    mounts: [{ type: 'bind' as const, source: media, target: '/data', readOnly: false }],
  };
  const current = { ...previous, release: 'frameleaf-v1.2.14', databasePath: join(directory, 'db-after') };
  const previousCompose = {
    services: {
      database: { image: image('postgres'), volumes: [{ type: 'bind', source: join(directory, 'db-$$before'), target: '/var/lib/postgresql' }] },
      'frameleaf-server': { image: image('server-1.2.13') },
    },
  };
  await mkdir(join(directory, 'stack'));
  await writeFile(join(directory, 'stack', 'compose.json'), JSON.stringify({ services: { 'frameleaf-server': { image: image('server-1.2.14') } } }));
  store.set('installation', current);
  store.set('database-password', 'p'.repeat(48));
  const updatedAt = Date.now() - 86_400_000;
  store.set('rollback-point', {
    update: 'u',
    previous: previous.release,
    installed: current.release,
    installationId: current.id,
    snapshot: 'snap-before',
    at: updatedAt,
  });

  const events: string[] = [];
  const docker = {
    compatibility: async () => ({ platform: 'linux/amd64' }),
    pull: async (name: string) => { events.push(`pull ${name}`); },
    compose: async (_dir: string, _project: string, action: string, services: string[] = []) => {
      const stack = JSON.parse(await readFile(join(directory, 'stack', 'compose.json'), 'utf8'));
      events.push(`${action}${services.length ? ` ${services.join(',')}` : ''} ${stack.services['frameleaf-server']?.image ?? ''}`.trim());
    },
    // FL-973: the running server, which says whether a drive the check found away is back (files inside it).
    readFile: async (id: string, path: string) => {
      assert.equal(id, 'c'.repeat(64));
      const text = options.serverFiles?.get(path);
      if (text === undefined) throw new Error(`cat: ${path}: No such file or directory`);
      return text;
    },
    node: async (id: string, _script: string, [path]: string[]) => {
      assert.equal(id, 'c'.repeat(64));
      return String([...(options.serverFiles?.keys() ?? [])].some((file) => file.startsWith(`${path}/`) && !file.endsWith('/.frameleaf-sentinel')));
    },
    inventory: async () => [
      ...(options.serverFiles
        ? [{ Id: 'c'.repeat(64), State: { Running: true }, Mounts: [], Config: { Labels: { 'app.frameleaf.manager': current.id, 'com.docker.compose.service': 'frameleaf-server' } } }]
        : []),
      {
        Id: 'b'.repeat(64),
        Config: { Labels: { 'app.frameleaf.manager': current.id, 'com.docker.compose.service': 'database' } },
        Mounts: [{ Type: 'bind', Source: store.get<any>('installation').databasePath, RW: true, Destination: '/var/lib/postgresql' }],
      },
    ],
    sql: async (_database: unknown, query: string) => {
      if (query.includes('upgrade-fingerprint')) {
        events.push('read-check');
        return options.check?.() ?? '';
      }
      return JSON.stringify({ uploads: 6, libraryFiles: 3, albums: 2, names: 1 });
    },
    verifyDump: async () => { events.push('verify-dump'); },
    restore: async () => { events.push('restore'); },
  };
  const backups = {
    restore: async (snapshot: string, checkpoint: string) => {
      if (options.snapshotUnreadable) throw new Error('restic: no such snapshot');
      assert.equal(snapshot, 'snap-before');
      await mkdir(checkpoint);
      await writeFile(join(checkpoint, 'database.dump'), 'pre-update dump');
      await writeFile(join(checkpoint, 'compose.json'), JSON.stringify(previousCompose));
      await writeFile(
        join(checkpoint, 'recovery.json'),
        JSON.stringify({
          schemaVersion: 2,
          mediaIncluded: false,
          databaseFormat: 'frameleaf-canonical',
          databasePassword: 'p'.repeat(48),
          application: { environment: {}, settings: null, authority: 'database' },
          dumpSha256: await fileHash(join(checkpoint, 'database.dump')),
          installation: { ...previous, release: options.snapshotRelease ?? previous.release },
        }),
      );
    },
  };
  const databaseStorage = {
    verify: async () => {},
    validate: async () => ({}),
    allocate: async () => join(directory, 'db-$rollback'),
  };
  const operations = new Operations(store, docker as never, {} as never, backups as never, [directory], databaseStorage as never);
  (operations as any).fencing = { warnMediaWriters: async () => {}, verify: async () => {} };
  const cleanup = async () => {
    store.close();
    await rm(directory, { recursive: true, force: true });
  };
  return { directory, store, operations, events, previous, current, updatedAt, cleanup };
}

async function settle(operations: Operations, id: string) {
  for (let i = 0; i < 200; i++) {
    const operation = operations.history().find((o) => o.id === id)!;
    if (operation.state !== 'running') return operation;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error('operation did not settle');
}

test('going back restores the pre-update database into a new folder and starts the previous release', async () => {
  const f = await fixture();
  try {
    assert.deepEqual(f.operations.rollbackOffer(), {
      from: 'frameleaf-v1.2.14',
      to: 'frameleaf-v1.2.13',
      updatedAt: f.updatedAt,
      until: f.updatedAt + ROLLBACK_DAYS * 86_400_000,
    });
    const review = await f.operations.reviewRollback();
    assert.equal(review.to, 'frameleaf-v1.2.13');
    // What was done since the update is shown before anything is confirmed.
    assert.deepEqual(review.since, { uploads: 6, libraryFiles: 3, albums: 2, names: 1 });

    const operation = f.operations.rollback(review.id, 'k');
    const done = await settle(f.operations, operation.id);
    assert.equal(done.state, 'complete', String(done.error));
    // Every image is fetched before anything stops; one version runs at a time; the new release never starts again.
    assert.deepEqual(f.events, [
      `pull ${image('postgres')}`,
      `pull ${image('server-1.2.13')}`,
      `stop ${image('server-1.2.14')}`,
      `up database ${image('server-1.2.13')}`,
      'verify-dump',
      'restore',
      `up ${image('server-1.2.13')}`,
    ]);
    const installation = f.store.get<any>('installation');
    assert.equal(installation.release, 'frameleaf-v1.2.13');
    assert.equal(installation.databasePath, join(f.directory, 'db-$rollback'), 'restored into an empty folder');
    assert.deepEqual(f.store.get('retained-database-directories'), [f.current.databasePath], 'the newer database folder is kept');
    const stack = JSON.parse(await readFile(join(f.directory, 'stack', 'compose.json'), 'utf8'));
    assert.equal(stack.services.database.volumes[0].source, join(f.directory, 'db-$$rollback'));
    assert.deepEqual(f.store.get('rolled-back-releases'), ['frameleaf-v1.2.14'], 'automatic updates skip it');
    assert.equal(f.store.get('rollback-point'), null, 'only one release back');
    assert.equal(f.operations.rollbackOffer(), null);
  } finally {
    await f.cleanup();
  }
});

test('going back is refused, with a reason, when there is nothing safe to go back to', async () => {
  const f = await fixture();
  try {
    // A day past the window.
    assert.equal(f.operations.rollbackOffer(f.updatedAt + (ROLLBACK_DAYS + 1) * 86_400_000), null);
    // A restore after the update replaced the library the checkpoint describes.
    const { operation } = f.store.start('restore', 'r', {});
    operation.state = 'complete';
    f.store.save(operation);
    assert.equal(f.operations.rollbackOffer(), null);
    await assert.rejects(f.operations.reviewRollback(), /rollback_unavailable/);
    f.store.delete('rollback-point');
    await assert.rejects(f.operations.reviewRollback(), /rollback_unavailable/);
  } finally {
    await f.cleanup();
  }
  const unreadable = await fixture({ snapshotUnreadable: true });
  try {
    await assert.rejects(unreadable.operations.reviewRollback(), /rollback_checkpoint_unreadable/);
    assert.deepEqual(unreadable.events, [], 'nothing stopped');
  } finally {
    await unreadable.cleanup();
  }
  const other = await fixture({ snapshotRelease: 'frameleaf-v1.2.12' });
  try {
    await assert.rejects(other.operations.reviewRollback(), /rollback_checkpoint_mismatch/);
  } finally {
    await other.cleanup();
  }
});

test('an interrupted rollback stays stopped until it is resumed, and resuming never starts both versions', async () => {
  const f = await fixture();
  try {
    const review = await f.operations.reviewRollback();
    const docker = (f.operations as any).docker;
    const restore = docker.restore;
    docker.restore = async () => { throw new Error('connection reset during restore'); };
    const operation = f.operations.rollback(review.id, 'k');
    const failed = await settle(f.operations, operation.id);
    assert.equal(failed.state, 'failed');
    assert.equal(failed.canCancel, false, 'it cannot be cancelled back onto a half-restored database');
    await assert.rejects(f.operations.recover(operation.id), /rollback_resume_required/);
    assert.ok(!f.events.some((event) => event === `up ${image('server-1.2.14')}`), 'the newer release was not started');

    docker.restore = restore;
    f.events.length = 0;
    f.operations.resume(operation.id);
    const done = await settle(f.operations, operation.id);
    assert.equal(done.state, 'complete', String(done.error));
    assert.deepEqual(f.events, [`up database ${image('server-1.2.13')}`, 'verify-dump', 'restore', `up ${image('server-1.2.13')}`]);
  } finally {
    await f.cleanup();
  }
});

test('going back keeps the HTTPS port, also when the checkpoint is from before Manager published one', async () => {
  const saved = ['MANAGER_BIND_ADDRESS', 'FRAMELEAF_HOST_HTTPS_PORT'].map((name) => [name, process.env[name]] as const);
  process.env.MANAGER_BIND_ADDRESS = '0.0.0.0';
  delete process.env.FRAMELEAF_HOST_HTTPS_PORT;
  const web = { target: 2283, published: '2283', host_ip: '0.0.0.0' };
  const https = { target: 2443, published: '2445', host_ip: '0.0.0.0' };
  const published = { environment: { FRAMELEAF_HOST_HTTPS_PORT: '2445' }, ports: [web, https] };
  try {
    for (const { recorded, checkpoint, free } of [
      { recorded: 2445, checkpoint: published, free: true },
      { recorded: 2445, checkpoint: { environment: {}, ports: [web] }, free: true },
      // The record lost the port, but the checkpoint still publishes it.
      { recorded: null, checkpoint: published, free: true },
      // Nothing is published while the port can't be used; the record keeps it for the next Start.
      { recorded: 2445, checkpoint: { environment: {}, ports: [web] }, free: false },
    ]) {
      const f = await fixture();
      try {
        f.store.set('installation', { ...f.store.get<any>('installation'), httpsPort: recorded });
        (f.operations as any).probes = { hostFreePorts: async (ports: number[]) => (free ? ports : []) };
        const review = await f.operations.reviewRollback();
        const file = join(f.store.get<any>(`rollback:${review.id}`).checkpoint, 'compose.json');
        const compose = JSON.parse(await readFile(file, 'utf8'));
        Object.assign(compose.services['frameleaf-server'], checkpoint);
        await writeFile(file, JSON.stringify(compose));
        const done = await settle(f.operations, f.operations.rollback(review.id, 'k').id);
        assert.equal(done.state, 'complete', String(done.error));
        assert.equal(f.store.get<any>('installation').httpsPort, 2445);
        const server = JSON.parse(await readFile(join(f.directory, 'stack', 'compose.json'), 'utf8')).services['frameleaf-server'];
        assert.deepEqual(server.ports, free ? [web, https] : [web]);
        assert.equal(server.environment.FRAMELEAF_HOST_HTTPS_PORT, free ? '2445' : undefined);
      } finally {
        await f.cleanup();
      }
    }
  } finally {
    for (const [name, value] of saved) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
});

test('a rollback cancelled before anything stopped leaves the library as it was', async () => {
  const f = await fixture();
  try {
    const review = await f.operations.reviewRollback();
    const docker = (f.operations as any).docker;
    docker.pull = async () => { throw new Error('registry unreachable'); };
    const operation = f.operations.rollback(review.id, 'k');
    const failed = await settle(f.operations, operation.id);
    assert.equal(failed.state, 'failed');
    assert.equal(failed.canCancel, true);
    await f.operations.recover(operation.id);
    const cancelled = f.operations.history().find((o) => o.id === operation.id)!;
    assert.equal(cancelled.state, 'complete');
    assert.equal(cancelled.error, 'rollback_cancelled');
    assert.equal(f.store.get<any>('installation').release, 'frameleaf-v1.2.14');
    assert.ok(!f.events.some((event) => event.startsWith('stop')));
  } finally {
    await f.cleanup();
  }
});

test('a finished update records the release it replaced and its checkpoint, so it can be undone', async () => {
  const f = await fixture();
  try {
    f.store.delete('rollback-point');
    await writeFile(join(f.directory, 'stack', 'compose.json'), JSON.stringify({ services: { database: { image: image('postgres') } } }));
    const { operation } = f.store.start('update', 'u', { reviewId: 'r' });
    operation.completed = ['download-images', 'stop-application', 'database-checkpoint'];
    operation.receipts['database-checkpoint'] = 'snap-before';
    f.store.save(operation);
    (f.operations as any).applyRelease = async () => {};
    const review = {
      current: f.previous,
      platform: 'linux/amd64',
      release: { nas: { tag: 'frameleaf-v1.2.14', images: { postgres: image('postgres') } } },
    };
    await (f.operations as any).applyUpdate(operation, review);
    const point = f.store.get<any>('rollback-point');
    assert.equal(point.update, operation.id);
    assert.equal(point.previous, 'frameleaf-v1.2.13');
    assert.equal(point.installed, 'frameleaf-v1.2.14');
    assert.equal(point.snapshot, 'snap-before');
  } finally {
    await f.cleanup();
  }
});

test('going back is refused before anything stops when the database drive has no room for the restored copy', async () => {
  const f = await fixture();
  try {
    (f.operations as any).databaseStorage.validate = async () => {
      throw Object.assign(new Error('insufficient_disk_space'), { code: 'insufficient_disk_space' });
    };
    await assert.rejects(f.operations.reviewRollback(), /insufficient_disk_space/);
    assert.ok(!f.events.some((event) => event.startsWith('stop')));
  } finally {
    await f.cleanup();
  }
});

test('a check that refuses before the stop (a drive unplugged) can still be cancelled, releasing Manager', async () => {
  const f = await fixture();
  try {
    const review = await f.operations.reviewRollback();
    await rm(f.previous.mounts[0].source, { recursive: true });
    const operation = f.operations.rollback(review.id, 'k');
    const failed = await settle(f.operations, operation.id);
    assert.equal(failed.state, 'failed');
    assert.equal(failed.step, 'stop-application');
    assert.equal(failed.canCancel, true, 'nothing stopped, so it can be cancelled');
    await f.operations.recover(operation.id);
    assert.equal(f.operations.history().find((o) => o.id === operation.id)!.error, 'rollback_cancelled');
    assert.ok(!f.events.some((event) => event.startsWith('stop')));
  } finally {
    await f.cleanup();
  }
});

test('starting a move, restore or import withdraws the offer for good', async () => {
  const f = await fixture();
  try {
    assert.ok(f.operations.rollbackOffer());
    const { operation } = f.store.start('move-library', 'm', {});
    (f.operations as any).launch(operation, async () => {});
    await settle(f.operations, operation.id);
    assert.equal(f.store.get('rollback-point'), null);
    assert.equal(f.operations.rollbackOffer(), null);
  } finally {
    await f.cleanup();
  }
});

/** The server's library check after the update (FL-954), as Manager reads it from system_metadata. */
const check = (state: 'ok' | 'attention', findings: unknown[], values: Record<string, unknown> = {}) =>
  JSON.stringify({ state, fromVersion: '1.2.13', toVersion: '1.2.14', checkedAt: new Date().toISOString(), findings, ...values });

test('the library check after the update comes with the offer, so a problem it found brings going back forward', async () => {
  const finding = { reason: 'drive-missing', path: '/data/usb', name: 'Photos (USB)', before: 3648, after: null, beforeAt: null, afterAt: null };
  let answer = check('attention', [finding]);
  const f = await fixture({ check: () => answer });
  try {
    const status = await f.operations.rollbackStatus();
    assert.equal(status?.to, 'frameleaf-v1.2.13');
    assert.deepEqual(status?.check, {
      state: 'attention',
      findings: [{ reason: 'drive-missing', path: '/data/usb', name: 'Photos (USB)', before: 3648, after: null }],
    });
    // The check runs once, as the release starts: its answer is kept, not read again on every dashboard.
    answer = check('ok', []);
    assert.equal((await f.operations.rollbackStatus())?.check?.state, 'attention');
    assert.equal(f.events.filter((e) => e === 'read-check').length, 1);
  } finally {
    await f.cleanup();
  }
});

test('a check for another version, none yet, or an unreadable database leaves the offer as it is and asks again later', async () => {
  let answer: () => string = () => check('attention', [], { fromVersion: '1.2.11', toVersion: '1.2.12' });
  const f = await fixture({ check: () => answer() });
  try {
    const now = Date.now();
    // An earlier update's check says nothing about this one.
    assert.equal((await f.operations.rollbackStatus(now))?.check, null);
    answer = () => '';
    assert.equal((await f.operations.rollbackStatus(now + 1000))?.check, null);
    assert.equal(f.events.filter((e) => e === 'read-check').length, 1, 'asked again only after a minute');
    answer = () => {
      throw new Error('database not running');
    };
    const offline = await f.operations.rollbackStatus(now + 61_000);
    assert.equal(offline?.check, null);
    assert.equal(offline?.from, 'frameleaf-v1.2.14');
    answer = () => check('ok', []);
    assert.deepEqual((await f.operations.rollbackStatus(now + 122_000))?.check, { state: 'ok', findings: [] });
    assert.equal(f.events.filter((e) => e === 'read-check').length, 3);
    // No offer, no check: nothing is read.
    f.store.delete('rollback-point');
    assert.equal(await f.operations.rollbackStatus(now + 200_000), null);
    assert.equal(f.events.filter((e) => e === 'read-check').length, 3);
  } finally {
    await f.cleanup();
  }
});

test('a check from an earlier update, or from before this one began, does not stand in for this update', async () => {
  let answer = '';
  const f = await fixture({ check: () => answer });
  try {
    let now = Date.now();
    // A rebuild of the same version runs no check of its own: the last check is the earlier update's.
    answer = check('attention', [{ reason: 'photos-fewer', path: null, name: null, before: 10, after: 1 }], { fromVersion: '1.2.12' });
    assert.equal((await f.operations.rollbackStatus(now))?.check, null);
    answer = check('attention', [], { checkedAt: new Date(f.updatedAt - 3 * 86_400_000).toISOString() });
    assert.equal((await f.operations.rollbackStatus((now += 61_000)))?.check, null);
    answer = check('attention', [{ reason: 'photos-fewer', path: null, name: null, before: 10, after: 1 }]);
    assert.equal((await f.operations.rollbackStatus((now += 61_000)))?.check?.state, 'attention');
  } finally {
    await f.cleanup();
  }
});

test('a drive the check found away is left out once the server sees it back, with the marker it had before', async () => {
  const drive = { reason: 'drive-missing', path: '/mnt/usb', name: 'Photos (USB)', before: 3648, after: null };
  const readOnly = { reason: 'drive-missing', path: '/mnt/nas', name: 'Family archive', before: 900, after: null };
  const fewer = { reason: 'photos-fewer', path: null, name: null, before: 4000, after: 352 };
  const roots = [
    { path: '/mnt/usb', sentinelId: 'usb-sentinel-0001' },
    { path: '/mnt/nas', sentinelId: null },
  ];
  const files = new Map<string, string>();
  let answer = check('attention', [drive, readOnly, fewer], { roots });
  const f = await fixture({ check: () => answer, serverFiles: files });
  try {
    // A look inside the server is kept for 30 seconds; each step below is a refresh later than that.
    let now = Date.now();
    assert.deepEqual((await f.operations.rollbackStatus((now += 31_000)))?.check?.findings.map((x) => x.path), ['/mnt/usb', '/mnt/nas', null]);
    // Another drive (or new uploads written to the empty mount point) has a marker of its own: still away.
    files.set('/mnt/usb/.frameleaf-sentinel', 'some-other-drive\n');
    assert.equal((await f.operations.rollbackStatus((now += 31_000)))?.check?.findings.length, 3);
    // Its own marker is back, as the server sees it.
    files.set('/mnt/usb/.frameleaf-sentinel', 'usb-sentinel-0001\n');
    assert.deepEqual((await f.operations.rollbackStatus((now += 31_000)))?.check?.findings, [readOnly, fewer]);
    // A read-only library gets no marker: it is back when it holds files again.
    files.set('/mnt/nas/2019/IMG_1.jpg', '');
    assert.deepEqual((await f.operations.rollbackStatus((now += 31_000)))?.check, { state: 'attention', findings: [fewer] });
    // With every finding a drive that is back, the warning clears.
    f.store.set('rollback-point', { ...f.store.get<any>('rollback-point'), update: 'u2' });
    answer = check('attention', [drive, readOnly], { roots });
    assert.deepEqual((await f.operations.rollbackStatus((now += 31_000)))?.check, { state: 'ok', findings: [] });
  } finally {
    await f.cleanup();
  }
});

test('with Frameleaf stopped, no drive is taken to be back', async () => {
  const drive = { reason: 'drive-missing', path: '/mnt/usb', name: 'Photos (USB)', before: 3648, after: null };
  const f = await fixture({ check: () => check('attention', [drive], { roots: [{ path: '/mnt/usb', sentinelId: 'usb-sentinel-0001' }] }) });
  try {
    assert.deepEqual((await f.operations.rollbackStatus())?.check, { state: 'attention', findings: [drive] });
  } finally {
    await f.cleanup();
  }
});

test('rollback rewrites stack/database-password and application-settings.json on disk before starting the database', async () => {
  const f = await fixture();
  try {
    const recoveredPassword = 'r'.repeat(48);
    // Simulate diverged post-update files on disk.
    await writeFile(join(f.directory, 'stack', 'database-password'), 'new-diverged-password');
    await writeFile(join(f.directory, 'stack', 'application-settings.json'), JSON.stringify({ theme: 'post-update' }));
    const backups = (f.operations as any).backups;
    const origRestore = backups.restore;
    backups.restore = async (snapshot: string, checkpoint: string) => {
      await origRestore(snapshot, checkpoint);
      const recoveryPath = join(checkpoint, 'recovery.json');
      const recovery = JSON.parse(await readFile(recoveryPath, 'utf8'));
      recovery.databasePassword = recoveredPassword;
      recovery.application = {
        environment: {},
        settings: { server: { externalDomain: 'https://photos.example.test' } },
        authority: 'file',
      };
      await writeFile(recoveryPath, JSON.stringify(recovery));
    };
    let passwordAtDbStart: string | null = null;
    let settingsAtDbStart: any = null;
    const docker = (f.operations as any).docker;
    const origCompose = docker.compose;
    docker.compose = async (dir: string, project: string, action: string, services: string[] = []) => {
      if (action === 'up' && services.includes('database')) {
        passwordAtDbStart = await readFile(join(f.directory, 'stack', 'database-password'), 'utf8');
        settingsAtDbStart = JSON.parse(await readFile(join(f.directory, 'stack', 'application-settings.json'), 'utf8'));
      }
      await origCompose(dir, project, action, services);
    };
    const review = await f.operations.reviewRollback();
    const operation = f.operations.rollback(review.id, 'k-files');
    const done = await settle(f.operations, operation.id);
    assert.equal(done.state, 'complete', String(done.error));
    assert.equal(passwordAtDbStart, recoveredPassword);
    assert.deepEqual(settingsAtDbStart, {
      server: { externalDomain: 'https://photos.example.test' },
      machineLearning: { enabled: false, urls: ['http://frameleaf-machine-learning:3003'] },
    });
  } finally {
    await f.cleanup();
  }
});
