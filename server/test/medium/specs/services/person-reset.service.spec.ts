import { Kysely, sql } from 'kysely';
import { JobName, JobStatus } from 'src/enum.js';
import { AccessRepository } from 'src/repositories/access.repository.js';
import { AssetJobRepository } from 'src/repositories/asset-job.repository.js';
import { AssetRepository } from 'src/repositories/asset.repository.js';
import { ConfigRepository } from 'src/repositories/config.repository.js';
import { CryptoRepository } from 'src/repositories/crypto.repository.js';
import { DatabaseRepository } from 'src/repositories/database.repository.js';
import { EventRepository } from 'src/repositories/event.repository.js';
import { JobRepository } from 'src/repositories/job.repository.js';
import { LoggingRepository } from 'src/repositories/logging.repository.js';
import { PersonResetRepository } from 'src/repositories/person-reset.repository.js';
import { PersonRepository } from 'src/repositories/person.repository.js';
import { StorageRepository } from 'src/repositories/storage.repository.js';
import { SystemMetadataRepository } from 'src/repositories/system-metadata.repository.js';
import { DB } from 'src/schema/index.js';
import { BaseService } from 'src/services/base.service.js';
import { PersonResetService } from 'src/services/person-reset.service.js';
import { MERGE_LIMIT, PersonService } from 'src/services/person.service.js';
import { newMediumService } from 'test/medium.factory.js';
import { factory, newEmbedding, newUuid } from 'test/small.factory.js';
import { getKyselyDB } from 'test/utils.js';

let db: Kysely<DB>;

beforeAll(async () => {
  db = await getKyselyDB();
});

const setup = async () => {
  const { sut, ctx } = newMediumService(PersonResetService, {
    database: db,
    real: [
      AccessRepository,
      AssetJobRepository,
      AssetRepository,
      ConfigRepository,
      CryptoRepository,
      DatabaseRepository,
      PersonRepository,
      PersonResetRepository,
      SystemMetadataRepository,
    ],
    mock: [EventRepository, JobRepository, LoggingRepository, StorageRepository],
  });
  ctx.getMock(EventRepository).emit.mockResolvedValue();
  ctx.getMock(StorageRepository).unlink.mockResolvedValue();
  const jobs = ctx.getMock(JobRepository);
  jobs.queue.mockResolvedValue();
  jobs.queueAll.mockResolvedValue();
  jobs.queueInTransaction.mockResolvedValue();
  const { user } = await ctx.newUser();
  const auth = factory.auth({ user });

  /** A person with `count` photos, one face in each. */
  const newPerson = async (name: string, count: number, details = {}) => {
    const { person } = await ctx.newPerson({ ownerId: user.id, name, ...details });
    const faces: string[] = [];
    for (let index = 0; index < count; index++) {
      const { asset } = await ctx.newAsset({ ownerId: user.id });
      const { assetFace } = await ctx.newAssetFace({ assetId: asset.id, personGroupId: person.personGroupId });
      await db.insertInto('face_search').values({ faceId: assetFace.id!, embedding: newEmbedding() }).execute();
      faces.push(assetFace.id!);
    }
    await db
      .updateTable('person')
      .set({ faceAssetId: faces[0] })
      .where('personGroupId', '=', person.personGroupId)
      .execute();
    return { id: person.personGroupId, faces };
  };
  const facesOf = async (id: string) => {
    const rows = await db.selectFrom('asset_face').select('id').where('personGroupId', '=', id).execute();
    return rows.map((row) => row.id).toSorted();
  };
  const personOf = (id: string) =>
    db.selectFrom('person').selectAll().where('personGroupId', '=', id).executeTakeFirst();
  /** Runs what the last call queued. */
  const run = async (id: string, undo?: boolean) => {
    expect(await sut.handleReset({ id, undo })).toBe(JobStatus.Success);
  };
  /** Makes the history look as it did before FL-2385: no list of faces, written after they moved. */
  const forgetDetails = () =>
    sql`UPDATE public.face_correction SET "mergeDetails" = NULL, "mergedCount" = NULL, "createdAt" = clock_timestamp()
      WHERE "ownerId" = ${user.id}::uuid AND "mergeDetails" IS NOT NULL`.execute(db);

  return {
    sut,
    ctx,
    jobs,
    auth,
    user,
    newPerson,
    facesOf,
    personOf,
    run,
    forgetDetails,
    people: BaseService.create(PersonService, sut),
  };
};

const undoMerges = { mode: 'merges' as const, timeZone: 'UTC', keepTagged: true };
const sortFaces = { mode: 'faces' as const, timeZone: 'UTC', keepTagged: true };
const sorted = (ids: string[]) => ids.toSorted();

/** Resolves once a query in this database waits for a lock somebody else holds. */
const someoneWaits = () =>
  vi.waitFor(
    async () => {
      const { rows } = await sql`SELECT 1 FROM pg_stat_activity
        WHERE datname = current_database() AND wait_event_type = 'Lock'`.execute(db);
      expect(rows.length).toBeGreaterThan(0);
    },
    { timeout: 4000, interval: 20 },
  );

// The People page counts everyone again after each merge, so on a large library the next merge runs during a count.
describe('merging while the People page counts', () => {
  it('merges while a count holds the rows of the merged person', async () => {
    const { people, ctx, auth, user, newPerson, facesOf, personOf } = await setup();
    const kept = await newPerson('Jamie', 1);
    const merged = await newPerson('Jamie', 1);
    await ctx.get(PersonRepository).syncSummaries(user.id);

    await db.transaction().execute(async (count) => {
      await count.deleteFrom('person_summary').where('ownerId', '=', user.id).execute();
      await expect(people.mergePeople(auth, { ids: [kept.id, merged.id] })).resolves.toEqual([
        { id: merged.id, success: true },
      ]);
    });

    expect(await personOf(merged.id)).toBeUndefined();
    expect(await facesOf(kept.id)).toEqual(sorted([...kept.faces, ...merged.faces]));

    // the job each merge queues takes the empty group away
    await people.handlePersonCleanup({ mergeCandidatesOwnerId: user.id });
    const groups = await db.selectFrom('person_group').select('id').where('id', 'in', [kept.id, merged.id]).execute();
    expect(groups).toEqual([{ id: kept.id }]);
  });

  it('counts again when a person is removed during a count', async () => {
    const { ctx, user, newPerson } = await setup();
    const kept = await newPerson('Jamie', 1);
    const gone = await newPerson('Jamie', 1);

    let counting!: Promise<unknown>;
    await db.transaction().execute(async (removal) => {
      await removal.deleteFrom('person').where('personGroupId', '=', gone.id).execute();
      await removal.deleteFrom('person_group').where('id', '=', gone.id).execute();
      counting = ctx.get(PersonRepository).syncSummaries(user.id);
      counting.catch(() => {}); // asserted below
      await someoneWaits();
    });

    await expect(counting).resolves.toEqual(expect.any(String));
    const counted = await db
      .selectFrom('person_summary')
      .select('personGroupId')
      .where('ownerId', '=', user.id)
      .execute();
    expect(counted).toEqual([{ personGroupId: kept.id }]);
  });
});

describe(PersonResetService.name, () => {
  it('puts merged people back with their faces, name, dates and family, and can be undone', async () => {
    const { sut, auth, user, newPerson, facesOf, personOf, run, people } = await setup();
    const kept = await newPerson('Taylor', 2);
    const child = await newPerson('Robin', 1);
    const merged = await newPerson('Jamie', 3, { birthDate: '1990-05-04', isHidden: true });
    await sql`INSERT INTO person_profile ("ownerId", "personId", notes) VALUES (${user.id}, ${merged.id}, 'From work')`.execute(
      db,
    );
    await sql`INSERT INTO person_relationship ("ownerId", "personGroupId", "relatedPersonGroupId", kind)
      VALUES (${user.id}, ${merged.id}, ${child.id}, 'parent')`.execute(db);

    await people.mergePeople(auth, { ids: [kept.id, merged.id] });
    expect(await personOf(merged.id)).toBeUndefined();
    expect(await facesOf(kept.id)).toEqual(sorted([...kept.faces, ...merged.faces]));

    const [reset] = await sut.reset(auth, { ...undoMerges, ids: [kept.id] });
    expect(reset).toMatchObject({ total: 1, done: 0, status: 'running' });
    await run(reset.id);

    expect(await facesOf(kept.id)).toEqual(sorted(kept.faces));
    expect(await facesOf(merged.id)).toEqual(sorted(merged.faces));
    expect(await personOf(merged.id)).toMatchObject({ name: 'Jamie', isHidden: true });
    const { rows } = await sql<{ notes: string; birth: string; family: number }>`
      SELECT profile.notes, person."birthDate"::text AS birth,
        (SELECT count(*)::int FROM person_relationship WHERE "personGroupId" = ${merged.id}::uuid
          AND "relatedPersonGroupId" = ${child.id}::uuid) AS family
      FROM person JOIN person_profile profile ON profile."personId" = person."personGroupId"
      WHERE person."personGroupId" = ${merged.id}::uuid`.execute(db);
    expect(rows).toEqual([{ notes: 'From work', birth: '1990-05-04', family: 1 }]);
    expect(await sut.getOverview(auth)).toMatchObject({ merged: [], resets: [{ status: 'done', done: 1 }] });

    await sut.undoReset(auth, reset.id);
    await run(reset.id, true);
    expect(await personOf(merged.id)).toBeUndefined();
    expect(await facesOf(kept.id)).toEqual(sorted([...kept.faces, ...merged.faces]));
    expect(await sut.getOverview(auth)).toMatchObject({
      merged: [{ personId: kept.id, count: 1 }],
      resets: [{ status: 'undone' }],
    });
  });

  it('gives relatives, notes and the chosen photo back once, however often it is undone', async () => {
    const { sut, auth, user, newPerson, personOf, run, people } = await setup();
    const kept = await newPerson('Taylor', 1);
    const mother = await newPerson('Jamie', 2);
    const father = await newPerson('Sam', 1);
    const child = await newPerson('Robin', 1);
    await sql`INSERT INTO person_profile ("ownerId", "personId", notes)
      VALUES (${user.id}, ${kept.id}, 'A'), (${user.id}, ${mother.id}, 'B')`.execute(db);
    await sql`INSERT INTO person_relationship ("ownerId", "personGroupId", "relatedPersonGroupId", kind, "parentRole")
      VALUES (${user.id}, ${mother.id}, ${child.id}, 'parent', 'mother'),
        (${user.id}, ${father.id}, ${child.id}, 'parent', 'father')`.execute(db);
    await db
      .updateTable('person')
      .set({ faceAssetId: mother.faces[1], isFeaturedFaceManual: true })
      .where('personGroupId', '=', mother.id)
      .execute();
    const parents = async () => {
      const { rows } = await sql<{ id: string }>`SELECT "personGroupId" AS id FROM person_relationship
        WHERE "relatedPersonGroupId" = ${child.id}::uuid`.execute(db);
      return rows.map(({ id }) => id).toSorted();
    };
    const notes = async () => {
      const { rows } = await sql<{ notes: string }>`SELECT notes FROM person_profile
        WHERE "personId" = ${kept.id}::uuid`.execute(db);
      return rows[0].notes;
    };

    await people.mergePeople(auth, { ids: [kept.id, mother.id] });
    expect(await parents()).toEqual(sorted([kept.id, father.id]));
    const [reset] = await sut.reset(auth, { ...undoMerges, ids: [kept.id] });
    await run(reset.id);
    expect(await parents()).toEqual(sorted([mother.id, father.id]));
    expect(await personOf(mother.id)).toMatchObject({ faceAssetId: mother.faces[1], isFeaturedFaceManual: true });

    await sut.undoReset(auth, reset.id);
    await run(reset.id, true);
    expect(await parents()).toEqual(sorted([kept.id, father.id]));
    expect(await notes()).toBe('A\n\nB');
  });

  it('keeps a relationship the owner removed and recorded again, and undoes a merge within a merge', async () => {
    const { sut, auth, user, newPerson, run, people } = await setup();
    const [outer, middle, inner, child, other] = [
      await newPerson('Taylor', 1),
      await newPerson('Alex', 1),
      await newPerson('Jamie', 1),
      await newPerson('Robin', 1),
      await newPerson('Sam', 1),
    ];
    const relate = (parentId: string, childId: string) =>
      sql`INSERT INTO person_relationship ("ownerId", "personGroupId", "relatedPersonGroupId", kind, "parentRole")
        VALUES (${user.id}, ${parentId}, ${childId}, 'parent', 'mother')`.execute(db);
    const mothers = async () => {
      const { rows } = await sql<{ id: string; child: string }>`SELECT "personGroupId" AS id,
        "relatedPersonGroupId" AS child FROM person_relationship WHERE "ownerId" = ${user.id}`.execute(db);
      return Object.fromEntries(rows.map((row) => [row.child, row.id]));
    };
    await relate(inner.id, child.id);
    await relate(inner.id, other.id);
    await people.mergePeople(auth, { ids: [middle.id, inner.id] });
    await people.mergePeople(auth, { ids: [outer.id, middle.id] });
    expect(await mothers()).toEqual({ [child.id]: outer.id, [other.id]: outer.id });

    const [first] = await sut.reset(auth, { ...undoMerges, ids: [outer.id] });
    await run(first.id);
    expect(await mothers()).toEqual({ [child.id]: middle.id, [other.id]: middle.id });
    // the owner says again that Alex is Robin's mother
    await sql`DELETE FROM person_relationship WHERE "relatedPersonGroupId" = ${child.id}`.execute(db);
    await relate(middle.id, child.id);

    const [second] = await sut.reset(auth, { ...undoMerges, ids: [middle.id] });
    await run(second.id);
    expect(await mothers()).toEqual({ [child.id]: middle.id, [other.id]: inner.id });
  });

  it('tells the rest of the app about every photo when a run is repeated', async () => {
    const { sut, ctx, auth, newPerson, facesOf, run, people } = await setup();
    const kept = await newPerson('Taylor', 1);
    const merged = await newPerson('Jamie', 2);
    await people.mergePeople(auth, { ids: [kept.id, merged.id] });
    const [reset] = await sut.reset(auth, { ...undoMerges, ids: [kept.id] });
    const emit = ctx.getMock(EventRepository).emit;
    emit.mockRejectedValueOnce(new Error('interrupted'));
    await expect(sut.handleReset({ id: reset.id })).rejects.toThrow('interrupted');
    expect(await facesOf(merged.id)).toEqual(sorted(merged.faces));

    emit.mockClear();
    await run(reset.id);
    const told = JSON.stringify(emit.mock.calls);
    const assets = await db.selectFrom('asset_face').select('assetId').where('id', 'in', merged.faces).execute();
    for (const { assetId } of assets) {
      expect(told).toContain(assetId);
    }
  });

  it('starts nothing when the job cannot be queued', async () => {
    const { sut, jobs, auth, newPerson, people } = await setup();
    const kept = await newPerson('Taylor', 1);
    const merged = await newPerson('Jamie', 1);
    await people.mergePeople(auth, { ids: [kept.id, merged.id] });
    jobs.queueInTransaction.mockRejectedValueOnce(new Error('no queue'));
    await expect(sut.reset(auth, { ...undoMerges, ids: [kept.id] })).rejects.toThrow('no queue');
    expect((await sut.getOverview(auth)).resets).toEqual([]);
    await expect(sut.reset(auth, { ...undoMerges, ids: [kept.id] })).resolves.toHaveLength(1);
  });

  it('puts back 60 people merged before the history kept their faces', async () => {
    const { sut, auth, newPerson, facesOf, personOf, run, people, forgetDetails } = await setup();
    const kept = await newPerson('Taylor', 3);
    const others = [];
    for (let index = 0; index < 60; index++) {
      others.push(await newPerson(index % 2 ? `Person ${index}` : '', 1 + (index % 3)));
    }
    for (const other of others) {
      await people.mergePeople(auth, { ids: [kept.id, other.id], confirmed: true });
      await forgetDetails();
    }
    expect((await sut.getOverview(auth)).merged).toEqual([{ personId: kept.id, count: 60, needsCheck: false }]);

    const [reset] = await sut.reset(auth, { ...undoMerges, ids: [kept.id] });
    await run(reset.id);

    expect(await facesOf(kept.id)).toEqual(sorted(kept.faces));
    for (const [index, other] of others.entries()) {
      expect(await facesOf(other.id)).toEqual(sorted(other.faces));
      expect((await personOf(other.id))?.name).toBe(index % 2 ? `Person ${index}` : '');
    }
  });

  it('leaves faces the owner put on the person by hand after an old merge', async () => {
    const { sut, auth, newPerson, facesOf, run, people, forgetDetails } = await setup();
    const kept = await newPerson('Taylor', 1);
    const merged = await newPerson('Jamie', 2);
    await people.mergePeople(auth, { ids: [kept.id, merged.id] });
    await forgetDetails();
    const [hand, other] = merged.faces;
    await sql`UPDATE asset_face SET "correctedAt" = clock_timestamp() WHERE id = ${hand}`.execute(db);
    await sql`INSERT INTO public.face_correction ("ownerId", "actorId", action, "faceId", "assetId", "toPersonId", "createdAt")
      SELECT ${auth.user.id}::uuid, ${auth.user.id}::uuid, 'reassign', id, "assetId", ${kept.id}::uuid, clock_timestamp()
      FROM asset_face WHERE id = ${hand}`.execute(db);

    const [reset] = await sut.reset(auth, { ...undoMerges, ids: [kept.id] });
    await run(reset.id);

    expect(await facesOf(kept.id)).toEqual(sorted([...kept.faces, hand]));
    expect(await facesOf(merged.id)).toEqual([other]);
  });

  it('undoes a chain of merges from the outside in', async () => {
    const { sut, auth, newPerson, facesOf, run, people } = await setup();
    const kept = await newPerson('Taylor', 1);
    const middle = await newPerson('Jamie', 1);
    const inner = await newPerson('Robin', 1);
    await people.mergePeople(auth, { ids: [middle.id, inner.id] });
    await people.mergePeople(auth, { ids: [kept.id, middle.id] });
    expect((await sut.getOverview(auth)).merged).toEqual([{ personId: kept.id, count: 2, needsCheck: false }]);

    const [first] = await sut.reset(auth, { ...undoMerges, ids: [kept.id] });
    await run(first.id);
    expect(await facesOf(middle.id)).toEqual(sorted([...middle.faces, ...inner.faces]));

    const [second] = await sut.reset(auth, { ...undoMerges, ids: [middle.id] });
    await run(second.id);
    expect(await facesOf(middle.id)).toEqual(middle.faces);
    expect(await facesOf(inner.id)).toEqual(inner.faces);
  });

  it('only undoes the chosen days', async () => {
    const { sut, auth, newPerson, facesOf, run, people } = await setup();
    const kept = await newPerson('Taylor', 1);
    const early = await newPerson('Jamie', 1);
    const late = await newPerson('Robin', 1);
    await people.mergePeople(auth, { ids: [kept.id, early.id] });
    await sql`UPDATE public.face_correction SET "createdAt" = '2026-01-02T03:00:00Z' WHERE "fromPersonId" = ${early.id}`.execute(
      db,
    );
    await people.mergePeople(auth, { ids: [kept.id, late.id] });
    const { days } = await sut.getMergeDays(auth, kept.id, { timeZone: 'America/Edmonton' });
    expect(days).toEqual([expect.objectContaining({ count: 1 }), { day: '2026-01-01', count: 1 }]);

    const [reset] = await sut.reset(auth, {
      ...undoMerges,
      ids: [kept.id],
      timeZone: 'America/Edmonton',
      days: ['2026-01-01'],
    });
    await run(reset.id);
    expect(await facesOf(early.id)).toEqual(early.faces);
    expect(await facesOf(kept.id)).toEqual(sorted([...kept.faces, ...late.faces]));
  });

  it('keeps the day of a merge, however often its reset is undone', async () => {
    const { sut, auth, newPerson, facesOf, run, people } = await setup();
    const kept = await newPerson('Taylor', 1);
    const early = await newPerson('Jamie', 1);
    const late = await newPerson('Robin', 1);
    await people.mergePeople(auth, { ids: [kept.id, early.id] });
    await sql`UPDATE public.face_correction SET "createdAt" = '2026-01-02T03:00:00Z', "mergeDetails" = NULL
      WHERE "fromPersonId" = ${early.id}`.execute(db);
    await sql`UPDATE asset_face SET "correctedAt" = '2026-01-02T02:59:59.99Z' WHERE id = ${early.faces[0]}`.execute(db);
    await people.mergePeople(auth, { ids: [kept.id, late.id] });
    const { days } = await sut.getMergeDays(auth, kept.id, { timeZone: 'UTC' });
    expect(days).toEqual([expect.objectContaining({ count: 1 }), { day: '2026-01-02', count: 1 }]);

    for (let time = 0; time < 2; time++) {
      const [reset] = await sut.reset(auth, { ...undoMerges, ids: [kept.id] });
      await run(reset.id);
      expect(await facesOf(early.id)).toEqual(early.faces);
      await sut.undoReset(auth, reset.id);
      await run(reset.id, true);
      expect(await sut.getMergeDays(auth, kept.id, { timeZone: 'UTC' })).toEqual({ days });
    }

    const [reset] = await sut.reset(auth, { ...undoMerges, ids: [kept.id], days: ['2026-01-02'] });
    await run(reset.id);
    expect(await facesOf(early.id)).toEqual(early.faces);
    expect(await facesOf(kept.id)).toEqual(sorted([...kept.faces, ...late.faces]));
  });

  it('undoes just the merge that was made, for its Undo button', async () => {
    const { sut, auth, newPerson, facesOf, run, people } = await setup();
    const kept = await newPerson('Taylor', 1);
    const before = await newPerson('Jamie', 1);
    const justNow = await newPerson('Robin', 1);
    await people.mergePeople(auth, { ids: [kept.id, before.id] });
    await people.mergePeople(auth, { ids: [kept.id, justNow.id] });
    const [reset] = await sut.reset(auth, { ...undoMerges, ids: [kept.id], mergedIds: [justNow.id] });
    await run(reset.id);
    expect(await facesOf(justNow.id)).toEqual(justNow.faces);
    expect(await facesOf(kept.id)).toEqual(sorted([...kept.faces, ...before.faces]));
    const history = await people.getCorrectionHistory(auth, kept.id, { page: 1, size: 25, withMerges: false });
    expect(history.corrections).toEqual([]);
  });

  it('limits merges and asks once too many people stand merged into one', async () => {
    const { sut, auth, newPerson, people } = await setup();
    const kept = await newPerson('Taylor', 1);
    const others = [];
    for (let index = 0; index < MERGE_LIMIT + 2; index++) {
      others.push(await newPerson('', 1));
    }
    const ids = others.map(({ id }) => id);
    await expect(people.mergePeople(auth, { ids: [kept.id, ...ids.slice(0, 20)], confirmed: true })).rejects.toThrow(
      'up to 20',
    );
    await people.mergePeople(auth, { ids: [kept.id, ...ids.slice(0, 19)] });
    await people.mergePeople(auth, { ids: [kept.id, ids[19]] });

    const refused = await people.mergePeople(auth, { ids: [kept.id, ids[20]] }).catch((error) => error);
    expect(refused.getResponse()).toMatchObject({ reason: 'merge-needs-confirmation', mergedCount: 20 });
    await people.mergePeople(auth, { ids: [kept.id, ids[20]], confirmed: true });
    expect((await sut.getOverview(auth)).merged).toEqual([{ personId: kept.id, count: 21, needsCheck: false }]);

    await sql`UPDATE person_profile SET "mergeCheckedCount" = NULL WHERE "personId" = ${kept.id}`.execute(db);
    expect((await sut.getOverview(auth)).merged).toEqual([{ personId: kept.id, count: 21, needsCheck: true }]);
    // putting a split back asks for nothing and vouches for nobody; anybody else is not a split
    const undoSplit = { ids: [kept.id, ids[21]], undoSplit: true };
    await expect(people.mergePeople(auth, undoSplit)).rejects.toMatchObject({ status: 409 });
    await sql`INSERT INTO public.face_correction ("ownerId", "actorId", action, "faceId", "assetId", "fromPersonId", "toPersonId")
      SELECT ${auth.user.id}::uuid, ${auth.user.id}::uuid, 'new-person', id, "assetId", ${kept.id}::uuid, ${ids[21]}::uuid
      FROM asset_face WHERE "personGroupId" = ${ids[21]}`.execute(db);
    // nor is one that was given somebody else's face since
    const stranger = newUuid();
    await sql`INSERT INTO public.face_correction ("ownerId", "actorId", action, "faceId", "assetId", "fromPersonId", "toPersonId")
      SELECT ${auth.user.id}::uuid, ${auth.user.id}::uuid, 'reassign', id, "assetId", ${stranger}::uuid, ${ids[21]}::uuid
      FROM asset_face WHERE "personGroupId" = ${ids[21]}`.execute(db);
    await expect(people.mergePeople(auth, undoSplit)).rejects.toMatchObject({ status: 409 });
    await sql`UPDATE public.face_correction SET "undoneAt" = clock_timestamp()
      WHERE "fromPersonId" = ${stranger} AND "toPersonId" = ${ids[21]}`.execute(db);
    await people.mergePeople(auth, undoSplit);
    expect((await sut.getOverview(auth)).merged).toEqual([{ personId: kept.id, count: 22, needsCheck: true }]);
    await sut.confirmMerged(auth, kept.id);
    expect((await sut.getOverview(auth)).merged).toEqual([{ personId: kept.id, count: 22, needsCheck: false }]);
  });

  it("counts again once it is a merge's turn, so two at the same time cannot pass the limit together", async () => {
    const { auth, sut, newPerson, people } = await setup();
    const kept = await newPerson('Taylor', 1);
    const ids: string[] = [];
    for (let index = 0; index < 21; index++) {
      ids.push((await newPerson('', 1)).id);
    }
    await people.mergePeople(auth, { ids: [kept.id, ...ids.slice(0, 19)] });
    const results = await Promise.allSettled(
      ids.slice(19).map((id) => people.mergePeople(auth, { ids: [kept.id, id] })),
    );
    expect(results.map(({ status }) => status).toSorted()).toEqual(['fulfilled', 'rejected']);
    expect((await sut.getOverview(auth)).merged).toEqual([{ personId: kept.id, count: 20, needsCheck: false }]);
  });

  it('leaves the photo chosen since for a person who is back already', async () => {
    const { sut, ctx, auth, user, newPerson, personOf, run, people } = await setup();
    const kept = await newPerson('Taylor', 1);
    const merged = await newPerson('Jamie', 2);
    await sql`UPDATE person SET "isFeaturedFaceManual" = true WHERE "personGroupId" = ${merged.id}`.execute(db);
    await people.mergePeople(auth, { ids: [kept.id, merged.id] });

    await sql`INSERT INTO person_group (id, "clusterGroupId")
      SELECT ${merged.id}::uuid, "clusterGroupId" FROM "user" WHERE id = ${user.id}
      ON CONFLICT DO NOTHING`.execute(db);
    const { asset } = await ctx.newAsset({ ownerId: user.id });
    const { assetFace } = await ctx.newAssetFace({ assetId: asset.id, personGroupId: merged.id });
    await sql`INSERT INTO person ("ownerId", "personGroupId", name, "faceAssetId", "isFeaturedFaceManual")
      VALUES (${user.id}, ${merged.id}, 'Jamie', ${assetFace.id}, true)`.execute(db);

    const [reset] = await sut.reset(auth, { ...undoMerges, ids: [kept.id] });
    await run(reset.id);
    expect(await personOf(merged.id)).toMatchObject({ faceAssetId: assetFace.id });
  });

  it('sorts the faces again but keeps the featured and hand-tagged ones, and can be undone', async () => {
    const { sut, auth, jobs, newPerson, facesOf, run } = await setup();
    const kept = await newPerson('Taylor', 4);
    const [featured, hand, ...rest] = kept.faces;
    await sql`UPDATE asset_face SET "correctedAt" = clock_timestamp() WHERE id = ${rest[0]}`.execute(db);
    await sql`INSERT INTO public.face_correction ("ownerId", "actorId", action, "faceId", "assetId", "toPersonId")
      SELECT ${auth.user.id}::uuid, ${auth.user.id}::uuid, 'reassign', id, "assetId", ${kept.id}::uuid
      FROM asset_face WHERE id = ${hand}`.execute(db);

    const [reset] = await sut.reset(auth, { ...sortFaces, ids: [kept.id] });
    expect(reset.total).toBe(2);
    await expect(sut.reset(auth, { ...sortFaces, ids: [kept.id] })).rejects.toThrow('already being reset');
    await run(reset.id);
    expect(await facesOf(kept.id)).toEqual(sorted([featured, hand]));
    const recognized = jobs.queueAll.mock.calls
      .flatMap(([items]) => items)
      .filter((job) => job.name === JobName.FacialRecognition);
    expect(recognized.map((job) => (job.data as { id: string }).id).toSorted()).toEqual(sorted(rest));

    await sut.undoReset(auth, reset.id);
    await run(reset.id, true);
    expect(await facesOf(kept.id)).toEqual(sorted(kept.faces));
    const row = await db
      .selectFrom('asset_face')
      .select('correctedAt')
      .where('id', '=', rest[0])
      .executeTakeFirstOrThrow();
    expect(row.correctedAt).not.toBeNull();
  });

  it('stops warning about the merges once the faces are sorted, until that is undone', async () => {
    const { sut, auth, newPerson, people, run } = await setup();
    const kept = await newPerson('Taylor', 1);
    const ids: string[] = [];
    for (let index = 0; index < MERGE_LIMIT + 1; index++) {
      ids.push((await newPerson('', 1)).id);
    }
    await people.mergePeople(auth, { ids: [kept.id, ...ids.slice(0, 19)] });
    await people.mergePeople(auth, { ids: [kept.id, ...ids.slice(19)], confirmed: true });
    const needsCheck = async () => (await sut.getOverview(auth)).merged[0].needsCheck;
    const sort = async () => {
      const [reset] = await sut.reset(auth, { ...sortFaces, ids: [kept.id] });
      await run(reset.id);
      expect(await needsCheck()).toBe(false);
      await sut.undoReset(auth, reset.id);
      await run(reset.id, true);
    };

    await sql`UPDATE person_profile SET "mergeCheckedCount" = NULL WHERE "personId" = ${kept.id}`.execute(db);
    expect(await needsCheck()).toBe(true);
    await sort();
    expect(await needsCheck()).toBe(true);

    // what the owner confirmed before the sort still holds after its undo
    await sut.confirmMerged(auth, kept.id);
    await sort();
    expect(await needsCheck()).toBe(false);
  });

  it('leaves faces the owner decided about after asking for the sort', async () => {
    const { sut, auth, newPerson, facesOf, run } = await setup();
    const kept = await newPerson('Taylor', 3);
    const [featured, later] = kept.faces;
    const [reset] = await sut.reset(auth, { ...sortFaces, ids: [kept.id] });
    await sql`UPDATE asset_face SET "correctedAt" = clock_timestamp() WHERE id = ${later}`.execute(db);
    await run(reset.id);
    expect(await facesOf(kept.id)).toEqual(sorted([featured, later]));
  });

  it("refuses another account's person", async () => {
    const mine = await setup();
    const theirs = await setup();
    const person = await theirs.newPerson('Taylor', 1);
    await expect(mine.sut.reset(mine.auth, { ...undoMerges, ids: [person.id] })).rejects.toThrow();
    await expect(mine.sut.getMergeDays(mine.auth, person.id, { timeZone: 'UTC' })).rejects.toThrow();
  });

  it('finds people whose faces look alike', async () => {
    const { sut, auth, newPerson } = await setup();
    const a = await newPerson('A', 1);
    const b = await newPerson('B', 1);
    const c = await newPerson('C', 1);
    await sql`UPDATE face_search SET embedding = (SELECT embedding FROM face_search WHERE "faceId" = ${a.faces[0]})
      WHERE "faceId" = ${b.faces[0]}`.execute(db);
    // the opposite of someone is as unlike them as a face can be
    await sql`UPDATE face_search SET embedding = (
        SELECT array_agg(-value ORDER BY place)::vector FROM face_search other,
          unnest(other.embedding::real[]) WITH ORDINALITY AS item(value, place) WHERE other."faceId" = ${a.faces[0]})
      WHERE "faceId" = ${c.faces[0]}`.execute(db);
    const { pairs } = await sut.getAlike(auth, { ids: [a.id, b.id, c.id] });
    const [first, second] = [a.id, b.id].toSorted();
    expect(pairs).toEqual([{ first, second }]);
  });
});
