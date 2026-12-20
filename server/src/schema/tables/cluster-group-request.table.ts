import * as sql from '@frameleaf/sql-tools';
import { ClusterGroupTable } from 'src/schema/tables/cluster-group.table.js';
import { UserTable } from 'src/schema/tables/user.table.js';

const GROUP_USER_UNIQUE: sql.UniqueOptions = {
  columns: ['clusterGroupId', 'userId'],
};

/** Frameleaf 1.4.0 pending membership requests to join a face-clustering group. */
@sql.Table({ name: 'cluster_group_request' })
@sql.Unique(GROUP_USER_UNIQUE)
export class ClusterGroupRequestTable {
  @sql.PrimaryGeneratedColumn({ strategy: 'uuid' })
  id!: sql.Generated<string>;

  @sql.ForeignKeyColumn(() => ClusterGroupTable, { nullable: false, onDelete: 'CASCADE', onUpdate: 'CASCADE' })
  clusterGroupId!: string;

  @sql.ForeignKeyColumn(() => UserTable, { nullable: false, onDelete: 'CASCADE', onUpdate: 'CASCADE' })
  userId!: string;

  @sql.Column({ type: 'timestamp with time zone', default: () => 'now()' })
  createdAt!: sql.Generated<sql.Timestamp>;
}
