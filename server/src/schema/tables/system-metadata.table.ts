import * as sql from '@frameleaf/sql-tools';
import type { SystemMetadata } from 'src/types.js';
import { SystemMetadataKey } from 'src/enum.js';

/** Supports prefix scans (`starts_with`) during periodic queue maintenance sweeps (FL-1213). */
const KEY_PREFIX_INDEX: sql.IndexOptions = {
  name: 'system_metadata_key_prefix_idx',
  expression: 'key text_pattern_ops',
};

/** Frameleaf 1.4.0 server-wide key-value JSONB configuration and state store. */
@sql.Table({ name: 'system_metadata' })
@sql.Index(KEY_PREFIX_INDEX)
export class SystemMetadataTable<T extends keyof SystemMetadata = SystemMetadataKey> {
  @sql.PrimaryColumn({ type: 'character varying' })
  key!: T;

  @sql.Column({ type: 'jsonb' })
  value!: SystemMetadata[T];
}
