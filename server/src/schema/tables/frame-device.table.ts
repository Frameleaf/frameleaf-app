import { Check, Column, ForeignKeyColumn, Index, PrimaryGeneratedColumn, Table } from '@frameleaf/sql-tools';
import type { Generated, Timestamp } from '@frameleaf/sql-tools';
import { UserTable } from 'src/schema/tables/user.table.js';

/** What a frame shows: highlights, memories, albums or people. The same shape as `FrameSources` in the frame DTOs. */
type FrameSources = {
  highlights: boolean;
  memories: boolean;
  albumIds: string[];
  personIds: string[];
};

/**
 * FL-858: a photo frame of the household (a tablet, a TV, a Raspberry Pi, a kiosk browser). `ownerId` is the
 * adult who paired it; the frame shows their library.
 *
 * Pairing works two ways. The frame shows a code: the row starts with no owner and the SHA-256 of the code
 * and of the poll id the frame keeps; an adult entering the code gives it its owner, and the frame's next
 * poll gets its token, once. Or Settings shows a code: the row starts with its owner and the code's SHA-256,
 * and the frame entering the code gets its token at once. Only the token's SHA-256 is kept. `revokedAt` ends
 * the token for good; the row stays so the frame can be told it was removed.
 */
@Table('frame_device')
@Index({ name: 'frame_device_ownerId_idx', columns: ['ownerId'] })
@Index({ name: 'frame_device_tokenHash_key', columns: ['tokenHash'], unique: true })
@Index({ name: 'frame_device_pairCodeHash_key', columns: ['pairCodeHash'], unique: true })
@Index({ name: 'frame_device_pairPollHash_key', columns: ['pairPollHash'], unique: true })
@Check({ name: 'frame_device_tokenHash_check', expression: 'octet_length("tokenHash") = 32' })
export class FrameDeviceTable {
  @PrimaryGeneratedColumn()
  id!: Generated<string>;

  @ForeignKeyColumn(() => UserTable, { onDelete: 'CASCADE', onUpdate: 'CASCADE', nullable: true, index: false })
  ownerId!: string | null;

  @Column({ type: 'text', default: '' })
  name!: Generated<string>;

  @Column({ type: 'bytea', nullable: true })
  tokenHash!: Buffer | null;

  /** What the frame says it is ("tablet", "androidtv"): free text. */
  @Column({ type: 'text', default: '' })
  kind!: Generated<string>;

  /** What this frame shows; empty (`{}`) means the household mix. */
  @Column({ type: 'jsonb', default: '{}' })
  sources!: Generated<Partial<FrameSources>>;

  @Column({ type: 'timestamp with time zone', default: () => 'now()' })
  createdAt!: Generated<Timestamp>;

  @Column({ type: 'timestamp with time zone', nullable: true })
  pairedAt!: Timestamp | null;

  @Column({ type: 'timestamp with time zone', nullable: true })
  lastSeenAt!: Timestamp | null;

  @Column({ type: 'timestamp with time zone', nullable: true })
  revokedAt!: Timestamp | null;

  @Column({ type: 'bytea', nullable: true })
  pairCodeHash!: Buffer | null;

  @Column({ type: 'bytea', nullable: true })
  pairPollHash!: Buffer | null;

  @Column({ type: 'timestamp with time zone', nullable: true })
  pairExpiresAt!: Timestamp | null;
}
