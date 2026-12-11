import { Kysely, sql } from 'kysely';

/**
 * FL-876: account requests from the sign-in page. Nothing is made until an administrator approves; one
 * waiting request per email address.
 */
export async function up(db: Kysely<any>): Promise<void> {
  await sql`CREATE TABLE account_request (
    id uuid NOT NULL DEFAULT gen_random_uuid(),
    name text NOT NULL,
    email text NOT NULL,
    message text,
    "createdAt" timestamp with time zone NOT NULL DEFAULT now(),
    "decidedAt" timestamp with time zone,
    "decidedById" uuid,
    outcome text,
    CONSTRAINT account_request_pkey PRIMARY KEY (id),
    CONSTRAINT "account_request_decidedById_fkey" FOREIGN KEY ("decidedById") REFERENCES "user" (id) ON UPDATE CASCADE ON DELETE SET NULL,
    CONSTRAINT account_request_outcome_check CHECK (outcome = ANY (ARRAY['approved'::text, 'declined'::text]))
  )`.execute(db);
  await sql`CREATE UNIQUE INDEX account_request_email_waiting_key ON account_request (email) WHERE ("decidedAt" IS NULL)`.execute(
    db,
  );
  await sql`CREATE INDEX account_request_waiting_idx ON account_request ("createdAt") WHERE ("decidedAt" IS NULL)`.execute(
    db,
  );
}

export async function down(db: Kysely<any>): Promise<void> {
  await sql`DROP TABLE account_request`.execute(db);
}
