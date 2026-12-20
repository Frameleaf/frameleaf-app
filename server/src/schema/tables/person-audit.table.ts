import * as sql from '@frameleaf/sql-tools';
import * as schema from 'src/decorators.js';

/** Frameleaf 1.4.0 deletion audit log for user-owned person records. */
@sql.Table({ name: 'person_audit' })
export class PersonAuditTable {
  @schema.PrimaryGeneratedUuidV7Column()
  id!: sql.Generated<string>;

  @sql.Column({ type: 'uuid', index: true })
  personGroupId!: string;

  @sql.Column({ type: 'uuid', index: true })
  ownerId!: string;

  @sql.Column({ type: 'timestamp with time zone', default: () => 'clock_timestamp()', index: true })
  deletedAt!: sql.Generated<sql.Timestamp>;
}
