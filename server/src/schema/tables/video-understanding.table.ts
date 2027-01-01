import { Check, Column, ForeignKeyColumn, Index, Table } from '@frameleaf/sql-tools';
import type { Generated, Timestamp } from '@frameleaf/sql-tools';
import { PrimaryGeneratedUuidV7Column } from 'src/decorators.js';
import { AssetTable } from 'src/schema/tables/asset.table.js';
import { PersonGroupTable } from 'src/schema/tables/person-group.table.js';

/**
 * FL-1022 / FL-1044: how far Frameleaf has read one video. `waiting` until a read starts, `reading` while it
 * runs (`progress` and `readUpToMs` show how far), then `ready`, `short` (under two minutes: people only, no
 * chapters) or `failed`. `sourceFingerprint` and `version` say what was read, so a replaced original or a
 * change of the reading rules reads the video again.
 */
@Table('video_understanding')
@Index({ name: 'video_understanding_state_idx', columns: ['state'] })
@Check({
  name: 'video_understanding_state_check',
  expression: `state = ANY (ARRAY['waiting'::text, 'reading'::text, 'ready'::text, 'short'::text, 'failed'::text])`,
})
export class VideoUnderstandingTable {
  @ForeignKeyColumn(() => AssetTable, { primary: true, onDelete: 'CASCADE', onUpdate: 'CASCADE', index: false })
  assetId!: string;

  @Column({ type: 'text', default: 'waiting' })
  state!: Generated<string>;

  @Column({ type: 'double precision', default: 0 })
  progress!: Generated<number>;

  @Column({ type: 'integer', nullable: true })
  readUpToMs!: number | null;

  @Column({ type: 'integer', nullable: true })
  durationMs!: number | null;

  @Column({ type: 'text', nullable: true })
  sourceFingerprint!: string | null;

  @Column({ type: 'text', nullable: true })
  version!: string | null;

  /** `unreadable` (the file could not be decoded) or `model-error` (a model could not be reached). */
  @Column({ type: 'text', nullable: true })
  failureReason!: string | null;

  @Column({ type: 'timestamp with time zone', nullable: true })
  readAt!: Timestamp | null;

  @Column({ type: 'timestamp with time zone', default: () => 'now()' })
  updatedAt!: Generated<Timestamp>;
}

/**
 * FL-1044: one scene chapter of a video of two minutes or more. Chapters cover the video with no gaps.
 * `generatedTitle` and `caption` are Frameleaf's; `title` is the owner's rename (null: Frameleaf's title).
 */
@Table('video_chapter')
@Index({ name: 'video_chapter_assetId_startMs_idx', columns: ['assetId', 'startMs'] })
export class VideoChapterTable {
  @PrimaryGeneratedUuidV7Column()
  id!: Generated<string>;

  @ForeignKeyColumn(() => AssetTable, { onDelete: 'CASCADE', onUpdate: 'CASCADE', index: false, nullable: false })
  assetId!: string;

  @Column({ type: 'integer' })
  startMs!: number;

  @Column({ type: 'integer' })
  endMs!: number;

  /** The time of the frame the caption describes. */
  @Column({ type: 'integer' })
  frameMs!: number;

  @Column({ type: 'text' })
  generatedTitle!: string;

  @Column({ type: 'text', nullable: true })
  title!: string | null;

  @Column({ type: 'text', nullable: true })
  caption!: string | null;

  @Column({ type: 'jsonb', nullable: true })
  provenance!: Record<string, unknown> | null;

  @Column({ type: 'timestamp with time zone', default: () => 'now()' })
  createdAt!: Generated<Timestamp>;
}

/**
 * FL-1022: one face found in a sampled frame of a video. `personGroupId` is the owner's person it matched
 * (null: nobody yet); `clusterKey` groups the faces of one video that are the same person, so an unknown
 * one can be named once for the whole video. The embedding has the face model's dimension, like `face_search`.
 */
@Table('video_face')
@Index({ name: 'video_face_assetId_timestampMs_idx', columns: ['assetId', 'timestampMs'] })
@Index({ name: 'video_face_personGroupId_assetId_idx', columns: ['personGroupId', 'assetId'] })
export class VideoFaceTable {
  @PrimaryGeneratedUuidV7Column()
  id!: Generated<string>;

  @ForeignKeyColumn(() => AssetTable, { onDelete: 'CASCADE', onUpdate: 'CASCADE', index: false, nullable: false })
  assetId!: string;

  @Column({ type: 'integer' })
  timestampMs!: number;

  @Column({ type: 'integer' })
  boundingBoxX1!: number;

  @Column({ type: 'integer' })
  boundingBoxY1!: number;

  @Column({ type: 'integer' })
  boundingBoxX2!: number;

  @Column({ type: 'integer' })
  boundingBoxY2!: number;

  @Column({ type: 'integer' })
  imageWidth!: number;

  @Column({ type: 'integer' })
  imageHeight!: number;

  @Column({ type: 'vector', length: 512, synchronize: false })
  embedding!: string;

  @ForeignKeyColumn(() => PersonGroupTable, { onDelete: 'SET NULL', onUpdate: 'CASCADE', nullable: true, index: false })
  personGroupId!: string | null;

  @Column({ type: 'text', nullable: true })
  clusterKey!: string | null;

  /** When the face last got its person: every write of `personGroupId` sets it (`mayHaveHiddenSince`). */
  @Column({ type: 'timestamp with time zone', nullable: true })
  matchedAt!: Timestamp | null;
}

/**
 * Kept out of the shared `DB` interface, which is at the size TypeScript can still check, and added to a
 * query builder where it is used.
 */
export type VideoUnderstandingTables = {
  video_understanding: VideoUnderstandingTable;
  video_chapter: VideoChapterTable;
  video_face: VideoFaceTable;
};
