import { readFileSync } from 'node:fs';
import { format } from 'sql-formatter';
import { PersonRepository } from 'src/repositories/person.repository.js';
import { scriptedKysely } from 'test/scripted-kysely.js';

const viewer = '11111111-1111-4111-8111-111111111111';
const pairs = [
  { assetId: '22222222-2222-4222-8222-222222222222', personGroupId: '33333333-3333-4333-8333-333333333333' },
  { assetId: '44444444-4444-4444-8444-444444444444', personGroupId: '55555555-5555-4555-8555-555555555555' },
];

it('selects the requested face pairs without forming a cross product', async () => {
  const { db, queries } = scriptedKysely();
  try {
    await new PersonRepository(db).getFacesByIds(pairs, { viewingUserId: viewer });
    expect(queries).toHaveLength(1);
    expect(queries[0].sql).toContain('("asset_face"."assetId", "asset_face"."personGroupId") in (($2, $3), ($4, $5))');
    expect(queries[0].sql).toContain('"asset_face"."deletedAt" is null');
    expect(queries[0].sql).toContain('"person"."ownerId" = $1');
    expect(queries[0].parameters).toEqual([
      viewer,
      pairs[0].assetId,
      pairs[0].personGroupId,
      pairs[1].assetId,
      pairs[1].personGroupId,
    ]);
  } finally {
    await db.destroy();
  }
});

it('does not issue a query for an empty selection', async () => {
  const { db, queries } = scriptedKysely();
  try {
    await expect(new PersonRepository(db).getFacesByIds([], { viewingUserId: viewer })).resolves.toEqual([]);
    expect(queries).toEqual([]);
  } finally {
    await db.destroy();
  }
});

it('retains the single-pair SQL contract used by reassignment', async () => {
  const { db, queries } = scriptedKysely();
  try {
    await new PersonRepository(db).getFacesByIds([pairs[0]], { viewingUserId: viewer });
    const snapshot = readFileSync(new URL('../queries/person.repository.sql', import.meta.url), 'utf8')
      .split('-- PersonRepository.getFacesByIds\n', 2)[1]
      .split('\n\n--', 1)[0];
    expect(format(queries[0].sql, { language: 'postgresql' }).trim()).toBe(snapshot.trim());
    expect(queries[0].parameters).toEqual([viewer, pairs[0].assetId, pairs[0].personGroupId]);
  } finally {
    await db.destroy();
  }
});

describe('PersonRepository merge/split hot-path optimizations', () => {
  it('uses indexed asset_face.updateId alongside updatedAt in hasFaceChangesSince and getPeopleForSplitCheck', async () => {
    const { db, queries } = scriptedKysely();
    try {
      const repo = new PersonRepository(db);
      const since = new Date('2026-11-10T00:00:00.000Z');
      await repo.hasFaceChangesSince(since);
      await repo.getPeopleForSplitCheck(12, since);
      expect(queries[0].sql).toContain('"asset_face"."updateId" >=');
      expect(queries[0].sql).toContain('"asset_face"."updatedAt" >');
      expect(queries[1].sql).toContain('limit $3');
      expect(queries[1].sql).toContain('asset_face."updateId" >=');
    } finally {
      await db.destroy();
    }
  });

  it('pre-normalizes person centres and uses inner product in refreshMergeCandidates', async () => {
    const { db, queries } = scriptedKysely();
    try {
      await new PersonRepository(db).refreshMergeCandidates(viewer, 0.5);
      const insert = queries.find((q) => q.sql.includes('insert into person_merge_candidate'))!;
      expect(insert.sql).toContain('l2_normalize(sample.embedding)');
      expect(insert.sql).toContain('vector_norm(sample.embedding) > 0');
      expect(insert.sql).toContain('order by asset_face."assetId", asset_face.id');
      expect(insert.sql).toContain('a.embedding <#> b.embedding');
    } finally {
      await db.destroy();
    }
  });

  it('batches split face counts and split evidence into one query each', async () => {
    const p1 = '33333333-3333-4333-8333-333333333333';
    const p2 = '55555555-5555-4555-8555-555555555555';
    const { db, queries } = scriptedKysely((q) => {
      if (q.sql.includes('count(af.id)')) {
        return { rows: [{ personGroupId: p1, total: 9, faceIds: ['f1', 'f2', 'f3'] }] };
      }
      if (q.sql.includes('row_number() over')) {
        return {
          rows: [
            {
              personGroupId: p1,
              other: false,
              faceId: 'm1',
              assetId: 'a1',
              imageWidth: 100,
              imageHeight: 100,
              boundingBoxX1: 0,
              boundingBoxY1: 0,
              boundingBoxX2: 50,
              boundingBoxY2: 50,
            },
            {
              personGroupId: p1,
              other: true,
              faceId: 'f1',
              assetId: 'a2',
              imageWidth: 100,
              imageHeight: 100,
              boundingBoxX1: 0,
              boundingBoxY1: 0,
              boundingBoxX2: 50,
              boundingBoxY2: 50,
            },
          ],
        };
      }
      return { rows: [] };
    });
    try {
      const repo = new PersonRepository(db);
      const candidates = [
        { personGroupId: p1, faceIds: ['f1', 'f2', 'f3'] },
        { personGroupId: p2, faceIds: [] },
      ];
      const counts = await repo.getSplitFaceCountsBatch(candidates);
      expect(counts.get(p1)).toEqual({ total: 9, faceIds: ['f1', 'f2', 'f3'] });
      const evidence = await repo.getSplitEvidenceBatch(viewer, candidates);
      expect(evidence.get(p1)?.person).toHaveLength(1);
      expect(evidence.get(p1)?.other).toHaveLength(1);
      expect(evidence.get(p2)).toEqual({ person: [], other: [] });
      expect(queries).toHaveLength(2);
    } finally {
      await db.destroy();
    }
  });
});
