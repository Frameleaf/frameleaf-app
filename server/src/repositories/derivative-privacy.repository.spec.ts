import { AssetVisibility } from 'src/enum.js';
import { DerivativePrivacyRepository, LockedSourceRow } from 'src/repositories/derivative-privacy.repository.js';
import { scriptedKysely } from 'test/scripted-kysely.js';

const ME = '00000000-0000-4000-8000-0000000000a1';
const OWNER = '00000000-0000-4000-8000-0000000000a2';
const SOURCE = '00000000-0000-4000-8000-0000000000a3';

const source: LockedSourceRow = {
  externalPath: null,
  assetId: SOURCE,
  ownerId: OWNER,
  lockReason: null,
  sensitive: false,
  deleted: false,
  offline: false,
  checksum: '',
  visibility: AssetVisibility.Timeline,
};

describe(DerivativePrivacyRepository.name, () => {
  describe('lockSharedAccess', () => {
    const reach = (hiddenByRules: boolean) => {
      const { db, queries } = scriptedKysely(({ sql }) => {
        if (sql.includes('FROM album_asset')) {
          return { rows: [{ assetId: SOURCE }] };
        }
        if (sql.includes('owner_rules') && hiddenByRules) {
          return { rows: [{ id: SOURCE }] };
        }
        return { rows: [] };
      });
      return { reached: new DerivativePrivacyRepository(db).lockSharedAccess(db, ME, [source]), queries };
    };

    it('reaches a source shared through an album', async () => {
      await expect(reach(false).reached).resolves.toEqual(new Set([SOURCE]));
    });

    it('drops an album source its owner’s Locked rules hide, as an item share does (FL-446)', async () => {
      const { reached, queries } = reach(true);

      await expect(reached).resolves.toEqual(new Set());
      // the album grant never waits on, or conflicts with, the locks item shares take (the rules are only read)
      expect(queries.some(({ sql }) => sql.includes('LOCK TABLE'))).toBe(false);
      expect(queries.some(({ sql }) => sql.includes('pg_advisory_xact_lock'))).toBe(false);
    });
  });
});
