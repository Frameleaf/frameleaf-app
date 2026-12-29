import { dirStore, find } from '@frameleaf/backup-core';
import {
  encryptFile as encryptLockedFile,
  generateKeyPair as generateLockedKeyPair,
  isLockedFile,
} from '@frameleaf/locked-crypto';
import { WorkflowTrigger } from '@frameleaf/plugin-sdk';
import { BadRequestException, ConflictException, ForbiddenException, NotFoundException } from '@nestjs/common';
import AsyncLock from 'async-lock';
import { createHash, generateKeyPairSync, randomUUID, sign } from 'node:crypto';
import { lookup } from 'node:dns';
import { EventEmitter } from 'node:events';
import { mkdirSync, mkdtempSync, readdirSync } from 'node:fs';
import { copyFile as copyFileOf, link, mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { request } from 'node:https';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { gzipSync } from 'node:zlib';
import type { LookupAddress } from 'node:dns';
import type { RequestOptions } from 'node:https';
import type { LookupFunction } from 'node:net';
import type { CloudBackupRestoreSnapshot } from 'src/services/cloud-backup-restore.js';
import type { FrameleafCloudBackup } from 'src/types.js';
import type { CloudBackupManifest } from 'src/utils/cloud-backup.js';
import type { ConfigHistory } from 'src/utils/config-history.js';
import type { PushNotice } from 'src/utils/frameleaf-push.js';
import type { Mock } from 'vitest';
import { StorageCore } from 'src/cores/storage.core.js';
import {
  DatabaseLock,
  JobName,
  JobStatus,
  MediaOperationKind,
  MediaOperationStatus,
  MlAdmissionRefusal,
  PushEventType,
  StorageFolder,
  SystemMetadataKey,
} from 'src/enum.js';
import { CloudBackupKeyRepository } from 'src/repositories/cloud-backup-key.repository.js';
import { CloudBackupClaimError, CloudBackupStoreError } from 'src/repositories/cloud-backup-store.repository.js';
import { FrameleafCloudBackupRepository } from 'src/repositories/frameleaf-cloud-backup.repository.js';
import { MediaOperation } from 'src/repositories/media-operation.repository.js';
import { RestoreSpaceError, emptyRestoreResult } from 'src/services/cloud-backup-restore.js';
import { CLOUD_BACKUP_VERIFY_CRON, CloudBackupService } from 'src/services/cloud-backup.service.js';
import { selectBackupLocation } from 'src/utils/backup-location-selection.js';
import { fileTreePath, treeKey } from 'src/utils/cloud-backup-catalog.js';
import { addClientBackupKeys, rotateClientBackupKeys } from 'src/utils/cloud-backup-crypto.js';
import { EMPTY_DETAILS } from 'src/utils/cloud-backup-details.js';
import { unwrapBucketKey } from 'src/utils/cloud-backup-escrow.js';
import {
  type BackupKeyRequest,
  CloudBackupKeyChannel,
  loadBackupWorkerIdentity,
} from 'src/utils/cloud-backup-key-channel.js';
import {
  type BackupRecoveryHistory,
  type BackupSnapshotRecord,
  appendBackupSnapshot,
  readBackupHistory,
  selectBackupSnapshot,
  signBackupSnapshot,
  unwrapBackupRecoveryKit,
  writeBackupHistory,
} from 'src/utils/cloud-backup-recovery.js';
import { backupUserFingerprint } from 'src/utils/cloud-backup-selection.js';
import { BackupSource } from 'src/utils/cloud-backup-source.js';
import { openVault, readVaultCatalog } from 'src/utils/cloud-backup-vault.js';
import { backupKeyFile, bucketRef, emptyRunResult, keyFingerprint } from 'src/utils/cloud-backup.js';
import { readConfig } from 'src/utils/config.js';
import { executionSignal, operationExecution } from 'src/utils/execution-signal.js';
import { keyEscrowBlobSchema, managedStorageRef } from 'src/utils/frameleaf-cloud-backup.js';
import { FrameleafCloudError, ed25519Thumbprint, errorEnvelopeSchema } from 'src/utils/frameleaf-cloud.js';
import { lockedKeyBackupFiles } from 'src/utils/locked-backup.js';
import { ManagedBackupAuthorizationError } from 'src/utils/managed-backup-session.js';
import { retainFile } from 'src/utils/media-health-roots.js';
import { OperationDeadlineError, withOperationExecution } from 'src/utils/operation-execution.js';
import { SCHEDULE_LOCK_INTERVAL_MS } from 'src/utils/schedule-lock.js';
import { authStub } from 'test/fixtures/auth.stub.js';
import { packHolding, storeTestBackup, versionedMemoryStore } from 'test/fixtures/cloud-backup-vault.js';
import { cloudContractFixture, cloudRepositoryGrant } from 'test/fixtures/frameleaf-cloud-contracts.js';
import { mockEnvData } from 'test/repositories/config.repository.mock.js';
import { expectLocalisedSystemNotices, getMocks } from 'test/utils.js';

vi.mock('src/utils/backup-location-selection.js', () => ({ selectBackupLocation: vi.fn() }));
vi.mock('node:fs/promises', async (importOriginal) => {
  const original = await importOriginal<typeof import('node:fs/promises')>();
  return { ...original, link: vi.fn(original.link) };
});
vi.mock('src/utils/media-health-roots.js', async (importOriginal) => {
  const original = await importOriginal<typeof import('src/utils/media-health-roots.js')>();
  return { ...original, retainFile: vi.fn(original.retainFile) };
});
vi.mock('src/utils/locked-backup.js', async (importOriginal) => {
  const original = await importOriginal<typeof import('src/utils/locked-backup.js')>();
  return { ...original, lockedKeyBackupFiles: vi.fn(original.lockedKeyBackupFiles) };
});
vi.mock('src/utils/cloud-backup-key-channel.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('src/utils/cloud-backup-key-channel.js')>()),
  loadBackupWorkerIdentity: vi.fn(),
}));
vi.mock('node:crypto', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:crypto')>();
  return {
    ...actual,
    scrypt: (
      password: Parameters<typeof actual.scrypt>[0],
      salt: Parameters<typeof actual.scrypt>[1],
      keylen: number,
      optionsOrCallback: Parameters<typeof actual.scrypt>[3],
      callback?: Parameters<typeof actual.scrypt>[4],
    ) => {
      if (typeof optionsOrCallback === 'function') {
        actual.scrypt(password, salt, keylen, optionsOrCallback);
      } else {
        actual.scrypt(password, salt, keylen, { ...optionsOrCallback, N: 1024 }, callback!);
      }
    },
  };
});
vi.mock('node:dns', async (importOriginal) => ({
  ...(await importOriginal<typeof import('node:dns')>()),
  lookup: vi.fn(),
}));
vi.mock('node:https', async (importOriginal) => ({
  ...(await importOriginal<typeof import('node:https')>()),
  request: vi.fn(),
}));

/** Each escrow open or wrap runs the real scrypt (N = 2^17, 128 MiB); a busy runner needs more than 5 s. */
const SCRYPT_TEST_TIMEOUT_MS = 30_000;

// Client roots are bound to a UUID vault (the instance id); every manifest row names a UUID snapshot.
const INSTANCE_ID = 'f0000000-0000-4000-8000-000000000001';
const MANIFEST_ID = 'f0000000-0000-4000-8000-00000000a001';

const hex = (text: string) => createHash('sha256').update(text).digest('hex');
const SHA_A = hex('a');
const SHA_B = hex('b');
const SHA_C = hex('c');
const SHA_SIDECAR = hex('sidecar');
const SHA_DUMP = hex('dump');

const key = Buffer.alloc(32, 7);
const workerIdentity = generateKeyPairSync('ed25519').privateKey;
const fingerprint = keyFingerprint(key);
const s3 = {
  endpoint: 'https://s3.eu-central-2.storage.example',
  region: '',
  bucket: 'family-backup',
  accessKeyId: 'AKIAEXAMPLE',
  secretAccessKey: 's3-secret',
};
const ref = bucketRef(s3.endpoint, s3.bucket);
const instance = {
  instanceId: INSTANCE_ID,
  kid: 'kid-1',
  publicJwk: { kty: 'OKP', crv: 'Ed25519', x: 'x' },
  keyFile: '/identity/instance-key.pem',
  createdAt: '2026-09-01T00:00:00.000Z',
};
type CloudBackupClaimOverrides = Record<string, unknown> & { target?: FrameleafCloudBackup['target'] };

const claim = (overrides: CloudBackupClaimOverrides = {}): FrameleafCloudBackup =>
  ({
    target: 'byo-s3',
    bucketRef: ref,
    endpoint: s3.endpoint,
    region: 'eu-central-2',
    bucket: s3.bucket,
    instanceId: INSTANCE_ID,
    claimedAt: '2026-09-25T00:00:00.000Z',
    keyMode: 'server',
    keyFingerprint: fingerprint,
    reconciledAt: '2026-09-25T00:00:00.000Z',
    ...overrides,
  }) as FrameleafCloudBackup;
const enabledConfig = (keyMode = 'server', include?: { thumbs: boolean; encodedVideo: boolean }) => ({
  frameleafCloud: {
    cloudBackup: {
      enabled: true,
      target: 'byo-s3',
      s3,
      keyMode,
      include: include ?? { thumbs: false, encodedVideo: false },
    },
  },
});
/** A recovery key file from before client roots: setup and new runs refuse it; legacy reads still accept it. */
const legacyKeyFileOf = (mode: 'server' | 'own-stored' | 'own-memory' = 'server') =>
  JSON.stringify(backupKeyFile({ key, instanceId: INSTANCE_ID, bucket: s3.bucket, mode, createdAt: new Date() }));
/** The same client root every time, so a key file read again matches the ring this server already loaded. */
const clientRing = { vaultId: INSTANCE_ID, current: 1, keys: { 1: Buffer.alloc(32, 42).toString('base64') } };
const keyFileOf = (mode: 'server' | 'own-stored' | 'own-memory' = 'server') =>
  JSON.stringify({ ...JSON.parse(legacyKeyFileOf(mode)), client: clientRing });

/** An operation id is a UUID: a run's backup is named after it. */
const RUN_1 = '0195a1b2-0000-7000-8000-00000000e001';
const running = { status: MediaOperationStatus.Rendering, cancelRequestedAt: null, pauseRequestedAt: null };

const operationOf = (overrides: Partial<MediaOperation> = {}): MediaOperation =>
  ({
    id: RUN_1,
    ownerId: authStub.admin.user.id,
    kind: MediaOperationKind.CloudBackup,
    status: MediaOperationStatus.Preparing,
    snapshot: { version: 1, bucketRef: ref, keyFingerprint: fingerprint },
    result: null,
    processedUnits: '0',
    totalUnits: null,
    progress: 0,
    pauseRequestedAt: null,
    createdAt: new Date('2026-09-26T03:00:00.000Z'),
    ...overrides,
  }) as unknown as MediaOperation;

/** FL-1676: the media folder of this spec file, a real folder the backup engine reads from and restores into. */
const MEDIA = { root: mkdtempSync(join(tmpdir(), 'cloud-backup-media-')) };
const asset = (id: string, sha256: string | null, files: Array<{ type: string; path: string }> = []) => ({
  id,
  ownerId: 'owner-1',
  originalPath: `${MEDIA.root}/library/${id}.jpg`,
  sha256,
  checksumSize: 100,
  verifiedAt: new Date('2026-09-10T00:00:00.000Z'),
  checksumPathVerified: true,
  files,
});

const dumpName = 'cloud-backup-frameleaf-db-backup-dump.sql.gz';
const dumpKey = `db/${dumpName}`;
/** FL-1676: a backup's name: the snapshot of this server's repository, numbered by the signed history. */
const MANIFEST_KEY = `r/v1/${INSTANCE_ID}/s/000000000001-${'0'.repeat(28)}a001`;
/** The backup a first run of `RUN_1` stores. */
const RUN_1_BACKUP = `r/v1/${INSTANCE_ID}/s/000000000001-${RUN_1.replaceAll('-', '')}`;
const ALBUM_ID = '5b0c4e8a-1d2f-4a3b-9c8d-7e6f5a4b3c2d';

const recoveryFixture = () => {
  const vaultId = 'f0000000-0000-4000-8000-000000000001';
  const file = addClientBackupKeys({ ...JSON.parse(keyFileOf()), instanceId: vaultId });
  const pair = generateKeyPairSync('ed25519');
  const jwk = pair.publicKey.export({ format: 'jwk' });
  const publicJwk = { kty: 'OKP' as const, crv: 'Ed25519' as const, x: jwk.x! };
  const signer = {
    kid: ed25519Thumbprint(publicJwk),
    publicJwk,
    sign: () => '',
    signBytes: (bytes: Buffer) => sign(null, bytes, pair.privateKey),
  };
  const snapshot = (
    sequence: number,
    previousDigest: string | null,
    versionId = `version-${sequence}`,
    ciphertextSha256 = 'a'.repeat(64),
  ) =>
    signBackupSnapshot(
      {
        version: 2,
        instanceId: vaultId,
        vaultId,
        snapshotId: `f0000000-0000-4000-8000-${String(sequence + 10).padStart(12, '0')}`,
        sequence,
        previousDigest,
        createdAt: '2026-10-11T00:00:00.000Z',
        manifest: {
          format: 'frameleaf-repository',
          formatVersion: 1,
          keyVersion: 1,
          objectKey: `r/v1/${vaultId}/s/${String(sequence).padStart(12, '0')}-${'0'.repeat(15)}${sequence}`,
          versionId,
          ciphertextSha256,
        },
        signerKid: signer.kid,
      },
      signer,
    );
  const first = snapshot(1, null);
  const older = appendBackupSnapshot(null, first);
  const second = snapshot(2, first.digest);
  return { vaultId, file, signer, snapshot, older, history: appendBackupSnapshot(older, second), first, second };
};

const snapshotSignerPair = generateKeyPairSync('ed25519');
const snapshotSignerJwk = {
  kty: 'OKP' as const,
  crv: 'Ed25519' as const,
  x: snapshotSignerPair.publicKey.export({ format: 'jwk' }).x!,
};
/** The instance identity signs each completed client snapshot. */
const snapshotSigner = {
  kid: ed25519Thumbprint(snapshotSignerJwk),
  publicJwk: snapshotSignerJwk,
  sign: () => '',
  signBytes: (bytes: Buffer) => sign(null, bytes, snapshotSignerPair.privateKey),
};

const managedGrantFixture = (name: string) => {
  const legacy = cloudContractFixture(name);
  const {
    accessKeyId: _id,
    expiresAt: _expires,
    rotateAfterSec: _after,
    previousKeyExpiresAt: _previous,
    // FL-1676: the repository format encrypts on this server; a grant names no storage-side key any more
    sseC: _sseC,
    credentials,
    ...metadata
  } = legacy;
  const current = cloudRepositoryGrant('upload');
  return {
    ...metadata,
    version: 4,
    coverage: current.coverage,
    objectFormats: current.objectFormats,
    ...(credentials && {
      capability: {
        ...current.capability,
        credentials: { ...credentials, sessionToken: 'synthetic-session-token-example' },
      },
    }),
  };
};

describe(CloudBackupService.name, () => {
  let sut: CloudBackupService;
  let mocks: ReturnType<typeof getMocks>;
  let metadata: Record<string, unknown>;
  let operations: Record<string, Mock>;
  let store: Record<string, Mock>;
  let index: Record<string, Mock>;
  let keys: Record<string, Mock>;
  let databaseBackup: Record<string, Mock>;
  let cloudBackup: Record<string, Mock>;
  let details: Record<string, Mock>;
  let selection: Record<string, Mock>;
  let drills: Record<string, Mock>;
  /** FL-1676: the bucket the engine writes this server's repository into. */
  let vault: ReturnType<typeof versionedMemoryStore>;
  /** A real folder: a completed client manifest appends its signed snapshot to the history kept there. */
  let identityDir: string;

  /**
   * FL-1676: keep `manifest` (the shape a catalog has, as older specs wrote it) as a real backup in the bucket,
   * under `name` (default `MANIFEST_KEY`). Each file's bytes are the text its SHA-256 was made from, so a
   * restore can check them; the catalog places each file at its storage path and the dump uncompressed. The
   * bucket is emptied first: one spec, one set of backups. Answers the catalog that was stored.
   */
  const keep = async (
    manifest: Record<string, any>,
    options: { name?: string; append?: boolean; contents?: Record<string, Buffer | string> } = {},
  ) => {
    const name = options.name ?? MANIFEST_KEY;
    const [, sequence, id] = /\/s\/(\d{12})-([\da-f]+)$/.exec(name)!;
    if (!options.append) vault.objects.clear();
    const contents = new Map(
      ['a', 'b', 'c', 'sidecar', 'dump', 'locked-key', 'profile', 'thumb', 'video'].map((text) => [hex(text), text]),
    );
    const files: Record<string, Buffer> = {};
    const bytesOf = (sha256: string) =>
      Buffer.from(options.contents?.[sha256] ?? contents.get(sha256) ?? `bytes of ${sha256}`);
    const place = (file: Record<string, any>) => {
      const bytes = bytesOf(file.sha256);
      const objectKey = file.objectKey?.startsWith('files/') ? file.objectKey : treeKey(fileTreePath(file.path));
      files[objectKey] = bytes;
      return { ...file, objectKey, sha256: createHash('sha256').update(bytes).digest('hex'), size: bytes.length };
    };
    const catalog = {
      ...manifest,
      format: 'frameleaf-backup-manifest',
      version: 4,
      albums: manifest.albums ?? {},
      people: manifest.people ?? {},
      profiles: Object.fromEntries(Object.entries(manifest.profiles ?? {}).map(([k, f]) => [k, place(f as never)])),
      ...(manifest.lockedKeys && {
        lockedKeys: Object.fromEntries(Object.entries(manifest.lockedKeys).map(([k, f]) => [k, place(f as never)])),
      }),
      assets: Object.fromEntries(
        Object.entries(manifest.assets ?? {}).map(([assetId, item]: [string, any]) => [
          assetId,
          { ...item, files: item.files.map((file: Record<string, any>) => place(file)) },
        ]),
      ),
      database: manifest.database
        ? (() => {
            const bytes =
              manifest.database.sha256 === SHA_DUMP ? Buffer.from('dump') : bytesOf(manifest.database.sha256);
            const key = `database/${basename(manifest.database.key).replace(/\.gz$/, '')}`;
            files[key] = bytes;
            return { key, sha256: createHash('sha256').update(bytes).digest('hex'), size: bytes.length };
          })()
        : null,
    };
    await storeTestBackup(vault, {
      vaultId: INSTANCE_ID,
      sequence: Number(sequence),
      snapshotId: id,
      catalog,
      files,
      keyring: clientRing,
    });
    return catalog;
  };

  /** FL-1676: the backups the engine stored in `vault`, and the catalog of one of them (default: the newest). */
  const stored = async () => {
    const repository = await openVault(vault, clientRing);
    await repository.loadIndex();
    const snapshots = await repository.listSnapshots();
    const catalog = async (at = -1) =>
      readVaultCatalog(repository, await repository.readSnapshot(snapshots.at(at)!.key));
    return { repository, snapshots, catalog };
  };
  /** FL-1676: whether the newest stored backup holds a file of this server at its place. */
  const holds = async (path: string) => {
    const { repository, snapshots } = await stored();
    return !!(await find(repository, await repository.readSnapshot(snapshots.at(-1)!.key), fileTreePath(path)));
  };

  /** FL-1676: every file a run lists is made on disk, with bytes of its own, so the engine can read it. */
  const materialize = async (paths: string[]) => {
    for (const path of paths) {
      if (!path.startsWith(MEDIA.root)) continue;
      await mkdir(dirname(path), { recursive: true });
      await writeFile(path, `content of ${path.slice(MEDIA.root.length)}`, { flag: 'wx' }).catch(() => {});
    }
  };
  const indexForRun = () =>
    new Proxy(index, {
      get: (target, name: string) => {
        if (name === 'listAssets') {
          return async (...args: unknown[]) => {
            const page = (await target.listAssets(...args)) as Array<{
              originalPath: string;
              files: { path: string }[];
            }>;
            await materialize(page.flatMap((item) => [item.originalPath, ...item.files.map(({ path }) => path)]));
            return page;
          };
        }
        if (name === 'listProfileImages') {
          return async () => {
            const profiles = (await target.listProfileImages()) as Array<{ path: string }>;
            await materialize(profiles.map(({ path }) => path));
            return profiles;
          };
        }
        return target[name];
      },
    });

  const build = () =>
    new CloudBackupService(
      mocks.logger as never,
      mocks.config as never,
      mocks.systemMetadata as never,
      mocks.forkSchema as never,
      mocks.database as never,
      mocks.instanceIdentity as never,
      mocks.frameleafCloud as never,
      mocks.event as never,
      mocks.websocket as never,
      operations as never,
      mocks.storage as never,
      mocks.crypto as never,
      store as never,
      indexForRun() as never,
      keys as never,
      databaseBackup as never,
      cloudBackup as never,
      mocks.user as never,
      mocks.cron as never,
      mocks.job as never,
      details as never,
      selection as never,
      mocks.lockedEncryption as never,
      drills as never,
    );

  const configWrites = () =>
    mocks.systemMetadata.set.mock.calls
      .filter(([key]) => key === SystemMetadataKey.SystemConfig)
      .map(([, value]) => value);
  const savedConfig = () =>
    readConfig({
      configRepo: mocks.config,
      metadataRepo: mocks.systemMetadata as never,
      logger: mocks.logger as never,
    });

  const keyRequest = () =>
    mocks.websocket.serverSend.mock.calls.findLast(
      ([name]) => name === 'CloudBackupKeyRequest',
    )?.[1] as BackupKeyRequest;

  beforeEach(async () => {
    identityDir = await mkdtemp(join(tmpdir(), 'cloud-backup-identity-'));
    await rm(MEDIA.root, { recursive: true, force: true });
    await mkdir(MEDIA.root, { recursive: true });
    vi.mocked(loadBackupWorkerIdentity).mockReset().mockResolvedValue(workerIdentity);
    vi.mocked(selectBackupLocation).mockReset();
    mocks = getMocks();
    // after the mocks, which set their own media folder
    StorageCore.setMediaLocation(MEDIA.root);
    await mkdir(StorageCore.getBaseFolder(StorageFolder.Backups), { recursive: true });
    metadata = {};
    mocks.systemMetadata.get.mockImplementation((name) => Promise.resolve(metadata[name] as never));
    mocks.systemMetadata.set.mockImplementation((name: string, value: unknown) => {
      metadata[name] = value;
      return Promise.resolve();
    });
    mocks.config.getEnv.mockReturnValue(
      mockEnvData({ frameleafCloud: { ...mockEnvData({}).frameleafCloud, identityDir } }),
    );
    mocks.instanceIdentity.loadOrCreate.mockResolvedValue(instance as never);
    mocks.instanceIdentity.currentSigner.mockReturnValue(snapshotSigner);
    mocks.event.emit.mockResolvedValue();
    mocks.storage.stat.mockResolvedValue({ size: 100, mtime: new Date('2026-09-01T00:00:00.000Z') } as never);
    mocks.storage.readdir.mockResolvedValue([]);
    mocks.crypto.hashFile.mockImplementation((path: string | Buffer) =>
      Promise.resolve(Buffer.from(hex(String(path).includes('dump') ? 'dump' : String(path)), 'hex')),
    );

    details = {
      putBack: vi.fn().mockResolvedValue(true),
      recreate: vi.fn().mockImplementation(({ assetId }) => Promise.resolve({ status: 'created', assetId })),
      restoreAlbum: vi.fn().mockResolvedValue('created'),
      restoreStacks: vi.fn().mockResolvedValue(undefined),
    };
    operations = {
      getActiveOfKind: vi.fn().mockResolvedValue(undefined),
      getOfKind: vi.fn().mockResolvedValue(undefined),
      createExclusive: vi.fn().mockResolvedValue({ created: operationOf() }),
      requestPause: vi.fn().mockResolvedValue(operationOf()),
      resume: vi.fn().mockResolvedValue(operationOf()),
      requestCancel: vi.fn().mockResolvedValue(operationOf()),
      claimNext: vi.fn().mockResolvedValue(undefined),
      heartbeat: vi.fn().mockResolvedValue(true),
      reportProgress: vi.fn().mockResolvedValue(true),
      setBulkResult: vi.fn().mockResolvedValue(running),
      beginValidation: vi.fn().mockResolvedValue(true),
      complete: vi.fn().mockResolvedValue(true),
      fail: vi.fn().mockResolvedValue('failed'),
      requeue: vi.fn().mockResolvedValue(true),
      acknowledgeCancel: vi.fn().mockResolvedValue(true),
      settlePause: vi.fn().mockResolvedValue(true),
    };
    vault = versionedMemoryStore();
    store = {
      probe: vi.fn().mockResolvedValue({ state: 'empty' }),
      claim: vi.fn().mockResolvedValue({ existing: false, claimedAt: '2026-09-26T03:00:00.000Z' }),
      // FL-1676: the engine's view of the bucket, or of an exported copy of it, as the repository answers
      store: vi.fn((connection: { offlineDirectory?: string }) =>
        connection.offlineDirectory ? dirStore(connection.offlineDirectory) : vault,
      ),
      readMarker: vi.fn().mockResolvedValue({
        format: 'frameleaf-backup',
        version: 1,
        instanceId: INSTANCE_ID,
        keyFingerprint: fingerprint,
        claimedAt: '2026-09-25T00:00:00.000Z',
      }),
    };
    index = {
      createManifest: vi.fn().mockImplementation(({ key }) => Promise.resolve({ id: MANIFEST_ID, key })),
      getManifest: vi.fn().mockResolvedValue(undefined),
      finishManifest: vi.fn().mockResolvedValue(undefined),
      deleteBucket: vi.fn().mockResolvedValue(undefined),
      getManifestKeys: vi.fn().mockResolvedValue(new Set()),
      adoptManifests: vi.fn().mockResolvedValue(0),
      listKeptManifests: vi.fn().mockResolvedValue([]),
      getOwnerBackupCandidates: vi
        .fn()
        .mockImplementation(
          async (bucket: string) =>
            new Set((await index.listKeptManifests(bucket)).map(({ key }: { key: string }) => key)),
        ),
      markManifests: vi.fn().mockResolvedValue(0),
      restorePrunedManifests: vi.fn().mockResolvedValue(0),
      getOwnerRestoreIdentities: vi.fn().mockResolvedValue({}),
      getOwnerHistoryState: vi.fn().mockResolvedValue(new Map()),
      getLibraryState: vi.fn().mockResolvedValue(new Map()),
      getTakenPaths: vi.fn().mockResolvedValue(new Set()),
      getOwnerNames: vi.fn().mockResolvedValue(new Map()),
      endAbandonedManifests: vi.fn().mockResolvedValue(0),
      countAssets: vi.fn().mockResolvedValue(3),
      listAssets: vi.fn().mockResolvedValue([]),
      listProfileImages: vi.fn().mockResolvedValue([]),
      getAssetDetails: vi.fn().mockResolvedValue(new Map()),
      getAlbumRecords: vi.fn().mockResolvedValue(new Map()),
      getPersonRecords: vi.fn().mockResolvedValue(new Map()),
      getAlbumMembers: vi.fn().mockResolvedValue(new Map()),
    };
    drills = {
      start: vi.fn().mockResolvedValue(undefined),
      finish: vi.fn().mockResolvedValue(undefined),
      remove: vi.fn().mockResolvedValue(undefined),
      get: vi.fn().mockResolvedValue(undefined),
      list: vi.fn().mockResolvedValue([]),
      latestFinished: vi.fn().mockResolvedValue(undefined),
      assetsAddedAt: vi.fn().mockResolvedValue(new Map()),
    };
    selection = {
      getDecisionRun: vi.fn().mockResolvedValue(undefined),
      captureInventory: vi.fn().mockResolvedValue({ inventoryAt: new Date(), created: true }),
      getEligibleOwners: vi.fn().mockResolvedValue(new Set()),
      recordIncluded: vi.fn().mockResolvedValue(undefined),
      getDecisionAccounts: vi.fn().mockResolvedValue([]),
      getCoverageReport: vi.fn().mockResolvedValue(undefined),
      createCoverageReport: vi.fn(),
      updateCoverageReport: vi.fn().mockResolvedValue(undefined),
      listDueCoverageReports: vi.fn().mockResolvedValue([]),
      getLatestCoverageReport: vi.fn().mockResolvedValue(undefined),
      findDecisionRunByManifest: vi.fn().mockResolvedValue(undefined),
      getInventoryPage: vi.fn().mockResolvedValue([]),
      listAccounts: vi.fn().mockResolvedValue([]),
    };
    keys = {
      read: vi.fn().mockResolvedValue(null),
      write: vi.fn().mockResolvedValue({ path: '/identity/cloud-backup.key', created: true }),
      remove: vi.fn().mockResolvedValue(undefined),
    };
    databaseBackup = {
      // a real dump, gzipped as the server makes it; a run stores it uncompressed
      createDatabaseBackup: vi.fn().mockImplementation(async () => {
        const path = join(StorageCore.getBaseFolder(StorageFolder.Backups), dumpName);
        await writeFile(
          path,
          gzipSync('-- PostgreSQL database dump\nSELECT 1;\n-- PostgreSQL database dump complete\n'),
        );
        return path;
      }),
    };
    cloudBackup = {
      metadata: vi.fn().mockResolvedValue(null),
      locations: vi.fn().mockResolvedValue({ version: 2, locations: [] }),
      grant: vi.fn(),
      rotate: vi.fn(),
      usage: vi.fn(),
      reportRun: vi.fn().mockResolvedValue(undefined),
      putSettings: vi.fn().mockResolvedValue(undefined),
      putEscrow: vi.fn().mockResolvedValue(undefined),
      getEscrow: vi.fn(),
      deleteEscrow: vi.fn().mockResolvedValue(undefined),
      reportSnapshot: vi.fn().mockResolvedValue(undefined),
      acquireLease: vi.fn().mockImplementation((_api, leaseId: string, operation: string) =>
        Promise.resolve({
          leaseId,
          operation,
          acquiredAt: '2026-09-26T03:00:00.000Z',
          expiresAt: '2026-09-26T03:05:00.000Z',
          heartbeatAfterSec: 60,
        }),
      ),
      heartbeatLease: vi.fn().mockResolvedValue(undefined),
      releaseLease: vi.fn().mockResolvedValue(undefined),
      listSnapshots: vi.fn().mockResolvedValue([]),
      putRecoveryPackage: vi.fn().mockResolvedValue(undefined),
      deleteRecoveryPackages: vi.fn().mockResolvedValue(undefined),
    };
    sut = build();
    // an own-memory key is asked for without waiting; a spec that needs the wait sets it
    sut.keyAskMs = 0;
  });
  afterEach(() => sut.onShutdown());
  afterEach(() => rm(identityDir, { recursive: true, force: true }));
  afterAll(() => rm(MEDIA.root, { recursive: true, force: true }));
  // FL-406: every cloud backup notice carries a system template whose English matches the supplied text
  afterEach(() => expectLocalisedSystemNotices(mocks.event.emit));

  // FL-697: managed restores advance the saved history with Cloud's signed records, never trusting them blindly
  describe('managed snapshot history from Frameleaf Cloud', () => {
    const internal = () =>
      sut as unknown as {
        withCloudHistory: (history: BackupRecoveryHistory | null) => Promise<BackupRecoveryHistory | null>;
        managedApi: () => Promise<{ api: string; token: string }>;
      };

    beforeEach(() => {
      vi.spyOn(internal(), 'managedApi').mockResolvedValue({ api: 'https://cloud.test', token: 'synthetic' });
    });

    it('selects the newest Cloud record that chains from the saved anchor', async () => {
      const fixture = recoveryFixture();
      const third = fixture.snapshot(3, fixture.second.digest);
      cloudBackup.listSnapshots.mockResolvedValue([third]);
      const history = await internal().withCloudHistory(fixture.history);
      expect(cloudBackup.listSnapshots).toHaveBeenCalledWith(expect.anything(), fixture.vaultId, 2);
      expect(selectBackupSnapshot(history!).record.digest).toBe(third.digest);
    });

    it('keeps the saved history when Cloud is unreachable', async () => {
      const fixture = recoveryFixture();
      cloudBackup.listSnapshots.mockRejectedValue(new Error('offline'));
      await expect(internal().withCloudHistory(fixture.history)).resolves.toBe(fixture.history);
    });

    it('keeps the saved history when Cloud returns a record the pinned keys did not sign', async () => {
      const fixture = recoveryFixture();
      const forged = recoveryFixture().snapshot(3, fixture.second.digest);
      cloudBackup.listSnapshots.mockResolvedValue([forged]);
      const history = await internal().withCloudHistory(fixture.history);
      expect(selectBackupSnapshot(history!).record.digest).toBe(fixture.second.digest);
    });
  });

  describe('metadata update races', () => {
    const internal = () =>
      sut as unknown as {
        updateMetadata: (change: (current: FrameleafCloudBackup) => FrameleafCloudBackup) => Promise<void>;
        refreshManagedUsage: (current: FrameleafCloudBackup, linked: boolean) => Promise<FrameleafCloudBackup>;
        managedApi: () => Promise<{ api: string; token: string }>;
      };

    it('checks active operations under the bucket lock before turning backup off', async () => {
      const held = new Set<DatabaseLock>();
      const lock = new AsyncLock();
      mocks.database.withLock.mockImplementation((key, callback) =>
        lock.acquire(String(key), async () => {
          held.add(key);
          try {
            return await callback();
          } finally {
            held.delete(key);
          }
        }),
      );
      metadata[SystemMetadataKey.FrameleafCloudBackup] = claim();
      metadata[SystemMetadataKey.SystemConfig] = enabledConfig();
      const set = mocks.systemMetadata.set.getMockImplementation()!;
      mocks.systemMetadata.set.mockImplementation((name, value, overwrite) => {
        if (name === SystemMetadataKey.SystemConfig) expect(held.has(DatabaseLock.FrameleafCloudBackup)).toBe(true);
        return set(name, value, overwrite);
      });
      mocks.event.emit.mockImplementation(() => {
        expect(held.has(DatabaseLock.FrameleafCloudBackup)).toBe(false);
        return Promise.resolve();
      });
      operations.getActiveOfKind.mockImplementationOnce(() => {
        expect(held.has(DatabaseLock.FrameleafCloudBackup)).toBe(true);
        return Promise.resolve(undefined);
      });
      await sut.turnOff(authStub.admin);
      expect((await savedConfig()).frameleafCloud.cloudBackup.enabled).toBe(false);
    });

    it('preserves fields from simultaneous metadata updates under the existing bucket lock', async () => {
      const lock = new AsyncLock();
      mocks.database.withLock.mockImplementation((key, callback) => lock.acquire(String(key), callback));
      metadata[SystemMetadataKey.FrameleafCloudBackup] = claim();
      await Promise.all([
        internal().updateMetadata((current) => ({ ...current, lastCheckAt: 'check' })),
        internal().updateMetadata((current) => ({ ...current, lastFullVerifyAt: 'verify' })),
      ]);
      expect(metadata[SystemMetadataKey.FrameleafCloudBackup]).toMatchObject({
        lastCheckAt: 'check',
        lastFullVerifyAt: 'verify',
      });
    });

    it.each([
      ['bucket', { bucketRef: 'replacement' }],
      ['key', { keyFingerprint: 'replacement' }],
      ['target', { target: 'byo-s3' as const }],
      ['instance', { instanceId: 'replacement' }],
      ['bucket name', { bucket: 'replacement' }],
      ['region', { region: 'replacement' }],
      ['storage ID', { managed: { storageId: 'replacement' } }],
      ['location', { managed: { location: { locationId: 'replacement' } } }],
    ] as const)('ignores a delayed usage response after setup changes the %s', async (_changed, patch) => {
      const before = claim({ target: 'managed' });
      metadata[SystemMetadataKey.FrameleafCloudBackup] = before;
      vi.spyOn(internal(), 'managedApi').mockResolvedValue({ api: 'https://cloud.test', token: 'synthetic' });
      const { promise, resolve } = Promise.withResolvers<unknown>();
      cloudBackup.usage.mockReturnValue(promise);
      const refresh = internal().refreshManagedUsage(before, true);
      await vi.waitFor(() => expect(cloudBackup.usage).toHaveBeenCalledOnce());
      const replacement = { ...before, ...patch };
      metadata[SystemMetadataKey.FrameleafCloudBackup] = replacement;
      resolve({
        includedBytes: 10,
        readOnly: false,
        readOnlyReason: null,
        measuredAt: 'now',
        bytesCurrent: 2,
        objects: 1,
        allowanceBytes: 10,
        extraBlocks: 0,
      });
      await refresh;
      expect(metadata[SystemMetadataKey.FrameleafCloudBackup]).toEqual(replacement);
    });

    it('merges usage into the latest managed state without losing a newer refusal', async () => {
      const before = claim({
        target: 'managed',
        managed: { checkedAt: '2000-01-01', readOnly: false, readOnlyReason: null, quotaBytes: 1 },
      });
      metadata[SystemMetadataKey.FrameleafCloudBackup] = before;
      vi.spyOn(internal(), 'managedApi').mockResolvedValue({ api: 'https://cloud.test', token: 'synthetic' });
      cloudBackup.usage.mockImplementation(() => {
        metadata[SystemMetadataKey.FrameleafCloudBackup] = {
          ...before,
          managed: { ...before.managed, refusal: 'new refusal' },
        };
        return Promise.resolve({
          includedBytes: 10,
          readOnly: false,
          readOnlyReason: null,
          measuredAt: 'now',
          bytesCurrent: 2,
          objects: 1,
          allowanceBytes: 10,
          extraBlocks: 0,
        });
      });
      await internal().refreshManagedUsage(before, true);
      expect(metadata[SystemMetadataKey.FrameleafCloudBackup]).toMatchObject({
        managed: { refusal: 'new refusal', quotaBytes: 10, usage: { bytesCurrent: 2 } },
      });
    });

    it('returns cached managed usage immediately from getStatus while refreshing stale usage in the background', async () => {
      const before = claim({
        target: 'managed',
        managed: {
          checkedAt: '2000-01-01T00:00:00.000Z',
          readOnly: false,
          readOnlyReason: null,
          quotaBytes: 100,
          usage: {
            measuredAt: '2000-01-01T00:00:00.000Z',
            bytesCurrent: 42,
            objects: 3,
            allowanceBytes: 100,
            extraBlocks: 0,
          },
        },
      });
      metadata[SystemMetadataKey.FrameleafCloudBackup] = before;
      metadata[SystemMetadataKey.SystemConfig] = enabledConfig('managed');
      mocks.config.getEnv.mockReturnValue(
        mockEnvData({ frameleafCloud: { ...mockEnvData({}).frameleafCloud, url: 'https://cloud.test' } }),
      );
      metadata[SystemMetadataKey.FrameleafCloudLink] = {
        status: 'linked',
        cloudUrl: 'https://cloud.test',
        instanceId: before.instanceId,
        accountId: 'acc-1',
        linkedAt: '2026-01-01T00:00:00.000Z',
      };
      vi.spyOn(internal(), 'managedApi').mockResolvedValue({ api: 'https://cloud.test', token: 'synthetic' });
      const { promise, resolve } = Promise.withResolvers<unknown>();
      cloudBackup.usage.mockReturnValue(promise);

      // getStatus must resolve immediately with the cached usage without awaiting the outbound Frameleaf Cloud call.
      const status = await sut.getStatus();
      expect(status.usage).toEqual({ objects: 3, bytes: 42 });
      await vi.waitFor(() => expect(cloudBackup.usage).toHaveBeenCalledOnce());

      resolve({
        includedBytes: 100,
        readOnly: false,
        readOnlyReason: null,
        measuredAt: '2026-10-01T00:00:00.000Z',
        bytesCurrent: 99,
        objects: 7,
        allowanceBytes: 100,
        extraBlocks: 0,
      });
      await vi.waitFor(() =>
        expect(metadata[SystemMetadataKey.FrameleafCloudBackup]).toMatchObject({
          managed: { usage: { bytesCurrent: 99, objects: 7 } },
        }),
      );
    });
  });

  describe('ordinary checkpoint claim authority', () => {
    it.each(
      ['run', 'task'].flatMap((mode) => ['cancelled', 'claim-lost', 'resumed'].map((state) => ({ mode, state }))),
    )('rechecks authority after a failed pause: $mode / $state', async ({ mode, state }) => {
      metadata[SystemMetadataKey.FrameleafCloudBackup] = claim();
      const operation = operationOf(mode === 'task' ? { snapshot: { task: 'verify' } } : {});
      const result = { ...emptyRunResult(), manifestId: MANIFEST_ID };
      const written = { ...running, pauseRequestedAt: new Date() };
      operations.setBulkResult.mockResolvedValue(written);
      operations.settlePause.mockResolvedValue(false);
      operations.heartbeat.mockResolvedValue(state === 'resumed');
      operations.acknowledgeCancel.mockResolvedValue(state === 'cancelled');

      const answer =
        mode === 'run'
          ? await sut['proceed'](operation.id, 'claim-1', written, operation, result)
          : await sut['checkpointTask'](operation, 'claim-1', result, { processed: 1, total: 2, progress: 50 });

      expect(operations.heartbeat).toHaveBeenCalledWith(operation.id, 'claim-1', expect.any(Number), {
        requireActiveClaim: true,
      });
      if (state === 'resumed') {
        expect(answer).toBe(mode === 'run' ? true : 'continue');
        expect(operations.acknowledgeCancel).not.toHaveBeenCalled();
      } else {
        expect(answer).toBe(mode === 'run' ? false : state === 'cancelled' ? 'cancelled' : 'stopped');
        expect(operations.acknowledgeCancel).toHaveBeenCalledWith(operation.id, 'claim-1', { released: false });
      }
      if (mode === 'run' && state === 'cancelled') {
        expect(index.finishManifest).toHaveBeenCalledWith(MANIFEST_ID, { status: 'cancelled' });
        expect(metadata[SystemMetadataKey.FrameleafCloudBackup]).toMatchObject({ lastRun: { status: 'cancelled' } });
      } else {
        expect(index.finishManifest).not.toHaveBeenCalled();
        expect(mocks.systemMetadata.set).not.toHaveBeenCalled();
      }
    });

    it.each(['run', 'task'].flatMap((mode) => [false, true].map((acknowledged) => ({ mode, acknowledged }))))(
      'only records cancellation after acknowledgement: $mode / $acknowledged',
      async ({ mode, acknowledged }) => {
        metadata[SystemMetadataKey.FrameleafCloudBackup] = claim();
        const operation = operationOf(mode === 'task' ? { snapshot: { task: 'verify' } } : {});
        const result = { ...emptyRunResult(), manifestId: MANIFEST_ID };
        const written = { ...running, cancelRequestedAt: new Date() };
        operations.setBulkResult.mockResolvedValue(written);
        operations.acknowledgeCancel.mockResolvedValue(acknowledged);

        const answer =
          mode === 'run'
            ? await sut['proceed'](operation.id, 'claim-1', written, operation, result)
            : await sut['checkpointTask'](operation, 'claim-1', result, { processed: 1, total: 2, progress: 50 });

        expect(answer).toBe(mode === 'run' ? false : acknowledged ? 'cancelled' : 'stopped');
        if (mode === 'run' && acknowledged) {
          expect(index.finishManifest).toHaveBeenCalledWith(MANIFEST_ID, { status: 'cancelled' });
          expect(metadata[SystemMetadataKey.FrameleafCloudBackup]).toMatchObject({ lastRun: { status: 'cancelled' } });
        } else {
          expect(index.finishManifest).not.toHaveBeenCalled();
          expect(mocks.systemMetadata.set).not.toHaveBeenCalled();
        }
      },
    );
  });

  describe('task checkpoint progress', () => {
    beforeEach(() => vi.useFakeTimers());
    afterEach(() => vi.useRealTimers());

    it('only advancing persisted item counts extend the idle deadline', async () => {
      const operation = operationOf({ snapshot: { task: 'verify' } });
      const checkpoint = (processed: number) =>
        (
          sut as unknown as {
            checkpointTask: (
              operation: MediaOperation,
              token: string,
              result: object,
              units: { processed: number; total: number; progress: number },
            ) => Promise<string>;
          }
        ).checkpointTask(operation, 'claim-1', { checked: processed }, { processed, total: 10, progress: 10 });
      let advance!: (processed: number) => Promise<string>;
      const task = withOperationExecution(
        { renew: () => Promise.resolve(true), leaseMs: 60_000, pollMs: 10, deadlineMs: 100, idleMs: 100 },
        async () => {
          const signal = executionSignal()!;
          const context = operationExecution.getStore()!;
          await new Promise<never>((_resolve, reject) => {
            advance = (processed) => operationExecution.run(context, () => checkpoint(processed));
            signal.addEventListener('abort', () => reject(signal.reason), { once: true });
          });
        },
      );
      const rejection = expect(task).rejects.toBeInstanceOf(OperationDeadlineError);
      await vi.advanceTimersByTimeAsync(80);
      await advance(1);
      await vi.advanceTimersByTimeAsync(80);
      await advance(1);
      await vi.advanceTimersByTimeAsync(21);
      await rejection;
      expect(operations.setBulkResult).toHaveBeenCalledTimes(2);
      expect(vi.getTimerCount()).toBe(0);
    });
  });

  describe('setup', () => {
    const setup = (overrides: Record<string, unknown> = {}) =>
      sut.setup(authStub.admin, {
        target: 'byo-s3',
        s3,
        keyMode: 'server',
        key: keyFileOf((overrides.keyMode as 'server' | 'own-stored' | 'own-memory' | undefined) ?? 'server'),
        ...overrides,
      } as never);

    it('clears failed hourly checks once the backup is switched off (FL-2109)', async () => {
      metadata[SystemMetadataKey.SystemConfig] = enabledConfig();
      const oldConfig = await savedConfig();
      sut.onConfigUpdate({ oldConfig, newConfig: oldConfig });
      expect(mocks.job.clearRepeatedFailures).not.toHaveBeenCalled();

      const newConfig = structuredClone(oldConfig);
      newConfig.frameleafCloud.cloudBackup.enabled = false;
      sut.onConfigUpdate({ oldConfig, newConfig });
      expect(mocks.job.clearRepeatedFailures).toHaveBeenCalledWith(JobName.CloudBackupVerify);
    });

    it('does not install a memory key if a lock overtakes setup', async () => {
      metadata[SystemMetadataKey.FrameleafCloudBackup] = claim({ keyMode: 'own-memory' });
      metadata[SystemMetadataKey.SystemConfig] = enabledConfig('own-memory');
      const oldConfig = await savedConfig();
      const newConfig = structuredClone(oldConfig);
      newConfig.frameleafCloud.cloudBackup.enabled = false;
      let release!: () => void;
      const barrier = new Promise<void>((done) => (release = done));
      store.claim.mockReturnValueOnce(barrier.then(() => ({ existing: true, claimedAt: '2026-09-25T00:00:00.000Z' })));
      const pending = setup({ keyMode: 'own-memory', acknowledgement: 'I understand' });
      await vi.waitFor(() => expect(store.claim).toHaveBeenCalledOnce());
      sut.onConfigUpdate({ oldConfig, newConfig });
      const rejected = expect(pending).rejects.toThrow('changed or locked');
      release();
      await rejected;
      await expect(sut.getStatus()).resolves.toMatchObject({ keyLoaded: false });
    });

    it('claims the bucket with the generated key and keeps the key only in its 0600 key file (server mode)', async () => {
      mocks.crypto.randomBytes.mockReturnValue(key);
      const generated = sut.generateKey();
      expect(generated).toMatchObject({ key: key.toString('base64'), fingerprint });
      expect(generated.recoveryCode).toMatch(/^FLRK-/);
      keys.read.mockResolvedValue(keyFileOf());

      // the recovery key file built around the generated key, with its client roots
      const status = await setup({ key: keyFileOf() });

      expect(store.claim).toHaveBeenCalledWith(
        expect.objectContaining({ endpoint: s3.endpoint, bucket: s3.bucket, region: 'eu-central-2' }),
        expect.objectContaining({ instanceId: INSTANCE_ID, keyFingerprint: fingerprint }),
      );
      // the claim carries only the key's fingerprint, never the key
      expect(JSON.stringify(store.claim.mock.calls)).not.toContain(key.toString('base64'));
      expect(keys.write).toHaveBeenCalledWith(
        identityDir,
        fingerprint,
        expect.stringContaining(key.toString('base64')),
      );
      expect(JSON.parse(keys.write.mock.calls[0][2] as string)).toMatchObject({ mode: 'server', fingerprint });
      // the key file is written and read back before the bucket is claimed with it
      expect(keys.write.mock.invocationCallOrder[0]).toBeLessThan(store.claim.mock.invocationCallOrder[0]);

      // the key is never configuration: only the secret access key is, as a write-only credential
      const persisted = configWrites().at(-1)!;
      const saved = await savedConfig();
      expect(saved).toMatchObject({
        frameleafCloud: {
          cloudBackup: { enabled: true, target: 'byo-s3', keyMode: 'server', s3: { secretAccessKey: 's3-secret' } },
        },
      });
      expect(JSON.stringify([persisted, saved])).not.toContain(key.toString('base64'));
      expect(JSON.stringify(metadata[SystemMetadataKey.FrameleafCloudBackup])).not.toContain(key.toString('base64'));
      expect(metadata[SystemMetadataKey.FrameleafCloudBackup]).toMatchObject({
        bucketRef: ref,
        instanceId: INSTANCE_ID,
        keyMode: 'server',
        keyFingerprint: fingerprint,
      });
      expect(mocks.event.emit).toHaveBeenCalledWith('ConfigUpdate', expect.anything());
      expect(JSON.stringify(status)).not.toContain(key.toString('base64'));
      expect(status).toMatchObject({ keyLoaded: true, keyFingerprint: fingerprint });
    });

    it('keeps a copy of your own key on this server in own-stored mode, never escrowed', async () => {
      await setup({ keyMode: 'own-stored' });

      expect(keys.write).toHaveBeenCalledOnce();
      expect(JSON.parse(keys.write.mock.calls[0][2] as string)).toMatchObject({ mode: 'own-stored' });
    });

    it('never saves the key in own-memory mode, and asks for the typed acknowledgement first', async () => {
      await expect(setup({ keyMode: 'own-memory' })).rejects.toBeInstanceOf(BadRequestException);
      expect(store.claim).not.toHaveBeenCalled();

      const status = await setup({ keyMode: 'own-memory', acknowledgement: ' I understand ' });

      expect(keys.write).not.toHaveBeenCalled();
      expect(mocks.websocket.serverSend).not.toHaveBeenCalledWith('CloudBackupKeyShare', expect.anything());
      expect(JSON.stringify(mocks.websocket.serverSend.mock.calls)).not.toContain(key.toString('base64'));
      expect(status.keyLoaded).toBe(true);
    });

    it('refuses Frameleaf-managed storage while this server is not linked to Frameleaf Cloud', async () => {
      const vaultId = 'f0000000-0000-4000-8000-000000000001';
      mocks.instanceIdentity.loadOrCreate.mockResolvedValue({ ...instance, instanceId: vaultId } as never);
      const file = addClientBackupKeys({ ...JSON.parse(keyFileOf()), instanceId: vaultId });
      await expect(setup({ target: 'managed', key: JSON.stringify(file) })).rejects.toThrow(
        'not linked to Frameleaf Cloud',
      );
      expect(store.claim).not.toHaveBeenCalled();
    });

    it('refuses a bucket the claim refuses, retaining the stored key without activating backup', async () => {
      store.claim.mockRejectedValue(
        new CloudBackupClaimError(
          'claimed-by-another-server',
          'This bucket already holds frameleaf-backup.json for another Frameleaf server.',
        ),
      );

      await expect(setup()).rejects.toThrow(ConflictException);
      expect(keys.write).toHaveBeenCalledOnce();
      expect(keys.remove).not.toHaveBeenCalled();
      expect(configWrites()).toHaveLength(0);
      expect(metadata[SystemMetadataKey.FrameleafCloudBackup]).toBeUndefined();
    });

    it.each(['server', 'own-stored'])(
      'retains the %s key when the provider accepts the claim but its response is lost',
      async (keyMode) => {
        let claimed = false;
        store.claim.mockImplementation(() => {
          claimed = true;
          return Promise.reject(new Error('claim response lost'));
        });

        await expect(setup({ keyMode })).rejects.toThrow();
        expect(claimed).toBe(true);
        expect(keys.write).toHaveBeenCalledOnce();
        expect(keys.remove).not.toHaveBeenCalled();
        expect(configWrites()).toHaveLength(0);
        expect(metadata[SystemMetadataKey.FrameleafCloudBackup]).toBeUndefined();
      },
    );

    it('keeps a key file that was already there when the claim fails', async () => {
      keys.write.mockResolvedValue({ path: '/identity/cloud-backup.key', created: false });
      store.claim.mockRejectedValue(
        new CloudBackupClaimError('not-empty', 'This bucket already contains other files.'),
      );

      await expect(setup()).rejects.toThrow(ConflictException);
      expect(keys.remove).not.toHaveBeenCalled();
    });

    it('never claims a bucket with a key it could not keep', async () => {
      keys.write.mockRejectedValue(new Error('EACCES: permission denied'));

      await expect(setup()).rejects.toThrow('could not be stored on this server');
      expect(store.claim).not.toHaveBeenCalled();
    });

    it('does not activate roots from a failed key-file write', async () => {
      const vaultId = 'f0000000-0000-4000-8000-000000000001';
      mocks.instanceIdentity.loadOrCreate.mockResolvedValue({ ...instance, instanceId: vaultId } as never);
      const file = JSON.stringify(addClientBackupKeys({ ...JSON.parse(keyFileOf()), instanceId: vaultId }));
      keys.write.mockRejectedValue(new Error('EACCES'));
      await expect(setup({ key: file })).rejects.toThrow('could not be stored');
      metadata[SystemMetadataKey.FrameleafCloudBackup] = claim({ keyMode: 'own-memory', instanceId: vaultId });
      await sut.unlock({ key: key.toString('base64') });
      const recipient = new CloudBackupKeyChannel('recipient', () => Promise.resolve(workerIdentity));
      try {
        const binding = metadata[SystemMetadataKey.FrameleafCloudBackup] as FrameleafCloudBackup;
        await sut.onKeyRequest((await recipient.request(binding))!);
        const share = mocks.websocket.serverSend.mock.calls.findLast(([name]) => name === 'CloudBackupKeyShare')?.[1];
        expect(await recipient.accept(share, binding)).toBe(true);
        expect(recipient.getRecovery(binding)).toBeNull();
        expect(sut['clientKeys'].size).toBe(0);
      } finally {
        recipient.close();
      }
    });

    it('forgets what it knew of a bucket it claims afresh (emptied or recreated), and keeps it for its own claim', async () => {
      metadata[SystemMetadataKey.FrameleafCloudBackup] = claim();

      await setup();

      expect(index.deleteBucket).toHaveBeenCalledWith(ref);
      expect(metadata[SystemMetadataKey.FrameleafCloudBackup]).not.toHaveProperty('reconciledAt');

      metadata[SystemMetadataKey.FrameleafCloudBackup] = claim();
      index.deleteBucket.mockClear();
      store.claim.mockResolvedValue({ existing: true, claimedAt: '2026-09-25T00:00:00.000Z' });
      await setup();

      expect(index.deleteBucket).not.toHaveBeenCalled();
      expect(metadata[SystemMetadataKey.FrameleafCloudBackup]).toMatchObject({
        reconciledAt: '2026-09-25T00:00:00.000Z',
      });
    });

    it('refuses an HTTP storage address and a key that is not 256 bits', async () => {
      // an HTTP storage address is what is being refused
      await expect(setup({ s3: { ...s3, endpoint: 'http://s3.example.test' } })).rejects.toThrow('HTTPS');
      await expect(setup({ key: 'not-a-key' })).rejects.toBeInstanceOf(BadRequestException);
      expect(store.claim).not.toHaveBeenCalled();
    });

    it('is refused while a run is active', async () => {
      operations.getActiveOfKind.mockResolvedValue({ id: RUN_1, fingerprint: null });

      await expect(setup()).rejects.toBeInstanceOf(ConflictException);
    });

    it('checks a bucket without claiming or saving anything', async () => {
      await expect(sut.check({ s3 })).resolves.toMatchObject({ ok: true, state: 'empty' });
      store.probe.mockResolvedValue({ state: 'not-empty' });
      await expect(sut.check({ s3 })).resolves.toMatchObject({ ok: false, state: 'not-empty' });
      store.probe.mockRejectedValue(new CloudBackupStoreError('refused', 403, 'AccessDenied'));
      await expect(sut.check({ s3 })).rejects.toThrow('refused these credentials');
      expect(store.claim).not.toHaveBeenCalled();
      expect(configWrites()).toHaveLength(0);
    });
  });

  describe('own-memory key', () => {
    it.each([
      ['endpoint', 'https://different-s3.test'],
      ['bucket', 'different-bucket'],
    ])('refuses stale safety proof after changed BYO %s with the same target', async (field, value) => {
      await sut.unlock({ key: key.toString('base64') });
      const settings = enabledConfig('own-memory');
      settings.frameleafCloud.cloudBackup.s3 = { ...s3, [field]: value };
      metadata[SystemMetadataKey.SystemConfig] = settings;
      await expect(sut.getSafetyAvailability()).resolves.toEqual({
        state: 'not-configured',
        bucket: null,
        readOnly: false,
        readOnlyReason: null,
      });
      expect(cloudBackup.grant).not.toHaveBeenCalled();
      expect(store.probe).not.toHaveBeenCalled();
    });

    it('reports unavailable safety states without issuing a remote storage grant', async () => {
      metadata[SystemMetadataKey.SystemConfig] = { frameleafCloud: { cloudBackup: { enabled: false, target: 'off' } } };
      await expect(sut.getSafetyAvailability()).resolves.toEqual({
        state: 'off',
        bucket: null,
        readOnly: false,
        readOnlyReason: null,
      });
      metadata[SystemMetadataKey.SystemConfig] = {
        frameleafCloud: { cloudBackup: { enabled: true, target: 'managed' } },
      };
      delete metadata[SystemMetadataKey.FrameleafCloudLink];
      await expect(sut.getSafetyAvailability()).resolves.toEqual({
        state: 'not-linked',
        bucket: null,
        readOnly: false,
        readOnlyReason: null,
      });
      expect(cloudBackup.grant).not.toHaveBeenCalled();
      expect(store.probe).not.toHaveBeenCalled();
    });

    it('reports an unloaded key and recognizes another worker loading it', async () => {
      await expect(sut.getSafetyAvailability()).resolves.toEqual({
        state: 'paused-key-unloaded',
        bucket: ref,
        readOnly: false,
        readOnlyReason: null,
      });
      const holder = new CloudBackupKeyChannel('holder', () => Promise.resolve(workerIdentity));
      holder.setKey(claim(), key);
      await sut.onKeyShare((await holder.share(keyRequest(), claim()))!);
      holder.close();
      await expect(sut.getSafetyAvailability()).resolves.toEqual({
        state: 'ready',
        bucket: ref,
        readOnly: false,
        readOnlyReason: null,
      });
      expect(cloudBackup.grant).not.toHaveBeenCalled();
    });

    beforeEach(() => {
      metadata[SystemMetadataKey.FrameleafCloudBackup] = claim({ keyMode: 'own-memory' });
      metadata[SystemMetadataKey.SystemConfig] = enabledConfig('own-memory');
    });

    it('is not loaded after a restart, and backups wait until it is unlocked', async () => {
      await expect(sut.getStatus()).resolves.toMatchObject({ keyLoaded: false });
      await expect(sut.startRun(authStub.admin)).rejects.toBeInstanceOf(ConflictException);
      expect(operations.createExclusive).not.toHaveBeenCalled();

      await expect(sut.unlock({ key: Buffer.alloc(32, 9).toString('base64') })).rejects.toThrow('different bucket');
      const status = await sut.unlock({ key: key.toString('base64') });

      expect(status.keyLoaded).toBe(true);
      expect(mocks.websocket.serverSend).not.toHaveBeenCalledWith('CloudBackupKeyShare', expect.anything());
      await sut.startRun(authStub.admin);
      expect(operations.createExclusive).toHaveBeenCalledWith(
        expect.objectContaining({ kind: MediaOperationKind.CloudBackup }),
        DatabaseLock.FrameleafCloudBackup,
        { alsoKinds: [MediaOperationKind.CloudRestore] },
      );
    });

    it('rejects plaintext key events and answers only authenticated recipients for this bucket', async () => {
      await sut.onKeyShare({ key: key.toString('base64') } as never);
      await expect(sut.getStatus()).resolves.toMatchObject({ keyLoaded: false });
      await sut.unlock({ key: key.toString('base64') });
      const recipient = new CloudBackupKeyChannel('recipient', () => Promise.resolve(workerIdentity));
      try {
        const request = (await recipient.request(claim()))!;
        await sut.onKeyRequest({ ...request, workerId: 'forged' });
        expect(mocks.websocket.serverSend).not.toHaveBeenCalledWith('CloudBackupKeyShare', expect.anything());
        await sut.onKeyRequest(request);
        const share = mocks.websocket.serverSend.mock.calls.findLast(([name]) => name === 'CloudBackupKeyShare')?.[1];
        expect(await recipient.accept(share, claim())).toBe(true);
        const publications = mocks.websocket.serverSend.mock.calls.length;
        await sut.onKeyRequest(request);
        expect(mocks.websocket.serverSend.mock.calls).toHaveLength(publications);
        expect(
          JSON.stringify([
            mocks.websocket.serverSend.mock.calls,
            mocks.logger.log.mock.calls,
            mocks.logger.warn.mock.calls,
          ]),
        ).not.toContain(key.toString('base64'));
      } finally {
        recipient.close();
      }
    });

    it('retains the full client keyring when the same legacy bucket key is unlocked again', async () => {
      const vaultId = 'f0000000-0000-4000-8000-000000000001';
      metadata[SystemMetadataKey.FrameleafCloudBackup] = claim({ keyMode: 'own-memory', instanceId: vaultId });
      const file = addClientBackupKeys({ ...JSON.parse(keyFileOf('own-memory')), instanceId: vaultId });
      await sut.unlock({ key: JSON.stringify(file) });
      await sut.unlock({ key: key.toString('base64') });
      const recipient = new CloudBackupKeyChannel('recipient', () => Promise.resolve(workerIdentity));
      try {
        const binding = metadata[SystemMetadataKey.FrameleafCloudBackup] as FrameleafCloudBackup;
        await sut.onKeyRequest((await recipient.request(binding))!);
        const share = mocks.websocket.serverSend.mock.calls.findLast(([name]) => name === 'CloudBackupKeyShare')?.[1];
        expect(await recipient.accept(share, binding)).toBe(true);
        expect(JSON.parse(recipient.getRecovery(binding)!.toString()).client).toEqual(file.client);
      } finally {
        recipient.close();
      }
      expect(keys.write).not.toHaveBeenCalled();
    });

    it('unlocks a restarted worker with rotated independent roots and pinned history without exposing them', async () => {
      const fixture = recoveryFixture();
      const file = {
        ...fixture.file,
        client: rotateClientBackupKeys(fixture.file.client, key),
        recovery: fixture.history,
      };
      const binding = claim({ keyMode: 'own-memory', instanceId: fixture.vaultId });
      metadata[SystemMetadataKey.FrameleafCloudBackup] = binding;
      const status = await sut.unlock({ key: JSON.stringify(file) });
      const peer = build();
      peer.keyAskMs = 0;
      try {
        await peer.onBootstrapAskForKey();
        await sut.onKeyRequest(keyRequest());
        const share = mocks.websocket.serverSend.mock.calls.findLast(([name]) => name === 'CloudBackupKeyShare')?.[1];
        await peer.onKeyShare(share as never);
        expect(await peer.getStatus()).toMatchObject({ keyLoaded: true });
        expect(peer['clientKeys'].get(fingerprint)).toEqual(file.client);
        expect(peer['importedHistory'].get(fingerprint)?.anchor).toEqual(fixture.history.anchor);
        expect(keys.write).not.toHaveBeenCalled();
        const publicState = JSON.stringify([
          status,
          metadata,
          configWrites(),
          mocks.websocket.serverSend.mock.calls,
          mocks.logger.log.mock.calls,
          mocks.logger.warn.mock.calls,
          mocks.logger.error.mock.calls,
          mocks.systemMetadata.set.mock.calls,
        ]);
        for (const value of [key.toString('base64'), ...Object.values(file.client.keys)])
          expect(publicState).not.toContain(value);
      } finally {
        await peer.onShutdown();
      }
    });

    it('refreshes unlocked peers after root rotation even when a restarted worker first hears an older holder', async () => {
      const fixture = recoveryFixture();
      const directory = await mkdtemp(join(tmpdir(), 'worker-root-rotation-'));
      mocks.config.getEnv.mockReturnValue(
        mockEnvData({ frameleafCloud: { ...mockEnvData({}).frameleafCloud, identityDir: directory } }),
      );
      store.readMarker.mockResolvedValue({ instanceId: fixture.vaultId });
      const binding = claim({ keyMode: 'own-memory', instanceId: fixture.vaultId });
      metadata[SystemMetadataKey.FrameleafCloudBackup] = binding;
      const oldFile = { ...fixture.file, recovery: fixture.history };
      const file = { ...oldFile, client: rotateClientBackupKeys(oldFile.client, key) };
      const peer = build();
      const stale = build();
      const restarted = build();
      try {
        await sut.unlock({ key: JSON.stringify(oldFile) });
        await peer.unlock({ key: JSON.stringify(oldFile) });
        await stale.unlock({ key: JSON.stringify(oldFile) });
        const active = (await peer['openBucket'](operationOf(), 'claim-1', () => Promise.resolve()))!;
        await sut.unlock({ key: JSON.stringify(file) });
        const update = mocks.websocket.serverSend.mock.calls.findLast(([name]) => name === 'CloudBackupKeyUpdate')?.[1];
        expect(update).toBeTruthy();
        await peer.onKeyUpdate(update as never);
        expect(await peer['loadKey'](binding, true)).toBeNull();
        const refresh = keyRequest();
        expect(refresh).toMatchObject({ version: 2, keyVersion: 2 });
        await stale.onKeyRequest(refresh);
        await peer.onKeyShare(
          mocks.websocket.serverSend.mock.calls.findLast(([name]) => name === 'CloudBackupKeyShare')?.[1] as never,
        );
        expect(peer['clientKeys'].get(fingerprint)?.current).toBe(1);
        await sut.onKeyRequest(refresh);
        await peer.onKeyShare(
          mocks.websocket.serverSend.mock.calls.findLast(([name]) => name === 'CloudBackupKeyShare')?.[1] as never,
        );
        expect(peer['clientKeys'].get(fingerprint)).toEqual(file.client);
        expect(active.clientKeys).toEqual(oldFile.client);
        expect(active.connection.recoveryKeys).toEqual(oldFile.client.keys);
        expect(active.bucketKey).toEqual(key);
        // the active run keeps writing with the root it started with
        expect(active.clientKeys?.current).toBe(1);

        await restarted.onBootstrapAskForKey();
        const bootstrap = keyRequest();
        await stale.onKeyRequest(bootstrap);
        const oldReply = mocks.websocket.serverSend.mock.calls.findLast(
          ([name]) => name === 'CloudBackupKeyShare',
        )?.[1];
        await restarted.onKeyShare(oldReply as never);
        expect(restarted['clientKeys'].get(fingerprint)?.current).toBe(1);
        await sut.onKeyRequest(bootstrap);
        const newer = mocks.websocket.serverSend.mock.calls.findLast(([name]) => name === 'CloudBackupKeyUpdate')?.[1];
        await restarted.onKeyUpdate(newer as never);
        expect(await restarted['loadKey'](binding, true)).toBeNull();
        await restarted.onKeyShare(oldReply as never);
        await sut.onKeyRequest(keyRequest());
        await restarted.onKeyShare(
          mocks.websocket.serverSend.mock.calls.findLast(([name]) => name === 'CloudBackupKeyShare')?.[1] as never,
        );
        expect(restarted['clientKeys'].get(fingerprint)).toEqual(file.client);
        for (const worker of [peer, restarted]) {
          // new runs write with the rotated root, and every root stays readable
          expect(worker['clientKeys'].get(fingerprint)?.current).toBe(2);
          expect(
            worker['ownBucketConnection'](binding, (await savedConfig()).frameleafCloud.cloudBackup).recoveryKeys,
          ).toEqual(file.client.keys);
          expect(worker['importedHistory'].get(fingerprint)?.anchor).toEqual(fixture.history.anchor);
          const operationKey = await worker['loadKey'](binding, true);
          expect(operationKey).toEqual(key);
        }
      } finally {
        await Promise.all([peer, stale, restarted].map((worker) => worker.onShutdown()));
        await rm(directory, { recursive: true, force: true });
      }
    });

    it('ignores forged version hints and cannot reacquire keys from a hint after a lock', async () => {
      const fixture = recoveryFixture();
      const binding = claim({ keyMode: 'own-memory', instanceId: fixture.vaultId });
      metadata[SystemMetadataKey.FrameleafCloudBackup] = binding;
      await sut.unlock({ key: JSON.stringify(fixture.file) });
      const holder = new CloudBackupKeyChannel('holder', () => Promise.resolve(workerIdentity));
      holder.setKey(binding, key);
      try {
        const update = (await holder.update(binding, 2))!;
        mocks.websocket.serverSend.mockClear();
        await sut.onKeyUpdate({ ...update, keyVersion: 3 });
        expect(mocks.websocket.serverSend).not.toHaveBeenCalled();
        let release!: () => void;
        vi.mocked(loadBackupWorkerIdentity).mockImplementationOnce(
          () =>
            new Promise((done) => {
              release = () => done(workerIdentity);
            }),
        );
        const accepting = sut.onKeyUpdate(update);
        await vi.waitFor(() => expect(release).toBeTypeOf('function'));
        sut['clearMemoryKey']();
        release();
        await accepting;
        await sut.onKeyUpdate((await holder.update(binding, 2))!);
        expect(mocks.websocket.serverSend).not.toHaveBeenCalled();
        expect(sut['keyChannel'].getKey(binding)).toBeNull();
        expect(sut['keyDiscovery'].size).toBe(0);
      } finally {
        holder.close();
      }
    });

    // a rootless replacement is refused at setup, so the replacement always carries its client roots
    it('accepts a replacement bucket on a remote peer after the old bucket rotated', async () => {
      const fixture = recoveryFixture();
      const binding = claim({ keyMode: 'own-memory', instanceId: fixture.vaultId });
      metadata[SystemMetadataKey.FrameleafCloudBackup] = binding;
      mocks.instanceIdentity.loadOrCreate.mockResolvedValue({ ...instance, instanceId: fixture.vaultId } as never);
      store.readMarker.mockResolvedValue({ instanceId: fixture.vaultId });
      const peer = build();
      peer.keyAskMs = 0;
      try {
        await sut.unlock({ key: JSON.stringify(fixture.file) });
        await peer.unlock({ key: JSON.stringify(fixture.file) });
        await sut.unlock({
          key: JSON.stringify({ ...fixture.file, client: rotateClientBackupKeys(fixture.file.client, key) }),
        });
        await peer.onKeyUpdate(
          mocks.websocket.serverSend.mock.calls.findLast(([name]) => name === 'CloudBackupKeyUpdate')?.[1] as never,
        );
        await sut.onKeyRequest(keyRequest());
        const oldReply = mocks.websocket.serverSend.mock.calls.findLast(
          ([name]) => name === 'CloudBackupKeyShare',
        )?.[1];
        await peer.onKeyShare(oldReply as never);
        expect(peer['clientKeys'].get(fingerprint)?.current).toBe(2);

        await sut.unlock({
          key: JSON.stringify({
            ...fixture.file,
            client: rotateClientBackupKeys(sut['clientKeys'].get(fingerprint)!, key),
          }),
        });
        const oldUpdate = mocks.websocket.serverSend.mock.calls.findLast(
          ([name]) => name === 'CloudBackupKeyUpdate',
        )?.[1];
        let release!: () => void;
        vi.mocked(loadBackupWorkerIdentity).mockImplementationOnce(
          () =>
            new Promise((done) => {
              release = () => done(workerIdentity);
            }),
        );
        const delayed = peer.onKeyUpdate(oldUpdate as never);
        await vi.waitFor(() => expect(release).toBeTypeOf('function'));

        const newKey = Buffer.alloc(32, 11);
        const newFile = addClientBackupKeys({
          ...fixture.file,
          key: newKey.toString('base64'),
          fingerprint: keyFingerprint(newKey),
          bucket: 'new-family-backup',
        });
        await sut.setup(authStub.admin, {
          target: 'byo-s3',
          s3: { ...s3, bucket: newFile.bucket },
          keyMode: 'own-memory',
          key: JSON.stringify(newFile),
          acknowledgement: 'I understand',
        });
        const config = mocks.event.emit.mock.calls.findLast(([name]) => name === 'ConfigUpdate')?.[1];
        peer.onConfigUpdate(config as never);
        await peer.getStatus();
        const request = keyRequest();
        release();
        await delayed;
        expect(keyRequest()).toBe(request);
        expect(request).toMatchObject({
          version: 1,
          bucketRef: bucketRef(s3.endpoint, newFile.bucket),
          keyFingerprint: keyFingerprint(newKey),
        });
        expect(request.keyVersion).toBeUndefined();
        await peer.onKeyShare(oldReply as never);
        await sut.onKeyRequest(request);
        await peer.onKeyShare(
          mocks.websocket.serverSend.mock.calls.findLast(([name]) => name === 'CloudBackupKeyShare')?.[1] as never,
        );
        const current = metadata[SystemMetadataKey.FrameleafCloudBackup] as FrameleafCloudBackup;
        const opened = (await peer['openBucket'](
          operationOf({
            snapshot: { version: 1, bucketRef: current.bucketRef, keyFingerprint: current.keyFingerprint },
          }),
          'claim-new',
          () => Promise.resolve(),
        ))!;
        expect(opened.bucketKey).toEqual(newKey);
        expect(opened.clientKeys).toEqual(newFile.client);
      } finally {
        await peer.onShutdown();
      }
    });

    it('does not activate CSE roots or history when a lock overtakes an asynchronous unlock', async () => {
      const fixture = recoveryFixture();
      metadata[SystemMetadataKey.FrameleafCloudBackup] = claim({ keyMode: 'own-memory', instanceId: fixture.vaultId });
      metadata[SystemMetadataKey.SystemConfig] = enabledConfig('own-memory');
      const oldConfig = await savedConfig();
      const newConfig = structuredClone(oldConfig);
      newConfig.frameleafCloud.cloudBackup.enabled = false;
      let release!: () => void;
      vi.mocked(loadBackupWorkerIdentity).mockImplementationOnce(
        () =>
          new Promise((done) => {
            release = () => done(workerIdentity);
          }),
      );
      const pending = sut.unlock({ key: JSON.stringify({ ...fixture.file, recovery: fixture.history }) });
      await vi.waitFor(() => expect(release).toBeTypeOf('function'));
      sut.onConfigUpdate({ oldConfig, newConfig });
      const rejected = expect(pending).rejects.toThrow('changed or locked');
      release();
      await rejected;
      expect(sut['clientKeys'].size).toBe(0);
      expect(sut['importedHistory'].size).toBe(0);
      expect(
        sut['keyChannel'].getRecovery(metadata[SystemMetadataKey.FrameleafCloudBackup] as FrameleafCloudBackup),
      ).toBeNull();
    });

    it.each(['embedded-key', 'vault', 'legacy-root', 'history'])(
      'refuses an authenticated reply with invalid CSE %s before installing keys',
      async (invalid) => {
        const fixture = recoveryFixture();
        const binding = claim({ keyMode: 'own-memory', instanceId: fixture.vaultId });
        metadata[SystemMetadataKey.FrameleafCloudBackup] = binding;
        const file = { ...fixture.file, recovery: fixture.history };
        switch (invalid) {
          case 'embedded-key': {
            file.key = Buffer.alloc(32, 19).toString('base64');
            break;
          }
          case 'vault': {
            file.client.vaultId = 'f0000000-0000-4000-8000-000000000099';
            break;
          }
          case 'legacy-root': {
            file.client.keys[1] = key.toString('base64');
            break;
          }
          case 'history': {
            file.recovery.snapshots[0].signature = 'A'.repeat(86);
            break;
          }
        }
        const holder = new CloudBackupKeyChannel('holder', () => Promise.resolve(workerIdentity));
        holder.setKey(binding, key, holder.revision, Buffer.from(JSON.stringify(file)));
        try {
          await sut.onBootstrapAskForKey();
          await sut.onKeyShare((await holder.share(keyRequest(), binding))!);
          expect(sut['keyChannel'].getKey(binding)).toBeNull();
          expect(sut['keyChannel'].getRecovery(binding)).toBeNull();
          expect(sut['clientKeys'].size).toBe(0);
          expect(sut['importedHistory'].size).toBe(0);
        } finally {
          holder.close();
        }
      },
    );

    it('asks the other workers for the key when this worker restarted without it', async () => {
      sut.keyAskMs = 5000;
      const status = sut.getStatus();
      await vi.waitFor(() =>
        expect(mocks.websocket.serverSend).toHaveBeenCalledWith('CloudBackupKeyRequest', expect.anything()),
      );

      // another worker answers: the status is read with the key, without waiting out the timeout
      const holder = new CloudBackupKeyChannel('holder', () => Promise.resolve(workerIdentity));
      holder.setKey(claim(), key);
      await sut.onKeyShare((await holder.share(keyRequest(), claim()))!);
      holder.close();

      await expect(status).resolves.toMatchObject({ keyLoaded: true });
    });

    it('asks for the key when a worker starts', async () => {
      await sut.onBootstrapAskForKey();

      expect(mocks.websocket.serverSend).toHaveBeenCalledWith(
        'CloudBackupKeyRequest',
        expect.objectContaining({ version: 1, publicKey: expect.any(String), signature: expect.any(String) }),
      );
    });

    it('has nothing to unlock in the stored key modes', async () => {
      metadata[SystemMetadataKey.FrameleafCloudBackup] = claim({ keyMode: 'server' });

      await expect(sut.unlock({ key: key.toString('base64') })).rejects.toThrow('nothing to unlock');
    });

    it('lets a run wait for the key without failing it', async () => {
      await sut.run(operationOf(), 'claim-1');

      expect(mocks.websocket.serverSend).toHaveBeenCalledWith('CloudBackupKeyRequest', expect.anything());
      expect(operations.requeue).toHaveBeenCalledWith(
        RUN_1,
        'claim-1',
        expect.objectContaining({ returnAttempt: true }),
      );
      expect(operations.fail).not.toHaveBeenCalled();
      expect(store.store).not.toHaveBeenCalled();
      expect(vault.objects.size).toBe(0);
      expect(mocks.event.emit).toHaveBeenCalledWith(
        'AdminNotify',
        expect.objectContaining({ dedupeKey: 'cloud-backup:key-locked' }),
      );
      expect(metadata[SystemMetadataKey.FrameleafCloudBackup]).toMatchObject({
        lastRun: { status: 'waiting-for-key' },
      });
    });

    it('requires a usable private identity to unlock and reports a mount problem without logging material', async () => {
      vi.mocked(loadBackupWorkerIdentity).mockRejectedValue(new Error('identity unavailable'));
      await expect(sut.unlock({ key: key.toString('base64') })).rejects.toThrow('FRAMELEAF_IDENTITY_DIR');
      await expect(sut.getStatus()).resolves.toMatchObject({ keyLoaded: false });
      expect(JSON.stringify(mocks.logger.warn.mock.calls)).not.toContain(key.toString('base64'));
    });

    it.each(['metadata', 'identity'])('does not reinstall a key when a lock overtakes the %s read', async (phase) => {
      const oldConfig = await savedConfig();
      const newConfig = structuredClone(oldConfig);
      newConfig.frameleafCloud.cloudBackup.enabled = false;
      let release!: () => void;
      let entered!: () => void;
      const barrier = new Promise<void>((done) => (release = done));
      const started = new Promise<void>((done) => (entered = done));
      if (phase === 'identity') {
        vi.mocked(loadBackupWorkerIdentity).mockImplementationOnce(async () => {
          entered();
          await barrier;
          return workerIdentity;
        });
      } else {
        mocks.systemMetadata.get.mockImplementationOnce(async () => {
          entered();
          await barrier;
          return claim({ keyMode: 'own-memory' }) as never;
        });
      }
      const pending = sut.unlock({ key: key.toString('base64') });
      await started;
      sut.onConfigUpdate({ oldConfig, newConfig });
      const rejected = expect(pending).rejects.toThrow('changed or locked');
      release();
      await rejected;
      await expect(sut.getStatus()).resolves.toMatchObject({ keyLoaded: false });
      metadata[SystemMetadataKey.SystemConfig] = newConfig;
      await expect(sut.unlock({ key: key.toString('base64') })).resolves.toMatchObject({ keyLoaded: true });
    });

    it.each(['own-memory', 'server'])('keeps a newer key when an older %s status read finishes', async (mode) => {
      metadata[SystemMetadataKey.FrameleafCloudBackup] = claim({ keyMode: mode });
      metadata[SystemMetadataKey.SystemConfig] = enabledConfig(mode);
      keys.read.mockResolvedValue(keyFileOf());
      let release!: () => void;
      operations.getActiveOfKind.mockReturnValueOnce(new Promise<void>((done) => (release = done)));
      const previousStatus = sut.getStatus();
      expect(mocks.systemMetadata.get).toHaveBeenCalledWith(SystemMetadataKey.FrameleafCloudBackup);
      const next = Buffer.alloc(32, 17);
      metadata[SystemMetadataKey.FrameleafCloudBackup] = claim({
        keyMode: 'own-memory',
        keyFingerprint: keyFingerprint(next),
      });
      metadata[SystemMetadataKey.SystemConfig] = enabledConfig('own-memory');
      await expect(sut.unlock({ key: next.toString('base64') })).resolves.toMatchObject({ keyLoaded: true });
      release();
      await previousStatus;
      await expect(sut.getStatus()).resolves.toMatchObject({ keyLoaded: true });
    });

    it('clears own-memory keys on configuration lock, mode change and shutdown', async () => {
      await sut.unlock({ key: key.toString('base64') });
      const oldConfig = await savedConfig();
      const newConfig = structuredClone(oldConfig);
      newConfig.frameleafCloud.cloudBackup.enabled = false;
      sut.onConfigUpdate({ oldConfig, newConfig });
      await expect(sut.getStatus()).resolves.toMatchObject({ keyLoaded: false });
      await sut.unlock({ key: key.toString('base64') });
      const stored = structuredClone(newConfig);
      stored.frameleafCloud.cloudBackup.keyMode = 'server';
      sut.onConfigUpdate({ oldConfig: newConfig, newConfig: stored });
      await expect(sut.getStatus()).resolves.toMatchObject({ keyLoaded: false });
      await sut.unlock({ key: key.toString('base64') });
      await sut.onShutdown();
      await expect(sut.getStatus()).resolves.toMatchObject({ keyLoaded: false });
    });

    it('keeps an active operation key stable through a memory lock, then wipes its private copy', async () => {
      await sut.unlock({ key: keyFileOf('own-memory') });
      const oldConfig = await savedConfig();
      const newConfig = structuredClone(oldConfig);
      newConfig.frameleafCloud.cloudBackup.enabled = false;
      let operationKey: Buffer | undefined;
      store.readMarker.mockImplementation((_connection: unknown, keyFingerprintOf: string) => {
        // the run holds its own copy of the key while it is in progress
        [operationKey] = sut['operationKeys'];
        expect(keyFingerprintOf).toBe(fingerprint);
        sut.onConfigUpdate({ oldConfig, newConfig });
        expect(operationKey).toEqual(key);
        return { instanceId: INSTANCE_ID };
      });
      await sut.run(operationOf(), 'claim-1');
      expect(operations.complete).toHaveBeenCalled();
      expect(operationKey).toEqual(Buffer.alloc(32));
      await expect(sut.getStatus()).resolves.toMatchObject({ keyLoaded: false });
    });
  });

  describe('run (on the backup engine, FL-1676)', () => {
    const RUN_ID = '0195a1b2-0000-7000-8000-00000000f001';
    const NEXT_RUN_ID = '0195a1b2-0000-7000-8000-00000000f002';
    const runOperation = (overrides: Partial<MediaOperation> = {}) => operationOf({ id: RUN_ID, ...overrides });
    /** What the last progress write of the run saved. */
    const savedResult = () => operations.setBulkResult.mock.calls.at(-1)![2].result as Record<string, unknown>;
    const history = async () =>
      readBackupHistory(
        join(
          identityDir,
          readdirSync(identityDir).find((name) => name.startsWith('cloud-backup-history-'))!,
        ),
      );

    beforeEach(() => {
      metadata[SystemMetadataKey.FrameleafCloudBackup] = claim();
      metadata[SystemMetadataKey.SystemConfig] = enabledConfig();
      keys.read.mockResolvedValue(keyFileOf());
      index.listAssets
        .mockResolvedValueOnce([
          asset('asset-1', null, [{ type: 'sidecar', path: `${MEDIA.root}/library/asset-1.jpg.xmp` }]),
          asset('asset-2', null),
        ])
        .mockResolvedValue([]);
      index.listProfileImages.mockResolvedValue([{ userId: 'owner-1', path: `${MEDIA.root}/profile/owner-1.jpg` }]);
    });

    describe('upload hours (FL-1677)', () => {
      const withHours = (start: string, stop: string) => ({
        server: { timeZone: 'UTC' },
        frameleafCloud: {
          cloudBackup: { ...enabledConfig().frameleafCloud.cloudBackup, uploadHours: { enabled: true, start, stop } },
        },
      });
      afterEach(() => {
        vi.useRealTimers();
      });

      it('pauses a run that starts outside them, marked for the hourly check to carry on', async () => {
        vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-11-17T12:00:00.000Z') });
        metadata[SystemMetadataKey.SystemConfig] = withHours('01:00', '07:00');
        await sut.run(runOperation(), 'claim-1');
        expect(operations.requestPause).toHaveBeenCalledWith(RUN_ID, expect.any(String), expect.any(Array));
        expect(metadata[SystemMetadataKey.FrameleafCloudBackup]).toMatchObject({ uploadHoursPausedRunId: RUN_ID });
      });

      it('carries on the run it paused once they open, and only that one', async () => {
        vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-11-17T02:00:00.000Z') });
        metadata[SystemMetadataKey.SystemConfig] = withHours('01:00', '07:00');
        metadata[SystemMetadataKey.FrameleafCloudBackup] = { ...claim(), uploadHoursPausedRunId: RUN_ID };
        operations.getOfKind.mockResolvedValue(runOperation({ status: MediaOperationStatus.Paused, ownerId: 'admin' }));
        await sut.handleVerifyCheck();
        expect(operations.resume).toHaveBeenCalledWith(RUN_ID, 'admin');
        expect(metadata[SystemMetadataKey.FrameleafCloudBackup]).not.toHaveProperty('uploadHoursPausedRunId');

        operations.resume.mockClear();
        await sut.handleVerifyCheck();
        expect(operations.resume).not.toHaveBeenCalled();
      });

      it('sends no faster than the speed limit set', async () => {
        metadata[SystemMetadataKey.SystemConfig] = {
          frameleafCloud: {
            cloudBackup: { ...enabledConfig().frameleafCloud.cloudBackup, uploadLimit: { enabled: true, mbps: 8 } },
          },
        };
        await sut.run(runOperation(), 'claim-1');
        const connection = store.store.mock.calls.at(-1)![0] as { uploadLimit?: () => number | null };
        expect(connection.uploadLimit?.()).toBe(1_000_000);
      });
    });

    it('stores one backup: the dump, every file at its place and a catalog, then records and signs it', async () => {
      await sut.run(runOperation(), 'claim-1');

      expect(operations.complete).toHaveBeenCalledWith(RUN_ID, 'claim-1', { resultAssetId: null }, undefined, true);
      const { snapshots, catalog } = await stored();
      const name = `s/000000000001-${RUN_ID.replaceAll('-', '')}`;
      expect(snapshots.map(({ key }) => key)).toEqual([name]);
      const held = await catalog();
      expect(Object.keys(held.assets).toSorted()).toEqual(['asset-1', 'asset-2']);
      expect(held.assets['asset-1'].files.map(({ role }) => role)).toEqual(['original', 'sidecar']);
      expect(held.profiles['owner-1'].sha256).toBe(hex(`content of /profile/owner-1.jpg`));
      // the dump is stored as plain SQL, so that daily dumps share most of their pieces
      expect(held.database).toMatchObject({ key: 'database/cloud-backup-frameleaf-db-backup-dump.sql' });

      const backupName = `r/v1/${INSTANCE_ID}/${name}`;
      expect(index.createManifest).toHaveBeenCalledWith({ bucket: ref, key: backupName, operationId: RUN_ID });
      expect(index.finishManifest).toHaveBeenCalledWith(MANIFEST_ID, {
        status: 'complete',
        assetCount: 2,
        fileCount: 4,
        bytes: expect.any(Number),
        databaseKey: 'database/cloud-backup-frameleaf-db-backup-dump.sql',
        originals: [
          { assetId: 'asset-1', sha256: hex('content of /library/asset-1.jpg') },
          { assetId: 'asset-2', sha256: hex('content of /library/asset-2.jpg') },
        ],
      });
      // signed into this server's history of backups, naming exactly what was stored
      const signed = selectBackupSnapshot((await history())!).record.descriptor;
      expect(signed).toMatchObject({
        sequence: 1,
        previousDigest: null,
        manifest: { format: 'frameleaf-repository', objectKey: backupName, versionId: expect.stringMatching(/^v\d+$/) },
      });
      expect(metadata[SystemMetadataKey.FrameleafCloudBackup]).toMatchObject({
        lastManifestKey: backupName,
        lastRun: { status: 'completed', operationId: RUN_ID },
      });
    });

    it('reads nothing unchanged on the next run, and numbers it after the last one', async () => {
      await sut.run(runOperation(), 'claim-1');
      index.listAssets
        .mockReset()
        .mockResolvedValueOnce([
          asset('asset-1', null, [{ type: 'sidecar', path: `${MEDIA.root}/library/asset-1.jpg.xmp` }]),
          asset('asset-2', null),
        ])
        .mockResolvedValue([]);
      operations.setBulkResult.mockClear();

      // a second backup is a second manifest row
      index.createManifest.mockImplementationOnce(({ key }) =>
        Promise.resolve({ id: `${MANIFEST_ID.slice(0, -4)}a002`, key }),
      );
      await sut.run(runOperation({ id: NEXT_RUN_ID }), 'claim-2');

      const { snapshots, catalog } = await stored();
      expect(snapshots.map(({ seq }) => seq)).toEqual([1, 2]);
      expect(savedResult()).toMatchObject({ phase: 'done', uploaded: 0, skipped: 4, missing: 0 });
      // the files' hashes come from the first backup's catalog, unread
      expect((await catalog()).assets['asset-2'].files[0].sha256).toBe(hex('content of /library/asset-2.jpg'));
      expect(selectBackupSnapshot((await history())!).record.descriptor.sequence).toBe(2);
    });

    it('counts a file that is gone and carries on', async () => {
      index.listAssets
        .mockReset()
        .mockResolvedValueOnce([
          asset('asset-1', null),
          { ...asset('asset-2', null), originalPath: '/nowhere/asset-2.jpg' },
        ])
        .mockResolvedValue([]);
      await sut.run(runOperation(), 'claim-1');

      expect(operations.complete).toHaveBeenCalled();
      expect(savedResult()).toMatchObject({ missing: 1 });
      expect(Object.keys((await (await stored()).catalog()).assets)).toEqual(['asset-1']);
    });

    it('asks for thumbnails and transcoded videos only when they are included', async () => {
      metadata[SystemMetadataKey.SystemConfig] = enabledConfig('server', { thumbs: true, encodedVideo: false });
      await sut.run(runOperation(), 'claim-1');
      expect(index.listAssets).toHaveBeenCalledWith(
        expect.objectContaining({ includeThumbs: true, includeEncodedVideo: false }),
      );
    });

    it('stops before it stores anything when paused, and finishes the same backup when it resumes', async () => {
      operations.setBulkResult.mockResolvedValueOnce({ ...running, pauseRequestedAt: new Date() });
      await sut.run(runOperation(), 'claim-1');

      expect(operations.settlePause).toHaveBeenCalledWith(RUN_ID, 'claim-1');
      expect(databaseBackup.createDatabaseBackup).not.toHaveBeenCalled();
      expect((await stored()).snapshots).toEqual([]);

      const paused = operations.setBulkResult.mock.calls[0][2].result;
      index.getManifest.mockResolvedValue({ id: MANIFEST_ID, key: paused.manifestKey });
      await sut.run(runOperation({ result: paused }), 'claim-2');
      expect(operations.complete).toHaveBeenCalled();
      expect((await stored()).snapshots.map(({ key }) => key)).toEqual([
        `s/000000000001-${RUN_ID.replaceAll('-', '')}`,
      ]);
    });

    it('ends its manifest without a backup when cancelled', async () => {
      operations.setBulkResult.mockResolvedValueOnce({ ...running, cancelRequestedAt: new Date() });
      await sut.run(runOperation(), 'claim-1');

      expect(operations.acknowledgeCancel).toHaveBeenCalledWith(RUN_ID, 'claim-1', { released: false });
      expect(index.finishManifest).toHaveBeenCalledWith(MANIFEST_ID, { status: 'cancelled' });
      expect((await stored()).snapshots).toEqual([]);
      expect(metadata[SystemMetadataKey.FrameleafCloudBackup]).toMatchObject({ lastRun: { status: 'cancelled' } });
    });

    it('hands a run whose claim it still holds back to the queue when its execution ends', async () => {
      const started = Promise.withResolvers<void>();
      databaseBackup.createDatabaseBackup.mockImplementationOnce(() => {
        const signal = executionSignal()!;
        started.resolve();
        return new Promise((_resolve, reject) =>
          signal.addEventListener('abort', () => reject(signal.reason), { once: true }),
        );
      });
      operations.getOfKind.mockResolvedValue(runOperation({ claimToken: 'claim-1' }));
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      try {
        const task = sut.run(runOperation(), 'claim-1');
        await started.promise;
        sut['stopping'] = true;
        await vi.advanceTimersByTimeAsync(5000);
        await task;
      } finally {
        sut['stopping'] = false;
        vi.useRealTimers();
      }
      expect(operations.requeue).toHaveBeenCalledWith(
        RUN_ID,
        'claim-1',
        expect.objectContaining({ returnAttempt: true }),
      );
      expect(operations.fail).not.toHaveBeenCalled();
    });

    it('carries on when renewals and progress writes fail for a while', async () => {
      const started = Promise.withResolvers<AbortSignal>();
      const release = Promise.withResolvers<void>();
      const dump = databaseBackup.createDatabaseBackup.getMockImplementation()!;
      databaseBackup.createDatabaseBackup.mockImplementationOnce(async (...args: unknown[]) => {
        started.resolve(executionSignal()!);
        await release.promise;
        return dump(...args);
      });
      const batches = [[asset('asset-1', null), asset('asset-2', null)]];
      index.listAssets.mockReset().mockImplementation(() => {
        // the next count is due
        vi.setSystemTime(Date.now() + 60_000);
        return Promise.resolve(batches.shift() ?? []);
      });
      operations.heartbeat.mockRejectedValue(new Error('pool timeout'));
      let failed = 0;
      operations.setBulkResult.mockImplementation((_id: string, _token: string, { result }: any) => {
        // the counts while files are read, after the checkpoint that names the phase
        if (result.phase === 'assets' && result.total !== null) {
          failed++;
          return Promise.reject(new Error('pool timeout'));
        }
        return Promise.resolve(running);
      });
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      try {
        const task = sut.run(runOperation(), 'claim-1');
        const signal = await started.promise;
        await vi.advanceTimersByTimeAsync(60_000);
        expect(operations.heartbeat.mock.calls.length).toBeGreaterThan(5);
        expect(signal.aborted).toBe(false);
        vi.useRealTimers();
        vi.useFakeTimers({ toFake: ['Date'] });
        release.resolve();
        await task;
      } finally {
        vi.useRealTimers();
      }
      expect(failed).toBeGreaterThan(0);
      expect(operations.complete).toHaveBeenCalled();
      expect(operations.fail).not.toHaveBeenCalled();
    });

    it('records a stored backup on the next claim when the last one stopped before recording it, once', async () => {
      index.finishManifest.mockRejectedValueOnce(new Error('database went away'));
      operations.fail.mockResolvedValueOnce('retrying');
      await sut.run(runOperation(), 'claim-1');
      expect(operations.complete).not.toHaveBeenCalled();
      const left = savedResult();
      expect(left).toMatchObject({ phase: 'manifest', stored: { ciphertextSha256: expect.any(String) } });

      databaseBackup.createDatabaseBackup.mockClear();
      index.getManifest.mockResolvedValue({ id: MANIFEST_ID, key: left.manifestKey });
      await sut.run(runOperation({ result: left }), 'claim-2');

      expect(operations.complete).toHaveBeenCalled();
      expect(databaseBackup.createDatabaseBackup).not.toHaveBeenCalled();
      expect((await stored()).snapshots).toHaveLength(1);
      expect((await history())!.snapshots).toHaveLength(1);
      expect(index.finishManifest).toHaveBeenLastCalledWith(
        MANIFEST_ID,
        expect.objectContaining({ status: 'complete' }),
      );
    });

    it('refuses a run when another server claimed the bucket since', async () => {
      store.readMarker.mockResolvedValue({ instanceId: 'f0000000-0000-4000-8000-000000000002' });
      await sut.run(runOperation(), 'claim-1');
      expect(operations.fail).toHaveBeenCalledWith(
        RUN_ID,
        'claim-1',
        expect.objectContaining({ error: expect.stringContaining('claimed by another Frameleaf server') }),
      );
      expect(vault.objects.size).toBe(0);
    });

    it('refuses a run queued for a bucket that is no longer the claimed one', async () => {
      await sut.run(
        runOperation({ snapshot: { version: 1, bucketRef: 'elsewhere', keyFingerprint: fingerprint } }),
        'claim-1',
      );
      expect(operations.fail).toHaveBeenCalledWith(
        RUN_ID,
        'claim-1',
        expect.objectContaining({ error: expect.stringContaining('changed since this was queued') }),
      );
    });

    it('fails a run whose key file has no backup keys before it dumps or stores anything', async () => {
      keys.read.mockResolvedValue(legacyKeyFileOf());
      await sut.run(runOperation(), 'claim-1');
      expect(operations.fail).toHaveBeenCalledWith(
        RUN_ID,
        'claim-1',
        expect.objectContaining({ error: expect.stringContaining('complete backup recovery key file') }),
      );
      expect(databaseBackup.createDatabaseBackup).not.toHaveBeenCalled();
      expect(vault.objects.size).toBe(0);
    });

    it('fails a stored-key run whose key file is missing, and never guesses a key', async () => {
      keys.read.mockResolvedValue(null);
      await sut.run(runOperation(), 'claim-1');
      expect(operations.fail).toHaveBeenCalledWith(
        RUN_ID,
        'claim-1',
        expect.objectContaining({ error: expect.stringContaining('key file is missing') }),
      );
      expect(vault.objects.size).toBe(0);
    });

    it('refuses to resume an unfinished backup an older version started', async () => {
      await sut.run(
        runOperation({
          result: { ...emptyRunResult(), manifestKey: `m/v1/${INSTANCE_ID}/1/20260926T030000Z.json.gz` },
        }),
        'claim-1',
      );
      expect(operations.fail).toHaveBeenCalledWith(
        RUN_ID,
        'claim-1',
        expect.objectContaining({ error: expect.stringContaining('older version of Frameleaf') }),
      );
      expect(vault.objects.size).toBe(0);
    });

    it('notifies the administrators once when a run fails for good, and records it', async () => {
      databaseBackup.createDatabaseBackup.mockRejectedValueOnce(new Error('pg_dump exited 1'));
      await sut.run(runOperation(), 'claim-1');
      expect(metadata[SystemMetadataKey.FrameleafCloudBackup]).toMatchObject({
        lastRun: { status: 'failed', error: 'pg_dump exited 1' },
      });
      expect(mocks.event.emit).toHaveBeenCalledWith(
        'AdminNotify',
        expect.objectContaining({ title: 'Cloud backup failed', dedupeKey: 'cloud-backup:failed' }),
      );
      expect(index.finishManifest).toHaveBeenCalledWith(MANIFEST_ID, { status: 'failed' });
      // FL-819: workflows hear of the failure once, with counts only
      const events = mocks.job.queue.mock.calls.filter(([item]) => item.name === JobName.WorkflowEventDispatch);
      expect(events).toHaveLength(1);
      expect((events[0][0] as { data: { event: unknown } }).data.event).toMatchObject({
        trigger: WorkflowTrigger.CloudBackupFailed,
        deliveryId: `cloud-backup:${RUN_ID}:failed`,
      });
    });

    it('writes each item’s record and details, and the albums they name, into the catalog', async () => {
      index.getAssetDetails.mockImplementation((ids: string[]) =>
        Promise.resolve(
          new Map(
            ids.map((id) => [
              id,
              {
                record: {
                  type: 'IMAGE',
                  originalFileName: `${id}.jpg`,
                  fileCreatedAt: '2026-09-01T00:00:00.000Z',
                  fileModifiedAt: '2026-09-01T00:00:00.000Z',
                  localDateTime: '2026-09-01T00:00:00.000Z',
                  duration: null,
                },
                details: { ...EMPTY_DETAILS, albums: [{ id: ALBUM_ID, name: 'Trip' }] },
              },
            ]),
          ),
        ),
      );
      index.getAlbumRecords.mockResolvedValue(
        new Map([
          [
            ALBUM_ID,
            { name: 'Trip', description: '', ownerId: 'owner-1', coverAssetId: null, order: 'desc', sharedUsers: [] },
          ],
        ]),
      );
      await sut.run(runOperation(), 'claim-1');

      const held = await (await stored()).catalog();
      expect(held.assets['asset-1']).toMatchObject({
        originalFileName: 'asset-1.jpg',
        details: { albums: [{ id: ALBUM_ID }] },
      });
      expect(held.albums[ALBUM_ID].name).toBe('Trip');
    });
  });

  describe('runs', () => {
    beforeEach(() => {
      metadata[SystemMetadataKey.FrameleafCloudBackup] = claim();
      metadata[SystemMetadataKey.SystemConfig] = enabledConfig();
      keys.read.mockResolvedValue(keyFileOf());
    });

    it('pauses, resumes and cancels a run for any administrator', async () => {
      operations.getOfKind.mockResolvedValue(operationOf({ ownerId: 'other-admin' }));

      await sut.pauseRun(RUN_1);
      await sut.resumeRun(RUN_1);
      await sut.cancelRun(RUN_1);

      expect(operations.requestPause).toHaveBeenCalledWith(RUN_1, 'other-admin', [
        MediaOperationKind.CloudBackup,
        MediaOperationKind.CloudRestore,
      ]);
      expect(operations.resume).toHaveBeenCalledWith(RUN_1, 'other-admin');
      expect(operations.requestCancel).toHaveBeenCalledWith(RUN_1, 'other-admin');
    });

    it('turns cloud backup off and keeps the claim and the key', async () => {
      await sut.turnOff(authStub.admin);

      expect(await savedConfig()).toMatchObject({
        frameleafCloud: { cloudBackup: { enabled: false } },
      });
      expect(metadata[SystemMetadataKey.FrameleafCloudBackup]).toMatchObject({ bucketRef: ref });
      // FL-146 (FL-66): listed in the settings history as a Frameleaf Cloud change by this administrator
      expect((metadata[SystemMetadataKey.SystemConfigHistory] as ConfigHistory).entries[0]).toMatchObject({
        source: 'frameleaf-cloud',
        actorId: authStub.admin.user.id,
        changes: expect.arrayContaining([expect.objectContaining({ path: 'frameleafCloud.cloudBackup.enabled' })]),
      });
    });
  });

  describe('onConfigValidate', () => {
    it('needs a storage address and a bucket for your own bucket, over HTTPS', () => {
      const config = (s3Settings: Record<string, string>) =>
        ({
          frameleafCloud: { cloudBackup: { enabled: true, target: 'byo-s3', s3: { ...s3, ...s3Settings } } },
        }) as never;

      expect(() => sut.onConfigValidate({ newConfig: config({ bucket: '' }), oldConfig: config({}) })).toThrow(
        'storage address and a bucket name',
      );
      expect(() =>
        // an HTTP storage address is what is being refused
        sut.onConfigValidate({ newConfig: config({ endpoint: 'http://s3.example.test' }), oldConfig: config({}) }),
      ).toThrow('HTTPS');
      expect(() => sut.onConfigValidate({ newConfig: config({}), oldConfig: config({}) })).not.toThrow();
    });
  });
  describe('schedule (FL-164)', () => {
    const scheduled = (cronExpression = '0 4 * * *') =>
      ({
        frameleafCloud: {
          cloudBackup: { enabled: true, target: 'byo-s3', schedule: { cronExpression }, verifyWeekly: true },
        },
      }) as never;

    beforeEach(() => {
      metadata[SystemMetadataKey.FrameleafCloudBackup] = claim();
      metadata[SystemMetadataKey.SystemConfig] = enabledConfig();
      mocks.user.getAdmin.mockResolvedValue({ id: 'admin-1' } as never);
    });

    it('takes the schedule over when its lock is free, and works only while it holds it', async () => {
      vi.useFakeTimers();
      mocks.cron.create.mockReturnValue();
      try {
        mocks.database.tryLock.mockResolvedValue(false);
        await sut.onConfigInit({ newConfig: scheduled() });
        expect(mocks.cron.create).not.toHaveBeenCalled();

        mocks.database.tryLock.mockResolvedValue(true);
        await vi.advanceTimersByTimeAsync(SCHEDULE_LOCK_INTERVAL_MS);
        expect(mocks.cron.create).toHaveBeenCalledExactlyOnceWith(
          expect.objectContaining({ name: CLOUD_BACKUP_VERIFY_CRON }),
        );

        const { onTick } = mocks.cron.create.mock.calls[0][0];
        mocks.database.holdsLock.mockResolvedValue(true);
        mocks.job.queue.mockClear();
        onTick();
        await vi.advanceTimersByTimeAsync(0);
        expect(mocks.job.queue).toHaveBeenCalledExactlyOnceWith(
          expect.objectContaining({ name: JobName.CloudBackupVerify }),
        );

        mocks.database.holdsLock.mockResolvedValue(false);
        mocks.database.tryLock.mockResolvedValue(false);
        onTick();
        await vi.advanceTimersByTimeAsync(0);
        expect(mocks.job.queue).toHaveBeenCalledTimes(1);

        await sut.onShutdown();
        expect(vi.getTimerCount()).toBe(0);
      } finally {
        vi.useRealTimers();
      }
    });

    it('runs the schedule on the one server that holds its lock', async () => {
      mocks.cron.create.mockReturnValue();
      mocks.cron.update.mockReturnValue();
      mocks.database.tryLock.mockResolvedValue(false);
      await sut.onConfigInit({ newConfig: scheduled() });
      expect(mocks.cron.create).not.toHaveBeenCalled();

      mocks.database.tryLock.mockResolvedValue(true);
      await sut.onConfigInit({ newConfig: scheduled() });
      expect(mocks.database.tryLock).toHaveBeenCalledWith(DatabaseLock.FrameleafCloudBackupCheck);
      // FL-362: the run itself is started by the one backup schedule, so only the check has a timer here.
      expect(mocks.cron.create).toHaveBeenCalledTimes(1);
      expect(mocks.cron.create).toHaveBeenCalledWith(
        expect.objectContaining({ name: CLOUD_BACKUP_VERIFY_CRON, start: true }),
      );

      sut.onConfigUpdate({ newConfig: scheduled('0 */6 * * *'), oldConfig: scheduled() });
      expect(mocks.cron.update).toHaveBeenCalledTimes(1);
      expect(mocks.cron.update).toHaveBeenCalledWith(expect.objectContaining({ name: CLOUD_BACKUP_VERIFY_CRON }));
    });

    it('queues one scheduled run under the lock, owned by the first administrator', async () => {
      await expect(sut.handleSchedule()).resolves.toBe(JobStatus.Success);

      expect(operations.createExclusive).toHaveBeenCalledWith(
        expect.objectContaining({
          ownerId: 'admin-1',
          kind: MediaOperationKind.CloudBackup,
          snapshot: expect.objectContaining({ task: 'backup', scheduled: true }),
        }),
        DatabaseLock.FrameleafCloudBackup,
        { alsoKinds: [MediaOperationKind.CloudRestore] },
      );
    });

    it('never duplicates a run already queued or in progress', async () => {
      operations.createExclusive.mockResolvedValue({ active: { id: RUN_1, ownerId: 'admin-1', fingerprint: null } });
      operations.getOfKind.mockResolvedValue(operationOf());

      await expect(sut.handleSchedule()).resolves.toBe(JobStatus.Skipped);
      expect(operations.createExclusive).toHaveBeenCalledTimes(1);
    });

    it('does nothing while cloud backup is off', async () => {
      metadata[SystemMetadataKey.SystemConfig] = { frameleafCloud: { cloudBackup: { enabled: false } } };

      await expect(sut.handleSchedule()).resolves.toBe(JobStatus.Skipped);
      expect(operations.createExclusive).not.toHaveBeenCalled();
    });

    it('follows a scheduled run with the clean-up of runs past retention', async () => {
      keys.read.mockResolvedValue(keyFileOf());

      const snapshot = { version: 1, bucketRef: ref, keyFingerprint: fingerprint, scheduled: true };
      await sut.run(operationOf({ snapshot }), 'claim-1');

      // what administrators were told about an earlier failure is over (FL-2491)
      expect(mocks.event.emit).toHaveBeenCalledWith('AdminNoticeSettled', {
        dedupeKeys: ['cloud-backup:failed', 'cloud-backup:key-locked'],
      });
      expect(operations.complete).toHaveBeenCalled();
      expect(operations.createExclusive).toHaveBeenCalledWith(
        expect.objectContaining({
          snapshot: expect.objectContaining({ task: 'prune', dryRun: false, scheduled: true }),
        }),
        DatabaseLock.FrameleafCloudBackup,
        { alsoKinds: [MediaOperationKind.CloudRestore] },
      );
    });

    it('skips that clean-up, and says so, after a run that could not read a file', async () => {
      keys.read.mockResolvedValue(keyFileOf());
      // there, but not a file that can be read
      const originalPath = `${MEDIA.root}/unreadable/asset-9.jpg`;
      await mkdir(originalPath, { recursive: true });
      index.listAssets
        .mockReset()
        .mockResolvedValueOnce([asset('asset-1', null), { ...asset('asset-9', null), originalPath }])
        .mockResolvedValue([]);

      const snapshot = { version: 1, bucketRef: ref, keyFingerprint: fingerprint, scheduled: true };
      await sut.run(operationOf({ snapshot }), 'claim-1');

      expect(operations.complete).toHaveBeenCalled();
      expect(operations.createExclusive).not.toHaveBeenCalledWith(
        expect.objectContaining({ snapshot: expect.objectContaining({ task: 'prune' }) }),
        expect.anything(),
        expect.anything(),
      );
      expect(metadata[SystemMetadataKey.FrameleafCloudBackup]).toMatchObject({
        lastRun: { status: 'completed', missing: 1 },
      });
      // it waits, it did not fail: a notice of a real failure stays free to be sent
      expect(mocks.event.emit).not.toHaveBeenCalledWith('AdminNotify', expect.anything());
      expect(mocks.logger.warn).toHaveBeenCalledWith(
        expect.stringContaining('left 1 missing or unreadable files out; the clean-up after it is skipped'),
      );
    });

    it('counts a file kept from the backup before as not saved, and does not wait for it', async () => {
      keys.read.mockResolvedValue(keyFileOf());
      const originalPath = `${MEDIA.root}/unreadable/asset-8.jpg`;
      await mkdir(dirname(originalPath), { recursive: true });
      await writeFile(originalPath, 'as it was');
      const listed = () =>
        index.listAssets
          .mockReset()
          .mockResolvedValueOnce([{ ...asset('asset-8', null), originalPath }])
          .mockResolvedValue([]);
      listed();
      const snapshot = { version: 1, bucketRef: ref, keyFingerprint: fingerprint, scheduled: true };
      await sut.run(operationOf({ snapshot }), 'claim-1');

      // there, but not a file that can be read
      await rm(originalPath);
      await mkdir(originalPath);
      listed();
      index.createManifest.mockImplementation(({ key }: { key: string }) => Promise.resolve({ id: randomUUID(), key }));
      operations.createExclusive.mockClear();
      await sut.run(operationOf({ id: '0195a1b2-0000-7000-8000-00000000e009', snapshot }), 'claim-2');

      expect(metadata[SystemMetadataKey.FrameleafCloudBackup]).toMatchObject({
        lastRun: { status: 'completed', missing: 0, kept: 1 },
      });
      await expect(sut.getStatus()).resolves.toMatchObject({ lastRun: { missing: 1 } });
      expect(operations.createExclusive).toHaveBeenCalledWith(
        expect.objectContaining({ snapshot: expect.objectContaining({ task: 'prune' }) }),
        expect.anything(),
        expect.anything(),
      );
    });

    it('is not held up by a preview that is missing', async () => {
      keys.read.mockResolvedValue(keyFileOf());
      const preview = `${MEDIA.root}/unreadable/preview-9.jpg`;
      await mkdir(preview, { recursive: true });
      index.listAssets
        .mockReset()
        .mockResolvedValueOnce([asset('asset-1', null, [{ type: 'preview', path: preview }])])
        .mockResolvedValue([]);

      const snapshot = { version: 1, bucketRef: ref, keyFingerprint: fingerprint, scheduled: true };
      await sut.run(operationOf({ snapshot }), 'claim-1');

      expect(operations.createExclusive).toHaveBeenCalledWith(
        expect.objectContaining({ snapshot: expect.objectContaining({ task: 'prune' }) }),
        expect.anything(),
        expect.anything(),
      );
      expect(mocks.event.emit).not.toHaveBeenCalledWith('AdminNotify', expect.anything());
      expect(metadata[SystemMetadataKey.FrameleafCloudBackup]).toMatchObject({ lastRun: { missing: 1 } });
    });

    /** A schedule far from the fixed "now" below, so the quiet hour before a backup never interferes. */
    const farSchedule = () => ({
      frameleafCloud: {
        cloudBackup: { ...enabledConfig().frameleafCloud.cloudBackup, schedule: { cronExpression: '0 0 1 1 *' } },
      },
    });

    afterEach(() => {
      vi.useRealTimers();
    });

    it('queues the monthly full check first, then a weekly sample, and nothing in between', async () => {
      vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-06-15T12:00:00.000Z') });
      metadata[SystemMetadataKey.SystemConfig] = farSchedule();
      await expect(sut.handleVerifyCheck()).resolves.toBe(JobStatus.Success);
      expect(operations.createExclusive).toHaveBeenLastCalledWith(
        expect.objectContaining({ snapshot: expect.objectContaining({ task: 'verify', depth: 'full' }) }),
        DatabaseLock.FrameleafCloudBackup,
        { alsoKinds: [MediaOperationKind.CloudRestore] },
      );

      const recent = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();
      const lastWeek = new Date(Date.now() - 8 * 24 * 60 * 60 * 1000).toISOString();
      metadata[SystemMetadataKey.FrameleafCloudBackup] = claim({
        lastFullVerifyAt: recent,
        lastVerify: { at: lastWeek },
      });
      await expect(sut.handleVerifyCheck()).resolves.toBe(JobStatus.Success);
      expect(operations.createExclusive).toHaveBeenLastCalledWith(
        expect.objectContaining({ snapshot: expect.objectContaining({ task: 'verify', depth: 'sample' }) }),
        DatabaseLock.FrameleafCloudBackup,
        { alsoKinds: [MediaOperationKind.CloudRestore] },
      );

      metadata[SystemMetadataKey.FrameleafCloudBackup] = claim({
        lastFullVerifyAt: recent,
        lastVerify: { at: recent },
      });
      // FL-2109: an hour with nothing due is a check that worked
      expect(mocks.job.clearRepeatedFailures).not.toHaveBeenCalled();
      await expect(sut.handleVerifyCheck()).resolves.toBe(JobStatus.Skipped);
      expect(mocks.job.clearRepeatedFailures).toHaveBeenCalledWith(JobName.CloudBackupVerify);
      expect(operations.createExclusive).toHaveBeenCalledTimes(2);
    });

    it('waits a day after a failed check, and starts none in the hour before the scheduled backup', async () => {
      vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-06-15T12:00:00.000Z') });
      metadata[SystemMetadataKey.SystemConfig] = farSchedule();
      metadata[SystemMetadataKey.FrameleafCloudBackup] = claim({
        lastVerify: { at: new Date(Date.now() - 60 * 60 * 1000).toISOString(), status: 'failed' },
      });
      await expect(sut.handleVerifyCheck()).resolves.toBe(JobStatus.Skipped);

      metadata[SystemMetadataKey.FrameleafCloudBackup] = claim();
      metadata[SystemMetadataKey.SystemConfig] = {
        frameleafCloud: {
          cloudBackup: { ...enabledConfig().frameleafCloud.cloudBackup, schedule: { cronExpression: '*/30 * * * *' } },
        },
      };
      await expect(sut.handleVerifyCheck()).resolves.toBe(JobStatus.Skipped);
      expect(operations.createExclusive).not.toHaveBeenCalled();
    });

    it('starts a scheduled run that found a check holding the bucket once the check has ended', async () => {
      const snapshot = { version: 1, bucketRef: ref, keyFingerprint: fingerprint, task: 'verify' };
      const check = () => operationOf({ id: 'check-1', snapshot });
      operations.createExclusive.mockResolvedValueOnce({
        active: { id: 'check-1', ownerId: 'admin-1', fingerprint: null },
      });
      operations.getOfKind.mockResolvedValueOnce(check());

      await expect(sut.handleSchedule()).resolves.toBe(JobStatus.Success);
      expect(metadata[SystemMetadataKey.FrameleafCloudBackup]).toMatchObject({ scheduledRunDueAt: expect.any(String) });

      // the check ends (here, it cannot open the bucket and fails); the run it held up is queued then
      await sut.run(check(), 'claim-1');

      expect(operations.createExclusive).toHaveBeenLastCalledWith(
        expect.objectContaining({ snapshot: expect.objectContaining({ task: 'backup', scheduled: true }) }),
        DatabaseLock.FrameleafCloudBackup,
        { alsoKinds: [MediaOperationKind.CloudRestore] },
      );
      expect(metadata[SystemMetadataKey.FrameleafCloudBackup]).not.toHaveProperty('scheduledRunDueAt');
    });
  });

  describe('clean-up (FL-164)', () => {
    beforeEach(() => {
      metadata[SystemMetadataKey.FrameleafCloudBackup] = claim();
      metadata[SystemMetadataKey.SystemConfig] = enabledConfig();
      keys.read.mockResolvedValue(keyFileOf());
    });

    it('asked for by hand, needs a dry run first', async () => {
      await expect(sut.startPrune(authStub.admin, { dryRun: false })).rejects.toThrow('Preview the clean-up first');

      await sut.startPrune(authStub.admin, { dryRun: true });
      expect(operations.createExclusive).toHaveBeenCalledWith(
        expect.objectContaining({
          label: 'Cloud backup clean-up preview',
          snapshot: expect.objectContaining({ dryRun: true }),
        }),
        DatabaseLock.FrameleafCloudBackup,
        { alsoKinds: [MediaOperationKind.CloudRestore] },
      );

      metadata[SystemMetadataKey.FrameleafCloudBackup] = claim({
        lastPrune: { dryRun: true, at: new Date().toISOString() },
      });
      await sut.startPrune(authStub.admin, { dryRun: false });
      expect(operations.createExclusive).toHaveBeenLastCalledWith(
        expect.objectContaining({
          label: 'Cloud backup clean-up',
          snapshot: expect.objectContaining({ dryRun: false }),
        }),
        DatabaseLock.FrameleafCloudBackup,
        { alsoKinds: [MediaOperationKind.CloudRestore] },
      );
    });

    it('needs a new dry run once a backup has run since the last one', async () => {
      metadata[SystemMetadataKey.FrameleafCloudBackup] = claim({
        lastPrune: { dryRun: true, at: new Date(Date.now() - 60_000).toISOString() },
        lastSuccessAt: new Date().toISOString(),
      });

      await expect(sut.startPrune(authStub.admin, { dryRun: false })).rejects.toBeInstanceOf(ConflictException);
    });
  });

  describe('Frameleaf-managed storage (FL-164)', () => {
    const grant = managedGrantFixture('backup/grant-response.json');
    const rotated = managedGrantFixture('backup/grant-rotate-response.json');
    const managedRef = managedStorageRef(grant.storageId);
    const cloudUrl = 'https://cloud.frameleaf.test';
    const managedClaim = (overrides: Record<string, unknown> = {}) =>
      claim({
        target: 'managed',
        bucketRef: managedRef,
        endpoint: grant.endpoint,
        region: grant.region,
        bucket: grant.bucket,
        managed: {
          storageId: grant.storageId,
          location: grant.location,
          readOnly: false,
          readOnlyReason: null,
          quotaBytes: grant.quotaBytes,
          checkedAt: '2026-09-25T00:00:00.000Z',
        },
        ...overrides,
      });
    const managedOperation = () =>
      operationOf({ snapshot: { version: 1, bucketRef: managedRef, keyFingerprint: fingerprint } });

    beforeEach(() => {
      mocks.config.getEnv.mockReturnValue(
        mockEnvData({ frameleafCloud: { ...mockEnvData({}).frameleafCloud, identityDir, url: cloudUrl } }),
      );
      metadata[SystemMetadataKey.FrameleafCloudLink] = { status: 'linked', cloudUrl, instanceId: INSTANCE_ID };
      metadata[SystemMetadataKey.FrameleafCloudBackup] = managedClaim();
      metadata[SystemMetadataKey.SystemConfig] = {
        frameleafCloud: { cloudBackup: { enabled: true, target: 'managed', keyMode: 'server' } },
      };
      keys.read.mockResolvedValue(keyFileOf());
      mocks.frameleafCloud.discovery.mockResolvedValue({ api: 'https://api.frameleaf.test' } as never);
      mocks.frameleafCloud.accessToken.mockResolvedValue({ accessToken: 'token' } as never);
      cloudBackup.rotate.mockResolvedValue(rotated);
      vi.mocked(selectBackupLocation).mockResolvedValue({ ...grant.location, probeUrl: grant.endpoint });
    });

    describe('reporting signed backups in order', () => {
      const RUNS = ['1', '2', '3'].map((last) => `0195a1b2-0000-7000-8000-00000000e00${last}`);
      const MANIFESTS = ['1', '2', '3'].map((last) => `0195a1b2-0000-7000-8000-00000000d00${last}`);
      /** Frameleaf Cloud's side: a record must be one more than its newest and chained to it; the same one again is accepted. */
      let held: BackupSnapshotRecord[];
      let failing: number;
      const down = () => new FrameleafCloudError(MlAdmissionRefusal.CloudUnavailable, 503, 'down', null);

      beforeEach(() => {
        held = [];
        failing = 0;
        index.createManifest.mockReset();
        for (const id of MANIFESTS) {
          index.createManifest.mockImplementationOnce(({ key }: { key: string }) => Promise.resolve({ id, key }));
        }
        cloudBackup.listSnapshots.mockImplementation((_api: unknown, _vault: string, after: number) =>
          Promise.resolve(held.filter(({ descriptor }) => descriptor.sequence > after)),
        );
        cloudBackup.lastReportedSnapshot = vi.fn(() => Promise.resolve(held.at(-1)?.descriptor.sequence ?? 0));
        cloudBackup.reportSnapshot.mockImplementation((_api: unknown, record: BackupSnapshotRecord) => {
          if (failing-- > 0) {
            return Promise.reject(down());
          }
          if (held.some(({ digest }) => digest === record.digest)) {
            return Promise.resolve();
          }
          const head = held.at(-1);
          if (
            record.descriptor.sequence !== (head?.descriptor.sequence ?? 0) + 1 ||
            record.descriptor.previousDigest !== (head?.digest ?? null)
          ) {
            return Promise.reject(
              new FrameleafCloudError(
                MlAdmissionRefusal.CloudUnavailable,
                409,
                'conflict',
                errorEnvelopeSchema.parse({ code: 'snapshot-conflict' }),
              ),
            );
          }
          held.push(record);
          return Promise.resolve();
        });
      });
      const backUp = (id: string) => sut.run({ ...managedOperation(), id }, `claim-${id}`);
      const local = async () =>
        (await readBackupHistory(
          join(
            identityDir,
            readdirSync(identityDir).find((name) => name.startsWith('cloud-backup-history-'))!,
          ),
        ))!;

      it('reports a backup Cloud did not hear of before the next one, which then succeeds', async () => {
        failing = 1;
        await backUp(RUNS[0]);
        expect(operations.fail).toHaveBeenCalledTimes(1);
        expect(held).toEqual([]);

        await backUp(RUNS[1]);
        expect(operations.complete).toHaveBeenCalledTimes(1);
        expect(held.map(({ descriptor }) => descriptor.sequence)).toEqual([1, 2]);
        expect((await local()).snapshots.map(({ digest }) => digest)).toEqual(held.map(({ digest }) => digest));
      });

      it('catches up a server that is several backups behind, and carries on where it stopped', async () => {
        failing = 1;
        await backUp(RUNS[0]);
        // the catch-up itself is cut short: nothing is lost, and nothing is signed again
        cloudBackup.lastReportedSnapshot.mockRejectedValueOnce(down());
        await backUp(RUNS[1]);
        expect(held).toEqual([]);
        expect(operations.complete).not.toHaveBeenCalled();
        const signed = (await local()).snapshots;

        await backUp(RUNS[2]);
        expect(operations.complete).toHaveBeenCalledTimes(1);
        expect(held.map(({ descriptor }) => descriptor.sequence)).toEqual([1, 2, 3]);
        expect(held.slice(0, 2)).toEqual(signed);
      });

      it('refuses a history that does not continue the one Cloud holds', async () => {
        await backUp(RUNS[0]);
        held = [{ ...held[0], digest: 'f'.repeat(64) }];
        await backUp(RUNS[1]);
        expect(operations.complete).toHaveBeenCalledTimes(1);
        expect(operations.fail).toHaveBeenCalledWith(
          RUNS[1],
          expect.any(String),
          expect.objectContaining({ error: 'conflict' }),
        );
        expect(held).toHaveLength(1);
      });
    });

    it('exports through renewable restore-only managed credentials, including read-only storage', async () => {
      const read = {
        ...rotated,
        readOnly: true,
        readOnlyReason: 'plan_full',
        capability: { ...rotated.capability, operation: 'restore' },
      };
      cloudBackup.rotate.mockResolvedValue(read);
      store.readMarker.mockRejectedValue(new Error('managed export reader reached'));
      const file = JSON.stringify({ ...JSON.parse(keyFileOf()), bucket: grant.bucket });
      await expect(
        sut.exportFromBucket({ managed: true, key: file, scope: 'library', restoreDatabase: false }, '/unused'),
      ).rejects.toThrow('managed export reader reached');

      const connection = store.readMarker.mock.calls[0][0];
      expect(connection.sessionToken).toBe(read.capability.credentials.sessionToken);
      expect(await connection.managedCredentials()).toEqual(read.capability.credentials);
      const renewed = {
        ...read,
        capability: { ...read.capability, credentials: { ...read.capability.credentials, accessKeyId: 'renewed' } },
      };
      cloudBackup.rotate.mockResolvedValueOnce(renewed);
      expect(await connection.managedCredentials(read.capability.credentials.accessKeyId)).toEqual(
        renewed.capability.credentials,
      );
      expect(cloudBackup.rotate).toHaveBeenNthCalledWith(1, expect.anything(), 'restore');
      // a restore holds no run lease: the renewal asks for restore authority alone
      expect(cloudBackup.rotate).toHaveBeenNthCalledWith(2, expect.anything(), 'restore', undefined);
      cloudBackup.rotate.mockResolvedValueOnce({ ...renewed, bucket: 'changed' });
      await expect(connection.managedCredentials('renewed')).rejects.toThrow('changed');
    });

    it.each([
      { instanceId: 'f0000000-0000-4000-8000-0000000000ff' },
      { bucket: 'another-bucket' },
      { key: Buffer.alloc(32, 9).toString('base64'), fingerprint: keyFingerprint(Buffer.alloc(32, 9)) },
    ])(
      'refuses a managed export with a different recovery binding before requesting credentials: %j',
      async (change) => {
        // a complete key file, its backup keys bound to its own vault, for another binding
        const file = JSON.stringify(
          addClientBackupKeys({ ...JSON.parse(legacyKeyFileOf()), bucket: grant.bucket, ...change }),
        );
        await expect(
          sut.exportFromBucket({ managed: true, key: file, scope: 'library', restoreDatabase: false }, '/unused'),
        ).rejects.toThrow('recovery file does not match');
        expect(cloudBackup.rotate).not.toHaveBeenCalled();
        expect(store.readMarker).not.toHaveBeenCalled();
      },
    );

    it('never falls back to own storage when managed export authorization fails', async () => {
      const own = vi.spyOn(sut as never, 'connectionFor');
      cloudBackup.rotate.mockRejectedValue(new Error('authorization refused'));
      const file = JSON.stringify({ ...JSON.parse(keyFileOf()), bucket: grant.bucket });
      await expect(
        sut.exportFromBucket({ managed: true, key: file, scope: 'library', restoreDatabase: false }, '/unused'),
      ).rejects.toThrow('authorization refused');
      expect(own).not.toHaveBeenCalled();
      expect(store.readMarker).not.toHaveBeenCalled();
    });

    it('refuses managed mode for database restoration and for a server with own storage', async () => {
      const options = { managed: true as const, key: keyFileOf(), scope: 'library' as const, restoreDatabase: true };
      await expect(sut.restoreFromBucket(options, vi.fn())).rejects.toThrow('only exports');
      await expect(sut.exportFromBucket(options, '/unused')).rejects.toThrow('only exports');
      metadata[SystemMetadataKey.FrameleafCloudBackup] = claim();
      await expect(sut.exportFromBucket({ ...options, restoreDatabase: false }, '/unused')).rejects.toThrow(
        'no managed backup',
      );
      expect(cloudBackup.rotate).not.toHaveBeenCalled();
    });

    it.each([
      ['a backup that has none yet', undefined],
      ['a previously encrypted backup', MANIFEST_KEY],
    ])('never writes anything for %s once its key file has lost its client roots', async (_, lastManifestKey) => {
      metadata[SystemMetadataKey.FrameleafCloudBackup] = managedClaim({ lastManifestKey });
      keys.read.mockResolvedValue(legacyKeyFileOf());
      await sut.run(managedOperation(), 'claim-1');
      expect(operations.fail).toHaveBeenCalledWith(
        RUN_1,
        'claim-1',
        expect.objectContaining({
          error: expect.stringContaining('Load the complete backup recovery key file before starting a new backup.'),
        }),
      );
      expect(index.createManifest).not.toHaveBeenCalled();
      expect(databaseBackup.createDatabaseBackup).not.toHaveBeenCalled();
      expect(vault.objects.size).toBe(0);
    });

    it.each(['managed', 'byo-s3'] as const)(
      'refuses %s setup with a key file that has no client roots before requesting or claiming storage',
      async (target) => {
        metadata[SystemMetadataKey.FrameleafCloudBackup] = undefined;
        for (const rootless of [key.toString('base64'), legacyKeyFileOf()]) {
          await expect(
            sut.setup(authStub.admin, {
              target,
              ...(target === 'byo-s3' && { s3 }),
              keyMode: 'server',
              key: rootless,
            } as never),
          ).rejects.toThrow(new BadRequestException('Use a complete backup recovery key file.'));
        }
        expect(cloudBackup.metadata).not.toHaveBeenCalled();
        expect(cloudBackup.grant).not.toHaveBeenCalled();
        expect(store.probe).not.toHaveBeenCalled();
        expect(store.claim).not.toHaveBeenCalled();
        expect(keys.write).not.toHaveBeenCalled();
        expect(configWrites()).toHaveLength(0);
      },
    );

    it('does not replace an existing encrypted keyring with its legacy key during setup', async () => {
      metadata[SystemMetadataKey.FrameleafCloudBackup] = managedClaim();
      await expect(
        sut.setup(authStub.admin, { target: 'managed', keyMode: 'server', key: key.toString('base64') }),
      ).rejects.toThrow('Use a complete backup recovery key file.');
      expect(cloudBackup.grant).not.toHaveBeenCalled();
      expect(keys.write).not.toHaveBeenCalled();
      expect(metadata[SystemMetadataKey.FrameleafCloudBackup]).toEqual(managedClaim());
    });

    it('refuses a rootless reconfiguration even for its unchanged storage binding (no legacy writes remain)', async () => {
      cloudBackup.metadata.mockResolvedValue(grant);
      cloudBackup.grant.mockResolvedValue(rotated);
      store.claim.mockResolvedValue({ existing: true, claimedAt: '2026-09-25T00:00:00.000Z' });
      await expect(
        sut.setup(authStub.admin, { target: 'managed', keyMode: 'server', key: legacyKeyFileOf() }),
      ).rejects.toThrow('Use a complete backup recovery key file.');
      expect(cloudBackup.grant).not.toHaveBeenCalled();
      expect(store.claim).not.toHaveBeenCalled();
      // the complete key file reconfigures the same binding
      await expect(
        sut.setup(authStub.admin, { target: 'managed', keyMode: 'server', key: keyFileOf() }),
      ).resolves.toBeDefined();
      expect(store.claim).toHaveBeenCalledOnce();
    });

    describe('current licence coverage (FL-542)', () => {
      it('resolves only the active accounts named by Cloud, without provisioning or rotating', async () => {
        selection.listAccounts.mockResolvedValue([
          { id: 'owner-1', name: 'Administrator', email: 'admin@example.test', deletedAt: null },
          { id: 'owner-2', name: 'Member', email: 'member@example.test', deletedAt: null },
          { id: 'deleted', name: 'Deleted', email: 'deleted@example.test', deletedAt: new Date() },
        ]);
        cloudBackup.metadata.mockResolvedValue({
          ...grant,
          coverage: {
            scope: 'users',
            userFingerprints: [
              backupUserFingerprint(INSTANCE_ID, 'owner-2'),
              backupUserFingerprint(INSTANCE_ID, 'deleted'),
            ],
          },
        });
        expect(await sut.getLicenceCoverage()).toEqual({
          scope: 'users',
          accounts: [{ userId: 'owner-2', name: 'Member' }],
        });
        expect(cloudBackup.grant).not.toHaveBeenCalled();
        expect(cloudBackup.rotate).not.toHaveBeenCalled();
        expect(selection.getLatestCoverageReport).not.toHaveBeenCalled();
      });

      it.each(['all', 'none'] as const)(
        'returns the current %s scope without reading account details',
        async (scope) => {
          cloudBackup.metadata.mockResolvedValue({ ...grant, coverage: { scope } });
          expect(await sut.getLicenceCoverage()).toEqual({ scope, accounts: [] });
          expect(selection.listAccounts).not.toHaveBeenCalled();
        },
      );

      it('reports unknown, with no reason, when Cloud cannot be reached', async () => {
        cloudBackup.metadata.mockRejectedValueOnce(new Error('offline'));
        expect(await sut.getLicenceCoverage()).toStrictEqual({ scope: 'unknown', accounts: [] });
      });

      // FL-2355: a linked, reachable server must say why, not "not checked".
      it('reports not-set-up when Cloud answers that there is no backup storage yet', async () => {
        cloudBackup.metadata.mockResolvedValueOnce(null);
        expect(await sut.getLicenceCoverage()).toEqual({ scope: 'unknown', accounts: [], unknownReason: 'not-set-up' });
      });

      it('reports no-plan when Cloud answers that the account has no Cloud Backup plan', async () => {
        cloudBackup.metadata.mockRejectedValueOnce(
          new FrameleafCloudError(
            MlAdmissionRefusal.CloudUnavailable,
            403,
            'no plan',
            errorEnvelopeSchema.parse({ code: 'entitlement-missing' }),
          ),
        );
        expect(await sut.getLicenceCoverage()).toEqual({ scope: 'unknown', accounts: [], unknownReason: 'no-plan' });
      });

      it('reports unknown without asking Cloud for an unlinked or clone-suspected server', async () => {
        metadata[SystemMetadataKey.FrameleafCloudLink] = { status: 'unlinked', cloudUrl, instanceId: INSTANCE_ID };
        expect(await sut.getLicenceCoverage()).toEqual({ scope: 'unknown', accounts: [] });
        metadata[SystemMetadataKey.FrameleafCloudLink] = {
          status: 'linked',
          cloudUrl,
          instanceId: INSTANCE_ID,
          heartbeat: { cloneSuspected: true },
        };
        expect(await sut.getLicenceCoverage()).toEqual({ scope: 'unknown', accounts: [] });
        expect(cloudBackup.metadata).not.toHaveBeenCalled();
      });

      it.each([
        { accountId: 'another-account', linkedAt: '2026-11-09T00:00:00Z' },
        { heartbeat: { cloneSuspected: true } },
      ])('drops coverage when the same instance binding changes: %j', async (change) => {
        cloudBackup.metadata.mockImplementationOnce(() => {
          metadata[SystemMetadataKey.FrameleafCloudLink] = {
            status: 'linked',
            cloudUrl,
            instanceId: INSTANCE_ID,
            ...change,
          };
          return Promise.resolve({ ...grant, coverage: { scope: 'all' as const } });
        });
        expect(await sut.getLicenceCoverage()).toEqual({ scope: 'unknown', accounts: [] });
      });

      it('drops member names when the server unlinks during account lookup', async () => {
        cloudBackup.metadata.mockResolvedValue({
          ...grant,
          coverage: {
            scope: 'users',
            userFingerprints: [backupUserFingerprint(INSTANCE_ID, 'owner-2')],
          },
        });
        selection.listAccounts.mockImplementationOnce(() => {
          metadata[SystemMetadataKey.FrameleafCloudLink] = { status: 'unlinked', cloudUrl, instanceId: INSTANCE_ID };
          return Promise.resolve([{ id: 'owner-2', name: 'Member', email: 'member@example.test', deletedAt: null }]);
        });
        expect(await sut.getLicenceCoverage()).toEqual({ scope: 'unknown', accounts: [] });
      });

      it('drops a response when the server unlinks while it is being checked', async () => {
        cloudBackup.metadata.mockImplementationOnce(() => {
          metadata[SystemMetadataKey.FrameleafCloudLink] = { status: 'unlinked', cloudUrl, instanceId: INSTANCE_ID };
          return Promise.resolve({ ...grant, coverage: { scope: 'all' as const } });
        });
        expect(await sut.getLicenceCoverage()).toEqual({ scope: 'unknown', accounts: [] });
      });
    });

    it('rotates the key at the start of every run and never keeps it', async () => {
      await sut.run(managedOperation(), 'claim-1');

      // FL-1676: the run holds Frameleaf Cloud's run lease, named by the run, and its upload key is for that lease
      expect(cloudBackup.acquireLease).toHaveBeenCalledExactlyOnceWith(expect.anything(), RUN_1, 'backup');
      expect(cloudBackup.rotate).toHaveBeenCalledExactlyOnceWith(expect.anything(), 'upload', RUN_1);
      expect(store.readMarker).toHaveBeenCalledWith(
        expect.objectContaining({ bucket: grant.bucket, accessKeyId: rotated.capability.credentials.accessKeyId }),
        fingerprint,
      );
      expect(operations.complete).toHaveBeenCalled();
      expect((await stored()).snapshots).toHaveLength(1);
      // and gives the lease back once the run has ended
      expect(cloudBackup.releaseLease).toHaveBeenCalledExactlyOnceWith(expect.anything(), RUN_1);
      expect(cloudBackup.releaseLease.mock.invocationCallOrder[0]).toBeGreaterThan(
        operations.complete.mock.invocationCallOrder[0],
      );
      const secret = rotated.capability.credentials.secretAccessKey;
      expect(JSON.stringify(metadata)).not.toContain(secret);
      expect(JSON.stringify(configWrites())).not.toContain(secret);
      expect(JSON.stringify(mocks.logger.log.mock.calls)).not.toContain(secret);
    });

    describe('licence coverage (FL-362)', () => {
      const ownerTwo = 'owner-2';
      const withOwner = (id: string, sha: string, ownerId: string) => ({ ...asset(id, sha), ownerId });
      const library = (id: string) => `${MEDIA.root}/library/${id}.jpg`;
      const profile = (id: string) => `${MEDIA.root}/profile/${id}.jpg`;

      beforeEach(() => {
        mocks.user.getList.mockResolvedValue([{ id: 'owner-1' }, { id: ownerTwo }] as never);
        index.listAssets
          .mockResolvedValueOnce([withOwner('asset-1', SHA_A, 'owner-1'), withOwner('asset-2', SHA_B, ownerTwo)])
          .mockResolvedValueOnce([]);
        index.listProfileImages.mockResolvedValue([
          { userId: 'owner-1', path: `${MEDIA.root}/profile/owner-1.jpg` },
          { userId: ownerTwo, path: `${MEDIA.root}/profile/owner-2.jpg` },
        ]);
      });

      it('uploads only the accounts an Individual licence covers', async () => {
        cloudBackup.rotate.mockResolvedValue({
          ...rotated,
          coverage: { scope: 'users', userFingerprints: [backupUserFingerprint(INSTANCE_ID, 'owner-1')] },
        });

        await sut.run(managedOperation(), 'claim-1');

        expect(operations.complete).toHaveBeenCalled();
        const catalog = await (await stored()).catalog();
        expect(Object.keys(catalog.assets)).toEqual(['asset-1']);
        expect(Object.keys(catalog.profiles)).toEqual(['owner-1']);
        // nothing of the other account is in the backup at all
        await expect(holds(library('asset-1'))).resolves.toBe(true);
        await expect(holds(library('asset-2'))).resolves.toBe(false);
        await expect(holds(profile(ownerTwo))).resolves.toBe(false);
        // the database copy is the whole library, whoever the licence covers
        expect(catalog.database).toMatchObject({ key: 'database/cloud-backup-frameleaf-db-backup-dump.sql' });
      });

      it('uploads no account when the licence covers nobody, and still copies the database', async () => {
        cloudBackup.rotate.mockResolvedValue({ ...rotated, coverage: { scope: 'none' } });

        await sut.run(managedOperation(), 'claim-1');

        expect(operations.complete).toHaveBeenCalled();
        const catalog = await (await stored()).catalog();
        expect(catalog.assets).toEqual({});
        expect(catalog.profiles).toEqual({});
        await expect(holds(library('asset-1'))).resolves.toBe(false);
        expect(catalog.database).toMatchObject({ key: 'database/cloud-backup-frameleaf-db-backup-dump.sql' });
      });

      it('uploads every account under a Server licence', async () => {
        cloudBackup.rotate.mockResolvedValue({ ...rotated, coverage: { scope: 'all' } });

        await sut.run(managedOperation(), 'claim-1');

        const catalog = await (await stored()).catalog();
        expect(Object.keys(catalog.assets).toSorted()).toEqual(['asset-1', 'asset-2']);
        expect(catalog.assets['asset-2'].owner).toBe(ownerTwo);
        expect(Object.keys(catalog.profiles).toSorted()).toEqual(['owner-1', ownerTwo]);
        await expect(holds(library('asset-2'))).resolves.toBe(true);
        expect(mocks.user.getList).not.toHaveBeenCalled();
      });
    });

    describe('Locked key files (FL-721)', () => {
      const OWNER = '00000000-0000-4000-8000-000000000001';
      let media: string;
      let previous: string;
      let keyPath: string;
      const keyText = '{"format":"frameleaf-locked-key/1","wraps":"wrapped-secret-material"}';

      beforeEach(async () => {
        previous = StorageCore.getMediaLocation();
        media = await mkdtemp(join(tmpdir(), 'cloud-backup-locked-'));
        StorageCore.setMediaLocation(media);
        // the run's database dump is made in this media folder's backups folder
        await mkdir(StorageCore.getBaseFolder(StorageFolder.Backups), { recursive: true });
        await mkdir(join(media, 'locked-keys'), { mode: 0o700 });
        keyPath = join(media, 'locked-keys', `${OWNER}.json`);
        await writeFile(keyPath, keyText, { mode: 0o600 });
        // a half-written key file and anything that is not a person's key file stay out
        await writeFile(join(media, 'locked-keys', `${OWNER}.json.0b6e5c7e-3f0b-4c8e-9a51-2f1f3c4d5e6f.tmp`), 'x');
        await writeFile(join(media, 'locked-keys', 'notes.json'), 'x');
      });

      afterEach(async () => {
        StorageCore.setMediaLocation(previous);
        await rm(media, { recursive: true, force: true });
      });

      it('Cloud capture includes locked-keys/*.json', async () => {
        index.listProfileImages.mockResolvedValue([{ userId: 'owner-1', path: `${MEDIA.root}/profile/owner-1.jpg` }]);

        await sut.run(managedOperation(), 'claim-1');

        expect(operations.complete).toHaveBeenCalled();
        // its own catalog section, never mistaken for the person's profile image; the half-written key file
        // and anything that is not a person's key file stay out
        const catalog = await (await stored()).catalog();
        expect(catalog.lockedKeys).toEqual({
          [OWNER]: expect.objectContaining({
            role: 'locked-key',
            path: keyPath,
            objectKey: `locked-keys/${OWNER}.json`,
            sha256: hex(keyText),
            size: keyText.length,
          }),
        });
        expect(Object.keys(catalog.profiles)).toEqual(['owner-1']);
        // the wrapped key is never read into a log line
        const logged = Object.values(mocks.logger)
          .filter((value) => vi.isMockFunction(value))
          .map((fn) => fn.mock.calls as unknown[]);
        expect(JSON.stringify(logged)).not.toContain('wrapped-secret-material');
      });

      it('backs up the key files first, before the database and any media', async () => {
        index.listAssets.mockResolvedValueOnce([asset('asset-1', SHA_A)]).mockResolvedValueOnce([]);
        const reads = vi.spyOn(BackupSource.prototype, 'read');
        try {
          await sut.run(managedOperation(), 'claim-1');

          expect(operations.complete).toHaveBeenCalled();
          // the engine reads the key files before the dump and before any media file
          const order = reads.mock.calls.map(([path]) => path[0]);
          expect(order[0]).toBe('locked-keys');
          expect(order.indexOf('locked-keys')).toBeLessThan(order.indexOf('database'));
          expect(order.indexOf('locked-keys')).toBeLessThan(order.indexOf('files'));
          // and the run lists them before it lists the library
          expect(vi.mocked(lockedKeyBackupFiles).mock.invocationCallOrder.at(-1)).toBeLessThan(
            index.listAssets.mock.invocationCallOrder[0],
          );
        } finally {
          reads.mockRestore();
        }
      });

      /** OWNER's real key file (the public half is all a backup reads) and an original sealed to it. */
      const sealedToOwner = async (recipient?: Buffer) => {
        const pair = generateLockedKeyPair();
        await writeFile(
          keyPath,
          JSON.stringify({
            format: 'frameleaf-locked-key/1',
            userId: OWNER,
            publicKey: pair.publicKey.toString('base64'),
          }),
          { mode: 0o600 },
        );
        const folder = join(media, 'library', OWNER);
        await mkdir(folder, { recursive: true });
        const plain = join(media, 'plain.jpg');
        const sealed = join(folder, 'IMG_1.jpg');
        await writeFile(plain, 'the photo');
        await encryptLockedFile(plain, sealed, [{ publicKey: recipient ?? pair.publicKey }], {
          assetId: 'asset-1',
          kind: 'original',
          originalFileName: 'IMG_1.jpg',
          mime: 'image/jpeg',
        });
        return sealed;
      };

      it('never completes a backup of encrypted files whose owner had no key file when it started', async () => {
        const sealed = await sealedToOwner();
        // the key file came after the run started (encryption turned on during it): live by the check
        const live = await readFile(keyPath, 'utf8');
        await rm(keyPath);
        index.listAssets
          .mockImplementationOnce(async () => {
            await writeFile(keyPath, live, { mode: 0o600 });
            return [{ ...asset('asset-1', null), ownerId: OWNER, originalPath: sealed }];
          })
          .mockResolvedValueOnce([]);

        await sut.run(managedOperation(), 'claim-1');

        expect(operations.complete).not.toHaveBeenCalled();
        expect(operations.fail).toHaveBeenCalledWith(
          RUN_1,
          'claim-1',
          expect.objectContaining({ error: expect.stringContaining('whose key file was not there when it started') }),
        );
        // no backup is stored; the earlier ones, with their key files, stay as they are
        expect((await stored()).snapshots).toEqual([]);
        expect(mocks.logger.warn).toHaveBeenCalledWith(expect.stringContaining('had no key file when the run started'));
      });

      it('an item restored under an older key, which no key file opens, never fails the backup', async () => {
        // single-item restore after encryption was turned off and on again: its key is no live key
        const sealed = await sealedToOwner(generateLockedKeyPair().publicKey);
        index.listAssets
          .mockResolvedValueOnce([{ ...asset('asset-1', null), ownerId: OWNER, originalPath: sealed }])
          .mockResolvedValueOnce([]);

        await sut.run(managedOperation(), 'claim-1');

        expect(operations.complete).toHaveBeenCalled();
        expect(mocks.logger.warn).not.toHaveBeenCalledWith(expect.stringContaining('had no key file'));
        expect(mocks.logger.warn).toHaveBeenCalledWith(expect.stringContaining('older key(s) that no key file opens'));
      });

      it('a file that starts like an encrypted one but cannot be read as one is reported, and never stops the backup (FL-1500)', async () => {
        await sealedToOwner();
        const folder = join(media, 'library', OWNER);
        const broken = join(folder, 'IMG_2.jpg');
        await writeFile(broken, Buffer.concat([Buffer.from('FLLK', 'ascii'), Buffer.from('not a header')]));
        index.listAssets
          .mockResolvedValueOnce([{ ...asset('asset-2', null), ownerId: OWNER, originalPath: broken }])
          .mockResolvedValueOnce([]);

        await sut.run(managedOperation(), 'claim-1');

        // no key file could open it, so failing would stop every backup for everyone over one file
        expect(operations.complete).toHaveBeenCalled();
        expect(mocks.logger.warn).not.toHaveBeenCalledWith(expect.stringContaining('had no key file'));
        expect(mocks.logger.warn).toHaveBeenCalledWith(expect.stringContaining('cannot be read as one'));
      });

      /** FL-738: the catalog entry for asset-1 when its file is swapped after the engine stored it, before its record. */
      const manifestAfter = async (path: string, swap: () => Promise<void>) => {
        const record = {
          type: 'IMAGE',
          originalFileName: 'IMG_1.jpg',
          fileCreatedAt: '2026-08-14T07:12:00.000Z',
          fileModifiedAt: '2026-08-14T07:12:00.000Z',
          localDateTime: '2026-08-14T09:12:00.000Z',
          duration: null,
          checksum: 'b'.repeat(64),
          checksumAlgorithm: 'sha256' as const,
        };
        const before = await readFile(path);
        // the catalog asks for the item's details once the engine has read every file
        index.getAssetDetails.mockImplementationOnce(async () => {
          await swap();
          return new Map([['asset-1', { record, details: EMPTY_DETAILS }]]);
        });
        index.listAssets
          .mockResolvedValueOnce([{ ...asset('asset-1', null), ownerId: OWNER, originalPath: path }])
          .mockResolvedValueOnce([]);
        await sut.run(managedOperation(), 'claim-1');
        expect(operations.complete).toHaveBeenCalled();
        const item = (await (await stored()).catalog()).assets['asset-1'];
        // what the backup holds is the file as it was read, before the swap
        expect(item.files[0].sha256).toBe(createHash('sha256').update(before).digest('hex'));
        return item;
      };

      it('keeps an encrypted original’s item checksum though the file is unsealed before the manifest (FL-738)', async () => {
        const sealed = await sealedToOwner();
        await expect(manifestAfter(sealed, () => writeFile(sealed, 'the photo'))).resolves.toMatchObject({
          checksum: 'b'.repeat(64),
          checksumAlgorithm: 'sha256',
        });
      });

      it('drops the item checksum of a plain original sealed before the manifest (FL-738)', async () => {
        const sealed = await sealedToOwner();
        const plain = join(media, 'library', OWNER, 'IMG_2.jpg');
        await writeFile(plain, 'the photo');
        const later = await manifestAfter(plain, async () => {
          await rm(plain);
          await copyFileOf(sealed, plain);
        });
        expect(later).toMatchObject({ originalFileName: 'IMG_1.jpg' });
        expect(later.checksum).toBeUndefined();
      });

      it('a partner copy of an encrypted item needs the owner’s key file, never the partner’s', async () => {
        const PARTNER = '00000000-0000-4000-8000-000000000002';
        const sealed = await sealedToOwner();
        // the partner never set a Locked PIN: no key file. Their copy points at the owner's file.
        index.listAssets
          .mockResolvedValueOnce([
            { ...asset('asset-1', null), ownerId: OWNER, originalPath: sealed },
            { ...asset('asset-2', null), ownerId: PARTNER, originalPath: sealed },
          ])
          .mockResolvedValueOnce([]);

        await sut.run(managedOperation(), 'claim-1');

        expect(operations.complete).toHaveBeenCalled();
        expect(mocks.logger.warn).not.toHaveBeenCalledWith(expect.stringContaining('had no key file'));
      });

      it('an encrypted file on the verified fast path still needs its owner’s key file', async () => {
        const sealed = await sealedToOwner();
        const live = await readFile(keyPath, 'utf8');
        await rm(keyPath);
        // its checksum is on record and verified at this path: the file is never hashed again
        index.listAssets
          .mockImplementationOnce(async () => {
            await writeFile(keyPath, live, { mode: 0o600 });
            return [{ ...asset('asset-1', SHA_A), ownerId: OWNER, originalPath: sealed }];
          })
          .mockResolvedValueOnce([]);

        await sut.run(managedOperation(), 'claim-1');

        expect(operations.complete).not.toHaveBeenCalled();
        expect(mocks.logger.warn).toHaveBeenCalledWith(expect.stringContaining('had no key file when the run started'));
      });

      it('a file with a .fllk.tmp sibling is left for the next run', async () => {
        const folder = join(media, 'library', OWNER);
        await mkdir(folder, { recursive: true });
        const sealing = join(folder, 'IMG_1.jpg');
        const settled = join(folder, 'IMG_2.jpg');
        await writeFile(sealing, 'plain');
        await writeFile(`${sealing}.0b6e5c7e-3f0b-4c8e-9a51-2f1f3c4d5e6f.fllk.tmp`, 'half sealed');
        // its checksum on record is its own: only the file being replaced is counted as changed
        await writeFile(settled, 'b');
        // another file's temporary file names only that file
        await writeFile(join(folder, 'IMG_10.jpg.0b6e5c7e-3f0b-4c8e-9a51-2f1f3c4d5e6f.fllk.tmp'), 'x');
        index.listAssets
          .mockResolvedValueOnce([
            { ...asset('asset-1', SHA_A), ownerId: OWNER, originalPath: sealing },
            { ...asset('asset-2', SHA_B), ownerId: OWNER, originalPath: settled },
          ])
          .mockResolvedValueOnce([]);

        await sut.run(managedOperation(), 'claim-1');

        expect(operations.complete).toHaveBeenCalled();
        expect(Object.keys((await (await stored()).catalog()).assets)).toEqual(['asset-2']);
        await expect(holds(settled)).resolves.toBe(true);
        await expect(holds(sealing)).resolves.toBe(false);
        // counted as changed: the next run backs it up
        const results = operations.setBulkResult.mock.calls.map(
          (call) => (call[2] as { result: { changed: number } }).result,
        );
        expect(results.at(-1)).toMatchObject({ changed: 1 });
      });
    });

    describe('selected Cloud Backup (FL-362)', () => {
      const decision = {
        runId: RUN_1,
        manifestKey: RUN_1_BACKUP,
        inventoryAt: new Date(Date.now() - 60_000),
        licenceScope: 'all',
      };
      let reports: Map<string, Record<string, unknown>>;

      beforeEach(() => {
        let decided = false;
        reports = new Map();
        selection.captureInventory.mockImplementation(() => {
          decided = true;
          return Promise.resolve({ inventoryAt: decision.inventoryAt, created: true });
        });
        selection.getDecisionRun.mockImplementation(() => Promise.resolve(decided ? decision : undefined));
        selection.getEligibleOwners.mockResolvedValue(new Set(['owner-1']));
        selection.getDecisionAccounts.mockResolvedValue([
          {
            userId: 'owner-1',
            userFingerprint: 'a'.repeat(64),
            selectionHash: null,
            totalOriginals: 2,
            selectedOriginals: 1,
            licenceEligible: true,
            includedOriginals: 1,
          },
        ]);
        selection.getCoverageReport.mockImplementation((runId: string) => Promise.resolve(reports.get(runId)));
        selection.createCoverageReport.mockImplementation((report: Record<string, unknown>) => {
          reports.set(report.runId as string, { attempts: 0, revisionAccepted: false, ...report });
          return Promise.resolve(reports.get(report.runId as string));
        });
        selection.updateCoverageReport.mockImplementation((runId: string, patch: Record<string, unknown>) => {
          reports.set(runId, { ...reports.get(runId), ...patch });
          return Promise.resolve();
        });
        cloudBackup.beginCoverage = vi.fn().mockResolvedValue({});
        cloudBackup.putCoveragePage = vi.fn().mockResolvedValue({});
        cloudBackup.finalizeCoverage = vi.fn().mockResolvedValue({});
        cloudBackup.getCoverageState = vi.fn().mockResolvedValue({ published: null, pending: null });
        index.listAssets.mockResolvedValueOnce([asset('asset-1', SHA_A)]).mockResolvedValueOnce([]);
      });
      const receiptOf = async () =>
        selectBackupSnapshot(
          (await readBackupHistory(
            join(identityDir, `cloud-backup-history-${createHash('sha256').update(managedRef).digest('hex')}.json`),
          ))!,
        ).record;

      it('takes the inventory before the database copy and walks only what it keeps', async () => {
        cloudBackup.rotate.mockResolvedValue({
          ...rotated,
          coverage: { scope: 'users', userFingerprints: [backupUserFingerprint(INSTANCE_ID, 'owner-1')] },
        });

        await sut.run(managedOperation(), 'claim-1');

        expect(operations.complete).toHaveBeenCalled();
        expect(selection.captureInventory).toHaveBeenCalledWith({
          runId: RUN_1,
          manifestKey: RUN_1_BACKUP,
          instanceId: INSTANCE_ID,
          licence: { scope: 'users', userFingerprints: [backupUserFingerprint(INSTANCE_ID, 'owner-1')] },
        });
        expect(selection.captureInventory.mock.invocationCallOrder[0]).toBeLessThan(
          databaseBackup.createDatabaseBackup.mock.invocationCallOrder[0],
        );
        expect(index.listAssets).toHaveBeenCalledWith(expect.objectContaining({ decisionRunId: RUN_1 }));
        // each account's committed originals are counted once the backup is stored, before the run completes
        expect(selection.recordIncluded).toHaveBeenCalledWith(RUN_1, MANIFEST_ID);
        expect(selection.recordIncluded.mock.invocationCallOrder[0]).toBeLessThan(
          operations.complete.mock.invocationCallOrder[0],
        );
        // nothing about the choice in the catalog
        const catalog = await (await stored()).catalog();
        expect(Object.keys(catalog.assets)).toEqual(['asset-1']);
        expect(JSON.stringify(catalog)).not.toMatch(/selection|albumIds|favorites/);
      });

      it('names its backup in the run report and publishes coverage bound to its signed snapshot receipt', async () => {
        await sut.run(managedOperation(), 'claim-1');

        // FL-1676: the report names the backup the run stored, as the run report contract has it
        expect(cloudBackup.reportRun).toHaveBeenCalledWith(
          expect.anything(),
          expect.objectContaining({ runId: RUN_1, status: 'succeeded', manifestKey: RUN_1_BACKUP }),
        );
        const receipt = await receiptOf();
        expect(receipt.descriptor).toMatchObject({ snapshotId: MANIFEST_ID, manifest: { objectKey: RUN_1_BACKUP } });
        expect(cloudBackup.beginCoverage).toHaveBeenCalledWith(
          expect.anything(),
          RUN_1,
          expect.objectContaining({
            sequence: 1,
            accountCount: 1,
            pageCount: 1,
            snapshot: { kind: 'receipt', vaultId: INSTANCE_ID, snapshotId: MANIFEST_ID, digest: receipt.digest },
          }),
        );
        const body = cloudBackup.putCoveragePage.mock.calls[0][4];
        expect(JSON.parse(body)).toEqual({
          rows: [
            {
              userFingerprint: 'a'.repeat(64),
              totalOriginals: 2,
              selectedOriginals: 1,
              licenceEligible: true,
              includedOriginals: 1,
            },
          ],
        });
        expect(cloudBackup.finalizeCoverage).toHaveBeenCalled();
        expect(reports.get(RUN_1)).toMatchObject({ status: 'published' });
      });

      it('sends a refused run report again only without its backup name, and still binds its coverage to the signed snapshot receipt', async () => {
        cloudBackup.reportRun
          .mockRejectedValueOnce(new FrameleafCloudError(MlAdmissionRefusal.CloudUnavailable, 400, 'invalid', null))
          .mockResolvedValue(undefined);

        await sut.run(managedOperation(), 'claim-1');

        expect(cloudBackup.reportRun).toHaveBeenCalledTimes(2);
        expect(cloudBackup.reportRun.mock.calls[0][1]).toMatchObject({ manifestKey: RUN_1_BACKUP });
        expect(cloudBackup.reportRun.mock.calls[1][1]).toMatchObject({ manifestKey: null });
        expect(cloudBackup.beginCoverage).toHaveBeenCalledWith(
          expect.anything(),
          RUN_1,
          expect.objectContaining({ snapshot: expect.objectContaining({ kind: 'receipt', snapshotId: MANIFEST_ID }) }),
        );
        expect(JSON.parse(cloudBackup.putCoveragePage.mock.calls[0][4]).rows[0].includedOriginals).toBe(1);
        expect(operations.complete).toHaveBeenCalled();
      });

      describe('run reports that do not get through (FL-1769)', () => {
        let delays: number[];
        const unreported = () =>
          (metadata[SystemMetadataKey.FrameleafCloudBackup] as { unreportedRuns?: Array<{ runId: string }> })
            .unreportedRuns;
        beforeEach(() => {
          delays = [];
          vi.spyOn(sut as never as { reportRetryDelay: (ms: number) => Promise<void> }, 'reportRetryDelay')
            // oxlint-disable-next-line typescript/require-await
            .mockImplementation(async (ms: number) => {
              delays.push(ms);
            });
        });

        it('tries again with backoff and a fresh token on a 5xx, then reports once', async () => {
          cloudBackup.reportRun
            .mockRejectedValueOnce(new FrameleafCloudError(MlAdmissionRefusal.CloudUnavailable, 503, 'down', null))
            .mockRejectedValueOnce(new TypeError('fetch failed'))
            .mockResolvedValue(undefined);
          mocks.frameleafCloud.accessToken.mockClear();

          await sut.run(managedOperation(), 'claim-1');

          expect(cloudBackup.reportRun).toHaveBeenCalledTimes(3);
          expect(delays).toEqual([5000, 15_000]);
          expect(mocks.frameleafCloud.accessToken.mock.calls.length).toBeGreaterThanOrEqual(3);
          expect(unreported()).toBeUndefined();
          expect(operations.complete).toHaveBeenCalled();
        });

        it('honours Retry-After on a 429, and never retries a refusal', async () => {
          cloudBackup.reportRun
            .mockRejectedValueOnce(
              new FrameleafCloudError(MlAdmissionRefusal.CloudUnavailable, 429, 'slow down', null, null, 20),
            )
            .mockRejectedValueOnce(new FrameleafCloudError(MlAdmissionRefusal.CloudUnavailable, 403, 'no', null));

          await sut.run(managedOperation(), 'claim-1');

          expect(cloudBackup.reportRun).toHaveBeenCalledTimes(2);
          expect(delays).toEqual([20_000]);
        });

        it('keeps a report Cloud never took and sends it again on the hourly check', async () => {
          cloudBackup.reportRun.mockRejectedValue(
            new FrameleafCloudError(MlAdmissionRefusal.CloudUnavailable, 503, 'down', null),
          );

          await sut.run(managedOperation(), 'claim-1');

          expect(cloudBackup.reportRun).toHaveBeenCalledTimes(3);
          expect(unreported()).toEqual([expect.objectContaining({ runId: RUN_1, status: 'succeeded' })]);
          expect(operations.complete).toHaveBeenCalled();

          cloudBackup.reportRun.mockReset().mockResolvedValue(undefined);
          await sut.handleVerifyCheck();

          expect(cloudBackup.reportRun).toHaveBeenCalledWith(
            expect.anything(),
            expect.objectContaining({ runId: RUN_1, status: 'succeeded' }),
          );
          expect(unreported()).toBeUndefined();
        });

        it('reports a stored backup as succeeded before closing it, and a failure after that never says failed', async () => {
          operations.complete.mockRejectedValueOnce(new Error('database went away'));

          await sut.run(managedOperation(), 'claim-1');

          expect(cloudBackup.reportRun).toHaveBeenCalledTimes(1);
          expect(cloudBackup.reportRun).toHaveBeenCalledWith(
            expect.anything(),
            expect.objectContaining({ runId: RUN_1, status: 'succeeded' }),
          );
          expect(cloudBackup.reportRun.mock.invocationCallOrder[0]).toBeLessThan(
            operations.complete.mock.invocationCallOrder[0],
          );
          expect(operations.fail).not.toHaveBeenCalled();
        });
      });

      it('reports a failed run and its coverage with nothing committed, and the run still fails as before', async () => {
        // storage takes the repository but refuses every pack
        const put = vault.put.bind(vault);
        vi.spyOn(vault, 'put').mockImplementation((objectKey: string, body: Buffer) =>
          objectKey.startsWith('p/') ? Promise.reject(new Error('provider down')) : put(objectKey, body),
        );

        await sut.run(managedOperation(), 'claim-1');

        expect(operations.fail).toHaveBeenCalled();
        expect(cloudBackup.reportRun).toHaveBeenCalledWith(
          expect.anything(),
          expect.objectContaining({ status: 'failed', manifestKey: null, errorCode: 'cloud_backup_failed' }),
        );
        expect(cloudBackup.beginCoverage).toHaveBeenCalledWith(
          expect.anything(),
          RUN_1,
          expect.objectContaining({ snapshot: null }),
        );
        expect(JSON.parse(cloudBackup.putCoveragePage.mock.calls[0][4]).rows[0].includedOriginals).toBeNull();
        expect((await stored()).snapshots).toEqual([]);
      });

      it('never lets coverage publication fail or hold up a backup', async () => {
        cloudBackup.beginCoverage.mockRejectedValue(new Error('cloud unreachable'));

        await sut.run(managedOperation(), 'claim-1');

        expect(operations.complete).toHaveBeenCalled();
        expect(operations.fail).not.toHaveBeenCalled();
        expect(reports.get(RUN_1)).toMatchObject({ status: 'pending', attempts: 1 });
      });

      it('keeps a claim from before FL-362 walking as it did', async () => {
        index.getManifest.mockResolvedValue({ id: MANIFEST_ID, key: decision.manifestKey });
        await sut.run(
          operationOf({
            snapshot: managedOperation().snapshot,
            // its database copy was taken before FL-362: the claim carries on storing, with no inventory
            result: {
              ...emptyRunResult(),
              phase: 'assets',
              manifestId: MANIFEST_ID,
              manifestKey: decision.manifestKey,
            },
          }),
          'claim-1',
        );

        expect(operations.complete).toHaveBeenCalled();
        expect(selection.captureInventory).not.toHaveBeenCalled();
        expect(index.listAssets).toHaveBeenCalledWith(
          expect.not.objectContaining({ decisionRunId: expect.anything() }),
        );
        expect(Object.keys((await (await stored()).catalog()).assets)).toEqual(['asset-1']);
        expect(cloudBackup.beginCoverage).not.toHaveBeenCalled();
      });
    });

    it('stops persistent provider authorization failures without replaying a refused operation', async () => {
      const put = vault.put.bind(vault);
      vi.spyOn(vault, 'put').mockImplementation((objectKey: string, body: Buffer) =>
        objectKey.startsWith('p/')
          ? Promise.reject(new ManagedBackupAuthorizationError('Capability refused'))
          : put(objectKey, body),
      );
      await sut.run(managedOperation(), 'claim-1');
      expect(operations.fail).toHaveBeenCalledWith(
        RUN_1,
        'claim-1',
        expect.objectContaining({ error: 'Capability refused' }),
        { retry: false, requireActiveClaim: true },
      );
      expect(operations.requeue).not.toHaveBeenCalled();
      expect((await stored()).snapshots).toEqual([]);
    });

    it.each([
      ['verify', undefined, 'restore'],
      ['prune', true, 'restore'],
      ['prune', false, 'prune'],
      ['backup', undefined, 'upload'],
    ])('requests the least authority for %s (dry run %s)', (task, dryRun, expected) => {
      expect(sut['backupOperation'](operationOf({ snapshot: { task, dryRun } }))).toBe(expected);
    });

    it('follows the first backup of the activation chain by push, ending it when the backup is done (FL-228)', async () => {
      await sut.run(managedOperation(), 'claim-1');

      const activation = mocks.event.emit.mock.calls
        .filter(([name]) => name === 'PushNotify')
        .map(([, notice]) => notice as PushNotice)
        .filter(({ type }) => type === PushEventType.CloudBackupActivation);
      expect(activation.length).toBeGreaterThanOrEqual(2);
      expect(activation[0]).toMatchObject({
        admins: true,
        activation: { step: 4, total: 4, stage: 'first-backup', state: 'active' },
      });
      expect(activation.at(-1)).toMatchObject({
        admins: true,
        body: '4 of 4 · First backup complete',
        systemTemplate: { version: 1, key: 'activation-first-backup-complete', args: { step: 4, total: 4 } },
        activation: { step: 4, stage: 'first-backup', state: 'complete', firstRun: 'done' },
      });
    });

    it('says storage is being prepared when managed setup starts (FL-228)', async () => {
      metadata[SystemMetadataKey.FrameleafCloudBackup] = undefined;
      cloudBackup.grant.mockRejectedValue(new Error('stop here'));

      await expect(
        sut.setup(authStub.admin, { target: 'managed', keyMode: 'server', key: keyFileOf() } as never),
      ).rejects.toThrow();

      expect(mocks.event.emit).toHaveBeenCalledWith(
        'PushNotify',
        expect.objectContaining({
          type: PushEventType.CloudBackupActivation,
          admins: true,
          body: '3 of 4 · Preparing storage',
          systemTemplate: { version: 1, key: 'activation-preparing-storage', args: { step: 3, total: 4 } },
          activation: expect.objectContaining({ step: 3, stage: 'preparing-storage', state: 'active' }),
        }),
      );
    });

    it('leaves the activation chain alone once a first backup has been done (FL-228)', async () => {
      metadata[SystemMetadataKey.FrameleafCloudBackup] = managedClaim({ lastSuccessAt: '2026-09-20T00:00:00.000Z' });

      await sut.run(managedOperation(), 'claim-1');

      expect(mocks.event.emit).not.toHaveBeenCalledWith(
        'PushNotify',
        expect.objectContaining({ type: PushEventType.CloudBackupActivation }),
      );
    });

    it('stops uploads without touching this server’s files while the grant is read-only', async () => {
      cloudBackup.rotate.mockResolvedValue({ ...rotated, readOnly: true });

      await sut.run(managedOperation(), 'claim-1');

      expect(operations.fail).toHaveBeenCalledWith(
        RUN_1,
        'claim-1',
        expect.objectContaining({ error: expect.stringContaining('read-only') }),
      );
      expect(databaseBackup.createDatabaseBackup).not.toHaveBeenCalled();
      expect(vault.objects.size).toBe(0);
      expect(mocks.storage.unlink).not.toHaveBeenCalled();
    });

    it('pauses for a full plan, words it, and carries on by itself once the grant is writable (FL-301)', async () => {
      cloudBackup.rotate.mockResolvedValue({ ...rotated, readOnly: true, readOnlyReason: 'plan_full' });

      await sut.run(managedOperation(), 'claim-1');

      expect(operations.fail).toHaveBeenCalledWith(
        RUN_1,
        'claim-1',
        expect.objectContaining({ error: expect.stringContaining('because the Frameleaf plan is full') }),
      );
      expect((metadata[SystemMetadataKey.FrameleafCloudBackup] as FrameleafCloudBackup).managed).toMatchObject({
        readOnly: true,
        readOnlyReason: 'plan_full',
      });
      expect(vault.objects.size).toBe(0);
      expect(mocks.storage.unlink).not.toHaveBeenCalled();

      operations.fail.mockClear();
      cloudBackup.rotate.mockResolvedValue({ ...rotated, readOnly: false });
      await sut.run(managedOperation(), 'claim-1');

      expect(operations.fail).not.toHaveBeenCalled();
      expect((metadata[SystemMetadataKey.FrameleafCloudBackup] as FrameleafCloudBackup).managed).toMatchObject({
        readOnly: false,
        readOnlyReason: null,
      });
    });

    it('treats a read-only reason it does not know as read-only, worded generically (FL-301)', async () => {
      cloudBackup.rotate.mockResolvedValue({ ...rotated, readOnly: true, readOnlyReason: 'something_new' });

      await sut.run(managedOperation(), 'claim-1');

      expect(operations.fail).toHaveBeenCalledWith(
        RUN_1,
        'claim-1',
        expect.objectContaining({
          error: expect.stringMatching(
            /^Frameleaf-managed storage is read-only for this server, so backups are paused/,
          ),
        }),
      );
      expect(vault.objects.size).toBe(0);
    });

    it('asks for no storage while Frameleaf Cloud suspects a copy of this server, and says so', async () => {
      metadata[SystemMetadataKey.FrameleafCloudLink] = {
        status: 'linked',
        cloudUrl,
        instanceId: INSTANCE_ID,
        heartbeat: { cloneSuspected: true },
      };

      await sut.run(managedOperation(), 'claim-1');

      expect(cloudBackup.rotate).not.toHaveBeenCalled();
      expect(operations.fail).toHaveBeenCalledWith(
        RUN_1,
        'claim-1',
        expect.objectContaining({ error: expect.stringContaining('copy of another one') }),
      );
      expect(mocks.event.emit).toHaveBeenCalledWith(
        'AdminNotify',
        expect.objectContaining({ dedupeKey: 'frameleaf-cloud:clone-suspected' }),
      );
    });

    it('waits out a rate limit rather than failing', async () => {
      cloudBackup.rotate.mockRejectedValue(
        new FrameleafCloudError(
          MlAdmissionRefusal.CloudUnavailable,
          429,
          'rate limited',
          errorEnvelopeSchema.parse(cloudContractFixture('errors/rate-limited.json')),
          null,
          120,
        ),
      );

      await sut.run(managedOperation(), 'claim-1');

      expect(operations.requeue).toHaveBeenCalledWith(RUN_1, 'claim-1', { delayMs: 120_000, returnAttempt: true });
      expect(operations.fail).not.toHaveBeenCalled();
    });

    it('stops on a withdrawn grant with the reason Frameleaf Cloud gave', async () => {
      cloudBackup.rotate.mockRejectedValue(
        new FrameleafCloudError(
          MlAdmissionRefusal.CloudUnavailable,
          410,
          'withdrawn',
          errorEnvelopeSchema.parse(cloudContractFixture('errors/grant-revoked.json')),
        ),
      );

      await sut.run(managedOperation(), 'claim-1');

      expect(operations.fail).toHaveBeenCalledWith(
        RUN_1,
        'claim-1',
        expect.objectContaining({ error: expect.stringContaining('unlinked from Frameleaf Cloud') }),
      );
    });

    it('sets up with the bucket Frameleaf Cloud grants, and keeps no credential for it', async () => {
      metadata[SystemMetadataKey.FrameleafCloudBackup] = undefined;
      metadata[SystemMetadataKey.SystemConfig] = {};
      cloudBackup.grant.mockResolvedValue(managedGrantFixture('backup/grant-metadata.json'));

      await sut.setup(authStub.admin, { target: 'managed', keyMode: 'server', key: keyFileOf() } as never);

      // a repeated grant answers without a key, so one is rotated for the claim
      expect(selectBackupLocation).toHaveBeenCalled();
      // FL-1676: upload credentials come only under Frameleaf Cloud's run lease, taken for setup and let go after
      expect(cloudBackup.grant).toHaveBeenCalledWith(
        expect.anything(),
        grant.location.locationId,
        'upload',
        expect.any(String),
      );
      const leaseId = cloudBackup.grant.mock.calls[0][3];
      expect(cloudBackup.acquireLease).toHaveBeenCalledWith(expect.anything(), leaseId, 'backup');
      expect(vi.mocked(selectBackupLocation).mock.invocationCallOrder[0]).toBeLessThan(
        cloudBackup.grant.mock.invocationCallOrder[0],
      );
      expect(cloudBackup.rotate).toHaveBeenCalledWith(expect.anything(), 'upload', leaseId);
      expect(store.claim).toHaveBeenCalledWith(
        expect.objectContaining({
          bucket: grant.bucket,
          secretAccessKey: rotated.capability.credentials.secretAccessKey,
        }),
        expect.anything(),
      );
      expect(cloudBackup.releaseLease).toHaveBeenCalledWith(expect.anything(), leaseId);
      expect(metadata[SystemMetadataKey.FrameleafCloudBackup]).toMatchObject({
        target: 'managed',
        bucketRef: managedRef,
        bucket: grant.bucket,
        managed: {
          storageId: grant.storageId,
          location: grant.location,
          readOnly: false,
          quotaBytes: grant.quotaBytes,
        },
      });
      const persisted = JSON.stringify(configWrites());
      expect(persisted).toContain('"target":"managed"');
      expect(persisted).not.toContain(rotated.capability.credentials.secretAccessKey);
      expect(cloudBackup.putSettings).toHaveBeenCalledWith(expect.anything(), {
        keyMode: 'server',
        scheduleEnabled: true,
      });
    });

    it('tests locations on this server before the first grant, and provisions nothing when selection fails', async () => {
      metadata[SystemMetadataKey.FrameleafCloudBackup] = undefined;
      const locations = [{ ...grant.location, probeUrl: grant.endpoint }];
      cloudBackup.locations.mockResolvedValue({ version: 2, locations });
      vi.mocked(selectBackupLocation).mockRejectedValue(new Error('provider detail must not escape'));

      await expect(
        sut.setup(authStub.admin, { target: 'managed', keyMode: 'server', key: keyFileOf() } as never),
      ).rejects.toThrow('No backup location could be reached reliably. Try setup again.');
      expect(selectBackupLocation).toHaveBeenCalledWith(locations);
      expect(cloudBackup.grant).not.toHaveBeenCalled();
      expect(cloudBackup.rotate).not.toHaveBeenCalled();
      expect(store.claim).not.toHaveBeenCalled();
    });

    it('propagates the actual measured median and stable-ID winner into the first grant and persisted claim', async () => {
      // These are authored interfaces, not evidence of live Cloud provisioning or socket connectivity.
      const actual = await vi.importActual<typeof import('src/utils/backup-location-selection.js')>(
        'src/utils/backup-location-selection.js',
      );
      const locations = [
        { ...grant.location, locationId: 'loc-08', probeUrl: 'https://s3.eu-west-1.backup.frameleaf.cloud/' },
        { ...grant.location, locationId: 'loc-01', probeUrl: 'https://s3.eu-central-2.backup.frameleaf.cloud/' },
        { ...grant.location, probeUrl: `${grant.endpoint}/` },
      ];
      const samples: Record<string, number[]> = {
        's3.eu-west-1.backup.frameleaf.cloud': [70, 70, 80],
        's3.eu-central-2.backup.frameleaf.cloud': [1, 90, 100],
        's3.eu-central-1.backup.frameleaf.cloud': [70, 70, 1000],
      };
      let now = 0;
      const clock = vi.spyOn(performance, 'now').mockImplementation(() => now);
      vi.mocked(lookup).mockImplementation(((
        _host: string,
        _options: unknown,
        callback: (error: Error | null, addresses: LookupAddress[]) => void,
      ) => callback(null, [{ address: '8.8.8.8', family: 4 }])) as never);
      vi.mocked(request).mockImplementation(((
        url: URL,
        options: RequestOptions,
        respond: (response: unknown) => void,
      ) => {
        expect(options).toMatchObject({ method: 'HEAD', agent: false, rejectUnauthorized: true });
        expect(options).not.toHaveProperty('headers');
        const req = new EventEmitter() as EventEmitter & { end: () => void };
        req.end = () => {
          (options.lookup as LookupFunction)(url.hostname, {}, (error, address) => {
            expect(error).toBeNull();
            expect(address).toBe('8.8.8.8');
            now += samples[url.hostname].shift()!;
            respond({ statusCode: 200, resume: vi.fn() });
          });
        };
        return req;
      }) as never);
      vi.mocked(selectBackupLocation).mockImplementation((candidates) => actual.selectBackupLocation(candidates));
      metadata[SystemMetadataKey.FrameleafCloudBackup] = undefined;
      metadata[SystemMetadataKey.SystemConfig] = {};
      const transport = vi.fn(
        (schema: { parse: (value: unknown) => unknown }, options: { url: string; method?: string }) => {
          if (options.url.endsWith('/locations')) {
            return Promise.resolve(schema.parse({ version: 2, locations }));
          }
          if (options.method !== 'POST') {
            return Promise.reject(
              new FrameleafCloudError(
                MlAdmissionRefusal.CloudUnavailable,
                404,
                'unclaimed',
                errorEnvelopeSchema.parse({ code: 'not-found', message: 'unclaimed', retryable: false }),
              ),
            );
          }
          return Promise.resolve(schema.parse(grant));
        },
      );
      const repository = new FrameleafCloudBackupRepository({
        requestJson: transport,
        requestJsonTimed: async (
          schema: Parameters<typeof transport>[0],
          request: Parameters<typeof transport>[1],
        ) => ({ data: await transport(schema, request), serverTime: Date.parse('2026-10-11T12:00:00Z'), elapsedMs: 0 }),
      } as never);
      cloudBackup.metadata = vi.fn<FrameleafCloudBackupRepository['metadata']>((target) => repository.metadata(target));
      cloudBackup.locations = vi.fn<FrameleafCloudBackupRepository['locations']>((target) =>
        repository.locations(target),
      );
      cloudBackup.grant = vi.fn<FrameleafCloudBackupRepository['grant']>((target, id, operation, leaseId) =>
        repository.grant(target, id, operation, leaseId),
      );
      try {
        await sut.setup(authStub.admin, { target: 'managed', keyMode: 'server', key: keyFileOf() } as never);
        expect(request).toHaveBeenCalledTimes(9);
        expect(Object.values(samples)).toEqual([[], [], []]);
        expect(cloudBackup.grant).toHaveBeenCalledExactlyOnceWith(
          expect.anything(),
          'loc-07',
          'upload',
          expect.any(String),
        );
        expect(transport).toHaveBeenLastCalledWith(expect.anything(), {
          method: 'POST',
          url: 'https://api.frameleaf.test/v4/backup/grant',
          timeoutMs: 120_000,
          dpop: expect.anything(),
          body: {
            locationId: 'loc-07',
            operation: 'upload',
            objectFormat: 'frameleaf-repository/1',
            leaseId: cloudBackup.grant.mock.calls[0][3],
          },
        });
        expect(vi.mocked(request).mock.invocationCallOrder.at(-1)).toBeLessThan(
          cloudBackup.grant.mock.invocationCallOrder[0],
        );
        expect(cloudBackup.rotate).not.toHaveBeenCalled();
        expect(store.claim).toHaveBeenCalledTimes(1);
        expect(metadata[SystemMetadataKey.FrameleafCloudBackup]).toMatchObject({
          bucketRef: managedRef,
          managed: { storageId: grant.storageId, location: grant.location },
        });
      } finally {
        clock.mockRestore();
        vi.mocked(request).mockReset();
        vi.mocked(lookup).mockReset();
      }
    });

    it.each([
      ['selected location', { ...grant, location: { ...grant.location, locationId: 'loc-01' } }, rotated],
      [
        'storage ID',
        managedGrantFixture('backup/grant-metadata.json'),
        { ...rotated, storageId: '0194b445-9c8a-7001-8000-000000000099' },
      ],
      [
        'bucket',
        managedGrantFixture('backup/grant-metadata.json'),
        { ...rotated, bucket: grant.bucket.replace('fl-eu-', 'fl-na-') },
      ],
      ['region', managedGrantFixture('backup/grant-metadata.json'), { ...rotated, region: 'us-east-1' }],
    ])(
      'refuses an initial setup grant/rotation %s mismatch before local claim or settings persistence',
      async (_field, offered, issued) => {
        metadata[SystemMetadataKey.FrameleafCloudBackup] = undefined;
        metadata[SystemMetadataKey.SystemConfig] = {};
        // This refusal fixture has an existing fixed identity. Seed its metadata
        // so legitimate identity initialization is not mistaken for backup mutation.
        metadata[SystemMetadataKey.FrameleafInstance] = structuredClone(instance);
        const before = structuredClone(metadata);
        cloudBackup.grant.mockResolvedValue(offered);
        cloudBackup.rotate.mockResolvedValue(issued);
        await expect(
          sut.setup(authStub.admin, { target: 'managed', keyMode: 'server', key: keyFileOf() } as never),
        ).rejects.toThrow('different storage binding');
        expect(cloudBackup.grant).toHaveBeenCalledExactlyOnceWith(
          expect.anything(),
          grant.location.locationId,
          'upload',
          expect.any(String),
        );
        // the setup lease is let go when the setup is refused
        expect(cloudBackup.releaseLease).toHaveBeenCalledWith(expect.anything(), cloudBackup.grant.mock.calls[0][3]);
        expect(store.claim).not.toHaveBeenCalled();
        expect(keys.write).not.toHaveBeenCalled();
        expect(configWrites()).toEqual([]);
        expect(mocks.systemMetadata.set).not.toHaveBeenCalled();
        expect(cloudBackup.putSettings).not.toHaveBeenCalled();
        expect(metadata).toEqual(before);
      },
    );

    it('reuses the persisted location on setup retry without fetching or probing a new catalog', async () => {
      const recorded = managedGrantFixture('backup/grant-metadata.json');
      cloudBackup.metadata.mockResolvedValue(recorded);
      cloudBackup.grant.mockResolvedValue(grant);

      await sut.setup(authStub.admin, { target: 'managed', keyMode: 'server', key: keyFileOf() } as never);
      expect(cloudBackup.grant).toHaveBeenCalledWith(
        expect.anything(),
        recorded.location.locationId,
        'upload',
        expect.any(String),
      );
      expect(cloudBackup.locations).not.toHaveBeenCalled();
      expect(selectBackupLocation).not.toHaveBeenCalled();
    });

    it('keeps stable storage identity independently of the connection hostname but rejects a changed physical region or storage ID', async () => {
      metadata[SystemMetadataKey.FrameleafCloudBackup] = managedClaim({
        endpoint: 'https://previous.backup.frameleaf.cloud',
      });
      await sut.run(managedOperation(), 'claim-1');
      expect(operations.complete).toHaveBeenCalled();
      expect((metadata[SystemMetadataKey.FrameleafCloudBackup] as FrameleafCloudBackup).bucketRef).toBe(managedRef);

      operations.complete.mockClear();
      for (const changed of [
        { ...rotated, region: 'us-east-1' },
        { ...rotated, storageId: '0194b445-9c8a-7001-8000-000000000099' },
        { ...rotated, location: { ...rotated.location, locationId: 'loc-01' } },
        { ...rotated, bucket: rotated.bucket.replace('fl-eu-', 'fl-na-') },
      ]) {
        cloudBackup.rotate.mockResolvedValue(changed);
        await sut.run(managedOperation(), 'claim-1');
        expect(operations.fail).toHaveBeenCalledWith(
          RUN_1,
          'claim-1',
          expect.objectContaining({ error: expect.stringContaining('different storage binding') }),
        );
      }
      expect(operations.complete).not.toHaveBeenCalled();
    });

    it('keeps an older address-based index identity unchanged without a backup-data migration', async () => {
      const oldRef = bucketRef(grant.endpoint, grant.bucket);
      metadata[SystemMetadataKey.FrameleafCloudBackup] = managedClaim({
        bucketRef: oldRef,
        managed: {
          readOnly: false,
          readOnlyReason: null,
          quotaBytes: grant.quotaBytes,
          checkedAt: '2026-09-25T00:00:00.000Z',
        },
      });
      await sut.run(
        operationOf({ snapshot: { version: 1, bucketRef: oldRef, keyFingerprint: fingerprint } }),
        'claim-1',
      );
      expect(operations.complete).toHaveBeenCalled();
      const saved = metadata[SystemMetadataKey.FrameleafCloudBackup] as FrameleafCloudBackup;
      expect(saved.bucketRef).toBe(oldRef);
      expect(saved.managed?.storageId).toBeUndefined();
    });

    it('rejects a changed recorded legacy location before storage I/O or metadata replacement', async () => {
      const saved = managedClaim({
        bucketRef: bucketRef(grant.endpoint, grant.bucket),
        managed: {
          location: grant.location,
          readOnly: false,
          readOnlyReason: null,
          quotaBytes: grant.quotaBytes,
          checkedAt: '2026-09-25T00:00:00.000Z',
        },
      });
      metadata[SystemMetadataKey.FrameleafCloudBackup] = saved;
      cloudBackup.rotate.mockResolvedValue({ ...rotated, location: { ...rotated.location, locationId: 'loc-01' } });

      await expect(sut['openManaged'](saved, managedOperation(), 'claim-1')).rejects.toThrow(
        'different storage binding',
      );
      expect(metadata[SystemMetadataKey.FrameleafCloudBackup]).toBe(saved);
      expect(store.readMarker).not.toHaveBeenCalled();
      expect(store.store).not.toHaveBeenCalled();
    });

    it('rejects a rotation that disagrees with the POST binding during first setup before claiming storage', async () => {
      metadata[SystemMetadataKey.FrameleafCloudBackup] = undefined;
      cloudBackup.grant.mockResolvedValue(managedGrantFixture('backup/grant-metadata.json'));
      for (const changed of [
        { ...rotated, region: 'us-east-1' },
        { ...rotated, storageId: '0194b445-9c8a-7001-8000-000000000099' },
        { ...rotated, bucket: rotated.bucket.replace('fl-eu-', 'fl-na-') },
      ]) {
        cloudBackup.rotate.mockResolvedValue(changed);
        await expect(
          sut.setup(authStub.admin, { target: 'managed', keyMode: 'server', key: keyFileOf() } as never),
        ).rejects.toThrow('different storage binding');
      }
      expect(store.claim).not.toHaveBeenCalled();
    });

    it('reclaims the same legacy binding without moving its index or dropping its history', async () => {
      const oldRef = bucketRef('https://previous.backup.frameleaf.cloud', grant.bucket);
      const lastSuccessAt = '2026-09-25T01:00:00.000Z';
      metadata[SystemMetadataKey.FrameleafCloudBackup] = managedClaim({
        bucketRef: oldRef,
        endpoint: 'https://previous.backup.frameleaf.cloud',
        lastSuccessAt,
        managed: { readOnly: false, readOnlyReason: null, quotaBytes: grant.quotaBytes, checkedAt: lastSuccessAt },
      });
      cloudBackup.metadata.mockResolvedValue(managedGrantFixture('backup/grant-metadata.json'));
      cloudBackup.grant.mockResolvedValue(grant);
      store.claim.mockResolvedValue({ existing: true, claimedAt: lastSuccessAt });
      await sut.setup(authStub.admin, { target: 'managed', keyMode: 'server', key: keyFileOf() } as never);

      const saved = metadata[SystemMetadataKey.FrameleafCloudBackup] as FrameleafCloudBackup;
      expect(saved.bucketRef).toBe(oldRef);
      expect(saved.lastSuccessAt).toBe(lastSuccessAt);
      expect(saved.managed?.storageId).toBeUndefined();
      expect(index.deleteBucket).not.toHaveBeenCalled();
      expect(sut['managedConnection'](rotated, saved, 'upload').region).toBe(grant.region);
    });

    it('does not serve a warm manifest cache after its recorded storage binding changes', async () => {
      const saved = managedClaim() as FrameleafCloudBackup;
      const key = MANIFEST_KEY;
      index.listKeptManifests.mockResolvedValue([{ key }]);
      const manifest = {} as never;
      sut['manifestCache'] = {
        bucketRef: saved.bucketRef,
        key,
        manifest,
        binding: JSON.stringify([
          saved.bucketRef,
          saved.region,
          saved.bucket,
          saved.keyFingerprint,
          saved.managed?.storageId ?? null,
          saved.managed?.location?.locationId ?? null,
        ]),
      };
      await expect(sut['readManifestForRequest'](saved, key)).resolves.toBe(manifest);
      for (const changed of [
        { ...saved, region: 'us-east-1' },
        { ...saved, bucket: saved.bucket.replace('fl-eu-', 'fl-na-') },
        { ...saved, keyFingerprint: 'different-key-fingerprint' },
        { ...saved, managed: { ...saved.managed!, storageId: '0194b445-9c8a-7001-8000-000000000099' } },
        { ...saved, managed: { ...saved.managed!, location: { ...grant.location, locationId: 'loc-01' } } },
      ]) {
        await expect(sut['readManifestForRequest'](changed, key)).rejects.toThrow();
      }
      // nothing of the backup is read for a changed binding
      expect(store.readMarker).not.toHaveBeenCalled();
      expect(store.store).not.toHaveBeenCalled();
    });
  });

  describe('key escrow (FL-164)', () => {
    const cloudUrl = 'https://cloud.frameleaf.test';

    beforeEach(() => {
      mocks.config.getEnv.mockReturnValue(
        mockEnvData({ frameleafCloud: { ...mockEnvData({}).frameleafCloud, identityDir, url: cloudUrl } }),
      );
      metadata[SystemMetadataKey.FrameleafCloudLink] = { status: 'linked', cloudUrl, instanceId: INSTANCE_ID };
      metadata[SystemMetadataKey.FrameleafCloudBackup] = claim();
      metadata[SystemMetadataKey.SystemConfig] = enabledConfig();
      keys.read.mockResolvedValue(keyFileOf());
      mocks.frameleafCloud.discovery.mockResolvedValue({ api: 'https://api.frameleaf.test' } as never);
      mocks.frameleafCloud.accessToken.mockResolvedValue({ accessToken: 'token' } as never);
    });

    it(
      'wraps independent and historical client roots into v2 escrow without sending plaintext recovery material',
      { timeout: SCRYPT_TEST_TIMEOUT_MS },
      async () => {
        const vaultId = 'f0000000-0000-4000-8000-000000000001';
        metadata[SystemMetadataKey.FrameleafCloudBackup] = claim({ instanceId: vaultId });
        const file = JSON.stringify(
          addClientBackupKeys(
            backupKeyFile({ key, instanceId: vaultId, bucket: s3.bucket, mode: 'server', createdAt: new Date() }),
          ),
        );
        keys.read.mockResolvedValue(file);
        const passphrase = 'correct horse battery staple';
        await sut.storeEscrow(authStub.admin, { passphrase });
        expect(cloudBackup.putEscrow).not.toHaveBeenCalled();
        const blob = cloudBackup.putRecoveryPackage.mock.calls[0][1];
        expect(JSON.parse(await unwrapBackupRecoveryKit(blob, passphrase))).toEqual(JSON.parse(file));
        const wire = JSON.stringify(cloudBackup.putRecoveryPackage.mock.calls);
        expect(wire).not.toContain(JSON.parse(file).client.keys[1]);
        expect(wire).not.toContain(passphrase);
      },
    );

    it(
      'sends only the scrypt-wrapped key, never the key or the passphrase (server key mode)',
      { timeout: SCRYPT_TEST_TIMEOUT_MS },
      async () => {
        // a key file from before client roots still escrows its bucket key alone
        keys.read.mockResolvedValue(legacyKeyFileOf());
        const passphrase = 'correct horse battery staple';

        const status = await sut.storeEscrow(authStub.admin, { passphrase });

        const [, blob] = cloudBackup.putEscrow.mock.calls[0];
        expect(keyEscrowBlobSchema.safeParse(blob).success).toBe(true);
        await expect(unwrapBucketKey(blob, passphrase)).resolves.toEqual(key);
        const sent = JSON.stringify([cloudBackup.putEscrow.mock.calls, cloudBackup.putSettings.mock.calls]);
        expect(sent).not.toContain(key.toString('base64'));
        expect(sent).not.toContain(passphrase);
        expect(status.escrow).toMatchObject({ stored: true });
        expect(await savedConfig()).toMatchObject({
          frameleafCloud: { cloudBackup: { escrow: true } },
        });
      },
    );

    it('is never offered for your own key', async () => {
      metadata[SystemMetadataKey.FrameleafCloudBackup] = claim({ keyMode: 'own-stored' });

      await expect(sut.storeEscrow(authStub.admin, { passphrase: 'correct horse battery staple' })).rejects.toThrow(
        'only available when this server generates its own backup key',
      );
      expect(cloudBackup.putEscrow).not.toHaveBeenCalled();
      expect(() =>
        sut.onConfigValidate({
          newConfig: { frameleafCloud: { cloudBackup: { enabled: false, keyMode: 'own-memory', escrow: true } } },
          oldConfig: {},
        } as never),
      ).toThrow('only available');
    });

    it(
      'marks the stored copy outdated once the client root rotates past the version it holds',
      { timeout: SCRYPT_TEST_TIMEOUT_MS },
      async () => {
        const stored = await sut.storeEscrow(authStub.admin, { passphrase: 'correct horse battery staple' });

        expect(metadata[SystemMetadataKey.FrameleafCloudBackup]).toMatchObject({ escrow: { keyVersion: 1 } });
        expect(stored.escrow).toMatchObject({ stored: true, outdated: false });

        keys.read.mockResolvedValue(
          JSON.stringify({ ...JSON.parse(keyFileOf()), client: rotateClientBackupKeys(clientRing, key) }),
        );
        await expect(sut.getStatus()).resolves.toMatchObject({ escrow: { stored: true, outdated: true } });
      },
    );

    it('hands out the signed history for the recovery file, without any key material', async () => {
      await expect(sut.getRecoveryHistory()).resolves.toEqual({ history: null });

      const fixture = recoveryFixture();
      const binding = (metadata[SystemMetadataKey.FrameleafCloudBackup] as FrameleafCloudBackup).bucketRef;
      await writeBackupHistory(sut['clientHistoryPath'](binding), fixture.history);
      const { history } = await sut.getRecoveryHistory();
      expect(JSON.parse(history!)).toEqual(fixture.history);
      expect(history).not.toContain(key.toString('base64'));
      expect(history).not.toContain(clientRing.keys[1]);
    });

    it('keeps a newer history from the saved file and refuses one from another vault', async () => {
      const fixture = recoveryFixture();
      const binding = (metadata[SystemMetadataKey.FrameleafCloudBackup] as FrameleafCloudBackup).bucketRef;
      await writeBackupHistory(sut['clientHistoryPath'](binding), fixture.older);
      const { history } = await sut.getRecoveryHistory({ recovery: JSON.stringify(fixture.history) });
      expect(JSON.parse(history!)).toEqual(fixture.history);

      await expect(
        sut.getRecoveryHistory({ recovery: JSON.stringify(recoveryFixture().history) }),
      ).rejects.toBeInstanceOf(BadRequestException);
    });

    it('counts a stored copy without a key version as version 1', async () => {
      metadata[SystemMetadataKey.FrameleafCloudBackup] = claim({ escrow: { storedAt: '2026-09-26T00:00:00.000Z' } });
      await expect(sut.getStatus()).resolves.toMatchObject({ escrow: { stored: true, outdated: false } });

      keys.read.mockResolvedValue(
        JSON.stringify({ ...JSON.parse(keyFileOf()), client: rotateClientBackupKeys(clientRing, key) }),
      );
      await expect(sut.getStatus()).resolves.toMatchObject({ escrow: { stored: true, outdated: true } });
    });

    it('removes the copy from Frameleaf Cloud', async () => {
      metadata[SystemMetadataKey.FrameleafCloudBackup] = claim({ escrow: { storedAt: '2026-09-26T00:00:00.000Z' } });

      const status = await sut.removeEscrow(authStub.admin);

      expect(cloudBackup.deleteEscrow).toHaveBeenCalled();
      expect(cloudBackup.deleteRecoveryPackages).toHaveBeenCalled();
      expect(status.escrow).toMatchObject({ stored: false });
    });
  });

  describe('FL234 owner history and thumbnails', () => {
    const manifestKey = MANIFEST_KEY;
    const thumb = Buffer.from([255, 216, 255]);
    const thumbHash = createHash('sha256').update(thumb).digest('hex');
    const owner = authStub.user1.user.id;
    const dto = { manifestKey, limit: 10, offset: 0 };
    const kept = { key: manifestKey, status: 'complete', createdAt: new Date(), finishedAt: new Date() };
    const captured = () =>
      new Map([
        [
          'asset-1',
          {
            deletion: {
              ownerId: owner,
              deletedAt: new Date(),
              visibility: 'timeline',
              wasLocked: false,
              checksum: Buffer.from(SHA_A, 'hex'),
              checksumAlgorithm: 'sha256',
              evidenceVersion: 1,
              modernPrivacyEvidenceUnavailable: true,
            },
          },
        ],
      ]);
    const entry = (id: string) => ({
      owner: id,
      type: 'IMAGE',
      originalFileName: id === owner ? 'Own.jpg' : 'Secret.jpg',
      fileCreatedAt: '2026-09-01T00:00:00Z',
      fileModifiedAt: '2026-09-01T00:00:00Z',
      localDateTime: '2026-09-01T00:00:00Z',
      duration: null,
      details: EMPTY_DETAILS,
      files: [
        { role: 'original', path: '/private/path', sha256: SHA_A, size: 100, mtime: null },
        { role: 'thumbnail', path: '/private/thumb', sha256: thumbHash, size: thumb.length, mtime: null },
      ],
    });
    const refresh = () => vi.fn().mockResolvedValue(authStub.user1);
    /** The catalog of the backup this block keeps, and the stored pack that holds its thumbnail. */
    let backedUpCatalog: CloudBackupManifest;
    let thumbPack: string;
    /** The bucket's own read, before a spec makes one fail or watches it. */
    let readObject: typeof vault.get;
    const readsThumbnail = () => vi.mocked(vault.get).mock.calls.some(([objectKey]) => objectKey === thumbPack);
    beforeEach(async () => {
      metadata[SystemMetadataKey.FrameleafCloudBackup] = claim();
      metadata[SystemMetadataKey.SystemConfig] = enabledConfig();
      keys.read.mockResolvedValue(keyFileOf());
      index.listKeptManifests.mockResolvedValue([kept]);
      index.getOwnerHistoryState.mockResolvedValue(captured());
      backedUpCatalog = (await keep(
        {
          format: 'frameleaf-backup-manifest',
          version: 2,
          instanceId: INSTANCE_ID,
          createdAt: '2026-09-26T03:00:00Z',
          database: null,
          assets: { 'asset-1': entry(owner), 'foreign-1': entry('foreign') },
          profiles: {},
          albums: {},
          people: {},
        },
        { contents: { [thumbHash]: thumb } },
      )) as unknown as CloudBackupManifest;
      thumbPack = await packHolding(vault, MANIFEST_KEY.slice(MANIFEST_KEY.indexOf('s/')), 'files/private/thumb');
      readObject = vault.get.bind(vault);
      vi.spyOn(vault, 'get');
    });
    it('refuses forbidden metadata target before reading its original bytes', async () => {
      const folder = await mkdtemp(join(tmpdir(), 'owner-metadata-'));
      const target = join(folder, 'original.jpg');
      try {
        await writeFile(target, 'a');
        mocks.crypto.hashFile.mockResolvedValue(Buffer.from(SHA_A, 'hex'));
        index.withOwnerRestore = vi.fn().mockRejectedValue(new Error('current target forbidden'));
        await expect(
          sut['restoreOwnerLibrary'](
            operationOf() as MediaOperation,
            'claim',
            {} as CloudBackupManifest,
            { owner: { ownerId: owner, sessionId: 'session' }, assetIds: ['asset-1'] } as CloudBackupRestoreSnapshot,
            [{ assetId: 'asset-1', role: 'original', inPlace: true, target, sha256: SHA_A } as never],
            emptyRestoreResult(),
          ),
        ).rejects.toThrow('current target forbidden');
        expect(index.withOwnerRestore).toHaveBeenCalledOnce();
        expect(mocks.crypto.hashFile).not.toHaveBeenCalled();
      } finally {
        await rm(folder, { recursive: true, force: true });
      }
    });

    it('keeps a failed owner restore filename out of the public durable operation error', async () => {
      operations.fail.mockResolvedValue('failed');
      const operation = {
        id: 'owner-operation',
        kind: MediaOperationKind.CloudRestore,
        snapshot: { owner: { ownerId: owner } },
      } as unknown as MediaOperation;
      await sut['failTask'](
        operation,
        'claim',
        new Error('write failed /data/library/Locked-secret-name.jpg'),
        'Restore from cloud backup',
      );
      expect(operations.fail).toHaveBeenCalledWith(
        'owner-operation',
        'claim',
        expect.objectContaining({
          error:
            'The owner backup restore stopped. Already restored work is retained; check access and backup availability.',
          errorCode: 'cloud_restore_failed',
        }),
      );
    });

    it('tells a failed restore apart by whose and what it is, so another one working says nothing about it (FL-2491)', async () => {
      operations.fail.mockResolvedValue('failed');
      const keyOf = async (snapshot: Record<string, unknown>) => {
        mocks.event.emit.mockClear();
        const operation = operationOf({ kind: MediaOperationKind.CloudRestore, snapshot });
        await sut['failTask'](operation, 'claim', new Error('no answer'), 'Restore from cloud backup');
        const [, notice] = mocks.event.emit.mock.calls.find(([name]) => name === 'AdminNotify')!;
        return (notice as { dedupeKey: string }).dedupeKey;
      };
      const own = { owner: { ownerId: owner }, scope: 'asset', assetIds: ['a', 'b'] };
      const keys = [
        await keyOf(own),
        await keyOf({ ...own, owner: { ownerId: 'somebody-else' } }),
        await keyOf({ ...own, owner: undefined }),
        await keyOf({ ...own, assetIds: ['a'] }),
      ];
      expect(new Set(keys).size).toBe(4);
      expect(new Set(keys.map((key) => key.length)).size).toBe(1);
      // the same thing again, from a newer backup
      expect(await keyOf({ ...own, assetIds: ['b', 'a'], manifestKey: 'newer' })).toBe(keys[0]);
    });

    it('tells an owner the restore needs more free space, and does not retry it (FL-2029)', async () => {
      operations.fail.mockResolvedValue('failed');
      const operation = {
        id: 'owner-operation',
        kind: MediaOperationKind.CloudRestore,
        snapshot: { owner: { ownerId: owner } },
      } as unknown as MediaOperation;
      const message = 'More free space is needed for this restore: it needs 2.0 GiB and 1.0 GiB is free.';
      await sut['failTask'](operation, 'claim', new RestoreSpaceError(message), 'Restore from cloud backup');
      expect(operations.fail).toHaveBeenCalledWith(
        'owner-operation',
        'claim',
        expect.objectContaining({ error: message }),
        expect.objectContaining({ retry: false }),
      );
    });

    it('queues only own bounded restore with a credentials-free immutable snapshot and allowlisted response', async () => {
      const elevated = { ...authStub.user1, session: { id: 'owner-session', hasElevatedPermission: true } };
      index.getOwnerRestoreIdentities.mockResolvedValue({});
      index.getAssetDetails.mockResolvedValue(new Map());
      const response = await sut.startOwnerRestore(
        elevated,
        { manifestKey, assetIds: ['asset-1'] },
        vi.fn().mockResolvedValue(elevated),
      );
      expect(Object.keys(response).sort()).toEqual(['operationId', 'status']);
      expect(operations.createExclusive).toHaveBeenCalledWith(
        expect.objectContaining({
          ownerId: owner,
          settings: {},
          snapshot: expect.objectContaining({
            scope: 'asset',
            assetIds: ['asset-1'],
            owner: expect.objectContaining({ ownerId: owner, sessionId: 'owner-session' }),
          }),
        }),
        DatabaseLock.FrameleafCloudBackup,
        { alsoKinds: [MediaOperationKind.CloudBackup] },
      );
      expect(JSON.stringify(operations.createExclusive.mock.calls[0][0].snapshot)).not.toMatch(
        /token|password|bucketKey/i,
      );
    });
    it('refuses related album metadata changed after the immutable owner restore was submitted', async () => {
      const elevated = { ...authStub.user1, session: { id: 'owner-session', hasElevatedPermission: true } };
      index.getOwnerRestoreIdentities.mockResolvedValue({});
      index.getAssetDetails.mockResolvedValue(new Map());
      const backedUp = structuredClone(backedUpCatalog);
      backedUp.assets['asset-1'].details!.albums = [{ id: 'own-album', name: 'Original name' }];
      backedUp.albums['own-album'] = {
        name: 'Original name',
        description: '',
        ownerId: owner,
        coverAssetId: null,
        order: 'asc',
        sharedUsers: [],
      };
      await keep(backedUp, { contents: { [thumbHash]: thumb } });
      await sut.startOwnerRestore(
        elevated,
        { manifestKey, assetIds: ['asset-1'] },
        vi.fn().mockResolvedValue(elevated),
      );
      const snapshot = operations.createExclusive.mock.calls[0][0].snapshot as unknown as CloudBackupRestoreSnapshot;
      backedUp.albums['own-album'].name = 'Changed after submission';
      await expect(sut['checkOwnerRestoreItems'](elevated, backedUp, snapshot, true)).rejects.toThrow(
        'Backup item unavailable',
      );
    });

    it('refuses current external originals before creating an apparently supported owner restore', async () => {
      const elevated = { ...authStub.user1, session: { id: 'owner-session', hasElevatedPermission: true } };
      index.getOwnerRestoreIdentities.mockResolvedValue({
        'asset-1': {
          ownerId: owner,
          originalPath: '/external/Own.jpg',
          checksum: SHA_A,
          checksumAlgorithm: 'sha256',
          isExternal: true,
        },
      });
      index.getAssetDetails.mockResolvedValue(new Map());
      await expect(
        sut.startOwnerRestore(elevated, { manifestKey, assetIds: ['asset-1'] }, vi.fn().mockResolvedValue(elevated)),
      ).rejects.toThrow('external destination');
      expect(operations.createExclusive).not.toHaveBeenCalled();
    });

    it('refuses duplicate and oversized owner selections before reading private backup metadata', async () => {
      for (const assetIds of [['asset-1', 'asset-1'], Array.from({ length: 101 }, (_, index) => `asset-${index}`)]) {
        await expect(sut.startOwnerRestore(authStub.user1, { manifestKey, assetIds }, refresh())).rejects.toThrow(
          'distinct',
        );
      }
      expect(store.store).not.toHaveBeenCalled();
      expect(vault.get).not.toHaveBeenCalled();
      expect(operations.createExclusive).not.toHaveBeenCalled();
    });

    it('refuses foreign selection, relocked session and unloaded key before queueing owner restore', async () => {
      const elevated = { ...authStub.user1, session: { id: 'owner-session', hasElevatedPermission: true } };
      index.getOwnerRestoreIdentities.mockResolvedValue({});
      index.getAssetDetails.mockResolvedValue(new Map());
      await expect(
        sut.startOwnerRestore(elevated, { manifestKey, assetIds: ['foreign-1'] }, vi.fn().mockResolvedValue(elevated)),
      ).rejects.toThrow('Backup item unavailable');
      await expect(sut.startOwnerRestore(elevated, { manifestKey, assetIds: ['asset-1'] }, refresh())).rejects.toThrow(
        'PIN',
      );
      keys.read.mockResolvedValue(null);
      await expect(
        sut.startOwnerRestore(elevated, { manifestKey, assetIds: ['asset-1'] }, vi.fn().mockResolvedValue(elevated)),
      ).rejects.toThrow('backup key file is missing');
      expect(operations.createExclusive).not.toHaveBeenCalled();
    });

    it('projects only own history and owner-scoped discovery with no paths/global owners', async () => {
      const result = await sut.listOwnerHistory(authStub.user1, dto, refresh());
      expect(result.total).toBe(1);
      expect(JSON.stringify(result)).not.toMatch(/Secret|private|foreign|ownerName|bucket/);
      expect(index.getOwnerNames).not.toHaveBeenCalled();
      expect(await sut.listOwnerBackups(authStub.user1, { limit: 1, offset: 0 }, refresh())).toMatchObject({
        backups: [{ manifestKey }],
        nextOffset: null,
      });
    });
    it('lists backups without downloading a manifest that holds none of the owner’s restorable items', async () => {
      index.getOwnerBackupCandidates.mockResolvedValue(new Set());
      expect(await sut.listOwnerBackups(authStub.user1, { limit: 1, offset: 0 }, refresh())).toEqual({
        backups: [],
        nextOffset: null,
      });
      expect(store.store).not.toHaveBeenCalled();
      expect(vault.get).not.toHaveBeenCalled();
      expect(index.getOwnerBackupCandidates).toHaveBeenCalledWith(expect.any(String), authStub.user1.user.id);
    });
    it('refuses revoked normal auth, shared links, changed owner, relock and pruned cached manifest', async () => {
      const revoked = refresh().mockRejectedValueOnce(new Error('revoked'));
      await expect(sut.listOwnerHistory(authStub.user1, dto, revoked)).rejects.toThrow('revoked');
      await expect(
        sut.listOwnerHistory(authStub.user1, dto, vi.fn().mockResolvedValue(authStub.adminSharedLink)),
      ).rejects.toThrow('Owner backup access');
      index.getOwnerHistoryState.mockResolvedValue(new Map([['asset-1', { ownerId: 'foreign', allowed: false }]]));
      expect((await sut.listOwnerHistory(authStub.user1, dto, refresh())).total).toBe(0);
      index.listKeptManifests.mockResolvedValue([]);
      await expect(sut.listOwnerHistory(authStub.user1, dto, refresh())).rejects.toThrow('not one of the kept backups');
    });
    it('rechecks privacy after thumbnail I/O and never returns stale authorized bytes', async () => {
      // read through the backup engine, checked against the size and SHA-256 its catalog records
      await expect(sut.readOwnerThumbnail(authStub.user1, 'asset-1', manifestKey, refresh())).resolves.toEqual(thumb);

      vi.mocked(vault.get).mockClear();
      vi.mocked(vault.get).mockImplementation((objectKey, range) => {
        if (objectKey === thumbPack) {
          index.getOwnerHistoryState.mockResolvedValue(new Map([['asset-1', { ownerId: owner, allowed: false }]]));
        }
        return readObject(objectKey, range);
      });
      await expect(sut.readOwnerThumbnail(authStub.user1, 'asset-1', manifestKey, refresh())).rejects.toThrow(
        'Backup preview unavailable',
      );
      expect(readsThumbnail()).toBe(true);
    });
    it('does not read foreign/missing thumbnails or disclose provider errors and requires a loaded key', async () => {
      await expect(sut.readOwnerThumbnail(authStub.user1, 'foreign-1', manifestKey, refresh())).rejects.toThrow(
        'Backup preview unavailable',
      );
      expect(readsThumbnail()).toBe(false);
      vi.mocked(vault.get).mockImplementation((objectKey, range) =>
        objectKey === thumbPack ? Promise.reject(new Error('/private/provider-key')) : readObject(objectKey, range),
      );
      const refused = sut.readOwnerThumbnail(authStub.user1, 'asset-1', manifestKey, refresh());
      await expect(refused).rejects.toThrow('Backup preview unavailable');
      await expect(refused).rejects.not.toThrow('/private/provider-key');
      keys.read.mockResolvedValue(null);
      await expect(sut.listOwnerHistory(authStub.user1, dto, refresh())).rejects.toThrow('backup key file is missing');
    });
  });

  describe('restore (FL-164)', () => {
    const manifestKey = MANIFEST_KEY;
    const kept = {
      key: manifestKey,
      status: 'complete',
      databaseKey: dumpKey,
      createdAt: new Date('2026-09-26T03:00:00.000Z'),
      finishedAt: null,
      assetCount: 1,
      fileCount: 1,
      bytes: 100,
    };
    const manifestBody = {
      format: 'frameleaf-backup-manifest',
      version: 1,
      instanceId: INSTANCE_ID,
      createdAt: '2026-09-26T03:00:00.000Z',
      database: { key: dumpKey, sha256: SHA_DUMP, size: 50 },
      assets: {
        'asset-1': {
          owner: 'owner-1',
          files: [{ role: 'original', path: `${MEDIA.root}/library/IMG_1.jpg`, sha256: SHA_A, size: 100, mtime: null }],
        },
      },
      profiles: {},
    };
    const restoreOperation = (scope: string, assetIds: string[] | null = null) =>
      operationOf({
        id: 'restore-1',
        kind: MediaOperationKind.CloudRestore,
        snapshot: { version: 1, bucketRef: ref, keyFingerprint: fingerprint, manifestKey, scope, assetIds },
      });

    beforeEach(async () => {
      vi.mocked(link).mockResolvedValue(undefined);
      // FL-1347: a restore places each file with `retainFile`; on these mostly pretend files, its link stands for it
      vi.mocked(retainFile).mockImplementation((from, to) => link(from, to));
      metadata[SystemMetadataKey.FrameleafCloudBackup] = claim();
      metadata[SystemMetadataKey.SystemConfig] = enabledConfig();
      keys.read.mockResolvedValue(keyFileOf());
      index.listKeptManifests.mockResolvedValue([kept]);
      // FL-1676: a real backup in the bucket, read through the engine onto real folders
      await keep(manifestBody);
      mocks.storage.mkdirSync.mockImplementation((path: string) => void mkdirSync(path, { recursive: true }));
      mocks.storage.checkFileExists.mockImplementation((path: string) =>
        stat(path)
          .then(() => true)
          .catch(() => false),
      );
      mocks.storage.unlink.mockImplementation((path: string) => rm(path, { force: true }));
    });

    afterEach(async () => {
      vi.mocked(link).mockReset();
      const { retainFile: actual } = await vi.importActual<typeof import('src/utils/media-health-roots.js')>(
        'src/utils/media-health-roots.js',
      );
      vi.mocked(retainFile).mockImplementation(actual);
    });

    it('queues a restore under the bucket lock, named without the item, only from a kept backup', async () => {
      await expect(
        sut.startRestore(authStub.admin, { manifestKey: 'm/20250101T030000Z.json.gz', scope: 'files' }),
      ).rejects.toBeInstanceOf(NotFoundException);
      await expect(
        sut.startRestore(authStub.admin, { manifestKey, scope: 'asset', assetIds: [] }),
      ).rejects.toBeInstanceOf(BadRequestException);

      await sut.startRestore(authStub.admin, {
        manifestKey,
        scope: 'asset',
        assetIds: ['8c5c3a24-2f65-4a8e-b3d4-3f1c3cb0c3e1'],
      });

      expect(operations.createExclusive).toHaveBeenCalledWith(
        expect.objectContaining({
          kind: MediaOperationKind.CloudRestore,
          label: 'Restore an item from cloud backup',
          snapshot: expect.objectContaining({ manifestKey, scope: 'asset' }),
        }),
        DatabaseLock.FrameleafCloudBackup,
        { alsoKinds: [MediaOperationKind.CloudBackup] },
      );
    });

    it('is refused while a backup operation holds the bucket', async () => {
      operations.createExclusive.mockResolvedValue({ active: { id: RUN_1, ownerId: 'admin', fingerprint: null } });

      await expect(sut.startRestore(authStub.admin, { manifestKey, scope: 'database' })).rejects.toBeInstanceOf(
        ConflictException,
      );
    });

    it('restores files into the restore folder as a cloud_restore operation, each checked by its hash', async () => {
      await sut.run(restoreOperation('files'), 'claim-1');

      // read out of the backup beside the target, then published exclusively after its size and hash match
      expect(link).toHaveBeenCalledWith(
        expect.stringMatching(/frameleaf\/restore\/restore-1\/asset-1\/\.cloud-restore-[\da-f-]+\.tmp$/),
        expect.stringMatching(/frameleaf\/restore\/restore-1\/asset-1\/original-IMG_1\.jpg$/),
      );
      expect(operations.complete).toHaveBeenCalledWith(
        'restore-1',
        'claim-1',
        { resultAssetId: null },
        undefined,
        true,
      );
      expect(metadata[SystemMetadataKey.FrameleafCloudBackup]).toMatchObject({
        lastRestore: { operationId: 'restore-1', scope: 'files', status: 'completed', files: 1 },
      });
      expect(mocks.event.emit).toHaveBeenCalledWith('AdminNoticeSettled', {
        dedupeKeys: [expect.stringMatching(/^cloud-backup:restore:[\da-f]{32}$/)],
      });
    });

    describe('by folder and version (FL-1677)', () => {
      const SECOND_KEY = `r/v1/${INSTANCE_ID}/s/000000000002-${'0'.repeat(28)}a002`;
      beforeEach(() => {
        index.getLibraryState.mockResolvedValue(new Map());
      });

      it('lists one folder of a backup with each file’s size, and refuses a folder it never held', async () => {
        const listing = await sut.browse({ manifestKey, path: `${MEDIA.root}/library` });
        expect(listing).toEqual({
          path: `${MEDIA.root}/library`,
          total: 1,
          entries: [{ name: 'IMG_1.jpg', type: 'file', size: 1, files: 1, modifiedAt: expect.any(String) }],
          hiddenLocked: 0,
        });
        const top = await sut.browse({ manifestKey, path: '/' });
        expect(top.entries).toEqual([expect.objectContaining({ type: 'folder', size: 1, files: 1 })]);
        await expect(sut.browse({ manifestKey, path: `${MEDIA.root}/nowhere` })).rejects.toBeInstanceOf(
          NotFoundException,
        );
      });

      it('never names a Locked item’s file, and refuses its earlier versions', async () => {
        // Locked in the library now
        index.getLibraryState.mockResolvedValue(new Map([['asset-1', { locked: true, status: 'active' }]]));
        await expect(sut.browse({ manifestKey, path: `${MEDIA.root}/library` })).resolves.toMatchObject({
          total: 0,
          entries: [],
          hiddenLocked: 1,
        });
        await expect(sut.getFileVersions({ path: `${MEDIA.root}/library/IMG_1.jpg` })).rejects.toBeInstanceOf(
          ForbiddenException,
        );
      });

      it('lists each different copy of a file across the kept backups, newest first', async () => {
        await keep(manifestBody, { name: SECOND_KEY, append: true, contents: { [SHA_A]: 'changed' } });
        index.listKeptManifests.mockResolvedValue([
          { ...kept, key: SECOND_KEY, createdAt: new Date('2026-09-27T03:00:00.000Z') },
          kept,
        ]);
        const { versions } = await sut.getFileVersions({ path: `${MEDIA.root}/library/IMG_1.jpg` });
        expect(versions.map(({ manifestKey: key, size }) => [key, size])).toEqual([
          [SECOND_KEY, 7],
          [manifestKey, 1],
        ]);
      });

      it('queues chosen files and folders, on their own, back where they were or under another folder', async () => {
        const paths = [`${MEDIA.root}/library`];
        await expect(
          sut.startRestore(authStub.admin, { manifestKey, scope: 'files', paths, assetIds: [randomUUID()] }),
        ).rejects.toBeInstanceOf(BadRequestException);
        await expect(
          sut.startRestore(authStub.admin, { manifestKey, scope: 'asset', paths, assetIds: [randomUUID()] }),
        ).rejects.toBeInstanceOf(BadRequestException);
        await expect(
          sut.startRestore(authStub.admin, { manifestKey, scope: 'files', folder: '/mnt/elsewhere' }),
        ).rejects.toBeInstanceOf(BadRequestException);
        await sut.startRestore(authStub.admin, { manifestKey, scope: 'files', paths, folder: '/mnt/elsewhere' });
        expect(operations.createExclusive).toHaveBeenLastCalledWith(
          expect.objectContaining({
            snapshot: expect.objectContaining({ scope: 'files', assetIds: null, paths, folder: '/mnt/elsewhere' }),
          }),
          DatabaseLock.FrameleafCloudBackup,
          { alsoKinds: [MediaOperationKind.CloudBackup] },
        );
      });

      it('puts a chosen folder’s files back where they were', async () => {
        await sut.run(
          operationOf({
            id: 'restore-1',
            kind: MediaOperationKind.CloudRestore,
            snapshot: {
              version: 1,
              bucketRef: ref,
              keyFingerprint: fingerprint,
              manifestKey,
              scope: 'files',
              assetIds: null,
              paths: [`${MEDIA.root}/library`],
              folder: null,
            },
          }),
          'claim-1',
        );
        expect(link).toHaveBeenCalledWith(
          expect.stringMatching(/\/library\/\.cloud-restore-[\da-f-]+\.tmp$/),
          `${MEDIA.root}/library/IMG_1.jpg`,
        );
        expect(operations.complete).toHaveBeenCalledWith(
          'restore-1',
          'claim-1',
          { resultAssetId: null },
          undefined,
          true,
        );
      });
    });

    it('single-item restore into a server whose key file doesn’t open the item reports "encrypted with an older key" instead of failing silently', async () => {
      const OWNER = '00000000-0000-4000-8000-000000000001';
      const previous = StorageCore.getMediaLocation();
      const media = await mkdtemp(join(tmpdir(), 'cloud-restore-older-key-'));
      try {
        StorageCore.setMediaLocation(media);
        // the person turned encryption off and on again: today's key file is a new key pair
        const older = generateLockedKeyPair();
        const current = generateLockedKeyPair();
        await mkdir(join(media, 'locked-keys'), { mode: 0o700 });
        await writeFile(
          join(media, 'locked-keys', `${OWNER}.json`),
          JSON.stringify({
            format: 'frameleaf-locked-key/1',
            userId: OWNER,
            publicKey: current.publicKey.toString('base64'),
            mode: 'pin',
            wraps: [],
          }),
          { mode: 0o600 },
        );
        const plain = join(media, 'plain.jpg');
        const sealed = join(media, 'sealed.jpg');
        await writeFile(plain, 'the photo');
        await encryptLockedFile(plain, sealed, [{ publicKey: older.publicKey }], {
          assetId: 'asset-1',
          kind: 'original',
          originalFileName: 'IMG_1.jpg',
          mime: 'image/jpeg',
        });
        const target = join(media, 'library', OWNER, 'IMG_1.jpg');
        await mkdir(join(media, 'library', OWNER), { recursive: true });
        await keep({
          format: 'frameleaf-backup-manifest',
          version: 1,
          instanceId: INSTANCE_ID,
          createdAt: '2026-09-26T03:00:00.000Z',
          database: null,
          assets: {
            'asset-1': {
              owner: OWNER,
              files: [{ role: 'original', path: target, sha256: SHA_A, size: 100, mtime: null }],
            },
          },
          profiles: {},
        });
        // the verified download is published at the target: the backed-up ciphertext lands there
        vi.mocked(link).mockImplementation((_staged, to) => copyFileOf(sealed, String(to)));

        await sut.run(restoreOperation('asset', ['asset-1']), 'claim-1');

        expect(await isLockedFile(target)).toBe(true);
        expect(operations.complete).toHaveBeenCalled();
        expect(metadata[SystemMetadataKey.FrameleafCloudBackup]).toMatchObject({
          lastRestore: { scope: 'asset', status: 'completed', files: 1, encryptedWithOlderKey: 1 },
        });
        expect(mocks.logger.warn).toHaveBeenCalledWith(expect.stringContaining('encrypted with an older key'));
      } finally {
        StorageCore.setMediaLocation(previous);
        await rm(media, { recursive: true, force: true });
      }
    });

    describe('Locked key files in a library restore (FL-721)', () => {
      const OWNER = '00000000-0000-4000-8000-000000000001';
      const backedUp =
        '{"format":"frameleaf-locked-key/1","userId":"00000000-0000-4000-8000-000000000001","publicKey":"b2xk","mode":"advanced","encrypting":false,"wraps":[{"kind":"passphrase"},{"kind":"recovery"}],"createdAt":"2026-09-01T00:00:00.000Z","updatedAt":"2026-09-02T00:00:00.000Z"}';
      let media: string;
      let previous: string;
      let livePath: string;

      beforeEach(async () => {
        previous = StorageCore.getMediaLocation();
        media = await mkdtemp(join(tmpdir(), 'cloud-restore-keys-'));
        StorageCore.setMediaLocation(media);
        livePath = join(media, 'locked-keys', `${OWNER}.json`);
        const keySha = hex(backedUp);
        await keep(
          {
            format: 'frameleaf-backup-manifest',
            version: 1,
            instanceId: INSTANCE_ID,
            createdAt: '2026-09-26T03:00:00.000Z',
            database: { key: dumpKey, sha256: SHA_DUMP, size: 50 },
            assets: {},
            profiles: {},
            lockedKeys: {
              [OWNER]: {
                role: 'locked-key',
                path: '/old/locked-keys/k.json',
                sha256: keySha,
                size: backedUp.length,
                mtime: null,
              },
            },
          },
          { contents: { [keySha]: backedUp } },
        );
        // the verified download is published at its target: the backed-up key file lands there
        vi.mocked(link).mockImplementation((staged, to) =>
          String(to).endsWith('.json') ? copyFileOf(String(staged), String(to)) : Promise.resolve(),
        );
        mocks.lockedEncryption.get.mockResolvedValue(undefined);
        mocks.lockedEncryption.create.mockResolvedValue({} as never);
        // what is on disk, and what it holds, for the key files only (the rest stays mocked)
        mocks.storage.checkFileExists.mockImplementation((path: string) =>
          stat(path)
            .then(() => true)
            .catch(() => false),
        );
        mocks.crypto.hashFile.mockImplementation(async (path: string | Buffer) =>
          String(path).endsWith('.json') || String(path).includes('.cloud-restore-')
            ? createHash('sha256')
                .update(await readFile(String(path)))
                .digest()
            : Buffer.from(hex(String(path).includes('dump') ? 'dump' : String(path)), 'hex'),
        );
      });

      afterEach(async () => {
        StorageCore.setMediaLocation(previous);
        await rm(media, { recursive: true, force: true });
      });

      it('with no live key file, makes the backed-up one live, matches its row and drops any loaded key', async () => {
        await sut.run(restoreOperation('library'), 'claim-1');

        expect(await readFile(livePath, 'utf8')).toBe(backedUp);
        expect(mocks.lockedEncryption.create).toHaveBeenCalledWith(
          expect.objectContaining({ userId: OWNER, mode: 'advanced', status: 'on' }),
        );
        expect(mocks.websocket.serverSend).toHaveBeenCalledWith('LockedKeyChanged', { userId: OWNER });
        expect(metadata[SystemMetadataKey.FrameleafCloudBackup]).toMatchObject({
          lastRestore: { scope: 'library', status: 'completed' },
        });
        expect(metadata[SystemMetadataKey.FrameleafCloudBackup]).not.toMatchObject({
          lastRestore: { lockedKeysKept: expect.anything() },
        });
      });

      it('keeps a live key file, puts the backed-up one in the replaced folder and says so', async () => {
        const live =
          '{"format":"frameleaf-locked-key/1","userId":"00000000-0000-4000-8000-000000000001","publicKey":"bmV3"}';
        await mkdir(join(media, 'locked-keys'), { mode: 0o700 });
        await writeFile(livePath, live, { mode: 0o600 });

        await sut.run(restoreOperation('library'), 'claim-1');

        expect(await readFile(livePath, 'utf8')).toBe(live);
        const kept = join(media, 'frameleaf', 'restore', 'replaced', 'restore-1', 'locked-keys', `${OWNER}.json`);
        expect(await readFile(kept, 'utf8')).toBe(backedUp);
        expect((await stat(kept)).mode & 0o777).toBe(0o600);
        expect(mocks.lockedEncryption.create).not.toHaveBeenCalled();
        expect(mocks.websocket.serverSend).not.toHaveBeenCalledWith('LockedKeyChanged', expect.anything());
        expect(metadata[SystemMetadataKey.FrameleafCloudBackup]).toMatchObject({
          lastRestore: { scope: 'library', status: 'completed', lockedKeysKept: 1 },
        });
      });
    });

    it('records a restore cancelled at its end as cancelled, never as completed', async () => {
      operations.setBulkResult.mockResolvedValue({ ...running, cancelRequestedAt: new Date() });

      await sut.run(restoreOperation('asset', ['asset-1']), 'claim-1');

      expect(operations.acknowledgeCancel).toHaveBeenCalledWith('restore-1', 'claim-1', { released: false });
      expect(operations.complete).not.toHaveBeenCalled();
      expect(mocks.job.queueAll).not.toHaveBeenCalled();
      expect(metadata[SystemMetadataKey.FrameleafCloudBackup]).toMatchObject({ lastRestore: { status: 'cancelled' } });
    });

    it('stops with a report when an object does not match its checksum', async () => {
      // the pack that holds the photo was changed in storage
      const name = MANIFEST_KEY.slice(MANIFEST_KEY.indexOf('/s/') + 1);
      const pack = await packHolding(vault, name, treeKey(fileTreePath(`${MEDIA.root}/library/IMG_1.jpg`)), clientRing);
      const body = vault.objects.get(pack)!;
      body[5] ^= 0xff;

      await sut.run(restoreOperation('files'), 'claim-1');

      expect(operations.fail).toHaveBeenCalledWith(
        'restore-1',
        'claim-1',
        expect.objectContaining({ error: expect.stringContaining('does not match its checksum') }),
      );
      expect(operations.complete).not.toHaveBeenCalled();
      expect(metadata[SystemMetadataKey.FrameleafCloudBackup]).toMatchObject({ lastRestore: { status: 'failed' } });
    });

    it('restores on bare metal from the newest backup, with the bucket and the key alone', async () => {
      metadata = {};
      const lines: string[] = [];

      // FL-1676: the backups open with the recovery key file's backup keys, not the bucket key alone
      const result = await sut.restoreFromBucket(
        { s3, key: keyFileOf(), scope: 'files', restoreDatabase: false },
        (line) => {
          lines.push(line);
        },
      );

      expect(store.readMarker).toHaveBeenCalledWith(expect.objectContaining({ bucket: s3.bucket }), fingerprint);
      expect(result).toMatchObject({ manifestKey, files: 1, databaseRestored: false });
      expect(lines.join('\n')).not.toContain(key.toString('base64'));
      expect(loadBackupWorkerIdentity).not.toHaveBeenCalled();
    });

    it('refuses a cached manifest after it stops being kept', async () => {
      await sut.listManifestItems({ manifestKey });
      index.listKeptManifests.mockResolvedValue([]);
      await expect(sut.listManifestItems({ manifestKey })).rejects.toThrow('not one of the kept backups');
    });

    it('lists the items a backup holds with whether each is still in the library', async () => {
      index.getLibraryState.mockResolvedValue(new Map());

      const found = await sut.listManifestItems({ manifestKey, query: 'img', filter: 'deleted' });

      expect(found).toEqual({
        manifestKey,
        total: 1,
        items: [
          expect.objectContaining({
            assetId: 'asset-1',
            name: 'IMG_1.jpg',
            state: 'deleted',
            // the bytes the backup holds for it (the spec's file is one byte)
            bytes: 1,
            hasDetails: false,
          }),
        ],
      });
    });

    it('brings details back only for an item or an album', async () => {
      await expect(
        sut.startRestore(authStub.admin, { manifestKey, scope: 'files', details: 'fill' }),
      ).rejects.toBeInstanceOf(BadRequestException);
      await expect(sut.startRestore(authStub.admin, { manifestKey, scope: 'album' })).rejects.toBeInstanceOf(
        BadRequestException,
      );
    });

    describe('albums and details (manifest v2)', () => {
      const record = {
        type: 'IMAGE',
        originalFileName: 'IMG_1.jpg',
        fileCreatedAt: '2026-08-14T07:12:00.000Z',
        fileModifiedAt: '2026-08-14T07:12:00.000Z',
        localDateTime: '2026-08-14T09:12:00.000Z',
        duration: null,
      };
      const detailsOf = (stack: { id: string; isPrimary: boolean } | null = null) => ({
        isFavorite: true,
        visibility: 'timeline',
        rating: 5,
        description: 'Lake',
        dateTimeOriginal: null,
        timeZone: null,
        latitude: null,
        longitude: null,
        tags: [],
        albums: [{ id: ALBUM_ID, name: 'Lake house' }],
        faces: [],
        stack,
        edits: [],
      });
      const album = {
        name: 'Lake house',
        description: '',
        ownerId: 'owner-1',
        coverAssetId: 'asset-1',
        order: 'desc',
        sharedUsers: [],
      };
      const v2Body = {
        format: 'frameleaf-backup-manifest',
        version: 2,
        instanceId: INSTANCE_ID,
        createdAt: '2026-09-26T03:00:00.000Z',
        database: null,
        assets: {
          'asset-1': {
            owner: 'owner-1',
            files: [
              { role: 'original', path: `${MEDIA.root}/library/IMG_1.jpg`, sha256: SHA_A, size: 100, mtime: null },
              {
                role: 'sidecar',
                path: `${MEDIA.root}/library/IMG_1.jpg.xmp`,
                sha256: SHA_SIDECAR,
                size: 5,
                mtime: null,
              },
            ],
            ...record,
            details: detailsOf({ id: 'stack-1', isPrimary: true }),
          },
          'asset-2': {
            owner: 'owner-1',
            files: [
              { role: 'original', path: `${MEDIA.root}/library/IMG_2.jpg`, sha256: SHA_B, size: 100, mtime: null },
            ],
            ...record,
            originalFileName: 'IMG_2.jpg',
            details: detailsOf(),
          },
          'asset-3': {
            owner: 'owner-1',
            files: [
              { role: 'original', path: `${MEDIA.root}/library/IMG_3.jpg`, sha256: SHA_C, size: 100, mtime: null },
            ],
            ...record,
            details: { ...detailsOf(), albums: [] },
          },
        },
        profiles: {},
        albums: { [ALBUM_ID]: album },
        people: {},
      };
      const libraryAsset = {
        status: 'active',
        ownerId: 'owner-1',
        originalPath: `${MEDIA.root}/library/IMG_2.jpg`,
        isExternal: false,
        locked: false,
      };

      beforeEach(async () => {
        await keep(v2Body);
      });

      it('never names or finds by name a deleted item the backup recorded as Locked', async () => {
        const body = structuredClone(v2Body);
        body.assets['asset-2'].details.visibility = 'locked';
        await keep(body);
        index.getLibraryState.mockResolvedValue(new Map());

        const listed = await sut.listManifestItems({ manifestKey });
        expect(listed.items.find(({ assetId }) => assetId === 'asset-2')).toMatchObject({ name: '', locked: true });
        await expect(sut.listManifestItems({ manifestKey, query: 'img_2' })).resolves.toMatchObject({ total: 0 });
      });

      it('queues an album restore with the album’s items from the backup and how their details come back', async () => {
        await sut.startRestore(authStub.admin, { manifestKey, scope: 'album', albumId: ALBUM_ID, details: 'fill' });

        expect(operations.createExclusive).toHaveBeenCalledWith(
          expect.objectContaining({
            label: 'Restore an album from cloud backup',
            snapshot: expect.objectContaining({
              scope: 'album',
              albumId: ALBUM_ID,
              assetIds: ['asset-1', 'asset-2'],
              details: 'fill',
            }),
          }),
          DatabaseLock.FrameleafCloudBackup,
          { alsoKinds: [MediaOperationKind.CloudBackup] },
        );
        await expect(
          sut.startRestore(authStub.admin, {
            manifestKey,
            scope: 'album',
            albumId: '0f0d1e2c-3b4a-4c5d-8e6f-7a8b9c0d1e2f',
          }),
        ).rejects.toThrow('does not hold the album');
      });

      it('restores an album: its deleted items made again, the others’ details back, then the album', async () => {
        index.getLibraryState = vi
          .fn()
          .mockImplementation((ids: string[]) =>
            Promise.resolve(new Map(ids.includes('asset-2') ? [['asset-2', libraryAsset]] : [])),
          );
        const current = { record, details: { ...detailsOf(), isFavorite: false, albums: [] } };
        index.getAssetDetails.mockResolvedValue(new Map([['asset-2', current]]));
        const operation = operationOf({
          id: 'restore-1',
          kind: MediaOperationKind.CloudRestore,
          snapshot: {
            version: 1,
            bucketRef: ref,
            keyFingerprint: fingerprint,
            manifestKey,
            scope: 'album',
            assetIds: ['asset-1', 'asset-2'],
            albumId: ALBUM_ID,
            details: 'replace',
          },
        });

        await sut.run(operation, 'claim-1');

        expect(details.recreate).toHaveBeenCalledOnce();
        expect(details.recreate).toHaveBeenCalledWith(
          expect.objectContaining({
            assetId: 'asset-1',
            ownerId: 'owner-1',
            record,
            sha256: SHA_A,
            originalPath: `${MEDIA.root}/library/IMG_1.jpg`,
            sidecarPath: `${MEDIA.root}/library/IMG_1.jpg.xmp`,
          }),
        );
        expect(details.putBack).toHaveBeenCalledWith(
          expect.objectContaining({ assetId: 'asset-2', mode: 'replace', current: current.details }),
        );
        expect(details.restoreStacks).toHaveBeenCalledWith([
          { assetId: 'asset-1', ownerId: 'owner-1', stack: { id: 'stack-1', isPrimary: true } },
        ]);
        expect(details.restoreAlbum).toHaveBeenCalledWith({
          albumId: ALBUM_ID,
          album,
          memberIds: ['asset-1', 'asset-2'],
        });
        expect(operations.complete).toHaveBeenCalledWith(
          'restore-1',
          'claim-1',
          { resultAssetId: null },
          undefined,
          true,
        );
        expect(metadata[SystemMetadataKey.FrameleafCloudBackup]).toMatchObject({
          lastRestore: { scope: 'album', status: 'completed', recreated: 1, detailsRestored: 1 },
        });
      });

      it('keeps current details when asked, and gives a deleted item back as its owner’s copy of the same file', async () => {
        details.recreate.mockResolvedValue({ status: 'duplicate', assetId: 'asset-9' });
        const operation = operationOf({
          id: 'restore-1',
          kind: MediaOperationKind.CloudRestore,
          snapshot: {
            version: 1,
            bucketRef: ref,
            keyFingerprint: fingerprint,
            manifestKey,
            scope: 'album',
            assetIds: ['asset-1'],
            albumId: ALBUM_ID,
            details: 'keep',
          },
        });

        await sut.run(operation, 'claim-1');

        expect(details.putBack).not.toHaveBeenCalled();
        expect(details.restoreAlbum).toHaveBeenCalledWith(expect.objectContaining({ memberIds: ['asset-9'] }));
      });

      it('lists deleted albums and albums missing items, by name', async () => {
        index.getAlbumMembers.mockResolvedValue(new Map());
        index.getOwnerNames.mockResolvedValue(new Map([['owner-1', 'Taylor']]));

        await expect(sut.listManifestAlbums({ manifestKey })).resolves.toEqual({
          manifestKey,
          hasDetails: true,
          albums: [
            {
              albumId: ALBUM_ID,
              name: 'Lake house',
              ownerId: 'owner-1',
              ownerName: 'Taylor',
              items: 2,
              missing: 2,
              state: 'deleted',
            },
          ],
        });

        index.getAlbumMembers.mockResolvedValue(new Map([[ALBUM_ID, new Set(['asset-1'])]]));
        sut['manifestCache'] = undefined;
        await expect(sut.listManifestAlbums({ manifestKey })).resolves.toMatchObject({
          albums: [{ state: 'missing-items', missing: 1 }],
        });

        index.getAlbumMembers.mockResolvedValue(new Map([[ALBUM_ID, new Set(['asset-1', 'asset-2'])]]));
        sut['manifestCache'] = undefined;
        await expect(sut.listManifestAlbums({ manifestKey })).resolves.toMatchObject({ albums: [] });
      });
    });
  });

  describe('client recovery regressions', () => {
    let directory: string;
    let fixture: ReturnType<typeof recoveryFixture>;

    beforeEach(async () => {
      directory = await mkdtemp(join(tmpdir(), 'client-recovery-service-'));
      fixture = recoveryFixture();
      mocks.config.getEnv.mockReturnValue(
        mockEnvData({ frameleafCloud: { ...mockEnvData({}).frameleafCloud, identityDir: directory } }),
      );
      mocks.instanceIdentity.loadOrCreate.mockResolvedValue({ ...instance, instanceId: fixture.vaultId } as never);
      metadata[SystemMetadataKey.FrameleafCloudBackup] = claim({ instanceId: fixture.vaultId });
      metadata[SystemMetadataKey.SystemConfig] = enabledConfig();
      keys.read.mockResolvedValue(JSON.stringify(fixture.file));
      store.readMarker.mockResolvedValue({ instanceId: fixture.vaultId });
    });

    afterEach(async () => {
      await rm(directory, { recursive: true, force: true });
    });

    /**
     * FL-1676: the two backups the fixture's signed history names, stored as real backups at those names with
     * the fixture's own backup keys, and the history signed again for what storage answered for each.
     */
    const anchored = async () => {
      const keyring = { current: fixture.file.client.current, keys: fixture.file.client.keys };
      const receipts = [];
      for (const sequence of [1, 2]) {
        // the names the fixture's signed records give them
        const id = `${'0'.repeat(15)}${sequence}`;
        receipts.push(
          await storeTestBackup(vault, {
            vaultId: fixture.vaultId,
            sequence,
            snapshotId: id,
            keyring,
            files: {},
            catalog: {
              format: 'frameleaf-backup-manifest',
              version: 4,
              instanceId: fixture.vaultId,
              createdAt: '2026-10-11T00:00:00.000Z',
              database: null,
              assets: {},
              profiles: {},
              albums: {},
              people: {},
            },
          }),
        );
      }
      const first = fixture.snapshot(1, null, receipts[0].versionId!, receipts[0].ciphertextSha256);
      const second = fixture.snapshot(2, first.digest, receipts[1].versionId!, receipts[1].ciphertextSha256);
      const older = appendBackupSnapshot(null, first);
      return { first, second, older, history: appendBackupSnapshot(older, second) };
    };

    it.each(['byo-s3', 'managed'] as const)(
      'keeps the established %s anchor when an older kit is supplied to restore or export',
      async (target) => {
        const managed = managedGrantFixture('backup/grant-rotate-response.json');
        const source =
          target === 'managed'
            ? { ...s3, endpoint: managed.endpoint, region: managed.region, bucket: managed.bucket }
            : s3;
        const binding = target === 'managed' ? managedStorageRef(managed.storageId) : ref;
        metadata[SystemMetadataKey.FrameleafCloudBackup] = claim({
          target,
          bucketRef: binding,
          instanceId: fixture.vaultId,
          endpoint: source.endpoint,
          bucket: source.bucket,
          ...(target === 'managed' && {
            region: managed.region,
            managed: {
              storageId: managed.storageId,
              location: managed.location,
              readOnly: false,
              readOnlyReason: null,
              quotaBytes: managed.quotaBytes,
              checkedAt: '2026-10-11T00:00:00.000Z',
            },
          }),
        });
        if (target === 'managed') {
          const cloudUrl = 'https://cloud.frameleaf.test';
          mocks.config.getEnv.mockReturnValue(
            mockEnvData({
              frameleafCloud: {
                ...mockEnvData({}).frameleafCloud,
                identityDir: directory,
                url: cloudUrl,
              },
            }),
          );
          metadata[SystemMetadataKey.FrameleafCloudLink] = { status: 'linked', cloudUrl, instanceId: fixture.vaultId };
          mocks.frameleafCloud.discovery.mockResolvedValue({ api: 'https://api.frameleaf.test' } as never);
          mocks.frameleafCloud.accessToken.mockResolvedValue({ accessToken: 'token' } as never);
          cloudBackup.rotate.mockResolvedValue({
            ...managed,
            capability: { ...managed.capability, operation: 'restore' },
          });
        }
        const signed = await anchored();
        await writeBackupHistory(sut['clientHistoryPath'](binding), signed.history);
        const options = {
          s3: source,
          key: JSON.stringify({ ...fixture.file, bucket: source.bucket, recovery: signed.older }),
          scope: 'files' as const,
          restoreDatabase: false,
        };
        const restored = await sut.restoreFromBucket(options, vi.fn());
        expect(restored.manifestKey).toBe(signed.second.descriptor.manifest.objectKey);
        const exportOptions =
          target === 'managed'
            ? { managed: true as const, key: options.key, scope: options.scope, restoreDatabase: false }
            : options;
        const exported = await sut.exportFromBucket(exportOptions, join(directory, 'export'));
        expect(exported.manifestKey).toBe(restored.manifestKey);
        const kit = JSON.parse(await readFile(join(directory, 'export', 'key-file.json'), 'utf8'));
        expect(kit.recovery.anchor).toEqual(signed.history.anchor);
        const conflicting = appendBackupSnapshot(null, fixture.snapshot(1, null, 'conflicting-version'));
        const poisoned = {
          ...options,
          key: JSON.stringify({ ...fixture.file, bucket: source.bucket, recovery: conflicting }),
        };
        await expect(sut.restoreFromBucket(poisoned, vi.fn())).rejects.toThrow('conflicts with the local anchor');
        await expect(
          sut.exportFromBucket({ ...exportOptions, key: poisoned.key }, join(directory, 'conflict')),
        ).rejects.toThrow('conflicts with the local anchor');
      },
    );

    it.each([false, true])(
      'retains imported authority across an immediate setup restart (existing file: %s)',
      async (existing) => {
        const repository = new CloudBackupKeyRepository(mocks.logger as never);
        keys.read.mockImplementation(repository.read.bind(repository));
        keys.write.mockImplementation(repository.write.bind(repository));
        if (existing)
          await repository.write(directory, fingerprint, JSON.stringify({ ...fixture.file, recovery: fixture.older }));
        store.claim.mockResolvedValue({ existing: true, claimedAt: '2026-10-11T00:00:00.000Z' });
        await sut.setup(authStub.admin, {
          target: 'byo-s3',
          s3,
          keyMode: 'own-stored',
          key: JSON.stringify({ ...fixture.file, recovery: fixture.history }),
        });
        const stored = JSON.parse((await repository.read(directory, fingerprint))!);
        expect(stored.recovery).toEqual(fixture.history);
        const restarted = build();
        const metadata = claim({ instanceId: fixture.vaultId, keyMode: 'own-stored' });
        expect((await restarted['loadKey'](metadata))!.equals(key)).toBe(true);
        const connection = { ...s3, trustedManifestHead: undefined as string | undefined };
        await restarted['attachClientHistory'](connection, metadata);
        expect(connection.trustedManifestHead).toBe(fixture.second.descriptor.manifest.objectKey);
      },
    );

    it('restores the exported historical client snapshot by default while retaining its latest anchor', async () => {
      const signed = await anchored();
      const selected = signed.first.descriptor.manifest.objectKey;
      const destination = join(directory, 'export');
      await sut.exportFromBucket(
        {
          s3,
          key: JSON.stringify({ ...fixture.file, recovery: signed.history }),
          manifestKey: selected,
          scope: 'files',
          restoreDatabase: false,
        },
        destination,
      );
      const kit = await readFile(join(destination, 'key-file.json'), 'utf8');
      expect(JSON.parse(kit).recovery.anchor).toEqual(signed.history.anchor);
      expect(JSON.parse(kit).offlineManifest).toMatchObject({ key: selected });
      // the copy alone: nothing is read from the bucket again
      vi.spyOn(vault, 'get');
      const restored = await sut.restoreFromBucket(
        {
          s3: { ...s3, accessKeyId: '', secretAccessKey: '' },
          key: kit,
          offlineDirectory: destination,
          scope: 'files',
          restoreDatabase: false,
        },
        vi.fn(),
      );
      expect(restored.manifestKey).toBe(selected);
      expect(store.readMarker).toHaveBeenCalledOnce();
      expect(vault.get).not.toHaveBeenCalled();
    });
  });

  describe('FL-234 owner setup progress', () => {
    const grant = managedGrantFixture('backup/grant-response.json');
    const cloudUrl = 'https://cloud.frameleaf.test';
    const managedRef = bucketRef(grant.endpoint, grant.bucket);
    const managedClaim = (overrides: CloudBackupClaimOverrides = {}) =>
      claim({ target: 'managed', bucketRef: managedRef, endpoint: grant.endpoint, bucket: grant.bucket, ...overrides });
    const ALLOWED = ['bucketClaimed', 'claimedAt', 'entitlement', 'firstRun', 'keyLoaded', 'nextRunAt', 'target'];
    const useManaged = ({ linked }: { linked: boolean }) => {
      mocks.config.getEnv.mockReturnValue(
        mockEnvData({ frameleafCloud: { ...mockEnvData({}).frameleafCloud, identityDir, url: cloudUrl } }),
      );
      if (linked) {
        metadata[SystemMetadataKey.FrameleafCloudLink] = { status: 'linked', cloudUrl, instanceId: INSTANCE_ID };
      }
      metadata[SystemMetadataKey.SystemConfig] = {
        frameleafCloud: { cloudBackup: { enabled: true, target: 'managed', keyMode: 'server' } },
      };
    };

    afterEach(() => {
      vi.useRealTimers();
    });

    it('reports nothing started before setup', async () => {
      const setup = await sut.getOwnerSetup(authStub.admin);

      expect(setup).toEqual({
        target: 'off',
        entitlement: 'not-applicable',
        bucketClaimed: false,
        claimedAt: null,
        keyLoaded: false,
        firstRun: 'not-started',
        nextRunAt: null,
      });
      expect(cloudBackup.usage).not.toHaveBeenCalled();
    });

    it('reports an own bucket claimed, its key loaded and a first run in progress', async () => {
      metadata[SystemMetadataKey.FrameleafCloudBackup] = claim();
      metadata[SystemMetadataKey.SystemConfig] = enabledConfig();
      keys.read.mockResolvedValue(keyFileOf());
      operations.getActiveOfKind.mockResolvedValue({ id: RUN_1 });
      operations.getOfKind.mockResolvedValue(operationOf({ status: MediaOperationStatus.Rendering }));

      await expect(sut.getOwnerSetup(authStub.admin)).resolves.toMatchObject({
        target: 'byo-s3',
        entitlement: 'not-applicable',
        bucketClaimed: true,
        claimedAt: '2026-09-25T00:00:00.000Z',
        keyLoaded: true,
        firstRun: 'running',
      });
    });

    it('reports a queued first run as queued', async () => {
      metadata[SystemMetadataKey.FrameleafCloudBackup] = claim();
      metadata[SystemMetadataKey.SystemConfig] = enabledConfig();
      operations.getActiveOfKind.mockResolvedValue({ id: RUN_1 });
      operations.getOfKind.mockResolvedValue(operationOf({ status: MediaOperationStatus.Queued }));

      await expect(sut.getOwnerSetup(authStub.admin)).resolves.toMatchObject({ firstRun: 'queued' });
    });

    it('keeps the entitlement pending while managed storage waits for a link', async () => {
      useManaged({ linked: false });

      await expect(sut.getOwnerSetup(authStub.admin)).resolves.toMatchObject({
        target: 'managed',
        entitlement: 'pending',
        bucketClaimed: false,
      });
    });

    it('keeps the entitlement pending when Frameleaf Cloud refused it for the plan', async () => {
      useManaged({ linked: true });
      metadata[SystemMetadataKey.FrameleafCloudBackup] = managedClaim();
      keys.read.mockResolvedValue(keyFileOf());
      mocks.frameleafCloud.discovery.mockResolvedValue({ api: 'https://api.frameleaf.test' } as never);
      mocks.frameleafCloud.accessToken.mockResolvedValue({ accessToken: 'token' } as never);
      cloudBackup.rotate.mockRejectedValue(
        new FrameleafCloudError(
          MlAdmissionRefusal.CloudUnavailable,
          403,
          'entitlement',
          errorEnvelopeSchema.parse(cloudContractFixture('errors/entitlement-missing.json')),
        ),
      );
      await sut.run(operationOf({ snapshot: { version: 1, bucketRef: managedRef, keyFingerprint: fingerprint } }), 'c');

      await expect(sut.getOwnerSetup(authStub.admin)).resolves.toMatchObject({
        entitlement: 'pending',
        bucketClaimed: true,
      });
    });

    it('tells the safety status that managed storage is paused for a full plan (FL-301)', async () => {
      useManaged({ linked: true });
      metadata[SystemMetadataKey.FrameleafCloudBackup] = managedClaim({
        managed: { readOnly: true, readOnlyReason: 'plan_full', quotaBytes: 1, checkedAt: '2020-01-01T00:00:00.000Z' },
      });
      keys.read.mockResolvedValue(keyFileOf());

      await expect(sut.getSafetyAvailability()).resolves.toMatchObject({
        readOnly: true,
        readOnlyReason: 'plan_full',
      });
    });

    it('reports the entitlement seen once managed storage is linked and not refused, without asking Cloud', async () => {
      useManaged({ linked: true });
      metadata[SystemMetadataKey.FrameleafCloudBackup] = managedClaim({
        managed: {
          readOnly: false,
          readOnlyReason: null,
          quotaBytes: 1,
          checkedAt: '2020-01-01T00:00:00.000Z',
          usage: { measuredAt: null, bytesCurrent: 0, objects: 0, allowanceBytes: 1, extraBlocks: 0 },
        },
      });

      await expect(sut.getOwnerSetup(authStub.admin)).resolves.toMatchObject({ entitlement: 'seen' });
      expect(cloudBackup.usage).not.toHaveBeenCalled();
      expect(mocks.frameleafCloud.discovery).not.toHaveBeenCalled();
    });

    it('reports the first run done once any backup succeeded', async () => {
      metadata[SystemMetadataKey.FrameleafCloudBackup] = claim({
        lastSuccessAt: '2026-09-26T04:00:00.000Z',
        lastRun: { operationId: 'run-2', status: 'failed', startedAt: '2026-09-27T04:00:00.000Z', error: 'x' },
      });
      metadata[SystemMetadataKey.SystemConfig] = enabledConfig();
      operations.getActiveOfKind.mockResolvedValue({ id: 'run-3' });
      operations.getOfKind.mockResolvedValue(operationOf({ status: MediaOperationStatus.Rendering }));

      await expect(sut.getOwnerSetup(authStub.admin)).resolves.toMatchObject({ firstRun: 'done' });
    });

    it('reports a first run that failed', async () => {
      metadata[SystemMetadataKey.FrameleafCloudBackup] = claim({
        lastRun: { operationId: RUN_1, status: 'failed', startedAt: '2026-09-26T04:00:00.000Z', error: 'IMG_1.jpg' },
      });
      metadata[SystemMetadataKey.SystemConfig] = enabledConfig();

      await expect(sut.getOwnerSetup(authStub.admin)).resolves.toMatchObject({ firstRun: 'failed' });
    });

    it('computes the next scheduled run from the configured schedule', async () => {
      vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-06-15T12:00:00.000Z') });
      metadata[SystemMetadataKey.FrameleafCloudBackup] = claim();
      metadata[SystemMetadataKey.SystemConfig] = {
        frameleafCloud: {
          cloudBackup: { ...enabledConfig().frameleafCloud.cloudBackup, schedule: { cronExpression: '0 4 * * *' } },
        },
      };

      await expect(sut.getOwnerSetup(authStub.admin)).resolves.toMatchObject({
        nextRunAt: '2026-06-16T04:00:00.000Z',
      });
    });

    it("computes the next scheduled run on the server's chosen time zone (FL-426)", async () => {
      vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-06-15T12:00:00.000Z') });
      metadata[SystemMetadataKey.FrameleafCloudBackup] = claim();
      metadata[SystemMetadataKey.SystemConfig] = {
        server: { timeZone: 'America/Edmonton' },
        frameleafCloud: {
          cloudBackup: { ...enabledConfig().frameleafCloud.cloudBackup, schedule: { cronExpression: '0 4 * * *' } },
        },
      };

      // 04:00 in Edmonton in June (UTC−06:00)
      await expect(sut.getOwnerSetup(authStub.admin)).resolves.toMatchObject({
        nextRunAt: '2026-06-16T10:00:00.000Z',
      });
    });

    it('has no next run while cloud backup is turned off', async () => {
      metadata[SystemMetadataKey.FrameleafCloudBackup] = claim();
      metadata[SystemMetadataKey.SystemConfig] = {
        frameleafCloud: { cloudBackup: { ...enabledConfig().frameleafCloud.cloudBackup, enabled: false } },
      };

      await expect(sut.getOwnerSetup(authStub.admin)).resolves.toMatchObject({ target: 'off', nextRunAt: null });
    });

    it('refuses a user who is not the server owner', async () => {
      metadata[SystemMetadataKey.FrameleafCloudBackup] = claim();

      await expect(sut.getOwnerSetup(authStub.user1)).rejects.toBeInstanceOf(ForbiddenException);
      expect(mocks.systemMetadata.get).not.toHaveBeenCalled();
    });

    it('exposes only the setup fields, never bucket, key, usage or error details', async () => {
      metadata[SystemMetadataKey.FrameleafCloudBackup] = claim({
        lastRun: { operationId: RUN_1, status: 'failed', startedAt: '2026-09-26T04:00:00.000Z', error: 'IMG_1.jpg' },
      });
      metadata[SystemMetadataKey.SystemConfig] = enabledConfig();
      keys.read.mockResolvedValue(keyFileOf());

      const setup = await sut.getOwnerSetup(authStub.admin);

      expect(Object.keys(setup).sort()).toEqual(ALLOWED);
      const text = JSON.stringify(setup);
      for (const secret of [s3.bucket, s3.endpoint, 'eu-central-2', INSTANCE_ID, fingerprint, 'IMG_1.jpg', RUN_1]) {
        expect(text).not.toContain(secret);
      }
    });
  });
  describe('restore drill (FL-879)', () => {
    const report = (overrides: Record<string, unknown> = {}) => ({
      id: '00000000-0000-7000-8000-000000000001',
      target: 'byo-s3',
      trigger: 'scheduled',
      startedAt: new Date('2026-11-08T03:40:00.000Z'),
      finishedAt: new Date('2026-11-08T03:46:12.000Z'),
      result: 'passed',
      failedStep: null,
      counts: { library: { items: 3, photos: 2, videos: 1, albums: 1 }, restored: null, checked: 3, matched: 3 },
      sampleSize: 3,
      mismatches: [],
      report: { durationSeconds: 372, backup: { createdAt: '2026-11-08T02:00:00.000Z' } },
      signature: 'sig',
      keyFingerprint: 'kid',
      signerKey: { kty: 'OKP' },
      ...overrides,
    });

    it('asks for read-only authority, so a read-only managed grant still allows it', () => {
      expect(sut['backupOperation'](operationOf({ snapshot: { task: 'drill' } }))).toBe('restore');
    });

    it('shows a running drill as a check, flagged as a drill (no new task value)', () => {
      expect(
        sut['mapActiveRun'](operationOf({ snapshot: { task: 'drill' }, result: { task: 'drill', checked: 7 } })),
      ).toMatchObject({
        task: 'verify',
        drill: true,
        checked: 7,
      });
    });

    it('is due with no drill, 30 days after a pass, and a day after a failure', () => {
      const now = new Date('2026-12-10T00:00:00.000Z');
      expect(sut['drillDue'](undefined, now)).toBe(true);
      expect(sut['drillDue'](report({ startedAt: new Date('2026-11-08T03:40:00.000Z') }) as never, now)).toBe(true);
      expect(sut['drillDue'](report({ startedAt: new Date('2026-11-20T00:00:00.000Z') }) as never, now)).toBe(false);
      expect(
        sut['drillDue'](report({ result: 'failed', startedAt: new Date('2026-12-09T12:00:00.000Z') }) as never, now),
      ).toBe(false);
      expect(
        sut['drillDue'](report({ result: 'failed', startedAt: new Date('2026-12-08T12:00:00.000Z') }) as never, now),
      ).toBe(true);
    });

    it('reports the last drill, the next one, and a failure that needs attention', async () => {
      drills.latestFinished.mockResolvedValue(report({ result: 'failed', failedStep: 'unlock' }));
      const status = await sut['drillStatus'](true);
      expect(status).toMatchObject({
        lastDrill: {
          result: 'failed',
          failedStep: 'unlock',
          durationSeconds: 372,
          keyFingerprint: 'kid',
          signed: true,
        },
        drillNeedsAttention: true,
      });
      drills.latestFinished.mockResolvedValue(undefined);
      await expect(sut['drillStatus'](false)).resolves.toEqual({
        lastDrill: null,
        drillDue: false,
        nextDrillAt: null,
        drillNeedsAttention: false,
      });
    });

    it('starts after a scheduled backup that completed, only when due', async () => {
      metadata[SystemMetadataKey.FrameleafCloudBackup] = {
        ...claim(),
        lastRun: { operationId: RUN_1, status: 'completed' },
      } as never;
      drills.latestFinished.mockResolvedValue(undefined);
      await sut['startDueDrill'](operationOf({ snapshot: { task: 'backup', scheduled: true } }));
      expect(operations.createExclusive).toHaveBeenLastCalledWith(
        expect.objectContaining({
          label: 'Restore drill',
          snapshot: expect.objectContaining({ task: 'drill', scheduled: true }),
        }),
        DatabaseLock.FrameleafCloudBackup,
        { alsoKinds: [MediaOperationKind.CloudRestore] },
      );

      operations.createExclusive.mockClear();
      await sut['startDueDrill'](operationOf({ snapshot: { task: 'backup', scheduled: false } }));
      drills.latestFinished.mockResolvedValue(report({ startedAt: new Date() }));
      await sut['startDueDrill'](operationOf({ snapshot: { task: 'backup', scheduled: true } }));
      expect(operations.createExclusive).not.toHaveBeenCalled();
    });

    it('waits for the operation holding the bucket, then starts, instead of being lost', async () => {
      metadata[SystemMetadataKey.SystemConfig] = enabledConfig();
      metadata[SystemMetadataKey.FrameleafCloudBackup] = {
        ...claim(),
        lastRun: { operationId: RUN_1, status: 'completed' },
      } as never;
      mocks.user.getAdmin.mockResolvedValue({ id: 'admin-1' } as never);
      drills.latestFinished.mockResolvedValue(undefined);
      operations.createExclusive.mockResolvedValueOnce({
        active: { id: 'check-1', ownerId: 'admin-1', fingerprint: null },
      });
      operations.getOfKind.mockResolvedValueOnce(operationOf({ id: 'check-1', snapshot: { task: 'verify' } }));
      await sut['startDueDrill'](operationOf({ snapshot: { task: 'backup', scheduled: true } }));
      expect(metadata[SystemMetadataKey.FrameleafCloudBackup]).toMatchObject({ drillDueAt: expect.any(String) });

      // the check ends: the held drill starts and is no longer due
      operations.createExclusive.mockResolvedValueOnce({ created: operationOf() });
      await sut['startHeldDrill']();
      expect(operations.createExclusive).toHaveBeenLastCalledWith(
        expect.objectContaining({ snapshot: expect.objectContaining({ task: 'drill', scheduled: true }) }),
        DatabaseLock.FrameleafCloudBackup,
        { alsoKinds: [MediaOperationKind.CloudRestore] },
      );
      expect(metadata[SystemMetadataKey.FrameleafCloudBackup]).not.toHaveProperty('drillDueAt');
    });

    describe('when the report cannot be kept (FL-1378)', () => {
      const outcome = { result: 'passed', failedStep: null } as never;
      const context = { target: 'byo-s3', scheduled: true, startedAt: new Date() };
      const drillOperation = () => operationOf({ snapshot: { task: 'drill' } });
      const notified = () =>
        mocks.event.emit.mock.calls.filter(([name]) => name === 'AdminNotify').map(([, notice]) => notice);

      beforeEach(() => {
        // signing fails: the identity key can't be read
        vi.spyOn(sut as unknown as { finishDrill: () => Promise<void> }, 'finishDrill').mockRejectedValue(
          new Error('identity key unreadable'),
        );
        drills.get.mockResolvedValue(report({ finishedAt: null, result: 'running', signature: null }));
      });

      it('keeps a failed, unsigned report, only while it is unfinished, and completes', async () => {
        await sut['recordDrill'](drillOperation(), 'claim', outcome, context);

        expect(drills.finish).toHaveBeenCalledWith(
          RUN_1,
          expect.objectContaining({ result: 'failed', signature: null }),
          { onlyUnfinished: true },
        );
        expect(operations.complete).toHaveBeenCalled();
        expect(operations.fail).not.toHaveBeenCalled();
      });

      it.each([
        { name: 'the report cannot be read', fail: () => drills.get.mockRejectedValue(new Error('read failed')) },
        {
          name: 'the failed report cannot be written',
          fail: () => drills.finish.mockRejectedValue(new Error('write failed')),
        },
      ])('fails the operation and tells administrators when $name', async ({ fail }) => {
        fail();

        await sut['recordDrill'](drillOperation(), 'claim', outcome, context);

        expect(operations.complete).not.toHaveBeenCalled();
        expect(operations.fail).toHaveBeenCalledWith(
          RUN_1,
          'claim',
          expect.objectContaining({ error: expect.any(String) }),
        );
        expect(notified()).toContainEqual(
          expect.objectContaining({
            systemTemplate: { version: 1, key: 'restore-drill-not-recorded', args: { error: expect.any(String) } },
          }),
        );
      });
    });

    it('serves a finished report with the key that signed it, and nothing for an unfinished one', async () => {
      drills.get.mockResolvedValue(report());
      await expect(sut.getDrillReport('id')).resolves.toMatchObject({
        signature: {
          algorithm: 'Ed25519',
          keyFingerprint: 'kid',
          value: 'sig',
          prefix: 'frameleaf-restore-drill-v1\n',
        },
      });
      drills.get.mockResolvedValue(report({ signature: null, result: 'running' }));
      await expect(sut.getDrillReport('id')).rejects.toThrow('no report');
    });
  });
});
