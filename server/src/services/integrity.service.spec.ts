import { createHash } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { StorageCore } from 'src/cores/storage.core.js';
import { ChecksumAlgorithm, IntegrityReport, JobName, JobStatus, SystemMetadataKey } from 'src/enum.js';
import { queueExecution } from 'src/queue/context.js';
import { IntegrityService, csvText } from 'src/services/integrity.service.js';
import { type ServiceMocks, newTestService } from 'test/utils.js';
// Hoisted file-retention mock
const { retainFile } = vi.hoisted(() => ({ retainFile: vi.fn() }));

// The never-replace move is proved on real files in media-health-roots.spec.ts; here only its wiring is.
vi.mock('src/utils/media-health-roots.js', async (original) => ({
  ...(await original<typeof import('src/utils/media-health-roots.js')>()),
  retainFile,
}));

describe(csvText.name, () => {
  it('quotes a cell and keeps a formula-looking name as plain text (CWE-1236)', () => {
    expect(csvText(null)).toBe('');
    expect(csvText('beach, "day 1".jpg')).toBe('"beach, ""day 1"".jpg"');
    expect(csvText('=HYPERLINK("x").jpg')).toBe(`"'=HYPERLINK(""x"").jpg"`);
    expect(csvText('+1.jpg')).toBe(`"'+1.jpg"`);
    expect(csvText('-1.jpg')).toBe(`"'-1.jpg"`);
    expect(csvText('@a.jpg')).toBe(`"'@a.jpg"`);
    expect(csvText('/upload/a.jpg')).toBe('"/upload/a.jpg"');
  });
});

describe('IntegrityService', runIntegrityServiceSpecs);
function runIntegrityServiceSpecs() {
  let sut!: IntegrityService, mocks!: ServiceMocks;
  beforeEach(resetIntegrityMocks);
  function resetIntegrityMocks() {
    const harness = newTestService(IntegrityService);
    sut = harness.sut;
    mocks = harness.mocks;
    mocks.user.getList.mockResolvedValue([]);
    mocks.integrityReport.getReportPhotoOwner.mockResolvedValue(null);
    mocks.foundFile.getOwnerByPath.mockResolvedValue(null);
    mocks.foundFile.getOwnersByPaths.mockResolvedValue(new Map());
    retainFile.mockReset();
  }
  describe('Library care → Audit database and file references (FL-69)', () => {
    const config = (integrityAudit: boolean) =>
      ({
        integrityChecks: {
          untrackedFiles: { enabled: true, cronExpression: '0 03 * * *' },
          missingFiles: { enabled: true, cronExpression: '0 03 * * *' },
          checksumFiles: { enabled: true, cronExpression: '0 03 * * *' },
        },
        libraryCare: { integrityAudit },
      }) as never;

    beforeEach(() => {
      mocks.database.tryLock.mockResolvedValue(true);
      mocks.cron.create.mockReturnValue();
      mocks.cron.update.mockReturnValue();
    });

    it('starts none of the checks on a timer of its own: the overnight schedule runs them (FL-363)', () => {
      sut.onConfigInit({ newConfig: config(true) });
      sut.onConfigUpdate({ newConfig: config(false) } as never);

      for (const name of ['integrityUntrackedFiles', 'integrityMissingFiles', 'integrityChecksumFiles']) {
        expect(mocks.cron.create).toHaveBeenCalledWith(expect.objectContaining({ name, start: false }));
        expect(mocks.cron.update).toHaveBeenCalledWith(expect.objectContaining({ name, start: false }));
      }
      expect(mocks.database.tryLock).not.toHaveBeenCalled();
    });

    it('ignores ConfigUpdate before ConfigInit so the API worker never touches microservices cron jobs', () => {
      sut.onConfigUpdate({ newConfig: config(false) } as never);
      expect(mocks.cron.update).not.toHaveBeenCalled();
    });
  });

  describe("checkOne (Library care's Check one…)", () => {
    const contents = Buffer.from('the-file-bytes');
    const asset = (checksum: Buffer) => ({
      assetId: 'asset-1',
      originalPath: '/data/library/asset-1.jpg',
      checksum,
      checksumAlgorithm: ChecksumAlgorithm.sha256File,
      reportId: 'report-1',
    });

    it('reads one original now and clears its damage report when it matches', async () => {
      mocks.integrityReport.getAssetChecksum.mockResolvedValue(asset(createHash('sha256').update(contents).digest()));
      mocks.integrityReport.recordVerification.mockResolvedValue(true);
      mocks.storage.createPlainReadStream.mockReturnValue(Readable.from([contents]) as never);
      await expect(sut.checkOne('asset-1')).resolves.toEqual({ result: 'passed' });
      expect(mocks.integrityReport.deleteById).toHaveBeenCalledWith('report-1');
    });

    it('lists a damaged original in Library care', async () => {
      mocks.integrityReport.getAssetChecksum.mockResolvedValue(asset(Buffer.alloc(32, 7)));
      mocks.integrityReport.recordVerification.mockResolvedValue(true);
      mocks.storage.createPlainReadStream.mockReturnValue(Readable.from([contents]) as never);
      await expect(sut.checkOne('asset-1')).resolves.toEqual({ result: 'mismatched' });
      expect(mocks.integrityReport.create).toHaveBeenCalledWith(
        expect.objectContaining({ assetId: 'asset-1', type: IntegrityReport.ChecksumFail }),
      );
    });

    it('refuses a photo that is not in the library', async () => {
      mocks.integrityReport.getAssetChecksum.mockResolvedValue(undefined);
      await expect(sut.checkOne('missing')).rejects.toThrow('Asset not found');
    });
  });

  describe('handleChecksumFiles', () => {
    const contents = Buffer.from('the-file-bytes');
    const sha256 = createHash('sha256').update(contents).digest();
    const sha1 = createHash('sha1').update(contents).digest();

    const streamAsset = (checksum: Buffer, checksumAlgorithm: ChecksumAlgorithm) => {
      mocks.integrityReport.recordVerification.mockResolvedValue(true);
      mocks.integrityReport.getAssetCount.mockResolvedValue({ count: 1 } as never);
      mocks.systemMetadata.get.mockResolvedValue(null);
      mocks.integrityReport.streamAssetChecksums.mockReturnValue(
        (function* () {
          yield {
            assetId: 'asset-1',
            originalPath: '/data/library/asset-1.jpg',
            checksum,
            checksumAlgorithm,
            createdAt: new Date(),
            reportId: null,
          };
        })() as never,
      );
      mocks.storage.createPlainReadStream.mockReturnValue(Readable.from([contents]) as never);
    };

    it('skips recently matched originals on the scheduled pass but reads them all on Run now (FL-1686)', async () => {
      streamAsset(sha256, ChecksumAlgorithm.sha256File);
      await sut.handleChecksumFiles({});
      expect(mocks.integrityReport.streamAssetChecksums).toHaveBeenLastCalledWith(undefined, { rereadRecent: false });

      streamAsset(sha256, ChecksumAlgorithm.sha256File);
      await sut.handleChecksumFiles({ manual: true });
      expect(mocks.integrityReport.streamAssetChecksums).toHaveBeenLastCalledWith(undefined, { rereadRecent: true });
    });

    it('should backfill a sha1 for a verified sha256 asset', async () => {
      // Upstream Immich clients pre-check duplicates with sha1; assets uploaded
      // before that digest was recorded get one here, off the verification read.
      streamAsset(sha256, ChecksumAlgorithm.sha256File);

      await sut.handleChecksumFiles({});

      expect(mocks.forkSchema.recordAssetChecksums).toHaveBeenCalledWith({
        assetId: 'asset-1',
        sha1,
        sha256,
        sizeInBytes: contents.length,
        path: '/data/library/asset-1.jpg',
        source: 'integrity',
      });
    });

    it('should backfill a sha256 for a verified sha1 asset', async () => {
      streamAsset(sha1, ChecksumAlgorithm.sha1File);

      await sut.handleChecksumFiles({});

      expect(mocks.forkSchema.recordAssetChecksums).toHaveBeenCalledWith({
        assetId: 'asset-1',
        sha1,
        sha256,
        sizeInBytes: contents.length,
        path: '/data/library/asset-1.jpg',
        source: 'integrity',
      });
    });

    it('moves a verified sha1 upload to its sha256 and keeps it verified under that checksum', async () => {
      streamAsset(sha1, ChecksumAlgorithm.sha1File);
      mocks.forkSchema.promoteToSha256.mockResolvedValue(true);

      await expect(sut.handleChecksumFiles({})).resolves.toBe(JobStatus.Success);

      expect(mocks.forkSchema.promoteToSha256).toHaveBeenCalledWith({ assetId: 'asset-1', sha1, sha256 });
      // the sha1 is recorded first, so upstream clients' sha1 pre-checks still translate once it moved
      expect(mocks.forkSchema.recordAssetChecksums.mock.invocationCallOrder[0]).toBeLessThan(
        mocks.forkSchema.promoteToSha256.mock.invocationCallOrder[0],
      );
      expect(mocks.integrityReport.recordVerification).toHaveBeenCalledTimes(2);
      expect(mocks.integrityReport.recordVerification).toHaveBeenLastCalledWith({
        assetId: 'asset-1',
        originalPath: '/data/library/asset-1.jpg',
        expectedChecksum: sha256,
        checksumAlgorithm: ChecksumAlgorithm.sha256File,
        actualSha256: sha256.toString('hex'),
        result: 'passed',
      });
    });

    it.each([ChecksumAlgorithm.sha256File, ChecksumAlgorithm.sha1Path])('leaves a %s asset', async (algorithm) => {
      streamAsset(algorithm === ChecksumAlgorithm.sha256File ? sha256 : sha1, algorithm);

      await expect(sut.handleChecksumFiles({})).resolves.toBe(JobStatus.Success);

      expect(mocks.forkSchema.promoteToSha256).not.toHaveBeenCalled();
    });

    it('does not move a sha1 asset whose file fails verification', async () => {
      streamAsset(createHash('sha1').update('different').digest(), ChecksumAlgorithm.sha1File);

      await sut.handleChecksumFiles({});

      expect(mocks.forkSchema.recordAssetChecksums).not.toHaveBeenCalled();
      expect(mocks.forkSchema.promoteToSha256).not.toHaveBeenCalled();
      expect(mocks.integrityReport.create).toHaveBeenCalledWith(
        expect.objectContaining({ type: IntegrityReport.ChecksumFail, assetId: 'asset-1' }),
      );
    });

    it('keeps a sha1 asset when another upload of its owner holds that sha256, and still succeeds', async () => {
      streamAsset(sha1, ChecksumAlgorithm.sha1File);
      // what the repository answers on UQ_assets_owner_checksum: a real duplicate, left for duplicate review
      mocks.forkSchema.promoteToSha256.mockResolvedValue(false);

      await expect(sut.handleChecksumFiles({})).resolves.toBe(JobStatus.Success);

      expect(mocks.forkSchema.recordAssetChecksums).toHaveBeenCalledWith({
        assetId: 'asset-1',
        sha1,
        sha256,
        sizeInBytes: contents.length,
        path: '/data/library/asset-1.jpg',
        source: 'integrity',
      });
      expect(mocks.forkSchema.promoteToSha256).toHaveBeenCalledWith({ assetId: 'asset-1', sha1, sha256 });
      expect(mocks.integrityReport.recordVerification).toHaveBeenCalledTimes(1);
      expect(mocks.integrityReport.recordVerification).toHaveBeenCalledWith(
        expect.objectContaining({ expectedChecksum: sha1, checksumAlgorithm: ChecksumAlgorithm.sha1File }),
      );
      expect(mocks.integrityReport.create).not.toHaveBeenCalled();
    });

    it('should not record digests when the file fails verification', async () => {
      streamAsset(createHash('sha256').update('different').digest(), ChecksumAlgorithm.sha256File);

      await sut.handleChecksumFiles({});

      expect(mocks.forkSchema.recordAssetChecksums).not.toHaveBeenCalled();
      expect(mocks.integrityReport.recordVerification).toHaveBeenCalledWith(
        expect.objectContaining({ result: 'mismatched', actualSha256: sha256.toString('hex') }),
      );
    });

    it.each([
      ['missing', 'ENOENT'],
      ['unreadable', 'EACCES'],
    ])('records an actual %s outcome without inventing a digest', async (result, code) => {
      streamAsset(sha256, ChecksumAlgorithm.sha256File);
      mocks.storage.createPlainReadStream.mockImplementation(() => {
        throw Object.assign(new Error(code), { code });
      });
      await sut.handleChecksumFiles({});
      expect(mocks.integrityReport.recordVerification).toHaveBeenCalledWith(
        expect.objectContaining({ result, actualSha256: null }),
      );
      expect(mocks.forkSchema.recordAssetChecksums).not.toHaveBeenCalled();
      // FL-1353: a file that could not be read is not a checksum failure
      expect(mocks.integrityReport.create).not.toHaveBeenCalled();
    });

    it('records repeated successful checks independently of the immutable baseline', async () => {
      streamAsset(sha256, ChecksumAlgorithm.sha256File);
      await sut.handleChecksumFiles({});
      streamAsset(sha256, ChecksumAlgorithm.sha256File);
      await sut.handleChecksumFiles({});
      expect(mocks.integrityReport.recordVerification).toHaveBeenCalledTimes(2);
      expect(mocks.integrityReport.recordVerification).toHaveBeenLastCalledWith({
        assetId: 'asset-1',
        originalPath: '/data/library/asset-1.jpg',
        expectedChecksum: sha256,
        checksumAlgorithm: ChecksumAlgorithm.sha256File,
        actualSha256: sha256.toString('hex'),
        result: 'passed',
      });
    });

    it('does not publish a stale check into baseline or failure reports', async () => {
      streamAsset(sha256, ChecksumAlgorithm.sha256File);
      mocks.integrityReport.recordVerification.mockResolvedValue(false);
      await sut.handleChecksumFiles({});
      expect(mocks.forkSchema.recordAssetChecksums).not.toHaveBeenCalled();
      expect(mocks.integrityReport.create).not.toHaveBeenCalled();
    });

    it('does not move a sha1 asset whose check went stale', async () => {
      streamAsset(sha1, ChecksumAlgorithm.sha1File);
      mocks.integrityReport.recordVerification.mockResolvedValue(false);
      await sut.handleChecksumFiles({});
      expect(mocks.forkSchema.promoteToSha256).not.toHaveBeenCalled();
    });

    it('counts an encrypted Locked original as encrypted and never reads or reports it (FL-721)', async () => {
      const directory = await mkdtemp(join(tmpdir(), 'integrity-locked-'));
      const sealed = join(directory, 'sealed.jpg');
      await writeFile(sealed, Buffer.concat([Buffer.from('FLLK'), Buffer.alloc(64, 1)]));
      try {
        streamAsset(sha256, ChecksumAlgorithm.sha256File);
        mocks.integrityReport.streamAssetChecksums.mockReturnValue(
          (function* () {
            yield {
              assetId: 'asset-1',
              originalPath: sealed,
              checksum: sha256,
              checksumAlgorithm: ChecksumAlgorithm.sha256File,
              createdAt: new Date(),
              reportId: 'report-1',
            };
          })() as never,
        );
        mocks.systemMetadata.completeIntegrityRun.mockResolvedValue(true);
        mocks.integrityReport.getIntegrityReportSummary.mockResolvedValue({} as never);

        await sut.handleChecksumFiles({});

        expect(mocks.storage.createPlainReadStream).not.toHaveBeenCalled();
        expect(mocks.integrityReport.recordVerification).not.toHaveBeenCalled();
        expect(mocks.integrityReport.create).not.toHaveBeenCalled();
        expect(mocks.integrityReport.deleteById).not.toHaveBeenCalled();
        expect(mocks.systemMetadata.set).toHaveBeenCalledWith(SystemMetadataKey.IntegrityCheckHistory, {
          entries: [expect.objectContaining({ type: IntegrityReport.ChecksumFail, checked: 0, encrypted: 1 })],
        });
      } finally {
        await rm(directory, { recursive: true, force: true });
      }
    });

    it('propagates proof persistence failures without misreporting a file failure', async () => {
      streamAsset(sha256, ChecksumAlgorithm.sha256File);
      mocks.integrityReport.recordVerification.mockRejectedValue(new Error('database unavailable'));
      await expect(sut.handleChecksumFiles({})).rejects.toThrow('database unavailable');
      expect(mocks.integrityReport.create).not.toHaveBeenCalled();
    });
  });

  describe('handleUntrackedFiles', () => {
    const orphan = '/data/upload/orphan.mov';
    const photo = '/data/upload/user-1/IMG_0001.jpg';

    it('hands untracked files over to be sorted and reports only the ones that stay out of every library', async () => {
      mocks.integrityReport.getTrackedPaths.mockResolvedValue([{ path: '/data/upload/tracked.jpg' }] as never);
      mocks.event.emit.mockImplementation(((name: string, payload: { placed: string[] }) => {
        if (name === 'IntegrityUntrackedFound') {
          payload.placed.push(photo);
        }
        return Promise.resolve();
      }) as never);

      await sut.handleUntrackedFiles({ type: 'asset', paths: ['/data/upload/tracked.jpg', orphan, photo] });

      expect(mocks.event.emit).toHaveBeenCalledExactlyOnceWith('IntegrityUntrackedFound', {
        paths: [orphan, photo],
        placed: [photo],
      });
      expect(mocks.integrityReport.create).toHaveBeenCalledExactlyOnceWith([
        { type: IntegrityReport.UntrackedFile, path: orphan },
      ]);
      // a finding an earlier check wrote for the photo goes too
      expect(mocks.integrityReport.deleteUntrackedByPaths).toHaveBeenCalledExactlyOnceWith([photo]);
    });

    it('reports nothing when every untracked file was put in a library', async () => {
      mocks.integrityReport.getTrackedPaths.mockResolvedValue([]);
      mocks.event.emit.mockImplementation(((_name: string, payload: { placed: string[] }) => {
        payload.placed.push(photo);
        return Promise.resolve();
      }) as never);

      await sut.handleUntrackedFiles({ type: 'asset', paths: [photo] });

      expect(mocks.integrityReport.create).not.toHaveBeenCalled();
    });

    it('asks for nothing to be sorted when every file is tracked', async () => {
      mocks.integrityReport.getTrackedPaths.mockResolvedValue([{ path: photo }] as never);

      await sut.handleUntrackedFiles({ type: 'asset', paths: [photo] });

      expect(mocks.event.emit).not.toHaveBeenCalled();
      expect(mocks.integrityReport.create).not.toHaveBeenCalled();
    });
  });
  describe('encrypted Locked files (FL-721, spec §8.3)', () => {
    let directory: string;
    let sealed: string;

    beforeEach(async () => {
      directory = await mkdtemp(join(tmpdir(), 'integrity-locked-delete-'));
      sealed = join(directory, 'sealed.jpg');
      await writeFile(sealed, Buffer.concat([Buffer.from('FLLK'), Buffer.alloc(64, 1)]));
    });

    afterEach(async () => {
      await rm(directory, { recursive: true, force: true });
    });

    it('Delete never trashes an item whose original is sealed, and drops the stale report', async () => {
      mocks.integrityReport.getById.mockResolvedValue({ id: 'report-id', path: sealed, assetId: 'asset-id' } as never);
      mocks.asset.getByIds.mockResolvedValue([{ id: 'asset-id', originalPath: sealed }] as never);

      await sut.deleteIntegrityReport('user-id', 'report-id');

      expect(mocks.asset.updateAll).not.toHaveBeenCalled();
      expect(mocks.event.emit).not.toHaveBeenCalledWith('AssetTrashAll', expect.anything());
      expect(mocks.integrityReport.deleteById).toHaveBeenCalledWith('report-id');
    });

    it('Delete checks the original the item has now, not only the reported path', async () => {
      mocks.integrityReport.getById.mockResolvedValue({
        id: 'report-id',
        path: '/data/library/moved-away.jpg',
        assetId: 'asset-id',
      } as never);
      mocks.asset.getByIds.mockResolvedValue([{ id: 'asset-id', originalPath: sealed }] as never);

      await sut.deleteIntegrityReport('user-id', 'report-id');

      expect(mocks.asset.updateAll).not.toHaveBeenCalled();
    });

    it('Delete all never removes an untracked sealed file', async () => {
      mocks.integrityReport.getTrackedPaths.mockResolvedValue([]);

      await sut.handleDeleteIntegrityReports({
        reports: [{ id: 'orphan-report', assetId: null, fileAssetId: null, path: sealed }],
      });

      expect(mocks.physicalFile.deleteUnreferencedPath).not.toHaveBeenCalled();
    });

    it('Delete never removes an untracked sealed file', async () => {
      mocks.integrityReport.getById.mockResolvedValue({ id: 'report-id', path: sealed } as never);
      mocks.integrityReport.getTrackedPaths.mockResolvedValue([]);

      await sut.deleteIntegrityReport('user-id', 'report-id');

      expect(mocks.physicalFile.deleteUnreferencedPath).not.toHaveBeenCalled();
      expect(mocks.storage.unlink).not.toHaveBeenCalled();
    });

    it('the report refresh drops a checksum report on a sealed file without reading it', async () => {
      await sut.handleChecksumRefresh({
        items: [
          {
            reportId: 'report-1',
            path: sealed,
            checksum: Buffer.alloc(32).toString('hex'),
            checksumAlgorithm: ChecksumAlgorithm.sha256File,
          },
        ],
      });

      expect(mocks.storage.createPlainReadStream).not.toHaveBeenCalled();
      expect(mocks.integrityReport.deleteByIds).toHaveBeenCalledWith(['report-1']);
    });
  });

  describe('clearIntegrityReports (FL-366)', () => {
    it('empties the list and touches no file or photo', async () => {
      mocks.integrityReport.deleteByType.mockResolvedValue(4);

      await expect(sut.clearIntegrityReports(IntegrityReport.MissingFile)).resolves.toEqual({ cleared: 4 });

      expect(mocks.integrityReport.deleteByType).toHaveBeenCalledWith(IntegrityReport.MissingFile);
      expect(mocks.asset.updateAll).not.toHaveBeenCalled();
      expect(mocks.asset.deleteFiles).not.toHaveBeenCalled();
      expect(mocks.storage.unlink).not.toHaveBeenCalled();
      expect(mocks.job.queue).not.toHaveBeenCalled();
    });
  });

  describe('dismissIntegrityReport (FL-366)', () => {
    it('forgets one finding without trashing its photo', async () => {
      mocks.integrityReport.getById.mockResolvedValue({ path: '/data/a.jpg', assetId: 'asset-id' } as never);

      await sut.dismissIntegrityReport('report-id');

      expect(mocks.integrityReport.deleteById).toHaveBeenCalledWith('report-id');
      expect(mocks.asset.updateAll).not.toHaveBeenCalled();
      expect(mocks.storage.unlink).not.toHaveBeenCalled();
    });
  });
  describe('integrity check runs (FL-81 CC-21)', () => {
    it('reports when each check last ran, null for one that never has', async () => {
      mocks.systemMetadata.get.mockResolvedValue({
        [IntegrityReport.MissingFile]: { lastRunAt: '2026-09-20T10:00:00.000Z' },
      });

      await expect(sut.getIntegrityCheckRuns()).resolves.toEqual({
        [IntegrityReport.ChecksumFail]: null,
        [IntegrityReport.MissingFile]: '2026-09-20T10:00:00.000Z',
        [IntegrityReport.UntrackedFile]: null,
      });
      expect(mocks.systemMetadata.get).toHaveBeenCalledWith(SystemMetadataKey.IntegrityCheckRuns);
    });

    it('reports every check as never run before any run is recorded', async () => {
      mocks.systemMetadata.get.mockResolvedValue(null);

      await expect(sut.getIntegrityCheckRuns()).resolves.toEqual({
        [IntegrityReport.ChecksumFail]: null,
        [IntegrityReport.MissingFile]: null,
        [IntegrityReport.UntrackedFile]: null,
      });
    });

    it('starts a missing-file run and completes it once every batch is queued and finished', async () => {
      mocks.crypto.randomUUID.mockReturnValue('run-1');
      mocks.integrityReport.streamIntegrityReportsWithAssetChecksum.mockReturnValue((async function* () {})() as never);
      await sut.handleMissingFilesQueueAll({ refreshOnly: true });
      expect(mocks.systemMetadata.startIntegrityRun).not.toHaveBeenCalled();

      mocks.integrityReport.streamAssetPathsForMissingFiles.mockReturnValue(
        (function* () {
          yield { path: '/a', reportId: null, assetId: 'a', fileAssetId: null };
        })() as never,
      );
      // Queued, but the batch has not finished yet: not complete.
      mocks.systemMetadata.updateIntegrityRun.mockResolvedValueOnce({
        runId: 'run-1',
        startedAt: '',
        batches: 1,
        done: 0,
      });
      await sut.handleMissingFilesQueueAll();

      expect(mocks.systemMetadata.startIntegrityRun).toHaveBeenCalledWith(
        IntegrityReport.MissingFile,
        expect.objectContaining({ runId: 'run-1', batches: null, done: 0 }),
      );
      expect(mocks.job.queue).toHaveBeenCalledWith(
        expect.objectContaining({ data: expect.objectContaining({ runId: 'run-1' }) }),
      );
      expect(mocks.systemMetadata.updateIntegrityRun).toHaveBeenCalledWith(IntegrityReport.MissingFile, 'run-1', {
        batches: 1,
      });
      expect(mocks.systemMetadata.completeIntegrityRun).not.toHaveBeenCalled();

      // The last batch finishes: the run completes.
      mocks.storage.stat.mockResolvedValue({} as never);
      mocks.systemMetadata.updateIntegrityRun.mockResolvedValueOnce({
        runId: 'run-1',
        startedAt: '',
        batches: 1,
        done: 1,
      });
      await sut.handleMissingFiles({
        runId: 'run-1',
        items: [{ path: '/a', reportId: null, assetId: 'a', fileAssetId: null }],
      });
      expect(mocks.systemMetadata.updateIntegrityRun).toHaveBeenLastCalledWith(IntegrityReport.MissingFile, 'run-1', {
        finished: 1,
      });
      expect(mocks.systemMetadata.completeIntegrityRun).toHaveBeenCalledWith(
        IntegrityReport.MissingFile,
        'run-1',
        expect.any(Date),
      );
    });

    it('finishes a missing-file batch when one path cannot be read, and leaves that path unjudged', async () => {
      mocks.storage.stat.mockImplementation((path) => {
        if (path === '/denied') {
          return Promise.reject(Object.assign(new Error('EACCES'), { code: 'EACCES' }));
        }
        if (path === '/under-a-file/a.jpg') {
          return Promise.reject(Object.assign(new Error('ENOTDIR'), { code: 'ENOTDIR' }));
        }
        return Promise.resolve({} as never);
      });
      mocks.systemMetadata.updateIntegrityRun.mockResolvedValueOnce({
        runId: 'run-3',
        startedAt: '',
        batches: 1,
        done: 1,
      });
      await expect(
        sut.handleMissingFiles({
          runId: 'run-3',
          items: [
            { path: '/denied', reportId: 'stale', assetId: 'a', fileAssetId: null },
            { path: '/under-a-file/a.jpg', reportId: null, assetId: 'b', fileAssetId: null },
            { path: '/fine', reportId: 'fixed', assetId: 'c', fileAssetId: null },
          ],
        }),
      ).resolves.toBe(JobStatus.Success);
      expect(mocks.integrityReport.create).not.toHaveBeenCalled();
      expect(mocks.integrityReport.deleteByIds).toHaveBeenCalledWith(['fixed']);
      expect(mocks.systemMetadata.completeIntegrityRun).toHaveBeenCalledWith(
        IntegrityReport.MissingFile,
        'run-3',
        expect.any(Date),
      );
    });

    it('lists a folder once for all its files and looks only at a file the listing lacks', async () => {
      const entry = (name: string, link = false) => ({ name, isSymbolicLink: () => link }) as never;
      mocks.storage.readdirWithTypes.mockImplementation((folder) =>
        folder === '/lib/2020'
          ? Promise.resolve([entry('a.jpg'), entry('b.jpg'), entry('link.jpg', true)])
          : Promise.reject(new Error('EIO')),
      );
      mocks.storage.stat.mockImplementation((path) =>
        path === '/lib/2020/gone.jpg'
          ? Promise.reject(Object.assign(new Error('ENOENT'), { code: 'ENOENT' }))
          : Promise.resolve({} as never),
      );
      await sut.handleMissingFiles({
        items: [
          { path: '/lib/2020/a.jpg', reportId: 'fixed', assetId: 'a', fileAssetId: null },
          { path: '/lib/2020/b.jpg', reportId: null, assetId: 'b', fileAssetId: null },
          { path: '/lib/2020/gone.jpg', reportId: null, assetId: 'c', fileAssetId: null },
          { path: '/lib/2020/link.jpg', reportId: null, assetId: 'e', fileAssetId: null },
          { path: '/unlisted/d.jpg', reportId: null, assetId: 'd', fileAssetId: null },
        ],
      });
      expect(mocks.storage.readdirWithTypes).toHaveBeenCalledTimes(2);
      // the listed files cost no look of their own; a link and the unlisted folder's file are judged as before
      expect(mocks.storage.stat.mock.calls.map(([path]) => path)).toEqual([
        '/lib/2020/gone.jpg',
        '/lib/2020/link.jpg',
        '/unlisted/d.jpg',
      ]);
      expect(mocks.integrityReport.create).toHaveBeenCalledWith([
        { type: IntegrityReport.MissingFile, path: '/lib/2020/gone.jpg', assetId: 'c', fileAssetId: null },
      ]);
      expect(mocks.integrityReport.deleteByIds).toHaveBeenCalledWith(['fixed']);
    });

    it('completes an untracked-file run with no batches at once', async () => {
      mocks.crypto.randomUUID.mockReturnValue('run-2');
      mocks.integrityReport.streamIntegrityReportsWithAssetChecksum.mockReturnValue((async function* () {})() as never);
      mocks.storage.walk.mockReturnValue((async function* () {})() as never);
      mocks.systemMetadata.updateIntegrityRun.mockResolvedValue({ runId: 'run-2', startedAt: '', batches: 0, done: 0 });

      await sut.handleUntrackedFilesQueueAll();

      expect(mocks.systemMetadata.completeIntegrityRun).toHaveBeenCalledWith(
        IntegrityReport.UntrackedFile,
        'run-2',
        expect.any(Date),
      );
    });

    it('does not count a batch of a run that is no longer current, or one without a run', async () => {
      mocks.integrityReport.getTrackedPaths.mockResolvedValue([]);
      mocks.systemMetadata.updateIntegrityRun.mockResolvedValue(undefined);

      await sut.handleUntrackedFiles({ type: 'asset', paths: [], runId: 'stale' });
      await sut.handleUntrackedFiles({ type: 'asset', paths: [] });

      expect(mocks.systemMetadata.updateIntegrityRun).toHaveBeenCalledTimes(1);
      expect(mocks.systemMetadata.completeIntegrityRun).not.toHaveBeenCalled();
    });

    it('never reports a registered stored file as untracked, even while no asset names it (FL-412)', async () => {
      const registered = '/data/upload/user/stored.jpg';
      const orphan = '/data/upload/user/orphan.jpg';
      mocks.integrityReport.getTrackedPaths.mockResolvedValue([{ path: registered }]);

      await sut.handleUntrackedFiles({ type: 'asset', paths: [registered, orphan] });

      expect(mocks.integrityReport.getTrackedPaths).toHaveBeenCalledWith([registered, orphan]);
      expect(mocks.integrityReport.create).toHaveBeenCalledExactlyOnceWith([
        { type: IntegrityReport.UntrackedFile, path: orphan },
      ]);
    });

    it('keeps a checksum pass stopped by its limits as paused in Recent checks, not completed (FL-520)', async () => {
      mocks.crypto.randomUUID.mockReturnValue('run-4');
      mocks.integrityReport.getAssetCount.mockResolvedValue({ count: 10 } as never);
      mocks.integrityReport.recordVerification.mockResolvedValue(true);
      mocks.integrityReport.getIntegrityReportSummary.mockResolvedValue({
        [IntegrityReport.ChecksumFail]: 0,
        [IntegrityReport.MissingFile]: 0,
        [IntegrityReport.UntrackedFile]: 0,
      });
      mocks.systemMetadata.get.mockImplementation(((key: SystemMetadataKey) =>
        Promise.resolve(
          key === SystemMetadataKey.SystemConfig
            ? { integrityChecks: { checksumFiles: { percentageLimit: 0.1 } } }
            : null,
        )) as never);
      mocks.systemMetadata.clearIntegrityRun.mockResolvedValue(true);
      mocks.storage.createPlainReadStream.mockImplementation(() => Readable.from([Buffer.from('x')]) as never);
      mocks.integrityReport.streamAssetChecksums.mockReturnValue(
        (function* () {
          for (let index = 0; index < 5; index++) {
            yield {
              assetId: `asset-${index}`,
              originalPath: `/data/library/${index}.jpg`,
              checksum: Buffer.alloc(20),
              checksumAlgorithm: ChecksumAlgorithm.sha1File,
              createdAt: new Date(2026, 0, index + 1),
              reportId: null,
            };
          }
        })() as never,
      );

      // A tenth of the library each night: the second file reaches the limit.
      await sut.handleChecksumFiles();

      expect(mocks.systemMetadata.updateIntegrityRun).toHaveBeenCalledWith(IntegrityReport.ChecksumFail, 'run-4', {
        batches: 1,
      });
      expect(mocks.systemMetadata.completeIntegrityRun).not.toHaveBeenCalled();
      expect(mocks.systemMetadata.clearIntegrityRun).toHaveBeenCalledWith(IntegrityReport.ChecksumFail, 'run-4');
      expect(mocks.systemMetadata.set).toHaveBeenCalledWith(SystemMetadataKey.IntegrityCheckHistory, {
        entries: [expect.objectContaining({ type: IntegrityReport.ChecksumFail, outcome: 'paused', checked: 2 })],
      });
    });

    it('records a checksum pass that covered every asset, and not one stopped by its limits', async () => {
      mocks.crypto.randomUUID.mockReturnValue('run-3');
      mocks.integrityReport.getAssetCount.mockResolvedValue({ count: 0 } as never);
      mocks.systemMetadata.get.mockResolvedValue(null);
      mocks.integrityReport.streamAssetChecksums.mockReturnValue((function* () {})() as never);

      await sut.handleChecksumFiles();

      expect(mocks.systemMetadata.completeIntegrityRun).toHaveBeenCalledWith(
        IntegrityReport.ChecksumFail,
        'run-3',
        expect.any(Date),
      );
    });
  });
  describe('file checks overview, history and Stop (FL-520)', () => {
    const summary = {
      [IntegrityReport.ChecksumFail]: 1,
      [IntegrityReport.MissingFile]: 4,
      [IntegrityReport.UntrackedFile]: 0,
    };

    it('says one count per kind, the folders that cannot be reached, what runs now and the recent checks', async () => {
      mocks.integrityReport.getFindingsOverview.mockResolvedValue({
        missing: 4,
        missingKinds: { originals: 2, sidecars: 1, remakeable: 1 },
        damaged: 1,
        unreadable: 1,
        stray: 0,
        rawToMatch: 2,
      });
      mocks.integrityReport.countMissingUnder.mockResolvedValue([4]);
      mocks.library.getAll.mockResolvedValue([
        { name: 'Taylor’s 2024 photos', importPaths: ['/mnt/photos/2024/'] },
        { name: 'Shared', importPaths: ['/mnt/shared'] },
      ] as never);
      mocks.storage.stat.mockImplementation(((path: string) =>
        path === '/mnt/photos/2024/'
          ? Promise.reject(Object.assign(new Error('gone'), { code: 'ENOENT' }))
          : Promise.resolve({})) as never);
      const entry = {
        type: IntegrityReport.MissingFile,
        startedAt: '2026-10-22T03:00:00.000Z',
        finishedAt: '2026-10-22T03:04:00.000Z',
        outcome: 'completed' as const,
        found: 4,
        checked: null,
      };
      mocks.systemMetadata.get.mockImplementation(((key: SystemMetadataKey) => {
        if (key === SystemMetadataKey.IntegrityCheckRuns) {
          return Promise.resolve({
            [IntegrityReport.ChecksumFail]: {
              current: { runId: 'r', startedAt: '2026-10-22T03:05:00.000Z', batches: 100, done: 37 },
            },
          });
        }
        return Promise.resolve(key === SystemMetadataKey.IntegrityCheckHistory ? { entries: [entry] } : null);
      }) as never);

      await expect(sut.getIntegrityOverview()).resolves.toEqual({
        missing: 4,
        missingKinds: { originals: 2, sidecars: 1, remakeable: 1 },
        damaged: 1,
        unreadable: 1,
        stray: 0,
        rawToMatch: 2,
        unreachable: [{ kind: 'library', name: 'Taylor’s 2024 photos', path: '/mnt/photos/2024', missing: 4 }],
        running: [{ type: IntegrityReport.ChecksumFail, startedAt: '2026-10-22T03:05:00.000Z', done: 37, total: 100 }],
        history: [entry],
      });
      expect(mocks.integrityReport.countMissingUnder).toHaveBeenCalledWith(['/mnt/photos/2024/']);
      expect(mocks.integrityReport.getFindingsOverview).toHaveBeenCalledWith(expect.arrayContaining(['.dng', '.cr2']));
    });

    it('stops: waiting checks leave the queue, the running ones end as stopped, findings stay', async () => {
      mocks.integrityReport.getFindingsOverview.mockResolvedValue({
        missing: 4,
        missingKinds: { originals: 2, sidecars: 1, remakeable: 1 },
        damaged: 1,
        unreadable: 1,
        stray: 0,
        rawToMatch: 0,
      });
      mocks.integrityReport.countMissingUnder.mockResolvedValue([]);
      mocks.integrityReport.getIntegrityReportSummary.mockResolvedValue(summary);
      mocks.library.getAll.mockResolvedValue([]);
      mocks.storage.stat.mockResolvedValue({} as never);
      mocks.systemMetadata.clearIntegrityRun.mockResolvedValue(true);
      mocks.systemMetadata.get.mockImplementation(((key: SystemMetadataKey) =>
        Promise.resolve(
          key === SystemMetadataKey.IntegrityCheckRuns
            ? { [IntegrityReport.MissingFile]: { current: { runId: 'm', startedAt: 'then', batches: 3, done: 1 } } }
            : null,
        )) as never);

      await sut.stopIntegrityChecks();

      expect(mocks.systemMetadata.set).toHaveBeenCalledWith(SystemMetadataKey.IntegrityCheckStop, {
        requestedAt: expect.any(String),
      });
      expect(mocks.job.empty).toHaveBeenCalledWith('integrityCheck');
      expect(mocks.systemMetadata.clearIntegrityRun).toHaveBeenCalledExactlyOnceWith(IntegrityReport.MissingFile, 'm');
      expect(mocks.systemMetadata.set).toHaveBeenCalledWith(SystemMetadataKey.IntegrityCheckHistory, {
        entries: [
          expect.objectContaining({
            type: IntegrityReport.MissingFile,
            startedAt: 'then',
            outcome: 'stopped',
            found: 4,
          }),
        ],
      });
      expect(mocks.integrityReport.deleteByType).not.toHaveBeenCalled();
    });

    it('adds a completed check to Recent checks, newest first', async () => {
      mocks.integrityReport.getIntegrityReportSummary.mockResolvedValue(summary);
      mocks.storage.stat.mockResolvedValue({} as never);
      const older = {
        type: IntegrityReport.ChecksumFail,
        startedAt: 'a',
        finishedAt: 'b',
        outcome: 'paused',
        found: 1,
        checked: 5,
      };
      mocks.systemMetadata.get.mockResolvedValue({ entries: [older] } as never);
      mocks.systemMetadata.updateIntegrityRun.mockResolvedValue({
        runId: 'm',
        startedAt: 'start',
        batches: 1,
        done: 1,
      });
      mocks.systemMetadata.completeIntegrityRun.mockResolvedValue(true);

      await sut.handleMissingFiles({ runId: 'm', items: [] });

      expect(mocks.systemMetadata.set).toHaveBeenCalledWith(SystemMetadataKey.IntegrityCheckHistory, {
        entries: [
          expect.objectContaining({
            type: IntegrityReport.MissingFile,
            startedAt: 'start',
            outcome: 'completed',
            found: 4,
          }),
          older,
        ],
      });
    });

    it('lists the photos behind missing findings for a restore, capped at the restore limit', async () => {
      mocks.integrityReport.getFindingAssetIds.mockResolvedValue(['a']);
      await expect(sut.getFindingAssetIds({ kind: 'missing' })).resolves.toEqual({ assetIds: ['a'] });
      expect(mocks.integrityReport.getFindingAssetIds).toHaveBeenCalledWith('missing', 10_000);
    });
  });

  describe('unified single-pass disk scan (FL-2205)', () => {
    const asAsyncStream = async function* <T>(items: T[]) {
      await Promise.resolve();
      yield* items;
    };

    it('merges disk walk and DB paths once, resolving matched missing reports and queuing only deltas', async () => {
      mocks.crypto.randomUUID.mockReturnValueOnce('untracked-run').mockReturnValueOnce('missing-run');
      mocks.integrityReport.streamIntegrityReportsWithAssetChecksum.mockReturnValue(asAsyncStream([]) as never);
      mocks.storage.stat.mockResolvedValue({} as never);
      mocks.integrityReport.getRecentlyScannedLibraryIds.mockResolvedValue(new Set(['ext-lib-fresh']));
      mocks.storage.walkByteOrder.mockReturnValue(
        asAsyncStream([
          '/data/library/a.jpg',
          '/data/library/b-stray.jpg',
          '/data/library/notes.txt',
          '/data/thumbs/stray-thumb.jpg',
          '/data/upload/shared.jpg',
        ]) as never,
      );
      mocks.integrityReport.streamAssetPathsForUnifiedScan.mockReturnValue(
        asAsyncStream([
          {
            path: '/data/library/a.jpg',
            reportId: 'stale-missing-1',
            assetId: 'asset-a',
            fileAssetId: null,
            libraryId: null,
          },
          {
            path: '/data/library/gone.jpg',
            reportId: null,
            assetId: 'asset-gone',
            fileAssetId: null,
            libraryId: null,
          },
          {
            path: '/data/upload/shared.jpg',
            reportId: 'stale-missing-2',
            assetId: 'asset-s1',
            fileAssetId: null,
            libraryId: null,
          },
          {
            path: '/data/upload/shared.jpg',
            reportId: null,
            assetId: 'asset-s2',
            fileAssetId: null,
            libraryId: null,
          },
          {
            path: '/mnt/ext/fresh.jpg',
            reportId: null,
            assetId: 'asset-ext-fresh',
            fileAssetId: null,
            libraryId: 'ext-lib-fresh',
          },
          {
            path: '/mnt/ext/stale.jpg',
            reportId: null,
            assetId: 'asset-ext-stale',
            fileAssetId: null,
            libraryId: 'ext-lib-stale',
          },
        ]) as never,
      );
      mocks.systemMetadata.updateIntegrityRun.mockResolvedValue({
        runId: 'untracked-run',
        startedAt: '',
        batches: 1,
        done: 0,
      });

      await sut.handleUntrackedFilesQueueAll({
        includeMissing: true,
        skipExternalLibrariesSince: '2026-10-18T00:00:00.000Z',
      });

      // Stale missing reports for files confirmed present on disk are resolved directly without stat.
      expect(mocks.integrityReport.deleteByIds).toHaveBeenCalledExactlyOnceWith(['stale-missing-1', 'stale-missing-2']);
      // Only unmatched supported disk files are queued to IntegrityUntrackedFiles (notes.txt ignored).
      expect(mocks.job.queue).toHaveBeenCalledWith({
        name: JobName.IntegrityUntrackedFiles,
        data: { type: 'asset', paths: ['/data/library/b-stray.jpg'], runId: 'untracked-run' },
      });
      expect(mocks.job.queue).toHaveBeenCalledWith({
        name: JobName.IntegrityUntrackedFiles,
        data: { type: 'asset_file', paths: ['/data/thumbs/stray-thumb.jpg'], runId: 'untracked-run' },
      });
      // Only truly unseen DB rows (excluding recently scanned external libraries) are queued to IntegrityMissingFiles.
      expect(mocks.job.queue).toHaveBeenCalledWith({
        name: JobName.IntegrityMissingFiles,
        data: {
          runId: 'missing-run',
          items: [
            { path: '/data/library/gone.jpg', reportId: null, assetId: 'asset-gone', fileAssetId: null },
            { path: '/mnt/ext/stale.jpg', reportId: null, assetId: 'asset-ext-stale', fileAssetId: null },
          ],
        },
      });
      expect(mocks.storage.walk).not.toHaveBeenCalled();
    });

    it("still checks a recently scanned library's photos that have a missing report, so the report can clear (FL-2213)", async () => {
      mocks.crypto.randomUUID.mockReturnValueOnce('u-run').mockReturnValueOnce('m-run');
      mocks.integrityReport.streamIntegrityReportsWithAssetChecksum.mockReturnValue(asAsyncStream([]) as never);
      mocks.storage.stat.mockResolvedValue({} as never);
      mocks.integrityReport.getRecentlyScannedLibraryIds.mockResolvedValue(new Set(['ext-lib-fresh']));
      mocks.storage.walkByteOrder.mockReturnValue(asAsyncStream([]) as never);
      const rows = [
        { path: '/mnt/ext/back.jpg', reportId: 'old-report', assetId: 'asset-back', fileAssetId: null },
        { path: '/mnt/ext/fresh.jpg', reportId: null, assetId: 'asset-fresh', fileAssetId: null },
      ];
      const stream = () => asAsyncStream(rows.map((row) => ({ ...row, libraryId: 'ext-lib-fresh' }))) as never;
      mocks.integrityReport.streamAssetPathsForUnifiedScan.mockImplementation(stream);
      mocks.systemMetadata.updateIntegrityRun.mockResolvedValue({ runId: 'u-run', startedAt: '', batches: 0, done: 0 });

      await sut.handleUntrackedFilesQueueAll({
        includeMissing: true,
        skipExternalLibrariesSince: '2026-10-18T00:00:00.000Z',
      });
      expect(mocks.job.queue).toHaveBeenCalledWith({
        name: JobName.IntegrityMissingFiles,
        data: { runId: 'm-run', items: [rows[0]] },
      });

      // the missing-only check does the same
      mocks.job.queue.mockClear();
      mocks.crypto.randomUUID.mockReturnValueOnce('single-run');
      await sut.handleMissingFilesQueueAll({ skipExternalLibrariesSince: '2026-10-18T00:00:00.000Z' });
      expect(mocks.job.queue).toHaveBeenCalledWith({
        name: JobName.IntegrityMissingFiles,
        data: { runId: 'single-run', items: [rows[0]] },
      });
    });

    it('skips a folder it cannot read and keeps the job alive while folders hold no files (FL-2213)', async () => {
      mocks.crypto.randomUUID.mockReturnValueOnce('u-run').mockReturnValueOnce('m-run');
      mocks.integrityReport.streamIntegrityReportsWithAssetChecksum.mockReturnValue(asAsyncStream([]) as never);
      mocks.storage.stat.mockResolvedValue({} as never);
      const progress = vi.fn();
      let now = 1_000_000;
      const clock = vi.spyOn(Date, 'now').mockImplementation(() => now);
      mocks.storage.walkByteOrder.mockImplementation(async function* (
        _roots: unknown,
        options?: { onDirectory?: (directory: string, error?: unknown) => void },
      ) {
        await Promise.resolve();
        // a root-only lost+found: reported, not thrown
        options!.onDirectory!('/data/library/lost+found', Object.assign(new Error('EACCES'), { code: 'EACCES' }));
        expect(progress).not.toHaveBeenCalled();
        // an hour of folders with no file in them
        now += 60 * 60_000;
        options!.onDirectory!('/data/thumbs/aa/bb');
        expect(progress).toHaveBeenCalledTimes(1);
        yield '/data/upload/x.jpg';
      } as never);
      mocks.integrityReport.streamAssetPathsForUnifiedScan.mockReturnValue(
        asAsyncStream([
          { path: '/data/library/lost+found/a.jpg', reportId: null, assetId: 'a1', fileAssetId: null, libraryId: null },
        ]) as never,
      );
      mocks.systemMetadata.updateIntegrityRun.mockResolvedValue({ runId: 'u-run', startedAt: '', batches: 0, done: 0 });
      try {
        await queueExecution.run({ progress, progressUnits: 0 } as never, () =>
          sut.handleUntrackedFilesQueueAll({ includeMissing: true }),
        );
      } finally {
        clock.mockRestore();
      }
      // a row under the unreadable folder is checked on its own, where an unreadable path is never called missing
      expect(mocks.job.queue).toHaveBeenCalledWith({
        name: JobName.IntegrityMissingFiles,
        data: {
          runId: 'm-run',
          items: [{ path: '/data/library/lost+found/a.jpg', reportId: null, assetId: 'a1', fileAssetId: null }],
        },
      });
    });

    it('does not leave both checks shown as running when the scan fails (FL-2213)', async () => {
      mocks.crypto.randomUUID.mockReturnValueOnce('u-run').mockReturnValueOnce('m-run');
      mocks.integrityReport.streamIntegrityReportsWithAssetChecksum.mockReturnValue(asAsyncStream([]) as never);
      mocks.storage.stat.mockResolvedValue({} as never);
      mocks.storage.walkByteOrder.mockReturnValue({
        [Symbol.asyncIterator]: () => ({
          next: () => Promise.reject(Object.assign(new Error('EIO'), { code: 'EIO' })),
        }),
      } as never);
      mocks.integrityReport.streamAssetPathsForUnifiedScan.mockReturnValue(asAsyncStream([]) as never);

      await expect(sut.handleUntrackedFilesQueueAll({ includeMissing: true })).rejects.toThrow('EIO');
      expect(mocks.systemMetadata.clearIntegrityRun).toHaveBeenCalledWith(IntegrityReport.UntrackedFile, 'u-run');
      expect(mocks.systemMetadata.clearIntegrityRun).toHaveBeenCalledWith(IntegrityReport.MissingFile, 'm-run');
    });

    it('skips unreachable managed roots so an unplugged drive never queues false missing candidates', async () => {
      mocks.crypto.randomUUID.mockReturnValueOnce('u-run').mockReturnValueOnce('m-run');
      mocks.integrityReport.streamIntegrityReportsWithAssetChecksum.mockReturnValue(asAsyncStream([]) as never);
      mocks.storage.stat.mockImplementation((target: string) =>
        target === '/data/library/.frameleaf'
          ? Promise.reject(Object.assign(new Error('ENOENT'), { code: 'ENOENT' }))
          : Promise.resolve({} as never),
      );
      mocks.storage.walkByteOrder.mockReturnValue(asAsyncStream([]) as never);
      mocks.integrityReport.streamAssetPathsForUnifiedScan.mockReturnValue(
        asAsyncStream([
          {
            path: '/data/library/unplugged.jpg',
            reportId: null,
            assetId: 'a1',
            fileAssetId: null,
            libraryId: null,
          },
        ]) as never,
      );
      mocks.systemMetadata.updateIntegrityRun.mockResolvedValue({ runId: 'u-run', startedAt: '', batches: 0, done: 0 });

      await sut.handleUntrackedFilesQueueAll({ includeMissing: true });

      expect(mocks.storage.walkByteOrder).toHaveBeenCalledWith(
        expect.not.arrayContaining(['/data/library']),
        expect.anything(),
      );
      expect(mocks.job.queue).not.toHaveBeenCalledWith(
        expect.objectContaining({ name: JobName.IntegrityMissingFiles }),
      );
    });
  });

  it('constructs the service instance', () => {
    expect(sut).toBeDefined();
  });

  describe('handleUntrackedRefresh', () => {
    beforeEach(() => {
      mocks.integrityReport.getTrackedPaths.mockResolvedValue([]);
    });

    it('prunes reports whose file path has since become tracked by an asset', async () => {
      const trackedPath = '/data/upload/admin/ab/asset.mov';
      mocks.integrityReport.getTrackedPaths.mockResolvedValue([{ path: trackedPath }] as never);

      await sut.handleUntrackedRefresh({ items: [{ reportId: 'rep-1', path: trackedPath }] });

      expect(mocks.integrityReport.deleteByIds).toHaveBeenCalledWith(['rep-1']);
      expect(mocks.storage.stat).not.toHaveBeenCalled();
    });

    it('retains reports for paths that remain untracked and still exist on disk', async () => {
      mocks.storage.stat.mockResolvedValue({} as never);

      await sut.handleUntrackedRefresh({ items: [{ reportId: 'rep-2', path: '/data/upload/orphan.mov' }] });

      expect(mocks.integrityReport.deleteByIds).not.toHaveBeenCalled();
    });

    it('short-circuits without querying tracked paths for an empty batch', async () => {
      await sut.handleUntrackedRefresh({ items: [] });

      expect(mocks.integrityReport.getTrackedPaths).not.toHaveBeenCalled();
      expect(mocks.integrityReport.deleteByIds).not.toHaveBeenCalled();
    });
  });

  describe('deleteIntegrityReport', () => {
    it('routes untracked file deletion through the reference-counted guard', async () => {
      const orphanPath = '/data/upload/orphan.mov';
      mocks.integrityReport.getById.mockResolvedValue({ path: orphanPath } as never);
      mocks.integrityReport.getTrackedPaths.mockResolvedValue([]);
      mocks.physicalFile.deleteUnreferencedPath.mockImplementation(async (_target, performUnlink) => {
        await performUnlink();
        return { deleted: true, references: 0 };
      });

      await sut.deleteIntegrityReport('user-1', 'rep-1');

      expect(mocks.physicalFile.deleteUnreferencedPath).toHaveBeenCalledWith(orphanPath, expect.any(Function), {
        trash: { move: expect.any(Function) },
      });
      expect(mocks.storage.unlink).toHaveBeenCalledExactlyOnceWith(orphanPath);
      expect(mocks.integrityReport.deleteById).toHaveBeenCalledWith('rep-1');
    });

    it('retains registered originals in file trash instead of unlinking (FL-412)', async () => {
      const registeredPath = '/data/upload/user/stored.jpg';
      mocks.integrityReport.getById.mockResolvedValue({ path: registeredPath } as never);
      mocks.integrityReport.getTrackedPaths.mockResolvedValue([]);
      mocks.physicalFile.deleteUnreferencedPath.mockImplementation(async (_target, _unlink, opts) => {
        await opts!.trash!.move(registeredPath, '/data/file-trash/id/stored.jpg');
        return { deleted: true, references: 0, trashed: true };
      });

      await sut.deleteIntegrityReport('user-1', 'rep-2');

      expect(retainFile).toHaveBeenCalledExactlyOnceWith(registeredPath, '/data/file-trash/id/stored.jpg');
      expect(mocks.storage.unlink).not.toHaveBeenCalled();
    });

    it('skips unlinking when other records still reference the path', async () => {
      const sharedPath = '/data/library/primary/shared.jpg';
      mocks.integrityReport.getById.mockResolvedValue({ path: sharedPath } as never);
      mocks.integrityReport.getTrackedPaths.mockResolvedValue([]);
      mocks.physicalFile.deleteUnreferencedPath.mockResolvedValue({ deleted: false, references: 2 });

      await sut.deleteIntegrityReport('user-1', 'rep-3');

      expect(mocks.storage.unlink).not.toHaveBeenCalled();
      expect(mocks.integrityReport.deleteById).toHaveBeenCalledWith('rep-3');
    });
  });

  describe('batch integrity report deletion', () => {
    const ID = 'a1b2c3d4-0000-4000-8000-000000000009';
    const preview = `/data/thumbs/u/a1/b2/${ID}_preview.jpeg`;

    beforeEach(() => {
      StorageCore.setMediaLocation('/data');
      mocks.storage.unlink.mockResolvedValue();
      mocks.integrityReport.getTrackedPaths.mockResolvedValue([]);
      mocks.physicalFile.deleteUnreferencedPath.mockImplementation(async (_, performUnlink) => {
        await performUnlink();
        return { deleted: true, references: 0 };
      });
    });

    it('unlinks only unreferenced paths via the reference-counted guard and deletes both reports', async () => {
      const stillReferenced = `/data/encoded-video/admin/ab/cd/${ID}.mp4`;
      const unreferenced = `/data/encoded-video/admin/ab/cd/${ID}-studio-hdr-${ID}.mp4`;
      mocks.physicalFile.deleteUnreferencedPath.mockImplementation(async (candidatePath, performUnlink) => {
        if (candidatePath === stillReferenced) {
          return { deleted: false, references: 1 };
        }
        await performUnlink();
        return { deleted: true, references: 0 };
      });

      await sut.handleDeleteIntegrityReports({
        reports: [
          { id: 'tracked-rep', path: stillReferenced },
          { id: 'untracked-rep', path: unreferenced },
        ] as never,
      });

      expect(mocks.physicalFile.deleteUnreferencedPath).toHaveBeenCalledTimes(2);
      expect(mocks.physicalFile.deleteUnreferencedPath).toHaveBeenCalledWith(unreferenced, expect.any(Function), {
        trash: { move: expect.any(Function) },
      });
      expect(mocks.storage.unlink).toHaveBeenCalledExactlyOnceWith(unreferenced);
      expect(mocks.integrityReport.deleteByIds).toHaveBeenCalledWith(['tracked-rep', 'untracked-rep']);
    });

    it('trashes nothing and keeps the findings, even from a job queued before an upgrade (FL-2465)', async () => {
      const result = await sut.handleDeleteIntegrityReports({
        reports: [
          { id: 'photo', assetId: 'asset-1', fileAssetId: null, path: '/data/upload/u/IMG_1.JPG' },
          { id: 'preview', assetId: null, fileAssetId: 'file-1', path: preview },
        ],
      });

      // the queue's history says it was skipped, not that the list was dealt with
      expect(result).toBe(JobStatus.Skipped);
      expect(mocks.asset.updateAll).not.toHaveBeenCalled();
      expect(mocks.asset.deleteFiles).not.toHaveBeenCalled();
      expect(mocks.event.emit).not.toHaveBeenCalledWith('AssetTrashAll', expect.anything());
      expect(mocks.storage.unlink).not.toHaveBeenCalled();
      expect(mocks.integrityReport.deleteByIds).not.toHaveBeenCalled();
    });

    it('keeps real media and its report, and deletes a preview Frameleaf made', async () => {
      await sut.handleDeleteIntegrityReports({
        reports: [
          { id: 'r1', path: '/data/upload/u/IMG_1.JPG' },
          { id: 'r2', path: preview },
          { id: 'r3', path: `/data/encoded-video/u/a1/b2/${ID}-MP.mp4` },
        ] as never,
      });

      expect(mocks.storage.unlink).toHaveBeenCalledExactlyOnceWith(preview);
      expect(mocks.integrityReport.deleteByIds).toHaveBeenCalledWith(['r2']);
    });

    it('keeps a preview whose photo is missing or damaged', async () => {
      mocks.foundFile.troubledAssetIds.mockResolvedValue(new Set([ID]));

      await sut.handleDeleteIntegrityReports({ reports: [{ id: 'r2', path: preview }] as never });

      expect(mocks.foundFile.troubledAssetIds).toHaveBeenCalledWith([ID]);
      expect(mocks.physicalFile.deleteUnreferencedPath).not.toHaveBeenCalled();
      // the database refuses an empty list
      expect(mocks.integrityReport.deleteByIds).not.toHaveBeenCalled();
    });

    it('keeps what is in a folder Frameleaf works in or streams from (FL-2458)', async () => {
      const reports = [
        { id: 'work', path: `/data/thumbs/u/a1/b2/restore_${ID}_work/${ID}_chunk.png` },
        { id: 'stream', path: `/data/encoded-video/u/a1/b2/${ID}/0/${ID}.mp4` },
      ];

      await sut.handleDeleteIntegrityReports({ reports: reports as never });

      expect(mocks.storage.unlink).not.toHaveBeenCalled();
    });

    it('deletes a face picture, which is named after a person', async () => {
      const face = `/data/thumbs/u/a1/b2/${ID}.jpeg`;
      mocks.foundFile.troubledAssetIds.mockResolvedValue(new Set([ID]));

      await sut.handleDeleteIntegrityReports({ reports: [{ id: 'face', path: face }] as never });

      expect(mocks.storage.unlink).toHaveBeenCalledExactlyOnceWith(face);
    });

    it('streams all property buckets when handleDeleteAllIntegrityReports receives no filter', async () => {
      mocks.integrityReport.streamIntegrityReportsByProperty.mockReturnValue((function* () {})() as never);

      await sut.handleDeleteAllIntegrityReports({});

      expect(mocks.integrityReport.streamIntegrityReportsByProperty).toHaveBeenCalledWith(undefined, undefined);
      expect(mocks.integrityReport.streamIntegrityReportsByProperty).toHaveBeenCalledWith('assetId', undefined);
      expect(mocks.integrityReport.streamIntegrityReportsByProperty).toHaveBeenCalledWith('fileAssetId', undefined);
    });
  });

  describe('FL-2468: XMP scan, file kinds, and another account’s lock in older lists', () => {
    it('classifies file kind and marks another account’s file as not viewable in getIntegrityReport', async () => {
      StorageCore.setMediaLocation('/data');
      const me = '00000000-0000-4000-8000-000000000001';
      const mia = '00000000-0000-4000-8000-000000000002';
      mocks.user.getList.mockResolvedValue([
        { id: me, name: 'Taylor', storageLabel: 'taylor' },
        { id: mia, name: 'Mia', storageLabel: 'mia' },
      ] as never);
      mocks.integrityReport.getIntegrityReport.mockResolvedValue({
        items: [
          {
            id: 'r1',
            type: IntegrityReport.UntrackedFile,
            path: `/data/upload/${me}/IMG_2041.jpg`,
            assetId: null,
            fileAssetId: null,
            createdAt: new Date(),
            originalFileName: null,
            photoOwnerId: null,
            fileAssetType: null,
          },
          {
            id: 'r2',
            type: IntegrityReport.UntrackedFile,
            path: `/data/library/taylor/2017/10/DSC_1180.NEF.xmp`,
            assetId: null,
            fileAssetId: null,
            createdAt: new Date(),
            originalFileName: null,
            photoOwnerId: null,
            fileAssetType: null,
          },
          {
            id: 'r3',
            type: IntegrityReport.UntrackedFile,
            path: `/data/thumbs/${me}/11/11/11111111-2222-4333-8444-555555555555_preview.jpeg`,
            assetId: null,
            fileAssetId: null,
            createdAt: new Date(),
            originalFileName: null,
            photoOwnerId: null,
            fileAssetType: null,
          },
          {
            id: 'r4',
            type: IntegrityReport.UntrackedFile,
            path: `/data/upload/${mia}/IMG_9002.mov`,
            assetId: null,
            fileAssetId: null,
            createdAt: new Date(),
            originalFileName: null,
            photoOwnerId: null,
            fileAssetType: null,
          },
        ],
        nextCursor: undefined,
      });

      const response = await sut.getIntegrityReport({ type: IntegrityReport.UntrackedFile }, {
        user: { id: me },
      } as never);

      expect(
        response.items.map(({ id, fileKind, ownerName, viewable }) => ({ id, fileKind, ownerName, viewable })),
      ).toEqual([
        { id: 'r1', fileKind: 'photo', ownerName: 'Taylor', viewable: true },
        { id: 'r2', fileKind: 'sidecar', ownerName: 'Taylor', viewable: true },
        { id: 'r3', fileKind: 'made', ownerName: 'Taylor', viewable: true },
        { id: 'r4', fileKind: 'video', ownerName: 'Mia', viewable: false },
      ]);
    });

    it('refuses deleteIntegrityReport for another account’s file', async () => {
      const me = '00000000-0000-4000-8000-000000000001';
      const mia = '00000000-0000-4000-8000-000000000002';
      mocks.integrityReport.getById.mockResolvedValue({
        id: 'rep-mia',
        path: `/data/upload/${mia}/IMG_9002.jpg`,
      } as never);
      mocks.integrityReport.getReportPhotoOwner.mockResolvedValue(mia);

      await expect(sut.deleteIntegrityReport(me, 'rep-mia')).rejects.toThrow('This file belongs to another account');
      expect(mocks.storage.unlink).not.toHaveBeenCalled();
    });
  });

  describe('remakeMissingDerivedFiles (FL-2466)', () => {
    it('queues thumbnail and video conversion jobs and skips troubled originals and unreachable folders', async () => {
      mocks.library.getAll.mockResolvedValue([{ name: 'External', importPaths: ['/mnt/offline'] }] as never);
      mocks.storage.stat.mockImplementation((target: string) => {
        if (target === '/mnt/offline') {
          return Promise.reject(Object.assign(new Error('ENOENT'), { code: 'ENOENT' }));
        }
        return Promise.resolve({} as never);
      });
      mocks.integrityReport.getRemakeableMissingFiles.mockResolvedValue([
        {
          reportId: 'r-thumb-1',
          fileAssetId: 'f-1',
          filePath: '/data/thumbs/u/a1/thumb.webp',
          fileType: 'thumbnail' as never,
          assetId: 'asset-ok-1',
          originalPath: '/data/library/u/ok1.jpg',
          originalTroubled: false,
        },
        {
          reportId: 'r-preview-1',
          fileAssetId: 'f-2',
          filePath: '/data/thumbs/u/a1/preview.jpeg',
          fileType: 'preview' as never,
          assetId: 'asset-ok-1',
          originalPath: '/data/library/u/ok1.jpg',
          originalTroubled: false,
        },
        {
          reportId: 'r-video-1',
          fileAssetId: 'f-3',
          filePath: '/data/encoded-video/u/a1/vid.mp4',
          fileType: 'encoded_video' as never,
          assetId: 'asset-vid-1',
          originalPath: '/data/library/u/vid1.mov',
          originalTroubled: false,
        },
        {
          reportId: 'r-troubled',
          fileAssetId: 'f-4',
          filePath: '/data/thumbs/u/a2/thumb.webp',
          fileType: 'thumbnail' as never,
          assetId: 'asset-missing-orig',
          originalPath: '/data/library/u/lost.jpg',
          originalTroubled: true,
        },
        {
          reportId: 'r-unreachable',
          fileAssetId: 'f-5',
          filePath: '/data/thumbs/u/a3/thumb.webp',
          fileType: 'thumbnail' as never,
          assetId: 'asset-offline-orig',
          originalPath: '/mnt/offline/2024/img.jpg',
          originalTroubled: false,
        },
      ]);

      const result = await sut.remakeMissingDerivedFiles();

      expect(result).toEqual({ queued: 3, previews: 1, videos: 1, skipped: 2 });
      expect(mocks.job.queueAll).toHaveBeenCalledWith([
        { name: JobName.AssetGenerateThumbnails, data: { id: 'asset-ok-1' } },
        { name: JobName.AssetEncodeVideo, data: { id: 'asset-vid-1' } },
      ]);
      expect(mocks.integrityReport.deleteByIds).toHaveBeenCalledWith(['r-thumb-1', 'r-preview-1', 'r-video-1']);
    });
  });
}
