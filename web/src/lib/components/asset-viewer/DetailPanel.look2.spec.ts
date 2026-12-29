import {
  AssetTypeEnum,
  LookDesign,
  LookView,
  type AssetResponseDto,
  type LookResponse,
  type ServerFeaturesDto,
} from '@frameleaf/sdk';
import { cleanup, render, screen, waitFor } from '@testing-library/svelte';
import { init, register, waitLocale } from 'svelte-i18n';
import type { Mock } from 'vitest';
import { sdkMock } from '$lib/__mocks__/sdk.mock';
import { assetViewerManager } from '$lib/managers/asset-viewer-manager.svelte';
import { authManager } from '$lib/managers/auth-manager.svelte';
import { featureFlagsManager } from '$lib/managers/feature-flags-manager.svelte';
import { faceManager } from '$lib/stores/face.svelte';
import { assetFactory } from '@test-data/factories/asset-factory';
import { preferencesFactory } from '@test-data/factories/preferences-factory';
import { userAdminFactory } from '@test-data/factories/user-factory';
import DetailPanel from './DetailPanel.svelte';

vi.mock('$lib/components/shared-components/map/Map.svelte', async () => ({
  default: (await import('@test-data/components/MockText.svelte')).default,
}));

/**
 * FL-2490: Info shows the same facts in the classic look and in both 2.0 views. Every section is the real one, and
 * every piece of text the classic panel shows has to be somewhere in the 2.0 panel, folds included.
 */
describe('Info in Frameleaf 2.0', () => {
  const owner = userAdminFactory.build({ id: 'owner', isAdmin: false });
  const exif = {
    make: 'Canon',
    model: 'EOS R5',
    lensModel: 'RF24-105mm F4 L IS USM',
    fNumber: 4,
    exposureTime: '1/250',
    iso: 200,
    focalLength: 35,
    latitude: 51.05,
    longitude: -114.07,
    city: 'Calgary',
    state: 'Alberta',
    country: 'Canada',
    description: 'By the river',
    dateTimeOriginal: '2026-08-16T13:14:00.000Z',
    timeZone: 'America/Edmonton',
    fileSizeInByte: 12_400_000,
    exifImageWidth: 8192,
    exifImageHeight: 5464,
    rating: 4,
    title: 'Morning walk',
    artist: 'Ada Lovelace',
    copyright: '© Ada',
    projectionType: null,
  };
  const build = (extra: Partial<AssetResponseDto> = {}) =>
    assetFactory.build({
      id: 'asset-1',
      ownerId: 'owner',
      type: AssetTypeEnum.Image,
      originalFileName: 'IMG_0001.JPG',
      localDateTime: '2026-08-16T07:14:00.000Z',
      hasMetadata: true,
      isTrashed: false,
      isOffline: false,
      livePhotoVideoId: null,
      tags: [{ id: 'tag-1', name: 'Walks', value: 'Walks' }] as never,
      exifInfo: exif,
      ...extra,
    });
  const items: [string, AssetResponseDto][] = [
    ['a photo', build()],
    [
      'a RAW file',
      build({
        originalFileName: 'IMG_0001.CR3',
        originalMimeType: 'image/x-canon-cr3',
        exifInfo: { ...exif, iso: 6400 },
      }),
    ],
    [
      'a video',
      build({
        type: AssetTypeEnum.Video,
        originalFileName: 'MOV_0001.MOV',
        duration: 93_000,
        exifInfo: { ...exif, fps: 29.97, lensModel: null },
      }),
    ],
    ['a Live Photo', build({ originalFileName: 'IMG_0002.HEIC', livePhotoVideoId: 'motion-1' })],
    [
      'somebody else’s photo',
      build({ ownerId: 'someone-else', owner: { id: 'someone-else', name: 'Grace' } as never }),
    ],
  ];

  const wear = (design: LookDesign, view: LookView) =>
    authManager.setPreferences({
      ...preferencesFactory.build(),
      ratings: { enabled: true },
      tags: { enabled: true, sidebarWeb: true },
      look: { design, view, used: [] } as unknown as LookResponse,
    });

  /** Every piece of text in the panel, once its sections have loaded. */
  const facts = async (asset: AssetResponseDto) => {
    render(DetailPanel, { asset });
    await waitFor(() => expect(document.querySelector('.fl-info')).toHaveTextContent('Summer by the River'));
    await new Promise((resolve) => setTimeout(resolve, 50));
    const panel = document.querySelector('.fl-info')!;
    const walker = document.createTreeWalker(panel, NodeFilter.SHOW_TEXT);
    const found = new Set<string>();
    while (walker.nextNode()) {
      const text = walker.currentNode.textContent!.replaceAll(/\s+/g, ' ').trim().toLowerCase();
      if (text && !walker.currentNode.parentElement!.closest('style, [hidden]')) {
        found.add(text);
      }
    }
    for (const field of panel.querySelectorAll('textarea')) {
      found.add(`field: ${field.value}`);
    }
    return found;
  };

  beforeAll(async () => {
    await init({ fallbackLocale: 'en-US' });
    register('en-US', () => import('$i18n/en.json'));
    await waitLocale('en-US');
  });

  beforeEach(() => {
    vi.resetAllMocks();
    // Whatever a section reads that is not given below has not answered yet.
    for (const call of Object.values(sdkMock) as unknown[]) {
      if (vi.isMockFunction(call)) {
        (call as Mock).mockReturnValue(new Promise(() => {}));
      }
    }
    sdkMock.getBaseUrl.mockReturnValue('/api');
    sdkMock.getAssetImageEnrichment.mockResolvedValue({
      assetId: 'asset-1',
      description: { status: 'missing', appliedDescription: false, appliedTags: false },
      nsfwDetection: { status: 'success', effectiveIsNsfw: false, isNsfw: false, score: 0.1, appliedTags: false },
    } as never);
    sdkMock.getAssetClassifications.mockResolvedValue([
      { ruleId: 'rule-1', albumId: 'smart-1', albumName: 'Best Walks', tag: { name: 'Trails' }, archived: false },
    ] as never);
    localStorage.clear();
    authManager.setUser(owner);
    vi.spyOn(featureFlagsManager, 'value', 'get').mockReturnValue({ map: true } as ServerFeaturesDto);
    sdkMock.getAllAlbums.mockResolvedValue([
      { id: 'album-1', albumName: 'Summer by the River', albumUsers: [], assetCount: 3 },
    ] as never);
    sdkMock.getAllPets.mockResolvedValue([{ id: 'pet-1', name: 'Biscuit' }] as never);
    sdkMock.getAssetPetObservations.mockResolvedValue([]);
    vi.spyOn(faceManager, 'people', 'get').mockReturnValue([
      { id: 'person-1', name: 'Jamie', isHidden: false },
    ] as never);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    authManager.reset();
    assetViewerManager.focusRequest = null;
  });

  // The words 2.0 changes on purpose: two headings became one, and a menu of pets replaces two empty notes.
  const reworded = new Set(['people', 'pets', 'appears in', 'no pets marked in this photo.']);

  it.each(items)('shows everything the classic panel shows for %s', async (_, asset) => {
    wear(LookDesign.Classic, LookView.Everyday);
    const classic = await facts(asset);
    for (const fact of ['jamie', 'morning walk', 'walks', 'calgary, alberta, canada']) {
      expect(classic).toContain(fact);
    }
    expect(classic.has('field: By the river') || classic.has('by the river')).toBe(true);
    expect(classic).toContain(asset.originalFileName.toLowerCase());
    for (const view of [LookView.Everyday, LookView.Advanced]) {
      cleanup();
      wear(LookDesign.V2, view);
      const shown = await facts(asset);
      expect([...classic].filter((text) => !shown.has(text) && !reworded.has(text))).toEqual([]);
      expect(shown.has('people and pets')).toBe(true);
    }
  });

  const sections = () =>
    [...document.querySelectorAll('.fl-info > section, .fl-info > details')].map((node) =>
      node.querySelector('h2, h3, summary')?.textContent?.trim(),
    );

  it('starts Everyday with the description and folds the technical details, with one People and Pets section', async () => {
    wear(LookDesign.V2, LookView.Everyday);
    await facts(items[0][1]);
    expect(sections().slice(0, 7)).toEqual([
      'Captured',
      'Description',
      'People and Pets',
      'Albums',
      'Smart albums',
      'Title, Rating and Tags',
      'File and Camera',
    ]);
    expect([...document.querySelectorAll<HTMLDetailsElement>('details[data-fold]')].some((fold) => fold.open)).toBe(
      false,
    );
  });

  it('has the button to write the description again in its heading, and in classic under the field', async () => {
    const asset = { ...items[0][1], exifInfo: { ...items[0][1].exifInfo, description: '' } } as AssetResponseDto;
    const inHeading = () =>
      !!screen.getByRole('button', { name: 'Rewrite description with AI' }).closest('.fl-info-heading-row');
    wear(LookDesign.V2, LookView.Everyday);
    await facts(asset);
    expect(inHeading()).toBe(true);
    expect(screen.queryByTestId('frameleaf-enrichment-description')).toBeNull();
    cleanup();
    wear(LookDesign.Classic, LookView.Everyday);
    await facts(asset);
    expect(inHeading()).toBe(false);
  });

  it('names the community before the city in 2.0 only', async () => {
    const photo = items[0][1];
    const asset = { ...photo, exifInfo: { ...photo.exifInfo, community: 'Bowness' } } as AssetResponseDto;
    wear(LookDesign.V2, LookView.Everyday);
    expect(await facts(asset)).toContain('bowness, calgary, alberta, canada');
    cleanup();
    wear(LookDesign.Classic, LookView.Everyday);
    expect(await facts(asset)).toContain('calgary, alberta, canada');
  });

  it('keeps the rating, tags and title open in Advanced', async () => {
    wear(LookDesign.V2, LookView.Advanced);
    await facts(items[0][1]);
    expect(sections().slice(0, 8)).toEqual([
      'Captured',
      'Rating',
      'People and Pets',
      'Albums',
      'Smart albums',
      'Tags',
      'Title',
      'Description',
    ]);
  });

  it('opens the fold with the tags when the tag key asks for them', async () => {
    wear(LookDesign.V2, LookView.Everyday);
    assetViewerManager.focusRequest = 'tags';
    await facts(items[0][1]);
    expect(document.querySelector<HTMLDetailsElement>('details[data-fold="keywords"]')!.open).toBe(true);
  });

  it('reads where a photo came from only once Source is opened, and never for somebody else’s photo', async () => {
    wear(LookDesign.V2, LookView.Everyday);
    sdkMock.getAssetSources.mockResolvedValue([]);
    await facts(items[0][1]);
    expect(sdkMock.getAssetSources).not.toHaveBeenCalled();
    const fold = document.querySelector<HTMLDetailsElement>('details[data-fold="source"]')!;
    fold.open = true;
    fold.dispatchEvent(new Event('toggle'));
    await waitFor(() => expect(sdkMock.getAssetSources).toHaveBeenCalledOnce());
    cleanup();
    localStorage.clear();
    await facts(items[4][1]);
    expect(document.querySelector('details[data-fold="source"]')).toBeNull();
  });

  it('offers nothing to add on somebody else’s photo', async () => {
    wear(LookDesign.V2, LookView.Everyday);
    await facts(items[4][1]);
    const section = document.querySelector('[data-testid="viewer-pets"]')!;
    expect(section).toHaveTextContent('Jamie');
    expect(section.querySelector('button[aria-haspopup]')).toBeNull();
    expect(sdkMock.getAllPets).not.toHaveBeenCalled();
  });
});
