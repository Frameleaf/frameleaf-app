import { INestApplication, InternalServerErrorException } from '@nestjs/common';
import { APP_PIPE } from '@nestjs/core';
import { Test } from '@nestjs/testing';
import { ZodValidationPipe } from 'nestjs-zod';
import { mkdirSync } from 'node:fs';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { request as httpRequest } from 'node:http';
import { type AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Writable } from 'node:stream';
import request from 'supertest';
import { AssetMediaController } from 'src/controllers/asset-media.controller.js';
import { UserController } from 'src/controllers/user.controller.js';
import { StorageCore } from 'src/cores/storage.core.js';
import { AssetMediaStatus } from 'src/dtos/asset-media-response.dto.js';
import { FileUploadInterceptor } from 'src/middleware/file-upload.interceptor.js';
import { LoggingRepository } from 'src/repositories/logging.repository.js';
import { StorageRepository } from 'src/repositories/storage.repository.js';
import { AssetMediaService } from 'src/services/asset-media.service.js';
import { UserService } from 'src/services/user.service.js';
import { factory } from 'test/small.factory.js';
import { automock } from 'test/utils.js';

describe(FileUploadInterceptor.name, () => {
  const body = {
    fileCreatedAt: new Date().toISOString(),
    fileModifiedAt: new Date().toISOString(),
    isFavorite: 'false',
  };
  const media = {
    getUploadAssetIdByChecksum: vi.fn(),
    canUploadFile: vi.fn(),
    getUploadFolder: vi.fn(),
    getUploadFilename: vi.fn(),
    onUploadError: vi.fn(),
    refuseDeletedUpload: vi.fn(),
    uploadAsset: vi.fn(),
    refuseDeletedByOwner: vi.fn(),
    answerReceivedDuplicate: vi.fn(),
    getUploadDuplicateSize: vi.fn(),
  };
  const users = { createProfileImage: vi.fn() };
  const logger = automock(LoggingRepository, { strict: false });
  const storage = new StorageRepository(logger);
  let app: INestApplication;
  let folder: string;

  beforeAll(async () => {
    const module = await Test.createTestingModule({
      controllers: [AssetMediaController, UserController],
      providers: [
        FileUploadInterceptor,
        { provide: APP_PIPE, useValue: new ZodValidationPipe() },
        { provide: LoggingRepository, useValue: logger },
        { provide: StorageRepository, useValue: storage },
        { provide: AssetMediaService, useValue: media },
        { provide: UserService, useValue: users },
      ],
    })
      .useMocker(() => ({}))
      .compile();
    app = module.createNestApplication();
    app.use((request: { user?: unknown }, _response: unknown, next: () => void) => {
      request.user = factory.auth();
      next();
    });
    await app.listen(0, '127.0.0.1');
  });

  afterAll(() => app.close());

  beforeEach(async () => {
    vi.resetAllMocks();
    folder = await mkdtemp(join(tmpdir(), 'file-upload-'));
    const upload = join(folder, 'upload');
    StorageCore.setMediaLocation(folder);
    media.canUploadFile.mockReturnValue(true);
    media.getUploadFolder.mockImplementation(() => {
      mkdirSync(upload, { recursive: true });
      return upload;
    });
    media.getUploadFilename.mockImplementation(({ file, fieldName }) => `${file.uuid}.${fieldName}`);
    media.onUploadError.mockResolvedValue(void 0);
    media.uploadAsset.mockResolvedValue({ status: AssetMediaStatus.CREATED, id: factory.uuid() });
    users.createProfileImage.mockResolvedValue({});
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await rm(folder, { recursive: true, force: true });
  });

  const stored = () => readdir(join(folder, 'upload')).catch(() => []);
  const post = () => request(app.getHttpServer()).post('/assets');

  it('stores the files of an upload', async () => {
    const { status } = await post()
      .field(body)
      .attach('assetData', Buffer.from('photo'), 'photo.jpg')
      .attach('sidecarData', Buffer.from('xmp'), 'photo.xmp');

    expect(status).toBe(201);
    await expect(stored()).resolves.toHaveLength(2);
  });

  it.each([
    ['ENOSPC', 507],
    ['EDQUOT', 507],
    ['EIO', 500],
  ])('leaves nothing behind when writing fails with %s, and answers %s', async (code, expected) => {
    const create = storage.createWriteStreamInFolder.bind(storage);
    vi.spyOn(storage, 'createWriteStreamInFolder').mockImplementation((path) => {
      if (!path.endsWith('.assetData')) {
        return create(path);
      }
      const file = create(path);
      let written = 0;
      return new Writable({
        write(chunk, encoding, callback) {
          written += chunk.length;
          if (written > 64 * 1024) {
            return callback(Object.assign(new Error(code), { code }));
          }
          file.write(chunk, encoding, callback);
        },
        destroy(error, callback) {
          file.destroy();
          callback(error);
        },
      });
    });

    const { status } = await post()
      .field(body)
      // stored before the photo fails: multer takes this one back
      .attach('sidecarData', Buffer.from('xmp'), 'photo.xmp')
      .attach('assetData', Buffer.alloc(512 * 1024), 'photo.jpg');

    expect(status).toBe(expected);
    expect(media.uploadAsset).not.toHaveBeenCalled();
    await expect(stored()).resolves.toEqual([]);
  });

  describe('an upload its checksum header names as a duplicate (FL-1852)', () => {
    const duplicate = { status: AssetMediaStatus.DUPLICATE, id: factory.uuid() };
    const photo = Buffer.alloc(256 * 1024, 'photo');
    const send = () => post().set('x-frameleaf-checksum', 'a'.repeat(64));
    beforeEach(() => {
      media.getUploadAssetIdByChecksum.mockResolvedValue(duplicate);
      media.getUploadDuplicateSize.mockResolvedValue(photo.length);
      media.answerReceivedDuplicate.mockResolvedValue(duplicate);
    });

    it.each([
      [
        'before',
        (form: request.Test) => form.field({ ...body, visibility: 'locked' }).attach('assetData', photo, 'a.jpg'),
      ],
      [
        'after',
        (form: request.Test) => form.field(body).attach('assetData', photo, 'a.jpg').field('visibility', 'locked'),
      ],
    ])('is received, and answered with its whole form, with visibility %s the file', async (_, fill) => {
      const { status, body: answer } = await fill(send());

      expect([status, answer]).toEqual([200, duplicate]);
      const [, dto, file, header] = media.answerReceivedDuplicate.mock.calls[0];
      expect(dto).toMatchObject({ visibility: 'locked' });
      expect(file.size).toBe(photo.length);
      expect(header).toBe('a'.repeat(64));
      expect(media.uploadAsset).not.toHaveBeenCalled();
    });

    it('is an ordinary upload when its bytes are not what the header said', async () => {
      media.answerReceivedDuplicate.mockResolvedValue(void 0);
      const { status } = await send().field(body).attach('assetData', photo, 'a.jpg').field('filename', 'b.jpg');

      expect(status).toBe(201);
      expect(media.uploadAsset).toHaveBeenCalledOnce();
    });

    it('is not answered with a form that is not valid', async () => {
      const { status } = await send()
        .field({ ...body, fileCreatedAt: 'yesterday', visibility: 'locked' })
        .attach('assetData', photo, 'a.jpg');

      expect(status).toBe(400);
      expect(media.answerReceivedDuplicate).not.toHaveBeenCalled();
      await expect(stored()).resolves.toEqual([]);
    });

    it('is refused before its file is received when there is no room for it', async () => {
      vi.spyOn(storage, 'checkDiskUsage').mockResolvedValue({ available: 100, free: 100, total: 1000 });
      const { status } = await send()
        .field({ ...body, visibility: 'locked' })
        .attach('assetData', photo, 'a.jpg');

      expect(status).toBe(507);
      await expect(stored()).resolves.toEqual([]);
    });

    it.each([
      ['with another visibility before the file', { ...body, visibility: 'timeline' }],
      ['with the file last in the form', body],
    ])('answers an ordinary duplicate without its file: %s', async (_, fields) => {
      const boundary = 'frameleaf';
      const part = (name: string, value: string) =>
        `--${boundary}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`;
      const head = `${Object.entries(fields)
        .map(([name, value]) => part(name, value))
        .join(
          '',
        )}--${boundary}\r\nContent-Disposition: form-data; name="assetData"; filename="photo.jpg"\r\nContent-Type: image/jpeg\r\n\r\n`;
      const client = httpRequest({
        host: '127.0.0.1',
        port: (app.getHttpServer().address() as AddressInfo).port,
        method: 'POST',
        path: '/assets',
        headers: {
          'content-type': `multipart/form-data; boundary=${boundary}`,
          'content-length': head.length + photo.length + `\r\n--${boundary}--\r\n`.length,
          'x-frameleaf-checksum': 'a'.repeat(64),
        },
      });
      client.on('error', () => {});
      // only the start of the file is ever sent: the answer does not wait for the rest
      client.write(head);
      client.write(photo.subarray(0, 1024));
      const status = await new Promise((resolve) => client.on('response', ({ statusCode }) => resolve(statusCode)));
      client.destroy();

      expect(status).toBe(200);
      expect(media.answerReceivedDuplicate).not.toHaveBeenCalled();
      expect(media.uploadAsset).not.toHaveBeenCalled();
      await vi.waitFor(async () => expect(await stored()).toEqual([]));
    });
  });

  it('leaves nothing behind for an empty file', async () => {
    const { status } = await post().field(body).attach('assetData', Buffer.alloc(0), 'photo.jpg');

    expect(status).toBe(400);
    await expect(stored()).resolves.toEqual([]);
  });

  it('leaves nothing behind when the client goes away part way', async () => {
    const boundary = 'frameleaf';
    const client = httpRequest({
      host: '127.0.0.1',
      port: (app.getHttpServer().address() as AddressInfo).port,
      method: 'POST',
      path: '/assets',
      headers: { 'content-type': `multipart/form-data; boundary=${boundary}` },
    });
    client.on('error', () => {});
    client.write(
      `--${boundary}\r\nContent-Disposition: form-data; name="assetData"; filename="photo.jpg"\r\nContent-Type: image/jpeg\r\n\r\n`,
    );
    client.write(Buffer.alloc(128 * 1024));
    await vi.waitFor(async () => expect(await stored()).toHaveLength(1));
    client.destroy();

    await vi.waitFor(async () => expect(await stored()).toEqual([]));
  });

  it('refuses an upload larger than the free space before reading it', async () => {
    vi.spyOn(storage, 'checkDiskUsage').mockResolvedValue({ available: 100, free: 100, total: 1000 });

    const { status } = await post().field(body).attach('assetData', Buffer.alloc(1024), 'photo.jpg');

    expect(status).toBe(507);
    expect(media.canUploadFile).not.toHaveBeenCalled();
    await expect(stored()).resolves.toEqual([]);
  });

  it('takes an upload when the mount reports no size', async () => {
    vi.spyOn(storage, 'checkDiskUsage').mockResolvedValue({ available: 0, free: 0, total: 0 });

    const { status } = await post().field(body).attach('assetData', Buffer.alloc(1024), 'photo.jpg');

    expect(status).toBe(201);
  });

  it('removes the files of an upload whose fields are not valid', async () => {
    const { status } = await post()
      .field({ ...body, fileCreatedAt: 'yesterday' })
      .attach('assetData', Buffer.from('photo'), 'photo.jpg')
      .attach('sidecarData', Buffer.from('xmp'), 'photo.xmp');

    expect(status).toBe(400);
    expect(media.uploadAsset).not.toHaveBeenCalled();
    await expect(stored()).resolves.toEqual([]);
  });

  it('removes a sidecar sent without its photo', async () => {
    const { status } = await post().field(body).attach('sidecarData', Buffer.from('xmp'), 'photo.xmp');

    expect(status).toBe(400);
    await expect(stored()).resolves.toEqual([]);
  });

  it('leaves the files to the service once it has them', async () => {
    media.uploadAsset.mockRejectedValue(new InternalServerErrorException());

    const { status } = await post().field(body).attach('assetData', Buffer.from('photo'), 'photo.jpg');

    expect(status).toBe(500);
    await expect(stored()).resolves.toHaveLength(1);
  });

  it('leaves a profile picture to the service once it has it', async () => {
    users.createProfileImage.mockRejectedValue(new InternalServerErrorException());

    const { status } = await request(app.getHttpServer())
      .post('/users/profile-image')
      .attach('file', Buffer.from('photo'), 'photo.jpg');

    expect(status).toBe(500);
    await expect(stored()).resolves.toHaveLength(1);
  });
});
