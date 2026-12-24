import { CompiledQuery, Kysely, sql } from 'kysely';
import { randomUUID } from 'node:crypto';
import { JobName, QueueName } from 'src/enum.js';
import { SqlQueueStore } from 'src/queue/store.js';
import { LoggingRepository } from 'src/repositories/logging.repository.js';
import { BaseService } from 'src/services/base.service.js';
import { newMediumService } from 'test/medium.factory.js';
import { getKyselyDB } from 'test/utils.js';

/** FL-2427: search follow-ups run here, photos on a connected computer; neither backlog may stop the other. */
describe('smart search claims photos before their follow-ups', () => {
  const queue = QueueName.SmartSearch;
  let db: Kysely<any>;
  let store: SqlQueueStore;
  let worker: string;
  let captured: CompiledQuery[];
  beforeEach(async () => {
    captured = [];
    db = await getKyselyDB(undefined, (event) => {
      if (event.level === 'query') captured.push(event.query);
    });
    store = new SqlQueueStore(db);
    worker = randomUUID();
    await store.initialize([queue], worker);
    await store.setConcurrency(queue, 4);
  });
  afterEach(async () => {
    await db.destroy();
  });

  /** Queues jobs one by one, so that they have an order, and returns the ids they work on in that order. */
  const add = async (
    name: JobName,
    count: number,
    ids: string[] = Array.from({ length: count }, () => randomUUID()),
  ) => {
    for (const id of ids) {
      await store.enqueue([{ queue, name, data: { id }, safeToRetry: true, sensitive: false, deadlineMs: 600_000 }]);
    }
    return ids;
  };
  /** Everything queued so far is ahead of what comes next. */
  const age = () =>
    sql`update job set "availableAt" = "availableAt" - interval '1 hour' where queue = ${queue}`.execute(db);
  const names = (claims: { name: string }[]) => claims.map(({ name }) => name).toSorted();
  const works = (claims: { name: string; data: any }[], name: JobName) =>
    claims
      .filter((claim) => claim.name === name)
      .map(({ data }) => data.id as string)
      .toSorted();
  const { SmartSearch: photo, SmartSearchPostprocess: followUp } = JobName;

  it('claims photos queued behind a follow-up backlog, and keeps one slot for follow-ups', async () => {
    const followUps = await add(followUp, 10);
    await age();
    const photos = await add(photo, 10);

    const claims = await store.claim(queue, worker);
    expect(claims).toHaveLength(4);
    // The oldest of each kind.
    expect(works(claims, photo)).toEqual(photos.slice(0, 3).toSorted());
    expect(works(claims, followUp)).toEqual([followUps[0]]);

    // A finished photo's slot goes to the next photo while a follow-up still runs.
    await store.complete(
      claims.find(({ data }) => data.id === photos[0])!,
      [],
    );
    expect((await store.claim(queue, worker)).map(({ data }) => data.id)).toEqual([photos[3]]);
    // A finished follow-up's slot goes to the next follow-up.
    await store.complete(
      claims.find(({ data }) => data.id === followUps[0])!,
      [],
    );
    expect((await store.claim(queue, worker)).map(({ data }) => data.id)).toEqual([followUps[1]]);
  });

  it('gives the only slot the server has left to a photo, unless photos already hold others', async () => {
    await add(followUp, 3);
    await age();
    const photos = await add(photo, 3);
    // The shared capacity allows one job at a time, whatever this queue may run.
    const [first] = await store.claim(queue, worker, 1);
    expect(first.data.id).toBe(photos[0]);
    await store.complete(first, []);
    const [second] = await store.claim(queue, worker, 1);
    expect(second.data.id).toBe(photos[1]);
    // One more slot while that photo runs: the follow-up's turn.
    expect(names(await store.claim(queue, worker, 1))).toEqual([followUp]);
  });

  it('does not start follow-ups in the place of photos behind a set-aside one', async () => {
    await store.setConcurrency(queue, 1);
    const { ctx } = newMediumService(BaseService, { database: db, real: [], mock: [LoggingRepository] });
    const { user } = await ctx.newUser();
    const { asset } = await ctx.newAsset({ ownerId: user.id });
    await add(photo, 1, [asset.id]);
    const [healthy] = await add(photo, 1);
    await add(followUp, 1);
    await sql`insert into asset_processing_failure ("assetId", step, attempts, "lastError", "lastFailedAt", "quarantinedAt")
      values (${asset.id}::uuid, ${photo}, 3, 'unreadable', now(), now())`.execute(db);
    expect(await store.claim(queue, worker)).toEqual([]);
    const [claim] = await store.claim(queue, worker);
    expect(claim.data.id).toBe(healthy);
  });

  it('keeps a follow-up running behind an older photo backlog', async () => {
    await add(photo, 10);
    await age();
    await add(followUp, 2);
    expect(names(await store.claim(queue, worker))).toEqual([photo, photo, photo, followUp]);
  });

  it('gives follow-ups every slot while the photos wait for their computer, and photos every slot without follow-ups', async () => {
    await add(photo, 4);
    const waiting = await store.claim(queue, worker);
    expect(names(waiting)).toEqual([photo, photo, photo, photo]);
    for (const claim of waiting) {
      await store.defer(claim, 'destination-unavailable');
    }
    await add(followUp, 6);
    expect(names(await store.claim(queue, worker))).toEqual([followUp, followUp, followUp, followUp]);
  });

  it('claims photos first when only one job may run', async () => {
    await store.setConcurrency(queue, 1);
    await add(followUp, 2);
    await age();
    await add(photo, 1);
    const [claim] = await store.claim(queue, worker);
    expect(claim.name).toBe(photo);
    await store.complete(claim, []);
    expect(names(await store.claim(queue, worker))).toEqual([followUp]);
  });

  it('finds a photo behind a long follow-up backlog from the index', async () => {
    await sql`insert into job(id, queue, name, data, "safeToRetry", "deadlineMs", "availableAt")
      select gen_random_uuid(), ${queue}, ${followUp}, '{}'::jsonb, true, 600000, now() - interval '1 hour'
      from generate_series(1, 20000)`.execute(db);
    const photos = await add(photo, 10);
    // As right after the update: the table has statistics, the index the update just built has none.
    await sql`analyze job`.execute(db);
    const { rows: index } = await sql<{ definition: string }>`
      select pg_get_indexdef('job_claim_search'::regclass) definition`.execute(db);
    await sql`drop index job_claim_search`.execute(db);
    await sql.raw(index[0].definition).execute(db);
    captured.length = 0;
    const claims = await store.claim(queue, worker);
    expect(works(claims, photo)).toEqual(photos.slice(0, 3).toSorted());
    expect(names(claims)).toEqual([photo, photo, photo, followUp]);

    // The statements the claim really ran: one for photos, one for follow-ups.
    const pages = captured.filter(({ sql }) => sql.includes('candidates') && sql.includes("'SmartSearchPostprocess'"));
    expect(pages).toHaveLength(2);
    for (const analyzed of [false, true]) {
      if (analyzed) await sql`analyze job`.execute(db);
      for (const page of pages) {
        const { rows } = await db.executeQuery<{ 'QUERY PLAN': string }>(
          CompiledQuery.raw(`explain ${page.sql}`, [...page.parameters]),
        );
        const plan = rows.map((row) => row['QUERY PLAN']).join('\n');
        expect(plan).toContain('job_claim_search');
        expect(plan).not.toContain('Sort');
      }
    }
  });
});
