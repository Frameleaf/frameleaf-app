import { NotFoundException } from '@nestjs/common';
import { describe, expect, it, vi } from 'vitest';
import type { AuthDto } from 'src/dtos/auth.dto.js';
import { StorageCore } from 'src/cores/storage.core.js';
import { defaultFrameSettings } from 'src/dtos/frame.dto.js';
import {
  AssetFileType,
  AssetType,
  AssetVisibility,
  FrameleafEnvironment,
  JobName,
  JobStatus,
  MlWorkload,
} from 'src/enum.js';
import {
  DEPTH_ESTIMATION_MODEL_NAME,
  FRAME_DEPTH_MAP_DAILY_LIMIT,
  FrameDepthMapService,
} from 'src/services/frame-depth-map.service.js';
import { FrameService } from 'src/services/frame.service.js';
import { FRAMES_SETTINGS_KEY } from 'src/types.js';

vi.mock('node:fs/promises', () => ({
  writeFile: vi.fn().mockResolvedValue(undefined),
}));

StorageCore.setMediaLocation('/tmp/frameleaf-test');

const makeSut = (
  overrides: {
    depthMotion?: boolean;
    quietHours?: boolean;
    countToday?: number;
    existingIds?: string[];
    existingMap?: Record<string, unknown> | undefined;
    asset?: Record<string, unknown> | null;
  } = {},
) => {
  const settings = defaultFrameSettings();
  settings.look.depthMotion = overrides.depthMotion ?? true;

  const frameRepository = {
    countDepthMapsCreatedSince: vi.fn().mockResolvedValue(overrides.countToday ?? 0),
    getExistingDepthMapAssetIds: vi.fn().mockResolvedValue(new Set(overrides.existingIds)),
    getDepthMap: vi.fn().mockResolvedValue(overrides.existingMap ?? undefined),
    upsertDepthMap: vi.fn().mockResolvedValue(undefined),
  };
  const jobRepository = {
    queueAll: vi.fn().mockResolvedValue(undefined),
  };
  const systemMetadataRepository = {
    get: vi.fn().mockImplementation((key: string) => (key === FRAMES_SETTINGS_KEY ? settings : null)),
  };
  const configRepository = {
    getEnv: vi.fn().mockReturnValue({ environment: FrameleafEnvironment.Production }),
  };
  const assetRepository = {
    getById: vi.fn().mockResolvedValue(
      overrides.asset === undefined
        ? {
            id: '00000000-0000-4000-8000-000000000001',
            ownerId: '00000000-0000-4000-8000-0000000000aa',
            type: AssetType.Image,
            deletedAt: null,
            isLocked: false,
            visibility: AssetVisibility.Timeline,
            files: [{ type: AssetFileType.Preview, isEdited: false, path: '/tmp/preview.webp' }],
          }
        : overrides.asset,
    ),
  };
  const storageRepository = {
    mkdirSync: vi.fn(),
  };
  const selection = { endpoint: { url: 'http://ml:3003' }, record: vi.fn() };
  const machineLearningRepository = {
    estimateDepth: vi.fn().mockResolvedValue({
      png: Buffer.from([137, 80, 78, 71]),
      width: 256,
      height: 192,
      modelVersion: 'depth-anything-v2-small-fp16-v1',
    }),
  };

  const selectRoutedMlDestination = vi.fn().mockResolvedValue(selection);
  const sut = Object.assign(Object.create(FrameDepthMapService.prototype), {
    frameRepository,
    jobRepository,
    systemMetadataRepository,
    configRepository,
    assetRepository,
    storageRepository,
    machineLearningRepository,
    getConfig: vi.fn().mockResolvedValue({
      server: { timeZone: 'UTC' },
      nightlyTasks: {
        quietHours: overrides.quietHours ?? false,
        startTime: '23:00',
        stopTime: '06:00',
        days: [0, 1, 2, 3, 4, 5, 6],
      },
    }),
    selectRoutedMlDestination,
  }) as FrameDepthMapService;

  return {
    sut,
    frameRepository,
    jobRepository,
    assetRepository,
    machineLearningRepository,
    selectRoutedMlDestination,
    selection,
  };
};

describe('FrameDepthMapService (FL-1021)', () => {
  it('queues missing feed items up to the 500/day budget', async () => {
    const { sut, jobRepository } = makeSut({
      countToday: FRAME_DEPTH_MAP_DAILY_LIMIT - 2,
      existingIds: ['a1'],
    });
    const queued = await sut.queueMissingForFeed(['a1', 'a2', 'a3', 'a4']);
    expect(queued).toBe(2);
    expect(jobRepository.queueAll).toHaveBeenCalledWith([
      { name: JobName.FrameDepthMap, data: { id: 'a2' } },
      { name: JobName.FrameDepthMap, data: { id: 'a3' } },
    ]);
  });

  it('stops queueing and skips jobs when frames parallax setting is disabled', async () => {
    const { sut, jobRepository, machineLearningRepository } = makeSut({ depthMotion: false });
    expect(await sut.queueMissingForFeed(['a1'])).toBe(0);
    expect(jobRepository.queueAll).not.toHaveBeenCalled();

    const status = await sut.handleFrameDepthMap({ id: '00000000-0000-4000-8000-000000000001' });
    expect(status).toBe(JobStatus.Skipped);
    expect(machineLearningRepository.estimateDepth).not.toHaveBeenCalled();
  });

  it('never generates a depth map for locked assets', async () => {
    const { sut, machineLearningRepository, frameRepository } = makeSut({
      asset: {
        id: '00000000-0000-4000-8000-000000000001',
        ownerId: '00000000-0000-4000-8000-0000000000aa',
        type: AssetType.Image,
        deletedAt: null,
        isLocked: true,
        visibility: AssetVisibility.Locked,
        files: [{ type: AssetFileType.Preview, isEdited: false, path: '/tmp/preview.webp' }],
      },
    });
    const status = await sut.handleFrameDepthMap({ id: '00000000-0000-4000-8000-000000000001' });
    expect(status).toBe(JobStatus.Skipped);
    expect(machineLearningRepository.estimateDepth).not.toHaveBeenCalled();
    expect(frameRepository.upsertDepthMap).not.toHaveBeenCalled();
  });

  it('respects quiet hours outside the overnight window', async () => {
    const { sut, jobRepository } = makeSut({ quietHours: true });
    // 14:00 UTC is outside 23:00-06:00
    const queued = await sut.queueMissingForFeed(['a1'], new Date('2026-10-20T14:00:00Z'));
    expect(queued).toBe(0);
    expect(jobRepository.queueAll).not.toHaveBeenCalled();
  });

  it('routes through Local -> Desktops -> Cloud via selectRoutedMlDestination and stores metadata', async () => {
    const { sut, frameRepository, machineLearningRepository, selectRoutedMlDestination, selection } = makeSut();
    const status = await sut.handleFrameDepthMap({ id: '00000000-0000-4000-8000-000000000001' });
    expect(status).toBe(JobStatus.Success);
    expect(selectRoutedMlDestination).toHaveBeenCalledWith({
      workload: MlWorkload.Enrichment,
      jobId: '00000000-0000-4000-8000-000000000001',
      jobName: JobName.FrameDepthMap,
      ownerId: '00000000-0000-4000-8000-0000000000aa',
    });
    expect(machineLearningRepository.estimateDepth).toHaveBeenCalledWith(selection, '/tmp/preview.webp', {
      modelName: DEPTH_ESTIMATION_MODEL_NAME,
    });
    expect(frameRepository.upsertDepthMap).toHaveBeenCalledWith(
      expect.objectContaining({
        assetId: '00000000-0000-4000-8000-000000000001',
        width: 256,
        height: 192,
        modelVersion: 'depth-anything-v2-small-fp16-v1',
      }),
    );
  });

  it('refuses locked assets and non-owners in FrameService.getOwnerDepthMap', async () => {
    const assetRepository = {
      getById: vi.fn().mockResolvedValue({
        id: 'asset-1',
        ownerId: 'owner-1',
        deletedAt: null,
        isLocked: true,
        visibility: AssetVisibility.Locked,
      }),
    };
    const frameRepository = {
      getDepthMap: vi.fn().mockResolvedValue({ path: '/tmp/depth.png', width: 256, height: 192 }),
    };
    const service = new FrameService(
      frameRepository as never,
      {} as never,
      {} as never,
      assetRepository as never,
      {} as never,
    );

    await expect(service.getOwnerDepthMap({ user: { id: 'owner-1' } } as AuthDto, 'asset-1')).rejects.toThrow(
      NotFoundException,
    );
    await expect(service.getOwnerDepthMap({ user: { id: 'other-user' } } as AuthDto, 'asset-1')).rejects.toThrow(
      NotFoundException,
    );
  });
});
