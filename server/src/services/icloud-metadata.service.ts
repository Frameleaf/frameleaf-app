import { Injectable } from '@nestjs/common';
import type { ArgOf } from 'src/repositories/event.repository.js';
import { OnEvent } from 'src/decorators.js';
import { JobName } from 'src/enum.js';
import { EventRepository } from 'src/repositories/event.repository.js';
import { ICloudMetadataRepository } from 'src/repositories/icloud-metadata.repository.js';
import { JobRepository } from 'src/repositories/job.repository.js';

@Injectable()
export class ICloudMetadataService {
  constructor(
    private readonly repository: ICloudMetadataRepository,
    private readonly eventRepository: EventRepository,
    private readonly jobRepository: JobRepository,
  ) {}

  /** `cursor` is a sync run's place among the photos: see the repository's `reconcile` (FL-2472). */
  async reconcile(connectionId: string, ownerId: string, cursor?: { after?: string }): Promise<boolean> {
    const locked: string[] = [];
    const relocated: string[] = [];
    try {
      return await this.repository.reconcile(connectionId, ownerId, undefined, locked, relocated, cursor);
    } finally {
      try {
        await this.afterLocked(locked, ownerId);
      } finally {
        await this.afterRelocated(relocated);
      }
    }
  }

  @OnEvent({ name: 'AssetMetadataExtracted', priority: -100 })
  async onAssetMetadataExtracted({ assetId, userId }: ArgOf<'AssetMetadataExtracted'>): Promise<void> {
    const locked: string[] = [];
    const relocated: string[] = [];
    try {
      await this.repository.afterExtraction(assetId, userId, locked, relocated);
    } finally {
      try {
        await this.afterLocked(locked, userId);
      } finally {
        await this.afterRelocated(relocated);
      }
    }
  }

  /**
   * An Apple Hidden photo is locked (FL-34) in the reconciler's transaction; once that commits, the
   * same follow-up as any other lock runs: new thumbnails for people whose featured face it was,
   * replaced profile pictures, and the update pushed to the owner's open sessions.
   */
  private async afterLocked(assetIds: string[], userId: string) {
    if (assetIds.length > 0) {
      await this.eventRepository.emit('AssetLockAll', { assetIds, userId });
    }
  }

  /** FL-1953: a location set in Apple Photos is named by a metadata read, which geocodes a locked location. */
  private async afterRelocated(assetIds: string[]) {
    if (assetIds.length > 0) {
      await this.jobRepository.queueAll(assetIds.map((id) => ({ name: JobName.AssetExtractMetadata, data: { id } })));
    }
  }
}
