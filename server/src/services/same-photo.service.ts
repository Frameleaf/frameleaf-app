import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { exiftool } from 'exiftool-vendored';
import { randomUUID } from 'node:crypto';
import { basename } from 'node:path';
import type { AuthDto } from 'src/dtos/auth.dto.js';
import type {
  SamePhotoAnswerDto,
  SamePhotoAnsweredListResponseDto,
  SamePhotoAnsweredQueryDto,
  SamePhotoConfirmStrongResponseDto,
  SamePhotoDecisionDto,
  SamePhotoListQueryDto,
  SamePhotoPairDto,
  SamePhotoPairListResponseDto,
  SamePhotoSummaryResponseDto,
  SamePhotoUndoBatchResponseDto,
  SamePhotoUndoResponseDto,
} from 'src/dtos/same-photo.dto.js';
import { CacheControl } from 'src/enum.js';
import { CryptoRepository } from 'src/repositories/crypto.repository.js';
import { FoundFileRepository } from 'src/repositories/found-file.repository.js';
import { LoggingRepository } from 'src/repositories/logging.repository.js';
import { type SamePhotoDecisionRecord, SamePhotoRepository } from 'src/repositories/same-photo.repository.js';
import { StorageRepository } from 'src/repositories/storage.repository.js';
import { FileDownloadResponse } from 'src/utils/file.js';
import { isLockedPath } from 'src/utils/locked-read.js';
import { mimeTypes } from 'src/utils/mime-types.js';
import {
  type SamePhotoEvidence,
  type SamePhotoGroup,
  buildSamePhotoEvidence,
  classifySamePhotoMatch,
  formatCameraName,
  formatDisplayPath,
  markTogetherEligible,
} from 'src/utils/same-photo.js';

type GroupedPair = {
  assetId: string;
  fileName: string;
  group: SamePhotoGroup;
  isFavorite: boolean;
  facts: {
    takenAt: string | null;
    camera: string | null;
    width: number | null;
    height: number | null;
    sizeInBytes: number | null;
  };
  files: Array<{
    foundFileId: string;
    fileName: string;
    displayPath: string;
    added: boolean;
    addedAssetId: string | null;
    addedAt: string | null;
    group: SamePhotoGroup;
    same: SamePhotoEvidence;
    facts: {
      takenAt: string | null;
      camera: string | null;
      width: number | null;
      height: number | null;
      sizeInBytes: number | null;
    };
  }>;
};

const GROUP_RANK: Record<SamePhotoGroup, number> = { strong: 0, likely: 1, possible: 2 };

/**
 * FL-2467: Library Care found files, part 3: Same Photo?
 * Suggests likely matches between found files in the signed-in account's own folders and that
 * account's missing photos. Always asked, never automatic. Administrators see only anonymized
 * counts of other people's waiting pairs — never pictures, names, or file names.
 */
@Injectable()
export class SamePhotoService {
  constructor(
    private logger: LoggingRepository,
    private samePhotoRepository: SamePhotoRepository,
    private foundFileRepository: FoundFileRepository,
    private cryptoRepository: CryptoRepository,
    private storageRepository: StorageRepository,
  ) {
    this.logger.setContext(SamePhotoService.name);
  }

  private readonly metadataExtractionInFlight = new Map<string, Promise<void>>();

  /** Schedules lazy EXIF extraction for unadded found files in the background so GET requests never block on exiftool. */
  private scheduleUnaddedMetadata(ownerId: string): void {
    if (this.metadataExtractionInFlight.has(ownerId)) {
      return;
    }
    const work = this.ensureUnaddedMetadata(ownerId)
      .catch((error) => {
        this.logger.warn(
          `Background same-photo metadata extraction failed for ${ownerId}: ${error instanceof Error ? error.message : String(error)}`,
        );
      })
      .finally(() => {
        if (this.metadataExtractionInFlight.get(ownerId) === work) {
          this.metadataExtractionInFlight.delete(ownerId);
        }
      });
    this.metadataExtractionInFlight.set(ownerId, work);
  }

  /** Lazily extracts and persists lightweight EXIF metadata for unadded found files so Strong/Likely matching works. */
  private async ensureUnaddedMetadata(ownerId: string): Promise<void> {
    const pending = await this.samePhotoRepository.findUnaddedFilesNeedingMetadata(ownerId, 100);
    for (const item of pending) {
      try {
        if ((await isLockedPath(item.path)) || !(await this.storageRepository.checkFileExists(item.path))) {
          continue;
        }
        const tags = await exiftool.read(item.path);
        const rawDate = tags.DateTimeOriginal;
        const dateTimeOriginal =
          rawDate && typeof rawDate === 'object' && 'toDate' in rawDate && typeof rawDate.toDate === 'function'
            ? rawDate.toDate()
            : typeof rawDate === 'string'
              ? new Date(rawDate)
              : null;
        const validDate = dateTimeOriginal && !Number.isNaN(dateTimeOriginal.getTime()) ? dateTimeOriginal : null;
        const width =
          typeof tags.ExifImageWidth === 'number'
            ? tags.ExifImageWidth
            : typeof tags.ImageWidth === 'number'
              ? tags.ImageWidth
              : null;
        const height =
          typeof tags.ExifImageHeight === 'number'
            ? tags.ExifImageHeight
            : typeof tags.ImageHeight === 'number'
              ? tags.ImageHeight
              : null;
        await this.samePhotoRepository.updateFoundFileMetadata(item.id, {
          dateTimeOriginal: validDate,
          cameraMake: typeof tags.Make === 'string' ? tags.Make : null,
          cameraModel: typeof tags.Model === 'string' ? tags.Model : null,
          exifImageWidth: width,
          exifImageHeight: height,
        });
      } catch {
        // Mark as attempted with null fields so unreadable files are not re-read on every page load
        await this.samePhotoRepository
          .updateFoundFileMetadata(item.id, {
            dateTimeOriginal: null,
            cameraMake: null,
            cameraModel: null,
            exifImageWidth: null,
            exifImageHeight: null,
          })
          .catch(() => {});
      }
    }
  }

  /** Computes all classified candidate pairs for one user, grouped by missing photo. */
  private async computePairs(ownerId: string): Promise<GroupedPair[]> {
    this.scheduleUnaddedMetadata(ownerId);
    const rawRows = await this.samePhotoRepository.findCandidateRows(ownerId);
    const byAsset = new Map<string, GroupedPair>();

    for (const row of rawRows) {
      const candidateFileName = basename(row.foundPath);
      const assetSize = row.assetSizeInBytes === null ? null : Number(row.assetSizeInBytes);
      const foundSize = row.foundSizeInBytes === null ? null : Number(row.foundSizeInBytes);
      const assetTakenAt = row.assetTakenAt ? new Date(row.assetTakenAt) : null;
      const foundTakenAt = row.foundTakenAt ? new Date(row.foundTakenAt) : null;

      const same = buildSamePhotoEvidence(
        {
          fileName: row.assetFileName,
          takenAt: assetTakenAt,
          cameraMake: row.assetMake,
          cameraModel: row.assetModel,
          width: row.assetWidth,
          height: row.assetHeight,
          sizeInBytes: assetSize,
        },
        {
          fileName: candidateFileName,
          takenAt: foundTakenAt,
          cameraMake: row.foundMake,
          cameraModel: row.foundModel,
          width: row.foundWidth,
          height: row.foundHeight,
          sizeInBytes: foundSize,
        },
      );

      const group = classifySamePhotoMatch(same);
      if (!group) {
        continue;
      }

      let pair = byAsset.get(row.assetId);
      if (!pair) {
        pair = {
          assetId: row.assetId,
          fileName: row.assetFileName,
          group,
          isFavorite: row.assetFavorite,
          facts: {
            takenAt: assetTakenAt ? assetTakenAt.toISOString() : null,
            camera: formatCameraName(row.assetMake, row.assetModel),
            width: row.assetWidth,
            height: row.assetHeight,
            sizeInBytes: assetSize,
          },
          files: [],
        };
        byAsset.set(row.assetId, pair);
      } else if (GROUP_RANK[group] < GROUP_RANK[pair.group]) {
        pair.group = group;
      }

      pair.files.push({
        foundFileId: row.foundFileId,
        fileName: candidateFileName,
        displayPath: formatDisplayPath(row.foundPath),
        added: row.foundOutcome === 'added' && row.addedAssetId !== null,
        addedAssetId: row.addedAssetId,
        addedAt: row.foundOutcome === 'added' ? new Date(row.foundSortedAt).toISOString() : null,
        group,
        same,
        facts: {
          takenAt: foundTakenAt ? foundTakenAt.toISOString() : null,
          camera: formatCameraName(row.foundMake, row.foundModel),
          width: row.foundWidth,
          height: row.foundHeight,
          sizeInBytes: foundSize,
        },
      });
    }

    // Keep best candidate files first within each missing photo
    for (const pair of byAsset.values()) {
      pair.files.sort((a, b) => GROUP_RANK[a.group] - GROUP_RANK[b.group]);
    }

    return byAsset.values().toArray();
  }

  /** Summary counts for the signed-in person, plus anonymized other-people counts for administrators. */
  async getSummary(auth: AuthDto): Promise<SamePhotoSummaryResponseDto> {
    const [pairs, answered, otherPeople] = await Promise.all([
      this.computePairs(auth.user.id),
      this.samePhotoRepository.countActiveDecisions(auth.user.id),
      auth.user.isAdmin ? this.samePhotoRepository.countOtherPeopleWaiting(auth.user.id) : Promise.resolve(null),
    ]);

    const strongPairs = pairs.filter((p) => p.group === 'strong');
    const strongAddedIds = strongPairs
      .flatMap((p) => p.files.map((f) => f.addedAssetId))
      .filter((id): id is string => id !== null);
    const strongBlocks = await this.samePhotoRepository.getAddedAssetBlocks(strongAddedIds);

    const togetherSet = markTogetherEligible(
      pairs.map((pair) => ({
        assetId: pair.assetId,
        group: pair.group,
        files: pair.files.map((file) => ({
          foundFileId: file.foundFileId,
          group: file.group,
          blockedReason: file.addedAssetId ? (strongBlocks.get(file.addedAssetId)?.reason ?? null) : null,
        })),
      })),
    );

    const strong = strongPairs.length;
    const likely = pairs.filter((p) => p.group === 'likely').length;
    const possible = pairs.filter((p) => p.group === 'possible').length;

    const previewCandidates = pairs.slice(0, 12).map((p) => p.assetId);
    const keepsMap = await this.samePhotoRepository.getAssetKeeps(previewCandidates);
    const previewAssetIds = previewCandidates.filter((id) => keepsMap.get(id)?.hasPreview).slice(0, 5);

    return {
      strong,
      together: togetherSet.size,
      likely,
      possible,
      total: strong + likely + possible,
      answered,
      previewAssetIds,
      otherPeople,
    };
  }

  /** Lists one page of waiting pairs in a confidence tier for the signed-in person. */
  async listPairs(auth: AuthDto, dto: SamePhotoListQueryDto): Promise<SamePhotoPairListResponseDto> {
    const pairs = await this.computePairs(auth.user.id);
    const inGroup = pairs.filter((pair) => pair.group === dto.group);
    const skip = dto.skip ?? 0;
    const take = dto.take ?? 50;
    const slice = inGroup.slice(skip, skip + take);

    const assetIds = slice.map((p) => p.assetId);
    const addedIds = slice.flatMap((p) => p.files.map((f) => f.addedAssetId)).filter((id): id is string => id !== null);

    // For strong group, we need full 1-to-1 together eligibility across all pairs
    const allStrongAddedIds =
      dto.group === 'strong'
        ? pairs.flatMap((p) => p.files.map((f) => f.addedAssetId)).filter((id): id is string => id !== null)
        : addedIds;

    const [keepsMap, blocksMap] = await Promise.all([
      this.samePhotoRepository.getAssetKeeps(assetIds),
      this.samePhotoRepository.getAddedAssetBlocks([...new Set([...addedIds, ...allStrongAddedIds])]),
    ]);

    const togetherSet =
      dto.group === 'strong'
        ? markTogetherEligible(
            pairs.map((pair) => ({
              assetId: pair.assetId,
              group: pair.group,
              files: pair.files.map((file) => ({
                foundFileId: file.foundFileId,
                group: file.group,
                blockedReason: file.addedAssetId ? (blocksMap.get(file.addedAssetId)?.reason ?? null) : null,
              })),
            })),
          )
        : new Set<string>();

    const items: SamePhotoPairDto[] = slice.map((pair) => {
      const keeps = keepsMap.get(pair.assetId);
      return {
        assetId: pair.assetId,
        fileName: pair.fileName,
        hasPreview: keeps?.hasPreview ?? false,
        group: pair.group,
        together: togetherSet.has(pair.assetId),
        keeps: {
          albumCount: keeps?.albumCount ?? 0,
          personCount: keeps?.personCount ?? 0,
          isEdited: keeps?.isEdited ?? false,
          isFavorite: pair.isFavorite,
        },
        facts: pair.facts,
        files: pair.files.map((file) => {
          const block = file.addedAssetId ? blocksMap.get(file.addedAssetId) : undefined;
          return {
            foundFileId: file.foundFileId,
            fileName: file.fileName,
            displayPath: file.displayPath,
            added: file.added,
            addedAssetId: file.addedAssetId,
            addedAt: file.addedAt,
            blockedReason: block?.reason ?? null,
            blockedAlbumName: block?.albumName ?? null,
            group: file.group,
            same: file.same,
            facts: file.facts,
          };
        }),
      };
    });

    return { items, total: inGroup.length };
  }

  /** Lists the signed-in person's active answers (batch summaries + individual answers). */
  async listAnswered(auth: AuthDto, dto: SamePhotoAnsweredQueryDto): Promise<SamePhotoAnsweredListResponseDto> {
    const skip = dto.skip ?? 0;
    const take = dto.take ?? 50;
    const { batches, items, total } = await this.samePhotoRepository.listAnswered(auth.user.id, skip, take);

    return {
      batches: batches.map((batch) => ({
        batchId: batch.batchId,
        count: batch.count,
        decidedAt: batch.decidedAt.toISOString(),
      })),
      items: items.map((item) => this.mapDecision(item)),
      total,
    };
  }

  /** Serves one of the signed-in person's own found files for preview in Same Photo?. */
  async getFoundFilePicture(auth: AuthDto, foundFileId: string): Promise<FileDownloadResponse> {
    const file = await this.foundFileRepository.get(foundFileId);
    if (!file || file.outcome === 'tidied') {
      throw new NotFoundException('Found file not found');
    }
    if (!file.effectiveOwnerId || file.effectiveOwnerId !== auth.user.id) {
      throw new ForbiddenException('This file belongs to another account');
    }
    if (
      (await isLockedPath(file.path)) ||
      (await this.samePhotoRepository.isFoundFileLockedByAsset(file.assetId, file.path))
    ) {
      throw new ForbiddenException('This file is Locked');
    }
    return new FileDownloadResponse({
      path: file.path,
      fileName: basename(file.path),
      contentType: mimeTypes.lookup(file.path),
      cacheControl: CacheControl.PrivateWithoutCache,
    });
  }

  /** Confirms that a found file is the same photo as a missing photo. */
  async confirm(auth: AuthDto, dto: SamePhotoAnswerDto): Promise<SamePhotoDecisionDto> {
    return this.confirmOne(auth.user.id, dto.assetId, dto.foundFileId, null);
  }

  /** Records that a found file is not the same photo as a missing photo. */
  async reject(auth: AuthDto, dto: SamePhotoAnswerDto): Promise<SamePhotoDecisionDto> {
    const file = await this.foundFileRepository.get(dto.foundFileId);
    if (!file || !file.effectiveOwnerId || file.effectiveOwnerId !== auth.user.id) {
      throw new ForbiddenException('This file belongs to another account');
    }
    if (!(await this.samePhotoRepository.isAssetOwnedBy(dto.assetId, auth.user.id))) {
      throw new ForbiddenException('This photo belongs to another account');
    }
    const decision = await this.samePhotoRepository.recordRejection(auth.user.id, dto.assetId, dto.foundFileId);
    return this.mapDecision(decision);
  }

  /** Confirms all 1-to-1 unblocked strong matches for the signed-in person in one undoable batch. */
  async confirmStrong(auth: AuthDto): Promise<SamePhotoConfirmStrongResponseDto> {
    const pairs = await this.computePairs(auth.user.id);
    const strongAddedIds = pairs
      .filter((p) => p.group === 'strong')
      .flatMap((p) => p.files.map((f) => f.addedAssetId))
      .filter((id): id is string => id !== null);
    const blocksMap = await this.samePhotoRepository.getAddedAssetBlocks(strongAddedIds);

    const togetherSet = markTogetherEligible(
      pairs.map((pair) => ({
        assetId: pair.assetId,
        group: pair.group,
        files: pair.files.map((file) => ({
          foundFileId: file.foundFileId,
          group: file.group,
          blockedReason: file.addedAssetId ? (blocksMap.get(file.addedAssetId)?.reason ?? null) : null,
        })),
      })),
    );

    const targets = pairs.filter((p) => togetherSet.has(p.assetId));
    if (targets.length === 0) {
      return { confirmed: 0, skipped: 0, batchId: null };
    }

    const batchId = randomUUID();
    let confirmed = 0;
    let skipped = 0;
    for (const pair of targets) {
      try {
        await this.confirmOne(auth.user.id, pair.assetId, pair.files[0].foundFileId, batchId);
        confirmed++;
      } catch (error) {
        skipped++;
        this.logger.warn(
          `Skipped strong match ${pair.assetId}: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }

    return { confirmed, skipped, batchId: confirmed > 0 ? batchId : null };
  }

  /** Undoes a single Same Photo? answer (Confirm or Not the same) for its owner. */
  async undoDecision(auth: AuthDto, decisionId: string): Promise<SamePhotoUndoResponseDto> {
    const decision = await this.samePhotoRepository.getDecision(decisionId);
    if (!decision || decision.undoneAt) {
      throw new NotFoundException('Decision not found');
    }
    if (decision.ownerId !== auth.user.id) {
      throw new ForbiddenException('Only the photo owner can undo this answer');
    }

    if (decision.decision === 'rejected') {
      const undone = await this.samePhotoRepository.undoRejection(decision.id, auth.user.id);
      return { undone, decision: 'rejected' };
    }

    const result = await this.samePhotoRepository.undoConfirmation(decision.id, auth.user.id);
    if (!result.ok) {
      switch (result.reason) {
        case 'locked': {
          throw new ConflictException('This photo is Locked now, so this answer cannot be undone');
        }
        case 'shared': {
          throw new ConflictException('Another photo uses the same file now, so this answer cannot be undone');
        }
        case 'changed': {
          throw new ConflictException('The photo has changed since you confirmed this match');
        }
        case 'not-found': {
          throw new NotFoundException('Decision not found');
        }
      }
    }
    return { undone: true, decision: 'confirmed' };
  }

  /** Undoes all active confirmations in one "Confirm all strong matches" batch. */
  async undoBatch(auth: AuthDto, batchId: string): Promise<SamePhotoUndoBatchResponseDto> {
    const decisions = await this.samePhotoRepository.getActiveBatchDecisions(auth.user.id, batchId);
    if (decisions.length === 0) {
      throw new NotFoundException('Batch not found');
    }
    let undone = 0;
    let skipped = 0;
    for (const decision of decisions) {
      const result = await this.samePhotoRepository.undoConfirmation(decision.id, auth.user.id);
      if (result.ok) {
        undone++;
      } else {
        skipped++;
      }
    }
    return { undone, skipped };
  }

  private async confirmOne(
    ownerId: string,
    assetId: string,
    foundFileId: string,
    batchId: string | null,
  ): Promise<SamePhotoDecisionDto> {
    const file = await this.foundFileRepository.get(foundFileId);
    if (!file || file.outcome === 'tidied' || file.outcome === 'back') {
      throw new NotFoundException('Found file not found');
    }
    if (!file.effectiveOwnerId || file.effectiveOwnerId !== ownerId) {
      throw new ForbiddenException('This file belongs to another account');
    }
    if (await isLockedPath(file.path)) {
      throw new ConflictException('This file is Locked');
    }
    if (!(await this.storageRepository.checkFileExists(file.path))) {
      throw new BadRequestException('The found file is no longer on the drive');
    }

    const stat = await this.storageRepository.stat(file.path);
    const unchanged =
      stat.size === Number(file.sizeInBytes) && stat.mtime.getTime() === new Date(file.modifiedAt).getTime();

    let sha1 = unchanged ? file.sha1 : null;
    let sha256 = unchanged ? file.sha256 : null;
    let sizeInBytes = stat.size;
    if (!sha1 || !sha256) {
      const digests = await this.cryptoRepository.hashFileDigests(file.path);
      sha1 = digests.sha1;
      sha256 = digests.sha256;
      sizeInBytes = digests.sizeInBytes;
    }

    const result = await this.samePhotoRepository.confirmMatch({
      ownerId,
      assetId,
      foundFileId,
      foundPath: file.path,
      sha1,
      sha256,
      sizeInBytes,
      batchId,
    });

    if (!result.ok) {
      switch (result.reason) {
        case 'blocked-added': {
          throw new ConflictException(
            'This file was already added to your library and has been edited, favorited, or put in an album since',
          );
        }
        case 'locked': {
          throw new ConflictException('This photo is Locked');
        }
        case 'changed': {
          throw new ConflictException('This match is no longer available');
        }
        case 'not-found': {
          throw new NotFoundException('Missing photo not found');
        }
      }
    }

    return this.mapDecision(result.decision);
  }

  private mapDecision(record: SamePhotoDecisionRecord): SamePhotoDecisionDto {
    return {
      id: record.id,
      assetId: record.assetId,
      assetFileName: record.assetFileName,
      foundFileId: record.foundFileId,
      foundFileName: basename(record.foundPath),
      addedAssetId: record.mergedAssetId,
      decision: record.decision,
      decidedAt: new Date(record.decidedAt).toISOString(),
    };
  }
}
