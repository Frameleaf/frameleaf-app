import * as sql from '@frameleaf/sql-tools';
import * as schema from 'src/decorators.js';

/** Frameleaf 1.4.0 deletion audit log for memory records. */
@sql.Table({ name: 'memory_audit' })
export class MemoryAuditTable {
  @schema.PrimaryGeneratedUuidV7Column()
  id!: sql.Generated<string>;

  @sql.Column({ type: 'uuid', index: true })
  memoryId!: string;

  @sql.Column({ type: 'uuid', index: true })
  userId!: string;

  @sql.Column({ type: 'timestamp with time zone', default: () => 'clock_timestamp()', index: true })
  deletedAt!: sql.Generated<sql.Timestamp>;
}
