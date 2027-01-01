import { BadRequestException, Inject, Injectable, NotFoundException } from '@nestjs/common';
import { isUndefined, omitBy } from 'lodash-es';
import { DateTime } from 'luxon';
import { basename, join, relative, sep } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { Memory, MemoryExport } from 'src/database.js';
import type { AuthDto } from 'src/dtos/auth.dto.js';
import type { AssetRepository } from 'src/repositories/asset.repository.js';
import type { MapRepository } from 'src/repositories/map.repository.js';
import type { BirthdaySubject, MemoryCurationFilter, MemoryShowLessRow } from 'src/repositories/memory.repository.js';
import type { JobOf } from 'src/types.js';
import { StorageCore } from 'src/cores/storage.core.js';
import { OnEvent, OnJob } from 'src/decorators.js';
import { BulkIdResponseDto, BulkIdsDto } from 'src/dtos/asset-ids.response.dto.js';
import {
  MemoryCreateDto,
  MemoryExportCreateDto,
  MemoryExportResponseDto,
  MemoryOccasionsStatusDto,
  MemoryResponseDto,
  MemorySearchDto,
  MemoryShowLessDto,
  MemoryShowLessResponseDto,
  MemoryStopResponseDto,
  MemoryUpdateDto,
  applyMemoryAssetOrder,
  isTerminalExportStatus,
  mapMemory,
  mapMemoryExport,
} from 'src/dtos/memory.dto.js';
import {
  AssetVisibility,
  DatabaseLock,
  FrameleafEnvironment,
  FrameleafWorker,
  JobName,
  JobStatus,
  MemoryExportFormat,
  MemoryExportStatus,
  MemoryShowLessKind,
  MemoryType,
  Permission,
  PushEventType,
  QueueName,
  StorageFolder,
  SystemMetadataKey,
} from 'src/enum.js';
import { queueExecution } from 'src/queue/context.js';
import { PushDeviceRepository } from 'src/repositories/push-device.repository.js';
import { ReadStreamResponse, ZipDownloadStream } from 'src/repositories/storage.repository.js';
import { BaseService } from 'src/services/base.service.js';
import { LockedEncryptionService } from 'src/services/locked-encryption.service.js';
import { MemoryHighlightService } from 'src/services/memory-highlight.service.js';
import { SPACE_CONTENT_OPTIONS } from 'src/services/shared-space.service.js';
import { addAssets as addAssetsBulk, removeAssets as removeAssetsBulk } from 'src/utils/asset.util.js';
import { nextArchiveName } from 'src/utils/file.js';
import { PUSH_DEVICE_ZONES, pushDeviceZonesOf } from 'src/utils/frameleaf-push.js';
import {
  type HiddenContentQueryOptions,
  getHiddenContentQueryOptions,
  isSuppressedWhileLocked,
  markHiddenByRules,
  markPartnerLocked,
} from 'src/utils/hidden-content.js';
import {
  LockedKeyUnavailableError,
  isLockedKeyUnavailable,
  isLockedPath,
  lockedArchiveInput,
  lockedKeyHttpException,
  makeWorkDir,
  openLockedRead,
} from 'src/utils/locked-read.js';
import { HIGH_IMPORTANCE_RETENTION_THRESHOLD, scoreMemoryImportance } from 'src/utils/memory-importance.js';
import {
  BURST_SECONDS,
  BoundedEventStoryStream,
  BoundedHolidayStoryStream,
  EVENT_GAP_HOURS,
  type FinalizedEventStory,
  type FinalizedHolidayStory,
  MAX_LANDMARK_DAYS_PER_YEAR,
  birthdayAge,
  birthdayOn,
  calendarDayWindow,
  detectHolidayStories,
  distinctStoryPlaces,
  diversifyByMonth,
  diversifyByYear,
  groupEventStories,
  groupPetStories,
  placeLabel,
  suppressBursts,
} from 'src/utils/memory-story.js';
import { findOrFail as findRecordOrFail } from 'src/utils/misc.js';
import { dominantNamedPlace } from 'src/utils/named-place.js';
import { type SystemNotificationTemplate, notificationLocaleOf } from 'src/utils/notification-locale.js';
import { type OccasionKind, occasionOn, resolveOccasionRegion } from 'src/utils/occasions.js';
import { groupRelationships } from 'src/utils/person-relationship.js';
import { groupTripStops } from 'src/utils/places.js';
import { getPreferences } from 'src/utils/preferences.js';
import { serverTimeZone } from 'src/utils/server-time-zone.js';

const ON_THIS_DAY_WINDOW_DAYS = 3;

/**
 * how far back a generation pass looks for events it has not grouped yet; kept within the 30-day
 * cleanup of unsaved memories, so a cleaned-up story's event has left the window and is not made again
 */
const EVENT_STORY_LOOKBACK_DAYS = 30;

/** an event is only turned into a story once its last day is this far behind us */
const EVENT_STORY_SETTLE_DAYS = 2;

/** a year-in-review recap is generated this many days into the following year */
const YEAR_IN_REVIEW_DELAY_DAYS = 7;

/** how long a finished export archive stays on disk before it is reclaimed */
const EXPORT_TTL_HOURS = 24;

/** a run that has not been touched for this long is assumed to have lost its worker */
const EXPORT_STALE_MINUTES = 60;

/** the most assets one export may carry */
const EXPORT_MAX_ASSETS = 2000;

/** a year with fewer assets than this does not get a recap */
const MIN_YEAR_IN_REVIEW_ASSETS = 20;

/** a person or pet needs this many of the owner's items in a year for a recap (FL-62) */
const MIN_PERSON_RECAP_ASSETS = 20;

/** at most this many people and pets get a recap per owner per year (FL-62) */
const MAX_PERSON_RECAPS = 5;

/** a birthday memory needs at least this many photos of the person or pet (FL-62) */
const MIN_BIRTHDAY_ASSETS = 3;

/** the most items one birthday or recap memory keeps (FL-62) */
const MAX_SUBJECT_MEMORY_ASSETS = 60;

/** an "on this day" year keeps at most this many items after burst suppression (FL-62) */
const MAX_ON_THIS_DAY_ASSETS = 20;

/** FL-1408: a year with fewer items than this shares one "on this day" memory with the other small years */
const MIN_OWN_ON_THIS_DAY_ASSETS = 3;

/** FL-970: a week with fewer new photos and videos than this gets no weekly recap */
const MIN_WEEKLY_RECAP_NEW_ASSETS = 20;

/** FL-970: a weekly recap holds this many items, best first */
const MIN_WEEKLY_RECAP_ASSETS = 8;
const MAX_WEEKLY_RECAP_ASSETS = 30;

/** FL-970: the most items one day gives a weekly recap, so one busy day does not fill it */
const MAX_WEEKLY_RECAP_ASSETS_PER_DAY = 8;

/**
 * FL-829: the most items read from one shared space for one day's memory, before the space's own visibility
 * check and burst suppression leave at most `MAX_ON_THIS_DAY_ASSETS`
 */
const MAX_SPACE_ON_THIS_DAY_CANDIDATES = 60;

/** how often the running export re-reads its own row to notice a cancel */
const EXPORT_CANCEL_POLL_MS = 500;

/**
 * A stable, human-readable name for an export, captured when it is requested. It is what
 * the archive is called on download and what the Activity page shows for a memory that was
 * meanwhile renamed or deleted. Clients still render their own localized memory titles;
 * this is deliberately data, not a translated string.
 */
const buildExportTitle = (memory: { type: string; data: unknown }): string => {
  const data = (memory.data ?? {}) as Record<string, unknown>;

  if (memory.type === MemoryType.EventStory) {
    const label = typeof data.title === 'string' ? data.title : undefined;
    const range = [data.startDate, data.endDate].filter((value) => typeof value === 'string').join(' - ');
    return label ?? (range || 'Memory');
  }

  if (typeof data.year === 'number') {
    return String(data.year);
  }

  return 'Memory';
};

/** jsonb comes back as whatever was written; only string ids are ever honoured */
const normalizeAssetIds = (value: unknown): string[] => {
  if (!Array.isArray(value)) {
    return [];
  }
  return value.filter((entry): entry is string => typeof entry === 'string');
};

/** FL-57: the memory types whose data names one person or pet */
const SUBJECT_MEMORY_TYPES = [MemoryType.PetStory, MemoryType.Birthday, MemoryType.PersonRecap] as const;

/** The person or pet a pet story, birthday or recap names, if any. */
const memorySubject = (memory: Memory): { kind: 'person' | 'pet'; id: string } | undefined => {
  const data = (memory.data ?? {}) as { petId?: unknown; subject?: unknown; subjectId?: unknown };
  if (memory.type === MemoryType.PetStory) {
    return typeof data.petId === 'string' ? { kind: 'pet', id: data.petId } : undefined;
  }
  if (memory.type !== MemoryType.Birthday && memory.type !== MemoryType.PersonRecap) {
    return undefined;
  }
  const kind = data.subject === 'person' || data.subject === 'pet' ? data.subject : undefined;
  return kind && typeof data.subjectId === 'string' ? { kind, id: data.subjectId } : undefined;
};

/**
 * FL-864: a person's birthday memory reads as their dates are now. Once their date of passing is reached it is a
 * "Remembering {name}" memory with no age; without one (or with a later one) it is an ordinary birthday again. The
 * anniversary of a passing that was removed or moved is left out: false means drop the memory. Edits `data`.
 */
const rememberAsNow = (
  data: Record<string, unknown>,
  person: { birthDate?: string | null; deathDate?: string | null },
): boolean => {
  const date = typeof data.date === 'string' ? data.date : undefined;
  const year = typeof data.year === 'number' ? data.year : undefined;
  const deathDate = person.deathDate?.slice(0, 10);
  const passed = !!deathDate && !!date && deathDate <= date;
  if (data.deathAnniversary) {
    return passed && year !== undefined && birthdayOn(deathDate!, year) === date;
  }
  if (passed) {
    data.inMemoriam = true;
    data.age = null;
  } else if (data.inMemoriam) {
    delete data.inMemoriam;
    data.age = person.birthDate && year !== undefined ? birthdayAge(person.birthDate, year) : null;
  }
  return true;
};

const ON_THIS_DAY_TICK_MS = 60 * 1000;
const ON_THIS_DAY_LATE_MS = 15 * 60 * 1000;

/**
 * FL-873: the owner's calendar day (yyyy-MM-dd) whose `pushTime` (HH:mm in `zone`, or the server's zone)
 * falls in `(since, now]`, if one does.
 */
export const onThisDayPushDay = (pushTime: string, zone: string, since: Date, now: Date): string | undefined => {
  const local = DateTime.fromJSDate(now, zone ? { zone } : undefined);
  const [hour, minute] = pushTime.split(':').map(Number);
  if (!local.isValid || !Number.isSafeInteger(hour) || !Number.isSafeInteger(minute)) {
    return undefined;
  }
  // yesterday's time too: a check that straddles midnight still finds 23:59
  for (const day of [local, local.minus({ days: 1 })]) {
    const at = day.set({ hour, minute, second: 0, millisecond: 0 });
    if (at.toMillis() > since.getTime() && at.toMillis() <= now.getTime()) {
      return at.toISODate() ?? undefined;
    }
  }
  return undefined;
};

// ponytail: a plain advisory-lock id beside DatabaseLock (last is 990); src/enum.ts is pinned by the schema catalog
const ON_THIS_DAY_LOCK = 991 as DatabaseLock;
/** The instant through which On this day notifications were sent, as `{ through }`; a plain key for the same reason. */
const ON_THIS_DAY_STATE = 'on-this-day-push' as SystemMetadataKey;
/** Per-owner completion markers for one-time historical trip and holiday memory backfill. */
const MEMORY_BACKFILL_STATE = 'memory-backfill' as SystemMetadataKey;
/** How many years back the one-time historical trip & holiday backfill scans. */
const MEMORY_BACKFILL_LOOKBACK_YEARS = 10;
/** Cap historical backfilled stories per owner so large libraries stay bounded and high-signal. */
const MAX_BACKFILL_STORIES_PER_OWNER = 24;
/** Bounded page size per yearly backfill slice so large libraries never load 10 years at once. */
const MEMORY_BACKFILL_PAGE_SIZE = 5000;

@Injectable()
export class MemoryService extends BaseService {
  @Inject(MemoryHighlightService)
  private highlights!: MemoryHighlightService;

  @Inject(LockedEncryptionService)
  private lockedEncryption!: LockedEncryptionService;

  @Inject(PushDeviceRepository)
  private pushDevices!: PushDeviceRepository;

  private onThisDayTimer?: NodeJS.Timeout;
  private onThisDayLock = false;
  private onThisDayRunning = false;

  @OnJob({ name: JobName.MemoryGenerate, queue: QueueName.BackgroundTask })
  async onMemoriesCreate(): Promise<void> {
    const activeUsers = await this.userRepository.getList({ withDeleted: false });

    await this.databaseRepository.withLock(DatabaseLock.MemoryCreation, async () => {
      await this.purgeLeftSpaceMemories();

      const savedState = await this.systemMetadataRepository.get(SystemMetadataKey.MemoriesState);
      const windowStart = DateTime.utc().startOf('day').minus({ days: ON_THIS_DAY_WINDOW_DAYS });
      const highWaterDate = savedState?.lastOnThisDayDate
        ? DateTime.fromISO(savedState.lastOnThisDayDate)
        : windowStart;

      const brandNewOwners: typeof activeUsers = [];
      for (const account of activeUsers) {
        if (!(await this.memoryRepository.hasAny(account.id))) {
          brandNewOwners.push(account);
        }
      }

      const spanDays = ON_THIS_DAY_WINDOW_DAYS * 2;
      for (let offset = 0; offset <= spanDays; offset++) {
        const day = windowStart.plus({ days: offset });
        const alreadyGenerated = highWaterDate >= day;
        const targetOwners = alreadyGenerated ? brandNewOwners : activeUsers;
        if (targetOwners.length === 0) {
          continue;
        }

        const dayIso = day.toISO();
        this.logger.log(`Creating memories for ${dayIso}`);
        try {
          await Promise.all(
            targetOwners.map(async (account) => {
              const showLessRules = await this.memoryRepository.getShowLess(account.id);
              await this.createOnThisDayMemories(account.id, day, showLessRules);
              try {
                await this.createSpaceOnThisDayMemories(account.id, day, showLessRules);
              } catch (error) {
                this.logger.error(`Failed to create shared space memories for ${account.id}: ${error}`);
              }
              await this.createBirthdayMemories(account.id, day, showLessRules);
              await this.createOccasionMemories(account.id, day, showLessRules);
            }),
          );
        } catch (error) {
          this.logger.error(`Failed to create memories for ${dayIso}: ${error}`);
        }

        if (!alreadyGenerated) {
          await this.systemMetadataRepository.set(SystemMetadataKey.MemoriesState, {
            ...savedState,
            lastOnThisDayDate: dayIso,
          });
        }
      }

      await this.createEventStories(activeUsers);
      await this.backfillHistoricalStories(activeUsers);
      await this.createYearInReviews(activeUsers);
      await this.createPetStories(activeUsers);
      await this.createPersonRecaps(activeUsers);
      await this.createWeeklyRecaps(activeUsers);
    });
  }

  private async purgeLeftSpaceMemories(): Promise<void> {
    try {
      const orphaned = await this.memoryRepository.getLeftSpaceMemories();
      for (const row of orphaned) {
        await this.highlights.removeForMemory(row.ownerId, row.id);
      }
      await this.memoryRepository.removeLeftSpaceMemories(orphaned.map((row) => row.id));
    } catch (error) {
      this.logger.error(`Failed to remove memories from spaces their owners left: ${error}`);
    }
  }

  @OnEvent({ name: 'ConfigInit', workers: [FrameleafWorker.Microservices] })
  onConfigInit() {
    // E2E servers send nothing on a timer
    if (this.configRepository.getEnv().environment === FrameleafEnvironment.Testing) {
      return;
    }
    clearInterval(this.onThisDayTimer);
    this.onThisDayTimer = setInterval(() => {
      this.announceOnThisDay().catch((error: unknown) =>
        this.logger.warn(`Could not send On this day notifications: ${error}`),
      );
    }, ON_THIS_DAY_TICK_MS);
  }

  @OnEvent({ name: 'AppShutdown' })
  onShutdown() {
    clearInterval(this.onThisDayTimer);
  }

  /**
   * FL-2019: the clocks one person's On this day notification goes by: every phone that said its time zone
   * on its own, and whatever else they have on the account's (`zone` empty).
   */
  private async onThisDayClocks(ownerId: string, zones: Record<string, string>) {
    const account = { zone: '', key: ownerId, deviceIds: undefined as string[] | undefined };
    if (Object.keys(zones).length === 0) {
      return [account];
    }
    const devices = await this.pushDevices.getByUser(ownerId);
    const own = devices.filter(({ id }) => zones[id]);
    if (own.length === 0) {
      return [account];
    }
    const others = devices.filter(({ id }) => !zones[id]).map(({ id }) => id);
    return [
      ...own.map(({ id }) => ({ zone: zones[id], key: id, deviceIds: [id] as string[] | undefined })),
      ...(others.length > 0 ? [{ ...account, deviceIds: others }] : []),
    ];
  }

  /**
   * FL-873: one On this day push per owner a day, at the time they chose on their own clock, with the day's
   * best photo offered as the preview (the push service drops the ones their Locked rules hide). It replaces
   * the "new memories are ready" push after the nightly run. A day with no On this day memory sends nothing.
   * Each call covers the time since the last one, so a chosen time is crossed once a day.
   */
  async announceOnThisDay(now = new Date()) {
    // a slow run (a busy database) must not overlap the next tick, which would read the same `through`
    if (this.onThisDayRunning) {
      return;
    }
    this.onThisDayRunning = true;
    try {
      await this.announceOnThisDayOnce(now);
    } finally {
      this.onThisDayRunning = false;
    }
  }

  private async announceOnThisDayOnce(now: Date) {
    // the lock lives on a pooled connection, which can be closed: make sure it is still held, every time
    if (!(this.onThisDayLock && (await this.databaseRepository.holdsLock(ON_THIS_DAY_LOCK)))) {
      this.onThisDayLock = await this.databaseRepository.tryLock(ON_THIS_DAY_LOCK);
    }
    if (!this.onThisDayLock) {
      return;
    }
    // kept in the database, so a restart at the chosen minute still sends, and never twice. After a pause
    // (the server was off or asleep) only the last few minutes count: a morning push never arrives at night.
    const state = (await this.systemMetadataRepository.get(ON_THIS_DAY_STATE)) as {
      through?: string;
      /**
       * the day each person (or a phone with its own zone, by its push device id) was last notified, so a time
       * changed after today's push doesn't send a second
       */
      sent?: Record<string, string>;
    } | null;
    const sent = { ...state?.sent };
    // a time ahead of now was written by a clock that ran fast; trusting it would send nothing until then
    const through = state?.through ? Date.parse(state.through) : NaN;
    const known = Number.isNaN(through) || through > now.getTime() ? 0 : through;
    const since = new Date(Math.max(known, now.getTime() - ON_THIS_DAY_LATE_MS));
    if (since.getTime() >= now.getTime()) {
      return;
    }
    const serverZone = serverTimeZone((await this.getConfig({ withCache: true })).server);
    const zones = pushDeviceZonesOf(await this.systemMetadataRepository.get(PUSH_DEVICE_ZONES));
    const phoneZones = [...new Set(Object.values(zones))];
    // ponytail: every person's preferences are read each minute; fine for a household, one query for
    // "whose time is due" if a server ever holds thousands of people
    let failed = false;
    for (const { id: ownerId } of await this.userRepository.getList({ withDeleted: false })) {
      try {
        const { memories, privacy } = getPreferences(await this.userRepository.getMetadata(ownerId));
        if (!memories.enabled || !memories.onThisDayPush) {
          continue;
        }
        // their phones are only read in a minute that is the chosen time on some clock
        const accountZone = memories.pushTimeZone || serverZone;
        if ([accountZone, ...phoneZones].every((zone) => !onThisDayPushDay(memories.pushTime, zone, since, now))) {
          continue;
        }
        // FL-2019: each phone by its own clock; one that has not said its zone goes by the account's
        for (const { zone, key: sentKey, deviceIds } of await this.onThisDayClocks(ownerId, zones)) {
          const day = onThisDayPushDay(memories.pushTime, zone || accountZone, since, now);
          if (!day || sent[sentKey] === day) {
            continue;
          }
          // a phone that has just said its zone may have had today's with the account's others; noting the day
          // here keeps that to its first one, so it never waits behind them again
          if (!sent[sentKey] && sent[ownerId] === day) {
            sent[sentKey] = day;
            continue;
          }
          // what the owner's memories list shows them, with sensitive items counted as hidden: a notification
          // shows on a lock screen, whatever a session would show
          const curation = await this.curationFilter(ownerId, {});
          const items = curation
            ? await this.memoryRepository.getOnThisDayItems(ownerId, day, {
                ...curation,
                hiddenContent: { userId: ownerId, ...privacy.suppression, includeNsfw: true },
              })
            : [];
          const years =
            items.length > 0 ? Number(day.slice(0, 4)) - new Date(items[0].localDateTime).getUTCFullYear() : 0;
          if (years < 1) {
            continue;
          }
          const [best] = items;
          const place = best.city?.trim() || undefined;
          const count = best.yearCount;
          const key = `memories-on-this-day${years === 1 ? '-one' : ''}${place ? '' : '-unnamed'}${count === 1 ? '-photo' : ''}`;
          const args = {
            ...(years === 1 ? {} : { years }),
            ...(place ? { place } : {}),
            ...(count === 1 ? {} : { count }),
          };
          const ago = years === 1 ? '1 year ago' : `${years} years ago`;
          const photos = count === 1 ? '1 photo' : `${count} photos`;
          // saved before the push, in one statement, and kept even when queueing reports an error (the job may
          // exist anyway): a stop or a failure from here on can lose today's push but never send it twice
          await this.systemMetadataRepository.setEntry(ON_THIS_DAY_STATE, 'sent', sentKey, day);
          sent[sentKey] = day;
          await this.eventRepository.emit('PushNotify', {
            type: PushEventType.Memories,
            userIds: [ownerId],
            title: `On this day, ${ago}`,
            body: place ? `${place} · ${photos}` : photos,
            systemTemplate: { version: 1, key, args } as SystemNotificationTemplate,
            data: { kind: 'on-this-day', years },
            assetIds: items.map(({ id }) => id),
            dedupeKey: `memories/${sentKey}/${day}`,
            ...(deviceIds && { deviceIds }),
          });
        }
      } catch (error) {
        // one person's trouble never costs the others their notification
        this.logger.warn(`Could not send an On this day notification to ${ownerId}: ${error}`);
        failed = true;
      }
    }
    // after a failure the window stays open, so the next check tries again (those already sent are skipped)
    await this.systemMetadataRepository.set(ON_THIS_DAY_STATE, { through: (failed ? since : now).toISOString(), sent });
  }

  /**
   * Event stories (FL-62): a user's assets grouped into multi-day events by their local
   * capture time and place, written as ordinary memories of type `event_story` so the
   * existing memories API serves them with no second read path.
   *
   * Everything is per owner. The grouping query is owner-scoped, the memory is created with
   * that owner's id, and no cross-user query exists — a shared album cannot leak into
   * somebody else's story.
   */
  private async createEventStories(users: { id: string }[]) {
    // `localDateTime` is the owner's wall clock, so the window is expressed in the fixed
    // `utc` zone: that is how the column stores local time, and it keeps the boundary
    // identical whatever the server's own zone is.
    const today = DateTime.utc().startOf('day');
    const until = today.minus({ days: EVENT_STORY_SETTLE_DAYS }).endOf('day');
    const from = today.minus({ days: EVENT_STORY_LOOKBACK_DAYS }).startOf('day');

    for (const { id: ownerId } of users) {
      try {
        await this.createEventStoriesForOwner(ownerId, from, until);
      } catch (error) {
        this.logger.error(`Failed to create event stories for ${ownerId}: ${error}`);
      }
    }
  }

  /** A memory as the API returns it; a landmark story's landmark gains its brand icon when the pack has one. */
  private mapMemory(...args: Parameters<typeof mapMemory>) {
    const response = mapMemory(...args);
    const landmark = 'landmark' in response.data ? response.data.landmark : undefined;
    if (landmark) {
      landmark.icon = this.mapRepository.getLandmarkIcons().get(landmark.id);
    }
    return response;
  }

  private async createEventStoriesForOwner(ownerId: string, from: DateTime, until: DateTime) {
    const rules = await this.memoryRepository.getShowLess(ownerId);
    if (rules.some(({ kind, value }) => kind === MemoryShowLessKind.Type && value === MemoryType.EventStory)) {
      return;
    }
    const candidates = await this.assetRepository.getEventStoryCandidates(ownerId, from.toJSDate(), until.toJSDate());
    // FL-356: landmark visits follow the reverse geocoding switch, as every landmark surface does
    const { reverseGeocoding } = await this.getConfig({ withCache: true });
    const frequentLandmarkIds = reverseGeocoding.enabled
      ? new Set(
          await this.assetRepository.getFrequentLandmarkIds(
            ownerId,
            until.minus({ years: 1 }).toJSDate(),
            until.toJSDate(),
            MAX_LANDMARK_DAYS_PER_YEAR,
          ),
        )
      : undefined;
    // A run within one event gap of either window edge may carry on past it: one cut at `from` was
    // made whole on an earlier night, and one still going at `until` waits until it settles.
    const earliest = from.plus({ hours: EVENT_GAP_HOURS }).toMillis();
    const latest = until.minus({ hours: EVENT_GAP_HOURS }).toMillis();
    const stories = groupEventStories(candidates, frequentLandmarkIds).filter(
      ({ startAt, endAt }) => startAt.getTime() > earliest && endAt.getTime() < latest,
    );
    const holidays = detectHolidayStories(candidates).filter(
      ({ startAt, endAt }) => startAt.getTime() > earliest && endAt.getTime() < latest,
    );
    if (stories.length === 0 && holidays.length === 0) {
      return;
    }

    // Duplicate suppression: a story whose start instant already has a memory — including
    // one the owner deleted — is not created again.
    const existing = await this.memoryRepository.getExistingMemoryDates(
      ownerId,
      MemoryType.EventStory,
      from.toJSDate(),
      until.toJSDate(),
    );
    const taken = new Set(existing.map((date) => date.getTime()));

    // FL-949: a story mostly taken at one of the owner's named places is titled with that name. The memory is the
    // owner's own, as the name is.
    const namedPlaces = await this.mapRepository.getUserPlaces(ownerId);
    const located = new Map(candidates.map((candidate) => [candidate.id, candidate]));

    for (const story of stories) {
      if (taken.has(story.startAt.getTime())) {
        continue;
      }

      const storyCandidates = story.assetIds
        .map((id) => located.get(id))
        .filter((candidate): candidate is (typeof candidates)[number] => Boolean(candidate));
      const namedPlace = dominantNamedPlace(
        namedPlaces,
        story.assetIds.map((id) => located.get(id) ?? { latitude: null, longitude: null }),
      );
      const label = namedPlace?.name ?? story.landmark?.name ?? placeLabel(story.place);
      const places = distinctStoryPlaces(storyCandidates);
      const importance = scoreMemoryImportance({
        type: MemoryType.EventStory,
        assetCount: story.totalAssets,
        dayCount: story.dayCount,
        places,
        hasLandmark: Boolean(story.landmark),
        hasNamedPlace: Boolean(namedPlace),
        startDate: story.startDate,
        title: label ?? null,
      });
      await this.memoryRepository.create(
        {
          ownerId,
          type: MemoryType.EventStory,
          data: {
            kind: 'event_story',
            year: Number(story.startDate.slice(0, 4)),
            startDate: story.startDate,
            endDate: story.endDate,
            dayCount: story.dayCount,
            assetCount: story.totalAssets,
            importanceScore: importance.score,
            templateId: importance.templateId,
            ...(places.length > 0 && { places }),
            ...(story.place && { place: story.place }),
            ...(story.landmark && { landmark: story.landmark }),
            ...(label && { title: label }),
          },
          memoryAt: story.startAt.toISOString(),
          // the story becomes current the moment it is generated; there is no natural
          // recurring day for it, so it is never hidden and high-importance stories are
          // preserved past the standard 30-day cleanup window
          showAt: story.endAt.toISOString(),
        },
        new Set(story.assetIds),
      );
      taken.add(story.startAt.getTime());
    }

    // Detect holiday stories within the active lookback window when not already covered by an event story.
    for (const holiday of holidays) {
      if (taken.has(holiday.startAt.getTime())) {
        continue;
      }
      const holidayCandidates = holiday.assetIds
        .map((id) => located.get(id))
        .filter((candidate): candidate is (typeof candidates)[number] => Boolean(candidate));
      const places = distinctStoryPlaces(holidayCandidates);
      const importance = scoreMemoryImportance({
        type: MemoryType.EventStory,
        assetCount: holiday.totalAssets,
        dayCount: holiday.dayCount,
        places,
        holidayKind: holiday.holidayKind,
        startDate: holiday.startDate,
        title: holiday.title,
      });
      await this.memoryRepository.create(
        {
          ownerId,
          type: MemoryType.EventStory,
          data: {
            kind: 'event_story',
            year: Number(holiday.startDate.slice(0, 4)),
            startDate: holiday.startDate,
            endDate: holiday.endDate,
            dayCount: holiday.dayCount,
            assetCount: holiday.totalAssets,
            holidayKind: holiday.holidayKind,
            storyCategory: 'holiday',
            importanceScore: importance.score,
            templateId: importance.templateId,
            ...(places.length > 0 && { places }),
            ...(holiday.place && { place: holiday.place }),
            title: holiday.title,
          },
          memoryAt: holiday.startAt.toISOString(),
          showAt: holiday.endAt.toISOString(),
        },
        new Set(holiday.assetIds),
      );
      taken.add(holiday.startAt.getTime());
    }
  }

  /**
   * One-time per-owner historical backfill of major trips and holidays across the library
   * prior to the rolling 30-day event-story window. Keeps only the top high-signal stories
   * per owner and marks each owner done in `system_metadata` so subsequent nights are O(1).
   */
  private async backfillHistoricalStories(users: { id: string }[]) {
    const rawState = (await this.systemMetadataRepository.get(MEMORY_BACKFILL_STATE)) as {
      completedUsers?: Record<string, string>;
      backfillCounts?: Record<string, number>;
    } | null;
    const completedUsers = { ...rawState?.completedUsers };
    const backfillCounts = { ...rawState?.backfillCounts };
    const today = DateTime.utc().startOf('day');
    const until = today.minus({ days: EVENT_STORY_LOOKBACK_DAYS }).startOf('day');
    const from = until.minus({ years: MEMORY_BACKFILL_LOOKBACK_YEARS }).startOf('day');
    const nowIso = DateTime.utc().toISO()!;

    const persistBackfillCount = async (ownerId: string, count: number) => {
      backfillCounts[ownerId] = count;
      if (typeof this.systemMetadataRepository.setEntry === 'function') {
        await this.systemMetadataRepository.setEntry(MEMORY_BACKFILL_STATE, 'backfillCounts', ownerId, count);
      } else {
        await this.systemMetadataRepository.set(MEMORY_BACKFILL_STATE, { completedUsers, backfillCounts });
      }
    };

    for (const { id: ownerId } of users) {
      if (completedUsers[ownerId]) {
        continue;
      }
      const alreadyBackfilled = backfillCounts[ownerId] ?? 0;
      let createdInAttempt = 0;
      try {
        const scanned = await this.backfillHistoricalStoriesForOwner(ownerId, from, until, alreadyBackfilled, () => {
          createdInAttempt += 1;
        });
        if (!scanned) {
          continue;
        }
        completedUsers[ownerId] = nowIso;
        if (typeof this.systemMetadataRepository.setEntry === 'function') {
          await this.systemMetadataRepository.setEntry(MEMORY_BACKFILL_STATE, 'completedUsers', ownerId, nowIso);
        } else {
          await this.systemMetadataRepository.set(MEMORY_BACKFILL_STATE, { completedUsers, backfillCounts });
        }
      } catch (error) {
        this.logger.error(`Failed to backfill historical stories for ${ownerId}: ${error}`);
      } finally {
        if (createdInAttempt > 0) {
          await persistBackfillCount(ownerId, alreadyBackfilled + createdInAttempt).catch((error) => {
            this.logger.error(`Failed to record backfill count for ${ownerId}: ${error}`);
          });
        }
      }
    }
  }

  private async backfillHistoricalStoriesForOwner(
    ownerId: string,
    from: DateTime,
    until: DateTime,
    alreadyBackfilled: number,
    onCreated: () => void,
  ): Promise<boolean> {
    const rules = await this.memoryRepository.getShowLess(ownerId);
    if (rules.some(({ kind, value }) => kind === MemoryShowLessKind.Type && value === MemoryType.EventStory)) {
      return false;
    }

    const remainingBudget = Math.max(0, MAX_BACKFILL_STORIES_PER_OWNER - alreadyBackfilled);
    if (remainingBudget === 0) {
      return true;
    }

    type BackfillCandidate = Awaited<ReturnType<AssetRepository['getEventStoryCandidates']>>[number];

    type RankedBackfill = {
      startAt: Date;
      endAt: Date;
      startDate: string;
      endDate: string;
      dayCount: number;
      totalAssets: number;
      assetIds: string[];
      place: { city: string | null; state: string | null; country: string | null } | null;
      places: string[];
      title?: string;
      holidayKind?: string;
      storyCategory: string;
      importanceScore: number;
      templateId: string;
    };

    let namedPlaces: Awaited<ReturnType<MapRepository['getUserPlaces']>> = [];
    let taken = new Set<number>();

    const proposedHolidays: RankedBackfill[] = [];
    const proposedTrips: RankedBackfill[] = [];
    const seenHolidayKeys = new Set<string>();
    const cursorTimestampOf = (candidate: { localDateTime: Date; localDateTimeCursor?: string }): string =>
      candidate.localDateTimeCursor ?? `${candidate.localDateTime.toISOString().slice(0, -1)}000Z`;
    const isAfterCursor = (
      candidate: { localDateTime: Date; localDateTimeCursor?: string; id: string },
      cursor: { localDateTime: string; id: string },
    ): boolean => {
      const ts = cursorTimestampOf(candidate);
      return ts > cursor.localDateTime || (ts === cursor.localDateTime && candidate.id > cursor.id);
    };

    const loadOwnerContext = async () => {
      namedPlaces = await this.mapRepository.getUserPlaces(ownerId);
      const existing = await this.memoryRepository.getExistingMemoryDates(
        ownerId,
        MemoryType.EventStory,
        from.toJSDate(),
        until.toJSDate(),
      );
      taken = new Set(existing.map((date) => date.getTime()));
    };

    const recordHoliday = (finalized: FinalizedHolidayStory<BackfillCandidate> | null) => {
      if (!finalized) {
        return;
      }
      const { story: holiday, keptCandidates } = finalized;
      const holidayKey = `${holiday.holidayKind}:${holiday.title}`;
      const startMs = holiday.startAt.getTime();
      if (seenHolidayKeys.has(holidayKey) || taken.has(startMs)) {
        return;
      }
      const places = distinctStoryPlaces(keptCandidates);
      const importance = scoreMemoryImportance({
        type: MemoryType.EventStory,
        assetCount: holiday.totalAssets,
        dayCount: holiday.dayCount,
        places,
        holidayKind: holiday.holidayKind,
        startDate: holiday.startDate,
        title: holiday.title,
      });
      seenHolidayKeys.add(holidayKey);
      proposedHolidays.push({
        startAt: holiday.startAt,
        endAt: holiday.endAt,
        startDate: holiday.startDate,
        endDate: holiday.endDate,
        dayCount: holiday.dayCount,
        totalAssets: holiday.totalAssets,
        assetIds: holiday.assetIds,
        place: holiday.place,
        places,
        title: holiday.title,
        holidayKind: holiday.holidayKind,
        storyCategory: 'holiday',
        importanceScore: Math.max(importance.score, HIGH_IMPORTANCE_RETENTION_THRESHOLD),
        templateId: importance.templateId,
      });
    };

    const recordTrip = (finalized: FinalizedEventStory<BackfillCandidate> | null) => {
      if (!finalized) {
        return;
      }
      const { story: trip, keptCandidates } = finalized;
      const startMs = trip.startAt.getTime();
      if (taken.has(startMs)) {
        return;
      }
      const namedPlace = dominantNamedPlace(namedPlaces, keptCandidates);
      const label = namedPlace?.name ?? placeLabel(trip.place);
      const places = distinctStoryPlaces(keptCandidates);
      const importance = scoreMemoryImportance({
        type: MemoryType.EventStory,
        assetCount: trip.totalAssets,
        dayCount: trip.dayCount,
        places,
        hasNamedPlace: Boolean(namedPlace),
        startDate: trip.startDate,
        title: label ?? null,
      });
      if (importance.score < HIGH_IMPORTANCE_RETENTION_THRESHOLD && !label) {
        return;
      }
      proposedTrips.push({
        startAt: trip.startAt,
        endAt: trip.endAt,
        startDate: trip.startDate,
        endDate: trip.endDate,
        dayCount: trip.dayCount,
        totalAssets: trip.totalAssets,
        assetIds: trip.assetIds,
        place: trip.place,
        places,
        title: label,
        storyCategory: 'backfill',
        importanceScore: Math.max(importance.score, HIGH_IMPORTANCE_RETENTION_THRESHOLD),
        templateId: importance.templateId,
      });
    };

    let hasAnyCandidates = false;
    const holidayStream = new BoundedHolidayStoryStream<BackfillCandidate>();
    const tripStream = new BoundedEventStoryStream<BackfillCandidate>();

    for (let sliceStart = from; sliceStart < until; sliceStart = sliceStart.plus({ years: 1 })) {
      const sliceEnd = DateTime.min(sliceStart.plus({ years: 1 }), until);
      const sliceStartMs = sliceStart.toMillis();
      const sliceEndMs = sliceEnd.toMillis();
      let after: { localDateTime: string; id: string } | undefined;

      for (;;) {
        const rawPage = await this.assetRepository.getEventStoryCandidates(
          ownerId,
          sliceStart.toJSDate(),
          sliceEnd.toJSDate(),
          { includeLandmarks: false, limit: MEMORY_BACKFILL_PAGE_SIZE, ...(after && { after }) },
        );
        const page = rawPage.filter((candidate) => {
          const ts = candidate.localDateTime.getTime();
          if (ts < sliceStartMs || ts >= sliceEndMs) {
            return false;
          }
          return !after || isAfterCursor(candidate, after);
        });

        const lastRaw = rawPage.at(-1);
        const hasMoreInSlice =
          rawPage.length >= MEMORY_BACKFILL_PAGE_SIZE &&
          lastRaw !== undefined &&
          (!after || isAfterCursor(lastRaw, after));

        if (page.length > 0) {
          if (!hasAnyCandidates) {
            await loadOwnerContext();
            hasAnyCandidates = true;
          }
          for (const candidate of page) {
            recordHoliday(holidayStream.push(candidate));
            recordTrip(tripStream.push(candidate));
          }
        }

        if (!hasMoreInSlice) {
          break;
        }
        after = { localDateTime: cursorTimestampOf(lastRaw!), id: lastRaw!.id };
      }
    }

    recordHoliday(holidayStream.flush());
    recordTrip(tripStream.flush());

    if (!hasAnyCandidates) {
      return false;
    }

    // Holidays always take priority over ordinary trips sharing the same start instant.
    const proposed: RankedBackfill[] = [];
    const seenStartTimes = new Set<number>();
    for (const holiday of proposedHolidays) {
      const startMs = holiday.startAt.getTime();
      if (seenStartTimes.has(startMs)) {
        continue;
      }
      seenStartTimes.add(startMs);
      proposed.push(holiday);
    }
    for (const trip of proposedTrips) {
      const startMs = trip.startAt.getTime();
      if (seenStartTimes.has(startMs)) {
        continue;
      }
      seenStartTimes.add(startMs);
      proposed.push(trip);
    }

    const selected = proposed
      .toSorted((a, b) => b.importanceScore - a.importanceScore || b.startAt.getTime() - a.startAt.getTime())
      .slice(0, remainingBudget);

    for (const story of selected) {
      await this.memoryRepository.create(
        {
          ownerId,
          type: MemoryType.EventStory,
          data: {
            kind: 'event_story',
            year: Number(story.startDate.slice(0, 4)),
            startDate: story.startDate,
            endDate: story.endDate,
            dayCount: story.dayCount,
            assetCount: story.totalAssets,
            storyCategory: story.storyCategory,
            importanceScore: story.importanceScore,
            templateId: story.templateId,
            ...(story.holidayKind && { holidayKind: story.holidayKind }),
            ...(story.places.length > 0 && { places: story.places }),
            ...(story.place && { place: story.place }),
            ...(story.title && { title: story.title }),
          },
          memoryAt: story.startAt.toISOString(),
          showAt: story.endAt.toISOString(),
        },
        new Set(story.assetIds),
      );
      onCreated();
    }

    return true;
  }

  /**
   * Year-in-review recaps (FL-62), generated once per owner per calendar year a week into
   * the following year, using the owner's local capture time for the year boundary.
   */
  private async createYearInReviews(users: { id: string }[]) {
    const now = DateTime.utc();
    const year = now.minus({ days: YEAR_IN_REVIEW_DELAY_DAYS }).year - 1;
    const state = await this.systemMetadataRepository.get(SystemMetadataKey.MemoriesState);

    if (state?.lastYearInReviewYear !== undefined && state.lastYearInReviewYear >= year) {
      return;
    }

    for (const { id: ownerId } of users) {
      try {
        await this.createYearInReviewForOwner(ownerId, year);
      } catch (error) {
        this.logger.error(`Failed to create the ${year} recap for ${ownerId}: ${error}`);
      }
      try {
        await this.createSpaceYearInReviews(ownerId, year);
      } catch (error) {
        this.logger.error(`Failed to create the ${year} shared space recaps for ${ownerId}: ${error}`);
      }
    }

    await this.systemMetadataRepository.set(SystemMetadataKey.MemoriesState, {
      ...(state ?? { lastOnThisDayDate: now.toISO()! }),
      lastYearInReviewYear: year,
    });
  }

  private async createYearInReviewForOwner(ownerId: string, year: number) {
    const memoryAt = DateTime.fromObject({ year, month: 12, day: 31 }, { zone: 'utc' }).endOf('day');
    const existing = await this.memoryRepository.getExistingMemoryDates(
      ownerId,
      MemoryType.YearInReview,
      memoryAt.startOf('day').toJSDate(),
      memoryAt.toJSDate(),
    );
    if (existing.length > 0) {
      return;
    }

    const rules = await this.memoryRepository.getShowLess(ownerId);
    if (rules.some(({ kind, value }) => kind === MemoryShowLessKind.Type && value === MemoryType.YearInReview)) {
      return;
    }

    const candidates = await this.assetRepository.getYearInReviewCandidates(ownerId, year);
    if (candidates.length < MIN_YEAR_IN_REVIEW_ASSETS) {
      return;
    }

    const months = new Set(candidates.map(({ month }) => month));

    await this.memoryRepository.create(
      {
        ownerId,
        type: MemoryType.YearInReview,
        data: {
          kind: 'year_in_review',
          year,
          assetCount: candidates.length,
          monthCount: months.size,
        },
        memoryAt: memoryAt.toISO()!,
        showAt: memoryAt.toISO()!,
      },
      new Set(candidates.map(({ id }) => id)),
    );
  }

  /**
   * FL-829: a year-in-review recap of each shared space the owner is in and has on for memories, made of the
   * other members' items the space shows them. One query for all the spaces, then the space's own visibility
   * query once per space; a space with fewer than `MIN_YEAR_IN_REVIEW_ASSETS` such items gets no recap.
   */
  private async createSpaceYearInReviews(ownerId: string, year: number) {
    const rules = await this.memoryRepository.getShowLess(ownerId);
    if (rules.some(({ kind, value }) => kind === MemoryShowLessKind.Type && value === MemoryType.YearInReview)) {
      return;
    }
    const memoryAt = DateTime.fromObject({ year, month: 12, day: 31 }, { zone: 'utc' }).endOf('day');
    const candidates = await this.memoryRepository.getSpaceYearInReviewCandidates(ownerId, year);
    if (candidates.length === 0) {
      return;
    }
    const existing = await this.memoryRepository.getSpaceMemorySources(
      ownerId,
      MemoryType.YearInReview,
      memoryAt.toJSDate(),
    );
    for (const [spaceId, items] of Map.groupBy(candidates, ({ spaceId }) => spaceId)) {
      if (existing.has(spaceId) || items.length < MIN_YEAR_IN_REVIEW_ASSETS) {
        continue;
      }
      const shown = await this.spaceShows(
        spaceId,
        items.map(({ id }) => id),
      );
      const kept = items.filter(({ id }) => shown.has(id));
      if (kept.length < MIN_YEAR_IN_REVIEW_ASSETS) {
        continue;
      }
      await this.memoryRepository.create(
        {
          ownerId,
          type: MemoryType.YearInReview,
          data: {
            kind: 'year_in_review',
            year,
            assetCount: kept.length,
            monthCount: new Set(kept.map(({ month }) => month)).size,
          },
          memoryAt: memoryAt.toISO()!,
          showAt: memoryAt.toISO()!,
          sourceSpaceId: spaceId,
        },
        new Set(kept.map(({ id }) => id)),
      );
    }
  }

  /**
   * FL-829: of these items of a shared space, the ones the space shows its members. This is the space's own
   * visibility query, with the space panels' options, so Locked, sensitive and rule-hidden items never reach a
   * memory through a space.
   */
  private spaceShows(spaceId: string, assetIds: string[]) {
    return this.albumUserRepository.filterVisibleSpaceAssetIds(spaceId, assetIds, SPACE_CONTENT_OPTIONS, {
      inSpace: true,
    });
  }

  /**
   * Pet stories (FL-58): "Moments with {name}" for each named pet the owner confirmed in enough
   * photos of one local month. The last full month and the current one are looked at, so a story
   * appears within a day of the month collecting enough photos; each pet and month gets one story,
   * never again once deleted.
   */
  private async createPetStories(users: { id: string }[]) {
    const now = DateTime.utc();
    const from = now.minus({ months: 1 }).startOf('month');
    const until = now.endOf('day');

    for (const { id: ownerId } of users) {
      try {
        await this.createPetStoriesForOwner(ownerId, from, until);
      } catch (error) {
        this.logger.error(`Failed to create pet stories for ${ownerId}: ${error}`);
      }
    }
  }

  private async createPetStoriesForOwner(ownerId: string, from: DateTime, until: DateTime) {
    // FL-62: none for a pet (or for pet stories at all) the owner asked to see less of
    const rules = await this.memoryRepository.getShowLess(ownerId);
    if (rules.some(({ kind, value }) => kind === MemoryShowLessKind.Type && value === MemoryType.PetStory)) {
      return;
    }
    const lessOf = new Set(rules.filter(({ kind }) => kind === MemoryShowLessKind.Pet).map(({ value }) => value));
    const candidates = await this.memoryRepository.getPetStoryCandidates(ownerId, from.toJSDate(), until.toJSDate());
    const stories = groupPetStories(candidates).filter(({ petId }) => !lessOf.has(petId));
    if (stories.length === 0) {
      return;
    }

    const taken = await this.memoryRepository.getPetStoryKeys(ownerId, from.toJSDate(), until.toJSDate());
    for (const story of stories) {
      const key = `${story.petId}:${story.month}`;
      if (taken.has(key)) {
        continue;
      }
      const memoryAt = DateTime.fromFormat(story.month, 'yyyy-MM', { zone: 'utc' }).startOf('month');
      await this.memoryRepository.create(
        {
          ownerId,
          type: MemoryType.PetStory,
          data: {
            kind: 'pet_story',
            year: memoryAt.year,
            month: story.month,
            petId: story.petId,
            name: story.name,
            species: story.species,
            assetCount: story.assetCount,
          },
          memoryAt: memoryAt.toISO()!,
          showAt: DateTime.utc().startOf('day').toISO()!,
        },
        new Set(story.assetIds),
      );
      taken.add(key);
    }
  }

  /**
   * A memory that names a person or pet reads as they are now: a pet story (FL-58), a birthday or a
   * recap (FL-57). A renamed person or pet shows the new name, so a memory made before a rename never
   * shows the old one, and one about a person or pet that was deleted or merged away, hidden, or is
   * suppressed in a session that is not unlocked is left out, as they are themselves.
   */
  private async withCurrentSubjects(auth: AuthDto, memories: Memory[]): Promise<Memory[]> {
    const subjects = new Map(
      memories.flatMap((memory) => {
        const subject = memorySubject(memory);
        return subject ? [[memory.id, subject] as const] : [];
      }),
    );
    if (subjects.size === 0) {
      return memories;
    }
    const idsOf = (kind: 'person' | 'pet') => [
      ...new Set(
        subjects
          .values()
          .filter((subject) => subject.kind === kind)
          .map(({ id }) => id),
      ),
    ];
    const [personIds, petIds] = [idsOf('person'), idsOf('pet')];
    const [people, pets] = await Promise.all([
      personIds.length > 0 ? this.memoryRepository.getStoryPeople(auth.user.id, personIds) : [],
      petIds.length > 0 ? this.memoryRepository.getStoryPets(auth.user.id, petIds) : [],
    ]);
    const current = {
      person: new Map(people.map((person) => [person.id, person] as const)),
      pet: new Map(pets.map((pet) => [pet.id, pet] as const)),
    };
    return memories.flatMap((memory) => {
      const subject = subjects.get(memory.id);
      if (!subject) {
        return [memory];
      }
      const found = current[subject.kind].get(subject.id);
      if (!found || found.isHidden || isSuppressedWhileLocked(auth, subject.kind, found.id)) {
        return [];
      }
      if (memory.type !== MemoryType.PetStory && !found.name) {
        return [];
      }
      const species = memory.type === MemoryType.PetStory && 'species' in found ? { species: found.species } : {};
      const data = { ...(memory.data as object), name: found.name, ...species } as Record<string, unknown>;
      if (memory.type === MemoryType.Birthday && 'deathDate' in found && !rememberAsNow(data, found)) {
        return [];
      }
      return [{ ...memory, data } as Memory];
    });
  }

  private async createOnThisDayMemories(
    ownerId: string,
    targetDay: DateTime,
    rules: MemoryShowLessRow[] = [],
  ): Promise<void> {
    const monthDayKey = targetDay.toFormat('MM-dd');
    const suppressed = rules.some(
      (rule) =>
        (rule.kind === MemoryShowLessKind.Type && rule.value === MemoryType.OnThisDay) ||
        (rule.kind === MemoryShowLessKind.Date && rule.value === monthDayKey),
    );
    if (suppressed) {
      return;
    }

    const visibleFrom = targetDay.startOf('day').toISO();
    const visibleUntil = targetDay.endOf('day').toISO();

    const byYear = await this.assetRepository.getByDayOfYear([ownerId], targetDay);
    const preparedYears = byYear.map(({ year, assets }) => {
      const chronological = (assets as Array<{ id: string; localDateTime: Date | string }>)
        .map((item) => ({ id: item.id, localDateTime: new Date(item.localDateTime) }))
        .toSorted((a, b) => a.localDateTime.getTime() - b.localDateTime.getTime());

      const selectedIds = suppressBursts(chronological)
        .slice(0, MAX_ON_THIS_DAY_ASSETS)
        .map((item) => item.id);

      return { year, ids: selectedIds };
    });

    const sparseYears = preparedYears.filter((bucket) => bucket.ids.length < MIN_OWN_ON_THIS_DAY_ASSETS);
    const fullYears = preparedYears.filter((bucket) => bucket.ids.length >= MIN_OWN_ON_THIS_DAY_ASSETS);
    const memoryBatches =
      sparseYears.length > 1
        ? [sparseYears, ...fullYears.map((bucket) => [bucket])]
        : preparedYears.map((bucket) => [bucket]);

    await Promise.all(
      memoryBatches.map((batch) => {
        const newestYear = Math.max(...batch.map((bucket) => bucket.year));
        const assetIdSet = new Set(batch.flatMap((bucket) => bucket.ids));
        return this.memoryRepository.create(
          {
            ownerId,
            type: MemoryType.OnThisDay,
            data: { year: newestYear },
            memoryAt: targetDay.set({ year: newestYear }).toISO()!,
            showAt: visibleFrom,
            hideAt: visibleUntil,
          },
          assetIdSet,
        );
      }),
    );
  }

  /**
   * FL-829: "on this day" from each shared space the owner is in and has on for memories: the other members'
   * items taken on this day in earlier years, as one memory per space, dated to the newest of those years and
   * labelled with the space (`sourceSpaceId`). Items of the owner's own are left out, as their own memory has
   * them. One query for all the spaces, then the space's own visibility query once per space that has any.
   */
  private async createSpaceOnThisDayMemories(ownerId: string, target: DateTime, rules: MemoryShowLessRow[] = []) {
    if (
      rules.some(
        ({ kind, value }) =>
          (kind === MemoryShowLessKind.Type && value === MemoryType.OnThisDay) ||
          (kind === MemoryShowLessKind.Date && value === target.toFormat('MM-dd')),
      )
    ) {
      return;
    }
    const candidates = await this.memoryRepository.getSpaceOnThisDayCandidates(
      ownerId,
      { year: target.year, month: target.month, day: target.day },
      MAX_SPACE_ON_THIS_DAY_CANDIDATES,
    );
    if (candidates.length === 0) {
      return;
    }
    const showAt = target.startOf('day');
    const existing = await this.memoryRepository.getSpaceMemorySources(
      ownerId,
      MemoryType.OnThisDay,
      showAt.toJSDate(),
    );
    for (const [spaceId, items] of Map.groupBy(candidates, ({ spaceId }) => spaceId)) {
      if (existing.has(spaceId)) {
        continue;
      }
      const shown = await this.spaceShows(
        spaceId,
        items.map(({ id }) => id),
      );
      // FL-62: one moment of a burst stands for the rest; the newest moments are kept
      const kept = suppressBursts(
        items
          .filter(({ id }) => shown.has(id))
          .map(({ id, localDateTime }) => ({ id, localDateTime: new Date(localDateTime) }))
          .toSorted((a, b) => a.localDateTime.getTime() - b.localDateTime.getTime()),
      ).slice(-MAX_ON_THIS_DAY_ASSETS);
      if (kept.length === 0) {
        continue;
      }
      // `localDateTime` is the wall clock stored as UTC, so its UTC year is the year it was taken
      const year = Math.max(...kept.map(({ localDateTime }) => localDateTime.getUTCFullYear()));
      const ids = kept.map(({ id }) => id);
      await this.memoryRepository.create(
        {
          ownerId,
          type: MemoryType.OnThisDay,
          data: { year },
          memoryAt: target.set({ year }).toISO()!,
          showAt: showAt.toISO()!,
          hideAt: target.endOf('day').toISO()!,
          sourceSpaceId: spaceId,
        },
        new Set(ids),
      );
    }
  }

  /**
   * Birthdays (FL-62): on the birthday of one of the owner's named people or pets, a memory of
   * their photos across the years. The birth date is the owner's explicit entry; the memory is
   * shown for that calendar day in every time zone and clients decide "today" from their own
   * local date. 29 February birthdays are kept on 28 February outside leap years. One per person
   * or pet per year, never for a hidden one or one the owner asked to see less of.
   */
  private async createBirthdayMemories(ownerId: string, target: DateTime, rules: MemoryShowLessRow[] = []) {
    const date = target.toFormat('yyyy-MM-dd');
    if (
      rules.some(
        ({ kind, value }) =>
          (kind === MemoryShowLessKind.Type && value === MemoryType.Birthday) ||
          (kind === MemoryShowLessKind.Date && value === target.toFormat('MM-dd')),
      )
    ) {
      return;
    }
    const monthDays = [target.toFormat('MM-dd')];
    if (target.month === 2 && target.day === 28 && !target.isInLeapYear) {
      monthDays.push('02-29');
    }
    const subjects = await this.memoryRepository.getBirthdaySubjects(ownerId, monthDays);
    for (const subject of subjects) {
      if (rules.some(({ kind, value }) => (kind === 'person' || kind === 'pet') && value === subject.id)) {
        continue;
      }
      const deathDate = subject.deathDate?.slice(0, 10);
      // FL-864: once the date of passing is reached, the birthday is a "Remembering {name}" memory with no age
      const passed = !!deathDate && deathDate <= date;
      // FL-1814: a date known only to the month or the year has no day to remember
      if (subject.birthDate && !subject.birthDatePrecision && birthdayOn(subject.birthDate, target.year) === date) {
        await this.createSubjectDayMemory(ownerId, target.year, date, subject, {
          age: passed ? null : birthdayAge(subject.birthDate, target.year),
          ...(passed && { inMemoriam: true }),
        });
      }
      // FL-864: and so is each anniversary of the passing, from the year after
      if (
        deathDate &&
        !subject.deathDatePrecision &&
        Number(deathDate.slice(0, 4)) < target.year &&
        birthdayOn(deathDate, target.year) === date
      ) {
        await this.createSubjectDayMemory(ownerId, target.year, date, subject, {
          age: null,
          inMemoriam: true,
          deathAnniversary: true,
        });
      }
    }
  }

  /** One birthday-type memory (FL-62, FL-864) of a person's or pet's photos across the years, once per year. */
  private async createSubjectDayMemory(
    ownerId: string,
    year: number,
    date: string,
    subject: BirthdaySubject,
    details: { age: number | null; inMemoriam?: boolean; deathAnniversary?: boolean },
  ) {
    const exists = details.deathAnniversary
      ? await this.memoryRepository.hasSubjectMemory(ownerId, MemoryType.Birthday, subject.id, year, true)
      : await this.memoryRepository.hasSubjectMemory(ownerId, MemoryType.Birthday, subject.id, year);
    if (exists) {
      return;
    }
    const candidates = suppressBursts(
      await this.memoryRepository.getSubjectAssets(ownerId, subject.subject, subject.id),
    );
    if (candidates.length < MIN_BIRTHDAY_ASSETS) {
      return;
    }
    const kept = diversifyByYear(candidates, MAX_SUBJECT_MEMORY_ASSETS);
    const { showAt, hideAt } = calendarDayWindow(date);
    await this.memoryRepository.create(
      {
        ownerId,
        type: MemoryType.Birthday,
        data: {
          kind: 'birthday',
          year,
          date,
          subject: subject.subject,
          subjectId: subject.id,
          name: subject.name,
          ...details,
        },
        memoryAt: DateTime.fromISO(date, { zone: 'utc' }).toISO()!,
        showAt: showAt.toISOString(),
        hideAt: hideAt.toISOString(),
      },
      new Set(kept.map(({ id }) => id)),
    );
  }

  /**
   * FL-880: on the owner's regional Mother's Day or Father's Day, a memory with their mother or father and, when
   * they are a mother or father themselves, one with each child. Without a self-person there is nothing to do.
   * Stored as an ordinary person recap with `occasion` set, so a client that ignores it shows a normal recap.
   */
  private async createOccasionMemories(ownerId: string, target: DateTime, rules: MemoryShowLessRow[] = []) {
    const selfId = await this.personRepository.getSelfPersonId(ownerId);
    if (!selfId) {
      return;
    }
    const preferences = getPreferences(await this.userRepository.getMetadata(ownerId));
    if (!preferences.memories.occasions) {
      return;
    }
    const date = target.toFormat('yyyy-MM-dd');
    const region = resolveOccasionRegion(preferences.memories.occasionRegion, notificationLocaleOf(preferences));
    const day = occasionOn(region, date);
    const lessOfPerson = (id: string) =>
      rules.some(({ kind, value }) => kind === MemoryShowLessKind.Person && value === id);
    if (
      !day ||
      lessOfPerson(selfId) ||
      rules.some(
        ({ kind, value }) =>
          (kind === MemoryShowLessKind.Type && value === MemoryType.PersonRecap) ||
          (kind === MemoryShowLessKind.Date && value === target.toFormat('MM-dd')),
      )
    ) {
      return;
    }

    const role = day === 'mothers_day' ? 'mother' : 'father';
    const family = groupRelationships(await this.personRepository.getRelationships(ownerId), selfId);
    const subjects: { personId: string; kind: OccasionKind }[] = [
      ...family.parents
        .filter(({ parentRole }) => parentRole === role)
        .map(({ personId }) => ({ personId, kind: day as OccasionKind })),
      ...family.children
        .filter(({ parentRole }) => parentRole === role)
        .map(({ personId }) => ({ personId, kind: `${day}_child` as OccasionKind })),
    ].filter(({ personId }) => !lessOfPerson(personId));
    if (subjects.length === 0) {
      return;
    }

    const people = new Map(
      (
        await this.memoryRepository.getStoryPeople(
          ownerId,
          subjects.map(({ personId }) => personId),
        )
      ).map((person) => [person.id, person]),
    );
    const { tagIds, personIds, petIds, scope } = preferences.privacy.suppression;
    const hiddenContent = { userId: ownerId, includeNsfw: false, tagIds, personIds, petIds, scope };
    const selfAssets = await this.memoryRepository.getSubjectAssets(ownerId, 'person', selfId, undefined, true);
    const withSelf = new Set(selfAssets.map(({ id }) => id));

    for (const { personId, kind } of subjects) {
      const person = people.get(personId);
      if (!person?.name || person.isHidden) {
        continue;
      }
      if (await this.memoryRepository.hasOccasionMemory(ownerId, kind, personId, target.year)) {
        continue;
      }
      const assets = await this.memoryRepository.getSubjectAssets(ownerId, 'person', personId, undefined, true);
      const hidden = await this.memoryRepository.getHiddenItemIds(
        assets.map(({ id }) => id),
        { hiddenContent },
      );
      const shown = suppressBursts(assets.filter(({ id }) => !hidden.has(id)));
      // photos of the two of them together when there are enough; the owner is often the one holding the camera
      const together = shown.filter(({ id }) => withSelf.has(id));
      const candidates = together.length >= MIN_BIRTHDAY_ASSETS ? together : shown;
      if (candidates.length < MIN_BIRTHDAY_ASSETS) {
        continue;
      }
      const kept = diversifyByYear(candidates, MAX_SUBJECT_MEMORY_ASSETS);
      const { showAt, hideAt } = calendarDayWindow(date);
      await this.memoryRepository.create(
        {
          ownerId,
          type: MemoryType.PersonRecap,
          occasion: kind,
          data: {
            kind: 'person_recap',
            year: target.year,
            subject: 'person',
            subjectId: personId,
            name: person.name,
            assetCount: candidates.length,
          },
          memoryAt: DateTime.fromISO(date, { zone: 'utc' }).toISO()!,
          showAt: showAt.toISOString(),
          hideAt: hideAt.toISOString(),
        },
        new Set(kept.map(({ id }) => id)),
      );
    }
  }

  /**
   * Person and pet recaps (FL-62): a week into a new year, a memory of last year with each of the
   * owner's most photographed named people and pets (at most five, each with enough items), spread
   * across the months. One per person or pet per year.
   */
  private async createPersonRecaps(users: { id: string }[]) {
    const now = DateTime.utc();
    const year = now.minus({ days: YEAR_IN_REVIEW_DELAY_DAYS }).year - 1;
    const state = await this.systemMetadataRepository.get(SystemMetadataKey.MemoriesState);
    if (state?.lastPersonRecapYear !== undefined && state.lastPersonRecapYear >= year) {
      return;
    }

    for (const { id: ownerId } of users) {
      try {
        await this.createPersonRecapsForOwner(ownerId, year);
      } catch (error) {
        this.logger.error(`Failed to create the ${year} person recaps for ${ownerId}: ${error}`);
      }
    }

    const latest = await this.systemMetadataRepository.get(SystemMetadataKey.MemoriesState);
    await this.systemMetadataRepository.set(SystemMetadataKey.MemoriesState, {
      ...(latest ?? { lastOnThisDayDate: now.toISO()! }),
      lastPersonRecapYear: year,
    });
  }

  private async createPersonRecapsForOwner(ownerId: string, year: number) {
    const rules = await this.memoryRepository.getShowLess(ownerId);
    if (rules.some(({ kind, value }) => kind === MemoryShowLessKind.Type && value === MemoryType.PersonRecap)) {
      return;
    }
    // localDateTime is the owner's wall clock stored as UTC, so the year is bounded in `utc`
    const window = {
      from: DateTime.utc(year, 1, 1).toJSDate(),
      to: DateTime.utc(year + 1, 1, 1).toJSDate(),
    };
    const subjects = await this.memoryRepository.getRecapSubjects(
      ownerId,
      window,
      MIN_PERSON_RECAP_ASSETS,
      MAX_PERSON_RECAPS + rules.length,
    );
    let created = 0;
    for (const subject of subjects) {
      if (created >= MAX_PERSON_RECAPS) {
        break;
      }
      if (rules.some(({ kind, value }) => (kind === 'person' || kind === 'pet') && value === subject.id)) {
        continue;
      }
      if (await this.memoryRepository.hasSubjectMemory(ownerId, MemoryType.PersonRecap, subject.id, year)) {
        continue;
      }
      const candidates = suppressBursts(
        await this.memoryRepository.getSubjectAssets(ownerId, subject.subject, subject.id, window),
      );
      if (candidates.length < MIN_PERSON_RECAP_ASSETS) {
        continue;
      }
      const kept = diversifyByMonth(candidates, MAX_SUBJECT_MEMORY_ASSETS);
      const memoryAt = DateTime.utc(year, 12, 31).endOf('day');
      await this.memoryRepository.create(
        {
          ownerId,
          type: MemoryType.PersonRecap,
          data: {
            kind: 'person_recap',
            year,
            subject: subject.subject,
            subjectId: subject.id,
            name: subject.name,
            assetCount: candidates.length,
          },
          memoryAt: memoryAt.toISO()!,
          showAt: memoryAt.toISO()!,
        },
        new Set(kept.map(({ id }) => id)),
      );
      created++;
    }
  }

  /**
   * Weekly recaps (FL-970): once the week (Monday to Sunday, the owner's local capture time) is over everywhere,
   * a memory of its best photos. Stored as an ordinary event story with a `recap` marker in its data, so a
   * client that ignores `recap` shows a dated story. Each week is generated once: a recap the owner deleted
   * does not come back the next night.
   */
  private async createWeeklyRecaps(users: { id: string }[]) {
    // a day's slack, so Sunday has ended in every time zone before the week counts as over
    const monday = DateTime.utc().minus({ days: 1 }).startOf('week').minus({ weeks: 1 });
    const week = monday.toFormat('yyyy-MM-dd');
    const state = await this.systemMetadataRepository.get(SystemMetadataKey.MemoriesState);
    if (state?.lastWeeklyRecapWeek !== undefined && state.lastWeeklyRecapWeek >= week) {
      return;
    }

    for (const { id: ownerId } of users) {
      try {
        await this.createWeeklyRecapForOwner(ownerId, monday);
      } catch (error) {
        // ponytail: a failed owner misses that week's recap (the marker below is global); per-owner retry if it matters
        this.logger.error(`Failed to create the weekly recap of ${week} for ${ownerId}: ${error}`);
      }
    }

    const latest = await this.systemMetadataRepository.get(SystemMetadataKey.MemoriesState);
    await this.systemMetadataRepository.set(SystemMetadataKey.MemoriesState, {
      ...(latest ?? { lastOnThisDayDate: DateTime.utc().toISO()! }),
      lastWeeklyRecapWeek: week,
    });
  }

  private async createWeeklyRecapForOwner(ownerId: string, monday: DateTime) {
    const week = monday.toFormat('yyyy-MM-dd');
    const sunday = monday.plus({ days: 6 }).endOf('day');
    const rules = await this.memoryRepository.getShowLess(ownerId);
    // the recap is served as an event story, so asking for fewer of those hides it too
    if (rules.some(({ kind, value }) => kind === MemoryShowLessKind.Type && value === MemoryType.EventStory)) {
      return;
    }
    if (await this.memoryRepository.hasWeeklyRecap(ownerId, week)) {
      return;
    }

    const preferences = getPreferences(await this.userRepository.getMetadata(ownerId));
    // As a locked session sees the timeline: nothing Locked, matched by a Locked rule or sensitive. Own items
    // only; `localDateTime` is the owner's wall clock stored as UTC, so the week is bounded in `utc`.
    const candidates = await this.memoryRepository.getWeeklyRecapCandidates(
      ownerId,
      monday.toJSDate(),
      sunday.toJSDate(),
      { hiddenContent: { userId: ownerId, includeNsfw: true, ...preferences.privacy.suppression } },
    );
    if (candidates.length < MIN_WEEKLY_RECAP_NEW_ASSETS) {
      return;
    }

    // best first, with a cap per day; the best frame of a burst stands for the rest of it
    const perDay = new Map<string, number>();
    const picked: string[] = [];
    const pickedAt: number[] = [];
    for (const candidate of candidates) {
      const at = candidate.localDateTime.getTime();
      const day = candidate.localDateTime.toISOString().slice(0, 10);
      const taken = perDay.get(day) ?? 0;
      if (
        picked.length < MAX_WEEKLY_RECAP_ASSETS &&
        taken < MAX_WEEKLY_RECAP_ASSETS_PER_DAY &&
        pickedAt.every((other) => !(Math.abs(other - at) < BURST_SECONDS * 1000))
      ) {
        perDay.set(day, taken + 1);
        picked.push(candidate.id);
        pickedAt.push(at);
      }
    }
    if (picked.length < MIN_WEEKLY_RECAP_ASSETS) {
      return;
    }

    // ponytail: template words only, so `generatedBy` is always 'template'. Upgrade path: planner-model
    // captions once the FL-929 routing has a caption endpoint. Web titles the recap in the viewer's language
    // from `recap.week`; this English title is what a client that ignores `recap` shows.
    const start = monday.toFormat('LLL d', { locale: 'en' });
    const range =
      monday.month === sunday.month
        ? `${start}–${sunday.day}`
        : `${start} – ${sunday.toFormat('LLL d', { locale: 'en' })}`;
    await this.memoryRepository.create(
      {
        ownerId,
        type: MemoryType.EventStory,
        data: {
          kind: 'event_story',
          year: monday.year,
          startDate: week,
          endDate: sunday.toFormat('yyyy-MM-dd'),
          dayCount: 7,
          assetCount: candidates.length,
          title: `Your week: ${range}`,
          recap: { week, generatedBy: 'template' },
        },
        // the end of the week: an event story is deduplicated by its start instant, which this never is
        memoryAt: sunday.toISO()!,
        showAt: sunday.toISO()!,
      },
      new Set(picked),
    );

    if (!preferences.memories.weeklyRecapPush) {
      return;
    }
    try {
      // the existing Memories push type, so each device's Memories switch still decides
      await this.eventRepository.emit('PushNotify', {
        type: PushEventType.Memories,
        userIds: [ownerId],
        title: 'Memories',
        body: 'Your week in photos is ready',
        systemTemplate: { version: 1, key: 'memories-weekly-recap', args: {} },
        data: { count: 1 },
        assetIds: picked.slice(0, 5),
        dedupeKey: `memories-weekly-recap/${ownerId}/${week}`,
      });
    } catch (error) {
      this.logger.warn(`Could not announce the weekly recap of ${week} for ${ownerId}: ${error}`);
    }
  }

  @OnJob({ name: JobName.MemoryCleanup, queue: QueueName.BackgroundTask })
  async onMemoriesCleanup(): Promise<void> {
    try {
      await this.highlights.removeForExpiredMemories();
    } catch (error) {
      this.logger.warn(`Unable to remove highlights of expiring memories: ${error}`);
    }

    await this.memoryRepository.cleanup();

    try {
      await this.memoryRepository.cleanupCurations();
    } catch (error) {
      this.logger.warn(`Unable to remove curation rows of deleted memories: ${error}`);
    }

    await this.reclaimExports();
  }

  // ---------------------------------------------------------------------------------------
  // Private highlight export (FL-62)
  //
  // The export is a durable run row plus one queued job that carries only the row id. The
  // row is the single source of truth, so the Activity page (FL-104) reads the same state
  // the worker writes, a reload loses nothing, and a cancel survives a worker restart.
  // Nothing here is a second job system: the work runs on the existing `BackgroundTask`
  // queue through `@OnJob`, exactly like the other memory jobs above.
  // ---------------------------------------------------------------------------------------

  async createExport(auth: AuthDto, id: string, dto: MemoryExportCreateDto): Promise<MemoryExportResponseDto> {
    await this.requireAccess({ auth, permission: Permission.MemoryRead, ids: [id] });

    const memory = await this.findOrFail(id, await this.readOptions(auth));
    const assets = 'assets' in memory ? memory.assets : [];
    if (assets.length === 0) {
      throw new BadRequestException('Memory has no assets to export');
    }
    if (assets.length > EXPORT_MAX_ASSETS) {
      throw new BadRequestException(`Memory has more than ${EXPORT_MAX_ASSETS} assets`);
    }

    // An export reads originals, which is a stronger right than viewing a memory, so the
    // download permission is rechecked here rather than assumed from memory ownership.
    const assetIds = assets.map(({ id }) => id);
    await this.requireAccess({ auth, permission: Permission.AssetDownload, ids: assetIds });

    // One in-flight export per memory per owner. A second request returns the run already
    // running instead of writing the same archive twice.
    const format = dto.format ?? MemoryExportFormat.Archive;
    const inFlight = (
      await this.memoryRepository.searchExports(auth.user.id, {
        memoryId: id,
        status: [MemoryExportStatus.Pending, MemoryExportStatus.Running, MemoryExportStatus.Cancelling],
      })
    ).find((run) => run.format === format);
    if (inFlight) {
      return mapMemoryExport(await this.currentExport(inFlight));
    }

    if (format === MemoryExportFormat.Highlight) {
      // FL-194: the owner's own order and title, as the player shows them
      const curation = (await this.memoryRepository.getCurations(auth.user.id, [id])).get(id);
      const ordered = applyMemoryAssetOrder(assets, curation?.assetOrder);
      const run = await this.highlights.create(
        auth,
        { id, title: curation?.title || buildExportTitle(memory), assets: ordered },
        dto.highlight,
      );
      return mapMemoryExport(run);
    }

    const run = await this.memoryRepository.createExport({
      ownerId: auth.user.id,
      memoryId: id,
      format,
      status: MemoryExportStatus.Pending,
      title: buildExportTitle(memory),
      // snapshot: what the memory held when the owner asked, so later membership edits
      // cannot change an export that is already under way
      assetIds,
      assetCount: assetIds.length,
    });

    await this.jobRepository.queue({ name: JobName.MemoryExport, data: { id: run.id } });

    return mapMemoryExport(run);
  }

  async getExports(auth: AuthDto, memoryId?: string): Promise<MemoryExportResponseDto[]> {
    const runs = await this.withoutHiddenExports(
      auth,
      await this.memoryRepository.searchExports(auth.user.id, { memoryId }),
    );
    const current = [];
    for (const run of runs) {
      current.push(mapMemoryExport(await this.currentExport(run)));
    }
    return current;
  }

  async getExport(auth: AuthDto, id: string): Promise<MemoryExportResponseDto> {
    return mapMemoryExport(await this.currentExport(await this.findExportOrFail(auth, id)));
  }

  /** FL-194: save a finished highlight video to the owner's library. */
  async saveExportToLibrary(auth: AuthDto, id: string): Promise<MemoryExportResponseDto> {
    const run = (await this.findExportOrFail(auth, id)) as MemoryExport;
    if (run.format !== MemoryExportFormat.Highlight) {
      throw new BadRequestException('Only a highlight video can be saved to the library');
    }
    return mapMemoryExport(await this.highlights.saveToLibrary(auth, run));
  }

  /** A highlight run follows its Studio export; an archive run is its own authority. */
  private currentExport(run: { format: string }): Promise<MemoryExport> {
    return run.format === MemoryExportFormat.Highlight
      ? this.highlights.refresh(run as MemoryExport)
      : Promise.resolve(run as MemoryExport);
  }

  /**
   * Cancels a run. The request is recorded on the row; a run that has not started yet is
   * finished immediately, and a running one stops at its next asset. Cancelling an export
   * that already finished is a no-op that returns its final state, so a double click or a
   * stale Activity page cannot resurrect or corrupt a run.
   */
  async cancelExport(auth: AuthDto, id: string): Promise<MemoryExportResponseDto> {
    const run = await this.findExportOrFail(auth, id);
    if (run.format === MemoryExportFormat.Highlight) {
      return mapMemoryExport(await this.highlights.cancel(auth, run as MemoryExport));
    }
    if (isTerminalExportStatus(run.status as MemoryExportStatus)) {
      return mapMemoryExport(run);
    }

    const requested = await this.memoryRepository.requestExportCancel(id, auth.user.id);
    if (!requested) {
      return mapMemoryExport(await this.findExportOrFail(auth, id));
    }

    if (requested.status === MemoryExportStatus.Pending) {
      const finished = await this.memoryRepository.updateExport(id, {
        status: MemoryExportStatus.Cancelled,
        finishedAt: new Date(),
      });
      return mapMemoryExport(finished ?? requested);
    }

    const marked = await this.memoryRepository.updateExport(id, { status: MemoryExportStatus.Cancelling });
    return mapMemoryExport(marked ?? requested);
  }

  async deleteExport(auth: AuthDto, id: string): Promise<void> {
    const run = await this.findExportOrFail(auth, id);
    if (run.format === MemoryExportFormat.Highlight) {
      return this.highlights.remove(auth, run as MemoryExport);
    }
    if (!isTerminalExportStatus(run.status as MemoryExportStatus)) {
      await this.memoryRepository.requestExportCancel(id, auth.user.id);
    }

    const removed = await this.memoryRepository.deleteExport(id, auth.user.id);
    if (removed?.path) {
      await this.storageRepository.unlink(removed.path);
    }
  }

  /**
   * Streams a finished archive. The run is looked up by owner, so this is the only way the
   * file is reachable: the archive lives outside any served folder and its path is never
   * exposed. An expired run is treated as gone rather than served late.
   */
  async downloadExport(auth: AuthDto, id: string): Promise<ReadStreamResponse> {
    const run = await this.findExportOrFail(auth, id);
    if (run.format === MemoryExportFormat.Highlight) {
      return this.highlights.download(auth, run as MemoryExport);
    }

    if (run.status !== MemoryExportStatus.Ready || !run.path) {
      throw new BadRequestException('Export is not ready');
    }
    if (run.expiresAt && run.expiresAt.getTime() <= Date.now()) {
      throw new NotFoundException('Export has expired');
    }

    const disposition = `attachment; filename*=UTF-8''${encodeURIComponent(run.title || 'memory')}.zip`;
    // FL-721: an export holding encrypted Locked originals is stored encrypted to its owner, so it
    // opens only while their key is loaded (after Lock now, the PIN or passphrase prompt again)
    if (await isLockedPath(run.path)) {
      try {
        const { stream, plaintextLength } = await openLockedRead(run.path, auth.user.id);
        return { stream: stream as Readable, type: 'application/zip', length: plaintextLength, disposition };
      } catch (error) {
        throw error instanceof LockedKeyUnavailableError ? lockedKeyHttpException(error) : error;
      }
    }

    const stream = await this.storageRepository.createReadStream(run.path, 'application/zip');
    return { ...stream, disposition };
  }

  @OnJob({ name: JobName.MemoryExport, queue: QueueName.BackgroundTask })
  async handleMemoryExport({ id }: JobOf<JobName.MemoryExport>): Promise<JobStatus> {
    const claimed = await this.memoryRepository.claimExport(id);
    if (!claimed) {
      // either the row is gone with its memory or owner, or another delivery already owns
      // it; neither is a failure worth retrying
      this.logger.debug(`Memory export ${id} was not claimable`);
      return JobStatus.Skipped;
    }

    if (claimed.cancelRequestedAt) {
      await this.memoryRepository.updateExport(id, {
        status: MemoryExportStatus.Cancelled,
        finishedAt: new Date(),
      });
      return JobStatus.Skipped;
    }

    const assetIds = normalizeAssetIds(claimed.assetIds);
    const target = StorageCore.getNestedPath(StorageFolder.Exports, claimed.ownerId, `${claimed.id}.zip`);
    // written under a partial name and renamed only once the archive is complete, so an
    // interrupted worker can never leave a half-written file that looks downloadable
    const partial = `${target}.partial`;
    // outside the `try` so a failed or deferred run can close the archive and its file
    let zip: ZipDownloadStream | undefined;
    // decrypting inputs of encrypted originals, each holding its file open while it is read
    const lockedInputs: Readable[] = [];
    // FL-721: with encrypted originals the archive is built in the RAM-backed Locked folder and
    // stored encrypted, so their decrypted bytes never reach a disk
    let workDir: string | undefined;

    try {
      this.storageCore.ensureFolders(partial);

      // The worker has no `AuthDto`. Owner scoping is therefore enforced against the row's
      // own `ownerId`: an asset that is neither the owner's nor shared with them, is trashed, or is no longer on the
      // timeline is skipped rather than written into the archive. The owner's Locked items stay
      // in (FL-195 follow-up): only a session that saw them could ask for this export, and the
      // export is hidden from every session that may not see them (`withoutHiddenExports`).
      // FL-829: a shared space's memory holds other members' items; those go in while the owner can still open them.
      const assets = await this.assetRepository.getByIds(assetIds);
      const byId = new Map(assets.map((asset) => [asset.id, asset]));
      const shared = await this.accessRepository.asset.checkAlbumAccess(
        claimed.ownerId,
        new Set(assets.filter(({ ownerId }) => ownerId !== claimed.ownerId).map(({ id }) => id)),
      );

      let sealed = false;
      for (const asset of assets) {
        if (asset.ownerId === claimed.ownerId && (await isLockedPath(asset.originalPath))) {
          sealed = true;
          break;
        }
      }
      // ponytail: the whole archive sits in the Locked folder while it is built, so its tmpfs size
      // (Docker shm_size) caps such an export; a full folder fails the run with the write error
      workDir = sealed ? await makeWorkDir('memory-export', true) : undefined;
      const plain = workDir ? join(workDir, 'export.zip') : partial;

      zip = this.storageRepository.createZipStream();
      const output = this.storageRepository.createWriteStream(plain);
      const finished = pipeline(zip.stream, output);
      // A throw inside the loop below skips `await finished`, which would leave this
      // promise rejected and unobserved. Attaching a handler now prevents an unhandled
      // rejection from taking the worker down; `await finished` still rethrows.
      void finished.catch(() => {});

      const names = new Map<string, number>();
      let processed = 0;
      let cancelled = false;
      let lastPoll = Date.now();

      for (const assetId of assetIds) {
        // Progress and cancellation share one throttled window: writing a row per asset
        // would be thousands of updates for a large memory, and the owner cannot perceive
        // a finer granularity than this anyway.
        if (Date.now() - lastPoll >= EXPORT_CANCEL_POLL_MS) {
          lastPoll = Date.now();
          await this.memoryRepository.updateExport(id, { processedAssets: processed });
          const current = await this.memoryRepository.getExportForJob(id);
          if (!current || current.cancelRequestedAt) {
            cancelled = true;
            break;
          }
        }

        const asset = byId.get(assetId);
        processed++;

        if (
          !asset ||
          (asset.ownerId !== claimed.ownerId && !shared.has(asset.id)) ||
          asset.deletedAt !== null ||
          asset.visibility !== AssetVisibility.Timeline
        ) {
          continue;
        }

        let realpath = asset.originalPath;
        try {
          realpath = await this.storageRepository.realpath(realpath);
        } catch {
          this.logger.warn('Unable to resolve realpath', { originalPath: asset.originalPath });
        }

        // FL-721 (spec §8.1): an encrypted original goes in decrypted (the owner's key)
        const input = await lockedArchiveInput(realpath, claimed.ownerId);
        if (typeof input !== 'string') {
          lockedInputs.push(input);
          if (!workDir) {
            // sealed after the scan above chose an ordinary-disk archive: fail rather than write its
            // decrypted bytes there (the run can be started again and then builds in the Locked folder)
            throw new Error('An item was encrypted while the export ran; start the export again');
          }
          // a decryption error fails the archive (and so this run) instead of going unheard
          input.once('error', (error) => zip?.stream.destroy(error));
        }
        zip.addFile(input, nextArchiveName(names, asset.originalFileName));
      }

      await zip.finalize();
      await finished;

      // a cancel that lands while the last files are being written still discards the
      // archive rather than handing over a download the owner said to stop
      if (!cancelled) {
        const current = await this.memoryRepository.getExportForJob(id);
        // a row that vanished (its memory or its owner was deleted) is treated the same
        // way: throw the archive away rather than leave an unreachable file behind
        cancelled = !current || !!current.cancelRequestedAt;
      }

      if (cancelled) {
        await this.storageRepository.unlink(plain);
        await this.memoryRepository.updateExport(id, {
          status: MemoryExportStatus.Cancelled,
          finishedAt: new Date(),
          processedAssets: processed,
        });
        return JobStatus.Skipped;
      }

      if (workDir) {
        await this.lockedEncryption.encryptForOwner(plain, partial, claimed.ownerId, {
          assetId: claimed.id,
          originalFileName: `${claimed.title || 'memory'}.zip`,
          mime: 'application/zip',
        });
      }
      await this.storageRepository.rename(partial, target);
      const { size } = await this.storageRepository.stat(target);

      await this.memoryRepository.updateExport(id, {
        status: MemoryExportStatus.Ready,
        path: target,
        sizeInBytes: size,
        processedAssets: processed,
        finishedAt: new Date(),
        expiresAt: DateTime.utc().plus({ hours: EXPORT_TTL_HOURS }).toJSDate(),
      });

      return JobStatus.Success;
    } catch (error) {
      // `pipeline` then destroys the output file stream too; `finished.catch` above absorbs the rejection
      zip?.stream.destroy();
      for (const input of lockedInputs) {
        input.destroy();
      }
      // FL-721: the queue defers the job until the owner's Locked key is loaded; the run goes back to
      // pending so the deferred job can claim it again
      if (isLockedKeyUnavailable(error) && queueExecution.getStore()?.dependencyReason === 'locked-key-unavailable') {
        await this.storageRepository.unlink(partial);
        await this.memoryRepository.updateExport(id, { status: MemoryExportStatus.Pending });
        throw error;
      }
      this.logger.error(`Memory export ${id} failed: ${error}`);
      await this.storageRepository.unlink(partial);
      await this.memoryRepository.updateExport(id, {
        status: MemoryExportStatus.Failed,
        error: error instanceof Error ? error.message : String(error),
        finishedAt: new Date(),
      });
      return JobStatus.Failed;
    } finally {
      if (workDir) {
        await this.storageRepository.unlinkDir(workDir, { recursive: true, force: true });
      }
    }
  }

  /**
   * Reclaims expired archives and runs whose worker was lost — the recovery half of the
   * durable model. A run left `running` by a crashed worker is failed rather than left
   * spinning on the Activity page forever, and its partial file is removed.
   */
  private async reclaimExports() {
    const now = new Date();
    const staleBefore = DateTime.fromJSDate(now).minus({ minutes: EXPORT_STALE_MINUTES }).toJSDate();
    const runs = (await this.memoryRepository.getReclaimableExports(now, staleBefore)) ?? [];

    for (const run of runs) {
      await this.removeExportFiles(run);

      if (run.status === MemoryExportStatus.Ready) {
        // the archive is gone, so the run goes with it rather than lingering as a
        // download that would 404
        await this.memoryRepository.deleteExport(run.id, run.ownerId);
        continue;
      }

      await this.memoryRepository.updateExport(run.id, {
        status: run.cancelRequestedAt ? MemoryExportStatus.Cancelled : MemoryExportStatus.Failed,
        path: null,
        error: run.cancelRequestedAt ? null : 'Export was interrupted and did not resume',
        finishedAt: now,
      });
    }

    await this.removeOrphanedExportFiles();
  }

  private async removeExportFiles(run: { id: string; ownerId: string; path: string | null }) {
    if (run.path) {
      await this.storageRepository.unlink(run.path);
    }
    await this.storageRepository.unlink(
      StorageCore.getNestedPath(StorageFolder.Exports, run.ownerId, `${run.id}.zip.partial`),
    );
  }

  /**
   * A run row leaves with its memory (including the 30-day cleanup of unsaved memories) by
   * cascade, which cannot remove the archive on disk. Any archive or partial whose run no
   * longer exists is therefore removed here, so a deleted memory never leaves a private copy.
   * Only the place a memory export is written to counts: other features keep `<uuid>.zip` files of
   * their own elsewhere under the exports folder.
   */
  private async removeOrphanedExportFiles() {
    const files = new Map<string, string[]>();
    const exports = StorageCore.getBaseFolder(StorageFolder.Exports);
    for await (const file of this.storageRepository.walkFiles(exports)) {
      const name = basename(file);
      const match = /^([\da-f-]{36})\.zip(\.partial)?$/i.exec(name);
      const [ownerId] = relative(exports, file).split(sep);
      if (!match || file !== StorageCore.getNestedPath(StorageFolder.Exports, ownerId, name)) {
        continue;
      }
      const id = match[1].toLowerCase();
      files.set(id, [...(files.get(id) ?? []), file]);
    }
    if (files.size === 0) {
      return;
    }

    const existing = await this.memoryRepository.getExistingExportIds(files.keys().toArray());
    for (const [id, paths] of files) {
      if (existing.has(id)) {
        continue;
      }
      for (const path of paths) {
        await this.storageRepository.unlink(path);
      }
    }
  }

  private async findExportOrFail(auth: AuthDto, id: string) {
    const run = await findRecordOrFail(() => this.memoryRepository.getExport(id, auth.user.id), 'MemoryExport');
    const [visible] = await this.withoutHiddenExports(auth, [run]);
    if (!visible) {
      throw new NotFoundException('MemoryExport not found');
    }
    return visible;
  }

  /**
   * FL-195 follow-up: an export made while the session was unlocked carries what its memory held,
   * Locked items included. Like its memory, it is hidden entirely — listing, progress, download and
   * every change — from a session that may not see one of those items, decided as the items stand
   * now, so a lock added after the export was made hides it too.
   */
  private async withoutHiddenExports<T extends { assetIds: unknown }>(auth: AuthDto, runs: T[]): Promise<T[]> {
    const ids = [...new Set(runs.flatMap((run) => normalizeAssetIds(run.assetIds)))];
    if (ids.length === 0) {
      return runs;
    }
    const hidden = await this.memoryRepository.getHiddenItemIds(ids, getHiddenContentQueryOptions(auth));
    return hidden.size === 0
      ? runs
      : runs.filter((run) => normalizeAssetIds(run.assetIds).every((id) => !hidden.has(id)));
  }

  async search(auth: AuthDto, dto: MemorySearchDto): Promise<MemoryResponseDto[]> {
    const curation = await this.curationFilter(auth.user.id, dto);
    if (!curation) {
      return [];
    }

    const queryOptions = { ...this.nsfwOptions(auth), ...curation };
    const found = await this.memoryRepository.search(auth.user.id, dto, queryOptions);
    const refreshed = await this.withCurrentSubjects(auth, found as Memory[]);
    const nonEmpty = refreshed.filter((item) => item.assets && item.assets.length > 0);
    const curationMap = await this.memoryRepository.getCurations(
      auth.user.id,
      nonEmpty.map((item) => item.id),
    );

    const memories = nonEmpty.map((item) => this.mapMemory(item, auth, curationMap.get(item.id), { slim: dto.slim }));
    await this.markHiddenByRules(auth, memories);
    return memories;
  }

  /** FL-2513, FL-2517: mark photos a link or share may not carry (`hiddenByRules`) and partner Locked copies (`partnerLocked`). */
  private async markHiddenByRules(auth: AuthDto, memories: MemoryResponseDto[]) {
    const assets = memories.flatMap(({ assets }) => assets);
    await markHiddenByRules(auth, assets, (ids, options) =>
      this.assetRepository.getHiddenContentAssetIds(ids, options),
    );
    await markPartnerLocked(auth, assets, (ids, ownerId) =>
      this.partnerOriginRepository.getPartnerCopyAssetIds(ids, ownerId),
    );
  }

  async statistics(auth: AuthDto, dto: MemorySearchDto) {
    const curation = await this.curationFilter(auth.user.id, dto);
    if (!curation) {
      return { total: 0 };
    }
    const options = { ...this.nsfwOptions(auth), ...curation };
    const counted = await this.memoryRepository.statistics(auth.user.id, dto, options);
    // FL-58, FL-57: a pet story, birthday or recap whose pet or person is gone, hidden or suppressed
    // while locked does not exist here, as in search and get, so it is not counted either
    let excluded = 0;
    const subjectTypes = SUBJECT_MEMORY_TYPES.filter((type) => dto.type === undefined || dto.type === type);
    if (counted.total > 0 && subjectTypes.length > 0) {
      const named = (await this.memoryRepository.getSubjectMemories(
        auth.user.id,
        { ...dto, type: undefined, size: undefined, page: undefined },
        subjectTypes,
        options,
      )) as unknown as Memory[];
      if (named.length > 0) {
        excluded = named.length - (await this.withCurrentSubjects(auth, named)).length;
      }
    }
    const total = Math.max(0, counted.total - excluded);
    return total === 0 && (await this.isPreparing(auth.user.id)) ? { total, preparing: true } : { ...counted, total };
  }

  /**
   * FL-1408 (M8): the day after a first import. The owner has photos and no memory of any kind, and
   * the overnight run has not happened since their first photo arrived, so "nothing yet" would be
   * wrong: the first memories are a night away.
   */
  private async isPreparing(ownerId: string): Promise<boolean> {
    if (await this.memoryRepository.hasAny(ownerId)) {
      return false;
    }
    const first = await this.memoryRepository.getFirstAssetCreatedAt(ownerId);
    if (!first) {
      return false;
    }
    const { nightlyTasks } = await this.getConfig({ withCache: true });
    if (!nightlyTasks.databaseCleanup || !nightlyTasks.generateMemories) {
      return false;
    }
    const state = await this.systemMetadataRepository.get(SystemMetadataKey.MemoriesState);
    if (!state?.lastOnThisDayDate) {
      return true;
    }
    const cutoffMillis = DateTime.fromISO(state.lastOnThisDayDate).minus({ days: ON_THIS_DAY_WINDOW_DAYS }).toMillis();
    return first.getTime() >= cutoffMillis;
  }

  /**
   * FL-62: what the owner's own curation leaves out of a search — the memories they hid (or, for
   * the hidden list, everything else) and their "show less" rules. A search for one memory by id
   * returns it whatever its state, so a hidden memory can still be opened and restored. Returns
   * null when nothing can match.
   */
  private async curationFilter(ownerId: string, dto: MemorySearchDto): Promise<MemoryCurationFilter | null> {
    const [hiddenIds, rules] = await Promise.all([
      this.memoryRepository.getHiddenMemoryIds(ownerId),
      this.memoryRepository.getShowLess(ownerId),
    ]);
    const valuesOf = (kind: MemoryShowLessKind) => rules.filter((rule) => rule.kind === kind).map(({ value }) => value);
    const people = valuesOf(MemoryShowLessKind.Person);
    const pets = valuesOf(MemoryShowLessKind.Pet);
    const filter: MemoryCurationFilter = {
      excludeTypes: valuesOf(MemoryShowLessKind.Type),
      excludeDates: valuesOf(MemoryShowLessKind.Date),
      excludeSubjectIds: [...people, ...pets],
      excludePersonIds: people,
      excludePetIds: pets,
    };
    if (dto.id) {
      // one memory by id, whatever its state, but never with the photos the owner asked to see less of
      return { excludePersonIds: people, excludePetIds: pets };
    }
    if (dto.isHidden) {
      return hiddenIds.length > 0 ? { ...filter, onlyIds: hiddenIds } : null;
    }
    return { ...filter, excludeIds: hiddenIds };
  }

  async get(auth: AuthDto, id: string): Promise<MemoryResponseDto> {
    await this.requireAccess({ auth, permission: Permission.MemoryRead, ids: [id] });
    const record = await this.findOrFail(id, await this.readOptions(auth));
    const [resolved] = await this.withCurrentSubjects(auth, [record as Memory]);
    if (!resolved) {
      throw new NotFoundException('Memory not found');
    }
    const curationMap = await this.memoryRepository.getCurations(auth.user.id, [id]);
    const memory = this.mapMemory(resolved, auth, curationMap.get(id));
    await this.markHiddenByRules(auth, [memory]);
    return memory;
  }

  /** FL-2488: the places a memory went through, in order. Only the items `get` shows this session count. */
  async getStops(auth: AuthDto, id: string): Promise<MemoryStopResponseDto[]> {
    const { assets } = await this.get(auth, id);
    const photos = await this.memoryRepository.getTripPhotos(assets.map((asset) => asset.id));
    const stops = groupTripStops(photos.filter(({ latitude, longitude }) => latitude !== 0 || longitude !== 0));
    const mean = (values: number[]) => values.reduce((sum, value) => sum + value, 0) / values.length;
    return this.localizeMarkerPlaces(
      auth,
      stops.map((stop) => {
        const [cover] = stop.toSorted((a, b) => (b.score ?? 0) - (a.score ?? 0));
        const { city, state, country } = cover;
        // a stop either side of 180° averages on the near side of its first photo
        const [{ longitude: first }] = stop;
        const longitude = mean(stop.map((photo) => ((photo.longitude - first + 540) % 360) - 180)) + first;
        return {
          id: cover.id,
          city,
          state,
          country,
          latitude: mean(stop.map((photo) => photo.latitude)),
          longitude: ((longitude + 540) % 360) - 180,
          startAt: new Date(stop[0].localDateTime).toISOString(),
          endAt: new Date(stop.at(-1)!.localDateTime).toISOString(),
          assetIds: stop.map((photo) => photo.id),
        };
      }),
    );
  }

  /** FL-880: whether the Mother's Day and Father's Day setting has anyone to work from. */
  async getOccasionsStatus(auth: AuthDto): Promise<MemoryOccasionsStatusDto> {
    const edges = await this.personRepository.getRelationships(auth.user.id);
    return { hasParent: edges.some(({ kind, parentRole }) => kind === 'parent' && parentRole !== 'parent') };
  }

  /** FL-62: the owner's "show less" rules, with the name of each person and pet they name. */
  async getShowLess(auth: AuthDto): Promise<MemoryShowLessResponseDto[]> {
    const rules = await this.memoryRepository.getShowLess(auth.user.id);
    const idsOf = (kind: MemoryShowLessKind) => rules.filter((rule) => rule.kind === kind).map(({ value }) => value);
    const [people, pets] = await Promise.all([
      this.memoryRepository.getOwnSubjectNames(auth.user.id, 'person', idsOf(MemoryShowLessKind.Person)),
      this.memoryRepository.getOwnSubjectNames(auth.user.id, 'pet', idsOf(MemoryShowLessKind.Pet)),
    ]);
    // A person or pet suppressed in a locked session answers as if it did not exist: no name.
    const nameOf = (kind: string, value: string) => {
      if (kind === MemoryShowLessKind.Person) {
        return isSuppressedWhileLocked(auth, 'person', value) ? undefined : people.get(value);
      }
      if (kind === MemoryShowLessKind.Pet) {
        return isSuppressedWhileLocked(auth, 'pet', value) ? undefined : pets.get(value);
      }
    };
    return rules.map(({ kind, value, createdAt }) => ({
      kind: kind as MemoryShowLessKind,
      value,
      name: nameOf(kind, value) ?? null,
      createdAt,
    }));
  }

  /**
   * FL-62: "show less" of one of the owner's people or pets, a calendar date or a kind of memory.
   * A person or pet must be the owner's own; memories already made for it disappear at once and
   * none are generated for it any more.
   */
  async addShowLess(auth: AuthDto, dto: MemoryShowLessDto): Promise<MemoryShowLessResponseDto[]> {
    const value = await this.validateShowLess(auth, dto);
    await this.memoryRepository.addShowLess(auth.user.id, dto.kind, value);
    return this.getShowLess(auth);
  }

  async removeShowLess(auth: AuthDto, dto: MemoryShowLessDto): Promise<MemoryShowLessResponseDto[]> {
    await this.memoryRepository.removeShowLess(auth.user.id, dto.kind, dto.value.trim());
    return this.getShowLess(auth);
  }

  private async validateShowLess(auth: AuthDto, { kind, value }: MemoryShowLessDto): Promise<string> {
    switch (kind) {
      case MemoryShowLessKind.Type: {
        if (!Object.values(MemoryType).includes(value as MemoryType)) {
          throw new BadRequestException('Unknown memory type');
        }
        return value;
      }
      case MemoryShowLessKind.Date: {
        const day = DateTime.fromFormat(`2024-${value}`, 'yyyy-MM-dd', { zone: 'utc' });
        if (!/^\d{2}-\d{2}$/.test(value) || !day.isValid) {
          throw new BadRequestException("A date must be written as 'MM-dd'");
        }
        return value;
      }
      case MemoryShowLessKind.Person:
      case MemoryShowLessKind.Pet: {
        const subject = kind === MemoryShowLessKind.Person ? 'person' : 'pet';
        const names = isSuppressedWhileLocked(auth, subject, value)
          ? new Map<string, string>()
          : await this.memoryRepository.getOwnSubjectNames(auth.user.id, subject, [value]);
        if (!names.has(value)) {
          throw new BadRequestException(subject === 'person' ? 'Not one of your people' : 'Not one of your pets');
        }
        return value;
      }
    }
  }

  async create(auth: AuthDto, dto: MemoryCreateDto): Promise<MemoryResponseDto> {
    const requestedIds = dto.assetIds ?? [];
    const permittedAssetIds = await this.checkAccess({
      auth,
      permission: Permission.AssetUpdate,
      ids: requestedIds,
    });

    const inserted = await this.memoryRepository.create(
      {
        ownerId: auth.user.id,
        type: dto.type,
        data: dto.data,
        isSaved: dto.isSaved,
        memoryAt: dto.memoryAt,
        showAt: dto.showAt,
        hideAt: dto.hideAt,
        seenAt: dto.seenAt,
      },
      permittedAssetIds,
    );

    const viewOptions = await this.readOptions(auth);
    const hydrated = (await this.findOrFail(inserted.id, viewOptions)) as Memory;
    return this.mapMemory(hydrated, auth);
  }

  async update(auth: AuthDto, id: string, dto: MemoryUpdateDto): Promise<MemoryResponseDto> {
    await this.requireAccess({ auth, permission: Permission.MemoryUpdate, ids: [id] });

    const viewOptions = await this.readOptions(auth);
    const existing = (await this.findOrFail(id, viewOptions)) as Memory;
    const [visible] = await this.withCurrentSubjects(auth, [existing]);
    if (!visible) {
      throw new NotFoundException('Memory not found');
    }

    const hasCurationUpdate = dto.isHidden !== undefined || dto.title !== undefined || dto.assetOrder !== undefined;
    if (hasCurationUpdate) {
      let validatedOrder: string[] | undefined;
      if (dto.assetOrder !== undefined) {
        const distinctOrder = [...new Set(dto.assetOrder)];
        const memberAssetIds = await this.memoryRepository.getAssetIds(id, distinctOrder);
        validatedOrder = [...memberAssetIds].toSorted(
          (left, right) => dto.assetOrder!.indexOf(left) - dto.assetOrder!.indexOf(right),
        );
      }

      await this.memoryRepository.setCuration(auth.user.id, id, {
        hidden: dto.isHidden,
        title: dto.title,
        assetOrder: validatedOrder,
      });
    }

    const columnPatch = omitBy(
      {
        isSaved: dto.isSaved,
        memoryAt: dto.memoryAt,
        seenAt: dto.seenAt,
      },
      isUndefined,
    );

    let updated: Memory;
    if (Object.keys(columnPatch).length > 0) {
      updated = (
        viewOptions
          ? await this.memoryRepository.update(id, columnPatch, viewOptions)
          : await this.memoryRepository.update(id, columnPatch)
      ) as Memory;
    } else {
      updated = (await this.findOrFail(id, viewOptions)) as Memory;
    }

    const curationMap = await this.memoryRepository.getCurations(auth.user.id, [id]);
    const [refreshed] = await this.withCurrentSubjects(auth, [updated]);
    return this.mapMemory(refreshed ?? updated, auth, curationMap.get(id));
  }

  async remove(auth: AuthDto, id: string): Promise<void> {
    await this.requireAccess({ auth, permission: Permission.MemoryDelete, ids: [id] });

    const exportRuns = await this.memoryRepository.searchExports(auth.user.id, { memoryId: id });
    let hasHighlightExport = false;
    for (const run of exportRuns) {
      if (run.format === MemoryExportFormat.Highlight) {
        hasHighlightExport = true;
      } else {
        await this.removeExportFiles(run);
      }
    }

    if (hasHighlightExport) {
      await this.highlights.removeForMemory(auth.user.id, id);
    }

    await this.memoryRepository.delete(id);
  }

  async addAssets(auth: AuthDto, id: string, dto: BulkIdsDto): Promise<BulkIdResponseDto[]> {
    await this.requireAccess({ auth, permission: Permission.MemoryRead, ids: [id] });

    const outcomes = await addAssetsBulk(
      auth,
      { access: this.accessRepository, bulk: this.memoryRepository },
      {
        parentId: id,
        assetIds: dto.ids,
        permission: Permission.AssetUpdate,
      },
    );

    if (outcomes.some((entry) => entry.success)) {
      await this.memoryRepository.update(id, { updatedAt: new Date() });
    }

    return outcomes;
  }

  async removeAssets(auth: AuthDto, id: string, dto: BulkIdsDto): Promise<BulkIdResponseDto[]> {
    await this.requireAccess({ auth, permission: Permission.MemoryUpdate, ids: [id] });

    const outcomes = await removeAssetsBulk(
      auth,
      { access: this.accessRepository, bulk: this.memoryRepository },
      {
        parentId: id,
        assetIds: dto.ids,
        canAlwaysRemove: Permission.MemoryDelete,
      },
    );

    if (outcomes.some((entry) => entry.success)) {
      await this.memoryRepository.update(id, { id, updatedAt: new Date() });
    }

    return outcomes;
  }

  /**
   * FL-62: what a read of one memory may show this viewer: the hidden-content filter and, whatever the
   * memory's own state, never the photos of a person or pet the owner asked to see less of.
   */
  private async readOptions(auth: AuthDto): Promise<(HiddenContentQueryOptions & MemoryCurationFilter) | undefined> {
    const rules = await this.memoryRepository.getShowLess(auth.user.id);
    const valuesOf = (kind: MemoryShowLessKind) => rules.filter((rule) => rule.kind === kind).map(({ value }) => value);
    const people = valuesOf(MemoryShowLessKind.Person);
    const pets = valuesOf(MemoryShowLessKind.Pet);
    const nsfw = this.nsfwOptions(auth);
    if (!nsfw && people.length === 0 && pets.length === 0) {
      return undefined;
    }
    return { ...nsfw, excludePersonIds: people, excludePetIds: pets };
  }

  private findOrFail(id: string, options?: HiddenContentQueryOptions & MemoryCurationFilter) {
    return findRecordOrFail(
      () => (options ? this.memoryRepository.get(id, options) : this.memoryRepository.get(id)),
      'Memory',
    );
  }

  private nsfwOptions(auth: AuthDto) {
    const hidden = getHiddenContentQueryOptions(auth);
    return Object.keys(hidden).length > 0 ? hidden : undefined;
  }
}
