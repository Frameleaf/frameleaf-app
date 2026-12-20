import * as sql from '@frameleaf/sql-tools';
import { PluginTemplate } from 'src/dtos/plugin.dto.js';

const PLUGIN_NAME_VERSION_UNIQUE: sql.UniqueOptions = {
  columns: ['name', 'version'],
};

/** Frameleaf 1.4.0 installed WebAssembly plugin registry and metadata. */
@sql.Unique(PLUGIN_NAME_VERSION_UNIQUE)
@sql.Table({ name: 'plugin' })
export class PluginTable {
  @sql.PrimaryGeneratedColumn({ strategy: 'uuid' })
  id!: sql.Generated<string>;

  @sql.Column({ type: 'boolean', default: true })
  enabled!: sql.Generated<boolean>;

  @sql.Column({ type: 'character varying', index: true, unique: true })
  name!: string;

  @sql.Column({ type: 'character varying' })
  version!: string;

  @sql.Column({ type: 'character varying' })
  title!: string;

  @sql.Column({ type: 'character varying' })
  description!: string;

  @sql.Column({ type: 'character varying' })
  author!: string;

  @sql.Column({ type: 'bytea' })
  wasmBytes!: Buffer;

  @sql.Column({ type: 'jsonb' })
  templates!: PluginTemplate[];

  @sql.Column({ type: 'bytea' })
  sha256hash!: Buffer;

  @sql.Column({ type: 'timestamp with time zone', default: () => 'now()' })
  createdAt!: sql.Generated<sql.Timestamp>;

  @sql.Column({ type: 'timestamp with time zone', default: () => 'now()' })
  updatedAt!: sql.Generated<sql.Timestamp>;
}
