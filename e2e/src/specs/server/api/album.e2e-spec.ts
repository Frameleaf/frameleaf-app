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

const NAMES = {
  aliceEditor: 'alice-shared-editor',
  aliceViewer: 'alice-shared-viewer',
  aliceLink: 'alice-shared-link',
  alicePrivate: 'alice-private',
  bobShared: 'bob-shared-collab',
  bobLink: 'bob-shared-link',
  bobPrivate: 'bob-private',
  danaDeletedAssets: 'dana-trashed-assets',
  danaEmpty: 'dana-empty',
} as const;

const authHeader = (session: LoginResponseDto) => ({ Authorization: `Bearer ${session.accessToken}` });

const apiGet = (path: string, session?: LoginResponseDto) => {
  const req = request(app).get(path);
  return session ? req.set(authHeader(session)) : req;
};

const apiPost = (path: string, session: LoginResponseDto, payload?: object) =>
  request(app).post(path).set(authHeader(session)).send(payload);

const apiPut = (path: string, session: LoginResponseDto, payload?: object) =>
  request(app).put(path).set(authHeader(session)).send(payload);

const apiPatch = (path: string, session: LoginResponseDto, payload?: object) =>
  request(app).patch(path).set(authHeader(session)).send(payload);

const apiDelete = (path: string, session: LoginResponseDto, payload?: object) =>
  payload
    ? request(app).delete(path).set(authHeader(session)).send(payload)
    : request(app).delete(path).set(authHeader(session));

const ownerSummaryMatcher = (albumName: string, ownerId: string, shared: boolean) =>
  expect.objectContaining({
    albumName,
    shared,
    albumUsers: expect.arrayContaining([
      { role: AlbumUserRole.Owner, supporter: false, user: expect.objectContaining({ id: ownerId }) },
    ]),
  });

const sharedDetailFields = (ownerId: string, count = 1) => ({
  contributorCounts: [{ userId: ownerId, assetCount: count }],
  lastModifiedAssetTimestamp: expect.any(String),
  startDate: expect.any(String),
  endDate: expect.any(String),
  shared: true,
  albumUsers: expect.any(Array),
});

const fullSharedDetail = (base: AlbumResponseDto, ownerId: string, includeCount = false) => ({
  ...base,
  isSmart: false,
  smartRuleId: null,
  smartKind: null,
  coverFollowsNewest: false,
  ...sharedDetailFields(ownerId, 1),
  ...(includeCount ? { assetCount: 1 } : {}),
  groups: [],
});

describe('/albums API', () => {
  let admin: LoginResponseDto;
  let alice: LoginResponseDto;
  let bob: LoginResponseDto;
  let removedUser: LoginResponseDto;
  let dana: LoginResponseDto;

  let aliceFavAsset: AssetMediaResponseDto;
  let aliceExtraAsset: AssetMediaResponseDto;
  let danaTrashedAsset: AssetMediaResponseDto;

  let aliceEditorAlbum: AlbumResponseDto;
  let aliceLinkAlbum: AlbumResponseDto;
  let alicePrivateAlbum: AlbumResponseDto;
  let aliceViewerAlbum: AlbumResponseDto;

  let bobCollabAlbum: AlbumResponseDto;
  let bobLinkAlbum: AlbumResponseDto;
  let danaTrashedAlbum: AlbumResponseDto;

  beforeAll(async () => {
    await utils.resetDatabase();
    admin = await utils.adminSetup();

    [alice, bob, removedUser, dana] = await Promise.all([
      utils.userSetup(admin.accessToken, createUserDto.user1),
      utils.userSetup(admin.accessToken, createUserDto.user2),
      utils.userSetup(admin.accessToken, createUserDto.user3),
      utils.userSetup(admin.accessToken, createUserDto.user4),
    ]);

    [aliceFavAsset, aliceExtraAsset, danaTrashedAsset] = await Promise.all([
      utils.createAsset(alice.accessToken, { isFavorite: true }),
      utils.createAsset(alice.accessToken),
      utils.createAsset(dana.accessToken),
    ]);

    const [aliceSet, bobSet, danaTrashed] = await Promise.all([
      Promise.all([
        utils.createAlbum(alice.accessToken, {
          albumName: NAMES.aliceEditor,
          albumUsers: [
            { userId: admin.userId, role: AlbumUserRole.Editor },
            { userId: bob.userId, role: AlbumUserRole.Editor },
          ],
          assetIds: [aliceFavAsset.id],
        }),
        utils.createAlbum(alice.accessToken, {
          albumName: NAMES.aliceLink,
          assetIds: [aliceFavAsset.id],
        }),
        utils.createAlbum(alice.accessToken, {
          albumName: NAMES.alicePrivate,
          assetIds: [aliceFavAsset.id, aliceExtraAsset.id],
        }),
        utils.createAlbum(alice.accessToken, {
          albumName: NAMES.aliceViewer,
          albumUsers: [{ userId: bob.userId, role: AlbumUserRole.Viewer }],
          assetIds: [aliceFavAsset.id],
        }),
      ]),
      Promise.all([
        utils.createAlbum(bob.accessToken, {
          albumName: NAMES.bobShared,
          albumUsers: [
            { userId: alice.userId, role: AlbumUserRole.Editor },
            { userId: removedUser.userId, role: AlbumUserRole.Editor },
          ],
        }),
        utils.createAlbum(bob.accessToken, { albumName: NAMES.bobLink }),
        utils.createAlbum(bob.accessToken, { albumName: NAMES.bobPrivate }),
      ]),
      utils.createAlbum(dana.accessToken, { albumName: NAMES.danaDeletedAssets }),
      utils.createAlbum(dana.accessToken, { albumName: NAMES.danaEmpty }),
      utils.createAlbum(removedUser.accessToken, {
        albumName: 'RemovedOwnerAlbum',
        albumUsers: [{ userId: alice.userId, role: AlbumUserRole.Editor }],
      }),
    ]);

    [aliceEditorAlbum, aliceLinkAlbum, alicePrivateAlbum, aliceViewerAlbum] = aliceSet;
    [bobCollabAlbum, bobLinkAlbum] = bobSet;
    danaTrashedAlbum = danaTrashed;

    await Promise.all([
      addAssetsToAlbum(
        { id: bobCollabAlbum.id, bulkIdsDto: { ids: [aliceFavAsset.id, aliceExtraAsset.id] } },
        { headers: asBearerAuth(alice.accessToken) },
      ),
      addAssetsToAlbum(
        { id: danaTrashedAlbum.id, bulkIdsDto: { ids: [danaTrashedAsset.id] } },
        { headers: asBearerAuth(dana.accessToken) },
      ),
      utils.createSharedLink(alice.accessToken, { type: SharedLinkType.Album, albumId: aliceLinkAlbum.id }),
      utils.createSharedLink(bob.accessToken, { type: SharedLinkType.Album, albumId: bobLinkAlbum.id }),
    ]);

    const [refreshedBobCollab] = await Promise.all([
      getAlbumInfo({ id: bobCollabAlbum.id }, { headers: asBearerAuth(bob.accessToken) }),
      deleteUserAdmin({ id: removedUser.userId, userAdminDeleteDto: {} }, { headers: asBearerAuth(admin.accessToken) }),
      utils.deleteAssets(dana.accessToken, [danaTrashedAsset.id]),
    ]);
    bobCollabAlbum = refreshedBobCollab;
  });

  describe('listing and filtering albums (GET /albums)', () => {
    it('omits another user favorite flag when viewing their shared album', async () => {
      const res = await apiGet(`/albums/${aliceEditorAlbum.id}`, bob);
      expect(res.status).toBe(200);
      expect(res.body).toEqual(fullSharedDetail(aliceEditorAlbum, alice.userId));
    });

    it('excludes shared albums owned by a deleted account', async () => {
      const res = await apiGet('/albums?isShared=true', alice);
      expect(res.status).toBe(200);
      expect(res.body).toHaveLength(4);
      expect(res.body).toEqual(
        expect.arrayContaining([
          ownerSummaryMatcher(NAMES.aliceLink, alice.userId, true),
          ownerSummaryMatcher(NAMES.aliceEditor, alice.userId, true),
          ownerSummaryMatcher(NAMES.aliceViewer, alice.userId, true),
          ownerSummaryMatcher(NAMES.bobShared, bob.userId, true),
        ]),
      );
    });

    it('lists both owned and shared albums when unfiltered', async () => {
      const res = await apiGet('/albums', alice);
      expect(res.status).toBe(200);
      expect(res.body).toHaveLength(5);
      expect(res.body).toEqual(
        expect.arrayContaining([
          ownerSummaryMatcher(NAMES.aliceEditor, alice.userId, true),
          ownerSummaryMatcher(NAMES.aliceViewer, alice.userId, true),
          ownerSummaryMatcher(NAMES.aliceLink, alice.userId, true),
          ownerSummaryMatcher(NAMES.alicePrivate, alice.userId, false),
          ownerSummaryMatcher(NAMES.bobShared, bob.userId, true),
        ]),
      );
    });

    it.each([
      {
        label: 'isShared=true returns shared albums',
        query: '?isShared=true',
        expectedCount: 4,
        expectedNames: [NAMES.aliceEditor, NAMES.aliceViewer, NAMES.aliceLink, NAMES.bobShared],
      },
      {
        label: 'isShared=false returns only unshared albums',
        query: '?isShared=false',
        expectedCount: 1,
        expectedNames: [NAMES.alicePrivate],
      },
      {
        label: 'isOwned=true returns only owned albums',
        query: '?isOwned=true',
        expectedCount: 4,
        expectedNames: [NAMES.aliceEditor, NAMES.aliceViewer, NAMES.aliceLink, NAMES.alicePrivate],
      },
      {
        label: 'isOwned=false returns only albums shared with the caller',
        query: '?isOwned=false',
        expectedCount: 1,
        expectedNames: [NAMES.bobShared],
      },
      {
        label: 'isOwned=true&isShared=true returns owned shared-out albums',
        query: '?isOwned=true&isShared=true',
        expectedCount: 3,
        expectedNames: [NAMES.aliceEditor, NAMES.aliceViewer, NAMES.aliceLink],
      },
      {
        label: 'isOwned=false&isShared=false returns an empty list',
        query: '?isOwned=false&isShared=false',
        expectedCount: 0,
        expectedNames: [],
      },
    ])('filters albums: $label', async ({ query, expectedCount, expectedNames }) => {
      const res = await apiGet(`/albums${query}`, alice);
      expect(res.status).toBe(200);
      expect(res.body).toHaveLength(expectedCount);
      if (expectedNames.length > 0) {
        expect(res.body).toEqual(
          expect.arrayContaining(expectedNames.map((albumName) => expect.objectContaining({ albumName }))),
        );
      }
      if (query === '?isShared=false') {
        expect(res.body).toEqual(
          expect.arrayContaining([ownerSummaryMatcher(NAMES.alicePrivate, alice.userId, false)]),
        );
      }
      if (query === '?isOwned=false') {
        expect(res.body).toEqual(expect.arrayContaining([ownerSummaryMatcher(NAMES.bobShared, bob.userId, true)]));
      }
    });

    it('filters by assetId and ignores isShared when assetId is supplied', async () => {
      const byExtra = await apiGet(`/albums?assetId=${aliceExtraAsset.id}`, alice);
      expect(byExtra.status).toBe(200);
      expect(byExtra.body).toHaveLength(2);

      for (const flag of ['true', 'false']) {
        const res = await apiGet(`/albums?isShared=${flag}&assetId=${aliceFavAsset.id}`, alice);
        expect(res.status).toBe(200);
        expect(res.body).toHaveLength(5);
      }
    });

    it('includes empty albums and albums whose assets were all trashed', async () => {
      const res = await apiGet('/albums', dana);
      expect(res.status).toBe(200);
      expect(res.body).toEqual(
        expect.arrayContaining([
          ownerSummaryMatcher(NAMES.danaDeletedAssets, dana.userId, false),
          ownerSummaryMatcher(NAMES.danaEmpty, dana.userId, false),
        ]),
      );
    });
  });

  describe('reading album details (GET /albums/:id)', () => {
    it('returns full metadata and asset count for an owned album', async () => {
      const res = await apiGet(`/albums/${aliceEditorAlbum.id}`, alice);
      expect(res.status).toBe(200);
      expect(res.body).toEqual(fullSharedDetail(aliceEditorAlbum, alice.userId, true));
    });

    it('allows shared editors and viewers to fetch album metadata', async () => {
      const editorView = await apiGet(`/albums/${bobCollabAlbum.id}`, alice);
      expect(editorView.status).toBe(200);
      expect(editorView.body).toMatchObject({ id: bobCollabAlbum.id });

      const viewerView = await apiGet(`/albums/${aliceViewerAlbum.id}`, bob);
      expect(viewerView.status).toBe(200);
      expect(viewerView.body).toMatchObject({ id: aliceViewerAlbum.id });
    });

    it('excludes trashed assets from asset and contributor counts', async () => {
      await utils.deleteAssets(alice.accessToken, [aliceExtraAsset.id]);

      const res = await apiGet(`/albums/${bobCollabAlbum.id}`, alice);
      expect(res.status).toBe(200);
      expect(res.body).toEqual(expect.objectContaining({ ...sharedDetailFields(alice.userId, 1), assetCount: 1 }));
    });
  });

  // FL-809: named people inside an album for people chips.
  describe('album people chips (GET /albums/:id/people)', () => {
    beforeAll(async () => {
      const jamie = await utils.createPerson(alice.accessToken, { name: 'Jamie' });
      await utils.createFace({ assetId: aliceFavAsset.id, personGroupId: jamie.id });
    });

    it('lists people named by the owner and scopes viewer results to viewer names', async () => {
      const ownerRes = await apiGet(`/albums/${aliceViewerAlbum.id}/people`, alice);
      expect(ownerRes.status).toBe(200);
      expect(ownerRes.body).toEqual([
        { id: expect.any(String), name: 'Jamie', count: 1, updatedAt: expect.any(String) },
      ]);

      const viewerRes = await apiGet(`/albums/${aliceViewerAlbum.id}/people`, bob);
      expect(viewerRes.status).toBe(200);
      expect(viewerRes.body).toEqual([]);
    });

    it('rejects non-members from listing album people', async () => {
      const res = await apiGet(`/albums/${aliceViewerAlbum.id}/people`, dana);
      expect(res.status).toBe(400);
    });

    it('enforces shared-link showMetadata flag on album people', async () => {
      const hiddenLink = await utils.createSharedLink(alice.accessToken, {
        type: SharedLinkType.Album,
        albumId: aliceViewerAlbum.id,
        showMetadata: false,
      });
      const hiddenRes = await apiGet(`/albums/${aliceViewerAlbum.id}/people?key=${hiddenLink.key}`);
      expect(hiddenRes.status).toBe(403);

      const visibleLink = await utils.createSharedLink(alice.accessToken, {
        type: SharedLinkType.Album,
        albumId: aliceViewerAlbum.id,
        showMetadata: true,
      });
      const visibleRes = await apiGet(`/albums/${aliceViewerAlbum.id}/people?key=${visibleLink.key}`);
      expect(visibleRes.status).toBe(200);
      expect(visibleRes.body).toEqual([expect.objectContaining({ name: 'Jamie', count: 1 })]);
    });
  });

  describe('album statistics (GET /albums/statistics)', () => {
    it('reports owned, shared, and unshared counts for the caller', async () => {
      const res = await apiGet('/albums/statistics', alice);
      expect(res.status).toBe(200);
      expect(res.body).toEqual({ owned: 4, shared: 4, notShared: 1 });
    });
  });

  describe('creating albums (POST /albums)', () => {
    it('creates a personal album with default attributes', async () => {
      const res = await apiPost('/albums', alice, { albumName: 'Fresh album' });
      expect(res.status).toBe(201);
      expect(res.body).toEqual({
        id: expect.any(String),
        createdAt: expect.any(String),
        updatedAt: expect.any(String),
        albumName: 'Fresh album',
        description: '',
        albumThumbnailAssetId: null,
        shared: false,
        // Supporter metadata is only populated on GET /albums and GET /albums/:id.
        albumUsers: [{ role: AlbumUserRole.Owner, user: expect.objectContaining({ id: alice.userId }) }],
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

    it('deduplicates the owner when passed in albumUsers', async () => {
      const res = await apiPost('/albums', alice, {
        albumName: 'Dedup owner album',
        albumUsers: [{ role: AlbumUserRole.Editor, userId: alice.userId }],
      });
      expect(res.status).toBe(201);
      expect(res.body.albumUsers).toHaveLength(1);
      expect(res.body.albumUsers[0]).toMatchObject({ role: AlbumUserRole.Owner, user: { id: alice.userId } });
    });
  });

  describe('adding assets (PUT /albums/:id/assets)', () => {
    it('allows adding own assets to owned and shared-editor albums', async () => {
      const [firstAsset, secondAsset] = await Promise.all([
        utils.createAsset(alice.accessToken),
        utils.createAsset(alice.accessToken),
      ]);

      const ownRes = await apiPut(`/albums/${aliceEditorAlbum.id}/assets`, alice, { ids: [firstAsset.id] });
      expect(ownRes.status).toBe(200);
      expect(ownRes.body).toEqual([expect.objectContaining({ id: firstAsset.id, success: true })]);

      const sharedRes = await apiPut(`/albums/${bobCollabAlbum.id}/assets`, alice, { ids: [secondAsset.id] });
      expect(sharedRes.status).toBe(200);
      expect(sharedRes.body).toEqual([expect.objectContaining({ id: secondAsset.id, success: true })]);
    });

    it('forbids viewers from adding assets', async () => {
      const bobAsset = await utils.createAsset(bob.accessToken);
      const res = await apiPut(`/albums/${aliceViewerAlbum.id}/assets`, bob, { ids: [bobAsset.id] });
      expect(res.status).toBe(400);
      expect(res.body).toEqual(errorDto.badRequest('Not found or no albumAsset.create access'));
    });

    it('reports duplicate entries when the same asset id is sent twice', async () => {
      const asset = await utils.createAsset(alice.accessToken);
      const res = await apiPut(`/albums/${aliceEditorAlbum.id}/assets`, alice, { ids: [asset.id, asset.id] });
      expect(res.status).toBe(200);
      expect(res.body).toEqual([
        expect.objectContaining({ id: asset.id, success: true }),
        expect.objectContaining({ id: asset.id, success: false, error: 'duplicate' }),
      ]);
    });
  });

  describe('updating albums and hierarchy (PATCH /albums/:id)', () => {
    it('updates album name and description', async () => {
      const target = await utils.createAlbum(alice.accessToken, { albumName: 'Draft' });
      const res = await apiPatch(`/albums/${target.id}`, alice, {
        albumName: 'Renamed album',
        description: 'Updated notes',
      });
      expect(res.status).toBe(200);
      expect(res.body).toEqual({
        ...target,
        updatedAt: expect.any(String),
        albumName: 'Renamed album',
        description: 'Updated notes',
        coverFollowsNewest: false,
      });
    });

    describe('collections and nesting hierarchy', () => {
      it('nests albums under collections and under plain albums (FL-622)', async () => {
        const collection = await utils.createAlbum(alice.accessToken, {
          albumName: 'Trips',
          kind: AlbumKind.Collection,
        });
        const underCollection = await apiPost('/albums', alice, {
          albumName: 'Disneyland 2024',
          parentId: collection.id,
        });
        expect(underCollection.status).toBe(201);
        expect(underCollection.body).toEqual(
          expect.objectContaining({ albumName: 'Disneyland 2024', kind: AlbumKind.Album, parentId: collection.id }),
        );

        const plainParent = await utils.createAlbum(alice.accessToken, { albumName: 'Roadtrips' });
        const underPlain = await apiPost('/albums', alice, {
          albumName: 'Route 66',
          parentId: plainParent.id,
        });
        expect(underPlain.status).toBe(201);
        expect(underPlain.body).toMatchObject({ albumName: 'Route 66', parentId: plainParent.id });
      });

      it('counts descendants of a collection', async () => {
        const parent = await utils.createAlbum(alice.accessToken, {
          albumName: 'CountRoot',
          kind: AlbumKind.Collection,
        });
        await utils.createAlbum(alice.accessToken, { albumName: 'Leaf 1', parentId: parent.id });
        await utils.createAlbum(alice.accessToken, { albumName: 'Leaf 2', parentId: parent.id });

        const res = await apiGet(`/albums/${parent.id}/descendant-count`, alice);
        expect(res.status).toBe(200);
        expect(res.body).toEqual({ count: 2 });
      });

      it('reparents albums to root and nests collections inside collections (FL-622)', async () => {
        const outer = await utils.createAlbum(alice.accessToken, { albumName: 'Outer', kind: AlbumKind.Collection });
        const child = await utils.createAlbum(alice.accessToken, { albumName: 'Child', parentId: outer.id });

        const detached = await apiPatch(`/albums/${child.id}`, alice, { parentId: null });
        expect(detached.status).toBe(200);
        expect(detached.body.parentId).toBeNull();

        const inner = await utils.createAlbum(alice.accessToken, { albumName: 'Inner', kind: AlbumKind.Collection });
        const nested = await apiPatch(`/albums/${inner.id}`, alice, { parentId: outer.id });
        expect(nested.status).toBe(200);
        expect(nested.body).toMatchObject({ id: inner.id, parentId: outer.id });
      });

      it('rejects self-parenting and parenting under another user collection', async () => {
        const own = await utils.createAlbum(alice.accessToken, { albumName: 'OwnNode' });
        const bobCollection = await utils.createAlbum(bob.accessToken, {
          albumName: 'BobShelf',
          kind: AlbumKind.Collection,
        });

        const selfRes = await apiPatch(`/albums/${own.id}`, alice, { parentId: own.id });
        expect(selfRes.status).toBe(400);

        const foreignRes = await apiPatch(`/albums/${own.id}`, alice, { parentId: bobCollection.id });
        expect(foreignRes.status).toBe(400);
      });

      it('keeps child albums at root when their parent collection is deleted', async () => {
        const parent = await utils.createAlbum(alice.accessToken, {
          albumName: 'DropShelf',
          kind: AlbumKind.Collection,
        });
        const firstChild = await utils.createAlbum(alice.accessToken, { albumName: 'StayA', parentId: parent.id });
        const secondChild = await utils.createAlbum(alice.accessToken, { albumName: 'StayB', parentId: parent.id });

        const delRes = await apiDelete(`/albums/${parent.id}`, alice);
        expect(delRes.status).toBe(204);

        const missingRes = await apiGet(`/albums/${parent.id}`, alice);
        expect(missingRes.status).toBe(400);

        for (const childId of [firstChild.id, secondChild.id]) {
          const check = await apiGet(`/albums/${childId}`, alice);
          expect(check.status).toBe(200);
          expect(check.body.parentId).toBeNull();
        }
      });

      it('exposes an album shared from a private collection at member root without leaking the collection (FL-52)', async () => {
        const privateShelf = await utils.createAlbum(alice.accessToken, {
          albumName: 'HiddenShelfName',
          kind: AlbumKind.Collection,
        });
        const sharedChild = await utils.createAlbum(alice.accessToken, {
          albumName: 'SharedOutLeaf',
          parentId: privateShelf.id,
          albumUsers: [{ userId: bob.userId, role: AlbumUserRole.Viewer }],
        });

        const memberTree = await apiGet('/albums/tree', bob);
        expect(memberTree.status).toBe(200);

        const rootEntry = memberTree.body.albums.find(({ id }: { id: string }) => id === sharedChild.id);
        expect(rootEntry).toBeDefined();
        expect(rootEntry.parentId).toBeNull();
        expect(
          memberTree.body.collections.some(({ albums }: { albums: { id: string }[] }) =>
            albums.some(({ id }) => id === sharedChild.id),
          ),
        ).toBe(false);

        const rawJson = JSON.stringify(memberTree.body);
        expect(rawJson).not.toContain(privateShelf.id);
        expect(rawJson).not.toContain('HiddenShelfName');

        const ownerTree = await apiGet('/albums/tree', alice);
        const ownerNode = ownerTree.body.collections.find(
          ({ collection }: { collection: { id: string } }) => collection.id === privateShelf.id,
        );
        expect(ownerNode.albums.map(({ id }: { id: string }) => id)).toContain(sharedChild.id);
      });

      it('persists custom collection ordering and rejects stale ordering payloads (FL-52)', async () => {
        const shelf = await utils.createAlbum(alice.accessToken, {
          albumName: 'OrderedShelf',
          kind: AlbumKind.Collection,
        });
        const itemA = await utils.createAlbum(alice.accessToken, { albumName: 'ItemA', parentId: shelf.id });
        const itemB = await utils.createAlbum(alice.accessToken, { albumName: 'ItemB', parentId: shelf.id });

        const orderRes = await apiPut('/albums/order', alice, { parentId: shelf.id, albumIds: [itemB.id, itemA.id] });
        expect(orderRes.status).toBe(204);

        const treeRes = await apiGet('/albums/tree', alice);
        const shelfNode = treeRes.body.collections.find(
          ({ collection }: { collection: { id: string } }) => collection.id === shelf.id,
        );
        expect(shelfNode.albums.map(({ id }: { id: string }) => id)).toEqual([itemB.id, itemA.id]);

        await apiPut(`/albums/${itemA.id}/collection`, alice, { collectionId: null });
        const staleOrder = await apiPut('/albums/order', alice, { parentId: shelf.id, albumIds: [itemA.id, itemB.id] });
        expect(staleOrder.status).toBe(409);
      });

      it('detects concurrent moves via expectedParentId conflict check (FL-52)', async () => {
        const destOne = await utils.createAlbum(alice.accessToken, {
          albumName: 'DestOne',
          kind: AlbumKind.Collection,
        });
        const destTwo = await utils.createAlbum(alice.accessToken, {
          albumName: 'DestTwo',
          kind: AlbumKind.Collection,
        });
        const target = await utils.createAlbum(alice.accessToken, { albumName: 'MovableAlbum' });

        const firstMove = await apiPut(`/albums/${target.id}/collection`, alice, {
          collectionId: destOne.id,
          expectedParentId: null,
        });
        expect(firstMove.status).toBe(200);

        const conflictMove = await apiPut(`/albums/${target.id}/collection`, alice, {
          collectionId: destTwo.id,
          expectedParentId: null,
        });
        expect(conflictMove.status).toBe(409);

        const reloaded = await apiGet(`/albums/${target.id}`, alice);
        expect(reloaded.body.parentId).toBe(destOne.id);
      });
    });

    it('forbids editors from moving an album between collections (FL-83 AL-9)', async () => {
      const bobShelf = await utils.createAlbum(bob.accessToken, {
        albumName: 'EditorShelf',
        kind: AlbumKind.Collection,
      });
      const expectedMsg =
        'Only the album owner can move it. Editors can change what is in the album, but not where it is kept.';

      const moveRes = await apiPut(`/albums/${aliceEditorAlbum.id}/collection`, bob, { collectionId: bobShelf.id });
      expect(moveRes.status).toBe(403);
      expect(moveRes.body).toEqual(expect.objectContaining({ message: expectedMsg }));

      const patchRes = await apiPatch(`/albums/${aliceEditorAlbum.id}`, bob, { parentId: bobShelf.id });
      expect(patchRes.status).toBe(403);
      expect(patchRes.body).toEqual(expect.objectContaining({ message: expectedMsg }));

      const current = await apiGet(`/albums/${aliceEditorAlbum.id}`, alice);
      expect(current.body.parentId).toBeNull();
    });

    it('blocks viewer updates and permits editor updates', async () => {
      const viewerRes = await apiPatch(`/albums/${aliceViewerAlbum.id}`, bob, { albumName: 'Blocked rename' });
      expect(viewerRes.status).toBe(400);
      expect(viewerRes.body).toEqual(errorDto.badRequest('Not found or no album.update access'));

      const editorRes = await apiPatch(`/albums/${aliceEditorAlbum.id}`, bob, { albumName: 'Editor rename' });
      expect(editorRes.status).toBe(200);
      expect(editorRes.body).toEqual(expect.objectContaining({ id: aliceEditorAlbum.id, albumName: 'Editor rename' }));
    });
  });

  describe('removing assets (DELETE /albums/:id/assets)', () => {
    it('enforces ownership and editor rules when removing assets', async () => {
      const ownerRemovesForeign = await apiDelete(`/albums/${bobCollabAlbum.id}/assets`, bob, {
        ids: [aliceFavAsset.id],
      });
      expect(ownerRemovesForeign.status).toBe(200);
      expect(ownerRemovesForeign.body).toEqual([expect.objectContaining({ id: aliceFavAsset.id, success: true })]);

      const editorRemovesForeign = await apiDelete(`/albums/${aliceEditorAlbum.id}/assets`, bob, {
        ids: [aliceFavAsset.id],
      });
      expect(editorRemovesForeign.status).toBe(200);
      expect(editorRemovesForeign.body).toEqual([
        expect.objectContaining({ id: aliceFavAsset.id, success: false, error: 'no_permission' }),
      ]);

      const ownerRemovesOwn = await apiDelete(`/albums/${aliceEditorAlbum.id}/assets`, alice, {
        ids: [aliceFavAsset.id],
      });
      expect(ownerRemovesOwn.status).toBe(200);
      expect(ownerRemovesOwn.body).toEqual([expect.objectContaining({ id: aliceFavAsset.id, success: true })]);

      const editorRemovesOwn = await apiDelete(`/albums/${bobCollabAlbum.id}/assets`, alice, {
        ids: [aliceExtraAsset.id],
      });
      expect(editorRemovesOwn.status).toBe(200);
      expect(editorRemovesOwn.body).toEqual([expect.objectContaining({ id: aliceExtraAsset.id, success: true })]);
    });

    it('forbids viewers from removing assets and deduplicates repeated ids', async () => {
      const viewerRes = await apiDelete(`/albums/${aliceViewerAlbum.id}/assets`, bob, { ids: [aliceFavAsset.id] });
      expect(viewerRes.status).toBe(400);
      expect(viewerRes.body).toEqual(errorDto.badRequest('Not found or no albumAsset.delete access'));

      const dupRes = await apiDelete(`/albums/${aliceLinkAlbum.id}/assets`, alice, {
        ids: [aliceFavAsset.id, aliceFavAsset.id],
      });
      expect(dupRes.status).toBe(200);
      expect(dupRes.body).toEqual([
        expect.objectContaining({ id: aliceFavAsset.id, success: true }),
        expect.objectContaining({ id: aliceFavAsset.id, success: false, error: 'not_found' }),
      ]);
    });
  });

  describe('managing album members (PUT /albums/:id/users)', () => {
    let targetAlbum: AlbumResponseDto;

    beforeEach(async () => {
      targetAlbum = await utils.createAlbum(alice.accessToken, { albumName: 'MemberMgmtAlbum' });
    });

    it('adds a new member to an owned album', async () => {
      const res = await apiPut(`/albums/${targetAlbum.id}/users`, alice, {
        albumUsers: [{ userId: bob.userId, role: AlbumUserRole.Editor }],
      });
      expect(res.status).toBe(200);
      expect(res.body).toEqual(
        expect.objectContaining({
          albumUsers: expect.arrayContaining([
            expect.objectContaining({ user: expect.objectContaining({ id: bob.userId }) }),
          ]),
        }),
      );
    });

    it('ignores attempts to re-add the owner or an existing member', async () => {
      const selfAdd = await apiPut(`/albums/${targetAlbum.id}/users`, alice, {
        albumUsers: [{ userId: alice.userId, role: AlbumUserRole.Editor }],
      });
      expect(selfAdd.status).toBe(200);
      expect(selfAdd.body.albumUsers).toHaveLength(1);

      await apiPut(`/albums/${targetAlbum.id}/users`, alice, {
        albumUsers: [{ userId: bob.userId, role: AlbumUserRole.Editor }],
      });
      const dupAdd = await apiPut(`/albums/${targetAlbum.id}/users`, alice, {
        albumUsers: [{ userId: bob.userId, role: AlbumUserRole.Editor }],
      });
      expect(dupAdd.status).toBe(200);
      expect(dupAdd.body.albumUsers).toHaveLength(2);
    });
  });

  describe('member role changes and sharing permissions (PUT /albums/:id/user/:userId)', () => {
    it('lets the owner promote a viewer to editor', async () => {
      const album = await utils.createAlbum(alice.accessToken, {
        albumName: 'RolePromoteAlbum',
        albumUsers: [{ userId: bob.userId, role: AlbumUserRole.Viewer }],
      });
      expect(album.albumUsers[1].role).toBe(AlbumUserRole.Viewer);

      const updateRes = await apiPut(`/albums/${album.id}/user/${bob.userId}`, alice, { role: AlbumUserRole.Editor });
      expect(updateRes.status).toBe(204);

      const fetched = await apiGet(`/albums/${album.id}`, alice);
      expect(fetched.body).toEqual(
        expect.objectContaining({
          albumUsers: [
            expect.objectContaining({ role: AlbumUserRole.Owner }),
            expect.objectContaining({ role: AlbumUserRole.Editor }),
          ],
        }),
      );
    });

    it('rejects role changes attempted by viewers or editors (FL-1767)', async () => {
      const viewerAlbum = await utils.createAlbum(alice.accessToken, {
        albumName: 'ViewerRoleCheck',
        albumUsers: [{ userId: bob.userId, role: AlbumUserRole.Viewer }],
      });
      const viewerAttempt = await apiPut(`/albums/${viewerAlbum.id}/user/${bob.userId}`, bob, {
        role: AlbumUserRole.Editor,
      });
      expect(viewerAttempt.status).toBe(400);
      expect(viewerAttempt.body).toEqual(errorDto.badRequest('Not found or no album.share access'));

      const editorAlbum = await utils.createAlbum(alice.accessToken, {
        albumName: 'EditorRoleCheck',
        albumUsers: [{ userId: bob.userId, role: AlbumUserRole.Editor }],
      });
      expect(editorAlbum.albumUsers[1].role).toBe(AlbumUserRole.Editor);
      const editorAttempt = await apiPut(`/albums/${editorAlbum.id}/user/${alice.userId}`, bob, {
        role: AlbumUserRole.Editor,
      });
      expect(editorAttempt.status).toBe(400);
      expect(editorAttempt.body).toEqual(errorDto.badRequest('Not found or no album.share access'));
    });

    it('restricts invites, removals, and shared links to owners while allowing editors to leave (FL-1767)', async () => {
      const album = await utils.createAlbum(alice.accessToken, {
        albumName: 'EditorBoundaryAlbum',
        albumUsers: [
          { userId: bob.userId, role: AlbumUserRole.Editor },
          { userId: dana.userId, role: AlbumUserRole.Viewer },
        ],
      });

      const invite = await apiPut(`/albums/${album.id}/users`, bob, {
        albumUsers: [{ userId: admin.userId, role: AlbumUserRole.Viewer }],
      });
      expect(invite.status).toBe(400);

      const kick = await apiDelete(`/albums/${album.id}/user/${dana.userId}`, bob);
      expect(kick.status).toBe(400);

      const link = await apiPost('/shared-links', bob, { type: SharedLinkType.Album, albumId: album.id });
      expect(link.status).toBe(400);

      const leave = await apiDelete(`/albums/${album.id}/user/me`, bob);
      expect(leave.status).toBe(204);
    });
  });

  describe('ownership transfer (POST /albums/:id/transfer)', () => {
    it('blocks viewers and editors from transferring ownership', async () => {
      const viewerAlbum = await utils.createAlbum(alice.accessToken, {
        albumName: 'TransferViewer',
        albumUsers: [{ userId: bob.userId, role: AlbumUserRole.Viewer }],
      });
      const viewerRes = await apiPost(`/albums/${viewerAlbum.id}/transfer`, bob, { userId: bob.userId });
      expect(viewerRes.status).toBe(403);
      expect(viewerRes.body).toEqual(errorDto.forbidden('Only the album owner can hand it to someone else'));

      const editorAlbum = await utils.createAlbum(alice.accessToken, {
        albumName: 'TransferEditor',
        albumUsers: [{ userId: bob.userId, role: AlbumUserRole.Editor }],
      });
      const editorRes = await apiPost(`/albums/${editorAlbum.id}/transfer`, bob, { userId: bob.userId });
      expect(editorRes.status).toBe(403);
    });

    it('transfers ownership from the owner to an existing member', async () => {
      const album = await utils.createAlbum(alice.accessToken, {
        albumName: 'TransferSuccess',
        albumUsers: [{ userId: bob.userId, role: AlbumUserRole.Viewer }],
      });

      const res = await apiPost(`/albums/${album.id}/transfer`, alice, { userId: bob.userId });
      expect(res.status).toBe(204);

      const updated = await apiGet(`/albums/${album.id}`, bob);
      expect(updated.body.albumUsers).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ role: AlbumUserRole.Owner, user: expect.objectContaining({ id: bob.userId }) }),
          expect.objectContaining({ role: AlbumUserRole.Editor, user: expect.objectContaining({ id: alice.userId }) }),
        ]),
      );
    });
  });

  describe('moving assets between albums (POST /albums/:id/assets/move)', () => {
    it('moves an asset across albums while keeping the asset untrashed', async () => {
      const asset = await utils.createAsset(alice.accessToken);
      const [origin, destination] = await Promise.all([
        utils.createAlbum(alice.accessToken, { albumName: 'MoveOrigin', assetIds: [asset.id] }),
        utils.createAlbum(alice.accessToken, { albumName: 'MoveDest' }),
      ]);

      const moveRes = await apiPost(`/albums/${origin.id}/assets/move`, alice, {
        targetAlbumId: destination.id,
        assetIds: [asset.id],
      });
      expect(moveRes.status).toBe(200);
      expect(moveRes.body).toEqual([{ id: asset.id, success: true }]);

      const [originAfter, destAfter, assetRes] = await Promise.all([
        getAlbumInfo({ id: origin.id }, { headers: asBearerAuth(alice.accessToken) }),
        getAlbumInfo({ id: destination.id }, { headers: asBearerAuth(alice.accessToken) }),
        apiGet(`/assets/${asset.id}`, alice),
      ]);
      expect(originAfter.assetCount).toBe(0);
      expect(destAfter.assetCount).toBe(1);
      expect(assetRes.body.isTrashed).toBe(false);
    });

    it('rejects moving assets into the same album', async () => {
      const solo = await utils.createAlbum(alice.accessToken, { albumName: 'SameDest' });
      const res = await apiPost(`/albums/${solo.id}/assets/move`, alice, {
        targetAlbumId: solo.id,
        assetIds: [aliceFavAsset.id],
      });
      expect(res.status).toBe(400);
    });
  });
});
