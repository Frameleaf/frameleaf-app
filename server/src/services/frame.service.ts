import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  NotFoundException,
  ServiceUnavailableException,
  UnauthorizedException,
} from '@nestjs/common';
import { createHash, randomBytes, randomInt } from 'node:crypto';
import type { AuthDto } from 'src/dtos/auth.dto.js';
import type { FrameleafVia } from 'src/middleware/frameleaf-via.middleware.js';
import {
  FRAME_FEED_PAGE_SIZE,
  FRAME_PAIR_MINUTES,
  FrameDeviceDto,
  FrameDeviceUpdateDto,
  FrameFeedQueryDto,
  FrameFeedResponseDto,
  FrameItemDto,
  FramePairClaimDto,
  FramePairPollResponseDto,
  FramePairStartResponseDto,
  FrameSources,
  defaultFrameSources,
  parseFrameSources,
} from 'src/dtos/frame.dto.js';
import { AssetFileType, CacheControl, Permission, SystemMetadataKey } from 'src/enum.js';
import { AccessRepository } from 'src/repositories/access.repository.js';
import { AssetRepository } from 'src/repositories/asset.repository.js';
import { FrameRepository } from 'src/repositories/frame.repository.js';
import { SystemMetadataRepository } from 'src/repositories/system-metadata.repository.js';
import { UserRepository } from 'src/repositories/user.repository.js';
import { checkAccess, requireAccess } from 'src/utils/access.js';
import { getDimensions } from 'src/utils/asset.util.js';
import { FileDownloadResponse } from 'src/utils/file.js';
import { RELAY_NEEDS_PLAN, remoteEntitlement } from 'src/utils/frameleaf-remote-access.js';
import { mimeTypes } from 'src/utils/mime-types.js';
import { getPreferences } from 'src/utils/preferences.js';

type FrameCandidate = Awaited<ReturnType<FrameRepository['getCandidates']>>[number];

const BURST_MS = 10 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;
const YEAR_MS = 365.25 * DAY_MS;
/** A photo taken on this day in another year, give or take this many days, is an anniversary. */
const ANNIVERSARY_DAYS = 3;
/** Recency halves about every two years. */
const RECENCY_YEARS = 3;

/**
 * Where a feed is: photos with a Best Photos score come first, best first, then the ones without. A page
 * is the next `FRAME_FEED_PAGE_SIZE` of them, so it costs the same in a library of 200,000 as in one of
 * 2,000 and every photo has its turn before the feed starts over.
 */
type FrameCursor = { phase: 'scored' | 'unscored'; after?: { score: number; id: string } };

const UUID = /^[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12}$/i;

export const encodeFrameCursor = (cursor: FrameCursor): string =>
  Buffer.from(
    JSON.stringify([cursor.phase === 'scored' ? 's' : 'u', cursor.after?.score ?? null, cursor.after?.id ?? null]),
  ).toString('base64url');

export const decodeFrameCursor = (value: string): FrameCursor => {
  try {
    const [kind, score, id] = JSON.parse(Buffer.from(value, 'base64url').toString()) as unknown[];
    if (kind === 's' || kind === 'u') {
      const phase = kind === 's' ? 'scored' : 'unscored';
      if (score === null && id === null) {
        return { phase };
      }
      if (typeof score === 'number' && Number.isFinite(score) && typeof id === 'string' && UUID.test(id)) {
        return { phase, after: { score, id } };
      }
    }
  } catch {
    // falls through
  }
  throw new BadRequestException('Invalid cursor');
};

const isAnniversary = (taken: Date, day: Date) => {
  if (taken.getUTCFullYear() === day.getUTCFullYear()) {
    return false;
  }
  const sameYear = Date.UTC(day.getUTCFullYear(), taken.getUTCMonth(), taken.getUTCDate());
  const distance = Math.abs(sameYear - day.getTime()) / DAY_MS;
  // around New Year the nearest anniversary is in the year next door
  return Math.min(distance, 365 - distance) <= ANNIVERSARY_DAYS;
};

/** 0.35 Best Photos score + 0.25 a named person + 0.2 recency + 0.2 a memory or an anniversary. */
export const frameScore = (candidate: FrameCandidate, day: Date) => {
  const taken = new Date(candidate.localDateTime);
  const ageYears = Math.max(0, day.getTime() - taken.getTime()) / YEAR_MS;
  const memory = isAnniversary(taken, day) ? 1 : candidate.inMemory ? 0.5 : 0;
  return (
    0.35 * candidate.score +
    0.25 * (candidate.hasNamedFace ? 1 : 0) +
    0.2 * Math.exp(-ageYears / RECENCY_YEARS) +
    0.2 * memory
  );
};

const captureDay = (candidate: FrameCandidate) => new Date(candidate.localDateTime).toISOString().slice(0, 10);

/**
 * A page from the next photos of the feed: best first, the other shots of a ten-minute burst after
 * every burst's best, and photos of one day spread out rather than side by side. Every photo of the
 * page is shown: the cursor moves past all of them, so one left out here would never show.
 * ponytail: a burst is only seen within one page; two shots of it that land on different pages show apart.
 */
export const pickFramePage = (candidates: FrameCandidate[], day: Date) => {
  const ranked = candidates
    .map((candidate) => ({ candidate, rank: frameScore(candidate, day) }))
    .sort((a, b) => b.rank - a.rank || (a.candidate.id < b.candidate.id ? 1 : -1));
  const best: FrameCandidate[] = [];
  const repeats: FrameCandidate[] = [];
  for (const { candidate } of ranked) {
    const taken = new Date(candidate.localDateTime).getTime();
    const burst = best.some((other) => Math.abs(new Date(other.localDateTime).getTime() - taken) < BURST_MS);
    (burst ? repeats : best).push(candidate);
  }
  const kept = [...best, ...repeats];
  const page: FrameCandidate[] = [];
  while (kept.length > 0) {
    const previous = page.at(-1);
    const next = previous ? kept.findIndex((candidate) => captureDay(candidate) !== captureDay(previous)) : 0;
    page.push(...kept.splice(Math.max(next, 0), 1));
  }
  return page;
};

const mapFrameItem = (candidate: FrameCandidate): FrameItemDto => {
  const taken = new Date(candidate.localDateTime);
  const { width, height } =
    candidate.width && candidate.height
      ? { width: candidate.width, height: candidate.height }
      : getDimensions(candidate);
  const place = candidate.city || candidate.state || candidate.country;
  const year = String(taken.getUTCFullYear());
  return {
    assetId: candidate.id,
    width,
    height,
    takenAt: taken.toISOString(),
    caption: place ? `${place}, ${year}` : year,
    isPortrait: height > width,
    isFavorite: candidate.isFavorite,
  };
};

type FrameDevice = NonNullable<Awaited<ReturnType<FrameRepository['getDeviceByToken']>>>;

/** FL-858: letters and digits that are not mistaken for one another on a small screen. */
const PAIR_CODE_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
const PAIR_CODE_LENGTH = 8;
/** `pair/start` is public: past this many unfinished pairings, new ones wait for old ones to run out. */
const MAX_PENDING_PAIRINGS = 500;

const sha256 = (value: string) => createHash('sha256').update(value).digest();
export const normalizePairCode = (code: string) => code.toUpperCase().replaceAll(/[^A-Z0-9]/g, '');

const mapFrameDevice = (device: Omit<FrameDevice, 'ownerId'>): FrameDeviceDto => ({
  id: device.id,
  name: device.name,
  sources: { ...defaultFrameSources(), ...device.sources },
  createdAt: new Date(device.createdAt).toISOString(),
  lastSeenAt: device.lastSeenAt ? new Date(device.lastSeenAt).toISOString() : null,
});

@Injectable()
export class FrameService {
  constructor(
    private frameRepository: FrameRepository,
    private accessRepository: AccessRepository,
    private userRepository: UserRepository,
    private assetRepository: AssetRepository,
    private systemMetadataRepository: SystemMetadataRepository,
  ) {}

  /** FL-815: a page of the signed-in person's frame feed. */
  async getFeed(auth: AuthDto, dto: FrameFeedQueryDto): Promise<FrameFeedResponseDto> {
    const sources = dto.sources === undefined ? defaultFrameSources() : parseFrameSources(dto.sources);
    if (!sources) {
      throw new BadRequestException('Invalid sources');
    }
    await this.requireSources(auth, sources);
    return this.feedFor(auth.user.id, sources, dto.cursor);
  }

  /**
   * The feed of one person for sources they may see. Whatever the session, a frame never shows a Locked
   * item or one the person's Locked rules hide: the rules are read from their preferences, not the session.
   */
  async feedFor(
    userId: string,
    sources: FrameSources,
    cursor?: string,
    now = new Date(),
  ): Promise<FrameFeedResponseDto> {
    const { suppression } = getPreferences(await this.userRepository.getMetadata(userId)).privacy;
    const hiddenContent = { userId, ...suppression, includeNsfw: true };
    let state: FrameCursor = cursor ? decodeFrameCursor(cursor) : { phase: 'scored' };
    const other = (phase: FrameCursor['phase']): FrameCursor => ({ phase: phase === 'scored' ? 'unscored' : 'scored' });

    let candidates: FrameCandidate[] = [];
    // where the cursor is, then the other kind from its start, then this kind from its start (the feed over again)
    for (let tries = 0; tries < 3; tries++) {
      candidates = await this.frameRepository.getCandidates({
        userId,
        hiddenContent,
        sources,
        ...state,
        limit: FRAME_FEED_PAGE_SIZE,
      });
      if (candidates.length > 0) {
        break;
      }
      state = other(state.phase);
    }
    if (candidates.length === 0) {
      return { items: [], nextCursor: null };
    }

    const last = candidates.at(-1)!;
    const more = candidates.length === FRAME_FEED_PAGE_SIZE;
    return {
      // ranked for today on every page: an anniversary counts on its day however long a pass takes
      items: pickFramePage(candidates, now).map((candidate) => mapFrameItem(candidate)),
      nextCursor: encodeFrameCursor(
        more ? { phase: state.phase, after: { score: last.score, id: last.id } } : other(state.phase),
      ),
    };
  }

  /** The sources a person may choose: only albums and people they can open. */
  private async requireSources(auth: AuthDto, sources: FrameSources) {
    if (sources.albumIds.length > 0) {
      await requireAccess(this.accessRepository, { auth, permission: Permission.AlbumRead, ids: sources.albumIds });
    }
    if (sources.personIds.length > 0) {
      await requireAccess(this.accessRepository, { auth, permission: Permission.PersonRead, ids: sources.personIds });
    }
  }

  /** FL-858: a frame asks to be paired and gets a code to show and a poll id to keep. */
  async startPairing(): Promise<FramePairStartResponseDto> {
    if ((await this.frameRepository.countPendingPairings()) >= MAX_PENDING_PAIRINGS) {
      throw new ServiceUnavailableException('Too many frames are waiting to be paired. Try again in a few minutes.');
    }
    const code = Array.from(
      { length: PAIR_CODE_LENGTH },
      () => PAIR_CODE_ALPHABET[randomInt(PAIR_CODE_ALPHABET.length)],
    ).join('');
    const pollId = randomBytes(32).toString('base64url');
    const expiresAt = new Date(Date.now() + FRAME_PAIR_MINUTES * 60 * 1000);
    await this.frameRepository.startPairing(sha256(code), sha256(pollId), expiresAt);
    return { code, pollId, expiresAt: expiresAt.toISOString() };
  }

  /** FL-858: the frame's poll. Once its owner entered the code it gets its token, one time only. */
  async pollPairing(pollId: string): Promise<FramePairPollResponseDto> {
    const token = randomBytes(32).toString('base64url');
    const state = await this.frameRepository.finishPairing(sha256(pollId), sha256(token));
    if (state === 'unknown') {
      throw new NotFoundException('This pairing ran out or was already finished. Start again.');
    }
    return state === 'paired' ? { paired: true, token } : { paired: false, token: null };
  }

  /** FL-858: the owner enters the code a frame shows. A code works once and for ten minutes. */
  async claimPairing(auth: AuthDto, dto: FramePairClaimDto): Promise<FrameDeviceDto> {
    const sources = { ...defaultFrameSources(), ...dto.sources };
    await this.requireSources(auth, sources);
    const device = await this.frameRepository.claimPairing(sha256(normalizePairCode(dto.code)), {
      ownerId: auth.user.id,
      name: dto.name,
      sources,
      // the frame has this long to collect its token
      pairExpiresAt: new Date(Date.now() + FRAME_PAIR_MINUTES * 60 * 1000),
    });
    if (!device) {
      throw new BadRequestException('That code is not right or has run out. Check the code on the frame.');
    }
    return mapFrameDevice(device);
  }

  async getDevices(auth: AuthDto): Promise<FrameDeviceDto[]> {
    const devices = await this.frameRepository.getDevices(auth.user.id);
    return devices.map((device) => mapFrameDevice(device));
  }

  async updateDevice(auth: AuthDto, id: string, dto: FrameDeviceUpdateDto): Promise<FrameDeviceDto> {
    const sources = dto.sources && { ...defaultFrameSources(), ...dto.sources };
    if (sources) {
      await this.requireSources(auth, sources);
    }
    const device = await this.frameRepository.updateDevice(auth.user.id, id, {
      ...(dto.name === undefined ? {} : { name: dto.name }),
      ...(sources ? { sources } : {}),
    });
    if (!device) {
      throw new NotFoundException('Frame not found');
    }
    return mapFrameDevice(device);
  }

  /** The frame's token stops working with the next request it makes. */
  async revokeDevice(auth: AuthDto, id: string): Promise<void> {
    const device = await this.frameRepository.updateDevice(auth.user.id, id, { revokedAt: new Date() });
    if (!device) {
      throw new NotFoundException('Frame not found');
    }
  }

  /**
   * FL-858: the frame behind a token. Through the relay a frame is let in only when this server's plan
   * includes it; on the home network and on the server's own address it always is.
   */
  private async frameFor(token: string | undefined, via: FrameleafVia | null): Promise<FrameDevice> {
    if (via === 'relay') {
      const license = await this.systemMetadataRepository.get(SystemMetadataKey.FrameleafLicense);
      if (!remoteEntitlement(license).relay) {
        throw new ForbiddenException(RELAY_NEEDS_PLAN);
      }
    }
    const device = token ? await this.frameRepository.getDeviceByToken(sha256(token)) : undefined;
    if (!device) {
      throw new UnauthorizedException('This frame is not paired, or its access was removed.');
    }
    return device;
  }

  /** What the frame shows now: an album or a person its owner can no longer open drops out. */
  private async frameSources(device: FrameDevice): Promise<FrameSources> {
    const sources = { ...defaultFrameSources(), ...device.sources };
    const auth = { user: { id: device.ownerId! } } as AuthDto;
    const allowed = async (permission: Permission, ids: string[]) =>
      ids.length === 0 ? [] : [...(await checkAccess(this.accessRepository, { auth, permission, ids }))];
    return {
      ...sources,
      albumIds: await allowed(Permission.AlbumRead, sources.albumIds),
      personIds: await allowed(Permission.PersonRead, sources.personIds),
    };
  }

  /** FL-858: a page of a paired frame's feed. */
  async getDeviceFeed(token: string | undefined, via: FrameleafVia | null, cursor?: string) {
    const device = await this.frameFor(token, via);
    return this.feedFor(device.ownerId!, await this.frameSources(device), cursor);
  }

  /** FL-858: one photo of a paired frame's feed, as a preview or a thumbnail. Any other photo is not found. */
  async getDeviceImage(
    token: string | undefined,
    via: FrameleafVia | null,
    assetId: string,
    size: 'preview' | 'thumbnail',
  ): Promise<FileDownloadResponse> {
    const device = await this.frameFor(token, via);
    const userId = device.ownerId!;
    const { suppression } = getPreferences(await this.userRepository.getMetadata(userId)).privacy;
    const [inFeed] = await this.frameRepository.getCandidates({
      userId,
      hiddenContent: { userId, ...suppression, includeNsfw: true },
      sources: await this.frameSources(device),
      assetId,
      limit: 1,
    });
    if (!inFeed) {
      throw new NotFoundException('Photo not found');
    }
    const type = size === 'thumbnail' ? AssetFileType.Thumbnail : AssetFileType.Preview;
    const { path } = await this.assetRepository.getForThumbnail(assetId, type, true);
    if (!path) {
      throw new NotFoundException('Photo not ready yet');
    }
    return new FileDownloadResponse({
      path,
      fileName: `${assetId}_${size}`,
      contentType: mimeTypes.lookup(path),
      cacheControl: CacheControl.PrivateWithCache,
      // a frame never reads an encrypted Locked file
      viewerId: null,
    });
  }
}
