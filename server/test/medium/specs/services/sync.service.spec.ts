import { Kysely, sql } from 'kysely';
import { DateTime } from 'luxon';
import { v4 as randomUuid } from 'uuid';
import { AssetMetadataKey, UserMetadataKey } from 'src/enum.js';
import { DatabaseRepository } from 'src/repositories/database.repository.js';
import { LoggingRepository } from 'src/repositories/logging.repository.js';
import { BaseSync, SyncRepository } from 'src/repositories/sync.repository.js';
import { getFrameleafSchema } from 'src/schema/frameleaf-schema.js';
import { DB } from 'src/schema/index.js';
import { SyncService } from 'src/services/sync.service.js';
import { newMediumService } from 'test/medium.factory.js';
import { getKyselyDB } from 'test/utils.js';

let sharedDb: Kysely<DB>;

const createSyncHarness = (db: Kysely<DB> = sharedDb) =>
  newMediumService(SyncService, {
    database: db,
    real: [DatabaseRepository, SyncRepository],
    mock: [LoggingRepository],
  });

const expiredDeletedAt = DateTime.now().minus({ days: 35 }).toISO();

const expectRowCount = async <TableName extends keyof DB>(
  db: Kysely<DB>,
  tableName: TableName,
  expectedCount: number,
) => {
  const { table } = db.dynamic;
  const rows = await db.selectFrom(table(tableName).as(tableName)).selectAll().execute();
  expect(rows).toHaveLength(expectedCount);
};

const verifyExpiredTablePruned = async <TableName extends keyof DB>(
  tableName: TableName,
  seedRow: (ctx: ReturnType<typeof createSyncHarness>['ctx']) => Promise<void>,
) => {
  const { sut, ctx } = createSyncHarness();
  await seedRow(ctx);
  await expectRowCount(ctx.database, tableName, 1);
  await expect(sut.onAuditTableCleanup()).resolves.toBeUndefined();
  await expectRowCount(ctx.database, tableName, 0);
};

const directPruneAuditTables = [
  { table: 'tag_audit', columns: ['tagId', 'userId'] },
  { table: 'tag_asset_audit', columns: ['tagId', 'assetId', 'userId'] },
  { table: 'pet_audit', columns: ['petId', 'ownerId'] },
  { table: 'pet_observation_audit', columns: ['observationId', 'petId', 'assetId', 'ownerId'] },
] as const;

beforeAll(async () => {
  sharedDb = await getKyselyDB();
});

afterAll(async () => {
  await sharedDb?.destroy();
});

describe(SyncService.name, () => {
  describe('onAuditTableCleanup', () => {
    it('succeeds when audit tables contain no rows', async () => {
      const { sut } = createSyncHarness();
      await expect(sut.onAuditTableCleanup()).resolves.toBeUndefined();
    });

    it('purges expired rows from album_audit', async () => {
      await verifyExpiredTablePruned('album_audit', async (ctx) => {
        await ctx.database
          .insertInto('album_audit')
          .values({ albumId: randomUuid(), userId: randomUuid(), deletedAt: expiredDeletedAt })
          .execute();
      });
    });

    it('purges expired rows from album_asset_audit', async () => {
      await verifyExpiredTablePruned('album_asset_audit', async (ctx) => {
        const { user } = await ctx.newUser();
        const { album } = await ctx.newAlbum({ ownerId: user.id });
        await ctx.database
          .insertInto('album_asset_audit')
          .values({ albumId: album.id, assetId: randomUuid(), deletedAt: expiredDeletedAt })
          .execute();
      });
    });

    it('purges expired rows from album_user_audit', async () => {
      await verifyExpiredTablePruned('album_user_audit', async (ctx) => {
        await ctx.database
          .insertInto('album_user_audit')
          .values({ albumId: randomUuid(), userId: randomUuid(), deletedAt: expiredDeletedAt })
          .execute();
      });
    });

    it('purges expired rows from asset_audit', async () => {
      await verifyExpiredTablePruned('asset_audit', async (ctx) => {
        await ctx.database
          .insertInto('asset_audit')
          .values({ assetId: randomUuid(), ownerId: randomUuid(), deletedAt: expiredDeletedAt })
          .execute();
      });
    });

    it('purges expired rows from asset_face_audit', async () => {
      await verifyExpiredTablePruned('asset_face_audit', async (ctx) => {
        await ctx.database
          .insertInto('asset_face_audit')
          .values({ assetFaceId: randomUuid(), assetId: randomUuid(), deletedAt: expiredDeletedAt })
          .execute();
      });
    });

    it('purges expired rows from asset_metadata_audit', async () => {
      await verifyExpiredTablePruned('asset_metadata_audit', async (ctx) => {
        await ctx.database
          .insertInto('asset_metadata_audit')
          .values({ assetId: randomUuid(), key: AssetMetadataKey.MobileApp, deletedAt: expiredDeletedAt })
          .execute();
      });
    });

    it('purges expired rows from memory_audit', async () => {
      await verifyExpiredTablePruned('memory_audit', async (ctx) => {
        await ctx.database
          .insertInto('memory_audit')
          .values({ memoryId: randomUuid(), userId: randomUuid(), deletedAt: expiredDeletedAt })
          .execute();
      });
    });

    it('purges expired rows from memory_asset_audit', async () => {
      await verifyExpiredTablePruned('memory_asset_audit', async (ctx) => {
        const { user } = await ctx.newUser();
        const { memory } = await ctx.newMemory({ ownerId: user.id });
        await ctx.database
          .insertInto('memory_asset_audit')
          .values({ memoryId: memory.id, assetId: randomUuid(), deletedAt: expiredDeletedAt })
          .execute();
      });
    });

    it('purges expired rows from partner_audit', async () => {
      await verifyExpiredTablePruned('partner_audit', async (ctx) => {
        await ctx.database
          .insertInto('partner_audit')
          .values({ sharedById: randomUuid(), sharedWithId: randomUuid(), deletedAt: expiredDeletedAt })
          .execute();
      });
    });

    it('purges expired rows from stack_audit', async () => {
      await verifyExpiredTablePruned('stack_audit', async (ctx) => {
        await ctx.database
          .insertInto('stack_audit')
          .values({ stackId: randomUuid(), userId: randomUuid(), deletedAt: expiredDeletedAt })
          .execute();
      });
    });

    it('purges expired rows from user_audit', async () => {
      await verifyExpiredTablePruned('user_audit', async (ctx) => {
        await ctx.database
          .insertInto('user_audit')
          .values({ userId: randomUuid(), deletedAt: expiredDeletedAt })
          .execute();
      });
    });

    it('purges expired rows from user_metadata_audit', async () => {
      await verifyExpiredTablePruned('user_metadata_audit', async (ctx) => {
        await ctx.database
          .insertInto('user_metadata_audit')
          .values({ userId: randomUuid(), key: UserMetadataKey.Onboarding, deletedAt: expiredDeletedAt })
          .execute();
      });
    });

    it('preserves tombstones newer than the retention window', async () => {
      const { sut, ctx } = createSyncHarness();

      const recentRecord = {
        id: randomUuid(),
        assetId: randomUuid(),
        ownerId: randomUuid(),
        deletedAt: DateTime.now().minus({ days: 25 }).toISO(),
      };
      const staleRecord = {
        id: randomUuid(),
        assetId: randomUuid(),
        ownerId: randomUuid(),
        deletedAt: DateTime.now().minus({ days: 35 }).toISO(),
      };

      await ctx.database.insertInto('asset_audit').values([recentRecord, staleRecord]).execute();
      await expectRowCount(ctx.database, 'asset_audit', 2);

      await expect(sut.onAuditTableCleanup()).resolves.toBeUndefined();

      const remaining = await ctx.database.selectFrom('asset_audit').select(['id']).execute();
      expect(remaining).toHaveLength(1);
      expect(remaining[0].id).toBe(recentRecord.id);
    });

    it.each(directPruneAuditTables)(
      'prunes expired tombstones and preserves recent rows in $table',
      async ({ table, columns }) => {
        const { sut, ctx } = createSyncHarness();
        const retainedId = randomUuid();
        const entries: ReadonlyArray<readonly [string, string]> = [
          [randomUuid(), expiredDeletedAt],
          [retainedId, DateTime.now().minus({ days: 1 }).toISO()],
        ];

        for (const [id, deletedAt] of entries) {
          await sql`INSERT INTO ${sql.table(table)}
            (${sql.join(['id', ...columns, 'deletedAt'].map((col) => sql.ref(col)))})
            VALUES (${sql.join([id, ...columns.map(() => randomUuid()), deletedAt])})`.execute(ctx.database);
        }

        await expectRowCount(ctx.database, table, 2);
        await expect(sut.onAuditTableCleanup()).resolves.toBeUndefined();

        const { rows } = await sql<{ id: string }>`SELECT id FROM ${sql.table(table)}`.execute(ctx.database);
        expect(rows).toEqual([{ id: retainedId }]);
      },
    );

    it('covers every tombstone audit table through either BaseSync or direct pruning', async () => {
      const { sut } = createSyncHarness();

      // Operational logs without deletedAt must never be swept by tombstone cleanup.
      const operationalAuditTables = new Set(['render_worker_audit', 'icloud_identity_audit']);
      const tombstoneTables = getFrameleafSchema()
        .tables.filter((tbl) => tbl.name.endsWith('_audit') && !operationalAuditTables.has(tbl.name))
        .map((tbl) => tbl.name);

      const directTableSet = new Set<string>(directPruneAuditTables.map((entry) => entry.table));
      expect([...directTableSet].every((name) => tombstoneTables.includes(name))).toBe(true);
      const baseSyncTables = tombstoneTables.filter((name) => !directTableSet.has(name));

      const cleanupSpy = vi.spyOn(BaseSync.prototype as any, 'auditCleanup');
      await expect(sut.onAuditTableCleanup()).resolves.toBeUndefined();

      expect(cleanupSpy).toHaveBeenCalledTimes(baseSyncTables.length);
      for (const tableName of baseSyncTables) {
        expect(cleanupSpy, `Audit table ${tableName} was not cleaned up`).toHaveBeenCalledWith(tableName, 31);
      }
    });
  });
});
