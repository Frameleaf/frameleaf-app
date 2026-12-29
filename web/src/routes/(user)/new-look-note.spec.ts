import { cleanup, render, screen } from '@testing-library/svelte';
import { look } from '$lib/frameleaf/look.svelte';
import { assetViewerManager } from '$lib/managers/asset-viewer-manager.svelte';
import Layout from './+layout.svelte';

const state = vi.hoisted(() => ({
  page: { route: { id: '' }, url: new URL('http://localhost/photos'), data: {}, params: {} },
}));

vi.mock('$app/state', () => ({ page: state.page, navigating: {} }));
vi.mock('$app/navigation', () => ({ afterNavigate: vi.fn(), beforeNavigate: vi.fn(), goto: vi.fn() }));
vi.mock('$lib/components/layouts/UserShell.svelte', () => ({ default: () => {} }));

/** FL-2499: where the pages inside the app shell show the note about the new look. */
describe('the note about the new look in the app shell', () => {
  const note = () => screen.queryByRole('dialog', { name: 'frameleaf_look_note_title' });
  const open = async (route: string) => {
    state.page.route.id = route;
    render(Layout);
    await import('$lib/components/frameleaf/look2/NewLookNote.svelte');
    await new Promise((resolve) => setTimeout(resolve, 20));
  };

  beforeEach(() => {
    vi.spyOn(look, 'noteDue', 'get').mockReturnValue(true);
  });
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it('shows on a page of the library', async () => {
    await open('/(user)/photos/[[assetId=id]]');
    expect(note()).not.toBeNull();
  });

  it.each(['/(user)/share/[key]/[[photos=photos]]/[[assetId=id]]', '/(user)/s/[slug]/[[photos=photos]]/[[assetId=id]]'])(
    'never on a shared link, also for someone signed in: %s',
    async (route) => {
      await open(route);
      expect(note()).toBeNull();
    },
  );

  it('waits until an open photo is closed', async () => {
    vi.spyOn(assetViewerManager, 'isViewing', 'get').mockReturnValue(true);
    await open('/(user)/photos/[[assetId=id]]');
    expect(note()).toBeNull();
  });
});
