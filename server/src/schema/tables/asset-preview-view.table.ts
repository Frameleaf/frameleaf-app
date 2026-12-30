import * as sql from '@frameleaf/sql-tools';
import { AssetTable } from 'src/schema/tables/asset.table.js';

const LAST_VIEWED_AT_INDEX: sql.IndexOptions = {
  name: 'asset_preview_view_lastViewedAt_idx',
  columns: ['lastViewedAt'],
};

/**
 * FL-2034: when an on-demand library asset's thumbnail or preview was last served.
 *
 * Kept in its own table so viewing tiles never touches the `asset` table or fires its update/sync triggers,
 * and so uploaded assets and ahead-mode libraries have zero rows here.
 */
@sql.Table({ name: 'asset_preview_view', primaryConstraintName: 'asset_preview_view_pkey' })
@sql.Index(LAST_VIEWED_AT_INDEX)
export class AssetPreviewViewTable {
  @sql.ForeignKeyColumn(() => AssetTable, { primary: true, onDelete: 'CASCADE', onUpdate: 'CASCADE', index: false })
  assetId!: string;

  @sql.Column({ type: 'timestamp with time zone', default: () => 'now()' })
  lastViewedAt!: sql.Generated<sql.Timestamp>;
}

/** Typed outside `DB` (TS2590). */
export type PreviewViewTables = { asset_preview_view: AssetPreviewViewTable };
