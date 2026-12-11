import { readFile } from 'node:fs/promises';
import { getFrameleafSchema } from 'src/schema/frameleaf-schema.js';
import { down, up } from 'src/schema/migrations/1796125000000-HnswTuningAndHotTableUpdates.js';

describe('HNSW ef_construction tuning and HOT-update trigger hygiene', () => {
  const schema = getFrameleafSchema();
  const table = (name: string) => {
    const found = schema.tables.find((entry) => entry.name === name);
    expect(found).toBeDefined();
    return found!;
  };
  const fn = (name: string) => {
    const found = schema.functions.find((entry) => entry.name === name);
    expect(found).toBeDefined();
    return found!;
  };

  it('sets ef_construction=128, m=16 on all four pgvector HNSW indexes', () => {
    for (const [tableName, indexName] of [
      ['face_search', 'face_index'],
      ['smart_search', 'clip_index'],
      ['smart_search_description', 'clip_description_index'],
      ['video_moment_frame_embedding', 'video_moment_frame_index'],
    ] as const) {
      expect(table(tableName).indexes).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            name: indexName,
            using: 'hnsw',
            definition: `CREATE INDEX ${indexName} ON public.${tableName} USING hnsw (embedding vector_cosine_ops) WITH (ef_construction='128', m='16')`,
          }),
        ]),
      );
    }
  });

  it('registers HOT-friendly updated_at trigger functions while keeping updated_at() unconditional', () => {
    expect(fn('updated_at').expression).not.toContain('IS NOT DISTINCT FROM');
    expect(fn('updated_at').expression).toContain('new."updateId" = uuidv7();');

    expect(fn('updated_at_if_changed').expression).toContain('IF NEW IS NOT DISTINCT FROM OLD THEN');
    expect(fn('updated_at_if_changed').expression).toContain('new."updateId" = uuidv7();');

    const faceFn = fn('asset_face_updated_at').expression;
    expect(faceFn).toContain('old_cmp public.asset_face;');
    expect(faceFn).toContain('new_cmp public.asset_face;');
    expect(faceFn).toContain('old_cmp."eyesOpen" := NULL;');
    expect(faceFn).toContain('old_cmp."eyeSharpness" := NULL;');
    expect(faceFn).toContain('old_cmp."eyeScoreVersion" := NULL;');
    expect(faceFn).toContain('IF new_cmp IS NOT DISTINCT FROM old_cmp THEN');
  });

  it('wires HOT-friendly updatedAt triggers paired with explicit updatedAt touch triggers on asset, asset_exif, and asset_face', () => {
    for (const [tableName, mainTrigger, mainFunction, touchTrigger] of [
      ['asset', 'asset_updatedAt', 'updated_at_if_changed', 'asset_updatedAt_touch'],
      ['asset_exif', 'asset_exif_updatedAt', 'updated_at_if_changed', 'asset_exif_updatedAt_touch'],
      ['asset_face', 'asset_face_updatedAt', 'asset_face_updated_at', 'asset_face_updatedAt_touch'],
    ] as const) {
      expect(table(tableName).triggers).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            name: mainTrigger,
            functionName: mainFunction,
            definition: `CREATE TRIGGER "${mainTrigger}" BEFORE UPDATE ON public.${tableName} FOR EACH ROW EXECUTE FUNCTION ${mainFunction}()`,
          }),
          expect.objectContaining({
            name: touchTrigger,
            functionName: 'updated_at',
            definition: `CREATE TRIGGER "${touchTrigger}" BEFORE UPDATE OF "updatedAt" ON public.${tableName} FOR EACH ROW EXECUTE FUNCTION updated_at()`,
          }),
        ]),
      );
    }
  });

  it('records migration 1796125000000 in ORDER and emits reversible DDL in up() and down()', async () => {
    const order = (await readFile(new URL('migrations/ORDER', import.meta.url), 'utf8')).trim().split('\n');
    // later migrations are appended after it
    expect(order).toContain('1796125000000-HnswTuningAndHotTableUpdates');
    expect(order.indexOf('1796125000000-HnswTuningAndHotTableUpdates')).toBeGreaterThan(
      order.indexOf('1796124000000-LargeLibrarySchemaAndIndexHygiene'),
    );

    const record = async (runner: (db: any) => Promise<void>) => {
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
      await runner(fakeDb);
      return statements;
    };

    const upSql = await record(up);
    expect(upSql).toEqual(
      expect.arrayContaining([
        'ALTER INDEX IF EXISTS public.face_index SET (ef_construction = 128, m = 16)',
        'ALTER INDEX IF EXISTS public.clip_index SET (ef_construction = 128, m = 16)',
        'ALTER INDEX IF EXISTS public.clip_description_index SET (ef_construction = 128, m = 16)',
        'ALTER INDEX IF EXISTS public.video_moment_frame_index SET (ef_construction = 128, m = 16)',
        'ALTER TABLE public.asset SET (fillfactor = 85, autovacuum_vacuum_scale_factor = 0.05)',
        'ALTER TABLE public.asset_exif SET (fillfactor = 85, autovacuum_vacuum_scale_factor = 0.05)',
        'ALTER TABLE public.asset_face SET (fillfactor = 85, autovacuum_vacuum_scale_factor = 0.05)',
      ]),
    );

    const downSql = await record(down);
    expect(downSql).toEqual(
      expect.arrayContaining([
        'DROP FUNCTION IF EXISTS public.asset_face_updated_at()',
        'DROP FUNCTION IF EXISTS public.updated_at_if_changed()',
        'ALTER TABLE public.asset_face RESET (fillfactor, autovacuum_vacuum_scale_factor)',
        'ALTER TABLE public.asset_exif RESET (fillfactor, autovacuum_vacuum_scale_factor)',
        'ALTER TABLE public.asset RESET (fillfactor, autovacuum_vacuum_scale_factor)',
        'ALTER INDEX IF EXISTS public.video_moment_frame_index SET (ef_construction = 300, m = 16)',
        'ALTER INDEX IF EXISTS public.clip_description_index SET (ef_construction = 300, m = 16)',
        'ALTER INDEX IF EXISTS public.clip_index SET (ef_construction = 300, m = 16)',
        'ALTER INDEX IF EXISTS public.face_index SET (ef_construction = 300, m = 16)',
      ]),
    );
  });
});
