import { Kysely, sql } from 'kysely';

/** FL-915: view and download totals of a shared link. They go with the link when it is deleted. */
export async function up(db: Kysely<any>): Promise<void> {
  await sql`CREATE TABLE "shared_link_activity" (
    "sharedLinkId" uuid NOT NULL,
    "viewCount" integer NOT NULL DEFAULT 0,
    "downloadCount" integer NOT NULL DEFAULT 0,
    "lastViewedAt" timestamp with time zone,
    "lastDownloadedAt" timestamp with time zone,
    CONSTRAINT "shared_link_activity_sharedLinkId_fkey" FOREIGN KEY ("sharedLinkId") REFERENCES "shared_link" ("id") ON UPDATE CASCADE ON DELETE CASCADE,
    CONSTRAINT "shared_link_activity_pkey" PRIMARY KEY ("sharedLinkId")
  )`.execute(db);
}

export async function down(db: Kysely<any>): Promise<void> {
  await sql`DROP TABLE "shared_link_activity"`.execute(db);
}
