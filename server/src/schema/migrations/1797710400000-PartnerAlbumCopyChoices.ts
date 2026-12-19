import { Kysely, sql } from 'kysely';

/**
 * FL-2203: a partner's album copy now follows its source's icon, colour and parent album until the recipient changes
 * them. Copies made before this had none of the three, so one that has it got it from the recipient: it stays theirs.
 */
export async function up(db: Kysely<any>): Promise<void> {
  await sql`
    UPDATE public.album_origin origin
    SET "overriddenFields" = ARRAY(
      SELECT unnest(origin."overriddenFields")
      UNION SELECT 'icon' WHERE album.icon IS NOT NULL
      UNION SELECT 'color' WHERE album.color IS NOT NULL
      UNION SELECT 'parent' WHERE album."parentId" IS NOT NULL
    )
    FROM public.album album
    WHERE album.id = origin."albumId"
      AND (album.icon IS NOT NULL OR album.color IS NOT NULL OR album."parentId" IS NOT NULL)
  `.execute(db);
}

export async function down(): Promise<void> {}
