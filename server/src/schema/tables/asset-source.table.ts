import {
  Check,
  Column,
  CreateDateColumn,
  ForeignKeyColumn,
  PrimaryGeneratedColumn,
  Table,
  Unique,
} from '@frameleaf/sql-tools';
import type { Generated, Timestamp } from '@frameleaf/sql-tools';
import { AssetTable } from 'src/schema/tables/asset.table.js';
import { MediaCreatorTable } from 'src/schema/tables/media-import.table.js';

export type MediaCaptionFile = { language: string; automatic: boolean; path: string };
export type MediaChapter = { startMs: number; title: string };

/** Where an imported source came from (FL-653). Null for a source the browser extension saved. */
export type AssetSourceImportedFrom = 'eagle';

@Table('asset_source')
@Unique({ columns: ['captureId'] })
@Check({ name: 'asset_source_importedFrom_check', expression: `"importedFrom" IN ('eagle')` })
export class AssetSourceTable {
  @PrimaryGeneratedColumn()
  id!: Generated<string>;

  @ForeignKeyColumn(() => AssetTable, { onDelete: 'CASCADE', onUpdate: 'CASCADE' })
  assetId!: string;

  @Column({ type: 'uuid' })
  captureId!: string;

  @Column({ type: 'text' })
  pageUrl!: string;

  @Column({ type: 'text', nullable: true })
  mediaUrl!: string | null;

  @Column({ type: 'text' })
  title!: string;

  @Column({ type: 'timestamp with time zone' })
  capturedAt!: Timestamp;

  @Column({ type: 'text', nullable: true })
  note!: string | null;

  @Column({ type: 'text', nullable: true })
  creator!: string | null;

  @Column({ type: 'text', nullable: true })
  licenseUrl!: string | null;

  /** The app the source was imported from, such as an Eagle library. Null when the extension saved it. */
  @Column({ type: 'character varying', nullable: true })
  importedFrom!: AssetSourceImportedFrom | null;

  @Column({ type: 'text', nullable: true }) provider!: string | null;
  @Column({ type: 'text', nullable: true }) creatorId!: string | null;
  @Column({ type: 'text', nullable: true }) postId!: string | null;
  @Column({ type: 'text', nullable: true }) attachmentId!: string | null;
  @Column({ type: 'timestamp with time zone', nullable: true }) publishedAt!: Timestamp | null;
  @Column({ type: 'text', nullable: true }) postText!: string | null;
  /** FL-1446: the creator whose page shows this item, and what the extractor said the item is. */
  @ForeignKeyColumn(() => MediaCreatorTable, { nullable: true, onDelete: 'SET NULL', onUpdate: 'CASCADE' })
  mediaCreatorId!: string | null;
  @Column({ type: 'text', nullable: true }) section!: string | null;
  @Column({ type: 'jsonb', default: '[]' }) tags!: Generated<string[]>;
  @Column({ type: 'text', nullable: true }) playlistId!: string | null;
  @Column({ type: 'text', nullable: true }) playlistTitle!: string | null;
  /**
   * FL-1966: the item's place in its list and the list's size; the account's own thread; pinned by the account.
   * FL-1980: the four list columns record only the list a row was first published from; asset_source_list is read.
   */
  @Column({ type: 'integer', nullable: true }) playlistIndex!: number | null;
  @Column({ type: 'integer', nullable: true }) playlistCount!: number | null;
  @Column({ type: 'text', nullable: true }) threadId!: string | null;
  @Column({ type: 'boolean', default: false }) pinned!: Generated<boolean>;
  @Column({ type: 'double precision', nullable: true }) duration!: number | null;
  /** The site's own cover for a video, kept privately beside the owner's thumbnails. */
  @Column({ type: 'text', nullable: true }) posterPath!: string | null;
  /** FL-1900: the site's captions, each a WebVTT file kept beside the cover, and the video's chapters. */
  @Column({ type: 'jsonb', default: '[]' }) captions!: Generated<MediaCaptionFile[]>;
  @Column({ type: 'jsonb', default: '[]' }) chapters!: Generated<MediaChapter[]>;

  @CreateDateColumn()
  createdAt!: Generated<Timestamp>;
}

/**
 * FL-1980: each playlist, board or album a saved item was saved from, with its own place there. An item's
 * lists are those of every source row of its asset and creator. Read and written with raw SQL only, so it
 * stays out of the DB type union (TS2590).
 */
@Table('asset_source_list')
export class AssetSourceListTable {
  @ForeignKeyColumn(() => AssetSourceTable, { primary: true, onDelete: 'CASCADE', index: false }) sourceId!: string;
  @Column({ type: 'text', primary: true }) listId!: string;
  @Column({ type: 'text' }) title!: string;
  @Column({ type: 'integer', nullable: true }) index!: number | null;
  @Column({ type: 'integer', nullable: true }) count!: number | null;
  @CreateDateColumn() createdAt!: Generated<Timestamp>;
}
