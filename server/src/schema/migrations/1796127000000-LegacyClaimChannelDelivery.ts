import { Kysely, sql } from 'kysely';

/**
 * FL-1995: when each channel last told the owner of a waiting claim. A reminder round ends (`notifiedAt`) only once
 * every channel that is on has delivered, so a failed channel is retried the next night without resending the other.
 */
export async function up(db: Kysely<any>): Promise<void> {
  await sql`ALTER TABLE "legacy_claim" ADD "appNotifiedAt" timestamp with time zone`.execute(db);
  await sql`ALTER TABLE "legacy_claim" ADD "emailNotifiedAt" timestamp with time zone`.execute(db);
}

export async function down(db: Kysely<any>): Promise<void> {
  await sql`ALTER TABLE "legacy_claim" DROP COLUMN "emailNotifiedAt"`.execute(db);
  await sql`ALTER TABLE "legacy_claim" DROP COLUMN "appNotifiedAt"`.execute(db);
}
