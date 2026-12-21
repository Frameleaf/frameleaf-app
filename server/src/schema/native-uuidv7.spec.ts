import { readFile } from 'node:fs/promises';
import { getFrameleafSchema, verifyFrameleafSchemaSources } from 'src/schema/frameleaf-schema.js';
import { up } from 'src/schema/migrations/1797800000000-NativeUuidV7.js';

describe('PostgreSQL 19 native uuidv7() schema migration', () => {
  it('uses native uuidv7() across all desired catalog defaults and trigger functions', () => {
    const schema = getFrameleafSchema();

    expect(schema.functions.find((entry) => entry.name === 'immich_uuid_v7')).toBeUndefined();

    const residualDefaults = schema.tables.flatMap((table) =>
      table.columns.filter((col) => col.default?.includes('immich_uuid_v7')).map((col) => `${table.name}.${col.name}`),
    );
    expect(residualDefaults).toEqual([]);

    const nativeDefaults = schema.tables.flatMap((table) =>
      table.columns.filter((col) => col.default === 'uuidv7()').map((col) => `${table.name}.${col.name}`),
    );
    expect(nativeDefaults.length).toBeGreaterThanOrEqual(134);

    for (const fnName of [
      'updated_at',
      'session_updated_at',
      'updated_at_if_changed',
      'asset_face_updated_at',
      'album_user_after_insert',
      'tag_asset_update_id',
      'pet_update_id',
      'pet_observation_update_id',
    ]) {
      const fn = schema.functions.find((entry) => entry.name === fnName);
      expect(fn?.expression).toContain('uuidv7()');
      expect(fn?.expression).not.toContain('immich_uuid_v7');
    }
  });

  it('registers 1797800000000-NativeUuidV7 in ORDER and emits expected DDL', async () => {
    const order = (await readFile(new URL('migrations/ORDER', import.meta.url), 'utf8')).trim().split('\n');
    expect(order).toContain('1797800000000-NativeUuidV7');

    const statements: string[] = [];
    const fakeDb = {
      getExecutor: () => ({
        transformQuery: (node: unknown) => node,
        compileQuery: (node: { sqlFragments?: string[] }) => ({
          sql: (node.sqlFragments ?? []).join(''),
          parameters: [],
        }),
        executeQuery: (compiled: { sql: string }) => {
          statements.push(compiled.sql.replaceAll(/\s+/g, ' ').trim());
          return Promise.resolve({ rows: [] });
        },
      }),
    };

    await up(fakeDb as never);

    expect(statements.some((stmt) => stmt.includes('SET DEFAULT uuidv7()'))).toBe(true);
    expect(
      statements.some((stmt) => stmt.includes('CREATE OR REPLACE FUNCTION public.album_user_after_insert()')),
    ).toBe(true);
    expect(statements.some((stmt) => stmt.includes('CREATE OR REPLACE FUNCTION public.tag_asset_update_id()'))).toBe(
      true,
    );
    expect(statements.some((stmt) => stmt.includes('CREATE OR REPLACE FUNCTION public.pet_update_id()'))).toBe(true);
    expect(
      statements.some((stmt) => stmt.includes('CREATE OR REPLACE FUNCTION public.pet_observation_update_id()')),
    ).toBe(true);
    expect(statements).toContain('DROP FUNCTION IF EXISTS public.immich_uuid_v7(timestamp with time zone)');
  });

  it('keeps desired-schema provenance digests synchronized with source files', async () => {
    await expect(verifyFrameleafSchemaSources()).resolves.toBeUndefined();
  });
});
