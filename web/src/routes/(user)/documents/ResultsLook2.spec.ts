import { AssetVisibility, LookDesign, LookView } from '@frameleaf/sdk';
import { render, screen, waitFor } from '@testing-library/svelte';
import { sdkMock } from '$lib/__mocks__/sdk.mock';
import { look } from '$lib/frameleaf/look.svelte';
import { authManager } from '$lib/managers/auth-manager.svelte';
import { assetFactory } from '@test-data/factories/asset-factory';
import { preferencesFactory } from '@test-data/factories/preferences-factory';
import { userAdminFactory } from '@test-data/factories/user-factory';
import WildlifePage from '../wildlife/[[photos=photos]]/[[assetId=id]]/+page.svelte';
import DocumentsPage from './[[photos=photos]]/[[assetId=id]]/+page.svelte';

vi.mock('$lib/components/layouts/UserPageLayout.svelte', async () => ({
  default: (await import('@test-data/components/MockText.svelte')).default,
}));
vi.mock('$lib/components/frameleaf/ResultsView.svelte', async () => ({
  default: (await import('@test-data/components/MockText.svelte')).default,
}));

/**
 * FL-2492: Documents and Wildlife are the pages whose markup differs in 2.0 (a photo leads the Everyday page), so
 * each says and offers exactly what the classic one does. No message is loaded: what is on the page is its keys.
 */
const LOOKS = [
  { design: LookDesign.Classic, view: LookView.Everyday },
  { design: LookDesign.V2, view: LookView.Everyday },
  { design: LookDesign.V2, view: LookView.Advanced },
];
const words = () => {
  const found = new Set<string>();
  for (const element of document.querySelectorAll('.frameleaf *')) {
    for (const node of element.childNodes) {
      if (node.nodeType === Node.TEXT_NODE && node.textContent?.trim()) {
        found.add(node.textContent.trim().toLowerCase());
      }
    }
    for (const name of ['aria-label', 'placeholder', 'title']) {
      found.add(element.getAttribute(name)?.toLowerCase() ?? '');
    }
  }
  return [...found].sort();
};
const pages = {
  documents: () => render(DocumentsPage, { data: { query: '', asset: undefined, meta: { title: '' } } as never }),
  wildlife: () =>
    render(WildlifePage, { data: { name: 'Elk', group: undefined, asset: undefined, meta: { title: '' } } as never }),
};

describe('Documents and Wildlife in Frameleaf 2.0', () => {
  const locked = assetFactory.build({ visibility: AssetVisibility.Locked, isTrashed: false });
  const open = assetFactory.build({ visibility: AssetVisibility.Timeline, isTrashed: false });
  const holds = (assets: (typeof open)[]) => {
    sdkMock.searchDocuments.mockResolvedValue({ items: assets, nextPage: null, total: assets.length });
    sdkMock.getWildlifeAssets.mockResolvedValue({
      assetIds: assets.map(({ id }) => id),
      nextPage: null,
      total: assets.length,
    });
    sdkMock.getAssetsInfo.mockResolvedValue({ assets } as never);
  };
  beforeEach(() => {
    authManager.setUser(userAdminFactory.build());
    sdkMock.getAssetThumbnailPath.mockImplementation((id) => `/assets/${id}/thumbnail`);
    const preferences = preferencesFactory.build();
    authManager.setPreferences(preferences);
    sdkMock.updateMyPreferences.mockImplementation(({ userPreferencesUpdateDto }) =>
      Promise.resolve({ ...preferences, look: { ...preferences.look, ...userPreferencesUpdateDto.look } } as never),
    );
  });
  afterEach(async () => {
    await look.set({ design: LookDesign.Classic });
    authManager.reset();
  });

  describe.each(Object.keys(pages) as (keyof typeof pages)[])('%s', (name) => {
    it.each([
      ['with photos', [locked, open]],
      ['empty', []],
    ])('says and offers the same in every look, %s', async (_, assets) => {
      holds(assets);
      const said: string[][] = [];
      for (const settings of LOOKS) {
        await look.set(settings);
        await look.loadShell();
        const { unmount } = pages[name]();
        await screen.findByRole('heading', { level: 1 }, { timeout: 20_000 });
        await waitFor(() => expect(document.querySelector('[aria-busy="true"]')).toBeNull());
        await waitFor(() =>
          expect(sdkMock[name === 'documents' ? 'searchDocuments' : 'getWildlifeAssets']).toHaveBeenCalled(),
        );
        const leads = !!document.querySelector('.fl2-cover-title');
        expect(leads).toBe(settings.design === LookDesign.V2 && settings.view === LookView.Everyday);
        said.push(words());
        unmount();
      }
      expect(said[0].length).toBeGreaterThan(3);
      expect(said[1]).toEqual(said[0]);
      expect(said[2]).toEqual(said[0]);
    });

    it('never leads with a Locked photo', async () => {
      await look.set({ design: LookDesign.V2, view: LookView.Everyday });
      await look.loadShell();
      holds([locked, open]);
      const { unmount } = pages[name]();
      await waitFor(() => expect(document.querySelector('.fl2-cover img')).not.toBeNull(), { timeout: 20_000 });
      expect(document.querySelector('.fl2-cover img')?.getAttribute('src')).toContain(open.id);
      unmount();

      holds([locked]);
      pages[name]();
      await screen.findByRole('heading', { level: 1 });
      expect(document.querySelector('.fl2-cover')).toBeNull();
    });
  });
});
