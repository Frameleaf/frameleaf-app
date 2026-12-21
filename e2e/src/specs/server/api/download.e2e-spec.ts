import { AssetMediaResponseDto, AssetVisibility, LoginResponseDto, SharedLinkType } from '@frameleaf/sdk';
import { readFile, writeFile } from 'node:fs/promises';
import { app, tempDir, utils } from 'src/utils.js';
import request from 'supertest';
import { beforeAll, describe, expect, it } from 'vitest';

// FL-826: JPEG start-of-image magic bytes.
const startsWithJpegHeader = (buf: Buffer) => buf[0] === 0xff && buf[1] === 0xd8;

const postDownload = (endpoint: string, token: string | null, payload: object) => {
  const req = request(app).post(endpoint);
  return (token ? req.set('Authorization', `Bearer ${token}`) : req).send(payload);
};

describe('/download API', () => {
  let owner: LoginResponseDto;
  let firstAsset: AssetMediaResponseDto;
  let secondAsset: AssetMediaResponseDto;

  beforeAll(async () => {
    await utils.resetDatabase();
    owner = await utils.adminSetup();
    [firstAsset, secondAsset] = await Promise.all([
      utils.createAsset(owner.accessToken),
      utils.createAsset(owner.accessToken),
    ]);
  });

  describe('archive planning and access boundaries (POST /download/info, FL-45)', () => {
    it('plans a download archive for requested assets', async () => {
      const res = await postDownload('/download/info', owner.accessToken, { assetIds: [firstAsset.id] });
      expect(res.status).toBe(201);
      expect(res.body).toEqual(
        expect.objectContaining({
          archives: [expect.objectContaining({ assetIds: [firstAsset.id] })],
        }),
      );
    });

    it('partitions or consolidates archives according to archiveSize', async () => {
      const splitRes = await postDownload('/download/info', owner.accessToken, {
        assetIds: [firstAsset.id, secondAsset.id],
        archiveSize: 1,
      });
      expect(splitRes.status).toBe(201);
      expect(splitRes.body.archives).toHaveLength(2);

      const plannedIds = splitRes.body.archives
        .flatMap((part: { assetIds: string[] }) => part.assetIds)
        .toSorted((a: string, b: string) => a.localeCompare(b));
      expect(plannedIds).toEqual([firstAsset.id, secondAsset.id].toSorted((a, b) => a.localeCompare(b)));
      expect(splitRes.body.totalSize).toBe(
        splitRes.body.archives.reduce((acc: number, part: { size: number }) => acc + part.size, 0),
      );

      const singleRes = await postDownload('/download/info', owner.accessToken, {
        assetIds: [firstAsset.id, secondAsset.id],
        archiveSize: 1024 ** 3,
      });
      expect(singleRes.body.archives).toHaveLength(1);
    });

    it('excludes locked items from direct plans, library plans, and archives while session is locked', async () => {
      const lockedAsset = await utils.createAsset(owner.accessToken);
      await request(app)
        .put(`/assets/${lockedAsset.id}`)
        .set('Authorization', `Bearer ${owner.accessToken}`)
        .send({ visibility: AssetVisibility.Locked });

      const directPlan = await postDownload('/download/info', owner.accessToken, { assetIds: [lockedAsset.id] });
      expect(directPlan.status).toBe(400);

      const libraryPlan = await postDownload('/download/info', owner.accessToken, { userId: owner.userId });
      expect(libraryPlan.status).toBe(201);
      const allIds = libraryPlan.body.archives.flatMap((part: { assetIds: string[] }) => part.assetIds);
      expect(allIds).not.toContain(lockedAsset.id);

      const archiveRes = await postDownload('/download/archive', owner.accessToken, { assetIds: [lockedAsset.id] });
      expect(archiveRes.status).toBe(400);
    });

    // FL-326: recipients download only their own copy, never the partner source, and retain copies after unsharing.
    it('isolates partner source downloads and retains recipient copies after unsharing', async () => {
      const partnerSession = await utils.userSetup(owner.accessToken, {
        email: 'download-partner@example.com',
        name: 'Download Partner',
        password: 'password',
      });
      const sourceAsset = await utils.createAsset(partnerSession.accessToken);
      await utils.createPartner(partnerSession.accessToken, owner.userId);
      const recipientCopyId = await utils.waitForPartnerCopy(owner.userId, sourceAsset.id);

      const db = await utils.connectDatabase();
      const queryOriginRows = async () => {
        const { rows } = await db.query(
          `SELECT copy.id, copy."ownerId", origin."sourceAssetId", origin."rootOwnerId", origin.following
           FROM public.asset_origin origin
           JOIN public.asset copy ON copy.id = origin."assetId"
           WHERE origin."sourceAssetId" = $1 AND origin."ownerId" = $2`,
          [sourceAsset.id, owner.userId],
        );
        return rows;
      };

      const baseOrigin = {
        id: recipientCopyId,
        ownerId: owner.userId,
        sourceAssetId: sourceAsset.id,
        rootOwnerId: partnerSession.userId,
      };
      expect(recipientCopyId).not.toBe(sourceAsset.id);
      expect(await queryOriginRows()).toEqual([{ ...baseOrigin, following: true }]);

      const { rows: inventoryBefore } = await db.query('SELECT id FROM public.asset WHERE "ownerId" = $1 ORDER BY id', [
        owner.userId,
      ]);

      const verifyCopyAccessOnly = async () => {
        const sourcePlan = await postDownload('/download/info', owner.accessToken, { assetIds: [sourceAsset.id] });
        expect(sourcePlan.status).toBe(400);
        expect(JSON.stringify(sourcePlan.body)).not.toContain('example.png');

        const copyPlan = await postDownload('/download/info', owner.accessToken, { assetIds: [recipientCopyId] });
        expect(copyPlan.status).toBe(201);
        expect(copyPlan.body.archives).toEqual([expect.objectContaining({ assetIds: [recipientCopyId] })]);
        expect(copyPlan.body.totalSize).toBeGreaterThan(0);

        const copyDownload = await request(app)
          .get(`/assets/${recipientCopyId}/original`)
          .set('Authorization', `Bearer ${owner.accessToken}`)
          .expect(200);
        const sourceDownload = await request(app)
          .get(`/assets/${sourceAsset.id}/original`)
          .set('Authorization', `Bearer ${partnerSession.accessToken}`)
          .expect(200);
        expect(Buffer.isBuffer(copyDownload.body)).toBe(true);
        expect(copyDownload.body.length).toBeGreaterThan(0);
        expect(copyDownload.body).toEqual(sourceDownload.body);

        // Unauthorized original fetches are masked as 404 by the media file sender.
        await request(app)
          .get(`/assets/${sourceAsset.id}/original`)
          .set('Authorization', `Bearer ${owner.accessToken}`)
          .expect(404);
      };

      await verifyCopyAccessOnly();

      await request(app)
        .delete(`/partners/${owner.userId}`)
        .set('Authorization', `Bearer ${partnerSession.accessToken}`)
        .expect(204);
      await utils.waitForAllQueuesFinish(owner.accessToken);
      expect(await queryOriginRows()).toEqual([{ ...baseOrigin, following: false }]);
      await verifyCopyAccessOnly();

      const postUnshareAsset = await utils.createAsset(partnerSession.accessToken);
      expect(postUnshareAsset.id).toEqual(expect.any(String));
      const { rows: postSourceRows } = await db.query('SELECT id, "ownerId" FROM public.asset WHERE id = $1', [
        postUnshareAsset.id,
      ]);
      expect(postSourceRows).toEqual([{ id: postUnshareAsset.id, ownerId: partnerSession.userId }]);

      await expect
        .poll(
          async () => {
            const { rows: jobRows } = await db.query<{ name: string; state: string }>(
              `SELECT name, state FROM public.job
               WHERE (name IN ('AssetExtractMetadata', 'AssetMetadataPostprocess') AND data->>'id' = $1)
                  OR "dedupKey" = 'partner-copy/' || $1 || '/' || $2
               ORDER BY name, id`,
              [postUnshareAsset.id, owner.userId],
            );
            return {
              extracted: jobRows.some(({ name, state }) => name === 'AssetExtractMetadata' && state === 'completed'),
              postprocessed: jobRows.some(
                ({ name, state }) => name === 'AssetMetadataPostprocess' && state === 'completed',
              ),
              unfinished: jobRows.filter(({ state }) => state !== 'completed'),
            };
          },
          { timeout: 20_000 },
        )
        .toEqual({ extracted: true, postprocessed: true, unfinished: [] });

      const { rows: postOrigins } = await db.query(
        'SELECT "assetId" FROM public.asset_origin WHERE "sourceAssetId" = $1 AND "ownerId" = $2',
        [postUnshareAsset.id, owner.userId],
      );
      expect(postOrigins).toEqual([]);

      const { rows: inventoryAfter } = await db.query('SELECT id FROM public.asset WHERE "ownerId" = $1 ORDER BY id', [
        owner.userId,
      ]);
      expect(inventoryAfter).toEqual(inventoryBefore);
      expect(await queryOriginRows()).toEqual([{ ...baseOrigin, following: false }]);

      const refusedLater = await postDownload('/download/info', owner.accessToken, { assetIds: [postUnshareAsset.id] });
      expect(refusedLater.status).toBe(400);
      await verifyCopyAccessOnly();
    }, 90_000);

    it('enforces allowDownload on public shared links without leaking asset identifiers', async () => {
      const restrictedLink = await utils.createSharedLink(owner.accessToken, {
        type: SharedLinkType.Individual,
        assetIds: [firstAsset.id],
        allowDownload: false,
      });

      const deniedInfo = await postDownload(`/download/info?key=${restrictedLink.key}`, null, {
        assetIds: [firstAsset.id],
      });
      expect(deniedInfo.status).toBe(400);
      expect(JSON.stringify(deniedInfo.body)).not.toContain(firstAsset.id);

      const deniedArchive = await postDownload(`/download/archive?key=${restrictedLink.key}`, null, {
        assetIds: [firstAsset.id],
      });
      expect(deniedArchive.status).toBe(400);

      const permittedLink = await utils.createSharedLink(owner.accessToken, {
        type: SharedLinkType.Individual,
        assetIds: [firstAsset.id],
        allowDownload: true,
      });
      const allowedInfo = await postDownload(`/download/info?key=${permittedLink.key}`, null, {
        assetIds: [firstAsset.id],
      });
      expect(allowedInfo.status).toBe(201);
      expect(allowedInfo.body.archives[0].assetIds).toEqual([firstAsset.id]);
    });
  });

  describe('archive generation and output formats (POST /download/archive, FL-826)', () => {
    it('streams a zip archive matching original asset checksums', async () => {
      const res = await postDownload('/download/archive', owner.accessToken, {
        assetIds: [firstAsset.id, secondAsset.id],
      });
      expect(res.status).toBe(200);
      expect(Buffer.isBuffer(res.body)).toBe(true);

      const zipPath = `${tempDir}/archive.zip`;
      const extractDir = `${tempDir}/archive`;
      await writeFile(zipPath, res.body);
      await utils.unzip(zipPath, extractDir);

      const expectedFiles = [
        { name: 'example.png', assetId: firstAsset.id },
        { name: 'example+1.png', assetId: secondAsset.id },
      ];
      for (const entry of expectedFiles) {
        const content = await readFile(`${extractDir}/${entry.name}`);
        const info = await utils.getAssetInfo(owner.accessToken, entry.assetId);
        const computed = info.checksum.length === 44 ? utils.sha256(content) : utils.sha1(content);
        expect(computed).toBe(info.checksum);
      }
    });

    it('transcodes archive entries to deduplicated JPEG files when format=jpeg', async () => {
      const res = await postDownload('/download/archive', owner.accessToken, {
        assetIds: [firstAsset.id, secondAsset.id],
        format: 'jpeg',
      });
      expect(res.status).toBe(200);

      const zipPath = `${tempDir}/archive-jpeg.zip`;
      const extractDir = `${tempDir}/archive-jpeg`;
      await writeFile(zipPath, res.body);
      await utils.unzip(zipPath, extractDir);

      for (const name of ['example.jpg', 'example+1.jpg']) {
        expect(startsWithJpegHeader(await readFile(`${extractDir}/${name}`))).toBe(true);
      }
    });

    it('serves single photo originals as web-size JPEGs when format=web', async () => {
      const res = await request(app)
        .get(`/assets/${firstAsset.id}/original?format=web`)
        .set('Authorization', `Bearer ${owner.accessToken}`);

      expect(res.status).toBe(200);
      expect(res.headers['content-type']).toBe('image/jpeg');
      expect(startsWithJpegHeader(res.body as Buffer)).toBe(true);
    });

    it('rejects unsupported download formats', async () => {
      const res = await postDownload('/download/info', owner.accessToken, {
        assetIds: [firstAsset.id],
        format: 'tiff',
      });
      expect(res.status).toBe(400);
    });

    it('forces web-size JPEG downloads on webSizeOnly shared links regardless of requested format', async () => {
      const webLink = await utils.createSharedLink(owner.accessToken, {
        type: SharedLinkType.Individual,
        assetIds: [firstAsset.id],
        webSizeOnly: true,
      });
      expect(webLink.webSizeOnly).toBe(true);

      const res = await postDownload(`/download/archive?key=${webLink.key}`, null, {
        assetIds: [firstAsset.id],
        format: 'original',
      });
      expect(res.status).toBe(200);

      const zipPath = `${tempDir}/archive-web.zip`;
      const extractDir = `${tempDir}/archive-web`;
      await writeFile(zipPath, res.body);
      await utils.unzip(zipPath, extractDir);
      expect(startsWithJpegHeader(await readFile(`${extractDir}/example.jpg`))).toBe(true);
    });
  });
});
