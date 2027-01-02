import { describe, expect, it } from 'vitest';
import { LAYOUTS, layoutKind, photoFrame, photoPpi, startDesign, type DesignImage, type DesignText } from './design';
import type { StoreProduct } from './design-store';
import { areaFixture, storeFixture } from './design-store.fixture';
import { DesignEditor, UNDO_LIMIT } from './design.svelte';

const store = storeFixture();
const canvas = store.products.find(({ id }) => id === 'canvas') as StoreProduct;
const mug = store.products.find(({ id }) => id === 'mug') as StoreProduct;
const tee = { ...canvas, id: 'tee', designer: 'free', canTurn: false } as StoreProduct;
const photo = { id: 'a', width: 4000, height: 3000 };
const open = (product = canvas, photos = [photo]) =>
  new DesignEditor(product, startDesign(product, product.variants[0], photos));
const image = (editor: DesignEditor) => editor.element as DesignImage;
const words = (editor: DesignEditor) => editor.element as DesignText;

describe('a new design', () => {
  it('fills a print with the photo, turned to suit it', () => {
    const made = startDesign(canvas, canvas.variants[0], [photo]);
    expect(made).toMatchObject({ version: 1, productId: 'canvas', variantId: 'canvas-40x60', turned: true });
    expect(made.sides).toHaveLength(1);
    expect(made.sides[0]).toMatchObject({ areaId: 'front', elements: [{ assetId: 'a', box: [0, 0, 1, 1], zoom: 1 }] });
  });

  it('puts one photo on each side of a mug, and never turns it', () => {
    const made = startDesign(mug, mug.variants[0], [photo]);
    expect(made.turned).toBe(false);
    expect(made.sides[0].elements.map((element) => element.t === 'image' && element.assetId)).toEqual(['a', 'a']);
  });

  it('gives a card an inside and a back, with words to replace', () => {
    const areas = ['front', 'inside', 'back'].map((id) => areaFixture({ id }));
    const card = { ...canvas, id: 'folded', designer: 'card' } as StoreProduct;
    const { sides } = startDesign(card, { ...canvas.variants[0], areas }, [photo]);
    expect(sides.map(({ areaId }) => areaId)).toEqual(['front', 'inside', 'back']);
    expect(sides[1].elements).toMatchObject([{ t: 'text', sample: true }]);
  });

  it('has every month of a calendar and the 13 spreads of the shortest book', () => {
    const side = (id: string, pages: number) => areaFixture({ id, pages });
    const calendar = { ...canvas, designer: 'calendar' } as StoreProduct;
    const made = startDesign(calendar, { ...canvas.variants[0], areas: [side('cover', 1), side('month', 12)] }, [
      photo,
    ]);
    expect(made.sides).toHaveLength(13);
    expect(made.calendar).toMatchObject({ start: 0, weekStart: 0, region: 'No holidays' });
    const book = { ...canvas, designer: 'book' } as StoreProduct;
    const pages = startDesign(book, { ...canvas.variants[0], areas: [side('cover', 1), side('page', 99)] }, [photo]);
    expect(pages.sides.filter(({ areaId }) => areaId === 'page')).toHaveLength(13);
    expect(pages.calendar).toBeUndefined();
  });
});

describe('a photo in a space the layouts don’t know', () => {
  it('goes back to its own space, never over the photo beside it', () => {
    const made = startDesign(canvas, canvas.variants[0], [photo]);
    const box = [0.03, 0.06, 0.44, 0.88];
    made.sides[0].layout = null;
    made.sides[0].elements = [{ ...(made.sides[0].elements[0] as DesignImage), box }];
    const editor = new DesignEditor(canvas, made);
    expect(editor.whole).toBe(false);
    editor.showWhole(photo);
    expect(image(editor).box).not.toEqual(box);
    expect(editor.whole).toBe(true);
    editor.showWhole(photo);
    expect(image(editor).box).toEqual(box);
  });
});

describe('where a photo sits', () => {
  // The same sums as `fitPhoto` and `bleedBox` on the server, which draws the proof and the print.
  it('covers its box, and runs on through the bleed at an edge', () => {
    const element = { box: [0, 0, 1, 1], zoom: 1, panX: 0.5, panY: 0, turn: 0 } as unknown as DesignImage;
    const frame = photoFrame(element, areaFixture({ widthMm: 100, heightMm: 100, bleedMm: 5 }), photo);
    expect(frame.box).toEqual({ left: -5, top: -5, width: 110, height: 110 });
    expect(frame.scale).toBeCloseTo(110 / 3000);
    expect(frame.left).toBeCloseTo(-5 - (4000 * frame.scale - 110) / 2);
    expect(frame.top).toBe(-5);
  });

  it('uses a turned photo’s own sides, and tells how sharp it prints', () => {
    const element = { box: [0.1, 0.1, 0.5, 0.5], zoom: 2, panX: 0, panY: 0, turn: 90 } as unknown as DesignImage;
    const area = areaFixture({ widthMm: 100, heightMm: 100 });
    expect(photoFrame(element, area, photo).scale).toBeCloseTo((50 / 3000) * 2);
    expect(photoPpi(element, area, photo)).toBeCloseTo(25.4 / (100 / 3000));
  });
});

describe('the editor', () => {
  it('adds a photo to an empty space first, and then on top', () => {
    const editor = open(canvas, []);
    editor.addPhoto('b');
    expect(editor.side.elements).toMatchObject([{ assetId: 'b', box: [0, 0, 1, 1] }]);
    editor.select(-1);
    editor.addPhoto('c');
    expect(editor.side.elements).toHaveLength(2);
    expect(editor.index).toBe(1);
  });

  it('changes the selected photo and keeps its place', () => {
    const editor = open(tee);
    editor.edit((element) => ((element as DesignImage).shape = 'heart'));
    const { box } = image(editor);
    editor.addPhoto('b');
    expect(image(editor)).toMatchObject({ assetId: 'b', shape: 'heart', box: [...box] });
  });

  it('moves the photo inside its space on a print, and the space itself on clothing', () => {
    const print = open();
    print.move(0.1, 0.1, photo);
    expect(image(print).box).toEqual([0, 0, 1, 1]);
    expect([image(print).panX, image(print).panY]).not.toEqual([0.5, 0.5]);
    const shirt = open(tee);
    const [x] = image(shirt).box;
    shirt.move(0.05, 0);
    expect(image(shirt).box[0]).toBeCloseTo(x + 0.05);
    shirt.move(9, 9);
    const [left, top, width, height] = image(shirt).box;
    expect(left + width).toBeLessThanOrEqual(1);
    expect(top + height).toBeLessThanOrEqual(1);
  });

  it('never makes a photo too small to hold, however far its corner is pulled', () => {
    const editor = open(tee);
    for (const size of [0.01, 0, -0.4]) {
      editor.resize(size);
      expect(image(editor).box[2]).toBeCloseTo(0.05);
      expect(image(editor).box[3]).toBeGreaterThan(0);
    }
  });

  it('zooms, turns, shapes, resizes, centres and removes', () => {
    const editor = open(tee);
    editor.edit((element) => ((element as DesignImage).zoom = 2));
    editor.turn();
    expect(image(editor)).toMatchObject({ zoom: 2, turn: 90 });
    editor.resize(0.4);
    expect(image(editor).box[2]).toBeCloseTo(0.4);
    editor.move(-1, 0);
    editor.centre();
    expect(image(editor).box[0]).toBeCloseTo(0.3);
    editor.remove();
    expect(editor.side.elements).toHaveLength(0);
    const print = open();
    print.remove();
    expect(image(print).assetId).toBeNull();
    print.remove();
    expect(print.side.elements).toHaveLength(0);
  });

  it('shows the whole photo in a smaller space, and fills it again', () => {
    const editor = open({ ...canvas, canTurn: false } as StoreProduct);
    const area = editor.area;
    editor.showWhole(photo);
    const [width, height] = image(editor).box.slice(2);
    expect((width * area.widthMm) / (height * area.heightMm)).toBeCloseTo(4000 / 3000);
    expect(editor.whole).toBe(true);
    editor.showWhole(photo);
    expect(image(editor).box).toEqual([0, 0, 1, 1]);
  });

  it('keeps photos and words when the layout changes', () => {
    const editor = open();
    editor.addText('Hello');
    editor.setLayout('two');
    expect(editor.side).toMatchObject({ layout: 'two' });
    expect(editor.side.elements).toMatchObject([{ assetId: 'a' }, { assetId: null }, { t: 'text', text: 'Hello' }]);
    editor.fill(['a', 'b', 'c']);
    expect(editor.side.elements[1]).toMatchObject({ assetId: 'b' });
  });

  it('writes words, and forgets they were an example once changed', () => {
    const editor = open();
    editor.addText('Your words', true);
    expect(words(editor).sample).toBe(true);
    editor.setText('Summer');
    expect(words(editor)).toMatchObject({ text: 'Summer' });
    expect(words(editor).sample).toBeUndefined();
    // Emptied to write something else: it waits for that, and is never saved as nothing.
    editor.setText('');
    expect(words(editor).text).toBe('');
    expect(editor.toSave().sides[0].elements).toHaveLength(1);
    editor.select(0);
    expect(editor.side.elements).toHaveLength(1);
  });

  it('undoes and redoes, one step for a whole drag', () => {
    const editor = open();
    expect(editor.canUndo).toBe(false);
    editor.setBackground('#f4efe4');
    for (let step = 0; step < 5; step++) {
      editor.move(0.01, 0, photo, 'drag');
    }
    editor.settle();
    editor.undo();
    expect(image(editor).panX).toBe(0.5);
    editor.undo();
    expect(editor.side.background).toBe('#ffffff');
    expect(editor.canUndo).toBe(false);
    editor.redo();
    expect(editor.side.background).toBe('#f4efe4');
    editor.turn();
    expect(editor.canRedo).toBe(false);
    for (let step = 0; step < UNDO_LIMIT + 5; step++) {
      editor.turn();
    }
    let undone = 0;
    while (editor.canUndo) {
      editor.undo();
      undone++;
    }
    expect(undone).toBe(UNDO_LIMIT);
  });

  it('keeps the design when the size or colour changes', () => {
    const editor = open();
    editor.addText('Hello');
    editor.setVariant(canvas.variants[1].id);
    expect(editor.design.variantId).toBe('canvas-60x90');
    expect(editor.side.elements).toHaveLength(2);
    expect(editor.area.widthMm).toBe(900);
  });

  it('adds and removes pages of a book, within what can be bound', () => {
    const areas = [areaFixture({ id: 'cover' }), areaFixture({ id: 'page', pages: 14 })];
    const book = { ...canvas, designer: 'book', variants: [{ ...canvas.variants[0], areas }] } as StoreProduct;
    const editor = open(book);
    expect(editor.canRemovePages).toBe(false);
    editor.addPages();
    expect(editor.design.sides).toHaveLength(15);
    expect(editor.canAddPages).toBe(false);
    editor.removePages();
    expect(editor.design.sides).toHaveLength(14);
  });

  it('has layouts for every kind of product, all inside the side', () => {
    expect(layoutKind('wrap', 'wrap')).toBe('wrap');
    expect(layoutKind('book', 'page')).toBe('spread');
    expect(layoutKind('book', 'cover')).toBe('one');
    for (const layouts of Object.values(LAYOUTS)) {
      for (const [, boxes] of layouts) {
        for (const [x, y, width, height] of boxes) {
          expect(x + width).toBeLessThanOrEqual(1.0001);
          expect(y + height).toBeLessThanOrEqual(1.0001);
        }
      }
    }
  });
});
