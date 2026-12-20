import * as sql from '@frameleaf/sql-tools';
import * as schema from 'src/decorators.js';

/** Frameleaf 1.4.0 deletion audit log for user account records. */
@sql.Table({ name: 'user_audit' })
export class UserAuditTable {
  @schema.PrimaryGeneratedUuidV7Column()
  id!: sql.Generated<string>;

  @sql.Column({ type: 'uuid' })
  userId!: string;

  @sql.Column({ type: 'timestamp with time zone', default: () => 'clock_timestamp()', index: true })
  deletedAt!: sql.Generated<sql.Timestamp>;
}
