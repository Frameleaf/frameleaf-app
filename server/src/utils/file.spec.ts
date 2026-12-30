import { SEGMENT_SIZE, encryptFile, generateKeyPair } from '@frameleaf/locked-crypto';
import { NotFoundException } from '@nestjs/common';
import express, { type NextFunction, type Response } from 'express';
import { randomBytes } from 'node:crypto';
import { access, constants, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import request from 'supertest';
import type { LoggingRepository } from 'src/repositories/logging.repository.js';
import { CacheControl } from 'src/enum.js';
import {
  DOCUMENT_CONTENT_SECURITY_POLICY,
  FileDownloadResponse,
  effectiveCacheControl,
  getFileNameWithoutExtension,
  getFilenameExtension,
  getLivePhotoMotionFilename,
  lockedViewerOf,
  sendFile,
} from 'src/utils/file.js';
import { lockedKeys } from 'src/utils/locked-key-holder.js';

vi.mock('node:fs/promises', async (importOriginal) => ({
  ...(await importOriginal<typeof import('node:fs/promises')>()),
  access: vi.fn(),
}));

const accessMock = vi.mocked(access);

const fixture = () => {
  const response = {
    headersSent: false,
    req: { secure: true } as Record<string, unknown>,
    header: vi.fn(),
    append: vi.fn(),
    sendFile: vi.fn((_path: string, _options: unknown, callback: (error?: Error) => void) => callback()),
  };
  const res = response as unknown as Response;
  const next = vi.fn() as unknown as NextFunction;
  const logger = { debug: vi.fn(), error: vi.fn() };
  const release = vi.fn();
  const file = new FileDownloadResponse({
    path: '/media/test.jpg',
    contentType: 'image/jpeg',
    cacheControl: CacheControl.PrivateWithCache,
    release,
  });
  return { response, res, next, logger, release, file, log: logger as unknown as LoggingRepository };
};

beforeEach(() => {
  accessMock.mockReset().mockResolvedValue(undefined);
});

describe('file delivery', () => {
  it('retains private cache policies, type, filename encoding and receiver context', async () => {
    const policies: [CacheControl, string | null][] = [
      [
        CacheControl.PrivateWithCache,
        'private, max-age=86400, no-transform, stale-while-revalidate=2592000, stale-if-error=2592000',
      ],
      [CacheControl.PrivateWithoutCache, 'private, no-cache, no-transform'],
      [CacheControl.None, null],
    ];
    for (const [cacheControl, expected] of policies) {
      const f = fixture();
      const file = new FileDownloadResponse({ ...f.file, cacheControl, fileName: 'A snowy photo.jpg' });
      await sendFile(f.res, f.next, () => file, f.log);
      expect(accessMock).toHaveBeenLastCalledWith(file.path, constants.R_OK);
      expect(f.response.header).toHaveBeenCalledWith('Content-Type', 'image/jpeg');
      expect(f.response.header).toHaveBeenCalledWith(
        'Content-Disposition',
        "inline; filename*=UTF-8''A%20snowy%20photo.jpg",
      );
      if (expected) expect(f.response.header).toHaveBeenCalledWith('Cache-Control', expected);
      else expect(f.response.header.mock.calls.some(([name]) => name === 'Cache-Control')).toBe(false);
      expect(f.response.sendFile).toHaveBeenCalledWith(file.path, { dotfiles: 'allow' }, expect.any(Function));
      expect(f.response.sendFile.mock.contexts).toEqual([f.res]);
      expect(f.release.mock.contexts).toEqual([file]);
      expect(f.next).not.toHaveBeenCalled();
    }
  });

  it('sends cacheable files as revalidate-every-time off https and to unlocked sessions (FL-1771)', async () => {
    const revalidate = 'private, no-cache, no-transform';
    const cases: [Record<string, unknown> | undefined, CacheControl, CacheControl][] = [
      [{ secure: true }, CacheControl.PrivateWithCache, CacheControl.PrivateWithCache],
      [{ secure: true }, CacheControl.PrivateImmutable, CacheControl.PrivateImmutable],
      [{ secure: false, frameleafTrustedTls: true }, CacheControl.PrivateWithCache, CacheControl.PrivateWithCache],
      [
        { secure: false, frameleafForwarded: { proto: 'https' } },
        CacheControl.PrivateImmutable,
        CacheControl.PrivateImmutable,
      ],
      [{ secure: false }, CacheControl.PrivateWithCache, CacheControl.PrivateWithoutCache],
      [{ secure: false }, CacheControl.PrivateImmutable, CacheControl.PrivateWithoutCache],
      [
        { secure: false, frameleafForwarded: { proto: 'http' } },
        CacheControl.PrivateWithCache,
        CacheControl.PrivateWithoutCache,
      ],
      [undefined, CacheControl.PrivateWithCache, CacheControl.PrivateWithoutCache],
      [
        { secure: true, user: { session: { hasElevatedPermission: true } } },
        CacheControl.PrivateWithCache,
        CacheControl.PrivateWithoutCache,
      ],
      [
        { secure: true, user: { session: { hasElevatedPermission: true } } },
        CacheControl.PrivateImmutable,
        CacheControl.PrivateWithoutCache,
      ],
      [
        { secure: true, user: { session: { hasElevatedPermission: false } } },
        CacheControl.PrivateImmutable,
        CacheControl.PrivateImmutable,
      ],
      [{ secure: false }, CacheControl.None, CacheControl.None],
      [{ secure: false }, CacheControl.PrivateWithoutCache, CacheControl.PrivateWithoutCache],
    ];
    for (const [req, policy, expected] of cases) {
      expect(effectiveCacheControl(policy, req as never)).toBe(expected);
    }

    const f = fixture();
    f.response.req = { secure: false };
    await sendFile(f.res, f.next, () => f.file, f.log);
    expect(f.response.header).toHaveBeenCalledWith('Cache-Control', revalidate);
  });

  it('sends nosniff on every file and a sandboxing CSP on SVG, XML and HTML only', async () => {
    const cases: [Partial<FileDownloadResponse>, boolean][] = [
      [{}, false],
      [{ path: '/media/drawing.svg', contentType: 'image/svg' }, true],
      [{ path: '/media/drawing.svg', contentType: 'image/svg+xml' }, true],
      [{ path: '/media/DRAWING.SVG', contentType: 'application/octet-stream' }, true],
      [{ path: '/media/blob', contentType: 'IMAGE/SVG+XML' }, true],
      [{ path: '/media/photo.jpg.xmp', contentType: 'application/xml' }, true],
      [{ path: '/media/blob', contentType: 'text/xml' }, true],
      [{ path: '/media/page.html', contentType: 'text/html' }, true],
      [{ path: '/media/clip.mp4', contentType: 'video/mp4' }, false],
    ];
    for (const [overrides, svg] of cases) {
      const f = fixture();
      await sendFile(f.res, f.next, () => new FileDownloadResponse({ ...f.file, ...overrides }), f.log);
      expect(f.response.header).toHaveBeenCalledWith('X-Content-Type-Options', 'nosniff');
      const csp = f.response.append.mock.calls.filter(([name]) => name === 'Content-Security-Policy');
      expect(csp).toEqual(svg ? [['Content-Security-Policy', DOCUMENT_CONTENT_SECURITY_POLICY]] : []);
    }
    expect(DOCUMENT_CONTENT_SECURITY_POLICY).toBe(
      "sandbox; default-src 'none'; style-src 'unsafe-inline'; img-src data:; font-src data:",
    );
  });

  it('delivers opaque originals as sandboxed attachments with their original name', async () => {
    const f = fixture();
    const file = new FileDownloadResponse({
      ...f.file,
      path: '/media/original.bin',
      fileName: 'Saved page.mhtml',
      contentType: 'application/octet-stream',
      attachment: true,
    });
    await sendFile(f.res, f.next, () => file, f.log);
    expect(f.response.header).toHaveBeenCalledWith('Content-Type', 'application/octet-stream');
    expect(f.response.header).toHaveBeenCalledWith(
      'Content-Disposition',
      "attachment; filename*=UTF-8''Saved%20page.mhtml",
    );
    expect(f.response.header).toHaveBeenCalledWith('X-Content-Type-Options', 'nosniff');
    expect(f.response.append).toHaveBeenCalledWith('Content-Security-Policy', DOCUMENT_CONTENT_SECURITY_POLICY);
  });

  it('releases a temporary file only after its asynchronous transfer finishes', async () => {
    const f = fixture();
    const called = Promise.withResolvers<void>();
    let complete = () => {};
    f.response.sendFile.mockImplementation((_path, _options, callback) => {
      complete = callback;
      called.resolve();
    });
    const pending = sendFile(f.res, f.next, () => Promise.resolve(f.file), f.log);
    await called.promise;
    expect(f.release).not.toHaveBeenCalled();
    complete();
    await pending;
    expect(f.release).toHaveBeenCalledTimes(1);
  });

  it('retains custom promisified transfers and their response receiver', async () => {
    const f = fixture();
    const custom = vi.fn(function (this: Response, path: string, options: unknown) {
      expect(this).toBe(f.res);
      expect(path).toBe(f.file.path);
      expect(options).toEqual({ dotfiles: 'allow' });
      return Promise.resolve();
    });
    Object.defineProperty(f.response.sendFile, promisify.custom, { value: custom });
    await sendFile(f.res, f.next, () => f.file, f.log);
    expect(custom).toHaveBeenCalledTimes(1);
    expect(f.response.sendFile).not.toHaveBeenCalled();
    expect(f.release).toHaveBeenCalledTimes(1);
  });

  it('waits for asynchronous file release before settling delivery', async () => {
    const f = fixture();
    const started = Promise.withResolvers<void>();
    const cleanup = Promise.withResolvers<void>();
    f.release.mockImplementation(() => {
      started.resolve();
      return cleanup.promise;
    });
    let settled = false;
    const delivery = sendFile(f.res, f.next, () => f.file, f.log).finally(() => {
      settled = true;
    });
    try {
      await started.promise;
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(settled).toBe(false);
      cleanup.resolve();
      await delivery;
      expect(f.release).toHaveBeenCalledOnce();
    } finally {
      cleanup.resolve();
      await delivery;
    }
  });

  it('propagates asynchronous release failure through the delivery promise', async () => {
    const f = fixture();
    const error = new Error('cleanup refused');
    const failed = Promise.reject(error);
    void failed.catch(() => {});
    f.release.mockReturnValue(failed);
    await expect(sendFile(f.res, f.next, () => f.file, f.log)).rejects.toBe(error);
  });

  it('maps denied file access to a generic 404 and releases without sending headers', async () => {
    const f = fixture();
    accessMock.mockRejectedValueOnce(new Error('private filesystem details'));
    await sendFile(f.res, f.next, () => f.file, f.log);
    expect(f.next).toHaveBeenCalledExactlyOnceWith(expect.any(NotFoundException));
    expect(f.response.header).not.toHaveBeenCalled();
    expect(f.response.sendFile).not.toHaveBeenCalled();
    expect(f.release).toHaveBeenCalledTimes(1);
    expect(f.logger.error).toHaveBeenCalledExactlyOnceWith('Unknown route error\nError');
  });

  it('does not send a second response after headers or a client disconnect, but still releases', async () => {
    for (const headersSent of [false, true]) {
      const f = fixture();
      f.response.headersSent = headersSent;
      f.response.sendFile.mockImplementation((_path, _options, callback) =>
        callback(Object.assign(new Error('connection closed'), { code: 'ECONNABORTED' })),
      );
      await sendFile(f.res, f.next, () => f.file, f.log);
      expect(f.next).not.toHaveBeenCalled();
      expect(f.release).toHaveBeenCalledTimes(1);
      expect(f.logger.debug).toHaveBeenCalledExactlyOnceWith('Client aborted request');
    }
  });

  it('retains synchronous send errors and release failures', async () => {
    const f = fixture();
    f.response.sendFile.mockImplementation(() => {
      throw new TypeError('private transfer details');
    });
    await sendFile(f.res, f.next, () => f.file, f.log);
    expect(f.next).toHaveBeenCalledExactlyOnceWith(expect.any(NotFoundException));
    expect(f.release).toHaveBeenCalledTimes(1);
    const other = fixture();
    const error = new Error('release failed');
    other.release.mockImplementation(() => {
      throw error;
    });
    await expect(sendFile(other.res, other.next, () => other.file, other.log)).rejects.toBe(error);
  });

  it('keeps real Express range delivery and temporary-file lifetime', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'frameleaf-file-send-'));
    const path = join(directory, '.original.txt');
    try {
      await writeFile(path, 'abcdef');
      const released = Promise.withResolvers<void>();
      const release = vi.fn(() => released.resolve());
      const logger = { debug: vi.fn(), error: vi.fn() } as unknown as LoggingRepository;
      const app = express();
      app.get('/file', (req, res, next) =>
        sendFile(
          res,
          next,
          () =>
            new FileDownloadResponse({
              path,
              contentType: 'text/plain',
              cacheControl: CacheControl.PrivateWithoutCache,
              release,
            }),
          logger,
        ),
      );
      const result = await request(app).get('/file').set('Range', 'bytes=1-3').expect(206);
      await released.promise;
      expect(result.text).toBe('bcd');
      expect(result.headers['content-range']).toBe('bytes 1-3/6');
      expect(result.headers['cache-control']).toBe('private, no-cache, no-transform');
      expect(release).toHaveBeenCalledTimes(1);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('keeps an existing (Helmet) CSP next to the document sandbox in real Express', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'frameleaf-file-send-'));
    const path = join(directory, 'drawing.svg');
    try {
      await writeFile(path, '<svg xmlns="http://www.w3.org/2000/svg"/>');
      const logger = { debug: vi.fn(), error: vi.fn() } as unknown as LoggingRepository;
      const app = express();
      app.use((_req, res, next) => {
        res.header('Content-Security-Policy', "frame-ancestors 'none'");
        next();
      });
      app.get('/file', (_req, res, next) =>
        sendFile(
          res,
          next,
          () => new FileDownloadResponse({ path, contentType: 'image/svg', cacheControl: CacheControl.None }),
          logger,
        ),
      );
      const result = await request(app).get('/file').expect(200);
      expect(result.headers['x-content-type-options']).toBe('nosniff');
      expect(result.headers['content-security-policy']).toBe(
        `frame-ancestors 'none', ${DOCUMENT_CONTENT_SECURITY_POLICY}`,
      );
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('preserves the response prototype and all enumerable descriptor properties', () => {
    const f = fixture();
    const source = { ...f.file, additional: 'retained' };
    const result = new FileDownloadResponse(source);
    expect(result).toBeInstanceOf(FileDownloadResponse);
    expect(Object.keys(result)).toEqual(Object.keys(source));
    expect(result).toEqual(source);
    expect(result.release).toBe(source.release);
  });
});

it('retains extension and paired-motion filename rules', () => {
  expect(getFilenameExtension('.hidden')).toBe('.hidden');
  expect(getFilenameExtension('/media/.hidden')).toBe('');
  expect(getFileNameWithoutExtension('/media/Photo.DNG')).toBe('Photo');
  expect(getLivePhotoMotionFilename('Photo.HEIC', 'motion.MOV')).toBe('Photo.MOV');
});

describe('sending an encrypted Locked file (FL-721)', () => {
  const OWNER = '00000000-0000-4000-8000-000000000001';
  let directory: string;
  let path: string;
  let plain: Buffer;
  let owner: ReturnType<typeof generateKeyPair>;

  const app = (...args: [viewerId?: string | null]) => {
    const viewerId = args.length > 0 ? args[0] : OWNER;
    const logger = { debug: vi.fn(), error: vi.fn(), warn: vi.fn() } as unknown as LoggingRepository;
    const server = express();
    server.get('/file', (_req, res, next) =>
      sendFile(
        res,
        next,
        () =>
          new FileDownloadResponse({
            path,
            contentType: 'image/jpeg',
            cacheControl: CacheControl.PrivateWithCache,
            viewerId,
          }),
        logger,
      ),
    );
    // the error handler Nest would install: HttpExceptions answer with their status and body
    server.use((error: any, _req: any, res: any, _next: any) =>
      res.status(error.getStatus?.() ?? 500).json(error.getResponse?.() ?? {}),
    );
    return server;
  };

  beforeEach(async () => {
    accessMock.mockImplementation(async (...args) => (await vi.importActual<any>('node:fs/promises')).access(...args));
    directory = await mkdtemp(join(tmpdir(), 'send-locked-'));
    owner = generateKeyPair();
    plain = randomBytes(SEGMENT_SIZE + 4000);
    await writeFile(join(directory, 'plain.jpg'), plain);
    path = join(directory, 'sealed.jpg');
    await encryptFile(join(directory, 'plain.jpg'), path, [{ publicKey: owner.publicKey }], {
      assetId: '00000000-0000-4000-8000-0000000000a1',
      kind: 'original',
      originalFileName: 'sealed.jpg',
      mime: 'image/jpeg',
    });
    lockedKeys.load(OWNER, owner.publicKey, Buffer.from(owner.privateKey), null);
  });

  afterEach(async () => {
    lockedKeys.clear();
    await rm(directory, { recursive: true, force: true });
  });

  it('never lets a decrypted file be stored, whatever the route asked for', async () => {
    const whole = await request(app()).get('/file').expect(200);
    expect(whole.headers['cache-control']).toBe('private, no-store');
    const part = await request(app()).get('/file').set('Range', 'bytes=0-99').expect(206);
    expect(part.headers['cache-control']).toBe('private, no-store');
  });

  it('never lets a temporary plain copy be stored, and leaves other files as the route asked', async () => {
    path = join(directory, 'plain.jpg');
    const server = app();
    // the policy a route asks for holds over https (FL-1771); the test talks to it through a local proxy
    server.set('trust proxy', 'loopback');
    const ordinary = await request(server).get('/file').set('X-Forwarded-Proto', 'https').expect(200);
    expect(ordinary.headers['cache-control']).toContain('max-age=86400');
    const plainHttp = await request(server).get('/file').expect(200);
    expect(plainHttp.headers['cache-control']).toBe('private, no-cache, no-transform');
    vi.stubEnv('FRAMELEAF_LOCKED_TMP', directory);
    try {
      const copy = await request(app()).get('/file').expect(200);
      expect(copy.headers['cache-control']).toBe('private, no-store');
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('Range: bytes=100-199 gives 206, Content-Range and exactly those bytes', async () => {
    const result = await request(app())
      .get('/file')
      .set('Range', 'bytes=100-199')
      .buffer(true)
      .parse((res, done) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => {
          chunks.push(chunk);
        });
        res.on('end', () => done(null, Buffer.concat(chunks)));
      })
      .expect(206);
    expect(result.headers['content-range']).toBe(`bytes 100-199/${plain.length}`);
    expect(result.headers['content-length']).toBe('100');
    expect(result.headers['accept-ranges']).toBe('bytes');
    expect(result.headers['content-type']).toMatch(/^image\/jpeg/);
    expect((result.body as Buffer).equals(plain.subarray(100, 200))).toBe(true);
  });

  it('sends the whole decrypted file with 200 without a range, and bytes=-500 as the last 500', async () => {
    const binary = (res: any, done: any) => {
      const chunks: Buffer[] = [];
      res.on('data', (chunk: Buffer) => {
        chunks.push(chunk);
      });
      res.on('end', () => done(null, Buffer.concat(chunks)));
    };
    const whole = await request(app()).get('/file').buffer(true).parse(binary).expect(200);
    expect(whole.headers['content-length']).toBe(String(plain.length));
    expect((whole.body as Buffer).equals(plain)).toBe(true);
    const tail = await request(app()).get('/file').set('Range', 'bytes=-500').buffer(true).parse(binary).expect(206);
    expect(tail.headers['content-range']).toBe(`bytes ${plain.length - 500}-${plain.length - 1}/${plain.length}`);
    expect((tail.body as Buffer).equals(plain.subarray(-500))).toBe(true);
  });

  it('answers 416 for a range past the end', async () => {
    const result = await request(app()).get('/file').set('Range', `bytes=${plain.length}-`).expect(416);
    expect(result.headers['content-range']).toBe(`bytes */${plain.length}`);
  });

  it('answers 423 locked_key_unavailable without a key, and for a viewer without a grant', async () => {
    const other = await request(app('00000000-0000-4000-8000-000000000002')).get('/file').expect(423);
    expect(other.body.code).toBe('locked_key_unavailable');
    lockedKeys.clear();
    const none = await request(app()).get('/file').expect(423);
    expect(none.body.code).toBe('locked_key_unavailable');
  });

  it('refuses an encrypted file when no viewer is known', async () => {
    const result = await request(app(undefined)).get('/file').expect(423);
    expect(result.body.code).toBe('locked_key_unavailable');
  });

  it('never decrypts a Locked file or serves a temporary plain copy for a desktop offline grant (FL-2038)', async () => {
    expect(lockedViewerOf({ user: { id: OWNER }, desktopOfflineGrant: true })).toBeUndefined();
    expect(lockedViewerOf({ user: { id: OWNER } })).toBe(OWNER);

    const server = express();
    server.get('/file', (req, res, next) => {
      (req as unknown as { user: unknown }).user = {
        user: { id: OWNER },
        desktopOfflineGrant: true,
        session: { hasElevatedPermission: false },
      };
      return sendFile(
        res,
        next,
        () =>
          new FileDownloadResponse({
            path,
            contentType: 'image/jpeg',
            cacheControl: CacheControl.PrivateWithoutCache,
            // Even if a caller passed viewerId or raced with locking, sendFile must refuse.
            viewerId: OWNER,
          }),
        { debug: vi.fn(), error: vi.fn() } as unknown as LoggingRepository,
      );
    });
    server.use((error: any, _req: any, res: any, _next: any) =>
      res.status(error.getStatus?.() ?? 500).json(error.getResponse?.() ?? {}),
    );

    // Encrypted Locked file is refused even though owner key is loaded in lockedKeys.
    const sealed = await request(server).get('/file').expect(423);
    expect(sealed.body.code).toBe('locked_key_unavailable');

    // Temporary plain copy under FRAMELEAF_LOCKED_TMP is also refused for offline grants.
    path = join(directory, 'plain.jpg');
    vi.stubEnv('FRAMELEAF_LOCKED_TMP', directory);
    try {
      const tempCopy = await request(server).get('/file').expect(423);
      expect(tempCopy.body.code).toBe('locked_key_unavailable');
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('a plain file still goes through res.sendFile', async () => {
    const f = fixture();
    const file = new FileDownloadResponse({ ...f.file, path: join(directory, 'plain.jpg') });
    await sendFile(f.res, f.next, () => file, f.log);
    expect(f.response.sendFile).toHaveBeenCalledWith(file.path, { dotfiles: 'allow' }, expect.any(Function));
  });
});
