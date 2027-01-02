import {
  blankSide,
  firstPages,
  imageElement,
  INK,
  layoutKind,
  LAYOUTS,
  photoFrame,
  sideAreas,
  textElement,
  turnedSize,
  type DesignElement,
  type DesignImage,
  type DesignText,
  type PhotoSize,
  type PrintDesign,
} from '$lib/frameleaf/prints/design';
import { chosenVariant, type DesignArea, type StoreProduct } from '$lib/frameleaf/prints/design-store';

export const UNDO_LIMIT = 60;
const clamp = (value: number, low: number, high: number) => Math.max(low, Math.min(high, value));

/** The design on the page, what is selected in it, and the steps back (FL-2552). */
export class DesignEditor {
  design = $state() as PrintDesign;
  sideIndex = $state(0);
  /** The selected photo or words of the side; -1 for none. */
  index = $state(-1);
  /** Goes up with every change, for saving. */
  changes = $state(0);
  readonly product: StoreProduct;
  #undo = $state.raw<string[]>([]);
  #redo = $state.raw<string[]>([]);
  /** What the last change belongs to: a drag or a slider is one step back, however many moves it took. */
  #group: string | undefined;

  constructor(product: StoreProduct, design: PrintDesign) {
    this.product = product;
    this.load(design);
  }

  /** A design from the server, with the sides its product has and it lacks; nothing to undo. */
  load(design: PrintDesign) {
    this.design = this.#complete(structuredClone(design));
    this.sideIndex = Math.min(this.sideIndex, this.design.sides.length - 1);
    this.#undo = [];
    this.#redo = [];
    this.#group = undefined;
    this.select(this.side.elements.length > 0 ? 0 : -1);
  }

  get variant() {
    return chosenVariant(this.product, this.design.variantId);
  }
  get areas(): DesignArea[] {
    return sideAreas(this.variant, this.design.turned);
  }
  get side() {
    return this.design.sides[this.sideIndex];
  }
  get area() {
    return this.areaOf(this.sideIndex);
  }
  get element(): DesignElement | undefined {
    return this.side.elements[this.index];
  }
  get layoutKind() {
    return layoutKind(this.product.designer, this.side.areaId);
  }
  /** Photos are moved and resized on the product itself, not only inside their space. */
  get free() {
    return this.product.designer === 'free';
  }
  get canUndo() {
    return this.#undo.length > 0;
  }
  get canRedo() {
    return this.#redo.length > 0;
  }

  areaOf(sideIndex: number) {
    const { areaId } = this.design.sides[sideIndex];
    return this.areas.find(({ id }) => id === areaId) ?? this.areas[0];
  }

  #complete(design: PrintDesign): PrintDesign {
    const { designer } = this.product;
    const areas = chosenVariant(this.product, design.variantId).areas;
    const sides = areas.flatMap((area) => {
      const have = design.sides.filter(({ areaId, page }) => areaId === area.id && page < area.pages);
      const pages = Math.max(firstPages(designer, area), ...have.map(({ page }) => page + 1));
      return Array.from(
        { length: pages },
        (_, page) => have.find((side) => side.page === page) ?? blankSide(designer, area.id, page),
      );
    });
    return { ...design, sides };
  }

  /** The design to save: words that were emptied are left out. */
  toSave(): PrintDesign {
    const design = $state.snapshot(this.design) as PrintDesign;
    for (const side of design.sides) {
      side.elements = side.elements.filter((element) => element.t === 'image' || element.text.trim());
    }
    return design;
  }

  /* ---------- Steps ---------- */

  #snapshot = () => JSON.stringify($state.snapshot(this.design));

  #change(work: () => void, group?: string) {
    if (!group || group !== this.#group) {
      this.#undo = [...this.#undo, this.#snapshot()].slice(-UNDO_LIMIT);
      this.#redo = [];
    }
    this.#group = group;
    work();
    this.changes++;
  }
  /** The drag or the slider was let go: what comes next is a step of its own. */
  settle() {
    this.#group = undefined;
  }

  #step(from: string[]) {
    this.settle();
    this.design = JSON.parse(from.at(-1)!) as PrintDesign;
    this.sideIndex = Math.min(this.sideIndex, this.design.sides.length - 1);
    if (!this.element) {
      this.index = -1;
    }
    this.changes++;
  }
  undo() {
    if (this.canUndo) {
      this.#redo = [...this.#redo, this.#snapshot()];
      this.#step(this.#undo);
      this.#undo = this.#undo.slice(0, -1);
    }
  }
  redo() {
    if (this.canRedo) {
      this.#undo = [...this.#undo, this.#snapshot()];
      this.#step(this.#redo);
      this.#redo = this.#redo.slice(0, -1);
    }
  }

  /* ---------- Selecting ---------- */

  select(index: number) {
    this.settle();
    const { element } = this;
    if (element?.t === 'text' && !element.text.trim() && index !== this.index) {
      this.side.elements.splice(this.index, 1);
      index -= index > this.index ? 1 : 0;
    }
    this.index = index;
  }
  open(sideIndex: number) {
    this.sideIndex = sideIndex;
    this.select(this.side.elements.length > 0 ? 0 : -1);
  }

  /* ---------- Photos and words ---------- */

  edit(work: (element: DesignElement) => void, group?: string) {
    const { element } = this;
    if (element) {
      this.#change(() => work(element), group);
    }
  }

  addPhoto(assetId: string) {
    this.#change(() => {
      const { elements } = this.side;
      if (this.element?.t !== 'image') {
        this.index = elements.findIndex((element) => element.t === 'image' && !element.assetId);
      }
      const { element } = this;
      if (element?.t === 'image') {
        elements[this.index] = imageElement(assetId, element.box, element.shape);
        return;
      }
      const box = this.free ? [0.25, 0.25, 0.5, 0.5] : elements.length > 0 ? [0.3, 0.3, 0.4, 0.4] : [0, 0, 1, 1];
      elements.push(imageElement(assetId, box));
      this.index = elements.length - 1;
    });
  }

  addText(text: string, sample = false) {
    this.#change(() => {
      const { elements } = this.side;
      const onPhoto = elements.some((element) => element.t === 'image') && !this.free;
      const x = this.product.designer === 'wrap' ? 0.24 : 0.5;
      elements.push({
        ...textElement(text, x, this.free ? 0.95 : 0.85, 0.07, onPhoto ? '#ffffff' : INK),
        ...(sample && { sample: true }),
      });
      this.index = elements.length - 1;
    });
  }

  /** Changed words are no example any more. */
  setText(text: string) {
    this.edit((element) => {
      const words = element as DesignText;
      words.text = text;
      delete words.sample;
    }, 'text');
  }

  /** Moves the selected thing by shares of the side. `photo`: the size of the selected photo. */
  move(x: number, y: number, photo?: PhotoSize, group?: string) {
    const { area, free } = this;
    this.edit((element) => {
      if (element.t === 'text') {
        element.x = clamp(element.x + x, 0.02, 0.98);
        element.y = clamp(element.y + y, 0.02, 0.98);
      } else if (free) {
        const [left, top, width, height] = element.box;
        element.box = [clamp(left + x, 0, 1 - width), clamp(top + y, 0, 1 - height), width, height];
      } else if (photo) {
        const frame = photoFrame(element, area, photo);
        const pan = (now: number, by: number, spare: number) => (spare > 0.1 ? clamp(now - by / spare, 0, 1) : now);
        element.panX = pan(element.panX, x * area.widthMm, frame.width - frame.box.width);
        element.panY = pan(element.panY, y * area.heightMm, frame.height - frame.box.height);
      }
    }, group);
  }

  /** The size of words, or the width of a photo on the product, as a share of the side. */
  resize(size: number, group?: string) {
    this.edit((element) => {
      if (element.t === 'text') {
        element.size = clamp(size, 0.02, 0.3);
        return;
      }
      const [left, top, width, height] = element.box;
      const by = Math.min(Math.max(size, 0.05) / width, 1 / width, 1 / height);
      const [w, h] = [width * by, height * by];
      element.box = [clamp(left + (width - w) / 2, 0, 1 - w), clamp(top + (height - h) / 2, 0, 1 - h), w, h];
    }, group);
  }

  turn() {
    this.edit((element) => {
      const image = element as DesignImage;
      image.turn = ((image.turn + 90) % 360) as DesignImage['turn'];
    });
  }

  centre() {
    this.edit((element) => {
      if (element.t === 'text') {
        element.x = this.product.designer === 'wrap' ? (element.x < 0.5 ? 0.24 : 0.76) : 0.5;
      } else if (this.free) {
        element.box = [(1 - element.box[2]) / 2, ...element.box.slice(1)];
      } else {
        element.panX = 0.5;
        element.panY = 0.5;
      }
    });
  }

  /** The space of a photo that was fitted where the layout doesn't say, by the box it has now. */
  #spaces = new Map<string, number[]>();
  /** The space the layout gives the selected photo; where the layout has none for it, its own. */
  get #space() {
    const boxes = LAYOUTS[this.layoutKind].find(([id]) => id === this.side.layout)?.[1];
    const box = this.element?.t === 'image' ? [...this.element.box] : [0, 0, 1, 1];
    return boxes?.[this.index] ?? this.#spaces.get(String(box)) ?? box;
  }
  /** Whether the selected photo is shown whole, in less than its space. */
  get whole() {
    const { element } = this;
    return (
      element?.t === 'image' &&
      this.#space.some((edge, at) => Math.abs(edge - element.box[at]) > 0.0001) &&
      element.zoom === 1
    );
  }
  /** Fits the space to the photo so nothing is cropped, or gives it all its space again. */
  showWhole(photo: PhotoSize) {
    const { area, whole } = this;
    const space = this.#space;
    this.edit((element) => {
      const image = element as DesignImage;
      const [left, top, width, height] = space;
      const size = turnedSize(photo, image.turn);
      const shape = (size.width / size.height) * (area.heightMm / area.widthMm);
      const [w, h] = width / height > shape ? [height * shape, height] : [width, width / shape];
      image.box = whole ? [...space] : [left + (width - w) / 2, top + (height - h) / 2, w, h];
      this.#spaces.set(String([...image.box]), space);
      image.zoom = 1;
    });
  }

  /** Takes a photo out of its space, or the space or words off the side. */
  remove() {
    this.#change(() => {
      const { element } = this;
      if (element?.t === 'image' && element.assetId && !this.free) {
        element.assetId = null;
      } else if (element) {
        this.side.elements.splice(this.index, 1);
        this.index = -1;
      }
    });
  }

  /* ---------- The side and the product ---------- */

  setLayout(id: string) {
    const boxes = LAYOUTS[this.layoutKind].find(([name]) => name === id)?.[1] ?? [];
    this.#change(() => {
      const { side } = this;
      const photos = side.elements.flatMap((element) =>
        element.t === 'image' && element.assetId ? [element.assetId] : [],
      );
      side.layout = id;
      side.elements = [
        ...boxes.map((box, at) => imageElement(photos[at] ?? null, box)),
        ...side.elements.filter((element) => element.t === 'text'),
      ];
      this.index = 0;
    });
  }

  /** Puts photos that are not on this side yet in its empty spaces. */
  fill(assetIds: string[]) {
    this.#change(() => {
      const images = this.side.elements.filter((element) => element.t === 'image');
      const pool = assetIds.filter((id) => images.every(({ assetId }) => assetId !== id));
      for (const image of images) {
        image.assetId ??= pool.shift() ?? null;
      }
    });
  }

  setBackground(color: string) {
    this.#change(() => (this.side.background = color));
  }

  setTurned(turned: boolean) {
    this.#change(() => (this.design.turned = turned));
  }

  setVariant(id: string) {
    this.#change(() => {
      this.design.variantId = id;
      this.design.sides = this.#complete(this.design).sides;
      this.sideIndex = Math.min(this.sideIndex, this.design.sides.length - 1);
    });
  }

  setCalendar(change: Partial<NonNullable<PrintDesign['calendar']>>) {
    this.#change(() => (this.design.calendar = { ...this.design.calendar!, ...change }));
  }

  get #spreads() {
    return this.design.sides.filter(({ areaId }) => areaId === 'page').length;
  }
  get #pageArea() {
    return this.product.designer === 'book' ? this.areas.find(({ id }) => id === 'page') : undefined;
  }
  get canAddPages() {
    return !!this.#pageArea && this.#spreads < this.#pageArea.pages;
  }
  get canRemovePages() {
    return !!this.#pageArea && this.#spreads > firstPages('book', this.#pageArea);
  }
  addPages() {
    this.#change(() => {
      this.design.sides.push(blankSide('book', 'page', this.#spreads));
    });
    this.open(this.design.sides.length - 1);
  }
  /** Takes the open double page out (the last one when the cover is open); those after it move up. */
  removePages() {
    this.#change(() => {
      const { sides } = this.design;
      sides.splice(this.side.areaId === 'page' ? this.sideIndex : sides.length - 1, 1);
      let page = 0;
      for (const side of sides) {
        if (side.areaId === 'page') {
          side.page = page++;
        }
      }
    });
    this.open(Math.min(this.sideIndex, this.design.sides.length - 1));
  }
}
