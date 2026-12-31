import { describe, expect, it, vi } from 'vitest';
import z from 'zod';
import type { AuthDto } from 'src/dtos/auth.dto.js';
import type { QueueJobRow } from 'src/repositories/job.repository.js';
import { QueueInternalJobResponseDto, QueueJobResponseDto } from 'src/dtos/queue.dto.js';
import { JobName, QueueJobStatus, QueueJobWorkerKind, QueueName } from 'src/enum.js';
import { QueueService } from 'src/services/queue.service.js';

// Exercise the public projection without loading every repository or starting any workers.
vi.mock('src/services/base.service.js', () => ({ BaseService: class {} }));

const assetId = '6f1d7c6e-2b0f-4c55-9b0e-6b8f2c1c1a01';
const workflowId = '0f1d7c6e-2b0f-4c55-9b0e-6b8f2c1c1a02';
const ownerId = 'af1d7c6e-2b0f-4c55-9b0e-6b8f2c1c1a03';

const setup = (rows: QueueJobRow[]) => {
  const searchJobs = vi.fn().mockResolvedValue(rows);
  const getJobSubjectOwners = vi.fn().mockResolvedValue([{ subjectId: assetId, ownerId, ownerName: 'Studio' }]);
  const service = Object.assign(Object.create(QueueService.prototype) as QueueService, {
    jobRepository: { searchJobs },
    userRepository: { getJobSubjectOwners },
  });
  return { service, searchJobs, getJobSubjectOwners };
};

describe('public queue job compatibility (FL-283)', () => {
  it('retains every legacy job name in runtime validation and the response schema', () => {
    const internal = new Set<JobName>([
      JobName.AutoStack,
      JobName.AutoStackQueueAll,
      JobName.FaceEyeScore,
      JobName.FaceEyeScoreQueueAll,
      JobName.PhotographyWorkflowRender,
      JobName.PhotographyBulkGallery,
      JobName.PhotographyCampaignSend,
      JobName.DevelopImport,
      JobName.ScanSplit,
      JobName.VideoUnderstandingQueueAll,
      JobName.VideoUnderstanding,
      JobName.VideoUnderstandingRematch,
      JobName.AssetWarmFilmstrip,
      JobName.AssetVideoFingerprintQueueAll,
      JobName.AssetVideoFingerprint,
      JobName.DescriptionFillerTagCleanup,
      JobName.AutomaticTagCleanup,
      JobName.LandmarkInfer,
      JobName.PlaceNameBackfill,
      JobName.ContentCredentialsBackfill,
      JobName.AlbumSuggestionAutoAdd,
      JobName.AlbumSuggestionOutfit,
      JobName.AlbumCleanupScan,
      JobName.AlbumCleanupApply,
      JobName.DateDoctorScan,
      JobName.DateDoctorScanQueueAll,
      JobName.HolidayMessagePrepare,
      JobName.LocationHistoryImport,
      JobName.LocationFillPropose,
      JobName.LocationFillApply,
      JobName.LocationFillUndo,
      JobName.LockedSeal,
      JobName.LockedUnseal,
      JobName.LockedRewrap,
      JobName.LockedSweep,
      JobName.LegacyClaimRelease,
      JobName.PrintOrderRender,
      JobName.PrintOrderSync,
      JobName.MediaHealthFixAsset,
      JobName.MediaHealthPutBackUpload,
      JobName.WorkflowEventDispatch,
      JobName.WorkflowEventTrigger,
      JobName.LibraryFolderAlbumSync,
      JobName.MediaImport,
      JobName.UserAccessEnd,
      JobName.PersonReset,
      JobName.PartnerRemoveCopies,
      JobName.SharedSpaceSyncBackfill,
      JobName.SharedSpaceCopyAsset,
      JobName.SharedSpaceCopyAlbum,
      JobName.SharedSpaceRemoveCopies,
      JobName.FrameDepthMap,
      JobName.AssetDetectRotation,
      JobName.AssetDetectRotationQueueAll,
    ]);
    const legacyNames = Object.values(JobName).filter((name) => !internal.has(name));
    const schema = QueueJobResponseDto.schema.shape.name;

    const document = z.toJSONSchema(schema);
    const root = document.$ref ? document.$defs![document.$ref.slice('#/$defs/'.length)] : document;
    expect(root.enum).toEqual(legacyNames);
    for (const name of legacyNames) expect(schema.parse(name)).toBe(name);
    for (const name of internal) expect(schema.safeParse(name).success).toBe(false);
  });

  it.each([undefined, ownerId])(
    'preserves legacy job details while excluding internal rows (owner %s)',
    async (owner) => {
      const legacy: QueueJobRow = {
        id: 'legacy-job',
        name: JobName.AssetGenerateThumbnails,
        timestamp: 123,
        status: QueueJobStatus.Failed,
        data: { id: assetId },
        attemptsMade: 2,
        failedReason: 'Source unavailable',
      };
      const internal: QueueJobRow = {
        id: 'internal-job',
        name: JobName.PhotographyWorkflowRender,
        timestamp: 124,
        status: QueueJobStatus.Waiting,
        data: { id: workflowId },
      };
      const { service, searchJobs, getJobSubjectOwners } = setup([internal, legacy]);
      const query = owner ? { ownerId: owner } : {};

      const result = await service.searchJobs({} as AuthDto, QueueName.ThumbnailGeneration, query);

      expect(searchJobs).toHaveBeenCalledWith(QueueName.ThumbnailGeneration, query, undefined, true);
      expect(getJobSubjectOwners).toHaveBeenCalledWith([assetId]);
      expect(result).toEqual([
        {
          id: 'legacy-job',
          name: JobName.AssetGenerateThumbnails,
          timestamp: 123,
          data: { id: assetId },
          attemptsMade: 2,
          failedReason: 'Source unavailable',
          account: { id: ownerId, name: 'Studio' },
          worker: { kind: QueueJobWorkerKind.Server, name: null },
        },
      ]);
      expect(QueueJobResponseDto.schema.array().parse(result)).toEqual(result);
      // The repository keeps the internal job intact for the worker and scoped workflow API.
      expect(internal.name).toBe(JobName.PhotographyWorkflowRender);
      expect(internal.data).toEqual({ id: workflowId });
    },
  );

  it('lists internal jobs separately, without their payload or account', async () => {
    const { service, searchJobs, getJobSubjectOwners } = setup([
      {
        id: 'internal-job',
        name: JobName.PhotographyWorkflowRender,
        status: QueueJobStatus.Active,
        timestamp: 123,
        data: { id: workflowId },
      },
    ]);
    const query = { status: [QueueJobStatus.Active] };

    const result = await service.searchInternalJobs({} as AuthDto, QueueName.ThumbnailGeneration, query);

    expect(searchJobs).toHaveBeenCalledWith(QueueName.ThumbnailGeneration, query, undefined, false);
    expect(getJobSubjectOwners).not.toHaveBeenCalled();
    expect(result).toEqual([
      {
        id: 'internal-job',
        name: JobName.PhotographyWorkflowRender,
        timestamp: 123,
        worker: { kind: QueueJobWorkerKind.Server, name: null },
      },
    ]);
    expect(QueueInternalJobResponseDto.schema.array().parse(result)).toEqual(result);
  });

  it.each(Object.values(QueueJobStatus))(
    'excludes an internal-only %s queue without looking up private subjects',
    async (status) => {
      const { service, getJobSubjectOwners } = setup([
        { name: JobName.PhotographyWorkflowRender, status, timestamp: 123, data: { id: workflowId } },
      ]);

      await expect(
        service.searchJobs({} as AuthDto, QueueName.ThumbnailGeneration, { status: [status] }),
      ).resolves.toEqual([]);
      expect(getJobSubjectOwners).not.toHaveBeenCalled();
    },
  );
});
