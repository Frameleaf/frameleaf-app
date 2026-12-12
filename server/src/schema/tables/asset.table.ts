import {
  AfterDeleteTrigger,
  BeforeUpdateTrigger,
  Check,
  Column,
  CreateDateColumn,
  DeleteDateColumn,
  ForeignKeyColumn,
  Index,
  PrimaryGeneratedColumn,
  Table,
  Trigger,
  UpdateDateColumn,
} from '@frameleaf/sql-tools';
import type { Generated, Timestamp } from '@frameleaf/sql-tools';
import type { DateAccuracy, DateDetail } from 'src/utils/date.js';
import { TimelineChangeTrigger, UpdateIdColumn } from 'src/decorators.js';
import { AssetStatus, AssetType, AssetVisibility, ChecksumAlgorithm, LibraryScope } from 'src/enum.js';
import {
  asset_checksum_algorithm_enum,
  asset_visibility_enum,
  assets_status_enum,
  library_scope_enum,
} from 'src/schema/enums.js';
import {
  asset_backup_deletion_capture,
  asset_delete_audit,
  asset_library_scope_refresh,
  media_import_asset_removed,
  updated_at,
  updated_at_if_changed,
} from 'src/schema/functions.js';
import { LibraryTable } from 'src/schema/tables/library.table.js';
import { PhysicalFileTable } from 'src/schema/tables/physical-file.table.js';
import { StackTable } from 'src/schema/tables/stack.table.js';
import { UserTable } from 'src/schema/tables/user.table.js';
import { ASSET_CHECKSUM_CONSTRAINT } from 'src/utils/database.js';

@Table('asset')
@Check({
  name: 'asset_dateAccuracy_check',
  expression: `"dateAccuracy" = ANY (ARRAY['year'::text, 'decade'::text])`,
})
@Check({
  name: 'asset_dateDetail_check',
  expression: `"dateDetail" = ANY (ARRAY['month'::text, 'about'::text])`,
})
@Trigger({
  name: 'asset_library_scope_refresh_trigger',
  timing: 'after',
  actions: ['update'],
  scope: 'row',
  functionName: asset_library_scope_refresh.name,
})
@Trigger({
  name: 'asset_backup_deletion_capture_trigger',
  timing: 'before',
  actions: ['delete'],
  scope: 'row',
  functionName: asset_backup_deletion_capture.name,
})
@Trigger({
  name: 'media_import_asset_deleted',
  timing: 'after',
  actions: ['delete'],
  scope: 'row',
  functionName: media_import_asset_removed.name,
})
// Migration 1794390000000 fires this on `UPDATE OF "deletedAt"` so other asset updates skip it; the
// generator cannot express the column list. The function itself checks that the row moved to Trash:
// the schema reader cannot read back a WHEN that names both OLD and NEW.
@Trigger({
  name: 'media_import_asset_trashed',
  timing: 'after',
  actions: ['update'],
  scope: 'row',
  functionName: media_import_asset_removed.name,
})
@BeforeUpdateTrigger({ name: 'asset_updatedAt', scope: 'row', function: updated_at_if_changed })
// Migration 1796125000000 scopes this trigger to `BEFORE UPDATE OF "updatedAt"` so explicit touch updates
// (`SET "updatedAt" = ...`) always advance `updatedAt` and `updateId` while no-op data updates stay HOT.
@BeforeUpdateTrigger({ name: 'asset_updatedAt_touch', scope: 'row', function: updated_at })
@AfterDeleteTrigger({
  scope: 'statement',
  function: asset_delete_audit,
  referencingOldTableAs: 'old',
  when: 'pg_trigger_depth() = 0',
})
// Checksums must be unique per user and library
@Index({
  name: ASSET_CHECKSUM_CONSTRAINT,
  columns: ['ownerId', 'checksum'],
  unique: true,
  where: '"libraryId" IS NULL',
})
@Index({
  columns: ['ownerId', 'libraryId', 'checksum'],
  unique: true,
  where: '"libraryId" IS NOT NULL',
})
@Index({
  name: 'asset_localDateTime_idx',
  expression: `(("localDateTime" at time zone 'UTC')::date)`,
})
@Index({
  name: 'asset_localDateTime_month_idx',
  expression: `(date_trunc('MONTH'::text, ("localDateTime" AT TIME ZONE 'UTC'::text)) AT TIME ZONE 'UTC'::text)`,
})
@Index({
  name: 'asset_owner_filename_order_idx',
  expression: '"ownerId", "originalFileName" COLLATE "und-x-icu", "fileCreatedAt" DESC, id',
})
@Index({
  name: 'asset_owner_taken_page_idx',
  expression: `"ownerId", (date_trunc('MONTH', "localDateTime" AT TIME ZONE 'UTC') AT TIME ZONE 'UTC'),
    (("localDateTime" AT TIME ZONE 'UTC')::date), "fileCreatedAt", "originalFileName", id`,
})
@Index({
  name: 'asset_owner_added_page_idx',
  expression: `"ownerId", (date_trunc('MONTH', "createdAt" AT TIME ZONE 'UTC') AT TIME ZONE 'UTC'),
    (("createdAt" AT TIME ZONE 'UTC')::date), "createdAt", "originalFileName", id`,
})
@Index({ name: 'asset_owner_scope_idx', columns: ['ownerId', 'libraryScope'] })
// FL-1907: one folder's files (`ViewRepository.getAssetsByOriginalPath`) as a range of the owner's paths
@Index({
  name: 'asset_owner_display_path_idx',
  expression: '"ownerId", (COALESCE("libraryPath", "originalPath")) text_pattern_ops',
})
// FL-1907: one page of the duplicate review picks its groups' ids before building their JSON
@Index({
  name: 'asset_owner_duplicate_idx',
  columns: ['ownerId', 'duplicateId'],
  where: '"duplicateId" IS NOT NULL',
})
@Index({ columns: ['originalPath', 'libraryId'] })
@Index({ columns: ['id', 'stackId'] })
@Index({
  name: 'asset_originalFilename_trigram_idx',
  using: 'gin',
  expression: 'f_unaccent("originalFileName") gin_trgm_ops',
})
@Index({
  name: 'asset_id_timeline_notDeleted_idx',
  columns: ['id'],
  where: `visibility = 'timeline' AND "deletedAt" IS NULL`,
})
// Partial index backing the privacy-gate NSFW probe (migration 2100000000010).
@Index({
  name: 'idx_asset_is_nsfw',
  columns: ['is_nsfw'],
  where: 'is_nsfw = true',
})
// Partial indexes backing Trash queries and non-active status lookups (migration 1796124000000).
@Index({
  name: 'asset_owner_deleted_at_idx',
  columns: ['ownerId', 'deletedAt', 'id'],
  where: '"deletedAt" IS NOT NULL',
})
@Index({
  name: 'asset_status_non_active_idx',
  columns: ['status', 'ownerId', 'id'],
  where: `status <> 'active'::assets_status_enum`,
})
@Index({
  name: 'asset_duplicateId_idx',
  columns: ['duplicateId'],
  where: '"duplicateId" IS NOT NULL',
})
@Index({
  name: 'asset_stackId_idx',
  columns: ['stackId'],
  where: '"stackId" IS NOT NULL',
})
@Index({
  name: 'asset_livePhotoVideoId_idx',
  columns: ['livePhotoVideoId'],
  where: '"livePhotoVideoId" IS NOT NULL',
})
@Index({
  name: 'asset_physicalOriginalFileId_idx',
  columns: ['physicalOriginalFileId'],
  where: '"physicalOriginalFileId" IS NOT NULL',
})
// For all assets, each originalpath must be unique per user and library
@TimelineChangeTrigger('asset_timeline_change')
export class AssetTable {
  @Column({ enum: library_scope_enum, default: LibraryScope.Personal })
  libraryScope!: Generated<LibraryScope>;

  @PrimaryGeneratedColumn()
  id!: Generated<string>;

  // Covered by unconditional asset_owner_scope_idx ("ownerId", "libraryScope") (migration 1796124000000)
  @ForeignKeyColumn(() => UserTable, { onDelete: 'CASCADE', onUpdate: 'CASCADE', nullable: false, index: false })
  ownerId!: string;

  @Column()
  type!: AssetType;

  @Column()
  originalPath!: string;

  /**
   * FL-417: the photo's own path in its owner's library, shown and browsed instead of `originalPath`
   * while the photo shares a stored file kept in another folder. Null when `originalPath` is its own.
   */
  @Column({ nullable: true })
  libraryPath!: string | null;

  @ForeignKeyColumn(() => PhysicalFileTable, {
    nullable: true,
    onDelete: 'SET NULL',
    onUpdate: 'CASCADE',
    index: false,
  })
  physicalOriginalFileId!: string | null;

  @Column({ type: 'timestamp with time zone', index: true })
  fileCreatedAt!: Timestamp;

  @Column({ type: 'timestamp with time zone' })
  fileModifiedAt!: Timestamp;

  @Column({ type: 'boolean', default: false })
  isFavorite!: Generated<boolean>;

  @Column({ type: 'integer', nullable: true })
  duration!: number | null;

  @Column({ type: 'bytea', index: true })
  checksum!: Buffer; // SHA-256 for new uploads (32 bytes), SHA-1 for legacy rows (20 bytes); see `checksumAlgorithm`

  @Column({ enum: asset_checksum_algorithm_enum })
  checksumAlgorithm!: ChecksumAlgorithm;

  @ForeignKeyColumn(() => AssetTable, { nullable: true, onUpdate: 'CASCADE', onDelete: 'SET NULL', index: false })
  livePhotoVideoId!: string | null;

  @UpdateDateColumn()
  updatedAt!: Generated<Timestamp>;

  @CreateDateColumn({ index: true })
  createdAt!: Generated<Timestamp>;

  @Column({ index: true })
  originalFileName!: string;

  @Column({ type: 'bytea', nullable: true })
  thumbhash!: Buffer | null;

  @Column({ type: 'boolean', default: false })
  isOffline!: Generated<boolean>;

  @ForeignKeyColumn(() => LibraryTable, { onDelete: 'CASCADE', onUpdate: 'CASCADE', nullable: true })
  libraryId!: string | null;

  @Column({ type: 'boolean', default: false })
  isExternal!: Generated<boolean>;

  @DeleteDateColumn()
  deletedAt!: Timestamp | null;

  @Column({ type: 'timestamp with time zone' })
  localDateTime!: Timestamp;

  /**
   * FL-936: how exact the capture date is. Null is an exact date; for `year` and `decade` the date above is the
   * start of that period (1 January, midnight, UTC), so everything that sorts or groups by date needs no change.
   */
  @Column({ type: 'text', nullable: true })
  dateAccuracy!: DateAccuracy | null;

  /**
   * FL-1814: with a `year` accuracy, `month` (the date is the 1st of that month) or `about` (the year is a guess).
   * Read only beside `dateAccuracy = 'year'`; anything else ignores it.
   */
  @Column({ type: 'text', nullable: true })
  dateDetail!: DateDetail | null;

  @ForeignKeyColumn(() => StackTable, { nullable: true, onDelete: 'SET NULL', onUpdate: 'CASCADE', index: false })
  stackId!: string | null;

  @Column({ type: 'uuid', nullable: true })
  duplicateId!: string | null;

  @Column({ enum: assets_status_enum, default: AssetStatus.Active })
  status!: Generated<AssetStatus>;

  @UpdateIdColumn({ index: true })
  updateId!: Generated<string>;

  @Column({ enum: asset_visibility_enum, default: AssetVisibility.Timeline })
  visibility!: Generated<AssetVisibility>;

  @Column({ type: 'integer', nullable: true })
  width!: number | null;

  @Column({ type: 'integer', nullable: true })
  height!: number | null;

  @Column({ type: 'boolean', default: false })
  isEdited!: Generated<boolean>;

  /**
   * Denormalized NSFW flag. Owned by ImageEnrichmentService — updated inside
   * the per-asset advisory lock whenever the asset_metadata blob is written.
   * See migration `2100000000010-AddAssetIsNsfwIndex.ts`. Index is partial on
   * `is_nsfw = true` so the privacy-filter probe is a single index scan.
   */
  @Column({ type: 'boolean', default: false })
  is_nsfw!: Generated<boolean>;
}
