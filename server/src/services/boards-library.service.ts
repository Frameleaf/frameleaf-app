import { Injectable } from '@nestjs/common';
import type { AuthDto } from 'src/dtos/auth.dto.js';
import type { BoardsLibraryResponseDto, BoardsLibraryUpdateDto } from 'src/dtos/boards-library.dto.js';
import { OnEvent } from 'src/decorators.js';
import { FrameleafWorker } from 'src/enum.js';
import { BoardsLibraryRepository } from 'src/repositories/boards-library.repository.js';
import { CronRepository } from 'src/repositories/cron.repository.js';
import { LoggingRepository } from 'src/repositories/logging.repository.js';
import { AssetService } from 'src/services/asset.service.js';
import { ALL_CREATORS, type BoardsChoices, type BoardsLibraryChoices } from 'src/utils/boards-library.js';
import { handlePromiseError } from 'src/utils/misc.js';

const BATCH = 1000;
/** A write is looked for again this long after it began, so one that committed late is not missed. */
const LOOK_BACK_MS = 2 * 60 * 1000;
/** Every account is checked in full this often, for a change `hasChangedSince` does not see (a creator removed). */
const FULL_CHECK_MS = 60 * 60 * 1000;

const listed = (choices: BoardsChoices) =>
  Object.entries(choices)
    .filter(([id]) => id !== ALL_CREATORS)
    .map(([id, { shown }]) => ({ id, shown }));

/** FL-2493: shows Boards collections and creators in the Library, and takes that back. */
@Injectable()
export class BoardsLibraryService {
  private checking?: Promise<void>;
  private checkedAt = 0;
  private fullCheckAt = 0;

  constructor(
    private repository: BoardsLibraryRepository,
    private assets: AssetService,
    private cron: CronRepository,
    private logger: LoggingRepository,
  ) {}

  async get(auth: AuthDto): Promise<BoardsLibraryResponseDto> {
    return this.map(auth.user.id, await this.repository.getChoices(auth.user.id));
  }

  /** The first items change before this answers, so a small collection is done; the rest follow in the background. */
  async update(auth: AuthDto, dto: BoardsLibraryUpdateDto): Promise<BoardsLibraryResponseDto> {
    const ownerId = auth.user.id;
    const choices = dto.collectionId
      ? await this.repository.chooseCollection(ownerId, dto.collectionId, dto.shown)
      : await this.repository.chooseCreator(ownerId, dto.creatorId ?? ALL_CREATORS, dto.shown);
    if (await this.applyBatch(ownerId)) {
      handlePromiseError(this.apply(ownerId), this.logger);
    }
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
    const now = Date.now();
    const since = new Date(this.checkedAt - LOOK_BACK_MS);
    const owners = await this.repository.getOwners();
    const full = now - this.fullCheckAt >= FULL_CHECK_MS;
    const everyone = owners.length > 0 && (full || (await this.repository.hasChangedSince(since)));
    for (const { ownerId, choices } of owners) {
      if (!everyone && new Date(choices.changedAt) < since) continue;
      try {
        await this.apply(ownerId);
      } catch (error) {
        this.logger.error(`Could not update the Boards items in the Library: ${error}`);
      }
    }
    this.checkedAt = now;
    if (full) this.fullCheckAt = now;
  }

  private async apply(ownerId: string) {
    while (await this.applyBatch(ownerId));
  }

  /** False once nothing is left, or while another server process does it: that one reads the choices anew each time. */
  private async applyBatch(ownerId: string): Promise<boolean> {
    const ids = await this.repository.applyBatch(ownerId, BATCH);
    if (!ids || ids.length === 0) return false;
    await this.assets.afterLibraryScopeChange(ids, ownerId);
    return true;
  }

  private async map(ownerId: string, choices: BoardsLibraryChoices): Promise<BoardsLibraryResponseDto> {
    return {
      collections: listed(choices.collections),
      creators: listed(choices.creators),
      allCreators: choices.creators[ALL_CREATORS]?.shown ?? false,
      updating: await this.repository.isUpdating(ownerId, choices),
    };
  }
}
