import { Injectable } from '@nestjs/common';
import { ChildProcess } from 'node:child_process';
import { join } from 'node:path';
import type { ArgOf } from 'src/repositories/event.repository.js';
import type { VideoInterfaces } from 'src/types.js';
import {
  HLS_BACKPRESSURE_PAUSE_SEGMENTS,
  HLS_BACKPRESSURE_RESUME_SEGMENTS,
  HLS_CLEANUP_INTERVAL_MS,
  HLS_CRF,
  HLS_INACTIVITY_TIMEOUT_MS,
  HLS_LEASE_DURATION_MS,
  HLS_RESTART_LOOKAHEAD_SEGMENTS,
  HLS_SEGMENT_DURATION,
  HLS_SEGMENT_FILENAME_REGEX,
  HLS_VARIANTS,
} from 'src/constants.js';
import { StorageCore } from 'src/cores/storage.core.js';
import { OnEvent, OnJob } from 'src/decorators.js';
import { DatabaseLock, FrameleafWorker, JobName, QueueName, TranscodeTarget } from 'src/enum.js';
import { BaseService } from 'src/services/base.service.js';
import { isVideoStreamSessionPkConstraint } from 'src/utils/database.js';
import { BaseConfig } from 'src/utils/media.js';

const STDERR_TAIL_LIMIT_BYTES = 65_536;

interface HlsSessionState {
  readonly id: string;
  readonly assetId: string;
  readonly ownerId: string;
  expiresAt: Date;
  leaseRenewal?: Promise<void>;
  lastActivityTime: Date;
  lastClientRequestedSegment: number | null;
  lastCompletedSegment: number | null;
  variantIndex: number | null;
  startSegment: number | null;
  process: ChildProcess | null;
  paused: boolean;
  starting: boolean;
  /** Monotonic generation counter to invalidate superseded async starts or ended sessions. */
  startToken: number;
}

const createSessionState = (
  id: string,
  assetId: string,
  ownerId: string,
  expiresAt: Date,
  now: Date,
): HlsSessionState => ({
  id,
  assetId,
  ownerId,
  expiresAt,
  lastActivityTime: now,
  lastClientRequestedSegment: null,
  lastCompletedSegment: null,
  variantIndex: null,
  startSegment: null,
  process: null,
  paused: false,
  starting: false,
  startToken: 0,
});

const getExpectedSegmentIndex = (session: HlsSessionState): number | null =>
  session.lastCompletedSegment === null ? session.startSegment : session.lastCompletedSegment + 1;

const computeSegmentTiming = (
  packetCount: number,
  timeBase: number,
  totalDuration: number,
  startSegment: number,
): { gop: number; seekSeconds: number } => {
  const fps = (packetCount * timeBase) / totalDuration;
  const gop = Math.ceil(HLS_SEGMENT_DURATION * fps);
  // Seek to the midpoint between CFR slots (startSegment * gop - 1) and (startSegment * gop)
  // so accurate seeking retains the frame quantized to the requested segment boundary.
  const seekSeconds = startSegment > 0 ? (startSegment * gop - 0.5) / fps : 0;
  return { gop, seekSeconds };
};

@Injectable()
export class TranscodingService extends BaseService {
  private readonly sessions = new Map<string, HlsSessionState>();
  private videoInterfaces: VideoInterfaces = { dri: [], mali: false };
  private inactivitySweepTimer: NodeJS.Timeout | null = null;

  @OnEvent({ name: 'AppBootstrap', workers: [FrameleafWorker.Microservices] })
  async onBootstrap(): Promise<void> {
    const [interfaces] = await Promise.all([this.storageCore.getVideoInterfaces(), this.sweepExpiredSessions()]);
    this.videoInterfaces = interfaces;
  }

  @OnEvent({ name: 'AppShutdown', workers: [FrameleafWorker.Microservices] })
  onShutdown(): Promise<void[]> {
    this.clearSweepTimer();
    const activeIds = this.sessions.keys().toArray();
    return Promise.all(activeIds.map((sessionId) => this.onSessionEnd({ sessionId })));
  }

  @OnJob({ name: JobName.HlsSessionCleanup, queue: QueueName.BackgroundTask })
  onHlsSessionCleanup(): Promise<void> {
    return this.sweepExpiredSessions();
  }

  @OnEvent({ name: 'HlsSessionRequest', server: true, workers: [FrameleafWorker.Microservices] })
  async onSessionRequest({ assetId, sessionId, ownerId }: ArgOf<'HlsSessionRequest'>): Promise<void> {
    const now = new Date();
    const expiresAt = new Date(now.getTime() + HLS_LEASE_DURATION_MS);

    try {
      await this.videoStreamRepository.createSession({ id: sessionId, assetId, expiresAt });
      this.sessions.set(sessionId, createSessionState(sessionId, assetId, ownerId, expiresAt, now));
      this.ensureSweepTimer();
      this.websocketRepository.serverSend('HlsSessionResult', { sessionId });
    } catch (error) {
      // A PK conflict means another worker already claimed this session ID.
      if (!isVideoStreamSessionPkConstraint(error)) {
        this.logger.error(`Failed to create HLS session ${sessionId}: ${error}`);
        this.websocketRepository.serverSend('HlsSessionResult', { sessionId, error: 'Failed to create HLS session' });
      }
    }
  }

  @OnEvent({ name: 'HlsSessionEnd', server: true, workers: [FrameleafWorker.Microservices] })
  async onSessionEnd({ sessionId }: ArgOf<'HlsSessionEnd'>): Promise<void> {
    const session = this.sessions.get(sessionId);
    if (!session) {
      return;
    }

    this.sessions.delete(sessionId);
    session.startToken++;
    if (this.sessions.size === 0) {
      this.clearSweepTimer();
    }

    this.terminateProcess(session);
    await this.cleanupSessionDirectory(session);
    await this.videoStreamRepository.deleteSession(sessionId);
  }

  @OnEvent({ name: 'HlsHeartbeat', server: true, workers: [FrameleafWorker.Microservices] })
  async onHeartbeat({ sessionId, segmentIndex }: ArgOf<'HlsHeartbeat'>): Promise<void> {
    const session = this.sessions.get(sessionId);
    if (!session) {
      return;
    }

    const now = new Date();
    session.lastActivityTime = now;

    if (segmentIndex !== undefined) {
      session.lastClientRequestedSegment = segmentIndex;
      this.evaluateBackpressure(session);
    }

    if (session.leaseRenewal) {
      return session.leaseRenewal;
    }

    const remainingMs = session.expiresAt.getTime() - now.getTime();
    if (remainingMs >= HLS_LEASE_DURATION_MS / 2) {
      return;
    }

    const nextExpiresAt = new Date(now.getTime() + HLS_LEASE_DURATION_MS);
    const renewal = Promise.resolve(this.videoStreamRepository.extendSession(sessionId, nextExpiresAt)).then(() => {
      session.expiresAt = nextExpiresAt;
    });
    session.leaseRenewal = renewal;
    try {
      await renewal;
    } finally {
      session.leaseRenewal = undefined;
    }
  }

  @OnEvent({ name: 'HlsSegmentRequest', server: true, workers: [FrameleafWorker.Microservices] })
  async onSegmentRequest({ sessionId, variantIndex, segmentIndex }: ArgOf<'HlsSegmentRequest'>): Promise<void> {
    const session = this.sessions.get(sessionId);
    if (!session) {
      return;
    }

    session.variantIndex ??= variantIndex;
    session.startSegment ??= segmentIndex;

    const expectedSegment = getExpectedSegmentIndex(session)!;
    const requiresRestart =
      session.variantIndex !== variantIndex ||
      segmentIndex < session.startSegment ||
      segmentIndex > expectedSegment + HLS_RESTART_LOOKAHEAD_SEGMENTS;

    if (requiresRestart) {
      this.terminateProcess(session);
      session.variantIndex = variantIndex;
      session.startSegment = segmentIndex;
    } else if (session.process) {
      this.resumeProcess(session);
      return;
    } else if (session.starting) {
      this.logger.debug(`Session ${sessionId} is already starting a transcode, skipping duplicate start request`);
      return;
    }

    // Always anchor a fresh launch to the currently requested segment rather than any stale start index.
    session.startSegment = segmentIndex;
    session.starting = true;
    const token = ++session.startToken;

    try {
      const child = await this.launchTranscode(session, variantIndex, segmentIndex, token);
      if (child) {
        session.process = child;
      }
    } finally {
      if (session.startToken === token) {
        session.starting = false;
      }
    }
  }

  private ensureSweepTimer(): void {
    this.inactivitySweepTimer ??= setInterval(() => void this.sweepInactiveSessions(), HLS_CLEANUP_INTERVAL_MS);
  }

  private clearSweepTimer(): void {
    if (this.inactivitySweepTimer) {
      clearInterval(this.inactivitySweepTimer);
      this.inactivitySweepTimer = null;
    }
  }

  private evaluateBackpressure(session: HlsSessionState): void {
    if (session.lastCompletedSegment === null || session.lastClientRequestedSegment === null) {
      return;
    }

    const segmentLead = session.lastCompletedSegment - session.lastClientRequestedSegment;
    this.logger.debug(`Session ${session.id} lead is ${segmentLead} segments`);

    if (!session.paused && segmentLead > HLS_BACKPRESSURE_PAUSE_SEGMENTS) {
      this.pauseProcess(session);
    } else if (session.paused && segmentLead < HLS_BACKPRESSURE_RESUME_SEGMENTS) {
      this.resumeProcess(session);
    }
  }

  private async launchTranscode(
    session: HlsSessionState,
    variantIndex: number,
    startSegment: number,
    token: number,
  ): Promise<ChildProcess | undefined> {
    const { ffmpeg } = await this.getConfig({ withCache: true });
    const asset = await this.videoStreamRepository.getForTranscoding(session.assetId);
    if (!asset) {
      this.logger.error(`Asset ${session.assetId} not found for HLS transcoding`);
      return;
    }

    if (session.startToken !== token) {
      return;
    }

    const variant = HLS_VARIANTS[variantIndex];
    if (!variant) {
      this.logger.error(`Variant ${variantIndex} out of range for asset ${session.assetId}`);
      await this.failSession(session, `Invalid variant index ${variantIndex}`);
      return;
    }

    const variantDir = StorageCore.getHlsVariantFolder({
      ownerId: session.ownerId,
      sessionId: session.id,
      variantIndex,
    });
    this.storageRepository.mkdirSync(variantDir);

    const { gop, seekSeconds } = computeSegmentTiming(
      asset.packets.packetCount,
      asset.videoStream.timeBase,
      asset.packets.totalDuration,
      startSegment,
    );

    let builder;
    try {
      builder = BaseConfig.create(
        {
          ...ffmpeg,
          targetVideoCodec: variant.codec,
          targetResolution: String(variant.resolution),
          maxBitrate: `${Math.round(variant.bitrate / 1000)}k`,
          gopSize: gop,
          crf: HLS_CRF[variant.codec],
        },
        this.videoInterfaces,
        { strictGop: true, lowLatency: true },
      );
    } catch (error: any) {
      this.logger.error(
        `Failed to create transcode config for variant ${variantIndex} asset ${session.assetId}: ${error?.message ?? error}`,
      );
      await this.failSession(session, `Failed to start transcode: ${error?.message ?? 'unknown error'}`);
      return;
    }

    const args = builder.getHlsCommand(
      {
        initFilename: 'init.mp4',
        inputPath: asset.originalPath,
        packetCount: asset.packets.packetCount,
        playlistFilename: join(variantDir, 'playlist.m3u8'),
        seekSeconds,
        segmentDuration: HLS_SEGMENT_DURATION,
        segmentFilename: join(variantDir, 'seg_%d.m4s'),
        startSegment,
        target: TranscodeTarget.All,
        timeBase: asset.videoStream.timeBase,
        totalDuration: asset.packets.totalDuration,
      },
      asset.videoStream,
      asset.audioStream ?? undefined,
    );

    this.logger.log(
      `Starting HLS transcode for asset ${session.assetId} variant ${variantIndex} with command: ffmpeg ${args.join(' ')}`,
    );

    const child = this.processRepository.spawn('ffmpeg', args, { stdio: ['ignore', 'ignore', 'pipe'] });
    this.bindProcessLifecycle(child, session, variantIndex, variantDir);
    return child;
  }

  private bindProcessLifecycle(
    child: ChildProcess,
    session: HlsSessionState,
    variantIndex: number,
    variantDir: string,
  ): void {
    let stderrTail = '';

    // hlsenc writes segments to `.tmp` and atomically renames them to `seg_N.m4s` when complete.
    const watcher = this.storageRepository.watchDir(variantDir, (eventType, filename) => {
      if (eventType !== 'rename' || !filename || session.process !== child) {
        return;
      }

      const match = HLS_SEGMENT_FILENAME_REGEX.exec(filename);
      if (!match) {
        return;
      }

      const segmentIndex = Number.parseInt(match[1]);
      const expectedSegment = getExpectedSegmentIndex(session);
      if (expectedSegment === null || segmentIndex !== expectedSegment) {
        return;
      }

      session.lastCompletedSegment = segmentIndex;
      this.websocketRepository.serverSend('HlsSegmentResult', {
        sessionId: session.id,
        variantIndex,
        segmentIndex,
      });
      this.evaluateBackpressure(session);
    });

    watcher.on('error', (error) => {
      this.logger.error(`watcher error for ${variantDir}: ${error}`);
    });

    child.stderr!.on('data', (chunk: Buffer) => {
      if (session.process !== child) {
        return;
      }
      stderrTail = (stderrTail + chunk.toString()).slice(-STDERR_TAIL_LIMIT_BYTES);
    });

    child.on('exit', (code) => {
      watcher.close();
      if (session.process !== child || session.variantIndex !== variantIndex) {
        return;
      }

      session.paused = false;
      session.process = null;
      session.lastCompletedSegment = null;

      if (code) {
        this.logger.error(
          `FFmpeg exited with code ${code} for variant ${variantIndex} asset ${session.assetId}\n${stderrTail}`,
        );
        void this.failSession(session, `Transcoding process exited unexpectedly with code ${code}`).catch((error) =>
          this.logger.error(`Failed to end session ${session.id} after ffmpeg exit: ${error}`),
        );
      }
    });
  }

  private failSession(session: HlsSessionState, error: string): Promise<void> {
    this.websocketRepository.serverSend('HlsSessionResult', { sessionId: session.id, error });
    return this.onSessionEnd({ sessionId: session.id });
  }

  private terminateProcess(session: HlsSessionState): void {
    if (!session.process) {
      return;
    }
    // Use SIGKILL so FFmpeg does not flush partial `.tmp` segments into finalized `.m4s` files.
    session.process.kill('SIGKILL');
    session.process = null;
    session.lastCompletedSegment = null;
    session.paused = false;
    this.logger.debug(`Stopped transcoding for session ${session.id}`);
  }

  private pauseProcess(session: HlsSessionState): void {
    if (session.paused || !session.process) {
      return;
    }
    session.process.kill('SIGSTOP');
    session.paused = true;
    this.logger.debug(`Paused transcoding for session ${session.id}`);
  }

  private resumeProcess(session: HlsSessionState): void {
    if (!session.paused || !session.process) {
      return;
    }
    session.process.kill('SIGCONT');
    session.paused = false;
    this.logger.debug(`Resumed transcoding for session ${session.id}`);
  }

  private async cleanupSessionDirectory(session: { ownerId: string; id: string }): Promise<void> {
    const sessionDir = StorageCore.getHlsSessionFolder({ ownerId: session.ownerId, sessionId: session.id });
    try {
      await this.storageRepository.unlinkDir(sessionDir, { recursive: true, force: true });
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code !== 'ENOENT') {
        throw error;
      }
      this.logger.warn(`Session dir ${sessionDir} does not exist.`);
    }
  }

  private sweepInactiveSessions(): Promise<void[]> {
    const cutoffMs = Date.now() - HLS_INACTIVITY_TIMEOUT_MS;
    const staleSessions = this.sessions
      .values()
      .filter((s) => s.lastActivityTime.getTime() < cutoffMs)
      .toArray();

    return Promise.all(
      staleSessions.map(async (session) => {
        try {
          this.websocketRepository.serverSend('HlsSessionEnd', { sessionId: session.id });
          await this.onSessionEnd({ sessionId: session.id });
        } catch (error) {
          this.logger.error(`Failed to sweep inactive HLS session ${session.id}: ${error}`);
        }
      }),
    );
  }

  private sweepExpiredSessions(): Promise<void> {
    return this.databaseRepository.withLock(DatabaseLock.HlsSessionCleanup, async () => {
      const expired = await this.videoStreamRepository.getExpiredSessions();
      await Promise.all(
        expired.map(async (session) => {
          await this.cleanupSessionDirectory(session);
          await this.videoStreamRepository.deleteSession(session.id);
        }),
      );
    });
  }
}
