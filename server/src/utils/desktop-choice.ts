import { type Kysely, sql } from 'kysely';
import z from 'zod';
import type { DB } from 'src/schema/index.js';
import { MlWorkload, SystemMetadataKey } from 'src/enum.js';
import { getMlWorkloadForDesktopKey, normalizeDesktopWorkloadKey } from 'src/utils/desktop-gpu-policy.js';

/** The metadata field the choices are kept under, one entry per kind of work (`SystemMetadataRepository.setEntry`). */
export const DESKTOP_CHOICE_FIELD = 'workloads';

const desktopChoiceSchema = z.object({
  /** The one Frameleaf Desktop this kind of work runs on. */
  deviceId: z.string().optional(),
  /** Its computer was removed (or stopped working on everyone's photos), and where the work went instead. */
  returned: z.object({ name: z.string(), to: z.enum(['server', 'off']), at: z.string() }).optional(),
});
export type DesktopChoice = z.infer<typeof desktopChoiceSchema>;
export type DesktopChoices = Partial<Record<MlWorkload, DesktopChoice>>;

/** FL-2538: the kinds of work an administrator gave to one Frameleaf Desktop. Unreadable entries are ignored. */
export const readDesktopChoices = async (db: Kysely<DB>): Promise<DesktopChoices> => {
  const { rows } = await sql<{ value: unknown }>`
    SELECT value -> ${DESKTOP_CHOICE_FIELD}::text AS value FROM system_metadata
    WHERE key = ${SystemMetadataKey.DesktopWorkChoice}`.execute(db);
  const stored = (rows[0]?.value ?? {}) as Record<string, unknown>;
  const choices: DesktopChoices = {};
  for (const workload of Object.values(MlWorkload)) {
    const entry = desktopChoiceSchema.safeParse(stored[workload]);
    if (entry.success) choices[workload] = entry.data;
  }
  return choices;
};

/** The one desktop a task with this model key is meant for, or undefined when any may take it. */
export const chosenDesktop = (choices: DesktopChoices, modelKey: string): string | undefined => {
  const key = normalizeDesktopWorkloadKey(modelKey.split(':', 1)[0]);
  return key ? choices[getMlWorkloadForDesktopKey(key)]?.deviceId : undefined;
};
