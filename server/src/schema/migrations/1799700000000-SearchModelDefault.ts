import { Kysely, sql } from 'kysely';

/**
 * FL-2376: new servers start on the multilingual SigLIP 2 search model. A server that already has
 * accounts keeps the model it runs, because a different search model means reading the whole library
 * again: the old default is written down for it. A model already stored is left as it is.
 */
export async function up(db: Kysely<any>): Promise<void> {
  await sql`INSERT INTO system_metadata (key, value)
    SELECT 'system-config', '{"machineLearning":{"clip":{"modelName":"ViT-B-16-SigLIP-384__webli"}}}'::jsonb
    WHERE EXISTS (SELECT 1 FROM "user")
    ON CONFLICT (key) DO UPDATE
      SET value = jsonb_set(
        jsonb_set(
          jsonb_set(
            system_metadata.value,
            '{machineLearning}',
            COALESCE(system_metadata.value -> 'machineLearning', '{}'::jsonb)),
          '{machineLearning,clip}',
          COALESCE(system_metadata.value #> '{machineLearning,clip}', '{}'::jsonb)),
        '{machineLearning,clip,modelName}',
        '"ViT-B-16-SigLIP-384__webli"'::jsonb)
      WHERE system_metadata.value #> '{machineLearning,clip,modelName}' IS NULL`.execute(db);
}

export async function down(): Promise<void> {
  // the stored model stays: it is what the server ran before
}
