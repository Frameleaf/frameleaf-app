import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  GoneException,
  Injectable,
  NotFoundException,
  Optional,
  ServiceUnavailableException,
  UnauthorizedException,
} from '@nestjs/common';
import { createHash, randomBytes, randomInt } from 'node:crypto';
import type { AuthDto } from 'src/dtos/auth.dto.js';
import type { FrameleafVia } from 'src/utils/frameleaf-sign-in.js';
import {
  FRAME_FEED_PAGE_SIZE,
  FRAME_PAIR_MINUTES,
  FrameDeviceDto,
  FrameDeviceUpdateDto,
  FrameFeedQueryDto,
  FrameFeedResponseDto,
  FrameItemDto,
  FramePairClaimDto,
  FramePairOfferResponseDto,
  FramePairOfferStatusDto,
  FramePairPollResponseDto,
  FramePairRedeemDto,
  FramePairRedeemResponseDto,
  FramePairStartDto,
  FramePairStartResponseDto,
  FrameSettings,
  FrameSettingsDto,
  FrameSources,
  MAX_FRAMES,
  mergeFrameSettings,
  parseFrameSources,
} from 'src/dtos/frame.dto.js';
import { AssetFileType, AssetVisibility, CacheControl, Permission, SystemMetadataKey } from 'src/enum.js';
import { AccessRepository } from 'src/repositories/access.repository.js';
import { AssetRepository } from 'src/repositories/asset.repository.js';
import { FrameRepository } from 'src/repositories/frame.repository.js';
import { SystemMetadataRepository } from 'src/repositories/system-metadata.repository.js';
import { UserRepository } from 'src/repositories/user.repository.js';
import { FrameDepthMapService } from 'src/services/frame-depth-map.service.js';
import { FRAMES_SETTINGS_KEY } from 'src/types.js';
import { checkAccess, requireAccess } from 'src/utils/access.js';
import { AccountKind, accessHasEnded } from 'src/utils/account-kind.js';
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

/**
 * FL-858: why a photo is on the frame, for the line shown with the controls.
 * ponytail: albums and people are not told apart yet (the query does not say which source matched); a feed
 * without Highlights gets no reason for them.
 */
export const frameReason = (candidate: FrameCandidate, day: Date, sources: FrameSources) => {
  const taken = new Date(candidate.localDateTime);
  if (isAnniversary(taken, day)) {
    const years = Math.max(1, Math.round((day.getTime() - taken.getTime()) / YEAR_MS));
    return `On this day, ${years} ${years === 1 ? 'year' : 'years'} ago`;
  }
  if (candidate.inMemory && (sources.memories || sources.highlights)) {
    return 'From Memories';
  }
  return sources.highlights ? 'From Highlights' : undefined;
};

const mapFrameItem = (candidate: FrameCandidate, day: Date, sources: FrameSources): FrameItemDto => {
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
    reason: frameReason(candidate, day, sources),
  };
};

type FrameDevice = NonNullable<Awaited<ReturnType<FrameRepository['getDeviceByToken']>>>;
type FrameDeviceRow = Awaited<ReturnType<FrameRepository['getDevices']>>[number];

/** FL-858: letters and digits that are not mistaken for one another: no O, 0, I, 1 or L. */
const PAIR_CODE_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
const PAIR_CODE_LENGTH = 6;
/** `pair/start` is public: past this many unfinished pairings, new ones wait for old ones to run out. */
const MAX_PENDING_PAIRINGS = 500;
/** FL-812 guess 5: what a frame's own sources start from, Highlights and Memories on, as the household mix does. */
const HOUSEHOLD_FRAME_SOURCES: FrameSources = { highlights: true, memories: true, albumIds: [], personIds: [] };

/** Not 410: the frame keeps its token and goes on by itself if the access is extended. */
const FRAME_ACCESS_ENDED = {
  message: 'The access of whoever paired this frame has ended.',
  code: 'frame_access_ended',
};
const FRAME_REMOVED = { message: 'This frame was removed.', code: 'frame_removed' };
const FRAME_LIMIT = {
  message: `A household can pair up to ${MAX_FRAMES} frames. Remove one to add another.`,
  code: 'frame_limit',
};

const sha256 = (value: string) => createHash('sha256').update(value).digest();
export const normalizePairCode = (code: string) => code.toUpperCase().replaceAll(/[^A-Z0-9]/g, '');
const newPairCode = () =>
  Array.from({ length: PAIR_CODE_LENGTH }, () => PAIR_CODE_ALPHABET[randomInt(PAIR_CODE_ALPHABET.length)]).join('');
/** Inserts with a fresh code, trying again when it happens to match a live one (the code index is unique). */
const withFreshCode = async <T>(insert: (code: string) => Promise<T>): Promise<{ code: string; result: T }> => {
  for (let attempt = 1; ; attempt++) {
    const code = newPairCode();
    try {
      return { code, result: await insert(code) };
    } catch (error) {
      if (attempt >= 3 || (error as { code?: string })?.code !== '23505') {
        throw error;
      }
    }
  }
};
const pairExpiry = () => new Date(Date.now() + FRAME_PAIR_MINUTES * 60 * 1000);

/** Administrators and adults pair, rename and remove frames; child and guest accounts can't. */
const requireAdult = (auth: AuthDto, action = 'pair, rename or remove a frame') => {
  // a signed-in person only: a key, a connected app or a shared link could otherwise mint a token that reads the whole library
  if (!auth.session || auth.apiKey || auth.oauthApp || auth.sharedLink) {
    throw new ForbiddenException(`${action[0].toUpperCase()}${action.slice(1)} while signed in to Frameleaf.`);
  }
  const kind = auth.user.accountKind ?? AccountKind.Standard;
  if (!auth.user.isAdmin && kind !== AccountKind.Standard) {
    throw new ForbiddenException(`Child and guest accounts can't ${action}.`);
  }
};

/** The albums and people in `next` that `current` did not have, each once. */
const addedSources = (next: FrameSources, current: FrameSources | null): FrameSources => ({
  ...next,
  albumIds: [...new Set(next.albumIds)].filter((id) => !current?.albumIds.includes(id)),
  personIds: [...new Set(next.personIds)].filter((id) => !current?.personIds.includes(id)),
});

const mapFrameDevice = (device: FrameDeviceRow): FrameDeviceDto => ({
  id: device.id,
  name: device.name,
  kind: device.kind,
  sources: Object.keys(device.sources).length > 0 ? { ...HOUSEHOLD_FRAME_SOURCES, ...device.sources } : null,
  pairedAt: device.pairedAt ? new Date(device.pairedAt).toISOString() : null,
  pairedBy: { id: device.pairedById, name: device.pairedByName },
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
    @Optional() private frameDepthMapService?: FrameDepthMapService,
  ) {}

  /** FL-815: a page of the signed-in person's frame feed; without `sources`, the household mix (FL-2021). */
  async getFeed(auth: AuthDto, dto: FrameFeedQueryDto): Promise<FrameFeedResponseDto> {
    const settings = await this.getSettings();
    if (dto.sources === undefined) {
      return this.feedFor(auth.user.id, await this.allowedSources(auth, settings.sources), dto.cursor, settings);
    }
    const sources = parseFrameSources(dto.sources);
    if (!sources) {
      throw new BadRequestException('Invalid sources');
    }
    await this.requireSources(auth, sources);
    return this.feedFor(auth.user.id, sources, dto.cursor, settings);
  }

  /** FL-2021: the household's frame settings. Anyone signed in reads them: frame mode needs them. */
  async getSettings(): Promise<FrameSettings> {
    const saved = await this.systemMetadataRepository.get(FRAMES_SETTINGS_KEY);
    return mergeFrameSettings(saved as Partial<FrameSettings> | null);
  }

  /** FL-2021: administrators and adults change them; child and guest accounts can't (owner decision 9). */
  async updateSettings(auth: AuthDto, dto: FrameSettingsDto): Promise<FrameSettings> {
    requireAdult(auth, 'change frame settings');
    // what another adult chose stays, even where this one can't open it; only what is added is checked
    const { sources } = await this.getSettings();
    await this.requireSources(auth, addedSources(dto.sources, sources));
    const settings = mergeFrameSettings(dto);
    await this.systemMetadataRepository.set(FRAMES_SETTINGS_KEY, settings);
    return settings;
  }

  /**
   * The feed of one person for sources they may see. Whatever the session, a frame never shows a Locked
   * item or one the person's Locked rules hide: the rules are read from their preferences, not the session.
   */
  async feedFor(
    userId: string,
    sources: FrameSources,
    cursor?: string,
    settings?: FrameSettings,
    now = new Date(),
  ): Promise<FrameFeedResponseDto> {
    const resolvedSettings = settings ?? (await this.getSettings());
    const { skips } = resolvedSettings;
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
        skips,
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
    const items = pickFramePage(candidates, now).map((candidate) => mapFrameItem(candidate, now, sources));
    if (resolvedSettings.look.depthMotion && this.frameDepthMapService) {
      void this.frameDepthMapService
        .queueMissingForFeed(
          items.map((item) => item.assetId),
          now,
        )
        .catch(() => {});
    }
    return {
      // ranked for today on every page: an anniversary counts on its day however long a pass takes
      items,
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
  async startPairing(dto: FramePairStartDto = {}): Promise<FramePairStartResponseDto> {
    if ((await this.frameRepository.countPendingPairings()) >= MAX_PENDING_PAIRINGS) {
      throw new ServiceUnavailableException('Too many frames are waiting to be paired. Try again in a few minutes.');
    }
    const pollId = randomBytes(32).toString('base64url');
    const expiresAt = pairExpiry();
    const { code } = await withFreshCode((code) =>
      this.frameRepository.startPairing(sha256(code), sha256(pollId), expiresAt, dto.kind ?? ''),
    );
    return { code, pollId, expiresAt: expiresAt.toISOString() };
  }

  // ponytail: count then pair is two statements, so two adults pairing at the same moment can reach 11 frames;
  // an advisory lock around both if that ever matters
  private async requireRoom() {
    if ((await this.frameRepository.countDevices()) >= MAX_FRAMES) {
      throw new ConflictException(FRAME_LIMIT);
    }
  }

  /** FL-858: Settings makes a code for the frame to type or scan. It works once and for ten minutes. */
  async createOffer(auth: AuthDto): Promise<FramePairOfferResponseDto> {
    requireAdult(auth);
    await this.requireRoom();
    const expiresAt = pairExpiry();
    const { code, result: offerId } = await withFreshCode((code) =>
      this.frameRepository.createOffer(auth.user.id, sha256(code), expiresAt),
    );
    return { offerId, code, expiresAt: expiresAt.toISOString() };
  }

  /** FL-858: Settings polls its code: `pending`, then `paired` with the frame, or `expired`. */
  async getOffer(auth: AuthDto, id: string): Promise<FramePairOfferStatusDto> {
    const offer = await this.frameRepository.getOffer(id, auth.user.id);
    if (offer?.tokenHash && !offer.revokedAt) {
      return { status: 'paired', device: await this.getDevice(id) };
    }
    const pending = offer?.pairCodeHash && offer.pairExpiresAt && new Date(offer.pairExpiresAt) > new Date();
    // a code that ran out may already be cleared away
    return { status: pending ? 'pending' : 'expired', device: null };
  }

  /** FL-858: the frame enters the code Settings shows and gets its token. */
  async redeemCode(dto: FramePairRedeemDto): Promise<FramePairRedeemResponseDto> {
    await this.requireRoom();
    const token = randomBytes(32).toString('base64url');
    const device = await this.frameRepository.redeemCode(sha256(normalizePairCode(dto.code)), sha256(token), {
      kind: dto.kind ?? '',
      ...(dto.name ? { name: dto.name } : {}),
    });
    if (!device) {
      throw new BadRequestException(
        "That code didn't match. Check it and type it again, or make a new code in Settings.",
      );
    }
    return { token };
  }

  /** FL-858: the frame's poll. Once its owner entered the code it gets its token, one time only. */
  async pollPairing(pollId: string): Promise<FramePairPollResponseDto> {
    const token = randomBytes(32).toString('base64url');
    const state = await this.frameRepository.finishPairing(sha256(pollId), sha256(token));
    if (state === 'unknown') {
      throw new NotFoundException('This pairing ran out or was already finished. Start again.');
    }
    if (state === 'removed') {
      throw new GoneException(FRAME_REMOVED);
    }
    return state === 'paired' ? { paired: true, token } : { paired: false, token: null };
  }

  /** FL-858: an adult enters the code a frame shows. A code works once and for ten minutes. */
  async claimPairing(auth: AuthDto, dto: FramePairClaimDto): Promise<FrameDeviceDto> {
    requireAdult(auth);
    if (dto.sources) {
      await this.requireSources(auth, dto.sources);
    }
    await this.requireRoom();
    const device = await this.frameRepository.claimPairing(sha256(normalizePairCode(dto.code)), {
      ownerId: auth.user.id,
      name: dto.name ?? 'Frame',
      sources: dto.sources ?? {},
      // the frame has this long to collect its token
      pairExpiresAt: pairExpiry(),
    });
    if (!device) {
      throw new BadRequestException("That code didn't match a frame. Check the code on the frame's screen.");
    }
    return this.getDevice(device.id);
  }

  /** The household's frames: everyone sees them; adults change them. */
  async getDevices(): Promise<FrameDeviceDto[]> {
    const devices = await this.frameRepository.getDevices();
    return devices.map((device) => mapFrameDevice(device));
  }

  private async getDevice(id: string): Promise<FrameDeviceDto> {
    const [device] = await this.frameRepository.getDevices(id);
    if (!device) {
      throw new NotFoundException('Frame not found');
    }
    return mapFrameDevice(device);
  }

  /** Any adult renames any frame of the household, or changes what it shows (null: the household mix). */
  async updateDevice(auth: AuthDto, id: string, dto: FrameDeviceUpdateDto): Promise<FrameDeviceDto> {
    requireAdult(auth);
    const device = await this.getDevice(id);
    if (dto.sources) {
      const added = addedSources(dto.sources, device.sources);
      await this.requireSources(auth, added);
      // the frame shows the library of whoever paired it, so they have to be able to open them too
      const shown = await this.allowedSources({ user: { id: device.pairedBy.id } } as AuthDto, added);
      if (shown.albumIds.length < added.albumIds.length || shown.personIds.length < added.personIds.length) {
        throw new BadRequestException(`${device.pairedBy.name} paired this frame and can't open all of these.`);
      }
    }
    if (dto.name === undefined && dto.sources === undefined) {
      return device;
    }
    const values = {
      ...(dto.name === undefined ? {} : { name: dto.name }),
      ...(dto.sources === undefined ? {} : { sources: dto.sources ?? {} }),
    };
    if (!(await this.frameRepository.updateDevice(id, values))) {
      throw new NotFoundException('Frame not found');
    }
    return this.getDevice(id);
  }

  /** Any adult removes any frame. Its token stops working with the next request it makes. */
  async revokeDevice(auth: AuthDto, id: string): Promise<void> {
    requireAdult(auth);
    if (!(await this.frameRepository.updateDevice(id, { revokedAt: new Date() }))) {
      throw new NotFoundException('Frame not found');
    }
  }

  /**
   * FL-858: the frame behind a token. A removed frame gets 410 `frame_removed`, so it can say so. Through the
   * relay a frame is let in only when this server's plan includes it; on the home network and on the server's
   * own address it always is.
   */
  private async frameFor(token: string | undefined, via: FrameleafVia | null): Promise<FrameDevice> {
    const device = token ? await this.frameRepository.getDeviceByToken(sha256(token)) : undefined;
    if (!device) {
      throw new UnauthorizedException('This frame is not paired.');
    }
    // a frame whose owner's account is being deleted stops at once, like a removed one
    if (device.revokedAt || device.ownerDeletedAt) {
      throw new GoneException(FRAME_REMOVED);
    }
    if (accessHasEnded(device)) {
      throw new ForbiddenException(FRAME_ACCESS_ENDED);
    }
    if (via === 'relay') {
      const license = await this.systemMetadataRepository.get(SystemMetadataKey.FrameleafLicense);
      if (!remoteEntitlement(license).relay) {
        throw new ForbiddenException(RELAY_NEEDS_PLAN);
      }
    }
    return device;
  }

  /**
   * FL-858: what a frame shows. The one place a device's sources are resolved: empty sources mean the
   * household mix (FL-2021's settings). An album or a person whoever paired it can no longer open drops out.
   */
  private async frameSources(device: FrameDevice, settings: FrameSettings): Promise<FrameSources> {
    const own = Object.keys(device.sources).length > 0;
    const sources = own ? { ...HOUSEHOLD_FRAME_SOURCES, ...device.sources } : settings.sources;
    return this.allowedSources({ user: { id: device.ownerId! } } as AuthDto, sources);
  }

  /** The sources with the albums and people this person can't open left out. */
  private async allowedSources(auth: AuthDto, sources: FrameSources): Promise<FrameSources> {
    const allowed = async (permission: Permission, ids: string[]) =>
      ids.length === 0 ? [] : [...(await checkAccess(this.accessRepository, { auth, permission, ids }))];
    return {
      ...sources,
      albumIds: await allowed(Permission.AlbumRead, sources.albumIds),
      personIds: await allowed(Permission.PersonRead, sources.personIds),
    };
  }

  /** FL-2021: how the household set its frames to look; the rest of the settings stay with the household. */
  async getDeviceLook(token: string | undefined, via: FrameleafVia | null): Promise<FrameSettings['look']> {
    await this.frameFor(token, via);
    const { look } = await this.getSettings();
    return look;
  }

  /** FL-858: a page of a paired frame's feed, from the library of whoever paired it. */
  async getDeviceFeed(token: string | undefined, via: FrameleafVia | null, cursor?: string) {
    const device = await this.frameFor(token, via);
    const settings = await this.getSettings();
    return this.feedFor(device.ownerId!, await this.frameSources(device, settings), cursor, settings);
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
    const settings = await this.getSettings();
    const [inFeed] = await this.frameRepository.getCandidates({
      userId,
      hiddenContent: { userId, ...suppression, includeNsfw: true },
      sources: await this.frameSources(device, settings),
      skips: settings.skips,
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
      // no `viewerId`: nobody is signed in here, so a file sealed for Locked since the check above is refused
    });
  }

  /** FL-1021: serve a photo's 8-bit PNG depth map to its owner session (never for locked assets). */
  async getOwnerDepthMap(auth: AuthDto, assetId: string): Promise<FileDownloadResponse> {
    const asset = await this.assetRepository.getById(assetId);
    if (
      !asset ||
      asset.ownerId !== auth.user.id ||
      asset.deletedAt ||
      asset.isLocked ||
      asset.visibility === AssetVisibility.Locked
    ) {
      throw new NotFoundException('Depth map not found');
    }
    const map = await this.frameRepository.getDepthMap(assetId);
    if (!map) {
      throw new NotFoundException('Depth map not found');
    }
    return new FileDownloadResponse({
      path: map.path,
      fileName: `${assetId}_depth.png`,
      contentType: 'image/png',
      cacheControl: CacheControl.PrivateWithCache,
    });
  }

  /** FL-1021: serve a photo's 8-bit PNG depth map to a paired frame whose feed includes the asset. */
  async getDeviceDepthMap(
    token: string | undefined,
    via: FrameleafVia | null,
    assetId: string,
  ): Promise<FileDownloadResponse> {
    const device = await this.frameFor(token, via);
    const userId = device.ownerId!;
    const { suppression } = getPreferences(await this.userRepository.getMetadata(userId)).privacy;
    const settings = await this.getSettings();
    const [inFeed] = await this.frameRepository.getCandidates({
      userId,
      hiddenContent: { userId, ...suppression, includeNsfw: true },
      sources: await this.frameSources(device, settings),
      skips: settings.skips,
      assetId,
      limit: 1,
    });
    if (!inFeed) {
      throw new NotFoundException('Depth map not found');
    }
    const map = await this.frameRepository.getDepthMap(assetId);
    if (!map) {
      throw new NotFoundException('Depth map not found');
    }
    return new FileDownloadResponse({
      path: map.path,
      fileName: `${assetId}_depth.png`,
      contentType: 'image/png',
      cacheControl: CacheControl.PrivateWithCache,
    });
  }
}
