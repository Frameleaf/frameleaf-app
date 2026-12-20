import * as hlsConstants from 'src/constants.js';
import { TranscodingService } from 'src/services/transcoding.service.js';
import * as dbUtilsMod from 'src/utils/database.js';
import { eiffelTower, train, waterfall } from 'test/fixtures/media.stub.js';
import { ServiceMocks, mockSpawn, newTestService } from 'test/utils.js';

const { VIDEO_STREAM_SESSION_PK_CONSTRAINT } = dbUtilsMod;

const { HLS_BACKPRESSURE_PAUSE_SEGMENTS, HLS_BACKPRESSURE_RESUME_SEGMENTS, HLS_CLEANUP_INTERVAL_MS } = hlsConstants;
const { HLS_INACTIVITY_TIMEOUT_MS, HLS_LEASE_DURATION_MS, HLS_RESTART_LOOKAHEAD_SEGMENTS } = hlsConstants;

const withFakeClock = async (fn: () => Promise<void>) => {
  vi.useFakeTimers();
  try {
    await fn();
  } finally {
    vi.useRealTimers();
  }
};

const spawnPair = () => [mockSpawn(0, '', ''), mockSpawn(0, '', '')] as const;

const buildExpectedCommand = (variant: number, videoCodec: string, encoderFlags: string[], vfScale?: string) => [
  '-nostdin',
  '-nostats',
  '-i',
  'eiffel-tower.mp4',
  '-c:v',
  videoCodec,
  '-c:a',
  'aac',
  '-map',
  '0:0',
  '-map_metadata',
  '-1',
  '-map',
  '0:1',
  '-ac',
  '2',
  '-g',
  '50',
  '-keyint_min',
  '50',
  ...encoderFlags,
  '-copyts',
  '-r',
  '50130000/2012606',
  '-avoid_negative_ts',
  'disabled',
  '-f',
  'hls',
  '-hls_time',
  '2',
  '-hls_list_size',
  '0',
  '-hls_segment_type',
  'fmp4',
  '-hls_fmp4_init_filename',
  'init.mp4',
  '-hls_segment_options',
  'movflags=+frag_discont',
  '-hls_flags',
  'temp_file',
  '-hls_segment_filename',
  `/data/encoded-video/user-1/se/ss/session-1/${variant}/seg_%d.m4s`,
  '-start_number',
  '0',
  ...(vfScale ? ['-vf', vfScale] : []),
  `/data/encoded-video/user-1/se/ss/session-1/${variant}/playlist.m3u8`,
];

describe('TranscodingService', suiteBlock_1);
function suiteBlock_1() {
  let service: TranscodingService;
  let deps: ServiceMocks;

  const sid = 'session-1';
  const aid = 'asset-1';
  const uid = 'user-1';
  const baseSession = { sessionId: sid, assetId: aid, ownerId: uid };

  function emitSegmentFile(segIndex: number) {
    const watcher = vi.mocked(deps.storage.watchDir).mock.lastCall?.[1];
    expect(watcher).toBeDefined();
    watcher!('rename', `seg_${segIndex}.m4s`);
  }
  function emitSegmentRange(from: number, to: number) {
    for (let idx = from; idx <= to; idx += 1) emitSegmentFile(idx);
  }
  function initHarness() {
    const harness = newTestService(TranscodingService);
    service = harness.sut;
    deps = harness.mocks;
    deps.systemMetadata.get.mockResolvedValue({ ffmpeg: { realtime: { enabled: true } } });
    deps.videoStream.getForTranscoding.mockResolvedValue(eiffelTower);
  }
  beforeEach(initHarness);
  describe('session creation', suiteBlock_2);
  function suiteBlock_2() {
    const createCases: Array<[string, () => Promise<void>]> = [
      [
        'persists the session row and broadcasts HlsSessionResult',
        async () => {
          await service.onSessionRequest(baseSession);
          const expectedRow = { assetId: aid, expiresAt: expect.any(Date), id: sid };
          expect(deps.videoStream.createSession).toHaveBeenCalledWith(expectedRow);
          expect(deps.websocket.serverSend).toHaveBeenCalledWith('HlsSessionResult', { sessionId: sid });
        },
      ],
      [
        'ignores duplicate primary-key conflicts during replay',
        async () => {
          deps.videoStream.createSession.mockRejectedValue({ constraint_name: VIDEO_STREAM_SESSION_PK_CONSTRAINT });
          await service.onSessionRequest(baseSession);
          expect(deps.websocket.serverSend).not.toHaveBeenCalled();
        },
      ],
      [
        'broadcasts an error result on unexpected database errors',
        async () => {
          deps.videoStream.createSession.mockRejectedValue(new Error('database is down'));
          await service.onSessionRequest(baseSession);
          const expectedFailure = { error: 'Failed to create HLS session', sessionId: sid };
          expect(deps.websocket.serverSend).toHaveBeenCalledWith('HlsSessionResult', expectedFailure);
        },
      ],
    ] as const;
    for (const [label, runCase] of createCases) it(label, runCase);
  }

  async function verifyInFlightCancel(trigger: 'end' | 'shutdown') {
    await service.onSessionRequest(baseSession);
    const deferred = Promise.withResolvers<typeof eiffelTower>();
    deps.videoStream.getForTranscoding.mockReturnValueOnce(deferred.promise);
    deps.process.spawn.mockReturnValue(mockSpawn(0, '', ''));
    const segReq = { sessionId: sid, assetId: aid, variantIndex: 0, segmentIndex: 0 };
    const pendingStart = service.onSegmentRequest(segReq);
    await vi.waitFor(() => expect(deps.videoStream.getForTranscoding).toHaveBeenCalledOnce());
    await (trigger === 'shutdown' ? service.onShutdown() : service.onSessionEnd({ sessionId: sid }));
    deferred.resolve(eiffelTower);
    await pendingStart;
    expect(deps.process.spawn).not.toHaveBeenCalled();
    expect(deps.storage.mkdirSync).not.toHaveBeenCalled();
    expect(deps.storage.watchDir).not.toHaveBeenCalled();
    expect(deps.videoStream.deleteSession).toHaveBeenCalledWith(sid);
  }
  describe('session termination', suiteBlock_6);
  function suiteBlock_6() {
    const cancelCases: Array<[string, () => Promise<void>]> = (['end', 'shutdown'] as const).map((trigger) => [
      `cancels an in-flight start without spawning FFmpeg after ${trigger}`,
      () => verifyInFlightCancel(trigger),
    ]);
    const endCases: Array<[string, () => Promise<void>]> = [
      ...cancelCases,
      [
        'kills the active FFmpeg process, unlinks its directory, and deletes the DB row',
        async () => {
          await service.onSessionRequest(baseSession);
          const child = mockSpawn(0, '', '');
          deps.process.spawn.mockReturnValue(child);
          await service.onSegmentRequest({ sessionId: sid, assetId: aid, variantIndex: 0, segmentIndex: 0 });
          await service.onSessionEnd({ sessionId: sid });
          expect(child.kill).toHaveBeenCalled();
          expect(deps.storage.unlinkDir).toHaveBeenCalled();
          expect(deps.videoStream.deleteSession).toHaveBeenCalledWith(sid);
        },
      ],
      [
        'ignores end requests for unknown sessions',
        async () => {
          await service.onSessionEnd({ sessionId: 'never-created' });
          expect(deps.videoStream.deleteSession).not.toHaveBeenCalled();
          expect(deps.storage.unlinkDir).not.toHaveBeenCalled();
        },
      ],
    ] as const;
    for (const [label, runCase] of endCases) it(label, runCase);
  }
  describe('heartbeat lease renewal', suiteBlock_9);
  function suiteBlock_9() {
    const leaseCases: Array<[string, () => Promise<void>]> = [
      [
        'retries lease renewal after an earlier extendSession failure',
        () =>
          withFakeClock(async () => {
            await service.onSessionRequest(baseSession);
            vi.setSystemTime(Date.now() + HLS_LEASE_DURATION_MS / 2 + 1);
            deps.videoStream.extendSession.mockRejectedValueOnce(new Error('database unavailable'));
            deps.videoStream.extendSession.mockResolvedValueOnce(undefined);
            await expect(service.onHeartbeat({ sessionId: sid })).rejects.toThrow('database unavailable');
            await service.onHeartbeat({ sessionId: sid });
            await service.onHeartbeat({ sessionId: sid });
            expect(deps.videoStream.extendSession).toHaveBeenCalledTimes(2);
          }),
      ],
      [
        'coalesces concurrent lease renewals and propagates failure to all waiters',
        () =>
          withFakeClock(async () => {
            await service.onSessionRequest(baseSession);
            vi.setSystemTime(Date.now() + HLS_LEASE_DURATION_MS / 2 + 1);
            const deferred = Promise.withResolvers<void>();
            deps.videoStream.extendSession.mockReturnValueOnce(deferred.promise);
            const first = service.onHeartbeat({ sessionId: sid });
            const second = service.onHeartbeat({ sessionId: sid, segmentIndex: 0 });
            const settled = Promise.allSettled([first, second]);
            const failure = new Error('database unavailable');
            deferred.reject(failure);
            expect(await settled).toEqual([
              { status: 'rejected', reason: failure },
              { status: 'rejected', reason: failure },
            ]);
            expect(deps.videoStream.extendSession).toHaveBeenCalledTimes(1);
            await service.onHeartbeat({ sessionId: sid });
            expect(deps.videoStream.extendSession).toHaveBeenCalledTimes(2);
          }),
      ],
      [
        'does not renew at the exact half-lease boundary',
        () =>
          withFakeClock(async () => {
            await service.onSessionRequest(baseSession);
            vi.setSystemTime(Date.now() + HLS_LEASE_DURATION_MS / 2);
            await service.onHeartbeat({ sessionId: sid });
            expect(deps.videoStream.extendSession).not.toHaveBeenCalled();
          }),
      ],
      [
        'renews the DB lease once remaining time drops below half',
        () =>
          withFakeClock(async () => {
            await service.onSessionRequest(baseSession);
            const pastHalfLease = Date.now() + HLS_LEASE_DURATION_MS / 2 + 1;
            vi.setSystemTime(pastHalfLease);
            await service.onHeartbeat({ sessionId: sid });
            expect(deps.videoStream.extendSession).toHaveBeenCalledWith(sid, expect.any(Date));
          }),
      ],
      [
        'skips DB renewal while the lease is still fresh',
        async () => {
          await service.onSessionRequest(baseSession);
          await service.onHeartbeat({ sessionId: sid });
          expect(deps.videoStream.extendSession).not.toHaveBeenCalled();
        },
      ],
      [
        'ignores heartbeats for unknown sessions',
        async () => {
          await service.onHeartbeat({ sessionId: 'never-created' });
          expect(deps.videoStream.extendSession).not.toHaveBeenCalled();
        },
      ],
    ] as const;
    for (const [label, runCase] of leaseCases) it(label, runCase);
  }
  describe('segment requests and process lifecycle', suiteBlock_13);
  function suiteBlock_13() {
    const startSession = async () => {
      await service.onSessionRequest(baseSession);
      deps.websocket.serverSend.mockClear();
    };
    beforeEach(startSession);

    const restartScenarios = [
      ['switching to a different variant', [0, 0], [1, 0]],
      ['seeking before the active start segment', [0, 5], [0, 2]],
      ['seeking beyond the lookahead window', [0, 0], [0, HLS_RESTART_LOOKAHEAD_SEGMENTS + 1]],
    ] as const;
    for (const [label, firstReq, secondReq] of restartScenarios)
      it(`restarts FFmpeg when ${label}`, async () => {
        const [procA, procB] = spawnPair();
        deps.process.spawn.mockReturnValueOnce(procA).mockReturnValueOnce(procB);
        await service.onSegmentRequest({
          sessionId: sid,
          assetId: aid,
          variantIndex: firstReq[0],
          segmentIndex: firstReq[1],
        });
        await service.onSegmentRequest({
          sessionId: sid,
          assetId: aid,
          variantIndex: secondReq[0],
          segmentIndex: secondReq[1],
        });
        expect(procA.kill).toHaveBeenCalled();
        expect(deps.process.spawn).toHaveBeenCalledTimes(2);
      });

    const lifecycleCases = new Map<string, () => Promise<void>>([
      [
        'spawns FFmpeg on the initial segment request',
        async () => {
          deps.process.spawn.mockReturnValue(mockSpawn(0, '', ''));
          await service.onSegmentRequest({ sessionId: sid, assetId: aid, variantIndex: 0, segmentIndex: 0 });
          expect(deps.process.spawn).toHaveBeenCalledTimes(1);
          expect(deps.process.spawn).toHaveBeenCalledWith('ffmpeg', expect.any(Array), expect.any(Object));
        },
      ],
      [
        'caps logged FFmpeg stderr to the trailing 64 KiB on non-zero exit',
        async () => {
          const child = mockSpawn(0, '', '');
          deps.process.spawn.mockReturnValue(child);
          await service.onSegmentRequest({ sessionId: sid, assetId: aid, variantIndex: 0, segmentIndex: 0 });
          child.stderr.emit('data', Buffer.from('old startup output\n' + 'x'.repeat(131_072)));
          child.stderr.emit('data', Buffer.from('\nterminal failure'));
          const onExit = vi.mocked(child.on).mock.calls.find(([ev]) => ev === 'exit')?.[1];
          onExit?.(1);
          const errorLog = vi
            .mocked(deps.logger.error)
            .mock.calls.find(([msg]) => typeof msg === 'string' && msg.startsWith('FFmpeg exited with code 1'))?.[0];
          expect(errorLog).toBeTypeOf('string');
          expect(String(errorLog)).not.toContain('old startup output');
          expect(String(errorLog)).toMatch(/terminal failure$/);
          expect(String(errorLog).split('\n').slice(1).join('\n')).toHaveLength(65_536);
          const exitPayload = { sessionId: sid, error: 'Transcoding process exited unexpectedly with code 1' };
          expect(deps.websocket.serverSend).toHaveBeenCalledWith('HlsSessionResult', exitPayload);
        },
      ],
      [
        'reuses the running transcode within the lookahead window',
        async () => {
          const [procA] = spawnPair();
          deps.process.spawn.mockReturnValueOnce(procA);
          await service.onSegmentRequest({ sessionId: sid, assetId: aid, variantIndex: 0, segmentIndex: 0 });
          const lookaheadReq = {
            sessionId: sid,
            assetId: aid,
            variantIndex: 0,
            segmentIndex: HLS_RESTART_LOOKAHEAD_SEGMENTS,
          };
          await service.onSegmentRequest(lookaheadReq);
          expect(procA.kill).not.toHaveBeenCalled();
          expect(deps.process.spawn).toHaveBeenCalledTimes(1);
        },
      ],
      [
        'respawns within lookahead if the prior FFmpeg exited abnormally',
        async () => {
          const [procA, procB] = spawnPair();
          deps.process.spawn.mockReturnValueOnce(procA).mockReturnValueOnce(procB);
          await service.onSegmentRequest({ sessionId: sid, assetId: aid, variantIndex: 0, segmentIndex: 0 });
          const handlers = vi.mocked(procA.on).mock.calls as unknown as [string, (code: number | null) => void][];
          handlers.find(([ev]) => ev === 'exit')?.[1](null);
          await service.onSegmentRequest({ sessionId: sid, assetId: aid, variantIndex: 0, segmentIndex: 2 });
          expect(deps.process.spawn).toHaveBeenCalledTimes(2);
          expect(deps.process.spawn.mock.calls[1][1]).toEqual(expect.arrayContaining(['-start_number', '2']));
        },
      ],
      [
        'keeps the newer seek target when an earlier start resolves first',
        async () => {
          const gateA = Promise.withResolvers<typeof eiffelTower>();
          const gateB = Promise.withResolvers<typeof eiffelTower>();
          deps.videoStream.getForTranscoding.mockReturnValueOnce(gateA.promise).mockReturnValueOnce(gateB.promise);
          deps.process.spawn.mockReturnValue(mockSpawn(0, '', ''));
          const startA = service.onSegmentRequest({ sessionId: sid, assetId: aid, variantIndex: 0, segmentIndex: 0 });
          const startB = service.onSegmentRequest({ sessionId: sid, assetId: aid, variantIndex: 0, segmentIndex: 20 });
          await vi.waitFor(() => expect(deps.videoStream.getForTranscoding).toHaveBeenCalledTimes(2));
          gateA.resolve(eiffelTower);
          await startA;
          await service.onSegmentRequest({ sessionId: sid, assetId: aid, variantIndex: 0, segmentIndex: 22 });
          gateB.resolve(eiffelTower);
          await startB;
          expect(deps.process.spawn).toHaveBeenCalledTimes(1);
          expect(deps.process.spawn.mock.calls[0][1]).toEqual(expect.arrayContaining(['-start_number', '20']));
        },
      ],
      [
        'ignores a superseded start even after seeking away and back to its segment',
        async () => {
          const gateA = Promise.withResolvers<typeof eiffelTower>();
          deps.videoStream.getForTranscoding.mockReturnValueOnce(gateA.promise);
          deps.process.spawn.mockReturnValue(mockSpawn(0, '', ''));
          const startA = service.onSegmentRequest({ sessionId: sid, assetId: aid, variantIndex: 0, segmentIndex: 0 });
          await vi.waitFor(() => expect(deps.videoStream.getForTranscoding).toHaveBeenCalledTimes(1));
          await service.onSegmentRequest({ sessionId: sid, assetId: aid, variantIndex: 0, segmentIndex: 20 });
          await service.onSegmentRequest({ sessionId: sid, assetId: aid, variantIndex: 0, segmentIndex: 0 });
          gateA.resolve(eiffelTower);
          await startA;
          expect(deps.process.spawn).toHaveBeenCalledTimes(2);
        },
      ],
      [
        'ignores segment requests for unknown sessions',
        async () => {
          await service.onSegmentRequest({
            sessionId: 'never-created',
            assetId: aid,
            variantIndex: 0,
            segmentIndex: 0,
          });
          expect(deps.process.spawn).not.toHaveBeenCalled();
        },
      ],
      [
        'emits HlsSegmentResult from a restarted FFmpeg after clean exit of the prior process',
        async () => {
          const [procA, procB] = spawnPair();
          deps.process.spawn.mockReturnValueOnce(procA).mockReturnValueOnce(procB);
          await service.onSegmentRequest({ sessionId: sid, assetId: aid, variantIndex: 0, segmentIndex: 10 });
          emitSegmentFile(10);
          const handlers = vi.mocked(procA.on).mock.calls as unknown as [string, (code: number) => void][];
          handlers.find(([ev]) => ev === 'exit')?.[1](0);
          deps.websocket.serverSend.mockClear();
          await service.onSegmentRequest({ sessionId: sid, assetId: aid, variantIndex: 0, segmentIndex: 2 });
          emitSegmentFile(2);
          const expectedEvent = { sessionId: sid, variantIndex: 0, segmentIndex: 2 };
          expect(deps.websocket.serverSend).toHaveBeenCalledWith('HlsSegmentResult', expectedEvent);
        },
      ],
    ]);
    lifecycleCases.forEach((fn, label) => it(label, fn));
  }
  describe('transcode backpressure', suiteBlock_18);
  function suiteBlock_18() {
    let child: ReturnType<typeof mockSpawn>;
    const initBackpressure = async () => {
      child = mockSpawn(0, '', '');
      deps.process.spawn.mockReturnValue(child);
      await service.onSessionRequest(baseSession);
      await service.onSegmentRequest({ sessionId: sid, assetId: aid, variantIndex: 0, segmentIndex: 0 });
    };
    beforeEach(initBackpressure);
    const backpressureCases = new Map<string, () => Promise<void>>([
      [
        'sends SIGSTOP when completed segments exceed the pause lead threshold',
        async () => {
          emitSegmentRange(0, HLS_BACKPRESSURE_PAUSE_SEGMENTS + 1);
          await service.onHeartbeat({ sessionId: sid, segmentIndex: 0 });
          expect(child.kill).toHaveBeenCalledWith('SIGSTOP');
        },
      ],
      [
        'keeps transcoding running when lead exactly matches pause threshold',
        async () => {
          emitSegmentRange(0, HLS_BACKPRESSURE_PAUSE_SEGMENTS);
          await service.onHeartbeat({ sessionId: sid, segmentIndex: 0 });
          expect(child.kill).not.toHaveBeenCalled();
        },
      ],
      [
        'sends SIGCONT once the playback lead falls below the resume threshold',
        async () => {
          emitSegmentRange(0, HLS_BACKPRESSURE_PAUSE_SEGMENTS + 1);
          await service.onHeartbeat({ sessionId: sid, segmentIndex: 0 });
          expect(child.kill).toHaveBeenCalledWith('SIGSTOP');
          vi.mocked(child.kill).mockClear();
          const caughtUpIndex = HLS_BACKPRESSURE_PAUSE_SEGMENTS + 1 - (HLS_BACKPRESSURE_RESUME_SEGMENTS - 1);
          await service.onHeartbeat({ sessionId: sid, segmentIndex: caughtUpIndex });
          expect(child.kill).toHaveBeenCalledWith('SIGCONT');
        },
      ],
      [
        'remains paused inside the hysteresis dead-band',
        async () => {
          emitSegmentRange(0, HLS_BACKPRESSURE_PAUSE_SEGMENTS + 1);
          await service.onHeartbeat({ sessionId: sid, segmentIndex: 0 });
          vi.mocked(child.kill).mockClear();
          const deadBandIndex = HLS_BACKPRESSURE_PAUSE_SEGMENTS + 1 - HLS_BACKPRESSURE_RESUME_SEGMENTS;
          await service.onHeartbeat({ sessionId: sid, segmentIndex: deadBandIndex });
          expect(child.kill).not.toHaveBeenCalled();
        },
      ],
      [
        'does nothing before any segment has completed',
        async () => {
          await service.onHeartbeat({ sessionId: sid, segmentIndex: 0 });
          expect(child.kill).not.toHaveBeenCalled();
        },
      ],
      [
        'does nothing when heartbeat carries no segmentIndex',
        async () => {
          emitSegmentRange(0, HLS_BACKPRESSURE_PAUSE_SEGMENTS + 1);
          await service.onHeartbeat({ sessionId: sid });
          expect(child.kill).not.toHaveBeenCalled();
        },
      ],
      [
        'resumes a paused transcode when the client requests the next segment in range',
        async () => {
          emitSegmentRange(0, HLS_BACKPRESSURE_PAUSE_SEGMENTS + 1);
          await service.onHeartbeat({ sessionId: sid, segmentIndex: 0 });
          expect(child.kill).toHaveBeenCalledWith('SIGSTOP');
          vi.mocked(child.kill).mockClear();
          await service.onSegmentRequest({ sessionId: sid, assetId: aid, variantIndex: 0, segmentIndex: 1 });
          expect(child.kill).toHaveBeenCalledWith('SIGCONT');
          expect(deps.process.spawn).toHaveBeenCalledTimes(1);
        },
      ],
      [
        'resets backpressure state after a variant-change respawn',
        async () => {
          const replacement = mockSpawn(0, '', '');
          deps.process.spawn.mockReturnValueOnce(replacement);
          emitSegmentRange(0, HLS_BACKPRESSURE_PAUSE_SEGMENTS + 1);
          await service.onHeartbeat({ sessionId: sid, segmentIndex: 0 });
          expect(child.kill).toHaveBeenCalledWith('SIGSTOP');
          await service.onSegmentRequest({ sessionId: sid, assetId: aid, variantIndex: 1, segmentIndex: 0 });
          vi.mocked(replacement.kill).mockClear();
          await service.onHeartbeat({ sessionId: sid, segmentIndex: 0 });
          expect(replacement.kill).not.toHaveBeenCalled();
        },
      ],
      [
        'drops stale segment notifications from an earlier transcode after restarting',
        async () => {
          const replacement = mockSpawn(0, '', '');
          deps.process.spawn.mockReturnValueOnce(replacement);
          const farAhead = HLS_BACKPRESSURE_PAUSE_SEGMENTS + 5;
          emitSegmentRange(1, farAhead);
          await service.onSegmentRequest({ sessionId: sid, assetId: aid, variantIndex: 1, segmentIndex: 0 });
          vi.mocked(replacement.kill).mockClear();
          deps.websocket.serverSend.mockClear();
          const resultEvent = 'HlsSegmentResult';
          emitSegmentFile(farAhead + 1);
          const staleSegmentMatcher = expect.objectContaining({ segmentIndex: farAhead + 1 });
          expect(deps.websocket.serverSend).not.toHaveBeenCalledWith(resultEvent, staleSegmentMatcher);
          expect(replacement.kill).not.toHaveBeenCalled();
          emitSegmentFile(0);
          expect(deps.websocket.serverSend).toHaveBeenCalledWith(
            resultEvent,
            expect.objectContaining({ segmentIndex: 0 }),
          );
        },
      ],
    ]);
    backpressureCases.forEach((fn, label) => it(label, fn));
  }
  describe('sweeping, shutdown, and expired cleanup', suiteBlock_28);
  function suiteBlock_28() {
    const cleanupCases = new Map<string, () => Promise<void>>([
      [
        'ends inactive sessions once the inactivity timeout elapses',
        () =>
          withFakeClock(async () => {
            await service.onSessionRequest(baseSession);
            deps.websocket.serverSend.mockClear();
            const sweepDelay = HLS_INACTIVITY_TIMEOUT_MS + HLS_CLEANUP_INTERVAL_MS;
            await vi.advanceTimersByTimeAsync(sweepDelay);
            expect(deps.websocket.serverSend).toHaveBeenCalledWith('HlsSessionEnd', { sessionId: sid });
            expect(deps.videoStream.deleteSession).toHaveBeenCalledWith(sid);
          }),
      ],
      [
        'tears down all active sessions on shutdown',
        async () => {
          await service.onSessionRequest({ sessionId: 'session-a', assetId: aid, ownerId: uid });
          await service.onSessionRequest({ sessionId: 'session-b', assetId: aid, ownerId: uid });
          await service.onShutdown();
          expect(deps.videoStream.deleteSession).toHaveBeenCalledWith('session-a');
          expect(deps.videoStream.deleteSession).toHaveBeenCalledWith('session-b');
        },
      ],
      [
        'cleans up expired database sessions under a lock',
        async () => {
          const stale = [
            ['expired-1', 'user-a'],
            ['expired-2', 'user-b'],
          ].map(([id, ownerId]) => ({ id, ownerId }));
          deps.database.withLock.mockImplementation(async (_lock, fn) => fn());
          deps.videoStream.getExpiredSessions.mockResolvedValue(stale);
          await service.onHlsSessionCleanup();
          expect(deps.videoStream.deleteSession).toHaveBeenCalledWith('expired-1');
          expect(deps.videoStream.deleteSession).toHaveBeenCalledWith('expired-2');
          expect(deps.storage.unlinkDir).toHaveBeenCalledTimes(2);
        },
      ],
    ]);
    cleanupCases.forEach((fn, label) => it(label, fn));
  }
  describe('FFmpeg variant command construction', suiteBlock_32);
  function suiteBlock_32() {
    const av1Flags = [
      '-preset 12',
      '-crf 35',
      '-svtav1-params hierarchical-levels=3:lookahead=0:enable-tf=0:mbr=4000k',
    ].flatMap((pair) => pair.split(' '));
    const hevcRaw =
      '-tag:v hvc1 -preset ultrafast -crf 28 -maxrate 2500k -bufsize 5000k -x265-params no-scenecut=1:no-open-gop=1';
    const hevcFlags = hevcRaw.split(' ');
    const avcFlags = '-preset ultrafast -crf 23 -maxrate 2500k -bufsize 5000k -sc_threshold:v 0'.split(' ');
    const variantTuples = new Map<number, string[]>([
      [6, buildExpectedCommand(6, `libsvtav1`, av1Flags)],
      [4, buildExpectedCommand(4, 'libx265', hevcFlags, 'scale=720:-2')],
      [2, buildExpectedCommand(2, 'libx264', avcFlags, 'scale=480:-2')],
    ]);
    for (const [variant, expected] of variantTuples)
      it(`produces the exact FFmpeg argument list for variant ${variant}`, async () => {
        deps.process.spawn.mockReturnValue(mockSpawn(0, '', ''));
        await service.onSessionRequest(baseSession);
        await service.onSegmentRequest({ sessionId: sid, assetId: aid, variantIndex: variant, segmentIndex: 0 });
        expect(deps.process.spawn.mock.calls[0][1]).toEqual(expected);
      });
  }
  describe('FFmpeg per-segment seek offsets', suiteBlock_33);
  function suiteBlock_33() {
    const sampleVideos = new Map<typeof eiffelTower | typeof waterfall | typeof train, number[]>([
      [
        eiffelTower,
        '0,1.9873129263913825,3.994699720726112,6.002086515060841,8.009473309395572,10.016860103730302,12.02424689806503,14.03163369239976,16.03902048673449,18.04640728106922,20.05379407540395,22.061180869738678'
          .split(',')
          .map(Number),
      ],
      [
        waterfall,
        '0,1.994642826321467,4.006047357065803,6.0174518878101395,8.028856418554476,10.040260949298812'
          .split(',')
          .map(Number),
      ],
      [
        train,
        '0,2.007567805804177,4.023979522647139,6.0403912394901,8.056802956333062,10.073214673176023,12.089626390018987,14.106038106861948,16.12244982370491,18.13886154054787,20.15527325739083'
          .split(',')
          .map(Number),
      ],
    ]);
    const seekEntries = [...sampleVideos].flatMap(([media, seeks]) =>
      seeks.map((expectedSeek, idx): [string, () => Promise<void>] => [
        `computes seek flags for ${media.originalPath} segment=${idx}`,
        async () => {
          deps.videoStream.getForTranscoding.mockResolvedValue(media);
          deps.process.spawn.mockReturnValue(mockSpawn(0, '', ''));
          await service.onSessionRequest(baseSession);
          await service.onSegmentRequest({ sessionId: sid, assetId: aid, variantIndex: 0, segmentIndex: idx });
          const spawnedArgs = deps.process.spawn.mock.calls[0][1] as string[];
          if (expectedSeek === 0) {
            expect(spawnedArgs).toEqual(expect.arrayContaining(['-copyts', '-avoid_negative_ts', 'disabled']));
            expect(spawnedArgs).not.toContain('-ss');
          } else {
            expect(spawnedArgs).toEqual(
              expect.arrayContaining(['-ss', String(expectedSeek), '-copyts', '-avoid_negative_ts', 'disabled']),
            );
          }
        },
      ]),
    );
    for (const [label, runCase] of seekEntries) it(label, runCase);
  }
}
