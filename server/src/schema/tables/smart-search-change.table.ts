import * as sql from '@frameleaf/sql-tools';
import * as schema from 'src/decorators.js';
import { AssetTable } from 'src/schema/tables/asset.table.js';

/**
 * When each photo's `smart_search` vector last changed, so a client fetches only what changed.
 *
 * Kept by triggers (`smart_search_change_track`, `asset_lock_smart_search_change`). It is a table of its own because
 * an indexed column on `smart_search` would rewrite every row, and its HNSW index, when added and on every touch.
 * Rows outlive a cleared index: read them joined to `smart_search`.
 */
@sql.Table({ name: 'smart_search_change' })
@schema.UpdatedAtTrigger('smart_search_change_updatedAt')
export class SmartSearchChangeTable {
  @sql.ForeignKeyColumn(() => AssetTable, { primary: true, onDelete: 'CASCADE', onUpdate: 'CASCADE' })
  assetId!: string;

  @sql.Column({ type: 'timestamp with time zone', default: () => 'now()' })
  updatedAt!: sql.Generated<sql.Timestamp>;

  @schema.UpdateIdColumn({ index: true })
  updateId!: sql.Generated<string>;
}
