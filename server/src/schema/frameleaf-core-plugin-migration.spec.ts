import { readFile } from 'node:fs/promises';
import { down, up } from 'src/schema/migrations/1797800100000-FrameleafCorePluginId.js';

type ExecutedQuery = { sql: string; parameters: unknown[] };

const createFakeDb = (resolver: (sql: string, parameters: unknown[]) => unknown[]) => {
  const executed: ExecutedQuery[] = [];
  const fakeDb = {
    getExecutor: () => ({
      transformQuery: (node: unknown) => node,
      compileQuery: (node: { sqlFragments?: string[]; parameters?: Array<unknown> }) => ({
        sql: (node.sqlFragments ?? []).join('?'),
        parameters: (node.parameters ?? []).map((param) =>
          param && typeof param === 'object' && 'value' in param ? (param as { value: unknown }).value : param,
        ),
      }),
      executeQuery: (compiled: { sql: string; parameters: unknown[] }) => {
        const normalizedSql = compiled.sql.replaceAll(/\s+/g, ' ').trim();
        executed.push({ sql: normalizedSql, parameters: compiled.parameters });
        return Promise.resolve({ rows: resolver(normalizedSql, compiled.parameters) });
      },
    }),
  };
  return { fakeDb, executed };
};

describe('Frameleaf core plugin identifier migration', () => {
  it('registers 1797800100000-FrameleafCorePluginId in ORDER and migrates plugin, definitions, batches, and hashes', async () => {
    const order = (await readFile(new URL('migrations/ORDER', import.meta.url), 'utf8')).trim().split('\n');
    expect(order.at(-1)).toBe('1797800100000-FrameleafCorePluginId');

    const { fakeDb, executed } = createFakeDb((sql) => {
      if (sql.startsWith('SELECT id, name FROM plugin')) {
        return [{ id: '11111111-1111-1111-1111-111111111111', name: 'immich-plugin-core' }];
      }
      if (sql.startsWith('SELECT "workflowId", definition FROM workflow_definition')) {
        return [
          {
            workflowId: '22222222-2222-2222-2222-222222222222',
            definition: {
              version: 2,
              trigger: 'AssetUpload',
              steps: [{ id: 's1', method: 'immich-plugin-core@1.2.0#add-to-album', config: null, enabled: true }],
            },
          },
        ];
      }
      if (sql.startsWith('SELECT id, definition, "definitionSha256" FROM workflow_batch')) {
        return [
          {
            id: '33333333-3333-3333-3333-333333333333',
            definitionSha256: 'old-batch-hash',
            definition: {
              version: 2,
              trigger: 'AssetUpload',
              steps: [{ id: 's1', method: 'immich-plugin-core#add-to-album', config: null, enabled: true }],
            },
          },
        ];
      }
      return [];
    });

    await up(fakeDb as never);

    expect(executed.some((entry) => entry.sql.includes('UPDATE plugin SET name = ?'))).toBe(true);
    const defUpdate = executed.find((entry) => entry.sql.includes('UPDATE workflow_definition SET definition = ?'));
    expect(defUpdate).toBeDefined();
    expect(defUpdate?.sql).toContain('WHERE "workflowId" = ?::uuid');
    expect(defUpdate?.parameters[0]).toContain('frameleaf-plugin-core@1.2.0#add-to-album');

    const batchUpdate = executed.find((entry) => entry.sql.includes('UPDATE workflow_batch SET definition = ?'));
    expect(batchUpdate?.parameters[0]).toContain('frameleaf-plugin-core#add-to-album');
    // jobs that can still run are re-hashed whatever their state, with the payload parked behind a running one
    const jobUpdates = executed.filter((entry) => entry.sql.startsWith('UPDATE job SET data = CASE'));
    expect(jobUpdates).toHaveLength(2);
    for (const update of jobUpdates) {
      expect(update.sql).toContain(`WHERE (state NOT IN ('completed', 'cancelled') OR "latestPending" IS NOT NULL)`);
      expect(update.sql).toContain(`jsonb_set("latestPending", '{data,definitionSha256}'`);
    }
    expect(jobUpdates.map((update) => update.parameters.at(-4))).toEqual(['workflowId', 'batchId']);
  });

  it('repoints workflow_step and deduplicates plugin_method when both legacy and canonical plugin rows exist', async () => {
    const { fakeDb, executed } = createFakeDb((sql) => {
      if (sql.startsWith('SELECT id, name FROM plugin')) {
        return [
          { id: '11111111-1111-1111-1111-111111111111', name: 'immich-plugin-core' },
          { id: '99999999-9999-9999-9999-999999999999', name: 'frameleaf-plugin-core' },
        ];
      }
      return [];
    });

    await up(fakeDb as never);

    expect(
      executed.some((entry) => entry.sql.includes('UPDATE workflow_step ws SET "pluginMethodId" = canon_m.id')),
    ).toBe(true);
    expect(executed.some((entry) => entry.sql.includes('DELETE FROM plugin_method legacy_m'))).toBe(true);
    expect(executed.some((entry) => entry.sql.includes('UPDATE plugin_method SET "pluginId" = ?::uuid'))).toBe(true);
    expect(executed.some((entry) => entry.sql.includes('DELETE FROM plugin WHERE id = ?::uuid'))).toBe(true);
  });

  it('reverses canonical references cleanly on down()', async () => {
    const { fakeDb, executed } = createFakeDb((sql) => {
      if (sql.startsWith('SELECT "workflowId", definition FROM workflow_definition')) {
        return [
          {
            workflowId: '22222222-2222-2222-2222-222222222222',
            definition: {
              version: 2,
              trigger: 'AssetUpload',
              steps: [{ id: 's1', method: 'frameleaf-plugin-core@1.2.0#add-to-album', config: null, enabled: true }],
            },
          },
        ];
      }
      return [];
    });

    await down(fakeDb as never);

    expect(executed.some((entry) => entry.sql.includes('UPDATE plugin SET name = ?'))).toBe(true);
    const defUpdate = executed.find((entry) => entry.sql.includes('UPDATE workflow_definition SET definition = ?'));
    expect(defUpdate?.parameters[0]).toContain('immich-plugin-core@1.2.0#add-to-album');
  });
});
