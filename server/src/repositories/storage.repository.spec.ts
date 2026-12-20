import { Dirent, constants } from 'node:fs';
import fs from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, relative } from 'node:path';
import { Readable } from 'node:stream';
import { buffer } from 'node:stream/consumers';
import { CrawlOptionsDto } from 'src/dtos/library.dto.js';
import { LoggingRepository } from 'src/repositories/logging.repository.js';
import { StorageRepository } from 'src/repositories/storage.repository.js';
import { automock } from 'test/utils.js';

interface Test {
  test: string;
  options: CrawlOptionsDto;
  files: Record<string, boolean>;
}

const cwd = process.cwd();

const tests: Test[] = [
  {
    test: 'should return empty when crawling an empty path list',
    options: {
      pathsToCrawl: [],
    },
    files: {},
  },
  {
    test: 'should crawl a single path',
    options: {
      pathsToCrawl: ['/photos/'],
    },
    files: {
      '/photos/image.jpg': true,
    },
  },
  {
    test: 'should exclude by file extension',
    options: {
      pathsToCrawl: ['/photos/'],
      exclusionPatterns: ['**/*.tif'],
    },
    files: {
      '/photos/image.jpg': true,
      '/photos/image.tif': false,
    },
  },
  {
    test: 'should exclude by file extension without case sensitivity',
    options: {
      pathsToCrawl: ['/photos/'],
      exclusionPatterns: ['**/*.TIF'],
    },
    files: {
      '/photos/image.jpg': true,
      '/photos/image.tif': false,
    },
  },
  {
    test: 'should exclude by folder',
    options: {
      pathsToCrawl: ['/photos/'],
      exclusionPatterns: ['**/raw/**'],
    },
    files: {
      '/photos/image.jpg': true,
      '/photos/raw/image.jpg': false,
      '/photos/raw2/image.jpg': true,
      '/photos/folder/raw/image.jpg': false,
      '/photos/crawl/image.jpg': true,
    },
  },
  {
    test: 'should crawl multiple paths',
    options: {
      pathsToCrawl: ['/photos/', '/images/', '/albums/'],
    },
    files: {
      '/photos/image1.jpg': true,
      '/images/image2.jpg': true,
      '/albums/image3.jpg': true,
    },
  },
  {
    test: 'should crawl a single path without trailing slash',
    options: {
      pathsToCrawl: ['/photos'],
    },
    files: {
      '/photos/image.jpg': true,
    },
  },
  {
    test: 'should crawl a single path',
    options: {
      pathsToCrawl: ['/photos/'],
    },
    files: {
      '/photos/image.jpg': true,
      '/photos/subfolder/image1.jpg': true,
      '/photos/subfolder/image2.jpg': true,
      '/image1.jpg': false,
    },
  },
  {
    test: 'should filter file extensions',
    options: {
      pathsToCrawl: ['/photos/'],
    },
    files: {
      '/photos/image.jpg': true,
      '/photos/image.txt': false,
      '/photos/1': false,
    },
  },
  {
    test: 'should include photo and video extensions',
    options: {
      pathsToCrawl: ['/photos/', '/videos/'],
    },
    files: {
      '/photos/image.jpg': true,
      '/photos/image.jpeg': true,
      '/photos/image.heic': true,
      '/photos/image.heif': true,
      '/photos/image.png': true,
      '/photos/image.gif': true,
      '/photos/image.tif': true,
      '/photos/image.tiff': true,
      '/photos/image.webp': true,
      '/photos/image.dng': true,
      '/photos/image.nef': true,
      '/videos/video.mp4': true,
      '/videos/video.mov': true,
      '/videos/video.webm': true,
    },
  },
  {
    test: 'should check file extensions without case sensitivity',
    options: {
      pathsToCrawl: ['/photos/'],
    },
    files: {
      '/photos/image1.jpg': true,
      '/photos/image2.Jpg': true,
      '/photos/image3.jpG': true,
      '/photos/image4.JPG': true,
      '/photos/image5.jpEg': true,
      '/photos/image6.TIFF': true,
      '/photos/image7.tif': true,
      '/photos/image8.dng': true,
      '/photos/image9.NEF': true,
    },
  },
  {
    test: 'should normalize the path',
    options: {
      pathsToCrawl: ['/photos/1/../2'],
    },
    files: {
      '/photos/1/image.jpg': false,
      '/photos/2/image.jpg': true,
    },
  },
  {
    test: 'should return absolute paths',
    options: {
      pathsToCrawl: ['photos'],
    },
    files: {
      [`${cwd}/photos/1.jpg`]: true,
      [`${cwd}/photos/2.jpg`]: true,
      [`/photos/3.jpg`]: false,
    },
  },
  {
    test: 'should support special characters in paths',
    options: {
      pathsToCrawl: ['/photos (new)'],
    },
    files: {
      ['/photos (new)/1.jpg']: true,
    },
  },
];

describe(StorageRepository.name, () => {
  let sut: StorageRepository;
  let directory: string;
  const fixturePath = (path: string) =>
    path.startsWith(`${cwd}/`) ? join(directory, 'cwd', path.slice(cwd.length)) : join(directory, path);
  const writeFiles = async (files: Record<string, string>) => {
    for (const [file, content] of Object.entries(files)) {
      const path = fixturePath(file);
      await fs.mkdir(dirname(path), { recursive: true });
      await fs.writeFile(path, content);
    }
  };

  beforeEach(async () => {
    directory = await fs.mkdtemp(join(tmpdir(), 'frameleaf-storage-'));
    // eslint-disable-next-line no-sparse-arrays
    sut = new StorageRepository(automock(LoggingRepository, { args: [, { getEnv: () => ({}) }], strict: false }));
  });

  afterEach(async () => {
    await fs.rm(directory, { recursive: true, force: true });
  });

  describe('createZipStream', () => {
    it.each(['active', 'queued'] as const)(
      'forwards a failed %s input and closes every owned reader',
      async (failed) => {
        const zip = sut.createZipStream();
        const started = vi.fn();
        const active = new Readable({
          read() {
            started();
          },
        });
        const pending = new Readable({ read() {} });
        const errors = vi.fn();
        const failure = new Error('synthetic original read failure');
        const broken = failed === 'active' ? active : pending;
        // Observe the low-level failure so the regression can assert archive propagation without an unhandled event.
        broken.on('error', () => {});
        zip.stream.on('error', errors);
        try {
          zip.addFile(active, 'active.raw');
          zip.addFile(pending, 'pending.raw');
          await vi.waitFor(() => expect(started).toHaveBeenCalled());
          broken.destroy(failure);
          await vi.waitFor(() => {
            expect(errors).toHaveBeenCalledWith(failure);
            expect(active.closed).toBe(true);
            expect(pending.closed).toBe(true);
          });
        } finally {
          zip.stream.destroy();
          active.destroy();
          pending.destroy();
        }
      },
    );

    it('forwards an owned plain-file read failure after successful stat', async () => {
      const path = fixturePath('/zip/not-a-file');
      await fs.mkdir(path, { recursive: true });
      const original = sut.createPlainReadStream.bind(sut);
      const open = vi.spyOn(sut, 'createPlainReadStream').mockImplementation((...args) => {
        const source = original(...args);
        source.on('error', () => {});
        return source;
      });
      const zip = sut.createZipStream();
      const pending = new Readable({ read() {} });
      const errors = vi.fn();
      zip.stream.on('error', errors);
      zip.stream.resume();
      try {
        zip.addFile(path, 'original.raw');
        zip.addFile(pending, 'pending.raw');
        await vi.waitFor(() => {
          expect(errors).toHaveBeenCalledWith(expect.objectContaining({ code: 'EISDIR' }));
          expect(pending.closed).toBe(true);
        });
      } finally {
        zip.stream.destroy();
        pending.destroy();
        for (const result of open.mock.results) if (result.type === 'return') result.value.destroy();
        open.mockRestore();
      }
    });

    it('fails a missing file through the archive and closes inputs that have not started', async () => {
      const zip = sut.createZipStream();
      const started = vi.fn();
      const pending = Readable.from(
        (function* () {
          started();
          yield Buffer.from('pending');
        })(),
      );
      const bytes = buffer(zip.stream);
      try {
        zip.addFile(fixturePath('/missing.raw'), 'missing.raw');
        zip.addFile(pending, 'pending.raw');
        const finalized = zip.finalize();
        await expect(bytes).rejects.toMatchObject({ code: 'ENOENT' });
        await finalized;
        await vi.waitFor(() => expect(pending.closed).toBe(true));
        expect(started).not.toHaveBeenCalled();
      } finally {
        zip.stream.destroy();
        pending.destroy();
      }
    });

    it('closes its owned file reader when a plain-file archive is cancelled', async () => {
      await writeFiles({ '/zip/large.raw': 'x'.repeat(8 * 1024 * 1024) });
      const open = vi.spyOn(sut, 'createPlainReadStream');
      const zip = sut.createZipStream();
      try {
        zip.addFile(fixturePath('/zip/large.raw'), 'large.raw');
        await vi.waitFor(() => expect(open.mock.results[0]?.value.readableDidRead).toBe(true));
        zip.stream.destroy();
        await vi.waitFor(() => expect(open.mock.results[0]?.value.closed).toBe(true));
      } finally {
        zip.stream.destroy();
        for (const result of open.mock.results) if (result.type === 'return') result.value.destroy();
        open.mockRestore();
      }
    });

    it('closes active and queued inputs on cancellation and never starts later inputs', async () => {
      const zip = sut.createZipStream();
      const started: string[] = [];
      const lazy = (name: string) =>
        Readable.from(
          (function* () {
            started.push(name);
            for (let index = 0; index < 64; index++) yield Buffer.alloc(65_536, name);
          })(),
        );
      const active = lazy('active');
      const pending = lazy('pending');
      const late = lazy('late');
      try {
        zip.addFile(active, 'active.raw');
        zip.addFile(pending, 'pending.raw');
        await vi.waitFor(() => expect(started).toEqual(['active']));
        zip.stream.destroy();
        await vi.waitFor(() => {
          expect(active.closed).toBe(true);
          expect(pending.closed).toBe(true);
        });
        zip.addFile(late, 'late.raw');
        await vi.waitFor(() => expect(late.closed).toBe(true));
        await expect(zip.finalize()).resolves.toBeUndefined();
        expect(started).toEqual(['active']);
      } finally {
        zip.stream.destroy();
        active.destroy();
        pending.destroy();
        late.destroy();
      }
    });

    it('stores a file from disk and bytes made for the archive, such as a details file (FL-423)', async () => {
      await writeFiles({ '/zip/IMG_1.JPG': 'original pixels' });
      const zip = sut.createZipStream();
      const chunks: Buffer[] = [];
      zip.stream.on('data', (chunk: Buffer) => {
        chunks.push(chunk);
      });
      const ended = new Promise((resolve, reject) => zip.stream.on('end', resolve).on('error', reject));

      zip.addFile(fixturePath('/zip/IMG_1.JPG'), 'IMG_1.JPG');
      zip.addFile(Buffer.from('<x:xmpmeta>details</x:xmpmeta>', 'utf8'), 'IMG_1.JPG.xmp');
      await zip.finalize();
      await ended;

      // stored, not compressed: each name and its bytes appear as they are
      const archive = Buffer.concat(chunks).toString('latin1');
      expect(archive).toContain('IMG_1.JPG.xmp');
      expect(archive).toContain('original pixels');
      expect(archive).toContain('<x:xmpmeta>details</x:xmpmeta>');
    });

    it('starts a streamed entry only once the streamed entry before it is done (FL-721)', async () => {
      const zip = sut.createZipStream();
      const started: string[] = [];
      let firstStarted!: () => void;
      const first = new Promise<void>((resolve) => (firstStarted = resolve));
      const lazy = (name: string) =>
        Readable.from(
          (function* () {
            started.push(name);
            firstStarted();
            // more than the stream buffers hold, like a real file, so it stays open until read
            for (let index = 0; index < 64; index++) {
              yield Buffer.alloc(65_536, name);
            }
            yield Buffer.from(`${name} bytes`);
          })(),
        );
      const chunks: Buffer[] = [];
      zip.stream.pause();
      const ended = new Promise((resolve, reject) => zip.stream.on('end', resolve).on('error', reject));

      zip.addFile(lazy('a'), 'a.jpg');
      zip.addFile(lazy('b'), 'b.jpg');
      const finalized = zip.finalize();
      await first;
      // give a wrongly started second stream time to show up
      await new Promise((resolve) => setTimeout(resolve, 20));
      // nothing reads the archive yet, so the second stream must not have been opened
      expect(started).toEqual(['a']);

      zip.stream
        .on('data', (chunk: Buffer) => {
          chunks.push(chunk);
        })
        .resume();
      await finalized;
      await ended;
      expect(started).toEqual(['a', 'b']);
      expect(Buffer.concat(chunks).toString('latin1')).toContain('b bytes');
    });
  });

  describe('no-replace primitives', () => {
    const setup = async () => {
      const a = join(directory, 'a');
      const b = join(directory, 'b');
      await fs.writeFile(a, 'source');
      await fs.writeFile(b, 'existing');
      return { a, b };
    };

    it('link refuses an existing target', async () => {
      const { a, b } = await setup();
      await expect(sut.link(a, b)).rejects.toMatchObject({ code: 'EEXIST' });
      expect(await fs.readFile(b, 'utf8')).toBe('existing');
    });

    it('copyFile with COPYFILE_EXCL refuses an existing target', async () => {
      const { a, b } = await setup();
      await expect(sut.copyFile(a, b, constants.COPYFILE_EXCL)).rejects.toMatchObject({ code: 'EEXIST' });
      expect(await fs.readFile(b, 'utf8')).toBe('existing');
    });

    it('isOtherLinkOf is true only for two separate names of one file', async () => {
      const { a, b } = await setup();
      const folder = join(directory, 'folder');
      await fs.mkdir(folder);
      const besideIt = join(directory, 'second-name');
      const elsewhere = join(folder, 'third-name');
      const symlink = join(directory, 'symlink');
      await fs.link(a, besideIt);
      await fs.link(a, elsewhere);
      await fs.symlink(a, symlink);

      await expect(sut.isOtherLinkOf(a, besideIt)).resolves.toBe(true);
      await expect(sut.isOtherLinkOf(a, elsewhere)).resolves.toBe(true);
      await expect(sut.isOtherLinkOf(a, b)).resolves.toBe(false);
      await expect(sut.isOtherLinkOf(a, symlink)).resolves.toBe(false);
      await expect(sut.isOtherLinkOf(a, join(directory, 'missing'))).rejects.toMatchObject({ code: 'ENOENT' });
      // which name is missing is told by the error, as a move that lost its old name needs to know
      const missing = join(directory, 'missing');
      await expect(sut.isOtherLinkOf(missing, a)).rejects.toMatchObject({ code: 'ENOENT', path: missing });
    });

    it('isOtherLinkOf is false for two spellings of one entry, whose removal would remove the file', async () => {
      const real = join(directory, 'real');
      await fs.mkdir(real);
      const file = join(real, 'photo.jpg');
      await fs.writeFile(file, 'only copy');
      // a second name elsewhere, so the link count alone does not tell
      await fs.link(file, join(directory, 'kept-elsewhere'));
      const alias = join(directory, 'alias');
      await fs.symlink(real, alias);

      await expect(sut.isOtherLinkOf(file, join(alias, 'photo.jpg'))).resolves.toBe(false);
      await expect(sut.isOtherLinkOf(file, `${real}/./photo.jpg`)).resolves.toBe(false);
      // another case is the same entry on a case-insensitive drive, and no file at all on a case-sensitive one
      const otherCase = await sut.isOtherLinkOf(file, join(real, 'PHOTO.JPG')).catch((error) => error.code);
      expect([false, 'ENOENT']).toContain(otherCase);
    });

    it('unlinkIfExists removes a file, passes over a missing one, and reports any other failure', async () => {
      const { a } = await setup();
      const folder = join(directory, 'folder');
      await fs.mkdir(folder);

      await expect(sut.unlinkIfExists(a)).resolves.toBeUndefined();
      await expect(fs.access(a)).rejects.toMatchObject({ code: 'ENOENT' });
      await expect(sut.unlinkIfExists(a)).resolves.toBeUndefined();
      await expect(sut.unlinkIfExists(folder)).rejects.toMatchObject({
        code: expect.stringMatching(/^E(ISDIR|PERM)$/),
      });
      await expect(fs.stat(folder)).resolves.toBeDefined();
    });
  });

  describe('removeDirIfEmpty', () => {
    it('removes only an empty folder, never one with files, a link or a missing path (OPS-08)', async () => {
      await writeFiles({ '/upload/ab/full/keep.jpg': 'original', '/outside/keep.jpg': 'outside' });
      await fs.mkdir(fixturePath('/upload/ab/empty'), { recursive: true });
      await fs.symlink(fixturePath('/outside'), fixturePath('/upload/ab/link'), 'dir');

      await expect(sut.removeDirIfEmpty(fixturePath('/upload/ab/empty'))).resolves.toBe(true);
      await expect(sut.removeDirIfEmpty(fixturePath('/upload/ab/full'))).resolves.toBe(false);
      await expect(sut.removeDirIfEmpty(fixturePath('/upload/ab/link'))).resolves.toBe(false);
      await expect(sut.removeDirIfEmpty(fixturePath('/upload/ab/gone'))).resolves.toBe(false);

      await expect(fs.stat(fixturePath('/upload/ab/empty'))).rejects.toMatchObject({ code: 'ENOENT' });
      await expect(fs.readFile(fixturePath('/upload/ab/full/keep.jpg'), 'utf8')).resolves.toBe('original');
      expect((await fs.lstat(fixturePath('/upload/ab/link'))).isSymbolicLink()).toBe(true);
    });
  });

  describe('removeEmptyDirs', () => {
    it('removes empty descendants while retaining files, nonempty directories and the root', async () => {
      await writeFiles({ '/cleanup/full/keep.jpg': 'original', '/cleanup/.hidden/keep.txt': 'hidden' });
      await fs.mkdir(fixturePath('/cleanup/empty/nested'), { recursive: true });
      await sut.removeEmptyDirs(fixturePath('/cleanup'));
      expect((await fs.stat(fixturePath('/cleanup'))).isDirectory()).toBe(true);
      await expect(fs.stat(fixturePath('/cleanup/empty'))).rejects.toMatchObject({ code: 'ENOENT' });
      await expect(fs.readFile(fixturePath('/cleanup/full/keep.jpg'), 'utf8')).resolves.toBe('original');
      await expect(fs.readFile(fixturePath('/cleanup/.hidden/keep.txt'), 'utf8')).resolves.toBe('hidden');
    });

    it('removes an empty root only when requested', async () => {
      await fs.mkdir(fixturePath('/cleanup/empty'), { recursive: true });
      await sut.removeEmptyDirs(fixturePath('/cleanup'), true);
      await expect(fs.stat(fixturePath('/cleanup'))).rejects.toMatchObject({ code: 'ENOENT' });
    });

    it('never traverses symlinks or removes regular files', async () => {
      await writeFiles({ '/outside/keep.jpg': 'outside', '/cleanup/keep.jpg': 'inside' });
      await fs.mkdir(fixturePath('/outside/empty'));
      await fs.symlink(fixturePath('/outside'), fixturePath('/cleanup/link'), 'dir');
      await sut.removeEmptyDirs(fixturePath('/cleanup'), true);
      await sut.removeEmptyDirs(fixturePath('/cleanup/link'), true);
      await sut.removeEmptyDirs(fixturePath('/cleanup/keep.jpg'), true);
      expect((await fs.lstat(fixturePath('/cleanup/link'))).isSymbolicLink()).toBe(true);
      expect((await fs.stat(fixturePath('/outside/empty'))).isDirectory()).toBe(true);
      await expect(fs.readFile(fixturePath('/outside/keep.jpg'), 'utf8')).resolves.toBe('outside');
      await expect(fs.readFile(fixturePath('/cleanup/keep.jpg'), 'utf8')).resolves.toBe('inside');
    });

    it('propagates missing roots and directory read failures', async () => {
      await expect(sut.removeEmptyDirs(fixturePath('/missing'))).rejects.toMatchObject({ code: 'ENOENT' });
      await fs.mkdir(fixturePath('/cleanup'));
      const denied = Object.assign(new Error('denied'), { code: 'EACCES' });
      const readdir = vi.spyOn(fs, 'readdir').mockRejectedValueOnce(denied);
      try {
        await expect(sut.removeEmptyDirs(fixturePath('/cleanup'))).rejects.toBe(denied);
      } finally {
        readdir.mockRestore();
      }
    });

    it('rechecks a directory replaced by a symlink before descending', async () => {
      await fs.mkdir(fixturePath('/cleanup/child'), { recursive: true });
      await fs.mkdir(fixturePath('/outside/empty'), { recursive: true });
      const child = fixturePath('/cleanup/child');
      const original = fs.lstat;
      let replaced = false;
      const lstat = vi.spyOn(fs, 'lstat').mockImplementation(async (path) => {
        if (String(path) === child && !replaced) {
          replaced = true;
          await fs.rmdir(child);
          await fs.symlink(fixturePath('/outside'), child, 'dir');
        }
        return original(path);
      });
      try {
        await sut.removeEmptyDirs(fixturePath('/cleanup'), true);
        expect((await original(child)).isSymbolicLink()).toBe(true);
        expect((await fs.stat(fixturePath('/outside/empty'))).isDirectory()).toBe(true);
      } finally {
        lstat.mockRestore();
      }
    });

    it.each(['symlink', 'directory'] as const)(
      'does not traverse a %s replacement reached during listing',
      async (kind) => {
        const root = fixturePath('/cleanup');
        await fs.mkdir(join(root, 'empty'), { recursive: true });
        await fs.mkdir(fixturePath('/outside/empty'), { recursive: true });
        const original = fs.readdir;
        const readdir = vi.spyOn(fs, 'readdir').mockImplementationOnce(async (...args) => {
          await fs.rename(root, fixturePath('/moved'));
          if (kind === 'symlink') {
            await fs.symlink(fixturePath('/outside'), root, 'dir');
          } else {
            await fs.mkdir(join(root, 'empty'), { recursive: true });
          }
          return original(...args);
        });
        try {
          await sut.removeEmptyDirs(root, true);
          expect((await fs.stat(fixturePath('/outside/empty'))).isDirectory()).toBe(true);
          expect((await fs.stat(fixturePath('/moved/empty'))).isDirectory()).toBe(true);
          expect((await fs.lstat(root)).isSymbolicLink()).toBe(kind === 'symlink');
          if (kind === 'directory') {
            expect((await fs.stat(join(root, 'empty'))).isDirectory()).toBe(true);
          }
        } finally {
          readdir.mockRestore();
        }
      },
    );

    it('leaves a directory when an entry arrives before rmdir', async () => {
      await fs.mkdir(fixturePath('/cleanup'));
      const rmdir = vi.spyOn(fs, 'rmdir').mockImplementationOnce(async (path) => {
        await fs.writeFile(join(String(path), 'new.jpg'), 'new');
        throw Object.assign(new Error('not empty'), { code: 'ENOTEMPTY' });
      });
      try {
        await expect(sut.removeEmptyDirs(fixturePath('/cleanup'), true)).resolves.toBeUndefined();
        await expect(fs.readFile(fixturePath('/cleanup/new.jpg'), 'utf8')).resolves.toBe('new');
      } finally {
        rmdir.mockRestore();
      }
    });
  });

  describe('crawl', () => {
    for (const { test, options, files } of tests) {
      it(test, async () => {
        await writeFiles(Object.fromEntries(Object.keys(files).map((file) => [file, ''])));

        const actual = await sut.crawl({
          ...options,
          pathsToCrawl: options.pathsToCrawl.map((path) =>
            isAbsolute(path) ? `${directory}${path}` : relative(cwd, join(directory, 'cwd', path)),
          ),
        });
        const expected = Object.entries(files)
          .filter((entry) => entry[1])
          .map(([file]) => fixturePath(file));

        expect(actual.toSorted()).toEqual(expected.toSorted());
      });
    }
  });

  describe('managed-storage walkers and symlinks', () => {
    it('never follows a link placed inside managed storage, unlike a real file beside it', async () => {
      await writeFiles({ '/upload/user/ab/cd/real.jpg': 'real', '/elsewhere/secret.jpg': 'elsewhere' });
      await fs.symlink(fixturePath('/elsewhere'), fixturePath('/upload/user/ab/linked-folder'), 'dir');
      await fs.symlink(fixturePath('/elsewhere/secret.jpg'), fixturePath('/upload/user/ab/cd/linked.jpg'), 'file');

      const crawled = await sut.crawl({ pathsToCrawl: [fixturePath('/upload/user')] });
      const walked: string[] = [];
      for await (const batch of sut.walk({
        pathsToCrawl: [fixturePath('/upload/user')],
        exclusionPatterns: [],
        includeHidden: false,
        take: 10,
      })) {
        walked.push(...batch);
      }

      expect(crawled).toEqual([fixturePath('/upload/user/ab/cd/real.jpg')]);
      expect(walked).toEqual([fixturePath('/upload/user/ab/cd/real.jpg')]);
    });
  });

  it('names the first folder it had to make', async () => {
    await fs.mkdir(fixturePath('/library'), { recursive: true });

    expect(sut.mkdirSync(fixturePath('/library/2026/11'))).toBe(fixturePath('/library/2026'));
    expect(sut.mkdirSync(fixturePath('/library/2026/11'))).toBeUndefined();
  });

  describe('syncFile and syncDirectory', () => {
    const failing = (code: string) => {
      const handle = {
        sync: vi.fn().mockRejectedValue(Object.assign(new Error(code), { code })),
        close: vi.fn().mockResolvedValue(void 0),
      };
      vi.spyOn(fs, 'open').mockResolvedValue(handle as never);
      return handle;
    };

    afterEach(() => {
      vi.restoreAllMocks();
    });

    it('flushes a file, one that may only be read, and a directory', async () => {
      await writeFiles({ '/library/photo.jpg': 'photo', '/library/read-only.jpg': 'photo' });
      await fs.chmod(fixturePath('/library/read-only.jpg'), 0o444);

      await expect(sut.syncFile(fixturePath('/library/photo.jpg'))).resolves.toBeUndefined();
      await expect(sut.syncFile(fixturePath('/library/read-only.jpg'))).resolves.toBeUndefined();
      await expect(sut.syncDirectory(fixturePath('/library'))).resolves.toBeUndefined();
    });

    it.each(['EINVAL', 'ENOSYS', 'ENOTSUP', 'EOPNOTSUPP'])('accepts a mount that cannot flush (%s)', async (code) => {
      const handle = failing(code);

      await expect(sut.syncFile('/nas/photo.jpg')).resolves.toBeUndefined();
      await expect(sut.syncDirectory('/nas')).resolves.toBeUndefined();
      expect(handle.close).toHaveBeenCalledTimes(2);
    });

    it('accepts a mount that cannot flush a directory', async () => {
      failing('EBADF');

      await expect(sut.syncDirectory('/nas')).resolves.toBeUndefined();
      await expect(sut.syncFile('/nas/photo.jpg')).rejects.toThrow('EBADF');
    });

    it.each(['EIO', 'ENOSPC'])('reports a flush that failed (%s)', async (code) => {
      const handle = failing(code);

      await expect(sut.syncFile('/nas/photo.jpg')).rejects.toThrow(code);
      await expect(sut.syncDirectory('/nas')).rejects.toThrow(code);
      expect(handle.close).toHaveBeenCalledTimes(2);
    });
  });

  describe('createWriteStreamInFolder', () => {
    const writeThrough = (stream: NodeJS.WritableStream, content: string) =>
      new Promise<void>((resolve, reject) => stream.on('error', reject).on('finish', resolve).end(content));

    it('writes into the folder as it is, and makes the folder again when it was removed meanwhile', async () => {
      await fs.mkdir(fixturePath('/upload/user/ab/cd'), { recursive: true });
      await writeThrough(sut.createWriteStreamInFolder(fixturePath('/upload/user/ab/cd/first.jpg')), 'first');
      await expect(fs.readFile(fixturePath('/upload/user/ab/cd/first.jpg'), 'utf8')).resolves.toBe('first');

      // the storage template's tidy removed xx/yy between the upload's mkdir and its open
      await fs.rm(fixturePath('/upload/user/ab'), { recursive: true });
      await writeThrough(sut.createWriteStreamInFolder(fixturePath('/upload/user/ab/cd/second.jpg')), 'second');
      await expect(fs.readFile(fixturePath('/upload/user/ab/cd/second.jpg'), 'utf8')).resolves.toBe('second');
    });

    it('reports any other failure to open, without retrying', async () => {
      await writeFiles({ '/upload/user/ab/cd': 'a file where the folder should be' });

      expect(() => sut.createWriteStreamInFolder(fixturePath('/upload/user/ab/cd/photo.jpg'))).toThrow(
        expect.objectContaining({ code: 'ENOTDIR' }),
      );
    });
  });

  it('adds up the bytes of every file under a folder without following symlinks (FL-79)', async () => {
    await writeFiles({
      '/data/thumbs/a/1.webp': 'x'.repeat(100),
      '/data/thumbs/a/b/2.jpeg': 'x'.repeat(50),
      '/data/thumbs/3.webp': 'x'.repeat(7),
      '/elsewhere/big.bin': 'x'.repeat(10_000),
    });
    await fs.symlink(fixturePath('/elsewhere'), fixturePath('/data/thumbs/link'), 'junction');
    await expect(sut.getFolderBytes(fixturePath('/data/thumbs'))).resolves.toBe(157);
    await expect(sut.getFolderBytes(fixturePath('/data/missing'))).resolves.toBe(0);
  });

  it('reads a large folder in bounded batches with the same total', async () => {
    await writeFiles(
      Object.fromEntries(Array.from({ length: 40 }, (_, index) => [`/data/encoded-video/${index}.mp4`, 'xx'])),
    );
    await expect(sut.getFolderBytes(fixturePath('/data/encoded-video'), 16)).resolves.toBe(80);
    await expect(sut.getFolderBytes(fixturePath('/data/encoded-video'), 1)).resolves.toBe(80);
  });

  it('lists every file below one exact folder, hidden files and links included, without following links (FL-44)', async () => {
    await writeFiles({
      '/data/library/admin/2024/a.jpg': '',
      '/data/library/admin/.hidden.xmp': '',
      '/data/library/Admin-other/other-account.jpg': '',
      '/data/library/admin-2/other-account.jpg': '',
      '/elsewhere/outside.jpg': '',
    });
    await fs.symlink(fixturePath('/elsewhere'), fixturePath('/data/library/admin/link'), 'junction');
    const found = await Array.fromAsync(sut.walkFiles(fixturePath('/data/library/admin')));
    expect(found.toSorted()).toEqual(
      ['/data/library/admin/.hidden.xmp', '/data/library/admin/2024/a.jpg', '/data/library/admin/link'].map((file) =>
        fixturePath(file),
      ),
    );

    await expect(Array.fromAsync(sut.walkFiles(fixturePath('/data/library/missing')))).resolves.toEqual([]);
  });

  it('reads the device of a path, or null when it cannot be read', async () => {
    await writeFiles({ '/data/thumbs/a.webp': 'x' });
    await expect(sut.getDevice(fixturePath('/data/thumbs'))).resolves.toEqual(expect.any(Number));
    await expect(sut.getDevice(fixturePath('/data/missing'))).resolves.toBeNull();
  });

  it('resumes bounded traversal across directories and roots without repeating files or following symlinks', async () => {
    await writeFiles({
      '/first/a/1.jpg': '',
      '/first/a/2.xmp': '',
      '/first/b/3.jpg': '',
      '/first/.hidden/secret.jpg': '',
      '/last/4.jpg': '',
    });
    await fs.symlink(fixturePath('/last'), fixturePath('/first/link'), 'junction');
    let cursor: Array<{ path: string; after?: string }> = [
      { path: fixturePath('/last') },
      { path: fixturePath('/first') },
    ];
    const found: string[] = [];
    let batches = 0;
    while (cursor.length > 0 && batches++ < 20) {
      for await (const file of sut.walkWithCursor(cursor, 2)) {
        found.push(file);
      }
      cursor = JSON.parse(JSON.stringify(cursor));
    }
    expect(cursor).toEqual([]);
    expect(batches).toBeGreaterThan(1);
    expect(found).toEqual(
      ['/first/a/1.jpg', '/first/a/2.xmp', '/first/b/3.jpg', '/last/4.jpg'].map((file) => fixturePath(file)),
    );
  });

  it('resumes immediately after the last yielded file when a consumer stops mid-directory', async () => {
    await writeFiles({ '/root/1.jpg': '', '/root/2.jpg': '', '/root/3.jpg': '' });
    const cursor = [{ path: fixturePath('/root') }];
    for await (const file of sut.walkWithCursor(cursor, 10)) {
      expect(file).toBe(fixturePath('/root/1.jpg'));
      break;
    }
    const remaining = await Array.fromAsync(sut.walkWithCursor(cursor, 10));
    expect(remaining).toEqual(['/root/2.jpg', '/root/3.jpg'].map((file) => fixturePath(file)));
    expect(cursor).toEqual([]);
  });

  it('walks 500,000 files in bounded batches without rereading ancestors for every child directory', async () => {
    let rootReads = 0;
    const read = vi.spyOn(fs, 'readdir').mockImplementation(async (folder) => {
      await Promise.resolve();
      const root = folder === '/managed';
      if (root) {
        rootReads++;
      }
      return Array.from({ length: root ? 500 : 1000 }, (_, index) => ({
        name: `${index.toString().padStart(4, '0')}${root ? '' : '.jpg'}`,
        isDirectory: () => root,
        isFile: () => !root,
        isSymbolicLink: () => false,
      })) as Dirent[] as never;
    });
    let cursor: Array<{ path: string; after?: string }> = [{ path: '/managed' }];
    let count = 0;
    let previous = '';
    let ordered = true;
    let batches = 0;
    let maxCursorBytes = 0;
    try {
      while (cursor.length > 0 && batches++ < 100) {
        let batchCount = 0;
        for await (const file of sut.walkWithCursor(cursor, 10_000)) {
          ordered &&= file > previous;
          previous = file;
          count++;
          batchCount++;
        }
        expect(batchCount).toBeLessThanOrEqual(10_000);
        const serialized = JSON.stringify(cursor);
        maxCursorBytes = Math.max(maxCursorBytes, serialized.length);
        cursor = JSON.parse(serialized);
      }
      expect(count).toBe(500_000);
      expect(ordered).toBe(true);
      expect(previous).toBe('/managed/0499/0999.jpg');
      expect(cursor).toEqual([]);
      expect(rootReads).toBeLessThanOrEqual(batches);
      expect(maxCursorBytes).toBeLessThan(1024);
    } finally {
      read.mockRestore();
    }
  });

  it('walkByteOrder passes over a folder it cannot read when asked to, and reports every folder it reads (FL-2213)', async () => {
    await writeFiles({
      '/unreadable/a/1.jpg': '1',
      '/unreadable/lost+found/hidden.jpg': '2',
      '/unreadable/z/empty/.keep': '3',
    });
    const root = fixturePath('/unreadable');
    const locked = join(root, 'lost+found');
    await fs.chmod(locked, 0o000);
    try {
      const collect = async (options?: Parameters<typeof sut.walkByteOrder>[1]) => {
        const files: string[] = [];
        for await (const file of sut.walkByteOrder([root], options)) files.push(file);
        return files;
      };
      // as before: with nobody to tell, the walk ends with the error
      await expect(collect()).rejects.toMatchObject({ code: 'EACCES' });

      const read: string[] = [];
      const unreadable: string[] = [];
      const files = await collect({
        onDirectory: (directory, error) => {
          (error ? unreadable : read).push(directory);
        },
      });
      expect(files).toEqual([join(root, 'a', '1.jpg')]);
      expect(unreadable).toEqual([locked]);
      // folders with no visible file are reported too, so a caller can show it is alive
      expect(read).toEqual([root, join(root, 'a'), join(root, 'z'), join(root, 'z', 'empty')]);
    } finally {
      await fs.chmod(locked, 0o755);
    }
  });

  it('walkByteOrder yields regular non-hidden non-symlink files in exact UTF-8 COLLATE C order across punctuation boundaries', async () => {
    await writeFiles({
      '/order/a/z.jpg': '1',
      '/order/a-b/1.jpg': '2',
      '/order/a.jpg': '3',
      '/order/a0.jpg': '4',
      '/order/.hidden.jpg': '5',
      '/order/.hidden-dir/file.jpg': '6',
    });
    await fs.symlink(fixturePath('/order/a.jpg'), fixturePath('/order/a-link.jpg'));

    const root = fixturePath('/order');
    const yielded: string[] = [];
    for await (const file of sut.walkByteOrder([root, join(root, 'a')])) {
      yielded.push(file);
    }

    const expected = [
      fixturePath('/order/a-b/1.jpg'),
      fixturePath('/order/a.jpg'),
      fixturePath('/order/a/z.jpg'),
      fixturePath('/order/a0.jpg'),
    ];
    expect(yielded).toEqual(expected);
    for (let i = 1; i < yielded.length; i++) {
      expect(Buffer.compare(Buffer.from(yielded[i - 1], 'utf8'), Buffer.from(yielded[i], 'utf8'))).toBeLessThan(0);
    }
  });
});
