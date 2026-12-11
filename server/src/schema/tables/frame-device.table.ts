import { Check, Column, ForeignKeyColumn, Index, PrimaryGeneratedColumn, Table } from '@frameleaf/sql-tools';
import type { Generated, Timestamp } from '@frameleaf/sql-tools';
import type { FrameSources } from 'src/dtos/frame.dto.js';
import { UserTable } from 'src/schema/tables/user.table.js';

/**
 * FL-858: a photo frame (a third-party frame, a Raspberry Pi, a kiosk browser) paired to one person.
 *
 * A row starts as a pairing the frame asked for: no owner, the SHA-256 of the short code it shows and of
 * the poll id it keeps, and when the pairing runs out. The owner entering the code gives it its owner,
 * name and sources and uses the code up. The frame's next poll gives it its token, once: only the token's
 * SHA-256 is kept. `revokedAt` ends the token for good.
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

  @Column({ type: 'jsonb', default: '{}' })
  sources!: Generated<Partial<FrameSources>>;

  @Column({ type: 'timestamp with time zone', default: () => 'now()' })
  createdAt!: Generated<Timestamp>;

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
