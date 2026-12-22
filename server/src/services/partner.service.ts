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
import { PartnerBackfillState, type PartnerOriginRepository } from 'src/repositories/partner-origin.repository.js';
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

const EVERYTHING_SCOPE_DTO: PartnerScopeDto = {
  mode: 'everything',
  sinceDate: null,
  albums: [],
  people: [],
  folders: [],
};

const toPartnerUserDto = (record: Partner, direction: PartnerDirection): PartnerResponseDto => {
  const counterpart = direction === PartnerDirection.SharedBy ? record.sharedWith : record.sharedBy;
  return mapUser(counterpart);
};

const formatLockedCountField = (auth: AuthDto, locked: number): { lockedCount?: number } =>
  auth.session?.hasElevatedPermission ? { lockedCount: locked } : {};

@Injectable()
export class PartnerService extends BaseService {
  @Inject(LockedEncryptionService)
  private lockedEncryption!: LockedEncryptionService;

  async create(auth: AuthDto, { sharedWithId, scope: scopeDto }: PartnerCreateDto): Promise<PartnerResponseDto> {
    if (sharedWithId.toLowerCase() === auth.user.id.toLowerCase()) {
      throw new BadRequestException('Cannot share your library with yourself');
    }

    if (isChildAccount(auth.user) && !(await this.userRepository.isGuardian(sharedWithId, auth.user.id))) {
      throw new ForbiddenException(CHILD_PARTNER_MESSAGE);
    }

    await this.assertSessionUnlockedForSharing(auth);

    const partnership: PartnerIds = { sharedById: auth.user.id, sharedWithId };
    if (await this.partnerRepository.get(partnership)) {
      throw new BadRequestException('Partner already exists');
    }

    const recipient = await this.userRepository.get(sharedWithId, {});
    if (!recipient) {
      this.logger.debug('Partner creation failed: user not found');
      throw new BadRequestException('Invalid user');
    }

    const resolvedScope = scopeDto ? await this.validateScopeInput(auth.user.id, scopeDto) : null;
    const created = resolvedScope
      ? await this.partnerRepository.createWithScope(partnership, resolvedScope)
      : await this.partnerRepository.create(partnership);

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
      subject: recipient.name,
    });

    await this.eventRepository.emit('PushNotify', {
      type: PushEventType.AccessChanged,
      userIds: [sharedWithId],
      title: 'Access changed',
      body: `${auth.user.name} shared their library with you`,
      systemTemplate: { version: 1, key: 'partner-added', args: { senderName: auth.user.name } },
      data: { partnerId: auth.user.id, change: 'partner-added' },
    });

    return {
      ...toPartnerUserDto(created, PartnerDirection.SharedBy),
      scope: await this.hydrateScopeDto(auth.user.id, resolvedScope),
    };
  }

  async getScope(auth: AuthDto, sharedWithId: string): Promise<PartnerScopeResponseDto> {
    const partnership = await this.assertOwnedPartnership(auth.user.id, sharedWithId);
    const scope = (await this.partnerRepository.getScope(partnership)) ?? null;
    const { count, locked } = await this.partnerRepository.countInScope(auth.user.id, scope);
    const scopeDto = await this.hydrateScopeDto(auth.user.id, scope);
    return { ...scopeDto, count, ...formatLockedCountField(auth, locked) };
  }

  async updateScope(auth: AuthDto, sharedWithId: string, dto: PartnerScopeUpdateDto): Promise<PartnerScopeResponseDto> {
    const partnership = await this.assertOwnedPartnership(auth.user.id, sharedWithId);
    await this.assertNotChildGuardianPartner(auth, sharedWithId);
    await this.assertSessionUnlockedForSharing(auth);

    const priorScope = (await this.partnerRepository.getScope(partnership)) ?? null;
    const nextScope = await this.validateScopeInput(auth.user.id, dto, priorScope);
    await this.partnerRepository.setScope(partnership, nextScope);

    await startPartnerBackfill(
      { partnerOrigin: this.partnerOriginRepository, job: this.jobRepository },
      auth.user.id,
      sharedWithId,
    );

    return this.getScope(auth, sharedWithId);
  }

  async estimateScope(auth: AuthDto, dto: PartnerScopeUpdateDto): Promise<PartnerScopeEstimateResponseDto> {
    const scope = await this.validateScopeInput(auth.user.id, dto);
    const { count, locked } = await this.partnerRepository.countInScope(auth.user.id, scope);
    return { count, ...formatLockedCountField(auth, locked) };
  }

  async remove(auth: AuthDto, sharedWithId: string): Promise<void> {
    const partnership: PartnerIds = { sharedById: auth.user.id, sharedWithId };
    const record = await this.partnerRepository.get(partnership);
    if (!record) {
      throw new BadRequestException('Partner not found');
    }

    await this.assertNotChildGuardianPartner(auth, sharedWithId);

    await this.lockedEncryption.removePartnership(auth.user.id, sharedWithId, () =>
      stopPartnerSharing({ partnerOrigin: this.partnerOriginRepository }, auth.user.id, sharedWithId),
    );

    await this.recordAccountEvent({
      userId: auth.user.id,
      sessionId: auth.session?.id ?? null,
      action: AccountEventAction.PartnerRemoved,
      subject: record.sharedWith?.name ?? 'Someone',
    });

    for (const participantId of [sharedWithId, auth.user.id]) {
      this.websocketRepository.clientSend('PartnerRevokeV1', participantId, partnership);
    }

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
    const allPartnerships = await this.partnerRepository.getAll(auth.user.id);
    const ownerField = direction === PartnerDirection.SharedBy ? 'sharedById' : 'sharedWithId';

    const activePartnerships = allPartnerships.filter(
      (entry): entry is Partner => Boolean(entry.sharedBy && entry.sharedWith) && entry[ownerField] === auth.user.id,
    );

    const shouldLoadReceivedCounts =
      Boolean(withReceivedCount) && direction === PartnerDirection.SharedWith && activePartnerships.length > 0;
    const receivedBySharer = shouldLoadReceivedCounts
      ? await this.partnerOriginRepository.countReceivedCopies(
          auth.user.id,
          activePartnerships.map((entry) => entry.sharedById),
        )
      : undefined;

    return Promise.all(
      activePartnerships.map(async (entry) => {
        const backfillRecord = await this.partnerOriginRepository.getBackfill(entry.sharedById, entry.sharedWithId);
        const scope = (await this.partnerRepository.getScope(entry)) ?? null;
        const hydratedScope = await this.hydrateScopeDto(
          entry.sharedById,
          scope,
          direction === PartnerDirection.SharedWith,
        );

        return {
          ...toPartnerUserDto(entry, direction),
          backfill: await this.backfillOf(entry, direction, backfillRecord),
          scope: hydratedScope,
          ...(receivedBySharer ? { receivedCount: receivedBySharer.get(entry.sharedById) ?? 0 } : {}),
        };
      }),
    );
  }

  /**
   * The first copy's progress. FL-2317: once it is done, the sharer's card says how many items the partnership has
   * copied now, counted as the partner's own card counts them (`receivedCount`), not the item count the first copy
   * started from: that left out what was shared or Locked since, so the two sides of one partnership disagreed.
   */
  private async backfillOf(
    entry: Partner,
    direction: PartnerDirection,
    record: Awaited<ReturnType<PartnerOriginRepository['getBackfill']>>,
  ): Promise<PartnerResponseDto['backfill']> {
    if (!record) {
      return null;
    }
    if (direction !== PartnerDirection.SharedBy || record.state !== PartnerBackfillState.Done) {
      return { state: record.state, total: record.total, done: record.done };
    }
    const copied = await this.partnerOriginRepository.countSharedItems(entry.sharedById, entry.sharedWithId);
    return { state: record.state, total: copied, done: copied };
  }

  async update(auth: AuthDto, partnerUserId: string, _dto: PartnerUpdateDto): Promise<PartnerResponseDto> {
    await this.requireAccess({ auth, permission: Permission.PartnerUpdate, ids: [partnerUserId] });

    const partnership = await this.partnerRepository.get({
      sharedById: partnerUserId,
      sharedWithId: auth.user.id,
    });
    if (!partnership?.sharedBy || !partnership.sharedWith) {
      throw new BadRequestException('Partner not found');
    }

    return toPartnerUserDto(partnership as Partner, PartnerDirection.SharedWith);
  }

  private async assertSessionUnlockedForSharing(auth: AuthDto): Promise<void> {
    if (auth.session?.hasElevatedPermission) {
      return;
    }

    const pinRecord = await this.userRepository.getForPinCode(auth.user.id);
    const lockedStats = await this.assetRepository.getStatistics(auth.user.id, {
      visibility: AssetVisibility.Locked,
    });
    const hasLockedItems = Object.values(lockedStats).some((total) => Number(total) > 0);

    if (pinRecord.pinCode || hasLockedItems) {
      throw new ForbiddenException('Unlock your session before sharing your library');
    }
  }

  private async assertNotChildGuardianPartner(auth: AuthDto, sharedWithId: string): Promise<void> {
    if (isChildAccount(auth.user) && (await this.userRepository.isGuardian(sharedWithId, auth.user.id))) {
      throw new ForbiddenException(CHILD_GUARDIAN_PARTNER_MESSAGE);
    }
  }

  private async assertOwnedPartnership(sharedById: string, sharedWithId: string): Promise<PartnerIds> {
    const partnership: PartnerIds = { sharedById, sharedWithId };
    if (!(await this.partnerRepository.get(partnership))) {
      throw new BadRequestException('Partner not found');
    }
    return partnership;
  }

  private async validateScopeInput(
    ownerId: string,
    dto: PartnerScopeUpdateDto,
    existing: PartnerScopeChoice | null = null,
  ): Promise<PartnerScopeChoice | null> {
    if (dto.mode === 'everything') {
      return null;
    }

    const normalized = canonicalPartnerScope({
      sinceDate: dto.sinceDate ?? null,
      albumIds: dto.albumIds ?? [],
      personIds: dto.personIds ?? [],
      folders: dto.folders ?? [],
    });

    if (!partnerScopeChoosesAnything(normalized)) {
      throw new BadRequestException('Choose at least one album, person, folder or date');
    }

    if (normalized.folders.some((folderPath) => !folderPath.startsWith('/'))) {
      throw new BadRequestException('Choose folders from your library');
    }

    const labels = await this.partnerRepository.getScopeLabels(ownerId, normalized);
    const validAlbumIds = new Set([...labels.albums.map((item) => item.id), ...(existing?.albumIds ?? [])]);
    const validPersonIds = new Set([...labels.people.map((item) => item.id), ...(existing?.personIds ?? [])]);

    const hasForeignAlbum = normalized.albumIds.some((albumId) => !validAlbumIds.has(albumId));
    const hasForeignPerson = normalized.personIds.some((personId) => !validPersonIds.has(personId));
    if (hasForeignAlbum || hasForeignPerson) {
      throw new BadRequestException('Choose only your own albums and people');
    }

    return normalized;
  }

  private async hydrateScopeDto(
    ownerId: string,
    scope: PartnerScopeChoice | null,
    forRecipient = false,
  ): Promise<PartnerScopeDto> {
    if (!scope) {
      return { ...EVERYTHING_SCOPE_DTO, albums: [], people: [], folders: [] };
    }

    const { albums, people } = await this.partnerRepository.getScopeLabels(ownerId, scope);
    const albumLookup = new Map(albums.map((entry) => [entry.id, entry]));
    const personLookup = new Map(people.map((entry) => [entry.id, entry]));

    return {
      mode: 'chosen',
      sinceDate: scope.sinceDate,
      albums: forRecipient
        ? scope.albumIds.flatMap((albumId) => {
            const match = albumLookup.get(albumId);
            return match ? [match] : [];
          })
        : scope.albumIds.map((albumId) => albumLookup.get(albumId) ?? { id: albumId, name: '' }),
      people: forRecipient
        ? scope.personIds.flatMap((personId) => {
            const match = personLookup.get(personId);
            return match ? [match] : [];
          })
        : scope.personIds.map((personId) => personLookup.get(personId) ?? { id: personId, name: '' }),
      // Never expose raw server filesystem folder prefixes to a recipient.
      folders: forRecipient ? [] : scope.folders,
    };
  }
}
