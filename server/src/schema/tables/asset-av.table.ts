import * as sql from '@frameleaf/sql-tools';
import { AssetTable } from 'src/schema/tables/asset.table.js';

/** Frameleaf 1.4.0 audio stream technical metadata probed for video and audio assets. */
@sql.Table({ name: 'asset_audio' })
export class AssetAudioTable {
  @sql.ForeignKeyColumn(() => AssetTable, { primary: true, onDelete: 'CASCADE' })
  assetId!: string;

  @sql.Column({ type: 'integer' })
  bitrate!: number;

  @sql.Column({ type: 'smallint' })
  index!: number;

  @sql.Column({ type: 'smallint', nullable: true })
  profile!: number | null;

  @sql.Column({ type: 'text' })
  codecName!: string;

  /** Channel count probed from the audio track; null indicates the track has not been probed (FL-102). */
  @sql.Column({ type: 'smallint', nullable: true })
  channels!: number | null;

  @sql.Column({ type: 'text', nullable: true })
  channelLayout!: string | null;

  @sql.Column({ type: 'integer', nullable: true })
  sampleRate!: number | null;
}

/** Frameleaf 1.4.0 video stream technical metadata probed for video assets. */
@sql.Table({ name: 'asset_video' })
export class AssetVideoTable {
  @sql.ForeignKeyColumn(() => AssetTable, { primary: true, onDelete: 'CASCADE' })
  assetId!: string;

  @sql.Column({ type: 'integer' })
  bitrate!: number;

  @sql.Column({ type: 'integer' })
  frameCount!: number;

  @sql.Column({ type: 'integer' })
  timeBase!: number;

  @sql.Column({ type: 'smallint' })
  index!: number;

  @sql.Column({ type: 'smallint', nullable: true })
  profile!: number | null;

  @sql.Column({ type: 'smallint', nullable: true })
  level!: number | null;

  @sql.Column({ type: 'smallint' })
  colorPrimaries!: number;

  @sql.Column({ type: 'smallint' })
  colorTransfer!: number;

  @sql.Column({ type: 'smallint' })
  colorMatrix!: number;

  @sql.Column({ type: 'smallint', nullable: true })
  dvProfile!: number | null;

  @sql.Column({ type: 'smallint', nullable: true })
  dvLevel!: number | null;

  @sql.Column({ type: 'smallint', nullable: true })
  dvBlSignalCompatibilityId!: number | null;

  @sql.Column({ type: 'text' })
  codecName!: string;

  @sql.Column({ type: 'text' })
  formatName!: string;

  @sql.Column({ type: 'text' })
  formatLongName!: string;

  @sql.Column({ type: 'text' })
  pixelFormat!: string;

  /** Embedded source start timecode (`HH:MM:SS:FF` or drop-frame `;`), or null when absent (FL-1930). */
  @sql.Column({ type: 'text', nullable: true })
  sourceTimecode!: string | null;
}

/** Frameleaf 1.4.0 keyframe timing index supporting video seeking and segmented playback. */
@sql.Table({ name: 'asset_keyframe' })
export class AssetKeyframeTable {
  @sql.ForeignKeyColumn(() => AssetTable, { primary: true, onDelete: 'CASCADE' })
  assetId!: string;

  @sql.Column({ type: 'bigint', array: true })
  pts!: number[];

  @sql.Column({ type: 'bigint', array: true })
  accDuration!: number[];

  @sql.Column({ type: 'integer', array: true })
  ownDuration!: number[];

  @sql.Column({ type: 'bigint' })
  totalDuration!: number;

  @sql.Column({ type: 'integer' })
  packetCount!: number;

  @sql.Column({ type: 'integer' })
  outputFrames!: number;
}
