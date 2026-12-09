import { Kysely, sql } from 'kysely';

/**
 * FL-814: child and guest accounts. A child has guardians, who receive the child's photos as partners. A guest's
 * access ends on a date; their library stays.
 */
export async function up(db: Kysely<any>): Promise<void> {
  await sql`ALTER TABLE "user" ADD COLUMN "accountKind" text NOT NULL DEFAULT 'standard'`.execute(db);
  await sql`ALTER TABLE "user" ADD COLUMN "accessEndsAt" timestamp with time zone`.execute(db);
  await sql`ALTER TABLE "user" ADD CONSTRAINT "user_accountKind_check" CHECK ("accountKind" IN ('standard', 'child', 'guest'))`.execute(
    db,
  );
  await sql`CREATE TABLE user_guardian (
    "childId" uuid NOT NULL,
    "guardianId" uuid NOT NULL,
    "createdAt" timestamp with time zone NOT NULL DEFAULT now(),
    CONSTRAINT user_guardian_pkey PRIMARY KEY ("childId", "guardianId"),
    CONSTRAINT "user_guardian_childId_fkey" FOREIGN KEY ("childId") REFERENCES "user" (id) ON UPDATE CASCADE ON DELETE CASCADE,
    CONSTRAINT "user_guardian_guardianId_fkey" FOREIGN KEY ("guardianId") REFERENCES "user" (id) ON UPDATE CASCADE ON DELETE CASCADE,
    CONSTRAINT user_guardian_check CHECK ("childId" <> "guardianId")
  )`.execute(db);
  await sql`CREATE INDEX "user_guardian_guardianId_idx" ON user_guardian ("guardianId")`.execute(db);
}

export async function down(db: Kysely<any>): Promise<void> {
  await sql`DROP TABLE user_guardian`.execute(db);
  await sql`ALTER TABLE "user" DROP CONSTRAINT "user_accountKind_check"`.execute(db);
  await sql`ALTER TABLE "user" DROP COLUMN "accessEndsAt"`.execute(db);
  await sql`ALTER TABLE "user" DROP COLUMN "accountKind"`.execute(db);
}
