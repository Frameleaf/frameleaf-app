import { Kysely, sql } from 'kysely';

/**
 * FL-1880: pet recognition per animal. One identity embedding for each animal the detector placed, on the
 * replaceable side: it goes with its `pet_detection` row whenever recognition reads the photo again.
 */
export async function up(db: Kysely<any>): Promise<void> {
  await sql`CREATE TABLE pet_detection_embedding (
    "detectionId" uuid NOT NULL,
    embedding real[] NOT NULL,
    CONSTRAINT pet_detection_embedding_pkey PRIMARY KEY ("detectionId"),
    CONSTRAINT "pet_detection_embedding_detectionId_fkey" FOREIGN KEY ("detectionId") REFERENCES pet_detection (id) ON UPDATE NO ACTION ON DELETE CASCADE
  )`.execute(db);
}

/** Drops the embeddings; the next recognition run makes them again. */
export async function down(db: Kysely<any>): Promise<void> {
  await sql`DROP TABLE pet_detection_embedding`.execute(db);
}
