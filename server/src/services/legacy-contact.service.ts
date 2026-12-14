import { BadRequestException, ForbiddenException, Inject, Injectable, NotFoundException } from '@nestjs/common';
import { render, toPlainText } from '@react-email/render';
import { createElement } from 'react';
import type { AuthDto } from 'src/dtos/auth.dto.js';
import type { ArgOf } from 'src/repositories/event.repository.js';
import { OnEvent, OnJob } from 'src/decorators.js';
import {
  LegacyClaimResponseDto,
  LegacyContactForMeResponseDto,
  LegacyContactResponseDto,
  LegacyContactUpdateDto,
} from 'src/dtos/legacy-contact.dto.js';
import { mapNotification } from 'src/dtos/notification.dto.js';
import { EmailLocaleContext, type EmailMessageKey, emailText } from 'src/emails/components/email-locale.js';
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
  LegacyContact,
  LegacyContactRepository,
} from 'src/repositories/legacy-contact.repository.js';
import { BaseService } from 'src/services/base.service.js';
import { LockedEncryptionService } from 'src/services/locked-encryption.service.js';
import { startPartnerBackfill } from 'src/services/partner-copy.service.js';
import { AccountKind, CHILD_PARTNER_MESSAGE, isChildAccount } from 'src/utils/account-kind.js';
import { asDateTimeString } from 'src/utils/date.js';
import { type SystemNotificationTemplate, renderSystemNotification } from 'src/utils/notification-locale.js';
import { localeOf } from 'src/utils/preferences.js';

const DAY_MS = 24 * 60 * 60 * 1000;
/** FL-833: while a claim waits, its owner is told again every 3 days. */
export const LEGACY_CLAIM_REMINDER_DAYS = 3;
/** Told before this, an owner is due another reminder. The hour keeps a nightly run from slipping to the next night. */
const reminderCutoff = (now: Date) => new Date(now.getTime() - LEGACY_CLAIM_REMINDER_DAYS * DAY_MS + 60 * 60 * 1000);

type LegacyNoticeKey =
  | 'legacy-contact-invited'
  | 'legacy-contact-accepted'
  | 'legacy-claim'
  | 'legacy-claim-reminder'
  | 'legacy-claim-refused'
  | 'legacy-claim-cancelled'
  | 'legacy-claim-withdrawn'
  | 'legacy-contact-declined'
  | 'legacy-contact-removed'
  | 'legacy-claim-released'
  | 'legacy-claim-admin';

/**
 * A legacy contact notice, in the recipient's language (`notification-translations.json`, and the email catalogue
 * for the emails). `releaseAt` becomes `{date}`, written out in the recipient's language.
 */
type Notice = {
  key: Exclude<LegacyNoticeKey, 'legacy-claim-admin'>;
  args: Record<string, string>;
  releaseAt?: Date;
  email?: { title: EmailMessageKey; body: EmailMessageKey };
  claimId?: string;
  ownerId: string;
};

// ponytail: no review or open button, in the email or the in-app notice, until FL-851 adds the page they lead to
const CLAIM_EMAIL = { title: 'legacy_claim_title', body: 'legacy_claim_body' } as const;
const REMINDER_EMAIL = { ...CLAIM_EMAIL, title: 'legacy_claim_reminder_title' } as const;
const REFUSED_EMAIL = { title: 'legacy_refused_title', body: 'legacy_refused_body' } as const;
const RELEASED_EMAIL = { title: 'legacy_released_title', body: 'legacy_released_body' } as const;

const formatDate = (date: Date, locale: string) => {
  try {
    return new Intl.DateTimeFormat(locale, { dateStyle: 'long', timeZone: 'UTC' }).format(date);
  } catch {
    return new Intl.DateTimeFormat('en', { dateStyle: 'long', timeZone: 'UTC' }).format(date);
  }
};

/** A notice's text in this language; the English catalogue is the fallback. */
export const legacyNoticeText = (key: LegacyNoticeKey, args: Record<string, string>, locale: string) => {
  const template = { version: 1, key, args } as SystemNotificationTemplate;
  return renderSystemNotification(template, locale, renderSystemNotification(template, 'en', { title: '', body: '' }));
};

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

  /**
   * FL-1994: the job worker recorded a release. Nothing in the message is trusted beyond naming the claim: it is
   * read again here, and one that is not a recorded, unrevoked release between these two people opens nothing.
   * `onLegacyClaimReleased` then checks the sealed key and the partnership once more under the owner's lock, and
   * publishes the opened key to the job workers the way every unlock does.
   */
  @OnEvent({ name: 'LegacyClaimReleased', server: true, workers: [FrameleafWorker.Api] })
  async onLegacyClaimReleased({ claimId, ownerId, contactId }: ArgOf<'LegacyClaimReleased'>): Promise<void> {
    const claim = await this.legacyContactRepository.getClaim(claimId);
    if (
      !claim ||
      claim.outcome !== LegacyClaimOutcome.Released ||
      claim.revokedAt ||
      !sameId(claim.ownerId, ownerId) ||
      !sameId(claim.contactId, contactId)
    ) {
      this.logger.warn(`Ignored a legacy release notice for claim ${claimId}: it is not an active release`);
      return;
    }
    await this.lockedEncryption.onLegacyClaimReleased(claim.contactId);
  }

  async get(auth: AuthDto): Promise<LegacyContactResponseDto> {
    const contact = await this.legacyContactRepository.getContact(auth.user.id);
    if (!contact) {
      return { contact: null, waitDays: null, invitedAt: null, acceptedAt: null, claim: null, lockedReady: false };
    }
    const claim = await this.legacyContactRepository.getLatestClaim(auth.user.id, contact.contactId);
    return {
      contact: { id: contact.contactId, name: contact.contactName },
      waitDays: contact.waitDays,
      invitedAt: asDateTimeString(contact.invitedAt),
      acceptedAt: asDate(contact.acceptedAt),
      claim: mapClaim(claim),
      lockedReady: await this.lockedReady(contact),
    };
  }

  /**
   * Owner decision 2026-12-08: a release opens encrypted Locked items only with the sealed key wrap, made at
   * the owner's first unlock after the contact accepts. Never ready while that wrap is missing.
   */
  private lockedReady(contact: LegacyContact): Promise<boolean> {
    return this.lockedEncryption.legacyLockedReady(contact);
  }

  /**
   * Name a legacy contact, or change the wait. Any change cancels a waiting claim; a different contact also
   * starts over, and must accept again. Like adding a partner, it needs an unlocked session when the library
   * has a PIN or Locked items, since a release shares them.
   */
  async set(auth: AuthDto, { contactId, waitDays }: LegacyContactUpdateDto): Promise<LegacyContactResponseDto> {
    const ownerId = auth.user.id;
    // FL-814: a child account's library can only be shared with their guardians, never via legacy contact
    if (isChildAccount(auth.user)) {
      throw new ForbiddenException(CHILD_PARTNER_MESSAGE);
    }
    if (sameId(contactId, ownerId)) {
      throw new BadRequestException('You cannot be your own legacy contact');
    }
    await this.requireUnlockedForSharing(auth);
    const user = await this.userRepository.get(contactId, {});
    if (!user) {
      throw new BadRequestException('Invalid user');
    }
    // FL-851: a legacy contact ends up holding the whole library, so it is a full account
    if (user.accountKind === AccountKind.Child || user.accountKind === AccountKind.Guest) {
      throw new BadRequestException('Children and guests cannot be legacy contacts');
    }

    // under the owner's lock, so a claim made meanwhile is either cancelled here or sees the new wait
    const change = await this.legacyContactRepository.withOwnerLock(ownerId, async (locked) => {
      const previous = await locked.getContact(ownerId);
      if (previous && sameId(previous.contactId, contactId) && previous.waitDays === waitDays) {
        return;
      }
      const cancelled = await locked.cancelWaitingClaims(ownerId);
      // the previous contact is no longer named: their unfinished releases end (owner decision 2026-12-09)
      const revoked = await locked.revokeUnfinishedReleases(ownerId, contactId);
      await locked.setContact(ownerId, contactId, waitDays);
      return { previous, cancelled, revoked };
    });
    if (!change) {
      return this.get(auth);
    }
    const { previous, cancelled, revoked } = change;
    await this.lockedEncryption.onLegacyReleasesRevoked(ownerId, revoked);
    await this.notifyCancelled(cancelled, ownerId, auth.user.name);

    if (!previous || !sameId(previous.contactId, contactId)) {
      await this.notifyUser(user.id, { key: 'legacy-contact-invited', ownerId, args: { ownerName: auth.user.name } });
    }
    return this.get(auth);
  }

  /** Remove the legacy contact; a waiting claim is cancelled. */
  async remove(auth: AuthDto): Promise<void> {
    const ownerId = auth.user.id;
    const { removed, cancelled, revoked } = await this.legacyContactRepository.withOwnerLock(
      ownerId,
      async (locked) => ({
        cancelled: await locked.cancelWaitingClaims(ownerId),
        // dropping the designation ends releases whose partnership was never recorded (owner decision 2026-12-09)
        revoked: await locked.revokeUnfinishedReleases(ownerId),
        removed: await locked.removeContact(ownerId),
      }),
    );
    await this.lockedEncryption.onLegacyReleasesRevoked(ownerId, revoked);
    await this.notifyCancelled(cancelled, ownerId, auth.user.name);
    if (!removed) {
      throw new BadRequestException('You have no legacy contact');
    }
    // the page says "They've been told"; a contact whose waiting request was cancelled has already heard
    if (cancelled.length === 0) {
      await this.notifyUser(removed.contactId, {
        key: 'legacy-contact-removed',
        ownerId,
        args: { ownerName: auth.user.name },
      });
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
        lockedReady: await this.lockedReady(row),
      });
    }
    return results;
  }

  /** The named contact accepts. */
  async accept(auth: AuthDto, ownerId: string): Promise<LegacyContactForMeResponseDto> {
    const contact = await this.requireNamedBy(auth, ownerId);
    // the owner is told once, and only when this request accepted (not one replaced meanwhile, nor a retry)
    if (!contact.acceptedAt && (await this.legacyContactRepository.accept(ownerId, auth.user.id))) {
      await this.notifyUser(ownerId, {
        key: 'legacy-contact-accepted',
        ownerId,
        args: { contactName: auth.user.name },
      });
    }
    // "wrap at naming": seal the owner's Locked key for this contact now if it is open, else at their next unlock
    await this.lockedEncryption.wrapForLegacyContact(ownerId);
    return this.requireForMe(auth, ownerId);
  }

  /**
   * The contact asks for the owner's library. Only an accepted contact can; a second request while one waits
   * gets the same claim. The owner is told at once by email and in the app, and so are the administrators.
   */
  async claim(auth: AuthDto, ownerId: string): Promise<LegacyClaimResponseDto> {
    const contactId = auth.user.id;
    // checked and created under the owner's lock: a contact change or new wait can't land in between
    const { claim, created, contact } = await this.legacyContactRepository.withOwnerLock(ownerId, async (locked) => {
      const contact = await locked.getContact(ownerId);
      if (!contact || !sameId(contact.contactId, contactId)) {
        throw new ForbiddenException('You are not their legacy contact');
      }
      if (!contact.acceptedAt) {
        throw new BadRequestException('Accept being their legacy contact first');
      }
      const latest = await locked.getLatestClaim(ownerId, contactId);
      // a revoked release grants nothing: a fresh claim starts with the current wait, the old one stays revoked
      if (latest?.outcome === LegacyClaimOutcome.Released && !latest.revokedAt) {
        throw new BadRequestException('You already have access to this library');
      }
      if (latest?.outcome === LegacyClaimOutcome.Waiting) {
        return { claim: latest, created: false, contact };
      }
      const releaseAt = new Date(Date.now() + contact.waitDays * DAY_MS);
      const claim =
        (await locked.createClaim({ ownerId, contactId, releaseAt })) ??
        (await locked.getLatestClaim(ownerId, contactId));
      if (!claim) {
        throw new BadRequestException('Could not ask for access');
      }
      return { claim, created: true, contact };
    });
    if (!created) {
      return mapClaim(claim)!;
    }

    await this.notifyOwnerOfClaim(claim, contact.contactName, false);
    const adminArgs = { contactName: contact.contactName, ownerName: contact.ownerName };
    const adminText = legacyNoticeText('legacy-claim-admin', adminArgs, 'en');
    await this.eventRepository.emit('AdminNotify', {
      type: NotificationType.SystemMessage,
      level: NotificationLevel.Info,
      title: adminText.title,
      description: adminText.body,
      systemTemplate: { version: 1, key: 'legacy-claim-admin', args: adminArgs },
    });
    return mapClaim(claim)!;
  }

  /**
   * FL-851: the contact takes back a waiting request; the owner is told and nothing is shared. Only a waiting
   * claim can be withdrawn: a released library is the owner's to take back (by removing the partnership).
   */
  async withdraw(auth: AuthDto, ownerId: string): Promise<void> {
    const contactId = auth.user.id;
    const withdrawn = await this.legacyContactRepository.withOwnerLock(ownerId, async (locked) => {
      const contact = await locked.getContact(ownerId);
      if (!contact || !sameId(contact.contactId, contactId)) {
        throw new ForbiddenException('You are not their legacy contact');
      }
      // the owner has one contact, so their waiting claims are this contact's
      return locked.cancelWaitingClaims(ownerId);
    });
    if (withdrawn.length === 0) {
      throw new BadRequestException('This request is no longer waiting');
    }
    await this.notifyUser(ownerId, {
      key: 'legacy-claim-withdrawn',
      claimId: withdrawn[0].id,
      ownerId,
      args: { contactName: auth.user.name },
    });
  }

  /**
   * FL-851: the contact declines the invitation, or steps down later. As when the owner removes them: a waiting
   * claim is cancelled, a release that was never recorded ends, and a finished handover stays the owner's to end.
   */
  async decline(auth: AuthDto, ownerId: string): Promise<void> {
    const contactId = auth.user.id;
    const revoked = await this.legacyContactRepository.withOwnerLock(ownerId, async (locked) => {
      const contact = await locked.getContact(ownerId);
      if (!contact || !sameId(contact.contactId, contactId)) {
        throw new ForbiddenException('You are not their legacy contact');
      }
      await locked.cancelWaitingClaims(ownerId);
      const revoked = await locked.revokeUnfinishedReleases(ownerId);
      await locked.removeContact(ownerId);
      return revoked;
    });
    await this.lockedEncryption.onLegacyReleasesRevoked(ownerId, revoked);
    await this.notifyUser(ownerId, {
      key: 'legacy-contact-declined',
      ownerId,
      args: { contactName: auth.user.name },
    });
  }

  /** The owner refuses a waiting claim; the contact is told. */
  async refuse(auth: AuthDto, id: string): Promise<LegacyClaimResponseDto> {
    const existing = await this.legacyContactRepository.getClaim(id);
    if (!existing || !sameId(existing.ownerId, auth.user.id)) {
      throw new NotFoundException('Claim not found');
    }
    // under the owner's lock, so a reminder being sent re-reads the claim after a refusal lands
    const refused = await this.legacyContactRepository.withOwnerLock(auth.user.id, (locked) =>
      locked.refuse(id, auth.user.id),
    );
    if (!refused) {
      throw new BadRequestException('This request is no longer waiting');
    }
    await this.notifyUser(refused.contactId, {
      key: 'legacy-claim-refused',
      claimId: refused.id,
      ownerId: refused.ownerId,
      args: { ownerName: auth.user.name },
      email: REFUSED_EMAIL,
    });
    return mapClaim(refused)!;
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

    const before = reminderCutoff(now);
    for (const claim of await this.legacyContactRepository.getDueReminders(before)) {
      // a first warning still being retried is sent however late: its claim can't be released before it arrives
      if (claim.notifiedAt && new Date(claim.releaseAt) <= now) {
        continue;
      }
      try {
        // re-read under the owner's lock (a refusal takes it too): a claim refused meanwhile gets no reminder
        await this.legacyContactRepository.withOwnerLock(claim.ownerId, async (locked) => {
          const current = await locked.getClaim(claim.id);
          const contact = await locked.getContact(claim.ownerId);
          if (
            current?.outcome !== LegacyClaimOutcome.Waiting ||
            !contact ||
            !sameId(contact.contactId, claim.contactId)
          ) {
            return;
          }
          // FL-1995: the owner's time to refuse starts once the first warning has gone out on every channel that
          // is on (the email once queued), so each retry of it starts the wait again (a changed
          // wait cancels the claim, so the contact's wait is the claim's)
          const releaseAt = current.notifiedAt ? undefined : new Date(Date.now() + contact.waitDays * DAY_MS);
          await this.notifyOwnerOfClaim(current, contact.contactName, true, locked, releaseAt);
        });
      } catch (error) {
        this.logger.error(`Could not remind the owner of legacy claim ${claim.id}: ${error}`);
      }
    }
    if (released > 0) {
      this.logger.log(`Released ${released} libraries to their legacy contacts`);
    }
    return JobStatus.Success;
  }

  private async release(claim: LegacyClaim): Promise<boolean> {
    const ids = { sharedById: claim.ownerId, sharedWithId: claim.contactId };
    // 1. the claim is released and committed on its own first (taking the contact's wrap), so whatever fails
    // afterwards, a partnership this release creates always belongs to a released claim the owner can revoke
    if (claim.outcome === LegacyClaimOutcome.Waiting) {
      const released = await this.legacyContactRepository.withOwnerLock(claim.ownerId, async (locked) => {
        // a claim always belongs to the current, accepted contact (changing it cancels claims); both still have accounts
        const contact = await locked.getContact(claim.ownerId);
        if (!contact || !sameId(contact.contactId, claim.contactId) || !contact.acceptedAt) {
          return;
        }
        return locked.markReleased(claim.id);
      });
      if (!released) {
        return false;
      }
    }

    // 2. the partnership starts under the owner's lock, which the revocation (removing the partnership) and
    // every wrap write take too, so neither interleaves with it
    const owner = await this.userRepository.get(claim.ownerId, {});
    if (owner && isChildAccount(owner) && !(await this.userRepository.isGuardian(claim.contactId, claim.ownerId))) {
      const revoked = await this.legacyContactRepository.withOwnerLock(claim.ownerId, (locked) =>
        locked.revokeUnfinishedReleases(claim.ownerId),
      );
      await this.lockedEncryption.onLegacyReleasesRevoked(claim.ownerId, revoked);
      return false;
    }
    const started = await this.legacyContactRepository.withOwnerLock(claim.ownerId, async (locked) => {
      // an interrupted release the owner revoked (removed its partnership) is never resumed
      const current = await locked.getClaim(claim.id);
      if (!current || current.outcome !== LegacyClaimOutcome.Released || current.revokedAt) {
        return;
      }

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
      // a wrap made between the release and the partnership reaches the claim before the release is recorded
      await locked.reconcileClaimWrap(claim.id);
      return { added: !existing };
    });
    if (!started) {
      return false;
    }
    await this.lockedEncryption.onPartnershipStarted(claim.ownerId, claim.contactId);
    // the sealed key wrap opens with the contact's key: now if it is open, else at their next unlock
    await this.lockedEncryption.onLegacyClaimReleased(claim.contactId);
    // recorded under the owner's lock, only while the release is still active: one the owner revoked meanwhile
    // (removing the partnership) is neither recorded nor announced
    const completed = await this.legacyContactRepository.withOwnerLock(claim.ownerId, (locked) =>
      locked.markPartnerStarted(claim.id),
    );
    if (!completed) {
      return false;
    }
    // FL-1994: this runs in the job worker, whose open keys never travel back. The API process is told, with
    // identifiers only, to open the handover itself, so a contact who is unlocked now needs no second unlock
    this.websocketRepository.serverSend('LegacyClaimReleased', {
      claimId: claim.id,
      ownerId: claim.ownerId,
      contactId: claim.contactId,
    });

    const contact = await this.legacyContactRepository.getContact(claim.ownerId);
    // the claim's own contact, who may no longer be the current one when an interrupted release finishes
    const current = contact && sameId(contact.contactId, claim.contactId) ? contact : undefined;
    const ownerName = contact?.ownerName ?? (await this.userRepository.get(claim.ownerId, {}))?.name ?? 'Someone';
    const contactName = current?.contactName ?? (await this.userRepository.get(claim.contactId, {}))?.name ?? '';
    if (started.added) {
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
    await this.notifyUser(claim.contactId, {
      key: 'legacy-claim-released',
      claimId: claim.id,
      ownerId: claim.ownerId,
      args: { ownerName },
      email: RELEASED_EMAIL,
    });
    return true;
  }

  /**
   * The owner is warned of a claim. A round counts as sent (the next reminder is 3 days on) only once the in-app
   * notice and, when email is on, the email have both reached them (FL-1995); until then it stays due, and the next
   * nightly run sends only the channel that hasn't arrived this round. `movedTo` is a new release date, told and saved.
   */
  private async notifyOwnerOfClaim(
    claim: LegacyClaim,
    contactName: string,
    reminder: boolean,
    repository = this.legacyContactRepository,
    movedTo?: Date,
  ) {
    // a channel already delivered since the last finished round isn't sent again, until its own 3 days are up: while
    // the other keeps failing, the one that works must go on reminding
    const roundStart = claim.notifiedAt ? new Date(claim.notifiedAt).getTime() : -Infinity;
    const since = Math.max(roundStart, reminderCutoff(new Date()).getTime());
    const arrived = (at: Date | string | null) => !!at && new Date(at).getTime() > since;
    const skip = { app: arrived(claim.appNotifiedAt), email: arrived(claim.emailNotifiedAt) };
    const sent = await this.notifyUser(
      claim.ownerId,
      {
        key: reminder ? 'legacy-claim-reminder' : 'legacy-claim',
        claimId: claim.id,
        ownerId: claim.ownerId,
        args: { contactName },
        releaseAt: movedTo ?? new Date(claim.releaseAt),
        email: reminder ? REMINDER_EMAIL : CLAIM_EMAIL,
      },
      skip,
    );
    // email that is off (no address, no mail server) doesn't hold the round open
    const round = (skip.app || sent.app) && (skip.email || sent.email !== false);
    if (sent.app || sent.email || round || movedTo) {
      await repository.markNotified(claim.id, new Date(), {
        app: sent.app,
        email: sent.email === true,
        round,
        ...(movedTo && { releaseAt: movedTo }),
      });
    }
  }

  /** Waiting claims end when the owner changes or removes their contact; each contact is told. */
  private async notifyCancelled(cancelled: LegacyClaim[], ownerId: string, ownerName: string) {
    for (const claim of cancelled) {
      await this.notifyUser(claim.contactId, {
        key: 'legacy-claim-cancelled',
        claimId: claim.id,
        ownerId,
        args: { ownerName },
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

  /**
   * Tells the person in the app and by email, leaving out a channel `skip` names. Says what reached them: `app` the
   * notice stored, `email` the email queued, or null when it wasn't tried (skipped, no address, or email is off).
   */
  private async notifyUser(
    userId: string,
    notice: Notice,
    skip: { app?: boolean; email?: boolean } = {},
  ): Promise<{ app: boolean; email: boolean | null }> {
    const user = await this.userRepository.get(userId, {});
    if (!user) {
      return { app: false, email: false };
    }
    let app = false;
    const locale = localeOf(user.metadata);
    const args = notice.releaseAt ? { ...notice.args, date: formatDate(notice.releaseAt, locale) } : notice.args;
    if (!skip.app) {
      try {
        const { title, body } = legacyNoticeText(notice.key, args, locale);
        const item = await this.notificationRepository.create({
          userId,
          type: NotificationType.SystemMessage,
          level: NotificationLevel.Info,
          title,
          description: body,
          data: JSON.stringify({ kind: notice.key, ownerId: notice.ownerId, claimId: notice.claimId }),
        });
        app = true;
        this.websocketRepository.clientSend('on_notification', userId, mapNotification(item));
      } catch (error) {
        this.logger.warn(`Legacy contact notification not created: ${error}`);
      }
    }
    const email =
      notice.email && user.email && !skip.email ? await this.sendEmail(user.email, locale, notice.email, args) : null;
    return { app, email };
  }

  private async sendEmail(
    to: string,
    locale: string,
    email: NonNullable<Notice['email']>,
    values: Record<string, string>,
  ): Promise<boolean | null> {
    try {
      const { notifications, server, templates } = await this.getConfig({ withCache: true });
      if (!notifications.smtp.enabled) {
        return null;
      }
      const baseUrl = (await this.getPublicUrl(server)) || undefined;
      const html = await render(
        createElement(
          EmailLocaleContext.Provider,
          { value: locale },
          createElement(LegacyContactEmail, {
            baseUrl,
            showBranding: templates.email.showBranding,
            ...email,
            values,
          }),
        ),
        { pretty: false },
      );
      await this.jobRepository.queue({
        name: JobName.SendMail,
        data: { to, subject: emailText(locale, email.title, values), html, text: toPlainText(html) },
      });
      return true;
    } catch (error) {
      this.logger.warn(`Legacy contact email not queued: ${error}`);
      return false;
    }
  }
}
