import { Kysely, sql } from 'kysely';
import { createHash } from 'node:crypto';

const LEGACY_CORE_PLUGIN_NAME = 'immich-plugin-core';
const CANONICAL_CORE_PLUGIN_NAME = 'frameleaf-plugin-core';
const LEGACY_REF_PATTERN = new RegExp(`"${LEGACY_CORE_PLUGIN_NAME}(@[^"#]+)?#`, 'g');
const CANONICAL_REF_PATTERN = new RegExp(`"${CANONICAL_CORE_PLUGIN_NAME}(@[^"#]+)?#`, 'g');

const computeWorkflowDefinitionHash = (definition: unknown): string =>
  createHash('sha256')
    .update(
      JSON.stringify(definition, (_key, value: unknown) => {
        if (!value || typeof value !== 'object' || Array.isArray(value)) {
          return value;
        }
        const learned = 'albumName' in value && Boolean(value.albumName) && 'albumIds' in value;
        return Object.fromEntries(
          Object.entries(learned ? { ...value, albumIds: [] } : value).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
        );
      }),
    )
    .digest('hex');

const rewritePluginJson = (
  value: unknown,
  pattern: RegExp,
  replacementPrefix: string,
): { changed: boolean; next: unknown } => {
  const serialized = JSON.stringify(value);
  const replaced = serialized.replace(pattern, (_match, version?: string) => `"${replacementPrefix}${version ?? ''}#`);
  if (replaced === serialized) {
    return { changed: false, next: value };
  }
  return { changed: true, next: JSON.parse(replaced) };
};

/**
 * Gives a workflow's jobs the hash of its renamed definition, or the job is skipped as if the workflow had been edited.
 * That includes a failed job the owner retries later and the payload parked behind a running one ("latestPending");
 * only finished and cancelled jobs with nothing parked never run again.
 */
const rehashJobs = async (
  db: Kysely<any>,
  key: 'workflowId' | 'batchId',
  id: string,
  oldHash: string,
  newHash: string,
): Promise<void> => {
  await sql`
    UPDATE job
    SET
      data = CASE
        WHEN data->>'definitionSha256' = ${oldHash}
          THEN jsonb_set(data, '{definitionSha256}', to_jsonb(${newHash}::text), false)
        ELSE data
      END,
      "latestPending" = CASE
        WHEN "latestPending"->'data'->>'definitionSha256' = ${oldHash}
          THEN jsonb_set("latestPending", '{data,definitionSha256}', to_jsonb(${newHash}::text), false)
        ELSE "latestPending"
      END
    WHERE (state NOT IN ('completed', 'cancelled') OR "latestPending" IS NOT NULL)
      AND data->>${key}::text = ${id}
      AND (data->>'definitionSha256' = ${oldHash} OR "latestPending"->'data'->>'definitionSha256' = ${oldHash})
  `.execute(db);
};

const syncWorkflowDefinitionsAndHashes = async (
  db: Kysely<any>,
  pattern: RegExp,
  replacementPrefix: string,
): Promise<void> => {
  const definitions = await sql<{ workflowId: string; definition: unknown }>`
    SELECT "workflowId", definition FROM workflow_definition
  `.execute(db);

  for (const row of definitions.rows) {
    const oldHash = computeWorkflowDefinitionHash(row.definition);
    const rewritten = rewritePluginJson(row.definition, pattern, replacementPrefix);
    if (!rewritten.changed) {
      continue;
    }
    const newHash = computeWorkflowDefinitionHash(rewritten.next);
    const nextJson = JSON.stringify(rewritten.next);

    await sql`
      UPDATE workflow_definition
      SET definition = ${nextJson}::jsonb, "updatedAt" = now()
      WHERE "workflowId" = ${row.workflowId}::uuid
    `.execute(db);

    // workflow_schedule hashes only the schedule, which names no plugin, so it needs no change.
    await rehashJobs(db, 'workflowId', row.workflowId, oldHash, newHash);
  }

  const batches = await sql<{ id: string; definition: unknown; definitionSha256: string }>`
    SELECT id, definition, "definitionSha256" FROM workflow_batch
  `.execute(db);

  for (const batch of batches.rows) {
    const oldHash = batch.definitionSha256;
    const rewritten = rewritePluginJson(batch.definition, pattern, replacementPrefix);
    if (!rewritten.changed) {
      continue;
    }
    const newHash = computeWorkflowDefinitionHash(rewritten.next);
    const nextJson = JSON.stringify(rewritten.next);

    await sql`
      UPDATE workflow_batch
      SET definition = ${nextJson}::jsonb, "definitionSha256" = ${newHash}
      WHERE id = ${batch.id}::uuid
    `.execute(db);

    await rehashJobs(db, 'batchId', batch.id, oldHash, newHash);
  }
};

/**
 * Migrates persisted built-in core plugin registry entries, template references,
 * workflow definitions, and active workflow definition hashes to `frameleaf-plugin-core`.
 */
export async function up(db: Kysely<any>): Promise<void> {
  const existingPlugins = await sql<{ id: string; name: string }>`
    SELECT id, name FROM plugin WHERE name IN (${LEGACY_CORE_PLUGIN_NAME}, ${CANONICAL_CORE_PLUGIN_NAME})
  `.execute(db);

  const legacyPlugin = existingPlugins.rows.find((row) => row.name === LEGACY_CORE_PLUGIN_NAME);
  const canonicalPlugin = existingPlugins.rows.find((row) => row.name === CANONICAL_CORE_PLUGIN_NAME);

  if (legacyPlugin && canonicalPlugin) {
    // Repoint any workflow steps referencing superseded legacy plugin methods before deduplicating.
    await sql`
      UPDATE workflow_step ws
      SET "pluginMethodId" = canon_m.id
      FROM plugin_method legacy_m
      JOIN plugin_method canon_m
        ON canon_m."pluginId" = ${canonicalPlugin.id}::uuid
        AND canon_m.name = legacy_m.name
      WHERE ws."pluginMethodId" = legacy_m.id
        AND legacy_m."pluginId" = ${legacyPlugin.id}::uuid
    `.execute(db);

    // Reassign non-conflicting methods to the canonical plugin row and drop the superseded legacy row.
    await sql`
      DELETE FROM plugin_method legacy_m
      WHERE legacy_m."pluginId" = ${legacyPlugin.id}::uuid
        AND EXISTS (
          SELECT 1 FROM plugin_method canon_m
          WHERE canon_m."pluginId" = ${canonicalPlugin.id}::uuid
            AND canon_m.name = legacy_m.name
        )
    `.execute(db);

    await sql`
      UPDATE plugin_method
      SET "pluginId" = ${canonicalPlugin.id}::uuid
      WHERE "pluginId" = ${legacyPlugin.id}::uuid
    `.execute(db);

    await sql`DELETE FROM plugin WHERE id = ${legacyPlugin.id}::uuid`.execute(db);
  } else if (legacyPlugin) {
    await sql`
      UPDATE plugin
      SET
        name = ${CANONICAL_CORE_PLUGIN_NAME},
        templates = regexp_replace(
          templates::text,
          ${`"${LEGACY_CORE_PLUGIN_NAME}(@[^"#]+)?#`},
          ${String.raw`"${CANONICAL_CORE_PLUGIN_NAME}\1#`},
          'g'
        )::jsonb,
        "updatedAt" = now()
      WHERE id = ${legacyPlugin.id}::uuid
    `.execute(db);
  }

  await syncWorkflowDefinitionsAndHashes(db, LEGACY_REF_PATTERN, CANONICAL_CORE_PLUGIN_NAME);
}

export async function down(db: Kysely<any>): Promise<void> {
  await sql`
    UPDATE plugin
    SET
      name = ${LEGACY_CORE_PLUGIN_NAME},
      templates = regexp_replace(
        templates::text,
        ${`"${CANONICAL_CORE_PLUGIN_NAME}(@[^"#]+)?#`},
        ${String.raw`"${LEGACY_CORE_PLUGIN_NAME}\1#`},
        'g'
      )::jsonb,
      "updatedAt" = now()
    WHERE name = ${CANONICAL_CORE_PLUGIN_NAME}
      AND NOT EXISTS (
        SELECT 1 FROM plugin existing WHERE existing.name = ${LEGACY_CORE_PLUGIN_NAME}
      )
  `.execute(db);

  await syncWorkflowDefinitionsAndHashes(db, CANONICAL_REF_PATTERN, LEGACY_CORE_PLUGIN_NAME);
}
