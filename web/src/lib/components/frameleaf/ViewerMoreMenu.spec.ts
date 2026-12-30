import { AlbumUserRole, AssetTypeEnum, AssetVisibility, DynamicRange } from '@frameleaf/sdk';
import { modalManager, toastManager } from '@frameleaf/ui';
import '@testing-library/jest-dom';
import { fireEvent, render, screen, waitFor } from '@testing-library/svelte';
import { sdkMock } from '$lib/__mocks__/sdk.mock';
import { sessionAccess } from '$lib/frameleaf/session-access.svelte';
import { authManager } from '$lib/managers/auth-manager.svelte';
import { setSharedLink } from '$lib/utils';
import { downloadAssetFile } from '$lib/utils/asset-utils';
import { deferredPromise } from '@test-data/deferred';
import { albumFactory } from '@test-data/factories/album-factory';
import { assetFactory } from '@test-data/factories/asset-factory';
import { personFactory } from '@test-data/factories/person-factory';
import { preferencesFactory } from '@test-data/factories/preferences-factory';
import { sharedLinkFactory } from '@test-data/factories/shared-link-factory';
import { userAdminFactory } from '@test-data/factories/user-factory';
import ViewerMoreMenu from './ViewerMoreMenu.svelte';

const features = vi.hoisted(() => ({
  value: {
    smartSearch: false,
    prints: true,
    imageCapabilities: { export: ['sdr-jpeg', 'hdr-jpeg', 'hdr-heic'] },
  },
}));
vi.mock('$lib/managers/feature-flags-manager.svelte', () => ({ featureFlagsManager: features }));

const prints = vi.hoisted(() => ({ orderPrints: vi.fn() }));
vi.mock('$lib/frameleaf/prints/entry', () => prints);

vi.mock('$lib/utils/asset-utils', async (original) => ({
  ...(await original<typeof import('$lib/utils/asset-utils')>()),
  downloadAssetFile: vi.fn(),
}));

beforeEach(() => {
  authManager.reset();
  authManager.setPreferences(preferencesFactory.build());
  authManager.setUser(userAdminFactory.build({ id: 'owner' }));
  setSharedLink(undefined);
  sdkMock.getAllAlbums.mockResolvedValue([]);
});
afterEach(() => {
  authManager.reset();
  vi.clearAllMocks();
});

/** FL-1811: opens (or closes) one of the menu's sections by the key of its row. */
const toggleSection = (key: string) => fireEvent.click(screen.getByRole('menuitem', { name: key }));
const SHARE = 'frameleaf_viewer_section_share';
const VIEWER = 'frameleaf_viewer_group_viewer';

it('exports an unedited Live Photo as a separate still through the download manager', async () => {
  const asset = assetFactory.build({
    ownerId: 'owner',
    originalFileName: 'IMG.HEIC',
    type: AssetTypeEnum.Image,
    isEdited: false,
    livePhotoVideoId: 'motion',
  });
  render(ViewerMoreMenu, { asset, preAction: vi.fn(), onAction: vi.fn() });
  await toggleSection(SHARE);
  await fireEvent.click(screen.getByText('frameleaf_editor_export_sdr_jpeg'));
  expect(downloadAssetFile).toHaveBeenCalledWith({
    id: asset.id,
    filename: 'IMG.jpg',
    edited: false,
    format: 'sdr-jpeg',
  });
  expect(asset.livePhotoVideoId).toBe('motion');
});

it('explains that only a preview is left instead of exporting a still of a missing original (FL-1338)', async () => {
  const asset = assetFactory.build({
    ownerId: 'owner',
    originalFileName: 'IMG.HEIC',
    type: AssetTypeEnum.Image,
    isEdited: false,
    fileProblem: { findingId: 'finding-1', missing: true },
  });
  const show = vi.spyOn(toastManager, 'show').mockImplementation(() => ({ id: 't', close: () => {} }) as never);
  try {
    render(ViewerMoreMenu, { asset, preAction: vi.fn(), onAction: vi.fn() });
    await toggleSection(SHARE);
    await fireEvent.click(screen.getByText('frameleaf_editor_export_sdr_jpeg'));
    expect(show).toHaveBeenCalledWith(
      expect.objectContaining({
        description: 'frameleaf_viewer_file_only_preview',
        button: expect.objectContaining({ label: 'frameleaf_viewer_file_see_what_happened' }),
      }),
      expect.anything(),
    );
    expect(downloadAssetFile).not.toHaveBeenCalled();
  } finally {
    show.mockRestore();
  }
});

it.each([
  { isEdited: true },
  { visibility: AssetVisibility.Locked },
  { isTrashed: true },
  { duration: 1 },
  { type: AssetTypeEnum.Video },
])('hides original conversion for an unavailable still: %j', async (overrides) => {
  render(ViewerMoreMenu, {
    asset: assetFactory.build({ ownerId: 'owner', type: AssetTypeEnum.Image, ...overrides }),
    preAction: vi.fn(),
    onAction: vi.fn(),
  });
  if (screen.queryByRole('menuitem', { name: SHARE })) {
    await toggleSection(SHARE);
  }
  expect(screen.queryByText('frameleaf_editor_export_sdr_jpeg')).not.toBeInTheDocument();
});

// FL-1066 (approved mock FL-857): a print of this photo, never of a video or a trashed item, and of a Locked one only for its owner after the PIN.
it('orders prints of the photo from the menu', async () => {
  const asset = assetFactory.build({ ownerId: 'owner', type: AssetTypeEnum.Image });
  render(ViewerMoreMenu, { asset, preAction: vi.fn(), onAction: vi.fn() });
  await fireEvent.click(screen.getByRole('menuitem', { name: 'frameleaf_prints_order_prints' }));
  expect(prints.orderPrints).toHaveBeenCalledWith([asset.id]);
});

it.each([{ type: AssetTypeEnum.Video }, { isTrashed: true }, { visibility: AssetVisibility.Locked }])(
  'offers no prints for %j',
  (overrides) => {
    render(ViewerMoreMenu, {
      asset: assetFactory.build({ ownerId: 'owner', type: AssetTypeEnum.Image, ...overrides }),
      preAction: vi.fn(),
      onAction: vi.fn(),
    });
    expect(screen.queryByRole('menuitem', { name: 'frameleaf_prints_order_prints' })).not.toBeInTheDocument();
  },
);

it.each([
  { ownerId: 'owner', offered: true },
  { ownerId: 'somebody-else', offered: false },
  { ownerId: 'owner', origin: { rootOwnerId: 'partner', rootOwnerName: 'Jamie' }, offered: false },
])('orders prints of a Locked photo after the PIN for its owner alone: %j', ({ ownerId, origin, offered }) => {
  sessionAccess.isElevated = true;
  try {
    render(ViewerMoreMenu, {
      asset: assetFactory.build({ ownerId, origin, type: AssetTypeEnum.Image, visibility: AssetVisibility.Locked }),
      preAction: vi.fn(),
      onAction: vi.fn(),
    });
    expect(!!screen.queryByRole('menuitem', { name: 'frameleaf_prints_order_prints' })).toBe(offered);
  } finally {
    sessionAccess.isElevated = false;
  }
});

it('offers no prints on a server without them (FL-754)', () => {
  features.value.prints = false;
  render(ViewerMoreMenu, {
    asset: assetFactory.build({ ownerId: 'owner', type: AssetTypeEnum.Image }),
    preAction: vi.fn(),
    onAction: vi.fn(),
  });
  expect(screen.queryByRole('menuitem', { name: 'frameleaf_prints_order_prints' })).not.toBeInTheDocument();
  features.value.prints = true;
});

it('offers no prints through a shared link', () => {
  setSharedLink(sharedLinkFactory.build());
  render(ViewerMoreMenu, {
    asset: assetFactory.build({ ownerId: 'owner', type: AssetTypeEnum.Image }),
    preAction: vi.fn(),
    onAction: vi.fn(),
  });
  expect(screen.queryByRole('menuitem', { name: 'frameleaf_prints_order_prints' })).not.toBeInTheDocument();
});

it('offers the server HDR formats only for a reconstructible HDR original', async () => {
  render(ViewerMoreMenu, {
    asset: assetFactory.build({
      ownerId: 'owner',
      type: AssetTypeEnum.Image,
      imageEncoding: { dynamicRange: DynamicRange.Hdr, reconstructionAvailable: true, gainMap: 'ultra-hdr' },
    }),
    preAction: vi.fn(),
    onAction: vi.fn(),
  });
  await toggleSection(SHARE);
  expect(screen.getByText('frameleaf_editor_export_hdr_jpeg')).toBeInTheDocument();
  expect(screen.getByText('frameleaf_editor_export_hdr_heic')).toBeInTheDocument();
});

// The ticked image display choice has a tick and the other has no icon; both keep the icon slot, so
// the label of the one that is not ticked lines up with every other row of the menu.
it('keeps the icon slot on the image display choice that is not ticked', async () => {
  render(ViewerMoreMenu, {
    asset: assetFactory.build({ ownerId: 'owner', type: AssetTypeEnum.Image }),
    preAction: vi.fn(),
    onAction: vi.fn(),
  });
  await toggleSection(VIEWER);
  const ticked = screen.getByRole('menuitem', { name: /frameleaf_image_display_auto/ });
  const other = screen.getByRole('menuitem', { name: /frameleaf_image_display_sdr/ });
  for (const row of [ticked, other, screen.getByRole('menuitem', { name: 'download' })]) {
    expect(row.firstElementChild).toHaveClass('fl-menu-option-icon');
  }
  expect(ticked.firstElementChild?.querySelector('svg')).not.toBeNull();
  expect(other.firstElementChild?.querySelector('svg')).toBeNull();
});

it.each(['chooser', 'request', 'session'])('keeps featured-photo selection owned across %s', async (change) => {
  const person = personFactory.build({ isHidden: false, name: 'Person' });
  const original = assetFactory.build({ ownerId: 'owner', type: AssetTypeEnum.Image, people: [person] });
  const replacement = assetFactory.build({ ownerId: 'owner', type: AssetTypeEnum.Image });
  const chooser = deferredPromise<{ kind: 'person'; person: typeof person }>();
  const request = deferredPromise<typeof person>();
  const dialog = vi.spyOn(modalManager, 'show').mockImplementation((() => chooser.promise) as typeof modalManager.show);
  sdkMock.updatePerson.mockReturnValueOnce(request.promise);
  const onAction = vi.fn();
  const props = { asset: original, preAction: vi.fn(), onAction };
  const view = render(ViewerMoreMenu, props);
  try {
    await toggleSection('frameleaf_viewer_group_set_as');
    await fireEvent.click(screen.getByRole('menuitem', { name: 'frameleaf_viewer_menu_person_featured' }));
    if (change === 'chooser') {
      await view.rerender({ ...props, asset: replacement });
    } else if (change === 'session') {
      authManager.reset();
    }
    chooser.resolve({ kind: 'person', person });
    if (change === 'session') {
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(sdkMock.updatePerson).not.toHaveBeenCalled();
      request.resolve(person);
      return;
    }
    await waitFor(() => expect(sdkMock.updatePerson).toHaveBeenCalled());
    if (change === 'request') {
      await view.rerender({ ...props, asset: replacement });
    }
    request.resolve(person);
    await waitFor(() => expect(onAction).toHaveBeenCalled());
    expect(sdkMock.updatePerson).toHaveBeenCalledWith({
      id: person.id,
      personUpdateDto: { featureFaceAssetId: original.id },
    });
    expect(onAction).toHaveBeenCalledWith(expect.objectContaining({ asset: original }));
  } finally {
    request.resolve(person);
    dialog.mockRestore();
  }
});

// FL-1457 (N1): a phone that shows no footer under a photo has Full screen at the end of the Viewer group in "…".
describe('Full screen in "…" on a phone (FL-1457)', () => {
  const widthIs = (phone: boolean) =>
    vi.spyOn(globalThis, 'matchMedia').mockImplementation(
      (query: string) =>
        ({
          matches: phone && query.includes('max-width: 700px'),
          media: query,
          addEventListener: vi.fn(),
          removeEventListener: vi.fn(),
        }) as unknown as MediaQueryList,
    );
  afterEach(() => vi.restoreAllMocks());

  it('ends the Viewer group, and toggles full screen', async () => {
    widthIs(true);
    const onToggleFullscreen = vi.fn();
    const asset = assetFactory.build({ ownerId: 'owner', type: AssetTypeEnum.Image });
    render(ViewerMoreMenu, {
      asset,
      preAction: vi.fn(),
      onAction: vi.fn(),
      canNavigateCollection: true,
      onToggleFullscreen,
    });

    await toggleSection(VIEWER);
    const items = screen.getAllByRole('menuitem').map((item) => item.textContent?.trim());
    const fullScreen = items.findIndex((text) => text?.includes('frameleaf_viewer_enter_fullscreen'));
    expect(items[fullScreen - 1]).toContain('frameleaf_viewer_slideshow_settings');
    expect(items[fullScreen + 1]).toContain('frameleaf_image_display_auto');
    await fireEvent.click(screen.getByText('frameleaf_viewer_enter_fullscreen'));
    expect(onToggleFullscreen).toHaveBeenCalledOnce();
  });

  it('says Exit full screen while in it', async () => {
    widthIs(true);
    const asset = assetFactory.build({ ownerId: 'owner', type: AssetTypeEnum.Image });
    render(ViewerMoreMenu, {
      asset,
      preAction: vi.fn(),
      onAction: vi.fn(),
      onToggleFullscreen: vi.fn(),
      fullscreen: true,
    });
    await toggleSection(VIEWER);
    expect(screen.getByText('frameleaf_viewer_exit_fullscreen')).toBeInTheDocument();
  });

  it('is not offered on a wide screen, nor where the phone keeps its footer', async () => {
    widthIs(false);
    const asset = assetFactory.build({ ownerId: 'owner', type: AssetTypeEnum.Image });
    const wide = render(ViewerMoreMenu, { asset, preAction: vi.fn(), onAction: vi.fn(), onToggleFullscreen: vi.fn() });
    await toggleSection(VIEWER);
    expect(screen.queryByText('frameleaf_viewer_enter_fullscreen')).not.toBeInTheDocument();
    wide.unmount();

    widthIs(true);
    render(ViewerMoreMenu, { asset, preAction: vi.fn(), onAction: vi.fn() });
    await toggleSection(VIEWER);
    expect(screen.queryByText('frameleaf_viewer_enter_fullscreen')).not.toBeInTheDocument();
  });
});

// FL-1811 (prototype PR 102): a short list that is always in view, then sections that open in place.
describe('the short list and its sections (FL-1811)', () => {
  const names = () => screen.getAllByRole('menuitem').map((item) => item.textContent?.trim());
  const show = (overrides = {}) =>
    render(ViewerMoreMenu, {
      // A fixed name: the factory's random one is sometimes a JPEG, which adds the Repair photo row.
      asset: assetFactory.build({
        ownerId: 'owner',
        type: AssetTypeEnum.Image,
        isOffline: false,
        originalFileName: 'IMG.HEIC',
        ...overrides,
      }),
      preAction: vi.fn(),
      onAction: vi.fn(),
      canNavigateCollection: true,
    });

  it('draws the everyday actions, then every section closed, and no headings', () => {
    features.value.smartSearch = true;
    try {
      show();
      expect(names()).toEqual([
        'add_to_album',
        'to_archive',
        'frameleaf_bulk_mark_sensitive',
        'download',
        'show_in_timeline',
        'frameleaf_viewer_menu_find_similar',
        'frameleaf_viewer_menu_tag_people',
        'frameleaf_prints_order_prints',
        SHARE,
        'frameleaf_viewer_group_stack',
        'frameleaf_viewer_group_set_as',
        'frameleaf_viewer_section_fix',
        VIEWER,
      ]);
      for (const row of screen.getAllByRole('menuitem').slice(8)) {
        expect(row).toHaveAttribute('aria-expanded', 'false');
      }
      expect(screen.queryByRole('presentation')).not.toBeInTheDocument();
    } finally {
      features.value.smartSearch = false;
    }
  });

  it('opens a section in place, under its row, and closes it again', async () => {
    show();
    expect(screen.queryByText('refresh_metadata')).not.toBeInTheDocument();
    await toggleSection('frameleaf_viewer_section_fix');
    const fix = screen.getByRole('menuitem', { name: 'frameleaf_viewer_section_fix' });
    expect(fix).toHaveAttribute('aria-expanded', 'true');
    const rows = names();
    expect(rows.slice(rows.indexOf('frameleaf_viewer_section_fix') + 1, -1)).toEqual([
      'frameleaf_viewer_menu_split_scan',
      'refresh_faces',
      'refresh_metadata',
      'refresh_thumbnails',
    ]);
    await toggleSection('frameleaf_viewer_section_fix');
    expect(fix).toHaveAttribute('aria-expanded', 'false');
    expect(screen.queryByText('refresh_metadata')).not.toBeInTheDocument();
  });

  it('keeps one section open at a time', async () => {
    show();
    await toggleSection('frameleaf_viewer_section_fix');
    await toggleSection('frameleaf_viewer_group_set_as');
    expect(screen.getByRole('menuitem', { name: 'frameleaf_viewer_section_fix' })).toHaveAttribute(
      'aria-expanded',
      'false',
    );
    expect(screen.queryByText('refresh_metadata')).not.toBeInTheDocument();
    expect(screen.getByText('frameleaf_viewer_menu_profile_picture')).toBeInTheDocument();
  });

  it('shows Restore and Delete permanently in the short list for a trashed item', () => {
    show({ isTrashed: true });
    // Nothing to share or export from the trash here (no edit, no clipboard, no still), so that section is not drawn.
    expect(names()).toEqual(['download', 'restore', 'frameleaf_viewer_delete_permanently', VIEWER]);
  });
});

it.each([
  [AlbumUserRole.Viewer, false],
  [AlbumUserRole.Editor, true],
])('offers removing from an album and its cover by the role there: %s, %s (FL-2485)', async (role, offered) => {
  const viewer = userAdminFactory.build({ id: 'owner' });
  // The photo is the person's own: that alone does not let a viewer change somebody else's album.
  const asset = assetFactory.build({ ownerId: 'owner', type: AssetTypeEnum.Image });
  const album = albumFactory.build({
    albumUsers: [
      { user: userAdminFactory.build(), role: AlbumUserRole.Owner },
      { user: viewer, role },
    ],
  });
  render(ViewerMoreMenu, { asset, album, preAction: vi.fn(), onAction: vi.fn() });
  expect(!!screen.queryByText('remove_from_album')).toBe(offered);
  await toggleSection('frameleaf_viewer_group_set_as');
  expect(!!screen.queryByText('frameleaf_viewer_menu_album_cover')).toBe(offered);
});
