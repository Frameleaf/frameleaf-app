import {
  Column,
  CreateDateColumn,
  ForeignKeyColumn,
  Index,
  PrimaryGeneratedColumn,
  Table,
  Trigger,
  Unique,
  UpdateDateColumn,
} from '@frameleaf/sql-tools';
import type { Generated, Timestamp } from '@frameleaf/sql-tools';
import { UpdateIdColumn, UpdatedAtTrigger } from 'src/decorators.js';
import { AssetFileType } from 'src/enum.js';
import { AssetTable } from 'src/schema/tables/asset.table.js';
import { connect_event_asset_ready } from 'src/schema/tables/connect-event.table.js';
import { PhysicalFileTable } from 'src/schema/tables/physical-file.table.js';

// Migration 1796124000000 scopes updates to `UPDATE OF "assetId", type, path, "isEdited"`.
@Trigger({
  name: 'connect_event_asset_file_ready',
  timing: 'after',
  actions: ['insert', 'update'],
  scope: 'row',
  functionName: connect_event_asset_ready.name,
})
@Table('asset_file')
@Unique({ columns: ['assetId', 'type', 'isEdited'] })
// FL-179 (migration 2100000000640): storage moves and FileDelete look file rows up by path
// a Frameleaf name, so an index upstream adds with the default name cannot collide with it
@Index({ name: 'asset_file_path_frameleaf_idx', columns: ['path'] })
@UpdatedAtTrigger('asset_file_updatedAt')
export class AssetFileTable {
  @PrimaryGeneratedColumn()
  id!: Generated<string>;

  // Covered by asset_file_assetId_type_isEdited_uq leading column (migration 1796124000000)
  @ForeignKeyColumn(() => AssetTable, { onDelete: 'CASCADE', onUpdate: 'CASCADE', index: false })
  assetId!: string;

  @CreateDateColumn()
  createdAt!: Generated<Timestamp>;

  @UpdateDateColumn()
  updatedAt!: Generated<Timestamp>;

  @Column()
  type!: AssetFileType;

  @Column()
  path!: string;

  /** Hash of source checksum, edit revision, renderer, dimensions, gamut and dynamic range. */
  @Column({ nullable: true })
  renditionIdentity!: Generated<string | null>;

  @ForeignKeyColumn(() => PhysicalFileTable, { nullable: true, onDelete: 'SET NULL', onUpdate: 'CASCADE', index: true })
  physicalFileId!: string | null;

  @UpdateIdColumn({ index: true })
  updateId!: Generated<string>;

  @Column({ type: 'boolean', default: false })
  isEdited!: Generated<boolean>;

  @Column({ type: 'boolean', default: false })
  isProgressive!: Generated<boolean>;

  @Column({ type: 'boolean', default: false })
  isTransparent!: Generated<boolean>;
}
