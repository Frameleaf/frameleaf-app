import { NotFoundException, ServiceUnavailableException } from '@nestjs/common';
import { AssetUploadResourceRepository } from 'src/repositories/asset-upload-resource.repository.js';
import { scriptedKysely } from 'test/scripted-kysely.js';

describe('native upload schema and ownership read boundary', () => {
  it('refuses the optional stream when its schema is absent without reading any private resource', async () => {
    const { db, queries } = scriptedKysely(() => ({ rows: [{ ready: false }] }));
    await expect(new AssetUploadResourceRepository(db).get('resource', 'owner')).rejects.toBeInstanceOf(
      ServiceUnavailableException,
    );
    expect(queries).toHaveLength(1);
    expect(queries[0].sql).toContain("to_regclass('public.asset_upload_part')");
  });

  it('uses the same non-disclosing not-found boundary for foreign and expired resources', async () => {
    const { db, queries } = scriptedKysely((query) =>
      query.sql.includes('to_regclass') ? { rows: [{ ready: true }] } : { rows: [] },
    );
    await expect(new AssetUploadResourceRepository(db).get('resource', 'other-owner')).rejects.toBeInstanceOf(
      NotFoundException,
    );
    const lookup = queries[1];
    expect(lookup.sql).toContain('"ownerId" =');
    expect(lookup.sql).toContain('"expiresAt" >');
    expect(lookup.parameters).toContain('other-owner');
  });
  it('stores declared pair resources in a receiving state that an older standalone writer cannot complete', async () => {
    const ownerId = '11111111-1111-4111-8111-111111111111';
    const { db, queries } = scriptedKysely((query) => {
      if (query.sql.includes('to_regclass')) {
        return { rows: [{ ready: true }] };
      }
      if (query.sql.includes('count(*)')) {
        return { rows: [{ count: 0 }] };
      }
      return { rows: [{ id: ownerId }] };
    });
    await new AssetUploadResourceRepository(db).create(ownerId, ownerId, {
      checksum: Buffer.alloc(32),
      contentType: 'image/jpeg',
      size: 4,
      maxSize: 10,
      metadata: {
        filename: 'still.jpg',
        fileCreatedAt: new Date(),
        fileModifiedAt: new Date(),
        publication: 'live-photo',
      },
    });
    const insert = queries.find((query) => query.sql.startsWith('insert into "asset_upload_resource"'))!;
    expect(insert.parameters).toContain('pair-receiving');
    expect(insert.parameters.filter((value) => value === 10)).toHaveLength(2);
    const ownerLock = queries.find((query) => query.sql.includes('from "user"'))!;
    expect(ownerLock.sql).toContain('for key share');
    expect(ownerLock.sql).not.toContain('for update');
    expect(queries.some((query) => query.sql.includes('pg_advisory_xact_lock'))).toBe(true);
  });

  it('caches the schema readiness check once verified', async () => {
    const { db, queries } = scriptedKysely((query) =>
      query.sql.includes('to_regclass') ? { rows: [{ ready: true }] } : { rows: [] },
    );
    const repo = new AssetUploadResourceRepository(db);
    await expect(repo.get('first', 'owner')).rejects.toBeInstanceOf(NotFoundException);
    await expect(repo.get('second', 'owner')).rejects.toBeInstanceOf(NotFoundException);
    expect(queries.filter((query) => query.sql.includes('to_regclass'))).toHaveLength(1);
  });

  it('acquires the final owner lock strength upfront in lockedMany to avoid lock-upgrade deadlocks', async () => {
    const ownerId = '11111111-1111-4111-8111-111111111111';
    const resourceId = '22222222-2222-4222-8222-222222222222';
    const run = async (state: string, publication?: string) => {
      const { db, queries } = scriptedKysely((query) => {
        if (query.sql.includes('to_regclass')) return { rows: [{ ready: true }] };
        if (query.sql.includes('pg_try_advisory_xact_lock')) return { rows: [{ acquired: true }] };
        if (query.sql.includes('from "asset_upload_resource"')) {
          return {
            rows: [
              {
                id: resourceId,
                ownerId,
                state,
                expiresAt: new Date(Date.now() + 60_000),
                metadata: publication ? { publication } : {},
              },
            ],
          };
        }
        if (query.sql.includes('from "user"')) return { rows: [{ id: ownerId }] };
        return { rows: [] };
      });
      await new AssetUploadResourceRepository(db).locked(resourceId, ownerId, async () => {});
      return queries.find((query) => query.sql.includes('from "user"'))!.sql;
    };

    expect(await run('receiving', 'capture')).toContain('for update');
    expect(await run('receiving', 'connect')).toContain('for update');
    expect(await run('verified')).toContain('for no key update');
    expect(await run('receiving', 'media-import')).toContain('for no key update');
    expect(await run('receiving')).toContain('for key share');
  });
});

describe('iPhone companions on a duplicate upload (FL-1036)', () => {
  const ownerId = '11111111-1111-4111-8111-111111111111';
  const companions = [
    { kind: 'ios-adjustment' as const, path: '/r/adjustment.aae', checksum: Buffer.alloc(32, 1), size: 10 },
    { kind: 'ios-unadjusted' as const, path: '/r/unadjusted.heic', checksum: Buffer.alloc(32, 2), size: 2048 },
  ];

  it('attaches them to the owner’s existing asset and charges the unedited original', async () => {
    const { db, queries } = scriptedKysely((query) => {
      if (query.sql.startsWith('select "id" from "asset"')) return { rows: [{ id: 'existing' }] };
      if (query.sql.includes('INSERT INTO asset_companion_file')) return { rows: [{ previous: null }] };
      if (query.sql.startsWith('update "asset_upload_resource"')) return { rows: [{ id: 'upload' }] };
      return { rows: [] };
    });
    const resource = {
      id: 'upload',
      ownerId,
      state: 'verified',
      offset: 4096,
      finalPath: '/r/photo.heic',
      verifiedChecksum: Buffer.alloc(32, 3),
      legacyChecksum: Buffer.alloc(20, 3),
      resultAssetId: null,
      metadata: {},
    };
    await db
      .transaction()
      .execute((tx) =>
        new AssetUploadResourceRepository(db).publish(
          tx,
          resource as never,
          { asset: {} as never, lock: undefined as never },
          { companions },
        ),
      );
    const inserts = queries.filter((query) => query.sql.includes('INSERT INTO asset_companion_file'));
    expect(inserts).toHaveLength(2);
    for (const insert of inserts) {
      // only an asset the uploader owns takes them
      expect(insert.sql).toContain('asset."ownerId" =');
      expect(insert.parameters).toContain('existing');
      expect(insert.parameters).toContain(ownerId);
    }
    expect(queries.some((query) => query.sql.startsWith('insert into "asset"'))).toBe(false);
    const charge = queries.find((query) => query.sql.startsWith('update "user"'))!;
    expect(charge.parameters).toContain(2048);
  });

  it('attaches them to a photo put back too', async () => {
    const { db, queries } = scriptedKysely((query) =>
      query.sql.includes('INSERT INTO asset_companion_file') ? { rows: [{ previous: 1024 }] } : { rows: [{}] },
    );
    await new AssetUploadResourceRepository(db).publishRestored(
      db,
      { id: 'upload', ownerId } as never,
      'restored',
      true,
      companions,
    );
    expect(queries.filter((query) => query.sql.includes('INSERT INTO asset_companion_file'))).toHaveLength(2);
    // a replaced unedited original is charged only for the difference
    expect(queries.find((query) => query.sql.startsWith('update "user"'))!.parameters).toContain(1024);
  });
});
