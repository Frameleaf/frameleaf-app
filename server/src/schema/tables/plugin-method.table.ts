import * as sql from '@frameleaf/sql-tools';
import { JsonSchemaDto } from 'src/dtos/json-schema.dto.js';
import { WorkflowType } from 'src/enum.js';
import { PluginTable } from 'src/schema/tables/plugin.table.js';

const PLUGIN_METHOD_UNIQUE: sql.UniqueOptions = {
  columns: ['pluginId', 'name'],
};

/** Frameleaf 1.4.0 callable action/filter descriptors exposed by installed plugins. */
@sql.Unique(PLUGIN_METHOD_UNIQUE)
@sql.Table({ name: 'plugin_method' })
export class PluginMethodTable {
  @sql.PrimaryGeneratedColumn({ strategy: 'uuid' })
  id!: sql.Generated<string>;

  @sql.ForeignKeyColumn(() => PluginTable, { onDelete: 'CASCADE', onUpdate: 'CASCADE' })
  pluginId!: string;

  @sql.Column({ type: 'character varying' })
  name!: string;

  @sql.Column({ type: 'character varying' })
  title!: string;

  @sql.Column({ type: 'character varying' })
  description!: string;

  @sql.Column({ type: 'character varying', array: true })
  types!: sql.Generated<WorkflowType[]>;

  @sql.Column({ type: 'boolean', default: false })
  hostFunctions!: sql.Generated<boolean>;

  /** Runtime-detected host allowlist; excluded from schema synchronization while retained for query typing. */
  @sql.Column({ type: 'character varying', array: true, default: [], synchronize: false })
  allowedHosts!: sql.Generated<string[]>;

  @sql.Column({ type: 'jsonb', nullable: true })
  schema!: JsonSchemaDto | null;

  @sql.Column({ type: 'character varying', array: true, default: [] })
  uiHints!: sql.Generated<string[]>;
}
