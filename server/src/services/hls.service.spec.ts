import * as nestCommon from '@nestjs/common';
import fs from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as enumMod from 'src/enum.js';
import * as hlsServiceMod from 'src/services/hls.service.js';
import * as mediaStub from 'test/fixtures/media.stub.js';
import * as smallFactoryMod from 'test/small.factory.js';
import { type ServiceMocks, newTestService } from 'test/utils.js';

const { BadRequestException, NotFoundException } = nestCommon;
const { HlsVideoResolution, VideoCodec } = enumMod;
const { HlsService } = hlsServiceMod;
const { eiffelTower, train, waterfall } = mediaStub;
const { factory } = smallFactoryMod;
const STREAM_SESSION_ID = '00000000-0000-0000-0000-000000000000';
describe('HlsService', runHlsServiceSpecs);
function runHlsServiceSpecs() {
  let sut!: InstanceType<typeof HlsService>;
  let mocks!: ServiceMocks;
  beforeEach(resetHlsMocks);
  function resetHlsMocks() {
    const harness = newTestService(HlsService);
    sut = harness.sut;
    mocks = harness.mocks;
  }
  describe('endSession (isolation)', runEndSessionIsolationSpecs);
  function runEndSessionIsolationSpecs() {
    const targetId = 'asset-1';
    const sessionId = STREAM_SESSION_ID;
    const issue = async (principal: ReturnType<typeof factory.auth>) => {
      mocks.access.asset.checkOwnerAccess.mockResolvedValue(new Set([targetId]));
      mocks.access.asset.checkSharedLinkAccess.mockResolvedValue(new Set([targetId]));
      mocks.systemMetadata.get.mockResolvedValue({
        ffmpeg: {
          realtime: {
            enabled: true,
            videoCodecs: [VideoCodec.H264],
            resolutions: Object.values(HlsVideoResolution),
          },
        },
      });
      mocks.videoStream.getForMainPlaylist.mockResolvedValue(eiffelTower);
      mocks.crypto.randomUUID.mockReturnValue(sessionId);
      mocks.websocket.serverSend.mockImplementation((event, ...args) => {
        if (event === 'HlsSessionRequest') {
          const { sessionId: id } = args[0] as { sessionId: string };
          queueMicrotask(() => sut.onSessionResult({ sessionId: id }));
        }
      });
      await sut.getMainPlaylist(principal, targetId);
      mocks.websocket.serverSend.mockReset();
      mocks.videoStream.getSession.mockResolvedValueOnce({ id: sessionId, assetId: targetId } as never);
    };
    const assetId = targetId;

    it("does not let another viewer of the item end someone else's stream", async () => {
      await issue(factory.auth());
      const other = factory.auth();
      await expect(sut.endSession(other, assetId, sessionId)).rejects.toBeInstanceOf(NotFoundException);
      expect(mocks.websocket.serverSend).not.toHaveBeenCalled();
    });

    it("does not let a shared link's visitor end the link owner's stream, nor the owner a visitor's", async () => {
      const owner = factory.auth();
      const visitor = { ...owner, sharedLink: { ...factory.auth({ sharedLink: {} }).sharedLink! } };

      await issue(owner);
      await expect(sut.endSession(visitor, assetId, sessionId)).rejects.toBeInstanceOf(NotFoundException);

      await issue(visitor);
      await expect(sut.endSession(owner, assetId, sessionId)).rejects.toBeInstanceOf(NotFoundException);
      expect(mocks.websocket.serverSend).not.toHaveBeenCalled();

      await issue(visitor);
      await sut.endSession(visitor, assetId, sessionId);
      expect(mocks.websocket.serverSend).toHaveBeenCalledWith('HlsSessionEnd', { sessionId });
    });

    it('does not end a session this API process never issued, even for a viewer of the item', async () => {
      const auth = factory.auth();
      mocks.access.asset.checkOwnerAccess.mockResolvedValue(new Set([assetId]));
      mocks.videoStream.getSession.mockResolvedValueOnce({ id: sessionId, assetId } as never);
      await expect(sut.endSession(auth, assetId, sessionId)).rejects.toBeInstanceOf(NotFoundException);
      expect(mocks.websocket.serverSend).not.toHaveBeenCalled();
    });

    it('does not end a session attached to another asset', async () => {
      const auth = factory.auth();
      await issue(auth);
      mocks.videoStream.getSession.mockReset();
      mocks.videoStream.getSession.mockResolvedValueOnce({ id: sessionId, assetId: 'another' } as never);
      await expect(sut.endSession(auth, 'asset-1', sessionId)).rejects.toBeInstanceOf(NotFoundException);
      expect(mocks.websocket.serverSend).not.toHaveBeenCalled();
    });

    it('keeps ending an absent session idempotent without worker traffic', async () => {
      const auth = factory.auth();
      mocks.access.asset.checkOwnerAccess.mockResolvedValue(new Set(['asset-1']));
      await expect(sut.endSession(auth, 'asset-1', sessionId)).resolves.toBeUndefined();
      expect(mocks.websocket.serverSend).not.toHaveBeenCalled();
    });

    it('sends HlsSessionEnd when ended by the viewer who created the session', async () => {
      const owner = factory.auth();
      await issue(owner);

      await sut.endSession(owner, assetId, sessionId);

      expect(mocks.websocket.serverSend).toHaveBeenCalledWith('HlsSessionEnd', { sessionId });
    });
  }

  const ctx = () => ({ service: sut, deps: mocks });
  registerHlsGroup('getMainPlaylist', buildHlsMainPlaylistCases(ctx));
  registerHlsGroup('getMediaPlaylist', buildHlsMediaPlaylistCases(ctx));
  registerHlsGroup('getSegment', buildHlsSegmentCases(ctx), setupSegmentMocks);
  function setupSegmentMocks() {
    const { deps } = ctx();
    deps.access.asset.checkOwnerAccess.mockResolvedValue(new Set(['asset-1']));
    deps.videoStream.getSession.mockResolvedValue({ id: STREAM_SESSION_ID, assetId: 'asset-1' } as never);
    deps.storage.checkFileExists.mockResolvedValue(true);
  }
}

type HlsCtx = () => { service: InstanceType<typeof HlsService>; deps: ServiceMocks };
type SpecEntry = [string, () => unknown];

function registerHlsGroup(title: string, entries: SpecEntry[], setup?: () => void) {
  describe(title, registerEntries);
  function registerEntries() {
    if (setup) {
      beforeEach(setup);
    }
    for (const [label, fn] of entries) {
      it(label, fn);
    }
  }
}

function buildHlsMainPlaylistCases(ctx: HlsCtx): SpecEntry[] {
  const viewer = factory.auth();
  const targetAssetId = 'asset-1';
  const fullCodecList = [VideoCodec.Av1, VideoCodec.Hevc, VideoCodec.H264];
  const fullResolutionLadder = Object.values(HlsVideoResolution).filter(
    (v): v is enumMod.HlsVideoResolution => typeof v === 'number',
  );
  const prepareStreamingAsset = (
    videoMeta: typeof eiffelTower | typeof waterfall,
    videoCodecs?: enumMod.VideoCodec[],
    resolutions?: enumMod.HlsVideoResolution[],
  ) => {
    const { service, deps } = ctx();
    deps.access.asset.checkOwnerAccess.mockResolvedValue(new Set([targetAssetId]));
    deps.systemMetadata.get.mockResolvedValue({ ffmpeg: { realtime: { enabled: true, videoCodecs, resolutions } } });
    deps.videoStream.getForMainPlaylist.mockResolvedValue(videoMeta);
    deps.crypto.randomUUID.mockReturnValue(STREAM_SESSION_ID);
    deps.websocket.serverSend.mockImplementation((ev, ...args) => {
      if (ev === 'HlsSessionRequest') {
        const { sessionId } = args[0] as { sessionId: string };
        queueMicrotask(() => service.onSessionResult({ sessionId }));
      }
    });
  };
  return [
    [
      'rejects encrypted Locked videos so plaintext HLS segments are never written (FL-721)',
      async () => {
        const { service, deps } = ctx();
        deps.access.asset.checkOwnerAccess.mockResolvedValue(new Set([targetAssetId]));
        deps.systemMetadata.get.mockResolvedValue({ ffmpeg: { realtime: { enabled: true } } });
        deps.asset.getLockedEncryptionItems.mockResolvedValue([
          { id: targetAssetId, ownerId: viewer.user.id, pending: false, mode: 'pin' as const },
        ]);
        await expect(service.getMainPlaylist(viewer, targetAssetId)).rejects.toThrow(BadRequestException);
        expect(deps.asset.getLockedEncryptionItems).toHaveBeenCalledWith([targetAssetId]);
        expect(deps.websocket.serverSend).not.toHaveBeenCalledWith('HlsSessionRequest', expect.anything());
      },
    ],
    [
      'rejects a partner copy whose underlying file header is FLLK-sealed (FL-721)',
      async () => {
        const tempDir = await fs.mkdtemp(join(tmpdir(), 'hls-locked-'));
        const sealedFile = join(tempDir, 'video.mp4');
        await fs.writeFile(sealedFile, Buffer.concat([Buffer.from('FLLK'), Buffer.alloc(64)]));
        try {
          const { service, deps } = ctx();
          deps.access.asset.checkOwnerAccess.mockResolvedValue(new Set([targetAssetId]));
          deps.systemMetadata.get.mockResolvedValue({ ffmpeg: { realtime: { enabled: true } } });
          deps.asset.getLockedEncryptionItems.mockResolvedValue([]);
          deps.asset.getForVideo.mockResolvedValue({
            originalPath: sealedFile,
            ownerId: viewer.user.id,
            encodedVideoPath: null,
            editedVideoPath: null,
          });
          deps.videoStream.getForMainPlaylist.mockResolvedValue(eiffelTower);
          await expect(service.getMainPlaylist(viewer, targetAssetId)).rejects.toThrow(BadRequestException);
          expect(deps.websocket.serverSend).not.toHaveBeenCalledWith('HlsSessionRequest', expect.anything());
        } finally {
          await fs.rm(tempDir, { recursive: true, force: true });
        }
      },
    ],
    [
      'includes AV1, HEVC, and H.264 streams when AV1 is enabled',
      async () => {
        prepareStreamingAsset(eiffelTower, fullCodecList);
        await expect(ctx().service.getMainPlaylist(viewer, targetAssetId)).resolves.toBe(getEiffelMasterWithAv1());
      },
    ],
    [
      'excludes AV1 streams when AV1 is not configured',
      async () => {
        prepareStreamingAsset(eiffelTower);
        await expect(ctx().service.getMainPlaylist(viewer, targetAssetId)).resolves.toBe(getEiffelMasterWithoutAv1());
      },
    ],
    [
      'skips worker session dispatch when zero variants can be constructed',
      async () => {
        prepareStreamingAsset(eiffelTower, [], []);
        await expect(ctx().service.getMainPlaylist(viewer, targetAssetId)).rejects.toThrow('No supported variants');
        expect(ctx().deps.websocket.serverSend).not.toHaveBeenCalled();
      },
    ],
    [
      'resolves even when the worker fires onSessionResult synchronously during send',
      async () => {
        const { service, deps } = ctx();
        prepareStreamingAsset(eiffelTower, fullCodecList);
        deps.websocket.serverSend.mockImplementation((...args) => {
          if (args[0] === 'HlsSessionRequest') {
            service.onSessionResult({ sessionId: STREAM_SESSION_ID });
          }
        });
        vi.useFakeTimers();
        try {
          const pending = service.getMainPlaylist(viewer, targetAssetId).catch((error: unknown) => error);
          await vi.advanceTimersByTimeAsync(5000);
          expect(await pending).toBe(getEiffelMasterWithAv1());
        } finally {
          vi.useRealTimers();
        }
      },
    ],
    [
      'emits every ladder rung up to 4K with matching codec levels for 29.83fps source',
      async () => {
        prepareStreamingAsset(waterfall, fullCodecList, fullResolutionLadder);
        await expect(ctx().service.getMainPlaylist(viewer, targetAssetId)).resolves.toBe(getWaterfallMasterWithAv1());
      },
    ],
    [
      'throws BadRequestException when realtime transcoding is turned off',
      async () => {
        const { service, deps } = ctx();
        deps.access.asset.checkOwnerAccess.mockResolvedValue(new Set([targetAssetId]));
        deps.systemMetadata.get.mockResolvedValue({ ffmpeg: { realtime: { enabled: false } } });
        await expect(service.getMainPlaylist(viewer, targetAssetId)).rejects.toBeInstanceOf(BadRequestException);
      },
    ],
    [
      'throws NotFoundException when video stream metadata is not ready',
      async () => {
        const { service, deps } = ctx();
        deps.access.asset.checkOwnerAccess.mockResolvedValue(new Set([targetAssetId]));
        deps.systemMetadata.get.mockResolvedValue({ ffmpeg: { realtime: { enabled: true } } });
        await expect(service.getMainPlaylist(viewer, targetAssetId)).rejects.toBeInstanceOf(NotFoundException);
      },
    ],
  ];
}

function buildHlsMediaPlaylistCases(ctx: HlsCtx): SpecEntry[] {
  const viewer = factory.auth();
  const targetAssetId = 'asset-1';
  const vodSamples = [
    { sample: eiffelTower, expected: buildVodMediaPlaylist(11, '2.007387', '0.281034') },
    { sample: waterfall, expected: buildVodMediaPlaylist(5, '2.011405', '0.301711') },
    { sample: train, expected: buildVodMediaPlaylist(10, '2.016412', '1.574216') },
  ];
  return [
    ...vodSamples.map(({ sample, expected }): SpecEntry => [
      `renders exact FFmpeg-compatible VOD playlist for ${sample.originalPath}`,
      async () => {
        const { service, deps } = ctx();
        deps.access.asset.checkOwnerAccess.mockResolvedValue(new Set([targetAssetId]));
        deps.videoStream.getForMediaPlaylist.mockResolvedValue(sample);
        await expect(service.getMediaPlaylist(viewer, targetAssetId, STREAM_SESSION_ID, 0)).resolves.toBe(expected);
      },
    ]),
    [
      'throws NotFoundException when playlist metadata cannot be fetched',
      async () => {
        const { service, deps } = ctx();
        deps.access.asset.checkOwnerAccess.mockResolvedValue(new Set([targetAssetId]));
        await expect(service.getMediaPlaylist(viewer, targetAssetId, STREAM_SESSION_ID, 0)).rejects.toBeInstanceOf(
          NotFoundException,
        );
      },
    ],
    [
      'prewarms the segment matching an explicit playback position hint',
      async () => {
        const { service, deps } = ctx();
        deps.access.asset.checkOwnerAccess.mockResolvedValue(new Set([targetAssetId]));
        deps.videoStream.getForMediaPlaylist.mockResolvedValue(eiffelTower);
        await service.getMediaPlaylist(viewer, targetAssetId, STREAM_SESSION_ID, 1, 10.5);
        expect(deps.websocket.serverSend).toHaveBeenCalledWith('HlsSegmentRequest', {
          sessionId: STREAM_SESSION_ID,
          assetId: targetAssetId,
          variantIndex: 1,
          segmentIndex: 5,
        });
      },
    ],
    [
      'prewarms the next segment after prior segment traffic when no hint is provided',
      async () => {
        const { service, deps } = ctx();
        deps.access.asset.checkOwnerAccess.mockResolvedValue(new Set([targetAssetId]));
        deps.videoStream.getSession.mockResolvedValue({ id: STREAM_SESSION_ID, assetId: targetAssetId } as never);
        deps.storage.checkFileExists.mockResolvedValue(true);
        await service.getSegment(viewer, targetAssetId, STREAM_SESSION_ID, 0, 'seg_5.m4s');
        deps.videoStream.getForMediaPlaylist.mockResolvedValue(eiffelTower);
        await service.getMediaPlaylist(viewer, targetAssetId, STREAM_SESSION_ID, 1);
        expect(deps.websocket.serverSend).toHaveBeenCalledWith('HlsSegmentRequest', {
          sessionId: STREAM_SESSION_ID,
          assetId: targetAssetId,
          variantIndex: 1,
          segmentIndex: 6,
        });
      },
    ],
    [
      'skips prewarming when neither a hint nor previous segment activity exists',
      async () => {
        const { service, deps } = ctx();
        deps.access.asset.checkOwnerAccess.mockResolvedValue(new Set([targetAssetId]));
        deps.videoStream.getForMediaPlaylist.mockResolvedValue(eiffelTower);
        await service.getMediaPlaylist(viewer, targetAssetId, STREAM_SESSION_ID, 1);
        expect(deps.websocket.serverSend).not.toHaveBeenCalled();
      },
    ],
    [
      'skips prewarming when the requested variant is already active',
      async () => {
        const { service, deps } = ctx();
        deps.access.asset.checkOwnerAccess.mockResolvedValue(new Set([targetAssetId]));
        deps.videoStream.getSession.mockResolvedValue({ id: STREAM_SESSION_ID, assetId: targetAssetId } as never);
        deps.storage.checkFileExists.mockResolvedValue(true);
        await service.getSegment(viewer, targetAssetId, STREAM_SESSION_ID, 1, 'seg_5.m4s');
        deps.videoStream.getForMediaPlaylist.mockResolvedValue(eiffelTower);
        await service.getMediaPlaylist(viewer, targetAssetId, STREAM_SESSION_ID, 1, 12.5);
        expect(deps.websocket.serverSend).not.toHaveBeenCalledWith('HlsSegmentRequest', expect.anything());
      },
    ],
  ];
}

function buildHlsSegmentCases(ctx: HlsCtx): SpecEntry[] {
  const viewer = factory.auth();
  const targetAssetId = 'asset-1';
  const defaultVariant = 0;
  const errorCases = [
    {
      reason: 'segment failed',
      notify: (svc: InstanceType<typeof HlsService>) =>
        svc.onSegmentResult({
          sessionId: STREAM_SESSION_ID,
          variantIndex: defaultVariant,
          segmentIndex: 1,
          error: 'segment failed',
        }),
    },
    {
      reason: 'session failed',
      notify: (svc: InstanceType<typeof HlsService>) =>
        svc.onSessionResult({ sessionId: STREAM_SESSION_ID, error: 'session failed' }),
    },
    {
      reason: 'Session ended',
      notify: (svc: InstanceType<typeof HlsService>) => svc.onSessionEnd({ sessionId: STREAM_SESSION_ID }),
    },
  ];
  const heartbeatCases = [
    { file: 'init.mp4', initHint: undefined, expectedSegment: 0, label: 'initial init.mp4' },
    { file: 'seg_5.m4s', initHint: undefined, expectedSegment: 5, label: 'media segment seg_5.m4s' },
    { file: 'init.mp4', initHint: 7, expectedSegment: 7, label: 'init.mp4 with explicit hint' },
    { file: 'seg_5.m4s', initHint: 99, expectedSegment: 5, label: 'media segment ignoring initSegment hint' },
  ];
  return [
    [
      'deduplicates worker transcode requests while returning distinct response objects to waiters',
      async () => {
        const { service, deps } = ctx();
        deps.storage.checkFileExists.mockResolvedValue(false);
        const concurrent = Array.from({ length: 8 }, () =>
          service.getSegment(viewer, targetAssetId, STREAM_SESSION_ID, defaultVariant, 'seg_1.m4s'),
        );
        await new Promise((resolve) => setImmediate(resolve));
        service.onSegmentResult({ sessionId: STREAM_SESSION_ID, variantIndex: defaultVariant, segmentIndex: 1 });
        const responses = await Promise.all(concurrent);
        const sentSegmentRequests = deps.websocket.serverSend.mock.calls.filter(([ev]) => ev === 'HlsSegmentRequest');
        expect(sentSegmentRequests).toHaveLength(1);
        expect(deps.storage.checkFileExists).toHaveBeenCalledOnce();
        expect(new Set(responses).size).toBe(8);
        for (const response of responses) {
          expect(response).toEqual(
            expect.objectContaining({ path: expect.stringContaining('seg_1.m4s'), contentType: 'video/mp4' }),
          );
        }
      },
    ],
    ...errorCases.map(({ reason, notify }): SpecEntry => [
      `rejects every concurrent waiter with the shared error when ${reason}`,
      async () => {
        const { service, deps } = ctx();
        deps.storage.checkFileExists.mockResolvedValue(false);
        const concurrent = Array.from({ length: 8 }, () =>
          service
            .getSegment(viewer, targetAssetId, STREAM_SESSION_ID, defaultVariant, 'seg_1.m4s')
            .catch((error: unknown) => error),
        );
        await new Promise((resolve) => setImmediate(resolve));
        notify(service);
        const errors = await Promise.all(concurrent);
        for (const err of errors) {
          expect(err).toBeInstanceOf(Error);
          expect((err as Error).message).toBe(reason);
          expect(err).toBe(errors[0]);
        }
      },
    ]),
    ...heartbeatCases.map(({ file, initHint, expectedSegment, label }): SpecEntry => [
      `sends HlsHeartbeat with segmentIndex ${expectedSegment} for ${label}`,
      async () => {
        const { service, deps } = ctx();
        await service.getSegment(viewer, targetAssetId, STREAM_SESSION_ID, defaultVariant, file, initHint);
        expect(deps.websocket.serverSend).toHaveBeenCalledWith('HlsHeartbeat', {
          sessionId: STREAM_SESSION_ID,
          variantIndex: defaultVariant,
          segmentIndex: expectedSegment,
        });
      },
    ]),
    [
      'advances init.mp4 heartbeat to lastRequested + 1 when no hint is passed',
      async () => {
        const { service, deps } = ctx();
        await service.getSegment(viewer, targetAssetId, STREAM_SESSION_ID, defaultVariant, 'seg_5.m4s');
        deps.websocket.serverSend.mockClear();
        await service.getSegment(viewer, targetAssetId, STREAM_SESSION_ID, defaultVariant, 'init.mp4');
        expect(deps.websocket.serverSend).toHaveBeenCalledWith('HlsHeartbeat', {
          sessionId: STREAM_SESSION_ID,
          variantIndex: defaultVariant,
          segmentIndex: 6,
        });
      },
    ],
    [
      'prefers an explicit initSegment hint over lastRequested + 1',
      async () => {
        const { service, deps } = ctx();
        await service.getSegment(viewer, targetAssetId, STREAM_SESSION_ID, defaultVariant, 'seg_5.m4s');
        deps.websocket.serverSend.mockClear();
        await service.getSegment(viewer, targetAssetId, STREAM_SESSION_ID, defaultVariant, 'init.mp4', 10);
        expect(deps.websocket.serverSend).toHaveBeenCalledWith('HlsHeartbeat', {
          sessionId: STREAM_SESSION_ID,
          variantIndex: defaultVariant,
          segmentIndex: 10,
        });
      },
    ],
    [
      'resets lastRequested when seeking backwards to an earlier segment',
      async () => {
        const { service, deps } = ctx();
        await service.getSegment(viewer, targetAssetId, STREAM_SESSION_ID, defaultVariant, 'seg_5.m4s');
        await service.getSegment(viewer, targetAssetId, STREAM_SESSION_ID, defaultVariant, 'seg_3.m4s');
        deps.websocket.serverSend.mockClear();
        await service.getSegment(viewer, targetAssetId, STREAM_SESSION_ID, defaultVariant, 'init.mp4');
        expect(deps.websocket.serverSend).toHaveBeenCalledWith('HlsHeartbeat', {
          sessionId: STREAM_SESSION_ID,
          variantIndex: defaultVariant,
          segmentIndex: 4,
        });
      },
    ],
    [
      'isolates segment progress across independent sessions',
      async () => {
        const { service, deps } = ctx();
        await service.getSegment(viewer, targetAssetId, 'session-a', defaultVariant, 'seg_5.m4s');
        await service.getSegment(viewer, targetAssetId, 'session-b', defaultVariant, 'seg_2.m4s');
        deps.websocket.serverSend.mockClear();
        await service.getSegment(viewer, targetAssetId, 'session-a', defaultVariant, 'init.mp4');
        await service.getSegment(viewer, targetAssetId, 'session-b', defaultVariant, 'init.mp4');
        expect(deps.websocket.serverSend).toHaveBeenCalledWith('HlsHeartbeat', {
          sessionId: 'session-a',
          variantIndex: defaultVariant,
          segmentIndex: 6,
        });
        expect(deps.websocket.serverSend).toHaveBeenCalledWith('HlsHeartbeat', {
          sessionId: 'session-b',
          variantIndex: defaultVariant,
          segmentIndex: 3,
        });
      },
    ],
    [
      'cancels waiters on the prior variant when playback switches variants',
      async () => {
        const { service, deps } = ctx();
        deps.storage.checkFileExists.mockResolvedValueOnce(false);
        const staleRequest = service.getSegment(viewer, targetAssetId, STREAM_SESSION_ID, 0, 'seg_1.m4s');
        await new Promise((resolve) => setImmediate(resolve));
        await service.getSegment(viewer, targetAssetId, STREAM_SESSION_ID, 1, 'seg_1.m4s');
        await expect(staleRequest).rejects.toThrow('Variant changed');
      },
    ],
    [
      'throws NotFoundException when the session record is absent',
      async () => {
        const { service, deps } = ctx();
        deps.videoStream.getSession.mockReset();
        await expect(
          service.getSegment(viewer, targetAssetId, STREAM_SESSION_ID, defaultVariant, 'init.mp4'),
        ).rejects.toBeInstanceOf(NotFoundException);
      },
    ],
    [
      'rejects a session bound to a different asset before probing disk or worker',
      async () => {
        const { service, deps } = ctx();
        deps.videoStream.getSession.mockResolvedValueOnce({ id: STREAM_SESSION_ID, assetId: 'other-asset' } as never);
        await expect(
          service.getSegment(viewer, targetAssetId, STREAM_SESSION_ID, 0, 'seg_1.m4s'),
        ).rejects.toBeInstanceOf(NotFoundException);
        expect(deps.storage.checkFileExists).not.toHaveBeenCalled();
        expect(deps.websocket.serverSend).not.toHaveBeenCalled();
      },
    ],
    [
      'handles a segment completion arriving while the disk existence check is still in flight',
      async () => {
        const { service, deps } = ctx();
        const deferredExists = Promise.withResolvers<boolean>();
        deps.storage.checkFileExists.mockReturnValueOnce(deferredExists.promise);
        vi.useFakeTimers();
        try {
          const outcome = service
            .getSegment(viewer, targetAssetId, STREAM_SESSION_ID, 0, 'seg_1.m4s')
            .catch((error: unknown) => error);
          await vi.advanceTimersByTimeAsync(0);
          service.onSegmentResult({ sessionId: STREAM_SESSION_ID, variantIndex: 0, segmentIndex: 1 });
          deferredExists.resolve(false);
          await vi.advanceTimersByTimeAsync(15_000);
          expect(await outcome).toEqual(expect.objectContaining({ path: expect.stringContaining('seg_1.m4s') }));
          const dispatchedRequests = deps.websocket.serverSend.mock.calls.filter(([ev]) => ev === 'HlsSegmentRequest');
          expect(dispatchedRequests).toHaveLength(0);
        } finally {
          vi.useRealTimers();
        }
      },
    ],
  ];
}

type MasterVariantSpec = {
  index: number;
  bandwidth: number;
  resolution: string;
  codec: string;
};

function buildVodMediaPlaylist(regularCount: number, regularDuration: string, finalDuration: string) {
  const lines = [
    '#EXTM3U',
    '#EXT-X-VERSION:7',
    '#EXT-X-INDEPENDENT-SEGMENTS',
    '#EXT-X-TARGETDURATION:2',
    '#EXT-X-MEDIA-SEQUENCE:0',
    '#EXT-X-PLAYLIST-TYPE:VOD',
    '#EXT-X-MAP:URI="init.mp4"',
  ];
  for (let idx = 0; idx < regularCount; idx++) {
    lines.push(`#EXTINF:${regularDuration},`, `seg_${idx}.m4s`);
  }
  lines.push(`#EXTINF:${finalDuration},`, `seg_${regularCount}.m4s`, '#EXT-X-ENDLIST', '');
  return lines.join('\n');
}

function buildMasterPlaylist(frameRate: string, variants: MasterVariantSpec[]) {
  const lines = ['#EXTM3U', '#EXT-X-VERSION:7', '#EXT-X-INDEPENDENT-SEGMENTS'];
  for (const variant of variants) {
    lines.push(
      `#EXT-X-STREAM-INF:BANDWIDTH=${variant.bandwidth},RESOLUTION=${variant.resolution},CODECS="${variant.codec},mp4a.40.2",VIDEO-RANGE=SDR,FRAME-RATE=${frameRate}`,
      `${STREAM_SESSION_ID}/${variant.index}/playlist.m3u8`,
    );
  }
  lines.push('');
  return lines.join('\n');
}

const EIFFEL_VARIANTS: MasterVariantSpec[] = [
  { index: 0, bandwidth: 1_350_000, resolution: '480x852', codec: 'av01.0.04M.08' },
  { index: 1, bandwidth: 1_620_000, resolution: '480x852', codec: 'hvc1.1.6.L90.B0' },
  { index: 2, bandwidth: 3_375_000, resolution: '480x852', codec: 'avc1.64001e' },
  { index: 3, bandwidth: 2_700_000, resolution: '720x1280', codec: 'av01.0.05M.08' },
  { index: 4, bandwidth: 3_375_000, resolution: '720x1280', codec: 'hvc1.1.6.L93.B0' },
  { index: 5, bandwidth: 6_750_000, resolution: '720x1280', codec: 'avc1.64001f' },
  { index: 6, bandwidth: 5_400_000, resolution: '1080x1920', codec: 'av01.0.08M.08' },
  { index: 7, bandwidth: 6_075_000, resolution: '1080x1920', codec: 'hvc1.1.6.L120.B0' },
  { index: 8, bandwidth: 10_800_000, resolution: '1080x1920', codec: 'avc1.640028' },
];

const WATERFALL_VARIANTS: MasterVariantSpec[] = [
  { index: 0, bandwidth: 1_350_000, resolution: '480x852', codec: 'av01.0.04M.08' },
  { index: 1, bandwidth: 1_620_000, resolution: '480x852', codec: 'hvc1.1.6.L90.B0' },
  { index: 2, bandwidth: 3_375_000, resolution: '480x852', codec: 'avc1.64001f' },
  { index: 3, bandwidth: 2_700_000, resolution: '720x1280', codec: 'av01.0.05M.08' },
  { index: 4, bandwidth: 3_375_000, resolution: '720x1280', codec: 'hvc1.1.6.L93.B0' },
  { index: 5, bandwidth: 6_750_000, resolution: '720x1280', codec: 'avc1.64001f' },
  { index: 6, bandwidth: 5_400_000, resolution: '1080x1920', codec: 'av01.0.08M.08' },
  { index: 7, bandwidth: 6_075_000, resolution: '1080x1920', codec: 'hvc1.1.6.L120.B0' },
  { index: 8, bandwidth: 10_800_000, resolution: '1080x1920', codec: 'avc1.640028' },
  { index: 9, bandwidth: 9_450_000, resolution: '1440x2560', codec: 'av01.0.12M.08' },
  { index: 10, bandwidth: 10_800_000, resolution: '1440x2560', codec: 'hvc1.1.6.L150.B0' },
  { index: 11, bandwidth: 18_900_000, resolution: '1440x2560', codec: 'avc1.640032' },
  { index: 12, bandwidth: 16_200_000, resolution: '2160x3840', codec: 'av01.0.12M.08' },
  { index: 13, bandwidth: 18_900_000, resolution: '2160x3840', codec: 'hvc1.1.6.L150.B0' },
  { index: 14, bandwidth: 33_750_000, resolution: '2160x3840', codec: 'avc1.640033' },
];

function getEiffelMasterWithAv1() {
  return buildMasterPlaylist('24.908', EIFFEL_VARIANTS);
}

function getEiffelMasterWithoutAv1() {
  return buildMasterPlaylist(
    '24.908',
    EIFFEL_VARIANTS.filter((variant) => !variant.codec.startsWith('av01')),
  );
}

function getWaterfallMasterWithAv1() {
  return buildMasterPlaylist('29.830', WATERFALL_VARIANTS);
}
