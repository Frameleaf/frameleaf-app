import { Kysely, sql } from 'kysely';

/**
 * FL-829: memories from shared spaces. Each member of a space has their own switch for whether its items may
 * appear in their memories (on by default), and a memory made from a space names it. Deleting the space deletes
 * the memories made from it.
 */
export async function up(db: Kysely<any>): Promise<void> {
  await sql`ALTER TABLE "album_user" ADD COLUMN "includeInMemories" boolean NOT NULL DEFAULT true`.execute(db);
  await sql`ALTER TABLE "memory" ADD COLUMN "sourceSpaceId" uuid`.execute(db);
  await sql`ALTER TABLE "memory" ADD CONSTRAINT "memory_sourceSpaceId_fkey" FOREIGN KEY ("sourceSpaceId") REFERENCES "album" ("id") ON UPDATE CASCADE ON DELETE CASCADE`.execute(
    db,
  );
  await sql`CREATE INDEX "memory_sourceSpaceId_idx" ON "memory" ("sourceSpaceId")`.execute(db);
}

export async function down(db: Kysely<any>): Promise<void> {
  await sql`DROP INDEX "memory_sourceSpaceId_idx"`.execute(db);
  await sql`ALTER TABLE "memory" DROP CONSTRAINT "memory_sourceSpaceId_fkey"`.execute(db);
  await sql`ALTER TABLE "memory" DROP COLUMN "sourceSpaceId"`.execute(db);
  await sql`ALTER TABLE "album_user" DROP COLUMN "includeInMemories"`.execute(db);
}
