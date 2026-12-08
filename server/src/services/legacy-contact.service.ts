import { BadRequestException, ForbiddenException, Inject, Injectable, NotFoundException } from '@nestjs/common';
import { render, toPlainText } from '@react-email/render';
import { createElement } from 'react';
import type { AuthDto } from 'src/dtos/auth.dto.js';
import { OnEvent, OnJob } from 'src/decorators.js';
import {
  LegacyClaimResponseDto,
  LegacyContactForMeResponseDto,
  LegacyContactResponseDto,
  LegacyContactUpdateDto,
} from 'src/dtos/legacy-contact.dto.js';
import { mapNotification } from 'src/dtos/notification.dto.js';
import LegacyContactEmail from 'src/emails/legacy-contact.email.js';
import {
  AccountEventAction,
  AssetVisibility,
  FrameleafWorker,
  JobName,
  JobStatus,
  NotificationLevel,
  NotificationType,
  PushEventType,
  QueueName,
} from 'src/enum.js';
import {
  LegacyClaim,
  LegacyClaimOutcome,
  LegacyContactRepository,
} from 'src/repositories/legacy-contact.repository.js';
import { BaseService } from 'src/services/base.service.js';
import { LockedEncryptionService } from 'src/services/locked-encryption.service.js';
import { startPartnerBackfill } from 'src/services/partner-copy.service.js';
import { asDateTimeString } from 'src/utils/date.js';

const DAY_MS = 24 * 60 * 60 * 1000;
/** FL-833: while a claim waits, its owner is told again every 3 days. */
export const LEGACY_CLAIM_REMINDER_DAYS = 3;
/** Where the owner (and the contact) manage the legacy contact on the web. */
export const LEGACY_CONTACT_PATH = '/user-settings?area=security&section=legacy-contact';

type Notice = { title: string; body: string; button?: string; kind: string; claimId?: string; ownerId: string };

const asDate = (value: Date | string | null) => (value === null ? null : asDateTimeString(value));

const mapClaim = (claim: LegacyClaim | undefined): LegacyClaimResponseDto | null =>
  claim
    ? {
        id: claim.id,
        requestedAt: asDateTimeString(claim.requestedAt),
        releaseAt: asDateTimeString(claim.releaseAt),
        outcome: claim.outcome,
        decidedAt: asDate(claim.decidedAt),
      }
    : null;

const sameId = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

/**
 * FL-833: an owner names another account on this server as legacy contact, with a 7, 14 or 30-day wait. Once the
 * contact accepts they can claim the owner's library. The owner (and the administrators) are told at once, and the
 * owner again every 3 days; the owner can refuse. When the wait passes with no refusal, the daily check starts a
 * partnership from the owner to the contact with everything in scope, through partner sharing, so Locked items
 * arrive as locked copies. Only that check releases a library: no endpoint does, an administrator's included.
 * The owner signing in during the wait refuses nothing; only an explicit refusal does.
 */
@Injectable()
export class LegacyContactService extends BaseService {
  @Inject(LegacyContactRepository)
  private legacyContactRepository!: LegacyContactRepository;

  /** FL-721: a release hands the contact Locked access like any new partnership. */
  @Inject(LockedEncryptionService)
  private lockedEncryption!: LockedEncryptionService;

  async get(auth: AuthDto): Promise<LegacyContactResponseDto> {
    const contact = await this.legacyContactRepository.getContact(auth.user.id);
    if (!contact) {
      return { contact: null, waitDays: null, invitedAt: null, acceptedAt: null, claim: null };
    }
    const claim = await this.legacyContactRepository.getLatestClaim(auth.user.id, contact.contactId);
    return {
      contact: { id: contact.contactId, name: contact.contactName },
      waitDays: contact.waitDays,
      invitedAt: asDateTimeString(contact.invitedAt),
      acceptedAt: asDate(contact.acceptedAt),
      claim: mapClaim(claim),
    };
  }

  /**
   * Name a legacy contact, or change the wait. Any change cancels a waiting claim; a different contact also
   * starts over, and must accept again. Like adding a partner, it needs an unlocked session when the library
   * has a PIN or Locked items, since a release shares them.
   */
  async set(auth: AuthDto, { contactId, waitDays }: LegacyContactUpdateDto): Promise<LegacyContactResponseDto> {
    const ownerId = auth.user.id;
    if (sameId(contactId, ownerId)) {
      throw new BadRequestException('You cannot be your own legacy contact');
    }
    await this.requireUnlockedForSharing(auth);
    const user = await this.userRepository.get(contactId, {});
    if (!user) {
      throw new BadRequestException('Invalid user');
    }

    const previous = await this.legacyContactRepository.getContact(ownerId);
    const changed = !previous || !sameId(previous.contactId, contactId) || previous.waitDays !== waitDays;
    if (!changed) {
      return this.get(auth);
    }
    await this.cancelWaitingClaims(ownerId, auth.user.name);
    await this.legacyContactRepository.setContact(ownerId, contactId, waitDays);

    if (!previous || !sameId(previous.contactId, contactId)) {
      await this.notifyUser(user.id, {
        kind: 'legacy-contact-invited',
        ownerId,
        title: 'You were named as a legacy contact',
        body: `${auth.user.name} named you as their legacy contact. Accept to be able to ask for access to their library if something happens to them.`,
        button: 'Review',
      });
    }
    return this.get(auth);
  }

  /** Remove the legacy contact; a waiting claim is cancelled. */
  async remove(auth: AuthDto): Promise<void> {
    const ownerId = auth.user.id;
    await this.cancelWaitingClaims(ownerId, auth.user.name);
    const removed = await this.legacyContactRepository.removeContact(ownerId);
    if (!removed) {
      throw new BadRequestException('You have no legacy contact');
    }
  }

  /** Everyone who named the caller as their legacy contact. */
  async getForMe(auth: AuthDto): Promise<LegacyContactForMeResponseDto[]> {
    const rows = await this.legacyContactRepository.getNamingMe(auth.user.id);
    const results: LegacyContactForMeResponseDto[] = [];
    for (const row of rows) {
      const claim = await this.legacyContactRepository.getLatestClaim(row.ownerId, auth.user.id);
      results.push({
        owner: { id: row.ownerId, name: row.ownerName },
        waitDays: row.waitDays,
        invitedAt: asDateTimeString(row.invitedAt),
        acceptedAt: asDate(row.acceptedAt),
        claim: mapClaim(claim),
      });
    }
    return results;
  }

  /** The named contact accepts. */
  async accept(auth: AuthDto, ownerId: string): Promise<LegacyContactForMeResponseDto> {
    const contact = await this.requireNamedBy(auth, ownerId);
    if (!contact.acceptedAt) {
      await this.legacyContactRepository.accept(ownerId, auth.user.id);
      await this.notifyUser(ownerId, {
        kind: 'legacy-contact-accepted',
        ownerId,
        title: 'Your legacy contact accepted',
        body: `${auth.user.name} accepted being your legacy contact.`,
      });
    }
    return this.requireForMe(auth, ownerId);
  }

  /**
   * The contact asks for the owner's library. Only an accepted contact can; a second request while one waits
   * gets the same claim. The owner is told at once by email and in the app, and so are the administrators.
   */
  async claim(auth: AuthDto, ownerId: string): Promise<LegacyClaimResponseDto> {
    const contact = await this.requireNamedBy(auth, ownerId);
    if (!contact.acceptedAt) {
      throw new BadRequestException('Accept being their legacy contact first');
    }
    const latest = await this.legacyContactRepository.getLatestClaim(ownerId, auth.user.id);
    if (latest?.outcome === LegacyClaimOutcome.Released) {
      throw new BadRequestException('You already have access to this library');
    }
    if (latest?.outcome === LegacyClaimOutcome.Waiting) {
      return mapClaim(latest)!;
    }

    const releaseAt = new Date(Date.now() + contact.waitDays * DAY_MS);
    const claim =
      (await this.legacyContactRepository.createClaim({ ownerId, contactId: auth.user.id, releaseAt })) ??
      (await this.legacyContactRepository.getLatestClaim(ownerId, auth.user.id));
    if (!claim) {
      throw new BadRequestException('Could not ask for access');
    }

    await this.notifyOwnerOfClaim(claim, contact.contactName, false);
    await this.eventRepository.emit('AdminNotify', {
      type: NotificationType.SystemMessage,
      level: NotificationLevel.Info,
      title: 'Legacy contact asked for access',
      description: `${contact.contactName} asked for access to ${contact.ownerName}'s library as their legacy contact. It is shared on ${releaseAt.toDateString()} unless ${contact.ownerName} refuses.`,
    });
    return mapClaim(claim)!;
  }

  /** The owner refuses a waiting claim; the contact is told. */
  async refuse(auth: AuthDto, id: string): Promise<LegacyClaimResponseDto> {
    const existing = await this.legacyContactRepository.getClaim(id);
    if (!existing || !sameId(existing.ownerId, auth.user.id)) {
      throw new NotFoundException('Claim not found');
    }
    const refused = await this.legacyContactRepository.refuse(id, auth.user.id);
    if (!refused) {
      throw new BadRequestException('This request is no longer waiting');
    }
    await this.notifyUser(
      refused.contactId,
      {
        kind: 'legacy-claim-refused',
        claimId: refused.id,
        ownerId: refused.ownerId,
        title: 'Your request was refused',
        body: `${auth.user.name} refused your request for access to their library.`,
      },
      { email: true },
    );
    return mapClaim(refused)!;
  }

  /** FL-833: the daily legacy contact check runs with the overnight jobs. */
  @OnEvent({ name: 'NightlyDatabaseCleanup', workers: [FrameleafWorker.Microservices] })
  async onNightlyLegacyClaims(): Promise<void> {
    await this.jobRepository.queue({ name: JobName.LegacyClaimRelease });
  }

  /**
   * FL-833: releases every claim whose wait has passed with no refusal, and reminds owners whose claim still
   * waits. A release marks its claim released first (so a refusal can no longer win), then starts the
   * partnership and records it; a run stopped between the two finishes it the next time. Releasing again
   * changes nothing: an existing partnership is kept (its scope widened to everything), and copies already
   * made are skipped.
   */
  @OnJob({ name: JobName.LegacyClaimRelease, queue: QueueName.BackgroundTask })
  async handleLegacyClaimRelease(): Promise<JobStatus> {
    const now = new Date();
    let released = 0;
    for (const claim of await this.legacyContactRepository.getDueReleases(now)) {
      try {
        if (await this.release(claim)) {
          released++;
        }
      } catch (error) {
        this.logger.error(`Could not release legacy claim ${claim.id}: ${error}`);
      }
    }

    const before = new Date(now.getTime() - LEGACY_CLAIM_REMINDER_DAYS * DAY_MS + 60 * 60 * 1000);
    for (const claim of await this.legacyContactRepository.getDueReminders(before)) {
      if (new Date(claim.releaseAt) <= now) {
        continue;
      }
      const contact = await this.legacyContactRepository.getContact(claim.ownerId);
      if (!contact || !sameId(contact.contactId, claim.contactId)) {
        continue;
      }
      await this.notifyOwnerOfClaim(claim, contact.contactName, true);
    }
    if (released > 0) {
      this.logger.log(`Released ${released} libraries to their legacy contacts`);
    }
    return JobStatus.Success;
  }

  private async release(claim: LegacyClaim): Promise<boolean> {
    const contact = await this.legacyContactRepository.getContact(claim.ownerId);
    if (claim.outcome === LegacyClaimOutcome.Waiting) {
      // a claim always belongs to the current, accepted contact (changing it cancels claims); both still have accounts
      if (!contact || !sameId(contact.contactId, claim.contactId) || !contact.acceptedAt) {
        return false;
      }
      if (!(await this.legacyContactRepository.markReleased(claim.id))) {
        return false;
      }
    }

    const ids = { sharedById: claim.ownerId, sharedWithId: claim.contactId };
    const existing = await this.partnerRepository.get(ids);
    if (existing) {
      // everything in scope, whatever the owner had chosen for this partner before
      await this.partnerRepository.setScope(ids, null);
    } else {
      await this.partnerRepository.create(ids);
    }
    await startPartnerBackfill(
      { partnerOrigin: this.partnerOriginRepository, job: this.jobRepository },
      claim.ownerId,
      claim.contactId,
    );
    await this.lockedEncryption.onPartnershipStarted(claim.ownerId, claim.contactId);
    await this.legacyContactRepository.markPartnerStarted(claim.id);

    const ownerName = contact?.ownerName ?? (await this.userRepository.get(claim.ownerId, {}))?.name ?? 'Someone';
    const contactName = contact?.contactName ?? (await this.userRepository.get(claim.contactId, {}))?.name ?? '';
    if (!existing) {
      await this.recordAccountEvent({
        userId: claim.ownerId,
        sessionId: null,
        action: AccountEventAction.PartnerAdded,
        subject: contactName,
      });
    }
    await this.eventRepository.emit('PushNotify', {
      type: PushEventType.AccessChanged,
      userIds: [claim.contactId],
      title: 'Access changed',
      body: `${ownerName} shared their library with you`,
      systemTemplate: { version: 1, key: 'partner-added', args: { senderName: ownerName } },
      data: { partnerId: claim.ownerId, change: 'partner-added' },
    });
    await this.notifyUser(
      claim.contactId,
      {
        kind: 'legacy-claim-released',
        claimId: claim.id,
        ownerId: claim.ownerId,
        title: 'You now have access',
        body: `The waiting period ended, so ${ownerName}'s library is now shared with you. Their photos and videos are copied to your library as a partner's.`,
      },
      { email: true },
    );
    return true;
  }

  private async notifyOwnerOfClaim(claim: LegacyClaim, contactName: string, reminder: boolean) {
    const date = new Date(claim.releaseAt).toDateString();
    await this.notifyUser(
      claim.ownerId,
      {
        kind: reminder ? 'legacy-claim-reminder' : 'legacy-claim',
        claimId: claim.id,
        ownerId: claim.ownerId,
        title: reminder
          ? `${contactName} is still waiting for access`
          : `${contactName} asked for access to your library`,
        body: `${contactName} asked for access to your library as your legacy contact. Unless you refuse, your library, Locked items included, is shared with them on ${date}.`,
        button: 'Review the request',
      },
      { email: true },
    );
    await this.legacyContactRepository.markNotified(claim.id, new Date());
  }

  /** Waiting claims end when the owner changes or removes their contact; each contact is told. */
  private async cancelWaitingClaims(ownerId: string, ownerName: string) {
    for (const claim of await this.legacyContactRepository.cancelWaitingClaims(ownerId)) {
      await this.notifyUser(claim.contactId, {
        kind: 'legacy-claim-cancelled',
        claimId: claim.id,
        ownerId,
        title: 'Your request was cancelled',
        body: `${ownerName} changed their legacy contact, so your request for access to their library was cancelled.`,
      });
    }
  }

  private async requireNamedBy(auth: AuthDto, ownerId: string) {
    const contact = await this.legacyContactRepository.getContact(ownerId);
    if (!contact || !sameId(contact.contactId, auth.user.id)) {
      throw new ForbiddenException('You are not their legacy contact');
    }
    return contact;
  }

  private async requireForMe(auth: AuthDto, ownerId: string) {
    const found = (await this.getForMe(auth)).find((row) => sameId(row.owner.id, ownerId));
    if (!found) {
      throw new ForbiddenException('You are not their legacy contact');
    }
    return found;
  }

  /** As for adding a partner (`PartnerService.create`): a library with a PIN or Locked items needs an unlocked session. */
  private async requireUnlockedForSharing(auth: AuthDto) {
    if (auth.session?.hasElevatedPermission) {
      return;
    }
    const credentials = await this.userRepository.getForPinCode(auth.user.id);
    const locked = await this.assetRepository.getStatistics(auth.user.id, { visibility: AssetVisibility.Locked });
    if (credentials.pinCode || Object.values(locked).some((count) => Number(count) > 0)) {
      throw new ForbiddenException('Unlock your session before naming a legacy contact');
    }
  }

  /** One in-app notification, and with `email` an email too when this server sends email. */
  private async notifyUser(userId: string, notice: Notice, { email = false }: { email?: boolean } = {}) {
    try {
      const item = await this.notificationRepository.create({
        userId,
        type: NotificationType.SystemMessage,
        level: NotificationLevel.Info,
        title: notice.title,
        description: notice.body,
        data: JSON.stringify({
          kind: notice.kind,
          ownerId: notice.ownerId,
          claimId: notice.claimId,
          link: LEGACY_CONTACT_PATH,
        }),
      });
      this.websocketRepository.clientSend('on_notification', userId, mapNotification(item));
    } catch (error) {
      this.logger.warn(`Legacy contact notification not created: ${error}`);
    }
    if (email) {
      await this.sendEmail(userId, notice);
    }
  }

  private async sendEmail(userId: string, notice: Notice) {
    try {
      const { notifications, server, templates } = await this.getConfig({ withCache: true });
      if (!notifications.smtp.enabled) {
        return;
      }
      const user = await this.userRepository.get(userId, {});
      if (!user?.email) {
        return;
      }
      const baseUrl = (await this.getPublicUrl(server)) || undefined;
      const html = await render(
        createElement(LegacyContactEmail, {
          baseUrl,
          showBranding: templates.email.showBranding,
          heading: notice.title,
          body: notice.body,
          button: notice.button ?? 'Open Frameleaf',
          path: LEGACY_CONTACT_PATH,
        }),
        { pretty: false },
      );
      await this.jobRepository.queue({
        name: JobName.SendMail,
        data: { to: user.email, subject: notice.title, html, text: toPlainText(html) },
      });
    } catch (error) {
      this.logger.warn(`Legacy contact email not queued: ${error}`);
    }
  }
}
