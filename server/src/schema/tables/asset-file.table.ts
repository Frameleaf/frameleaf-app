import * as sql from '@frameleaf/sql-tools';
import * as schema from 'src/decorators.js';
import { AssetFileType } from 'src/enum.js';
import { AssetTable } from 'src/schema/tables/asset.table.js';
import { connect_event_asset_ready } from 'src/schema/tables/connect-event.table.js';
import { PhysicalFileTable } from 'src/schema/tables/physical-file.table.js';

/** Scoped in migration to `UPDATE OF "assetId", type, path, "isEdited"` for Connect readiness notifications. */
const CONNECT_ASSET_FILE_READY_TRIGGER: sql.TriggerOptions = {
  name: 'connect_event_asset_file_ready',
  timing: 'after',
  actions: ['insert', 'update'],
  scope: 'row',
  functionName: connect_event_asset_ready.name,
};

const ASSET_TYPE_EDITED_UNIQUE: sql.UniqueOptions = {
  columns: ['assetId', 'type', 'isEdited'],
};

/** Dedicated Frameleaf index supporting storage-move and file-deletion lookups by path (FL-179). */
const PATH_LOOKUP_INDEX: sql.IndexOptions = {
  name: 'asset_file_path_frameleaf_idx',
  columns: ['path'],
};

/** Frameleaf 1.4.0 schema definition for generated renditions and derived files per asset. */
@sql.Trigger(CONNECT_ASSET_FILE_READY_TRIGGER)
@sql.Table({ name: 'asset_file' })
@sql.Unique(ASSET_TYPE_EDITED_UNIQUE)
@sql.Index(PATH_LOOKUP_INDEX)
@schema.UpdatedAtTrigger('asset_file_updatedAt')
export class AssetFileTable {
  @sql.PrimaryGeneratedColumn({ strategy: 'uuid' })
  id!: sql.Generated<string>;

  /** Covered by (`assetId`, `type`, `isEdited`) unique constraint; separate FK index suppressed. */
  @sql.ForeignKeyColumn(() => AssetTable, {
    onDelete: 'CASCADE',
    onUpdate: 'CASCADE',
    index: false,
  })
  assetId!: string;

  @sql.Column({ type: 'timestamp with time zone', default: () => 'now()' })
  createdAt!: sql.Generated<sql.Timestamp>;

  @sql.Column({ type: 'timestamp with time zone', default: () => 'now()' })
  updatedAt!: sql.Generated<sql.Timestamp>;

  @sql.Column({ type: 'character varying' })
  type!: AssetFileType;

  @sql.Column({ type: 'character varying' })
  path!: string;

  /** Digest of source checksum, edit revision, renderer, dimensions, gamut, and dynamic range. */
  @sql.Column({ type: 'character varying', nullable: true })
  renditionIdentity!: sql.Generated<string | null>;

  @sql.ForeignKeyColumn(() => PhysicalFileTable, {
    nullable: true,
    onDelete: 'SET NULL',
    onUpdate: 'CASCADE',
    index: true,
  })
  physicalFileId!: string | null;

  @schema.UpdateIdColumn({ index: true })
  updateId!: sql.Generated<string>;

  @sql.Column({ type: 'boolean', default: false })
  isEdited!: sql.Generated<boolean>;

  @sql.Column({ type: 'boolean', default: false })
  isProgressive!: sql.Generated<boolean>;

  @sql.Column({ type: 'boolean', default: false })
  isTransparent!: sql.Generated<boolean>;
}
