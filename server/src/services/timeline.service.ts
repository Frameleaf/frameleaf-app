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

/** FL-1817: how often the background worker looks at pruning `timeline_change` (it prunes about hourly) */
const TIMELINE_CHANGE_PRUNE_INTERVAL_MS = 15 * 60 * 1000;

@Injectable()
export class TimelineService extends BaseService {
  private timelineChangePrune: NodeJS.Timeout | undefined;

  /** FL-1817: every process (API-only deployments too) prunes `timeline_change` rows no timeline still needs. */
  @OnEvent({ name: 'AppBootstrap', workers: [FrameleafWorker.Api, FrameleafWorker.Microservices] })
  onBootstrapTimelineChangePrune(): void {
    this.timelineChangePrune ??= setInterval(
      () => handlePromiseError(this.assetRepository.pruneTimelineChanges(), this.logger),
      TIMELINE_CHANGE_PRUNE_INTERVAL_MS,
    ).unref();
  }

  @OnEvent({ name: 'AppShutdown' })
  onShutdownTimelineChangePrune(): void {
    clearInterval(this.timelineChangePrune);
    this.timelineChangePrune = undefined;
  }

  async getTimeBuckets(auth: AuthDto, dto: TimeBucketDto): Promise<TimeBucketsResponseDto[]> {
    // FL-869: an album's custom order reveals nothing about the files, so any link may use it
    if (dto.sort && dto.sort !== 'custom' && auth.sharedLink && !auth.sharedLink.showExif) {
      throw new BadRequestException('This link does not allow sorting by file name or rating');
    }
    await this.timeBucketChecks(auth, dto);
    const { pageSize, locateAssetId, sort, ...bucketDto } = dto;
    const timeBucketOptions = await this.buildTimeBucketOptions(auth, bucketDto);
    return pageSize === undefined
      ? this.assetRepository.getTimeBuckets(timeBucketOptions, auth)
      : this.assetRepository.getTimeBuckets(timeBucketOptions, auth, {
          pageSize,
          locateAssetId,
          ...(sort && { sort }),
        });
  }

  // pre-jsonified response
  async getTimeBucket(auth: AuthDto, dto: TimeBucketAssetDto): Promise<string> {
    await this.timeBucketChecks(auth, dto);
    const { take, after, before, firstAssetId, lastAssetId, membershipAlbumId, ...bucketDto } = dto;
    if (membershipAlbumId) {
      await this.requireAccess({ auth, permission: Permission.AlbumRead, ids: [membershipAlbumId] });
    }
    const timeBucketOptions = await this.buildTimeBucketOptions(auth, bucketDto);
    const bucket =
      take === undefined
        ? await this.assetRepository.getTimeBucket(dto.timeBucket, timeBucketOptions, auth)
        : await this.assetRepository.getTimeBucket(dto.timeBucket, timeBucketOptions, auth, {
            take,
            ...(after && { after }),
            ...(before && { before }),
            ...(membershipAlbumId && { membershipAlbumId }),
          });
    if (firstAssetId || lastAssetId) {
      const { id, startCursor, endCursor } = JSON.parse(bucket.assets);
      if (
        (firstAssetId && startCursor !== firstAssetId) ||
        (lastAssetId && endCursor !== lastAssetId) ||
        id?.length !== take
      ) {
        throw new ConflictException('Calendar page changed; refresh the timeline');
      }
    }
    return bucket.assets;
  }

  /**
   * FL-30 (S-15): one page of the timeline ordered by file name or rating, for Browse and Work. The
   * time buckets' checks and options, so it never shows what the buckets would not.
   */
  async getTimelineOrdered(auth: AuthDto, dto: TimelineOrderedDto): Promise<string> {
    const { sort, skip, take, after, before, ...bucketDto } = dto;
    let cursor: TimelineOrderedPage['cursor'];
    if (after !== undefined || before !== undefined) {
      if (after !== undefined && before !== undefined) {
        throw new BadRequestException('Use either after or before, not both');
      }
      const cursorKeys = {
        filename: z.string().max(4096),
        rating: z.number().int().min(-1).max(5),
        // LIB-P3: the score itself (0 to 1), or -1 for an asset without one
        quality: z.number().min(-1).max(1),
        custom: z.number(),
      };
      try {
        const [key, date, id] = z
          .tuple([cursorKeys[sort], z.iso.datetime({ offset: true }), z.uuid()])
          .parse(JSON.parse(after ?? before!));
        cursor = { key, date, id };
      } catch {
        throw new BadRequestException('Invalid ordered timeline cursor');
      }
    }
    // S-15: a shared link that hides EXIF may not sort by file name or rating; the order would reveal them
    if (sort !== 'custom' && auth.sharedLink && !auth.sharedLink.showExif) {
      throw new BadRequestException('This link does not allow sorting by file name or rating');
    }
    await this.timeBucketChecks(auth, bucketDto);
    const timeBucketOptions = await this.buildTimeBucketOptions(auth, bucketDto);
    const page = await this.assetRepository.getTimelineOrdered(timeBucketOptions, auth, {
      sort,
      skip,
      take,
      ...(cursor && { cursor, reverse: before !== undefined }),
    });
    return page.assets;
  }

  /**
   * FL-33: curated Years and Months cards. The same checks and the same options as the time buckets,
   * so a card counts exactly what the matching bucket counts and never reveals more.
   */
  async getTimelineHighlights(auth: AuthDto, dto: TimelineHighlightsDto): Promise<TimelineHighlightResponseDto[]> {
    const { grouping, highlightCount, ...bucketDto } = dto;
    await this.timeBucketChecks(auth, bucketDto);
    const timeBucketOptions = await this.buildTimeBucketOptions(auth, bucketDto);
    return this.assetRepository.getTimelineHighlights(timeBucketOptions, auth, {
      grouping,
      highlightCount: grouping === 'year' ? 0 : (highlightCount ?? TIMELINE_HIGHLIGHT_DEFAULT),
      // a shared link that hides EXIF hides places too, as its buckets do
      withPlaces: !auth.sharedLink || auth.sharedLink.showExif,
    });
  }

  /**
   * FL-1410: the photos a timeline request would show whose date cannot be right, counted with the time
   * buckets' own checks, options and query, so the notice never counts a photo the timeline would not show.
   */
  async getDatesToCheck(auth: AuthDto, dto: TimelineDatesToCheckDto): Promise<TimelineDatesToCheckResponseDto> {
    await this.timeBucketChecks(auth, dto);
    const { pageSize, ...bucketDto } = dto;
    const options = await this.buildTimeBucketOptions(auth, { ...bucketDto, datesToCheck: TimelineDatesToCheck.Only });
    // FL-1452: with pageSize, the pages are the buckets: one read gives the counts and where to read them
    const buckets =
      pageSize === undefined
        ? await this.assetRepository.getTimeBuckets(options, auth)
        : await this.assetRepository.getTimeBuckets(options, auth, { pageSize });
    const timeBuckets = [...new Set(buckets.map(({ timeBucket }) => timeBucket))];
    return {
      count: buckets.reduce((sum, { count }) => sum + count, 0),
      years: [...new Set(timeBuckets.map((timeBucket) => new Date(timeBucket).getUTCFullYear()))].sort((a, b) => a - b),
      timeBuckets,
      ...(pageSize !== undefined && { pages: buckets }),
    };
  }

  private async buildTimeBucketOptions(auth: AuthDto, dto: TimeBucketDto): Promise<TimeBucketOptions> {
    const { userId, suppressedOnly, lockReason, bestPhotos, albumFolder, albumSections, ...options } = dto;
    const view = await this.albumFolderViewFor(dto.albumId, albumFolder, albumSections === true);
    // FL-1841: a narrowed album (favourites, the filters, a person, a place, another visibility) shows every file that
    // matches: a version standing in front that does not match would otherwise leave the photo shown nowhere
    const narrowed =
      dto.isFavorite !== undefined ||
      !!dto.filter ||
      !!dto.personId ||
      !!dto.petId ||
      !!dto.tagId ||
      !!dto.bbox ||
      !!dto.visibility ||
      !!dto.isTrashed ||
      !!dto.assetType ||
      !!bestPhotos ||
      !!dto.imageEnrichment ||
      !!dto.withStacked ||
      !!userId ||
      !!dto.libraryScope;
    const albumView = view && narrowed ? { ...view, oneVersion: false } : view;
    let userIds: string[] | undefined;

    // FL-326 (spec §4.8): a timeline holds only its owner's rows; what partners share arrives as copies
    if (userId) {
      userIds = [userId];
    }

    return {
      ...options,
      // FL-195: for an elevated session this carries `revealLockedOwnerId`, so the owner's own Locked
      // items — marks, detections and those moved from the old Locked folder — show in every ordinary
      // view (timeline, archive, a person, a tag, an album filtered by visibility) like any other item
      ...getPrivacyQueryOptions(auth, suppressedOnly),
      // An album shows the viewer their own Locked members in an elevated session (owner decision,
      // September 22, 2026). The main timeline never does: the Locked view is its own view.
      ...(dto.albumId && getLockedVisibilityOptions(auth)),
      ...(dto.albumId && auth.sharedLink?.includeSubAlbums && { subAlbumsOf: auth.user.id }),
      // FL-446: an album, or a person widened to shared albums, never shows another member's item that
      // matches its owner's Locked rules. FL-425: so do the Filters panel's people, which widen alike, and
      // FL-786: Favourites, which lists the viewer's hearts on items shared with them.
      ...((dto.albumId || dto.personId || filterNamesPeople(dto.filter) || dto.isFavorite === true) &&
        getOthersRulesQueryOptions(auth)),
      userIds,
      ...(albumView && { albumView }),
      ...(lockReason && { lockReasons: [lockReason] }),
      // LIB-P3: the caller's own Best Photos, at the Best Photos page's threshold (checked in timeBucketChecks)
      ...(bestPhotos && { bestPhotos: { ownerId: auth.user.id, minScore: BEST_PHOTOS_MIN_SCORE } }),
      // FL-34: the Locked view also lists what the owner's Locked rules hide (the prototype's
      // `classifyLocked`); the checks above only let the owner's elevated session ask for it
      ...(dto.visibility === AssetVisibility.Locked &&
        !lockReason &&
        auth.suppressedContent && { lockedRuleMatches: auth.suppressedContent }),
    };
  }

  /** FL-1838: what an album made from a folder shows of itself, from its folder choices (or its library's). */
  private async albumFolderViewFor(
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
    const link = await this.albumRepository.getFolderAlbumLink(albumId);
    if (!link) {
      if (albumFolder !== undefined) {
        throw new BadRequestException('This album was not made from a folder');
      }
      return;
    }
    const choices = resolveAlbumFolderChoices(link.displayChoices ?? link.libraryDisplay);
    // Only a client that draws the sections has their photos left out: for any other (a share link's page, an app
    // that has no sections yet) a folder's own section would be photos shown nowhere.
    return albumFolderView(albumId, link.folderPath, choices, albumFolder, sectionsApart);
  }

  private async timeBucketChecks(auth: AuthDto, dto: TimeBucketDto) {
    requireSuppressedOnlyAccess(auth, dto.suppressedOnly);

    // FL-34: why an asset is locked is part of the Locked view only
    if (dto.lockReason && dto.visibility !== AssetVisibility.Locked) {
      throw new BadRequestException('lockReason is only supported with visibility LOCKED');
    }

    if (dto.visibility === AssetVisibility.Locked) {
      requireElevatedPermission(auth);
      if (dto.userId && dto.userId !== auth.user.id) {
        throw new BadRequestException("You may not access another user's locked timeline");
      }
      // Locked media is owner-private: whatever else narrows the request (an album, a person), only
      // the caller's own Locked items may come back, so the owner scope is always the caller.
      dto.userId = auth.user.id;
    }

    // Trash is its owner's alone: a trashed item keeps its place in its albums, so a visitor or another
    // album member would otherwise still be listed it
    if (dto.isTrashed) {
      if (auth.sharedLink) {
        throw new BadRequestException('isTrashed is not available through a shared link');
      }
      if (dto.userId && dto.userId !== auth.user.id) {
        throw new BadRequestException("You may not access another user's trash");
      }
      dto.userId = auth.user.id;
    }

    // a shared link reads as its owner, whose favourites the visitor never sees: filtering on them
    // would reveal which items are favourites even though each item reports isFavorite false
    if (auth.sharedLink && dto.isFavorite !== undefined) {
      throw new BadRequestException('isFavorite is not available through a shared link');
    }

    // LIB-P3: Best Photos are the caller's own, as on the Best Photos page: never a partner's, an album
    // member's or a shared link owner's, and never the Locked view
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

    // FL-425: the Filters panel's search filter narrows a signed-in viewer's timeline. A shared link
    // never carries one: a camera, place, rating or enrichment condition would reveal what a link that
    // hides EXIF withholds, and no shared page offers the panel.
    if (dto.filter || dto.imageEnrichment) {
      if (auth.sharedLink) {
        throw new BadRequestException('filter and imageEnrichment are not available through a shared link');
      }
      requireSourceFilterAllowed(auth, dto.filter ?? {});
      // the same access the single albumId and tagId above need, as search checks the albums it names
      const albumIds = [
        ...new Set([
          ...collectFilterIds(dto.filter ?? {}, 'albumIds'),
          ...collectFilterIds(dto.filter ?? {}, 'albumSubtreeIds'),
        ]),
      ];
      if (albumIds.length > 0) {
        await this.requireAccess({ auth, permission: Permission.AlbumRead, ids: albumIds });
      }
      const tagIds = collectFilterIds(dto.filter ?? {}, 'tagIds');
      if (tagIds.length > 0) {
        await this.requireAccess({ auth, permission: Permission.TagRead, ids: tagIds });
      }
    }

    // FL-58: a pet is its owner's alone; the bucket SQL also only matches the caller's own pets
    requirePetFilterAllowed(auth, dto.petId ? [dto.petId] : undefined);

    // a link that hides metadata neither sends coordinates nor narrows by a place or a person: both are withheld
    // from its items (`AlbumService.getPeople`, `getMapMarkers`), so no list may depend on them either
    if (auth.sharedLink && !auth.sharedLink.showExif) {
      if (dto.bbox || dto.personId) {
        throw new BadRequestException('This link does not allow filtering by place or person');
      }
      dto.withCoordinates = false;
    }
  }
}
