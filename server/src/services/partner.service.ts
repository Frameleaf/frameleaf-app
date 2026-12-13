import { BadRequestException, ForbiddenException, Inject, Injectable } from '@nestjs/common';
import type { AuthDto } from 'src/dtos/auth.dto.js';
import { Partner } from 'src/database.js';
import {
  PartnerCreateDto,
  PartnerResponseDto,
  PartnerScopeDto,
  PartnerScopeEstimateResponseDto,
  PartnerScopeResponseDto,
  PartnerScopeUpdateDto,
  PartnerSearchDto,
  PartnerUpdateDto,
} from 'src/dtos/partner.dto.js';
import { mapUser } from 'src/dtos/user.dto.js';
import { AccountEventAction, AssetVisibility, Permission, PushEventType } from 'src/enum.js';
import { PartnerDirection, PartnerIds } from 'src/repositories/partner.repository.js';
import { BaseService } from 'src/services/base.service.js';
import { LockedEncryptionService } from 'src/services/locked-encryption.service.js';
import { startPartnerBackfill, stopPartnerSharing } from 'src/services/partner-copy.service.js';
import { CHILD_GUARDIAN_PARTNER_MESSAGE, CHILD_PARTNER_MESSAGE, isChildAccount } from 'src/utils/account-kind.js';
import {
  type PartnerScopeChoice,
  canonicalPartnerScope,
  partnerScopeChoosesAnything,
} from 'src/utils/partner-scope.js';

@Injectable()
export class PartnerService extends BaseService {
  /** FL-721 (spec §6.2): partner entries and grants on encrypted Locked items follow the partnership. */
  @Inject(LockedEncryptionService)
  private lockedEncryption!: LockedEncryptionService;

  async create(auth: AuthDto, { sharedWithId, scope: scopeDto }: PartnerCreateDto): Promise<PartnerResponseDto> {
    // a library shared with its own owner would start copying every item back into that same library
    // UUIDs compare without case, as the database compares them
    if (sharedWithId.toLowerCase() === auth.user.id.toLowerCase()) {
      throw new BadRequestException('Cannot share your library with yourself');
    }
    // FL-814: a child's library goes to their guardians only
    if (isChildAccount(auth.user) && !(await this.userRepository.isGuardian(sharedWithId, auth.user.id))) {
      throw new ForbiddenException(CHILD_PARTNER_MESSAGE);
    }
    await this.requireUnlockedToShare(auth);
    const partnerId: PartnerIds = { sharedById: auth.user.id, sharedWithId };
    const exists = await this.partnerRepository.get(partnerId);
    if (exists) {
      throw new BadRequestException(`Partner already exists`);
    }

    const user = await this.userRepository.get(sharedWithId, {});
    if (!user) {
      this.logger.debug('Partner creation failed: user not found');
      throw new BadRequestException('Invalid user');
    }
    // FL-774: checked before anything is shared, so a refused scope never starts an Everything copy
    const scope = scopeDto ? await this.resolveScope(auth.user.id, scopeDto) : null;

    // FL-784: the partnership and its scope are saved together, or neither is
    const partner = scope
      ? await this.partnerRepository.createWithScope(partnerId, scope)
      : await this.partnerRepository.create(partnerId);
    // FL-326: the partner receives their own copies of this library
    await startPartnerBackfill(
      { partnerOrigin: this.partnerOriginRepository, job: this.jobRepository },
      auth.user.id,
      sharedWithId,
    );
    await this.lockedEncryption.onPartnershipStarted(auth.user.id, sharedWithId);
    await this.recordAccountEvent({
      userId: auth.user.id,
      sessionId: auth.session?.id ?? null,
      action: AccountEventAction.PartnerAdded,
      subject: user.name,
    });
    // FL-228: the new partner gained access to this library
    await this.eventRepository.emit('PushNotify', {
      type: PushEventType.AccessChanged,
      userIds: [sharedWithId],
      title: 'Access changed',
      body: `${auth.user.name} shared their library with you`,
      systemTemplate: { version: 1, key: 'partner-added', args: { senderName: auth.user.name } },
      data: { partnerId: auth.user.id, change: 'partner-added' },
    });
    return { ...this.mapPartner(partner, PartnerDirection.SharedBy), scope: await this.mapScope(auth.user.id, scope) };
  }

  /** FL-774: what the caller's library sends to this partner, and how many items that is now. */
  async getScope(auth: AuthDto, sharedWithId: string): Promise<PartnerScopeResponseDto> {
    const partnerId = await this.requireOwnPartnership(auth, sharedWithId);
    const scope = (await this.partnerRepository.getScope(partnerId)) ?? null;
    const { count, locked } = await this.partnerRepository.countInScope(auth.user.id, scope);
    return { ...(await this.mapScope(auth.user.id, scope)), count, ...this.lockedCount(auth, locked) };
  }

  /**
   * FL-774: change what the caller's library sends to this partner. Only the owner changes it: this always names the
   * caller's own partnership. Widening copies the newly matching items; narrowing stops further copies and leaves the
   * partner every copy already received.
   */
  async updateScope(auth: AuthDto, sharedWithId: string, dto: PartnerScopeUpdateDto): Promise<PartnerScopeResponseDto> {
    const partnerId = await this.requireOwnPartnership(auth, sharedWithId);
    await this.requireNotGuardianOfChild(auth, sharedWithId);
    // FL-784: a wider scope sends Locked items too, so it asks what sharing the library asks
    await this.requireUnlockedToShare(auth);
    const existing = (await this.partnerRepository.getScope(partnerId)) ?? null;
    const scope = await this.resolveScope(auth.user.id, dto, existing);
    await this.partnerRepository.setScope(partnerId, scope);
    // the backfill walks again under the new scope; items already copied are skipped
    await startPartnerBackfill(
      { partnerOrigin: this.partnerOriginRepository, job: this.jobRepository },
      auth.user.id,
      sharedWithId,
    );
    return this.getScope(auth, sharedWithId);
  }

  /** FL-774: how many of the caller's items a scope would send now, before it is saved (adding a partner too). */
  async estimateScope(auth: AuthDto, dto: PartnerScopeUpdateDto): Promise<PartnerScopeEstimateResponseDto> {
    const scope = await this.resolveScope(auth.user.id, dto);
    const { count, locked } = await this.partnerRepository.countInScope(auth.user.id, scope);
    return { count, ...this.lockedCount(auth, locked) };
  }

  async remove(auth: AuthDto, sharedWithId: string): Promise<void> {
    const partnerId: PartnerIds = { sharedById: auth.user.id, sharedWithId };
    const partner = await this.partnerRepository.get(partnerId);
    if (!partner) {
      throw new BadRequestException('Partner not found');
    }
    await this.requireNotGuardianOfChild(auth, sharedWithId);

    // FL-833: the legacy release behind it is revoked with the row; FL-326: the former partner keeps every copy
    // received, following and new copies stop; Locked grants end
    await this.lockedEncryption.removePartnership(auth.user.id, sharedWithId, () =>
      stopPartnerSharing({ partnerOrigin: this.partnerOriginRepository }, auth.user.id, sharedWithId),
    );
    await this.recordAccountEvent({
      userId: auth.user.id,
      sessionId: auth.session?.id ?? null,
      action: AccountEventAction.PartnerRemoved,
      subject: partner.sharedWith?.name ?? 'Someone',
    });

    // FL-54: revocation takes effect on open pages too. Access is always checked live on the server,
    // so this only tells the clients to drop what they already loaded (timeline months, the partner
    // page, an open viewer) instead of showing it until the next reload.
    for (const userId of [sharedWithId, auth.user.id]) {
      this.websocketRepository.clientSend('PartnerRevokeV1', userId, partnerId);
    }
    // FL-228: the former partner's access ended
    await this.eventRepository.emit('PushNotify', {
      type: PushEventType.AccessChanged,
      userIds: [sharedWithId],
      title: 'Access changed',
      body: `${auth.user.name} stopped sharing their library with you`,
      systemTemplate: { version: 1, key: 'partner-removed', args: { senderName: auth.user.name } },
      data: { partnerId: auth.user.id, change: 'partner-removed' },
    });
  }

  async search(auth: AuthDto, { direction, withReceivedCount }: PartnerSearchDto): Promise<PartnerResponseDto[]> {
    const partners = await this.partnerRepository.getAll(auth.user.id);
    const key = direction === PartnerDirection.SharedBy ? 'sharedById' : 'sharedWithId';
    const mine = partners
      .filter((partner): partner is Partner => !!(partner.sharedBy && partner.sharedWith)) // Filter out soft deleted users
      .filter((partner) => partner[key] === auth.user.id);
    // FL-784: what the caller already holds from each partner; only the receiving side is told, only about
    // copies in their own library, and only when the caller asks (it counts every copy they hold)
    const received =
      withReceivedCount && direction === PartnerDirection.SharedWith && mine.length > 0
        ? await this.partnerOriginRepository.countReceivedCopies(
            auth.user.id,
            mine.map((partner) => partner.sharedById),
          )
        : undefined;
    // FL-326: how far the first copy of the library shared this way has come (the partner card)
    return Promise.all(
      mine.map(async (partner) => {
        const backfill = await this.partnerOriginRepository.getBackfill(partner.sharedById, partner.sharedWithId);
        // FL-774: the owner's choice; a partner sees what they receive, read-only
        const scope = (await this.partnerRepository.getScope(partner)) ?? null;
        return {
          ...this.mapPartner(partner, direction),
          backfill: backfill ? { state: backfill.state, total: backfill.total, done: backfill.done } : null,
          scope: await this.mapScope(partner.sharedById, scope),
          ...(received ? { receivedCount: received.get(partner.sharedById) ?? 0 } : {}),
        };
      }),
    );
  }

  /** FL-326: a partnership has no settings left; this answers the partner who shares with the caller. */
  async update(auth: AuthDto, partnerUserId: string, _dto: PartnerUpdateDto): Promise<PartnerResponseDto> {
    await this.requireAccess({ auth, permission: Permission.PartnerUpdate, ids: [partnerUserId] });
    const partner = await this.partnerRepository.get({ sharedById: partnerUserId, sharedWithId: auth.user.id });
    if (!partner?.sharedBy || !partner.sharedWith) {
      throw new BadRequestException('Partner not found');
    }
    return this.mapPartner(partner as Partner, PartnerDirection.SharedWith);
  }

  /**
   * Sharing a library sends its Locked items too: an account with a PIN or Locked items shares, or changes what
   * it shares, only from a session unlocked with the PIN.
   */
  private async requireUnlockedToShare(auth: AuthDto) {
    if (auth.session?.hasElevatedPermission) {
      return;
    }
    const credentials = await this.userRepository.getForPinCode(auth.user.id);
    const locked = await this.assetRepository.getStatistics(auth.user.id, { visibility: AssetVisibility.Locked });
    if (credentials.pinCode || Object.values(locked).some((count) => Number(count) > 0)) {
      throw new ForbiddenException('Unlock your session before sharing your library');
    }
  }

  /**
   * FL-784: how many of the counted items are Locked is said only to a session unlocked with the PIN, as the
   * library's own Locked count is; otherwise counting scope by scope would show where Locked items sit.
   */
  private lockedCount(auth: AuthDto, locked: number): { lockedCount?: number } {
    return auth.session?.hasElevatedPermission ? { lockedCount: locked } : {};
  }

  /** FL-814: a child cannot end, or narrow, sharing everything with a guardian. */
  private async requireNotGuardianOfChild(auth: AuthDto, sharedWithId: string) {
    if (isChildAccount(auth.user) && (await this.userRepository.isGuardian(sharedWithId, auth.user.id))) {
      throw new ForbiddenException(CHILD_GUARDIAN_PARTNER_MESSAGE);
    }
  }

  private async requireOwnPartnership(auth: AuthDto, sharedWithId: string): Promise<PartnerIds> {
    const partnerId: PartnerIds = { sharedById: auth.user.id, sharedWithId };
    if (!(await this.partnerRepository.get(partnerId))) {
      throw new BadRequestException('Partner not found');
    }
    return partnerId;
  }

  /** A scope as saved: Everything is `null`. Only the owner's own albums and people can be chosen. */
  private async resolveScope(
    ownerId: string,
    dto: PartnerScopeUpdateDto,
    existing: PartnerScopeChoice | null = null,
  ): Promise<PartnerScopeChoice | null> {
    if (dto.mode === 'everything') {
      return null;
    }
    const scope = canonicalPartnerScope({
      sinceDate: dto.sinceDate ?? null,
      albumIds: dto.albumIds ?? [],
      personIds: dto.personIds ?? [],
      folders: dto.folders ?? [],
    });
    if (!partnerScopeChoosesAnything(scope)) {
      throw new BadRequestException('Choose at least one album, person, folder or date');
    }
    if (scope.folders.some((folder) => !folder.startsWith('/'))) {
      throw new BadRequestException('Choose folders from your library');
    }
    const labels = await this.partnerRepository.getScopeLabels(ownerId, scope);
    const allowedAlbums = new Set([...labels.albums.map(({ id }) => id), ...(existing?.albumIds ?? [])]);
    const allowedPeople = new Set([...labels.people.map(({ id }) => id), ...(existing?.personIds ?? [])]);
    if (scope.albumIds.some((id) => !allowedAlbums.has(id)) || scope.personIds.some((id) => !allowedPeople.has(id))) {
      throw new BadRequestException('Choose only your own albums and people');
    }
    return scope;
  }

  private async mapScope(ownerId: string, scope: PartnerScopeChoice | null): Promise<PartnerScopeDto> {
    if (!scope) {
      return { mode: 'everything', sinceDate: null, albums: [], people: [], folders: [] };
    }
    const { albums, people } = await this.partnerRepository.getScopeLabels(ownerId, scope);
    const albumById = new Map(albums.map((item) => [item.id, item]));
    const personById = new Map(people.map((item) => [item.id, item]));
    return {
      mode: 'chosen',
      sinceDate: scope.sinceDate,
      albums: scope.albumIds.map((id) => albumById.get(id) ?? { id, name: '' }),
      people: scope.personIds.map((id) => personById.get(id) ?? { id, name: '' }),
      folders: scope.folders,
    };
  }

  private mapPartner(partner: Partner, direction: PartnerDirection): PartnerResponseDto {
    // this is opposite to return the non-me user of the "partner"
    const sharedUser = direction === PartnerDirection.SharedBy ? partner.sharedWith : partner.sharedBy;
    return mapUser(sharedUser);
  }
}
