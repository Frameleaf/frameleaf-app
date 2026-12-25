import { Kysely } from 'kysely';
import { IntegrityReport, SystemMetadataKey } from 'src/enum.js';
import { SystemMetadataRepository } from 'src/repositories/system-metadata.repository.js';
import { DB } from 'src/schema/index.js';
import { stableServerId } from 'src/utils/frameleaf-server-identity.js';
import { getKyselyDB } from 'test/utils.js';

let defaultDatabase: Kysely<DB>;

beforeAll(async () => {
  defaultDatabase = await getKyselyDB();
});

const run = (runId: string) => ({ runId, startedAt: '2026-09-24T10:00:00.000Z', batches: null, done: 0 });

describe(SystemMetadataRepository.name, () => {
  it('preserves one server identity across concurrent first calls and still overwrites by default', async () => {
    const sut = new SystemMetadataRepository(defaultDatabase);
    await sut.delete(SystemMetadataKey.FrameleafServerId);
    const ids = await Promise.all(Array.from({ length: 8 }, () => stableServerId({ systemMetadataRepository: sut })));
    expect(new Set(ids).size).toBe(1);
    expect((await sut.get(SystemMetadataKey.FrameleafServerId))!.id).toBe(ids[0]);
    const replacement = { id: 'replacement', createdAt: new Date().toISOString() };
    await sut.set(SystemMetadataKey.FrameleafServerId, replacement);
    expect(await sut.get(SystemMetadataKey.FrameleafServerId)).toEqual(replacement);
  });

  it('records a model download key check only while the checked key is still stored (FL-1835)', async () => {
    const sut = new SystemMetadataRepository(defaultDatabase);
    const first = {
      sealed: 'sealed-1',
      savedAt: '2026-11-27T10:00:00.000Z',
      state: 'accepted' as const,
      checkedAt: '2026-11-27T10:00:00.000Z',
    };
    await sut.set(SystemMetadataKey.ModelDownloadKey, first);
    const checked = { ...first, state: 'refused' as const, checkedAt: '2026-11-27T11:00:00.000Z' };
    await expect(sut.setModelDownloadKeyCheck(first, checked)).resolves.toBe(true);
    await expect(sut.get(SystemMetadataKey.ModelDownloadKey)).resolves.toEqual(checked);
    // a second check of the first answer (another process got there first) does not overwrite it
    await expect(
      sut.setModelDownloadKeyCheck(first, { ...first, checkedAt: '2026-11-27T11:30:00.000Z' }),
    ).resolves.toBe(false);
    await expect(sut.get(SystemMetadataKey.ModelDownloadKey)).resolves.toEqual(checked);

    // Replaced, then removed, while a check of the first key was running: neither is undone.
    const second = { ...first, sealed: 'sealed-2', savedAt: '2026-11-27T12:00:00.000Z' };
    await sut.set(SystemMetadataKey.ModelDownloadKey, second);
    await expect(sut.setModelDownloadKeyCheck(first, checked)).resolves.toBe(false);
    await expect(sut.get(SystemMetadataKey.ModelDownloadKey)).resolves.toEqual(second);
    await sut.delete(SystemMetadataKey.ModelDownloadKey);
    await expect(sut.setModelDownloadKeyCheck(second, checked)).resolves.toBe(false);
    await expect(sut.get(SystemMetadataKey.ModelDownloadKey)).resolves.toBeNull();
  });

  describe('integrity check runs (FL-81)', () => {
    it('counts concurrent batches without losing one, and completes a run once', async () => {
      const sut = new SystemMetadataRepository(defaultDatabase);
      await sut.delete(SystemMetadataKey.IntegrityCheckRuns);

      await sut.startIntegrityRun(IntegrityReport.MissingFile, run('m1'));
      await sut.startIntegrityRun(IntegrityReport.UntrackedFile, run('u1'));

      // Batches finish before and while the queueing records how many there are.
      await Promise.all(
        Array.from({ length: 8 }, () => sut.updateIntegrityRun(IntegrityReport.MissingFile, 'm1', { finished: 1 })),
      );
      const queued = await sut.updateIntegrityRun(IntegrityReport.MissingFile, 'm1', { batches: 10 });
      expect(queued).toEqual({ ...run('m1'), batches: 10, done: 8 });
      await sut.updateIntegrityRun(IntegrityReport.MissingFile, 'm1', { finished: 1 });
      const last = await sut.updateIntegrityRun(IntegrityReport.MissingFile, 'm1', { finished: 1 });
      expect(last).toEqual({ ...run('m1'), batches: 10, done: 10 });

      const at = new Date('2026-09-24T11:00:00.000Z');
      await expect(sut.completeIntegrityRun(IntegrityReport.MissingFile, 'm1', at)).resolves.toBe(true);
      await expect(sut.completeIntegrityRun(IntegrityReport.MissingFile, 'm1', new Date())).resolves.toBe(false);
      await expect(sut.updateIntegrityRun(IntegrityReport.MissingFile, 'm1', { finished: 1 })).resolves.toBeUndefined();

      await expect(sut.get(SystemMetadataKey.IntegrityCheckRuns)).resolves.toEqual({
        [IntegrityReport.MissingFile]: { lastRunAt: at.toISOString() },
        [IntegrityReport.UntrackedFile]: { current: run('u1') },
      });
    });

    it('keeps the last completed run when a new run starts, and ignores batches of a replaced run', async () => {
      const sut = new SystemMetadataRepository(defaultDatabase);
      await sut.delete(SystemMetadataKey.IntegrityCheckRuns);
      const at = new Date('2026-09-20T09:00:00.000Z');

      await sut.startIntegrityRun(IntegrityReport.ChecksumFail, run('c1'));
      await sut.completeIntegrityRun(IntegrityReport.ChecksumFail, 'c1', at);
      await sut.startIntegrityRun(IntegrityReport.ChecksumFail, run('c2'));
      await sut.startIntegrityRun(IntegrityReport.ChecksumFail, run('c3'));

      await expect(
        sut.updateIntegrityRun(IntegrityReport.ChecksumFail, 'c2', { finished: 1 }),
      ).resolves.toBeUndefined();
      await expect(sut.get(SystemMetadataKey.IntegrityCheckRuns)).resolves.toEqual({
        [IntegrityReport.ChecksumFail]: { lastRunAt: at.toISOString(), current: run('c3') },
      });
    });
  });

  it('keeps every studio payment account when several are written at once (FL-1037)', async () => {
    const sut = new SystemMetadataRepository(defaultDatabase);
    const entry = (n: number) => ({
      fingerprint: String(n).repeat(64).slice(0, 64),
      status: 'pending' as const,
      chargesEnabled: false,
      requirementsDue: [],
      country: null,
      defaultCurrency: null,
      updatedAt: new Date().toISOString(),
    });
    for (const existing of [false, true]) {
      await sut.delete(SystemMetadataKey.ClientsPayments);
      if (existing) await sut.set(SystemMetadataKey.ClientsPayments, { accounts: { kept: entry(9) } });
      const owners = Array.from({ length: 12 }, (_, n) => `owner-${n}`);
      await Promise.all(
        owners.map((owner, n) => sut.setEntry(SystemMetadataKey.ClientsPayments, 'accounts', owner, entry(n))),
      );
      const { accounts } = (await sut.get(SystemMetadataKey.ClientsPayments))!;
      expect(Object.keys(accounts).sort()).toEqual([...owners, ...(existing ? ['kept'] : [])].sort());
      for (const [n, owner] of owners.entries()) expect(accounts[owner].fingerprint).toBe(entry(n).fingerprint);
      if (existing) expect(accounts.kept.fingerprint).toBe(entry(9).fingerprint);
    }
  });

  it('deletes top-level entries without disturbing the others', async () => {
    const sut = new SystemMetadataRepository(defaultDatabase);
    const key = 'test-delete-entries' as SystemMetadataKey;
    await sut.setEntry(key, 'attempt-1', '0', { sha256: 'a' });
    await sut.setEntry(key, 'attempt-2', '0', { sha256: 'b' });
    await sut.setEntry(key, 'attempt-3', '0', { sha256: 'c' });
    await sut.deleteEntries(key, ['attempt-1', 'attempt-3', 'missing']);
    await expect(sut.get(key)).resolves.toEqual({ 'attempt-2': { '0': { sha256: 'b' } } });
  });

  it('merges into a studio payment account as stored now, and never makes one up', async () => {
    const sut = new SystemMetadataRepository(defaultDatabase);
    await sut.delete(SystemMetadataKey.ClientsPayments);
    const stored = {
      fingerprint: 'a'.repeat(64),
      status: 'active' as const,
      chargesEnabled: true,
      requirementsDue: [],
      country: null,
      defaultCurrency: null,
      updatedAt: new Date().toISOString(),
    };
    await sut.setEntry(SystemMetadataKey.ClientsPayments, 'accounts', 'owner', stored);
    await sut.setEntry(SystemMetadataKey.ClientsPayments, 'accounts', 'owner', { ...stored, status: 'disconnected' });
    await expect(
      sut.mergeEntry(SystemMetadataKey.ClientsPayments, 'accounts', 'owner', { pausedUntil: 'later' }),
    ).resolves.toBe(true);
    await expect(
      sut.mergeEntry(SystemMetadataKey.ClientsPayments, 'accounts', 'missing', { pausedUntil: 'later' }),
    ).resolves.toBe(false);
    const { accounts } = (await sut.get(SystemMetadataKey.ClientsPayments))!;
    expect(accounts.owner).toEqual({ ...stored, status: 'disconnected', pausedUntil: 'later' });

    // FL-2214: one entry is taken out and its neighbours stay; a missing entry or key changes nothing
    await sut.setEntry(SystemMetadataKey.ClientsPayments, 'accounts', 'neighbour', stored);
    await sut.deleteEntry(SystemMetadataKey.ClientsPayments, 'accounts', 'owner');
    await sut.deleteEntry(SystemMetadataKey.ClientsPayments, 'accounts', 'missing');
    await sut.deleteEntry(SystemMetadataKey.FrameleafDesktopAssistance, 'accounts', 'owner');
    expect((await sut.get(SystemMetadataKey.ClientsPayments))!.accounts).toEqual({ neighbour: stored });
    expect(accounts.missing).toBeUndefined();
  });
});
