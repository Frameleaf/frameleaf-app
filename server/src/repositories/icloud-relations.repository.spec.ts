import { AssetType, AssetVisibility } from 'src/enum.js';
import { ICloudRelationsRepository } from 'src/repositories/icloud-relations.repository.js';
import { scriptedKysely } from 'test/scripted-kysely.js';

describe('iCloud Live Photo lock records', () => {
  const fixture = (locked: string[]) => {
    let pending = true;
    let state: Record<string, unknown> | undefined;
    const original = {
      id: 'original-resource',
      sourceAssetId: 'logical',
      assetId: 'still',
      signature: 'current',
      source: {},
    };
    const resources = [
      { ...original, libraryKey: 'private', role: 'original', status: 'finalized', sha256: null },
      {
        id: 'motion-resource',
        sourceAssetId: 'logical',
        assetId: 'motion',
        libraryKey: 'private',
        role: 'motion',
        status: 'finalized',
        sha256: null,
        source: {},
      },
    ];
    const targets = [
      {
        id: 'still',
        ownerId: 'owner',
        type: AssetType.Image,
        stackId: null,
        livePhotoVideoId: null,
        visibility: AssetVisibility.Timeline,
      },
      {
        id: 'motion',
        ownerId: 'owner',
        type: AssetType.Video,
        stackId: null,
        livePhotoVideoId: null,
        visibility: AssetVisibility.Timeline,
      },
    ];
    const { db, queries } = scriptedKysely((query) => {
      if (query.sql.startsWith('SELECT DISTINCT ON')) return { rows: pending ? [original] : [] };
      if (query.sql.startsWith('SELECT DISTINCT upper')) return { rows: [{ item: 'LOGICAL' }] };
      if (query.sql.includes('SELECT r.id,r."sourceAssetId"')) return { rows: resources };
      if (query.sql.includes('SELECT id FROM public.icloud_connection')) return { rows: [{ id: 'connection' }] };
      if (query.sql.includes('FROM asset\n')) return { rows: targets };
      if (query.sql.includes('from "asset_lock"')) return { rows: locked.map((assetId) => ({ assetId })) };
      if (query.sql.startsWith('UPDATE public.icloud_resource SET source=')) {
        state = query.parameters.find((value) => value && typeof value === 'object' && 'signature' in value) as Record<
          string,
          unknown
        >;
        pending = false;
      }
      return { rows: [] };
    });
    return { db, queries, sut: new ICloudRelationsRepository(db), state: () => state };
  };

  it.each([['still'], ['motion']])('refuses a mixed pair when %s alone has a real lock record', async (...locked) => {
    const f = fixture(locked);
    try {
      await expect(f.sut.reconcile('connection', 'owner')).resolves.toBe(true);
      expect(f.state()).toMatchObject({ status: 'needs-review', reason: 'motion_visibility_override', events: [] });
      expect(f.queries.some((query) => query.sql.startsWith('update "asset"'))).toBe(false);
      const lockRead = f.queries.findIndex((query) => query.sql.includes('from "asset_lock"'));
      const rowLock = f.queries.findIndex((query) => query.sql.includes('FROM asset\n'));
      expect(lockRead).toBeGreaterThan(rowLock);
    } finally {
      await f.db.destroy();
    }
  });

  it.each([[], ['still', 'motion']])('retains valid pairing for matching lock classes %j', async (...locked) => {
    const f = fixture(locked);
    try {
      await expect(f.sut.reconcile('connection', 'owner')).resolves.toBe(true);
      expect(f.state()).toMatchObject({
        status: 'applied',
        motionAssetId: 'motion',
        events: [{ name: 'AssetHide', assetId: 'motion', userId: 'owner' }],
      });
      expect(f.queries.filter((query) => query.sql.startsWith('update "asset"'))).toHaveLength(2);
      expect(f.queries.at(-1)!.sql).toBe('commit');
    } finally {
      await f.db.destroy();
    }
  });

  it('pairs edited-image with edited-motion via livePhotoVideoId without adding edited-motion to the stack', async () => {
    let pending = true;
    let state: Record<string, unknown> | undefined;
    const original = {
      id: 'original-resource',
      sourceAssetId: 'logical',
      assetId: 'still',
      signature: 'current-with-edited-motion',
      source: {},
    };
    const resources = [
      { ...original, libraryKey: 'private', role: 'original', status: 'finalized', sha256: null },
      {
        id: 'edited-still-resource',
        sourceAssetId: 'logical',
        assetId: 'edited-still',
        libraryKey: 'private',
        role: 'edited-image',
        status: 'finalized',
        sha256: null,
        source: {},
      },
      {
        id: 'edited-motion-resource',
        sourceAssetId: 'logical',
        assetId: 'edited-motion',
        libraryKey: 'private',
        role: 'edited-motion',
        status: 'finalized',
        sha256: null,
        source: {},
      },
    ];
    const targets = [
      {
        id: 'still',
        ownerId: 'owner',
        type: AssetType.Image,
        stackId: null,
        livePhotoVideoId: null,
        visibility: AssetVisibility.Timeline,
      },
      {
        id: 'edited-still',
        ownerId: 'owner',
        type: AssetType.Image,
        stackId: null,
        livePhotoVideoId: null,
        visibility: AssetVisibility.Timeline,
      },
      {
        id: 'edited-motion',
        ownerId: 'owner',
        type: AssetType.Video,
        stackId: null,
        livePhotoVideoId: null,
        visibility: AssetVisibility.Timeline,
      },
    ];
    const { db, queries } = scriptedKysely((query) => {
      if (query.sql.startsWith('SELECT DISTINCT ON')) return { rows: pending ? [original] : [] };
      if (query.sql.startsWith('SELECT DISTINCT upper')) return { rows: [{ item: 'LOGICAL' }] };
      if (query.sql.includes('SELECT r.id,r."sourceAssetId"')) return { rows: resources };
      if (query.sql.includes('SELECT id FROM public.icloud_connection')) return { rows: [{ id: 'connection' }] };
      if (query.sql.includes('FROM asset\n')) return { rows: targets };
      if (query.sql.includes('from "asset_lock"')) return { rows: [] };
      if (query.sql.includes('INSERT INTO stack(')) return { rows: [{ id: 'stack-1' }] };
      if (query.sql.startsWith('UPDATE public.icloud_resource SET source=')) {
        state = query.parameters.find((value) => value && typeof value === 'object' && 'signature' in value) as Record<
          string,
          unknown
        >;
        pending = false;
      }
      return { rows: [] };
    });
    const sut = new ICloudRelationsRepository(db);
    try {
      await expect(sut.reconcile('connection', 'owner')).resolves.toBe(true);
      expect(state).toMatchObject({
        status: 'applied',
        editedMotionAssetId: 'edited-motion',
        editedMotionStillAssetId: 'edited-still',
        appliedPrimaryAssetId: 'edited-still',
        memberAssetIds: ['still', 'edited-still'],
      });
      expect(state?.events).toEqual(
        expect.arrayContaining([{ name: 'AssetHide', assetId: 'edited-motion', userId: 'owner' }]),
      );
      expect(
        queries.some(
          (query) =>
            query.sql.startsWith('update "asset"') &&
            query.parameters.includes('edited-still') &&
            query.parameters.includes('edited-motion'),
        ),
      ).toBe(true);
    } finally {
      await db.destroy();
    }
  });

  it('does not block core stack reconciliation while edited-motion is still pending, pairs subsequent edits cleanly, and retires removed edited-motion links', async () => {
    // 1. Pending edited-motion must not hold back the stack for original + edited-image.
    let pending = true;
    let state: Record<string, unknown> | undefined;
    const originalPending = {
      id: 'original-resource',
      sourceAssetId: 'logical',
      assetId: 'still',
      signature: 'sig-1',
      source: {},
    };
    const pendingResources = [
      { ...originalPending, libraryKey: 'private', role: 'original', status: 'finalized', sha256: null },
      {
        id: 'edited-still-1',
        sourceAssetId: 'logical',
        assetId: 'edited-still-a',
        libraryKey: 'private',
        role: 'edited-image',
        status: 'finalized',
        sha256: null,
        source: {},
      },
      {
        id: 'edited-motion-1',
        sourceAssetId: 'logical',
        assetId: null,
        libraryKey: 'private',
        role: 'edited-motion',
        status: 'pending',
        sha256: null,
        source: {},
      },
    ];
    const pendingTargets = [
      {
        id: 'still',
        ownerId: 'owner',
        type: AssetType.Image,
        stackId: null,
        livePhotoVideoId: null,
        visibility: AssetVisibility.Timeline,
      },
      {
        id: 'edited-still-a',
        ownerId: 'owner',
        type: AssetType.Image,
        stackId: null,
        livePhotoVideoId: null,
        visibility: AssetVisibility.Timeline,
      },
    ];
    const { db: db1 } = scriptedKysely((query) => {
      if (query.sql.startsWith('SELECT DISTINCT ON')) return { rows: pending ? [originalPending] : [] };
      if (query.sql.startsWith('SELECT DISTINCT upper')) return { rows: [{ item: 'LOGICAL' }] };
      if (query.sql.includes('SELECT r.id,r."sourceAssetId"')) return { rows: pendingResources };
      if (query.sql.includes('SELECT id FROM public.icloud_connection')) return { rows: [{ id: 'connection' }] };
      if (query.sql.includes('FROM asset\n')) return { rows: pendingTargets };
      if (query.sql.includes('from "asset_lock"')) return { rows: [] };
      if (query.sql.includes('INSERT INTO stack(')) return { rows: [{ id: 'stack-1' }] };
      if (query.sql.startsWith('UPDATE public.icloud_resource SET source=')) {
        state = query.parameters.find((value) => value && typeof value === 'object' && 'signature' in value) as Record<
          string,
          unknown
        >;
        pending = false;
      }
      return { rows: [] };
    });
    try {
      await expect(new ICloudRelationsRepository(db1).reconcile('connection', 'owner')).resolves.toBe(true);
      expect(state).toMatchObject({ status: 'applied', appliedPrimaryAssetId: 'edited-still-a' });
    } finally {
      await db1.destroy();
    }

    // 2. Subsequent edit (new edited-still-b + edited-motion-b) pairs cleanly despite prior editedMotionAssetId for edited-still-a.
    pending = true;
    state = undefined;
    const originalNext = {
      id: 'original-resource',
      sourceAssetId: 'logical',
      assetId: 'still',
      signature: 'sig-2',
      source: {
        _sync: {
          relations: {
            stackId: 'stack-1',
            appliedPrimaryAssetId: 'edited-still-a',
            memberAssetIds: ['still', 'edited-still-a'],
            editedMotionAssetId: 'edited-motion-a',
            editedMotionStillAssetId: 'edited-still-a',
          },
        },
      },
    };
    const nextResources = [
      { ...originalNext, libraryKey: 'private', role: 'original', status: 'finalized', sha256: null },
      {
        id: 'edited-still-2',
        sourceAssetId: 'logical',
        assetId: 'edited-still-b',
        libraryKey: 'private',
        role: 'edited-image',
        status: 'finalized',
        sha256: null,
        source: {},
      },
      {
        id: 'edited-motion-2',
        sourceAssetId: 'logical',
        assetId: 'edited-motion-b',
        libraryKey: 'private',
        role: 'edited-motion',
        status: 'finalized',
        sha256: null,
        source: {},
      },
    ];
    const nextTargets = [
      {
        id: 'still',
        ownerId: 'owner',
        type: AssetType.Image,
        stackId: 'stack-1',
        livePhotoVideoId: null,
        visibility: AssetVisibility.Timeline,
      },
      {
        id: 'edited-still-a',
        ownerId: 'owner',
        type: AssetType.Image,
        stackId: 'stack-1',
        livePhotoVideoId: 'edited-motion-a',
        visibility: AssetVisibility.Timeline,
      },
      {
        id: 'edited-still-b',
        ownerId: 'owner',
        type: AssetType.Image,
        stackId: null,
        livePhotoVideoId: null,
        visibility: AssetVisibility.Timeline,
      },
      {
        id: 'edited-motion-b',
        ownerId: 'owner',
        type: AssetType.Video,
        stackId: null,
        livePhotoVideoId: null,
        visibility: AssetVisibility.Timeline,
      },
    ];
    const { db: db2 } = scriptedKysely((query) => {
      if (query.sql.startsWith('SELECT DISTINCT ON')) return { rows: pending ? [originalNext] : [] };
      if (query.sql.startsWith('SELECT DISTINCT upper')) return { rows: [{ item: 'LOGICAL' }] };
      if (query.sql.includes('SELECT r.id,r."sourceAssetId"')) return { rows: nextResources };
      if (query.sql.includes('SELECT id FROM public.icloud_connection')) return { rows: [{ id: 'connection' }] };
      if (query.sql.includes('FROM asset\n')) return { rows: nextTargets };
      if (query.sql.includes('from "asset_lock"')) return { rows: [] };
      if (query.sql.includes('SELECT "primaryAssetId" FROM stack'))
        return { rows: [{ primaryAssetId: 'edited-still-a' }] };
      if (query.sql.includes('from "asset" where "stackId"'))
        return { rows: [{ id: 'edited-still-a' }, { id: 'still' }] };
      if (query.sql.startsWith('UPDATE public.icloud_resource SET source=')) {
        state = query.parameters.find((value) => value && typeof value === 'object' && 'signature' in value) as Record<
          string,
          unknown
        >;
        pending = false;
      }
      return { rows: [] };
    });
    try {
      await expect(new ICloudRelationsRepository(db2).reconcile('connection', 'owner')).resolves.toBe(true);
      expect(state).toMatchObject({
        status: 'applied',
        editedMotionAssetId: 'edited-motion-b',
        editedMotionStillAssetId: 'edited-still-b',
      });
    } finally {
      await db2.destroy();
    }

    // 3. When iCloud retires edited-motion while keeping edited-still-b, our owned livePhotoVideoId link is cleared.
    pending = true;
    state = undefined;
    const originalRetired = {
      id: 'original-resource',
      sourceAssetId: 'logical',
      assetId: 'still',
      signature: 'sig-3',
      source: {
        _sync: {
          relations: {
            stackId: 'stack-1',
            appliedPrimaryAssetId: 'edited-still-b',
            memberAssetIds: ['still', 'edited-still-b'],
            editedMotionAssetId: 'edited-motion-b',
            editedMotionStillAssetId: 'edited-still-b',
          },
        },
      },
    };
    const retiredResources = [
      { ...originalRetired, libraryKey: 'private', role: 'original', status: 'finalized', sha256: null },
      {
        id: 'edited-still-2',
        sourceAssetId: 'logical',
        assetId: 'edited-still-b',
        libraryKey: 'private',
        role: 'edited-image',
        status: 'finalized',
        sha256: null,
        source: {},
      },
    ];
    const retiredTargets = [
      {
        id: 'still',
        ownerId: 'owner',
        type: AssetType.Image,
        stackId: 'stack-1',
        livePhotoVideoId: null,
        visibility: AssetVisibility.Timeline,
      },
      {
        id: 'edited-still-b',
        ownerId: 'owner',
        type: AssetType.Image,
        stackId: 'stack-1',
        livePhotoVideoId: 'edited-motion-b',
        visibility: AssetVisibility.Timeline,
      },
    ];
    const { db: db3, queries: queries3 } = scriptedKysely((query) => {
      if (query.sql.startsWith('SELECT DISTINCT ON')) return { rows: pending ? [originalRetired] : [] };
      if (query.sql.startsWith('SELECT DISTINCT upper')) return { rows: [{ item: 'LOGICAL' }] };
      if (query.sql.includes('SELECT r.id,r."sourceAssetId"')) return { rows: retiredResources };
      if (query.sql.includes('SELECT id FROM public.icloud_connection')) return { rows: [{ id: 'connection' }] };
      if (query.sql.includes('FROM asset\n')) return { rows: retiredTargets };
      if (query.sql.includes('from "asset_lock"')) return { rows: [] };
      if (query.sql.includes('SELECT "primaryAssetId" FROM stack'))
        return { rows: [{ primaryAssetId: 'edited-still-b' }] };
      if (query.sql.includes('from "asset" where "stackId"'))
        return { rows: [{ id: 'edited-still-b' }, { id: 'still' }] };
      if (query.sql.startsWith('UPDATE public.icloud_resource SET source=')) {
        state = query.parameters.find((value) => value && typeof value === 'object' && 'signature' in value) as Record<
          string,
          unknown
        >;
        pending = false;
      }
      return { rows: [] };
    });
    try {
      await expect(new ICloudRelationsRepository(db3).reconcile('connection', 'owner')).resolves.toBe(true);
      const retiredState = state as Record<string, unknown> | undefined;
      expect(retiredState).toMatchObject({ status: 'applied' });
      expect(retiredState?.editedMotionAssetId).toBeUndefined();
      expect(retiredState?.editedMotionStillAssetId).toBeUndefined();
      expect(
        queries3.some(
          (query) =>
            query.sql.startsWith('update "asset"') &&
            query.parameters.includes(null) &&
            query.parameters.includes('edited-still-b') &&
            query.parameters.includes('edited-motion-b'),
        ),
      ).toBe(true);
    } finally {
      await db3.destroy();
    }
  });
});
