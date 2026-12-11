import { Check, Column, ForeignKeyColumn, Index, PrimaryGeneratedColumn, Table } from '@frameleaf/sql-tools';
import type { Generated, Timestamp } from '@frameleaf/sql-tools';
import { UserTable } from 'src/schema/tables/user.table.js';

/**
 * FL-833: the one account an owner names as their legacy contact, and how long a claim waits. The contact
 * accepts before they can claim; `acceptedAt` is null until then, and naming someone else starts over.
 */
@Table('legacy_contact')
@Index({ name: 'legacy_contact_contactId_idx', columns: ['contactId'] })
@Check({ name: 'legacy_contact_waitDays_check', expression: `"waitDays" = ANY (ARRAY[7, 14, 30])` })
@Check({ name: 'legacy_contact_not_self_check', expression: `"ownerId" <> "contactId"` })
export class LegacyContactTable {
  @ForeignKeyColumn(() => UserTable, { primary: true, onDelete: 'CASCADE', onUpdate: 'CASCADE', index: false })
  ownerId!: string;

  @ForeignKeyColumn(() => UserTable, { onDelete: 'CASCADE', onUpdate: 'CASCADE', index: false, nullable: false })
  contactId!: string;

  @Column({ type: 'integer' })
  waitDays!: number;

  @Column({ type: 'timestamp with time zone', default: () => 'now()' })
  invitedAt!: Generated<Timestamp>;

  @Column({ type: 'timestamp with time zone', nullable: true })
  acceptedAt!: Timestamp | null;

  /**
   * Owner decision 2026-12-08, "wrap at naming": the owner's Locked private key sealed to the contact's
   * public key, made once the contact accepted and the owner's key is open. Only a release opens it.
   * Naming someone else or removing the contact deletes it.
   */
  @Column({ type: 'bytea', nullable: true })
  lockedKeyWrap!: Buffer | null;

  /** The owner's public key (base64) `lockedKeyWrap` holds the private half of; a new key pair wraps again. */
  @Column({ type: 'text', nullable: true })
  lockedKeyWrapOwnerKey!: string | null;
}

/**
 * FL-833: a contact's request for an owner's library. `outcome` is `waiting` until the owner refuses
 * (`refused`), the wait passes (`released`), or the owner changes or removes their contact (`cancelled`).
 * `notifiedAt` is when the owner was last told (every 3 days while it waits). `partnerStartedAt` is set
 * once the partnership a release starts exists, so a release interrupted after its claim was marked
 * finishes on the next run.
 */
@Table('legacy_claim')
@Index({ name: 'legacy_claim_ownerId_idx', columns: ['ownerId'] })
@Index({ name: 'legacy_claim_contactId_idx', columns: ['contactId'] })
@Index({ name: 'legacy_claim_waiting_idx', columns: ['releaseAt'], where: `(outcome = 'waiting'::text)` })
// one waiting claim per owner: a second request while one waits gets the same claim
@Index({
  name: 'legacy_claim_ownerId_waiting_key',
  columns: ['ownerId'],
  unique: true,
  where: `(outcome = 'waiting'::text)`,
})
@Check({
  name: 'legacy_claim_outcome_check',
  expression: `outcome = ANY (ARRAY['waiting'::text, 'refused'::text, 'released'::text, 'cancelled'::text])`,
})
export class LegacyClaimTable {
  @PrimaryGeneratedColumn()
  id!: Generated<string>;

  @ForeignKeyColumn(() => UserTable, { onDelete: 'CASCADE', onUpdate: 'CASCADE', index: false, nullable: false })
  ownerId!: string;

  @ForeignKeyColumn(() => UserTable, { onDelete: 'CASCADE', onUpdate: 'CASCADE', index: false, nullable: false })
  contactId!: string;

  @Column({ type: 'timestamp with time zone', default: () => 'now()' })
  requestedAt!: Generated<Timestamp>;

  @Column({ type: 'timestamp with time zone' })
  releaseAt!: Timestamp;

  @Column({ type: 'text', default: 'waiting' })
  outcome!: Generated<string>;

  @Column({ type: 'timestamp with time zone', nullable: true })
  notifiedAt!: Timestamp | null;

  /** FL-1995: when the in-app notice and the email last reached the owner; a round ends once both have, or email is off. */
  @Column({ type: 'timestamp with time zone', nullable: true })
  appNotifiedAt!: Timestamp | null;

  @Column({ type: 'timestamp with time zone', nullable: true })
  emailNotifiedAt!: Timestamp | null;

  @Column({ type: 'timestamp with time zone', nullable: true })
  decidedAt!: Timestamp | null;

  @Column({ type: 'timestamp with time zone', nullable: true })
  partnerStartedAt!: Timestamp | null;

  /**
   * The contact's sealed copy of the owner's Locked key, moved here from `legacy_contact` when the claim is
   * released (or wrapped later, at the owner's next unlock), so changing or removing the contact afterwards
   * keeps the handover. Ending the partnership deletes it.
   */
  @Column({ type: 'bytea', nullable: true })
  lockedKeyWrap!: Buffer | null;

  @Column({ type: 'text', nullable: true })
  lockedKeyWrapOwnerKey!: string | null;

  /**
   * When the owner removed the partnership a release started. A revoked release is never resumed or handed
   * over again, even if the owner later adds the same person as an ordinary partner.
   */
  @Column({ type: 'timestamp with time zone', nullable: true })
  revokedAt!: Timestamp | null;
}

/**
 * Kept out of the shared `DB` interface, which is at the size TypeScript can still check, and added to a
 * query builder with `db.withTables<LegacyContactTables>()` where it is used.
 */
export type LegacyContactTables = { legacy_contact: LegacyContactTable; legacy_claim: LegacyClaimTable };
