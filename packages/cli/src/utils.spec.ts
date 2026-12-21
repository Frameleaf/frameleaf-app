import { readFileSync } from 'node:fs';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { platform, tmpdir } from 'node:os';
import { dirname, isAbsolute, join, relative, sep } from 'node:path';
import { Batcher, type CrawlOptions, crawl, discoverEndpoint, globBase } from 'src/utils.js';
import type { Mock } from 'vitest';

vi.mock('node:os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:os')>();
  return { ...actual, platform: vi.fn(actual.platform) };
});

interface CrawlFixture {
  label: string;
  options: Omit<CrawlOptions, 'extensions'>;
  files: Record<string, boolean>;
  skipOnWindows?: boolean;
}

const WORKSPACE_CWD = process.cwd();

const MEDIA_EXTENSIONS = [
  '.jpg',
  '.jpeg',
  '.png',
  '.heif',
  '.heic',
  '.tif',
  '.nef',
  '.webp',
  '.tiff',
  '.dng',
  '.gif',
  '.mov',
  '.mp4',
  '.webm',
];

const readText = (filePath: string) => readFileSync(filePath, 'utf8');

const CRAWL_FIXTURES: CrawlFixture[] = [
  {
    label: 'returns an empty list when given no paths',
    options: { pathsToCrawl: [] },
    files: {},
  },
  {
    label: 'crawls a single directory',
    options: { pathsToCrawl: ['/photos/'] },
    files: { '/photos/image.jpg': true },
  },
  {
    label: 'crawls directories whose names contain quotes',
    options: { pathsToCrawl: ["/photo's/", '/photo"s/', '/photo`s/'] },
    files: {
      "/photo's/image1.jpg": true,
      '/photo"s/image2.jpg': true,
      '/photo`s/image3.jpg': true,
    },
    skipOnWindows: true,
  },
  {
    label: 'crawls a single file path',
    options: { pathsToCrawl: ['/photos/image.jpg'] },
    files: { '/photos/image.jpg': true },
  },
  {
    label: 'crawls a mix of individual files and directories',
    options: { pathsToCrawl: ['/photos/image.jpg', '/images/'] },
    files: {
      '/photos/image.jpg': true,
      '/images/image2.jpg': true,
    },
  },
  {
    label: 'excludes matching file extensions',
    options: { pathsToCrawl: ['/photos/'], exclusionPattern: '**/*.tif' },
    files: {
      '/photos/image.jpg': true,
      '/photos/image.tif': false,
    },
  },
  {
    label: 'excludes file extensions case-insensitively',
    options: { pathsToCrawl: ['/photos/'], exclusionPattern: '**/*.TIF' },
    files: {
      '/photos/image.jpg': true,
      '/photos/image.tif': false,
    },
  },
  {
    label: 'excludes nested directories matching a glob',
    options: { pathsToCrawl: ['/photos/'], exclusionPattern: '**/raw/**', recursive: true },
    files: {
      '/photos/image.jpg': true,
      '/photos/raw/image.jpg': false,
      '/photos/raw2/image.jpg': true,
      '/photos/folder/raw/image.jpg': false,
      '/photos/crawl/image.jpg': true,
    },
  },
  {
    label: 'crawls multiple directories together',
    options: { pathsToCrawl: ['/photos/', '/images/', '/albums/'] },
    files: {
      '/photos/image1.jpg': true,
      '/images/image2.jpg': true,
      '/albums/image3.jpg': true,
    },
  },
  {
    label: 'crawls a directory path without a trailing slash',
    options: { pathsToCrawl: ['/photos'] },
    files: { '/photos/image.jpg': true },
  },
  {
    label: 'recurses into subdirectories when recursive is enabled',
    options: { pathsToCrawl: ['/photos/'], recursive: true },
    files: {
      '/photos/image.jpg': true,
      '/photos/subfolder/image1.jpg': true,
      '/photos/subfolder/image2.jpg': true,
      '/image1.jpg': false,
    },
  },
  {
    label: 'filters out unsupported extensions and extensionless files',
    options: { pathsToCrawl: ['/photos/'] },
    files: {
      '/photos/image.jpg': true,
      '/photos/image.txt': false,
      '/photos/1': false,
    },
  },
  {
    label: 'accepts all supported photo and video extensions',
    options: { pathsToCrawl: ['/photos/', '/videos/'] },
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
    label: 'matches media extensions regardless of case',
    options: { pathsToCrawl: ['/photos/'] },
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
    label: 'normalizes parent directory segments in input paths',
    options: { pathsToCrawl: ['/photos/1/../2'] },
    files: {
      '/photos/1/image.jpg': false,
      '/photos/2/image.jpg': true,
    },
  },
  {
    label: 'resolves relative paths to absolute paths',
    options: { pathsToCrawl: ['photos'] },
    files: {
      [`${WORKSPACE_CWD}/photos/1.jpg`]: true,
      [`${WORKSPACE_CWD}/photos/2.jpg`]: true,
      '/photos/3.jpg': false,
    },
  },
  {
    label: 'ignores specific filenames matched by exclusion glob',
    options: { pathsToCrawl: ['/photos'], exclusionPattern: '**/image2.jpg' },
    files: {
      '/photos/image1.jpg': true,
      '/photos/image2.jpg': false,
      '/photos/image3.jpg': true,
    },
  },
  {
    label: 'ignores PNG files when excluded by pattern',
    options: { pathsToCrawl: ['/photos'], exclusionPattern: '**/*.png' },
    files: {
      '/photos/image1.jpg': true,
      '/photos/image2.png': false,
      '/photos/image3.jpg': true,
    },
  },
  {
    label: 'ignores exact folder segments without excluding prefix matches',
    options: { pathsToCrawl: ['/photos'], recursive: true, exclusionPattern: '**/raw/**' },
    files: {
      '/photos/image1.jpg': true,
      '/photos/image/image1.jpg': true,
      '/photos/raw/image2.dng': false,
      '/photos/raw/image3.dng': false,
      '/photos/notraw/image3.jpg': true,
    },
  },
  {
    label: 'ignores absolute exclusion paths across wildcard roots',
    options: { pathsToCrawl: ['/*s'], recursive: true, exclusionPattern: '/images/**' },
    files: {
      '/photos/image1.jpg': true,
      '/images/image2.jpg': false,
      '/assets/image3.jpg': true,
    },
  },
];

describe('crawl', () => {
  let tempRoot: string;

  beforeEach(async () => {
    tempRoot = await mkdtemp(join(tmpdir(), 'frameleaf-cli-crawl-'));
  });

  afterEach(async () => {
    vi.mocked(platform).mockReset();
    await rm(tempRoot, { recursive: true, force: true });
  });

  it.each(['images/**', 'images/*.{jpg,png}', 'images/image[12].jpg'])(
    'supports Windows separators in absolute exclusion pattern %s',
    async (pattern) => {
      await mkdir(join(tempRoot, 'images'));
      await writeFile(join(tempRoot, 'images', 'image1.jpg'), 'ignored');
      await writeFile(join(tempRoot, 'image3.jpg'), 'included');
      vi.mocked(platform).mockReturnValue('win32');

      const matched = await crawl({
        pathsToCrawl: [tempRoot],
        exclusionPattern: `${tempRoot.replaceAll('/', '\\')}\\${pattern}`,
        recursive: true,
        extensions: MEDIA_EXTENSIONS,
      });

      expect(matched.map((entry) => readText(entry))).toEqual(['included']);
    },
  );

  it.skipIf(process.platform === 'win32')(
    'skips symlinked directories inside a root while allowing explicitly named symlink roots',
    async () => {
      const externalDir = await mkdtemp(join(tmpdir(), 'frameleaf-cli-elsewhere-'));
      try {
        await writeFile(join(externalDir, 'original.jpg'), 'on the nas');
        await mkdir(join(tempRoot, 'nested', 'deeper'), { recursive: true });
        await writeFile(join(tempRoot, 'nested', 'deeper', 'mine.jpg'), 'mine');
        await symlink(externalDir, join(tempRoot, 'nested', 'shared'));
        await symlink(join(externalDir, 'original.jpg'), join(tempRoot, 'nested', 'link.jpg'));

        const rootResults = await crawl({ pathsToCrawl: [tempRoot], recursive: true, extensions: MEDIA_EXTENSIONS });
        expect(rootResults).toEqual([
          join(tempRoot, 'nested', 'deeper', 'mine.jpg'),
          join(tempRoot, 'nested', 'link.jpg'),
        ]);
        expect(rootResults.map((entry) => readText(entry))).toEqual(['mine', 'on the nas']);
        expect(rootResults.some((entry) => entry.startsWith(externalDir))).toBe(false);

        const explicitDir = await crawl({
          pathsToCrawl: [join(tempRoot, 'nested', 'shared')],
          recursive: true,
          extensions: MEDIA_EXTENSIONS,
        });
        expect(explicitDir.map((entry) => readText(entry))).toEqual(['on the nas']);

        const combinedRoots = await crawl({
          pathsToCrawl: [tempRoot, join(tempRoot, 'nested', 'shared')],
          recursive: true,
          extensions: MEDIA_EXTENSIONS,
        });
        expect(combinedRoots.map((entry) => readText(entry))).toEqual(['mine', 'on the nas', 'on the nas']);

        const wildcardResults = await crawl({
          pathsToCrawl: [join(tempRoot, 'nested', '*')],
          recursive: true,
          extensions: MEDIA_EXTENSIONS,
        });
        expect(wildcardResults.map((entry) => readText(entry))).toEqual(['mine']);
        expect(
          wildcardResults.some((entry) => entry.startsWith(externalDir) || entry.includes(`${sep}shared${sep}`)),
        ).toBe(false);

        const explicitFile = await crawl({
          pathsToCrawl: [join(tempRoot, 'nested', 'link.jpg')],
          extensions: MEDIA_EXTENSIONS,
        });
        expect(explicitFile).toEqual([join(tempRoot, 'nested', 'link.jpg')]);
      } finally {
        await rm(externalDir, { recursive: true, force: true });
      }
    },
  );

  it('extracts static directory prefixes with globBase across POSIX and Windows roots', () => {
    expect(globBase('/*')).toBe('/');
    expect(globBase('/photos/*')).toBe('/photos');
    expect(globBase('/photos/2024-*/**')).toBe('/photos');
    const winSep = String.fromCodePoint(92);
    expect(globBase(`D:${winSep}*`)).toBe(`D:${winSep}`);
    expect(globBase(`D:${winSep}photos${winSep}*.jpg`)).toBe(`D:${winSep}photos`);
    expect(globBase('/photos')).toBeUndefined();
  });

  it('preserves escaped glob metacharacters in Windows exclusion patterns', async () => {
    await writeFile(join(tempRoot, 'image[1].jpg'), 'ignored');
    await writeFile(join(tempRoot, 'image1.jpg'), 'included');
    vi.mocked(platform).mockReturnValue('win32');

    const matched = await crawl({
      pathsToCrawl: [tempRoot],
      exclusionPattern: String.raw`**/image\[1\].jpg`,
      extensions: MEDIA_EXTENSIONS,
    });

    expect(matched.map((entry) => readText(entry))).toEqual(['included']);
  });

  describe('fixture matrix', () => {
    for (const fixture of CRAWL_FIXTURES) {
      if (process.platform === 'win32' && fixture.skipOnWindows) {
        test.skip(fixture.label);
        continue;
      }

      it(fixture.label, async () => {
        for (const virtualPath of Object.keys(fixture.files)) {
          const targetPath = virtualPath.startsWith(`${WORKSPACE_CWD}/`)
            ? join(tempRoot, 'cwd', virtualPath.slice(WORKSPACE_CWD.length))
            : join(tempRoot, virtualPath);
          await mkdir(dirname(targetPath), { recursive: true });
          await writeFile(targetPath, virtualPath);
        }

        const matched = await crawl({
          ...fixture.options,
          pathsToCrawl: fixture.options.pathsToCrawl.map((entry) =>
            isAbsolute(entry) ? `${tempRoot}${entry}` : relative(WORKSPACE_CWD, join(tempRoot, 'cwd', entry)),
          ),
          exclusionPattern: fixture.options.exclusionPattern?.startsWith('/')
            ? `${tempRoot}${fixture.options.exclusionPattern}`
            : fixture.options.exclusionPattern,
          extensions: MEDIA_EXTENSIONS,
        });

        const expected = Object.entries(fixture.files)
          .filter(([, included]) => included)
          .map(([virtualPath]) => virtualPath);

        expect(matched.map((entry) => readText(entry)).toSorted()).toEqual(expected.toSorted());
      });
    }
  });
});

const stubWellKnownEndpoint = (endpoint: string) =>
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ json: () => Promise.resolve({ api: { endpoint } }) }));

describe('discoverEndpoint', () => {
  const baseUrl = 'https://photos.example.com/';

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('resolves relative and same-origin absolute endpoints', async () => {
    stubWellKnownEndpoint('/api');
    await expect(discoverEndpoint(baseUrl)).resolves.toBe('https://photos.example.com/api');
    expect(vi.mocked(fetch)).toHaveBeenCalledWith(new URL('https://photos.example.com/.well-known/immich'));

    stubWellKnownEndpoint('https://photos.example.com/frameleaf/api');
    await expect(discoverEndpoint(baseUrl)).resolves.toBe('https://photos.example.com/frameleaf/api');
  });

  it('rejects cross-origin endpoints with a warning to prevent credential leakage', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const disallowedEndpoints = [
      'https://evil.example.net/api',
      // eslint-disable-next-line unicorn/prefer-https
      'http://photos.example.com/api',
      'https://photos.example.com:8443/api',
      '//evil.example.net/api',
    ];

    for (const candidate of disallowedEndpoints) {
      stubWellKnownEndpoint(candidate);
      await expect(discoverEndpoint(baseUrl)).resolves.toBeUndefined();
    }

    expect(warnSpy).toHaveBeenCalledTimes(4);
    expect(warnSpy.mock.calls[0][0]).toContain('https://evil.example.net');
  });

  it('follows same-host HTTPS upgrades while ignoring cross-host redirects', async () => {
    // eslint-disable-next-line unicorn/consistent-function-scoping
    const stubRedirect = (finalUrl: string) =>
      vi.stubGlobal(
        'fetch',
        vi.fn().mockResolvedValue({
          redirected: true,
          url: finalUrl,
          json: () => Promise.resolve({ api: { endpoint: '/api' } }),
        }),
      );

    // eslint-disable-next-line unicorn/prefer-https
    const httpBase = 'http://photos.example.com:2283/';
    stubRedirect('https://photos.example.com/.well-known/immich');
    await expect(discoverEndpoint(httpBase)).resolves.toBe('https://photos.example.com/api');

    stubRedirect('https://evil.example.net/.well-known/immich');
    await expect(discoverEndpoint(httpBase)).resolves.toBe(`${httpBase}api`);
  });

  it('returns undefined on network failures or malformed discovery payloads', async () => {
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('ECONNREFUSED')));
    await expect(discoverEndpoint(baseUrl)).resolves.toBeUndefined();

    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ json: () => Promise.resolve({ unrelated: true }) }));
    await expect(discoverEndpoint(baseUrl)).resolves.toBeUndefined();
  });
});

describe('Batcher', () => {
  let batcher: Batcher;
  let onBatch: Mock;

  beforeEach(() => {
    onBatch = vi.fn();
    batcher = new Batcher({ batchSize: 2, onBatch });
  });

  it('retains items enqueued synchronously inside onBatch', async () => {
    const batches: unknown[][] = [];
    batcher = new Batcher({
      batchSize: 2,
      onBatch: async (items) => {
        batches.push(items);
        if (batches.length === 1) {
          batcher.add('later');
        }
      },
    });

    batcher.add('first');
    await batcher.flush();
    await batcher.flush();
    expect(batches).toEqual([['first'], ['later']]);
  });

  it('propagates rejection from flush when the batch callback fails', async () => {
    const deferred = Promise.withResolvers<void>();
    batcher = new Batcher({ batchSize: 2, onBatch: () => deferred.promise });
    batcher.add('first');

    const pending = batcher.flush();
    expect(pending).toBeInstanceOf(Promise);

    const failure = new Error('upload failed');
    const assertion = expect(pending).rejects.toBe(failure);
    deferred.reject(failure);
    await assertion;
  });

  it.each([undefined, 100])('logs errors for automatic flushes with debounce=%s', async (debounceTimeMs) => {
    vi.useFakeTimers();
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const failure = new Error('upload failed');

    try {
      batcher = new Batcher({
        batchSize: debounceTimeMs ? 2 : 1,
        debounceTimeMs,
        onBatch: async () => {
          throw failure;
        },
      });
      batcher.add('first');
      await vi.runAllTimersAsync();
      expect(errorSpy).toHaveBeenCalledExactlyOnceWith('Batch failed:', failure);
    } finally {
      errorSpy.mockRestore();
      vi.useRealTimers();
    }
  });

  it('flushes immediately once the configured batch size is reached', () => {
    batcher.add('a');
    batcher.add('b');
    batcher.add('c');
    expect(onBatch).toHaveBeenCalledOnce();
    expect(onBatch).toHaveBeenCalledWith(['a', 'b']);
  });

  it('flushes pending items on explicit flush()', async () => {
    batcher.add('a');
    await batcher.flush();
    expect(onBatch).toHaveBeenCalledOnce();
    expect(onBatch).toHaveBeenCalledWith(['a']);
  });

  it('flushes pending items after the debounce interval elapses', () => {
    vi.useFakeTimers();
    batcher = new Batcher({ batchSize: 2, debounceTimeMs: 100, onBatch });
    batcher.add('a');
    expect(onBatch).not.toHaveBeenCalled();
    vi.advanceTimersByTime(200);
    expect(onBatch).toHaveBeenCalledOnce();
    expect(onBatch).toHaveBeenCalledWith(['a']);
    vi.useRealTimers();
  });
});
