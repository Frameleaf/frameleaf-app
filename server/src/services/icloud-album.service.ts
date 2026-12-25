import { Injectable } from '@nestjs/common';
import { type AlbumContents, ICloudAlbumRepository } from 'src/repositories/icloud-album.repository.js';
import { JobRepository } from 'src/repositories/job.repository.js';
import { PartnerOriginRepository } from 'src/repositories/partner-origin.repository.js';
import { recordAlbumContents } from 'src/services/partner-copy.service.js';

@Injectable()
export class ICloudAlbumService {
  constructor(
    private readonly repository: ICloudAlbumRepository,
    private readonly partnerOrigin: PartnerOriginRepository,
    private readonly job: JobRepository,
  ) {}

  /** Returns false when another bounded page is required. */
  async reconcile(connectionId: string, ownerId: string): Promise<boolean> {
    const contents: AlbumContents = new Map();
    const complete = await this.repository.reconcile(connectionId, ownerId, contents);
    for (const [albumId, placed] of contents) {
      await recordAlbumContents({ partnerOrigin: this.partnerOrigin, job: this.job }, albumId, placed, true);
    }
    return complete;
  }
}
