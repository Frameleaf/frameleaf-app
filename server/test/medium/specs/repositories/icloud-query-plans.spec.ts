import { CompiledQuery, Kysely, sql } from 'kysely';
import { randomUUID } from 'node:crypto';
import { ICloudMetadataRepository } from 'src/repositories/icloud-metadata.repository.js';
import { ICloudRelationsRepository } from 'src/repositories/icloud-relations.repository.js';
import { DB } from 'src/schema/index.js';
import { seedCanonicalUser } from 'test/fixtures/canonical-database.js';
import { getKyselyDB } from 'test/utils.js';

/** FL-2436: these run for every photo or every pass, so they must not read every file of the account. */
describe('iCloud lookups that run all the time use their own index', () => {
  let db: Kysely<DB>;
  let captured: CompiledQuery[] = [];
  const [connectionId, ownerId] = [randomUUID(), randomUUID()];
  beforeAll(async () => {
    db = await getKyselyDB(undefined, (event) => {
      if (event.level === 'query') captured.push(event.query);
    });
    await seedCanonicalUser(db, { id: ownerId });
    await sql`INSERT INTO public.icloud_connection(id,"ownerId",label,state) VALUES(${connectionId}::uuid,${ownerId}::uuid,'Photos','connected')`.execute(
      db,
    );
    await sql`INSERT INTO public.icloud_resource("connectionId","ownerId","libraryKey",library,"sourceAssetId","recordId","resourceKey",role,fingerprint,source,"expectedSize",status)
      SELECT ${connectionId}::uuid,${ownerId}::uuid,'private','{}','photo' || i,'master','resOriginalRes','original','v1',
        '{"_sync":{"relations":{"events":[]}}}',3,'finalized' FROM generate_series(1,5000) i`.execute(db);
    await sql`ANALYZE public.icloud_resource`.execute(db);
  });
  afterAll(async () => {
    await db?.destroy();
  });
  const planOf = async (run: () => Promise<unknown>) => {
    captured = [];
    await run();
    const query = captured.find(({ sql }) => sql.includes('icloud_resource'))!;
    const { rows } = await db.executeQuery<Record<string, string>>(
      CompiledQuery.raw(`EXPLAIN ${query.sql}`, [...query.parameters]),
    );
    return rows.map((row) => row['QUERY PLAN']).join('\n');
  };

  it('finds undelivered stack and Live Photo events', async () => {
    const repository = new ICloudRelationsRepository(db);
    const plan = await planOf(() => repository.dispatchEvent(connectionId, ownerId, () => Promise.resolve()));
    expect(plan).toContain('icloud_resource_events_idx');
    expect(plan).not.toContain('Seq Scan on icloud_resource');
  });

  it('finds the iCloud items of one photo', async () => {
    const repository = new ICloudMetadataRepository(db);
    const plan = await planOf(() => repository.reconcile(connectionId, ownerId, randomUUID()));
    expect(plan).toContain('icloud_resource_asset_idx');
    expect(plan).toContain('icloud_resource_successor_idx');
    expect(plan).not.toContain('Seq Scan on icloud_resource');
  });
});
