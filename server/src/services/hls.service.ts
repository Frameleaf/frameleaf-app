import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import { constants as fsConstants } from 'node:fs';
import { join } from 'node:path';
import type { AuthDto } from 'src/dtos/auth.dto.js';
import type { ArgOf } from 'src/repositories/event.repository.js';
import type { VideoPacketInfo, VideoStreamInfo } from 'src/types.js';
import { HLS_SEGMENT_DURATION, HLS_SEGMENT_FILENAME_REGEX, HLS_VARIANTS, HLS_VERSION } from 'src/constants.js';
import { StorageCore } from 'src/cores/storage.core.js';
import { OnEvent } from 'src/decorators.js';
import { ConfigFFmpegDto } from 'src/dtos/config.dto.js';
import { CacheControl, FrameleafWorker, Permission } from 'src/enum.js';
import { BaseService } from 'src/services/base.service.js';
import { PendingEvents } from 'src/utils/event.js';
import { FileDownloadResponse } from 'src/utils/file.js';
import { isLockedPath } from 'src/utils/locked-read.js';
import { getCodecString, getOutputSize } from 'src/utils/media.js';

interface StreamMediaMetadata {
  videoStream: VideoStreamInfo & { timeBase: number };
  packets: VideoPacketInfo;
}

interface SegmentGrid {
  fps: number;
  framesPerSegment: number;
  segmentCount: number;
  segmentDuration: number;
}

interface ActiveHlsSession {
  lastRequestedSegment: number | null;
  lastVariantIndex: number | null;
  principal?: string;
}

const SESSION_WAIT_TIMEOUT_MS = 5000;
const SEGMENT_WAIT_TIMEOUT_MS = 15_000;
const HLS_BANDWIDTH_OVERHEAD = 1.35;
const AAC_LC_CODEC = 'mp4a.40.2';

const resolveStreamPrincipal = (auth: AuthDto): string =>
  auth.sharedLink ? `shared-link:${auth.sharedLink.id}` : `user:${auth.user.id}`;

const buildSegmentKey = ({ sessionId, variantIndex, segmentIndex }: ArgOf<'HlsSegmentResult'>): string =>
  `${sessionId}:${variantIndex}:${segmentIndex}`;

const computeFrameRate = ({ videoStream, packets }: StreamMediaMetadata): number =>
  (packets.packetCount * videoStream.timeBase) / packets.totalDuration;

const computeSegmentGrid = (media: StreamMediaMetadata): SegmentGrid => {
  const fps = computeFrameRate(media);
  const framesPerSegment = Math.ceil(HLS_SEGMENT_DURATION * fps);
  const segmentCount = Math.ceil(media.packets.outputFrames / framesPerSegment);
  return {
    fps,
    framesPerSegment,
    segmentCount,
    segmentDuration: framesPerSegment / fps,
  };
};

const clampPositionToSegment = ({ segmentDuration, segmentCount }: SegmentGrid, positionSeconds: number): number => {
  const rawIndex = Math.floor(positionSeconds / segmentDuration);
  return Math.min(Math.max(rawIndex, 0), segmentCount - 1);
};

const formatMainPlaylist = (sessionId: string, ffmpeg: ConfigFFmpegDto, media: StreamMediaMetadata): string => {
  const fps = computeFrameRate(media);
  const formattedFps = fps.toFixed(3);
  const sourceMinDimension = Math.min(media.videoStream.height, media.videoStream.width);
  const maxAllowedResolution = Math.max(sourceMinDimension, HLS_VARIANTS[0].resolution);
  const { videoCodecs, resolutions } = ffmpeg.realtime;

  const variantLines: string[] = [];
  for (const [index, variant] of HLS_VARIANTS.entries()) {
    const permitted =
      variant.resolution <= maxAllowedResolution &&
      videoCodecs.includes(variant.codec) &&
      resolutions.includes(variant.resolution);
    if (!permitted) {
      continue;
    }

    const { width, height } = getOutputSize(media.videoStream, variant.resolution);
    const videoCodec = getCodecString(variant.codec, width, height, fps);
    const bandwidth = Math.round(variant.bitrate * HLS_BANDWIDTH_OVERHEAD);
    variantLines.push(
      `#EXT-X-STREAM-INF:BANDWIDTH=${bandwidth},RESOLUTION=${width}x${height},CODECS="${videoCodec},${AAC_LC_CODEC}",VIDEO-RANGE=SDR,FRAME-RATE=${formattedFps}`,
      `${sessionId}/${index}/playlist.m3u8`,
    );
  }

  if (variantLines.length === 0) {
    throw new NotFoundException('No supported variants for this video');
  }

  return ['#EXTM3U', `#EXT-X-VERSION:${HLS_VERSION}`, '#EXT-X-INDEPENDENT-SEGMENTS', ...variantLines, ''].join('\n');
};

const formatMediaPlaylist = (media: StreamMediaMetadata, grid: SegmentGrid): string => {
  const { fps, framesPerSegment, segmentCount, segmentDuration } = grid;
  const trailingFrames = media.packets.outputFrames - framesPerSegment * (segmentCount - 1);
  const trailingDuration = trailingFrames / fps;

  const entries: string[] = [
    '#EXTM3U',
    `#EXT-X-VERSION:${HLS_VERSION}`,
    '#EXT-X-INDEPENDENT-SEGMENTS',
    `#EXT-X-TARGETDURATION:${HLS_SEGMENT_DURATION}`,
    '#EXT-X-MEDIA-SEQUENCE:0',
    '#EXT-X-PLAYLIST-TYPE:VOD',
    '#EXT-X-MAP:URI="init.mp4"',
  ];

  const standardExtinf = `#EXTINF:${segmentDuration.toFixed(6)},`;
  for (let index = 0; index < segmentCount - 1; index++) {
    entries.push(standardExtinf, `seg_${index}.m4s`);
  }

  entries.push(`#EXTINF:${trailingDuration.toFixed(6)},`, `seg_${segmentCount - 1}.m4s`, '#EXT-X-ENDLIST', '');
  return entries.join('\n');
};

const resolveRequestedSegmentIndex = (session: ActiveHlsSession, filename: string, initSegment?: number): number => {
  if (filename.endsWith('.mp4')) {
    return initSegment ?? (session.lastRequestedSegment ?? -1) + 1;
  }

  const parsedIndex = Number.parseInt(HLS_SEGMENT_FILENAME_REGEX.exec(filename)![1]);
  session.lastRequestedSegment = parsedIndex;
  return parsedIndex;
};

@Injectable()
export class HlsService extends BaseService {
  private readonly segmentWaiters = new PendingEvents<'HlsSegmentResult'>({ timeoutMs: SEGMENT_WAIT_TIMEOUT_MS });
  private readonly sessionWaiters = new PendingEvents<'HlsSessionResult'>({ timeoutMs: SESSION_WAIT_TIMEOUT_MS });
  private readonly activeSessions = new Map<string, ActiveHlsSession>();

  @OnEvent({ name: 'HlsSessionResult', server: true, workers: [FrameleafWorker.Api] })
  onSessionResult(event: ArgOf<'HlsSessionResult'>): void {
    this.sessionWaiters.complete(event.sessionId, event);
    if (event.error) {
      this.activeSessions.delete(event.sessionId);
      this.segmentWaiters.rejectByPrefix(`${event.sessionId}:`, event.error);
    }
  }

  @OnEvent({ name: 'HlsSessionEnd', server: true, workers: [FrameleafWorker.Api] })
  onSessionEnd({ sessionId }: ArgOf<'HlsSessionEnd'>): void {
    this.activeSessions.delete(sessionId);
    this.segmentWaiters.rejectByPrefix(`${sessionId}:`, 'Session ended');
  }

  @OnEvent({ name: 'HlsSegmentResult', server: true, workers: [FrameleafWorker.Api] })
  onSegmentResult(event: ArgOf<'HlsSegmentResult'>): void {
    this.segmentWaiters.complete(buildSegmentKey(event), event);
  }

  async getMainPlaylist(auth: AuthDto, assetId: string): Promise<string> {
    await this.requireAccess({ auth, permission: Permission.AssetView, ids: [assetId] });

    const { ffmpeg } = await this.getConfig({ withCache: true });
    if (!ffmpeg.realtime.enabled) {
      throw new BadRequestException('Real-time transcoding is not enabled');
    }

    if (await this.isEncryptedLockedVideo(assetId)) {
      throw new BadRequestException('Real-time transcoding is off for encrypted Locked videos; play the video file');
    }

    const media = await this.videoStreamRepository.getForMainPlaylist(assetId);
    if (!media) {
      throw new NotFoundException('Asset metadata is not yet ready for streaming');
    }

    const sessionId = this.cryptoRepository.randomUUID();
    const playlist = formatMainPlaylist(sessionId, ffmpeg, media);

    await this.sessionWaiters.wait(sessionId, () => {
      this.websocketRepository.serverSend('HlsSessionRequest', {
        sessionId,
        assetId,
        ownerId: auth.user.id,
      });
    });

    this.upsertTrackedSession(sessionId).principal = resolveStreamPrincipal(auth);
    return playlist;
  }

  async getMediaPlaylist(
    auth: AuthDto,
    assetId: string,
    sessionId: string,
    variantIndex: number,
    position?: number,
  ): Promise<string> {
    await this.requireAccess({ auth, permission: Permission.AssetView, ids: [assetId] });

    const media = await this.videoStreamRepository.getForMediaPlaylist(assetId, sessionId);
    if (!media) {
      throw new NotFoundException('Asset not found or metadata not yet ready for streaming');
    }

    const grid = computeSegmentGrid(media);
    const hintedSegment = position === undefined ? undefined : clampPositionToSegment(grid, position);
    this.triggerVariantPrewarm(assetId, sessionId, variantIndex, hintedSegment);

    return formatMediaPlaylist(media, grid);
  }

  async getSegment(
    auth: AuthDto,
    assetId: string,
    sessionId: string,
    variantIndex: number,
    filename: string,
    initSegment?: number,
  ): Promise<FileDownloadResponse> {
    await this.requireAccess({ auth, permission: Permission.AssetView, ids: [assetId] });

    const sessionRecord = await this.videoStreamRepository.getSession(sessionId);
    if (!sessionRecord || sessionRecord.assetId !== assetId) {
      throw new NotFoundException('Session not found');
    }

    const variantDirectory = StorageCore.getHlsVariantFolder({ ownerId: auth.user.id, sessionId, variantIndex });
    const segmentPath = join(variantDirectory, filename);
    const download = new FileDownloadResponse({
      path: segmentPath,
      contentType: 'video/mp4',
      cacheControl: CacheControl.PrivateWithCache,
    });

    const tracked = this.upsertTrackedSession(sessionId, variantIndex);
    const segmentIndex = resolveRequestedSegmentIndex(tracked, filename, initSegment);
    this.websocketRepository.serverSend('HlsHeartbeat', { sessionId, variantIndex, segmentIndex });

    const segmentDescriptor = { sessionId, variantIndex, segmentIndex };
    const waitKey = buildSegmentKey(segmentDescriptor);

    await this.segmentWaiters.wait(waitKey, async (stillWaiting) => {
      const readable = await this.storageRepository.checkFileExists(segmentPath, fsConstants.R_OK);
      if (!stillWaiting()) {
        return;
      }

      if (readable) {
        this.segmentWaiters.complete(waitKey, segmentDescriptor);
      } else {
        this.websocketRepository.serverSend('HlsSegmentRequest', { ...segmentDescriptor, assetId });
      }
    });

    return download;
  }

  async endSession(auth: AuthDto, assetId: string, sessionId: string): Promise<void> {
    await this.requireAccess({ auth, permission: Permission.AssetView, ids: [assetId] });

    const sessionRecord = await this.videoStreamRepository.getSession(sessionId);
    if (!sessionRecord) {
      return;
    }

    const ownedByCaller =
      sessionRecord.assetId === assetId &&
      this.activeSessions.get(sessionId)?.principal === resolveStreamPrincipal(auth);
    if (!ownedByCaller) {
      throw new NotFoundException('Session not found');
    }

    this.websocketRepository.serverSend('HlsSessionEnd', { sessionId });
  }

  private async isEncryptedLockedVideo(assetId: string): Promise<boolean> {
    const lockedItems = await this.assetRepository.getLockedEncryptionItems([assetId]);
    if (lockedItems.length > 0) {
      return true;
    }
    const video = await this.assetRepository.getForVideo(assetId);
    return Boolean(video && (await isLockedPath(video.originalPath)));
  }

  private triggerVariantPrewarm(
    assetId: string,
    sessionId: string,
    variantIndex: number,
    hintedSegment?: number,
  ): void {
    const session = this.activeSessions.get(sessionId);
    if (session?.lastVariantIndex === variantIndex) {
      return;
    }

    const inferredNext =
      session && session.lastRequestedSegment !== null ? session.lastRequestedSegment + 1 : undefined;
    const targetSegment = hintedSegment ?? inferredNext;
    if (targetSegment !== undefined) {
      this.websocketRepository.serverSend('HlsSegmentRequest', {
        sessionId,
        assetId,
        variantIndex,
        segmentIndex: targetSegment,
      });
    }
  }

  private upsertTrackedSession(sessionId: string, variantIndex: number | null = null): ActiveHlsSession {
    const existing = this.activeSessions.get(sessionId);
    if (!existing) {
      const created: ActiveHlsSession = { lastRequestedSegment: null, lastVariantIndex: variantIndex };
      this.activeSessions.set(sessionId, created);
      return created;
    }

    if (existing.lastVariantIndex !== null && existing.lastVariantIndex !== variantIndex) {
      this.segmentWaiters.rejectByPrefix(`${sessionId}:${existing.lastVariantIndex}:`, 'Variant changed');
    }
    existing.lastVariantIndex = variantIndex;
    return existing;
  }
}
