import { WorkflowTrigger } from '@frameleaf/plugin-sdk';
import * as sql from '@frameleaf/sql-tools';
import * as schema from 'src/decorators.js';
import { UserTable } from 'src/schema/tables/user.table.js';

/** Frameleaf 1.4.0 user-defined automation workflows triggered by library events. */
@sql.Table({ name: 'workflow' })
@schema.UpdatedAtTrigger('workflow_updatedAt')
export class WorkflowTable {
  @sql.PrimaryGeneratedColumn({ strategy: 'uuid' })
  id!: sql.Generated<string>;

  @sql.ForeignKeyColumn(() => UserTable, { nullable: false, onDelete: 'CASCADE', onUpdate: 'CASCADE' })
  ownerId!: string;

  @sql.Column({ type: 'character varying' })
  trigger!: WorkflowTrigger;

  @sql.Column({ type: 'character varying', nullable: true })
  name!: string | null;

  @sql.Column({ type: 'character varying', nullable: true })
  description!: string | null;

  @sql.Column({ type: 'timestamp with time zone', default: () => 'now()' })
  createdAt!: sql.Generated<sql.Timestamp>;

  @sql.Column({ type: 'timestamp with time zone', default: () => 'now()' })
  updatedAt!: sql.Generated<sql.Timestamp>;

  @schema.UpdateIdColumn()
  updateId!: sql.Generated<string>;

  @sql.Column({ type: 'boolean', default: true })
  enabled!: sql.Generated<boolean>;

  @sql.Column({ type: 'boolean', default: false })
  logging!: sql.Generated<boolean>;
}
