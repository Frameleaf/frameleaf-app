import { Kysely, sql } from 'kysely';
import { randomUUID } from 'node:crypto';
import { JobName, QueueName } from 'src/enum.js';
import { SqlQueueStore } from 'src/queue/store.js';
import { getKyselyDB } from 'test/utils.js';

/** FL-2427: search follow-ups run here, photos on a connected computer; neither backlog may stop the other. */
describe('smart search claims photos before their follow-ups', () => {
  const queue = QueueName.SmartSearch;
  let db: Kysely<any>;
  let store: SqlQueueStore;
  let worker: string;
  beforeEach(async () => {
    db = await getKyselyDB();
    store = new SqlQueueStore(db);
    worker = randomUUID();
    await store.initialize([queue], worker);
    await store.setConcurrency(queue, 4);
  });
  afterEach(async () => {
    await db.destroy();
  });

  const add = (name: JobName, count: number) =>
    store.enqueue(
      Array.from({ length: count }, () => ({
        queue,
        name,
        data: { id: randomUUID() },
        safeToRetry: true,
        sensitive: false,
        deadlineMs: 600_000,
      })),
    );
  /** Everything queued so far is ahead of what comes next. */
  const age = () =>
    sql`update job set "availableAt" = "availableAt" - interval '1 hour' where queue = ${queue}`.execute(db);
  const names = (claims: { name: string }[]) => claims.map(({ name }) => name).toSorted();
  const { SmartSearch: photo, SmartSearchPostprocess: followUp } = JobName;

  it('claims photos queued behind a follow-up backlog, and keeps one slot for follow-ups', async () => {
    await add(followUp, 10);
    await age();
    await add(photo, 10);

    const claims = await store.claim(queue, worker);
    expect(names(claims)).toEqual([photo, photo, photo, followUp]);

    // A finished photo's slot goes to the next photo while a follow-up still runs.
    await store.complete(
      claims.find(({ name }) => name === photo)!,
      [],
    );
    expect(names(await store.claim(queue, worker))).toEqual([photo]);
    // A finished follow-up's slot goes to the next follow-up.
    await store.complete(
      claims.find(({ name }) => name === followUp)!,
      [],
    );
    expect(names(await store.claim(queue, worker))).toEqual([followUp]);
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
    await add(photo, 10);
    await sql`analyze job`.execute(db);
    const { rows } = await sql<Record<string, string>>`explain select id from job where queue = 'smartSearch'
      and state in ('pending','waiting') and "availableAt" <= now() and (case when name = 'SmartSearchPostprocess' then 1 else 0 end) = 0
      order by "availableAt", "createdAt", id limit 3`.execute(db);
    const plan = rows.map((row) => row['QUERY PLAN']).join('\n');
    expect(plan).toContain('job_claim_search');
    expect(plan).not.toContain('Sort');
    expect(names(await store.claim(queue, worker))).toEqual([photo, photo, photo, followUp]);
  });
});
