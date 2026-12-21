import * as sql from '@frameleaf/sql-tools';
import * as schema from 'src/decorators.js';
import { UserMetadataKey } from 'src/enum.js';

/** Frameleaf 1.4.0 deletion audit log for per-user metadata entries. */
@sql.Table({ name: 'user_metadata_audit' })
export class UserMetadataAuditTable {
  @schema.PrimaryGeneratedUuidV7Column()
  id!: sql.Generated<string>;

  @sql.Column({ type: 'uuid', indexName: 'IDX_user_metadata_audit_user_id' })
  userId!: string;

  @sql.Column({ type: 'character varying', indexName: 'IDX_user_metadata_audit_key' })
  key!: UserMetadataKey;

  @sql.Column({
    type: 'timestamp with time zone',
    default: () => 'clock_timestamp()',
    indexName: 'IDX_user_metadata_audit_deleted_at',
  })
  deletedAt!: sql.Generated<sql.Timestamp>;
}
