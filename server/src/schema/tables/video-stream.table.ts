import * as sql from '@frameleaf/sql-tools';
import type { VideoSegmentCodec } from 'src/enum.js';
import * as enums from 'src/schema/enums.js';
import { AssetTable } from 'src/schema/tables/asset.table.js';

const VARIANT_SPEC_UNIQUE_INDEX: sql.IndexOptions = {
  columns: ['sessionId', 'bitrate', 'resolution', 'codec'],
  unique: true,
};

/** Frameleaf 1.4.0 active HLS/adaptive video streaming session state per asset. */
@sql.Table({ name: 'video_stream_session' })
export class VideoStreamSessionTable {
  @sql.PrimaryGeneratedColumn({ strategy: 'uuid' })
  id!: sql.Generated<string>;

  @sql.ForeignKeyColumn(() => AssetTable, { onDelete: 'CASCADE' })
  assetId!: string;

  @sql.Column({ type: 'timestamp with time zone', index: true })
  expiresAt!: sql.Timestamp;

  @sql.Column({ type: 'timestamp with time zone', default: () => 'now()' })
  createdAt!: sql.Generated<sql.Timestamp>;
}

/** Frameleaf 1.4.0 transcode rendition variants negotiated within a video streaming session. */
@sql.Index(VARIANT_SPEC_UNIQUE_INDEX)
@sql.Table({ name: 'video_stream_variant' })
export class VideoStreamVariantTable {
  @sql.PrimaryGeneratedColumn({ strategy: 'uuid' })
  id!: sql.Generated<string>;

  @sql.ForeignKeyColumn(() => VideoStreamSessionTable, { onDelete: 'CASCADE', index: false })
  sessionId!: string;

  @sql.Column({ type: 'timestamp with time zone', default: () => 'now()' })
  createdAt!: sql.Generated<sql.Timestamp>;

  @sql.Column({ type: 'integer' })
  bitrate!: number;

  @sql.Column({ enum: enums.video_stream_variant_codec_enum })
  codec!: VideoSegmentCodec;

  @sql.Column({ type: 'smallint' })
  resolution!: number;
}

/** Frameleaf 1.4.0 individual media segment durations produced for a streaming variant. */
@sql.Table({ name: 'video_stream_segment' })
export class VideoStreamSegmentTable {
  @sql.ForeignKeyColumn(() => VideoStreamVariantTable, { primary: true, onDelete: 'CASCADE', index: false })
  variantId!: string;

  @sql.PrimaryColumn({ type: 'integer' })
  index!: number;

  @sql.Column({ type: 'integer' })
  durationUs!: number;
}
