import { Column, ForeignKeyColumn, Table } from '@frameleaf/sql-tools';
import type { Generated, Timestamp } from '@frameleaf/sql-tools';
import { AssetTable } from 'src/schema/tables/asset.table.js';

/**
 * FL-804: validated C2PA Content Credentials read from an asset's original file.
 * Read and written with raw SQL so it stays out of the DB type union (TS2590).
 */
@Table('asset_content_credential')
export class AssetContentCredentialTable {
  @ForeignKeyColumn(() => AssetTable, { onDelete: 'CASCADE', onUpdate: 'CASCADE', primary: true })
  assetId!: string;

  @Column({ type: 'jsonb', nullable: true })
  activeManifest!: Record<string, unknown> | null;

  @Column({ type: 'text', nullable: true })
  signer!: string | null;

  @Column({ type: 'timestamp with time zone', nullable: true })
  signedAt!: Timestamp | null;

  @Column({ type: 'text', nullable: true })
  claimGenerator!: string | null;

  @Column({ type: 'boolean', default: false })
  isAiGenerated!: Generated<boolean>;

  @Column({ type: 'boolean', default: false })
  isAiEdited!: Generated<boolean>;

  @Column({ type: 'boolean', default: false })
  validationOk!: Generated<boolean>;

  @Column({ type: 'text', array: true, nullable: true })
  validationErrors!: string[] | null;

  @Column({ type: 'smallint', default: 1 })
  readVersion!: Generated<number>;
}
