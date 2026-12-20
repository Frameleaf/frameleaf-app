import * as sql from '@frameleaf/sql-tools';
import * as schema from 'src/decorators.js';
import { Permission } from 'src/enum.js';
import { UserTable } from 'src/schema/tables/user.table.js';

/** Frameleaf 1.4.0 schema definition for user-scoped API keys and granted permissions. */
@sql.Table({ name: 'api_key' })
@schema.UpdatedAtTrigger('api_key_updatedAt')
export class ApiKeyTable {
  @sql.PrimaryGeneratedColumn({ strategy: 'uuid' })
  id!: sql.Generated<string>;

  @sql.Column({ type: 'character varying' })
  name!: string;

  @sql.Column({ type: 'bytea', index: true })
  key!: Buffer;

  @sql.ForeignKeyColumn(() => UserTable, { onDelete: 'CASCADE', onUpdate: 'CASCADE' })
  userId!: string;

  @sql.Column({ type: 'timestamp with time zone', default: () => 'now()' })
  createdAt!: sql.Generated<sql.Timestamp>;

  @sql.Column({ type: 'timestamp with time zone', default: () => 'now()' })
  updatedAt!: sql.Generated<sql.Timestamp>;

  @sql.Column({ type: 'character varying', array: true })
  permissions!: Permission[];

  @schema.UpdateIdColumn({ index: true })
  updateId!: sql.Generated<string>;
}
