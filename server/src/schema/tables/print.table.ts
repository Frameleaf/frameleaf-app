import { Column, ForeignKeyColumn, Index, PrimaryGeneratedColumn, Table } from '@frameleaf/sql-tools';
import type { Generated, Timestamp } from '@frameleaf/sql-tools';
import { UserTable } from 'src/schema/tables/user.table.js';

/**
 * FL-1065: an order of prints, wall art, books or calendars, sent to the print lab. `items` are the lines
 * (`[{ assetId, revisionId?, projectId?, productId, sizeId, optionId, crop, quantity, ... }]`), `totals` the sums in
 * whole cents of `currency`. `status` is `ordered`, `printing`, `shipped`, `delivered`, `problem` or `reprint`;
 * `fulfilment` is our side of it: `preparing` (making the print-ready files), `submitted` (with the lab, as
 * `cloudOrderId`) or `failed`. A Clients print store order (FL-1069) belongs to the studio (`ownerId`) and has a
 * `shootId` and the `client` who bought it.
 *
 * An order is recorded before it is paid: `payment` is `pending`, then `paid`, `declined` or `failed`; only a paid
 * order is made or listed. `idempotencyKey` is the buyer's key for one attempt, so a repeated request finds the same
 * order (and the same charge, whose reference is the order id) instead of making another.
 *
 * Read and written with raw SQL only: it is not in the `DB` interface, whose table union TypeScript can no longer
 * widen (TS2590).
 */
@Table('print_order')
@Index({ name: 'print_order_ownerId_createdAt_idx', columns: ['ownerId', 'createdAt'] })
@Index({ name: 'print_order_open_idx', columns: ['updatedAt'], where: `(status <> 'delivered'::text)` })
@Index({ name: 'print_order_ownerId_idempotencyKey_key', columns: ['ownerId', 'idempotencyKey'], unique: true })
export class PrintOrderTable {
  @PrimaryGeneratedColumn() id!: Generated<string>;
  @ForeignKeyColumn(() => UserTable, { onDelete: 'CASCADE', onUpdate: 'CASCADE', index: false }) ownerId!: string;
  @Column({ type: 'text', nullable: true }) cloudOrderId!: string | null;
  @Column({ type: 'text', default: 'ordered' }) status!: Generated<string>;
  @Column({ type: 'text', default: 'preparing' }) fulfilment!: Generated<string>;
  @Column({ type: 'text', nullable: true }) failure!: string | null;
  @Column({ type: 'jsonb' }) items!: unknown[];
  @Column({ type: 'jsonb' }) totals!: Record<string, number>;
  @Column({ type: 'text' }) currency!: string;
  @Column({ type: 'text' }) speedId!: string;
  @Column({ type: 'jsonb' }) address!: Record<string, string>;
  @Column({ type: 'text', nullable: true }) paymentId!: string | null;
  @Column({ type: 'text', default: 'pending' }) payment!: Generated<string>;
  @Column({ type: 'uuid' }) idempotencyKey!: string;
  @Column({ type: 'jsonb', default: '{}' }) events!: Generated<Record<string, string>>;
  @Column({ type: 'jsonb', nullable: true }) tracking!: Record<string, string> | null;
  @Column({ type: 'jsonb', nullable: true }) problem!: Record<string, string> | null;
  @Column({ type: 'jsonb', nullable: true }) reprint!: Record<string, string> | null;
  @Column({ type: 'timestamp with time zone', nullable: true }) submittedAt!: Timestamp | null;
  @Column({ type: 'uuid', nullable: true }) shootId!: string | null;
  @Column({ type: 'jsonb', nullable: true }) client!: Record<string, string> | null;
  @Column({ type: 'timestamp with time zone', default: () => 'now()' }) createdAt!: Generated<Timestamp>;
  @Column({ type: 'timestamp with time zone', default: () => 'now()' }) updatedAt!: Generated<Timestamp>;
}

/**
 * FL-1067: a photo book or calendar draft, kept on the server (owner decision 11). `source` is where it started
 * (an album, a memory or chosen photos), `pages` its document (a book's spreads or a calendar's months), and
 * `revision` the version a save must name (a stale save is refused). `trashedAt` marks a draft in the trash, which is
 * removed 30 days later.
 */
@Table('print_project')
@Index({ name: 'print_project_ownerId_updatedAt_idx', columns: ['ownerId', 'updatedAt'] })
@Index({ name: 'print_project_trashedAt_idx', columns: ['trashedAt'], where: `("trashedAt" IS NOT NULL)` })
export class PrintProjectTable {
  @PrimaryGeneratedColumn() id!: Generated<string>;
  @ForeignKeyColumn(() => UserTable, { onDelete: 'CASCADE', onUpdate: 'CASCADE', index: false }) ownerId!: string;
  @Column({ type: 'text' }) kind!: string;
  @Column({ type: 'text' }) productId!: string;
  @Column({ type: 'text' }) title!: string;
  @Column({ type: 'jsonb' }) source!: Record<string, unknown>;
  @Column({ type: 'jsonb' }) pages!: Record<string, unknown>;
  @Column({ type: 'integer', default: 1 }) revision!: Generated<number>;
  @Column({ type: 'timestamp with time zone', nullable: true }) trashedAt!: Timestamp | null;
  @Column({ type: 'timestamp with time zone', default: () => 'now()' }) createdAt!: Generated<Timestamp>;
  @Column({ type: 'timestamp with time zone', default: () => 'now()' }) updatedAt!: Generated<Timestamp>;
}

/**
 * FL-1069: a studio's price list for the Clients print store. A client pays the lab cost plus `defaultMarkup`
 * (`{ type: 'percent' | 'fixed', value }`) or an item's own markup in `markups`, rounded up by `rounding`. Items in
 * `off` (`product:size` keys) are not sold. The one list marked `isDefault` is used for new shoots.
 */
@Table('photography_price_list')
@Index({ name: 'photography_price_list_ownerId_idx', columns: ['ownerId'] })
@Index({
  name: 'photography_price_list_ownerId_default_key',
  columns: ['ownerId'],
  unique: true,
  where: `("isDefault" = true)`,
})
export class PhotographyPriceListTable {
  @PrimaryGeneratedColumn() id!: Generated<string>;
  @ForeignKeyColumn(() => UserTable, { onDelete: 'CASCADE', onUpdate: 'CASCADE', index: false }) ownerId!: string;
  @Column({ type: 'text' }) name!: string;
  @Column({ type: 'boolean', default: false }) isDefault!: Generated<boolean>;
  @Column({ type: 'jsonb' }) defaultMarkup!: { type: 'percent' | 'fixed'; value: number };
  @Column({ type: 'text', default: 'none' }) rounding!: Generated<string>;
  @Column({ type: 'jsonb', default: '[]' }) off!: Generated<string[]>;
  @Column({ type: 'jsonb', default: '{}' }) markups!: Generated<
    Record<string, { type: 'percent' | 'fixed'; value: number }>
  >;
  @Column({ type: 'text' }) currency!: string;
  @Column({ type: 'timestamp with time zone', default: () => 'now()' }) createdAt!: Generated<Timestamp>;
  @Column({ type: 'timestamp with time zone', default: () => 'now()' }) updatedAt!: Generated<Timestamp>;
}

/** Kept out of the shared `DB` interface (TS2590); queried through `Kysely<PrintTables & ...>` where used. */
export type PrintTables = {
  print_order: PrintOrderTable;
  print_project: PrintProjectTable;
  photography_price_list: PhotographyPriceListTable;
};
