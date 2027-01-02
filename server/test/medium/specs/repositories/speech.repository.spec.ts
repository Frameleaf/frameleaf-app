import { Kysely, sql } from 'kysely';
import { randomUUID } from 'node:crypto';
import {
  AssetLockReason,
  AssetStatus,
  AssetType,
  MediaOperationDestination,
  MediaOperationKind,
  MediaOperationStatus,
  PetObservationState,
  StudioExportVersionState,
  UserMetadataKey,
} from 'src/enum.js';
import { AssetRepository } from 'src/repositories/asset.repository.js';
import { ConfigRepository } from 'src/repositories/config.repository.js';
import { DatabaseRepository } from 'src/repositories/database.repository.js';
import { LoggingRepository } from 'src/repositories/logging.repository.js';
import { MediaOperationRepository } from 'src/repositories/media-operation.repository.js';
import { SpeechRepository } from 'src/repositories/speech.repository.js';
import { DB } from 'src/schema/index.js';
import { BaseService } from 'src/services/base.service.js';
import { SpeechService } from 'src/services/speech.service.js';
import { hiddenByOwnerRules } from 'src/utils/database.js';
import { speechQuery } from 'src/utils/speech.js';
import { newMediumService } from 'test/medium.factory.js';
import { factory } from 'test/small.factory.js';
import { getKyselyDB } from 'test/utils.js';

let db: Kysely<DB>;
let repository: SpeechRepository;
let operations: MediaOperationRepository;
beforeAll(async () => {
  db = await getKyselyDB();
  repository = new SpeechRepository(db);
  operations = new MediaOperationRepository(db);
});
afterAll(async () => {
  await db?.destroy();
});
afterEach(async () => {
  await db.deleteFrom('media_operation').execute();
});
const fingerprint = 'a'.repeat(64);
const setup = async () => {
  const { ctx } = newMediumService(BaseService, { database: db, real: [], mock: [LoggingRepository] });
  const { user } = await ctx.newUser();
  const auth = factory.auth({ user: { id: user.id } });
  const settings = {
    expectedGeneration: null,
    enabled: true,
    scope: 'library' as const,
    albumIds: [],
    destinationId: randomUUID(),
  };
  const saved = await repository.configure(user.id, settings);
  await repository.setModel(user.id, saved.generation, fingerprint);
  const asset = async (extra = {}) => (await ctx.newAsset({ ownerId: user.id, type: AssetType.Video, ...extra })).asset;
  const search = (query = 'hello', extra = {}) =>
    repository.search(auth, { query, size: 25, ...extra }, speechQuery(query));
  return { ctx, user, auth, settings: { ...settings, expectedGeneration: saved.generation }, asset, search };
};
const claim = () =>
  operations.claimNext({ kinds: [MediaOperationKind.SpeechTranscription], workerId: 'speech-test', leaseMs: 60_000 });
const complete = async (words = ['hello', 'world']) => {
  const held = (await claim())!;
  expect(held).toBeDefined();
  expect(
    await repository.saveChunk(
      held.operation,
      held.claimToken,
      0,
      words.map((text, i) => ({ text, startMs: i * 100, endMs: i * 100 + 90 })),
      'whisper-small',
      'en',
    ),
  ).toBe(true);
  expect(await operations.beginValidation(held.operation.id, held.claimToken, true)).toBe(true);
  expect(await repository.publish(held.operation, held.claimToken, 'whisper-small', 'en')).toBe(true);
  return held;
};

it('invalidates the real speech owners when the system trashes photos, without an empty UUID query', async () => {
  const owners = [await setup(), await setup()];
  const assets = [];
  for (const owner of [owners[0], owners[0], owners[1]]) {
    const asset = await owner.asset();
    assets.push(asset);
    await repository.reconcile(owner.user.id);
    await complete();
    expect((await owner.search()).total).toBeGreaterThan(0);
  }
  const websocket = { clientSend: vi.fn() };
  const speech = new SpeechService(
    repository,
    operations,
    undefined as never,
    undefined as never,
    undefined as never,
    undefined as never,
    undefined as never,
    { setContext: vi.fn() } as never,
    websocket as never,
  );
  const ids = assets.map(({ id }) => id);
  await db
    .updateTable('speech_settings')
    .set({ cursor: randomUUID(), nextScanAt: new Date(Date.now() + 86_400_000) })
    .where(
      'ownerId',
      'in',
      owners.map(({ user }) => user.id),
    )
    .execute();
  await db
    .updateTable('asset')
    .set({ deletedAt: new Date(), status: AssetStatus.Trashed })
    .where('id', 'in', ids)
    .execute();
  await speech.onAssetTrashAll({ userId: '', assetIds: ids });
  expect(websocket.clientSend).toHaveBeenCalledTimes(2);
  const woken = new Date();
  for (const owner of owners) {
    expect(websocket.clientSend).toHaveBeenCalledWith('on_speech_index_change', owner.user.id);
    // Waking schedules a scan now and keeps the backfill cursor.
    expect((await repository.settings(owner.user.id))!.nextScanAt.getTime()).toBeLessThanOrEqual(woken.getTime());
    expect((await owner.search()).total).toBe(0);
    await repository.reconcile(owner.user.id);
  }
  // Trash hides retained transcripts; permanent asset deletion still cascades all stored quotes.
  expect(await db.selectFrom('speech_transcript').select('assetId').where('assetId', 'in', ids).execute()).toHaveLength(
    3,
  );
  await db.deleteFrom('asset').where('id', 'in', ids).execute();
  for (const table of ['speech_transcript', 'speech_window', 'speech_checkpoint'] as const) {
    expect(await db.selectFrom(table).select('assetId').where('assetId', 'in', ids).execute()).toEqual([]);
  }
  websocket.clientSend.mockClear();
  await speech.onAssetTrashAll({ userId: owners[0].user.id, assetIds: [assets[0].id] });
  expect(websocket.clientSend).toHaveBeenCalledExactlyOnceWith('on_speech_index_change', owners[0].user.id);
  websocket.clientSend.mockClear();
  await expect(speech.onAssetTrashAll({ userId: '', assetIds: ids })).resolves.toBeUndefined();
  expect(websocket.clientSend).not.toHaveBeenCalled();
});

it('keeps staging private, publishes empty success, groups exact phrase hits and pages videos with an exact total', async () => {
  const f = await setup();
  for (let i = 0; i < 4; i++) await f.asset();
  await Promise.all([repository.reconcile(f.user.id), repository.reconcile(f.user.id)]);
  expect(await f.search()).toMatchObject({ total: 0, items: [] });
  await complete();
  await complete();
  await complete();
  await complete([]);
  const first = await f.search('"hello world"', { size: 2 });
  expect(first.total).toBe(3);
  expect(first.items).toHaveLength(2);
  expect(first.items[0].hits).toEqual([{ text: 'hello world', startMs: 0, endMs: 190 }]);
  const next = await f.search('"hello world"', { size: 2, cursor: first.nextCursor });
  expect(next.total).toBe(3);
  expect(next.items).toHaveLength(1);
  expect(next.nextCursor).toBeNull();
  expect(new Set([...first.items, ...next.items].map((i) => i.asset.id)).size).toBe(3);
  await expect(f.search('world', { cursor: first.nextCursor })).rejects.toThrow('Search changed');
  expect((await f.search('"world hello"')).total).toBe(0);
  expect(await repository.status(f.user.id)).toMatchObject({ indexed: 4, pending: 0 });
  await db.deleteFrom('media_operation').execute();
  expect(await repository.status(f.user.id)).toMatchObject({ indexed: 4 });
});

it('enforces live owner, Locked, trash, checksum and scope checks on results and publication', async () => {
  const f = await setup();
  const a = await f.asset();
  await repository.reconcile(f.user.id);
  await complete();
  expect((await f.search()).total).toBe(1);
  await db
    .insertInto('asset_lock')
    .values({ assetId: a.id, reason: AssetLockReason.Marked, lockedBy: f.user.id, previousVisibility: null })
    .execute();
  expect((await f.search()).total).toBe(0);
  await db.deleteFrom('asset_lock').where('assetId', '=', a.id).execute();
  await db.updateTable('asset').set({ deletedAt: new Date() }).where('id', '=', a.id).execute();
  expect((await f.search()).total).toBe(0);
  await db
    .updateTable('asset')
    .set({ deletedAt: null, checksum: Buffer.from('different') })
    .where('id', '=', a.id)
    .execute();
  expect((await f.search()).total).toBe(0);
  await repository.reconcile(f.user.id);
  const held = (await claim())!;
  await repository.configure(f.user.id, { ...f.settings, enabled: false });
  expect(await repository.publish(held.operation, held.claimToken, 'whisper-small', 'en')).toBe(false);
  expect((await f.search()).total).toBe(0);
});

it('keeps finished transcripts when another computer uses the same model, and listens to the rest again', async () => {
  const f = await setup();
  await f.asset();
  await repository.reconcile(f.user.id);
  await complete();
  await f.asset();
  await repository.reconcile(f.user.id);
  const unfinished = (await claim())!;
  await operations.fail(unfinished.operation.id, unfinished.claimToken, {
    errorCode: 'speech_failed',
    error: 'failed',
  });

  const choose = async (expectedGeneration: string, model: string) => {
    const saved = await repository.configure(f.user.id, {
      ...f.settings,
      expectedGeneration,
      destinationId: randomUUID(),
    });
    await repository.setModel(f.user.id, saved.generation, model);
    return saved.generation;
  };
  const generation = await choose(f.settings.expectedGeneration, fingerprint);
  expect((await f.search()).total).toBe(1);
  expect(await repository.reconcile(f.user.id)).toBe(1);
  expect(await repository.status(f.user.id)).toMatchObject({ indexed: 1, pending: 1, failed: 0 });

  // another model hears differently: nothing it did not write is searched
  await choose(generation, 'b'.repeat(64));
  expect((await f.search()).total).toBe(0);
  expect(await repository.reconcile(f.user.id)).toBe(2);
});

it('fences purge against stale chunks and publication and never resurrects purged data', async () => {
  const f = await setup();
  await f.asset();
  await repository.reconcile(f.user.id);
  const held = (await claim())!;
  await repository.saveChunk(
    held.operation,
    held.claimToken,
    0,
    [{ text: 'secret', startMs: 0, endMs: 100 }],
    'whisper-small',
    'en',
  );
  await repository.configure(f.user.id, { ...f.settings, enabled: false }, true);
  expect(await repository.saveChunk(held.operation, held.claimToken, 1, [], 'whisper-small', 'en')).toBe(false);
  expect(await repository.publish(held.operation, held.claimToken, 'whisper-small', 'en')).toBe(false);
  expect(await db.selectFrom('speech_transcript').selectAll().where('ownerId', '=', f.user.id).execute()).toEqual([]);
  expect(await repository.settings(f.user.id)).toMatchObject({ enabled: false });
});

it('starts an operation again with another model, but only for its holder', async () => {
  const f = await setup();
  await f.asset();
  await repository.reconcile(f.user.id);
  const { operation, claimToken } = (await claim())!;
  const save = (model: string) =>
    repository.saveChunk(operation, claimToken, 0, [{ text: 'hello', startMs: 0, endMs: 100 }], model, 'en');
  await save('whisper-small');
  expect(await repository.restart(operation, randomUUID())).toBe(false);
  expect(await repository.checkpoint(operation.id)).toMatchObject({ model: 'whisper-small' });

  expect(await repository.restart(operation, claimToken)).toBe(true);
  expect(await repository.checkpoint(operation.id)).toBeUndefined();
  expect(await save('parakeet-auto')).toBe(true);
});

it('requires actual album ownership and live membership, not editor access', async () => {
  const f = await setup();
  const { user: other } = await f.ctx.newUser();
  const { album } = await f.ctx.newAlbum({ ownerId: other.id });
  await expect(
    repository.configure(f.user.id, { ...f.settings, scope: 'albums', albumIds: [album.id] }),
  ).rejects.toThrow('albums you own');
  const { album: own } = await f.ctx.newAlbum({ ownerId: f.user.id });
  const a = await f.asset();
  await db.insertInto('album_asset').values({ albumId: own.id, assetId: a.id }).execute();
  const saved = await repository.configure(f.user.id, { ...f.settings, scope: 'albums', albumIds: [own.id] });
  await repository.setModel(f.user.id, saved.generation, fingerprint);
  await repository.reconcile(f.user.id);
  await complete();
  expect((await f.search()).total).toBe(1);
  await db.deleteFrom('album_asset').where('albumId', '=', own.id).where('assetId', '=', a.id).execute();
  expect((await f.search()).total).toBe(0);
});

it('resumes chunk checkpoints with cross-chunk phrases and rejects expired claims', async () => {
  const f = await setup();
  await f.asset();
  await repository.reconcile(f.user.id);
  const held = (await claim())!;
  await repository.saveChunk(
    held.operation,
    held.claimToken,
    0,
    [{ text: 'hello', startMs: 299_900, endMs: 300_000 }],
    'whisper-small',
    'en',
  );
  expect(await repository.checkpoint(held.operation.id)).toMatchObject({ nextChunk: 1 });
  await repository.saveChunk(
    held.operation,
    held.claimToken,
    1,
    [{ text: 'world', startMs: 300_010, endMs: 300_100 }],
    'whisper-small',
    'en',
  );
  await operations.beginValidation(held.operation.id, held.claimToken, true);
  expect(await repository.publish(held.operation, held.claimToken, 'whisper-small', 'en')).toBe(true);
  expect((await f.search('"hello world"')).items[0].hits[0]).toMatchObject({ startMs: 299_900, endMs: 300_100 });
  await f.asset();
  await repository.reconcile(f.user.id);
  const expired = (await claim())!;
  await db
    .updateTable('media_operation')
    .set({ claimExpiresAt: sql<Date>`now()-interval '1 second'` })
    .where('id', '=', expired.operation.id)
    .execute();
  expect(await repository.saveChunk(expired.operation, expired.claimToken, 0, [], 'whisper-small', 'en')).toBe(false);
  expect(await repository.publish(expired.operation, expired.claimToken, 'whisper-small', 'en')).toBe(false);
});

it('CAS rejects a late widening PUT and stale purge after a newer disable', async () => {
  const f = await setup();
  const disabled = await repository.configure(f.user.id, { ...f.settings, enabled: false });
  await expect(repository.configure(f.user.id, f.settings)).rejects.toThrow('Speech settings changed');
  await expect(
    repository.configure(f.user.id, { expectedGeneration: f.settings.expectedGeneration }, true),
  ).rejects.toThrow('Speech settings changed');
  const writes = await Promise.allSettled([
    repository.configure(f.user.id, { ...f.settings, expectedGeneration: disabled.generation, enabled: true }),
    repository.configure(f.user.id, { ...f.settings, expectedGeneration: disabled.generation, enabled: false }),
  ]);
  expect(writes.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
  expect(writes.filter((r) => r.status === 'rejected')).toHaveLength(1);
});

it('traverses every repeated occurrence beyond 100 windows with no duplicate overlap and rejects old generations', async () => {
  const f = await setup();
  const a = await f.asset();
  await repository.reconcile(f.user.id);
  await complete(Array.from({ length: 7000 }, () => 'hello'));
  let page = await f.search('hello', { assetId: a.id });
  expect(page.items[0].hitsTotal).toBe(7000);
  const seen = new Set<number>();
  // Take the first two pages and a signed server cursor near the tail via real traversal.
  for (let i = 0; i < 350; i++) {
    const item = page.items[0];
    for (const hit of item.hits) {
      expect(seen.has(hit.startMs)).toBe(false);
      seen.add(hit.startMs);
    }
    if (!item.nextHitCursor) break;
    page = await f.search('hello', { assetId: a.id, hitCursor: item.nextHitCursor });
  }
  expect(seen.size).toBe(7000);
  expect(seen.has(699_900)).toBe(true);
  const first = await f.search('hello', { assetId: a.id });
  await repository.configure(f.user.id, { ...f.settings, enabled: true });
  await expect(f.search('hello', { assetId: a.id, hitCursor: first.items[0].nextHitCursor })).rejects.toThrow(
    'Search changed',
  );
}, 120_000);

it('rejects malformed video UUIDs and bounded occurrence cursors with controlled 400 responses', async () => {
  const f = await setup();
  await f.asset();
  await f.asset();
  await repository.reconcile(f.user.id);
  await complete(Array.from({ length: 21 }, () => 'hello'));
  await complete(Array.from({ length: 21 }, () => 'hello'));
  const first = await f.search('hello', { size: 1 });
  const alter = (cursor: string, fields: object) =>
    Buffer.from(
      JSON.stringify({
        ...JSON.parse(Buffer.from(cursor, 'base64url').toString()),
        ...fields,
      }),
    ).toString('base64url');
  await expect(
    f.search('hello', { size: 1, cursor: alter(first.nextCursor!, { after: '-'.repeat(36) }) }),
  ).rejects.toMatchObject({ status: 400, message: 'Invalid video cursor' });
  const item = first.items[0];
  for (const fields of [
    { transcriptId: '-'.repeat(36) },
    { assetId: '-'.repeat(36) },
    { startMs: -1 },
    { startMs: 1.5 },
    { endMs: Number.MAX_SAFE_INTEGER + 1 },
    { startMs: 3, endMs: 2 },
  ]) {
    await expect(
      f.search('hello', { size: 1, assetId: item.asset.id, hitCursor: alter(item.nextHitCursor!, fields) }),
    ).rejects.toMatchObject({ status: 400, message: 'Invalid occurrence cursor' });
  }
});

it('returns typed stale-cursor conflict after disable for both cursor kinds', async () => {
  const f = await setup();
  await f.asset();
  await f.asset();
  await repository.reconcile(f.user.id);
  await complete(Array.from({ length: 25 }, () => 'hello'));
  await complete();
  const first = await f.search('hello', { size: 1 });
  await repository.configure(f.user.id, { ...f.settings, enabled: false });
  for (const extra of [
    { cursor: first.nextCursor },
    { assetId: first.items[0].asset.id, hitCursor: first.items[0].nextHitCursor ?? first.nextCursor },
  ]) {
    try {
      await f.search('hello', extra);
      throw new Error('Expected conflict');
    } catch (error) {
      expect((error as { getResponse: () => unknown }).getResponse()).toMatchObject({
        statusCode: 409,
        code: 'speech_cursor_stale',
      });
    }
  }
  expect((await f.search()).total).toBe(0);
});

it('rechecks suppression and ownership without trusting captured authentication filters', async () => {
  const f = await setup();
  const a = await f.asset();
  await repository.reconcile(f.user.id);
  await complete();
  const { tag } = await f.ctx.newTag({ userId: f.user.id, value: 'private' });
  await f.ctx.newTagAsset({ tagIds: [tag.id], assetIds: [a.id] });
  await db
    .insertInto('user_metadata')
    .values({
      userId: f.user.id,
      key: UserMetadataKey.Preferences,
      value: { privacy: { suppression: { tagIds: [tag.id], personIds: [], petIds: [], scope: 'owned' } } },
    })
    .execute();
  expect((await f.search()).total).toBe(0);
  expect(await repository.status(f.user.id)).toMatchObject({ indexed: 0 });
  await db.deleteFrom('user_metadata').where('userId', '=', f.user.id).execute();
  expect((await f.search()).total).toBe(1);
  const { user: other } = await f.ctx.newUser();
  await db.updateTable('asset').set({ ownerId: other.id }).where('id', '=', a.id).execute();
  expect((await f.search()).total).toBe(0);
});

it('serializes purge racing publication so no completed or staged text survives', async () => {
  const f = await setup();
  await f.asset();
  await repository.reconcile(f.user.id);
  const held = (await claim())!;
  await repository.saveChunk(
    held.operation,
    held.claimToken,
    0,
    [{ text: 'hello', startMs: 0, endMs: 100 }],
    'whisper-small',
    'en',
  );
  await operations.beginValidation(held.operation.id, held.claimToken, true);
  await Promise.all([
    repository.publish(held.operation, held.claimToken, 'whisper-small', 'en'),
    repository.configure(f.user.id, { expectedGeneration: f.settings.expectedGeneration }, true),
  ]);
  expect((await f.search()).total).toBe(0);
  expect(
    await db.selectFrom('speech_window').selectAll().where('operationId', '=', held.operation.id).execute(),
  ).toEqual([]);
  expect(
    await db.selectFrom('speech_checkpoint').selectAll().where('operationId', '=', held.operation.id).execute(),
  ).toEqual([]);
});

it.each(['chunk', 'publication'] as const)(
  'serializes first preferences insertion against %s in both lock orders',
  async (stage) => {
    const database = new DatabaseRepository(db, LoggingRepository.create(), new ConfigRepository());
    for (const writerFirst of [true, false]) {
      const f = await setup();
      const asset = await f.asset();
      const { tag } = await f.ctx.newTag({ userId: f.user.id, value: 'private' });
      await f.ctx.newTagAsset({ tagIds: [tag.id], assetIds: [asset.id] });
      expect(await db.selectFrom('user_metadata').selectAll().where('userId', '=', f.user.id).execute()).toEqual([]);
      await repository.reconcile(f.user.id);
      const held = (await claim())!;
      const save = () =>
        repository.saveChunk(
          held.operation,
          held.claimToken,
          0,
          [{ text: 'hello', startMs: 0, endMs: 100 }],
          'whisper-small',
          'en',
        );
      if (stage === 'publication') {
        expect(await save()).toBe(true);
        await operations.beginValidation(held.operation.id, held.claimToken, true);
      }
      const publish =
        stage === 'chunk' ? save : () => repository.publish(held.operation, held.claimToken, 'whisper-small', 'en');
      const entered = Promise.withResolvers<number>();
      const release = Promise.withResolvers<void>();
      const source = repository.source.bind(repository);
      const spy = vi.spyOn(repository, 'source').mockImplementation(async (...args) => {
        const result = await source(...args);
        if (!writerFirst) {
          const { rows } = await sql<{ pid: number }>`SELECT pg_backend_pid() AS pid`.execute(args[2]!);
          entered.resolve(rows[0].pid);
          await release.promise;
        }
        return result;
      });
      const write = () =>
        database.withUserPreferencesLock(f.user.id, async (tx) => {
          await tx
            .insertInto('user_metadata')
            .values({
              userId: f.user.id,
              key: UserMetadataKey.Preferences,
              value: { privacy: { suppression: { tagIds: [tag.id], personIds: [], petIds: [], scope: 'owned' } } },
            })
            .execute();
          if (writerFirst) {
            const { rows } = await sql<{ pid: number }>`SELECT pg_backend_pid() AS pid`.execute(tx);
            entered.resolve(rows[0].pid);
            await release.promise;
          }
        });
      const first = writerFirst ? write() : publish();
      const blocker = await entered.promise;
      const second = writerFirst ? publish() : write();
      try {
        // Observe PostgreSQL's real lock wait, rather than infer serialization from a timer.
        await vi.waitFor(
          async () => {
            const { rows } = await sql<{ blocked: boolean }>`SELECT EXISTS (
            SELECT 1 FROM pg_stat_activity WHERE ${blocker} = ANY(pg_blocking_pids(pid))
          ) AS blocked`.execute(db);
            expect(rows[0].blocked).toBe(true);
          },
          { timeout: 2000 },
        );
      } finally {
        release.resolve();
        await Promise.allSettled([first, second]);
        spy.mockRestore();
      }
      await Promise.all([first, second]);
      expect(await (writerFirst ? second : first)).toBe(!writerFirst);
      expect((await f.search()).total).toBe(0);
      if (stage === 'chunk') {
        // No checkpoint may be created after the privacy writer wins.
        const rows = await db
          .selectFrom('speech_checkpoint')
          .selectAll()
          .where('operationId', '=', held.operation.id)
          .execute();
        expect(rows).toHaveLength(writerFirst ? 0 : 1);
      } else {
        const row = await db
          .selectFrom('speech_transcript')
          .select('completedAt')
          .where('assetId', '=', asset.id)
          .executeTakeFirstOrThrow();
        expect(row.completedAt !== null).toBe(!writerFirst);
      }
      await db.deleteFrom('media_operation').execute();
    }
  },
);

it('rejects stale model identities and makes explicit retry create a newly fenced operation', async () => {
  const f = await setup();
  await f.asset();
  await repository.reconcile(f.user.id);
  const held = (await claim())!;
  await operations.fail(
    held.operation.id,
    held.claimToken,
    { errorCode: 'speech_failed', error: 'synthetic' },
    { retry: false },
  );
  await repository.retry(f.user.id, f.settings.expectedGeneration);
  await repository.reconcile(f.user.id);
  const retry = (await claim())!;
  expect(retry.operation.id).not.toBe(held.operation.id);
  expect(await repository.publish(held.operation, held.claimToken, 'whisper-small', 'en')).toBe(false);
  await repository.setModel(f.user.id, f.settings.expectedGeneration, 'b'.repeat(64));
  expect(await repository.saveChunk(retry.operation, retry.claimToken, 0, [], 'whisper-small', 'en')).toBe(false);
});

it('finds smart-quoted phrases and CJK input across ASR word and checkpoint boundaries', async () => {
  const f = await setup();
  await f.asset();
  await repository.reconcile(f.user.id);
  const held = (await claim())!;
  await repository.saveChunk(
    held.operation,
    held.claimToken,
    0,
    [{ text: '北', startMs: 299_900, endMs: 300_000 }],
    'whisper-small',
    'zh',
  );
  await repository.saveChunk(
    held.operation,
    held.claimToken,
    1,
    [
      { text: '京', startMs: 300_010, endMs: 300_100 },
      { text: 'hello', startMs: 300_200, endMs: 300_300 },
      { text: 'world', startMs: 300_400, endMs: 300_500 },
    ],
    'whisper-small',
    'zh',
  );
  await operations.beginValidation(held.operation.id, held.claimToken, true);
  await repository.publish(held.operation, held.claimToken, 'whisper-small', 'zh');
  expect((await f.search('北京')).items[0].hits[0]).toMatchObject({
    text: '北京 hello world',
    startMs: 299_900,
    endMs: 300_100,
  });
  expect((await f.search('京北')).total).toBe(0);
  expect((await f.search('“hello world”')).total).toBe(1);
  expect((await f.search('“world hello”')).total).toBe(0);
});

it('retains late positions beyond PostgreSQL limits and enforces actual UTF-8 lexeme bounds', async () => {
  const f = await setup();
  await f.asset();
  await repository.reconcile(f.user.id);
  await complete(Array.from({ length: 17_000 }, (_, i) => (i === 16_447 ? 'late' : i === 16_448 ? 'marker' : 'again')));
  expect((await f.search('"late marker"')).items[0].hits[0]).toMatchObject({ startMs: 1_644_700, endMs: 1_644_890 });
  const g = await setup();
  await g.asset();
  await repository.reconcile(g.user.id);
  await complete(['é'.repeat(1023)]);
  expect((await g.search('é'.repeat(1023))).total).toBe(1);
  expect(() => speechQuery('é'.repeat(1024))).toThrow('64 words');
});

it('disables and fences active work after scope ownership is revoked', async () => {
  const f = await setup();
  const { album } = await f.ctx.newAlbum({ ownerId: f.user.id });
  const saved = await repository.configure(f.user.id, { ...f.settings, scope: 'albums', albumIds: [album.id] });
  const asset = await f.asset();
  await db.insertInto('album_asset').values({ albumId: album.id, assetId: asset.id }).execute();
  await repository.setModel(f.user.id, saved.generation, fingerprint);
  await repository.reconcile(f.user.id);
  const held = (await claim())!;
  await db.deleteFrom('album_user').where('albumId', '=', album.id).execute();
  const disabled = await repository.configure(f.user.id, {
    ...f.settings,
    enabled: false,
    scope: 'albums',
    albumIds: [album.id],
    expectedGeneration: saved.generation,
  });
  expect(disabled.enabled).toBe(false);
  expect(await repository.publish(held.operation, held.claimToken, 'whisper-small', 'en')).toBe(false);
  expect((await operations.getForWorker(held.operation.id))?.status).toBe('cancelling');
  expect(disabled.generation).not.toBe(saved.generation);
  await expect(
    repository.configure(f.user.id, {
      ...f.settings,
      scope: 'albums',
      albumIds: [album.id],
      expectedGeneration: disabled.generation,
    }),
  ).rejects.toThrow('albums you own');
});

it('retries an incomplete transcript after operation retention removes its terminal job', async () => {
  const f = await setup();
  await f.asset();
  await repository.reconcile(f.user.id);
  const held = (await claim())!;
  await operations.fail(
    held.operation.id,
    held.claimToken,
    { errorCode: 'speech_failed', error: 'synthetic' },
    { retry: false },
  );
  await db.deleteFrom('media_operation').where('id', '=', held.operation.id).execute();
  await repository.retry(f.user.id, f.settings.expectedGeneration);
  await repository.reconcile(f.user.id);
  expect((await claim())?.operation.id).toBeDefined();
});

it('rejects occurrence continuation after the completed transcript is replaced', async () => {
  const f = await setup();
  const asset = await f.asset();
  await repository.reconcile(f.user.id);
  await complete(Array.from({ length: 25 }, () => 'hello'));
  const before = (await f.search()).items[0];
  expect(before.nextHitCursor).toBeTruthy();
  await db
    .updateTable('asset')
    .set({ checksum: Buffer.from(randomUUID()) })
    .where('id', '=', asset.id)
    .execute();
  await repository.wake(f.user.id);
  await repository.reconcile(f.user.id);
  await complete(Array.from({ length: 25 }, () => 'hello'));
  await expect(f.search('hello', { assetId: asset.id, hitCursor: before.nextHitCursor })).rejects.toMatchObject({
    response: { code: 'speech_cursor_stale' },
  });
});

it('keeps a boundary phrase when ASR emits standalone punctuation between its words', async () => {
  const f = await setup();
  await f.asset();
  await repository.reconcile(f.user.id);
  const held = (await claim())!;
  await repository.saveChunk(
    held.operation,
    held.claimToken,
    0,
    [
      { text: 'hello', startMs: 0, endMs: 100 },
      ...Array.from({ length: 65 }, (_, i) => ({ text: '.', startMs: 101 + i, endMs: 102 + i })),
    ],
    'whisper-small',
    'en',
  );
  await repository.saveChunk(
    held.operation,
    held.claimToken,
    1,
    [{ text: ' world', startMs: 200, endMs: 300 }],
    'whisper-small',
    'en',
  );
  await operations.beginValidation(held.operation.id, held.claimToken, true);
  await repository.publish(held.operation, held.claimToken, 'whisper-small', 'en');
  expect((await f.search('"hello world"')).total).toBe(1);
});

it('retains a checkpoint and its attempt budget across capacity requeue', async () => {
  const f = await setup();
  await f.asset();
  await repository.reconcile(f.user.id);
  const first = (await claim())!;
  await repository.saveChunk(
    first.operation,
    first.claimToken,
    0,
    [{ text: 'hello', startMs: 0, endMs: 100 }],
    'whisper-small',
    'en',
  );
  expect(
    await operations.requeue(first.operation.id, first.claimToken, {
      delayMs: 0,
      returnAttempt: true,
      requireActiveClaim: true,
    }),
  ).toBe(true);
  await repository.cleanup();
  expect(await repository.checkpoint(first.operation.id)).toMatchObject({ nextChunk: 1 });
  const resumed = (await claim())!;
  expect(resumed.operation.id).toBe(first.operation.id);
  expect(resumed.operation.attempt).toBe(first.operation.attempt);
  expect(await repository.saveChunk(first.operation, first.claimToken, 1, [], 'whisper-small', 'en')).toBe(false);
  await repository.saveChunk(
    resumed.operation,
    resumed.claimToken,
    1,
    [{ text: ' world', startMs: 101, endMs: 200 }],
    'whisper-small',
    'en',
  );
  await operations.beginValidation(resumed.operation.id, resumed.claimToken, true);
  expect(await repository.publish(resumed.operation, resumed.claimToken, 'whisper-small', 'en')).toBe(true);
  expect((await f.search('"hello world"')).total).toBe(1);
});

it('counts a transcript whose job was cancelled from Activity as failed, so retry is offered', async () => {
  const f = await setup();
  await f.asset();
  await repository.reconcile(f.user.id);
  const { operationId } = await db
    .selectFrom('speech_transcript')
    .select('operationId')
    .where('ownerId', '=', f.user.id)
    .executeTakeFirstOrThrow();
  await db
    .updateTable('media_operation')
    .set({ status: MediaOperationStatus.Cancelled })
    .where('id', '=', operationId!)
    .execute();
  expect(await repository.status(f.user.id)).toMatchObject({ indexed: 0, pending: 0, failed: 1 });
});

it('lists only the failed videos of the viewer that they may see, and counts for the server (FL-2491)', async () => {
  await db.updateTable('speech_settings').set({ enabled: false }).execute();
  expect(await repository.serverCounts()).toBeNull();
  const [mine, other] = [await setup(), await setup()];
  const seen = await mine.asset({ originalFileName: 'seen.mp4' });
  const locked = await mine.asset({ originalFileName: 'locked.mp4' });
  await other.asset({ originalFileName: 'theirs.mp4' });
  await repository.reconcile(mine.user.id);
  await repository.reconcile(other.user.id);
  expect(await repository.serverCounts()).toMatchObject({ done: 0, waiting: 3, failed: 0 });

  const held = (await claim())!;
  expect(await repository.isWorking()).toBe(true);
  await operations.fail(held.operation.id, held.claimToken, { errorCode: 'speech_unavailable', error: 'x' });
  await db
    .updateTable('media_operation')
    .set({
      status: MediaOperationStatus.Failed,
      errorCode: 'speech_unavailable',
      claimToken: null,
      claimedBy: null,
      claimExpiresAt: null,
    })
    .execute();
  expect(await repository.isWorking()).toBe(false);
  await new AssetRepository(db).lock([locked.id], AssetLockReason.Marked, mine.user.id);

  expect(await repository.failed(mine.auth)).toEqual([
    expect.objectContaining({ assetId: seen.id, fileName: 'seen.mp4', errorCode: 'speech_unavailable' }),
  ]);
  expect(await repository.serverCounts()).toMatchObject({ done: 0, waiting: 0, failed: 2 });
});

it('counts every video still to listen to, not only the 50 handed out so far (FL-2491)', async () => {
  await db.updateTable('speech_settings').set({ enabled: false }).execute();
  const f = await setup();
  for (let index = 0; index < 52; index++) {
    await f.asset();
  }
  expect(await repository.reconcile(f.user.id)).toBe(50);
  expect(await repository.serverCounts()).toMatchObject({ done: 0, waiting: 52, failed: 0 });
  await repository.reconcile(f.user.id);
  expect(await repository.serverCounts()).toMatchObject({ done: 0, waiting: 52, failed: 0 });
});

describe('the counts leave out what each Locked rule hides, exactly as the rule for one photo does', () => {
  const setRules = (userId: string, suppression: { tagIds?: string[]; personIds?: string[]; petIds?: string[] }) => {
    const value = { privacy: { suppression } };
    return db
      .insertInto('user_metadata')
      .values({ userId, key: UserMetadataKey.Preferences, value } as never)
      .onConflict((oc) => oc.columns(['userId', 'key']).doUpdateSet({ value } as never))
      .execute();
  };
  const exportOf = async (
    ownerId: string,
    resultAssetId: string,
    source: string,
    state = StudioExportVersionState.Published,
  ) => {
    const { id: versionId } = await db
      .insertInto('studio_export_version')
      .values({
        ownerId,
        resultAssetId,
        revision: 1,
        revisionDigest: 'digest',
        state,
        destination: MediaOperationDestination.Local,
        settings: {},
      })
      .returning('id')
      .executeTakeFirstOrThrow();
    await db
      .insertInto('studio_export_version_source')
      .values({ versionId, key: 'source', kind: 'asset', resourceId: source, assetId: source, sourceAccess: 'owner' })
      .execute();
  };

  const library = async () => {
    const f = await setup();
    const { ctx, user } = f;
    const { user: other } = await ctx.newUser();
    const id = async (extra = {}) => (await f.asset(extra)).id;
    const v = {
      plain: await id(),
      locked: await id(),
      tagged: await id(),
      childTagged: await id(),
      otherTag: await id(),
      face: await id(),
      invisibleFace: await id(),
      deletedFace: await id(),
      videoFace: await id(),
      otherFace: await id(),
      pet: await id(),
      rejectedPet: await id(),
      othersPet: await id(),
      exported: await id(),
      exportedTwice: await id(),
      exportedFromPlain: await id(),
      draftExport: await id(),
      exportedFromOther: await id(),
    };
    const { tag: parent } = await ctx.newTag({ userId: user.id, value: 'Private' });
    const { tag: child } = await ctx.newTag({ userId: user.id, value: 'Private/Child', parentId: parent.id });
    const { tag: open } = await ctx.newTag({ userId: user.id, value: 'Open' });
    await ctx.newTagAsset({ tagIds: [parent.id], assetIds: [v.tagged] });
    await ctx.newTagAsset({ tagIds: [child.id], assetIds: [v.childTagged] });
    await ctx.newTagAsset({ tagIds: [open.id], assetIds: [v.otherTag] });

    const { person } = await ctx.newPerson({ ownerId: user.id });
    const { person: shown } = await ctx.newPerson({ ownerId: user.id });
    const personGroupId = person.personGroupId;
    await ctx.newAssetFace({ assetId: v.face, personGroupId });
    await ctx.newAssetFace({ assetId: v.invisibleFace, personGroupId, isVisible: false });
    await ctx.newAssetFace({ assetId: v.deletedFace, personGroupId, deletedAt: new Date() });
    await ctx.newAssetFace({ assetId: v.otherFace, personGroupId: shown.personGroupId });
    await sql`insert into video_face ("assetId", "personGroupId", "timestampMs", "boundingBoxX1", "boundingBoxY1",
        "boundingBoxX2", "boundingBoxY2", "imageWidth", "imageHeight", embedding)
      values (${v.videoFace}, ${personGroupId}, 0, 0, 0, 1, 1, 1, 1, ${`[${Array.from({ length: 512 }, () => 0.1).join(',')}]`}::vector)`.execute(
      db,
    );

    const pet = async (ownerId: string) =>
      (
        await db
          .insertInto('pet')
          .values({ ownerId, name: 'Pet', birthDate: null, featuredAssetId: null })
          .returning('id')
          .executeTakeFirstOrThrow()
      ).id;
    const [petId, othersPetId] = [await pet(user.id), await pet(other.id)];
    for (const [assetId, id, state] of [
      [v.pet, petId, PetObservationState.Confirmed],
      [v.rejectedPet, petId, PetObservationState.Rejected],
      [v.othersPet, othersPetId, PetObservationState.Confirmed],
    ] as const) {
      await sql`insert into pet_observation ("assetId", "petId", state) values (${assetId}, ${id}, ${state})`.execute(
        db,
      );
    }

    // an export shows what it was made from, whoever owns that and however many exports ago
    const { tag: othersTag } = await ctx.newTag({ userId: other.id, value: 'Theirs' });
    const { asset: theirs } = await ctx.newAsset({ ownerId: other.id });
    await ctx.newTagAsset({ tagIds: [othersTag.id], assetIds: [theirs.id] });
    await exportOf(user.id, v.exported, v.tagged);
    await exportOf(user.id, v.exportedTwice, v.exported);
    await exportOf(user.id, v.exportedFromPlain, v.plain);
    await exportOf(user.id, v.draftExport, v.tagged, StudioExportVersionState.Rendering);
    await exportOf(user.id, v.exportedFromOther, theirs.id);

    return {
      ...f,
      v,
      other,
      tagIds: [parent.id],
      personIds: [personGroupId],
      petIds: [petId, othersPetId],
      othersTagIds: [othersTag.id],
    };
  };
  type Library = Awaited<ReturnType<typeof library>>;
  type Video = keyof Library['v'];

  const tagged: Video[] = ['tagged', 'childTagged', 'exported', 'exportedTwice'];
  const cases: [string, (l: Library) => Promise<unknown>, Video[]][] = [
    ['no preferences', async () => {}, []],
    ['no rules', (l) => setRules(l.user.id, {}), []],
    ['empty rules', (l) => setRules(l.user.id, { tagIds: [], personIds: [], petIds: [] }), []],
    [
      'hidden tags, their child tags and exports made from them',
      (l) => setRules(l.user.id, { tagIds: l.tagIds }),
      tagged,
    ],
    ['hidden people', (l) => setRules(l.user.id, { personIds: l.personIds }), ['face', 'videoFace']],
    ['hidden pets', (l) => setRules(l.user.id, { petIds: l.petIds }), ['pet']],
    [
      'exports from somebody with their own rules',
      (l) => setRules(l.other.id, { tagIds: l.othersTagIds }),
      ['exportedFromOther'],
    ],
    [
      'every rule at once',
      async (l) => {
        await setRules(l.user.id, { tagIds: l.tagIds, personIds: l.personIds, petIds: l.petIds });
        await setRules(l.other.id, { tagIds: l.othersTagIds });
      },
      [...tagged, 'face', 'videoFace', 'pet', 'exportedFromOther'],
    ],
  ];

  it.each(cases)('%s', async (_, applyRules, hidden) => {
    await db.updateTable('speech_settings').set({ enabled: false }).execute();
    const l = await library();
    const all = Object.keys(l.v) as Video[];
    expect(await repository.reconcile(l.user.id)).toBe(all.length);
    expect(await repository.status(l.user.id)).toEqual({ indexed: 0, pending: all.length, failed: 0 });

    await new AssetRepository(db).lock([l.v.locked], AssetLockReason.Marked, l.user.id);
    await applyRules(l);

    const names = new Map(all.map((name) => [l.v[name], name]));
    // the rule asked of one photo at a time, as everywhere else
    const single = await db
      .selectFrom('asset')
      .select('id')
      .where('ownerId', '=', l.user.id)
      .where(hiddenByOwnerRules())
      .execute();
    expect(single.map(({ id }) => names.get(id)).toSorted()).toEqual(hidden.toSorted());

    const expected = all.filter((name) => name !== 'locked' && !hidden.includes(name));
    expect(await repository.status(l.user.id)).toEqual({ indexed: 0, pending: expected.length, failed: 0 });
    expect(await repository.serverCounts()).toMatchObject({ done: 0, waiting: expected.length, failed: 0 });

    // listened to again from the start, only these are handed out
    await db.deleteFrom('media_operation').execute();
    await db.updateTable('speech_transcript').set({ indexVersion: 0 }).where('ownerId', '=', l.user.id).execute();
    expect(await repository.reconcile(l.user.id)).toBe(expected.length);
    const handedOut = await db.selectFrom('media_operation').select('assetId').execute();
    expect(handedOut.map(({ assetId }) => names.get(assetId!)).toSorted()).toEqual(expected.toSorted());
  });
});
