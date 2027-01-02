import { fireEvent, render, screen, waitFor, within } from '@testing-library/svelte';
import { addMessages } from 'svelte-i18n';
import { goto } from '$app/navigation';
import PrintsDesigner from '$lib/components/frameleaf/prints/designer/PrintsDesigner.svelte';
import { PrintError, printsApi, type PrintCatalogue, type PrintProject } from '$lib/frameleaf/prints/api';
import { printBasket } from '$lib/frameleaf/prints/basket.svelte';
import { startDesign, textElement, type DesignImage, type PrintDesign } from '$lib/frameleaf/prints/design';
import { storeFixture } from '$lib/frameleaf/prints/design-store.fixture';
import type { PrintPhoto } from '$lib/frameleaf/prints/photos';
import en from '../../../../../../../i18n/en.json';

vi.mock('$app/state', () => ({ page: { url: new URL('http://localhost/prints') } }));
vi.mock('$app/navigation', () => ({ beforeNavigate: vi.fn(), goto: vi.fn() }));
vi.mock('$lib/frameleaf/prints/pool', () => ({
  loadSourcePhotos: vi.fn(() => Promise.resolve([])),
  loadPhotosById: vi.fn((ids: string[]) => Promise.resolve(photos.filter(({ id }) => ids.includes(id)))),
}));
vi.mock('$lib/components/frameleaf/prints/PrintsPhotoPicker.svelte', async () => ({
  default: (await import('./PickerStub.svelte')).default,
}));
vi.mock('$lib/frameleaf/prints/api', async (original) => ({
  ...(await original<typeof import('$lib/frameleaf/prints/api')>()),
  printsApi: { design: vi.fn(), createDesign: vi.fn(), saveDesign: vi.fn(), approveDesign: vi.fn(), project: vi.fn() },
}));

const photos = ['a', 'b'].map(
  (id) =>
    ({
      id,
      name: `Photo ${id}`,
      thumb: `/${id}`,
      image: `/${id}`,
      width: 4000,
      height: 3000,
      isVideo: false,
      date: '',
      place: '',
    }) as PrintPhoto,
);
const store = storeFixture();
const mug = store.products.find(({ id }) => id === 'mug')!;
const canvas = store.products.find(({ id }) => id === 'canvas')!;

describe('PrintsDesigner', () => {
  const go = vi.fn();
  const say = vi.fn();
  const base = {
    store,
    photos,
    go,
    say,
    catalogue: { holidayRegions: ['No holidays'], holidays: {} } as unknown as PrintCatalogue,
  };
  const saved = (document: PrintDesign, revision = 1, extra: object = {}) =>
    ({
      id: 'p1',
      kind: 'design',
      title: 'Canvas print',
      productId: document.productId,
      revision,
      source: null,
      design: { document, issues: [], approved: false, version: `v${revision}`, ...extra },
    }) as unknown as PrintProject;
  const startNew = async (product = 'canvas', props = {}) => {
    const view = render(PrintsDesigner, {
      ...base,
      route: { view: 'design' as const, product, photos: 'a' },
      ...props,
    });
    await screen.findByRole('heading', { level: 1 });
    return view;
  };
  const openSaved = async (document: PrintDesign, route = {}, extra = {}) => {
    vi.mocked(printsApi.design).mockResolvedValue(saved(document, 4, extra));
    const view = render(PrintsDesigner, { ...base, route: { view: 'design' as const, project: 'p1', ...route } });
    await screen.findByRole('heading', { level: 1 });
    return view;
  };
  const button = (name: string | RegExp) => screen.getByRole('button', { name });
  const sent = () => vi.mocked(printsApi.createDesign).mock.lastCall?.[0].design as PrintDesign;
  const flush = () => vi.advanceTimersByTimeAsync(1000);

  beforeAll(() => addMessages('dev', en));
  beforeEach(() => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    vi.clearAllMocks();
    localStorage.clear();
    printBasket().clear();
    let revision = 0;
    vi.mocked(printsApi.createDesign).mockImplementation(({ design }) => Promise.resolve(saved(design, ++revision)));
    vi.mocked(printsApi.saveDesign).mockImplementation((_, { design }) => Promise.resolve(saved(design, ++revision)));
  });
  afterEach(() => vi.useRealTimers());

  it('stores a new design with its first change, not when it is opened', async () => {
    await startNew();
    await flush();
    expect(printsApi.createDesign).not.toHaveBeenCalled();
    await fireEvent.click(button(en.frameleaf_prints_design_turn));
    await flush();
    expect(sent().sides[0].elements[0]).toMatchObject({ assetId: 'a', turn: 90 });
    expect(goto).toHaveBeenCalledWith(
      expect.stringContaining('project=p1'),
      expect.objectContaining({ replace: true }),
    );
    await fireEvent.click(button(en.frameleaf_prints_design_undo));
    await flush();
    expect(printsApi.createDesign).toHaveBeenCalledTimes(1);
    expect(printsApi.saveDesign).toHaveBeenCalledWith('p1', expect.objectContaining({ revision: 1, country: 'CA' }));
  });

  it('does everything by keyboard', async () => {
    await startNew('mug');
    const space = button(/Photo a, left/i);
    await fireEvent.focus(space);
    await fireEvent.keyDown(space, { key: 'ArrowRight' });
    await flush();
    expect((sent().sides[0].elements[0] as DesignImage).panX).not.toBe(0.5);
    await fireEvent.keyDown(space, { key: 'Delete' });
    await flush();
    const body = vi.mocked(printsApi.saveDesign).mock.lastCall?.[1].design as PrintDesign;
    expect(body.sides[0].elements[0]).toMatchObject({ assetId: null });
    await fireEvent.keyDown(screen.getByRole('heading', { level: 1 }), { key: 'z', ctrlKey: true });
    await flush();
    expect(
      (vi.mocked(printsApi.saveDesign).mock.lastCall?.[1].design as PrintDesign).sides[0].elements[0],
    ).toMatchObject({ assetId: 'a' });
  });

  it('changes photo, layout, words, background and size from the tools', async () => {
    await startNew();
    const tab = (name: string) => fireEvent.click(screen.getByRole('tab', { name }));
    await fireEvent.click(button('Photo b'));
    await tab(en.frameleaf_prints_design_tab_layout);
    await fireEvent.click(button(en.frameleaf_prints_layout_two));
    await fireEvent.click(button(en.frameleaf_prints_design_fill));
    await tab(en.frameleaf_prints_design_tab_text);
    await fireEvent.click(button(en.frameleaf_prints_design_add_words));
    await fireEvent.input(screen.getByRole('textbox', { name: en.frameleaf_prints_design_words }), {
      target: { value: 'Summer' },
    });
    await tab(en.frameleaf_prints_design_tab_background);
    await fireEvent.click(
      within(screen.getByRole('radiogroup', { name: en.frameleaf_prints_design_tab_background })).getAllByRole(
        'radio',
      )[1],
    );
    await tab(en.frameleaf_prints_design_tab_size);
    await fireEvent.click(screen.getByRole('radio', { name: /60 × 90/ }));
    await flush();
    const design = sent();
    expect(design.variantId).toBe('canvas-60x90');
    expect(design.sides[0]).toMatchObject({ layout: 'two', background: '#f4efe4' });
    expect(design.sides[0].elements).toMatchObject([{ assetId: 'b' }, { assetId: 'a' }, { text: 'Summer' }]);
  });

  it('stops saving, and says so, when the design was changed somewhere else', async () => {
    await openSaved(startDesign(canvas, canvas.variants[0], photos));
    vi.mocked(printsApi.saveDesign).mockRejectedValue(new PrintError('revision', 409));
    await fireEvent.click(button(en.frameleaf_prints_design_turn));
    await flush();
    expect(await screen.findByText(en.frameleaf_prints_design_conflict_title)).toBeInTheDocument();
    vi.mocked(printsApi.saveDesign).mockClear();
    await fireEvent.click(button(en.frameleaf_prints_design_turn));
    await flush();
    expect(printsApi.saveDesign).not.toHaveBeenCalled();
    await fireEvent.click(button(en.frameleaf_prints_conflict_load_newer));
    await waitFor(() => expect(screen.queryByText(en.frameleaf_prints_design_conflict_title)).toBeNull());
  });

  it('takes no edits while the newer version is on its way', async () => {
    const { container } = await openSaved(startDesign(canvas, canvas.variants[0], photos));
    vi.mocked(printsApi.saveDesign).mockRejectedValue(new PrintError('revision', 409));
    await fireEvent.click(button(en.frameleaf_prints_design_turn));
    await flush();
    await screen.findByText(en.frameleaf_prints_design_conflict_title);
    vi.mocked(printsApi.design).mockReturnValue(new Promise(() => {}));
    await fireEvent.click(button(en.frameleaf_prints_conflict_load_newer));
    expect(button(en.frameleaf_prints_design_undo)).toBeDisabled();
    expect(container.querySelector('.pb-designer')).toHaveAttribute('inert');
    await fireEvent.keyDown(document.body, { key: 'z', ctrlKey: true });
    expect(button(en.frameleaf_prints_design_redo)).toBeDisabled();
  });

  it('shows the design its address names when Back goes straight to another', async () => {
    const { rerender } = await openSaved(startDesign(canvas, canvas.variants[0], photos));
    const other = { ...saved(startDesign(mug, mug.variants[0], photos)), id: 'p2' };
    vi.mocked(printsApi.design).mockResolvedValue(other);
    await rerender({ route: { view: 'design', project: 'p2' } });
    expect(await screen.findByRole('heading', { level: 1, name: 'Photo mug' })).toBeInTheDocument();
    vi.mocked(printsApi.design).mockClear();
    await rerender({ route: { view: 'design', project: 'p2', step: 'check' } });
    expect(printsApi.design).not.toHaveBeenCalled();
  });

  it('keeps the choice of direction when it is chosen again', async () => {
    await startNew('canvas');
    await fireEvent.click(screen.getByRole('tab', { name: en.frameleaf_prints_design_tab_layout }));
    await fireEvent.click(screen.getByRole('radio', { checked: true }));
    expect(button(en.frameleaf_prints_design_undo)).toBeDisabled();
  });

  it('keeps the button of long words inside the side', async () => {
    const design = startDesign(canvas, canvas.variants[0], []);
    design.sides[0].elements = [textElement('m'.repeat(100), 0.5, 0.5)];
    await openSaved(design);
    expect(button(/^m{100}/)).toHaveStyle({ left: '0%', width: '100%' });
  });

  it('selects what takes the place of deleted words, so the keyboard goes on', async () => {
    const design = startDesign(canvas, canvas.variants[0], []);
    design.sides[0].elements = [textElement('One', 0.5, 0.3), textElement('Two', 0.5, 0.6)];
    await openSaved(design);
    await fireEvent.keyDown(button(/^One/), { key: 'Delete' });
    expect(button(/^Two/)).toHaveAttribute('aria-pressed', 'true');
  });

  it('opens with an empty space where a photo can no longer be printed', async () => {
    const design = startDesign(canvas, canvas.variants[0], photos);
    (design.sides[0].elements[0] as DesignImage).assetId = null;
    await openSaved(design);
    expect(button(/Empty space/)).toBeInTheDocument();
  });

  it('says which characters can’t be printed, next to the words', async () => {
    const design = startDesign(canvas, canvas.variants[0], photos);
    design.sides[0].elements.push(textElement('你好', 0.5, 0.5));
    await openSaved(
      design,
      {},
      {
        issues: [
          { areaId: 'front', page: 0, sideIndex: 0, level: 'stop', code: 'unprintable-text', characters: '你好' },
        ],
      },
    );
    await fireEvent.focus(button(/你好/));
    expect(screen.getByText('These characters can’t be printed: 你好')).toBeInTheDocument();
  });

  /** A book the server laid out as a design, which is stored as one only once it is saved. */
  const openDraft = async (route = {}) => {
    const onEdited = vi.fn();
    const draft = { ...saved(startDesign(canvas, canvas.variants[0], photos), 3), kind: 'book' } as PrintProject;
    vi.mocked(printsApi.design).mockResolvedValue(draft);
    const view = render(PrintsDesigner, { ...base, onEdited, route: { view: 'design', project: 'p1', ...route } });
    await screen.findByRole('heading', { level: 1 });
    return { onEdited, ...view };
  };

  it('stores an untouched book before it is checked', async () => {
    await openDraft();
    await fireEvent.click(button(en.frameleaf_prints_design_check));
    await waitFor(() => expect(go).toHaveBeenCalledWith(expect.objectContaining({ step: 'check' })));
    expect(printsApi.saveDesign).toHaveBeenCalledTimes(1);
  });

  it('keeps an untouched book that is saved for later', async () => {
    const { onEdited } = await openDraft();
    await fireEvent.click(button(en.frameleaf_prints_design_save_later));
    await waitFor(() => expect(go).toHaveBeenCalledWith({ view: 'projects' }));
    expect(printsApi.saveDesign).toHaveBeenCalledTimes(1);
    expect(onEdited).toHaveBeenCalledWith('p1');
  });

  it('opens the editor, not the check page, for a book that is not stored as a design', async () => {
    await openDraft({ step: 'check' });
    expect(button(en.frameleaf_prints_design_check)).toBeInTheDocument();
  });

  it('takes the chosen size for a new book, and never again once it is stored', async () => {
    const route = { product: 'canvas', variant: 'canvas-60x90' };
    const { unmount } = await openDraft(route);
    expect(screen.getByText('24 × 36 in')).toBeInTheDocument();
    unmount();
    await openSaved(startDesign(canvas, canvas.variants[0], photos), route);
    expect(screen.getByText('16 × 24 in')).toBeInTheDocument();
  });

  it('does not come back to a design that was left while it was being stored', async () => {
    const { unmount } = await startNew();
    await fireEvent.click(button(en.frameleaf_prints_design_turn));
    unmount();
    await flush();
    expect(printsApi.createDesign).toHaveBeenCalledTimes(1);
    expect(goto).not.toHaveBeenCalled();
  });

  it('puts chosen photos in the selected space and then the empty ones, without Locked ones', async () => {
    const design = startDesign(mug, mug.variants[0], []);
    await openSaved(design);
    await fireEvent.click(button(en.frameleaf_prints_store_open_library));
    await fireEvent.click(button('pick three'));
    await flush();
    const body = vi.mocked(printsApi.saveDesign).mock.lastCall?.[1].design as PrintDesign;
    expect(body.sides[0].elements.map((element) => (element as DesignImage).assetId)).toEqual(['x', 'y']);
  });

  it('says so when the saved size is no longer sold, and asks for it to be checked again', async () => {
    const design = { ...startDesign(canvas, canvas.variants[0], photos), variantId: 'canvas-gone' };
    await openSaved(design, { step: 'check' });
    expect(screen.getByText(en.frameleaf_prints_size_not_sold)).toBeInTheDocument();
    expect(screen.queryByRole('checkbox', { name: en.frameleaf_prints_design_approve })).toBeNull();
  });

  it('says outside the preview that saving failed, for phones', async () => {
    vi.mocked(printsApi.createDesign).mockRejectedValue(new Error('offline'));
    await startNew();
    await fireEvent.click(button(en.frameleaf_prints_design_turn));
    await flush();
    const message = await screen.findByText(en.frameleaf_prints_save_failed);
    expect(message.closest('.pb-design-preview')).toBeNull();
  });

  it('opens an old book’s editor when its size is not in the store', async () => {
    vi.mocked(printsApi.design).mockRejectedValue(new PrintError('unavailable', 409));
    vi.mocked(printsApi.project).mockResolvedValue({ id: 'p1', kind: 'book' } as never);
    render(PrintsDesigner, { ...base, route: { view: 'design', project: 'p1' } });
    await waitFor(() =>
      expect(goto).toHaveBeenCalledWith(
        expect.stringContaining('view=book'),
        expect.objectContaining({ replace: true }),
      ),
    );
  });

  it('says when a saved product can’t be sent to this country', async () => {
    vi.mocked(printsApi.design).mockResolvedValue(
      saved({ ...startDesign(mug, mug.variants[0], photos), productId: 'hoodie' }),
    );
    render(PrintsDesigner, { ...base, route: { view: 'design', project: 'p1' } });
    expect(await screen.findByText('This product can’t be sent to Canada')).toBeInTheDocument();
  });

  describe('Check your design', () => {
    const design = startDesign(canvas, canvas.variants[0], photos);
    const loaded = async () => {
      for (const proof of screen.getAllByRole('img')) {
        await fireEvent.load(proof);
      }
    };
    const check = async (extra = {}) => {
      await openSaved(design, { step: 'check' }, extra);
      await loaded();
    };
    const approve = () => screen.getByRole('checkbox', { name: en.frameleaf_prints_design_approve });
    const add = () => button(en.frameleaf_prints_add_to_basket);

    it('saves first, then shows the server’s own pictures', async () => {
      const { rerender } = await startNew();
      await fireEvent.click(button(en.frameleaf_prints_design_check));
      await waitFor(() =>
        expect(go).toHaveBeenCalledWith({ view: 'design', project: 'p1', step: 'check', copies: undefined }),
      );
      await rerender({ route: { view: 'design', project: 'p1', step: 'check' } });
      expect(screen.getByRole('img', { name: en.frameleaf_prints_design_side_front })).toHaveAttribute(
        'src',
        expect.stringMatching(/\/prints\/designs\/p1\/proof\?.*revision=1.*version=v1|version=v1.*revision=1/),
      );
    });

    it('adds to the basket only once it is approved', async () => {
      await check();
      expect(add()).toBeDisabled();
      await fireEvent.click(approve());
      vi.mocked(printsApi.approveDesign).mockResolvedValue(saved(design, 4, { approved: true }));
      await fireEvent.click(add());
      await waitFor(() => expect(go).toHaveBeenCalledWith({ view: 'basket' }));
      expect(printsApi.approveDesign).toHaveBeenCalledWith('p1', { country: 'CA', revision: 4, version: 'v4' });
      expect(printBasket().lines).toMatchObject([{ projectId: 'p1', productId: 'canvas', quantity: 1 }]);
    });

    it('can’t be approved before its picture was seen, and makes a failed one again', async () => {
      await openSaved(design, { step: 'check' });
      expect(approve()).toBeDisabled();
      await fireEvent.error(screen.getByRole('img'));
      expect(approve()).toBeDisabled();
      vi.mocked(printsApi.design).mockResolvedValue(saved(design, 5));
      await fireEvent.click(button(en.frameleaf_error_retry));
      const proof = await screen.findByRole('img');
      expect(proof).toHaveAttribute('src', expect.stringContaining('revision=5'));
      await fireEvent.load(proof);
      expect(approve()).toBeEnabled();
    });

    it('gets the pictures of a long book a few at a time, and waits for every one', async () => {
      const long = { ...design, sides: Array.from({ length: 10 }, () => design.sides[0]) };
      await openSaved(long, { step: 'check' });
      const pictures = () => screen.getAllByRole('img');
      expect(pictures()).toHaveLength(4);
      for (let at = 0; at < 10; at++) {
        expect(approve()).toBeDisabled();
        expect(pictures()).toHaveLength(Math.min(10, at + 4));
        await fireEvent.load(pictures()[at]);
      }
      expect(approve()).toBeEnabled();
    });

    it('can’t be approved while something stops it', async () => {
      await check({ issues: [{ areaId: 'front', page: 0, sideIndex: 0, level: 'stop', code: 'empty' }] });
      expect(approve()).toBeDisabled();
      await fireEvent.click(button(en.frameleaf_prints_design_fix));
      expect(go).toHaveBeenCalledWith({ view: 'design', project: 'p1' });
    });

    it('saves changes to one that is already in the basket', async () => {
      printBasket().add([{ projectId: 'p1', productId: 'canvas', quantity: 2 }]);
      await check();
      await fireEvent.click(approve());
      vi.mocked(printsApi.approveDesign).mockResolvedValue(saved(design, 4, { approved: true }));
      await fireEvent.click(button(en.frameleaf_prints_design_save_changes));
      await waitFor(() => expect(go).toHaveBeenCalledWith({ view: 'basket' }));
      expect(printBasket().lines).toMatchObject([{ projectId: 'p1', quantity: 2 }]);
    });

    it('keeps what was ticked when the server can’t be reached', async () => {
      await check();
      await fireEvent.click(approve());
      vi.mocked(printsApi.approveDesign).mockRejectedValue(new Error('offline'));
      await fireEvent.click(add());
      expect(await screen.findByText(en.frameleaf_prints_design_approve_failed)).toBeInTheDocument();
      expect(approve()).toBeChecked();
    });

    it('looks again when a photo changed since the pictures were made', async () => {
      await check();
      await fireEvent.click(approve());
      vi.mocked(printsApi.approveDesign).mockRejectedValue(new PrintError('photos_changed', 409));
      vi.mocked(printsApi.design).mockResolvedValue(saved(design, 5));
      await fireEvent.click(add());
      expect(await screen.findByText(en.frameleaf_prints_design_changed)).toBeInTheDocument();
      expect(approve()).not.toBeChecked();
      expect(printBasket().lines).toHaveLength(0);
    });
  });
});
