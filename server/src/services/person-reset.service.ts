import { BadRequestException, ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import type { AuthDto } from 'src/dtos/auth.dto.js';
import type {
  PersonAlikeDto,
  PersonAlikeResponseDto,
  PersonMergeDaysQueryDto,
  PersonMergeDaysResponseDto,
  PersonResetCreateDto,
  PersonResetDto,
  PersonResetOverviewDto,
} from 'src/dtos/person-reset.dto.js';
import type { PersonResetRow } from 'src/repositories/person-reset.repository.js';
import type { PersonResetItems } from 'src/schema/tables/person-reset.table.js';
import type { JobOf } from 'src/types.js';
import { OnJob } from 'src/decorators.js';
import { JobName, JobStatus, Permission, QueueName } from 'src/enum.js';
import { jobSignal } from 'src/queue/context.js';
import { BaseService } from 'src/services/base.service.js';
import { MERGE_LIMIT, PersonService } from 'src/services/person.service.js';
import { requireEntityAccess } from 'src/utils/access.js';
import { asDateTimeString } from 'src/utils/date.js';
import { isSuppressedWhileLocked } from 'src/utils/hidden-content.js';
import { isFacialRecognitionEnabled } from 'src/utils/misc.js';

/** Merges undone between two progress updates. */
const MERGE_STEP = 25;
const FACE_STEP = 1000;

const chunk = <T>(items: T[], size: number): T[][] =>
  Array.from({ length: Math.ceil(items.length / size) }, (_, index) => items.slice(index * size, (index + 1) * size));

const mapReset = ({ ownerId: _, createdAt, ...reset }: PersonResetRow): PersonResetDto => ({
  ...reset,
  createdAt: asDateTimeString(createdAt),
});

/**
 * FL-2385: puts a person right who has gathered faces of many others. "Undo merges" separates the people merged into
 * them again; "Sort the faces again" is for a mix-up merging did not cause. Both run in the background, both can be
 * undone, and neither moves or deletes a photo. A run works through a list fixed when it started and skips what is
 * already done, so it can be repeated after an interruption.
 */
@Injectable()
export class PersonResetService extends BaseService {
  private get people() {
    return BaseService.create(PersonService, this);
  }

  async getOverview(auth: AuthDto): Promise<PersonResetOverviewDto> {
    const [counts, checked, resets] = await Promise.all([
      this.personResetRepository.getMergedCounts(auth.user.id),
      this.personResetRepository.getCheckedCounts(auth.user.id),
      this.personResetRepository.getResets(auth.user.id),
    ]);
    // FL-37: a person suppressed while the session is not unlocked is not there
    const shown = (personId: string) => !isSuppressedWhileLocked(auth, 'person', personId);
    return {
      mergeLimit: MERGE_LIMIT,
      merged: [...counts]
        .filter(([personId]) => shown(personId))
        .map(([personId, count]) => ({
          personId,
          count,
          needsCheck: count > MERGE_LIMIT && count > (checked.get(personId) ?? 0),
        })),
      resets: resets.filter(({ personId }) => shown(personId)).map((reset) => mapReset(reset)),
    };
  }

  async getMergeDays(auth: AuthDto, id: string, dto: PersonMergeDaysQueryDto): Promise<PersonMergeDaysResponseDto> {
    await this.requireOwnPeople(auth, Permission.PersonRead, [id]);
    return { days: await this.personResetRepository.getMergeDays(auth.user.id, id, dto.timeZone) };
  }

  /** The owner looked: everyone merged into this person so far is them. */
  async confirmMerged(auth: AuthDto, id: string): Promise<void> {
    await this.requireOwnPeople(auth, Permission.PersonUpdate, [id]);
    const counts = await this.personResetRepository.getMergedCounts(auth.user.id, [id]);
    await this.personResetRepository.setChecked(auth.user.id, id, counts.get(id) ?? 0);
  }

  async getAlike(auth: AuthDto, { ids }: PersonAlikeDto): Promise<PersonAlikeResponseDto> {
    await this.requireOwnPeople(auth, Permission.PersonRead, ids);
    const { machineLearning } = await this.getConfig({ withCache: true });
    const pairs = await this.personResetRepository.getAlikePairs(
      auth.user.id,
      ids,
      machineLearning.facialRecognition.maxDistance,
    );
    return { pairs: pairs.map(([first, second]) => ({ first, second })) };
  }

  async reset(auth: AuthDto, dto: PersonResetCreateDto): Promise<PersonResetDto[]> {
    const ownerId = auth.user.id;
    const ids = [...new Set(dto.ids)];
    await this.requireOwnPeople(auth, Permission.PersonMerge, ids);
    if (dto.mode === 'faces') {
      const { machineLearning } = await this.getConfig({ withCache: true });
      if (!isFacialRecognitionEnabled(machineLearning)) {
        throw new BadRequestException('Face recognition is off, so the faces cannot be sorted again');
      }
      // the featured face stays behind to say who the person is, so it has to be one of theirs
      await this.replaceMissingFeaturePhotos(ownerId, ids);
    }

    const started: PersonResetRow[] = [];
    let busy = false;
    for (const personId of ids) {
      const items: PersonResetItems =
        dto.mode === 'merges'
          ? { merges: await this.personResetRepository.getMergeIds(ownerId, personId, dto.timeZone, dto.days) }
          : { faces: await this.personResetRepository.getSortableFaces(ownerId, personId, dto.keepTagged) };
      const total = (items.merges ?? items.faces ?? []).length;
      if (total === 0) {
        continue;
      }
      const reset = await this.personResetRepository.createReset({ ownerId, personId, mode: dto.mode, total, items });
      if (reset) {
        started.push(reset);
      } else {
        busy = true;
      }
    }
    if (started.length === 0) {
      throw busy
        ? new ConflictException('This person is already being reset')
        : new BadRequestException('There is nothing to reset');
    }
    await this.jobRepository.queueAll(started.map(({ id }) => ({ name: JobName.PersonReset, data: { id } })));
    return started.map((reset) => mapReset(reset));
  }

  async undoReset(auth: AuthDto, id: string): Promise<PersonResetDto> {
    const reset = await this.personResetRepository.getReset(id);
    if (!reset || reset.ownerId !== auth.user.id) {
      throw new NotFoundException('Reset not found');
    }
    await this.requireOwnPeople(auth, Permission.PersonMerge, [reset.personId]);
    if (!(await this.personResetRepository.startUndo(auth.user.id, id))) {
      throw new ConflictException('This reset can no longer be undone');
    }
    await this.jobRepository.queue({ name: JobName.PersonReset, data: { id, undo: true } });
    const { items: _, ...row } = reset;
    return mapReset({ ...row, status: 'undoing', done: 0 });
  }

  @OnJob({ name: JobName.PersonReset, queue: QueueName.BackgroundTask })
  async handleReset({ id, undo }: JobOf<JobName.PersonReset>): Promise<JobStatus> {
    const reset = await this.personResetRepository.getReset(id);
    if (!reset || !(undo ? ['undoing', 'failed'] : ['running', 'failed']).includes(reset.status)) {
      return JobStatus.Skipped;
    }
    const { ownerId, personId, items } = reset;
    try {
      if (items.merges) {
        await (undo
          ? this.mergeAgain(id, ownerId, personId, items.merges)
          : this.undoMerges(id, ownerId, personId, items.merges));
      } else if (items.faces) {
        await (undo
          ? this.returnFaces(id, ownerId, personId, items.faces)
          : this.sortFaces(id, ownerId, personId, items.faces));
      }
    } catch (error) {
      await this.personResetRepository.updateReset(id, { status: 'failed' });
      throw error;
    }
    await this.personResetRepository.updateReset(id, { status: undo ? 'undone' : 'done' });
    return JobStatus.Success;
  }

  private async undoMerges(id: string, ownerId: string, personId: string, mergeIds: string[]) {
    const past = await this.personResetRepository.getPastMergeFaces(ownerId, personId);
    const restored: string[] = [];
    let skipped = 0;
    for (const [index, step] of chunk(mergeIds, MERGE_STEP).entries()) {
      jobSignal()?.throwIfAborted();
      const changed = new Set<string>();
      for (const mergeId of step) {
        await this.personRepository.withMergeWrite(async () => {
          const entry = await this.personResetRepository.getMerge(ownerId, mergeId);
          if (!entry) {
            return;
          }
          restored.push(entry.fromPersonId);
          if (entry.undoneAt) {
            return;
          }
          const assetIds = await this.personResetRepository.undoMerge(ownerId, entry, past.get(mergeId) ?? []);
          if (assetIds === null) {
            skipped++;
          }
          for (const assetId of assetIds ?? []) {
            changed.add(assetId);
          }
        }, ownerId);
      }
      await this.people.noteFaceEdit([...changed]);
      await this.personResetRepository.updateReset(id, {
        done: Math.min((index + 1) * MERGE_STEP, mergeIds.length),
        skipped,
      });
    }
    await this.finish(ownerId, [personId, ...restored]);
  }

  /** Undoing "Undo merges": the people put back are merged in again, oldest first, unless they are gone by now. */
  private async mergeAgain(id: string, ownerId: string, personId: string, mergeIds: string[]) {
    const survivor = { ownerId, personGroupId: personId };
    const oldestFirst = mergeIds.toReversed();
    for (const [index, step] of chunk(oldestFirst, MERGE_STEP).entries()) {
      jobSignal()?.throwIfAborted();
      const changed: string[] = [];
      const removed: Array<{ thumbnailPath: string }> = [];
      for (const mergeId of step) {
        const entry = await this.personResetRepository.getMerge(ownerId, mergeId);
        const source = entry?.undoneAt && { ownerId, personGroupId: entry.fromPersonId };
        if (!source || !(await this.personRepository.getByGroupId(source))) {
          continue;
        }
        changed.push(...(await this.people.workflowPersonAssets(ownerId, [source.personGroupId])));
        const { deletedRows } = await this.people.mergeOne({ survivor, source, actorId: ownerId });
        removed.push(...deletedRows);
      }
      await this.people.cleanupRemovedPeople(removed, ownerId);
      await this.people.noteFaceEdit([...new Set(changed)]);
      await this.personResetRepository.updateReset(id, {
        done: Math.min((index + 1) * MERGE_STEP, mergeIds.length),
      });
    }
    await this.finish(ownerId, [personId]);
  }

  private async sortFaces(
    id: string,
    ownerId: string,
    personId: string,
    faces: NonNullable<PersonResetItems['faces']>,
  ) {
    let done = 0;
    for (const step of chunk(faces, FACE_STEP)) {
      jobSignal()?.throwIfAborted();
      const changed = await this.personResetRepository.releaseFaces(
        personId,
        step.map((face) => face.id),
      );
      await this.people.noteFaceEdit(changed);
      done += step.length;
      await this.personResetRepository.updateReset(id, { done });
    }
    // every face, not only those released now: the ones an interrupted run released were never queued
    await this.jobRepository.queueAll(
      faces.map((face) => ({ name: JobName.FacialRecognition as const, data: { id: face.id } })),
    );
    await this.finish(ownerId, [personId]);
  }

  private async returnFaces(
    id: string,
    ownerId: string,
    personId: string,
    faces: NonNullable<PersonResetItems['faces']>,
  ) {
    if (!(await this.personRepository.getByGroupId({ ownerId, personGroupId: personId }))) {
      throw new Error('The person was deleted, so their faces cannot be put back');
    }
    let done = 0;
    for (const step of chunk(faces, FACE_STEP)) {
      jobSignal()?.throwIfAborted();
      await this.people.noteFaceEdit(await this.personResetRepository.returnFaces(personId, step));
      done += step.length;
      await this.personResetRepository.updateReset(id, { done });
    }
    await this.finish(ownerId, [personId]);
    // the people recognition made from these faces have none left
    await this.jobRepository.queue({ name: JobName.PersonCleanup });
  }

  private async finish(ownerId: string, personIds: string[]) {
    await this.replaceMissingFeaturePhotos(ownerId, personIds);
    for (const personGroupIds of chunk(personIds, 500)) {
      await this.people.refreshIdentities(ownerId, { personGroupIds });
    }
  }

  private async replaceMissingFeaturePhotos(ownerId: string, personIds: string[]) {
    const missing = await this.personResetRepository.getPeopleWithoutOwnFeaturePhoto(ownerId, personIds);
    if (missing.length > 0) {
      await this.people.createNewFeaturePhoto(missing.map((personGroupId) => ({ ownerId, personGroupId })));
    }
  }

  /** Reset only ever changes the caller's own people, not a person someone shares with them. */
  private async requireOwnPeople(auth: AuthDto, permission: Permission, ids: string[]) {
    await requireEntityAccess(this.accessRepository, { auth, permission, ids }, 'Person');
    const own = await this.personRepository.getOwnPeople(auth.user.id, ids);
    if (own.length !== new Set(ids).size) {
      throw new NotFoundException('Person not found');
    }
  }
}
