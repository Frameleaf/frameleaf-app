import { Kysely, sql } from 'kysely';
import { randomBytes, randomUUID } from 'node:crypto';
import {
  AssetLockReason,
  AssetStatus,
  AssetVisibility,
  ChecksumAlgorithm,
  JobName,
  MediaHealthCategory,
  MediaHealthSeverity,
  MediaHealthStatus,
} from 'src/enum.js';
import {
  CAMERA_DETAILS_STEP,
  CONTENT_CREDENTIALS_STEP,
  recordProcessingFailure,
} from 'src/queue/processing-failure.js';
import { SqlQueueStore } from 'src/queue/store.js';
import { AssetRepository } from 'src/repositories/asset.repository.js';
import { ContentCredentialRepository } from 'src/repositories/content-credential.repository.js';
import { FoundFileOutcome, FoundFileRepository } from 'src/repositories/found-file.repository.js';
import { IntegrityRepository } from 'src/repositories/integrity.repository.js';
import { LoggingRepository } from 'src/repositories/logging.repository.js';
import { MediaHealthRepository, UpsertMediaHealthFinding } from 'src/repositories/media-health.repository.js';
import { DB } from 'src/schema/index.js';
import { BaseService } from 'src/services/base.service.js';
import { newMediumService } from 'test/medium.factory.js';
import { getKyselyDB } from 'test/utils.js';

let defaultDatabase: Kysely<DB>;

const setup = () => {
  const { ctx } = newMediumService(BaseService, {
    database: defaultDatabase,
    real: [],
    mock: [LoggingRepository],
  });
  return { ctx, sut: new MediaHealthRepository(defaultDatabase) };
};

const findingDto = (assetId: string, originalPath: string, runId: string | null): UpsertMediaHealthFinding => ({
  assetId,
  runId,
  category: MediaHealthCategory.Missing,
  status: MediaHealthStatus.Missing,
  severity: MediaHealthSeverity.Critical,
  originalPath,
  originalFileName: 'photo.jpg',
  evidence: { reason: 'stat failed' },
  resolution: {},
  checkedAt: new Date(),
});

const arrangeManagedRelink = async () => {
  const { ctx, sut } = setup();
  const { user } = await ctx.newUser();
  const sha1 = Buffer.alloc(20, 1);
  const sha256 = Buffer.alloc(32, 2);
  const { result: asset } = await ctx.newAsset({ ownerId: user.id, checksum: sha1 });
  const run = await sut.createRun(MediaHealthCategory.Missing, user.id);
  const finding = await sut.upsertFinding({
    ...findingDto(asset.id, asset.originalPath, run.id),
    status: MediaHealthStatus.Found,
    resolution: { autoRelinkable: true },
  });
  assert.isDefined(finding);
  const recoveredPath = `/data/upload/${user.id}/recovered.jpg`;
  await sut.replaceCandidates(finding.id, [
    {
      healthId: finding.id,
      candidatePath: recoveredPath,
      status: MediaHealthStatus.Found,
      visualMatchScore: 1,
      evidence: { reason: 'checksum_match' },
      resolution: { autoRelinkable: true },
      checkedAt: new Date(),
    },
  ]);
  const [candidate] = await sut.getCandidatesByHealthIds([finding.id]);
  return { asset, candidate, finding, recoveredPath, sha1, sha256, sut, user };
};

beforeAll(async () => {
  defaultDatabase = await getKyselyDB();
});

describe(MediaHealthRepository.name, () => {
  describe('missing photos with a known copy (FL-2458)', () => {
    const arrange = async () => {
      const database = await getKyselyDB();
      onTestFinished(() => database.destroy());
      const { ctx } = newMediumService(BaseService, { database, real: [], mock: [LoggingRepository] });
      const sut = new MediaHealthRepository(database);
      const { user } = await ctx.newUser();
      const { user: other } = await ctx.newUser();
      const missing = async (patch: Record<string, unknown> = {}, finding: Partial<UpsertMediaHealthFinding> = {}) => {
        const { asset } = await ctx.newAsset({
          ownerId: user.id,
          checksum: randomBytes(32),
          checksumAlgorithm: ChecksumAlgorithm.sha256File,
          ...patch,
        });
        const written = await sut.upsertFinding({ ...findingDto(asset.id, asset.originalPath, null), ...finding });
        return { ...asset, findingId: written!.id };
      };
      const known = async (digest: Buffer, outcome: FoundFileOutcome = 'read', patch = {}) => {
        const path = `/data/upload/${randomUUID()}.jpg`;
        await new FoundFileRepository(database).upsert({
          path,
          sizeInBytes: 10,
          modifiedAt: new Date(),
          sha1: digest.length === 20 ? digest : randomBytes(20),
          sha256: digest.length === 32 ? digest : randomBytes(32),
          outcome,
          reason: null,
          ownerId: null,
          assetId: null,
          previousPath: null,
          ...patch,
        });
      };
      const unused = async (asset: { id: string }, sizeInBytes: number, lastOwnerId: string) => {
        const [sha1, sha256] = [randomBytes(20), randomBytes(32)];
        await sql`INSERT INTO asset_checksum ("assetId", sha1, sha256, "sizeInBytes", "verifiedPaths", "linkCount", evidence)
          VALUES (${asset.id}::uuid, ${sha1}, ${sha256}, 10, ARRAY[]::text[], 1, '{}'::jsonb)`.execute(database);
        await sql`INSERT INTO physical_file_trash (path, checksum, "sizeInBytes", "lastOwnerId", "originalFileName")
          VALUES (${`/data/file-trash/${randomUUID()}.jpg`}, ${sha256}, ${sizeInBytes}, ${lastOwnerId}::uuid, 'a.jpg')`.execute(
          database,
        );
      };
      return { ctx, database, sut, user, other, missing, known, unused };
    };

    it('pages through them, whichever account, digest or place the copy has', async () => {
      const { sut, other, user, missing, known, unused } = await arrange();
      const legacy = await missing({ checksum: randomBytes(20), checksumAlgorithm: ChecksumAlgorithm.sha1File });
      const theirs = await missing({ ownerId: other.id });
      const settled = await missing({}, { evidence: { fixState: 'missing' } });
      await known(legacy.checksum);
      await known(theirs.checksum, 'spare');
      await known(settled.checksum, 'needs');
      const uploadedAgain = await missing();
      await known(uploadedAgain.checksum, 'left', { steps: [{ step: 'was-deleted', at: new Date().toISOString() }] });
      const trashed = await missing({ checksum: randomBytes(20), checksumAlgorithm: ChecksumAlgorithm.sha1File });
      await unused(trashed, 10, user.id);
      await missing();

      const ids = [legacy, theirs, settled, uploadedAgain, trashed].map(({ id }) => id).toSorted();
      await expect(sut.getMissingWithKnownCopy(undefined, 3)).resolves.toEqual(ids.slice(0, 3));
      await expect(sut.getMissingWithKnownCopy(ids[2], 3)).resolves.toEqual(ids.slice(3));
      await expect(sut.getMissingWithKnownCopy(ids[4], 3)).resolves.toEqual([]);
    });

    it('leaves out what is not to be put back by itself', async () => {
      const { database, sut, user, other, missing, known, unused } = await arrange();
      const out = [
        await missing({ visibility: AssetVisibility.Locked }),
        await missing({ deletedAt: new Date() }),
        await missing({ status: AssetStatus.Deleted }),
        await missing({ isExternal: true }),
        await missing({}, { evidence: { fixState: 'left-as-is' } }),
        await missing({}, { evidence: { autoRepairDeclined: true } }),
        await missing({}, { resolvedAt: new Date() }),
        await missing({}, { dismissedAt: new Date() }),
        await missing({}, { category: MediaHealthCategory.Corrupt, status: MediaHealthStatus.CorruptConfirmed }),
      ];
      const undone = await missing();
      await sut.appendSteps([
        { healthId: undone.findingId, assetId: undone.id, step: 'undone', outcome: 'info', facts: { by: 'Ann' } },
      ]);
      // a found file a person took back out: another copy is not put back either
      const takenOut = await missing();
      await known(takenOut.checksum, 'left', { assetId: takenOut.id, previousPath: takenOut.originalPath });
      for (const { checksum } of [...out, undone, takenOut]) {
        await known(checksum);
      }
      for (const outcome of ['left', 'back', 'added', 'tidied'] as const) {
        await known((await missing()).checksum, outcome);
      }
      await unused(await missing(), 10, other.id);
      await unused(await missing(), 11, user.id);
      await expect(sut.getMissingWithKnownCopy(undefined, 500)).resolves.toEqual([]);

      // Library care's own Undo of an old repair is nobody's decision
      await sql`UPDATE asset_health_step SET facts = '{"redo": true}'::jsonb`.execute(database);
      await expect(sut.getMissingWithKnownCopy(undefined, 500)).resolves.toEqual([undone.id]);
    });
  });

  describe('originals verified recently (FL-1686)', () => {
    const arrange = async () => {
      const { ctx, sut } = setup();
      const { user } = await ctx.newUser();
      const { result: asset } = await ctx.newAsset({
        ownerId: user.id,
        checksum: Buffer.alloc(20, 7),
        checksumAlgorithm: ChecksumAlgorithm.sha1File,
      });
      return { asset, sut };
    };
    const checksums = async (assetId: string) => {
      const ids: string[] = [];
      for await (const row of new IntegrityRepository(defaultDatabase).streamAssetChecksums()) {
        ids.push(row.assetId);
      }
      return ids.includes(assetId);
    };

    it('counts an original read and matched within the recheck period, and the damage check skips it', async () => {
      const { asset, sut } = await arrange();
      expect(await sut.getRecentlyVerified([asset.id])).toEqual(new Set());
      expect(await checksums(asset.id)).toBe(true);

      await sut.recordVerified(asset, 'ab');
      expect(await sut.getRecentlyVerified([asset.id])).toEqual(new Set([asset.id]));
      expect(await checksums(asset.id)).toBe(false);

      // once the period has passed it is read again
      await sql`UPDATE asset_integrity_verification SET "checkedAt" = now() - interval '29 days'
        WHERE "assetId" = ${asset.id}::uuid`.execute(defaultDatabase);
      expect(await sut.getRecentlyVerified([asset.id])).toEqual(new Set());
      expect(await checksums(asset.id)).toBe(true);
    });

    it('does not count a check of a file that has moved, or one that failed', async () => {
      const { asset, sut } = await arrange();
      await sut.recordVerified(asset, 'ab');
      await sql`UPDATE asset SET "originalPath" = ${`${asset.originalPath}.moved`} WHERE id = ${asset.id}::uuid`.execute(
        defaultDatabase,
      );
      expect(await sut.getRecentlyVerified([asset.id])).toEqual(new Set());

      const other = await arrange();
      await other.sut.recordVerified(other.asset, 'ab');
      await sql`UPDATE asset_integrity_verification SET result = 'mismatched'
        WHERE "assetId" = ${other.asset.id}::uuid`.execute(defaultDatabase);
      expect(await other.sut.getRecentlyVerified([other.asset.id])).toEqual(new Set());
    });

    it('records nothing, without an error, for a photo being deleted at that moment', async () => {
      const { asset, sut } = await arrange();
      let recorded: Promise<void> | undefined;
      await defaultDatabase.transaction().execute(async (trx) => {
        await trx.deleteFrom('asset').where('id', '=', asset.id).execute();
        recorded = sut.recordVerified(asset, 'ab');
        recorded.catch(() => {});
        await new Promise((resolve) => setTimeout(resolve, 300));
      });
      await expect(recorded).resolves.toBeUndefined();
    });

    it('records nothing for a photo that moved since it was read', async () => {
      const { asset, sut } = await arrange();
      await sut.recordVerified({ ...asset, originalPath: '/elsewhere.jpg' }, 'ab');
      const { rows } =
        await sql`SELECT 1 FROM asset_integrity_verification WHERE "assetId" = ${asset.id}::uuid`.execute(
          defaultDatabase,
        );
      expect(rows).toHaveLength(0);
    });
  });

  describe('a scheduled scan’s share of the library (FL-1534)', () => {
    it('finds where a share ends, and scans it together with what changed', async () => {
      const { ctx, sut } = setup();
      const { user } = await ctx.newUser();
      const { user: other } = await ctx.newUser();
      const ids: string[] = [];
      for (let index = 0; index < 5; index++) {
        const { result } = await ctx.newAsset({ ownerId: user.id });
        ids.push(result.id);
      }
      await ctx.newAsset({ ownerId: other.id });
      ids.sort();
      const never = new Date(Date.now() + 60 * 60_000);
      const page = async (options: { changedSince?: Date; slice?: { after: string | null; to: string | null } }) =>
        (await sut.getAssetPage({ ownerId: user.id, limit: 10, ...options })).map(({ id }) => id);

      // a share of two from the beginning ends at the second photo; one that runs out of photos has no end
      await expect(sut.getScanSliceEnd(user.id, null, 2)).resolves.toBe(ids[1]);
      await expect(sut.getScanSliceEnd(user.id, ids[1], 2)).resolves.toBe(ids[3]);
      await expect(sut.getScanSliceEnd(user.id, ids[3], 2)).resolves.toBeNull();

      // nothing changed: only the share is scanned, whichever part of the library it is
      await expect(page({ changedSince: never })).resolves.toEqual([]);
      await expect(page({ changedSince: never, slice: { after: null, to: ids[1] } })).resolves.toEqual(ids.slice(0, 2));
      await expect(page({ changedSince: never, slice: { after: ids[1], to: ids[3] } })).resolves.toEqual(
        ids.slice(2, 4),
      );
      await expect(page({ changedSince: never, slice: { after: ids[3], to: null } })).resolves.toEqual([ids[4]]);
      await expect(sut.countScanAssets(user.id, never, { after: ids[1], to: ids[3] })).resolves.toBe(2);
      await expect(sut.countScanAssets(user.id, never)).resolves.toBe(0);

      // what changed is scanned as well, wherever it is
      await expect(page({ changedSince: new Date(0), slice: { after: ids[3], to: null } })).resolves.toEqual(ids);
      await expect(sut.countScanAssets(user.id, new Date(0), { after: ids[3], to: null })).resolves.toBe(5);
    });

    it('says what a photo’s record holds for the file that is its original', async () => {
      const { ctx, sut } = setup();
      const { user } = await ctx.newUser();
      const sha1 = Buffer.alloc(20, 71);
      const sha256 = Buffer.alloc(32, 72);
      const folder = `/data/upload/${user.id}`;
      const { result: read } = await ctx.newAsset({
        ownerId: user.id,
        checksum: sha1,
        originalPath: `${folder}/read.jpg`,
      });
      const { result: unread } = await ctx.newAsset({ ownerId: user.id, originalPath: `${folder}/unread.jpg` });
      await sql`INSERT INTO public.asset_checksum ("assetId", sha1, sha256, "sizeInBytes", "verifiedPaths", "linkCount", evidence, "verifiedAt", "updatedAt")
        VALUES (${read.id}::uuid, ${sha1}, ${sha256}, 4096, ARRAY[${read.originalPath}]::text[], 1, '{}'::jsonb, now(), now())`.execute(
        defaultDatabase,
      );

      const rows = await sut.getOriginalDigestsByPaths([read.originalPath, unread.originalPath, `${folder}/stray.jpg`]);

      expect(rows).toHaveLength(2);
      const byPath = new Map(rows.map((row) => [row.originalPath, row]));
      expect(byPath.get(read.originalPath)).toMatchObject({ sizeInBytes: 4096 });
      expect(Buffer.from(byPath.get(read.originalPath)!.checksum).equals(sha1)).toBe(true);
      expect(Buffer.from(byPath.get(read.originalPath)!.sha256!).equals(sha256)).toBe(true);
      expect(byPath.get(unread.originalPath)).toMatchObject({ sha1: null, sha256: null, sizeInBytes: null });
      await expect(sut.getOriginalDigestsByPaths([])).resolves.toEqual([]);
    });
  });

  describe('scan bookkeeping', () => {
    it('admits only one concurrent owner lookup during the cooldown, then permits another after expiry', async () => {
      const { ctx, sut } = setup();
      const [{ user }, { user: other }] = await Promise.all([ctx.newUser(), ctx.newUser()]);
      const runs = await Promise.all([
        sut.createRun(MediaHealthCategory.Missing, user.id, 60_000),
        sut.createRun(MediaHealthCategory.Missing, user.id, 60_000),
      ]);
      const admitted = runs.filter((run) => !!run);
      expect(admitted).toHaveLength(1);
      await expect(sut.createRun(MediaHealthCategory.Missing, other.id, 60_000)).resolves.toBeDefined();
      for (const schema of ['public']) {
        await defaultDatabase
          .withSchema(schema)
          .updateTable('asset_health_run')
          .set({ startedAt: new Date(Date.now() - 61_000) })
          .where('id', '=', admitted[0]!.id)
          .execute();
      }
      await expect(sut.createRun(MediaHealthCategory.Missing, user.id, 60_000)).resolves.toBeUndefined();
      await sut.finishRun(admitted[0]!.id, { status: 'completed' });
      await expect(sut.createRun(MediaHealthCategory.Missing, user.id, 60_000)).resolves.toBeDefined();
    });

    it('records continuation progress without marking a running lookup finished', async () => {
      const { sut } = setup();
      const run = await sut.createRun(MediaHealthCategory.Missing);
      await sut.finishRun(run.id, { status: 'running', finishedAt: null, checkedAssets: 1000 });
      await expect(sut.getLatestRun(MediaHealthCategory.Missing)).resolves.toMatchObject({
        id: run.id,
        status: 'running',
        finishedAt: null,
        checkedAssets: 1000,
      });
    });

    it('creates a running run and finishes it with counts and a finish time', async () => {
      const { sut } = setup();

      const run = await sut.createRun(MediaHealthCategory.Corrupt);
      await expect(sut.getLatestRun(MediaHealthCategory.Corrupt)).resolves.toMatchObject({
        id: run.id,
        status: 'running',
        finishedAt: null,
      });

      const finished = await sut.finishRun(run.id, {
        status: 'completed',
        totalAssets: 10,
        checkedAssets: 10,
        foundAssets: 2,
      });
      expect(finished).toMatchObject({ id: run.id, status: 'completed', totalAssets: 10, foundAssets: 2 });
      expect(finished?.finishedAt).not.toBeNull();
    });

    it('getLatestRun returns the most recent run per category', async () => {
      const { sut } = setup();

      const older = await sut.createRun(MediaHealthCategory.Missing);
      await sut.finishRun(older.id, { status: 'completed' });
      const newer = await sut.createRun(MediaHealthCategory.Missing);

      await expect(sut.getLatestRun(MediaHealthCategory.Missing)).resolves.toMatchObject({ id: newer.id });
    });

    it('returns an owner run even before it has findings and never substitutes an ownerless run', async () => {
      const { ctx, sut } = setup();
      const [{ user: firstUser }, { user: secondUser }] = await Promise.all([ctx.newUser(), ctx.newUser()]);
      const firstRun = await sut.createRun(MediaHealthCategory.Missing, firstUser.id);
      await sut.createRun(MediaHealthCategory.Missing, secondUser.id);
      await sut.createRun(MediaHealthCategory.Missing);

      await expect(sut.getLatestRun(MediaHealthCategory.Missing, firstUser.id)).resolves.toMatchObject({
        id: firstRun.id,
        ownerId: firstUser.id,
      });
    });
  });

  describe('finding state transitions', () => {
    it('rescans the same canonical finding without duplicating or losing its run', async () => {
      const { ctx, sut } = setup();
      const { user } = await ctx.newUser();
      const { asset } = await ctx.newAsset({ ownerId: user.id });
      const run = await sut.createRun(MediaHealthCategory.Missing, user.id);
      const first = await sut.upsertFinding(findingDto(asset.id, asset.originalPath, run.id));
      const next = await sut.upsertFinding({
        ...findingDto(asset.id, asset.originalPath, run.id),
        status: MediaHealthStatus.Found,
      });
      expect(next).toMatchObject({ id: first!.id, status: MediaHealthStatus.Found, runId: run.id });
      expect(await sut.getByIds([first!.id], user.id)).toHaveLength(1);
    });

    it('scopes finding reads and dismissals to one owner', async () => {
      const { ctx, sut } = setup();
      const [{ user: firstUser }, { user: secondUser }] = await Promise.all([ctx.newUser(), ctx.newUser()]);
      const [{ asset: firstAsset }, { asset: secondAsset }] = await Promise.all([
        ctx.newAsset({ ownerId: firstUser.id }),
        ctx.newAsset({ ownerId: secondUser.id }),
      ]);
      const run = await sut.createRun(MediaHealthCategory.Missing, firstUser.id);
      const [first, second] = await Promise.all([
        sut.upsertFinding(findingDto(firstAsset.id, firstAsset.originalPath, run.id)),
        sut.upsertFinding(findingDto(secondAsset.id, secondAsset.originalPath, run.id)),
      ]);

      assert.isDefined(first);
      assert.isDefined(second);

      await expect(sut.list({ ownerId: firstUser.id, size: 10 })).resolves.toEqual([
        expect.objectContaining({ id: first.id }),
      ]);
      await expect(sut.getLatestRun(MediaHealthCategory.Missing, firstUser.id)).resolves.toEqual(
        expect.objectContaining({ id: run.id }),
      );
      await expect(sut.getByIds([first.id, second.id], firstUser.id)).resolves.toEqual([
        expect.objectContaining({ id: first.id }),
      ]);
      await sut.markDismissed([first.id, second.id], firstUser.id);

      await expect(sut.getByIds([second.id])).resolves.toEqual([
        expect.objectContaining({ id: second.id, status: MediaHealthStatus.Missing }),
      ]);
    });

    it('upserts on (assetId, category) instead of duplicating findings', async () => {
      const { ctx, sut } = setup();
      const { user } = await ctx.newUser();
      const { asset } = await ctx.newAsset({ ownerId: user.id });
      const run = await sut.createRun(MediaHealthCategory.Missing);

      const first = await sut.upsertFinding(findingDto(asset.id, asset.originalPath, run.id));
      assert.isDefined(first);
      const second = await sut.upsertFinding({
        ...findingDto(asset.id, asset.originalPath, run.id),
        status: MediaHealthStatus.Candidate,
        severity: MediaHealthSeverity.Warning,
      });
      assert.isDefined(second);

      expect(second.id).toBe(first.id);
      expect(second.status).toBe(MediaHealthStatus.Candidate);
      await expect(sut.getByIds([first.id])).resolves.toHaveLength(1);
    });

    it('filters hidden assets from finding and asset reads', async () => {
      const { ctx, sut } = setup();
      const { user } = await ctx.newUser();
      const [{ asset: visible }, { asset: hidden }] = await Promise.all([
        ctx.newAsset({ ownerId: user.id, is_nsfw: false }),
        ctx.newAsset({ ownerId: user.id, is_nsfw: true }),
      ]);
      const run = await sut.createRun(MediaHealthCategory.Missing, user.id);
      const [visibleFinding, hiddenFinding] = await Promise.all([
        sut.upsertFinding(findingDto(visible.id, visible.originalPath, run.id)),
        sut.upsertFinding(findingDto(hidden.id, hidden.originalPath, run.id)),
      ]);

      assert.isDefined(visibleFinding);
      assert.isDefined(hiddenFinding);

      await expect(sut.list({ ownerId: user.id, privacy: { excludeNsfw: true }, size: 10 })).resolves.toEqual([
        expect.objectContaining({ id: visibleFinding.id }),
      ]);
      await expect(
        sut.getByIds([visibleFinding.id, hiddenFinding.id], user.id, { excludeNsfw: true }),
      ).resolves.toEqual([expect.objectContaining({ id: visibleFinding.id })]);
      await expect(sut.getAssets([visible.id, hidden.id], user.id, { excludeNsfw: true })).resolves.toEqual([
        expect.objectContaining({ id: visible.id }),
      ]);
    });

    it('rolls back every managed relink write when the asset checksum conflicts', async () => {
      const { ctx, sut } = setup();
      const { user } = await ctx.newUser();
      const sha1 = Buffer.alloc(20, 1);
      const sha256 = Buffer.alloc(32, 2);
      const { result: asset } = await ctx.newAsset({ ownerId: user.id, checksum: sha1 });
      await ctx.newAsset({ ownerId: user.id, checksum: sha256 });
      const run = await sut.createRun(MediaHealthCategory.Missing, user.id);
      const finding = await sut.upsertFinding({
        ...findingDto(asset.id, asset.originalPath, run.id),
        status: MediaHealthStatus.Found,
        resolution: { autoRelinkable: true },
      });
      assert.isDefined(finding);
      const recoveredPath = `/data/upload/${user.id}/recovered.jpg`;
      await sut.replaceCandidates(finding.id, [
        {
          healthId: finding.id,
          candidatePath: recoveredPath,
          status: MediaHealthStatus.Found,
          visualMatchScore: 1,
          evidence: { reason: 'checksum_match' },
          resolution: { autoRelinkable: true },
          checkedAt: new Date(),
        },
      ]);
      const [candidate] = await sut.getCandidatesByHealthIds([finding.id]);

      await expect(
        sut.relinkManagedAsset({
          expectedUpdateId: asset.updateId,
          expectedChecksumAlgorithm: asset.checksumAlgorithm,
          verifyCandidate: () => Promise.resolve({ sha1, sha256, sizeInBytes: 100 }),
          assetId: asset.id,
          candidateId: candidate.id,
          ownerId: user.id,
          healthId: finding.id,
          expectedOriginalPath: asset.originalPath,
          originalPath: recoveredPath,
          originalFileName: asset.originalFileName,
          expectedChecksum: sha1,
          sha1,
          sha256,
          sizeInBytes: 100,
          fileModifiedAt: new Date(),
        }),
      ).rejects.toThrow();

      await expect(
        defaultDatabase
          .selectFrom('asset')
          .select(['originalPath', 'checksum'])
          .where('id', '=', asset.id!)
          .executeTakeFirst(),
      ).resolves.toMatchObject({ originalPath: asset.originalPath, checksum: sha1 });
      await expect(
        defaultDatabase.selectFrom('physical_file').select('id').where('path', '=', recoveredPath).executeTakeFirst(),
      ).resolves.toBeUndefined();
      await expect(sut.getByIds([finding.id])).resolves.toEqual([
        expect.objectContaining({ status: MediaHealthStatus.Found, originalFileName: 'photo.jpg' }),
      ]);
    });

    it('rejects a relink when the target asset is no longer active', async () => {
      const { ctx, sut } = setup();
      const { user } = await ctx.newUser();
      const sha1 = Buffer.alloc(20, 1);
      const sha256 = Buffer.alloc(32, 2);
      const { result: asset } = await ctx.newAsset({ ownerId: user.id, checksum: sha1 });
      const run = await sut.createRun(MediaHealthCategory.Missing, user.id);
      const finding = await sut.upsertFinding(findingDto(asset.id, asset.originalPath, run.id));
      assert.isDefined(finding);
      await defaultDatabase
        .updateTable('asset')
        .set({ status: AssetStatus.Trashed })
        .where('id', '=', asset.id!)
        .execute();

      await expect(
        sut.relinkManagedAsset({
          expectedUpdateId: asset.updateId,
          expectedChecksumAlgorithm: asset.checksumAlgorithm,
          verifyCandidate: () => Promise.resolve({ sha1, sha256, sizeInBytes: 100 }),
          assetId: asset.id,
          candidateId: 'candidate-1',
          ownerId: user.id,
          healthId: finding.id,
          expectedOriginalPath: asset.originalPath,
          originalPath: `/data/upload/${user.id}/recovered.jpg`,
          originalFileName: asset.originalFileName,
          expectedChecksum: sha1,
          sha1,
          sha256,
          sizeInBytes: 100,
          fileModifiedAt: new Date(),
        }),
      ).resolves.toBe(false);
    });

    it('rejects a relink when the asset path changed after candidate selection', async () => {
      const { asset, candidate, finding, recoveredPath, sha1, sha256, sut, user } = await arrangeManagedRelink();
      await defaultDatabase
        .updateTable('asset')
        .set({ originalPath: `/data/upload/${user.id}/already-repaired.jpg` })
        .where('id', '=', asset.id!)
        .execute();

      await expect(
        sut.relinkManagedAsset({
          expectedUpdateId: asset.updateId,
          expectedChecksumAlgorithm: asset.checksumAlgorithm,
          verifyCandidate: () => Promise.resolve({ sha1, sha256, sizeInBytes: 100 }),
          assetId: asset.id,
          candidateId: candidate.id,
          ownerId: user.id,
          healthId: finding.id,
          expectedOriginalPath: asset.originalPath,
          originalPath: recoveredPath,
          originalFileName: asset.originalFileName,
          expectedChecksum: sha1,
          sha1,
          sha256,
          sizeInBytes: 100,
          fileModifiedAt: new Date(),
        }),
      ).resolves.toBe(false);
    });

    it('rejects a relink when the finding was dismissed after candidate selection', async () => {
      const { asset, candidate, finding, recoveredPath, sha1, sha256, sut, user } = await arrangeManagedRelink();
      await sut.markDismissed([finding.id], user.id);

      await expect(
        sut.relinkManagedAsset({
          expectedUpdateId: asset.updateId,
          expectedChecksumAlgorithm: asset.checksumAlgorithm,
          verifyCandidate: () => Promise.resolve({ sha1, sha256, sizeInBytes: 100 }),
          assetId: asset.id,
          candidateId: candidate.id,
          ownerId: user.id,
          healthId: finding.id,
          expectedOriginalPath: asset.originalPath,
          originalPath: recoveredPath,
          originalFileName: asset.originalFileName,
          expectedChecksum: sha1,
          sha1,
          sha256,
          sizeInBytes: 100,
          fileModifiedAt: new Date(),
        }),
      ).resolves.toBe(false);
    });

    it('rejects a relink when the finding has multiple validated candidates', async () => {
      const { asset, finding, recoveredPath, sha1, sha256, sut, user } = await arrangeManagedRelink();
      await sut.replaceCandidates(finding.id, [
        {
          healthId: finding.id,
          candidatePath: recoveredPath,
          status: MediaHealthStatus.Found,
          visualMatchScore: 1,
          evidence: { reason: 'checksum_match' },
          resolution: { autoRelinkable: true },
          checkedAt: new Date(),
        },
        {
          healthId: finding.id,
          candidatePath: `/data/upload/${user.id}/another.jpg`,
          status: MediaHealthStatus.Found,
          visualMatchScore: 1,
          evidence: { reason: 'checksum_match' },
          resolution: { autoRelinkable: true },
          checkedAt: new Date(),
        },
      ]);
      const candidates = await sut.getCandidatesByHealthIds([finding.id]);
      const candidate = candidates.find(({ candidatePath }) => candidatePath === recoveredPath)!;

      await expect(
        sut.relinkManagedAsset({
          expectedUpdateId: asset.updateId,
          expectedChecksumAlgorithm: asset.checksumAlgorithm,
          verifyCandidate: () => Promise.resolve({ sha1, sha256, sizeInBytes: 100 }),
          assetId: asset.id,
          candidateId: candidate.id,
          ownerId: user.id,
          healthId: finding.id,
          expectedOriginalPath: asset.originalPath,
          originalPath: recoveredPath,
          originalFileName: asset.originalFileName,
          expectedChecksum: sha1,
          sha1,
          sha256,
          sizeInBytes: 100,
          fileModifiedAt: new Date(),
        }),
      ).resolves.toBe(false);
    });

    it('commits the asset, physical file, digest evidence, and finding together', async () => {
      const { ctx, sut } = setup();
      const [{ user: owner }, { user: candidateOwner }] = await Promise.all([ctx.newUser(), ctx.newUser()]);
      const sha1 = Buffer.alloc(20, 1);
      const sha256 = Buffer.alloc(32, 2);
      const { result: asset } = await ctx.newAsset({
        ownerId: owner.id,
        checksum: sha1,
        originalFileName: 'photo.jpg',
      });
      const recoveredPath = `/data/upload/${candidateOwner.id}/recovered.jpg`;
      const { asset: candidateAsset } = await ctx.newAsset({
        ownerId: candidateOwner.id,
        checksum: sha256,
        originalPath: recoveredPath,
      });
      const run = await sut.createRun(MediaHealthCategory.Missing, owner.id);
      const finding = await sut.upsertFinding({
        ...findingDto(asset.id, asset.originalPath, run.id),
        status: MediaHealthStatus.Found,
        resolution: { autoRelinkable: true },
      });
      assert.isDefined(finding);
      await sut.replaceCandidates(finding.id, [
        {
          healthId: finding.id,
          candidatePath: recoveredPath,
          status: MediaHealthStatus.Found,
          visualMatchScore: 1,
          evidence: { reason: 'checksum_match' },
          resolution: { autoRelinkable: true },
          checkedAt: new Date(),
        },
      ]);
      const [candidate] = await sut.getCandidatesByHealthIds([finding.id]);
      const modifiedAt = new Date('2026-09-04T00:00:00Z');

      await expect(
        sut.relinkManagedAsset({
          expectedUpdateId: asset.updateId,
          expectedChecksumAlgorithm: asset.checksumAlgorithm,
          verifyCandidate: () => Promise.resolve({ sha1, sha256, sizeInBytes: 100 }),
          assetId: asset.id,
          candidateId: candidate.id,
          ownerId: owner.id,
          healthId: finding.id,
          expectedOriginalPath: asset.originalPath,
          originalPath: recoveredPath,
          originalFileName: asset.originalFileName,
          expectedChecksum: sha1,
          sha1,
          sha256,
          sizeInBytes: 100,
          fileModifiedAt: modifiedAt,
        }),
      ).resolves.toBe(true);

      const relinkedRows = await sql<{
        originalPath: string;
        checksum: Buffer;
        fileModifiedAt: Date;
        canonicalAssetId: string;
      }>`
        SELECT a."originalPath", a.checksum, a."fileModifiedAt", p."canonicalAssetId"
        FROM public.asset a JOIN public.physical_file p ON p.id = a."physicalOriginalFileId" WHERE a.id = ${asset.id}::uuid
      `.execute(defaultDatabase);
      const relinked = relinkedRows.rows[0];
      expect(relinked).toMatchObject({
        originalPath: recoveredPath,
        checksum: sha256,
        fileModifiedAt: modifiedAt,
        canonicalAssetId: candidateAsset.id,
      });
      await expect(sut.getAssetChecksums([asset.id])).resolves.toEqual([
        expect.objectContaining({ assetId: asset.id, sha1, sha256, sizeInBytes: 100 }),
      ]);
      await expect(sut.getByIds([finding.id])).resolves.toEqual([
        expect.objectContaining({
          status: MediaHealthStatus.Relinked,
          originalPath: recoveredPath,
          originalFileName: 'photo.jpg',
        }),
      ]);
    });

    it('replaces a damaged original with its repaired file, keeping the damaged path', async () => {
      const { ctx, sut } = setup();
      const { user } = await ctx.newUser();
      const damagedSha1 = Buffer.alloc(20, 7);
      const { result: asset } = await ctx.newAsset({ ownerId: user.id, checksum: damagedSha1 });
      const finding = await sut.upsertFinding({
        ...findingDto(asset.id, asset.originalPath, null),
        category: MediaHealthCategory.Corrupt,
        status: MediaHealthStatus.CorruptSuspect,
      });
      assert.isDefined(finding);
      const repairedPath = `/data/upload/${user.id}/.library-care/${asset.id}-repaired.jpg`;
      const sha1 = Buffer.alloc(20, 8);
      const sha256 = Buffer.alloc(32, 9);
      const input = {
        expectedUpdateId: asset.updateId,
        expectedChecksumAlgorithm: asset.checksumAlgorithm,
        verifyCandidate: () => Promise.resolve({ sha1, sha256, sizeInBytes: 50 }),
        assetId: asset.id,
        ownerId: user.id,
        healthId: finding.id,
        expectedOriginalPath: asset.originalPath,
        originalPath: repairedPath,
        originalFileName: asset.originalFileName,
        sha1,
        sha256,
        sizeInBytes: 50,
        fileModifiedAt: new Date(),
      };

      // the asset is no longer the damaged file that was repaired
      await expect(sut.replaceRepairedOriginal({ ...input, expectedChecksum: Buffer.alloc(20, 1) })).resolves.toBe(
        false,
      );
      // FL-2458: its owner chose to keep it as it is while a found file was being read; an upload still replaces it
      const keep = { healthId: finding.id, evidence: { fixState: 'left-as-is' }, steps: [] };
      await expect(sut.settleFinding(keep)).resolves.toBeTruthy();
      await expect(
        sut.replaceRepairedOriginal({ ...input, expectedChecksum: damagedSha1, unlessKept: true }),
      ).resolves.toBe(false);
      await expect(sut.replaceRepairedOriginal({ ...input, expectedChecksum: damagedSha1 })).resolves.toBe(true);

      const rows = await sql<{ originalPath: string; checksum: Buffer }>`
        SELECT "originalPath", checksum FROM public.asset WHERE id = ${asset.id}::uuid`.execute(defaultDatabase);
      expect(rows.rows[0]).toEqual({ originalPath: repairedPath, checksum: sha256 });
      await expect(sut.getByIds([finding.id])).resolves.toEqual([
        expect.objectContaining({
          status: MediaHealthStatus.Resolved,
          originalPath: repairedPath,
          evidence: expect.objectContaining({ reason: 'repaired_damaged_file', retainedPath: asset.originalPath }),
          resolution: { healthId: finding.id, repaired: true },
        }),
      ]);
    });

    it('puts the true original back in a repair’s place, and only those bytes (FL-1472)', async () => {
      const { ctx, sut } = setup();
      const { user } = await ctx.newUser();
      const originalSha1 = Buffer.alloc(20, 7);
      const { result: asset } = await ctx.newAsset({ ownerId: user.id, checksum: originalSha1 });
      const finding = await sut.upsertFinding({
        ...findingDto(asset.id, asset.originalPath, null),
        category: MediaHealthCategory.Corrupt,
        status: MediaHealthStatus.CorruptConfirmed,
      });
      assert.isDefined(finding);
      const relink = (
        to: string,
        sha1: Buffer,
        sha256: Buffer,
        from: { updateId: string; path: string; checksum: Buffer; algorithm?: ChecksumAlgorithm },
      ) => ({
        expectedUpdateId: from.updateId,
        expectedChecksumAlgorithm: from.algorithm ?? asset.checksumAlgorithm,
        verifyCandidate: () => Promise.resolve({ sha1, sha256, sizeInBytes: 50 }),
        assetId: asset.id,
        ownerId: user.id,
        healthId: finding.id,
        expectedOriginalPath: from.path,
        expectedChecksum: from.checksum,
        originalPath: to,
        originalFileName: asset.originalFileName,
        sha1,
        sha256,
        sizeInBytes: 50,
        fileModifiedAt: new Date(),
        evidence: { fixState: 'part-saved' },
      });
      const repairedPath = `/data/upload/${user.id}/.library-care/${asset.id}-repaired.jpg`;
      const repairedSha256 = Buffer.alloc(32, 9);
      await expect(
        sut.replaceRepairedOriginal(
          relink(repairedPath, Buffer.alloc(20, 8), repairedSha256, {
            updateId: asset.updateId,
            path: asset.originalPath,
            checksum: originalSha1,
          }),
        ),
      ).resolves.toBe(true);
      // the repair records the original's bytes; with no checksum row for the original, only its SHA-1
      const [repaired] = await sut.getByIds([finding.id]);
      expect(repaired.evidence).toMatchObject({
        fixState: 'part-saved',
        originalChecksum: originalSha1.toString('hex'),
      });
      expect(repaired.evidence).not.toHaveProperty('originalSha256');
      await expect(new AssetRepository(defaultDatabase).hasSha1OnlyRepairs(user.id)).resolves.toBe(true);
      const current = (
        await sql<{
          updateId: string;
          checksumAlgorithm: ChecksumAlgorithm;
        }>`SELECT "updateId", "checksumAlgorithm" FROM public.asset WHERE id = ${asset.id}::uuid`.execute(
          defaultDatabase,
        )
      ).rows[0];
      // the repair is the photo's own SHA-256 file now
      const from: { updateId: string; path: string; checksum: Buffer; algorithm?: ChecksumAlgorithm } = {
        updateId: current.updateId,
        path: repairedPath,
        checksum: repairedSha256,
        algorithm: current.checksumAlgorithm,
      };
      // a storage template move since the repair changed only the photo's path
      const movedPath = `/data/library/${user.id}/2026/IMG_0001.jpg`;
      await sql`UPDATE public.asset SET "originalPath" = ${movedPath} WHERE id = ${asset.id}::uuid`.execute(
        defaultDatabase,
      );
      const moved = (
        await sql<{ updateId: string }>`SELECT "updateId" FROM public.asset WHERE id = ${asset.id}::uuid`.execute(
          defaultDatabase,
        )
      ).rows[0];
      from.path = movedPath;
      from.updateId = moved.updateId;
      // the upload lookup finds the repaired photo by its original's bytes, wherever it is now
      const assets = new AssetRepository(defaultDatabase);
      await expect(assets.getRepairedByOriginal(user.id, [originalSha1])).resolves.toBe(asset.id);
      await expect(assets.getRepairedByOriginal(user.id, [Buffer.alloc(20, 3)])).resolves.toBeUndefined();
      const originalPath = `/data/upload/${user.id}/.library-care/${asset.id}-original.jpg`;

      // other bytes never replace the repair
      await expect(
        sut.restoreOriginalOverRepair({
          ...relink(originalPath, Buffer.alloc(20, 3), Buffer.alloc(32, 3), from),
          evidence: { fixState: 'found-again' },
        }),
      ).resolves.toBe(false);
      await expect(
        sut.restoreOriginalOverRepair({
          ...relink(originalPath, originalSha1, Buffer.alloc(32, 7), from),
          evidence: { fixState: 'found-again' },
        }),
      ).resolves.toBe(true);

      const rows = await sql<{ originalPath: string }>`
        SELECT "originalPath" FROM public.asset WHERE id = ${asset.id}::uuid`.execute(defaultDatabase);
      expect(rows.rows[0]).toEqual({ originalPath });
      await expect(sut.getByIds([finding.id])).resolves.toEqual([
        expect.objectContaining({
          status: MediaHealthStatus.Resolved,
          originalPath,
          evidence: expect.objectContaining({
            fixState: 'found-again',
            reason: 'original_restored_over_repair',
            previousPath: movedPath,
            // the damaged file stays where the repair kept it
            retainedPath: asset.originalPath,
          }),
        }),
      ]);
    });

    it('a repair records the original’s SHA-256 from its own checksum row, never a damaged file’s (FL-1472)', async () => {
      const { ctx, sut } = setup();
      const { user } = await ctx.newUser();
      const originalSha1 = Buffer.alloc(20, 5);
      const originalSha256 = Buffer.alloc(32, 5);
      const { result: asset } = await ctx.newAsset({ ownerId: user.id, checksum: originalSha1 });
      // the row describes the recorded original: its SHA-1 is the photo's checksum
      await sql`INSERT INTO public.asset_checksum ("assetId", sha1, sha256, "sizeInBytes", "verifiedPaths", "linkCount", evidence, "verifiedAt", "updatedAt")
        VALUES (${asset.id}::uuid, ${originalSha1}, ${originalSha256}, 50, ARRAY[${asset.originalPath}]::text[], 1, '{}'::jsonb, now(), now())`.execute(
        defaultDatabase,
      );
      const finding = await sut.upsertFinding({
        ...findingDto(asset.id, asset.originalPath, null),
        category: MediaHealthCategory.Corrupt,
        status: MediaHealthStatus.CorruptConfirmed,
      });
      assert.isDefined(finding);
      const sha1 = Buffer.alloc(20, 6);
      const sha256 = Buffer.alloc(32, 6);
      await expect(
        sut.replaceRepairedOriginal({
          expectedUpdateId: asset.updateId,
          expectedChecksumAlgorithm: asset.checksumAlgorithm,
          verifyCandidate: () => Promise.resolve({ sha1, sha256, sizeInBytes: 50 }),
          assetId: asset.id,
          ownerId: user.id,
          healthId: finding.id,
          expectedOriginalPath: asset.originalPath,
          expectedChecksum: originalSha1,
          originalPath: `/data/upload/${user.id}/.library-care/${asset.id}-repaired.jpg`,
          originalFileName: asset.originalFileName,
          sha1,
          sha256,
          sizeInBytes: 50,
          fileModifiedAt: new Date(),
          evidence: { fixState: 'repaired' },
        }),
      ).resolves.toBe(true);

      const [repaired] = await sut.getByIds([finding.id]);
      expect(repaired.evidence).toMatchObject({
        originalChecksum: originalSha1.toString('hex'),
        originalSha256: originalSha256.toString('hex'),
        repairedChecksum: sha256.toString('hex'),
      });
      // a SHA-256-only upload of the original finds it, with no hashing for its SHA-1
      const assets = new AssetRepository(defaultDatabase);
      await expect(assets.getRepairedByOriginal(user.id, [originalSha256])).resolves.toBe(asset.id);
      await expect(assets.hasSha1OnlyRepairs(user.id)).resolves.toBe(false);
      // a found file finds it whoever's folder it is in, and other contents do not
      const forAnyOwner = (isLocked: boolean) => [{ id: asset.id, ownerId: user.id, isLocked, deletedAt: null }];
      await expect(assets.getRepairedByOriginalForAnyOwner([originalSha256])).resolves.toEqual(forAnyOwner(false));
      await expect(assets.getRepairedByOriginalForAnyOwner([sha256])).resolves.toEqual([]);

      // once Locked: found for its owner's own work, never for a session that may not see Locked media
      await defaultDatabase
        .insertInto('asset_lock')
        .values({ assetId: asset.id, reason: AssetLockReason.Marked })
        .execute();
      await expect(assets.getRepairedByOriginal(user.id, [originalSha256])).resolves.toBeUndefined();
      await expect(assets.getRepairedByOriginal(user.id, [originalSha256], { lockedOwnerId: user.id })).resolves.toBe(
        asset.id,
      );
      await expect(assets.getRepairedByOriginalForAnyOwner([originalSha256])).resolves.toEqual(forAnyOwner(true));
      await expect(assets.isVisibleToUploader(user.id, asset.id, {})).resolves.toBe(false);
      await expect(assets.isVisibleToUploader(user.id, asset.id, { lockedOwnerId: user.id })).resolves.toBe(true);

      // in the Trash: an upload never finds it, and a found file is still recognised as its original
      await sql`UPDATE public.asset SET "deletedAt" = now(), status = 'trashed' WHERE id = ${asset.id}::uuid`.execute(
        defaultDatabase,
      );
      await expect(
        assets.getRepairedByOriginal(user.id, [originalSha256], { lockedOwnerId: user.id }),
      ).resolves.toBeUndefined();
      await expect(assets.getRepairedByOriginalForAnyOwner([originalSha256])).resolves.toEqual([
        { id: asset.id, ownerId: user.id, isLocked: true, deletedAt: expect.any(Date) },
      ]);
    });

    it('a scan that finds the file fine settles only open problems, saying so (FL-1472)', async () => {
      const { ctx, sut } = setup();
      const { user } = await ctx.newUser();
      const { asset } = await ctx.newAsset({ ownerId: user.id });
      const open = await sut.upsertFinding(findingDto(asset.id, asset.originalPath, null));
      const fixed = await sut.upsertFinding({
        ...findingDto(asset.id, asset.originalPath, null),
        category: MediaHealthCategory.Corrupt,
        status: MediaHealthStatus.Relinked,
        resolvedAt: new Date('2026-10-01T00:00:00.000Z'),
      });
      assert.isDefined(open);
      assert.isDefined(fixed);

      // a person's dismissal of an open problem is theirs to undo, whatever a scan finds
      const { asset: dismissedAsset } = await ctx.newAsset({ ownerId: user.id });
      const dismissed = await sut.upsertFinding({
        ...findingDto(dismissedAsset.id, dismissedAsset.originalPath, null),
        status: MediaHealthStatus.Dismissed,
        dismissedAt: new Date(),
      });
      assert.isDefined(dismissed);
      const [current, other] = await sut
        .getAssets([asset.id, dismissedAsset.id])
        .then((rows) => [asset.id, dismissedAsset.id].map((id) => rows.find((row) => row.id === id)!));
      await sut.markResolvedForAssets([MediaHealthCategory.Missing, MediaHealthCategory.Corrupt], [current, other]);
      await expect(sut.getByIds([dismissed.id])).resolves.toEqual([
        expect.objectContaining({ status: MediaHealthStatus.Dismissed, resolvedAt: null }),
      ]);

      const [settled, untouched] = await sut
        .getByIds([open.id, fixed.id])
        .then((rows) => [open.id, fixed.id].map((id) => rows.find((row) => row.id === id)!));
      expect(settled).toMatchObject({ status: MediaHealthStatus.Resolved });
      expect(settled.resolvedAt).not.toBeNull();
      // how the other was fixed, and when, stay as they were
      expect(untouched).toMatchObject({
        status: MediaHealthStatus.Relinked,
        resolvedAt: new Date('2026-10-01T00:00:00.000Z'),
      });
      const steps = await sql<{ healthId: string; step: string; outcome: string }>`
        SELECT "healthId", step, outcome FROM public.asset_health_step WHERE "assetId" = ${asset.id}::uuid`.execute(
        defaultDatabase,
      );
      expect(steps.rows).toEqual([{ healthId: open.id, step: 'checked', outcome: 'ok' }]);
    });

    it('markResolved moves the finding to resolved/info and stamps resolvedAt', async () => {
      const { ctx, sut } = setup();
      const { user } = await ctx.newUser();
      const { asset } = await ctx.newAsset({ ownerId: user.id });
      const run = await sut.createRun(MediaHealthCategory.Missing);
      const finding = await sut.upsertFinding(findingDto(asset.id, asset.originalPath, run.id));
      assert.isDefined(finding);

      await sut.markResolved(MediaHealthCategory.Missing, asset.id);

      const [resolved] = await sut.getByIds([finding.id]);
      expect(resolved).toMatchObject({ status: MediaHealthStatus.Resolved, severity: MediaHealthSeverity.Info });
      expect(resolved.resolvedAt).not.toBeNull();
    });

    it('markDismissed stamps dismissedAt; markStatus flips status only', async () => {
      const { ctx, sut } = setup();
      const { user } = await ctx.newUser();
      const { asset } = await ctx.newAsset({ ownerId: user.id });
      const run = await sut.createRun(MediaHealthCategory.Missing);
      const finding = await sut.upsertFinding(findingDto(asset.id, asset.originalPath, run.id));
      assert.isDefined(finding);

      await sut.markDismissed([finding.id]);
      let [row] = await sut.getByIds([finding.id]);
      expect(row.status).toBe(MediaHealthStatus.Dismissed);
      expect(row.dismissedAt).not.toBeNull();

      await sut.markStatus([finding.id], MediaHealthStatus.Relinked);
      [row] = await sut.getByIds([finding.id]);
      expect(row.status).toBe(MediaHealthStatus.Relinked);
    });

    it('records the status a dismissal replaced and reopens to it only while still dismissed (FL-69, UT-2)', async () => {
      const { ctx, sut } = setup();
      const { user } = await ctx.newUser();
      const { asset } = await ctx.newAsset({ ownerId: user.id });
      const run = await sut.createRun(MediaHealthCategory.Missing);
      const finding = await sut.upsertFinding({
        ...findingDto(asset.id, asset.originalPath, run.id),
        resolution: { autoRelinkable: false },
      });
      assert.isDefined(finding);

      await sut.markDismissed([finding.id]);
      await sut.markDismissed([finding.id]);
      let [row] = await sut.getByIds([finding.id]);
      expect(row.resolution).toEqual({ autoRelinkable: false, dismissedFrom: MediaHealthStatus.Missing });

      await expect(sut.reopenFinding(finding.id, MediaHealthStatus.Trashed, MediaHealthStatus.Missing)).resolves.toBe(
        false,
      );
      await expect(sut.reopenFinding(finding.id, MediaHealthStatus.Dismissed, MediaHealthStatus.Missing)).resolves.toBe(
        true,
      );
      [row] = await sut.getByIds([finding.id]);
      expect(row).toMatchObject({
        status: MediaHealthStatus.Missing,
        dismissedAt: null,
        resolution: { autoRelinkable: false },
      });
      expect(row.resolution).not.toHaveProperty('dismissedFrom');
    });
  });

  describe('replaceCandidates', () => {
    it('replaces the candidate set and orders by visual match score', async () => {
      const { ctx, sut } = setup();
      const { user } = await ctx.newUser();
      const { asset } = await ctx.newAsset({ ownerId: user.id });
      const run = await sut.createRun(MediaHealthCategory.Missing);
      const finding = await sut.upsertFinding(findingDto(asset.id, asset.originalPath, run.id));
      assert.isDefined(finding);
      const candidate = (candidatePath: string, visualMatchScore: number) => ({
        healthId: finding.id,
        candidatePath,
        status: MediaHealthStatus.Candidate,
        visualMatchScore,
        evidence: {},
        resolution: {},
        checkedAt: new Date(),
      });

      await sut.replaceCandidates(finding.id, [candidate('/old/a.jpg', 0.5)]);
      await sut.replaceCandidates(finding.id, [candidate('/new/low.jpg', 0.4), candidate('/new/high.jpg', 0.9)]);

      const candidates = await sut.getCandidatesByHealthIds([finding.id]);
      expect(candidates.map(({ candidatePath }) => candidatePath)).toEqual(['/new/high.jpg', '/new/low.jpg']);
    });

    it('rejects candidates that belong to a different finding', async () => {
      const { ctx, sut } = setup();
      const { user } = await ctx.newUser();
      const { asset } = await ctx.newAsset({ ownerId: user.id });
      const run = await sut.createRun(MediaHealthCategory.Missing);
      const finding = await sut.upsertFinding(findingDto(asset.id, asset.originalPath, run.id));
      assert.isDefined(finding);

      await expect(
        sut.replaceCandidates(finding.id, [
          {
            healthId: '00000000-0000-4000-a000-000000000009',
            candidatePath: '/x.jpg',
            status: MediaHealthStatus.Candidate,
            visualMatchScore: 0.5,
            evidence: {},
            resolution: {},
            checkedAt: new Date(),
          },
        ]),
      ).rejects.toThrow('Cannot replace media-health candidates for multiple findings');
    });
  });

  describe('Locked media (FL-34)', () => {
    it("lists Locked media to an interactive read only for its owner's elevated session", async () => {
      const { ctx, sut } = setup();
      const { user } = await ctx.newUser();
      const { result: timeline } = await ctx.newAsset({ ownerId: user.id });
      const { result: locked } = await ctx.newAsset({ ownerId: user.id, visibility: AssetVisibility.Locked });
      await sut.upsertFinding(findingDto(timeline.id, timeline.originalPath, null));
      const lockedFinding = await sut.upsertFinding(findingDto(locked.id, locked.originalPath, null));
      assert.isDefined(lockedFinding);

      const ordinary = {};
      const elevated = { lockedOwnerId: user.id };
      const listed = async (privacy?: { lockedOwnerId?: string }) =>
        (await sut.list({ ownerId: user.id, privacy, size: 10 })).map(({ assetId }) => assetId).sort();

      await expect(listed(ordinary)).resolves.toEqual([timeline.id]);
      await expect(listed(elevated)).resolves.toEqual([timeline.id, locked.id].sort());
      await expect(sut.count({ ownerId: user.id, privacy: ordinary })).resolves.toBe(1);
      await expect(sut.getByIds([lockedFinding.id], user.id, ordinary)).resolves.toEqual([]);
      await expect(sut.getAssets([locked.id], user.id, ordinary)).resolves.toEqual([]);
      // the row carries the lock, so the response reports it as `locked`
      await expect(sut.getAssets([locked.id], user.id, elevated)).resolves.toEqual([
        expect.objectContaining({ id: locked.id, isLocked: true }),
      ]);
      await expect(sut.getAssets([timeline.id], user.id, elevated)).resolves.toEqual([
        expect.objectContaining({ id: timeline.id, isLocked: false }),
      ]);

      // a background job passes no privacy and still sees the Locked finding
      await expect(listed()).resolves.toEqual([timeline.id, locked.id].sort());
      await expect(sut.getByIds([lockedFinding.id], user.id)).resolves.toEqual([
        expect.objectContaining({ id: lockedFinding.id }),
      ]);
    });
  });
  describe('steps', () => {
    it('appends and lists steps in order', async () => {
      const { ctx, sut } = setup();
      const { user } = await ctx.newUser();
      const { result: asset } = await ctx.newAsset({ ownerId: user.id });
      const finding = await sut.upsertFinding(findingDto(asset.id, asset.originalPath, null));
      assert.isDefined(finding);
      const at = new Date('2026-11-01T10:00:00.000Z');
      const later = new Date('2026-11-01T10:05:00.000Z');
      const base = { healthId: finding.id, assetId: asset.id };

      await sut.appendSteps([]);
      await sut.appendSteps([
        { ...base, step: 'checked', outcome: 'ok', at },
        { ...base, step: 'searched-copy', outcome: 'not-found', facts: { looked: 2 }, at },
        { ...base, step: 'repaired', outcome: 'ok', undo: { restore: '/a' }, at: later },
      ]);

      const steps = await sut.listSteps(finding.id);
      // the two sharing `at` come first, ordered by id (a v7 uuid is not strictly monotonic within a millisecond)
      const [first, second, third] = steps;
      expect(first.id < second.id).toBe(true);
      expect([first.step, second.step].sort()).toEqual(['checked', 'searched-copy']);
      expect(third).toMatchObject({ step: 'repaired', undo: { restore: '/a' }, at: later });
      const byStep = Object.fromEntries(steps.map((row) => [row.step, row]));
      expect(byStep['checked']).toMatchObject({ outcome: 'ok', facts: {}, undo: null, at });
      expect(byStep['searched-copy']).toMatchObject({ outcome: 'not-found', facts: { looked: 2 } });
    });

    it('lists steps appended without `at` in insertion order', async () => {
      const { ctx, sut } = setup();
      const { user } = await ctx.newUser();
      const { result: asset } = await ctx.newAsset({ ownerId: user.id });
      const finding = await sut.upsertFinding(findingDto(asset.id, asset.originalPath, null));
      assert.isDefined(finding);
      const base = { healthId: finding.id, assetId: asset.id };

      // one multi-row call: the rows must not share a timestamp
      await sut.appendSteps([
        { ...base, step: 'repaired', outcome: 'ok' },
        { ...base, step: 'kept-damaged', outcome: 'info' },
        { ...base, step: 'checked', outcome: 'ok' },
      ]);
      await expect(sut.listSteps(finding.id)).resolves.toMatchObject([
        { step: 'repaired' },
        { step: 'kept-damaged' },
        { step: 'checked' },
      ]);

      // separate calls inside one transaction keep call order
      const { result: other } = await ctx.newAsset({ ownerId: user.id });
      const second = await sut.upsertFinding(findingDto(other.id, other.originalPath, null));
      assert.isDefined(second);
      const otherBase = { healthId: second.id, assetId: other.id };
      await defaultDatabase.transaction().execute(async (trx) => {
        await sut.appendSteps([{ ...otherBase, step: 'moved', outcome: 'ok' }], trx);
        await sut.appendSteps([{ ...otherBase, step: 'undone', outcome: 'ok' }], trx);
        await sut.appendSteps([{ ...otherBase, step: 'removed', outcome: 'ok' }], trx);
      });
      await expect(sut.listSteps(second.id)).resolves.toMatchObject([
        { step: 'moved' },
        { step: 'undone' },
        { step: 'removed' },
      ]);
    });

    it('writes in the caller transaction', async () => {
      const { ctx, sut } = setup();
      const { user } = await ctx.newUser();
      const { result: asset } = await ctx.newAsset({ ownerId: user.id });
      const finding = await sut.upsertFinding(findingDto(asset.id, asset.originalPath, null));
      assert.isDefined(finding);

      await expect(
        defaultDatabase.transaction().execute(async (trx) => {
          await sut.appendSteps([{ healthId: finding.id, assetId: asset.id, step: 'checked', outcome: 'ok' }], trx);
          throw new Error('rolled back');
        }),
      ).rejects.toThrow('rolled back');
      await expect(sut.listSteps(finding.id)).resolves.toEqual([]);
    });

    it('steps go with their finding', async () => {
      const { ctx, sut } = setup();
      const { user } = await ctx.newUser();
      const { result: asset } = await ctx.newAsset({ ownerId: user.id });
      const finding = await sut.upsertFinding(findingDto(asset.id, asset.originalPath, null));
      assert.isDefined(finding);
      await sut.appendSteps([{ healthId: finding.id, assetId: asset.id, step: 'not-on-drive', outcome: 'info' }]);
      await expect(sut.listSteps(finding.id)).resolves.toHaveLength(1);

      await defaultDatabase.deleteFrom('asset').where('id', '=', asset.id).execute();

      await expect(sut.listSteps(finding.id)).resolves.toEqual([]);
    });
  });

  describe('fix writes (FL-1337)', () => {
    it("clears a photo's processing failures, and the steps they set aside, once it has another file (FL-845)", async () => {
      const { ctx, sut } = setup();
      const { user } = await ctx.newUser();
      const { result: fixed } = await ctx.newAsset({ ownerId: user.id });
      const { result: other } = await ctx.newAsset({ ownerId: user.id });
      const fail = async (assetId: string, name: JobName, times: number) => {
        for (let attempt = 0; attempt < times; attempt++) {
          await recordProcessingFailure(defaultDatabase, { name, assetId }, 'bad data');
        }
      };
      // three failed tries set its previews aside; its details failed once
      await fail(fixed.id, JobName.AssetGenerateThumbnails, 3);
      await fail(fixed.id, JobName.AssetExtractMetadata, 1);
      await fail(other.id, JobName.AssetGenerateThumbnails, 3);
      await new ContentCredentialRepository(defaultDatabase).keepForRetry([fixed.id]);
      await defaultDatabase
        .insertInto('asset_processing_failure')
        .values({
          assetId: fixed.id,
          step: CAMERA_DETAILS_STEP,
          attempts: 0,
          lastError: 'away',
          lastFailedAt: new Date(),
        })
        .execute();
      const store = new SqlQueueStore(defaultDatabase);
      const queue = `library-care-${randomUUID()}`;
      await store.initialize([queue], randomUUID());
      const thumbnails = (id: string) =>
        store.enqueue([
          {
            queue,
            name: JobName.AssetGenerateThumbnails,
            data: { id },
            safeToRetry: true,
            sensitive: false,
            deadlineMs: 30_000,
          },
        ]);
      expect(await thumbnails(fixed.id)).toBe(0);

      await sut.clearProcessingFailures(fixed.id);

      await expect(
        defaultDatabase
          .selectFrom('asset_processing_failure')
          .select(['assetId', 'step'])
          .where('assetId', 'in', [fixed.id, other.id])
          .orderBy('step')
          .execute(),
      ).resolves.toEqual([
        { assetId: other.id, step: JobName.AssetGenerateThumbnails },
        // the passes for camera details and Content Credentials have still to read the fixed photo (FL-2502, FL-2192)
        { assetId: fixed.id, step: CAMERA_DETAILS_STEP },
        { assetId: fixed.id, step: CONTENT_CREDENTIALS_STEP },
      ]);
      // the fixed photo's previews are made again; another photo's set-aside stays as it was
      expect(await thumbnails(fixed.id)).toBe(1);
      expect(await thumbnails(other.id)).toBe(0);
    });

    it("claims an owner's waiting findings for one search, which a retry and a stopped search's successor claim again", async () => {
      const { ctx, sut } = setup();
      const [{ user }, { user: other }] = await Promise.all([ctx.newUser(), ctx.newUser()]);
      const waitingFor = async (ownerId: string, searchPending: unknown, settled = false) => {
        const { result: asset } = await ctx.newAsset({ ownerId });
        const finding = await sut.upsertFinding({
          ...findingDto(asset.id, asset.originalPath, null),
          evidence: { reason: 'stat failed', searchPending },
          ...(settled && { resolvedAt: new Date() }),
        });
        assert.isDefined(finding);
        return finding.id;
      };
      // live searches: one is the step that started it (its id), the other carries on (its `searchId`)
      const search = randomUUID();
      const live = randomUUID();
      const liveJob = randomUUID();
      const step = (id: string, data: Record<string, unknown>, queue = 'mediaHealth') =>
        sql`INSERT INTO job (id, queue, name, data, "safeToRetry", "deadlineMs")
          VALUES (${id}::uuid, ${queue}, 'MediaHealthLocateMissing', ${JSON.stringify(data)}::text::jsonb, true, 60000)`.execute(
          defaultDatabase,
        );
      await sql`INSERT INTO job_queue (name) VALUES ('mediaHealth'), ('elsewhere') ON CONFLICT DO NOTHING`.execute(
        defaultDatabase,
      );
      await step(search, { userId: user.id, pending: true });
      await step(liveJob, { userId: user.id, pending: true, searchId: live, ids: [] });
      // a job of that name in another queue is not Library care's search: it carries no claim
      const stray = randomUUID();
      const strayJob = randomUUID();
      await step(strayJob, { userId: user.id, pending: true, searchId: stray, ids: [] }, 'elsewhere');
      const waiting = await waitingFor(user.id, true);
      const walking = await waitingFor(user.id, { search: live });
      const stopped = await waitingFor(user.id, { search: randomUUID() });
      const strayed = await waitingFor(user.id, { search: stray });
      // a claim that does not name a search by its id is never mistaken for one, and fails nothing
      const unnamed = await waitingFor(user.id, { search: 'not-a-job-id' });
      await waitingFor(user.id, false);
      await waitingFor(user.id, true, true);
      await waitingFor(other.id, true);

      try {
        await expect(sut.claimSearchPending(user.id, search).then((ids) => ids.sort())).resolves.toEqual(
          [waiting, stopped, strayed, unnamed].sort(),
        );
        const [claimed] = await sut.getByIds([waiting]);
        expect(claimed.evidence).toEqual({ reason: 'stat failed', searchPending: { search } });
        // a search asked for meanwhile leaves them to this one, and to the live one its own
        await expect(sut.claimSearchPending(user.id, randomUUID())).resolves.toEqual([]);
        await expect(sut.getByIds([walking])).resolves.toEqual([
          expect.objectContaining({ evidence: expect.objectContaining({ searchPending: { search: live } }) }),
        ]);
        // a retried step claims the same findings again
        await expect(sut.claimSearchPending(user.id, search).then((ids) => ids.sort())).resolves.toEqual(
          [waiting, stopped, strayed, unnamed].sort(),
        );
        // once no step of the live search is live (it failed or was stopped), the next search claims its findings
        await sql`UPDATE job SET state = 'failed', "finishedAt" = now() WHERE id = ${liveJob}::uuid`.execute(
          defaultDatabase,
        );
        await expect(sut.claimSearchPending(user.id, randomUUID())).resolves.toEqual([walking]);
      } finally {
        await sql`DELETE FROM job WHERE id IN (${search}::uuid, ${liveJob}::uuid, ${strayJob}::uuid)`.execute(
          defaultDatabase,
        );
      }
    });

    it('keeps the search a finding waits for when a check records it again', async () => {
      const { ctx, sut } = setup();
      const { user } = await ctx.newUser();
      const { result: asset } = await ctx.newAsset({ ownerId: user.id });
      const missing = findingDto(asset.id, asset.originalPath, null);
      const finding = await sut.upsertFinding(missing);
      assert.isDefined(finding);
      await sut.settleFinding({ healthId: finding.id, evidence: { searchPending: true } });

      // the nightly check, or the viewer, records the same open problem again
      await sut.upsertFinding({ ...missing, evidence: { reason: 'source_file_missing_or_unreadable' } });
      await expect(sut.getByIds([finding.id])).resolves.toEqual([
        expect.objectContaining({ evidence: { reason: 'source_file_missing_or_unreadable', searchPending: true } }),
      ]);
    });

    it("writes a new finding's first step with that finding's id, in the same transaction", async () => {
      const { ctx, sut } = setup();
      const { user } = await ctx.newUser();
      const { result: asset } = await ctx.newAsset({ ownerId: user.id });

      const finding = await sut.upsertFinding({
        ...findingDto(asset.id, asset.originalPath, null),
        steps: [{ step: 'not-on-drive', outcome: 'failed', facts: { folder: '2020/08', name: 'IMG_3310.jpg' } }],
      });
      assert.isDefined(finding);
      await expect(sut.listSteps(finding.id)).resolves.toEqual([
        expect.objectContaining({
          healthId: finding.id,
          assetId: asset.id,
          step: 'not-on-drive',
          outcome: 'failed',
          facts: { folder: '2020/08', name: 'IMG_3310.jpg' },
        }),
      ]);

      // a step that cannot be written takes its finding with it
      const { result: other } = await ctx.newAsset({ ownerId: user.id });
      await expect(
        sut.upsertFinding({
          ...findingDto(other.id, other.originalPath, null),
          steps: [{ step: 'not-on-drive', outcome: 'failed', assetId: '00000000-0000-4000-8000-000000000000' }],
        }),
      ).rejects.toThrow();
      await expect(sut.getFindingsForAsset(other.id)).resolves.toEqual([]);

      // a refused finding (the asset's file is another now) writes no step either
      await expect(
        sut.upsertFinding({
          ...findingDto(other.id, '/somewhere/else.jpg', null),
          steps: [{ step: 'not-on-drive', outcome: 'failed' }],
        }),
      ).resolves.toBeUndefined();
      await expect(sut.getFindingsForAsset(other.id)).resolves.toEqual([]);
    });

    it('keeps a declined repair, and the fix state of the same open problem, when a check records it again', async () => {
      const { ctx, sut } = setup();
      const { user } = await ctx.newUser();
      const { result: asset } = await ctx.newAsset({ ownerId: user.id });
      const damaged = {
        ...findingDto(asset.id, asset.originalPath, null),
        category: MediaHealthCategory.Corrupt,
        status: MediaHealthStatus.CorruptConfirmed,
      };
      const finding = await sut.upsertFinding(damaged);
      assert.isDefined(finding);
      await expect(
        sut.settleFinding({ healthId: finding.id, evidence: { fixState: 'cant-repair', autoRepairDeclined: true } }),
      ).resolves.toBe(true);

      // the nightly check finds the same damage
      await sut.upsertFinding({ ...damaged, evidence: { reason: 'decode_failed' } });
      await expect(sut.getByIds([finding.id])).resolves.toEqual([
        expect.objectContaining({
          evidence: { reason: 'decode_failed', fixState: 'cant-repair', autoRepairDeclined: true },
        }),
      ]);

      // F6: another status while it stays open is the same problem, and keeps how the fix left it
      await sut.upsertFinding({ ...damaged, status: MediaHealthStatus.CorruptSuspect, evidence: { reason: 'x' } });
      await expect(sut.getByIds([finding.id])).resolves.toEqual([
        expect.objectContaining({ evidence: { reason: 'x', fixState: 'cant-repair', autoRepairDeclined: true } }),
      ]);

      // a closed problem that comes back starts the fix state afresh, but never forgets "don't repair this again"
      await sut.markResolved(MediaHealthCategory.Corrupt, asset.id);
      await sut.upsertFinding({ ...damaged, evidence: { reason: 'y' } });
      await expect(sut.getByIds([finding.id])).resolves.toEqual([
        expect.objectContaining({ evidence: { reason: 'y', autoRepairDeclined: true }, resolvedAt: null }),
      ]);
    });

    it('keeps a missing file’s Keep and search while its copies come and go, and starts afresh once dismissed (F6)', async () => {
      const { ctx, sut } = setup();
      const { user } = await ctx.newUser();
      const { result: asset } = await ctx.newAsset({ ownerId: user.id });
      const missing = findingDto(asset.id, asset.originalPath, null);
      const finding = await sut.upsertFinding(missing);
      assert.isDefined(finding);
      await sut.settleFinding({ healthId: finding.id, evidence: { fixState: 'left-as-is', searchPending: false } });
      const evidence = async () => (await sut.getByIds([finding.id]))[0].evidence;

      // a search found copies Frameleaf may not use by itself, then the weekly check finds it missing again
      for (const status of [MediaHealthStatus.Found, MediaHealthStatus.Candidate, MediaHealthStatus.Missing]) {
        await sut.upsertFinding({ ...missing, status, evidence: { reason: 'source_file_missing_or_unreadable' } });
        await expect(evidence()).resolves.toEqual({
          reason: 'source_file_missing_or_unreadable',
          fixState: 'left-as-is',
          searchPending: false,
        });
      }

      // dismissed, then found again by a check: a new problem, for the fix to look at afresh
      await sut.markDismissed([finding.id]);
      await sut.upsertFinding({ ...missing, evidence: { reason: 'source_file_missing_or_unreadable' } });
      const [reopened] = await sut.getByIds([finding.id]);
      expect(reopened).toMatchObject({ dismissedAt: null, evidence: { reason: 'source_file_missing_or_unreadable' } });
      expect(reopened.evidence).not.toHaveProperty('fixState');
    });

    it('writes what a search found onto the finding as it is now, and never onto a closed one (F7)', async () => {
      const { ctx, sut } = setup();
      const { user } = await ctx.newUser();
      const { result: asset } = await ctx.newAsset({ ownerId: user.id });
      const [current] = await sut.getAssets([asset.id]);
      const run = await sut.createRun(MediaHealthCategory.Missing, user.id);
      const finding = await sut.upsertFinding({
        ...findingDto(asset.id, asset.originalPath, null),
        evidence: { reason: 'source_file_missing_or_unreadable', source: 'import' },
        resolution: { chosenCandidateId: randomUUID(), note: 'kept' },
      });
      assert.isDefined(finding);
      // the search claimed it and walked; meanwhile the person kept it as it is
      await sut.settleFinding({ healthId: finding.id, evidence: { searchPending: { search: 'walk' } } });
      await sut.settleFinding({ healthId: finding.id, evidence: { fixState: 'left-as-is', searchPending: false } });
      const result = {
        healthId: finding.id,
        assetId: asset.id,
        expectedUpdateId: current.updateId,
        originalPath: asset.originalPath,
        evidence: { candidateCount: 2, validatedCandidateCount: 2, searchTruncated: false },
        resolution: { autoRelinkable: false },
      };

      await expect(
        sut.recordSearchResult({
          ...result,
          found: { status: MediaHealthStatus.Found, severity: MediaHealthSeverity.Warning, runId: run.id },
        }),
      ).resolves.toBe(true);
      const [written] = await sut.getByIds([finding.id]);
      expect(written).toMatchObject({
        status: MediaHealthStatus.Found,
        severity: MediaHealthSeverity.Warning,
        runId: run.id,
        dismissedAt: null,
        resolvedAt: null,
        // the Keep made during the walk stays; only the search's own keys are added
        evidence: {
          reason: 'source_file_missing_or_unreadable',
          source: 'import',
          fixState: 'left-as-is',
          searchPending: false,
          candidateCount: 2,
          validatedCandidateCount: 2,
          searchTruncated: false,
        },
        // a choice from the old candidate list no longer applies
        resolution: { note: 'kept', autoRelinkable: false },
      });

      // damage the search looked behind keeps its status and the time it was confirmed
      const confirmedAt = written.checkedAt;
      await sut.recordSearchResult({ ...result, evidence: { candidateCount: 0 }, resolution: {} });
      await expect(sut.getByIds([finding.id])).resolves.toEqual([
        expect.objectContaining({ status: MediaHealthStatus.Found, checkedAt: confirmedAt }),
      ]);

      // dismissed during the walk: left as it is
      await sut.markDismissed([finding.id]);
      await expect(sut.recordSearchResult(result)).resolves.toBe(false);
      const [dismissed] = await sut.getByIds([finding.id]);
      expect(dismissed.dismissedAt).not.toBeNull();
      expect(dismissed.evidence).toMatchObject({ candidateCount: 0 });

      // put back by an upload during the walk (resolved): left as it is too
      await sut.reopenFinding(finding.id, MediaHealthStatus.Dismissed, MediaHealthStatus.Found);
      await sut.settleFinding({
        healthId: finding.id,
        evidence: { fixState: 'found-again' },
        status: MediaHealthStatus.Relinked,
      });
      await expect(
        sut.recordSearchResult({
          ...result,
          found: { status: MediaHealthStatus.Missing, severity: MediaHealthSeverity.Critical, runId: null },
        }),
      ).resolves.toBe(false);
      await expect(sut.getByIds([finding.id])).resolves.toEqual([
        expect.objectContaining({
          status: MediaHealthStatus.Relinked,
          evidence: expect.objectContaining({ fixState: 'found-again' }),
        }),
      ]);
    });

    it('writes no search result once the photo has another file than the one searched for', async () => {
      const { ctx, sut } = setup();
      const { user } = await ctx.newUser();
      const { result: asset } = await ctx.newAsset({ ownerId: user.id });
      const [current] = await sut.getAssets([asset.id]);
      const finding = await sut.upsertFinding(findingDto(asset.id, asset.originalPath, null));
      assert.isDefined(finding);
      const result = {
        healthId: finding.id,
        assetId: asset.id,
        originalPath: asset.originalPath,
        evidence: { candidateCount: 1 },
        resolution: {},
      };

      await expect(sut.recordSearchResult({ ...result, expectedUpdateId: randomUUID() })).resolves.toBe(false);
      await expect(
        sut.recordSearchResult({ ...result, expectedUpdateId: current.updateId, originalPath: '/elsewhere.jpg' }),
      ).resolves.toBe(false);
      await expect(sut.getByIds([finding.id])).resolves.toEqual([
        expect.objectContaining({ evidence: { reason: 'stat failed' } }),
      ]);
    });

    it('settles a finding with its steps, keeping what the patch leaves out, and never a dismissed one', async () => {
      const { ctx, sut } = setup();
      const { user } = await ctx.newUser();
      const { result: asset } = await ctx.newAsset({ ownerId: user.id });
      const finding = await sut.upsertFinding({
        ...findingDto(asset.id, asset.originalPath, null),
        evidence: { reason: 'stat failed', autoRepairDeclined: true },
      });
      assert.isDefined(finding);

      await expect(
        sut.settleFinding({
          healthId: finding.id,
          evidence: { fixState: 'waiting-phone' },
          steps: [{ step: 'asked-phones', outcome: 'waiting' }],
        }),
      ).resolves.toBe(true);
      await expect(sut.getByIds([finding.id])).resolves.toEqual([
        expect.objectContaining({
          evidence: { reason: 'stat failed', autoRepairDeclined: true, fixState: 'waiting-phone' },
          resolvedAt: null,
        }),
      ]);
      await expect(sut.listSteps(finding.id)).resolves.toMatchObject([{ step: 'asked-phones', outcome: 'waiting' }]);

      // settled as fixed: resolved now
      await sut.settleFinding({
        healthId: finding.id,
        evidence: { fixState: 'restored' },
        status: MediaHealthStatus.Relinked,
      });
      const [fixed] = await sut.getByIds([finding.id]);
      expect(fixed).toMatchObject({ status: MediaHealthStatus.Relinked, evidence: { fixState: 'restored' } });
      expect(fixed.resolvedAt).toBeInstanceOf(Date);

      // the person dismissed it meanwhile: the fix leaves it as it is
      await sut.markDismissed([finding.id]);
      await expect(
        sut.settleFinding({
          healthId: finding.id,
          evidence: { fixState: 'missing' },
          steps: [{ step: 'asked-phones', outcome: 'not-found' }],
        }),
      ).resolves.toBe(false);
      await expect(sut.listSteps(finding.id)).resolves.toHaveLength(1);
    });

    it('keeps the fix state a repair is given, and writes its steps with it', async () => {
      const { ctx, sut } = setup();
      const { user } = await ctx.newUser();
      const damagedSha1 = Buffer.alloc(20, 7);
      const { result: asset } = await ctx.newAsset({ ownerId: user.id, checksum: damagedSha1 });
      const finding = await sut.upsertFinding({
        ...findingDto(asset.id, asset.originalPath, null),
        category: MediaHealthCategory.Corrupt,
        status: MediaHealthStatus.CorruptConfirmed,
      });
      assert.isDefined(finding);
      const repairedPath = `/data/upload/${user.id}/.library-care/${asset.id}-repaired.jpg`;
      const sha1 = Buffer.alloc(20, 8);
      const sha256 = Buffer.alloc(32, 9);

      await expect(
        sut.replaceRepairedOriginal({
          expectedUpdateId: asset.updateId,
          expectedChecksumAlgorithm: asset.checksumAlgorithm,
          verifyCandidate: () => Promise.resolve({ sha1, sha256, sizeInBytes: 50 }),
          assetId: asset.id,
          ownerId: user.id,
          healthId: finding.id,
          expectedOriginalPath: asset.originalPath,
          expectedChecksum: damagedSha1,
          originalPath: repairedPath,
          originalFileName: asset.originalFileName,
          sha1,
          sha256,
          sizeInBytes: 50,
          fileModifiedAt: new Date(),
          provenance: { recoveredBy: user.id, automatic: true, repairMethod: 'rebuilt' },
          evidence: { fixState: 'part-saved', partSaved: true },
          steps: [{ step: 'repaired', outcome: 'ok', facts: { method: 'rebuilt', percentSaved: 92 } }],
        }),
      ).resolves.toBe(true);

      await expect(sut.getByIds([finding.id])).resolves.toEqual([
        expect.objectContaining({
          status: MediaHealthStatus.Resolved,
          evidence: expect.objectContaining({
            fixState: 'part-saved',
            partSaved: true,
            reason: 'repaired_damaged_file',
            retainedPath: asset.originalPath,
          }),
        }),
      ]);
      await expect(sut.listSteps(finding.id)).resolves.toMatchObject([
        { step: 'repaired', outcome: 'ok', facts: { method: 'rebuilt', percentSaved: 92 }, assetId: asset.id },
      ]);

      // where the damaged file is kept now, with the step Undo reads
      const keptPath = `/data/upload/${user.id}/.library-care/${asset.id}-${finding.id}.damaged.jpg`;
      await sut.setRetainedPath(finding.id, keptPath, [
        { step: 'kept-damaged', outcome: 'info', undo: { kind: 'repair', previousPath: keptPath } },
      ]);
      await expect(sut.getByIds([finding.id])).resolves.toEqual([
        expect.objectContaining({
          evidence: expect.objectContaining({ retainedPath: keptPath, fixState: 'part-saved' }),
        }),
      ]);
      await expect(sut.listSteps(finding.id)).resolves.toMatchObject([
        { step: 'repaired' },
        { step: 'kept-damaged', undo: { kind: 'repair', previousPath: keptPath } },
      ]);
    });

    it("keeps the fix state a relink is given, and completes its Undo with the asset's new file", async () => {
      const { asset, candidate, finding, recoveredPath, sha1, sha256, sut, user } = await arrangeManagedRelink();
      await sut.settleFinding({ healthId: finding.id, evidence: { autoRepairDeclined: true } });

      await expect(
        sut.relinkManagedAsset({
          expectedUpdateId: asset.updateId,
          expectedChecksumAlgorithm: asset.checksumAlgorithm,
          verifyCandidate: () => Promise.resolve({ sha1, sha256, sizeInBytes: 100 }),
          assetId: asset.id,
          candidateId: candidate.id,
          ownerId: user.id,
          healthId: finding.id,
          expectedOriginalPath: asset.originalPath,
          originalPath: recoveredPath,
          originalFileName: asset.originalFileName,
          expectedChecksum: sha1,
          sha1,
          sha256,
          sizeInBytes: 100,
          fileModifiedAt: new Date(),
          evidence: { fixState: 'found-again' },
          steps: [
            { step: 'searched-copy', outcome: 'ok', facts: { copies: 1 } },
            { step: 'put-back', outcome: 'ok', undo: { kind: 'relink', previousPath: asset.originalPath } },
          ],
        }),
      ).resolves.toBe(true);

      await expect(sut.getByIds([finding.id])).resolves.toEqual([
        expect.objectContaining({
          status: MediaHealthStatus.Relinked,
          evidence: expect.objectContaining({
            fixState: 'found-again',
            autoRepairDeclined: true,
            reason: 'candidate_relinked',
          }),
        }),
      ]);
      await expect(sut.listSteps(finding.id)).resolves.toMatchObject([
        { step: 'searched-copy', undo: null },
        {
          step: 'put-back',
          undo: {
            kind: 'relink',
            previousPath: asset.originalPath,
            originalPath: recoveredPath,
            checksum: sha256.toString('hex'),
          },
        },
      ]);
    });
  });

  describe('file problems (FL-1337)', () => {
    const days = (count: number) => new Date(Date.now() - count * 24 * 60 * 60 * 1000);
    /** One finding as a fix left it: its fix state, and when it was resolved or dismissed. */
    const arrangeProblem = async (
      sut: MediaHealthRepository,
      asset: { id: string; originalPath: string },
      state: {
        category?: MediaHealthCategory;
        status?: MediaHealthStatus;
        evidence?: Record<string, unknown>;
        resolvedAt?: Date | null;
        dismissedAt?: Date | null;
        updatedAt?: Date;
      } = {},
    ) => {
      const finding = await sut.upsertFinding({
        ...findingDto(asset.id, asset.originalPath, null),
        ...(state.category && { category: state.category }),
        ...(state.status && { status: state.status }),
        evidence: state.evidence ?? {},
      });
      assert.isDefined(finding);
      await defaultDatabase
        .updateTable('asset_health')
        .set({ resolvedAt: state.resolvedAt ?? null, dismissedAt: state.dismissedAt ?? null })
        .where('id', '=', finding.id)
        .execute();
      if (state.updatedAt) {
        // the update trigger stamps updatedAt; a test sets the order it wants afterwards
        await sql`ALTER TABLE asset_health DISABLE TRIGGER "asset_health_updatedAt"`.execute(defaultDatabase);
        await defaultDatabase
          .updateTable('asset_health')
          .set({ updatedAt: state.updatedAt })
          .where('id', '=', finding.id)
          .execute();
        await sql`ALTER TABLE asset_health ENABLE TRIGGER "asset_health_updatedAt"`.execute(defaultDatabase);
      }
      return finding;
    };
    const listed = async (
      sut: MediaHealthRepository,
      tab: 'needs' | 'fixed' | 'kept',
      ownerId?: string,
      privacy: { lockedOwnerId?: string } = {},
    ) => (await sut.listFileProblems({ tab, ownerId, privacy, take: 50, skip: 0 })).map(({ id }) => id);

    it('flags a photo by its open problem only, the missing one first (viewer)', async () => {
      const { ctx, sut } = setup();
      const { user } = await ctx.newUser();
      const { result: asset } = await ctx.newAsset({ ownerId: user.id });
      const damaged = await arrangeProblem(sut, asset, {
        category: MediaHealthCategory.Corrupt,
        evidence: { fixState: 'cant-repair' },
      });
      await expect(sut.getOpenFileProblem(asset.id)).resolves.toEqual({
        id: damaged.id,
        category: MediaHealthCategory.Corrupt,
      });

      const missing = await arrangeProblem(sut, asset, { category: MediaHealthCategory.Missing });
      await expect(sut.getOpenFileProblem(asset.id)).resolves.toEqual({
        id: missing.id,
        category: MediaHealthCategory.Missing,
      });

      // fixed and kept as it is flag nothing
      await defaultDatabase
        .updateTable('asset_health')
        .set({ resolvedAt: new Date(), evidence: sql`'{"fixState":"repaired"}'::jsonb` })
        .where('id', '=', missing.id)
        .execute();
      await defaultDatabase
        .updateTable('asset_health')
        .set({ evidence: sql`'{"fixState":"left-as-is"}'::jsonb` })
        .where('id', '=', damaged.id)
        .execute();
      await expect(sut.getOpenFileProblem(asset.id)).resolves.toBeUndefined();
    });

    it('never flags a photo as damaged because it could not be checked (FL-1353)', async () => {
      const { ctx, sut } = setup();
      const { user } = await ctx.newUser();
      const { result: asset } = await ctx.newAsset({ ownerId: user.id });
      // a 50 GB video whose check timed out three times: still listed, but it is not damage
      const unchecked = await arrangeProblem(sut, asset, {
        category: MediaHealthCategory.Corrupt,
        evidence: { fixState: 'couldnt-check' },
      });
      await expect(sut.getOpenFileProblem(asset.id)).resolves.toBeUndefined();
      await expect(listed(sut, 'needs', user.id)).resolves.toContain(unchecked.id);
    });

    it('still flags proven damage whose repair could not run (FL-1353)', async () => {
      const { ctx, sut } = setup();
      const { user } = await ctx.newUser();
      const { result: asset } = await ctx.newAsset({ ownerId: user.id });
      // the file changed on the drive, and the repair found the Upload drive away
      await arrangeProblem(sut, asset, {
        category: MediaHealthCategory.Corrupt,
        status: MediaHealthStatus.CorruptConfirmed,
        evidence: { fixState: 'couldnt-check' },
      });
      await expect(sut.getOpenFileProblem(asset.id)).resolves.toBeDefined();
    });

    it('keeps proven damage flagged and counted while it waits to go to the trash (FL-1372)', async () => {
      const { ctx, sut } = setup();
      const { user } = await ctx.newUser();
      const { result: asset } = await ctx.newAsset({ ownerId: user.id });
      const { result: uncheckedAsset } = await ctx.newAsset({ ownerId: user.id });
      // the repair found the drive away, then the person sent the damaged file to the trash
      const queued = await arrangeProblem(sut, asset, {
        category: MediaHealthCategory.Corrupt,
        status: MediaHealthStatus.CorruptConfirmed,
        evidence: { fixState: 'couldnt-check' },
      });
      await sut.markStatus([queued.id], MediaHealthStatus.TrashQueued);
      // suspected only, and it could not be checked: still not damage
      await arrangeProblem(sut, uncheckedAsset, {
        category: MediaHealthCategory.Corrupt,
        status: MediaHealthStatus.CorruptSuspect,
        evidence: { fixState: 'couldnt-check' },
      });

      await expect(sut.getOpenFileProblem(asset.id)).resolves.toMatchObject({ id: queued.id });
      await expect(sut.getOpenFileProblem(uncheckedAsset.id)).resolves.toBeUndefined();
      const counts = await sut.countByStatus({ ownerId: user.id, privacy: {} });
      expect(counts.map(({ status, count }) => [status, Number(count)])).toEqual([[MediaHealthStatus.TrashQueued, 1]]);
    });

    it('flags it once a later check proves the damage (FL-1353)', async () => {
      const { ctx, sut } = setup();
      const { user } = await ctx.newUser();
      const { result: asset } = await ctx.newAsset({ ownerId: user.id });
      await arrangeProblem(sut, asset, {
        category: MediaHealthCategory.Corrupt,
        evidence: { fixState: 'couldnt-check' },
      });
      // the next scan reads the whole file and finds it changed
      await arrangeProblem(sut, asset, {
        category: MediaHealthCategory.Corrupt,
        status: MediaHealthStatus.CorruptConfirmed,
      });
      await expect(sut.getOpenFileProblem(asset.id)).resolves.toBeDefined();
    });

    it('counts what was fixed in the last 7 days, from the earliest to the newest, and what needs the reader', async () => {
      const { ctx, sut } = setup();
      const { user } = await ctx.newUser();
      const { user: other } = await ctx.newUser();
      const photo = async (ownerId = user.id) => (await ctx.newAsset({ ownerId })).result;
      // the database is shared with the other specs: an unscoped count is read as a change
      const before = await sut.fileProblemCounts({ privacy: {}, days: 7 });
      const earliest = days(5);
      const newest = days(1);
      await arrangeProblem(sut, await photo(), { evidence: { fixState: 'repaired' }, resolvedAt: newest });
      await arrangeProblem(sut, await photo(), { evidence: { fixState: 'part-saved' }, resolvedAt: earliest });
      await arrangeProblem(sut, await photo(), { evidence: { fixState: 'found-again' }, resolvedAt: days(20) });
      await arrangeProblem(sut, await photo(), { evidence: { fixState: 'cant-repair' } });
      await arrangeProblem(sut, await photo(other.id), { evidence: { fixState: 'missing' } });
      await arrangeProblem(sut, await photo(), { evidence: { fixState: 'left-as-is' } });

      const mine = await sut.fileProblemCounts({ ownerId: user.id, privacy: {}, days: 7 });
      expect(mine).toMatchObject({ fixed: 2, needsYou: 1 });
      expect(Math.abs((mine.since?.getTime() ?? 0) - earliest.getTime())).toBeLessThan(5000);
      // the newest fix in the window, never the one 20 days ago or a problem still open
      expect(Math.abs((mine.latest?.getTime() ?? 0) - newest.getTime())).toBeLessThan(5000);
      const all = await sut.fileProblemCounts({ privacy: {}, days: 7 });
      expect([all.fixed - before.fixed, all.needsYou - before.needsYou]).toEqual([2, 2]);
      await expect(sut.fileProblemCounts({ ownerId: other.id, privacy: {}, days: 7 })).resolves.toEqual({
        fixed: 0,
        needsYou: 1,
        since: null,
        latest: null,
      });
    });

    it('leaves a photo kept as it is out of the queue counts (W3)', async () => {
      const { ctx, sut } = setup();
      const { user } = await ctx.newUser();
      const photo = async () => (await ctx.newAsset({ ownerId: user.id })).result;
      await arrangeProblem(sut, await photo(), { evidence: { fixState: 'missing' } });
      await arrangeProblem(sut, await photo(), { evidence: { fixState: 'left-as-is' } });
      await arrangeProblem(sut, await photo(), { category: MediaHealthCategory.Corrupt, evidence: {} });
      await arrangeProblem(sut, await photo(), {
        category: MediaHealthCategory.Corrupt,
        evidence: { fixState: 'left-as-is' },
      });

      const counts = await sut.countByStatus({ ownerId: user.id, privacy: {} });
      // findingDto writes the missing status for both categories; only the not-kept one of each is counted
      expect(counts.toSorted((a, b) => a.category.localeCompare(b.category))).toEqual([
        { category: MediaHealthCategory.Corrupt, status: MediaHealthStatus.Missing, unreadable: false, count: 1 },
        { category: MediaHealthCategory.Missing, status: MediaHealthStatus.Missing, unreadable: false, count: 1 },
      ]);
    });

    it('still counts an unsupported RAW the fix left as it is in the queue counts (N1)', async () => {
      const { ctx, sut } = setup();
      const { user } = await ctx.newUser();
      const photo = async () => (await ctx.newAsset({ ownerId: user.id })).result;
      // the fix settles a RAW the decoder cannot read as left as it is: it still counts in queues.unsupportedRaw
      await arrangeProblem(sut, await photo(), {
        category: MediaHealthCategory.Corrupt,
        status: MediaHealthStatus.UnsupportedRaw,
        evidence: { fixState: 'left-as-is' },
      });
      // a damaged photo the person kept with Keep is still left out
      await arrangeProblem(sut, await photo(), {
        category: MediaHealthCategory.Corrupt,
        status: MediaHealthStatus.CorruptConfirmed,
        evidence: { fixState: 'left-as-is' },
      });

      await expect(sut.countByStatus({ ownerId: user.id, privacy: {} })).resolves.toEqual([
        {
          category: MediaHealthCategory.Corrupt,
          status: MediaHealthStatus.UnsupportedRaw,
          unreadable: false,
          count: 1,
        },
      ]);
    });

    it('puts each problem in its tab, newest first, part-saved first among the fixed', async () => {
      const { ctx, sut } = setup();
      const { user } = await ctx.newUser();
      const photo = async () => (await ctx.newAsset({ ownerId: user.id })).result;
      const fresh = await arrangeProblem(sut, await photo(), { updatedAt: days(3) });
      const waiting = await arrangeProblem(sut, await photo(), {
        evidence: { fixState: 'waiting-phone' },
        updatedAt: days(1),
      });
      const cantRepair = await arrangeProblem(sut, await photo(), {
        category: MediaHealthCategory.Corrupt,
        evidence: { fixState: 'cant-repair' },
        updatedAt: days(2),
      });
      const repaired = await arrangeProblem(sut, await photo(), {
        category: MediaHealthCategory.Corrupt,
        evidence: { fixState: 'repaired' },
        resolvedAt: days(1),
      });
      const partSaved = await arrangeProblem(sut, await photo(), {
        category: MediaHealthCategory.Corrupt,
        evidence: { fixState: 'part-saved', partSaved: true },
        resolvedAt: days(5),
      });
      const restored = await arrangeProblem(sut, await photo(), {
        evidence: { fixState: 'restored' },
        resolvedAt: days(3),
      });
      // fixed too long ago, dismissed, or in the trash: in no tab
      await arrangeProblem(sut, await photo(), { evidence: { fixState: 'found-again' }, resolvedAt: days(31) });
      await arrangeProblem(sut, await photo(), { dismissedAt: days(1) });
      await arrangeProblem(sut, await photo(), {
        evidence: { fixState: 'repaired' },
        resolvedAt: days(1),
        dismissedAt: days(1),
      });
      const { result: trashed } = await ctx.newAsset({
        ownerId: user.id,
        deletedAt: new Date(),
        status: AssetStatus.Trashed,
      });
      await arrangeProblem(sut, trashed);
      const kept = await arrangeProblem(sut, await photo(), {
        category: MediaHealthCategory.Corrupt,
        evidence: { fixState: 'left-as-is' },
      });
      const keptSettled = await arrangeProblem(sut, await photo(), {
        category: MediaHealthCategory.Corrupt,
        evidence: { fixState: 'left-as-is' },
        resolvedAt: days(40),
        updatedAt: days(40),
      });

      await expect(listed(sut, 'needs', user.id)).resolves.toEqual([waiting.id, cantRepair.id, fresh.id]);
      await expect(listed(sut, 'fixed', user.id)).resolves.toEqual([partSaved.id, repaired.id, restored.id]);
      await expect(listed(sut, 'kept', user.id)).resolves.toEqual([kept.id, keptSettled.id]);
      await expect(sut.countFileProblems({ tab: 'needs', ownerId: user.id, privacy: {} })).resolves.toBe(3);
      await expect(sut.countFileProblems({ tab: 'fixed', ownerId: user.id, privacy: {} })).resolves.toBe(3);
      await expect(sut.countFileProblems({ tab: 'kept', ownerId: user.id, privacy: {} })).resolves.toBe(2);
      // a page at a time
      await expect(
        sut.listFileProblems({ tab: 'needs', ownerId: user.id, privacy: {}, take: 1, skip: 1 }),
      ).resolves.toEqual([expect.objectContaining({ id: cantRepair.id })]);
    });

    it('tells each row’s story from its newest step, apart from the damaged file kept beside a repair', async () => {
      const { ctx, sut } = setup();
      const { user } = await ctx.newUser({ name: 'Taylor' });
      const { result: asset } = await ctx.newAsset({ ownerId: user.id });
      const finding = await arrangeProblem(sut, asset, {
        category: MediaHealthCategory.Corrupt,
        evidence: { fixState: 'part-saved', partSaved: true },
        resolvedAt: days(1),
      });
      const { result: quiet } = await ctx.newAsset({ ownerId: user.id });
      const untold = await arrangeProblem(sut, quiet);
      await sut.appendSteps([
        {
          healthId: finding.id,
          assetId: asset.id,
          step: 'wont-open',
          outcome: 'failed',
          facts: { cause: 'cut-short' },
        },
        {
          healthId: finding.id,
          assetId: asset.id,
          step: 'repaired',
          outcome: 'ok',
          facts: { method: 'rebuilt', percentSaved: 92 },
        },
        {
          healthId: finding.id,
          assetId: asset.id,
          step: 'kept-damaged',
          outcome: 'info',
          undo: { kind: 'repair', previousPath: '/x' },
        },
      ]);

      const [row] = await sut.listFileProblems({ tab: 'fixed', ownerId: user.id, privacy: {}, take: 50, skip: 0 });
      expect(row).toMatchObject({
        id: finding.id,
        assetId: asset.id,
        ownerId: user.id,
        ownerName: 'Taylor',
        category: MediaHealthCategory.Corrupt,
        evidence: { fixState: 'part-saved', partSaved: true },
        line: { step: 'repaired', outcome: 'ok', facts: { method: 'rebuilt', percentSaved: 92 } },
      });
      await expect(sut.getFileProblem(untold.id, user.id, {})).resolves.toMatchObject({ id: untold.id, line: null });
    });

    it('lists a member’s own problems only, and never another account’s Locked photo to anyone', async () => {
      const { ctx, sut } = setup();
      const [{ user: member }, { user: other }, { user: admin }] = await Promise.all([
        ctx.newUser(),
        ctx.newUser(),
        ctx.newUser({ isAdmin: true }),
      ]);
      const { result: own } = await ctx.newAsset({ ownerId: member.id });
      const { result: theirs } = await ctx.newAsset({ ownerId: other.id });
      const { result: theirsLocked } = await ctx.newAsset({ ownerId: other.id, visibility: AssetVisibility.Locked });
      const { result: adminLocked } = await ctx.newAsset({ ownerId: admin.id, visibility: AssetVisibility.Locked });
      const ownProblem = await arrangeProblem(sut, own);
      const theirProblem = await arrangeProblem(sut, theirs);
      const theirLockedProblem = await arrangeProblem(sut, theirsLocked);
      const adminLockedProblem = await arrangeProblem(sut, adminLocked);

      await expect(listed(sut, 'needs', member.id)).resolves.toEqual([ownProblem.id]);
      await expect(sut.getFileProblem(theirProblem.id, member.id, {})).resolves.toBeUndefined();

      // an administrator reads every account, but Locked photos only their own, in their unlocked session
      const everyone = await listed(sut, 'needs', undefined, {});
      expect(everyone).toEqual(expect.arrayContaining([ownProblem.id, theirProblem.id]));
      expect(everyone).not.toContain(theirLockedProblem.id);
      expect(everyone).not.toContain(adminLockedProblem.id);
      const unlocked = await listed(sut, 'needs', undefined, { lockedOwnerId: admin.id });
      expect(unlocked).toContain(adminLockedProblem.id);
      expect(unlocked).not.toContain(theirLockedProblem.id);
      await expect(sut.getFileProblem(theirLockedProblem.id, undefined, { lockedOwnerId: admin.id })).resolves.toBe(
        undefined,
      );
      await expect(sut.countFileProblems({ tab: 'needs', ownerId: other.id, privacy: {} })).resolves.toBe(1);
    });

    /** A repaired photo, as a fix leaves it: the repaired file in use, the damaged one kept, and the step Undo reads. */
    const arrangeRepaired = async () => {
      const { ctx, sut } = setup();
      const { user } = await ctx.newUser();
      const damagedSha1 = Buffer.alloc(20, 7);
      const { result: asset } = await ctx.newAsset({ ownerId: user.id, checksum: damagedSha1 });
      const finding = await sut.upsertFinding({
        ...findingDto(asset.id, asset.originalPath, null),
        category: MediaHealthCategory.Corrupt,
        status: MediaHealthStatus.CorruptConfirmed,
      });
      assert.isDefined(finding);
      const repairedPath = `/data/upload/${user.id}/.library-care/${asset.id}-${finding.id}-01234567.jpg`;
      const keptPath = `/data/upload/${user.id}/.library-care/${asset.id}-${finding.id}.damaged.jpg`;
      const repaired = { sha1: Buffer.alloc(20, 8), sha256: Buffer.alloc(32, 9), sizeInBytes: 50 };
      await expect(
        sut.replaceRepairedOriginal({
          expectedUpdateId: asset.updateId,
          expectedChecksumAlgorithm: asset.checksumAlgorithm,
          verifyCandidate: () => Promise.resolve(repaired),
          assetId: asset.id,
          ownerId: user.id,
          healthId: finding.id,
          expectedOriginalPath: asset.originalPath,
          expectedChecksum: damagedSha1,
          originalPath: repairedPath,
          originalFileName: asset.originalFileName,
          ...repaired,
          fileModifiedAt: new Date(),
          evidence: { fixState: 'part-saved', partSaved: true },
          steps: [{ step: 'repaired', outcome: 'ok', facts: { method: 'rebuilt', percentSaved: 92 } }],
        }),
      ).resolves.toBe(true);
      await sut.setRetainedPath(finding.id, keptPath, [
        {
          step: 'kept-damaged',
          outcome: 'info',
          undo: {
            kind: 'repair',
            previousPath: keptPath,
            originalPath: repairedPath,
            checksum: repaired.sha256.toString('hex'),
          },
        },
      ]);
      const fixStep = (await sut.listSteps(finding.id)).find(({ step }) => step === 'kept-damaged')!;
      const damaged = { sha1: damagedSha1, sha256: Buffer.alloc(32, 7), sizeInBytes: 40 };
      const undo = {
        healthId: finding.id,
        assetId: asset.id,
        ownerId: user.id,
        stepId: fixStep.id,
        expectedOriginalPath: repairedPath,
        expectedChecksum: repaired.sha256,
        relinkTo: { path: keptPath, digests: damaged, takeChecksum: true },
        status: MediaHealthStatus.CorruptConfirmed,
        evidence: { fixState: 'cant-repair', partSaved: false, autoRepairDeclined: true },
        steps: [{ step: 'undone' as const, outcome: 'info' as const, facts: { by: user.name } }],
      };
      const assetRow = async () =>
        defaultDatabase
          .selectFrom('asset')
          .select(['originalPath', 'checksum', 'checksumAlgorithm', 'physicalOriginalFileId'])
          .where('id', '=', asset.id)
          .executeTakeFirstOrThrow();
      return { ctx, sut, user, asset, finding, repairedPath, keptPath, damaged, undo, assetRow };
    };

    it('undoFix relinks and records the step in one transaction', async () => {
      const { ctx, sut, user, asset, finding, repairedPath, keptPath, damaged, undo, assetRow } =
        await arrangeRepaired();

      // another photo of the same account already has the damaged file's checksum (FL-2202): it is answered without
      // a database error, and nothing is written
      const { result: twin } = await ctx.newAsset({ ownerId: user.id, checksum: damaged.sha256 });
      await expect(sut.undoFix(undo)).resolves.toBe('duplicate');
      await expect(assetRow()).resolves.toMatchObject({ originalPath: repairedPath });
      await expect(sut.getByIds([finding.id])).resolves.toEqual([
        expect.objectContaining({ status: MediaHealthStatus.Resolved, resolvedAt: expect.any(Date) }),
      ]);
      expect((await sut.listSteps(finding.id)).map(({ step }) => step)).toEqual(['repaired', 'kept-damaged']);

      await defaultDatabase.deleteFrom('asset').where('id', '=', twin.id).execute();
      await expect(sut.undoFix(undo)).resolves.toBe('undone');

      const relinked = await assetRow();
      expect(relinked).toMatchObject({
        originalPath: keptPath,
        checksum: damaged.sha256,
        checksumAlgorithm: ChecksumAlgorithm.sha256File,
      });
      const physical = await defaultDatabase
        .selectFrom('physical_file')
        .selectAll()
        .where('id', '=', relinked.physicalOriginalFileId!)
        .executeTakeFirstOrThrow();
      expect(physical).toMatchObject({ path: keptPath, checksum: damaged.sha256, canonicalAssetId: asset.id });
      await expect(sut.getAssetChecksums([asset.id])).resolves.toEqual([
        expect.objectContaining({ sha1: damaged.sha1, sha256: damaged.sha256, sizeInBytes: 40 }),
      ]);
      // reopened in Needs you, never repaired again by itself
      await expect(sut.getByIds([finding.id])).resolves.toEqual([
        expect.objectContaining({
          status: MediaHealthStatus.CorruptConfirmed,
          originalPath: keptPath,
          resolvedAt: null,
          evidence: expect.objectContaining({ fixState: 'cant-repair', partSaved: false, autoRepairDeclined: true }),
        }),
      ]);
      await expect(listed(sut, 'needs', user.id)).resolves.toEqual([finding.id]);
      await expect(sut.listSteps(finding.id)).resolves.toMatchObject([
        { step: 'repaired' },
        { step: 'kept-damaged' },
        { step: 'undone', outcome: 'info', facts: { by: user.name }, undo: null },
      ]);
      // the repaired file keeps its record: it is still there, and nothing deleted it
      await expect(
        defaultDatabase.selectFrom('physical_file').select('path').where('path', '=', repairedPath).execute(),
      ).resolves.toHaveLength(1);

      // undone once: a second undo finds the photo changed
      await expect(sut.undoFix(undo)).resolves.toBe('changed');
    });

    it('undoFix changes nothing once the photo changed since the fix', async () => {
      const { sut, asset, finding, repairedPath, undo, assetRow } = await arrangeRepaired();
      const unchanged = async () => {
        await expect(assetRow()).resolves.toMatchObject({ originalPath: repairedPath });
        await expect(sut.getByIds([finding.id])).resolves.toEqual([
          expect.objectContaining({ status: MediaHealthStatus.Resolved }),
        ]);
        expect((await sut.listSteps(finding.id)).map(({ step }) => step)).not.toContain('undone');
      };

      // re-uploaded or replaced: not the file or the checksum the repair left
      await expect(sut.undoFix({ ...undo, expectedOriginalPath: '/data/upload/elsewhere.jpg' })).resolves.toBe(
        'changed',
      );
      await expect(sut.undoFix({ ...undo, expectedChecksum: Buffer.alloc(32, 1) })).resolves.toBe('changed');
      await unchanged();

      // an edit saved after the repair
      await sql`INSERT INTO asset_edit ("assetId", action, parameters, sequence)
        VALUES (${asset.id}::uuid, 'rotate', '{"angle":90}'::jsonb, 0)`.execute(defaultDatabase);
      await expect(sut.undoFix(undo)).resolves.toBe('changed');
      await unchanged();

      // an edit removed after it counts too
      await defaultDatabase.deleteFrom('asset_edit').where('assetId', '=', asset.id).execute();
      await expect(sut.undoFix(undo)).resolves.toBe('changed');
      await unchanged();
    });

    it('undoFix moves and relinks nothing for a photo locked meanwhile (Task 11b)', async () => {
      const { sut, asset, finding, repairedPath, undo, assetRow } = await arrangeRepaired();
      // the photo was put in Locked after the service looked, before the undo took its lock
      await defaultDatabase
        .insertInto('asset_lock')
        .values({ assetId: asset.id, reason: AssetLockReason.Marked })
        .execute();
      const moveFiles = vi.fn();

      await expect(sut.undoFix({ ...undo, moveFiles })).resolves.toBe('locked');

      expect(moveFiles).not.toHaveBeenCalled();
      await expect(assetRow()).resolves.toMatchObject({ originalPath: repairedPath });
      await expect(sut.getByIds([finding.id])).resolves.toEqual([
        expect.objectContaining({ status: MediaHealthStatus.Resolved, resolvedAt: expect.any(Date) }),
      ]);
      expect((await sut.listSteps(finding.id)).map(({ step }) => step)).toEqual(['repaired', 'kept-damaged']);

      // unlocked again, the same undo goes through
      await defaultDatabase.deleteFrom('asset_lock').where('assetId', '=', asset.id).execute();
      await expect(sut.undoFix(undo)).resolves.toBe('undone');
    });

    it('undoFix leaves a fix that a later fix or an undo replaced', async () => {
      const { sut, asset, finding, undo } = await arrangeRepaired();
      await sut.appendSteps([
        { healthId: finding.id, assetId: asset.id, step: 'undone', outcome: 'info', facts: { by: 'someone' } },
      ]);

      await expect(sut.undoFix(undo)).resolves.toBe('changed');
    });

    it('undoFix of a restore moves its files under the lock, and reopens the problem', async () => {
      const { ctx, sut } = setup();
      const { user } = await ctx.newUser();
      const { result: asset } = await ctx.newAsset({
        ownerId: user.id,
        originalPath: `/data/upload/${user.id}/${randomUUID()}.jpg`,
        checksum: Buffer.alloc(20, 3),
      });
      const finding = await arrangeProblem(sut, asset, { evidence: { fixState: 'restored' }, resolvedAt: days(1) });
      await sut.appendSteps([
        {
          healthId: finding.id,
          assetId: asset.id,
          step: 'restored',
          outcome: 'ok',
          undo: { kind: 'restore', previousPath: asset.originalPath },
        },
      ]);
      const [fixStep] = await sut.listSteps(finding.id);
      const restore = {
        healthId: finding.id,
        assetId: asset.id,
        ownerId: user.id,
        stepId: fixStep.id,
        expectedOriginalPath: asset.originalPath,
        expectedChecksum: Buffer.alloc(20, 3),
        status: MediaHealthStatus.Missing,
        evidence: { fixState: 'missing', partSaved: false },
        steps: [{ step: 'undone' as const, outcome: 'info' as const, facts: { by: user.name } }],
      };

      // another asset sharing the file blocks moving or overwriting it (FL-2160)
      const { result: sharer } = await ctx.newAsset({
        ownerId: user.id,
        originalPath: asset.originalPath,
        checksum: Buffer.alloc(20, 4),
      });
      const blockedMove = vi.fn();
      await expect(sut.undoFix({ ...restore, moveFiles: blockedMove })).resolves.toBe('shared');
      expect(blockedMove).not.toHaveBeenCalled();
      expect(await sut.listSteps(finding.id)).toHaveLength(1);
      await defaultDatabase.deleteFrom('asset').where('id', '=', sharer.id).execute();

      // the files could not be moved: nothing is recorded
      await expect(
        sut.undoFix({ ...restore, moveFiles: () => Promise.reject(new Error('the drive went away')) }),
      ).rejects.toThrow('the drive went away');
      expect(await sut.listSteps(finding.id)).toHaveLength(1);

      const moveFiles = vi.fn().mockResolvedValue(undefined);
      await expect(sut.undoFix({ ...restore, moveFiles })).resolves.toBe('undone');

      expect(moveFiles).toHaveBeenCalledTimes(1);
      await expect(
        defaultDatabase.selectFrom('asset').select(['originalPath', 'checksum']).where('id', '=', asset.id).execute(),
      ).resolves.toEqual([{ originalPath: asset.originalPath, checksum: Buffer.alloc(20, 3) }]);
      await expect(sut.getByIds([finding.id])).resolves.toEqual([
        expect.objectContaining({
          status: MediaHealthStatus.Missing,
          resolvedAt: null,
          evidence: expect.objectContaining({ fixState: 'missing' }),
        }),
      ]);
      await expect(listed(sut, 'needs', user.id)).resolves.toEqual([finding.id]);
    });

    it('goes by a photo’s open problem: its fixed one is in no tab, its history still readable, and kept as it is', async () => {
      const { sut, asset, finding, undo } = await arrangeRepaired();
      await expect(listed(sut, 'fixed', undo.ownerId)).resolves.toEqual([finding.id]);

      // the same photo goes missing afterwards
      const missing = await sut.upsertFinding(
        findingDto(asset.id, (await sut.getByIds([finding.id]))[0].originalPath, null),
      );
      assert.isDefined(missing);

      await expect(listed(sut, 'fixed', undo.ownerId)).resolves.toEqual([]);
      await expect(listed(sut, 'needs', undo.ownerId)).resolves.toEqual([missing.id]);
      await expect(sut.getFileProblem(finding.id, undo.ownerId, {})).resolves.toMatchObject({
        id: finding.id,
        line: { step: 'repaired' },
      });
      await expect(sut.undoFix(undo)).resolves.toBe('open');
      await expect(sut.getByIds([finding.id])).resolves.toEqual([
        expect.objectContaining({ status: MediaHealthStatus.Resolved, resolvedAt: expect.any(Date) }),
      ]);

      // once that one is settled, the fix is back in Fixed for you and can be undone
      await sut.markDismissed([missing.id]);
      await expect(listed(sut, 'fixed', undo.ownerId)).resolves.toEqual([finding.id]);
      await expect(sut.undoFix(undo)).resolves.toBe('undone');
    });

    it('records that a photo with an open problem was removed', async () => {
      const { ctx, sut } = setup();
      const { user } = await ctx.newUser();
      const { result: open } = await ctx.newAsset({ ownerId: user.id });
      const { result: fixed } = await ctx.newAsset({ ownerId: user.id });
      const openProblem = await arrangeProblem(sut, open);
      const fixedProblem = await arrangeProblem(sut, fixed, {
        evidence: { fixState: 'repaired' },
        resolvedAt: days(1),
      });

      await sut.recordRemoved([open.id, fixed.id], { by: user.name });

      await expect(sut.listSteps(openProblem.id)).resolves.toMatchObject([
        { step: 'removed', outcome: 'info', facts: { by: user.name }, assetId: open.id },
      ]);
      await expect(sut.listSteps(fixedProblem.id)).resolves.toEqual([]);
    });
  });
});
