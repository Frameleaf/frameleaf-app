import { request as httpRequest } from 'node:http';
import { AddressInfo } from 'node:net';
import { Readable } from 'node:stream';
import request from 'supertest';
import { DownloadController } from 'src/controllers/download.controller.js';
import { DownloadService } from 'src/services/download.service.js';
import { factory } from 'test/small.factory.js';
import { ControllerContext, controllerSetup, mockBaseService } from 'test/utils.js';

describe(DownloadController.name, () => {
  let ctx: ControllerContext;
  const downloadService = mockBaseService(DownloadService);

  const client = () => request(ctx.getHttpServer());

  const ensureListeningPort = async (): Promise<number> => {
    const server = ctx.getHttpServer();
    if (!server.listening) {
      await new Promise<void>((resolve) => server.listen(0, resolve));
    }
    return (server.address() as AddressInfo).port;
  };

  beforeAll(async () => {
    ctx = await controllerSetup(DownloadController, [{ provide: DownloadService, useValue: downloadService }]);
    return () => ctx.close();
  });

  beforeEach(() => {
    downloadService.resetAllMocks();
    ctx.reset();
  });

  describe('POST /download/archive', () => {
    it('coerces form-encoded comma-separated assetIds into a UUID array', async () => {
      downloadService.downloadArchive.mockResolvedValue({ stream: Readable.from('') });
      const assetIds = [factory.uuid(), factory.uuid()];

      const res = await client()
        .post('/download/archive')
        .type('form')
        .send({ assetIds: assetIds.join(',') });

      expect(res.status).toBe(200);
      expect(downloadService.downloadArchive).toHaveBeenCalledWith(
        undefined,
        { assetIds },
        expect.objectContaining({ sessionToken: undefined }),
      );
    });

    it('accepts JSON array payloads for assetIds', async () => {
      downloadService.downloadArchive.mockResolvedValue({ stream: Readable.from('') });
      const assetIds = [factory.uuid(), factory.uuid()];

      const res = await client().post('/download/archive').send({ assetIds });

      expect(res.status).toBe(200);
      expect(downloadService.downloadArchive).toHaveBeenCalledWith(
        undefined,
        { assetIds },
        expect.objectContaining({ sessionToken: undefined }),
      );
    });

    it('destroys the archive stream if the client disconnects mid-transfer', async () => {
      const archiveStream = new Readable({ read() {} });
      archiveStream.push(Buffer.alloc(64 * 1024, 1));
      downloadService.downloadArchive.mockResolvedValue({ stream: archiveStream });
      const port = await ensureListeningPort();

      await new Promise<void>((resolve, reject) => {
        const req = httpRequest(
          { port, method: 'POST', path: '/download/archive', headers: { 'content-type': 'application/json' } },
          (res) => {
            res.once('data', () => {
              req.destroy();
              resolve();
            });
          },
        );
        req.on('error', (err) => (req.destroyed ? resolve() : reject(err)));
        req.end(JSON.stringify({ assetIds: [factory.uuid()] }));
      });

      await vi.waitFor(() => expect(archiveStream.destroyed).toBe(true));
    });

    it('destroys the archive stream if the client disconnects before downloadArchive resolves', async () => {
      const archiveStream = new Readable({ read() {} });
      const { promise: clientDisconnected, resolve: releaseStream } = Promise.withResolvers<void>();
      downloadService.downloadArchive.mockImplementation(async () => {
        await clientDisconnected;
        await new Promise((resolve) => setTimeout(resolve, 50));
        return { stream: archiveStream };
      });
      const port = await ensureListeningPort();

      const req = httpRequest({
        port,
        method: 'POST',
        path: '/download/archive',
        headers: { 'content-type': 'application/json' },
      });
      req.on('error', () => {});
      req.end(JSON.stringify({ assetIds: [factory.uuid()] }));

      await vi.waitFor(() => expect(downloadService.downloadArchive).toHaveBeenCalled());
      req.destroy();
      releaseStream();

      await vi.waitFor(() => expect(archiveStream.destroyed).toBe(true));
    });
  });
});
