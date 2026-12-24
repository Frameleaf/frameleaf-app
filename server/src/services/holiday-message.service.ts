import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import { basename } from 'node:path';

import type { AuthDto } from 'src/dtos/auth.dto.js';
import type { ArgOf } from 'src/repositories/event.repository.js';
import type { JobOf, UserMetadata, UserMetadataItem } from 'src/types.js';
import { OnEvent, OnJob } from 'src/decorators.js';
import {
  HolidayMessageQueryDto,
  HolidayMessageResponseDto,
  HolidayMessageUpdateDto,
  HolidayPhotoChangeDto,
  HolidayPhotoDto,
} from 'src/dtos/holiday-message.dto.js';
import {
  AssetFileType,
  CacheControl,
  Colorspace,
  CronJob,
  FrameleafWorker,
  JobName,
  JobStatus,
  MemoryShowLessKind,
  QueueName,
  UserMetadataKey,
} from 'src/enum.js';
import { BaseService } from 'src/services/base.service.js';
import { FileDownloadResponse } from 'src/utils/file.js';
import {
  HOLIDAY_LINES,
  HOLIDAY_LINE_PLACES,
  HOLIDAY_PHOTO_COUNT,
  HOLIDAY_PHOTO_MINIMUM,
  type HolidayExclusions,
  type HolidayLine,
  type HolidayPhoto,
  type HolidayShow,
  type ShownPhoto,
  holidayFolder,
  holidayPhotoPath,
  holidaySeason,
  pickHolidayPhotos,
} from 'src/utils/holiday-photos.js';
import { mimeTypes } from 'src/utils/mime-types.js';
import { handlePromiseError, isSmartSearchEnabled } from 'src/utils/misc.js';
import { getPreferences } from 'src/utils/preferences.js';
import { calibrateVisualThreshold } from 'src/utils/tidy-up-thresholds.js';

/** How sure the visual search model has to be that a photo shows a line: Tidy up's "Fewer, surer". */
const SURE = 0.28;
/** The machine learning service may still be starting when the server is ready: ask this often, this far apart. */
const MODEL_TRIES = 8;
const MODEL_WAIT_MS = 15_000;
/** The largest photo in the show, and in the video saved from it, is drawn about 1500 pixels long. */
const PHOTO_EDGE = 1920;
/** Photos enhanced at the same time. */
const AT_ONCE = 3;
const LINES = Object.entries(HOLIDAY_LINES) as [HolidayLine, (typeof HOLIDAY_LINES)[HolidayLine]][];

type HiddenContent = { hiddenContent: AuthDto['suppressedContent'] };

/** The lines as embeddings of one model, encoded once and kept in memory. */
const encoded = new Map<string, Promise<string[]>>();

const toPhoto = ({ id, x, y }: HolidayPhoto): ShownPhoto => ({ id, x: x ?? 0.5, y: y ?? 0.4 });
const isFinished = (show: HolidayShow | undefined, season: number) => show?.season === season && !show.unfinished;
const valueOf = <T extends UserMetadataKey>(metadata: UserMetadataItem[], key: T) =>
  metadata.find((item) => item.key === key)?.value as UserMetadata[T] | undefined;

/**
 * FL-2415: the holiday message over the library. It plays once a holiday for each account, whichever
 * device it is seen on, and again only for someone who asked or opened the link that replays it. The client
 * knows the viewer's own date, so it decides whether it is the season and only then asks.
 *
 * Its photos are chosen and enhanced ahead: as soon as the server starts, once a season, and never played before
 * they are ready. A season begins on December 15; an administrator can prepare it again from Jobs.
 */
@Injectable()
export class HolidayMessageService extends BaseService {
  /** One wait for the visual search model, shared by every account. */
  private modelReady?: Promise<void>;

  @OnEvent({ name: 'AppBootstrap', workers: [FrameleafWorker.Microservices] })
  onBootstrap() {
    this.cronRepository.create({
      name: CronJob.HolidayMessage,
      expression: '0 0 15 12 *',
      onTick: () => handlePromiseError(this.queueMissing(), this.logger),
    });
    handlePromiseError(this.queueMissing(), this.logger);
  }

  @OnEvent({ name: 'AssetDelete' })
  async onAssetDelete({ assetId, userId }: ArgOf<'AssetDelete'>) {
    await this.storageRepository.unlinkDir(holidayPhotoPath(userId, assetId), { force: true });
  }

  /** Queues the preparation, unless every account has this season's. */
  private async queueMissing() {
    const users = await this.usersToPrepare();
    if (users.length > 0) {
      await this.jobRepository.queue({ name: JobName.HolidayMessagePrepare, data: {} });
    }
  }

  private async usersToPrepare(force = false) {
    const users = await this.userRepository.getList({ withDeleted: false });
    const season = holidaySeason();
    return users.filter(({ metadata }) => force || !isFinished(valueOf(metadata, UserMetadataKey.HolidayShow), season));
  }

  @OnJob({ name: JobName.HolidayMessagePrepare, queue: QueueName.BackgroundTask })
  async handlePrepare({ id, force }: JobOf<JobName.HolidayMessagePrepare>): Promise<JobStatus> {
    if (id) {
      return this.prepare(id, force);
    }
    const users = await this.usersToPrepare(force);
    if (users.length === 0) {
      return JobStatus.Skipped;
    }
    await this.jobRepository.queueAll(
      users.map((user) => ({ name: JobName.HolidayMessagePrepare as const, data: { id: user.id, force } })),
    );
    return JobStatus.Success;
  }

  async get(auth: AuthDto, { year, replay }: HolidayMessageQueryDto): Promise<HolidayMessageResponseDto> {
    const metadata = await this.userRepository.getMetadata(auth.user.id);
    const record = valueOf(metadata, UserMetadataKey.HolidayMessage);
    const seen = record?.year === year;
    const playAgain = seen && record.playAgain;
    const quiet = { show: false, preparing: false, version: 0, playAgain, photos: [], lines: {} };
    if (seen && !playAgain && !replay) {
      return quiet;
    }
    const show = valueOf(metadata, UserMetadataKey.HolidayShow);
    if (!show || !(await this.isReady(auth.user.id, show))) {
      // A new account, or files that went missing. Someone is waiting now.
      await this.jobRepository.queue({
        name: JobName.HolidayMessagePrepare,
        data: { id: auth.user.id },
      });
      return { ...quiet, preparing: true };
    }

    const places = await this.stillShown(auth, show);
    const photos = show.photos.map((_, index) => places.get(String(index))).filter((photo) => photo !== undefined);
    return {
      show: true,
      preparing: false,
      version: show.version,
      playAgain,
      photos: photos.length < HOLIDAY_PHOTO_MINIMUM ? [] : photos,
      lines: Object.fromEntries(HOLIDAY_LINE_PLACES.map((line) => [line, places.get(line)])),
    };
  }

  /** Shows another photo in one place. The one chosen for the owner stays behind it, for if theirs can't be shown. */
  async changePhoto(auth: AuthDto, { place, assetId }: HolidayPhotoChangeDto): Promise<HolidayPhotoDto> {
    const ownerId = auth.user.id;
    const read = async () => {
      const show = valueOf(await this.userRepository.getMetadata(ownerId), UserMetadataKey.HolidayShow);
      // A line always has a place; a number only when there is a photo to change.
      const exists = !/^\d/.test(place) || !!show?.photos[Number(place)];
      if (show?.season !== holidaySeason() || !exists) {
        throw new BadRequestException('There is no such photo to change');
      }
      return show;
    };
    const find = async () => {
      const [found] = await this.memoryRepository.getHolidayPicks(ownerId, this.hiddenFor(auth), [assetId]);
      return found;
    };
    await read();
    if (!(await find()) || !(await this.enhance(ownerId, assetId))) {
      throw new BadRequestException('This photo cannot be used');
    }
    // Locked, hidden or deleted while its copy was made.
    const found = await find();
    if (!found) {
      await this.storageRepository.unlinkDir(holidayPhotoPath(ownerId, assetId), { force: true });
      throw new BadRequestException('This photo cannot be used');
    }
    const photo = toPhoto(found);
    // Read again: enhancing takes a moment, and another photo may have been changed meanwhile.
    const show = await read();
    await this.userRepository.upsertMetadata(ownerId, {
      key: UserMetadataKey.HolidayShow,
      value: { ...show, picks: { ...show.picks, [place]: photo } },
    });
    return { ...photo, place };
  }

  async getPhoto(auth: AuthDto, id: string): Promise<FileDownloadResponse> {
    const show = valueOf(await this.userRepository.getMetadata(auth.user.id), UserMetadataKey.HolidayShow);
    const places = show ? await this.stillShown(auth, show) : new Map<string, HolidayPhotoDto>();
    if (!places.values().some((photo) => photo.id === id)) {
      throw new NotFoundException('Photo not found');
    }
    return new FileDownloadResponse({
      path: holidayPhotoPath(auth.user.id, id),
      contentType: 'image/jpeg',
      cacheControl: CacheControl.PrivateWithCache,
    });
  }

  async update(auth: AuthDto, { year, playAgain }: HolidayMessageUpdateDto): Promise<void> {
    await this.userRepository.upsertMetadata(auth.user.id, {
      key: UserMetadataKey.HolidayMessage,
      value: { year, playAgain },
    });
  }

  private async isReady(ownerId: string, { season, photos }: HolidayShow) {
    if (season !== holidaySeason()) {
      return false;
    }
    const files = await Promise.all(
      photos.map(({ id }) => this.storageRepository.checkFileExists(holidayPhotoPath(ownerId, id))),
    );
    // Photos deleted or Locked since then lose their copy; a restored server has none at all.
    return photos.length === 0 || files.some(Boolean);
  }

  private hiddenFor(auth: AuthDto): HiddenContent {
    return { hiddenContent: auth.suppressedContent };
  }

  /**
   * The photo to show in each place: the owner's own choice, or else the one chosen for them. Never Locked or hidden
   * photos, even while the viewer has Locked open: others may be watching.
   */
  private async stillShown(auth: AuthDto, show: HolidayShow): Promise<Map<string, HolidayPhotoDto>> {
    const picks = show.picks ?? {};
    const chosen: Partial<Record<string, ShownPhoto>> = {
      ...Object.fromEntries(show.photos.entries()),
      ...show.lines,
    };
    const idsOf = (photos: Partial<Record<string, ShownPhoto>>) =>
      Object.values(photos).flatMap((photo) => (photo ? [photo.id] : []));
    const exclude = await this.getExclusions(auth.user.id);
    const [shown, picked] = await Promise.all([
      this.memoryRepository.getHolidayShown(auth.user.id, this.hiddenFor(auth), exclude, idsOf(chosen)),
      this.allowedPicks(auth.user.id, this.hiddenFor(auth), idsOf(picks)),
    ]);
    const places = new Map<string, HolidayPhotoDto>();
    const numbers = Array.from(show.photos, (_, index) => String(index));
    for (const place of [...numbers, ...HOLIDAY_LINE_PLACES]) {
      const [pick, own] = [picks[place], chosen[place]];
      if (pick && picked.has(pick.id)) {
        places.set(place, { ...pick, place });
      } else if (own && shown.has(own.id)) {
        places.set(place, { ...own, place });
      }
    }
    return places;
  }

  private async allowedPicks(ownerId: string, hidden: HiddenContent, ids: string[]): Promise<Set<string>> {
    const found = ids.length > 0 ? await this.memoryRepository.getHolidayPicks(ownerId, hidden, ids) : [];
    return new Set(found.map(({ id }) => id));
  }

  private async getExclusions(ownerId: string): Promise<HolidayExclusions> {
    const rules = await this.memoryRepository.getShowLess(ownerId);
    const valuesOf = (kind: MemoryShowLessKind) => rules.filter((rule) => rule.kind === kind).map(({ value }) => value);
    return {
      personIds: valuesOf(MemoryShowLessKind.Person),
      petIds: valuesOf(MemoryShowLessKind.Pet),
      dates: valuesOf(MemoryShowLessKind.Date),
    };
  }

  private async prepare(ownerId: string, force?: boolean): Promise<JobStatus> {
    const metadata = await this.userRepository.getMetadata(ownerId);
    const season = holidaySeason();
    const before = valueOf(metadata, UserMetadataKey.HolidayShow);
    if (!force && before && isFinished(before, season) && (await this.isReady(ownerId, before))) {
      return JobStatus.Skipped;
    }
    const { tagIds, personIds, petIds, scope } = getPreferences(metadata).privacy.suppression;
    const hidden = { hiddenContent: { userId: ownerId, includeNsfw: false, tagIds, personIds, petIds, scope } };
    const exclude = await this.getExclusions(ownerId);
    await (this.modelReady ??= this.waitForModel());
    let unfinished = false;
    const [chosen, found] = await Promise.all([
      this.choose(ownerId, hidden, exclude),
      this.findLines(ownerId, hidden, exclude).catch((error: unknown) => {
        this.logger.warn(`The holiday message goes without photos for its lines: ${error}`);
        unfinished = true;
        return {};
      }),
    ]);

    // What the owner chose this season stays, whoever asked for a new preparation.
    const picksOf = (show?: HolidayShow) =>
      Object.entries((show?.season === season && show.picks) || {}).flatMap(([place, photo]) =>
        photo ? [[place, photo] as const] : [],
      );
    const picked = picksOf(before).map(([, { id }]) => id);
    const wanted = new Set([...[...chosen, ...Object.values(found)].map(({ id }) => id), ...picked]);
    const enhanced = new Set<string>();
    const left = [...wanted];
    const work = async () => {
      for (let id = left.shift(); id; id = left.shift()) {
        if (await this.enhance(ownerId, id)) {
          enhanced.add(id);
        }
      }
    };
    await Promise.all(Array.from({ length: AT_ONCE }, work));

    // Locked, hidden or deleted while its copy was made.
    const kept = await this.memoryRepository.getHolidayShown(ownerId, hidden, exclude, [...enhanced]);
    const photos = chosen.filter(({ id }) => kept.has(id)).map((photo) => toPhoto(photo));
    // Including any photo changed while this ran, which made its own copy.
    const latest = picksOf(valueOf(await this.userRepository.getMetadata(ownerId), UserMetadataKey.HolidayShow));
    const allowed = await this.allowedPicks(
      ownerId,
      hidden,
      latest.map(([, { id }]) => id),
    );
    const picks = latest.filter(([, { id }]) => allowed.has(id) && (enhanced.has(id) || !wanted.has(id)));
    await this.userRepository.upsertMetadata(ownerId, {
      key: UserMetadataKey.HolidayShow,
      value: {
        season,
        version: Date.now(),
        photos: photos.length < HOLIDAY_PHOTO_MINIMUM ? [] : photos,
        lines: Object.fromEntries(Object.entries(found).filter(([, { id }]) => kept.has(id))),
        ...(picks.length > 0 && { picks: Object.fromEntries(picks) }),
        unfinished,
      },
    });
    await this.removeOthers(ownerId, new Set([...kept, ...picks.map(([, { id }]) => id)]));
    return JobStatus.Success;
  }

  /** Writes the photo's enhanced copy, from the best picture of it that can be read. */
  private async enhance(ownerId: string, id: string): Promise<boolean> {
    const asset = await this.assetJobRepository.getForGenerateThumbnailJob(id);
    if (!asset) {
      return false;
    }
    const fileOf = (type: AssetFileType, isEdited: boolean) =>
      asset.files.find((file) => file.type === type && file.isEdited === isEdited)?.path;
    const isEdited = asset.files.some((file) => file.isEdited);
    const sources = [
      fileOf(AssetFileType.FullSize, isEdited),
      // The original has none of the owner's edits, and a RAW file is not a picture yet.
      isEdited || mimeTypes.isRaw(asset.originalPath) ? undefined : asset.originalPath,
      fileOf(AssetFileType.Preview, isEdited),
    ].filter((path) => path !== undefined);

    const output = holidayPhotoPath(ownerId, id);
    this.storageCore.ensureFolders(output);
    for (const source of sources) {
      try {
        const { data, info } = await this.mediaRepository.decodeImage(source, {
          colorspace: Colorspace.Srgb,
          processInvalidImages: false,
          fit: 'inside',
          size: PHOTO_EDGE,
        });
        await this.mediaRepository.renderShowPhoto(data, info, `${output}.partial`);
        await this.storageRepository.rename(`${output}.partial`, output);
        return true;
      } catch (error) {
        this.logger.debug(`Could not prepare photo ${id} from ${source}: ${error}`);
      }
    }
    return false;
  }

  /** Copies of an earlier season, and any left by a preparation that was cut short. */
  private async removeOthers(ownerId: string, kept: Set<string>) {
    const folder = holidayFolder(ownerId);
    if (!(await this.storageRepository.checkFileExists(folder))) {
      return;
    }
    const names = await this.storageRepository.readdir(folder);
    const paths = new Set([...kept].map((id) => basename(holidayPhotoPath(ownerId, id))));
    for (const name of names) {
      if (!paths.has(name)) {
        await this.storageRepository.unlinkDir(`${folder}/${name}`, { force: true });
      }
    }
  }

  private async choose(ownerId: string, hidden: HiddenContent, exclude: HolidayExclusions) {
    const candidates = await this.memoryRepository.getHolidayCandidates(ownerId, hidden, exclude, 'holidays');
    const chosen = pickHolidayPhotos(candidates);
    if (chosen.length >= HOLIDAY_PHOTO_COUNT) {
      return chosen;
    }
    const lately = await this.memoryRepository.getHolidayCandidates(ownerId, hidden, exclude, 'past-year');
    return pickHolidayPhotos([...candidates, ...lately]);
  }

  private async findLines(ownerId: string, hidden: HiddenContent, exclude: HolidayExclusions) {
    const lines: HolidayShow['lines'] = {};
    const { machineLearning } = await this.getConfig({ withCache: true });
    if (!isSmartSearchEnabled(machineLearning)) {
      return lines;
    }
    const { modelName } = machineLearning.clip;
    const embeddings = await this.encodeLines(modelName);
    const maxDistance = 1 - calibrateVisualThreshold(SURE, modelName);
    const used = new Set<string>();
    for (const [index, [line, { leastMerit }]] of LINES.entries()) {
      const matches = await this.memoryRepository.getHolidayMatches(ownerId, hidden, exclude, {
        embedding: embeddings[index],
        maxDistance,
        leastMerit,
      });
      const match = matches.find(({ id }) => !used.has(id));
      if (match) {
        used.add(match.id);
        lines[line] = toPhoto(match);
      }
    }
    return lines;
  }

  /** Waits for the visual search model, for a while: without it the message still plays, with other photos. */
  private async waitForModel() {
    const { machineLearning } = await this.getConfig({ withCache: true });
    if (!isSmartSearchEnabled(machineLearning)) {
      return;
    }
    for (let attempt = 1; attempt <= MODEL_TRIES; attempt++) {
      try {
        await this.encodeLines(machineLearning.clip.modelName);
        return;
      } catch (error) {
        this.logger.debug(`Visual search is not ready for the holiday message: ${error}`);
      }
      if (attempt < MODEL_TRIES) {
        await new Promise((resolve) => setTimeout(resolve, MODEL_WAIT_MS));
      }
    }
  }

  private async encodeLines(modelName: string): Promise<string[]> {
    const key = `${modelName}\u{0}${await this.machineLearningRepository.clipCacheKey(modelName)}`;
    let embeddings = encoded.get(key);
    if (!embeddings) {
      embeddings = this.selectClipTextDestination().then((selection) =>
        Promise.all(
          LINES.map(([, { phrase }]) => this.machineLearningRepository.encodeText(selection, phrase, { modelName })),
        ),
      );
      encoded.set(key, embeddings);
      embeddings.catch(() => encoded.delete(key));
    }
    return embeddings;
  }
}
