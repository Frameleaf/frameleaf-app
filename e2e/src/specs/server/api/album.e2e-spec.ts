import {
  addAssetsToAlbum,
  AlbumKind,
  AlbumResponseDto,
  AlbumUserRole,
  AssetMediaResponseDto,
  AssetOrder,
  deleteUserAdmin,
  getAlbumInfo,
  LoginResponseDto,
  SharedLinkType,
} from '@frameleaf/sdk';
import { createUserDto } from 'src/fixtures.js';
import { errorDto } from 'src/responses.js';
import { app, asBearerAuth, utils } from 'src/utils.js';
import request from 'supertest';
import { beforeAll, beforeEach, describe, expect, it } from 'vitest';

const user1SharedEditorUser = 'user1SharedEditorUser';
const user1SharedViewerUser = 'user1SharedViewerUser';
const user1SharedLink = 'user1SharedLink';
const user1NotShared = 'user1NotShared';
const user2SharedUser = 'user2SharedUser';
const user2SharedLink = 'user2SharedLink';
const user2NotShared = 'user2NotShared';
const user4DeletedAsset = 'user4DeletedAsset';
const user4Empty = 'user4Empty';

describe('/albums', () => {
  let admin: LoginResponseDto;
  let user1: LoginResponseDto;
  let user1Asset1: AssetMediaResponseDto;
  let user1Asset2: AssetMediaResponseDto;
  let user4Asset1: AssetMediaResponseDto;
  let user1Albums: AlbumResponseDto[];
  let user2: LoginResponseDto;
  let user2Albums: AlbumResponseDto[];
  let deletedAssetAlbum: AlbumResponseDto;
  let user3: LoginResponseDto; // deleted
  let user4: LoginResponseDto;

  beforeAll(async () => {
    await utils.resetDatabase();

    admin = await utils.adminSetup();

    [user1, user2, user3, user4] = await Promise.all([
      utils.userSetup(admin.accessToken, createUserDto.user1),
      utils.userSetup(admin.accessToken, createUserDto.user2),
      utils.userSetup(admin.accessToken, createUserDto.user3),
      utils.userSetup(admin.accessToken, createUserDto.user4),
    ]);

    [user1Asset1, user1Asset2, user4Asset1] = await Promise.all([
      utils.createAsset(user1.accessToken, { isFavorite: true }),
      utils.createAsset(user1.accessToken),
      utils.createAsset(user4.accessToken),
    ]);

    [user1Albums, user2Albums, deletedAssetAlbum] = await Promise.all([
      Promise.all([
        utils.createAlbum(user1.accessToken, {
          albumName: user1SharedEditorUser,
          albumUsers: [
            { userId: admin.userId, role: AlbumUserRole.Editor },
            { userId: user2.userId, role: AlbumUserRole.Editor },
          ],
          assetIds: [user1Asset1.id],
        }),
        utils.createAlbum(user1.accessToken, {
          albumName: user1SharedLink,
          assetIds: [user1Asset1.id],
        }),
        utils.createAlbum(user1.accessToken, {
          albumName: user1NotShared,
          assetIds: [user1Asset1.id, user1Asset2.id],
        }),
        utils.createAlbum(user1.accessToken, {
          albumName: user1SharedViewerUser,
          albumUsers: [{ userId: user2.userId, role: AlbumUserRole.Viewer }],
          assetIds: [user1Asset1.id],
        }),
      ]),
      Promise.all([
        utils.createAlbum(user2.accessToken, {
          albumName: user2SharedUser,
          albumUsers: [
            { userId: user1.userId, role: AlbumUserRole.Editor },
            { userId: user3.userId, role: AlbumUserRole.Editor },
          ],
        }),
        utils.createAlbum(user2.accessToken, { albumName: user2SharedLink }),
        utils.createAlbum(user2.accessToken, { albumName: user2NotShared }),
      ]),
      utils.createAlbum(user4.accessToken, { albumName: user4DeletedAsset }),
      utils.createAlbum(user4.accessToken, { albumName: user4Empty }),
      utils.createAlbum(user3.accessToken, {
        albumName: 'Deleted',
        albumUsers: [{ userId: user1.userId, role: AlbumUserRole.Editor }],
      }),
    ]);

    await Promise.all([
      addAssetsToAlbum(
        { id: user2Albums[0].id, bulkIdsDto: { ids: [user1Asset1.id, user1Asset2.id] } },
        { headers: asBearerAuth(user1.accessToken) },
      ),
      addAssetsToAlbum(
        { id: deletedAssetAlbum.id, bulkIdsDto: { ids: [user4Asset1.id] } },
        { headers: asBearerAuth(user4.accessToken) },
      ),
      // add shared link to user1SharedLink album
      utils.createSharedLink(user1.accessToken, {
        type: SharedLinkType.Album,
        albumId: user1Albums[1].id,
      }),
      // add shared link to user2SharedLink album
      utils.createSharedLink(user2.accessToken, {
        type: SharedLinkType.Album,
        albumId: user2Albums[1].id,
      }),
    ]);

    // eslint-disable-next-line unicorn/no-unreadable-array-destructuring
    [user2Albums[0]] = await Promise.all([
      getAlbumInfo({ id: user2Albums[0].id }, { headers: asBearerAuth(user2.accessToken) }),
      deleteUserAdmin({ id: user3.userId, userAdminDeleteDto: {} }, { headers: asBearerAuth(admin.accessToken) }),
      utils.deleteAssets(user4.accessToken, [user4Asset1.id]),
    ]);
  });

  describe('GET /albums', () => {
    it("should not show other users' favorites", async () => {
      const { status, body } = await request(app)
        .get(`/albums/${user1Albums[0].id}`)
        .set('Authorization', `Bearer ${user2.accessToken}`);
      expect(status).toEqual(200);
      expect(body).toEqual({
        ...user1Albums[0],
        isSmart: false,
        smartRuleId: null,
        smartKind: null,
        coverFollowsNewest: false,
        contributorCounts: [{ userId: user1.userId, assetCount: 1 }],
        lastModifiedAssetTimestamp: expect.any(String),
        startDate: expect.any(String),
        endDate: expect.any(String),
        shared: true,
        albumUsers: expect.any(Array),
        groups: [],
      });
    });

    it('should not return shared albums with a deleted owner', async () => {
      const { status, body } = await request(app)
        .get('/albums?isShared=true')
        .set('Authorization', `Bearer ${user1.accessToken}`);

      expect(status).toBe(200);
      expect(body).toHaveLength(4);
      expect(body).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            albumName: user1SharedLink,
            albumUsers: expect.arrayContaining([
              { role: AlbumUserRole.Owner, supporter: false, user: expect.objectContaining({ id: user1.userId }) },
            ]),
            shared: true,
          }),
          expect.objectContaining({
            albumName: user1SharedEditorUser,
            albumUsers: expect.arrayContaining([
              { role: AlbumUserRole.Owner, supporter: false, user: expect.objectContaining({ id: user1.userId }) },
            ]),
            shared: true,
          }),
          expect.objectContaining({
            albumName: user1SharedViewerUser,
            albumUsers: expect.arrayContaining([
              { role: AlbumUserRole.Owner, supporter: false, user: expect.objectContaining({ id: user1.userId }) },
            ]),
            shared: true,
          }),
          expect.objectContaining({
            albumName: user2SharedUser,
            albumUsers: expect.arrayContaining([
              { role: AlbumUserRole.Owner, supporter: false, user: expect.objectContaining({ id: user2.userId }) },
            ]),
            shared: true,
          }),
        ]),
      );
    });

    it('should return the album collection including owned and shared', async () => {
      const { status, body } = await request(app).get('/albums').set('Authorization', `Bearer ${user1.accessToken}`);
      expect(status).toBe(200);
      expect(body).toHaveLength(5);
      expect(body).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            albumName: user1SharedEditorUser,
            albumUsers: expect.arrayContaining([
              { role: AlbumUserRole.Owner, supporter: false, user: expect.objectContaining({ id: user1.userId }) },
            ]),
            shared: true,
          }),
          expect.objectContaining({
            albumName: user1SharedViewerUser,
            albumUsers: expect.arrayContaining([
              { role: AlbumUserRole.Owner, supporter: false, user: expect.objectContaining({ id: user1.userId }) },
            ]),
            shared: true,
          }),
          expect.objectContaining({
            albumName: user1SharedLink,
            albumUsers: expect.arrayContaining([
              { role: AlbumUserRole.Owner, supporter: false, user: expect.objectContaining({ id: user1.userId }) },
            ]),
            shared: true,
          }),
          expect.objectContaining({
            albumName: user1NotShared,
            albumUsers: expect.arrayContaining([
              { role: AlbumUserRole.Owner, supporter: false, user: expect.objectContaining({ id: user1.userId }) },
            ]),
            shared: false,
          }),
          expect.objectContaining({
            albumName: user2SharedUser,
            albumUsers: expect.arrayContaining([
              { role: AlbumUserRole.Owner, supporter: false, user: expect.objectContaining({ id: user2.userId }) },
            ]),
            shared: true,
          }),
        ]),
      );
    });

    it('should return the album collection filtered by isShared', async () => {
      const { status, body } = await request(app)
        .get('/albums?isShared=true')
        .set('Authorization', `Bearer ${user1.accessToken}`);
      expect(status).toBe(200);
      expect(body).toHaveLength(4);
      expect(body).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            albumName: user1SharedEditorUser,
            albumUsers: expect.arrayContaining([
              { role: AlbumUserRole.Owner, supporter: false, user: expect.objectContaining({ id: user1.userId }) },
            ]),
            shared: true,
          }),
          expect.objectContaining({
            albumName: user1SharedViewerUser,
            albumUsers: expect.arrayContaining([
              { role: AlbumUserRole.Owner, supporter: false, user: expect.objectContaining({ id: user1.userId }) },
            ]),
            shared: true,
          }),
          expect.objectContaining({
            albumName: user1SharedLink,
            albumUsers: expect.arrayContaining([
              { role: AlbumUserRole.Owner, supporter: false, user: expect.objectContaining({ id: user1.userId }) },
            ]),
            shared: true,
          }),
          expect.objectContaining({
            albumName: user2SharedUser,
            albumUsers: expect.arrayContaining([
              { role: AlbumUserRole.Owner, supporter: false, user: expect.objectContaining({ id: user2.userId }) },
            ]),
            shared: true,
          }),
        ]),
      );
    });

    it('should return the album collection filtered by NOT isShared', async () => {
      const { status, body } = await request(app)
        .get('/albums?isShared=false')
        .set('Authorization', `Bearer ${user1.accessToken}`);
      expect(status).toBe(200);
      expect(body).toHaveLength(1);
      expect(body).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            albumName: user1NotShared,
            albumUsers: expect.arrayContaining([
              { role: AlbumUserRole.Owner, supporter: false, user: expect.objectContaining({ id: user1.userId }) },
            ]),
            shared: false,
          }),
        ]),
      );
    });

    it('should return only owned albums when filtered by isOwned=true', async () => {
      const { status, body } = await request(app)
        .get('/albums?isOwned=true')
        .set('Authorization', `Bearer ${user1.accessToken}`);
      expect(status).toBe(200);
      expect(body).toHaveLength(4);
      expect(body).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ albumName: user1SharedEditorUser }),
          expect.objectContaining({ albumName: user1SharedViewerUser }),
          expect.objectContaining({ albumName: user1SharedLink }),
          expect.objectContaining({ albumName: user1NotShared }),
        ]),
      );
    });

    it('should return only shared-with-me albums when filtered by isOwned=false', async () => {
      const { status, body } = await request(app)
        .get('/albums?isOwned=false')
        .set('Authorization', `Bearer ${user1.accessToken}`);
      expect(status).toBe(200);
      expect(body).toHaveLength(1);
      expect(body).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            albumName: user2SharedUser,
            albumUsers: expect.arrayContaining([
              { role: AlbumUserRole.Owner, supporter: false, user: expect.objectContaining({ id: user2.userId }) },
            ]),
          }),
        ]),
      );
    });

    it('should return owned shared-out albums when filtered by isOwned=true&ishared=true', async () => {
      const { status, body } = await request(app)
        .get('/albums?isOwned=true&isShared=true')
        .set('Authorization', `Bearer ${user1.accessToken}`);
      expect(status).toBe(200);
      expect(body).toHaveLength(3);
      expect(body).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ albumName: user1SharedEditorUser }),
          expect.objectContaining({ albumName: user1SharedViewerUser }),
          expect.objectContaining({ albumName: user1SharedLink }),
        ]),
      );
    });

    it('should return empty list when filtered by isOwned=false&isShared=false', async () => {
      const { status, body } = await request(app)
        .get('/albums?isOwned=false&isShared=false')
        .set('Authorization', `Bearer ${user1.accessToken}`);
      expect(status).toBe(200);
      expect(body).toHaveLength(0);
    });

    it('should return the album collection filtered by assetId', async () => {
      const { status, body } = await request(app)
        .get(`/albums?assetId=${user1Asset2.id}`)
        .set('Authorization', `Bearer ${user1.accessToken}`);
      expect(status).toBe(200);
      expect(body).toHaveLength(2);
    });

    it('should return the album collection filtered by assetId and ignores isShared=true', async () => {
      const { status, body } = await request(app)
        .get(`/albums?isShared=true&assetId=${user1Asset1.id}`)
        .set('Authorization', `Bearer ${user1.accessToken}`);
      expect(status).toBe(200);
      expect(body).toHaveLength(5);
    });

    it('should return the album collection filtered by assetId and ignores isShared=false', async () => {
      const { status, body } = await request(app)
        .get(`/albums?isShared=false&assetId=${user1Asset1.id}`)
        .set('Authorization', `Bearer ${user1.accessToken}`);
      expect(status).toBe(200);
      expect(body).toHaveLength(5);
    });

    it('should return empty albums and albums where all assets are deleted', async () => {
      const { status, body } = await request(app).get('/albums').set('Authorization', `Bearer ${user4.accessToken}`);
      expect(status).toBe(200);
      expect(body).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            albumName: user4DeletedAsset,
            albumUsers: expect.arrayContaining([
              { role: AlbumUserRole.Owner, supporter: false, user: expect.objectContaining({ id: user4.userId }) },
            ]),
            shared: false,
          }),
          expect.objectContaining({
            albumName: user4Empty,
            albumUsers: expect.arrayContaining([
              { role: AlbumUserRole.Owner, supporter: false, user: expect.objectContaining({ id: user4.userId }) },
            ]),
            shared: false,
          }),
        ]),
      );
    });
  });

  describe('GET /albums/:id', () => {
    it('should return album info for own album', async () => {
      const { status, body } = await request(app)
        .get(`/albums/${user1Albums[0].id}`)
        .set('Authorization', `Bearer ${user1.accessToken}`);

      expect(status).toBe(200);
      expect(body).toEqual({
        ...user1Albums[0],
        isSmart: false,
        smartRuleId: null,
        smartKind: null,
        coverFollowsNewest: false,
        contributorCounts: [{ userId: user1.userId, assetCount: 1 }],
        lastModifiedAssetTimestamp: expect.any(String),
        startDate: expect.any(String),
        endDate: expect.any(String),
        albumUsers: expect.any(Array),
        groups: [],
        shared: true,
      });
    });

    it('should return album info for shared album (editor)', async () => {
      const { status, body } = await request(app)
        .get(`/albums/${user2Albums[0].id}`)
        .set('Authorization', `Bearer ${user1.accessToken}`);

      expect(status).toBe(200);
      expect(body).toMatchObject({ id: user2Albums[0].id });
    });

    it('should return album info for shared album (viewer)', async () => {
      const { status, body } = await request(app)
        .get(`/albums/${user1Albums[3].id}`)
        .set('Authorization', `Bearer ${user2.accessToken}`);

      expect(status).toBe(200);
      expect(body).toMatchObject({ id: user1Albums[3].id });
    });

    it('should return album info', async () => {
      const { status, body } = await request(app)
        .get(`/albums/${user1Albums[0].id}`)
        .set('Authorization', `Bearer ${user1.accessToken}`);

      expect(status).toBe(200);
      expect(body).toEqual({
        ...user1Albums[0],
        isSmart: false,
        smartRuleId: null,
        smartKind: null,
        coverFollowsNewest: false,
        contributorCounts: [{ userId: user1.userId, assetCount: 1 }],
        assetCount: 1,
        lastModifiedAssetTimestamp: expect.any(String),
        endDate: expect.any(String),
        startDate: expect.any(String),
        albumUsers: expect.any(Array),
        groups: [],
        shared: true,
      });
    });

    it('should not count trashed assets', async () => {
      await utils.deleteAssets(user1.accessToken, [user1Asset2.id]);

      const { status, body } = await request(app)
        .get(`/albums/${user2Albums[0].id}`)
        .set('Authorization', `Bearer ${user1.accessToken}`);

      expect(status).toBe(200);
      expect(body).toEqual(
        expect.objectContaining({
          contributorCounts: [{ userId: user1.userId, assetCount: 1 }],
          assetCount: 1,
          lastModifiedAssetTimestamp: expect.any(String),
          endDate: expect.any(String),
          startDate: expect.any(String),
          albumUsers: expect.any(Array),
          shared: true,
        }),
      );
    });
  });

  // FL-809: the named people in an album, for its people chips.
  describe('GET /albums/:id/people', () => {
    let viewerAlbum: AlbumResponseDto;

    beforeAll(async () => {
      viewerAlbum = user1Albums[3];
      const jamie = await utils.createPerson(user1.accessToken, { name: 'Jamie' });
      await utils.createFace({ assetId: user1Asset1.id, personGroupId: jamie.id });
    });

    it('lists the people the owner named', async () => {
      const { status, body } = await request(app)
        .get(`/albums/${viewerAlbum.id}/people`)
        .set('Authorization', `Bearer ${user1.accessToken}`);

      expect(status).toBe(200);
      expect(body).toEqual([{ id: expect.any(String), name: 'Jamie', count: 1, updatedAt: expect.any(String) }]);
    });

    it('answers a viewer member with the names they gave, none here', async () => {
      const { status, body } = await request(app)
        .get(`/albums/${viewerAlbum.id}/people`)
        .set('Authorization', `Bearer ${user2.accessToken}`);

      expect(status).toBe(200);
      expect(body).toEqual([]);
    });

    it('refuses someone who is not a member', async () => {
      const { status } = await request(app)
        .get(`/albums/${viewerAlbum.id}/people`)
        .set('Authorization', `Bearer ${user4.accessToken}`);

      expect(status).toBe(400);
    });

    it('never names anyone to a shared link that hides metadata', async () => {
      const link = await utils.createSharedLink(user1.accessToken, {
        type: SharedLinkType.Album,
        albumId: viewerAlbum.id,
        showMetadata: false,
      });

      const { status } = await request(app).get(`/albums/${viewerAlbum.id}/people?key=${link.key}`);

      expect(status).toBe(403);
    });

    it('names people to a shared link that shows metadata', async () => {
      const link = await utils.createSharedLink(user1.accessToken, {
        type: SharedLinkType.Album,
        albumId: viewerAlbum.id,
        showMetadata: true,
      });

      const { status, body } = await request(app).get(`/albums/${viewerAlbum.id}/people?key=${link.key}`);

      expect(status).toBe(200);
      expect(body).toEqual([expect.objectContaining({ name: 'Jamie', count: 1 })]);
    });
  });

  describe('GET /albums/statistics', () => {
    it('should return total count of albums the user has access to', async () => {
      const { status, body } = await request(app)
        .get('/albums/statistics')
        .set('Authorization', `Bearer ${user1.accessToken}`);

      expect(status).toBe(200);
      expect(body).toEqual({ owned: 4, shared: 4, notShared: 1 });
    });
  });

  describe('POST /albums', () => {
    it('should create an album', async () => {
      const { status, body } = await request(app)
        .post('/albums')
        .send({ albumName: 'New album' })
        .set('Authorization', `Bearer ${user1.accessToken}`);
      expect(status).toBe(201);
      expect(body).toEqual({
        id: expect.any(String),
        createdAt: expect.any(String),
        updatedAt: expect.any(String),
        albumName: 'New album',
        description: '',
        albumThumbnailAssetId: null,
        shared: false,
        // the supporter tag comes with GET /albums and GET /albums/{id} only
        albumUsers: [{ role: AlbumUserRole.Owner, user: expect.objectContaining({ id: user1.userId }) }],
        hasSharedLink: false,
        holdsScans: false,
        assetCount: 0,
        isActivityEnabled: true,
        isCustomOrder: false,
        isLocked: false,
        order: AssetOrder.Desc,
        kind: AlbumKind.Album,
        parentId: null,
        icon: null,
        color: null,
        libraryScope: 'personal',
        sortOrder: null,
      });
    });

    it('should deduplicate owner from albumUsers on create', async () => {
      const { status, body } = await request(app)
        .post('/albums')
        .send({ albumName: 'New album', albumUsers: [{ role: AlbumUserRole.Editor, userId: user1.userId }] })
        .set('Authorization', `Bearer ${user1.accessToken}`);
      expect(status).toBe(201);
      expect(body.albumUsers).toHaveLength(1);
      expect(body.albumUsers[0]).toMatchObject({ role: AlbumUserRole.Owner, user: { id: user1.userId } });
    });
  });

  describe('PUT /albums/:id/assets', () => {
    it('should be able to add own asset to own album', async () => {
      const asset = await utils.createAsset(user1.accessToken);
      const { status, body } = await request(app)
        .put(`/albums/${user1Albums[0].id}/assets`)
        .set('Authorization', `Bearer ${user1.accessToken}`)
        .send({ ids: [asset.id] });

      expect(status).toBe(200);
      expect(body).toEqual([expect.objectContaining({ id: asset.id, success: true })]);
    });

    it('should be able to add own asset to shared album', async () => {
      const asset = await utils.createAsset(user1.accessToken);
      const { status, body } = await request(app)
        .put(`/albums/${user2Albums[0].id}/assets`)
        .set('Authorization', `Bearer ${user1.accessToken}`)
        .send({ ids: [asset.id] });

      expect(status).toBe(200);
      expect(body).toEqual([expect.objectContaining({ id: asset.id, success: true })]);
    });

    it('should not be able to add assets to album as a viewer', async () => {
      const asset = await utils.createAsset(user2.accessToken);
      const { status, body } = await request(app)
        .put(`/albums/${user1Albums[3].id}/assets`)
        .set('Authorization', `Bearer ${user2.accessToken}`)
        .send({ ids: [asset.id] });

      expect(status).toBe(400);
      expect(body).toEqual(errorDto.badRequest('Not found or no albumAsset.create access'));
    });

    it('should add duplicate assets only once', async () => {
      const asset = await utils.createAsset(user1.accessToken);
      const { status, body } = await request(app)
        .put(`/albums/${user1Albums[0].id}/assets`)
        .set('Authorization', `Bearer ${user1.accessToken}`)
        .send({ ids: [asset.id, asset.id] });

      expect(status).toBe(200);
      expect(body).toEqual([
        expect.objectContaining({ id: asset.id, success: true }),
        expect.objectContaining({ id: asset.id, success: false, error: 'duplicate' }),
      ]);
    });
  });

  describe('PATCH /albums/:id', () => {
    it('should update an album', async () => {
      const album = await utils.createAlbum(user1.accessToken, {
        albumName: 'New album',
      });
      const { status, body } = await request(app)
        .patch(`/albums/${album.id}`)
        .set('Authorization', `Bearer ${user1.accessToken}`)
        .send({
          albumName: 'New album name',
          description: 'An album description',
        });
      expect(status).toBe(200);
      expect(body).toEqual({
        ...album,
        updatedAt: expect.any(String),
        albumName: 'New album name',
        description: 'An album description',
        coverFollowsNewest: false,
      });
    });

    describe('hierarchy', () => {
      it('creates a child album under an existing collection', async () => {
        const parent = await utils.createAlbum(user1.accessToken, { albumName: 'Trips', kind: AlbumKind.Collection });

        const { status, body } = await request(app)
          .post('/albums')
          .set('Authorization', `Bearer ${user1.accessToken}`)
          .send({ albumName: 'Disneyland 2024', parentId: parent.id });

        expect(status).toBe(201);
        expect(body).toEqual(
          expect.objectContaining({ albumName: 'Disneyland 2024', kind: AlbumKind.Album, parentId: parent.id }),
        );
      });

      it('nests an album inside a plain album (FL-622)', async () => {
        const parent = await utils.createAlbum(user1.accessToken, { albumName: 'Trips' });

        const { status, body } = await request(app)
          .post('/albums')
          .set('Authorization', `Bearer ${user1.accessToken}`)
          .send({ albumName: 'Disneyland 2024', parentId: parent.id });

        expect(status).toBe(201);
        expect(body).toMatchObject({ albumName: 'Disneyland 2024', parentId: parent.id });
      });

      it('reports the descendant count of a collection', async () => {
        const collection = await utils.createAlbum(user1.accessToken, {
          albumName: 'Trips',
          kind: AlbumKind.Collection,
        });
        await utils.createAlbum(user1.accessToken, { albumName: 'Trips B', parentId: collection.id });
        await utils.createAlbum(user1.accessToken, { albumName: 'Trips C', parentId: collection.id });

        const { status, body } = await request(app)
          .get(`/albums/${collection.id}/descendant-count`)
          .set('Authorization', `Bearer ${user1.accessToken}`);

        expect(status).toBe(200);
        expect(body).toEqual({ count: 2 });
      });

      it('reparents an album to the root via PATCH parentId=null', async () => {
        const parent = await utils.createAlbum(user1.accessToken, { albumName: 'Parent', kind: AlbumKind.Collection });
        const child = await utils.createAlbum(user1.accessToken, { albumName: 'Child', parentId: parent.id });

        const { status, body } = await request(app)
          .patch(`/albums/${child.id}`)
          .set('Authorization', `Bearer ${user1.accessToken}`)
          .send({ parentId: null });

        expect(status).toBe(200);
        expect(body.parentId).toBeNull();
      });

      it('nests a collection inside another collection (FL-622)', async () => {
        const a = await utils.createAlbum(user1.accessToken, { albumName: 'CollectionA', kind: AlbumKind.Collection });
        const b = await utils.createAlbum(user1.accessToken, { albumName: 'CollectionB', kind: AlbumKind.Collection });

        const { status, body } = await request(app)
          .patch(`/albums/${a.id}`)
          .set('Authorization', `Bearer ${user1.accessToken}`)
          .send({ parentId: b.id });

        expect(status).toBe(200);
        expect(body).toMatchObject({ id: a.id, parentId: b.id });
      });

      it('rejects an album becoming its own parent', async () => {
        const a = await utils.createAlbum(user1.accessToken, { albumName: 'SelfParent' });

        const { status } = await request(app)
          .patch(`/albums/${a.id}`)
          .set('Authorization', `Bearer ${user1.accessToken}`)
          .send({ parentId: a.id });

        expect(status).toBe(400);
      });

      it('rejects nesting under a collection owned by another user', async () => {
        const mine = await utils.createAlbum(user1.accessToken, { albumName: 'Mine' });
        const theirs = await utils.createAlbum(user2.accessToken, { albumName: 'Theirs', kind: AlbumKind.Collection });

        const { status } = await request(app)
          .patch(`/albums/${mine.id}`)
          .set('Authorization', `Bearer ${user1.accessToken}`)
          .send({ parentId: theirs.id });

        expect(status).toBe(400);
      });

      it('leaves albums standing when their collection is deleted', async () => {
        const a = await utils.createAlbum(user1.accessToken, { albumName: 'CascadeA', kind: AlbumKind.Collection });
        const b = await utils.createAlbum(user1.accessToken, { albumName: 'CascadeB', parentId: a.id });
        const c = await utils.createAlbum(user1.accessToken, { albumName: 'CascadeC', parentId: a.id });

        const del = await request(app).delete(`/albums/${a.id}`).set('Authorization', `Bearer ${user1.accessToken}`);
        expect(del.status).toBe(204);

        const gone = await request(app).get(`/albums/${a.id}`).set('Authorization', `Bearer ${user1.accessToken}`);
        expect(gone.status).toBe(400);

        for (const id of [b.id, c.id]) {
          const { status, body } = await request(app)
            .get(`/albums/${id}`)
            .set('Authorization', `Bearer ${user1.accessToken}`);
          expect(status).toBe(200);
          expect(body.parentId).toBeNull();
        }
      });

      it('shows a member an album shared from a private collection on its own, without the collection (FL-52)', async () => {
        const privateCollection = await utils.createAlbum(user1.accessToken, {
          albumName: 'PrivateShelfSecret',
          kind: AlbumKind.Collection,
        });
        const shared = await utils.createAlbum(user1.accessToken, {
          albumName: 'SharedFromPrivateShelf',
          parentId: privateCollection.id,
          albumUsers: [{ userId: user2.userId, role: AlbumUserRole.Viewer }],
        });

        const { status, body: tree } = await request(app)
          .get('/albums/tree')
          .set('Authorization', `Bearer ${user2.accessToken}`);
        expect(status).toBe(200);

        // The shared album stands on its own at the member's top level…
        const standalone = tree.albums.find(({ id }: { id: string }) => id === shared.id);
        expect(standalone).toBeDefined();
        expect(standalone.parentId).toBeNull();
        expect(
          tree.collections.some(({ albums }: { albums: { id: string }[] }) =>
            albums.some(({ id }) => id === shared.id),
          ),
        ).toBe(false);
        // …and nothing about the owner's private collection reaches them.
        const serialized = JSON.stringify(tree);
        expect(serialized).not.toContain(privateCollection.id);
        expect(serialized).not.toContain('PrivateShelfSecret');

        // The owner still sees it inside the collection.
        const { body: ownerTree } = await request(app)
          .get('/albums/tree')
          .set('Authorization', `Bearer ${user1.accessToken}`);
        const shelf = ownerTree.collections.find(
          ({ collection }: { collection: { id: string } }) => collection.id === privateCollection.id,
        );
        expect(shelf.albums.map(({ id }: { id: string }) => id)).toContain(shared.id);
      });

      it('saves a personal custom order and refuses one from a stale tree (FL-52)', async () => {
        const shelf = await utils.createAlbum(user1.accessToken, {
          albumName: 'OrderShelf',
          kind: AlbumKind.Collection,
        });
        const a = await utils.createAlbum(user1.accessToken, { albumName: 'OrderA', parentId: shelf.id });
        const b = await utils.createAlbum(user1.accessToken, { albumName: 'OrderB', parentId: shelf.id });
        const auth = `Bearer ${user1.accessToken}`;

        const saved = await request(app)
          .put('/albums/order')
          .set('Authorization', auth)
          .send({ parentId: shelf.id, albumIds: [b.id, a.id] });
        expect(saved.status).toBe(204);

        const { body: tree } = await request(app).get('/albums/tree').set('Authorization', auth);
        const node = tree.collections.find(
          ({ collection }: { collection: { id: string } }) => collection.id === shelf.id,
        );
        expect(node.albums.map(({ id }: { id: string }) => id)).toEqual([b.id, a.id]);

        // `a` leaves the collection; an order still listing it inside is refused.
        await request(app).put(`/albums/${a.id}/collection`).set('Authorization', auth).send({ collectionId: null });
        const stale = await request(app)
          .put('/albums/order')
          .set('Authorization', auth)
          .send({ parentId: shelf.id, albumIds: [a.id, b.id] });
        expect(stale.status).toBe(409);
      });

      it('refuses a move of an album that was moved since the client saw it (FL-52)', async () => {
        const one = await utils.createAlbum(user1.accessToken, { albumName: 'StaleOne', kind: AlbumKind.Collection });
        const two = await utils.createAlbum(user1.accessToken, { albumName: 'StaleTwo', kind: AlbumKind.Collection });
        const album = await utils.createAlbum(user1.accessToken, { albumName: 'StaleAlbum' });
        const auth = `Bearer ${user1.accessToken}`;

        const first = await request(app)
          .put(`/albums/${album.id}/collection`)
          .set('Authorization', auth)
          .send({ collectionId: one.id, expectedParentId: null });
        expect(first.status).toBe(200);

        const second = await request(app)
          .put(`/albums/${album.id}/collection`)
          .set('Authorization', auth)
          .send({ collectionId: two.id, expectedParentId: null });
        expect(second.status).toBe(409);

        const { body } = await request(app).get(`/albums/${album.id}`).set('Authorization', auth);
        expect(body.parentId).toBe(one.id);
      });
    });

    it('refuses an editor who tries to move the album (FL-83 AL-9)', async () => {
      const collection = await utils.createAlbum(user2.accessToken, {
        albumName: 'EditorShelf',
        kind: AlbumKind.Collection,
      });
      const message =
        'Only the album owner can move it. Editors can change what is in the album, but not where it is kept.';

      const moved = await request(app)
        .put(`/albums/${user1Albums[0].id}/collection`)
        .set('Authorization', `Bearer ${user2.accessToken}`)
        .send({ collectionId: collection.id });
      expect(moved.status).toBe(403);
      expect(moved.body).toEqual(expect.objectContaining({ message }));

      const patched = await request(app)
        .patch(`/albums/${user1Albums[0].id}`)
        .set('Authorization', `Bearer ${user2.accessToken}`)
        .send({ parentId: collection.id });
      expect(patched.status).toBe(403);
      expect(patched.body).toEqual(expect.objectContaining({ message }));

      const { body } = await request(app)
        .get(`/albums/${user1Albums[0].id}`)
        .set('Authorization', `Bearer ${user1.accessToken}`);
      expect(body.parentId).toBeNull();
    });

    it('should not be able to update as a viewer', async () => {
      const { status, body } = await request(app)
        .patch(`/albums/${user1Albums[3].id}`)
        .set('Authorization', `Bearer ${user2.accessToken}`)
        .send({ albumName: 'New album name' });

      expect(status).toBe(400);
      expect(body).toEqual(errorDto.badRequest('Not found or no album.update access'));
    });

    it('should be able to update as an editor', async () => {
      const { status, body } = await request(app)
        .patch(`/albums/${user1Albums[0].id}`)
        .set('Authorization', `Bearer ${user2.accessToken}`)
        .send({ albumName: 'New album name' });

      expect(status).toBe(200);
      expect(body).toEqual(
        expect.objectContaining({
          id: user1Albums[0].id,
          albumName: 'New album name',
        }),
      );
    });
  });

  describe('DELETE /albums/:id/assets', () => {
    it('should be able to remove foreign asset from owned album', async () => {
      const { status, body } = await request(app)
        .delete(`/albums/${user2Albums[0].id}/assets`)
        .set('Authorization', `Bearer ${user2.accessToken}`)
        .send({ ids: [user1Asset1.id] });

      expect(status).toBe(200);
      expect(body).toEqual([
        expect.objectContaining({
          id: user1Asset1.id,
          success: true,
        }),
      ]);
    });

    it('should not be able to remove foreign asset from foreign album', async () => {
      const { status, body } = await request(app)
        .delete(`/albums/${user1Albums[0].id}/assets`)
        .set('Authorization', `Bearer ${user2.accessToken}`)
        .send({ ids: [user1Asset1.id] });

      expect(status).toBe(200);
      expect(body).toEqual([
        expect.objectContaining({
          id: user1Asset1.id,
          success: false,
          error: 'no_permission',
        }),
      ]);
    });

    it('should be able to remove own asset from own album', async () => {
      const { status, body } = await request(app)
        .delete(`/albums/${user1Albums[0].id}/assets`)
        .set('Authorization', `Bearer ${user1.accessToken}`)
        .send({ ids: [user1Asset1.id] });

      expect(status).toBe(200);
      expect(body).toEqual([expect.objectContaining({ id: user1Asset1.id, success: true })]);
    });

    it('should be able to remove own asset from shared album', async () => {
      const { status, body } = await request(app)
        .delete(`/albums/${user2Albums[0].id}/assets`)
        .set('Authorization', `Bearer ${user1.accessToken}`)
        .send({ ids: [user1Asset2.id] });

      expect(status).toBe(200);
      expect(body).toEqual([expect.objectContaining({ id: user1Asset2.id, success: true })]);
    });

    it('should not be able to remove assets from album as a viewer', async () => {
      const { status, body } = await request(app)
        .delete(`/albums/${user1Albums[3].id}/assets`)
        .set('Authorization', `Bearer ${user2.accessToken}`)
        .send({ ids: [user1Asset1.id] });

      expect(status).toBe(400);
      expect(body).toEqual(errorDto.badRequest('Not found or no albumAsset.delete access'));
    });

    it('should remove duplicate assets only once', async () => {
      const { status, body } = await request(app)
        .delete(`/albums/${user1Albums[1].id}/assets`)
        .set('Authorization', `Bearer ${user1.accessToken}`)
        .send({ ids: [user1Asset1.id, user1Asset1.id] });

      expect(status).toBe(200);
      expect(body).toEqual([
        expect.objectContaining({ id: user1Asset1.id, success: true }),
        expect.objectContaining({ id: user1Asset1.id, success: false, error: 'not_found' }),
      ]);
    });
  });

  describe('PUT :id/users', () => {
    let album: AlbumResponseDto;

    beforeEach(async () => {
      album = await utils.createAlbum(user1.accessToken, {
        albumName: 'testAlbum',
      });
    });

    it('should be able to add user to own album', async () => {
      const { status, body } = await request(app)
        .put(`/albums/${album.id}/users`)
        .set('Authorization', `Bearer ${user1.accessToken}`)
        .send({ albumUsers: [{ userId: user2.userId, role: AlbumUserRole.Editor }] });

      expect(status).toBe(200);
      expect(body).toEqual(
        expect.objectContaining({
          albumUsers: expect.arrayContaining([
            expect.objectContaining({
              user: expect.objectContaining({ id: user2.userId }),
            }),
          ]),
        }),
      );
    });

    it('should not be able to share album with owner', async () => {
      const { status, body } = await request(app)
        .put(`/albums/${album.id}/users`)
        .set('Authorization', `Bearer ${user1.accessToken}`)
        .send({ albumUsers: [{ userId: user1.userId, role: AlbumUserRole.Editor }] });

      expect(status).toBe(200);
      expect(body.albumUsers.length).toEqual(1);
    });

    it('should not be able to add existing user to shared album', async () => {
      await request(app)
        .put(`/albums/${album.id}/users`)
        .set('Authorization', `Bearer ${user1.accessToken}`)
        .send({ albumUsers: [{ userId: user2.userId, role: AlbumUserRole.Editor }] });

      const { status, body } = await request(app)
        .put(`/albums/${album.id}/users`)
        .set('Authorization', `Bearer ${user1.accessToken}`)
        .send({ albumUsers: [{ userId: user2.userId, role: AlbumUserRole.Editor }] });

      expect(status).toBe(200);
      expect(body.albumUsers.length).toEqual(2);
    });
  });

  describe('PUT :id/user/:userId', () => {
    it('should allow the album owner to change the role of a shared user', async () => {
      const album = await utils.createAlbum(user1.accessToken, {
        albumName: 'testAlbum',
        albumUsers: [{ userId: user2.userId, role: AlbumUserRole.Viewer }],
      });

      expect(album.albumUsers[1].role).toEqual(AlbumUserRole.Viewer);

      const { status } = await request(app)
        .put(`/albums/${album.id}/user/${user2.userId}`)
        .set('Authorization', `Bearer ${user1.accessToken}`)
        .send({ role: AlbumUserRole.Editor });

      expect(status).toBe(204);

      // Get album to verify the role change
      const { body } = await request(app)
        .get(`/albums/${album.id}`)
        .set('Authorization', `Bearer ${user1.accessToken}`);
      expect(body).toEqual(
        expect.objectContaining({
          albumUsers: [
            expect.objectContaining({ role: AlbumUserRole.Owner }),
            expect.objectContaining({ role: AlbumUserRole.Editor }),
          ],
        }),
      );
    });

    it('should not allow a shared user to change the role of another shared user', async () => {
      const album = await utils.createAlbum(user1.accessToken, {
        albumName: 'testAlbum',
        albumUsers: [{ userId: user2.userId, role: AlbumUserRole.Viewer }],
      });

      expect(album.albumUsers[1].role).toEqual(AlbumUserRole.Viewer);

      const { status, body } = await request(app)
        .put(`/albums/${album.id}/user/${user2.userId}`)
        .set('Authorization', `Bearer ${user2.accessToken}`)
        .send({ role: AlbumUserRole.Editor });

      expect(status).toBe(400);
      expect(body).toEqual(errorDto.badRequest('Not found or no album.share access'));
    });

    it('should not allow an editor to change the role of an owner', async () => {
      const album = await utils.createAlbum(user1.accessToken, {
        albumName: 'testAlbum',
        albumUsers: [{ userId: user2.userId, role: AlbumUserRole.Editor }],
      });

      expect(album.albumUsers[1].role).toEqual(AlbumUserRole.Editor);

      const { status, body } = await request(app)
        .put(`/albums/${album.id}/user/${user1.userId}`)
        .set('Authorization', `Bearer ${user2.accessToken}`)
        .send({ role: AlbumUserRole.Editor });

      // FL-1767: members and roles are the owner's alone, so an editor is refused before anything else
      expect(status).toBe(400);
      expect(body).toEqual(errorDto.badRequest('Not found or no album.share access'));
    });

    it('should not allow an editor to invite people, remove members or make links (FL-1767)', async () => {
      const album = await utils.createAlbum(user1.accessToken, {
        albumName: 'testAlbum',
        albumUsers: [
          { userId: user2.userId, role: AlbumUserRole.Editor },
          { userId: user4.userId, role: AlbumUserRole.Viewer },
        ],
      });
      const editor = { Authorization: `Bearer ${user2.accessToken}` };

      const invite = await request(app)
        .put(`/albums/${album.id}/users`)
        .set(editor)
        .send({ albumUsers: [{ userId: admin.userId, role: AlbumUserRole.Viewer }] });
      expect(invite.status).toBe(400);

      const remove = await request(app).delete(`/albums/${album.id}/user/${user4.userId}`).set(editor);
      expect(remove.status).toBe(400);

      const link = await request(app)
        .post('/shared-links')
        .set(editor)
        .send({ type: SharedLinkType.Album, albumId: album.id });
      expect(link.status).toBe(400);

      // leaving stays open to everyone
      const leave = await request(app).delete(`/albums/${album.id}/user/me`).set(editor);
      expect(leave.status).toBe(204);
    });
  });

  describe('POST /albums/:id/transfer', () => {
    it('should not allow a viewer to transfer the album', async () => {
      const album = await utils.createAlbum(user1.accessToken, {
        albumName: 'testAlbum',
        albumUsers: [{ userId: user2.userId, role: AlbumUserRole.Viewer }],
      });

      const { status, body } = await request(app)
        .post(`/albums/${album.id}/transfer`)
        .set('Authorization', `Bearer ${user2.accessToken}`)
        .send({ userId: user2.userId });

      expect(status).toBe(403);
      expect(body).toEqual(errorDto.forbidden('Only the album owner can hand it to someone else'));
    });

    it('should not allow an editor to transfer the album', async () => {
      const album = await utils.createAlbum(user1.accessToken, {
        albumName: 'testAlbum',
        albumUsers: [{ userId: user2.userId, role: AlbumUserRole.Editor }],
      });

      const { status } = await request(app)
        .post(`/albums/${album.id}/transfer`)
        .set('Authorization', `Bearer ${user2.accessToken}`)
        .send({ userId: user2.userId });

      expect(status).toBe(403);
    });

    it('should let the owner hand the album to a member, who becomes the owner', async () => {
      const album = await utils.createAlbum(user1.accessToken, {
        albumName: 'testAlbum',
        albumUsers: [{ userId: user2.userId, role: AlbumUserRole.Viewer }],
      });

      const { status } = await request(app)
        .post(`/albums/${album.id}/transfer`)
        .set('Authorization', `Bearer ${user1.accessToken}`)
        .send({ userId: user2.userId });
      expect(status).toBe(204);

      const { body } = await request(app)
        .get(`/albums/${album.id}`)
        .set('Authorization', `Bearer ${user2.accessToken}`);
      expect(body.albumUsers).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ role: AlbumUserRole.Owner, user: expect.objectContaining({ id: user2.userId }) }),
          expect.objectContaining({ role: AlbumUserRole.Editor, user: expect.objectContaining({ id: user1.userId }) }),
        ]),
      );
    });
  });

  describe('POST /albums/:id/assets/move', () => {
    it('should move an asset to another album without deleting it', async () => {
      const asset = await utils.createAsset(user1.accessToken);
      const [source, target] = await Promise.all([
        utils.createAlbum(user1.accessToken, { albumName: 'source', assetIds: [asset.id] }),
        utils.createAlbum(user1.accessToken, { albumName: 'target' }),
      ]);

      const { status, body } = await request(app)
        .post(`/albums/${source.id}/assets/move`)
        .set('Authorization', `Bearer ${user1.accessToken}`)
        .send({ targetAlbumId: target.id, assetIds: [asset.id] });

      expect(status).toBe(200);
      expect(body).toEqual([{ id: asset.id, success: true }]);
      const [sourceInfo, targetInfo, assetInfo] = await Promise.all([
        getAlbumInfo({ id: source.id }, { headers: asBearerAuth(user1.accessToken) }),
        getAlbumInfo({ id: target.id }, { headers: asBearerAuth(user1.accessToken) }),
        request(app).get(`/assets/${asset.id}`).set('Authorization', `Bearer ${user1.accessToken}`),
      ]);
      expect(sourceInfo.assetCount).toBe(0);
      expect(targetInfo.assetCount).toBe(1);
      expect(assetInfo.body.isTrashed).toBe(false);
    });

    it('should refuse moving into the same album', async () => {
      const album = await utils.createAlbum(user1.accessToken, { albumName: 'same' });

      const { status } = await request(app)
        .post(`/albums/${album.id}/assets/move`)
        .set('Authorization', `Bearer ${user1.accessToken}`)
        .send({ targetAlbumId: album.id, assetIds: [user1Asset1.id] });

      expect(status).toBe(400);
    });
  });
});
