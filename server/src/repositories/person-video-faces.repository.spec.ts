import { readFileSync } from 'node:fs';
import { format } from 'sql-formatter';
import { DummyValue } from 'src/decorators.js';
import { PersonRepository } from 'src/repositories/person.repository.js';
import { scriptedKysely } from 'test/scripted-kysely.js';

/** FL-1022: people named in videos have faces in `video_face` only, which person upkeep must count and move. */
const ownerId = DummyValue.UUID;
const from = DummyValue.UUID_1;
const to = '00000000-0000-4000-a000-000000000002';

it('keeps a person whose only faces are in videos out of the nightly removal', async () => {
  const { db, queries } = scriptedKysely();
  try {
    await new PersonRepository(db).getAllWithoutFaces();
    expect(queries[0].sql).toContain(
      'not exists (select 1 from video_face where video_face."personGroupId" = "person"."personGroupId")',
    );
    const snapshot = readFileSync(new URL('../queries/person.repository.sql', import.meta.url), 'utf8')
      .split('-- PersonRepository.getAllWithoutFaces\n', 2)[1]
      .split('\n\n--', 1)[0];
    expect(format(queries[0].sql, { language: 'postgresql' }).trim()).toBe(snapshot.trim());
  } finally {
    await db.destroy();
  }
});

it('moves the merged-away person’s video faces with their photo faces', async () => {
  const { db, queries } = scriptedKysely();
  try {
    await new PersonRepository(db).reassignFaces({
      oldPersonGroupId: from,
      newPersonGroupId: to,
      ownerId,
      corrected: true,
    });
    expect(queries).toHaveLength(2);
    expect(queries[1].sql).toContain('update video_face set "personGroupId" = $1::uuid, "matchedAt" = now()');
    expect(queries[1].sql).toContain('asset."ownerId" = $3::uuid');
    expect(queries[1].parameters).toEqual([to, from, ownerId]);
  } finally {
    await db.destroy();
  }
});

it('leaves video faces alone when single photo faces are given a person', async () => {
  const { db, queries } = scriptedKysely();
  try {
    await new PersonRepository(db).reassignFaces({ faceIds: [from], newPersonGroupId: to, onlyUndecided: true });
    expect(queries).toHaveLength(1);
    expect(queries[0].sql).not.toContain('video_face');
  } finally {
    await db.destroy();
  }
});

it('moves video faces to the groups a user’s people move to', async () => {
  const { db, queries } = scriptedKysely(({ sql }) =>
    sql.includes('"mapping"."oldId", "mapping"."newId"') ? { rows: [{ oldId: from, newId: to }] } : {},
  );
  try {
    await new PersonRepository(db).reassignCluster({
      userId: ownerId,
      newClusterId: '00000000-0000-4000-a000-000000000003',
    });
    const move = queries.find(({ sql }) => sql.startsWith('update video_face'));
    expect(move?.sql).toContain('"matchedAt" = now()');
    expect(move?.sql).toContain('unnest($1::uuid[], $2::uuid[]) as moved("oldId", "newId")');
    expect(move?.parameters).toEqual([`{${from}}`, `{${to}}`, ownerId]);
    expect(queries.at(-1)?.sql).toBe('commit');
  } finally {
    await db.destroy();
  }
});
