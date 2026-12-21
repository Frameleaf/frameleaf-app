import { BadRequestException, UnauthorizedException } from '@nestjs/common';
import { expect, suite as describe, test as it } from 'vitest';
import type { SearchFilter } from 'src/dtos/search.dto.js';
import { isAlbumConfined, isFullyAlbumConfined } from 'src/dtos/search.dto.js';
import { AssetVisibility, Permission } from 'src/enum.js';
import {
  applyLockedVisibilityPolicy,
  collectFilterIds,
  filterNamesPeople,
  filterUsesLocation,
  requirePetFilterAllowed,
  requireSourceFilterAllowed,
  usesLocationFilter,
} from 'src/utils/search-filter.js';
import { AuthFactory as SessionFactory } from 'test/factories/auth.factory.js';
import { authStub } from 'test/fixtures/auth.stub.js';

const AuthFactory = SessionFactory;

const ID_ALPHA = '00000000-0000-4000-8000-00000000000a';
const ID_BETA = '00000000-0000-4000-8000-00000000000b';
const ID_GAMMA = '00000000-0000-4000-8000-00000000000c';

const makeElevatedSession = () => AuthFactory.from().session({ hasElevatedPermission: true }).build();
const makeStandardSession = () => AuthFactory.from().session().build();

describe('search filter policies and inspection', () => {
  describe('applyLockedVisibilityPolicy', () => {
    it('returns the original filter unchanged for an elevated session requesting locked assets', () => {
      const query = { visibility: { eq: AssetVisibility.Locked } };
      expect(applyLockedVisibilityPolicy(makeElevatedSession(), query)).toBe(query);
    });

    it('throws UnauthorizedException for an unelevated session when any operator can include locked assets', () => {
      const lockedPermittingClauses = [
        { eq: AssetVisibility.Locked },
        { ne: AssetVisibility.Timeline },
        { in: [AssetVisibility.Locked, AssetVisibility.Timeline] },
        { notIn: [AssetVisibility.Timeline] },
      ];

      for (const visibility of lockedPermittingClauses) {
        expect(() => applyLockedVisibilityPolicy(makeStandardSession(), { visibility })).toThrow(UnauthorizedException);
      }
    });

    it('preserves filters whose top-level visibility already excludes locked assets', () => {
      const lockedExcludingClauses = [
        { eq: AssetVisibility.Timeline },
        { ne: AssetVisibility.Locked },
        { in: [AssetVisibility.Timeline, AssetVisibility.Archive] },
        { notIn: [AssetVisibility.Locked] },
      ];

      for (const visibility of lockedExcludingClauses) {
        const query = { visibility };
        expect(applyLockedVisibilityPolicy(makeStandardSession(), query)).toBe(query);
      }
    });

    it('allows a restrictive top-level visibility to override locked branches inside or', () => {
      const query = {
        visibility: { ne: AssetVisibility.Locked },
        or: [{ visibility: { eq: AssetVisibility.Locked } }],
      };
      expect(applyLockedVisibilityPolicy(makeStandardSession(), query)).toBe(query);
    });

    it('throws UnauthorizedException when an or branch permits locked assets without a top-level guard', () => {
      const query = {
        or: [{ city: { eq: 'Oslo' } }, { visibility: { in: [AssetVisibility.Locked, AssetVisibility.Timeline] } }],
      };
      expect(() => applyLockedVisibilityPolicy(makeStandardSession(), query)).toThrow(UnauthorizedException);
    });

    it('injects visibility != locked into a copy without mutating the caller filter', () => {
      const baseQuery = { city: { eq: 'Oslo' }, visibility: undefined };
      expect(applyLockedVisibilityPolicy(makeStandardSession(), baseQuery)).toEqual({
        city: { eq: 'Oslo' },
        visibility: { ne: AssetVisibility.Locked },
      });
      expect(baseQuery.visibility).toBeUndefined();

      const orQuery = { or: [{ isFavorite: { eq: true } }, { visibility: { eq: AssetVisibility.Timeline } }] };
      expect(applyLockedVisibilityPolicy(makeStandardSession(), orQuery).visibility).toEqual({
        ne: AssetVisibility.Locked,
      });
    });
  });

  describe('filterNamesPeople', () => {
    it('returns true when top-level personIds contains positive all or any matchers', () => {
      for (const personIds of [{ all: [ID_ALPHA, ID_BETA] }, { any: [ID_ALPHA, ID_BETA] }]) {
        expect(filterNamesPeople({ personIds })).toBe(true);
      }
      expect(filterNamesPeople({ personIds: { all: [ID_ALPHA], none: [ID_BETA] }, city: { eq: 'Oslo' } })).toBe(true);
    });

    it('returns false when only negative none personIds are specified', () => {
      expect(filterNamesPeople({ personIds: { none: [ID_ALPHA] } })).toBe(false);
    });

    it('returns false when personIds are absent, empty, or confined to an or branch', () => {
      expect(filterNamesPeople(undefined)).toBe(false);
      expect(filterNamesPeople({})).toBe(false);
      expect(filterNamesPeople({ personIds: {} })).toBe(false);
      expect(filterNamesPeople({ or: [{ personIds: { any: [ID_ALPHA] } }, { city: { eq: 'Oslo' } }] })).toBe(false);
    });
  });

  describe('collectFilterIds', () => {
    it('merges and deduplicates IDs across all operators and or branches', () => {
      const query: SearchFilter = {
        albumIds: { any: [ID_ALPHA], none: [ID_BETA] },
        or: [{ albumIds: { all: [ID_GAMMA, ID_ALPHA] } }, { city: { eq: 'Oslo' } }],
      };
      expect(collectFilterIds(query, 'albumIds').toSorted()).toEqual([ID_ALPHA, ID_BETA, ID_GAMMA]);
      expect(collectFilterIds({}, 'albumIds')).toEqual([]);
    });

    it('extracts IDs strictly from the requested filter field', () => {
      const query = { albumIds: { any: [ID_ALPHA] }, personIds: { any: [ID_BETA] } };
      expect(collectFilterIds(query, 'personIds')).toEqual([ID_BETA]);
    });

    it('collects petIds across top-level and nested or operators', () => {
      const query: SearchFilter = { petIds: { any: [ID_ALPHA] }, or: [{ petIds: { none: [ID_BETA] } }] };
      expect(collectFilterIds(query, 'petIds').toSorted()).toEqual([ID_ALPHA, ID_BETA]);
      expect(collectFilterIds(query, 'personIds')).toEqual([]);
    });
  });

  describe('requirePetFilterAllowed', () => {
    it('rejects pet filtering when authenticated via a shared link', () => {
      const sharedAuth = AuthFactory.from().sharedLink().build();
      expect(() => requirePetFilterAllowed(sharedAuth, [ID_ALPHA])).toThrow(BadRequestException);
    });

    it('permits shared-link searches when no pet IDs are provided', () => {
      const sharedAuth = AuthFactory.from().sharedLink().build();
      expect(() => requirePetFilterAllowed(sharedAuth, undefined)).not.toThrow();
      expect(() => requirePetFilterAllowed(sharedAuth, [])).not.toThrow();
    });

    it('permits pet filtering for signed-in user sessions', () => {
      expect(() => requirePetFilterAllowed(makeStandardSession(), [ID_ALPHA])).not.toThrow();
    });
  });

  describe('location query predicates', () => {
    describe('filterUsesLocation', () => {
      it('returns true for city, country, or state clauses at root or inside or branches', () => {
        expect(filterUsesLocation({ city: { eq: 'Oslo' } })).toBe(true);
        expect(filterUsesLocation({ or: [{ isFavorite: { eq: true } }, { country: { eq: 'Norway' } }] })).toBe(true);
        expect(filterUsesLocation({ state: { eq: null } })).toBe(true);
      });

      it('returns false when no location clauses appear anywhere in the filter', () => {
        expect(filterUsesLocation({})).toBe(false);
        expect(filterUsesLocation({ isFavorite: { eq: true }, or: [{ make: { eq: 'Canon' } }] })).toBe(false);
      });
    });

    describe('usesLocationFilter', () => {
      it('recognizes both string and explicit null location fields', () => {
        expect(usesLocationFilter({ city: 'Oslo' })).toBe(true);
        expect(usesLocationFilter({ country: null })).toBe(true);
        expect(usesLocationFilter({})).toBe(false);
      });
    });
  });

  describe('album confinement helpers', () => {
    it('requires a positive albumIds operator in isAlbumConfined', () => {
      expect(isAlbumConfined({ albumIds: { any: [ID_ALPHA] } })).toBe(true);
      expect(isAlbumConfined({ albumIds: { all: [ID_ALPHA] } })).toBe(true);
      expect(isAlbumConfined({ albumIds: { none: [ID_ALPHA] } })).toBe(false);
      expect(isAlbumConfined({ city: { eq: 'Oslo' } })).toBe(false);
      expect(isAlbumConfined({})).toBe(false);
    });

    it('recognizes full confinement via top-level albumIds or every or branch', () => {
      expect(isFullyAlbumConfined({ albumIds: { any: [ID_ALPHA] } })).toBe(true);
      expect(isFullyAlbumConfined({ albumIds: { any: [ID_ALPHA] }, or: [{ city: { eq: 'Oslo' } }] })).toBe(true);
      expect(isFullyAlbumConfined({ or: [{ albumIds: { any: [ID_ALPHA] } }, { albumIds: { all: [ID_ALPHA] } }] })).toBe(
        true,
      );
    });

    it('rejects confinement when any branch or empty clause can escape albums', () => {
      expect(isFullyAlbumConfined({})).toBe(false);
      expect(isFullyAlbumConfined({ albumIds: { none: [ID_ALPHA] } })).toBe(false);
      expect(isFullyAlbumConfined({ or: [{ albumIds: { any: [ID_ALPHA] } }, { city: { eq: 'Oslo' } }] })).toBe(false);
      expect(isFullyAlbumConfined({ or: [] })).toBe(false);
    });

    it('treats positive albumSubtreeIds as confined and collects their IDs', () => {
      expect(isAlbumConfined({ albumSubtreeIds: { any: [ID_ALPHA] } })).toBe(true);
      expect(isAlbumConfined({ albumSubtreeIds: { none: [ID_ALPHA] } })).toBe(false);
      expect(collectFilterIds({ albumSubtreeIds: { all: [ID_ALPHA] } }, 'albumSubtreeIds')).toEqual([ID_ALPHA]);
    });
  });

  describe('requireSourceFilterAllowed', () => {
    it('enforces AssetSourceRead permission for source filters including nested or branches', () => {
      const sourceQuery = { or: [{ source: { contains: 'private-project' } }] };

      expect(() => requireSourceFilterAllowed(authStub.user1, sourceQuery)).not.toThrow();
      expect(() =>
        requireSourceFilterAllowed(
          { ...authStub.user1, apiKey: { id: 'key', permissions: [Permission.AssetRead] } },
          sourceQuery,
        ),
      ).toThrow();
      expect(() =>
        requireSourceFilterAllowed(
          { ...authStub.user1, apiKey: { id: 'key', permissions: [Permission.AssetSourceRead] } },
          sourceQuery,
        ),
      ).not.toThrow();
      expect(() =>
        requireSourceFilterAllowed({ ...authStub.user1, sharedLink: authStub.adminSharedLink.sharedLink }, sourceQuery),
      ).toThrow();
    });
  });
});
