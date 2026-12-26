import { Injectable } from '@nestjs/common';
import type { HiddenContentFilter } from 'src/utils/hidden-content.js';
import { AssetLockReason, AssetVisibility } from 'src/enum.js';
import { BaseService } from 'src/services/base.service.js';
import { PartnerLockedNoticeService } from 'src/services/partner-locked-notice.service.js';
import { getPreferences } from 'src/utils/preferences.js';

export type PartnerLockInput = {
  /** The item the copy was made from, owned by `sourceOwnerId` (the sharing partner). */
  sourceAssetId: string;
  sourceOwnerId: string;
  /** The recipient's copy. */
  targetAssetId: string;
  targetOwnerId: string;
  /**
   * Shared Space copies: a sensitive source locks its copy even without a lock of its own ("hide flagged photos" is
   * off). A partner's copy of one stays as visible as the source and only keeps the sensitive flag.
   */
  lockSensitive?: boolean;
};

/**
 * Locked sharing for partner copies (FL-326, spec §4.9). Replaces the FL-137 partner-sync path that sent
 * a partner's Locked items with their metadata blanked: the recipient now gets a real copy that is locked
 * in their own library, so only their own PIN (an elevated session) shows it, like any of their own
 * Locked items.
 *
 * A copy is locked when its source is:
 * - locked (an `asset_lock` record): the copy gets the same reason;
 * - hidden by the partner's Locked rules (suppressed people and tags): the copy is locked as `marked`,
 *   because the rule is the partner's preference and never becomes the recipient's;
 * - sensitive, for a Shared Space copy only (`lockSensitive`): the copy is locked as `detected`.
 *
 * While the copy follows its source (its owner never changed its visibility), a later lock or unlock of
 * the source carries over (`mirrorLockedState` from propagation). A recipient without a PIN cannot open
 * the copy and gets the one-time notice (`PartnerLockedNoticeService`).
 */
@Injectable()
export class PartnerLockService extends BaseService {
  /**
   * The lock a copy of this source must carry, decided before the copy exists so it can be inserted
   * already locked (never visible without the recipient's PIN, even for a moment or after a failed step).
   */
  async getCopyLockReason(
    input: Pick<PartnerLockInput, 'sourceAssetId' | 'sourceOwnerId' | 'lockSensitive'>,
  ): Promise<AssetLockReason | undefined> {
    const [lock] = await this.assetRepository.getLockReasons([input.sourceAssetId]);
    if (lock) {
      return lock.reason;
    }
    if (await this.isHiddenByRules(input)) {
      return AssetLockReason.Marked;
    }
    if (!input.lockSensitive) {
      return;
    }
    const source = await this.assetRepository.getById(input.sourceAssetId);
    if (source?.is_nsfw) {
      return AssetLockReason.Detected;
    }
    return source?.visibility === AssetVisibility.Locked ? AssetLockReason.Marked : undefined;
  }

  /** Flag the recipient's one-time "set a PIN" notice for a copy that arrived locked. */
  async noteLockedCopy(targetOwnerId: string): Promise<void> {
    await BaseService.create(PartnerLockedNoticeService, this).noteLockedCopy(targetOwnerId);
  }

  async mirrorLockedState(input: PartnerLockInput): Promise<'locked' | 'unlocked' | 'unchanged'> {
    const { targetAssetId, targetOwnerId } = input;
    const targetLocks = await this.assetRepository.getLockReasons([targetAssetId]);
    const targetLock = targetLocks.find(({ assetId }) => assetId === targetAssetId);
    const reason = await this.getCopyLockReason(input);
    if (reason && !targetLock) {
      await this.assetRepository.lock([targetAssetId], reason, null);
      await this.eventRepository.emit('HouseholdFeedAssets', { assetIds: [targetAssetId] });
      await BaseService.create(PartnerLockedNoticeService, this).noteLockedCopy(targetOwnerId);
      return 'locked';
    }
    // a lock somebody made is theirs, also one a stack they locked passed on to the copy
    if (!reason && targetLock && !targetLock.lockedBy) {
      // the copy's own sensitive verdict outlives a source that has none
      if (input.lockSensitive && (await this.assetRepository.getById(targetAssetId))?.is_nsfw) {
        return 'unchanged';
      }
      await this.assetRepository.unlock([targetAssetId]);
      await this.eventRepository.emit('HouseholdFeedAssets', { assetIds: [targetAssetId] });
      return 'unlocked';
    }
    return 'unchanged';
  }

  /** Whether the source owner's Locked rules hide the source item. */
  private async isHiddenByRules({
    sourceAssetId,
    sourceOwnerId,
  }: Pick<PartnerLockInput, 'sourceAssetId' | 'sourceOwnerId'>): Promise<boolean> {
    const hidden = await this.getHiddenByRules(sourceOwnerId, [sourceAssetId]);
    return hidden.has(sourceAssetId);
  }

  /** Which of an owner's items their Locked rules hide. */
  async getHiddenByRules(ownerId: string, assetIds: string[]): Promise<Set<string>> {
    const metadata = (await this.userRepository.getMetadata(ownerId)) ?? [];
    const suppression = getPreferences(metadata).privacy.suppression;
    const filter: HiddenContentFilter = {
      userId: ownerId,
      includeNsfw: false,
      tagIds: suppression.tagIds,
      personIds: suppression.personIds,
      petIds: suppression.petIds,
      scope: suppression.scope,
    };
    return this.assetRepository.getHiddenContentAssetIds(assetIds, { hiddenContent: filter });
  }
}
