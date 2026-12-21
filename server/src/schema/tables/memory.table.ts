import * as sql from '@frameleaf/sql-tools';
import * as schema from 'src/decorators.js';
import { MemoryType } from 'src/enum.js';
import * as fn from 'src/schema/functions.js';
import { AlbumTable } from 'src/schema/tables/album.table.js';
import { UserTable } from 'src/schema/tables/user.table.js';

/** Supports newest-first paginated memory feeds per owner (FL-1213). */
const OWNER_SHOW_ORDER_INDEX: sql.IndexOptions = {
  name: 'memory_owner_show_order_idx',
  expression: '"ownerId", "showAt" DESC NULLS LAST, "memoryAt" DESC',
  where: '"deletedAt" IS NULL',
};

const DELETE_AUDIT_TRIGGER: Omit<sql.TriggerFunctionOptions, 'timing' | 'actions'> = {
  scope: 'statement',
  function: fn.memory_delete_audit,
  referencingOldTableAs: 'old',
  when: 'pg_trigger_depth() = 0',
};

/** Frameleaf 1.4.0 schema definition for generated timeline and occasion memories. */
@sql.Table({ name: 'memory' })
@sql.Index(OWNER_SHOW_ORDER_INDEX)
@schema.UpdatedAtTrigger('memory_updatedAt')
@sql.AfterDeleteTrigger(DELETE_AUDIT_TRIGGER)
export class MemoryTable {
  @sql.PrimaryGeneratedColumn({ strategy: 'uuid' })
  id!: sql.Generated<string>;

  @sql.Column({ type: 'timestamp with time zone', default: () => 'now()' })
  createdAt!: sql.Generated<sql.Timestamp>;

  @sql.Column({ type: 'timestamp with time zone', default: () => 'now()' })
  updatedAt!: sql.Generated<sql.Timestamp>;

  @sql.Column({ type: 'timestamp with time zone', nullable: true })
  deletedAt!: sql.Timestamp | null;

  @sql.ForeignKeyColumn(() => UserTable, { nullable: false, onDelete: 'CASCADE', onUpdate: 'CASCADE' })
  ownerId!: string;

  @sql.Column({ type: 'character varying' })
  type!: MemoryType;

  @sql.Column({ type: 'jsonb' })
  data!: Record<string, unknown>;

  /** Prevents scheduled cleanup from expiring the memory when true. */
  @sql.Column({ type: 'boolean', default: false })
  isSaved!: sql.Generated<boolean>;

  /** Reference timestamp governing ascending memory ordering. */
  @sql.Column({ type: 'timestamp with time zone' })
  memoryAt!: sql.Timestamp;

  /** Timestamp when the owner last viewed this memory. */
  @sql.Column({ type: 'timestamp with time zone', nullable: true })
  seenAt!: sql.Timestamp | null;

  @sql.Column({ type: 'timestamp with time zone', nullable: true })
  showAt!: sql.Timestamp | null;

  @sql.Column({ type: 'timestamp with time zone', nullable: true })
  hideAt!: sql.Timestamp | null;

  /** Occasion classifier for person recap memories; null for other memory types (FL-880). */
  @sql.Column({ type: 'text', nullable: true })
  occasion!: string | null;

  /** Shared space that sourced a cross-member memory; null for owner-only memories (FL-829). */
  @sql.ForeignKeyColumn(() => AlbumTable, { nullable: true, onDelete: 'CASCADE', onUpdate: 'CASCADE' })
  sourceSpaceId!: string | null;

  @schema.UpdateIdColumn({ index: true })
  updateId!: sql.Generated<string>;
}
