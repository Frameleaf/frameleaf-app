import { readFile } from 'node:fs/promises';
import { defaults } from 'src/dtos/config.dto.js';
import { up } from 'src/schema/migrations/1799700000000-SearchModelDefault.js';

/**
 * FL-2376. This reads the statement the migration sends; what PostgreSQL does with it is only proven
 * against a real database.
 */
describe('search model default migration', () => {
  it('is registered and writes the earlier default only for a server that has accounts and no stored model', async () => {
    const order = (await readFile(new URL('migrations/ORDER', import.meta.url), 'utf8')).trim().split('\n');
    expect(order.at(-1)).toBe('1799700000000-SearchModelDefault');

    const executed: string[] = [];
    const db = {
      getExecutor: () => ({
        transformQuery: (node: unknown) => node,
        compileQuery: (node: { sqlFragments: string[]; parameters: unknown[] }) => {
          expect(node.parameters).toEqual([]);
          return { sql: node.sqlFragments.join('?'), parameters: [] };
        },
        executeQuery: ({ sql }: { sql: string }) => {
          executed.push(sql.replaceAll(/\s+/g, ' ').trim());
          return Promise.resolve({ rows: [] });
        },
      }),
    };

    await up(db as never);

    expect(executed).toHaveLength(1);
    const [statement] = executed;
    const earlier = 'ViT-B-16-SigLIP-384__webli';
    expect(defaults.machineLearning.clip.modelName).not.toBe(earlier);
    expect(statement).toContain(
      `SELECT 'system-config', '{"machineLearning":{"clip":{"modelName":"${earlier}"}}}'::jsonb WHERE EXISTS (SELECT 1 FROM "user")`,
    );
    expect(statement).toContain(`'{machineLearning,clip,modelName}', '"${earlier}"'::jsonb)`);
    expect(statement).toMatch(/WHERE system_metadata\.value #> '\{machineLearning,clip,modelName\}' IS NULL$/);
  });
});
