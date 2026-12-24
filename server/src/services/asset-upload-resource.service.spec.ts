import { BadRequestException, ConflictException, ForbiddenException, HttpException } from '@nestjs/common';
import express from 'express';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import type { AddressInfo } from 'node:net';
import type { AuthDto } from 'src/dtos/auth.dto.js';
import type { AssetUploadResource } from 'src/repositories/asset-upload-resource.repository.js';
import type { JobItem } from 'src/types.js';
import { AssetUploadResourceController } from 'src/controllers/asset-upload-resource.controller.js';
import { StorageCore } from 'src/cores/storage.core.js';
import { AssetMediaStatus } from 'src/dtos/asset-media-response.dto.js';
import { AssetVisibility, JobName } from 'src/enum.js';
import { MediaDownloadError } from 'src/repositories/media-downloader.repository.js';
import { StorageRepository } from 'src/repositories/storage.repository.js';
import { AssetUploadResourceService } from 'src/services/asset-upload-resource.service.js';
import { companionUploadStorage } from 'src/utils/asset-companion.js';
import { writeAssetUploadPart } from 'src/utils/asset-upload-resource.js';

describe('resumable asset byte commit boundaries', () => {
  let folder: string;
  beforeEach(async () => {
    folder = await mkdtemp(join(process.env.FL285_VOLUME_FOLDER ?? tmpdir(), 'asset-upload-boundary-'));
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    await rm(folder, { recursive: true, force: true });
  });

  const setup = () => {
    vi.spyOn(StorageCore, 'getBaseFolder').mockReturnValue(folder);
    let locked = false;
    let row = {
      id: randomUUID(),
      ownerId: 'owner',
      state: 'receiving',
      offset: 0,
      expectedSize: 4,
      maxSize: 8,
      maxAppendSize: 8,
      expectedChecksum: createHash('sha256').update('abcd').digest(),
      metadata: { filename: 'test.jpg', fileCreatedAt: new Date(), fileModifiedAt: new Date() },
    } as AssetUploadResource;
    const inserts: unknown[] = [];
    const tx = {
      // No parallel parts to supersede (FL-1270).
      deleteFrom: () => {
        const query = {
          where: () => query,
          returning: () => query,
          execute: () => Promise.resolve([]),
        };
        return query;
      },
      insertInto: () => ({
        values: (value: unknown) => ({
          execute: () => {
            inserts.push(value);
            return Promise.resolve();
          },
        }),
      }),
      updateTable: () => ({
        set: (value: Partial<AssetUploadResource>) => {
          const query = {
            where: () => query,
            returningAll: () => query,
            execute: () => {
              row = { ...row, ...value };
              return Promise.resolve([]);
            },
            executeTakeFirstOrThrow: () => {
              row = { ...row, ...value };
              return Promise.resolve(row);
            },
          };
          return query;
        },
      }),
    };
    const uploads = {
      get: vi.fn(() => Promise.resolve(row)),
      locked: vi.fn(async (_id, _owner, callback) => {
        locked = true;
        try {
          return await callback(tx, row);
        } finally {
          locked = false;
        }
      }),
      enqueueLocalEffects: vi.fn().mockResolvedValue(0),
      parts: vi.fn(),
      lockedMany: vi.fn(),
      publishLivePhoto: vi.fn(),
      livePhotoPairIngested: vi.fn(() => Promise.resolve(false)),
      endPublished: vi.fn(() => Promise.resolve()),
      recordLockedCopies: vi.fn(() => Promise.resolve()),
      completeDuplicate: vi.fn(() => Promise.resolve(undefined)),
      claimIngestion: vi.fn(() => Promise.resolve(undefined)),
      publish: vi.fn(() => {
        row = { ...row, state: 'published', ingested: true };
        return Promise.resolve(row);
      }),
      publishRestored: vi.fn((_tx: unknown, _resource: unknown, assetId: string, visible: boolean) => {
        row = {
          ...row,
          state: 'published',
          ingested: true,
          resultAssetId: assetId,
          resultStatus: visible ? AssetMediaStatus.CREATED : AssetMediaStatus.DUPLICATE,
        };
        return Promise.resolve(row);
      }),
    };
    const media = {
      canUploadFile: vi.fn(),
      refuseDeletedByOwner: vi.fn((_auth: AuthDto, _checksums: (Buffer | null | undefined)[]) => Promise.resolve()),
      prepareUploadAsset: vi.fn(() => Promise.resolve({})),
      uploadSpaceCopyJobs: vi.fn((_assetId: string): Promise<JobItem[]> => Promise.resolve([])),
      restoreLostOriginal: vi.fn((): Promise<{ id: string; visible: boolean } | undefined> =>
        Promise.resolve(undefined),
      ),
      mayLockExisting: vi.fn(() => true),
      requireMayLockDuplicates: vi.fn(() => Promise.resolve()),
      lockUploadedDuplicates: vi.fn(() => Promise.resolve()),
      lockExistingCopy: vi.fn(() => Promise.resolve()),
      getUploadAssetIdByChecksum: vi.fn(() => Promise.resolve({ id: 'asset' })),
      canSeeUploadResult: vi.fn(() => Promise.resolve(false)),
      sealCompanions: vi.fn(() => Promise.resolve()),
    };
    const storage = {
      checkDiskUsage: vi.fn().mockResolvedValue({ available: 1024 }),
      readFile: vi.fn().mockResolvedValue(Buffer.from([0xff, 0xd8, 0xff])),
      unlink: vi.fn((path: string) => rm(path, { force: true })),
      utimes: vi.fn(() => {
        expect(locked).toBe(false);
        return Promise.resolve();
      }),
    };
    let activeToken: string | undefined;
    const rateLimits = {
      claimUploadStream: vi.fn((_id: string, token: string) => {
        if (activeToken) {
          return Promise.resolve(false);
        }
        activeToken = token;
        return Promise.resolve(true);
      }),
      isUploadStreamCurrent: vi.fn((_id: string, token: string) => Promise.resolve(activeToken === token)),
      releaseUploadStream: vi.fn((_id: string, token: string) => {
        if (activeToken === token) {
          activeToken = undefined;
        }
        return Promise.resolve();
      }),
    };
    const physical = {
      deleteUnreferencedPath: vi.fn(async (path: string, remove: () => Promise<void>) => {
        if (path === row.finalPath && row.state === 'published') {
          return { deleted: false, references: 1 };
        }
        await remove();
        return { deleted: true, references: 0 };
      }),
      electNextCanonical: vi.fn((): Promise<{ assetId: string } | undefined> => Promise.resolve(undefined)),
    };
    const jobs = {
      queueInTransaction: vi.fn().mockResolvedValue(undefined),
      queueAllInTransaction: vi.fn().mockResolvedValue(undefined),
    };
    const sources = { assertUpload: vi.fn().mockResolvedValue(undefined) };
    const captures = {
      assertActor: vi.fn().mockResolvedValue('key:capture-key'),
      assertNotCancelled: vi.fn().mockResolvedValue(undefined),
    };
    const connectMedia = {
      assertUpload: vi.fn().mockResolvedValue({ user: { id: 'owner' } }),
      commit: vi.fn(async (_tx, _auth, _row, _dto, publish, _displace) => {
        await publish();
        return { assetId: 'asset', status: 'created', sha256: row.expectedChecksum.toString('hex') };
      }),
    };
    const service = new AssetUploadResourceService(
      uploads as never,
      media as never,
      {} as never,
      {} as never,
      storage as never,
      physical as never,
      { warn: vi.fn() } as never,
      rateLimits as never,
      { claims: vi.fn().mockResolvedValue([]), recordDevice: vi.fn() } as never,
      sources as never,
      captures as never,
      {} as never,
      connectMedia as never,
      jobs as never,
    );
    vi.spyOn(service as unknown as { owner: (auth: AuthDto) => Promise<string> }, 'owner').mockResolvedValue('owner');
    vi.spyOn(service as unknown as { folder: (id: string) => string }, 'folder').mockReturnValue(folder);
    return {
      service,
      connectMedia,
      jobs,
      sources,
      captures,
      media,
      uploads,
      inserts,
      storage,
      physical,
      rateLimits,
      isLocked: () => locked,
      row: () => row,
      mutate: (value: Partial<AssetUploadResource>) => {
        row = { ...row, ...value };
      },
    };
  };
  const auth = { user: { id: 'owner' } } as AuthDto;

  it('keeps an upload that is receiving bytes resumable for 7 days after its latest bytes (FL-797)', async () => {
    const h = setup();
    const created = new Date(Date.now() + 86_400_000);
    h.mutate({ expiresAt: created } as Partial<AssetUploadResource>);
    const headers = (offset: number) => ({
      'content-type': 'application/partial-upload',
      'upload-draft-interop-version': '9',
      'upload-offset': String(offset),
      'upload-complete': '?0',
    });
    await h.service.append(auth, h.row().id, headers(0), Readable.from([]));
    expect(h.row().expiresAt).toEqual(created);
    const before = Date.now();
    await h.service.append(auth, h.row().id, headers(0), Readable.from(['ab']));
    const expiry = new Date(h.row().expiresAt as unknown as Date).getTime();
    expect(expiry).toBeGreaterThanOrEqual(before + 7 * 86_400_000);
    expect(expiry).toBeLessThanOrEqual(Date.now() + 7 * 86_400_000);
  });

  describe('an upload into Locked (FL-1852)', () => {
    const verified = (visibility?: AssetVisibility) => {
      const h = setup();
      h.mutate({
        state: 'verified',
        finalPath: join(folder, 'verified.jpg'),
        verifiedChecksum: h.row().expectedChecksum,
        legacyChecksum: Buffer.alloc(20),
        metadata: { ...h.row().metadata, visibility },
      });
      return h;
    };

    it('locks the copies the library holds before it is complete, each once and never what it created', async () => {
      const h = verified(AssetVisibility.Locked);
      h.mutate({
        state: 'published',
        resultStatus: AssetMediaStatus.DUPLICATE,
        resultAssetId: 'copy',
        metadata: { ...h.row().metadata, lockedCopies: ['before'] },
      });
      await h.service['finalize'](auth, h.row().id, async () => {});
      expect(h.media.lockUploadedDuplicates).toHaveBeenCalledWith(
        auth,
        h.row().metadata,
        [h.row().expectedChecksum, Buffer.alloc(20)],
        expect.objectContaining({ done: ['before'] }),
      );
      expect(h.uploads.completeDuplicate).toHaveBeenCalledOnce();

      h.mutate({ resultStatus: AssetMediaStatus.CREATED, resultAssetId: 'made' });
      h.uploads.claimIngestion.mockResolvedValue(h.row() as never);
      Object.assign(h.uploads, { checkIngestion: vi.fn(() => Promise.resolve()) });
      await h.service['finalize'](auth, h.row().id, async () => {}).catch(() => {});
      expect(h.media.lockUploadedDuplicates).toHaveBeenLastCalledWith(
        auth,
        expect.anything(),
        expect.anything(),
        expect.objectContaining({ done: ['before', 'made'] }),
      );
    });

    it('ends when a copy that appeared while it was published may not be locked', async () => {
      const h = verified(AssetVisibility.Locked);
      h.mutate({ state: 'published', resultStatus: AssetMediaStatus.DUPLICATE, resultAssetId: 'copy' });
      h.media.lockUploadedDuplicates.mockRejectedValue(new ForbiddenException('asset.update'));
      await expect(h.service['finalize'](auth, h.row().id, async () => {})).rejects.toThrow('asset.update');
      expect(h.uploads.endPublished).toHaveBeenCalledWith(h.row().id, auth.user.id);
      expect(h.uploads.completeDuplicate).not.toHaveBeenCalled();
    });

    it('locks the photo the upload put back', async () => {
      const h = verified(AssetVisibility.Locked);
      h.media.restoreLostOriginal.mockResolvedValue({ id: 'put-back', visible: true });
      await h.service['finalize'](auth, h.row().id, async () => {});
      expect(h.media.lockExistingCopy).toHaveBeenCalledWith(auth, h.row().metadata, 'put-back', expect.anything());
    });

    it('refuses before anything is put back, and is cancelled so recovery never does it', async () => {
      const h = verified(AssetVisibility.Locked);
      h.mutate({ metadata: { ...h.row().metadata, mayLockExisting: false } });
      h.media.requireMayLockDuplicates.mockRejectedValue(new ForbiddenException('asset.update'));
      await expect(h.service['finalize'](auth, h.row().id, async () => {})).rejects.toThrow('asset.update');
      expect(h.media.requireMayLockDuplicates).toHaveBeenCalledWith(
        auth,
        expect.objectContaining({ mayLockExisting: false }),
        expect.anything(),
      );
      expect(h.media.restoreLostOriginal).not.toHaveBeenCalled();
      expect(h.media.lockUploadedDuplicates).not.toHaveBeenCalled();
      expect(h.row().state).toBe('cancelled');
    });

    it('remembers, for whoever finishes it, that its key may not lock what is here', async () => {
      const h = setup();
      const create = vi.fn((_id: string, _owner: string, _input: { metadata: object }) => Promise.resolve(h.row()));
      Object.assign(h.uploads, { create });
      h.media.mayLockExisting.mockReturnValue(false);
      const headers = {
        'upload-draft-interop-version': '9',
        'upload-complete': '?0',
        'content-type': 'image/jpeg',
        'repr-digest': `sha-256=:${h.row().expectedChecksum.toString('base64')}:`,
        'asset-metadata': Buffer.from(
          JSON.stringify({
            filename: 'photo.jpg',
            fileCreatedAt: new Date().toISOString(),
            fileModifiedAt: new Date().toISOString(),
            visibility: 'locked',
          }),
        ).toString('base64url'),
      };
      await h.service.create(auth, headers, Readable.from([]), vi.fn());
      expect(create.mock.calls[0][2].metadata).toMatchObject({ mayLockExisting: false });
    });

    it('tries a published duplicate again until its copy is locked', async () => {
      const h = verified(AssetVisibility.Locked);
      h.mutate({
        state: 'published',
        ingested: false,
        resultStatus: AssetMediaStatus.DUPLICATE,
        resultAssetId: 'copy',
      });
      h.media.lockUploadedDuplicates.mockRejectedValueOnce(new Error('database gone'));
      await expect(h.service['finalize'](auth, h.row().id, async () => {})).rejects.toThrow('database gone');
      expect(h.uploads.completeDuplicate).not.toHaveBeenCalled();
      await h.service['finalize'](auth, h.row().id, async () => {});
      expect(h.media.lockUploadedDuplicates).toHaveBeenCalledTimes(2);
      expect(h.uploads.completeDuplicate).toHaveBeenCalledOnce();
    });

    it('locks nothing for a Live Photo pair that could not be created', async () => {
      const h = verified(AssetVisibility.Locked);
      h.mutate({ state: 'pair-verified', metadata: { ...h.row().metadata, publication: 'live-photo' } });
      vi.spyOn(h.service as unknown as { finalize: () => Promise<AssetUploadResource> }, 'finalize').mockImplementation(
        () => Promise.resolve(h.row()),
      );
      h.rateLimits.claimUploadStream.mockResolvedValue(true);
      h.rateLimits.isUploadStreamCurrent.mockResolvedValue(true);
      h.uploads.lockedMany.mockImplementation((_ids, _owner, callback) => callback({}, [h.row(), h.row()]));
      h.uploads.publishLivePhoto.mockRejectedValue(new ConflictException('already here'));
      await expect(
        h.service.commitLivePhoto(auth, { stillResourceId: 'still', videoResourceId: 'video' }),
      ).rejects.toThrow('already here');
      expect(h.media.lockUploadedDuplicates).not.toHaveBeenCalled();
    });

    it('locks nothing for another destination', async () => {
      const h = verified();
      await h.service['finalize'](auth, h.row().id, async () => {});
      expect(h.uploads.publish).toHaveBeenCalledOnce();
      expect(h.media.lockUploadedDuplicates).not.toHaveBeenCalled();
    });
  });

  describe('iPhone edit companions (FL-1036)', () => {
    const verify = (h: ReturnType<typeof setup>) =>
      h.mutate({
        state: 'verified',
        finalPath: join(folder, 'verified.jpg'),
        verifiedChecksum: h.row().expectedChecksum,
        legacyChecksum: Buffer.alloc(20),
      });
    const sha256 = (value: string) => createHash('sha256').update(value).digest();
    const received = async (value: string, originalname?: string) => {
      const path = join(folder, `${randomUUID()}.partial`);
      await writeFile(path, value);
      return { path, size: Buffer.byteLength(value), originalname };
    };

    it('records the adjustment data and unedited original with the asset it publishes', async () => {
      const h = setup();
      await h.service.attachUploadCompanions(auth, h.row().id, {
        'ios-adjustment': await received('<plist/>', 'IMG_0001.AAE'),
        'ios-unadjusted': await received('original', 'IMG_0001.HEIC'),
      });
      expect((await readdir(folder)).toSorted()).toEqual([
        'companion-ios-adjustment.aae',
        'companion-ios-unadjusted.heic',
      ]);
      verify(h);
      await h.service['finalize'](auth, h.row().id, async () => {});
      expect(h.uploads.publish).toHaveBeenCalledWith(expect.anything(), expect.anything(), expect.anything(), {
        companions: [
          {
            kind: 'ios-adjustment',
            path: join(folder, 'companion-ios-adjustment.aae'),
            checksum: sha256('<plist/>'),
            size: 8,
          },
          {
            kind: 'ios-unadjusted',
            path: join(folder, 'companion-ios-unadjusted.heic'),
            checksum: sha256('original'),
            size: 8,
          },
        ],
      });
    });

    it('records them on a photo put back instead of leaving them to the folder sweep', async () => {
      const h = setup();
      await h.service.attachUploadCompanions(auth, h.row().id, {
        'ios-unadjusted': await received('original', 'IMG_0001.HEIC'),
      });
      verify(h);
      h.media.restoreLostOriginal.mockResolvedValue({ id: 'lost-asset', visible: true });
      await h.service['finalize'](auth, h.row().id, async () => {});
      expect(h.uploads.publishRestored).toHaveBeenCalledWith(expect.anything(), expect.anything(), 'lost-asset', true, [
        {
          kind: 'ios-unadjusted',
          path: join(folder, 'companion-ios-unadjusted.heic'),
          checksum: sha256('original'),
          size: 8,
        },
      ]);
    });

    it('refuses an unedited original that does not fit the quota with its photo', async () => {
      const h = setup();
      const full = { ...auth, user: { ...auth.user, quotaSizeInBytes: 10, quotaUsageInBytes: 0 } };
      await expect(
        h.service.attachUploadCompanions(full, h.row().id, { 'ios-unadjusted': await received('original') }),
      ).rejects.toThrow('Quota');
      expect(await readdir(folder)).toEqual([]);
    });

    it('gives a folder only to an upload that still takes companions and fits the disk', async () => {
      const h = setup();
      await expect(h.service.companionFolder(auth, h.row().id, 2048)).rejects.toMatchObject({ status: 507 });
      expect(await h.service.companionFolder(auth, h.row().id, 8)).toBe(folder);
      h.mutate({ state: 'pair-receiving', metadata: { ...h.row().metadata, publication: 'live-photo' } });
      expect(await h.service.companionFolder(auth, h.row().id, 8)).toBe(folder);
      h.mutate({ offset: 2 });
      await expect(h.service.companionFolder(auth, h.row().id, 8)).rejects.toThrow(ConflictException);
    });

    it('streams companions to scratch files and removes one past its cap', async () => {
      const send = (fieldname: string, value: Buffer) =>
        new Promise<Partial<Express.Multer.File>>((resolve, reject) =>
          companionUploadStorage(folder)._handleFile(
            undefined,
            { fieldname, stream: Readable.from([value]) } as Express.Multer.File,
            (error, info) => (error ? reject(error) : resolve(info!)),
          ),
        );
      await expect(send('adjustmentData', Buffer.alloc(1024 * 1024 + 1))).rejects.toThrow(BadRequestException);
      expect(await readdir(folder)).toEqual([]);
      const { path, size } = await send('unadjustedOriginal', Buffer.from('original'));
      expect(size).toBe(8);
      expect(await readFile(path!, 'utf8')).toBe('original');
    });

    it('publishes exactly as before when none are sent', async () => {
      const h = setup();
      verify(h);
      await h.service['finalize'](auth, h.row().id, async () => {});
      expect(h.uploads.publish).toHaveBeenCalledWith(
        expect.anything(),
        expect.anything(),
        expect.anything(),
        undefined,
      );
    });

    it('replaces an earlier unedited original sent with another extension', async () => {
      const h = setup();
      const send = async (name: string) =>
        h.service.attachUploadCompanions(auth, h.row().id, {
          'ios-unadjusted': await received(name, name),
        });
      await send('IMG_0001.JPG');
      await send('IMG_0001.HEIC');
      expect(await readdir(folder)).toEqual(['companion-ios-unadjusted.heic']);
    });

    it('refuses an empty file, an empty request, and companions after the photo parts, leaving no scratch', async () => {
      const h = setup();
      await expect(
        h.service.attachUploadCompanions(auth, h.row().id, { 'ios-adjustment': await received('') }),
      ).rejects.toThrow(BadRequestException);
      await expect(h.service.attachUploadCompanions(auth, h.row().id, {})).rejects.toThrow(BadRequestException);
      h.mutate({ offset: 2 });
      await expect(
        h.service.attachUploadCompanions(auth, h.row().id, { 'ios-adjustment': await received('<plist/>') }),
      ).rejects.toThrow(ConflictException);
      expect(await readdir(folder)).toEqual([]);
    });
  });

  it('keeps completed Connect bytes private until an explicit authorized commit', async () => {
    const harness = setup();
    harness.mutate({
      state: 'verified',
      finalPath: join(folder, 'verified.jpg'),
      verifiedChecksum: harness.row().expectedChecksum,
      legacyChecksum: Buffer.alloc(20),
      metadata: { ...harness.row().metadata, publication: 'connect' } as never,
    });
    await harness.service['finalize'](auth, harness.row().id, async () => {});
    expect(harness.row().state).toBe('verified');
    expect(harness.media.restoreLostOriginal).not.toHaveBeenCalled();
    expect(harness.uploads.publish).not.toHaveBeenCalled();
  });

  it('does not restore or overwrite an original when explicitly committing Connect bytes', async () => {
    const h = setup();
    const copies: JobItem[] = [
      {
        name: JobName.SharedSpaceCopyAsset,
        data: { spaceId: 'space', sourceAssetId: 'asset', targetOwnerId: 'member' },
      },
    ];
    h.media.uploadSpaceCopyJobs.mockResolvedValue(copies);
    h.mutate({
      state: 'verified',
      contentType: 'image/jpeg',
      finalPath: join(folder, 'verified.jpg'),
      verifiedChecksum: h.row().expectedChecksum,
      legacyChecksum: Buffer.alloc(20),
      metadata: {
        ...h.row().metadata,
        publication: 'connect',
        connect: { grantId: 'grant', actor: 'oauth:grant', requestId: 'save-1', albumId: 'album', workspace: 'design' },
      },
    });
    await expect(
      h.service.commitConnect(auth, h.row().id, {
        requestId: 'save-1',
        sha256: h.row().expectedChecksum.toString('hex'),
      }),
    ).resolves.toMatchObject({ assetId: 'asset' });
    expect(h.media.uploadSpaceCopyJobs).toHaveBeenCalledWith('asset');
    expect(h.jobs.queueAllInTransaction).toHaveBeenCalledWith(expect.anything(), copies);
    expect(h.media.restoreLostOriginal).not.toHaveBeenCalled();
    expect(h.uploads.publishRestored).not.toHaveBeenCalled();
    expect(h.uploads.publish).toHaveBeenCalledOnce();
  });

  it('sends an original Connect replaced in place to the file trash, never to the folder sweep (FL-2194)', async () => {
    const h = setup();
    h.mutate({
      state: 'verified',
      contentType: 'image/jpeg',
      finalPath: join(folder, 'verified.jpg'),
      verifiedChecksum: h.row().expectedChecksum,
      legacyChecksum: Buffer.alloc(20),
      metadata: {
        ...h.row().metadata,
        publication: 'connect',
        connect: { grantId: 'grant', actor: 'oauth:grant', requestId: 'save-1', albumId: 'album', workspace: 'photo' },
      },
    });
    const original = { path: '/upload/before.jpg', ownerId: 'owner', assetId: 'asset', originalFileName: 'before.jpg' };
    h.connectMedia.commit.mockImplementation(async (_tx, _auth, _row, _dto, publish, displace) => {
      await publish();
      await displace({ ...original, sizeInBytes: 4, checksum: Buffer.alloc(32, 1), physicalFileId: 'shared-file' });
      return { assetId: 'asset', status: 'created', sha256: h.row().expectedChecksum.toString('hex') };
    });
    h.physical.electNextCanonical.mockResolvedValue({ assetId: 'other-photo' });
    await h.service.commitConnect(auth, h.row().id, {
      requestId: 'save-1',
      sha256: h.row().expectedChecksum.toString('hex'),
    });
    expect(h.physical.electNextCanonical).toHaveBeenCalledWith('shared-file');
    expect(h.jobs.queueInTransaction.mock.calls.map(([, job]) => job)).toEqual([
      { name: JobName.StorageTemplateMigrationSingle, data: { id: 'other-photo' } },
      {
        name: JobName.FileDelete,
        data: {
          files: ['/upload/before.jpg'],
          original: { ...original, sizeInBytes: 4, checksum: Buffer.alloc(32, 1).toString('hex') },
        },
      },
    ]);
    for (const call of h.physical.deleteUnreferencedPath.mock.calls as unknown[][])
      expect(call[2]).toEqual({ trash: { move: expect.any(Function) } });
  });

  it('refuses a Connect commit of an item its owner deleted while the bytes arrived', async () => {
    const h = setup();
    h.mutate({
      state: 'verified',
      contentType: 'image/jpeg',
      finalPath: join(folder, 'verified.jpg'),
      verifiedChecksum: h.row().expectedChecksum,
      legacyChecksum: Buffer.alloc(20),
      metadata: {
        ...h.row().metadata,
        publication: 'connect',
        connect: { grantId: 'grant', actor: 'oauth:grant', requestId: 'save-1', albumId: 'album', workspace: 'design' },
      },
    });
    h.media.refuseDeletedByOwner.mockRejectedValue(new ConflictException('deleted by its owner'));
    await expect(
      h.service.commitConnect(auth, h.row().id, {
        requestId: 'save-1',
        sha256: h.row().expectedChecksum.toString('hex'),
      }),
    ).rejects.toThrow('deleted by its owner');
    expect(h.media.prepareUploadAsset).not.toHaveBeenCalled();
    expect(h.uploads.publish).not.toHaveBeenCalled();
  });

  it('refuses content that does not match its declared media type before publication', async () => {
    const h = setup();
    h.storage.readFile.mockResolvedValue(Buffer.from('<html>not a photo</html>'));
    h.mutate({
      state: 'verified',
      contentType: 'image/jpeg',
      finalPath: join(folder, 'verified.jpg'),
      verifiedChecksum: h.row().expectedChecksum,
      legacyChecksum: Buffer.alloc(20),
      metadata: {
        ...h.row().metadata,
        publication: 'connect',
        connect: { grantId: 'grant', actor: 'oauth:grant', requestId: 'save-1', albumId: 'album', workspace: 'design' },
      },
    });
    await expect(
      h.service.commitConnect(auth, h.row().id, {
        requestId: 'save-1',
        sha256: h.row().expectedChecksum.toString('hex'),
      }),
    ).rejects.toThrow('does not match');
    expect(h.uploads.publish).not.toHaveBeenCalled();
    expect(h.media.restoreLostOriginal).not.toHaveBeenCalled();
  });

  it('rechecks the Connect grant before accepting another byte or committing a completed resource', async () => {
    const h = setup();
    h.mutate({
      metadata: {
        ...h.row().metadata,
        publication: 'connect',
        connect: { grantId: 'grant', actor: 'oauth:grant', requestId: 'save-1', albumId: 'album', workspace: 'design' },
      },
    });
    h.connectMedia.assertUpload.mockRejectedValue(new ForbiddenException('grant revoked'));
    await expect(
      h.service.append(
        auth,
        h.row().id,
        {
          'content-type': 'application/partial-upload',
          'upload-draft-interop-version': '9',
          'upload-offset': '0',
          'upload-complete': '?1',
        },
        Readable.from(['abcd']),
      ),
    ).rejects.toThrow('grant revoked');
    await expect(
      h.service.commitConnect(auth, h.row().id, {
        requestId: 'save-1',
        sha256: h.row().expectedChecksum.toString('hex'),
      }),
    ).rejects.toThrow('grant revoked');
    expect(h.inserts).toHaveLength(0);
    expect(h.uploads.publish).not.toHaveBeenCalled();
  });

  it('uses the persisted capture UUID for a recoverable creation URI and refuses that mode on normal uploads', async () => {
    const harness = setup();
    const id = randomUUID();
    const captureAuth = { ...auth, apiKey: { id: 'capture-key', permissions: [] } };
    const create = vi.fn((resourceId: string, _owner: string, input: { metadata: AssetUploadResource['metadata'] }) => {
      harness.mutate({ id: resourceId, metadata: input.metadata });
      return Promise.resolve(harness.row());
    });
    Object.assign(harness.uploads, { create });
    harness.service['receive'] = () => Promise.resolve({ resource: harness.row() });
    const headers = {
      'upload-draft-interop-version': '9',
      'upload-complete': '?0',
      'upload-length': '4',
      'content-type': 'image/jpeg',
      'repr-digest': `sha-256=:${harness.row().expectedChecksum.toString('base64')}:`,
      'asset-metadata': Buffer.from(
        JSON.stringify({
          filename: 'capture.jpg',
          fileCreatedAt: new Date().toISOString(),
          fileModifiedAt: new Date().toISOString(),
          publication: 'capture',
          captureId: id,
          libraryScope: 'design',
        }),
      ).toString('base64url'),
    };
    const resume = vi.fn();
    await harness.service.create(captureAuth, headers, Readable.from([]), resume, 'capture');
    // FL-813: a capture is its owner's own new save, not a backup of something they deleted
    expect(harness.media.refuseDeletedByOwner).not.toHaveBeenCalled();
    expect(resume).toHaveBeenCalledWith(
      expect.objectContaining({
        id,
        metadata: expect.objectContaining({ captureActor: 'key:capture-key', captureId: id }),
      }),
    );
    await expect(harness.service.create(captureAuth, headers, Readable.from([]), resume)).rejects.toThrow(
      'Upload publication mode does not match',
    );
    expect(create).toHaveBeenCalledTimes(1);
  });

  it('holds verified capture bytes without publishing or restoring a personal original', async () => {
    const harness = setup();
    const captureAuth = { ...auth, apiKey: { id: 'capture-key', permissions: [] } };
    harness.mutate({
      state: 'verified',
      finalPath: join(folder, 'verified.jpg'),
      verifiedChecksum: createHash('sha256').update('abcd').digest(),
      legacyChecksum: createHash('sha1').update('abcd').digest(),
      metadata: {
        ...harness.row().metadata,
        publication: 'capture',
        captureId: harness.row().id,
        captureActor: 'key:capture-key',
        libraryScope: 'design',
      } as never,
    });
    const outcome = await harness.service.result(captureAuth, harness.row().id);
    expect(outcome.resource.state).toBe('verified');
    expect(outcome.result).toBeUndefined();
    expect(harness.uploads.publish).not.toHaveBeenCalled();
    expect(harness.media.restoreLostOriginal).not.toHaveBeenCalled();
  });

  it('refuses a capture resource to another key even for the same account', async () => {
    const harness = setup();
    harness.mutate({
      metadata: {
        ...harness.row().metadata,
        publication: 'capture',
        captureId: harness.row().id,
        captureActor: 'key:first-key',
        libraryScope: 'design',
      } as never,
    });
    await expect(
      harness.service.head({ ...auth, apiKey: { id: 'other-key', permissions: [] } }, harness.row().id),
    ).rejects.toThrow('Capture unavailable');
  });

  it('does not let background recovery publish an unfinished capture without its receipt transaction', async () => {
    const harness = setup();
    harness.mutate({
      state: 'verified',
      metadata: {
        ...harness.row().metadata,
        publication: 'capture',
        captureId: harness.row().id,
        captureActor: 'key:first-key',
        libraryScope: 'design',
      } as never,
    });
    Object.assign(harness.uploads, {
      recoverable: vi.fn().mockResolvedValue([harness.row()]),
      owner: vi.fn().mockResolvedValue(auth.user),
      cleanupCandidates: vi.fn().mockResolvedValue([]),
    });
    await harness.service['recover']();
    expect(harness.rateLimits.claimUploadStream).not.toHaveBeenCalled();
    expect(harness.uploads.publish).not.toHaveBeenCalled();
  });

  it('stops a cancelled capture before media preparation or publication', async () => {
    const harness = setup();
    const captureAuth = { ...auth, apiKey: { id: 'capture-key', permissions: [] } };
    harness.mutate({
      state: 'verified',
      metadata: {
        ...harness.row().metadata,
        publication: 'capture',
        captureId: harness.row().id,
        captureActor: 'key:capture-key',
        libraryScope: 'design',
      } as never,
    });
    harness.captures.assertNotCancelled.mockRejectedValue(new ConflictException('Capture was cancelled'));
    const publish = vi.fn();
    await expect(
      harness.service.commitCapture(
        captureAuth,
        harness.row().id,
        harness.row().expectedChecksum.toString('hex'),
        publish,
      ),
    ).rejects.toThrow('cancelled');
    expect(publish).not.toHaveBeenCalled();
    expect(harness.media.prepareUploadAsset).not.toHaveBeenCalled();
    expect(harness.uploads.publish).not.toHaveBeenCalled();
  });
  it('publishes capture bytes only inside the metadata and receipt callback transaction', async () => {
    const harness = setup();
    const captureAuth = { ...auth, apiKey: { id: 'capture-key', permissions: [] } };
    harness.mutate({
      state: 'verified',
      finalPath: join(folder, 'verified.jpg'),
      verifiedChecksum: createHash('sha256').update('abcd').digest(),
      legacyChecksum: createHash('sha1').update('abcd').digest(),
      metadata: {
        ...harness.row().metadata,
        publication: 'capture',
        captureId: harness.row().id,
        captureActor: 'key:capture-key',
        libraryScope: 'design',
      } as never,
    });
    harness.uploads.publish.mockImplementation(() => {
      expect(harness.isLocked()).toBe(true);
      harness.mutate({ state: 'published', ingested: true, resultAssetId: 'asset', resultStatus: 'created' });
      return Promise.resolve(harness.row());
    });
    const commit = vi.fn(async (_tx, publish) => {
      expect(harness.isLocked()).toBe(true);
      expect(await publish()).toEqual({ id: 'asset', status: 'created' });
      return 'saved-receipt';
    });
    expect(
      await harness.service.commitCapture(
        captureAuth,
        harness.row().id,
        harness.row().expectedChecksum.toString('hex'),
        commit,
      ),
    ).toBe('saved-receipt');
    expect(commit).toHaveBeenCalledTimes(1);
    // FL-1472: asked first, and no photo had these bytes lost or damaged
    expect(harness.media.restoreLostOriginal).toHaveBeenCalledTimes(1);
  });
  it('puts a capture of a lost or damaged photo back under it instead of publishing a new asset (FL-1472)', async () => {
    const harness = setup();
    const captureAuth = { ...auth, apiKey: { id: 'capture-key', permissions: [] } };
    harness.mutate({
      state: 'verified',
      finalPath: join(folder, 'verified.jpg'),
      verifiedChecksum: createHash('sha256').update('abcd').digest(),
      legacyChecksum: createHash('sha1').update('abcd').digest(),
      metadata: {
        ...harness.row().metadata,
        publication: 'capture',
        captureId: harness.row().id,
        captureActor: 'key:capture-key',
        libraryScope: 'design',
      } as never,
    });
    harness.media.restoreLostOriginal.mockResolvedValue({ id: 'lost-asset', visible: true });
    harness.uploads.publishRestored.mockImplementation(() => {
      harness.mutate({ state: 'published', ingested: true, resultAssetId: 'lost-asset', resultStatus: 'created' });
      return Promise.resolve(harness.row());
    });
    const commit = vi.fn(async (_tx, publish) => {
      expect(await publish()).toEqual({ id: 'lost-asset', status: 'created' });
      return 'saved-receipt';
    });
    await harness.service.commitCapture(
      captureAuth,
      harness.row().id,
      harness.row().expectedChecksum.toString('hex'),
      commit,
    );
    expect(harness.uploads.publishRestored).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      'lost-asset',
      true,
    );
    expect(harness.uploads.publish).not.toHaveBeenCalled();
  });

  const folderAuth = { user: { id: 'owner' }, session: { id: 'photo-session' } } as AuthDto;
  const folderIdentity = { kind: 'folder' as const, sourceId: randomUUID(), runId: randomUUID(), itemId: randomUUID() };
  const bindFolder = (harness: ReturnType<typeof setup>) =>
    harness.mutate({
      metadata: { ...harness.row().metadata, sourceIdentity: folderIdentity },
    });
  it('refuses folder reads and bytes without a live photo session or after source revocation', async () => {
    const harness = setup();
    bindFolder(harness);
    await expect(harness.service.head(auth, harness.row().id)).rejects.toThrow();
    expect(harness.sources.assertUpload).not.toHaveBeenCalled();
    harness.sources.assertUpload.mockRejectedValue(new ConflictException('source revoked'));
    await expect(harness.service.head(folderAuth, harness.row().id)).rejects.toThrow('source revoked');
    let read = false;
    const input = Readable.from(
      (function* () {
        read = true;
        yield Buffer.from('abcd');
      })(),
    );
    await expect(harness.service['receive'](folderAuth, harness.row().id, input, 0, false)).rejects.toThrow(
      'source revoked',
    );
    expect(read).toBe(false);
    expect(harness.inserts).toHaveLength(0);
  });
  describe('items the owner deleted are not uploaded again (FL-813)', () => {
    const deletedByOwner = () => new ConflictException({ message: 'deleted_by_owner', code: 'deleted_by_owner' });

    it('refuses the upload before a resource or any bytes exist', async () => {
      const harness = setup();
      const create = vi.fn();
      Object.assign(harness.uploads, { create });
      harness.media.refuseDeletedByOwner.mockRejectedValue(deletedByOwner());
      const headers = {
        'upload-draft-interop-version': '9',
        'upload-complete': '?0',
        'upload-length': '4',
        'content-type': 'image/jpeg',
        'repr-digest': `sha-256=:${harness.row().expectedChecksum.toString('base64')}:`,
        'asset-metadata': Buffer.from(
          JSON.stringify({
            filename: 'deleted.jpg',
            fileCreatedAt: new Date().toISOString(),
            fileModifiedAt: new Date().toISOString(),
          }),
        ).toString('base64url'),
      };
      const resume = vi.fn();

      await expect(harness.service.create(auth, headers, Readable.from([]), resume)).rejects.toMatchObject({
        status: 409,
        response: { code: 'deleted_by_owner' },
      });

      expect(harness.media.refuseDeletedByOwner).toHaveBeenCalledWith(auth, [harness.row().expectedChecksum]);
      expect(create).not.toHaveBeenCalled();
      expect(resume).not.toHaveBeenCalled();
    });

    it('refuses publication with the verified digests, and cancels the upload so its bytes are swept', async () => {
      const harness = setup();
      const legacyChecksum = Buffer.alloc(20, 3);
      harness.mutate({
        state: 'verified',
        offset: 4,
        finalPath: join(folder, 'verified.jpg'),
        verifiedChecksum: harness.row().expectedChecksum,
        legacyChecksum,
      });
      harness.media.refuseDeletedByOwner.mockRejectedValue(deletedByOwner());

      await expect(harness.service.result(auth, harness.row().id)).rejects.toMatchObject({
        status: 409,
        response: { code: 'deleted_by_owner' },
      });

      expect(harness.media.refuseDeletedByOwner).toHaveBeenCalledWith(auth, [
        harness.row().expectedChecksum,
        legacyChecksum,
      ]);
      expect(harness.media.prepareUploadAsset).not.toHaveBeenCalled();
      expect(harness.media.restoreLostOriginal).not.toHaveBeenCalled();
      expect(harness.uploads.publish).not.toHaveBeenCalled();
      expect(harness.row().state).toBe('cancelled');
    });

    it('publishes as before when the item is not on the list', async () => {
      const harness = setup();
      harness.mutate({
        state: 'verified',
        offset: 4,
        finalPath: join(folder, 'verified.jpg'),
        verifiedChecksum: harness.row().expectedChecksum,
        legacyChecksum: Buffer.alloc(20),
      });

      await harness.service.result(auth, harness.row().id);

      expect(harness.media.refuseDeletedByOwner).toHaveBeenCalledTimes(1);
      expect(harness.uploads.publish).toHaveBeenCalledTimes(1);
      expect(harness.row().state).toBe('published');
    });
  });

  it('restores a lost original from a verified upload instead of publishing a new asset', async () => {
    const harness = setup();
    const finalPath = join(folder, 'verified.jpg');
    harness.mutate({
      state: 'verified',
      offset: 4,
      finalPath,
      verifiedChecksum: harness.row().expectedChecksum,
      legacyChecksum: Buffer.alloc(20),
    });
    harness.media.restoreLostOriginal.mockResolvedValue({ id: 'lost-asset', visible: true });
    harness.media.getUploadAssetIdByChecksum.mockResolvedValue({ id: 'lost-asset' });
    await expect(harness.service.result(auth, harness.row().id)).resolves.toMatchObject({
      result: { id: 'lost-asset', status: AssetMediaStatus.CREATED },
    });
    expect(harness.uploads.publish).not.toHaveBeenCalled();
    expect(harness.uploads.claimIngestion).not.toHaveBeenCalled();
    expect(harness.media.restoreLostOriginal).toHaveBeenCalledWith(
      auth,
      expect.anything(),
      expect.objectContaining({ originalPath: finalPath }),
    );
  });

  it('answers with the photo while Library care still has its put-back queued (FL-1472)', async () => {
    const harness = setup();
    harness.mutate({
      state: 'verified',
      offset: 4,
      finalPath: join(folder, 'verified.jpg'),
      verifiedChecksum: harness.row().expectedChecksum,
      legacyChecksum: Buffer.alloc(20),
    });
    harness.media.restoreLostOriginal.mockResolvedValue({ id: 'damaged-asset', visible: true });
    // the damaged photo does not have these bytes yet, so no checksum lookup finds it
    harness.media.getUploadAssetIdByChecksum.mockResolvedValue(undefined as never);
    harness.media.canSeeUploadResult.mockResolvedValue(true);
    await expect(harness.service.result(auth, harness.row().id)).resolves.toMatchObject({
      result: { id: 'damaged-asset', status: AssetMediaStatus.CREATED },
    });
    expect(harness.media.canSeeUploadResult).toHaveBeenCalledWith(auth, 'damaged-asset');
  });

  it('answers a session that may not see the photo (it became Locked) with no id (FL-1472)', async () => {
    const harness = setup();
    harness.mutate({
      state: 'verified',
      offset: 4,
      finalPath: join(folder, 'verified.jpg'),
      verifiedChecksum: harness.row().expectedChecksum,
      legacyChecksum: Buffer.alloc(20),
    });
    harness.media.restoreLostOriginal.mockResolvedValue({ id: 'damaged-asset', visible: true });
    harness.media.getUploadAssetIdByChecksum.mockResolvedValue(undefined as never);
    // published as visible; Locked since, so this session's check by id says no
    harness.media.canSeeUploadResult.mockResolvedValue(false);
    await expect(harness.service.result(auth, harness.row().id)).resolves.toMatchObject({
      result: { id: '00000000-0000-0000-0000-000000000000', status: AssetMediaStatus.CREATED },
    });
  });

  it('rechecks source authority inside publication after media preparation', async () => {
    const harness = setup();
    bindFolder(harness);
    harness.mutate({
      state: 'verified',
      offset: 4,
      finalPath: join(folder, 'verified.jpg'),
      verifiedChecksum: harness.row().expectedChecksum,
      legacyChecksum: Buffer.alloc(20),
    });
    harness.media.prepareUploadAsset.mockImplementation(() => {
      harness.sources.assertUpload.mockRejectedValue(new ConflictException('revoked during preparation'));
      return Promise.resolve({});
    });
    await expect(harness.service.result(folderAuth, harness.row().id)).rejects.toThrow('revoked during preparation');
    expect(harness.uploads.publish).not.toHaveBeenCalled();
    expect(harness.row().state).toBe('verified');
  });
  it('does not acknowledge bytes when a folder is revoked during the request body', async () => {
    const harness = setup();
    bindFolder(harness);
    const input = Readable.from(
      (function* () {
        yield Buffer.from('ab');
        harness.sources.assertUpload.mockRejectedValue(new ConflictException('source revoked'));
        yield Buffer.from('cd');
      })(),
    );
    await expect(harness.service['receive'](folderAuth, harness.row().id, input, 0, false)).rejects.toThrow(
      'source revoked',
    );
    expect(harness.inserts).toHaveLength(0);
    expect(harness.row().offset).toBe(0);
  });
  it('awaits the durable local-effect wake after an edit publication before acknowledging it', async () => {
    const harness = setup();
    harness.mutate({
      state: 'published',
      ingested: true,
      metadata: {
        ...harness.row().metadata,
        sourceIdentity: { kind: 'icloud', cloudIdentifier: 'fixture', role: 'edit-render', editVersion: 'opaque' },
      },
    });
    const entered = Promise.withResolvers<void>(),
      release = Promise.withResolvers<void>();
    harness.uploads.enqueueLocalEffects.mockImplementation(async () => {
      expect(harness.isLocked()).toBe(false);
      entered.resolve();
      await release.promise;
      return 1;
    });
    let complete = false;
    const pending = harness.service['finalize'](auth, harness.row().id, () => Promise.resolve()).then(() => {
      complete = true;
    });
    await entered.promise;
    expect(complete).toBe(false);
    release.resolve();
    await pending;
    expect(harness.uploads.enqueueLocalEffects).toHaveBeenCalledOnce();
  });
  it('propagates a failed postcommit edit wake and repeats it without publishing again', async () => {
    const harness = setup();
    harness.mutate({
      state: 'published',
      ingested: true,
      metadata: {
        ...harness.row().metadata,
        sourceIdentity: { kind: 'icloud', cloudIdentifier: 'fixture', role: 'edit-render', editVersion: 'opaque' },
      },
    });
    harness.uploads.enqueueLocalEffects.mockRejectedValueOnce(new Error('queue unavailable'));
    await expect(harness.service['finalize'](auth, harness.row().id, () => Promise.resolve())).rejects.toThrow(
      'queue unavailable',
    );
    expect(harness.row().state).toBe('published');
    await harness.service['finalize'](auth, harness.row().id, () => Promise.resolve());
    expect(harness.uploads.publish).not.toHaveBeenCalled();
    expect(harness.uploads.enqueueLocalEffects).toHaveBeenCalledTimes(2);
  });
  it.runIf(process.env.FL285_VOLUME_FOLDER)(
    'retains the acknowledged prefix when a real constrained volume runs out of space',
    async () => {
      const harness = setup();
      harness.mutate({ expectedSize: null, maxSize: 64 * 2 ** 20, maxAppendSize: 64 * 2 ** 20 });
      const storage = new StorageRepository({ setContext: vi.fn() } as never);
      const disk = await storage.checkDiskUsage(folder);
      expect(disk.available).toBeLessThanOrEqual(32 * 2 ** 20);
      expect(disk.available).toBeGreaterThan(2 ** 20);
      harness.storage.checkDiskUsage.mockImplementation(() => storage.checkDiskUsage(folder));
      expect((await harness.service.limits()).maxSize).toBe(Math.floor(disk.available / 2));
      await harness.service['receive'](auth, harness.row().id, Readable.from([Buffer.from('ab')]), 0, false);
      const files = await readdir(folder);
      await expect(
        harness.service['receive'](
          auth,
          harness.row().id,
          Readable.from(
            (function* () {
              const chunk = Buffer.alloc(2 ** 20);
              for (let index = 0; index < 64; index++) yield chunk;
            })(),
          ),
          2,
          false,
        ),
      ).rejects.toMatchObject({ status: 507 });
      expect(harness.row().offset).toBe(2);
      expect(harness.inserts).toHaveLength(1);
      expect(await readdir(folder)).toEqual(files);
      await harness.service['receive'](auth, harness.row().id, Readable.from([Buffer.from('cd')]), 2, false);
      expect(harness.row().offset).toBe(4);
    },
  );

  it('resumes persisted parts after service replacement and a temporary storage refusal without publishing twice', async () => {
    const harness = setup();
    harness.uploads.parts.mockImplementation(() => Promise.resolve(harness.inserts));
    await harness.service['receive'](auth, harness.row().id, Readable.from([Buffer.from('ab')]), 0, false);
    await harness.service.onShutdown();
    const replacement = new AssetUploadResourceService(
      harness.uploads as never,
      harness.media as never,
      {} as never,
      {} as never,
      harness.storage as never,
      harness.physical as never,
      { warn: vi.fn() } as never,
      harness.rateLimits as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
    );
    vi.spyOn(replacement as unknown as { owner: (auth: AuthDto) => Promise<string> }, 'owner').mockResolvedValue(
      'owner',
    );
    vi.spyOn(replacement as unknown as { folder: (id: string) => string }, 'folder').mockReturnValue(folder);
    harness.storage.checkDiskUsage.mockResolvedValue({ available: 5 });
    const append = {
      'upload-draft-interop-version': '9',
      'content-type': 'application/partial-upload',
      'upload-offset': '2',
      'upload-complete': '?1',
    };
    await expect(
      replacement.append(auth, harness.row().id, append, Readable.from([Buffer.from('cd')])),
    ).rejects.toMatchObject({ status: 507 });
    expect((await replacement.head(auth, harness.row().id)).offset).toBe(2);
    expect(harness.inserts).toHaveLength(1);
    // The replacement advertises a smaller ceiling for NEW resources; the persisted resource still completes.
    harness.storage.checkDiskUsage.mockResolvedValue({ available: 6 });
    expect((await replacement.limits()).maxSize).toBe(3);
    const outcome = await replacement.append(auth, harness.row().id, append, Readable.from([Buffer.from('cd')]));
    expect(outcome.resource).toMatchObject({ offset: 4, state: 'published', ingested: true, maxSize: 8 });
    expect(outcome.resource.verifiedChecksum).toEqual(createHash('sha256').update('abcd').digest());
    await replacement.append(auth, harness.row().id, { ...append, 'upload-offset': '4' }, Readable.from([]));
    expect(harness.uploads.publish).toHaveBeenCalledOnce();
    expect(harness.inserts).toHaveLength(2);
  });

  it('retries lost final responses through the real empty PATCH wire without creating another asset', async () => {
    const harness = setup();
    harness.mutate({
      state: 'published',
      offset: 4,
      resultAssetId: 'asset',
      resultStatus: 'created',
      ingested: false,
      verifiedChecksum: createHash('sha256').update('abcd').digest(),
    });
    const controller = new AssetUploadResourceController(harness.service, undefined as never);
    const app = express();
    app.patch('/uploads/test', (req, res) => {
      void controller.appendAssetUploadResource(auth, { id: harness.row().id }, req, res).catch((error: unknown) => {
        if (error instanceof HttpException) {
          res.status(error.getStatus()).json(error.getResponse());
        } else {
          res.status(500).end();
        }
      });
    });
    const server = createServer(app);
    await new Promise<void>((resolve) => {
      server.listen(0, '127.0.0.1', resolve);
    });
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/uploads/test`;
    const request = {
      method: 'PATCH',
      headers: {
        'Content-Type': 'application/partial-upload',
        'Upload-Draft-Interop-Version': '9',
        'Upload-Complete': '?1',
        'Upload-Offset': '4',
      },
    };
    try {
      const pending = await fetch(url, request);
      expect(pending.status).toBe(202);
      expect(pending.headers.get('Upload-Complete')).toBe('?0');
      expect(pending.headers.get('Upload-Offset')).toBe('4');
      harness.mutate({ ingested: true });
      const complete = await fetch(url, request);
      expect(complete.status).toBe(200);
      expect(complete.headers.get('Upload-Complete')).toBe('?1');
      expect(await complete.json()).toEqual({
        id: 'asset',
        status: 'created',
        sha256: createHash('sha256').update('abcd').digest('hex'),
      });
      expect((await fetch(url, { ...request, body: 'x' })).status).toBe(413);
      expect(harness.uploads.publish).not.toHaveBeenCalled();
      expect(harness.inserts).toHaveLength(0);
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
      });
    }
  });

  it('allows only one simultaneous real byte stream per resource and releases it after failure', async () => {
    const harness = setup();
    const { promise: gate, resolve: resume } = Promise.withResolvers<void>();
    const { promise: started, resolve: entered } = Promise.withResolvers<void>();
    const first = harness.service['receive'](
      auth,
      harness.row().id,
      Readable.from(
        (async function* () {
          entered();
          await gate;
          yield Buffer.from('ab');
        })(),
      ),
      0,
      false,
    );
    await started;
    await expect(
      harness.service['receive'](auth, harness.row().id, Readable.from([Buffer.from('cd')]), 0, false),
    ).rejects.toThrow('active request');
    expect(await readdir(folder)).toHaveLength(1);
    resume();
    await first;
    await expect(
      harness.service['receive'](auth, harness.row().id, Readable.from([Buffer.from('cd')]), 2, false),
    ).resolves.toMatchObject({ resource: { offset: 4 } });
    expect(harness.rateLimits.releaseUploadStream).toHaveBeenCalledTimes(2);
  });

  it('fails closed without creating scratch when PostgreSQL admission is unavailable', async () => {
    const harness = setup();
    harness.rateLimits.claimUploadStream.mockRejectedValue(new Error('database unavailable'));
    await expect(
      harness.service['receive'](auth, harness.row().id, Readable.from([Buffer.from('ab')]), 0, false),
    ).rejects.toThrow('admission unavailable');
    expect(await readdir(folder)).toHaveLength(0);
    expect(harness.inserts).toHaveLength(0);
  });

  it('never acknowledges a fsynced attempt whose admission token became stale', async () => {
    const harness = setup();
    harness.rateLimits.isUploadStreamCurrent.mockResolvedValue(false);
    await expect(
      harness.service['receive'](auth, harness.row().id, Readable.from([Buffer.from('ab')]), 0, false),
    ).rejects.toThrow('admission expired');
    expect(harness.inserts).toHaveLength(0);
    expect(harness.row().offset).toBe(0);
    expect(harness.rateLimits.releaseUploadStream).toHaveBeenCalledOnce();
  });

  it.each(['finalizing', 'verified', 'published'] as const)(
    'retries the same %s finalization with an exact-offset empty completion',
    async (state) => {
      const harness = setup();
      harness.mutate({ state, offset: 4 });
      const pending = { resource: harness.row() };
      const result = vi
        .spyOn(harness.service as unknown as { resolveResult: AssetUploadResourceService['result'] }, 'resolveResult')
        .mockResolvedValue(pending);
      expect(await harness.service['receive'](auth, harness.row().id, Readable.from([]), 4, true)).toEqual(pending);
      expect(result).toHaveBeenCalledExactlyOnceWith(auth, harness.row().id, expect.any(Function));
      expect(harness.uploads.locked).not.toHaveBeenCalled();
      expect(harness.inserts).toHaveLength(0);
    },
  );

  it('never discards additional bytes during a pending completion retry', async () => {
    const harness = setup();
    harness.mutate({ state: 'verified', offset: 4 });
    const result = vi.spyOn(
      harness.service as unknown as { resolveResult: AssetUploadResourceService['result'] },
      'resolveResult',
    );
    await expect(
      harness.service['receive'](auth, harness.row().id, Readable.from([Buffer.from('x')]), 4, true),
    ).rejects.toThrow('Upload part exceeds');
    expect(result).not.toHaveBeenCalled();
    expect(harness.inserts).toHaveLength(0);
  });

  it('streams and fsyncs an interrupted prefix before the short manifest transaction', async () => {
    const harness = setup();
    const input = Readable.from(
      (function* () {
        expect(harness.isLocked()).toBe(false);
        yield Buffer.from('ab');
        expect(harness.isLocked()).toBe(false);
        throw new Error('connection lost');
      })(),
    );
    const outcome = await harness.service['receive'](auth, harness.row().id, input, 0, false);
    expect(outcome.resource.offset).toBe(2);
    expect(harness.inserts).toHaveLength(1);
  });

  it('refuses a racing offset advance after streaming without acknowledging its scratch', async () => {
    const harness = setup();
    const input = Readable.from(
      (function* () {
        yield Buffer.from('ab');
        harness.mutate({ offset: 1 });
      })(),
    );
    await expect(harness.service['receive'](auth, harness.row().id, input, 0, false)).rejects.toBeInstanceOf(
      ConflictException,
    );
    expect(harness.inserts).toHaveLength(0);
    expect(harness.row().offset).toBe(1);
    expect(await readdir(folder)).toHaveLength(1); // private, unacknowledged scratch remains sweepable
  });

  it('duplicate recovery waits for original ingestion without claiming or repeating sideeffects', async () => {
    const harness = setup();
    harness.mutate({ state: 'published', ingested: false, resultStatus: 'duplicate' });
    await harness.service['ingest'](auth, harness.row());
    expect(harness.uploads.completeDuplicate).toHaveBeenCalledWith(harness.row().id, auth.user.id);
    expect(harness.uploads.claimIngestion).not.toHaveBeenCalled();
  });

  it('refuses completed results when a current filesystem reference check fails', async () => {
    const harness = setup();
    const part = await writeAssetUploadPart(folder, Readable.from([Buffer.from('abcd')]), 4);
    harness.mutate({ state: 'published', ingested: true, offset: 4 });
    harness.physical.deleteUnreferencedPath.mockRejectedValueOnce(new Error('reference database unavailable'));
    await expect(harness.service['finalize'](auth, harness.row().id, () => Promise.resolve())).rejects.toThrow(
      'reference database unavailable',
    );
    expect(await readdir(folder)).toEqual([part.path.split('/').at(-1)]);
    expect(harness.storage.unlink).not.toHaveBeenCalled();
    expect(harness.row().offset).toBe(4);
  });

  it('refuses cleanup after the admission token expires without removing any private file', async () => {
    const harness = setup();
    const part = await writeAssetUploadPart(folder, Readable.from([Buffer.from('abcd')]), 4);
    harness.mutate({ state: 'published', ingested: true, offset: 4 });
    await expect(
      harness.service['finalize'](auth, harness.row().id, () => Promise.reject(new ConflictException('expired token'))),
    ).rejects.toThrow('expired token');
    expect(await readdir(folder)).toEqual([part.path.split('/').at(-1)]);
    expect(harness.physical.deleteUnreferencedPath).not.toHaveBeenCalled();
  });

  it('assembles and hashes acknowledged parts and applies timestamps outside the pool', async () => {
    const harness = setup();
    const part = await writeAssetUploadPart(folder, Readable.from([Buffer.from('abcd')]), 4);
    harness.mutate({ state: 'finalizing', offset: 4 });
    harness.uploads.parts.mockImplementation(() => {
      expect(harness.isLocked()).toBe(false);
      return Promise.resolve([{ path: part.path, size: 4, offset: 0 }]);
    });
    const result = await harness.service['finalize'](auth, harness.row().id, () => Promise.resolve());
    expect(result.state).toBe('published');
    expect(harness.storage.utimes).toHaveBeenCalledOnce();
    expect(await readdir(folder)).toEqual([harness.row().finalPath!.split('/').at(-1)]);
    expect(harness.row().verifiedChecksum).toEqual(createHash('sha256').update('abcd').digest());
  });
  it('verifies a declared Live Photo half without preparing or publishing an independent asset', async () => {
    const harness = setup();
    const part = await writeAssetUploadPart(folder, Readable.from([Buffer.from('abcd')]), 4);
    harness.mutate({
      state: 'pair-finalizing',
      offset: 4,
      metadata: { ...harness.row().metadata, publication: 'live-photo' } as AssetUploadResource['metadata'],
    });
    harness.uploads.parts.mockResolvedValue([{ path: part.path, size: 4, offset: 0 }]);
    const result = await harness.service['finalize'](auth, harness.row().id, () => Promise.resolve());
    expect(result.state).toBe('pair-verified');
    expect(result.verifiedChecksum).toEqual(createHash('sha256').update('abcd').digest());
    expect(harness.uploads.publish).not.toHaveBeenCalled();
  });
  it('appends declared pair bytes only through held states and hashes them without publication', async () => {
    const harness = setup();
    harness.mutate({ state: 'pair-receiving', metadata: { ...harness.row().metadata, publication: 'live-photo' } });
    harness.uploads.parts.mockImplementation(() => Promise.resolve(harness.inserts));
    const outcome = await harness.service['receive'](
      auth,
      harness.row().id,
      Readable.from([Buffer.from('abcd')]),
      0,
      true,
      4,
    );
    expect(outcome.resource.state).toBe('pair-verified');
    expect(outcome.resource.verifiedChecksum).toEqual(createHash('sha256').update('abcd').digest());
    expect(outcome.result).toBeUndefined();
    expect(harness.uploads.publish).not.toHaveBeenCalled();
    expect(harness.uploads.claimIngestion).not.toHaveBeenCalled();
  });

  it('standalone result leaves a held verified half private and does not invoke publication or ingestion', async () => {
    const harness = setup();
    harness.mutate({
      state: 'pair-verified',
      offset: 4,
      expectedSize: 4,
      verifiedChecksum: harness.row().expectedChecksum,
      metadata: { ...harness.row().metadata, publication: 'live-photo' },
    });
    const outcome = await harness.service.result(auth, harness.row().id);
    expect(outcome.resource.state).toBe('pair-verified');
    expect(outcome.result).toBeUndefined();
    expect(harness.uploads.publish).not.toHaveBeenCalled();
    expect(harness.uploads.claimIngestion).not.toHaveBeenCalled();
  });

  it('refuses same-resource pair commit before acquiring an upload admission', async () => {
    const harness = setup();
    await expect(
      harness.service.commitLivePhoto(auth, {
        stillResourceId: harness.row().id,
        videoResourceId: harness.row().id,
      }),
    ).rejects.toThrow('Distinct resources');
    expect(harness.rateLimits.claimUploadStream).not.toHaveBeenCalled();
  });

  it('refuses undeclared resources before finalize can publish either half', async () => {
    const harness = setup();
    const finalize = vi.spyOn(harness.service as never, 'finalize' as never);
    // Per-resource admissions are independent in production; both claims succeed in this control-flow test.
    harness.rateLimits.claimUploadStream.mockResolvedValue(true);
    await expect(
      harness.service.commitLivePhoto(auth, {
        stillResourceId: harness.row().id,
        videoResourceId: randomUUID(),
      }),
    ).rejects.toThrow('Both resources must declare Live Photo');
    expect(finalize).not.toHaveBeenCalled();
    expect(harness.uploads.publish).not.toHaveBeenCalled();
    expect(harness.rateLimits.releaseUploadStream).toHaveBeenCalledTimes(2);
  });
  it('withholds HEAD and result completion for an ingested half whose sibling is still pending', async () => {
    const harness = setup();
    harness.mutate({
      state: 'published',
      ingested: true,
      metadata: { ...harness.row().metadata, publication: 'live-photo' },
    });
    expect((await harness.service.head(auth, harness.row().id)).ingested).toBe(false);
    const outcome = await harness.service.result(auth, harness.row().id);
    expect(outcome.result).toBeUndefined();
    expect(outcome.resource.ingested).toBe(false);
    harness.uploads.livePhotoPairIngested.mockResolvedValue(true);
    expect((await harness.service.head(auth, harness.row().id)).ingested).toBe(true);
  });
  it('refuses pair publication after either shared admission expires', async () => {
    const harness = setup();
    harness.mutate({
      state: 'pair-verified',
      finalPath: '/private/test.jpg',
      verifiedChecksum: harness.row().expectedChecksum,
      legacyChecksum: Buffer.alloc(20),
      metadata: { ...harness.row().metadata, publication: 'live-photo' },
    });
    harness.rateLimits.claimUploadStream.mockResolvedValue(true);
    harness.rateLimits.isUploadStreamCurrent.mockResolvedValue(false);
    await expect(
      harness.service.commitLivePhoto(auth, {
        stillResourceId: harness.row().id,
        videoResourceId: randomUUID(),
      }),
    ).rejects.toThrow('Upload admission expired');
    expect(harness.uploads.publishLivePhoto).not.toHaveBeenCalled();
    expect(harness.uploads.lockedMany).not.toHaveBeenCalled();
    expect(harness.rateLimits.releaseUploadStream).toHaveBeenCalledTimes(2);
  });
});

describe('Live Photo required postcommit ingestion', () => {
  it('withholds success on one-half ingestion failure and retries only the unfinished half', async () => {
    const ownerId = randomUUID();
    const auth = { user: { id: ownerId } } as AuthDto;
    const rows = ['still.jpg', 'motion.mov'].map((filename) => ({
      id: randomUUID(),
      ownerId,
      state: 'pair-verified',
      offset: 4,
      ingested: false,
      resultAssetId: randomUUID(),
      resultStatus: 'created',
      finalPath: `/private/${filename}`,
      expectedChecksum: createHash('sha256').update(filename).digest(),
      verifiedChecksum: createHash('sha256').update(filename).digest(),
      legacyChecksum: Buffer.alloc(20),
      metadata: { filename, fileCreatedAt: new Date(), fileModifiedAt: new Date(), publication: 'live-photo' },
    })) as AssetUploadResource[];
    const rowFor = (id: string) => rows.find((row) => row.id === id)!;
    const uploads = {
      get: vi.fn((id: string) => Promise.resolve(rowFor(id))),
      lockedMany: vi.fn((_ids, _owner, callback) => callback({}, rows)),
      publishLivePhoto: vi.fn(() => {
        for (const row of rows) {
          row.state = 'published';
        }
        return Promise.resolve({ still: rows[0], video: rows[1] });
      }),
      claimIngestion: vi.fn((id: string) => Promise.resolve(rowFor(id))),
      checkIngestion: vi.fn(() => Promise.resolve()),
      completeIngestion: vi.fn((id: string) => {
        rowFor(id).ingested = true;
        return Promise.resolve();
      }),
      livePhotoPairIngested: vi.fn(() => Promise.resolve(rows.every((row) => row.ingested))),
    };
    const media = {
      refuseDeletedByOwner: vi.fn(() => Promise.resolve()),
      prepareUploadAsset: vi.fn(() => Promise.resolve({})),
      restoreLostOriginal: vi.fn(() => Promise.resolve(undefined)),
      finishUploadAsset: vi
        .fn()
        .mockResolvedValueOnce(undefined)
        .mockRejectedValueOnce(new Error('still ingestion failed'))
        .mockResolvedValue(undefined),
      getUploadAssetIdByChecksum: vi.fn((_auth, checksum: string) =>
        Promise.resolve({ id: rows.find((row) => row.verifiedChecksum!.toString('hex') === checksum)!.resultAssetId }),
      ),
    };
    const rateLimits = {
      claimUploadStream: vi.fn(() => Promise.resolve(true)),
      isUploadStreamCurrent: vi.fn(() => Promise.resolve(true)),
      releaseUploadStream: vi.fn(() => Promise.resolve()),
    };
    const service = new AssetUploadResourceService(
      uploads as never,
      media as never,
      { getById: vi.fn((id) => Promise.resolve({ id })) } as never,
      {} as never,
      {} as never,
      {} as never,
      { warn: vi.fn() } as never,
      rateLimits as never,
      { claims: vi.fn().mockResolvedValue([]), recordDevice: vi.fn() } as never,
      {} as never,
      {} as never,
      {} as never,
    );
    vi.spyOn(service as unknown as { owner: () => Promise<string> }, 'owner').mockResolvedValue(ownerId);
    vi.spyOn(
      service as unknown as { finalize: (_auth: AuthDto, id: string) => Promise<AssetUploadResource> },
      'finalize',
    ).mockImplementation((_auth, id) => Promise.resolve(rowFor(id)));
    vi.spyOn(service as unknown as { folder: (id: string) => string }, 'folder').mockReturnValue(
      join(tmpdir(), randomUUID()),
    );
    const dto = { stillResourceId: rows[0].id, videoResourceId: rows[1].id };
    await expect(service.commitLivePhoto(auth, dto)).rejects.toThrow('still ingestion failed');
    expect(rows.map((row) => row.ingested)).toEqual([false, true]);
    expect(uploads.completeIngestion).toHaveBeenCalledTimes(1);
    const result = await service.commitLivePhoto(auth, dto);
    expect(result).toEqual({
      still: { id: rows[0].resultAssetId, status: 'created', sha256: rows[0].verifiedChecksum!.toString('hex') },
      video: { id: rows[1].resultAssetId, status: 'created', sha256: rows[1].verifiedChecksum!.toString('hex') },
    });
    expect(media.finishUploadAsset).toHaveBeenCalledTimes(3);
    await expect(service.commitLivePhoto(auth, dto)).resolves.toEqual(result);
    expect(media.finishUploadAsset).toHaveBeenCalledTimes(3);
    expect(rateLimits.releaseUploadStream).toHaveBeenCalledTimes(6);
  });
});

describe('iCloud source identity on resumable uploads (FL-296)', () => {
  const ASSET = '32A01DD9-75DF-41B2-8773-80C153D73A5A';
  const MASTER = 'AQohY6yKZR0+tXlMi9FUQ82zySGo';
  const setup = (claims: Array<{ id: string; holder: string }> = []) => {
    const identities = {
      claims: vi.fn().mockResolvedValue(claims.map((claim) => ({ ...claim, cplAssetRecordName: ASSET }))),
      recordDevice: vi.fn(),
      ownsDevice: vi.fn((_owner: string, key: string) => Promise.resolve(key !== 'stranger-key')),
    };
    const logger = { warn: vi.fn() };
    const service = new AssetUploadResourceService(
      ...(Array.from({ length: 6 }, () => ({})) as never as [never, never, never, never, never, never]),
      logger as never,
      {} as never,
      identities as never,
      {} as never,
      {} as never,
      {} as never,
    );
    const internals = service as unknown as {
      refuseClaimedItem: (owner: string, source: unknown) => Promise<void>;
      recordSourceIdentity: (owner: string, row: unknown) => Promise<void>;
    };
    return { identities, internals, logger };
  };
  afterEach(() => vi.unstubAllEnvs());
  const source = (overrides: Record<string, unknown> = {}) => ({
    kind: 'icloud',
    cloudIdentifier: `${ASSET}:001:${MASTER}`,
    role: 'original',
    ...overrides,
  });

  it('refuses an upload of an item another path claimed, before any bytes, and lets the claim holder in', async () => {
    const claimId = randomUUID();
    const { internals } = setup([{ id: claimId, holder: 'icloud-sync:connection' }]);
    await expect(internals.refuseClaimedItem('owner', source())).rejects.toThrow(ConflictException);
    await expect(internals.refuseClaimedItem('owner', source())).rejects.toThrow('icloud_claimed');
    await expect(internals.refuseClaimedItem('owner', source({ claimId }))).resolves.toBeUndefined();
    await expect(internals.refuseClaimedItem('owner', undefined)).resolves.toBeUndefined();
    // the device named must be one of the caller's own
    await expect(internals.refuseClaimedItem('owner', source({ claimId, deviceKey: 'stranger-key' }))).rejects.toThrow(
      HttpException,
    );
  });

  it('never stops a backup over the identifier itself: it is only a hint', async () => {
    const { identities, internals, logger } = setup([{ id: randomUUID(), holder: 'icloud-sync:connection' }]);
    // an identifier the server cannot read
    await expect(
      internals.refuseClaimedItem('owner', source({ cloudIdentifier: 'nonsense' })),
    ).resolves.toBeUndefined();
    expect(identities.claims).not.toHaveBeenCalled();

    // a claim check that cannot be made
    identities.claims.mockRejectedValueOnce(new Error('relation "public.icloud_claim" does not exist'));
    await expect(internals.refuseClaimedItem('owner', source())).resolves.toBeUndefined();
    expect(logger.warn).toHaveBeenCalledTimes(1);

    // identity matching switched off: hash only
    identities.claims.mockClear();
    vi.stubEnv('FRAMELEAF_ICLOUD_IDENTITY_MATCHING', 'false');
    await expect(internals.refuseClaimedItem('owner', source())).resolves.toBeUndefined();
    expect(identities.claims).not.toHaveBeenCalled();
    await internals.recordSourceIdentity('owner', {
      resultAssetId: 'asset-1',
      verifiedChecksum: Buffer.alloc(32, 7),
      metadata: { filename: 'IMG_0001.HEIC', fileCreatedAt: '2026-06-01T10:00:00.000Z', sourceIdentity: source() },
    });
    expect(identities.recordDevice).not.toHaveBeenCalled();
  });

  it('records the identity once the asset exists, with the claim to give back', async () => {
    const { identities, internals } = setup();
    const claimId = randomUUID();
    const sha256 = Buffer.alloc(32, 7);
    const row = {
      resultAssetId: 'asset-1',
      verifiedChecksum: sha256,
      metadata: {
        filename: 'IMG_0001.HEIC',
        fileCreatedAt: '2026-06-01T10:00:00.000Z',
        sourceIdentity: source({ claimId, deviceKey: randomUUID() }),
      },
    };
    await internals.recordSourceIdentity('owner', row);
    expect(identities.recordDevice).toHaveBeenCalledWith(
      expect.objectContaining({
        ownerId: 'owner',
        assetId: 'asset-1',
        parsed: { cplAssetRecordName: ASSET, cplMasterRecordName: MASTER },
        role: 'original',
        editVersion: '',
        sha256,
        claimId,
        metadata: { originalFilename: 'IMG_0001.HEIC', creationDate: '2026-06-01T10:00:00.000Z' },
      }),
    );

    identities.recordDevice.mockClear();
    await internals.recordSourceIdentity('owner', { ...row, metadata: { ...row.metadata, sourceIdentity: undefined } });
    await internals.recordSourceIdentity('owner', { ...row, resultAssetId: null });
    expect(identities.recordDevice).not.toHaveBeenCalled();
  });
});

describe('media import file admission (FL-1427)', () => {
  const setup = (refusal: Error) => {
    vi.spyOn(StorageCore, 'getBaseFolder').mockReturnValue(tmpdir());
    const uploads = { create: vi.fn() };
    const media = {
      canUploadFile: vi.fn(() => {
        throw refusal;
      }),
    };
    const mediaImports = {
      assertAuthority: vi.fn().mockResolvedValue({ user: { id: 'owner' } }),
      uploadId: vi.fn().mockResolvedValue(randomUUID()),
    };
    const service = new AssetUploadResourceService(
      uploads as never,
      media as never,
      {} as never,
      {} as never,
      { checkDiskUsage: vi.fn().mockResolvedValue({ available: 1024 }) } as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      mediaImports as never,
    );
    const run = () =>
      service.importMedia(
        { itemId: randomUUID() } as never,
        { filename: 'track.m4a', path: '/private/track.m4a', size: 4, sha256: 'ab'.repeat(32), entry: {} } as never,
        new Date(),
      );
    return { run, uploads };
  };
  afterEach(() => vi.restoreAllMocks());

  it('fails only the item when Library cannot keep its file type', async () => {
    const { run, uploads } = setup(new BadRequestException('Unsupported file type track.m4a'));
    const error = await run().catch((error: unknown) => error);
    expect(error).toBeInstanceOf(MediaDownloadError);
    expect((error as MediaDownloadError).code).toBe('unsupported');
    expect(uploads.create).not.toHaveBeenCalled();
  });

  it('keeps other upload refusals as they are', async () => {
    const { run, uploads } = setup(new ForbiddenException('New uploads are paused for this account'));
    await expect(run()).rejects.toBeInstanceOf(ForbiddenException);
    expect(uploads.create).not.toHaveBeenCalled();
  });
});
