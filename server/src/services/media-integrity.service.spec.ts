import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AssetType } from 'src/enum.js';
import { SharpOperationError } from 'src/queue/sharp-pool.js';
import { SharpResourceLimitError } from 'src/queue/sharp-protocol.js';
import { CryptoRepository } from 'src/repositories/crypto.repository.js';
import { StorageRepository } from 'src/repositories/storage.repository.js';
import { MediaIntegrityService, unchangedSince } from 'src/services/media-integrity.service.js';
import { RawRenderError, renderRawWithLibRaw } from 'src/utils/raw-renderer.js';
import { noteServerStrain, serverStrainedSince } from 'src/utils/server-strain.js';
import { getMocks } from 'test/utils.js';

// a file that cannot be opened for reading now, though it was hashed a moment before (FL-1337)
const unreadable = vi.hoisted(() => ({ path: undefined as string | undefined }));
// storage that never answers (FL-2211)
const hanging = vi.hoisted(() => ({ path: '/hanging/file' }));
vi.mock('node:fs/promises', async (original) => {
  const actual = await original<typeof import('node:fs/promises')>();
  return {
    ...actual,
    open: (path: string, ...rest: unknown[]) =>
      path === unreadable.path
        ? Promise.reject(Object.assign(new Error('EIO: i/o error'), { code: 'EIO' }))
        : (actual.open as (...args: unknown[]) => ReturnType<typeof actual.open>)(path, ...rest),
    stat: (path: string, ...rest: unknown[]) =>
      path === hanging.path
        ? new Promise(() => {})
        : (actual.stat as (...args: unknown[]) => ReturnType<typeof actual.stat>)(path, ...rest),
  };
});
vi.mock('src/utils/raw-renderer.js', async (original) => ({
  ...(await original<typeof import('src/utils/raw-renderer.js')>()),
  renderRawWithLibRaw: vi.fn(),
}));
describe(MediaIntegrityService.name, () => {
  const mocks = getMocks();
  const bytes = Buffer.from('synthetic original bytes');
  let directory: string;
  let input: { path: string; originalFileName: string; type: AssetType };
  let sut: MediaIntegrityService;
  beforeEach(async () => {
    vi.clearAllMocks();
    vi.mocked(renderRawWithLibRaw).mockReset();
    directory = await mkdtemp(join(tmpdir(), 'integrity-test-'));
    input = { path: join(directory, 'original.jpg'), originalFileName: 'original.jpg', type: AssetType.Image };
    await writeFile(input.path, bytes);
    sut = new MediaIntegrityService(
      new StorageRepository(mocks.logger as never),
      new CryptoRepository(),
      mocks.media as never,
    );
    mocks.media.decodeImage.mockResolvedValue({ data: bytes, info: {} } as never);
  });
  afterEach(async () => {
    vi.useRealTimers();
    vi.unstubAllEnvs();
    await rm(directory, { recursive: true, force: true });
  });
  it("integrity check counts an encrypted file as encrypted and doesn't hash it", async () => {
    // FL-721 (spec §8.3): a sealed Locked file is "encrypted, not checked", never corrupt
    await writeFile(input.path, Buffer.concat([Buffer.from('FLLK'), Buffer.alloc(64, 1)]));
    const hash = vi.spyOn(CryptoRepository.prototype, 'hashFileDigests');
    try {
      await expect(
        sut.validate({ ...input, deep: true, expected: { sha256: Buffer.alloc(32), sizeInBytes: bytes.length } }),
      ).resolves.toEqual({ status: 'encrypted', reason: 'locked_encrypted' });

      expect(hash).not.toHaveBeenCalled();
      expect(mocks.media.decodeImage).not.toHaveBeenCalled();
    } finally {
      hash.mockRestore();
    }
  });
  describe('fonts (FL-1359)', () => {
    const font = async (head: string) => {
      const path = join(directory, 'Lodge.ttf');
      await writeFile(path, Buffer.concat([Buffer.from(head, 'hex'), Buffer.alloc(64, 7)]));
      return { path, originalFileName: 'Lodge.ttf', type: AssetType.Other, deep: true };
    };

    it('a font whose bytes are stored and still start as a font is healthy, with nothing drawn', async () => {
      await expect(sut.validate(await font('00010000'))).resolves.toMatchObject({ status: 'healthy' });
      expect(mocks.media.decodeImage).not.toHaveBeenCalled();
    });

    it('a file that only has a font’s name is not something Frameleaf can check, never damage', async () => {
      await expect(sut.validate(await font('4d5a9000'))).resolves.toMatchObject({
        status: 'unsupported',
        reason: 'media_type_unsupported',
      });
    });
  });

  it('returns real dual hashes and identity', async () => {
    expect(await sut.validate(input)).toMatchObject({
      status: 'healthy',
      sizeInBytes: bytes.length,
      sha1: createHash('sha1').update(bytes).digest(),
      sha256: createHash('sha256').update(bytes).digest(),
      identity: { size: bytes.length, ino: expect.any(Number), dev: expect.any(Number) },
    });
  });
  it('refuses immediately on cancellation but settles only after noncooperative decode and retains its slot', async () => {
    vi.stubEnv('FRAMELEAF_MEDIA_VALIDATION_CONCURRENCY', '2');
    sut = new MediaIntegrityService(
      new StorageRepository(mocks.logger as never),
      new CryptoRepository(),
      mocks.media as never,
    );
    const entered = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    mocks.media.decodeImage.mockImplementation(async () => {
      entered.resolve();
      await resume.promise;
      return { data: bytes, info: {} } as never;
    });
    const first = sut.validateWithSettlement({ ...input, deep: true });
    await entered.promise;
    first.cancel();
    expect(await first.result).toEqual({ status: 'timeout', reason: 'validation_timeout' });
    let settled = false;
    void first.settled.then(() => {
      settled = true;
    });
    const second = sut.validateWithSettlement({ ...input, deep: true });
    expect(await sut.validate(input)).toEqual({ status: 'transient', reason: 'validation_busy' });
    expect(settled).toBe(false);
    resume.resolve();
    await Promise.all([first.settled, second.settled]);
    expect(settled).toBe(true);
    expect((await sut.validate(input)).status).toBe('healthy');
    expect(await first.result).toEqual({ status: 'timeout', reason: 'validation_timeout' });
  });

  it('scales validation concurrency past two and prevents videos from starving photos', async () => {
    vi.stubEnv('FRAMELEAF_MEDIA_VALIDATION_CONCURRENCY', '6');
    sut = new MediaIntegrityService(
      new StorageRepository(mocks.logger as never),
      new CryptoRepository(),
      mocks.media as never,
    );
    const videoGate = Promise.withResolvers<void>();
    mocks.media.probe.mockImplementation(async () => {
      await videoGate.promise;
      return { format: { duration: 10 }, videoStreams: [{ index: 0, timeBase: 30_000, duration: 10 }] } as never;
    });
    mocks.media.probePackets.mockResolvedValue({ presentation: { startPts: 0, endPts: 300_000 } } as never);
    // Max video slots for concurrency 6 is floor(6/2) = 3; a 4th video is busy while photos still run freely.
    const videoInput = { ...input, type: AssetType.Video, deep: true };
    const v1 = sut.validateWithSettlement(videoInput);
    const v2 = sut.validateWithSettlement(videoInput);
    const v3 = sut.validateWithSettlement(videoInput);
    expect(await sut.validate(videoInput)).toEqual({ status: 'transient', reason: 'validation_busy' });

    // Photos can still use the remaining 3 slots concurrently while all 3 video slots are occupied.
    const slotFreed = sut.waitForSlot();
    expect(await sut.validate({ ...input, deep: true })).toMatchObject({ status: 'healthy' });
    await expect(slotFreed).resolves.toBeUndefined();

    videoGate.resolve();
    await Promise.all([v1.settled, v2.settled, v3.settled]);
  });
  it('reports missing', async () => {
    await rm(input.path);
    expect(await sut.validate(input)).toEqual({ status: 'missing', reason: 'file_missing' });
  });
  it('rejects directories', async () => {
    expect(await sut.validate({ ...input, path: directory })).toEqual({
      status: 'unreadable',
      reason: 'not_regular_file',
    });
  });
  it.each([{ sizeInBytes: 1 }, { sha1: Buffer.alloc(20) }, { sha256: Buffer.alloc(32) }])(
    'rejects mismatch %j without invoking deep decoder',
    async (expected) => {
      expect(await sut.validate({ ...input, expected, deep: true })).toEqual({
        status: 'corrupt',
        reason: 'expected_mismatch',
      });
      expect(mocks.media.extract).not.toHaveBeenCalled();
      expect(mocks.media.probe).not.toHaveBeenCalled();
    },
  );
  it('rejects empty files without invoking deep decoder', async () => {
    await writeFile(input.path, Buffer.alloc(0));
    expect(await sut.validate({ ...input, deep: true })).toEqual({ status: 'corrupt', reason: 'empty_file' });
    expect(mocks.media.extract).not.toHaveBeenCalled();
    expect(mocks.media.probe).not.toHaveBeenCalled();
  });
  it.each([
    ['EACCES', 'unreadable', 'access_denied'],
    ['EIO', 'transient', 'io_failed'],
  ])('classifies %s', async (code, status, reason) => {
    const storage = new StorageRepository(mocks.logger as never);
    vi.spyOn(storage, 'stat').mockRejectedValue(Object.assign(new Error('/secret/path'), { code }));
    sut = new MediaIntegrityService(storage, new CryptoRepository(), mocks.media as never);
    expect(await sut.validate(input)).toEqual({ status, reason });
  });
  it('rejects mutation during hashing', async () => {
    const crypto = new CryptoRepository();
    const hash = crypto.hashFileDigests.bind(crypto);
    vi.spyOn(crypto, 'hashFileDigests').mockImplementation(async (path) => {
      const result = await hash(path);
      await writeFile(input.path, 'replacement');
      return result;
    });
    sut = new MediaIntegrityService(new StorageRepository(mocks.logger as never), crypto, mocks.media as never);
    expect(await sut.validate(input)).toEqual({ status: 'transient', reason: 'file_changed' });
  });
  it.each([
    [new Error('Unsupported file format or not RAW file'), 'unsupported', 'raw_decode_unsupported'],
    [Object.assign(new Error('private'), { killed: true }), 'timeout', 'decode_timeout'],
    [Object.assign(new Error('private'), { code: 'ENOENT' }), 'transient', 'decoder_unavailable'],
  ])('uses full RAW and classifies %j', async (error, status, reason) => {
    vi.mocked(renderRawWithLibRaw).mockRejectedValue(error);
    expect(await sut.validate({ ...input, originalFileName: 'original.nef', deep: true })).toEqual({ status, reason });
    expect(mocks.media.extract).not.toHaveBeenCalled();
  });
  describe('video (FL-1353)', () => {
    const video = () => ({ ...input, type: AssetType.Video, deep: true });
    const stream = { index: 0, timeBase: 30_000, duration: 10 };
    const walked = (seconds: number) => ({ presentation: { startPts: 0, endPts: seconds * stream.timeBase } });
    beforeEach(() => {
      mocks.media.probe.mockResolvedValue({ format: { duration: 10 }, videoStreams: [stream] } as never);
      mocks.media.probePackets.mockResolvedValue(walked(10) as never);
    });
    it('a video whose container opens and whose packets all read is healthy, with no decode', async () => {
      expect(await sut.validate(video())).toMatchObject({ status: 'healthy' });
      expect(mocks.media.probePackets).toHaveBeenCalledWith(input.path, 0, expect.any(Object));
    });
    it.each([
      ['Media process stopped making progress', { status: 'timeout', reason: 'decode_timeout' }],
      ['Media process execution deadline exceeded', { status: 'timeout', reason: 'decode_timeout' }],
      // killed from outside (out of memory, the host): nothing about the file
      ['ffprobe exited with code null: ', { status: 'transient', reason: 'decoder_resource_limit' }],
    ])('"%s" is no verdict on the file', async (message, expected) => {
      mocks.media.probePackets.mockRejectedValue(new Error(message));
      expect(await sut.validate(video())).toEqual(expected);
    });
    it('a probe that cannot start is a missing decoder', async () => {
      mocks.media.probe.mockRejectedValue(Object.assign(new Error('spawn ffprobe ENOENT'), { code: 'ENOENT' }));
      expect(await sut.validate(video())).toEqual({ status: 'transient', reason: 'decoder_unavailable' });
    });
    it('a container that will not open is damaged, in the decoder’s words without the path', async () => {
      mocks.media.probe.mockRejectedValue(
        new Error(`ffprobe exited with code 1: ${input.path}: Invalid data found when processing input\n`),
      );
      expect(await sut.validate(video())).toEqual({
        status: 'corrupt',
        reason: 'decode_failed',
        message: 'Invalid data found when processing input',
      });
    });
    it('words in the file’s path never decide the verdict', async () => {
      const path = join(directory, 'corrupt invalid damaged truncated.mp4');
      await writeFile(path, bytes);
      mocks.media.probe.mockRejectedValue(new Error(`ffprobe exited with code 1: ${path}: Protocol not found`));
      expect(await sut.validate({ ...video(), path })).toEqual({
        status: 'transient',
        reason: 'decode_unverified',
        message: 'Protocol not found',
      });
    });
    it('a video that ends well before its stated length is cut short', async () => {
      mocks.media.probePackets.mockResolvedValue(walked(4) as never);
      expect(await sut.validate(video())).toMatchObject({
        status: 'corrupt',
        reason: 'decode_failed',
        message: expect.stringContaining('truncated'),
      });
    });
    it('a read that stops early once and not again is a drive that could not be read, not damage', async () => {
      mocks.media.probePackets.mockResolvedValueOnce(walked(4) as never);
      expect(await sut.validate(video())).toMatchObject({ status: 'healthy' });
    });
    it('two short reads that stop in different places are no verdict', async () => {
      mocks.media.probePackets.mockResolvedValueOnce(walked(4) as never).mockResolvedValueOnce(walked(5) as never);
      expect(await sut.validate(video())).toEqual({ status: 'transient', reason: 'decode_unverified' });
    });
    it('"End of file" is also what a failed read says, so it is not damage', async () => {
      mocks.media.probe.mockRejectedValue(new Error(`ffprobe exited with code 1: ${input.path}: End of file\n`));
      expect(await sut.validate(video())).toEqual({
        status: 'transient',
        reason: 'decode_unverified',
        message: 'End of file',
      });
    });
    it('packets that cannot be timed say nothing about the length', async () => {
      mocks.media.probePackets.mockResolvedValue(null);
      expect(await sut.validate(video())).toMatchObject({ status: 'healthy' });
    });
    it('a file with no picture track is not a video Frameleaf can check', async () => {
      mocks.media.probe.mockResolvedValue({ format: { duration: 10 }, videoStreams: [] } as never);
      expect(await sut.validate(video())).toEqual({ status: 'unsupported', reason: 'decode_unsupported' });
    });
    it('walks the main picture track, the one thumbnails are cut from, not track 0 (FL-1357)', async () => {
      // probe lists the main track first: here a cover picture sits at index 0 and the film at index 2
      mocks.media.probe.mockResolvedValue({
        format: { duration: 10 },
        videoStreams: [
          { ...stream, index: 2 },
          { ...stream, index: 0, duration: 0 },
        ],
      } as never);
      expect(await sut.validate(video())).toMatchObject({ status: 'healthy' });
      expect(mocks.media.probePackets).toHaveBeenCalledWith(input.path, 2, expect.any(Object));
    });
    it.each(['A001_C001.braw', 'A001.R3D', 'A001.crm', 'DSC_0001.nev', 'A001.arx'])(
      'cinema RAW %s that ffmpeg cannot open is unsupported, never damaged (FL-1357)',
      async (originalFileName) => {
        mocks.media.probe.mockRejectedValue(
          new Error(`ffprobe exited with code 1: ${input.path}: Invalid data found when processing input\n`),
        );
        expect(await sut.validate({ ...video(), originalFileName })).toEqual({
          status: 'unsupported',
          reason: 'decode_unsupported',
        });
        mocks.media.probe.mockResolvedValue({ format: { duration: 10 }, videoStreams: [stream] } as never);
        mocks.media.probePackets.mockRejectedValue(new Error('ffprobe exited with code 1: moov atom not found'));
        expect(await sut.validate({ ...video(), originalFileName })).toEqual({
          status: 'unsupported',
          reason: 'decode_unsupported',
        });
      },
    );
    it('cinema RAW still reports a decoder that is missing or a check that stalled as they are', async () => {
      mocks.media.probe.mockRejectedValue(Object.assign(new Error('spawn ffprobe ENOENT'), { code: 'ENOENT' }));
      expect(await sut.validate({ ...video(), originalFileName: 'A001.braw' })).toEqual({
        status: 'transient',
        reason: 'decoder_unavailable',
      });
      mocks.media.probe.mockRejectedValue(new Error('Media process stopped making progress'));
      expect(await sut.validate({ ...video(), originalFileName: 'A001.braw' })).toEqual({
        status: 'timeout',
        reason: 'decode_timeout',
      });
    });
    it('a large file is given as long as it keeps making progress', async () => {
      vi.useFakeTimers();
      const crypto = new CryptoRepository();
      const digests = { sha1: Buffer.alloc(20), sha256: Buffer.alloc(32), sizeInBytes: bytes.length };
      const entered = Promise.withResolvers<void>();
      vi.spyOn(crypto, 'hashFileDigests').mockImplementation(async (_path, options) => {
        entered.resolve();
        // ten minutes of hashing, a chunk a minute
        for (let minute = 0; minute < 10; minute++) {
          await new Promise((resolve) => setTimeout(resolve, 60_000));
          options?.onProgress?.(1);
        }
        return digests;
      });
      mocks.media.probePackets.mockImplementation(async (_path, _index, options) => {
        for (let minute = 0; minute < 10; minute++) {
          await new Promise((resolve) => setTimeout(resolve, 60_000));
          options?.onProgress?.();
        }
        return walked(10) as never;
      });
      sut = new MediaIntegrityService(new StorageRepository(mocks.logger as never), crypto, mocks.media as never);
      const result = sut.validate(video());
      await entered.promise; // the checks before hashing read the real file
      await vi.advanceTimersByTimeAsync(20 * 60_000);
      expect(await result).toMatchObject({ status: 'healthy' });
    });
    it('hashing that stalls is stopped, and told to stop', async () => {
      vi.useFakeTimers();
      const crypto = new CryptoRepository();
      let hashSignal: AbortSignal | undefined;
      const entered = Promise.withResolvers<void>();
      vi.spyOn(crypto, 'hashFileDigests').mockImplementation((_path, options) => {
        hashSignal = options?.signal;
        entered.resolve();
        return new Promise(() => {});
      });
      sut = new MediaIntegrityService(new StorageRepository(mocks.logger as never), crypto, mocks.media as never);
      const result = sut.validate(video());
      await entered.promise;
      await vi.advanceTimersByTimeAsync(120_000);
      expect(await result).toEqual({ status: 'timeout', reason: 'validation_timeout' });
      expect(hashSignal?.aborted).toBe(true);
    });
  });
  describe('a picture a strict decoder complains about (FL-1353)', () => {
    const strictOnly = (message: string) =>
      mocks.media.decodeImage.mockImplementation((_input, options) =>
        options.processInvalidImages
          ? Promise.resolve({ data: bytes, info: {}, rung: 'lenient' } as never)
          : Promise.reject(new SharpOperationError(message, true)),
      );
    it('an old JPEG that only lacks its end marker opens, so it is healthy', async () => {
      strictOnly('VipsJpeg: Premature end of JPEG file');
      mocks.media.pictureSaved.mockResolvedValue(100);
      expect(await sut.validate({ ...input, deep: true })).toMatchObject({ status: 'healthy' });
    });
    it('a JPEG really missing rows of its picture is cut short', async () => {
      strictOnly('VipsJpeg: Premature end of JPEG file');
      mocks.media.pictureSaved.mockResolvedValue(60);
      expect(await sut.validate({ ...input, deep: true })).toEqual({
        status: 'corrupt',
        reason: 'decode_failed',
        message: 'VipsJpeg: Premature end of JPEG file',
      });
    });
    it('a JPEG only another decoder can read is healthy, and its rows are not counted (FL-1356)', async () => {
      mocks.media.decodeImage.mockImplementation((_input, options) =>
        options.ladder === 'strict'
          ? Promise.reject(new SharpOperationError('VipsJpeg: Premature end of JPEG file', true))
          : Promise.resolve({ data: bytes, info: {}, rung: 'djpeg' } as never),
      );
      mocks.media.pictureSaved.mockResolvedValue(10);
      expect(await sut.validate({ ...input, deep: true })).toMatchObject({ status: 'healthy' });
      expect(mocks.media.pictureSaved).not.toHaveBeenCalled();
      // the preview stored inside a file proves nothing about the picture, so that rung is not asked for
      expect(mocks.media.decodeImage).toHaveBeenLastCalledWith(input.path, {
        colorspace: 'srgb',
        processInvalidImages: true,
        ladder: 'pixels',
      });
    });
    it('any other complaint about a picture that opens is not damage', async () => {
      strictOnly('VipsJpeg: Invalid SOS parameters for sequential JPEG');
      expect(await sut.validate({ ...input, deep: true })).toMatchObject({ status: 'healthy' });
      expect(mocks.media.pictureSaved).not.toHaveBeenCalled();
    });
    it('a second read that was killed is no verdict, whatever the strict reader said', async () => {
      mocks.media.decodeImage.mockImplementation((_input, options) =>
        Promise.reject(
          options.processInvalidImages
            ? new SharpOperationError('Sharp child closed (SIGKILL)')
            : new SharpOperationError('VipsJpeg: Premature end of JPEG file', true),
        ),
      );
      expect(await sut.validate({ ...input, deep: true })).toEqual({
        status: 'transient',
        reason: 'decoder_resource_limit',
      });
    });
    it('a damage word in the folder name is not read as damage', async () => {
      const folder = join(directory, 'corrupt');
      await mkdir(folder);
      const path = join(folder, 'original.jpg');
      await writeFile(path, bytes);
      mocks.media.decodeImage.mockRejectedValue(new SharpOperationError(`Input file ${path} could not be read`, true));
      expect(await sut.validate({ ...input, path, deep: true })).toMatchObject({
        status: 'transient',
        reason: 'decode_unverified',
      });
    });
    it('"invalid" alone, on a picture that will not open, is a suspicion and not confirmed damage', async () => {
      mocks.media.decodeImage.mockRejectedValue(new SharpOperationError('VipsJpeg: Invalid component ID', true));
      expect(await sut.validate({ ...input, deep: true })).toEqual({
        status: 'transient',
        reason: 'decode_unverified',
        message: 'VipsJpeg: Invalid component ID',
      });
    });
    it.each([
      [new SharpResourceLimitError('Input image exceeds pixel limit'), false],
      [new SharpOperationError('Sharp child closed (SIGKILL)'), true],
    ])('%s is no verdict on the file; the server is behind: %s', async (error, strained) => {
      const before = Date.now() - 1;
      vi.setSystemTime(0);
      noteServerStrain();
      vi.useRealTimers();
      mocks.media.decodeImage.mockRejectedValue(error);
      expect(await sut.validate({ ...input, deep: true })).toEqual({
        status: 'transient',
        reason: 'decoder_resource_limit',
      });
      expect(serverStrainedSince(before)).toBe(strained);
    });
  });
  it('an unsupported-format message on a JPEG with junk in front is corrupt', async () => {
    await writeFile(input.path, Buffer.concat([Buffer.alloc(300, 7), Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3])]));
    mocks.media.decodeImage.mockRejectedValue(new Error('Input buffer contains unsupported image format'));
    expect(await sut.validate({ ...input, deep: true })).toEqual({
      status: 'corrupt',
      reason: 'decode_failed',
      message: 'Input buffer contains unsupported image format',
    });
  });
  describe('design files (FL-1358)', () => {
    const design = async (name: string, bytes: Buffer) => {
      const path = join(directory, name);
      await writeFile(path, bytes);
      return sut.validate({ ...input, path, originalFileName: name, deep: true });
    };

    it('are proved by their checksum and signature, and never decoded', async () => {
      mocks.media.decodeImage.mockRejectedValue(new Error('magickload: corrupt image, premature end of file'));
      for (const [name, start] of [
        ['layers.psd', '8BPS\0\u{1}'],
        ['poster.psb', '8BPS\0\u{2}'],
        ['brochure.pdf', '%PDF-1.7'],
        ['logo.ai', '%PDF-1.5'],
        ['logo.eps', '%!PS-Adobe-3.0 EPSF-3.0'],
        ['screens.sketch', 'PK\u{3}\u{4}'],
      ]) {
        const result = await design(name, Buffer.concat([Buffer.from(start, 'latin1'), Buffer.alloc(64, 7)]));
        expect(result, name).toMatchObject({ status: 'healthy' });
      }
      expect(mocks.media.decodeImage).not.toHaveBeenCalled();
      expect(renderRawWithLibRaw).not.toHaveBeenCalled();
    });

    it('with another format inside are not supported, never damaged', async () => {
      // A JPEG thumbnail further in does not make a file a JPEG, and a wrong start is not proof of damage.
      const bytes = Buffer.concat([Buffer.alloc(128, 7), Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3])]);
      expect(await design('original.psd', bytes)).toEqual({ status: 'unsupported', reason: 'media_type_unsupported' });
      expect(mocks.media.decodeImage).not.toHaveBeenCalled();
    });

    it('still report bytes that changed since they were stored', async () => {
      const path = join(directory, 'layers.psd');
      await writeFile(path, Buffer.from('8BPS\0\u{1} changed'));
      expect(
        await sut.validate({
          ...input,
          path,
          originalFileName: 'layers.psd',
          deep: true,
          expected: { sha1: Buffer.alloc(20, 1) },
        }),
      ).toEqual({ status: 'corrupt', reason: 'expected_mismatch' });
    });
  });
  it('an unsupported-format message on a JPEG it could not read back is busy, never unsupported', async () => {
    mocks.media.decodeImage.mockImplementation(() => {
      unreadable.path = input.path;
      return Promise.reject(new Error('Input buffer contains unsupported image format'));
    });
    try {
      // "left as it is" would file a damaged JPEG away for good on one failed read
      expect(await sut.validate({ ...input, deep: true })).toEqual({ status: 'transient', reason: 'io_failed' });
    } finally {
      unreadable.path = undefined;
    }
  });
  it('an unsupported-format message on a file with no JPEG marker stays unsupported', async () => {
    mocks.media.decodeImage.mockRejectedValue(new Error('Input buffer contains unsupported image format'));
    expect(await sut.validate({ ...input, deep: true })).toEqual({
      status: 'unsupported',
      reason: 'decode_unsupported',
      message: 'Input buffer contains unsupported image format',
    });
  });
  it("checks the camera's own picture when no decoder reads the sensor (FL-1355)", async () => {
    const preview = Buffer.from('camera preview');
    vi.mocked(renderRawWithLibRaw).mockRejectedValue(new RawRenderError('unsupported', 'ERR_RAW_UNSUPPORTED'));
    mocks.media.renderRaw.mockResolvedValueOnce({ rung: 'preview', buffer: preview });
    expect(await sut.validate({ ...input, originalFileName: 'original.nef', deep: true })).toMatchObject({
      status: 'healthy',
    });
    expect(mocks.media.decodeImage).toHaveBeenCalledWith(preview, expect.objectContaining({ ladder: 'strict' }));
  });
  it("does not read the camera's picture out of a file over the image worker's byte limit (FL-1355)", async () => {
    vi.mocked(renderRawWithLibRaw).mockRejectedValue(new RawRenderError('unsupported', 'ERR_RAW_UNSUPPORTED'));
    mocks.media.renderRaw.mockClear();
    const storage = new StorageRepository(mocks.logger as never);
    const stat = storage.stat.bind(storage);
    let calls = 0;
    // the check's own two looks at the file see it as it is; the look before extraction sees 9 GiB, over any budget
    vi.spyOn(storage, 'stat').mockImplementation(async (path) => {
      const real = await stat(path);
      return ++calls === 2
        ? Object.assign(Object.create(Object.getPrototypeOf(real)), real, { size: 9 * 1024 ** 3 })
        : real;
    });
    sut = new MediaIntegrityService(storage, new CryptoRepository(), mocks.media as never);
    expect(await sut.validate({ ...input, originalFileName: 'original.nef', deep: true })).toEqual({
      status: 'unsupported',
      reason: 'raw_decode_unsupported',
    });
    expect(mocks.media.renderRaw).not.toHaveBeenCalled();
  });
  it('leaves the check undecided while the second decoder is busy (FL-1355)', async () => {
    vi.mocked(renderRawWithLibRaw).mockRejectedValue(new RawRenderError('unsupported', 'ERR_RAW_UNSUPPORTED'));
    mocks.media.renderRaw.mockRejectedValueOnce(new RawRenderError('resource_limit', 'ERR_RAW_DEVELOPER_BUSY'));
    expect(await sut.validate({ ...input, originalFileName: 'original.gpr', deep: true })).toEqual({
      status: 'transient',
      reason: 'decoder_resource_limit',
    });
  });
  it('decodes a half-size sensor render of a RAW (FL-1355)', async () => {
    vi.mocked(renderRawWithLibRaw).mockResolvedValue(bytes);
    expect(await sut.validate({ ...input, originalFileName: 'original.nef', deep: true })).toMatchObject({
      status: 'healthy',
    });
    expect(renderRawWithLibRaw).toHaveBeenCalledExactlyOnceWith(input.path, expect.any(AbortSignal), {
      halfSize: true,
    });
    expect(mocks.media.decodeImage).toHaveBeenCalledWith(bytes, {
      colorspace: 'srgb',
      processInvalidImages: false,
      ladder: 'strict',
    });
    expect(mocks.media.extract).not.toHaveBeenCalled();
  });
  it.each([
    ['unsupported', 'ERR_RAW_UNSUPPORTED', 'unsupported', 'raw_decode_unsupported'],
    ['dependency_missing', 'ENOENT', 'transient', 'decoder_unavailable'],
    ['timeout', 'ETIMEDOUT', 'timeout', 'decode_timeout'],
    ['cancelled', 'ABORT_ERR', 'timeout', 'validation_timeout'],
    ['resource_limit', 'ERR_RAW_RESOURCE_LIMIT', 'transient', 'decoder_resource_limit'],
    ['damaged', 'ERR_RAW_DAMAGED', 'transient', 'raw_decode_damaged'],
    ['io', 'EACCES', 'unreadable', 'access_denied'],
    ['io', 'EIO', 'transient', 'io_failed'],
    ['decode_failed', 'ERR_RAW_DECODE', 'transient', 'decode_unverified'],
  ] as const)('maps typed RAW %s without confirming corruption', async (failure, code, status, reason) => {
    vi.mocked(renderRawWithLibRaw).mockRejectedValue(new RawRenderError(failure, code));
    mocks.media.renderRaw.mockReset().mockRejectedValue(new RawRenderError('unsupported', 'ERR_RAW_UNSUPPORTED'));
    expect(await sut.validate({ ...input, originalFileName: 'original.nef', deep: true })).toEqual({ status, reason });
    // only "no decoder reads this" goes down the ladder; running out of time or memory proves nothing
    expect(mocks.media.renderRaw).toHaveBeenCalledTimes(failure === 'unsupported' ? 1 : 0);
    expect(mocks.media.decodeImage).not.toHaveBeenCalled();
  });

  it('aborts an active RAW decoder at the validation deadline', async () => {
    vi.useFakeTimers();
    const { promise: ready, resolve: started } = Promise.withResolvers<void>();
    let decoderSignal: AbortSignal | undefined;
    vi.mocked(renderRawWithLibRaw).mockImplementation((_path, signal) => {
      decoderSignal = signal;
      started();
      return new Promise((_resolve, reject) => {
        signal!.addEventListener('abort', () => reject(new RawRenderError('cancelled', 'ABORT_ERR')), { once: true });
      });
    });
    const result = sut.validate({ ...input, originalFileName: 'original.nef', deep: true });
    await ready;
    await vi.advanceTimersByTimeAsync(120_000);
    expect(await result).toEqual({ status: 'timeout', reason: 'validation_timeout' });
    expect(decoderSignal?.aborted).toBe(true);
    expect(mocks.media.decodeImage).not.toHaveBeenCalled();
  });

  it('reports malformed image', async () => {
    mocks.media.decodeImage.mockRejectedValue(new Error('premature end of JPEG'));
    expect(await sut.validate({ ...input, deep: true })).toEqual({
      status: 'corrupt',
      reason: 'decode_failed',
      message: 'premature end of JPEG',
    });
  });
  it('bounds a stalled operation', async () => {
    vi.useFakeTimers();
    const storage = new StorageRepository(mocks.logger as never);
    vi.spyOn(storage, 'stat').mockImplementation(() => new Promise(() => {}));
    sut = new MediaIntegrityService(storage, new CryptoRepository(), mocks.media as never);
    const result = sut.validate(input);
    await vi.advanceTimersByTimeAsync(120_000);
    expect(await result).toEqual({ status: 'timeout', reason: 'validation_timeout' });
  });
  it.each([
    ['600000', 600_000],
    ['1', 10_000],
    ['999999999', 86_400_000],
    ['invalid', 120_000],
  ])('bounds configured validation deadline %s', async (setting, deadline) => {
    vi.stubEnv('FRAMELEAF_MEDIA_VALIDATION_TIMEOUT_MS', setting);
    vi.useFakeTimers();
    const storage = new StorageRepository(mocks.logger as never);
    vi.spyOn(storage, 'stat').mockImplementation(() => new Promise(() => {}));
    sut = new MediaIntegrityService(storage, new CryptoRepository(), mocks.media as never);
    const result = sut.validate(input);
    const settled = vi.fn();
    void result.then(settled);
    await vi.advanceTimersByTimeAsync(deadline - 1);
    expect(settled).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(await result).toEqual({ status: 'timeout', reason: 'validation_timeout' });
  });
  it('counts a file as changed when its storage does not answer in time (FL-2211)', async () => {
    await expect(unchangedSince(hanging.path, 10)({ identity: {} as never })).resolves.toBe(false);
  });
  it('keeps timed-out native work within the global validation limit', async () => {
    vi.stubEnv('FRAMELEAF_MEDIA_VALIDATION_CONCURRENCY', '2');
    vi.useFakeTimers();
    const storage = new StorageRepository(mocks.logger as never);
    vi.spyOn(storage, 'stat').mockImplementation(() => new Promise(() => {}));
    sut = new MediaIntegrityService(storage, new CryptoRepository(), mocks.media as never);
    const pending = [sut.validate(input), sut.validate(input)];
    await vi.advanceTimersByTimeAsync(120_000);
    expect(await Promise.all(pending)).toEqual([
      { status: 'timeout', reason: 'validation_timeout' },
      { status: 'timeout', reason: 'validation_timeout' },
    ]);
    expect(await sut.validate(input)).toEqual({ status: 'transient', reason: 'validation_busy' });
    expect(storage.stat).toHaveBeenCalledTimes(2);
  });

  it('reuses precomputed digests when inode identity matches and rehashes when the file changed', async () => {
    const { stat } = await import('node:fs/promises');
    const before = await stat(input.path);
    const precomputedDigests = {
      sha1: createHash('sha1').update(bytes).digest(),
      sha256: createHash('sha256').update(bytes).digest(),
      sizeInBytes: bytes.length,
      identity: { dev: before.dev, ino: before.ino, size: before.size, mtimeMs: before.mtimeMs },
    };
    const hashSpy = vi.spyOn(CryptoRepository.prototype, 'hashFileDigests');
    try {
      const result = await sut.validate({ ...input, deep: true, precomputedDigests });
      expect(result).toMatchObject({
        status: 'healthy',
        sha1: precomputedDigests.sha1,
        sha256: precomputedDigests.sha256,
        sizeInBytes: bytes.length,
      });
      expect(hashSpy).not.toHaveBeenCalled();
      expect(mocks.media.decodeImage).toHaveBeenCalledTimes(1);

      // If inode identity no longer matches (e.g. different mtimeMs), it falls back to hashing from disk.
      const fallback = await sut.validate({
        ...input,
        deep: true,
        precomputedDigests: {
          ...precomputedDigests,
          identity: { ...precomputedDigests.identity, mtimeMs: before.mtimeMs - 1000 },
        },
      });
      expect(fallback).toMatchObject({ status: 'healthy', sha256: precomputedDigests.sha256 });
      expect(hashSpy).toHaveBeenCalledTimes(1);
    } finally {
      hashSpy.mockRestore();
    }
  });
});
