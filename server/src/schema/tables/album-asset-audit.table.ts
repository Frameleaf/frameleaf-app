import * as sql from '@frameleaf/sql-tools';
import * as schema from 'src/decorators.js';
import { AlbumTable } from 'src/schema/tables/album.table.js';

/** Frameleaf 1.4.0 deletion audit log for album-asset memberships. */
@sql.Table({ name: 'album_asset_audit' })
export class AlbumAssetAuditTable {
  @schema.PrimaryGeneratedUuidV7Column()
  id!: sql.Generated<string>;

  @sql.ForeignKeyColumn(() => AlbumTable, { onDelete: 'CASCADE', onUpdate: 'CASCADE' })
  albumId!: string;

  @sql.Column({ type: 'uuid', index: true })
  assetId!: string;

  @sql.Column({ type: 'timestamp with time zone', default: () => 'clock_timestamp()', index: true })
  deletedAt!: sql.Generated<sql.Timestamp>;
}
