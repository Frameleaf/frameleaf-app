import {
  CompiledQuery,
  DummyDriver,
  Kysely,
  PostgresAdapter,
  PostgresIntrospector,
  PostgresQueryCompiler,
} from 'kysely';
import postgres from 'postgres';
import { AssetVisibility } from 'src/enum.js';
import { DB } from 'src/schema/index.js';
import {
  boundPoolClose,
  getKyselyConfig,
  searchAssetBuilder,
  searchAssetBuilderLegacy,
  tokenizeForSearch,
  withTagId,
} from 'src/utils/database.js';
import { DATABASE_CLOSE_TIMEOUT_SECONDS, RESTART_BUDGET } from 'src/utils/shutdown.js';

describe(withTagId.name, () => {
  const db = new Kysely<DB>({
    dialect: {
      createAdapter: () => new PostgresAdapter(),
      createDriver: () => new DummyDriver(),
      createIntrospector: (kysely) => new PostgresIntrospector(kysely),
      createQueryCompiler: () => new PostgresQueryCompiler(),
    },
  });
  const tagId = '00000000-0000-4000-8000-000000000001';
  const compile = (withChildTags?: boolean) =>
    withTagId(db.selectFrom('asset').select('asset.id'), tagId, withChildTags).compile();

  it('matches the tags inside the tag through the closure by default', () => {
    const { sql, parameters } = compile();
    expect(sql).toContain('"tag_closure"."id_ancestor" = $1');
    expect(parameters).toEqual([tagId]);
    expect(compile(true)).toEqual(compile());
  });

  it('matches only the tag itself when the tags inside are left out (DISCOVERY-P4)', () => {
    const { sql, parameters } = compile(false);
    expect(sql).not.toContain('tag_closure');
    expect(sql).toContain('"tag_asset"."assetId" = "asset"."id"');
    expect(sql).toContain('"tag_asset"."tagId" = $1');
    expect(parameters).toEqual([tagId]);
  });
});

describe('search hidden visibility exclusion', () => {
  const db = new Kysely<DB>({
    dialect: {
      createAdapter: () => new PostgresAdapter(),
      createDriver: () => new DummyDriver(),
      createIntrospector: (kysely) => new PostgresIntrospector(kysely),
      createQueryCompiler: () => new PostgresQueryCompiler(),
    },
  });

  it('excludes visibility = hidden by default in searchAssetBuilderLegacy and searchAssetBuilder', () => {
    for (const query of [
      searchAssetBuilderLegacy(db, {}).compile(),
      searchAssetBuilderLegacy(db, { visibility: 'not-locked' }).compile(),
      searchAssetBuilder(db, {}).compile(),
      searchAssetBuilder(db, { filter: { visibility: { ne: AssetVisibility.Archive } } }).compile(),
    ]) {
      expect(query.sql).toContain('"asset"."visibility" != \'hidden\'');
    }
  });

  it('allows visibility = hidden when explicitly requested', () => {
    expect(searchAssetBuilderLegacy(db, { visibility: AssetVisibility.Hidden }).compile().sql).not.toContain(
      '"asset"."visibility" != \'hidden\'',
    );
    expect(
      searchAssetBuilder(db, { filter: { visibility: { eq: AssetVisibility.Hidden } } }).compile().sql,
    ).not.toContain('"asset"."visibility" != \'hidden\'');
    expect(
      searchAssetBuilder(db, {
        filter: { or: [{ visibility: { in: [AssetVisibility.Hidden] } }] },
      }).compile().sql,
    ).not.toContain('"asset"."visibility" != \'hidden\'');
  });
});

describe(boundPoolClose.name, () => {
  it('closes the pool with a timeout when the driver asks for none (FL-299)', async () => {
    const end = vi.fn(() => Promise.resolve());

    await boundPoolClose({ end }).end();

    expect(end).toHaveBeenCalledWith({ timeout: DATABASE_CLOSE_TIMEOUT_SECONDS });
  });

  it('keeps a timeout the caller chose', async () => {
    const end = vi.fn((_options?: { timeout?: number }) => Promise.resolve());

    await boundPoolClose({ end }).end({ timeout: 0 });

    expect(end).toHaveBeenCalledWith({ timeout: 0 });
  });

  it('fits between the grace period and the worker deadline of a restart', () => {
    expect(DATABASE_CLOSE_TIMEOUT_SECONDS * 1000).toBeLessThan(
      RESTART_BUDGET.workerDeadlineMs - RESTART_BUDGET.graceMs,
    );
  });
});

describe('desktop inference database diagnostics', () => {
  afterEach(() => vi.restoreAllMocks());
  it.each([
    ...[
      'connect_receipt',
      'connect_provenance',
      'connect_rendition_ticket',
      'connect_event',
      'connect_event_stream',
      'connect_event_cursor',
      'oauth_grant',
      'oauth_client',
      'oauth_authorization_code',
      'oauth_spent_refresh_token',
      'asset_upload_resource',
      'asset_upload_part',
    ].map((table) => `insert into "${table}" values ($1)`),
    'SELECT tokenHash FROM public.connect_rendition_ticket WHERE tokenHash=$1',
    'SELECT cursorHash FROM public.connect_event_cursor WHERE cursorHash=$1',
    ...['desktop_ml_task', 'desktop_ml_attempt', 'desktop_worker_session', 'desktop_worker_challenge'].map(
      (table) => `insert into "${table}" values ($1)`,
    ),
    'UPDATE public.frameleaf_library_import SET private_owners=$1::text::jsonb,private_owners_sha256=$2',
    'SELECT private_owners,private_owners_sha256 FROM public.frameleaf_library_import',
    'select * from "frameleaf_library_import"',
    'SELECT payload FROM public.frameleaf_library_import_archive_record WHERE operation_id=$1',
    'SELECT source_id FROM public.frameleaf_library_import_mapping WHERE operation_id=$1',
    // queued job payloads (a new user's password, mail html) are bound as parameters
    'insert into job(id, queue, name, data) values ($1::uuid, $2, $3, $4::text::jsonb)',
    'update job set data = $1::text::jsonb where id = $2::uuid',
    'update job set "latestPending" = $1::text::jsonb where id = $2::uuid',
    'insert into "user" (id, password) values ($1, $2)',
    'update "user" set "pinCode" = $1 where id = $2',
    'select id from "user" where password = $1',
  ])('redacts private inputs, output and error details for %s', async (statement) => {
    const config = getKyselyConfig({
      connectionType: 'url',
      url: 'postgres://postgres:postgres@127.0.0.1:1/frameleaf',
    });
    const database = new Kysely(config);

    const error = Object.assign(new postgres.PostgresError('private photo contents'), {
      code: '23514',
      detail: 'private photo contents',
    });
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      if (typeof config.log !== 'function') throw new Error('Missing database logger');
      await config.log({
        level: 'error',
        error,
        queryDurationMillis: 1,
        query: CompiledQuery.raw(statement, [{ caption: 'private photo contents' }]),
      });
      expect(JSON.stringify(log.mock.calls)).not.toContain('private photo contents');
      expect(log.mock.calls[0][1]).toMatchObject({ params: '[redacted]', error: { code: '23514' } });
    } finally {
      await database.destroy();
    }
  });
});

it('keeps ordinary database failures diagnosable', async () => {
  const config = getKyselyConfig({ connectionType: 'url', url: 'postgres://postgres:postgres@127.0.0.1:1/frameleaf' });
  const database = new Kysely(config);
  const error = new Error('ordinary diagnostic');
  const log = vi.spyOn(console, 'error').mockImplementation(() => {});
  try {
    if (typeof config.log !== 'function') throw new Error('Missing database logger');
    await config.log({ level: 'error', error, queryDurationMillis: 1, query: CompiledQuery.raw('select $1', [123]) });
    expect(log.mock.calls[0][1]).toMatchObject({ error, params: [123] });
  } finally {
    log.mockRestore();
    await database.destroy();
  }
});

it('returns empty tokens when tokenizeForSearch receives a non-string input', () => {
  expect(tokenizeForSearch({ length: 1_000_000 } as unknown as string)).toEqual([]);
});
