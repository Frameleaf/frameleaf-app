import { ForbiddenException, Inject, Injectable } from '@nestjs/common';
import type { AuthDto } from 'src/dtos/auth.dto.js';
import {
  ConnectAddAssetsDto,
  ConnectAddTagsDto,
  ConnectCreateCommentDto,
  ConnectReplaceTagsDto,
  ConnectSearchDto,
  ConnectUpdateAlbumDto,
  ConnectUpdateAssetDto,
} from 'src/dtos/connect.dto.js';
import { JobName } from 'src/enum.js';
import { ConnectRepository } from 'src/repositories/connect.repository.js';
import { AlbumOriginField } from 'src/repositories/partner-origin.repository.js';
import { AlbumService } from 'src/services/album.service.js';
import { AssetService } from 'src/services/asset.service.js';
import { BaseService } from 'src/services/base.service.js';
import { propagateAlbumFields } from 'src/services/partner-copy.service.js';
import { TagService } from 'src/services/tag.service.js';
import { ConnectWorkspace, requireConnectPolicy, requireConnectScope } from 'src/utils/connect-policy.js';
import { stableServerId } from 'src/utils/frameleaf-server-identity.js';

@Injectable()
export class ConnectService extends BaseService {
  @Inject(ConnectRepository)
  private connectRepository!: ConnectRepository;
  @Inject(AlbumService)
  private albumService!: AlbumService;
  @Inject(TagService)
  private tagService!: TagService;
  @Inject(AssetService)
  private assetService!: AssetService;

  async capabilities(auth: AuthDto) {
    const accessPolicy = requireConnectPolicy(auth);
    return {
      protocolVersion: 1 as const,
      server: {
        id: await stableServerId({ systemMetadataRepository: this.systemMetadataRepository }),
        name: 'Frameleaf',
      },
      displayIdentity: { name: auth.user.name },
      connection: { grantId: auth.oauthApp!.grantId, libraryUserId: auth.user.id },
      scopes: auth.oauthApp!.scopes,
      accessPolicy,
      policyRevision: auth.oauthApp!.policyRevision ?? 0,
      albums: await this.connectRepository.albums(auth),
      limits: { maxPageSize: 100 as const },
      supportedTypes: { read: ['IMAGE', 'VIDEO'], upload: { photo: [], design: [] } },
    };
  }

  async albums(auth: AuthDto) {
    requireConnectPolicy(auth);
    return { items: await this.connectRepository.albums(auth) };
  }

  async search(auth: AuthDto, dto: ConnectSearchDto) {
    requireConnectScope(auth, 'library:read');
    if (
      dto.albumId &&
      (await this.connectRepository.albums(auth)).every((album) => !(album.id === dto.albumId && album.canRead))
    )
      throw new ForbiddenException('Album is not readable');
    return this.connectRepository.search(auth, dto);
  }

  async asset(auth: AuthDto, id: string) {
    requireConnectScope(auth, 'library:read');
    return this.connectRepository.asset(auth, id);
  }

  requireReadableAssets(auth: AuthDto, ids: string[]) {
    return this.connectRepository.requireReadableAssets(auth, ids);
  }
  requireWritableAlbum(auth: AuthDto, id: string) {
    return this.connectRepository.requireWritableAlbum(auth, id);
  }
  requireWorkspace(auth: AuthDto, workspace: ConnectWorkspace) {
    if (!requireConnectPolicy(auth).writeWorkspaces.includes(workspace))
      throw new ForbiddenException('Workspace is not writable');
  }

  async addAssets(auth: AuthDto, id: string, dto: ConnectAddAssetsDto) {
    return this.connectRepository.withGrantWrite(auth, async (current) => {
      requireConnectScope(current, 'albums:write');
      await this.connectRepository.requireWritableAlbum(current, id);
      await this.connectRepository.requireReadableAssets(current, dto.assetIds);
      return this.albumService.addAssets(current, id, { ids: dto.assetIds });
    });
  }

  async addTags(auth: AuthDto, id: string, dto: ConnectAddTagsDto) {
    return this.connectRepository.withGrantWrite(auth, async (current) => {
      requireConnectScope(current, 'tags:write');
      await this.connectRepository.requireReadableAssets(current, [id], true);
      return { tagIds: await this.tagAsset(current, id, dto.tags) };
    });
  }

  /** Brings the tags this app gave the photo in line with the list. Tags added in Frameleaf are the person's and stay. */
  async replaceTags(auth: AuthDto, id: string, dto: ConnectReplaceTagsDto) {
    return this.connectRepository.withGrantWrite(auth, async (current) => {
      requireConnectScope(current, 'tags:write');
      await this.connectRepository.requireReadableAssets(current, [id], true);
      const tagIds = await this.tagAsset(current, id, dto.tags);
      for (const tagId of await this.connectRepository.getAppTagIds(current, id)) {
        if (!tagIds.includes(tagId)) await this.tagService.removeAssets(current, tagId, { ids: [id] });
      }
      return { tagIds };
    });
  }

  private async tagAsset(auth: AuthDto, id: string, names: string[]) {
    const tagIds: string[] = [];
    for (const name of new Set(names)) {
      const tag = await this.tagService.create(auth, { name });
      const [result] = await this.tagService.addAssets(auth, tag.id, { ids: [id] });
      if (!result.success && result.error !== 'duplicate') throw new ForbiddenException('Asset could not be tagged');
      if (result.success) await this.connectRepository.markAppTag(auth, id, tag.id);
      tagIds.push(tag.id);
    }
    return tagIds;
  }

  async updateAsset(auth: AuthDto, id: string, dto: ConnectUpdateAssetDto) {
    const result = await this.connectRepository.withGrantWrite(auth, async (current) => {
      if (!current.oauthApp!.scopes.includes('photos:upload') && !current.oauthApp!.scopes.includes('tags:write')) {
        requireConnectScope(current, 'photos:upload');
      }
      await this.connectRepository.requireReadableAssets(current, [id], true);
      const { description, dateTimeOriginal, rating, ...rest } = dto;
      const update = {
        ...rest,
        // An app that sends every field each time sends '' for a caption it does not have: only null clears one.
        ...(description !== undefined && description !== '' && { description: description ?? '' }),
        ...(rating !== undefined && { rating: rating || null }),
        ...(dateTimeOriginal !== undefined &&
          !(await this.connectRepository.hasCaptureDate(id, dateTimeOriginal)) && { dateTimeOriginal }),
      };
      if (Object.keys(update).length > 0) await this.assetService.update(current, id, update);
      return this.connectRepository.asset(current, id);
    });
    // The edit queued its own sidecar write, which can run before this transaction was committed and read the old values.
    await this.jobRepository.queue({ name: JobName.SidecarWrite, data: { id } });
    return result;
  }

  async updateAlbum(auth: AuthDto, id: string, dto: ConnectUpdateAlbumDto) {
    const fields = [
      ...(dto.name === undefined ? [] : [AlbumOriginField.Title]),
      ...(dto.albumThumbnailAssetId === undefined ? [] : [AlbumOriginField.Cover]),
      ...(dto.parentAlbumId === undefined ? [] : [AlbumOriginField.Parent]),
    ];
    // FL-2203: on a partner's album copy these are the person's own from now on, marked in the same transaction
    const result = await this.connectRepository.withGrantWrite(
      auth,
      async (current) => {
        requireConnectScope(current, 'albums:write');
        await this.connectRepository.requireWritableAlbum(current, id);
        if (dto.parentAlbumId) {
          await this.connectRepository.requireWritableAlbum(current, dto.parentAlbumId);
        }
        if (dto.albumThumbnailAssetId) {
          await this.connectRepository.requireReadableAssets(current, [dto.albumThumbnailAssetId]);
        }
        if (dto.assetOrder && dto.assetOrder.length > 0) {
          await this.connectRepository.requireReadableAssets(current, dto.assetOrder);
        }
        return this.connectRepository.updateAlbum(current, id, dto);
      },
      (write) => this.partnerOriginRepository.withOriginEdit('album', [id], fields, write),
    );
    if (fields.length > 0) {
      await propagateAlbumFields(
        { partnerOrigin: this.partnerOriginRepository, job: this.jobRepository },
        [id],
        fields,
      );
    }
    return result;
  }

  async assetComments(auth: AuthDto, id: string) {
    requireConnectScope(auth, 'library:read');
    await this.connectRepository.requireReadableAssets(auth, [id]);
    return this.connectRepository.assetComments(auth, id);
  }

  async createAssetComment(auth: AuthDto, id: string, dto: ConnectCreateCommentDto) {
    const created = await this.connectRepository.withGrantWrite(auth, async (current) => {
      requireConnectScope(current, 'albums:write');
      await this.connectRepository.requireWritableAlbum(current, dto.albumId);
      await this.connectRepository.requireReadableAssets(current, [id], true);
      return this.connectRepository.createAssetComment(current, id, dto);
    });
    await this.eventRepository.emit('HouseholdFeedComments', {
      albumId: dto.albumId,
      activityIds: [created.id],
      deleted: false,
    });
    return created;
  }
}
