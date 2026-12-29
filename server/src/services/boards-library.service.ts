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
/** How many batches one account gets before the next one has its turn. */
const TURN = 5;
/** While work goes on, how often to look for accounts that changed, and to try a busy or failed one again. */
const LOOK_AGAIN_MS = 30 * 1000;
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
  /** Accounts whose items may not be right yet, with what is left of the list made for each. */
  private due = new Map<string, string[]>();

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
      ? await this.repository.chooseCollection(ownerId, dto.collectionId, dto.shown, dto.undo)
      : await this.repository.chooseCreator(ownerId, dto.creatorId ?? ALL_CREATORS, dto.shown, dto.undo);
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

  /** Accounts take turns, so a small change does not wait for a very large collection of somebody else. */
  private async checkOwners() {
    // Failed, or another process has the account or some of its items: not in every turn.
    const later = new Set<string>();
    let lookedAt = Date.now();
    await this.findChanged();
    for (;;) {
      const turn = this.due
        .keys()
        .filter((ownerId) => !later.has(ownerId))
        .toArray();
      if (turn.length === 0) return;
      for (const ownerId of turn) {
        try {
          if (!(await this.takeTurn(ownerId))) later.add(ownerId);
        } catch (error) {
          this.logger.error(`Could not update the Boards items in the Library: ${error}`);
          this.due.set(ownerId, []);
          later.add(ownerId);
        }
      }
      const unfinished = this.due.keys().some((ownerId) => !later.has(ownerId));
      if (unfinished && Date.now() - lookedAt >= LOOK_AGAIN_MS) {
        lookedAt = Date.now();
        later.clear();
        await this.findChanged();
      }
    }
  }

  private async findChanged() {
    const floor = await this.repository.getChangeFloor();
    const full = Date.now() - this.fullCheckAt >= FULL_CHECK_MS;
    for (const ownerId of await this.repository.getOwners(full ? undefined : this.checkedAt)) {
      if (!this.due.has(ownerId)) this.due.set(ownerId, []);
    }
    this.checkedAt = floor;
    if (full) this.fullCheckAt = Date.now();
  }

  /** A few batches of one account, which stays due until a new list is empty. False when it has to wait. */
  private async takeTurn(ownerId: string): Promise<boolean> {
    for (let batch = 0; batch < TURN; batch++) {
      const left = this.due.get(ownerId) ?? [];
      const ids = left.length > 0 ? left : await this.repository.getPending(ownerId, LIST);
      if (ids.length === 0) {
        this.due.delete(ownerId);
        return true;
      }
      const count = await this.applyBatch(ownerId, ids.slice(0, BATCH));
      // Nothing changed: the choice was taken back since the list was made, so it is made again.
      this.due.set(ownerId, count ? ids.slice(BATCH) : []);
      if (count === undefined || (count === 0 && left.length === 0)) return false;
    }
    return true;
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
      changedAt: choices.changedAt,
      updating: (await this.repository.getPending(ownerId, 1)).length > 0,
    };
  }
}
