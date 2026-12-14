import { Kysely } from 'kysely';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { chmod, mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { StorageCore } from 'src/cores/storage.core.js';
import { AssetFileType, AssetType, JobName, JobStatus, StorageFolder, SystemMetadataKey } from 'src/enum.js';
import { AlbumRepository } from 'src/repositories/album.repository.js';
import { AssetJobRepository } from 'src/repositories/asset-job.repository.js';
import { AssetRepository } from 'src/repositories/asset.repository.js';
import { ConfigRepository } from 'src/repositories/config.repository.js';
import { CryptoRepository } from 'src/repositories/crypto.repository.js';
import { DatabaseRepository } from 'src/repositories/database.repository.js';
import { EventRepository } from 'src/repositories/event.repository.js';
import { JobRepository } from 'src/repositories/job.repository.js';
import { LibraryRepository } from 'src/repositories/library.repository.js';
import { LoggingRepository } from 'src/repositories/logging.repository.js';
import { MetadataRepository } from 'src/repositories/metadata.repository.js';
import { MoveRepository } from 'src/repositories/move.repository.js';
import { PersonRepository } from 'src/repositories/person.repository.js';
import { PhysicalFileRepository } from 'src/repositories/physical-file.repository.js';
import { StorageRepository } from 'src/repositories/storage.repository.js';
import { SystemMetadataRepository } from 'src/repositories/system-metadata.repository.js';
import { UserRepository } from 'src/repositories/user.repository.js';
import { DB } from 'src/schema/index.js';
import { AssetMediaService } from 'src/services/asset-media.service.js';
import { BaseService } from 'src/services/base.service.js';
import { MetadataService } from 'src/services/metadata.service.js';
import { StorageTemplateService } from 'src/services/storage-template.service.js';
import { clearConfigCache } from 'src/utils/config.js';
import { newMediumService } from 'test/medium.factory.js';
import { factory } from 'test/small.factory.js';
import { getKyselyDB } from 'test/utils.js';

// FL-2140: what Replace XMP sidecar leaves on disk, with the real services, database and files
const xmp = (description: string) =>
  Buffer.from(
    `<x:xmpmeta xmlns:x="adobe:ns:meta/"><rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">` +
      `<rdf:Description xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:description><rdf:Alt>` +
      `<rdf:li xml:lang="x-default">${description}</rdf:li></rdf:Alt></dc:description></rdf:Description>` +
      `</rdf:RDF></x:xmpmeta>`,
  );

let database: Kysely<DB>;
let media: string;
let previousMedia: string | undefined;

beforeAll(async () => {
  database = await getKyselyDB();
});

beforeEach(async () => {
  try {
    previousMedia = StorageCore.getMediaLocation();
  } catch {
    previousMedia = undefined;
  }
  media = await mkdtemp(join(tmpdir(), 'fl2140-'));
  StorageCore.setMediaLocation(media);
  StorageCore.reset();
  clearConfigCache();
});

afterEach(async () => {
  vi.restoreAllMocks();
  StorageCore.reset();
  clearConfigCache();
  if (previousMedia) {
    StorageCore.setMediaLocation(previousMedia);
  }
  await rm(media, { recursive: true, force: true });
});

const setup = async () => {
  const real = [
    AlbumRepository,
    AssetJobRepository,
    AssetRepository,
    ConfigRepository,
    CryptoRepository,
    DatabaseRepository,
    LibraryRepository,
    MetadataRepository,
    MoveRepository,
    PersonRepository,
    PhysicalFileRepository,
    StorageRepository,
    SystemMetadataRepository,
    UserRepository,
  ];
  const make = <T extends typeof BaseService>(Service: T) => {
    const made = newMediumService(Service as never, {
      database,
      real,
      mock: [EventRepository, JobRepository, LoggingRepository],
    });
    made.ctx.getMock(JobRepository).queue.mockResolvedValue();
    made.ctx.getMock(JobRepository).queueInTransaction.mockResolvedValue(undefined as never);
    return made as { sut: InstanceType<T>; ctx: typeof made.ctx };
  };
  // first, so the storage core moves files with this one's repositories
  const template = make(StorageTemplateService);
  const upload = make(AssetMediaService);
  const metadata = make(MetadataService);

  const { ctx } = template;
  await database
    .insertInto('system_metadata')
    .values({ key: SystemMetadataKey.SystemConfig, value: { storageTemplate: { enabled: true } } as never })
    .onConflict((oc) => oc.column('key').doUpdateSet((eb) => ({ value: eb.ref('excluded.value') })))
    .execute();
  template.sut.onConfigInit({
    newConfig: { storageTemplate: { template: '{{y}}/{{y}}-{{MM}}-{{dd}}/{{filename}}' } },
  } as never);

  const { user } = await ctx.newUser();
  const auth = factory.auth({ user: { id: user.id } });
  const uploads = join(media, StorageFolder.Upload);

  const newPhoto = async (dto: { originalPath: string; sidecar?: string; libraryId?: string }) => {
    const bytes = Buffer.from(`photo ${randomUUID()}`);
    await mkdir(dirname(dto.originalPath), { recursive: true });
    await writeFile(dto.originalPath, bytes);
    const { asset } = await ctx.newAsset({
      ownerId: user.id,
      type: AssetType.Image,
      originalPath: dto.originalPath,
      originalFileName: 'Red jeep at sunset.jpg',
      checksum: createHash('sha256').update(bytes).digest(),
      fileCreatedAt: new Date('2026-08-22T12:00:00Z'),
      localDateTime: new Date('2026-08-22T12:00:00Z'),
      ...(dto.libraryId && { libraryId: dto.libraryId, isExternal: true }),
    });
    await ctx.newExif({ assetId: asset.id, fileSizeInByte: bytes.length });
    if (dto.sidecar) {
      await writeFile(dto.sidecar, xmp('first'));
      await ctx.newAssetFile({ assetId: asset.id, type: AssetFileType.Sidecar, path: dto.sidecar });
    }
    return asset.id;
  };

  const sidecarPath = async (assetId: string) => {
    const row = await database
      .selectFrom('asset_file')
      .select('path')
      .where('assetId', '=', assetId)
      .where('type', '=', AssetFileType.Sidecar)
      .executeTakeFirst();
    return row?.path;
  };
  const move = (id: string) => template.sut.handleMigrationSingle({ id });

  return {
    template,
    upload,
    metadata,
    user,
    uploads,
    newPhoto,
    sidecarPath,
    move,
    /** A photo uploaded with a sidecar and sorted by the storage template. */
    newSortedPhoto: async () => {
      const folder = join(uploads, user.id, 'aa', 'bb');
      const id = await newPhoto({ originalPath: join(folder, 'up.jpg'), sidecar: join(folder, 'up.xmp') });
      await move(id);
      const photo = join(media, StorageFolder.Library, user.id, '2026/2026-08-22/Red jeep at sunset.jpg');
      expect(await sidecarPath(id)).toBe(`${photo}.xmp`);
      return { id, photo, sidecar: `${photo}.xmp` };
    },
    /** Replaces the sidecar and runs what follows the metadata read: the backup goes, then the storage move. */
    replace: async (id: string, description: string) => {
      const { queueInTransaction } = upload.ctx.getMock(JobRepository);
      queueInTransaction.mockClear();
      await upload.sut.replaceSidecar(auth, id, xmp(description), false);
      expect(queueInTransaction).toHaveBeenCalledTimes(1);
      const job = queueInTransaction.mock.calls[0][1] as { name: JobName; data: { replacementSidecar: string } };
      expect(job.name).toBe(JobName.AssetExtractMetadata);
      expect(existsSync(`${job.data.replacementSidecar}.bak`)).toBe(true);
      await rm(`${job.data.replacementSidecar}.bak`);
      await move(id);
    },
    replaceOnly: (id: string, description: string) => upload.sut.replaceSidecar(auth, id, xmp(description), false),
    describe: async (id: string, description: string) => {
      await metadata.ctx.get(AssetRepository).upsertExif({
        exif: { assetId: id, description, lockedProperties: ['description'] },
        lockedPropertiesBehavior: 'append',
      });
      await expect(metadata.sut.handleSidecarWrite({ id })).resolves.toBe(JobStatus.Success);
    },
    /** The state a replace left before this fix: the row names a copy in the upload folder, the old file stays. */
    strand: async (id: string, description: string) => {
      const folder = StorageCore.getNestedFolder(StorageFolder.Upload, user.id, id);
      const copy = join(folder, `${id}-${randomUUID()}.xmp`);
      await mkdir(folder, { recursive: true });
      await writeFile(copy, xmp(description));
      // the row is written after the old sidecar was, also when the database's clock is a little behind
      await delay(1500);
      await template.ctx.get(AssetRepository).upsertFile({ assetId: id, type: AssetFileType.Sidecar, path: copy });
      return copy;
    },
    description: async (path: string) =>
      (await metadata.ctx.get(MetadataRepository).readTags(path)).Description as string | undefined,
  };
};

const filesIn = async (folder: string) => {
  const entries = await readdir(folder, { recursive: true, withFileTypes: true }).catch(() => []);
  return entries.filter((entry) => entry.isFile()).map((entry) => join(entry.parentPath, entry.name));
};

describe('Replace XMP sidecar (FL-2140)', () => {
  it('puts the replacement beside the photo, with the storage template on', async () => {
    const t = await setup();
    const { id, photo, sidecar } = await t.newSortedPhoto();
    await chmod(sidecar, 0o664);

    await t.replace(id, 'second');

    expect(await t.sidecarPath(id)).toBe(sidecar);
    expect(await readFile(sidecar)).toEqual(xmp('second'));
    expect((await stat(sidecar)).mode & 0o777).toBe(0o664);
    expect((await filesIn(dirname(photo))).toSorted()).toEqual([photo, sidecar]);
    expect(await filesIn(t.uploads)).toEqual([]);
  });

  it('writes a later edit to the sidecar beside the photo', async () => {
    const t = await setup();
    const { id, sidecar } = await t.newSortedPhoto();

    await t.replace(id, 'second');
    await t.describe(id, 'typed in Frameleaf');

    expect(await t.sidecarPath(id)).toBe(sidecar);
    expect(await t.description(sidecar)).toBe('typed in Frameleaf');
    expect(await filesIn(t.uploads)).toEqual([]);
  });

  it('leaves nothing behind when the sidecar is replaced twice', async () => {
    const t = await setup();
    const { id, photo, sidecar } = await t.newSortedPhoto();

    await t.replace(id, 'second');
    await t.replace(id, 'third');

    expect(await readFile(sidecar)).toEqual(xmp('third'));
    expect((await filesIn(dirname(photo))).toSorted()).toEqual([photo, sidecar]);
    expect(await filesIn(t.uploads)).toEqual([]);
  });

  it('files a first sidecar beside the photo, and never onto a file it does not know', async () => {
    const t = await setup();
    const originalPath = join(t.uploads, t.user.id, 'cc', 'dd', 'up.jpg');
    const id = await t.newPhoto({ originalPath });
    await t.move(id);
    const sidecar = join(media, StorageFolder.Library, t.user.id, '2026/2026-08-22/Red jeep at sunset.jpg.xmp');
    await writeFile(sidecar, xmp('not from Frameleaf'));
    await delay(1500);

    await t.replaceOnly(id, 'attached');
    await t.move(id);
    expect(await readFile(sidecar)).toEqual(xmp('not from Frameleaf'));
    expect(await readFile((await t.sidecarPath(id))!)).toEqual(xmp('attached'));

    await rm(sidecar);
    await t.move(id);
    expect(await t.sidecarPath(id)).toBe(sidecar);
    expect(await readFile(sidecar)).toEqual(xmp('attached'));
    expect(await filesIn(t.uploads)).toEqual([]);
  });

  describe('when the replace fails', () => {
    it('keeps the old sidecar when the job cannot be queued', async () => {
      const t = await setup();
      const { id, photo, sidecar } = await t.newSortedPhoto();
      t.upload.ctx.getMock(JobRepository).queueInTransaction.mockRejectedValue(new Error('no queue'));

      await expect(t.replaceOnly(id, 'second')).rejects.toThrow('no queue');

      expect(await t.sidecarPath(id)).toBe(sidecar);
      expect(await readFile(sidecar)).toEqual(xmp('first'));
      expect((await filesIn(dirname(photo))).toSorted()).toEqual([photo, sidecar]);
      expect(await filesIn(t.uploads)).toEqual([]);
    });

    it('puts the old sidecar back when the change cannot be saved after the file was placed', async () => {
      const t = await setup();
      const { id, photo, sidecar } = await t.newSortedPhoto();
      const repository = (t.upload.sut as unknown as { databaseRepository: DatabaseRepository }).databaseRepository;
      const lock = repository.withAssetSidecarLock.bind(repository);
      vi.spyOn(repository, 'withAssetSidecarLock').mockImplementationOnce((assetId, callback) =>
        lock(assetId, async (tx) => {
          await callback(tx);
          expect(await readFile(sidecar)).toEqual(xmp('second'));
          throw new Error('commit failed');
        }),
      );

      await expect(t.replaceOnly(id, 'second')).rejects.toThrow('commit failed');

      expect(await readFile(sidecar)).toEqual(xmp('first'));
      expect((await filesIn(dirname(photo))).toSorted()).toEqual([photo, sidecar]);
      expect(await filesIn(t.uploads)).toEqual([]);
    });
  });

  it('leaves the source folder of a read-only external library unchanged', async () => {
    const t = await setup();
    const source = join(media, 'camera-share');
    const { id: libraryId } = await t.template.ctx.get(LibraryRepository).create({
      ownerId: t.user.id,
      name: 'Share',
      importPaths: [source],
      exclusionPatterns: [],
      readOnly: true,
    });
    const photo = join(source, 'a.jpg');
    const id = await t.newPhoto({ originalPath: photo, sidecar: `${photo}.xmp`, libraryId });
    const before = await stat(`${photo}.xmp`);

    await t.replace(id, 'second');
    await t.describe(id, 'typed in Frameleaf');
    await t.replace(id, 'third');

    expect((await filesIn(source)).toSorted()).toEqual([photo, `${photo}.xmp`]);
    expect(await readFile(`${photo}.xmp`)).toEqual(xmp('first'));
    expect((await stat(`${photo}.xmp`)).ctimeMs).toBe(before.ctimeMs);
    const copy = (await t.sidecarPath(id))!;
    expect(await readFile(copy)).toEqual(xmp('third'));
    expect(await filesIn(t.uploads)).toEqual([copy]);
  });

  it('never writes over a sidecar another photo uses too', async () => {
    const t = await setup();
    const { id, sidecar } = await t.newSortedPhoto();
    const other = await t.newPhoto({ originalPath: join(t.uploads, t.user.id, 'ee', 'ff', 'other.jpg') });
    await t.template.ctx.newAssetFile({ assetId: other, type: AssetFileType.Sidecar, path: sidecar });

    await t.replaceOnly(other, 'second');

    expect(await readFile(sidecar)).toEqual(xmp('first'));
    expect(await t.sidecarPath(id)).toBe(sidecar);
    expect(await readFile((await t.sidecarPath(other))!)).toEqual(xmp('second'));
  });

  describe('a photo an earlier version left with its replacement in the upload folder', () => {
    it('is repaired by the next storage move, which keeps a copy of the old sidecar', async () => {
      const t = await setup();
      const { id, sidecar } = await t.newSortedPhoto();
      const copy = await t.strand(id, 'second');

      await t.move(id);

      expect(await t.sidecarPath(id)).toBe(sidecar);
      expect(await readFile(sidecar)).toEqual(xmp('second'));
      const kept = copy.replace(/\.xmp$/, '.former.xmp');
      expect(await filesIn(t.uploads)).toEqual([kept]);
      expect(await readFile(kept)).toEqual(xmp('first'));
      await expect(
        database.selectFrom('move_history').selectAll().where('entityId', '=', id).execute(),
      ).resolves.toEqual([]);
    });

    it('is left alone when the old sidecar changed since', async () => {
      const t = await setup();
      const { id, sidecar } = await t.newSortedPhoto();
      const copy = await t.strand(id, 'second');
      await delay(1500);
      await writeFile(sidecar, xmp('edited in Lightroom'));

      await t.move(id);

      expect(await readFile(sidecar)).toEqual(xmp('edited in Lightroom'));
      expect(await t.sidecarPath(id)).toBe(copy);
      expect(await filesIn(t.uploads)).toEqual([copy]);
    });

    it.each(['rename', 'save'])('keeps both files when the move fails (%s)', async (step) => {
      const t = await setup();
      const { id, photo, sidecar } = await t.newSortedPhoto();
      const copy = await t.strand(id, 'second');
      const failure = new Error('storage said no');
      if (step === 'rename') {
        vi.spyOn(t.template.ctx.get(StorageRepository), 'rename').mockRejectedValue(failure);
      } else {
        const repository = t.template.ctx.get(AssetRepository) as unknown as { saveMovedPath: () => Promise<void> };
        vi.spyOn(repository, 'saveMovedPath').mockRejectedValue(failure);
      }

      await t.move(id);

      expect(await readFile(sidecar)).toEqual(xmp('first'));
      expect(await readFile(copy)).toEqual(xmp('second'));
      expect(await t.sidecarPath(id)).toBe(copy);
      expect((await filesIn(dirname(photo))).toSorted()).toEqual([photo, sidecar]);
      expect(await filesIn(t.uploads)).toEqual([copy]);

      vi.restoreAllMocks();
      await t.move(id);
      expect(await readFile(sidecar)).toEqual(xmp('second'));
      expect(await t.sidecarPath(id)).toBe(sidecar);
    });
  });
});
