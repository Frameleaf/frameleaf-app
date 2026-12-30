import type { FamilyTreeResponseDto } from '@frameleaf/sdk';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/svelte';
import { init, register, waitLocale } from 'svelte-i18n';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { getResizeObserverMock } from '$lib/__mocks__/resize-observer.mock';
import { sdkMock } from '$lib/__mocks__/sdk.mock';
import FamilyTree from '$lib/components/frameleaf/people/FamilyTree.svelte';
import { look } from '$lib/frameleaf/look.svelte';

const id = (digit: number) => `00000000-0000-4000-a000-00000000000${digit}`;
const [taylor, margaret, robert, jamie, emma, alex] = [1, 2, 3, 4, 5, 6].map((digit) => id(digit));

const node = (nodeId: string, name: string, generation: number, extra: object = {}) => ({
  id: nodeId,
  personId: nodeId,
  name,
  generation,
  birthDate: null,
  deathDate: null,
  hasThumbnail: true,
  isHidden: false,
  updatedAt: '2026-12-01T00:00:00.000Z',
  ...extra,
});

/** The FL-816 mock's family, as `GET /people/family-tree` answers for Taylor. */
const sample = (changes: Partial<FamilyTreeResponseDto> = {}): FamilyTreeResponseDto => ({
  rootId: taylor,
  selfId: taylor,
  truncated: false,
  nodes: [
    node(taylor, 'Taylor', 0, { birthDate: '1980-03-04' }),
    node(margaret, 'Margaret', -1, { birthDate: '1950-04-02', deathDate: '2020-01-01' }),
    node(robert, 'Robert', -1),
    node(jamie, 'Jamie', 0),
    node(emma, 'Emma', 1),
    node(alex, 'Alex', 0, { hasThumbnail: false }),
  ],
  edges: [
    { type: 'parent', from: margaret, to: taylor, role: 'mother' },
    { type: 'parent', from: robert, to: taylor, role: 'father' },
    { type: 'parent', from: margaret, to: alex, role: 'mother' },
    { type: 'parent', from: robert, to: alex, role: 'father' },
    { type: 'partner', from: margaret, to: robert },
    { type: 'partner', from: taylor, to: jamie },
    { type: 'parent', from: taylor, to: emma, role: 'father' },
    { type: 'parent', from: jamie, to: emma, role: 'parent' },
    { type: 'sibling', from: taylor, to: alex },
  ],
  ...changes,
});
const empty: FamilyTreeResponseDto = { rootId: null, selfId: null, nodes: [], edges: [], truncated: false };

const card = (name: string | RegExp) => screen.getByRole('link', { name });
const shown = () => waitFor(() => expect(screen.getByTestId('family-tree')).toBeTruthy());

describe('FamilyTree (FL-981)', () => {
  beforeAll(async () => {
    await init({ fallbackLocale: 'en-US' });
    register('en-US', () => import('$i18n/en.json'));
    await waitLocale('en-US');
    vi.stubGlobal('ResizeObserver', getResizeObserverMock());
    HTMLDialogElement.prototype.showModal ??= function (this: HTMLDialogElement) {
      this.open = true;
    };
    HTMLDialogElement.prototype.close ??= function (this: HTMLDialogElement) {
      this.open = false;
    };
  });

  beforeEach(() => {
    vi.resetAllMocks();
    sdkMock.getFamilyTree.mockResolvedValue(sample());
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.stubGlobal('ResizeObserver', getResizeObserverMock());
  });

  it('draws the generations as rows of people, as the mock does', async () => {
    render(FamilyTree);
    await shown();

    expect(sdkMock.getFamilyTree).toHaveBeenCalledWith({ rootId: undefined });
    expect(screen.getByRole('heading', { name: 'Family tree' })).toBeTruthy();
    expect(screen.getByText('6 people · 3 generations')).toBeTruthy();

    const rows = screen.getAllByRole('list');
    expect(rows.map((row) => row.getAttribute('aria-label'))).toEqual(['Parents', 'Your generation', 'Children']);
    expect(within(rows[0]).getAllByRole('link')).toHaveLength(2);
    // partners side by side, then the sibling
    expect(
      within(rows[1])
        .getAllByRole('link')
        .map((link) => link.querySelector('strong')?.textContent),
    ).toEqual(['Taylor', 'Jamie', 'Alex']);
    expect(within(rows[2]).getAllByRole('link')).toHaveLength(1);

    // two couples and two sets of parent-to-child lines
    const tree = screen.getByTestId('family-tree');
    expect(tree.querySelectorAll('path.partner')).toHaveLength(2);
    expect(tree.querySelectorAll('path.descent')).toHaveLength(2);
    expect(screen.getByRole('group', { name: 'Family tree of Taylor' })).toBeTruthy();
  });

  it('names each card with the person, what they are to you and their dates, and opens them', async () => {
    render(FamilyTree);
    await shown();

    expect(card('Open Taylor, You, Born 1980').getAttribute('href')).toContain(`/people/${taylor}`);
    expect(card('Open Margaret, Mother, 1950 – 2020').getAttribute('href')).toContain(`/people/${margaret}`);
    expect(card('Open Robert, Father')).toBeTruthy();
    expect(card('Open Jamie, Partner')).toBeTruthy();
    expect(card('Open Emma, Child')).toBeTruthy();
    expect(card('Open Alex, Sibling')).toBeTruthy();
    // going back from the person returns to this tree
    expect(card('Open Emma, Child').getAttribute('href')).toMatch(/previousRoute=.*family-tree/);

    // your own card is the outlined one
    const own = card(/^Open Taylor/);
    expect(own.classList.contains('root')).toBe(true);
    expect(own.getAttribute('aria-current')).toBe('true');
    expect(card(/^Open Jamie/).classList.contains('root')).toBe(false);
    // no face yet: their initial
    expect(
      card(/^Open Alex/)
        .querySelector('.ft-face')
        ?.textContent?.trim(),
    ).toBe('A');
    expect(card(/^Open Emma/).querySelector('.ft-face')).toBeNull();
  });

  it('starts from the person in the address, and names the rows after them', async () => {
    sdkMock.getFamilyTree.mockResolvedValue(
      sample({
        rootId: margaret,
        nodes: [node(margaret, 'Margaret', 0), node(taylor, 'Taylor', 1), node(emma, '', 2, { hasThumbnail: false })],
        edges: [
          { type: 'parent', from: margaret, to: taylor, role: 'mother' },
          { type: 'parent', from: taylor, to: emma, role: 'father' },
        ],
      }),
    );
    render(FamilyTree, { rootId: margaret });
    await shown();

    expect(sdkMock.getFamilyTree).toHaveBeenCalledWith({ rootId: margaret });
    expect(screen.getAllByRole('list').map((row) => row.getAttribute('aria-label'))).toEqual([
      "Margaret's generation",
      'Children',
      'Grandchildren',
    ]);
    expect(card('Open Margaret').classList.contains('root')).toBe(true);
    expect(card('Open Taylor, You')).toBeTruthy();
    expect(card('Open Unnamed person, Grandchild')).toBeTruthy();
    expect(card(/Unnamed/).getAttribute('href')).toMatch(new RegExp(`previousRoute=.*root.*${margaret}`));
  });

  it('says there is no family tree yet, with the way to People and GEDCOM import', async () => {
    sdkMock.getFamilyTree.mockResolvedValue(empty);
    render(FamilyTree);

    await waitFor(() => expect(screen.getByText('No family tree yet')).toBeTruthy());
    expect(screen.getByText('Open a person and add a relationship under Family.')).toBeTruthy();
    expect(screen.getByText('Parents above, children below, partners side by side')).toBeTruthy();
    expect(screen.getByRole('link', { name: 'Go to People' }).getAttribute('href')).toBe('/people');
    expect(screen.queryByTestId('family-tree')).toBeNull();
    // FL-985 offers GEDCOM import in the empty state; export only appears once a tree exists
    expect(screen.getByRole('button', { name: 'Import a family tree' })).toBeTruthy();
    expect(screen.queryByText('Export')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Print' })).toBeNull();
  });

  it('treats one person with nobody related to them as no tree yet', async () => {
    sdkMock.getFamilyTree.mockResolvedValue(sample({ nodes: [node(taylor, 'Taylor', 0)], edges: [] }));
    render(FamilyTree);
    await waitFor(() => expect(screen.getByText('No family tree yet')).toBeTruthy());
  });

  it('moves between cards with the arrow keys, one tab stop for the whole tree', async () => {
    render(FamilyTree);
    await shown();

    const tabStops = () =>
      screen
        .getAllByRole('link')
        .filter((link) => link.dataset.node && link.tabIndex === 0)
        .map((link) => link.dataset.node);
    expect(tabStops()).toEqual([taylor]);

    const press = async (name: RegExp, key: string) => {
      card(name).focus();
      await fireEvent.keyDown(card(name), { key });
    };
    await press(/^Open Taylor/, 'ArrowRight');
    await waitFor(() => expect(document.activeElement).toBe(card(/^Open Jamie/)));
    expect(tabStops()).toEqual([jamie]);

    await press(/^Open Jamie/, 'ArrowDown');
    await waitFor(() => expect(document.activeElement).toBe(card(/^Open Emma/)));

    await press(/^Open Taylor/, 'ArrowUp');
    await waitFor(() => expect(document.activeElement).toBe(card(/^Open Margaret/)));

    await press(/^Open Taylor/, 'End');
    await waitFor(() => expect(document.activeElement).toBe(card(/^Open Alex/)));

    // nothing further that way: focus stays
    await press(/^Open Alex/, 'ArrowRight');
    expect(document.activeElement).toBe(card(/^Open Alex/));
  });

  it('zooms with the buttons', async () => {
    render(FamilyTree);
    await shown();
    const canvas = screen.getByRole('group', { name: 'Family tree of Taylor' });
    expect(canvas.style.transform).toContain('scale(1)');

    await fireEvent.click(screen.getByRole('button', { name: 'Zoom in' }));
    expect(canvas.style.transform).toContain('scale(1.25)');

    await fireEvent.click(screen.getByRole('button', { name: 'Zoom out' }));
    await fireEvent.click(screen.getByRole('button', { name: 'Zoom out' }));
    expect(canvas.style.transform).toContain('scale(0.8)');
    expect(screen.getByRole('button', { name: 'Fit to screen' })).toBeTruthy();
  });

  it('pans when dragged, and a drag that ends on a card does not open it', async () => {
    render(FamilyTree);
    await shown();
    const tree = screen.getByTestId('family-tree');
    const canvas = screen.getByRole('group', { name: 'Family tree of Taylor' });
    const before = canvas.style.transform;

    await fireEvent.pointerDown(tree, { pointerId: 1, button: 0, clientX: 100, clientY: 100 });
    await fireEvent.pointerMove(tree, { pointerId: 1, clientX: 160, clientY: 130 });
    await fireEvent.pointerUp(tree, { pointerId: 1, clientX: 160, clientY: 130 });
    expect(canvas.style.transform).not.toBe(before);

    const click = new MouseEvent('click', { bubbles: true, cancelable: true });
    card(/^Open Jamie/).dispatchEvent(click);
    expect(click.defaultPrevented).toBe(true);
    // the next click is an ordinary one
    const second = new MouseEvent('click', { bubbles: true, cancelable: true });
    tree.dispatchEvent(second);
    expect(second.defaultPrevented).toBe(false);
  });

  it('lets someone else be chosen to start the tree from', async () => {
    sdkMock.getPeoplePicker.mockResolvedValue({
      people: [{ id: emma, name: 'Emma', assetCount: 3, updatedAt: '2026-11-01T00:00:00Z' }],
      hasNextPage: false,
    } as never);
    const onRootChange = vi.fn();
    render(FamilyTree, { onRootChange });
    await shown();

    await fireEvent.click(screen.getByRole('button', { name: 'Start from someone else' }));
    const dialog = await screen.findByRole('dialog', { name: 'Start the family tree from' });
    const emmaRow = await within(dialog).findByText('Emma');
    await fireEvent.click(emmaRow);

    expect(onRootChange).toHaveBeenCalledWith(emma);
  });

  it('prints the tree alone', async () => {
    const print = vi.fn();
    vi.stubGlobal('print', print);
    const { unmount } = render(FamilyTree);
    await shown();
    expect(document.documentElement.classList.contains('fl-family-tree-printing')).toBe(true);

    await fireEvent.click(screen.getByRole('button', { name: 'Print' }));
    await waitFor(() => expect(print).toHaveBeenCalledOnce());

    // other pages print as they always did
    unmount();
    expect(document.documentElement.classList.contains('fl-family-tree-printing')).toBe(false);
  });

  it('says so when relatives are further away than the tree goes', async () => {
    sdkMock.getFamilyTree.mockResolvedValue(sample({ truncated: true }));
    render(FamilyTree);
    await shown();
    expect(screen.getByText(/Some relatives are further away than this tree goes/)).toBeTruthy();
  });

  it('opens the usual tree when the person in the address is gone', async () => {
    sdkMock.getFamilyTree.mockRejectedValueOnce({ status: 404 }).mockResolvedValue(sample());
    render(FamilyTree, { rootId: id(9) });
    await shown();
    expect(sdkMock.getFamilyTree).toHaveBeenNthCalledWith(1, { rootId: id(9) });
    expect(sdkMock.getFamilyTree).toHaveBeenNthCalledWith(2, {});
  });

  it('says the tree could not be loaded, and tries again', async () => {
    sdkMock.getFamilyTree.mockRejectedValueOnce(new Error('offline')).mockResolvedValue(sample());
    render(FamilyTree);

    await waitFor(() => expect(screen.getByText('Unable to load the family tree')).toBeTruthy());
    await fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    await shown();
  });

  it('starts the tree from somebody on a right-click in 2.0, and has no such menu before (FL-2486)', async () => {
    sdkMock.getFamilyTree.mockResolvedValue(sample());
    const onRootChange = vi.fn();
    render(FamilyTree, { onRootChange });
    const card = async () => (await screen.findByText('Margaret')).closest<HTMLElement>('.ft-card')!;
    await fireEvent.contextMenu(await card(), { clientX: 5, clientY: 5 });
    expect(screen.queryByRole('menuitem')).toBeNull();

    const isV2 = vi.spyOn(look, 'isV2', 'get').mockReturnValue(true);
    await fireEvent.contextMenu(await card(), { clientX: 5, clientY: 5 });
    await fireEvent.click(await screen.findByRole('menuitem', { name: 'Start the Tree Here' }));
    expect(onRootChange).toHaveBeenCalledWith(margaret);
    isV2.mockRestore();
  });
});
