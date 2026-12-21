import * as sql from '@frameleaf/sql-tools';
import * as schema from 'src/decorators.js';
import { MemoryTable } from 'src/schema/tables/memory.table.js';

/** Frameleaf 1.4.0 deletion audit log for memory-asset membership rows. */
@sql.Table({ name: 'memory_asset_audit' })
export class MemoryAssetAuditTable {
  @schema.PrimaryGeneratedUuidV7Column()
  id!: sql.Generated<string>;

  @sql.ForeignKeyColumn(() => MemoryTable, { type: 'uuid', onDelete: 'CASCADE', onUpdate: 'CASCADE' })
  memoryId!: string;

  @sql.Column({ type: 'uuid', index: true })
  assetId!: string;

  @sql.Column({ type: 'timestamp with time zone', default: () => 'clock_timestamp()', index: true })
  deletedAt!: sql.Generated<sql.Timestamp>;
}
