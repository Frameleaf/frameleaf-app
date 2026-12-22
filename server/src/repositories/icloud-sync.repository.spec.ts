import { ICloudConfigSchema } from 'src/dtos/icloud-sync.dto.js';
import {
  ICloudSyncRepository,
  filterMaterializableICloudResources,
  icloudAuthAttemptLimit,
  icloudConfigScopeChanged,
} from 'src/repositories/icloud-sync.repository.js';
import { scriptedKysely } from 'test/scripted-kysely.js';

describe('ICloudSyncRepository helpers and guards', () => {
  const baseConfig = ICloudConfigSchema.parse({});

  it('distinguishes runtime-only config updates from scope-changing config updates', () => {
    // Runtime/scheduling changes must not invalidate checkpoints or active leases.
    expect(
      icloudConfigScopeChanged(baseConfig, {
        ...baseConfig,
        maxBandwidthMbps: 50,
        syncOrder: 'newest-first',
        concurrency: 25,
        stagingBytes: 40 * 1024 ** 3,
        automatic: false,
        intervalHours: 12,
        quietHours: {
          enabled: true,
          startHour: 8,
          endHour: 22,
          timezone: 'UTC',
          mode: 'throttle',
          throttleMbps: 10,
        },
      }),
    ).toBe(false);

    // Scope/filter changes must reset checkpoints and current flags.
    expect(icloudConfigScopeChanged(baseConfig, { ...baseConfig, libraries: ['lib-1'] })).toBe(true);
    expect(icloudConfigScopeChanged(baseConfig, { ...baseConfig, albums: ['lib-1:alb-1'] })).toBe(true);
    expect(icloudConfigScopeChanged(baseConfig, { ...baseConfig, includeEdits: false })).toBe(true);
    expect(icloudConfigScopeChanged(baseConfig, { ...baseConfig, startDate: '2025-01-01' })).toBe(true);
    expect(icloudConfigScopeChanged(baseConfig, { ...baseConfig, endDate: '2025-12-31' })).toBe(true);
    expect(icloudConfigScopeChanged(baseConfig, { ...baseConfig, mediaTypes: 'photos' })).toBe(true);
    expect(icloudConfigScopeChanged(baseConfig, { ...baseConfig, maxFileSizeMb: 50 })).toBe(true);
    expect(icloudConfigScopeChanged(baseConfig, { ...baseConfig, recoverExternalAsManaged: true })).toBe(true);
  });

  it('leaves checkpoints and active leases intact on runtime-only update() and resets them on scope change', async () => {
    const runUpdate = async (nextConfig: typeof baseConfig) => {
      const { db, queries } = scriptedKysely((query) => {
        if (query.sql.startsWith('SELECT config FROM public.icloud_connection')) {
          return { rows: [{ config: baseConfig }] };
        }
        if (query.sql.startsWith('UPDATE public.icloud_connection')) {
          return { rows: [{ id: 'conn-1' }] };
        }
        return { rows: [] };
      });
      try {
        const repo = new ICloudSyncRepository(db, {} as never);
        await repo.update('conn-1', 'owner-1', { config: nextConfig });
        return queries.map((q) => q.sql);
      } finally {
        await db.destroy();
      }
    };

    const runtimeSql = await runUpdate({ ...baseConfig, maxBandwidthMbps: 25, syncOrder: 'newest-first' });
    expect(runtimeSql.some((s) => s.includes('DELETE FROM public.icloud_checkpoint'))).toBe(false);
    expect(runtimeSql.some((s) => s.includes('UPDATE public.icloud_resource'))).toBe(false);

    const scopeSql = await runUpdate({ ...baseConfig, maxFileSizeMb: 20 });
    expect(scopeSql.some((s) => s.includes('DELETE FROM public.icloud_checkpoint'))).toBe(true);
    expect(scopeSql.some((s) => s.includes('UPDATE public.icloud_resource'))).toBe(true);
  });

  it('gives multi-step 2FA/SMS/PCS and validate actions higher admitAuth budgets than raw password login', async () => {
    expect(icloudAuthAttemptLimit('login')).toBe(10);
    expect(icloudAuthAttemptLimit('sms-options')).toBe(30);
    expect(icloudAuthAttemptLimit('sms-request')).toBe(30);
    expect(icloudAuthAttemptLimit('sms-verify')).toBe(30);
    expect(icloudAuthAttemptLimit('two-factor')).toBe(30);
    expect(icloudAuthAttemptLimit('device-approval')).toBe(30);
    expect(icloudAuthAttemptLimit('validate')).toBe(60);

    const seenLimits: number[] = [];
    const { db } = scriptedKysely((query) => {
      if (query.sql.includes('UPDATE public.icloud_connection') && query.sql.includes('"authAttempts" <')) {
        seenLimits.push(query.parameters[2] as number);
        return { rows: [{ authAttempts: 1, authRetryAt: new Date() }] };
      }
      return { rows: [] };
    });
    try {
      const repo = new ICloudSyncRepository(db, {} as never);
      await repo.admitAuth('conn-1', 'owner-1', 'login');
      await repo.admitAuth('conn-1', 'owner-1', 'sms-options');
      await repo.admitAuth('conn-1', 'owner-1', 'validate');
      expect(seenLimits).toEqual([10, 30, 60]);
    } finally {
      await db.destroy();
    }
  });

  it('skips orphaned motion and edited-motion companions when maxFileSizeMb filters out their still', () => {
    const config = ICloudConfigSchema.parse({ maxFileSizeMb: 5 });
    const resources = [
      { role: 'original', expectedSize: 8_000_000, source: { type: 'IMAGE' } },
      { role: 'motion', expectedSize: 2_500_000, source: { type: 'VIDEO' } },
      { role: 'edited-image', expectedSize: 7_000_000, source: { type: 'IMAGE' } },
      { role: 'edited-motion', expectedSize: 2_000_000, source: { type: 'VIDEO' } },
    ];
    expect(filterMaterializableICloudResources(config, resources, true)).toEqual([]);

    // When the original still passes maxFileSizeMb, its motion companion stays paired while the oversized edited pair is skipped.
    const mixed = [
      { role: 'original', expectedSize: 3_000_000, source: { type: 'IMAGE' } },
      { role: 'motion', expectedSize: 2_500_000, source: { type: 'VIDEO' } },
      { role: 'edited-image', expectedSize: 7_000_000, source: { type: 'IMAGE' } },
      { role: 'edited-motion', expectedSize: 2_000_000, source: { type: 'VIDEO' } },
    ];
    expect(filterMaterializableICloudResources(config, mixed, true).map((r) => r.role)).toEqual(['original', 'motion']);
  });

  it('does not count edited-motion against the 20-edit cap and marks zero-byte resources as staging_resource_empty', async () => {
    const connection = {
      id: 'conn-1',
      ownerId: 'owner-1',
      state: 'connected',
      config: baseConfig,
    };
    const editFingerprints = Array.from({ length: 20 }, (_, i) => ({ fingerprint: `fp-edit-${i}` }));
    const candidates = [
      {
        id: 'res-edited-motion',
        connectionId: 'conn-1',
        ownerId: 'owner-1',
        libraryKey: 'private',
        sourceAssetId: 'asset-1',
        role: 'edited-motion',
        fingerprint: 'fp-edited-motion',
        expectedSize: 2_000_000,
        reservedBytes: 0,
        status: 'pending',
      },
      {
        id: 'res-21st-edit',
        connectionId: 'conn-1',
        ownerId: 'owner-1',
        libraryKey: 'private',
        sourceAssetId: 'asset-1',
        role: 'edited-image',
        fingerprint: 'fp-edit-20',
        expectedSize: 1_000_000,
        reservedBytes: 0,
        status: 'pending',
      },
      {
        id: 'res-empty',
        connectionId: 'conn-1',
        ownerId: 'owner-1',
        libraryKey: 'private',
        sourceAssetId: 'asset-2',
        role: 'original',
        fingerprint: 'fp-empty',
        expectedSize: 0,
        reservedBytes: 0,
        status: 'pending',
      },
    ];
    let leasedIds: string[] = [];
    let editLimitedIds: string[] = [];
    let emptyFailedIds: string[] = [];
    const { db } = scriptedKysely((query) => {
      if (query.sql.includes('FROM public.icloud_connection WHERE id=')) {
        return { rows: [connection] };
      }
      if (query.sql.includes("status = 'committed'")) {
        return { rows: [] };
      }
      if (query.sql.includes('AS "globalRetained"')) {
        return {
          rows: [
            { bytes: 0, active: 0, activeLarge: 0, retained: 0, globalBytes: 0, globalActive: 0, globalRetained: 0 },
          ],
        };
      }
      if (query.sql.includes('repairRequested')) {
        return { rows: [] };
      }
      if (query.sql.includes('FOR UPDATE SKIP LOCKED')) {
        return { rows: candidates };
      }
      if (query.sql.includes('SELECT DISTINCT r.fingerprint')) {
        return { rows: editFingerprints };
      }
      if (query.sql.includes("'retained_edit_limit'")) {
        editLimitedIds = query.parameters[0] as string[];
        return { rows: [] };
      }
      if (query.sql.includes("'staging_resource_empty'")) {
        emptyFailedIds = query.parameters[0] as string[];
        return { rows: [] };
      }
      if (query.sql.includes('FROM jsonb_to_recordset')) {
        const parsed = JSON.parse(query.parameters[0] as string) as Array<{ id: string }>;
        leasedIds = parsed.map((row) => row.id);
        return { rows: candidates.filter((c) => leasedIds.includes(c.id)) };
      }
      return { rows: [] };
    });
    try {
      const repo = new ICloudSyncRepository(db, {} as never);
      const leased = await repo.claimBatch('conn-1', 20 * 1024 ** 3, 10);
      expect(leased.map((r) => r.id)).toEqual(['res-edited-motion']);
      expect(editLimitedIds).toEqual(['res-21st-edit']);
      expect(emptyFailedIds).toEqual(['res-empty']);
    } finally {
      await db.destroy();
    }
  });

  it('keeps independent edited-motion review issues settleable while suppressing duplicate companions', async () => {
    const { db, queries } = scriptedKysely((query) => {
      if (query.sql.includes('WITH expected AS')) {
        return { rows: [{ counts: {} }] };
      }
      if (query.sql.includes('AS accepted')) {
        return { rows: [{ accepted: 1, requeued: 1 }] };
      }
      return { rows: [] };
    });
    try {
      const repo = new ICloudSyncRepository(db, {} as never);
      await repo.counts('conn-1');
      await repo.reviewItems('conn-1', 'owner-1', false);
      await repo.reviewPage('conn-1', 'owner-1', false, { page: 1, size: 20 });
      await repo.acceptReview('conn-1', 'owner-1', false, { all: true });
      const countsSql = queries.find((q) => q.sql.includes('WITH expected AS'))?.sql ?? '';
      const reviewItemsSql =
        queries.find((q) => q.sql.includes('AS "resourceId"') && q.sql.includes('LIMIT 50'))?.sql ?? '';
      const reviewPageSql = queries.find((q) => q.sql.includes('SELECT p."group", p.effect'))?.sql ?? '';
      const acceptReviewSql = queries.find((q) => q.sql.includes('AS accepted'))?.sql ?? '';
      expect(countsSql).toContain("r.role <> 'motion'");
      expect(countsSql).not.toContain("r.role <> 'edited-motion'");
      expect(reviewItemsSql).toContain("r.role <> 'motion'");
      expect(reviewItemsSql).toContain("e.role <> 'edited-motion'");
      expect(reviewItemsSql).toContain('NOT EXISTS');
      expect(reviewPageSql).toContain("r.role <> 'motion'");
      expect(reviewPageSql).toContain("(s.role <> 'edited-motion') DESC");
      expect(acceptReviewSql).toContain("r.role <> 'motion'");
      expect(acceptReviewSql).toContain("(s.role <> 'edited-motion') DESC");
    } finally {
      await db.destroy();
    }
  });
});
