import { sql } from 'kysely';
import type { HiddenContentQueryOptions } from 'src/utils/hidden-content.js';
import {
  hiddenAssetIdExists,
  hiddenContentOrOthersRules,
  hiddenFromSession,
  searchAssetBuilder,
  withHiddenContentFilter,
} from 'src/utils/database.js';
import { scriptedKysely } from 'test/scripted-kysely.js';

/**
 * FL-446 (owner decision, October 17, 2026: "hidden items are only shared with partner sharing,
 * they're never shared any other way"): the predicate that withholds an item matching its owner's
 * Locked rules from everyone but that owner, and where it is applied.
 */
const viewerId = '00000000-0000-4000-8000-000000000001';
const albumId = '00000000-0000-4000-8000-0000000000a1';

const withScripted = async (run: (db: ReturnType<typeof scriptedKysely>['db']) => void) => {
  const { db } = scriptedKysely();
  try {
    run(db);
  } finally {
    await db.destroy();
  }
};

describe('owner Locked rules (FL-446)', () => {
  it('adds nothing to a read that does not ask for it', async () => {
    await withScripted((db) => {
      const query = db
        .selectFrom('asset')
        .select('asset.id')
        .$call((qb) => withHiddenContentFilter(qb, { excludeNsfw: true }))
        .compile();
      expect(query.sql).not.toContain('owner_rules');
    });
    expect(hiddenContentOrOthersRules({})).toBeUndefined();
    expect(hiddenAssetIdExists(sql.ref('album.albumThumbnailAssetId'), {})).toBeUndefined();
  });

  it("reads every kind of rule from the asset owner's stored preferences, sparing the viewer's own media", async () => {
    await withScripted((db) => {
      const query = db
        .selectFrom('asset')
        .select('asset.id')
        .$call((qb) => withHiddenContentFilter(qb, { othersRulesViewerId: viewerId }))
        .compile();
      expect(query.sql).toContain('from user_metadata as owner_rules');
      expect(query.sql).toContain(`owner_rules."userId" = "asset"."ownerId"`);
      expect(query.sql).toContain(`owner_rules.key = 'preferences'`);
      for (const key of ['tagIds', 'personIds', 'petIds']) {
        expect(query.sql).toContain(`'$.privacy.suppression.${key}[*]'`);
      }
      // a rejected pet observation or another owner's pet never matches
      expect(query.sql).toContain(`pet_observation.state = 'confirmed'`);
      expect(query.sql).toContain(`pet."ownerId" = "asset"."ownerId"`);
      expect(query.sql).toContain(`not ("asset"."ownerId" != $1::uuid and (exists (`);
      expect(query.parameters).toEqual([viewerId]);
    });
  });

  it('hides a video where a Locked or hidden person is only seen by reading the video (FL-1022)', async () => {
    const personId = '00000000-0000-4000-8000-0000000000b1';
    await withScripted((db) => {
      const others = db
        .selectFrom('asset')
        .select('asset.id')
        .$call((qb) => withHiddenContentFilter(qb, { othersRulesViewerId: viewerId }))
        .compile();
      expect(others.sql).toContain(`video_face."personGroupId" = any(array(select (jsonb_path_query(owner_rules.value`);
      expect(others.sql).toContain(`video_face."assetId" = "asset"."id"`);

      const own = db
        .selectFrom('asset')
        .select('asset.id')
        .$call((qb) =>
          withHiddenContentFilter(qb, {
            hiddenContent: {
              userId: viewerId,
              includeNsfw: false,
              tagIds: [],
              personIds: [personId],
              petIds: [],
              scope: 'owned',
            },
          }),
        )
        .compile();
      expect(own.sql).toContain('from video_face');
      expect(own.sql).toContain(`video_face."assetId" = "asset"."id"`);
    });
  });

  it("hides a Studio export whose source, at any depth, matches the source owner's rules (FL-447)", async () => {
    await withScripted((db) => {
      const query = db
        .selectFrom('asset')
        .select('asset.id')
        .$call((qb) => withHiddenContentFilter(qb, { othersRulesViewerId: viewerId }))
        .compile();
      // the export's provenance, walked at read time through exports of exports
      expect(query.sql).toContain('with recursive owner_rules_lineage ("assetId") as (');
      expect(query.sql).toContain(`owner_rules_export."resultAssetId" = "asset"."id"`);
      expect(query.sql).toContain(`owner_rules_export."resultAssetId" = owner_rules_lineage."assetId"`);
      expect(query.sql).toContain(`owner_rules_export.state = 'published'`);
      // judged by each source's own owner's rules, not the export owner's
      expect(query.sql).toContain(`owner_rules."userId" = "owner_rules_lineage_asset"."ownerId"`);
      expect(query.sql).toContain(`tag_asset."assetId" = "owner_rules_lineage_asset"."id"`);
      expect(query.sql).toContain(`pet."ownerId" = "owner_rules_lineage_asset"."ownerId"`);
      expect(query.parameters).toEqual([viewerId]);
    });
  });

  it('spares nobody when every member sees the read alike (a shared space, a link)', async () => {
    await withScripted((db) => {
      const query = db
        .selectFrom('asset')
        .select('asset.id')
        .$call((qb) => withHiddenContentFilter(qb, { othersRulesViewerId: null }))
        .compile();
      expect(query.sql).toContain('owner_rules');
      expect(query.sql).not.toContain('!=');
      expect(query.parameters).toEqual([]);
    });
  });

  it("keeps the session's own filter alongside the owner rules", async () => {
    await withScripted((db) => {
      const options: HiddenContentQueryOptions = { excludeNsfw: true, othersRulesViewerId: viewerId };
      const query = db
        .selectFrom('asset')
        .select('asset.id')
        .$call((qb) => withHiddenContentFilter(qb, options))
        .compile();
      expect(query.sql).toContain('owner_rules');
      expect(query.sql).toContain('"asset"."is_nsfw" is true');

      const hidden = db.selectFrom('asset').select('asset.id').where(hiddenFromSession(options)).compile();
      expect(hidden.sql).toContain('owner_rules');
      expect(hidden.sql).toContain('"asset"."is_nsfw" is true');
    });
  });

  it('confines an album search by the owner rules, and leaves a library search alone', async () => {
    await withScripted((db) => {
      const confined = searchAssetBuilder(
        db,
        { filter: { albumIds: { any: [albumId] } } },
        {
          userIds: [viewerId],
          lockedOwnerId: viewerId,
          viewingUserId: viewerId,
        },
      )
        .select('asset.id')
        .compile();
      expect(confined.sql).toContain('owner_rules');
      expect(confined.parameters).toContain(viewerId);

      const library = searchAssetBuilder(
        db,
        { filter: {} },
        {
          userIds: [viewerId],
          lockedOwnerId: viewerId,
          viewingUserId: viewerId,
        },
      )
        .select('asset.id')
        .compile();
      expect(library.sql).not.toContain('owner_rules');
    });
  });

  it('flattens withoutHiddenContent predicates via De Morgan so PostgreSQL can plan anti-joins', async () => {
    await withScripted((db) => {
      const query = db
        .selectFrom('asset')
        .select('asset.id')
        .$call((qb) =>
          withHiddenContentFilter(qb, {
            hiddenContent: {
              userId: viewerId,
              includeNsfw: true,
              tagIds: ['00000000-0000-4000-8000-000000000010'],
              personIds: ['00000000-0000-4000-8000-000000000020'],
              petIds: [],
              scope: 'visible',
            },
          }),
        )
        .compile();
      expect(query.sql).toContain('not ("asset"."is_nsfw" is true)');
      expect(query.sql).toContain('and not (exists (');
      expect(query.sql).not.toContain(' or ');
      expect(query.sql).not.toContain('nsfw_asset');
    });
  });
});
