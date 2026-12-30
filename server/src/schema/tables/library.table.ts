import * as sql from '@frameleaf/sql-tools';
import type { AlbumFolderChoices } from 'src/utils/album-folders.js';
import type { FolderAlbumOptions } from 'src/utils/folder-albums.js';
import * as schema from 'src/decorators.js';
import { LibraryThumbnailMode } from 'src/enum.js';
import { UserTable } from 'src/schema/tables/user.table.js';

/** Frameleaf 1.4.0 external library configuration, scan rules, and folder-album preferences. */
@sql.Table({ name: 'library' })
@schema.UpdatedAtTrigger('library_updatedAt')
export class LibraryTable {
  @sql.PrimaryGeneratedColumn({ strategy: 'uuid' })
  id!: sql.Generated<string>;

  @sql.Column({ type: 'character varying' })
  name!: string;

  @sql.ForeignKeyColumn(() => UserTable, { nullable: false, onDelete: 'CASCADE', onUpdate: 'CASCADE' })
  ownerId!: string;

  @sql.Column({ type: 'text', array: true })
  importPaths!: string[];

  @sql.Column({ type: 'text', array: true })
  exclusionPatterns!: string[];

  @sql.Column({ type: 'boolean', default: false })
  readOnly!: sql.Generated<boolean>;

  /** Maintains a synchronized album per scanned folder when enabled (FL-838). */
  @sql.Column({ type: 'boolean', default: false })
  folderAlbums!: sql.Generated<boolean>;

  /** Selection filter controlling which library folders generate synced albums (FL-1837). */
  @sql.Column({ type: 'jsonb', nullable: true })
  folderAlbumOptions!: FolderAlbumOptions | null;

  /** Default display preferences inherited by folder-backed albums in this library (FL-1838). */
  @sql.Column({ type: 'jsonb', nullable: true })
  folderAlbumDisplay!: AlbumFolderChoices | null;

  /** Controls whether thumbnails build eagerly during scan or lazily on demand (FL-980). */
  @sql.Column({ type: 'text', default: LibraryThumbnailMode.Ahead })
  thumbnailMode!: sql.Generated<LibraryThumbnailMode>;

  /** Evicts unviewed on-demand thumbnails and previews after 90 days when enabled (FL-2034). */
  @sql.Column({ type: 'boolean', default: false })
  evictUnusedPreviews!: sql.Generated<boolean>;

  @sql.Column({ type: 'timestamp with time zone', default: () => 'now()' })
  createdAt!: sql.Generated<sql.Timestamp>;

  @sql.Column({ type: 'timestamp with time zone', default: () => 'now()' })
  updatedAt!: sql.Generated<Date>;

  @sql.Column({ type: 'timestamp with time zone', nullable: true })
  deletedAt!: sql.Timestamp | null;

  @sql.Column({ type: 'timestamp with time zone', nullable: true })
  refreshedAt!: sql.Timestamp | null;

  @schema.UpdateIdColumn({ index: true })
  updateId!: sql.Generated<string>;
}
