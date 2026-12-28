import * as sql from '@frameleaf/sql-tools';
import * as schema from 'src/decorators.js';
import { AlbumAssetTable } from 'src/schema/tables/album-asset.table.js';
import { AlbumTable } from 'src/schema/tables/album.table.js';
import { AssetTable } from 'src/schema/tables/asset.table.js';
import { HouseholdRemoteAuthorTable } from 'src/schema/tables/household-comment.table.js';
import { UserTable } from 'src/schema/tables/user.table.js';

const LOCAL_LIKE_INDEX: sql.IndexOptions = {
  name: 'activity_like_idx',
  columns: ['assetId', 'userId', 'albumId'],
  unique: true,
  where: '("isLiked" = true)',
};

const LIKE_OR_COMMENT_CHECK: sql.CheckOptions = {
  name: 'activity_like_check',
  expression: `(comment IS NULL AND "isLiked" = true) OR (comment IS NOT NULL AND "isLiked" = false)`,
};

/** Uniqueness for remote household author likes on individual album items (FL-1012). */
const REMOTE_ASSET_LIKE_INDEX: sql.IndexOptions = {
  name: 'activity_remote_asset_like_idx',
  columns: ['albumId', 'assetId', 'remoteAuthorId'],
  unique: true,
  where: '("isLiked" = true AND "assetId" IS NOT NULL AND "remoteAuthorId" IS NOT NULL)',
};

/** Uniqueness for remote household author likes on a shared space (FL-1012). */
const REMOTE_SPACE_LIKE_INDEX: sql.IndexOptions = {
  name: 'activity_remote_space_like_idx',
  columns: ['albumId', 'remoteAuthorId'],
  unique: true,
  where: '("isLiked" = true AND "assetId" IS NULL AND "remoteAuthorId" IS NOT NULL)',
};

const AUTHOR_KIND_CHECK: sql.CheckOptions = {
  name: 'activity_author_check',
  expression: `("userId" IS NULL) <> ("remoteAuthorId" IS NULL)`,
};

const ALBUM_ASSET_MEMBERSHIP_FK: sql.ForeignKeyConstraintOptions = {
  columns: ['albumId', 'assetId'],
  referenceTable: () => AlbumAssetTable,
  referenceColumns: ['albumId', 'assetId'],
  onUpdate: 'NO ACTION',
  onDelete: 'CASCADE',
};

/** Frameleaf 1.4.0 schema definition for album and asset comments and likes. */
@sql.Table({ name: 'activity' })
@schema.UpdatedAtTrigger('activity_updatedAt')
@sql.Index(LOCAL_LIKE_INDEX)
@sql.Check(LIKE_OR_COMMENT_CHECK)
@sql.Index(REMOTE_ASSET_LIKE_INDEX)
@sql.Index(REMOTE_SPACE_LIKE_INDEX)
@sql.Check(AUTHOR_KIND_CHECK)
@sql.ForeignKeyConstraint(ALBUM_ASSET_MEMBERSHIP_FK)
export class ActivityTable {
  @sql.PrimaryGeneratedColumn({ strategy: 'uuid' })
  id!: sql.Generated<string>;

  @sql.Column({ type: 'timestamp with time zone', default: () => 'now()' })
  createdAt!: sql.Generated<sql.Timestamp>;

  @sql.Column({ type: 'timestamp with time zone', default: () => 'now()' })
  updatedAt!: sql.Generated<sql.Timestamp>;

  @sql.ForeignKeyColumn(() => AlbumTable, { onDelete: 'CASCADE', onUpdate: 'CASCADE' })
  albumId!: string;

  /** Null for cross-household entries where `remoteAuthorId` identifies the author (FL-1012). */
  @sql.ForeignKeyColumn(() => UserTable, { nullable: true, onDelete: 'CASCADE', onUpdate: 'CASCADE' })
  userId!: string | null;

  @sql.ForeignKeyColumn(() => HouseholdRemoteAuthorTable, { nullable: true, onDelete: 'CASCADE' })
  remoteAuthorId!: string | null;

  @sql.ForeignKeyColumn(() => AssetTable, { nullable: true, onDelete: 'CASCADE', onUpdate: 'CASCADE' })
  assetId!: string | null;

  @sql.Column({ type: 'text', nullable: true })
  comment!: string | null;

  @sql.Column({ type: 'boolean', default: false })
  isLiked!: sql.Generated<boolean>;

  /** FL-2487: when the author last changed the comment; null when never. `updatedAt` also moves in an album merge. */
  @sql.Column({ type: 'timestamp with time zone', nullable: true })
  editedAt!: sql.Timestamp | null;

  @schema.UpdateIdColumn({ index: true })
  updateId!: sql.Generated<string>;
}
