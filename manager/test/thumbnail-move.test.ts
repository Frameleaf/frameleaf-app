import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, readdir, readlink, rm, realpath, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRequire } from 'node:module';
import { execFileSync } from 'node:child_process';
import { Store } from '../src/store.js';
import { LibraryMove, type ServerPause } from '../src/library-move.js';
import { Operations } from '../src/operations.js';
import { Refusal, sha256, type Installation, type Mount } from '../src/contracts.js';
import { THUMBNAIL_TARGET } from '../src/mounts.js';
import { folderSize } from '../src/folder-size.js';

const worker = createRequire(import.meta.url)('../media-copy.cjs');
const ID = 'a'.repeat(12);
const OWNER = '11111111-1111-4111-8111-111111111111',
  PHOTO = 'abcd2222-2222-4222-8222-222222222222';
/** Where the server keeps a photo's thumbnails, and their names (StorageCore.getImagePath). */
const FOLDER = [OWNER, 'ab', 'cd'],
  THUMBNAIL = [...FOLDER, `${PHOTO}_thumbnail.webp`],
  PREVIEW = [...FOLDER, `${PHOTO}_preview.jpeg`];
const status = async () => ({ verificationPassed: true, phase: 'complete' });

/** The FL-360 pause as the Manager sees it: refused while the server is stopped. */
class FakeServerPause implements ServerPause {
  state: { operationId: string } | null = null;
  calls: string[] = [];
  constructor(private running: () => boolean) {}
  private report() {
    return { paused: !!this.state, operationId: this.state?.operationId ?? null, drained: !!this.state, activeJobs: 0, writesInFlight: 0 };
  }
  private check() {
    if (!this.running()) throw new Refusal('application_unavailable');
  }
  async pause(operationId: string) {
    this.check();
    this.calls.push('pause');
    this.state = { operationId };
    return this.report();
  }
  async status() {
    this.check();
    return this.report();
  }
  async resume(operationId: string) {
    this.check();
    this.calls.push('resume');
    if (this.state?.operationId === operationId) this.state = null;
    return this.report();
  }
}

type Context = {
  move: LibraryMove;
  store: Store;
  base: string;
  photos: string;
  thumbs: string;
  root: string;
  directory: string;
  server: FakeServerPause;
  containers: any[];
  step: (operation: any, crash?: string) => (name: string, action: () => Promise<unknown>) => Promise<any>;
  checkpoint: (id: string) => () => Promise<string>;
  compose: () => Promise<any>;
};

/**
 * A library with photos and thumbnails on real folders, copied by the real helper. `own`: thumbnails already have a
 * folder of their own (FL-1320), else they are in the photos folder's `thumbs`.
 */
async function fixture(run: (context: Context) => Promise<void>, own = false, unmakeable: string[] = []) {
  const base = await realpath(await mkdtemp(join(tmpdir(), 'manager-thumbnail-move-')));
  const directory = join(base, 'state'),
    photos = join(base, 'photos'),
    root = join(base, 'fast-drive');
  const thumbs = own ? join(base, 'old-fast') : join(photos, 'thumbs');
  await mkdir(photos);
  await mkdir(root);
  await writeFile(join(photos, 'photo.jpg'), 'original photo');
  await mkdir(join(thumbs, ...FOLDER), { recursive: true });
  await writeFile(join(thumbs, '.frameleaf'), '1700000000000');
  await writeFile(join(thumbs, ...THUMBNAIL), 'thumbnail one');
  await writeFile(join(thumbs, ...PREVIEW), 'preview one, a little larger');
  // FL-2050: every library that has drawn a map holds the server's own landmark-icon link.
  await mkdir(join(thumbs, '.landmark-icons', 'v1'), { recursive: true });
  await writeFile(join(thumbs, '.landmark-icons', 'v1', 'icons.json'), '{}');
  await symlink('v1', join(thumbs, '.landmark-icons', 'current'));
  const store = new Store(directory);
  await mkdir(join(directory, 'stack'));
  const mounts: Mount[] = [
    { type: 'bind', source: photos, target: '/data', readOnly: false },
    ...(own ? [{ type: 'bind' as const, source: thumbs, target: THUMBNAIL_TARGET, readOnly: false }] : []),
  ];
  const current = {
    id: ID,
    project: `frameleaf-${ID}`,
    mounts,
    databaseRoot: join(base, 'database'),
    databasePath: join(base, 'database', 'pg'),
  } as Installation;
  store.set('installation', current);
  const composePath = join(directory, 'stack', 'compose.json');
  await writeFile(
    composePath,
    JSON.stringify({
      services: {
        'frameleaf-server': {
          volumes: [
            ...mounts.map((m) => ({ type: 'bind', source: m.source, target: m.target, read_only: false, bind: { create_host_path: false } })),
            { type: 'bind', source: join(directory, 'manager-token'), target: '/run/frameleaf/manager-token', read_only: true },
          ],
        },
        database: { image: 'preserved' },
      },
    }),
  );
  const compose = async () => JSON.parse(await readFile(composePath, 'utf8'));
  /** What Docker gives the server: every bind in compose.json, as the host sees it. */
  const serverMounts = async () =>
    (await compose()).services['frameleaf-server'].volumes.map((v: any) => ({ Type: 'bind', Source: v.source, Destination: v.target, RW: !v.read_only }));
  const containers: any[] = [
    {
      Id: 'c'.repeat(64),
      Image: 'sha256:' + 'd'.repeat(64),
      State: { Running: true },
      Config: { Env: ['MANAGER_DATA=' + directory], Labels: { 'app.frameleaf.manager.role': 'controller' } },
    },
    ...['frameleaf-server', 'database'].map((service, index) => ({
      Id: String(index + 1).repeat(64),
      State: { Running: true, Health: { Status: 'healthy' } },
      Config: { Env: [], Labels: { 'app.frameleaf.manager': ID, 'com.docker.compose.service': service } },
      HostConfig: { RestartPolicy: { Name: 'unless-stopped', MaximumRetryCount: 0 } },
      Mounts: [],
    })),
  ];
  containers[1].Mounts = await serverMounts();
  const docker: any = {
    inventory: async () => containers,
    checked: [] as string[],
    // Runs the server's read-back check against the host folder Docker would show at that container path.
    node: async (id: string, script: string, args: string[]) => {
      const c = containers.find((c) => c.Id === id);
      const mount = c.Mounts.filter((m: any) => args[0] === m.Destination)[0];
      docker.checked.push(...JSON.parse(args[1]).map((entry: { path: string }) => entry.path));
      return execFileSync(process.execPath, ['-e', script, '--', mount.Source, args[1]], { encoding: 'utf8' });
    },
    restartPolicy: async (id: string, policy: string) => {
      containers.find((c) => c.Id === id).HostConfig.RestartPolicy.Name = policy;
    },
    compose: async (_path: string, _project: string, _action: string, services?: string[]) => {
      for (const c of containers.filter(
        (c) => c.Config.Labels['app.frameleaf.manager'] && (!services || services.includes(c.Config.Labels['com.docker.compose.service'])),
      )) {
        c.State.Running = true;
        if (c.Config.Labels['com.docker.compose.service'] === 'frameleaf-server') c.Mounts = await serverMounts();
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
  // The isolated copy helper, run in this process on the folders it would mount.
  const execute: any = async (_binary: string, args: string[]) => {
    if (args[0] === 'inspect') {
      const c = containers.find((c) => c.Name === args[1]);
      if (!c) throw new Refusal('docker_operation_failed');
      return JSON.stringify([c]);
    }
    if (args[0] === 'rm') {
      containers.splice(containers.findIndex((c) => c.Id === args[1]), 1);
      return '';
    }
    const name = args[args.indexOf('--name') + 1],
      label = args[args.indexOf('--label') + 1];
    const c = {
      Id: sha256(name),
      Name: name,
      Image: containers[0].Image,
      State: { Running: true },
      Config: { Labels: { 'app.frameleaf.move': label.split('=')[1] }, Env: [] },
    };
    containers.push(c);
    const binds = args.filter((_arg, index) => args[index - 1] === '--mount').map((m) => m.split(',')[1].slice(7));
    const [from, to, state] = binds;
    const manifest = join(state, 'manifest.json');
    try {
      const action = args.at(-1)!;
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
  const move = new LibraryMove(store, docker, fencing, { validate: async () => {} } as any, directory, join(base, 'backups'), execute, server, {
    timeoutMs: 200,
    intervalMs: 1,
  }, async () => unmakeable);
  // Host mount authority is covered by the library move tests; this fixture copies real files.
  (move as any).physicalPaths = async () => {};
  const step = (operation: any, crash?: string) => async (name: string, action: () => Promise<unknown>) => {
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
    await writeFile(join(path, 'compose.json'), await readFile(composePath));
    return 'settings';
  };
  try {
    await run({ move, store, base, photos, thumbs, root, directory, server, containers, step, checkpoint, compose });
  } finally {
    store.close();
    await rm(base, { recursive: true, force: true });
  }
}

const destinationOf = (root: string, operationId: string) => join(root, `frameleaf-${ID}-thumbnails-${operationId}`);

test('thumbnails move from the photos folder to a faster drive; the photos are not touched', async () => {
  await fixture(async ({ move, store, photos, thumbs, root, server, step, checkpoint, compose, containers }) => {
    const review = await move.review(root, 'thumbs');
    // The review measures the real folder: four files (the icon link is not one), and their exact size.
    assert.equal(review.kind, 'thumbs');
    assert.equal(review.source, thumbs);
    assert.deepEqual({ files: review.files, bytes: review.bytes }, await folderSize(thumbs));
    assert.equal(review.files, 4);
    // A library move's review can't start a thumbnail move, or the other way around.
    assert.throws(() => move.start(review.id, 'request'), /review_expired/);
    const { operation } = move.start(review.id, 'request', 'thumbs');
    assert.equal(operation.kind, 'move-thumbnails');
    await move.run(operation, step(operation), checkpoint(operation.id), status);

    const destination = destinationOf(root, operation.id);
    const next = store.get<Installation>('installation')!;
    assert.deepEqual(next.mounts, [
      { type: 'bind', source: photos, target: '/data', readOnly: false },
      { type: 'bind', source: destination, target: THUMBNAIL_TARGET, readOnly: false },
    ]);
    // The thumbnails mapping comes straight after the library's, and the library mapping is unchanged.
    const volumes = (await compose()).services['frameleaf-server'].volumes;
    assert.deepEqual(
      volumes.map((v: any) => [v.source, v.target]),
      [[photos, '/data'], [destination, THUMBNAIL_TARGET], [volumes[2].source, '/run/frameleaf/manager-token']],
    );
    assert.equal(await readFile(join(destination, ...THUMBNAIL), 'utf8'), 'thumbnail one');
    assert.equal(await readFile(join(destination, '.frameleaf'), 'utf8'), '1700000000000', 'the marker came with the copy');
    // The landmark icons still load: the link came as a link, naming the copied pack beside it.
    assert.equal(await readlink(join(destination, '.landmark-icons', 'current')), 'v1');
    assert.equal(await readFile(join(destination, '.landmark-icons', 'current', 'icons.json'), 'utf8'), '{}');
    // The photos and the original thumbnails are kept exactly as they were.
    assert.equal(await readFile(join(photos, 'photo.jpg'), 'utf8'), 'original photo');
    assert.equal(await readFile(join(thumbs, ...PREVIEW), 'utf8'), 'preview one, a little larger');
    assert.deepEqual(store.get(`retained-thumbnails:${operation.id}`), { source: thumbs, destination, installation: review.current });
    // The server reads thumbnails back from the new folder, and uploads and jobs resume.
    assert.ok((move as any).docker.checked.includes(THUMBNAIL.join('/')));
    assert.equal(server.state, null);
    assert.deepEqual(server.calls, ['pause', 'resume']);
    assert.ok(containers.filter((c) => c.Config.Labels['app.frameleaf.manager']).every((c) => c.State.Running));
    assert.equal(store.get<Installation>('installation')!.databasePath, review.current.databasePath);
  });
});

test('thumbnails on a folder of their own move to another drive, changing only that mapping', async () => {
  await fixture(
    async ({ move, store, photos, thumbs, root, step, checkpoint, compose }) => {
      const review = await move.review(root, 'thumbs');
      const { operation } = move.start(review.id, 'request', 'thumbs');
      await move.run(operation, step(operation), checkpoint(operation.id), status);
      const destination = destinationOf(root, operation.id);
      assert.deepEqual(
        store.get<Installation>('installation')!.mounts.map((m) => m.source),
        [photos, destination],
      );
      assert.deepEqual(
        (await compose()).services['frameleaf-server'].volumes.filter((v: any) => v.target === THUMBNAIL_TARGET).map((v: any) => v.source),
        [destination],
      );
      assert.equal(await readFile(join(thumbs, ...THUMBNAIL), 'utf8'), 'thumbnail one');
    },
    true,
  );
});

test('FL-2066: the folder marker Frameleaf rewrites at start does not fail a thumbnail move', async () => {
  await fixture(async ({ move, store, root, step, checkpoint }) => {
    const review = await move.review(root, 'thumbs');
    const { operation } = move.start(review.id, 'request', 'thumbs');
    const destination = destinationOf(root, operation.id);
    const docker = (move as any).docker;
    const compose = docker.compose;
    docker.compose = async (...args: unknown[]) => {
      await compose(...args);
      // What the server does in each storage folder on every start.
      await writeFile(join(destination, '.frameleaf'), '1800000000000');
    };
    await move.run(operation, step(operation), checkpoint(operation.id), status);
    assert.equal(store.get<Installation>('installation')!.mounts[1].source, destination);
    assert.equal(await readFile(join(destination, '.frameleaf'), 'utf8'), '1800000000000');
    // Only the marker is left out: every other copied file is still read back.
    assert.deepEqual(docker.checked.sort(), ['.landmark-icons/v1/icons.json', PREVIEW.join('/'), THUMBNAIL.join('/')]);
  });
});

test('FL-2066: a thumbnail that changed in the new folder still fails the move', async () => {
  await fixture(async ({ move, root, step, checkpoint }) => {
    const review = await move.review(root, 'thumbs');
    const { operation } = move.start(review.id, 'request', 'thumbs');
    const docker = (move as any).docker;
    const compose = docker.compose;
    docker.compose = async (...args: unknown[]) => {
      await compose(...args);
      await writeFile(join(destinationOf(root, operation.id), ...THUMBNAIL), 'damaged');
    };
    await assert.rejects(move.run(operation, step(operation), checkpoint(operation.id), status), /Command failed/);
  });
});

for (const crash of ['move-stop-writers', 'move-checkpoint', 'move-fence-stack', 'move-freeze', 'move-copy', 'move-verify', 'move-switch', 'move-start']) {
  test(`a thumbnail move whose ${crash} acknowledgement is lost resumes to the new folder`, async () => {
    await fixture(async ({ move, store, photos, root, step, checkpoint }) => {
      const review = await move.review(root, 'thumbs');
      const { operation } = move.start(review.id, 'request', 'thumbs');
      await assert.rejects(move.run(operation, step(operation, crash), checkpoint(operation.id), status), /lost acknowledgement/);
      const resumed = store.history()[0];
      await move.run(resumed, step(resumed), checkpoint(resumed.id), status);
      const mounts = store.get<Installation>('installation')!.mounts;
      assert.equal(mounts[0].source, photos);
      assert.equal(mounts[1].source, destinationOf(root, operation.id));
      assert.equal(await readFile(join(mounts[1].source, ...THUMBNAIL), 'utf8'), 'thumbnail one');
    });
  });
}

for (const crash of ['move-copy', 'move-verify', 'move-switch']) {
  test(`a thumbnail move interrupted at ${crash} returns to the original folder`, async () => {
    await fixture(async ({ move, store, photos, thumbs, root, server: pause, step, checkpoint, compose, containers }) => {
      const before = await compose();
      const review = await move.review(root, 'thumbs');
      const { operation } = move.start(review.id, 'request', 'thumbs');
      await assert.rejects(move.run(operation, step(operation, crash), checkpoint(operation.id), status), /lost acknowledgement/);
      // Manager restarts: the operation is interrupted, and Cancel safely goes back.
      const interrupted = store.history()[0];
      await move.recover(interrupted);
      assert.equal(interrupted.receipts['cancelled'], 'media_move_cancelled_original_retained');
      assert.deepEqual(store.get<Installation>('installation'), review.current);
      assert.deepEqual(await compose(), before, 'the stack runs on the original folders again');
      const server = containers.find((c) => c.Config.Labels['com.docker.compose.service'] === 'frameleaf-server');
      assert.ok(server.State.Running);
      assert.deepEqual(
        server.Mounts.filter((m: any) => m.Destination.startsWith('/data')).map((m: any) => m.Source),
        [photos],
        'the server reads thumbnails from the photos folder, where they were',
      );
      assert.equal(await readFile(join(thumbs, ...THUMBNAIL), 'utf8'), 'thumbnail one');
      assert.equal(await readFile(join(photos, 'photo.jpg'), 'utf8'), 'original photo');
      assert.equal(interrupted.receipts['move-server-resumed'], true);
      assert.equal(pause.state, null, 'uploads and jobs resume on the original folder');
      // The partial copy is kept, never deleted.
      assert.ok((await readdir(root)).includes(`frameleaf-${ID}-thumbnails-${operation.id}`));
    });
  });
}

test('a thumbnail move once Frameleaf has started on the new folder is not reversed', async () => {
  await fixture(async ({ move, store, root, step, checkpoint }) => {
    const review = await move.review(root, 'thumbs');
    const { operation } = move.start(review.id, 'request', 'thumbs');
    await assert.rejects(
      move.run(operation, step(operation), checkpoint(operation.id), async () => ({ verificationPassed: false, phase: 'needs-attention' })),
      /media_move_library_needs_attention/,
    );
    await assert.rejects(move.recover(store.history()[0]), /media_move_reverse_required/);
  });
});

test('a thumbnail move refuses a folder inside the photos, and a library with no thumbnails folder', async () => {
  await fixture(async ({ move, photos, thumbs }) => {
    await assert.rejects(move.review(join(photos, 'elsewhere'), 'thumbs'), /media_move_overlap/);
    await rm(thumbs, { recursive: true });
    await assert.rejects(move.review(join(photos, '..', 'fast-drive'), 'thumbs'), /thumbnail_folder_missing/);
  });
});

test('the thumbnails mapping is added after the library, or replaces the one there, with $ kept escaped', () => {
  const library: Mount = { type: 'bind', source: '/mnt/user/pho$tos', target: '/data', readOnly: false };
  const compose = {
    services: {
      'frameleaf-server': {
        volumes: [
          { type: 'bind', source: '/mnt/user/pho$$tos', target: '/data', read_only: false },
          { type: 'bind', source: '/token', target: '/run/frameleaf/manager-token', read_only: true },
        ],
      },
    },
  };
  const added = LibraryMove.thumbnailConfiguration(compose, { mounts: [library] } as Installation, '/mnt/cache/thu$mbs');
  assert.deepEqual(added.services['frameleaf-server'].volumes[1], {
    type: 'bind',
    source: '/mnt/cache/thu$$mbs',
    target: THUMBNAIL_TARGET,
    read_only: false,
    bind: { create_host_path: false },
  });
  assert.equal(compose.services['frameleaf-server'].volumes.length, 2, 'the original is not changed');
  const own: Mount = { type: 'bind', source: '/mnt/cache/thu$mbs', target: THUMBNAIL_TARGET, readOnly: false };
  const replaced = LibraryMove.thumbnailConfiguration(added, { mounts: [library, own] } as Installation, '/mnt/ssd/thumbs');
  assert.deepEqual(
    replaced.services['frameleaf-server'].volumes.map((v: any) => v.source),
    ['/mnt/user/pho$$tos', '/mnt/ssd/thumbs', '/token'],
  );
  assert.throws(
    () => LibraryMove.thumbnailConfiguration(compose, { mounts: [{ ...library, source: '/elsewhere' }] } as Installation, '/x'),
    /media_mapping_changed/,
  );
});

/** Operations with only what putting thumbnails back needs: compose.json, the stack and the server's rebuild call. */
async function homeFixture(run: (context: { operations: Operations; store: Store; photos: string; missing: string; directory: string; calls: string[] }) => Promise<void>) {
  const base = await realpath(await mkdtemp(join(tmpdir(), 'manager-thumbnails-home-')));
  const directory = join(base, 'state'),
    photos = join(base, 'photos'),
    missing = join(base, 'unplugged', 'thumbs');
  await mkdir(photos);
  await writeFile(join(photos, 'photo.jpg'), 'original photo');
  const store = new Store(directory);
  await mkdir(join(directory, 'stack'), { recursive: true });
  const installation = {
    id: ID,
    project: `frameleaf-${ID}`,
    mounts: [
      { type: 'bind', source: photos, target: '/data', readOnly: false },
      { type: 'bind', source: missing, target: THUMBNAIL_TARGET, readOnly: false },
    ],
    databaseRoot: join(base, 'database'),
    databasePath: join(base, 'database', 'pg'),
  } as Installation;
  store.set('installation', installation);
  await writeFile(
    join(directory, 'stack', 'compose.json'),
    JSON.stringify({
      services: {
        'frameleaf-server': {
          volumes: [
            { type: 'bind', source: photos, target: '/data', read_only: false },
            { type: 'bind', source: missing, target: THUMBNAIL_TARGET, read_only: false },
            { type: 'bind', source: '/token', target: '/run/frameleaf/manager-token', read_only: true },
          ],
        },
      },
    }),
  );
  const calls: string[] = [];
  const docker = {
    inventory: async () => [],
    compose: async (_directory: string, _project: string, action: string, services: string[] = []) => {
      calls.push([action, ...services].join(' '));
    },
  };
  const operations = new Operations(store, docker as never, {} as never, {} as never, [base], {} as never);
  (operations as any).fencing = { warnMediaWriters: async () => {} };
  // Manager sees every fixture folder, whatever this machine's own mounts are (as the FL-1320 tests do).
  operations.visibility = async () => () => true;
  (operations as any).librarySummary = async () => ({ assets: 412880 });
  (operations as any).serverRequest = async (method: string, path: string) => {
    calls.push(`${method} ${path}`);
    return { queued: true };
  };
  try {
    await run({ operations, store, photos, missing, directory, calls });
  } finally {
    store.close();
    await rm(base, { recursive: true, force: true });
  }
}

async function finished(store: Store, id: string) {
  for (let i = 0; i < 200; i++) {
    const operation = store.history().find((o) => o.id === id)!;
    if (operation.state !== 'running') return operation;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error('the operation did not finish');
}

test('with the thumbnail drive missing, thumbnails go back with the photos and are queued to be made again', async () => {
  await homeFixture(async ({ operations, store, photos, missing, directory, calls }) => {
    const review = await operations.reviewThumbnailsHome();
    assert.deepEqual({ ...review, id: undefined }, { id: undefined, missing, folder: join(photos, 'thumbs'), assets: 412880 });
    const operation = await finished(store, operations.thumbnailsHome(review.id, crypto.randomUUID()).id);
    assert.equal(operation.state, 'complete', String(operation.error));
    assert.deepEqual(operation.completed, ['thumbs-home-switch', 'start', 'thumbs-queue']);
    assert.deepEqual(store.get<Installation>('installation')!.mounts, [{ type: 'bind', source: photos, target: '/data', readOnly: false }]);
    const compose = JSON.parse(await readFile(join(directory, 'stack', 'compose.json'), 'utf8'));
    assert.deepEqual(
      compose.services['frameleaf-server'].volumes.map((v: any) => v.target),
      ['/data', '/run/frameleaf/manager-token'],
    );
    assert.deepEqual(calls, ['stop frameleaf-server', 'up', 'POST library-move/manager/thumbnails']);
    // Only the photos folder's own `thumbs` folder is made, with the server's marker; the photos are untouched.
    assert.deepEqual((await readdir(photos)).sort(), ['photo.jpg', 'thumbs']);
    assert.deepEqual(await readdir(join(photos, 'thumbs')), ['.frameleaf']);
    assert.equal(await readFile(join(photos, 'photo.jpg'), 'utf8'), 'original photo');
    // The missing drive's folder is never recreated on the boot disk.
    await assert.rejects(readFile(join(missing, '..')), /ENOENT/);
  });
});

test('putting thumbnails back is offered only while their drive is missing, and goes forward only', async () => {
  await homeFixture(async ({ operations, store, missing, calls }) => {
    await mkdir(missing, { recursive: true });
    await assert.rejects(operations.reviewThumbnailsHome(), /thumbnail_folder_present/);
    await rm(join(missing, '..'), { recursive: true });
    const review = await operations.reviewThumbnailsHome();
    // The rebuild request fails once (the server is still starting): Resume finishes it, and Cancel is not offered.
    let failed = false;
    const request = (operations as any).serverRequest;
    (operations as any).serverRequest = async (...args: string[]) => {
      if (!failed) {
        failed = true;
        throw new Refusal('application_unavailable');
      }
      return request(...args);
    };
    const operation = await finished(store, operations.thumbnailsHome(review.id, crypto.randomUUID()).id);
    assert.equal(operation.state, 'failed');
    assert.equal(operations.history().find((o) => o.id === operation.id)!.canCancel, false);
    await assert.rejects(operations.recover(operation.id), /thumbnails_home_resume_required/);
    const resumed = await finished(store, operations.resume(operation.id).id);
    assert.equal(resumed.state, 'complete');
    assert.equal(calls.filter((call) => call === 'up').length, 1, 'the finished start is not repeated');
    assert.ok(calls.includes('POST library-move/manager/thumbnails'));
    store.set('installation', { ...store.get<Installation>('installation')!, mounts: store.get<Installation>('installation')!.mounts.slice(0, 1) });
    await assert.rejects(operations.reviewThumbnailsHome(), /thumbnails_already_with_photos/);
  });
});

test('a thumbnail drive that comes back before the switch is used again, and one Manager cannot see is never put back', async () => {
  await homeFixture(async ({ operations, store, photos, missing, directory, calls }) => {
    const before = await readFile(join(directory, 'stack', 'compose.json'), 'utf8');
    const installation = store.get<Installation>('installation');
    const review = await operations.reviewThumbnailsHome();
    await mkdir(missing, { recursive: true });
    const operation = await finished(store, operations.thumbnailsHome(review.id, crypto.randomUUID()).id);
    assert.equal(operation.state, 'complete');
    assert.equal(operation.error, 'thumbnail_folder_present');
    assert.deepEqual(store.get<Installation>('installation'), installation);
    assert.equal(await readFile(join(directory, 'stack', 'compose.json'), 'utf8'), before);
    assert.deepEqual(calls, []);
    assert.deepEqual(await readdir(photos), ['photo.jpg']);
    // A folder only Docker reaches can't be told apart from a missing one: nothing is offered.
    await rm(join(missing, '..'), { recursive: true });
    operations.visibility = async () => (path: string) => path !== missing;
    await assert.rejects(operations.reviewThumbnailsHome(), /thumbnail_folder_not_visible/);
  });
});

test('a missing photos drive stops the thumbnails from being put back', async () => {
  await homeFixture(async ({ operations, photos }) => {
    await rm(photos, { recursive: true });
    await assert.rejects(operations.reviewThumbnailsHome(), /media_folder_missing/);
  });
});

test('the Storage page reports a missing thumbnail drive and measures a thumbnails folder', async () => {
  await homeFixture(async ({ operations, store, photos, missing }) => {
    (operations as any).targetDatabase = async () => ({});
    (operations as any).docker.sql = async (_database: unknown, query: string) => (query.includes('quotaUsageInBytes') ? '1800000000000\n' : '12000000000\n');
    const gone = await operations.storageUsage();
    assert.deepEqual(gone.thumbnails, { path: missing, own: true, missing: true, bytes: null, files: null });
    assert.deepEqual(gone.media, { path: photos, bytes: 1_800_000_000_000 });
    assert.equal(gone.database.bytes, 12_000_000_000);
    store.set('installation', { ...store.get<Installation>('installation')!, mounts: store.get<Installation>('installation')!.mounts.slice(0, 1) });
    await mkdir(join(photos, 'thumbs', 'user'), { recursive: true });
    await writeFile(join(photos, 'thumbs', 'user', 'a.webp'), '12345');
    assert.deepEqual((await operations.storageUsage()).thumbnails, { path: join(photos, 'thumbs'), own: false, missing: false, bytes: null, files: null });
    await operations.measured();
    assert.deepEqual((await operations.storageUsage()).thumbnails, { path: join(photos, 'thumbs'), own: false, missing: false, bytes: 5, files: 1 });
  });
});

test('FL-1784: thumbnails go in exactly the folder picked, which has to be empty', async () => {
  await fixture(async ({ move, store, photos, thumbs, root, step, checkpoint }) => {
    const picked = join(root, 'my thumbnails');
    await mkdir(picked);
    await writeFile(join(picked, 'something-else.txt'), 'not a thumbnail');
    await assert.rejects(move.review(picked, 'thumbs', true), /thumbnail_folder_not_empty/);
    await rm(join(picked, 'something-else.txt'));
    await assert.rejects(move.review(thumbs, 'thumbs', true), /thumbnail_folder_inside_library|thumbnails_already_in_folder/);

    const review = await move.review(picked, 'thumbs', true);
    assert.deepEqual({ exact: review.exact, same: review.same, files: review.files }, { exact: true, same: undefined, files: 4 });
    const { operation } = move.start(review.id, 'request', 'thumbs');
    await move.run(operation, step(operation), checkpoint(operation.id), status);
    // No folder of Manager's own inside it: the thumbnails are in the picked folder itself.
    assert.deepEqual(store.get<Installation>('installation')!.mounts, [
      { type: 'bind', source: photos, target: '/data', readOnly: false },
      { type: 'bind', source: picked, target: THUMBNAIL_TARGET, readOnly: false },
    ]);
    assert.equal(await readFile(join(picked, ...THUMBNAIL), 'utf8'), 'thumbnail one');
    assert.equal(await readFile(join(thumbs, ...THUMBNAIL), 'utf8'), 'thumbnail one', 'the original copy is kept');
  });
});

test('FL-1784: a folder that already holds the thumbnails is switched to with nothing copied', async () => {
  const real = LibraryMove.same;
  await fixture(async ({ move, store, photos, thumbs, root, server, step, checkpoint, compose }) => {
    // One folder by two real paths needs a second mapping, which a test can't make: the test's answer stands in.
    LibraryMove.same = async (chosen, current) => {
      assert.deepEqual([chosen, current], [root, thumbs]);
      return true;
    };
    await writeFile(join(root, 'already-here.webp'), 'a thumbnail this path shows');
    const review = await move.review(root, 'thumbs', true);
    // Counted, not measured: one file here, four by the current path, so three are on another drive.
    assert.deepEqual({ same: review.same, files: review.files, bytes: review.bytes, missingFiles: review.missingFiles }, { same: true, files: 1, bytes: 0, missingFiles: 3 });
    const { operation } = move.start(review.id, 'request', 'thumbs');
    await move.run(operation, step(operation), checkpoint(operation.id), status);
    assert.deepEqual(store.get<Installation>('installation')!.mounts, [
      { type: 'bind', source: photos, target: '/data', readOnly: false },
      { type: 'bind', source: root, target: THUMBNAIL_TARGET, readOnly: false },
    ]);
    assert.deepEqual((await compose()).services['frameleaf-server'].volumes.slice(0, 2).map((v: any) => [v.source, v.target]), [[photos, '/data'], [root, THUMBNAIL_TARGET]]);
    // Nothing was copied in, no step froze or compared anything, and no second copy is recorded as kept.
    assert.deepEqual((await readdir(root)).filter((name) => name !== '.frameleaf'), ['already-here.webp']);
    assert.ok(!operation.completed.some((name) => ['move-freeze', 'move-copy', 'move-verify'].includes(name)));
    assert.ok(!store.get(`retained-thumbnails:${operation.id}`));
    assert.equal(await readFile(join(thumbs, ...THUMBNAIL), 'utf8'), 'thumbnail one');
    assert.deepEqual(server.calls, ['pause', 'resume']);
  }).finally(() => {
    LibraryMove.same = real;
  });
});

test('FL-2152: starting fresh in a folder of only thumbnails copies nothing and keeps the old folder', async () => {
  await fixture(async ({ move, store, photos, thumbs, root, server, step, checkpoint, compose }) => {
    const picked = join(root, 'new thumbnails');
    await mkdir(picked);
    const review = await move.review(picked, 'thumbs', true, true);
    // Every file in this library's folder is made again, and the folder picked is used as it is.
    assert.deepEqual({ fresh: review.fresh, exact: review.exact, same: review.same, files: review.files, bytes: review.bytes }, { fresh: true, exact: true, same: undefined, files: 0, bytes: 0 });
    const { operation } = move.start(review.id, 'request', 'thumbs');
    await move.run(operation, step(operation), checkpoint(operation.id), status);

    assert.deepEqual(store.get<Installation>('installation')!.mounts, [
      { type: 'bind', source: photos, target: '/data', readOnly: false },
      { type: 'bind', source: picked, target: THUMBNAIL_TARGET, readOnly: false },
    ]);
    assert.deepEqual((await compose()).services['frameleaf-server'].volumes.slice(0, 2).map((v: any) => [v.source, v.target]), [[photos, '/data'], [picked, THUMBNAIL_TARGET]]);
    // The new folder holds only the server's marker: thumbnails and landmark icons are made there again.
    assert.deepEqual(await readdir(picked), ['.frameleaf']);
    assert.deepEqual(operation.completed.filter((name) => ['move-stop-writers', 'move-switch', 'move-start'].includes(name)), ['move-stop-writers', 'move-switch', 'move-start']);
    // The old folder is kept exactly as it was, and recorded as kept so it can be deleted later.
    assert.equal(await readFile(join(thumbs, ...THUMBNAIL), 'utf8'), 'thumbnail one');
    assert.equal(await readlink(join(thumbs, '.landmark-icons', 'current')), 'v1');
    assert.deepEqual(store.get(`retained-thumbnails:${operation.id}`), { source: thumbs, destination: picked, installation: review.current });
    assert.equal(await readFile(join(photos, 'photo.jpg'), 'utf8'), 'original photo');
    assert.deepEqual(server.calls, ['pause', 'resume']);
  });
});

test('FL-2152: after a failed copy, starting fresh in that folder leaves the copy alone and uses a folder of its own', async () => {
  await fixture(async ({ move, store, photos, thumbs, root, step, checkpoint }) => {
    const picked = join(root, 'picked');
    await mkdir(join(picked, 'user'), { recursive: true });
    await writeFile(join(picked, 'user', 'partial.webp'), 'what the failed copy left');
    // Without starting fresh, a folder that isn't empty is still refused.
    await assert.rejects(move.review(picked, 'thumbs', true), /thumbnail_folder_not_empty/);
    const review = await move.review(picked, 'thumbs', true, true);
    assert.equal(review.fresh, true);
    assert.equal(review.exact, undefined);
    const { operation } = move.start(review.id, 'request', 'thumbs');
    await move.run(operation, step(operation), checkpoint(operation.id), status);
    const destination = destinationOf(picked, operation.id);
    assert.deepEqual(store.get<Installation>('installation')!.mounts.map((m) => m.source), [photos, destination]);
    assert.deepEqual(await readdir(destination), ['.frameleaf']);
    assert.equal(await readFile(join(picked, 'user', 'partial.webp'), 'utf8'), 'what the failed copy left');
    assert.deepEqual(store.get(`retained-thumbnails:${operation.id}`), { source: thumbs, destination, installation: review.current });
  });
});

/** One of every kind of file the server keeps in the thumbnails folder that it can't make again, by its real name. */
const KEPT = [
  [...FOLDER, `${PHOTO}_develop_import_${OWNER}.tif`],
  [...FOLDER, `${PHOTO}_develop_artifact_${'0'.repeat(64)}.png`],
  [...FOLDER, `${PHOTO}_develop_generative_${OWNER}.png`],
  [...FOLDER, '.attempts', OWNER, PHOTO, `${PHOTO}_develop_${OWNER}_${PHOTO}_master.jpeg`],
  [...FOLDER, '.attempts', OWNER, PHOTO, `${PHOTO}_moment_x_0.jpeg`],
  [...FOLDER, `${PHOTO}_restore_${OWNER}_result.mp4`],
  [...FOLDER, `${PHOTO}_fullsize_edited.jpeg`],
  [...FOLDER, PHOTO, 'buddy-versions', OWNER, `${'1'.repeat(64)}.jpeg`],
  [...FOLDER, `${PHOTO}.jpeg`],
  [...FOLDER, `${PHOTO}_kind-added-later.bin`],
  [OWNER, 'media-creators', PHOTO, 'avatar.jpg'],
  [OWNER, 'media-creators', 'captions', `${PHOTO}-${OWNER}.vtt`],
];
async function keepFiles(thumbs: string) {
  for (const path of KEPT) {
    await mkdir(join(thumbs, ...path, '..'), { recursive: true });
    await writeFile(join(thumbs, ...path), path.join('/'));
  }
  await mkdir(join(thumbs, ...FOLDER, `.${PHOTO}-timeline`));
  await writeFile(join(thumbs, ...FOLDER, `.${PHOTO}-timeline`, 'sheet.jpg'), 'cache');
  // A folder holding only a thumbnail isn't made in the new one.
  await mkdir(join(thumbs, OWNER, 'ff', 'ff'), { recursive: true });
  await writeFile(join(thumbs, OWNER, 'ff', 'ff', `ffff${PHOTO.slice(4)}_preview.jpeg`), 'preview');
}
const filesIn = async (root: string) =>
  (await readdir(root, { recursive: true, withFileTypes: true }))
    .filter((entry) => !entry.isDirectory())
    .map((entry) => join(entry.parentPath, entry.name).slice(root.length + 1))
    .sort();

test('FL-2191: a fresh start brings every file that cannot be made again, and no thumbnails', async () => {
  await fixture(async ({ move, store, thumbs, root, step, checkpoint }) => {
    await keepFiles(thumbs);
    const before = await filesIn(thumbs);
    const review = await move.review(root, 'thumbs', true, true);
    const kept = KEPT.map((path) => path.join('/')).sort();
    assert.deepEqual({ files: review.files, bytes: review.bytes }, { files: kept.length, bytes: kept.join('').length });
    const { operation } = move.start(review.id, 'request', 'thumbs');
    await move.run(operation, step(operation), checkpoint(operation.id), status);
    assert.equal(store.get<Installation>('installation')!.mounts[1].source, root);
    assert.deepEqual(await filesIn(root), ['.frameleaf', ...kept].sort());
    for (const path of kept) assert.equal(await readFile(join(root, path), 'utf8'), path);
    assert.deepEqual(await readdir(join(root, OWNER)), ['ab', 'media-creators']);
    assert.deepEqual(await filesIn(thumbs), before, 'the old folder is kept as it was');
    assert.ok((move as any).docker.checked.includes(kept[0]), 'the server reads the copied files back');
  });
});

test('FL-2191: thumbnails of a photo that cannot get new ones come with a fresh start', async () => {
  await fixture(
    async ({ move, root, step, checkpoint }) => {
      const review = await move.review(root, 'thumbs', true, true);
      assert.equal(review.files, 2);
      const { operation } = move.start(review.id, 'request', 'thumbs');
      await move.run(operation, step(operation), checkpoint(operation.id), status);
      assert.equal(await readFile(join(root, ...PREVIEW), 'utf8'), 'preview one, a little larger');
      assert.equal(await readFile(join(root, ...THUMBNAIL), 'utf8'), 'thumbnail one');
    },
    false,
    [PHOTO],
  );
});

test('FL-2191: a fresh start never switches to a copy that is not whole', async () => {
  await fixture(async ({ move, store, thumbs, root, step, checkpoint }) => {
    await keepFiles(thumbs);
    const review = await move.review(root, 'thumbs', true, true);
    const { operation } = move.start(review.id, 'request', 'thumbs');
    await assert.rejects(move.run(operation, step(operation, 'move-verify'), checkpoint(operation.id), status), /lost acknowledgement/);
    await writeFile(join(root, ...KEPT[0]), 'damaged');
    const resumed = store.history()[0];
    await assert.rejects(move.run(resumed, step(resumed), checkpoint(resumed.id), status), /media_copy_mismatch/);
    assert.deepEqual(store.get<Installation>('installation'), review.current);
  });
});

for (const crash of ['move-stop-writers', 'move-freeze', 'move-copy', 'move-verify', 'move-switch', 'move-start']) {
  test(`FL-2191: a fresh start whose ${crash} acknowledgement is lost resumes with every kept file`, async () => {
    await fixture(async ({ move, store, thumbs, root, step, checkpoint }) => {
      await keepFiles(thumbs);
      const review = await move.review(root, 'thumbs', false, true);
      const { operation } = move.start(review.id, 'request', 'thumbs');
      await assert.rejects(move.run(operation, step(operation, crash), checkpoint(operation.id), status), /lost acknowledgement/);
      const resumed = store.history()[0];
      await move.run(resumed, step(resumed), checkpoint(resumed.id), status);
      const destination = destinationOf(root, operation.id);
      assert.equal(store.get<Installation>('installation')!.mounts[1].source, destination);
      assert.deepEqual(await filesIn(destination), ['.frameleaf', ...KEPT.map((path) => path.join('/'))].sort());
    });
  });
}

for (const crash of ['move-copy', 'move-switch'])
  test(`FL-2191: a fresh start interrupted at ${crash} goes back to the original folder`, async () => {
    await fixture(async ({ move, store, thumbs, root, step, checkpoint, compose }) => {
      await keepFiles(thumbs);
      const before = await compose();
      const review = await move.review(root, 'thumbs', true, true);
      const { operation } = move.start(review.id, 'request', 'thumbs');
      await assert.rejects(move.run(operation, step(operation, crash), checkpoint(operation.id), status), /lost acknowledgement/);
      await move.recover(store.history()[0]);
      assert.deepEqual(store.get<Installation>('installation'), review.current);
      assert.deepEqual(await compose(), before);
      assert.equal(await readFile(join(thumbs, ...KEPT[0]), 'utf8'), KEPT[0].join('/'));
    });
  });

test('FL-2191: a fresh start an earlier Manager switched without copying only finishes', async () => {
  await fixture(async ({ move, store, root, step, checkpoint }) => {
    const review = await move.review(root, 'thumbs', true, true);
    const { operation } = move.start(review.id, 'request', 'thumbs');
    await assert.rejects(move.run(operation, step(operation, 'move-start'), checkpoint(operation.id), status), /lost acknowledgement/);
    const resumed = store.history()[0];
    resumed.completed = resumed.completed.filter((name) => !['move-freeze', 'move-copy', 'move-verify'].includes(name));
    await writeFile(join(root, 'made-since.webp'), 'a thumbnail Frameleaf has made already');
    await move.run(resumed, step(resumed), checkpoint(resumed.id), status);
    assert.ok(!resumed.completed.includes('move-copy'));
  });
});

test('FL-2191: a photo put in the trash after the review keeps its thumbnails', async () => {
  const unmakeable: string[] = [];
  await fixture(
    async ({ move, root, server, step, checkpoint }) => {
      const review = await move.review(root, 'thumbs', true, true);
      assert.equal(review.files, 0);
      unmakeable.push(PHOTO);
      const checked: number[] = [];
      (move as any).storage.validate = async (_root: string, bytes: number) => void checked.push(bytes);
      const { operation } = move.start(review.id, 'request', 'thumbs');
      await move.run(operation, step(operation), checkpoint(operation.id), status);
      assert.equal(await readFile(join(root, ...THUMBNAIL), 'utf8'), 'thumbnail one');
      assert.equal(await readFile(join(root, ...PREVIEW), 'utf8'), 'preview one, a little larger');
      assert.ok(checked.includes('thumbnail one'.length + 'preview one, a little larger'.length), 'the space is checked for what is kept now');
      assert.deepEqual(server.calls, ['pause', 'resume']);
    },
    false,
    unmakeable,
  );
});

test('FL-2191: a fresh start that cannot learn what to keep stops nothing and resumes Frameleaf', async () => {
  await fixture(async ({ move, store, root, server, containers, step, checkpoint }) => {
    const review = await move.review(root, 'thumbs', true, true);
    (move as any).unmakeable = async () => {
      assert.ok(server.state, 'asked while Frameleaf is paused');
      throw new Refusal('docker_operation_failed', 503);
    };
    const { operation } = move.start(review.id, 'request', 'thumbs');
    await assert.rejects(move.run(operation, step(operation), checkpoint(operation.id), status), /docker_operation_failed/);
    assert.deepEqual(server.calls, ['pause', 'resume']);
    assert.ok(containers.filter((c) => c.Config.Labels['app.frameleaf.manager']).every((c) => c.State.Running));
    assert.deepEqual(store.get<Installation>('installation'), review.current);
  });
});

test('FL-2191: a fresh start of a server stopped since the review copies every thumbnail', async () => {
  await fixture(async ({ move, root, containers, step, checkpoint }) => {
    const review = await move.review(root, 'thumbs', true, true);
    const { operation } = move.start(review.id, 'request', 'thumbs');
    for (const c of containers.filter((c) => c.Config.Labels['app.frameleaf.manager'])) c.State.Running = false;
    await move.run(operation, step(operation), checkpoint(operation.id), status);
    assert.equal(await readFile(join(root, ...THUMBNAIL), 'utf8'), 'thumbnail one');
  });
});

test('FL-2191: photos that cannot get new thumbnails come from the database and from looking for each original', async () => {
  await homeFixture(async ({ operations, photos }) => {
    const queries: string[] = [];
    const id = (n: number) => `${String(n).padStart(8, '0')}-0000-4000-8000-000000000000`;
    await writeFile(join(photos, 'empty.jpg'), '');
    await writeFile(join(photos, 'two\nlines.jpg'), 'original photo');
    // A full first page: the database knows about the first photo, and the second one's original is gone.
    const first = Array.from({ length: 20_000 }, (_, n) => [id(n), n === 0 ? null : join(photos, n === 1 ? 'gone.jpg' : 'photo.jpg')]);
    const second = [[id(20_000), join(photos, 'empty.jpg')], [id(20_001), join(photos, 'two\nlines.jpg')], [id(20_002), photos]];
    (operations as any).targetDatabase = async () => ({});
    Object.assign((operations as any).docker, {
      inventory: async () => [
        { Id: '1'.repeat(64), State: { Running: true }, Config: { Labels: { 'app.frameleaf.manager': ID, 'com.docker.compose.service': 'frameleaf-server' } } },
      ],
      node: async (_id: string, script: string, args: string[], options: { input: string }) =>
        execFileSync(process.execPath, ['-e', script, '--', ...args], { encoding: 'utf8', input: options.input, maxBuffer: 8 * 1024 * 1024 }),
      sql: async (_database: unknown, query: string) => {
        queries.push(query);
        if (query.includes('to_regclass')) return /asset_health|integrity_report/.test(query) ? 't\n' : 'f\n';
        return (query.includes(`'${id(19_999)}'`) ? second : first).map((row) => JSON.stringify(row)).join('\n') + '\n';
      },
    });
    assert.deepEqual((await (operations as any).unmakeableThumbnails()).sort(), [id(0), id(1), id(20_000), id(20_002)]);
    const last = queries.at(-1)!;
    assert.ok(last.includes('"isOffline"') && last.includes('asset_health'));
    // FL-2213: the nightly damage check records a changed original only in integrity_report
    assert.match(last, /integrity_report r WHERE r\."assetId" = a\.id AND r\.type IN \('checksum_mismatch', 'missing_file'\)/);
    assert.ok(!last.includes('asset_lock'), 'a table this release does not have is left out');
  });
});

test('FL-2152: the photos are never started fresh', async () => {
  await fixture(async ({ move, root }) => {
    const review = await move.review(root, 'media', false, true);
    assert.equal(review.fresh, undefined);
    assert.ok(review.files > 0, 'a library move still measures what it copies');
  });
});

test('FL-2152: a fresh thumbnail move queues every thumbnail once Frameleaf is up on the new folder', async () => {
  await homeFixture(async ({ operations, store, calls }) => {
    const ran: string[] = [];
    let started = true;
    (operations as any).mediaMove = {
      review: async (root: string, kind: string, exact: boolean, fresh: boolean) => ({ id: 'r', root, kind, exact, fresh, same: false, files: 0, bytes: 0, source: '/old' }),
      run: async (operation: any) => {
        ran.push(operation.id);
        if (started) operation.receipts['move-writes-intent'] = true;
      },
    };
    const answer = await operations.reviewThumbnailMove('/fast/new', true, true);
    assert.equal((answer as any).assets, 412880, 'the review says how many get new thumbnails');

    for (const [fresh, writes, queued] of [[true, true, true], [false, true, false], [true, false, false]] as const) {
      calls.length = 0;
      started = writes;
      const reviewId = crypto.randomUUID();
      store.set(`media-move:${reviewId}`, { fresh });
      const { operation } = store.start('move-thumbnails', crypto.randomUUID(), { reviewId });
      await (operations as any).applyMove(operation);
      assert.deepEqual(calls, queued ? ['POST library-move/manager/thumbnails'] : [], `fresh ${fresh}, started ${writes}`);
      assert.equal(operation.completed.includes('thumbs-queue'), queued);
      operation.state = 'complete';
      store.save(operation);
    }
  });
});
