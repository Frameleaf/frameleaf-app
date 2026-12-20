import * as sql from '@frameleaf/sql-tools';
import * as schema from 'src/decorators.js';

/** Frameleaf 1.4.0 deletion audit log for person-group cluster records. */
@sql.Table({ name: 'person_group_audit' })
export class PersonGroupAuditTable {
  @schema.PrimaryGeneratedUuidV7Column()
  id!: sql.Generated<string>;

  @sql.Column({ type: 'uuid', index: true })
  personGroupId!: string;

  @sql.Column({ type: 'uuid', index: true })
  clusterGroupId!: string;

  @sql.Column({ type: 'timestamp with time zone', default: () => 'clock_timestamp()', index: true })
  deletedAt!: sql.Generated<sql.Timestamp>;
}
