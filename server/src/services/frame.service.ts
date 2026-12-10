import { BadRequestException, Injectable } from '@nestjs/common';
import type { AuthDto } from 'src/dtos/auth.dto.js';
import {
  FRAME_FEED_PAGE_SIZE,
  FrameFeedQueryDto,
  FrameFeedResponseDto,
  FrameItemDto,
  FrameSources,
  defaultFrameSources,
  parseFrameSources,
} from 'src/dtos/frame.dto.js';
import { Permission } from 'src/enum.js';
import { AccessRepository } from 'src/repositories/access.repository.js';
import { FrameRepository } from 'src/repositories/frame.repository.js';
import { UserRepository } from 'src/repositories/user.repository.js';
import { requireAccess } from 'src/utils/access.js';
import { getDimensions } from 'src/utils/asset.util.js';
import { getPreferences } from 'src/utils/preferences.js';

type FrameCandidate = Awaited<ReturnType<FrameRepository['getCandidates']>>[number];

/**
 * FL-815: each page is picked from the next `FRAME_FEED_WINDOW` photos by Best Photos score, so a page costs
 * the same in a library of 200,000 as in one of 2,000 and no photo comes back before the feed starts over.
 * ponytail: the window bounds how far the other signals can lift a photo; rank the whole library in SQL if a
 * frame should ever reach deep for an anniversary.
 */
export const FRAME_FEED_WINDOW = 150;
const BURST_MS = 10 * 60 * 1000;
const MAX_PER_CAPTURE_DAY = 3;
const DAY_MS = 24 * 60 * 60 * 1000;
const YEAR_MS = 365.25 * DAY_MS;
/** A photo taken on this day in another year, give or take this many days, is an anniversary. */
const ANNIVERSARY_DAYS = 3;
/** Recency halves about every two years. */
const RECENCY_YEARS = 3;

type FrameCursor = { day: string; after?: { score: number; id: string } };

const UUID = /^[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12}$/i;
const DAY = /^\d{4}-\d{2}-\d{2}$/;

export const encodeFrameCursor = (cursor: FrameCursor): string =>
  Buffer.from(JSON.stringify([cursor.day, cursor.after?.score ?? null, cursor.after?.id ?? null])).toString(
    'base64url',
  );

export const decodeFrameCursor = (value: string): FrameCursor => {
  try {
    const [day, score, id] = JSON.parse(Buffer.from(value, 'base64url').toString()) as unknown[];
    if (typeof day === 'string' && DAY.test(day) && !Number.isNaN(Date.parse(day))) {
      if (score === null && id === null) {
        return { day };
      }
      if (typeof score === 'number' && Number.isFinite(score) && typeof id === 'string' && UUID.test(id)) {
        return { day, after: { score, id } };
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

/** Best first, without two photos of one ten-minute burst and with at most three from one day of capture. */
export const pickFramePage = (candidates: FrameCandidate[], day: Date, size = FRAME_FEED_PAGE_SIZE) => {
  const ranked = candidates
    .map((candidate) => ({ candidate, rank: frameScore(candidate, day) }))
    .sort((a, b) => b.rank - a.rank || (a.candidate.id < b.candidate.id ? 1 : -1));
  const picked: FrameCandidate[] = [];
  const perDay = new Map<string, number>();
  for (const { candidate } of ranked) {
    if (picked.length === size) {
      break;
    }
    const taken = new Date(candidate.localDateTime);
    const captureDay = taken.toISOString().slice(0, 10);
    const count = perDay.get(captureDay) ?? 0;
    if (
      count >= MAX_PER_CAPTURE_DAY ||
      picked.some((other) => Math.abs(new Date(other.localDateTime).getTime() - taken.getTime()) < BURST_MS)
    ) {
      continue;
    }
    perDay.set(captureDay, count + 1);
    picked.push(candidate);
  }
  return picked;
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
  };
};

@Injectable()
export class FrameService {
  constructor(
    private frameRepository: FrameRepository,
    private accessRepository: AccessRepository,
    private userRepository: UserRepository,
  ) {}

  /** FL-815: a page of the signed-in person's frame feed. */
  async getFeed(auth: AuthDto, dto: FrameFeedQueryDto): Promise<FrameFeedResponseDto> {
    const sources = dto.sources === undefined ? defaultFrameSources() : parseFrameSources(dto.sources);
    if (!sources) {
      throw new BadRequestException('Invalid sources');
    }
    if (sources.albumIds.length > 0) {
      await requireAccess(this.accessRepository, { auth, permission: Permission.AlbumRead, ids: sources.albumIds });
    }
    if (sources.personIds.length > 0) {
      await requireAccess(this.accessRepository, { auth, permission: Permission.PersonRead, ids: sources.personIds });
    }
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
    const today = now.toISOString().slice(0, 10);
    let { day, after } = cursor ? decodeFrameCursor(cursor) : { day: today, after: undefined };

    const read = () =>
      this.frameRepository.getCandidates({ userId, hiddenContent, sources, after, limit: FRAME_FEED_WINDOW });
    let candidates = await read();
    if (candidates.length === 0 && after) {
      // the end of a pass: start over, ranked for today
      day = today;
      after = undefined;
      candidates = await read();
    }
    if (candidates.length === 0) {
      return { items: [], nextCursor: null };
    }

    const last = candidates.at(-1)!;
    const more = candidates.length === FRAME_FEED_WINDOW;
    return {
      items: pickFramePage(candidates, new Date(day)).map((candidate) => mapFrameItem(candidate)),
      nextCursor: encodeFrameCursor(more ? { day, after: { score: last.score, id: last.id } } : { day: today }),
    };
  }
}
