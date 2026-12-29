import { Column, ForeignKeyColumn, Table } from '@frameleaf/sql-tools';
import { AssetTable } from 'src/schema/tables/asset.table.js';

/**
 * FL-2490: the owner's own note on a photo or video, for their eyes only. An item without a row has none.
 *
 * A table of its own so that no query over items, however it selects them, can hand the note to anyone else:
 * `AssetRepository` reads it for its owner, and the owner's backups carry it. `asset-note-privacy.spec.ts` holds the
 * list of files that may name this table.
 */
@Table({ name: 'asset_note', primaryConstraintName: 'asset_note_pkey' })
export class AssetNoteTable {
  @ForeignKeyColumn(() => AssetTable, { primary: true, onDelete: 'CASCADE', onUpdate: 'CASCADE', index: false })
  assetId!: string;

  @Column({ type: 'text' })
  note!: string;
}

/** Typed outside `DB` (TS2590). */
export type NoteTables = { asset_note: AssetNoteTable };
