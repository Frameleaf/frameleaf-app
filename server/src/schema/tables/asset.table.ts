import * as sql from '@frameleaf/sql-tools';
import type { DateAccuracy, DateDetail } from 'src/utils/date.js';
import * as schema from 'src/decorators.js';
import { AssetStatus, AssetType, AssetVisibility, ChecksumAlgorithm, LibraryScope } from 'src/enum.js';
import * as enums from 'src/schema/enums.js';
import * as fn from 'src/schema/functions.js';
import { LibraryTable } from 'src/schema/tables/library.table.js';
import { PhysicalFileTable } from 'src/schema/tables/physical-file.table.js';
import { StackTable } from 'src/schema/tables/stack.table.js';
import { UserTable } from 'src/schema/tables/user.table.js';
import { ASSET_CHECKSUM_CONSTRAINT } from 'src/utils/database.js';

const DATE_ACCURACY_CHECK: sql.CheckOptions = {
  name: 'asset_dateAccuracy_check',
  expression: `"dateAccuracy" = ANY (ARRAY['year'::text, 'decade'::text])`,
};

const DATE_DETAIL_CHECK: sql.CheckOptions = {
  name: 'asset_dateDetail_check',
  expression: `"dateDetail" = ANY (ARRAY['month'::text, 'about'::text])`,
};

const LIBRARY_SCOPE_REFRESH_TRIGGER: sql.TriggerOptions = {
  name: 'asset_library_scope_refresh_trigger',
  timing: 'after',
  actions: ['update'],
  scope: 'row',
  functionName: fn.asset_library_scope_refresh.name,
};

const BACKUP_DELETION_CAPTURE_TRIGGER: sql.TriggerOptions = {
  name: 'asset_backup_deletion_capture_trigger',
  timing: 'before',
  actions: ['delete'],
  scope: 'row',
  functionName: fn.asset_backup_deletion_capture.name,
};

const MEDIA_IMPORT_DELETED_TRIGGER: sql.TriggerOptions = {
  name: 'media_import_asset_deleted',
  timing: 'after',
  actions: ['delete'],
  scope: 'row',
  functionName: fn.media_import_asset_removed.name,
};

/** Scoped in migration to `UPDATE OF "deletedAt"`; the trigger function validates transitions into Trash. */
const MEDIA_IMPORT_TRASHED_TRIGGER: sql.TriggerOptions = {
  name: 'media_import_asset_trashed',
  timing: 'after',
  actions: ['update'],
  scope: 'row',
  functionName: fn.media_import_asset_removed.name,
};

const UPDATED_AT_IF_CHANGED_TRIGGER: Omit<sql.TriggerFunctionOptions, 'timing' | 'actions'> = {
  name: 'asset_updatedAt',
  scope: 'row',
  function: fn.updated_at_if_changed,
};

/** Scoped in migration to `BEFORE UPDATE OF "updatedAt"` so explicit touches advance timestamps while no-ops stay HOT. */
const UPDATED_AT_TOUCH_TRIGGER: Omit<sql.TriggerFunctionOptions, 'timing' | 'actions'> = {
  name: 'asset_updatedAt_touch',
  scope: 'row',
  function: fn.updated_at,
};

const DELETE_AUDIT_TRIGGER: Omit<sql.TriggerFunctionOptions, 'timing' | 'actions'> = {
  scope: 'statement',
  function: fn.asset_delete_audit,
  referencingOldTableAs: 'old',
  when: 'pg_trigger_depth() = 0',
};

/** Enforces unique checksums per user for managed uploads (`libraryId IS NULL`). */
const MANAGED_CHECKSUM_INDEX: sql.IndexOptions = {
  name: ASSET_CHECKSUM_CONSTRAINT,
  columns: ['ownerId', 'checksum'],
  unique: true,
  where: '"libraryId" IS NULL',
};

/** Enforces unique checksums per user and external library (`libraryId IS NOT NULL`). */
const EXTERNAL_CHECKSUM_INDEX: sql.IndexOptions = {
  columns: ['ownerId', 'libraryId', 'checksum'],
  unique: true,
  where: '"libraryId" IS NOT NULL',
};

const LOCAL_DATE_INDEX: sql.IndexOptions = {
  name: 'asset_localDateTime_idx',
  expression: `(("localDateTime" at time zone 'UTC')::date)`,
};

const LOCAL_MONTH_INDEX: sql.IndexOptions = {
  name: 'asset_localDateTime_month_idx',
  expression: `(date_trunc('MONTH'::text, ("localDateTime" AT TIME ZONE 'UTC'::text)) AT TIME ZONE 'UTC'::text)`,
};

const OWNER_FILENAME_ORDER_INDEX: sql.IndexOptions = {
  name: 'asset_owner_filename_order_idx',
  expression: '"ownerId", "originalFileName" COLLATE "und-x-icu", "fileCreatedAt" DESC, id',
};

const OWNER_TAKEN_PAGE_INDEX: sql.IndexOptions = {
  name: 'asset_owner_taken_page_idx',
  expression: `"ownerId", (date_trunc('MONTH', "localDateTime" AT TIME ZONE 'UTC') AT TIME ZONE 'UTC'),
    (("localDateTime" AT TIME ZONE 'UTC')::date), "fileCreatedAt", "originalFileName", id`,
};

const OWNER_ADDED_PAGE_INDEX: sql.IndexOptions = {
  name: 'asset_owner_added_page_idx',
  expression: `"ownerId", (date_trunc('MONTH', "createdAt" AT TIME ZONE 'UTC') AT TIME ZONE 'UTC'),
    (("createdAt" AT TIME ZONE 'UTC')::date), "createdAt", "originalFileName", id`,
};

const OWNER_SCOPE_INDEX: sql.IndexOptions = {
  name: 'asset_owner_scope_idx',
  columns: ['ownerId', 'libraryScope'],
};

/** Range index backing per-folder path queries via `COALESCE("libraryPath", "originalPath")` (FL-1907). */
const OWNER_DISPLAY_PATH_INDEX: sql.IndexOptions = {
  name: 'asset_owner_display_path_idx',
  expression: '"ownerId", (COALESCE("libraryPath", "originalPath")) text_pattern_ops',
};

/** Partial index supporting paginated duplicate-group review per owner (FL-1907). */
const OWNER_DUPLICATE_INDEX: sql.IndexOptions = {
  name: 'asset_owner_duplicate_idx',
  columns: ['ownerId', 'duplicateId'],
  where: '"duplicateId" IS NOT NULL',
};

const ORIGINAL_PATH_LIBRARY_INDEX: sql.IndexOptions = {
  columns: ['originalPath', 'libraryId'],
};

const ID_STACK_INDEX: sql.IndexOptions = {
  columns: ['id', 'stackId'],
};

const FILENAME_TRIGRAM_INDEX: sql.IndexOptions = {
  name: 'asset_originalFilename_trigram_idx',
  using: 'gin',
  expression: 'f_unaccent("originalFileName") gin_trgm_ops',
};

/** Finds part of a folder's name (FL-2483). A query uses it only with this very expression. */
const FOLDER_TRIGRAM_INDEX: sql.IndexOptions = {
  name: 'idx_asset_folder_trigram',
  using: 'gin',
  expression: `f_unaccent(regexp_replace(COALESCE("libraryPath", "originalPath"), '[^/]*$', '')) gin_trgm_ops`,
};

const TIMELINE_ACTIVE_INDEX: sql.IndexOptions = {
  name: 'asset_id_timeline_notDeleted_idx',
  columns: ['id'],
  where: `visibility = 'timeline' AND "deletedAt" IS NULL`,
};

/** Partial index accelerating privacy-gate NSFW probes. */
const NSFW_PARTIAL_INDEX: sql.IndexOptions = {
  name: 'idx_asset_is_nsfw',
  columns: ['is_nsfw'],
  where: 'is_nsfw = true',
};

const OWNER_DELETED_AT_INDEX: sql.IndexOptions = {
  name: 'asset_owner_deleted_at_idx',
  columns: ['ownerId', 'deletedAt', 'id'],
  where: '"deletedAt" IS NOT NULL',
};

const OWNER_FAVORITE_INDEX: sql.IndexOptions = {
  name: 'asset_owner_favorite_idx',
  columns: ['ownerId', 'localDateTime'],
  where: '"isFavorite" = true AND "deletedAt" IS NULL',
};

const OWNER_ARCHIVE_INDEX: sql.IndexOptions = {
  name: 'asset_owner_archive_idx',
  columns: ['ownerId', 'localDateTime'],
  where: `visibility = 'archive' AND "deletedAt" IS NULL`,
};

const OWNER_TIMELINE_LOCAL_DT_INDEX: sql.IndexOptions = {
  name: 'asset_owner_timeline_local_dt_idx',
  expression: '"ownerId", "localDateTime" DESC, id DESC',
  where: `visibility = 'timeline' AND "deletedAt" IS NULL`,
};

const OWNER_ACTIVE_FILE_CREATED_INDEX: sql.IndexOptions = {
  name: 'asset_owner_active_file_created_idx',
  expression: '"ownerId", "fileCreatedAt" DESC, id DESC',
  where: `"deletedAt" IS NULL AND visibility <> 'hidden'`,
};

const OWNER_CREATED_AT_INDEX: sql.IndexOptions = {
  name: 'asset_owner_created_at_idx',
  expression: '"ownerId", "createdAt" DESC, "originalFileName" DESC, id DESC',
  where: '"deletedAt" IS NULL',
};

const STATUS_NON_ACTIVE_INDEX: sql.IndexOptions = {
  name: 'asset_status_non_active_idx',
  columns: ['status', 'ownerId', 'id'],
  where: `status <> 'active'::assets_status_enum`,
};

const DUPLICATE_ID_INDEX: sql.IndexOptions = {
  name: 'asset_duplicateId_idx',
  columns: ['duplicateId'],
  where: '"duplicateId" IS NOT NULL',
};

const STACK_ID_INDEX: sql.IndexOptions = {
  name: 'asset_stackId_idx',
  columns: ['stackId'],
  where: '"stackId" IS NOT NULL',
};

const LIVE_PHOTO_VIDEO_INDEX: sql.IndexOptions = {
  name: 'asset_livePhotoVideoId_idx',
  columns: ['livePhotoVideoId'],
  where: '"livePhotoVideoId" IS NOT NULL',
};

const PHYSICAL_ORIGINAL_FILE_INDEX: sql.IndexOptions = {
  name: 'asset_physicalOriginalFileId_idx',
  columns: ['physicalOriginalFileId'],
  where: '"physicalOriginalFileId" IS NOT NULL',
};

/** Frameleaf 1.4.0 primary media asset table covering photos, videos, audio, and live-photo pairs. */
@sql.Table({ name: 'asset' })
@sql.Check(DATE_ACCURACY_CHECK)
@sql.Check(DATE_DETAIL_CHECK)
@sql.Trigger(LIBRARY_SCOPE_REFRESH_TRIGGER)
@sql.Trigger(BACKUP_DELETION_CAPTURE_TRIGGER)
@sql.Trigger(MEDIA_IMPORT_DELETED_TRIGGER)
@sql.Trigger(MEDIA_IMPORT_TRASHED_TRIGGER)
@sql.BeforeUpdateTrigger(UPDATED_AT_IF_CHANGED_TRIGGER)
@sql.BeforeUpdateTrigger(UPDATED_AT_TOUCH_TRIGGER)
@sql.AfterDeleteTrigger(DELETE_AUDIT_TRIGGER)
@sql.Index(MANAGED_CHECKSUM_INDEX)
@sql.Index(EXTERNAL_CHECKSUM_INDEX)
@sql.Index(LOCAL_DATE_INDEX)
@sql.Index(LOCAL_MONTH_INDEX)
@sql.Index(OWNER_FILENAME_ORDER_INDEX)
@sql.Index(OWNER_TAKEN_PAGE_INDEX)
@sql.Index(OWNER_ADDED_PAGE_INDEX)
@sql.Index(OWNER_SCOPE_INDEX)
@sql.Index(OWNER_DISPLAY_PATH_INDEX)
@sql.Index(OWNER_DUPLICATE_INDEX)
@sql.Index(ORIGINAL_PATH_LIBRARY_INDEX)
@sql.Index(ID_STACK_INDEX)
@sql.Index(FILENAME_TRIGRAM_INDEX)
@sql.Index(FOLDER_TRIGRAM_INDEX)
@sql.Index(TIMELINE_ACTIVE_INDEX)
@sql.Index(NSFW_PARTIAL_INDEX)
@sql.Index(OWNER_DELETED_AT_INDEX)
@sql.Index(OWNER_FAVORITE_INDEX)
@sql.Index(OWNER_ARCHIVE_INDEX)
@sql.Index(OWNER_TIMELINE_LOCAL_DT_INDEX)
@sql.Index(OWNER_ACTIVE_FILE_CREATED_INDEX)
@sql.Index(OWNER_CREATED_AT_INDEX)
@sql.Index(STATUS_NON_ACTIVE_INDEX)
@sql.Index(DUPLICATE_ID_INDEX)
@sql.Index(STACK_ID_INDEX)
@sql.Index(LIVE_PHOTO_VIDEO_INDEX)
@sql.Index(PHYSICAL_ORIGINAL_FILE_INDEX)
@schema.TimelineChangeTrigger('asset_timeline_change')
export class AssetTable {
  @sql.Column({ enum: enums.library_scope_enum, default: LibraryScope.Personal })
  libraryScope!: sql.Generated<LibraryScope>;

  @sql.PrimaryGeneratedColumn({ strategy: 'uuid' })
  id!: sql.Generated<string>;

  /** Covered by `asset_owner_scope_idx` (`ownerId`, `libraryScope`); separate FK index suppressed. */
  @sql.ForeignKeyColumn(() => UserTable, {
    nullable: false,
    onDelete: 'CASCADE',
    onUpdate: 'CASCADE',
    index: false,
  })
  ownerId!: string;

  @sql.Column({ type: 'character varying' })
  type!: AssetType;

  @sql.Column({ type: 'character varying' })
  originalPath!: string;

  /**
   * Owner-visible library path shown instead of `originalPath` when the asset shares a physical
   * stored file residing in another folder (FL-417).
   */
  @sql.Column({ type: 'character varying', nullable: true })
  libraryPath!: string | null;

  @sql.ForeignKeyColumn(() => PhysicalFileTable, {
    nullable: true,
    onDelete: 'SET NULL',
    onUpdate: 'CASCADE',
    index: false,
  })
  physicalOriginalFileId!: string | null;

  @sql.Column({ type: 'timestamp with time zone', index: true })
  fileCreatedAt!: sql.Timestamp;

  @sql.Column({ type: 'timestamp with time zone' })
  fileModifiedAt!: sql.Timestamp;

  @sql.Column({ type: 'boolean', default: false })
  isFavorite!: sql.Generated<boolean>;

  @sql.Column({ type: 'integer', nullable: true })
  duration!: number | null;

  /** Content digest bytes (32-byte SHA-256 for new uploads; see `checksumAlgorithm`). */
  @sql.Column({ type: 'bytea', index: true })
  checksum!: Buffer;

  @sql.Column({ enum: enums.asset_checksum_algorithm_enum })
  checksumAlgorithm!: ChecksumAlgorithm;

  @sql.ForeignKeyColumn(() => AssetTable, {
    nullable: true,
    onDelete: 'SET NULL',
    onUpdate: 'CASCADE',
    index: false,
  })
  livePhotoVideoId!: string | null;

  @sql.Column({ type: 'timestamp with time zone', default: () => 'now()' })
  updatedAt!: sql.Generated<sql.Timestamp>;

  @sql.Column({ type: 'timestamp with time zone', default: () => 'now()', index: true })
  createdAt!: sql.Generated<sql.Timestamp>;

  @sql.Column({ type: 'character varying', index: true })
  originalFileName!: string;

  @sql.Column({ type: 'bytea', nullable: true })
  thumbhash!: Buffer | null;

  @sql.Column({ type: 'boolean', default: false })
  isOffline!: sql.Generated<boolean>;

  @sql.ForeignKeyColumn(() => LibraryTable, {
    nullable: true,
    onDelete: 'CASCADE',
    onUpdate: 'CASCADE',
  })
  libraryId!: string | null;

  @sql.Column({ type: 'boolean', default: false })
  isExternal!: sql.Generated<boolean>;

  @sql.Column({ type: 'timestamp with time zone', nullable: true })
  deletedAt!: sql.Timestamp | null;

  @sql.Column({ type: 'timestamp with time zone' })
  localDateTime!: sql.Timestamp;

  /**
   * Capture date precision indicator (FL-936). Null denotes an exact timestamp; `year` and `decade`
   * store the UTC start of the period in `localDateTime`.
   */
  @sql.Column({ type: 'text', nullable: true })
  dateAccuracy!: DateAccuracy | null;

  /** Qualifier paired with `dateAccuracy = 'year'` (`month` or `about`) (FL-1814). */
  @sql.Column({ type: 'text', nullable: true })
  dateDetail!: DateDetail | null;

  @sql.ForeignKeyColumn(() => StackTable, {
    nullable: true,
    onDelete: 'SET NULL',
    onUpdate: 'CASCADE',
    index: false,
  })
  stackId!: string | null;

  @sql.Column({ type: 'uuid', nullable: true })
  duplicateId!: string | null;

  @sql.Column({ enum: enums.assets_status_enum, default: AssetStatus.Active })
  status!: sql.Generated<AssetStatus>;

  @schema.UpdateIdColumn({ index: true })
  updateId!: sql.Generated<string>;

  @sql.Column({ enum: enums.asset_visibility_enum, default: AssetVisibility.Timeline })
  visibility!: sql.Generated<AssetVisibility>;

  @sql.Column({ type: 'integer', nullable: true })
  width!: number | null;

  @sql.Column({ type: 'integer', nullable: true })
  height!: number | null;

  @sql.Column({ type: 'boolean', default: false })
  isEdited!: sql.Generated<boolean>;

  /**
   * Denormalized NSFW flag maintained by `ImageEnrichmentService` under per-asset advisory locking
   * alongside `asset_metadata` writes, indexed partially on `is_nsfw = true`.
   */
  @sql.Column({ type: 'boolean', default: false })
  is_nsfw!: sql.Generated<boolean>;
}
