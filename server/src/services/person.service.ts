import { BadRequestException, ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import { groupBy, isUndefined, omitBy } from 'lodash-es';
import type { Insertable, Selectable, Updateable } from 'kysely';
import type { Person } from 'src/database.js';
import type { AuthDto } from 'src/dtos/auth.dto.js';
import type { SystemConfig } from 'src/dtos/config.dto.js';
import type { ArgOf } from 'src/repositories/event.repository.js';
import type {
  FaceBoxPixels,
  FaceCorrection,
  FaceCorrectionAction,
  FaceCorrectionInput,
  PersonId,
  PersonProfile,
  PersonRepository,
} from 'src/repositories/person.repository.js';
import type { SearchRepository } from 'src/repositories/search.repository.js';
import type { AssetFaceTable } from 'src/schema/tables/asset-face.table.js';
import type { FaceSearchTable } from 'src/schema/tables/face-search.table.js';
import type { PersonTable } from 'src/schema/tables/person.table.js';
import type { JobItem, JobOf } from 'src/types.js';
import { EYE_SCORE_VERSION } from 'src/constants.js';
import { Chunked, OnEvent, OnJob } from 'src/decorators.js';
import { BulkIdErrorReason, BulkIdResponseDto, BulkIdsDto } from 'src/dtos/asset-ids.response.dto.js';
import { AssetEditAction } from 'src/dtos/editing.dto.js';
import {
  AssetFaceBoxDto,
  AssetFaceCorrectionDto,
  AssetFaceCreateDto,
  AssetFaceDeleteDto,
  AssetFaceResponseDto,
  AssetFaceSourceResponseDto,
  AssetFaceUpdateDto,
  FaceDto,
  FaceEvidenceDto,
  FaceSearchDto,
  MergePersonDto,
  MergeSuggestionsResponseDto,
  PERSON_NOTES_MAX_LENGTH,
  PeoplePickerResponseDto,
  PeoplePickerSearchDto,
  PeopleResponseDto,
  PeopleUpdateDto,
  PersonCorrectionDto,
  PersonCorrectionSearchDto,
  PersonCorrectionsResponseDto,
  PersonCreateDto,
  PersonMergeSuggestionDto,
  PersonMergeVerdictCreateDto,
  PersonMergeVerdictDeleteDto,
  PersonMergeVerdictResponseDto,
  PersonResponseDto,
  PersonSearchDto,
  PersonSplitSuggestionDto,
  PersonSplitVerdictCreateDto,
  PersonSplitVerdictDeleteDto,
  PersonSplitVerdictResponseDto,
  PersonStatisticsResponseDto,
  PersonThumbnailDto,
  PersonUpdateDto,
  SplitSuggestionsResponseDto,
  mapFaces,
  mapPerson,
} from 'src/dtos/person.dto.js';
import {
  AssetVisibility,
  CacheControl,
  FrameleafWorker,
  JobName,
  JobStatus,
  MlDestinationKind,
  MlWorkload,
  Permission,
  PersonPathType,
  QueueName,
  SourceType,
  SystemMetadataKey,
  VectorIndex,
} from 'src/enum.js';
import {
  PHOTO_NOT_READY,
  advanceJobProgress,
  afterJobCommit,
  deferJobAdoption,
  jobFailed,
  jobSignal,
  publishJobResult,
  queueExecution,
} from 'src/queue/context.js';
import { JobDependencyUnavailable, deferJobUntilDependency } from 'src/queue/dependency.js';
import { processingSetAsideOverride } from 'src/queue/processing-failure.js';
import { assertPublicationSource, publicationTransaction } from 'src/queue/transaction.js';
import {
  type BoundingBox,
  EyeScoresUnavailableError,
  type MlSelection,
} from 'src/repositories/machine-learning.repository.js';
import { AssetOriginField } from 'src/repositories/partner-origin.repository.js';
import { BaseService } from 'src/services/base.service.js';
import { queueScopedCopies } from 'src/services/partner-copy.service.js';
import { PartnerPeopleService } from 'src/services/partner-people.service.js';
import { PersonLinkService } from 'src/services/person-link.service.js';
import { PersonRelationshipService } from 'src/services/person-relationship.service.js';
import { requireEntityAccess } from 'src/utils/access.js';
import { getDimensions } from 'src/utils/asset.util.js';
import { CloudLibraryQueueWriter, cloudLibraryDestination } from 'src/utils/cloud-library-batch.js';
import { type LifeDatePrecision, asDateString, asDateTimeString, isLifeDatePeriodStart } from 'src/utils/date.js';
import { checkFaceVisibility } from 'src/utils/editor.js';
import {
  type FaceBoundingBoxRow,
  type NormalizedBox,
  anchorBox,
  fractionBox,
  matchAnchoredFaces,
  sameChecksum,
} from 'src/utils/face-anchor.js';
import { assignFaceCandidates } from 'src/utils/face-assignment.js';
import { type FaceSource, getFaceSourceRevision } from 'src/utils/face-source.js';
import { FACE_SPLIT_MARGIN, FACE_SPLIT_MIN_FACES, FACE_SPLIT_SAMPLE, findFaceSplit } from 'src/utils/face-split.js';
import { FileDownloadResponse } from 'src/utils/file.js';
import {
  getHiddenContentQueryOptions,
  getOthersRulesQueryOptions,
  isSuppressedWhileLocked,
} from 'src/utils/hidden-content.js';
import { isLockedAssetRow } from 'src/utils/locked-visibility.js';
import { mimeTypes } from 'src/utils/mime-types.js';
import { isFacialRecognitionEnabled } from 'src/utils/misc.js';
import { homeMlDestinationId } from 'src/utils/ml-destination.js';
import { getPreferences } from 'src/utils/preferences.js';
import { type Point, transformFaceBoundingBox, transformPoints } from 'src/utils/transform.js';

function personKey(identity: PersonId): string {
  return `${identity.ownerId}/${identity.personGroupId}`;
}

function computeBoxOverlapRatio(
  existing: { boundingBoxX1: number; boundingBoxY1: number; boundingBoxX2: number; boundingBoxY2: number },
  candidate: BoundingBox,
): number {
  const overlapLeft = Math.max(existing.boundingBoxX1, candidate.x1);
  const overlapTop = Math.max(existing.boundingBoxY1, candidate.y1);
  const overlapRight = Math.min(existing.boundingBoxX2, candidate.x2);
  const overlapBottom = Math.min(existing.boundingBoxY2, candidate.y2);

  const overlapWidth = Math.max(0, overlapRight - overlapLeft);
  const overlapHeight = Math.max(0, overlapBottom - overlapTop);
  const intersectionArea = overlapWidth * overlapHeight;

  const existingArea =
    (existing.boundingBoxX2 - existing.boundingBoxX1) * (existing.boundingBoxY2 - existing.boundingBoxY1);
  const candidateArea = (candidate.x2 - candidate.x1) * (candidate.y2 - candidate.y1);
  const unionArea = existingArea + candidateArea - intersectionArea;

  return intersectionArea / unionArea;
}

const staleFaceRemoval = () =>
  new ConflictException('This face changed in another view. Reload it before removing it.');

/** FL-57: the decisions an owner can undo from their correction history. */
const UNDOABLE_CORRECTIONS = new Set<FaceCorrectionAction>([
  'reassign',
  'new-person',
  'unassign',
  'remove',
  // FL-326: a partner's person auto-merged into one of the owner's people
  'partner-merge',
]);

type CorrectionConflictReason =
  'already-undone' | 'not-undoable' | 'source-changed' | 'face-gone' | 'face-changed' | 'person-gone';

/** A 409 whose body names why a correction could not be undone (FL-57). */
const correctionConflict = (reason: CorrectionConflictReason, message: string) =>
  new ConflictException({ statusCode: 409, error: 'Conflict', message, reason });

/** FL-2385: how many people one merge may take, and how many a person may gather before each merge must be confirmed. */
export const MERGE_LIMIT = 20;

/** Past the limit, until the owner says they checked the faces. */
class MergeNeedsConfirmation extends ConflictException {}
/** How long a finished reset can still be undone. */
const PERSON_RESET_UNDO_DAYS = 30;

const isDefinedId = (id: string | null): id is string => !!id;

/** FL-1384: up to this many people, merge candidates are worked out when the People page asks. */
/**
 * FL-1384, FL-1385: the time the nightly people care last ran, as it is compared with when faces changed.
 * The run's time is this server's clock and a face's is the database's, so the comparison reaches back
 * five minutes: a face changed just before the last run is looked at twice, never missed.
 */
const careSince = (lastRun: string) => new Date(new Date(lastRun).getTime() - 5 * 60 * 1000);
/** FL-1385: "later" skips a split suggestion for this long, as it does a merge suggestion. */
const SPLIT_LATER_MS = 30 * 24 * 60 * 60 * 1000;

/** A face as detection found it: its box on the unedited preview, and whether a crop still shows it. */
type DetectedFaceBox = FaceBoxPixels & { isVisible: boolean };
const DETECTED_FACE_BOX_KEYS = [
  'imageWidth',
  'imageHeight',
  'boundingBoxX1',
  'boundingBoxY1',
  'boundingBoxX2',
  'boundingBoxY2',
] as const;

export { EYE_SCORE_VERSION } from 'src/constants.js';

/**
 * FL-864, FL-941: what a merge changes in the surviving person's profile, or undefined for nothing. The survivor
 * keeps its own date of passing and notes; a missing date of passing is taken from the merged-away person (unless
 * it is before the survivor's date of birth), and their notes are added after the survivor's, after a blank line,
 * kept to the notes limit.
 */
export const mergeProfiles = (
  survivorBirthDate: Date | string | null,
  survivor: PersonProfile | undefined,
  removed: PersonProfile | undefined,
  /** FL-1814: the survivor took the merged-away person's date of birth, so it takes how sure it is too */
  tookBirthDate = false,
): Partial<PersonProfile> | undefined => {
  const changes: Partial<PersonProfile> = {};
  const removedDeathDate = asDateString(removed?.deathDate ?? null)?.slice(0, 10);
  const born = asDateString(survivorBirthDate)?.slice(0, 10);
  if (!survivor?.deathDate && removedDeathDate && (!born || removedDeathDate >= born)) {
    changes.deathDate = removedDeathDate;
    if (removed?.deathDatePrecision) {
      changes.deathDatePrecision = removed.deathDatePrecision;
    }
  }
  if (tookBirthDate && removed?.birthDatePrecision) {
    changes.birthDatePrecision = removed.birthDatePrecision;
  }
  const removedNotes = removed?.notes?.trim() ? removed.notes : null;
  // merged again after a reset was undone: the notes are still there from the first time
  if (removedNotes && !`\n\n${survivor?.notes ?? ''}\n\n`.includes(`\n\n${removedNotes}\n\n`)) {
    const notes = survivor?.notes?.trim() ? `${survivor.notes}\n\n${removedNotes}` : removedNotes;
    let capped = notes.slice(0, PERSON_NOTES_MAX_LENGTH);
    // never end on half of a character outside the Basic Multilingual Plane
    if (capped.length < notes.length && /[\uD800-\uDBFF]$/.test(capped)) {
      capped = capped.slice(0, -1);
    }
    if (capped !== survivor?.notes) {
      changes.notes = capped;
    }
  }
  return Object.keys(changes).length > 0 ? changes : undefined;
};

/** FL-1789: a viewer variant in use is counted again daily, so summaries this old belong to one nobody reads. */
const SUMMARY_ABANDONED_AFTER_MS = 30 * 24 * 60 * 60 * 1000;
/** Debounce window for queuing merge-candidate refreshes after concurrent face recognition commits. */
const MERGE_CANDIDATES_DEBOUNCE_MS = 30_000;
const MERGE_CANDIDATES_DEBOUNCE_MAX_OWNERS = 1000;
const MERGE_CANDIDATES_RETRY_DELAYS_MS = [2000, 5000, 15_000] as const;

@Injectable()
export class PersonService extends BaseService {
  private readonly mergeCandidatesQueuedAt = new Map<string, number>();
  private readonly mergeCandidatesRetryTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private shuttingDown = false;

  private readonly cloudLibraryQueue = new CloudLibraryQueueWriter(
    () => ({ databaseRepository: this.databaseRepository, systemMetadataRepository: this.systemMetadataRepository }),
    (message) => this.logger.warn(message),
  );

  @OnEvent({ name: 'AppShutdown' })
  async onShutdownFlushCloudLibraryQueue() {
    this.shuttingDown = true;
    for (const timer of this.mergeCandidatesRetryTimers.values()) {
      clearTimeout(timer);
    }
    this.mergeCandidatesRetryTimers.clear();
    try {
      await this.cloudLibraryQueue.flush();
    } catch (error) {
      this.logger.warn(`The Frameleaf Cloud faces queue was not written: ${error}`);
    }
  }

  async getAll(auth: AuthDto, dto: PersonSearchDto): Promise<PeopleResponseDto> {
    const withHidden = dto.withHidden ?? false;
    let anchorFaceAssetId = dto.closestAssetId;
    const pageWindow = {
      take: dto.size,
      skip: (dto.page - 1) * dto.size,
    };

    if (dto.closestPersonId) {
      const target = isSuppressedWhileLocked(auth, 'person', dto.closestPersonId)
        ? undefined
        : await this.personRepository.getByGroupId({
            ownerId: auth.user.id,
            personGroupId: dto.closestPersonId,
          });
      if (!target?.faceAssetId) {
        throw new NotFoundException('Person not found');
      }
      anchorFaceAssetId = target.faceAssetId;
    }

    const hiddenOpts = getHiddenContentQueryOptions(auth);
    const summaryKey = await this.personRepository.syncSummaries(auth.user.id, hiddenOpts);
    const { items, hasNextPage } = await this.personRepository.getAllForUser(
      pageWindow,
      auth.user.id,
      {
        withHidden,
        closestFaceAssetId: anchorFaceAssetId,
        ...(dto.name ? { name: dto.name } : {}),
        ...(dto.sort ? { sort: dto.sort } : {}),
        ...hiddenOpts,
      },
      summaryKey,
    );
    const totals = await this.personRepository.getListedTotals(auth.user.id, hiddenOpts, summaryKey);

    let scanning = false;
    if (totals.total === 0 && totals.hidden === 0) {
      const cfg = await this.getConfig({ withCache: true });
      if (isFacialRecognitionEnabled(cfg.machineLearning)) {
        scanning = await this.assetJobRepository.hasFacesToDetect(auth.user.id);
      }
    }

    return {
      people: items.map((entry) => ({
        ...mapPerson(entry),
        categoryIds: entry.categoryIds,
        assetCount: Number(entry.assetCount),
        lastSeenAt: entry.lastSeenAt ? new Date(entry.lastSeenAt).toISOString() : null,
      })),
      hasNextPage,
      total: totals.total,
      hidden: totals.hidden,
      ...(scanning ? { scanning: true } : {}),
    };
  }

  /**
   * FL-1789: the people list for a picker or a filter's vocabulary: id, name, thumbnail version and
   * photo count, with the same name search, order and pages as `getAll`.
   */
  async getPicker(auth: AuthDto, dto: PeoplePickerSearchDto): Promise<PeoplePickerResponseDto> {
    const { withHidden = false, page, size, name, sort } = dto;
    const { items, hasNextPage } = await this.personRepository.getPickerPage(
      { take: size, skip: (page - 1) * size },
      auth.user.id,
      { withHidden, ...(name && { name }), ...(sort && { sort }), ...getHiddenContentQueryOptions(auth) },
    );
    return {
      people: items.map((person) => ({
        id: person.personGroupId,
        name: person.name,
        updatedAt: asDateTimeString(person.updatedAt),
        assetCount: Number(person.assetCount),
      })),
      hasNextPage,
    };
  }

  /**
   * FL-57: guided merge-suggestion verdict flow. Surfaces candidate pairs of people that
   * may be the same person so the People page can offer same/different/later/ignore instead of
   * requiring the user to notice a duplicate on their own. Reuses the facial-recognition job's own
   * similarity metric (`machineLearning.facialRecognition.maxDistance`) rather than a second,
   * invented threshold, so a suggestion here is calibrated the same way automatic clustering is.
   *
   * Each suggestion carries evidence for both people: a reference face and the complete photo it is
   * in, only ever from media the viewer may be shown (their own, not trashed, not Locked, not hidden
   * by their suppression rules), or null when there is none.
   *
   * Answers are recorded with `setMergeVerdict`; `deleteMergeVerdict` is the undo.
   */
  async getMergeSuggestions(auth: AuthDto): Promise<MergeSuggestionsResponseDto> {
    const { machineLearning } = await this.getConfig({ withCache: true });
    const { maxDistance } = machineLearning.facialRecognition;
    // FL-1790: this only reads. The pairs are stored, and worked out again by a job a little after a
    // face is added, moved or changed (`queueMergeCandidates`) and overnight (`refreshMergeCandidates`).
    const candidates = await this.personRepository.getMergeSuggestions(auth.user.id, { maxDistance, limit: 20 });
    if (candidates.length === 0) {
      return { suggestions: [] };
    }

    const ids = [...new Set(candidates.flatMap((candidate) => [candidate.personId, candidate.suggestionId]))];
    const people = await this.personRepository.getForMergePerson(ids);
    const byId = new Map(
      people.filter((person) => person.ownerId === auth.user.id).map((person) => [person.personGroupId, person]),
    );
    const references = await this.personRepository.getReferenceFaces(
      auth.user.id,
      ids,
      getHiddenContentQueryOptions(auth),
    );
    // one read for every photo's size and edits, not one per face
    const assets =
      references.length > 0
        ? await this.personRepository.getAssetsForFaceBoxes([
            ...new Set(references.map((reference) => reference.assetId)),
          ])
        : [];
    const assetById = new Map(assets.map((asset) => [asset.id, asset]));
    const evidence = new Map<string, FaceEvidenceDto>();
    for (const reference of references) {
      evidence.set(reference.personGroupId, {
        assetId: reference.assetId,
        faceId: reference.faceId,
        box: await this.displayedFaceBox(reference.assetId, reference, assetById.get(reference.assetId)),
      });
    }

    const suggestions: PersonMergeSuggestionDto[] = [];
    for (const candidate of candidates) {
      // FL-37: a person suppressed while the session is not unlocked is not there, so neither is a
      // suggestion that names them
      if (
        isSuppressedWhileLocked(auth, 'person', candidate.personId) ||
        isSuppressedWhileLocked(auth, 'person', candidate.suggestionId)
      ) {
        continue;
      }

      const person = byId.get(candidate.personId);
      const suggestion = byId.get(candidate.suggestionId);
      if (person && suggestion) {
        suggestions.push({
          person: mapPerson(person),
          suggestion: mapPerson(suggestion),
          distance: candidate.distance,
          personEvidence: evidence.get(candidate.personId) ?? null,
          suggestionEvidence: evidence.get(candidate.suggestionId) ?? null,
        });
      }
    }

    return { suggestions };
  }

  /**
   * FL-57: answers a suggested pair of the user's people.
   * - `same` merges them now (the named person survives, or `personId` when both or neither are
   *   named) and records the merge in both people's correction history;
   * - `different` never suggests the pair again, `later` not for 30 days;
   * - `ignore` stops suggesting `personId` with anyone (stored as that person paired with itself).
   * A stale "later" never replaces a stored "different".
   */
  async setMergeVerdict(auth: AuthDto, dto: PersonMergeVerdictCreateDto): Promise<PersonMergeVerdictResponseDto> {
    const [first, second] =
      dto.verdict === 'ignore'
        ? await this.requireIgnoredPerson(auth, dto.personId)
        : await this.requireMergePair(auth, dto);
    if (dto.verdict === 'same') {
      return this.acceptMergeSuggestion(
        auth,
        dto.personId.toLowerCase(),
        dto.suggestionId.toLowerCase(),
        dto.confirmed,
      );
    }

    const { verdict, createdAt } = await this.personRepository.setMergeVerdict(
      auth.user.id,
      first,
      second,
      dto.verdict,
    );
    return { personId: first, suggestionId: second, verdict, createdAt: asDateTimeString(createdAt) };
  }

  /**
   * FL-57: undoes a recorded merge-suggestion verdict, so the pair can be suggested again. The same id
   * twice undoes "ignore" for that person.
   */
  async deleteMergeVerdict(auth: AuthDto, dto: PersonMergeVerdictDeleteDto): Promise<void> {
    const [personId, suggestionId] =
      dto.personId.toLowerCase() === dto.suggestionId.toLowerCase()
        ? await this.requireIgnoredPerson(auth, dto.personId)
        : await this.requireMergePair(auth, dto);
    const deleted = await this.personRepository.deleteMergeVerdict(auth.user.id, personId, suggestionId);
    if (!deleted) {
      throw new NotFoundException('Merge suggestion verdict not found');
    }
  }

  /**
   * FL-1385: people who may hold the faces of two different people, found by the nightly check
   * (`refreshSplitCandidates`), each with a few faces from both sides so the owner can see why. A
   * candidate whose faces have since moved or gone is left out until the next check decides again.
   * Evidence is only ever media the viewer may be shown, as for merge suggestions.
   */
  async getSplitSuggestions(auth: AuthDto): Promise<SplitSuggestionsResponseDto> {
    const options = getHiddenContentQueryOptions(auth);
    const candidates = (await this.personRepository.getSplitCandidates(auth.user.id)).filter(
      // FL-37: a person suppressed while the session is not unlocked is not there
      (candidate) => !isSuppressedWhileLocked(auth, 'person', candidate.personId),
    );
    if (candidates.length === 0) {
      return { suggestions: [] };
    }

    const personIds = candidates.map((candidate) => candidate.personId);
    const [people, countsByPerson] = await Promise.all([
      this.personRepository.getForMergePerson(personIds),
      this.personRepository.getSplitFaceCountsBatch(
        candidates.map((candidate) => ({ personGroupId: candidate.personId, faceIds: candidate.faceIds })),
      ),
    ]);
    const personById = new Map(
      people.filter((person) => person.ownerId === auth.user.id).map((person) => [person.personGroupId, person]),
    );

    const qualifying = candidates.flatMap((candidate) => {
      const person = personById.get(candidate.personId);
      const counts = countsByPerson.get(candidate.personId);
      if (
        !person ||
        !counts ||
        counts.faceIds.length < FACE_SPLIT_MIN_FACES ||
        counts.total - counts.faceIds.length < FACE_SPLIT_MIN_FACES
      ) {
        return [];
      }
      return [{ candidate, person, total: counts.total, faceIds: counts.faceIds }];
    });
    if (qualifying.length === 0) {
      return { suggestions: [] };
    }

    const evidenceByPerson = await this.personRepository.getSplitEvidenceBatch(
      auth.user.id,
      qualifying.map(({ candidate, faceIds }) => ({ personGroupId: candidate.personId, faceIds })),
      options,
    );
    const allAssetIds = [
      ...new Set(
        evidenceByPerson.values().flatMap(({ person, other }) => [...person, ...other].map((face) => face.assetId)),
      ),
    ];
    let assetById = new Map<string, Awaited<ReturnType<PersonRepository['getAssetsForFaceBoxes']>>[number]>();
    if (allAssetIds.length > 0) {
      try {
        const assets = await this.personRepository.getAssetsForFaceBoxes(allAssetIds);
        assetById = new Map(assets.map((asset) => [asset.id, asset]));
      } catch {
        // Preserve per-face fallback to fractionBox(face) when batch metadata lookup fails.
      }
    }

    const mapEvidence = (faces: Awaited<ReturnType<PersonRepository['getSplitEvidence']>>) =>
      Promise.all(
        faces.map(async (face) => ({
          assetId: face.assetId,
          faceId: face.faceId,
          box: await this.displayedFaceBox(face.assetId, face, assetById.get(face.assetId)),
        })),
      );

    const suggestions: PersonSplitSuggestionDto[] = [];
    for (const { candidate, person, total, faceIds } of qualifying) {
      const evidence = evidenceByPerson.get(candidate.personId);
      const [personEvidence, otherEvidence] = await Promise.all([
        mapEvidence(evidence?.person ?? []),
        mapEvidence(evidence?.other ?? []),
      ]);
      suggestions.push({
        person: mapPerson(person),
        faceCount: faceIds.length,
        totalFaceCount: total,
        distance: candidate.distance,
        personEvidence,
        otherEvidence,
      });
    }
    return { suggestions };
  }

  /**
   * FL-1385: answers whether a person is all one person.
   * - `split` moves the faces that look like someone else to a new, unnamed person now. Each move is a
   *   face correction like any other: it is kept in the correction history, survives recognition
   *   rebuilds, and merging the new person back undoes it;
   * - `same` never asks about this person again, `later` not for 30 days.
   */
  async setSplitVerdict(auth: AuthDto, dto: PersonSplitVerdictCreateDto): Promise<PersonSplitVerdictResponseDto> {
    await this.requirePerson(auth, Permission.PersonUpdate, dto.personId);
    const personId = dto.personId.toLowerCase();
    const candidate = await this.personRepository.getSplitCandidate(auth.user.id, personId);
    if (!candidate) {
      throw new NotFoundException('Split suggestion not found');
    }
    // an answer already given (in another tab, say) is not replaced by a banner that has not caught up:
    // "same person" stays "same person" until it is undone
    if (!candidate.open && dto.verdict !== 'same') {
      throw new ConflictException('This suggestion was already answered');
    }
    if (dto.verdict !== 'split') {
      const until = dto.verdict === 'same' ? 'infinity' : new Date(Date.now() + SPLIT_LATER_MS);
      await this.personRepository.setSplitDismissal(auth.user.id, personId, until);
      return { personId, verdict: dto.verdict, newPersonId: null, movedFaceCount: 0 };
    }

    // only faces that are still this person's, and that this account may move
    const { faceIds } = await this.personRepository.getSplitFaceCounts(personId, candidate.faceIds);
    const allowed = await this.checkAccess({ auth, permission: Permission.PersonCreate, ids: faceIds });
    const movable = faceIds.filter((id) => allowed.has(id));
    if (movable.length === 0) {
      throw new BadRequestException('None of these faces can be moved');
    }
    const created = await this.create(auth, {});
    // ponytail: one face at a time, as "Fix incorrect match" moves them, so each has its history entry;
    // batch the moves if splitting thousands of faces proves slow.
    try {
      for (const id of movable) {
        await this.reassignFacesById(auth, created.id, { id });
      }
    } catch (error) {
      // a split that fails halfway is put back, so the person is as they were and the answer can be given again
      const stranded = await this.undoPartialSplit(auth, personId, created.id);
      if (stranded === 0) {
        throw error;
      }
      // the faces could not be put back: say what did move, so the page shows it and offers its Undo.
      // The suggestion stays, for the faces that did not move.
      this.logger.error(`A split of ${personId} stopped with ${stranded} faces on ${created.id}: ${error}`);
      return { personId, verdict: 'split', newPersonId: created.id, movedFaceCount: stranded };
    }
    await this.personRepository.deleteSplitCandidate(auth.user.id, personId);
    return { personId, verdict: 'split', newPersonId: created.id, movedFaceCount: movable.length };
  }

  /**
   * FL-1385: takes back the part of a split that happened before it failed. Whether a face reached the
   * new person is read from the database, not counted: a move can fail after its write. Faces that moved
   * return by merging the new person into the one they came from (as the web's Undo does); a new person
   * no face reached is removed. Returns how many faces are still with the new person: 0 once it is undone.
   */
  private async undoPartialSplit(auth: AuthDto, personId: string, createdId: string): Promise<number> {
    try {
      if (!(await this.personRepository.hasFaces(createdId))) {
        await this.delete(auth, createdId);
        return 0;
      }
      const results = await this.mergePeople(auth, { ids: [personId, createdId] }, { unlimited: true });
      if (results.find(({ id }) => id === createdId)?.success) {
        return 0;
      }
    } catch (error) {
      this.logger.error(`The failed split of ${personId} could not be put back from ${createdId}: ${error}`);
    }
    const { total } = await this.personRepository.getSplitFaceCounts(createdId, []);
    return total;
  }

  /** FL-1385: undoes a "same" or "later" answer, so the person can be suggested again. */
  async deleteSplitVerdict(auth: AuthDto, dto: PersonSplitVerdictDeleteDto): Promise<void> {
    await this.requirePerson(auth, Permission.PersonUpdate, dto.personId);
    if (!(await this.personRepository.setSplitDismissal(auth.user.id, dto.personId.toLowerCase(), null))) {
      throw new NotFoundException('Split suggestion not found');
    }
  }

  private async acceptMergeSuggestion(
    auth: AuthDto,
    personId: string,
    suggestionId: string,
    confirmed?: boolean,
  ): Promise<PersonMergeVerdictResponseDto> {
    const [person, suggestion] = await Promise.all([
      this.findOrFail(auth, personId),
      this.findOrFail(auth, suggestionId),
    ]);
    const [survivor, merged] = person.name || !suggestion.name ? [person, suggestion] : [suggestion, person];
    const results = await this.mergePeople(auth, {
      ids: [survivor.personGroupId, merged.personGroupId],
      confirmed,
    });
    const result = results.find(({ id }) => id === merged.personGroupId);
    if (!result?.success) {
      throw new BadRequestException('These people could not be merged');
    }
    return {
      personId: survivor.personGroupId,
      suggestionId: merged.personGroupId,
      verdict: 'same',
      createdAt: new Date().toISOString(),
    };
  }

  /** Both people of a pair must be the user's own (and visible to this session), stored in id order. */
  private async requireMergePair(auth: AuthDto, { personId, suggestionId }: PersonMergeVerdictDeleteDto) {
    if (personId.toLowerCase() === suggestionId.toLowerCase()) {
      throw new BadRequestException('A merge suggestion pairs two different people');
    }
    await this.requirePerson(auth, Permission.PersonRead, personId);
    await this.requirePerson(auth, Permission.PersonRead, suggestionId);
    // uuids compare bytewise in Postgres, which is the order of their lowercase hex form
    const [first, second] = [personId.toLowerCase(), suggestionId.toLowerCase()];
    return first < second ? [first, second] : [second, first];
  }

  private async requireIgnoredPerson(auth: AuthDto, personId: string) {
    await this.requirePerson(auth, Permission.PersonRead, personId);
    return [personId.toLowerCase(), personId.toLowerCase()];
  }

  @OnEvent({ name: 'ConfigInit', workers: [FrameleafWorker.Microservices] })
  async onConfigInit({ newConfig }: ArgOf<'ConfigInit'>) {
    await this.findFacesAgainForNewModel(newConfig);
  }

  @OnEvent({ name: 'ConfigUpdate', workers: [FrameleafWorker.Microservices], server: true })
  async onConfigUpdate({ newConfig }: ArgOf<'ConfigUpdate'>) {
    await this.findFacesAgainForNewModel(newConfig);
  }

  /**
   * FL-1493: embeddings from two face models do not compare, so a new model is only used by finding every
   * face again. The model faces were last found with is remembered, which also catches a change made in a
   * config file or by a restore, where no settings save happens. While face recognition is off nothing is
   * remembered, so turning it on later still finds faces again. People and corrections are kept.
   */
  private async findFacesAgainForNewModel({ machineLearning }: SystemConfig) {
    if (!isFacialRecognitionEnabled(machineLearning)) {
      return;
    }
    const { modelName } = machineLearning.facialRecognition;
    const state = await this.systemMetadataRepository.get(SystemMetadataKey.FaceModelState);
    if (state?.modelName === modelName) {
      return;
    }
    if (state) {
      this.logger.log(`Face model changed from ${state.modelName} to ${modelName}: finding every face again`);
      // queued before the model is remembered: a crash between the two queues it again, never loses it
      await this.jobRepository.queue({ name: JobName.AssetDetectFacesQueueAll, data: { force: true } });
    }
    await this.systemMetadataRepository.set(SystemMetadataKey.FaceModelState, { modelName });
  }

  /** A deleted account's merge-suggestion verdicts and face correction history go with it (FL-57). */
  @OnEvent({ name: 'UserDelete' })
  async onUserDelete({ id }: ArgOf<'UserDelete'>) {
    await this.duringForkWrites('remove the people history of a deleted account', () =>
      this.personRepository.deleteForkPeopleData(id),
    );
  }

  /**
   * Merge-suggestion answers follow their people (FL-57): an answer about a person merged away or
   * rebuilt by recognition moves to whoever holds its anchor face now, and is dropped once its people
   * are gone or merged together. Like the other fork-owned writes this waits out a database handoff:
   * it is skipped then and the next run catches up.
   */
  private async reanchorMergeVerdicts(ownerId?: string) {
    await this.duringForkWrites('update merge-suggestion answers', () =>
      this.personRepository.reanchorMergeVerdicts(ownerId),
    );
  }

  /** Runs a fork-owned write; during a database handoff it is skipped with a warning (FL-57). */
  private async duringForkWrites<T>(what: string, write: () => Promise<T>): Promise<T | undefined> {
    try {
      return await write();
    } catch (error) {
      if (!(error instanceof ConflictException)) {
        throw error;
      }
      this.logger.warn(`Did not ${what} during a database handoff`);
      return undefined;
    }
  }

  /**
   * FL-57: records manual face decisions in the owner's correction history. Call it after the change,
   * so the entry anchors the face as it is now (its photo, the original's checksum and the box). During
   * a database handoff nothing is recorded and a warning is logged; the change itself stands.
   */
  async recordFaceCorrections(entries: FaceCorrectionInput[]): Promise<void> {
    await this.duringForkWrites('record face corrections', () => this.personRepository.recordFaceCorrections(entries));
  }

  /**
   * FL-57: generated descriptions and video captions that named these people, or were made of these
   * assets, may now name the wrong people. The refresh job works out which ones actually changed.
   */
  /**
   * FL-1790: asks for the owner's merge suggestions to be worked out again. The job waits a minute and
   * there is one waiting per owner, so an import or a run of corrections is one pass (see
   * `getNamedJobOptions`); that key alone decides what collapses.
   */
  private queueMergeCandidates(ownerId: string) {
    // outside the asking job's run: a run keeps one row per item and stage, so the second request of a
    // long recognition run would be dropped once the first refresh had finished
    return this.jobRepository.queueOutsideRun([
      { name: JobName.PersonCleanup, data: { mergeCandidatesOwnerId: ownerId } },
    ]);
  }

  private recordMergeCandidatesQueued(ownerId: string, now: number) {
    if (
      this.mergeCandidatesQueuedAt.size >= MERGE_CANDIDATES_DEBOUNCE_MAX_OWNERS &&
      !this.mergeCandidatesQueuedAt.has(ownerId)
    ) {
      const oldest = this.mergeCandidatesQueuedAt.keys().next().value;
      if (oldest !== undefined) {
        this.mergeCandidatesQueuedAt.delete(oldest);
      }
    }
    this.mergeCandidatesQueuedAt.delete(ownerId);
    this.mergeCandidatesQueuedAt.set(ownerId, now);
  }

  private clearMergeCandidatesRetry(ownerId: string) {
    const existing = this.mergeCandidatesRetryTimers.get(ownerId);
    if (existing !== undefined) {
      clearTimeout(existing);
      this.mergeCandidatesRetryTimers.delete(ownerId);
    }
  }

  private scheduleMergeCandidatesRetry(ownerId: string, attempt = 0) {
    if (this.shuttingDown || attempt >= MERGE_CANDIDATES_RETRY_DELAYS_MS.length) {
      return;
    }
    if (
      this.mergeCandidatesRetryTimers.has(ownerId) ||
      this.mergeCandidatesRetryTimers.size >= MERGE_CANDIDATES_DEBOUNCE_MAX_OWNERS
    ) {
      return;
    }
    const timer = setTimeout(() => {
      this.mergeCandidatesRetryTimers.delete(ownerId);
      if (this.shuttingDown) {
        return;
      }
      const now = Date.now();
      const last = this.mergeCandidatesQueuedAt.get(ownerId);
      if (last !== undefined && now - last < MERGE_CANDIDATES_DEBOUNCE_MS) {
        return;
      }
      void this.queueMergeCandidates(ownerId)
        .then(() => {
          this.recordMergeCandidatesQueued(ownerId, Date.now());
        })
        .catch((error) => {
          this.logger.warn(
            `Retry ${attempt + 1}/${MERGE_CANDIDATES_RETRY_DELAYS_MS.length} failed to queue merge candidates for ${ownerId}: ${error}`,
          );
          this.scheduleMergeCandidatesRetry(ownerId, attempt + 1);
        });
    }, MERGE_CANDIDATES_RETRY_DELAYS_MS[attempt]);
    timer.unref?.();
    this.mergeCandidatesRetryTimers.set(ownerId, timer);
  }

  private scheduleMergeCandidatesAfterCommit(ownerId: string) {
    return afterJobCommit(async () => {
      const now = Date.now();
      const last = this.mergeCandidatesQueuedAt.get(ownerId);
      if (last !== undefined && now - last < MERGE_CANDIDATES_DEBOUNCE_MS) {
        return;
      }
      this.recordMergeCandidatesQueued(ownerId, now);
      try {
        await this.queueMergeCandidates(ownerId);
        this.clearMergeCandidatesRetry(ownerId);
      } catch (error) {
        this.mergeCandidatesQueuedAt.delete(ownerId);
        this.scheduleMergeCandidatesRetry(ownerId, 0);
        throw error;
      }
    });
  }

  async refreshIdentities(
    ownerId: string,
    change: { personGroupIds?: string[]; assetIds?: string[] },
    options?: { deferMergeCandidates?: boolean },
  ) {
    // every face change comes through here: the people it touched may now pair up differently
    if (options?.deferMergeCandidates) {
      await this.scheduleMergeCandidatesAfterCommit(ownerId);
    } else {
      await this.queueMergeCandidates(ownerId);
    }
    const personGroupIds = [...new Set(change.personGroupIds)];
    const assetIds = [...new Set(change.assetIds)];
    if (personGroupIds.length === 0 && assetIds.length === 0) {
      return;
    }
    await this.jobRepository.queue({
      name: JobName.PersonIdentityRefresh,
      data: {
        ownerId,
        ...(personGroupIds.length > 0 && { personGroupIds }),
        ...(assetIds.length > 0 && { assetIds }),
      },
    });
  }

  /** FL-57: the owner's correction history for a person, newest first, a page at a time. */
  async getCorrectionHistory(
    auth: AuthDto,
    personGroupId: string,
    { page, size, withMerges }: PersonCorrectionSearchDto,
  ): Promise<PersonCorrectionsResponseDto> {
    await this.requirePerson(auth, Permission.PersonRead, personGroupId);
    const { items, hasNextPage } = await this.personRepository.getFaceCorrections(auth.user.id, personGroupId, {
      take: size,
      skip: (page - 1) * size,
      withMerges,
    });
    return { corrections: await this.mapCorrections(auth, items), hasNextPage };
  }

  /**
   * FL-57: undoes one manual face decision. It is reversed only while the face still stands as the
   * decision left it: the same original (checksum), a face at the anchored place, and the person or
   * state the decision gave it. Otherwise 409 with a `reason`: `already-undone`, `not-undoable`,
   * `source-changed`, `face-gone`, `face-changed` or `person-gone`.
   */
  async undoCorrection(auth: AuthDto, id: string): Promise<PersonCorrectionDto> {
    const entry = await this.personRepository.getFaceCorrection(auth.user.id, id);
    if (!entry) {
      throw new NotFoundException('Correction not found');
    }
    if (entry.undoneAt) {
      throw correctionConflict('already-undone', 'This change was already undone');
    }
    if (entry.action === 'partner-merge') {
      // FL-326: the merged faces move to a person of their own for the partner's person
      await BaseService.create(PartnerPeopleService, this).undoPartnerMerge(auth, entry);
      const [undone] = await this.mapCorrections(auth, [{ ...entry, undoneAt: new Date() }]);
      return undone;
    }
    if (!UNDOABLE_CORRECTIONS.has(entry.action) || !entry.assetId) {
      throw correctionConflict('not-undoable', 'This change cannot be undone');
    }

    const asset = await this.assetRepository.getById(entry.assetId);
    if (!asset || asset.deletedAt) {
      throw correctionConflict('face-gone', 'The photo of this face is no longer available');
    }
    if (!sameChecksum(entry.assetChecksum, asset.checksum)) {
      throw correctionConflict('source-changed', 'The original photo was replaced since this change');
    }

    const face = await this.findAnchoredFace(entry);
    if (!face) {
      throw correctionConflict('face-gone', 'This face is no longer detected');
    }
    await this.requireAccess({ auth, permission: Permission.PersonCreate, ids: [face.id] });

    const standing =
      entry.action === 'remove'
        ? face.deletedAt !== null
        : face.deletedAt === null && face.personGroupId === (entry.action === 'unassign' ? null : entry.toPersonId);
    if (!standing) {
      throw correctionConflict('face-changed', 'This face has changed since');
    }

    const restoreTo = entry.fromPersonId;
    if (entry.action !== 'remove' && restoreTo) {
      const previous = await this.personRepository.getByGroupId({ ownerId: auth.user.id, personGroupId: restoreTo });
      if (!previous) {
        throw correctionConflict('person-gone', 'The person this face belonged to no longer exists');
      }
    }

    // FL-38: the face is written only at the revision checked above, together with the history
    // entry, so an undo never overwrites a correction another view made meanwhile
    await this.partnerOriginRepository.withOriginEdit('asset', [face.assetId], [], async () => {
      const outcome = await this.personRepository.undoFaceCorrection(
        entry.id,
        { id: face.id, expectedRevision: face.updateId },
        entry.action === 'remove' ? { restore: true } : { personGroupId: restoreTo },
      );
      if (outcome === 'already-undone') {
        throw correctionConflict('already-undone', 'This change was already undone');
      }
      if (outcome === 'face-changed') {
        throw correctionConflict('face-changed', 'This face has changed since');
      }
      await this.partnerOriginRepository.markOverridden(
        'asset',
        [face.assetId],
        [AssetOriginField.Faces],
        auth.user.id,
      );
    });

    await this.refreshFeaturePhotos(auth.user.id, [restoreTo, face.personGroupId], face.id);
    await this.refreshIdentities(asset.ownerId, { assetIds: [asset.id] });
    await this.noteFaceEdit([face.assetId]);

    const [undone] = await this.mapCorrections(auth, [{ ...entry, faceId: face.id, undoneAt: new Date() }]);
    return undone;
  }

  /** The face a decision was about: the same row, or the face that replaced it at the anchored place. */
  private async findAnchoredFace(entry: FaceCorrection) {
    const faces = entry.assetId ? await this.personRepository.getAllFacesOfAsset(entry.assetId) : [];
    const same = faces.find(({ id }) => id === entry.faceId);
    if (same) {
      return same;
    }
    const [match] = matchAnchoredFaces([entry], faces);
    return match?.face;
  }

  /** People who lost their featured face to a change, or have none, get a new one. */
  private async refreshFeaturePhotos(ownerId: string, personGroupIds: (string | null)[], faceId: string) {
    const people: PersonId[] = [];
    for (const personGroupId of new Set(personGroupIds)) {
      if (!personGroupId) {
        continue;
      }
      const person = await this.personRepository.getByGroupId({ ownerId, personGroupId });
      if (person && (person.faceAssetId === null || person.faceAssetId === faceId)) {
        people.push(person);
      }
    }
    if (people.length > 0) {
      await this.createNewFeaturePhoto(people);
    }
  }

  private async mapCorrections(auth: AuthDto, entries: FaceCorrection[]): Promise<PersonCorrectionDto[]> {
    const personIds = [
      ...new Set(entries.flatMap(({ fromPersonId, toPersonId }) => [fromPersonId, toPersonId]).filter(isDefinedId)),
    ];
    const people = personIds.length > 0 ? await this.personRepository.getForMergePerson(personIds) : [];
    const names = new Map(
      people.filter(({ ownerId }) => ownerId === auth.user.id).map((person) => [person.personGroupId, person.name]),
    );
    const assetIds = [...new Set(entries.map(({ assetId }) => assetId).filter(isDefinedId))];
    const visible = await this.personRepository.getVisibleEvidenceAssetIds(
      auth.user.id,
      assetIds,
      getHiddenContentQueryOptions(auth),
    );

    const personRef = (id: string | null, snapshot: string | null) => {
      // a person suppressed while the session is not unlocked is not named (FL-37)
      if (!id || isSuppressedWhileLocked(auth, 'person', id)) {
        return null;
      }
      const current = names.get(id);
      return { id, name: current ?? snapshot ?? '', exists: current !== undefined };
    };

    const results: PersonCorrectionDto[] = [];
    for (const entry of entries) {
      const available = !!entry.assetId && visible.has(entry.assetId);
      const anchor = anchorBox(entry);
      results.push({
        id: entry.id,
        action: entry.action,
        createdAt: asDateTimeString(entry.createdAt) ?? '',
        undoneAt: asDateTimeString(entry.undoneAt) ?? null,
        fromPerson: personRef(entry.fromPersonId, entry.fromPersonName),
        toPerson: personRef(entry.toPersonId, entry.toPersonName),
        evidence:
          available && entry.assetId
            ? {
                assetId: entry.assetId,
                faceId: entry.faceId,
                box: anchor ? await this.displayedAnchorBox(entry.assetId, anchor) : null,
              }
            : null,
        evidenceRevoked: !!entry.assetId && !available,
        undoable: !entry.undoneAt && UNDOABLE_CORRECTIONS.has(entry.action),
      });
    }
    return results;
  }

  /** A face box as fractions of the photo as it is displayed, after its edits (as `mapFaces` does). */
  private async displayedFaceBox(
    assetId: string,
    face: FaceBoundingBoxRow,
    loaded?: Awaited<ReturnType<PersonRepository['getAssetsForFaceBoxes']>>[number],
  ): Promise<FaceEvidenceDto['box']> {
    try {
      const asset = loaded ?? (await this.assetRepository.getForFaces(assetId));
      const box = transformFaceBoundingBox(
        {
          boundingBoxX1: face.boundingBoxX1,
          boundingBoxY1: face.boundingBoxY1,
          boundingBoxX2: face.boundingBoxX2,
          boundingBoxY2: face.boundingBoxY2,
          imageWidth: face.imageWidth,
          imageHeight: face.imageHeight,
        },
        asset.edits ?? [],
        getDimensions(asset),
      );
      return fractionBox(box);
    } catch {
      return fractionBox(face);
    }
  }

  /** A normalized anchor box (0..1 of the detection image) as it is displayed now. */
  private displayedAnchorBox(assetId: string, anchor: NormalizedBox): Promise<FaceEvidenceDto['box']> {
    const scale = 10_000;
    return this.displayedFaceBox(assetId, {
      boundingBoxX1: anchor.x1 * scale,
      boundingBoxY1: anchor.y1 * scale,
      boundingBoxX2: anchor.x2 * scale,
      boundingBoxY2: anchor.y2 * scale,
      imageWidth: scale,
      imageHeight: scale,
    });
  }

  async reassignFaces(auth: AuthDto, personGroupId: string, dto: AssetFaceUpdateDto): Promise<PersonResponseDto[]> {
    await this.requirePerson(auth, Permission.PersonUpdate, personGroupId);
    const targetPerson = await this.findOrFail(auth, personGroupId);
    const targetHadNoFaces = !(await this.personRepository.hasFaces(targetPerson.personGroupId));

    const updatedResponses: PersonResponseDto[] = [];
    const featureRefreshQueue = new Map<string, PersonId>();
    const pendingCorrections: FaceCorrectionInput[] = [];
    const touchedAssetIds: string[] = [];

    await this.partnerOriginRepository.withOriginEdit(
      'asset',
      dto.data.map((entry) => entry.assetId),
      [],
      async () => {
        for (const item of dto.data) {
          const matchingFaces = await this.personRepository.getFacesByIds(
            [{ personGroupId: item.personId, assetId: item.assetId }],
            { viewingUserId: auth.user.id },
          );

          for (const face of matchingFaces) {
            await this.requireAccess({ auth, permission: Permission.PersonCreate, ids: [face.id] });
            if (targetPerson.faceAssetId === null) {
              featureRefreshQueue.set(personKey(targetPerson), targetPerson);
            }
            if (face.person && face.person.faceAssetId === face.id) {
              featureRefreshQueue.set(personKey(face.person), face.person);
            }

            await this.personRepository.reassignFace(face.id, targetPerson.personGroupId);
            pendingCorrections.push({
              ownerId: auth.user.id,
              actorId: auth.user.id,
              action: targetHadNoFaces ? 'new-person' : 'reassign',
              faceId: face.id,
              fromPersonId: face.personGroupId,
              toPersonId: targetPerson.personGroupId,
              fromPersonName: face.person?.name ?? null,
              toPersonName: targetPerson.name,
            });
            touchedAssetIds.push(face.assetId);
          }

          updatedResponses.push(mapPerson(targetPerson));
        }

        await this.recordFaceCorrections(pendingCorrections);
        await this.partnerOriginRepository.markOverridden(
          'asset',
          [...new Set(touchedAssetIds)],
          [AssetOriginField.Faces],
          auth.user.id,
        );
      },
    );

    if (featureRefreshQueue.size > 0) {
      await this.createNewFeaturePhoto(featureRefreshQueue.values().toArray());
    }
    await this.refreshIdentities(auth.user.id, { assetIds: touchedAssetIds });
    await this.noteFaceEdit(touchedAssetIds);
    return updatedResponses;
  }

  async reassignFacesById(auth: AuthDto, personGroupId: string, dto: FaceDto): Promise<PersonResponseDto> {
    await this.requirePerson(auth, Permission.PersonUpdate, personGroupId);
    await this.requireAccess({ auth, permission: Permission.PersonCreate, ids: [dto.id] });

    const faceRecord = await this.personRepository.getFaceById(dto.id, { viewingUserId: auth.user.id });
    const destinationPerson = await this.findOrFail(auth, personGroupId);
    const destinationHadNoFaces = !(await this.personRepository.hasFaces(destinationPerson.personGroupId));

    await this.partnerOriginRepository.withOriginEdit('asset', [faceRecord.assetId], [], async () => {
      await this.personRepository.reassignFace(faceRecord.id, destinationPerson.personGroupId);
      await this.recordFaceCorrections([
        {
          ownerId: auth.user.id,
          actorId: auth.user.id,
          action: destinationHadNoFaces ? 'new-person' : 'reassign',
          faceId: faceRecord.id,
          fromPersonId: faceRecord.personGroupId,
          toPersonId: destinationPerson.personGroupId,
          fromPersonName: faceRecord.person?.name ?? null,
          toPersonName: destinationPerson.name,
        },
      ]);
      await this.partnerOriginRepository.markOverridden(
        'asset',
        [faceRecord.assetId],
        [AssetOriginField.Faces],
        auth.user.id,
      );
    });

    if (destinationPerson.faceAssetId === null) {
      await this.createNewFeaturePhoto([destinationPerson]);
    }
    if (faceRecord.person && faceRecord.person.faceAssetId === faceRecord.id) {
      await this.createNewFeaturePhoto([faceRecord.person]);
    }

    await this.refreshIdentities(auth.user.id, { assetIds: [faceRecord.assetId] });
    await this.noteFaceEdit([faceRecord.assetId]);

    const refreshed = await this.findOrFail(auth, personGroupId);
    return mapPerson(refreshed);
  }

  async getFacesById(auth: AuthDto, dto: FaceSearchDto): Promise<AssetFaceResponseDto[]> {
    await this.requireAccess({ auth, permission: Permission.AssetRead, ids: [dto.id] });
    if (dto.withHidden) {
      await this.requireAccess({ auth, permission: Permission.AssetUpdate, ids: [dto.id] });
    }

    const faceRows = await this.personRepository.getFaces(dto.id, {
      viewingUserId: auth.user.id,
      isVisible: true,
      withHidden: dto.withHidden,
    });
    const assetRow = await this.assetRepository.getForFaces(dto.id);
    const dimensions = getDimensions(assetRow);

    return faceRows.map((row) => mapFaces(row, auth, assetRow.edits, dimensions));
  }

  async createNewFeaturePhoto(targets: PersonId[]): Promise<void> {
    const thumbnailJobs = await this.chooseFeaturePhotos(targets);
    await this.jobRepository.queueAll(thumbnailJobs);
  }

  async chooseFeaturePhotos(targets: PersonId[]): Promise<JobItem[]> {
    const label = targets.length > 1 ? 'people' : 'person';
    this.logger.debug(`Changing feature photos for ${targets.length} ${label}`);

    const queuedJobs: JobItem[] = [];
    for (const target of targets) {
      const bestFace = await this.personRepository.getBestFace(target.personGroupId, target.ownerId);
      if (bestFace) {
        await this.personRepository.update({
          ownerId: target.ownerId,
          personGroupId: target.personGroupId,
          faceAssetId: bestFace.id,
          isFeaturedFaceManual: false,
        });
        queuedJobs.push({
          name: JobName.PersonGenerateThumbnail,
          data: { ownerId: target.ownerId, personGroupId: target.personGroupId },
        });
      } else {
        await this.personRepository.update({
          ownerId: target.ownerId,
          personGroupId: target.personGroupId,
          faceAssetId: null,
          thumbnailPath: '',
        });
      }
    }

    return queuedJobs;
  }

  async getById(auth: AuthDto, personGroupId: string): Promise<PersonResponseDto> {
    await this.requirePerson(auth, Permission.PersonRead, personGroupId);
    const rawPerson = await this.findOrFail(auth, personGroupId);
    const mapped = await this.mapOwnPerson(auth, rawPerson);
    const relationships = await BaseService.create(PersonRelationshipService, this).forPerson(auth, personGroupId);
    return { ...mapped, relationships };
  }

  /**
   * FL-37: a person as their owner sees it, with the photo their featured face is in, so the
   * featured-photo picker can mark the current one. `findOrFail` reads only the caller's own
   * people. A person group can span a cluster's accounts, so the featured face may be on another
   * account's photo: only a photo the person's owner owns is named (the repository filters on it),
   * never one since trashed, hidden or moved to Locked, never a soft-deleted or invisible face, and,
   * as for the thumbnail, never one the session's NSFW setting hides.
   */
  private async mapOwnPerson(auth: AuthDto, person: Person, profile?: PersonProfile): Promise<PersonResponseDto> {
    const isOwner = person.ownerId === auth.user.id;
    const [featuredAssetId, details, categoryIds] = await Promise.all([
      this.featuredAssetId(auth, person),
      profile ?? this.personRepository.getProfile(person),
      // FL-874: categories are the owner's alone; every person read here is the caller's own, and this keeps it so
      isOwner ? this.personRepository.getPersonCategoryIds(person) : undefined,
    ]);
    // FL-856: only the person's owner sees who they are linked to
    const linkedUser = isOwner ? await BaseService.create(PersonLinkService, this).getLinkedUser(person) : undefined;
    return {
      ...mapPerson(person),
      featuredAssetId,
      deathDate: asDateString(details?.deathDate ?? null),
      // FL-1814: how sure each date is, so a client that saves one reads it back
      birthDatePrecision: details?.birthDatePrecision ?? null,
      deathDatePrecision: details?.deathDatePrecision ?? null,
      // FL-941: notes are the owner's alone; every person read here is the caller's own, and this keeps it so
      ...(isOwner && { notes: details?.notes ?? null, categoryIds, linkedUser }),
    };
  }

  private async featuredAssetId(auth: AuthDto, person: Person): Promise<string | null> {
    const faceId = person.faceAssetId;
    if (!faceId) {
      return null;
    }
    const asset = await this.personRepository.getFeaturedAsset(faceId, person.ownerId);
    if (
      !asset ||
      asset.deletedAt ||
      asset.visibility === AssetVisibility.Hidden ||
      isLockedAssetRow({ visibility: asset.visibility })
    ) {
      return null;
    }
    if (auth.hideNsfwAssets) {
      const allowed = await this.accessRepository.person.checkFaceOwnerAccess(
        auth.user.id,
        new Set([faceId]),
        auth.hiddenContent ?? true,
      );
      if (!allowed.has(faceId)) {
        return null;
      }
    }
    return asset.id;
  }

  async getStatistics(auth: AuthDto, personGroupId: string): Promise<PersonStatisticsResponseDto> {
    await this.requirePerson(auth, Permission.PersonRead, personGroupId);
    const queryOpts = {
      ...getHiddenContentQueryOptions(auth),
      ...getOthersRulesQueryOptions(auth),
    };
    return this.personRepository.getStatistics(personGroupId, auth.user.id, queryOpts);
  }

  async getThumbnail(
    auth: AuthDto,
    personGroupId: string,
    dto: PersonThumbnailDto = {},
  ): Promise<FileDownloadResponse> {
    await this.requirePerson(auth, Permission.PersonRead, personGroupId);

    const record = await this.personRepository.getByGroupId({ ownerId: auth.user.id, personGroupId });
    if (!record || !record.thumbnailPath) {
      throw new NotFoundException();
    }
    if (record.faceAssetId && !(await this.featuredAssetId(auth, record))) {
      throw new NotFoundException();
    }

    const versionMatches = Boolean(dto.updatedAt && dto.updatedAt === asDateTimeString(record.updatedAt));
    return new FileDownloadResponse({
      path: record.thumbnailPath,
      contentType: mimeTypes.lookup(record.thumbnailPath),
      cacheControl: versionMatches ? CacheControl.PrivateImmutable : CacheControl.PrivateWithoutCache,
    });
  }

  async create(auth: AuthDto, dto: PersonCreateDto): Promise<PersonResponseDto> {
    const newGroup = await this.personRepository.createGroup(auth.user.id);
    const inserted = await this.personRepository.create({
      ownerId: auth.user.id,
      personGroupId: newGroup.id,
      name: dto.name,
      birthDate: dto.birthDate,
      isHidden: dto.isHidden,
      isFavorite: dto.isFavorite,
      color: dto.color,
    });
    return mapPerson(inserted);
  }

  async update(auth: AuthDto, personGroupId: string, dto: PersonUpdateDto): Promise<PersonResponseDto> {
    await this.requirePerson(auth, Permission.PersonUpdate, personGroupId);

    const existing = await this.findOrFail(auth, personGroupId);
    const ownerId = existing.ownerId;
    const featureAssetId = dto.featureFaceAssetId;

    const birthDatePrecision = PersonService.lifeDatePrecision(dto.birthDate, dto.birthDatePrecision, 'birthDate');
    const deathDatePrecision = PersonService.lifeDatePrecision(dto.deathDate, dto.deathDatePrecision, 'deathDate');
    const normalizedNotes = dto.notes === undefined ? undefined : dto.notes?.trim() ? dto.notes : null;

    const existingProfile = await this.personRepository.getProfile(existing);
    if (dto.birthDate !== undefined || dto.deathDate !== undefined) {
      PersonService.requireLifeDatesInOrder(
        dto.birthDate === undefined ? existing.birthDate : dto.birthDate,
        dto.deathDate === undefined ? (existingProfile?.deathDate ?? null) : dto.deathDate,
      );
    }

    let selectedFaceId: string | undefined;
    if (featureAssetId) {
      await this.requireAccess({ auth, permission: Permission.AssetRead, ids: [featureAssetId] });
      const candidateFace = await this.personRepository.getForFeatureFaceUpdate({
        personGroupId,
        assetId: featureAssetId,
      });
      if (!candidateFace) {
        throw new BadRequestException('Invalid assetId for feature face or asset is offline');
      }
      if (isLockedAssetRow({ visibility: candidateFace.visibility })) {
        const message =
          candidateFace.ownerId === auth.user.id
            ? 'A Locked photo cannot be a featured photo'
            : 'Invalid assetId for feature face or asset is offline';
        throw new BadRequestException(message);
      }
      selectedFaceId = candidateFace.id;
    }

    await BaseService.create(PersonLinkService, this).prepareLinkChange(auth, existing, dto);

    const partnerPeople = BaseService.create(PartnerPeopleService, this);
    let latestProfile = existingProfile;

    const saved = await this.partnerOriginRepository.withPersonOrigin(ownerId, personGroupId, async () => {
      const manualFeatured =
        selectedFaceId && selectedFaceId !== existing.faceAssetId ? { isFeaturedFaceManual: true } : {};
      const updatedRow = await this.personRepository.update({
        ownerId,
        personGroupId,
        faceAssetId: selectedFaceId,
        ...manualFeatured,
        name: dto.name,
        birthDate: dto.birthDate,
        isHidden: dto.isHidden,
        isFavorite: dto.isFavorite,
        color: dto.color,
        linkedUserId: dto.linkedUserId,
      });

      const hasProfileUpdate =
        dto.deathDate !== undefined ||
        normalizedNotes !== undefined ||
        birthDatePrecision !== undefined ||
        deathDatePrecision !== undefined;

      if (hasProfileUpdate) {
        latestProfile = await this.personRepository.upsertProfile(
          { ownerId, personGroupId },
          {
            deathDate: dto.deathDate,
            notes: normalizedNotes,
            birthDatePrecision,
            deathDatePrecision,
          },
        );
      }

      await partnerPeople.noteEdit(ownerId, personGroupId, dto);
      return updatedRow;
    });

    const coreFieldsChanged =
      existing.name !== saved.name ||
      asDateString(existing.birthDate) !== asDateString(saved.birthDate) ||
      existing.isHidden !== saved.isHidden ||
      existing.isFavorite !== saved.isFavorite ||
      existing.color !== saved.color ||
      existing.faceAssetId !== saved.faceAssetId;

    if (coreFieldsChanged) {
      await this.eventRepository.emit('PersonChanged', { ownerId, personGroupId });
    }
    if (!existing.name && saved.name) {
      await this.eventRepository.emit('PersonNamed', { ownerId, personGroupId });
    }

    if (featureAssetId) {
      // the owner is waiting to see the photo they chose: ahead of the thumbnail backlog
      await this.jobRepository.queue({
        name: JobName.PersonGenerateThumbnail,
        data: { ownerId, personGroupId, onDemand: true },
      });
    }

    if (PartnerPeopleService.touchesFollowedFields(dto)) {
      await partnerPeople.propagatePerson(ownerId, personGroupId);
    }
    if (saved.name && (saved.name !== existing.name || (existing.isHidden && !saved.isHidden))) {
      await this.shareFamilyName({ ownerId, personGroupId }, existing.name);
    }

    const identityTextChanged =
      (dto.name !== undefined && dto.name !== existing.name) ||
      (dto.isHidden !== undefined && dto.isHidden !== existing.isHidden);
    if (identityTextChanged) {
      const affectedAssets = await this.workflowPersonAssets(ownerId, [personGroupId]);
      await this.queueFaceSidecars(affectedAssets);
      await this.refreshIdentities(ownerId, { personGroupIds: [personGroupId] });
    }

    return this.mapOwnPerson(auth, saved, latestProfile ?? { deathDate: null, notes: null });
  }

  /** What `update` does after a rename, for people whose name was saved another way (from iCloud or their family). */
  async onPeopleNamed(ownerId: string, personGroupIds: string[], { renamed = false } = {}): Promise<void> {
    if (personGroupIds.length === 0) {
      return;
    }
    const partnerPeople = BaseService.create(PartnerPeopleService, this);
    for (const personGroupId of personGroupIds) {
      try {
        await this.eventRepository.emit('PersonChanged', { ownerId, personGroupId });
        if (!renamed) {
          await this.eventRepository.emit('PersonNamed', { ownerId, personGroupId });
        }
        await partnerPeople.propagatePerson(ownerId, personGroupId);
        await this.shareFamilyName({ ownerId, personGroupId });
      } catch (error) {
        // the name is saved: the other people still get theirs
        this.logger.warn(`Could not finish naming person ${personGroupId}: ${error}`);
      }
    }
    await this.queueFaceSidecars(await this.workflowPersonAssets(ownerId, personGroupIds));
    await this.refreshIdentities(ownerId, { personGroupIds });
  }

  /**
   * People who share face recognition see the same named faces: a new name reaches every member who has not named that
   * person, and a rename every member who still uses the old name. A name a member chose themselves stays.
   */
  private async shareFamilyName(person: PersonId, previousName = ''): Promise<void> {
    try {
      if (previousName) {
        await this.onFamilyNamed(await this.personRepository.renameFamilyNames(person, previousName), {
          renamed: true,
        });
      }
      await this.onFamilyNamed(await this.personRepository.fillFamilyNames({ personGroupId: person.personGroupId }));
    } catch (error) {
      // the owner's own name is saved either way
      this.logger.warn(`Could not share the name of person ${person.personGroupId}: ${error}`);
    }
  }

  private async onFamilyNamed(people: PersonId[], options?: { renamed: boolean }): Promise<void> {
    const partnerPeople = BaseService.create(PartnerPeopleService, this);
    for (const [ownerId, owned] of Object.entries(groupBy(people, 'ownerId'))) {
      const personGroupIds = owned.map(({ personGroupId }) => personGroupId);
      for (const personGroupId of personGroupIds) {
        // a partner's copy keeps this name instead of going back to the partner's
        await partnerPeople.noteEdit(ownerId, personGroupId, { name: '' });
      }
      await this.onPeopleNamed(ownerId, personGroupIds, options);
    }
  }

  /** Once: names the people recognition groups already shared before names were shared too. */
  private async shareExistingFamilyNames(): Promise<void> {
    const state = await this.systemMetadataRepository.get(SystemMetadataKey.PeopleCareState);
    if (state?.familyNamesAt) {
      return;
    }
    await this.onFamilyNamed(await this.personRepository.fillFamilyNames());
    await this.systemMetadataRepository.set(SystemMetadataKey.PeopleCareState, {
      ...state,
      familyNamesAt: new Date().toISOString(),
    });
  }

  /**
   * FL-1814: the precision stored with a date that is being set: null (the exact day) when none is sent, the one
   * sent when it fits the date, and nothing to change when the date is not being set. Refuses a precision sent
   * without its date, or with a date that is not where its month or year starts.
   */
  private static lifeDatePrecision(
    date: string | null | undefined,
    precision: LifeDatePrecision | null | undefined,
    field: 'birthDate' | 'deathDate',
  ): LifeDatePrecision | null | undefined {
    if (date === undefined) {
      if (precision) {
        throw new BadRequestException(`${field}Precision goes with a ${field}`);
      }
      return undefined;
    }
    if (date === null && precision) {
      // a precision with no date would silently clear the date instead
      throw new BadRequestException(`${field}Precision goes with a ${field}`);
    }
    if (!date || !precision) {
      return null;
    }
    if (!isLifeDatePeriodStart(date.slice(0, 10), precision)) {
      throw new BadRequestException(`${field} must be where that ${precision === 'month' ? 'month' : 'year'} starts`);
    }
    return precision;
  }

  /** FL-864: refuses a date of passing before the date of birth. Either may be missing. */
  private static requireLifeDatesInOrder(birthDate: Date | string | null, deathDate: Date | string | null) {
    const born = asDateString(birthDate)?.slice(0, 10);
    const died = asDateString(deathDate)?.slice(0, 10);
    if (born && died && died < born) {
      throw new BadRequestException('The date of passing cannot be before the date of birth');
    }
  }

  async delete(auth: AuthDto, id: string): Promise<void> {
    await this.requirePerson(auth, Permission.PersonDelete, id);
    await this.removeAllPersonGroups([id], auth.user.id);
  }

  async updateAll(auth: AuthDto, dto: PeopleUpdateDto): Promise<BulkIdResponseDto[]> {
    const outcomes: BulkIdResponseDto[] = [];

    for (const entry of dto.people) {
      try {
        await this.update(auth, entry.id, {
          isHidden: entry.isHidden,
          name: entry.name,
          birthDate: entry.birthDate,
          featureFaceAssetId: entry.featureFaceAssetId,
          isFavorite: entry.isFavorite,
          deathDate: entry.deathDate,
          notes: entry.notes,
          birthDatePrecision: entry.birthDatePrecision,
          deathDatePrecision: entry.deathDatePrecision,
        });
        outcomes.push({ id: entry.id, success: true });
      } catch (error: any) {
        this.logger.error(`Unable to update ${entry.id} : ${error}`, error?.stack);
        outcomes.push({ id: entry.id, success: false, error: BulkIdErrorReason.UNKNOWN });
      }
    }

    return outcomes;
  }

  async deleteAll(auth: AuthDto, dto: BulkIdsDto): Promise<void> {
    await this.requireAccess({ auth, permission: Permission.PersonDelete, ids: dto.ids });
    await this.removeAllPersonGroups(dto.ids, auth.user.id);
  }

  @Chunked()
  private async removeAllPersonGroups(groupIds: string[], ownerId?: string): Promise<void> {
    if (groupIds.length === 0) {
      return;
    }

    const impactedAssets = ownerId ? await this.workflowPersonAssets(ownerId, groupIds) : [];
    const deletedRows = await this.personRepository.delete(groupIds, ownerId);

    await this.emitAssetsChanged(impactedAssets);
    await this.queueFaceSidecars(impactedAssets);
    await this.cleanupRemovedPeople(deletedRows, ownerId);
  }

  async cleanupRemovedPeople(removed: Array<{ thumbnailPath: string }>, ownerId?: string): Promise<void> {
    await this.forgetRemovedPeople(removed, ownerId);
    await this.personRepository.deleteEmptyGroups();
  }

  private async forgetRemovedPeople(removed: Array<{ thumbnailPath: string }>, ownerId?: string): Promise<void> {
    // never unlinked here: a copy of the person may show the same file, which FileDelete then keeps
    const files = removed.map((row) => row.thumbnailPath).filter(Boolean);
    if (files.length > 0) {
      await this.jobRepository.queue({ name: JobName.FileDelete, data: { files } });
    }
    await this.reanchorMergeVerdicts(ownerId);
    this.logger.debug(`Deleted ${removed.length} people`);
  }

  @OnJob({ name: JobName.PersonCleanup, queue: QueueName.BackgroundTask })
  async handlePersonCleanup(job: JobOf<JobName.PersonCleanup> = {}): Promise<JobStatus> {
    if (job.mergeCandidatesOwnerId) {
      const ownerId = job.mergeCandidatesOwnerId;
      // merges leave the group of whoever was merged away to this
      await this.personRepository.deleteEmptyGroups();
      await this.reanchorMergeVerdicts(ownerId);
      const { machineLearning } = await this.getConfig({ withCache: true });
      await this.duringForkWrites('work out merge suggestions', () =>
        this.personRepository.refreshMergeCandidates(ownerId, machineLearning.facialRecognition.maxDistance),
      );
      return JobStatus.Success;
    }

    const facelessPeople = await this.personRepository.getAllWithoutFaces();
    await this.removeAllPersonGroups(facelessPeople.map((row) => row.personGroupId));

    const emptyGroupsDeleted = await this.personRepository.deleteEmptyGroups();
    const orphanedClustersDeleted = await this.personRepository.deleteOrphanedClusterGroups();
    this.logger.debug(
      `Deleted ${emptyGroupsDeleted} empty person groups and ${orphanedClustersDeleted} orphaned cluster groups`,
    );

    const staleCutoff = new Date(Date.now() - SUMMARY_ABANDONED_AFTER_MS);
    await this.personRepository.deleteSummariesComputedBefore(staleCutoff);
    await this.personResetRepository.deleteResetsBefore(
      new Date(Date.now() - PERSON_RESET_UNDO_DAYS * 24 * 60 * 60 * 1000),
    );
    await this.shareExistingFamilyNames();
    await this.refreshPoorMainPhotos();
    await this.refreshMergeCandidates();
    await this.refreshSplitCandidates();

    return JobStatus.Success;
  }

  /**
   * FL-1384: works out each account's merge candidates again, on nights when a face was added, moved or
   * changed since the last time (and the first night). Answers the owner already gave keep applying
   * when the suggestions are read.
   */
  private async refreshMergeCandidates() {
    const state = await this.systemMetadataRepository.get(SystemMetadataKey.PeopleCareState);
    const { machineLearning } = await this.getConfig({ withCache: true });
    const { maxDistance } = machineLearning.facialRecognition;
    // the stored pairs were kept under the distance of that night: a wider one since can add pairs
    const incremental = Boolean(state?.mergeCandidatesAt && (state.mergeCandidatesDistance ?? 0) >= maxDistance);
    const since = incremental ? careSince(state!.mergeCandidatesAt!) : undefined;
    if (since && !(await this.personRepository.hasFaceChangesSince(since))) {
      return;
    }
    const mergeCandidatesAt = new Date().toISOString();
    const ownerIds = since
      ? await this.personRepository.getPersonOwnerIdsWithFaceChangesSince(since)
      : await this.personRepository.getPersonOwnerIds();
    let pairs = 0;
    for (const ownerId of ownerIds) {
      pairs += await this.personRepository.refreshMergeCandidates(ownerId, maxDistance);
      advanceJobProgress(1);
    }
    // read again: the main photo pass above may have set its own date meanwhile
    const latest = await this.systemMetadataRepository.get(SystemMetadataKey.PeopleCareState);
    await this.systemMetadataRepository.set(SystemMetadataKey.PeopleCareState, {
      ...latest,
      mergeCandidatesAt,
      mergeCandidatesDistance: maxDistance,
    });
    this.logger.debug(`Found ${pairs} pairs of people that may be the same person`);
  }

  /**
   * FL-1385: looks for people who hold the faces of two different people, on nights when a face was
   * added, moved or changed since the last time (then only among the people it happened to; the first
   * night, everyone). A sample of each person's faces is split in two (`findFaceSplit`); when the two
   * groups look like different people, all the person's faces nearer the smaller group are stored as the
   * faces that may be someone else. An answer the owner gave stays with the person.
   */
  private async refreshSplitCandidates() {
    const state = await this.systemMetadataRepository.get(SystemMetadataKey.PeopleCareState);
    const { machineLearning } = await this.getConfig({ withCache: true });
    const { maxDistance } = machineLearning.facialRecognition;
    // a changed recognition distance moves the line between one person and two: everyone is checked again
    const since =
      state?.splitCandidatesAt && state.splitCandidatesDistance === maxDistance
        ? careSince(state.splitCandidatesAt)
        : undefined;
    if (since && !(await this.personRepository.hasFaceChangesSince(since))) {
      return;
    }
    const splitCandidatesAt = new Date().toISOString();
    const minDistance = maxDistance + FACE_SPLIT_MARGIN;
    const people = await this.personRepository.getPeopleForSplitCheck(FACE_SPLIT_MIN_FACES * 2, since);
    let found = 0;
    for (const { ownerId, personGroupId } of people) {
      const faces = await this.personRepository.getFaceEmbeddings(personGroupId, FACE_SPLIT_SAMPLE);
      const split = findFaceSplit(
        faces.map(({ embedding }) => JSON.parse(embedding) as number[]),
        { minDistance },
      );
      const faceIds = split
        ? await this.personRepository.getFacesNearerTo(
            personGroupId,
            JSON.stringify(split.centres.smaller),
            JSON.stringify(split.centres.larger),
          )
        : [];
      if (split && faceIds.length >= FACE_SPLIT_MIN_FACES) {
        await this.personRepository.upsertSplitCandidate({
          ownerId,
          personId: personGroupId,
          faceIds,
          distance: split.distance,
        });
        found++;
      } else {
        await this.personRepository.deleteSplitCandidate(ownerId, personGroupId, { keepAnswered: true });
      }
      // Without this a first pass over many people hits the job's limit, saves nothing and restarts every night
      advanceJobProgress(1);
    }
    const latest = await this.systemMetadataRepository.get(SystemMetadataKey.PeopleCareState);
    await this.systemMetadataRepository.set(SystemMetadataKey.PeopleCareState, {
      ...latest,
      splitCandidatesAt,
      splitCandidatesDistance: maxDistance,
    });
    this.logger.debug(`Checked ${people.length} people for two people held as one; ${found} may be`);
  }

  /**
   * FL-1383: a main photo that is sideways, cut off by the frame or tiny gives way to the person's best
   * face when that one passes the same checks. One the owner picked is never replaced. Where nothing
   * better exists a sideways face keeps its place and its thumbnail is made again, once, so the
   * thumbnail job can turn it upright (thumbnails made from now on are turned as they are made).
   */
  private async refreshPoorMainPhotos() {
    const state = await this.systemMetadataRepository.get(SystemMetadataKey.PeopleCareState);
    const { machineLearning } = await this.getConfig({ withCache: true });
    // the one pass is spent only once faces are on, since the thumbnail job needs the face detector
    // ponytail: a detector that is on but away that night still spends it; record the pass per person
    // from the thumbnail job if that leaves sideways thumbnails behind.
    const firstPass = !state?.uprightPassAt && isFacialRecognitionEnabled(machineLearning);
    const people = await this.personRepository.getPeopleWithPoorMainPhoto();
    const jobs: JobItem[] = [];
    let replaced = 0;
    for (const { ownerId, personGroupId, faceId, manual, sideways } of people) {
      const best = manual ? undefined : await this.personRepository.getBestFace(personGroupId, ownerId);
      if (best && !best.poor && best.id !== faceId) {
        // only while the main photo is still the automatic one read above: the owner may pick one meanwhile
        if (await this.personRepository.replaceAutomaticFeaturedFace({ ownerId, personGroupId }, faceId, best.id)) {
          jobs.push({ name: JobName.PersonGenerateThumbnail, data: { ownerId, personGroupId } });
          replaced++;
        }
      } else if (sideways && firstPass) {
        jobs.push({ name: JobName.PersonGenerateThumbnail, data: { ownerId, personGroupId } });
      }
      advanceJobProgress(1);
    }
    await this.jobRepository.queueAll(jobs);
    if (firstPass) {
      await this.systemMetadataRepository.set(SystemMetadataKey.PeopleCareState, {
        ...state,
        uprightPassAt: new Date().toISOString(),
      });
    }
    this.logger.debug(`Replaced ${replaced} poor main photos of ${people.length}; ${jobs.length} thumbnails queued`);
  }

  @OnJob({ name: JobName.AssetDetectFacesQueueAll, queue: QueueName.FaceDetection })
  async handleQueueDetectFaces(job: JobOf<JobName.AssetDetectFacesQueueAll>): Promise<JobStatus> {
    const { machineLearning } = await this.getConfig({ withCache: false });
    if (!isFacialRecognitionEnabled(machineLearning)) {
      deferJobUntilDependency('workload-disabled');
      return JobStatus.Skipped;
    }

    await this.personRepository.markFaceFolderExcludedDetected();

    const selection = this.assetJobRepository.selectionForDetectFacesJob(job.force).clearOrderBy();
    await this.jobRepository.queueSelection(
      JobName.AssetDetectFaces,
      selection,
      ...processingSetAsideOverride(job.force, job.includeSetAside),
    );

    if (job.force === undefined) {
      await this.jobRepository.queue({ name: JobName.PersonCleanup });
    }

    return JobStatus.Success;
  }

  /** Whether either a local ML worker or a ready V3 desktop helper can run eye-score landmarks. */
  private async canRunEyeScores(): Promise<boolean> {
    if (this.machineLearningRepository.hasLocalEyeScoreWorker()) {
      return true;
    }
    if (
      typeof this.machineLearningRepository.faceEyeScores === 'function' &&
      typeof this.machineLearningRepository.selectV3DesktopPool === 'function' &&
      typeof this.userRepository?.getList === 'function'
    ) {
      try {
        const users = (await this.userRepository.getList()) ?? [];
        const probeSelection: MlSelection = {
          destinationId: 'eye-score-readiness-probe',
          kind: MlDestinationKind.Local,
          workload: MlWorkload.Face,
          endpoint: { url: '' },
          record: () => {},
        };
        for (const user of users) {
          const pooled = await this.machineLearningRepository.selectV3DesktopPool(probeSelection, {
            workloadKey: 'face-eye-score',
            modelName: 'buffalo_l-landmarks',
            jobId: JobName.FaceEyeScoreQueueAll,
            ownerId: user.id,
            requireReady: true,
          });
          if (pooled.desktopTask) {
            return true;
          }
        }
        return false;
      } catch {
        return false;
      }
    }
    return false;
  }

  /** FL-863: photos whose faces have no eye scores yet, a Clients shoot's photos first. */
  @OnJob({ name: JobName.FaceEyeScoreQueueAll, queue: QueueName.FaceDetection })
  async handleQueueFaceEyeScores({ force }: JobOf<JobName.FaceEyeScoreQueueAll>): Promise<JobStatus> {
    const { machineLearning } = await this.getConfig({ withCache: false });
    if (!isFacialRecognitionEnabled(machineLearning) || !machineLearning.eyeScores.enabled) {
      return JobStatus.Skipped;
    }
    if (!(await this.canRunEyeScores())) {
      return JobStatus.Skipped;
    }
    for (const inShoot of [true, false]) {
      await this.jobRepository.queueSelection(
        JobName.FaceEyeScore,
        this.assetJobRepository.selectionForFaceEyeScores({ force, inShoot, version: EYE_SCORE_VERSION }),
        {},
        undefined,
        `${JobName.FaceEyeScore}:${inShoot ? 'shoot' : 'library'}`,
      );
    }
    return JobStatus.Success;
  }

  /**
   * FL-863: eyes open and eye sharpness for one photo's faces, from their stored boxes on the preview faces were
   * found in, by this server's own machine learning (the landmark step is a few milliseconds a face). A worker
   * that can't score eyes yet leaves the faces unscored; the nightly run picks them up later.
   */
  @OnJob({ name: JobName.FaceEyeScore, queue: QueueName.FaceDetection })
  async handleFaceEyeScore({ id }: JobOf<JobName.FaceEyeScore>): Promise<JobStatus> {
    const { machineLearning } = await this.getConfig({ withCache: true });
    if (!isFacialRecognitionEnabled(machineLearning) || !machineLearning.eyeScores.enabled) {
      return JobStatus.Skipped;
    }
    // Only the original, owner, visibility and lock are fenced: a regenerated preview changes no eyes.
    await this.jobRepository.guardAssetSource(id, { derivatives: false });
    const asset = await this.assetJobRepository.getForDetectFacesJob(id);
    const preview = asset?.files[0];
    const faces = asset?.faces.filter((face) => !face.deletedAt && face.eyeScoreVersion !== EYE_SCORE_VERSION) ?? [];
    if (!preview || faces.length === 0) {
      return JobStatus.Skipped;
    }
    const { width, height } = await this.mediaRepository.getImageMetadata(preview.path);
    const boxes = faces.map((face): [number, number, number, number] => {
      const x = width / (face.imageWidth || width);
      const y = height / (face.imageHeight || height);
      return [face.boundingBoxX1 * x, face.boundingBoxY1 * y, face.boundingBoxX2 * x, face.boundingBoxY2 * y];
    });
    const valid = boxes.map(([x1, y1, x2, y2]) => x1 < x2 && y1 < y2);
    const invalidFaces = faces.filter((_, index) => !valid[index]);
    if (!valid.includes(true)) {
      await this.personRepository.updateEyeScores(
        invalidFaces.map((face) => ({ id: face.id, eyesOpen: null, eyeSharpness: null })),
        EYE_SCORE_VERSION,
      );
      return JobStatus.Success;
    }
    let scores;
    try {
      let desktopSelection = null;
      if (
        typeof this.machineLearningRepository.faceEyeScores === 'function' &&
        typeof this.machineLearningRepository.selectV3DesktopPool === 'function' &&
        typeof this.mlDestinationRepository?.getAll === 'function'
      ) {
        try {
          const routed = await this.selectRoutedMlDestination({
            workload: MlWorkload.Face,
            jobId: id,
            jobName: JobName.FaceEyeScore,
          });
          const pooled = await this.machineLearningRepository.selectV3DesktopPool(routed, {
            workloadKey: 'face-eye-score',
            modelName: 'buffalo_l-landmarks',
            sourceAssetId: id,
            requireReady: true,
          });
          if (pooled.desktopTask) {
            desktopSelection = pooled;
          }
        } catch {
          // Fall back cleanly to instance-local eye scoring when no desktop helper is ready.
        }
      }
      const validBoxes = boxes.filter((_, index) => valid[index]);
      const signal = jobSignal();
      if (desktopSelection) {
        try {
          scores = await this.machineLearningRepository.faceEyeScores(desktopSelection, preview.path, validBoxes);
        } catch (desktopError) {
          if (
            desktopError instanceof JobDependencyUnavailable ||
            desktopError instanceof EyeScoresUnavailableError ||
            signal?.aborted ||
            !this.machineLearningRepository.hasLocalEyeScoreWorker()
          ) {
            throw desktopError;
          }
          this.logger.warn(
            `Desktop eye scoring failed for asset ${id}; falling back to local worker: ${desktopError instanceof Error ? desktopError.message : String(desktopError)}`,
          );
          scores = await this.machineLearningRepository.faceEyeScoresLocal(
            preview.path,
            validBoxes,
            ...(signal ? [signal] : []),
          );
        }
      } else {
        scores = await this.machineLearningRepository.faceEyeScoresLocal(
          preview.path,
          validBoxes,
          ...(signal ? [signal] : []),
        );
      }
    } catch (error) {
      if (error instanceof EyeScoresUnavailableError) {
        this.logger.debug(`Eye scores skipped for asset ${id}: ${error.message}`);
        return JobStatus.Skipped;
      }
      throw error;
    }
    const scored = faces.filter((_, index) => valid[index]);
    await publishJobResult(() =>
      this.personRepository.updateEyeScores(
        [
          ...scored.map((face, index) => ({ id: face.id, ...scores[index] })),
          ...invalidFaces.map((face) => ({ id: face.id, eyesOpen: null, eyeSharpness: null })),
        ],
        EYE_SCORE_VERSION,
      ),
    );
    return JobStatus.Success;
  }

  @OnJob({ name: JobName.AssetDetectFaces, queue: QueueName.FaceDetection })
  async handleDetectFaces(job: JobOf<JobName.AssetDetectFaces>): Promise<JobStatus> {
    const { id: assetId, preserveImportedFaces, onThisServer } = job;
    const { machineLearning } = await this.getConfig({ withCache: true });
    if (!isFacialRecognitionEnabled(machineLearning)) {
      deferJobUntilDependency('workload-disabled');
      return JobStatus.Skipped;
    }

    await this.jobRepository.guardAssetSource(assetId);
    const asset = await this.assetJobRepository.getForDetectFacesJob(assetId);
    if (!asset) {
      const removed = await this.assetJobRepository.isGone(assetId);
      return removed ? JobStatus.Skipped : jobFailed(PHOTO_NOT_READY);
    }

    if (asset.visibility === AssetVisibility.Hidden) {
      return JobStatus.Skipped;
    }

    if (asset.isFaceFolderExcluded) {
      await this.assetRepository.upsertJobStatus({ assetId: asset.id, facesRecognizedAt: new Date() });
      return JobStatus.Skipped;
    }

    const origin = await this.partnerOriginRepository.getOrigin('asset', assetId);
    const inheritsPartnerFaces =
      Boolean(origin?.sourceId && origin.following && !origin.overriddenFields.includes(AssetOriginField.Faces)) &&
      Boolean(await this.partnerOriginRepository.getLiveSourceId(assetId)) &&
      !(await this.personRepository.getFaceFolderExcludedAssetIds([origin!.sourceId!])).has(origin!.sourceId!);

    if (inheritsPartnerFaces) {
      if (asset.faces.length === 0) {
        await this.propagateFaces([origin!.sourceId!]);
      } else {
        await this.assetRepository.upsertJobStatus({ assetId: asset.id, facesRecognizedAt: new Date() });
      }
      return JobStatus.Skipped;
    }

    const preview = asset.files[0];
    if (
      preview &&
      !onThisServer &&
      !preserveImportedFaces &&
      (await cloudLibraryDestination(this.mlDestinationRepository, MlWorkload.Face))
    ) {
      const ownerInfo = await this.assetJobRepository.getForImageEnrichment(asset.id);
      if (ownerInfo && !(await this.keepsPhotosHome(ownerInfo.ownerId))) {
        await this.cloudLibraryQueue.add({
          assetId: asset.id,
          ownerId: ownerInfo.ownerId,
          workload: 'face',
        });
        return JobStatus.Skipped;
      }
    }

    const run = await this.withMlPreview(assetId, preview?.path, async (previewPath, ephemeral) => {
      const ownerId = await this.assetJobRepository.getOwnerId(asset.id);
      const destination = onThisServer
        ? await this.selectMlDestination({
            workload: MlWorkload.Face,
            jobId: assetId,
            jobName: JobName.AssetDetectFaces,
            destinationId: await homeMlDestinationId(this.mlDestinationRepository, MlWorkload.Face),
            ownerId,
          })
        : await this.selectRoutedMlDestination({
            workload: MlWorkload.Face,
            jobId: assetId,
            jobName: JobName.AssetDetectFaces,
            ownerId,
          });

      const detectionParams = {
        ...machineLearning.facialRecognition,
        ...(machineLearning.eyeScores.enabled ? { eyeScores: true } : {}),
      };
      const detected = await this.machineLearningRepository.detectFaces(destination, previewPath, detectionParams);
      this.logger.debug(`${detected.faces.length} faces detected in ${previewPath}`);

      await this.publishDetectedFaces(
        asset.id,
        {
          previewPath,
          ephemeral,
          checksum: asset.checksum.toString('hex'),
          imageWidth: detected.imageWidth,
          imageHeight: detected.imageHeight,
          faces: detected.faces,
        },
        preserveImportedFaces,
        { adoptInlineEyeScores: machineLearning.eyeScores.enabled },
      );

      return JobStatus.Success;
    });

    if (run.status === 'no-preview') {
      if (await this.jobRepository.previewMayArrive(assetId)) {
        deferJobUntilDependency('source-unavailable');
      }
      return JobStatus.Skipped;
    }
    if (run.status === 'unavailable') {
      return JobStatus.Skipped;
    }
    return run.value;
  }

  /**
   * Store the faces detected in one photo, the same way for this server's own detection and a Frameleaf
   * Cloud result (FL-455): faces at the place of an existing one keep its identity and decisions, new ones
   * are added and recognised, and machine-learning faces no longer found are removed unless a decision holds
   * them. Refused when the original or the preview the faces were found in changed since.
   */
  async publishDetectedFaces(
    id: string,
    detection: {
      previewPath: string;
      /** FL-2033: true when the preview was made on the fly for an on-demand library and is not stored in `asset_file`. */
      ephemeral?: boolean;
      /** The original's checksum (hex) when the faces were detected. */
      checksum: string;
      imageWidth: number;
      imageHeight: number;
      faces: Array<{
        boundingBox: { x1: number; y1: number; x2: number; y2: number };
        embedding: string;
        eyesOpen?: number | null;
        eyeSharpness?: number | null;
      }>;
    },
    preserveImportedFaces?: boolean,
    { adoptInlineEyeScores = false }: { adoptInlineEyeScores?: boolean } = {},
  ): Promise<void> {
    const { imageHeight, imageWidth, faces } = detection;
    const checksum = Buffer.from(detection.checksum, 'hex');
    await publishJobResult(async () => {
      await assertPublicationSource(id, checksum);
      // FL-934: leaving a folder out holds this lock while it removes the folder's faces. Shared: publications of
      // one owner's faces only wait for that, not for each other (an import publishes thousands a minute). Nothing
      // in this transaction may take the exclusive lock (`withMergeWrite`) after it.
      const owner = await this.assetJobRepository.getOwnerId(id);
      if (owner) {
        await this.personRepository.lockFaceFoldersShared(owner);
      }
      const latest = await this.assetJobRepository.getForDetectFacesJob(id);
      // FL-934: faces found before the owner left this folder out (a Frameleaf Cloud batch, a computer's
      // Frameleaf Desktop, a job already running) are not stored
      if (latest?.isFaceFolderExcluded) {
        await this.assetRepository.upsertJobStatus({ assetId: id, facesRecognizedAt: new Date() });
        return;
      }
      if (
        !latest ||
        !latest.checksum.equals(checksum) ||
        (!detection.ephemeral && latest.files[0]?.path !== detection.previewPath)
      ) {
        throw new Error('Face source changed before publication');
      }
      // Recompute matches against current owner decisions under the accepted transaction.
      const currentAsset = latest;
      const facesToAdd: (Insertable<AssetFaceTable> & { id: string })[] = [];
      const facesToMove: ({ id: string } & DetectedFaceBox)[] = [];
      const eyeScoresToUpdate: Array<{ id: string; eyesOpen: number | null; eyeSharpness: number | null }> = [];
      const embeddings: FaceSearchTable[] = [];
      const mlFaceIds = new Set<string>();
      const decided = await this.getDecidedFaceIds(currentAsset);
      // FL-1387: a box is stored on the unedited picture, so a crop can leave the face out of what is shown
      const crop = currentAsset.edits.find((edit) => edit.action === AssetEditAction.Crop)?.parameters;
      const original = getDimensions(currentAsset.exifInfo);
      const detected = ({ x1, y1, x2, y2 }: BoundingBox): DetectedFaceBox => {
        const box = {
          imageWidth,
          imageHeight,
          boundingBoxX1: x1,
          boundingBoxY1: y1,
          boundingBoxX2: x2,
          boundingBoxY2: y2,
        };
        const cropped =
          crop && original.width > 0
            ? checkFaceVisibility([{ ...box, isVisible: true }], original, {
                x1: crop.x,
                y1: crop.y,
                x2: crop.x + crop.width,
                y2: crop.y + crop.height,
              }).hidden.length > 0
            : false;
        return { ...box, isVisible: !cropped };
      };

      for (const existingFace of currentAsset.faces) {
        if (existingFace.sourceType === SourceType.MachineLearning) {
          mlFaceIds.add(existingFace.id);
        }
      }

      const retainedFaces = new Map(currentAsset.faces.map((face) => [face.id, face]));
      const assignments = assignFaceCandidates(
        faces.map(({ boundingBox }) =>
          currentAsset.faces
            .map((face) => {
              const widthScale = face.imageWidth / imageWidth;
              const heightScale = face.imageHeight / imageHeight;
              return {
                faceId: face.id,
                overlap: computeBoxOverlapRatio(face, {
                  x1: boundingBox.x1 * widthScale,
                  y1: boundingBox.y1 * heightScale,
                  x2: boundingBox.x2 * widthScale,
                  y2: boundingBox.y2 * heightScale,
                }),
              };
            })
            .filter(({ overlap }) => overlap > 0.5),
        ),
      );
      const isValidEyeScore = (value: unknown): value is number | null =>
        value === null || (typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 1);
      for (const [index, { boundingBox, embedding, eyesOpen, eyeSharpness }] of faces.entries()) {
        const hasInlineEyeScores =
          adoptInlineEyeScores &&
          eyesOpen !== undefined &&
          eyeSharpness !== undefined &&
          isValidEyeScore(eyesOpen) &&
          isValidEyeScore(eyeSharpness);
        const matchId = assignments.get(index);
        const match = matchId === undefined ? undefined : retainedFaces.get(matchId);
        if (match) {
          // Keep the face identity and owner decisions while refreshing derived search data.
          // Imported ML faces can have no face_search row even though detection still matches them.
          mlFaceIds.delete(match.id);
          embeddings.push({ faceId: match.id, embedding });
          // FL-1387: a face found again is where the detector finds it now, so its box and its embedding
          // come from one detection. A box a person placed or decided about stays, as does an imported
          // one while its import is being completed. This is also what repairs a box that an earlier
          // detection stored on the edited picture.
          const box = detected(boundingBox);
          const boxDiffers = DETECTED_FACE_BOX_KEYS.some((key) => match[key] !== box[key]);
          const willMoveBox =
            !preserveImportedFaces &&
            match.sourceType === SourceType.MachineLearning &&
            !decided.has(match.id) &&
            boxDiffers;
          if (willMoveBox) {
            facesToMove.push({ id: match.id, ...box });
          }
          // Only adopt inline eye scores when the stored box matches the detected box (either unchanged
          // or moving to it). Retained user/decided/imported boxes stay on their own geometry for the
          // dedicated scorer so a detector's shifted box never overwrites or nulls out their scores.
          if (hasInlineEyeScores && (!boxDiffers || willMoveBox)) {
            eyeScoresToUpdate.push({
              id: match.id,
              eyesOpen,
              eyeSharpness,
            });
          }
        } else {
          const faceId = this.cryptoRepository.randomUUID();
          facesToAdd.push({
            id: faceId,
            assetId: currentAsset.id,
            ...detected(boundingBox),
            ...(hasInlineEyeScores && {
              eyesOpen,
              eyeSharpness,
              eyeScoreVersion: EYE_SCORE_VERSION,
            }),
          });
          embeddings.push({ faceId, embedding });
        }
      }
      // FL-57: a face with an explicit decision stays even when this detection no longer finds it.
      // An imported face (no embedding: one is stored with every face detected here) counts as decided too:
      // the source's detector or threshold found it, and it has no Frameleaf correction history to reconcile
      // a replacement against. It keeps its person. Faces detected here are cleaned up as usual.
      // ponytail: a source box overlapping a new one at or below 0.5 can leave both; add a looser
      // imported-only match if duplicates show up.
      const imported = preserveImportedFaces
        ? await this.personRepository.getUnembeddedFaceIds([...mlFaceIds])
        : new Set<string>();
      const faceIdsToRemove = [...mlFaceIds.difference(decided).difference(imported)];

      if (facesToAdd.length > 0 || faceIdsToRemove.length > 0 || embeddings.length > 0) {
        await this.personRepository.refreshFaces(facesToAdd, faceIdsToRemove, embeddings);
        await afterJobCommit(() => this.eventRepository.emit('HouseholdFeedAssets', { assetIds: [id] }));
        // FL-1790: a face found again has a new embedding, and one no longer found is gone: the stored
        // pairs were measured with the old ones. A new face asks for this itself once it is recognized.
        if (faceIdsToRemove.length > 0 || embeddings.length > facesToAdd.length) {
          const ownerId = await this.assetJobRepository.getOwnerId(id);
          if (ownerId) {
            await this.queueMergeCandidates(ownerId);
          }
        }
      }
      for (const { id: faceId, ...box } of facesToMove) {
        // a person's main photo is cut from this box, so it is made again from the new one
        const featured = await this.personRepository.moveDetectedFace(faceId, box);
        if (featured.length > 0) {
          await this.jobRepository.queueAll(
            featured.map((data) => ({ name: JobName.PersonGenerateThumbnail, data }) as const),
          );
        }
      }
      if (eyeScoresToUpdate.length > 0) {
        await this.personRepository.updateEyeScores(eyeScoresToUpdate, EYE_SCORE_VERSION);
      }

      const reapplied =
        facesToAdd.length > 0 ? await this.reapplyFaceDecisions(currentAsset, facesToAdd) : new Set<string>();

      if (faceIdsToRemove.length > 0) {
        this.logger.log(`Removed ${faceIdsToRemove.length} faces below detection threshold in asset ${id}`);
      }

      if (facesToAdd.length > 0) {
        this.logger.log(`Detected ${facesToAdd.length} new faces in asset ${id}`);
        const recognitionJobs = facesToAdd
          .filter((entry) => !reapplied.has(entry.id))
          .map((entry) => ({ name: JobName.FacialRecognition, data: { id: entry.id } }) as const);
        await this.jobRepository.queueAll(recognitionJobs);
      } else if (embeddings.length > 0) {
        this.logger.log(`Added ${embeddings.length} face embeddings for asset ${id}`);
      }

      await this.assetRepository.upsertJobStatus({ assetId: currentAsset.id, facesRecognizedAt: new Date() });
      await this.propagateFaces([id]);
    });
    await afterJobCommit(() => this.eventRepository.emit('AssetAnalysed', { assetId: id }));
  }

  /**
   * FL-57: the faces of an asset carrying an explicit decision (moved by a person, or "not a face of
   * anyone") that still stands for this original. A decision anchored to a replaced original (another
   * checksum) no longer holds its face.
   */
  private async getDecidedFaceIds(asset: {
    checksum: Buffer | null;
    faces: { id: string; correctedAt: Date | string | null; deletedAt: Date | string | null }[];
  }): Promise<Set<string>> {
    const candidates = asset.faces.filter((face) => face.correctedAt !== null || face.deletedAt !== null);
    if (candidates.length === 0) {
      return new Set();
    }
    const anchored = await this.personRepository.getFaceDecisionChecksums(candidates.map(({ id }) => id));
    return new Set(
      candidates
        .filter((face) => !anchored.has(face.id) || sameChecksum(anchored.get(face.id) ?? null, asset.checksum))
        .map(({ id }) => id),
    );
  }

  /**
   * FL-57: when detection replaced a face row, the decisions recorded about the old face go to the new
   * face at the same place (overlapping box) on the same original (same checksum): its person, no
   * person, or "not a face of anyone". The history then points at the new face. Returns the new faces
   * that took a decision over.
   */
  private async reapplyFaceDecisions(
    asset: { id: string; checksum: Buffer | null },
    added: (Insertable<AssetFaceTable> & { id: string })[],
  ): Promise<Set<string>> {
    const entries = (await this.personRepository.getOrphanedFaceCorrections(asset.id)).filter((entry) =>
      sameChecksum(entry.assetChecksum, asset.checksum),
    );
    const reapplied = new Set<string>();
    if (entries.length === 0) {
      return reapplied;
    }

    const faces = added.map((face) => ({
      id: face.id,
      boundingBoxX1: face.boundingBoxX1 ?? 0,
      boundingBoxY1: face.boundingBoxY1 ?? 0,
      boundingBoxX2: face.boundingBoxX2 ?? 0,
      boundingBoxY2: face.boundingBoxY2 ?? 0,
      imageWidth: face.imageWidth ?? 0,
      imageHeight: face.imageHeight ?? 0,
    }));
    for (const { entry, face } of matchAnchoredFaces(entries, faces)) {
      if (entry.action === 'remove') {
        await this.personRepository.softDeleteAssetFaces(face.id);
      } else if (entry.action === 'unassign') {
        await this.personRepository.setFacePerson(face.id, null);
      } else if (
        entry.toPersonId &&
        (await this.personRepository.getByGroupId({ ownerId: entry.ownerId, personGroupId: entry.toPersonId }))
      ) {
        await this.personRepository.setFacePerson(face.id, entry.toPersonId);
      } else {
        continue;
      }
      await this.duringForkWrites('re-point face corrections', () =>
        this.personRepository.reanchorFaceCorrections(entry.faceId!, face.id),
      );
      reapplied.add(face.id);
      this.logger.debug(`Face ${face.id} took over the ${entry.action} decision about face ${entry.faceId}`);
    }
    return reapplied;
  }

  @OnJob({ name: JobName.FacialRecognitionQueueAll, queue: QueueName.FacialRecognition })
  async handleQueueRecognizeFaces(job: JobOf<JobName.FacialRecognitionQueueAll>): Promise<JobStatus> {
    const { machineLearning } = await this.getConfig({ withCache: false });
    if (!isFacialRecognitionEnabled(machineLearning)) {
      deferJobUntilDependency('workload-disabled');
      return JobStatus.Skipped;
    }

    await this.jobRepository.waitForQueueCompletion(QueueName.ThumbnailGeneration, QueueName.FaceDetection);

    if (job.nightly) {
      const [savedState, newestFaceAt] = await Promise.all([
        this.systemMetadataRepository.get(SystemMetadataKey.FacialRecognitionState),
        this.personRepository.getLatestFaceDate(),
      ]);

      if (savedState?.lastRun && newestFaceAt && savedState.lastRun > newestFaceAt) {
        this.logger.debug('Skipping facial recognition nightly since no face has been added since the last run');
        return JobStatus.Skipped;
      }
    }

    await this.databaseRepository.prewarm(VectorIndex.Face);

    const runTimestamp = new Date().toISOString();
    const filter = job.force
      ? { clusterGroupId: job.clusterGroupId, sourceType: SourceType.MachineLearning }
      : { personGroupId: null, clusterGroupId: job.clusterGroupId, sourceType: SourceType.MachineLearning };

    const faceQuery = this.personRepository
      .selectionForFaces(filter)
      .clearSelect()
      .select(['asset_face.id', 'asset_face.assetId as rootItemKey']);

    await this.jobRepository.queueSelection(JobName.FacialRecognition, faceQuery, {
      deferred: false,
      force: Boolean(job.force),
    });

    // one group's run says nothing about the others: the nightly pass must still look at them
    if (!job.clusterGroupId) {
      await publishJobResult(async () => {
        await this.systemMetadataRepository.set(SystemMetadataKey.FacialRecognitionState, { lastRun: runTimestamp });
      });
    }

    return JobStatus.Success;
  }

  @OnJob({ name: JobName.FacialRecognition, queue: QueueName.FacialRecognition })
  async handleRecognizeFaces(job: JobOf<JobName.FacialRecognition>): Promise<JobStatus> {
    const { id, deferred, force } = job;
    const { machineLearning } = await this.getConfig({ withCache: true });
    if (!isFacialRecognitionEnabled(machineLearning)) {
      deferJobUntilDependency('workload-disabled');
      return JobStatus.Skipped;
    }

    type RawFaceForRecognition = NonNullable<Awaited<ReturnType<PersonRepository['getFaceForFacialRecognitionJob']>>>;
    type FaceForRecognition = RawFaceForRecognition & {
      asset: NonNullable<RawFaceForRecognition['asset']>;
      faceSearch: NonNullable<RawFaceForRecognition['faceSearch']>;
    };
    type FaceSearchMatch = Awaited<ReturnType<SearchRepository['searchFaces']>>[number];

    let prefetched: { face: FaceForRecognition; matches: FaceSearchMatch[]; isCore: boolean } | undefined;
    if (!force && queueExecution.getStore()) {
      const loaded = await this.personRepository.getFaceForFacialRecognitionJob(id);
      if (!loaded || !loaded.asset) {
        this.logger.debug(`Face ${id} no longer exists, skipping`);
        return JobStatus.Skipped;
      }
      if (loaded.sourceType !== SourceType.MachineLearning) {
        this.logger.warn(`Skipping face ${id} due to source ${loaded.sourceType}`);
        return JobStatus.Skipped;
      }
      if (!loaded.faceSearch?.embedding) {
        this.logger.debug(`Face ${id} has no embedding yet, skipping`);
        return JobStatus.Skipped;
      }
      if (loaded.personGroupId) {
        this.logger.debug(`Face ${id} already has a person assigned`);
        return JobStatus.Skipped;
      }
      if (loaded.correctedAt) {
        this.logger.debug(`Face ${id} carries an explicit decision, skipping`);
        return JobStatus.Skipped;
      }

      const face: FaceForRecognition = { ...loaded, asset: loaded.asset, faceSearch: loaded.faceSearch };
      const frConfig = machineLearning.facialRecognition;
      const matches = await this.searchRepository.searchFaces({
        clusterGroupId: face.asset.clusterGroupId,
        embedding: face.faceSearch.embedding,
        maxDistance: frConfig.maxDistance,
        numResults: frConfig.minFaces,
        minBirthDate: new Date(face.asset.fileCreatedAt),
      });

      if (frConfig.minFaces > 1 && matches.length <= 1) {
        this.logger.debug(`Face ${id} only matched the face itself, skipping`);
        return JobStatus.Skipped;
      }

      this.logger.debug(`Face ${id} has ${matches.length} matches`);
      const isCore = matches.length >= frConfig.minFaces && face.asset.visibility === AssetVisibility.Timeline;
      if (!isCore && !deferred) {
        this.logger.debug(`Deferring non-core face ${id} for later processing`);
        await this.jobRepository.queue({
          name: JobName.FacialRecognition,
          data: { id, deferred: true },
        });
        return JobStatus.Skipped;
      }
      prefetched = { face, matches, isCore };
    }

    const recognize = async (): Promise<JobStatus> => {
      const tx = publicationTransaction.getStore();
      if (tx) {
        const ref = await tx.selectFrom('asset_face').select('assetId').where('id', '=', id).executeTakeFirst();
        if (!ref) {
          // The face was removed after this job was queued (re-detection, deleted photo): nothing to recognise.
          this.logger.debug(`Face ${id} no longer exists, skipping`);
          return JobStatus.Skipped;
        }
        // The row locks close the manual-correction race before group/person creation.
        await tx.selectFrom('asset').select('id').where('id', '=', ref.assetId).forUpdate().executeTakeFirstOrThrow();
        const lockedFace = await tx
          .selectFrom('asset_face')
          .select(['id', 'sourceType', 'personGroupId', 'correctedAt'])
          .where('id', '=', id)
          .forUpdate()
          .executeTakeFirstOrThrow();
        if (prefetched) {
          if (lockedFace.sourceType !== SourceType.MachineLearning) {
            this.logger.warn(`Skipping face ${id} due to source ${lockedFace.sourceType}`);
            return JobStatus.Skipped;
          }
          if (lockedFace.personGroupId) {
            this.logger.debug(`Face ${id} already has a person assigned`);
            return JobStatus.Skipped;
          }
          if (lockedFace.correctedAt) {
            this.logger.debug(`Face ${id} carries an explicit decision, skipping`);
            return JobStatus.Skipped;
          }
        }
      }

      // The photo may have been Locked, archived or moved to another household while this job searched and waited
      // for the row lock: then nothing read before the lock is used, and the face is read and searched again here.
      if (
        prefetched &&
        JSON.stringify((await this.personRepository.getFaceForFacialRecognitionJob(id))?.asset) !==
          JSON.stringify(prefetched.face.asset)
      ) {
        prefetched = undefined;
      }

      let face: FaceForRecognition;
      let matches: FaceSearchMatch[];
      let isCore: boolean;

      if (prefetched) {
        ({ face, matches, isCore } = prefetched);
      } else {
        const loaded = await this.personRepository.getFaceForFacialRecognitionJob(id);
        if (!loaded || !loaded.asset) {
          // The face was removed after this job was queued (re-detection, deleted photo): nothing to recognise.
          this.logger.debug(`Face ${id} no longer exists, skipping`);
          return JobStatus.Skipped;
        }

        if (loaded.sourceType !== SourceType.MachineLearning) {
          this.logger.warn(`Skipping face ${id} due to source ${loaded.sourceType}`);
          return JobStatus.Skipped;
        }

        if (!loaded.faceSearch?.embedding) {
          // An imported face has no embedding until detection finds it again. There is nothing to
          // recognise yet, and nothing went wrong: the nightly run picks the face up once it has one.
          this.logger.debug(`Face ${id} has no embedding yet, skipping`);
          return JobStatus.Skipped;
        }

        if (loaded.personGroupId && !force) {
          this.logger.debug(`Face ${id} already has a person assigned`);
          return JobStatus.Skipped;
        }

        // FL-38/FL-57: a face its owner corrected (for example unassigned on purpose) keeps that
        // answer; recognition never overrides an explicit decision
        if (loaded.correctedAt) {
          this.logger.debug(`Face ${id} carries an explicit decision, skipping`);
          return JobStatus.Skipped;
        }

        if (force && loaded.personGroupId) {
          if (!(await this.personRepository.resetFaceRecognition(id))) {
            return JobStatus.Skipped;
          }
          loaded.personGroupId = null;
        }

        face = { ...loaded, asset: loaded.asset, faceSearch: loaded.faceSearch };
        matches = await this.searchRepository.searchFaces({
          clusterGroupId: face.asset.clusterGroupId,
          embedding: face.faceSearch.embedding,
          maxDistance: machineLearning.facialRecognition.maxDistance,
          numResults: machineLearning.facialRecognition.minFaces,
          minBirthDate: new Date(face.asset.fileCreatedAt),
        });

        // `matches` also includes the face itself
        if (machineLearning.facialRecognition.minFaces > 1 && matches.length <= 1) {
          this.logger.debug(`Face ${id} only matched the face itself, skipping`);
          return JobStatus.Skipped;
        }

        this.logger.debug(`Face ${id} has ${matches.length} matches`);

        isCore =
          matches.length >= machineLearning.facialRecognition.minFaces &&
          face.asset.visibility === AssetVisibility.Timeline;
        if (!isCore && !deferred) {
          this.logger.debug(`Deferring non-core face ${id} for later processing`);
          await this.jobRepository.queue({
            name: JobName.FacialRecognition,
            data: { id, deferred: true, ...(force !== undefined && { force }) },
          });
          return JobStatus.Skipped;
        }
      }

      const { ownerId, clusterGroupId } = face.asset;
      const match = matches.find(({ personGroupId }) => personGroupId);
      let personGroupId = match?.personGroupId;
      let person = personGroupId
        ? await this.personRepository.getByGroupId({ ownerId, personGroupId }, 'keep')
        : undefined;
      // The match may have been merged into someone else since its search, which leaves its old group empty for a
      // while: creating a person there would bring the merged one back. A group that is still the match's own without
      // this owner's person is another owner's.
      const followMatch = async (faceId: string) => {
        for (;;) {
          const current = await this.personRepository.getFaceGroup(faceId);
          const unchanged = current === personGroupId;
          personGroupId = current;
          if (!current) return;
          person = await this.personRepository.getByGroupId({ ownerId, personGroupId: current }, 'keep');
          if (person || unchanged) return;
        }
      };
      if (!person) {
        // Several faces are recognised at once. Joining an existing person needs no lock; anything that might create
        // a person or group waits its turn in this cluster group and looks again, so it finds the one a face just
        // before it created (committed once that face's transaction ends) instead of starting a second.
        // A face that can do neither (no group, not core) does not wait (FL-2202).
        if (isCore || personGroupId) await this.personRepository.lockPersonCreation(clusterGroupId);
        if (match) await followMatch(match.id);
        if (!personGroupId) {
          const [matchWithPerson] = await this.searchRepository.searchFaces({
            clusterGroupId,
            embedding: face.faceSearch.embedding,
            maxDistance: machineLearning.facialRecognition.maxDistance,
            numResults: 1,
            hasPerson: true,
            minBirthDate: new Date(face.asset.fileCreatedAt),
          });

          if (matchWithPerson) await followMatch(matchWithPerson.id);
        }

        if (!personGroupId && isCore) {
          const group = await this.personRepository.createGroup(ownerId);
          personGroupId = group.id;
          this.logger.log(`Created person group ${personGroupId} for face ${id}`);
        }
      }

      if (personGroupId) {
        // A face on a Locked photo is never a person's thumbnail (FL-53), nor one on an archived photo while the
        // owner leaves those out of People (FL-1365): such a person takes another face of theirs once this one is
        // assigned, or none.
        const unfeatured =
          !person &&
          (isLockedAssetRow(face.asset) ||
            (face.asset.visibility === AssetVisibility.Archive &&
              !getPreferences(await this.userRepository.getMetadata(ownerId)).people.includeArchived));
        if (person) {
          this.logger.debug(`Face ${id} matched person ${person.personGroupId}`);
        } else {
          await this.personRepository.create({ ownerId, faceAssetId: unfeatured ? null : face.id, personGroupId });
          this.logger.log(`Created person for face ${id} in group ${personGroupId}`);
          const named = await this.personRepository.fillFamilyNames({ ownerId, personGroupId });
          if (named.length > 0) {
            await afterJobCommit(() => this.onFamilyNamed(named));
          }
          if (!unfeatured) {
            await this.jobRepository.queue({
              name: JobName.PersonGenerateThumbnail,
              data: { ownerId, personGroupId },
            });
          }
        }

        this.logger.debug(`Assigning face ${id} to person group ${personGroupId}`);
        // FL-57: only while the face is still undecided, so a correction made meanwhile stands
        const assigned = await this.personRepository.reassignFaces({
          faceIds: [id],
          newPersonGroupId: personGroupId,
          onlyUndecided: true,
        });
        if (assigned.faceIds.length === 0) {
          this.logger.debug(`Face ${id} was decided meanwhile, keeping that decision`);
          throw new Error('Face decision changed before recognition publication');
        }
        await afterJobCommit(() => this.eventRepository.emit('HouseholdFeedAssets', { assetIds: [face.assetId] }));
        // partner copies show the source's people, so they take its faces again now one has a person
        await this.propagateFaces([face.assetId]);
        // FL-774: a face given its person can bring the photo into a partner's scope
        await queueScopedCopies({ partnerOrigin: this.partnerOriginRepository, job: this.jobRepository }, [
          face.assetId,
        ]);
        // FL-57: a named person now shows in this photo, so its generated text may name the wrong people
        if (person?.name) {
          await this.refreshIdentities(ownerId, { assetIds: [face.assetId] }, { deferMergeCandidates: true });
        } else {
          await this.scheduleMergeCandidatesAfterCommit(ownerId);
        }

        if (!person && unfeatured) {
          await this.createNewFeaturePhoto([{ ownerId, personGroupId }]);
        }
      }

      return JobStatus.Success;
    };
    if (
      deferJobAdoption(async () => {
        await recognize();
      })
    ) {
      return JobStatus.Success;
    }
    return recognize();
  }

  @OnJob({ name: JobName.PersonFileMigration, queue: QueueName.Migration })
  async handlePersonMigration(job: JobOf<JobName.PersonFileMigration>): Promise<JobStatus> {
    const existing = await this.personRepository.getByGroupId({
      ownerId: job.ownerId,
      personGroupId: job.personGroupId,
    });
    if (!existing) {
      return jobFailed('This person was removed before their files were moved');
    }

    // a file shared with a copy of the person stays where it is: the others name it there
    if (existing.thumbnailPath && (await this.personRepository.isThumbnailShared(existing))) {
      return JobStatus.Skipped;
    }

    await this.storageCore.movePersonFile(existing, PersonPathType.Face);
    // a copy that took the file up while it moved follows it
    await BaseService.create(PartnerPeopleService, this).passOnThumbnail(existing.ownerId, existing.personGroupId);
    return JobStatus.Success;
  }

  async mergePerson(auth: AuthDto, personGroupId: string, dto: MergePersonDto): Promise<BulkIdResponseDto[]> {
    await this.requirePerson(auth, Permission.PersonMerge, personGroupId);
    return this.mergePeople(auth, { ...dto, ids: [personGroupId, ...dto.ids] });
  }

  /**
   * FL-2385: nobody has 20 pictures of themselves filed as 20 people very often, and a merge of hundreds is always an
   * accident. More than `MERGE_LIMIT` people in one merge is refused; once that many stand merged into one person in
   * total, each further merge must say the faces were checked. The total is what counts: people are merged one pair
   * at a time, so a limit on one request alone would stop nobody.
   */
  private async requireConfirmedMerge(ownerId: string, { ids, confirmed, undoSplit }: MergePersonDto): Promise<void> {
    if (
      confirmed ||
      (undoSplit && ids.length === 2 && (await this.personResetRepository.isSplitFrom(ownerId, ids[1], ids[0])))
    ) {
      return;
    }
    const counts = await this.personResetRepository.getMergedCounts(ownerId, ids);
    const already = counts.get(ids[0]) ?? 0;
    const total = ids.slice(1).reduce((sum, id) => sum + 1 + (counts.get(id) ?? 0), already);
    if (total > MERGE_LIMIT) {
      throw new MergeNeedsConfirmation({
        statusCode: 409,
        error: 'Conflict',
        message: `This would make ${total} people merged into one. Check that the faces are all the same person, then confirm the merge.`,
        reason: 'merge-needs-confirmation',
        mergedCount: already,
      });
    }
  }

  async mergePeople(
    auth: AuthDto,
    dto: MergePersonDto,
    /** Only for putting back what the app itself just split. */
    { unlimited = false } = {},
  ): Promise<BulkIdResponseDto[]> {
    const groupIds = dto.ids;
    if (groupIds.length < 2) {
      throw new BadRequestException('At least two people are required for merging');
    }
    if (new Set(groupIds).size !== groupIds.length) {
      throw new BadRequestException('Cannot merge a person into themselves');
    }
    if (!unlimited) {
      if (groupIds.length > MERGE_LIMIT) {
        throw new BadRequestException(`You can merge up to ${MERGE_LIMIT} people at a time`);
      }
      await this.requireConfirmedMerge(auth.user.id, dto);
    }

    // one answer per person, about the caller's own: what happens to another owner's copy is only logged
    const outcomes: BulkIdResponseDto[] = [];
    const permittedGroupIds = await this.checkAccess({
      auth,
      permission: Permission.PersonMerge,
      ids: groupIds,
    });

    const rowsByGroupId = new Map<string, Selectable<PersonTable>[]>();
    const mergeRows = await this.personRepository.getForMergePerson(groupIds);
    for (const row of mergeRows) {
      const list = rowsByGroupId.get(row.personGroupId) ?? [];
      list.push(row);
      rowsByGroupId.set(row.personGroupId, list);
    }

    const survivorByOwner = new Map<string, Selectable<PersonTable>>();

    // the caller's own card for that person, or what the caller's merged person is called by now
    const sharesCallersName = ({ personGroupId, name }: Selectable<PersonTable>) =>
      rowsByGroupId.get(personGroupId)?.find(({ ownerId }) => ownerId === auth.user.id)?.name === name ||
      survivorByOwner.get(auth.user.id)?.name === name;

    for (const candidateGroupId of groupIds) {
      if (!permittedGroupIds.has(candidateGroupId)) {
        outcomes.push({ id: candidateGroupId, success: false, error: BulkIdErrorReason.NO_PERMISSION });
        continue;
      }

      const groupMembers = rowsByGroupId.get(candidateGroupId) ?? [];
      for (const sourcePerson of groupMembers) {
        const survivorPerson = survivorByOwner.get(sourcePerson.ownerId);
        if (!survivorPerson) {
          survivorByOwner.set(sourcePerson.ownerId, sourcePerson);
          continue;
        }

        // names both taken from the caller's own cards are not this owner's choice, so they do not stand in the way
        const otherOwnerConflict =
          sourcePerson.ownerId !== auth.user.id &&
          ((Boolean(survivorPerson.name) &&
            Boolean(sourcePerson.name) &&
            !(sharesCallersName(survivorPerson) && sharesCallersName(sourcePerson))) ||
            (Boolean(survivorPerson.birthDate) && Boolean(sourcePerson.birthDate)));
        if (otherOwnerConflict) {
          continue;
        }

        const inheritedFields: Updateable<Person> = omitBy(
          {
            name: sourcePerson.name && !survivorPerson.name ? sourcePerson.name : undefined,
            birthDate: sourcePerson.birthDate && !survivorPerson.birthDate ? sourcePerson.birthDate : undefined,
          },
          isUndefined,
        );

        const sourceLabel = sourcePerson.name || sourcePerson.personGroupId;
        const survivorLabel = survivorPerson.name || survivorPerson.personGroupId;
        this.logger.log(`Merging ${sourceLabel} into ${survivorLabel}`);

        let impactedAssets: string[];
        let merged: Awaited<ReturnType<PersonService['mergeOne']>>;
        try {
          impactedAssets = await this.workflowPersonAssets(survivorPerson.ownerId, [
            candidateGroupId,
            survivorPerson.personGroupId,
          ]);
          merged = await this.mergeOne({
            survivor: survivorPerson,
            source: sourcePerson,
            actorId: auth.user.id,
            inheritedFields,
            // again now that nobody else can merge: another request may have added people since the first check
            check: async () => {
              if (sourcePerson.ownerId !== auth.user.id) {
                // held until the merge is done: a name this owner gave meanwhile is not deleted with the card
                const live = await this.personRepository.getByGroupId(sourcePerson, 'merge');
                if (live?.name !== sourcePerson.name) {
                  throw new ConflictException('Person renamed during merge');
                }
              } else if (!unlimited) {
                await this.requireConfirmedMerge(auth.user.id, {
                  ...dto,
                  ids: [survivorPerson.personGroupId, candidateGroupId],
                });
              }
            },
          });
        } catch (error: any) {
          if (error instanceof MergeNeedsConfirmation && outcomes.every(({ success }) => !success)) {
            throw error;
          }
          this.logger.error(
            `Unable to merge ${candidateGroupId} into ${survivorPerson.personGroupId}: ${error}`,
            error?.stack,
          );
          if (sourcePerson.ownerId === auth.user.id) {
            outcomes.push({ id: candidateGroupId, success: false, error: BulkIdErrorReason.UNKNOWN });
          }
          continue;
        }

        // the merge is saved: nothing below may report it as failed, or keep the rest from running
        const { deletedRows, refreshedSurvivor, relationshipsUpdated } = merged;
        const { ownerId, personGroupId } = survivorPerson;
        if (refreshedSurvivor) {
          survivorByOwner.set(ownerId, refreshedSurvivor);
        }
        this.logger.log(`Merged ${sourceLabel} into ${survivorLabel}`);
        if (ownerId === auth.user.id) {
          outcomes.push({ id: candidateGroupId, success: true });
        }

        const followUp = async (what: string, action: () => Promise<unknown>) => {
          try {
            await action();
          } catch (error: any) {
            this.logger.error(`Unable to ${what} after merging ${candidateGroupId}: ${error}`, error?.stack);
          }
        };
        await followUp('announce the changed photos', () => this.emitAssetsChanged(impactedAssets));
        await this.queueFaceSidecars(impactedAssets);
        // The empty group goes with the job `refreshIdentities` queues. Deleting it here waits for whoever is counting
        // people, and the People page counts again after every merge.
        await followUp('clean up', () => this.forgetRemovedPeople(deletedRows, ownerId));
        if (relationshipsUpdated) {
          await followUp('update copied relationships', () =>
            BaseService.create(PersonRelationshipService, this).afterMerge(ownerId, personGroupId),
          );
        }
        await followUp('update video copies', async () => {
          const videoIds = await this.personRepository.getVideoIdsForPerson(ownerId, personGroupId);
          await this.propagateFaces(videoIds, AssetOriginField.Visibility);
        });
        if (inheritedFields.name) {
          await followUp('share the name', () => this.shareFamilyName({ ownerId, personGroupId }));
        }
        await followUp('refresh generated text', () =>
          this.refreshIdentities(ownerId, { personGroupIds: [personGroupId] }),
        );
      }
    }

    // an answer to "are these all the same person?" holds for everyone merged so far
    if (dto.confirmed && outcomes.some(({ success }) => success)) {
      const count = (await this.personResetRepository.getMergedCounts(auth.user.id, [groupIds[0]])).get(groupIds[0]);
      if (count !== undefined && count > MERGE_LIMIT) {
        await this.personResetRepository.setChecked(auth.user.id, groupIds[0], count);
      }
    }

    return outcomes;
  }

  /**
   * The database half of merging one person into another, in one transaction with its history entry. The entry keeps
   * the faces moved and the merged person's details, so the merge can be undone exactly (FL-2385).
   */
  async mergeOne({
    survivor,
    source,
    actorId,
    inheritedFields = {},
    check,
    mergedAt,
  }: {
    survivor: PersonId;
    source: PersonId;
    actorId: string;
    inheritedFields?: Updateable<Person>;
    /** Throws to refuse the merge; runs once no other merge of this owner can. */
    check?: () => Promise<void>;
    /** When the merge was first made, for one that undoing a reset makes again. */
    mergedAt?: Date;
  }) {
    const { ownerId } = survivor;
    const survivorId = { ownerId, personGroupId: survivor.personGroupId };
    const sourceId = { ownerId, personGroupId: source.personGroupId };
    let refreshedSurvivor: Selectable<PersonTable> | undefined;
    let relationshipsUpdated = false;

    const deletedRows = await this.personRepository.withMergeWrite(async () => {
      await check?.();
      if (Object.keys(inheritedFields).length > 0) {
        refreshedSurvivor = await this.personRepository.update({ ...survivorId, ...inheritedFields });
      }

      const liveSurvivor = await this.personRepository.getByGroupId(survivorId);
      // recognition may be giving this person a face: wait for it, so the face moves along below
      const liveSource = await this.personRepository.getByGroupId(sourceId, 'merge');
      if (!liveSurvivor || !liveSource) {
        throw new ConflictException('Person changed during merge');
      }

      const [survivorProf, sourceProf] = await Promise.all([
        this.personRepository.getProfile(liveSurvivor),
        this.personRepository.getProfile(liveSource),
      ]);
      const mergedProfilePatch = mergeProfiles(
        liveSurvivor.birthDate,
        survivorProf,
        sourceProf,
        inheritedFields.birthDate !== undefined,
      );
      if (mergedProfilePatch) {
        await this.personRepository.upsertProfile(liveSurvivor, mergedProfilePatch);
      }

      const details = await this.personResetRepository.getMergeDetails(ownerId, source.personGroupId);
      const counts = await this.personResetRepository.getMergedCounts(ownerId, [source.personGroupId]);
      const moved = await this.personRepository.reassignFaces({
        oldPersonGroupId: source.personGroupId,
        newPersonGroupId: survivor.personGroupId,
        ownerId,
        corrected: true,
      });
      await this.personRepository.repointPartnerPersonLinks(ownerId, source.personGroupId, survivor.personGroupId);
      await this.personRepository.copyCategoryMembers(ownerId, source.personGroupId, survivor.personGroupId);
      const gainedRelationships = await BaseService.create(PersonRelationshipService, this).onMerge(
        ownerId,
        source.personGroupId,
        survivor.personGroupId,
      );
      relationshipsUpdated = gainedRelationships.length > 0;
      await this.recordFaceCorrections([
        {
          ownerId,
          actorId,
          action: 'merge',
          fromPersonId: source.personGroupId,
          toPersonId: survivor.personGroupId,
          fromPersonName: liveSource.name,
          toPersonName: liveSurvivor.name,
          mergeDetails: {
            ...details,
            ...moved,
            gainedRelationships,
            ...(mergedAt && { mergedAt: mergedAt.toISOString() }),
          },
          mergedCount: 1 + (counts.get(source.personGroupId) ?? 0),
        },
      ]);

      return this.personRepository.delete([source.personGroupId], ownerId);
    }, ownerId);

    return { deletedRows, refreshedSurvivor, relationshipsUpdated };
  }

  private async findOrFail(auth: AuthDto, personGroupId: string) {
    const person = await this.personRepository.getByGroupId({ ownerId: auth.user.id, personGroupId });
    if (!person) {
      throw new NotFoundException('Person not found');
    }
    return person;
  }

  private requirePerson(auth: AuthDto, permission: Permission, personGroupId: string) {
    return requireEntityAccess(this.accessRepository, { auth, permission, ids: [personGroupId] }, 'Person');
  }

  async createFace(auth: AuthDto, dto: AssetFaceCreateDto): Promise<AssetFaceResponseDto> {
    await Promise.all([
      this.requireAccess({ auth, permission: Permission.AssetUpdate, ids: [dto.assetId] }),
      this.requirePerson(auth, Permission.PersonRead, dto.personId),
    ]);

    const [assetRow, personRow] = await Promise.all([
      this.assetRepository.getById(dto.assetId, { edits: true, exifInfo: true }),
      this.findOrFail(auth, dto.personId),
    ]);

    if (!assetRow) {
      throw new NotFoundException('Asset not found');
    }

    await this.requireFaceSource(assetRow, dto.assetId, dto.expectedSourceRevision);

    const faceId = this.cryptoRepository.randomUUID();
    const storedBox = this.toStoredFaceBox(assetRow, dto);

    await this.partnerOriginRepository.withOriginEdit('asset', [assetRow.id], [], async () => {
      await this.personRepository.createAssetFace({
        id: faceId,
        personGroupId: personRow.personGroupId,
        assetId: dto.assetId,
        ...storedBox,
        sourceType: SourceType.Manual,
      });
      await this.partnerOriginRepository.markOverridden('asset', [assetRow.id], [AssetOriginField.Faces], auth.user.id);
    });

    if (!personRow.faceAssetId) {
      await this.createNewFeaturePhoto([personRow]);
    }
    await this.refreshIdentities(assetRow.ownerId, { assetIds: [assetRow.id] });
    await this.noteFaceEdit([assetRow.id]);

    return this.mapStoredFace(auth, faceId);
  }

  /** FL-38: the revision a face tagger draws against (see `getFaceSourceRevision`). */
  async getFaceSource(auth: AuthDto, dto: FaceDto): Promise<AssetFaceSourceResponseDto> {
    await this.requireAccess({ auth, permission: Permission.AssetUpdate, ids: [dto.id] });
    const asset = await this.assetRepository.getById(dto.id, { edits: true, exifInfo: true });
    if (!asset) {
      throw new NotFoundException('Asset not found');
    }
    await this.requireFaceSource(asset, dto.id);
    return { assetId: dto.id, revision: getFaceSourceRevision(asset) };
  }

  /**
   * FL-38: one revision-checked correction of an existing face, detected or manual: reassign
   * or unassign it, move or resize it, hide it or show it again. The correction applies only
   * while the face is still at `expectedRevision` (and, when given, still assigned to
   * `expectedPersonId`), so it never overwrites a change another editor made meanwhile (409).
   */
  async correctFace(auth: AuthDto, id: string, dto: AssetFaceCorrectionDto): Promise<AssetFaceResponseDto> {
    await this.requireAccess({ auth, permission: Permission.FaceUpdate, ids: [id] });
    if (dto.personId) {
      await this.requirePerson(auth, Permission.PersonUpdate, dto.personId);
    }

    const face = await this.personRepository.getFaceForCorrection(id, { viewingUserId: auth.user.id });
    if (!face) {
      throw new NotFoundException('Face not found');
    }
    const staleFace = () => new ConflictException('This face changed in another view. Reload it before correcting it.');
    if (face.updateId !== dto.expectedRevision) {
      throw staleFace();
    }
    if (dto.expectedPersonId !== undefined && face.personGroupId !== dto.expectedPersonId) {
      throw staleFace();
    }

    const target = dto.personId ? await this.findOrFail(auth, dto.personId) : null;
    const targetIsNew = target ? !(await this.personRepository.hasFaces(target.personGroupId)) : false;
    let box: FaceBoxPixels | undefined;
    if (dto.box) {
      const asset = await this.assetRepository.getById(face.assetId, { edits: true, exifInfo: true });
      if (!asset) {
        throw new NotFoundException('Asset not found');
      }
      await this.requireFaceSource(asset, face.assetId, dto.expectedSourceRevision);
      box = this.toStoredFaceBox(asset, dto.box);
    }

    await this.partnerOriginRepository.withOriginEdit('asset', [face.assetId], [], async () => {
      const changed = await this.personRepository.correctFace(id, dto.expectedRevision, {
        personGroupId: dto.personId === undefined ? undefined : (target?.personGroupId ?? null),
        box,
        hidden: dto.hidden,
      });
      if (changed === 0) {
        throw staleFace();
      }
      await this.recordFaceCorrections(this.faceCorrectionEntries(auth, face, dto, target, targetIsNew, !!box));
      await this.partnerOriginRepository.markOverridden(
        'asset',
        [face.assetId],
        [AssetOriginField.Faces],
        auth.user.id,
      );
    });

    const previous = face.person;
    const leavesPrevious = (dto.personId !== undefined && dto.personId !== face.personGroupId) || dto.hidden === true;
    const featureChanges = new Map<string, PersonId>();
    if (target && target.faceAssetId === null) {
      featureChanges.set(personKey(target), target);
    }
    if (previous && previous.faceAssetId === face.id && leavesPrevious) {
      featureChanges.set(personKey(previous), previous);
    }
    if (featureChanges.size > 0) {
      await this.createNewFeaturePhoto(featureChanges.values().toArray());
    }
    if (box && previous && previous.faceAssetId === face.id && !leavesPrevious) {
      // the featured face moved: redraw the person's photo from the new box
      await this.jobRepository.queue({
        name: JobName.PersonGenerateThumbnail,
        data: { ownerId: previous.ownerId, personGroupId: previous.personGroupId },
      });
    }

    await this.refreshIdentities(auth.user.id, { assetIds: [face.assetId] });
    await this.noteFaceEdit([face.assetId]);

    return this.mapStoredFace(auth, id);
  }

  /**
   * FL-57: what a revision-checked correction (FL-38 `PATCH /faces/:id`) records in the correction
   * history: a move to someone (`new-person` when they had no faces yet), a take-off (`unassign`),
   * hiding the face ("not a face of anyone", `remove`) and a moved box (`box-move`).
   */
  private faceCorrectionEntries(
    auth: AuthDto,
    face: { id: string; personGroupId: string | null; person?: { name: string } | null },
    dto: AssetFaceCorrectionDto,
    target: { personGroupId: string; name: string } | null,
    targetIsNew: boolean,
    moved: boolean,
  ): FaceCorrectionInput[] {
    const base = {
      ownerId: auth.user.id,
      actorId: auth.user.id,
      faceId: face.id,
      fromPersonId: face.personGroupId,
      fromPersonName: face.person?.name ?? null,
    };
    const entries: FaceCorrectionInput[] = [];
    const reassigned = dto.personId !== undefined && (target?.personGroupId ?? null) !== face.personGroupId;
    if (reassigned) {
      entries.push(
        target
          ? {
              ...base,
              action: targetIsNew ? 'new-person' : 'reassign',
              toPersonId: target.personGroupId,
              toPersonName: target.name,
            }
          : { ...base, action: 'unassign' },
      );
    }
    if (dto.hidden === true) {
      entries.push({ ...base, action: 'remove' });
    }
    if (moved) {
      const personGroupId = reassigned ? (target?.personGroupId ?? null) : face.personGroupId;
      const name = reassigned ? (target?.name ?? null) : (face.person?.name ?? null);
      entries.push({
        ...base,
        action: 'box-move',
        fromPersonId: personGroupId,
        fromPersonName: name,
        toPersonId: personGroupId,
        toPersonName: name,
      });
    }
    return entries;
  }

  /**
   * Takes a face off (FL-57: "not a face of anyone"). The decision is recorded in the owner's history
   * either way: a soft delete can be undone, and both are applied again to a face detection finds at
   * the same place later. With `expectedRevision` (FL-38) it is refused when the face changed since.
   */
  async deleteFace(auth: AuthDto, id: string, dto: AssetFaceDeleteDto): Promise<void> {
    await this.requireAccess({ auth, permission: Permission.FaceDelete, ids: [id] });
    const face = await this.personRepository.getFaceById(id, { viewingUserId: auth.user.id }).catch(() => {
      throw new NotFoundException('Face not found');
    });
    const correction: FaceCorrectionInput = {
      ownerId: auth.user.id,
      actorId: auth.user.id,
      action: 'remove',
      faceId: id,
      fromPersonId: face.personGroupId,
      fromPersonName: face.person?.name ?? null,
    };

    await this.partnerOriginRepository.withOriginEdit('asset', [face.assetId], [], async () => {
      if (dto.force) {
        // recorded first: the face row is gone afterwards; a refused delete withdraws it again
        const [recorded] =
          (await this.duringForkWrites('record face corrections', () =>
            this.personRepository.recordFaceCorrections([correction]),
          )) ?? [];
        if (dto.expectedRevision === undefined) {
          await this.personRepository.deleteAssetFace(id);
        } else if (
          (await this.personRepository.deleteFaceAtRevision(id, dto.expectedRevision, { force: true })) === 0
        ) {
          if (recorded) {
            await this.duringForkWrites('withdraw a face correction', () =>
              this.personRepository.deleteFaceCorrection(recorded.id),
            );
          }
          throw staleFaceRemoval();
        }
      } else {
        if (dto.expectedRevision === undefined) {
          await this.personRepository.softDeleteAssetFaces(id);
        } else if (
          (await this.personRepository.deleteFaceAtRevision(id, dto.expectedRevision, { force: false })) === 0
        ) {
          // FL-38: refuse to remove a face someone changed since this client read it
          throw staleFaceRemoval();
        }
        await this.recordFaceCorrections([correction]);
      }
      await this.partnerOriginRepository.markOverridden(
        'asset',
        [face.assetId],
        [AssetOriginField.Faces],
        auth.user.id,
      );
    });
    await this.refreshFeaturePhotos(auth.user.id, [face.personGroupId], id);
    await this.refreshIdentities(auth.user.id, { assetIds: [face.assetId] });
    await this.noteFaceEdit([face.assetId]);
  }

  /** Face overrides commit with the edit; dispatch changes to following copies afterward. */
  async workflowPersonAssets(ownerId: string, personGroupIds: string[]): Promise<string[]> {
    const result: string[] = [];
    let after: string | undefined;
    while (true) {
      const ids = await this.personRepository.getAssetIdsForPeople(ownerId, personGroupIds, { after, limit: 500 });
      result.push(...ids);
      if (ids.length < 500) return result;
      after = ids.at(-1);
    }
  }

  /**
   * FL-927: refresh the people saved in each photo's XMP sidecar. The face change has already been
   * saved, so a failure to queue only leaves the sidecar behind until the next change; it never fails
   * or undoes the edit, and never skips the cleanup after it.
   */
  private async queueFaceSidecars(assetIds: string[]) {
    if (assetIds.length === 0) {
      return;
    }
    try {
      await this.jobRepository.queueAll(
        [...new Set(assetIds)].map((id) => ({ name: JobName.SidecarWrite, data: { id, facesOnly: true } })),
      );
    } catch (error) {
      this.logger.warn(`Unable to queue face sidecar updates for ${assetIds.length} assets: ${error}`);
    }
  }

  async noteFaceEdit(assetIds: string[], videoIds: string[] = []) {
    const changed = [...new Set([...assetIds, ...videoIds])];
    if (changed.length === 0) {
      return;
    }
    await this.emitAssetsChanged(changed);
    await this.queueFaceSidecars(assetIds);
    await this.propagateFaces(assetIds);
    await this.propagateFaces(videoIds, AssetOriginField.Visibility);
  }

  /**
   * Copy the faces of `assetIds` into every partner copy that follows them (one waiting job per photo). Outside
   * any run: detection and each later recognition ask again, and a run keeps only the first request per item.
   */
  private async propagateFaces(assetIds: string[], field = AssetOriginField.Faces) {
    const sources = await this.partnerOriginRepository.getIdsWithFollowers('asset', [...new Set(assetIds)]);
    if (sources.length > 0) {
      await this.jobRepository.queueOutsideRun(
        sources.map((sourceId) => ({
          name: JobName.PartnerPropagate as const,
          data: { kind: 'asset' as const, sourceId, fields: [field] },
        })),
      );
    }
  }

  private async requireFaceSource(asset: FaceSource, assetId: string, expectedSourceRevision?: string) {
    // A develop recipe can crop/rotate (or import a different frame) without changing the
    // legacy edit geometry. Until boxes have a matching inverse mapping, refuse to place them.
    if (await this.assetRepository.getCurrentDevelop(assetId)) {
      throw new ConflictException('Face placement is unavailable for the current developed version.');
    }
    if (expectedSourceRevision !== undefined && expectedSourceRevision !== getFaceSourceRevision(asset)) {
      throw new ConflictException('The image changed since this face was drawn. Reload it before placing faces.');
    }
  }

  /**
   * A box drawn on the displayed preview, in the pixels it is stored in. The client draws on the
   * upright, edited preview; with edits the box is converted back to the original, unedited
   * image, otherwise the preview's size is kept as the face's image size.
   */
  private toStoredFaceBox(
    asset: NonNullable<Awaited<ReturnType<typeof this.assetRepository.getById>>>,
    dto: Pick<AssetFaceBoxDto, 'imageWidth' | 'imageHeight' | 'x' | 'y' | 'width' | 'height'>,
  ): FaceBoxPixels {
    const activeEdits = asset.edits ?? [];
    let targetWidth = dto.imageWidth;
    let targetHeight = dto.imageHeight;
    let startCorner: Point = { x: dto.x, y: dto.y };
    let endCorner: Point = { x: dto.x + dto.width, y: dto.y + dto.height };

    if (activeEdits.length > 0) {
      const hasValidDims =
        Boolean(asset.width) &&
        Boolean(asset.height) &&
        Boolean(asset.exifInfo?.exifImageWidth) &&
        Boolean(asset.exifInfo?.exifImageHeight);
      if (!hasValidDims) {
        throw new BadRequestException('Asset does not have valid dimensions');
      }

      const previewToFullScale = asset.width! / dto.imageWidth;
      const scaledCorners: [Point, Point] = [
        { x: startCorner.x * previewToFullScale, y: startCorner.y * previewToFullScale },
        { x: endCorner.x * previewToFullScale, y: endCorner.y * previewToFullScale },
      ];

      const [unmappedStart, unmappedEnd] = transformPoints(
        scaledCorners,
        activeEdits,
        { width: asset.width!, height: asset.height! },
        { inverse: true },
      ).points;

      startCorner = {
        x: Math.min(unmappedStart.x, unmappedEnd.x),
        y: Math.min(unmappedStart.y, unmappedEnd.y),
      };
      endCorner = {
        x: Math.max(unmappedStart.x, unmappedEnd.x),
        y: Math.max(unmappedStart.y, unmappedEnd.y),
      };

      const sourceSize = getDimensions(asset.exifInfo!);
      targetWidth = sourceSize.width;
      targetHeight = sourceSize.height;
    }

    return {
      imageWidth: targetWidth,
      imageHeight: targetHeight,
      boundingBoxX1: Math.round(startCorner.x),
      boundingBoxX2: Math.round(endCorner.x),
      boundingBoxY1: Math.round(startCorner.y),
      boundingBoxY2: Math.round(endCorner.y),
    };
  }

  private async mapStoredFace(auth: AuthDto, id: string): Promise<AssetFaceResponseDto> {
    const row = await this.personRepository.getFaceForCorrection(id, { viewingUserId: auth.user.id });
    if (!row) {
      throw new NotFoundException('Face not found');
    }
    const assetRow = await this.assetRepository.getForFaces(row.assetId);
    return mapFaces(row, auth, assetRow.edits, getDimensions(assetRow));
  }
}
