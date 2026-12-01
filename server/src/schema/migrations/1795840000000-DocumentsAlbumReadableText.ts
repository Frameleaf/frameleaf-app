import { Kysely, sql } from 'kysely';

/**
 * FL-1878: text reading kept "lines" with no letter or digit (a hand or a box read as a hyphen), and
 * the Documents album took any photo with a word in it. Removes those lines, then takes out of
 * Documents every photo whose text was read and is not a page of it (6 lines, 60 characters; the
 * rule in `looksLikeDocument`). Photos whose text was never read are left alone.
 */
export async function up(db: Kysely<any>): Promise<void> {
  // ASCII marks only, whatever the collation: a line in any script is never matched.
  await sql`DELETE FROM "asset_ocr" WHERE "text" ~ '^[[:punct:][:space:]]*$'`.execute(db);
  await sql`
    DELETE FROM "smart_album_asset" AS member
    USING "smart_album" AS album, "asset_job_status" AS status
    WHERE album."id" = member."smartAlbumId"
      AND album."kind" = 'documents'
      AND status."assetId" = member."assetId"
      AND status."ocrAt" IS NOT NULL
      AND NOT EXISTS (
        SELECT 1
        FROM "asset_ocr" AS line
        WHERE line."assetId" = member."assetId" AND line."isVisible"
        HAVING count(*) >= 6 AND sum(length(regexp_replace(line."text", '\\s', '', 'g'))) >= 60
      )
  `.execute(db);
}

/** Nothing to restore: the removed lines were not text, and a re-evaluation refills the album. */
export async function down(): Promise<void> {}
