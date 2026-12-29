import {
  AssetDevelopRevisionKind,
  AssetDevelopRevisionStatus,
  AssetTypeEnum,
  type AssetDevelopRevisionResponseDto,
} from '@frameleaf/sdk';
import { sdkMock } from '$lib/__mocks__/sdk.mock';
import { readEditorContinuity, saveEditorContinuity } from '$lib/frameleaf/editor-continuity';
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

describe('a framed crop on a photo of the other orientation', () => {
  const landscape = { w: 4000, h: 3000 };
  const portrait = { w: 3000, h: 4000 };
  const shape = ({ crop, rotation }: ReturnType<typeof recipe>, { w, h }: typeof landscape) =>
    rotation % 180 === 0 ? (crop.w * w) / (crop.h * h) : (crop.w * h) / (crop.h * w);

  it.each([0, 90])('stays square, as large and off to the same side (turned %i)', (rotation) => {
    const crop = rotation ? { x: 0, y: 0.1, w: 0.5, h: 0.375 } : { x: 0, y: 0.1, w: 0.375, h: 0.5 };
    const square = recipe({ aspect: '1:1', crop, rotation });
    expect(shape(square, landscape)).toBeCloseTo(1, 2);
    const next = syncRecipe(recipe({}), square, ['crop'], { from: landscape, to: portrait });
    expect(shape(next, portrait)).toBeCloseTo(1, 2);
    expect(Math.max(next.crop.w, next.crop.h)).toBeCloseTo(0.5, 2);
    expect(next.crop.x).toBeLessThan(0.1);
  });

  it('is copied as it is when it was drawn free, or the photo has the same size', () => {
    const crop = { x: 0.1, y: 0.2, w: 0.3, h: 0.4 };
    const sizes = { from: landscape, to: portrait };
    expect(syncRecipe(recipe({}), recipe({ aspect: 'Free', crop }), ['crop'], sizes).crop).toEqual(crop);
    const square = recipe({ aspect: '1:1', crop: { x: 0.125, y: 0, w: 0.75, h: 1 } });
    expect(syncRecipe(recipe({}), square, ['crop'], { from: landscape, to: landscape }).crop).toEqual(square.crop);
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

    sdkMock.revertAssetDevelop.mockResolvedValue({ assetId: mine.id, currentRevisionId: 'before', revisions: [] });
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

  describe('Undo', () => {
    const synced = (changes: object = {}) => ({
      id: 'photo',
      revisionId: 'synced',
      revision: 3,
      previousId: 'before',
      shownId: 'before',
      draft: null,
      ...changes,
    });
    const shows = (currentRevisionId: string | null, revisions: AssetDevelopRevisionResponseDto[] = []) => ({
      assetId: 'photo',
      currentRevisionId,
      revisions,
    });

    it('does not count a photo that a later sync still holds, on show or on its way', async () => {
      sdkMock.revertAssetDevelop.mockResolvedValueOnce(shows('later', [version({ id: 'later', revision: 4 })]));
      expect(await undoSync([synced()])).toBe(0);
      sdkMock.revertAssetDevelop.mockResolvedValueOnce(
        shows('before', [version({ id: 'later', revision: 4, status: AssetDevelopRevisionStatus.Queued })]),
      );
      expect(await undoSync([synced()])).toBe(0);
    });

    it('shows what was on show when the version under it was stopped', async () => {
      sdkMock.revertAssetDevelop
        .mockRejectedValueOnce(Object.assign(new Error('not rendered'), { status: 400 }))
        .mockResolvedValueOnce(shows('shown'));
      expect(await undoSync([synced({ previousId: 'stopped', shownId: 'shown' })])).toBe(1);
      expect(sdkMock.revertAssetDevelop).toHaveBeenLastCalledWith({
        id: 'photo',
        assetDevelopRevertDto: { revisionId: 'shown', onlyIfCurrent: ['synced'] },
      });
    });

    it('puts unsaved edits back unless there are newer ones', async () => {
      const left = (tool: string) => ({
        version: 1 as const,
        assetId: 'photo',
        kind: 'photo' as const,
        draft: {} as never,
        base: 'b',
        tool,
        playhead: { num: 0, den: 1 },
        savedAt: Date.now(),
      });
      sdkMock.revertAssetDevelop.mockResolvedValue(shows('before'));
      await undoSync([synced({ draft: left('older') })]);
      expect(readEditorContinuity('photo')?.tool).toBe('older');
      saveEditorContinuity(left('newer'));
      await undoSync([synced({ draft: left('older') })]);
      expect(readEditorContinuity('photo')?.tool).toBe('newer');
    });
  });
});
