import { Check, Column, ForeignKeyColumn, Index, PrimaryGeneratedColumn, Table } from '@frameleaf/sql-tools';
import type { Generated, Timestamp } from '@frameleaf/sql-tools';
import { AlbumTable } from 'src/schema/tables/album.table.js';
import { AssetTable } from 'src/schema/tables/asset.table.js';
import { UserTable } from 'src/schema/tables/user.table.js';

/** FL-861: the six emoji a reaction can be. Kept in step with `asset_reaction_emoji_check`. */
export const REACTION_EMOJI = ['❤️', '😂', '😮', '😢', '👍', '🎉'] as const;
export type ReactionEmoji = (typeof REACTION_EMOJI)[number];

/**
 * FL-861: one person's emoji reaction to an item, in the album or space they saw it in (`albumId`), or on
 * the item itself (null: their own item or one shared with them directly). One reaction per person, item
 * and album: reacting again replaces the emoji. The unique index treats a null album as one value, since a
 * primary key cannot hold a nullable column. Removing the album, the item or the person removes the row.
 */
@Table('asset_reaction')
@Index({
  name: 'asset_reaction_user_asset_album_uq',
  expression: `"userId", "assetId", (COALESCE("albumId", '00000000-0000-0000-0000-000000000000'::uuid))`,
  unique: true,
})
@Index({ name: 'asset_reaction_albumId_createdAt_idx', columns: ['albumId', 'createdAt'] })
@Index({ name: 'asset_reaction_assetId_idx', columns: ['assetId'] })
@Check({
  name: 'asset_reaction_emoji_check',
  expression: `emoji IN (${REACTION_EMOJI.map((emoji) => `'${emoji}'`).join(', ')})`,
})
export class AssetReactionTable {
  @PrimaryGeneratedColumn() id!: Generated<string>;
  @ForeignKeyColumn(() => UserTable, { onDelete: 'CASCADE', onUpdate: 'CASCADE', index: false }) userId!: string;
  @ForeignKeyColumn(() => AssetTable, { onDelete: 'CASCADE', onUpdate: 'CASCADE', index: false }) assetId!: string;
  @ForeignKeyColumn(() => AlbumTable, { onDelete: 'CASCADE', onUpdate: 'CASCADE', nullable: true, index: false })
  albumId!: string | null;
  @Column({ type: 'text' }) emoji!: string;
  @Column({ type: 'timestamp with time zone', default: () => 'now()' }) createdAt!: Generated<Timestamp>;
}

/** FL-861: how far each person has read their family feed. Items newer than `seenAt` count as unseen. */
@Table('feed_seen')
export class FeedSeenTable {
  @ForeignKeyColumn(() => UserTable, { primary: true, onDelete: 'CASCADE', onUpdate: 'CASCADE', index: false })
  userId!: string;
  @Column({ type: 'timestamp with time zone' }) seenAt!: Timestamp;
}

/**
 * Kept out of the shared `DB` interface, which is at the size TypeScript can still check, and added to a
 * query builder with `db.withTables<FeedTables>()` where it is used.
 */
export type FeedTables = { asset_reaction: AssetReactionTable; feed_seen: FeedSeenTable };
