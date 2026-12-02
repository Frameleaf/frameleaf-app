import { randomUUID } from 'node:crypto';
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { StorageCore } from 'src/cores/storage.core.js';
import { ICloudConfigSchema } from 'src/dtos/icloud-sync.dto.js';
import { ICloudConnection, ICloudResource } from 'src/repositories/icloud-sync.repository.js';
import { ICloudStagingService } from 'src/services/icloud-staging.service.js';
import * as diskUsage from 'src/utils/disk-usage.js';

describe(ICloudStagingService.name, () => {
  let directory: string;
  let root: string;
  let resource: ICloudResource;
  let connection: ICloudConnection;
  let sut: ICloudStagingService;
  const repository = { progress: vi.fn(), get: vi.fn(), useSession: vi.fn() };
  const transport = { download: vi.fn(), decodeSession: vi.fn(), encodeSession: vi.fn() };
  const libraries = { getAll: vi.fn() };
  beforeEach(async () => {
    vi.clearAllMocks();
    directory = await realpath(await mkdtemp(join(tmpdir(), 'icloud-stage-')));
    root = join(directory, 'private-stage');
    vi.stubEnv('FRAMELEAF_ICLOUD_STAGING_PATH', root);
    vi.stubEnv('FRAMELEAF_ICLOUD_FREE_SPACE_BYTES', '0');
    StorageCore.setMediaLocation(join(directory, 'managed'));
    connection = {
      id: randomUUID(),
      ownerId: randomUUID(),
      label: 'test',
      state: 'connected',
      encryptedSession: 'encrypted',
      config: ICloudConfigSchema.parse({}),
      lastError: null,
      nextRunAt: null,
    };
    resource = {
      id: randomUUID(),
      leaseToken: randomUUID(),
      connectionId: connection.id,
      ownerId: connection.ownerId,
      expectedSize: 4,
      library: { area: 'private', zoneID: { zoneName: 'PrimarySync' } },
      fingerprint: 'opaque',
      recordId: 'master',
      resourceKey: 'resOriginalRes',
      stagingPath: null,
    } as ICloudResource;
    repository.progress.mockResolvedValue(true);
    repository.get.mockResolvedValue(connection);
    repository.useSession.mockImplementation(async (_id, _owner, callback) => {
      const result = await callback(connection);
      return result.value;
    });
    libraries.getAll.mockResolvedValue([]);
    transport.download.mockImplementation(() =>
      Promise.resolve({
        stream: Readable.from([Buffer.from('data')]),
        session: { version: 1 },
        fingerprint: 'opaque',
        size: 4,
      }),
    );
    sut = new ICloudStagingService(repository as never, transport as never, libraries as never);
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    await rm(directory, { recursive: true, force: true });
  });

  it('never admits a download when the OS capacity probe fails', async () => {
    vi.spyOn(diskUsage, 'getDiskUsageBigInt').mockRejectedValueOnce(new Error('Filesystem capacity probe failed'));
    await expect(sut.download(connection, resource)).rejects.toThrow('Filesystem capacity probe failed');
    expect(transport.download).not.toHaveBeenCalled();
    expect(repository.progress).not.toHaveBeenCalled();
  });

  it('reads the disk when downloads start, and again only once they have used half that reading', async () => {
    vi.stubEnv('FRAMELEAF_ICLOUD_FREE_SPACE_BYTES', '0');
    // room for four 4-byte downloads; half of it is two
    const read = vi
      .spyOn(diskUsage, 'getDiskUsageBigInt')
      .mockResolvedValue({ total: 100n, free: 16n, available: 16n });
    const item = (id: string) => ({ ...resource, id });
    await sut.download(connection, item('one'));
    await sut.download(connection, item('two'));
    expect(read).toHaveBeenCalledTimes(1);

    // half the reading is counted off: the disk is asked again before the third
    await sut.download(connection, item('three'));
    expect(read).toHaveBeenCalledTimes(2);
    await sut.download(connection, item('four'));
    expect(read).toHaveBeenCalledTimes(2);

    // a disk that really is full refuses, without being asked again right away
    read.mockResolvedValue({ total: 100n, free: 0n, available: 0n });
    await expect(sut.download(connection, item('five'))).rejects.toThrow('staging_disk_full');
    await expect(sut.download(connection, item('six'))).rejects.toThrow('staging_disk_full');
    expect(read).toHaveBeenCalledTimes(3);
  });

  it('cleans up again without complaint when the folder is already gone', async () => {
    const path = await sut.download(connection, resource);
    const staged = { ...resource, stagingPath: path };
    await sut.cleanup(staged);
    await expect(sut.cleanup(staged)).resolves.toBeUndefined();
  });

  it('streams exact bytes, publishes complete only, reuses a crash marker and retains until cleanup', async () => {
    const path = await sut.download(connection, resource);
    expect(await readFile(path, 'utf8')).toBe('data');
    expect(repository.progress).toHaveBeenCalledWith(resource, { status: 'staging', stagingPath: path });
    resource.stagingPath = path;
    expect(await sut.download(connection, resource)).toBe(path);
    expect(transport.download).toHaveBeenCalledTimes(1);
    await sut.cleanup(resource);
    await expect(readFile(path)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('downloads audit bytes through a new private resource and refuses stale authority before reusing its marker', async () => {
    const original = await sut.download(connection, resource);
    const audit = { ...resource, id: randomUUID(), auditRequestId: randomUUID() };
    const allowed = vi.fn().mockResolvedValue(true);
    const path = await sut.download(connection, audit, allowed);
    expect(path).not.toBe(original);
    expect(await readFile(path, 'utf8')).toBe('data');
    expect(transport.download).toHaveBeenCalledTimes(2);
    allowed.mockResolvedValue(false);
    await expect(sut.download(connection, { ...audit, stagingPath: path }, allowed)).rejects.toThrow(
      'audit_authority_changed',
    );
    expect(transport.download).toHaveBeenCalledTimes(2);
    expect(await readFile(original, 'utf8')).toBe('data');
  });

  it('refuses audit certification when authority changes during the streamed download', async () => {
    resource.auditRequestId = randomUUID();
    const allowed = vi.fn().mockResolvedValueOnce(true).mockResolvedValue(false);
    await expect(sut.download(connection, resource, allowed)).rejects.toThrow();
    await expect(readFile(join(root, resource.id, 'complete'))).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('drains an in-flight heartbeat before returning bytes to the recovery commit', async () => {
    let tick!: () => void;
    const timer = vi.spyOn(globalThis, 'setInterval').mockImplementation(((callback: () => void) => {
      tick = callback;
      return 0 as never;
    }) as never);
    const { promise, resolve: release } = Promise.withResolvers<ICloudConnection>();
    repository.get.mockReturnValue(promise);
    transport.download.mockImplementation(() => {
      tick();
      return Promise.resolve({
        stream: Readable.from([Buffer.from('data')]),
        session: { version: 1 },
        fingerprint: 'opaque',
        size: 4,
      });
    });
    let returned = false;
    const download = sut.download(connection, resource).then((path) => {
      returned = true;
      return path;
    });
    try {
      await vi.waitFor(() => expect(repository.progress).toHaveBeenCalledTimes(2));
      await new Promise((resolve) => setImmediate(resolve));
      expect(returned).toBe(false);
    } finally {
      release(connection);
      await download;
      timer.mockRestore();
    }
  });

  it('takes an open staging folder, and rejects an unwritable one, exhausted disk and a revoked lease before transfer', async () => {
    await sut.root();
    // FL-1888: only write access matters; a folder others can read or write is used as it is
    await chmod(root, 0o777);
    await expect(sut.root()).resolves.toBe(root);
    await mkdir(join(root, resource.id), { mode: 0o777 });
    await chmod(join(root, resource.id), 0o777);
    vi.stubEnv('FRAMELEAF_ICLOUD_FREE_SPACE_BYTES', '9223372036854775807');
    await expect(sut.download(connection, resource)).rejects.toThrow('staging_disk_full');
    // root writes anywhere, so the refusal is only seen as another user
    if (process.getuid?.() !== 0) {
      await chmod(root, 0o500);
      await expect(sut.download(connection, resource)).rejects.toThrow('staging_permissions_invalid');
    }
    await chmod(root, 0o700);
    vi.stubEnv('FRAMELEAF_ICLOUD_FREE_SPACE_BYTES', '9223372036854775807');
    await expect(sut.download(connection, resource)).rejects.toThrow('staging_disk_full');
    vi.stubEnv('FRAMELEAF_ICLOUD_FREE_SPACE_BYTES', '0');
    repository.progress.mockResolvedValueOnce(false);
    await expect(sut.download(connection, resource)).rejects.toThrow('lease_changed');
    expect(transport.download).not.toHaveBeenCalled();
    await expect(readFile(join(root, resource.id, 'complete'))).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('rejects truncated and oversized transfers without a complete marker', async () => {
    transport.download.mockResolvedValueOnce({
      stream: Readable.from([Buffer.from('dat')]),
      session: {},
      fingerprint: 'opaque',
      size: 4,
    });
    await expect(sut.download(connection, resource)).rejects.toThrow('source_size_mismatch');
    await expect(readFile(join(root, resource.id, 'complete'))).rejects.toMatchObject({ code: 'ENOENT' });
    transport.download.mockResolvedValueOnce({
      stream: Readable.from([Buffer.from('excess')]),
      session: {},
      fingerprint: 'opaque',
      size: 4,
    });
    await expect(sut.download(connection, resource)).rejects.toThrow('source_size_mismatch');
  });

  it('rejects scanned roots, aliases, malicious resource-directory symlinks and changed fingerprints', async () => {
    libraries.getAll.mockResolvedValue([{ importPaths: [directory] }]);
    await expect(sut.root()).rejects.toThrow('staging_overlaps_library');
    libraries.getAll.mockResolvedValue([]);
    await sut.root();
    const outside = join(directory, 'outside');
    await mkdir(outside);
    await writeFile(join(outside, 'complete'), 'safe');
    await symlink(outside, join(root, resource.id));
    await expect(sut.download(connection, resource)).rejects.toThrow('staging_symlink');
    expect(await readFile(join(outside, 'complete'), 'utf8')).toBe('safe');
    resource.id = randomUUID();
    transport.download.mockResolvedValueOnce({
      stream: Readable.from([Buffer.from('data')]),
      session: {},
      fingerprint: 'changed',
      size: 4,
    });
    await expect(sut.download(connection, resource)).rejects.toThrow('source_identity_changed');
  });

  it('defaults to a private server-owned folder inside the media location', async () => {
    vi.stubEnv('FRAMELEAF_ICLOUD_STAGING_PATH', '');
    libraries.getAll.mockResolvedValue([]);
    await mkdir(join(directory, 'managed'));

    await expect(sut.root()).resolves.toBe(join(directory, 'managed', '.frameleaf-icloud', 'staging'));
  });
});
