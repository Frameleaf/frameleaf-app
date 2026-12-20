import { Kysely, sql } from 'kysely';

const LEGACY_CORE_PLUGIN_NAME = 'immich-plugin-core';
const CANONICAL_CORE_PLUGIN_NAME = 'frameleaf-plugin-core';

/**
 * Migrates persisted built-in core plugin registry entries, template references,
 * and workflow definition method identifiers to `frameleaf-plugin-core`.
 */
export async function up(db: Kysely<any>): Promise<void> {
  await sql`
    UPDATE plugin
    SET
      name = ${CANONICAL_CORE_PLUGIN_NAME},
      templates = replace(templates::text, ${`"${LEGACY_CORE_PLUGIN_NAME}#`}, ${`"${CANONICAL_CORE_PLUGIN_NAME}#`})::jsonb,
      "updatedAt" = now()
    WHERE name = ${LEGACY_CORE_PLUGIN_NAME}
      AND NOT EXISTS (
        SELECT 1 FROM plugin existing WHERE existing.name = ${CANONICAL_CORE_PLUGIN_NAME}
      )
  `.execute(db);

  await sql`
    UPDATE workflow_definition
    SET
      definition = replace(definition::text, ${`"${LEGACY_CORE_PLUGIN_NAME}#`}, ${`"${CANONICAL_CORE_PLUGIN_NAME}#`})::jsonb,
      "updatedAt" = now()
    WHERE definition::text LIKE ${`%"${LEGACY_CORE_PLUGIN_NAME}#%`}
  `.execute(db);
}

export async function down(): Promise<void> {
  // Forward-only identifier normalization migration.
}
