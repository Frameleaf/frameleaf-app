import * as sql from '@frameleaf/sql-tools';
import * as schema from 'src/decorators.js';
import * as fn from 'src/schema/functions.js';
import { AlbumTable } from 'src/schema/tables/album.table.js';
import { AssetTable } from 'src/schema/tables/asset.table.js';
import { connect_event_album_added } from 'src/schema/tables/connect-event.table.js';

const CONNECT_ALBUM_ADDED_TRIGGER: sql.TriggerOptions = {
  name: 'connect_event_album_added',
  timing: 'after',
  actions: ['insert'],
  scope: 'statement',
  referencingNewTableAs: 'inserted_album_asset',
  functionName: connect_event_album_added.name,
};

/** Blocks inserting the reverse side of a scanned print into an album (FL-967). */
const PRINT_BACK_GUARD_TRIGGER: sql.TriggerOptions = {
  name: 'album_asset_print_back_not_shared',
  timing: 'before',
  actions: ['insert'],
  scope: 'row',
  functionName: fn.asset_print_back_not_shared.name,
};

const IMPORT_COLLECTION_REMOVED_TRIGGER: sql.TriggerOptions = {
  name: 'media_import_collection_removed',
  timing: 'after',
  actions: ['delete'],
  scope: 'row',
  functionName: fn.media_import_collection_removed.name,
};

/** Supports custom manual ordering within an album (FL-869). */
const CUSTOM_POSITION_INDEX: sql.IndexOptions = {
  name: 'album_asset_position_idx',
  columns: ['albumId', 'position'],
};

const DELETE_AUDIT_TRIGGER: Omit<sql.TriggerFunctionOptions, 'timing' | 'actions'> = {
  scope: 'statement',
  function: fn.album_asset_delete_audit,
  referencingOldTableAs: 'old',
  when: 'pg_trigger_depth() <= 1',
};

/** Frameleaf 1.4.0 join table linking albums to their member assets. */
@sql.Trigger(CONNECT_ALBUM_ADDED_TRIGGER)
@sql.Table({ name: 'album_asset' })
@sql.Trigger(PRINT_BACK_GUARD_TRIGGER)
@sql.Trigger(IMPORT_COLLECTION_REMOVED_TRIGGER)
@schema.UpdatedAtTrigger('album_asset_updatedAt')
@sql.Index(CUSTOM_POSITION_INDEX)
@sql.AfterDeleteTrigger(DELETE_AUDIT_TRIGGER)
@schema.TimelineChangeTrigger('album_asset_timeline_change')
export class AlbumAssetTable {
  /** Leading key of composite primary key (`albumId`, `assetId`); separate FK index suppressed. */
  @sql.ForeignKeyColumn(() => AlbumTable, {
    primary: true,
    nullable: false,
    onDelete: 'CASCADE',
    onUpdate: 'CASCADE',
    index: false,
  })
  albumId!: string;

  @sql.ForeignKeyColumn(() => AssetTable, {
    primary: true,
    nullable: false,
    onDelete: 'CASCADE',
    onUpdate: 'CASCADE',
  })
  assetId!: string;

  @sql.Column({ type: 'timestamp with time zone', default: () => 'now()' })
  createdAt!: sql.Generated<sql.Timestamp>;

  @sql.Column({ type: 'timestamp with time zone', default: () => 'now()' })
  updatedAt!: sql.Generated<sql.Timestamp>;

  /** Custom sort position inside the album; null until custom ordering is activated (FL-869). */
  @sql.Column({ type: 'double precision', nullable: true })
  position!: number | null;

  @schema.UpdateIdColumn({ index: true })
  updateId!: sql.Generated<string>;
}
