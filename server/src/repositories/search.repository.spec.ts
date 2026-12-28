import { ServiceUnavailableException } from '@nestjs/common';
import { SearchFacetField, SearchHistogramGranularity } from 'src/dtos/search.dto.js';
import { AssetVisibility, LibraryScope } from 'src/enum.js';
import { SearchRepository } from 'src/repositories/search.repository.js';
import { scriptedKysely } from 'test/scripted-kysely.js';

const userId = '00000000-0000-4000-8000-000000000001';

describe('SearchRepository read hot-path query shapes', () => {
  it('joins asset_exif once via matched_exif when multiple EXIF facets are requested and precomputes coverKey once', async () => {
    const { db, queries } = scriptedKysely(() => ({
      rows: [{ field: 'total', value: null, label: null, count: '0', cover: null }],
    }));
    try {
      const repo = new SearchRepository(db);
      await repo.searchFacets(
        { userIds: [userId], visibility: AssetVisibility.Timeline },
        {
          viewerId: userId,
          facets: Object.values(SearchFacetField),
          limit: 10,
          suppressedPersonIds: [],
          suppressedTagIds: [],
          suppressedPetIds: [],
          covers: true,
        },
      );
      const [{ sql }, ...more] = queries.filter(({ sql }) => sql.includes('matched'));
      expect(more).toEqual([]);
      expect(sql).toContain('matched_exif as materialized');
      expect(sql.match(/join asset_exif e /g)).toHaveLength(1);
      // named places find their photos by the location index of the table itself; landmarks compare with others
      expect(sql.match(/join asset_exif (?!e |(?:donor|target|nearby)_exif)/g)).toHaveLength(1);
      expect(sql.match(/join asset_metadata/g)).toHaveLength(1);
      expect(sql.match(/timestamptz_send/g)).toHaveLength(2); // single coverKey expression (2 calls inside set_byte)
    } finally {
      await db.destroy();
    }
  });

  it('skips matched_exif CTE when at most one EXIF facet is requested', async () => {
    const { db, queries } = scriptedKysely(() => ({
      rows: [{ field: 'total', value: null, label: null, count: '0', cover: null }],
    }));
    try {
      const repo = new SearchRepository(db);
      await repo.searchFacets(
        { userIds: [userId], visibility: AssetVisibility.Timeline },
        {
          viewerId: userId,
          facets: [SearchFacetField.City, SearchFacetField.Type],
          limit: 10,
          suppressedPersonIds: [],
          suppressedTagIds: [],
          suppressedPetIds: [],
          covers: false,
        },
      );
      const [{ sql }, ...more] = queries.filter(({ sql }) => sql.includes('matched'));
      expect(more).toEqual([]);
      expect(sql).not.toContain('matched_exif');
      expect(sql).not.toContain('timestamptz_send');
    } finally {
      await db.destroy();
    }
  });

  it('stops counting after a while, and says it is busy (FL-2484)', async () => {
    const { db, queries } = scriptedKysely(({ sql }) => {
      if (sql.includes('matched')) {
        throw Object.assign(new Error('canceling statement due to statement timeout'), { code: '57014' });
      }
      return {};
    });
    try {
      const repo = new SearchRepository(db);
      const facets = {
        viewerId: userId,
        facets: [SearchFacetField.City],
        limit: 10,
        suppressedPersonIds: [],
        suppressedTagIds: [],
        suppressedPetIds: [],
      };
      await expect(repo.searchFacets({ userIds: [userId] }, facets)).rejects.toBeInstanceOf(
        ServiceUnavailableException,
      );
      await expect(
        repo.searchHistogram({ userIds: [userId] }, SearchHistogramGranularity.Month),
      ).rejects.toBeInstanceOf(ServiceUnavailableException);
      expect(queries.filter(({ sql }) => sql.startsWith('set local statement_timeout'))).toHaveLength(2);
    } finally {
      await db.destroy();
    }
  });

  it('splits getUnrelatedSearchDistance by libraryId nullability to use both partial checksum indexes', async () => {
    const { db, queries } = scriptedKysely(() => ({ rows: [{ unrelated: 0.92, count: '40' }] }));
    try {
      const repo = new SearchRepository(db);
      await expect(repo.getUnrelatedSearchDistance('[0,1]', [])).resolves.toBeNull();
      expect(queries).toHaveLength(0);

      await expect(repo.getUnrelatedSearchDistance('[0,1]', [userId], LibraryScope.Personal)).resolves.toBeCloseTo(
        0.92,
        4,
      );
      expect(queries).toHaveLength(1);
      const { sql } = queries[0];
      expect(sql).toContain('asset."libraryId" is null');
      expect(sql).toContain('asset."libraryId" is not null');
      expect(sql).toContain('inner join library on library."ownerId" = owners.id');
    } finally {
      await db.destroy();
    }
  });
});
