import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, readdir, rm, realpath, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../src/store.js';
import { LibraryMove, sameFolder, type ServerPause } from '../src/library-move.js';
import { Refusal, sha256, type Installation } from '../src/contracts.js';
import { createRequire } from 'node:module';
import { execFileSync } from 'node:child_process';
const worker = createRequire(import.meta.url)('../media-copy.cjs');
import { filesystemMounts } from '../src/postgres-storage.js';

test('a move rejects unsupported mappings and overlapping storage before stopping any writer', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'manager-move-'));
  const store = new Store(directory);
  const source = join(directory, 'media'),
    target = join(directory, 'new-drive');
  await mkdir(source);
  await mkdir(target);
  const installation = {
    id: 'a'.repeat(12),
    project: 'frameleaf-' + 'a'.repeat(12),
    mounts: [{ type: 'bind', source, target: '/data', readOnly: false }],
    databaseRoot: join(directory, 'database'),
    databasePath: join(directory, 'database', 'pg'),
  } as Installation;
  store.set('installation', installation);
  const move = new LibraryMove(store, {} as any, {} as any, {} as any, directory, '/separate-backups');
  try {
    store.set('installation', {
      ...installation,
      mounts: [{ ...installation.mounts[0], type: 'volume' }],
    });
    await assert.rejects(move.review(target), /unsupported_media_mappings/);
    store.set('installation', installation);
    await assert.rejects(move.review(source), /media_move_overlap/);
    await assert.rejects(move.review(installation.databaseRoot), /media_move_overlap/);
    // On Unraid the library share reached by its pool path is the library itself, for a thumbnail move too.
    store.set('installation', { ...installation, mounts: [{ ...installation.mounts[0], source: '/mnt/user/photo' }] });
    const platform = process.env.MANAGER_PLATFORM;
    process.env.MANAGER_PLATFORM = 'unraid';
    try {
      await assert.rejects(move.review('/mnt/cache/photo/thumbs', 'thumbs'), /media_move_overlap/);
      // FL-1784: picked in the folder browser, the same pool path is the administrator's choice and gets past the
      // overlap rule. It then stops at the photos folder, which this test has not made. FL-1870: inside a
      // container Manager cannot see a folder that is not mapped in, so it stops one line later, at the
      // thumbnails folder that is not there either. Both are refusals before any writer is stopped.
      await assert.rejects(
        move.review('/mnt/cache/photo/thumbs', 'thumbs', true),
        /media_folder_missing|thumbnail_folder_missing/,
      );
      // The whole photos folder by its pool path, and a folder inside it by its own path, stay refused.
      await assert.rejects(move.review('/mnt/cache/photo', 'thumbs', true), /media_move_overlap/);
      await assert.rejects(move.review('/mnt/user/photo/other', 'thumbs', true), /thumbnail_folder_inside_library/);
      // A folder inside where thumbnails are now, reached by the pool path, would be copied into itself.
      await assert.rejects(move.review('/mnt/cache/photo/thumbs/empty', 'thumbs', true), /media_move_overlap/);
      store.set('installation', {
        ...installation,
        mounts: [{ ...installation.mounts[0], source: '/mnt/user/photo' }, { type: 'bind', source: '/mnt/user/previews/thumbs', target: '/data/thumbs', readOnly: false }],
      });
      await assert.rejects(move.review('/mnt/cache/previews/thumbs/empty', 'thumbs', true), /media_move_overlap/);
      await assert.rejects(move.review('/mnt/cache/previews', 'thumbs', true), /media_move_overlap/);
      // The same folder by its pool path is not an overlap: it goes on to the same-folder test.
      await assert.rejects(
        move.review('/mnt/cache/previews/thumbs', 'thumbs', true),
        /media_folder_missing|thumbnail_folder_missing/,
      );
      await assert.rejects(move.review(join(directory, 'database', 'thumbs'), 'thumbs', true), /media_move_overlap/);
    } finally {
      if (platform === undefined) delete process.env.MANAGER_PLATFORM;
      else process.env.MANAGER_PLATFORM = platform;
    }
  } finally {
    store.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test('move configuration changes exactly the reviewed media mapping and preserves database/settings', async () => {
  const original = {
    services: {
      'frameleaf-server': {
        image: 'immutable',
        environment: { secret: 'retained' },
        volumes: [
          { type: 'bind', source: '/old', target: '/data', read_only: false },
          {
            type: 'bind',
            source: '/private-token',
            target: '/run/token',
            read_only: true,
          },
        ],
      },
      database: {
        image: 'postgres-pin',
        volumes: [{ source: '/postgres', target: '/var/lib/postgresql' }],
      },
    },
  };
  const changed = LibraryMove.configuration(
    original,
    { type: 'bind', source: '/old', target: '/data', readOnly: false },
    '/new',
  );
  assert.equal(changed.services['frameleaf-server'].volumes[0].source, '/new');
  // Compose reads a bare `$` as a variable, so both sides of the mapping carry it doubled.
  const dollars = structuredClone(original);
  dollars.services['frameleaf-server'].volumes[0].source = '/o$$ld';
  const moved = LibraryMove.configuration(dollars, { type: 'bind', source: '/o$ld', target: '/data', readOnly: false }, '/n$w');
  assert.equal(moved.services['frameleaf-server'].volumes[0].source, '/n$$w');
  assert.deepEqual(changed.services.database, original.services.database);
  assert.deepEqual(changed.services['frameleaf-server'].environment, original.services['frameleaf-server'].environment);
  assert.deepEqual(changed.services['frameleaf-server'].volumes[1], original.services['frameleaf-server'].volumes[1]);
  assert.equal(original.services['frameleaf-server'].volumes[0].source, '/old');
  assert.throws(
    () =>
      LibraryMove.configuration(
        original,
        {
          type: 'bind',
          source: '/different',
          target: '/data',
          readOnly: false,
        },
        '/new',
      ),
    /media_mapping_changed/,
  );
});

test('post-start rollback is refused', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'manager-move-'));
  const store = new Store(directory);
  const original = {
    id: 'a'.repeat(12),
    mounts: [],
  } as unknown as Installation;
  store.set('installation', original);
  const { operation } = store.start('move-library', 'key', {});
  operation.receipts['move-writes-intent'] = true;
  store.save(operation);
  const move = new LibraryMove(store, {} as any, {} as any, {} as any, directory, '/backups');
  try {
    await assert.rejects(move.recover(operation), /media_move_reverse_required/);
  } finally {
    store.close();
    await rm(directory, { recursive: true, force: true });
  }
});

/** The server's FL-360 pause as the Manager sees it: durable across stack restarts, refused while stopped. */
class FakeServerPause implements ServerPause {
  state: { operationId: string } | null = null;
  busy = 0;
  calls: string[] = [];
  constructor(private running: () => boolean) {}
  private check() {
    if (!this.running()) throw new Refusal('application_unavailable');
  }
  private report() {
    return {
      paused: !!this.state,
      operationId: this.state?.operationId ?? null,
      drained: !!this.state && this.busy === 0,
      activeJobs: this.busy,
      writesInFlight: 0,
    };
  }
  async pause(operationId: string) {
    this.check();
    this.calls.push('pause');
    if (this.state && this.state.operationId !== operationId) throw new Refusal('pause_conflict');
    this.state = { operationId };
    return this.report();
  }
  async status() {
    this.check();
    this.calls.push('status');
    if (this.busy > 0) this.busy--;
    return this.report();
  }
  async resume(operationId: string) {
    this.check();
    this.calls.push('resume');
    if (this.state?.operationId === operationId) this.state = null;
    return this.report();
  }
}

async function movingFixture(
  run: (
    move: LibraryMove,
    store: Store,
    root: string,
    source: string,
    step: any,
    checkpoint: any,
    server: FakeServerPause,
    containers: any[],
  ) => Promise<void>,
  /** FL-1320: thumbnails on their own drive, bind-mounted at /data/thumbs. */
  thumbnails?: string,
) {
  const base = await realpath(await mkdtemp(join(tmpdir(), 'manager-move-runtime-')));
  const directory = join(base, 'state'),
    source = join(base, 'original'),
    root = join(base, 'new-drive');
  await mkdir(source);
  await mkdir(root);
  await writeFile(join(source, 'photo'), 'unchanged-original');
  const thumbnailMount = thumbnails && { type: 'bind' as const, source: join(base, thumbnails), target: '/data/thumbs', readOnly: false };
  if (thumbnailMount) {
    await mkdir(thumbnailMount.source);
    await writeFile(join(thumbnailMount.source, 'thumb.webp'), 'thumbnail on the fast drive');
    // What the photos folder still holds under the mount point: never what the server reads.
    await mkdir(join(source, 'thumbs'));
    await writeFile(join(source, 'thumbs', 'thumb.webp'), 'stale thumbnail');
  }
  const store = new Store(directory);
  await mkdir(join(directory, 'stack'));
  const current = {
    id: 'a'.repeat(12),
    project: 'frameleaf-' + 'a'.repeat(12),
    mounts: [{ type: 'bind', source, target: '/data', readOnly: false }, ...(thumbnailMount ? [thumbnailMount] : [])],
    databaseRoot: join(base, 'database'),
    databasePath: join(base, 'database', 'pg'),
  } as Installation;
  store.set('installation', current);
  await writeFile(
    join(directory, 'stack', 'compose.json'),
    JSON.stringify({
      services: {
        'frameleaf-server': {
          volumes: current.mounts.map((m) => ({ type: 'bind', source: m.source, target: m.target, read_only: false })),
        },
        database: { image: 'preserved' },
      },
    }),
  );
  const containers: any[] = [
    {
      Id: 'c'.repeat(64),
      Image: 'sha256:' + 'd'.repeat(64),
      State: { Running: true, Health: { Status: 'healthy' } },
      Config: {
        Env: ['MANAGER_DATA=' + directory],
        Labels: { 'app.frameleaf.manager.role': 'controller' },
      },
    },
    ...['frameleaf-server', 'database'].map((service, index) => ({
      Id: String(index + 1).repeat(64),
      State: { Running: true, Health: { Status: 'healthy' } },
      Config: {
        Env: [],
        Labels: {
          'app.frameleaf.manager': current.id,
          'com.docker.compose.service': service,
        },
      },
      HostConfig: {
        RestartPolicy: { Name: 'unless-stopped', MaximumRetryCount: 0 },
      },
      Mounts:
        service === 'frameleaf-server'
          ? current.mounts.map((m) => ({ Type: 'bind', Source: m.source, Destination: m.target, RW: true }))
          : [],
    })),
  ];
  const docker: any = {
    inventory: async () => containers,
    checked: [] as string[],
    node: async (id: string, script: string, args: string[]) => {
      const c = containers.find((c) => c.Id === id);
      docker.checked.push(...JSON.parse(args[1]).map((entry: { path: string }) => entry.path));
      return execFileSync(process.execPath, ['-e', script, '--', c.Mounts[0].Source, args[1]], { encoding: 'utf8' });
    },
    restartPolicy: async (id: string, policy: string) => {
      containers.find((c) => c.Id === id).HostConfig.RestartPolicy.Name = policy;
    },
    compose: async (_path: string, _project: string, _action: string, services?: string[]) => {
      for (const c of containers.filter(
        (c) =>
          c.Config.Labels['app.frameleaf.manager'] &&
          (!services || services.includes(c.Config.Labels['com.docker.compose.service'])),
      )) {
        c.State.Running = true;
        if (c.Mounts.length)
          c.Mounts[0].Source = JSON.parse(await readFile(join(directory, 'stack', 'compose.json'), 'utf8')).services[
            'frameleaf-server'
          ].volumes[0].source;
      }
    },
  };
  const fencing: any = {
    warnMediaWriters: async () => {},
    stopInstallation: async () => {
      for (const c of containers.filter((c) => c.Config.Labels['app.frameleaf.manager'])) {
        c.State.Running = false;
        c.HostConfig.RestartPolicy.Name = 'no';
      }
    },
    verifyInstallation: async () => {
      if (containers.some((c) => c.Config.Labels['app.frameleaf.manager'] && c.State.Running))
        throw new Refusal('previous_installation_not_fenced');
    },
  };
  const execute: any = async (_binary: string, args: string[]) => {
    if (args[0] === 'inspect') {
      const c = containers.find((c) => c.Name === args[1]);
      if (!c) throw new Refusal('docker_operation_failed');
      return JSON.stringify([c]);
    }
    if (args[0] === 'rm') {
      containers.splice(
        containers.findIndex((c) => c.Id === args[1]),
        1,
      );
      return '';
    }
    const name = args[args.indexOf('--name') + 1],
      label = args[args.indexOf('--label') + 1];
    const c = {
      Id: sha256(name),
      Name: name,
      Image: containers[0].Image,
      State: { Running: true, Health: { Status: 'healthy' } },
      Config: {
        Labels: { 'app.frameleaf.move': label.split('=')[1] },
        Env: [],
      },
    };
    containers.push(c);
    const mounts = args.filter((_arg, index) => args[index - 1] === '--mount');
    const from = mounts[0].split(',')[1].slice(7),
      to = mounts[1].split(',')[1].slice(7),
      state = mounts[2].split(',')[1].slice(7);
    const manifest = join(state, 'manifest.json');
    try {
      const action = args.at(-1);
      const receipt =
        action === 'measure'
          ? await worker.measure(from, state)
          : action === 'freeze'
            ? await worker.freeze(from, manifest)
            : await worker[action](from, to, manifest, join(state, 'cancel'));
      return JSON.stringify(receipt);
    } finally {
      c.State.Running = false;
    }
  };
  const server = new FakeServerPause(
    () => containers.find((c) => c.Config.Labels['com.docker.compose.service'] === 'frameleaf-server').State.Running,
  );
  const move = new LibraryMove(
    store,
    docker,
    fencing,
    { validate: async () => {} } as any,
    directory,
    join(base, 'backups'),
    execute,
    server,
    { timeoutMs: 200, intervalMs: 1 },
  );
  // Host mount authority is separately exercised by the existing storage tests; this fixture tests the journal with real file copying.
  (move as any).physicalPaths = async () => {};
  const step = (operation: any, crash?: string) => async (name: string, action: any) => {
    if (operation.completed.includes(name)) return operation.receipts[name];
    operation.step = name;
    store.save(operation);
    const receipt = await action();
    if (crash === name) throw new Error('lost acknowledgement');
    operation.receipts[name] = receipt;
    operation.completed.push(name);
    operation.step = null;
    store.save(operation);
    return receipt;
  };
  const checkpoint = (id: string) => async () => {
    const path = join(directory, 'checkpoints', id);
    await mkdir(path, { recursive: true });
    await writeFile(join(path, 'compose.json'), await readFile(join(directory, 'stack', 'compose.json')));
    return 'verified-fixture-snapshot';
  };
  try {
    await run(move, store, root, source, step, checkpoint, server, containers);
  } finally {
    store.close();
    await rm(base, { recursive: true, force: true });
  }
}

for (const crash of [
  'move-stop-writers',
  'move-checkpoint',
  'move-fence-stack',
  'move-freeze',
  'move-copy',
  'move-switch',
  'move-start',
]) {
  test(`lost acknowledgement at ${crash} resumes without losing originals or changing PostgreSQL`, async () => {
    await movingFixture(async (move, store, root, source, step, checkpoint, server) => {
      const review = await move.review(root);
      assert.equal(review.available, true);
      const { operation } = move.start(review.id, 'request');
      assert.equal(move.start(review.id, 'request').created, false);
      await assert.rejects(
        move.run(operation, step(operation, crash), checkpoint(operation.id), async () => ({
          verificationPassed: true,
          phase: 'complete',
        })),
        /lost acknowledgement/,
      );
      const resumed = store.history()[0];
      await move.run(resumed, step(resumed), checkpoint(resumed.id), async () => ({
        verificationPassed: true,
        phase: 'complete',
      }));
      const next = store.get<Installation>('installation')!;
      assert.notEqual(next.mounts[0].source, source);
      assert.equal(await readFile(join(source, 'photo'), 'utf8'), 'unchanged-original');
      assert.equal(await readFile(join(next.mounts[0].source, 'photo'), 'utf8'), 'unchanged-original');
      assert.equal(next.databasePath, join(root, '..', 'database', 'pg'));
      await assert.rejects(move.recover(resumed), /media_move_reverse_required/);
      assert.equal(server.state, null, 'uploads and jobs resume after the move');
      assert.ok(server.calls.includes('pause'));
    });
  });
}
test('FL-2066: the folder markers Frameleaf rewrites at start do not fail a library move', async () => {
  await movingFixture(async (move, store, root, source, step, checkpoint) => {
    // In each folder the marker sorts before the files, so it was the first upload and the first thumbnail picked.
    const folders = { library: 'a.jpg', thumbs: 'a.webp', upload: 'a.heic' };
    for (const [folder, file] of Object.entries(folders)) {
      await mkdir(join(source, folder));
      await writeFile(join(source, folder, '.frameleaf'), '1700000000000');
      await writeFile(join(source, folder, file), `original ${file}`);
    }
    const review = await move.review(root);
    const { operation } = move.start(review.id, 'request');
    const docker = (move as any).docker;
    const compose = docker.compose;
    docker.compose = async (path: string, project: string, action: string, services?: string[]) => {
      await compose(path, project, action, services);
      // The checkpoint starts only the database; the server rewrites each storage folder's marker on every start.
      if (services && !services.includes('frameleaf-server')) return;
      const library = store.get<Installation>('installation')!.mounts[0].source;
      for (const folder of Object.keys(folders)) await writeFile(join(library, folder, '.frameleaf'), '1800000000000');
    };
    await move.run(operation, step(operation), checkpoint(operation.id), async () => ({
      verificationPassed: true,
      phase: 'complete',
    }));
    assert.notEqual(store.get<Installation>('installation')!.mounts[0].source, source);
    // Only the markers are left out: the photos and thumbnails are still read back, an upload and a thumbnail first.
    assert.deepEqual(docker.checked, ['upload/a.heic', 'thumbs/a.webp', 'library/a.jpg', 'photo']);
  });
});

test('stop before switching safely restores the old mapping and retains the copied destination', async () => {
  await movingFixture(async (move, store, root, source, step, checkpoint, server) => {
    const review = await move.review(root),
      { operation } = move.start(review.id, 'request');
    await assert.rejects(
      move.run(operation, step(operation, 'move-copy'), checkpoint(operation.id), async () => ({
        verificationPassed: true,
        phase: 'complete',
      })),
      /lost acknowledgement/,
    );
    await move.stop(operation);
    await move.recover(operation);
    assert.equal(store.get<Installation>('installation')!.mounts[0].source, source);
    assert.equal(server.state, null, 'a stopped move resumes uploads and jobs on the original folder');
    assert.ok(server.calls.includes('resume'));
    assert.equal(await readFile(join(source, 'photo'), 'utf8'), 'unchanged-original');
    assert.equal(
      await readFile(join(root, `frameleaf-${'a'.repeat(12)}-media-${operation.id}`, 'photo'), 'utf8'),
      'unchanged-original',
    );
  });
});

test('a server without the library move pause refuses the move before taking its operation lock', async () => {
  await movingFixture(async (move, store, root, source) => {
    (move as any).server = undefined;
    const review = await move.review(root);
    assert.equal(review.available, false);
    assert.throws(() => move.start(review.id, 'request'), /media_quiescence_unavailable/);
    assert.equal(store.history().length, 0);
    assert.equal(await readFile(join(source, 'photo'), 'utf8'), 'unchanged-original');
  });
});

test('the move waits until uploads and jobs have drained before stopping anything', async () => {
  await movingFixture(async (move, store, root, _source, step, checkpoint, server, containers) => {
    const review = await move.review(root),
      { operation } = move.start(review.id, 'request');
    server.busy = 3;
    const stop = (move as any).fencing.stopInstallation;
    let drainedAtStop: boolean | undefined;
    (move as any).fencing.stopInstallation = async (installation: Installation) => {
      if (drainedAtStop === undefined) drainedAtStop = server.busy === 0 && !!server.state;
      await stop(installation);
    };
    await move.run(operation, step(operation), checkpoint(operation.id), async () => ({
      verificationPassed: true,
      phase: 'complete',
    }));
    assert.equal(drainedAtStop, true);
    const paused = server.calls.indexOf('pause');
    assert.deepEqual(server.calls.slice(paused, paused + 4), ['pause', 'status', 'status', 'status']);
    assert.equal(server.calls.at(-1), 'resume');
    assert.equal(server.state, null);
    assert.ok(containers.every((c) => c.State.Running));
  });
});

test('a drain that does not finish in time resumes the server and stops nothing', async () => {
  await movingFixture(async (move, store, root, source, step, checkpoint, server, containers) => {
    server.busy = Number.POSITIVE_INFINITY;
    const review = await move.review(root),
      { operation } = move.start(review.id, 'request');
    await assert.rejects(
      move.run(operation, step(operation), checkpoint(operation.id), async () => ({
        verificationPassed: true,
        phase: 'complete',
      })),
      /media_quiescence_timeout/,
    );
    assert.equal(server.state, null);
    assert.equal(server.calls.at(-1), 'resume');
    assert.ok(containers.every((c) => c.State.Running), 'no container was stopped');
    assert.equal(operation.receipts['move-writer-policies'], undefined);
    assert.equal(store.get<Installation>('installation')!.mounts[0].source, source);
  });
});

test('a failed check after the switch still resumes uploads and jobs', async () => {
  await movingFixture(async (move, store, root, _source, step, checkpoint, server) => {
    const review = await move.review(root),
      { operation } = move.start(review.id, 'request');
    await assert.rejects(
      move.run(operation, step(operation), checkpoint(operation.id), async () => ({
        verificationPassed: false,
        phase: 'needs-attention',
      })),
      /media_move_library_needs_attention/,
    );
    assert.equal(server.state, null);
    assert.equal(operation.receipts['move-server-resumed'], true);
  });
});

test('host bind aliases resolve to the same physical backing path', () => {
  const mounts = filesystemMounts(
    '1 0 8:1 / /disk rw - ext4 /dev/sda rw\n2 0 8:1 /library /alias/library rw - ext4 /dev/sda rw',
  );
  assert.deepEqual(
    LibraryMove.backing('/disk/library/photo', mounts),
    LibraryMove.backing('/alias/library/photo', mounts),
  );
});

test('accepted cancellation while start fencing awaits cannot start writers', async () => {
  await movingFixture(async (move, store, root, source, step, checkpoint) => {
    const review = await move.review(root),
      { operation } = move.start(review.id, 'request');
    (move as any).fencing.warnMediaWriters = async () => {
      if (operation.step === 'move-start') await move.stop(operation);
    };
    await assert.rejects(
      move.run(operation, step(operation), checkpoint(operation.id), async () => ({
        verificationPassed: true,
        phase: 'complete',
      })),
      /media_move_cancelled/,
    );
    assert.equal(operation.receipts['move-writes-intent'], undefined);
    await move.recover(operation);
    assert.equal(store.get<Installation>('installation')!.mounts[0].source, source);
  });
});

test('recovery with lost restart acknowledgement does not reject or overwrite new original writes', async () => {
  await movingFixture(async (move, store, root, source, step, checkpoint) => {
    const review = await move.review(root),
      { operation } = move.start(review.id, 'request');
    await assert.rejects(
      move.run(operation, step(operation, 'move-copy'), checkpoint(operation.id), async () => ({
        verificationPassed: true,
        phase: 'complete',
      })),
      /lost acknowledgement/,
    );
    await move.stop(operation);
    const compose = (move as any).docker.compose;
    let fail = true;
    (move as any).docker.compose = async (...args: any[]) => {
      await compose(...args);
      if (fail) {
        fail = false;
        await writeFile(join(source, 'photo'), 'new original write');
        throw new Error('restart response lost');
      }
    };
    await assert.rejects(move.recover(operation), /restart response lost/);
    const resumed = store.history()[0];
    await move.run(resumed, step(resumed), checkpoint(resumed.id), async () => ({
      verificationPassed: true,
      phase: 'complete',
    }));
    assert.equal(await readFile(join(source, 'photo'), 'utf8'), 'new original write');
    assert.equal(resumed.receipts['cancelled'], 'media_move_cancelled_original_retained');
  });
});

test('a failed media copy keeps its own error when cleanup finds no container', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'manager-move-copy-'));
  const store = new Store(directory);
  const controller = {
    Image: `sha256:${'b'.repeat(64)}`,
    State: { Running: true },
    Config: { Labels: { 'app.frameleaf.manager.role': 'controller' }, Env: [`MANAGER_DATA=${directory}`] },
  };
  const calls: string[] = [];
  const execute = async (_binary: string, args: string[]) => {
    calls.push(args[0]);
    if (args[0] === 'run') throw new Error('copy failed');
    throw new Refusal('docker_operation_failed', 503);
  };
  const move = new LibraryMove(
    store,
    { inventory: async () => [controller] } as any,
    {} as any,
    {} as any,
    directory,
    '/backups',
    execute as any,
  );
  const review = { id: 'c'.repeat(36), current: { mounts: [{ source: join(directory, 'media') }] } };
  try {
    await assert.rejects((move as any).helper('copy', review, join(directory, 'target')), /copy failed/);
    assert.deepEqual(calls, ['inspect', 'run', 'inspect']);
  } finally {
    store.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test('a copier receipt error survives a failed container cleanup', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'manager-move-receipt-'));
  const store = new Store(directory);
  const image = `sha256:${'b'.repeat(64)}`;
  const reviewId = 'd'.repeat(36);
  const controller = {
    Image: image,
    State: { Running: true },
    Config: { Labels: { 'app.frameleaf.manager.role': 'controller' }, Env: [`MANAGER_DATA=${directory}`] },
  };
  let inspections = 0;
  const execute = async (_binary: string, args: string[]) => {
    if (args[0] === 'run') return JSON.stringify({ error: 'media_copy_mismatch' });
    if (args[0] === 'rm') throw new Refusal('docker_operation_failed', 503);
    if (++inspections === 1) throw new Refusal('docker_operation_failed', 503);
    return JSON.stringify([
      { Id: 'e'.repeat(64), Image: image, State: { Running: false }, Config: { Labels: { 'app.frameleaf.move': reviewId } } },
    ]);
  };
  const move = new LibraryMove(
    store,
    { inventory: async () => [controller] } as any,
    {} as any,
    {} as any,
    directory,
    '/backups',
    execute as any,
  );
  const review = { id: reviewId, current: { mounts: [{ source: join(directory, 'media') }] } };
  try {
    await assert.rejects((move as any).helper('copy', review, join(directory, 'target')), /media_copy_mismatch/);
  } finally {
    store.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test('with thumbnails on their own drive, a move copies only the photos folder and keeps the thumbnail mount', async () => {
  await movingFixture(async (move, store, root, source, step, checkpoint, _server, containers) => {
    const before = store.get<Installation>('installation')!;
    const thumbnails = before.mounts[1];
    assert.equal(thumbnails.target, '/data/thumbs');
    const review = await move.review(root);
    const { operation } = move.start(review.id, 'request');
    await move.run(operation, step(operation), checkpoint(operation.id), async () => ({
      verificationPassed: true,
      phase: 'complete',
    }));
    const next = store.get<Installation>('installation')!;
    assert.notEqual(next.mounts[0].source, source);
    assert.deepEqual(next.mounts[1], thumbnails, 'the thumbnail mount and its drive are unchanged');
    assert.equal(next.mounts.length, 2);
    const stack = JSON.parse(await readFile(join(root, '..', 'state', 'stack', 'compose.json'), 'utf8'));
    assert.deepEqual(
      stack.services['frameleaf-server'].volumes.map((v: any) => [v.source, v.target]),
      [[next.mounts[0].source, '/data'], [thumbnails.source, '/data/thumbs']],
    );
    assert.equal(await readFile(join(thumbnails.source, 'thumb.webp'), 'utf8'), 'thumbnail on the fast drive');
    assert.equal(await readFile(join(next.mounts[0].source, 'photo'), 'utf8'), 'unchanged-original');
    const docker = (move as any).docker;
    assert.ok(docker.checked.includes('photo'));
    assert.equal(
      docker.checked.some((path: string) => path.startsWith('thumbs/')),
      false,
      'the server reads /data/thumbs from the thumbnail drive, so the copied folder is not checked there',
    );
    // The server must still have its thumbnail mount after the move.
    const server = containers.find((c) => c.Config.Labels['com.docker.compose.service'] === 'frameleaf-server');
    assert.ok(server.Mounts.some((m: any) => m.Source === thumbnails.source && m.Destination === '/data/thumbs'));
  }, 'fast-thumbs');
});

test('a move refuses a missing thumbnails drive and a destination inside the thumbnail folder before stopping anything', async () => {
  await movingFixture(async (move, store, root, _source, _step, _checkpoint, server) => {
    const thumbnails = store.get<Installation>('installation')!.mounts[1];
    await assert.rejects(move.review(join(thumbnails.source)), /media_move_overlap/);
    await rm(thumbnails.source, { recursive: true });
    await assert.rejects(move.review(root), /thumbnail_folder_missing/);
    assert.deepEqual(server.calls, []);
    assert.equal(store.history().length, 0);
    // A second thumbnail mount, or one before the library, is not a layout a move understands.
    const current = store.get<Installation>('installation')!;
    store.set('installation', { ...current, mounts: [current.mounts[1], current.mounts[0]] });
    await assert.rejects(move.review(root), /unsupported_media_mappings/);
  }, 'fast-thumbs');
});

test('a folder reached two ways is recognised by a file made in one and seen in the other', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'manager-same-folder-'));
  const [thumbs, elsewhere, alias] = [join(directory, 'thumbs'), join(directory, 'elsewhere'), join(directory, 'alias')];
  await mkdir(thumbs);
  await mkdir(elsewhere);
  await symlink(thumbs, alias);
  assert.equal(await sameFolder(alias, thumbs), true);
  assert.equal(await sameFolder(thumbs, alias), true);
  assert.equal(await sameFolder(elsewhere, thumbs), false);
  // The test file never stays behind, in either folder.
  assert.deepEqual([await readdir(thumbs), await readdir(elsewhere)], [[], []]);
  await assert.rejects(sameFolder(join(directory, 'missing'), thumbs), /storage_permissions/);
});
