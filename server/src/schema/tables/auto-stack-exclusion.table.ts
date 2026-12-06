import { CreateDateColumn, ForeignKeyColumn, Table } from '@frameleaf/sql-tools';
import type { Generated, Timestamp } from '@frameleaf/sql-tools';
import { AssetTable } from 'src/schema/tables/asset.table.js';

/**
 * FL-953: a photo its owner took out of an automatic stack. Automatic stacking never stacks it again;
 * a stack the owner makes by hand still can.
 */
@Table('auto_stack_exclusion')
export class AutoStackExclusionTable {
  @ForeignKeyColumn(() => AssetTable, { primary: true, onDelete: 'CASCADE', onUpdate: 'CASCADE', index: false })
  assetId!: string;

  @CreateDateColumn()
  createdAt!: Generated<Timestamp>;
}
