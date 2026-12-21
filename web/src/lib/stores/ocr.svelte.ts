import { assetCacheManager } from '$lib/managers/AssetCacheManager.svelte';

export interface OcrBoundingBox {
  id: string;
  assetId: string;
  x1: number;
  y1: number;
  x2: number;
  y2: number;
  x3: number;
  y3: number;
  x4: number;
  y4: number;
  boxScore: number;
  textScore: number;
  text: string;
}

/** Normalized four-corner coordinates of an OCR region within the rendered asset. */
export type OcrRegion = Pick<OcrBoundingBox, 'x1' | 'y1' | 'x2' | 'y2' | 'x3' | 'y3' | 'x4' | 'y4'>;

/** Per-asset owner text overrides: a string replaces recognized text, while `null` hides that box. */
export interface OcrDocumentText {
  assetId: string;
  overrides: Map<string, string | null>;
}

function createGate(): { promise: Promise<void>; release: () => void } {
  let release!: () => void;
  const promise = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { promise, release };
}

/**
 * Reactive OCR overlay store managing recognized bounding boxes, owner document-text overrides,
 * highlighted regions, and generation-scoped request deduplication.
 */
class OcrStore {
  showOverlay = $state(false);
  #rawBoxes = $state<OcrBoundingBox[]>([]);
  #documentOverrides = $state<OcrDocumentText | null>(null);
  #activeHighlight = $state<OcrBoundingBox | null>(null);
  #inflight: Promise<void> | undefined;
  #epoch = 0;

  readonly #hasRawOcr = $derived(this.#rawBoxes.length > 0);

  readonly #resolvedBoxes = $derived.by(() => {
    const doc = this.#documentOverrides;
    const raw = this.#rawBoxes;
    if (!doc) {
      return raw;
    }

    const result: OcrBoundingBox[] = [];
    for (let i = 0; i < raw.length; i++) {
      if (!Object.hasOwn(raw, i)) {
        continue;
      }
      const box = raw[i];
      const override = box.assetId === doc.assetId ? doc.overrides.get(box.id) : undefined;
      if (override === null) {
        continue;
      }
      result.push(typeof override === 'string' ? { ...box, text: override } : box);
    }
    return result;
  });

  get data(): OcrBoundingBox[] {
    return this.#resolvedBoxes;
  }

  get hasOcrData(): boolean {
    return this.#hasRawOcr;
  }

  get highlight(): OcrBoundingBox | null {
    return this.#activeHighlight;
  }

  /** Loads OCR bounding boxes for an asset; pass `refresh = true` to discard prior boxes and force a new read. */
  async getAssetOcr(id: string, refresh = false): Promise<void> {
    if (refresh) {
      this.#epoch += 1;
      this.#inflight = undefined;
      this.#rawBoxes = [];
    }

    if (this.#inflight) {
      await this.#inflight;
      return;
    }

    const requestEpoch = this.#epoch;
    const gate = createGate();
    this.#inflight = gate.promise;

    try {
      const boxes = await assetCacheManager.getAssetOcr(id);
      if (requestEpoch === this.#epoch && this.#inflight === gate.promise) {
        this.#rawBoxes = boxes;
      }
    } catch {
      if (requestEpoch === this.#epoch && this.#inflight === gate.promise) {
        this.#inflight = undefined;
      }
    } finally {
      gate.release();
    }
  }

  clear(): void {
    this.#epoch += 1;
    this.#inflight = undefined;
    this.#rawBoxes = [];
    this.showOverlay = false;
    this.#activeHighlight = null;
  }

  toggleOcrBoundingBox(): void {
    this.showOverlay = !this.showOverlay;
  }

  setDocumentText(document: OcrDocumentText | null): void {
    this.#documentOverrides = document;
  }

  setHighlight(assetId: string | null, region: OcrRegion | null = null): void {
    this.#activeHighlight =
      assetId && region ? { ...region, id: 'document-highlight', assetId, text: '', boxScore: 1, textScore: 1 } : null;
  }
}

export const ocrManager = new OcrStore();
