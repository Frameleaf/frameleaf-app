/**
 * FL-1082: the Create prices the menus and the hub show before a flow is opened ("From $0.40", "$0.10 a photo").
 * Nothing is hard-coded: the figures are the server's, kept from the last thing that said them (the hub's
 * `prices`, when the server sends them, or any estimate's `perResult`). Until one is known a line shows without
 * a figure. `prime` asks the server once per page load, when a menu opens and nothing is known yet.
 */
import {
  CloudCreateKind,
  CloudCreateMovement,
  CloudCreateStyle,
  CloudMlJobPurpose,
  CloudMlJobStage,
  estimateCloudMlJob,
  getCloudCreations,
} from '@frameleaf/sdk';
import type { CreateKind, CreateLength, CreatePrice } from '$lib/frameleaf/create';

export type CreatePriceKey = 'animate-5' | 'animate-10' | 'restyle';

/** The optional price list the hub's answer may carry (asked of FL-1080; read only when present). */
type HubPrices = { animate5Usd?: number; animate10Usd?: number; restyleUsd?: number; sample?: boolean } | null;

export const priceKey = (kind: CreateKind, seconds: CreateLength = 5): CreatePriceKey =>
  kind === 'animate' ? (seconds === 10 ? 'animate-10' : 'animate-5') : 'restyle';

class CreatePrices {
  #units = $state<Partial<Record<CreatePriceKey, number>>>({});
  #sample = $state(false);
  #destinationId = $state<string | null>(null);
  #available = $state<boolean | null>(null);
  #priming: Promise<void> | null = null;

  /** The price of one result, when the server has said it. */
  unit(key: CreatePriceKey): number | null {
    return this.#units[key] ?? null;
  }

  /** The lowest price of an Animate clip ("From $0.40"). */
  get animateFrom(): number | null {
    const known = [this.#units['animate-5'], this.#units['animate-10']].filter((value) => value !== undefined);
    return known.length > 0 ? Math.min(...(known as number[])) : null;
  }

  get sample() {
    return this.#sample;
  }

  /** Where Create's work is sent (`getCloudCreations().destinationId`), once read. */
  get destinationId() {
    return this.#destinationId;
  }

  /** Whether Frameleaf Cloud can take Create's work here; null until read. */
  get available() {
    return this.#available;
  }

  /** An estimate's `perResult` for this kind and length. */
  remember(key: CreatePriceKey, price: CreatePrice | null | undefined) {
    if (!price || !Number.isFinite(price.unitUsd)) {
      return;
    }
    this.#units = { ...this.#units, [key]: price.unitUsd };
    this.#sample = price.sample;
  }

  /** What the hub said: where work goes and, when it says them, the prices. */
  rememberHub(hub: { destinationId: string | null; available: boolean }) {
    this.#destinationId = hub.destinationId;
    this.#available = hub.available;
    const prices = (hub as { prices?: HubPrices }).prices;
    if (prices) {
      const units: Partial<Record<CreatePriceKey, number>> = { ...this.#units };
      if (typeof prices.animate5Usd === 'number') {
        units['animate-5'] = prices.animate5Usd;
      }
      if (typeof prices.animate10Usd === 'number') {
        units['animate-10'] = prices.animate10Usd;
      }
      if (typeof prices.restyleUsd === 'number') {
        units.restyle = prices.restyleUsd;
      }
      this.#units = units;
      this.#sample = !!prices.sample;
    }
  }

  /**
   * Fill the menu's prices for a photo: once per page load, and only while something is missing. Reads the hub
   * (where work goes, and the prices if it says them), then prices a 5 second clip and a restyled photo of this
   * photo. A failure leaves the lines without a figure; the flow's own estimate still prices the work.
   */
  prime(assetId: string): Promise<void> {
    if (this.unit('animate-5') !== null && this.unit('restyle') !== null) {
      return Promise.resolve();
    }
    this.#priming ??= (async () => {
      try {
        const hub = await getCloudCreations();
        this.rememberHub(hub);
        if (
          !hub.available ||
          !hub.destinationId ||
          (this.unit('animate-5') !== null && this.unit('restyle') !== null)
        ) {
          return;
        }
        const base = {
          assetId,
          destinationId: hub.destinationId,
          purpose: CloudMlJobPurpose.Restoration,
          stage: CloudMlJobStage.Full,
        };
        const [clip, restyle] = await Promise.allSettled([
          estimateCloudMlJob({
            cloudMlJobEstimateRequestDto: {
              ...base,
              create: { kind: CloudCreateKind.Animate, movement: CloudCreateMovement.Natural, lengthSeconds: 5 },
            },
          }),
          estimateCloudMlJob({
            cloudMlJobEstimateRequestDto: {
              ...base,
              create: { kind: CloudCreateKind.Restyle, style: CloudCreateStyle.Watercolour },
            },
          }),
        ]);
        if (clip.status === 'fulfilled') {
          this.remember('animate-5', clip.value.perResult);
        }
        if (restyle.status === 'fulfilled') {
          this.remember('restyle', restyle.value.perResult);
        }
      } catch {
        // the lines stay without a figure
      }
    })();
    return this.#priming;
  }

  /** Tests: forget everything. */
  reset() {
    this.#units = {};
    this.#sample = false;
    this.#destinationId = null;
    this.#available = null;
    this.#priming = null;
  }
}

export const createPrices = new CreatePrices();
