import { SharedLinkType } from '@frameleaf/sdk';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/svelte';
import { tick } from 'svelte';
import { addMessages } from 'svelte-i18n';
import { sdkMock } from '$lib/__mocks__/sdk.mock';
import { dockLift } from '$lib/frameleaf/panel-dock.svelte';
import { featureFlagsManager } from '$lib/managers/feature-flags-manager.svelte';
import { handleCreateSharedLink } from '$lib/services/shared-link.service';
import en from '../../../../../i18n/en.json';
// loaded when it opens; loaded here first so a slow run does not outlast findByRole
import './PreservationExportDialog.svelte';
import SelectionBar from './SelectionBar.svelte';

vi.mock('$lib/services/shared-link.service', () => ({
  asDirectImageUrl: (link: { directUrl?: string | null }) =>
    link.directUrl ? `https://frameleaf.local${link.directUrl}` : '',
  asUrl: () => 'https://frameleaf.local/s/test',
  handleCreateSharedLink: vi.fn().mockResolvedValue(true),
  handleUpdateSharedLink: vi.fn(),
}));

// The shared link form reads the person's own links when it opens, to say whether a custom address is free.
beforeEach(() => {
  sdkMock.getAllSharedLinks.mockResolvedValue([]);
});

it('shares every explicitly selected ID after part of the selection leaves the loaded window', async () => {
  addMessages('dev', en);
  render(SelectionBar, {
    props: {
      count: 2,
      assets: [{ id: 'loaded', ownerId: 'me' }],
      selectedIds: ['loaded', 'offscreen'],
      context: { currentUserId: 'me' },
      onAction: vi.fn(),
      onClear: vi.fn(),
    },
  });

  await fireEvent.click(screen.getByRole('button', { name: en.frameleaf_bulk_create_shared_link }));
  expect(sdkMock.getAllSharedLinks).toHaveBeenCalledWith({});
  await fireEvent.click(screen.getByRole('button', { name: en.create_link }));

  expect(handleCreateSharedLink).toHaveBeenCalledWith(
    expect.objectContaining({ type: SharedLinkType.Individual, assetIds: ['loaded', 'offscreen'] }),
    expect.objectContaining({ onSlugTaken: expect.any(Function) }),
  );
});

it('lifts the transfer dock only while a selection is open', async () => {
  addMessages('dev', en);
  const props = { count: 1, assets: [], selectedIds: ['one'], onAction: vi.fn(), onClear: vi.fn() };
  const { rerender, unmount } = render(SelectionBar, { props });
  expect(dockLift.selections).toBe(1);

  await rerender({ ...props, count: 0, selectedIds: [] });
  expect(dockLift.selections).toBe(0);

  await rerender(props);
  unmount();
  expect(dockLift.selections).toBe(0);
});

it('opens the preservation export on the selection and says what was left out (FL-74)', async () => {
  addMessages('dev', en);
  const onAction = vi.fn();
  render(SelectionBar, {
    props: {
      count: 3,
      assets: [
        { id: 'mine', ownerId: 'me' },
        { id: 'partner', ownerId: 'partner' },
      ],
      selectedIds: ['mine', 'partner', 'offscreen'],
      context: { currentUserId: 'me' },
      onAction,
      onClear: vi.fn(),
    },
  });

  await fireEvent.click(screen.getByRole('button', { name: en.frameleaf_selection_more_actions }));
  await fireEvent.click(screen.getByRole('menuitem', { name: en.frameleaf_bulk_export_preservation }));

  const dialog = await screen.findByRole('dialog', { name: en.frameleaf_preservation_export_title });
  expect(within(dialog).getByRole('button', { name: en.frameleaf_preservation_scope_selection })).toHaveAttribute(
    'aria-pressed',
    'true',
  );
  expect(within(dialog).getByText('2 selected items of yours')).toBeInTheDocument();
  expect(within(dialog).getByText('1 selected item belongs to someone else and is left out.')).toBeInTheDocument();
  expect(onAction).not.toHaveBeenCalled();
});

it('adds straight to the album photos are being picked for, named on the button (FL-2121)', async () => {
  addMessages('dev', en);
  const onAction = vi.fn();
  render(SelectionBar, {
    props: {
      count: 1,
      assets: [{ id: 'one', ownerId: 'me' }],
      context: { currentUserId: 'me', addTo: { id: 'trip', name: 'Weekend trip' } },
      onAction,
      onClear: vi.fn(),
    },
  });

  await fireEvent.click(screen.getByRole('button', { name: 'Add to Weekend trip' }));
  expect(onAction).toHaveBeenCalledWith('add-to-album', { albumId: 'trip' });
  expect(screen.queryByRole('dialog')).toBeNull();
});

describe('one toolbar while selecting (September 24)', () => {
  const baseProps = () => ({
    count: 2,
    assets: [
      { id: 'a', ownerId: 'me' },
      { id: 'b', ownerId: 'me' },
    ],
    context: { currentUserId: 'me' },
    onAction: vi.fn(),
    onClear: vi.fn(),
  });

  it('puts the everyday bulk actions ahead of the page actions, none of them filled', () => {
    addMessages('dev', en);
    const compare = vi.fn();
    const { container } = render(SelectionBar, {
      props: {
        ...baseProps(),
        leading: [
          { id: 'compare', label: 'Compare', icon: 'M0 0', onClick: compare },
          { id: 'studio', label: 'Open in Studio', icon: 'M0 0', onClick: vi.fn() },
        ],
      },
    });

    const actions = [
      ...container.querySelectorAll<HTMLButtonElement>(':scope .actions > button, :scope .actions .more > button'),
    ];
    // FL-1391 B2: Favorite, Add to album, Share link, Download, Delete, then the page's tools, then More.
    expect(actions.map((button) => button.getAttribute('aria-label'))).toEqual([
      en.frameleaf_bulk_favorite,
      en.frameleaf_bulk_add_to_album,
      en.frameleaf_bulk_create_shared_link,
      en.frameleaf_bulk_download,
      en.frameleaf_bulk_delete,
      // FL-1082: Create, on the person's own photos
      en.frameleaf_create_title,
      'Compare',
      'Open in Studio',
      en.frameleaf_selection_more_actions,
    ]);
    expect(
      container.querySelector(
        ':scope .actions > .divider + [data-testid="selection-create"] + [data-testid="selection-leading-compare"]',
      ),
    ).not.toBeNull();
    const favorite = screen.getByRole('button', { name: en.frameleaf_bulk_favorite });
    expect(favorite).toHaveClass('icon-only');
    expect(favorite).not.toHaveClass('is-labelled');
    expect(favorite).toHaveAttribute('title', en.frameleaf_bulk_favorite);
    expect(screen.getByRole('button', { name: en.frameleaf_bulk_add_to_album })).toHaveClass('is-labelled');
    expect(screen.getByRole('button', { name: en.frameleaf_bulk_create_shared_link })).toHaveClass('is-labelled');
  });

  it('names the actions only while the capsule fits on one line (FL-1391 B2)', async () => {
    addMessages('dev', en);
    let observed = () => {};
    vi.stubGlobal(
      'ResizeObserver',
      class {
        constructor(callback: () => void) {
          observed = callback;
        }
        observe() {}
        disconnect() {}
      },
    );
    try {
      const { container, rerender } = render(SelectionBar, {
        props: { ...baseProps(), leading: [{ id: 'compare', label: 'Compare', icon: 'M0 0', onClick: vi.fn() }] },
      });
      const pill = container.querySelector('.pill')!;
      const layout = { barWidth: 1000, actionsTop: 0 };
      const measure = (selector: string, property: string, get: () => number) =>
        Object.defineProperty(container.querySelector(selector)!, property, { configurable: true, get });
      measure('.selection-bar', 'clientWidth', () => layout.barWidth);
      measure('.count', 'offsetHeight', () => 44);
      measure('.actions', 'offsetTop', () => layout.actionsTop);
      const resize = async () => {
        observed();
        await tick();
      };

      await resize();
      expect(pill).not.toHaveClass('is-compact');

      // The action row dropped under the count: the names go.
      layout.actionsTop = 50;
      await resize();
      expect(pill).toHaveClass('is-compact');

      // As icons it fits again, but the names stay away until the bar is wider than it was.
      layout.actionsTop = 0;
      await resize();
      expect(pill).toHaveClass('is-compact');
      layout.barWidth = 1200;
      await resize();
      expect(pill).not.toHaveClass('is-compact');

      // A different count changes what has to fit, so the names are tried again, and measured
      // once drawn without waiting for a resize.
      layout.actionsTop = 50;
      await resize();
      expect(pill).toHaveClass('is-compact');
      await rerender({ count: 3 });
      await tick();
      expect(pill).toHaveClass('is-compact');
      layout.actionsTop = 0;
      await rerender({ count: 4 });
      await tick();
      expect(pill).not.toHaveClass('is-compact');
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('runs a page action and keeps a disabled one inert', async () => {
    addMessages('dev', en);
    const compare = vi.fn();
    const edit = vi.fn();
    render(SelectionBar, {
      props: {
        ...baseProps(),
        leading: [
          { id: 'compare', label: 'Compare', icon: 'M0 0', onClick: compare },
          { id: 'quick-edit', label: 'Quick edit', icon: 'M0 0', onClick: edit, disabled: true },
        ],
      },
    });

    await fireEvent.click(screen.getByRole('button', { name: 'Compare' }));
    await fireEvent.click(screen.getByRole('button', { name: 'Quick edit' }));

    expect(compare).toHaveBeenCalledOnce();
    expect(edit).not.toHaveBeenCalled();
  });

  it('keeps bulk action labels when the page has no actions of its own', () => {
    addMessages('dev', en);
    render(SelectionBar, { props: baseProps() });

    expect(screen.getByRole('button', { name: en.frameleaf_bulk_favorite })).not.toHaveClass('icon-only');
  });
});

describe('actions started from the library keys and tiles (FL-33, T-5)', () => {
  it('asks before a Locked item is deleted permanently, and reports a cancel', async () => {
    addMessages('dev', en);
    const onAction = vi.fn();
    const onDialogSettled = vi.fn();
    const { component } = render(SelectionBar, {
      props: {
        count: 1,
        assets: [{ id: 'a', ownerId: 'me', isLocked: true }],
        context: { currentUserId: 'me', locked: true },
        onAction,
        onClear: vi.fn(),
        onDialogSettled,
      },
    });

    component.performAction('delete-permanently');
    const dialog = await screen.findByRole('dialog', { name: en.frameleaf_bulk_delete_permanently });
    expect(onAction).not.toHaveBeenCalled();

    await fireEvent.click(within(dialog).getAllByRole('button', { name: en.cancel }).at(-1)!);
    await vi.waitFor(() => expect(onDialogSettled).toHaveBeenCalledWith('delete-permanently', false));
    expect(onAction).not.toHaveBeenCalled();

    component.performAction('delete-permanently');
    const again = await screen.findByRole('dialog', { name: en.frameleaf_bulk_delete_permanently });
    await fireEvent.click(within(again).getByRole('button', { name: en.frameleaf_bulk_delete_permanently }));
    expect(onAction).toHaveBeenCalledWith('delete-permanently', undefined);
    expect(onDialogSettled).toHaveBeenLastCalledWith('delete-permanently', true);
  });

  it('asks before Delete when the server has no trash, from the key too (FL-529)', async () => {
    addMessages('dev', en);
    sdkMock.getServerFeatures.mockResolvedValue({ trash: false } as Awaited<
      ReturnType<typeof sdkMock.getServerFeatures>
    >);
    await featureFlagsManager.init();
    const onAction = vi.fn();
    render(SelectionBar, {
      props: {
        count: 1,
        assets: [{ id: 'a', ownerId: 'me' }],
        context: { currentUserId: 'me' },
        onAction,
        onClear: vi.fn(),
      },
    });

    await fireEvent.keyDown(document, { key: 'Delete' });
    const dialog = await screen.findByRole('dialog', { name: en.frameleaf_bulk_delete_permanently });
    expect(onAction).not.toHaveBeenCalled();
    await fireEvent.click(within(dialog).getByRole('button', { name: en.frameleaf_bulk_delete_permanently }));
    expect(onAction).toHaveBeenCalledWith('delete-permanently', undefined);
    sdkMock.getServerFeatures.mockResolvedValue({ trash: true } as Awaited<
      ReturnType<typeof sdkMock.getServerFeatures>
    >);
    await featureFlagsManager.init();
  });

  it('never runs an action the bar does not offer (favorite on the Locked page)', () => {
    const onAction = vi.fn();
    const { component } = render(SelectionBar, {
      props: {
        count: 1,
        assets: [{ id: 'a', ownerId: 'me', isLocked: true }],
        context: { currentUserId: 'me', locked: true },
        onAction,
        onClear: vi.fn(),
      },
    });
    component.performAction('favorite');
    expect(onAction).not.toHaveBeenCalled();
  });
});

it('opens the approved right-click list at the pointer: the bar’s actions, the edits, Lock and Archive, Delete last', async () => {
  addMessages('dev', en);
  const onAction = vi.fn();
  const { component } = render(SelectionBar, {
    props: {
      count: 1,
      assets: [{ id: 'mine', ownerId: 'me' }],
      context: { currentUserId: 'me', canSendCopy: true },
      leading: [
        { id: 'compare', label: 'Compare', icon: '', disabled: true, onClick: vi.fn() },
        { id: 'studio', label: 'Open in Studio', icon: '', onClick: vi.fn() },
      ],
      onAction,
      onClear: vi.fn(),
    },
  });

  component.openContextMenu(40, 40);
  const menu = await screen.findByTestId('selection-context-menu');
  expect(
    within(menu)
      .getAllByRole('menuitem')
      .map((item) => item.textContent?.trim()),
  ).toEqual([
    'Open in Studio',
    en.frameleaf_bulk_favorite,
    en.frameleaf_bulk_add_to_album,
    en.frameleaf_bulk_create_shared_link,
    en.frameleaf_bulk_download,
    en.frameleaf_bulk_tag,
    en.frameleaf_bulk_change_date,
    en.frameleaf_bulk_change_location,
    en.frameleaf_bulk_change_description,
    en.frameleaf_bulk_mark_sensitive,
    en.frameleaf_bulk_archive,
    en.frameleaf_bulk_delete,
  ]);
  await fireEvent.click(within(menu).getByRole('menuitem', { name: en.frameleaf_bulk_download }));
  expect(onAction).toHaveBeenCalledWith('download');
  component.openContextMenu(40, 40);
  await fireEvent.click(
    within(await screen.findByTestId('selection-context-menu')).getByRole('menuitem', {
      name: en.frameleaf_bulk_mark_sensitive,
    }),
  );
  expect(onAction).toHaveBeenCalledWith('mark-sensitive');
});

it.each([
  ['opens down where there is room', 100, 100],
  ['flips up from a pointer low in the window', 850, 250],
  ['moves up only as far as it must when it fits neither way', 450, 292],
])('%s, so nothing is cut off (FL-2126)', async (_, pointer, top) => {
  vi.stubGlobal('innerHeight', 900);
  const height = vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockReturnValue(600);
  try {
    const { component } = render(SelectionBar, {
      props: {
        count: 1,
        assets: [{ id: 'mine', ownerId: 'me' }],
        context: { currentUserId: 'me' },
        onAction: vi.fn(),
        onClear: vi.fn(),
      },
    });
    component.openContextMenu(40, pointer);
    const menu = await screen.findByTestId('selection-context-menu');
    await waitFor(() => expect(menu.style.top).toBe(`${top}px`));
  } finally {
    height.mockRestore();
    vi.unstubAllGlobals();
  }
});

it('leaves the editors out of the right-click menu for a multiple selection', async () => {
  addMessages('dev', en);
  const { component } = render(SelectionBar, {
    props: {
      count: 2,
      assets: [
        { id: 'one', ownerId: 'me' },
        { id: 'two', ownerId: 'me' },
      ],
      context: { currentUserId: 'me' },
      leading: [
        { id: 'compare', label: 'Compare', icon: '', onClick: vi.fn() },
        { id: 'quick-edit', label: 'Quick edit', icon: '', onClick: vi.fn() },
        { id: 'studio', label: 'Open in Studio', icon: '', onClick: vi.fn() },
      ],
      onAction: vi.fn(),
      onClear: vi.fn(),
    },
  });

  component.openContextMenu(40, 40);
  const menu = await screen.findByTestId('selection-context-menu');
  expect(
    within(menu)
      .getAllByRole('menuitem')
      .map((item) => item.textContent?.trim()),
  ).toEqual([
    'Compare',
    en.frameleaf_bulk_favorite,
    en.frameleaf_bulk_add_to_album,
    en.frameleaf_bulk_create_shared_link,
    en.frameleaf_bulk_download,
    en.frameleaf_bulk_tag,
    en.frameleaf_bulk_change_date,
    en.frameleaf_bulk_change_location,
    en.frameleaf_bulk_change_description,
    en.frameleaf_bulk_mark_sensitive,
    en.frameleaf_bulk_archive,
    en.frameleaf_bulk_stack,
    en.frameleaf_bulk_delete,
  ]);
});

describe('Create in the selection bar (FL-1082)', () => {
  const props = (context: Record<string, unknown>) => ({
    count: 1,
    assets: [{ id: 'mine', ownerId: 'me', isVideo: false, isTrashed: false }],
    selectedIds: ['mine'],
    context: { currentUserId: 'me', ...context },
    onAction: vi.fn(),
    onClear: vi.fn(),
  });

  it('offers Create on the person’s own photo, and never in the trash', async () => {
    addMessages('dev', en);
    const { rerender } = render(SelectionBar, { props: props({}) });
    expect(screen.getByTestId('selection-create')).toBeInTheDocument();

    await rerender(props({ trash: true }));
    expect(screen.queryByTestId('selection-create')).not.toBeInTheDocument();
  });

  it('hides Create when the selection holds someone else’s item, as in a shared album', () => {
    addMessages('dev', en);
    render(SelectionBar, {
      props: {
        ...props({}),
        count: 2,
        assets: [
          { id: 'mine', ownerId: 'me', isVideo: false, isTrashed: false },
          { id: 'theirs', ownerId: 'partner', isVideo: false, isTrashed: false },
        ],
        selectedIds: ['mine', 'theirs'],
      },
    });
    expect(screen.queryByTestId('selection-create')).not.toBeInTheDocument();
  });
});
