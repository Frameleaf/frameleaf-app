import * as sql from '@frameleaf/sql-tools';
import * as schema from 'src/decorators.js';
import * as fn from 'src/schema/functions.js';
import { AssetTable } from 'src/schema/tables/asset.table.js';
import { TagTable } from 'src/schema/tables/tag.table.js';

const DELETE_AUDIT_TRIGGER: Omit<sql.TriggerFunctionOptions, 'timing' | 'actions'> = {
  scope: 'statement',
  function: fn.tag_asset_delete_audit,
  referencingOldTableAs: 'old',
};

const UPDATE_ID_TRIGGER: Omit<sql.TriggerFunctionOptions, 'timing' | 'actions'> = {
  scope: 'row',
  function: fn.tag_asset_update_id,
};

/** Frameleaf 1.4.0 join table associating user tags with assets. */
@sql.AfterDeleteTrigger(DELETE_AUDIT_TRIGGER)
@sql.BeforeUpdateTrigger(UPDATE_ID_TRIGGER)
@sql.Table({ name: 'tag_asset' })
@schema.TimelineChangeTrigger('tag_asset_timeline_change')
export class TagAssetTable {
  @schema.UpdateIdColumn({ index: true })
  updateId!: sql.Generated<string>;

  /** Leading key of composite primary key (`assetId`, `tagId`); separate FK index suppressed. */
  @sql.ForeignKeyColumn(() => AssetTable, {
    primary: true,
    onDelete: 'CASCADE',
    onUpdate: 'CASCADE',
    index: false,
  })
  assetId!: string;

  @sql.ForeignKeyColumn(() => TagTable, {
    primary: true,
    onDelete: 'CASCADE',
    onUpdate: 'CASCADE',
    index: true,
  })
  tagId!: string;

  /** Connected application client that applied this tag and may revoke it; null for user tags (FL-2194). */
  @sql.Column({ type: 'uuid', nullable: true })
  connectClientId!: string | null;
}
