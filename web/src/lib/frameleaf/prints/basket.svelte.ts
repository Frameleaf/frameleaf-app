import type { PrintCrop, PrintLine } from '$lib/frameleaf/prints/api';
import { newRequestId } from '$lib/frameleaf/request-id';
import { authManager } from '$lib/managers/auth-manager.svelte';

/**
 * The Prints & books basket (FL-1066). Kept in this browser's local storage until checkout, as the
 * approved mock says ("Nothing is ordered until checkout"). The basket asks the server for a quote whenever
 * it is shown; the price it gave last is kept only to say when it changed.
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
  /** The photo's name, for the line: never a Locked photo's or a project's, since this browser keeps it. */
  name?: string;
  /** What one cost when it was shown last. */
  seen?: { price: number; currency: string };
};

export const BASKET_KEY = 'frameleaf-prints-basket';

/** What is kept in this browser belongs to whoever is signed in: the next person here never sees it. */
export const userKey = (key: string) => (authManager.authenticated ? `${key}:${authManager.user.id}` : key);

const lineId = (line: Omit<BasketLine, 'id'>) =>
  line.projectId ? `project-${line.projectId}` : (newRequestId() ?? `${Date.now()}-${Math.random()}`);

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

/** A project is named by the server, which knows whether its name may be shown now. */
const nameless = <T extends { projectId?: string; name?: string }>(line: T): T =>
  line.projectId ? { ...line, name: undefined } : line;

function read(storage: Storage | undefined, key: string): BasketLine[] {
  try {
    const value = JSON.parse(storage?.getItem(key) ?? '[]') as unknown;
    return Array.isArray(value)
      ? (value as BasketLine[])
          .filter(
            (line) => line && typeof line.id === 'string' && (!!line.assetId || !!line.projectId) && line.quantity > 0,
          )
          .map((line) => nameless(line))
      : [];
  } catch {
    return [];
  }
}

export class PrintBasket {
  lines = $state<BasketLine[]>([]);
  readonly #storage: Storage | undefined;
  readonly key: string;

  constructor(storage: Storage | undefined = localStorage, key = BASKET_KEY) {
    this.#storage = storage;
    this.key = key;
    this.lines = read(storage, key);
  }

  get count() {
    return this.lines.reduce((sum, line) => sum + line.quantity, 0);
  }

  #save() {
    try {
      this.#storage?.setItem(this.key, JSON.stringify(this.lines));
    } catch {
      // A full or blocked storage keeps the basket for this visit only.
    }
  }

  /** Adds lines; a project already in the basket is not added twice. */
  add(lines: Omit<BasketLine, 'id'>[]) {
    const added = lines
      .filter((line) => !line.projectId || this.lines.every((entry) => entry.projectId !== line.projectId))
      .map((line) => ({ ...nameless(line), id: lineId(line) }));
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
/** The one basket the Prints & books pages share, for the person signed in. */
export function printBasket(): PrintBasket {
  const key = userKey(BASKET_KEY);
  if (shared?.key !== key) {
    shared = new PrintBasket(localStorage, key);
  }
  return shared;
}
