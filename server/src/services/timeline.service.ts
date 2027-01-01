import { BadRequestException, ConflictException, Injectable } from '@nestjs/common';
import z from 'zod';
import type { AuthDto } from 'src/dtos/auth.dto.js';
import { OnEvent } from 'src/decorators.js';
import { BEST_PHOTOS_MIN_SCORE } from 'src/dtos/best-photos.dto.js';
import {
  TIMELINE_HIGHLIGHT_DEFAULT,
  TimeBucketAssetDto,
  TimeBucketDto,
  TimeBucketsResponseDto,
  TimelineDatesToCheckDto,
  TimelineDatesToCheckResponseDto,
  TimelineHighlightResponseDto,
  TimelineHighlightsDto,
  TimelineOrderedDto,
} from 'src/dtos/time-bucket.dto.js';
import { AssetVisibility, FrameleafWorker, Permission } from 'src/enum.js';
import { TimeBucketOptions, TimelineOrderedPage } from 'src/repositories/asset.repository.js';
import { BaseService } from 'src/services/base.service.js';
import { requireElevatedPermission } from 'src/utils/access.js';
import { albumFolderView, resolveAlbumFolderChoices } from 'src/utils/album-folders.js';
import { TimelineDatesToCheck } from 'src/utils/date-sanity.js';
import {
  getOthersRulesQueryOptions,
  getPrivacyQueryOptions,
  requireSuppressedOnlyAccess,
} from 'src/utils/hidden-content.js';
import { getLockedVisibilityOptions } from 'src/utils/locked-visibility.js';
import { handlePromiseError } from 'src/utils/misc.js';
import {
  collectFilterIds,
  filterNamesPeople,
  requirePetFilterAllowed,
  requireSourceFilterAllowed,
} from 'src/utils/search-filter.js';

const TIMELINE_PRUNE_INTERVAL_MS = 15 * 60 * 1000;

const ORDERED_CURSOR_KEY_SCHEMAS = {
  filename: z.string().max(4096),
  rating: z.number().int().min(-1).max(5),
  quality: z.number().min(-1).max(1),
  custom: z.number(),
};

const parseOrderedCursor = (
  sort: TimelineOrderedDto['sort'],
  after: string | undefined,
  before: string | undefined,
): TimelineOrderedPage['cursor'] => {
  if (after === undefined && before === undefined) {
    return undefined;
  }
  if (after !== undefined && before !== undefined) {
    throw new BadRequestException('Use either after or before, not both');
  }

  try {
    const rawCursor = after ?? before!;
    const schema = z.tuple([ORDERED_CURSOR_KEY_SCHEMAS[sort], z.iso.datetime({ offset: true }), z.uuid()]);
    const [key, date, id] = schema.parse(JSON.parse(rawCursor));
    return { key, date, id };
  } catch {
    throw new BadRequestException('Invalid ordered timeline cursor');
  }
};

const isAlbumViewNarrowed = (dto: TimeBucketDto): boolean =>
  dto.isFavorite !== undefined ||
  Boolean(
    dto.filter ||
    dto.personId ||
    dto.petId ||
    dto.tagId ||
    dto.bbox ||
    dto.visibility ||
    dto.isTrashed ||
    dto.assetType ||
    dto.bestPhotos ||
    dto.imageEnrichment ||
    dto.withStacked ||
    dto.userId ||
    dto.libraryScope,
  );

const assertSortAllowedForSharedLink = (auth: AuthDto, sort: string | undefined): void => {
  if (sort && sort !== 'custom' && auth.sharedLink && !auth.sharedLink.showExif) {
    throw new BadRequestException('This link does not allow sorting by file name or rating');
  }
};

@Injectable()
export class TimelineService extends BaseService {
  private pruneTimer: NodeJS.Timeout | undefined;

  @OnEvent({ name: 'AppBootstrap', workers: [FrameleafWorker.Api, FrameleafWorker.Microservices] })
  onBootstrapTimelineChangePrune(): void {
    this.pruneTimer ??= setInterval(
      () => handlePromiseError(this.assetRepository.pruneTimelineChanges(), this.logger),
      TIMELINE_PRUNE_INTERVAL_MS,
    ).unref();
  }

  @OnEvent({ name: 'AppShutdown' })
  onShutdownTimelineChangePrune(): void {
    clearInterval(this.pruneTimer);
    this.pruneTimer = undefined;
  }

  async getTimeBuckets(auth: AuthDto, dto: TimeBucketDto): Promise<TimeBucketsResponseDto[]> {
    assertSortAllowedForSharedLink(auth, dto.sort);
    await this.validateBucketRequest(auth, dto);

    const { pageSize, locateAssetId, sort, ...bucketDto } = dto;
    const queryOptions = await this.createTimeBucketOptions(auth, bucketDto);
    if (pageSize === undefined) {
      return this.assetRepository.getTimeBuckets(queryOptions, auth);
    }

    return this.assetRepository.getTimeBuckets(queryOptions, auth, {
      pageSize,
      locateAssetId,
      ...(sort && { sort }),
    });
  }

  async getTimeBucket(auth: AuthDto, dto: TimeBucketAssetDto): Promise<string> {
    await this.validateBucketRequest(auth, dto);

    const { take, after, before, firstAssetId, lastAssetId, membershipAlbumId, ...bucketDto } = dto;
    if (membershipAlbumId) {
      await this.requireAccess({ auth, permission: Permission.AlbumRead, ids: [membershipAlbumId] });
    }

    const queryOptions = await this.createTimeBucketOptions(auth, bucketDto);
    const pageOptions =
      take === undefined
        ? undefined
        : {
            take,
            ...(after && { after }),
            ...(before && { before }),
            ...(membershipAlbumId && { membershipAlbumId }),
          };

    const result = pageOptions
      ? await this.assetRepository.getTimeBucket(dto.timeBucket, queryOptions, auth, pageOptions)
      : await this.assetRepository.getTimeBucket(dto.timeBucket, queryOptions, auth);

    if (firstAssetId || lastAssetId) {
      const parsed = JSON.parse(result.assets) as { id?: unknown[]; startCursor?: string; endCursor?: string };
      const cursorMismatch =
        (firstAssetId && parsed.startCursor !== firstAssetId) ||
        (lastAssetId && parsed.endCursor !== lastAssetId) ||
        parsed.id?.length !== take;
      if (cursorMismatch) {
        throw new ConflictException('Calendar page changed; refresh the timeline');
      }
    }

    return result.assets;
  }

  async getTimelineOrdered(auth: AuthDto, dto: TimelineOrderedDto): Promise<string> {
    const { sort, skip, take, after, before, ...bucketDto } = dto;
    const cursor = parseOrderedCursor(sort, after, before);
    assertSortAllowedForSharedLink(auth, sort);

    await this.validateBucketRequest(auth, bucketDto);
    const queryOptions = await this.createTimeBucketOptions(auth, bucketDto);
    const page = await this.assetRepository.getTimelineOrdered(queryOptions, auth, {
      sort,
      skip,
      take,
      ...(cursor && { cursor, reverse: before !== undefined }),
    });

    return page.assets;
  }

  async getTimelineHighlights(auth: AuthDto, dto: TimelineHighlightsDto): Promise<TimelineHighlightResponseDto[]> {
    const { grouping, highlightCount, ...bucketDto } = dto;
    await this.validateBucketRequest(auth, bucketDto);
    const queryOptions = await this.createTimeBucketOptions(auth, bucketDto);

    return this.assetRepository.getTimelineHighlights(queryOptions, auth, {
      grouping,
      highlightCount: grouping === 'year' ? 0 : (highlightCount ?? TIMELINE_HIGHLIGHT_DEFAULT),
      withPlaces: !auth.sharedLink || auth.sharedLink.showExif,
    });
  }

  async getDatesToCheck(auth: AuthDto, dto: TimelineDatesToCheckDto): Promise<TimelineDatesToCheckResponseDto> {
    await this.validateBucketRequest(auth, dto);

    const { pageSize, ...bucketDto } = dto;
    const queryOptions = await this.createTimeBucketOptions(auth, {
      ...bucketDto,
      datesToCheck: TimelineDatesToCheck.Only,
    });

    const buckets =
      pageSize === undefined
        ? await this.assetRepository.getTimeBuckets(queryOptions, auth)
        : await this.assetRepository.getTimeBuckets(queryOptions, auth, { pageSize });

    const uniqueBuckets = [...new Set(buckets.map((bucket) => bucket.timeBucket))];
    const years = [...new Set(uniqueBuckets.map((bucket) => new Date(bucket).getUTCFullYear()))].sort((a, b) => a - b);
    const count = buckets.reduce((total, bucket) => total + bucket.count, 0);

    return {
      count,
      years,
      timeBuckets: uniqueBuckets,
      ...(pageSize !== undefined && { pages: buckets }),
    };
  }

  private async createTimeBucketOptions(auth: AuthDto, dto: TimeBucketDto): Promise<TimeBucketOptions> {
    const { userId, suppressedOnly, lockReason, bestPhotos, albumFolder, albumSections, ...restOptions } = dto;
    const baseFolderView = await this.resolveFolderAlbumView(dto.albumId, albumFolder, albumSections === true);
    const albumView =
      baseFolderView && isAlbumViewNarrowed(dto) ? { ...baseFolderView, oneVersion: false } : baseFolderView;
    const userIds = userId ? [userId] : undefined;
    const needsOthersRules = Boolean(
      dto.albumId ||
      dto.personId ||
      filterNamesPeople(dto.filter) ||
      (dto.isFavorite === true && dto.withSharedFavorites !== false),
    );

    const lockedVisibility = dto.albumId ? getLockedVisibilityOptions(auth) : {};
    const sharedSpaceLocked =
      dto.albumId && lockedVisibility.lockedOwnerId && !auth.sharedLink && dto.visibility !== AssetVisibility.Locked
        ? { sharedSpaceLockedAlbumIds: [dto.albumId], sharedSpaceLockedViewerId: lockedVisibility.lockedOwnerId }
        : {};

    return {
      ...restOptions,
      ...getPrivacyQueryOptions(auth, suppressedOnly),
      ...lockedVisibility,
      ...sharedSpaceLocked,
      ...(dto.albumId &&
        auth.sharedLink?.includeSubAlbums && {
          subAlbumsOf: auth.user.id,
          linkAlbumId: auth.sharedLink.albumId ?? undefined,
        }),
      ...(needsOthersRules && getOthersRulesQueryOptions(auth)),
      userIds,
      ...(albumView && { albumView }),
      ...(lockReason && { lockReasons: [lockReason] }),
      ...(bestPhotos && { bestPhotos: { ownerId: auth.user.id, minScore: BEST_PHOTOS_MIN_SCORE } }),
      ...(dto.visibility === AssetVisibility.Locked &&
        !lockReason &&
        auth.suppressedContent && { lockedRuleMatches: auth.suppressedContent }),
    };
  }

  private async resolveFolderAlbumView(
    albumId: string | undefined,
    albumFolder: string | undefined,
    sectionsApart: boolean,
  ) {
    if (!albumId) {
      if (albumFolder !== undefined) {
        throw new BadRequestException('albumFolder requires albumId');
      }
      return;
    }

    const folderLink = await this.albumRepository.getFolderAlbumLink(albumId);
    if (!folderLink) {
      if (albumFolder !== undefined) {
        throw new BadRequestException('This album was not made from a folder');
      }
      return;
    }

    const displayChoices = resolveAlbumFolderChoices(folderLink.displayChoices ?? folderLink.libraryDisplay);
    return albumFolderView(albumId, folderLink.folderPath, displayChoices, albumFolder, sectionsApart);
  }

  private async validateBucketRequest(auth: AuthDto, dto: TimeBucketDto): Promise<void> {
    requireSuppressedOnlyAccess(auth, dto.suppressedOnly);

    if (dto.lockReason && dto.visibility !== AssetVisibility.Locked) {
      throw new BadRequestException('lockReason is only supported with visibility LOCKED');
    }

    if (dto.visibility === AssetVisibility.Locked) {
      requireElevatedPermission(auth);
      if (dto.userId && dto.userId !== auth.user.id) {
        throw new BadRequestException("You may not access another user's locked timeline");
      }
      dto.userId = auth.user.id;
    }

    if (dto.isTrashed) {
      if (auth.sharedLink) {
        throw new BadRequestException('isTrashed is not available through a shared link');
      }
      if (dto.userId && dto.userId !== auth.user.id) {
        throw new BadRequestException("You may not access another user's trash");
      }
      dto.userId = auth.user.id;
    }

    if (auth.sharedLink && dto.isFavorite !== undefined) {
      throw new BadRequestException('isFavorite is not available through a shared link');
    }

    if (dto.bestPhotos) {
      if (auth.sharedLink) {
        throw new BadRequestException('bestPhotos is not available through a shared link');
      }
      if (dto.visibility === AssetVisibility.Locked) {
        throw new BadRequestException('bestPhotos is not supported with visibility LOCKED');
      }
      if (dto.userId && dto.userId !== auth.user.id) {
        throw new BadRequestException("You may not access another user's Best Photos");
      }
      dto.userId = auth.user.id;
    }

    if (dto.albumId) {
      await this.requireAccess({ auth, permission: Permission.AlbumRead, ids: [dto.albumId] });
    } else {
      dto.userId ||= auth.user.id;
    }

    if (dto.userId) {
      await this.requireAccess({ auth, permission: Permission.TimelineRead, ids: [dto.userId] });
      if (dto.visibility === AssetVisibility.Archive) {
        await this.requireAccess({ auth, permission: Permission.ArchiveRead, ids: [dto.userId] });
      }
    }

    if (dto.tagId) {
      await this.requireAccess({ auth, permission: Permission.TagRead, ids: [dto.tagId] });
    }

    if (dto.filter || dto.imageEnrichment) {
      if (auth.sharedLink) {
        throw new BadRequestException('filter and imageEnrichment are not available through a shared link');
      }
      const filterPayload = dto.filter ?? {};
      requireSourceFilterAllowed(auth, filterPayload);

      const referencedAlbumIds = [
        ...new Set([
          ...collectFilterIds(filterPayload, 'albumIds'),
          ...collectFilterIds(filterPayload, 'albumSubtreeIds'),
        ]),
      ];
      if (referencedAlbumIds.length > 0) {
        await this.requireAccess({ auth, permission: Permission.AlbumRead, ids: referencedAlbumIds });
      }

      const referencedTagIds = collectFilterIds(filterPayload, 'tagIds');
      if (referencedTagIds.length > 0) {
        await this.requireAccess({ auth, permission: Permission.TagRead, ids: referencedTagIds });
      }
    }

    requirePetFilterAllowed(auth, dto.petId ? [dto.petId] : undefined);

    if (auth.sharedLink && !auth.sharedLink.showExif) {
      if (dto.bbox || dto.personId) {
        throw new BadRequestException('This link does not allow filtering by place or person');
      }
      dto.withCoordinates = false;
    }
  }
}
