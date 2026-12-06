import { Kysely, sql } from 'kysely';

/**
 * FL-934: folders an owner leaves out of face recognition. Each prefix is an absolute folder path ending in `/`,
 * matched against the start of the folder the Folders page shows each of that owner's photos in.
 */
export async function up(db: Kysely<any>): Promise<void> {
  await sql`CREATE TABLE face_folder_exclusion (
    id uuid NOT NULL DEFAULT gen_random_uuid(),
    "ownerId" uuid NOT NULL,
    "pathPrefix" text NOT NULL,
    "createdAt" timestamp with time zone NOT NULL DEFAULT now(),
    CONSTRAINT face_folder_exclusion_pkey PRIMARY KEY (id),
    CONSTRAINT "face_folder_exclusion_ownerId_fkey" FOREIGN KEY ("ownerId") REFERENCES "user" (id) ON UPDATE CASCADE ON DELETE CASCADE,
    CONSTRAINT "face_folder_exclusion_ownerId_pathPrefix_key" UNIQUE ("ownerId", "pathPrefix"),
    CONSTRAINT "face_folder_exclusion_pathPrefix_check" CHECK ("pathPrefix" LIKE '/_%/')
  )`.execute(db);
}

export async function down(db: Kysely<any>): Promise<void> {
  await sql`DROP TABLE face_folder_exclusion`.execute(db);
}
