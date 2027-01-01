import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Inject,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { chunk } from 'lodash-es';
import type { Kysely } from 'kysely';
import type { AuthDto } from 'src/dtos/auth.dto.js';
import type { AlbumSummary } from 'src/repositories/album-summary.repository.js';
import type { AlbumAssetCount, AlbumInfoOptions, AlbumReadOptions } from 'src/repositories/album.repository.js';
import type { ArgOf } from 'src/repositories/event.repository.js';
import type { AlbumMapMarkerSearchOptions } from 'src/repositories/map.repository.js';
import type { DB } from 'src/schema/index.js';
import { ALBUM_ICON_GROUPS, ALBUM_ICON_NAMES, MDI_ICON_CATALOGUE_VERSION } from 'src/constants/album-icons.js';
import { OnEvent } from 'src/decorators.js';
import {
  ALBUM_FOLDER_SECTION_ITEMS,
  AddUsersDto,
  AlbumCover,
  AlbumDescendantCountResponseDto,
  AlbumFoldersResponseDto,
  AlbumFoldersUndoDto,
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
  BOARDS_COVER_PICTURES,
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
import { AlbumOriginField, AssetOriginField } from 'src/repositories/partner-origin.repository.js';
import { mapTextCard } from 'src/services/album-order.service.js';
import { BaseService } from 'src/services/base.service.js';
import { LockedEncryptionService } from 'src/services/locked-encryption.service.js';
import {
  endSpaceMemberSync,
  getAlbumEditFields,
  getSpaceSyncMembers,
  onAlbumAssetsRemoved,
  propagateAlbumFields,
  queueAlbumCopies,
  queueSharedSpaceCopiesForAlbumAssets,
  recordAlbumEdit,
  recordAssetEdit,
  stopRemovedSpaceContentFollowing,
  stopSharedSpaceSync,
} from 'src/services/partner-copy.service.js';
import { SPACE_CONTENT_OPTIONS } from 'src/services/shared-space.service.js';
import {
  type AlbumFolderChoices,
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
  type AlbumTreeOf,
  albumOrderGroup,
  buildAlbumHierarchy,
  buildAlbumTree,
  flattenAlbumHierarchy,
  orderAlbumTree,
} from 'src/utils/album-tree.js';
import { albumViewerKey } from 'src/utils/album-viewer-key.js';
import { addAssets as addAssetsBulk, removeAssets as removeAssetsBulk } from 'src/utils/asset.util.js';
import { boardsCovers } from 'src/utils/boards-library.js';
import { sharedViewerCoverScope } from 'src/utils/cover-references.js';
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
import { getPreferences as readUserPreferences } from 'src/utils/preferences.js';
import { isSharedSpace, requireInvitableRole, requireSpaceOwner, spaceOwnerId } from 'src/utils/shared-space.js';
import { readSpacesLinkedContent } from 'src/utils/space-content.js';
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
  @Inject(LockedEncryptionService)
  private lockedEncryption?: LockedEncryptionService;

  private static isSharedCollection(album: {
    kind?: unknown;
    albumUsers?: unknown[];
    sharedLinks?: unknown[];
  }): boolean {
    return (
      asAlbumKind(album.kind as AlbumKind | undefined) === AlbumKind.Space ||
      (album.albumUsers?.length ?? 0) > 1 ||
      (album.sharedLinks?.length ?? 0) > 0
    );
  }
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

  /** In-flight `loadDirectory` calls keyed by viewer and scope so concurrent tree/hierarchy reads share one query set. */
  private readonly directoryInFlight = new Map<
    string,
    Promise<{
      tree: AlbumTreeResponseDto;
      positions: Map<string, number>;
      snapshot?: { snapshot: string; takenAt: number };
    }>
  >();

  /** In-flight `get` calls keyed by viewer, album, and privacy variant so duplicate concurrent navigation reads share one query set. */
  private readonly getInFlight = new Map<string, Promise<AlbumResponseDto>>();

  /**
   * FL-1297: the numbers an album list shows, read from the stored summaries of this viewer variant
   * (`albumViewerKey`), so listing never aggregates. An album with no row yet is reported as pending
   * and counted by the refresh this starts.
   */
  private async readStoredMetadata(
    albumIds: string[],
    options: AlbumReadOptions,
    { deferRefresh = false }: { deferRefresh?: boolean } = {},
  ) {
    const viewerKey = albumViewerKey(options);
    const rows = await this.albumSummaryRepository.getByIds(viewerKey, albumIds);
    const stored = new Map(rows.map((row) => [row.albumId, row]));
    const startRefresh = () => this.refreshSummariesInBackground(viewerKey, albumIds, options, stored);
    if (!deferRefresh) {
      startRefresh();
    }
    const metadata: Record<string, AlbumAssetCount> = {};
    for (const row of rows) {
      metadata[row.albumId] = row as AlbumAssetCount;
    }
    return { metadata, pending: new Set(albumIds.filter((id) => !stored.has(id))), startRefresh };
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
    const scopeFilter = { libraryScope: LibraryScope.Personal as LibraryScope.Personal };
    return this.albumRepository.getStatistics(auth.user.id, scopeFilter);
  }

  /** The add-to-album picker's Recent group. Counts only items this session may see. */
  async getRecentlyAdded(auth: AuthDto, dto: AlbumViewDto = {}): Promise<AlbumRecentlyAddedResponseDto> {
    const libraryScope = dto.libraryScope ?? LibraryScope.Personal;
    // FL-780 (TM-5): a connected app is never told a Locked album exists
    const locked = auth.oauthApp ? { excludeLocked: true } : {};
    // FL-1814: nor does "Used lately" offer a Locked album to a session that has not entered the PIN.
    const usedAlbumIds = await this.albumRepository.getRecentlyUsedIds(auth.user.id, {
      libraryScope,
      ...(auth.oauthApp || !auth.session?.hasElevatedPermission ? { excludeLocked: true } : {}),
    });
    // The stand-in ranks every item of every album, which is slow in a large library: only when it is needed.
    const albumIds =
      usedAlbumIds.length > 0
        ? []
        : await this.albumRepository.getRecentlyAddedIds(auth.user.id, {
            ...this.nsfwOptions(auth),
            libraryScope,
            ...locked,
          });
    return { albumIds, usedAlbumIds };
  }

  async getAll(auth: AuthDto, query: GetAlbumsDto, options?: { excludeLocked?: boolean }): Promise<AlbumResponseDto[]> {
    const { assetId, suppressedOnly, ...filters } = query;
    if (auth.desktopOfflineGrant && assetId) {
      throw new ForbiddenException('Offline grants cannot query albums by asset');
    }
    const viewerId = auth.user.id;
    const readOpts = this.nsfwOptions(auth, suppressedOnly);

    const hiddenIds = new Set(await this.smartAlbumRepository.getHiddenAlbumIds(viewerId));
    if (!assetId) {
      for (const partnerAlbumId of await this.hiddenPartnerAlbumIds(viewerId)) {
        hiddenIds.add(partnerAlbumId);
      }
    }

    let rows: MapAlbumDto[] = assetId
      ? await this.albumRepository.getByAssetId(viewerId, assetId, readOpts)
      : await this.albumRepository.getAll(viewerId, {
          libraryScope: LibraryScope.Personal,
          ...filters,
          ...options,
          ...(auth.oauthApp ? { excludeLocked: true } : {}),
          ...(auth.desktopOfflineGrant
            ? {
                isOwned: true,
                excludeLocked: true,
                kind: AlbumKind.Album,
                sharedOnly: false,
              }
            : {}),
          ...(hiddenIds.size > 0 ? { excludeIds: [...hiddenIds] } : {}),
        });

    if (hiddenIds.size > 0) {
      rows = rows.filter((row) => !hiddenIds.has(row.id));
    }
    if (auth.oauthApp) {
      rows = rows.filter((row) => !row.isLocked);
    }
    if (auth.desktopOfflineGrant) {
      rows = rows.filter((row) => !row.isLocked && row.kind === AlbumKind.Album);
    }

    const rowIds = rows.map((row) => row.id);
    const originMap = await this.partnerOriginRepository.getOriginLabels('album', rowIds, viewerId);
    if (rows.length === 0) {
      return [];
    }

    const folderSourceMap = await this.folderSources(auth, rowIds);
    let countsById: Record<string, AlbumAssetCount> = {};
    let pendingStats = new Set<string>();

    if (readOpts.onlyHiddenContent) {
      const freshCounts = await this.albumRepository.getMetadataForIds(rowIds, readOpts);
      for (const entry of freshCounts) {
        countsById[entry.albumId] = entry;
      }
    } else {
      const stored = await this.readStoredMetadata(rowIds, readOpts);
      countsById = stored.metadata;
      pendingStats = stored.pending;
    }

    const sanitizedRows = await this.hideNsfwAlbumThumbnails(auth, rows, readOpts, countsById);
    const readableParentIds = await this.readableParents(auth, sanitizedRows);

    const mappedItems = sanitizedRows.map((row) => {
      const base = this.withReadableParent(this.toListItem(row, countsById, pendingStats), readableParentIds);
      const origin = originMap.get(row.id);
      return {
        ...base,
        ...(origin ? { origin } : {}),
        ...folderSourceMap.get(row.id),
      };
    });

    return this.withSupporters(auth, mappedItems);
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
        albums: await this.withBoardsCovers(
          await this.enrichDirectoryAlbums(auth, albums, privacyOptions, hiddenPartnerAlbums),
          dto,
          auth.hiddenContent,
        ),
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
    const [stored, smartBackedIds, ruleAlbumIds, rules, recovered, bookmarkCounts, origins, folderSources, spaces] =
      await Promise.all([
        this.readStoredMetadata(ids, privacyOptions, { deferRefresh: true }),
        this.smartAlbumRepository.getSmartBackedAlbumKinds(ids),
        this.classificationRepository.getRuleAlbumIds(ids),
        this.classificationRepository.getRules(auth.user.id),
        this.recoveredAlbumIds(),
        this.albumRepository.getBookmarkCounts(auth, ids),
        this.partnerOriginRepository.getOriginLabels('album', ids, auth.user.id),
        this.folderSources(auth, ids),
        this.spaceContents(albums),
      ]);
    const ruleByAlbum = new Map(rules.map((rule) => [rule.albumId, rule.id]));
    const { metadata: albumMetadata, pending, startRefresh } = stored;
    const safeAlbums = await this.hideNsfwAlbumThumbnails(auth, albums, privacyOptions, albumMetadata);

    const readable = await this.readableParents(auth, safeAlbums);
    // Start background summary recomputation after foreground directory queries finish so it does not contend with them.
    startRefresh();
    // A parent the directory doesn't list can't be named by its children.
    for (const id of hiddenPartnerAlbums) {
      readable.delete(id);
    }

    return safeAlbums.map((album) => ({
      ...this.withReadableParent(
        this.toListItem(this.withSpaceCover(album, spaces.get(album.id)?.cover), albumMetadata, pending),
        readable,
      ),
      bookmarkCount: bookmarkCounts.get(album.id) ?? 0,
      isSmart: smartBackedIds.has(album.id) || ruleAlbumIds.has(album.id),
      smartRuleId: ruleByAlbum.get(album.id) ?? null,
      smartKind: builtInKind(smartBackedIds.get(album.id)),
      ...(recovered.has(album.id) && { recovered: true }),
      ...(origins.has(album.id) && { origin: origins.get(album.id) }),
      ...folderSources.get(album.id),
      ...spaces.get(album.id)?.fields,
    }));
  }

  /**
   * FL-2257: a shared space's albums are linked into it, not added, so its own count leaves them out and
   * a space holding a full album looked empty. Each space's albums are counted as its Albums panel counts
   * them (GET /shared-spaces/{id}/albums), for every member alike.
   *
   * FL-2301: `cover` is the newest item of the first linked album that has one, read with the same rules
   * as the counts (no Locked, sensitive or hidden-by-its-owner media). The directory's tile shows it for a
   * space with no cover of its own; the album itself keeps saying it has none, so its cover settings stay.
   */
  private async spaceContents(
    albums: { id: string; kind: AlbumKind | string }[],
  ): Promise<Map<string, { fields: { spaceAlbumCount: number; spaceAlbumAssetCount: number }; cover: string | null }>> {
    const spaces = albums.filter((album) => isSharedSpace(album));
    if (spaces.length === 0) {
      return new Map();
    }
    const linkedBySpace = await readSpacesLinkedContent(
      this.albumUserRepository,
      spaces.map((album) => album.id),
      SPACE_CONTENT_OPTIONS,
    );
    return new Map(
      spaces.map((album) => {
        const linked = linkedBySpace.get(album.id) ?? { albumCount: 0, assetCount: 0, coverAssetId: null };
        return [
          album.id,
          {
            fields: { spaceAlbumCount: linked.albumCount, spaceAlbumAssetCount: linked.assetCount },
            cover: linked.coverAssetId,
          },
        ] as const;
      }),
    );
  }

  /** FL-2301: a shared space with no cover of its own shows one from the albums linked into it. */
  private withSpaceCover<T extends { albumThumbnailAssetId: string | null }>(album: T, cover?: string | null): T {
    return album.albumThumbnailAssetId || !cover ? album : { ...album, albumThumbnailAssetId: cover };
  }

  private async loadDirectory(
    auth: AuthDto,
    dto: AlbumViewDto & Pick<AlbumTreeQueryDto, 'sharedOnly'>,
  ): Promise<{ tree: AlbumTreeResponseDto; positions: Map<string, number> }> {
    const privacyOptions = this.nsfwOptions(auth);
    const scope = dto.libraryScope ?? LibraryScope.Personal;
    const key = `${auth.user.id}:${albumViewerKey(privacyOptions)}:${scope}:${Boolean(dto.sharedOnly)}`;
    const existing = this.directoryInFlight.get(key);
    if (existing) {
      const joined = await existing;
      if (joined.snapshot && (await this.assetRepository.timelineUnchangedSince(joined.snapshot)) !== undefined) {
        return { tree: joined.tree, positions: joined.positions };
      }
    }

    const load = (async () => {
      const snapshot = (await this.assetRepository.currentSnapshot().catch(() => {})) || undefined;
      const hiddenPartnerAlbums = await this.hiddenPartnerAlbumIds(auth.user.id);
      const albums: MapAlbumDto[] = await this.albumRepository.getAll(auth.user.id, {
        libraryScope: scope,
        ...(dto.sharedOnly && { sharedOnly: true }),
        ...(hiddenPartnerAlbums.length > 0 ? { excludeIds: hiddenPartnerAlbums } : {}),
      });
      if (albums.length === 0) {
        return { tree: buildAlbumTree([]), positions: new Map<string, number>(), snapshot };
      }

      // Every group comes back in the person's own custom order (FL-52); the client's "Custom order"
      // sort shows it as is, the other sorts re-sort it.
      const [items, positions] = await Promise.all([
        this.enrichDirectoryAlbums(auth, albums, privacyOptions, hiddenPartnerAlbums),
        this.albumRepository.getPositions(auth.user.id),
      ]);
      const tree = orderAlbumTree(
        buildAlbumTree(await this.withBoardsCovers(items, dto, auth.hiddenContent, positions)),
        positions,
      );
      return { tree, positions, snapshot };
    })();

    this.directoryInFlight.set(key, load);
    try {
      const { tree, positions } = await load;
      return { tree, positions };
    } finally {
      if (this.directoryInFlight.get(key) === load) {
        this.directoryInFlight.delete(key);
      }
    }
  }

  /** FL-2493: up to four pictures for each Boards collection's cover, all of them from one query. */
  private async withBoardsCovers(
    albums: AlbumResponseDto[],
    { libraryScope }: AlbumViewDto,
    viewer: AuthDto['hiddenContent'],
    positions = new Map<string, number>(),
  ): Promise<AlbumResponseDto[]> {
    if (libraryScope !== LibraryScope.Design) {
      return albums;
    }
    const pictures = await this.albumRepository.getNewestPictureIds(
      albums.map(({ id }) => id),
      BOARDS_COVER_PICTURES,
      viewer,
      albums.map(({ albumThumbnailAssetId }) => albumThumbnailAssetId),
    );
    const place = (id: string) => positions.get(id) ?? Number.MAX_SAFE_INTEGER;
    const ordered = albums.toSorted((left, right) => place(left.id) - place(right.id));
    const covers = boardsCovers(ordered, pictures, BOARDS_COVER_PICTURES);
    return albums.map((album) => ({ ...album, coverAssetIds: covers.get(album.id) ?? [] }));
  }

  /**
   * FL-1791: the directory for the library rail. The same albums, parents and order as
   * `getHierarchy`, read without members, shared links, covers, origins or folder sources.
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
    const [stored, smartBackedIds, ruleAlbumIds, rules, positions, bookmarkCounts, readable, hiddenIds] =
      await Promise.all([
        this.readStoredMetadata(ids, this.nsfwOptions(auth), { deferRefresh: true }),
        this.smartAlbumRepository.getSmartBackedAlbumKinds(ids),
        this.classificationRepository.getRuleAlbumIds(ids),
        this.classificationRepository.getRules(auth.user.id),
        this.albumRepository.getPositions(auth.user.id),
        this.albumRepository.getBookmarkCounts(auth, ids),
        this.readableParents(auth, rows),
        this.smartAlbumRepository.getHiddenAlbumIds(auth.user.id),
      ]);
    stored.startRefresh();
    // A parent the directory doesn't list can't be named by its children.
    for (const id of hiddenPartnerAlbums) {
      readable.delete(id);
    }
    const ruleByAlbum = new Map(rules.map((rule) => [rule.albumId, rule.id]));
    const items: AlbumRailItemDto[] = rows.map((row) => ({
      ...this.withReadableParent(row, readable),
      kind: asAlbumKind(row.kind),
      assetCount: stored.metadata[row.id]?.assetCount ?? 0,
      updatedAt: asDateTimeString(row.updatedAt),
      startDate: asDateTimeString(stored.metadata[row.id]?.startDate ?? undefined),
      endDate: asDateTimeString(stored.metadata[row.id]?.endDate ?? undefined),
      bookmarkCount: bookmarkCounts.get(row.id) ?? 0,
      isSmart: smartBackedIds.has(row.id) || ruleAlbumIds.has(row.id),
      smartRuleId: ruleByAlbum.get(row.id) ?? null,
      ...(hiddenIds.has(row.id) && { isHidden: true }),
      ...(stored.pending.has(row.id) && { statsPending: true }),
    }));
    const tree = orderAlbumTree(buildAlbumTree(items), positions);
    return { albums: flattenAlbumHierarchy(buildAlbumHierarchy(this.directoryItems(tree), positions).roots) };
  }

  /**
   * FL-1791: the numbers of some albums, so a list waiting on `statsPending` asks for those alone,
   * and their covers, so a picker drawn from the rail's list asks for the rows on screen alone.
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
    const options = this.nsfwOptions(auth);
    const [{ metadata, pending }, covers] = await Promise.all([
      this.readStoredMetadata(ids, options),
      this.albumRepository.getCovers(ids).then((rows) => this.hideNsfwAlbumThumbnails(auth, rows, options)),
    ]);
    const coverById = new Map(covers.map((album) => [album.id, album.albumThumbnailAssetId]));
    return {
      albums: ids.map((id) => ({
        id,
        albumThumbnailAssetId: coverById.get(id) ?? null,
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
    countsById: Record<string, AlbumAssetCount>,
    pendingIds: Set<string>,
  ): AlbumResponseDto {
    const stats = countsById[album.id];
    return {
      ...mapAlbum(album),
      startDate: asDateTimeString(stats?.startDate ?? undefined),
      endDate: asDateTimeString(stats?.endDate ?? undefined),
      assetCount: stats?.assetCount ?? 0,
      lastModifiedAssetTimestamp: asDateTimeString(stats?.lastModifiedAssetTimestamp ?? undefined),
      ...(pendingIds.has(album.id) ? { statsPending: true } : {}),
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

  async get(
    auth: AuthDto,
    id: string,
    dto: GetAlbumInfoDto = {},
    { fresh = false }: { fresh?: boolean } = {},
  ): Promise<AlbumResponseDto> {
    await this.requireAccess({ auth, permission: Permission.AlbumRead, ids: [id] });
    const readOpts = this.nsfwOptions(auth, dto.suppressedOnly);
    const key = `${auth.user.id}:${auth.sharedLink?.id ?? ''}:${id}:${albumViewerKey(readOpts)}:${Boolean(dto.suppressedOnly)}:${Boolean(auth.oauthApp)}:${Boolean(auth.desktopOfflineGrant)}`;
    const existing = fresh ? undefined : this.getInFlight.get(key);
    if (existing) {
      return existing;
    }

    const load = (async (): Promise<AlbumResponseDto> => {
      let record = await this.findOrFail(id, auth, { withAssets: false });
      if ((auth.oauthApp || auth.desktopOfflineGrant) && record.isLocked) {
        throw new BadRequestException('Album not found');
      }
      if (auth.desktopOfflineGrant && record.kind !== AlbumKind.Album) {
        throw new BadRequestException('Album not found');
      }

      const shared =
        (record.albumUsers && record.albumUsers.length > 1) || (record.sharedLinks && record.sharedLinks.length > 0);

      const [
        [stats],
        contributorCounts,
        coverFollowsNewestRaw,
        groups,
        textCards,
        smartState,
        originField,
        recoveredIds,
        folderSourceField,
        folderLink,
        spaceMap,
      ] = await Promise.all([
        this.albumRepository.getMetadataForIds([record.id], readOpts),
        shared ? this.albumRepository.getContributorCounts(record.id, readOpts) : Promise.resolve(undefined),
        this.albumRepository.isCoverFollowingNewest(record.id),
        auth.sharedLink ? Promise.resolve(undefined) : this.albumUserRepository.getAlbumGroups(record.id),
        record.isCustomOrder
          ? this.albumRepository.order.getTextCards(record.id).then((cards) => cards.map((card) => mapTextCard(card)))
          : Promise.resolve(undefined),
        this.smartStateOf(auth, record.id),
        this.originOf(auth, record.id),
        this.recoveredAlbumIds(),
        this.folderSourceOf(auth, record.id),
        auth.sharedLink ? Promise.resolve(null) : this.albumRepository.getFolderAlbumLink(record.id),
        auth.sharedLink ? Promise.resolve(undefined) : this.spaceContents([record]),
      ]);

      if (record.albumThumbnailAssetId === null && (stats?.assetCount ?? 0) > 0) {
        const updated = await this.albumRepository.updateThumbnails([record.id]);
        if (updated) {
          record = await this.findOrFail(id, auth, { withAssets: false });
        }
      }

      const [safeRecord] = await this.hideNsfwAlbumThumbnails(auth, [record], readOpts, { [record.id]: stats });
      const [readableParentIds, [withSupporters]] = await Promise.all([
        this.readableParents(auth, [safeRecord]),
        this.withSupporters(auth, [mapAlbum(safeRecord)]),
      ]);

      const memberPayload = auth.sharedLink
        ? {
            ...withSupporters,
            albumUsers: withSupporters.albumUsers.map((entry) => ({
              ...entry,
              user: { ...entry.user, email: '' },
            })),
          }
        : await this.withSubtreeMembers(withSupporters);

      const coverFollowsNewest = coverFollowsNewestRaw === true;
      const isRecovered = recoveredIds.has(record.id);
      const hasFolderLink = Boolean(folderLink);
      const space = spaceMap?.get(record.id);

      return {
        ...this.withReadableParent(memberPayload, readableParentIds),
        startDate: asDateTimeString(stats?.startDate ?? undefined),
        endDate: asDateTimeString(stats?.endDate ?? undefined),
        assetCount: stats?.assetCount ?? 0,
        lastModifiedAssetTimestamp: asDateTimeString(stats?.lastModifiedAssetTimestamp ?? undefined),
        contributorCounts,
        coverFollowsNewest,
        ...(groups !== undefined ? { groups } : {}),
        ...(textCards !== undefined ? { textCards } : {}),
        ...smartState,
        ...originField,
        ...(isRecovered ? { recovered: true } : {}),
        ...folderSourceField,
        ...(hasFolderLink ? { fromFolder: true } : {}),
        ...space?.fields,
      };
    })();

    this.getInFlight.set(key, load);
    try {
      return await load;
    } finally {
      if (this.getInFlight.get(key) === load) {
        this.getInFlight.delete(key);
      }
    }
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
    const undo: AlbumFoldersUndoDto = { choices: link.displayChoices };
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
        undo.library = { choices: link.libraryDisplay, subfolders: options.subfolders };
        const subfolders = Object.fromEntries(
          Object.entries(options.subfolders).filter(([name]) => !(name.toLowerCase() in subfolderRulesOf(saved))),
        );
        await this.libraryRepository.update(link.libraryId, {
          folderAlbumOptions: { ...options, subfolders: { ...subfolders, ...subfolderRulesOf(saved) } },
        });
      }
      await this.refreshLibraryFollowers(auth, link.libraryId, id, saved);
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
    return { ...(await this.getFolders(auth, id)), undo };
  }

  /**
   * FL-2485: puts back what a save of `updateFolders` replaced: the album's own choices, or having none, and after
   * `applyToLibrary` the library's choices and rules too. The same person, the same rights.
   */
  async undoFolders(auth: AuthDto, id: string, dto: AlbumFoldersUndoDto): Promise<AlbumFoldersResponseDto> {
    await this.requireAccess({ auth, permission: Permission.AlbumUpdate, ids: [id] });
    const link = await this.requireFolderAlbumLink(id);
    if (auth.sharedLink || link.libraryOwnerId !== auth.user.id) {
      throw new ForbiddenException("Only the library's owner chooses how its folders show");
    }
    if (dto.library) {
      await this.albumRepository.setLibraryFolderChoices(link.libraryId, dto.library.choices);
      const library = await this.libraryRepository.get(link.libraryId);
      if (library) {
        const options = resolveFolderAlbumOptions(library.folderAlbumOptions);
        await this.libraryRepository.update(link.libraryId, {
          folderAlbumOptions: { ...options, subfolders: dto.library.subfolders },
        });
      }
      await this.refreshLibraryFollowers(auth, link.libraryId, id, resolveAlbumFolderChoices(dto.library.choices));
    }
    await this.albumRepository.setFolderAlbumChoices(link.id, dto.choices);
    await this.jobRepository.queue({ name: JobName.LibraryFolderAlbumSync, data: { id: link.libraryId } });
    return this.getFolders(auth, id);
  }

  /** The other albums of a library that have no choice of their own show the library's new one. */
  private async refreshLibraryFollowers(
    auth: AuthDto,
    libraryId: string,
    exceptId: string,
    choices: AlbumFolderChoices,
  ) {
    for (const other of await this.albumRepository.getFolderAlbumsFollowingLibrary(libraryId)) {
      if (other.albumId !== exceptId) {
        await refreshAlbumFolderVersions(this.albumRepository, other.albumId, other.folderPath, choices);
        await this.eventRepository.emit('AlbumUpdate', {
          id: other.albumId,
          userIds: [auth.user.id],
          recipientIds: [],
        });
      }
    }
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
      isSmart: builtIn.has(albumId) || Boolean(rule),
      smartRuleId: rule && rule.ownerId === auth.user.id ? rule.id : null,
      smartKind: builtInKind(builtIn.get(albumId)),
    };
  }

  async getMapMarkers(auth: AuthDto, id: string, dto: AlbumMapMarkerDto = {}): Promise<MapMarkerResponseDto[]> {
    await this.requireAccess({ auth, permission: Permission.AlbumRead, ids: [id] });

    if (auth.sharedLink) {
      if (!auth.sharedLink.showExif) {
        return [];
      }
      return this.mapRepository.getAlbumMapMarkers(id, this.nsfwOptions(auth));
    }

    const { withPartners, withSharedAlbums: _ignored, ...restFilters } = dto;
    const searchOpts: AlbumMapMarkerSearchOptions = {
      ...restFilters,
      favoriteOwnerId: auth.user.id,
      ...(withPartners === false ? { onlyOwnerId: auth.user.id } : {}),
    };

    const rawMarkers = await this.mapRepository.getAlbumMapMarkers(id, {
      ...this.nsfwOptions(auth),
      ...searchOpts,
      withSpaceContent: true,
    });
    return this.localizeMarkerPlaces(auth, rawMarkers);
  }

  async create(auth: AuthDto, dto: CreateAlbumDto): Promise<AlbumResponseDto> {
    const requestedKind = dto.kind ?? AlbumKind.Album;
    if (
      auth.oauthApp &&
      ((dto.albumUsers?.length ?? 0) > 0 || requestedKind !== AlbumKind.Album || Boolean(dto.parentId))
    ) {
      throw new ForbiddenException('Connected apps can’t share, nest or make shared spaces');
    }

    const invitedMembers = (dto.albumUsers ?? []).filter((member) => member.userId !== auth.user.id);
    for (const member of invitedMembers) {
      const targetUser = await this.userRepository.get(member.userId, {});
      if (!targetUser) {
        this.logger.debug('Album creation failed: user not found');
        throw new BadRequestException('Invalid user');
      }
    }

    if (dto.parentId) {
      if (requestedKind === AlbumKind.Space) {
        throw new BadRequestException('Shared spaces stay at the top level');
      }
      await this.requireAccess({ auth, permission: Permission.AlbumUpdate, ids: [dto.parentId] });
      await this.requireParentAlbum(auth, dto.parentId);
    }

    const permittedAssets = await this.checkAccess({
      auth,
      permission: Permission.AssetShare,
      ids: dto.assetIds ?? [],
    });
    const initialAssetIds = [...permittedAssets];

    const isSpace = requestedKind === AlbumKind.Space;
    const isShared = invitedMembers.length > 0 || isSpace;
    const coverAssetId = await this.firstCoverCandidate(auth, initialAssetIds, {
      ownerId: auth.user.id,
      shared: isShared,
    });

    const metadata = await this.userRepository.getMetadata(auth.user.id);
    if (isSpace) {
      for (const member of invitedMembers) {
        requireInvitableRole(member.role);
      }
    }

    const ownerEntry = { userId: auth.user.id, role: AlbumUserRole.Owner };
    const initialUsers = isSpace ? [ownerEntry] : [ownerEntry, ...invitedMembers];

    const created = await this.albumRepository.create(
      {
        libraryScope: dto.libraryScope ?? LibraryScope.Personal,
        albumName: dto.albumName,
        description: dto.description,
        albumThumbnailAssetId: coverAssetId ?? null,
        order: readUserPreferences(metadata).albums.defaultAssetOrder,
        parentId: dto.parentId ?? null,
        icon: dto.icon ?? null,
        color: dto.color ?? null,
        kind: requestedKind,
      },
      initialAssetIds,
      initialUsers,
      auth.user.id,
    );

    for (const member of invitedMembers) {
      if (isSpace) {
        await this.albumUserRepository.createInvite({
          albumId: created.id,
          userId: member.userId,
          role: member.role,
          invitedById: auth.user.id,
        });
      }
      await this.eventRepository.emit('AlbumInvite', {
        id: created.id,
        userId: member.userId,
        senderId: auth.user.id,
        senderName: auth.user.name,
      });
    }

    if (dto.parentId && initialAssetIds.length > 0) {
      await this.albumRepository.updateThumbnails([dto.parentId]);
    }

    if (!isSpace) {
      await queueAlbumCopies({ partner: this.partnerRepository, job: this.jobRepository }, auth.user.id, created.id);
    }

    const [sanitized] = await this.hideNsfwAlbumThumbnails(auth, [created]);
    return mapAlbum(sanitized);
  }

  async update(auth: AuthDto, id: string, dto: UpdateAlbumDto): Promise<AlbumResponseDto> {
    await this.requireAccess({ auth, permission: Permission.AlbumUpdate, ids: [id] });

    const readOpts = this.nsfwOptions(auth);
    const existing = await this.findOrFail(id, auth, { withAssets: true, lockedOwnerId: undefined });
    const ownerUserId = spaceOwnerId(existing);

    if (dto.libraryScope !== undefined && ownerUserId !== auth.user.id) {
      throw new ForbiddenException('Only the album owner can change its library scope');
    }
    if (dto.isLocked !== undefined && ownerUserId !== auth.user.id) {
      throw new ForbiddenException('Only the album owner can lock or unlock it');
    }
    if (dto.isLocked === true && asAlbumKind(existing.kind) !== AlbumKind.Album) {
      throw new BadRequestException('Only albums can be locked');
    }
    if (dto.albumThumbnailAssetId && dto.coverFollowsNewest) {
      throw new BadRequestException('Pick a cover or follow the newest item, not both');
    }

    if (dto.albumThumbnailAssetId) {
      const candidateId = dto.albumThumbnailAssetId;
      const visibleIds = new Set(existing.assets?.map((item) => item.id));
      const directlyAllowed =
        visibleIds.has(candidateId) || (await this.isAllowedLockedCover(auth, existing, candidateId));
      if (!directlyAllowed) {
        await this.requireNotOwnLockedCover(auth, candidateId);
        if (!(await this.isNestedCover(existing.id, candidateId))) {
          throw new BadRequestException('Invalid album thumbnail');
        }
      }
    }

    if (dto.parentId !== undefined && dto.parentId !== existing.parentId) {
      await this.validateAndReparent(auth, existing, dto.parentId);
    }

    const nextFollowsNewest = dto.albumThumbnailAssetId ? false : dto.coverFollowsNewest;
    const changedFields = getAlbumEditFields(dto);

    const saved = await this.partnerOriginRepository.withOriginEdit('album', [existing.id], changedFields, async () => {
      if (nextFollowsNewest !== undefined) {
        await this.albumRepository.setCoverFollowsNewest(existing.id, nextFollowsNewest);
      }
      return this.albumRepository.update(
        existing.id,
        {
          id: existing.id,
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

    await recordAlbumEdit(
      { partnerOrigin: this.partnerOriginRepository, job: this.jobRepository },
      [existing.id],
      changedFields,
    );

    if (existing.isLocked && dto.isLocked === false) {
      // copies in shared spaces were held back while it was Locked, and those of the albums inside it with it
      await propagateAlbumFields(
        { partnerOrigin: this.partnerOriginRepository, job: this.jobRepository },
        [existing.id],
        Object.values(AlbumOriginField),
      );
    }

    if (dto.isCustomOrder) {
      await this.albumRepository.order.placeUnplaced(existing.id, dto.order ?? existing.order);
    }

    let finalCoverId = saved.albumThumbnailAssetId;
    if (dto.isLocked) {
      await this.lockAlbumItems({ albumId: existing.id });
      await this.albumRepository.updateThumbnails([existing.id]);
      const reloaded = await this.albumRepository.getById(existing.id, { withAssets: false }, auth.user.id);
      if (reloaded) {
        finalCoverId = reloaded.albumThumbnailAssetId;
      }
    }

    await this.eventRepository.emit('AlbumUpdate', {
      id: existing.id,
      userIds: existing.albumUsers.map((entry) => entry.user.id),
      recipientIds: [],
    });

    const [sanitized] = await this.hideNsfwAlbumThumbnails(
      auth,
      [{ ...saved, albumThumbnailAssetId: finalCoverId, assets: existing.assets }],
      readOpts,
    );

    const coverFollowsNewest =
      nextFollowsNewest ?? (await this.albumRepository.isCoverFollowingNewest(existing.id)) === true;

    return {
      ...mapAlbum(sanitized),
      coverFollowsNewest,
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
    return this.get(auth, id, {}, { fresh: true });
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

    const spaceIds = await this.partnerOriginRepository.getSyncedSpaceIdsForAlbum(album.id);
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
    await this.stopRemovedFollowing(spaceIds);
    await this.propagatePlaces([album.id]);
  }

  /** An album moved or deleted out of these spaces: copies of what they no longer hold stop following. */
  private async stopRemovedFollowing(spaceIds: string[]): Promise<void> {
    for (const spaceId of spaceIds) {
      await stopRemovedSpaceContentFollowing({ partnerOrigin: this.partnerOriginRepository }, spaceId);
    }
  }

  /** FL-2203: partners' copies of these albums move as they did. */
  private propagatePlaces(albumIds: string[]): Promise<void> {
    return propagateAlbumFields({ partnerOrigin: this.partnerOriginRepository, job: this.jobRepository }, albumIds, [
      AlbumOriginField.Parent,
    ]);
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
    const album = await this.findOrFail(id, auth, { withAssets: false });
    if (isSharedSpace(album)) {
      const [lockedOwners, syncedUsers] = await Promise.all([
        this.partnerOriginRepository.getSpaceLockedSyncUserIds(id),
        this.partnerOriginRepository.getSyncedSpaceUserIds(id),
      ]);
      const recipientIds = [...new Set([...album.albumUsers.map(({ user }) => user.id), ...syncedUsers])];
      await stopSharedSpaceSync({ partnerOrigin: this.partnerOriginRepository }, id);
      await this.partnerOriginRepository.deleteSpaceLockedSync(id);
      for (const ownerId of lockedOwners) {
        for (const recipientId of recipientIds) {
          if (ownerId !== recipientId) {
            await this.lockedEncryption?.onPartnershipEnded(ownerId, recipientId);
          }
        }
      }
    }

    const spaceIds = await this.partnerOriginRepository.getSyncedSpaceIdsForAlbum(id);
    const { access, childIds } = await this.albumRepository.deleteCollection(id);
    await this.announceSubAlbumAccess(auth, access);
    await this.stopRemovedFollowing(spaceIds);
    await this.propagatePlaces(childIds);
  }

  async addAssets(
    auth: AuthDto,
    id: string,
    dto: BulkIdsDto,
    sourceLinkId?: string,
    options: { automatic?: boolean } = {},
  ): Promise<BulkIdResponseDto[]> {
    await this.requireAccess({ auth, permission: Permission.AlbumAssetCreate, ids: [id] });
    const album = await this.findOrFail(id, auth, { withAssets: false });
    this.requireAppMayAddTo(auth, album);

    const { writeResults, clientResponse } = await this.partnerOriginRepository.withOriginEdit('album', [id], [], () =>
      this.albumRepository.withMembershipWrite([id], async (tx, bulk) => {
        if (sourceLinkId) {
          await this.requireSourceLink(tx, auth, id, sourceLinkId);
        }

        const previouslyRecorded = sourceLinkId
          ? await this.albumSourceRepository.getRecordedAssetIds(tx, id, dto.ids)
          : new Set<string>();

        let insertedIds: Set<string> | undefined;
        const guardedBulk = sourceLinkId
          ? {
              getAssetIds: bulk.getAssetIds.bind(bulk),
              removeAssetIds: bulk.removeAssetIds.bind(bulk),
              addAssetIds: async (albumId: string, assetIds: string[]) => {
                const rows = await bulk.addAssetIdsReturning(albumId, assetIds);
                insertedIds = new Set(rows.map((row) => row.assetId));
              },
            }
          : bulk;

        const attempted = await addAssetsBulk(
          auth,
          { access: this.accessRepository, bulk: guardedBulk },
          { parentId: id, assetIds: dto.ids, permission: Permission.AssetShare },
        );

        const normalized = attempted.map((entry) =>
          entry.success && insertedIds && !insertedIds.has(entry.id)
            ? { id: entry.id, success: false, error: BulkIdErrorReason.DUPLICATE }
            : entry,
        );

        const alreadyOwnedBySync = normalized.filter(
          (entry) => !entry.success && entry.error === BulkIdErrorReason.DUPLICATE && previouslyRecorded.has(entry.id),
        );

        if (sourceLinkId) {
          const toRecord = [...normalized.filter((entry) => entry.success), ...alreadyOwnedBySync].map(
            (entry) => entry.id,
          );
          await this.albumSourceRepository.record(tx, sourceLinkId, toRecord);
        }

        if (normalized.some((entry) => entry.success)) {
          await this.partnerOriginRepository.markOverridden('album', [id], [AlbumOriginField.Membership]);
        }

        const syncOwnedIdSet = new Set(alreadyOwnedBySync.map((entry) => entry.id));
        return {
          writeResults: normalized,
          clientResponse: normalized.map((entry) =>
            syncOwnedIdSet.has(entry.id) ? { id: entry.id, success: true } : entry,
          ),
        };
      }),
    );

    const addedIds = writeResults.filter((entry) => entry.success).map((entry) => entry.id);
    if (album.isCustomOrder && addedIds.length > 0) {
      await this.albumRepository.order.placeUnplaced(id, album.order);
    }

    await this.lockAddedItems(id, addedIds);
    await this.emitAssetsChanged(addedIds);
    if (addedIds.length > 0) {
      await this.eventRepository.emit('AlbumAssetsAdded', {
        albumId: id,
        assetIds: addedIds,
        userId: auth.user.id,
      });
    }
    await this.classificationRepository.recordAlbumAdditions(id, addedIds, auth.user.id);

    if (addedIds.length > 0) {
      const visibleToMembers = await this.shownToMembers(addedIds);
      const shared = AlbumService.isSharedCollection(album);
      let nextCover = album.albumThumbnailAssetId;

      if (visibleToMembers.length > 0) {
        nextCover ??=
          (await this.firstCoverCandidate(auth, visibleToMembers, {
            ownerId: spaceOwnerId(album),
            shared,
          })) ?? null;
        await this.albumRepository.update(
          id,
          {
            id,
            updatedAt: new Date(),
            albumThumbnailAssetId: nextCover ?? undefined,
          },
          auth.user.id,
        );
      }

      if (!nextCover && (visibleToMembers.length > 0 || (await this.albumRepository.isMostlyLocked(id)))) {
        await this.albumRepository.updateThumbnails([id]);
      } else if (album.parentId && visibleToMembers.length > 0) {
        await this.albumRepository.updateThumbnails([album.parentId]);
      }

      await this.albumRepository.updateNewestCovers([id]);
      await this.eventRepository.emit('AlbumUpdate', this.albumUpdateEvent(album, auth, visibleToMembers.length > 0));
      await this.recordSpaceAssets(album, auth, SharedSpaceEventType.AssetsAdded, addedIds);
      await queueSharedSpaceCopiesForAlbumAssets(
        { partnerOrigin: this.partnerOriginRepository, job: this.jobRepository },
        id,
        addedIds,
      );
      await recordAlbumEdit(
        { partnerOrigin: this.partnerOriginRepository, job: this.jobRepository },
        [id],
        [AlbumOriginField.Membership],
      );

      if (!sourceLinkId && !options.automatic) {
        await this.recordUse(auth, [id]);
      }
    }

    return clientResponse;
  }

  async addAssetsToAlbums(auth: AuthDto, dto: AlbumsAddAssetsDto): Promise<AlbumsAddAssetsResponseDto> {
    const outcome: AlbumsAddAssetsResponseDto = {
      success: false,
      error: BulkIdErrorReason.DUPLICATE,
    };

    const targetAlbumIds = await this.checkAccess({
      auth,
      permission: Permission.AlbumAssetCreate,
      ids: dto.albumIds,
    });
    if (targetAlbumIds.size === 0) {
      return { success: false, error: BulkIdErrorReason.NO_PERMISSION };
    }

    const shareableAssetIds = await this.checkAccess({
      auth,
      permission: Permission.AssetShare,
      ids: dto.assetIds,
    });
    if (shareableAssetIds.size === 0) {
      return { success: false, error: BulkIdErrorReason.NO_PERMISSION };
    }

    if (auth.oauthApp) {
      for (const albumId of targetAlbumIds) {
        const albumRow = await this.findOrFail(albumId, auth, { withAssets: false });
        this.requireAppMayAddTo(auth, albumRow);
      }
    }

    const pairsToInsert: Array<{ albumId: string; assetId: string }> = [];
    const perAlbumAdds: Array<{
      albumId: string;
      album: Awaited<ReturnType<AlbumService['findOrFail']>>;
      assetIds: string[];
    }> = [];

    const allowedAlbumList = [...targetAlbumIds];
    const allowedAssetList = [...shareableAssetIds];

    await this.partnerOriginRepository.withOriginEdit('album', allowedAlbumList, [], async () => {
      for (const albumId of targetAlbumIds) {
        const alreadyPresent = await this.albumRepository.getAssetIds(albumId, allowedAssetList);
        const missingAssetIds = [...shareableAssetIds.difference(alreadyPresent)];
        if (missingAssetIds.length === 0) {
          continue;
        }

        const albumRow = await this.findOrFail(albumId, auth, { withAssets: false });
        outcome.error = undefined;
        outcome.success = true;

        for (const assetId of missingAssetIds) {
          pairsToInsert.push({ albumId, assetId });
        }
        perAlbumAdds.push({ albumId, album: albumRow, assetIds: missingAssetIds });
      }

      await this.albumRepository.addAssetIdsToAlbums(pairsToInsert);
      await this.partnerOriginRepository.markOverridden(
        'album',
        perAlbumAdds.map((entry) => entry.albumId),
        [AlbumOriginField.Membership],
      );
    });

    const updateEvents: Array<{ id: string; userIds: string[]; recipientIds: string[] }> = [];
    const thumbnailRepairIds: string[] = [];

    for (const { albumId, album, assetIds } of perAlbumAdds) {
      if (album.isCustomOrder) {
        await this.albumRepository.order.placeUnplaced(albumId, album.order);
      }
      await this.lockAddedItems(albumId, assetIds);

      const visibleToMembers = await this.shownToMembers(assetIds);
      const shared = AlbumService.isSharedCollection(album);
      let nextCover = album.albumThumbnailAssetId;

      if (visibleToMembers.length > 0) {
        nextCover ??=
          (await this.firstCoverCandidate(auth, visibleToMembers, {
            ownerId: spaceOwnerId(album),
            shared,
          })) ?? null;
        await this.albumRepository.update(
          albumId,
          {
            id: albumId,
            updatedAt: new Date(),
            albumThumbnailAssetId: nextCover ?? undefined,
          },
          auth.user.id,
        );
      }

      if (!nextCover && (visibleToMembers.length > 0 || (await this.albumRepository.isMostlyLocked(albumId)))) {
        thumbnailRepairIds.push(albumId);
      } else if (album.parentId && visibleToMembers.length > 0) {
        thumbnailRepairIds.push(album.parentId);
      }

      updateEvents.push(this.albumUpdateEvent(album, auth, visibleToMembers.length > 0));
    }

    if (thumbnailRepairIds.length > 0) {
      await this.albumRepository.updateThumbnails(thumbnailRepairIds);
    }
    if (updateEvents.length > 0) {
      await this.albumRepository.updateNewestCovers(updateEvents.map((evt) => evt.id));
    }

    for (const { albumId, assetIds } of perAlbumAdds) {
      await this.classificationRepository.recordAlbumAdditions(albumId, assetIds, auth.user.id);
      await this.eventRepository.emit('AlbumAssetsAdded', { albumId, assetIds, userId: auth.user.id });
    }

    await this.emitAssetsChanged(pairsToInsert.map((pair) => pair.assetId));

    for (const evt of updateEvents) {
      await this.eventRepository.emit('AlbumUpdate', evt);
    }
    for (const { album, assetIds } of perAlbumAdds) {
      await this.recordSpaceAssets(album, auth, SharedSpaceEventType.AssetsAdded, assetIds);
      await queueSharedSpaceCopiesForAlbumAssets(
        { partnerOrigin: this.partnerOriginRepository, job: this.jobRepository },
        album.id,
        assetIds,
      );
    }

    await recordAlbumEdit(
      { partnerOrigin: this.partnerOriginRepository, job: this.jobRepository },
      updateEvents.map((evt) => evt.id),
      [AlbumOriginField.Membership],
    );
    await this.recordUse(
      auth,
      perAlbumAdds.map((entry) => entry.albumId),
    );

    return outcome;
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

    const { writeResults, clientResponse } = await this.partnerOriginRepository.withOriginEdit('album', [id], [], () =>
      this.albumRepository.withMembershipWrite([id], async (tx, bulk) => {
        let targetAssetIds = dto.ids;
        let claimedByThisLink: Set<string> | undefined;

        if (sourceLinkId) {
          await this.requireSourceLink(tx, auth, id, sourceLinkId);
          claimedByThisLink = await this.albumSourceRepository.getRecordedAssetIds(
            tx,
            id,
            targetAssetIds,
            sourceLinkId,
          );
          const claimedList = [...claimedByThisLink];
          await this.albumSourceRepository.unrecord(tx, sourceLinkId, claimedList);
          const stillClaimedElsewhere = await this.albumSourceRepository.getRecordedAssetIds(tx, id, claimedList);
          targetAssetIds = [...claimedByThisLink.difference(stillClaimedElsewhere)];
        }

        const removed = await removeAssetsBulk(
          auth,
          { access: this.accessRepository, bulk },
          { parentId: id, assetIds: targetAssetIds, canAlwaysRemove: Permission.AlbumDelete },
        );

        if (sourceLinkId) {
          const refusedIds = removed
            .filter((entry) => !entry.success && entry.error === BulkIdErrorReason.NO_PERMISSION)
            .map((entry) => entry.id);
          await this.albumSourceRepository.record(tx, sourceLinkId, refusedIds);
        }

        if (removed.some((entry) => entry.success)) {
          await this.partnerOriginRepository.markOverridden('album', [id], [AlbumOriginField.Membership]);
        }

        const failureMap = new Map(removed.filter((entry) => !entry.success).map((entry) => [entry.id, entry]));
        const mappedResponse = claimedByThisLink
          ? dto.ids.map((assetId) => {
              const failed = failureMap.get(assetId);
              if (failed) {
                return failed;
              }
              return claimedByThisLink.has(assetId)
                ? { id: assetId, success: true }
                : { id: assetId, success: false, error: BulkIdErrorReason.NOT_FOUND };
            })
          : removed;

        return { writeResults: removed, clientResponse: mappedResponse };
      }),
    );

    const removedIds = writeResults.filter((entry) => entry.success).map((entry) => entry.id);
    await this.emitAssetsChanged(removedIds);

    const callerIsOwner = album.albumUsers.some(
      (entry) => entry.role === AlbumUserRole.Owner && entry.user.id === auth.user.id,
    );
    await this.recordSmartAlbumRemovals(id, removedIds, auth.user.id, callerIsOwner);

    if (removedIds.length > 0) {
      const removedCover = Boolean(album.albumThumbnailAssetId && removedIds.includes(album.albumThumbnailAssetId));
      if (removedCover) {
        await this.albumRepository.updateThumbnails([id]);
      } else {
        await this.albumRepository.updateNewestCovers([id]);
      }

      await this.eventRepository.emit('AlbumUpdate', {
        id,
        userIds: album.albumUsers.map((entry) => entry.user.id),
        recipientIds: [],
      });
      await this.recordSpaceAssets(album, auth, SharedSpaceEventType.AssetsRemoved, removedIds);
      await onAlbumAssetsRemoved(
        { partnerOrigin: this.partnerOriginRepository, job: this.jobRepository },
        id,
        removedIds,
      );
      await recordAlbumEdit(
        { partnerOrigin: this.partnerOriginRepository, job: this.jobRepository },
        [id],
        [AlbumOriginField.Membership],
      );
    }

    return clientResponse;
  }

  private async requireSourceLink(tx: Kysely<DB>, auth: AuthDto, albumId: string, linkId: string): Promise<void> {
    const sourceLink = await this.albumSourceRepository.get(tx, auth.user.id, linkId);
    if (!sourceLink || sourceLink.albumName === null || sourceLink.albumId !== albumId) {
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

  async addUsers(auth: AuthDto, id: string, dto: AddUsersDto): Promise<AlbumResponseDto> {
    await this.requireAccess({ auth, permission: Permission.AlbumShare, ids: [id] });

    const album = await this.findOrFail(id, auth, { withAssets: false });
    const space = isSharedSpace(album);
    if (space) {
      requireSpaceOwner(album, auth.user.id);
    }

    const existingMemberIds = new Set(album.albumUsers.map((entry) => entry.user.id));

    for (const candidate of dto.albumUsers) {
      if (candidate.role === AlbumUserRole.Owner) {
        throw new BadRequestException('Cannot add another owner');
      }

      const assignedRole = candidate.role ?? AlbumUserRole.Editor;
      if (space) {
        requireInvitableRole(assignedRole);
      }

      if (!existingMemberIds.has(candidate.userId)) {
        const account = await this.userRepository.get(candidate.userId, {});
        if (!account) {
          this.logger.debug('Adding user to album failed: user not found');
          throw new BadRequestException('Invalid user');
        }
      }

      const { result, subAlbums } = await this.albumUserRepository.shareDirectly({
        albumId: id,
        userId: candidate.userId,
        role: assignedRole,
        invitedById: auth.user.id,
        space,
        includeSubAlbums: dto.includeSubAlbums,
      });

      await this.announceSubAlbumAccess(auth, subAlbums);
      if (result === 'changed') {
        this.sendAccessChange(album, candidate.userId, assignedRole);
      } else if (result === 'added') {
        await this.eventRepository.emit('AlbumInvite', {
          id,
          userId: candidate.userId,
          senderId: auth.user.id,
          senderName: auth.user.name,
        });
      }
    }

    const refreshed = await this.findOrFail(id, auth, { withAssets: true });
    const [sanitized] = await this.hideNsfwAlbumThumbnails(auth, [refreshed]);
    return mapAlbum(sanitized);
  }

  async removeUser(auth: AuthDto, id: string, userId: string | 'me'): Promise<void> {
    const targetUserId = userId === 'me' ? auth.user.id : userId;

    if (auth.user.id !== targetUserId) {
      await this.requireAccess({ auth, permission: Permission.AlbumShare, ids: [id] });
    }

    const album = await this.findOrFail(id, auth, { withAssets: false });
    const space = isSharedSpace(album);

    const membership = album.albumUsers.find((entry) => entry.user.id === targetUserId);
    if (!membership) {
      throw new BadRequestException('Album not shared with user');
    }

    const ownerCount = album.albumUsers.filter((entry) => entry.role === AlbumUserRole.Owner).length;
    if (membership.role === AlbumUserRole.Owner && ownerCount === 1) {
      throw new BadRequestException('Cannot remove the last album owner');
    }

    if (auth.user.id !== targetUserId && space) {
      requireSpaceOwner(album, auth.user.id);
    }

    const syncMembers = await getSpaceSyncMembers(this.partnerOriginRepository, id);
    const affectedSubAlbums = await this.albumUserRepository.delete({ albumId: id, userId: targetUserId });
    await this.announceSubAlbumAccess(auth, affectedSubAlbums);

    const memberLinks = await this.sharedLinkRepository.getAll({ userId: targetUserId, albumId: id });
    for (const link of memberLinks) {
      await this.sharedLinkRepository.remove(link.id);
    }

    this.sendAccessChange(album, targetUserId, null);
    await this.eventRepository.emit('AlbumUserRemove', {
      albumId: id,
      userId: targetUserId,
      removedById: auth.user.id,
    });

    if (space) {
      await endSpaceMemberSync(
        { partnerOrigin: this.partnerOriginRepository, lockedEncryption: this.lockedEncryption },
        id,
        targetUserId,
        { ...syncMembers, memberIds: album.albumUsers.map(({ user }) => user.id) },
      );
      const eventType =
        auth.user.id === targetUserId ? SharedSpaceEventType.MemberLeft : SharedSpaceEventType.MemberRemoved;
      await this.albumUserRepository.createSpaceEvent({
        albumId: id,
        actorId: auth.user.id,
        type: eventType,
        targetUserId,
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
    const isTargetOwner = album.albumUsers.some(
      (entry) => entry.role === AlbumUserRole.Owner && entry.user.id === userId,
    );
    if (isTargetOwner) {
      throw new BadRequestException('User is owner');
    }
    if (dto.role === AlbumUserRole.Owner) {
      throw new BadRequestException('Cannot add another owner');
    }

    const space = isSharedSpace(album);
    if (space) {
      requireSpaceOwner(album, auth.user.id);
      requireInvitableRole(dto.role);

      const pendingInvite = await this.albumUserRepository.getInvite({ albumId: id, userId });
      if (pendingInvite) {
        await this.albumUserRepository.createInvite({
          albumId: id,
          userId,
          role: dto.role,
          invitedById: pendingInvite.invitedById ?? auth.user.id,
        });
        return;
      }
    }

    const membership = album.albumUsers.find((entry) => entry.user.id === userId);
    if (!membership) {
      throw new BadRequestException('Album not shared with user');
    }

    const affectedSubAlbums = await this.albumUserRepository.update(
      { albumId: id, userId },
      { role: dto.role, includeSubAlbums: space ? undefined : dto.includeSubAlbums },
    );
    if (space && dto.role === AlbumUserRole.Viewer) {
      const wasLockedOwner = await this.partnerOriginRepository.isSpaceLockedSyncEnabled(id, userId);
      if (wasLockedOwner) {
        await this.partnerOriginRepository.deleteSpaceLockedSync(id, userId);
        const syncedUsers = await this.partnerOriginRepository.getSyncedSpaceUserIds(id);
        const recipientIds = [...new Set([...album.albumUsers.map(({ user }) => user.id), ...syncedUsers])];
        for (const recipientId of recipientIds) {
          if (recipientId !== userId) {
            await this.lockedEncryption?.onPartnershipEnded(userId, recipientId);
          }
        }
      }
    }
    await this.announceSubAlbumAccess(auth, affectedSubAlbums);
    this.sendAccessChange(album, userId, dto.role);

    if (dto.includeSubAlbums !== undefined && membership.role === dto.role) {
      return;
    }

    await this.eventRepository.emit('PushNotify', {
      type: PushEventType.AccessChanged,
      userIds: [userId],
      title: 'Access changed',
      body: `Your role in ${album.albumName} is now ${dto.role}`,
      systemTemplate: { version: 1, key: `album-role-${dto.role}`, args: { albumName: album.albumName } },
      data: { albumId: id, change: 'role', role: dto.role },
    });

    if (space) {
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
    return { id: album.id, userIds, recipientIds, senderId: auth.user.id, senderName: auth.user.name };
  }

  async recordSpaceAssets(
    album: MapAlbumDto,
    auth: AuthDto,
    type: SharedSpaceEventType.AssetsAdded | SharedSpaceEventType.AssetsRemoved,
    assetIds: string[],
  ): Promise<void> {
    if (!isSharedSpace(album) || assetIds.length === 0) {
      return;
    }

    await this.albumUserRepository.createSpaceEvent({
      albumId: album.id,
      actorId: auth.user.id,
      type,
      assetIds,
    });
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
   * True when the elevated album owner is picking one of their own Locked photos in `album` (or a
   * nested album). Any of them may be the cover (owner decision, December 19, 2026, FL-2210).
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
    return inSubtree;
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

  /**
   * Refuses a cover that is the caller's own Locked photo, when they may not choose it, with an error that says so.
   * Anyone else's asset gets only the generic error, so the answer never reveals whether another person's photo is
   * Locked.
   */
  private async requireNotOwnLockedCover(auth: AuthDto, assetId: string): Promise<void> {
    const asset = await this.assetRepository.getById(assetId);
    if (asset && asset.ownerId === auth.user.id && isLockedRow(asset)) {
      throw new BadRequestException(
        getLockedOwnerId(auth) === auth.user.id
          ? "A Locked photo can only be the cover of its owner's own album that holds it"
          : 'Unlock Locked to use one of its photos as a cover',
      );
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

  private async hideNsfwAlbumThumbnails<T extends AlbumCover>(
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

    const ownerHiddenIds =
      checkOwnerHidden && ownerThumbIds.length > 0
        ? ((await this.assetRepository.getHiddenContentAssetIds(ownerThumbIds, options)) ?? new Set<string>())
        : new Set<string>();
    /** The owner sees the album's own cover, unless it is Locked or hidden while this session has no PIN. */
    const showsOwnCover = (coverId: string) => {
      const lockedOwner = lockedOwners.get(coverId);
      return lockedOwner === undefined
        ? !ownerHiddenIds.has(coverId)
        : elevatedOwnerId === auth.user.id && lockedOwner === auth.user.id;
    };
    // FL-2513: whoever may not see the cover, the owner without the PIN included, gets the best photo they may see.
    const replaced = albums.flatMap((album) => {
      const coverId = album.albumThumbnailAssetId;
      return coverId && !(isOwnerOf(album) && showsOwnCover(coverId)) ? [{ albumId: album.id, coverId }] : [];
    });
    const covers = await this.albumRepository.getSharedViewerCovers(replaced, sharedViewerCoverScope(auth), options);
    const replacedIds = new Set(replaced.map(({ albumId }) => albumId));

    return albums.map((album) =>
      replacedIds.has(album.id) ? { ...album, albumThumbnailAssetId: covers.get(album.id) ?? null } : album,
    );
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
    let shown = (_coverId: string) => false;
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
      shown = (coverId) => {
        const lockedOwner = lockedOwners.get(coverId);
        return lockedOwner === undefined
          ? !hiddenIds.has(coverId)
          : elevatedOwnerId === auth.user.id && lockedOwner === auth.user.id;
      };
    }
    const sharedCovers = await this.albumRepository.getSharedViewerCovers(
      children.flatMap(({ albumId, coverAssetId }) =>
        coverAssetId && !shown(coverAssetId) ? [{ albumId, coverId: coverAssetId }] : [],
      ),
      sharedViewerCoverScope(auth),
      options,
    );
    return children.map((child) =>
      child.coverAssetId && shown(child.coverAssetId)
        ? child
        : { ...child, coverAssetId: sharedCovers.get(child.albumId) ?? null },
    );
  }

  async findOrFail(id: string, auth: AuthDto, options: AlbumInfoOptions) {
    const queryOpts = { ...this.nsfwOptions(auth), ...options };
    const found = await this.albumRepository.getById(id, queryOpts, auth.user.id);
    if (!found) {
      throw new BadRequestException('Album not found');
    }
    return found;
  }
}
