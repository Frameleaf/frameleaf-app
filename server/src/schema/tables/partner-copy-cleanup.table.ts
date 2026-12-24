import { Check, Column, ForeignKeyColumn, PrimaryColumn, Table } from '@frameleaf/sql-tools';
import type { Generated, Timestamp } from '@frameleaf/sql-tools';
import { UserTable } from 'src/schema/tables/user.table.js';

/**
 * Resumable background removal of partner-shared copies owned by `ownerId` from `partnerSharedById`.
 * `partnerSharedById` intentionally has no foreign key so cleanup still works after a partnership ends
 * or the former partner's account is removed.
 */
@Table('partner_copy_cleanup')
@Check({
  name: 'partner_copy_cleanup_state_check',
  expression: `state = ANY (ARRAY['pending'::text, 'running'::text, 'done'::text, 'failed'::text])`,
})
export class PartnerCopyCleanupTable {
  @ForeignKeyColumn(() => UserTable, { onDelete: 'CASCADE', onUpdate: 'CASCADE', primary: true, index: false })
  ownerId!: string;

  @PrimaryColumn({ type: 'uuid' })
  partnerSharedById!: string;

  @Column({ type: 'text', default: 'pending' })
  state!: Generated<string>;

  @Column({ type: 'uuid', nullable: true })
  cursor!: string | null;

  @Column({ type: 'integer', default: 0 })
  total!: Generated<number>;

  @Column({ type: 'integer', default: 0 })
  done!: Generated<number>;

  @Column({ type: 'timestamp with time zone', default: () => 'clock_timestamp()' })
  updatedAt!: Generated<Timestamp>;
}
