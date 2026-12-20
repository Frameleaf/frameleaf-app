import {
  getAssetInfo,
  LibraryRemovalReviewDto,
  LibraryResponseDto,
  LoginResponseDto,
  searchAssets,
  updateConfig,
} from '@frameleaf/sdk';
import { randomUUID } from 'node:crypto';
import { cpSync, existsSync, symlinkSync } from 'node:fs';
import { Socket } from 'socket.io-client';
import { createUserDto } from 'src/fixtures.js';
import { ownedWait } from 'src/harness-context.js';
import { requestOnce } from 'src/harness-wait.js';
import { errorDto } from 'src/responses.js';
import { app, asBearerAuth, dockerExec, testAssetDir, testAssetDirInternal, utils } from 'src/utils.js';
import request from 'supertest';
import { utimes } from 'utimes';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

// FL-78: container media root that external libraries must never import or traverse.
const CONTAINER_MEDIA_ROOT = '/data';

const bearer = (session: LoginResponseDto) => ({ Authorization: `Bearer ${session.accessToken}` });

const expectCreateRejected = async (session: LoginResponseDto, ownerId: string, importPaths: string[]) => {
  const res = await request(app).post('/libraries').set(bearer(session)).send({ ownerId, importPaths });
  expect(res.status).toBe(400);
  return res.body;
};

const fetchRemovalReview = async (session: LoginResponseDto, libraryId: string) => {
  const res = await request(app).get(`/libraries/${libraryId}/removal`).set(bearer(session));
  expect(res.status).toBe(200);
  return res.body as LibraryRemovalReviewDto;
};

describe('/libraries API', () => {
  let adminSession: LoginResponseDto;
  let memberSession: LoginResponseDto;
  let socket: Socket;

  const scanAndLoadSingleAsset = async (libraryId: string, signal: AbortSignal, originalPath?: string) => {
    await utils.scan(adminSession.accessToken, libraryId, signal);
    const { assets } = await searchAssets(
      { metadataSearchDto: { libraryId, originalPath } },
      { headers: asBearerAuth(adminSession.accessToken), signal },
    );
    expect(assets.count).toBe(1);
    await utils.waitForAssetReady(adminSession.accessToken, assets.items[0].id, { signal });
    return getAssetInfo({ id: assets.items[0].id }, { headers: asBearerAuth(adminSession.accessToken), signal });
  };

  beforeAll(async () => {
    await utils.resetDatabase();
    adminSession = await utils.adminSetup();
    memberSession = await utils.userSetup(adminSession.accessToken, createUserDto.user1);
    await utils.resetAdminConfig(adminSession.accessToken);
    socket = await utils.connectWebsocket(adminSession.accessToken);
    utils.createImageFile(`${testAssetDir}/temp/directoryA/assetA.png`);
  });

  afterAll(() => {
    utils.disconnectWebsocket(socket);
    utils.resetTempFolder();
  });

  beforeEach(() => {
    utils.resetEvents();
  });

  describe('scanning external folders (POST /libraries/:id/scan)', () => {
    it('extracts metadata and generates thumbnails for newly scanned external files', async ({ signal }) => {
      const lib = await utils.createLibrary(adminSession.accessToken, {
        ownerId: adminSession.userId,
        importPaths: [`${testAssetDirInternal}/temp/directoryA`],
      });

      const record = await scanAndLoadSingleAsset(lib.id, signal, `${testAssetDirInternal}/temp/directoryA/assetA.png`);
      expect(record.exifInfo).not.toBeNull();
      expect(record.exifInfo?.dateTimeOriginal).not.toBeNull();
      expect(record.thumbhash).not.toBeNull();
    });

    it(
      'reimports an external file when its modification timestamp advances',
      { timeout: process.env.CI ? 270_000 : 70_000 },
      async ({ signal }) => {
        const relDir = `temp/reimport-${randomUUID()}`;
        const hostPath = `${testAssetDir}/${relDir}/asset.jpg`;
        utils.createImageFile(hostPath);

        try {
          const lib = await utils.createLibrary(adminSession.accessToken, {
            ownerId: adminSession.userId,
            importPaths: [`${testAssetDirInternal}/${relDir}`],
          });

          await utimes(hostPath, 447_775_200_000);
          await scanAndLoadSingleAsset(lib.id, signal);

          cpSync(`${testAssetDir}/albums/nature/tanners_ridge.jpg`, hostPath);
          await utimes(hostPath, 447_775_200_001);

          const updated = await scanAndLoadSingleAsset(lib.id, signal);
          expect(updated).toEqual(
            expect.objectContaining({
              originalFileName: 'asset.jpg',
              exifInfo: expect.objectContaining({ model: 'NIKON D750' }),
            }),
          );
        } finally {
          utils.removeImageFile(hostPath);
        }
      },
    );

    it(
      'skips reimporting when the file modification timestamp does not change',
      { timeout: process.env.CI ? 390_000 : 90_000 },
      async ({ signal }) => {
        const relDir = `temp/reimport-twice-${randomUUID()}`;
        const hostPath = `${testAssetDir}/${relDir}/asset.jpg`;
        utils.createImageFile(hostPath);

        try {
          const lib = await utils.createLibrary(adminSession.accessToken, {
            ownerId: adminSession.userId,
            importPaths: [`${testAssetDirInternal}/${relDir}`],
          });

          await utimes(hostPath, 447_775_200_000);
          await scanAndLoadSingleAsset(lib.id, signal);

          cpSync(`${testAssetDir}/albums/nature/tanners_ridge.jpg`, hostPath);
          await utimes(hostPath, 447_775_200_001);
          await scanAndLoadSingleAsset(lib.id, signal);

          cpSync(`${testAssetDir}/albums/nature/el_torcal_rocks.jpg`, hostPath);
          await utimes(hostPath, 447_775_200_001);

          const record = await scanAndLoadSingleAsset(lib.id, signal);
          expect(record).toEqual(
            expect.objectContaining({
              originalFileName: 'asset.jpg',
              exifInfo: expect.objectContaining({ model: 'NIKON D750' }),
            }),
          );
        } finally {
          utils.removeImageFile(hostPath);
        }
      },
    );
  });

  describe('administrator authorization boundaries (FL-78, FL-838)', () => {
    let managedLib: LibraryResponseDto;

    beforeAll(async () => {
      utils.createImageFile(`${testAssetDir}/temp/fl78-permissions/asset.png`);
      managedLib = await utils.createLibrary(adminSession.accessToken, {
        ownerId: adminSession.userId,
        name: 'FL-78 permissions',
        importPaths: [`${testAssetDirInternal}/temp/fl78-permissions`],
      });
    });

    it('rejects non-admin attempts to create, scan, review, confirm, or delete libraries', async () => {
      const createRes = await request(app)
        .post('/libraries')
        .set(bearer(memberSession))
        .send({ ownerId: memberSession.userId, importPaths: [`${testAssetDirInternal}/temp/fl78-permissions`] });
      expect(createRes.status).toBe(403);

      const scanRes = await request(app).post(`/libraries/${managedLib.id}/scan`).set(bearer(memberSession));
      expect(scanRes.status).toBe(403);

      const reviewRes = await request(app).get(`/libraries/${managedLib.id}/removal`).set(bearer(memberSession));
      expect(reviewRes.status).toBe(403);

      const confirmRes = await request(app)
        .post(`/libraries/${managedLib.id}/removal`)
        .set(bearer(memberSession))
        .send({ reviewToken: 'token', confirmName: managedLib.name });
      expect(confirmRes.status).toBe(403);

      const deleteRes = await request(app).delete(`/libraries/${managedLib.id}`).set(bearer(memberSession));
      expect(deleteRes.status).toBe(403);
    });

    it('restricts toggling folderAlbums to administrators (FL-838)', async () => {
      const denied = await request(app)
        .put(`/libraries/${managedLib.id}`)
        .set(bearer(memberSession))
        .send({ folderAlbums: true });
      expect(denied.status).toBe(403);

      const check = await request(app).get(`/libraries/${managedLib.id}`).set(bearer(adminSession));
      expect(check.body).toMatchObject({ folderAlbums: false });

      const enabled = await request(app)
        .put(`/libraries/${managedLib.id}`)
        .set(bearer(adminSession))
        .send({ folderAlbums: true });
      expect(enabled.status).toBe(200);
      expect(enabled.body).toMatchObject({ id: managedLib.id, folderAlbums: true });

      const disabled = await request(app)
        .put(`/libraries/${managedLib.id}`)
        .set(bearer(adminSession))
        .send({ folderAlbums: false, removeFolderAlbums: true });
      expect(disabled.status).toBe(200);
      expect(disabled.body).toMatchObject({ id: managedLib.id, folderAlbums: false });
    });
  });

  describe('import path validation (FL-78)', () => {
    it.each([
      {
        label: 'non-existent path',
        paths: () => [`${testAssetDirInternal}/temp/fl78-does-not-exist`],
        expectedMessage: 'Invalid import path: Path does not exist (ENOENT)',
      },
      {
        label: 'relative path',
        paths: () => ['relative/photos'],
        expectedMessage: expect.stringContaining('Invalid import path: Import path must be absolute, try '),
      },
      {
        label: 'parent directory traversal',
        paths: () => [`${testAssetDirInternal}/temp/../../etc`],
        expectedMessage: 'Invalid import path: Import path must not use parent-directory segments',
      },
      {
        label: 'server media upload directory',
        paths: () => [`${CONTAINER_MEDIA_ROOT}/upload`],
        expectedMessage: 'Invalid import path: Cannot use media upload folder for external libraries',
      },
      {
        label: 'ancestor containing media upload directory',
        paths: () => ['/'],
        expectedMessage: 'Invalid import path: Import path contains the media upload folder',
      },
      {
        label: 'symlink resolving to media upload directory',
        setup: () => symlinkSync(`${CONTAINER_MEDIA_ROOT}/upload`, `${testAssetDir}/temp/fl78-link-to-upload`),
        paths: () => [`${testAssetDirInternal}/temp/fl78-link-to-upload`],
        expectedMessage: `Invalid import path: Import path resolves to ${CONTAINER_MEDIA_ROOT}/upload: Cannot use media upload folder for external libraries`,
      },
      {
        label: 'symlink resolving to root containing upload directory',
        setup: () => symlinkSync('/', `${testAssetDir}/temp/fl78-link-to-root`),
        paths: () => [`${testAssetDirInternal}/temp/fl78-link-to-root`],
        expectedMessage: 'Invalid import path: Import path resolves to /: Import path contains the media upload folder',
      },
      {
        label: 'regular file instead of directory',
        setup: () => utils.createImageFile(`${testAssetDir}/temp/fl78-a-file/asset.png`),
        paths: () => [`${testAssetDirInternal}/temp/fl78-a-file/asset.png`],
        expectedMessage: 'Invalid import path: Not a directory',
      },
      {
        label: 'duplicate paths in one request',
        setup: () => utils.createImageFile(`${testAssetDir}/temp/fl78-twice/asset.png`),
        paths: () => [`${testAssetDirInternal}/temp/fl78-twice`, `${testAssetDirInternal}/temp/fl78-twice/`],
        expectedMessage: 'Invalid import path: Import path is listed more than once',
      },
      {
        label: 'nested paths within the same library',
        setup: () => utils.createImageFile(`${testAssetDir}/temp/fl78-nested/inner/asset.png`),
        paths: () => [`${testAssetDirInternal}/temp/fl78-nested`, `${testAssetDirInternal}/temp/fl78-nested/inner`],
        expectedMessage: 'Invalid import path: Import path is inside another import path of this library',
      },
    ])('rejects $label on creation', async ({ setup, paths, expectedMessage }) => {
      setup?.();
      const body = await expectCreateRejected(adminSession, adminSession.userId, paths());
      expect(body).toEqual(errorDto.badRequest(expectedMessage));
    });

    it('reports per-path reasons on dry-run validation and rejects cross-library overlap', async () => {
      utils.createImageFile(`${testAssetDir}/temp/fl78-check/asset.png`);
      const lib = await utils.createLibrary(adminSession.accessToken, {
        ownerId: adminSession.userId,
        name: 'FL-78 check',
      });

      const dryRun = await request(app)
        .post(`/libraries/${lib.id}/validate`)
        .set(bearer(adminSession))
        .send({
          importPaths: [
            `${testAssetDirInternal}/temp/fl78-link-to-upload`,
            `${testAssetDirInternal}/temp/../etc`,
            `${testAssetDirInternal}/temp/fl78-does-not-exist`,
            `${testAssetDirInternal}/temp/fl78-check`,
          ],
        });
      expect(dryRun.status).toBe(200);
      expect(dryRun.body.importPaths.map(({ reason }: { reason: string }) => reason)).toEqual([
        'upload_folder',
        'parent_traversal',
        'not_found',
        'valid',
      ]);

      utils.createImageFile(`${testAssetDir}/temp/fl78-overlap/nested/asset.png`);
      await utils.createLibrary(adminSession.accessToken, {
        ownerId: adminSession.userId,
        name: 'FL-78 overlap',
        importPaths: [`${testAssetDirInternal}/temp/fl78-overlap`],
      });

      const overlapBody = await expectCreateRejected(adminSession, adminSession.userId, [
        `${testAssetDirInternal}/temp/fl78-overlap/nested`,
      ]);
      expect(overlapBody).toEqual(
        errorDto.badRequest('Invalid import path: Import path overlaps an import path of library FL-78 overlap'),
      );
    });
  });

  describe('symlink confinement during scans (FL-78)', () => {
    it('imports local folder files while skipping symlinks pointing into upload storage', async () => {
      await utils.createAsset(adminSession.accessToken);
      utils.createImageFile(`${testAssetDir}/temp/fl78-linked-uploads/own.png`);
      symlinkSync(`${CONTAINER_MEDIA_ROOT}/upload`, `${testAssetDir}/temp/fl78-linked-uploads/uploads`);

      const lib = await utils.createLibrary(adminSession.accessToken, {
        ownerId: memberSession.userId,
        name: 'FL-78 linked uploads',
        importPaths: [`${testAssetDirInternal}/temp/fl78-linked-uploads`],
      });
      await utils.scan(adminSession.accessToken, lib.id);

      const { assets } = await utils.searchAssets(memberSession.accessToken, { libraryId: lib.id });
      expect(assets.items.map(({ originalPath }) => originalPath)).toEqual([
        `${testAssetDirInternal}/temp/fl78-linked-uploads/own.png`,
      ]);
    });
  });

  describe('filesystem watcher (FL-78)', () => {
    afterAll(async () => {
      await utils.resetAdminConfig(adminSession.accessToken);
    });

    it(
      'imports newly added files and marks removed files offline',
      { timeout: process.env.CI ? 425_000 : 175_000 },
      async ({ signal }) => {
        const relDir = `temp/fl78-watch-${randomUUID()}`;
        const internalDir = `${testAssetDirInternal}/${relDir}`;
        utils.createImageFile(`${testAssetDir}/${relDir}/first.png`);

        const lib = await utils.createLibrary(adminSession.accessToken, {
          ownerId: adminSession.userId,
          name: 'FL-78 watch',
          importPaths: [internalDir],
        });
        await scanAndLoadSingleAsset(lib.id, signal);

        const cfg = await utils.getSystemConfig(adminSession.accessToken);
        cfg.library.watch.enabled = true;
        await updateConfig({ adminConfigDto: cfg }, { headers: asBearerAuth(adminSession.accessToken) });
        await new Promise((resolve) => setTimeout(resolve, 3000));

        const addedPath = `${internalDir}/added.jpg`;
        await dockerExec([`cp ${testAssetDirInternal}/albums/nature/tanners_ridge.jpg ${addedPath}`]).promise;

        const lookupAdded = async () => {
          const { assets } = await utils.searchAssets(adminSession.accessToken, {
            libraryId: lib.id,
            originalPath: addedPath,
          });
          return assets.items[0];
        };

        await expect
          .poll(lookupAdded, { timeout: 45_000, interval: 1000 })
          .toEqual(expect.objectContaining({ originalPath: addedPath, isOffline: false }));

        const { id } = await lookupAdded();
        await utils.waitForQueueFinish(adminSession.accessToken, 'library', undefined, signal);
        await utils.waitForQueueFinish(adminSession.accessToken, 'sidecar', undefined, signal);
        await utils.waitForAssetReady(adminSession.accessToken, id, { signal });

        await dockerExec([`rm ${addedPath}`]).promise;

        await expect
          .poll(
            async () => {
              const info = await utils.getAssetInfo(adminSession.accessToken, id);
              return info.isOffline;
            },
            {
              timeout: 45_000,
              interval: 1000,
            },
          )
          .toBe(true);
      },
    );
  });

  describe('two-stage library removal (FL-78)', () => {
    it('rejects stale review tokens after rename and mismatched confirmation names', async () => {
      utils.createImageFile(`${testAssetDir}/temp/fl78-stale/asset.png`);
      const renamedLib = await utils.createLibrary(adminSession.accessToken, {
        ownerId: adminSession.userId,
        name: 'FL-78 stale',
        importPaths: [`${testAssetDirInternal}/temp/fl78-stale`],
      });
      const staleReview = await fetchRemovalReview(adminSession, renamedLib.id);
      await utils.updateLibrary(adminSession.accessToken, renamedLib.id, { name: 'FL-78 stale renamed' });

      const conflictRes = await request(app)
        .post(`/libraries/${renamedLib.id}/removal`)
        .set(bearer(adminSession))
        .send({ reviewToken: staleReview.reviewToken, confirmName: 'FL-78 stale renamed' });
      expect(conflictRes.status).toBe(409);
      expect(conflictRes.body).toEqual(
        errorDto.conflict('The library changed after it was reviewed. Review the removal again.'),
      );

      utils.createImageFile(`${testAssetDir}/temp/fl78-typed-name/asset.png`);
      const typedLib = await utils.createLibrary(adminSession.accessToken, {
        ownerId: adminSession.userId,
        name: 'FL-78 typed name',
        importPaths: [`${testAssetDirInternal}/temp/fl78-typed-name`],
      });
      const { reviewToken } = await fetchRemovalReview(adminSession, typedLib.id);

      const mismatchRes = await request(app)
        .post(`/libraries/${typedLib.id}/removal`)
        .set(bearer(adminSession))
        .send({ reviewToken, confirmName: 'FL-78 typed' });
      expect(mismatchRes.status).toBe(400);
      expect(mismatchRes.body).toEqual(errorDto.badRequest('Type the library name to confirm'));
    });

    it(
      'completes reviewed removal while preserving original source files on disk',
      { timeout: process.env.CI ? 210_000 : 60_000 },
      async ({ signal }) => {
        const relDir = `temp/fl78-removal-${randomUUID()}`;
        const hostPath = `${testAssetDir}/${relDir}/asset.png`;
        utils.createImageFile(hostPath);

        try {
          const created = await ownedWait(
            'Create library for removal test',
            5000,
            (ctx) =>
              requestOnce(ctx, () =>
                request(app)
                  .post('/libraries')
                  .set(bearer(adminSession))
                  .send({
                    ownerId: adminSession.userId,
                    name: 'FL-78 removal',
                    importPaths: [`${testAssetDirInternal}/${relDir}`],
                  }),
              ),
            signal,
          );
          expect(created.status).toBe(201);
          const lib = created.body as LibraryResponseDto;
          await utils.scan(adminSession.accessToken, lib.id, signal);

          const reviewed = await ownedWait(
            'Fetch library removal review',
            5000,
            (ctx) => requestOnce(ctx, () => request(app).get(`/libraries/${lib.id}/removal`).set(bearer(adminSession))),
            signal,
          );
          expect(reviewed.status).toBe(200);
          const { reviewToken, ...details } = reviewed.body as LibraryRemovalReviewDto;
          expect(reviewToken).toEqual(expect.any(String));
          expect(details).toMatchObject({
            libraryId: lib.id,
            name: 'FL-78 removal',
            total: 1,
            originalsKept: true,
          });

          const confirmed = await ownedWait(
            'Confirm library removal',
            5000,
            (ctx) =>
              requestOnce(ctx, () =>
                request(app)
                  .post(`/libraries/${lib.id}/removal`)
                  .set(bearer(adminSession))
                  .send({ reviewToken, confirmName: 'FL-78 removal' }),
              ),
            signal,
          );
          expect(confirmed.status).toBe(204);

          await utils.waitForQueueFinish(adminSession.accessToken, 'library', undefined, signal);
          await utils.waitForQueueFinish(adminSession.accessToken, 'backgroundTask', undefined, signal);

          const remaining = await ownedWait(
            'List libraries after removal',
            5000,
            (ctx) => requestOnce(ctx, () => request(app).get('/libraries').set(bearer(adminSession))),
            signal,
          );
          expect((remaining.body as LibraryResponseDto[]).map(({ id }) => id)).not.toContain(lib.id);
          expect(existsSync(hostPath)).toBe(true);
        } finally {
          utils.removeImageFile(hostPath);
        }
      },
    );
  });

  describe('deleted owner safeguards (FL-78)', () => {
    it('blocks scanning or creating libraries assigned to a soft-deleted account', async () => {
      const owner = await utils.userSetup(adminSession.accessToken, createUserDto.create('fl78-owner'));
      utils.createImageFile(`${testAssetDir}/temp/fl78-owner/asset.png`);
      const lib = await utils.createLibrary(adminSession.accessToken, {
        ownerId: owner.userId,
        name: 'FL-78 owner',
        importPaths: [`${testAssetDirInternal}/temp/fl78-owner`],
      });

      const softDel = await request(app).delete(`/admin/users/${owner.userId}`).set(bearer(adminSession)).send({});
      expect(softDel.status).toBe(200);

      const scanRes = await request(app).post(`/libraries/${lib.id}/scan`).set(bearer(adminSession));
      expect(scanRes.status).toBe(400);
      expect(scanRes.body).toEqual(
        errorDto.badRequest('The library owner account is deleted. Restore it before scanning.'),
      );

      const createBody = await expectCreateRejected(adminSession, owner.userId, []);
      expect(createBody).toEqual(errorDto.badRequest('Choose an active account to own the library'));
    });
  });
});
