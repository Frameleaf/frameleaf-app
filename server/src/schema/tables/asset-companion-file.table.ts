import {
  Check,
  Column,
  CreateDateColumn,
  ForeignKeyColumn,
  Index,
  PrimaryGeneratedColumn,
  Table,
  Unique,
} from '@frameleaf/sql-tools';
import type { Generated, Timestamp } from '@frameleaf/sql-tools';
import { AssetTable } from 'src/schema/tables/asset.table.js';

/**
 * FL-1036: files an iPhone sends with a photo that are not the photo itself: the Photos adjustment data (AAE)
 * and the unedited original when the photo uploaded is the rendered edit. Kept out of `asset_file` so no
 * `AssetFileType` value (an API enum) is added. Read and written with raw SQL only, so it stays out of the
 * DB type union (TS2590).
 */
@Table('asset_companion_file')
@Unique({ columns: ['assetId', 'kind'] })
@Index({ name: 'asset_companion_file_path_idx', columns: ['path'] })
@Check({
  name: 'asset_companion_file_kind_check',
  expression: `kind = ANY (ARRAY['ios-adjustment'::text, 'ios-unadjusted'::text])`,
})
export class AssetCompanionFileTable {
  @PrimaryGeneratedColumn()
  id!: Generated<string>;

  // [assetId, kind] is the unique constraint, which already indexes assetId
  @ForeignKeyColumn(() => AssetTable, { onDelete: 'CASCADE', onUpdate: 'CASCADE', index: false, nullable: false })
  assetId!: string;

  @Column({ type: 'text' })
  kind!: string;

  @Column({ type: 'text' })
  path!: string;

  /** SHA-256 of the file. */
  @Column({ type: 'bytea' })
  checksum!: Buffer;

  @Column({ type: 'bigint' })
  size!: number;

  @CreateDateColumn()
  createdAt!: Generated<Timestamp>;
}
