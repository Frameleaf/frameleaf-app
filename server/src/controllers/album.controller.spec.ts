import request from 'supertest';
import { AlbumController } from 'src/controllers/album.controller.js';
import { AlbumService } from 'src/services/album.service.js';
import { AuthFactory } from 'test/factories/auth.factory.js';
import { factory } from 'test/small.factory.js';
import { ControllerContext, controllerSetup, mockBaseService } from 'test/utils.js';

describe(AlbumController.name, () => {
  let ctx: ControllerContext;
  const albumService = mockBaseService(AlbumService);

  const client = () => request(ctx.getHttpServer());

  const authenticateUser = () => {
    const auth = AuthFactory.create();
    ctx.authenticate.mockResolvedValue(auth);
    return auth;
  };

  beforeAll(async () => {
    ctx = await controllerSetup(AlbumController, [{ provide: AlbumService, useValue: albumService }]);
    return () => ctx.close();
  });

  beforeEach(() => {
    albumService.resetAllMocks();
    ctx.reset();
  });

  describe('GET /albums', () => {
    it('forwards search and take bounds while rejecting zero limit', async () => {
      albumService.getAll.mockResolvedValue([]);

      const okRes = await client().get('/albums').query({ search: 'trip', take: 20 });
      expect(okRes.status).toBe(200);
      expect(albumService.getAll).toHaveBeenCalledWith(
        undefined,
        expect.objectContaining({ search: 'trip', take: 20 }),
      );

      const badLimitRes = await client().get('/albums').query({ take: 0 });
      expect(badLimitRes.status).toBe(400);
    });

    it.each([
      {
        label: 'isShared flag',
        query: { isShared: 'invalid' },
        expected: [{ path: ['isShared'], message: 'Invalid option: expected one of "true"|"false"' }],
      },
      {
        label: 'assetId UUID',
        query: { assetId: 'invalid' },
        expected: [{ path: ['assetId'], message: 'Invalid UUID' }],
      },
    ])('rejects malformed $label query parameter', async ({ query, expected }) => {
      const res = await client().get('/albums').query(query);

      expect(res.status).toBe(400);
      expect(res.body).toEqual(factory.responses.validationError(expected));
    });
  });

  describe('GET /albums/tree', () => {
    it('returns the album directory tree for an authenticated caller', async () => {
      const auth = authenticateUser();
      const emptyTree = { collections: [], albums: [], spaces: [] };
      albumService.getTree.mockResolvedValue(emptyTree);

      const res = await client().get('/albums/tree');

      expect(res.status).toBe(200);
      expect(res.body).toEqual(emptyTree);
      expect(albumService.getTree).toHaveBeenCalledWith(auth, {});
    });
  });

  describe('GET /albums/hierarchy', () => {
    it('returns the recursive hierarchy for an authenticated caller', async () => {
      const auth = authenticateUser();
      albumService.getHierarchy.mockResolvedValue({ roots: [] });

      const res = await client().get('/albums/hierarchy');

      expect(res.status).toBe(200);
      expect(res.body).toEqual({ roots: [] });
      expect(albumService.getHierarchy).toHaveBeenCalledWith(auth, {});
    });
  });

  describe('GET /albums/icons', () => {
    it('returns the album icon catalogue payload', async () => {
      const catalogue = { version: '7.4.47', names: ['mdiCameraOutline'], suggested: [] };
      albumService.getIconCatalogue.mockReturnValue(catalogue);

      const res = await client().get('/albums/icons');

      expect(res.status).toBe(200);
      expect(res.body).toEqual(catalogue);
    });
  });

  describe('POST /albums', () => {
    it('rejects an icon name that is not in the catalogue', async () => {
      const res = await client().post('/albums').send({ albumName: 'Trip', icon: 'mdiNotARealIcon' });

      expect(res.status).toBe(400);
      expect(res.body).toEqual(
        factory.responses.validationError([
          { path: ['icon'], message: 'Invalid album icon: expected a name from the icon catalogue' },
        ]),
      );
      expect(albumService.create).not.toHaveBeenCalled();
    });

    it('rejects an unsupported album kind', async () => {
      const res = await client().post('/albums').send({ albumName: 'Trip', kind: 'subcollection' });

      expect(res.status).toBe(400);
      expect(res.body).toEqual(factory.responses.validationError([{ path: ['kind'], message: expect.any(String) }]));
      expect(albumService.create).not.toHaveBeenCalled();
    });
  });

  describe('PUT /albums/:id/collection', () => {
    it('rejects an invalid album path UUID', async () => {
      const res = await client().put('/albums/not-a-uuid/collection').send({ collectionId: null });

      expect(res.status).toBe(400);
      expect(res.body).toEqual(factory.responses.validationError([{ path: ['id'], message: 'Invalid UUID' }]));
    });

    it('rejects a non-UUID collectionId value', async () => {
      const res = await client().put(`/albums/${factory.uuid()}/collection`).send({ collectionId: 'family' });

      expect(res.status).toBe(400);
      expect(res.body).toEqual(
        factory.responses.validationError([{ path: ['collectionId'], message: 'Invalid UUID' }]),
      );
      expect(albumService.moveToCollection).not.toHaveBeenCalled();
    });

    it('forwards null collectionId to detach an album from its collection', async () => {
      const albumId = factory.uuid();
      const auth = authenticateUser();
      albumService.moveToCollection.mockResolvedValue({ id: albumId } as never);

      const res = await client().put(`/albums/${albumId}/collection`).send({ collectionId: null });

      expect(res.status).toBe(200);
      expect(albumService.moveToCollection).toHaveBeenCalledWith(auth, albumId, { collectionId: null });
    });

    it('forwards expectedParentId for optimistic concurrency verification', async () => {
      const albumId = factory.uuid();
      const expectedParentId = factory.uuid();
      const auth = authenticateUser();
      albumService.moveToCollection.mockResolvedValue({ id: albumId } as never);

      const res = await client().put(`/albums/${albumId}/collection`).send({ collectionId: null, expectedParentId });

      expect(res.status).toBe(200);
      expect(albumService.moveToCollection).toHaveBeenCalledWith(auth, albumId, {
        collectionId: null,
        expectedParentId,
      });
    });
  });

  describe('PUT /albums/order', () => {
    it('invokes authentication guard for ordering requests', async () => {
      await client()
        .put('/albums/order')
        .send({ parentId: null, albumIds: [factory.uuid()] });

      expect(ctx.authenticate).toHaveBeenCalled();
    });

    it.each([
      { label: 'empty albumIds array', payload: { parentId: null, albumIds: [] } },
      { label: 'non-UUID parentId', payload: { parentId: 'family', albumIds: [factory.uuid()] } },
    ])('rejects ordering payload with $label', async ({ payload }) => {
      const res = await client().put('/albums/order').send(payload);

      expect(res.status).toBe(400);
      expect(albumService.setOrder).not.toHaveBeenCalled();
    });

    it('persists album ordering for an authenticated caller', async () => {
      const auth = authenticateUser();
      const parentId = factory.uuid();
      const albumIds = [factory.uuid(), factory.uuid()];
      albumService.setOrder.mockResolvedValue();

      const res = await client().put('/albums/order').send({ parentId, albumIds });

      expect(res.status).toBe(204);
      expect(albumService.setOrder).toHaveBeenCalledWith(auth, { parentId, albumIds });
    });
  });
});
