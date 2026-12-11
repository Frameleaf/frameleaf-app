import type { PrintCrop, PrintLine } from '$lib/frameleaf/prints/api';

/**
 * The Prints & books basket (FL-1066). Kept in this browser's local storage until checkout, as the
 * approved mock says ("Nothing is ordered until checkout"). Prices are never stored: the basket asks
 * the server for a quote whenever it is shown.
 */
export type BasketLine = {
  id: string;
  /** A photo line… */
  assetId?: string;
  /** …or a book or calendar draft. */
  projectId?: string;
  productId: string;
  sizeId?: string;
  optionId?: string;
  quantity: number;
  crop?: PrintCrop;
  /** The photo's own pixels, for drawing the crop; the server works out quality itself. */
  width?: number;
  height?: number;
  /** The photo's or project's name, for the line. */
  name?: string;
};

export const BASKET_KEY = 'frameleaf-prints-basket';

const lineId = (line: Omit<BasketLine, 'id'>) => (line.projectId ? `project-${line.projectId}` : crypto.randomUUID());

export const toPrintLine = (line: BasketLine): PrintLine =>
  line.projectId
    ? { projectId: line.projectId, productId: line.productId, quantity: line.quantity }
    : {
        assetId: line.assetId,
        productId: line.productId,
        sizeId: line.sizeId,
        optionId: line.optionId,
        quantity: line.quantity,
        crop: line.crop,
      };

function read(storage: Storage | undefined): BasketLine[] {
  try {
    const value = JSON.parse(storage?.getItem(BASKET_KEY) ?? '[]') as unknown;
    return Array.isArray(value)
      ? (value as BasketLine[]).filter(
          (line) => line && typeof line.id === 'string' && (!!line.assetId || !!line.projectId) && line.quantity > 0,
        )
      : [];
  } catch {
    return [];
  }
}

export class PrintBasket {
  lines = $state<BasketLine[]>([]);
  readonly #storage: Storage | undefined;

  constructor(storage: Storage | undefined = localStorage) {
    this.#storage = storage;
    this.lines = read(storage);
  }

  get count() {
    return this.lines.reduce((sum, line) => sum + line.quantity, 0);
  }

  #save() {
    try {
      this.#storage?.setItem(BASKET_KEY, JSON.stringify(this.lines));
    } catch {
      // A full or blocked storage keeps the basket for this visit only.
    }
  }

  /** Adds lines; a project already in the basket is not added twice. */
  add(lines: Omit<BasketLine, 'id'>[]) {
    const added = lines
      .filter((line) => !line.projectId || this.lines.every((entry) => entry.projectId !== line.projectId))
      .map((line) => ({ ...line, id: lineId(line) }));
    this.lines = [...this.lines, ...added];
    this.#save();
  }

  update(id: string, change: Partial<Omit<BasketLine, 'id'>>) {
    this.lines = this.lines.map((line) => (line.id === id ? { ...line, ...change } : line));
    this.#save();
  }

  remove(id: string) {
    this.lines = this.lines.filter((line) => line.id !== id);
    this.#save();
  }

  clear() {
    this.lines = [];
    this.#save();
  }
}

let shared: PrintBasket | undefined;
/** The one basket the Prints & books pages share. */
export const printBasket = () => (shared ??= new PrintBasket());
