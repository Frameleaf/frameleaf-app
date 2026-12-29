import { Injectable } from '@nestjs/common';
import type { AuthDto } from 'src/dtos/auth.dto.js';
import type { BoardsLibraryResponseDto, BoardsLibraryUpdateDto } from 'src/dtos/boards-library.dto.js';
import { OnEvent } from 'src/decorators.js';
import { FrameleafWorker } from 'src/enum.js';
import { BoardsLibraryRepository } from 'src/repositories/boards-library.repository.js';
import { CronRepository } from 'src/repositories/cron.repository.js';
import { EventRepository } from 'src/repositories/event.repository.js';
import { LoggingRepository } from 'src/repositories/logging.repository.js';
import { AssetService } from 'src/services/asset.service.js';
import { ALL_CREATORS, type BoardsChoices, type BoardsLibraryChoices } from 'src/utils/boards-library.js';
import { handlePromiseError } from 'src/utils/misc.js';

const BATCH = 1000;
/** How many items one list holds: making it reads everything the choices cover, so it is made once for many batches. */
const LIST = 50_000;
/** Every account is checked in full this often, for a change `getOwners` does not see (a creator removed). */
const FULL_CHECK_MS = 60 * 60 * 1000;

const listed = (choices: BoardsChoices) =>
  Object.entries(choices)
    .filter(([id]) => id !== ALL_CREATORS)
    .map(([id, { shown }]) => ({ id, shown }));

/** FL-2493: shows Boards collections and creators in the Library, and takes that back. */
@Injectable()
export class BoardsLibraryService {
  private checking?: Promise<void>;
  private checkedAt?: Date;
  private fullCheckAt = 0;
  /** Accounts whose items may not be right yet. One that failed, or was busy, stays here for the next minute. */
  private due = new Set<string>();

  constructor(
    private repository: BoardsLibraryRepository,
    private assets: AssetService,
    private cron: CronRepository,
    private events: EventRepository,
    private logger: LoggingRepository,
  ) {}

  async get(auth: AuthDto): Promise<BoardsLibraryResponseDto> {
    return this.map(auth.user.id, await this.repository.getChoices(auth.user.id));
  }

  /**
   * The first items change before this answers, so a small collection is done. The background worker does the rest
   * within a minute, so a large one never loads the web process.
   */
  async update(auth: AuthDto, dto: BoardsLibraryUpdateDto): Promise<BoardsLibraryResponseDto> {
    const ownerId = auth.user.id;
    const choices = dto.collectionId
      ? await this.repository.chooseCollection(ownerId, dto.collectionId, dto.shown)
      : await this.repository.chooseCreator(ownerId, dto.creatorId ?? ALL_CREATORS, dto.shown);
    await this.applyBatch(ownerId, await this.repository.getPending(ownerId, BATCH));
    return this.map(ownerId, choices);
  }

  @OnEvent({ name: 'AppBootstrap', workers: [FrameleafWorker.Microservices] })
  onBootstrap() {
    this.cron.create({
      name: 'boards-library',
      expression: '* * * * *',
      onTick: () => handlePromiseError(this.check(), this.logger),
    });
  }

  /**
   * Once a minute: items added to, or taken out of, a shown collection or creator, by any of the ways that do so, and
   * what a restart left unfinished.
   */
  check(): Promise<void> {
    return (this.checking ??= this.checkOwners().finally(() => (this.checking = undefined)));
  }

  private async checkOwners() {
    const floor = await this.repository.getChangeFloor();
    const full = Date.now() - this.fullCheckAt >= FULL_CHECK_MS;
    for (const ownerId of await this.repository.getOwners(full ? undefined : this.checkedAt)) this.due.add(ownerId);
    this.checkedAt = floor;
    if (full) this.fullCheckAt = Date.now();
    for (const ownerId of this.due) {
      try {
        if (await this.apply(ownerId)) this.due.delete(ownerId);
      } catch (error) {
        this.logger.error(`Could not update the Boards items in the Library: ${error}`);
      }
    }
  }

  /** False when something is left for later: another process has the account, or some of its items. */
  private async apply(ownerId: string): Promise<boolean> {
    for (;;) {
      const ids = await this.repository.getPending(ownerId, LIST);
      if (ids.length === 0) return true;
      let changed = 0;
      for (let start = 0; start < ids.length; start += BATCH) {
        const count = await this.applyBatch(ownerId, ids.slice(start, start + BATCH));
        if (count === undefined) return false;
        // The choice was taken back meanwhile: the rest of this list is out of date.
        if (count === 0) break;
        changed += count;
      }
      if (changed === 0) return false;
      if (changed === ids.length && ids.length < LIST) return true;
    }
  }

  /** How many items changed. What follows is the same as when somebody changes them by hand. */
  private async applyBatch(ownerId: string, ids: string[]): Promise<number | undefined> {
    if (ids.length === 0) return 0;
    const changed = await this.repository.applyBatch(ownerId, ids);
    if (changed && changed.items.length > 0) {
      await this.assets.afterLibraryScopeChange([...changed.items, ...changed.videos], ownerId);
      await this.events.emit('AssetsChanged', { assetIds: changed.items });
    }
    return changed?.items.length;
  }

  private async map(ownerId: string, choices: BoardsLibraryChoices): Promise<BoardsLibraryResponseDto> {
    return {
      collections: listed(choices.collections),
      creators: listed(choices.creators),
      allCreators: choices.creators[ALL_CREATORS]?.shown ?? false,
      updating: (await this.repository.getPending(ownerId, 1)).length > 0,
    };
  }
}
