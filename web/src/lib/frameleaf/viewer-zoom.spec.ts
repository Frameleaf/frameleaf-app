import {
  findTileImage,
  findViewerChrome,
  findViewerHero,
  HERO_EASING_PROPERTY,
  HERO_TRANSITION_NAME,
  VIEWER_FOOTER_TRANSITION_NAME,
  VIEWER_HEADER_TRANSITION_NAME,
  VIEWER_STRIPS_TRANSITION_NAME,
  VIEWER_TRANSITION_ATTRIBUTE,
  VIEWER_TRANSITION_KIND,
  viewerZoomInPlace,
  viewerZoomTransition,
  zoomDirection,
  type ZoomNavigation,
} from '$lib/frameleaf/viewer-zoom';

const { reducedMotion } = vi.hoisted(() => ({ reducedMotion: { value: false } }));
vi.mock('$lib/frameleaf/motion', () => ({ prefersReducedMotion: () => reducedMotion.value }));

const ROUTE = '/(user)/photos/[[assetId=id]]';
const grid = { route: { id: ROUTE }, params: {} };
const viewer = (assetId: string) => ({ route: { id: ROUTE }, params: { assetId } });

const onScreen = (element: Element) => {
  element.getBoundingClientRect = () =>
    ({ top: 10, left: 10, bottom: 110, right: 110, width: 100, height: 100 }) as DOMRect;
};

const addTile = (assetId: string) => {
  const tile = document.createElement('div');
  tile.dataset.assetId = assetId;
  const image = document.createElement('img');
  tile.append(image);
  document.body.append(tile);
  onScreen(image);
  return image;
};

const addViewer = (options: { withChrome?: boolean; chromeHidden?: boolean; fixedToolbar?: boolean } = {}) => {
  const section = document.createElement('section');
  section.id = 'frameleaf-asset-viewer';
  if (options.chromeHidden) {
    section.classList.add('chrome-hidden');
  }
  section.innerHTML = options.withChrome
    ? `<div data-viewer-chrome="header"><div class="fl-viewer-toolbar"></div></div>
       <div data-viewer-content><div data-viewer-hero></div></div>
       <div class="fl-viewer-strips"></div>
       <div data-viewer-footer></div>`
    : '<div data-viewer-content><div data-viewer-hero></div></div>';
  document.body.append(section);
  const hero = section.querySelector<HTMLElement>('[data-viewer-hero]')!;
  onScreen(hero);
  const header = section.querySelector<HTMLElement>('[data-viewer-chrome="header"]');
  const footer = section.querySelector<HTMLElement>('[data-viewer-footer]');
  const strips = section.querySelector<HTMLElement>('.fl-viewer-strips');
  const toolbar = section.querySelector<HTMLElement>('.fl-viewer-toolbar');
  if (header) {
    onScreen(header);
  }
  if (footer) {
    onScreen(footer);
  }
  if (strips) {
    onScreen(strips);
  }
  if (toolbar && options.fixedToolbar) {
    toolbar.style.position = 'fixed';
  }
  return { section, hero, header, footer, strips };
};

const navigation = (from: ZoomNavigation['from'], to: ZoomNavigation['to']): ZoomNavigation => ({
  from,
  to,
  complete: Promise.resolve(),
});

describe('zoomDirection', () => {
  it('opens from the grid into the viewer and closes back out', () => {
    expect(zoomDirection(grid, viewer('a'))).toEqual({ kind: 'open', assetId: 'a' });
    expect(zoomDirection(viewer('a'), grid)).toEqual({ kind: 'close', assetId: 'a' });
  });

  it('does nothing between two items or two grid pages', () => {
    expect(zoomDirection(viewer('a'), viewer('b'))).toBeNull();
    expect(zoomDirection(grid, grid)).toBeNull();
    expect(zoomDirection(null, grid)).toBeNull();
  });
});

describe('the zoom elements', () => {
  afterEach(() => document.body.replaceChildren());

  it('finds the tile image but never a copy inside the viewer', () => {
    const image = addTile('a');
    const inViewer = document.createElement('div');
    inViewer.id = 'frameleaf-asset-viewer';
    inViewer.dataset.assetId = 'a';
    document.body.prepend(inViewer);
    expect(findTileImage('a')).toBe(image);
    expect(findTileImage('b')).toBeNull();
  });

  it('skips a tile that is off screen', () => {
    const image = addTile('a');
    image.getBoundingClientRect = () =>
      ({ top: -500, left: 0, bottom: -400, right: 100, width: 100, height: 100 }) as DOMRect;
    expect(findTileImage('a')).toBeNull();
  });

  it('finds the viewer’s fitted photo', () => {
    const { hero } = addViewer();
    expect(findViewerHero()).toBe(hero);
  });

  it('finds visible viewer chrome bars, skips hidden chrome and fixed phone headers', () => {
    const { header, footer, strips } = addViewer({ withChrome: true });
    expect(findViewerChrome()).toEqual([
      { element: header, name: VIEWER_HEADER_TRANSITION_NAME },
      { element: footer, name: VIEWER_FOOTER_TRANSITION_NAME },
      { element: strips, name: VIEWER_STRIPS_TRANSITION_NAME },
    ]);

    document.body.replaceChildren();
    addViewer({ withChrome: true, chromeHidden: true });
    expect(findViewerChrome()).toEqual([]);

    document.body.replaceChildren();
    const phone = addViewer({ withChrome: true, fixedToolbar: true });
    expect(findViewerChrome()).toEqual([
      { element: phone.footer, name: VIEWER_FOOTER_TRANSITION_NAME },
      { element: phone.strips, name: VIEWER_STRIPS_TRANSITION_NAME },
    ]);
  });
});

describe('viewerZoomTransition', () => {
  let started: (() => Promise<void>) | undefined;
  let finish: () => void;

  beforeEach(() => {
    reducedMotion.value = false;
    started = undefined;
    Reflect.set(document, 'startViewTransition', (update: () => Promise<void>) => {
      started = update;
      return { finished: new Promise<void>((resolve) => (finish = resolve)) };
    });
  });

  afterEach(() => {
    Reflect.deleteProperty(document, 'startViewTransition');
    document.documentElement.removeAttribute(VIEWER_TRANSITION_ATTRIBUTE);
    document.documentElement.style.removeProperty(HERO_EASING_PROPERTY);
    document.body.replaceChildren();
  });

  it('pairs the tile with the viewer photo and chrome when opening, then clears all names', async () => {
    const tile = addTile('a');
    tile.style.setProperty('--fl-snappy', 'cubic-bezier(0.2, 0.9, 0.1, 1)');
    const pending = viewerZoomTransition(navigation(grid, viewer('a')));
    expect(pending).toBeInstanceOf(Promise);
    expect(tile.style.getPropertyValue('view-transition-name')).toBe(HERO_TRANSITION_NAME);
    expect(document.documentElement.style.getPropertyValue(HERO_EASING_PROPERTY)).toBe(
      'cubic-bezier(0.2, 0.9, 0.1, 1)',
    );
    expect(document.documentElement.getAttribute(VIEWER_TRANSITION_ATTRIBUTE)).toBe(VIEWER_TRANSITION_KIND);

    const { hero, header, footer, strips } = addViewer({ withChrome: true });
    await started!();
    await pending;
    expect(tile.style.getPropertyValue('view-transition-name')).toBe('');
    expect(hero.style.getPropertyValue('view-transition-name')).toBe(HERO_TRANSITION_NAME);
    expect(header!.style.getPropertyValue('view-transition-name')).toBe(VIEWER_HEADER_TRANSITION_NAME);
    expect(footer!.style.getPropertyValue('view-transition-name')).toBe(VIEWER_FOOTER_TRANSITION_NAME);
    expect(strips!.style.getPropertyValue('view-transition-name')).toBe(VIEWER_STRIPS_TRANSITION_NAME);

    finish();
    await vi.waitFor(() => expect(hero.style.getPropertyValue('view-transition-name')).toBe(''));
    expect(header!.style.getPropertyValue('view-transition-name')).toBe('');
    expect(footer!.style.getPropertyValue('view-transition-name')).toBe('');
    expect(strips!.style.getPropertyValue('view-transition-name')).toBe('');
    expect(document.documentElement.style.getPropertyValue(HERO_EASING_PROPERTY)).toBe('');
    expect(document.documentElement.getAttribute(VIEWER_TRANSITION_ATTRIBUTE)).toBeNull();
  });

  it('shrinks the viewer photo back into its tile under the viewer chrome when closing', async () => {
    const { hero, header, footer } = addViewer({ withChrome: true });
    const pending = viewerZoomTransition(navigation(viewer('a'), grid));
    expect(hero.style.getPropertyValue('view-transition-name')).toBe(HERO_TRANSITION_NAME);
    expect(header!.style.getPropertyValue('view-transition-name')).toBe(VIEWER_HEADER_TRANSITION_NAME);
    expect(footer!.style.getPropertyValue('view-transition-name')).toBe(VIEWER_FOOTER_TRANSITION_NAME);

    const tile = addTile('a');
    await started!();
    await pending;
    expect(hero.style.getPropertyValue('view-transition-name')).toBe('');
    expect(header!.style.getPropertyValue('view-transition-name')).toBe('');
    expect(footer!.style.getPropertyValue('view-transition-name')).toBe('');
    expect(tile.style.getPropertyValue('view-transition-name')).toBe(HERO_TRANSITION_NAME);
  });

  it('is instant under Reduce Motion, checked in JavaScript', () => {
    addTile('a');
    reducedMotion.value = true;
    expect(viewerZoomTransition(navigation(grid, viewer('a')))).toBeUndefined();
    expect(started).toBeUndefined();
  });

  it('is instant without the View Transitions API or a tile to grow from', () => {
    expect(viewerZoomTransition(navigation(grid, viewer('a')))).toBeUndefined();
    Reflect.deleteProperty(document, 'startViewTransition');
    addTile('a');
    expect(viewerZoomTransition(navigation(grid, viewer('a')))).toBeUndefined();
  });

  it('leaves next and previous inside the viewer alone', () => {
    addViewer();
    expect(viewerZoomTransition(navigation(viewer('a'), viewer('b')))).toBeUndefined();
  });
});

describe('viewerZoomInPlace', () => {
  let started: (() => Promise<void>) | undefined;
  let finish: () => void;

  beforeEach(() => {
    reducedMotion.value = false;
    started = undefined;
    Reflect.set(document, 'startViewTransition', (update: () => Promise<void>) => {
      started = update;
      return { finished: new Promise<void>((resolve) => (finish = resolve)) };
    });
  });

  afterEach(() => {
    Reflect.deleteProperty(document, 'startViewTransition');
    document.documentElement.removeAttribute(VIEWER_TRANSITION_ATTRIBUTE);
    document.documentElement.style.removeProperty(HERO_EASING_PROPERTY);
    document.body.replaceChildren();
  });

  it('runs the same hero transition for in-place open and close', async () => {
    const tile = addTile('a');
    let opened = false;
    const opening = viewerZoomInPlace({ kind: 'open', assetId: 'a' }, () => {
      opened = true;
      addViewer({ withChrome: true });
    });
    expect(tile.style.getPropertyValue('view-transition-name')).toBe(HERO_TRANSITION_NAME);
    await started!();
    await opening;
    expect(opened).toBe(true);
    const hero = findViewerHero()!;
    expect(hero.style.getPropertyValue('view-transition-name')).toBe(HERO_TRANSITION_NAME);

    finish();
    await vi.waitFor(() => expect(hero.style.getPropertyValue('view-transition-name')).toBe(''));
  });

  it('still runs the update when View Transitions API is unavailable', async () => {
    Reflect.deleteProperty(document, 'startViewTransition');
    addTile('a');
    const update = vi.fn();
    await viewerZoomInPlace({ kind: 'open', assetId: 'a' }, update);
    expect(update).toHaveBeenCalledOnce();
  });

  it('does not let a superseded transition clear a newer transition’s names or root scope', async () => {
    addTile('a');
    const finishes: Array<() => void> = [];
    Reflect.set(document, 'startViewTransition', (update: () => Promise<void>) => {
      started = update;
      return {
        finished: new Promise<void>((resolve) => {
          finishes.push(resolve);
        }),
      };
    });

    const opening = viewerZoomInPlace({ kind: 'open', assetId: 'a' }, () => {
      addViewer({ withChrome: true });
    });
    await started!();
    await opening;

    const hero = findViewerHero()!;
    const closing = viewerZoomInPlace({ kind: 'close', assetId: 'a' }, () => {
      document.querySelector('#frameleaf-asset-viewer')?.remove();
    });

    // The interrupted opening transition finishes after closing has already prepared its state.
    finishes[0]();
    await Promise.resolve();
    expect(hero.style.getPropertyValue('view-transition-name')).toBe(HERO_TRANSITION_NAME);
    expect(document.documentElement.getAttribute(VIEWER_TRANSITION_ATTRIBUTE)).toBe(VIEWER_TRANSITION_KIND);

    await started!();
    await closing;
    finishes[1]();
    await vi.waitFor(() => expect(document.documentElement.getAttribute(VIEWER_TRANSITION_ATTRIBUTE)).toBeNull());
  });
});
