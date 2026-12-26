import { render } from '@testing-library/svelte';
import { LibrarySessionStore } from '$lib/frameleaf/library-session.svelte';
import type { TimelineAsset } from '$lib/managers/timeline-manager/types';
import { timelineAssetFactory } from '@test-data/factories/asset-factory';
import ResultsView from './ResultsView.svelte';

const mocks = vi.hoisted(() => ({
  openContextMenu: vi.fn(),
  grid: undefined as { onContextMenu?: (asset: TimelineAsset, event: MouseEvent) => void } | undefined,
}));

vi.mock('$lib/components/frameleaf/AssetGrid.svelte', () => ({
  default: (_anchor: unknown, props: NonNullable<typeof mocks.grid>) => {
    mocks.grid = props;
  },
}));
vi.mock('$lib/components/frameleaf/SelectionBar.svelte', () => ({
  default: () => ({ openContextMenu: mocks.openContextMenu }),
}));

describe('right-clicking a photo in a list of results', () => {
  const [first, second] = timelineAssetFactory.buildList(2);

  beforeEach(() => mocks.openContextMenu.mockClear());

  it('selects the photo and opens the actions at the pointer, keeping a selection it is part of', async () => {
    const session = new LibrarySessionStore();
    render(ResultsView, { assets: [first, second], session, onOpen: vi.fn() });

    mocks.grid!.onContextMenu!(first, new MouseEvent('contextmenu', { clientX: 10, clientY: 20 }));
    await vi.waitFor(() => expect(mocks.openContextMenu).toHaveBeenCalledWith(10, 20));
    expect(session.selection).toEqual([first.id]);

    session.selectAll([first.id, second.id]);
    mocks.grid!.onContextMenu!(second, new MouseEvent('contextmenu'));
    expect(session.selection).toEqual([first.id, second.id]);
  });

  it.each([{ noSelectionBar: true }, { selectionMode: true }])('offers no menu with %o', (props) => {
    render(ResultsView, { assets: [first], session: new LibrarySessionStore(), onOpen: vi.fn(), ...props });
    expect(mocks.grid!.onContextMenu).toBeUndefined();
  });
});
