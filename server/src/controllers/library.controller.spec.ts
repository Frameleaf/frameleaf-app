import request from 'supertest';
import { LibraryController } from 'src/controllers/library.controller.js';
import { LibraryScanService } from 'src/services/library-scan.service.js';
import { LibraryService } from 'src/services/library.service.js';
import { factory } from 'test/small.factory.js';
import { ControllerContext, automock, controllerSetup, mockBaseService } from 'test/utils.js';

describe(LibraryController.name, () => {
  let ctx: ControllerContext;
  const libraryService = mockBaseService(LibraryService);
  const scanService = automock(LibraryScanService, { args: [{ setContext: () => {} }], strict: false });
  const libraryId = factory.uuid();

  const client = () => request(ctx.getHttpServer());

  beforeAll(async () => {
    ctx = await controllerSetup(LibraryController, [
      { provide: LibraryService, useValue: libraryService },
      { provide: LibraryScanService, useValue: scanService },
    ]);
    return () => ctx.close();
  });

  beforeEach(() => {
    libraryService.resetAllMocks();
    scanService.resetAllMocks();
    ctx.reset();
  });

  describe('POST /libraries', () => {
    it.each([
      {
        label: 'missing ownerId',
        payload: {},
        expected: [{ path: ['ownerId'], message: 'Invalid input: expected string, received undefined' }],
      },
      {
        label: 'duplicate importPaths',
        payload: { ownerId: libraryId, importPaths: ['/path', '/path'] },
        expected: [{ path: ['importPaths'], message: 'Array must have unique items' }],
      },
      {
        label: 'duplicate exclusionPatterns',
        payload: { ownerId: libraryId, exclusionPatterns: ['**/Raw/**', '**/Raw/**'] },
        expected: [{ path: ['exclusionPatterns'], message: 'Array must have unique items' }],
      },
    ])('rejects creation payload with $label', async ({ payload, expected }) => {
      const res = await client().post('/libraries').send(payload);

      expect(res.status).toBe(400);
      expect(res.body).toEqual(factory.responses.validationError(expected));
      expect(libraryService.create).not.toHaveBeenCalled();
    });
  });

  describe('PUT /libraries/:id', () => {
    it('rejects a non-UUID path parameter', async () => {
      const res = await client().put('/libraries/invalid').send({ name: 'New Library Name' });

      expect(res.status).toBe(400);
      expect(res.body).toEqual(factory.responses.validationError([{ path: ['id'], message: 'Invalid UUID' }]));
      expect(libraryService.update).not.toHaveBeenCalled();
    });

    it.each([
      {
        label: 'empty library name',
        payload: { name: '' },
        expected: [{ path: ['name'], message: 'Too small: expected string to have >=1 characters' }],
      },
      {
        label: 'empty importPath item',
        payload: { importPaths: [''] },
        expected: [{ path: ['importPaths'], message: 'Array items must not be empty' }],
      },
      {
        label: 'duplicate importPaths',
        payload: { importPaths: ['/path', '/path'] },
        expected: [{ path: ['importPaths'], message: 'Array must have unique items' }],
      },
      {
        label: 'empty exclusionPattern item',
        payload: { exclusionPatterns: [''] },
        expected: [{ path: ['exclusionPatterns'], message: 'Array items must not be empty' }],
      },
      {
        label: 'duplicate exclusionPatterns',
        payload: { exclusionPatterns: ['**/*.jpg', '**/*.jpg'] },
        expected: [{ path: ['exclusionPatterns'], message: 'Array must have unique items' }],
      },
    ])('rejects update payload with $label', async ({ payload, expected }) => {
      const res = await client().put(`/libraries/${libraryId}`).send(payload);

      expect(res.status).toBe(400);
      expect(res.body).toEqual(factory.responses.validationError(expected));
      expect(libraryService.update).not.toHaveBeenCalled();
    });
  });

  describe('POST /libraries/:id/validate', () => {
    it('rejects a non-UUID library id', async () => {
      const res = await client().post('/libraries/invalid/validate').send({});

      expect(res.status).toBe(400);
      expect(res.body).toEqual(factory.responses.validationError([{ path: ['id'], message: 'Invalid UUID' }]));
      expect(libraryService.validate).not.toHaveBeenCalled();
    });

    it('accepts an empty validation body without importPaths', async () => {
      libraryService.validate.mockResolvedValue({ importPaths: [] });

      const res = await client().post(`/libraries/${libraryId}/validate`).send({});

      expect(res.status).toBe(200);
      expect(libraryService.validate).toHaveBeenCalledWith(libraryId, {});
    });
  });

  describe('UUID path validation on single-library routes', () => {
    it('rejects non-UUID on GET /libraries/:id/statistics', async () => {
      const res = await client().get('/libraries/invalid/statistics');

      expect(res.status).toBe(400);
      expect(res.body).toEqual(factory.responses.validationError([{ path: ['id'], message: 'Invalid UUID' }]));
      expect(libraryService.getStatistics).not.toHaveBeenCalled();
    });

    it('rejects non-UUID on POST /libraries/:id/scan', async () => {
      const res = await client().post('/libraries/invalid/scan');

      expect(res.status).toBe(400);
      expect(res.body).toEqual(factory.responses.validationError([{ path: ['id'], message: 'Invalid UUID' }]));
      expect(scanService.queueManual).not.toHaveBeenCalled();
    });

    it('rejects non-UUID on DELETE /libraries/:id', async () => {
      const res = await client().delete('/libraries/invalid');

      expect(res.status).toBe(400);
      expect(res.body).toEqual(factory.responses.validationError([{ path: ['id'], message: 'Invalid UUID' }]));
      expect(libraryService.delete).not.toHaveBeenCalled();
    });
  });

  describe('scan cancellation, removal review, and managed uploads', () => {
    it('rejects non-UUID id on DELETE /libraries/:id/scan', async () => {
      const res = await client().delete('/libraries/invalid/scan');

      expect(res.status).toBe(400);
      expect(scanService.cancel).not.toHaveBeenCalled();
    });

    it('cancels an active scan and returns 204', async () => {
      scanService.cancel.mockResolvedValue();

      const res = await client().delete(`/libraries/${libraryId}/scan`);

      expect(res.status).toBe(204);
      expect(scanService.cancel.mock.calls[0][1]).toBe(libraryId);
    });

    it('overlays live scan activity status onto GET /libraries/:id/removal', async () => {
      libraryService.getRemovalReview.mockResolvedValue({ libraryId, scanActive: false } as never);
      scanService.isActive.mockResolvedValue(true);

      const res = await client().get(`/libraries/${libraryId}/removal`);

      expect(res.status).toBe(200);
      expect(res.body).toEqual(expect.objectContaining({ libraryId, scanActive: true }));
    });

    it('requires reviewToken and confirmName on POST /libraries/:id/removal', async () => {
      const res = await client().post(`/libraries/${libraryId}/removal`).send({});

      expect(res.status).toBe(400);
      expect(libraryService.remove).not.toHaveBeenCalled();
    });

    it('forwards complete removal confirmation and returns 204', async () => {
      libraryService.remove.mockResolvedValue();
      const confirmation = { reviewToken: 'token', confirmName: 'Archive' };

      const res = await client().post(`/libraries/${libraryId}/removal`).send(confirmation);

      expect(res.status).toBe(204);
      expect(libraryService.remove.mock.calls[0].slice(1)).toEqual([libraryId, confirmation]);
    });

    it('routes GET /libraries/managed-uploads ahead of :id lookup', async () => {
      libraryService.getManagedUploads.mockResolvedValue([]);

      const res = await client().get('/libraries/managed-uploads');

      expect(res.status).toBe(200);
      expect(libraryService.getManagedUploads).toHaveBeenCalled();
    });
  });
});
