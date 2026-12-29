import { LookDesign, LookView } from '@frameleaf/sdk';
import { render, screen } from '@testing-library/svelte';
import { sdkMock } from '$lib/__mocks__/sdk.mock';
import { look } from '$lib/frameleaf/look.svelte';
import { authManager } from '$lib/managers/auth-manager.svelte';
import { preferencesFactory } from '@test-data/factories/preferences-factory';
import { userAdminFactory } from '@test-data/factories/user-factory';
import WildlifePage from '../wildlife/[[photos=photos]]/[[assetId=id]]/+page.svelte';
import DocumentsPage from './[[photos=photos]]/[[assetId=id]]/+page.svelte';

const cover = vi.hoisted(() => ({ asked: 0 }));
vi.mock(
  '$lib/components/layouts/UserPageLayout.svelte',
  async () => await import('@test-data/mocks/PassThrough.mock.svelte'),
);
vi.mock(
  '$lib/components/frameleaf/ResultsView.svelte',
  async () => await import('@test-data/mocks/PassThrough.mock.svelte'),
);
vi.mock('$lib/components/frameleaf/look2/PageCover.svelte', () => {
  cover.asked++;
  throw new Error('the file did not arrive');
});

/** FL-2492: the photo that leads the 2.0 Everyday page is a file of its own; the page says what it is without it. */
describe('Documents and Wildlife while their cover loads, and without it', () => {
  beforeEach(async () => {
    authManager.setUser(userAdminFactory.build());
    const preferences = preferencesFactory.build();
    authManager.setPreferences(preferences);
    sdkMock.updateMyPreferences.mockImplementation(({ userPreferencesUpdateDto }) =>
      Promise.resolve({ ...preferences, look: { ...preferences.look, ...userPreferencesUpdateDto.look } } as never),
    );
    sdkMock.searchDocuments.mockResolvedValue({ items: [], nextPage: null, total: 0 });
    sdkMock.getWildlifeAssets.mockResolvedValue({ assetIds: [], nextPage: null, total: 0 });
    await look.set({ design: LookDesign.V2, view: LookView.Everyday });
    await look.loadShell();
  });
  afterEach(async () => {
    await look.set({ design: LookDesign.Classic });
    authManager.reset();
  });

  it.each([
    ['documents', DocumentsPage, { query: '' }, 'frameleaf_documents_title', 'frameleaf_documents_note'],
    ['wildlife', WildlifePage, { name: 'Elk' }, 'Elk', 'wildlife_results_note'],
  ] as const)('%s keeps its heading and explanation', async (_, Page, data, title, note) => {
    const asked = cover.asked;
    render(Page as never, { data: { asset: undefined, meta: { title: '' }, ...data } } as never);
    const says = () => {
      expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent(title);
      expect(screen.getByText(note)).toBeInTheDocument();
    };
    says();
    await vi.waitFor(() => expect(cover.asked).toBeGreaterThan(asked), { timeout: 20_000 });
    await new Promise((resolve) => setTimeout(resolve, 50));
    says();
  });
});
