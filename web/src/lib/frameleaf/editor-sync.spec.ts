import {
  AssetDevelopRevisionKind,
  AssetDevelopRevisionStatus,
  AssetTypeEnum,
  type AssetDevelopRevisionResponseDto,
} from '@frameleaf/sdk';
import { sdkMock } from '$lib/__mocks__/sdk.mock';
import { colourOf, withColour } from '$lib/frameleaf/photo-colour';
import { authManager } from '$lib/managers/auth-manager.svelte';
import { assetFactory } from '@test-data/factories/asset-factory';
import { userAdminFactory } from '@test-data/factories/user-factory';
import { initialRecipe, normalizeRecipe } from './editor-draft';
import { syncEdits, syncRecipe, undoSync } from './editor-sync';

const curve = [
  { x: 0, y: 0.1 },
  { x: 1, y: 1 },
];
const recipe = (changes: object) => normalizeRecipe({ ...initialRecipe(), ...changes }, false);
const from = recipe({ exposure: 1, saturation: 30, grain: 10, rotation: 90, ...withColour(undefined, { curve }) });

const version = (changes: Partial<AssetDevelopRevisionResponseDto>) =>
  ({
    id: 'before',
    revision: 1,
    kind: AssetDevelopRevisionKind.Recipe,
    status: AssetDevelopRevisionStatus.Rendered,
    recipe: { version: 1, contrast: 20 },
    ...changes,
  }) as AssetDevelopRevisionResponseDto;

describe('syncRecipe', () => {
  it('copies the chosen parts and keeps the rest of the other photo', () => {
    const next = syncRecipe(recipe({ exposure: -1, saturation: 5, straighten: 3 }), from, ['light']);
    expect(next).toMatchObject({ exposure: 1, saturation: 5, grain: 0, rotation: 0, straighten: 3 });
    expect(colourOf(next).curve).toEqual(curve);

    const other = syncRecipe(recipe({ exposure: -1 }), from, ['color', 'detail', 'crop']);
    expect(other).toMatchObject({ exposure: -1, saturation: 30, grain: 10, rotation: 90 });
    expect(colourOf(other).curve).toBeUndefined();
  });
});

describe('syncEdits', () => {
  const me = userAdminFactory.build();
  const photo = (changes: object = {}) =>
    assetFactory.build({
      type: AssetTypeEnum.Image,
      originalFileName: 'IMG_1.jpg',
      ownerId: me.id,
      isTrashed: false,
      ...changes,
    });
  const answer = (asset: ReturnType<typeof photo>, revisions: AssetDevelopRevisionResponseDto[] = []) => {
    sdkMock.getAssetInfo.mockResolvedValueOnce(asset);
    sdkMock.getAssetDevelop.mockResolvedValueOnce({
      assetId: asset.id,
      currentRevisionId: revisions[0]?.id ?? null,
      revisions,
    });
  };

  beforeEach(() => {
    vi.resetAllMocks();
    sessionStorage.clear();
    authManager.setUser(me);
    sdkMock.isHttpError.mockImplementation((error) => typeof (error as { status?: unknown }).status === 'number');
    sdkMock.saveAssetDevelop.mockResolvedValue(version({ id: 'synced', revision: 2 }));
  });

  it('makes a new version from the one on show, and Undo shows that one again', async () => {
    const mine = photo();
    answer(mine, [version({})]);
    const { changed, skipped, failed } = await syncEdits([mine.id], from, ['light']);
    expect(sdkMock.saveAssetDevelop.mock.calls[0][0]).toMatchObject({
      id: mine.id,
      assetDevelopSaveDto: {
        recipe: { exposure: 1, contrast: 0 },
        sourceRevisionId: 'before',
        expectedCurrentRevisionId: 'before',
      },
    });
    expect({ skipped, failed }).toEqual({ skipped: 0, failed: [] });

    expect(await undoSync(changed)).toBe(1);
    expect(sdkMock.revertAssetDevelop).toHaveBeenCalledWith({
      id: mine.id,
      assetDevelopRevertDto: { revisionId: 'before', onlyIfCurrent: ['synced'] },
    });
  });

  it.each([
    ['a photo of someone else', () => answer(photo({ ownerId: 'someone' }))],
    ['a video', () => answer(photo({ type: AssetTypeEnum.Video }))],
    ['a RAW file', () => answer(photo({ originalFileName: 'IMG_1.CR3' }))],
    ['a photo in Trash', () => answer(photo({ isTrashed: true }))],
    ['a version made elsewhere', () => answer(photo(), [version({ kind: AssetDevelopRevisionKind.External })])],
    [
      'a photo that already has these edits',
      () => answer(photo(), [version({ recipe: { version: 1, exposure: 1 } as never })]),
    ],
    [
      'a photo closed in Locked',
      () => sdkMock.getAssetInfo.mockRejectedValueOnce(Object.assign(new Error('locked'), { status: 400 })),
    ],
  ])('leaves %s as it is and counts it', async (_, arrange) => {
    arrange();
    const plain = recipe({ exposure: 1 });
    expect(await syncEdits(['one'], plain, ['light'])).toEqual({ changed: [], skipped: 1, failed: [] });
    expect(sdkMock.saveAssetDevelop).not.toHaveBeenCalled();
  });

  it('names the photos that can be tried again, and goes on with the others', async () => {
    sdkMock.getAssetInfo.mockRejectedValueOnce(new TypeError('offline'));
    const mine = photo();
    answer(mine);
    const { changed, failed } = await syncEdits(['lost', mine.id], from, ['light']);
    expect(failed).toEqual(['lost']);
    expect(changed.map(({ id }) => id)).toEqual([mine.id]);
  });
});
