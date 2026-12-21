import * as sql from '@frameleaf/sql-tools';
import * as schema from 'src/decorators.js';

/** Frameleaf 1.4.0 deletion audit log for partner-sharing links. */
@sql.Table({ name: 'partner_audit' })
export class PartnerAuditTable {
  @schema.PrimaryGeneratedUuidV7Column()
  id!: sql.Generated<string>;

  @sql.Column({ type: 'uuid', index: true })
  sharedById!: string;

  @sql.Column({ type: 'uuid', index: true })
  sharedWithId!: string;

  @sql.Column({ type: 'timestamp with time zone', default: () => 'clock_timestamp()', index: true })
  deletedAt!: sql.Generated<sql.Timestamp>;
}
