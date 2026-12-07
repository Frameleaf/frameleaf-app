import { Kysely, sql } from 'kysely';

/**
 * Tidy up's Screenshots kind leaves photos with people alone (owner, 2026-12-07): camera-less PNGs such as
 * AI-generated and advertising images were suggested by the thousand. Saved Screenshots rules get the
 * no-people filter, and the suggestions still waiting on a photo with a face are dropped. The owner's own
 * decisions (accepted, rejected) and anything already archived stay as they are.
 */
export async function up(db: Kysely<any>): Promise<void> {
  await sql`UPDATE "classification_rule"
    SET "filter" = coalesce("filter", '{}'::jsonb) || '{"hasPeople":{"eq":false}}'::jsonb
    WHERE "careKind" = 'screenshots'`.execute(db);
  await sql`DELETE FROM "classification_match" m
    USING "classification_rule" r
    WHERE m."ruleId" = r.id
      AND r."careKind" = 'screenshots'
      AND m.decision = 'suggested'
      AND EXISTS (
        SELECT 1 FROM "asset_face" f
        WHERE f."assetId" = m."assetId" AND f."deletedAt" IS NULL AND f."isVisible" = true
      )`.execute(db);
}

export async function down(db: Kysely<any>): Promise<void> {
  await sql`UPDATE "classification_rule" SET "filter" = "filter" - 'hasPeople' WHERE "careKind" = 'screenshots'`.execute(
    db,
  );
}
