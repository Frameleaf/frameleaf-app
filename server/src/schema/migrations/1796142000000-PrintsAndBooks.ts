import { Kysely, sql } from 'kysely';

/**
 * FL-1065, FL-1067, FL-1069 (epic FL-754): print orders, photo book and calendar drafts, and the Clients print
 * store's price lists. Statuses, kinds and roundings are plain text, checked by the server, so new values need no
 * migration once the print partner (FL-841) is chosen.
 */
export async function up(db: Kysely<any>): Promise<void> {
  await sql`CREATE TABLE print_order (
    id uuid NOT NULL DEFAULT gen_random_uuid(),
    "ownerId" uuid NOT NULL,
    "cloudOrderId" text,
    status text NOT NULL DEFAULT 'ordered',
    fulfilment text NOT NULL DEFAULT 'preparing',
    failure text,
    items jsonb NOT NULL,
    totals jsonb NOT NULL,
    currency text NOT NULL,
    "speedId" text NOT NULL,
    address jsonb NOT NULL,
    "paymentId" text,
    payment text NOT NULL DEFAULT 'pending',
    "idempotencyKey" uuid NOT NULL,
    events jsonb NOT NULL DEFAULT '{}',
    tracking jsonb,
    problem jsonb,
    reprint jsonb,
    "submittedAt" timestamp with time zone,
    "shootId" uuid,
    client jsonb,
    "createdAt" timestamp with time zone NOT NULL DEFAULT now(),
    "updatedAt" timestamp with time zone NOT NULL DEFAULT now(),
    CONSTRAINT print_order_pkey PRIMARY KEY (id),
    CONSTRAINT "print_order_ownerId_fkey" FOREIGN KEY ("ownerId") REFERENCES "user" (id) ON UPDATE CASCADE ON DELETE CASCADE
  )`.execute(db);
  await sql`CREATE INDEX "print_order_ownerId_createdAt_idx" ON print_order ("ownerId", "createdAt")`.execute(db);
  await sql`CREATE INDEX print_order_open_idx ON print_order ("updatedAt") WHERE (status <> 'delivered'::text)`.execute(db);
  await sql`CREATE UNIQUE INDEX "print_order_ownerId_idempotencyKey_key" ON print_order ("ownerId", "idempotencyKey")`.execute(
    db,
  );

  await sql`CREATE TABLE print_project (
    id uuid NOT NULL DEFAULT gen_random_uuid(),
    "ownerId" uuid NOT NULL,
    kind text NOT NULL,
    "productId" text NOT NULL,
    title text NOT NULL,
    source jsonb NOT NULL,
    pages jsonb NOT NULL,
    revision integer NOT NULL DEFAULT 1,
    "trashedAt" timestamp with time zone,
    "createdAt" timestamp with time zone NOT NULL DEFAULT now(),
    "updatedAt" timestamp with time zone NOT NULL DEFAULT now(),
    CONSTRAINT print_project_pkey PRIMARY KEY (id),
    CONSTRAINT "print_project_ownerId_fkey" FOREIGN KEY ("ownerId") REFERENCES "user" (id) ON UPDATE CASCADE ON DELETE CASCADE
  )`.execute(db);
  await sql`CREATE INDEX "print_project_ownerId_updatedAt_idx" ON print_project ("ownerId", "updatedAt")`.execute(db);
  await sql`CREATE INDEX "print_project_trashedAt_idx" ON print_project ("trashedAt") WHERE ("trashedAt" IS NOT NULL)`.execute(
    db,
  );

  await sql`CREATE TABLE photography_price_list (
    id uuid NOT NULL DEFAULT gen_random_uuid(),
    "ownerId" uuid NOT NULL,
    name text NOT NULL,
    "isDefault" boolean NOT NULL DEFAULT false,
    "defaultMarkup" jsonb NOT NULL,
    rounding text NOT NULL DEFAULT 'none',
    "off" jsonb NOT NULL DEFAULT '[]',
    markups jsonb NOT NULL DEFAULT '{}',
    currency text NOT NULL,
    "createdAt" timestamp with time zone NOT NULL DEFAULT now(),
    "updatedAt" timestamp with time zone NOT NULL DEFAULT now(),
    CONSTRAINT photography_price_list_pkey PRIMARY KEY (id),
    CONSTRAINT "photography_price_list_ownerId_fkey" FOREIGN KEY ("ownerId") REFERENCES "user" (id) ON UPDATE CASCADE ON DELETE CASCADE
  )`.execute(db);
  await sql`CREATE INDEX "photography_price_list_ownerId_idx" ON photography_price_list ("ownerId")`.execute(db);
  await sql`CREATE UNIQUE INDEX "photography_price_list_ownerId_default_key" ON photography_price_list ("ownerId") WHERE ("isDefault" = true)`.execute(
    db,
  );
}

export async function down(db: Kysely<any>): Promise<void> {
  await sql`DROP TABLE photography_price_list`.execute(db);
  await sql`DROP TABLE print_project`.execute(db);
  await sql`DROP TABLE print_order`.execute(db);
}
