import { readFile } from 'node:fs/promises';
import { up } from 'src/schema/migrations/1797800100000-FrameleafCorePluginId.js';

describe('Frameleaf core plugin identifier migration', () => {
  it('registers 1797800100000-FrameleafCorePluginId in ORDER and emits expected updates', async () => {
    const order = (await readFile(new URL('migrations/ORDER', import.meta.url), 'utf8')).trim().split('\n');
    expect(order.at(-1)).toBe('1797800100000-FrameleafCorePluginId');

    const executed: Array<{ sql: string; parameters: unknown[] }> = [];
    const fakeDb = {
      getExecutor: () => ({
        transformQuery: (node: unknown) => node,
        compileQuery: (node: { sqlFragments?: string[]; parameters?: unknown[] }) => ({
          sql: (node.sqlFragments ?? []).join('?'),
          parameters: node.parameters ?? [],
        }),
        executeQuery: (compiled: { sql: string; parameters: unknown[] }) => {
          executed.push({
            sql: compiled.sql.replaceAll(/\s+/g, ' ').trim(),
            parameters: compiled.parameters,
          });
          return Promise.resolve({ rows: [] });
        },
      }),
    };

    await up(fakeDb as never);

    expect(executed).toHaveLength(2);
    expect(executed[0].sql).toContain('UPDATE plugin');
    expect(executed[0].sql).toContain('templates = replace(templates::text');
    expect(executed[1].sql).toContain('UPDATE workflow_definition');
    expect(executed[1].sql).toContain('definition = replace(definition::text');
  });
});
