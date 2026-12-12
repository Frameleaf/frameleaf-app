import { createHash } from 'node:crypto';
import { link, mkdir, mkdtemp, open, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  INERT_ORIGINAL_FOLDER,
  MEDIA_CONCURRENCY,
  assertMediaPolicy,
  isUnsafeImportPath,
  lostOriginalPath,
  lostOriginalReason,
  mapInOrder,
  mapMediaPath,
  pathChecksum,
  prepareVerifiedMediaRoots,
  verifyMediaFile,
  verifyMediaRoots,
} from 'src/immich-import/media.js';

describe('isUnsafeImportPath', () => {
  const roots = [{ source: '/immich', target: '/data' }];
  it('refuses system folders, the media folder and anything above it', () => {
    for (const path of [
      '/',
      '/etc',
      '/etc/ssl',
      '/proc/1',
      '/sys',
      '/run/secrets',
      '/data',
      '/data/upload',
      'x',
      '/a/../etc',
    ]) {
      expect(isUnsafeImportPath(path, roots)).toBe(true);
    }
  });
  it('keeps an ordinary library folder', () => {
    expect(isUnsafeImportPath('/mnt/photos', roots)).toBe(false);
    expect(isUnsafeImportPath('/database', roots)).toBe(false);
  });
});

describe('offline media verification', () => {
  let directory: string;
  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), 'frameleaf-import-'));
    await mkdir(join(directory, 'source'));
    await mkdir(join(directory, 'target'));
  });
  afterEach(async () => rm(directory, { recursive: true, force: true }));

  const manager = {
    mode: 'manager-in-place' as const,
    authority: 'frameleaf-manager' as const,
    operationId: 'operation-1',
    deploymentId: 'deployment-1',
  };

  it('keeps originals that are lost, changed or unmapped, but never an unmounted root or an uncopied file', async () => {
    const source = join(directory, 'source');
    const target = join(directory, 'target');
    const roots = [{ source, target }];
    const lost = join(source, 'upload', 'user', 'lost.jpg');
    const failure = (path: string, checksum?: string, algorithm?: string) =>
      verifyMediaFile(path, roots, checksum, algorithm).catch((error: unknown) => error);

    // Empty roots look like a mount that never came up.
    await expect(lostOriginalReason(await failure(lost), lost, roots)).resolves.toBeNull();

    await writeFile(join(source, '.immich'), '');
    await writeFile(join(target, '.immich'), '');
    await expect(lostOriginalReason(await failure(lost), lost, roots)).resolves.toBe('missing');
    expect(lostOriginalPath(lost, 'missing', roots)).toBe(join(target, 'upload', 'user', 'lost.jpg'));

    // Present in Immich but not copied to the destination: the import must still stop.
    const uncopied = join(source, 'kept.jpg');
    await writeFile(uncopied, 'bytes');
    await expect(lostOriginalReason(await failure(uncopied), uncopied, roots)).resolves.toBeNull();

    // Bytes no longer match what Immich recorded.
    await writeFile(join(target, 'kept.jpg'), 'bytes');
    const changed = await failure(uncopied, 'ff'.repeat(20), 'sha1');
    await expect(lostOriginalReason(changed, uncopied, roots)).resolves.toBe('changed');

    const outside = join(directory, 'elsewhere', 'photo.jpg');
    await expect(lostOriginalReason(await failure(outside), outside, roots)).resolves.toBe('unmapped');
    // An uploaded original outside every media folder can never point at a server file.
    expect(lostOriginalPath(outside, 'unmapped', roots)).toBe(`${INERT_ORIGINAL_FOLDER}/${pathChecksum(outside)}`);
    // An external library's own folder is kept, so mounting it later reconnects the item.
    expect(lostOriginalPath(outside, 'unmapped', roots, undefined, [join(directory, 'elsewhere')])).toBe(outside);
    for (const folders of [['/'], ['/etc'], [target], [directory], ['relative'], [outside]]) {
      expect(lostOriginalPath(outside, 'unmapped', roots, undefined, folders)).toMatch(INERT_ORIGINAL_FOLDER);
    }
    expect(lostOriginalPath('/etc/shadow', 'unmapped', roots, undefined, ['/'])).toMatch(INERT_ORIGINAL_FOLDER);
    const climbing = `${join(directory, 'elsewhere')}/../secret`;
    expect(lostOriginalPath(climbing, 'unmapped', roots, undefined, [join(directory, 'elsewhere')])).toMatch(
      INERT_ORIGINAL_FOLDER,
    );

    const inPlace = [{ source, target: source }];
    await expect(lostOriginalReason(await failure(lost), lost, inPlace, manager)).resolves.toBe('missing');
  });

  it('validates empty independent roots and preserves same-path nested Manager mounts', async () => {
    const source = join(directory, 'source');
    const target = join(directory, 'target');
    await expect(verifyMediaRoots([{ source, target }])).resolves.toBeUndefined();
    await expect(verifyMediaRoots([{ source, target }], { mode: 'independent-copy' })).resolves.toBeUndefined();
    await expect(verifyMediaRoots([{ source, target: source }])).rejects.toThrow('INDEPENDENT_COPY');
    await symlink(source, join(directory, 'alias'));
    await expect(verifyMediaRoots([{ source, target: join(directory, 'alias') }])).rejects.toThrow('INDEPENDENT_COPY');
    const nested = join(source, 'nested');
    await mkdir(nested);
    await expect(verifyMediaRoots([{ source, target: nested }])).rejects.toThrow('INDEPENDENT_COPY');
    await expect(verifyMediaRoots([{ source: nested, target: source }])).rejects.toThrow('INDEPENDENT_COPY');
    await expect(
      verifyMediaRoots([
        { source, target },
        { source: target, target: nested },
      ]),
    ).rejects.toThrow('INDEPENDENT_COPY');
    await expect(
      verifyMediaRoots(
        [
          { source, target: source },
          { source: nested, target: nested },
        ],
        manager,
      ),
    ).resolves.toBeUndefined();
  });

  it('rejects noncanonical, overlapping and nondirectory roots without requiring a media row', async () => {
    const source = join(directory, 'source');
    const target = join(directory, 'target');
    await expect(verifyMediaRoots([{ source: 'relative', target }])).rejects.toThrow('UNSAFE_MEDIA_ROOT');
    await expect(verifyMediaRoots([{ source: `${source}/../source`, target }])).rejects.toThrow('UNSAFE_MEDIA_ROOT');
    await expect(
      verifyMediaRoots([
        { source, target },
        { source, target },
      ]),
    ).rejects.toThrow('AMBIGUOUS');
    await writeFile(join(directory, 'file'), 'not a directory');
    await expect(verifyMediaRoots([{ source, target: join(directory, 'file') }])).rejects.toThrow('DIRECTORY');
  });

  it('retains Manager media at exactly the same path, identified by its file identity, without reading it', async () => {
    const root = join(directory, 'source');
    const path = join(root, 'photo.jpg');
    await writeFile(path, 'original');
    const roots = [{ source: root, target: root }];
    const receipt = vi.fn();
    const handle = await open(path);
    const reads = vi.spyOn(Object.getPrototypeOf(handle), 'createReadStream');
    await handle.close();
    try {
      // A changed original is the background check's to report (Library care), not a reason to stop the import.
      await expect(verifyMediaFile(path, roots, '0'.repeat(40), 'sha1', manager, receipt)).resolves.toBe(path);
      expect(reads).not.toHaveBeenCalled();
    } finally {
      reads.mockRestore();
    }
    const { size, mtimeNs } = await stat(path, { bigint: true });
    expect(receipt).toHaveBeenCalledWith(`stat:${size}:${mtimeNs}`);
    expect(await readFile(path, 'utf8')).toBe('original');
  });

  it('uses the most specific Manager mount and rejects duplicate destinations', () => {
    const roots = [
      { source: '/data', target: '/data' },
      { source: '/data/library', target: '/data/library' },
    ];
    expect(mapMediaPath('/data/library/photo.jpg', roots, manager).root).toBe(roots[1]);
    expect(mapMediaPath('/data/library/photo.jpg', roots.toReversed(), manager).root).toBe(roots[1]);
    expect(mapMediaPath('/data/photo.jpg', roots, manager).root).toBe(roots[0]);
    expect(() => mapMediaPath('/data/library/photo.jpg', roots)).toThrow('AMBIGUOUS');
    expect(() => mapMediaPath('/data/library/photo.jpg', [...roots, roots[1]], manager)).toThrow('AMBIGUOUS');
    expect(() => mapMediaPath('/data/photo.jpg', [...roots, roots[1]], manager)).toThrow('AMBIGUOUS');
  });

  it('verifies nested Manager media against its own mount boundary', async () => {
    const root = join(directory, 'source');
    const nested = join(root, 'library');
    await mkdir(nested);
    const path = join(nested, 'photo.jpg');
    await writeFile(path, 'original');
    const roots = [
      { source: root, target: root },
      { source: nested, target: nested },
    ];
    await expect(verifyMediaFile(path, roots, undefined, undefined, manager)).resolves.toBe(path);
    await writeFile(join(root, 'outside.jpg'), 'original');
    const escape = join(nested, 'escape.jpg');
    await symlink(join(root, 'outside.jpg'), escape);
    await expect(verifyMediaFile(escape, roots, undefined, undefined, manager)).rejects.toThrow('MEDIA_SYMLINK_ESCAPE');
  });

  it('rejects Manager remapping and incomplete authority', () => {
    expect(() => assertMediaPolicy([{ source: '/source', target: '/target' }], manager)).toThrow('LOCATIONS');
    expect(() =>
      assertMediaPolicy([{ source: '/source', target: '/source' }], { ...manager, operationId: '' }),
    ).toThrow('AUTHORITY');
    expect(() => assertMediaPolicy([{ source: '/source/../media', target: '/source/../media' }], manager)).toThrow(
      'LOCATIONS',
    );
  });

  it('retains symlink-containment checks for Manager in-place files', async () => {
    const root = join(directory, 'source');
    const path = join(root, 'photo.jpg');
    await writeFile(join(directory, 'outside'), 'original');
    await symlink(join(directory, 'outside'), path);
    await expect(
      verifyMediaFile(path, [{ source: root, target: root }], undefined, undefined, manager),
    ).rejects.toThrow('MEDIA_SYMLINK_ESCAPE');
  });

  it('checks original checksum and target bytes without modifying either file', async () => {
    const source = join(directory, 'source', 'photo.jpg');
    const target = join(directory, 'target', 'photo.jpg');
    await writeFile(source, 'original bytes');
    await writeFile(target, 'original bytes');
    const checksum = createHash('sha1').update('original bytes').digest('hex');
    const roots = [{ source: join(directory, 'source'), target: join(directory, 'target') }];
    await expect(verifyMediaFile(source, roots, String.raw`\x${checksum}`, 'sha1')).resolves.toBe(target);
    await expect(verifyMediaFile(source, roots, '0'.repeat(40), 'sha1')).rejects.toThrow('ORIGINAL_CHECKSUM_MISMATCH');
    await writeFile(target, 'modified bytes');
    await expect(verifyMediaFile(source, roots)).rejects.toThrow('MEDIA_CHANGED_OR_MISMATCHED');
  });

  it('refuses same paths, symlink root aliases, and hardlinked destination files', async () => {
    const sourceRoot = join(directory, 'source');
    const targetRoot = join(directory, 'target');
    const source = join(sourceRoot, 'photo.jpg');
    await writeFile(source, 'photo');
    await expect(verifyMediaFile(source, [{ source: sourceRoot, target: sourceRoot }])).rejects.toThrow(
      'INDEPENDENT_COPY',
    );
    await symlink(sourceRoot, join(directory, 'alias'));
    await expect(verifyMediaFile(source, [{ source: sourceRoot, target: join(directory, 'alias') }])).rejects.toThrow(
      'INDEPENDENT_COPY',
    );
    await link(source, join(targetRoot, 'photo.jpg'));
    await expect(verifyMediaFile(source, [{ source: sourceRoot, target: targetRoot }])).rejects.toThrow(
      'INDEPENDENT_COPY',
    );
    expect(await readFile(source, 'utf8')).toBe('photo');
  });

  it('refuses a destination hardlink to a different source file with identical bytes', async () => {
    const sourceRoot = join(directory, 'source');
    const targetRoot = join(directory, 'target');
    await writeFile(join(sourceRoot, 'photo.jpg'), 'photo');
    await writeFile(join(sourceRoot, 'other.jpg'), 'photo');
    await link(join(sourceRoot, 'other.jpg'), join(targetRoot, 'photo.jpg'));
    await expect(
      verifyMediaFile(join(sourceRoot, 'photo.jpg'), [{ source: sourceRoot, target: targetRoot }]),
    ).rejects.toThrow('INDEPENDENT_COPY');
  });

  it('refuses target roots nested inside any source root, including another mapping', async () => {
    const sourceRoot = join(directory, 'source');
    const targetRoot = join(directory, 'target');
    await mkdir(join(sourceRoot, 'nested'));
    await writeFile(join(sourceRoot, 'photo.jpg'), 'photo');
    await writeFile(join(targetRoot, 'photo.jpg'), 'photo');
    await expect(
      verifyMediaFile(join(sourceRoot, 'photo.jpg'), [
        { source: sourceRoot, target: targetRoot },
        { source: targetRoot, target: join(sourceRoot, 'nested') },
      ]),
    ).rejects.toThrow('INDEPENDENT_COPY');
  });

  it('checks legacy external path hashes using the original upstream path', async () => {
    const source = join(directory, 'source', 'photo.jpg');
    await writeFile(source, 'photo');
    await writeFile(join(directory, 'target', 'photo.jpg'), 'photo');
    const roots = [{ source: join(directory, 'source'), target: join(directory, 'target') }];
    await expect(
      verifyMediaFile(source, roots, createHash('sha1').update(`path:${source}`).digest('hex'), 'sha1-path'),
    ).resolves.toBe(join(directory, 'target', 'photo.jpg'));
  });

  it('refuses traversal, prefix confusion, overlapping maps and symlink escape', async () => {
    const roots = [{ source: join(directory, 'source'), target: join(directory, 'target') }];
    expect(() => mapMediaPath(`${directory}/source/../secret`, roots)).toThrow('UNSAFE_MEDIA_PATH');
    expect(() => mapMediaPath(`${directory}/source-other/a`, roots)).toThrow('UNMAPPED');
    expect(() => mapMediaPath(`${directory}/source/a`, [...roots, ...roots])).toThrow('AMBIGUOUS');
    await writeFile(join(directory, 'secret'), 'secret');
    await symlink(join(directory, 'secret'), join(directory, 'source', 'photo.jpg'));
    await writeFile(join(directory, 'target', 'photo.jpg'), 'secret');
    await expect(verifyMediaFile(join(directory, 'source', 'photo.jpg'), roots)).rejects.toThrow(
      'MEDIA_SYMLINK_ESCAPE',
    );
  });

  it('reuses prepared root realpaths while still enforcing per-file symlink containment and checksums', async () => {
    const source = join(directory, 'source', 'photo.jpg');
    const target = join(directory, 'target', 'photo.jpg');
    await writeFile(source, 'cached-root-bytes');
    await writeFile(target, 'cached-root-bytes');
    const checksum = createHash('sha256').update('cached-root-bytes').digest('hex');
    const roots = [{ source: join(directory, 'source'), target: join(directory, 'target') }];
    const prepared = await prepareVerifiedMediaRoots(roots);
    await expect(verifyMediaFile(source, roots, checksum, 'sha256', undefined, undefined, prepared)).resolves.toBe(
      target,
    );
    await writeFile(join(directory, 'outside'), 'secret');
    const escape = join(directory, 'source', 'escape.jpg');
    await symlink(join(directory, 'outside'), escape);
    await writeFile(join(directory, 'target', 'escape.jpg'), 'secret');
    await expect(verifyMediaFile(escape, roots, undefined, undefined, undefined, undefined, prepared)).rejects.toThrow(
      'MEDIA_SYMLINK_ESCAPE',
    );
  });

  it('reads each independent-copy file once in a single pass for sha1, sha256, and unchecksummed media', async () => {
    const source = join(directory, 'source', 'photo.jpg');
    const target = join(directory, 'target', 'photo.jpg');
    const bytes = 'single-pass-hash-bytes';
    await writeFile(source, bytes);
    await writeFile(target, bytes);
    const sha1 = createHash('sha1').update(bytes).digest('hex');
    const sha256 = createHash('sha256').update(bytes).digest('hex');
    const roots = [{ source: join(directory, 'source'), target: join(directory, 'target') }];
    const handle = await open(source);
    const reads = vi.spyOn(Object.getPrototypeOf(handle), 'createReadStream');
    await handle.close();
    try {
      const receipt = vi.fn();
      await expect(verifyMediaFile(source, roots, sha1, 'sha1', undefined, receipt)).resolves.toBe(target);
      expect(reads).toHaveBeenCalledTimes(2);
      expect(receipt).toHaveBeenCalledWith(sha256);

      reads.mockClear();
      await expect(verifyMediaFile(source, roots, sha256, 'sha256')).resolves.toBe(target);
      expect(reads).toHaveBeenCalledTimes(2);

      reads.mockClear();
      await expect(verifyMediaFile(source, roots)).resolves.toBe(target);
      expect(reads).toHaveBeenCalledTimes(2);
    } finally {
      reads.mockRestore();
    }
  });

  it('checks sha1-path checksums in Manager in-place mode without reading file content', async () => {
    const root = join(directory, 'source');
    const path = join(root, 'external.jpg');
    await writeFile(path, 'external');
    const roots = [{ source: root, target: root }];
    const handle = await open(path);
    const reads = vi.spyOn(Object.getPrototypeOf(handle), 'createReadStream');
    await handle.close();
    try {
      const valid = createHash('sha1').update(`path:${path}`).digest('hex');
      await expect(verifyMediaFile(path, roots, valid, 'sha1-path', manager)).resolves.toBe(path);
      await expect(verifyMediaFile(path, roots, '0'.repeat(40), 'sha1-path', manager)).rejects.toThrow(
        'ORIGINAL_CHECKSUM_MISMATCH',
      );
      expect(reads).not.toHaveBeenCalled();
    } finally {
      reads.mockRestore();
    }
  });
});

describe('mapInOrder', () => {
  it('checks files concurrently up to the limit and keeps results in input order', async () => {
    let active = 0;
    let peak = 0;
    const items = Array.from({ length: 250 }, (_, index) => index);
    const results = await mapInOrder(items, async (item) => {
      peak = Math.max(peak, ++active);
      await new Promise((resolve) => setTimeout(resolve, (item * 7) % 5));
      active--;
      return item * 2;
    });
    expect(results).toEqual(items.map((item) => item * 2));
    expect(peak).toBe(MEDIA_CONCURRENCY);
  });
});

describe('mapInOrder failures', () => {
  it('starts no new item after a failure and rejects only once in-flight items finish', async () => {
    let active = 0;
    const started: number[] = [];
    const items = Array.from({ length: 100 }, (_, index) => index);
    const result = mapInOrder(items, async (item) => {
      started.push(item);
      active++;
      await new Promise((resolve) => setTimeout(resolve, item === 0 ? 1 : 10));
      active--;
      if (item === 0) throw new Error('boom');
      return item;
    });
    await expect(result).rejects.toThrow('boom');
    expect(active).toBe(0);
    expect(started).toHaveLength(MEDIA_CONCURRENCY);
  });
});
