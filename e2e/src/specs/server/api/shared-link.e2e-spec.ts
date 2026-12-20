import type { AlbumResponseDto, AssetMediaResponseDto, LoginResponseDto, SharedLinkResponseDto } from '@frameleaf/sdk';
import { createAlbum, deleteUserAdmin, SharedLinkType } from '@frameleaf/sdk';
import { withApiAssetReadiness } from 'src/api-asset-readiness.js';
import { createUserDto, uuidDto } from 'src/fixtures.js';
import { makeRandomImage } from 'src/generators.js';
import { errorDto } from 'src/responses.js';
import { app, asBearerAuth, baseUrl, shareUrl, utils } from 'src/utils.js';
import request from 'supertest';
import { beforeAll, describe, expect, it } from 'vitest';

const authOf = (account: LoginResponseDto) => ({ Authorization: `Bearer ${account.accessToken}` });

const postGuestUpload = (shareKey: string) =>
  request(app)
    .post('/assets')
    .query({ key: shareKey })
    .attach('assetData', makeRandomImage(), 'guest.png')
    .field('fileCreatedAt', new Date().toISOString())
    .field('fileModifiedAt', new Date().toISOString());

/** FL-788: fetch HTTP status for a shared link's direct image endpoint. */
const directImageStatus = async (link: SharedLinkResponseDto) => {
  expect(link.directUrl).toBeTruthy();
  const res = await request(baseUrl).get(new URL(link.directUrl!, baseUrl).pathname);
  return res.status;
};

describe('Shared link API (/shared-links)', () => {
  let adminAccount: LoginResponseDto;
  let ownerAccount: LoginResponseDto;
  let deletedOwner: LoginResponseDto;
  let primaryAsset: AssetMediaResponseDto;
  let secondaryAsset: AssetMediaResponseDto;
  let ownerAlbum: AlbumResponseDto;
  let removedOwnerAlbum: AlbumResponseDto;

  let deletedOwnerLink: SharedLinkResponseDto;
  let albumLink: SharedLinkResponseDto;
  let individualLink: SharedLinkResponseDto;
  let passwordLink: SharedLinkResponseDto;
  let metadataLink: SharedLinkResponseDto;
  let redactedLink: SharedLinkResponseDto;

  const expectAlbumLinkShape = (body: unknown) =>
    expect(body).toEqual(
      expect.objectContaining({
        album: expect.objectContaining({ id: ownerAlbum.id }),
        userId: ownerAccount.userId,
        type: SharedLinkType.Album,
      }),
    );

  beforeAll(async () => {
    await utils.resetDatabase();
    adminAccount = await utils.adminSetup();

    [ownerAccount, deletedOwner] = await Promise.all([
      utils.userSetup(adminAccount.accessToken, createUserDto.user1),
      utils.userSetup(adminAccount.accessToken, createUserDto.user2),
    ]);

    [primaryAsset, secondaryAsset] = await Promise.all([
      utils.createAsset(ownerAccount.accessToken),
      utils.createAsset(ownerAccount.accessToken),
    ]);

    [ownerAlbum, removedOwnerAlbum] = await Promise.all([
      createAlbum({ createAlbumDto: { albumName: 'album' } }, { headers: asBearerAuth(ownerAccount.accessToken) }),
      createAlbum(
        { createAlbumDto: { albumName: 'deleted album' } },
        { headers: asBearerAuth(deletedOwner.accessToken) },
      ),
    ]);

    const albumType = SharedLinkType.Album;
    const individualType = SharedLinkType.Individual;

    [deletedOwnerLink, albumLink, individualLink, passwordLink, metadataLink, redactedLink] = await Promise.all([
      utils.createSharedLink(deletedOwner.accessToken, { type: albumType, albumId: removedOwnerAlbum.id }),
      utils.createSharedLink(ownerAccount.accessToken, { type: albumType, albumId: ownerAlbum.id }),
      utils.createSharedLink(ownerAccount.accessToken, { type: individualType, assetIds: [primaryAsset.id] }),
      utils.createSharedLink(ownerAccount.accessToken, { type: albumType, albumId: ownerAlbum.id, password: 'foo' }),
      utils.createSharedLink(ownerAccount.accessToken, {
        type: individualType,
        assetIds: [primaryAsset.id],
        showMetadata: true,
        slug: 'metadata-slug',
      }),
      utils.createSharedLink(ownerAccount.accessToken, {
        type: individualType,
        assetIds: [primaryAsset.id],
        showMetadata: false,
      }),
    ]);

    await deleteUserAdmin(
      { id: deletedOwner.userId, userAdminDeleteDto: {} },
      { headers: asBearerAuth(adminAccount.accessToken) },
    );
  });

  describe('HTML share previews (/share/:key and /s/:slug)', () => {
    it.each([
      { label: 'shared asset link with metadata', getKey: () => metadataLink.key, count: 1 },
      { label: 'empty album link', getKey: () => albumLink.key, count: 0 },
      { label: 'individual asset link', getKey: () => individualLink.key, count: 1 },
    ])('renders meta description asset count for $label', async ({ getKey, count }) => {
      const res = await request(shareUrl).get(`/${getKey()}`);
      expect(res.status).toBe(200);
      expect(res.header['content-type']).toContain('text/html');
      expect(res.text).toContain(`<meta name="description" content="${count} shared photos &amp; videos" />`);
    });

    it('renders fqdn og:image when Host is present and omits it when Host is blank (FL-190)', async () => {
      const withHost = await request(shareUrl).get(`/${individualLink.key}`);
      expect(withHost.status).toBe(200);
      expect(withHost.header['content-type']).toContain('text/html');
      expect(withHost.text).toContain('<meta property="og:image" content="http://127.0.0.1:2285');

      const withoutHost = await request(shareUrl).get(`/${individualLink.key}`).set('Host', '');
      expect(withoutHost.status).toBe(200);
      expect(withoutHost.header['content-type']).toContain('text/html');
      expect(withoutHost.text).not.toContain('og:image');
      expect(withoutHost.text).not.toContain('immich.app');
    });

    it('returns 404 HTML without OpenGraph tags for invalid keys and resolves custom slugs', async () => {
      const missing = await request(shareUrl).get('/invalid-key');
      expect(missing.status).toBe(404);
      expect(missing.header['content-type']).toContain('text/html');
      for (const ogKey of ['og:type', 'og:title', 'og:description', 'og:image']) {
        expect(missing.text).not.toContain(ogKey);
      }

      const bySlug = await request(baseUrl).get(`/s/${metadataLink.slug}`);
      expect(bySlug.status).toBe(200);
      expect(bySlug.header['content-type']).toContain('text/html');
      expect(bySlug.text).toContain('<meta name="description" content="1 shared photos &amp; videos" />');
    });
  });

  describe('listing shared links (GET /shared-links)', () => {
    it('returns owner links, supports albumId filtering, and isolates other users', async () => {
      const allOwner = await request(app).get('/shared-links').set(authOf(ownerAccount));
      expect(allOwner.status).toBe(200);
      expect(allOwner.body).toHaveLength(5);
      expect(allOwner.body).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ id: albumLink.id }),
          expect.objectContaining({
            id: individualLink.id,
            assets: expect.arrayContaining([expect.objectContaining({ id: primaryAsset.id })]),
          }),
          expect.objectContaining({ id: passwordLink.id }),
          expect.objectContaining({ id: metadataLink.id }),
          expect.objectContaining({ id: redactedLink.id }),
        ]),
      );

      const byAlbum = await request(app).get(`/shared-links?albumId=${ownerAlbum.id}`).set(authOf(ownerAccount));
      expect(byAlbum.status).toBe(200);
      expect(byAlbum.body).toHaveLength(2);
      expect(byAlbum.body).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ id: albumLink.id }),
          expect.objectContaining({ id: passwordLink.id }),
        ]),
      );

      const missingAlbum = await request(app)
        .get(`/shared-links?albumId=${uuidDto.notFound}`)
        .set(authOf(ownerAccount));
      expect(missingAlbum.status).toBe(200);
      expect(missingAlbum.body).toHaveLength(0);

      const adminList = await request(app).get('/shared-links').set(authOf(adminAccount));
      expect(adminList.status).toBe(200);
      expect(adminList.body).toEqual([]);
    });
  });

  describe('resolving active share context (GET /shared-links/me)', () => {
    it('returns details for a valid album link and rejects unknown or soft-deleted keys', async () => {
      const valid = await request(app).get('/shared-links/me').query({ key: albumLink.key });
      expect(valid.status).toBe(200);
      expectAlbumLinkShape(valid.body);

      for (const badKey of [`${albumLink.key}foo`, deletedOwnerLink.key]) {
        const res = await request(app).get('/shared-links/me').query({ key: badKey });
        expect(res.status).toBe(401);
        expect(res.body).toEqual(errorDto.unauthorized('Invalid share key'));
      }
    });

    it('tags expired links with reason=expired without exposing link details', async () => {
      const expiring = await utils.createSharedLink(ownerAccount.accessToken, {
        type: SharedLinkType.Album,
        albumId: ownerAlbum.id,
      });
      const db = await utils.connectDatabase();
      await db.query(`UPDATE shared_link SET "expiresAt" = now() - interval '1 day' WHERE id = $1`, [expiring.id]);

      const res = await request(app).get('/shared-links/me').query({ key: expiring.key });
      expect(res.status).toBe(401);
      expect(res.body).toEqual({ ...errorDto.unauthorized('Invalid share key'), reason: 'expired' });
    });

    it('enforces password login and issues frameleaf_shared_link_token cookie', async () => {
      const unauth = await request(app).get('/shared-links/me').query({ key: passwordLink.key });
      expect(unauth.status).toBe(401);
      expect(unauth.body).toEqual(errorDto.unauthorized('Password required'));

      const loginRes = await request(app)
        .post('/shared-links/login')
        .query({ key: passwordLink.key })
        .send({ password: 'foo' });
      expect(loginRes.status).toBe(201);

      const cookies = loginRes.get('Set-Cookie') ?? [];
      expect(cookies).toHaveLength(1);
      expect(cookies[0]).toContain('frameleaf_shared_link_token');

      const authed = await request(app).get('/shared-links/me').query({ key: passwordLink.key }).set('Cookie', cookies);
      expect(authed.status).toBe(200);
      expectAlbumLinkShape(authed.body);
    });

    it('exposes individual link assets and strips metadata when showMetadata=false', async () => {
      const withMeta = await request(app).get('/shared-links/me').query({ key: metadataLink.key });
      expect(withMeta.status).toBe(200);
      expect(withMeta.body.assets).toHaveLength(1);
      expect(withMeta.body.album).toBeUndefined();

      const withoutMeta = await request(app).get('/shared-links/me').query({ key: redactedLink.key });
      expect(withoutMeta.status).toBe(200);
      expect(withoutMeta.body.assets).toHaveLength(1);
      expect(withoutMeta.body.album).toBeUndefined();

      const [asset] = withoutMeta.body.assets;
      for (const field of ['exifInfo', 'fileCreatedAt', 'originalFileName', 'originalPath']) {
        expect(asset).not.toHaveProperty(field);
      }
    });
  });

  describe('link CRUD and asset membership', () => {
    it('gets a link by id for its owner and refuses other users', async () => {
      const own = await request(app).get(`/shared-links/${albumLink.id}`).set(authOf(ownerAccount));
      expect(own.status).toBe(200);
      expectAlbumLinkShape(own.body);

      const foreign = await request(app).get(`/shared-links/${albumLink.id}`).set(authOf(adminAccount));
      expect(foreign.status).toBe(400);
      expect(foreign.body).toEqual(expect.objectContaining({ message: 'Shared link not found' }));
    });

    it('validates asset ownership on create and accepts album links with omitted or empty assetIds', async () => {
      const missingAsset = await request(app)
        .post('/shared-links')
        .set(authOf(ownerAccount))
        .send({ type: SharedLinkType.Individual, assetIds: [uuidDto.notFound] });
      expect(missingAsset.status).toBe(400);
      expect(missingAsset.body).toEqual(expect.objectContaining({ message: 'Not found or no asset.share access' }));

      for (const payload of [
        { type: SharedLinkType.Album, albumId: ownerAlbum.id },
        { type: SharedLinkType.Album, albumId: ownerAlbum.id, assetIds: [] },
      ]) {
        const res = await request(app).post('/shared-links').set(authOf(ownerAccount)).send(payload);
        expect(res.status).toBe(201);
        expect(res.body).toEqual(expect.objectContaining({ type: SharedLinkType.Album, userId: ownerAccount.userId }));
      }
    });

    it('updates description on PATCH and rejects unknown ids', async () => {
      const missing = await request(app)
        .patch(`/shared-links/${uuidDto.notFound}`)
        .set(authOf(ownerAccount))
        .send({ description: 'foo' });
      expect(missing.status).toBe(400);
      expect(missing.body).toEqual(errorDto.badRequest());

      const updated = await request(app)
        .patch(`/shared-links/${albumLink.id}`)
        .set(authOf(ownerAccount))
        .send({ description: 'foo' });
      expect(updated.status).toBe(200);
      expect(updated.body).toEqual(
        expect.objectContaining({
          type: SharedLinkType.Album,
          userId: ownerAccount.userId,
          description: 'foo',
        }),
      );
    });

    it('adds and removes assets only on individual links', async () => {
      const putAlbum = await request(app)
        .put(`/shared-links/${albumLink.id}/assets`)
        .set(authOf(ownerAccount))
        .send({ assetIds: [secondaryAsset.id] });
      expect(putAlbum.status).toBe(400);
      expect(putAlbum.body).toEqual(errorDto.badRequest('Invalid shared link type'));

      const putIndividual = await request(app)
        .put(`/shared-links/${individualLink.id}/assets`)
        .set(authOf(ownerAccount))
        .send({ assetIds: [secondaryAsset.id] });
      expect(putIndividual.status).toBe(200);
      expect(putIndividual.body).toEqual([{ assetId: secondaryAsset.id, success: true }]);

      const delAlbum = await request(app)
        .delete(`/shared-links/${albumLink.id}/assets`)
        .set(authOf(ownerAccount))
        .send({ assetIds: [secondaryAsset.id] });
      expect(delAlbum.status).toBe(400);
      expect(delAlbum.body).toEqual(errorDto.badRequest('Invalid shared link type'));

      const delIndividual = await request(app)
        .delete(`/shared-links/${individualLink.id}/assets`)
        .set(authOf(ownerAccount))
        .send({ assetIds: [secondaryAsset.id] });
      expect(delIndividual.status).toBe(200);
      expect(delIndividual.body).toEqual([{ assetId: secondaryAsset.id, success: true }]);
    });
  });

  // FL-56: server-side enforcement of download, upload, scope, and revocation flags
  describe('permission boundaries (FL-56)', () => {
    let sharedAsset: AssetMediaResponseDto;
    let privateAsset: AssetMediaResponseDto;
    let guestAlbum: AlbumResponseDto;
    let privateAlbum: AlbumResponseDto;
    let viewOnlyLink: SharedLinkResponseDto;
    let downloadOnlyLink: SharedLinkResponseDto;
    let uploadEnabledLink: SharedLinkResponseDto;

    beforeAll(
      withApiAssetReadiness(10_000, async (signal) => {
        [sharedAsset, privateAsset] = await Promise.all([
          utils.createAsset(ownerAccount.accessToken, undefined, { signal }),
          utils.createAsset(ownerAccount.accessToken, undefined, { signal }),
        ]);
        await utils.waitForAssetReady(adminAccount.accessToken, sharedAsset.id, {
          headers: asBearerAuth(ownerAccount.accessToken),
          signal,
        });

        [guestAlbum, privateAlbum] = await Promise.all([
          createAlbum(
            { createAlbumDto: { albumName: 'guest album', assetIds: [sharedAsset.id] } },
            { headers: asBearerAuth(ownerAccount.accessToken) },
          ),
          createAlbum(
            { createAlbumDto: { albumName: 'private album', assetIds: [privateAsset.id] } },
            { headers: asBearerAuth(ownerAccount.accessToken) },
          ),
        ]);

        const base = { type: SharedLinkType.Album, albumId: guestAlbum.id };
        [viewOnlyLink, downloadOnlyLink, uploadEnabledLink] = await Promise.all([
          utils.createSharedLink(ownerAccount.accessToken, { ...base, allowDownload: false, allowUpload: false }),
          utils.createSharedLink(ownerAccount.accessToken, { ...base, allowDownload: true, allowUpload: false }),
          utils.createSharedLink(ownerAccount.accessToken, { ...base, allowDownload: true, allowUpload: true }),
        ]);
      }),
      15_000,
    );

    it('blocks original and archive downloads while serving thumbnails when allowDownload=false', async () => {
      const [orig, thumb, info, archive] = await Promise.all([
        request(app).get(`/assets/${sharedAsset.id}/original`).query({ key: viewOnlyLink.key }),
        request(app).get(`/assets/${sharedAsset.id}/thumbnail`).query({ key: viewOnlyLink.key }),
        request(app).post('/download/info').query({ key: viewOnlyLink.key }).send({ albumId: guestAlbum.id }),
        request(app)
          .post('/download/archive')
          .query({ key: viewOnlyLink.key })
          .send({ assetIds: [sharedAsset.id] }),
      ]);
      expect(orig.status).toBe(404);
      expect(thumb.status).toBe(200);
      expect(info.status).toBe(400);
      expect(archive.status).toBe(400);
    });

    it('allows originals only for shared items and rejects uploads when allowUpload=false', async () => {
      const [inScope, outOfScope, uploadRes] = await Promise.all([
        request(app).get(`/assets/${sharedAsset.id}/original`).query({ key: downloadOnlyLink.key }),
        request(app).get(`/assets/${privateAsset.id}/original`).query({ key: downloadOnlyLink.key }),
        postGuestUpload(downloadOnlyLink.key),
      ]);
      expect(inScope.status).toBe(200);
      expect(outOfScope.status).toBe(404);
      expect(uploadRes.status).toBe(401);
    });

    it('scopes guest uploads to the shared album and isolates unrelated albums/assets', async () => {
      const uploadRes = await postGuestUpload(uploadEnabledLink.key);
      expect(uploadRes.status).toBe(201);
      expect(uploadRes.body).toEqual(expect.objectContaining({ id: expect.any(String), status: 'created' }));

      const viaLink = await request(app).get(`/assets/${uploadRes.body.id}`).query({ key: uploadEnabledLink.key });
      expect(viaLink.status).toBe(200);

      const [guestState, privateState] = await Promise.all([
        request(app).get(`/albums/${guestAlbum.id}`).set(authOf(ownerAccount)),
        request(app).get(`/albums/${privateAlbum.id}`).set(authOf(ownerAccount)),
      ]);
      expect(guestState.body.assetCount).toBe(2);
      expect(privateState.body.assetCount).toBe(1);

      const [otherAlbumRead, otherAlbumWrite, otherAssetRead] = await Promise.all([
        request(app).get(`/albums/${privateAlbum.id}`).query({ key: uploadEnabledLink.key }),
        request(app)
          .put(`/albums/${privateAlbum.id}/assets`)
          .query({ key: uploadEnabledLink.key })
          .send({ ids: [sharedAsset.id] }),
        request(app).get(`/assets/${privateAsset.id}`).query({ key: uploadEnabledLink.key }),
      ]);
      expect(otherAlbumRead.status).toBe(400);
      expect(otherAlbumWrite.status).toBe(403);
      expect(otherAssetRead.status).toBe(400);
    });

    it('revokes all access immediately once a link is deleted', async () => {
      const temp = await utils.createSharedLink(ownerAccount.accessToken, {
        type: SharedLinkType.Album,
        albumId: guestAlbum.id,
        allowDownload: true,
        allowUpload: true,
      });
      await request(app).delete(`/shared-links/${temp.id}`).set(authOf(ownerAccount)).expect(204);

      const [meRes, origRes, uploadRes] = await Promise.all([
        request(app).get('/shared-links/me').query({ key: temp.key }),
        request(app).get(`/assets/${sharedAsset.id}/original`).query({ key: temp.key }),
        postGuestUpload(temp.key),
      ]);
      expect([meRes.status, origRes.status, uploadRes.status]).toEqual([401, 401, 401]);
    });
  });

  describe('deleting links (DELETE /shared-links/:id)', () => {
    it('rejects unknown ids and deletes an existing link', async () => {
      const bad = await request(app).delete(`/shared-links/${uuidDto.notFound}`).set(authOf(ownerAccount));
      expect(bad.status).toBe(400);
      expect(bad.body).toEqual(errorDto.badRequest());

      const ok = await request(app).delete(`/shared-links/${albumLink.id}`).set(authOf(ownerAccount));
      expect(ok.status).toBe(204);
    });
  });

  describe('direct single-photo links (FL-788)', () => {
    beforeAll(async () => {
      await utils.waitForQueueFinish(adminAccount.accessToken, 'thumbnailGeneration');
    });

    it('serves single-photo slug links inline with 1-hour public caching', async () => {
      const link = await utils.createSharedLink(ownerAccount.accessToken, {
        type: SharedLinkType.Individual,
        assetIds: [primaryAsset.id],
        showMetadata: true,
        slug: 'direct-image',
      });
      expect(link.directUrl).toMatch(/\/api\/shared-links\/direct\/s\/direct-image\.jpg$/);

      const res = await request(baseUrl).get(new URL(link.directUrl!, baseUrl).pathname);
      expect(res.status).toBe(200);
      expect(res.headers['content-type']).toMatch(/^image\//);
      expect(res.headers['cache-control']).toBe('public, max-age=3600');
      expect(res.headers['content-disposition']).toMatch(/^inline;/);
    });

    it('suspends direct serving while password-protected and after deletion', async () => {
      const link = await utils.createSharedLink(ownerAccount.accessToken, {
        type: SharedLinkType.Individual,
        assetIds: [primaryAsset.id],
        showMetadata: true,
      });
      await expect(directImageStatus(link)).resolves.toBe(200);

      await request(app)
        .patch(`/shared-links/${link.id}`)
        .set(authOf(ownerAccount))
        .send({ password: 'secret' })
        .expect(200);
      await expect(directImageStatus(link)).resolves.toBe(404);

      await request(app)
        .patch(`/shared-links/${link.id}`)
        .set(authOf(ownerAccount))
        .send({ password: null })
        .expect(200);
      await expect(directImageStatus(link)).resolves.toBe(200);

      await request(app).delete(`/shared-links/${link.id}`).set(authOf(ownerAccount));
      await expect(directImageStatus(link)).resolves.toBe(404);
    });

    it('omits directUrl and answers 404 for multi-item links or links with downloads disabled', async () => {
      const [multi, noDl] = await Promise.all([
        utils.createSharedLink(ownerAccount.accessToken, {
          type: SharedLinkType.Individual,
          assetIds: [primaryAsset.id, secondaryAsset.id],
          showMetadata: true,
        }),
        utils.createSharedLink(ownerAccount.accessToken, {
          type: SharedLinkType.Individual,
          assetIds: [primaryAsset.id],
          showMetadata: true,
          allowDownload: false,
        }),
      ]);

      for (const link of [multi, noDl]) {
        expect(link.directUrl).toBeNull();
        const directRes = await request(baseUrl).get(`/api/shared-links/direct/key/${link.key}.jpg`);
        expect(directRes.status).toBe(404);
      }
    });
  });
});
