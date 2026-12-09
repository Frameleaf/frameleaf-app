import { Kysely, sql } from 'kysely';

/**
 * FL-833: an owner's legacy contact (one per owner, accepted before they can claim) and the contact's claims
 * on the owner's library. A claim waits `waitDays` and is released, refused, or cancelled when the owner
 * changes or removes their contact.
 */
export async function up(db: Kysely<any>): Promise<void> {
  await sql`CREATE TABLE legacy_contact (
    "ownerId" uuid NOT NULL,
    "contactId" uuid NOT NULL,
    "waitDays" integer NOT NULL,
    "invitedAt" timestamp with time zone NOT NULL DEFAULT now(),
    "acceptedAt" timestamp with time zone,
    "lockedKeyWrap" bytea,
    "lockedKeyWrapOwnerKey" text,
    CONSTRAINT legacy_contact_pkey PRIMARY KEY ("ownerId"),
    CONSTRAINT "legacy_contact_ownerId_fkey" FOREIGN KEY ("ownerId") REFERENCES "user" (id) ON UPDATE CASCADE ON DELETE CASCADE,
    CONSTRAINT "legacy_contact_contactId_fkey" FOREIGN KEY ("contactId") REFERENCES "user" (id) ON UPDATE CASCADE ON DELETE CASCADE,
    CONSTRAINT "legacy_contact_waitDays_check" CHECK ("waitDays" = ANY (ARRAY[7, 14, 30])),
    CONSTRAINT legacy_contact_not_self_check CHECK ("ownerId" <> "contactId")
  )`.execute(db);
  await sql`CREATE INDEX "legacy_contact_contactId_idx" ON legacy_contact ("contactId")`.execute(db);

  await sql`CREATE TABLE legacy_claim (
    id uuid NOT NULL DEFAULT gen_random_uuid(),
    "ownerId" uuid NOT NULL,
    "contactId" uuid NOT NULL,
    "requestedAt" timestamp with time zone NOT NULL DEFAULT now(),
    "releaseAt" timestamp with time zone NOT NULL,
    outcome text NOT NULL DEFAULT 'waiting',
    "notifiedAt" timestamp with time zone,
    "decidedAt" timestamp with time zone,
    "partnerStartedAt" timestamp with time zone,
    "lockedKeyWrap" bytea,
    "lockedKeyWrapOwnerKey" text,
    "revokedAt" timestamp with time zone,
    CONSTRAINT legacy_claim_pkey PRIMARY KEY (id),
    CONSTRAINT "legacy_claim_ownerId_fkey" FOREIGN KEY ("ownerId") REFERENCES "user" (id) ON UPDATE CASCADE ON DELETE CASCADE,
    CONSTRAINT "legacy_claim_contactId_fkey" FOREIGN KEY ("contactId") REFERENCES "user" (id) ON UPDATE CASCADE ON DELETE CASCADE,
    CONSTRAINT legacy_claim_outcome_check CHECK (outcome = ANY (ARRAY['waiting'::text, 'refused'::text, 'released'::text, 'cancelled'::text]))
  )`.execute(db);
  await sql`CREATE INDEX "legacy_claim_ownerId_idx" ON legacy_claim ("ownerId")`.execute(db);
  await sql`CREATE INDEX "legacy_claim_contactId_idx" ON legacy_claim ("contactId")`.execute(db);
  await sql`CREATE INDEX legacy_claim_waiting_idx ON legacy_claim ("releaseAt") WHERE (outcome = 'waiting'::text)`.execute(
    db,
  );
  await sql`CREATE UNIQUE INDEX "legacy_claim_ownerId_waiting_key" ON legacy_claim ("ownerId") WHERE (outcome = 'waiting'::text)`.execute(
    db,
  );
}

export async function down(db: Kysely<any>): Promise<void> {
  await sql`DROP TABLE legacy_claim`.execute(db);
  await sql`DROP TABLE legacy_contact`.execute(db);
}
