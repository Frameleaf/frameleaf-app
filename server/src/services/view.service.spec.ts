import { mapAsset as toAssetDto } from 'src/dtos/asset-response.dto.js';
import { ViewService as Subject } from 'src/services/view.service.js';
import { emptyHiddenContentFilter } from 'src/utils/hidden-content.js';
import { AssetFactory as Assets } from 'test/factories/asset.factory.js';
import { authStub as authFixtures } from 'test/fixtures/auth.stub.js';
import { getForAsset as toAssetRecord } from 'test/mappers.js';
import { ServiceMocks, newTestService } from 'test/utils.js';

type ViewCtx = () => { service: Subject; deps: ServiceMocks };
type SpecEntry = [string, () => unknown];
describe('ViewService', registerViewServiceSpecs);
function registerViewServiceSpecs() {
  let service: Subject;
  let deps: ServiceMocks;
  const initHarness = () => {
    const harness = newTestService(Subject);
    service = harness.sut;
    deps = harness.mocks;
  };
  beforeEach(initHarness);
  const ctx: ViewCtx = () => ({ service, deps });
  registerSpecGroup('distinct original paths', buildDistinctPathCases(ctx));
  registerSpecGroup('folder summaries', buildFolderSummaryCases(ctx));
  registerSpecGroup('assets by original path', buildAssetsByPathCases(ctx));
}
function registerSpecGroup(title: string, entries: SpecEntry[]) {
  describe(title, registerEntries);
  function registerEntries() {
    for (const [label, fn] of entries) {
      it(label, fn);
    }
  }
}
function buildDistinctPathCases(ctx: ViewCtx): SpecEntry[] {
  return [
    [
      'constructs the service instance',
      () => {
        expect(ctx().service).toBeDefined();
      },
    ],
    [
      'fetches distinct original paths for the signed-in user',
      async () => {
        const { service, deps } = ctx();
        const expectedPaths = ['/photos/a', '/photos/b', '/photos/c'];
        deps.view.getUniqueOriginalPaths.mockResolvedValue(expectedPaths);
        const paths = await service.getUniqueOriginalPaths(authFixtures.admin);
        expect(paths).toEqual(expectedPaths);
        expect(deps.view.getUniqueOriginalPaths).toHaveBeenCalledWith(authFixtures.admin.user.id, {});
      },
    ],
    [
      'forwards hidden-content filters for locked sessions (FL-46)',
      async () => {
        const { service, deps } = ctx();
        deps.view.getUniqueOriginalPaths.mockResolvedValue([]);
        const hiddenFilter = {
          userId: authFixtures.admin.user.id,
          includeNsfw: true,
          tagIds: [],
          personIds: [],
          petIds: [],
          scope: 'owned' as const,
        };
        await service.getUniqueOriginalPaths({ ...authFixtures.admin, hiddenContent: hiddenFilter });
        expect(deps.view.getUniqueOriginalPaths).toHaveBeenCalledWith(authFixtures.admin.user.id, {
          hiddenContent: hiddenFilter,
        });
      },
    ],
  ];
}
function buildFolderSummaryCases(ctx: ViewCtx): SpecEntry[] {
  return [
    [
      'maps direct counts, sizes, ordered covers, and ISO date ranges per folder (FL-46)',
      async () => {
        const { service, deps } = ctx();
        deps.view.getFolderSummary.mockResolvedValue([
          {
            path: '/photos',
            count: 2,
            size: 2048,
            coverAssetIds: ['asset-2', 'asset-1'],
            startDate: new Date('2024-06-01'),
            endDate: new Date('2026-03-09'),
            datesToCheck: 0,
          },
          {
            path: '/photos/2026',
            count: 1,
            size: 512,
            coverAssetIds: ['asset-3'],
            startDate: new Date('2026-03-09'),
            endDate: new Date('2026-03-09'),
            datesToCheck: 0,
          },
        ]);
        const summary = await service.getFolderSummary(authFixtures.admin);
        expect(summary).toEqual([
          {
            path: '/photos',
            count: 2,
            size: 2048,
            coverAssetIds: ['asset-2', 'asset-1'],
            startDate: '2024-06-01T00:00:00.000Z',
            endDate: '2026-03-09T00:00:00.000Z',
            datesToCheck: 0,
          },
          {
            path: '/photos/2026',
            count: 1,
            size: 512,
            coverAssetIds: ['asset-3'],
            startDate: '2026-03-09T00:00:00.000Z',
            endDate: '2026-03-09T00:00:00.000Z',
            datesToCheck: 0,
          },
        ]);
        expect(deps.view.getFolderSummary).toHaveBeenCalledWith(authFixtures.admin.user.id, {});
      },
    ],
    [
      'passes excludeNsfw when the user hides NSFW items',
      async () => {
        const { service, deps } = ctx();
        deps.view.getFolderSummary.mockResolvedValue([]);
        await service.getFolderSummary({ ...authFixtures.admin, hideNsfwAssets: true });
        expect(deps.view.getFolderSummary).toHaveBeenCalledWith(authFixtures.admin.user.id, { excludeNsfw: true });
      },
    ],
  ];
}
function buildAssetsByPathCases(ctx: ViewCtx): SpecEntry[] {
  return [
    [
      'maps assets returned for an original directory path',
      async () => {
        const { service, deps } = ctx();
        const folderPath = '/asset';
        const first = Assets.create({ originalPath: '/asset/first.jpg' });
        const second = Assets.create({ originalPath: '/asset/second.jpg' });
        const rawAssets = [first, second];
        const expectedDtos = rawAssets.map((item) => toAssetDto(toAssetRecord(item), { auth: authFixtures.admin }));
        deps.view.getAssetsByOriginalPath.mockResolvedValue(rawAssets as never);
        const response = await service.getAssetsByOriginalPath(authFixtures.admin, folderPath);
        expect(response).toEqual(expectedDtos);
        expect(deps.view.getAssetsByOriginalPath).toHaveBeenCalledWith(
          authFixtures.admin.user.id,
          folderPath,
          {},
          undefined,
        );
        await expect(deps.view.getAssetsByOriginalPath(authFixtures.admin.user.id, folderPath)).resolves.toEqual(
          rawAssets,
        );
      },
    ],
    [
      'says which photos the Locked rules hide, so a folder offers no link to them (FL-2513)',
      async () => {
        const { service, deps } = ctx();
        const { user } = authFixtures.admin;
        const [hidden, plain] = [Assets.create({ ownerId: user.id }), Assets.create({ ownerId: user.id })];
        deps.view.getAssetsByOriginalPath.mockResolvedValue([hidden, plain] as never);
        deps.asset.getHiddenContentAssetIds.mockResolvedValue(new Set([hidden.id]));
        const unlocked = {
          ...authFixtures.admin,
          session: { id: 'session', hasElevatedPermission: true } as never,
          suppressedContent: { ...emptyHiddenContentFilter(user.id), personIds: ['person'] },
        };
        const items = await service.getAssetsByOriginalPath(unlocked, '/asset');
        expect(items.map(({ hiddenByRules }) => hiddenByRules)).toEqual([true, undefined]);
      },
    ],
    [
      'forwards cursor pagination parameters when requesting a page (FL-1795)',
      async () => {
        const { service, deps } = ctx();
        const cursorId = Assets.create().id;
        deps.view.getAssetsByOriginalPath.mockResolvedValue([]);
        await service.getAssetsByOriginalPath(authFixtures.admin, '/asset', { take: 500 });
        expect(deps.view.getAssetsByOriginalPath).toHaveBeenLastCalledWith(
          authFixtures.admin.user.id,
          '/asset',
          {},
          { take: 500, after: undefined },
        );
        await service.getAssetsByOriginalPath(authFixtures.admin, '/asset', { take: 500, after: cursorId });
        expect(deps.view.getAssetsByOriginalPath).toHaveBeenLastCalledWith(
          authFixtures.admin.user.id,
          '/asset',
          {},
          { take: 500, after: cursorId },
        );
      },
    ],
  ];
}
