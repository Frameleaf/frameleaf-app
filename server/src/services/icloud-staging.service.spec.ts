import { createHash, randomUUID } from 'node:crypto';
import { chmod, mkdir, mkdtemp, readFile, readdir, realpath, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { StorageCore } from 'src/cores/storage.core.js';
import { ICloudConfigSchema } from 'src/dtos/icloud-sync.dto.js';
import { ICloudConnection, ICloudResource } from 'src/repositories/icloud-sync.repository.js';
import { ICloudTransportError } from 'src/repositories/icloud-transport.repository.js';
import {
  ICloudStagingService,
  contiguousBytePrefix,
  coveredByteCount,
  mergeByteRanges,
  missingByteSegments,
} from 'src/services/icloud-staging.service.js';
import * as diskUsage from 'src/utils/disk-usage.js';
import { appleFingerprintHash } from 'src/utils/icloud-identity.js';
import { noteServerStrain } from 'src/utils/server-strain.js';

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

  it('downloads large files in bounded Range segments and assembles exact bytes', async () => {
    sut.segmentBytes = 4;
    sut.resumeBackoffMs = 0;
    const content = Buffer.from('0123456789');
    const large = { ...resource, id: randomUUID(), expectedSize: content.length };
    const ranges: Array<{ start: number; end?: number } | undefined> = [];
    transport.download.mockImplementation((input: { range?: { start: number; end?: number } }) => {
      ranges.push(input.range);
      const start = input.range?.start ?? 0;
      const end = input.range?.end ?? content.length - 1;
      return Promise.resolve({
        stream: Readable.from([content.subarray(start, end + 1)]),
        session: { version: 1 },
        fingerprint: large.fingerprint,
        size: content.length,
        upstreamRanges: 'bytes' as const,
      });
    });

    const path = await sut.download(connection, large);
    expect(await readFile(path)).toEqual(content);
    expect(ranges).toEqual([
      { start: 0, end: 3 },
      { start: 4, end: 7 },
      { start: 8, end: 9 },
    ]);
    // Partial file is unlinked once `complete` is published.
    expect(await readdir(join(root, large.id))).toEqual(['complete']);
  });

  it('resumes from the exact written offset when a stream disconnects mid-transfer', async () => {
    sut.segmentBytes = 100;
    sut.resumeBackoffMs = 0;
    const content = Buffer.from('abcdefghij');
    const item = { ...resource, id: randomUUID(), expectedSize: content.length };
    const ranges: Array<{ start: number; end?: number } | undefined> = [];
    let attempt = 0;
    transport.download.mockImplementation((input: { range?: { start: number; end?: number } }) => {
      attempt++;
      ranges.push(input.range);
      if (attempt === 1) {
        let sent = false;
        const broken = new Readable({
          read() {
            if (!sent) {
              sent = true;
              broken.push(content.subarray(0, 4));
              return;
            }
            const err = Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' });
            broken.destroy(err);
          },
        });
        return Promise.resolve({
          stream: broken,
          session: { version: 1 },
          fingerprint: item.fingerprint,
          size: content.length,
        });
      }
      const start = input.range?.start ?? 0;
      const end = input.range?.end ?? content.length - 1;
      return Promise.resolve({
        stream: Readable.from([content.subarray(start, end + 1)]),
        session: { version: 1 },
        fingerprint: item.fingerprint,
        size: content.length,
      });
    });

    const path = await sut.download(connection, item);
    expect(await readFile(path)).toEqual(content);
    expect(ranges).toEqual([undefined, { start: 4, end: 9 }]);
  });

  it('preserves partial bytes across retries when CloudKit fileChecksum authenticates them, rejects tampered prefixes, fences stale-lease unlinks, and cleans up leftover partials', async () => {
    sut.segmentBytes = 4;
    sut.parallelSegments = 1;
    sut.resumeBackoffMs = 0;
    const content = Buffer.from('0123456789');
    const checksum = (() => {
      const hash = appleFingerprintHash();
      hash.update(content);
      return hash.digest();
    })();
    const withChecksum = (id = randomUUID()): ICloudResource => ({
      ...resource,
      id,
      expectedSize: content.length,
      source: { resource: { fileChecksum: checksum } },
    });
    const item = withChecksum();
    const ranges: Array<{ start: number; end?: number } | undefined> = [];
    let calls = 0;
    transport.download.mockImplementation((input: { range?: { start: number; end?: number } }) => {
      calls++;
      ranges.push(input.range);
      if (calls === 2) {
        return Promise.reject(new ICloudTransportError('rate_limited'));
      }
      const start = input.range?.start ?? 0;
      const end = input.range?.end ?? content.length - 1;
      return Promise.resolve({
        stream: Readable.from([content.subarray(start, end + 1)]),
        session: { version: 1 },
        fingerprint: item.fingerprint,
        size: content.length,
        upstreamRanges: 'bytes' as const,
      });
    });

    await expect(sut.download(connection, item)).rejects.toMatchObject({ code: 'rate_limited' });
    // Partial is kept on disk and stagingPath was not cleared because 4 bytes are staged.
    const entriesAfterFail = await readdir(join(root, item.id));
    expect(entriesAfterFail).toHaveLength(1);
    expect(entriesAfterFail[0]).toMatch(/^resume-[\da-f]{32}\.partial$/);
    expect(repository.progress).not.toHaveBeenCalledWith(item, { stagingPath: null });

    // Retry with a new lease picks up directly at byte 4 and passes full-file Apple checksum verification.
    const retried = { ...item, leaseToken: randomUUID(), stagingPath: join(root, item.id, 'complete') };
    const path = await sut.download(connection, retried);
    expect(await readFile(path)).toEqual(content);
    expect(ranges).toEqual([
      { start: 0, end: 3 },
      { start: 4, end: 7 },
      { start: 4, end: 7 },
      { start: 8, end: 9 },
    ]);

    // A tampered local prefix is rejected by Apple checksum verification before complete is published.
    const tampered = withChecksum();
    transport.download.mockResolvedValueOnce({
      stream: Readable.from([content.subarray(0, 4)]),
      session: { version: 1 },
      fingerprint: tampered.fingerprint,
      size: content.length,
      upstreamRanges: 'bytes' as const,
    });
    transport.download.mockRejectedValueOnce(new ICloudTransportError('rate_limited'));
    await expect(sut.download(connection, tampered)).rejects.toMatchObject({ code: 'rate_limited' });
    const [tamperedPartial] = await readdir(join(root, tampered.id));
    await writeFile(join(root, tampered.id, tamperedPartial), Buffer.from('XXXX'));
    transport.download.mockImplementation((input: { range?: { start: number; end?: number } }) => {
      const start = input.range?.start ?? 0;
      const end = input.range?.end ?? content.length - 1;
      return Promise.resolve({
        stream: Readable.from([content.subarray(start, end + 1)]),
        session: { version: 1 },
        fingerprint: tampered.fingerprint,
        size: content.length,
        upstreamRanges: 'bytes' as const,
      });
    });
    await expect(
      sut.download(connection, {
        ...tampered,
        leaseToken: randomUUID(),
        stagingPath: join(root, tampered.id, 'complete'),
      }),
    ).rejects.toThrow('source_identity_changed');
    expect(await readdir(join(root, tampered.id))).toEqual([]);

    // A stale holder that lost its database lease must NOT unlink the shared resumable partial pathname.
    const fenced = withChecksum();
    repository.progress.mockResolvedValueOnce(true); // initial staging claim
    repository.progress.mockResolvedValueOnce(false); // final lease check fails (another worker took over)
    await expect(sut.download(connection, fenced)).rejects.toThrow('lease_changed');
    expect(await readdir(join(root, fenced.id))).toHaveLength(1);
    repository.progress.mockResolvedValue(true);

    // A partial whose resource terminally fails or leaves selection is swept cleanly by cleanup / cleanupPartial.
    const abandoned = withChecksum();
    transport.download.mockImplementationOnce(() =>
      Promise.resolve({
        stream: Readable.from([content.subarray(0, 4)]),
        session: { version: 1 },
        fingerprint: abandoned.fingerprint,
        size: 10,
        upstreamRanges: 'bytes' as const,
      }),
    );
    transport.download.mockRejectedValueOnce(new ICloudTransportError('rate_limited'));
    await expect(sut.download(connection, abandoned)).rejects.toMatchObject({ code: 'rate_limited' });
    expect(await sut.cleanupPartial({ ...abandoned, stagingPath: join(root, abandoned.id, 'complete') })).toBe(true);
    await expect(readdir(join(root, abandoned.id))).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('drops segmented chunking when upstream reports X-ICloud-Upstream-Ranges: none', async () => {
    sut.segmentBytes = 4;
    sut.resumeBackoffMs = 0;
    const content = Buffer.from('0123456789');
    const item = { ...resource, id: randomUUID(), expectedSize: content.length };
    const ranges: Array<{ start: number; end?: number } | undefined> = [];
    transport.download.mockImplementation((input: { range?: { start: number; end?: number } }) => {
      ranges.push(input.range);
      const start = input.range?.start ?? 0;
      const end = input.range?.end ?? content.length - 1;
      return Promise.resolve({
        stream: Readable.from([content.subarray(start, end + 1)]),
        session: { version: 1 },
        fingerprint: item.fingerprint,
        size: content.length,
        upstreamRanges: 'none' as const,
      });
    });

    const path = await sut.download(connection, item);
    expect(await readFile(path)).toEqual(content);
    expect(ranges).toEqual([
      { start: 0, end: 3 },
      { start: 4, end: 9 },
    ]);
  });

  it('discards partial bytes on resource_changed and never preserves audit partials', async () => {
    sut.segmentBytes = 4;
    sut.parallelSegments = 1;
    sut.resumeBackoffMs = 0;
    const content = Buffer.from('0123456789');
    const changed = { ...resource, id: randomUUID(), expectedSize: content.length };
    transport.download.mockResolvedValueOnce({
      stream: Readable.from([content.subarray(0, 4)]),
      session: { version: 1 },
      fingerprint: changed.fingerprint,
      size: content.length,
      upstreamRanges: 'bytes' as const,
    });
    transport.download.mockRejectedValueOnce(new ICloudTransportError('resource_changed'));

    await expect(sut.download(connection, changed)).rejects.toMatchObject({ code: 'resource_changed' });
    expect(await readdir(join(root, changed.id))).toEqual([]);
    expect(repository.progress).toHaveBeenCalledWith(changed, { stagingPath: null });

    const audit = { ...resource, id: randomUUID(), expectedSize: content.length, auditRequestId: randomUUID() };
    transport.download.mockResolvedValueOnce({
      stream: Readable.from([content.subarray(0, 4)]),
      session: { version: 1 },
      fingerprint: audit.fingerprint,
      size: content.length,
      upstreamRanges: 'bytes' as const,
    });
    transport.download.mockRejectedValueOnce(new ICloudTransportError('rate_limited'));
    await expect(sut.download(connection, audit, () => Promise.resolve(true))).rejects.toMatchObject({
      code: 'rate_limited',
    });
    expect(await readdir(join(root, audit.id))).toEqual([]);
  });

  it('computes single-pass SHA-1 and SHA-256 digests on sequential downloads and clears them once consumed', async () => {
    const content = Buffer.from('single-pass-streamed-media-payload');
    const item = { ...resource, id: randomUUID(), expectedSize: content.length };
    transport.download.mockResolvedValueOnce({
      stream: Readable.from([content.subarray(0, 10), content.subarray(10)]),
      session: { version: 1 },
      fingerprint: item.fingerprint,
      size: content.length,
    });

    const path = await sut.download(connection, item);
    const digests = sut.consumeStagedDigests(path);
    const fileStat = await stat(path);
    expect(digests).toEqual({
      sha1: createHash('sha1').update(content).digest(),
      sha256: createHash('sha256').update(content).digest(),
      sizeInBytes: content.length,
      identity: {
        dev: fileStat.dev,
        ino: fileStat.ino,
        size: fileStat.size,
        mtimeMs: fileStat.mtimeMs,
      },
    });
    expect(sut.consumeStagedDigests(path)).toBeUndefined();
  });

  it('downloads remaining segments in parallel when upstream supports byte ranges and truncates to the contiguous prefix on mid-parallel failure', async () => {
    sut.segmentBytes = 4;
    sut.parallelSegments = 3;
    sut.resumeBackoffMs = 0;
    const content = Buffer.from('0123456789ABCDEF');
    const checksum = (() => {
      const hash = appleFingerprintHash();
      hash.update(content);
      return hash.digest();
    })();
    const item: ICloudResource = {
      ...resource,
      id: randomUUID(),
      expectedSize: content.length,
      source: { resource: { fileChecksum: checksum } },
    };

    let active = 0;
    let peak = 0;
    transport.download.mockImplementation(async (input: { range?: { start: number; end?: number } }) => {
      active++;
      peak = Math.max(peak, active);
      const start = input.range?.start ?? 0;
      const end = input.range?.end ?? content.length - 1;
      // Delay segment 1 slightly so segments 1, 2, 3 overlap concurrently and complete out of order.
      if (start === 4) {
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      active--;
      return {
        stream: Readable.from([content.subarray(start, end + 1)]),
        session: { version: 1 },
        fingerprint: item.fingerprint,
        size: content.length,
        upstreamRanges: 'bytes' as const,
      };
    });

    const path = await sut.download(connection, item);
    expect(await readFile(path)).toEqual(content);
    expect(peak).toBeGreaterThanOrEqual(2);
    // Parallel out-of-order downloads fall back to MediaIntegrityService hashing rather than returning streaming digests.
    expect(sut.consumeStagedDigests(path)).toBeUndefined();

    // If segment 1 (4..7) fails while segment 2 (8..11) already finished, the retained partial is truncated to byte 4.
    const failing: ICloudResource = {
      ...item,
      id: randomUUID(),
      leaseToken: randomUUID(),
    };
    const seg2Done = Promise.withResolvers<void>();
    transport.download.mockImplementation(async (input: { range?: { start: number; end?: number } }) => {
      const start = input.range?.start ?? 0;
      const end = input.range?.end ?? content.length - 1;
      if (start === 4) {
        await seg2Done.promise;
        throw new ICloudTransportError('rate_limited');
      }
      if (start === 8) {
        setTimeout(() => seg2Done.resolve(), 15);
      }
      return {
        stream: Readable.from([content.subarray(start, end + 1)]),
        session: { version: 1 },
        fingerprint: failing.fingerprint,
        size: content.length,
        upstreamRanges: 'bytes' as const,
      };
    });

    await expect(sut.download(connection, failing)).rejects.toMatchObject({ code: 'rate_limited' });
    const filesAfterFailure = (await readdir(join(root, failing.id))).sort();
    expect(filesAfterFailure).toEqual([
      expect.stringMatching(/^resume-[\da-f]{32}\.partial$/),
      expect.stringMatching(/^resume-[\da-f]{32}\.partial\.ranges\.json$/),
    ]);

    // Retrying with the sparse sidecar downloads ONLY the missing gap [4..7] and verifies the full Apple checksum.
    const retryRanges: Array<{ start: number; end?: number }> = [];
    transport.download.mockImplementation((input: { range?: { start: number; end?: number } }) => {
      if (input.range) {
        retryRanges.push(input.range);
      }
      const start = input.range?.start ?? 0;
      const end = input.range?.end ?? content.length - 1;
      return Promise.resolve({
        stream: Readable.from([content.subarray(start, end + 1)]),
        session: { version: 1 },
        fingerprint: failing.fingerprint,
        size: content.length,
        upstreamRanges: 'bytes' as const,
      });
    });

    const completedPath = await sut.download(connection, failing);
    expect(retryRanges).toEqual([{ start: 4, end: 7 }]);
    expect(await readFile(completedPath)).toEqual(content);
    expect(await readdir(join(root, failing.id))).toEqual(['complete']);
  });

  it('merges byte ranges and computes missing segments accurately', () => {
    const merged = mergeByteRanges([
      [8, 12],
      [0, 4],
      [4, 6],
      [10, 14],
    ]);
    expect(merged).toEqual([
      [0, 6],
      [8, 14],
    ]);
    expect(coveredByteCount(merged)).toBe(12);
    expect(contiguousBytePrefix(merged)).toBe(6);
    expect(missingByteSegments(merged, 20, 4)).toEqual([
      { start: 6, end: 7 },
      { start: 14, end: 17 },
      { start: 18, end: 19 },
    ]);
  });

  it('pre-persists the .ranges.json sidecar before spawning parallel sparse workers', async () => {
    sut.segmentBytes = 4;
    sut.parallelSegments = 3;
    sut.resumeBackoffMs = 0;
    const content = Buffer.from('0123456789ABCDEF');
    const checksum = (() => {
      const hash = appleFingerprintHash();
      hash.update(content);
      return hash.digest();
    })();
    const item: ICloudResource = {
      ...resource,
      id: randomUUID(),
      expectedSize: content.length,
      source: { resource: { fileChecksum: checksum } },
    };

    let sidecarSeenBeforeParallelWrite = false;
    let peak = 0;
    let active = 0;
    transport.download.mockImplementation(async (input: { range?: { start: number; end?: number } }) => {
      active++;
      peak = Math.max(peak, active);
      const start = input.range?.start ?? 0;
      const end = input.range?.end ?? content.length - 1;
      if (start >= 4) {
        const files = await readdir(join(root, item.id));
        if (files.some((name) => name.endsWith('.ranges.json'))) {
          sidecarSeenBeforeParallelWrite = true;
        }
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      active--;
      return {
        stream: Readable.from([content.subarray(start, end + 1)]),
        session: { version: 1 },
        fingerprint: item.fingerprint,
        size: content.length,
        upstreamRanges: 'bytes' as const,
      };
    });

    const path = await sut.download(connection, item);
    expect(sidecarSeenBeforeParallelWrite).toBe(true);
    expect(peak).toBeGreaterThanOrEqual(2);
    expect(await readFile(path)).toEqual(content);
  });

  it('stays sequential when bandwidth cap is below 10 Mbps', async () => {
    sut.segmentBytes = 4;
    sut.parallelSegments = 3;
    sut.resumeBackoffMs = 0;
    const content = Buffer.from('0123456789AB');
    const item = { ...resource, id: randomUUID(), expectedSize: content.length };
    let active = 0;
    let peak = 0;
    transport.download.mockImplementation(async (input: { range?: { start: number; end?: number } }) => {
      active++;
      peak = Math.max(peak, active);
      await new Promise((resolve) => setTimeout(resolve, 10));
      active--;
      const start = input.range?.start ?? 0;
      const end = input.range?.end ?? content.length - 1;
      return {
        stream: Readable.from([content.subarray(start, end + 1)]),
        session: { version: 1 },
        fingerprint: item.fingerprint,
        size: content.length,
        upstreamRanges: 'bytes' as const,
      };
    });

    const path = await sut.download(connection, item, undefined, 250_000); // 2 Mbps
    expect(await readFile(path)).toEqual(content);
    expect(peak).toBe(1);
  });

  it('stays sequential instead of opening parallel segments while the server is strained', async () => {
    sut.segmentBytes = 4;
    sut.parallelSegments = 3;
    sut.resumeBackoffMs = 0;
    noteServerStrain();
    const content = Buffer.from('0123456789AB');
    const item = { ...resource, id: randomUUID(), expectedSize: content.length };
    let active = 0;
    let peak = 0;
    transport.download.mockImplementation(async (input: { range?: { start: number; end?: number } }) => {
      active++;
      peak = Math.max(peak, active);
      await new Promise((resolve) => setTimeout(resolve, 10));
      active--;
      const start = input.range?.start ?? 0;
      const end = input.range?.end ?? content.length - 1;
      return {
        stream: Readable.from([content.subarray(start, end + 1)]),
        session: { version: 1 },
        fingerprint: item.fingerprint,
        size: content.length,
        upstreamRanges: 'bytes' as const,
      };
    });

    const path = await sut.download(connection, item);
    expect(await readFile(path)).toEqual(content);
    expect(peak).toBe(1);
    expect(sut.consumeStagedDigests(path)).toBeDefined();
  });

  it('tracks live byte progress in activeTransfersFor during a download and clears it on completion', async () => {
    const content = Buffer.from('0123456789abcdef');
    const item: ICloudResource = {
      ...resource,
      id: randomUUID(),
      expectedSize: content.length,
      source: { originalFileName: '/nested/path/IMG_50GB.MOV' },
    };
    const gate = Promise.withResolvers<void>();
    const chunk1Sent = Promise.withResolvers<void>();
    transport.download.mockImplementationOnce(() => {
      const stream = new Readable({
        read() {},
      });
      stream.push(content.subarray(0, 8));
      setTimeout(() => chunk1Sent.resolve(), 15);
      void gate.promise.then(() => {
        stream.push(content.subarray(8));
        stream.push(null);
      });
      return Promise.resolve({
        stream,
        session: { version: 1 },
        fingerprint: item.fingerprint,
        size: content.length,
      });
    });

    const downloading = sut.download(connection, item);
    await chunk1Sent.promise;
    expect(sut.activeTransfersFor(connection.id)).toEqual([
      {
        fileName: 'IMG_50GB.MOV',
        bytesReceived: 8,
        expectedSize: content.length,
        bytesPerSec: expect.any(Number),
        etaSeconds: null,
      },
    ]);
    gate.resolve();
    const path = await downloading;
    expect(await readFile(path)).toEqual(content);
    expect(sut.activeTransfersFor(connection.id)).toEqual([]);
  });

  it('removes stale .ranges.json sidecar once sequential gap-fill makes completedRanges contiguous', async () => {
    sut.segmentBytes = 4;
    sut.parallelSegments = 1;
    sut.resumeBackoffMs = 0;
    const content = Buffer.from('0123456789ABCDEF');
    const checksum = (() => {
      const hash = appleFingerprintHash();
      hash.update(content);
      return hash.digest();
    })();
    const item: ICloudResource = {
      ...resource,
      id: randomUUID(),
      expectedSize: content.length,
      source: { resource: { fileChecksum: checksum } },
    };

    // Seed a sparse partial with [0..4) and [8..12) complete, and gap [4..8) missing (file size = 12).
    const partialName = `resume-${createHash('sha256').update(`${item.fingerprint}\0${item.expectedSize}`).digest('hex').slice(0, 32)}.partial`;
    const itemDir = join(root, item.id);
    const { mkdir } = await import('node:fs/promises');
    await mkdir(itemDir, { recursive: true, mode: 0o700 });
    const sparseBuffer = Buffer.alloc(12, 0);
    content.subarray(0, 4).copy(sparseBuffer, 0);
    content.subarray(8, 12).copy(sparseBuffer, 8);
    await writeFile(join(itemDir, partialName), sparseBuffer);
    await writeFile(
      join(itemDir, `${partialName}.ranges.json`),
      JSON.stringify({
        version: 1,
        fingerprint: item.fingerprint,
        expectedSize: item.expectedSize,
        ranges: [
          [0, 4],
          [8, 12],
        ],
      }),
    );

    // First retry fills gap [4..7] sequentially (merging to contiguous [0, 12]), then fails on [12..15].
    transport.download.mockImplementation((input: { range?: { start: number; end?: number } }) => {
      const start = input.range?.start ?? 0;
      const end = input.range?.end ?? content.length - 1;
      if (start === 12) {
        return Promise.reject(new ICloudTransportError('rate_limited'));
      }
      return Promise.resolve({
        stream: Readable.from([content.subarray(start, end + 1)]),
        session: { version: 1 },
        fingerprint: item.fingerprint,
        size: content.length,
        upstreamRanges: 'bytes' as const,
      });
    });

    await expect(sut.download(connection, item)).rejects.toMatchObject({ code: 'rate_limited' });
    // Stale sidecar must be removed once [0, 12] is contiguous and matches file size.
    expect(await readdir(itemDir)).toEqual([partialName]);

    // Second retry should fetch ONLY [12..15] instead of re-fetching [4..7] from a stale sidecar.
    const secondRetryRanges: Array<{ start: number; end?: number }> = [];
    transport.download.mockImplementation((input: { range?: { start: number; end?: number } }) => {
      if (input.range) {
        secondRetryRanges.push(input.range);
      }
      const start = input.range?.start ?? 0;
      const end = input.range?.end ?? content.length - 1;
      return Promise.resolve({
        stream: Readable.from([content.subarray(start, end + 1)]),
        session: { version: 1 },
        fingerprint: item.fingerprint,
        size: content.length,
        upstreamRanges: 'bytes' as const,
      });
    });

    const completedPath = await sut.download(connection, { ...item, leaseToken: randomUUID() });
    expect(secondRetryRanges).toEqual([{ start: 12, end: 15 }]);
    expect(await readFile(completedPath)).toEqual(content);
  });

  it('keeps a fully downloaded file when the last database step fails', async () => {
    const content = Buffer.from('downloaded-in-full');
    const hash = appleFingerprintHash();
    hash.update(content);
    const item: ICloudResource = {
      ...resource,
      id: randomUUID(),
      expectedSize: content.length,
      source: { resource: { fileChecksum: hash.digest() } },
    };
    transport.download.mockResolvedValue({
      stream: Readable.from([content]),
      session: { version: 1 },
      fingerprint: item.fingerprint,
      size: content.length,
      upstreamRanges: 'bytes' as const,
    });
    // the first call starts the download; the last one, before the file gets its final name, is refused a lock
    repository.progress.mockResolvedValueOnce(true).mockRejectedValue(new Error('lock_timeout'));
    await expect(sut.download(connection, item)).rejects.toThrow('lock_timeout');
    expect(await readdir(join(root, item.id))).toEqual([expect.stringMatching(/^resume-[\da-f]{32}\.partial$/)]);

    repository.progress.mockReset().mockResolvedValue(true);
    expect(await readFile(await sut.download(connection, item))).toEqual(content);
    expect(transport.download).toHaveBeenCalledOnce();
  });

  it('promotes a complete sequential partial without sidecar after verifying Apple checksum, and rejects zero-byte resources', async () => {
    const content = Buffer.from('already-complete-before-crash');
    const checksum = (() => {
      const hash = appleFingerprintHash();
      hash.update(content);
      return hash.digest();
    })();
    const item: ICloudResource = {
      ...resource,
      id: randomUUID(),
      expectedSize: content.length,
      source: { resource: { fileChecksum: checksum } },
    };
    const partialName = `resume-${createHash('sha256').update(`${item.fingerprint}\0${item.expectedSize}`).digest('hex').slice(0, 32)}.partial`;
    const itemDir = join(root, item.id);
    const { mkdir } = await import('node:fs/promises');
    await mkdir(itemDir, { recursive: true, mode: 0o700 });
    await writeFile(join(itemDir, partialName), content);

    const path = await sut.download(connection, item);
    expect(transport.download).not.toHaveBeenCalled();
    expect(await readFile(path)).toEqual(content);

    await expect(sut.download(connection, { ...resource, id: randomUUID(), expectedSize: 0 })).rejects.toThrow(
      'staging_resource_empty',
    );
  });

  it('refreshes in-flight download bandwidth cap from heartbeat connection config without aborting the lease', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    try {
      const content = Buffer.from('0123456789abcdef');
      const item: ICloudResource = {
        ...resource,
        id: randomUUID(),
        expectedSize: content.length,
      };
      const acquireSpy = vi
        .spyOn(
          (sut as unknown as { bandwidth: { acquire: (...args: unknown[]) => Promise<void> } }).bandwidth,
          'acquire',
        )
        .mockResolvedValue(undefined);
      const gate = Promise.withResolvers<void>();
      const firstChunkSeen = Promise.withResolvers<void>();
      transport.download.mockImplementationOnce(() => {
        const stream = new Readable({ read() {} });
        stream.push(content.subarray(0, 8));
        setImmediate(() => firstChunkSeen.resolve());
        void gate.promise.then(() => {
          stream.push(content.subarray(8));
          stream.push(null);
        });
        return Promise.resolve({
          stream,
          session: { version: 1 },
          fingerprint: item.fingerprint,
          size: content.length,
        });
      });

      const updatedConnection: ICloudConnection = {
        ...connection,
        config: { ...connection.config, maxBandwidthMbps: 16 },
      };
      repository.get.mockResolvedValueOnce(updatedConnection);

      const downloading = sut.download(connection, item);
      await firstChunkSeen.promise;
      expect(acquireSpy).toHaveBeenCalledWith(8, expect.anything(), undefined);

      // Heartbeat reads the newly saved bandwidth cap while keeping the lease intact.
      await vi.advanceTimersByTimeAsync(60_000);
      gate.resolve();
      const path = await downloading;
      expect(await readFile(path)).toEqual(content);
      expect(acquireSpy).toHaveBeenLastCalledWith(8, expect.anything(), {
        key: connection.id,
        bytesPerSec: 2_000_000,
      });
    } finally {
      vi.useRealTimers();
    }
  });
});
