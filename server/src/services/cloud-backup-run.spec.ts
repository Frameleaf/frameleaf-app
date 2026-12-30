import { type Repository, find, memoryStore } from '@frameleaf/backup-core';
import {
  LOCKED_MAGIC,
  encryptFile as encryptLockedFile,
  generateKeyPair as generateLockedKeyPair,
} from '@frameleaf/locked-crypto';
import { execFileSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { mkdir, mkdtemp, readFile, readdir, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
import type { CloudBackupAsset } from 'src/repositories/cloud-backup-index.repository.js';
import { AssetFileType } from 'src/enum.js';
import {
  type CloudBackupRunOutcome,
  CloudBackupRunner,
  sha256OfFile,
  summarizeCatalog,
} from 'src/services/cloud-backup-run.js';
import { fileTreePath, treeKey } from 'src/utils/cloud-backup-catalog.js';
import { type VaultKeyring, openVault, readVaultCatalog, readVaultFile } from 'src/utils/cloud-backup-vault.js';

/** Files this run cannot look at (`stat`) or cannot read, by path: a stale mount, a failing disk. */
const broken = vitest.hoisted(() => ({
  stat: new Set<string>(),
  read: new Set<string>(),
  reads: [] as string[],
}));
const failure = vitest.hoisted(
  () => (code: string, path: string) => Object.assign(new Error(`${code}: ${path}`), { code }),
);
vitest.mock('node:fs/promises', async (original) => {
  const actual = await original<typeof import('node:fs/promises')>();
  return {
    ...actual,
    stat: (path: string) => (broken.stat.has(path) ? Promise.reject(failure('ESTALE', path)) : actual.stat(path)),
  };
});
vitest.mock('node:fs', async (original) => {
  const actual = await original<typeof import('node:fs')>();
  return {
    ...actual,
    createReadStream: (path: string, ...rest: never[]) => {
      broken.reads.push(path);
      const stream = actual.createReadStream(path, ...rest);
      if (broken.read.has(path)) {
        stream.destroy(failure('EIO', path));
      }
      return stream;
    },
  };
});

const sha256 = (body: Buffer) => createHash('sha256').update(body).digest('hex');
const hasJxlTools = (() => {
  try {
    execFileSync('cjxl', ['--version'], { stdio: 'ignore' });
    execFileSync('djxl', ['--version'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
})();
const OWNER = '0195a1b2-0000-7000-8000-00000000000a';
const OTHER = '0195a1b2-0000-7000-8000-00000000000b';
const A1 = '0195a1b2-0000-7000-8000-0000000000a1';
const A2 = '0195a1b2-0000-7000-8000-0000000000a2';
const B1 = '0195a1b2-0000-7000-8000-0000000000b1';
const SQL = Buffer.from('-- PostgreSQL database dump\nSELECT 1;\n-- PostgreSQL database dump complete\n');

describe('a cloud backup run on the backup engine (FL-1676)', () => {
  let root: string;
  let media: string;
  let bodies: Record<string, Buffer>;
  let assets: CloudBackupAsset[];
  let repository: Repository;
  let keyring: VaultKeyring;
  const store = { current: memoryStore() };
  const logger = { warn: vitest.fn(), log: vitest.fn() };

  const asset = (id: string, ownerId: string, originalPath: string, files: CloudBackupAsset['files'] = []) => ({
    id,
    ownerId,
    originalPath,
    sha256: null,
    checksumSize: null,
    verifiedAt: null,
    checksumPathVerified: false,
    files,
  });

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'frameleaf-run-'));
    media = join(root, 'media');
    const at = (...names: string[]) => join(media, ...names);
    bodies = {
      [at('library', 'a', 'one.jpg')]: randomBytes(50_000),
      [at('library', 'a', 'one.jpg.xmp')]: Buffer.from('<x:xmpmeta/>'),
      [at('library', 'a', 'two.mov')]: randomBytes(90_000),
      [at('library', 'b', 'theirs.jpg')]: randomBytes(20_000),
      [at('profile', OWNER, 'me.jpg')]: randomBytes(3000),
    };
    for (const [path, body] of Object.entries(bodies)) {
      await mkdir(join(path, '..'), { recursive: true });
      await writeFile(path, body);
    }
    assets = [
      asset(A1, OWNER, at('library', 'a', 'one.jpg'), [
        { type: AssetFileType.Sidecar, path: at('library', 'a', 'one.jpg.xmp') },
      ]),
      asset(A2, OWNER, at('library', 'a', 'two.mov')),
      asset(B1, OTHER, at('library', 'b', 'theirs.jpg')),
    ];
    store.current = memoryStore();
    keyring = { current: 1, keys: { 1: randomBytes(32).toString('base64') } };
    repository = await openVault(store.current, keyring, { create: true });
    vitest.clearAllMocks();
  });
  afterEach(async () => {
    broken.stat.clear();
    broken.read.clear();
    broken.reads.length = 0;
    await rm(root, { recursive: true, force: true });
  });

  const index = () => ({
    listAssets: vitest.fn(({ afterId, limit }: { afterId: string | null; limit: number }) =>
      Promise.resolve(assets.filter(({ id }) => !afterId || id > afterId).slice(0, limit)),
    ),
    listProfileImages: vitest.fn(() =>
      Promise.resolve([{ userId: OWNER, path: join(media, 'profile', OWNER, 'me.jpg') }]),
    ),
    getAssetDetails: vitest.fn((ids: string[]) =>
      Promise.resolve(
        new Map(
          ids.map((id) => [
            id,
            {
              record: {
                type: 'IMAGE',
                originalFileName: `${id}.jpg`,
                fileCreatedAt: '2026-01-01T00:00:00.000Z',
                fileModifiedAt: '2026-01-01T00:00:00.000Z',
                localDateTime: '2026-01-01T00:00:00.000Z',
                duration: null,
              },
              details: {
                isFavorite: id === A1,
                visibility: 'timeline' as const,
                rating: null,
                description: '',
                dateTimeOriginal: null,
                timeZone: null,
                latitude: null,
                longitude: null,
                tags: [],
                albums: id === A1 ? [{ id: 'album-1', name: 'Rockies' }] : [],
                faces: [],
                stack: null,
                edits: [],
              },
            },
          ]),
        ),
      ),
    ),
    getAlbumRecords: vitest.fn((ids: string[]) =>
      Promise.resolve(
        new Map(
          ids.map((id) => [
            id,
            {
              name: 'Rockies',
              description: '',
              ownerId: OWNER,
              coverAssetId: null,
              order: 'desc' as const,
              sharedUsers: [],
            },
          ]),
        ),
      ),
    ),
    getPersonRecords: vitest.fn(() => Promise.resolve(new Map())),
  });

  let sequence = 0;
  const run = async (
    change: { mayUpload?: (ownerId: string | null) => boolean; signal?: AbortSignal } = {},
    using = index(),
  ): Promise<CloudBackupRunOutcome & { index: ReturnType<typeof index> }> => {
    const dump = join(
      media,
      'backups',
      `cloud-backup-frameleaf-db-backup-2026111${sequence}T030000-v1.0.0-pg19.sql.gz`,
    );
    await mkdir(join(dump, '..'), { recursive: true });
    await writeFile(dump, gzipSync(SQL));
    const controller = new AbortController();
    change.signal?.addEventListener('abort', () => controller.abort(change.signal!.reason));
    const runner = new CloudBackupRunner(using as never, logger as never, sha256OfFile);
    const outcome = await runner.run({
      repository,
      runId: `0195a1b2-0000-7000-8000-00000000f00${sequence}`,
      instanceId: OWNER,
      createdAt: `2026-11-1${sequence}T03:00:00.000Z`,
      sequence: ++sequence,
      snapshotId: `${'0'.repeat(31)}${sequence}`,
      mediaLocation: media,
      scratch: join(root, 'scratch'),
      dump,
      include: { thumbs: false, encodedVideo: false },
      mayUpload: change.mayUpload ?? (() => true),
      signal: controller.signal,
      fail: (error) => controller.abort(error),
    });
    return { ...outcome, index: using };
  };

  const content = async (snapshotKey: string, key: string) => {
    const parts: Buffer[] = [];
    for await (const part of readVaultFile(repository, await repository.readSnapshot(snapshotKey), key)) {
      parts.push(part);
    }
    return Buffer.concat(parts);
  };

  beforeEach(() => {
    sequence = 0;
  });

  it('stores every file of every item at its place, with a catalog that says what it holds', async () => {
    const outcome = await run();

    expect(outcome.stored.key).toBe(`s/000000000001-${'0'.repeat(31)}1`);
    expect(outcome).toMatchObject({ uploaded: 5, skipped: 0, missing: 0, changed: 0 });
    const catalog = await readVaultCatalog(repository, outcome.stored.snapshot);
    expect(summarizeCatalog(catalog)).toEqual(outcome.summary);
    expect(outcome.summary).toMatchObject({ assets: 3, files: 5 });
    expect(outcome.summary.originals).toEqual([
      { assetId: A1, sha256: sha256(bodies[join(media, 'library', 'a', 'one.jpg')]) },
      { assetId: A2, sha256: sha256(bodies[join(media, 'library', 'a', 'two.mov')]) },
      { assetId: B1, sha256: sha256(bodies[join(media, 'library', 'b', 'theirs.jpg')]) },
    ]);
    expect(catalog.assets[A1]).toMatchObject({
      owner: OWNER,
      originalFileName: `${A1}.jpg`,
      details: { isFavorite: true, albums: [{ id: 'album-1', name: 'Rockies' }] },
    });
    expect(catalog.assets[A1].files.map(({ role }) => role)).toEqual(['original', 'sidecar']);
    expect(catalog.albums['album-1'].name).toBe('Rockies');
    expect(Object.keys(catalog.profiles)).toEqual([OWNER]);
    for (const file of [...catalog.assets[A1].files, catalog.profiles[OWNER]]) {
      expect(file.objectKey).toBe(treeKey(fileTreePath(file.path)));
      expect((await content(outcome.stored.key, file.objectKey!)).equals(bodies[file.path])).toBe(true);
      expect(file.sha256).toBe(sha256(bodies[file.path]));
    }
    // The dump is stored as plain SQL, and the catalog names it.
    expect(catalog.database).toEqual({
      key: 'database/cloud-backup-frameleaf-db-backup-20261110T030000-v1.0.0-pg19.sql',
      sha256: sha256(SQL),
      size: SQL.length,
    });
    expect((await content(outcome.stored.key, catalog.database!.key)).equals(SQL)).toBe(true);
    // The catalog's own working file is gone again.
    expect(await readdir(join(root, 'scratch'))).toEqual([]);
  });

  it('reads only what changed on the next run, and still describes everything', async () => {
    const first = await run();
    const sidecar = join(media, 'library', 'a', 'one.jpg.xmp');
    await writeFile(sidecar, '<x:xmpmeta rating="5"/>');
    await utimes(sidecar, new Date(), new Date(Date.now() + 5000));
    await rm(join(media, 'library', 'a', 'two.mov'));

    const second = await run();
    // the changed sidecar; three untouched files taken from the first backup; one file gone
    expect(second).toMatchObject({ uploaded: 1, skipped: 3, missing: 1, changed: 0 });
    const catalog = await readVaultCatalog(repository, second.stored.snapshot);
    expect(Object.keys(catalog.assets)).toEqual([A1, B1]);
    const [original, changed] = catalog.assets[A1].files;
    // An unread file keeps the hash the first catalog has for it.
    expect(original.sha256).toBe(sha256(bodies[original.path]));
    expect(changed.sha256).toBe(sha256(Buffer.from('<x:xmpmeta rating="5"/>')));
    expect((await content(second.stored.key, changed.objectKey!)).toString()).toBe('<x:xmpmeta rating="5"/>');
    // The earlier backup still holds the earlier version and the deleted file.
    expect((await content(first.stored.key, changed.objectKey!)).toString()).toBe('<x:xmpmeta/>');
    const gone = treeKey(fileTreePath(join(media, 'library', 'a', 'two.mov')));
    expect((await content(first.stored.key, gone)).length).toBe(90_000);
    // Almost nothing new was stored: the sidecar, the trees and the catalog.
    expect(second.stored.snapshot.stats.storedBytes).toBeLessThan(10_000);
  });

  it('goes by the newest backup that still opens when the last one is damaged', async () => {
    const first = await run();
    const second = await run();
    const sealed = store.current.objects.get(second.stored.key)!;
    sealed[20] ^= 1;
    const third = await run();
    expect(third).toMatchObject({ uploaded: 0, skipped: 5, missing: 0 });
    expect(third.stored.snapshot.parent).toBe(first.stored.key);
    const catalog = await readVaultCatalog(repository, third.stored.snapshot);
    const [original] = catalog.assets[A1].files;
    expect(original.sha256).toBe(sha256(bodies[original.path]));
  });

  it('goes through the files again when it finds damage part-way, and the catalog still describes every one', async () => {
    const first = await run();
    const folder = fileTreePath(join(media, 'library', 'b', 'theirs.jpg')).slice(0, -1);
    const { pack, offset } = repository.index.get((await find(repository, first.stored.snapshot, folder))!.tree!)!;
    store.current.objects.get(pack)![offset + 20] ^= 1;
    const second = await run();
    expect(second).toMatchObject({ uploaded: 0, skipped: 5, missing: 0, changed: 0 });
    const catalog = await readVaultCatalog(repository, second.stored.snapshot);
    expect(Object.keys(catalog.assets)).toEqual([A1, A2, B1]);
    for (const file of Object.values(catalog.assets).flatMap(({ files }) => files)) {
      expect(file.sha256).toBe(sha256(bodies[file.path]));
      expect((await content(second.stored.key, file.objectKey!)).equals(bodies[file.path])).toBe(true);
    }
  });

  describe.skipIf(!hasJxlTools)('JPEG originals as lossless JPEG XL (FL-1033)', () => {
    const one = () => join(media, 'library', 'a', 'one.jpg');
    let jpeg: Buffer;
    beforeEach(async () => {
      vitest.stubEnv('FRAMELEAF_CLOUD_BACKUP_JXL', 'true');
      jpeg = await readFile(join(import.meta.dirname, '../../test/fixtures/formats/jpeg/baseline.jpg'));
      await writeFile(one(), jpeg);
    });
    afterEach(() => {
      vitest.unstubAllEnvs();
    });

    it('stores the JPEG XL, describes the JPEG, and reuses it unread while it has not changed', async () => {
      const first = await run();
      const original = (await readVaultCatalog(repository, first.stored.snapshot)).assets[A1].files[0];
      expect(original).toMatchObject({ sha256: sha256(jpeg), size: jpeg.length, transform: 'jxl-jpeg-recon' });
      const stored = await content(first.stored.key, original.objectKey!);
      expect(stored.length).toBe(original.storedSize);
      expect(sha256(stored)).toBe(original.storedSha256);
      expect(stored.length).toBeLessThan(jpeg.length);
      expect(first.summary.bytesSaved).toBe(jpeg.length - stored.length);
      expect(summarizeCatalog(await readVaultCatalog(repository, first.stored.snapshot)).bytesSaved).toBe(
        jpeg.length - stored.length,
      );
      // what is not a JPEG is stored as it is, whatever its name
      const theirs = (await readVaultCatalog(repository, first.stored.snapshot)).assets[B1].files[0];
      expect(theirs.transform).toBeUndefined();

      const second = await run();
      expect(second).toMatchObject({ uploaded: 0, skipped: 5 });
      expect((await readVaultCatalog(repository, second.stored.snapshot)).assets[A1].files[0]).toEqual(original);
      // nothing of the work is left behind
      expect(await readdir(join(root, 'scratch'))).toEqual([]);
    });

    it('describes one the last catalog left out by what storage really holds', async () => {
      const first = await run();
      const original = (await readVaultCatalog(repository, first.stored.snapshot)).assets[A1].files[0];
      // another item has the path now, and the file cannot be looked at: the engine keeps the JPEG XL, the
      // catalog leaves it out, as it was never recorded for this item
      const A9 = '0195a1b2-0000-7000-8000-0000000000a9';
      assets = [asset(A9, OWNER, one()), ...assets.slice(1)];
      broken.stat.add(one());
      const second = await run();
      expect(second).toMatchObject({ kept: 0, missing: 1 });
      expect(Object.keys((await readVaultCatalog(repository, second.stored.snapshot)).assets)).not.toContain(A9);

      // the next run takes it unread, unchanged, with no record of it: storage is read to say what it holds
      broken.stat.clear();
      const third = await run();
      expect(third).toMatchObject({ missing: 0, uploaded: 0 });
      expect((await readVaultCatalog(repository, third.stored.snapshot)).assets[A9].files[0]).toMatchObject({
        sha256: sha256(jpeg),
        size: jpeg.length,
        transform: 'jxl-jpeg-recon',
        storedSha256: original.storedSha256,
        storedSize: original.storedSize,
      });
    });
  });

  describe('a file that is there but cannot be read', () => {
    const touch = (path: string) => utimes(path, new Date(), new Date(Date.now() + 5000));

    it('keeps what the last backup holds of it, described as that backup did, and counts it', async () => {
      const first = await run();
      const one = join(media, 'library', 'a', 'one.jpg');
      const two = join(media, 'library', 'a', 'two.mov');
      await touch(one);
      broken.read.add(one);
      broken.stat.add(two);

      const second = await run();
      expect(second).toMatchObject({ kept: 2, missing: 0, unprotected: 0, changed: 0, uploaded: 0, skipped: 3 });
      const before = await readVaultCatalog(repository, first.stored.snapshot);
      const catalog = await readVaultCatalog(repository, second.stored.snapshot);
      for (const [id, path] of [
        [A1, one],
        [A2, two],
      ]) {
        expect(catalog.assets[id].files[0]).toEqual(before.assets[id].files[0]);
        const key = catalog.assets[id].files[0].objectKey!;
        expect((await content(second.stored.key, key)).equals(bodies[path])).toBe(true);
      }
      expect(second.summary.originals.map(({ assetId }) => assetId)).toEqual([A1, A2, B1]);

      // and it is backed up as it is once it can be read again
      broken.read.clear();
      broken.stat.clear();
      const body = randomBytes(60_000);
      await writeFile(one, body);
      const third = await run();
      expect(third).toMatchObject({ kept: 0, missing: 0, changed: 0, uploaded: 1 });
      expect((await readVaultCatalog(repository, third.stored.snapshot)).assets[A1].files[0].sha256).toBe(sha256(body));
    });

    it('is left out when no earlier backup holds it, and counted', async () => {
      broken.read.add(join(media, 'library', 'a', 'one.jpg'));
      broken.stat.add(join(media, 'library', 'a', 'two.mov'));
      const outcome = await run();
      expect(outcome).toMatchObject({ kept: 0, missing: 2, unprotected: 2, changed: 0, uploaded: 3 });
      const catalog = await readVaultCatalog(repository, outcome.stored.snapshot);
      expect(Object.keys(catalog.assets)).toEqual([A1, B1]);
      expect(catalog.assets[A1].files.map(({ role }) => role)).toEqual(['sidecar']);
      expect(outcome.summary.originals.map(({ assetId }) => assetId)).toEqual([B1]);
    });

    it('is left out when what the last backup holds of it is damaged', async () => {
      await run();
      const two = join(media, 'library', 'a', 'two.mov');
      broken.stat.add(two);
      await repository.recordDamagedPacks([...new Set(repository.index.values().map(({ pack }) => pack))]);
      const outcome = await run();
      expect(outcome).toMatchObject({ kept: 0, missing: 1, unprotected: 1 });
      expect(Object.keys((await readVaultCatalog(repository, outcome.stored.snapshot)).assets)).toEqual([A1, B1]);
    });

    it('keeps the checksum recorded for an encrypted original, and adds none to a plain one', async () => {
      const two = join(media, 'library', 'a', 'two.mov');
      await writeFile(two, Buffer.concat([Buffer.from(LOCKED_MAGIC, 'latin1'), bodies[two]]));
      const using = (checksum: string) => {
        const made = index();
        const details = made.getAssetDetails.getMockImplementation()!;
        made.getAssetDetails.mockImplementation(async (ids) => {
          const found = await details(ids);
          for (const item of found.values()) {
            Object.assign(item.record, { checksum, checksumAlgorithm: 'sha1' });
          }
          return found;
        });
        return made;
      };
      await run({}, using('ab'.repeat(20)));
      broken.stat.add(join(media, 'library', 'a', 'one.jpg'));
      broken.stat.add(two);
      const outcome = await run({}, using('cd'.repeat(20)));
      const catalog = await readVaultCatalog(repository, outcome.stored.snapshot);
      expect(catalog.assets[A2]).toMatchObject({ checksum: 'ab'.repeat(20), checksumAlgorithm: 'sha1' });
      expect(catalog.assets[A1].files).toHaveLength(2);
      expect(catalog.assets[A1]).not.toHaveProperty('checksum');
    });

    it('is never described as another item that has its path now, whoever owns that', async () => {
      const path = join(media, 'library', 'a', 'two.mov');
      const key = treeKey(fileTreePath(path));
      for (const owner of [OWNER, OTHER]) {
        sequence = 0;
        store.current = memoryStore();
        repository = await openVault(store.current, keyring, { create: true });
        broken.read.clear();
        assets = [assets[0], asset(A2, OWNER, path)];
        await run();
        // the item is gone, and a new one has its path before the next backup
        assets = [assets[0], asset(B1, owner, path)];
        await writeFile(path, randomBytes(70_000));
        broken.read.add(path);

        const outcome = await run();
        expect(outcome).toMatchObject({ kept: 0, missing: 1, unprotected: 1 });
        const catalog = await readVaultCatalog(repository, outcome.stored.snapshot);
        expect(Object.keys(catalog.assets)).toEqual([A1]);
        expect(JSON.stringify(catalog)).not.toContain(JSON.stringify(key));
        expect(outcome.summary.originals.map(({ assetId }) => assetId)).toEqual([A1]);
      }
    });

    it('is never described in another role, or as another person’s picture', async () => {
      const path = join(media, 'library', 'a', 'one.jpg.xmp');
      const picture = join(media, 'profile', OWNER, 'me.jpg');
      await run();
      assets = [asset(A1, OWNER, join(media, 'library', 'a', 'one.jpg'), [{ type: AssetFileType.Preview, path }])];
      const using = index();
      using.listProfileImages.mockResolvedValue([{ userId: OTHER, path: picture }]);
      broken.stat.add(path);
      broken.stat.add(picture);
      const outcome = await run({}, using);
      // a preview can be made again; a picture somebody chose cannot
      expect(outcome).toMatchObject({ kept: 0, missing: 2, unprotected: 1 });
      const catalog = await readVaultCatalog(repository, outcome.stored.snapshot);
      expect(catalog.assets[A1].files.map(({ role }) => role)).toEqual(['original']);
      expect(catalog.profiles).toEqual({});
    });

    it.each([
      ['a sidecar', AssetFileType.Sidecar, 1],
      ['a thumbnail', AssetFileType.Thumbnail, 0],
      ['a transcoded video', AssetFileType.EncodedVideo, 0],
    ])(
      'counts %s that is gone for the clean-up only when this server cannot make it again',
      async (_name, type, held) => {
        const path = join(media, 'library', 'a', 'one.jpg.xmp');
        assets = [asset(A1, OWNER, join(media, 'library', 'a', 'one.jpg'), [{ type, path }])];
        await rm(path);
        await expect(run()).resolves.toMatchObject({ missing: 1, unprotected: held });
      },
    );

    describe('encrypted (Locked)', () => {
      const keyPath = () => join(media, 'locked-keys', `${OWNER}.json`);
      const two = () => join(media, 'library', 'a', 'two.mov');
      const makeKey = async () => {
        const pair = generateLockedKeyPair();
        const publicKey = pair.publicKey.toString('base64');
        await writeFile(keyPath(), JSON.stringify({ format: 'frameleaf-locked-key/1', userId: OWNER, publicKey }));
        return pair;
      };
      const seal = async (publicKey: Buffer) => {
        const plain = join(root, 'plain');
        await writeFile(plain, 'the photo');
        await rm(two());
        await encryptLockedFile(plain, two(), [{ publicKey }], {
          assetId: A2,
          kind: 'original',
          originalFileName: 'two.mov',
          mime: 'video/quicktime',
        });
      };
      const using = () => {
        const made = index();
        const details = made.getAssetDetails.getMockImplementation()!;
        made.getAssetDetails.mockImplementation(async (ids) => {
          const found = await details(ids);
          for (const item of found.values()) {
            Object.assign(item.record, { checksum: 'ab'.repeat(20), checksumAlgorithm: 'sha1' });
          }
          return found;
        });
        return made;
      };
      beforeEach(() => mkdir(join(media, 'locked-keys'), { recursive: true }));

      it('is kept while its key file is in the backup too, and named with it', async () => {
        const pair = await makeKey();
        await seal(pair.publicKey);
        const first = await run({}, using());
        broken.stat.add(two());
        const outcome = await run({}, using());
        expect(outcome).toMatchObject({ kept: 1, missing: 0, unprotected: 0 });
        expect(outcome.sealedKeyIds).toEqual(first.sealedKeyIds);
        expect(outcome.sealedKeyIds).toHaveLength(1);
        expect(outcome.lockedKeyIds).toEqual(outcome.sealedKeyIds);
      });

      it('is left out once its owner has another key: the older backup, with its key file, is the one that opens', async () => {
        const pair = await makeKey();
        await seal(pair.publicKey);
        await run({}, using());
        await makeKey();
        broken.stat.add(two());
        const outcome = await run({}, using());
        expect(outcome).toMatchObject({ kept: 0, missing: 1, unprotected: 1, sealedKeyIds: [] });
        const catalog = await readVaultCatalog(repository, outcome.stored.snapshot);
        expect(Object.keys(catalog.assets)).toEqual([A1, B1]);
      });

      it('a key file that cannot be read is kept, and known by the key stored', async () => {
        const pair = await makeKey();
        await seal(pair.publicKey);
        const first = await run({}, using());
        const held = await readVaultCatalog(repository, first.stored.snapshot);
        // what is on disk now is not what the backup keeps
        await makeKey();
        broken.read.add(keyPath());
        broken.stat.add(two());
        const outcome = await run({}, using());
        expect(outcome).toMatchObject({ kept: 2, missing: 0, unprotected: 0 });
        expect(outcome.lockedKeyIds).toEqual(first.lockedKeyIds);
        const catalog = await readVaultCatalog(repository, outcome.stored.snapshot);
        expect(catalog.lockedKeys).toEqual(held.lockedKeys);
      });

      it('a key file that is neither read nor kept waits for the clean-up like an original', async () => {
        await makeKey();
        broken.read.add(keyPath());
        await expect(run({}, using())).resolves.toMatchObject({ kept: 0, missing: 1, unprotected: 1 });
      });

      it('still detects a skipped sealed derivative when the prior backup omitted its original and no live key file exists', async () => {
        const pair = generateLockedKeyPair();
        const sidecar = join(media, 'library', 'a', 'one.jpg.xmp');
        const plain = join(root, 'plain-sidecar');
        await writeFile(plain, '<x:xmpmeta/>');
        await rm(sidecar);
        await encryptLockedFile(plain, sidecar, [{ publicKey: pair.publicKey }], {
          assetId: A1,
          kind: 'sidecar',
          originalFileName: 'one.jpg.xmp',
          mime: 'application/xml',
        });
        // Remove the original so the prior catalog keeps only the encrypted derivative without an asset checksum.
        await rm(join(media, 'library', 'a', 'one.jpg'));
        const first = await run({}, using());
        expect(first.sealedKeyIds).toHaveLength(1);
        const firstCatalog = await readVaultCatalog(repository, first.stored.snapshot);
        expect(firstCatalog.assets[A1].checksum).toBeUndefined();
        expect(firstCatalog.assets[A1].fileCreatedAt).toBeDefined();

        // On the next backup the encrypted derivative is skipped (unchanged) and no live key file exists for OWNER.
        const second = await run({}, using());
        expect(second.skipped).toBeGreaterThan(0);
        expect(second.sealedKeyIds).toEqual(first.sealedKeyIds);
      });
    });
  });

  it('leaves out the accounts the licence does not cover', async () => {
    const outcome = await run({ mayUpload: (ownerId) => ownerId === OWNER });
    const catalog = await readVaultCatalog(repository, outcome.stored.snapshot);
    expect(Object.keys(catalog.assets)).toEqual([A1, A2]);
    expect(outcome.summary.originals.map(({ assetId }) => assetId)).toEqual([A1, A2]);
  });

  it('backs up each Locked key file first, and names it in the catalog', async () => {
    await mkdir(join(media, 'locked-keys'), { recursive: true });
    await writeFile(join(media, 'locked-keys', `${OWNER}.json`), '{"not":"a real key file"}');
    const outcome = await run();
    const catalog = await readVaultCatalog(repository, outcome.stored.snapshot);
    expect(catalog.lockedKeys?.[OWNER]).toMatchObject({
      role: 'locked-key',
      objectKey: `locked-keys/${OWNER}.json`,
      sha256: sha256(Buffer.from('{"not":"a real key file"}')),
    });
    expect(outcome.lockedKeyOwners).toEqual([OWNER]);
  });

  it('stores nothing as a backup when it is stopped, and sends none of it again', async () => {
    const stop = new AbortController();
    const using = index();
    using.getAssetDetails.mockImplementationOnce(() => {
      // every file has been read and stored by now; the catalog is being written
      stop.abort(new Error('paused'));
      return Promise.resolve(new Map());
    });
    await expect(run({ signal: stop.signal }, using)).rejects.toThrow('paused');
    expect(await repository.listSnapshots()).toEqual([]);

    repository = await openVault(store.current, keyring);
    sequence = 0;
    const again = await run();
    expect((await repository.listSnapshots()).map(({ key }) => key)).toEqual([again.stored.key]);
    // Only the dump (a new one each run), the trees and the catalog were left to send.
    expect(again.stored.snapshot.stats.storedBytes).toBeLessThan(10_000);
  });

  it('gunzips the database dump in a single pass while measuring its uncompressed size inline', async () => {
    broken.reads.length = 0;
    const outcome = await run();
    const dumpReads = broken.reads.filter((readPath) => readPath.endsWith('.sql.gz'));
    expect(dumpReads).toHaveLength(1);
    expect(outcome.stored.problems).toEqual([]);
    expect(outcome.summary.database).toEqual({
      key: 'database/cloud-backup-frameleaf-db-backup-20261110T030000-v1.0.0-pg19.sql',
      sha256: sha256(SQL),
      size: SQL.length,
    });
    expect((await content(outcome.stored.key, outcome.summary.database!.key)).equals(SQL)).toBe(true);
  });

  it('streams multi-chunk catalogs with exact JSON structure, ordering, albums, people, profiles, and locked keys', async () => {
    await mkdir(join(media, 'locked-keys'), { recursive: true });
    await writeFile(join(media, 'locked-keys', `${OWNER}.json`), '{"not":"a real key file"}');
    const pad = 'x'.repeat(25_000);
    // Return assets out of id order so the in-place fallback sort is exercised too.
    assets = [assets[2], assets[0], assets[1]];
    const using = index();
    using.listAssets
      .mockImplementationOnce(() => Promise.resolve(assets))
      .mockImplementation(() => Promise.resolve([]));
    const baseDetails = using.getAssetDetails.getMockImplementation()!;
    using.getAssetDetails.mockImplementation(async (ids) => {
      const found = await baseDetails(ids);
      for (const [id, item] of found) {
        item.details.description = `${id}:${pad}`;
        if (id === A1) {
          item.details.albums = [
            { id: 'album-1', name: 'Rockies' },
            { id: 'album-2', name: 'Alps' },
          ];
          item.details.faces = [
            {
              personId: 'person-1',
              boundingBoxX1: 0,
              boundingBoxY1: 0,
              boundingBoxX2: 10,
              boundingBoxY2: 10,
              imageWidth: 100,
              imageHeight: 100,
            },
          ] as never;
        }
      }
      return found;
    });
    using.getAlbumRecords.mockResolvedValue(
      new Map([
        [
          'album-1',
          {
            name: 'Rockies',
            description: pad,
            ownerId: OWNER,
            coverAssetId: null,
            order: 'desc' as const,
            sharedUsers: [],
          },
        ],
        [
          'album-2',
          {
            name: 'Alps',
            description: pad,
            ownerId: OWNER,
            coverAssetId: null,
            order: 'desc' as const,
            sharedUsers: [],
          },
        ],
      ]),
    );
    using.getPersonRecords.mockResolvedValue(
      new Map([
        [`${OWNER}:person-1`, { ownerId: OWNER, name: 'Ada', birthDate: null, isHidden: false, isFavorite: true }],
      ]),
    );

    const outcome = await run({}, using);
    const rawCatalog = await content(outcome.stored.key, 'catalog/catalog.json');
    expect(rawCatalog.length).toBeGreaterThan(64 * 1024);
    const catalog = await readVaultCatalog(repository, outcome.stored.snapshot);
    expect(summarizeCatalog(catalog)).toEqual(outcome.summary);
    expect(Object.keys(catalog.assets)).toEqual([A1, A2, B1]);
    expect(catalog.assets[A1].files.map(({ role }) => role)).toEqual(['original', 'sidecar']);
    expect(Object.keys(catalog.profiles)).toEqual([OWNER]);
    expect(Object.keys(catalog.lockedKeys ?? {})).toEqual([OWNER]);
    expect(Object.keys(catalog.albums)).toEqual(['album-1', 'album-2']);
    expect(Object.keys(catalog.people)).toEqual([`${OWNER}:person-1`]);
  });
});
