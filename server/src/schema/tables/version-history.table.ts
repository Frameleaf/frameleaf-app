import * as sql from '@frameleaf/sql-tools';

/** Frameleaf 1.4.0 server release version installation ledger. */
@sql.Table({ name: 'version_history' })
export class VersionHistoryTable {
  @sql.PrimaryGeneratedColumn({ strategy: 'uuid' })
  id!: sql.Generated<string>;

  @sql.Column({ type: 'timestamp with time zone', default: () => 'now()' })
  createdAt!: sql.Generated<sql.Timestamp>;

  @sql.Column({ type: 'character varying' })
  version!: string;
}
