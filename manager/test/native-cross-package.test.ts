import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { test } from 'node:test';
import { digest, sha256 } from '../src/contracts.js';
import { holdsLock, Store } from '../src/store.js';
import {
  CROSS_PACKAGE_RESTORE_RELEASED,
  crossPackageRestoreAdmission,
  NATIVE_CROSS_PACKAGE_RESTORE,
  NativeRestoreSources,
} from '../src/runtime/native-cross-package.js';
import { NativeRecovery } from '../src/runtime/native-recovery.js';
import {
  NativeService,
  readNativeBootstrap,
} from '../src/runtime/native-service.js';
import type { NativeRuntime } from '../src/runtime/native.js';
import { NATIVE_CAPABILITIES } from '../src/runtime/native-installation.js';

const target = {
  release: 'frameleaf-v3.0.0-native.cccccccccccc-1',
  sourceRevision: 'c'.repeat(40),
  postgresMajor: '19',
};
const earlierRevision = '0'.repeat(40);
function recovery(release: string, sourceRevision: string) {
  return NativeRecovery.parse({
    schemaVersion: 1,
    runtime: 'native',
    mediaIncluded: false,
    databaseFormat: 'frameleaf-canonical',
    libraryId: 'a'.repeat(12),
    createdAt: 1,
    installation: { id: 'a'.repeat(12), name: 'Library', release },
    checkpoint: {
      protocolVersion: 1,
      state: 'checkpoint',
      schemaVersion: 1,
      operationId: randomUUID(),
      manifestSha256: '9'.repeat(64),
      sourceRevision,
      postgresMajor: '19',
      databaseFormat: 'frameleaf-canonical',
      dump: { bytes: 20, sha256: '1'.repeat(64) },
    },
  });
}
const declared = {
  sources: [{ sourceRevision: earlierRevision, postgresMajor: '19' }],
};
const earlier = () =>
  recovery('frameleaf-v2.9.4-native.000000000000-1', earlierRevision);

test('a backup from this package needs no declaration, and one from an earlier package needs that exact package declared', () => {
  assert.equal(
    crossPackageRestoreAdmission(
      recovery(target.release, target.sourceRevision),
      target,
    ),
    'same-package',
  );
  // Nothing declared: every other package is refused.
  assert.equal(crossPackageRestoreAdmission(earlier(), target), 'refused');
  assert.equal(
    crossPackageRestoreAdmission(earlier(), target, declared),
    'supported',
  );
  for (const [name, sources] of [
    // The backup's own source revision is not one the controller declared.
    ['another revision', [{ sourceRevision: '5'.repeat(40), postgresMajor: '19' }]],
    // The revision is declared, but for another Postgres than the one that wrote this backup.
    ['another Postgres', [{ sourceRevision: earlierRevision, postgresMajor: '18' }]],
  ] as const)
    assert.equal(
      crossPackageRestoreAdmission(earlier(), target, {
        sources: [...sources],
      }),
      'refused',
      name,
    );
  // A package whose own Postgres is older than the backup's never reads it.
  assert.equal(
    crossPackageRestoreAdmission(
      earlier(),
      { ...target, postgresMajor: '18' },
      declared,
    ),
    'refused',
  );
});

test('a restore only goes forward, and what cannot be ordered is refused', () => {
  for (const release of [
    // Newer than this package.
    'frameleaf-v3.0.1-native.000000000000-1',
    'frameleaf-v4.0.0',
    // The same version built from another revision: neither is known to be the older.
    'frameleaf-v3.0.0-native.000000000000-1',
    // The same release tag with another source revision.
    target.release,
  ])
    assert.equal(
      crossPackageRestoreAdmission(
        recovery(release, earlierRevision),
        target,
        declared,
      ),
      'refused',
      release,
    );
  // An older release that claims this package's own revision is not an earlier package.
  assert.equal(
    crossPackageRestoreAdmission(
      recovery('frameleaf-v2.0.0', target.sourceRevision),
      target,
      {
        sources: [
          { sourceRevision: target.sourceRevision, postgresMajor: '19' },
        ],
      },
    ),
    'refused',
  );
  for (const older of [
    'frameleaf-v2.99.99-native.000000000000-1',
    'frameleaf-v2.0.0-rc.1',
    'frameleaf-v1.2.21',
  ])
    assert.equal(
      crossPackageRestoreAdmission(
        recovery(older, earlierRevision),
        target,
        declared,
      ),
      'supported',
      older,
    );
});

test('a declaration that is not exactly a short list of revisions and Postgres majors declares nothing', () => {
  const source = declared.sources[0]!;
  for (const value of [
    {},
    { sources: [] },
    { sources: [{ postgresMajor: '19' }] },
    { sources: [{ ...source, postgresMajor: 19 }] },
    { sources: [{ ...source, postgresMajor: '9' }] },
    { sources: [{ ...source, sourceRevision: 'main' }] },
    { sources: [{ ...source, path: '/x' }] },
    { sources: [source], extra: true },
    { sources: Array.from({ length: 17 }, () => source) },
  ]) {
    assert.equal(NativeRestoreSources.safeParse(value).success, false);
    assert.equal(
      crossPackageRestoreAdmission(earlier(), target, value as never),
      'refused',
    );
  }
});

async function fixture(
  crossPackageRestore?: typeof declared,
  status: { state: string; code?: string } = { state: 'stopped' },
) {
  const root = await realpath(
    await mkdtemp(join(tmpdir(), 'frameleaf-cross-package-')),
  );
  const store = new Store(join(root, 'manager'));
  const controller = join(root, 'controller');
  await writeFile(controller, 'synthetic controller', { mode: 0o700 });
  const engine = join(root, 'backup-engine');
  await writeFile(engine, 'synthetic backup engine', { mode: 0o700 });
  const installation = {
    runtime: 'native' as const,
    id: 'a'.repeat(12),
    secureInstallationId: '11111111-1111-4111-8111-111111111111',
    controller,
    candidate: join(root, 'runtime'),
    state: join(root, 'state'),
    manifestSha256: 'b'.repeat(64),
    sourceRevision: target.sourceRevision,
    certified: false,
    databasePort: 54329,
    apiPort: 2283,
  };
  const bootstrap = {
    protocolVersion: 2 as const,
    backupKey: 'k'.repeat(43),
    installation,
    controllerSha256: sha256('synthetic controller'),
    backupEngine: {
      executable: engine,
      sha256: sha256('synthetic backup engine'),
    },
    tls: {
      certificatePem: 'synthetic certificate',
      privateKeyPem: 'synthetic private key',
    },
    name: 'Native library',
    release: target.release,
    password: 'synthetic native database password',
    ...(crossPackageRestore ? { crossPackageRestore } : {}),
  };
  const effects: string[] = [];
  const unavailable = async (): Promise<never> => {
    effects.push('host');
    throw new Error('the host must not be reached');
  };
  const runtime = {
    status: () => status,
    // The identity the restore operation itself checks, so nothing here fails early for
    // an unrelated reason.
    identity: {
      runtime: 'native',
      installationId: installation.id,
      fingerprint: digest(installation),
    },
    start: unavailable,
    stop: unavailable,
    checkpoint: unavailable,
    startRestorePreparation: unavailable,
    finalizeRestore: unavailable,
    selectRestore: unavailable,
    verifyRestore: unavailable,
    prepareRestore: unavailable,
    startCheckpointCleanup: unavailable,
    startDatabase: unavailable,
    cleanupCheckpoint: unavailable,
  } as unknown as NativeRuntime;
  // A stand-in for the backup store: restore operations only need it to exist.
  const service = new NativeService(store, bootstrap, runtime, {} as never);
  const context = {
    installation,
    libraryId: installation.id,
    release: bootstrap.release,
  };
  const reviewId = randomUUID();
  const backup = earlier();
  store.set(`native-restore-review:${reviewId}`, {
    id: reviewId,
    state: 'prepared',
    snapshot: '2'.repeat(64),
    expires: Date.now() + 900_000,
    contextFingerprint: digest(context),
    recovery: backup,
  });
  return {
    root,
    store,
    service,
    installation,
    bootstrap,
    reviewId,
    backup,
    effects,
    status,
    async close() {
      store.db.close();
      await rm(root, { recursive: true, force: true });
    },
  };
}

test('with no declaration, which is every Desktop today, an earlier package’s backup is refused before any operation exists', async () => {
  const f = await fixture();
  try {
    // The rule itself would admit this backup for a controller that declared its package.
    assert.equal(
      crossPackageRestoreAdmission(f.backup, target, declared),
      'supported',
    );
    assert.equal(
      f.service.restoreReview(f.reviewId, f.installation.id)
        .requiresRuntimeChange,
      true,
    );
    assert.throws(
      () => f.service.restore(f.reviewId, randomUUID(), f.installation.id),
      (error: any) => error.code === 'native_restore_runtime_change_required',
    );
    // Refused before an operation exists: nothing holds the single-operation lock, the host
    // was never asked for anything, and the next operation is free to start.
    assert.equal(f.store.history().length, 0);
    assert.equal(f.store.locked(), null);
    assert.deepEqual(f.effects, []);
  } finally {
    await f.close();
  }
});

test('a declaration is read from the bootstrap and only in its exact shape', async () => {
  const f = await fixture();
  try {
    const read = (value: unknown) =>
      readNativeBootstrap(
        Readable.from([Buffer.from(JSON.stringify(value) + '\n')]),
      );
    assert.equal((await read(f.bootstrap)).crossPackageRestore, undefined);
    assert.deepEqual(
      (await read({ ...f.bootstrap, crossPackageRestore: declared }))
        .crossPackageRestore,
      declared,
    );
    for (const value of [
      { sources: [] },
      { sources: [{ sourceRevision: earlierRevision, postgresMajor: 19 }] },
      { ...declared, later: true },
    ])
      await assert.rejects(
        read({ ...f.bootstrap, crossPackageRestore: value }),
        (error: any) => error.code === 'native_bootstrap_invalid',
      );
  } finally {
    await f.close();
  }
});

test('a declared earlier package’s backup is offered and becomes a restore; one from an undeclared package is still refused', async () => {
  const f = await fixture(declared);
  try {
    assert.equal(
      f.service.restoreReview(f.reviewId, f.installation.id)
        .requiresRuntimeChange,
      false,
    );
    const operation = f.service.restore(
      f.reviewId,
      randomUUID(),
      f.installation.id,
    );
    assert.equal(operation.kind, 'restore');
    await f.service.wait(operation.id);
  } finally {
    await f.close();
  }
  const other = await fixture({
    sources: [{ sourceRevision: '1'.repeat(40), postgresMajor: '19' }],
  });
  try {
    assert.throws(
      () =>
        other.service.restore(other.reviewId, randomUUID(), other.installation.id),
      (error: any) => error.code === 'native_restore_runtime_change_required',
    );
    assert.equal(other.store.history().length, 0);
  } finally {
    await other.close();
  }
});

test('an admitted cross-package restore that fails before anything is selected, with the host stopped, does not keep the lock', async () => {
  const f = await fixture(declared);
  try {
    const operation = await f.service.wait(
      f.service.restore(f.reviewId, randomUUID(), f.installation.id).id,
    );
    assert.equal(operation.state, 'failed');
    assert.equal(operation.receipts[CROSS_PACKAGE_RESTORE_RELEASED], true);
    assert.equal(f.store.locked(), null);
    // The next operation is free to start, and so is a second attempt at the same restore.
    assert.equal(f.store.start('backup', randomUUID(), {}).created, true);
  } finally {
    await f.close();
  }
});

test('one whose host state is unknown keeps the lock, as every failed restore does, and a resume clears an earlier release', async () => {
  const f = await fixture(declared, {
    state: 'unknown',
    code: 'native_owner_not_attached',
  });
  try {
    const operation = await f.service.wait(
      f.service.restore(f.reviewId, randomUUID(), f.installation.id).id,
    );
    assert.equal(operation.state, 'failed');
    assert.equal(operation.receipts[CROSS_PACKAGE_RESTORE_RELEASED], undefined);
    assert.equal(f.store.locked()?.id, operation.id);
  } finally {
    await f.close();
  }
  const g = await fixture(declared);
  try {
    const first = await g.service.wait(
      g.service.restore(g.reviewId, randomUUID(), g.installation.id).id,
    );
    assert.equal(g.store.locked(), null);
    g.status.state = 'unknown';
    g.status.code = 'native_owner_not_attached';
    g.service.resume(first.id);
    const again = await g.service.wait(first.id);
    assert.equal(again.state, 'failed');
    assert.equal(again.receipts[CROSS_PACKAGE_RESTORE_RELEASED], undefined);
    assert.equal(g.store.locked()?.id, first.id);
  } finally {
    await g.close();
  }
});

test('a failure after the controller was asked to select keeps the lock', async () => {
  const f = await fixture(declared);
  try {
    const run = (operation: any) =>
      assert.rejects(
        (f.service as any).runRestore(operation, async () => {
          throw new Error('selection reply lost');
        }),
      );
    const before = f.store.start('restore', randomUUID(), {
      reviewId: f.reviewId,
    }).operation;
    await run(before);
    // The same failure before any selection request releases it.
    assert.equal(before.receipts[CROSS_PACKAGE_RESTORE_RELEASED], true);
    before.receipts['native-restore-selection-request'] = {};
    await run(before);
    assert.equal(before.receipts[CROSS_PACKAGE_RESTORE_RELEASED], undefined);
  } finally {
    await f.close();
  }
});

test('only a failed restore marked released gives up the lock', () => {
  const receipts = { [CROSS_PACKAGE_RESTORE_RELEASED]: true };
  assert.equal(holdsLock({ kind: 'restore', state: 'failed', receipts }, false), false);
  assert.equal(holdsLock({ kind: 'restore', state: 'failed', receipts: {} }, false), true);
  assert.equal(holdsLock({ kind: 'restore', state: 'interrupted', receipts }, false), true);
  assert.equal(holdsLock({ kind: 'restore', state: 'running', receipts }, false), true);
  assert.equal(holdsLock({ kind: 'backup', state: 'failed', receipts }, false), true);
});

test('the capability is declared where Desktop reads it and in the runtime status', async () => {
  const manifest = JSON.parse(
    await readFile(new URL('../package.json', import.meta.url), 'utf8'),
  );
  assert.ok(
    manifest.frameleaf.nativeCapabilities.includes(NATIVE_CROSS_PACKAGE_RESTORE),
  );
  assert.ok(
    (NATIVE_CAPABILITIES as readonly string[]).includes(
      NATIVE_CROSS_PACKAGE_RESTORE,
    ),
  );
});
