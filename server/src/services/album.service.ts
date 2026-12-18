import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { chunk } from 'lodash-es';
import type { Kysely } from 'kysely';
import type { AuthDto } from 'src/dtos/auth.dto.js';
import type { AlbumSummary } from 'src/repositories/album-summary.repository.js';
import type { ArgOf } from 'src/repositories/event.repository.js';
import type { AlbumMapMarkerSearchOptions } from 'src/repositories/map.repository.js';
import type { DB } from 'src/schema/index.js';
import { ALBUM_ICON_GROUPS, ALBUM_ICON_NAMES, MDI_ICON_CATALOGUE_VERSION } from 'src/constants/album-icons.js';
import { OnEvent } from 'src/decorators.js';
import {
  ALBUM_FOLDER_SECTION_ITEMS,
  AddUsersDto,
  AlbumDescendantCountResponseDto,
  AlbumFoldersResponseDto,
  AlbumFoldersUpdateDto,
  AlbumHierarchyResponseDto,
  AlbumIconCatalogueResponseDto,
  AlbumOrderDto,
  AlbumPersonResponseDto,
  AlbumRailItemDto,
  AlbumRailResponseDto,
  AlbumRecentlyAddedResponseDto,
  AlbumResponseDto,
  AlbumStatisticsResponseDto,
  AlbumStatsDto,
  AlbumStatsResponseDto,
  AlbumTreeQueryDto,
  AlbumTreeResponseDto,
  AlbumVersionsDto,
  AlbumVersionsResponseDto,
  AlbumViewDto,
  AlbumsAddAssetsDto,
  AlbumsAddAssetsResponseDto,
  CreateAlbumDto,
  GetAlbumInfoDto,
  GetAlbumsDto,
  MapAlbumDto,
  MoveAlbumDto,
  UpdateAlbumDto,
  UpdateAlbumUserDto,
  asAlbumKind,
  mapAlbum,
} from 'src/dtos/album.dto.js';
import { BulkIdErrorReason, BulkIdResponseDto, BulkIdsDto } from 'src/dtos/asset-ids.response.dto.js';
import { AlbumMapMarkerDto, MapMarkerResponseDto } from 'src/dtos/map.dto.js';
import { SMART_ALBUM_BUILT_IN_KINDS, type SmartAlbumBuiltInKind } from 'src/dtos/system-config.dto.js';
import {
  AlbumKind,
  AlbumUserRole,
  FrameleafWorker,
  JobName,
  LibraryScope,
  Permission,
  PushEventType,
  SharedSpaceEventType,
  SystemMetadataKey,
} from 'src/enum.js';
import { AlbumAssetCount, AlbumInfoOptions, AlbumReadOptions } from 'src/repositories/album.repository.js';
import { AlbumOriginField, AssetOriginField } from 'src/repositories/partner-origin.repository.js';
import { mapTextCard } from 'src/services/album-order.service.js';
import { BaseService } from 'src/services/base.service.js';
import {
  getAlbumEditFields,
  queueAlbumCopies,
  recordAlbumEdit,
  recordAssetEdit,
} from 'src/services/partner-copy.service.js';
import {
  type VersionViewer,
  albumFolderView,
  folderDisplay,
  refreshAlbumFolderVersions,
  resolveAlbumFolderChoices,
  subfolderOf,
  subfolderRulesOf,
  viewerVersions,
} from 'src/utils/album-folders.js';
import {
  AlbumTreeOf,
  albumOrderGroup,
  buildAlbumHierarchy,
  buildAlbumTree,
  flattenAlbumHierarchy,
  orderAlbumTree,
} from 'src/utils/album-tree.js';
import { albumViewerKey } from 'src/utils/album-viewer-key.js';
import { addAssets, removeAssets } from 'src/utils/asset.util.js';
import { asDateTimeString } from 'src/utils/date.js';
import { resolveFolderAlbumOptions } from 'src/utils/folder-albums.js';
import {
  everyOwnersRules,
  getHiddenContentQueryOptions,
  getOthersRulesQueryOptions,
  getPrivacyQueryOptions,
} from 'src/utils/hidden-content.js';
import { scopeMatches } from 'src/utils/library-scope.js';
import { getLockedOwnerId, getLockedVisibilityOptions } from 'src/utils/locked-visibility.js';
import { isLockedRow } from 'src/utils/locked.js';
import { handlePromiseError } from 'src/utils/misc.js';
import { getPreferences } from 'src/utils/preferences.js';
import { isSharedSpace, requireInvitableRole, requireSpaceOwner, spaceOwnerId } from 'src/utils/shared-space.js';
import { getSupporters } from 'src/utils/supporter.js';

/** Why an editor's move is refused. The album's place is one stored value that everyone sees. */
export const ALBUM_MOVE_OWNER_ONLY =
  'Only the album owner can move it. Editors can change what is in the album, but not where it is kept.';

/** FL-809: the most people an album offers as chips. */
const ALBUM_PEOPLE_LIMIT = 50;

/** FL-1297: when each viewer variant's stored album numbers were last checked, per album id. */
const summaryRefreshAt = new Map<string, Map<string, number>>();
interface SummaryRefreshRun {
  inFlightIds: Set<string>;
  queued: Map<string, AlbumSummary | undefined>;
  options: AlbumReadOptions;
}
/** Viewer variants being refreshed now: overlapping requests fold newly requested IDs into the active run. */
const summaryRefreshRunning = new Map<string, SummaryRefreshRun>();
/** The newest change a summary has already re-read, per viewer and album, so one inside the look-back counts once. */
const summaryChangesRead = new Map<string, number>();
let summarySweepAt = 0;
const SUMMARY_REFRESH_INTERVAL_MS = 15_000;
const SUMMARY_REFRESH_MAX_ENTRIES = 1000;
const SUMMARY_REFRESH_MAX_ALBUMS_PER_VIEWER = 10_000;
/** Albums recomputed per query. Small enough that no single read of a large library is slow. */
const SUMMARY_REFRESH_CHUNK = 200;
/** Recomputed even with no change seen, for hiding rules that change no item. */
const SUMMARY_MAX_AGE_MS = 24 * 60 * 60 * 1000;
/** A change committed after a read started can carry an earlier time; look back far enough to catch it. */
const SUMMARY_CHANGE_MARGIN_MS = 2 * 60 * 1000;
/** A variant in use is recomputed daily, so a row this old belongs to one nobody reads any more. */
const SUMMARY_ABANDONED_AFTER_MS = 30 * 24 * 60 * 60 * 1000;
const millis = (value: Date | string) => new Date(value).getTime();

/**
 * FL-1841: what an album's timeline shows this viewer (`TimelineService.buildTimeBucketOptions` for an album): their
 * hidden content, their own Locked items in an elevated session, and never another member's item matching its owner's
 * Locked rules.
 */
const albumVersionViewer = (auth: AuthDto): VersionViewer => ({
  ...getPrivacyQueryOptions(auth),
  ...getLockedVisibilityOptions(auth),
  ...getOthersRulesQueryOptions(auth),
});

/** FL-856: a person-rule smart album fills itself too, but has no built-in kind to report (a new enum value). */
const builtInKind = (kind: string | undefined): SmartAlbumBuiltInKind | null =>
  kind && (SMART_ALBUM_BUILT_IN_KINDS as readonly string[]).includes(kind) ? (kind as SmartAlbumBuiltInKind) : null;

@Injectable()
export class AlbumService extends BaseService {
  /**
   * FL-1791: album covers are repaired when the items behind them change, never by a list read.
   * Trashing an item, or deleting it for good at once, replaces the covers it was (and "newest item"
   * covers); restoring one gives an album left without a cover its cover back. Adding and removing
   * album items repair as they always did, and `repairAlbumCovers` catches everything else hourly.
   * Not awaited: the trash or restore that announced it never waits for, or fails on, a cover.
   */
  @OnEvent({ name: 'AssetTrash' })
  onAssetTrashRepairCovers({ assetId }: ArgOf<'AssetTrash'>) {
    handlePromiseError(this.albumRepository.updateThumbnails({ assetIds: [assetId] }), this.logger);
  }

  @OnEvent({ name: 'AssetTrashAll' })
  onAssetTrashAllRepairCovers({ assetIds }: ArgOf<'AssetTrashAll'>) {
    handlePromiseError(this.albumRepository.updateThumbnails({ assetIds }), this.logger);
  }

  // Deleted without the trash: the items are marked deleted and still in their albums when this is told.
  @OnEvent({ name: 'AssetDeleteAll' })
  onAssetDeleteAllRepairCovers({ assetIds }: ArgOf<'AssetDeleteAll'>) {
    handlePromiseError(this.albumRepository.updateThumbnails({ assetIds }), this.logger);
  }

  @OnEvent({ name: 'AssetRestoreAll' })
  onAssetRestoreAllRepairCovers({ assetIds }: ArgOf<'AssetRestoreAll'>) {
    handlePromiseError(this.albumRepository.updateThumbnails({ assetIds }), this.logger);
  }

  /**
   * Hourly, in the background worker: covers that went wrong some other way (an item deleted for good,
   * hidden by a rule, a shared album whose cover became sensitive). It rewrites every album and can
   * take seconds on a large library, which is why no request does it.
   */
  @OnEvent({ name: 'AppBootstrap', workers: [FrameleafWorker.Microservices] })
  onBootstrapCoverRepair(): void {
    this.cronRepository.create({
      name: 'albumCoverRepair',
      expression: '41 * * * *',
      onTick: () => handlePromiseError(this.repairAlbumCovers(), this.logger),
      start: true,
    });
  }

  async repairAlbumCovers(): Promise<void> {
    await this.albumRepository.updateThumbnails();
  }

  /**
   * FL-1297: the numbers an album list shows, read from the stored summaries of this viewer variant
   * (`albumViewerKey`), so listing never aggregates. An album with no row yet is reported as pending
   * and counted by the refresh this starts.
   */
  private async readStoredMetadata(albumIds: string[], options: AlbumReadOptions) {
    const viewerKey = albumViewerKey(options);
    const rows = await this.albumSummaryRepository.getByIds(viewerKey, albumIds);
    const stored = new Map(rows.map((row) => [row.albumId, row]));
    this.refreshSummariesInBackground(viewerKey, albumIds, options, stored);
    const metadata: Record<string, AlbumAssetCount> = {};
    for (const row of rows) {
      metadata[row.albumId] = row as AlbumAssetCount;
    }
    return { metadata, pending: new Set(albumIds.filter((id) => !stored.has(id))) };
  }

  private touchSummaryRefreshViewer(viewerKey: string): Map<string, number> {
    let refreshedByAlbum = summaryRefreshAt.get(viewerKey);
    if (!refreshedByAlbum) {
      if (summaryRefreshAt.size >= SUMMARY_REFRESH_MAX_ENTRIES) {
        const oldest = summaryRefreshAt.keys().next().value;
        if (oldest !== undefined) {
          summaryRefreshAt.delete(oldest);
        }
      }
      refreshedByAlbum = new Map<string, number>();
    } else {
      summaryRefreshAt.delete(viewerKey);
    }
    summaryRefreshAt.set(viewerKey, refreshedByAlbum);
    return refreshedByAlbum;
  }

  private pruneSummaryRefreshViewer(refreshedByAlbum: Map<string, number>, now: number): void {
    if (refreshedByAlbum.size <= SUMMARY_REFRESH_MAX_ALBUMS_PER_VIEWER) {
      return;
    }
    for (const [id, checkedAt] of refreshedByAlbum) {
      if (now - checkedAt >= SUMMARY_REFRESH_INTERVAL_MS) {
        refreshedByAlbum.delete(id);
      }
    }
    while (refreshedByAlbum.size > SUMMARY_REFRESH_MAX_ALBUMS_PER_VIEWER) {
      const oldestAlbum = refreshedByAlbum.keys().next().value;
      if (oldestAlbum === undefined) break;
      refreshedByAlbum.delete(oldestAlbum);
    }
  }

  /**
   * Recomputes only the summaries that need it, without holding up the list that noticed. The first
   * read of a large library starts it at once and the rows appear chunk by chunk.
   * ponytail: in-process maps, one entry per viewer variant; two API workers would only repeat the work.
   */
  private refreshSummariesInBackground(
    viewerKey: string,
    albumIds: string[],
    options: AlbumReadOptions,
    stored: Map<string, AlbumSummary>,
  ) {
    if (albumIds.length === 0) {
      return;
    }
    const now = Date.now();
    const refreshedByAlbum = summaryRefreshAt.get(viewerKey);
    const idsToCheck: string[] = [];
    for (const id of albumIds) {
      const recentlyRefreshed = now - (refreshedByAlbum?.get(id) ?? 0) < SUMMARY_REFRESH_INTERVAL_MS;
      if (stored.has(id) && recentlyRefreshed) {
        continue;
      }
      idsToCheck.push(id);
    }
    if (idsToCheck.length === 0) {
      return;
    }

    const activeRun = summaryRefreshRunning.get(viewerKey);
    if (activeRun) {
      activeRun.options = options;
      for (const id of idsToCheck) {
        if (!activeRun.inFlightIds.has(id)) {
          activeRun.queued.set(id, stored.get(id));
        }
      }
      return;
    }

    const viewerMap = this.touchSummaryRefreshViewer(viewerKey);
    for (const id of idsToCheck) {
      viewerMap.delete(id);
      viewerMap.set(id, now);
    }
    this.pruneSummaryRefreshViewer(viewerMap, now);

    const run: SummaryRefreshRun = {
      inFlightIds: new Set(idsToCheck),
      queued: new Map(),
      options,
    };
    summaryRefreshRunning.set(viewerKey, run);

    const refresh = async () => {
      try {
        let currentIds = idsToCheck;
        let currentStored = stored;
        let currentNow = now;
        while (currentIds.length > 0) {
          const { due, changes } = await this.summariesToRefresh(viewerKey, currentIds, currentStored, currentNow);
          for (const ids of chunk(due, SUMMARY_REFRESH_CHUNK)) {
            // Taken before the read, so a change made while it runs still counts as newer than this row.
            const computedAt = new Date();
            const metadata = await this.albumRepository.getMetadataForIds(ids, run.options);
            await this.albumSummaryRepository.upsert(viewerKey, computedAt, ids, metadata);
            for (const id of ids) {
              if (changes.has(id)) {
                summaryChangesRead.set(`${viewerKey}:${id}`, changes.get(id)!);
              }
            }
          }
          if (currentNow - summarySweepAt > SUMMARY_MAX_AGE_MS) {
            summarySweepAt = currentNow;
            await this.albumSummaryRepository.deleteComputedBefore(new Date(currentNow - SUMMARY_ABANDONED_AFTER_MS));
          }
          for (const [key, time] of summaryChangesRead) {
            if (currentNow - time > 2 * SUMMARY_CHANGE_MARGIN_MS) {
              summaryChangesRead.delete(key);
            }
          }

          if (run.queued.size === 0) {
            break;
          }
          currentNow = Date.now();
          const map = this.touchSummaryRefreshViewer(viewerKey);
          const nextIds: string[] = [];
          const nextStored = new Map<string, AlbumSummary>();
          for (const [id, row] of run.queued) {
            if (row) {
              nextStored.set(id, row);
              if (currentNow - (map.get(id) ?? 0) < SUMMARY_REFRESH_INTERVAL_MS) {
                continue;
              }
            }
            map.delete(id);
            map.set(id, currentNow);
            nextIds.push(id);
          }
          this.pruneSummaryRefreshViewer(map, currentNow);
          run.queued.clear();
          run.inFlightIds = new Set(nextIds);
          currentIds = nextIds;
          currentStored = nextStored;
        }
      } finally {
        summaryRefreshRunning.delete(viewerKey);
      }
    };
    handlePromiseError(refresh(), this.logger);
  }

  /** Albums with no row, a row older than a day, or a change since their row was computed. */
  private async summariesToRefresh(
    viewerKey: string,
    albumIds: string[],
    stored: Map<string, AlbumSummary>,
    now: number,
  ) {
    const computedAt = new Map<string, number>();
    const due = new Set<string>();
    const changes = new Map<string, number>();
    for (const id of albumIds) {
      const row = stored.get(id);
      if (row && now - millis(row.computedAt) < SUMMARY_MAX_AGE_MS) {
        computedAt.set(id, millis(row.computedAt));
      } else {
        due.add(id);
      }
    }
    if (computedAt.size > 0) {
      let oldest = now;
      for (const time of computedAt.values()) {
        oldest = Math.min(oldest, time);
      }
      const since = new Date(oldest - SUMMARY_CHANGE_MARGIN_MS);
      for (const { albumId, changedAt } of await this.albumSummaryRepository.getChangedAt(
        computedAt.keys().toArray(),
        since,
      )) {
        const time = millis(changedAt);
        const isNew = time > (summaryChangesRead.get(`${viewerKey}:${albumId}`) ?? -Infinity);
        if (isNew && time >= computedAt.get(albumId)! - SUMMARY_CHANGE_MARGIN_MS) {
          due.add(albumId);
          changes.set(albumId, Math.max(changes.get(albumId) ?? -Infinity, time));
        }
      }
    }
    return { due: [...due], changes };
  }

  async getStatistics(auth: AuthDto): Promise<AlbumStatisticsResponseDto> {
    return this.albumRepository.getStatistics(auth.user.id, { libraryScope: LibraryScope.Personal });
  }

  /** The add-to-album picker's Recent group. Counts only items this session may see. */
  async getRecentlyAdded(auth: AuthDto, dto: AlbumViewDto = {}): Promise<AlbumRecentlyAddedResponseDto> {
    const libraryScope = dto.libraryScope ?? LibraryScope.Personal;
    // FL-780 (TM-5): a connected app is never told a Locked album exists
    const locked = auth.oauthApp ? { excludeLocked: true } : {};
    const [albumIds, usedAlbumIds] = await Promise.all([
      this.albumRepository.getRecentlyAddedIds(auth.user.id, { ...this.nsfwOptions(auth), libraryScope, ...locked }),
      // FL-1814: nor does "Used lately" offer a Locked album to a session that has not entered the PIN.
      this.albumRepository.getRecentlyUsedIds(auth.user.id, {
        libraryScope,
        ...(auth.oauthApp || !auth.session?.hasElevatedPermission ? { excludeLocked: true } : {}),
      }),
    ]);
    return { albumIds, usedAlbumIds };
  }

  async getAll(
    auth: AuthDto,
    { assetId, suppressedOnly, ...rest }: GetAlbumsDto,
    options?: { excludeLocked?: boolean },
  ): Promise<AlbumResponseDto[]> {
    const ownerId = auth.user.id;
    const privacyOptions = this.nsfwOptions(auth, suppressedOnly);
    // FL-522: a smart album the person hid stays out of their own album list (it keeps filling).
    // FL-647: left out in the query too, so a `take` limit counts only albums this list shows.
    const hidden = new Set(await this.smartAlbumRepository.getHiddenAlbumIds(ownerId));
    // Partner sharing: the album list leaves out partner albums when the account turned them off, in the
    // query so `take` counts only shown albums. The albums an item belongs to (`assetId`) always list them.
    if (!assetId) {
      for (const id of await this.hiddenPartnerAlbumIds(ownerId)) {
        hidden.add(id);
      }
    }
    let albums: MapAlbumDto[] = assetId
      ? await this.albumRepository.getByAssetId(ownerId, assetId, privacyOptions)
      : await this.albumRepository.getAll(ownerId, {
          libraryScope: LibraryScope.Personal,
          ...rest,
          ...options,
          // FL-780 (TM-5): a connected app is never told a Locked album exists (as MCP and Connect)
          ...(auth.oauthApp ? { excludeLocked: true } : {}),
          ...(hidden.size > 0 ? { excludeIds: [...hidden] } : {}),
        });
    if (hidden.size > 0) {
      albums = albums.filter((album) => !hidden.has(album.id));
    }
    if (auth.oauthApp) {
      albums = albums.filter((album) => !album.isLocked);
    }

    // FL-326: the viewer's own albums copied from a partner name the library they came from
    const origins = await this.partnerOriginRepository.getOriginLabels(
      'album',
      albums.map((album) => album.id),
      ownerId,
    );
    if (albums.length === 0) {
      return [];
    }
    const albumIds = albums.map((album) => album.id);
    const folderSources = await this.folderSources(auth, albumIds);
    let albumMetadata: Record<string, AlbumAssetCount> = {};
    let pending = new Set<string>();
    if (privacyOptions.onlyHiddenContent) {
      // The hidden-content view needs a cover chosen from what it shows, which is not stored.
      for (const metadata of await this.albumRepository.getMetadataForIds(albumIds, privacyOptions)) {
        albumMetadata[metadata.albumId] = metadata;
      }
    } else {
      ({ metadata: albumMetadata, pending } = await this.readStoredMetadata(albumIds, privacyOptions));
    }
    albums = await this.hideNsfwAlbumThumbnails(auth, albums, privacyOptions, albumMetadata);

    const readable = await this.readableParents(auth, albums);
    return this.withSupporters(
      auth,
      albums.map((album) => {
        const item = this.withReadableParent(this.toListItem(album, albumMetadata, pending), readable);
        const origin = origins.get(album.id);
        return { ...item, ...(origin && { origin }), ...folderSources.get(album.id) };
      }),
    );
  }

  /** The partner albums this account turned off (`albums.showPartnerAlbums`): not listed in its album directory. */
  private async hiddenPartnerAlbumIds(ownerId: string): Promise<string[]> {
    return getPreferences(await this.userRepository.getMetadata(ownerId)).albums.showPartnerAlbums
      ? []
      : this.partnerOriginRepository.getPartnerAlbumIds(ownerId);
  }

  /** FL-2068: mark the members whose share also covers the sub-albums. */
  private async withSubtreeMembers(album: AlbumResponseDto): Promise<AlbumResponseDto> {
    const userIds = new Set(await this.albumUserRepository.getSubtreeUserIds(album.id));
    return userIds.size === 0
      ? album
      : {
          ...album,
          albumUsers: album.albumUsers.map((member) =>
            userIds.has(member.user.id) ? { ...member, includeSubAlbums: true } : member,
          ),
        };
  }

  /** Supporter option (b): mark the members who are supporters. A shared-link visitor is not told. */
  private async withSupporters(auth: AuthDto, albums: AlbumResponseDto[]): Promise<AlbumResponseDto[]> {
    if (auth.sharedLink || albums.length === 0) {
      return albums;
    }
    const isSupporter = await getSupporters(
      {
        systemMetadataRepository: this.systemMetadataRepository,
        frameleafUserLicenseRepository: this.frameleafUserLicenseRepository,
      },
      albums.flatMap(({ albumUsers }) => albumUsers.map(({ user }) => user.id)),
    );
    return albums.map((album) => ({
      ...album,
      albumUsers: album.albumUsers.map((member) => ({ ...member, supporter: isSupporter(member.user.id) })),
    }));
  }

  /**
   * FL-52: an album's collection is the owner's organisation. Somebody the album is shared with
   * sees `parentId` only when they can read that collection too; otherwise the album stands on its
   * own for them and the private collection's id never leaves the server.
   */
  private async readableParents(auth: AuthDto, albums: { parentId: string | null }[]): Promise<Set<string>> {
    const parentIds = [...new Set(albums.map(({ parentId }) => parentId).filter((id): id is string => !!id))];
    if (parentIds.length === 0) {
      return new Set();
    }
    return this.checkAccess({ auth, permission: Permission.AlbumRead, ids: parentIds });
  }

  private withReadableParent<T extends { parentId: string | null }>(album: T, readable: Set<string>): T {
    return album.parentId && !readable.has(album.parentId) ? { ...album, parentId: null } : album;
  }

  /**
   * The album directory: collections with their albums, albums on their own,
   * and shared spaces, for everything the requesting user owns or is shared
   * with. Access is the same membership rule as `getAll`; partner and shared
   * link rules are unchanged (neither grants album listing).
   */
  async getTree(auth: AuthDto, dto: AlbumTreeQueryDto = {}): Promise<AlbumTreeResponseDto> {
    if (dto.standaloneLimit !== undefined) {
      const privacyOptions = this.nsfwOptions(auth);
      const hiddenPartnerAlbums = await this.hiddenPartnerAlbumIds(auth.user.id);
      const albums = await this.albumRepository.getStandalone(auth.user.id, {
        libraryScope: dto.libraryScope ?? LibraryScope.Personal,
        limit: dto.standaloneLimit,
        ...(hiddenPartnerAlbums.length > 0 ? { excludeIds: hiddenPartnerAlbums } : {}),
      });
      if (albums.length === 0) {
        return buildAlbumTree([]);
      }
      return {
        collections: [],
        albums: await this.enrichDirectoryAlbums(auth, albums, privacyOptions, hiddenPartnerAlbums),
        spaces: [],
      };
    }
    const { tree } = await this.loadDirectory(auth, dto);
    return tree;
  }

  private async enrichDirectoryAlbums(
    auth: AuthDto,
    albums: MapAlbumDto[],
    privacyOptions: AlbumReadOptions,
    hiddenPartnerAlbums: string[],
  ): Promise<AlbumResponseDto[]> {
    const ids = albums.map((album) => album.id);
    const [stored, smartBackedIds, ruleAlbumIds, rules, recovered, bookmarkCounts, origins, folderSources] =
      await Promise.all([
        this.readStoredMetadata(ids, privacyOptions),
        this.smartAlbumRepository.getSmartBackedAlbumKinds(ids),
        this.classificationRepository.getRuleAlbumIds(ids),
        this.classificationRepository.getRules(auth.user.id),
        this.recoveredAlbumIds(),
        this.albumRepository.getBookmarkCounts(auth, ids),
        this.partnerOriginRepository.getOriginLabels('album', ids, auth.user.id),
        this.folderSources(auth, ids),
      ]);
    const ruleByAlbum = new Map(rules.map((rule) => [rule.albumId, rule.id]));
    const { metadata: albumMetadata, pending } = stored;
    const safeAlbums = await this.hideNsfwAlbumThumbnails(auth, albums, privacyOptions, albumMetadata);

    const readable = await this.readableParents(auth, safeAlbums);
    // A parent the directory doesn't list can't be named by its children.
    for (const id of hiddenPartnerAlbums) {
      readable.delete(id);
    }

    return safeAlbums.map((album) => ({
      ...this.withReadableParent(this.toListItem(album, albumMetadata, pending), readable),
      bookmarkCount: bookmarkCounts.get(album.id) ?? 0,
      isSmart: smartBackedIds.has(album.id) || ruleAlbumIds.has(album.id),
      smartRuleId: ruleByAlbum.get(album.id) ?? null,
      smartKind: builtInKind(smartBackedIds.get(album.id)),
      ...(recovered.has(album.id) && { recovered: true }),
      ...(origins.has(album.id) && { origin: origins.get(album.id) }),
      ...folderSources.get(album.id),
    }));
  }

  private async loadDirectory(
    auth: AuthDto,
    dto: AlbumViewDto,
  ): Promise<{ tree: AlbumTreeResponseDto; positions: Map<string, number> }> {
    const privacyOptions = this.nsfwOptions(auth);
    const hiddenPartnerAlbums = await this.hiddenPartnerAlbumIds(auth.user.id);
    const albums: MapAlbumDto[] = await this.albumRepository.getAll(auth.user.id, {
      libraryScope: dto.libraryScope ?? LibraryScope.Personal,
      ...(hiddenPartnerAlbums.length > 0 ? { excludeIds: hiddenPartnerAlbums } : {}),
    });
    if (albums.length === 0) {
      return { tree: buildAlbumTree([]), positions: new Map() };
    }

    // Every group comes back in the person's own custom order (FL-52); the client's "Custom order"
    // sort shows it as is, the other sorts re-sort it.
    const [items, positions] = await Promise.all([
      this.enrichDirectoryAlbums(auth, albums, privacyOptions, hiddenPartnerAlbums),
      this.albumRepository.getPositions(auth.user.id),
    ]);
    const tree = orderAlbumTree(buildAlbumTree(items), positions);
    return { tree, positions };
  }

  /**
   * FL-1791: the directory for the library rail. The same albums, parents and order as
   * `getHierarchy`, read without members, shared links, covers, dates, origins or folder sources.
   */
  async getRail(auth: AuthDto, dto: AlbumViewDto = {}): Promise<AlbumRailResponseDto> {
    const hiddenPartnerAlbums = await this.hiddenPartnerAlbumIds(auth.user.id);
    const listed = await this.albumRepository.getRail(auth.user.id, {
      libraryScope: dto.libraryScope ?? LibraryScope.Personal,
      ...(hiddenPartnerAlbums.length > 0 ? { excludeIds: hiddenPartnerAlbums } : {}),
    });
    // FL-780 (TM-5): a connected app is never told a Locked album exists; its albums stand on their own
    const rows = auth.oauthApp ? listed.filter(({ isLocked }) => !isLocked) : listed;
    if (rows.length === 0) {
      return { albums: [] };
    }

    const ids = rows.map(({ id }) => id);
    const [stored, smartBackedIds, ruleAlbumIds, rules, positions, bookmarkCounts, readable] = await Promise.all([
      this.readStoredMetadata(ids, this.nsfwOptions(auth)),
      this.smartAlbumRepository.getSmartBackedAlbumKinds(ids),
      this.classificationRepository.getRuleAlbumIds(ids),
      this.classificationRepository.getRules(auth.user.id),
      this.albumRepository.getPositions(auth.user.id),
      this.albumRepository.getBookmarkCounts(auth, ids),
      this.readableParents(auth, rows),
    ]);
    // A parent the directory doesn't list can't be named by its children.
    for (const id of hiddenPartnerAlbums) {
      readable.delete(id);
    }
    const ruleByAlbum = new Map(rules.map((rule) => [rule.albumId, rule.id]));
    const items: AlbumRailItemDto[] = rows.map((row) => ({
      ...this.withReadableParent(row, readable),
      kind: asAlbumKind(row.kind),
      assetCount: stored.metadata[row.id]?.assetCount ?? 0,
      bookmarkCount: bookmarkCounts.get(row.id) ?? 0,
      isSmart: smartBackedIds.has(row.id) || ruleAlbumIds.has(row.id),
      smartRuleId: ruleByAlbum.get(row.id) ?? null,
      ...(stored.pending.has(row.id) && { statsPending: true }),
    }));
    const tree = orderAlbumTree(buildAlbumTree(items), positions);
    return { albums: flattenAlbumHierarchy(buildAlbumHierarchy(this.directoryItems(tree), positions).roots) };
  }

  /**
   * FL-1791: the numbers of some albums, so a list waiting on `statsPending` asks for those alone.
   * Albums the user cannot read are left out rather than refused: one may be deleted between asks.
   */
  async getStats(auth: AuthDto, { albumIds }: AlbumStatsDto): Promise<AlbumStatsResponseDto> {
    const allowed = await this.checkAccess({ auth, permission: Permission.AlbumRead, ids: albumIds });
    if (auth.oauthApp) {
      // FL-780 (TM-5): to a connected app a Locked album is the same as one that does not exist
      for (const { id, isLocked } of await this.albumRepository.getRail(auth.user.id)) {
        if (isLocked) {
          allowed.delete(id);
        }
      }
    }
    const ids = [...new Set(albumIds)].filter((id) => allowed.has(id));
    const { metadata, pending } = await this.readStoredMetadata(ids, this.nsfwOptions(auth));
    return {
      albums: ids.map((id) => ({
        id,
        assetCount: metadata[id]?.assetCount ?? 0,
        startDate: asDateTimeString(metadata[id]?.startDate ?? undefined),
        endDate: asDateTimeString(metadata[id]?.endDate ?? undefined),
        lastModifiedAssetTimestamp: asDateTimeString(metadata[id]?.lastModifiedAssetTimestamp ?? undefined),
        ...(pending.has(id) && { statsPending: true }),
      })),
    };
  }

  /** Every item of a directory in the order its groups list them: the input the hierarchy is built from. */
  private directoryItems<T>(tree: AlbumTreeOf<T>): T[] {
    return [
      ...tree.collections.flatMap(({ collection, albums }) => [collection, ...albums]),
      ...tree.albums,
      ...tree.spaces,
    ];
  }

  async getHierarchy(auth: AuthDto, dto: AlbumViewDto = {}): Promise<AlbumHierarchyResponseDto> {
    const { tree, positions } = await this.loadDirectory(auth, dto);
    return buildAlbumHierarchy(this.directoryItems(tree), positions);
  }

  /**
   * Save the person's custom order for one group of their directory (FL-52): the albums inside a
   * collection, or the collections, the albums on their own or the shared spaces at the top level.
   * The order is theirs alone and changes organization only — no access, membership or album row.
   *
   * The ids must be exactly the group as it is now. An order made from an outdated directory (an
   * album moved in or out, created, deleted or shared away since the client loaded it) is refused
   * with 409 so the client reloads instead of saving positions for a group that no longer exists.
   */
  async setOrder(auth: AuthDto, dto: AlbumOrderDto): Promise<void> {
    const albumIds = dto.albumIds;
    if (new Set(albumIds).size !== albumIds.length) {
      throw new BadRequestException('Each album may appear only once');
    }
    // Albums the directory doesn't list aren't part of the order the client sends.
    const hiddenPartnerAlbums = new Set(await this.hiddenPartnerAlbumIds(auth.user.id));
    // The group is read and the order written in one transaction, with the albums locked against a
    // concurrent move, so an order can never be saved for a group that changed in between.
    await this.albumRepository.setPositions(auth.user.id, albumIds, (rows) => {
      const view = dto.libraryScope ?? LibraryScope.Personal;
      const visible = rows.filter(
        ({ id, libraryScope, role }) =>
          !hiddenPartnerAlbums.has(id) &&
          (scopeMatches(libraryScope ?? LibraryScope.Personal, view) ||
            (view === LibraryScope.Personal && role !== undefined && role !== AlbumUserRole.Owner)),
      );
      const group = albumOrderGroup(visible, dto.parentId, albumIds[0], dto.hierarchy);
      if (!group) {
        if (visible.every(({ id }) => id !== albumIds[0])) {
          throw new BadRequestException('Not found or no album.read access');
        }
        throw new ConflictException('The album directory changed since it was loaded');
      }
      const expected = new Set(group);
      if (expected.size !== albumIds.length || albumIds.some((id) => !expected.has(id))) {
        throw new ConflictException('The album directory changed since it was loaded');
      }
    });
  }

  /** The icon catalogue as data: every valid name plus the categorised suggested set. */
  getIconCatalogue(): AlbumIconCatalogueResponseDto {
    return {
      version: MDI_ICON_CATALOGUE_VERSION,
      names: [...ALBUM_ICON_NAMES],
      suggested: ALBUM_ICON_GROUPS.map((group) => ({
        label: group.label,
        icons: group.icons.map(({ name, label }) => ({ name, label })),
      })),
    };
  }

  private toListItem(
    album: MapAlbumDto,
    albumMetadata: Record<string, AlbumAssetCount>,
    pending: Set<string>,
  ): AlbumResponseDto {
    return {
      ...mapAlbum(album),
      startDate: asDateTimeString(albumMetadata[album.id]?.startDate ?? undefined),
      endDate: asDateTimeString(albumMetadata[album.id]?.endDate ?? undefined),
      assetCount: albumMetadata[album.id]?.assetCount ?? 0,
      // lastModifiedAssetTimestamp is only used in mobile app, please remove if not need
      lastModifiedAssetTimestamp: asDateTimeString(albumMetadata[album.id]?.lastModifiedAssetTimestamp ?? undefined),
      ...(pending.has(album.id) && { statsPending: true }),
    };
  }

  /**
   * FL-416: the "Recovered Media" albums the identical-files run made, one per owner, with files Immich had
   * lost track of. Remembered by id, so a renamed album keeps its cover mark.
   */
  private async recoveredAlbumIds(): Promise<Set<string>> {
    const state = await this.systemMetadataRepository.get(SystemMetadataKey.IdenticalFiles);
    return new Set(Object.values(state?.recoveredAlbums ?? {}));
  }

  /** FL-326: the partner library the viewer's own album was copied from; never shown through a shared link. */
  private async originOf(auth: AuthDto, albumId: string) {
    if (auth.sharedLink) {
      return {};
    }
    const labels = await this.partnerOriginRepository.getOriginLabels('album', [albumId], auth.user.id);
    const origin = labels.get(albumId);
    return origin ? { origin } : {};
  }

  async get(auth: AuthDto, id: string, { suppressedOnly }: GetAlbumInfoDto = {}): Promise<AlbumResponseDto> {
    await this.requireAccess({ auth, permission: Permission.AlbumRead, ids: [id] });
    // Kept on purpose (FL-1791 moved only the list repair): one album, and the last guard that a
    // Locked item is never answered as the cover of the album being opened.
    await this.albumRepository.updateThumbnails([id]);
    const privacyOptions = this.nsfwOptions(auth, suppressedOnly);
    const album = await this.findOrFail(id, auth, { withAssets: false });
    // FL-780 (TM-5): to a connected app a Locked album is the same as one that does not exist
    if (auth.oauthApp && album.isLocked) {
      throw new BadRequestException('Album not found');
    }
    const [albumMetadataForIds] = await this.albumRepository.getMetadataForIds([album.id], privacyOptions);

    const hasSharedUsers = album.albumUsers && album.albumUsers.length > 1;
    const hasSharedLink = album.sharedLinks && album.sharedLinks.length > 0;
    const isShared = hasSharedUsers || hasSharedLink;
    const [mappedAlbum] = await this.hideNsfwAlbumThumbnails(auth, [album], privacyOptions, {
      [album.id]: albumMetadataForIds,
    });

    const readable = await this.readableParents(auth, [mappedAlbum]);
    const [withSupporters] = await this.withSupporters(auth, [mapAlbum(mappedAlbum)]);
    // FL-83: a shared link's visitors learn a member's display name and avatar, never an email, just
    // as they are told nothing but the link owner's name
    const response = auth.sharedLink
      ? {
          ...withSupporters,
          albumUsers: withSupporters.albumUsers.map((member) => ({ ...member, user: { ...member.user, email: '' } })),
        }
      : await this.withSubtreeMembers(withSupporters);
    return {
      ...this.withReadableParent(response, readable),
      startDate: asDateTimeString(albumMetadataForIds?.startDate ?? undefined),
      endDate: asDateTimeString(albumMetadataForIds?.endDate ?? undefined),
      assetCount: albumMetadataForIds?.assetCount ?? 0,
      lastModifiedAssetTimestamp: asDateTimeString(albumMetadataForIds?.lastModifiedAssetTimestamp ?? undefined),
      contributorCounts: isShared
        ? await this.albumRepository.getContributorCounts(album.id, privacyOptions)
        : undefined,
      coverFollowsNewest: (await this.albumRepository.isCoverFollowingNewest(album.id)) === true,
      // FL-777: shared links never learn which household groups an album reaches
      ...(!auth.sharedLink && { groups: await this.albumUserRepository.getAlbumGroups(album.id) }),
      ...(album.isCustomOrder && {
        textCards: (await this.albumRepository.order.getTextCards(album.id)).map((card) => mapTextCard(card)),
      }),
      ...(await this.smartStateOf(auth, album.id)),
      ...(await this.originOf(auth, album.id)),
      ...((await this.recoveredAlbumIds()).has(album.id) && { recovered: true }),
      ...(await this.folderSourceOf(auth, album.id)),
      // every viewer's page reads the album's folder sections, not only the library owner's
      // (not a share link's visitor: the folders are not theirs to read, and their page shows every photo together)
      ...(!auth.sharedLink && (await this.albumRepository.getFolderAlbumLink(album.id)) && { fromFolder: true }),
    };
  }

  /**
   * FL-1838: "Folders in this album" for an album made from a folder: the folders inside its folder, how each shows,
   * the same photo found in more than one of them, and what the album shows with these choices. The versions are worked
   * out again here, so the page reads its timeline after this.
   */
  async getFolders(auth: AuthDto, id: string): Promise<AlbumFoldersResponseDto> {
    await this.requireAccess({ auth, permission: Permission.AlbumRead, ids: [id] });
    const link = await this.requireFolderAlbumLink(id);
    const choices = resolveAlbumFolderChoices(link.displayChoices ?? link.libraryDisplay);
    const { rows, changed } = await refreshAlbumFolderVersions(this.albumRepository, id, link.folderPath, choices);
    // FL-1841: what this viewer may see, by the album read's own rules (Locked, hidden content, others' rules)
    const items = await this.albumRepository.getFolderAlbumItems(id, link.folderPath, albumVersionViewer(auth));
    const listed = items.filter((item) => item.visible);
    const { behind: behindForViewer, matchedByName, matchedByTime } = viewerVersions(rows, items, choices);
    const behind = choices.versions === 'one' ? behindForViewer : new Set<string>();
    // FL-1837's albums inside this one: their photos are theirs, not this album's
    // only the ones this viewer may open: an album shared with them says nothing of the albums inside it that are not
    const everyChild = await this.albumRepository.getFolderAlbumChildren(id, link.libraryId, link.folderPath);
    const readable =
      // ponytail: none for a connected app either, as a Locked album is one that does not exist to it (FL-780) and
      // these rows do not say which are Locked; list the unlocked ones if an app ever needs them
      everyChild.length === 0 || auth.sharedLink || auth.oauthApp
        ? new Set<string>()
        : await this.checkAccess({
            auth,
            permission: Permission.AlbumRead,
            ids: everyChild.map((child) => child.albumId),
          });
    const children = everyChild.filter((child) => readable.has(child.albumId));
    const byFolder = new Map<string, typeof items>();
    for (const item of listed.toSorted((a, b) => new Date(a.takenAt).getTime() - new Date(b.takenAt).getTime())) {
      const inFolder = byFolder.get(item.folder);
      if (inFolder) {
        inFolder.push(item);
      } else {
        byFolder.set(item.folder, [item]);
      }
    }
    const childOf = new Map(
      children.map((child) => [subfolderOf(child.folderPath, link.folderPath).toLowerCase(), child]),
    );
    const displayOf = (name: string) => (childOf.has(name.toLowerCase()) ? 'album' : folderDisplay(choices, name));
    const names = [
      ...new Set([...byFolder.keys(), ...children.map((child) => subfolderOf(child.folderPath, link.folderPath))]),
    ]
      .filter(Boolean)
      .toSorted((a, b) => a.localeCompare(b));
    const shown = listed.filter((item) => {
      const display = displayOf(item.folder);
      return display === 'section' || (display === 'with' && !behind.has(item.id));
    });
    const isOwner = !auth.sharedLink && link.libraryOwnerId === auth.user.id;
    // With "an album for every folder" each folder inside is its own album and this one holds its own folder only:
    // there is nothing to choose, and a choice saved here changed nothing. No folders are listed, so no dialog.
    const library = await this.libraryRepository.get(link.libraryId);
    const everyFolder = resolveFolderAlbumOptions(library?.folderAlbumOptions).shape === 'every';
    return {
      ...(isOwner && { libraryId: link.libraryId, libraryName: link.libraryName, folderPath: link.folderPath }),
      canEdit: isOwner && !everyFolder,
      usesLibraryChoice: link.displayChoices === null,
      folders: (everyFolder ? [] : names).map((name) => {
        const inFolder = byFolder.get(name) ?? [];
        const videos = inFolder.filter((item) => item.isVideo).length;
        const child = childOf.get(name.toLowerCase());
        return child
          ? { name, photos: Number(child.count), videos: 0, display: 'album' as const }
          : { name, photos: inFolder.length - videos, videos, display: displayOf(name) };
      }),
      versions: choices.versions,
      prefer: choices.prefer,
      matchedByName,
      matchedByTime,
      shownPhotos: shown.filter((item) => !item.isVideo).length,
      shownVideos: shown.filter((item) => item.isVideo).length,
      sections: names
        .filter((name) => displayOf(name) === 'section')
        .map((name) => ({
          name,
          count: byFolder.get(name)?.length ?? 0,
          items: (byFolder.get(name) ?? [])
            .slice(0, ALBUM_FOLDER_SECTION_ITEMS)
            .map(({ id, isVideo }) => ({ id, isVideo })),
        }))
        .filter((section) => section.count > 0),
      albums: (await this.filterFolderChildCovers(auth, children, isOwner))
        .map((child) => ({
          albumId: child.albumId,
          name: subfolderOf(child.folderPath, link.folderPath),
          count: Number(child.count),
          coverAssetId: child.coverAssetId,
        }))
        .toSorted((a, b) => a.name.localeCompare(b.name)),
      versionsChanged: changed,
    };
  }

  /**
   * FL-1838: saves how the folders inside an album made from a folder show there, for the album or, with
   * `applyToLibrary`, for every album from its library that has no choice of its own (this one then follows it). An
   * album inside is FL-1837's: a real album the folder-album sync makes, so a change to which folders get one asks for
   * a sync, and for the library it becomes the library's own rule for that folder.
   */
  async updateFolders(auth: AuthDto, id: string, dto: AlbumFoldersUpdateDto): Promise<AlbumFoldersResponseDto> {
    await this.requireAccess({ auth, permission: Permission.AlbumUpdate, ids: [id] });
    const link = await this.requireFolderAlbumLink(id);
    if (auth.sharedLink || link.libraryOwnerId !== auth.user.id) {
      throw new ForbiddenException("Only the library's owner chooses how its folders show");
    }
    const { applyToLibrary, ...choices } = dto;
    const saved = resolveAlbumFolderChoices(choices);
    const before = await this.getFolders(auth, id);
    const insideBefore = before.folders
      .filter(({ display }) => display === 'album')
      .map(({ name }) => name.toLowerCase());
    if (applyToLibrary) {
      await this.albumRepository.setLibraryFolderChoices(link.libraryId, saved);
      await this.albumRepository.setFolderAlbumChoices(link.id, null);
      const library = await this.libraryRepository.get(link.libraryId);
      if (library) {
        const options = resolveFolderAlbumOptions(library.folderAlbumOptions);
        const subfolders = Object.fromEntries(
          Object.entries(options.subfolders).filter(([name]) => !(name.toLowerCase() in subfolderRulesOf(saved))),
        );
        await this.libraryRepository.update(link.libraryId, {
          folderAlbumOptions: { ...options, subfolders: { ...subfolders, ...subfolderRulesOf(saved) } },
        });
      }
      for (const other of await this.albumRepository.getFolderAlbumsFollowingLibrary(link.libraryId)) {
        if (other.albumId !== id) {
          await refreshAlbumFolderVersions(this.albumRepository, other.albumId, other.folderPath, saved);
          await this.eventRepository.emit('AlbumUpdate', {
            id: other.albumId,
            userIds: [auth.user.id],
            recipientIds: [],
          });
        }
      }
      await this.jobRepository.queue({ name: JobName.LibraryFolderAlbumSync, data: { id: link.libraryId } });
    } else {
      await this.albumRepository.setFolderAlbumChoices(link.id, saved);
      const insideAfter = before.folders
        .map(({ name }) => name)
        .filter((name) => folderDisplay(saved, name) === 'album')
        .map((name) => name.toLowerCase());
      if (insideAfter.toSorted().join('/') !== insideBefore.toSorted().join('/')) {
        await this.jobRepository.queue({ name: JobName.LibraryFolderAlbumSync, data: { id: link.libraryId } });
      }
    }
    return this.getFolders(auth, id);
  }

  /** FL-1838: the versions of one photo in an album made from a folder, the one in front first. */
  async getVersions(auth: AuthDto, id: string, { assetId }: AlbumVersionsDto): Promise<AlbumVersionsResponseDto> {
    await this.requireAccess({ auth, permission: Permission.AlbumRead, ids: [id] });
    const link = await this.albumRepository.getFolderAlbumLink(id);
    if (!link) {
      return { versions: [] };
    }
    const view = albumFolderView(
      id,
      link.folderPath,
      resolveAlbumFolderChoices(link.displayChoices ?? link.libraryDisplay),
    );
    // FL-1841: what the album's timeline shows this viewer, so the version in front is the same one
    const rows = await this.albumRepository.getFolderVersions(id, assetId, view, albumVersionViewer(auth));
    const front = rows.find((row) => row.isCandidate);
    return {
      versions: rows.map(({ id, originalFileName, folder, matchedBy }) => ({
        id,
        originalFileName,
        folder,
        matchedBy,
        isFront: id === front?.id,
      })),
    };
  }

  private async requireFolderAlbumLink(id: string) {
    const link = await this.albumRepository.getFolderAlbumLink(id);
    if (!link) {
      throw new BadRequestException('This album was not made from a folder');
    }
    return link;
  }

  /**
   * Where each album comes from, told only to its source's owner (never through a shared link): the library
   * folder behind it (FL-838) and whether it is an iCloud Shared Album (FL-1956).
   */
  private async folderSources(auth: AuthDto, albumIds: string[]) {
    const sources = new Map<
      string,
      { folderAlbum?: { libraryId: string; folderPath: string }; icloudSharedAlbum?: string }
    >();
    if (auth.sharedLink) {
      return sources;
    }
    const [folders, shared] = await Promise.all([
      this.albumRepository.getFolderAlbumSources(albumIds, auth.user.id),
      this.albumRepository.getICloudSharedAlbums(albumIds, auth.user.id),
    ]);
    for (const [id, folderAlbum] of folders ?? []) {
      sources.set(id, { folderAlbum });
    }
    for (const [id, icloudSharedAlbum] of shared ?? []) {
      sources.set(id, { ...sources.get(id), icloudSharedAlbum });
    }
    return sources;
  }

  private async folderSourceOf(auth: AuthDto, albumId: string) {
    return (await this.folderSources(auth, [albumId])).get(albumId) ?? {};
  }

  /**
   * Whether an album is filled automatically (FL-60): a built-in smart album, or one of the viewer's
   * own classification rules. Another person's rule id is never returned.
   */
  private async smartStateOf(
    auth: AuthDto,
    albumId: string,
  ): Promise<{ isSmart: boolean; smartRuleId: string | null; smartKind: SmartAlbumBuiltInKind | null }> {
    const [builtIn, rule] = await Promise.all([
      this.smartAlbumRepository.getSmartBackedAlbumKinds([albumId]),
      this.classificationRepository.getRuleByAlbumId(albumId),
    ]);
    return {
      isSmart: builtIn.has(albumId) || !!rule,
      smartRuleId: rule && rule.ownerId === auth.user.id ? rule.id : null,
      smartKind: builtInKind(builtIn.get(albumId)),
    };
  }

  async getMapMarkers(auth: AuthDto, id: string, dto: AlbumMapMarkerDto = {}): Promise<MapMarkerResponseDto[]> {
    await this.requireAccess({ auth, permission: Permission.AlbumRead, ids: [id] });

    if (auth.sharedLink && !auth.sharedLink.showExif) {
      return [];
    }

    // FL-51: the map settings sheet narrows a signed-in viewer's album map. A shared link acts as the
    // link's owner, so its visitors get the album's markers unfiltered: a favorites filter would
    // otherwise tell them which items the owner has favorited.
    if (auth.sharedLink) {
      return this.mapRepository.getAlbumMapMarkers(id, this.nsfwOptions(auth));
    }

    // As in the prototype's filterMapAssets, "Partner items" covers every item someone else owns, so
    // switching it off keeps only the viewer's own album items. "Shared spaces" only hides the viewer's
    // own items that reach them solely through a shared space, which an album's own markers never are,
    // so withSharedAlbums narrows nothing here.
    const { withPartners, withSharedAlbums: _withSharedAlbums, ...filters } = dto;
    const options: AlbumMapMarkerSearchOptions = { ...filters, favoriteOwnerId: auth.user.id };
    if (withPartners === false) {
      options.onlyOwnerId = auth.user.id;
    }

    return this.localizeMarkerPlaces(
      auth,
      await this.mapRepository.getAlbumMapMarkers(id, { ...this.nsfwOptions(auth), ...options }),
    );
  }

  async create(auth: AuthDto, dto: CreateAlbumDto): Promise<AlbumResponseDto> {
    // FL-1499: `albums:write` makes plain albums only. Sharing, shared spaces and nesting (into a
    // collection that may itself be shared) stay with the person.
    if (
      auth.oauthApp &&
      ((dto.albumUsers?.length ?? 0) > 0 || (dto.kind ?? AlbumKind.Album) !== AlbumKind.Album || dto.parentId)
    ) {
      throw new ForbiddenException('Connected apps can’t share, nest or make shared spaces');
    }

    const albumUsers = (dto.albumUsers || []).filter(({ userId }) => userId !== auth.user.id);

    for (const { userId } of albumUsers) {
      const exists = await this.userRepository.get(userId, {});
      if (!exists) {
        this.logger.debug('Album creation failed: user not found');
        throw new BadRequestException('Invalid user');
      }
    }

    const kind = dto.kind ?? AlbumKind.Album;
    if (dto.parentId) {
      if (kind === AlbumKind.Space) {
        throw new BadRequestException('Shared spaces stay at the top level');
      }
      // Nesting changes the collection, so require AlbumUpdate on it (owner or editor).
      await this.requireAccess({ auth, permission: Permission.AlbumUpdate, ids: [dto.parentId] });
      await this.requireParentAlbum(auth, dto.parentId);
    }

    const allowedAssetIdsSet = await this.checkAccess({
      auth,
      permission: Permission.AssetShare,
      ids: dto.assetIds || [],
    });
    const assetIds = [...allowedAssetIdsSet].map((id) => id);
    const isShared = albumUsers.length > 0 || kind === AlbumKind.Space;
    const coverAssetId = await this.firstCoverCandidate(auth, assetIds, {
      ownerId: auth.user.id,
      shared: isShared,
    });

    const userMetadata = await this.userRepository.getMetadata(auth.user.id);

    // Nobody is put into a shared space without agreeing to it: the people named
    // at creation are invited, and become members only when they accept.
    const invitesOnly = kind === AlbumKind.Space;
    if (invitesOnly) {
      for (const { role } of albumUsers) {
        requireInvitableRole(role);
      }
    }

    const album = await this.albumRepository.create(
      {
        libraryScope: dto.libraryScope ?? LibraryScope.Personal,
        albumName: dto.albumName,
        description: dto.description,
        albumThumbnailAssetId: coverAssetId ?? null,
        order: getPreferences(userMetadata).albums.defaultAssetOrder,
        parentId: dto.parentId ?? null,
        icon: dto.icon ?? null,
        color: dto.color ?? null,
        kind,
      },
      assetIds,
      invitesOnly
        ? [{ userId: auth.user.id, role: AlbumUserRole.Owner }]
        : [{ userId: auth.user.id, role: AlbumUserRole.Owner }, ...albumUsers],
      auth.user.id,
    );

    for (const { userId, role } of albumUsers) {
      if (invitesOnly) {
        await this.albumUserRepository.createInvite({
          albumId: album.id,
          userId,
          role,
          invitedById: auth.user.id,
        });
      }
      await this.eventRepository.emit('AlbumInvite', { id: album.id, userId, senderName: auth.user.name });
    }

    if (dto.parentId && assetIds.length > 0) {
      await this.albumRepository.updateThumbnails([dto.parentId]);
    }

    // FL-326 (spec §4.4): a plain album goes to everyone its owner shares their library with
    if (kind === AlbumKind.Album) {
      await queueAlbumCopies({ partner: this.partnerRepository, job: this.jobRepository }, auth.user.id, album.id);
    }

    const [safeAlbum] = await this.hideNsfwAlbumThumbnails(auth, [album]);
    return mapAlbum(safeAlbum);
  }

  async update(auth: AuthDto, id: string, dto: UpdateAlbumDto): Promise<AlbumResponseDto> {
    await this.requireAccess({ auth, permission: Permission.AlbumUpdate, ids: [id] });

    const privacyOptions = this.nsfwOptions(auth);
    // Locked media is left out even for an elevated owner: a cover is seen by everyone the album is
    // shown to, so the candidates are the assets that every viewer may see.
    const album = await this.findOrFail(id, auth, { withAssets: true, lockedOwnerId: undefined });

    if (dto.libraryScope !== undefined && spaceOwnerId(album) !== auth.user.id) {
      throw new ForbiddenException('Only the album owner can change its library scope');
    }

    if (dto.isLocked !== undefined && spaceOwnerId(album) !== auth.user.id) {
      throw new ForbiddenException('Only the album owner can lock or unlock it');
    }

    if (dto.albumThumbnailAssetId && dto.coverFollowsNewest) {
      throw new BadRequestException('Pick a cover or follow the newest item, not both');
    }

    if (dto.albumThumbnailAssetId) {
      const visibleAssetIds = new Set(album.assets?.map((asset) => asset.id));
      if (
        !visibleAssetIds.has(dto.albumThumbnailAssetId) &&
        !(await this.isAllowedLockedCover(auth, album, dto.albumThumbnailAssetId))
      ) {
        await this.requireNotOwnLockedCover(auth, dto.albumThumbnailAssetId);
        // FL-1584: a collection (or an album holding albums) may take its cover from any album inside it.
        if (!(await this.isNestedCover(album.id, dto.albumThumbnailAssetId))) {
          throw new BadRequestException('Invalid album thumbnail');
        }
      }
    }

    if (dto.parentId !== undefined && dto.parentId !== album.parentId) {
      await this.validateAndReparent(auth, album, dto.parentId);
    }

    // FL-83 (AL-13): picking a specific item stops the cover following the newest item. Saved before
    // the album row is written and read back, so turning it on returns the newest item as the cover.
    const coverFollowsNewest = dto.albumThumbnailAssetId ? false : dto.coverFollowsNewest;
    const fields = getAlbumEditFields(dto);
    const updatedAlbum = await this.partnerOriginRepository.withOriginEdit('album', [album.id], fields, async () => {
      if (coverFollowsNewest !== undefined) {
        await this.albumRepository.setCoverFollowsNewest(album.id, coverFollowsNewest);
      }
      return this.albumRepository.update(
        album.id,
        {
          id: album.id,
          libraryScope: dto.libraryScope,
          albumName: dto.albumName,
          description: dto.description,
          albumThumbnailAssetId: dto.albumThumbnailAssetId,
          isActivityEnabled: dto.isActivityEnabled,
          isLocked: dto.isLocked,
          order: dto.order,
          isCustomOrder: dto.isCustomOrder,
          holdsScans: dto.holdsScans,
          icon: dto.icon,
          color: dto.color,
          sortOrder: dto.sortOrder,
        },
        auth.user.id,
      );
    });

    // FL-326: an album copy's edited fields are its own from now on; copies of this album follow it
    await recordAlbumEdit({ partnerOrigin: this.partnerOriginRepository, job: this.jobRepository }, [album.id], fields);

    // FL-869: the first switch seeds the custom order from the date order shown until now; a later one appends
    // only what arrived meanwhile, so switching back and forth keeps the arranged order.
    if (dto.isCustomOrder) {
      await this.albumRepository.order.placeUnplaced(album.id, dto.order ?? album.order);
    }

    // Unlocking the album only stops new items locking; what it locked stays locked. While the album is
    // locked, the hourly sweep re-locks an item unlocked on its own (owner decision default, FL-1269).
    let refreshedThumbnailAssetId = updatedAlbum.albumThumbnailAssetId;
    if (dto.isLocked) {
      await this.lockAlbumItems({ albumId: album.id });
      await this.albumRepository.updateThumbnails([album.id]);
      const refreshed = await this.albumRepository.getById(album.id, { withAssets: false }, auth.user.id);
      if (refreshed) {
        refreshedThumbnailAssetId = refreshed.albumThumbnailAssetId;
      }
    }

    // Members' open pages re-read the album (its shared order, name, cover); no email for an edit.
    await this.eventRepository.emit('AlbumUpdate', {
      id: album.id,
      userIds: album.albumUsers.map(({ user }) => user.id),
      recipientIds: [],
    });

    const [mappedAlbum] = await this.hideNsfwAlbumThumbnails(
      auth,
      [{ ...updatedAlbum, albumThumbnailAssetId: refreshedThumbnailAssetId, assets: album.assets }],
      privacyOptions,
    );
    return {
      ...mapAlbum(mappedAlbum),
      coverFollowsNewest: coverFollowsNewest ?? (await this.albumRepository.isCoverFollowingNewest(album.id)) === true,
    };
  }

  /**
   * A locked album locks its owner's photos and videos in it, as the owner's own lock, so they are sealed too
   * when the owner's Locked encryption is on. Other people's items in a shared album are theirs to lock and stay
   * as they are. Narrowed to one album and to some items when given.
   */
  private async lockAlbumItems(filter: { albumId?: string; assetIds?: string[] }): Promise<void> {
    const { assetIds } = filter;
    if (assetIds?.length === 0) return;
    // One bind parameter per id: stay far below PostgreSQL's 65,535 for very large adds.
    const items = assetIds
      ? (
          await Promise.all(
            chunk(assetIds, 10_000).map((ids) =>
              this.albumRepository.getUnlockedItemsInLockedAlbums({ ...filter, assetIds: ids }),
            ),
          )
        ).flat()
      : await this.albumRepository.getUnlockedItemsInLockedAlbums(filter);
    // Locking reads every id back (lock groups, partner origins): batch it too, trying each batch.
    let firstError: unknown;
    for (const batch of chunk(items, 10_000)) {
      try {
        await this.lockItems(batch);
      } catch (error) {
        firstError ??= error;
      }
    }
    if (firstError) throw firstError;
  }

  /** Every owner is tried; one owner's failure (a lock group changing meanwhile) doesn't hold back the rest. */
  private async lockItems(items: { assetId: string; ownerId: string }[]): Promise<void> {
    const failures: unknown[] = [];
    for (const [ownerId, owned] of Map.groupBy(items, ({ ownerId }) => ownerId)) {
      try {
        await this.lockAssetsAs(
          ownerId,
          owned.map(({ assetId }) => assetId),
          (visibilityIds) =>
            recordAssetEdit(
              { partnerOrigin: this.partnerOriginRepository, job: this.jobRepository },
              ownerId,
              visibilityIds,
              [AssetOriginField.Visibility],
            ),
        );
      } catch (error) {
        failures.push(error);
      }
    }
    if (failures.length > 0) throw failures[0];
  }

  /**
   * Adding to a locked album locks what is added, and only the owner's PIN undoes that. A connected app
   * (or an AI agent steered by text in the library) must never be able to hide photos, so it cannot add
   * to a locked album at all (FL-1422). Sessions, API keys and background work are unchanged.
   */
  requireAppMayAddTo(auth: AuthDto, album: { isLocked: boolean }): void {
    if (auth.oauthApp && album.isLocked) {
      throw new ForbiddenException('Connected apps can’t add to a Locked album');
    }
  }

  /**
   * An add never stops half-way because its lock failed: the items are already in the album, so the add's
   * own follow-up (covers, notifications, other albums) still runs, from what is actually locked, and the
   * hourly sweep locks what this missed.
   */
  async lockAddedItems(albumId: string, assetIds: string[]): Promise<void> {
    try {
      await this.lockAlbumItems({ albumId, assetIds });
    } catch (error) {
      // The sweep retries items left unlocked; a failure after the lock committed already recorded the edit.
      this.logger.warn(`Could not finish locking items added to locked album ${albumId}: ${error}`);
    }
  }

  /**
   * Hourly: locks what a locked album still holds unlocked. Items reach albums in ways that don't lock
   * them at once (smart-album rules, iCloud album sync, capture), and an add whose lock failed leaves
   * its items in the album; this catches them all.
   */
  @OnEvent({ name: 'AppBootstrap', workers: [FrameleafWorker.Microservices] })
  onBootstrapLockedAlbums(): void {
    this.cronRepository.create({
      name: 'lockedAlbumSweep',
      expression: '23 * * * *',
      onTick: () => handlePromiseError(this.lockStrayAlbumItems(), this.logger),
      start: true,
    });
  }

  async lockStrayAlbumItems(): Promise<void> {
    // ponytail: batches of 1000, at most 100 per pass; whatever is left waits for the next hour
    // Pages by item id, so items that fail to lock never hold back the ones after them.
    let afterAssetId: string | undefined;
    let firstError: unknown;
    for (let pass = 0; pass < 100; pass++) {
      const batch = await this.albumRepository.getUnlockedItemsInLockedAlbums({ afterAssetId, limit: 1000 });
      try {
        await this.lockItems(batch);
      } catch (error) {
        firstError ??= error;
      }
      if (batch.length < 1000) break;
      afterAssetId = batch.at(-1)!.assetId;
    }
    if (firstError) throw firstError;
  }

  /**
   * FL-809: the named people in an album, for its people chips. Any member reads them; a shared link only
   * when it shows metadata, since a link that hides it never names anyone on its items.
   */
  async getPeople(auth: AuthDto, id: string): Promise<AlbumPersonResponseDto[]> {
    await this.requireAccess({ auth, permission: Permission.AlbumRead, ids: [id] });
    if (auth.sharedLink && !auth.sharedLink.showExif) {
      throw new ForbiddenException('This shared link does not show people');
    }
    // A link reads as its owner, but its visitors are not the owner: every owner's Locked rules apply,
    // the owner's own included, so a name never points at an item the link does not show.
    const people = await this.personRepository.getAlbumPeople(
      id,
      auth.user.id,
      { ...this.nsfwOptions(auth), ...(auth.sharedLink ? everyOwnersRules : {}) },
      ALBUM_PEOPLE_LIMIT,
    );
    return people.map(({ id, name, count, updatedAt }) => ({
      id,
      name,
      count,
      updatedAt: asDateTimeString(updatedAt),
    }));
  }

  async getDescendantCount(auth: AuthDto, id: string): Promise<AlbumDescendantCountResponseDto> {
    await this.requireAccess({ auth, permission: Permission.AlbumRead, ids: [id] });
    const count = await this.albumRepository.getDescendantCount(id);
    return { count };
  }

  /** Move an album into a collection, or out of one (`collectionId: null`) so it stands on its own. */
  async moveToCollection(auth: AuthDto, id: string, dto: MoveAlbumDto): Promise<AlbumResponseDto> {
    await this.requireAccess({ auth, permission: Permission.AlbumUpdate, ids: [id] });
    const album = await this.findOrFail(id, auth, { withAssets: false });
    // FL-52: a move decided on an outdated directory is refused, not applied on top of the other move.
    if (dto.expectedParentId !== undefined && album.parentId !== dto.expectedParentId) {
      throw new ConflictException('The album was moved since the directory was loaded');
    }
    if (album.parentId !== dto.collectionId) {
      await this.validateAndReparent(auth, album, dto.collectionId, dto.expectedParentId);
    }
    return this.get(auth, id);
  }

  /**
   * Albums and collections may nest; only their owner reorganises them (parentId is a single stored value, so an editor
   * of a shared album must not rewrite the owner's organisation). The
   * destination needs AlbumUpdate (owner or editor of the collection).
   */
  private async validateAndReparent(
    auth: AuthDto,
    album: {
      id: string;
      kind: string;
      parentId?: string | null;
      albumUsers: { role: AlbumUserRole; user: { id: string } }[];
    },
    newParentId: string | null,
    expectedParentId?: string | null,
  ): Promise<void> {
    if (newParentId === album.id) {
      throw new BadRequestException('An album cannot be its own parent');
    }

    if (asAlbumKind(album.kind) === AlbumKind.Space) {
      throw new BadRequestException('Shared spaces stay at the top level');
    }

    const owner = album.albumUsers.find(({ role }) => role === AlbumUserRole.Owner);
    if (owner?.user.id !== auth.user.id) {
      // FL-83 (AL-9, owner decision 2026-09-27): editors never move albums, by Move to… or by dragging.
      throw new ForbiddenException(ALBUM_MOVE_OWNER_ONLY);
    }

    if (newParentId !== null) {
      await this.requireAccess({ auth, permission: Permission.AlbumUpdate, ids: [newParentId] });
      await this.requireParentAlbum(auth, newParentId);
    }

    // The descendant/cycle check runs inside reparent's transaction (atomic with
    // the parent update) to avoid a TOCTOU race between concurrent reparents.
    const subAlbums = await (expectedParentId === undefined
      ? this.albumRepository.reparent(album.id, newParentId)
      : this.albumRepository.reparent(album.id, newParentId, expectedParentId));
    const affectedParents = [album.parentId, newParentId].filter((parentId): parentId is string => !!parentId);
    if (affectedParents.length > 0) {
      await this.albumRepository.updateThumbnails(affectedParents);
    }
    await this.announceSubAlbumAccess(auth, subAlbums);
  }

  private async requireParentAlbum(auth: AuthDto, id: string): Promise<void> {
    const parent = await this.findOrFail(id, auth, { withAssets: false });
    if (asAlbumKind(parent.kind) === AlbumKind.Space) {
      throw new BadRequestException('Albums cannot nest inside a shared space');
    }
  }

  /**
   * Deleting a node promotes its children in one transaction; original media
   * and descendant albums are preserved.
   */
  async delete(auth: AuthDto, id: string): Promise<void> {
    await this.requireAccess({ auth, permission: Permission.AlbumDelete, ids: [id] });
    await this.findOrFail(id, auth, { withAssets: false });
    await this.announceSubAlbumAccess(auth, await this.albumRepository.deleteCollection(id));
  }

  async addAssets(
    auth: AuthDto,
    id: string,
    dto: BulkIdsDto,
    sourceLinkId?: string,
    /** FL-1814: an add the person did not make themselves (auto-add) is not a use of the album. */
    { automatic = false }: { automatic?: boolean } = {},
  ): Promise<BulkIdResponseDto[]> {
    await this.requireAccess({ auth, permission: Permission.AlbumAssetCreate, ids: [id] });
    const album = await this.findOrFail(id, auth, { withAssets: false });
    this.requireAppMayAddTo(auth, album);

    const { results, response } = await this.partnerOriginRepository.withOriginEdit('album', [id], [], () =>
      this.albumRepository.withMembershipWrite([id], async (tx, bulk) => {
        if (sourceLinkId) {
          await this.requireSourceLink(tx, auth, id, sourceLinkId);
        }
        const recorded = sourceLinkId
          ? await this.albumSourceRepository.getRecordedAssetIds(tx, id, dto.ids)
          : new Set<string>();
        let inserted: Set<string> | undefined;
        const sourceBulk = sourceLinkId
          ? {
              getAssetIds: bulk.getAssetIds.bind(bulk),
              removeAssetIds: bulk.removeAssetIds.bind(bulk),
              addAssetIds: async (albumId: string, assetIds: string[]) => {
                const memberships = await bulk.addAssetIdsReturning(albumId, assetIds);
                inserted = new Set(memberships.map(({ assetId }) => assetId));
              },
            }
          : bulk;
        const attempted = await addAssets(
          auth,
          { access: this.accessRepository, bulk: sourceBulk },
          { parentId: id, assetIds: dto.ids, permission: Permission.AssetShare },
        );
        // An unfenced writer may win an absent-row insert after the utility's read. That is a
        // duplicate, not source ownership, and must not produce addition events or follow-up jobs.
        const results = attempted.map((result) =>
          result.success && inserted && !inserted.has(result.id)
            ? { id: result.id, success: false, error: BulkIdErrorReason.DUPLICATE }
            : result,
        );
        const syncOwned = results.filter(
          ({ success, error, id }) => !success && error === BulkIdErrorReason.DUPLICATE && recorded.has(id),
        );
        if (sourceLinkId) {
          await this.albumSourceRepository.record(
            tx,
            sourceLinkId,
            [...results.filter(({ success }) => success), ...syncOwned].map(({ id }) => id),
          );
        }
        if (results.some(({ success }) => success)) {
          await this.partnerOriginRepository.markOverridden('album', [id], [AlbumOriginField.Membership]);
        }
        const owned = new Set(syncOwned.map(({ id }) => id));
        return {
          results,
          response: results.map((result) => (owned.has(result.id) ? { id: result.id, success: true } : result)),
        };
      }),
    );

    const newAssetIds = results.filter(({ success }) => success).map(({ id }) => id);
    // FL-869: what is added to a custom-order album goes at the end of its order.
    if (album.isCustomOrder && newAssetIds.length > 0) {
      await this.albumRepository.order.placeUnplaced(id, album.order);
    }
    // Reads the lock as it is after the write, so an add racing a lock still locks its items.
    await this.lockAddedItems(id, newAssetIds);
    await this.emitAssetsChanged(newAssetIds);
    if (newAssetIds.length > 0) {
      await this.eventRepository.emit('AlbumAssetsAdded', { albumId: id, assetIds: newAssetIds, userId: auth.user.id });
    }
    // Putting an item in a rule's smart album by hand is a decision the rule keeps (FL-60).
    await this.classificationRepository.recordAlbumAdditions(id, newAssetIds, auth.user.id);
    if (newAssetIds.length > 0) {
      const shown = await this.shownToMembers(newAssetIds);
      const isShared =
        asAlbumKind(album.kind) === AlbumKind.Space ||
        (album.albumUsers?.length ?? 0) > 1 ||
        (album.sharedLinks?.length ?? 0) > 0;
      let cover = album.albumThumbnailAssetId;
      if (shown.length > 0) {
        cover ??=
          (await this.firstCoverCandidate(auth, shown, { ownerId: spaceOwnerId(album), shared: isShared })) ?? null;
        await this.albumRepository.update(
          id,
          {
            id,
            updatedAt: new Date(),
            albumThumbnailAssetId: cover ?? undefined,
          },
          auth.user.id,
        );
      }
      const needsCoverRepair =
        (shown.length > 0 && !cover) ||
        (shown.length === 0 && !cover && (await this.albumRepository.allowsLockedCover(id))) ||
        (!!album.albumThumbnailAssetId &&
          shown.length > 0 &&
          (await this.assetRepository.getLockedAssetIds([album.albumThumbnailAssetId]))?.has(
            album.albumThumbnailAssetId,
          ));
      if (needsCoverRepair) {
        // Assigns a cover for >80% locked albums or replaces a locked cover if unlocked additions dropped it <=80%.
        await this.albumRepository.updateThumbnails([id]);
      } else if (album.parentId && shown.length > 0) {
        await this.albumRepository.updateThumbnails([album.parentId]);
      }
      // An album whose cover follows the newest item takes the newest of what was just added (FL-83).
      await this.albumRepository.updateNewestCovers([id]);

      await this.eventRepository.emit('AlbumUpdate', this.albumUpdateEvent(album, auth, shown.length > 0));
      await this.recordSpaceAssets(
        album,
        auth,
        SharedSpaceEventType.AssetsAdded,
        results.filter(({ success }) => success).map(({ id }) => id),
      );
      // FL-326 (spec §4.4): membership changed by hand stops a copy following; copies of this album follow
      await recordAlbumEdit(
        { partnerOrigin: this.partnerOriginRepository, job: this.jobRepository },
        [id],
        [AlbumOriginField.Membership],
      );
      // A shared link's sync is not the person using the album either.
      if (!sourceLinkId && !automatic) {
        await this.recordUse(auth, [id]);
      }
    }

    return response;
  }

  async addAssetsToAlbums(auth: AuthDto, dto: AlbumsAddAssetsDto): Promise<AlbumsAddAssetsResponseDto> {
    const results: AlbumsAddAssetsResponseDto = {
      success: false,
      error: BulkIdErrorReason.DUPLICATE,
    };

    const allowedAlbumIds = await this.checkAccess({
      auth,
      permission: Permission.AlbumAssetCreate,
      ids: dto.albumIds,
    });
    if (allowedAlbumIds.size === 0) {
      results.error = BulkIdErrorReason.NO_PERMISSION;
      return results;
    }

    const allowedAssetIds = await this.checkAccess({ auth, permission: Permission.AssetShare, ids: dto.assetIds });
    if (allowedAssetIds.size === 0) {
      results.error = BulkIdErrorReason.NO_PERMISSION;
      return results;
    }

    // Checked for every target before anything is written, so one Locked album refuses the whole request.
    if (auth.oauthApp) {
      for (const albumId of allowedAlbumIds) {
        this.requireAppMayAddTo(auth, await this.findOrFail(albumId, auth, { withAssets: false }));
      }
    }

    const albumAssetValues: { albumId: string; assetId: string }[] = [];
    const added: { albumId: string; album: Awaited<ReturnType<AlbumService['findOrFail']>>; assetIds: string[] }[] = [];
    await this.partnerOriginRepository.withOriginEdit('album', [...allowedAlbumIds], [], async () => {
      for (const albumId of allowedAlbumIds) {
        const existingAssetIds = await this.albumRepository.getAssetIds(albumId, [...allowedAssetIds]);
        const notPresentAssetIds = [...allowedAssetIds.difference(existingAssetIds)];
        if (notPresentAssetIds.length === 0) {
          continue;
        }
        const album = await this.findOrFail(albumId, auth, { withAssets: false });
        results.error = undefined;
        results.success = true;

        for (const assetId of notPresentAssetIds) {
          albumAssetValues.push({ albumId, assetId });
        }
        added.push({ albumId, album, assetIds: notPresentAssetIds });
      }

      await this.albumRepository.addAssetIdsToAlbums(albumAssetValues);
      await this.partnerOriginRepository.markOverridden(
        'album',
        added.map(({ albumId }) => albumId),
        [AlbumOriginField.Membership],
      );
    });

    // A locked album locks what it was given before anything decides what members see: covers and
    // notifications only ever come from items still shown to them.
    const events: { id: string; userIds: string[]; recipientIds: string[] }[] = [];
    const repairThumbnailIds: string[] = [];
    for (const { albumId, album, assetIds } of added) {
      if (album.isCustomOrder) {
        await this.albumRepository.order.placeUnplaced(albumId, album.order);
      }
      await this.lockAddedItems(albumId, assetIds);
      const shown = await this.shownToMembers(assetIds);
      const isShared =
        asAlbumKind(album.kind) === AlbumKind.Space ||
        (album.albumUsers?.length ?? 0) > 1 ||
        (album.sharedLinks?.length ?? 0) > 0;
      let cover = album.albumThumbnailAssetId;
      if (shown.length > 0) {
        cover ??=
          (await this.firstCoverCandidate(auth, shown, { ownerId: spaceOwnerId(album), shared: isShared })) ?? null;
        await this.albumRepository.update(
          albumId,
          {
            id: albumId,
            updatedAt: new Date(),
            albumThumbnailAssetId: cover ?? undefined,
          },
          auth.user.id,
        );
      }
      const needsCoverRepair =
        (shown.length > 0 && !cover) ||
        (shown.length === 0 && !cover && (await this.albumRepository.allowsLockedCover(albumId))) ||
        (!!album.albumThumbnailAssetId &&
          shown.length > 0 &&
          (await this.assetRepository.getLockedAssetIds([album.albumThumbnailAssetId]))?.has(
            album.albumThumbnailAssetId,
          ));
      if (needsCoverRepair) {
        repairThumbnailIds.push(albumId);
      } else if (album.parentId && shown.length > 0) {
        repairThumbnailIds.push(album.parentId);
      }
      events.push(this.albumUpdateEvent(album, auth, shown.length > 0));
    }
    if (repairThumbnailIds.length > 0) {
      await this.albumRepository.updateThumbnails(repairThumbnailIds);
    }
    if (events.length > 0) {
      await this.albumRepository.updateNewestCovers(events.map(({ id }) => id));
    }
    for (const { albumId, assetIds } of added) {
      await this.classificationRepository.recordAlbumAdditions(albumId, assetIds, auth.user.id);
      await this.eventRepository.emit('AlbumAssetsAdded', { albumId, assetIds, userId: auth.user.id });
    }
    await this.emitAssetsChanged(albumAssetValues.map((item) => item.assetId));
    for (const event of events) {
      await this.eventRepository.emit('AlbumUpdate', event);
    }
    for (const { album, assetIds } of added) {
      await this.recordSpaceAssets(album, auth, SharedSpaceEventType.AssetsAdded, assetIds);
    }
    // FL-326 (spec §4.4): membership changed by hand stops a copy following; copies of these albums follow
    await recordAlbumEdit(
      { partnerOrigin: this.partnerOriginRepository, job: this.jobRepository },
      events.map(({ id }) => id),
      [AlbumOriginField.Membership],
    );
    await this.recordUse(
      auth,
      added.map(({ albumId }) => albumId),
    );

    return results;
  }

  /**
   * FL-1814: the albums this account just added to lead its picker's "Used lately". Runs last and never
   * fails the add: everything the add must do (locking, covers, events) has already happened. A visitor
   * through a shared link is not the link owner using the album.
   */
  private async recordUse(auth: AuthDto, albumIds: string[]) {
    if (auth.sharedLink || albumIds.length === 0) {
      return;
    }
    try {
      await this.albumRepository.recordUse(auth.user.id, albumIds);
    } catch (error) {
      this.logger.warn(`Could not record recently used albums: ${error instanceof Error ? error.message : error}`);
    }
  }

  async removeAssets(auth: AuthDto, id: string, dto: BulkIdsDto, sourceLinkId?: string): Promise<BulkIdResponseDto[]> {
    await this.requireAccess({ auth, permission: Permission.AlbumAssetDelete, ids: [id] });

    const album = await this.findOrFail(id, auth, { withAssets: false });
    const { results, response } = await this.partnerOriginRepository.withOriginEdit('album', [id], [], () =>
      this.albumRepository.withMembershipWrite([id], async (tx, bulk) => {
        let ids = dto.ids;
        let mine: Set<string> | undefined;
        if (sourceLinkId) {
          await this.requireSourceLink(tx, auth, id, sourceLinkId);
          mine = await this.albumSourceRepository.getRecordedAssetIds(tx, id, ids, sourceLinkId);
          // Drop this link's claim first, then see whether another link still owns the same generation.
          await this.albumSourceRepository.unrecord(tx, sourceLinkId, [...mine]);
          const held = await this.albumSourceRepository.getRecordedAssetIds(tx, id, [...mine]);
          ids = [...mine.difference(held)];
        }
        const results = await removeAssets(
          auth,
          { access: this.accessRepository, bulk },
          { parentId: id, assetIds: ids, canAlwaysRemove: Permission.AlbumDelete },
        );
        // A refused removal must keep its claim so a later authorized attempt can remove it.
        if (sourceLinkId) {
          await this.albumSourceRepository.record(
            tx,
            sourceLinkId,
            results
              .filter(({ success, error }) => !success && error === BulkIdErrorReason.NO_PERMISSION)
              .map(({ id }) => id),
          );
        }
        if (results.some(({ success }) => success)) {
          await this.partnerOriginRepository.markOverridden('album', [id], [AlbumOriginField.Membership]);
        }
        const failures = new Map(results.filter(({ success }) => !success).map((result) => [result.id, result]));
        const response = mine
          ? dto.ids.map((assetId) => {
              const failure = failures.get(assetId);
              if (failure) {
                return failure;
              }
              return mine.has(assetId)
                ? { id: assetId, success: true }
                : { id: assetId, success: false, error: BulkIdErrorReason.NOT_FOUND };
            })
          : results;
        return { results, response };
      }),
    );

    const removedIds = results.filter(({ success }) => success).map(({ id }) => id);
    await this.emitAssetsChanged(removedIds);
    const isOwner = album.albumUsers.some(({ role, user }) => role === AlbumUserRole.Owner && user.id === auth.user.id);
    await this.recordSmartAlbumRemovals(id, removedIds, auth.user.id, isOwner);
    if (removedIds.length > 0) {
      const coverRemoved = !!album.albumThumbnailAssetId && removedIds.includes(album.albumThumbnailAssetId);
      const coverLocked =
        !!album.albumThumbnailAssetId &&
        !coverRemoved &&
        (await this.assetRepository.getLockedAssetIds([album.albumThumbnailAssetId]))?.has(album.albumThumbnailAssetId);
      if (coverRemoved || coverLocked) {
        await this.albumRepository.updateThumbnails([id]);
      }

      await this.eventRepository.emit('AlbumUpdate', {
        id,
        userIds: album.albumUsers.map(({ user }) => user.id),
        recipientIds: [],
      });
      await this.recordSpaceAssets(album, auth, SharedSpaceEventType.AssetsRemoved, removedIds);
      // FL-326 (spec §4.4): membership changed by hand stops a copy following; copies of this album follow
      await recordAlbumEdit(
        { partnerOrigin: this.partnerOriginRepository, job: this.jobRepository },
        [id],
        [AlbumOriginField.Membership],
      );
    }

    return response;
  }

  /** Source ownership is revalidated after acquiring the ordinary membership fence. */
  private async requireSourceLink(tx: Kysely<DB>, auth: AuthDto, albumId: string, linkId: string) {
    const link = await this.albumSourceRepository.get(tx, auth.user.id, linkId);
    if (!link || link.albumName === null || link.albumId !== albumId) {
      throw new NotFoundException('Album source link not found');
    }
  }

  /**
   * Taking items out of a smart album by hand is a decision later evaluation keeps (FL-60): a rule's
   * match is rejected (and what the rule added besides the album is taken back), and a built-in smart
   * album excludes the item.
   */
  async recordSmartAlbumRemovals(albumId: string, assetIds: string[], actorId: string, isOwner: boolean) {
    if (assetIds.length === 0) {
      return;
    }
    const outcome = await this.classificationRepository.recordAlbumRemovals(albumId, assetIds, actorId);
    for (const assetId of outcome.untagged) {
      await this.eventRepository.emit('AssetUntag', { assetId });
    }
    if (isOwner) {
      await this.smartAlbumRepository.excludeFromAlbum(albumId, assetIds);
    }
  }

  async addUsers(auth: AuthDto, id: string, { albumUsers, includeSubAlbums }: AddUsersDto): Promise<AlbumResponseDto> {
    await this.requireAccess({ auth, permission: Permission.AlbumShare, ids: [id] });

    const album = await this.findOrFail(id, auth, { withAssets: false });
    // Membership of a shared space belongs to its owner: an editor contributes
    // photos but never decides who is in the space. And a space is only entered
    // by accepting an invitation, so nobody is added to one here.
    const space = isSharedSpace(album);
    if (space) {
      requireSpaceOwner(album, auth.user.id);
    }

    for (const { userId, role } of albumUsers) {
      if (role === AlbumUserRole.Owner) {
        throw new BadRequestException('Cannot add another owner');
      }
      // The DTO leaves the role off for "share with edit rights", the album default.
      const invitedRole = role ?? AlbumUserRole.Editor;
      if (space) {
        requireInvitableRole(invitedRole);
      }

      const exists = album.albumUsers.some(({ user: { id } }) => id === userId);
      if (!exists) {
        const user = await this.userRepository.get(userId, {});
        if (!user) {
          this.logger.debug('Adding user to album failed: user not found');
          throw new BadRequestException('Invalid user');
        }
      }

      // FL-777: one locked write, so group reconciliation never interleaves; group-given access becomes direct
      const { result, subAlbums } = await this.albumUserRepository.shareDirectly({
        albumId: id,
        userId,
        role: invitedRole,
        invitedById: auth.user.id,
        space,
        includeSubAlbums,
      });
      await this.announceSubAlbumAccess(auth, subAlbums);
      if (result === 'changed') {
        // a group-given role the owner has now set directly: an open album page follows without a reload
        this.sendAccessChange(album, userId, invitedRole);
      } else if (result === 'added') {
        await this.eventRepository.emit('AlbumInvite', { id, userId, senderName: auth.user.name });
      }
    }

    const updatedAlbum = await this.findOrFail(id, auth, { withAssets: true });
    const [mappedAlbum] = await this.hideNsfwAlbumThumbnails(auth, [updatedAlbum]);
    return mapAlbum(mappedAlbum);
  }

  async removeUser(auth: AuthDto, id: string, userId: string | 'me'): Promise<void> {
    if (userId === 'me') {
      userId = auth.user.id;
    }

    // Anyone can leave; removing somebody else needs share rights, checked before the answer can say
    // anything about who is in an album the caller has no access to.
    if (auth.user.id !== userId) {
      await this.requireAccess({ auth, permission: Permission.AlbumShare, ids: [id] });
    }

    const album = await this.findOrFail(id, auth, { withAssets: false });
    const space = isSharedSpace(album);

    const exists = album.albumUsers.find(({ user: { id } }) => id === userId);
    if (!exists) {
      // Someone who was invited to a shared space and never joined is withdrawn
      // through DELETE /shared-spaces/{id}/invitations/{userId}, not here.
      throw new BadRequestException('Album not shared with user');
    }

    if (
      exists.role === AlbumUserRole.Owner &&
      album.albumUsers.filter(({ role }) => role === AlbumUserRole.Owner).length === 1
    ) {
      throw new BadRequestException('Cannot remove the last album owner');
    }

    // In a shared space, removing somebody else is its owner's alone.
    if (auth.user.id !== userId && space) {
      requireSpaceOwner(album, auth.user.id);
    }

    const subAlbums = await this.albumUserRepository.delete({ albumId: id, userId });
    await this.announceSubAlbumAccess(auth, subAlbums);
    // FL-1767: a link to the album that a former member made stops working with their membership
    for (const link of await this.sharedLinkRepository.getAll({ userId, albumId: id })) {
      await this.sharedLinkRepository.remove(link.id);
    }
    this.sendAccessChange(album, userId, null);
    // FL-90: Studio work this member was doing through the album or space stops now.
    await this.eventRepository.emit('AlbumUserRemove', { albumId: id, userId, removedById: auth.user.id });

    if (space) {
      // The feed says who left on their own and who was taken out (FL-55).
      await this.albumUserRepository.createSpaceEvent({
        albumId: id,
        actorId: auth.user.id,
        type: auth.user.id === userId ? SharedSpaceEventType.MemberLeft : SharedSpaceEventType.MemberRemoved,
        targetUserId: userId,
      });
    }
  }

  /**
   * Tell open pages at once that somebody's access to an album changed (FL-53): the person
   * concerned, so a downgraded or removed member loses controls and open dialogs without a reload,
   * and everyone else still in the album, so their member lists follow.
   */
  sendAccessChange(
    album: { id: string; albumUsers: { user: { id: string } }[] },
    userId: string,
    role: AlbumUserRole | null,
  ) {
    const recipients = new Set([userId, ...album.albumUsers.map(({ user }) => user.id)]);
    for (const recipient of recipients) {
      this.websocketRepository.clientSend('AlbumUserUpdateV1', recipient, { albumId: album.id, userId, role });
    }
  }

  async updateUser(auth: AuthDto, id: string, userId: string, dto: UpdateAlbumUserDto): Promise<void> {
    await this.requireAccess({ auth, permission: Permission.AlbumShare, ids: [id] });

    const album = await this.findOrFail(id, auth, { withAssets: false });

    if (album.albumUsers.some(({ role, user }) => role === AlbumUserRole.Owner && user.id === userId)) {
      throw new BadRequestException('User is owner');
    }

    // Ownership only changes hands through `AlbumActionsService.transfer`, which applies its rules.
    if (dto.role === AlbumUserRole.Owner) {
      throw new BadRequestException('Cannot add another owner');
    }

    const space = isSharedSpace(album);
    if (space) {
      // Roles in a shared space are the owner's to set, and `owner` is not one
      // of them: a space has exactly one owner, the person who made it.
      requireSpaceOwner(album, auth.user.id);
      requireInvitableRole(dto.role);

      const invite = await this.albumUserRepository.getInvite({ albumId: id, userId });
      if (invite) {
        // The person has not joined yet, so the offer changes rather than a role.
        await this.albumUserRepository.createInvite({
          albumId: id,
          userId,
          role: dto.role,
          invitedById: invite.invitedById ?? auth.user.id,
        });
        return;
      }
    }

    const member = album.albumUsers.find(({ user }) => user.id === userId);
    if (!member) {
      throw new BadRequestException('Album not shared with user');
    }

    const subAlbums = await this.albumUserRepository.update(
      { albumId: id, userId },
      { role: dto.role, includeSubAlbums: space ? undefined : dto.includeSubAlbums },
    );
    await this.announceSubAlbumAccess(auth, subAlbums);
    this.sendAccessChange(album, userId, dto.role);
    if (dto.includeSubAlbums !== undefined && member.role === dto.role) {
      return; // only the reach of the share changed, not the role
    }
    // FL-228: the member's access changed
    await this.eventRepository.emit('PushNotify', {
      type: PushEventType.AccessChanged,
      userIds: [userId],
      title: 'Access changed',
      body: `Your role in ${album.albumName} is now ${dto.role}`,
      systemTemplate: { version: 1, key: `album-role-${dto.role}`, args: { albumName: album.albumName } },
      data: { albumId: id, change: 'role', role: dto.role },
    });

    if (space) {
      // Only a member's actual role change is news; a changed offer to somebody
      // who has not joined stays between the owner and the invitee.
      await this.albumUserRepository.createSpaceEvent({
        albumId: id,
        actorId: auth.user.id,
        type: SharedSpaceEventType.MemberRoleChanged,
        targetUserId: userId,
        subject: dto.role,
      });
    }
  }

  /**
   * Photos added to or removed from a shared space are entries in its activity
   * feed (FL-55). Ids only, recorded for every item whatever its visibility —
   * this is the backend's record of what happened, never a read of the asset,
   * so it needs no elevated session. Each member's view of it is filtered when
   * the feed is read.
   */
  /**
   * FL-137: what of these new album items other members can see. Locked media never reaches anyone but
   * its owner, nor does an item matching its owner's Locked rules (FL-446), so an addition of such items
   * only must not tell members that anything changed.
   */
  async shownToMembers(assetIds: string[]): Promise<string[]> {
    const [locked, ruleHidden] = await Promise.all([
      this.assetRepository.getLockedAssetIds(assetIds),
      this.assetRepository.getHiddenContentAssetIds(assetIds, everyOwnersRules),
    ]);
    return assetIds.filter((assetId) => !locked.has(assetId) && !ruleHidden.has(assetId));
  }

  /**
   * The album refresh and "album updated" notification for an addition. When members can see nothing
   * of it, only the actor's own sessions refresh and nobody is notified.
   */
  albumUpdateEvent(
    album: { id: string; albumUsers: Array<{ user: { id: string } }> },
    auth: AuthDto,
    visibleToMembers: boolean,
  ) {
    if (!visibleToMembers) {
      return { id: album.id, userIds: [auth.user.id], recipientIds: [] };
    }
    const userIds = album.albumUsers.map(({ user }) => user.id);
    const recipientIds = userIds.filter((userId) => userId !== auth.user.id);
    return { id: album.id, userIds, recipientIds, senderName: auth.user.name };
  }

  async recordSpaceAssets(
    album: MapAlbumDto,
    auth: AuthDto,
    type: SharedSpaceEventType.AssetsAdded | SharedSpaceEventType.AssetsRemoved,
    assetIds: string[],
  ) {
    if (!isSharedSpace(album) || assetIds.length === 0) {
      return;
    }

    await this.albumUserRepository.createSpaceEvent({ albumId: album.id, actorId: auth.user.id, type, assetIds });
  }

  /**
   * What this viewer may see of an album: the hidden-content filter, and — in an elevated session —
   * their own Locked media (`lockedOwnerId`). Locked media of other people never shows, nor does
   * another member's item that matches its owner's Locked rules (FL-446: partners only).
   */
  private nsfwOptions(auth: AuthDto, suppressedOnly?: boolean): AlbumReadOptions {
    return {
      ...(suppressedOnly ? getPrivacyQueryOptions(auth, true) : getHiddenContentQueryOptions(auth)),
      ...getLockedVisibilityOptions(auth),
      ...getOthersRulesQueryOptions(auth),
    };
  }

  /**
   * Album covers are never Locked photos (owner decision, September 22, 2026, FL-53). Refuses a cover
   * that is the caller's own Locked photo with an error that says so. Anyone else's asset gets only the
   * generic error, so the answer never reveals whether another person's photo is Locked.
   */
  /**
   * True when the elevated album owner is picking one of their own Locked photos in `album` (or a
   * nested album) and strictly more than 80% of the album's items are Locked.
   */
  private async isAllowedLockedCover(
    auth: AuthDto,
    album: { id: string; albumUsers?: { role: AlbumUserRole; user: { id: string } }[] },
    assetId: string,
  ): Promise<boolean> {
    const ownerId = album.albumUsers?.find(({ role }) => role === AlbumUserRole.Owner)?.user.id;
    if (auth.sharedLink || getLockedOwnerId(auth) !== auth.user.id || ownerId !== auth.user.id) {
      return false;
    }
    const asset = await this.assetRepository.getById(assetId);
    if (!asset || asset.deletedAt || asset.ownerId !== auth.user.id || !isLockedRow(asset)) {
      return false;
    }
    let inSubtree = (await this.albumRepository.getAssetIds(album.id, [assetId])).has(assetId);
    if (!inSubtree) {
      for (const descendantId of await this.albumRepository.getDescendantIds(album.id)) {
        if ((await this.albumRepository.getAssetIds(descendantId, [assetId])).has(assetId)) {
          inSubtree = true;
          break;
        }
      }
    }
    if (!inSubtree) {
      return false;
    }
    return this.albumRepository.allowsLockedCover(album.id);
  }

  /** True when `assetId` is in an album nested anywhere under `albumId` and is not Locked (a cover is seen by every member). */
  private async isNestedCover(albumId: string, assetId: string): Promise<boolean> {
    // ponytail: one query per nested album; batch it if collections grow to hundreds of albums.
    for (const descendantId of await this.albumRepository.getDescendantIds(albumId)) {
      if ((await this.albumRepository.getAssetIds(descendantId, [assetId])).has(assetId)) {
        const asset = await this.assetRepository.getById(assetId);
        return !!asset && !asset.deletedAt && !isLockedRow(asset);
      }
    }
    return false;
  }

  private async requireNotOwnLockedCover(auth: AuthDto, assetId: string): Promise<void> {
    const asset = await this.assetRepository.getById(assetId);
    if (asset && asset.ownerId === auth.user.id && isLockedRow(asset)) {
      throw new BadRequestException('A Locked photo cannot be an album cover');
    }
  }

  /**
   * Picks the best cover candidate from `assetIds` using the unified weighted picker (favorites,
   * 4-5 star ratings, Best Photos >= 0.9 overriding newest only when present).
   */
  async firstCoverCandidate(
    auth: AuthDto,
    assetIds: string[],
    options: { ownerId?: string; shared?: boolean } = {},
  ): Promise<string | undefined> {
    if (assetIds.length === 0) {
      return undefined;
    }

    return this.albumRepository.getFirstCoverCandidate(assetIds, {
      ownerId: options.ownerId ?? auth.user.id,
      shared: options.shared,
    });
  }

  private async hideNsfwAlbumThumbnails<T extends MapAlbumDto>(
    auth: AuthDto,
    albums: T[],
    options = this.nsfwOptions(auth),
    albumMetadata: Record<string, AlbumAssetCount | undefined> = {},
  ): Promise<T[]> {
    if (options.onlyHiddenContent) {
      return albums.map((album) => ({
        ...album,
        albumThumbnailAssetId: albumMetadata[album.id]?.thumbnailAssetId ?? null,
      }));
    }

    const thumbnailIds = albums.flatMap(({ albumThumbnailAssetId }) =>
      albumThumbnailAssetId ? [albumThumbnailAssetId] : [],
    );
    if (thumbnailIds.length === 0) {
      return albums;
    }

    const isOwnerOf = (album: T) => {
      const ownerId = album.albumUsers?.find(({ role }) => role === AlbumUserRole.Owner)?.user.id;
      return !auth.sharedLink && (ownerId === undefined || ownerId === auth.user.id);
    };
    const elevatedOwnerId = getLockedOwnerId(auth);

    const lockedOwners = (await this.assetRepository.getLockedAssetOwners(thumbnailIds)) ?? new Map<string, string>();

    const checkOwnerHidden =
      !!options.excludeNsfw ||
      !!options.hiddenContent ||
      !!options.onlyHiddenContent ||
      options.othersRulesViewerId !== undefined;
    const ownerThumbIds = albums.flatMap((album) =>
      album.albumThumbnailAssetId && isOwnerOf(album) ? [album.albumThumbnailAssetId] : [],
    );
    const sharedThumbIds = albums.flatMap((album) =>
      album.albumThumbnailAssetId && !isOwnerOf(album) ? [album.albumThumbnailAssetId] : [],
    );

    const [ownerHiddenIds, sharedHiddenIds] = await Promise.all([
      checkOwnerHidden && ownerThumbIds.length > 0
        ? this.assetRepository.getHiddenContentAssetIds(ownerThumbIds, options).then((set) => set ?? new Set<string>())
        : Promise.resolve(new Set<string>()),
      sharedThumbIds.length > 0
        ? this.assetRepository
            .getHiddenContentAssetIds(sharedThumbIds, {
              ...options,
              excludeNsfw: true,
              ...everyOwnersRules,
            })
            .then((set) => set ?? new Set<string>())
        : Promise.resolve(new Set<string>()),
    ]);

    const needsSubstituteIds: string[] = [];
    for (const album of albums) {
      const coverId = album.albumThumbnailAssetId;
      if (!coverId || isOwnerOf(album)) {
        continue;
      }
      if (lockedOwners.has(coverId) || sharedHiddenIds.has(coverId)) {
        needsSubstituteIds.push(album.id);
      }
    }

    const substitutes =
      needsSubstituteIds.length > 0
        ? ((await this.albumRepository.getSharedViewerCoverSubstitutes(
            needsSubstituteIds,
            { viewerUserId: auth.user.id },
            options,
          )) ?? new Map())
        : new Map<string, string | null>();

    return albums.map((album) => {
      const coverId = album.albumThumbnailAssetId;
      if (!coverId) {
        return album;
      }
      if (isOwnerOf(album)) {
        const lockedOwner = lockedOwners.get(coverId);
        if (lockedOwner !== undefined) {
          return elevatedOwnerId === auth.user.id && lockedOwner === auth.user.id
            ? album
            : { ...album, albumThumbnailAssetId: null };
        }
        return ownerHiddenIds.has(coverId) ? { ...album, albumThumbnailAssetId: null } : album;
      }
      if (lockedOwners.has(coverId) || sharedHiddenIds.has(coverId)) {
        return { ...album, albumThumbnailAssetId: substitutes.get(album.id) ?? null };
      }
      return album;
    });
  }

  private async filterFolderChildCovers<T extends { albumId: string; coverAssetId: string | null }>(
    auth: AuthDto,
    children: T[],
    isOwner: boolean,
  ): Promise<T[]> {
    const coverIds = children.map(({ coverAssetId }) => coverAssetId).filter((id): id is string => !!id);
    if (coverIds.length === 0) {
      return children;
    }
    const lockedOwners = (await this.assetRepository.getLockedAssetOwners(coverIds)) ?? new Map<string, string>();
    const options = this.nsfwOptions(auth);
    if (isOwner) {
      const elevatedOwnerId = getLockedOwnerId(auth);
      const checkHidden =
        !!options.excludeNsfw ||
        !!options.hiddenContent ||
        !!options.onlyHiddenContent ||
        options.othersRulesViewerId !== undefined;
      const hiddenIds = checkHidden
        ? ((await this.assetRepository.getHiddenContentAssetIds(coverIds, options)) ?? new Set<string>())
        : new Set<string>();
      return children.map((child) => {
        const coverId = child.coverAssetId;
        if (!coverId) {
          return child;
        }
        const lockedOwner = lockedOwners.get(coverId);
        if (lockedOwner !== undefined) {
          return elevatedOwnerId === auth.user.id && lockedOwner === auth.user.id
            ? child
            : { ...child, coverAssetId: null };
        }
        return hiddenIds.has(coverId) ? { ...child, coverAssetId: null } : child;
      });
    }
    const sharedHiddenIds =
      (await this.assetRepository.getHiddenContentAssetIds(coverIds, {
        ...options,
        excludeNsfw: true,
        ...everyOwnersRules,
      })) ?? new Set<string>();
    const needsSubstituteIds = children
      .filter(
        (child) =>
          !!child.coverAssetId && (lockedOwners.has(child.coverAssetId) || sharedHiddenIds.has(child.coverAssetId)),
      )
      .map((child) => child.albumId);
    const substitutes =
      needsSubstituteIds.length > 0
        ? ((await this.albumRepository.getSharedViewerCoverSubstitutes(
            needsSubstituteIds,
            { viewerUserId: auth.user.id },
            options,
          )) ?? new Map())
        : new Map<string, string | null>();
    return children.map((child) => {
      const coverId = child.coverAssetId;
      if (!coverId || (!lockedOwners.has(coverId) && !sharedHiddenIds.has(coverId))) {
        return child;
      }
      return { ...child, coverAssetId: substitutes.get(child.albumId) ?? null };
    });
  }

  async findOrFail(id: string, auth: AuthDto, options: AlbumInfoOptions) {
    // The caller's explicit options win, so a read can leave the viewer's Locked media out on purpose.
    const album = await this.albumRepository.getById(id, { ...this.nsfwOptions(auth), ...options }, auth.user.id);
    if (!album) {
      throw new BadRequestException('Album not found');
    }
    return album;
  }
}
