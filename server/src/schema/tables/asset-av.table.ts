import { Column, ForeignKeyColumn, Table } from '@frameleaf/sql-tools';
import { AssetTable } from 'src/schema/tables/asset.table.js';

@Table('asset_audio')
export class AssetAudioTable {
  @ForeignKeyColumn(() => AssetTable, { onDelete: 'CASCADE', primary: true })
  assetId!: string;

  @Column({ type: 'integer' })
  bitrate!: number;

  @Column({ type: 'smallint' })
  index!: number;

  @Column({ type: 'smallint', nullable: true })
  profile!: number | null;

  @Column({ type: 'text' })
  codecName!: string;

  /**
   * FL-102 (VID-104): channel-aware audio. Nullable and additive — every row written before
   * migration 2100000000130 has them null, and null means "not probed", never "stereo".
   */
  @Column({ type: 'smallint', nullable: true })
  channels!: number | null;

  @Column({ type: 'text', nullable: true })
  channelLayout!: string | null;

  @Column({ type: 'integer', nullable: true })
  sampleRate!: number | null;
}

@Table('asset_video')
export class AssetVideoTable {
  @ForeignKeyColumn(() => AssetTable, { onDelete: 'CASCADE', primary: true })
  assetId!: string;

  @Column({ type: 'integer' })
  bitrate!: number;

  @Column({ type: 'integer' })
  frameCount!: number;

  @Column({ type: 'integer' })
  timeBase!: number;

  @Column({ type: 'smallint' })
  index!: number;

  @Column({ type: 'smallint', nullable: true })
  profile!: number | null;

  @Column({ type: 'smallint', nullable: true })
  level!: number | null;

  @Column({ type: 'smallint' })
  colorPrimaries!: number;

  @Column({ type: 'smallint' })
  colorTransfer!: number;

  @Column({ type: 'smallint' })
  colorMatrix!: number;

  @Column({ type: 'smallint', nullable: true })
  dvProfile!: number | null;

  @Column({ type: 'smallint', nullable: true })
  dvLevel!: number | null;

  @Column({ type: 'smallint', nullable: true })
  dvBlSignalCompatibilityId!: number | null;

  @Column({ type: 'text' })
  codecName!: string;

  @Column({ type: 'text' })
  formatName!: string;

  @Column({ type: 'text' })
  formatLongName!: string;

  @Column({ type: 'text' })
  pixelFormat!: string;

  /**
   * FL-1930: the file's own start timecode (`HH:MM:SS:FF`, `;` before the frames for drop-frame).
   * Null when the file carries none, and on every row written before the column existed until its
   * metadata is read again.
   */
  @Column({ type: 'text', nullable: true })
  sourceTimecode!: string | null;
}

@Table('asset_keyframe')
export class AssetKeyframeTable {
  @ForeignKeyColumn(() => AssetTable, { onDelete: 'CASCADE', primary: true })
  assetId!: string;

  @Column({ type: 'bigint', array: true })
  pts!: number[];

  @Column({ type: 'bigint', array: true })
  accDuration!: number[];

  @Column({ type: 'integer', array: true })
  ownDuration!: number[];

  @Column({ type: 'bigint' })
  totalDuration!: number;

  @Column({ type: 'integer' })
  packetCount!: number;

  @Column({ type: 'integer' })
  outputFrames!: number;
}
