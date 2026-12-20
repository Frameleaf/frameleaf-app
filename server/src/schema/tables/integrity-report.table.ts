import * as sql from '@frameleaf/sql-tools';
import * as schema from 'src/decorators.js';
import { IntegrityReport } from 'src/enum.js';
import { AssetFileTable } from 'src/schema/tables/asset-file.table.js';
import { AssetTable } from 'src/schema/tables/asset.table.js';

const TYPE_PATH_UNIQUE: sql.UniqueOptions = {
  columns: ['type', 'path'],
};

/** Frameleaf 1.4.0 storage integrity findings linking disk paths to asset or derived-file rows. */
@sql.Table({ name: 'integrity_report' })
@sql.Unique(TYPE_PATH_UNIQUE)
export class IntegrityReportTable {
  @schema.PrimaryGeneratedUuidV7Column()
  id!: sql.Generated<string>;

  @sql.Column({ type: 'character varying' })
  type!: IntegrityReport;

  @sql.Column({ type: 'character varying' })
  path!: string;

  @sql.Column({ type: 'timestamp with time zone', default: () => 'now()' })
  createdAt!: sql.Generated<sql.Timestamp>;

  @sql.ForeignKeyColumn(() => AssetTable, { nullable: true, onDelete: 'CASCADE', onUpdate: 'CASCADE' })
  assetId!: string | null;

  @sql.ForeignKeyColumn(() => AssetFileTable, { nullable: true, onDelete: 'CASCADE', onUpdate: 'CASCADE' })
  fileAssetId!: string | null;
}
