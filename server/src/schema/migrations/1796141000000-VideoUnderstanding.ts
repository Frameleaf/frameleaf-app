import { Kysely, sql } from 'kysely';

/**
 * FL-1022 / FL-1044: video understanding.
 * - `video_understanding`: how far each video has been read, and from which original.
 * - `video_chapter`: scene chapters of videos of two minutes or more, with Frameleaf's title and caption and the
 *   owner's rename.
 * - `video_face`: faces found in sampled frames, the person each matched and the cluster of unknown ones.
 */
export async function up(db: Kysely<any>): Promise<void> {
  await sql`CREATE TABLE video_understanding (
    "assetId" uuid NOT NULL,
    state text NOT NULL DEFAULT 'waiting',
    progress double precision NOT NULL DEFAULT 0,
    "readUpToMs" integer,
    "durationMs" integer,
    "sourceFingerprint" text,
    version text,
    "failureReason" text,
    "readAt" timestamp with time zone,
    "updatedAt" timestamp with time zone NOT NULL DEFAULT now(),
    CONSTRAINT video_understanding_pkey PRIMARY KEY ("assetId"),
    CONSTRAINT "video_understanding_assetId_fkey" FOREIGN KEY ("assetId") REFERENCES asset (id) ON UPDATE CASCADE ON DELETE CASCADE,
    CONSTRAINT video_understanding_state_check CHECK (state = ANY (ARRAY['waiting'::text, 'reading'::text, 'ready'::text, 'short'::text, 'failed'::text]))
  )`.execute(db);
  await sql`CREATE INDEX video_understanding_state_idx ON video_understanding USING btree (state)`.execute(db);

  await sql`CREATE TABLE video_chapter (
    id uuid NOT NULL DEFAULT immich_uuid_v7(),
    "assetId" uuid NOT NULL,
    "startMs" integer NOT NULL,
    "endMs" integer NOT NULL,
    "frameMs" integer NOT NULL,
    "generatedTitle" text NOT NULL,
    title text,
    caption text,
    provenance jsonb,
    "createdAt" timestamp with time zone NOT NULL DEFAULT now(),
    CONSTRAINT video_chapter_pkey PRIMARY KEY (id),
    CONSTRAINT "video_chapter_assetId_fkey" FOREIGN KEY ("assetId") REFERENCES asset (id) ON UPDATE CASCADE ON DELETE CASCADE
  )`.execute(db);
  await sql`CREATE INDEX "video_chapter_assetId_startMs_idx" ON video_chapter USING btree ("assetId", "startMs")`.execute(
    db,
  );

  await sql`CREATE TABLE video_face (
    id uuid NOT NULL DEFAULT immich_uuid_v7(),
    "assetId" uuid NOT NULL,
    "timestampMs" integer NOT NULL,
    "boundingBoxX1" integer NOT NULL,
    "boundingBoxY1" integer NOT NULL,
    "boundingBoxX2" integer NOT NULL,
    "boundingBoxY2" integer NOT NULL,
    "imageWidth" integer NOT NULL,
    "imageHeight" integer NOT NULL,
    embedding vector(512) NOT NULL,
    "personGroupId" uuid,
    "clusterKey" text,
    "matchedAt" timestamp with time zone,
    CONSTRAINT video_face_pkey PRIMARY KEY (id),
    CONSTRAINT "video_face_assetId_fkey" FOREIGN KEY ("assetId") REFERENCES asset (id) ON UPDATE CASCADE ON DELETE CASCADE,
    CONSTRAINT "video_face_personGroupId_fkey" FOREIGN KEY ("personGroupId") REFERENCES person_group (id) ON UPDATE CASCADE ON DELETE SET NULL
  )`.execute(db);
  await sql`CREATE INDEX "video_face_assetId_timestampMs_idx" ON video_face USING btree ("assetId", "timestampMs")`.execute(
    db,
  );
  await sql`CREATE INDEX "video_face_personGroupId_assetId_idx" ON video_face USING btree ("personGroupId", "assetId")`.execute(
    db,
  );
}

export async function down(db: Kysely<any>): Promise<void> {
  await sql`DROP TABLE video_face`.execute(db);
  await sql`DROP TABLE video_chapter`.execute(db);
  await sql`DROP TABLE video_understanding`.execute(db);
}
