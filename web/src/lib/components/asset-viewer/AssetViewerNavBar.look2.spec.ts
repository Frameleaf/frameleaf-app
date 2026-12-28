import { AssetTypeEnum, AssetVisibility, LookDesign, LookView, type LookResponse } from '@frameleaf/sdk';
import { fireEvent } from '@testing-library/svelte';
import { getResizeObserverMock } from '$lib/__mocks__/resize-observer.mock';
import { sdkMock } from '$lib/__mocks__/sdk.mock';
import { authManager } from '$lib/managers/auth-manager.svelte';
import { CastDestinationType, castManager } from '$lib/managers/cast-manager.svelte';
import { setSharedLink } from '$lib/utils';
import { renderWithTooltips } from '$tests/helpers';
import { assetFactory } from '@test-data/factories/asset-factory';
import { preferencesFactory } from '@test-data/factories/preferences-factory';
import { sharedLinkFactory } from '@test-data/factories/shared-link-factory';
import { userAdminFactory } from '@test-data/factories/user-factory';
import AssetViewerNavBar from './AssetViewerNavBar.svelte';

vi.mock(import('$lib/managers/feature-flags-manager.svelte'), () => ({
  featureFlagsManager: { value: { smartSearch: true, trash: true } } as never,
}));

/** FL-2490: Everyday keeps the bar short, and what leaves it is in More. A Locked item is never cast. */
describe('the viewer bar in Frameleaf 2.0', () => {
  const asset = assetFactory.build({
    ownerId: 'owner',
    isTrashed: false,
    isFavorite: false,
    type: AssetTypeEnum.Image,
  });
  const props = {
    preAction: () => {},
    onAction: () => {},
    onClose: () => {},
    isPlayingOriginalVideo: false,
    setPlayOriginalVideo: () => {},
    onToggleFullscreen: () => {},
  };
  const wear = (design: LookDesign, view: LookView) =>
    authManager.setPreferences({
      ...preferencesFactory.build({ cast: { gCastEnabled: true } }),
      look: { design, view, used: [] } as unknown as LookResponse,
    });
  const named = () =>
    [...document.querySelectorAll('button, a')].map((node) => node.getAttribute('aria-label') ?? '').filter(Boolean);
  const FOLDED = ['frameleaf_viewer_enter_fullscreen', 'copy_to_clipboard'];

  beforeEach(() => {
    Element.prototype.animate = vi.fn(() => ({ cancel: () => {} })) as never;
    vi.stubGlobal('ResizeObserver', getResizeObserverMock());
    sdkMock.getAllAlbums.mockResolvedValue([]);
    authManager.setUser(userAdminFactory.build({ id: 'owner' }));
    setSharedLink(undefined);
  });
  afterEach(() => {
    vi.restoreAllMocks();
    castManager.availableDestinations = [];
    vi.unstubAllGlobals();
    setSharedLink(undefined);
    authManager.reset();
  });

  it('has every tool of the classic bar in Advanced', () => {
    wear(LookDesign.Classic, LookView.Everyday);
    const classic = renderWithTooltips(AssetViewerNavBar, { asset, ...props });
    const before = named();
    classic.unmount();
    wear(LookDesign.V2, LookView.Advanced);
    renderWithTooltips(AssetViewerNavBar, { asset, ...props });
    expect([...named()].toSorted()).toEqual([...before].toSorted());
  });

  it('keeps favorite, share, trash and More on the Everyday bar and puts full screen in More', async () => {
    wear(LookDesign.V2, LookView.Everyday);
    const view = renderWithTooltips(AssetViewerNavBar, { asset, ...props });
    const shown = named();
    for (const label of FOLDED) {
      expect(shown).not.toContain(label);
    }
    for (const label of ['frameleaf_viewer_add_to_favorites', 'share', 'frameleaf_viewer_move_to_trash']) {
      expect(shown).toContain(label);
    }
    await fireEvent.click(view.getByRole('button', { name: 'frameleaf_viewer_more_actions' }));
    await fireEvent.click(await view.findByRole('menuitem', { name: 'frameleaf_viewer_group_viewer' }));
    expect(document.querySelector('[role="menu"]')).toHaveTextContent(/fullscreen/i);
  });

  it('gives a shared-link visitor every tool they have today', () => {
    setSharedLink(sharedLinkFactory.build({ allowDownload: true, showMetadata: true }));
    wear(LookDesign.Classic, LookView.Everyday);
    const classic = renderWithTooltips(AssetViewerNavBar, { asset, ...props });
    const before = named();
    classic.unmount();
    wear(LookDesign.V2, LookView.Everyday);
    renderWithTooltips(AssetViewerNavBar, { asset, ...props });
    expect([...named()].toSorted()).toEqual([...before].toSorted());
  });

  it.each([LookDesign.Classic, LookDesign.V2])('never offers casting for a Locked item (%s)', (design) => {
    castManager.availableDestinations = [{ type: CastDestinationType.GCAST, isAvailable: true }] as never;
    wear(design, LookView.Advanced);
    const open = renderWithTooltips(AssetViewerNavBar, { asset, ...props });
    expect(named()).toContain('cast');
    open.unmount();
    renderWithTooltips(AssetViewerNavBar, { asset: { ...asset, visibility: AssetVisibility.Locked }, ...props });
    expect(named()).not.toContain('cast');
  });
});
