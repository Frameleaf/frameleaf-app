import * as sql from '@frameleaf/sql-tools';
import { AssetTable } from 'src/schema/tables/asset.table.js';
import { connect_event_asset_ready } from 'src/schema/tables/connect-event.table.js';

/** Scoped in migration to `UPDATE OF "metadataExtractedAt"` so other job updates bypass Connect readiness checks. */
const CONNECT_METADATA_READY_TRIGGER: sql.TriggerOptions = {
  name: 'connect_event_metadata_ready',
  timing: 'after',
  actions: ['insert', 'update'],
  scope: 'row',
  functionName: connect_event_asset_ready.name,
};

/**
 * Frameleaf 1.4.0 processing checkpoint table per asset.
 * Configured with heap fillfactor 80 in migrations to favor HOT updates across multi-stage job writes.
 */
@sql.Trigger(CONNECT_METADATA_READY_TRIGGER)
@sql.Table({ name: 'asset_job_status' })
export class AssetJobStatusTable {
  @sql.ForeignKeyColumn(() => AssetTable, { primary: true, onDelete: 'CASCADE', onUpdate: 'CASCADE' })
  assetId!: string;

  @sql.Column({ type: 'timestamp with time zone', nullable: true })
  facesRecognizedAt!: sql.Timestamp | null;

  @sql.Column({ type: 'timestamp with time zone', nullable: true })
  metadataExtractedAt!: sql.Timestamp | null;

  @sql.Column({ type: 'timestamp with time zone', nullable: true })
  duplicatesDetectedAt!: sql.Timestamp | null;

  @sql.Column({ type: 'timestamp with time zone', nullable: true })
  ocrAt!: sql.Timestamp | null;

  @sql.Column({ type: 'text', nullable: true })
  transcodeSkippedFor!: string | null;
}
