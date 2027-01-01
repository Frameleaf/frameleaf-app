import { createHash } from 'node:crypto';
import { AssetStatus, AssetType, AssetVisibility } from 'src/enum.js';
import { ICloudRelationsRepository } from 'src/repositories/icloud-relations.repository.js';
import { canonicalJson } from 'src/utils/studio-project.js';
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
      expect(
        queries3.some(
          (query) =>
            query.sql.startsWith('update "asset"') &&
            query.sql.includes('"deletedAt"') &&
            query.sql.includes('not exists') &&
            query.parameters.includes('edited-motion-b') &&
            query.parameters.includes(AssetVisibility.Hidden),
        ),
      ).toBe(true);
    } finally {
      await db3.destroy();
    }
  });

  it('locks and unlinks editedMotionStillAssetId outside stack members during recognizePublishedPolicy and rejects cross-item edited-motion conflicts', async () => {
    const ownerId = '00000000-0000-4000-8000-000000000001';
    const stillId = '00000000-0000-4000-8000-000000000011';
    const retiredStillId = '00000000-0000-4000-8000-000000000012';
    const oldEditedMotionId = '00000000-0000-4000-8000-000000000013';
    const sharedMotionId = '00000000-0000-4000-8000-000000000014';
    const editedStillId = '00000000-0000-4000-8000-000000000015';
    const stackId = '00000000-0000-4000-8000-000000000021';
    const effectId = '00000000-0000-4000-8000-000000000031';
    const streamEpoch = '00000000-0000-4000-8000-000000000032';
    const versionId = '00000000-0000-4000-8000-000000000041';
    const editedVersionId = '00000000-0000-4000-8000-000000000042';
    const sessionId = '00000000-0000-4000-8000-000000000051';
    const shaHex = 'a'.repeat(64);
    const shaBuf = Buffer.from(shaHex, 'hex');
    const localPublication = { effectId, streamEpoch, sequence: '1' };
    const buildPolicyDb = (options: {
      resources: Record<string, unknown>[];
      assets: Record<string, unknown>[];
      includeEditedStill?: boolean;
      state?: Record<string, unknown>;
    }) => {
      const memberAssetIds = options.includeEditedStill ? [stillId, editedStillId] : [stillId];
      const stackReceipt = { stackId, primaryAssetId: stillId, memberAssetIds };
      const proofs = [
        { assetId: stillId, versionId, sha256: shaHex, isOriginal: true },
        ...(options.includeEditedStill
          ? [{ assetId: editedStillId, versionId: editedVersionId, sha256: shaHex, isOriginal: false }]
          : []),
      ];
      const publication = {
        formatVersion: 1,
        config: { epoch: 1, digest: shaHex },
        authority: { generation: 1, holder: ownerId, currentVersionId: versionId, versionId },
        proofs,
        stack: stackReceipt,
        previousStack: null,
        trashedAssetIds: [],
        effect: localPublication,
      };
      const bundle = {
        ownerId,
        effectId,
        sequence: '1',
        streamEpoch,
        origin: { kind: 'publication', decisionId: effectId },
        stacks: [stackReceipt],
      };
      const bundleSha256 = createHash('sha256').update(canonicalJson(bundle)).digest();
      const relationsState = options.state ?? {
        status: 'applied',
        localPublication,
        stackId,
        appliedPrimaryAssetId: stillId,
        memberAssetIds,
        events: [],
      };
      let pending = true;
      let savedState: Record<string, unknown> | undefined;
      const original = {
        id: 'orig-1',
        sourceAssetId: 'logical',
        assetId: stillId,
        signature: 'sig-pub',
        source: { _sync: { relations: relationsState } },
      };
      const { db, queries } = scriptedKysely((query) => {
        if (query.sql.startsWith('SELECT DISTINCT ON')) return { rows: pending ? [original] : [] };
        if (query.sql.startsWith('SELECT DISTINCT upper')) return { rows: [{ item: 'LOGICAL' }] };
        if (query.sql.includes('SELECT r.id,r."sourceAssetId"')) return { rows: options.resources };
        if (query.sql.includes('SELECT id FROM public.icloud_connection')) return { rows: [{ id: 'connection' }] };
        if (query.sql.includes('from "icloud_edit_decision" as "d"')) {
          return {
            rows: [
              {
                id: effectId,
                assetId: stillId,
                versionId,
                evidence: { sessionId, publication },
                bundle,
                bundleSha256,
                sequence: '1',
                streamEpoch,
              },
            ],
          };
        }
        if (query.sql.includes('from "icloud_edit_decision"')) {
          return { rows: [{ evidence: { sessionId } }] };
        }
        if (query.sql.includes('from "icloud_edit_authority"')) {
          return { rows: [{ item: 'LOGICAL', assetId: stillId, currentVersionId: versionId }] };
        }
        if (query.sql.includes('from "asset" where "id" in')) {
          return { rows: options.assets };
        }
        if (query.sql.includes('from "stack" where "id" =')) {
          return { rows: [{ id: stackId, ownerId, primaryAssetId: stillId }] };
        }
        if (query.sql.includes('from "asset" where "stackId" =')) {
          return { rows: memberAssetIds.map((id) => ({ id })) };
        }
        if (query.sql.includes('FROM icloud_edit_version v')) {
          return {
            rows: [
              { id: versionId, item: 'LOGICAL', assetId: stillId, sha256: shaBuf, isOriginal: true },
              ...(options.includeEditedStill
                ? [{ id: editedVersionId, item: 'LOGICAL', assetId: editedStillId, sha256: shaBuf, isOriginal: false }]
                : []),
            ],
          };
        }
        if (query.sql.includes('FROM public.session')) {
          return { rows: [{ elevated: false }] };
        }
        if (query.sql.includes('from "session"')) {
          return {
            rows: [
              {
                id: sessionId,
                userId: ownerId,
                hasElevatedPermission: false,
                pinExpiresAt: null,
              },
            ],
          };
        }
        if (query.sql.includes('from "user"')) {
          return {
            rows: [
              {
                id: ownerId,
                email: 'owner@example.com',
                isAdmin: false,
                name: 'Owner',
                quotaSizeInBytes: null,
                quotaUsageInBytes: 0,
                storageLabel: null,
                shouldChangePassword: false,
                deletedAt: null,
              },
            ],
          };
        }
        if (query.sql.includes('asset_integrity_verification')) {
          return {
            rows: options.assets.map((a) => ({ id: a.id, sha256: shaHex })),
          };
        }
        if (query.sql.startsWith('UPDATE public.icloud_resource SET source=')) {
          savedState = query.parameters.find((v) => v && typeof v === 'object' && 'signature' in v) as Record<
            string,
            unknown
          >;
          pending = false;
        }
        return { rows: [] };
      });
      return { db, queries, getState: () => savedState };
    };

    const retireState = {
      status: 'applied',
      localPublication,
      stackId,
      appliedPrimaryAssetId: stillId,
      memberAssetIds: [stillId],
      events: [],
      editedMotionAssetId: oldEditedMotionId,
      editedMotionStillAssetId: retiredStillId,
    };

    // 1. Retiring edited-motion when editedMotionStillAssetId is no longer in stack.memberAssetIds or readyResources.
    const retireFixture = buildPolicyDb({
      state: retireState,
      resources: [
        {
          id: 'orig-1',
          sourceAssetId: 'logical',
          assetId: stillId,
          libraryKey: 'private',
          role: 'original',
          status: 'finalized',
          sha256: shaBuf,
          source: { _sync: { relations: retireState } },
        },
      ],
      assets: [
        {
          id: stillId,
          ownerId,
          type: AssetType.Image,
          status: AssetStatus.Active,
          stackId,
          livePhotoVideoId: null,
          visibility: AssetVisibility.Timeline,
        },
        {
          id: retiredStillId,
          ownerId,
          type: AssetType.Image,
          status: AssetStatus.Active,
          stackId: null,
          livePhotoVideoId: oldEditedMotionId,
          visibility: AssetVisibility.Timeline,
        },
      ],
    });
    try {
      await expect(new ICloudRelationsRepository(retireFixture.db).reconcile('connection', ownerId)).resolves.toBe(
        true,
      );
      const lockQuery = retireFixture.queries.find((q) => q.sql.includes('from "asset" where "id" in'));
      expect(lockQuery?.parameters).toContain(retiredStillId);
      expect(
        retireFixture.queries.some(
          (q) =>
            q.sql.startsWith('update "asset"') &&
            q.parameters.includes(null) &&
            q.parameters.includes(retiredStillId) &&
            q.parameters.includes(oldEditedMotionId),
        ),
      ).toBe(true);
      expect(retireFixture.getState()?.editedMotionAssetId).toBeUndefined();
      expect(retireFixture.getState()?.editedMotionStillAssetId).toBeUndefined();
    } finally {
      await retireFixture.db.destroy();
    }

    // 2. Isolate the cross-library identity check: with a valid private edited-image + publication proofs + shared
    // original back-reference, same-key motions succeed; changing only the second motion's libraryKey triggers live_photo_identity_conflict.
    const editedMotionState = {
      status: 'applied',
      localPublication,
      stackId,
      appliedPrimaryAssetId: stillId,
      memberAssetIds: [stillId, editedStillId],
      events: [],
    };
    const buildEditedMotionFixture = (secondMotionLibraryKey: 'private' | 'shared') =>
      buildPolicyDb({
        includeEditedStill: true,
        state: editedMotionState,
        resources: [
          {
            id: 'orig-1',
            sourceAssetId: 'logical',
            assetId: stillId,
            libraryKey: 'private',
            role: 'original',
            status: 'finalized',
            sha256: shaBuf,
            source: { _sync: { relations: editedMotionState } },
          },
          {
            id: 'orig-shared',
            sourceAssetId: 'logical',
            assetId: stillId,
            libraryKey: 'shared',
            role: 'original',
            status: 'finalized',
            sha256: shaBuf,
            source: { _sync: { relations: editedMotionState } },
          },
          {
            id: 'edit-1',
            sourceAssetId: 'logical',
            assetId: editedStillId,
            libraryKey: 'private',
            role: 'edited-image',
            status: 'finalized',
            sha256: shaBuf,
            source: {},
          },
          {
            id: 'em-1',
            sourceAssetId: 'logical',
            assetId: sharedMotionId,
            libraryKey: 'private',
            role: 'edited-motion',
            status: 'finalized',
            sha256: shaBuf,
            source: {},
          },
          {
            id: 'em-2',
            sourceAssetId: 'logical',
            assetId: sharedMotionId,
            libraryKey: secondMotionLibraryKey,
            role: 'edited-motion',
            status: 'finalized',
            sha256: shaBuf,
            source: {},
          },
        ],
        assets: [
          {
            id: stillId,
            ownerId,
            type: AssetType.Image,
            status: AssetStatus.Active,
            stackId,
            livePhotoVideoId: null,
            visibility: AssetVisibility.Timeline,
          },
          {
            id: editedStillId,
            ownerId,
            type: AssetType.Image,
            status: AssetStatus.Active,
            stackId,
            livePhotoVideoId: null,
            visibility: AssetVisibility.Timeline,
          },
          {
            id: sharedMotionId,
            ownerId,
            type: AssetType.Video,
            status: AssetStatus.Active,
            stackId: null,
            livePhotoVideoId: null,
            visibility: AssetVisibility.Timeline,
          },
        ],
      });

    const sameKeyFixture = buildEditedMotionFixture('private');
    try {
      await expect(new ICloudRelationsRepository(sameKeyFixture.db).reconcile('connection', ownerId)).resolves.toBe(
        true,
      );
      expect(sameKeyFixture.getState()).toMatchObject({
        status: 'applied',
        editedMotionAssetId: sharedMotionId,
        editedMotionStillAssetId: editedStillId,
      });
    } finally {
      await sameKeyFixture.db.destroy();
    }

    const conflictFixture = buildEditedMotionFixture('shared');
    try {
      await expect(new ICloudRelationsRepository(conflictFixture.db).reconcile('connection', ownerId)).resolves.toBe(
        true,
      );
      expect(conflictFixture.getState()).toMatchObject({
        status: 'needs-review',
        reason: 'live_photo_identity_conflict',
      });
    } finally {
      await conflictFixture.db.destroy();
    }
  });
});

describe('iCloud relations settle on from the last photo (FL-2472)', () => {
  const fixture = (assetIds: string[]) => {
    const settled = new Set<string>();
    const origins = assetIds.map((assetId) => ({
      id: `${assetId}-resource`,
      sourceAssetId: `${assetId}-item`,
      assetId,
      signature: 'current',
      source: {},
    }));
    const named = (query: { parameters: readonly unknown[] }) =>
      origins.find(({ assetId }) => query.parameters.includes(assetId));
    const { db, queries } = scriptedKysely((query) => {
      if (query.sql.startsWith('SELECT DISTINCT ON')) {
        const after = query.sql.includes('o."assetId">') ? named(query)?.assetId : undefined;
        const next = origins.find(({ assetId }) => !settled.has(assetId) && (!after || assetId > after));
        return { rows: next ? [next] : [] };
      }
      if (query.sql.startsWith('SELECT DISTINCT upper'))
        return { rows: [{ item: named(query)!.sourceAssetId.toUpperCase() }] };
      if (query.sql.includes('SELECT r.id,r."sourceAssetId"'))
        return {
          rows: [{ ...named(query)!, libraryKey: 'private', role: 'original', status: 'finalized', sha256: null }],
        };
      if (query.sql.includes('SELECT id FROM public.icloud_connection')) return { rows: [{ id: 'connection' }] };
      if (query.sql.includes('FROM asset\n'))
        return {
          rows: origins.map(({ assetId }) => ({
            id: assetId,
            ownerId: 'owner',
            type: AssetType.Image,
            stackId: null,
            livePhotoVideoId: null,
            visibility: AssetVisibility.Timeline,
          })),
        };
      if (query.sql.startsWith('UPDATE public.icloud_resource SET source=')) settled.add(named(query)!.assetId);
      return { rows: [] };
    });
    const looks = () =>
      queries.filter((query) => query.sql.startsWith('SELECT DISTINCT ON')).map((query) => named(query)?.assetId);
    return { db, queries, looks, sut: new ICloudRelationsRepository(db) };
  };

  it('looks for the next photo after the one it last settled, and not from the first again', async () => {
    const f = fixture(['a', 'b']);
    const cursor: { after?: string } = {};
    try {
      await expect(f.sut.reconcile('connection', 'owner', cursor)).resolves.toBe(false);
      expect(cursor.after).toBe('a');
      // found, then read again under the lock: no third look past every settled photo to say whether more is left
      expect(f.looks()).toEqual([undefined, undefined]);

      f.queries.length = 0;
      await expect(f.sut.reconcile('connection', 'owner', cursor)).resolves.toBe(false);
      expect(cursor.after).toBe('b');
      expect(f.looks()).toEqual(['a', 'a']);
    } finally {
      await f.db.destroy();
    }
  });

  it('says all is settled only after a look from the first photo finds nothing', async () => {
    const f = fixture(['a', 'b']);
    const cursor: { after?: string } = { after: 'b' };
    try {
      // "a" changed after the run passed it
      await expect(f.sut.reconcile('connection', 'owner', cursor)).resolves.toBe(false);
      expect(cursor.after).toBe('a');
      await expect(f.sut.reconcile('connection', 'owner', cursor)).resolves.toBe(false);
      expect(cursor.after).toBe('b');

      f.queries.length = 0;
      await expect(f.sut.reconcile('connection', 'owner', cursor)).resolves.toBe(true);
      expect(cursor.after).toBeUndefined();
      expect(f.looks()).toEqual(['b', undefined]);
    } finally {
      await f.db.destroy();
    }
  });
});
