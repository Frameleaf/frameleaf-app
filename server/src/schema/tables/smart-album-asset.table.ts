import { Check, Column, CreateDateColumn, ForeignKeyColumn, Table } from '@frameleaf/sql-tools';
import type { Generated, Timestamp } from '@frameleaf/sql-tools';
import { AssetTable } from 'src/schema/tables/asset.table.js';
import { SmartAlbumTable } from 'src/schema/tables/smart-album.table.js';

@Table({ name: 'smart_album_asset' })
// Mirrors the CHECK created in migration 1779600000000 (`person` added by 1796090000000, FL-856). The constraint comparer
// strips parens before comparing, so the postgres-normalized expression matches.
@Check({
  name: 'smart_album_asset_matchReason_check',
  expression: `"matchReason" = ANY (ARRAY['tag'::text, 'clip'::text, 'both'::text, 'person'::text])`,
})
export class SmartAlbumAssetTable {
  @ForeignKeyColumn(() => SmartAlbumTable, { onDelete: 'CASCADE', nullable: false, primary: true })
  smartAlbumId!: string;

  @ForeignKeyColumn(() => AssetTable, { onDelete: 'CASCADE', nullable: false, primary: true, index: true })
  assetId!: string;

  @CreateDateColumn()
  addedAt!: Generated<Timestamp>;

  @Column({ type: 'text' })
  matchReason!: string;
}
