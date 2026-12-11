import { Kysely, sql } from 'kysely';

/**
 * FL-858: the household's paired photo frames. A row is first a pairing: a frame asked for it (no owner,
 * the hashes of its code and poll id) or an adult made a code in Settings (an owner and the code's hash).
 * The code entered on the other side pairs it, and the frame gets a token whose hash is kept here.
 */
export async function up(db: Kysely<any>): Promise<void> {
  await sql`CREATE TABLE frame_device (
    id uuid NOT NULL DEFAULT gen_random_uuid(),
    "ownerId" uuid,
    name text NOT NULL DEFAULT '',
    "tokenHash" bytea,
    kind text NOT NULL DEFAULT '',
    sources jsonb NOT NULL DEFAULT '{}',
    "createdAt" timestamp with time zone NOT NULL DEFAULT now(),
    "pairedAt" timestamp with time zone,
    "lastSeenAt" timestamp with time zone,
    "revokedAt" timestamp with time zone,
    "pairCodeHash" bytea,
    "pairPollHash" bytea,
    "pairExpiresAt" timestamp with time zone,
    CONSTRAINT frame_device_pkey PRIMARY KEY (id),
    CONSTRAINT "frame_device_ownerId_fkey" FOREIGN KEY ("ownerId") REFERENCES "user" (id) ON UPDATE CASCADE ON DELETE CASCADE,
    CONSTRAINT "frame_device_tokenHash_check" CHECK (octet_length("tokenHash") = 32)
  )`.execute(db);
  await sql`CREATE INDEX "frame_device_ownerId_idx" ON frame_device ("ownerId")`.execute(db);
  await sql`CREATE UNIQUE INDEX "frame_device_tokenHash_key" ON frame_device ("tokenHash")`.execute(db);
  await sql`CREATE UNIQUE INDEX "frame_device_pairCodeHash_key" ON frame_device ("pairCodeHash")`.execute(db);
  await sql`CREATE UNIQUE INDEX "frame_device_pairPollHash_key" ON frame_device ("pairPollHash")`.execute(db);
}

export async function down(db: Kysely<any>): Promise<void> {
  await sql`DROP TABLE frame_device`.execute(db);
}
