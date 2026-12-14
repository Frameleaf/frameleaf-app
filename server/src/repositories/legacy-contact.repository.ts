import { Injectable } from '@nestjs/common';
import { ExpressionBuilder, Kysely, Selectable, sql } from 'kysely';
import { InjectKysely } from 'nestjs-kysely';
import { DB } from 'src/schema/index.js';
import { LegacyClaimTable, LegacyContactTable, LegacyContactTables } from 'src/schema/tables/legacy-contact.table.js';

/**
 * FL-833: the legacy contact tables, typed on their own. ponytail: kept out of `DB`, because one more table there
 * takes the server over TypeScript's union limit (TS2590); move them into `DB` once that ceiling is dealt with.
 */
type LegacyDB = Pick<DB, 'user' | 'partner'> & LegacyContactTables;

export type LegacyContact = Selectable<LegacyContactTable>;
export type LegacyClaim = Selectable<LegacyClaimTable>;
export type LegacyContactWithNames = LegacyContact & { ownerName: string; contactName: string };

export enum LegacyClaimOutcome {
  Waiting = 'waiting',
  Refused = 'refused',
  Released = 'released',
  Cancelled = 'cancelled',
}

@Injectable()
export class LegacyContactRepository {
  private db: Kysely<LegacyDB>;

  constructor(@InjectKysely() db: Kysely<DB>) {
    this.db = db as unknown as Kysely<LegacyDB>;
  }

  /**
   * Runs `work` in one transaction holding an owner-scoped advisory lock, on a repository bound to that
   * transaction: claims and contact changes for one owner never interleave, whether or not the owner has a
   * contact row yet (a row lock would lock nothing then). The lock ends with the transaction.
   */
  withOwnerLock<T>(ownerId: string, work: (locked: LegacyContactRepository) => Promise<T>): Promise<T> {
    return this.db.transaction().execute(async (trx) => {
      await sql`SELECT pg_advisory_xact_lock(hashtext(${`legacy_contact:${ownerId.toLowerCase()}`}))`.execute(trx);
      return work(new LegacyContactRepository(trx as unknown as Kysely<DB>));
    });
  }

  private contactsWithNames() {
    return this.db
      .selectFrom('legacy_contact')
      .innerJoin('user as owner', 'owner.id', 'legacy_contact.ownerId')
      .innerJoin('user as contact', 'contact.id', 'legacy_contact.contactId')
      .where('owner.deletedAt', 'is', null)
      .where('contact.deletedAt', 'is', null)
      .selectAll('legacy_contact')
      .select(['owner.name as ownerName', 'contact.name as contactName']);
  }

  /** The owner's legacy contact, when that person's account is still here. */
  getContact(ownerId: string): Promise<LegacyContactWithNames | undefined> {
    return this.contactsWithNames().where('legacy_contact.ownerId', '=', ownerId).executeTakeFirst();
  }

  /** Everyone who named this person as their legacy contact. */
  getNamingMe(contactId: string): Promise<LegacyContactWithNames[]> {
    return this.contactsWithNames()
      .where('legacy_contact.contactId', '=', contactId)
      .orderBy('legacy_contact.invitedAt', 'asc')
      .execute();
  }

  /** Name a contact (or change the wait). A different contact starts over: invited now and not yet accepted. */
  async setContact(ownerId: string, contactId: string, waitDays: number): Promise<LegacyContact> {
    return this.db
      .insertInto('legacy_contact')
      .values({ ownerId, contactId, waitDays })
      .onConflict((oc) =>
        oc.column('ownerId').doUpdateSet((eb) => ({
          waitDays: eb.ref('excluded.waitDays'),
          contactId: eb.ref('excluded.contactId'),
          invitedAt: eb
            .case()
            .when('legacy_contact.contactId', '=', eb.ref('excluded.contactId'))
            .then(eb.ref('legacy_contact.invitedAt'))
            .else(eb.ref('excluded.invitedAt'))
            .end(),
          acceptedAt: eb
            .case()
            .when('legacy_contact.contactId', '=', eb.ref('excluded.contactId'))
            .then(eb.ref('legacy_contact.acceptedAt'))
            .else(null)
            .end(),
          // the Locked key wrap was sealed to the old contact: naming someone else deletes it
          lockedKeyWrap: eb
            .case()
            .when('legacy_contact.contactId', '=', eb.ref('excluded.contactId'))
            .then(eb.ref('legacy_contact.lockedKeyWrap'))
            .else(null)
            .end(),
          lockedKeyWrapOwnerKey: eb
            .case()
            .when('legacy_contact.contactId', '=', eb.ref('excluded.contactId'))
            .then(eb.ref('legacy_contact.lockedKeyWrapOwnerKey'))
            .else(null)
            .end(),
        })),
      )
      .returningAll()
      .executeTakeFirstOrThrow();
  }

  async removeContact(ownerId: string): Promise<LegacyContact | undefined> {
    return this.db.deleteFrom('legacy_contact').where('ownerId', '=', ownerId).returningAll().executeTakeFirst();
  }

  /** The named contact accepts; undefined when they are no longer the named one or had already accepted. */
  async accept(ownerId: string, contactId: string): Promise<LegacyContact | undefined> {
    return this.db
      .updateTable('legacy_contact')
      .set({ acceptedAt: sql<Date>`now()` })
      .where('ownerId', '=', ownerId)
      .where('contactId', '=', contactId)
      .where('acceptedAt', 'is', null)
      .returningAll()
      .executeTakeFirst();
  }

  /**
   * Deletes the partnership owner → contact. Used with `revokeReleases` in one owner-locked transaction
   * (`LockedEncryptionService.removePartnership`), so a failed delete leaves the release as it was.
   */
  async removePartnership(ownerId: string, contactId: string): Promise<void> {
    await this.db
      .deleteFrom('partner')
      .where('sharedById', '=', ownerId)
      .where('sharedWithId', '=', contactId)
      .execute();
  }

  /**
   * Stores the owner's sealed Locked key for this contact: on the contact row while they are the accepted
   * contact, and on their released, unrevoked claims while the partnership a release started still exists.
   * Under the owner lock, so it never interleaves with a release starting its partnership (see `release`).
   */
  setLockedKeyWrap(ownerId: string, contactId: string, wrap: Buffer, ownerKey: string): Promise<void> {
    return this.withOwnerLock(ownerId, (locked) => locked.writeLockedKeyWrap(ownerId, contactId, wrap, ownerKey));
  }

  private async writeLockedKeyWrap(ownerId: string, contactId: string, wrap: Buffer, ownerKey: string) {
    await this.db
      .updateTable('legacy_contact')
      .set({ lockedKeyWrap: wrap, lockedKeyWrapOwnerKey: ownerKey })
      .where('ownerId', '=', ownerId)
      .where('contactId', '=', contactId)
      .where('acceptedAt', 'is not', null)
      .execute();
    await this.db
      .updateTable('legacy_claim')
      .set({ lockedKeyWrap: wrap, lockedKeyWrapOwnerKey: ownerKey })
      .where('ownerId', '=', ownerId)
      .where('contactId', '=', contactId)
      .where((eb) => this.activeRelease(eb))
      .execute();
  }

  /** A released claim the owner has not revoked, whose partnership still exists. */
  private activeRelease(eb: ExpressionBuilder<LegacyDB, 'legacy_claim'>) {
    return eb.and([
      eb('legacy_claim.outcome', '=', LegacyClaimOutcome.Released),
      eb('legacy_claim.revokedAt', 'is', null),
      eb.exists(
        eb
          .selectFrom('partner')
          .select('partner.sharedById')
          .whereRef('partner.sharedById', '=', 'legacy_claim.ownerId')
          .whereRef('partner.sharedWithId', '=', 'legacy_claim.contactId'),
      ),
    ]);
  }

  /** Active released claims on this owner's library (see `activeRelease`), with their sealed key, if any. */
  getReleasedClaims(ownerId: string): Promise<LegacyClaim[]> {
    return this.db
      .selectFrom('legacy_claim')
      .selectAll()
      .where('ownerId', '=', ownerId)
      .where((eb) => this.activeRelease(eb))
      .execute();
  }

  /** The owners whose active released claim (see `activeRelease`) holds a sealed key for this contact. */
  async getReleasedWrapOwners(contactId: string): Promise<string[]> {
    const rows = await this.db
      .selectFrom('legacy_claim')
      .select('legacy_claim.ownerId')
      .distinct()
      .where('legacy_claim.contactId', '=', contactId)
      .where('legacy_claim.lockedKeyWrap', 'is not', null)
      .where((eb) => this.activeRelease(eb))
      .execute();
    return rows.map(({ ownerId }) => ownerId);
  }

  /** This contact's sealed key for the owner, read fresh: only from an active released claim, newest first. */
  getReleasedWrap(
    ownerId: string,
    contactId: string,
  ): Promise<{ lockedKeyWrap: Buffer; ownerKey: string } | undefined> {
    return this.db
      .selectFrom('legacy_claim')
      .where('legacy_claim.ownerId', '=', ownerId)
      .where('legacy_claim.contactId', '=', contactId)
      .where('legacy_claim.lockedKeyWrap', 'is not', null)
      .where('legacy_claim.lockedKeyWrapOwnerKey', 'is not', null)
      .where((eb) => this.activeRelease(eb))
      .select([
        sql<Buffer>`legacy_claim."lockedKeyWrap"`.as('lockedKeyWrap'),
        sql<string>`legacy_claim."lockedKeyWrapOwnerKey"`.as('ownerKey'),
      ])
      .orderBy('legacy_claim.decidedAt', 'desc')
      .limit(1)
      .executeTakeFirst();
  }

  /**
   * The owner is removing the partnership a release started: the release is revoked for good (never resumed
   * or handed over again) and its sealed keys are deleted. Runs before the partner row goes, under the owner lock.
   */
  async revokeReleases(ownerId: string, contactId: string): Promise<void> {
    await this.db
      .updateTable('legacy_claim')
      .set((eb) => ({ revokedAt: eb.fn('now'), lockedKeyWrap: null, lockedKeyWrapOwnerKey: null }))
      .where('ownerId', '=', ownerId)
      .where('contactId', '=', contactId)
      .where('outcome', '=', LegacyClaimOutcome.Released)
      .where('revokedAt', 'is', null)
      .execute();
  }

  /**
   * The owner dropped the designation (removed or replaced the contact): releases whose partnership was never
   * recorded are revoked for good, with their wraps deleted, except those of `keepContactId` (still named).
   * A completed handover (`partnerStartedAt` set) stays; only removing the partner ends it. Returns the
   * contacts revoked. Run under the owner lock.
   */
  async revokeUnfinishedReleases(ownerId: string, keepContactId?: string): Promise<string[]> {
    let query = this.db
      .updateTable('legacy_claim')
      .set((eb) => ({ revokedAt: eb.fn('now'), lockedKeyWrap: null, lockedKeyWrapOwnerKey: null }))
      .where('ownerId', '=', ownerId)
      .where('outcome', '=', LegacyClaimOutcome.Released)
      .where('partnerStartedAt', 'is', null)
      .where('revokedAt', 'is', null);
    if (keepContactId) {
      query = query.where('contactId', '!=', keepContactId);
    }
    const rows = await query.returning('contactId').execute();
    return [...new Set(rows.map(({ contactId }) => contactId))];
  }

  /**
   * A wrap made after `markReleased` (the owner unlocked before the release's partnership existed) reaches the
   * claim: copied from the contact row while it is still this contact's and differs. Never for a revoked claim.
   */
  async reconcileClaimWrap(id: string): Promise<void> {
    await this.db
      .updateTable('legacy_claim')
      .set((eb) => ({
        lockedKeyWrap: this.claimContact(eb).select('legacy_contact.lockedKeyWrap'),
        lockedKeyWrapOwnerKey: this.claimContact(eb).select('legacy_contact.lockedKeyWrapOwnerKey'),
      }))
      .where('id', '=', id)
      .where('outcome', '=', LegacyClaimOutcome.Released)
      .where('revokedAt', 'is', null)
      .where((eb) =>
        eb.exists(
          this.claimContact(eb)
            .select('legacy_contact.ownerId')
            .where('legacy_contact.lockedKeyWrap', 'is not', null)
            .where(sql<boolean>`legacy_contact."lockedKeyWrap" is distinct from legacy_claim."lockedKeyWrap"`),
        ),
      )
      .execute();
  }

  private claimContact(eb: ExpressionBuilder<LegacyDB, 'legacy_claim'>) {
    return eb
      .selectFrom('legacy_contact')
      .whereRef('legacy_contact.ownerId', '=', 'legacy_claim.ownerId')
      .whereRef('legacy_contact.contactId', '=', 'legacy_claim.contactId');
  }

  /** Every waiting claim on the owner's library ends as cancelled; returns the claims it ended. */
  cancelWaitingClaims(ownerId: string): Promise<LegacyClaim[]> {
    return this.db
      .updateTable('legacy_claim')
      .set((eb) => ({ outcome: LegacyClaimOutcome.Cancelled, decidedAt: eb.fn('now') }))
      .where('ownerId', '=', ownerId)
      .where('outcome', '=', LegacyClaimOutcome.Waiting)
      .returningAll()
      .execute();
  }

  getClaim(id: string): Promise<LegacyClaim | undefined> {
    return this.db.selectFrom('legacy_claim').selectAll().where('id', '=', id).executeTakeFirst();
  }

  /** The newest claim this contact made on this owner's library. */
  getLatestClaim(ownerId: string, contactId: string): Promise<LegacyClaim | undefined> {
    return this.db
      .selectFrom('legacy_claim')
      .selectAll()
      .where('ownerId', '=', ownerId)
      .where('contactId', '=', contactId)
      .orderBy('requestedAt', 'desc')
      .limit(1)
      .executeTakeFirst();
  }

  /** A new waiting claim, or undefined when the owner's library already has one waiting. */
  createClaim(values: { ownerId: string; contactId: string; releaseAt: Date }): Promise<LegacyClaim | undefined> {
    return (
      this.db
        .insertInto('legacy_claim')
        .values({ ...values, notifiedAt: null })
        // the partial unique index is matched by its literal predicate; a bound parameter would not match it
        .onConflict((oc) =>
          oc
            .column('ownerId')
            .where(sql<boolean>`outcome = 'waiting'`)
            .doNothing(),
        )
        .returningAll()
        .executeTakeFirst()
    );
  }

  /** The owner refuses a waiting claim; undefined when it is not theirs or no longer waiting. */
  refuse(id: string, ownerId: string): Promise<LegacyClaim | undefined> {
    return this.db
      .updateTable('legacy_claim')
      .set((eb) => ({ outcome: LegacyClaimOutcome.Refused, decidedAt: eb.fn('now') }))
      .where('id', '=', id)
      .where('ownerId', '=', ownerId)
      .where('outcome', '=', LegacyClaimOutcome.Waiting)
      .returningAll()
      .executeTakeFirst();
  }

  /**
   * Waiting claims whose wait has passed, and released claims whose partnership was never recorded. A claim whose
   * first warning hasn't gone out on every channel that is on (`notifiedAt` is null) is never due: its wait hasn't
   * started. The email counts once it is queued; a later refusal by the mail server isn't known here.
   */
  getDueReleases(now: Date): Promise<LegacyClaim[]> {
    return this.db
      .selectFrom('legacy_claim')
      .selectAll()
      .where((eb) =>
        eb.or([
          eb.and([
            eb('outcome', '=', LegacyClaimOutcome.Waiting),
            eb('releaseAt', '<=', now),
            eb('notifiedAt', 'is not', null),
          ]),
          eb.and([
            eb('outcome', '=', LegacyClaimOutcome.Released),
            eb('partnerStartedAt', 'is', null),
            // a release the owner revoked (removed its partnership) is never resumed
            eb('revokedAt', 'is', null),
          ]),
        ]),
      )
      .orderBy('releaseAt', 'asc')
      .execute();
  }

  /** Waiting claims whose owner was last told on or before `before`. */
  getDueReminders(before: Date): Promise<LegacyClaim[]> {
    return this.db
      .selectFrom('legacy_claim')
      .selectAll()
      .where('outcome', '=', LegacyClaimOutcome.Waiting)
      .where((eb) => eb.or([eb('notifiedAt', 'is', null), eb('notifiedAt', '<=', before)]))
      .execute();
  }

  /**
   * FL-1995: record what reached the owner; `notifiedAt` (the end of a reminder round) only when every channel did.
   * `releaseAt` moves the release date, while the first warning is still being retried.
   */
  async markNotified(
    id: string,
    at: Date,
    done: { app?: boolean; email?: boolean; round?: boolean; releaseAt?: Date },
  ): Promise<void> {
    await this.db
      .updateTable('legacy_claim')
      .set({
        ...(done.app && { appNotifiedAt: at }),
        ...(done.email && { emailNotifiedAt: at }),
        ...(done.round && { notifiedAt: at }),
        ...(done.releaseAt && { releaseAt: done.releaseAt }),
      })
      .where('id', '=', id)
      .where('outcome', '=', LegacyClaimOutcome.Waiting)
      .execute();
  }

  /**
   * A waiting claim becomes released, taking the contact's sealed Locked key with it; undefined when it was
   * refused or cancelled meanwhile, or its contact is no longer the owner's accepted one.
   */
  markReleased(id: string): Promise<LegacyClaim | undefined> {
    const current = (eb: ExpressionBuilder<LegacyDB, 'legacy_claim'>) => this.claimContact(eb);
    return this.db
      .updateTable('legacy_claim')
      .set((eb) => ({
        outcome: LegacyClaimOutcome.Released,
        decidedAt: eb.fn('now'),
        lockedKeyWrap: current(eb).select('legacy_contact.lockedKeyWrap'),
        lockedKeyWrapOwnerKey: current(eb).select('legacy_contact.lockedKeyWrapOwnerKey'),
      }))
      .where('id', '=', id)
      .where('outcome', '=', LegacyClaimOutcome.Waiting)
      .where((eb) =>
        eb.exists(current(eb).select('legacy_contact.ownerId').where('legacy_contact.acceptedAt', 'is not', null)),
      )
      .returningAll()
      .executeTakeFirst();
  }

  /** The release is recorded as complete, only while it is still active (released, not revoked). */
  async markPartnerStarted(id: string): Promise<boolean> {
    const row = await this.db
      .updateTable('legacy_claim')
      .set((eb) => ({ partnerStartedAt: eb.fn('now') }))
      .where('id', '=', id)
      .where('outcome', '=', LegacyClaimOutcome.Released)
      .where('revokedAt', 'is', null)
      .returning('id')
      .executeTakeFirst();
    return !!row;
  }
}
