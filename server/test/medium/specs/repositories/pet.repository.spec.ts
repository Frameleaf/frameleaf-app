import { Kysely, sql } from 'kysely';
import { randomUUID } from 'node:crypto';
import {
  AssetLockReason,
  AssetVisibility,
  PetObservationSource,
  PetObservationState,
  PetRecognitionRunStatus,
} from 'src/enum.js';
import { publicationTransaction } from 'src/queue/transaction.js';
import { LoggingRepository } from 'src/repositories/logging.repository.js';
import { PetRepository } from 'src/repositories/pet.repository.js';
import { UserRepository } from 'src/repositories/user.repository.js';
import { DB } from 'src/schema/index.js';
import { emptyHiddenContentFilter } from 'src/utils/hidden-content.js';
import { BaseService } from 'src/services/base.service.js';
import { newMediumService } from 'test/medium.factory.js';
import { getKyselyDB } from 'test/utils.js';

let defaultDatabase: Kysely<DB>;

const setup = (db?: Kysely<DB>) => {
  const database = db || defaultDatabase;
  const { ctx } = newMediumService(BaseService, {
    database,
    real: [],
    mock: [LoggingRepository],
  });
  return { ctx, sut: new PetRepository(database, LoggingRepository.create()) };
};

beforeAll(async () => {
  defaultDatabase = await getKyselyDB();
});

describe(PetRepository.name, () => {
  it('merges current durable observations including Locked and trashed sources', async () => {
    const { ctx, sut } = setup();
    const { user } = await ctx.newUser();
    const source = await sut.create({ ownerId: user.id, name: 'Source' });
    const target = await sut.create({ ownerId: user.id, name: 'Target' });
    const { asset: locked } = await ctx.newAsset({ ownerId: user.id, visibility: AssetVisibility.Locked });
    const { asset: trashed } = await ctx.newAsset({ ownerId: user.id, deletedAt: new Date() });
    const fresh = await sut.upsertObservation({
      petId: source.id,
      assetId: locked.id,
      state: PetObservationState.Confirmed,
    });
    await sut.upsertObservation({ petId: source.id, assetId: trashed.id, state: PetObservationState.Confirmed });
    const rejected = await sut.upsertObservation({
      petId: target.id,
      assetId: trashed.id,
      state: PetObservationState.Rejected,
    });
    await sut.mergeInto(user.id, { sourceIds: [source.id], targetId: target.id });
    expect(await sut.getById(user.id, source.id)).toBeUndefined();
    expect(await sut.getObservations(user.id, target.id, { withLocked: true })).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: fresh.id,
          petId: target.id,
          assetId: locked.id,
          state: PetObservationState.Confirmed,
        }),
        expect.objectContaining({
          id: rejected.id,
          petId: target.id,
          assetId: trashed.id,
          state: PetObservationState.Confirmed,
        }),
      ]),
    );
    expect(await sut.getObservations(user.id, target.id, { withLocked: true })).toHaveLength(2);
  });

  it('says when a pet was last seen, without the photos the count leaves out (FL-2486)', async () => {
    const { ctx, sut } = setup();
    const { user } = await ctx.newUser();
    const pet = await sut.create({ ownerId: user.id, name: 'Rex' });
    for (const asset of [
      { fileCreatedAt: new Date('2026-01-01T00:00:00Z') },
      { fileCreatedAt: new Date('2026-02-01T00:00:00Z') },
      { fileCreatedAt: new Date('2026-03-01T00:00:00Z'), visibility: AssetVisibility.Locked },
      { fileCreatedAt: new Date('2026-04-01T00:00:00Z'), deletedAt: new Date() },
    ]) {
      const { asset: created } = await ctx.newAsset({ ownerId: user.id, ...asset });
      await sut.upsertObservation({ petId: pet.id, assetId: created.id, state: PetObservationState.Confirmed });
    }

    const [listed] = await sut.getAll(user.id, { withHidden: true });
    expect(listed).toMatchObject({ assetCount: 2, lastSeenAt: new Date('2026-02-01T00:00:00Z') });
    const [unlocked] = await sut.getAll(user.id, { withHidden: true, lockedOwnerId: user.id });
    expect(unlocked).toMatchObject({ assetCount: 3, lastSeenAt: new Date('2026-03-01T00:00:00Z') });
  });

  describe('undo (FL-2486)', () => {
    const { Confirmed, Rejected } = PetObservationState;
    const answers = async (sut: PetRepository, ownerId: string, petId: string) =>
      (await sut.getObservations(ownerId, petId, { withLocked: true }))
        .map(({ assetId, state }) => `${assetId}:${state}`)
        .toSorted();

    /** Two changes in one millisecond would have no order. */
    const tick = () => new Promise((resolve) => setTimeout(resolve, 5));
    const stored = async (db: Kysely<DB>, ownerId: string) => {
      const { rows } = await sql`SELECT key FROM system_metadata WHERE key LIKE ${`%${ownerId}%`}`.execute(db);
      return rows.length;
    };
    /** Until this many statements wait for a lock. */
    const waiting = (db: Kysely<DB>, count: number) =>
      vi.waitFor(async () => {
        const { rows } = await sql`SELECT pid FROM pg_stat_activity
          WHERE datname = current_database() AND wait_event_type = 'Lock'`.execute(db);
        expect(rows.length).toBeGreaterThanOrEqual(count);
      });

    it('puts a merge of two pets back exactly as it was', async () => {
      const { ctx, sut } = setup();
      const { user } = await ctx.newUser();
      const assets = [];
      for (let index = 0; index < 3; index++) {
        assets.push((await ctx.newAsset({ ownerId: user.id })).asset.id);
      }
      const [first, second, third] = assets;
      // A cover the owner picked, from a photo without an answer about this pet: it stays.
      const target = await sut.create({ ownerId: user.id, name: 'Bella', featuredAssetId: third });
      const one = await sut.create({
        ownerId: user.id,
        name: 'Bela',
        birthDate: '2020-02-29',
        isHidden: true,
        featuredAssetId: first,
      });
      const two = await sut.create({ ownerId: user.id, name: 'Bell' });
      await sut.upsertObservation({ petId: one.id, assetId: first, state: Rejected });
      await sut.upsertObservation({ petId: one.id, assetId: second, state: Confirmed });
      await sut.upsertObservation({ petId: two.id, assetId: first, state: Confirmed });
      await sut.upsertObservation({ petId: two.id, assetId: third, state: Confirmed });
      await sut.upsertObservation({ petId: target.id, assetId: second, state: Rejected });
      const before = await Promise.all([target, one, two].map(({ id }) => answers(sut, user.id, id)));

      const changeId = randomUUID();
      const request = { sourceIds: [one.id, two.id], targetId: target.id, changeId };
      await expect(sut.mergeInto(user.id, request)).resolves.toBe('done');
      expect(await answers(sut, user.id, target.id)).toHaveLength(3);
      expect(await sut.getChanges(user.id)).toEqual([expect.objectContaining({ id: changeId, targetId: target.id })]);

      await expect(sut.undoChange(user.id, changeId)).resolves.toMatchObject({ status: 'undone' });
      expect(await Promise.all([target, one, two].map(({ id }) => answers(sut, user.id, id)))).toEqual(before);
      expect(await sut.getById(user.id, target.id)).toMatchObject({ name: 'Bella', featuredAssetId: third });
      expect(await sut.getById(user.id, one.id)).toMatchObject({
        name: 'Bela',
        birthDate: one.birthDate,
        isHidden: true,
        featuredAssetId: first,
      });
      expect(await sut.getChanges(user.id)).toEqual([]);
      await expect(sut.undoChange(user.id, changeId)).resolves.toEqual({ status: 'missing' });
    });

    it('brings a deleted pet back without photos that are gone, and never with a Locked cover', async () => {
      const { ctx, sut } = setup();
      const { user } = await ctx.newUser();
      const { asset: cover } = await ctx.newAsset({ ownerId: user.id });
      const { asset: gone } = await ctx.newAsset({ ownerId: user.id });
      const pet = await sut.create({ ownerId: user.id, name: 'Rex', featuredAssetId: cover.id });
      const region = { boundingBoxX1: 1, boundingBoxY1: 1, boundingBoxX2: 9, boundingBoxY2: 9 };
      await sut.upsertObservation({
        petId: pet.id,
        assetId: cover.id,
        state: Confirmed,
        ...region,
        imageWidth: 10,
        imageHeight: 10,
      });
      await sut.upsertObservation({ petId: pet.id, assetId: gone.id, state: Confirmed });

      await sut.delete(user.id, pet.id);
      expect(await sut.getById(user.id, pet.id)).toBeUndefined();
      await ctx.database.deleteFrom('asset').where('id', '=', gone.id).execute();
      await ctx.database
        .updateTable('asset')
        .set({ checksum: Buffer.from('replaced') })
        .where('id', '=', cover.id)
        .execute();
      await ctx.database
        .insertInto('asset_lock')
        .values({ assetId: cover.id, reason: AssetLockReason.Marked })
        .execute();

      const [change] = await sut.getChanges(user.id);
      await expect(sut.undoChange(user.id, change.id)).resolves.toEqual({ status: 'undone', assetIds: [cover.id] });
      expect(await sut.getById(user.id, pet.id)).toMatchObject({ name: 'Rex', featuredAssetId: null });
      expect(await sut.getObservations(user.id, pet.id, { withLocked: true })).toEqual([
        expect.objectContaining({ ...region, assetId: cover.id, staleAt: expect.any(Date) }),
      ]);
    });

    it('keeps to the owner, waits for a later change to the same pet, and expires', async () => {
      const { ctx, sut } = setup();
      const { user } = await ctx.newUser();
      const { user: stranger } = await ctx.newUser();
      const [source, target] = await Promise.all(
        ['Source', 'Target'].map((name) => sut.create({ ownerId: user.id, name })),
      );
      await sut.mergeInto(user.id, { sourceIds: [source.id], targetId: target.id });
      const [merge] = await sut.getChanges(user.id);
      await new Promise((resolve) => setTimeout(resolve, 5));
      await sut.delete(user.id, target.id);
      const [removal, ...rest] = await sut.getChanges(user.id);
      expect(rest).toEqual([]);

      expect(await sut.getChanges(stranger.id)).toEqual([]);
      await expect(sut.undoChange(stranger.id, removal.id)).resolves.toEqual({ status: 'missing' });
      await expect(sut.undoChange(user.id, merge.id)).resolves.toEqual({ status: 'blocked' });
      await expect(sut.undoChange(user.id, removal.id)).resolves.toMatchObject({ status: 'undone' });
      expect(await sut.getChanges(user.id)).toEqual([expect.objectContaining({ id: merge.id })]);

      await sql`UPDATE system_metadata SET value = jsonb_set(value, '{at}', '"2020-01-01T00:00:00.000Z"')
        WHERE key LIKE ${`%${merge.id}`}`.execute(ctx.database);
      expect(await sut.getChanges(user.id)).toEqual([]);
      await expect(sut.undoChange(user.id, merge.id)).resolves.toEqual({ status: 'missing' });
      await sut.pruneChanges();
      expect(await stored(ctx.database, user.id)).toBe(0);
    });

    it('keeps a later answer on the surviving pet and gives the other one its own back', async () => {
      const { ctx, sut } = setup();
      const { user } = await ctx.newUser();
      const { asset: again } = await ctx.newAsset({ ownerId: user.id });
      const { asset: removed } = await ctx.newAsset({ ownerId: user.id });
      const { asset: same } = await ctx.newAsset({ ownerId: user.id });
      const source = await sut.create({ ownerId: user.id, name: 'Source' });
      const target = await sut.create({ ownerId: user.id, name: 'Target' });
      const region = { boundingBoxX1: 1, boundingBoxY1: 1, boundingBoxX2: 9, boundingBoxY2: 9 };
      const drawn = { ...region, imageWidth: 10, imageHeight: 10 };
      await sut.upsertObservation({ petId: source.id, assetId: again.id, state: Confirmed, ...drawn });
      const undone = await sut.upsertObservation({ petId: source.id, assetId: removed.id, state: Confirmed });
      const kept = await sut.upsertObservation({ petId: source.id, assetId: same.id, state: Confirmed });

      const changeId = randomUUID();
      await sut.mergeInto(user.id, { sourceIds: [source.id], targetId: target.id, changeId });
      await tick();
      const later = { ...drawn, boundingBoxX1: 5 };
      await sut.upsertObservation({ petId: target.id, assetId: again.id, state: Confirmed, ...later });
      await sut.deleteObservation(user.id, undone.id);
      await expect(sut.undoChange(user.id, changeId)).resolves.toMatchObject({ status: 'undone' });

      expect(await sut.getObservations(user.id, target.id)).toEqual([
        expect.objectContaining({ assetId: again.id, ...later }),
      ]);
      const back = await sut.getObservations(user.id, source.id);
      expect(back).toHaveLength(3);
      expect(back).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ assetId: again.id, state: Confirmed, ...drawn }),
          expect.objectContaining({ assetId: removed.id, state: Confirmed }),
          expect.objectContaining({ id: kept.id, updatedAt: kept.updatedAt }),
        ]),
      );
    });

    it('puts everything back through a delete and an earlier merge, and shows it to sync again', async () => {
      const { ctx, sut } = setup();
      const { user } = await ctx.newUser();
      const { asset: refused } = await ctx.newAsset({ ownerId: user.id });
      const { asset: moved } = await ctx.newAsset({ ownerId: user.id });
      const source = await sut.create({ ownerId: user.id, name: 'Source' });
      const target = await sut.create({ ownerId: user.id, name: 'Target' });
      const last = await sut.create({ ownerId: user.id, name: 'Last' });
      await sut.upsertObservation({ petId: source.id, assetId: refused.id, state: Confirmed });
      await sut.upsertObservation({ petId: source.id, assetId: moved.id, state: Confirmed });
      await sut.upsertObservation({ petId: target.id, assetId: refused.id, state: Rejected });
      const before = await Promise.all([source, target].map(({ id }) => answers(sut, user.id, id)));
      const versions = async (petId: string) =>
        (await sut.getObservations(user.id, petId)).map(({ updateId }) => updateId).toSorted();

      const [first, second, third] = [randomUUID(), randomUUID(), randomUUID()];
      await sut.mergeInto(user.id, { sourceIds: [source.id], targetId: target.id, changeId: first });
      await tick();
      await sut.mergeInto(user.id, { sourceIds: [target.id], targetId: last.id, changeId: second });
      await tick();
      const newest = (await versions(last.id)).at(-1)!;
      await sut.delete(user.id, last.id, third);
      await tick();

      await expect(sut.undoChange(user.id, third)).resolves.toMatchObject({ status: 'undone' });
      const restored = await versions(last.id);
      expect(restored).toHaveLength(2);
      expect(restored.every((version) => version > newest)).toBe(true);
      await expect(sut.undoChange(user.id, second)).resolves.toMatchObject({ status: 'undone' });
      await expect(sut.undoChange(user.id, first)).resolves.toMatchObject({ status: 'undone' });
      expect(await Promise.all([source, target].map(({ id }) => answers(sut, user.id, id)))).toEqual(before);
      expect(await sut.getObservations(user.id, last.id)).toEqual([]);
    });

    it('waits for a delete of the surviving pet instead of losing the answers', async () => {
      const { ctx, sut } = setup();
      const { user } = await ctx.newUser();
      const { asset } = await ctx.newAsset({ ownerId: user.id });
      const source = await sut.create({ ownerId: user.id, name: 'Source' });
      const target = await sut.create({ ownerId: user.id, name: 'Target' });
      await sut.upsertObservation({ petId: source.id, assetId: asset.id, state: Confirmed });
      const [merge, removal] = [randomUUID(), randomUUID()];
      await sut.mergeInto(user.id, { sourceIds: [source.id], targetId: target.id, changeId: merge });
      await tick();

      // The delete runs while this holds the pet; the undo then has to queue behind it.
      let undo: Promise<unknown> | undefined;
      let deleted: Promise<unknown> | undefined;
      await ctx.database.transaction().execute(async (tx) => {
        await tx.selectFrom('pet').select('id').where('id', '=', target.id).forUpdate().execute();
        deleted = sut.delete(user.id, target.id, removal);
        await waiting(ctx.database, 1);
        undo = sut.undoChange(user.id, merge);
        await waiting(ctx.database, 2);
      });
      await expect(deleted).resolves.toBe('done');
      await expect(undo).resolves.toEqual({ status: 'blocked' });

      await expect(sut.undoChange(user.id, removal)).resolves.toMatchObject({ status: 'undone' });
      await expect(sut.undoChange(user.id, merge)).resolves.toMatchObject({ status: 'undone' });
      expect(await answers(sut, user.id, source.id)).toEqual([`${asset.id}:${Confirmed}`]);
    });

    it.each([
      ['stands still', 0],
      ['goes backwards', -60_000],
    ])('keeps changes and answers in order when the clock %s', async (_, step) => {
      const { ctx, sut } = setup();
      const { user } = await ctx.newUser();
      const { asset: again } = await ctx.newAsset({ ownerId: user.id });
      const { asset: anew } = await ctx.newAsset({ ownerId: user.id });
      const source = await sut.create({ ownerId: user.id, name: 'Source' });
      const target = await sut.create({ ownerId: user.id, name: 'Target' });
      const region = { boundingBoxX1: 1, boundingBoxY1: 1, boundingBoxX2: 9, boundingBoxY2: 9 };
      const drawn = { ...region, imageWidth: 10, imageHeight: 10 };
      const later = { ...drawn, boundingBoxX1: 5 };
      const clock = (ms: number) => vi.setSystemTime(Date.now() + ms);
      vi.useFakeTimers({ toFake: ['Date'] });
      try {
        // ahead of the database, whose own clock stamps nothing here
        clock(3_600_000);
        await sut.upsertObservation({ petId: source.id, assetId: again.id, state: Confirmed, ...drawn });
        const moved = await sut.upsertObservation({ petId: source.id, assetId: anew.id, state: Confirmed, ...drawn });
        clock(step);
        // ids that sort the wrong way round, whichever breaks a tie
        const [merge, removal] = [randomUUID(), randomUUID()].toSorted();
        await sut.mergeInto(user.id, { sourceIds: [source.id], targetId: target.id, changeId: merge });
        clock(step);
        await sut.upsertObservation({ petId: target.id, assetId: again.id, state: Confirmed, ...later });
        await sut.deleteObservation(user.id, moved.id);
        await sut.upsertObservation({ petId: target.id, assetId: anew.id, state: Confirmed, ...later });
        clock(step);
        await sut.delete(user.id, target.id, removal);

        expect((await sut.getChanges(user.id)).map(({ id }) => id)).toEqual([removal]);
        await expect(sut.undoChange(user.id, removal)).resolves.toMatchObject({ status: 'undone' });
        await expect(sut.undoChange(user.id, merge)).resolves.toMatchObject({ status: 'undone' });
      } finally {
        vi.useRealTimers();
      }
      for (const [petId, box] of [
        [target.id, later],
        [source.id, drawn],
      ] as const) {
        const left = await sut.getObservations(user.id, petId);
        expect(left).toHaveLength(2);
        expect(left).toEqual([expect.objectContaining(box), expect.objectContaining(box)]);
      }
    });

    it('answers like a missing change for a suppressed pet, undoable or not', async () => {
      const { ctx, sut } = setup();
      const { user } = await ctx.newUser();
      const without = (petId: string) => ({ hiddenContent: { ...emptyHiddenContentFilter(user.id), petIds: [petId] } });
      const source = await sut.create({ ownerId: user.id, name: 'Source' });
      const target = await sut.create({ ownerId: user.id, name: 'Target' });
      const [merge, removal] = [randomUUID(), randomUUID()];
      await sut.mergeInto(user.id, { sourceIds: [source.id], targetId: target.id, changeId: merge });
      await expect(sut.undoChange(user.id, merge, without(source.id))).resolves.toEqual({ status: 'missing' });
      await tick();
      await sut.delete(user.id, target.id, removal);
      await expect(sut.undoChange(user.id, merge, without(source.id))).resolves.toEqual({ status: 'missing' });
      await expect(sut.undoChange(user.id, merge)).resolves.toEqual({ status: 'blocked' });
    });

    it('does not name a later change to a suppressed pet as the one to undo first', async () => {
      const { ctx, sut } = setup();
      const { user } = await ctx.newUser();
      const [source, target, secret] = await Promise.all(
        ['Source', 'Target', 'Secret'].map((name) => sut.create({ ownerId: user.id, name })),
      );
      const locked = { hiddenContent: { ...emptyHiddenContentFilter(user.id), petIds: [secret.id] } };
      const merge = randomUUID();
      await sut.mergeInto(user.id, { sourceIds: [source.id], targetId: target.id, changeId: merge });
      expect(await sut.getChanges(user.id, locked)).toHaveLength(1);
      await tick();
      await sut.mergeInto(user.id, { sourceIds: [target.id], targetId: secret.id });

      expect(await sut.getChanges(user.id, locked)).toEqual([]);
      await expect(sut.undoChange(user.id, merge, locked)).resolves.toEqual({ status: 'missing' });
      await expect(sut.undoChange(user.id, merge)).resolves.toEqual({ status: 'blocked' });
    });

    it('leaves out a pet whose every confirmed photo is hidden, as the list of pets does', async () => {
      const { ctx, sut } = setup();
      const { user } = await ctx.newUser();
      const { asset: hidden } = await ctx.newAsset({ ownerId: user.id });
      const { asset: shown } = await ctx.newAsset({ ownerId: user.id });
      const { tag } = await ctx.newTag({ userId: user.id, value: 'Hidden' });
      await ctx.newTagAsset({ tagIds: [tag.id], assetIds: [hidden.id] });
      const locked = { hiddenContent: { ...emptyHiddenContentFilter(user.id), tagIds: [tag.id] } };
      const [secret, seen, target, last] = await Promise.all(
        ['Secret', 'Seen', 'Target', 'Last'].map((name) => sut.create({ ownerId: user.id, name })),
      );
      for (const [petId, assetId] of [
        [secret.id, hidden.id],
        [seen.id, hidden.id],
        [seen.id, shown.id],
      ]) {
        await sut.upsertObservation({ petId, assetId, state: Confirmed });
      }
      const listed = async () => (await sut.getAll(user.id, { withHidden: true, ...locked })).map(({ id }) => id);
      expect((await listed()).toSorted()).toEqual([seen.id, target.id, last.id].toSorted());

      const [first, second] = [randomUUID(), randomUUID()];
      await sut.delete(user.id, secret.id, first);
      await tick();
      await sut.delete(user.id, seen.id, second);
      expect((await sut.getChanges(user.id, locked)).map(({ id }) => id)).toEqual([second]);
      expect(await sut.getChanges(user.id)).toHaveLength(2);
      await expect(sut.undoChange(user.id, first, locked)).resolves.toEqual({ status: 'missing' });
      await expect(sut.undoChange(user.id, second, locked)).resolves.toMatchObject({ status: 'undone' });
      await expect(sut.undoChange(user.id, first)).resolves.toMatchObject({ status: 'undone' });

      // the surviving pet is judged by the photos it has now
      await tick();
      await sut.mergeInto(user.id, { sourceIds: [target.id], targetId: secret.id });
      expect(await listed()).not.toContain(secret.id);
      expect(await sut.getChanges(user.id, locked)).toEqual([]);
      expect(await sut.getChanges(user.id)).toHaveLength(1);
    });

    it('takes a cover from the merge off the surviving pet when its photo goes back', async () => {
      const { ctx, sut } = setup();
      const { user } = await ctx.newUser();
      const { asset: moved } = await ctx.newAsset({ ownerId: user.id });
      const { asset: own } = await ctx.newAsset({ ownerId: user.id });
      const [one, two, alone, target] = await Promise.all(
        ['One', 'Two', 'Alone', 'Target'].map((name) => sut.create({ ownerId: user.id, name })),
      );
      await sut.upsertObservation({ petId: one.id, assetId: moved.id, state: Confirmed });
      await sut.upsertObservation({ petId: target.id, assetId: own.id, state: Confirmed });
      const changeId = randomUUID();
      await sut.mergeInto(user.id, { sourceIds: [one.id], targetId: target.id, changeId });
      await sut.update(user.id, target.id, { featuredAssetId: moved.id });
      await sut.undoChange(user.id, changeId);
      expect(await sut.getById(user.id, target.id)).toMatchObject({ featuredAssetId: own.id });

      // answered again since the merge, the photo is still the surviving pet's, and so is its cover
      const again = randomUUID();
      await sut.mergeInto(user.id, { sourceIds: [one.id], targetId: two.id, changeId: again });
      await tick();
      await sut.upsertObservation({ petId: two.id, assetId: moved.id, state: Confirmed });
      await sut.update(user.id, two.id, { featuredAssetId: moved.id });
      await sut.undoChange(user.id, again);
      expect(await sut.getById(user.id, two.id)).toMatchObject({ featuredAssetId: moved.id });

      // without another photo it has none
      const last = randomUUID();
      await sut.mergeInto(user.id, { sourceIds: [one.id], targetId: alone.id, changeId: last });
      await sut.update(user.id, alone.id, { featuredAssetId: moved.id });
      await sut.undoChange(user.id, last);
      expect(await sut.getById(user.id, alone.id)).toMatchObject({ featuredAssetId: null });
    });

    it('merges all or nothing, and never keeps two changes under one id', async () => {
      const { ctx, sut } = setup();
      const { user } = await ctx.newUser();
      const [one, two, target] = await Promise.all(
        ['One', 'Two', 'Target'].map((name) => sut.create({ ownerId: user.id, name })),
      );
      const gone = { sourceIds: [one.id, randomUUID()], targetId: target.id };
      await expect(sut.mergeInto(user.id, gone)).resolves.toBe('missing');
      expect(await sut.getById(user.id, one.id)).toBeDefined();

      const changeId = randomUUID();
      await expect(sut.delete(user.id, one.id, changeId)).resolves.toBe('done');
      await expect(sut.delete(user.id, two.id, changeId)).resolves.toBe('conflict');
      const reused = { sourceIds: [two.id], targetId: target.id, changeId };
      await expect(sut.mergeInto(user.id, reused)).resolves.toBe('conflict');
      expect(await sut.getById(user.id, two.id)).toBeDefined();
      await expect(sut.delete(user.id, one.id)).resolves.toBe('missing');
    });

    it('goes with the account, and with the sweep when the account is already gone', async () => {
      const { ctx, sut } = setup();
      const users = new UserRepository(ctx.database);
      const { user } = await ctx.newUser();
      const { user: kept } = await ctx.newUser();
      for (const ownerId of [user.id, kept.id]) {
        await sut.delete(ownerId, (await sut.create({ ownerId, name: 'Rex' })).id);
      }
      await users.deletePreferenceHistory(user.id);
      expect(await stored(ctx.database, user.id)).toBe(0);
      expect(await stored(ctx.database, kept.id)).toBe(1);

      await sut.delete(user.id, (await sut.create({ ownerId: user.id, name: 'Rex' })).id);
      await ctx.database.deleteFrom('user').where('id', '=', user.id).execute();
      expect(await stored(ctx.database, user.id)).toBe(1);
      await users.sweepRemovedAccountForkRows();
      expect(await stored(ctx.database, user.id)).toBe(0);
      expect(await stored(ctx.database, kept.id)).toBe(1);
    });
  });

  it('moves a cover off a photo in the Trash to another photo of the pet (FL-2127)', async () => {
    const { ctx, sut } = setup();
    const { user } = await ctx.newUser();
    const { asset: cover } = await ctx.newAsset({ ownerId: user.id, deletedAt: new Date() });
    const { asset: kept } = await ctx.newAsset({ ownerId: user.id });
    const { asset: other } = await ctx.newAsset({ ownerId: user.id });
    const trashed = await sut.create({ ownerId: user.id, name: 'Rex', featuredAssetId: cover.id });
    const alone = await sut.create({ ownerId: user.id, name: 'Milo', featuredAssetId: cover.id });
    const untouched = await sut.create({ ownerId: user.id, name: 'Luna', featuredAssetId: kept.id });
    for (const [petId, assetId, state] of [
      [trashed.id, cover.id, PetObservationState.Confirmed],
      [trashed.id, kept.id, PetObservationState.Confirmed],
      [trashed.id, other.id, PetObservationState.Rejected],
      [alone.id, cover.id, PetObservationState.Confirmed],
    ] as const) {
      await sut.upsertObservation({ petId, assetId, state });
    }

    // kept.id was restored before this ran: a cover that is not in the Trash stays
    await sut.releaseTrashedCovers([cover.id, kept.id]);

    expect(await sut.getById(user.id, trashed.id)).toMatchObject({ featuredAssetId: kept.id });
    expect(await sut.getById(user.id, alone.id)).toMatchObject({ featuredAssetId: null });
    expect(await sut.getById(user.id, untouched.id)).toMatchObject({ featuredAssetId: kept.id });

    // restored, the only photo of a pet is its cover again; without ids every trashed cover moves
    await ctx.database.updateTable('asset').set({ deletedAt: null }).where('id', '=', cover.id).execute();
    await sut.fillCovers([cover.id]);
    expect(await sut.getById(user.id, alone.id)).toMatchObject({ featuredAssetId: cover.id });
    await ctx.database.updateTable('asset').set({ deletedAt: new Date() }).where('id', '=', cover.id).execute();
    await sut.releaseTrashedCovers();
    expect(await sut.getById(user.id, alone.id)).toMatchObject({ featuredAssetId: null });
  });

  it('replans a merge after waiting for a changed source decision instead of applying an old promotion', async () => {
    const { ctx, sut } = setup();
    const { user } = await ctx.newUser();
    const { asset } = await ctx.newAsset({ ownerId: user.id });
    const source = await sut.create({ ownerId: user.id, name: 'Source' });
    const target = await sut.create({ ownerId: user.id, name: 'Target' });
    const observation = await sut.upsertObservation({
      petId: source.id,
      assetId: asset.id,
      state: PetObservationState.Confirmed,
    });
    await sut.upsertObservation({ petId: target.id, assetId: asset.id, state: PetObservationState.Rejected });
    const { promise: entered, resolve: signalEntered } = Promise.withResolvers<void>();
    const { promise: held, resolve: release } = Promise.withResolvers<void>();
    let blockerPid = 0;
    const writer = defaultDatabase.transaction().execute(async (tx) => {
      blockerPid = (await sql<{ pid: number }>`SELECT pg_backend_pid() AS pid`.execute(tx)).rows[0].pid;
      await tx
        .updateTable('pet_observation')
        .set({ state: PetObservationState.Rejected })
        .where('id', '=', observation.id)
        .execute();
      signalEntered();
      await held;
    });
    let merging: Promise<unknown> | undefined;
    try {
      await Promise.race([entered, writer]);
      merging = sut.mergeInto(user.id, { sourceIds: [source.id], targetId: target.id });
      await vi.waitFor(
        async () => {
          const { rows } = await sql<{ waiting: number }>`
          SELECT count(*)::int AS waiting FROM pg_stat_activity
          WHERE datname=current_database() AND ${blockerPid}=ANY(pg_blocking_pids(pid))
        `.execute(defaultDatabase);
          expect(rows[0].waiting).toBeGreaterThan(0);
        },
        { timeout: 5000 },
      );
      release();
      await writer;
      await merging;
      expect(await sut.getObservations(user.id, target.id)).toEqual([
        expect.objectContaining({ petId: target.id, assetId: asset.id, state: PetObservationState.Rejected }),
      ]);
    } finally {
      release();
      await Promise.allSettled([writer, ...(merging ? [merging] : [])]);
    }
  });

  it('filters suppressed people from detail counts and returned observations', async () => {
    const { ctx, sut } = setup();
    const { user } = await ctx.newUser();
    const { person } = await ctx.newPerson({ ownerId: user.id });
    const { asset } = await ctx.newAsset({ ownerId: user.id });
    await ctx.newAssetFace({ assetId: asset.id, personGroupId: person.personGroupId });
    const pet = await sut.create({ ownerId: user.id, name: 'Biscuit' });
    await sut.upsertObservation({ petId: pet.id, assetId: asset.id, state: PetObservationState.Confirmed });
    const options = {
      hiddenContent: {
        userId: user.id,
        personIds: [person.personGroupId],
        petIds: [],
        tagIds: [],
        includeNsfw: false,
        scope: 'owned' as const,
      },
    };
    expect((await sut.getById(user.id, pet.id, options))!.assetCount).toBe(0);
    expect(await sut.getObservations(user.id, pet.id, options)).toEqual([]);
    expect((await sut.getById(user.id, pet.id))!.assetCount).toBe(1);
    expect(await sut.getObservations(user.id, pet.id)).toHaveLength(1);
  });

  it('leaves trashed photos out of detail counts and observations while preserving merge inputs', async () => {
    const { ctx, sut } = setup();
    const { user } = await ctx.newUser();
    const { asset } = await ctx.newAsset({ ownerId: user.id, deletedAt: new Date() });
    const pet = await sut.create({ ownerId: user.id, name: 'Biscuit' });
    await sut.upsertObservation({ petId: pet.id, assetId: asset.id, state: PetObservationState.Confirmed });
    expect((await sut.getById(user.id, pet.id))!.assetCount).toBe(0);
    expect((await sut.getAll(user.id, { withHidden: false }))[0].assetCount).toBe(0);
    expect(await sut.getObservations(user.id, pet.id)).toEqual([]);
    expect(await sut.getObservations(user.id, pet.id, { withLocked: true })).toHaveLength(1);
  });

  it('stores recognition runs and source revisions in the canonical schema', async () => {
    const { rows } = await sql<{
      name: string | null;
    }>`SELECT to_regclass('public.pet_recognition_run')::text AS name`.execute(defaultDatabase);
    expect(rows[0].name).toBe('pet_recognition_run');
    const columns = await sql<{ column_name: string }>`SELECT column_name FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = 'pet_observation'
      AND column_name IN ('sourceChecksum', 'staleAt') ORDER BY column_name`.execute(defaultDatabase);
    expect(columns.rows.map(({ column_name }) => column_name)).toEqual(['sourceChecksum', 'staleAt']);
  });

  describe('Locked media (FL-34)', () => {
    it("should count, list and propose Locked media only for its owner's elevated session", async () => {
      const { ctx, sut } = setup();
      const { user } = await ctx.newUser();
      const { asset: timeline } = await ctx.newAsset({ ownerId: user.id });
      const { asset: locked } = await ctx.newAsset({ ownerId: user.id, visibility: AssetVisibility.Locked });
      const pet = await sut.create({ ownerId: user.id, name: 'Biscuit' });
      for (const asset of [timeline, locked]) {
        await sut.upsertObservation({ petId: pet.id, assetId: asset.id, state: PetObservationState.Confirmed });
      }
      const lockedObservation = (await sut.getObservations(user.id, pet.id, { withLocked: true })).find(
        ({ assetId }) => assetId === locked.id,
      );

      const ordinary = {};
      const elevated = { lockedOwnerId: user.id };

      await expect(sut.getAll(user.id, { withHidden: false, ...ordinary })).resolves.toEqual([
        expect.objectContaining({ id: pet.id, assetCount: 1 }),
      ]);
      await expect(sut.getAll(user.id, { withHidden: false, ...elevated })).resolves.toEqual([
        expect.objectContaining({ id: pet.id, assetCount: 2 }),
      ]);
      await expect(sut.getById(user.id, pet.id, ordinary)).resolves.toEqual(expect.objectContaining({ assetCount: 1 }));

      const observed = async (options: { lockedOwnerId?: string }) =>
        (await sut.getObservations(user.id, pet.id, options)).map(({ assetId }) => assetId).sort();
      await expect(observed(ordinary)).resolves.toEqual([timeline.id]);
      await expect(observed(elevated)).resolves.toEqual([timeline.id, locked.id].sort());

      expect(lockedObservation).toBeDefined();
      await expect(sut.getObservationById(user.id, lockedObservation!.id, ordinary)).resolves.toBeUndefined();
      await expect(sut.getObservationById(user.id, lockedObservation!.id, elevated)).resolves.toEqual(
        expect.objectContaining({ assetId: locked.id }),
      );
    });
  });

  describe('source checksums (FL-58)', () => {
    it('records the original a decision was made on and flags only drawn regions once it is replaced', async () => {
      const { ctx, sut } = setup();
      const { user } = await ctx.newUser();
      const { asset } = await ctx.newAsset({ ownerId: user.id });
      const biscuit = await sut.create({ ownerId: user.id, name: 'Biscuit' });
      const rex = await sut.create({ ownerId: user.id, name: 'Rex' });
      const region = await sut.upsertObservation({
        petId: biscuit.id,
        assetId: asset.id,
        state: PetObservationState.Confirmed,
        source: PetObservationSource.Manual,
        boundingBoxX1: 10,
        boundingBoxY1: 10,
        boundingBoxX2: 100,
        boundingBoxY2: 100,
        imageWidth: 200,
        imageHeight: 200,
      });
      const whole = await sut.upsertObservation({
        petId: rex.id,
        assetId: asset.id,
        state: PetObservationState.Confirmed,
        source: PetObservationSource.Manual,
      });

      expect(Buffer.from(region.sourceChecksum!).equals(Buffer.from(asset.checksum))).toBe(true);
      await expect(sut.flagStaleRegions(asset.id)).resolves.toBe(0);

      const replaced = Buffer.from('a replaced original');
      await ctx.database.updateTable('asset').set({ checksum: replaced }).where('id', '=', asset.id).execute();
      await expect(sut.getOwnedAssetChecksum(user.id, asset.id)).resolves.toEqual(replaced);
      await expect(sut.flagStaleRegions(asset.id)).resolves.toBe(1);

      const after = await sut.getObservationsForAsset(user.id, asset.id);
      const flagged = after.find(({ id }) => id === region.id)!;
      expect(flagged.staleAt).not.toBeNull();
      // kept, not deleted, and the identity stays confirmed
      expect(flagged.state).toBe(PetObservationState.Confirmed);
      expect(after.find(({ id }) => id === whole.id)!.staleAt).toBeNull();

      // redrawing on the new original is a fresh, current decision
      const redrawn = await sut.upsertObservation({
        petId: biscuit.id,
        assetId: asset.id,
        state: PetObservationState.Confirmed,
        source: PetObservationSource.Manual,
        boundingBoxX1: 20,
        boundingBoxY1: 20,
        boundingBoxX2: 120,
        boundingBoxY2: 120,
        imageWidth: 200,
        imageHeight: 200,
      });
      expect(redrawn.staleAt).toBeNull();
      expect(Buffer.from(redrawn.sourceChecksum!).equals(replaced)).toBe(true);
    });

    it('never reads another account’s asset checksum', async () => {
      const { ctx, sut } = setup();
      const { user } = await ctx.newUser();
      const { user: other } = await ctx.newUser();
      const { asset } = await ctx.newAsset({ ownerId: other.id });

      await expect(sut.getOwnedAssetChecksum(user.id, asset.id)).resolves.toBeUndefined();
    });
  });

  describe('model reprocessing (FL-58)', () => {
    it('replaces only the model side when the revision changes; answered pairs stay answered', async () => {
      const { ctx, sut } = setup();
      const { user } = await ctx.newUser();
      const { asset } = await ctx.newAsset({ ownerId: user.id });
      const biscuit = await sut.create({ ownerId: user.id, name: 'Biscuit' });
      const rex = await sut.create({ ownerId: user.id, name: 'Rex' });
      const ignored = await sut.upsertObservation({
        petId: rex.id,
        assetId: asset.id,
        state: PetObservationState.Rejected,
        source: PetObservationSource.Review,
      });
      const manual = await sut.upsertObservation({
        petId: biscuit.id,
        assetId: asset.id,
        state: PetObservationState.Confirmed,
        source: PetObservationSource.Manual,
      });

      const [old] = await sut.replaceDetections(
        asset.id,
        [],
        [{ modelName: 'clip', modelRevision: 'clip-knn-0:clip' }],
      );
      await sut.upsertCandidates([{ detectionId: old.id, petId: rex.id, score: 0.8 }]);

      const stored = await sut.getDetectionsForAsset(asset.id);
      const [fresh] = await sut.replaceDetections(
        asset.id,
        stored.map(({ id }) => id),
        [{ modelName: 'clip', modelRevision: 'clip-knn-1:clip' }],
      );

      await expect(sut.getDetectionsForAsset(asset.id)).resolves.toEqual([
        expect.objectContaining({ id: fresh.id, modelRevision: 'clip-knn-1:clip' }),
      ]);
      // the candidate went with its detection; the durable decisions did not
      await expect(sut.getCandidates(user.id, 10)).resolves.toEqual([]);
      await expect(sut.getDecisionsForAsset(user.id, asset.id)).resolves.toEqual(
        expect.arrayContaining([
          expect.objectContaining({ petId: rex.id, state: PetObservationState.Rejected }),
          expect.objectContaining({ petId: biscuit.id, state: PetObservationState.Confirmed }),
        ]),
      );
      await expect(sut.getObservationById(user.id, ignored.id)).resolves.toBeDefined();
      await expect(sut.getObservationById(user.id, manual.id)).resolves.toMatchObject({
        source: PetObservationSource.Manual,
      });
      await expect(sut.getById(user.id, biscuit.id)).resolves.toMatchObject({ name: 'Biscuit' });
    });

    it('deletes only the answered pets’ proposals for a whole-photo detection', async () => {
      const { ctx, sut } = setup();
      const { user } = await ctx.newUser();
      const { asset } = await ctx.newAsset({ ownerId: user.id });
      const biscuit = await sut.create({ ownerId: user.id, name: 'Biscuit' });
      const rex = await sut.create({ ownerId: user.id, name: 'Rex' });
      const [detection] = await sut.replaceDetections(asset.id, [], [{ modelName: 'clip', modelRevision: 'r' }]);
      await sut.upsertCandidates([
        { detectionId: detection.id, petId: biscuit.id, score: 0.9 },
        { detectionId: detection.id, petId: rex.id, score: 0.75 },
      ]);

      await sut.deleteCandidates(detection.id, [biscuit.id]);

      await expect(sut.getCandidates(user.id, 10)).resolves.toEqual([expect.objectContaining({ petId: rex.id })]);
    });

    it('leaves answered pairs and photos with a confirmed pet out before the limit (FL-712)', async () => {
      const { ctx, sut } = setup();
      const { user } = await ctx.newUser();
      const { asset: matched } = await ctx.newAsset({ ownerId: user.id });
      const { asset: rejected } = await ctx.newAsset({ ownerId: user.id });
      const { asset: open } = await ctx.newAsset({ ownerId: user.id });
      const biscuit = await sut.create({ ownerId: user.id, name: 'Biscuit' });
      const rex = await sut.create({ ownerId: user.id, name: 'Rex' });
      await sut.upsertObservation({ petId: biscuit.id, assetId: matched.id, state: PetObservationState.Confirmed });
      await sut.upsertObservation({ petId: biscuit.id, assetId: rejected.id, state: PetObservationState.Rejected });
      for (const asset of [matched, rejected, open]) {
        const [detection] = await sut.replaceDetections(asset.id, [], [{ modelName: 'clip', modelRevision: 'r' }]);
        await sut.upsertCandidates([
          { detectionId: detection.id, petId: biscuit.id, score: 0.9 },
          { detectionId: detection.id, petId: rex.id, score: 0.8 },
        ]);
      }

      const left = await sut.getCandidates(user.id, 3);

      expect(left.map(({ assetId, petId }) => `${assetId}:${petId}`).sort()).toEqual(
        [`${rejected.id}:${rex.id}`, `${open.id}:${biscuit.id}`, `${open.id}:${rex.id}`].sort(),
      );
    });
  });

  it('leaves a placed animal’s proposals out before the limit once that animal was named (FL-1880)', async () => {
    const { ctx, sut } = setup();
    const { user } = await ctx.newUser();
    const { asset } = await ctx.newAsset({ ownerId: user.id });
    const biscuit = await sut.create({ ownerId: user.id, name: 'Biscuit' });
    const rex = await sut.create({ ownerId: user.id, name: 'Rex' });
    const box = (x1: number, x2: number) => ({
      boundingBoxX1: x1,
      boundingBoxY1: 100,
      boundingBoxX2: x2,
      boundingBoxY2: 700,
      imageWidth: 1440,
      imageHeight: 1080,
    });
    const [left, right] = await sut.replaceDetections(
      asset.id,
      [],
      [
        { modelName: 'pets', modelRevision: 'r', ...box(100, 600) },
        { modelName: 'pets', modelRevision: 'r', ...box(800, 1400) },
      ],
    );
    await sut.upsertCandidates([
      { detectionId: left.id, petId: rex.id, score: 0.7 },
      { detectionId: right.id, petId: rex.id, score: 0.8 },
    ]);
    // the owner drew the left animal as Biscuit, on a preview half the size
    await sut.upsertObservation({
      petId: biscuit.id,
      assetId: asset.id,
      state: PetObservationState.Confirmed,
      source: PetObservationSource.Manual,
      boundingBoxX1: 60,
      boundingBoxY1: 50,
      boundingBoxX2: 300,
      boundingBoxY2: 350,
      imageWidth: 720,
      imageHeight: 540,
    });

    await expect(sut.getCandidates(user.id, 1)).resolves.toEqual([
      expect.objectContaining({ detectionId: right.id, petId: rex.id }),
    ]);
  });

  describe('recognition runs (FL-58)', () => {
    it('follows one owner’s run from start to completion, and a restart replaces it', async () => {
      const { ctx, sut } = setup();
      const { user } = await ctx.newUser();

      const run = await sut.startRun(user.id, 'local');
      expect(run).toMatchObject({ ownerId: user.id, status: PetRecognitionRunStatus.Queued });
      await sut.setRunAssets(run.id, 2);
      await sut.recordRunProgress(run.id, 1);
      await expect(sut.getRun(user.id)).resolves.toMatchObject({
        status: PetRecognitionRunStatus.Running,
        processedCount: 1,
        proposalCount: 1,
      });
      await sut.recordRunProgress(run.id, 0);
      await expect(sut.getRun(user.id)).resolves.toMatchObject({
        status: PetRecognitionRunStatus.Completed,
        processedCount: 2,
      });
      await expect(sut.isRunActive(run.id)).resolves.toBe(false);

      const again = await sut.startRun(user.id, 'lan');
      expect(again.id).not.toBe(run.id);
      await expect(sut.isRunActive(again.id)).resolves.toBe(true);
    });

    it('stops counting a cancelled run', async () => {
      const { ctx, sut } = setup();
      const { user } = await ctx.newUser();
      const run = await sut.startRun(user.id, null);
      await sut.setRunAssets(run.id, 5);

      await expect(sut.cancelRun(user.id)).resolves.toMatchObject({ status: PetRecognitionRunStatus.Cancelled });
      await sut.recordRunProgress(run.id, 3);

      await expect(sut.isRunActive(run.id)).resolves.toBe(false);
      await expect(sut.getRun(user.id)).resolves.toMatchObject({ processedCount: 0, proposalCount: 0 });
    });

    it('rolls back canonical run setup and counters with the caller transaction', async () => {
      const { ctx, sut } = setup();
      const { user } = await ctx.newUser();
      const run = await sut.startRun(user.id, 'local');
      await sut.setRunAssets(run.id, 3);
      await expect(
        defaultDatabase.transaction().execute((tx) =>
          publicationTransaction.run(tx, async () => {
            const writer = new PetRepository(tx, LoggingRepository.create());
            const replacement = await writer.startRun(user.id, 'lan');
            await writer.setRunAssets(replacement.id, 9);
            throw new Error('setup interrupted');
          }),
        ),
      ).rejects.toThrow('setup interrupted');
      await expect(sut.getRun(user.id)).resolves.toMatchObject({
        id: run.id,
        assetCount: 3,
        processedCount: 0,
        status: PetRecognitionRunStatus.Running,
      });
    });
  });
});
