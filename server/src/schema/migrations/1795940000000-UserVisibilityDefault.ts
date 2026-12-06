import { Kysely, sql } from 'kysely';

/**
 * FL-865: "Who people can see when sharing" starts new servers on "only people they already share
 * with". A server that already has accounts keeps what its publicUsers switch did: everyone listed,
 * or nobody when the administrator had turned it off. A choice already stored is left as it is.
 */
export async function up(db: Kysely<any>): Promise<void> {
  await sql`INSERT INTO system_metadata (key, value)
    SELECT 'system-config', '{"server":{"userVisibility":"everyone"}}'::jsonb
    WHERE EXISTS (SELECT 1 FROM "user")
    ON CONFLICT (key) DO UPDATE
      SET value = jsonb_set(
        jsonb_set(system_metadata.value, '{server}', COALESCE(system_metadata.value -> 'server', '{}'::jsonb)),
        '{server,userVisibility}',
        CASE WHEN system_metadata.value #> '{server,publicUsers}' = 'false'::jsonb
          THEN '"nobody"'::jsonb ELSE '"everyone"'::jsonb END)
      WHERE system_metadata.value #> '{server,userVisibility}' IS NULL`.execute(db);
}

export async function down(): Promise<void> {
  // the stored choice stays: it is what the server did before
}
