import { Column, ForeignKeyColumn, Table } from '@frameleaf/sql-tools';
import type { GeodataCommunityTable } from 'src/schema/tables/geodata-community.table.js';
import { AssetTable } from 'src/schema/tables/asset.table.js';

/**
 * FL-2487: the community a photo or video was taken in, beside its `asset_exif.city`. An item without a row is in none.
 *
 * Kept by triggers (`asset_exif_community_match`), so it follows every change to a location, whoever makes it. A table
 * of its own because filling a column on `asset_exif` would send every located photo to every phone again.
 */
@Table({ name: 'asset_community', primaryConstraintName: 'asset_community_pkey' })
export class AssetCommunityTable {
  @ForeignKeyColumn(() => AssetTable, { primary: true, onDelete: 'CASCADE', onUpdate: 'CASCADE' })
  assetId!: string;

  /** The GeoNames id: two communities can have one name (Inglewood is in Calgary and in Edmonton). */
  @Column({ type: 'integer' })
  communityId!: number;

  @Column({ type: 'character varying', length: 200, index: true })
  name!: string;
}

/** Typed outside `DB` (TS2590). */
export type CommunityTables = { asset_community: AssetCommunityTable; geodata_community: GeodataCommunityTable };
