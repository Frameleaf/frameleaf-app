import { Kysely, sql } from 'kysely';

/**
 * FL-790: an account can sign in with a username instead of an email address, and email is optional.
 * Usernames are unique ignoring case. Email stays unique among the accounts that have one.
 */
export async function up(db: Kysely<any>): Promise<void> {
  await sql`ALTER TABLE "user" ADD COLUMN username character varying`.execute(db);
  await sql`CREATE UNIQUE INDEX user_username_uq ON "user" (lower(username))`.execute(db);
  await sql`ALTER TABLE "user" ALTER COLUMN email DROP NOT NULL`.execute(db);
  await sql`ALTER TABLE "user" DROP CONSTRAINT user_email_uq`.execute(db);
  await sql`CREATE UNIQUE INDEX user_email_uq ON "user" (email) WHERE (email IS NOT NULL)`.execute(db);
}

export async function down(db: Kysely<any>): Promise<void> {
  await sql`DROP INDEX user_email_uq`.execute(db);
  await sql`ALTER TABLE "user" ADD CONSTRAINT user_email_uq UNIQUE (email)`.execute(db);
  await sql`ALTER TABLE "user" ALTER COLUMN email SET NOT NULL`.execute(db);
  await sql`DROP INDEX user_username_uq`.execute(db);
  await sql`ALTER TABLE "user" DROP COLUMN username`.execute(db);
}
