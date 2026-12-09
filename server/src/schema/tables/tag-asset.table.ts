import { AfterDeleteTrigger, BeforeUpdateTrigger, ForeignKeyColumn, Table } from '@frameleaf/sql-tools';
import type { Generated } from '@frameleaf/sql-tools';
import { TimelineChangeTrigger, UpdateIdColumn } from 'src/decorators.js';
import { tag_asset_delete_audit, tag_asset_update_id } from 'src/schema/functions.js';
import { AssetTable } from 'src/schema/tables/asset.table.js';
import { TagTable } from 'src/schema/tables/tag.table.js';

@AfterDeleteTrigger({ scope: 'statement', function: tag_asset_delete_audit, referencingOldTableAs: 'old' })
@BeforeUpdateTrigger({ scope: 'row', function: tag_asset_update_id })
@Table('tag_asset')
@TimelineChangeTrigger('tag_asset_timeline_change')
export class TagAssetTable {
  @UpdateIdColumn({ index: true })
  updateId!: Generated<string>;

  // Covered by tag_asset_pkey ("assetId", "tagId") (migration 1796124000000)
  @ForeignKeyColumn(() => AssetTable, { onUpdate: 'CASCADE', onDelete: 'CASCADE', primary: true, index: false })
  assetId!: string;

  @ForeignKeyColumn(() => TagTable, { onUpdate: 'CASCADE', onDelete: 'CASCADE', primary: true, index: true })
  tagId!: string;
}
