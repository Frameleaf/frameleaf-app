import { AssetTypeEnum, AssetVisibility } from '@frameleaf/sdk';
import { commandPaletteManager, toastManager } from '@frameleaf/ui';
import '@testing-library/jest-dom/vitest';
import { fireEvent, waitFor } from '@testing-library/svelte';
import { tick } from 'svelte';
import { get } from 'svelte/store';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { goto } from '$app/navigation';
import { getResizeObserverMock as createResizeObserverStub } from '$lib/__mocks__/resize-observer.mock';
import { commandCenterUrl } from '$lib/frameleaf/settings-areas';
import { assetViewerManager } from '$lib/managers/asset-viewer-manager.svelte';
import { authManager as sessionAuth } from '$lib/managers/auth-manager.svelte';
import { CastDestinationType, castManager } from '$lib/managers/cast-manager.svelte';
import { locale } from '$lib/stores/preferences.store';
import { SlideshowState, slideshowStore } from '$lib/stores/slideshow.store';
import { setSharedLink } from '$lib/utils';
import { downloadAssetFile } from '$lib/utils/asset-utils';
import { renderWithTooltips as mountWithTooltips } from '$tests/helpers';
import { assetFactory as buildAsset } from '@test-data/factories/asset-factory';
import { preferencesFactory as buildPreferences } from '@test-data/factories/preferences-factory';
import { sharedLinkFactory } from '@test-data/factories/shared-link-factory';
import { userAdminFactory as buildAdminUser } from '@test-data/factories/user-factory';
import NavBarComponent from './AssetViewerNavBar.svelte';

const authManager = sessionAuth;
const getResizeObserverMock = createResizeObserverStub;
const renderWithTooltips = mountWithTooltips;
const assetFactory = buildAsset;
const preferencesFactory = buildPreferences;
const userAdminFactory = buildAdminUser;
const AssetViewerNavBar = NavBarComponent;
// Router and asset download stubs
vi.mock(import('$app/navigation'), async (original) => ({ ...(await original()), goto: vi.fn() }));
vi.mock(import('$lib/utils/asset-utils'), async (original) => ({
  ...(await original()),
  downloadAssetFile: vi.fn(),
}));
vi.mock(import('$lib/managers/feature-flags-manager.svelte'), () => ({
  featureFlagsManager: {
    init: vi.fn(),
    loadFeatureFlags: vi.fn(),
    value: { smartSearch: true, trash: true },
  } as never,
}));
// AssetViewerNavBar test suite
function assetViewerNavBarSuite() {
  const additionalProps = createNavBarCallbacks();
  beforeAll(installNavBarBrowserStubs);
  afterEach(resetNavBarState);
  afterAll(() => vi.restoreAllMocks());
  function headerNavigationSuite() {
    function verifyCloseControl() {
      authManager.setPreferences(preferencesFactory.build({ cast: { gCastEnabled: false } }));
      const photo = assetFactory.build({ isTrashed: false });
      const view = renderWithTooltips(AssetViewerNavBar, { asset: photo, ...additionalProps });
      expect(view.getByLabelText('frameleaf_viewer_close_label')).toBeInTheDocument();
    }
    it('renders the close/back control in the viewer header', verifyCloseControl);
  }
  describe('header navigation', headerNavigationSuite);
  // VIEWER-P8 (MediaViewer.jsx:1019-1031): "n of N" sits beside the title in the header.
  it('shows the position beside the title, and nothing when there is none', () => {
    authManager.setPreferences(preferencesFactory.build({ cast: { gCastEnabled: false } }));
    const asset = assetFactory.build({ isTrashed: false, originalFileName: 'lake.jpg' });
    const placed = renderWithTooltips(AssetViewerNavBar, {
      asset,
      ...additionalProps,
      position: { index: 2, total: 19 },
    });
    expect(placed.getByTestId('viewer-title-heading')).toHaveAttribute('title', 'lake.jpg');
    expect(placed.getByTestId('viewer-title-position')).toHaveTextContent('frameleaf_viewer_position');
    placed.unmount();

    const unplaced = renderWithTooltips(AssetViewerNavBar, { asset, ...additionalProps, position: null });
    expect(unplaced.getByTestId('viewer-title-heading')).toHaveAttribute('title', 'lake.jpg');
    expect(unplaced.queryByTestId('viewer-title-position')).not.toBeInTheDocument();
  });

  // FL-1392 (UI review 2026-11-10, B3): the title says when and where; the file name is its tooltip.
  it('titles the photo with its date and place, and leads the line under it with the time', () => {
    authManager.setPreferences(preferencesFactory.build({ cast: { gCastEnabled: false } }));
    locale.set('en-US');
    const asset = assetFactory.build({
      isTrashed: false,
      originalFileName: 'PXL_20260816_071400123.jpg',
      localDateTime: '2026-08-16T07:14:00.000Z',
      exifInfo: { city: 'Banff', state: 'Alberta', country: 'Canada', make: 'Google', model: 'Pixel 9' },
    });
    const { getByTestId } = renderWithTooltips(AssetViewerNavBar, { asset, ...additionalProps });

    expect(getByTestId('viewer-title-heading')).toHaveTextContent(/^Sun, Aug 16, 2026 · Banff, Alberta$/);
    expect(getByTestId('viewer-title-heading')).toHaveAttribute('title', 'PXL_20260816_071400123.jpg');
    expect(getByTestId('viewer-title')).not.toHaveTextContent('PXL_');
    expect(getByTestId('viewer-exif-line')).toHaveTextContent(/^7:14\sAM · Google Pixel 9/);
  });

  it('titles a photo with no place with its date alone', () => {
    authManager.setPreferences(preferencesFactory.build({ cast: { gCastEnabled: false } }));
    locale.set('en-US');
    const asset = assetFactory.build({
      isTrashed: false,
      localDateTime: '2026-08-16T07:14:00.000Z',
      exifInfo: { city: null, state: null, country: null },
    });
    const { getByTestId } = renderWithTooltips(AssetViewerNavBar, { asset, ...additionalProps });

    expect(getByTestId('viewer-title-heading')).toHaveTextContent(/^Sun, Aug 16, 2026$/);
  });

  function ownedAssetControlsSuite() {
    // FL-1082: Create is offered on the owner's own photos, never on a Locked one
    it('offers Create on an own photo, and not on a Locked one', () => {
      const ownerId = 'id-of-the-user';
      authManager.setUser(userAdminFactory.build({ id: ownerId }));
      authManager.setPreferences(preferencesFactory.build({ cast: { gCastEnabled: false } }));

      const photo = assetFactory.build({ ownerId, isTrashed: false, type: AssetTypeEnum.Image });
      const open = renderWithTooltips(AssetViewerNavBar, { asset: photo, ...additionalProps });
      expect(open.queryByTestId('viewer-create')).toBeInTheDocument();
      open.unmount();

      const locked = assetFactory.build({
        ownerId,
        isTrashed: false,
        type: AssetTypeEnum.Image,
        visibility: AssetVisibility.Locked,
      });
      const shut = renderWithTooltips(AssetViewerNavBar, { asset: locked, ...additionalProps });
      expect(shut.queryByTestId('viewer-create')).toBeNull();
    });

    function trashTriggerSuite() {
      function verifyTrashButton() {
        const owner = userAdminFactory.build({ id: 'owner-user-id' });
        const photo = assetFactory.build({ ownerId: owner.id, isTrashed: false });
        authManager.setUser(owner);
        authManager.setPreferences(preferencesFactory.build({ cast: { gCastEnabled: false } }));
        const view = renderWithTooltips(AssetViewerNavBar, { asset: photo, ...additionalProps });
        expect(view.getByLabelText('frameleaf_viewer_move_to_trash')).toBeInTheDocument();
      }
      it('renders the move-to-trash button for an active owned asset', verifyTrashButton);
    }
    describe('trash trigger', trashTriggerSuite);

    // FL-34: sensitivity is the one lock, offered as a single Lock entry (the prototype's
    // `lock`); the separate NSFW review entries were removed with the old mark.
    it('offers Lock, and no separate NSFW review entries, for a full-size owned image', () => {
      const ownerId = 'id-of-the-user';
      const user = userAdminFactory.build({ id: ownerId });
      const asset = assetFactory.build({ ownerId, isTrashed: false, type: AssetTypeEnum.Image });
      authManager.setUser(user);

      const preferences = preferencesFactory.build({ cast: { gCastEnabled: false } });
      authManager.setPreferences(preferences);

      const { getByRole, queryByRole } = renderWithTooltips(AssetViewerNavBar, { asset, ...additionalProps });
      expect(getByRole('menuitem', { name: 'frameleaf_bulk_mark_sensitive' })).toBeInTheDocument();
      expect(queryByRole('menuitem', { name: 'mark_nsfw' })).not.toBeInTheDocument();
      expect(queryByRole('menuitem', { name: 'mark_safe' })).not.toBeInTheDocument();
    });

    // FL-34: sensitivity is the one lock, offered as a single Lock entry (the prototype's
    // `lock`); the separate NSFW review entries were removed with the old mark.
    it('offers Lock, and no separate NSFW review entries, for a full-size owned video', () => {
      const ownerId = 'id-of-the-user';
      const user = userAdminFactory.build({ id: ownerId });
      const asset = assetFactory.build({ ownerId, isTrashed: false, type: AssetTypeEnum.Video });
      authManager.setUser(user);

      const preferences = preferencesFactory.build({ cast: { gCastEnabled: false } });
      authManager.setPreferences(preferences);

      const { getByRole, queryByRole } = renderWithTooltips(AssetViewerNavBar, { asset, ...additionalProps });
      expect(getByRole('menuitem', { name: 'frameleaf_bulk_mark_sensitive' })).toBeInTheDocument();
      expect(queryByRole('menuitem', { name: 'mark_nsfw' })).not.toBeInTheDocument();
      expect(queryByRole('menuitem', { name: 'mark_safe' })).not.toBeInTheDocument();
    });

    it('shows the editor action for a full-size owned video even when client metadata is missing', async () => {
      const ownerId = 'id-of-the-user';
      const user = userAdminFactory.build({ id: ownerId });
      const asset = assetFactory.build({
        ownerId,
        isTrashed: false,
        type: AssetTypeEnum.Video,
        originalPath: '/upload/video.mp4',
        originalFileName: 'video.mp4',
        width: null,
        height: null,
        duration: null,
      });
      authManager.setUser(user);

      const preferences = preferencesFactory.build({ cast: { gCastEnabled: false } });
      authManager.setPreferences(preferences);

      const { getByLabelText } = renderWithTooltips(AssetViewerNavBar, { asset, ...additionalProps });
      await fireEvent.click(getByLabelText('frameleaf_viewer_edit'));

      expect(assetViewerManager.isShowEditor).toBe(true);
    });
  }
  describe('owned asset controls', ownedAssetControlsSuite);

  describe('FL-1338 a photo whose file has a problem', () => {
    const ownerId = 'id-of-the-user';
    const signIn = () => {
      authManager.setUser(userAdminFactory.build({ id: ownerId }));
      authManager.setPreferences(preferencesFactory.build({ cast: { gCastEnabled: false } }));
    };
    const build = (fileProblem?: { findingId: string; missing: boolean }) =>
      assetFactory.build({
        ownerId,
        isTrashed: false,
        type: AssetTypeEnum.Image,
        // a fixed path: the factory's random one is sometimes a .gif or .svg, which offers no Edit
        originalPath: '/data/library/2019/03/IMG_0877.jpg',
        originalFileName: 'IMG_0877.jpg',
        fileProblem,
      });

    it('shows "Original missing" and links to its history', () => {
      signIn();
      const asset = build({ findingId: 'finding-1', missing: true });
      const { getByTestId } = renderWithTooltips(AssetViewerNavBar, { asset, ...additionalProps });
      const flag = getByTestId('viewer-file-problem');
      expect(flag).toHaveTextContent('frameleaf_viewer_file_missing');
      expect(flag).toHaveAttribute('href', commandCenterUrl('care', 'files', { file: 'finding-1' }));
      expect(flag).toHaveAttribute('title', 'frameleaf_viewer_file_missing_title');
      expect(flag).toHaveClass('is-missing');
    });

    it('keeps its accessible name when the words are hidden on a phone', () => {
      signIn();
      const asset = build({ findingId: 'finding-1', missing: true });
      const { getByRole } = renderWithTooltips(AssetViewerNavBar, { asset, ...additionalProps });
      const link = getByRole('link', { name: 'frameleaf_viewer_file_missing' });
      expect(link).toHaveAttribute('aria-label', 'frameleaf_viewer_file_missing');
      expect(link).toHaveAttribute('title', 'frameleaf_viewer_file_missing_title');
    });

    it('the toast action opens the care files sheet', async () => {
      signIn();
      const asset = build({ findingId: 'finding-1', missing: true });
      const show = vi.spyOn(toastManager, 'show').mockImplementation(() => ({ id: 't', close: () => {} }) as never);
      const { getByLabelText } = renderWithTooltips(AssetViewerNavBar, { asset, ...additionalProps });
      await fireEvent.click(getByLabelText('frameleaf_viewer_edit'));
      const [item] = show.mock.calls[0] as unknown as [{ button: { onclick: () => unknown } }];
      await item.button.onclick();
      expect(goto).toHaveBeenCalledWith(commandCenterUrl('care', 'files', { file: 'finding-1' }));
      show.mockRestore();
    });

    it('shows "Damaged file" when the original is there but unreadable', () => {
      signIn();
      const asset = build({ findingId: 'finding-2', missing: false });
      const { getByTestId } = renderWithTooltips(AssetViewerNavBar, { asset, ...additionalProps });
      const flag = getByTestId('viewer-file-problem');
      expect(flag).toHaveTextContent('frameleaf_viewer_file_damaged');
      expect(flag).toHaveAttribute('title', 'frameleaf_viewer_file_damaged_title');
      expect(flag).toHaveClass('is-damaged');
    });

    it('shows nothing for a photo without a problem', () => {
      signIn();
      const { queryByTestId } = renderWithTooltips(AssetViewerNavBar, { asset: build(), ...additionalProps });
      expect(queryByTestId('viewer-file-problem')).not.toBeInTheDocument();
    });

    it('download explains that only a preview is left', async () => {
      signIn();
      const asset = build({ findingId: 'finding-1', missing: true });
      const show = vi.spyOn(toastManager, 'show').mockImplementation(() => ({ id: 't', close: () => {} }) as never);
      const { getByText } = renderWithTooltips(AssetViewerNavBar, { asset, ...additionalProps });
      await fireEvent.click(getByText('download'));
      expect(show).toHaveBeenCalledWith(
        expect.objectContaining({
          description: 'frameleaf_viewer_file_only_preview',
          button: expect.objectContaining({ label: 'frameleaf_viewer_file_see_what_happened' }),
        }),
        expect.anything(),
      );
      expect(downloadAssetFile).not.toHaveBeenCalled();
      show.mockRestore();
    });

    it('download original explains it too, when it is offered', async () => {
      signIn();
      const asset = { ...build({ findingId: 'finding-1', missing: true }), isEdited: true };
      const show = vi.spyOn(toastManager, 'show').mockImplementation(() => ({ id: 't', close: () => {} }) as never);
      const { getByText } = renderWithTooltips(AssetViewerNavBar, { asset, ...additionalProps });
      await fireEvent.click(getByText('frameleaf_viewer_section_share'));
      await fireEvent.click(getByText('download_original'));
      expect(show).toHaveBeenCalledTimes(1);
      expect(downloadAssetFile).not.toHaveBeenCalled();
      show.mockRestore();
    });

    it('edit explains that only a preview is left instead of opening the editor', async () => {
      signIn();
      const asset = build({ findingId: 'finding-1', missing: true });
      const show = vi.spyOn(toastManager, 'show').mockImplementation(() => ({ id: 't', close: () => {} }) as never);
      const { getByLabelText } = renderWithTooltips(AssetViewerNavBar, { asset, ...additionalProps });
      await fireEvent.click(getByLabelText('frameleaf_viewer_edit'));
      expect(show).toHaveBeenCalledTimes(1);
      expect(assetViewerManager.isShowEditor).toBe(false);
      show.mockRestore();
    });

    it('a damaged photo still downloads and edits', async () => {
      signIn();
      const asset = build({ findingId: 'finding-2', missing: false });
      const show = vi.spyOn(toastManager, 'show').mockImplementation(() => ({ id: 't', close: () => {} }) as never);
      const { getByLabelText } = renderWithTooltips(AssetViewerNavBar, { asset, ...additionalProps });
      await fireEvent.click(getByLabelText('frameleaf_viewer_edit'));
      expect(show).not.toHaveBeenCalled();
      expect(assetViewerManager.isShowEditor).toBe(true);
      show.mockRestore();
    });
  });

  describe('FL-35 grouped More menu and EXIF line', () => {
    const signIn = (ownerId: string) => {
      authManager.setUser(userAdminFactory.build({ id: ownerId }));
      authManager.setPreferences(preferencesFactory.build({ cast: { gCastEnabled: false } }));
    };

    // FL-1811: the everyday actions are in view; the rest sits in sections that open in place.
    it('draws a row for each section it has something for, and no headings', () => {
      const ownerId = 'id-of-the-user';
      signIn(ownerId);
      const asset = assetFactory.build({ ownerId, isTrashed: false, type: AssetTypeEnum.Image });

      const { getByRole, queryByRole } = renderWithTooltips(AssetViewerNavBar, {
        asset,
        ...additionalProps,
      });

      for (const name of [
        'add_to_album',
        'to_archive',
        'frameleaf_bulk_mark_sensitive',
        'download',
        'show_in_timeline',
      ]) {
        expect(getByRole('menuitem', { name })).toBeInTheDocument();
      }
      // FL-1957: Show in timeline sits in the short list; with no map or folder there is no Go to.
      expect(queryByRole('menuitem', { name: 'frameleaf_viewer_group_go_to' })).not.toBeInTheDocument();
      for (const name of [
        'frameleaf_viewer_section_share',
        'frameleaf_viewer_group_stack',
        'frameleaf_viewer_section_fix',
        // "Set as" survives on the profile picture alone.
        'frameleaf_viewer_group_set_as',
      ]) {
        expect(getByRole('menuitem', { name })).toHaveAttribute('aria-expanded', 'false');
      }
      expect(queryByRole('presentation')).not.toBeInTheDocument();
    });

    it('offers neither cover nor featured photo outside an album or a person page', async () => {
      const ownerId = 'id-of-the-user';
      signIn(ownerId);
      const asset = assetFactory.build({ ownerId, isTrashed: false, type: AssetTypeEnum.Image });
      const { getByRole, queryByRole } = renderWithTooltips(AssetViewerNavBar, { asset, ...additionalProps });

      await fireEvent.click(getByRole('menuitem', { name: 'frameleaf_viewer_group_set_as' }));
      expect(getByRole('menuitem', { name: 'frameleaf_viewer_menu_profile_picture' })).toBeInTheDocument();
      expect(queryByRole('menuitem', { name: 'frameleaf_viewer_menu_album_cover' })).not.toBeInTheDocument();
      expect(queryByRole('menuitem', { name: 'frameleaf_viewer_menu_person_featured' })).not.toBeInTheDocument();
    });

    it('offers Restore and Delete permanently instead of the organizing sections for a trashed asset', () => {
      const ownerId = 'id-of-the-user';
      signIn(ownerId);
      const asset = assetFactory.build({ ownerId, isTrashed: true, type: AssetTypeEnum.Image });

      const { getByRole, queryByRole } = renderWithTooltips(AssetViewerNavBar, { asset, ...additionalProps });

      expect(getByRole('menuitem', { name: 'restore' })).toBeInTheDocument();
      expect(getByRole('menuitem', { name: 'frameleaf_viewer_delete_permanently' })).toBeInTheDocument();
      expect(queryByRole('menuitem', { name: 'add_to_album' })).not.toBeInTheDocument();
      expect(queryByRole('menuitem', { name: 'frameleaf_viewer_group_stack' })).not.toBeInTheDocument();
      expect(queryByRole('menuitem', { name: 'frameleaf_viewer_section_fix' })).not.toBeInTheDocument();
    });

    it('drops the Fix section entirely for an asset the user does not own', () => {
      signIn('id-of-the-user');
      const asset = assetFactory.build({ ownerId: 'someone-else', isTrashed: false, type: AssetTypeEnum.Image });

      const { queryByRole } = renderWithTooltips(AssetViewerNavBar, { asset, ...additionalProps });

      expect(queryByRole('menuitem', { name: 'frameleaf_viewer_section_fix' })).not.toBeInTheDocument();
      expect(queryByRole('menuitem', { name: 'frameleaf_viewer_group_stack' })).not.toBeInTheDocument();
    });

    it('leaves the menu open when a section row is pressed, and closes it for an action', async () => {
      const ownerId = 'id-of-the-user';
      signIn(ownerId);
      const asset = assetFactory.build({ ownerId, isTrashed: false, type: AssetTypeEnum.Image });
      const { getByLabelText, getByRole } = renderWithTooltips(AssetViewerNavBar, { asset, ...additionalProps });
      const more = getByLabelText('frameleaf_viewer_more_actions');

      await fireEvent.click(more);
      expect(more).toHaveAttribute('aria-expanded', 'true');
      await fireEvent.click(getByRole('menuitem', { name: 'frameleaf_viewer_section_fix' }));
      expect(more).toHaveAttribute('aria-expanded', 'true');
      await fireEvent.click(getByRole('menuitem', { name: 'refresh_metadata' }));
      expect(more).toHaveAttribute('aria-expanded', 'false');
    });

    it('opens a section from the keyboard, and the keys then move through its rows', async () => {
      const ownerId = 'id-of-the-user';
      signIn(ownerId);
      const asset = assetFactory.build({ ownerId, isTrashed: false, type: AssetTypeEnum.Image });
      const { getByLabelText, getByRole } = renderWithTooltips(AssetViewerNavBar, { asset, ...additionalProps });
      const more = getByLabelText('frameleaf_viewer_more_actions');
      await fireEvent.click(more);
      const menu = getByRole('menu', { hidden: true });

      await fireEvent.keyDown(menu, { key: 'End' });
      const viewer = getByRole('menuitem', { name: 'frameleaf_viewer_group_viewer' });
      await vi.waitFor(() => expect(viewer).toHaveClass('active'));
      await fireEvent.keyDown(menu, { key: 'Enter' });
      await vi.waitFor(() => expect(viewer).toHaveAttribute('aria-expanded', 'true'));
      expect(more).toHaveAttribute('aria-expanded', 'true');

      await fireEvent.keyDown(menu, { key: 'ArrowDown' });
      await vi.waitFor(() =>
        expect(getByRole('menuitem', { name: /frameleaf_image_display_auto/ })).toHaveClass('active'),
      );
    });

    it('offers the encoded-video job for video and the face job for a still', async () => {
      const ownerId = 'id-of-the-user';
      signIn(ownerId);

      const video = assetFactory.build({ ownerId, isTrashed: false, type: AssetTypeEnum.Video });
      const rendered = renderWithTooltips(AssetViewerNavBar, { asset: video, ...additionalProps });
      await fireEvent.click(rendered.getByRole('menuitem', { name: 'frameleaf_viewer_section_fix' }));
      expect(rendered.getByRole('menuitem', { name: 'frameleaf_viewer_menu_refresh_encoded' })).toBeInTheDocument();
      expect(rendered.queryByRole('menuitem', { name: 'frameleaf_viewer_menu_transcode' })).not.toBeInTheDocument();
      expect(rendered.queryByRole('menuitem', { name: 'refresh_faces' })).not.toBeInTheDocument();
      rendered.unmount();

      const still = assetFactory.build({ ownerId, isTrashed: false, type: AssetTypeEnum.Image });
      const { getByRole, queryByRole } = renderWithTooltips(AssetViewerNavBar, { asset: still, ...additionalProps });
      await fireEvent.click(getByRole('menuitem', { name: 'frameleaf_viewer_section_fix' }));
      expect(getByRole('menuitem', { name: 'refresh_faces' })).toBeInTheDocument();
      expect(queryByRole('menuitem', { name: 'frameleaf_viewer_menu_refresh_encoded' })).not.toBeInTheDocument();
    });

    it('shows the EXIF line under the file name', () => {
      const ownerId = 'id-of-the-user';
      signIn(ownerId);
      const asset = assetFactory.build({
        ownerId,
        isTrashed: false,
        type: AssetTypeEnum.Image,
        originalFileName: 'DSCF1234.RAF',
        width: 6000,
        height: 4000,
        exifInfo: {
          make: 'Fujifilm',
          model: 'X-T5',
          iso: 400,
          exifImageWidth: 6000,
          exifImageHeight: 4000,
          fileSizeInByte: 24_500_000,
        },
      });

      const { getByTestId } = renderWithTooltips(AssetViewerNavBar, { asset, ...additionalProps });

      const line = getByTestId('viewer-exif-line').textContent ?? '';
      expect(line).toContain('Fujifilm X-T5');
      expect(line).toContain('ISO 400');
      expect(line).toContain('24.5 MB');
    });

    it('shows the time alone under the title when the asset carries no metadata', () => {
      const ownerId = 'id-of-the-user';
      signIn(ownerId);
      locale.set('en-US');
      const asset = assetFactory.build({
        ownerId,
        isTrashed: false,
        type: AssetTypeEnum.Image,
        localDateTime: '2026-08-16T07:14:00.000Z',
        width: null,
        height: null,
        duration: null,
        exifInfo: undefined,
      });

      const { getByTestId } = renderWithTooltips(AssetViewerNavBar, { asset, ...additionalProps });
      expect(getByTestId('viewer-exif-line')).toHaveTextContent(/^7:14\sAM$/);
    });
  });
  it.each([
    [{}, true],
    [{ visibility: AssetVisibility.Locked }, false],
    [{ hiddenByRules: true }, false],
  ])('lists Cast in the command palette for %j: %s (FL-2513)', async (overrides, listed) => {
    authManager.setPreferences(preferencesFactory.build({ cast: { gCastEnabled: true } }));
    castManager.availableDestinations = [{ type: CastDestinationType.GCAST } as never];
    const asset = assetFactory.build({
      isTrashed: false,
      type: AssetTypeEnum.Image,
      visibility: AssetVisibility.Timeline,
      ...overrides,
    });
    renderWithTooltips(AssetViewerNavBar, { asset, ...additionalProps });
    await tick();
    commandPaletteManager.queryUpdate('');
    commandPaletteManager.loadAllItems();
    await waitFor(() => expect(commandPaletteManager.results.length).toBeGreaterThan(0));
    const titles = commandPaletteManager.results.flatMap((group) => group.items.map((item) => item.title));
    expect(titles.includes('cast')).toBe(listed);
    castManager.availableDestinations = [];
  });

  // FL-83: a shared link's viewer has no More menu, so its slideshow sits in the bar, gated as the
  // old public header gated it.
  describe('on a shared link', () => {
    const slideshow = 'frameleaf_viewer_play_slideshow';

    beforeEach(() => {
      authManager.setPreferences(preferencesFactory.build({ cast: { gCastEnabled: false } }));
    });

    afterEach(() => {
      setSharedLink(undefined);
    });

    it.each([false, true])('gates the original-video command on share permissions: %s', async (allowDownload) => {
      setSharedLink(sharedLinkFactory.build({ allowDownload, showMetadata: true }));
      const asset = assetFactory.build({ type: AssetTypeEnum.Video });
      renderWithTooltips(AssetViewerNavBar, { asset, ...additionalProps });
      await tick();
      commandPaletteManager.queryUpdate('');
      commandPaletteManager.loadAllItems();
      await waitFor(() => expect(commandPaletteManager.results.length).toBeGreaterThan(0));
      const titles = commandPaletteManager.results.flatMap((group) => group.items.map((item) => item.title));
      expect(titles.includes('play_original_video')).toBe(allowDownload);
    });

    it('offers Play slideshow in the bar when the link allows downloads', async () => {
      // the factories pick random values: metadata must be shown for a link to send, and a Locked item never is
      setSharedLink(sharedLinkFactory.build({ allowDownload: true, showMetadata: true }));
      const asset = assetFactory.build({
        isTrashed: false,
        type: AssetTypeEnum.Image,
        visibility: AssetVisibility.Timeline,
      });
      const { getByLabelText, queryByLabelText } = renderWithTooltips(AssetViewerNavBar, {
        asset,
        ...additionalProps,
        canNavigateCollection: true,
      });
      expect(queryByLabelText('frameleaf_viewer_more_actions')).not.toBeInTheDocument();
      await fireEvent.click(getByLabelText(slideshow));
      expect(get(slideshowStore.slideshowState)).toBe(SlideshowState.PlaySlideshow);
      slideshowStore.slideshowState.set(SlideshowState.None);
    });

    it('offers the slideshow when the link does not allow downloads (AL-37)', () => {
      setSharedLink(sharedLinkFactory.build({ allowDownload: false }));
      const asset = assetFactory.build({
        isTrashed: false,
        type: AssetTypeEnum.Image,
        visibility: AssetVisibility.Timeline,
      });
      const { queryByLabelText } = renderWithTooltips(AssetViewerNavBar, {
        asset,
        ...additionalProps,
        canNavigateCollection: true,
      });
      expect(queryByLabelText(slideshow)).toBeInTheDocument();
    });

    it('disables the slideshow when there is nothing to move to, as the footer did', () => {
      // the factories pick random values: metadata must be shown for a link to send, and a Locked item never is
      setSharedLink(sharedLinkFactory.build({ allowDownload: true, showMetadata: true }));
      const asset = assetFactory.build({
        isTrashed: false,
        type: AssetTypeEnum.Image,
        visibility: AssetVisibility.Timeline,
      });
      const { queryByLabelText } = renderWithTooltips(AssetViewerNavBar, {
        asset,
        ...additionalProps,
        canNavigateCollection: false,
      });
      expect(queryByLabelText(slideshow)).toBeDisabled();
    });
  });

  // Viewer rewrite (design section 1): Slideshow sits beside Favourite; on a phone it is in More only.
  it('puts the slideshow in the bar for a signed-in library viewer, left to More on a phone', async () => {
    authManager.setPreferences(preferencesFactory.build({ cast: { gCastEnabled: false } }));
    const asset = assetFactory.build({
      isTrashed: false,
      type: AssetTypeEnum.Image,
      visibility: AssetVisibility.Timeline,
    });
    const { getByLabelText } = renderWithTooltips(AssetViewerNavBar, {
      asset,
      ...additionalProps,
      canNavigateCollection: true,
    });
    expect(getByLabelText('frameleaf_viewer_more_actions')).toBeInTheDocument();
    const play = getByLabelText('frameleaf_viewer_play_slideshow');
    expect(play.closest('.fl-roomy-only')).not.toBeNull();
    await fireEvent.click(play);
    expect(get(slideshowStore.slideshowState)).toBe(SlideshowState.PlaySlideshow);
    expect(getByLabelText('frameleaf_viewer_pause_slideshow')).toHaveAttribute('aria-pressed', 'true');
    slideshowStore.slideshowState.set(SlideshowState.None);
  });

  it('shows the Sharing icon with its badge only when given one', async () => {
    authManager.setPreferences(preferencesFactory.build({ cast: { gCastEnabled: false } }));
    const asset = assetFactory.build({ isTrashed: false, type: AssetTypeEnum.Image });
    const onToggle = vi.fn();
    const view = renderWithTooltips(AssetViewerNavBar, { asset, ...additionalProps });
    expect(view.queryByLabelText('sharing')).not.toBeInTheDocument();
    await view.rerender({
      componentProps: { asset, ...additionalProps, sharing: { open: false, count: 4, isNew: true, onToggle } },
    });
    await fireEvent.click(view.getByLabelText('frameleaf_viewer_sharing_with_count'));
    expect(onToggle).toHaveBeenCalledOnce();
    expect(view.getByTestId('viewer-sharing-badge')).toHaveTextContent('4');
    await view.rerender({
      componentProps: { asset, ...additionalProps, sharing: { open: true, count: 0, isNew: false, onToggle } },
    });
    expect(view.getByLabelText('sharing')).toHaveAttribute('aria-pressed', 'true');
    expect(view.queryByTestId('viewer-sharing-badge')).not.toBeInTheDocument();
  });

  it('names the full-screen control Hide controls where the page cannot go full screen', async () => {
    authManager.setPreferences(preferencesFactory.build({ cast: { gCastEnabled: false } }));
    const asset = assetFactory.build({ isTrashed: false, type: AssetTypeEnum.Image });
    const onToggleFullscreen = vi.fn();
    const view = renderWithTooltips(AssetViewerNavBar, {
      asset,
      ...additionalProps,
      onToggleFullscreen,
      fullscreenControl: 'hide',
    });
    await fireEvent.click(view.getByLabelText('frameleaf_viewer_hide_controls'));
    expect(onToggleFullscreen).toHaveBeenCalledOnce();
    await view.rerender({
      componentProps: { asset, ...additionalProps, onToggleFullscreen, fullscreenControl: 'show' },
    });
    expect(view.getByLabelText('frameleaf_viewer_show_controls')).toBeInTheDocument();
  });

  // FL-35: the template caps the More menu at calc(100dvh - 150px) and scrolls inside (media-viewer.css:145),
  // so its last entries (Play slideshow) stay clear of the footer, which stacks at the header's level.
  it('caps the More menu clear of the footer and scrolls it inside when it is taller', async () => {
    authManager.setPreferences(preferencesFactory.build({ cast: { gCastEnabled: false } }));
    const asset = assetFactory.build({ isTrashed: false, type: AssetTypeEnum.Image });
    const innerHeight = vi.spyOn(globalThis, 'innerHeight', 'get').mockReturnValue(700);
    const clientHeight = vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(900);
    try {
      const { getByLabelText, getByRole } = renderWithTooltips(AssetViewerNavBar, {
        asset,
        ...additionalProps,
        canNavigateCollection: true,
      });
      await fireEvent.click(getByLabelText('frameleaf_viewer_more_actions'));

      const scrollView = getByRole('menu', { hidden: true }).parentElement!;
      expect(scrollView.style.maxHeight).toBe('550px');
      expect(scrollView).toHaveClass('overflow-auto');
    } finally {
      innerHeight.mockRestore();
      clientHeight.mockRestore();
    }
  });

  // FL-35: on a phone More sits in the bottom toolbar just above the footer, so the menu opens low; its bottom
  // edge must still end above the footer (60px plus the safe area), which paints over the header's level.
  it('ends the More menu above the footer when it opens from the phone toolbar', async () => {
    authManager.setPreferences(preferencesFactory.build({ cast: { gCastEnabled: false } }));
    const asset = assetFactory.build({ isTrashed: false, type: AssetTypeEnum.Image });
    const height = 844;
    const spies = [
      vi.spyOn(globalThis, 'innerWidth', 'get').mockReturnValue(390),
      vi.spyOn(globalThis, 'innerHeight', 'get').mockReturnValue(height),
      vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(520),
      vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (this: Element) {
        // The phone toolbar's More button, about 108px above the bottom of the window.
        const y = this.getAttribute('aria-label') === 'frameleaf_viewer_more_actions' ? height - 108 : 0;
        return DOMRect.fromRect({ x: 340, y, width: 44, height: 44 });
      }),
    ];
    try {
      const { getByLabelText, getByRole } = renderWithTooltips(AssetViewerNavBar, {
        asset,
        ...additionalProps,
        canNavigateCollection: true,
      });
      await fireEvent.click(getByLabelText('frameleaf_viewer_more_actions'));

      const scrollView = getByRole('menu', { hidden: true }).parentElement!;
      const px = (value: string) => Number(value.replace(/px$/, ''));
      const bottom = px(scrollView.style.top) + px(scrollView.style.maxHeight);
      expect(bottom).toBeLessThanOrEqual(height - 60);
    } finally {
      for (const spy of spies) {
        spy.mockRestore();
      }
    }
  });

  // The menu's highlight is its own `active` option, the same for the pointer and the keys, and the
  // keys move through the options only: the group headings between them are never a choice.
  it('highlights the More menu option the keys move to', async () => {
    authManager.setPreferences(preferencesFactory.build({ cast: { gCastEnabled: false } }));
    const asset = assetFactory.build({ isTrashed: false, type: AssetTypeEnum.Image });
    const { getByLabelText, getByRole } = renderWithTooltips(AssetViewerNavBar, {
      asset,
      ...additionalProps,
      canNavigateCollection: true,
    });
    await fireEvent.click(getByLabelText('frameleaf_viewer_more_actions'));

    const menu = getByRole('menu', { hidden: true });
    expect(menu.parentElement).toHaveClass('open');
    const options = [...menu.querySelectorAll<HTMLElement>('[role="menuitem"]')];
    const active = () => options.filter((option) => option.classList.contains('active'));

    await fireEvent.keyDown(menu, { key: 'ArrowDown' });
    await vi.waitFor(() => expect(active()).toEqual([options[0]]));
    expect(menu).toHaveAttribute('aria-activedescendant', options[0].id);

    await fireEvent.keyDown(menu, { key: 'End' });
    await vi.waitFor(() => expect(active()).toEqual([options.at(-1)]));
    await fireEvent.keyDown(menu, { key: 'ArrowDown' });
    await vi.waitFor(() => expect(active()).toEqual([options[0]]));
    await fireEvent.keyDown(menu, { key: 'ArrowUp' });
    await vi.waitFor(() => expect(active()).toEqual([options.at(-1)]));
    await fireEvent.keyDown(menu, { key: 'Home' });
    await vi.waitFor(() => expect(active()).toEqual([options[0]]));
  });

  // FL-35: the template's top row (MediaViewer.jsx:1023-1200), without the legacy Offline and zoom buttons (V-6).
  describe('toolbar', () => {
    it('follows the template order and leaves out the legacy Offline and zoom buttons', () => {
      const ownerId = 'id-of-the-user';
      authManager.setUser(userAdminFactory.build({ id: ownerId }));
      authManager.setPreferences(preferencesFactory.build({ cast: { gCastEnabled: false } }));
      const asset = assetFactory.build({
        ownerId,
        isTrashed: false,
        isOffline: true,
        hasMetadata: true,
        type: AssetTypeEnum.Image,
      });

      const { getByRole } = renderWithTooltips(AssetViewerNavBar, { asset, ...additionalProps });
      const toolbar = getByRole('toolbar', { name: 'frameleaf_viewer_actions' });
      const names = [...toolbar.querySelectorAll('button')].map(
        (button) => button.getAttribute('aria-label') ?? button.textContent?.trim(),
      );

      expect(names).not.toContain('zoom_image');
      expect(names).not.toContain('asset_offline');
      // Download lives in the More menu's Download group; only a shared link, which has no menu, keeps it here.
      expect(names).not.toContain('download');
      const order = [
        'share',
        'frameleaf_viewer_information_heading',
        'frameleaf_viewer_move_to_trash',
        'frameleaf_viewer_more_actions',
      ].map((name) => names.indexOf(name));
      expect(order.every((index) => index >= 0)).toBe(true);
      expect(order).toEqual([...order].sort((a, b) => a - b));
    });

    it('offers Send a copy in a shared link’s bar only where the browser can share files', () => {
      authManager.setPreferences(preferencesFactory.build({ cast: { gCastEnabled: false } }));
      // the factories pick random values: metadata must be shown for a link to send, and a Locked item never is
      setSharedLink(sharedLinkFactory.build({ allowDownload: true, showMetadata: true }));
      const asset = assetFactory.build({
        isTrashed: false,
        type: AssetTypeEnum.Image,
        visibility: AssetVisibility.Timeline,
      });

      const withoutShare = renderWithTooltips(AssetViewerNavBar, { asset, ...additionalProps });
      expect(withoutShare.queryByLabelText('frameleaf_send_copy')).not.toBeInTheDocument();
      withoutShare.unmount();

      vi.stubGlobal('navigator', { ...navigator, share: vi.fn(), canShare: () => true });
      const { getByLabelText } = renderWithTooltips(AssetViewerNavBar, { asset, ...additionalProps });
      expect(getByLabelText('frameleaf_send_copy')).toBeInTheDocument();
      vi.unstubAllGlobals();
      vi.stubGlobal('ResizeObserver', getResizeObserverMock());
      setSharedLink(undefined);
    });
  });
  describe('September 24 conformance (V-3, V-4, V-7, V-10, V-11, V-16)', () => {
    const signIn = (ownerId: string) => {
      authManager.setUser(userAdminFactory.build({ id: ownerId }));
      authManager.setPreferences(
        preferencesFactory.build({ cast: { gCastEnabled: false }, ratings: { enabled: true } }),
      );
    };

    const toolbarNames = (toolbar: HTMLElement) =>
      [...toolbar.querySelectorAll('button')].map(
        (button) => button.getAttribute('aria-label') ?? button.textContent?.trim(),
      );

    it('shows Restore and Delete permanently in the trash and hides Favorite, Rating and Cast (V-4)', () => {
      const ownerId = 'id-of-the-user';
      signIn(ownerId);
      const asset = assetFactory.build({
        ownerId,
        isTrashed: true,
        isFavorite: false,
        type: AssetTypeEnum.Image,
        visibility: AssetVisibility.Timeline,
      });

      const { getByRole } = renderWithTooltips(AssetViewerNavBar, { asset, ...additionalProps });
      const names = toolbarNames(getByRole('toolbar', { name: 'frameleaf_viewer_actions' }));

      expect(names).toContain('restore');
      expect(names).toContain('frameleaf_viewer_delete_permanently');
      expect(names).not.toContain('frameleaf_viewer_move_to_trash');
      expect(names).not.toContain('frameleaf_viewer_add_to_favorites');
      expect(names.some((name) => name?.startsWith('frameleaf_viewer_rating_label'))).toBe(false);
      expect(getByRole('menuitem', { name: 'frameleaf_viewer_delete_permanently' })).toBeInTheDocument();
      expect(getByRole('menuitem', { name: 'restore' })).toBeInTheDocument();
    });

    it('keeps no star in the top row beside the heart (FL-707 item 14)', () => {
      const ownerId = 'id-of-the-user';
      signIn(ownerId);
      const asset = assetFactory.build({ ownerId, isTrashed: false, type: AssetTypeEnum.Image });

      const { queryByTestId } = renderWithTooltips(AssetViewerNavBar, { asset, ...additionalProps });
      expect(queryByTestId('viewer-rating-button')).not.toBeInTheDocument();
    });

    it('plays a Live Photo from the on-photo badge, not the toolbar (V-16)', () => {
      const ownerId = 'id-of-the-user';
      signIn(ownerId);
      const asset = assetFactory.build({
        ownerId,
        isTrashed: false,
        type: AssetTypeEnum.Image,
        livePhotoVideoId: 'motion-id',
      });

      const { queryByLabelText } = renderWithTooltips(AssetViewerNavBar, { asset, ...additionalProps });
      expect(queryByLabelText('play_motion_photo')).not.toBeInTheDocument();
    });

    it('uses the template labels and offers the slideshow settings in the Viewer group (V-7, V-11)', async () => {
      const ownerId = 'id-of-the-user';
      signIn(ownerId);
      const asset = assetFactory.build({
        ownerId,
        isTrashed: false,
        type: AssetTypeEnum.Image,
        visibility: AssetVisibility.Timeline,
      });
      const stack = {
        id: 'stack-id',
        primaryAssetId: 'other-id',
        assets: [assetFactory.build({ id: 'other-id', ownerId }), asset],
      };

      const { getByRole, queryByRole } = renderWithTooltips(AssetViewerNavBar, {
        asset,
        stack,
        canNavigateCollection: true,
        ...additionalProps,
      });

      await fireEvent.click(getByRole('menuitem', { name: 'frameleaf_viewer_group_stack' }));
      expect(getByRole('menuitem', { name: 'frameleaf_viewer_menu_keep_this' })).toBeInTheDocument();
      expect(getByRole('menuitem', { name: 'frameleaf_viewer_menu_set_stack_primary' })).toBeInTheDocument();
      expect(getByRole('menuitem', { name: 'frameleaf_viewer_menu_unstack' })).toBeInTheDocument();
      // An item that is already stacked is not offered Add to stack.
      expect(queryByRole('menuitem', { name: 'frameleaf_viewer_menu_add_to_stack' })).not.toBeInTheDocument();
      await fireEvent.click(getByRole('menuitem', { name: 'frameleaf_viewer_group_viewer' }));
      expect(getByRole('menuitem', { name: 'frameleaf_viewer_slideshow_settings' })).toBeInTheDocument();
      // V-10: tagging and the video source leave the menu for the information panel and the footer.
      expect(queryByRole('menuitem', { name: 'add_tag' })).not.toBeInTheDocument();
      expect(queryByRole('menuitem', { name: 'play_original_video' })).not.toBeInTheDocument();
    });

    it('opens the slideshow settings from the menu', async () => {
      const ownerId = 'id-of-the-user';
      signIn(ownerId);
      const asset = assetFactory.build({
        ownerId,
        isTrashed: false,
        type: AssetTypeEnum.Image,
        visibility: AssetVisibility.Timeline,
      });

      const { getByRole } = renderWithTooltips(AssetViewerNavBar, {
        asset,
        canNavigateCollection: true,
        ...additionalProps,
      });
      await fireEvent.click(getByRole('menuitem', { name: 'frameleaf_viewer_group_viewer' }));
      await fireEvent.click(getByRole('menuitem', { name: 'frameleaf_viewer_slideshow_settings' }));
      expect(get(slideshowStore.settingsOpen)).toBe(true);
      await slideshowStore.closeSettings({ restoreFocus: false });
    });
  });
}

describe('AssetViewerNavBar', assetViewerNavBarSuite);

function resetNavBarState() {
  assetViewerManager.closeEditor();
  authManager.reset();
}

function createNavBarCallbacks() {
  return {
    preAction: () => {},
    onAction: () => {},
    onClose: () => {},
    isPlayingOriginalVideo: false,
    setPlayOriginalVideo: () => {},
  };
}

function installNavBarBrowserStubs() {
  Element.prototype.animate = vi.fn(() => ({ cancel: () => {} })) as unknown as typeof Element.prototype.animate;
  vi.stubGlobal('ResizeObserver', createResizeObserverStub());
}
