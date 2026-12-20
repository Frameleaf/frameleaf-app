import * as sql from '@frameleaf/sql-tools';
import * as fn from 'src/schema/functions.js';
import { AssetTable } from 'src/schema/tables/asset.table.js';
import { SharedLinkTable } from 'src/schema/tables/shared-link.table.js';

/** Blocks adding the reverse side of a scanned print to a shared link (FL-967). */
const PRINT_BACK_GUARD_TRIGGER: sql.TriggerOptions = {
  name: 'shared_link_asset_print_back_not_shared',
  timing: 'before',
  actions: ['insert'],
  scope: 'row',
  functionName: fn.asset_print_back_not_shared.name,
};

/** Frameleaf 1.4.0 join table associating individual assets with a shared link. */
@sql.Table({ name: 'shared_link_asset' })
@sql.Trigger(PRINT_BACK_GUARD_TRIGGER)
export class SharedLinkAssetTable {
  @sql.ForeignKeyColumn(() => AssetTable, { primary: true, onDelete: 'CASCADE', onUpdate: 'CASCADE' })
  assetId!: string;

  @sql.ForeignKeyColumn(() => SharedLinkTable, { primary: true, onDelete: 'CASCADE', onUpdate: 'CASCADE' })
  sharedLinkId!: string;
}
