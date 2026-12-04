import { Kysely, sql } from 'kysely';

/**
 * FL-1901: the words of a saved Creators video's captions, windowed like a spoken-words transcript so Library
 * search finds them. Kept apart from speech_window, which the speech model's pass replaces per video.
 */
export async function up(db: Kysely<any>): Promise<void> {
  await sql`CREATE TABLE caption_window (
    "sourceId" uuid NOT NULL,
    sequence integer NOT NULL,
    vector tsvector NOT NULL,
    tokens text[] NOT NULL,
    words jsonb NOT NULL,
    CONSTRAINT caption_window_pkey PRIMARY KEY ("sourceId", sequence),
    CONSTRAINT "caption_window_sourceId_fkey" FOREIGN KEY ("sourceId") REFERENCES asset_source (id) ON UPDATE NO ACTION ON DELETE CASCADE
  )`.execute(db);
  await sql`CREATE INDEX "IDX_caption_window_vector" ON caption_window USING gin (vector)`.execute(db);
}

export async function down(db: Kysely<any>): Promise<void> {
  await sql`DROP TABLE caption_window`.execute(db);
}
