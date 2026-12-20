import * as sql from '@frameleaf/sql-tools';
import * as schema from 'src/decorators.js';
import { AlbumKind, AssetOrder, LibraryScope } from 'src/enum.js';
import * as enums from 'src/schema/enums.js';
import * as fn from 'src/schema/functions.js';
import { AssetTable } from 'src/schema/tables/asset.table.js';

const LIBRARY_SCOPE_REFRESH_TRIGGER: sql.TriggerOptions = {
  name: 'album_library_scope_refresh_trigger',
  timing: 'after',
  actions: ['update'],
  scope: 'row',
  functionName: fn.album_library_scope_refresh.name,
};

/** Prevents parent-child hierarchy cycles across nested albums (scoped to `parentId` updates in migration). */
const PARENT_CYCLE_CHECK_TRIGGER: sql.TriggerOptions = {
  name: 'album_parent_cycle_check_trigger',
  timing: 'before',
  actions: ['insert', 'update'],
  scope: 'row',
  functionName: fn.album_parent_cycle_check.name,
};

/** Partial index for nested album lookups; replaces the default auto-generated FK index on `parentId`. */
const PARENT_ID_INDEX: sql.IndexOptions = {
  name: 'album_parentId_idx',
  columns: ['parentId'],
  where: '("parentId" IS NOT NULL)',
};

const PARENT_SORT_INDEX: sql.IndexOptions = {
  name: 'album_parent_sort_idx',
  columns: ['parentId', 'sortOrder'],
  where: '("parentId" IS NOT NULL)',
};

const ROOT_SORT_INDEX: sql.IndexOptions = {
  name: 'album_root_sort_idx',
  columns: ['sortOrder'],
  where: '("parentId" IS NULL)',
};

const COLOR_CHECK: sql.CheckOptions = {
  name: 'album_color_check',
  expression: `color IS NULL OR color = ANY (ARRAY['grey'::text, 'green'::text, 'teal'::text, 'blue'::text, 'purple'::text, 'pink'::text, 'amber'::text, 'red'::text])`,
};

const KIND_CHECK: sql.CheckOptions = {
  name: 'album_kind_check',
  expression: `kind = ANY (ARRAY['album'::text, 'collection'::text, 'space'::text])`,
};

/** Frameleaf 1.4.0 schema definition for albums, collections, and shared spaces. */
@sql.Table({ name: 'album' })
@sql.Trigger(LIBRARY_SCOPE_REFRESH_TRIGGER)
@schema.UpdatedAtTrigger('album_updatedAt')
@sql.Trigger(PARENT_CYCLE_CHECK_TRIGGER)
@sql.Index(PARENT_ID_INDEX)
@sql.Index(PARENT_SORT_INDEX)
@sql.Index(ROOT_SORT_INDEX)
@sql.Check(COLOR_CHECK)
@sql.Check(KIND_CHECK)
@schema.TimelineChangeTrigger('album_timeline_change')
export class AlbumTable {
  @sql.Column({ enum: enums.library_scope_enum, default: LibraryScope.Personal })
  libraryScope!: sql.Generated<LibraryScope>;

  @sql.PrimaryGeneratedColumn({ strategy: 'uuid' })
  id!: sql.Generated<string>;

  @sql.Column({ type: 'character varying', default: 'Untitled Album' })
  albumName!: sql.Generated<string>;

  @sql.Column({ type: 'timestamp with time zone', default: () => 'now()' })
  createdAt!: sql.Generated<sql.Timestamp>;

  @sql.ForeignKeyColumn(() => AssetTable, {
    nullable: true,
    onDelete: 'SET NULL',
    onUpdate: 'CASCADE',
    comment: 'Asset ID to be used as thumbnail',
  })
  albumThumbnailAssetId!: string | null;

  /** Parent container reference; auto-FK index suppressed in favor of partial `album_parentId_idx`. */
  @sql.ForeignKeyColumn(() => AlbumTable, {
    nullable: true,
    onDelete: 'CASCADE',
    index: false,
    comment: 'Parent album ID for nesting (null = top-level)',
  })
  parentId!: string | null;

  @sql.Column({ type: 'character varying', nullable: true })
  icon!: string | null;

  /** Optional accent colour from the shared eight-colour collection/tag palette. */
  @sql.Column({ type: 'text', nullable: true })
  color!: string | null;

  @sql.Column({ type: 'double precision', nullable: true })
  sortOrder!: number | null;

  /** Distinguishes regular albums, nested collections, and shared top-level spaces. */
  @sql.Column({ type: 'text', default: AlbumKind.Album })
  kind!: sql.Generated<AlbumKind>;

  @sql.Column({ type: 'timestamp with time zone', default: () => 'now()' })
  updatedAt!: sql.Generated<sql.Timestamp>;

  @sql.Column({ type: 'text', nullable: true })
  description!: string | null;

  @sql.Column({ type: 'timestamp with time zone', nullable: true })
  deletedAt!: sql.Timestamp | null;

  @sql.Column({ type: 'boolean', default: true })
  isActivityEnabled!: sql.Generated<boolean>;

  /** Locks owned items inside this album and automatically locks future owned additions. */
  @sql.Column({ type: 'boolean', default: false })
  isLocked!: sql.Generated<boolean>;

  @sql.Column({ type: 'character varying', default: AssetOrder.Desc })
  order!: sql.Generated<AssetOrder>;

  /** Orders items by `album_asset.position` rather than capture date when enabled (FL-869). */
  @sql.Column({ type: 'boolean', default: false })
  isCustomOrder!: sql.Generated<boolean>;

  /** Enables multi-print scan detection and split prompts on uploads into this album (FL-923). */
  @sql.Column({ type: 'boolean', default: false })
  holdsScans!: sql.Generated<boolean>;

  /** Allows space editors to update people, dates, locations, and descriptions (FL-794). */
  @sql.Column({ type: 'boolean', default: true })
  editorsCanEditDetails!: sql.Generated<boolean>;

  @schema.UpdateIdColumn({ index: true })
  updateId!: sql.Generated<string>;
}
