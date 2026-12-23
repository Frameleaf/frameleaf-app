import { Kysely, sql } from 'kysely';

/** FL-2385: what a merge moved, so it can be undone, and the resets that undo merges or sort a person's faces again. */
export async function up(db: Kysely<any>): Promise<void> {
  await sql`ALTER TABLE public.face_correction ADD COLUMN "mergeDetails" jsonb, ADD COLUMN "mergedCount" integer`.execute(db);
  await sql`ALTER TABLE public.person_profile ADD COLUMN "mergeCheckedCount" integer`.execute(db);
  await sql`
    CREATE TABLE public.person_reset (
      id uuid NOT NULL DEFAULT uuidv7(),
      "ownerId" uuid NOT NULL,
      "personId" uuid NOT NULL,
      mode text NOT NULL,
      status text NOT NULL DEFAULT 'running',
      total integer NOT NULL,
      done integer NOT NULL DEFAULT 0,
      skipped integer NOT NULL DEFAULT 0,
      items jsonb NOT NULL,
      "createdAt" timestamp with time zone NOT NULL DEFAULT now(),
      "finishedAt" timestamp with time zone,
      CONSTRAINT person_reset_pkey PRIMARY KEY (id),
      CONSTRAINT "person_reset_ownerId_fkey" FOREIGN KEY ("ownerId") REFERENCES public."user" (id) ON UPDATE CASCADE ON DELETE CASCADE,
      CONSTRAINT person_reset_mode_check CHECK (mode = ANY (ARRAY['merges'::text, 'faces'::text])),
      CONSTRAINT person_reset_status_check CHECK (status = ANY (ARRAY['running'::text, 'done'::text, 'failed'::text, 'undoing'::text, 'undone'::text]))
    )
  `.execute(db);
  await sql`CREATE INDEX "person_reset_ownerId_createdAt_idx" ON public.person_reset ("ownerId", "createdAt")`.execute(db);
}

export async function down(db: Kysely<any>): Promise<void> {
  await sql`DROP TABLE public.person_reset`.execute(db);
  await sql`ALTER TABLE public.person_profile DROP COLUMN "mergeCheckedCount"`.execute(db);
  await sql`ALTER TABLE public.face_correction DROP COLUMN "mergeDetails", DROP COLUMN "mergedCount"`.execute(db);
}
