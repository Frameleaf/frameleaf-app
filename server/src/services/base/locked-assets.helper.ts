import { ConflictException } from '@nestjs/common';
import type { Transaction } from 'kysely';
import type { StorageCore } from 'src/cores/storage.core.js';
import type { AuthDto } from 'src/dtos/auth.dto.js';
import type { SystemConfig } from 'src/dtos/config.dto.js';
import type { AssetRepository } from 'src/repositories/asset.repository.js';
import type { CryptoRepository } from 'src/repositories/crypto.repository.js';
import type { EventRepository } from 'src/repositories/event.repository.js';
import type { JobRepository } from 'src/repositories/job.repository.js';
import type { LoggingRepository } from 'src/repositories/logging.repository.js';
import type { MediaRepository } from 'src/repositories/media.repository.js';
import type { PartnerOriginRepository } from 'src/repositories/partner-origin.repository.js';
import type { PersonRepository } from 'src/repositories/person.repository.js';
import type { SessionRepository } from 'src/repositories/session.repository.js';
import type { UserRepository } from 'src/repositories/user.repository.js';
import type { ClientEventMap, WebsocketRepository } from 'src/repositories/websocket.repository.js';
import type { DB } from 'src/schema/index.js';
import type { JobItem } from 'src/types.js';
import type { SubAlbumAccessChange } from 'src/utils/album-subtree.js';
import { mapAsset } from 'src/dtos/asset-response.dto.js';
import { AssetLockReason, AssetVisibility, JobName, LibraryScope } from 'src/enum.js';
import { AssetOriginField } from 'src/repositories/partner-origin.repository.js';
import { queueReleasedPersonThumbnails } from 'src/utils/cover-references.js';
import { hasHiddenContentFilter } from 'src/utils/hidden-content.js';
import { queueLockedSealFor } from 'src/utils/locked-seal-queue.js';
import { isLockedRow } from 'src/utils/locked.js';
import { getPreferences } from 'src/utils/preferences.js';
import { replaceLockedProfileImages } from 'src/utils/profile-image.js';

export type OwnAssetEvent =
  'on_asset_update' | 'LibraryAssetUpdateV1' | 'on_upload_success' | 'AssetUploadReadyV2' | 'AssetEditReadyV2';

export type OwnAssetAudience = {
  ownerId: string;
  withheld: Set<string>;
  elevatedSessionIds: string[];
};

export interface LockedAssetsDeps {
  assetRepository: AssetRepository;
  partnerOriginRepository: PartnerOriginRepository;
  personRepository: PersonRepository;
  jobRepository: JobRepository;
  eventRepository: EventRepository;
  userRepository: UserRepository;
  sessionRepository: SessionRepository;
  websocketRepository: WebsocketRepository;
  mediaRepository: MediaRepository;
  cryptoRepository: CryptoRepository;
  storageCore: StorageCore;
  logger: LoggingRepository;
  getConfig: (options: { withCache: boolean }) => Promise<SystemConfig>;
  afterAssetsLocked?: (assetIds: string[], sequenced?: boolean) => Promise<void>;
  notifyAssetsUpdated?: (assetIds: string[], ownerId: string) => Promise<void>;
  replaceLockedProfileImages?: () => Promise<void>;
  getOwnAssetAudience?: (
    ownerId: string,
    assets: { id: string; isLocked?: boolean | null; visibility?: string | null }[],
  ) => Promise<OwnAssetAudience>;
  sendOwnAssetEvent?: <T extends OwnAssetEvent>(
    audience: OwnAssetAudience,
    event: T,
    assetId: string,
    ...data: ClientEventMap[T]
  ) => void;
}

/** Locks a user's assets (and lock groups) atomically, recording edits and running post-lock follow-up independently. */
export async function lockOwnerAssets(
  deps: LockedAssetsDeps,
  userId: string,
  ids: string[],
  recordEdit: (visibilityIds: string[]) => Promise<void>,
  withLock?: (tx: Transaction<DB>) => Promise<unknown>,
): Promise<void> {
  const initialGroupIds = await deps.assetRepository.findLockGroupIds(ids);
  const admitted = new Set(initialGroupIds);

  const { locked, visibilityIds } = await deps.partnerOriginRepository.withOriginEdit(
    'asset',
    initialGroupIds,
    [],
    async (tx) => {
      const lockedIds = await deps.assetRepository.lock(ids, AssetLockReason.Marked, userId);
      const currentGroupIds = await deps.assetRepository.findLockGroupIds(ids);
      if (currentGroupIds.some((id) => !admitted.has(id))) {
        throw new ConflictException('Lock group changed; retry the update');
      }

      await deps.partnerOriginRepository.markOverridden(
        'asset',
        currentGroupIds,
        [AssetOriginField.Visibility],
        userId,
      );
      if (tx) {
        await withLock?.(tx);
      }

      return { locked: lockedIds, visibilityIds: currentGroupIds };
    },
  );

  let firstError: unknown;
  try {
    await recordEdit(visibilityIds);
  } catch (error) {
    firstError = error;
  }

  if (locked.length > 0) {
    try {
      if (deps.afterAssetsLocked) {
        await deps.afterAssetsLocked(locked);
      } else {
        await handleAssetsLocked(deps, locked);
      }

      if (deps.notifyAssetsUpdated) {
        await deps.notifyAssetsUpdated(locked, userId);
      } else {
        await broadcastAssetsUpdated(deps, locked, userId);
      }
    } catch (error) {
      firstError ??= error;
    }
  }

  if (firstError) {
    throw firstError;
  }
}

/** Runs post-commit work after assets enter the Locked folder: covers, profile photos, sealing, and events. */
export async function handleAssetsLocked(
  deps: Pick<
    LockedAssetsDeps,
    | 'personRepository'
    | 'jobRepository'
    | 'assetRepository'
    | 'eventRepository'
    | 'mediaRepository'
    | 'cryptoRepository'
    | 'storageCore'
    | 'userRepository'
    | 'logger'
    | 'getConfig'
    | 'replaceLockedProfileImages'
  >,
  assetIds: string[],
  sequenced = false,
): Promise<void> {
  await queueReleasedPersonThumbnails({ person: deps.personRepository, job: deps.jobRepository }, assetIds);

  if (deps.replaceLockedProfileImages) {
    await deps.replaceLockedProfileImages();
  } else {
    await refreshLockedProfileImages(deps);
  }

  const encryptedItems = await deps.assetRepository.getLockedEncryptionItems(assetIds);
  const sealable = encryptedItems.filter(({ pending }) => !pending);
  if (sealable.length > 0) {
    await deps.jobRepository.queueAll(sealable.map(({ id }) => ({ name: JobName.LockedSeal, data: { id } })));
  }

  if (!sequenced) {
    await deps.eventRepository.emit('AssetLocked', { assetIds });
  }
}

/** Queues re-sealing for newly generated derived files belonging to encrypted Locked assets. */
export async function enqueueLockedSeal(
  deps: Pick<LockedAssetsDeps, 'assetRepository' | 'jobRepository' | 'logger'>,
  assetIds: string[],
): Promise<void> {
  await queueLockedSealFor({ asset: deps.assetRepository, job: deps.jobRepository, logger: deps.logger }, assetIds);
}

async function enqueueGuardianCopies(
  deps: Pick<LockedAssetsDeps, 'userRepository' | 'jobRepository'>,
  assetIds: string[],
  ownerId: string,
): Promise<void> {
  if (assetIds.length === 0) {
    return;
  }

  const guardianIds = (await deps.userRepository.getGuardianIds(ownerId)) ?? [];
  const copyJobs: JobItem[] = guardianIds.flatMap((targetOwnerId) =>
    assetIds.map((sourceAssetId) => ({
      name: JobName.PartnerCopyAsset as const,
      data: { sourceAssetId, targetOwnerId, partnerSharedById: ownerId },
    })),
  );

  if (copyJobs.length > 0) {
    await deps.jobRepository.queueAll(copyJobs);
  }
}

/** Runs post-commit work after assets leave the Locked folder: feed refresh, guardian copies, and unseal sweeps. */
export async function handleAssetsUnlocked(
  deps: Pick<LockedAssetsDeps, 'eventRepository' | 'userRepository' | 'assetRepository' | 'jobRepository'>,
  assetIds: string[],
  ownerId: string,
): Promise<void> {
  await deps.eventRepository.emit('HouseholdFeedAssets', { assetIds });
  await enqueueGuardianCopies(deps, assetIds, ownerId);

  const pendingOwners = new Set(
    (await deps.assetRepository.getLockedEncryptionItems(assetIds))
      .filter(({ pending }) => pending)
      .map((item) => item.ownerId),
  );
  for (const userId of pendingOwners) {
    await deps.jobRepository.queue({ name: JobName.LockedSweep, data: { userId } });
  }
}

/** Computes which owner assets must be restricted to unlocked (elevated) websocket sessions. */
export async function computeOwnAssetAudience(
  deps: Pick<LockedAssetsDeps, 'userRepository' | 'assetRepository' | 'sessionRepository'>,
  ownerId: string,
  assets: { id: string; isLocked?: boolean | null; visibility?: string | null }[],
): Promise<OwnAssetAudience> {
  const withheld = new Set<string>();
  const unlockedIds: string[] = [];

  for (const asset of assets) {
    if (isLockedRow(asset)) {
      withheld.add(asset.id);
    } else {
      unlockedIds.push(asset.id);
    }
  }

  if (unlockedIds.length > 0) {
    const metadata = (await deps.userRepository.getMetadata(ownerId)) ?? [];
    const { suppression } = getPreferences(metadata).privacy;
    const hiddenContent = {
      userId: ownerId,
      includeNsfw: false,
      tagIds: suppression.tagIds,
      personIds: suppression.personIds,
      petIds: suppression.petIds,
      scope: suppression.scope,
    };

    if (hasHiddenContentFilter(hiddenContent)) {
      const hiddenIds = (await deps.assetRepository.getHiddenContentAssetIds(unlockedIds, { hiddenContent })) ?? [];
      for (const id of hiddenIds) {
        withheld.add(id);
      }
    }
  }

  const elevatedSessionIds = withheld.size > 0 ? ((await deps.sessionRepository.getElevatedIds(ownerId)) ?? []) : [];

  return { ownerId, withheld, elevatedSessionIds };
}

/**
 * What an unlocked session is told of an item a Locked rule hides: the same item, marked `hiddenByRules` as the
 * timeline marks it (FL-2513), so a live update never makes it look like one that may be shown or sent.
 */
export const markHiddenByRules = <T>(payload: T): T =>
  typeof payload === 'object' &&
  payload !== null &&
  'visibility' in payload &&
  payload.visibility !== AssetVisibility.Locked
    ? { ...payload, hiddenByRules: true }
    : payload;

/** Dispatches an owner asset websocket event to the appropriate elevated or general session audience. */
export function dispatchOwnAssetEvent<T extends OwnAssetEvent>(
  deps: Pick<LockedAssetsDeps, 'websocketRepository'>,
  audience: OwnAssetAudience,
  event: T,
  assetId: string,
  ...data: ClientEventMap[T]
): void {
  if (!audience.withheld.has(assetId)) {
    deps.websocketRepository.clientSend(event, audience.ownerId, ...data);
    return;
  }

  const marked = data.map((payload) => markHiddenByRules(payload)) as ClientEventMap[T];
  deps.websocketRepository.clientSend(event, audience.elevatedSessionIds, ...marked);
  deps.websocketRepository.clientSendExcept('on_asset_hidden', audience.ownerId, audience.elevatedSessionIds, assetId);
}

/** Broadcasts updated asset payloads to the owner's open websocket sessions using Locked visibility rules. */
export async function broadcastAssetsUpdated(
  deps: Pick<
    LockedAssetsDeps,
    | 'assetRepository'
    | 'userRepository'
    | 'sessionRepository'
    | 'websocketRepository'
    | 'getOwnAssetAudience'
    | 'sendOwnAssetEvent'
  >,
  assetIds: string[],
  ownerId: string,
): Promise<void> {
  if (assetIds.length === 0) {
    return;
  }

  const assets = (await deps.assetRepository.getByIdsWithAllRelationsButStacks(assetIds, ownerId)) ?? [];
  const audience = deps.getOwnAssetAudience
    ? await deps.getOwnAssetAudience(ownerId, assets)
    : await computeOwnAssetAudience(deps, ownerId, assets);

  for (const asset of assets) {
    const event: OwnAssetEvent =
      asset.libraryScope === LibraryScope.Design ? 'LibraryAssetUpdateV1' : 'on_asset_update';
    const dto = mapAsset(asset, { auth: { user: { id: ownerId } } as AuthDto });

    if (deps.sendOwnAssetEvent) {
      deps.sendOwnAssetEvent(audience, event, asset.id, dto);
    } else {
      dispatchOwnAssetEvent(deps, audience, event, asset.id, dto);
    }
  }
}

/** Notifies affected users and emits removal events for propagated sub-album access changes. */
export async function broadcastSubAlbumAccess(
  deps: Pick<LockedAssetsDeps, 'websocketRepository' | 'eventRepository'>,
  auth: { user: { id: string } },
  changes: SubAlbumAccessChange[],
): Promise<void> {
  for (const { albumId, userId, role } of changes) {
    for (const recipient of new Set([userId, auth.user.id])) {
      deps.websocketRepository.clientSend('AlbumUserUpdateV1', recipient, { albumId, userId, role });
    }

    if (role === null) {
      await deps.eventRepository.emit('AlbumUserRemove', {
        albumId,
        userId,
        removedById: auth.user.id,
        viaParent: true,
      });
    }
  }
}

/** Replaces profile pictures derived from newly Locked assets. */
export async function refreshLockedProfileImages(
  deps: Pick<
    LockedAssetsDeps,
    'mediaRepository' | 'cryptoRepository' | 'storageCore' | 'userRepository' | 'jobRepository' | 'logger' | 'getConfig'
  >,
): Promise<void> {
  await replaceLockedProfileImages(
    {
      media: deps.mediaRepository,
      crypto: deps.cryptoRepository,
      storageCore: deps.storageCore,
      user: deps.userRepository,
      job: deps.jobRepository,
      logger: deps.logger,
    },
    () => deps.getConfig({ withCache: true }),
  );
}
