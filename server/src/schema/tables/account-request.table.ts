import { Check, Column, ForeignKeyColumn, Index, PrimaryGeneratedColumn, Table } from '@frameleaf/sql-tools';
import type { Generated, Timestamp } from '@frameleaf/sql-tools';
import { UserTable } from 'src/schema/tables/user.table.js';

/**
 * FL-876: someone asked for an account from the sign-in page. Nothing is made until an administrator
 * approves it. An answered request is deleted, so nothing a person wrote is kept: `decidedAt`, `decidedById` and
 * `outcome` stay null.
 * One waiting request per email address: asking again while one waits changes nothing.
 */
@Table('account_request')
@Index({ name: 'account_request_email_waiting_key', columns: ['email'], unique: true, where: `("decidedAt" IS NULL)` })
@Index({ name: 'account_request_waiting_idx', columns: ['createdAt'], where: `("decidedAt" IS NULL)` })
@Check({
  name: 'account_request_outcome_check',
  expression: `outcome = ANY (ARRAY['approved'::text, 'declined'::text])`,
})
export class AccountRequestTable {
  @PrimaryGeneratedColumn()
  id!: Generated<string>;

  @Column({ type: 'text' })
  name!: string;

  /** Stored lowercased, as sign-in compares it. */
  @Column({ type: 'text' })
  email!: string;

  @Column({ type: 'text', nullable: true })
  message!: string | null;

  @Column({ type: 'timestamp with time zone', default: () => 'now()' })
  createdAt!: Generated<Timestamp>;

  @Column({ type: 'timestamp with time zone', nullable: true })
  decidedAt!: Timestamp | null;

  @ForeignKeyColumn(() => UserTable, { onDelete: 'SET NULL', onUpdate: 'CASCADE', index: false, nullable: true })
  decidedById!: string | null;

  @Column({ type: 'text', nullable: true })
  outcome!: string | null;
}

/**
 * Kept out of the shared `DB` interface, which is at the size TypeScript can still check (TS2590); the
 * repository types its own query builder with it.
 */
export type AccountRequestTables = { account_request: AccountRequestTable };
