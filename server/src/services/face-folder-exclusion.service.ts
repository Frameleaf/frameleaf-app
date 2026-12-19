import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import type { AuthDto } from 'src/dtos/auth.dto.js';
import {
  FaceFolderExclusionCreateDto,
  FaceFolderExclusionCreateResponseDto,
  FaceFolderExclusionPreviewQueryDto,
  FaceFolderExclusionPreviewResponseDto,
  FaceFolderExclusionResponseDto,
} from 'src/dtos/face-folder-exclusion.dto.js';
import { JobName } from 'src/enum.js';
import { publicationTransaction } from 'src/queue/transaction.js';
import { BaseService } from 'src/services/base.service.js';
import { PersonService } from 'src/services/person.service.js';
import { asDateTimeString } from 'src/utils/date.js';
import { FACE_FOLDER_EXCLUSION_MAX_BYTES, normaliseFaceFolderPrefix } from 'src/utils/face-folder-exclusion.js';

type ExclusionRow = { id: string; pathPrefix: string; createdAt: Date | string };

const mapExclusion = ({ id, pathPrefix, createdAt }: ExclusionRow): FaceFolderExclusionResponseDto => ({
  id,
  pathPrefix,
  createdAt: asDateTimeString(createdAt),
});

/**
 * FL-934: folders whose photos an owner leaves out of face recognition. Each owner keeps their own list, matched
 * against their own photos only. Leaving a folder out removes the faces no one confirmed from its photos; taking
 * it back in finds faces there again.
 */
@Injectable()
export class FaceFolderExclusionService extends BaseService {
  async getAll(auth: AuthDto): Promise<FaceFolderExclusionResponseDto[]> {
    const rows = await this.personRepository.getFaceFolderExclusions(auth.user.id);
    return rows.map((row) => mapExclusion(row));
  }

  async preview(
    auth: AuthDto,
    dto: FaceFolderExclusionPreviewQueryDto,
  ): Promise<FaceFolderExclusionPreviewResponseDto> {
    const pathPrefix = this.requirePrefix(dto.pathPrefix);
    const counts = await this.personRepository.getFaceFolderPreview(auth.user.id, pathPrefix);
    return { pathPrefix, ...counts };
  }

  async create(auth: AuthDto, dto: FaceFolderExclusionCreateDto): Promise<FaceFolderExclusionCreateResponseDto> {
    const ownerId = auth.user.id;
    const pathPrefix = this.requirePrefix(dto.pathPrefix);
    // The exclusion, the removal and its follow-up work commit together under the owner's face-folder lock, which
    // a face publication also takes (`publishDetectedFaces`): faces published before it are removed here, and a
    // publication after it sees the folder left out. FL-1945: the follow-up is part of the same transaction, so
    // faces are never gone with a person's main photo unrepaired or the jobs unqueued; a failure undoes it all.
    const { exclusion, removed } = await this.personRepository.withMergeWrite(async () => {
      await this.personRepository.lockFaceFolders(ownerId);
      const exclusion = await this.personRepository.createFaceFolderExclusion(ownerId, pathPrefix);
      const removed = await this.personRepository.removeUnconfirmedFolderFaces(ownerId, pathPrefix);
      // the photos' faces are settled, so the overnight check does not queue them
      await this.personRepository.markFaceFolderExcludedDetected(ownerId);
      if (removed.faceCount > 0) {
        const thumbnails = await BaseService.create(PersonService, this).chooseFeaturePhotos(removed.featured);
        const tx = publicationTransaction.getStore();
        if (!tx) {
          // without it the jobs would commit on their own, apart from the removal
          throw new Error('Face folder exclusion follow-up needs the removal transaction');
        }
        await this.jobRepository.queueAllInTransaction(tx, [
          ...thumbnails,
          ...removed.assetIds.map((id) => ({ name: JobName.SidecarWrite, data: { id, facesOnly: true } }) as const),
          { name: JobName.PersonIdentityRefresh, data: { ownerId, assetIds: removed.assetIds } },
          // people left with no faces go
          { name: JobName.PersonCleanup },
        ]);
      }
      return { exclusion, removed };
    }, ownerId);

    if (removed.faceCount > 0) {
      this.logger.log(`Removed ${removed.faceCount} unconfirmed faces from ${removed.assetIds.length} assets`);
      await this.emitAssetsChanged(removed.assetIds);
    }

    return { ...mapExclusion(exclusion), removedFaceCount: removed.faceCount };
  }

  async delete(auth: AuthDto, id: string): Promise<void> {
    const ownerId = auth.user.id;
    // The removal and the reset commit together, so the photos are never left marked done with their folder back
    // in; once they are unfinished, the overnight check queues any the selection below does not reach.
    const exclusion = await this.personRepository.withMergeWrite(async () => {
      await this.personRepository.lockFaceFolders(ownerId);
      const deleted = await this.personRepository.deleteFaceFolderExclusion(ownerId, id);
      if (deleted) {
        // photos still in another excluded folder of the owner's stay out
        await this.personRepository.resetFaceFolderDetected(ownerId, deleted.pathPrefix);
      }
      return deleted;
    }, ownerId);
    if (!exclusion) {
      throw new NotFoundException('Folder exclusion not found');
    }
    await this.jobRepository.queueSelection(
      JobName.AssetDetectFaces,
      this.assetJobRepository.selectionForFaceFolderDetection(ownerId, exclusion.pathPrefix),
    );
  }

  private requirePrefix(input: string): string {
    const prefix = normaliseFaceFolderPrefix(input);
    if (!prefix) {
      throw new BadRequestException(
        `Choose a folder: an absolute path other than the top-level folder, of at most ${FACE_FOLDER_EXCLUSION_MAX_BYTES} bytes`,
      );
    }
    return prefix;
  }
}
