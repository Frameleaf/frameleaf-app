import { frozenSource } from 'src/immich-import/adapters.js';
import { normalizeSchemaSql, verifyReadableStructure, verifySourceStructure } from 'src/immich-import/schema.js';

const versions = ['3.0.0', '3.0.1', '3.0.2', '3.0.3', '3.1.0', '3.2.0', '3.2.1', '3.2.2', '3.2.3', '3.2.4'];
describe('frozen source structure', () => {
  it.each(versions)('contains every column and a full constraint catalog for %s', (version) => {
    const fixture = frozenSource(version);
    expect(Object.keys(fixture.structure.tables).sort()).toEqual(Object.keys(fixture.tables).sort());
    for (const [table, shape] of Object.entries(fixture.tables)) {
      expect(Object.keys(fixture.structure.tables[table]).sort()).toEqual([...shape.columns].sort());
    }
    expect(fixture.structure.constraints.length).toBeGreaterThan(100);
    expect(fixture.structure.uniqueIndexes.some(({ name }) => name === 'UQ_assets_owner_checksum')).toBe(true);
  });

  it.each(['nullable', 'default', 'identity', 'type', 'foreign-key', 'check', 'unique-index', 'enum'])(
    'refuses %s drift even with the correct version and migration ledger',
    (change) => {
      const expected = frozenSource('3.2.4').structure;
      const actual = structuredClone(expected);
      switch (change) {
        case 'nullable': {
          actual.tables.asset.ownerId.not_null = false;
          break;
        }
        case 'default': {
          actual.tables.user.password.default = "'unexpected'::character varying";
          break;
        }
        case 'identity': {
          actual.tables.naturalearth_countries.id.identity = '';
          break;
        }
        case 'type': {
          actual.tables.face_search.embedding.type = 'vector(768)';
          break;
        }
        case 'foreign-key': {
          actual.constraints = actual.constraints.filter(({ definition }) => !definition.includes('FOREIGN KEY'));
          break;
        }
        case 'check': {
          actual.constraints = actual.constraints.filter(({ definition }) => !definition.includes('CHECK'));
          break;
        }
        case 'unique-index': {
          actual.uniqueIndexes = [];
          break;
        }
        case 'enum': {
          actual.enums[0].labels.reverse();
          break;
        }
      }
      expect(() => verifySourceStructure(actual, expected)).toThrow('UNKNOWN_SOURCE_SCHEMA');
    },
  );

  it('normalizes equivalent qualification without changing quoted data', () => {
    expect(normalizeSchemaSql('FOREIGN KEY ("id") REFERENCES public."user" ("id") ON DELETE NO ACTION')).toBe(
      normalizeSchemaSql('FOREIGN KEY (id) REFERENCES "user"(id)'),
    );
    expect(normalizeSchemaSql("'literal ON DELETE NO ACTION'::text")).toContain('ON DELETE NO ACTION');
    expect(normalizeSchemaSql("'public.foo two  spaces'::text")).not.toBe(normalizeSchemaSql("'foo two spaces'::text"));
  });
});

// Immich 4.0.1's catalog: 3.2.4's columns with these types (1796032388298, and halfvec vector columns).
const IMMICH_4: [string, string, string][] = [
  ['asset_keyframe', 'pts', 'bigint[]'],
  ['asset_keyframe', 'accDuration', 'bigint[]'],
  ['asset_keyframe', 'ownDuration', 'bigint[]'],
  ['asset_keyframe', 'totalDuration', 'bigint'],
  ['asset_video', 'bitrate', 'bigint'],
  ['face_search', 'embedding', 'halfvec(512)'],
  ['smart_search', 'embedding', 'halfvec(768)'],
];
describe('Immich 4 source structure', () => {
  const source = frozenSource('4.0.1');
  const retyped = (changes: [string, string, string][]) => {
    const actual = structuredClone(source.structure);
    for (const [table, column, type] of changes) actual.tables[table][column].type = type;
    return actual;
  };

  it('reads every column type Immich 4.0 changed', () => {
    const actual = retyped(IMMICH_4);
    Object.assign(actual.tables.asset_video, { timeBaseNum: { ...actual.tables.asset_video.timeBase } });
    expect(() => verifyReadableStructure(actual, source)).not.toThrow();
    expect(() =>
      verifyReadableStructure(retyped([['smart_search', 'embedding', 'public.halfvec(512)']]), source),
    ).not.toThrow();
  });

  it.each([
    ['asset_keyframe', 'pts', 'bigint'],
    ['asset_keyframe', 'totalDuration', 'numeric'],
    ['asset_keyframe', 'packetCount', 'bigint'],
    ['asset_video', 'bitrate', 'text'],
    ['asset_video', 'timeBase', 'bigint'],
    ['asset_audio', 'bitrate', 'bigint'],
    ['face_search', 'embedding', 'halfvec(768)'],
    ['face_search', 'embedding', 'halfvec'],
    ['smart_search', 'embedding', 'sparsevec(768)'],
    ['asset', 'ownerId', 'halfvec(512)'],
  ] as [string, string, string][])('still refuses %s.%s as %s', (...change) => {
    expect(() => verifyReadableStructure(retyped([change]), source)).toThrow('UNKNOWN_SOURCE_SCHEMA');
  });

  it('keeps the exact check for the frozen releases', () => {
    for (const change of IMMICH_4.slice(0, 6)) {
      expect(() => verifySourceStructure(retyped([change]), source.structure)).toThrow('UNKNOWN_SOURCE_SCHEMA');
    }
  });
});
