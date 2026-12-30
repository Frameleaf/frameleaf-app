import { BadRequestException, ForbiddenException, Inject, Injectable } from '@nestjs/common';
import { Insertable } from 'kysely';
import { DateTime, Duration } from 'luxon';
import { Writable } from 'node:stream';
import { z } from 'zod';
import type { AuthDto } from 'src/dtos/auth.dto.js';
import type { SyncAck } from 'src/types.js';
import { OnJob } from 'src/decorators.js';
import { SyncAckDeleteDto, SyncAckSetDto, SyncItem, SyncStreamDto } from 'src/dtos/sync.dto.js';
import { JobName, QueueName, SyncEntityType, SyncRequestType, UserMetadataKey } from 'src/enum.js';
import { SyncQueryOptions } from 'src/repositories/sync.repository.js';
import { MEMORY_SYNC_ACK_VERSION, MEMORY_SYNC_TYPES } from 'src/repositories/tag-sync.repository.js';
import { SessionSyncCheckpointTable } from 'src/schema/tables/sync-checkpoint.table.js';
import { BaseService } from 'src/services/base.service.js';
import { PinnedCollectionService } from 'src/services/pinned-collection.service.js';
import { getHiddenContentQueryOptions, getOthersRulesQueryOptions } from 'src/utils/hidden-content.js';
import { BOARDS_LIBRARY_KEY } from 'src/utils/library-scope.js';
import { withoutServerOnlyPreferences, withoutStoredLockedRuleIds } from 'src/utils/preferences.js';
import { ClientDisconnectedError, waitForDrain } from 'src/utils/response.js';
import {
  SerializeOptions,
  fromAck,
  mapAlbumSyncAsset,
  mapOwnSyncAsset,
  serialize,
  toAck,
  withPartnerOrigin,
} from 'src/utils/sync.js';

// ============================================================================
// Constants & Checkpoint Validation Helpers
// ============================================================================

type CheckpointMap = Partial<Record<SyncEntityType, SyncAck>>;

type TagSyncKind =
  | 'memory'
  | 'memoryAsset'
  | 'tag'
  | 'assetTag'
  | 'pet'
  | 'petObservation'
  | 'albumSourceLink'
  | 'space'
  | 'spaceMember'
  | 'duplicate'
  | 'pin'
  | 'trash'
  | 'spaceAlbum'
  | 'spacePerson'
  | 'albumAsset'
  | 'partnerAsset';

/**
 * FL-447: private session checkpoint storing the withheld album-item fingerprint as `<type>|<nowId>|<md5>`.
 * Filtered out of `getAcks` and rejected by `setAcks`.
 */
const WITHHELD_ALBUM_ASSETS = 'FrameleafWithheldAlbumAssetsV1' as SyncEntityType;

/**
 * Private session checkpoint recording whether the session was PIN-elevated ('1') or locked ('0')
 * during its last album sync so elevation transitions replay albums with Locked covers.
 */
const ALBUM_LOCKED_COVER_ELEVATION = 'FrameleafAlbumLockedCoverElevationV1' as SyncEntityType;

const PRIVATE_CHECKPOINT_TYPES = new Set<SyncEntityType>([WITHHELD_ALBUM_ASSETS, ALBUM_LOCKED_COVER_ELEVATION]);

const ALBUM_SYNC_REQUESTS = new Set<SyncRequestType>([
  SyncRequestType.AlbumsV1,
  SyncRequestType.AlbumsV2,
  SyncRequestType.AlbumsV3,
]);

/** MD5 digest of the empty string (no withheld items). */
const NOTHING_WITHHELD = 'd41d8cd98f00b204e9800998ecf8427e';

/** Legacy cursor streams that carry other members' album items; AlbumAssetAccessV1 reconciles per item. */
const LEGACY_ALBUM_ASSET_REQUESTS = new Set<SyncRequestType>([
  SyncRequestType.AlbumToAssetsV1,
  SyncRequestType.AlbumAssetsV2,
  SyncRequestType.AlbumAssetExifsV1,
]);

const LEGACY_ALBUM_ASSET_CHECKPOINTS: readonly SyncEntityType[] = [
  SyncEntityType.AlbumToAssetV1,
  SyncEntityType.AlbumToAssetBackfillV1,
  SyncEntityType.AlbumAssetCreateV2,
  SyncEntityType.AlbumAssetUpdateV2,
  SyncEntityType.AlbumAssetBackfillV2,
  SyncEntityType.AlbumAssetExifCreateV1,
  SyncEntityType.AlbumAssetExifUpdateV1,
  SyncEntityType.AlbumAssetExifBackfillV1,
];

const EXCLUDED_USER_METADATA_KEYS = new Set<string>([
  UserMetadataKey.PinnedCollections,
  UserMetadataKey.PhotographyWorkspace,
  // Only the web app plays the holiday message.
  UserMetadataKey.HolidayMessage,
  UserMetadataKey.HolidayShow,
  // FL-2493: the server applies these choices; a phone sees the items they show.
  BOARDS_LIBRARY_KEY,
]);

const VALID_SYNC_ENTITY_TYPES = new Set<string>(Object.values(SyncEntityType));

const COMPLETE_ID = 'complete';
const MAX_DAYS = 30;
const MAX_DURATION = Duration.fromObject({ days: MAX_DAYS });
const TAG_SYNC_PREPARE_BATCH_SIZE = 500;
const BASE64URL_PATTERN = /^[A-Za-z0-9_-]+$/;
const BOOTSTRAP_TIMESTAMP_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/;
const UUID_SCHEMA = z.uuid();
const BOOTSTRAP_CURSOR_TUPLE_SCHEMA = z.tuple([z.string(), UUID_SCHEMA]);

const TAG_SYNC_ENTITY_TYPES = new Set<SyncEntityType>([
  ...MEMORY_SYNC_TYPES,
  SyncEntityType.AlbumAssetAccessV1,
  SyncEntityType.AlbumAssetAccessDeleteV1,
  SyncEntityType.PartnerAssetAccessV1,
  SyncEntityType.PartnerAssetAccessDeleteV1,
  SyncEntityType.PinnedCollectionV1,
  SyncEntityType.PinnedCollectionDeleteV1,
  SyncEntityType.AssetTrashStateV1,
  SyncEntityType.AssetTrashStateDeleteV1,
  SyncEntityType.DuplicateGroupV1,
  SyncEntityType.DuplicateGroupDeleteV1,
  SyncEntityType.SharedSpaceV1,
  SyncEntityType.SharedSpaceDeleteV1,
  SyncEntityType.SharedSpaceMemberV1,
  SyncEntityType.SharedSpaceMemberDeleteV1,
  SyncEntityType.SharedSpaceAlbumV1,
  SyncEntityType.SharedSpaceAlbumDeleteV1,
  SyncEntityType.SharedSpacePersonV1,
  SyncEntityType.SharedSpacePersonDeleteV1,
  SyncEntityType.PetV1,
  SyncEntityType.PetDeleteV1,
  SyncEntityType.AlbumSourceLinkV1,
  SyncEntityType.AlbumSourceLinkDeleteV1,
  SyncEntityType.PetObservationV1,
  SyncEntityType.PetObservationDeleteV1,
  SyncEntityType.TagV1,
  SyncEntityType.TagDeleteV1,
  SyncEntityType.AssetTagV1,
  SyncEntityType.AssetTagDeleteV1,
]);

const throwSessionRequired = (): never => {
  throw new ForbiddenException('Sync endpoints cannot be used with API keys');
};

const requireSessionId = (auth: AuthDto): string => auth.session?.id ?? throwSessionRequired();

const throwDeprecatedRequest = (deprecated: string, replacement: string): never => {
  throw new BadRequestException(
    `SyncRequestType.${deprecated} is deprecated, use SyncRequestType.${replacement} instead`,
  );
};

const encodeBootstrapCursor = (timestamp: string, id: string): string =>
  Buffer.from(JSON.stringify([timestamp, id])).toString('base64url');

const parseAssetBootstrapAck = (ack: string, type = SyncEntityType.AssetBootstrapV1) => {
  const parts = ack.split('|');
  const invalid = (): never => {
    throw new BadRequestException('Invalid asset bootstrap cursor');
  };
  if (parts.length !== 3 || parts[0] !== type || !UUID_SCHEMA.safeParse(parts[1]).success) {
    return invalid();
  }
  if (parts[2] === COMPLETE_ID) {
    return {};
  }
  const encoded = parts[2]!;
  if (encoded.length > 256 || !BASE64URL_PATTERN.test(encoded)) {
    return invalid();
  }
  try {
    const text = Buffer.from(encoded, 'base64url').toString('utf8');
    if (Buffer.from(text).toString('base64url') !== encoded) {
      return invalid();
    }
    const parsed = BOOTSTRAP_CURSOR_TUPLE_SCHEMA.safeParse(JSON.parse(text));
    if (!parsed.success) {
      return invalid();
    }
    const [timestamp, id] = parsed.data;
    if (
      timestamp !== '-infinity' &&
      (!BOOTSTRAP_TIMESTAMP_PATTERN.test(timestamp) ||
        Number(timestamp.slice(0, 4)) === 0 ||
        !DateTime.fromISO(timestamp, { zone: 'utc' }).isValid)
    ) {
      return invalid();
    }
    return { cursor: { timestamp, id } };
  } catch {
    return invalid();
  }
};

const validateAlbumProgressAck = (type: SyncEntityType, ack: string) => {
  if (type !== SyncEntityType.AlbumV3 && type !== SyncEntityType.AlbumDeleteV2) {
    return;
  }
  const parts = ack.split('|');
  const expectedLength = type === SyncEntityType.AlbumV3 ? 3 : 2;
  if (
    parts.length !== expectedLength ||
    parts[0] !== type ||
    parts.slice(1).some((id) => !UUID_SCHEMA.safeParse(id).success)
  ) {
    throw new BadRequestException('Invalid album sync acknowledgement');
  }
};

const isEntityBackfillComplete = (createId: string, checkpoint: SyncAck | undefined): boolean =>
  createId === checkpoint?.updateId && checkpoint.extraId === COMPLETE_ID;

const getStartId = (createId: string, checkpoint: SyncAck | undefined): string | undefined =>
  createId === checkpoint?.updateId ? checkpoint?.extraId : undefined;

// ============================================================================
// Wire Transport & Stream Ordering
// ============================================================================

export const send = async <T extends keyof SyncItem, D extends SyncItem[T]>(
  response: Writable,
  item: SerializeOptions<T, D>,
) => {
  if (response.destroyed || response.writableEnded) {
    throw new ClientDisconnectedError();
  }

  // Respect downstream backpressure by awaiting the drain event when write buffers fill.
  if (!response.write(serialize(item))) {
    await waitForDrain(response);
  }
};

const sendEntityBackfillCompleteAck = async (response: Writable, ackType: SyncEntityType, id: string) => {
  await send(response, { type: SyncEntityType.SyncAckV1, data: {}, ackType, ids: [id, COMPLETE_ID] });
};

const sendResetAndEnd = async (response: Writable) => {
  await send(response, { type: SyncEntityType.SyncResetV1, ids: ['reset'], data: {} });
  response.end();
};

const streamDeletes = async <T extends keyof SyncItem, Row extends { id: string }>(
  response: Writable,
  type: T,
  rows: AsyncIterable<Row>,
  mapData?: (row: Row) => SyncItem[T],
) => {
  for await (const row of rows) {
    const { id, ...rest } = row;
    await send(response, {
      type,
      ids: [id],
      data: (mapData ? mapData(row) : rest) as SyncItem[T],
    });
  }
};

const streamUpserts = async <T extends keyof SyncItem, Row extends { updateId: string }>(
  response: Writable,
  type: T,
  rows: AsyncIterable<Row>,
  mapData?: (row: Omit<Row, 'updateId'>) => SyncItem[T],
) => {
  for await (const { updateId, ...rest } of rows) {
    await send(response, {
      type,
      ids: [updateId],
      data: (mapData ? mapData(rest) : rest) as SyncItem[T],
    });
  }
};

export const SYNC_TYPES_ORDER = [
  // Stream the account's own assets first so initial sync renders the library immediately.
  // Full-reconciliation streams (pins, duplicates, spaces, pets) follow photos, albums, and details.
  SyncRequestType.AuthUsersV1,
  SyncRequestType.AuthUsersV2,
  SyncRequestType.UsersV1,
  SyncRequestType.PartnersV1,
  SyncRequestType.AssetsV1,
  SyncRequestType.AssetsV2,
  SyncRequestType.AssetsV3,
  SyncRequestType.StacksV1,
  // Revocations stay ahead of the album and partner items they withdraw.
  SyncRequestType.AlbumAssetAccessV1,
  SyncRequestType.PartnerAssetAccessV1,
  SyncRequestType.PartnerAssetsV1,
  SyncRequestType.PartnerAssetsV2,
  SyncRequestType.PartnerStacksV1,
  SyncRequestType.AlbumAssetsV1,
  SyncRequestType.AlbumAssetsV2,
  SyncRequestType.AlbumsV1,
  SyncRequestType.AlbumsV2,
  SyncRequestType.AlbumsV3,
  SyncRequestType.AlbumUsersV1,
  SyncRequestType.AlbumToAssetsV1,
  SyncRequestType.AlbumSourceLinksV1,
  SyncRequestType.AssetExifsV1,
  SyncRequestType.AlbumAssetExifsV1,
  SyncRequestType.AssetOcrV1,
  SyncRequestType.PartnerAssetExifsV1,
  SyncRequestType.PinnedCollectionEventsV1,
  SyncRequestType.DuplicateGroupsV1,
  SyncRequestType.SharedSpacesV1,
  SyncRequestType.SharedSpaceMembersV1,
  SyncRequestType.SharedSpaceAlbumsV1,
  SyncRequestType.SharedSpacePeopleV1,
  SyncRequestType.PetsV1,
  SyncRequestType.PetObservationsV1,
  SyncRequestType.MemoriesV1,
  SyncRequestType.MemoryToAssetsV1,
  SyncRequestType.PeopleV1,
  SyncRequestType.AssetFacesV1,
  SyncRequestType.AssetFacesV2,
  SyncRequestType.AssetFacesV3,
  SyncRequestType.UserMetadataV1,
  SyncRequestType.PinnedCollectionsV1,
  SyncRequestType.AssetMetadataV1,
  SyncRequestType.AssetEditsV1,
  // High-volume per-item streams run last so core media and details land first.
  SyncRequestType.AssetSmartSearchV1,
  SyncRequestType.AssetTrashStatesV1,
  SyncRequestType.TagsV1,
  SyncRequestType.AssetTagsV1,
];

// ============================================================================
// Sync Service
// ============================================================================

@Injectable()
export class SyncService extends BaseService {
  @Inject(PinnedCollectionService)
  private pins!: PinnedCollectionService;

  async getAcks(auth: AuthDto) {
    const sessionId = requireSessionId(auth);
    const checkpoints = await this.syncCheckpointRepository.getAll(sessionId);
    return checkpoints.filter(({ type }) => !PRIVATE_CHECKPOINT_TYPES.has(type));
  }

  async setAcks(auth: AuthDto, dto: SyncAckSetDto) {
    const sessionId = requireSessionId(auth);

    const checkpoints: Record<string, Insertable<SessionSyncCheckpointTable>> = {};
    const tagAckEntries: Array<{ raw: string; parsed: SyncAck }> = [];

    for (const ack of dto.acks) {
      const parsed = fromAck(ack);
      const { type } = parsed;
      if (type === SyncEntityType.SyncResetV1) {
        await this.syncRepository.tag.reset(sessionId);
        await this.sessionRepository.resetSyncProgress(sessionId);
        return;
      }
      if (!VALID_SYNC_ENTITY_TYPES.has(type)) {
        throw new BadRequestException(`Invalid ack type: ${type}`);
      }
      if (type === SyncEntityType.AssetBootstrapV1 || type === SyncEntityType.AlbumBootstrapV1) {
        parseAssetBootstrapAck(ack, type);
      }
      validateAlbumProgressAck(type, ack);

      if (TAG_SYNC_ENTITY_TYPES.has(type)) {
        tagAckEntries.push({ raw: ack, parsed });
        continue;
      }
      checkpoints[type] = { sessionId, type, ack };
    }

    if (tagAckEntries.length > 0) {
      const handled =
        typeof this.syncRepository.tag.acknowledgeAll === 'function'
          ? await this.syncRepository.tag.acknowledgeAll(
              sessionId,
              tagAckEntries.map(({ parsed }) => parsed),
            )
          : await Promise.all(
              tagAckEntries.map(({ parsed }) => this.syncRepository.tag.acknowledge(sessionId, parsed)),
            );
      for (const [index, { raw, parsed }] of tagAckEntries.entries()) {
        if (!handled[index]) {
          checkpoints[parsed.type] = { sessionId, type: parsed.type, ack: raw };
        }
      }
    }

    const pendingUpserts = Object.values(checkpoints);
    if (pendingUpserts.length > 0) {
      await this.syncCheckpointRepository.upsertAll(pendingUpserts);
    }
  }

  async deleteAcks(auth: AuthDto, dto: SyncAckDeleteDto) {
    const sessionId = requireSessionId(auth);
    await this.syncRepository.tag.reset(sessionId, dto.types);
    await this.syncCheckpointRepository.deleteAll(sessionId, dto.types);
  }

  async stream(auth: AuthDto, response: Writable, dto: SyncStreamDto) {
    try {
      await this.streamInternal(auth, response, dto);
    } catch (error) {
      if (error instanceof ClientDisconnectedError) {
        this.logger.debug('Client closed the connection');
        return;
      }
      throw error;
    }
  }

  private async streamInternal(auth: AuthDto, response: Writable, dto: SyncStreamDto) {
    const session = auth.session;
    if (!session) {
      return throwSessionRequired();
    }

    if (dto.reset) {
      await this.syncRepository.tag.reset(session.id);
      await this.sessionRepository.resetSyncProgress(session.id);
    }

    if (await this.sessionRepository.isPendingSyncReset(session.id)) {
      await sendResetAndEnd(response);
      return;
    }

    const checkpoints = await this.syncCheckpointRepository.getAll(session.id);
    const checkpointMap: CheckpointMap = {};
    for (const { type, ack } of checkpoints) {
      validateAlbumProgressAck(type, ack);
      if (type === SyncEntityType.AssetBootstrapV1 || type === SyncEntityType.AlbumBootstrapV1) {
        parseAssetBootstrapAck(ack, type);
      }
      checkpointMap[type] = fromAck(ack);
    }

    // Legacy memory cursors lack session visibility history; trigger a one-time reset to backfill safely.
    const hasLegacyMemoryCursor = MEMORY_SYNC_TYPES.some(
      (type) => checkpointMap[type] && checkpointMap[type].extraId !== MEMORY_SYNC_ACK_VERSION,
    );
    if (hasLegacyMemoryCursor || this.needsFullSync(checkpointMap)) {
      await sendResetAndEnd(response);
      return;
    }

    const { nowId } = await this.syncCheckpointRepository.getSettledNow();
    // FL-446: album streams exclude other members' items matching their owner's Locked rules.
    const options: SyncQueryOptions = {
      nowId,
      userId: auth.user.id,
      ...getHiddenContentQueryOptions(auth),
      ...getOthersRulesQueryOptions(auth),
    };

    const requestedTypes = new Set(dto.types);

    if (await this.hasWithheldAlbumAssetsChanged(auth.user.id, session.id, requestedTypes, checkpointMap, nowId)) {
      await sendResetAndEnd(response);
      return;
    }

    const albumLockedElevation = options.revealLockedOwnerId ? '1' : '0';
    const previousElevation = checkpointMap[ALBUM_LOCKED_COVER_ELEVATION]?.extraId;
    const replayLockedCoverAlbums =
      previousElevation !== undefined ? previousElevation !== albumLockedElevation : albumLockedElevation === '1';

    const handlers: Record<SyncRequestType, () => Promise<void>> = {
      [SyncRequestType.AlbumAssetAccessV1]: () => this.syncTags(auth, response, 'albumAsset'),
      // FL-326: partners receive their own copies via own asset streams; legacy partner streams emit nothing.
      [SyncRequestType.PartnerAssetAccessV1]: () => Promise.resolve(),
      [SyncRequestType.PinnedCollectionEventsV1]: () => this.syncTags(auth, response, 'pin'),
      [SyncRequestType.AssetTrashStatesV1]: () => this.syncTags(auth, response, 'trash'),
      [SyncRequestType.DuplicateGroupsV1]: () => this.syncTags(auth, response, 'duplicate'),
      [SyncRequestType.SharedSpacesV1]: () => this.syncTags(auth, response, 'space'),
      [SyncRequestType.SharedSpaceMembersV1]: () => this.syncTags(auth, response, 'spaceMember'),
      [SyncRequestType.SharedSpaceAlbumsV1]: () => this.syncTags(auth, response, 'spaceAlbum'),
      [SyncRequestType.SharedSpacePeopleV1]: () => this.syncTags(auth, response, 'spacePerson'),
      [SyncRequestType.PetsV1]: () => this.syncTags(auth, response, 'pet'),
      [SyncRequestType.AlbumSourceLinksV1]: () => this.syncTags(auth, response, 'albumSourceLink'),
      [SyncRequestType.PetObservationsV1]: () => this.syncTags(auth, response, 'petObservation'),
      [SyncRequestType.TagsV1]: () => this.syncTags(auth, response, 'tag'),
      [SyncRequestType.AssetTagsV1]: () => this.syncTags(auth, response, 'assetTag'),

      // Deprecated endpoints
      [SyncRequestType.AssetsV1]: () => throwDeprecatedRequest('AssetsV1', 'AssetsV2'),
      [SyncRequestType.AssetFacesV1]: () => throwDeprecatedRequest('AssetFacesV1', 'AssetFacesV2'),
      [SyncRequestType.PartnerAssetsV1]: () => throwDeprecatedRequest('PartnerAssetsV1', 'PartnerAssetsV2'),
      [SyncRequestType.AlbumAssetsV1]: () => throwDeprecatedRequest('AlbumAssetsV1', 'AlbumAssetsV2'),

      [SyncRequestType.AuthUsersV1]: () => this.syncAuthUsersV1(options, response, checkpointMap),
      [SyncRequestType.AuthUsersV2]: () => this.syncAuthUsersV2(options, response, checkpointMap),
      [SyncRequestType.UsersV1]: () => this.syncUsersV1(options, response, checkpointMap),
      [SyncRequestType.PartnersV1]: () => this.syncPartnersV1(options, response, checkpointMap),
      [SyncRequestType.AssetsV2]: () => this.syncAssetsV2(options, response, checkpointMap),
      [SyncRequestType.AssetsV3]: () => this.syncAssetsV3(options, response, checkpointMap),
      [SyncRequestType.AssetExifsV1]: () => this.syncAssetExifsV1(options, response, checkpointMap),
      [SyncRequestType.AssetEditsV1]: () => this.syncAssetEditsV1(options, response, checkpointMap),
      [SyncRequestType.PartnerAssetsV2]: () => Promise.resolve(),
      [SyncRequestType.AssetMetadataV1]: () => this.syncAssetMetadataV1(options, response, checkpointMap, auth),
      [SyncRequestType.PartnerAssetExifsV1]: () => Promise.resolve(),
      [SyncRequestType.AlbumsV1]: () => this.syncAlbumsV1(options, response, checkpointMap, replayLockedCoverAlbums),
      [SyncRequestType.AlbumsV2]: () => this.syncAlbumsV2(options, response, checkpointMap, replayLockedCoverAlbums),
      [SyncRequestType.AlbumsV3]: () => this.syncAlbumsV3(options, response, checkpointMap, replayLockedCoverAlbums),
      [SyncRequestType.AlbumUsersV1]: () => this.syncAlbumUsersV1(options, response, checkpointMap, session.id),
      [SyncRequestType.AlbumAssetsV2]: () => this.syncAlbumAssetsV2(options, response, checkpointMap, session.id),
      [SyncRequestType.AlbumToAssetsV1]: () => this.syncAlbumToAssetsV1(options, response, checkpointMap, session.id),
      [SyncRequestType.AlbumAssetExifsV1]: () =>
        this.syncAlbumAssetExifsV1(options, response, checkpointMap, session.id),
      [SyncRequestType.MemoriesV1]: () => this.syncTags(auth, response, 'memory'),
      [SyncRequestType.MemoryToAssetsV1]: () => this.syncTags(auth, response, 'memoryAsset'),
      [SyncRequestType.StacksV1]: () => this.syncStackV1(options, response, checkpointMap),
      [SyncRequestType.PartnerStacksV1]: () => Promise.resolve(),
      [SyncRequestType.PeopleV1]: () => this.syncPeopleV1(options, response, checkpointMap),
      [SyncRequestType.AssetFacesV2]: () => this.syncAssetFacesV2(options, response, checkpointMap),
      [SyncRequestType.AssetFacesV3]: () => this.syncAssetFacesV3(options, response, checkpointMap),
      [SyncRequestType.UserMetadataV1]: () => this.syncUserMetadataV1(options, response, checkpointMap, auth),
      // FL-232: replace the full snapshot every request because target access can change independently.
      [SyncRequestType.PinnedCollectionsV1]: async () => {
        const snapshot = await this.pins.get(auth);
        await send(response, {
          type: SyncEntityType.PinnedCollectionsV1,
          ids: [nowId],
          data: { userId: auth.user.id, ...snapshot },
        });
      },
      [SyncRequestType.AssetOcrV1]: () => this.syncAssetOcrV1(options, response, checkpointMap, auth),
      [SyncRequestType.AssetSmartSearchV1]: () => this.syncAssetSmartSearchV1(options, response, checkpointMap, auth),
    };

    for (const type of SYNC_TYPES_ORDER) {
      if (!requestedTypes.has(type)) {
        continue;
      }
      await handlers[type]();
    }

    const syncedAlbums = dto.types.some((type) => ALBUM_SYNC_REQUESTS.has(type));
    if (
      syncedAlbums &&
      (albumLockedElevation === '1' || previousElevation === '1') &&
      previousElevation !== albumLockedElevation
    ) {
      await this.syncCheckpointRepository.upsertAll([
        {
          sessionId: session.id,
          type: ALBUM_LOCKED_COVER_ELEVATION,
          ack: toAck({ type: ALBUM_LOCKED_COVER_ELEVATION, updateId: nowId, extraId: albumLockedElevation }),
        },
      ]);
    }

    await send(response, { type: SyncEntityType.SyncCompleteV1, ids: [nowId], data: {} });
    response.end();
  }

  @OnJob({ name: JobName.AuditTableCleanup, queue: QueueName.BackgroundTask })
  async onAuditTableCleanup() {
    const pruneThreshold = MAX_DAYS + 1;
    await this.syncRepository.tag.cleanupAuditTables(pruneThreshold);

    const auditRepositories = [
      this.syncRepository.album,
      this.syncRepository.albumUser,
      this.syncRepository.albumToAsset,
      this.syncRepository.asset,
      this.syncRepository.assetFace,
      this.syncRepository.assetMetadata,
      this.syncRepository.assetEdit,
      this.syncRepository.memory,
      this.syncRepository.memoryToAsset,
      this.syncRepository.partner,
      this.syncRepository.person,
      this.syncRepository.personGroup,
      this.syncRepository.stack,
      this.syncRepository.user,
      this.syncRepository.userMetadata,
      this.syncRepository.assetOcr,
    ];
    for (const repo of auditRepositories) {
      await repo.cleanupAuditTable(pruneThreshold);
    }
  }

  /**
   * FL-447: tracks a fingerprint of album items withheld from legacy cursor streams so lock or
   * Locked-rule changes reset stale devices cleanly. AlbumAssetAccessV1 reconciles per item and
   * bypasses this check.
   */
  private async hasWithheldAlbumAssetsChanged(
    userId: string,
    sessionId: string,
    types: Iterable<SyncRequestType>,
    checkpointMap: CheckpointMap,
    nowId: string,
  ) {
    let usesLegacyAlbumStream = false;
    for (const type of types) {
      if (LEGACY_ALBUM_ASSET_REQUESTS.has(type)) {
        usesLegacyAlbumStream = true;
        break;
      }
    }
    if (!usesLegacyAlbumStream) {
      return false;
    }

    const withheld = this.syncRepository.albumToAsset;
    const stored = checkpointMap[WITHHELD_ALBUM_ASSETS];
    const current = await withheld.getWithheldFingerprint(userId);

    if (stored?.updateId && stored.extraId) {
      if (
        current !== stored.extraId &&
        (await withheld.getWithheldFingerprint(userId, stored.updateId)) !== stored.extraId
      ) {
        return true;
      }
    } else if (current !== NOTHING_WITHHELD && LEGACY_ALBUM_ASSET_CHECKPOINTS.some((type) => checkpointMap[type])) {
      return true;
    }

    await this.syncCheckpointRepository.upsertAll([
      {
        sessionId,
        type: WITHHELD_ALBUM_ASSETS,
        ack: toAck({ type: WITHHELD_ALBUM_ASSETS, updateId: nowId, extraId: current }),
      },
    ]);
    return false;
  }

  private needsFullSync(checkpointMap: CheckpointMap) {
    const completeAck = checkpointMap[SyncEntityType.SyncCompleteV1];
    if (!completeAck) {
      return false;
    }
    const milliseconds = Number.parseInt(completeAck.updateId.replaceAll('-', '').slice(0, 12), 16);
    return DateTime.fromMillis(milliseconds) < DateTime.now().minus(MAX_DURATION);
  }

  // --------------------------------------------------------------------------
  // Users & Partners Streams
  // --------------------------------------------------------------------------

  private async syncAuthUsersV1(options: SyncQueryOptions, response: Writable, checkpointMap: CheckpointMap) {
    const upsertType = SyncEntityType.AuthUserV1;
    await streamUpserts(
      response,
      upsertType,
      this.syncRepository.authUser.getUpserts({ ...options, ack: checkpointMap[upsertType] }),
      ({ profileImagePath, ...data }) => ({
        ...data,
        oauthId: data.oauthId ?? '',
        hasProfileImage: !!profileImagePath,
      }),
    );
  }

  private async syncAuthUsersV2(options: SyncQueryOptions, response: Writable, checkpointMap: CheckpointMap) {
    const upsertType = SyncEntityType.AuthUserV2;
    await streamUpserts(
      response,
      upsertType,
      this.syncRepository.authUser.getUpserts({ ...options, ack: checkpointMap[upsertType] }),
      ({ profileImagePath, ...data }) => ({ ...data, hasProfileImage: !!profileImagePath }),
    );
  }

  private async syncUsersV1(options: SyncQueryOptions, response: Writable, checkpointMap: CheckpointMap) {
    const deleteType = SyncEntityType.UserDeleteV1;
    await streamDeletes(
      response,
      deleteType,
      this.syncRepository.user.getDeletes({ ...options, ack: checkpointMap[deleteType] }),
    );

    const upsertType = SyncEntityType.UserV1;
    await streamUpserts(
      response,
      upsertType,
      this.syncRepository.user.getUpserts({ ...options, ack: checkpointMap[upsertType] }),
      ({ profileImagePath, ...data }) => ({ ...data, hasProfileImage: !!profileImagePath }),
    );
  }

  private async syncPartnersV1(options: SyncQueryOptions, response: Writable, checkpointMap: CheckpointMap) {
    const deleteType = SyncEntityType.PartnerDeleteV1;
    await streamDeletes(
      response,
      deleteType,
      this.syncRepository.partner.getDeletes({ ...options, ack: checkpointMap[deleteType] }),
    );

    const upsertType = SyncEntityType.PartnerV1;
    await streamUpserts(
      response,
      upsertType,
      this.syncRepository.partner.getUpserts({ ...options, ack: checkpointMap[upsertType] }),
    );
  }

  // --------------------------------------------------------------------------
  // Own Assets, EXIF, Edits, Metadata & OCR Streams
  // --------------------------------------------------------------------------

  private async syncAssetsV2(options: SyncQueryOptions, response: Writable, checkpointMap: CheckpointMap) {
    const deleteType = SyncEntityType.AssetDeleteV1;
    await streamDeletes(
      response,
      deleteType,
      this.syncRepository.asset.getDeletes({ ...options, ack: checkpointMap[deleteType] }),
    );

    const upsertType = SyncEntityType.AssetV2;
    await streamUpserts(
      response,
      upsertType,
      this.syncRepository.asset.getUpserts({ ...options, ack: checkpointMap[upsertType] }),
      (data) => mapOwnSyncAsset(data),
    );
  }

  private async syncAssetsV3(options: SyncQueryOptions, response: Writable, checkpointMap: CheckpointMap) {
    const bootstrapType = SyncEntityType.AssetBootstrapV1;
    const checkpoint = checkpointMap[bootstrapType];
    const parsed = checkpoint && parseAssetBootstrapAck(toAck(checkpoint));
    const watermark = checkpoint?.updateId ?? options.nowId;

    if (checkpoint?.extraId !== COMPLETE_ID) {
      const assets = this.syncRepository.asset.getBootstrap({ ...options, nowId: watermark }, parsed?.cursor);
      for await (const { bootstrapTimestamp, ...data } of assets) {
        await send(response, {
          type: SyncEntityType.AssetV3,
          ackType: bootstrapType,
          ids: [watermark, encodeBootstrapCursor(bootstrapTimestamp, data.id)],
          data: mapOwnSyncAsset(data),
        });
      }
      await sendEntityBackfillCompleteAck(response, bootstrapType, watermark);
    }

    // Bootstrap watermark serves as a fallback floor and is never emitted as a separate delta ack.
    const floor: SyncAck = { type: bootstrapType, updateId: watermark };
    const deleteType = SyncEntityType.AssetDeleteV2;
    await streamDeletes(
      response,
      deleteType,
      this.syncRepository.asset.getDeletes({ ...options, ack: checkpointMap[deleteType] ?? floor }),
    );

    const upsertType = SyncEntityType.AssetV3;
    await streamUpserts(
      response,
      upsertType,
      this.syncRepository.asset.getUpserts({ ...options, ack: checkpointMap[upsertType] ?? floor }),
      (data) => mapOwnSyncAsset(data),
    );
  }

  private async syncAssetExifsV1(options: SyncQueryOptions, response: Writable, checkpointMap: CheckpointMap) {
    const upsertType = SyncEntityType.AssetExifV1;
    await streamUpserts(
      response,
      upsertType,
      this.syncRepository.assetExif.getUpserts({ ...options, ack: checkpointMap[upsertType] }),
    );
  }

  private async syncAssetEditsV1(options: SyncQueryOptions, response: Writable, checkpointMap: CheckpointMap) {
    const deleteType = SyncEntityType.AssetEditDeleteV1;
    await streamDeletes(
      response,
      deleteType,
      this.syncRepository.assetEdit.getDeletes({ ...options, ack: checkpointMap[deleteType] }),
    );

    const upsertType = SyncEntityType.AssetEditV1;
    await streamUpserts(
      response,
      upsertType,
      this.syncRepository.assetEdit.getUpserts({ ...options, ack: checkpointMap[upsertType] }),
    );
  }

  private async syncAssetMetadataV1(
    options: SyncQueryOptions,
    response: Writable,
    checkpointMap: CheckpointMap,
    auth: AuthDto,
  ) {
    const deleteType = SyncEntityType.AssetMetadataDeleteV1;
    await streamDeletes(
      response,
      deleteType,
      this.syncRepository.assetMetadata.getDeletes({ ...options, ack: checkpointMap[deleteType] }, auth.user.id),
    );

    const upsertType = SyncEntityType.AssetMetadataV1;
    await streamUpserts(
      response,
      upsertType,
      this.syncRepository.assetMetadata.getUpserts({ ...options, ack: checkpointMap[upsertType] }, auth.user.id),
    );
  }

  private async syncAssetOcrV1(
    options: SyncQueryOptions,
    response: Writable,
    checkpointMap: CheckpointMap,
    auth: AuthDto,
  ) {
    const deleteType = SyncEntityType.AssetOcrDeleteV1;
    await streamDeletes(
      response,
      deleteType,
      this.syncRepository.assetOcr.getDeletes({ ...options, ack: checkpointMap[deleteType] }, auth.user.id),
      (row) => row,
    );

    const upsertType = SyncEntityType.AssetOcrV1;
    await streamUpserts(
      response,
      upsertType,
      this.syncRepository.assetOcr.getUpserts({ ...options, ack: checkpointMap[upsertType] }, auth.user.id),
    );
  }

  private async syncAssetSmartSearchV1(
    options: SyncQueryOptions,
    response: Writable,
    checkpointMap: CheckpointMap,
    auth: AuthDto,
  ) {
    const upsertType = SyncEntityType.AssetSmartSearchV1;
    await streamUpserts(
      response,
      upsertType,
      this.syncRepository.assetSmartSearch.getUpserts({ ...options, ack: checkpointMap[upsertType] }, auth.user.id),
    );
  }

  // --------------------------------------------------------------------------
  // Album & Backfill Streams
  // --------------------------------------------------------------------------

  private async syncAlbumsV1(
    options: SyncQueryOptions,
    response: Writable,
    checkpointMap: CheckpointMap,
    replayLockedCoverAlbums = false,
  ) {
    const deleteType = SyncEntityType.AlbumDeleteV1;
    await streamDeletes(
      response,
      deleteType,
      this.syncRepository.album.getDeletes({ ...options, ack: checkpointMap[deleteType] }, true),
    );

    const upsertType = SyncEntityType.AlbumV1;
    const existingAck = checkpointMap[upsertType];
    if (
      replayLockedCoverAlbums &&
      existingAck &&
      typeof this.syncRepository.album.getOwnedLockedCoverUpserts === 'function'
    ) {
      for await (const {
        updateId: _updateId,
        ownerId,
        ...data
      } of this.syncRepository.album.getOwnedLockedCoverUpserts({ ...options, ack: existingAck }, true)) {
        if (!ownerId) {
          throw new Error('Album owner not found');
        }
        await send(response, {
          type: upsertType,
          ids: [existingAck.updateId],
          data: { ...data, description: data.description ?? '', ownerId },
        });
      }
    }

    await streamUpserts(
      response,
      upsertType,
      this.syncRepository.album.getUpserts({ ...options, ack: existingAck }, true),
      ({ ownerId, ...data }) => {
        if (!ownerId) {
          throw new Error('Album owner not found');
        }
        return { ...data, description: data.description ?? '', ownerId };
      },
    );
  }

  private async syncAlbumsV2(
    options: SyncQueryOptions,
    response: Writable,
    checkpointMap: CheckpointMap,
    replayLockedCoverAlbums = false,
  ) {
    const deleteType = SyncEntityType.AlbumDeleteV1;
    await streamDeletes(
      response,
      deleteType,
      this.syncRepository.album.getDeletes({ ...options, ack: checkpointMap[deleteType] }, true),
    );

    const upsertType = SyncEntityType.AlbumV2;
    const existingAck = checkpointMap[upsertType];
    if (
      replayLockedCoverAlbums &&
      existingAck &&
      typeof this.syncRepository.album.getOwnedLockedCoverUpserts === 'function'
    ) {
      for await (const {
        updateId: _updateId,
        ownerId: _ownerId,
        ...data
      } of this.syncRepository.album.getOwnedLockedCoverUpserts({ ...options, ack: existingAck })) {
        await send(response, {
          type: upsertType,
          ids: [existingAck.updateId],
          data: { ...data, description: data.description ?? '' },
        });
      }
    }

    await streamUpserts(
      response,
      upsertType,
      this.syncRepository.album.getUpserts({ ...options, ack: existingAck }),
      ({ ownerId: _ownerId, ...data }) => ({ ...data, description: data.description ?? '' }),
    );
  }

  private async syncAlbumsV3(
    options: SyncQueryOptions,
    response: Writable,
    checkpointMap: CheckpointMap,
    replayLockedCoverAlbums = false,
  ) {
    const bootstrapType = SyncEntityType.AlbumBootstrapV1;
    const checkpoint = checkpointMap[bootstrapType];
    const watermark = checkpoint?.updateId ?? options.nowId;
    const parsed = checkpoint && parseAssetBootstrapAck(toAck(checkpoint), bootstrapType);
    const bootstrappedBefore = checkpoint?.extraId === COMPLETE_ID;

    if (!bootstrappedBefore) {
      for await (const {
        bootstrapTimestamp,
        updateId: _eventId,
        ...data
      } of this.syncRepository.album.getTreeBootstrap({ ...options, nowId: watermark }, parsed?.cursor)) {
        await send(response, {
          type: SyncEntityType.AlbumV3,
          ackType: bootstrapType,
          ids: [watermark, encodeBootstrapCursor(bootstrapTimestamp, data.id)],
          data: withPartnerOrigin({ ...data, description: data.description ?? '' }),
        });
      }
      await sendEntityBackfillCompleteAck(response, bootstrapType, watermark);
    }

    const floor: SyncAck = { type: bootstrapType, updateId: watermark };
    const deleteType = SyncEntityType.AlbumDeleteV2;
    await streamDeletes(
      response,
      deleteType,
      this.syncRepository.album.getDeletes({ ...options, ack: checkpointMap[deleteType] ?? floor }),
    );

    const upsertType = SyncEntityType.AlbumV3;
    const replayAck: SyncAck = checkpointMap[upsertType] ?? floor;
    if (
      replayLockedCoverAlbums &&
      bootstrappedBefore &&
      typeof this.syncRepository.album.getOwnedLockedCoverTreeUpserts === 'function'
    ) {
      for await (const { updateId: _updateId, ...data } of this.syncRepository.album.getOwnedLockedCoverTreeUpserts({
        ...options,
        ack: replayAck,
      })) {
        await send(response, {
          type: upsertType,
          ids: [replayAck.updateId, replayAck.extraId ?? data.id],
          data: withPartnerOrigin({ ...data, description: data.description ?? '' }),
        });
      }
    }

    for await (const { updateId, ...data } of this.syncRepository.album.getTreeUpserts({
      ...options,
      ack: replayAck,
    })) {
      await send(response, {
        type: upsertType,
        ids: [updateId, data.id],
        data: withPartnerOrigin({ ...data, description: data.description ?? '' }),
      });
    }
  }

  private async *albumBackfills(
    options: SyncQueryOptions,
    response: Writable,
    context: { type: SyncEntityType; sessionId: string; checkpoint: SyncAck | undefined; end: SyncAck | undefined },
  ) {
    const { type, sessionId, checkpoint, end } = context;
    const albums = await this.syncRepository.album.getCreatedAfter({ ...options, afterCreateId: checkpoint?.updateId });
    if (!end) {
      if (albums.length > 0) {
        await this.upsertBackfillCheckpoint({ type, sessionId, createId: albums.at(-1)!.createId });
      }
      return;
    }
    for (const album of albums) {
      if (isEntityBackfillComplete(album.createId, checkpoint)) {
        continue;
      }
      yield {
        albumId: album.id,
        createId: album.createId,
        startId: getStartId(album.createId, checkpoint),
        endId: end.updateId,
      };
      await sendEntityBackfillCompleteAck(response, type, album.createId);
    }
  }

  private async syncAlbumUsersV1(
    options: SyncQueryOptions,
    response: Writable,
    checkpointMap: CheckpointMap,
    sessionId: string,
  ) {
    const deleteType = SyncEntityType.AlbumUserDeleteV1;
    await streamDeletes(
      response,
      deleteType,
      this.syncRepository.albumUser.getDeletes({ ...options, ack: checkpointMap[deleteType] }),
    );

    const backfillType = SyncEntityType.AlbumUserBackfillV1;
    const upsertType = SyncEntityType.AlbumUserV1;
    for await (const { albumId, createId, startId, endId } of this.albumBackfills(options, response, {
      type: backfillType,
      sessionId,
      checkpoint: checkpointMap[backfillType],
      end: checkpointMap[upsertType],
    })) {
      const backfill = this.syncRepository.albumUser.getBackfill(
        { ...options, afterUpdateId: startId, beforeUpdateId: endId },
        albumId,
      );
      for await (const { updateId, ...data } of backfill) {
        await send(response, { type: backfillType, ids: [createId, updateId], data });
      }
    }

    await streamUpserts(
      response,
      upsertType,
      this.syncRepository.albumUser.getUpserts({ ...options, ack: checkpointMap[upsertType] }),
    );
  }

  private async syncAlbumAssetsV2(
    options: SyncQueryOptions,
    response: Writable,
    checkpointMap: CheckpointMap,
    sessionId: string,
  ) {
    const backfillType = SyncEntityType.AlbumAssetBackfillV2;
    const updateType = SyncEntityType.AlbumAssetUpdateV2;
    const createType = SyncEntityType.AlbumAssetCreateV2;
    const createCheckpoint = checkpointMap[createType];

    for await (const { albumId, createId, startId, endId } of this.albumBackfills(options, response, {
      type: backfillType,
      sessionId,
      checkpoint: checkpointMap[backfillType],
      end: createCheckpoint,
    })) {
      const backfill = this.syncRepository.albumAsset.getBackfill(
        { ...options, afterUpdateId: startId, beforeUpdateId: endId },
        albumId,
        options.userId,
      );
      for await (const { updateId, ...data } of backfill) {
        await send(response, {
          type: backfillType,
          ids: [createId, updateId],
          data: mapAlbumSyncAsset(data, options.userId),
        });
      }
    }

    if (createCheckpoint) {
      await streamUpserts(
        response,
        updateType,
        this.syncRepository.albumAsset.getUpdates({ ...options, ack: checkpointMap[updateType] }, createCheckpoint),
        (data) => mapAlbumSyncAsset(data, options.userId),
      );
    }

    const creates = this.syncRepository.albumAsset.getCreates({ ...options, ack: createCheckpoint });
    let isFirst = true;
    for await (const { updateId, ...data } of creates) {
      if (isFirst) {
        await send(response, {
          type: SyncEntityType.SyncAckV1,
          data: {},
          ackType: SyncEntityType.AlbumAssetUpdateV2,
          ids: [options.nowId],
        });
        isFirst = false;
      }
      await send(response, { type: createType, ids: [updateId], data: mapAlbumSyncAsset(data, options.userId) });
    }
  }

  private async syncAlbumAssetExifsV1(
    options: SyncQueryOptions,
    response: Writable,
    checkpointMap: CheckpointMap,
    sessionId: string,
  ) {
    const backfillType = SyncEntityType.AlbumAssetExifBackfillV1;
    const updateType = SyncEntityType.AlbumAssetExifUpdateV1;
    const createType = SyncEntityType.AlbumAssetExifCreateV1;
    const createCheckpoint = checkpointMap[createType];

    for await (const { albumId, createId, startId, endId } of this.albumBackfills(options, response, {
      type: backfillType,
      sessionId,
      checkpoint: checkpointMap[backfillType],
      end: createCheckpoint,
    })) {
      const backfill = this.syncRepository.albumAssetExif.getBackfill(
        { ...options, afterUpdateId: startId, beforeUpdateId: endId },
        albumId,
        options.userId,
      );
      for await (const { updateId, ...data } of backfill) {
        await send(response, { type: backfillType, ids: [createId, updateId], data });
      }
    }

    if (createCheckpoint) {
      await streamUpserts(
        response,
        updateType,
        this.syncRepository.albumAssetExif.getUpdates({ ...options, ack: checkpointMap[updateType] }, createCheckpoint),
      );
    }

    const creates = this.syncRepository.albumAssetExif.getCreates({ ...options, ack: createCheckpoint });
    let isFirst = true;
    for await (const { updateId, ...data } of creates) {
      if (isFirst) {
        await send(response, {
          type: SyncEntityType.SyncAckV1,
          data: {},
          ackType: SyncEntityType.AlbumAssetExifUpdateV1,
          ids: [options.nowId],
        });
        isFirst = false;
      }
      await send(response, { type: createType, ids: [updateId], data });
    }
  }

  private async syncAlbumToAssetsV1(
    options: SyncQueryOptions,
    response: Writable,
    checkpointMap: CheckpointMap,
    sessionId: string,
  ) {
    const deleteType = SyncEntityType.AlbumToAssetDeleteV1;
    await streamDeletes(
      response,
      deleteType,
      this.syncRepository.albumToAsset.getDeletes({ ...options, ack: checkpointMap[deleteType] }),
    );

    const backfillType = SyncEntityType.AlbumToAssetBackfillV1;
    const upsertType = SyncEntityType.AlbumToAssetV1;
    for await (const { albumId, createId, startId, endId } of this.albumBackfills(options, response, {
      type: backfillType,
      sessionId,
      checkpoint: checkpointMap[backfillType],
      end: checkpointMap[upsertType],
    })) {
      const backfill = this.syncRepository.albumToAsset.getBackfill(
        { ...options, afterUpdateId: startId, beforeUpdateId: endId },
        albumId,
        options.userId,
      );
      for await (const { updateId, ...data } of backfill) {
        await send(response, { type: backfillType, ids: [createId, updateId], data });
      }
    }

    await streamUpserts(
      response,
      upsertType,
      this.syncRepository.albumToAsset.getUpserts({ ...options, ack: checkpointMap[upsertType] }),
    );
  }

  // --------------------------------------------------------------------------
  // Stacks, Reconciled Tag Streams, People, Faces & User Metadata
  // --------------------------------------------------------------------------

  private async syncStackV1(options: SyncQueryOptions, response: Writable, checkpointMap: CheckpointMap) {
    const deleteType = SyncEntityType.StackDeleteV1;
    await streamDeletes(
      response,
      deleteType,
      this.syncRepository.stack.getDeletes({ ...options, ack: checkpointMap[deleteType] }),
    );

    const upsertType = SyncEntityType.StackV1;
    await streamUpserts(
      response,
      upsertType,
      this.syncRepository.stack.getUpserts({ ...options, ack: checkpointMap[upsertType] }),
    );
  }

  private async syncTags(auth: AuthDto, response: Writable, kind: TagSyncKind) {
    const readPins = kind === 'pin' ? () => this.pins.get(auth) : undefined;
    const pending = await (readPins
      ? this.syncRepository.tag.reconcile(auth, kind, readPins)
      : this.syncRepository.tag.reconcile(auth, kind));

    const useBatch = typeof this.syncRepository.tag.prepareBatch === 'function';
    const isMemoryKind = kind === 'memory' || kind === 'memoryAsset';

    for (let offset = 0; offset < pending.length; offset += TAG_SYNC_PREPARE_BATCH_SIZE) {
      if (response.destroyed || response.writableEnded) {
        throw new ClientDisconnectedError();
      }
      const slice = pending.slice(offset, offset + TAG_SYNC_PREPARE_BATCH_SIZE);
      const items = useBatch
        ? await (readPins
            ? this.syncRepository.tag.prepareBatch(
                auth,
                kind,
                slice.map(({ eventId }) => eventId),
                readPins,
              )
            : this.syncRepository.tag.prepareBatch(
                auth,
                kind,
                slice.map(({ eventId }) => eventId),
              ))
        : (
            await Promise.all(
              slice.map(({ eventId }) =>
                readPins
                  ? this.syncRepository.tag.prepare(auth, kind, eventId, readPins)
                  : this.syncRepository.tag.prepare(auth, kind, eventId),
              ),
            )
          ).filter((item): item is NonNullable<typeof item> => item !== undefined);

      for (const item of items) {
        if (response.destroyed || response.writableEnded) {
          throw new ClientDisconnectedError();
        }
        await send(response, {
          type: item.type,
          ids: isMemoryKind ? [item.eventId, MEMORY_SYNC_ACK_VERSION] : [item.eventId],
          data: item.data as never,
        });
      }
    }
  }

  private async syncPeopleV1(options: SyncQueryOptions, response: Writable, checkpointMap: CheckpointMap) {
    const deleteType = SyncEntityType.PersonDeleteV1;
    await streamDeletes(
      response,
      deleteType,
      this.syncRepository.person.getDeletes({ ...options, ack: checkpointMap[deleteType] }),
    );

    const upsertType = SyncEntityType.PersonV1;
    await streamUpserts(
      response,
      upsertType,
      this.syncRepository.person.getUpserts({ ...options, ack: checkpointMap[upsertType] }),
    );
  }

  // Retained until AssetFacesV2 clients are retired.
  private async syncAssetFacesV2(options: SyncQueryOptions, response: Writable, checkpointMap: CheckpointMap) {
    const deleteType = SyncEntityType.AssetFaceDeleteV1;
    await streamDeletes(
      response,
      deleteType,
      this.syncRepository.assetFace.getDeletesV2({ ...options, ack: checkpointMap[deleteType] }),
    );

    const upsertType = SyncEntityType.AssetFaceV2;
    await streamUpserts(
      response,
      upsertType,
      this.syncRepository.assetFace.getUpsertsV2({ ...options, ack: checkpointMap[upsertType] }),
    );
  }

  private async syncAssetFacesV3(options: SyncQueryOptions, response: Writable, checkpointMap: CheckpointMap) {
    const deleteType = SyncEntityType.AssetFaceDeleteV1;
    await streamDeletes(
      response,
      deleteType,
      this.syncRepository.assetFace.getDeletesV3({ ...options, ack: checkpointMap[deleteType] }),
    );

    const upsertType = SyncEntityType.AssetFaceV3;
    await streamUpserts(
      response,
      upsertType,
      this.syncRepository.assetFace.getUpsertsV3({ ...options, ack: checkpointMap[upsertType] }),
    );
  }

  /**
   * FL-67: Locked people, pets, and tags are omitted from synced preferences unless the syncing
   * session is unlocked, matching `GET /users/me/preferences`.
   */
  private async syncUserMetadataV1(
    options: SyncQueryOptions,
    response: Writable,
    checkpointMap: CheckpointMap,
    auth: AuthDto,
  ) {
    const deleteType = SyncEntityType.UserMetadataDeleteV1;
    for await (const { id, ...data } of this.syncRepository.userMetadata.getDeletes({
      ...options,
      ack: checkpointMap[deleteType],
    })) {
      if (EXCLUDED_USER_METADATA_KEYS.has(data.key)) {
        continue;
      }
      await send(response, { type: deleteType, ids: [id], data });
    }

    const upsertType = SyncEntityType.UserMetadataV1;
    const revealLockedRules = !!auth.session?.hasElevatedPermission;
    for await (const { updateId, ...data } of this.syncRepository.userMetadata.getUpserts({
      ...options,
      ack: checkpointMap[upsertType],
    })) {
      if (EXCLUDED_USER_METADATA_KEYS.has(data.key)) {
        continue;
      }
      // FL-1745: strip server-only preference keys (e.g., download pause state) before streaming.
      const preferences =
        data.key === UserMetadataKey.Preferences ? withoutServerOnlyPreferences(data.value) : data.value;
      const visible =
        data.key === UserMetadataKey.Preferences && !revealLockedRules
          ? { ...data, value: withoutStoredLockedRuleIds(preferences) }
          : { ...data, value: preferences };
      await send(response, { type: upsertType, ids: [updateId], data: visible });
    }
  }

  private async upsertBackfillCheckpoint({
    type,
    sessionId,
    createId,
  }: {
    type: SyncEntityType;
    sessionId: string;
    createId: string;
  }) {
    await this.syncCheckpointRepository.upsertAll([
      {
        type,
        sessionId,
        ack: toAck({ type, updateId: createId, extraId: COMPLETE_ID }),
      },
    ]);
  }
}
