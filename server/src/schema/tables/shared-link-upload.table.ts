import { Column, CreateDateColumn, ForeignKeyColumn, Table } from '@frameleaf/sql-tools';
import type { Generated, Timestamp } from '@frameleaf/sql-tools';
import { AssetTable } from 'src/schema/tables/asset.table.js';
import { SharedLinkTable } from 'src/schema/tables/shared-link.table.js';

/**
 * FL-887: every item a visitor added through a shared link, with the name they gave, for the owner's
 * activity log and the link's item limit. Kept out of `DB` (TS2590); see `SharedLinkUploadDB`.
 */
@Table('shared_link_upload')
export class SharedLinkUploadTable {
  @ForeignKeyColumn(() => SharedLinkTable, { primary: true, onDelete: 'CASCADE', onUpdate: 'CASCADE', index: false })
  linkId!: string;

  @ForeignKeyColumn(() => AssetTable, { primary: true, onDelete: 'CASCADE', onUpdate: 'CASCADE' })
  assetId!: string;

  @Column({ type: 'character varying', nullable: true })
  uploaderName!: string | null;

  @CreateDateColumn()
  createdAt!: Generated<Timestamp>;
}
