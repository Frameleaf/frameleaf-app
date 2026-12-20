import { type ChildProcess, fork } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import sharp from 'sharp';
import { AssetEditAction, type AssetEditActionItem } from 'src/dtos/editing.dto.js';
import { Colorspace, ImageFormat } from 'src/enum.js';
import { SharpOperations, computePersonThumbnailCrop } from 'src/queue/sharp-operations.js';
import { SharpProcessPool } from 'src/queue/sharp-pool.js';
import { sharpPayloadBytes } from 'src/queue/sharp-protocol.js';

describe('isolated thumbnail batch', () => {
  it('retains the decoded-buffer limit before writing any output', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'sharp-thumbnail-limit-'));
    const input = join(directory, 'original.png');
    const output = join(directory, 'preview.jpeg');
    await sharp({ create: { width: 128, height: 128, channels: 3, background: 'red' } })
      .png()
      .toFile(input);
    const pool = new SharpProcessPool({ workers: 1, pending: 0, maxBytes: 4096 });
    try {
      await expect(
        pool.run('generateImageThumbnails', [
          input,
          { colorspace: Colorspace.Srgb, processInvalidImages: false },
          {
            outputs: [{ path: output, options: { format: ImageFormat.Jpeg, quality: 80 } }],
            edits: [],
            checkTransparency: false,
          },
        ]),
      ).rejects.toThrow('decoded buffer is too large');
      await expect(readFile(output)).rejects.toMatchObject({ code: 'ENOENT' });
    } finally {
      await pool.close();
      await rm(directory, { recursive: true, force: true });
    }
  }, 30_000);

  it('distinguishes decode failures from output failures for RAW fallback', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'sharp-thumbnail-error-'));
    const input = await sharp({ create: { width: 16, height: 8, channels: 3, background: 'red' } })
      .png()
      .toBuffer();
    const pool = new SharpProcessPool({ workers: 1, pending: 0 });
    const decode = { colorspace: Colorspace.Srgb, processInvalidImages: false };
    const batch = {
      outputs: [
        { path: join(directory, 'missing', 'preview.jpeg'), options: { format: ImageFormat.Jpeg, quality: 80 } },
      ],
      edits: [],
      checkTransparency: false,
    };
    try {
      await expect(
        pool.run('generateImageThumbnails', [Buffer.from('damaged image'), decode, batch]),
      ).rejects.toMatchObject({
        decodeFailure: true,
      });
      await expect(pool.run('generateImageThumbnails', [input, decode, batch])).rejects.toMatchObject({
        decodeFailure: false,
      });
    } finally {
      await pool.close();
      await rm(directory, { recursive: true, force: true });
    }
  }, 30_000);

  it.each([false, true])(
    'keeps decoded pixels in one zero-pending child request (fullsize: %s)',
    async (fullsize) => {
      const directory = await mkdtemp(join(tmpdir(), 'sharp-thumbnail-'));
      const input = join(directory, 'original.png');
      const pixels = Buffer.alloc(512 * 256 * 4);
      for (let index = 0; index < pixels.length; index++) {
        pixels[index] = index % 251;
      }
      await sharp(pixels, { raw: { width: 512, height: 256, channels: 4 } })
        .withMetadata({ orientation: 6 })
        .png()
        .toFile(input);
      const original = await readFile(input);
      const requests: unknown[] = [];
      const results: unknown[] = [];
      const progress: number[] = [];
      const pool = new SharpProcessPool({
        workers: 1,
        pending: 0,
        createChild: () => {
          const child = fork(new URL('sharp-worker.ts', import.meta.url), [], {
            serialization: 'advanced',
            stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
            execArgv: ['--import', 'tsx'],
          });
          const send = child.send.bind(child);
          child.send = ((...args: Parameters<ChildProcess['send']>) => {
            requests.push(args[0]);
            return Reflect.apply(send, child, args) as boolean;
          }) as ChildProcess['send'];
          child.on('message', (message: { type: string; value: unknown; completed: number }) => {
            if (message.type === 'result') results.push(message.value);
            else if (message.type === 'progress') progress.push(message.completed);
          });
          return child;
        },
      });
      const decode = { colorspace: Colorspace.P3, processInvalidImages: false, size: fullsize ? undefined : 128 };
      const outputs = [
        { path: join(directory, 'thumbnail.webp'), options: { format: ImageFormat.Webp, quality: 80, size: 32 } },
        {
          path: join(directory, 'preview.jpeg'),
          options: { format: ImageFormat.Jpeg, quality: 80, size: 64, progressive: true },
        },
        ...(fullsize
          ? [{ path: join(directory, 'fullsize.webp'), options: { format: ImageFormat.Webp, quality: 100 } }]
          : []),
      ];
      const edits: AssetEditActionItem[] = [{ action: AssetEditAction.Rotate, parameters: { angle: 90 } }];
      try {
        const result = await pool.run('generateImageThumbnails', [
          input,
          decode,
          { outputs, edits, checkTransparency: true },
        ]);
        expect(result.info).toMatchObject({ width: fullsize ? 256 : 128, height: fullsize ? 512 : 256, channels: 4 });
        expect(result.isTransparent).toBe(true);
        expect(requests).toHaveLength(1);
        expect(results).toHaveLength(1);
        expect(sharpPayloadBytes(requests[0])).toBeLessThan(4096);
        expect(sharpPayloadBytes(results[0])).toBeLessThan(4096);
        expect(result).not.toHaveProperty('data');
        expect(progress).toHaveLength(2 + outputs.length);

        // The former separate operations are the byte-for-byte compatibility reference.
        const legacy = new SharpOperations();
        const { data, info } = await legacy.decodeImage(input, decode);
        const base = { colorspace: decode.colorspace, processInvalidImages: false, raw: info, edits };
        expect(result.thumbhash).toEqual(await legacy.generateThumbhash(data, base));
        for (const output of outputs) {
          const reference = output.path + '.reference';
          await legacy.generateThumbnail(data, { ...output.options, ...base }, reference);
          expect(await readFile(output.path)).toEqual(await readFile(reference));
          const metadata = await sharp(output.path).metadata();
          expect(metadata.exif).toBeUndefined();
          expect(metadata.icc).toBeDefined();
        }
        expect((await sharp(outputs[1].path).metadata()).isProgressive).toBe(true);
        expect(await readFile(input)).toEqual(original);
      } finally {
        await pool.close();
        await rm(directory, { recursive: true, force: true });
      }
    },
    30_000,
  );

  it('crops a person thumbnail in a single worker operation without returning raw pixels over IPC', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'frameleaf-sharp-person-'));
    const input = join(directory, 'source.png');
    const output = join(directory, 'person.jpeg');
    const reference = join(directory, 'person-ref.jpeg');
    await sharp({
      create: { width: 400, height: 500, channels: 3, background: { r: 60, g: 120, b: 180 } },
    })
      .png()
      .toFile(input);

    const requests: unknown[] = [];
    const results: unknown[] = [];
    const pool = new SharpProcessPool({
      workers: 1,
      pending: 0,
      createChild: () => {
        const child = fork(new URL('sharp-worker.ts', import.meta.url), [], {
          serialization: 'advanced',
          stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
          execArgv: ['--import', 'tsx'],
        });
        const send = child.send.bind(child);
        child.send = ((...args: Parameters<ChildProcess['send']>) => {
          requests.push(args[0]);
          return Reflect.apply(send, child, args) as boolean;
        }) as ChildProcess['send'];
        child.on('message', (message: { type: string; value: unknown }) => {
          if (message.type === 'result') results.push(message.value);
        });
        return child;
      },
    });
    const decode = { colorspace: Colorspace.P3, processInvalidImages: false };
    const personOptions = {
      box: { x1: 100, y1: 100, x2: 200, y2: 250 },
      oldWidth: 400,
      oldHeight: 500,
      format: ImageFormat.Jpeg,
      quality: 80,
      size: 250,
    };
    try {
      await pool.run('generatePersonThumbnail', [input, decode, personOptions, output]);
      expect(requests).toHaveLength(1);
      expect(results).toHaveLength(1);
      expect(sharpPayloadBytes(requests[0])).toBeLessThan(1024);
      expect(sharpPayloadBytes(results[0])).toBeLessThan(1024);

      const legacy = new SharpOperations();
      const { data, info } = await legacy.decodeImage(input, decode);
      const crop = computePersonThumbnailCrop(
        { old: { width: 400, height: 500 }, new: { width: info.width, height: info.height } },
        personOptions.box,
      );
      await legacy.generateThumbnail(
        data,
        {
          colorspace: decode.colorspace,
          format: ImageFormat.Jpeg,
          raw: info,
          quality: 80,
          progressive: false,
          processInvalidImages: false,
          size: 250,
          edits: [{ action: AssetEditAction.Crop, parameters: crop }],
        },
        reference,
      );
      expect(await readFile(output)).toEqual(await readFile(reference));
    } finally {
      await pool.close();
      await rm(directory, { recursive: true, force: true });
    }
  }, 30_000);

  it('clamps person thumbnail crop boxes to image bounds', () => {
    expect(
      computePersonThumbnailCrop(
        { old: { width: 400, height: 500 }, new: { width: 1000, height: 1000 } },
        { x1: 100, y1: 100, x2: 200, y2: 200 },
      ),
    ).toEqual({ x: 238, y: 163, width: 274, height: 274 });
    expect(
      computePersonThumbnailCrop(
        { old: { width: 1080, height: 1920 }, new: { width: 2160, height: 3840 } },
        { x1: 0, y1: 100, x2: 255, y2: 240 },
      ),
    ).toEqual({ x: 0, y: 85, width: 510, height: 510 });
    expect(
      computePersonThumbnailCrop(
        { old: { width: 500, height: 500 }, new: { width: 1000, height: 1000 } },
        { x1: 300, y1: 300, x2: 495, y2: 495 },
      ),
    ).toEqual({ x: 591, y: 591, width: 408, height: 408 });
    expect(
      computePersonThumbnailCrop(
        { old: { width: 4624, height: 3080 }, new: { width: 4624, height: 3080 } },
        { x1: -10, y1: 100, x2: 412, y2: 436 },
      ),
    ).toEqual({ x: 0, y: 62, width: 412, height: 412 });
    expect(
      computePersonThumbnailCrop(
        { old: { width: 2162, height: 1440 }, new: { width: 4624, height: 3080 } },
        { x1: 2097, y1: 0, x2: 2171, y2: 152 },
      ),
    ).toEqual({ x: 4485, y: 94, width: 138, height: 138 });
  });
});

describe('inline palette and quality of a thumbnail batch (FL-2212)', () => {
  const sut = new SharpOperations();
  let directory: string;
  beforeAll(async () => {
    directory = await mkdtemp(join(tmpdir(), 'sharp-thumbnail-inline-'));
  });
  afterAll(async () => {
    await rm(directory, { recursive: true, force: true });
  });
  const outputs = (name: string) => [
    { path: join(directory, `${name}-thumbnail.webp`), options: { format: ImageFormat.Webp, quality: 80, size: 250 } },
    { path: join(directory, `${name}-preview.jpeg`), options: { format: ImageFormat.Jpeg, quality: 80, size: 1440 } },
  ];

  it('gives no inline palette for Display P3 output, whose numbers are not sRGB', async () => {
    const input = await sharp({ create: { width: 64, height: 64, channels: 3, background: '#ff0000' } })
      .png()
      .toBuffer();
    const batch = (name: string) => ({ outputs: outputs(name), edits: [], checkTransparency: false });
    const srgb = await sut.generateImageThumbnails(
      input,
      { colorspace: Colorspace.Srgb, processInvalidImages: false },
      batch('srgb'),
    );
    expect(srgb.palette?.swatches).toEqual([expect.objectContaining({ hex: '#ff0000' })]);
    const p3 = await sut.generateImageThumbnails(
      input,
      { colorspace: Colorspace.P3, processInvalidImages: false },
      batch('p3'),
    );
    expect(p3.palette).toBeUndefined();
  });

  it('measures quality on the preview it wrote, crop included, as the Best Photos job does', async () => {
    // noise on the left, flat grey on the right: a crop to either half changes every statistic
    const width = 3000;
    const height = 2000;
    const pixels = Buffer.alloc(width * height * 3, 128);
    let seed = 1;
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width / 2; x++) {
        seed = (seed * 1_103_515_245 + 12_345) & 0x7f_ff_ff_ff;
        pixels.fill(seed & 0xff, (y * width + x) * 3, (y * width + x) * 3 + 3);
      }
    }
    const input = await sharp(pixels, { raw: { width, height, channels: 3 } })
      .png()
      .toBuffer();
    const decode = { colorspace: Colorspace.Srgb, processInvalidImages: false };
    for (const [name, edits] of [
      ['whole', []],
      ['cropped', [{ action: AssetEditAction.Crop, parameters: { x: 1500, y: 0, width: 1500, height: 2000 } }]],
    ] as [string, AssetEditActionItem[]][]) {
      const written = outputs(name);
      const { quality } = await sut.generateImageThumbnails(input, decode, {
        outputs: written,
        edits,
        checkTransparency: false,
        qualityFrom: written[1].path,
      });
      const expected = await sut.measureImageQuality(written[1].path);
      // libvips sums in threads, so the last digits vary between two reads of one file
      for (const [key, value] of Object.entries(expected)) {
        expect(quality?.[key as keyof typeof expected], `${name} ${key}`).toBeCloseTo(value, 6);
      }
    }
    const { quality } = await sut.generateImageThumbnails(input, decode, {
      outputs: outputs('none'),
      edits: [],
      checkTransparency: false,
    });
    expect(quality).toBeUndefined();
  }, 60_000);
});
